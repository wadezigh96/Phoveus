/**
 * Phoveus backend proxy
 * ---------------------
 * This server has two jobs:
 *
 *  1. /api/agent-call   → receive a market snapshot from the frontend, ask Claude
 *                          for a trading call (symbol / call / confidence / reasoning),
 *                          fall back to a local heuristic if Claude is unavailable.
 *
 *  2. /api/place-order  → validate an explicitly approved request, verify the discovered
 *                          MCP order schema, and remain fail-closed until that schema is
 *                          explicitly mapped. No guessed order is forwarded.
 *
 * SECURITY PRINCIPLES:
 *  - Claude API keys and Binance Agent OS tokens live ONLY on this server
 *    (via the .env file). They are NEVER sent to the browser.
 *  - /api/place-order rejects unapproved requests and never guesses an MCP schema.
 *  - Live order execution remains disabled until the exact runtime schema is verified.
 *  - CORS is restricted to ALLOWED_ORIGIN (no wildcard "*").
 */

import "dotenv/config";
import crypto from "node:crypto";
import path from "node:path";
import { readFileSync } from "node:fs";
import express from "express";
import cors from "cors";
import Anthropic from "@anthropic-ai/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  BINANCE_AGENT_OS_URL as BINANCE_AGENT_OS_OAUTH_URL,
  getAgentOsProvider,
  beginAgentOsAuth,
  finishAgentOsAuth,
  requireAgentOsProvider,
  isAgentOsAuthorized,
  clearAgentOsSession,
} from "./agent-os-oauth.js";
import { PHOVEUS_PIPELINE, runPhoveusPipeline } from "./phoveus-pipeline.js";
import { compareRwaBnbYield, readUnderlyingYield, readBnbFlexibleApy } from "./phoveus-yield.js";
import { readVenusBnbMarket } from "./phoveus-venus.js";
import { assessVenusDeposit, VENUS_AGENT_CONFIG } from "./integrations/venus/agent-executor.js";
import { readVenusUsdtEarn } from "./phoveus-venus-earn.js";
import { readPancakeSwapBscPools } from "./phoveus-pancakeswap.js";
import { isLocalBawBridgeEnabled, readLocalBawWallet, previewLocalBawDefi } from "./phoveus-baw-local.js";
import { analyzeYieldForTermix } from "./integrations/termix/yield-agent.js";
import { getCmcQuote } from "./integrations/cmc/market-data.js";
import { readBinanceRwaMarketData } from "./integrations/binance-rwa/market-data.js";
import { readBscRwaToken } from "./integrations/rwa-bsc/token-reader.js";
import { runDefiTask, getDefiTaskStatus } from "./integrations/defi/task-router.js";

const {
  PORT = 8787,
  ALLOWED_ORIGIN = "http://localhost:5500",
  ANTHROPIC_API_KEY = "",
  BINANCE_AGENT_OS_URL = BINANCE_AGENT_OS_OAUTH_URL,
  BINANCE_WEB3_API_KEY = "",
  BINANCE_WEB3_API_SECRET = "",
  BINANCE_WEB3_BASE_URL = "https://web3.binance.com/build",
  ADMIN_DEBUG_KEY = "",
} = process.env;

const app = express();
const APP_HTML = path.join(process.cwd(), "phoveus-agent-os.html");
const AGENT_REGISTRATION = JSON.parse(
  readFileSync(new URL("./.well-known/agent-registration.json", import.meta.url), "utf8")
);
app.use(express.json({ limit: "64kb" }));
app.use(
  cors({
    origin: ALLOWED_ORIGIN,
    methods: ["GET", "POST"],
  })
);

// Very simple in-memory rate limit per IP.
// For production traffic, replace with Redis / API gateway rate limiting.
const rateBuckets = new Map();
function simpleRateLimit(maxPerMinute = 20) {
  return (req, res, next) => {
    const key = req.ip;
    const now = Date.now();
    const windowMs = 60_000;
    const bucket = rateBuckets.get(key) ?? [];
    const recent = bucket.filter((t) => now - t < windowMs);
    if (recent.length >= maxPerMinute) {
      return res.status(429).json({ error: "Too many requests, please try again shortly." });
    }
    recent.push(now);
    rateBuckets.set(key, recent);
    next();
  };
}

const SYMBOLS = ["BTCUSDT", "ETHUSDT", "BNBUSDT"];

// Public Binance market-data proxy used by the browser.
// Binance documents GET /api/v3/ticker/24hr as public market data.
app.get("/api/market", simpleRateLimit(30), async (_req, res) => {
  try {
    const url = new URL("https://api.binance.com/api/v3/ticker/24hr");
    url.searchParams.set("symbols", JSON.stringify(SYMBOLS));
    const response = await fetch(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    const payload = await response.json().catch(() => null);
    console.error("[/api/market] Binance diagnostic:", {
      status: response.status,
      contentType: response.headers.get("content-type"),
      isArray: Array.isArray(payload),
      length: Array.isArray(payload) ? payload.length : null,
    });
    if (!response.ok || !Array.isArray(payload)) {
      throw new Error("Binance public market data unavailable.");
    }
    const rows = payload
      .filter((row) =>
        SYMBOLS.includes(String(row?.symbol || "")) &&
        Number.isFinite(Number(row?.lastPrice)) &&
        Number.isFinite(Number(row?.priceChangePercent))
      )
      .map((row) => ({
        symbol: String(row.symbol),
        lastPrice: String(row.lastPrice),
        priceChangePercent: String(row.priceChangePercent),
        closeTime: Number(row.closeTime || 0),
      }));
    if (rows.length !== SYMBOLS.length) {
      return res.status(502).json({
        ok: false,
        error: "Incomplete Binance market snapshot.",
        executionLocked: true,
      });
    }
    return res.json({
      ok: true,
      source: "binance-public",
      data: rows,
      fetchedAt: Date.now(),
    });
  } catch (err) {
    console.error("[/api/market] Binance public market data failed:", err.message);
    return res.status(502).json({
      ok: false,
      error: "Live Binance market data unavailable.",
      executionLocked: true,
    });
  }
});

// ---------------------------------------------------------------------------
// 1) /api/agent-call — reasoning (Claude + local heuristic fallback)
// ---------------------------------------------------------------------------

const anthropic = ANTHROPIC_API_KEY ? new Anthropic({ apiKey: ANTHROPIC_API_KEY }) : null;

function heuristicCall({ prices, changePct }) {
  let bestSym = SYMBOLS[0];
  let bestAbs = -1;
  for (const s of SYMBOLS) {
    const chg = changePct?.[s];
    if (typeof chg === "number" && Number.isFinite(chg) && Math.abs(chg) > bestAbs) {
      bestAbs = Math.abs(chg);
      bestSym = s;
    }
  }
  const chg = changePct?.[bestSym];
  if (!Number.isFinite(chg)) {
    return {
      symbol: bestSym,
      call: "neutral",
      confidence: 0,
      reasoning: "Required Binance market data is unavailable. Analysis is guarded and no directional signal is issued.",
      executionLocked: true,
    };
  }
  let call = "neutral";
  if (chg > 0.3) call = "long";
  else if (chg < -0.3) call = "short";
  const confidence = Math.max(50, Math.min(90, 50 + Math.round(Math.abs(chg) * 20)));

  let reasoning;
  if (call === "long") {
    reasoning = `${bestSym} is up ${chg.toFixed(2)}% over the last 24h — short-term momentum looks positive.`;
  } else if (call === "short") {
    reasoning = `${bestSym} is down ${Math.abs(chg).toFixed(2)}% over the last 24h — selling pressure is still visible.`;
  } else {
    reasoning = `${bestSym} is relatively flat (${chg.toFixed(2)}% over 24h) — no strong directional signal yet.`;
  }
  return { symbol: bestSym, call, confidence, reasoning };
}

function isValidCall(obj) {
  return (
    obj &&
    typeof obj === "object" &&
    SYMBOLS.includes(obj.symbol) &&
    ["long", "short", "neutral"].includes(obj.call) &&
    typeof obj.confidence === "number" &&
    typeof obj.reasoning === "string"
  );
}

app.post("/api/rwa/agent-call", simpleRateLimit(20), async (req, res) => {
  const symbol = String(req.body?.symbol || "NVDA").trim().toUpperCase();
  const platformId = String(req.body?.platformId || "bstock").trim();
  try {
    const data = await runConceptPipeline(symbol, platformId);
    return res.json({ agent: "Phoveus", ...data, source: data.reasoningSource || data.source });
  } catch (err) {
    console.error("[/api/rwa/agent-call] failed:", err.message);
    return res.status(200).json({
      ok: true,
      agent: "Phoveus",
      decision: "WAIT",
      executionLocked: true,
      orderForwarded: false,
      source: "fallback-demo",
      degraded: true,
      rationale: "Pipeline failed closed. No order was sent.",
      error: "RWA agent pipeline is temporarily unavailable; execution remains locked.",
    });
  }
});

app.post("/api/agent-call", simpleRateLimit(20), (_req, res) => {
  return res.status(409).json({
    ok: false,
    decision: "WAIT",
    executionLocked: true,
    orderForwarded: false,
    error: "Legacy crypto agent-call is outside the Phoveus tokenized-stock pipeline. Use POST /api/rwa/agent-call.",
  });
});

// ---------------------------------------------------------------------------
// 1.5) Phoveus agent capability registry
// ---------------------------------------------------------------------------

const PHOVEUS_SKILLS = [
  {
    id: "phoveus-rwa-research",
    name: "RWA Research",
    role: "Structures tokenized-stock context from Binance Web3 RWA data.",
  },
  {
    id: "phoveus-market-clock",
    name: "Market Clock",
    role: "Tracks on-chain/reference clocks, market state, and reference age.",
  },
  {
    id: "phoveus-risk-guard",
    name: "Reopening Risk Guard",
    role: "Fails closed during reopening, reference-lag, or restricted-data states.",
  },
  {
    id: "phoveus-execution-approval",
    name: "Execution Approval",
    role: "Requires explicit human approval before an order can reach MCP execution.",
  },
];

app.get("/api/agent/capabilities", (req, res) => {
  const skills = [
    { id: "binance-tokenized-securities-info", name: "Tokenized Securities Discovery", role: "Resolves supported tokenized-stock representations and providers." },
    { id: "binance-query-token-info", name: "Token Identity", role: "Resolves token, contract, and chain identity before on-chain actions." },
    { id: "binance-query-token-audit", name: "Token Audit", role: "Adds an asset-security/context check before execution." },
    { id: "pancakeswap-bsc-pool-analytics", name: "PancakeSwap BNB Chain Pool Analytics", role: "Reads indexed BSC V2, V3, StableSwap, and Infinity pool TVL, 24h volume, and source-reported APR. Informational only; no token audit, swap quote, approval, signing, or swap execution." },
    { id: "venus-usdt-earn-market", name: "Venus USDT Earn Market", role: "Reads the exact BNB Chain USDT supply market and source-reported APY. Informational only; no deposit, redemption, or wallet action." },
    ...PHOVEUS_SKILLS,
    { id: "binance-agentic-wallet", name: "Agentic Wallet", role: "Provides a controlled wallet-action adapter behind Phoveus risk and approval gates." },
  ];
  res.json({
    ok: true,
    agent: "Phoveus",
    specialization: "Tokenized-stock market-clock intelligence",
    skills,
    skillPipeline: PHOVEUS_PIPELINE,
    executionPolicy: {
      automaticTrading: false,
      humanApprovalRequired: true,
      guardedStates: ["REOPENING", "REFERENCE_LAG", "DATA_RESTRICTED", "NO_ASSET", "STALE_REFERENCE"],
      orderForwarded: false,
    },
    integrations: {
      binanceWeb3Rwa: Boolean(BINANCE_WEB3_API_KEY && BINANCE_WEB3_API_SECRET),
      binanceAgentOsConfigured: Boolean(BINANCE_AGENT_OS_URL && (process.env.PHOVEUS_SESSION_SECRET || process.env.ADMIN_DEBUG_KEY)),
      defiAnalytics: {
        pancakeswapBscPools: { endpoint: "/api/pancakeswap/bsc-pools", configured: true, readOnly: true, executionLocked: true },
        venusUsdtEarn: { endpoint: "/api/venus/usdt-earn", configured: true, readOnly: true, executionLocked: true },
      },
      agenticWalletLocalPreview: {
        endpoint: "/api/defi/baw/preview",
        configured: process.env.PHOVEUS_BAW_PREVIEW_ENABLED === "true" && !process.env.VERCEL,
        localOnly: true,
        previewOnly: true,
        executionLocked: true,
      },
    },
  });
});

// ---------------------------------------------------------------------------
// 2) Binance Web3 RWA API — signed read-only tokenized-stock data
// ---------------------------------------------------------------------------

function buildBinanceWeb3Signature({ timestamp, method, requestPath, body = "" }) {
  const preHash = timestamp + method.toUpperCase() + requestPath + body;
  return crypto
    .createHmac("sha256", BINANCE_WEB3_API_SECRET)
    .update(preHash)
    .digest("base64");
}

async function binanceWeb3Request(path, query = {}) {
  if (!BINANCE_WEB3_API_KEY || !BINANCE_WEB3_API_SECRET) {
    throw new Error("BINANCE_WEB3_API_KEY / BINANCE_WEB3_API_SECRET are not configured.");
  }

  const url = new URL(path, BINANCE_WEB3_BASE_URL);
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && value !== "") {
      url.searchParams.set(key, String(value));
    }
  }

  const requestPath = url.pathname + (url.search ? url.search : "");
  const timestamp = new Date().toISOString();
  const sign = buildBinanceWeb3Signature({
    timestamp,
    method: "GET",
    requestPath,
    body: "",
  });

  const response = await fetch(url, {
    method: "GET",
    headers: {
      "X-OC-APIKEY": BINANCE_WEB3_API_KEY,
      "X-OC-SIGN": sign,
      "X-OC-TIMESTAMP": timestamp,
      "X-OC-RECV-WINDOW": "5000",
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(10_000),
  });

  const payload = await response.json().catch(() => ({
    code: -1,
    msg: "Binance Web3 API returned a non-JSON response.",
  }));

  // Binance Web3 can return HTTP 200 while reporting a business error in JSON.
  if (!response.ok || (payload && payload.code !== undefined && payload.code !== 0)) {
    const err = new Error(payload?.msg || `Binance Web3 HTTP ${response.status}`);
    err.status = response.status || 502;
    err.payload = payload;
    throw err;
  }

  return payload;
}

async function binanceWeb3Post(path, body) {
  if (!BINANCE_WEB3_API_KEY || !BINANCE_WEB3_API_SECRET) {
    throw new Error("BINANCE_WEB3_API_KEY / BINANCE_WEB3_API_SECRET are not configured.");
  }

  const url = new URL(path, BINANCE_WEB3_BASE_URL);
  const requestPath = url.pathname;
  const requestBody = JSON.stringify(body ?? {});
  const timestamp = new Date().toISOString();
  const sign = buildBinanceWeb3Signature({
    timestamp,
    method: "POST",
    requestPath,
    body: requestBody,
  });

  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-OC-APIKEY": BINANCE_WEB3_API_KEY,
      "X-OC-SIGN": sign,
      "X-OC-TIMESTAMP": timestamp,
      "X-OC-RECV-WINDOW": "5000",
      Accept: "application/json",
    },
    body: requestBody,
    signal: AbortSignal.timeout(10_000),
  });

  const payload = await response.json().catch(() => ({
    code: -1,
    msg: "Binance Web3 API returned a non-JSON response.",
  }));

  if (!response.ok || payload?.code !== 0) {
    const err = new Error(payload?.msg || `Binance Web3 HTTP ${response.status}`);
    err.status = response.status || 502;
    err.payload = payload;
    throw err;
  }

  return payload;
}

const RWA_FALLBACK_ASSETS = [
  { symbol: "NVDA", name: "NVIDIA Corp.", platformId: "bstock", chainId: "56", assetType: "Tokenized Stock", referencePrice: null },
  { symbol: "TSLA", name: "Tesla Inc.", platformId: "bstock", chainId: "56", assetType: "Tokenized Stock", referencePrice: null },
  { symbol: "AAPL", name: "Apple Inc.", platformId: "bstock", chainId: "56", assetType: "Tokenized Stock", referencePrice: null },
  { symbol: "MSFT", name: "Microsoft Corp.", platformId: "bstock", chainId: "56", assetType: "Tokenized Stock", referencePrice: null },
];

function rwaFallback(keyword = "") {
  const q = String(keyword).trim().toUpperCase();
  const matches = RWA_FALLBACK_ASSETS.filter((asset) =>
    !q || asset.symbol.includes(q) || asset.name.toUpperCase().includes(q)
  );
  return {
    ok: true,
    source: "fallback-demo",
    degraded: true,
    message: "Binance Web3 RWA data is temporarily unavailable in this deployment environment. Showing a clearly labeled demo catalog; no live price is claimed.",
    items: matches.length ? matches : RWA_FALLBACK_ASSETS,
  };
}

function isBinanceRestrictedError(err) {
  const msg = String(err?.message || "").toLowerCase();
  const upstream = String(err?.payload?.msg || "").toLowerCase();
  return msg.includes("restricted location") ||
    upstream.includes("restricted location") ||
    err?.payload?.code === 40301 ||
    err?.payload?.code === 40302 ||
    err?.payload?.code === 40303;
}

function requireRwaConfig(res) {
  if (!BINANCE_WEB3_API_KEY || !BINANCE_WEB3_API_SECRET) {
    res.status(503).json({
      error: "Binance Web3 RWA API is not configured.",
      hint: "Set BINANCE_WEB3_API_KEY and BINANCE_WEB3_API_SECRET in the server environment.",
    });
    return false;
  }
  return true;
}

// Wallet balance — signed read-only BSC balance check.
// Official Binance endpoint: GET /api/v1/dex/balance/all-token-balances-by-address
app.get("/api/wallet/balance", simpleRateLimit(20), async (req, res) => {
  if (!requireRwaConfig(res)) return;

  const address = String(req.query.address || "").trim();
  const chains = String(req.query.chains || "56").trim();
  const evmAddress = /^0x[a-fA-F0-9]{40}$/;

  if (!evmAddress.test(address)) {
    return res.status(400).json({ ok: false, error: "address must be a valid EVM wallet address." });
  }
  if (chains !== "56") {
    return res.status(400).json({ ok: false, error: "Phoveus balance check currently supports BSC chain ID 56 only." });
  }

  try {
    const data = await binanceWeb3Request("/api/v1/dex/balance/all-token-balances-by-address", {
      address,
      chains,
      excludeRiskToken: "true",
      page: "1",
      pageSize: "100",
    });
    return res.json({
      ok: true,
      phase: "balance-check",
      source: "binance",
      chainId: "56",
      address,
      data: data?.data || [],
      timestamp: data?.timestamp || null,
    });
  } catch (err) {
    console.error("[/api/wallet/balance] Binance Web3 failed:", err.message);
    if (isBinanceRestrictedError(err)) {
      return res.status(403).json({
        ok: false,
        phase: "balance-check",
        source: "binance",
        error: "Binance Web3 Wallet API is unavailable in this deployment environment because of a restricted-location response.",
        executionVerified: false,
      });
    }
    return res.status(err.status || 502).json({
      ok: false,
      phase: "balance-check",
      source: "binance",
      error: "Wallet balance is temporarily unavailable.",
      diagnostic: {
        httpStatus: Number(err?.status || 502),
        binanceCode: err?.payload?.code ?? null,
        binanceMessage: typeof err?.payload?.msg === "string" ? err.payload.msg.slice(0, 300) : null,
      },
    });
  }
});

// Search tokenized stocks by ticker/company/contract address.
// Example: GET /api/rwa/search?keyword=NVDA&platformId=bstock
app.get("/api/rwa/search", simpleRateLimit(30), async (req, res) => {
  if (!requireRwaConfig(res)) return;

  const keyword = String(req.query.keyword || "").trim();
  const platformId = String(req.query.platformId || "").trim();

  if (!keyword || keyword.length > 80) {
    return res.status(400).json({ error: "keyword is required and must be <= 80 characters." });
  }
  if (platformId && !["ondo", "bstock"].includes(platformId)) {
    return res.status(400).json({ error: "platformId must be 'ondo' or 'bstock'." });
  }

  try {
    const data = await binanceWeb3Request("/api/v1/dex/market/rwa/search", {
      keyword,
      ...(platformId ? { platformId } : {}),
    });
    return res.json(data);
  } catch (err) {
    console.error("[/api/rwa/search] Binance Web3 failed:", err.message);
    if (isBinanceRestrictedError(err)) {
      return res.json(rwaFallback(keyword));
    }
    // Any live RWA upstream failure is presented as an explicit demo/degraded
    // state rather than a broken HTTP error. No live price is claimed.
    return res.json({
      ...rwaFallback(keyword),
      error: "Live Binance Web3 RWA search is unavailable; showing demo catalog.",
      executionLocked: true,
    });
  }
});

// Batch tokenized-stock price: on-chain token price + underlying reference price.
// Example: GET /api/rwa/price?binanceChainId=56&tokenContractAddresses=0x...
app.get("/api/rwa/price", simpleRateLimit(30), async (req, res) => {
  if (!requireRwaConfig(res)) return;

  const binanceChainId = String(req.query.binanceChainId || "56").trim();
  const tokenContractAddresses = String(req.query.tokenContractAddresses || "").trim();

  if (!tokenContractAddresses) {
    return res.status(400).json({ error: "tokenContractAddresses is required." });
  }

  const addresses = tokenContractAddresses.split(",").map((x) => x.trim()).filter(Boolean);
  if (addresses.length === 0 || addresses.length > 100) {
    return res.status(400).json({ error: "Provide 1-100 token contract addresses." });
  }

  try {
    const data = await binanceWeb3Request("/api/v1/dex/market/rwa/price", {
      binanceChainId,
      tokenContractAddresses: addresses.join(","),
    });
    return res.json(data);
  } catch (err) {
    console.error("[/api/rwa/price] Binance Web3 failed:", err.message);
    if (isBinanceRestrictedError(err)) {
      return res.json({
        ok: true,
        source: "fallback-demo",
        degraded: true,
        message: "Live Binance RWA price data is unavailable in this deployment environment.",
        items: [],
      });
    }
    return res.status(err.status || 502).json({
      ok: false,
      source: "binance",
      error: "Tokenized-stock price data is temporarily unavailable.",
      ...(err.payload ? { binance: err.payload } : {}),
    });
  }
});

// Tokenized-stock list with market status, token price, reference price, volume and metadata.
// Example: GET /api/rwa/tokens?binanceChainId=56&platformId=bstock
app.get("/api/rwa/tokens", simpleRateLimit(20), async (req, res) => {
  if (!requireRwaConfig(res)) return;

  const binanceChainId = String(req.query.binanceChainId || "").trim();
  const platformId = String(req.query.platformId || "").trim();
  const tabId = String(req.query.tabId || "").trim();

  if (platformId && !["ondo", "bstock"].includes(platformId)) {
    return res.status(400).json({ error: "platformId must be 'ondo' or 'bstock'." });
  }

  try {
    const data = await binanceWeb3Request("/api/v1/dex/market/rwa/tokens", {
      ...(binanceChainId ? { binanceChainId } : {}),
      ...(platformId ? { platformId } : {}),
      ...(tabId ? { tabId } : {}),
    });
    return res.json(data);
  } catch (err) {
    console.error("[/api/rwa/tokens] Binance Web3 failed:", err.message);
    if (isBinanceRestrictedError(err)) {
      return res.json(rwaFallback(""));
    }
    return res.status(err.status || 502).json({
      ok: false,
      source: "binance",
      error: "Tokenized-stock catalog is temporarily unavailable.",
      ...(err.payload ? { binance: err.payload } : {}),
    });
  }
});

// Underlying market data for one tokenized stock.
// Example: GET /api/rwa/underlying-market?binanceChainId=56&tokenContractAddress=0x...
app.get("/api/rwa/underlying-market", simpleRateLimit(30), async (req, res) => {
  if (!requireRwaConfig(res)) return;

  const binanceChainId = String(req.query.binanceChainId || "56").trim();
  const tokenContractAddress = String(req.query.tokenContractAddress || "").trim();

  if (!tokenContractAddress) {
    return res.status(400).json({ error: "tokenContractAddress is required." });
  }

  try {
    const data = await binanceWeb3Request("/api/v1/dex/market/rwa/underlying-market", {
      binanceChainId,
      tokenContractAddress,
    });
    return res.json(data);
  } catch (err) {
    console.error("[/api/rwa/underlying-market] Binance Web3 failed:", err.message);
    if (isBinanceRestrictedError(err)) {
      return res.json({
        ok: true,
        source: "fallback-demo",
        degraded: true,
        message: "Live underlying-market data is unavailable in this deployment environment.",
        items: [],
      });
    }
    return res.status(err.status || 502).json({
      ok: false,
      source: "binance",
      error: "Underlying market data is temporarily unavailable.",
      ...(err.payload ? { binance: err.payload } : {}),
    });
  }
});

// ---------------------------------------------------------------------------
// 2.5) Binance Web3 Trading API — quote only (Phase 1)
// ---------------------------------------------------------------------------
// Phase 1 deliberately stops at quote generation. No transaction is signed,
// broadcast, or executed here. The browser wallet will remain the signer in
// later phases.
//
// Official Binance Web3 quote endpoint:
// GET /api/v1/dex/aggregator/quote
// BSC chainId: 56
app.get("/api/trade/quote", simpleRateLimit(20), async (req, res) => {
  if (!requireRwaConfig(res)) return;

  const binanceChainId = String(req.query.binanceChainId || "56").trim();
  const amount = String(req.query.amount || "").trim();
  const fromTokenAddress = String(req.query.fromTokenAddress || "").trim();
  const toTokenAddress = String(req.query.toTokenAddress || "").trim();
  const userWalletAddress = String(req.query.userWalletAddress || "").trim();

  const evmAddress = /^0x[a-fA-F0-9]{40}$/;
  const positiveInteger = /^[1-9][0-9]*$/;

  if (binanceChainId !== "56") {
    return res.status(400).json({ error: "Phoveus trading demo currently supports BSC chain ID 56 only." });
  }
  if (!positiveInteger.test(amount)) {
    return res.status(400).json({ error: "amount must be a positive integer string in the token's smallest unit." });
  }
  if (!evmAddress.test(fromTokenAddress) || !evmAddress.test(toTokenAddress)) {
    return res.status(400).json({ error: "fromTokenAddress and toTokenAddress must be valid EVM addresses." });
  }
  if (fromTokenAddress.toLowerCase() === toTokenAddress.toLowerCase()) {
    return res.status(400).json({ error: "fromTokenAddress and toTokenAddress must be different." });
  }
  if (!evmAddress.test(userWalletAddress)) {
    return res.status(400).json({ error: "userWalletAddress must be a valid EVM wallet address." });
  }

  try {
    const data = await binanceWeb3Request("/api/v1/dex/aggregator/quote", {
      binanceChainId,
      amount,
      fromTokenAddress,
      toTokenAddress,
      userWalletAddress,
    });

    return res.json({
      ok: true,
      phase: "quote",
      source: "binance",
      chainId: "56",
      data: data?.data || [],
      timestamp: data?.timestamp || null,
    });
  } catch (err) {
    console.error("[/api/trade/quote] Binance Web3 failed:", err.message);
    if (isBinanceRestrictedError(err)) {
      return res.status(403).json({
        ok: false,
        phase: "quote",
        source: "binance",
        error: "Binance Web3 Trading API is unavailable in this deployment environment because of a restricted-location response.",
        executionVerified: false,
      });
    }
    return res.status(err.status || 502).json({
      ok: false,
      phase: "quote",
      source: "binance",
      error: "Trading quote is temporarily unavailable.",
      ...(err.payload ? { binance: err.payload } : {}),
    });
  }
});

// Build swap calldata from a fresh Binance quote. This endpoint only
// constructs transaction data; it does not sign or broadcast anything.
app.get("/api/trade/swap", simpleRateLimit(20), async (req, res) => {
  if (!requireRwaConfig(res)) return;

  const binanceChainId = String(req.query.binanceChainId || "56").trim();
  const amount = String(req.query.amount || "").trim();
  const fromTokenAddress = String(req.query.fromTokenAddress || "").trim();
  const toTokenAddress = String(req.query.toTokenAddress || "").trim();
  const userWalletAddress = String(req.query.userWalletAddress || "").trim();
  const quoteId = String(req.query.quoteId || "").trim();
  const slippagePercent = String(req.query.slippagePercent || "0.5").trim();

  const evmAddress = /^0x[a-fA-F0-9]{40}$/;
  const positiveInteger = /^[1-9][0-9]*$/;
  const validSlippage = /^(?:0|[0-9]+(?:\.[0-9]{1,2})?)$/;

  if (binanceChainId !== "56") {
    return res.status(400).json({ error: "Phoveus trading demo currently supports BSC chain ID 56 only." });
  }
  if (!positiveInteger.test(amount)) {
    return res.status(400).json({ error: "amount must be a positive integer string in the token's smallest unit." });
  }
  if (!evmAddress.test(fromTokenAddress) || !evmAddress.test(toTokenAddress)) {
    return res.status(400).json({ error: "fromTokenAddress and toTokenAddress must be valid EVM addresses." });
  }
  if (!evmAddress.test(userWalletAddress)) {
    return res.status(400).json({ error: "userWalletAddress must be a valid EVM wallet address." });
  }
  if (!quoteId || quoteId.length > 200) {
    return res.status(400).json({ error: "quoteId is required." });
  }
  if (!validSlippage.test(slippagePercent) || Number(slippagePercent) < 0 || Number(slippagePercent) > 50) {
    return res.status(400).json({ error: "slippagePercent must be between 0 and 50." });
  }

  try {
    const data = await binanceWeb3Request("/api/v1/dex/aggregator/swap", {
      binanceChainId,
      amount,
      fromTokenAddress,
      toTokenAddress,
      userWalletAddress,
      quoteId,
      slippagePercent,
      approveTransaction: "true",
    });

    return res.json({
      ok: true,
      phase: "build-swap",
      source: "binance",
      chainId: "56",
      executionVerified: false,
      transactionBuilt: true,
      data: data?.data || null,
      timestamp: data?.timestamp || null,
    });
  } catch (err) {
    console.error("[/api/trade/swap] Binance Web3 failed:", err.message);
    if (isBinanceRestrictedError(err)) {
      return res.status(403).json({
        ok: false,
        phase: "build-swap",
        source: "binance",
        error: "Binance Web3 Trading API is unavailable in this deployment environment because of a restricted-location response.",
        executionVerified: false,
      });
    }
    return res.status(err.status || 502).json({
      ok: false,
      phase: "build-swap",
      source: "binance",
      error: "Swap transaction build is temporarily unavailable.",
      ...(err.payload ? { binance: err.payload } : {}),
    });
  }
});

// ---------------------------------------------------------------------------
// Phase 2.1 — Binance Transaction API gas estimation
// ---------------------------------------------------------------------------
app.post("/api/transaction/gas-limit", simpleRateLimit(20), async (req, res) => {
  if (!requireRwaConfig(res)) return;

  const binanceChainId = String(req.body?.binanceChainId || "56").trim();
  const rawTx = req.body?.evmTx;

  if (binanceChainId !== "56") {
    return res.status(400).json({ error: "Phoveus transaction tools currently support BSC chain ID 56 only." });
  }

  if (!rawTx || typeof rawTx !== "object" || Array.isArray(rawTx)) {
    return res.status(400).json({ error: "evmTx object is required." });
  }

  const from = String(rawTx.from || "").trim();
  const to = String(rawTx.to || "").trim();
  const value = String(rawTx.value ?? "0").trim();
  const data = String(rawTx.data ?? "0x").trim();

  const evmAddress = /^0x[a-fA-F0-9]{40}$/;
  const hexData = /^0x(?:[a-fA-F0-9]{2})*$/;
  const decimalOrHex = /^(?:0|[1-9][0-9]*|0x[0-9a-fA-F]+)$/;

  if (!evmAddress.test(from) || !evmAddress.test(to)) {
    return res.status(400).json({ error: "evmTx.from and evmTx.to must be valid EVM addresses." });
  }
  if (!decimalOrHex.test(value)) {
    return res.status(400).json({ error: "evmTx.value must be a decimal or hex integer string." });
  }
  if (!hexData.test(data)) {
    return res.status(400).json({ error: "evmTx.data must be valid hex calldata." });
  }

  try {
    const result = await binanceWeb3Post("/api/v1/dex/pre-transaction/gas-limit", {
      binanceChainId,
      evmTx: { from, to, value, data },
    });

    return res.json({
      ok: true,
      phase: "gas-limit",
      source: "binance",
      chainId: "56",
      executionVerified: false,
      broadcasted: false,
      data: result?.data || null,
      timestamp: result?.timestamp || null,
    });
  } catch (err) {
    console.error("[/api/transaction/gas-limit] Binance Web3 failed:", err.message);
    if (isBinanceRestrictedError(err)) {
      return res.status(403).json({
        ok: false,
        phase: "gas-limit",
        source: "binance",
        error: "Binance Web3 Transaction API is unavailable in this deployment environment because of a restricted-location response.",
        executionVerified: false,
        broadcasted: false,
      });
    }

    return res.status(err.status || 502).json({
      ok: false,
      phase: "gas-limit",
      source: "binance",
      error: "Gas-limit estimation is temporarily unavailable.",
      executionVerified: false,
      broadcasted: false,
      ...(err.payload ? { binance: err.payload } : {}),
    });
  }
});

// ---------------------------------------------------------------------------
// Phase 2 — Binance Transaction API simulation
// ---------------------------------------------------------------------------
// This is an off-chain dry run. It never signs or broadcasts a transaction.
app.post("/api/transaction/simulate", simpleRateLimit(20), async (req, res) => {
  if (!requireRwaConfig(res)) return;

  const binanceChainId = String(req.body?.binanceChainId || "56").trim();
  const rawTx = req.body?.evmTx;

  if (binanceChainId !== "56") {
    return res.status(400).json({ error: "Phoveus transaction simulation currently supports BSC chain ID 56 only." });
  }

  if (!rawTx || typeof rawTx !== "object" || Array.isArray(rawTx)) {
    return res.status(400).json({ error: "evmTx object is required." });
  }

  const from = String(rawTx.from || "").trim();
  const to = String(rawTx.to || "").trim();
  const value = String(rawTx.value ?? "0").trim();
  const data = String(rawTx.data ?? "0x").trim();

  const evmAddress = /^0x[a-fA-F0-9]{40}$/;
  const hexData = /^0x(?:[a-fA-F0-9]{2})*$/;
  const decimalOrHex = /^(?:0|[1-9][0-9]*|0x[0-9a-fA-F]+)$/;

  if (!evmAddress.test(from) || !evmAddress.test(to)) {
    return res.status(400).json({ error: "evmTx.from and evmTx.to must be valid EVM addresses." });
  }
  if (!decimalOrHex.test(value)) {
    return res.status(400).json({ error: "evmTx.value must be a decimal or hex integer string." });
  }
  if (!hexData.test(data)) {
    return res.status(400).json({ error: "evmTx.data must be valid hex calldata." });
  }

  const evmTx = { from, to, value, data };

  try {
    const result = await binanceWeb3Post("/api/v1/dex/pre-transaction/simulate", {
      binanceChainId,
      evmTx,
    });

    return res.json({
      ok: true,
      phase: "simulation",
      source: "binance",
      chainId: "56",
      executionVerified: false,
      broadcasted: false,
      data: result?.data || null,
      timestamp: result?.timestamp || null,
    });
  } catch (err) {
    console.error("[/api/transaction/simulate] Binance Web3 failed:", err.message);
    if (isBinanceRestrictedError(err)) {
      return res.status(403).json({
        ok: false,
        phase: "simulation",
        source: "binance",
        error: "Binance Web3 Transaction API is unavailable in this deployment environment because of a restricted-location response.",
        executionVerified: false,
        broadcasted: false,
      });
    }

    return res.status(err.status || 502).json({
      ok: false,
      phase: "simulation",
      source: "binance",
      error: "Transaction simulation is temporarily unavailable.",
      executionVerified: false,
      broadcasted: false,
      ...(err.payload ? { binance: err.payload } : {}),
    });
  }
});

// ---------------------------------------------------------------------------
// 3) Phoveus Market-Clock Intelligence — RWA market-state engine
// ---------------------------------------------------------------------------


async function runConceptPipeline(symbol, platformId) {
  return runPhoveusPipeline({
    symbol,
    platformId,
    search: (query) => binanceWeb3Request("/api/v1/dex/market/rwa/search", query),
    price: (query) => binanceWeb3Request("/api/v1/dex/market/rwa/price", query),
    underlyingMarket: (query) => binanceWeb3Request("/api/v1/dex/market/rwa/underlying-market", query),
    isRestricted: isBinanceRestrictedError,
    walletAdapter: () => ({ connected: false, schemaVerified: false }),
    reason: async (context) => {
      if (!anthropic) return null;
      const response = await anthropic.messages.create({
        model: "claude-sonnet-4-6",
        max_tokens: 250,
        messages: [{
          role: "user",
          content: [
            "You are Phoveus, a tokenized-stock market-clock intelligence agent.",
            "Use ONLY the supplied context. Do not invent prices, timestamps, market status, or liquidity.",
            "Do not place or authorize trades. Return REVIEW or WAIT only.",
            JSON.stringify(context),
            'Return raw JSON: {"decision":"WAIT|REVIEW","rationale":"short factual explanation"}',
          ].join("\n"),
        }],
      });
      const block = response.content?.find((item) => item.type === "text");
      const clean = block?.text?.replace(/```json|```/g, "").trim();
      const parsed = clean ? JSON.parse(clean) : null;
      if (parsed?.decision !== "WAIT" && parsed?.decision !== "REVIEW") return null;
      return { decision: parsed.decision, rationale: String(parsed.rationale || "").slice(0, 500) };
    },
  });
}

function classifyRwaMarketState({ openState, marketStatus, nextOpenTime, divergencePct }) {
  const now = Date.now();
  const nextOpen = Number(nextOpenTime || 0);
  const minutesToOpen = nextOpen > now ? (nextOpen - now) / 60000 : null;

  if (openState === true || marketStatus === "regular") {
    return { state: "OPEN", reason: "Underlying market is open." };
  }
  if (minutesToOpen !== null && minutesToOpen <= 60) {
    return { state: "REOPENING", reason: "Underlying market is scheduled to reopen within 60 minutes." };
  }
  if (typeof divergencePct === "number" && Math.abs(divergencePct) >= 1) {
    return { state: "REFERENCE_LAG", reason: "Underlying market is closed and the on-chain/reference prices are diverging." };
  }
  return { state: "CLOSED", reason: "Underlying market is closed." };
}

function buildRwaIntelligenceFallback(symbol) {
  return {
    ok: true,
    source: "fallback-demo",
    degraded: true,
    asset: { symbol: symbol || "NVDA", name: symbol === "NVDA" ? "NVIDIA Corp." : "Tokenized stock" },
    intelligence: {
      state: "DATA_RESTRICTED",
      reason: "Live RWA market intelligence is unavailable in this deployment environment.",
      executionLocked: true,
      divergencePct: null,
      tokenPrice: null,
      referencePrice: null,
      snapshotAgeSeconds: null,
      nextOpenTime: null,
    },
  };
}

async function getRwaIntelligence(symbol, platformId) {
  const search = await binanceWeb3Request("/api/v1/dex/market/rwa/search", { keyword: symbol, platformId });
  const ticker = Array.isArray(search?.data)
    ? search.data.find((x) => String(x?.ticker || "").toUpperCase() === symbol)
    : search?.data?.[0];
  const asset = ticker?.assets?.find((x) => String(x?.binanceChainId) === "56") || ticker?.assets?.[0];

  if (!asset?.tokenContractAddress) {
    return {
      ok: true,
      source: "binance",
      asset: { symbol, platformId },
      intelligence: {
        state: "NO_ASSET",
        reason: "No supported BNB Chain tokenized asset was found.",
        executionLocked: true,
      },
    };
  }

  const chainId = String(asset.binanceChainId || "56");
  const address = asset.tokenContractAddress;
  const [priceResult, marketResult] = await Promise.all([
    binanceWeb3Request("/api/v1/dex/market/rwa/price", {
      binanceChainId: chainId,
      tokenContractAddresses: address,
    }),
    binanceWeb3Request("/api/v1/dex/market/rwa/underlying-market", {
      binanceChainId: chainId,
      tokenContractAddress: address,
    }),
  ]);

  const price = Array.isArray(priceResult?.data) ? priceResult.data[0] : null;
  const market = marketResult?.data || {};
  const status = market.statusInfo || {};
  const tokenPrice = Number(price?.tokenPrice);
  const referencePrice = Number(price?.referencePrice);
  const divergencePct = Number.isFinite(tokenPrice) && Number.isFinite(referencePrice) && referencePrice !== 0
    ? ((tokenPrice - referencePrice) / referencePrice) * 100
    : null;
  const snapshotMs = Number(marketResult?.timestamp || priceResult?.timestamp || 0);
  const snapshotAgeSeconds = snapshotMs ? Math.max(0, Math.round((Date.now() - snapshotMs) / 1000)) : null;
  const classification = classifyRwaMarketState({
    openState: status.openState,
    marketStatus: status.marketStatus,
    nextOpenTime: status.nextOpenTime,
    divergencePct,
  });

  const executionLocked =
    classification.state === "REOPENING" ||
    classification.state === "REFERENCE_LAG" ||
    classification.state === "DATA_RESTRICTED";

  return {
    ok: true,
    source: "binance",
    asset: {
      symbol: ticker?.ticker || symbol,
      name: ticker?.companyName || "Tokenized stock",
      platformId: asset.platformId || platformId,
      chainId,
      tokenContractAddress: address,
      tokenSymbol: asset.tokenSymbol || null,
    },
    intelligence: {
      state: classification.state,
      reason: classification.reason,
      executionLocked,
      marketStatus: status.marketStatus || null,
      openState: status.openState ?? null,
      nextOpenTime: status.nextOpenTime || null,
      nextCloseTime: status.nextCloseTime || null,
      tokenPrice: Number.isFinite(tokenPrice) ? tokenPrice : null,
      referencePrice: Number.isFinite(referencePrice) ? referencePrice : null,
      divergencePct: Number.isFinite(divergencePct) ? Number(divergencePct.toFixed(4)) : null,
      tokenPriceUpdatedAt: price?.tokenPriceUpdatedAt || null,
      snapshotAgeSeconds,
    },
  };
}

app.get("/api/rwa/intelligence", simpleRateLimit(20), async (req, res) => {
  const symbol = String(req.query.symbol || "NVDA").trim().toUpperCase();
  const platformId = String(req.query.platformId || "bstock").trim();
  if (!/^[A-Z0-9._-]{1,20}$/.test(symbol)) {
    return res.status(400).json({ error: "Invalid symbol." });
  }
  if (!["ondo", "bstock"].includes(platformId)) {
    return res.status(400).json({ error: "platformId must be 'ondo' or 'bstock'." });
  }
  try {
    const data = await runConceptPipeline(symbol, platformId);
    return res.json(data);
  } catch (err) {
    console.error("[/api/rwa/intelligence] pipeline failed:", err.message);
    return res.json({
      ...buildRwaIntelligenceFallback(symbol),
      decision: "WAIT",
      executionLocked: true,
      orderForwarded: false,
      error: "Live Binance Web3 RWA intelligence is unavailable; analysis is DATA_RESTRICTED.",
    });
  }
});


async function fetchBnbFlexibleYield() {
  const url = "https://www.binance.com/bapi/earn/v1/friendly/finance-earn/simple/product/simpleEarnProducts?asset=BNB";
  const response = await fetch(url, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(8000),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload) {
    throw new Error("BNB Simple Earn flexible APY is unavailable.");
  }
  return readBnbFlexibleApy(payload);
}


// TermiX yield analysis adapter. Read-only; no transaction path.
// CoinMarketCap quote proxy. API key remains server-side.
app.get("/api/cmc/quote", simpleRateLimit(20), async (req, res) => {
  try {
    const result = await getCmcQuote({
      symbol: req.query.symbol || "NVDAB",
    });
    return res.json(result);
  } catch (err) {
    const missingKey = err.message === "CMC_API_KEY is not configured";
    return res.status(missingKey ? 503 : 502).json({
      ok: false,
      provider: "coinmarketcap",
      error: missingKey
        ? "CMC API key is not configured on this server."
        : "CMC quote is currently unavailable.",
      executionLocked: true,
      orderForwarded: false,
    });
  }
});

async function termixYieldHandler(req, res) {
  const symbol = String(req.query.symbol || "NVDA").trim().toUpperCase();
  const platformId = String(req.query.platformId || "bstock").trim();

  if (!/^[A-Z0-9._-]{1,20}$/.test(symbol) ||
      !["ondo", "bstock"].includes(platformId)) {
    return res.status(400).json({
      ok: false,
      error: "symbol and platformId must identify a tokenized stock.",
    });
  }

  let profile = null;
  let asset = { symbol, platformId, chainId: "56" };
  let rwaSource = "unavailable";
  let bnbPayload = null;
  let bnbSource = "unavailable";

  if (platformId === "bstock" && symbol === "NVDA") {
    try {
      const liveRwa = await readBinanceRwaMarketData({ symbol: "NVDAB" });
      profile = {
        dividendYield: liveRwa.underlyingStock.dividendYieldPct,
      };
      asset = {
        symbol: liveRwa.symbol,
        ticker: liveRwa.ticker,
        platformId,
        chainId: "56",
        tokenContractAddress: liveRwa.contractAddress,
        tokenPriceUsd: liveRwa.tokenPriceUsd,
      };
      rwaSource = liveRwa.underlyingStock.dividendYieldPct === null
        ? "binance-missing-yield"
        : "binance-public-rwa-dynamic";
    } catch {
      profile = null;
      rwaSource = "unavailable";
    }
  } else {
  try {
    const search = await binanceWeb3Request(
      "/api/v1/dex/market/rwa/search",
      { keyword: symbol, platformId }
    );
    const ticker = Array.isArray(search?.data)
      ? search.data.find(
          (item) => String(item?.ticker || "").toUpperCase() === symbol
        )
      : null;
    const found = ticker?.assets?.find(
      (item) => String(item?.binanceChainId) === "56"
    );

    if (found?.tokenContractAddress) {
      asset = {
        symbol: ticker.ticker || symbol,
        name: ticker.companyName || null,
        platformId: found.platformId || platformId,
        chainId: "56",
        tokenContractAddress: found.tokenContractAddress,
      };
      profile = await binanceWeb3Request(
        "/api/v1/dex/market/rwa/underlying-profile",
        {
          binanceChainId: "56",
          tokenContractAddress: found.tokenContractAddress,
        }
      );
      rwaSource = readUnderlyingYield(profile).dividendYieldPct === null
        ? "binance-missing-yield"
        : "binance-web3";
    } else {
      rwaSource = "unavailable";
    }
  } catch (err) {
    rwaSource = isBinanceRestrictedError(err) ? "restricted" : "unavailable";
  }

  }

  try {
    const response = await fetch(
      "https://www.binance.com/bapi/earn/v1/friendly/finance-earn/simple/product/simpleEarnProducts?asset=BNB",
      {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(8000),
      }
    );
    const payload = await response.json().catch(() => null);
    if (!response.ok || !payload) {
      throw new Error("BNB Simple Earn flexible APY unavailable");
    }
    bnbPayload = payload;
    bnbSource = readBnbFlexibleApy(payload).apyPct === null
      ? "binance-missing-apy"
      : "binance-simple-earn-flexible-apy";
  } catch {
    bnbSource = "unavailable";
  }

  const report = analyzeYieldForTermix({
    underlyingProfile: profile,
    bnbFlexiblePayload: bnbPayload,
  });

  return res.json({
    ok: true,
    utility: "termix-yield-analysis",
    ...report,
    asset,
    sources: { rwa: rwaSource, bnb: bnbSource },
    executionLocked: true,
    orderForwarded: false,
  });
}
app.get("/api/termix/yield", simpleRateLimit(20), termixYieldHandler);

const A2A_CARD = {
  name: "Phoveus",
  description: "Phoveus provides read-only DeFi analytics through Venus and PancakeSwap, CoinMarketCap reference data, and TermiX tokenized-stock yield analysis. It reports source-specific values and keeps all wallet transactions locked.",
  url: "https://phoveus.vercel.app/api/a2a",
  protocolVersion: "0.3.0",
  version: "1.0.0",
  preferredTransport: "JSONRPC",
  capabilities: { streaming: false, pushNotifications: false },
  defaultInputModes: ["text"],
  defaultOutputModes: ["application/json"],
  skills: [{
    id: "defi-task-routing",
    name: "DeFi task routing",
    description: "Routes Venus deposit and PancakeSwap staking/liquidity analysis requests through existing protocol adapters, enriched with CoinMarketCap reference quotes. Read-only/preflight only; transaction execution remains locked.",
    tags: ["defi", "venus", "pancakeswap", "coinmarketcap", "bnb-chain"],
    examples: ["Analyze Venus yield", "Stake CAKE on PancakeSwap and check CMC market data", "Analyze yield for symbol: NVDA platformId: bstock"],
    inputModes: ["text"],
    outputModes: ["application/json"]
  }, {
    id: "termix-yield-analysis",
    name: "TermiX yield analysis",
    description: "Read-only comparison of tokenized-stock underlying dividend yield and BNB Simple Earn flexible APY. These are different measures, not guaranteed returns or a trade signal. No wallet transaction is signed, built, or forwarded.",
    tags: ["termix", "yield", "tokenized-stocks", "bnb-chain", "read-only"],
    examples: [
      "Analyze yield for symbol: NVDA platformId: bstock",
      "Compare tokenized-stock dividend yield with BNB flexible APY"
    ],
    inputModes: ["text"],
    outputModes: ["application/json"]
  }]
};

app.get("/.well-known/agent-card.json", (req, res) => {
  const host = req.hostname;
  const isPhoveusHost =
    host === "phoveus.vercel.app" ||
    /^phoveus-[a-z0-9-]+-wadezigh\.vercel\.app$/.test(host);
  const card = {
    ...A2A_CARD,
    url: isPhoveusHost
      ? `https://${host}/api/a2a`
      : A2A_CARD.url,
  };
  res.set("Cache-Control", "public, max-age=300").json(card);
});

app.post("/api/a2a", simpleRateLimit(20), async (req, res) => {
  const rpc = req.body;
  const id = rpc && Object.hasOwn(rpc, "id") ? rpc.id : null;
  const send = (payload) => res.status(200).json({ jsonrpc: "2.0", id, ...payload });
  const fail = (code, message) => send({ error: { code, message } });

  if (!rpc || Array.isArray(rpc) || rpc.jsonrpc !== "2.0" ||
      !Object.hasOwn(rpc, "id") ||
      !(typeof id === "string" ||
        (typeof id === "number" && Number.isSafeInteger(id))) ||
      typeof rpc.method !== "string") {
    return fail(-32600, "Invalid JSON-RPC request.");
  }
  if (rpc.method !== "message/send") {
    return fail(-32601, "Unsupported A2A method.");
  }

  const message = rpc.params?.message;
  if (!message || message.role !== "user" || !Array.isArray(message.parts)) {
    return fail(-32602, "Expected params.message with role user and parts.");
  }

  const input = message.parts
    .filter(p => p && typeof p.text === "string")
    .map(p => p.text)
    .join(" ")
    .slice(0, 2000);


  const defiIntent = /\b(venus|pancake\s*swap|pancakeswap|staking|stake|liquidity pool|yield farm)\b/i.test(input);
  let captured;

  if (defiIntent) {
    try {
      const report = await runDefiTask({ message: input }, {
        getCmcQuote,
        readPancakeSwapBscPools,
        readVenusBnbMarket,
        readVenusUsdtEarn,
        assessVenusDeposit,
        venusMarketAddress: VENUS_AGENT_CONFIG.marketAddress,
      });
      return send({
        result: {
          kind: "task",
          id: "phoveus-defi-" + String(id),
          contextId: "phoveus-context-" + String(id),
          status: getDefiTaskStatus(report),
          artifacts: [{
            artifactId: "defi-task-report",
            name: "Phoveus DeFi task report",
            parts: [{ kind: "data", data: report }]
          }]
        }
      });
    } catch (err) {
      return fail(-32602, err instanceof Error ? err.message : "Unable to route DeFi task.");
    }
  }


  const symbol = (input.match(/\b(?:symbol|ticker)\s*[:=]\s*([A-Z0-9._-]{1,20})/i)?.[1] || "NVDA").toUpperCase();
  const platformId = (input.match(/\bplatform(?:Id)?\s*[:=]\s*(ondo|bstock)\b/i)?.[1] || "bstock").toLowerCase();

  const fakeReq = { query: { symbol, platformId }, ip: req.ip };
  const fakeRes = {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(value) { captured = { statusCode: this.statusCode, body: value }; return value; }
  };

  try {
    await termixYieldHandler(fakeReq, fakeRes);
    if (!captured || captured.statusCode >= 400) {
      return fail(-32602, captured?.body?.error || "Invalid yield-analysis parameters.");
    }

    return send({
      result: {
        kind: "task",
        id: "phoveus-yield-" + String(id),
        contextId: "phoveus-context-" + String(id),
        status: { state: "completed" },
        artifacts: [{
          artifactId: "yield-report",
          name: "Read-only yield report",
          parts: [{
            kind: "data",
            data: {
              ...captured.body,
              executionLocked: true,
              orderForwarded: false
            }
          }]
        }]
      }
    });
  } catch {
    return fail(-32000, "Yield analysis failed. No transaction was sent.");
  }
});

app.get("/api/rwa/yield", simpleRateLimit(20), async (req, res) => {
  const symbol = String(req.query.symbol || "NVDA").trim().toUpperCase();
  const platformId = String(req.query.platformId || "bstock").trim();
  if (!/^[A-Z0-9._-]{1,20}$/.test(symbol) || !["ondo", "bstock"].includes(platformId)) {
    return res.status(400).json({ ok: false, error: "symbol and platformId must identify a tokenized stock." });
  }

  let rwa = { dividendYieldPct: null, latestDividend: null, unit: "percent" };
  let asset = { symbol, platformId };
  let rwaSource = "unavailable";
  let rwaError = null;
  try {
    if (platformId === "bstock" && symbol === "NVDA") {
      // Keep this route aligned with the proven public RWA dynamic source used by TermiX.
      const liveRwa = await readBinanceRwaMarketData({ symbol: "NVDAB" });
      rwa = {
        dividendYieldPct: liveRwa.underlyingStock.dividendYieldPct,
        latestDividend: null,
        unit: "percent",
      };
      asset = {
        symbol: liveRwa.symbol,
        ticker: liveRwa.ticker,
        platformId,
        chainId: "56",
        tokenContractAddress: liveRwa.contractAddress,
        tokenPriceUsd: liveRwa.tokenPriceUsd,
      };
      rwaSource = rwa.dividendYieldPct === null
        ? "binance-missing-yield"
        : "binance-public-rwa-dynamic";
      if (rwa.dividendYieldPct === null) {
        rwaError = "Binance RWA stock dividend yield is missing. No yield was inferred.";
      }
    } else {
      const search = await binanceWeb3Request("/api/v1/dex/market/rwa/search", { keyword: symbol, platformId });
      const ticker = Array.isArray(search?.data)
        ? search.data.find((item) => String(item?.ticker || "").toUpperCase() === symbol)
        : null;
      const found = ticker?.assets?.find((item) => String(item?.binanceChainId) === "56");
      if (!found?.tokenContractAddress) {
        rwaError = "No BNB Chain contract was returned. Yield was not inferred from the ticker.";
      } else {
        asset = {
          symbol: ticker.ticker || symbol,
          name: ticker.companyName || null,
          platformId: found.platformId || platformId,
          chainId: "56",
          tokenContractAddress: found.tokenContractAddress,
        };
        const profile = await binanceWeb3Request("/api/v1/dex/market/rwa/underlying-profile", {
          binanceChainId: "56",
          tokenContractAddress: found.tokenContractAddress,
        });
        rwa = readUnderlyingYield(profile);
        rwaSource = rwa.dividendYieldPct === null ? "binance-missing-yield" : "binance-web3";
      }
    }
  } catch (err) {
    rwaSource = isBinanceRestrictedError(err) ? "restricted" : "unavailable";
    rwaError = isBinanceRestrictedError(err)
      ? "Binance Web3 RWA yield is restricted in this environment."
      : "RWA dividend yield is unavailable. No yield was invented.";
  }

  let bnb = { apyPct: null, asset: "BNB", productId: null, rateType: "APY", unit: "percent" };
  let bnbSource = "unavailable";
  try {
    bnb = await fetchBnbFlexibleYield();
    bnbSource = bnb.apyPct === null ? "binance-missing-apy" : "binance-simple-earn-flexible-apy";
  } catch {
    bnbSource = "unavailable";
  }

  const comparison = compareRwaBnbYield({ rwaYieldPct: rwa.dividendYieldPct, bnbYieldPct: bnb.apyPct });
  return res.json({
    ok: true,
    utility: "rwa-bnb-yield",
    executionLocked: true,
    orderForwarded: false,
    asset,
    rwa: { ...rwa, source: rwaSource, error: rwaError },
    bnb: { ...bnb, source: bnbSource },
    comparison,
  });
});

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Venus BNB market — read-only indexed data. No transaction path.

app.get("/api/rwa/market-data", simpleRateLimit(20), async (_req, res) => {
  const results = await Promise.allSettled([
    readBinanceRwaMarketData({ symbol: "NVDAB" }),
    readBscRwaToken(),
    readVenusBnbMarket(),
  ]);

  const [binanceResult, tokenResult, venusResult] = results;
  const binance = binanceResult.status === "fulfilled" ? binanceResult.value : null;
  const token = tokenResult.status === "fulfilled" ? tokenResult.value : null;
  const venus = venusResult.status === "fulfilled" ? venusResult.value : null;

  const sourceStatus = {
    binanceRwa: binance ? "ok" : "unavailable",
    bscContract: token ? "ok" : "unavailable",
    venusBnb: venus ? "ok" : "unavailable",
  };

  const ok = Boolean(binance || token || venus);

  return res.status(ok ? 200 : 502).json({
    ok,
    symbol: "NVDAB",
    market: binance,
    tokenMetadata: token,
    venusBnb: venus ? venus.market : null,
    sourceStatus,
    errors: {
      binanceRwa: binance ? null : "Binance RWA market data unavailable.",
      bscContract: token ? null : "BSC token metadata unavailable.",
      venusBnb: venus ? null : "Venus BNB market data unavailable.",
    },
    readOnly: true,
    executionLocked: true,
    orderForwarded: false,
    note: "Underlying stock dividend data is not proof of token yield. Market data is informational, not transaction authorization.",
  });
});

app.get("/api/venus/bnb-market", simpleRateLimit(20), async (req, res) => {
  const accountAddress = String(req.query.accountAddress || "").trim();

  if (accountAddress && !/^0x[a-fA-F0-9]{40}$/.test(accountAddress)) {
    return res.status(400).json({
      ok: false,
      error: "accountAddress must be a valid EVM wallet address.",
      executionLocked: true,
    });
  }

  try {
    const market = await readVenusBnbMarket({ accountAddress });
    return res.json({
      ok: true,
      protocol: "Venus",
      market,
    });
  } catch (err) {
    console.error("[/api/venus/bnb-market] failed:", err.message);
    return res.status(502).json({
      ok: false,
      protocol: "Venus",
      error: "Venus BNB market data is temporarily unavailable.",
      executionLocked: true,
      readOnly: true,
    });
  }
});

// ---------------------------------------------------------------------------
// Local-only Agentic Wallet CLI bridge: balance reads and transaction previews.
// This is intentionally unavailable on Vercel and never broadcasts transactions.
// ---------------------------------------------------------------------------

app.get("/api/defi/baw/status", simpleRateLimit(10), async (req, res) => {
  if (!isLocalBawBridgeEnabled(req)) {
    return res.status(404).json({
      ok: false,
      available: false,
      executionLocked: true,
      transactionBroadcast: false,
      note: "Local BAW bridge is disabled. It is available only on loopback when PHOVEUS_BAW_PREVIEW_ENABLED=true; it is never enabled on Vercel.",
    });
  }
  try {
    const wallet = await readLocalBawWallet();
    return res.status(wallet.ok ? 200 : 502).json({ ...wallet, available: true });
  } catch (err) {
    return res.status(502).json({
      ok: false,
      available: true,
      error: "Local BAW wallet status/balance could not be read.",
      executionLocked: true,
      transactionBroadcast: false,
    });
  }
});

app.post("/api/defi/baw/preview", simpleRateLimit(6), async (req, res) => {
  if (!isLocalBawBridgeEnabled(req)) {
    return res.status(404).json({
      ok: false,
      available: false,
      executionLocked: true,
      transactionBroadcast: false,
      note: "Local BAW preview is disabled. It is available only on loopback when PHOVEUS_BAW_PREVIEW_ENABLED=true; it is never enabled on Vercel.",
    });
  }
  const origin = String(req.headers.origin || "");
  if (origin) {
    try {
      const originHost = new URL(origin).hostname.toLowerCase();
      if (!["localhost", "127.0.0.1", "::1"].includes(originHost)) {
        return res.status(403).json({ ok: false, error: "Local origin required.", executionLocked: true, transactionBroadcast: false });
      }
    } catch {
      return res.status(403).json({ ok: false, error: "Invalid origin.", executionLocked: true, transactionBroadcast: false });
    }
  }
  try {
    const result = await previewLocalBawDefi(req.body || {});
    return res.status(result.ok ? 200 : 422).json(result);
  } catch (err) {
    return res.status(400).json({
      ok: false,
      error: String(err?.message || "Unable to prepare BAW preview."),
      executionLocked: true,
      transactionBuilt: false,
      transactionBroadcast: false,
    });
  }
});

// ---------------------------------------------------------------------------

// Venus agent status and deposit-intent assessment.
// This does NOT simulate EVM execution, sign, or broadcast transactions.
app.get("/api/venus/agent-status", simpleRateLimit(20), async (_req, res) => {
  try {
    const market = await readVenusBnbMarket();
    return res.json({
      ok: true,
      agent: "Phoveus",
      protocol: "Venus",
      chainId: VENUS_AGENT_CONFIG.chainId,
      marketAddress: VENUS_AGENT_CONFIG.marketAddress,
      market,
      mode: "intent-assessment-only",
      executionAllowed: false,
      readOnly: true,
      orderForwarded: false,
      note: "Market data is informational. Autonomous execution is disabled."
    });
  } catch {
    return res.status(502).json({
      ok: false,
      agent: "Phoveus",
      protocol: "Venus",
      executionAllowed: false,
      readOnly: true,
      error: "Venus market status is unavailable."
    });
  }
});

app.post("/api/venus/deposit-assessment", simpleRateLimit(10), (req, res) => {
  try {
    const assessment = assessVenusDeposit({
      amountBnb: req.body?.amountBnb,
      chainId: VENUS_AGENT_CONFIG.chainId,
      marketAddress: VENUS_AGENT_CONFIG.marketAddress
    });

    return res.json({
      ok: true,
      assessmentType: "deposit-intent-only-not-evm-simulation",
      assessment,
      executionAllowed: false,
      transactionHash: null,
      orderForwarded: false
    });
  } catch (err) {
    return res.status(400).json({
      ok: false,
      executionAllowed: false,
      orderForwarded: false,
      error: err.message || "Deposit assessment failed."
    });
  }
});

// Venus USDT Earn — read-only market analytics.
app.get("/api/venus/usdt-earn", simpleRateLimit(20), async (_req, res) => {
  try {
    return res.json(await readVenusUsdtEarn());
  } catch (err) {
    console.error("[/api/venus/usdt-earn] failed:", err.message);
    return res.status(502).json({
      ok: false,
      protocol: "Venus",
      error: "Venus USDT Earn market data is temporarily unavailable.",
      readOnly: true,
      executionLocked: true,
      orderForwarded: false,
    });
  }
});

// PancakeSwap BNB Chain pools — read-only analytics.
app.get("/api/pancakeswap/bsc-pools", simpleRateLimit(20), async (_req, res) => {
  try {
    return res.json(await readPancakeSwapBscPools());
  } catch (err) {
    console.error("[/api/pancakeswap/bsc-pools] failed:", err.message);
    return res.status(502).json({
      ok: false,
      protocol: "PancakeSwap",
      error: "PancakeSwap BNB Chain pool analytics are temporarily unavailable.",
      readOnly: true,
      executionLocked: true,
      orderForwarded: false,
      transactionBuilt: false,
    });
  }
});

// 3) MCP client — Binance Agent OS OAuth + Streamable HTTP
// ---------------------------------------------------------------------------

let mcpClients = new Map();

function getMcpClient(req, res) {
  const provider = requireAgentOsProvider(req, res);
  const sessionCookie = String(req.headers.cookie || "").match(/phoveus_agent_session=([^;]+)/)?.[1] || "anonymous";
  const sessionKey = sessionCookie || "default";

  if (!mcpClients.has(sessionKey)) {
    mcpClients.set(sessionKey, (async () => {
      const transport = new StreamableHTTPClientTransport(new URL(BINANCE_AGENT_OS_URL), {
        authProvider: provider,
      });
      const client = new Client({ name: "phoveus-agent", version: "0.2.0" });
      await client.connect(transport);
      return client;
    })().catch((err) => {
      mcpClients.delete(sessionKey);
      throw err;
    }));
  }

  return mcpClients.get(sessionKey);
}

// OAuth Client ID Metadata Document (CIMD).
// Binance Agent OS does not use Dynamic Client Registration; the metadata URL
// is used as the public client_id by the MCP authorization flow.
app.get("/api/agent-os/client-metadata", (req, res) => {
  const proto = String(req.headers["x-forwarded-proto"] || (req.secure ? "https" : "http")).split(",")[0].trim();
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "");
  if (!host) return res.status(500).json({ error: "Cannot determine public host." });
  const baseUrl = `${proto}://${host}`;
  return res.json({
    client_id: `${baseUrl}/api/agent-os/client-metadata`,
    client_name: "Phoveus Agent OS",
    client_uri: baseUrl,
    redirect_uris: [`${baseUrl}/api/agent-os/callback`],
    application_type: "web",
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code"],
    response_types: ["code"],
  });
});

// Binance Agent OS supports user-developed agents through its OAuth/MCP flow.
// Phoveus starts the browser authorization and keeps execution fail-closed.
// Binance's current MCP authorization flow is initiated by a supported AI-agent
// host. Phoveus does not present itself as a supported Binance OAuth agent.
// Keep this endpoint as a deterministic integration guide instead of redirecting
// the browser into an OAuth flow that Binance will reject as an unsupported agent.
app.get("/api/agent-os/connect", (_req, res) => {
  return res.json({
    ok: true,
    connected: false,
    directWebOAuth: false,
    supportedAgentRequired: true,
    endpoint: BINANCE_AGENT_OS_URL,
    supportedAgents: ["Claude Code", "Claude Desktop", "Codex", "Codex CLI", "ChatGPT", "VS Code"],
    instructions: [
      "Open a Binance-supported AI-agent host.",
      "Add the Binance Agent OS MCP endpoint.",
      "Authenticate the supported agent with Binance.",
      "Use Phoveus as the market-clock, RWA research, risk-guard, and human-approval layer.",
    ],
    claudeCode: "claude mcp add binance-mcp-server --transport http https://agent.binance.com/mcp/agentic",
    executionLocked: true,
    note: "The Phoveus browser client does not claim direct Binance MCP authorization.",
  });
});

app.get("/api/agent-os/callback", (_req, res) => {
  return res.status(410).json({
    ok: false,
    code: "DIRECT_WEB_OAUTH_DISABLED",
    error: "Direct browser OAuth is disabled because this client is not a Binance-supported AI-agent host.",
    supportedAgentRequired: true,
    executionLocked: true,
  });
});

app.get("/api/agent-os/status", (_req, res) => {
  try {
    res.json({
      ok: true,
      authorized: false,
      directWebOAuth: false,
      supportedAgentRequired: true,
      supportedAgents: ["Claude Code", "Claude Desktop", "Codex", "Codex CLI", "ChatGPT", "VS Code"],
      endpoint: BINANCE_AGENT_OS_URL,
      authMode: "Supported AI agent → Binance MCP",
      tokenManagedBy: "Supported agent / Binance MCP session",
      note: "Phoveus does not claim direct Binance MCP authorization from this custom web client.",
    });
  } catch {
    res.status(500).json({ ok: false, authorized: false, supportedAgentRequired: true });
  }
});

app.post("/api/agent-os/disconnect", (req, res) => {
  try {
    clearAgentOsSession(req, res);
    res.json({ ok: true, authorized: false });
  } catch (err) {
    res.status(500).json({ ok: false, error: "Unable to disconnect Agent OS session." });
  }
});

// Debug endpoint: list the tools actually exposed by the MCP server.
app.get("/api/tools", async (req, res) => {
  if (!ADMIN_DEBUG_KEY || req.query.key !== ADMIN_DEBUG_KEY) {
    return res.status(403).json({ error: "Forbidden." });
  }
  try {
    const client = await getMcpClient(req, res);
    const listed = await client.listTools();
    const tools = Array.isArray(listed?.tools) ? listed.tools : [];
    res.json({
      ok: true,
      count: tools.length,
      tools: tools.map((tool) => ({
        name: tool.name,
        description: tool.description || "",
        inputSchema: tool.inputSchema || null,
      })),
    });
  } catch (err) {
    const status = err?.status || (String(err.message).includes("not authorized") ? 401 : 500);
    res.status(status).json({ error: "Unable to query Binance Agent OS MCP tools." });
  }
});

app.get("/api/agent/mcp-capabilities", async (req, res) => {
  if (!ADMIN_DEBUG_KEY || req.query.key !== ADMIN_DEBUG_KEY) {
    return res.status(403).json({ error: "Forbidden." });
  }
  try {
    const client = await getMcpClient(req, res);
    const listed = await client.listTools();
    const tools = Array.isArray(listed?.tools) ? listed.tools : [];
    const names = tools.map((tool) => String(tool.name || ""));
    const executionCandidates = names.filter((name) => /order|trade|swap|execute/i.test(name));
    res.json({
      ok: true,
      connected: true,
      toolCount: tools.length,
      executionCandidates,
      mapping: {
        marketClock: "Phoveus local deterministic skill",
        riskGuard: "Phoveus local deterministic skill",
        executionApproval: "confirmation flag only; no execution path is enabled",
        mcpExecution: "disabled; tool invocation is not implemented",
      },
      orderToolCandidate: executionCandidates.length > 0,
      liveOrderSchemaVerified: false,
      note: executionCandidates.length
        ? "Tool-name matches are candidates only. Supported schema validation and live execution are not implemented; execution remains disabled."
        : "No order-related tool-name candidate was found. Schema validation and live execution remain disabled.",
    });
  } catch (err) {
    const status = err?.status || (String(err.message).includes("not authorized") ? 401 : 502);
    res.status(status).json({
      ok: false,
      connected: false,
      error: "Binance Agent OS MCP capability discovery failed.",
    });
  }
});

// ---------------------------------------------------------------------------
// 4) /api/place-order — fail-closed execution gate
// ---------------------------------------------------------------------------

app.get("/api/rwa/decision", simpleRateLimit(20), async (req, res) => {
  const symbol = String(req.query.symbol || "NVDA").trim().toUpperCase();
  const platformId = String(req.query.platformId || "bstock").trim();
  try {
    const data = await runConceptPipeline(symbol, platformId);
    return res.status(200).json(data);
  } catch (err) {
    console.error("[/api/rwa/decision] failed:", err.message);
    return res.status(200).json({
      ...buildRwaIntelligenceFallback(symbol),
      decision: "WAIT",
      executionLocked: true,
      orderForwarded: false,
      rationale: "Live RWA intelligence is unavailable in this deployment environment; execution remains locked.",
    });
  }
});

app.post("/api/place-order", simpleRateLimit(10), async (req, res) => {
  const { symbol, side, quantity, orderType = "MARKET", confirmed } = req.body ?? {};

  if (confirmed !== true) {
    return res.status(400).json({
      error: "Order rejected: field 'confirmed' must be true. Explicit user approval in the UI is required before calling this endpoint.",
    });
  }
  const ticker = String(symbol || "").trim().toUpperCase();
  if (!/^[A-Z0-9._-]{1,20}$/.test(ticker) || SYMBOLS.includes(ticker)) {
    return res.status(400).json({ error: "place-order only accepts a tokenized-stock ticker from the Phoveus pipeline, not a spot crypto symbol." });
  }
  const pipeline = await runConceptPipeline(ticker, String(req.body?.platformId || "bstock"));
  if (pipeline.executionLocked || pipeline.decision === "WAIT") {
    return res.status(409).json({
      error: "Order rejected by the market-clock risk guard.",
      executionVerified: false,
      orderForwarded: false,
      decision: pipeline.decision,
      stages: pipeline.stages,
    });
  }
  if (!["BUY", "SELL"].includes(side)) {
    return res.status(400).json({ error: "side must be 'BUY' or 'SELL'." });
  }
  if (typeof quantity !== "number" || quantity <= 0) {
    return res.status(400).json({ error: "quantity must be a positive number." });
  }

  try {
    const client = await getMcpClient(req, res);

    // Never guess the MCP tool name or argument schema.
    // Discovery must explicitly verify an order-capable tool before live execution.
    const listed = await client.listTools();
    const tools = Array.isArray(listed?.tools) ? listed.tools : [];
    const orderTool = tools.find((tool) => {
      const name = String(tool?.name || "").toLowerCase();
      return /^(place_order|create_order|submit_order)$/.test(name);
    });

    if (!orderTool) {
      return res.status(503).json({
        error: "No verified Binance Agent OS order tool is available. Live execution remains disabled.",
        executionVerified: false,
      });
    }

    const schema = orderTool.inputSchema;
    if (!schema || typeof schema !== "object") {
      return res.status(503).json({
        error: "Binance Agent OS order tool has no usable input schema. Live execution remains disabled.",
        executionVerified: false,
      });
    }

    // The generic legacy mapping is intentionally disabled until the exact
    // discovered schema is explicitly compatible with Phoveus' approval contract.
    return res.status(503).json({
      error: "Order tool discovered, but its schema has not been explicitly mapped to Phoveus. No order was sent.",
      executionVerified: false,
      discoveredTool: orderTool.name,
      requiredApproval: true,
    });
  } catch (err) {
    console.error("[/api/place-order] failed:", err.message);
    res.status(502).json({ error: `Failed to reach Binance Agent OS MCP: ${err.message}` });
  }
});

// Public ERC-8004 agent card; no wallet secrets or transaction signing.
app.get(
  ["/.well-known/agent-registration.json", "/api/agent-registration"],
  (_req, res) => {
    res.set("Cache-Control", "public, max-age=300");
    res.type("application/json").json(AGENT_REGISTRATION);
  }
);

app.get("/healthz", async (req, res) => {
  const agentOsConfigured = Boolean(BINANCE_AGENT_OS_URL && (process.env.PHOVEUS_SESSION_SECRET || process.env.ADMIN_DEBUG_KEY));
  let agentOs = {
    configured: agentOsConfigured,
    connected: false,
    toolsAvailable: null,
  };

  // Health checks never expose the MCP token or tool arguments.
  if (agentOsConfigured) {
    try {
      if (isAgentOsAuthorized(req, res)) {
        const client = await getMcpClient(req, res);
        const listed = await client.listTools();
        agentOs.connected = true;
        agentOs.toolsAvailable = Array.isArray(listed?.tools) ? listed.tools.length : 0;
      }
    } catch (err) {
      agentOs.error = "MCP connection check failed";
    }
  }

  res.json({
    ok: true,
    binanceWeb3Rwa: Boolean(BINANCE_WEB3_API_KEY && BINANCE_WEB3_API_SECRET),
    rwaFallback: true,
    binanceAgentOs: agentOs,
  });
});

app.get("/", (_req, res) => {
  res.sendFile(APP_HTML);
});

export default app;

if (process.env.VERCEL !== "1") {
  app.listen(PORT, () => {
    console.log(`Phoveus backend proxy running at http://localhost:${PORT}`);
    console.log(`Allowed CORS origin: ${ALLOWED_ORIGIN}`);
    console.log(`Claude reasoning: ${anthropic ? "enabled" : "disabled (using heuristic fallback)"}`);
    console.log(`Binance Web3 RWA API: ${BINANCE_WEB3_API_KEY && BINANCE_WEB3_API_SECRET ? "configured" : "not configured"}`);
    console.log(`Binance Agent OS MCP: ${BINANCE_AGENT_OS_URL ? "OAuth enabled" : "not configured"}`);
  });
}
