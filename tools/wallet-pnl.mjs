#!/usr/bin/env node
// wallet-pnl.mjs — realized and unrealized P&L for an NFT wallet.
//
// wallet-holdings shows what you have at floor value; wallet-pnl shows how
// you did. Fetches all sale events for a wallet, separates buys from sells,
// matches them FIFO per token, and computes realized gain/loss. For open
// positions it fetches current floor price and shows unrealized P&L.
//
// usage:
//   node wallet-pnl.mjs <address> [options]
//   node wallet-pnl.mjs 0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045
//   node wallet-pnl.mjs 0xd8... --limit 200 --chain base --json
//   node wallet-pnl.mjs 0xd8... --limit 200 --cursor "$NEXT_CURSOR" --json
//   node wallet-pnl.mjs 0xd8... --by-collection
//
// Flags:
//   --chain <name>       chain to query (default: ethereum; also base, polygon)
//   --limit N            max sale events to analyze (default 100, max 500)
//   --top N              top N wins/losses to show in table (default 5)
//   --by-collection      add per-collection P&L breakdown
//   --cursor TOKEN       resume from JSON nextCursor after a capped scan
//   --json               machine-readable output

import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const OS_BASE = "https://api.opensea.io/api/v2";
const SUPPORTED_CHAINS = new Set(["ethereum", "base", "polygon"]);

// ── auth ──────────────────────────────────────────────────────────────────────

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
  throw new Error("OPENSEA_API_KEY not found — set in keychain or ~/.axiom/wallet.env");
}

// ── args ──────────────────────────────────────────────────────────────────────

function usage(msg) {
  if (msg) process.stderr.write(`error: ${msg}\n\n`);
  process.stderr.write(
    "usage: wallet-pnl <address> [--chain ethereum] [--limit 100] [--top 5] [--by-collection] [--cursor TOKEN] [--json]\n" +
      "       wallet-pnl 0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045\n" +
      "       wallet-pnl 0xd8... --limit 200 --by-collection --json\n" +
      "       wallet-pnl 0xd8... --limit 200 --cursor <nextCursor> --json\n",
  );
  process.exit(msg ? 1 : 0);
}

function parsePositiveInt(raw, flagName, max) {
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

function readFlagValue(argv, index, flagName) {
  const value = argv[index + 1];
  if (value == null || value.startsWith("--")) usage(`${flagName} requires a value`);
  if (String(value).trim() === "") usage(`${flagName} requires a non-empty value`);
  return value;
}

function parseChain(raw) {
  const value = String(raw ?? "").trim().toLowerCase();
  if (!value) usage("--chain requires a non-empty value");
  if (!SUPPORTED_CHAINS.has(value)) usage(`unsupported chain: ${raw}`);
  return value;
}

function parseCursor(raw) {
  const value = String(raw ?? "").trim();
  if (!value) usage("--cursor requires a non-empty token");
  return value;
}

function parseArgs(argv) {
  const args = {
    address: null,
    chain: "ethereum",
    limit: 100,
    top: 5,
    byCollection: false,
    cursor: null,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") args.json = true;
    else if (a === "-h" || a === "--help") usage();
    else if (a === "--chain") args.chain = parseChain(readFlagValue(argv, i++, "--chain"));
    else if (a === "--cursor") args.cursor = parseCursor(readFlagValue(argv, i++, "--cursor"));
    else if (a === "--limit") args.limit = parsePositiveInt(readFlagValue(argv, i++, "--limit"), "--limit", 500);
    else if (a === "--top") args.top = parsePositiveInt(readFlagValue(argv, i++, "--top"), "--top", 100);
    else if (a === "--by-collection") args.byCollection = true;
    else if (a.startsWith("--")) usage(`unknown flag: ${a}`);
    else if (!args.address) args.address = parseWallet(a);
    else usage(`unexpected argument: ${a}`);
  }
  if (!args.address) usage("address required");
  return args;
}

// ── API ───────────────────────────────────────────────────────────────────────

async function osGet(path, apiKey, params = {}) {
  const qs = new URLSearchParams(
    Object.entries(params)
      .filter(([, v]) => v != null)
      .map(([k, v]) => [k, String(v)]),
  ).toString();
  const url = `${OS_BASE}${path}${qs ? "?" + qs : ""}`;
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
  return Number(BigInt(quantity)) / Math.pow(10, decimals);
}

function ethPrice(payment) {
  if (!payment) return null;
  const sym = (payment.symbol ?? "").toUpperCase();
  if (sym !== "ETH" && sym !== "WETH") return null;
  return weiToEth(payment.quantity, payment.decimals ?? 18);
}

// ── fetch all sale events for a wallet ────────────────────────────────────────

async function fetchSaleEvents(address, chain, apiKey, maxEvents, startCursor = null) {
  const events = [];
  let next = startCursor;
  const pageSize = 50;
  let pagesScanned = 0;

  while (events.length < maxEvents) {
    const params = {
      event_type: "sale",
      chain,
      limit: Math.min(pageSize, maxEvents - events.length),
    };
    if (next) params.next = next;

    const data = await osGet(`/events/accounts/${address}`, apiKey, params);
    const page = data.asset_events ?? [];
    pagesScanned++;
    events.push(...page);

    next = data.next;
    if (!next || page.length === 0) break;
  }

  return {
    events,
    pagesScanned,
    nextCursor: next ?? null,
    stoppedByLimit: Boolean(next && events.length >= maxEvents),
  };
}

// ── fetch collection floor price ─────────────────────────────────────────────

async function fetchFloor(slug, apiKey) {
  try {
    const data = await osGet(`/collections/${slug}/stats`, apiKey);
    return data?.total?.floor_price ?? null;
  } catch {
    return null;
  }
}

// ── classify events into buys / sells ────────────────────────────────────────
//
// Sorts events oldest-first so FIFO matching is correct.

function classifyEvents(events, walletAddr) {
  const wallet = walletAddr.toLowerCase();
  const buys = new Map();  // key → [{price, date, slug, tokenId}]
  const sells = new Map();

  const sorted = [...events].sort((a, b) => {
    const da = new Date(a.closing_date ?? a.created_date ?? 0).getTime();
    const db = new Date(b.closing_date ?? b.created_date ?? 0).getTime();
    return da - db;
  });

  for (const ev of sorted) {
    if (ev.event_type !== "sale") continue;
    const price = ethPrice(ev.payment);
    if (price == null || price <= 0) continue;

    const nft = ev.nft;
    if (!nft) continue;
    const slug = nft.collection ?? "unknown";
    const tokenId = String(nft.identifier ?? "0");
    const key = `${slug}/${tokenId}`;
    const date = ev.closing_date ?? ev.created_date ?? null;
    const entry = { price, date, slug, tokenId };

    const seller = (ev.seller ?? "").toLowerCase();
    // OpenSea v2 sale events use "buyer" (not "taker") for the purchasing wallet
    const buyer = (ev.buyer ?? ev.taker ?? "").toLowerCase();

    const isSeller = seller === wallet;
    const isBuyer = buyer === wallet;

    // skip events where this wallet is neither party
    if (!isSeller && !isBuyer) continue;
    if (isSeller && isBuyer) continue; // self-trade edge case

    if (isSeller) {
      if (!sells.has(key)) sells.set(key, []);
      sells.get(key).push(entry);
    } else {
      if (!buys.has(key)) buys.set(key, []);
      buys.get(key).push(entry);
    }
  }

  return { buys, sells };
}

// ── FIFO P&L matching ─────────────────────────────────────────────────────────

function computeRealizedPnl(buys, sells) {
  const positions = [];

  for (const [key, sellList] of sells) {
    const buyQueue = buys.get(key) ? [...buys.get(key)] : [];
    for (const sell of sellList) {
      if (buyQueue.length === 0) {
        positions.push({
          key,
          slug: sell.slug,
          tokenId: sell.tokenId,
          buyPrice: null,
          sellPrice: sell.price,
          pnl: null,
          buyDate: null,
          sellDate: sell.date,
          note: "no-cost-basis",
        });
        continue;
      }
      const buy = buyQueue.shift();
      positions.push({
        key,
        slug: sell.slug,
        tokenId: sell.tokenId,
        buyPrice: buy.price,
        sellPrice: sell.price,
        pnl: sell.price - buy.price,
        roiPct: ((sell.price - buy.price) / buy.price) * 100,
        buyDate: buy.date,
        sellDate: sell.date,
      });
    }
  }

  return positions;
}

// ── open positions (buys without matching sells) ──────────────────────────────

function computeOpenPositions(buys, sells) {
  const open = [];
  for (const [key, buyList] of buys) {
    const consumed = (sells.get(key) ?? []).length;
    for (const buy of buyList.slice(consumed)) {
      open.push({ key, slug: buy.slug, tokenId: buy.tokenId, buyPrice: buy.price, buyDate: buy.date });
    }
  }
  return open;
}

// ── formatting ────────────────────────────────────────────────────────────────

function fEth(n, sign = false) {
  if (n == null) return "n/a";
  const s = n.toFixed(4);
  return sign ? (n >= 0 ? `+${s}` : s) : s;
}

function pct(n, sign = false) {
  if (n == null || !Number.isFinite(n)) return "n/a";
  const s = `${n.toFixed(1)}%`;
  return sign ? (n >= 0 ? `+${s}` : s) : s;
}

function shortKey(key) {
  const parts = key.split("/");
  const tokenId = parts.pop();
  const slug = parts.join("/").slice(0, 20);
  return `${slug}#${tokenId}`;
}

function shellQuote(value) {
  const s = String(value);
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`;
}

function buildResumeCommand(args, nextCursor) {
  if (!nextCursor) return null;
  const cmd = [
    "node",
    "tools/wallet-pnl.mjs",
    args.address,
    "--chain",
    args.chain,
    "--limit",
    String(args.limit),
    "--top",
    String(args.top),
    "--cursor",
    nextCursor,
    ...(args.byCollection ? ["--by-collection"] : []),
    "--json",
  ];
  return cmd.map(shellQuote).join(" ");
}

// ── per-collection breakdown ───────────────────────────────────────────────────

function buildCollectionBreakdown(realized, open, floorMap) {
  const cols = new Map();

  const ensure = (slug) => {
    if (!cols.has(slug)) {
      cols.set(slug, { slug, realizedPnl: 0, closed: 0, openCount: 0, costBasis: 0, floorValue: 0 });
    }
    return cols.get(slug);
  };

  for (const r of realized) {
    if (r.pnl == null) continue;
    const c = ensure(r.slug);
    c.realizedPnl += r.pnl;
    c.closed++;
  }

  for (const p of open) {
    const c = ensure(p.slug);
    c.openCount++;
    c.costBasis += p.buyPrice ?? 0;
    const floor = floorMap.get(p.slug);
    c.floorValue += floor != null ? floor : p.buyPrice ?? 0;
  }

  return [...cols.values()].sort((a, b) => {
    const aNet = a.realizedPnl + (a.floorValue - a.costBasis);
    const bNet = b.realizedPnl + (b.floorValue - b.costBasis);
    return bNet - aNet;
  });
}

// ── main ──────────────────────────────────────────────────────────────────────

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const apiKey = loadKey();
  const wallet = args.address.toLowerCase();

  if (!args.json) {
    process.stdout.write(`wallet-pnl  •  ${args.address.slice(0, 10)}…  •  fetching sale events…\n`);
  }

  const scan = await fetchSaleEvents(args.address, args.chain, apiKey, args.limit, args.cursor);
  const { events, pagesScanned, nextCursor, stoppedByLimit } = scan;
  const resumeCommand = buildResumeCommand(args, nextCursor);

  if (events.length === 0) {
    if (args.json) {
      console.log(
        JSON.stringify({
          address: args.address,
          chain: args.chain,
          events: 0,
          pagesScanned,
          nextCursor,
          resumeCommand,
          stoppedByLimit,
          filters: { chain: args.chain, limit: args.limit, top: args.top, byCollection: args.byCollection, cursor: args.cursor },
          realized: [],
          open: [],
        }),
      );
    } else {
      console.log(`no sale events found for ${args.address} on ${args.chain}`);
    }
    return;
  }

  const { buys, sells } = classifyEvents(events, wallet);
  const realized = computeRealizedPnl(buys, sells);
  const open = computeOpenPositions(buys, sells);

  // Fetch floor prices for open positions
  const slugsNeeded = [...new Set(open.map((p) => p.slug))];
  const floorMap = new Map();
  if (slugsNeeded.length > 0 && !args.json) {
    process.stdout.write(`  fetching floor prices for ${slugsNeeded.length} open collection(s)…\n`);
  }
  await Promise.all(
    slugsNeeded.map(async (slug) => {
      const floor = await fetchFloor(slug, apiKey);
      if (floor != null) floorMap.set(slug, floor);
    }),
  );

  // Summary stats
  const realizedWithBasis = realized.filter((r) => r.pnl != null);
  const totalIn = realizedWithBasis.reduce((s, r) => s + r.buyPrice, 0);
  const totalOut = realizedWithBasis.reduce((s, r) => s + r.sellPrice, 0);
  const totalRealized = totalOut - totalIn;
  const wins = realizedWithBasis.filter((r) => r.pnl > 0).length;
  const losses = realizedWithBasis.filter((r) => r.pnl <= 0).length;
  const winRate = realizedWithBasis.length > 0 ? Math.round((wins / realizedWithBasis.length) * 100) : null;

  const realizedRoiPct = totalIn > 0 ? (totalRealized / totalIn) * 100 : null;

  const openCostBasis = open.reduce((s, p) => s + (p.buyPrice ?? 0), 0);
  const openFloorValue = open.reduce((s, p) => {
    const floor = floorMap.get(p.slug);
    return s + (floor != null ? floor : p.buyPrice ?? 0);
  }, 0);
  const totalUnrealized = openFloorValue - openCostBasis;
  const unrealizedRoiPct = openCostBasis > 0 ? (totalUnrealized / openCostBasis) * 100 : null;
  const totalNet = totalRealized + totalUnrealized;
  const totalCostBasis = totalIn + openCostBasis;
  const totalNetRoiPct = totalCostBasis > 0 ? (totalNet / totalCostBasis) * 100 : null;

  // Top wins / losses
  const sortedByPnl = [...realizedWithBasis].sort((a, b) => b.pnl - a.pnl);
  const topWins = sortedByPnl.slice(0, args.top).filter((p) => p.pnl > 0);
  const topLosses = sortedByPnl.slice(-args.top).reverse().filter((p) => p.pnl < 0);

  const colBreakdown = args.byCollection ? buildCollectionBreakdown(realized, open, floorMap) : null;

  if (args.json) {
    const out = {
      address: args.address,
      chain: args.chain,
      eventsAnalyzed: events.length,
      pagesScanned,
      nextCursor,
      resumeCommand,
      stoppedByLimit,
      filters: { chain: args.chain, limit: args.limit, top: args.top, byCollection: args.byCollection, cursor: args.cursor },
      realized: {
        count: realizedWithBasis.length,
        noCostBasisCount: realized.filter((r) => r.pnl == null).length,
        totalIn,
        totalOut,
        net: totalRealized,
        roiPct: realizedRoiPct,
        wins,
        losses,
        winRate,
      },
      unrealized: {
        openPositions: open.length,
        floorsFetched: open.filter((p) => floorMap.has(p.slug)).length,
        costBasis: openCostBasis,
        floorValue: openFloorValue,
        net: totalUnrealized,
        roiPct: unrealizedRoiPct,
      },
      totalNet,
      totalCostBasis,
      totalNetRoiPct,
      topWins,
      topLosses,
      positions: realized,
      openPositions: open.map((p) => ({
        ...p,
        currentFloor: floorMap.get(p.slug) ?? null,
        unrealizedPnl:
          floorMap.get(p.slug) != null ? floorMap.get(p.slug) - (p.buyPrice ?? 0) : null,
        unrealizedRoiPct:
          floorMap.get(p.slug) != null && p.buyPrice > 0
            ? ((floorMap.get(p.slug) - p.buyPrice) / p.buyPrice) * 100
            : null,
      })),
    };
    if (colBreakdown) out.byCollection = colBreakdown;
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  // Human-readable output
  const sep = "─".repeat(66);
  console.log();
  console.log(`wallet-pnl  •  ${args.address}  •  ${args.chain}`);
  console.log(sep);
  console.log(
    `events analyzed: ${events.length}   buys: ${buys.size} tokens   sells: ${sells.size} tokens   open: ${open.length}`,
  );
  console.log();

  console.log(`REALIZED P&L  (${realizedWithBasis.length} closed position${realizedWithBasis.length !== 1 ? "s" : ""})`);
  if (realizedWithBasis.length > 0) {
    console.log(`  total in:    ${fEth(totalIn)} ETH     total out:  ${fEth(totalOut)} ETH`);
    console.log(
      `  realized:    ${fEth(totalRealized, true)} ETH (${pct(realizedRoiPct, true)})     win rate:   ${winRate}%  (${wins}W / ${losses}L)`,
    );
  } else {
    console.log(`  (no matched buy/sell pairs in ${events.length} events)`);
  }
  console.log();

  console.log(
    `UNREALIZED P&L  (${open.length} open position${open.length !== 1 ? "s" : ""}${open.length > 0 ? ", vs. collection floor" : ""})`,
  );
  if (open.length > 0) {
    const floorsKnown = open.filter((p) => floorMap.has(p.slug)).length;
    console.log(
      `  cost basis:   ${fEth(openCostBasis)} ETH     floor value: ${fEth(openFloorValue)} ETH  (${floorsKnown}/${open.length} floors fetched)`,
    );
    console.log(`  unrealized:   ${fEth(totalUnrealized, true)} ETH (${pct(unrealizedRoiPct, true)})`);
  } else {
    console.log(`  (no open positions)`);
  }
  console.log();

  console.log(`TOTAL NET P&L:  ${fEth(totalNet, true)} ETH (${pct(totalNetRoiPct, true)})`);

  if (topWins.length > 0) {
    console.log();
    console.log(`Top ${topWins.length} win${topWins.length !== 1 ? "s" : ""}:`);
    for (const p of topWins) {
      const label = shortKey(p.key).padEnd(26);
      console.log(`  ${label}  bought ${fEth(p.buyPrice)} → sold ${fEth(p.sellPrice)}  (${fEth(p.pnl, true)} ETH, ${pct(p.roiPct, true)})`);
    }
  }

  if (topLosses.length > 0) {
    console.log();
    console.log(`Top ${topLosses.length} loss${topLosses.length !== 1 ? "es" : ""}:`);
    for (const p of topLosses) {
      const label = shortKey(p.key).padEnd(26);
      console.log(`  ${label}  bought ${fEth(p.buyPrice)} → sold ${fEth(p.sellPrice)}  (${fEth(p.pnl, true)} ETH, ${pct(p.roiPct, true)})`);
    }
  }

  if (colBreakdown && colBreakdown.length > 0) {
    console.log();
    console.log("BY COLLECTION:");
    const colW = Math.min(26, Math.max(...colBreakdown.map((c) => c.slug.length)));
    console.log(
      `  ${"collection".padEnd(colW)}  ${"realized".padStart(10)}  ${"unrealized".padStart(10)}  ${"net".padStart(10)}  closed  open`,
    );
    console.log(`  ${"-".repeat(colW)}  ${"-".repeat(10)}  ${"-".repeat(10)}  ${"-".repeat(10)}  ------  ----`);
    for (const c of colBreakdown) {
      const unrealized = c.floorValue - c.costBasis;
      const net = c.realizedPnl + unrealized;
      const label = c.slug.slice(0, colW).padEnd(colW);
      const r = fEth(c.closed > 0 ? c.realizedPnl : null, true).padStart(10);
      const u = fEth(c.openCount > 0 ? unrealized : null, true).padStart(10);
      const n = fEth(net, true).padStart(10);
      console.log(`  ${label}  ${r}  ${u}  ${n}  ${String(c.closed).padStart(6)}  ${String(c.openCount).padStart(4)}`);
    }
  }

  console.log(sep);
  if (events.length >= args.limit) {
    console.log(`note: capped at --limit ${args.limit} events; increase for fuller history`);
  }
  if (nextCursor) {
    console.log(`resume: ${resumeCommand}`);
  }
}

main().catch((err) => {
  process.stderr.write(`error: ${err.message}\n`);
  process.exit(1);
});
