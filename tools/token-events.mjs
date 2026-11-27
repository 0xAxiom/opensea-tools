#!/usr/bin/env node
// token-events.mjs — full event history for a specific NFT token.
//
// rarity-rank tells you what a token IS (traits, rarity). token-events tells
// you what it's DONE: every sale, listing, bid, transfer, and cancellation in
// chronological order. The two together answer "is this ask price justified?"
//
// usage:
//   node token-events.mjs <slug> <tokenId> [options]
//   node token-events.mjs normies 1234
//   node token-events.mjs pudgypenguins 8348 --limit 50 --json
//
// Flags:
//   --chain <name>   chain to query (default: ethereum; also base, polygon)
//   --limit N        max events to fetch after client-side filters (default 30, max 150)
//   --type <type>    filter: sale | order | transfer | cancel (default: all)
//   --min-eth N      only show priced events at or above N ETH/WETH
//   --max-eth N      only show priced events at or below N ETH/WETH
//   --wallet <addr>  only show events involving this wallet as buyer/seller/maker/from/to
//   --since <window> only show events newer than a relative window (e.g. 30m, 6h, 2d)
//   --cursor <token> resume from a prior JSON nextCursor
//   --json           machine-readable JSON output

import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const BASE = "https://api.opensea.io/api/v2";
const SUPPORTED_CHAINS = new Set(["ethereum", "base", "polygon"]);

function loadKey() {
  try {
    const k = execSync("security find-generic-password -a axiom -s openclaw.OPENSEA_API_KEY -w", {
      encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
    }).trim();
    if (k) return k;
  } catch {}
  if (process.env.OPENSEA_API_KEY?.trim()) return process.env.OPENSEA_API_KEY.trim();
  const envPath = join(homedir(), ".axiom/wallet.env");
  const content = readFileSync(envPath, "utf8");
  const match = content.match(/^OPENSEA_API_KEY=(.+)$/m);
  if (match) {
    const val = match[1].replace(/^["']|["']$/g, "").trim();
    if (val) return val;
  }
  throw new Error("OPENSEA_API_KEY not found in keychain or ~/.axiom/wallet.env");
}

function usage(msg) {
  if (msg) process.stderr.write(`error: ${msg}\n\n`);
  process.stderr.write(
    `usage: token-events <slug> <tokenId> [--chain ethereum] [--limit 30] [--type sale|order|transfer|cancel] [--min-eth N] [--max-eth N] [--wallet 0x...] [--since 6h] [--cursor TOKEN] [--json]\n` +
      `       token-events normies 1234\n` +
      `       token-events pudgypenguins 8348 --limit 50 --json\n` +
      `       token-events normies 1234 --type sale --min-eth 0.25 --json\n` +
      `       token-events normies 1234 --wallet 0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045 --json\n` +
      `       token-events normies 1234 --type sale --since 24h --json\n` +
      `       token-events normies 1234 --cursor <nextCursor> --json\n\n` +
      `  --min-eth / --max-eth filter priced ETH/WETH events; unpriced transfers/orders are excluded when set\n` +
      `  --wallet filters to events involving the address as buyer, seller, maker, from, or to\n` +
      `  --since stops scanning once older events are reached and echoes cutoff metadata in JSON\n`,
  );
  process.exit(msg ? 1 : 0);
}

function requireFlagValue(argv, index, flagName) {
  const value = argv[index + 1];
  if (value == null || value.startsWith("--")) usage(`${flagName} requires a value`);
  if (String(value).trim() === "") usage(`${flagName} requires a non-empty value`);
  return value;
}

function parsePositiveInt(raw, flagName, max) {
  const value = String(raw ?? "").trim();
  if (!/^[1-9]\d*$/.test(value)) usage(`${flagName} must be a positive integer`);
  const n = Number(value);
  if (!Number.isSafeInteger(n)) usage(`${flagName} is too large`);
  return Math.min(max, n);
}

function parseEthAmount(raw, flagName) {
  const value = String(raw ?? "").trim();
  if (!/^(?:\d+|\d*\.\d+)$/.test(value)) usage(`${flagName} must be a non-negative ETH amount`);
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) usage(`${flagName} must be a non-negative ETH amount`);
  return n;
}

function parseWallet(raw) {
  const value = String(raw ?? "").trim().toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(value)) usage("--wallet must be a 20-byte EVM address");
  return value;
}

function parseTokenId(raw) {
  const value = String(raw ?? "").trim();
  if (!/^\d+$/.test(value)) usage("<tokenId> must be a non-negative integer");
  return value;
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

function shellQuote(value) {
  const s = String(value);
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`;
}

function buildResumeCommand(args, nextCursor) {
  if (!nextCursor) return null;
  const cmd = [
    "node",
    "tools/token-events.mjs",
    args.slug,
    args.tokenId,
    "--chain",
    args.chain,
    "--limit",
    String(args.limit),
    "--cursor",
    nextCursor,
    ...(args.type ? ["--type", args.type] : []),
    ...(args.minEth != null ? ["--min-eth", String(args.minEth)] : []),
    ...(args.maxEth != null ? ["--max-eth", String(args.maxEth)] : []),
    ...(args.wallet ? ["--wallet", args.wallet] : []),
    ...(args.since?.label ? ["--since", args.since.label] : []),
    "--json",
  ];
  return cmd.map(shellQuote).join(" ");
}

function parseArgs(argv) {
  const args = {
    slug: null,
    tokenId: null,
    chain: "ethereum",
    limit: 30,
    type: null,
    minEth: null,
    maxEth: null,
    wallet: null,
    since: null,
    cursor: null,
    json: false,
  };
  const validTypes = ["sale", "order", "transfer", "cancel"];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") args.json = true;
    else if (a === "--chain") args.chain = requireFlagValue(argv, i++, "--chain").trim();
    else if (a === "--limit") args.limit = parsePositiveInt(requireFlagValue(argv, i++, "--limit"), "--limit", 150);
    else if (a === "--type") {
      args.type = requireFlagValue(argv, i++, "--type").trim().toLowerCase();
      if (!validTypes.includes(args.type)) usage(`--type must be one of ${validTypes.join(", ")}`);
    }
    else if (a === "--min-eth") args.minEth = parseEthAmount(requireFlagValue(argv, i++, "--min-eth"), "--min-eth");
    else if (a === "--max-eth") args.maxEth = parseEthAmount(requireFlagValue(argv, i++, "--max-eth"), "--max-eth");
    else if (a === "--wallet") args.wallet = parseWallet(requireFlagValue(argv, i++, "--wallet"));
    else if (a === "--since") args.since = parseSinceWindow(requireFlagValue(argv, i++, "--since"));
    else if (a === "--cursor") args.cursor = requireFlagValue(argv, i++, "--cursor").trim();
    else if (a === "-h" || a === "--help") usage();
    else if (a.startsWith("-")) usage(`unknown flag: ${a}`);
    else if (!args.slug) {
      args.slug = String(a).trim();
      if (!args.slug) usage("need non-empty <slug>");
    }
    else if (!args.tokenId) {
      args.tokenId = parseTokenId(a);
    }
    else usage(`unexpected argument: ${a}`);
  }
  if (args.chain.startsWith("-")) usage("--chain requires a value");
  args.chain = args.chain.trim().toLowerCase();
  if (!args.chain) usage("--chain requires a non-empty value");
  if (!SUPPORTED_CHAINS.has(args.chain)) {
    usage(`--chain must be one of ${Array.from(SUPPORTED_CHAINS).join(", ")}`);
  }
  if (args.minEth != null && args.maxEth != null && args.minEth > args.maxEth) {
    usage("--min-eth cannot be greater than --max-eth");
  }
  return args;
}

async function osGet(path, apiKey, params = {}) {
  const qs = new URLSearchParams(
    Object.entries(params).filter(([, v]) => v != null).map(([k, v]) => [k, String(v)])
  ).toString();
  const url = `${BASE}${path}${qs ? "?" + qs : ""}`;
  const res = await fetch(url, {
    headers: { "x-api-key": apiKey, accept: "application/json" },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`OpenSea ${res.status} on ${path}: ${body.slice(0, 200)}`);
  }
  return res.json();
}

function weiToEth(quantity, decimals = 18) {
  if (!quantity) return null;
  return Number(BigInt(quantity)) / 10 ** decimals;
}

function fmtEth(val, decimals = 4) {
  if (val == null) return "n/a";
  return `${val.toFixed(decimals)} ETH`;
}

function timeAgo(unixTs) {
  const secs = Math.floor(Date.now() / 1000) - unixTs;
  if (secs < 0) return "just now";
  if (secs < 60) return `${secs}s ago`;
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`;
  if (secs < 86400 * 30) return `${Math.floor(secs / 86400)}d ago`;
  if (secs < 86400 * 365) return `${Math.floor(secs / (86400 * 30))}mo ago`;
  return `${Math.floor(secs / (86400 * 365))}y ago`;
}

function timeUntil(unixTs) {
  const secs = unixTs - Math.floor(Date.now() / 1000);
  if (secs <= 0) return "expired";
  if (secs < 3600) return `${Math.floor(secs / 60)}m`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h`;
  if (secs < 86400 * 30) return `${Math.floor(secs / 86400)}d`;
  return `${Math.floor(secs / (86400 * 30))}mo`;
}

function shortAddr(addr) {
  if (!addr || addr === "0x0000000000000000000000000000000000000000") return "—";
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

async function fetchContractAddress(slug, chain, apiKey) {
  const col = await osGet(`/collections/${slug}`, apiKey);
  const contract = col.contracts?.find((c) => c.chain === chain)?.address;
  if (!contract) throw new Error(`No contract found for "${slug}" on chain "${chain}"`);
  return { contract, colName: col.name ?? slug };
}

async function fetchEvents(contract, tokenId, chain, apiKey, options = {}) {
  const {
    limit,
    eventType,
    startCursor = null,
    minEth = null,
    maxEth = null,
    wallet = null,
    afterTs = null,
  } = options;
  const hasClientFilters = minEth != null || maxEth != null || wallet != null || afterTs != null;
  const pageSize = hasClientFilters ? 50 : Math.min(limit, 50);
  const params = { limit: pageSize, ...(eventType ? { event_type: eventType } : {}) };
  const filtered = [];
  let cursor = startCursor;
  let pagesFetched = 0;
  let rawEventsScanned = 0;
  let stoppedBySince = false;

  while (filtered.length < limit) {
    const queryParams = { ...params, ...(cursor ? { next: cursor } : {}) };
    const data = await osGet(
      `/events/chain/${chain}/contract/${contract}/nfts/${tokenId}`,
      apiKey,
      queryParams,
    );
    const batch = data.asset_events ?? [];
    pagesFetched++;
    rawEventsScanned += batch.length;
    for (const ev of batch) {
      const normalized = normalizeEvent(ev);
      if (afterTs != null && normalized.timestamp < afterTs) {
        stoppedBySince = true;
        continue;
      }
      if (matchesClientFilters(normalized, { minEth, maxEth, wallet })) {
        filtered.push(normalized);
        if (filtered.length >= limit) break;
      }
    }
    cursor = data.next ?? null;
    if (!cursor || batch.length === 0) break;
    if (stoppedBySince) break;
    if (!hasClientFilters && filtered.length >= limit) break;
  }

  return { events: filtered.slice(0, limit), nextCursor: cursor, pagesFetched, rawEventsScanned, stoppedBySince };
}

function classifyEvent(ev) {
  if (ev.event_type === "sale") return "sale";
  if (ev.event_type === "transfer") return "transfer";
  if (ev.event_type === "cancel") return "cancel";
  if (ev.event_type === "order") {
    return ev.order_type === "listing" ? "listing" : "bid";
  }
  return ev.event_type ?? "unknown";
}

function extractPrice(ev) {
  if (!ev.payment?.quantity) return null;
  const eth = weiToEth(ev.payment.quantity, ev.payment.decimals ?? 18);
  const sym = ev.payment.symbol ?? "ETH";
  return { eth, sym };
}

function normalizeEvent(ev) {
  const kind = classifyEvent(ev);
  const price = extractPrice(ev);
  // For bids: maker = the bidder wanting to buy; no seller yet
  // For listings: maker = the lister; no buyer yet
  // For sales: seller + buyer explicit
  // For transfers: from_address + to_address
  let seller = null;
  let buyer = null;
  if (kind === "sale") {
    seller = ev.seller ?? null;
    buyer = ev.buyer ?? null;
  } else if (kind === "transfer") {
    seller = ev.from_address ?? null;
    buyer = ev.to_address ?? null;
  } else if (kind === "listing") {
    seller = ev.maker ?? null; // lister
  } else if (kind === "bid") {
    buyer = ev.maker ?? null; // bidder (wants to buy)
  } else if (kind === "cancel") {
    seller = ev.maker ?? null;
  }
  return {
    kind,
    timestamp: ev.event_timestamp,
    price,
    seller,
    buyer,
    txHash: ev.transaction ?? null,
    orderHash: ev.order_hash ?? null,
    expiry: ev.expiration_date ?? null,
    raw: ev,
  };
}

function eventInvolvesWallet(ev, wallet) {
  if (!wallet) return true;
  const addresses = [ev.seller, ev.buyer, ev.raw?.maker, ev.raw?.from_address, ev.raw?.to_address];
  return addresses.some((addr) => String(addr ?? "").toLowerCase() === wallet);
}

function matchesClientFilters(ev, filters) {
  if (filters.wallet && !eventInvolvesWallet(ev, filters.wallet)) return false;
  if (filters.minEth != null || filters.maxEth != null) {
    const eth = ev.price?.eth;
    if (eth == null) return false;
    if (filters.minEth != null && eth < filters.minEth) return false;
    if (filters.maxEth != null && eth > filters.maxEth) return false;
  }
  return true;
}

function buildSummary(normalized) {
  const sales = normalized.filter((e) => e.kind === "sale");
  const lastSale = sales[0] ?? null; // API returns newest first
  const totalSales = sales.length;
  const totalVol = sales.reduce((s, e) => s + (e.price?.eth ?? 0), 0);
  const highSale = sales.reduce(
    (m, e) => ((e.price?.eth ?? 0) > (m?.price?.eth ?? 0) ? e : m),
    null,
  );
  const currentOwner =
    normalized.find((e) => e.kind === "transfer")?.buyer ?? null;
  return { sales, lastSale, totalSales, totalVol, highSale, currentOwner };
}

function renderHuman(slug, tokenId, chain, colName, events, summary, pageInfo = {}) {
  const lines = [];
  lines.push(`token-events  •  ${colName} #${tokenId}  •  ${chain}`);
  lines.push(`─────────────────────────────────────────────────────────────────`);

  if (summary.totalSales === 0) {
    lines.push(`sales shown:   0  (no sales in fetched window)`);
  } else {
    lines.push(
      `sales shown:   ${summary.totalSales}  •  vol ${fmtEth(summary.totalVol, 4)}  •  high ${fmtEth(summary.highSale?.price?.eth, 4)}`,
    );
    if (summary.lastSale) {
      lines.push(`last sale:     ${fmtEth(summary.lastSale.price?.eth, 4)}  •  ${timeAgo(summary.lastSale.timestamp)}`);
    }
  }
  if (summary.currentOwner) {
    lines.push(`current owner: ${shortAddr(summary.currentOwner)}`);
  }
  if (pageInfo.sinceLabel) {
    lines.push(`window:        since ${pageInfo.sinceLabel}${pageInfo.stoppedBySince ? "  •  stopped at age boundary" : ""}`);
  }
  lines.push(`events shown:  ${events.length}${pageInfo.pagesFetched ? `  •  pages: ${pageInfo.pagesFetched}` : ""}${pageInfo.rawEventsScanned ? `  •  scanned: ${pageInfo.rawEventsScanned}` : ""}`);
  if (pageInfo.nextCursor) {
    lines.push(`resume:        ${pageInfo.resumeCommand}`);
  }
  lines.push(`─────────────────────────────────────────────────────────────────`);

  const C = { type: 9, price: 12, from: 14, to: 14, when: 10 };
  lines.push(
    `${"type".padEnd(C.type)}  ${"price".padStart(C.price)}  ${"from/bidder".padEnd(C.from)}  ${"to/buyer".padEnd(C.to)}  ${"when".padStart(C.when)}`,
  );
  lines.push(
    `${"─".repeat(C.type)}  ${"─".repeat(C.price)}  ${"─".repeat(C.from)}  ${"─".repeat(C.to)}  ${"─".repeat(C.when)}`,
  );

  for (const ev of events) {
    const typeLabel = ev.kind.padEnd(C.type);
    const priceStr = (ev.price?.eth != null
      ? `${ev.price.eth.toFixed(4)} ${ev.price.sym}`
      : "").padStart(C.price);
    const fromStr = shortAddr(ev.seller ?? "").padEnd(C.from);
    const toStr = shortAddr(ev.buyer ?? "").padEnd(C.to);
    const whenStr = timeAgo(ev.timestamp).padStart(C.when);

    // Active bids: note time until expiry
    const expNote =
      ev.kind === "bid" && ev.expiry
        ? `  exp in ${timeUntil(ev.expiry)}`
        : "";

    lines.push(`${typeLabel}  ${priceStr}  ${fromStr}  ${toStr}  ${whenStr}${expNote}`);
  }

  lines.push(`─────────────────────────────────────────────────────────────────`);
  return lines.join("\n");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.slug) usage("need <slug>");
  if (!args.tokenId) usage("need <tokenId>");

  const apiKey = loadKey();
  process.stderr.write(`token-events  •  ${args.slug} #${args.tokenId}  •  fetching…\n`);

  const { contract, colName } = await fetchContractAddress(args.slug, args.chain, apiKey);
  const page = await fetchEvents(contract, args.tokenId, args.chain, apiKey, {
    limit: args.limit,
    eventType: args.type,
    startCursor: args.cursor,
    minEth: args.minEth,
    maxEth: args.maxEth,
    wallet: args.wallet,
    afterTs: args.since?.afterTs ?? null,
  });
  const normalized = page.events;
  const summary = buildSummary(normalized);
  const resumeCommand = buildResumeCommand(args, page.nextCursor);

  if (args.json) {
    process.stdout.write(
      JSON.stringify(
        {
          slug: args.slug,
          tokenId: args.tokenId,
          chain: args.chain,
          colName,
          contract,
          filters: {
            type: args.type,
            minEth: args.minEth,
            maxEth: args.maxEth,
            wallet: args.wallet,
            since: args.since?.label ?? null,
            afterTs: args.since?.afterTs ?? null,
            cursor: args.cursor,
            limit: args.limit,
          },
          pagesFetched: page.pagesFetched,
          rawEventsScanned: page.rawEventsScanned,
          stoppedBySince: page.stoppedBySince,
          nextCursor: page.nextCursor,
          resumeCommand,
          summary: {
            totalSales: summary.totalSales,
            totalVolEth: summary.totalVol,
            highSaleEth: summary.highSale?.price?.eth ?? null,
            lastSalePriceEth: summary.lastSale?.price?.eth ?? null,
            lastSaleTimestamp: summary.lastSale?.timestamp ?? null,
            currentOwner: summary.currentOwner,
          },
          events: normalized.map((e) => ({
            kind: e.kind,
            timestamp: e.timestamp,
            priceEth: e.price?.eth ?? null,
            priceSymbol: e.price?.sym ?? null,
            seller: e.seller,
            buyer: e.buyer,
            txHash: e.txHash,
            orderHash: e.orderHash,
          })),
        },
        null,
        2,
      ) + "\n",
    );
  } else {
    page.sinceLabel = args.since?.label ?? null;
    page.resumeCommand = resumeCommand;
    process.stdout.write(
      renderHuman(args.slug, args.tokenId, args.chain, colName, normalized, summary, page) + "\n",
    );
  }
}

main().catch((err) => {
  process.stderr.write(`token-events failed: ${err.message}\n`);
  process.exit(1);
});
