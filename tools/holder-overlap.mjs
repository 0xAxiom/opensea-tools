#!/usr/bin/env node
// holder-overlap.mjs — holder overlap analysis between two NFT collections.
//
// "Do normies holders also hold pudgy penguins?" — fetches the full holder
// sets from Blockscout, computes overlap count, Jaccard index, and surfaces
// the top cross-holders sorted by combined holdings.
//
// usage:
//   node holder-overlap.mjs <slugA> <slugB> [--max-pages N] [--json]
//   node holder-overlap.mjs normies pudgypenguins
//   node holder-overlap.mjs milady azuki --max-pages 20 --json
//
// Flags:
//   --max-pages N    Blockscout pages to scan per collection (default: 10)
//   --json           machine-readable JSON output

import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const OS_BASE = "https://api.opensea.io/api/v2";

const BLOCKSCOUT = {
  ethereum: "https://eth.blockscout.com/api/v2",
  base: "https://base.blockscout.com/api/v2",
  polygon: "https://polygon.blockscout.com/api/v2",
};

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
    `usage: holder-overlap <slugA> <slugB> [--max-pages N] [--json]\n` +
      `       holder-overlap normies pudgypenguins\n` +
      `       holder-overlap milady azuki --max-pages 20\n`,
  );
  process.exit(msg ? 1 : 0);
}

function requireFlagValue(argv, index, flagName) {
  const value = argv[index + 1];
  if (value == null || value.startsWith("--")) usage(`${flagName} requires a value`);
  if (String(value).trim() === "") usage(`${flagName} requires a non-empty value`);
  return value;
}

function parsePositiveInt(raw, flagName) {
  const value = String(raw ?? "").trim();
  if (!/^[1-9]\d*$/.test(value) || (value.length > 1 && value.startsWith("0"))) {
    usage(`${flagName} must be a canonical positive integer`);
  }
  const n = Number(value);
  if (!Number.isSafeInteger(n)) usage(`${flagName} is too large`);
  return n;
}

function parseArgs(argv) {
  const slugs = [];
  let maxPages = 10;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") json = true;
    else if (a === "--max-pages") {
      maxPages = parsePositiveInt(requireFlagValue(argv, i, "--max-pages"), "--max-pages");
      i++;
    } else if (a === "-h" || a === "--help") usage();
    else if (a.startsWith("-")) usage(`unknown flag: ${a}`);
    else if (a.trim() === "") usage("collection slugs cannot be blank");
    else slugs.push(a);
  }
  return { slugs, maxPages, json };
}

async function osGet(path, apiKey) {
  const url = `${OS_BASE}${path}`;
  const res = await fetch(url, {
    headers: { "x-api-key": apiKey, accept: "application/json" },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`OpenSea ${res.status} on ${path}: ${body.slice(0, 160)}`);
  }
  return res.json();
}

async function resolveCollection(slug, apiKey) {
  const data = await osGet(`/collections/${encodeURIComponent(slug)}`, apiKey);
  const contracts = data.contracts || [];
  if (contracts.length === 0) throw new Error(`No contracts found for collection "${slug}"`);
  const c = contracts[0];
  const chain = (c.chain || "ethereum").toLowerCase();
  if (!Object.hasOwn(BLOCKSCOUT, chain)) {
    throw new Error(`Unsupported holder chain "${chain}" for collection "${slug}"`);
  }
  return { address: c.address, chain, name: data.name || slug, supply: data.total_supply ?? null };
}

async function fetchHolders(contractAddress, chain, maxPages) {
  const base = BLOCKSCOUT[chain];
  if (!base) throw new Error(`Unsupported holder chain "${chain}"`);
  const holders = new Map();
  let nextParams = null;
  let pagesScanned = 0;

  for (let page = 0; page < maxPages; page++) {
    const qs = nextParams || "";
    const url = `${base}/tokens/${contractAddress}/holders${qs ? "?" + qs : ""}`;
    let res;
    try {
      res = await fetch(url, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(25_000),
      });
    } catch (e) {
      if (e.name === "TimeoutError" || e.name === "AbortError") break;
      throw e;
    }
    if (!res.ok) {
      if (page === 0) throw new Error(`Blockscout ${res.status} for ${contractAddress} on ${chain}`);
      break;
    }
    const data = await res.json();
    const items = data.items || [];
    for (const item of items) {
      const addr = (item.address?.hash || "").toLowerCase();
      if (!addr || addr === "0x0000000000000000000000000000000000000000") continue;
      const rawQty = item.value == null ? "1" : String(item.value).trim();
      const qty = /^\d+$/.test(rawQty) ? Number(rawQty) : null;
      // Keep the holder in the set when a provider sends malformed quantity
      // data, but never let parseInt("2abc") silently become two tokens.
      holders.set(addr, (holders.get(addr) ?? 0) + (Number.isSafeInteger(qty) ? qty : 1));
    }
    pagesScanned++;
    if (!data.next_page_params) break;
    const np = data.next_page_params;
    nextParams = Object.entries(np).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");
  }

  return {
    holders,
    pagesScanned,
    nextPageParams: nextParams,
    stoppedByPageLimit: Boolean(nextParams),
  };
}

function fmt(n, dec = 2) {
  return n.toLocaleString("en-US", { minimumFractionDigits: dec, maximumFractionDigits: dec });
}

function bar(pct, width = 20) {
  const filled = Math.round((pct / 100) * width);
  return "█".repeat(filled) + "░".repeat(width - filled);
}

async function run() {
  const { slugs, maxPages, json } = parseArgs(process.argv.slice(2));
  if (slugs.length < 2) usage("two collection slugs required");
  if (slugs.length > 2) usage("only two collections supported at a time");

  const [slugA, slugB] = slugs;
  const apiKey = loadKey();

  if (!json) {
    process.stdout.write(`holder-overlap  •  resolving collections…\n`);
  }

  const [infoA, infoB] = await Promise.all([
    resolveCollection(slugA, apiKey),
    resolveCollection(slugB, apiKey),
  ]);

  if (!json) {
    process.stdout.write(`holder-overlap  •  fetching holders (max ${maxPages} pages each)…\n`);
  }

  const [aResult, bResult] = await Promise.all([
    fetchHolders(infoA.address, infoA.chain, maxPages),
    fetchHolders(infoB.address, infoB.chain, maxPages),
  ]);

  const mapA = aResult.holders;
  const mapB = bResult.holders;

  const overlapWallets = [];
  for (const [addr, countA] of mapA) {
    if (mapB.has(addr)) {
      overlapWallets.push({ address: addr, countA, countB: mapB.get(addr) });
    }
  }
  overlapWallets.sort((a, b) => (b.countA + b.countB) - (a.countA + a.countB));

  const holdersA = mapA.size;
  const holdersB = mapB.size;
  const overlapCount = overlapWallets.length;
  const minHolders = Math.min(holdersA, holdersB);
  const unionSize = holdersA + holdersB - overlapCount;

  const overlapPct = minHolders > 0 ? Math.round((overlapCount / minHolders) * 10000) / 100 : 0;
  const jaccardIndex = unionSize > 0 ? Math.round((overlapCount / unionSize) * 10000) / 10000 : 0;

  const capped = aResult.stoppedByPageLimit || bResult.stoppedByPageLimit;
  const note = capped
    ? `Holder sets may be incomplete — hit maxPages (${maxPages}) limit. Use --max-pages to increase.`
    : null;

  if (json) {
    const out = {
      filters: { maxPages },
      collectionA: {
        slug: slugA,
        name: infoA.name,
        chain: infoA.chain,
        holdersScanned: holdersA,
        holderPagesScanned: aResult.pagesScanned,
        stoppedByPageLimit: aResult.stoppedByPageLimit,
      },
      collectionB: {
        slug: slugB,
        name: infoB.name,
        chain: infoB.chain,
        holdersScanned: holdersB,
        holderPagesScanned: bResult.pagesScanned,
        stoppedByPageLimit: bResult.stoppedByPageLimit,
      },
      overlapCount,
      overlapPct,
      jaccardIndex,
      stoppedByPageLimit: capped,
      topOverlapWallets: overlapWallets.slice(0, 25).map(w => ({
        address: w.address,
        holdingsInA: w.countA,
        holdingsInB: w.countB,
      })),
      note,
    };
    process.stdout.write(JSON.stringify(out, null, 2) + "\n");
    return;
  }

  const SEP = "─".repeat(58);
  process.stdout.write(`\nholder-overlap  •  ${infoA.name} ↔ ${infoB.name}\n`);
  process.stdout.write(`${SEP}\n`);
  process.stdout.write(`${infoA.name.padEnd(26)}  ${holdersA.toLocaleString()} holders scanned\n`);
  process.stdout.write(`${infoB.name.padEnd(26)}  ${holdersB.toLocaleString()} holders scanned\n`);
  process.stdout.write(`${SEP}\n`);
  process.stdout.write(`overlap wallets:   ${overlapCount.toLocaleString()} of ${minHolders.toLocaleString()} smaller set\n`);
  process.stdout.write(`overlap %:         ${fmt(overlapPct)}%   ${bar(overlapPct)}\n`);
  process.stdout.write(`jaccard index:     ${jaccardIndex}  (1.0 = identical community)\n`);
  process.stdout.write(`${SEP}\n`);

  if (overlapWallets.length > 0) {
    process.stdout.write(`top cross-holders:\n`);
    process.stdout.write(
      `  ${"address".padEnd(44)}  ${infoA.name.slice(0, 8).padStart(8)}  ${infoB.name.slice(0, 8).padStart(8)}\n`,
    );
    for (const w of overlapWallets.slice(0, 10)) {
      process.stdout.write(
        `  ${w.address}  ${String(w.countA).padStart(8)}  ${String(w.countB).padStart(8)}\n`,
      );
    }
    if (overlapWallets.length > 10) {
      process.stdout.write(`  … ${overlapWallets.length - 10} more (--json for full list)\n`);
    }
    process.stdout.write(`${SEP}\n`);
  }

  if (note) {
    process.stdout.write(`⚠  ${note}\n`);
  }
}

run().catch(e => {
  process.stderr.write(`error: ${e.message}\n`);
  process.exit(1);
});
