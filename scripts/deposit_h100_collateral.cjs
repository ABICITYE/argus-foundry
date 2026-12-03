const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  Connection,
  PublicKey,
  Keypair,
  Transaction,
  TransactionInstruction,
  VersionedTransaction,
  ComputeBudgetProgram
} = require("@solana/web3.js");

const config = require("../h100-market-v16.json");
const traders = require("../h100-portfolios-v16.json");
const funding = require("../h100-funding-v16.json");

const connection = new Connection(
  "https://api.devnet.solana.com",
  "confirmed"
);

const program = new PublicKey(config.programId);
const market = new PublicKey(config.market);
const vault = new PublicKey(config.vault);
const mint = new PublicKey(config.collateralMint);

const TOKEN = new PublicKey(
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
);

const AMOUNT = 1000000n;

function loadKey(file) {
  return Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(fs.readFileSync(file)))
  );
}

async function readPortfolio(address) {
  const account = await connection.getAccountInfo(address);

  if (!account ||
      !account.owner.equals(program) ||
      account.data.length !== 9563 ||
      account.data.readBigUInt64LE(0) !== 0x5045524356313600n ||
      account.data.readUInt16LE(8) !== 16 ||
      account.data[10] !== 2) {
    throw new Error("Invalid portfolio account");
  }

  const data = account.data;

  const state = {
    id: data.readBigUInt64LE(9539),
    sequence: data.readBigUInt64LE(9547),
    control: data.readBigUInt64LE(9531)
  };

  if (state.id === 0n) {
    throw new Error("Invalid portfolio ID");
  }

  return state;
}

async function tokenBalance(address, owner) {
  const account = await connection.getAccountInfo(address);

  if (!account ||
      !account.owner.equals(TOKEN) ||
      account.data.length !== 165 ||
      !new PublicKey(account.data.subarray(0,32)).equals(mint) ||
      !new PublicKey(account.data.subarray(32,64)).equals(owner)) {
    throw new Error("Invalid collateral token account");
  }

  return account.data.readBigUInt64LE(64);
}

async function main() {
  const payer = loadKey(
    process.env.SOLANA_KEYPAIR ||
    path.join(os.homedir(), ".config/solana/id.json")
  );

  if (traders.market !== config.market ||
      funding.mint !== config.collateralMint) {
    throw new Error("Configuration mismatch");
  }

  const vaultAuthority = new PublicKey(config.vaultAuthority);

  const vaultBefore = await tokenBalance(
    vault, vaultAuthority
  );

  const tx = new Transaction().add(
    ComputeBudgetProgram.setComputeUnitLimit({
      units: 1000000
    })
  );

  const signers = [payer];
  const before = {};

  for (const side of ["long", "short"]) {
    const entry = traders.portfolios[side];

    const owner = loadKey(
      `.h100-v16-local/${side}-owner.json`
    );

    if (owner.publicKey.toBase58() !== entry.owner) {
      throw new Error("Owner key mismatch");
    }

    const portfolio = new PublicKey(entry.portfolio);
    const source = new PublicKey(funding.accounts[side]);

    const state = await readPortfolio(portfolio);

    const balance = await tokenBalance(
      source, owner.publicKey
    );

    console.log(side, {
      portfolioId: state.id.toString(),
      sequence: state.sequence.toString(),
      control: state.control.toString(),
      tokenBalance: balance.toString()
    });

    if (balance !== AMOUNT || state.sequence !== 0n) {
      throw new Error(
        "Unexpected initial state; refusing duplicate deposit"
      );
    }

    before[side] = {
      id: state.id.toString(),
      sequence: state.sequence.toString()
    };

    const data = Buffer.alloc(33);

    data[0] = 3;
    data.writeBigUInt64LE(state.id, 1);
    data.writeBigUInt64LE(state.sequence, 9);
    data.writeBigUInt64LE(AMOUNT, 17);
    data.writeBigUInt64LE(0n, 25);

    tx.add(new TransactionInstruction({
      programId: program,
      keys: [
        {pubkey:owner.publicKey,isSigner:true,isWritable:true},
        {pubkey:market,isSigner:false,isWritable:true},
        {pubkey:portfolio,isSigner:false,isWritable:true},
        {pubkey:source,isSigner:false,isWritable:true},
        {pubkey:vault,isSigner:false,isWritable:true},
        {pubkey:TOKEN,isSigner:false,isWritable:false}
      ],
      data
    }));

    signers.push(owner);
  }

  if (before.long.id === before.short.id) {
    throw new Error("Duplicate portfolio IDs");
  }

  const latest = await connection.getLatestBlockhash(
    "confirmed"
  );

  tx.feePayer = payer.publicKey;
  tx.recentBlockhash = latest.blockhash;
  tx.sign(...signers);

  const raw = tx.serialize();

  const sim = await connection.simulateTransaction(
    VersionedTransaction.deserialize(raw),
    {
      sigVerify: true,
      commitment: "confirmed"
    }
  );

  console.log("Simulation error:", sim.value.err);
  console.log("Compute units:", sim.value.unitsConsumed);
  console.log((sim.value.logs || []).join("\n"));

  if (sim.value.err) {
    throw new Error("Deposit simulation failed");
  }

  console.log("SIMULATION PASSED");

  if (process.env.EXECUTE_DEPOSIT !== "YES") {
    console.log("DRY RUN ONLY");
    return;
  }

  const signature = await connection.sendRawTransaction(
    raw,
    {
      skipPreflight:false,
      preflightCommitment:"confirmed"
    }
  );

  console.log("Signature:", signature);

  const result = await connection.confirmTransaction(
    {signature,...latest},
    "confirmed"
  );

  if (result.value.err) {
    throw new Error(JSON.stringify(result.value.err));
  }

  const vaultAfter = await tokenBalance(
    vault, vaultAuthority
  );

  if (vaultAfter - vaultBefore !== 2n * AMOUNT) {
    throw new Error("Unexpected vault balance change");
  }

  const after = {};

  for (const side of ["long","short"]) {
    const entry = traders.portfolios[side];

    const state = await readPortfolio(
      new PublicKey(entry.portfolio)
    );

    const balance = await tokenBalance(
      new PublicKey(funding.accounts[side]),
      new PublicKey(entry.owner)
    );

    if (balance !== 0n ||
        state.id.toString() !== before[side].id ||
        state.sequence !== BigInt(before[side].sequence)+1n) {
      throw new Error("Deposit verification failed");
    }

    after[side] = {
      id: state.id.toString(),
      sequence: state.sequence.toString(),
      control: state.control.toString(),
      remainingTokenBalance: balance.toString()
    };

    console.log(side, after[side]);
  }

  fs.writeFileSync(
    "h100-deposits-v16.json",
    JSON.stringify({
      cluster:"devnet",
      market:config.market,
      signature,
      amountPerTrader:AMOUNT.toString(),
      vaultBefore:vaultBefore.toString(),
      vaultAfter:vaultAfter.toString(),
      before,
      after
    },null,2)+"\n"
  );

  console.log("Vault increase:",
    (vaultAfter-vaultBefore).toString());

  console.log("BOTH DEPOSITS VERIFIED");
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
