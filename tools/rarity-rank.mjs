#!/usr/bin/env node
// rarity-rank.mjs — rarity rank + trait breakdown for any NFT token.
//
// OpenSea floor stats don't tell you whether a specific token is worth its ask.
// This tool fetches the token's rarity rank (from OpenSea's own rarity engine)
// and shows each trait with its collection frequency — the two numbers you need
// to decide if a listing price is justified.
//
// usage:
//   node rarity-rank.mjs <slug> <tokenId> [--chain ethereum] [--json]
//   node rarity-rank.mjs normies 1234
//   node rarity-rank.mjs pudgypenguins 8348 --json
//
// Flags:
//   --chain <name>   chain to query (default: ethereum; also base, polygon)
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
    `usage: rarity-rank <slug> <tokenId> [--chain ethereum] [--json]\n` +
      `       rarity-rank normies 1234\n` +
      `       rarity-rank pudgypenguins 8348 --json\n`,
  );
  process.exit(msg ? 1 : 0);
}

function readFlagValue(argv, index, flag) {
  const value = argv[index + 1];
  if (value == null || value.startsWith("--")) usage(`${flag} requires a value`);
  if (String(value).trim() === "") usage(`${flag} requires a non-empty value`);
  return value;
}

function parseArgs(argv) {
  const args = { slug: null, tokenId: null, chain: "ethereum", json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") {
      args.json = true;
    } else if (a === "--chain") {
      args.chain = readFlagValue(argv, i, "--chain").trim().toLowerCase();
      i++;
    } else if (a === "-h" || a === "--help") {
      usage();
    } else if (a.startsWith("--")) {
      usage(`unknown flag: ${a}`);
    } else if (!args.slug) {
      args.slug = a.trim();
    } else if (!args.tokenId) {
      args.tokenId = a.trim();
    } else {
      usage(`unexpected argument: ${a}`);
    }
  }
  if (args.slug === "") usage("<slug> cannot be empty");
  if (args.tokenId === "") usage("<tokenId> cannot be empty");
  if (!/^\d+$/.test(args.tokenId)) usage("<tokenId> must be a non-negative integer");
  if (args.chain === "") usage("--chain cannot be empty");
  if (!SUPPORTED_CHAINS.has(args.chain)) {
    usage(`unsupported chain "${args.chain}" (supported: ${[...SUPPORTED_CHAINS].join(", ")})`);
  }
  return args;
}

async function osGet(path, apiKey, params = {}) {
  const qs = new URLSearchParams(params).toString();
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

function listingEth(listing) {
  const priceWei = listing.price?.current?.value ?? listing.current_price ?? null;
  if (priceWei == null) return null;
  const decimals = listing.price?.current?.decimals ?? 18;
  return Number(BigInt(priceWei)) / 10 ** decimals;
}

function rarityBand(percent) {
  if (percent == null) return null;
  if (percent <= 1) return "top_1";
  if (percent <= 5) return "top_5";
  if (percent <= 10) return "top_10";
  if (percent <= 25) return "top_25";
  return "common";
}

function parseEthNumber(value) {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function askFloorComparison(askEth, floorEth) {
  if (askEth == null || floorEth == null || floorEth <= 0) return "unknown";
  const deltaPct = ((askEth - floorEth) / floorEth) * 100;
  if (Math.abs(deltaPct) < 0.5) return "at_floor";
  return deltaPct > 0 ? "premium" : "discount";
}

async function fetchRarityRank(slug, tokenId, chain, apiKey) {
  // Step 1: get collection to find contract address + total supply
  const colData = await osGet(`/collections/${slug}`, apiKey);
  const contract = colData.contracts?.find((c) => c.chain === chain)?.address;
  if (!contract) throw new Error(`No contract found for collection "${slug}" on chain "${chain}"`);

  const totalSupply = colData.total_supply ?? null;
  const colName = colData.name ?? slug;
  const collectionFloorEth = parseEthNumber(
    colData.stats?.floor_price ?? colData.floor_price ?? colData.floorPrice,
  );

  // Step 2: NFT data (traits + OpenSea rarity rank) and trait counts in parallel
  const [nftData, traitData] = await Promise.all([
    osGet(`/chain/${chain}/contract/${contract}/nfts/${tokenId}`, apiKey),
    osGet(`/traits/${slug}`, apiKey).catch(() => null),
  ]);

  const nft = nftData.nft ?? nftData;
  const traits = nft.traits ?? [];
  const rarityRank = nft.rarity?.rank ?? null;
  const rarityScore = nft.rarity?.score ?? null;
  const rarityStrategy = nft.rarity?.strategy_version ?? null;
  const rarityPercent =
    rarityRank != null && totalSupply != null && totalSupply > 0
      ? (rarityRank / totalSupply) * 100
      : null;
  const imageUrl = nft.image_url ?? nft.image?.url ?? null;

  // Step 3: best listing (current ask) — soft fail if not listed
  let listingEthVal = null;
  try {
    const listing = await osGet(
      `/listings/collection/${slug}/nfts/${tokenId}/best`,
      apiKey,
    );
    const orders = listing.listings ?? listing.orders ?? (listing.order_hash ? [listing] : []);
    if (orders.length > 0) listingEthVal = listingEth(orders[0]);
  } catch (_) {
    // not listed is fine
  }

  // Step 4: annotate each trait with collection frequency
  const traitCounts = traitData?.counts ?? {};
  const annotatedTraits = traits.map((t) => {
    const cat = traitCounts[t.trait_type] ?? {};
    const traitCount = cat[t.value] ?? null;
    const freq =
      traitCount != null && totalSupply != null && totalSupply > 0
        ? traitCount / totalSupply
        : null;
    return {
      type: t.trait_type,
      value: t.value,
      count: traitCount,
      frequencyPct: freq != null ? freq * 100 : null,
    };
  });

  // Sort rarest first
  annotatedTraits.sort((a, b) => {
    if (a.frequencyPct == null && b.frequencyPct == null) return 0;
    if (a.frequencyPct == null) return -1;
    if (b.frequencyPct == null) return 1;
    return a.frequencyPct - b.frequencyPct;
  });

  return {
    slug,
    colName,
    tokenId,
    chain,
    contract,
    totalSupply,
    rarityRank,
    rarityScore,
    rarityStrategy,
    rarityPercent,
    rarityBand: rarityBand(rarityPercent),
    rarestTraits: annotatedTraits.slice(0, 5),
    collectionFloorEth,
    listingEthVal,
    askFloorDeltaEth:
      listingEthVal != null && collectionFloorEth != null
        ? listingEthVal - collectionFloorEth
        : null,
    askFloorDeltaPct:
      listingEthVal != null && collectionFloorEth != null && collectionFloorEth > 0
        ? ((listingEthVal - collectionFloorEth) / collectionFloorEth) * 100
        : null,
    askFloorComparison: askFloorComparison(listingEthVal, collectionFloorEth),
    imageUrl,
    traits: annotatedTraits,
    traitCount: traits.length,
  };
}

function renderHuman(r) {
  const f = (n, d = 4) => (n == null ? "n/a" : Number(n).toFixed(d));
  const pct = (n) => (n == null ? "n/a" : `${n.toFixed(2)}%`);
  const rankStr =
    r.rarityRank != null && r.totalSupply != null
      ? `#${r.rarityRank.toLocaleString()} / ${r.totalSupply.toLocaleString()}`
      : r.rarityRank != null
        ? `#${r.rarityRank.toLocaleString()}`
        : "n/a";
  const topPct =
    r.rarityRank != null && r.totalSupply != null
      ? `  (top ${((r.rarityRank / r.totalSupply) * 100).toFixed(1)}%)`
      : "";
  const askStr =
    r.listingEthVal != null ? `${f(r.listingEthVal, 4)} ETH` : "not listed";
  const floorStr =
    r.collectionFloorEth != null ? `${f(r.collectionFloorEth, 4)} ETH` : "n/a";
  const askVsFloorStr =
    r.askFloorDeltaPct == null
      ? "n/a"
      : `${r.askFloorComparison} (${r.askFloorDeltaEth >= 0 ? "+" : ""}${f(r.askFloorDeltaEth, 4)} ETH, ${r.askFloorDeltaPct >= 0 ? "+" : ""}${r.askFloorDeltaPct.toFixed(1)}%)`;

  const lines = [
    `opensea-rarity-rank  •  ${r.colName} #${r.tokenId}  •  ${r.chain}`,
    `─────────────────────────────────────────────────────`,
    `rarity rank:   ${rankStr}${topPct}`,
    `rarity score:  ${r.rarityScore != null ? r.rarityScore.toFixed(4) : "n/a"}${r.rarityStrategy ? ` (${r.rarityStrategy})` : ""}`,
    `current ask:   ${askStr}`,
    `floor:         ${floorStr}`,
    `ask vs floor:  ${askVsFloorStr}`,
    `traits:        ${r.traitCount}`,
    `─────────────────────────────────────────────────────`,
  ];

  const maxType = Math.max(...r.traits.map((t) => (t.type ?? "").length), 5);
  const maxVal = Math.max(...r.traits.map((t) => (t.value ?? "").length), 5);

  lines.push(`  ${"trait".padEnd(maxType)}  ${"value".padEnd(maxVal)}    freq      count`);
  lines.push(`  ${"─".repeat(maxType)}  ${"─".repeat(maxVal)}  ────────  ───────`);

  for (const t of r.traits) {
    const typeCol = (t.type ?? "").padEnd(maxType);
    const valCol = (t.value ?? "").padEnd(maxVal);
    const freqCol = pct(t.frequencyPct).padStart(8);
    const cntCol = t.count != null ? String(t.count).padStart(7) : "    n/a";
    lines.push(`  ${typeCol}  ${valCol}  ${freqCol}  ${cntCol}`);
  }

  lines.push(`─────────────────────────────────────────────────────`);
  return lines.join("\n");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.slug) usage("need <slug>");
  if (!args.tokenId) usage("need <tokenId>");

  const apiKey = loadKey();
  const result = await fetchRarityRank(args.slug, args.tokenId, args.chain, apiKey);

  if (args.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  } else {
    process.stdout.write(renderHuman(result) + "\n");
  }
}

main().catch((err) => {
  process.stderr.write(`rarity-rank failed: ${err.message}\n`);
  process.exit(1);
});
