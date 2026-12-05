#!/usr/bin/env node
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import {
  acquireLocalLock,
  createLocalExecutionGate,
  readBscChainId,
  readBscReceipt,
  releaseLocalLock,
  SAFE_BSC_TOKENS,
} from "./phoveus-local-execution.js";

const execFileAsync = promisify(execFile);
const LOCK_PATH = path.join(os.tmpdir(), "phoveus-baw-live-execution.lock");
const BAW_BIN = process.env.PHOVEUS_BAW_BIN || "baw";
const ID_PATTERN = /^[A-Za-z0-9._:-]{1,160}$/;
const ADDRESS_PATTERN = /^0x[a-fA-F0-9]{40}$/;

function usage() {
  console.log([
    "Phoveus local BAW execution — Termux only; never a Vercel API.",
    "",
    "Read-only transaction history:",
    "  node phoveus-local-execution-cli.js history",
    "  node phoveus-local-execution-cli.js history --tx 0xYOUR_TRANSACTION_HASH",
    "",
    "Read-only catalog:",
    "  node phoveus-local-execution-cli.js catalog earn",
    "  node phoveus-local-execution-cli.js catalog lp",
    "",
    "Preview + explicit confirmation + execution:",
    "  node phoveus-local-execution-cli.js execute deposit --investmentId ID --tokenAddress USDT_ADDRESS --amount 1",
    "  node phoveus-local-execution-cli.js execute redeem --investmentId ID --tokenAddress USDT_ADDRESS --amount 1",
    "  node phoveus-local-execution-cli.js execute redeem --investmentId ID --tokenAddress USDT_ADDRESS --ratio 0.5",
    "  node phoveus-local-execution-cli.js execute lp-add --investmentId ID --tokenAddress TOKEN_ADDRESS --amount 1 --priceRange 5",
    "  node phoveus-local-execution-cli.js execute lp-add --investmentId ID --tokenAddress TOKEN_ADDRESS --amount 1 --nftId 123",
    "  node phoveus-local-execution-cli.js execute lp-remove --investmentId ID --nftId 123 --ratio 1",
    "",
    "Only BSC (chain ID 56), live BAW product metadata, and the fixed token allowlist are accepted.",
    "The CLI prints the complete preview and requires a fresh confirmation for that preview.",
    "No wallet keys or seed phrases are requested or stored.",
  ].join("\n"));
}

async function runBaw(args) {
  let result;
  try {
    result = await execFileAsync(BAW_BIN, args, {
      encoding: "utf8",
      timeout: 30_000,
      maxBuffer: 1_048_576,
      windowsHide: true,
      shell: false,
    });
  } catch (error) {
    // Transaction commands may time out after submission; never expose raw CLI output.
    if (error?.code === "ETIMEDOUT") throw new Error("BAW command timed out. Treat transaction outcome as unknown; reconcile wallet/chain before retrying.");
    if (error?.code === "ENOENT") throw new Error("The 'baw' CLI was not found. Install/verify Binance Agentic Wallet CLI first.");
    throw new Error("BAW command failed or returned an unexpected exit status. Do not retry a transaction without reconciliation.");
  }
  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    throw new Error("BAW did not return valid JSON. Action blocked; inspect CLI setup without repeating a transaction.");
  }
  if (!parsed || typeof parsed !== "object" || typeof parsed.success !== "boolean") {
    throw new Error("BAW JSON schema is unexpected. Action blocked.");
  }
  return parsed;
}

function parseSkillVersion(markdown) {
  // The official SKILL.md frontmatter carries exactly one version field
  // (metadata.version). Accept only an unambiguous strict x.y.z value.
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(markdown ?? ""));
  if (!frontmatter) return null;
  const versions = new Set();
  for (const line of frontmatter[1].split(/\r?\n/)) {
    const match = /^\s*version\s*:\s*"?(\d+\.\d+\.\d+)"?\s*$/.exec(line);
    if (match) versions.add(match[1]);
  }
  return versions.size === 1 ? [...versions][0] : null;
}

async function readInstalledSkillVersion() {
  // Per the official preflight instructions, skill-check must be told the
  // version of the skill that is actually installed (its SKILL.md
  // metadata.version). A hard-coded version would reject every command as
  // soon as the official skill advances past the pin, so read it at runtime
  // from the installed SKILL.md and fail closed if it cannot be determined.
  const candidates = [];
  if (process.env.PHOVEUS_BAW_SKILL_MD) candidates.push(process.env.PHOVEUS_BAW_SKILL_MD);
  for (const base of [os.homedir(), process.cwd()]) {
    candidates.push(path.join(base, ".claude", "skills", "binance-agentic-wallet", "SKILL.md"));
    candidates.push(path.join(base, ".agents", "skills", "binance-agentic-wallet", "SKILL.md"));
  }
  for (const candidate of candidates) {
    let markdown;
    try { markdown = await readFile(candidate, "utf8"); } catch { continue; }
    const version = parseSkillVersion(markdown);
    if (version) return version;
  }
  throw new Error("Could not read the installed binance-agentic-wallet skill version from its SKILL.md. Install the official skill, or set PHOVEUS_BAW_SKILL_MD to its SKILL.md path.");
}

async function walletPreflight() {
  const installedSkillVersion = await readInstalledSkillVersion();
  const skill = await runBaw([
    "skill-check", "--skill-name", "binance-agentic-wallet",
    "--current-version", installedSkillVersion, "--json",
  ]);
  if (skill.success !== true || skill.data?.needUpdateSkill !== false) {
    throw new Error("BAW skill version is outdated or unknown. Update and re-review the official skill before proceeding.");
  }
  const cli = await runBaw(["cli-check", "--required-version", "1.11.0", "--json"]);
  if (cli.success !== true || cli.data?.needUpdateCli !== false) {
    throw new Error("BAW CLI version is too old or cannot be verified. Update the official CLI before proceeding.");
  }
  const response = await runBaw(["wallet", "status", "--json"]);
  if (response.success !== true || response.data?.status !== "CONNECTED") {
    throw new Error("Binance Agentic Wallet is not connected. Sign in through the official Binance App flow before proceeding.");
  }
}

function parseFlags(tokens, allowed) {
  const values = {};
  for (let index = 0; index < tokens.length; index += 1) {
    const key = tokens[index];
    if (!allowed.includes(key)) throw new Error("Unsupported option: " + key);
    if (Object.hasOwn(values, key)) throw new Error("Duplicate option: " + key);
    const value = tokens[index + 1];
    if (!value || value.startsWith("--")) throw new Error("Missing value for " + key);
    values[key] = value;
    index += 1;
  }
  return values;
}

function safeProductRows(data, type) {
  const rows = Array.isArray(data?.list) ? data.list : [];
  return rows.filter((row) => {
    if (String(row?.binanceChainId ?? "") !== "56") return false;
    if (!ID_PATTERN.test(String(row?.investmentId ?? ""))) return false;
    const protocol = String(row?.protocolName ?? "");
    const investType = String(row?.investType ?? "");
    if (type === "earn") {
      return /venus/i.test(protocol) && investType.toLowerCase() === "earn";
    }
    return /pancake/i.test(protocol) && investType.toLowerCase() === "liquiditypool";
  }).map((row) => ({
    investmentId: row.investmentId,
    investmentName: row.investmentName ?? null,
    protocolName: row.protocolName,
    defiProtocolId: row.defiProtocolId,
    binanceChainId: row.binanceChainId,
    investType: row.investType,
    investable: row.investable ?? null,
    apyDisplay: row.apyDisplay ?? null,
    tvl: row.tvl ?? null,
  }));
}

async function history(rawFlags) {
  const flags = parseFlags(rawFlags, ["--tx"]);
  const txHash = flags["--tx"];
  if (txHash != null && !/^0x[a-fA-F0-9]{64}$/.test(txHash)) throw new Error("A valid 32-byte EVM transaction hash is required.");
  await walletPreflight();
  const args = ["wallet", "tx-history", "--binanceChainId", "56", "--size", "50"];
  if (txHash) args.push("--tx", txHash);
  args.push("--json");
  const response = await runBaw(args);
  if (response.success !== true || !response.data || typeof response.data !== "object") {
    throw new Error("BAW transaction history could not be verified.");
  }
  let chainReceipt = null;
  if (txHash) {
    const chainId = await readBscChainId();
    if (chainId !== "56") throw new Error("RPC chain mismatch; receipt lookup stopped.");
    // A wallet-history/indexer row is not proof of on-chain outcome. For an
    // explicitly supplied hash, also query the canonical BSC receipt endpoint.
    chainReceipt = await readBscReceipt(txHash);
  }
  console.log(JSON.stringify({
    readOnly: true,
    chainId: "56",
    lookup: txHash ? "specific transaction hash" : "recent transaction history",
    result: response.data,
    ...(txHash ? { chainReceipt } : {}),
    note: txHash
      ? "The receipt is read directly from BNB Chain RPC. A missing receipt means pending/not found, not proof of failure; confirm status and confirmations before drawing conclusions."
      : "Wallet history is an indexer view, not proof of final on-chain success. Supply a known hash with --tx to inspect its BNB Chain receipt.",
  }, null, 2));
}

async function catalog(type) {
  if (type !== "earn" && type !== "lp") throw new Error("Catalog type must be 'earn' or 'lp'.");
  await walletPreflight();
  const investType = type === "earn" ? "Earn" : "LiquidityPool";
  const args = ["defi", "investment-list", "--investType", investType, "--binanceChainId", "56", "--page", "1", "--size", "100"];
  if (type === "earn") args.push("--contractAddresses", SAFE_BSC_TOKENS.USDT);
  args.push("--json");
  const data = await runBaw(args);
  if (data.success !== true) throw new Error("BAW investment catalog query failed.");
  const products = safeProductRows(data.data, type);
  console.log(JSON.stringify({
    readOnly: true,
    chainId: "56",
    catalog: type,
    count: products.length,
    products,
    note: "Product IDs come from the live BAW catalog. Before any execution, the selected product is revalidated using investment-info.",
  }, null, 2));
}

async function executeAction(action, rawFlags) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error("Live execution requires an interactive terminal so explicit confirmation can be obtained.");
  }
  const allowedFlags = ["--investmentId", "--tokenAddress", "--amount", "--ratio", "--nftId", "--priceRange", "--slippageBps"];
  const flags = parseFlags(rawFlags, allowedFlags);
  if (!ID_PATTERN.test(String(flags["--investmentId"] ?? ""))) throw new Error("A valid --investmentId from the live catalog is required.");
  for (const [key, value] of Object.entries(flags)) {
    if (key === "--tokenAddress" && !ADDRESS_PATTERN.test(value)) throw new Error("Invalid token address.");
    if (!["--tokenAddress", "--investmentId"].includes(key) && !/^[A-Za-z0-9._-]+$/.test(value)) {
      throw new Error("Invalid characters in " + key + ".");
    }
  }

  const lock = await acquireLocalLock(LOCK_PATH);
  try {
    await walletPreflight();
    const chainId = await readBscChainId();
    if (chainId !== "56") throw new Error("RPC chain mismatch. No transaction was sent.");

    const input = {
      action,
      investmentId: flags["--investmentId"],
      tokenAddress: flags["--tokenAddress"],
      amount: flags["--amount"],
      ratio: flags["--ratio"],
      nftId: flags["--nftId"],
      priceRange: flags["--priceRange"],
      slippageBps: flags["--slippageBps"],
    };
    const gate = createLocalExecutionGate({
      runner: runBaw,
      receiptReader: readBscReceipt,
      chainReader: readBscChainId,
    });
    const preview = await gate.preview(input);
    console.log("\n=== REVIEW THIS EXACT BNB CHAIN PREVIEW ===");
    console.log(JSON.stringify(preview, null, 2));
    console.log("\nNothing has been executed yet.");
    console.log("Preview expires at Unix ms: " + preview.expiresAt);
    console.log("To authorize only this preview, type: EXECUTE " + preview.previewId.slice(-8).toUpperCase());

    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    let answer;
    try { answer = await rl.question("> "); } finally { rl.close(); }
    const expected = "EXECUTE " + preview.previewId.slice(-8).toUpperCase();
    if (answer.trim() !== expected) {
      console.log("Cancelled. No transaction command was run.");
      return;
    }

    const result = await gate.execute({
      previewId: preview.previewId,
      approvalDigest: preview.approvalDigest,
      confirm: true,
    });
    console.log("\n=== EXECUTION / RECEIPT RESULT ===");
    console.log(JSON.stringify(result, null, 2));
    if (result.ok) {
      console.log("Receipt confirms success on BNB Smart Chain. Tx hash: " + result.txHash);
    } else {
      console.log("Not confirmed as successful. Do not retry automatically; reconcile the transaction hash and wallet state first.");
    }
  } finally {
    await releaseLocalLock(lock, LOCK_PATH);
  }
}

async function main() {
  const [command, arg, ...rest] = process.argv.slice(2);
  if (command === "catalog") return catalog(arg);
  if (command === "history") return history([arg, ...rest].filter(Boolean));
  if (command === "execute") return executeAction(arg, rest);
  usage();
  if (command) throw new Error("Unknown command.");
}

main().catch((error) => {
  console.error("Phoveus local execution stopped: " + String(error?.message || "unknown error"));
  process.exitCode = 1;
});
