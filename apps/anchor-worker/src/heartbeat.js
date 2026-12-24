'use strict';

/**
 * Heartbeat generator — omission detection (Proposal Section 3.5 / FR6).
 *
 * Every epoch (default 60 seconds) the gateway signs a heartbeat per tenant
 * containing:
 *   - epoch number
 *   - latest chain value
 *   - sequence high-water mark
 *   - timestamp
 *
 * The heartbeat is included in the next Merkle batch even when no transactions
 * occurred. This means:
 *
 *   1. If the SACCO database keeps changing while the high-water mark stalls,
 *      a growing gap is visible — detecting adapter bypass (F3, A5).
 *
 *   2. If no heartbeat arrives within two epochs, the reconciliation engine
 *      raises a SILENT alert (FR6, A5) — detecting capture being disabled.
 *
 * The heartbeat is gateway-generated (not by the SACCO), so the SACCO cannot
 * fake a "clean" heartbeat while suppressing real transactions.
 */

const crypto = require('crypto');
const { Pool } = require('pg');
const { v4: uuidv4 } = require('uuid');
const { enqueueCommitment } = require('./heartbeatQueue');
const logger = require('./logger');

const pool        = new Pool({ connectionString: process.env.DATABASE_URL });
const EPOCH_MS    = Number(process.env.HEARTBEAT_EPOCH_SECONDS || 60) * 1000;
let   epochNumber = 0;

/**
 * Generate and enqueue heartbeats for all active tenants.
 * Called every EPOCH_MS by the worker's heartbeat timer.
 */
async function emitHeartbeats() {
  epochNumber++;
  const { rows: tenants } = await pool.query(
    'SELECT id, hmac_key_hex FROM tenants WHERE active = TRUE'
  );

  for (const tenant of tenants) {
    try {
      await emitHeartbeat(tenant.id, tenant.hmac_key_hex);
    } catch (err) {
      logger.error('Heartbeat failed for tenant', { tenantId: tenant.id, err: err.message });
    }
  }

  logger.info('Heartbeats emitted', { epoch: epochNumber, tenants: tenants.length });
}

async function emitHeartbeat(tenantId, hmacKeyHex) {
  // Fetch latest chain value and sequence number
  const { rows } = await pool.query(
    `SELECT chain_hex, sequence_no
     FROM commitments
     WHERE tenant_id = $1
     ORDER BY sequence_no DESC
     LIMIT 1`,
    [tenantId]
  );

  const latestChain = rows.length > 0 ? rows[0].chain_hex : '0'.repeat(64);
  const highWaterMark = rows.length > 0 ? Number(rows[0].sequence_no) : 0;

  const heartbeat = {
    type:          'HEARTBEAT',
    tenantId,
    epoch:         epochNumber,
    highWaterMark,
    latestChain,
    timestamp:     new Date().toISOString(),
  };

  // Sign the heartbeat with HMAC under the tenant key
  const signature = crypto
    .createHmac('sha256', Buffer.from(hmacKeyHex, 'hex'))
    .update(JSON.stringify(heartbeat))
    .digest('hex');

  // Compute a commitment leaf for the heartbeat (included in next Merkle batch)
  const salt    = crypto.randomBytes(16);
  const leafHex = crypto
    .createHash('sha256')
    .update(Buffer.from(JSON.stringify(heartbeat) + signature, 'utf8'))
    .update(salt)
    .digest('hex');

  const receiptId = uuidv4();

  // Store heartbeat as a special PENDING commitment
  await pool.query(
    `INSERT INTO commitments
       (id, tenant_id, tx_ref, tx_type, amount, acct_pseudo,
        tx_timestamp, sequence_no, salt_hex, leaf_hex, chain_hex,
        status, receipt_id, qr_payload, sms_code)
     VALUES ($1,$2,$3,'heartbeat',0,'system',$4,$5,$6,$7,$8,'PENDING',$9,'','')`,
    [
      uuidv4(), tenantId,
      `HB-${tenantId.substring(0,8)}-${epochNumber}`,
      heartbeat.timestamp,
      highWaterMark + 0.5,  // heartbeats use fractional seq to not disrupt the chain
      salt.toString('hex'),
      leafHex,
      latestChain,
      receiptId,
    ]
  );

  // Enqueue for anchoring
  await enqueueCommitment({
    tenantId,
    receiptId,
    leafHex,
    chainHex:   latestChain,
    sequenceNo: String(highWaterMark),
    type:       'HEARTBEAT',
    epoch:      String(epochNumber),
    signature,
  });
}

/**
 * Start the heartbeat timer.
 */
function startHeartbeatTimer() {
  logger.info('Heartbeat timer started', { epochMs: EPOCH_MS });
  setInterval(emitHeartbeats, EPOCH_MS);
  // Emit immediately on startup
  emitHeartbeats().catch(err =>
    logger.error('Initial heartbeat failed', { err: err.message })
  );
}

module.exports = { startHeartbeatTimer, emitHeartbeats, EPOCH_MS };
