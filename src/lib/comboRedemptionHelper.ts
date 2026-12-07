/**
 * DEUCE OS — Authoritative & Offline-Safe Combo Package Redemption
 *
 * Prevents duplicate redemption, over-redemption, and conflicting updates
 * across counters and activity stations.
 */

import { db } from '../db/db';
import { supabase, isSupabaseConfigured } from './supabase';
import { syncEngine } from './syncEngine';
import { supabaseTelemetry } from './supabaseTelemetry';

export interface ComboRedemptionRequest {
  comboPackId: string;
  comboPackName?: string;
  bookingId?: string;
  ticketId: string;
  customerName?: string;
  customerPhone?: string;
  activityId: string;
  activityName?: string;
  redeemedQuantity: number;
  allowedQuantity: number;
  redeemedBy?: string;
  terminalId?: string;
}

export interface ComboRedemptionResult {
  success: boolean;
  source: 'local_server' | 'supabase_rpc' | 'offline_dexie';
  remainingQuantity: number;
  message: string;
  record?: any;
}

export async function redeemComboEntitlement(
  req: ComboRedemptionRequest
): Promise<ComboRedemptionResult> {
  const qty = Math.max(1, Number(req.redeemedQuantity) || 1);
  const allowed = Math.max(1, Number(req.allowedQuantity) || 1);
  const now = new Date().toISOString();
  const redemptionId = `crem-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

  // 1. Try Local Central Server (authoritative LAN SQLite transaction)
  try {
    const res = await fetch('/api/combo-redemptions/atomic', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...req, id: redemptionId }),
    });
    if (res.status === 409 || res.status === 400) {
      const errData = await res.json();
      return {
        success: false,
        source: 'local_server',
        remainingQuantity: errData.remainingQuantity ?? 0,
        message: errData.message || 'Redemption blocked by central server.',
      };
    }
    if (res.ok) {
      const data = await res.json();
      if (data?.success && data.redemption) {
        const record = { ...data.redemption, updatedAt: now };
        await db.comboRedemptions.put(record);
        await syncEngine.queueOperation('comboRedemptions', 'insert', record);
        return {
          success: true,
          source: 'local_server',
          remainingQuantity: record.remainingQuantity,
          message: 'Combo entitlement redeemed via central server.',
          record,
        };
      }
    }
  } catch {
    // Local Express server unreachable — fall through to Supabase RPC / Offline Dexie
  }

  // 2. Try Supabase Atomic RPC if online & not quota-restricted
  if (isSupabaseConfigured && supabase && (typeof navigator === 'undefined' || navigator.onLine) && !supabaseTelemetry.isQuotaExceeded()) {
    try {
      const { data, error } = await supabase.rpc('redeem_combo_atomic', {
        p_id: redemptionId,
        p_combo_pack_id: req.comboPackId,
        p_combo_pack_name: req.comboPackName || '',
        p_booking_id: req.bookingId || '',
        p_ticket_id: req.ticketId,
        p_activity_id: req.activityId,
        p_activity_name: req.activityName || '',
        p_redeemed_qty: qty,
        p_allowed_qty: allowed,
        p_redeemed_by: req.redeemedBy || 'staff',
        p_terminal_id: req.terminalId || 'counter',
      });
      if (!error && data) {
        supabaseTelemetry.recordRpc('redeem_combo_atomic', 512);
        const row = Array.isArray(data) ? data[0] : data;
        if (row && row.success === false) {
          return {
            success: false,
            source: 'supabase_rpc',
            remainingQuantity: row.remaining_quantity ?? 0,
            message: row.message || 'Over-redemption blocked.',
          };
        }
        if (row && row.success) {
          const remaining = row.remaining_quantity ?? Math.max(0, allowed - qty);
          const record: any = {
            id: redemptionId,
            comboPackId: req.comboPackId,
            comboPackName: req.comboPackName || '',
            bookingId: req.bookingId || '',
            ticketId: req.ticketId,
            customerName: req.customerName || '',
            customerPhone: req.customerPhone || '',
            activityId: req.activityId,
            activityName: req.activityName || '',
            totalQuantity: allowed,
            redeemedQuantity: qty,
            remainingQuantity: remaining,
            status: remaining === 0 ? 'fully_redeemed' : 'partially_redeemed',
            redeemedBy: req.redeemedBy || 'staff',
            terminalId: req.terminalId || 'counter',
            redeemedAt: now,
            createdAt: now,
            updatedAt: now,
          };
          await db.comboRedemptions.put(record);
          return {
            success: true,
            source: 'supabase_rpc',
            remainingQuantity: record.remainingQuantity,
            message: 'Combo entitlement redeemed atomically in cloud.',
            record,
          };
        }
      }
    } catch {}
  }

  // 3. Offline Policy: Atomic local IndexedDB transaction (prevents local double-redemption)
  return db.transaction('rw', db.comboRedemptions, async () => {
    const existing = await db.comboRedemptions
      .where('ticketId')
      .equals(req.ticketId)
      .filter((r: any) => r.activityId === req.activityId)
      .toArray();

    const alreadyRedeemed = existing.reduce((sum: number, r: any) => sum + (Number(r.redeemedQuantity) || 1), 0);
    if (alreadyRedeemed + qty > allowed) {
      return {
        success: false,
        source: 'offline_dexie',
        remainingQuantity: Math.max(0, allowed - alreadyRedeemed),
        message: `Offline over-redemption blocked: ${alreadyRedeemed}/${allowed} already redeemed locally.`,
      };
    }

    const remainingQuantity = Math.max(0, allowed - (alreadyRedeemed + qty));
    const record: any = {
      id: redemptionId,
      comboPackId: req.comboPackId,
      comboPackName: req.comboPackName || '',
      bookingId: req.bookingId || '',
      ticketId: req.ticketId,
      customerName: req.customerName || '',
      customerPhone: req.customerPhone || '',
      activityId: req.activityId,
      activityName: req.activityName || '',
      totalQuantity: allowed,
      redeemedQuantity: qty,
      remainingQuantity,
      status: remainingQuantity === 0 ? 'fully_redeemed' : 'partially_redeemed',
      redeemedBy: req.redeemedBy || 'staff',
      terminalId: req.terminalId || 'counter',
      redeemedAt: now,
      createdAt: now,
      updatedAt: now,
    };

    await db.comboRedemptions.put(record);
    await syncEngine.queueOperation('comboRedemptions', 'insert', record);

    return {
      success: true,
      source: 'offline_dexie',
      remainingQuantity,
      message: 'Combo entitlement redeemed offline (queued for sync).',
      record,
    };
  });
}
