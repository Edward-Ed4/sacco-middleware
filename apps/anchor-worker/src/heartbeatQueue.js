'use strict';

/**
 * Thin wrapper around the Redis Streams queue for heartbeat records.
 * Heartbeats use the same stream as regular commitments but carry
 * a type=HEARTBEAT field so the reconciliation engine can distinguish them.
 */

const Redis = require('ioredis');
const logger = require('./logger');

const redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6379', {
  maxRetriesPerRequest: 3,
  retryStrategy: (times) => Math.min(times * 200, 2000),
});

redis.on('error', (err) => logger.error('Heartbeat Redis error', { err: err.message }));

const ANCHOR_STREAM = 'sacco:anchor:queue';

async function enqueueCommitment(fields) {
  const args = [];
  for (const [k, v] of Object.entries(fields)) {
    args.push(k, String(v));
  }
  return redis.xadd(ANCHOR_STREAM, '*', ...args);
}

module.exports = { enqueueCommitment, redis };
