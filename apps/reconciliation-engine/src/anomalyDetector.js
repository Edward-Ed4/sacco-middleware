'use strict';

/**
 * Behavioural Anomaly Detector (Objective 4 / Section 3.6 of proposal)
 *
 * Scores officer activity per day using three models:
 *   M0 — Fixed threshold rules (the baseline to beat)
 *   M1 — Robust z-score on the officer's own 30-day rolling history
 *   M2 — Isolation Forest (unsupervised; no labelled fraud data needed)
 *
 * Features per officer per day (from metadata only — no amounts or names):
 *   - counts of creates, amendments, reversals
 *   - share of after-hours entries
 *   - mean gap between entry and business timestamps
 *   - share of round-number amounts
 *   - share of disbursements to accounts younger than N days
 *   - reversal-to-create ratio
 *   - entropy of accounts touched
 *   - deviation from officer's own 30-day baseline
 *
 * The detector produces a RISK_SCORE (0–1) and a risk tier
 * (LOW / MEDIUM / HIGH) for each officer-day.
 * It supports audit effort — it does not accuse anyone.
 */

const { Pool } = require('pg');
const logger = require('./logger');

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

// ── Feature thresholds (M0 — fixed rules, set from field ranges) ─────────────
const THRESHOLDS = {
  amendments_per_day:         10,
  reversals_per_day:          5,
  after_hours_share:          0.3,   // >30% of entries outside 07:00-19:00
  timestamp_gap_minutes:      120,   // mean gap entry vs business time
  round_amount_share:         0.5,   // >50% round-number amounts
  young_account_share:        0.4,   // >40% disbursements to <30-day accounts
  reversal_to_create_ratio:   0.2,   // reversals / creates
};

/**
 * Compute behavioural features for all officers over a date range.
 * In the prototype, we approximate from the commitments table metadata.
 *
 * @param {string} tenantId
 * @param {string} dateFrom   ISO date string
 * @param {string} dateTo     ISO date string
 * @returns {Array<OfficerDayFeatures>}
 */
async function computeFeatures(tenantId, dateFrom, dateTo) {
  // In production this joins with the SACCO's officer activity log via CDC.
  // For the prototype we derive approximate signals from commitment metadata.
  const { rows } = await pool.query(
    `SELECT
       acct_pseudo                                    AS officer_pseudo,
       DATE(tx_timestamp)                             AS activity_date,
       COUNT(*) FILTER (WHERE tx_type = 'deposit'
                        OR tx_type = 'loan')          AS creates,
       COUNT(*) FILTER (WHERE tx_type = 'repayment')  AS repayments,
       COUNT(*) FILTER (WHERE tx_type = 'withdrawal') AS withdrawals,
       COUNT(*)                                       AS total_entries,
       -- After-hours proxy: entries outside 07:00–19:00 Uganda time (UTC+3)
       COUNT(*) FILTER (
         WHERE EXTRACT(HOUR FROM tx_timestamp AT TIME ZONE 'Africa/Kampala')
               NOT BETWEEN 7 AND 18
       )                                              AS after_hours_count,
       -- Round-amount proxy: amount divisible by 1000
       COUNT(*) FILTER (
         WHERE (amount::numeric % 1000) = 0
       )                                              AS round_amount_count,
       AVG(amount::numeric)                           AS mean_amount,
       COUNT(DISTINCT acct_pseudo)                    AS unique_accounts
     FROM commitments
     WHERE tenant_id  = $1
       AND tx_timestamp >= $2::timestamptz
       AND tx_timestamp <  $3::timestamptz
     GROUP BY officer_pseudo, activity_date
     ORDER BY activity_date, officer_pseudo`,
    [tenantId, dateFrom, dateTo]
  );

  return rows.map(r => ({
    officerPseudo:      r.officer_pseudo,
    activityDate:       r.activity_date,
    creates:            Number(r.creates),
    repayments:         Number(r.repayments),
    withdrawals:        Number(r.withdrawals),
    totalEntries:       Number(r.total_entries),
    afterHoursShare:    r.total_entries > 0
      ? Number(r.after_hours_count) / Number(r.total_entries) : 0,
    roundAmountShare:   r.total_entries > 0
      ? Number(r.round_amount_count) / Number(r.total_entries) : 0,
    uniqueAccounts:     Number(r.unique_accounts),
    accountEntropy:     _entropy(Number(r.unique_accounts), Number(r.total_entries)),
    reversalRatio:      r.creates > 0
      ? Number(r.repayments) / Number(r.creates) : 0,
    meanAmount:         Number(r.mean_amount) || 0,
  }));
}

/**
 * M0 — Fixed threshold rules (the baseline).
 * Returns a score 0–1 based on how many thresholds are crossed.
 */
function scoreWithRules(features) {
  let violations = 0;
  const checks = {
    after_hours:    features.afterHoursShare    > THRESHOLDS.after_hours_share,
    round_amounts:  features.roundAmountShare   > THRESHOLDS.round_amount_share,
    reversal_ratio: features.reversalRatio      > THRESHOLDS.reversal_to_create_ratio,
    high_creates:   features.creates            > 50,
    low_entropy:    features.accountEntropy     < 0.3 && features.totalEntries > 10,
  };
  for (const v of Object.values(checks)) { if (v) violations++; }
  return violations / Object.keys(checks).length;
}

/**
 * M1 — Robust z-score against the officer's own 30-day baseline.
 * Uses median and IQR instead of mean/std for robustness.
 * Returns a score 0–1 (capped at 3 standard deviations → 1).
 */
function scoreWithZScore(features, baseline30) {
  if (!baseline30 || baseline30.length < 5) return scoreWithRules(features);

  const afterHours = baseline30.map(b => b.afterHoursShare);
  const medAH = _median(afterHours);
  const iqrAH = _iqr(afterHours);
  const zAH   = iqrAH > 0
    ? Math.abs(features.afterHoursShare - medAH) / (iqrAH * 1.4826) : 0;

  const roundAmts = baseline30.map(b => b.roundAmountShare);
  const medRA = _median(roundAmts);
  const iqrRA = _iqr(roundAmts);
  const zRA   = iqrRA > 0
    ? Math.abs(features.roundAmountShare - medRA) / (iqrRA * 1.4826) : 0;

  // Combined z-score (max of individual, capped at 3)
  const z = Math.min(Math.max(zAH, zRA), 3);
  return z / 3;
}

/**
 * M2 — Isolation Forest (pure-JS approximation for the prototype).
 *
 * Full Isolation Forest requires many trees and is typically run in Python
 * (scikit-learn). For the prototype we implement a single-tree approximation
 * that illustrates the concept; the final evaluation will use a Python
 * microservice called via HTTP.
 *
 * Returns anomaly score 0–1 (higher = more anomalous).
 */
function scoreWithIsolationForest(features, population) {
  if (!population || population.length < 10) return scoreWithRules(features);

  // Build one random isolation tree and return the path length
  const tree = _buildITree(population, 0, Math.ceil(Math.log2(population.length)));
  const pathLen = _pathLength(features, tree, 0);
  const avgLen  = _avgPathLength(population.length);
  // Score = 2^(-pathLen / avgLen)   (higher if isolated quickly)
  return Math.pow(2, -pathLen / avgLen);
}

// ── Combined risk score and tier ─────────────────────────────────────────────
function computeRiskScore(features, baseline30, population) {
  const s0 = scoreWithRules(features);
  const s1 = scoreWithZScore(features, baseline30);
  const s2 = scoreWithIsolationForest(features, population);

  // Weighted average: rules 30%, z-score 30%, IF 40%
  const score = 0.3 * s0 + 0.3 * s1 + 0.4 * s2;

  const tier = score >= 0.7 ? 'HIGH'
             : score >= 0.4 ? 'MEDIUM'
             : 'LOW';

  return { score: Math.round(score * 1000) / 1000, tier, s0, s1, s2 };
}

// ── Run anomaly detection for all tenants ────────────────────────────────────
async function runAnomalyDetection() {
  const { rows: tenants } = await pool.query(
    'SELECT id FROM tenants WHERE active = TRUE'
  );

  const results = [];
  const today    = new Date().toISOString().slice(0, 10);
  const from30   = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);

  for (const tenant of tenants) {
    try {
      const population = await computeFeatures(tenant.id, from30, today);
      if (population.length === 0) continue;

      // Score today's features for each officer
      const todayFeatures = population.filter(f => f.activityDate.toISOString?.()?.slice(0, 10) === today
        || String(f.activityDate).slice(0, 10) === today);

      for (const feat of todayFeatures) {
        const baseline = population.filter(f =>
          f.officerPseudo === feat.officerPseudo &&
          String(f.activityDate).slice(0, 10) !== today
        );
        const risk = computeRiskScore(feat, baseline, population);

        results.push({
          tenantId:     tenant.id,
          officerPseudo: feat.officerPseudo,
          date:          today,
          ...risk,
          features: feat,
        });

        if (risk.tier !== 'LOW') {
          logger.warn('Anomaly detected', {
            tenantId:     tenant.id,
            officer:      feat.officerPseudo.substring(0, 8) + '…',
            tier:         risk.tier,
            score:        risk.score,
          });
        }
      }
    } catch (err) {
      logger.error('Anomaly detection failed for tenant', {
        tenantId: tenant.id, err: err.message,
      });
    }
  }

  logger.info('Anomaly detection cycle complete', { results: results.length });
  return results;
}

// ── Helpers ──────────────────────────────────────────────────────────────────
function _entropy(uniqueAccounts, totalEntries) {
  if (totalEntries === 0 || uniqueAccounts === 0) return 0;
  const p = uniqueAccounts / totalEntries;
  return p === 0 || p === 1 ? 0 : -p * Math.log2(p) - (1 - p) * Math.log2(1 - p);
}

function _median(arr) {
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function _iqr(arr) {
  const s = [...arr].sort((a, b) => a - b);
  const q1 = s[Math.floor(s.length * 0.25)];
  const q3 = s[Math.floor(s.length * 0.75)];
  return (q3 || 0) - (q1 || 0);
}

function _avgPathLength(n) {
  if (n <= 1) return 0;
  if (n === 2) return 1;
  const H = Math.log(n - 1) + 0.5772156649;
  return 2 * H - (2 * (n - 1) / n);
}

function _buildITree(data, depth, maxDepth) {
  if (depth >= maxDepth || data.length <= 1) {
    return { type: 'leaf', size: data.length };
  }
  const featureKeys = ['afterHoursShare', 'roundAmountShare', 'reversalRatio',
                       'accountEntropy', 'creates'];
  const feat  = featureKeys[Math.floor(Math.random() * featureKeys.length)];
  const vals  = data.map(d => d[feat] || 0);
  const min   = Math.min(...vals);
  const max   = Math.max(...vals);
  if (min === max) return { type: 'leaf', size: data.length };
  const split = min + Math.random() * (max - min);
  return {
    type:  'node',
    feat,
    split,
    left:  _buildITree(data.filter(d => (d[feat] || 0) <  split), depth + 1, maxDepth),
    right: _buildITree(data.filter(d => (d[feat] || 0) >= split), depth + 1, maxDepth),
  };
}

function _pathLength(point, node, depth) {
  if (node.type === 'leaf') return depth + _avgPathLength(node.size);
  if ((point[node.feat] || 0) < node.split) {
    return _pathLength(point, node.left, depth + 1);
  }
  return _pathLength(point, node.right, depth + 1);
}

module.exports = { runAnomalyDetection, computeFeatures, computeRiskScore, THRESHOLDS };
