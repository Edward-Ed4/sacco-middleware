'use strict';

require('dotenv').config();
const cron   = require('node-cron');
const logger = require('./logger');
const { runReconciliation }  = require('./reconciler');
const { sendAlerts }         = require('./alertService');
const { verifyAllChains }    = require('./chainVerifier');
const { detectSilent }       = require('./silentDetector');
const { runAnomalyDetection }= require('./anomalyDetector');
const { increment }          = require('./metrics');

const CRON       = process.env.RECONCILE_CRON       || '*/5 * * * *';
const ANOMALY_CRON = process.env.ANOMALY_CRON       || '0 */1 * * *'; // hourly

logger.info('Reconciliation engine starting', {
  reconcileCron: CRON,
  anomalyCron:   ANOMALY_CRON,
});

// ── Full reconciliation cycle ─────────────────────────────────────────────────
async function runFullCycle() {
  logger.info('Reconciliation cycle starting');
  try {
    // 1. Leaf-level reconciliation (VALID/MODIFIED/DELETED/UNANCHORED/PENDING/AMENDED)
    await runReconciliation();
    increment('reconciliation_runs_total');

    // 2. Hash chain integrity check (detects deletions via gaps)
    const chainBreaks = await verifyAllChains();
    if (chainBreaks.length > 0) {
      logger.warn('Hash chain breaks found', { count: chainBreaks.length });
      increment('findings_deleted_total', chainBreaks.length);
    }

    // 3. SILENT alert check (omission / adapter disabled — FR6, A5)
    const silentFindings = await detectSilent();
    if (silentFindings.length > 0) {
      increment('findings_unanchored_total', silentFindings.length);
    }

    // 4. Dispatch alerts for any new findings
    await sendAlerts();

    logger.info('Reconciliation cycle complete');
  } catch (err) {
    logger.error('Reconciliation cycle failed', { err: err.message });
  }
}

// ── Anomaly detection cycle (runs hourly, heavier ML workload) ────────────────
async function runAnomalyCycle() {
  logger.info('Anomaly detection cycle starting');
  try {
    const results = await runAnomalyDetection();
    const highRisk = results.filter(r => r.tier === 'HIGH');
    if (highRisk.length > 0) {
      logger.warn('HIGH risk officers detected', { count: highRisk.length });
      increment('findings_modified_total', highRisk.length);
    }
    logger.info('Anomaly detection cycle complete', {
      total: results.length,
      high:  highRisk.length,
      medium: results.filter(r => r.tier === 'MEDIUM').length,
    });
  } catch (err) {
    logger.error('Anomaly detection cycle failed', { err: err.message });
  }
}

// ── Boot ──────────────────────────────────────────────────────────────────────
// Run once immediately on startup
runFullCycle();

// Schedule reconciliation (default every 5 minutes)
cron.schedule(CRON, runFullCycle);

// Schedule anomaly detection (default hourly)
cron.schedule(ANOMALY_CRON, runAnomalyCycle);

// Run initial anomaly detection after 30s to let other services start
setTimeout(runAnomalyCycle, 30000);
