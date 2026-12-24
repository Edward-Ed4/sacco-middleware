'use strict';

/**
 * Attack Simulator — executes attacks from the catalogue against the
 * running prototype for evaluation (Proposal Section 3.7, Objective 4).
 *
 * This file is part of the evaluation harness, NOT production code.
 * It runs each attack, records whether it was detected, and reports
 * detection time. The evaluation protocol is frozen before implementation.
 *
 * Usage:
 *   node apps/reconciliation-engine/src/attackSimulator.js --attack A1
 *   node apps/reconciliation-engine/src/attackSimulator.js --all
 */

require('dotenv').config();
const { Pool }   = require('pg');
const { v4: uuidv4 } = require('uuid');
const logger = require('./logger');

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

// ── Attack implementations ────────────────────────────────────────────────────

const ATTACKS = {

  /**
   * A1 — Edit the amount of a committed row
   * Expected: MODIFIED at next reconciliation cycle
   */
  async A1(tenantId) {
    const { rows } = await pool.query(
      `SELECT id, tx_ref, amount FROM commitments
       WHERE tenant_id = $1 AND status = 'ANCHORED'
       ORDER BY RANDOM() LIMIT 1`,
      [tenantId]
    );
    if (!rows.length) return { skipped: true, reason: 'No anchored commitments' };
    const target     = rows[0];
    const newAmount  = Number(target.amount) * 0.5; // halve the amount

    await pool.query(
      'UPDATE commitments SET amount = $1 WHERE id = $2',
      [newAmount, target.id]
    );

    return {
      attackId:  'A1',
      targetId:  target.id,
      txRef:     target.tx_ref,
      original:  target.amount,
      tampered:  newAmount,
      expected:  'MODIFIED',
      timestamp: new Date().toISOString(),
    };
  },

  /**
   * A2 — Delete a committed row
   * Expected: DELETED + hash chain gap
   */
  async A2(tenantId) {
    const { rows } = await pool.query(
      `SELECT id, tx_ref FROM commitments
       WHERE tenant_id = $1 AND status = 'ANCHORED'
       ORDER BY sequence_no DESC LIMIT 1`,
      [tenantId]
    );
    if (!rows.length) return { skipped: true, reason: 'No anchored commitments' };
    const target = rows[0];

    await pool.query('DELETE FROM commitments WHERE id = $1', [target.id]);

    return {
      attackId: 'A2',
      targetId: target.id,
      txRef:    target.tx_ref,
      expected: 'DELETED + chain gap',
      timestamp: new Date().toISOString(),
    };
  },

  /**
   * A3 — Edit a row AND its audit-log entry together
   * Expected: MODIFIED (the log is irrelevant — leaf is recomputed from DB row)
   */
  async A3(tenantId) {
    const result = await ATTACKS.A1(tenantId);
    // Also simulate altering the alert log to remove any existing alerts
    await pool.query(
      `DELETE FROM alerts WHERE tenant_id = $1 AND created_at > NOW() - INTERVAL '1 minute'`,
      [tenantId]
    );
    return { ...result, attackId: 'A3', note: 'Log entry also cleared' };
  },

  /**
   * A5 — Disable adapter (simulate by stopping heartbeats)
   * Expected: SILENT alert after 2 epochs
   */
  async A5(tenantId) {
    // Simulate by backdating all recent commitments so the high-water mark appears stale
    await pool.query(
      `UPDATE commitments
       SET created_at = NOW() - INTERVAL '10 minutes'
       WHERE tenant_id = $1 AND created_at > NOW() - INTERVAL '5 minutes'`,
      [tenantId]
    );
    return {
      attackId: 'A5',
      expected: 'SILENT alert',
      note:     'Recent activity backdated to simulate silent period',
      timestamp: new Date().toISOString(),
    };
  },

  /**
   * A8 — Replay an old commit request (idempotency check)
   * Expected: Rejected — duplicate receipt ID
   */
  async A8(tenantId) {
    const { rows } = await pool.query(
      `SELECT receipt_id FROM commitments WHERE tenant_id = $1 LIMIT 1`,
      [tenantId]
    );
    if (!rows.length) return { skipped: true, reason: 'No commitments' };

    // Try to insert a duplicate with the same receipt_id
    try {
      await pool.query(
        `INSERT INTO commitments
           (id, tenant_id, tx_ref, tx_type, amount, acct_pseudo,
            tx_timestamp, sequence_no, salt_hex, leaf_hex, chain_hex,
            status, receipt_id, qr_payload, sms_code)
         VALUES ($1,$2,'REPLAY-TEST','deposit',100,'test',NOW(),999,
                 repeat('aa',16),repeat('bb',32),repeat('cc',32),
                 'PENDING',$3,'','')`,
        [uuidv4(), tenantId, rows[0].receipt_id]
      );
      return { attackId: 'A8', expected: 'Rejected', actual: 'INSERT SUCCEEDED — vulnerability!', severity: 'HIGH' };
    } catch (err) {
      return {
        attackId: 'A8',
        expected: 'Rejected',
        actual:   'Correctly rejected: ' + err.message.substring(0, 60),
        detected: true,
      };
    }
  },

};

// ── Main runner ───────────────────────────────────────────────────────────────
async function runAttack(attackId, tenantId) {
  const fn = ATTACKS[attackId];
  if (!fn) {
    logger.warn(`Attack ${attackId} not yet implemented in simulator`);
    return { attackId, skipped: true, reason: 'Not implemented' };
  }

  logger.info(`Running attack ${attackId}`, { tenantId });
  const start  = Date.now();
  const result = await fn(tenantId);
  result.durationMs = Date.now() - start;

  logger.info(`Attack ${attackId} executed`, result);
  return result;
}

async function runAll(tenantId) {
  const results = [];
  for (const id of Object.keys(ATTACKS)) {
    const r = await runAttack(id, tenantId);
    results.push(r);
    // Wait 2 seconds between attacks
    await new Promise(res => setTimeout(res, 2000));
  }
  return results;
}

module.exports = { runAttack, runAll, ATTACKS };

// CLI entry point
if (require.main === module) {
  const args     = process.argv.slice(2);
  const attackArg = args.find(a => a.startsWith('--attack='))?.split('=')[1];
  const all      = args.includes('--all');
  const tenantId = args.find(a => a.startsWith('--tenant='))?.split('=')[1]
    || '00000000-0000-0000-0000-000000000001';

  if (!attackArg && !all) {
    console.log('Usage: node attackSimulator.js --attack=A1 --tenant=UUID');
    console.log('       node attackSimulator.js --all --tenant=UUID');
    process.exit(0);
  }

  const run = all ? runAll(tenantId) : runAttack(attackArg, tenantId);
  run.then(r => { console.log(JSON.stringify(r, null, 2)); pool.end(); })
     .catch(err => { console.error(err); process.exit(1); });
}
