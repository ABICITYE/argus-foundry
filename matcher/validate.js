'use strict';

const crypto = require('node:crypto');
const { validateOrder, signingMessage, decodeBase58, unsigned } = require('./types');
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

function verifySignedOrder(envelope, { currentSlot } = {}) {
  if (!envelope || typeof envelope !== 'object' ||
      typeof envelope.signature !== 'string') {
    throw new Error('Signed order envelope required');
  }
  const order = validateOrder(envelope.order);
  const signature = Buffer.from(envelope.signature, 'base64');
  if (signature.length !== 64 || signature.toString('base64') !== envelope.signature) {
    throw new Error('Invalid signature encoding');
  }
  const key = crypto.createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, decodeBase58(order.owner)]),
    format: 'der', type: 'spki'
  });
  if (!crypto.verify(null, signingMessage(order), key, signature)) {
    throw new Error('Invalid RFQ signature');
  }
  if (currentSlot !== undefined &&
      BigInt(order.expirySlot) < unsigned(String(currentSlot), 'currentSlot',
        (1n << 64n) - 1n, true)) {
    throw new Error('RFQ expired');
  }
  return order;
}

module.exports = { verifySignedOrder };
