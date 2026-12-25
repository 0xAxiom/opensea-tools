#!/usr/bin/env node
// best-bids.mjs — top collection offers (bids) for any OpenSea collection.
//
// The sell-side complement to sweep-quote. Shows what bidders will actually
// pay right now, bid depth across price bands, and the spread vs floor listing.
// Answers "what can I sell into?" before deciding to list or accept.
//
// usage:
//   node best-bids.mjs <slug> [--limit N] [--min-bid ETH] [--max-bid ETH] [--cursor TOKEN] [--json]
//   node best-bids.mjs normies
//   node best-bids.mjs pudgypenguins --limit 50 --json
//   node best-bids.mjs normies --limit 50 --cursor "$NEXT_CURSOR" --json

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { execSync } from "node:child_process";

const OS_BASE = "https://api.opensea.io/api/v2";

function loadKey() {
  try {
    return execSync(
      "security find-generic-password -a axiom -s openclaw.OPENSEA_API_KEY -w",
      { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] },
    ).trim();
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
    `usage: best-bids <slug> [--limit N] [--min-bid ETH] [--max-bid ETH] [--cursor TOKEN] [--json]\n` +
      `       best-bids normies\n` +
      `       best-bids pudgypenguins --limit 50\n` +
      `       best-bids normies --min-bid 0.3 --max-bid 0.8 --json\n` +
      `       best-bids normies --limit 50 --cursor "$NEXT_CURSOR" --json\n`,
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

function parseEthAmount(raw, flagName) {
  const value = String(raw ?? "").trim();
  if (!/^(?:\d+|\d*\.\d+)$/.test(value)) usage(`${flagName} must be a non-negative number`);
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) usage(`${flagName} must be a non-negative number`);
  return n;
}

function parseArgs(argv) {
  let slug = null;
  let limit = 20;
  let cursor = null;
  let json = false;
  let minBid = null;
  let maxBid = null;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") json = true;
    else if (a === "--limit") {
      limit = parsePositiveInt(requireFlagValue(argv, i++, "--limit"), "--limit", 100);
    } else if (a === "--min-bid") {
      minBid = parseEthAmount(requireFlagValue(argv, i++, "--min-bid"), "--min-bid");
    } else if (a === "--max-bid") {
      maxBid = parseEthAmount(requireFlagValue(argv, i++, "--max-bid"), "--max-bid");
    } else if (a === "--cursor") {
      const rawCursor = argv[i + 1];
      if (rawCursor == null || String(rawCursor).startsWith("--")) usage("--cursor requires a value");
      cursor = String(rawCursor).trim();
      i++;
      if (!cursor) usage("--cursor requires a non-empty token");
    } else if (a === "-h" || a === "--help") usage();
    else if (a.startsWith("-")) usage(`unknown flag: ${a}`);
    else if (!slug) {
      slug = String(a).trim();
      if (!slug) usage("collection slug required");
    }
    else usage(`unexpected argument: ${a}`);
  }

  if (!slug) usage("collection slug required");
  if (minBid != null && maxBid != null && minBid > maxBid) {
    usage("--min-bid cannot be greater than --max-bid");
  }
  return { slug, limit, cursor, json, minBid, maxBid };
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

function collectionOffersPath(slug, limit, cursor) {
  const params = new URLSearchParams({ limit: String(Math.min(limit, 100)) });
  if (cursor) params.set("next", cursor);
  return `/offers/collection/${encodeURIComponent(slug)}?${params.toString()}`;
}

function weiToEth(wei) {
  return Number(BigInt(wei)) / 1e18;
}

function fmtEth(eth) {
  return eth.toFixed(4) + " ETH";
}

function fmtAddr(addr) {
  return addr.slice(0, 6) + "…" + addr.slice(-4);
}

function fmtExpiry(unixSec) {
  const diffMs = Number(unixSec) * 1000 - Date.now();
  if (diffMs < 0) return "expired";
  const h = Math.floor(diffMs / 3600000);
  if (h < 24) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

function bar(frac, width = 14) {
  const filled = Math.round(frac * width);
  return "█".repeat(filled) + "░".repeat(width - filled);
}

function depthBuckets(prices, buckets = 5) {
  if (prices.length === 0) return [];
  const min = Math.min(...prices);
  const max = Math.max(...prices);
  if (min === max) return [{ lo: min, hi: max, count: prices.length }];
  const step = (max - min) / buckets;
  const bands = Array.from({ length: buckets }, (_, i) => ({
    lo: min + i * step,
    hi: min + (i + 1) * step,
    count: 0,
  }));
  for (const p of prices) {
    const idx = Math.min(Math.floor((p - min) / step), buckets - 1);
    bands[idx].count++;
  }
  return bands.filter((b) => b.count > 0);
}

function shellQuote(value) {
  const s = String(value);
  return /^[A-Za-z0-9_./:=@+-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`;
}

function buildResumeCommand(slug, { limit, cursor, json, minBid, maxBid }, nextCursor) {
  if (!nextCursor) return null;
  const parts = [
    "node",
    "tools/best-bids.mjs",
    shellQuote(slug),
    "--limit",
    String(limit),
  ];
  if (minBid != null) parts.push("--min-bid", String(minBid));
  if (maxBid != null) parts.push("--max-bid", String(maxBid));
  parts.push("--cursor", shellQuote(nextCursor));
  if (json) parts.push("--json");
  return parts.join(" ");
}

async function run() {
  const { slug, limit, cursor, json, minBid, maxBid } = parseArgs(process.argv.slice(2));
  const apiKey = loadKey();

  if (!json) process.stderr.write(`best-bids  •  ${slug}  •  fetching…\n`);

  const [offersData, listingsData] = await Promise.all([
    osGet(collectionOffersPath(slug, limit, cursor), apiKey),
    osGet(`/listings/collection/${slug}/best?limit=1`, apiKey),
  ]);

  const offers = offersData.offers ?? [];
  const nextCursor = offersData.next ?? null;
  const flags = { limit, cursor, json, minBid, maxBid };
  const resumeCommand = buildResumeCommand(slug, flags, nextCursor);

  // Keep the empty-offer receipt schema aligned with the populated path so
  // agents can branch on "no bids" without special-casing missing fields.
  let floorEth = null;
  const bestListing = listingsData.listings?.[0];
  if (bestListing?.price?.current?.value) {
    floorEth = weiToEth(bestListing.price.current.value);
  }

  if (offers.length === 0) {
    if (json) {
      process.stdout.write(
        JSON.stringify({
          collection: slug,
          floor_eth: floorEth,
          best_bid_eth: 0,
          floor_bid_gap_eth: floorEth,
          floor_bid_gap_pct: floorEth ? 100 : null,
          spread_pct: floorEth ? 100 : null,
          bid_count: 0,
          offers_seen: 0,
          offers_priced_eth: 0,
          filtered_out_expired: 0,
          filtered_out_below_min_bid: 0,
          filtered_out_above_max_bid: 0,
          median_bid_eth: 0,
          bid_depth_bands: [],
          nextCursor,
          resumeCommand,
          filters: { limit, minBid, maxBid, cursor },
          bids: [],
        }) + "\n",
      );
    } else {
      process.stderr.write(`best-bids  •  no active collection offers found\n`);
    }
    return;
  }

  // Parse bids: filter to ERC20 (WETH) or native ETH offers, extract amount
  const parsedOffers = offers
    .map((o) => {
      const params = o.protocol_data?.parameters;
      if (!params) return null;
      const offerItem = params.offer?.[0];
      if (!offerItem) return null;
      // itemType 1 = ERC20 (WETH), itemType 0 = native ETH
      if (offerItem.itemType !== 1 && offerItem.itemType !== 0) return null;
      const eth = weiToEth(offerItem.startAmount);
      if (eth <= 0) return null;
      return {
        offerer: params.offerer,
        eth,
        expiry: params.endTime,
        order_hash: o.order_hash,
        chain: o.chain ?? "ethereum",
      };
    })
    .filter(Boolean);

  // Expired offers are not actionable liquidity. Exclude them before price-band
  // filters so bid counts and spread receipts describe what can be accepted now.
  const nowSec = Math.floor(Date.now() / 1000);
  const filteredOutExpired = parsedOffers.filter((b) => {
    const expiry = Number(b.expiry);
    return Number.isFinite(expiry) && expiry > 0 && expiry <= nowSec;
  }).length;
  const activeOffers = parsedOffers.filter((b) => {
    const expiry = Number(b.expiry);
    return !(Number.isFinite(expiry) && expiry > 0 && expiry <= nowSec);
  });
  const filteredOutBelowMinBid = minBid == null ? 0 : activeOffers.filter((b) => b.eth < minBid).length;
  const filteredOutAboveMaxBid = maxBid == null ? 0 : activeOffers.filter((b) => b.eth > maxBid).length;
  const bids = activeOffers
    .filter((b) => {
      if (minBid != null && b.eth < minBid) return false;
      if (maxBid != null && b.eth > maxBid) return false;
      return true;
    })
    .sort((a, b) => b.eth - a.eth);

  // Floor listing price (resolved above for both empty and populated receipts).

  const bestBid = bids[0]?.eth ?? 0;
  const floorBidGapEth = floorEth !== null ? floorEth - bestBid : null;
  const floorBidGapPct = floorEth ? (floorBidGapEth / floorEth) * 100 : null;
  const spreadPct = floorBidGapPct;
  const prices = bids.map((b) => b.eth);
  const sorted = prices.slice().sort((a, b) => a - b);
  const median = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
  const bands = depthBuckets(prices);
  const maxBandCount = bands.length ? Math.max(...bands.map((b) => b.count)) : 1;

  if (json) {
    process.stdout.write(
      JSON.stringify(
        {
          collection: slug,
          floor_eth: floorEth,
          best_bid_eth: bestBid,
          floor_bid_gap_eth: floorBidGapEth !== null ? parseFloat(floorBidGapEth.toFixed(4)) : null,
          floor_bid_gap_pct: floorBidGapPct !== null ? parseFloat(floorBidGapPct.toFixed(2)) : null,
          spread_pct: spreadPct !== null ? parseFloat(spreadPct.toFixed(2)) : null,
          bid_count: bids.length,
          offers_seen: offers.length,
          offers_priced_eth: parsedOffers.length,
          filtered_out_expired: filteredOutExpired,
          filtered_out_below_min_bid: filteredOutBelowMinBid,
          filtered_out_above_max_bid: filteredOutAboveMaxBid,
          median_bid_eth: parseFloat(median.toFixed(4)),
          bid_depth_bands: bands.map((band) => ({
            lo_eth: parseFloat(band.lo.toFixed(4)),
            hi_eth: parseFloat(band.hi.toFixed(4)),
            count: band.count,
          })),
          nextCursor,
          resumeCommand,
          filters: { limit, minBid, maxBid, cursor },
          bids: bids.slice(0, limit),
        },
        null,
        2,
      ) + "\n",
    );
    return;
  }

  const W = 56;
  const line = "─".repeat(W);
  process.stdout.write(`\nbest-bids  •  ${slug}\n`);
  process.stdout.write(line + "\n");

  if (floorEth !== null) {
    process.stdout.write(
      `floor ask:   ${fmtEth(floorEth).padEnd(14)}  best bid: ${fmtEth(bestBid)}\n`,
    );
    if (spreadPct !== null) {
      const sign = spreadPct >= 0 ? "+" : "";
      process.stdout.write(
        `bid/ask spread:  ${sign}${spreadPct.toFixed(1)}%  ` +
          `(best bid is ${Math.abs(spreadPct).toFixed(1)}% ${spreadPct >= 0 ? "below" : "above"} floor)\n`,
      );
      const gapSign = floorBidGapEth >= 0 ? "shortfall" : "surplus";
      process.stdout.write(`floor bid gap: ${fmtEth(Math.abs(floorBidGapEth))} ${gapSign}\n`);
    }
  } else {
    process.stdout.write(`best bid:  ${fmtEth(bestBid)}\n`);
  }
  process.stdout.write(`bids shown:  ${bids.length}   median: ${fmtEth(median)}\n`);
  if (filteredOutExpired > 0 || minBid != null || maxBid != null) {
    if (minBid != null || maxBid != null) {
      const lo = minBid != null ? `${minBid.toFixed(4)} ETH` : "0 ETH";
      const hi = maxBid != null ? `${maxBid.toFixed(4)} ETH` : "∞";
      process.stdout.write(`bid filter:  ${lo} – ${hi}\n`);
    }
    process.stdout.write(`filtered out: ${filteredOutExpired} expired, ${filteredOutBelowMinBid} below min, ${filteredOutAboveMaxBid} above max\n`);
  }

  if (bands.length > 1) {
    process.stdout.write(line + "\n");
    process.stdout.write("bid depth\n");
    for (const band of bands.slice().reverse()) {
      const label = `${band.lo.toFixed(3)}–${band.hi.toFixed(3)}`;
      const b = bar(band.count / maxBandCount);
      process.stdout.write(`  ${label.padEnd(16)}  ${b}  ${band.count}\n`);
    }
  }

  process.stdout.write(line + "\n");
  const showN = Math.min(bids.length, 10);
  process.stdout.write(`${"price".padEnd(14)}  ${"offerer".padEnd(14)}  expires\n`);
  process.stdout.write(line + "\n");
  for (const bid of bids.slice(0, showN)) {
    process.stdout.write(
      `${fmtEth(bid.eth).padEnd(14)}  ${fmtAddr(bid.offerer).padEnd(14)}  ${fmtExpiry(bid.expiry)}\n`,
    );
  }
  if (bids.length > 10) {
    process.stdout.write(`  … ${bids.length - 10} more (--limit to expand)\n`);
  }
  if (nextCursor) {
    process.stdout.write(line + "\n");
    process.stdout.write(`resume: ${resumeCommand}\n`);
  }
  process.stdout.write(line + "\n");
}

run().catch((err) => {
  process.stderr.write(`error: ${err.message}\n`);
  process.exit(1);
});
