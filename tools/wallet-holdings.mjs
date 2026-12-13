#!/usr/bin/env node
// wallet-holdings.mjs — NFT portfolio snapshot for a wallet address.
//
// Fetches all NFTs held by a wallet, groups by collection, prices each
// collection at its current floor, and totals estimated portfolio value.
// Useful for agents doing portfolio appraisals or position sizing.
//
// usage:
//   node wallet-holdings.mjs <address>
//   node wallet-holdings.mjs <address> --chain base
//   node wallet-holdings.mjs <address> --json
//   node wallet-holdings.mjs <address> --limit 5   # show top N collections only
//   node wallet-holdings.mjs <address> --max-pages 5 --cursor <nextCursor>

import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const BASE = "https://api.opensea.io/api/v2";
const ETH_USD = 2_400; // rough fallback; used only for display totals
const SUPPORTED_CHAINS = new Set(["ethereum", "base", "polygon"]);

function loadKey() {
  try {
    const k = execSync("security find-generic-password -a axiom -s openclaw.OPENSEA_API_KEY -w", {
      encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
    }).trim();
    if (k) return k;
  } catch {}
  if (process.env.OPENSEA_API_KEY) return process.env.OPENSEA_API_KEY;
  const envPath = join(homedir(), ".axiom/wallet.env");
  const content = readFileSync(envPath, "utf8");
  const match = content.match(/^OPENSEA_API_KEY=(.+)$/m);
  if (!match) throw new Error("OPENSEA_API_KEY not found in keychain or ~/.axiom/wallet.env");
  return match[1].replace(/^["']|["']$/g, "").trim();
}

function usage(msg) {
  if (msg) process.stderr.write(`error: ${msg}\n\n`);
  process.stderr.write(
    `usage: wallet-holdings <address> [--chain ethereum|base|polygon] [--limit N] [--max-pages N] [--cursor TOKEN] [--json]\n` +
    `       wallet-holdings 0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045\n` +
    `       wallet-holdings 0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045 --json\n` +
    `       wallet-holdings 0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045 --max-pages 3 --cursor "$NEXT_CURSOR" --json\n\n` +
    `  --limit controls displayed collections, not NFT scan depth\n` +
    `  --max-pages caps OpenSea NFT pages scanned (200 NFTs/page, default 20, max 50)\n` +
    `  --cursor resumes from JSON nextCursor after a capped scan\n`,
  );
  process.exit(msg ? 1 : 0);
}

function parsePositiveInt(raw, flagName, max = null) {
  const value = String(raw ?? "").trim();
  if (!/^\d+$/.test(value)) usage(`${flagName} must be a positive integer`);
  const n = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(n) || n < 1) usage(`${flagName} must be a positive integer`);
  if (max != null && n > max) usage(`${flagName} must be no greater than ${max}`);
  return n;
}

function parseWallet(raw) {
  const value = String(raw ?? "").trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(value)) usage("address must be a 20-byte EVM address");
  return value;
}

function parseChain(raw) {
  const value = String(raw ?? "").trim().toLowerCase();
  if (!value) usage("--chain requires a non-empty value");
  if (!SUPPORTED_CHAINS.has(value)) {
    usage(`unsupported chain: ${raw}; expected ethereum, base, or polygon`);
  }
  return value;
}

function readFlagValue(argv, index, flagName) {
  const value = argv[index + 1];
  if (value == null || value.startsWith("--")) usage(`${flagName} requires a value`);
  if (String(value).trim() === "") usage(`${flagName} requires a non-empty value`);
  return value;
}

function parseArgs(argv) {
  let address = null;
  let chain = "ethereum";
  let json = false;
  let limit = null;
  let maxPages = 20;
  let cursor = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") json = true;
    else if (a === "-h" || a === "--help") usage();
    else if (a === "--chain") chain = parseChain(readFlagValue(argv, i++, "--chain"));
    else if (a === "--cursor") {
      cursor = readFlagValue(argv, i++, "--cursor").trim();
      if (!cursor || cursor.startsWith("--")) usage("--cursor requires a non-empty token");
    }
    else if (a === "--limit") limit = parsePositiveInt(readFlagValue(argv, i++, "--limit"), "--limit");
    else if (a === "--max-pages") maxPages = parsePositiveInt(readFlagValue(argv, i++, "--max-pages"), "--max-pages", 50);
    else if (a.startsWith("--")) usage(`unknown flag: ${a}`);
    else if (!address) address = parseWallet(a);
    else usage(`unexpected argument: ${a}`);
  }
  if (!address) usage("address required");
  if (cursor === "") usage("--cursor requires a token");
  return { address, chain, json, limit, maxPages, cursor };
}

async function osGet(path, apiKey) {
  const url = `${BASE}${path}`;
  const res = await fetch(url, {
    headers: { "x-api-key": apiKey, accept: "application/json" },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`OpenSea ${res.status} on ${path}: ${body.slice(0, 120)}`);
  }
  return res.json();
}

// Paginate NFTs for a wallet (up to maxPages pages of 200)
async function fetchAllNfts(address, chain, apiKey, maxPages = 20, startCursor = null) {
  const nfts = [];
  let cursor = startCursor;
  let pagesScanned = 0;
  for (let page = 0; page < maxPages; page++) {
    const qs = `limit=200${cursor ? `&next=${encodeURIComponent(cursor)}` : ""}`;
    const data = await osGet(`/chain/${chain}/account/${address}/nfts?${qs}`, apiKey);
    pagesScanned += 1;
    if (data.nfts) nfts.push(...data.nfts);
    if (!data.next) return { nfts, pagesScanned, nextCursor: null, stoppedByPageLimit: false };
    cursor = data.next;
  }
  return { nfts, pagesScanned, nextCursor: cursor, stoppedByPageLimit: Boolean(cursor) };
}

// Fetch floor price for a collection slug; returns { floor, symbol }
async function fetchFloor(slug, apiKey) {
  try {
    const data = await osGet(`/collections/${slug}/stats`, apiKey);
    return {
      floor: data.total?.floor_price ?? null,
      symbol: data.total?.floor_price_symbol ?? "ETH",
      error: null,
    };
  } catch {
    return { floor: null, symbol: "ETH", error: "stats_unavailable" };
  }
}

function fmt(n, decimals = 4) {
  if (n == null) return "\u2014";
  return n.toFixed(decimals).replace(/\.?0+$/, "") || "0";
}

function fmtUsd(eth) {
  if (eth == null) return "";
  const usd = eth * ETH_USD;
  return usd >= 1000
    ? `$${(usd / 1000).toFixed(1)}K`
    : `$${usd.toFixed(0)}`;
}

function shellQuote(value) {
  const s = String(value);
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`;
}

function buildResumeCommand(args, nextCursor) {
  if (!nextCursor) return null;
  return [
    "node",
    "tools/wallet-holdings.mjs",
    args.address,
    "--chain",
    args.chain,
    "--max-pages",
    String(args.maxPages),
    "--cursor",
    nextCursor,
    ...(args.limit ? ["--limit", String(args.limit)] : []),
    "--json",
  ].map(shellQuote).join(" ");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const apiKey = loadKey();

  // 1. Fetch all NFTs
  const scan = await fetchAllNfts(args.address, args.chain, apiKey, args.maxPages, args.cursor);
  const { nfts } = scan;
  const resumeCommand = buildResumeCommand(args, scan.nextCursor);
  if (nfts.length === 0) {
    if (args.json) {
      process.stdout.write(JSON.stringify({
        address: args.address, chain: args.chain,
        total_nfts: 0,
        total_collections: 0,
        collections_returned: 0,
        truncated_by_limit: false,
        collections: [],
        estimated_total_eth: null,
        estimated_total_usd: null,
        nfts_without_floor: 0,
        floor_fetch_failures: 0,
        pagesScanned: scan.pagesScanned,
        nextCursor: scan.nextCursor,
        resumeCommand,
        stoppedByPageLimit: scan.stoppedByPageLimit,
        filters: { chain: args.chain, limit: args.limit, maxPages: args.maxPages, cursor: args.cursor },
      }) + "\n");
    } else {
      process.stdout.write(`wallet-holdings  \u2022  ${args.address}\nNo NFTs found on ${args.chain}.\n`);
      if (resumeCommand) {
        process.stdout.write(`resume: ${resumeCommand}\n`);
      }
    }
    return;
  }

  // 2. Group by collection
  const bySlug = new Map();
  for (const nft of nfts) {
    const slug = nft.collection || "unknown";
    if (!bySlug.has(slug)) bySlug.set(slug, []);
    bySlug.get(slug).push(nft);
  }

  // 3. Fetch floor for all collections in parallel (batch 10 to respect rate limit)
  const slugs = [...bySlug.keys()];
  const floors = new Map();
  const BATCH = 10;
  for (let i = 0; i < slugs.length; i += BATCH) {
    const batch = slugs.slice(i, i + BATCH);
    const results = await Promise.all(batch.map((s) => fetchFloor(s, apiKey)));
    for (let j = 0; j < batch.length; j++) floors.set(batch[j], results[j]);
  }

  // 4. Build collection rows, sorted by estimated value desc
  const rows = [];
  let totalEth = 0;
  let totalFloorless = 0;
  let floorFetchFailures = 0;

  for (const [slug, items] of bySlug) {
    const { floor, symbol, error = null } = floors.get(slug) || { floor: null, symbol: "ETH", error: "floor unavailable" };
    const count = items.length;
    const valueEth = floor != null && symbol === "ETH" ? floor * count : null;
    if (valueEth != null) totalEth += valueEth;
    else totalFloorless += count;
    if (error) floorFetchFailures += 1;

    rows.push({
      collection: slug,
      count,
      floor_eth: symbol === "ETH" ? floor : null,
      floor_raw: floor,
      floor_symbol: symbol,
      estimated_value_eth: valueEth,
      floor_error: error,
      tokens: items.map((n) => ({ id: n.identifier, name: n.name, url: n.opensea_url })),
    });
  }

  rows.sort((a, b) => {
    const av = a.estimated_value_eth ?? -1;
    const bv = b.estimated_value_eth ?? -1;
    return bv - av;
  });

  const displayRows = args.limit ? rows.slice(0, args.limit) : rows;

  // 5. Output
  if (args.json) {
    process.stdout.write(
      JSON.stringify({
        address: args.address,
        chain: args.chain,
        total_nfts: nfts.length,
        total_collections: rows.length,
        collections_returned: displayRows.length,
        truncated_by_limit: Boolean(args.limit && rows.length > args.limit),
        estimated_total_eth: Math.round(totalEth * 10000) / 10000,
        estimated_total_usd: Math.round(totalEth * ETH_USD),
        nfts_without_floor: totalFloorless,
        floor_fetch_failures: floorFetchFailures,
        pagesScanned: scan.pagesScanned,
        nextCursor: scan.nextCursor,
        resumeCommand,
        stoppedByPageLimit: scan.stoppedByPageLimit,
        filters: { chain: args.chain, limit: args.limit, maxPages: args.maxPages, cursor: args.cursor },
        collections: displayRows,
      }, null, 2) + "\n",
    );
    return;
  }

  const SHORT = args.address.slice(0, 6) + "\u2026" + args.address.slice(-4);
  const header = `wallet-holdings  \u2022  ${SHORT}  \u2022  ${args.chain}`;
  const bar = "\u2500".repeat(60);
  process.stdout.write(`${header}\n${bar}\n`);
  process.stdout.write(`total NFTs:    ${nfts.length}  across ${rows.length} collection${rows.length === 1 ? "" : "s"}\n`);
  process.stdout.write(`scan:          ${scan.pagesScanned} page${scan.pagesScanned === 1 ? "" : "s"}`);
  if (scan.stoppedByPageLimit) process.stdout.write(`  (stopped at --max-pages ${args.maxPages})`);
  process.stdout.write("\n");
  process.stdout.write(`est. value:    ${fmt(totalEth)} ETH  (${fmtUsd(totalEth)})`);
  if (totalFloorless > 0) process.stdout.write(`  +${totalFloorless} NFTs w/o floor`);
  if (floorFetchFailures > 0) process.stdout.write(`  (${floorFetchFailures} floor fetch failure${floorFetchFailures === 1 ? "" : "s"})`);
  process.stdout.write("\n" + bar + "\n");

  const colW = 28;
  process.stdout.write(
    `${"collection".padEnd(colW)}  ${"ct".padStart(4)}  ${"floor".padStart(10)}  ${"est. value".padStart(12)}\n` +
    `${"─".repeat(colW)}  ${"─".repeat(4)}  ${"─".repeat(10)}  ${"─".repeat(12)}\n`,
  );

  for (const r of displayRows) {
    const name = r.collection.length > colW
      ? r.collection.slice(0, colW - 1) + "\u2026"
      : r.collection.padEnd(colW);
    const count = String(r.count).padStart(4);
    const floor =
      r.floor_eth != null
        ? `${fmt(r.floor_eth, 4)} ETH`.padStart(10)
        : r.floor_raw != null
        ? `${fmt(r.floor_raw, 4)} ${r.floor_symbol}`.padStart(10)
        : "\u2014".padStart(10);
    const val =
      r.estimated_value_eth != null
        ? `${fmt(r.estimated_value_eth, 4)} ETH`.padStart(12)
        : "\u2014".padStart(12);
    process.stdout.write(`${name}  ${count}  ${floor}  ${val}\n`);
  }

  if (args.limit && rows.length > args.limit) {
    process.stdout.write(`  \u2026 ${rows.length - args.limit} more collections (use --limit to expand)\n`);
  }

  if (resumeCommand) {
    process.stdout.write(`resume: ${resumeCommand}\n`);
  }

  process.stdout.write(bar + "\n");
}

main().catch((err) => {
  process.stderr.write(`error: ${err.message}\n`);
  process.exit(1);
});
