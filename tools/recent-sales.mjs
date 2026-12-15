#!/usr/bin/env node
// recent-sales.mjs — recent sale events for any OpenSea collection.
//
// Shows live trade flow: who bought what, at what price, and when.
// Complements collection-stats (static snapshot) with real transaction data.
//
// usage:
//   node recent-sales.mjs <slug> [--chain ethereum|base|polygon] [--limit N] [--pages N] [--cursor TOKEN] [--min-price ETH] [--max-price ETH] [--since 24h] [--json]
//   node recent-sales.mjs normies
//   node recent-sales.mjs pudgypenguins --limit 50 --json
//   node recent-sales.mjs normies --min-price 0.3 --max-price 0.6 --since 24h --json

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { execSync } from "node:child_process";

const OS_BASE = "https://api.opensea.io/api/v2";
const SUPPORTED_CHAINS = new Set(["ethereum", "base", "polygon"]);

function loadKey() {
  // Try macOS keychain first (same pattern as other tools in this lane)
  try {
    return execSync(
      "security find-generic-password -a axiom -s openclaw.OPENSEA_API_KEY -w",
      { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] },
    ).trim();
  } catch {}
  // Fall back to direct env var or wallet.env file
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
    `usage: recent-sales <slug> [--chain ethereum|base|polygon] [--limit N] [--pages N] [--cursor TOKEN] [--min-price ETH] [--max-price ETH] [--since 24h] [--json]\n` +
      `       recent-sales normies\n` +
      `       recent-sales pudgypenguins --limit 50\n` +
      `       recent-sales normies --min-price 0.3 --max-price 0.6 --since 24h --json\n` +
      `       recent-sales normies --cursor <nextCursor> --json\n` +
      `       --since accepts relative windows with s/m/h/d suffixes, e.g. 30m, 6h, 2d\n` +
      `       --chain is normalized before any credential lookup or OpenSea request; allowed: ethereum, base, polygon\n`,
  );
  process.exit(msg ? 1 : 0);
}

function parseSinceWindow(raw) {
  const value = String(raw ?? "").trim().toLowerCase();
  const match = value.match(/^(\d+(?:\.\d+)?)([smhd])$/);
  if (!match) usage("--since must be a relative window like 30m, 6h, or 2d");
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) usage("--since must be greater than zero");
  const unitSeconds = { s: 1, m: 60, h: 3600, d: 86400 }[match[2]];
  const seconds = Math.floor(amount * unitSeconds);
  if (seconds < 1) usage("--since window must be at least one second");
  return {
    label: value,
    seconds,
    afterTs: Math.floor(Date.now() / 1000) - seconds,
  };
}

function requireFlagValue(argv, index, flagName) {
  const value = argv[index + 1];
  if (value == null || String(value).startsWith("--")) usage(`${flagName} requires a value`);
  if (String(value).trim() === "") usage(`${flagName} requires a non-empty value`);
  return value;
}

function parsePositiveInt(raw, flagName) {
  const value = String(raw ?? "").trim();
  if (!/^[1-9]\d*$/.test(value)) usage(`${flagName} must be a positive integer`);
  const n = Number(value);
  if (!Number.isSafeInteger(n)) usage(`${flagName} is too large`);
  return n;
}

function parsePrice(raw, flagName) {
  const value = String(raw ?? "").trim();
  if (!/^(?:\d+|\d*\.\d+)$/.test(value)) usage(`${flagName} must be a non-negative ETH amount`);
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) usage(`${flagName} must be a non-negative ETH amount`);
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

function shellQuote(value) {
  const s = String(value);
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`;
}

function buildResumeCommand(args, nextCursor) {
  if (!nextCursor) return null;
  const cmd = [
    "node",
    "tools/recent-sales.mjs",
    args.slug,
    "--chain",
    args.chain,
    "--limit",
    String(args.limit),
    "--pages",
    String(args.maxPages),
    "--cursor",
    nextCursor,
    ...(args.minPrice !== null ? ["--min-price", String(args.minPrice)] : []),
    ...(args.maxPrice !== null ? ["--max-price", String(args.maxPrice)] : []),
    ...(args.since?.label ? ["--since", args.since.label] : []),
    "--json",
  ];
  return cmd.map(shellQuote).join(" ");
}

function parseArgs(argv) {
  let slug = null;
  let chain = "ethereum";
  let limit = 20;
  let maxPages = 5;
  let cursor = null;
  let minPrice = null;
  let maxPrice = null;
  let since = null;
  let json = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") json = true;
    else if (a === "--chain") {
      chain = parseChain(requireFlagValue(argv, i++, "--chain"));
    }
    else if (a === "--limit") {
      limit = parsePositiveInt(requireFlagValue(argv, i++, "--limit"), "--limit");
    } else if (a === "--pages") {
      maxPages = parsePositiveInt(requireFlagValue(argv, i++, "--pages"), "--pages");
    } else if (a === "--cursor") {
      const rawCursor = argv[i + 1];
      if (rawCursor == null) usage("--cursor requires a value");
      const normalizedCursor = String(rawCursor).trim();
      if (normalizedCursor.startsWith("-")) usage("--cursor requires a value");
      cursor = normalizedCursor;
      i++;
      if (!cursor) usage("--cursor requires a non-empty token");
    } else if (a === "--min-price") {
      minPrice = parsePrice(requireFlagValue(argv, i++, "--min-price"), "--min-price");
    } else if (a === "--max-price") {
      maxPrice = parsePrice(requireFlagValue(argv, i++, "--max-price"), "--max-price");
    } else if (a === "--since") {
      since = parseSinceWindow(requireFlagValue(argv, i++, "--since"));
    } else if (a === "-h" || a === "--help") usage();
    else if (String(a).startsWith("-")) usage(`unknown flag: ${a}`);
    else if (!slug) {
      slug = String(a).trim();
      if (!slug) usage("collection slug required");
    } else usage(`unexpected argument: ${a}`);
  }

  if (!slug) usage("collection slug required");
  if (minPrice !== null && maxPrice !== null && minPrice > maxPrice) {
    usage("--min-price cannot be greater than --max-price");
  }
  return { slug, chain, limit, maxPages, cursor, minPrice, maxPrice, since, json };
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

function weiToEth(weiStr, decimals = 18) {
  const rawText = String(weiStr ?? "").trim();
  const decimalText = String(decimals ?? "").trim();
  if (!/^\d+$/.test(rawText) || !/^\d+$/.test(decimalText)) return null;
  const decimalPlaces = Number(decimalText);
  if (!Number.isSafeInteger(decimalPlaces) || decimalPlaces > 36) return null;
  let raw;
  try {
    raw = BigInt(rawText);
  } catch {
    return null;
  }
  const divisor = 10n ** BigInt(decimalPlaces);
  const whole = raw / divisor;
  const frac = raw % divisor;
  const fracStr = frac.toString().padStart(decimalPlaces, "0").slice(0, 4);
  return Number(`${whole}.${fracStr}`);
}

function timeAgo(ts) {
  const secs = Math.floor(Date.now() / 1000) - ts;
  if (secs < 60) return `${secs}s ago`;
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`;
  return `${Math.floor(secs / 86400)}d ago`;
}

function shortAddr(addr) {
  if (!addr) return "—";
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

function fmt(n, dec = 4) {
  return n.toLocaleString("en-US", { minimumFractionDigits: dec, maximumFractionDigits: dec });
}

function matchesSaleFilter(sale, { minPrice, maxPrice, afterTs }) {
  if (afterTs !== null && sale.timestamp < afterTs) return false;
  if (minPrice === null && maxPrice === null) return true;
  if (sale.price === null || (sale.currency !== "ETH" && sale.currency !== "WETH")) return false;
  if (minPrice !== null && sale.price < minPrice) return false;
  if (maxPrice !== null && sale.price > maxPrice) return false;
  return true;
}

function emptyFilterCounts() {
  return {
    raw: 0,
    matched: 0,
    filteredOutSince: 0,
    filteredOutUnpriced: 0,
    filteredOutBelowMin: 0,
    filteredOutAboveMax: 0,
  };
}

async function fetchSales(slug, chain, limit, maxPages, apiKey, startCursor = null, filters = { minPrice: null, maxPrice: null, afterTs: null }) {
  const sales = [];
  let cursor = startCursor;
  let pages = 0;
  let salesScanned = 0;
  let reachedSinceBoundary = false;
  const filterCounts = emptyFilterCounts();

  const perPage = 50; // OS API max per page is 50; filters may need deeper scans

  while (sales.length < limit && pages < maxPages) {
    const qs = new URLSearchParams({ event_type: "sale", limit: String(perPage), chain });
    if (cursor) qs.set("next", cursor);
    const data = await osGet(
      `/events/collection/${encodeURIComponent(slug)}?${qs}`,
      apiKey,
    );

    const events = data.asset_events || [];
    for (const ev of events) {
      if (sales.length >= limit) break;
      const pay = ev.payment || {};
      const decimals = pay.decimals ?? "18";
      const ethPrice =
        pay.symbol === "ETH" || pay.symbol === "WETH"
          ? weiToEth(pay.quantity || "0", decimals)
          : null;

      const sale = {
        tokenId: ev.nft?.identifier ?? "?",
        tokenName: ev.nft?.name ?? `#${ev.nft?.identifier}`,
        url: ev.nft?.opensea_url ?? null,
        tx: ev.transaction ?? null,
        timestamp: ev.event_timestamp,
        seller: ev.seller ?? null,
        buyer: ev.buyer ?? null,
        quantity: ev.quantity ?? 1,
        price: ethPrice,
        priceRaw: pay.quantity ?? "0",
        currency: pay.symbol ?? "?",
        chain: ev.chain ?? "ethereum",
      };
      salesScanned++;
      filterCounts.raw++;
      if (filters.afterTs !== null && sale.timestamp < filters.afterTs) {
        reachedSinceBoundary = true;
        filterCounts.filteredOutSince++;
        continue;
      }
      if (filters.minPrice !== null || filters.maxPrice !== null) {
        if (sale.price === null || (sale.currency !== "ETH" && sale.currency !== "WETH")) {
          filterCounts.filteredOutUnpriced++;
          continue;
        }
        if (filters.minPrice !== null && sale.price < filters.minPrice) {
          filterCounts.filteredOutBelowMin++;
          continue;
        }
        if (filters.maxPrice !== null && sale.price > filters.maxPrice) {
          filterCounts.filteredOutAboveMax++;
          continue;
        }
      }
      if (matchesSaleFilter(sale, filters)) {
        sales.push(sale);
        filterCounts.matched++;
      }
    }

    cursor = data.next ?? null;
    pages++;
    if (!cursor || reachedSinceBoundary) break;
  }

  return {
    sales,
    salesScanned,
    pagesScanned: pages,
    nextCursor: cursor,
    stoppedByPageLimit: Boolean(cursor && sales.length < limit && pages >= maxPages),
    stoppedBySince: reachedSinceBoundary,
    filterCounts,
  };
}

async function resolveCollectionName(slug, apiKey) {
  try {
    const data = await osGet(`/collections/${encodeURIComponent(slug)}`, apiKey);
    return data.name || slug;
  } catch {
    return slug;
  }
}

async function run() {
  const args = parseArgs(process.argv.slice(2));
  const { slug, chain, limit, maxPages, cursor, minPrice, maxPrice, since, json } = args;

  const apiKey = loadKey();

  if (!json) {
    process.stdout.write(`recent-sales  •  ${slug}  •  ${chain}  •  fetching…\n`);
  }

  const [name, page] = await Promise.all([
    resolveCollectionName(slug, apiKey),
    fetchSales(slug, chain, limit, maxPages, apiKey, cursor, { minPrice, maxPrice, afterTs: since?.afterTs ?? null }),
  ]);
  const { sales, salesScanned, pagesScanned, nextCursor, stoppedByPageLimit, stoppedBySince, filterCounts } = page;
  const resumeCommand = buildResumeCommand(args, nextCursor);

  if (sales.length === 0) {
    if (json) {
      process.stdout.write(JSON.stringify({
        collection: slug,
        name,
        chain,
        filters: { chain, limit, pages: maxPages, cursor, minPrice, maxPrice, since: since?.label ?? null, afterTs: since?.afterTs ?? null },
        salesFetched: 0,
        salesScanned,
        pagesScanned,
        nextCursor,
        resumeCommand,
        stoppedByPageLimit,
        stoppedBySince,
        filterCounts,
        sales: [],
      }, null, 2) + "\n");
    } else {
      process.stdout.write(`recent-sales  •  no recent sales found for ${slug}\n`);
    }
    return;
  }

  // Stats: ETH + WETH (same value, different routing)
  const ethSales = sales.filter(s => s.price !== null && (s.currency === "ETH" || s.currency === "WETH"));
  const prices = ethSales.map(s => s.price);
  const totalVol = prices.reduce((a, b) => a + b, 0);
  const avgPrice = prices.length ? totalVol / prices.length : 0;
  const high = prices.length ? Math.max(...prices) : 0;
  const low = prices.length ? Math.min(...prices) : 0;
  const sorted = [...prices].sort((a, b) => a - b);
  const median =
    sorted.length === 0
      ? 0
      : sorted.length % 2
        ? sorted[Math.floor(sorted.length / 2)]
        : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;

  if (json) {
    process.stdout.write(
      JSON.stringify(
        {
          collection: slug,
          name,
          chain,
          filters: { chain, limit, pages: maxPages, cursor, minPrice, maxPrice, since: since?.label ?? null, afterTs: since?.afterTs ?? null },
          salesFetched: sales.length,
          salesScanned,
          pagesScanned,
          nextCursor,
          resumeCommand,
          stoppedByPageLimit,
          stoppedBySince,
          filterCounts,
          ethStats:
            ethSales.length > 0
              ? { totalVol, avgPrice, medianPrice: median, high, low, count: ethSales.length }
              : null,
          sales: sales.map(s => ({
            tokenId: s.tokenId,
            tokenName: s.tokenName,
            price: s.price,
            currency: s.currency,
            seller: s.seller,
            buyer: s.buyer,
            timestamp: s.timestamp,
            tx: s.tx,
            url: s.url,
          })),
        },
        null,
        2,
      ) + "\n",
    );
    return;
  }

  const SEP = "─".repeat(74);
  process.stdout.write(`\nrecent-sales  •  ${name} (${slug})  •  ${chain}\n`);
  process.stdout.write(`${SEP}\n`);
  if (minPrice !== null || maxPrice !== null || since !== null) {
    const lowBound = minPrice === null ? "0" : fmt(minPrice, 4);
    const highBound = maxPrice === null ? "∞" : fmt(maxPrice, 4);
    const filterParts = [];
    if (minPrice !== null || maxPrice !== null) filterParts.push(`price ${lowBound}–${highBound} ETH`);
    if (since !== null) filterParts.push(`since ${since.label}`);
    process.stdout.write(`filters: ${filterParts.join("  •  ")}  •  scanned ${salesScanned} sales\n`);
    process.stdout.write(`${SEP}\n`);
  }

  if (minPrice !== null || maxPrice !== null || since !== null) {
    process.stdout.write(
      `filtered out: ${filterCounts.filteredOutSince} since-window  •  ` +
        `${filterCounts.filteredOutUnpriced} unpriced/non-ETH  •  ` +
        `${filterCounts.filteredOutBelowMin} below-min  •  ` +
        `${filterCounts.filteredOutAboveMax} above-max\n`,
    );
    process.stdout.write(`${SEP}\n`);
  }

  if (ethSales.length > 0) {
    process.stdout.write(
      `${ethSales.length} ETH sales  •  ` +
        `vol ${fmt(totalVol, 4)} ETH  •  ` +
        `avg ${fmt(avgPrice, 4)} ETH  •  ` +
        `median ${fmt(median, 4)} ETH  •  ` +
        `range ${fmt(low, 4)}–${fmt(high, 4)} ETH\n`,
    );
    process.stdout.write(`${SEP}\n`);
  }
  if (nextCursor) {
    process.stdout.write(`resume: ${resumeCommand}\n`);
    process.stdout.write(`${SEP}\n`);
  }

  const idW = 8;
  const prW = 10;
  const adW = 12;
  const tmW = 8;
  process.stdout.write(
    `${"token".padEnd(idW)}  ${"price".padStart(prW)}  ${"seller".padEnd(adW)}  ${"buyer".padEnd(adW)}  ${"when".padStart(tmW)}\n`,
  );
  process.stdout.write(`${SEP}\n`);

  for (const s of sales) {
    const priceStr =
      s.price !== null
        ? `${fmt(s.price, 4)} ETH` // ETH and WETH both display as ETH
        : `${s.currency}`;
    process.stdout.write(
      `${`#${s.tokenId}`.padEnd(idW)}  ${priceStr.padStart(prW)}  ${shortAddr(s.seller).padEnd(adW)}  ${shortAddr(s.buyer).padEnd(adW)}  ${timeAgo(s.timestamp).padStart(tmW)}\n`,
    );
  }

  process.stdout.write(`${SEP}\n`);
}

run().catch(e => {
  process.stderr.write(`error: ${e.message}\n`);
  process.exit(1);
});
