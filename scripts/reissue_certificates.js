/**
 * Re-issues every certificate recorded in Supabase on the CURRENT contract in
 * build/deployment.json. Used after moving to a new contract because the old
 * deployer wallet was compromised.
 *
 * For each issued row (participants, evaluations, resource_persons) it mints
 * the same certificate again, then updates the row's token_id / tx_hash /
 * verification_link / wallet_address and saves the old values in
 * legacy_tx_hash / legacy_token_id so links already shared keep working.
 *
 * Prerequisites:
 *   1. dashboard-demo/add-legacy-tx-hash.sql has been run in Supabase
 *   2. The new contract is deployed (scripts/deploy.js) and .env holds the NEW key
 *
 * Usage:
 *   node scripts/reissue_certificates.js            # dry run: lists what would be minted
 *   node scripts/reissue_certificates.js --execute  # mints and updates Supabase
 *
 * Safe to re-run: rows that already have legacy_tx_hash set are skipped, and
 * every mint is logged to build/reissue-log.jsonl before Supabase is updated,
 * so a crash between the two is repaired on the next run without minting twice.
 */
require("dotenv").config();
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const { createClient } = require("@supabase/supabase-js");

const COMPROMISED = [
  "0xF9f6419b00ce83C1747C04A25729Cb9B0352C21a", // old deployer wallet
];
const OLD_CONTRACTS = [
  "0x2359e20fbf647f3b300A30308F55ceA46836670a", // deployed by the compromised wallet
];

const ROOT = path.join(__dirname, "..");
const LOG_PATH = path.join(ROOT, "build", "reissue-log.jsonl");
const EXECUTE = process.argv.includes("--execute");

const lc = (a) => String(a).toLowerCase();

// Mint arguments, identical to the ones dashboard-demo/server.js uses.
const TABLES = {
  participants: (r) => ({ kind: 0, name: r.name, event: r.workshop_name }),
  evaluations: (r) => ({ kind: 1, name: r.participant_name, event: r.event_name }),
  resource_persons: (r) => ({
    kind: 0,
    name: [r.salutation, r.name].filter(Boolean).join(" "),
    event: `${r.role}: ${r.programme_name}`,
  }),
};

function readLog() {
  if (!fs.existsSync(LOG_PATH)) return new Map();
  const entries = fs.readFileSync(LOG_PATH, "utf8").split("\n").filter(Boolean).map(JSON.parse);
  return new Map(entries.map((e) => [`${e.table}:${e.id}`, e]));
}

async function main() {
  const need = ["SUPABASE_URL", "SUPABASE_ANON_KEY", "DEPLOYER_PRIVATE_KEY"];
  const missing = need.filter((k) => !process.env[k]);
  const deployment = JSON.parse(fs.readFileSync(path.join(ROOT, "build", "deployment.json"), "utf8"));
  const artifact = JSON.parse(fs.readFileSync(path.join(ROOT, "build", "CertificateSBT.json"), "utf8"));
  const rpcUrl = deployment.network === "polygon"
    ? process.env.POLYGON_MAINNET_RPC_URL
    : process.env.POLYGON_AMOY_RPC_URL;
  if (!rpcUrl) missing.push(deployment.network === "polygon" ? "POLYGON_MAINNET_RPC_URL" : "POLYGON_AMOY_RPC_URL");
  if (missing.length) throw new Error(`Missing in .env: ${missing.join(", ")}`);

  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const wallet = new ethers.Wallet(process.env.DEPLOYER_PRIVATE_KEY, provider);
  const contract = new ethers.Contract(deployment.address, artifact.abi, wallet);
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY);

  console.log(`Network:  ${deployment.network}`);
  console.log(`Contract: ${deployment.address}`);
  console.log(`Wallet:   ${wallet.address}`);

  // --- Safety checks ---
  if (COMPROMISED.map(lc).includes(lc(wallet.address))) {
    throw new Error("DEPLOYER_PRIVATE_KEY is still the compromised wallet. Put the new wallet's key in .env.");
  }
  if (OLD_CONTRACTS.map(lc).includes(lc(deployment.address))) {
    throw new Error("build/deployment.json still points at the old contract. Run scripts/deploy.js first.");
  }
  if (!(await contract.hasRole(await contract.MINTER_ROLE(), wallet.address))) {
    throw new Error("This wallet does not have MINTER_ROLE on the contract.");
  }

  // --- Collect rows to re-issue ---
  const log = readLog();
  const todo = [];
  for (const table of Object.keys(TABLES)) {
    const { data, error } = await supabase
      .from(table)
      .select("*")
      .eq("certificate_status", "Issued")
      .not("tx_hash", "is", null);
    if (error) {
      if (/legacy_|column/i.test(error.message) || error.code === "42703") {
        throw new Error(`${table}: ${error.message}. Run dashboard-demo/add-legacy-tx-hash.sql in Supabase first.`);
      }
      throw new Error(`${table}: ${error.message}`);
    }
    if (data.length && !("legacy_tx_hash" in data[0])) {
      throw new Error(`${table} has no legacy_tx_hash column. Run dashboard-demo/add-legacy-tx-hash.sql in Supabase first.`);
    }
    for (const row of data) {
      if (row.legacy_tx_hash) continue; // already re-issued
      todo.push({ table, row, ...TABLES[table](row) });
    }
  }
  // Re-issue in the original order so new token ids follow the old sequence.
  todo.sort((a, b) =>
    (Number(a.row.token_id) || Infinity) - (Number(b.row.token_id) || Infinity) ||
    String(a.row.created_at).localeCompare(String(b.row.created_at))
  );

  console.log(`\n${todo.length} certificate(s) to re-issue:`);
  for (const t of todo) {
    const done = log.has(`${t.table}:${t.row.id}`) ? "  [minted, Supabase update pending]" : "";
    console.log(`  #${t.row.token_id ?? "?"}  ${t.table.padEnd(16)} ${t.name} - ${t.event}${done}`);
  }
  if (!todo.length) return;

  const toMint = todo.filter((t) => !log.has(`${t.table}:${t.row.id}`));
  const balance = await provider.getBalance(wallet.address);
  const fee = await provider.getFeeData();
  const estimate = (fee.maxFeePerGas || fee.gasPrice || 0n) * 200000n * BigInt(toMint.length);
  console.log(`\nBalance: ${ethers.formatEther(balance)} POL, rough cost for ${toMint.length} mint(s): ~${ethers.formatEther(estimate)} POL`);

  if (!EXECUTE) {
    console.log("\nDry run only. Re-run with --execute to mint and update Supabase.");
    return;
  }
  if (balance < estimate) throw new Error("Not enough POL in the wallet for these mints.");

  const explorer = deployment.network === "polygon" ? "https://polygonscan.com" : "https://amoy.polygonscan.com";
  let n = 0;
  for (const t of todo) {
    const key = `${t.table}:${t.row.id}`;
    let entry = log.get(key);

    if (!entry) {
      const tx = await contract.issueCertificate(wallet.address, t.kind, t.name, t.event, "");
      const receipt = await tx.wait();
      const ev = receipt.logs
        .map((l) => { try { return contract.interface.parseLog(l); } catch { return null; } })
        .find((e) => e && e.name === "CertificateIssued");
      entry = {
        table: t.table,
        id: t.row.id,
        oldTokenId: t.row.token_id,
        oldTxHash: t.row.tx_hash,
        newTokenId: ev ? ev.args.tokenId.toString() : null,
        newTxHash: tx.hash,
      };
      fs.appendFileSync(LOG_PATH, JSON.stringify(entry) + "\n");
    }

    const { error } = await supabase
      .from(t.table)
      .update({
        token_id: entry.newTokenId,
        tx_hash: entry.newTxHash,
        verification_link: `${explorer}/tx/${entry.newTxHash}`,
        wallet_address: wallet.address,
        legacy_tx_hash: entry.oldTxHash,
        legacy_token_id: entry.oldTokenId == null ? null : String(entry.oldTokenId),
      })
      .eq("id", t.row.id);
    if (error) {
      throw new Error(`Minted ${key} (tx ${entry.newTxHash}) but Supabase update failed: ${error.message}. Re-run to retry the update; it will not mint again.`);
    }
    n++;
    console.log(`  [${n}/${todo.length}] ${t.name}: #${entry.oldTokenId} -> #${entry.newTokenId}  ${entry.newTxHash}`);
  }
  console.log(`\nDone. ${n} certificate(s) re-issued on ${deployment.address}.`);
}

main().catch((e) => {
  console.error(`\nERROR: ${e.message}`);
  process.exitCode = 1;
});
