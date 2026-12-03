'use strict';

const {spawnSync} = require('node:child_process');
const path = require('node:path');
const {Connection, PublicKey} = require('@solana/web3.js');
const cfg = require('../h100-market-v2.json');
const traders = require('../h100-portfolios-v2.json');

const MARKET = 'Dktx9sQiypVBjz2w2cbomvGsCHTjiSw48TQj8mEA4RoD';
const PROGRAM = '2nomyceMkpk3J734BMnNkPEEhrexfxfbGfzwJTEohQ7T';
const TARGET_LAG = 48n;
const MAX_BATCHES = 12;

function accruedSlot(d) {
  const matches = [];

  for (let i = 512; i + 49 <= d.length; i++) {
    if (d.readBigUInt64LE(i) === 1n &&
        d.readBigUInt64LE(i + 8) === 0n &&
        d[i + 16] === 2 &&
        d[i - 512] === 3) {
      matches.push(i);
    }
  }

  if (matches.length !== 1) {
    throw Error('Asset-zero not uniquely identified');
  }

  const i = matches[0];

  if (d.readBigUInt64LE(i - 512 + 424) !== 2n ||
      d.readBigUInt64LE(i + 25) !== 3075700n ||
      d.readBigUInt64LE(i + 17) !== 3075700n) {
    throw Error('Unexpected AuthMark sequence or price');
  }

  return d.readBigUInt64LE(i + 41);
}

async function snapshot(rpc) {
  const keys = [
    cfg.market,
    traders.portfolios.long.portfolio,
    traders.portfolios.short.portfolio
  ].map(x => new PublicKey(x));

  const [accounts, current] = await Promise.all([
    rpc.getMultipleAccountsInfo(keys, 'confirmed'),
    rpc.getSlot('confirmed')
  ]);

  const [m, long, short] = accounts;

  if (!m || m.data.length !== 3083 ||
      !m.owner.equals(new PublicKey(PROGRAM)) ||
      m.data.readBigUInt64LE(614) !== 600n) {
    throw Error('Unexpected v2 market');
  }

  for (const [side, account, id, sideCode] of [
    ['long', long, 1n, 0],
    ['short', short, 2n, 1]
  ]) {
    const d = account?.data;

    if (!d || d.length !== 9563 ||
        !account.owner.equals(new PublicKey(PROGRAM)) ||
        new PublicKey(d.subarray(116, 148)).toBase58() !==
          traders.portfolios[side].owner ||
        d.readBigUInt64LE(9539) !== id ||
        ((d.readBigUInt64LE(9531) >> 1n) &
          ((1n << 49n) - 1n)) !== 3n ||
        d.readBigUInt64LE(348) !== 1n ||
        d[356] !== 1 ||
        d[369] !== sideCode ||
        d.readUInt32LE(357) !== 0 ||
        d.readBigUInt64LE(361) !== 1n) {
      throw Error(side + ': position changed; STOP');
    }

    const raw = d.readBigUInt64LE(370) |
      (d.readBigUInt64LE(378) << 64n);
    const basis = BigInt.asIntN(128, raw);

    if ((basis < 0n ? -basis : basis) !== 200000n) {
      throw Error(side + ': unexpected position size; STOP');
    }
  }

  const accrued = accruedSlot(m.data);
  const slot = BigInt(current);

  if (accrued > slot) {
    throw Error('Accrual slot ahead of RPC slot');
  }

  return {slot, accrued, lag: slot - accrued};
}

async function main() {
  if (cfg.market !== MARKET ||
      cfg.programId !== PROGRAM ||
      traders.market !== MARKET) {
    throw Error('Wrong market');
  }

  const rpc = new Connection(
    process.env.SOLANA_RPC_URL ||
      'https://api.devnet.solana.com',
    'confirmed'
  );

  for (let round = 1; round <= MAX_BATCHES; round++) {
    const before = await snapshot(rpc);

    console.log(
      `Round ${round}: lag=${before.lag} accrued=${before.accrued}`
    );

    if (before.lag <= TARGET_LAG) {
      console.log('KEEPER TARGET REACHED');

      if (process.env.ARGUS_SYNC_MARK_V2 !== 'YES') {
        console.log('READ ONLY — NO CLOSE');
        return;
      }

      const oracleProgram = new PublicKey(
        'DxkS6s8Rpzcx3incewVU5mUy6FJsnyVuNyRiSz89R4hK'
      );

      const [oraclePda] = PublicKey.findProgramAddressSync(
        [Buffer.from('h100_cri')], oracleProgram
      );

      const oracle = await rpc.getAccountInfo(
        oraclePda, 'confirmed'
      );

      if (!oracle ||
          !oracle.owner.equals(oracleProgram) ||
          oracle.data.length !== 69 ||
          oracle.data[68] !== 1 ||
          oracle.data.readInt32LE(48) !== -6 ||
          oracle.data.readBigUInt64LE(40) !== 3430000n) {
        throw Error('Oracle invalid or differs from market mark');
      }

      const age = BigInt(Math.floor(Date.now() / 1000)) -
        oracle.data.readBigInt64LE(60);

      console.log('Oracle age:', age.toString());

      if (age < -60n || age > 1600n) {
        throw Error('Oracle freshness insufficient for close');
      }

      const close = spawnSync(
        process.execPath,
        ['relayer/push_live_mark_v2_guarded.cjs'],
        {
          cwd: path.resolve(__dirname, '..'),
          env: {
            ...process.env,
            ARGUS_PUSH_MARK_V2: 'YES'
          },
          stdio: 'inherit',
          timeout: 120000
        }
      );

      if (close.error || close.status !== 0) {
        throw Error(
          'Mark push stopped. Check transaction status before retry.'
        );
      }

      console.log('V2 AUTHMARK SYNC FINISHED');
      return;
    }

    if (before.lag > 20000n) {
      throw Error('Backlog unexpectedly large');
    }

    if (process.env.ARGUS_SYNC_MARK_V2 !== 'YES') {
      console.log('READ ONLY. Explicit keeper flag required.');
      return;
    }

    const child = spawnSync(
      process.execPath,
      ['scripts/crank_h100_v2_fast.cjs'],
      {
        cwd: path.resolve(__dirname, '..'),
        env: {
          ...process.env,
          ARGUS_CRANK_SIDE: 'long',
          ARGUS_BROADCAST_BATCH_V2: 'YES'
        },
        stdio: 'inherit',
        timeout: 120000
      }
    );

    if (child.error || child.status !== 0) {
      throw Error(
        'Crank stopped. Check submitted signature before retry.'
      );
    }

    const after = await snapshot(rpc);

    if (after.accrued <= before.accrued) {
      throw Error('No onchain accrual progress; STOP');
    }

    console.log(
      `Verified advancement: ${after.accrued - before.accrued} slots`
    );
    console.log(`Remaining lag: ${after.lag} slots`);
  }

  console.log('Reached 12-batch cap.');
  console.log('Check the latest lag before running again.');
}

main().catch(e => {
  console.error('KEEPER STOPPED:', e.message);
  process.exitCode = 1;
});
