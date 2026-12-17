/**
 * DEUCE ADVENTURE PARK - PERMANENT LOCAL SQLITE DATABASE ENGINE
 * Path: %LOCALAPPDATA%\DeucePark\data\deuce.sqlite (with local fallback)
 * Automated daily & startup backup to: %LOCALAPPDATA%\DeucePark\data\backups\
 */

import { DatabaseSync } from 'node:sqlite';
import path from 'path';
import os from 'os';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let db = null;
let activeDataDir = '';
let activeDbPath = '';
let activeBackupDir = '';

/**
 * Resolve database directory with fallback
 */
function resolveDirectories() {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const primaryDir = path.join(localAppData, 'DeucePark', 'data');
  const primaryBackupDir = path.join(primaryDir, 'backups');

  try {
    fs.mkdirSync(primaryBackupDir, { recursive: true });
    activeDataDir = primaryDir;
    activeBackupDir = primaryBackupDir;
  } catch (err) {
    // Fallback to local workspace / portable drive directory
    const fallbackDir = path.resolve(__dirname, '..', 'data');
    const fallbackBackupDir = path.join(fallbackDir, 'backups');
    fs.mkdirSync(fallbackBackupDir, { recursive: true });
    activeDataDir = fallbackDir;
    activeBackupDir = fallbackBackupDir;
  }

  activeDbPath = path.join(activeDataDir, 'deuce.sqlite');
  return { activeDataDir, activeDbPath, activeBackupDir };
}

/**
 * Automatically create a backup file on startup / daily
 */
function createStartupBackup() {
  try {
    if (!fs.existsSync(activeDbPath)) return null;
    const stats = fs.statSync(activeDbPath);
    if (stats.size === 0) return null;

    const timestamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '_').split('.')[0];
    const backupName = `deuce_backup_${timestamp}.sqlite`;
    const backupPath = path.join(activeBackupDir, backupName);

    fs.copyFileSync(activeDbPath, backupPath);

    // Retain up to 30 most recent backups
    const files = fs.readdirSync(activeBackupDir)
      .filter(f => f.startsWith('deuce_backup_') && f.endsWith('.sqlite'))
      .sort()
      .reverse();

    if (files.length > 30) {
      for (let i = 30; i < files.length; i++) {
        try {
          fs.unlinkSync(path.join(activeBackupDir, files[i]));
        } catch (e) {}
      }
    }

    return backupPath;
  } catch (err) {
    console.error('[SQLite] Backup creation error:', err.message);
    return null;
  }
}

/**
 * Initialize SQLite database and tables
 */
export function initSqliteDb() {
  if (db) return db;

  resolveDirectories();
  createStartupBackup();

  db = new DatabaseSync(activeDbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');

  // 1. Station configuration
  db.exec(`
    CREATE TABLE IF NOT EXISTS station_configuration (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at TEXT
    );
  `);

  // 2. Operational Tickets Table
  db.exec(`
    CREATE TABLE IF NOT EXISTS tickets (
      id TEXT PRIMARY KEY,
      booking_id TEXT,
      customer_name TEXT,
      customer_phone TEXT,
      customer_email TEXT,
      activity_id TEXT,
      activity_name TEXT,
      package_id TEXT,
      package_name TEXT,
      date TEXT,
      time_slot TEXT,
      quantity INTEGER DEFAULT 1,
      price REAL DEFAULT 0,
      total_amount REAL DEFAULT 0,
      payment_status TEXT DEFAULT 'completed',
      payment_method TEXT DEFAULT 'cash',
      qr_code_value TEXT,
      computer_id TEXT,
      created_at TEXT,
      checked_in INTEGER DEFAULT 0,
      checked_in_at TEXT,
      is_synced INTEGER DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_tickets_date ON tickets(date);
    CREATE INDEX IF NOT EXISTS idx_tickets_computer_id ON tickets(computer_id);
    CREATE INDEX IF NOT EXISTS idx_tickets_qr ON tickets(qr_code_value);
  `);

  // 3. Online Bookings Cache & Offline Verification Table
  db.exec(`
    CREATE TABLE IF NOT EXISTS online_bookings_cache (
      id TEXT PRIMARY KEY,
      booking_ref TEXT UNIQUE,
      customer_name TEXT,
      customer_phone TEXT,
      customer_email TEXT,
      activity_id TEXT,
      activity_name TEXT,
      date TEXT,
      time_slot TEXT,
      quantity INTEGER DEFAULT 1,
      total_amount REAL DEFAULT 0,
      payment_status TEXT DEFAULT 'paid',
      payment_id TEXT,
      qr_pass_code TEXT,
      check_in_status TEXT DEFAULT 'CONFIRMED',
      checked_in_at TEXT,
      checked_in_by TEXT,
      computer_id TEXT,
      downloaded_at TEXT,
      sync_pending INTEGER DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_online_date ON online_bookings_cache(date);
    CREATE INDEX IF NOT EXISTS idx_online_qr ON online_bookings_cache(qr_pass_code);
    CREATE INDEX IF NOT EXISTS idx_online_ref ON online_bookings_cache(booking_ref);
  `);

  // 4. Daily Sales Summaries Table
  db.exec(`
    CREATE TABLE IF NOT EXISTS daily_sales_summaries (
      id TEXT PRIMARY KEY,
      business_date TEXT,
      computer_id TEXT,
      total_tickets INTEGER DEFAULT 0,
      single_kart_tickets INTEGER DEFAULT 0,
      double_kart_tickets INTEGER DEFAULT 0,
      silver_package_tickets INTEGER DEFAULT 0,
      golden_package_tickets INTEGER DEFAULT 0,
      total_gokart_sales REAL DEFAULT 0,
      air_rifle_sales REAL DEFAULT 0,
      horse_riding_sales REAL DEFAULT 0,
      car_simulator_sales REAL DEFAULT 0,
      moto_simulation_sales REAL DEFAULT 0,
      cash_total REAL DEFAULT 0,
      upi_total REAL DEFAULT 0,
      card_total REAL DEFAULT 0,
      total_sales REAL DEFAULT 0,
      last_synced_at TEXT,
      is_synced INTEGER DEFAULT 0,
      UNIQUE(business_date, computer_id)
    );
    CREATE INDEX IF NOT EXISTS idx_summaries_date ON daily_sales_summaries(business_date);
  `);

  // 5. Offline Sync Queue
  db.exec(`
    CREATE TABLE IF NOT EXISTS offline_sync_queue (
      id TEXT PRIMARY KEY,
      entity_type TEXT,
      entity_id TEXT,
      action TEXT,
      payload TEXT,
      created_at TEXT,
      status TEXT DEFAULT 'pending',
      retry_count INTEGER DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_sync_queue_status ON offline_sync_queue(status);
  `);

  // 6. Audit Logs
  db.exec(`
    CREATE TABLE IF NOT EXISTS audit_logs (
      id TEXT PRIMARY KEY,
      timestamp TEXT,
      computer_id TEXT,
      user_id TEXT,
      action TEXT,
      details TEXT
    );
  `);

  // 7. Activity-Wise Daily Abstract Sales Summaries (Permanent Local Retention)
  db.exec(`
    CREATE TABLE IF NOT EXISTS daily_activity_sales_summary (
      id TEXT PRIMARY KEY,
      business_date TEXT NOT NULL,
      terminal_id TEXT NOT NULL DEFAULT 'TERM-1',
      activity_id TEXT NOT NULL,
      activity_name TEXT NOT NULL,
      sales_count INTEGER NOT NULL DEFAULT 0,
      units_sold INTEGER NOT NULL DEFAULT 0,
      total_net_sales REAL NOT NULL DEFAULT 0,
      revision INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT,
      last_synced_at TEXT,
      UNIQUE(business_date, activity_id)
    );
    CREATE INDEX IF NOT EXISTS idx_activity_abstract_date ON daily_activity_sales_summary(business_date);
  `);

  // Safe column upgrades for existing SQLite databases
  const alterCols = [
    "ALTER TABLE daily_activity_sales_summary ADD COLUMN terminal_id TEXT NOT NULL DEFAULT 'TERM-1'",
    'ALTER TABLE daily_activity_sales_summary ADD COLUMN units_sold INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE daily_activity_sales_summary ADD COLUMN revision INTEGER NOT NULL DEFAULT 1',
    'ALTER TABLE daily_activity_sales_summary ADD COLUMN updated_at TEXT'
  ];
  for (const sql of alterCols) {
    try { db.exec(sql); } catch {}
  }

  // 8. Terminal-Wise Daily Abstract Sales Summaries
  db.exec(`
    CREATE TABLE IF NOT EXISTS daily_terminal_sales_summary (
      id TEXT PRIMARY KEY,
      business_date TEXT NOT NULL,
      terminal_id TEXT NOT NULL,
      invoice_count INTEGER NOT NULL DEFAULT 0,
      total_units INTEGER NOT NULL DEFAULT 0,
      gross_sales REAL NOT NULL DEFAULT 0,
      refund_amount REAL NOT NULL DEFAULT 0,
      net_sales REAL NOT NULL DEFAULT 0,
      cash_amount REAL NOT NULL DEFAULT 0,
      upi_amount REAL NOT NULL DEFAULT 0,
      card_amount REAL NOT NULL DEFAULT 0,
      other_payment_amount REAL NOT NULL DEFAULT 0,
      revision INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT,
      UNIQUE(business_date, terminal_id)
    );
    CREATE INDEX IF NOT EXISTS idx_terminal_abstract_date ON daily_terminal_sales_summary(business_date);
  `);

  // 9. Terminal Configuration & Independent Continuous Invoice Sequence
  db.exec(`
    CREATE TABLE IF NOT EXISTS terminal_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      terminal_id TEXT NOT NULL,
      terminal_name TEXT NOT NULL,
      invoice_start INTEGER NOT NULL DEFAULT 1000001,
      invoice_end INTEGER NOT NULL DEFAULT 1999999,
      current_invoice_seq INTEGER NOT NULL DEFAULT 1000000,
      cloud_reporting_enabled INTEGER NOT NULL DEFAULT 1,
      last_successful_sync_at TEXT,
      heartbeat_interval_minutes INTEGER NOT NULL DEFAULT 5,
      needs_seq_reconciliation INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT
    );
  `);

  const existingTermCfg = db.prepare('SELECT id FROM terminal_config WHERE id = 1').get();
  if (!existingTermCfg) {
    const defaultId = `TERM-${Math.random().toString(36).substring(2, 6).toUpperCase()}`;
    db.prepare(`
      INSERT INTO terminal_config (
        id, terminal_id, terminal_name, invoice_start, invoice_end,
        current_invoice_seq, cloud_reporting_enabled, heartbeat_interval_minutes,
        needs_seq_reconciliation, updated_at
      ) VALUES (1, ?, ?, 1000001, 1999999, 1000000, 1, 5, 0, ?)
    `).run(defaultId, 'Counter Terminal 1', new Date().toISOString());
  }

  // 10. Atomic Invoice Ledger & Idempotency Table (Never reused, never reset)
  db.exec(`
    CREATE TABLE IF NOT EXISTS invoice_ledger (
      invoice_number INTEGER PRIMARY KEY,
      idempotency_key TEXT UNIQUE,
      terminal_id TEXT NOT NULL,
      source_type TEXT,
      source_id TEXT,
      amount REAL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_invoice_ledger_key ON invoice_ledger(idempotency_key);
  `);

  // 11. Persistent Offline Cloud Abstract Sync Queue
  db.exec(`
    CREATE TABLE IF NOT EXISTS abstract_sync_queue (
      id TEXT PRIMARY KEY,
      target_table TEXT NOT NULL,
      payload TEXT NOT NULL,
      retry_count INTEGER NOT NULL DEFAULT 0,
      next_retry_at TEXT,
      created_at TEXT NOT NULL
    );
  `);

  // Schedule automatic daily backup check (once every 24h)
  if (!globalThis.__deuceDailyBackupTimer) {
    globalThis.__deuceDailyBackupTimer = setInterval(() => {
      createStartupBackup();
    }, 24 * 60 * 60 * 1000);
  }

  console.log(`[SQLite] Local database initialized at: ${activeDbPath}`);
  return db;
}

/**
 * Save or update local ticket
 */
export function sqliteSaveTicket(ticket) {
  const d = initSqliteDb();
  const stmt = d.prepare(`
    INSERT OR REPLACE INTO tickets (
      id, booking_id, customer_name, customer_phone, customer_email,
      activity_id, activity_name, package_id, package_name, date, time_slot,
      quantity, price, total_amount, payment_status, payment_method,
      qr_code_value, computer_id, created_at, checked_in, checked_in_at, is_synced
    ) VALUES (
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?
    )
  `);

  stmt.run(
    ticket.id,
    ticket.bookingId || ticket.booking_id || '',
    ticket.customerName || ticket.customer_name || 'Walk-in Guest',
    ticket.customerPhone || ticket.customer_phone || '',
    ticket.customerEmail || ticket.customer_email || '',
    ticket.activityId || ticket.activity_id || 'act-go-karting',
    ticket.activityName || ticket.activity_name || 'Go-Karting',
    ticket.packageId || ticket.package_id || '',
    ticket.packageName || ticket.package_name || '',
    ticket.date || new Date().toISOString().split('T')[0],
    ticket.timeSlot || ticket.time_slot || '',
    Number(ticket.quantity || 1),
    Number(ticket.price || 0),
    Number(ticket.totalAmount || ticket.total_amount || 0),
    ticket.paymentStatus || ticket.payment_status || 'completed',
    ticket.paymentMethod || ticket.payment_method || 'cash',
    ticket.qrCodeValue || ticket.qr_code_value || `DEUCE-TKT-${ticket.id}`,
    ticket.computerId || ticket.computer_id || 'DEUCE-COUNTER-01',
    ticket.createdAt || ticket.created_at || new Date().toISOString(),
    ticket.checkedIn || ticket.checked_in ? 1 : 0,
    ticket.checkedInAt || ticket.checked_in_at || null,
    ticket.isSynced || ticket.is_synced ? 1 : 0
  );

  return ticket;
}

/**
 * Get tickets from SQLite
 */
export function sqliteGetTickets({ date, computerId, limit = 100 } = {}) {
  const d = initSqliteDb();
  let query = 'SELECT * FROM tickets WHERE 1=1';
  const params = [];

  if (date) {
    query += ' AND date = ?';
    params.push(date);
  }
  if (computerId) {
    query += ' AND computer_id = ?';
    params.push(computerId);
  }
  query += ' ORDER BY created_at DESC LIMIT ?';
  params.push(limit);

  return d.prepare(query).all(...params);
}

/**
 * Save / Upsert Daily Sales Summary
 */
export function sqliteUpsertDailySummary(summary) {
  const d = initSqliteDb();
  const id = summary.id || `SUM-${summary.business_date || summary.businessDate}-${summary.computer_id || summary.computerId}`;
  const bDate = summary.business_date || summary.businessDate;
  const cId = summary.computer_id || summary.computerId;

  const stmt = d.prepare(`
    INSERT INTO daily_sales_summaries (
      id, business_date, computer_id, total_tickets, single_kart_tickets, double_kart_tickets,
      silver_package_tickets, golden_package_tickets, total_gokart_sales, air_rifle_sales,
      horse_riding_sales, car_simulator_sales, moto_simulation_sales, cash_total,
      upi_total, card_total, total_sales, last_synced_at, is_synced
    ) VALUES (
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?, ?
    )
    ON CONFLICT(business_date, computer_id) DO UPDATE SET
      total_tickets = excluded.total_tickets,
      single_kart_tickets = excluded.single_kart_tickets,
      double_kart_tickets = excluded.double_kart_tickets,
      silver_package_tickets = excluded.silver_package_tickets,
      golden_package_tickets = excluded.golden_package_tickets,
      total_gokart_sales = excluded.total_gokart_sales,
      air_rifle_sales = excluded.air_rifle_sales,
      horse_riding_sales = excluded.horse_riding_sales,
      car_simulator_sales = excluded.car_simulator_sales,
      moto_simulation_sales = excluded.moto_simulation_sales,
      cash_total = excluded.cash_total,
      upi_total = excluded.upi_total,
      card_total = excluded.card_total,
      total_sales = excluded.total_sales,
      last_synced_at = excluded.last_synced_at,
      is_synced = excluded.is_synced
  `);

  stmt.run(
    id,
    bDate,
    cId,
    Number(summary.total_tickets ?? summary.totalTickets ?? 0),
    Number(summary.single_kart_tickets ?? summary.singleKartTickets ?? 0),
    Number(summary.double_kart_tickets ?? summary.doubleKartTickets ?? 0),
    Number(summary.silver_package_tickets ?? summary.silverPackageTickets ?? 0),
    Number(summary.golden_package_tickets ?? summary.goldenPackageTickets ?? 0),
    Number(summary.total_gokart_sales ?? summary.totalGokartSales ?? 0),
    Number(summary.air_rifle_sales ?? summary.airRifleSales ?? 0),
    Number(summary.horse_riding_sales ?? summary.horseRidingSales ?? 0),
    Number(summary.car_simulator_sales ?? summary.carSimulatorSales ?? 0),
    Number(summary.moto_simulation_sales ?? summary.motoSimulationSales ?? 0),
    Number(summary.cash_total ?? summary.cashTotal ?? 0),
    Number(summary.upi_total ?? summary.upiTotal ?? 0),
    Number(summary.card_total ?? summary.cardTotal ?? 0),
    Number(summary.total_sales ?? summary.totalSales ?? 0),
    summary.last_synced_at || summary.lastSyncedAt || new Date().toISOString(),
    summary.is_synced || summary.isSynced ? 1 : 0
  );

  return { id, businessDate: bDate, computerId: cId };
}

/**
 * Get daily sales summaries
 */
export function sqliteGetDailySummaries({ fromDate, toDate, computerId } = {}) {
  const d = initSqliteDb();
  let query = 'SELECT * FROM daily_sales_summaries WHERE 1=1';
  const params = [];

  if (fromDate) {
    query += ' AND business_date >= ?';
    params.push(fromDate);
  }
  if (toDate) {
    query += ' AND business_date <= ?';
    params.push(toDate);
  }
  if (computerId) {
    query += ' AND computer_id = ?';
    params.push(computerId);
  }
  query += ' ORDER BY business_date DESC';

  return d.prepare(query).all(...params);
}

/**
 * Cache downloaded online bookings into local SQLite for offline operations
 */
export function sqliteCacheOnlineBookings(bookingsList) {
  const d = initSqliteDb();
  const stmt = d.prepare(`
    INSERT OR REPLACE INTO online_bookings_cache (
      id, booking_ref, customer_name, customer_phone, customer_email,
      activity_id, activity_name, date, time_slot, quantity,
      total_amount, payment_status, payment_id, qr_pass_code,
      check_in_status, checked_in_at, checked_in_by, computer_id,
      downloaded_at, sync_pending
    ) VALUES (
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?
    )
  `);

  const now = new Date().toISOString();
  d.exec('BEGIN TRANSACTION;');
  try {
    for (const b of bookingsList) {
      stmt.run(
        b.id || '',
        b.booking_ref || b.bookingRef || '',
        b.customer_name || b.customerName || '',
        b.customer_phone || b.customerPhone || '',
        b.customer_email || b.customerEmail || '',
        b.activity_id || b.activityId || '',
        b.activity_name || b.activityName || '',
        b.date || '',
        b.time_slot || b.timeSlot || '',
        Number(b.quantity || 1),
        Number(b.total_amount || b.totalAmount || 0),
        b.payment_status || b.paymentStatus || 'paid',
        b.payment_id || b.paymentId || '',
        b.qr_pass_code || b.qrPassCode || '',
        b.check_in_status || b.checkInStatus || 'CONFIRMED',
        b.checked_in_at || b.checkedInAt || null,
        b.checked_in_by || b.checkedInBy || null,
        b.computer_id || b.computerId || null,
        now,
        0
      );
    }
    d.exec('COMMIT;');
    return { count: bookingsList.length };
  } catch (err) {
    d.exec('ROLLBACK;');
    throw err;
  }
}

/**
 * Check-in an online ticket offline using the local SQLite cache
 */
export function sqliteCheckInOnlineBookingOffline(qrOrRef, scannedBy = 'Staff', computerId = 'DEUCE-COUNTER-01') {
  const d = initSqliteDb();
  const code = (qrOrRef || '').trim();

  const record = d.prepare(`
    SELECT * FROM online_bookings_cache
    WHERE qr_pass_code = ? OR booking_ref = ?
  `).get(code, code);

  if (!record) {
    return {
      success: false,
      notFound: true,
      message: 'Booking not found in local offline database. If newly booked, connect to internet to download bookings.'
    };
  }

  if (record.check_in_status === 'CHECKED_IN') {
    return {
      success: false,
      duplicate: true,
      message: `ALREADY CHECKED IN! This pass was redeemed on ${record.checked_in_at} by ${record.checked_in_by || 'Staff'} at ${record.computer_id || 'Counter'}.`,
      checkedInAt: record.checked_in_at,
      checkedInBy: record.checked_in_by
    };
  }

  const checkInTime = new Date().toISOString();
  d.prepare(`
    UPDATE online_bookings_cache
    SET check_in_status = 'CHECKED_IN',
        checked_in_at = ?,
        checked_in_by = ?,
        computer_id = ?,
        sync_pending = 1
    WHERE id = ?
  `).run(checkInTime, scannedBy, computerId, record.id);

  // Queue into offline sync queue
  const queueId = `QUEUE-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
  d.prepare(`
    INSERT INTO offline_sync_queue (id, entity_type, entity_id, action, payload, created_at, status)
    VALUES (?, ?, ?, ?, ?, ?, 'pending')
  `).run(
    queueId,
    'online_check_in',
    record.id,
    'check_in',
    JSON.stringify({ bookingId: record.id, qrOrRef: code, checkInTime, scannedBy, computerId }),
    checkInTime
  );

  return {
    success: true,
    offlineValidated: true,
    message: 'Check-in confirmed locally (Validated Offline - Pending Cloud Sync)',
    booking: {
      ...record,
      check_in_status: 'CHECKED_IN',
      checked_in_at: checkInTime,
      checked_in_by: scannedBy
    }
  };
}

/**
 * Get pending sync items
 */
export function sqliteGetPendingSyncItems() {
  const d = initSqliteDb();
  return d.prepare(`SELECT * FROM offline_sync_queue WHERE status = 'pending' ORDER BY created_at ASC`).all();
}

/**
 * Mark sync queue item completed
 */
export function sqliteMarkQueueItemDone(id) {
  const d = initSqliteDb();
  d.prepare(`UPDATE offline_sync_queue SET status = 'completed' WHERE id = ?`).run(id);
}

/**
 * Audit log
 */
export function sqliteLogAudit(computerId, userId, action, details) {
  const d = initSqliteDb();
  const id = `AUD-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
  d.prepare(`
    INSERT INTO audit_logs (id, timestamp, computer_id, user_id, action, details)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    id,
    new Date().toISOString(),
    computerId,
    userId,
    action,
    typeof details === 'object' ? JSON.stringify(details) : String(details)
  );
}

/**
 * Database health and statistics
 */
export function sqliteGetStats() {
  const d = initSqliteDb();
  const ticketCount = d.prepare('SELECT COUNT(*) as count FROM tickets').get().count;
  const onlineCount = d.prepare('SELECT COUNT(*) as count FROM online_bookings_cache').get().count;
  const summaryCount = d.prepare('SELECT COUNT(*) as count FROM daily_sales_summaries').get().count;
  const pendingSync = d.prepare("SELECT COUNT(*) as count FROM offline_sync_queue WHERE status = 'pending'").get().count;

  let fileSize = 0;
  try {
    fileSize = fs.statSync(activeDbPath).size;
  } catch (e) {}

  let backupCount = 0;
  try {
    backupCount = fs.readdirSync(activeBackupDir).filter(f => f.endsWith('.sqlite')).length;
  } catch (e) {}

  return {
    dbPath: activeDbPath,
    dataDir: activeDataDir,
    backupDir: activeBackupDir,
    fileSizeBytes: fileSize,
    fileSizeKb: (fileSize / 1024).toFixed(1),
    backupCount,
    ticketCount,
    onlineCount,
    summaryCount,
    pendingSync
  };
}

/**
 * Batch upsert activity-wise daily abstract sales summaries in SQLite
 */
export function sqliteUpsertActivityAbstracts(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return 0;
  const d = initSqliteDb();
  const stmt = d.prepare(`
    INSERT INTO daily_activity_sales_summary (
      id, business_date, terminal_id, activity_id, activity_name,
      sales_count, units_sold, total_net_sales, revision, updated_at, last_synced_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(business_date, activity_id) DO UPDATE SET
      terminal_id = excluded.terminal_id,
      activity_name = excluded.activity_name,
      sales_count = excluded.sales_count,
      units_sold = excluded.units_sold,
      total_net_sales = excluded.total_net_sales,
      revision = CASE
        WHEN excluded.revision >= daily_activity_sales_summary.revision THEN excluded.revision
        ELSE daily_activity_sales_summary.revision
      END,
      updated_at = excluded.updated_at,
      last_synced_at = excluded.last_synced_at
  `);

  let count = 0;
  const nowIso = new Date().toISOString();
  for (const r of rows) {
    if (!r || !r.business_date || !r.activity_id) continue;
    const termId = r.terminal_id || 'TERM-1';
    const id = r.id || `${r.business_date}_${termId}_${r.activity_id}`;
    stmt.run(
      id,
      r.business_date,
      termId,
      r.activity_id,
      r.activity_name || 'Activity',
      Number(r.sales_count) || 0,
      Number(r.units_sold ?? r.sales_count) || 0,
      Number(r.total_net_sales) || 0,
      Number(r.revision) || 1,
      r.updated_at || nowIso,
      r.last_synced_at || nowIso
    );
    count++;
  }
  return count;
}

/**
 * Query activity-wise daily abstract sales summaries from SQLite (supports unrestricted local dates)
 */
export function sqliteGetActivityAbstracts(startDate, endDate) {
  const d = initSqliteDb();
  let query = `
    SELECT id, business_date, terminal_id, activity_id, activity_name,
           sales_count, units_sold, total_net_sales, revision, updated_at, last_synced_at
    FROM daily_activity_sales_summary
    WHERE 1=1
  `;
  const params = [];
  if (startDate) {
    query += ' AND business_date >= ?';
    params.push(startDate);
  }
  if (endDate) {
    query += ' AND business_date <= ?';
    params.push(endDate);
  }
  query += ' ORDER BY business_date DESC, total_net_sales DESC';
  return d.prepare(query).all(...params);
}

/**
 * Batch upsert terminal-wise daily abstract sales summaries in SQLite
 */
export function sqliteUpsertTerminalAbstracts(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return 0;
  const d = initSqliteDb();
  const stmt = d.prepare(`
    INSERT INTO daily_terminal_sales_summary (
      id, business_date, terminal_id, invoice_count, total_units,
      gross_sales, refund_amount, net_sales, cash_amount, upi_amount,
      card_amount, other_payment_amount, revision, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(business_date, terminal_id) DO UPDATE SET
      invoice_count = excluded.invoice_count,
      total_units = excluded.total_units,
      gross_sales = excluded.gross_sales,
      refund_amount = excluded.refund_amount,
      net_sales = excluded.net_sales,
      cash_amount = excluded.cash_amount,
      upi_amount = excluded.upi_amount,
      card_amount = excluded.card_amount,
      other_payment_amount = excluded.other_payment_amount,
      revision = CASE
        WHEN excluded.revision >= daily_terminal_sales_summary.revision THEN excluded.revision
        ELSE daily_terminal_sales_summary.revision
      END,
      updated_at = excluded.updated_at
  `);

  let count = 0;
  const nowIso = new Date().toISOString();
  for (const r of rows) {
    if (!r || !r.business_date || !r.terminal_id) continue;
    const id = r.id || `${r.business_date}_${r.terminal_id}`;
    stmt.run(
      id,
      r.business_date,
      r.terminal_id,
      Number(r.invoice_count) || 0,
      Number(r.total_units) || 0,
      Number(r.gross_sales) || 0,
      Number(r.refund_amount) || 0,
      Number(r.net_sales) || 0,
      Number(r.cash_amount) || 0,
      Number(r.upi_amount) || 0,
      Number(r.card_amount) || 0,
      Number(r.other_payment_amount) || 0,
      Number(r.revision) || 1,
      r.updated_at || nowIso
    );
    count++;
  }
  return count;
}

export function sqliteGetTerminalAbstracts(startDate, endDate) {
  const d = initSqliteDb();
  let query = `
    SELECT id, business_date, terminal_id, invoice_count, total_units,
           gross_sales, refund_amount, net_sales, cash_amount, upi_amount,
           card_amount, other_payment_amount, revision, updated_at
    FROM daily_terminal_sales_summary
    WHERE 1=1
  `;
  const params = [];
  if (startDate) {
    query += ' AND business_date >= ?';
    params.push(startDate);
  }
  if (endDate) {
    query += ' AND business_date <= ?';
    params.push(endDate);
  }
  query += ' ORDER BY business_date DESC';
  return d.prepare(query).all(...params);
}

// ─── TERMINAL CONFIGURATION & ATOMIC INVOICE SEQUENCE ─────────────────────────
export function sqliteGetTerminalConfig() {
  const d = initSqliteDb();
  const cfg = d.prepare('SELECT * FROM terminal_config WHERE id = 1').get();
  const maxLedgerRow = d.prepare(
    'SELECT MAX(invoice_number) as maxInv FROM invoice_ledger WHERE invoice_number BETWEEN ? AND ?'
  ).get(cfg.invoice_start, cfg.invoice_end);
  const remaining = Math.max(0, Number(cfg.invoice_end) - Number(cfg.current_invoice_seq));
  return {
    terminalId: cfg.terminal_id,
    terminalName: cfg.terminal_name,
    invoiceStart: Number(cfg.invoice_start),
    invoiceEnd: Number(cfg.invoice_end),
    currentInvoiceSeq: Number(cfg.current_invoice_seq),
    nextInvoiceNumber: Number(cfg.current_invoice_seq) + 1,
    remainingInvoices: remaining,
    rangeExhausted: Number(cfg.current_invoice_seq) >= Number(cfg.invoice_end),
    rangeWarning: remaining > 0 && remaining <= 1000,
    cloudReportingEnabled: Boolean(cfg.cloud_reporting_enabled),
    lastSuccessfulSyncAt: cfg.last_successful_sync_at || null,
    heartbeatIntervalMinutes: Number(cfg.heartbeat_interval_minutes) || 5,
    needsSeqReconciliation: Boolean(cfg.needs_seq_reconciliation),
    maxRecordedInvoiceInRange: maxLedgerRow?.maxInv ? Number(maxLedgerRow.maxInv) : null,
    updatedAt: cfg.updated_at
  };
}

export function sqliteSaveTerminalConfig(patch = {}) {
  const d = initSqliteDb();
  const current = d.prepare('SELECT * FROM terminal_config WHERE id = 1').get();
  const terminalId = String(patch.terminalId ?? current.terminal_id).trim();
  const terminalName = String(patch.terminalName ?? current.terminal_name).trim();
  const invoiceStart = Number(patch.invoiceStart ?? current.invoice_start);
  const invoiceEnd = Number(patch.invoiceEnd ?? current.invoice_end);
  let currentSeq = patch.currentInvoiceSeq !== undefined ? Number(patch.currentInvoiceSeq) : Number(current.current_invoice_seq);
  const cloudEnabled = patch.cloudReportingEnabled !== undefined ? (patch.cloudReportingEnabled ? 1 : 0) : current.cloud_reporting_enabled;
  const heartbeatMins = Math.max(1, Number(patch.heartbeatIntervalMinutes ?? current.heartbeat_interval_minutes) || 5);

  if (!terminalId || !/^[A-Za-z0-9_-]{2,40}$/.test(terminalId)) {
    return { success: false, message: 'Terminal ID must be 2-40 alphanumeric/dash/underscore characters.' };
  }
  if (!terminalName) {
    return { success: false, message: 'Terminal display name is required.' };
  }
  if (!Number.isInteger(invoiceStart) || !Number.isInteger(invoiceEnd) || invoiceStart <= 0 || invoiceEnd <= invoiceStart) {
    return { success: false, message: 'Invoice range must have valid positive integers with Start < End.' };
  }

  // Ensure currentSeq stays at or above the highest already-issued invoice in this range
  const maxRow = d.prepare(
    'SELECT MAX(invoice_number) as maxInv FROM invoice_ledger WHERE invoice_number BETWEEN ? AND ?'
  ).get(invoiceStart, invoiceEnd);
  const minAllowedSeq = maxRow?.maxInv ? Number(maxRow.maxInv) : invoiceStart - 1;
  if (currentSeq < minAllowedSeq) {
    currentSeq = minAllowedSeq;
  }
  if (currentSeq > invoiceEnd) {
    return { success: false, message: 'Current sequence cannot exceed Invoice Ending Number.' };
  }

  d.prepare(`
    UPDATE terminal_config SET
      terminal_id = ?,
      terminal_name = ?,
      invoice_start = ?,
      invoice_end = ?,
      current_invoice_seq = ?,
      cloud_reporting_enabled = ?,
      heartbeat_interval_minutes = ?,
      updated_at = ?
    WHERE id = 1
  `).run(
    terminalId,
    terminalName,
    invoiceStart,
    invoiceEnd,
    currentSeq,
    cloudEnabled,
    heartbeatMins,
    new Date().toISOString()
  );

  return { success: true, config: sqliteGetTerminalConfig() };
}

export function sqliteUpdateTerminalSyncStatus(lastSuccessfulSyncAt) {
  const d = initSqliteDb();
  const ts = lastSuccessfulSyncAt || new Date().toISOString();
  d.prepare('UPDATE terminal_config SET last_successful_sync_at = ?, updated_at = ? WHERE id = 1').run(ts, ts);
  return { success: true, lastSuccessfulSyncAt: ts };
}

export function sqliteReconcileInvoiceSequence(confirmedCurrentSeq) {
  const d = initSqliteDb();
  const cfg = d.prepare('SELECT * FROM terminal_config WHERE id = 1').get();
  const maxRow = d.prepare(
    'SELECT MAX(invoice_number) as maxInv FROM invoice_ledger WHERE invoice_number BETWEEN ? AND ?'
  ).get(cfg.invoice_start, cfg.invoice_end);
  const minAllowed = maxRow?.maxInv ? Number(maxRow.maxInv) : Number(cfg.invoice_start) - 1;
  const seq = Number(confirmedCurrentSeq);
  if (!Number.isInteger(seq) || seq < minAllowed || seq > Number(cfg.invoice_end)) {
    return {
      success: false,
      message: `Confirmed sequence must be between ${minAllowed} and ${cfg.invoice_end}.`
    };
  }
  d.prepare(`
    UPDATE terminal_config SET
      current_invoice_seq = ?,
      needs_seq_reconciliation = 0,
      updated_at = ?
    WHERE id = 1
  `).run(seq, new Date().toISOString());
  return { success: true, config: sqliteGetTerminalConfig() };
}

/**
 * Atomically allocate the next continuous numerical invoice number in SQLite.
 * Guarantees idempotency, never resets on daily closing, and never overflows into another terminal's range.
 */
export function sqliteAllocateInvoiceNumber({ idempotencyKey, sourceType = 'ticket', sourceId = '', amount = 0 } = {}) {
  const d = initSqliteDb();
  try {
    d.exec('BEGIN IMMEDIATE;');

    const cfg = d.prepare('SELECT * FROM terminal_config WHERE id = 1').get();
    if (cfg.needs_seq_reconciliation) {
      d.exec('ROLLBACK;');
      return {
        success: false,
        code: 'RECONCILIATION_REQUIRED',
        message: 'Database was restored from a backup. Reconcile the invoice sequence in Terminal Configuration before issuing new invoices.'
      };
    }

    if (idempotencyKey) {
      const existing = d.prepare('SELECT invoice_number FROM invoice_ledger WHERE idempotency_key = ?').get(String(idempotencyKey));
      if (existing) {
        d.exec('COMMIT;');
        const remaining = Math.max(0, Number(cfg.invoice_end) - Number(cfg.current_invoice_seq));
        return {
          success: true,
          invoiceNumber: String(existing.invoice_number),
          numericInvoiceNumber: Number(existing.invoice_number),
          terminalId: cfg.terminal_id,
          idempotentHit: true,
          remainingInvoices: remaining,
          rangeWarning: remaining <= 1000
        };
      }
    }

    let nextSeq = Number(cfg.current_invoice_seq) + 1;
    if (nextSeq < Number(cfg.invoice_start)) {
      nextSeq = Number(cfg.invoice_start);
    }

    if (nextSeq > Number(cfg.invoice_end)) {
      d.exec('ROLLBACK;');
      return {
        success: false,
        code: 'RANGE_EXHAUSTED',
        message: `Allocated invoice range (${cfg.invoice_start} - ${cfg.invoice_end}) is exhausted for ${cfg.terminal_id}. Please allocate a new non-overlapping range in Terminal Configuration.`
      };
    }

    // Safety check against invoice_ledger collisions
    while (d.prepare('SELECT 1 FROM invoice_ledger WHERE invoice_number = ?').get(nextSeq)) {
      nextSeq++;
      if (nextSeq > Number(cfg.invoice_end)) {
        d.exec('ROLLBACK;');
        return {
          success: false,
          code: 'RANGE_EXHAUSTED',
          message: `Allocated invoice range (${cfg.invoice_start} - ${cfg.invoice_end}) is exhausted.`
        };
      }
    }

    const nowIso = new Date().toISOString();
    d.prepare('UPDATE terminal_config SET current_invoice_seq = ?, updated_at = ? WHERE id = 1').run(nextSeq, nowIso);
    d.prepare(`
      INSERT INTO invoice_ledger (invoice_number, idempotency_key, terminal_id, source_type, source_id, amount, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      nextSeq,
      idempotencyKey ? String(idempotencyKey) : null,
      cfg.terminal_id,
      sourceType,
      sourceId,
      Number(amount) || 0,
      nowIso
    );

    d.exec('COMMIT;');
    const remaining = Math.max(0, Number(cfg.invoice_end) - nextSeq);
    return {
      success: true,
      invoiceNumber: String(nextSeq),
      numericInvoiceNumber: nextSeq,
      terminalId: cfg.terminal_id,
      idempotentHit: false,
      remainingInvoices: remaining,
      rangeWarning: remaining <= 1000
    };
  } catch (err) {
    try { d.exec('ROLLBACK;'); } catch {}
    return { success: false, code: 'DB_ERROR', message: String(err) };
  }
}

/**
 * Ensures combo_redemptions table exists in SQLite for atomic cross-counter redemption.
 */
function ensureComboTables(d) {
  d.exec(`
    CREATE TABLE IF NOT EXISTS combo_redemptions (
      id TEXT PRIMARY KEY,
      combo_pack_id TEXT NOT NULL,
      combo_pack_name TEXT,
      booking_id TEXT,
      ticket_id TEXT NOT NULL,
      activity_id TEXT NOT NULL,
      activity_name TEXT,
      redeemed_quantity INTEGER NOT NULL DEFAULT 1,
      remaining_quantity INTEGER NOT NULL DEFAULT 0,
      redeemed_by TEXT,
      terminal_id TEXT,
      redeemed_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_combo_redemptions_ticket_act
      ON combo_redemptions (ticket_id, activity_id);
  `);
}

/**
 * Authoritative atomic combo redemption using SQLite BEGIN IMMEDIATE transaction.
 * Prevents duplicate redemption and over-redemption across concurrent counters.
 */
export function sqliteRedeemComboAtomic(payload) {
  const d = initSqliteDb();
  ensureComboTables(d);

  const {
    id,
    comboPackId,
    comboPackName = '',
    bookingId = '',
    ticketId,
    activityId,
    activityName = '',
    redeemedQuantity = 1,
    allowedQuantity = 1,
    redeemedBy = 'staff',
    terminalId = 'counter-1'
  } = payload || {};

  if (!ticketId || !activityId) {
    return { success: false, code: 'INVALID_INPUT', message: 'ticketId and activityId are required.' };
  }

  const qtyToRedeem = Math.max(1, Number(redeemedQuantity) || 1);
  const maxAllowed = Math.max(1, Number(allowedQuantity) || 1);

  try {
    d.exec('BEGIN IMMEDIATE;');
    if (id) {
      const dup = d.prepare('SELECT id FROM combo_redemptions WHERE id = ?').get(id);
      if (dup) {
        d.exec('ROLLBACK;');
        return { success: false, code: 'DUPLICATE_REDEMPTION', message: 'This redemption ID was already processed.' };
      }
    }

    const row = d.prepare(
      'SELECT COALESCE(SUM(redeemed_quantity), 0) AS total_redeemed FROM combo_redemptions WHERE ticket_id = ? AND activity_id = ?'
    ).get(ticketId, activityId);

    const alreadyRedeemed = Number(row?.total_redeemed) || 0;
    if (alreadyRedeemed + qtyToRedeem > maxAllowed) {
      d.exec('ROLLBACK;');
      return {
        success: false,
        code: 'OVER_REDEMPTION',
        alreadyRedeemed,
        remainingQuantity: Math.max(0, maxAllowed - alreadyRedeemed),
        message: `Over-redemption blocked: ${alreadyRedeemed}/${maxAllowed} already redeemed for ${activityName || activityId}.`
      };
    }

    const remainingQuantity = Math.max(0, maxAllowed - (alreadyRedeemed + qtyToRedeem));
    const redemptionId = id || `crem-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const redeemedAt = new Date().toISOString();

    d.prepare(`
      INSERT INTO combo_redemptions (
        id, combo_pack_id, combo_pack_name, booking_id, ticket_id,
        activity_id, activity_name, redeemed_quantity, remaining_quantity,
        redeemed_by, terminal_id, redeemed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      redemptionId,
      comboPackId || '',
      comboPackName,
      bookingId,
      ticketId,
      activityId,
      activityName,
      qtyToRedeem,
      remainingQuantity,
      redeemedBy,
      terminalId,
      redeemedAt
    );

    d.exec('COMMIT;');
    return {
      success: true,
      redemption: {
        id: redemptionId,
        comboPackId: comboPackId || '',
        comboPackName,
        bookingId,
        ticketId,
        activityId,
        activityName,
        redeemedQuantity: qtyToRedeem,
        remainingQuantity,
        redeemedBy,
        terminalId,
        redeemedAt
      }
    };
  } catch (err) {
    try { d.exec('ROLLBACK;'); } catch {}
    return { success: false, code: 'DB_ERROR', message: String(err) };
  }
}

/**
 * List available SQLite backups with size and timestamps.
 */
export function sqliteListBackups() {
  initSqliteDb();
  try {
    const files = fs.readdirSync(activeBackupDir)
      .filter(f => f.startsWith('deuce_backup_') && f.endsWith('.sqlite'))
      .sort()
      .reverse();

    const backups = files.map(filename => {
      const fullPath = path.join(activeBackupDir, filename);
      const stat = fs.statSync(fullPath);
      return {
        filename,
        sizeBytes: stat.size,
        sizeKb: (stat.size / 1024).toFixed(1),
        createdAt: stat.mtime.toISOString()
      };
    });

    return {
      success: true,
      backupDir: activeBackupDir,
      lastBackupAt: backups[0]?.createdAt || null,
      backups
    };
  } catch (err) {
    return { success: false, backups: [], error: String(err) };
  }
}

/**
 * Create a manual SQLite backup and verify database integrity.
 */
export function sqliteCreateVerifiedBackup() {
  const d = initSqliteDb();
  try {
    // Flush WAL into main DB file before copying
    try { d.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch {}
    const integrity = d.prepare('PRAGMA integrity_check;').get();
    const isOk = integrity && Object.values(integrity)[0] === 'ok';
    if (!isOk) {
      return { success: false, message: 'SQLite integrity_check failed before backup.' };
    }
    const backupPath = createStartupBackup();
    if (!backupPath) {
      return { success: false, message: 'Failed to create backup file (DB may be empty).' };
    }
    const stat = fs.statSync(backupPath);
    return {
      success: true,
      filename: path.basename(backupPath),
      sizeBytes: stat.size,
      verified: true,
      createdAt: new Date().toISOString()
    };
  } catch (err) {
    return { success: false, message: String(err) };
  }
}

/**
 * Restore SQLite database from a named backup file (creates a pre-restore safety backup first).
 */
export function sqliteRestoreBackup(filename) {
  initSqliteDb();
  if (!filename || !/^deuce_backup_[A-Za-z0-9_]+\.sqlite$/.test(filename)) {
    return { success: false, message: 'Invalid backup filename.' };
  }
  const sourcePath = path.join(activeBackupDir, filename);
  if (!fs.existsSync(sourcePath)) {
    return { success: false, message: 'Backup file not found.' };
  }

  try {
    // Verify backup integrity before overwriting active DB
    const testDb = new DatabaseSync(sourcePath);
    const check = testDb.prepare('PRAGMA integrity_check;').get();
    testDb.close();
    if (!check || Object.values(check)[0] !== 'ok') {
      return { success: false, message: 'Backup file failed integrity verification.' };
    }

    // Create safety backup of current state before restoring
    createStartupBackup();

    if (db) {
      try { db.close(); } catch {}
      db = null;
    }

    fs.copyFileSync(sourcePath, activeDbPath);
    // Re-initialize connection and require invoice sequence reconciliation before issuing new invoices
    const restoredDb = initSqliteDb();
    try {
      restoredDb.prepare('UPDATE terminal_config SET needs_seq_reconciliation = 1, updated_at = ? WHERE id = 1')
        .run(new Date().toISOString());
    } catch {}
    return {
      success: true,
      restoredFrom: filename,
      restoredAt: new Date().toISOString(),
      needsSeqReconciliation: true
    };
  } catch (err) {
    return { success: false, message: String(err) };
  }
}

export function getBackupFilePath(filename) {
  initSqliteDb();
  if (!filename || !/^deuce_backup_[A-Za-z0-9_]+\.sqlite$/.test(filename)) return null;
  const fullPath = path.join(activeBackupDir, filename);
  return fs.existsSync(fullPath) ? fullPath : null;
}
