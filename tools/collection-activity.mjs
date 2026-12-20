#!/usr/bin/env node
// collection-activity.mjs -- full event timeline for any OpenSea collection.
//
// Shows all activity types in one unified view: sales, orders (listings +
// offers), and transfers. Complements recent-sales (sales only) and
// token-events (per-token) with a collection-level mixed feed.
//
// OpenSea event_type values: "sale" | "order" | "transfer"
// Order sub-types (order_type): "listing" | "item_offer" | "collection_offer" | "trait_offer"
//
// usage:
//   node collection-activity.mjs <slug> [options]
//   node collection-activity.mjs normies
//   node collection-activity.mjs pudgypenguins --type sale --since 6h --limit 50
//   node collection-activity.mjs normies --wallet 0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045 --json
//   node collection-activity.mjs normies --json
//
// Flags:
//   --limit N            max events to fetch (default 40, max 200)
//   --pages N            max API pages to scan after client-side filters (default 5, max 20)
//   --type <types>       comma-separated: sale|order|transfer (default: all)
//                        or order sub-types: listing|item_offer|collection_offer|trait_offer
//   --chain <name>       chain (default: ethereum)
//   --min-eth N          only show priced events at or above N ETH
//   --max-eth N          only show priced events at or below N ETH
//   --since <window>     only show events newer than a relative window (e.g. 30m, 6h, 2d)
//   --wallet <address>   only show events where this wallet is buyer/seller/maker/from/to
//   --sort newest|oldest sort filtered events by timestamp (default: newest)
//   --cursor <token>     resume from a prior JSON nextCursor/page cap
//   --json               machine-readable output

import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const OS_BASE = "https://api.opensea.io/api/v2";
const SUPPORTED_CHAINS = new Set(["ethereum", "base", "polygon"]);

// Top-level API event_type values
const API_TYPES = ["sale", "order", "transfer"];
// order_type sub-values (used for --type filter and display)
const ORDER_SUB_TYPES = ["listing", "item_offer", "collection_offer", "trait_offer"];

// -- auth ---------------------------------------------------------------------

function loadKey() {
  try {
    const k = execSync(
      "security find-generic-password -a axiom -s openclaw.OPENSEA_API_KEY -w",
      { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] },
    ).trim();
    if (k) return k;
  } catch {}
  if (process.env.OPENSEA_API_KEY?.trim()) return process.env.OPENSEA_API_KEY.trim();
  const envPath = join(homedir(), ".axiom/wallet.env");
  try {
    const raw = readFileSync(envPath, "utf8");
    const m = raw.match(/^OPENSEA_API_KEY=(.+)$/m);
    if (m) return m[1].replace(/^["']|["']$/g, "").trim();
  } catch {}
  throw new Error("OPENSEA_API_KEY not found -- set in keychain or ~/.axiom/wallet.env");
}

// -- args ---------------------------------------------------------------------

function usage(msg) {
  if (msg) process.stderr.write(`error: ${msg}\n\n`);
  process.stderr.write(
    "usage: collection-activity <slug> [--limit 40] [--pages 5] [--type sale,order] [--chain ethereum] [--min-eth N] [--max-eth N] [--since 6h] [--wallet 0x...] [--sort newest|oldest] [--cursor TOKEN] [--json]\n" +
      "       collection-activity normies\n" +
      "       collection-activity pudgypenguins --type sale --since 24h --min-eth 1 --limit 100 --json\n" +
      "       collection-activity normies --wallet 0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045 --json\n" +
      "       collection-activity normies --type listing,item_offer\n\n" +
      "  --type accepts top-level types (sale, order, transfer)\n" +
      "         or order sub-types (listing, item_offer, collection_offer, trait_offer)\n" +
      "  --pages caps API pagination after filters; raise it for sparse filters\n" +
      "  --cursor resumes from JSON nextCursor when a filtered scan hits its page cap\n" +
      "  --wallet filters to events involving the address as buyer, seller, maker, from, or to\n" +
      "  --chain supports ethereum, base, or polygon and is normalized before any OpenSea request\n" +
      "  --sort newest|oldest controls the filtered event order (default: newest)\n" +
      "  --min-eth / --max-eth filter priced events; unpriced transfers/orders are excluded when set\n" +
      "  ETH filters must be full-string non-negative decimals and min cannot exceed max\n" +
      "  --since accepts relative windows with s/m/h/d suffixes, e.g. 30m, 6h, 2d\n",
  );
  process.exit(msg ? 1 : 0);
}

function parseEthAmount(raw, flagName) {
  const value = String(raw ?? "").trim();
  if (!/^(?:\d+|\d*\.\d+)$/.test(value)) usage(`${flagName} must be a non-negative ETH amount`);
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) usage(`${flagName} must be a non-negative ETH amount`);
  return n;
}

function requireFlagValue(argv, index, flagName) {
  const value = argv[index + 1];
  const normalized = String(value ?? "").trim();
  if (value == null || normalized.startsWith("--")) usage(`${flagName} requires a value`);
  if (!normalized) usage(`${flagName} requires a non-empty value`);
  return value;
}

function parsePositiveInt(raw, flagName, max) {
  const value = String(raw ?? "").trim();
  if (!/^[1-9]\d*$/.test(value)) usage(`${flagName} must be a positive integer`);
  const n = Number(value);
  if (!Number.isSafeInteger(n)) usage(`${flagName} is too large`);
  if (n > max) usage(`${flagName} must be no greater than ${max}`);
  return n;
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

function parseWallet(raw) {
  const value = String(raw ?? "").trim().toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(value)) usage("--wallet must be a 20-byte EVM address");
  return value;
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
  const args = {
    slug: null,
    limit: 40,
    pages: 5,
    types: null,
    chain: "ethereum",
    json: false,
    minEth: null,
    maxEth: null,
    since: null,
    wallet: null,
    sort: "newest",
    cursor: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") args.json = true;
    else if (a === "-h" || a === "--help") usage();
    else if (a === "--chain") args.chain = parseChain(requireFlagValue(argv, i++, "--chain"));
    else if (a === "--cursor") {
      args.cursor = requireFlagValue(argv, i++, "--cursor").trim();
      if (!args.cursor) usage("--cursor requires a non-empty value");
    }
    else if (a === "--min-eth") args.minEth = parseEthAmount(requireFlagValue(argv, i++, "--min-eth"), "--min-eth");
    else if (a === "--max-eth") args.maxEth = parseEthAmount(requireFlagValue(argv, i++, "--max-eth"), "--max-eth");
    else if (a === "--since") args.since = parseSinceWindow(requireFlagValue(argv, i++, "--since"));
    else if (a === "--wallet") args.wallet = parseWallet(requireFlagValue(argv, i++, "--wallet"));
    else if (a === "--sort") {
      args.sort = requireFlagValue(argv, i++, "--sort").toLowerCase();
      if (!["newest", "oldest"].includes(args.sort)) usage("--sort must be newest or oldest");
    }
    else if (a === "--limit") {
      args.limit = parsePositiveInt(requireFlagValue(argv, i++, "--limit"), "--limit", 200);
    } else if (a === "--pages") {
      args.pages = parsePositiveInt(requireFlagValue(argv, i++, "--pages"), "--pages", 20);
    } else if (a === "--type") {
      const raw = requireFlagValue(argv, i++, "--type")
        .split(",")
        .map((t) => t.trim().toLowerCase());
      // Validate: each token must be an api type or an order sub-type
      const valid = [...API_TYPES, ...ORDER_SUB_TYPES];
      const bad = raw.filter((t) => !valid.includes(t));
      if (bad.length > 0) usage(`unknown type(s): ${bad.join(", ")} -- allowed: ${valid.join(", ")}`);
      args.types = raw;
    } else if (a.startsWith("-")) {
      usage(`unknown flag: ${a}`);
    } else if (!args.slug) {
      args.slug = String(a).trim();
      if (!args.slug) usage("slug required");
    } else {
      usage(`unexpected argument: ${a}`);
    }
  }
  if (!args.slug) usage("slug required");
  if (args.minEth != null && args.maxEth != null && args.minEth > args.maxEth) {
    usage("--min-eth cannot be greater than --max-eth");
  }
  return args;
}

// Determine which OS API event_type param to pass (only one allowed per request)
function apiEventTypeFilter(types) {
  if (!types) return null;
  // If filter contains any order sub-types, we need event_type=order
  const hasOrderSub = types.some((t) => ORDER_SUB_TYPES.includes(t));
  const hasApiType = types.some((t) => API_TYPES.includes(t));
  if (!hasApiType && hasOrderSub) return "order";
  // If only one api-level type requested, pass it
  const apiOnly = types.filter((t) => API_TYPES.includes(t));
  if (apiOnly.length === 1) return apiOnly[0];
  return null; // mixed or multiple -> fetch all, filter client-side
}

// -- API ----------------------------------------------------------------------

function weiToEth(wei, decimals = 18) {
  const quantity = String(wei ?? "").trim();
  const decimalText = String(decimals ?? "18").trim();
  if (!/^\d+$/.test(quantity) || quantity === "0") return null;
  if (!/^\d+$/.test(decimalText)) return null;
  const decimalPlaces = Number(decimalText);
  if (!Number.isSafeInteger(decimalPlaces) || decimalPlaces > 36) return null;
  const value = Number(BigInt(quantity)) / 10 ** decimalPlaces;
  return Number.isFinite(value) ? value : null;
}

async function osGet(path, apiKey) {
  const r = await fetch(`${OS_BASE}${path}`, {
    headers: { "X-API-Key": apiKey, Accept: "application/json" },
  });
  if (!r.ok) throw new Error(`OpenSea API ${r.status}: ${r.statusText} (${OS_BASE}${path})`);
  return r.json();
}

async function fetchCollectionName(slug, apiKey) {
  try {
    const d = await osGet(`/collections/${encodeURIComponent(slug)}`, apiKey);
    return d.name ?? slug;
  } catch {
    return slug;
  }
}

// Normalise one raw OS event into a clean object
function parseEvent(ev) {
  const type = ev.event_type ?? "unknown";
  const orderType = ev.order_type ?? null;
  // Effective display type
  const displayType = type === "order" && orderType ? orderType : type;

  const ts = ev.event_timestamp ?? 0;
  const tokenId = ev.nft?.identifier ?? null;
  const tokenName = ev.nft?.name ?? (tokenId ? `#${tokenId}` : null);
  const osUrl = ev.nft?.opensea_url ?? null;
  const chain = ev.chain ?? "ethereum";

  let price = null;
  if (ev.payment) {
    const { symbol, quantity, decimals } = ev.payment;
    if (symbol === "ETH" || symbol === "WETH") {
      // Keep malformed provider decimals fail-closed. parseInt("18abc")
      // would silently turn an invalid payment into an apparently valid price.
      price = weiToEth(quantity, decimals ?? "18");
    }
  }

  let from = null;
  let to = null;

  switch (type) {
    case "sale":
      from = ev.seller ?? null;
      to = ev.buyer ?? null;
      break;
    case "order":
      from = ev.maker ?? null;
      break;
    case "transfer":
      from = ev.from_address ?? null;
      to = ev.to_address ?? null;
      break;
  }

  return { type, orderType, displayType, ts, tokenId, tokenName, osUrl, chain, price, from, to };
}

// Determine whether an event passes filters, with one primary rejection reason
// for agent-readable filter accounting.
function filterEvent(ev, types, priceFilter = {}) {
  // The feed is newest-first. Age boundaries are scan boundaries, not merely
  // another predicate: evaluate them before narrower filters so a stale event
  // from a different wallet/type still stops pagination.
  if (priceFilter.afterTs != null && ev.ts < priceFilter.afterTs) return { ok: false, reason: "since" };
  if (priceFilter.wallet) {
    const actors = [ev.from, ev.to].filter(Boolean).map((addr) => addr.toLowerCase());
    if (!actors.includes(priceFilter.wallet)) return { ok: false, reason: "wallet" };
  }
  if (priceFilter.minEth != null || priceFilter.maxEth != null) {
    if (ev.price == null) return { ok: false, reason: "unpriced" };
    if (priceFilter.minEth != null && ev.price < priceFilter.minEth) return { ok: false, reason: "below_min_eth" };
    if (priceFilter.maxEth != null && ev.price > priceFilter.maxEth) return { ok: false, reason: "above_max_eth" };
  }
  if (!types) return { ok: true, reason: null };
  for (const t of types) {
    if (t === ev.type) return { ok: true, reason: null };
    if (t === ev.orderType) return { ok: true, reason: null };
  }
  return { ok: false, reason: "type" };
}

async function fetchActivity(slug, limit, types, apiKey, priceFilter = {}, maxPages = 5, startCursor = null, chain = "ethereum", collectAll = false) {
  const events = [];
  let cursor = startCursor;
  const perPage = Math.min(limit, 50);
  // Oldest-first output needs the complete filtered window before slicing;
  // stopping after the first `limit` newest matches would otherwise return
  // the wrong end of the feed.
  const collectionLimit = collectAll ? Number.POSITIVE_INFINITY : limit;
  const apiFilter = apiEventTypeFilter(types);
  let pagesScanned = 0;
  let rawEventsScanned = 0;
  let stoppedByPageLimit = false;
  let stoppedBySince = false;
  const filterCounts = {
    rawEventsScanned: 0,
    matchedEvents: 0,
    filteredOutTotal: 0,
    filteredOutByWallet: 0,
    filteredOutBeforeSince: 0,
    filteredOutUnpriced: 0,
    filteredOutBelowMinEth: 0,
    filteredOutAboveMaxEth: 0,
    filteredOutByType: 0,
  };

  while (events.length < collectionLimit && pagesScanned < maxPages) {
    const qs = new URLSearchParams({ limit: String(perPage), chain });
    if (apiFilter) qs.set("event_type", apiFilter);
    if (cursor) qs.set("next", cursor);

    const data = await osGet(
      `/events/collection/${encodeURIComponent(slug)}?${qs}`,
      apiKey,
    );

    const raw = data.asset_events ?? [];
    pagesScanned++;
    rawEventsScanned += raw.length;
    filterCounts.rawEventsScanned += raw.length;
    let reachedSinceBoundary = false;
    for (const ev of raw) {
      if (events.length >= collectionLimit) break;
      const parsed = parseEvent(ev);
      const decision = filterEvent(parsed, types, priceFilter);
      if (decision.reason === "since") {
        reachedSinceBoundary = true;
      }
      if (decision.ok) {
        events.push(parsed);
        filterCounts.matchedEvents++;
      } else if (decision.reason === "wallet") {
        filterCounts.filteredOutTotal++;
        filterCounts.filteredOutByWallet++;
      } else if (decision.reason === "since") {
        filterCounts.filteredOutTotal++;
        filterCounts.filteredOutBeforeSince++;
      } else if (decision.reason === "unpriced") {
        filterCounts.filteredOutTotal++;
        filterCounts.filteredOutUnpriced++;
      } else if (decision.reason === "below_min_eth") {
        filterCounts.filteredOutTotal++;
        filterCounts.filteredOutBelowMinEth++;
      } else if (decision.reason === "above_max_eth") {
        filterCounts.filteredOutTotal++;
        filterCounts.filteredOutAboveMaxEth++;
      } else if (decision.reason === "type") {
        filterCounts.filteredOutTotal++;
        filterCounts.filteredOutByType++;
      }
    }

    cursor = data.next ?? null;
    if (reachedSinceBoundary) stoppedBySince = true;
    if (!cursor || raw.length === 0 || reachedSinceBoundary) break;
  }

  if (cursor && pagesScanned >= maxPages && (collectAll || events.length < limit)) {
    stoppedByPageLimit = true;
  }

  return { events, pagesScanned, rawEventsScanned, stoppedByPageLimit, stoppedBySince, nextCursor: cursor, filterCounts };
}

function sortEvents(events, direction) {
  return [...events].sort((a, b) => {
    const delta = (b.ts || 0) - (a.ts || 0);
    return direction === "oldest" ? -delta : delta;
  });
}

function shellQuote(value) {
  const s = String(value);
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`;
}

function buildResumeCommand(args, nextCursor) {
  if (!nextCursor) return null;
  const cmd = [
    "node",
    "tools/collection-activity.mjs",
    args.slug,
    "--chain",
    args.chain,
    "--limit",
    String(args.limit),
    "--pages",
    String(args.pages),
    "--cursor",
    nextCursor,
    "--sort",
    args.sort,
    ...(args.types ? ["--type", args.types.join(",")] : []),
    ...(args.minEth != null ? ["--min-eth", String(args.minEth)] : []),
    ...(args.maxEth != null ? ["--max-eth", String(args.maxEth)] : []),
    ...(args.since?.label ? ["--since", args.since.label] : []),
    ...(args.wallet ? ["--wallet", args.wallet] : []),
    "--json",
  ];
  return cmd.map(shellQuote).join(" ");
}

// -- formatting ---------------------------------------------------------------

function timeAgo(unixTs) {
  const secs = Math.floor(Date.now() / 1000) - unixTs;
  if (secs < 0) return "just now";
  if (secs < 60) return `${secs}s ago`;
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`;
  if (secs < 86400 * 30) return `${Math.floor(secs / 86400)}d ago`;
  return `${Math.floor(secs / (86400 * 30))}mo ago`;
}

function shortAddr(addr) {
  if (!addr) return "--";
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
}

// Abbreviate display type for the narrow type column
const TYPE_SHORT = {
  sale: "sale",
  listing: "list",
  item_offer: "offer",
  collection_offer: "col-offer",
  trait_offer: "trt-offer",
  transfer: "xfer",
};

function formatRow(ev) {
  const typeStr = (TYPE_SHORT[ev.displayType] ?? ev.displayType).slice(0, 9).padEnd(9);
  const token = (ev.tokenName ?? "(collection)").slice(0, 16).padEnd(16);
  const price = ev.price != null
    ? (ev.price.toFixed(4) + " ETH").padStart(12)
    : "           --";
  const actor = ev.type === "sale"
    ? `${shortAddr(ev.from)} -> ${shortAddr(ev.to)}`
    : (ev.from ? shortAddr(ev.from) : "--");
  const when = timeAgo(ev.ts).padStart(8);
  return `${typeStr}  ${token}  ${price}  ${actor.padEnd(26)}  ${when}`;
}

// -- main ---------------------------------------------------------------------

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const key = loadKey();

  if (!args.json) {
    const typeLabel = args.types ? args.types.join("+") : "all events";
    process.stderr.write(
      `collection-activity  *  ${args.slug}  *  ${typeLabel}  *  fetching...\n`,
    );
  }

  const priceFilter = {
    minEth: args.minEth,
    maxEth: args.maxEth,
    afterTs: args.since?.afterTs ?? null,
    wallet: args.wallet,
  };
  const [colName, activity] = await Promise.all([
    fetchCollectionName(args.slug, key),
    fetchActivity(args.slug, args.limit, args.types, key, priceFilter, args.pages, args.cursor, args.chain, args.sort === "oldest"),
  ]);
  const { pagesScanned, rawEventsScanned, stoppedByPageLimit, stoppedBySince, nextCursor, filterCounts } = activity;
  const events = sortEvents(activity.events, args.sort).slice(0, args.limit);
  const resumeCommand = buildResumeCommand(args, nextCursor);

  // -- JSON output -------------------------------------------------------------
  if (args.json) {
    const counts = {};
    let totalVol = 0;
    let saleCount = 0;
    for (const ev of events) {
      const k = ev.displayType;
      counts[k] = (counts[k] ?? 0) + 1;
      if (ev.type === "sale" && ev.price != null) {
        totalVol += ev.price;
        saleCount++;
      }
    }
    process.stdout.write(
      JSON.stringify({
        slug: args.slug,
        collection: colName,
        chain: args.chain,
        filters: {
          types: args.types,
          chain: args.chain,
          minEth: args.minEth,
          maxEth: args.maxEth,
          since: args.since?.label ?? null,
          afterTs: args.since?.afterTs ?? null,
          wallet: args.wallet,
          sort: args.sort,
          cursor: args.cursor,
          pages: args.pages,
        },
        eventCount: events.length,
        pagesScanned,
        rawEventsScanned,
        stoppedByPageLimit,
        stoppedBySince,
        nextCursor,
        resumeCommand,
        filterCounts,
        typeCounts: counts,
        saleVolume: saleCount > 0 ? +totalVol.toFixed(6) : null,
        events,
      }, null, 2) + "\n",
    );
    return;
  }

  // -- human output ------------------------------------------------------------
  const SEP = "-".repeat(84);
  console.log();
  console.log(`collection-activity  *  ${colName}  *  ${args.chain}`);

  const counts = {};
  let totalVol = 0;
  let saleCount = 0;
  for (const ev of events) {
    const k = ev.displayType;
    counts[k] = (counts[k] ?? 0) + 1;
    if (ev.type === "sale" && ev.price != null) {
      totalVol += ev.price;
      saleCount++;
    }
  }

  const ORDER = ["sale", "listing", "item_offer", "collection_offer", "trait_offer", "transfer"];
  const summaryParts = Object.entries(counts)
    .sort(([a], [b]) => (ORDER.indexOf(a) + 1 || 99) - (ORDER.indexOf(b) + 1 || 99))
    .map(([t, n]) => `${t}:${n}`);
  const volStr = saleCount > 0 ? `  *  sale vol: ${totalVol.toFixed(4)} ETH` : "";
  const pageStr = `  *  pages: ${pagesScanned}/${args.pages}`;
  const walletStr = args.wallet ? `  *  wallet: ${shortAddr(args.wallet)}` : "";
  const capStr = stoppedByPageLimit ? "  *  page cap hit (use JSON nextCursor with --cursor, or raise --pages)" : "";
  console.log(`${events.length} events${pageStr}${walletStr}  *  ${summaryParts.join("  ")}${volStr}${capStr}`);
  const filteredOutTotal = filterCounts.filteredOutTotal;
  if (filteredOutTotal > 0) {
    const filteredParts = [
      filterCounts.filteredOutByWallet ? `wallet:${filterCounts.filteredOutByWallet}` : null,
      filterCounts.filteredOutBeforeSince ? `since:${filterCounts.filteredOutBeforeSince}` : null,
      filterCounts.filteredOutUnpriced ? `unpriced:${filterCounts.filteredOutUnpriced}` : null,
      filterCounts.filteredOutBelowMinEth ? `below-min:${filterCounts.filteredOutBelowMinEth}` : null,
      filterCounts.filteredOutAboveMaxEth ? `above-max:${filterCounts.filteredOutAboveMaxEth}` : null,
      filterCounts.filteredOutByType ? `type:${filterCounts.filteredOutByType}` : null,
    ].filter(Boolean);
    console.log(`filtered out: ${filteredOutTotal}${filteredParts.length ? ` (${filteredParts.join(", ")})` : ""}`);
  }
  console.log(SEP);
  console.log(
    "type".padEnd(11) +
      "token".padEnd(18) +
      "price".padStart(12) +
      "  " +
      "actor(s)".padEnd(26) +
      "  " +
      "when".padStart(8),
  );
  console.log(SEP);

  for (const ev of events) {
    console.log(formatRow(ev));
  }

  console.log(SEP);
  if (resumeCommand) {
    console.log(`resume: ${resumeCommand}`);
    console.log(SEP);
  }
  console.log();
}

main().catch((err) => {
  process.stderr.write(`error: ${err.message}\n`);
  process.exit(1);
});
