import assert from 'node:assert/strict';
import {
  initSqliteDb,
  sqliteRedeemComboAtomic,
  sqliteListBackups,
  sqliteCreateVerifiedBackup,
} from '../api/sqliteDb.js';

console.log('--- DEUCE Supabase Optimization & Offline-First Verification ---');

// 1. Initialize SQLite
const db = initSqliteDb();
assert.ok(db, 'SQLite DB initialized');

// 2. Test Atomic Combo Redemption (Normal, Duplicate ID, Over-Redemption)
const testTicketId = `tkt-verify-${Date.now()}`;
const testRedeemId = `crem-verify-${Date.now()}`;

const res1 = sqliteRedeemComboAtomic({
  id: testRedeemId,
  comboPackId: 'combo-test-1',
  comboPackName: 'Test Adventure Combo',
  ticketId: testTicketId,
  activityId: 'act-go-karting',
  activityName: 'Go Karting',
  redeemedQuantity: 1,
  allowedQuantity: 2,
  redeemedBy: 'staff-1',
  terminalId: 'counter-1',
});
assert.equal(res1.success, true, 'First redemption should succeed');
assert.equal(res1.redemption.remainingQuantity, 1, 'Remaining quantity should be 1');

const resDup = sqliteRedeemComboAtomic({
  id: testRedeemId,
  comboPackId: 'combo-test-1',
  ticketId: testTicketId,
  activityId: 'act-go-karting',
  redeemedQuantity: 1,
  allowedQuantity: 2,
});
assert.equal(resDup.success, false, 'Duplicate redemption ID must be blocked');
assert.equal(resDup.code, 'DUPLICATE_REDEMPTION');

const res2 = sqliteRedeemComboAtomic({
  comboPackId: 'combo-test-1',
  ticketId: testTicketId,
  activityId: 'act-go-karting',
  redeemedQuantity: 1,
  allowedQuantity: 2,
  terminalId: 'counter-2',
});
assert.equal(res2.success, true, 'Second valid redemption should succeed');
assert.equal(res2.redemption.remainingQuantity, 0, 'Remaining quantity should now be 0');

const resOver = sqliteRedeemComboAtomic({
  comboPackId: 'combo-test-1',
  ticketId: testTicketId,
  activityId: 'act-go-karting',
  redeemedQuantity: 1,
  allowedQuantity: 2,
  terminalId: 'counter-3',
});
assert.equal(resOver.success, false, 'Over-redemption must be blocked');
assert.equal(resOver.code, 'OVER_REDEMPTION');

// Clean up test rows from SQLite
db.prepare('DELETE FROM combo_redemptions WHERE ticket_id = ?').run(testTicketId);

// 3. Test Verified Backup Creation & Listing
const backupRes = sqliteCreateVerifiedBackup();
assert.equal(backupRes.success, true, 'Verified SQLite backup should succeed');
assert.equal(backupRes.verified, true, 'Backup should pass integrity_check');

const listRes = sqliteListBackups();
assert.equal(listRes.success, true, 'Backup listing should succeed');
assert.ok(listRes.backups.length > 0, 'At least one backup should exist');

console.log('✅ All SQLite atomic combo redemption & verified backup checks passed!');
