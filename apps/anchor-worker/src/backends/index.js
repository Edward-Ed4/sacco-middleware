'use strict';

/**
 * Anchoring interface — selects and runs the appropriate backend.
 *
 * Three backends from the proposal (Section 3.4, Layer 4):
 *   B0 — operator-signed append-only log (baseline, lowest trust)
 *   B1 — witness-cosigned log (Certificate Transparency style)
 *   B2 — Hyperledger Besu QBFT permissioned blockchain (highest trust)
 *
 * The backend is selected by the ANCHOR_BACKEND env variable.
 * Default: B2 (Besu). Falls back to B0 if Besu is unavailable.
 *
 * The comparison of B0 vs B1 vs B2 on the same attack catalogue
 * is Research Question 3 in the proposal.
 */

const b0 = require('./b0SignedLog');
const b1 = require('./b1WitnessLog');
const logger = require('../logger');

const BACKEND = (process.env.ANCHOR_BACKEND || 'B2').toUpperCase();

logger.info('Anchoring backend selected', { backend: BACKEND });

/**
 * Anchor a Merkle batch through the configured backend.
 *
 * @param {object} params
 * @param {string} params.batchId
 * @param {string} params.merkleRootHex
 * @param {number} params.seqStart
 * @param {number} params.seqEnd
 * @param {object} params.contract      - ethers Contract instance (B2 only)
 * @returns {Promise<{ txHash, blockNumber, backend }>}
 */
async function anchorBatch(params) {
  const { batchId, merkleRootHex, seqStart, seqEnd, contract } = params;

  if (BACKEND === 'B0') {
    const signingKey = process.env.SIGNING_PRIVATE_KEY;
    if (!signingKey) throw new Error('SIGNING_PRIVATE_KEY required for B0 backend');
    const result = b0.anchor({
      batchId, merkleRootHex, seqStart, seqEnd, signingKeyHex: signingKey,
    });
    return {
      txHash:      'b0:' + result.signature.substring(0, 32),
      blockNumber: 0,
      backend:     'B0',
      signature:   result.signature,
    };
  }

  if (BACKEND === 'B1') {
    // Load simulated witnesses from env (comma-separated key:id pairs)
    const witnesses = _loadWitnesses();
    const signingKey = process.env.SIGNING_PRIVATE_KEY;
    const operatorSig = signingKey
      ? b0.anchor({ batchId, merkleRootHex, seqStart, seqEnd, signingKeyHex: signingKey }).signature
      : '';

    const result = await b1.anchor({
      batchId, merkleRootHex, seqStart, seqEnd,
      witnesses, threshold: Math.ceil(witnesses.length / 2) + 1,
      operatorSig,
    });

    if (!result.anchored) {
      logger.warn('B1 threshold not met — falling back to B0 record only');
    }

    return {
      txHash:        'b1:' + batchId.replace(/-/g, '').substring(0, 32),
      blockNumber:   0,
      backend:       'B1',
      cosignatures:  result.cosignatures,
      anchored:      result.anchored,
    };
  }

  // B2 — Hyperledger Besu QBFT (default)
  if (!contract) {
    logger.warn('B2: no contract — falling back to B0');
    return anchorBatch({ ...params, contract: null, ANCHOR_BACKEND: 'B0' });
  }

  const batchIdBytes32 = '0x' + batchId.replace(/-/g, '').padEnd(64, '0');
  const rootBytes32    = '0x' + merkleRootHex;
  const tx      = await contract.anchor(batchIdBytes32, rootBytes32, seqStart, seqEnd);
  const receipt = await tx.wait();

  return {
    txHash:      receipt.hash,
    blockNumber: receipt.blockNumber,
    backend:     'B2',
  };
}

function _loadWitnesses() {
  // Format: WITNESS_KEYS=id1:hexkey1,id2:hexkey2,...
  const raw = process.env.WITNESS_KEYS || '';
  if (!raw) {
    logger.warn('B1: WITNESS_KEYS not set — generating ephemeral witness keys for demo');
    const crypto = require('crypto');
    return Array.from({ length: 3 }, (_, i) => {
      const { privateKey } = crypto.generateKeyPairSync('ed25519');
      return {
        id:            `witness-${i + 1}`,
        privateKeyHex: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('hex'),
      };
    });
  }
  return raw.split(',').map(pair => {
    const [id, hexkey] = pair.split(':');
    return { id: id.trim(), privateKeyHex: hexkey.trim() };
  });
}

module.exports = { anchorBatch, BACKEND };
