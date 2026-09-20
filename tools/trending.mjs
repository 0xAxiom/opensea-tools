#!/usr/bin/env node
// trending.mjs — top NFT collections by volume with momentum indicators.
//
// Answers "what's hot right now?" for agents scanning for opportunity or
// tracking market sentiment. Fetches the top N collections by volume for
// the chosen period, then pulls stats concurrently to add floor, sales
// count, and 24h-vs-period-average momentum.
//
// usage:
//   node trending.mjs [--period 1d|7d|30d] [--limit N] [--chain <chain>] [--min-floor ETH] [--max-floor ETH] [--min-volume ETH] [--json]
//   node trending.mjs
//   node trending.mjs --period 1d --limit 10
//   node trending.mjs --chain base --limit 20 --max-floor 0.1 --json
//   node trending.mjs --period 7d --min-volume 100 --json

import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const OS_BASE = "https://api.opensea.io/api/v2";
const SUPPORTED_CHAINS = new Set(["ethereum", "base", "polygon"]);

const PERIOD_KEY = {
  "1d": "one_day_volume",
  "7d": "seven_day_volume",
  "30d": "thirty_day_volume",
};

function loadKey() {
  try {
    const k = execSync(
      "security find-generic-password -a axiom -s openclaw.OPENSEA_API_KEY -w",
      { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] },
    ).trim();
    if (k) return k;
  } catch {}
  if (process.env.OPENSEA_API_KEY) return process.env.OPENSEA_API_KEY;
  const envPath = join(homedir(), ".axiom/wallet.env");
  const raw = readFileSync(envPath, "utf8");
  const match = raw.match(/^OPENSEA_API_KEY=(.+)$/m);
  if (!match) throw new Error("OPENSEA_API_KEY not found in keychain or ~/.axiom/wallet.env");
  return match[1].replace(/^["']|["']$/g, "").trim();
}

function usage(msg) {
  if (msg) process.stderr.write(`error: ${msg}\n\n`);
  process.stderr.write(
    `usage: trending [--period 1d|7d|30d] [--limit N] [--chain <chain>] [--min-floor ETH] [--max-floor ETH] [--min-volume ETH] [--json]\n` +
      `       trending                          # top 15 by 7d vol, ethereum\n` +
      `       trending --period 1d --limit 10   # hottest 10 by 24h vol\n` +
      `       trending --chain base --max-floor 0.1 --json\n` +
      `       trending --period 7d --min-volume 100 --json\n`,
  );
  process.exit(msg ? 1 : 0);
}

function requireFlagValue(name, raw) {
  if (raw == null || raw.startsWith("--")) usage(`${name} requires a value`);
  return raw;
}

function parsePositiveIntFlag(name, raw, max) {
  const value = requireFlagValue(name, raw);
  if (!/^[1-9]\d*$/.test(value)) usage(`${name} must be a positive integer`);
  const n = Number(value);
  if (n > max) usage(`${name} must be 1-${max}`);
  return n;
}

function parseEthFlag(name, raw) {
  const value = requireFlagValue(name, raw);
  if (!/^(?:\d+|\d*\.\d+)$/.test(value)) usage(`${name} must be a full-string non-negative ETH amount`);
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) usage(`${name} must be a non-negative ETH amount`);
  return n;
}

function parseChain(raw) {
  const value = requireFlagValue("--chain", raw).trim().toLowerCase();
  if (!value) usage("--chain requires a non-empty value");
  if (!SUPPORTED_CHAINS.has(value)) {
    usage(`unsupported chain: ${raw} -- allowed: ${[...SUPPORTED_CHAINS].join(", ")}`);
  }
  return value;
}

function parseArgs(argv) {
  let period = "7d";
  let limit = 15;
  let chain = "ethereum";
  let minFloor = null;
  let maxFloor = null;
  let minVolume = null;
  let json = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") {
      json = true;
    } else if (a === "--period") {
      const v = requireFlagValue("--period", argv[++i]);
      if (!PERIOD_KEY[v]) usage(`--period must be 1d, 7d, or 30d`);
      period = v;
    } else if (a === "--limit") {
      limit = parsePositiveIntFlag("--limit", argv[++i], 100);
    } else if (a === "--chain") {
      chain = parseChain(argv[++i]);
    } else if (a === "--min-floor") {
      minFloor = parseEthFlag("--min-floor", argv[++i]);
    } else if (a === "--max-floor") {
      maxFloor = parseEthFlag("--max-floor", argv[++i]);
    } else if (a === "--min-volume") {
      minVolume = parseEthFlag("--min-volume", argv[++i]);
    } else if (a === "-h" || a === "--help") {
      usage();
    } else {
      usage(`unexpected argument: ${a}`);
    }
  }

  if (minFloor != null && maxFloor != null && minFloor > maxFloor) {
    usage("--min-floor cannot be greater than --max-floor");
  }

  return { period, limit, chain, minFloor, maxFloor, minVolume, json };
}

async function osGet(path, apiKey) {
  const url = `${OS_BASE}${path}`;
  const res = await fetch(url, {
    headers: { "x-api-key": apiKey, accept: "application/json" },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`OpenSea ${res.status} on ${path}: ${body.slice(0, 200)}`);
  }
  return res.json();
}

async function fetchCollectionStats(slug, apiKey) {
  const [meta, stats] = await Promise.all([
    osGet(`/collections/${slug}`, apiKey).catch(() => ({ name: slug, contracts: [] })),
    osGet(`/collections/${slug}/stats`, apiKey).catch(() => ({})),
  ]);

  const s = stats.total || {};
  const d1 = stats.intervals?.find((i) => i.interval === "one_day") || {};
  const d7 = stats.intervals?.find((i) => i.interval === "seven_day") || {};
  const d30 = stats.intervals?.find((i) => i.interval === "thirty_day") || {};

  return {
    slug,
    name: meta.name || slug,
    chain: meta.contracts?.[0]?.chain || "unknown",
    floor: s.floor_price ?? null,
    volume_1d: d1.volume ?? null,
    volume_7d: d7.volume ?? null,
    volume_30d: d30.volume ?? null,
    sales_1d: d1.sales ?? null,
    sales_7d: d7.sales ?? null,
    sales_30d: d30.sales ?? null,
  };
}

function momentum(vol24h, vol7d) {
  if (vol24h == null || vol7d == null || vol7d === 0) return null;
  const avg7d = vol7d / 7;
  return ((vol24h - avg7d) / avg7d) * 100;
}

function arrow(pct) {
  if (pct == null) return "  --";
  if (pct >= 50) return `^^ +${pct.toFixed(0)}%`;
  if (pct >= 10) return ` ^  +${pct.toFixed(0)}%`;
  if (pct >= -10) return ` -> ${pct >= 0 ? "+" : ""}${pct.toFixed(0)}%`;
  if (pct >= -50) return ` v  ${pct.toFixed(0)}%`;
  return `vv  ${pct.toFixed(0)}%`;
}

function fmt(n, decimals = 2) {
  if (n == null || isNaN(n)) return "--";
  return n.toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

function pad(s, len, right = false) {
  const str = String(s ?? "--");
  if (right) return str.padStart(len);
  return str.slice(0, len).padEnd(len);
}

async function main() {
  const { period, limit, chain, minFloor, maxFloor, minVolume, json: jsonMode } = parseArgs(process.argv.slice(2));
  const apiKey = loadKey();

  const filterLabel = [
    minFloor != null ? `floor >= ${minFloor} ETH` : null,
    maxFloor != null ? `floor <= ${maxFloor} ETH` : null,
    minVolume != null ? `${period} volume >= ${minVolume} ETH` : null,
  ].filter(Boolean).join("  *  ");

  process.stderr.write(
    `trending  *  ${chain}  *  top ${limit} by ${period} volume${filterLabel ? `  *  ${filterLabel}` : ""}  *  fetching...\r`,
  );

  const orderBy = PERIOD_KEY[period];
  const listData = await osGet(
    `/collections?chain=${chain}&order_by=${orderBy}&limit=${limit}`,
    apiKey,
  );

  const slugs = (listData.collections || []).map((c) => c.collection || c.slug).filter(Boolean);
  if (!slugs.length) {
    process.stderr.write(`\nno collections returned for chain=${chain}\n`);
    process.exit(1);
  }

  const BATCH = 5;
  const results = [];
  for (let i = 0; i < slugs.length; i += BATCH) {
    const batch = slugs.slice(i, i + BATCH);
    const settled = await Promise.allSettled(batch.map((s) => fetchCollectionStats(s, apiKey)));
    for (const r of settled) {
      if (r.status === "fulfilled") results.push(r.value);
    }
    if (i + BATCH < slugs.length) await new Promise((r) => setTimeout(r, 200));
  }

  process.stderr.write(`${" ".repeat(70)}\r`);

  const volKey = { "1d": "volume_1d", "7d": "volume_7d", "30d": "volume_30d" }[period];
  const salesKey = { "1d": "sales_1d", "7d": "sales_7d", "30d": "sales_30d" }[period];
  const periodLabel = { "1d": "24h vol", "7d": "7d vol ", "30d": "30d vol" }[period];

  const rows = results
    .filter((r) => minFloor == null || (r.floor != null && r.floor >= minFloor))
    .filter((r) => maxFloor == null || (r.floor != null && r.floor <= maxFloor))
    .filter((r) => minVolume == null || (r[volKey] != null && r[volKey] >= minVolume))
    .map((r, idx) => ({
      rank: idx + 1,
      ...r,
      period,
      period_volume_key: volKey,
      period_sales_key: salesKey,
      period_volume: r[volKey] ?? null,
      period_sales: r[salesKey] ?? null,
      momentum_pct: momentum(r.volume_1d, r.volume_7d),
    }));

  if (jsonMode) {
    process.stdout.write(JSON.stringify(rows, null, 2) + "\n");
    return;
  }

  const SEP = "-".repeat(88);
  console.log(`\ntrending  *  ${chain}  *  top ${rows.length} by ${period} volume${filterLabel ? `  *  ${filterLabel}` : ""}`);
  console.log(SEP);
  console.log(
    `${pad("#", 3)}  ${pad("collection", 28)}  ${pad("floor (ETH)", 11, true)}  ${pad(periodLabel, 13, true)}  ${pad("sales", 6, true)}  24h vs avg`,
  );
  console.log(SEP);

  for (const r of rows) {
    const volVal = r[volKey];
    const salesVal = r[salesKey];
    const trend = arrow(r.momentum_pct);
    console.log(
      `${pad(r.rank, 3)}  ${pad(r.name, 28)}  ${pad(fmt(r.floor), 11, true)}  ${pad(fmt(volVal, 1), 13, true)}  ${pad(salesVal != null ? salesVal.toLocaleString() : "--", 6, true)}  ${trend}`,
    );
  }

  console.log(SEP);
  console.log(`24h momentum vs 7d daily avg  |  ^^ >+50%  ^ +10-50%  -> flat  v -50%  vv <-50%`);
}

main().catch((err) => {
  process.stderr.write(`error: ${err.message}\n`);
  process.exit(1);
});
