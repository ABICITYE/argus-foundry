'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  Connection, PublicKey, Keypair,
  Transaction, TransactionInstruction,
  ComputeBudgetProgram, VersionedTransaction
} = require('@solana/web3.js');

const cfg = require('../h100-market-v2.json');
const traders = require('../h100-portfolios-v2.json');

const EXPECTED_MARKET =
  'Dktx9sQiypVBjz2w2cbomvGsCHTjiSw48TQj8mEA4RoD';


function assetAccrualSlot(d) {
  const matches = [];

  for (let i = 512; i + 49 <= d.length; i++) {
    if (
      d.readBigUInt64LE(i) === 1n &&
      d.readBigUInt64LE(i + 8) === 0n &&
      d[i + 16] === 2 &&
      d[i - 512] === 3
    ) {
      matches.push(i);
    }
  }

  if (matches.length !== 1) {
    throw Error('Asset-zero layout not uniquely identified');
  }

  return d.readBigUInt64LE(matches[0] + 41);
}

async function main() {
  if (cfg.market !== EXPECTED_MARKET ||
      traders.market !== cfg.market ||
      cfg.programId !==
      '2nomyceMkpk3J734BMnNkPEEhrexfxfbGfzwJTEohQ7T') {
    throw Error('V2 configuration mismatch');
  }

  const side = process.env.ARGUS_CRANK_SIDE || 'long';

  if (!['long', 'short'].includes(side)) {
    throw Error('Invalid portfolio side');
  }

  const rpc = new Connection(
    process.env.SOLANA_RPC_URL ||
      'https://api.devnet.solana.com',
    'confirmed'
  );

  const program = new PublicKey(cfg.programId);
  const market = new PublicKey(cfg.market);
  const portfolio = new PublicKey(
    traders.portfolios[side].portfolio
  );

  const [marketInfo, portfolioInfo] =
    await rpc.getMultipleAccountsInfo(
      [market, portfolio], 'confirmed'
    );

  if (!marketInfo ||
      !marketInfo.owner.equals(program) ||
      marketInfo.data.length !== 3083 ||
      marketInfo.data.readBigUInt64LE(614) !== 600n) {
    throw Error('Unexpected v2 market');
  }

  if (!portfolioInfo ||
      !portfolioInfo.owner.equals(program) ||
      portfolioInfo.data.length !== 9563 ||
      portfolioInfo.data.readBigUInt64LE(0) !==
        0x5045524356313600n ||
      portfolioInfo.data.readUInt16LE(8) !== 16 ||
      portfolioInfo.data[10] !== 2 ||
      new PublicKey(
        portfolioInfo.data.subarray(116, 148)
      ).toBase58() !== traders.portfolios[side].owner) {
    throw Error('Invalid v2 portfolio');
  }

  const payer = Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(fs.readFileSync(
      process.env.SOLANA_KEYPAIR ||
        path.join(os.homedir(), '.config/solana/id.json'),
      'utf8'
    )))
  );

  const slot = BigInt(await rpc.getSlot('confirmed'));

  // Percolator v16 PermissionlessCrank: tag 5.
  // One asset-0 observation hint, no external feed accounts.
  const data = Buffer.alloc(13);
  data.writeUInt8(5, 0);
  data.writeBigUInt64LE(slot, 1);
  data.writeUInt8(1, 9);
  data.writeUInt16LE(0, 10);
  data.writeUInt8(0, 12);

  const ix = new TransactionInstruction({
    programId: program,
    keys: [
      {pubkey: payer.publicKey, isSigner: true,
       isWritable: false},
      {pubkey: market, isSigner: false,
       isWritable: true},
      {pubkey: portfolio, isSigner: false,
       isWritable: true}
    ],
    data
  });

  const latest = await rpc.getLatestBlockhash('confirmed');

  const accruedBefore = assetAccrualSlot(marketInfo.data);
  const lag = slot - accruedBefore;

  if (lag <= 0n) {
    throw Error('No accrual backlog');
  }

  const needed = (lag + 31n) / 32n;
  const batchCount = Number(needed > 6n ? 6n : needed);

  console.log('Accrual lag before:', lag.toString());
  console.log('Crank instructions:', batchCount);

  const tx = new Transaction().add(
    ComputeBudgetProgram.setComputeUnitLimit({
      units: 1400000
    }),
    ...Array.from({length: batchCount}, () => ix)
  );

  tx.feePayer = payer.publicKey;
  tx.recentBlockhash = latest.blockhash;
  tx.sign(payer);

  const raw = tx.serialize();

  const sim = await rpc.simulateTransaction(
    VersionedTransaction.deserialize(raw),
    {
      sigVerify: true,
      commitment: 'confirmed',
      accounts: {
        encoding: 'base64',
        addresses: [
          cfg.market,
          traders.portfolios[side].portfolio
        ]
      }
    }
  );

  console.log('=== ARGUS V2 MAINTENANCE CRANK ===');
  console.log('Market:', cfg.market);
  console.log('Portfolio:', side);
  console.log('Slot:', slot.toString());
  console.log('Accrual window: 600 slots');
  console.log('Simulation error:',
    JSON.stringify(sim.value.err));
  console.log('Compute units:',
    sim.value.unitsConsumed);

  if (sim.value.err) {
    console.log(
      (sim.value.logs || []).slice(-40).join('\n')
    );
    throw Error('Crank simulation failed');
  }

  const simulated = sim.value.accounts;

  if (!simulated || simulated.length !== 2 ||
      simulated.some(a => !a || !Array.isArray(a.data))) {
    throw Error('Simulated account states unavailable');
  }

  const marketAfterSim =
    Buffer.from(simulated[0].data[0], 'base64');

  if (marketAfterSim.length !== marketInfo.data.length) {
    throw Error('Unexpected simulated market size');
  }


  const beforeSlot = assetAccrualSlot(marketInfo.data);
  const simulatedSlot = assetAccrualSlot(marketAfterSim);
  const advanced = simulatedSlot - beforeSlot;

  console.log('Accrued slot before:',
    beforeSlot.toString());
  console.log('Accrued slot after simulation:',
    simulatedSlot.toString());
  console.log('Slots advanced:', advanced.toString());

  if (advanced <= 0n) {
    throw Error('Crank did not advance asset accrual');
  }

  console.log('Simulated market state changed:',
    !marketAfterSim.equals(marketInfo.data));

  console.log('CRANK SIMULATION PASSED');

  if (process.env.ARGUS_BROADCAST_BATCH_V2 !== 'YES') {
    console.log('Broadcast: NO');
    return;
  }

  const signature = await rpc.sendRawTransaction(raw, {
    skipPreflight: false,
    preflightCommitment: 'confirmed'
  });

  console.log('Submitted signature:', signature);

  const result = await rpc.confirmTransaction(
    {signature, ...latest}, 'confirmed'
  );

  if (result.value.err) {
    throw Error(
      'Crank confirmation error: ' +
      JSON.stringify(result.value.err)
    );
  }


  const afterInfo = await rpc.getAccountInfo(
    market, 'confirmed'
  );

  if (!afterInfo ||
      !afterInfo.owner.equals(program) ||
      afterInfo.data.length !== marketInfo.data.length) {
    throw Error('Post-crank market verification failed');
  }

  const afterSlot = assetAccrualSlot(afterInfo.data);
  const currentSlot = BigInt(
    await rpc.getSlot('confirmed')
  );

  if (afterSlot < beforeSlot || afterSlot > currentSlot) {
    throw Error('Invalid post-crank accrual slot');
  }

  console.log('Onchain accrued slot:',
    afterSlot.toString());
  console.log('Onchain accrual lag:',
    (currentSlot - afterSlot).toString());

  console.log('CRANK TRANSACTION CONFIRMED');
  console.log('Signature:', signature);
  console.log(
    'Explorer: https://explorer.solana.com/tx/' +
    signature + '?cluster=devnet'
  );
  console.log(
    'Accrual completeness requires separate state verification'
  );
}

main().then(
  () => process.exit(0),
  e => {
    console.error('CRANK ERROR:', e.message);
    process.exit(1);
  }
);
