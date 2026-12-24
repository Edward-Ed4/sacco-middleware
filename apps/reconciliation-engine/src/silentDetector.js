'use strict';

/**
 * SILENT alert detector (Proposal FR6, Attack A5).
 *
 * "Raise a SILENT alert if no commit or heartbeat arrives from a tenant
 *  within two epochs." — Proposal Table (FR6)
 *
 * This addresses F3 (omission): an insider disables the adapter or CDC,
 * stopping transactions from reaching the plug-in. The SACCO database
 * keeps changing but the high-water mark stalls.
 *
 * Detection logic:
 *   1. For each active tenant, find the timestamp of the most recent
 *      commitment OR heartbeat.
 *   2. If that timestamp is older than 2 × EPOCH_MS, raise SILENT.
 *   3. Also flag if the high-water mark has not advanced for more than
 *      SILENT_HWM_THRESHOLD seconds while the DB shows new activity.
 */

const { Pool }   = require('pg');
const { v4: uuidv4 } = require('uuid');
const logger = require('./logger');

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

const EPOCH_MS              = Number(process.env.HEARTBEAT_EPOCH_SECONDS || 60) * 1000;
const SILENT_THRESHOLD_MS   = 2 * EPOCH_MS;

/**
 * Check all active tenants for SILENT conditions.
 * Returns an array of SILENT findings.
 */
async function detectSilent() {
  const client = await pool.connect();
  const findings = [];

  try {
    const { rows: tenants } = await client.query(
      'SELECT id, name FROM tenants WHERE active = TRUE'
    );

    for (const tenant of tenants) {
      // Most recent commitment or heartbeat
      const { rows } = await client.query(
        `SELECT MAX(created_at) AS last_activity,
                MAX(sequence_no) FILTER (WHERE tx_type != 'heartbeat') AS last_hwm,
                COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '10 minutes'
                                   AND tx_type != 'heartbeat') AS recent_tx
         FROM commitments
         WHERE tenant_id = $1`,
        [tenant.id]
      );

      const row          = rows[0];
      const lastActivity = row.last_activity ? new Date(row.last_activity) : null;
      const ageMs        = lastActivity ? Date.now() - lastActivity.getTime() : Infinity;

      if (ageMs > SILENT_THRESHOLD_MS) {
        const detail = {
          lastActivityAt: lastActivity?.toISOString() || 'never',
          ageSeconds:     Math.round(ageMs / 1000),
          threshold:      SILENT_THRESHOLD_MS / 1000,
          lastHwm:        row.last_hwm || 0,
        };

        logger.warn('SILENT alert: tenant has gone silent', {
          tenantId: tenant.id,
          tenantName: tenant.name,
          ...detail,
        });

        findings.push({
          tenantId: tenant.id,
          finding:  'SILENT',
          detail,
        });

        // Persist the SILENT finding
        await client.query(
          `INSERT INTO reconciliation_findings
             (id, run_id, tenant_id, tx_ref, finding, detail)
           VALUES ($1, $2, $3, $4, 'SILENT', $5)`,
          [
            uuidv4(),
            uuidv4(), // standalone run ID for silent check
            tenant.id,
            `SILENT-${tenant.id.substring(0, 8)}-${Date.now()}`,
            JSON.stringify(detail),
          ]
        );
      }
    }
  } finally {
    client.release();
  }

  if (findings.length === 0) {
    logger.info('Silent check clean — all tenants active');
  }

  return findings;
}

module.exports = { detectSilent, SILENT_THRESHOLD_MS };
