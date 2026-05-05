/**
 * $WINDFALL — Distribution Engine
 * ─────────────────────────────────────────────────────────────────────────
 * Run this with:   node distributor.js
 * Or via npm:      npm run distribute
 *
 * What it does every 5 minutes:
 *   1. Reads your creator wallet balance
 *   2. Fetches all current token holders from SolanaTracker
 *   3. Picks one holder at random
 *   4. Sends all accumulated SOL (minus gas reserve) to the winner
 *   5. Logs the result to Firestore (your site reads this live)
 */

require("dotenv").config();

const cron  = require("node-cron");
const fetch = require("node-fetch");

const {
  Connection,
  PublicKey,
  Transaction,
  SystemProgram,
  Keypair,
  sendAndConfirmTransaction,
  LAMPORTS_PER_SOL,
} = require("@solana/web3.js");

const bs58 = require("bs58");

const { initializeApp, cert }    = require("firebase-admin/app");
const { getFirestore, FieldValue, Timestamp } = require("firebase-admin/firestore");

// ─── ALL VALUES PULLED FROM .env ───────────────────────────────────────────
const CREATOR_WALLET  = process.env.CREATOR_WALLET;
const TOKEN_CA        = process.env.TOKEN_CA;
const ST_API_KEY      = process.env.SOLANATRACKER_API_KEY;
const SOLANA_RPC      = process.env.SOLANA_RPC || "https://api.mainnet-beta.solana.com";
const MIN_DIST_SOL    = parseFloat(process.env.MIN_DISTRIBUTE_SOL || "0.01");
const GAS_RESERVE_SOL = parseFloat(process.env.GAS_RESERVE_SOL    || "0.005");

// ─── STARTUP CHECKS ────────────────────────────────────────────────────────
const missing = [];
if (!process.env.CREATOR_PRIVATE_KEY)          missing.push("CREATOR_PRIVATE_KEY");
if (!process.env.FIREBASE_SERVICE_ACCOUNT_JSON) missing.push("FIREBASE_SERVICE_ACCOUNT_JSON");
if (!CREATOR_WALLET)                            missing.push("CREATOR_WALLET");
if (!TOKEN_CA)                                  missing.push("TOKEN_CA");

if (missing.length) {
  console.error("❌  Missing required .env values:", missing.join(", "));
  process.exit(1);
}

// ─── SOLANA ────────────────────────────────────────────────────────────────
const connection = new Connection(SOLANA_RPC, "confirmed");
const creatorKP  = Keypair.fromSecretKey(bs58.decode(process.env.CREATOR_PRIVATE_KEY));

if (creatorKP.publicKey.toBase58() !== CREATOR_WALLET) {
  console.error(
    `❌  Private key does not match CREATOR_WALLET.\n` +
    `    Expected : ${CREATOR_WALLET}\n` +
    `    Got      : ${creatorKP.publicKey.toBase58()}`
  );
  process.exit(1);
}

// ─── FIREBASE ──────────────────────────────────────────────────────────────
const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
initializeApp({ credential: cert(serviceAccount) });
const db = getFirestore();

// ─── HELPERS ───────────────────────────────────────────────────────────────
const log = (msg) => console.log(`[${new Date().toISOString()}] ${msg}`);

async function getBalanceLamports() {
  return connection.getBalance(new PublicKey(CREATOR_WALLET));
}

async function fetchHolders() {
  let all  = [];
  let page = 1;

  while (true) {
    const res = await fetch(
      `https://data.solanatracker.io/tokens/${TOKEN_CA}/holders?page=${page}&limit=100`,
      { headers: { "x-api-key": ST_API_KEY } }
    );
    if (!res.ok) throw new Error(`SolanaTracker ${res.status}: ${await res.text()}`);

    const data    = await res.json();
    const holders = data.holders || data;
    if (!Array.isArray(holders) || holders.length === 0) break;

    all = all.concat(
      holders.map((h) => typeof h === "string" ? h : h.address || h.owner || h.wallet || null)
             .filter(Boolean)
    );

    if (holders.length < 100 || all.length >= 1000) break;
    page++;
  }

  return all;
}

async function sendSOL(toAddress, lamports) {
  const tx = new Transaction().add(
    SystemProgram.transfer({
      fromPubkey: creatorKP.publicKey,
      toPubkey:   new PublicKey(toAddress),
      lamports,
    })
  );
  return sendAndConfirmTransaction(connection, tx, [creatorKP], { commitment: "confirmed" });
}

async function writeToFirestore({ winner, amountSOL, txSig, round, holderCount }) {
  const batch = db.batch();

  batch.set(db.collection("windfall_distributions").doc(), {
    winner, amount: amountSOL, txSignature: txSig,
    timestamp: Timestamp.now(), round, holderCount,
  });

  batch.set(db.doc("windfall_stats/global"), {
    totalDistributed: FieldValue.increment(amountSOL),
    totalRounds:      FieldValue.increment(1),
    lastDistribution: Timestamp.now(),
    lastWinner:       winner,
    lastAmount:       amountSOL,
    lastTx:           txSig,
    lastHolderCount:  holderCount,
  }, { merge: true });

  await batch.commit();
}

async function bumpTimestamp(currentPotSOL) {
  await db.doc("windfall_stats/global").set(
    { lastDistribution: Timestamp.now(), currentPotSOL },
    { merge: true }
  );
}

// ─── MAIN ──────────────────────────────────────────────────────────────────
let round = 0;

async function distribute() {
  const thisRound = ++round;
  log(`🌬️  Round ${thisRound} starting...`);

  try {
    // Check balance
    const balLamports  = await getBalanceLamports();
    const balSOL       = balLamports / LAMPORTS_PER_SOL;
    const gasLamports  = Math.ceil(GAS_RESERVE_SOL * LAMPORTS_PER_SOL);
    const sendLamports = balLamports - gasLamports;
    const sendSOLAmt   = sendLamports / LAMPORTS_PER_SOL;

    log(`   Balance  : ◎ ${balSOL.toFixed(6)}`);
    log(`   Sendable : ◎ ${sendSOLAmt.toFixed(6)}`);

    if (sendSOLAmt < MIN_DIST_SOL || sendLamports <= 0) {
      log(`   ⏸️  Below minimum (◎ ${MIN_DIST_SOL}). Waiting for more fees to accumulate.`);
      await bumpTimestamp(balSOL);
      return;
    }

    // Fetch holders
    log("   Fetching holders...");
    const holders = await fetchHolders();

    if (!holders || holders.length === 0) {
      log("   ⚠️  No holders found. Skipping.");
      await bumpTimestamp(balSOL);
      return;
    }
    log(`   Holders : ${holders.length}`);

    // Pick winner
    const idx    = Math.floor(Math.random() * holders.length);
    const winner = holders[idx];
    log(`   🎲 Winner : ${winner}  (${idx + 1} of ${holders.length})`);

    // Send SOL
    log(`   Sending ◎ ${sendSOLAmt.toFixed(6)}...`);
    const txSig = await sendSOL(winner, sendLamports);
    log(`   ✅ Confirmed : ${txSig}`);
    log(`      https://solscan.io/tx/${txSig}`);

    // Log to Firestore
    await writeToFirestore({
      winner, amountSOL: sendSOLAmt,
      txSig, round: thisRound, holderCount: holders.length,
    });
    log(`   📝 Firestore updated.`);

  } catch (err) {
    console.error(`   ❌ Round ${thisRound} failed:`, err.message || err);
    try { await bumpTimestamp(0); } catch {}
  }

  log(`   ─────────────────────────────────────────────`);
}

// ─── START ─────────────────────────────────────────────────────────────────
console.log(`
  ██╗    ██╗██╗███╗   ██╗██████╗ ███████╗ █████╗ ██╗     ██╗
  ██║    ██║██║████╗  ██║██╔══██╗██╔════╝██╔══██╗██║     ██║
  ██║ █╗ ██║██║██╔██╗ ██║██║  ██║█████╗  ███████║██║     ██║
  ██║███╗██║██║██║╚██╗██║██║  ██║██╔══╝  ██╔══██║██║     ██║
  ╚███╔███╔╝██║██║ ╚████║██████╔╝██║     ██║  ██║███████╗███████╗
   ╚══╝╚══╝ ╚═╝╚═╝  ╚═══╝╚═════╝ ╚═╝     ╚═╝  ╚═╝╚══════╝╚══════╝
`);
log(`Wallet  : ${CREATOR_WALLET}`);
log(`Token   : ${TOKEN_CA}`);
log(`Min pot : ◎ ${MIN_DIST_SOL}`);
log(`Gas res : ◎ ${GAS_RESERVE_SOL}`);
log(`RPC     : ${SOLANA_RPC}`);
log(`────────────────────────────────────────────`);

distribute();
cron.schedule("*/5 * * * *", distribute);
