const { TransactionInstruction, PublicKey } = require("@solana/web3.js");

const PROGRAM_ID = new PublicKey(
  "2nomyceMkpk3J734BMnNkPEEhrexfxfbGfzwJTEohQ7T"
);

function encodeAuthMark(tag, {
  assetIndex,
  marketId,
  nowSlot,
  markE6,
  observationSequence,
  authorityEpoch
}) {
  if (tag !== 62 && tag !== 63) {
    throw new Error("Invalid AuthMark instruction tag");
  }

  const data = Buffer.alloc(43);
  data.writeUInt8(tag, 0);
  data.writeUInt16LE(assetIndex, 1);
  data.writeBigUInt64LE(BigInt(marketId), 3);
  data.writeBigUInt64LE(BigInt(nowSlot), 11);
  data.writeBigUInt64LE(BigInt(markE6), 19);
  data.writeBigUInt64LE(BigInt(observationSequence), 27);
  data.writeBigUInt64LE(BigInt(authorityEpoch), 35);

  return data;
}

module.exports = { PROGRAM_ID, encodeAuthMark };
