#!/usr/bin/env node
// snipe.mjs — find rare NFTs listed near floor price (value opportunities).
//
// Fetches the cheapest N listings for a collection, enriches each with OpenSea's
// rarity rank, and highlights tokens where a rare rank is priced close to floor.
// The "steal score" = how underpriced a token is relative to its rarity tier.
//
// usage:
//   node snipe.mjs <slug> [--limit 20] [--min-rank N] [--pct N] [--max-premium PCT] [--max-price ETH] [--cursor TOKEN] [--chain ethereum] [--json]
//   node snipe.mjs normies
//   node snipe.mjs pudgypenguins --limit 30 --min-rank 500
//   node snipe.mjs normies --pct 10 --max-premium 25   # top-10% rarity near floor
//
// Flags:
//   --limit N       cheapest N listings to scan (default: 20, max: 50)
//   --min-rank N    only show tokens with rarity rank <= N
//   --pct N         only show tokens in top N% of supply by rarity (overrides --min-rank)
//   --max-premium PCT only show listings at or below PCT above floor (requires live floor)
//   --max-price ETH only show listings at or below an absolute ETH budget
//   --cursor TOKEN  resume from JSON nextCursor for deeper listing scans
//   --chain <name>  chain to query (default: ethereum)
//   --json          machine-readable JSON output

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
    `usage: snipe <slug> [--limit 20] [--min-rank N] [--pct N] [--max-premium PCT] [--max-price ETH] [--cursor TOKEN] [--chain ethereum] [--json]\n` +
      `       snipe normies\n` +
      `       snipe pudgypenguins --limit 30 --min-rank 500\n` +
      `       snipe normies --pct 10 --max-premium 25\n`,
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

function parseNonNegativeNumber(raw, flagName) {
  const value = String(raw ?? "").trim();
  if (!/^(?:\d+|\d*\.\d+)$/.test(value)) usage(`${flagName} must be a non-negative number`);
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) usage(`${flagName} must be a non-negative number`);
  return n;
}

function parseChain(raw) {
  const value = String(raw ?? "").trim().toLowerCase();
  if (!value) usage("--chain requires a non-empty value");
  if (!SUPPORTED_CHAINS.has(value)) usage(`unsupported chain: ${raw}`);
  return value;
}

function parseArgs(argv) {
  const args = { slug: null, limit: 20, minRank: null, pct: null, maxPremium: null, maxPrice: null, cursor: null, chain: "ethereum", json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") { args.json = true; }
    else if (a === "--chain") { args.chain = parseChain(requireFlagValue(argv, i++, "--chain")); }
    else if (a === "--cursor") {
      const rawCursor = requireFlagValue(argv, i++, "--cursor");
      args.cursor = String(rawCursor).trim();
      if (!args.cursor) usage("--cursor requires a non-empty value");
      if (args.cursor.startsWith("--")) usage("--cursor cannot be another flag");
    }
    else if (a === "--limit") { args.limit = parsePositiveInt(requireFlagValue(argv, i++, "--limit"), "--limit", 50); }
    else if (a === "--min-rank") { args.minRank = parsePositiveInt(requireFlagValue(argv, i++, "--min-rank"), "--min-rank"); }
    else if (a === "--pct") { args.pct = parseNonNegativeNumber(requireFlagValue(argv, i++, "--pct"), "--pct"); }
    else if (a === "--max-premium") { args.maxPremium = parseNonNegativeNumber(requireFlagValue(argv, i++, "--max-premium"), "--max-premium"); }
    else if (a === "--max-price") { args.maxPrice = parseNonNegativeNumber(requireFlagValue(argv, i++, "--max-price"), "--max-price"); }
    else if (a === "-h" || a === "--help") usage();
    else if (a.startsWith("-")) usage(`unknown flag: ${a}`);
    else if (!args.slug) { args.slug = String(a).trim(); }
    else usage(`unexpected argument: ${a}`);
  }
  if (!args.slug) usage("need <slug>");
  if (args.pct !== null && (args.pct <= 0 || args.pct > 100)) usage("--pct must be between 0 and 100");
  return args;
}

async function get(url, key) {
  const r = await fetch(url, { headers: { "X-API-Key": key, "Accept": "application/json" } });
  if (!r.ok) throw new Error(`${r.status} ${r.statusText} -- ${url}`);
  return r.json();
}

async function fetchCollectionInfo(slug, key) {
  const d = await get(`${BASE}/collections/${slug}`, key);
  return { name: d.name, totalSupply: d.total_supply ?? null };
}

async function fetchFloor(slug, key) {
  const d = await get(`${BASE}/collections/${slug}/stats`, key);
  return d.total?.floor_price ?? null;
}

// Fetch cheapest listings sorted ascending; returns listings plus continuation cursor.
async function fetchCheapListings(slug, chain, limit, cursor, key) {
  const pageSize = Math.min(limit, 50);
  const url = new URL(`${BASE}/listings/collection/${slug}/best`);
  url.searchParams.set("limit", String(pageSize));
  url.searchParams.set("chain", chain);
  if (cursor) url.searchParams.set("next", cursor);
  const d = await get(url.toString(), key);
  const listings = d.listings ?? [];
  // Dedupe by tokenId — keep cheapest listing per token
  const seen = new Map();
  let filteredOutUnpriced = 0;
  for (const l of listings) {
    const rawPriceWei = l.price?.current?.value;
    if (rawPriceWei == null || !/^\d+$/.test(String(rawPriceWei)) || BigInt(rawPriceWei) <= 0n) {
      filteredOutUnpriced += 1;
      continue;
    }
    const priceWei = BigInt(rawPriceWei);
    const priceEth = Number(priceWei) / 1e18;
    const tokenId = l.asset?.identifier
      ?? l.protocol_data?.parameters?.offer?.[0]?.identifierOrCriteria
      ?? "?";
    const contract = l.asset?.contract
      ?? l.protocol_data?.parameters?.offer?.[0]?.token
      ?? null;
    if (!seen.has(tokenId) || priceEth < seen.get(tokenId).priceEth) {
      seen.set(tokenId, { tokenId, contract, priceEth });
    }
  }
  return {
    listings: [...seen.values()].sort((a, b) => a.priceEth - b.priceEth).slice(0, limit),
    listingsSeen: listings.length,
    filteredOutUnpriced,
    nextCursor: d.next ?? null,
  };
}

// Fetch rarity rank + metadata for a single token
async function fetchRarity(contract, tokenId, chain, key) {
  try {
    const d = await get(`${BASE}/chain/${chain}/contract/${contract}/nfts/${tokenId}`, key);
    const nft = d.nft ?? {};
    return {
      rank: nft.rarity?.rank ?? null,
      name: nft.name || `#${tokenId}`,
      osUrl: nft.opensea_url ?? `https://opensea.io/assets/${chain}/${contract}/${tokenId}`,
    };
  } catch {
    return { rank: null, name: `#${tokenId}`, osUrl: null };
  }
}

function fEth(n) {
  return n != null ? n.toFixed(4) + " ETH" : "--";
}

function rarityPct(rank, totalSupply) {
  if (rank == null || !totalSupply) return null;
  return (rank / totalSupply) * 100;
}

function rarityLabel(rank, totalSupply) {
  const pct = rarityPct(rank, totalSupply);
  if (pct == null) return "";
  if (pct <= 1)  return "top 1%  ***";
  if (pct <= 5)  return "top 5%  **";
  if (pct <= 10) return "top 10% *";
  if (pct <= 20) return "top 20%";
  return "";
}

function stealScore({ rank, priceEth, vsFloor }, totalSupply) {
  const pct = rarityPct(rank, totalSupply);
  if (pct == null || priceEth == null) return null;
  const rarityWeight = Math.max(0, 100 - pct) / 100;
  const premiumPenalty = Math.max(0, vsFloor ?? 0) / 100;
  const discountBonus = Math.max(0, -(vsFloor ?? 0)) / 100;
  return Math.max(0, (rarityWeight * 100) - (premiumPenalty * 35) + (discountBonus * 15));
}

function shellQuote(value) {
  const s = String(value ?? "");
  if (/^[A-Za-z0-9_./:=@+-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, `'"'"'`)}'`;
}

function buildResumeCommand(args, nextCursor) {
  if (!nextCursor) return null;
  return [
    "node",
    "tools/snipe.mjs",
    args.slug,
    "--chain",
    args.chain,
    "--limit",
    String(args.limit),
    "--cursor",
    nextCursor,
    ...(args.minRank != null ? ["--min-rank", String(args.minRank)] : []),
    ...(args.pct != null ? ["--pct", String(args.pct)] : []),
    ...(args.maxPremium != null ? ["--max-premium", String(args.maxPremium)] : []),
    ...(args.maxPrice != null ? ["--max-price", String(args.maxPrice)] : []),
    "--json",
  ].map(shellQuote).join(" ");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const key = loadKey();

  if (!args.json) {
    process.stderr.write(`snipe  *  ${args.slug}  *  fetching cheapest listings...\n`);
  }

  const [colInfo, floor, listingPage] = await Promise.all([
    fetchCollectionInfo(args.slug, key),
    fetchFloor(args.slug, key),
    fetchCheapListings(args.slug, args.chain, args.limit, args.cursor, key),
  ]);

  const { name: colName, totalSupply } = colInfo;
  const { listings, listingsSeen, filteredOutUnpriced, nextCursor } = listingPage;
  const stoppedByPageLimit = Boolean(nextCursor);

  // Compute effective minRank from --pct if provided
  let minRank = args.minRank;
  if (args.pct !== null && totalSupply) {
    minRank = Math.ceil((args.pct / 100) * totalSupply);
  }

  if (!args.json) {
    process.stderr.write(`snipe  *  ${args.slug}  *  enriching ${listings.length} listings with rarity...\n`);
  }

  // Fetch all rarity data in parallel
  const rarities = await Promise.all(
    listings.map((l) => fetchRarity(l.contract, l.tokenId, args.chain, key)),
  );

  const enriched = listings.map((l, i) => {
    const vsFloor = floor ? ((l.priceEth - floor) / floor) * 100 : null;
    const rarity_percent = rarityPct(rarities[i].rank, totalSupply);
    const steal_score = stealScore({ ...l, ...rarities[i], vsFloor }, totalSupply);
    return {
      ...l,
      ...rarities[i],
      vsFloor,
      rarity_percent,
      steal_score,
    };
  });

  // Apply rarity and price discipline filters. `--max-premium` keeps the tool
  // honest: rare is not a snipe if it is already priced far above floor.
  const filterCounts = {
    listings_enriched: enriched.length,
    filtered_out_by_rarity: 0,
    filtered_out_above_max_premium: 0,
    filtered_out_above_max_price: 0,
  };

  const rarityFiltered = [];
  for (const e of enriched) {
    if (minRank != null && (e.rank == null || e.rank > minRank)) {
      filterCounts.filtered_out_by_rarity += 1;
      continue;
    }
    rarityFiltered.push(e);
  }

  const priceFiltered = [];
  for (const e of rarityFiltered) {
    if (args.maxPremium != null && (e.vsFloor == null || e.vsFloor > args.maxPremium)) {
      filterCounts.filtered_out_above_max_premium += 1;
      continue;
    }
    if (args.maxPrice != null && e.priceEth > args.maxPrice) {
      filterCounts.filtered_out_above_max_price += 1;
      continue;
    }
    priceFiltered.push(e);
  }

  const rankedSteals = [...priceFiltered]
    .filter((e) => e.steal_score != null)
    .sort((a, b) => (b.steal_score ?? -1) - (a.steal_score ?? -1));

  const resumeCommand = buildResumeCommand(args, nextCursor);

  if (args.json) {
    process.stdout.write(
      JSON.stringify(
        {
          slug: args.slug,
          chain: args.chain,
          floor,
          totalSupply,
          filters: { chain: args.chain, limit: args.limit, minRank: args.minRank, pct: args.pct, effectiveMinRank: minRank, maxPremium: args.maxPremium, maxPrice: args.maxPrice, cursor: args.cursor },
          filterCounts,
          listingsSeen,
          filteredOutUnpriced,
          nextCursor,
          stoppedByPageLimit,
          resumeCommand,
          steal_score_note: "0-100-ish heuristic: rarity percentile weighted up, floor premium penalized, discounts rewarded",
          top_steals: rankedSteals.slice(0, 5),
          results: priceFiltered,
        },
        null,
        2,
      ) + "\n",
    );
    return;
  }

  // Human-readable output
  const sep = "-".repeat(84);
  console.log();
  console.log(`snipe  *  ${colName ?? args.slug}  *  ${args.chain}`);
  console.log(`floor: ${fEth(floor)}   supply: ${totalSupply ?? "?"}   scanned: ${listings.length} unique / ${listingsSeen} raw listings`);
  if (stoppedByPageLimit) {
    console.log(`scan cap: one listings page returned a nextCursor; resume to scan deeper listings`);
  }
  if (minRank != null) {
    const pctLabel = args.pct != null ? ` (top ${args.pct}%)` : "";
    console.log(`filter: rarity rank <= ${minRank}${pctLabel}`);
  }
  if (args.maxPremium != null) {
    console.log(`filter: price <= floor + ${args.maxPremium}%`);
  }
  if (args.maxPrice != null) {
    console.log(`filter: price <= ${args.maxPrice} ETH`);
  }
  const totalFiltered = filterCounts.filtered_out_by_rarity
    + filterCounts.filtered_out_above_max_premium
    + filterCounts.filtered_out_above_max_price;
  if (totalFiltered > 0 || filteredOutUnpriced > 0) {
    console.log(
      `filtered out: ${filterCounts.filtered_out_by_rarity} rarity, ` +
      `${filterCounts.filtered_out_above_max_premium} premium, ` +
      `${filterCounts.filtered_out_above_max_price} price, ` +
      `${filteredOutUnpriced} unpriced`,
    );
  }
  console.log(sep);

  if (priceFiltered.length === 0) {
    console.log(`(no listings match filter -- try a looser --min-rank, --pct, --max-premium, or --max-price)`);
    if (resumeCommand) {
      console.log(`resume: ${resumeCommand}`);
    }
    console.log(sep);
    return;
  }

  // Header
  console.log(
    "price".padEnd(13) +
    "token".padEnd(18) +
    "rank".padStart(6) +
    "  " + "vs floor".padStart(9) +
    "  " + "score".padStart(5) +
    "  " + "rarity".padEnd(14) +
    "link",
  );
  console.log(sep);

  for (const e of priceFiltered) {
    const price = fEth(e.priceEth).padEnd(13);
    const name  = (e.name || `#${e.tokenId}`).slice(0, 17).padEnd(18);
    const rank  = e.rank != null ? String(e.rank).padStart(6) : "     ?";
    const diff  = e.vsFloor != null
      ? ((e.vsFloor >= 0 ? "+" : "") + e.vsFloor.toFixed(1) + "%").padStart(9)
      : "        -";
    const score = e.steal_score != null ? e.steal_score.toFixed(1).padStart(5) : "    -";
    const label = rarityLabel(e.rank, totalSupply).padEnd(14);
    const link  = e.osUrl ?? "";
    console.log(`${price}${name}${rank}  ${diff}  ${score}  ${label}${link}`);
  }

  console.log(sep);

  // Highlight steals: top-10% rarity near floor
  const steals = rankedSteals
    .filter((e) => e.rank != null && totalSupply && e.rank <= totalSupply * 0.1);

  if (steals.length > 0) {
    console.log(`\n*** potential steals (top 10% rarity near floor price):`);
    for (const e of steals.slice(0, 3)) {
      const pct = totalSupply ? ((e.rank / totalSupply) * 100).toFixed(1) : "?";
      const score = e.steal_score != null ? `  score ${e.steal_score.toFixed(1)}` : "";
      console.log(`  ${e.name || "#" + e.tokenId}  rank #${e.rank} (top ${pct}%)  @  ${fEth(e.priceEth)}${score}`);
      if (e.osUrl) console.log(`  ${e.osUrl}`);
    }
  }

  if (resumeCommand) {
    console.log(`resume: ${resumeCommand}`);
  }

  console.log();
}

main().catch((err) => {
  process.stderr.write(`error: ${err.message}\n`);
  process.exit(1);
});
