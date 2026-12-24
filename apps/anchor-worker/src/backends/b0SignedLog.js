'use strict';

/**
 * Backend B0 — Operator-signed append-only log (the baseline).
 *
 * The operator signs each Merkle root with their Ed25519 key and appends
 * the entry to a local append-only log file. This is the simplest backend —
 * no external dependencies, no blockchain. It is the baseline that B1 and
 * B2 must beat.
 *
 * Security guarantee: strong against an outsider; fails if the operator
 * is malicious (they hold the signing key and can rewrite the log file).
 *
 * From the proposal (Section 3.4, Layer 4):
 *   B0 — an operator-signed append-only log (the baseline)
 */

const crypto = require('crypto');
const fs     = require('fs');
const path   = require('path');
const logger = require('../logger');

const LOG_PATH = process.env.B0_LOG_PATH
  || path.join(__dirname, '../../../../data/b0_anchor_log.jsonl');

/**
 * Anchor a Merkle root to the B0 signed log.
 *
 * @param {object} params
 * @param {string} params.batchId
 * @param {string} params.merkleRootHex
 * @param {number} params.seqStart
 * @param {number} params.seqEnd
 * @param {string} params.signingKeyHex  - Ed25519 private key (PKCS8 DER hex)
 * @returns {{ logEntry: object, signature: string }}
 */
function anchor({ batchId, merkleRootHex, seqStart, seqEnd, signingKeyHex }) {
  const entry = {
    backend:    'B0',
    batchId,
    merkleRoot: merkleRootHex,
    seqStart,
    seqEnd,
    timestamp:  new Date().toISOString(),
  };

  // Sign the canonical JSON of the entry
  const payload    = Buffer.from(JSON.stringify(entry), 'utf8');
  const privateKey = crypto.createPrivateKey({
    key:    Buffer.from(signingKeyHex, 'hex'),
    format: 'der',
    type:   'pkcs8',
  });
  const signature = crypto.sign(null, payload, privateKey).toString('hex');
  const logLine   = JSON.stringify({ ...entry, signature });

  // Append to log (O_APPEND is atomic on POSIX; acceptable for prototype)
  fs.mkdirSync(path.dirname(LOG_PATH), { recursive: true });
  fs.appendFileSync(LOG_PATH, logLine + '\n', 'utf8');

  logger.info('B0: root appended to signed log', {
    batchId,
    root: merkleRootHex.substring(0, 16) + '...',
  });

  return { logEntry: entry, signature };
}

/**
 * Verify a B0 log entry signature.
 * @param {object} logEntry  - the full log entry object
 * @param {string} signature - hex signature
 * @param {string} pubKeyHex - Ed25519 public key (SPKI DER hex)
 * @returns {boolean}
 */
function verify({ logEntry, signature, pubKeyHex }) {
  try {
    const { signature: _sig, ...entry } = logEntry;
    const payload   = Buffer.from(JSON.stringify(entry), 'utf8');
    const publicKey = crypto.createPublicKey({
      key:    Buffer.from(pubKeyHex, 'hex'),
      format: 'der',
      type:   'spki',
    });
    return crypto.verify(null, payload, publicKey, Buffer.from(signature, 'hex'));
  } catch {
    return false;
  }
}

/**
 * Read all entries from the B0 log and verify each signature.
 * @param {string} pubKeyHex
 * @returns {{ total, valid, invalid }}
 */
function auditLog(pubKeyHex) {
  if (!fs.existsSync(LOG_PATH)) return { total: 0, valid: 0, invalid: 0 };
  const lines = fs.readFileSync(LOG_PATH, 'utf8').split('\n').filter(Boolean);
  let valid = 0, invalid = 0;
  for (const line of lines) {
    try {
      const entry = JSON.parse(line);
      const { signature, ...rest } = entry;
      if (verify({ logEntry: rest, signature, pubKeyHex })) {
        valid++;
      } else {
        invalid++;
        logger.warn('B0: invalid signature detected', { batchId: rest.batchId });
      }
    } catch {
      invalid++;
    }
  }
  return { total: lines.length, valid, invalid };
}

module.exports = { anchor, verify, auditLog, LOG_PATH };
