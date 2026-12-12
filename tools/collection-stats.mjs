#!/usr/bin/env node
// collection-stats.mjs — snapshot collection-level health metrics from OpenSea.
//
// Surfaces floor price, 24h/7d/30d volume + sales with momentum indicators,
// owner count, total supply, creator royalty, and top-5 live bids so you
// can size positions and spot trend direction before sweeping.
//
// usage:
//   node collection-stats.mjs <slug>
//   node collection-stats.mjs <slug> --json
//   node collection-stats.mjs pudgypenguins azuki --sort floor --json   # multi-collection compare
//   node collection-stats.mjs cool-cats --chain base --json             # chain-exact contract receipt

import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const BASE = "https://api.opensea.io/api/v2";
const SUPPORTED_CHAINS = new Set(["ethereum", "base", "polygon"]);

const SORT_FIELDS = {
  floor: "floorEth",
  volume24h: "volume24hEth",
  volume7d: "volume7dEth",
  volume30d: "volume30dEth",
  momentum: "momentum24hVs7dPct",
  distribution: "ownerDistributionPct",
  owners: "owners",
  supply: "totalSupply",
  sales24h: "sales24h",
  bid: "bidFloorEth",
  liquidity: "bidToFloorPct",
  marketcap: "floorMarketCapEth",
  turnover: "floorTurnover24hPct",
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
    `usage: collection-stats <slug> [slug2 ...] [--chain ethereum|base|polygon] [--sort floor|volume24h|volume7d|volume30d|momentum|distribution|owners|supply|sales24h|bid|liquidity|marketcap|turnover] [--asc] [--json]\n` +
      `       collection-stats pudgypenguins\n` +
      `       collection-stats pudgypenguins azuki boredapeyachtclub --sort momentum --json\n` +
      `       collection-stats normies pudgypenguins --sort liquidity --json\n` +
      `       collection-stats cool-cats --chain base --json\n`,
  );
  process.exit(msg ? 1 : 0);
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
  if (!SUPPORTED_CHAINS.has(value)) {
    usage(`unsupported chain: ${raw} -- allowed: ${[...SUPPORTED_CHAINS].join(", ")}`);
  }
  return value;
}

function parseSlug(raw) {
  const value = String(raw ?? "").trim();
  if (!value) usage("collection slug cannot be blank");
  if (value.startsWith("--")) usage(`unknown flag: ${value}`);
  return value;
}

function parseArgs(argv) {
  const slugs = [];
  let json = false;
  let sort = null;
  let sortDir = "desc";
  let explicitSortDir = null;
  let chain = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") json = true;
    else if (a === "--asc" || a === "--desc") {
      const requestedSortDir = a.slice(2);
      if (explicitSortDir && explicitSortDir !== requestedSortDir) {
        usage("--asc and --desc cannot be used together");
      }
      explicitSortDir = requestedSortDir;
      sortDir = requestedSortDir;
    }
    else if (a === "--chain") {
      chain = parseChain(readFlagValue(argv, i++, "--chain"));
    }
    else if (a === "--sort") {
      const key = readFlagValue(argv, i++, "--sort");
      if (!SORT_FIELDS[key]) usage(`unknown --sort field: ${key}`);
      sort = key;
    }
    else if (a === "-h" || a === "--help") usage();
    else if (a.startsWith("--")) usage(`unknown flag: ${a}`);
    else slugs.push(parseSlug(a));
  }
  if (slugs.length === 0) usage("need at least one collection slug");
  return { slugs, json, sort, sortDir, chain };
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

function momentumReceipt(val24h, val7d) {
  if (val24h == null || val7d == null || val7d === 0) {
    return { dailyAvg7dEth: null, deltaPct: null, direction: "unknown" };
  }
  const dailyAvg7dEth = val7d / 7;
  const deltaPct = ((val24h - dailyAvg7dEth) / dailyAvg7dEth) * 100;
  let direction = "flat";
  if (deltaPct > 50) direction = "breakout";
  else if (deltaPct >= 10) direction = "up";
  else if (deltaPct <= -50) direction = "down-hard";
  else if (deltaPct <= -10) direction = "down";
  return { dailyAvg7dEth, deltaPct, direction };
}

function liquidityReceipt(floorEth, bidFloorEth) {
  if (floorEth == null || bidFloorEth == null || floorEth <= 0) {
    return {
      floorBidGapEth: null,
      floorBidGapPct: null,
      bidToFloorPct: null,
      liquidityStatus: "unknown",
    };
  }
  const floorBidGapEth = floorEth - bidFloorEth;
  const floorBidGapPct = (floorBidGapEth / floorEth) * 100;
  const bidToFloorPct = (bidFloorEth / floorEth) * 100;
  let liquidityStatus = "thin";
  if (floorBidGapEth < 0) liquidityStatus = "bid_above_floor";
  else if (floorBidGapPct <= 10) liquidityStatus = "tight";
  else if (floorBidGapPct <= 30) liquidityStatus = "wide";
  return { floorBidGapEth, floorBidGapPct, bidToFloorPct, liquidityStatus };
}

async function fetchStats(slug, apiKey, selectedChain = null) {
  const [col, stats, offers] = await Promise.all([
    osGet(`/collections/${slug}`, apiKey),
    osGet(`/collections/${slug}/stats`, apiKey),
    // top bids: /offers/collection/{slug} returns offers sorted by price desc
    osGet(`/offers/collection/${slug}?limit=5`, apiKey).catch(() => ({ offers: [] })),
  ]);

  const s = stats.total || {};
  const d1 = stats.intervals?.find((i) => i.interval === "one_day") || {};
  const d7 = stats.intervals?.find((i) => i.interval === "seven_day") || {};
  const d30 = stats.intervals?.find((i) => i.interval === "thirty_day") || {};
  const contracts = Array.isArray(col.contracts) ? col.contracts : [];
  const selectedContract = selectedChain
    ? contracts.find((c) => String(c.chain ?? "").toLowerCase() === selectedChain)
    : contracts[0];
  if (selectedChain && !selectedContract) {
    throw new Error(`collection ${slug} has no ${selectedChain} contract`);
  }

  // OpenSea protocol fee recipient (constant); exclude from creator royalty total
  const OPENSEA_FEE_ADDR = "0x0000a26b00c1f0df003000390027140000faa719";
  const creatorRoyaltyPct =
    col.fees
      ?.filter((f) => f.required && f.recipient?.toLowerCase() !== OPENSEA_FEE_ADDR)
      .reduce((sum, f) => sum + (f.fee || 0), 0) ?? 0;
  const protocolFeePct =
    col.fees
      ?.filter((f) => f.required && f.recipient?.toLowerCase() === OPENSEA_FEE_ADDR)
      .reduce((sum, f) => sum + (f.fee || 0), 0) ?? 0;

  // Parse bids: protocol_data.parameters.offer[0].startAmount is wei (WETH=itemType1, ETH=itemType0)
  const topBids = (offers.offers || [])
    .map((o) => {
      const offerItem = o.protocol_data?.parameters?.offer?.[0];
      const itemType = Number(offerItem?.itemType);
      if (!offerItem || (itemType !== 1 && itemType !== 0)) return null;
      const eth = Number(BigInt(offerItem.startAmount || "0")) / 1e18;
      return eth > 0 ? eth : null;
    })
    .filter(Boolean)
    .sort((a, b) => b - a);

  const momentum24hVs7d = momentumReceipt(d1.volume, d7.volume);
  const ownerDistributionPct =
    s.num_owners != null && col.total_supply != null && Number(col.total_supply) > 0
      ? (Number(s.num_owners) / Number(col.total_supply)) * 100
      : null;
  const floorEth = d1.floor_price ?? s.floor_price ?? null;
  const totalSupplyNumber = col.total_supply != null ? Number(col.total_supply) : null;
  const floorMarketCapEth =
    floorEth != null && totalSupplyNumber != null && Number.isFinite(totalSupplyNumber)
      ? floorEth * totalSupplyNumber
      : null;
  const floorTurnover24hPct =
    floorMarketCapEth != null && floorMarketCapEth > 0 && d1.volume != null
      ? (d1.volume / floorMarketCapEth) * 100
      : null;
  const bidFloorEth = topBids[0] ?? null;
  const liquidity = liquidityReceipt(floorEth, bidFloorEth);

  return {
    slug,
    name: col.name || slug,
    chain: selectedContract?.chain || selectedChain || "ethereum",
    contract: selectedContract?.address || null,
    totalSupply: col.total_supply ?? null,
    owners: s.num_owners ?? null,
    ownerDistributionPct,
    floorEth,
    floorMarketCapEth,
    floorTurnover24hPct,
    floorUsd: d1.floor_price_usd ?? s.floor_price_usd ?? null,
    volume24hEth: d1.volume ?? null,
    volumeUsd24h: d1.volume_usd ?? null,
    sales24h: d1.sales ?? null,
    avgPrice24hEth: d1.average_price ?? (d1.volume && d1.sales ? d1.volume / d1.sales : null),
    volume7dEth: d7.volume ?? null,
    momentum24hVs7d,
    momentum24hVs7dPct: momentum24hVs7d.deltaPct,
    sales7d: d7.sales ?? null,
    avgPrice7dEth: d7.average_price ?? (d7.volume && d7.sales ? d7.volume / d7.sales : null),
    volume30dEth: d30.volume ?? null,
    sales30d: d30.sales ?? null,
    avgPrice30dEth: d30.average_price ?? (d30.volume && d30.sales ? d30.volume / d30.sales : null),
    allTimeVolumeEth: s.volume ?? null,
    creatorRoyaltyPct,
    protocolFeePct,
    topBidsEth: topBids,
    bidFloorEth,
    floorBidGapEth: liquidity.floorBidGapEth,
    floorBidGapPct: liquidity.floorBidGapPct,
    bidToFloorPct: liquidity.bidToFloorPct,
    liquidityStatus: liquidity.liquidityStatus,
  };
}

function ownerRatio(stats) {
  if (!stats.owners || !stats.totalSupply || stats.totalSupply === 0) return null;
  return stats.owners / stats.totalSupply;
}

// pct change label: "24h vol vs 7d daily avg"
function momentumArrow(val24h, val7d) {
  if (val24h == null || val7d == null || val7d === 0) return "";
  const dailyAvg7d = val7d / 7;
  const pct = ((val24h - dailyAvg7d) / dailyAvg7d) * 100;
  const sign = pct >= 0 ? "+" : "";
  const arrow = pct >= 10 ? " ▲" : pct <= -10 ? " ▼" : " →";
  return `${arrow} ${sign}${pct.toFixed(0)}% vs 7d avg`;
}

function renderHuman(s) {
  const f = (n, d = 4) => (n == null ? "n/a" : Number(n).toFixed(d));
  const i = (n) => (n == null ? "n/a" : n.toLocaleString());
  const ratio = ownerRatio(s);
  const mom = momentumArrow(s.volume24hEth, s.volume7dEth);

  const lines = [
    `opensea-collection-stats  •  ${s.name} (${s.slug})`,
    `─────────────────────────────────────────────────────`,
    `chain:       ${s.chain}${s.contract ? `   contract: ${s.contract.slice(0, 10)}…` : ""}`,
    `supply:      ${i(s.totalSupply)}   owners: ${i(s.owners)}${ratio != null ? `  (${(ratio * 100).toFixed(1)}% distributed)` : ""}`,
    ``,
    `floor:       ${f(s.floorEth)} ETH${s.floorUsd != null ? `   ($${Number(s.floorUsd).toFixed(0)})` : ""}`,
    `floor cap:   ${f(s.floorMarketCapEth, 2)} ETH${s.floorTurnover24hPct != null ? `   24h turnover ${s.floorTurnover24hPct.toFixed(2)}%` : ""}`,
    `royalty:     ${s.creatorRoyaltyPct != null ? s.creatorRoyaltyPct.toFixed(1) + "%" : "n/a"}   protocol fee: ${s.protocolFeePct != null ? s.protocolFeePct.toFixed(1) + "%" : "n/a"}`,
    ``,
    `volume       24h: ${f(s.volume24hEth)} ETH${mom}`,
    `             7d:  ${f(s.volume7dEth, 2)} ETH  (${i(s.sales7d)} sales, avg ${f(s.avgPrice7dEth)} ETH)`,
    `             30d: ${f(s.volume30dEth, 2)} ETH  (${i(s.sales30d)} sales, avg ${f(s.avgPrice30dEth)} ETH)`,
    `             all: ${f(s.allTimeVolumeEth, 2)} ETH`,
    `24h sales:   ${i(s.sales24h)}   avg: ${f(s.avgPrice24hEth)} ETH`,
    ``,
    `top bids:    ${s.topBidsEth.length ? s.topBidsEth.map((b) => b.toFixed(4) + " ETH").join(" | ") : "no bids"}`,
    `bid depth:   ${s.liquidityStatus}${s.floorBidGapEth != null ? `  gap ${s.floorBidGapEth >= 0 ? "-" : "+"}${Math.abs(s.floorBidGapEth).toFixed(4)} ETH (${Math.abs(s.floorBidGapPct).toFixed(1)}% ${s.floorBidGapEth >= 0 ? "below floor" : "above floor"})` : ""}`,
    `─────────────────────────────────────────────────────`,
  ];
  return lines.join("\n");
}

function compareStats(a, b, sort, sortDir) {
  if (!sort) return 0;
  const field = SORT_FIELDS[sort];
  const av = a[field];
  const bv = b[field];
  const aMissing = av == null || Number.isNaN(av);
  const bMissing = bv == null || Number.isNaN(bv);
  if (aMissing && bMissing) return a.slug.localeCompare(b.slug);
  if (aMissing) return 1;
  if (bMissing) return -1;
  const delta = Number(av) - Number(bv);
  if (delta === 0) return a.slug.localeCompare(b.slug);
  return sortDir === "asc" ? delta : -delta;
}

async function main() {
  const { slugs, json, sort, sortDir, chain } = parseArgs(process.argv.slice(2));
  if (slugs.length === 0) usage("need at least one <slug>");

  const apiKey = loadKey();

  const results = (await Promise.all(slugs.map((slug) => fetchStats(slug, apiKey, chain))))
    .sort((a, b) => compareStats(a, b, sort, sortDir));

  if (json) {
    const filters = { chain, sort, sortDir };
    const payload = results.length === 1
      ? { ...results[0], filters }
      : sort || chain
        ? { filters, collections: results }
        : results;
    process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
  } else {
    if (sort && results.length > 1) {
      process.stdout.write(`sorted by ${sort} (${sortDir})\n`);
    }
    for (const s of results) {
      process.stdout.write(renderHuman(s) + "\n");
    }
  }
}

main().catch((err) => {
  process.stderr.write(`collection-stats failed: ${err.message}\n`);
  process.exit(1);
});
