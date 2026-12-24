'use strict';

/**
 * Backend B1 — Witness-cosigned log (Certificate Transparency style).
 *
 * Each Merkle root is submitted to a set of independent witness servers.
 * Each witness signs the root and returns its signature. The batch is
 * considered anchored when a threshold of witnesses have signed.
 *
 * This follows the Certificate Transparency model (RFC 6962, Laurie et al.)
 * which is used as the non-blockchain baseline in the proposal (Section 3.4).
 *
 * Security guarantee: survives a malicious operator as long as most witnesses
 * are honest — stronger than B0 (single operator), weaker than B2 (blockchain
 * consensus) but far simpler to operate.
 *
 * In the prototype, witnesses are simulated as local processes. In production,
 * each witness runs at a separate institution (e.g., UMRA, UCSCU).
 */

const crypto = require('crypto');
const logger = require('../logger');

/**
 * Simulate a witness server cosigning a root.
 * In production this would be an HTTP call to the witness endpoint.
 *
 * @param {object} params
 * @param {string} params.batchId
 * @param {string} params.merkleRootHex
 * @param {string} params.operatorSig    - B0 signature proving the operator signed first
 * @param {string} params.witnessKeyHex  - witness Ed25519 private key (PKCS8 DER hex)
 * @returns {{ witnessId, timestamp, signature }}
 */
function cosign({ batchId, merkleRootHex, operatorSig, witnessKeyHex, witnessId }) {
  const payload = Buffer.from(
    JSON.stringify({ batchId, merkleRoot: merkleRootHex, operatorSig }),
    'utf8'
  );
  const privateKey = crypto.createPrivateKey({
    key:    Buffer.from(witnessKeyHex, 'hex'),
    format: 'der',
    type:   'pkcs8',
  });
  const signature = crypto.sign(null, payload, privateKey).toString('hex');
  const timestamp = new Date().toISOString();

  logger.info('B1: witness cosigned', { witnessId, batchId, root: merkleRootHex.substring(0, 16) + '...' });

  return { witnessId, timestamp, signature };
}

/**
 * Anchor a root through the B1 witness network.
 * Requires at least `threshold` witnesses to cosign before returning.
 *
 * @param {object} params
 * @param {Array}  params.witnesses      - [{ id, privateKeyHex }]
 * @param {number} params.threshold      - min signatures required (default: majority)
 * @param {string} params.operatorSig    - B0 baseline signature
 * @returns {{ cosignatures, anchored: boolean }}
 */
async function anchor({ batchId, merkleRootHex, seqStart, seqEnd, witnesses, threshold, operatorSig }) {
  const minSigs = threshold || Math.ceil(witnesses.length / 2) + 1;
  const cosignatures = [];

  for (const witness of witnesses) {
    try {
      const cosig = cosign({
        batchId,
        merkleRootHex,
        operatorSig,
        witnessKeyHex: witness.privateKeyHex,
        witnessId:     witness.id,
      });
      cosignatures.push(cosig);
    } catch (err) {
      logger.warn('B1: witness failed to cosign', { witnessId: witness.id, err: err.message });
    }
  }

  const anchored = cosignatures.length >= minSigs;
  if (anchored) {
    logger.info('B1: threshold reached', {
      batchId,
      signatures: cosignatures.length,
      required:   minSigs,
    });
  } else {
    logger.warn('B1: threshold NOT reached', {
      batchId,
      signatures: cosignatures.length,
      required:   minSigs,
    });
  }

  return {
    backend:      'B1',
    batchId,
    merkleRoot:   merkleRootHex,
    seqStart,
    seqEnd,
    cosignatures,
    anchored,
    timestamp:    new Date().toISOString(),
  };
}

/**
 * Verify all cosignatures in a B1 anchor record.
 * @param {object} anchorRecord   - output of anchor()
 * @param {Array}  witnessPubKeys - [{ id, pubKeyHex }]
 * @returns {{ valid, invalid, total }}
 */
function verifyAll(anchorRecord, witnessPubKeys) {
  const pubKeyMap = Object.fromEntries(witnessPubKeys.map(w => [w.id, w.pubKeyHex]));
  let valid = 0, invalid = 0;

  for (const cosig of anchorRecord.cosignatures) {
    const pubKeyHex = pubKeyMap[cosig.witnessId];
    if (!pubKeyHex) { invalid++; continue; }
    try {
      const payload = Buffer.from(
        JSON.stringify({
          batchId:    anchorRecord.batchId,
          merkleRoot: anchorRecord.merkleRoot,
          operatorSig: anchorRecord.operatorSig || '',
        }),
        'utf8'
      );
      const publicKey = crypto.createPublicKey({
        key: Buffer.from(pubKeyHex, 'hex'), format: 'der', type: 'spki',
      });
      if (crypto.verify(null, payload, publicKey, Buffer.from(cosig.signature, 'hex'))) {
        valid++;
      } else {
        invalid++;
      }
    } catch { invalid++; }
  }

  return { valid, invalid, total: anchorRecord.cosignatures.length };
}

module.exports = { anchor, cosign, verifyAll };
