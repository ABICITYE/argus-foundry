'use strict';

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const DOMAIN = 'ARGUS_RFQ_V1';
const FIELDS = [
  'domain', 'chain', 'programId', 'market', 'assetIndex', 'marketId',
  'owner', 'portfolio', 'side', 'limitPriceE6', 'sizeQ', 'nonce', 'expirySlot'
];
const U64_MAX = (1n << 64n) - 1n;
const I128_MAX = (1n << 127n) - 1n;

function decodeBase58(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 64) {
    throw new Error('Invalid base58 string');
  }
  let n = 0n;
  for (const char of value) {
    const digit = ALPHABET.indexOf(char);
    if (digit < 0) throw new Error('Invalid base58 alphabet');
    n = n * 58n + BigInt(digit);
  }
  const bytes = [];
  while (n) {
    bytes.unshift(Number(n & 255n));
    n >>= 8n;
  }
  let leadingZeros = 0;
  while (value[leadingZeros] === '1') leadingZeros++;
  return Buffer.from([...Array(leadingZeros).fill(0), ...bytes]);
}

function validateAddress(value, name) {
  if (typeof value !== 'string' || decodeBase58(value).length !== 32) {
    throw new Error(name + ' must be a 32-byte Solana public key');
  }
  return value;
}

function unsigned(value, name, max = U64_MAX, allowZero = false) {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value)) {
    throw new Error(name + ' must be a canonical decimal string');
  }
  const n = BigInt(value);
  if (n > max || (!allowZero && n === 0n)) {
    throw new Error(name + ' out of bounds');
  }
  return n;
}

function validateOrder(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Order must be an object');
  }
  if (Object.keys(input).length !== FIELDS.length ||
      Object.keys(input).some(key => !FIELDS.includes(key))) {
    throw new Error('Unexpected/missing order fields');
  }
  const order = {};
  for (const key of FIELDS) {
    if (!Object.hasOwn(input, key)) throw new Error('Missing field: ' + key);
    order[key] = input[key];
  }
  if (order.domain !== DOMAIN || order.chain !== 'solana-devnet') {
    throw new Error('Wrong RFQ domain or chain');
  }
  for (const name of ['programId', 'market', 'owner', 'portfolio']) {
    validateAddress(order[name], name);
  }
  if (!Number.isInteger(order.assetIndex) || order.assetIndex < 0 ||
      order.assetIndex > 65535) throw new Error('Invalid assetIndex');
  unsigned(order.marketId, 'marketId');
  if (!['buy', 'sell'].includes(order.side)) throw new Error('Invalid side');
  unsigned(order.limitPriceE6, 'limitPriceE6');
  unsigned(order.sizeQ, 'sizeQ', I128_MAX);
  unsigned(order.nonce, 'nonce', U64_MAX, true);
  unsigned(order.expirySlot, 'expirySlot');
  return order;
}

function signingMessage(input) {
  const order = validateOrder(input);
  // Fixed field ordering, typed scalar values, no JSON serialization ambiguity.
  return Buffer.from(FIELDS.map(name => name + '=' + String(order[name])).join('\n') + '\n', 'utf8');
}

function nonceKey(order) {
  return [order.chain, order.market, order.owner, order.portfolio, order.nonce].join(':');
}

module.exports = { DOMAIN, FIELDS, decodeBase58, validateOrder,
  validateAddress, unsigned, signingMessage, nonceKey, U64_MAX };
