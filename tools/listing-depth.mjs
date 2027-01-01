#!/usr/bin/env node
// listing-depth.mjs — full listing order book in price bands for any OpenSea collection.
//
// "Is the floor thin or deep?" — fetches live listings and groups them into price
// bands (10% increments above floor by default). Shows a bar chart of listing
// density so you can see where the walls are and how much slippage a sweep will
// incur before the next price tier.
//
// usage:
//   node listing-depth.mjs <slug>
//   node listing-depth.mjs <slug> --bands 5 --chain base
//   node listing-depth.mjs <slug> --max-eth 1.5 --json
//   node listing-depth.mjs <slug> --cursor <nextCursor> --json
//   node listing-depth.mjs pudgypenguins --bands 8

import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const ETH_NATIVE = "0x0000000000000000000000000000000000000000";
const WETH_BY_CHAIN = {
  ethereum: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
  base: "0x4200000000000000000000000000000000000006",
  polygon: "0x7ceb23fd6bc0add59e62ac25578270cff1b9f619",
};
const SUPPORTED_CHAINS = new Set(Object.keys(WETH_BY_CHAIN));
const SEAPORT_ERC721 = 2;
const SEAPORT_NATIVE = 0;
const SEAPORT_ERC20 = 1;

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
    `usage: listing-depth <slug> [--bands N] [--pages N] [--cursor TOKEN] [--max-eth N] [--chain <name>] [--json]\n` +
      `       listing-depth normies\n` +
      `       listing-depth pudgypenguins --bands 8 --json\n` +
      `       listing-depth normies --max-eth 1.5 --json\n` +
      `       listing-depth normies --cursor <nextCursor> --json\n` +
      `       listing-depth some-base-nft --chain base\n` +
      `\nchains: ${Object.keys(WETH_BY_CHAIN).join(", ")} (default: ethereum)\n`,
  );
  process.exit(msg ? 1 : 0);
}

function requireFlagValue(argv, index, flagName) {
  const value = argv[index + 1];
  if (value == null || value.startsWith("--")) usage(`${flagName} requires a value`);
  if (String(value).trim() === "") usage(`${flagName} requires a non-empty value`);
  return value;
}

function parsePositiveInt(raw, flagName, max = null) {
  const value = String(raw ?? "").trim();
  if (!/^[1-9]\d*$/.test(value)) usage(`${flagName} must be a positive integer`);
  const n = Number(value);
  if (!Number.isSafeInteger(n)) usage(`${flagName} is too large`);
  if (max != null && n > max) usage(`${flagName} must be no greater than ${max}`);
  return n;
}

function parsePositiveEth(raw, flagName) {
  const value = String(raw ?? "").trim();
  if (!/^(?:\d+|\d*\.\d+)$/.test(value)) usage(`${flagName} must be a positive number`);
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) usage(`${flagName} must be a positive number`);
  return n;
}

function parseChain(raw) {
  const value = String(raw ?? "").trim().toLowerCase();
  if (!value) usage("--chain requires a non-empty value");
  if (!SUPPORTED_CHAINS.has(value)) {
    usage(`unsupported chain: ${raw} -- allowed: ${[...SUPPORTED_CHAINS].join(", ")}`);
  }
  return value;
}

function parseArgs(argv) {
  let slug = null;
  let bands = 10;
  let maxPages = 20;
  let cursor = null;
  let maxEth = null;
  let chain = "ethereum";
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") json = true;
    else if (a === "--bands") {
      bands = parsePositiveInt(requireFlagValue(argv, i++, "--bands"), "--bands", 50);
    } else if (a === "--pages") {
      maxPages = parsePositiveInt(requireFlagValue(argv, i++, "--pages"), "--pages", 100);
    } else if (a === "--cursor") {
      const rawCursor = argv[i + 1];
      if (rawCursor == null || String(rawCursor).trim().startsWith("-")) usage("--cursor requires a value");
      cursor = String(rawCursor).trim();
      i++;
      if (!cursor) usage("--cursor requires a non-empty token");
    } else if (a === "--max-eth") {
      maxEth = parsePositiveEth(requireFlagValue(argv, i++, "--max-eth"), "--max-eth");
    } else if (a === "--chain") {
      chain = parseChain(requireFlagValue(argv, i++, "--chain"));
    } else if (a === "-h" || a === "--help") usage();
    else if (a.startsWith("-")) usage(`unknown flag: ${a}`);
    else if (slug === null) slug = String(a).trim();
    else usage(`unexpected argument: ${a}`);
  }
  if (!slug) usage("need non-empty <slug>");
  return { slug, bands, maxPages, cursor, maxEth, chain, json };
}

function weiToEth(wei) {
  return Number(BigInt(wei)) / 1e18;
}

function medianPrice(prices) {
  if (prices.length === 0) return null;
  const middle = Math.floor(prices.length / 2);
  return prices.length % 2 === 1
    ? prices[middle]
    : (prices[middle - 1] + prices[middle]) / 2;
}

function priceListing(listing, weth) {
  const params = listing?.protocol_data?.parameters;
  if (!params) return null;
  const offer = params.offer?.[0];
  if (!offer || Number(offer.itemType) !== SEAPORT_ERC721) return null;
  const rawTokenId = String(offer.identifierOrCriteria ?? "").trim();
  if (!/^(0|[1-9]\d*)$/.test(rawTokenId)) return null;
  const tokenId = rawTokenId;
  const considerations = params.consideration || [];
  let totalWei = 0n;
  try {
    for (const c of considerations) {
      const itemType = Number(c.itemType);
      const token = (c.token || "").toLowerCase();
      if (itemType === SEAPORT_NATIVE && token === ETH_NATIVE) {
        totalWei += BigInt(String(c.startAmount ?? "").trim());
      } else if (itemType === SEAPORT_ERC20 && token === weth) {
        totalWei += BigInt(String(c.startAmount ?? "").trim());
      } else {
        return null; // mixed currency — skip
      }
    }
  } catch {
    // A malformed provider amount must not abort an otherwise usable depth scan.
    return null;
  }
  if (totalWei === 0n) return null;
  return { tokenId, totalWei };
}

async function fetchPage(slug, chain, apiKey, cursor) {
  const url = new URL(
    `https://api.opensea.io/api/v2/listings/collection/${encodeURIComponent(slug)}/best`,
  );
  url.searchParams.set("limit", "50");
  url.searchParams.set("chain", chain);
  if (cursor) url.searchParams.set("next", cursor);
  const res = await fetch(url, {
    headers: { "X-API-KEY": apiKey, accept: "application/json" },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`OpenSea ${res.status}: ${body.slice(0, 200)}`);
  }
  return res.json();
}

async function fetchDepth(slug, chain, apiKey, weth, maxPages, startCursor, maxEth) {
  const seen = new Map(); // tokenId -> lowestWei (dedupe per token)
  let cursor = startCursor || "";
  let pages = 0;
  let rawListingsScanned = 0;
  let pricedListingsScanned = 0;
  let duplicateListingsCollapsed = 0;
  let filteredOutUnpriced = 0;
  let filteredOutMalformed = 0;

  process.stderr.write(`listing-depth  •  ${slug}  •  fetching…\r`);

  while (pages < maxPages) {
    const page = await fetchPage(slug, chain, apiKey, cursor);
    pages++;
    for (const l of page.listings || []) {
      rawListingsScanned++;
      const priced = priceListing(l, weth);
      if (!priced) {
        filteredOutUnpriced++;
        const offer = l?.protocol_data?.parameters?.offer?.[0];
        if (offer && Number(offer.itemType) === SEAPORT_ERC721) {
          const tokenId = String(offer.identifierOrCriteria ?? "").trim();
          if (!/^(0|[1-9]\d*)$/.test(tokenId)) filteredOutMalformed++;
        }
        continue;
      }
      pricedListingsScanned++;
      const existing = seen.get(priced.tokenId);
      if (existing) duplicateListingsCollapsed++;
      if (!existing || priced.totalWei < existing) {
        seen.set(priced.tokenId, priced.totalWei);
      }
    }
    cursor = page.next || "";
    if (!cursor) break;
  }

  const rawPrices = [];
  for (const wei of seen.values()) {
    rawPrices.push(weiToEth(wei));
  }
  rawPrices.sort((a, b) => a - b);
  const prices = maxEth === null ? rawPrices : rawPrices.filter((p) => p <= maxEth);

  return {
    prices,
    pagesScanned: pages,
    uniqueTokens: prices.length,
    uniqueTokensBeforeMaxEth: rawPrices.length,
    listingsScanned: rawPrices.length,
    rawListingsScanned,
    pricedListingsScanned,
    duplicateListingsCollapsed,
    filteredOutUnpriced,
    filteredOutMalformed,
    maxEth,
    maxPages,
    filteredOutAboveMaxEth: rawPrices.length - prices.length,
    nextCursor: cursor || null,
    stoppedByPageLimit: Boolean(cursor && pages >= maxPages),
  };
}

function buildBands(prices, numBands, maxEth = null) {
  if (prices.length === 0) return [];
  const floor = prices[0];
  const step = 0.10; // 10% increment per band
  const bands = [];
  for (let i = 0; i < numBands; i++) {
    const lo = floor * (1 + i * step);
    const rawHi = floor * (1 + (i + 1) * step);
    if (maxEth !== null && lo > maxEth * 1.0001) break;
    const hi = maxEth === null ? rawHi : Math.min(rawHi, maxEth);
    const upperIncludesCeiling = maxEth !== null && rawHi >= maxEth;
    const items = prices.filter((p) => (
      p >= lo * 0.9999 && (upperIncludesCeiling ? p <= hi * 1.0001 : p < hi * 0.9999)
    ));
    bands.push({ lo, hi, count: items.length });
    if (upperIncludesCeiling) break;
  }
  // Overflow band: anything above top band ceiling. Suppressed under --max-eth because
  // those listings are deliberately outside the actionable buy ceiling.
  if (maxEth === null) {
    const cutoff = floor * (1 + numBands * step);
    const overflow = prices.filter((p) => p >= cutoff * 0.9999);
    if (overflow.length > 0) {
      bands.push({ lo: cutoff, hi: null, count: overflow.length });
    }
  }
  return bands;
}

function firstGapReceipt(prices, bands) {
  if (prices.length === 0 || bands.length === 0) {
    return { firstGapEth: null, firstGapPctAboveFloor: null };
  }
  const floor = prices[0];
  for (let i = 1; i < bands.length; i++) {
    if (bands[i].count === 0 && bands[i - 1].count > 0) {
      const firstGapEth = bands[i].lo;
      return {
        firstGapEth,
        firstGapPctAboveFloor: floor > 0 ? (firstGapEth / floor - 1) * 100 : null,
      };
    }
  }
  return { firstGapEth: null, firstGapPctAboveFloor: null };
}

function floorDepthReceipt(prices, bands) {
  if (prices.length === 0 || bands.length === 0) {
    return { floorBandCount: 0, floorBandPct: null };
  }
  const floorBandCount = bands[0]?.count ?? 0;
  return {
    floorBandCount,
    floorBandPct: (floorBandCount / prices.length) * 100,
  };
}

function shellQuote(value) {
  const s = String(value ?? "");
  if (/^[A-Za-z0-9_./:=@+-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, `'"'"'`)}'`;
}

function buildResumeCommand(args, nextCursor) {
  if (!nextCursor) return null;
  const parts = ["node", "tools/listing-depth.mjs", args.slug];
  if (args.chain !== "ethereum") parts.push("--chain", args.chain);
  if (args.bands !== 10) parts.push("--bands", String(args.bands));
  if (args.maxPages !== 20) parts.push("--pages", String(args.maxPages));
  if (args.maxEth !== null) parts.push("--max-eth", String(args.maxEth));
  parts.push("--cursor", nextCursor);
  if (args.json) parts.push("--json");
  return parts.map(shellQuote).join(" ");
}

function bar(count, max, width = 20) {
  if (max === 0 || count === 0) return "░".repeat(width);
  const filled = Math.round((count / max) * width);
  return "█".repeat(filled) + "░".repeat(width - filled);
}

function renderHuman(slug, chain, result, numBands, resumeCommand = null) {
  const {
    prices,
    pagesScanned,
    uniqueTokens,
    nextCursor,
    listingsScanned,
    pricedListingsScanned,
    duplicateListingsCollapsed,
    maxEth,
    filteredOutAboveMaxEth,
    filteredOutUnpriced,
    filteredOutMalformed,
    stoppedByPageLimit,
  } = result;
  if (prices.length === 0) {
    const base = maxEth === null
      ? `listing-depth  •  ${slug}  •  no active listings found`
      : `listing-depth  •  ${slug}  •  no active listings at or below ${maxEth} ETH (${listingsScanned} scanned)`;
    return resumeCommand ? `${base}\nresume: ${resumeCommand}` : base;
  }

  const floor = prices[0];
  const median = medianPrice(prices);
  const top = prices[prices.length - 1];
  const bands = buildBands(prices, numBands, maxEth);
  const maxCount = Math.max(...bands.map((b) => b.count));

  const { firstGapEth } = firstGapReceipt(prices, bands);
  const { floorBandCount, floorBandPct } = floorDepthReceipt(prices, bands);

  const f = (n) => n.toFixed(4);
  const lines = [
    `listing-depth  •  ${slug}  •  ${chain}`,
    `─────────────────────────────────────────────────────────────────`,
    `floor:    ${f(floor)} ETH   median: ${f(median)} ETH   ceiling: ${f(top)} ETH`,
    maxEth === null ? null : `filter:   <= ${f(maxEth)} ETH (${filteredOutAboveMaxEth} listings above ceiling excluded)`,
    `listings: ${uniqueTokens} unique tokens  (${pagesScanned} pages scanned)`,
    duplicateListingsCollapsed > 0
      ? `deduped:   ${duplicateListingsCollapsed} priced duplicate listings collapsed (${pricedListingsScanned} priced scanned)`
      : null,
    filteredOutUnpriced > 0
      ? `filtered: ${filteredOutUnpriced} unpriced/unsupported listings excluded`
      : null,
    filteredOutMalformed > 0
      ? `malformed: ${filteredOutMalformed} ERC-721 listings missing token IDs excluded`
      : null,
    stoppedByPageLimit ? `scan cap:  ${pagesScanned} pages reached (--pages ${result.maxPages}); resume to continue` : null,
    `floor band: ${floorBandCount} listings (${floorBandPct.toFixed(0)}% of shown book)`,
    nextCursor ? `next page: available in JSON as nextCursor (resume with --cursor)` : null,
    resumeCommand ? `resume: ${resumeCommand}` : null,
    firstGapEth
      ? `first gap: ≥${f(firstGapEth)} ETH  (+${((firstGapEth / floor - 1) * 100).toFixed(0)}% above floor)`
      : `no gaps in top ${numBands} price bands`,
    `─────────────────────────────────────────────────────────────────`,
    `price range (ETH)           count   pct   distribution         cum`,
    `─────────────────────────────────────────────────────────────────`,
  ].filter(Boolean);

  let cumulative = 0;
  for (const b of bands) {
    cumulative += b.count;
    const lo = f(b.lo);
    const hi = b.hi ? f(b.hi) : "     ∞";
    const range = `${lo}–${hi}`.padEnd(24);
    const ct = String(b.count).padStart(5);
    const pct = uniqueTokens > 0
      ? ((b.count / uniqueTokens) * 100).toFixed(0).padStart(3) + "%"
      : "  0%";
    const cumStr = String(cumulative).padStart(5);
    lines.push(`  ${range}  ${ct}  ${pct}  ${bar(b.count, maxCount)}  ${cumStr}`);
  }

  lines.push(`─────────────────────────────────────────────────────────────────`);
  return lines.join("\n");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const { slug, bands, maxPages, cursor, maxEth, chain, json } = args;
  const weth = WETH_BY_CHAIN[chain];
  const apiKey = loadKey();

  const result = await fetchDepth(slug, chain, apiKey, weth, maxPages, cursor, maxEth);
  const resumeCommand = buildResumeCommand(args, result.nextCursor);

  if (json) {
    const bandData = buildBands(result.prices, bands, maxEth);
    const gap = firstGapReceipt(result.prices, bandData);
    const floorDepth = floorDepthReceipt(result.prices, bandData);
    process.stdout.write(
      JSON.stringify(
        {
          slug,
          chain,
          filters: { bands, pages: maxPages, cursor, maxEth, chain },
          floor: result.prices[0] ?? null,
          median: medianPrice(result.prices),
          ceiling: result.prices[result.prices.length - 1] ?? null,
          uniqueTokens: result.uniqueTokens,
          uniqueTokensBeforeMaxEth: result.uniqueTokensBeforeMaxEth,
          listingsScanned: result.listingsScanned,
          rawListingsScanned: result.rawListingsScanned,
          pricedListingsScanned: result.pricedListingsScanned,
          duplicateListingsCollapsed: result.duplicateListingsCollapsed,
          filteredOutUnpriced: result.filteredOutUnpriced,
          filteredOutMalformed: result.filteredOutMalformed,
          filteredOutAboveMaxEth: result.filteredOutAboveMaxEth,
          filterCounts: {
            rawListingsScanned: result.rawListingsScanned,
            pricedListingsScanned: result.pricedListingsScanned,
            uniqueTokensBeforeMaxEth: result.uniqueTokensBeforeMaxEth,
            duplicateListingsCollapsed: result.duplicateListingsCollapsed,
            filteredOutUnpriced: result.filteredOutUnpriced,
            filteredOutMalformed: result.filteredOutMalformed,
            filteredOutAboveMaxEth: result.filteredOutAboveMaxEth,
          },
          floorBandCount: floorDepth.floorBandCount,
          floorBandPct: floorDepth.floorBandPct === null
            ? null
            : parseFloat(floorDepth.floorBandPct.toFixed(2)),
          firstGapEth: gap.firstGapEth === null ? null : parseFloat(gap.firstGapEth.toFixed(6)),
          firstGapPctAboveFloor: gap.firstGapPctAboveFloor === null
            ? null
            : parseFloat(gap.firstGapPctAboveFloor.toFixed(2)),
          pagesScanned: result.pagesScanned,
          nextCursor: result.nextCursor,
          resumeCommand,
          stoppedByPageLimit: result.stoppedByPageLimit,
          bands: bandData.map((b) => ({
            loEth: parseFloat(b.lo.toFixed(6)),
            hiEth: b.hi ? parseFloat(b.hi.toFixed(6)) : null,
            count: b.count,
          })),
        },
        null,
        2,
      ) + "\n",
    );
  } else {
    process.stdout.write(renderHuman(slug, chain, result, bands, resumeCommand) + "\n");
  }
}

main().catch((err) => {
  process.stderr.write(`\nlisting-depth failed: ${err.message}\n`);
  process.exit(1);
});
