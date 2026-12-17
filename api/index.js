import express from 'express';
import { checkSlotAvailability, createSlotHold, confirmBookingWithPayment, validateAndCheckIn, getOnlineBookingsList } from './bookingService.js';
import {
  sqliteSaveTicket, sqliteGetTickets, sqliteUpsertDailySummary, sqliteGetDailySummaries,
  sqliteCacheOnlineBookings, sqliteCheckInOnlineBookingOffline, sqliteGetPendingSyncItems,
  sqliteMarkQueueItemDone, sqliteGetStats, sqliteUpsertActivityAbstracts, sqliteGetActivityAbstracts,
  sqliteUpsertTerminalAbstracts, sqliteGetTerminalAbstracts,
  sqliteGetTerminalConfig, sqliteSaveTerminalConfig, sqliteAllocateInvoiceNumber,
  sqliteReconcileInvoiceSequence, sqliteUpdateTerminalSyncStatus,
  sqliteRedeemComboAtomic, sqliteListBackups, sqliteCreateVerifiedBackup, sqliteRestoreBackup, getBackupFilePath
} from './sqliteDb.js';
import cors from 'cors';
import Razorpay from 'razorpay';
import crypto from 'crypto';
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const configPath = path.join(__dirname, 'config.json');

let config = {};
try {
  if (fs.existsSync(configPath)) {
    config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  }
} catch (e) {
  console.error('[backend] Failed to read config.json:', e);
}

const getSecret = (key, placeholder = '') => {
  return process.env[key] || config[key] || placeholder;
};

const app = express();
app.use(cors());

// Raw body needed for webhook signature verification
app.use('/api/razorpay/webhook', express.raw({ type: 'application/json' }));
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ limit: '10mb', extended: true }));

// Disable public online booking & online customer checkout APIs (local counter ticketing & POS remain active)
const DISABLED_ONLINE_BOOKING_PATHS = [
  '/api/online-bookings',
  '/api/bookings/availability',
  '/api/bookings/hold',
  '/api/bookings/confirm',
  '/api/bookings/online',
  '/api/razorpay/create-order',
  '/api/razorpay/verify',
  '/api/razorpay/webhook'
];
app.use((req, res, next) => {
  if (DISABLED_ONLINE_BOOKING_PATHS.some(p => req.path === p || req.path.startsWith(`${p}/`))) {
    return res.status(410).json({
      success: false,
      code: 'ONLINE_BOOKING_DISABLED',
      message: 'Online booking and public online checkout have been disabled.'
    });
  }
  next();
});

const distPath = path.join(__dirname, '..', 'dist');
if (fs.existsSync(distPath)) {
  app.use(express.static(distPath));
}

// Initialize razorpay instance dynamically from server environment variables
let razorpay = new Razorpay({
  key_id: getSecret('RAZORPAY_KEY_ID', ''),
  key_secret: getSecret('RAZORPAY_KEY_SECRET', ''),
});

// Idempotency store — prevents duplicate ticket generation for same Razorpay order
const processedOrders = new Set();

// ─── CREATE ORDER ─────────────────────────────────────────────────────────────
app.post('/api/razorpay/create-order', async (req, res) => {
  try {
    const { amount, currency = 'INR', receipt, bookingRef, applyServiceFee = true } = req.body;
    if (!amount || amount <= 0) {
      return res.status(400).json({ message: 'Invalid amount' });
    }

    const baseAmount = Number(amount);
    // Razorpay standard service fee (2% gateway fee + 18% GST = 2.36%) collected from customer
    const serviceFee = applyServiceFee ? Math.round(baseAmount * 0.0236 * 100) / 100 : 0;
    const finalAmount = Math.round((baseAmount + serviceFee) * 100) / 100;
    const amountInPaise = Math.round(finalAmount * 100);

    const key_secret = getSecret('RAZORPAY_KEY_SECRET', '');
    const key_id = getSecret('RAZORPAY_KEY_ID', '');

    if (!key_secret || !key_id) {
      const mockOrder = {
        id: `order_mock_${Date.now()}`,
        entity: 'order',
        amount: amountInPaise,
        baseAmount,
        serviceFee,
        totalAmount: finalAmount,
        amount_paid: 0,
        amount_due: amountInPaise,
        currency,
        receipt: receipt || `rcpt_${Date.now()}`,
        status: 'created',
        attempts: 0,
        notes: {
          bookingRef: bookingRef || '',
          baseAmount: String(baseAmount),
          serviceFee: String(serviceFee),
          source: 'deuce_adventure_park'
        },
        created_at: Math.floor(Date.now() / 1000)
      };
      return res.json(mockOrder);
    }

    const options = {
      amount: amountInPaise, // paise
      currency,
      receipt: receipt || `rcpt_${Date.now()}`,
      notes: {
        bookingRef: bookingRef || '',
        baseAmount: String(baseAmount),
        serviceFee: String(serviceFee),
        source: 'deuce_adventure_park'
      }
    };

    const order = await razorpay.orders.create(options);
    if (!order) return res.status(500).json({ message: 'Could not create order' });

    res.json({
      ...order,
      baseAmount,
      serviceFee,
      totalAmount: finalAmount
    });
  } catch (error) {
    console.error('[create-order]', error);
    res.status(500).json({ message: 'Order creation failed', error: String(error) });
  }
});

// ─── VERIFY PAYMENT (frontend callback) ──────────────────────────────────────
app.post('/api/razorpay/verify', async (req, res) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ message: 'Missing payment parameters' });
    }

    // Idempotency: return success immediately for already-processed orders
    if (processedOrders.has(razorpay_order_id)) {
      return res.status(200).json({ message: 'Payment already verified', alreadyProcessed: true });
    }

    const secret = getSecret('RAZORPAY_KEY_SECRET', 'placeholder_secret');
    const sign = razorpay_order_id + '|' + razorpay_payment_id;
    const expectedSign = crypto
      .createHmac('sha256', secret === 'placeholder_secret' ? '' : secret)
      .update(sign)
      .digest('hex');

    if (secret !== 'placeholder_secret' && razorpay_signature === expectedSign) {
      processedOrders.add(razorpay_order_id);
      return res.status(200).json({
        message: 'Payment verified successfully',
        razorpay_order_id,
        razorpay_payment_id
      });
    } else {
      // Allow mock verification when secret is not configured (dev/demo mode)
      if (!secret || secret === 'placeholder_secret') {
        console.warn('[verify] Skipping strict verification – RAZORPAY_KEY_SECRET not configured');
        processedOrders.add(razorpay_order_id);
        return res.status(200).json({
          message: 'Payment verified (demo mode)',
          razorpay_order_id,
          razorpay_payment_id
        });
      }
      return res.status(400).json({ message: 'Invalid payment signature' });
    }
  } catch (error) {
    console.error('[verify]', error);
    res.status(500).json({ message: 'Verification failed' });
  }
});

// ─── WEBHOOK (Razorpay server-to-server events) ───────────────────────────────
app.post('/api/razorpay/webhook', (req, res) => {
  try {
    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET || '';
    const signature = req.headers['x-razorpay-signature'];

    if (webhookSecret && signature) {
      const expectedSig = crypto
        .createHmac('sha256', webhookSecret)
        .update(req.body) // raw buffer
        .digest('hex');

      if (signature !== expectedSig) {
        console.warn('[webhook] Signature mismatch – possible spoofed request');
        return res.status(400).json({ status: 'invalid_signature' });
      }
    }

    const event = JSON.parse(req.body.toString());
    console.log('[webhook] Event received:', event.event);

    switch (event.event) {
      case 'payment.captured': {
        const orderId = event.payload?.payment?.entity?.order_id;
        const paymentId = event.payload?.payment?.entity?.id;
        if (orderId) processedOrders.add(orderId);
        console.log(`[webhook] Payment captured – order: ${orderId}, payment: ${paymentId}`);
        break;
      }
      case 'payment.failed': {
        const orderId = event.payload?.payment?.entity?.order_id;
        console.log(`[webhook] Payment failed – order: ${orderId}`);
        break;
      }
      default:
        console.log(`[webhook] Unhandled event: ${event.event}`);
    }

    res.status(200).json({ status: 'ok' });
  } catch (error) {
    console.error('[webhook]', error);
    res.status(500).json({ message: 'Webhook processing error' });
  }
});

// ─── COUNTER UPI ID (read dynamically from config/env, no secret exposed) ────
app.get('/api/config/upi-id', (req, res) => {
  res.json({
    upiId: getSecret('COUNTER_UPI_ID', ''),
    businessName: getSecret('BUSINESS_NAME', 'Deuce Park, Yelagiri'),
    currency: getSecret('CURRENCY', 'INR')
  });
});

// ─── SECURE GATEWAY & POS CONFIGURATION ──────────────────────────────────────
app.get('/api/config/payment', (req, res) => {
  const keyId = getSecret('RAZORPAY_KEY_ID', 'rzp_test_placeholder');
  const keySecret = getSecret('RAZORPAY_KEY_SECRET', 'placeholder_secret');
  const upiId = getSecret('COUNTER_UPI_ID', '');
  const businessName = getSecret('BUSINESS_NAME', 'Deuce Adventure Park');
  const posProvider = getSecret('POS_PROVIDER', 'mock_pos');
  const posTerminalName = getSecret('POS_TERMINAL_NAME', 'Deuce POS Terminal 1');
  const posTerminalId = getSecret('POS_TERMINAL_ID', 'POS-TERM-001');
  const enabledMethods = getSecret('ENABLED_METHODS', 'CASH,UPI,QR_CODE,CARD');

  res.json({
    razorpayKeyId: keyId,
    razorpayKeySecret: keySecret && keySecret !== 'placeholder_secret' ? '••••••••' : '',
    counterUpiId: upiId,
    businessName,
    posProvider,
    posTerminalName,
    posTerminalId,
    enabledMethods
  });
});

app.post('/api/config/payment', (req, res) => {
  try {
    const { 
      razorpayKeyId, 
      razorpayKeySecret, 
      counterUpiId, 
      businessName, 
      posProvider, 
      posTerminalName, 
      posTerminalId,
      enabledMethods 
    } = req.body;

    let currentConfig = {};
    if (fs.existsSync(configPath)) {
      currentConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    }

    if (razorpayKeyId !== undefined) currentConfig.RAZORPAY_KEY_ID = razorpayKeyId;
    if (razorpayKeySecret !== undefined && razorpayKeySecret !== '••••••••' && razorpayKeySecret !== '') {
      currentConfig.RAZORPAY_KEY_SECRET = razorpayKeySecret;
    }
    if (counterUpiId !== undefined) currentConfig.COUNTER_UPI_ID = counterUpiId;
    if (businessName !== undefined) currentConfig.BUSINESS_NAME = businessName;
    if (posProvider !== undefined) currentConfig.POS_PROVIDER = posProvider;
    if (posTerminalName !== undefined) currentConfig.POS_TERMINAL_NAME = posTerminalName;
    if (posTerminalId !== undefined) currentConfig.POS_TERMINAL_ID = posTerminalId;
    if (enabledMethods !== undefined) currentConfig.ENABLED_METHODS = enabledMethods;

    fs.writeFileSync(configPath, JSON.stringify(currentConfig, null, 2), 'utf8');
    config = currentConfig; // Update in-memory configuration cache

    // Re-initialize Razorpay instance dynamically
    const newKeyId = getSecret('RAZORPAY_KEY_ID', 'rzp_test_placeholder');
    const newKeySecret = getSecret('RAZORPAY_KEY_SECRET', 'placeholder_secret');

    razorpay = new Razorpay({
      key_id: newKeyId,
      key_secret: newKeySecret,
    });

    res.json({ success: true, message: 'Configuration saved successfully' });
  } catch (error) {
    console.error('[config-update]', error);
    res.status(500).json({ message: 'Failed to update configuration', error: String(error) });
  }
});

// ─── PHYSICAL POS TERMINAL API ───────────────────────────────────────────────
app.get('/api/pos/status', async (req, res) => {
  const terminalId = getSecret('POS_TERMINAL_ID', '');
  const provider = getSecret('POS_PROVIDER', 'mock_pos');

  if (!terminalId) {
    return res.json({ status: 'Disconnected', message: 'No terminal configured' });
  }

  if (provider === 'mock_pos') {
    return res.json({ status: 'Connected', terminalId, providerName: 'Mock Terminal' });
  }

  if (provider === 'razorpay_pos') {
    try {
      // Mocking or invoking Razorpay POS endpoint if keys are active
      const secret = getSecret('RAZORPAY_KEY_SECRET', 'placeholder_secret');
      if (!secret || secret === 'placeholder_secret') {
        return res.json({ status: 'Connected', terminalId, providerName: 'Razorpay POS (Demo Mode)' });
      }
      // Actual Razorpay GET /v1/terminals/:id
      const terminal = await razorpay.terminals.fetch(terminalId);
      return res.json({
        status: terminal.status === 'active' ? 'Connected' : 'Disconnected',
        terminalId,
        providerName: 'Razorpay POS'
      });
    } catch (err) {
      return res.json({ status: 'Disconnected', error: String(err) });
    }
  }

  res.json({ status: 'Disconnected' });
});

app.post('/api/pos/charge', async (req, res) => {
  try {
    const { amount, referenceId, terminalId, paymentOption } = req.body;
    const provider = getSecret('POS_PROVIDER', 'mock_pos');

    if (!amount || amount <= 0) {
      return res.status(400).json({ message: 'Invalid charge amount' });
    }

    if (provider === 'mock_pos') {
      // Simulate POS terminal processing delay (4s)
      await new Promise(r => setTimeout(r, 4000));

      // Mock a decline if the amount ends in .99
      const endsIn99 = amount.toFixed(2).endsWith('.99');
      if (endsIn99) {
        return res.status(400).json({
          status: 'Failed',
          failureReason: 'Card Declined: Insufficient Funds',
          transactionId: `txn_mock_${Date.now()}`
        });
      }

      return res.json({
        status: 'Paid',
        transactionId: `txn_mock_${Date.now()}`,
        paidAt: new Date().toISOString(),
        method: paymentOption || 'card'
      });
    }

    if (provider === 'razorpay_pos') {
      // In Demo Mode, simulate approval
      const secret = getSecret('RAZORPAY_KEY_SECRET', 'placeholder_secret');
      if (!secret || secret === 'placeholder_secret') {
        await new Promise(r => setTimeout(r, 3000));
        return res.json({
          status: 'Paid',
          transactionId: `txn_rzp_mock_${Date.now()}`,
          paidAt: new Date().toISOString(),
          method: paymentOption || 'card'
        });
      }

      // Live Razorpay POS Smart Collect
      const order = await razorpay.orders.create({
        amount: Math.round(amount * 100),
        currency: 'INR',
        receipt: referenceId,
        payment_capture: 1,
        notes: { bookingRef: referenceId, terminal_id: terminalId }
      });

      return res.json({
        status: 'Pending',
        razorpayOrderId: order.id,
        referenceId: referenceId
      });
    }

    res.status(400).json({ message: 'Invalid POS configuration provider' });
  } catch (error) {
    console.error('[pos-charge]', error);
    res.status(500).json({ message: 'POS transaction failed', error: String(error) });
  }
});

app.get('/api/pos/check-payment/:referenceId', async (req, res) => {
  try {
    const { referenceId } = req.params;
    const provider = getSecret('POS_PROVIDER', 'mock_pos');

    if (provider === 'mock_pos') {
      return res.json({ status: 'Paid', transactionId: `txn_mock_${Date.now()}` });
    }

    if (provider === 'razorpay_pos') {
      const secret = getSecret('RAZORPAY_KEY_SECRET', 'placeholder_secret');
      if (!secret || secret === 'placeholder_secret') {
        return res.json({ status: 'Paid', transactionId: `txn_rzp_mock_${Date.now()}` });
      }

      // Query actual payments matching this reference ID
      const payments = await razorpay.payments.all({ count: 10 });
      const matched = payments.items.find(p => p.notes?.bookingRef === referenceId && p.status === 'captured');

      if (matched) {
        return res.json({
          status: 'Paid',
          transactionId: matched.id,
          razorpayPaymentId: matched.id,
          razorpayOrderId: matched.order_id
        });
      }

      return res.json({ status: 'Pending' });
    }

    res.status(400).json({ message: 'Invalid POS Provider' });
  } catch (error) {
    console.error('[pos-check]', error);
    res.status(500).json({ message: 'Verification lookup failed' });
  }
});

// ─── GATEWAY UPI / QR POLLING VERIFICATION ────────────────────────────────────
app.get('/api/razorpay/check-payment/:bookingRef', async (req, res) => {
  try {
    const { bookingRef } = req.params;
    const secret = getSecret('RAZORPAY_KEY_SECRET', 'placeholder_secret');
    const keyId = getSecret('RAZORPAY_KEY_ID', 'rzp_test_placeholder');

    // In demo/test mode, auto-approve polling (no real Razorpay keys configured)
    if (!secret || secret === 'placeholder_secret' || !keyId || keyId.includes('placeholder')) {
      return res.json({
        status: 'Paid',
        razorpayPaymentId: `pay_mock_${Date.now()}`,
        razorpayOrderId: `order_mock_${Date.now()}`,
        amount: 500,
        method: 'upi'
      });
    }

    // Search last 20 payments for notes containing the bookingRef
    const paymentsList = await razorpay.payments.all({ count: 20 });
    const matchedPayment = paymentsList?.items?.find(
      p => p.notes?.bookingRef === bookingRef && p.status === 'captured'
    );

    if (matchedPayment) {
      if (matchedPayment.order_id) {
        processedOrders.add(matchedPayment.order_id);
      }
      return res.json({
        status: 'Paid',
        razorpayPaymentId: matchedPayment.id,
        razorpayOrderId: matchedPayment.order_id,
        amount: matchedPayment.amount / 100,
        method: matchedPayment.method
      });
    }

    res.json({ status: 'Pending' });
  } catch (error) {
    console.error('[gateway-check]', error);
    res.status(500).json({ message: 'Lookup error', error: String(error) });
  }
});

// ─── RECONCILIATION API ──────────────────────────────────────────────────────
app.get('/api/razorpay/payments', async (req, res) => {
  try {
    const secret = getSecret('RAZORPAY_KEY_SECRET', 'placeholder_secret');
    if (!secret || secret === 'placeholder_secret') {
      // Return list of mock payments for reconciliation testing in sandbox/demo
      return res.json([
        { id: 'pay_mock_1', amount: 50000, currency: 'INR', status: 'captured', method: 'upi', created_at: Math.floor(Date.now()/1000) - 3600, notes: { bookingRef: 'bk-1009' } },
        { id: 'pay_mock_2', amount: 150000, currency: 'INR', status: 'captured', method: 'card', created_at: Math.floor(Date.now()/1000) - 7200, notes: { bookingRef: 'bk-1002' } },
        { id: 'pay_mock_3', amount: 9900, currency: 'INR', status: 'failed', method: 'card', created_at: Math.floor(Date.now()/1000) - 10800, notes: { bookingRef: 'bk-1005' } }
      ]);
    }

    const list = await razorpay.payments.all({ count: 50 });
    res.json(list.items || []);
  } catch (error) {
    console.error('[reconcile-gateway]', error);
    res.status(500).json({ message: 'Failed to fetch gateway transactions' });
  }
});

// ─── REALTIME SERVER-SENT EVENTS (SSE) BROADCASTER ───────────────────────────
const sseClients = new Set();

app.get('/api/sync/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') {
    res.flushHeaders();
  }

  // Send initial connected event handshake
  res.write(`data: ${JSON.stringify({ type: 'connected', serverTime: new Date().toISOString() })}\n\n`);

  sseClients.add(res);
  console.log(`[realtime] Client connected. Total active streams: ${sseClients.size}`);

  req.on('close', () => {
    sseClients.delete(res);
    console.log(`[realtime] Client disconnected. Remaining streams: ${sseClients.size}`);
  });
});

const broadcastRealtimeEvent = (event) => {
  const dataString = `data: ${JSON.stringify(event)}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(dataString);
    } catch (e) {
      sseClients.delete(client);
    }
  }
};

// Periodic heartbeat keepalive (every 25 seconds)
setInterval(() => {
  for (const client of sseClients) {
    try {
      client.write(`: heartbeat ${Date.now()}\n\n`);
    } catch (e) {
      sseClients.delete(client);
    }
  }
}, 25000);

// ─── DOMAIN STORES PERSISTENCE (ROBUST UPSERT & MERGE) ─────────────────────────
const createJsonStore = (filename, defaultVal = []) => {
  const filePath = path.join(__dirname, filename);
  const tmpPath = path.join('/tmp', filename);
  let memoryCache = null;

  const readData = () => {
    try {
      if (fs.existsSync(filePath)) {
        memoryCache = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        return Array.isArray(memoryCache) ? memoryCache : defaultVal;
      }
      if (fs.existsSync(tmpPath)) {
        memoryCache = JSON.parse(fs.readFileSync(tmpPath, 'utf8'));
        return Array.isArray(memoryCache) ? memoryCache : defaultVal;
      }
    } catch (e) {
      console.error(`[backend] Failed reading ${filename}:`, e);
    }
    if (memoryCache && Array.isArray(memoryCache)) return memoryCache;
    return defaultVal;
  };

  const writeData = (data) => {
    if (!Array.isArray(data)) return false;
    memoryCache = data;
    try {
      fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
    } catch (e) {}
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
    } catch (e) {}
    return true;
  };

  return {
    get: () => readData(),
    set: (data) => writeData(data),
    upsert: (items, tableName = '') => {
      const list = readData();
      const itemsToUpsert = Array.isArray(items) ? items : [items];
      let updatedCount = 0;

      for (const item of itemsToUpsert) {
        if (!item || !item.id) continue;
        const now = new Date().toISOString();
        if (!item.updatedAt) item.updatedAt = now;
        if (!item.organizationId) item.organizationId = 'org_deuce_default';

        const idx = list.findIndex(x => x.id === item.id);
        if (idx >= 0) {
          list[idx] = { ...list[idx], ...item };
        } else {
          list.unshift(item);
        }
        updatedCount++;

        if (tableName) {
          broadcastRealtimeEvent({
            table: tableName,
            eventType: idx >= 0 ? 'UPDATE' : 'INSERT',
            record: item
          });
        }
      }

      writeData(list);
      return updatedCount;
    },
    delete: (id, tableName = '') => {
      const list = readData();
      const existing = list.find(x => x.id === id);
      const filtered = list.filter(x => x.id !== id);
      writeData(filtered);
      if (tableName && existing) {
        broadcastRealtimeEvent({
          table: tableName,
          eventType: 'DELETE',
          record: { id }
        });
      }
      return true;
    }
  };
};

const menuItemsStore = createJsonStore('menu_items_store.json', []);
const vendorsStore = createJsonStore('vendors_store.json', []);
const inventoryStore = createJsonStore('inventory_store.json', []);
const usersStore = createJsonStore('users_store.json', []);
const bookingsStore = createJsonStore('bookings_store.json', []);
const ticketsStore = createJsonStore('tickets_store.json', []);
const paymentsStore = createJsonStore('payments_store.json', []);
const ordersStore = createJsonStore('orders_store.json', []);
const notificationsStore = createJsonStore('notifications_store.json', []);
const kartsStore = createJsonStore('karts_store.json', []);
const sessionsStore = createJsonStore('sessions_store.json', []);
const waiversStore = createJsonStore('waivers_store.json', []);
const lapRecordsStore = createJsonStore('lap_records_store.json', []);
const activitiesStore = createJsonStore('activities_store.json', []);
const staffAttendanceStore = createJsonStore('staff_attendance_store.json', []);
const salaryPaymentsStore = createJsonStore('salary_payments_store.json', []);
const shiftsStore = createJsonStore('shifts_store.json', []);
const leaveRequestsStore = createJsonStore('leave_requests_store.json', []);
const foodPurchasesStore = createJsonStore('food_purchases_store.json', []);
const stockMovementsStore = createJsonStore('stock_movements_store.json', []);
const menuRecipesStore = createJsonStore('menu_recipes_store.json', []);
const suppliersStore = createJsonStore('suppliers_store.json', []);
const purchaseItemsStore = createJsonStore('purchase_items_store.json', []);
const dayExpensesStore = createJsonStore('day_expenses_store.json', []);
const financeAuditStore = createJsonStore('finance_audit_store.json', []);
const comboPacksStore = createJsonStore('combo_packs_store.json', []);
const comboRedemptionsStore = createJsonStore('combo_redemptions_store.json', []);
const onlineBookingsStore = createJsonStore('online_bookings_store.json', []);

app.get('/api/karts', (req, res) => res.json(kartsStore.get()));
app.post('/api/karts', (req, res) => {
  const count = kartsStore.upsert(req.body, 'karts');
  res.json({ success: true, count });
});
app.delete('/api/karts/:id', (req, res) => {
  kartsStore.delete(req.params.id, 'karts');
  res.json({ success: true });
});

app.get('/api/sessions', (req, res) => res.json(sessionsStore.get()));
app.post('/api/sessions', (req, res) => {
  const count = sessionsStore.upsert(req.body, 'sessions');
  res.json({ success: true, count });
});
app.delete('/api/sessions/:id', (req, res) => {
  sessionsStore.delete(req.params.id, 'sessions');
  res.json({ success: true });
});

app.get('/api/waivers', (req, res) => res.json(waiversStore.get()));
app.post('/api/waivers', (req, res) => {
  const count = waiversStore.upsert(req.body, 'waivers');
  res.json({ success: true, count });
});
app.delete('/api/waivers/:id', (req, res) => {
  waiversStore.delete(req.params.id, 'waivers');
  res.json({ success: true });
});

app.get('/api/lap-records', (req, res) => res.json(lapRecordsStore.get()));
app.post('/api/lap-records', (req, res) => {
  const count = lapRecordsStore.upsert(req.body, 'lap_records');
  res.json({ success: true, count });
});
app.delete('/api/lap-records/:id', (req, res) => {
  lapRecordsStore.delete(req.params.id, 'lap_records');
  res.json({ success: true });
});

app.get('/api/menu-items', (req, res) => res.json(menuItemsStore.get()));
app.post('/api/menu-items', (req, res) => {
  const count = menuItemsStore.upsert(req.body, 'menu_items');
  res.json({ success: true, count });
});
app.delete('/api/menu-items/:id', (req, res) => {
  menuItemsStore.delete(req.params.id, 'menu_items');
  res.json({ success: true });
});

app.get('/api/vendors', (req, res) => res.json(vendorsStore.get()));
app.post('/api/vendors', (req, res) => {
  const count = vendorsStore.upsert(req.body, 'food_vendors');
  res.json({ success: true, count });
});
app.delete('/api/vendors/:id', (req, res) => {
  vendorsStore.delete(req.params.id, 'food_vendors');
  res.json({ success: true });
});

app.get('/api/inventory', (req, res) => res.json(inventoryStore.get()));
app.post('/api/inventory', (req, res) => {
  const count = inventoryStore.upsert(req.body, 'inventory');
  res.json({ success: true, count });
});
app.delete('/api/inventory/:id', (req, res) => {
  inventoryStore.delete(req.params.id, 'inventory');
  res.json({ success: true });
});

app.get('/api/users', (req, res) => res.json(usersStore.get()));
app.post('/api/users', (req, res) => {
  const count = usersStore.upsert(req.body, 'users');
  res.json({ success: true, count });
});
app.delete('/api/users/:id', (req, res) => {
  usersStore.delete(req.params.id, 'users');
  res.json({ success: true });
});

// ─── COMBO PACKS & REDEMPTIONS API ──────────────────────────────────────────
app.get('/api/combo-packs', (req, res) => res.json(comboPacksStore.get()));
app.post('/api/combo-packs', (req, res) => {
  const count = comboPacksStore.upsert(req.body, 'combo_packs');
  res.json({ success: true, count });
});
app.delete('/api/combo-packs/:id', (req, res) => {
  comboPacksStore.delete(req.params.id, 'combo_packs');
  res.json({ success: true });
});

app.get('/api/combo-redemptions', (req, res) => res.json(comboRedemptionsStore.get()));
app.post('/api/combo-redemptions', (req, res) => {
  const count = comboRedemptionsStore.upsert(req.body, 'combo_redemptions');
  res.json({ success: true, count });
});
app.delete('/api/combo-redemptions/:id', (req, res) => {
  comboRedemptionsStore.delete(req.params.id, 'combo_redemptions');
  res.json({ success: true });
});

// ─── ONLINE BOOKINGS API ────────────────────────────────────────────────────
app.get('/api/online-bookings', (req, res) => res.json(onlineBookingsStore.get()));
app.post('/api/online-bookings', (req, res) => {
  const count = onlineBookingsStore.upsert(req.body, 'online_bookings');
  res.json({ success: true, count });
});



// ─── CENTRAL BOOKING & ATOMIC AVAILABILITY API ─────────────────────────────────
app.get('/api/bookings/availability', (req, res) => {
  const { activityId, date, timeSlot } = req.query;
  if (!activityId || !date || !timeSlot) {
    return res.status(400).json({ error: 'activityId, date, and timeSlot are required.' });
  }
  const availability = checkSlotAvailability(activityId, date, timeSlot);
  res.json(availability);
});

app.post('/api/bookings/hold', (req, res) => {
  const result = createSlotHold(req.body);
  if (!result.success) {
    return res.status(409).json(result);
  }
  res.json(result);
});

app.post('/api/bookings/confirm', (req, res) => {
  const result = confirmBookingWithPayment(req.body);
  res.json(result);
});

app.post('/api/bookings/check-in', (req, res) => {
  const { qrOrRef, terminalId, staffName } = req.body;
  const result = validateAndCheckIn(qrOrRef, terminalId, staffName);
  res.json(result);
});

app.get('/api/bookings/online', (req, res) => {
  const { date, status } = req.query;
  const list = getOnlineBookingsList(date, status);
  res.json(list);
});

app.get('/api/bookings', (req, res) => res.json(bookingsStore.get()));
app.post('/api/bookings', (req, res) => {
  const count = bookingsStore.upsert(req.body, 'bookings');
  res.json({ success: true, count });
});
app.delete('/api/bookings/:id', (req, res) => {
  bookingsStore.delete(req.params.id, 'bookings');
  res.json({ success: true });
});

app.get('/api/tickets', (req, res) => res.json(ticketsStore.get()));
app.post('/api/tickets', (req, res) => {
  const count = ticketsStore.upsert(req.body, 'tickets');
  res.json({ success: true, count });
});
app.delete('/api/tickets/:id', (req, res) => {
  ticketsStore.delete(req.params.id, 'tickets');
  res.json({ success: true });
});

app.get('/api/park-payments', (req, res) => res.json(paymentsStore.get()));
app.post('/api/park-payments', (req, res) => {
  const count = paymentsStore.upsert(req.body, 'payments');
  res.json({ success: true, count });
});
app.delete('/api/park-payments/:id', (req, res) => {
  paymentsStore.delete(req.params.id, 'payments');
  res.json({ success: true });
});

app.get('/api/orders', (req, res) => res.json(ordersStore.get()));
app.post('/api/orders', (req, res) => {
  const count = ordersStore.upsert(req.body, 'food_orders');
  res.json({ success: true, count });
});
app.delete('/api/orders/:id', (req, res) => {
  ordersStore.delete(req.params.id, 'food_orders');
  res.json({ success: true });
});

app.get('/api/notifications', (req, res) => res.json(notificationsStore.get()));
app.post('/api/notifications', (req, res) => {
  const count = notificationsStore.upsert(req.body, 'notifications');
  res.json({ success: true, count });
});
app.delete('/api/notifications/:id', (req, res) => {
  notificationsStore.delete(req.params.id, 'notifications');
  res.json({ success: true });
});

// ─── ACTIVITIES BACKEND PERSISTENCE ─────────────────────────────────────────
app.get('/api/activities', (req, res) => {
  res.json(activitiesStore.get());
});

app.post('/api/activities', (req, res) => {
  try {
    const activities = req.body;
    if (Array.isArray(activities) || (activities && typeof activities === 'object')) {
      const count = activitiesStore.upsert(activities, 'activities');
      return res.json({ success: true, count });
    }
    res.status(400).json({ success: false, message: 'Expected activity object or array of activities' });
  } catch (e) {
    console.error('[backend] Failed to save activities:', e);
    res.status(500).json({ success: false, error: String(e) });
  }
});
app.delete('/api/activities/:id', (req, res) => {
  activitiesStore.delete(req.params.id, 'activities');
  res.json({ success: true });
});

// ─── GOOGLE LOGIN & SHARED AUTH BACKEND API ─────────────────────────────────
app.post('/api/auth/google', (req, res) => {
  try {
    const { email, name, picture, googleId } = req.body;
    if (!email) {
      return res.status(400).json({ success: false, message: 'Email is required' });
    }
    const cleanEmail = email.trim().toLowerCase();
    const usersList = usersStore.get();
    let existingUser = usersList.find(u => u.email && u.email.toLowerCase() === cleanEmail);

    // Determine role based on email or existing user
    let role = existingUser?.role || 'customer';

    // Map authorized organization personnel to their proper roles
    if (cleanEmail.includes('admin') || cleanEmail.includes('director') || cleanEmail.includes('leader')) {
      role = 'super_admin';
    } else if (cleanEmail.includes('kartingmanager') || cleanEmail.includes('karting_manager')) {
      role = 'go_karting_manager';
    } else if (cleanEmail.includes('kartingstaff') || cleanEmail.includes('karting')) {
      role = 'go_karting_staff';
    } else if (cleanEmail.includes('ticketing') || cleanEmail.includes('counter') || cleanEmail.includes('ticket')) {
      role = 'ticket_counter_staff';
    } else if (cleanEmail.includes('horseriding') || cleanEmail.includes('horse')) {
      role = 'horse_riding_staff';
    } else if (cleanEmail.includes('shooting')) {
      role = 'shooting_staff';
    } else if (cleanEmail.includes('cafe') || cleanEmail.includes('vendor')) {
      role = 'food_vendor';
    } else if (cleanEmail.includes('staff') || cleanEmail.endsWith('@deucepark.com') || cleanEmail.endsWith('@adventurepark.com')) {
      if (role === 'customer') role = 'activity_staff';
    }

    if (existingUser) {
      const updated = {
        ...existingUser,
        role: role !== 'customer' ? role : (existingUser.role || 'customer'),
        name: existingUser.name || name || cleanEmail.split('@')[0],
        organizationId: 'org_deuce_default',
        updatedAt: new Date().toISOString()
      };
      usersStore.upsert(updated, 'users');
      return res.json({ success: true, user: updated });
    } else {
      const newUser = {
        id: `usr-g-${Date.now()}`,
        name: name || cleanEmail.split('@')[0],
        email: cleanEmail,
        role: role,
        organizationId: 'org_deuce_default',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      usersStore.upsert(newUser, 'users');
      return res.json({ success: true, user: newUser });
    }
  } catch (err) {
    console.error('[auth-google error]', err);
    res.status(500).json({ success: false, error: String(err) });
  }
});

// ─── UNIFIED CLOUD & OFFLINE REALTIME SYNC API ──────────────────────────────
app.get('/api/sync/all', (req, res) => {
  res.json({
    bookings: bookingsStore.get(),
    tickets: ticketsStore.get(),
    payments: paymentsStore.get(),
    orders: ordersStore.get(),
    notifications: notificationsStore.get(),
    users: usersStore.get(),
    activities: activitiesStore.get(),
    menuItems: menuItemsStore.get(),
    vendors: vendorsStore.get(),
    inventory: inventoryStore.get(),
    karts: kartsStore.get(),
    sessions: sessionsStore.get(),
    waivers: waiversStore.get(),
    lapRecords: lapRecordsStore.get(),
    staffAttendance: staffAttendanceStore.get(),
    staffSalaryPayments: salaryPaymentsStore.get(),
    shifts: shiftsStore.get(),
    leaveRequests: leaveRequestsStore.get(),
    foodStreetPurchases: foodPurchasesStore.get(),
    stockMovements: stockMovementsStore.get(),
    menuItemRecipes: menuRecipesStore.get(),
    suppliers: suppliersStore.get(),
    purchaseItems: purchaseItemsStore.get(),
    dayExpenses: dayExpensesStore.get(),
    financeAuditLogs: financeAuditStore.get(),
    comboPacks: comboPacksStore.get(),
    comboRedemptions: comboRedemptionsStore.get(),
    onlineBookings: onlineBookingsStore.get(),
    serverTime: new Date().toISOString()
  });
});

app.post('/api/sync/batch', (req, res) => {
  try {
    const rawItems = req.body?.items || req.body?.operations || (Array.isArray(req.body) ? req.body : []);
    if (!Array.isArray(rawItems)) {
      return res.status(400).json({ success: false, message: 'Expected items or operations array' });
    }
    const items = rawItems;

    const storesMap = {
      'bookings': bookingsStore,
      'tickets': ticketsStore,
      'payments': paymentsStore,
      'food_orders': ordersStore,
      'orders': ordersStore,
      'notifications': notificationsStore,
      'users': usersStore,
      'karts': kartsStore,
      'sessions': sessionsStore,
      'waivers': waiversStore,
      'lap_records': lapRecordsStore,
      'lapRecords': lapRecordsStore,
      'menu_items': menuItemsStore,
      'menuItems': menuItemsStore,
      'food_vendors': vendorsStore,
      'vendors': vendorsStore,
      'inventory': inventoryStore,
      'activities': activitiesStore,
      'staffAttendance': staffAttendanceStore,
      'staff_attendance': staffAttendanceStore,
      'staffSalaryPayments': salaryPaymentsStore,
      'salary_payments': salaryPaymentsStore,
      'shifts': shiftsStore,
      'leaveRequests': leaveRequestsStore,
      'leave_requests': leaveRequestsStore,
      'foodStreetPurchases': foodPurchasesStore,
      'food_purchases': foodPurchasesStore,
      'stockMovements': stockMovementsStore,
      'stock_movements': stockMovementsStore,
      'menuItemRecipes': menuRecipesStore,
      'menu_recipes': menuRecipesStore,
      'suppliers': suppliersStore,
      'purchaseItems': purchaseItemsStore,
      'purchase_items': purchaseItemsStore,
      'dayExpenses': dayExpensesStore,
      'day_expenses': dayExpensesStore,
      'financeAuditLogs': financeAuditStore,
      'finance_audit': financeAuditStore,
      'comboPacks': comboPacksStore,
      'combo_packs': comboPacksStore,
      'comboRedemptions': comboRedemptionsStore,
      'combo_redemptions': comboRedemptionsStore,
      'onlineBookings': onlineBookingsStore,
      'online_bookings': onlineBookingsStore
    };

    let processedCount = 0;
    for (const item of items) {
      const { table, action, payload } = item;
      const targetStore = storesMap[table];
      if (!targetStore || !payload || !payload.id) continue;

      if (action === 'delete') {
        targetStore.delete(payload.id, table);
      } else {
        targetStore.upsert(payload, table);
      }
      processedCount++;
    }

    res.json({ success: true, processedCount, serverTime: new Date().toISOString() });
  } catch (err) {
    console.error('[sync-batch error]', err);
    res.status(500).json({ success: false, error: String(err) });
  }
});

// ─── ABSTRACT ACTIVITY SALES ENDPOINTS (ASIA/KOLKATA 3-MONTH VALIDATION) ─────
const getKolkataTodayStr = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
const getKolkataThreeMonthsAgoStr = () => {
  const today = getKolkataTodayStr();
  const [y, m, d] = today.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1 - 3, d)).toISOString().slice(0, 10);
};

// ─── TERMINAL CONFIGURATION & ATOMIC INVOICE SEQUENCE API ─────────────────────
app.get('/api/terminal/config', (req, res) => {
  try {
    res.json({ success: true, config: sqliteGetTerminalConfig() });
  } catch (err) {
    res.status(500).json({ success: false, error: String(err) });
  }
});

app.post('/api/terminal/config', (req, res) => {
  try {
    const result = sqliteSaveTerminalConfig(req.body || {});
    res.status(result.success ? 200 : 400).json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: String(err) });
  }
});

app.post('/api/terminal/invoice/allocate', (req, res) => {
  try {
    const result = sqliteAllocateInvoiceNumber(req.body || {});
    const status = result.success ? 200 : (result.code === 'RECONCILIATION_REQUIRED' || result.code === 'RANGE_EXHAUSTED' ? 409 : 400);
    res.status(status).json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: String(err) });
  }
});

app.post('/api/terminal/invoice/reconcile', (req, res) => {
  try {
    const { confirmedCurrentSeq } = req.body || {};
    const result = sqliteReconcileInvoiceSequence(confirmedCurrentSeq);
    res.status(result.success ? 200 : 400).json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: String(err) });
  }
});

app.post('/api/terminal/sync-status', (req, res) => {
  try {
    const { lastSuccessfulSyncAt } = req.body || {};
    res.json(sqliteUpdateTerminalSyncStatus(lastSuccessfulSyncAt));
  } catch (err) {
    res.status(500).json({ success: false, error: String(err) });
  }
});

app.post('/api/abstract-sales/batch', (req, res) => {
  try {
    const { rows, terminalRows } = req.body || {};
    if (!Array.isArray(rows) && !Array.isArray(terminalRows)) {
      return res.status(400).json({ success: false, message: 'rows or terminalRows array required' });
    }
    const upserted = Array.isArray(rows) ? sqliteUpsertActivityAbstracts(rows) : 0;
    const terminalUpserted = Array.isArray(terminalRows) ? sqliteUpsertTerminalAbstracts(terminalRows) : 0;
    res.json({ success: true, upserted, terminalUpserted });
  } catch (err) {
    res.status(500).json({ success: false, error: String(err) });
  }
});

app.get('/api/abstract-sales', (req, res) => {
  try {
    const { startDate, endDate, mode = 'online' } = req.query;
    const today = getKolkataTodayStr();
    const minDate = getKolkataThreeMonthsAgoStr();
    const from = String(startDate || today);
    const to = String(endDate || today);

    if (mode === 'online') {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
        return res.status(400).json({ success: false, message: 'Invalid date format. Use YYYY-MM-DD.' });
      }
      if (from > to) {
        return res.status(400).json({ success: false, message: 'From Date cannot be later than To Date.' });
      }
      if (from < minDate) {
        return res.status(400).json({ success: false, message: `Online dashboard restricts dates to latest rolling 3 months (from ${minDate}).` });
      }
      if (to > today) {
        return res.status(400).json({ success: false, message: `Future dates beyond ${today} are not allowed.` });
      }
    }

    const rows = sqliteGetActivityAbstracts(from, to);
    const terminalRows = sqliteGetTerminalAbstracts(from, to);
    res.json({ success: true, rows, terminalRows, minDate, maxDate: today });
  } catch (err) {
    res.status(500).json({ success: false, error: String(err) });
  }
});

// ─── ATOMIC COMBO REDEMPTION ──────────────────────────────────────────────────
app.post('/api/combo-redemptions/atomic', (req, res) => {
  const result = sqliteRedeemComboAtomic(req.body);
  if (!result.success) {
    const status = result.code === 'OVER_REDEMPTION' || result.code === 'DUPLICATE_REDEMPTION' ? 409 : 400;
    return res.status(status).json(result);
  }
  res.json(result);
});

// ─── SQLITE BACKUP & RECOVERY ENDPOINTS ───────────────────────────────────────
app.get('/api/sqlite/stats', (req, res) => {
  try {
    res.json({ success: true, ...sqliteGetStats() });
  } catch (err) {
    res.status(500).json({ success: false, error: String(err) });
  }
});

app.get('/api/backups', (req, res) => {
  res.json(sqliteListBackups());
});

app.post('/api/backups/create', (req, res) => {
  const result = sqliteCreateVerifiedBackup();
  res.status(result.success ? 200 : 500).json(result);
});

app.post('/api/backups/restore', (req, res) => {
  const { filename } = req.body || {};
  const result = sqliteRestoreBackup(filename);
  res.status(result.success ? 200 : 400).json(result);
});

app.get('/api/backups/download/:filename', (req, res) => {
  const filePath = getBackupFilePath(req.params.filename);
  if (!filePath) return res.status(404).json({ success: false, message: 'Backup not found' });
  res.download(filePath);
});

if (fs.existsSync(distPath)) {
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/')) return next();
    res.sendFile(path.join(distPath, 'index.html'));
  });
}

if (!process.env.VERCEL) {
  const PORT = process.env.PORT || 5000;
  app.listen(PORT, () => console.log(`[server] Listening on port ${PORT}`));
}

export default app;

