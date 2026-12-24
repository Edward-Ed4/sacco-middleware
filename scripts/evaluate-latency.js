#!/usr/bin/env node
'use strict';

/**
 * Latency evaluation script (Proposal Section 3.7, NFR1).
 *
 * Tests the commit endpoint at 25, 50, 100 and 200 requests per second.
 * Reports median, p95 and p99 added latency per load level.
 *
 * NFR1 target: p95 ≤ 50 ms at 100 req/s, 1 KB payloads, 4-vCPU machine.
 *
 * Usage:
 *   node scripts/evaluate-latency.js --rps=100 --duration=30
 *   node scripts/evaluate-latency.js --all
 */

const crypto = require('crypto');

const GATEWAY = process.env.GATEWAY_URL || 'http://localhost:3000';
const LEVELS  = [25, 50, 100, 200];

function computeHmac(body, hmacKeyHex) {
  return crypto
    .createHmac('sha256', Buffer.from(hmacKeyHex, 'hex'))
    .update(body)
    .digest('hex');
}

function percentile(sorted, p) {
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, idx)];
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function sendCommit(apiKey, hmacKey, seqNo) {
  const body = JSON.stringify({
    tx_ref:       `EVAL-${Date.now()}-${seqNo}`,
    tx_type:      'deposit',
    amount:       Math.floor(Math.random() * 500000 + 10000),
    acct_pseudo:  crypto.createHash('sha256').update(`acc-${seqNo}`).digest('hex'),
    tx_timestamp: new Date().toISOString(),
    sequence_no:  seqNo,
  });

  const hmac  = computeHmac(body, hmacKey);
  const start = Date.now();

  const res = await fetch(`${GATEWAY}/v1/commit`, {
    method:  'POST',
    headers: {
      'Content-Type':    'application/json',
      'X-API-Key':       apiKey,
      'X-Request-HMAC':  hmac,
    },
    body,
  });

  const latency = Date.now() - start;
  const ok      = res.status === 202;
  return { latency, ok, status: res.status };
}

async function runLoadLevel(rps, durationSecs, apiKey, hmacKey) {
  const intervalMs  = 1000 / rps;
  const totalReqs   = rps * durationSecs;
  const latencies   = [];
  const errors      = [];
  let   seqNo       = Math.floor(Math.random() * 100000);

  console.log(`\n  Testing ${rps} req/s for ${durationSecs}s (${totalReqs} total requests)...`);

  const promises = [];
  for (let i = 0; i < totalReqs; i++) {
    const p = sendCommit(apiKey, hmacKey, seqNo++).then(r => {
      if (r.ok) latencies.push(r.latency);
      else errors.push(r.status);
    }).catch(err => errors.push(err.message));
    promises.push(p);
    if (i < totalReqs - 1) await sleep(intervalMs);
  }

  await Promise.all(promises);
  latencies.sort((a, b) => a - b);

  const result = {
    rps,
    durationSecs,
    totalSent:  totalReqs,
    successful: latencies.length,
    errors:     errors.length,
    median:     percentile(latencies, 50),
    p95:        percentile(latencies, 95),
    p99:        percentile(latencies, 99),
    min:        latencies[0] || 0,
    max:        latencies[latencies.length - 1] || 0,
    nfr1Pass:   percentile(latencies, 95) <= 50,
  };

  console.log(`  Results: median=${result.median}ms  p95=${result.p95}ms  p99=${result.p99}ms  errors=${result.errors}`);
  console.log(`  NFR1 (p95 ≤ 50ms): ${result.nfr1Pass ? '✓ PASS' : '✗ FAIL'}`);

  return result;
}

async function main() {
  const args       = process.argv.slice(2);
  const rpsArg     = Number(args.find(a => a.startsWith('--rps='))?.split('=')[1] || 100);
  const durArg     = Number(args.find(a => a.startsWith('--duration='))?.split('=')[1] || 30);
  const all        = args.includes('--all');

  console.log('\n' + '═'.repeat(60));
  console.log('  SACCO Middleware — Latency Evaluation (NFR1)');
  console.log('  Target: p95 ≤ 50ms at 100 req/s');
  console.log('═'.repeat(60));

  // Register test tenant
  console.log('\nRegistering evaluation tenant...');
  const regRes  = await fetch(`${GATEWAY}/v1/tenants/register`, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify({ name: 'Latency Eval Tenant' }),
  });
  const tenant  = await regRes.json();
  const apiKey  = tenant.apiKey;
  const hmacKey = tenant.hmacKeyHex;
  console.log(`Tenant registered: ${tenant.tenantId}`);

  const levels  = all ? LEVELS : [rpsArg];
  const results = [];

  for (const rps of levels) {
    const r = await runLoadLevel(rps, durArg, apiKey, hmacKey);
    results.push(r);
    await sleep(3000); // cool-down between levels
  }

  console.log('\n' + '═'.repeat(60));
  console.log('  Summary');
  console.log('═'.repeat(60));
  console.log('RPS'.padEnd(8) + 'Median'.padEnd(10) + 'p95'.padEnd(10) + 'p99'.padEnd(10) + 'Errors'.padEnd(8) + 'NFR1');
  for (const r of results) {
    console.log(
      String(r.rps).padEnd(8) +
      `${r.median}ms`.padEnd(10) +
      `${r.p95}ms`.padEnd(10) +
      `${r.p99}ms`.padEnd(10) +
      String(r.errors).padEnd(8) +
      (r.nfr1Pass ? '✓ PASS' : '✗ FAIL')
    );
  }
  console.log('');
}

main().catch(err => { console.error('Evaluation failed:', err.message); process.exit(1); });
