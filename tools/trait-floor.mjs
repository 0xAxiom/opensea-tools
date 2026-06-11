#!/usr/bin/env node
// trait-floor.mjs — floor price for a specific trait (or trait combination) in a collection.
//
// OpenSea's collection floor is the cheapest *anything* listed. For rarity-priced traits
// (e.g. "Normies Background:Enchanted Forest") that number is useless. This tool
// walks the best listings filtered by trait and surfaces trait-specific floor + premium vs
// collection floor.
//
// usage:
//   node trait-floor.mjs <slug> <Trait:Value> [Trait2:Value2 ...]
//   node trait-floor.mjs normies "Background:Enchanted Forest"
//   node trait-floor.mjs pudgypenguins "Background:Blue" "Body:Normal" --json
//
// Trait:Value pairs are colon-separated; spaces allowed if quoted.

import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const BASE = "https://api.opensea.io/api/v2";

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
    `usage: trait-floor <slug> <Trait:Value> [Trait2:Value2 ...] [--json] [--limit N]\n` +
      `       trait-floor normies "Background:Enchanted Forest"\n` +
      `       trait-floor pudgypenguins "Background:Blue" "Body:Normal" --json\n`,
  );
  process.exit(msg ? 1 : 0);
}

function parseArgs(argv) {
  const args = { slug: null, traits: [], json: false, limit: 5 };
  let i = 0;
  while (i < argv.length) {
    const a = argv[i];
    if (a === "--json") { args.json = true; }
    else if (a === "--limit") { args.limit = parseInt(argv[++i], 10) || 5; }
    else if (a === "-h" || a === "--help") usage();
    else if (!args.slug) { args.slug = a; }
    else { args.traits.push(a); }
    i++;
  }
  return args;
}

function parseTrait(str) {
  const idx = str.indexOf(":");
  if (idx < 1) throw new Error(`bad trait spec ${JSON.stringify(str)} — expected "Type:Value"`);
  return { traitType: str.slice(0, idx).trim(), value: str.slice(idx + 1).trim() };
}

async function osGet(path, apiKey, params = {}) {
  const qs = new URLSearchParams(params).toString();
  const url = `${BASE}${path}${qs ? "?" + qs : ""}`;
  const res = await fetch(url, {
    headers: { "x-api-key": apiKey, accept: "application/json" },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`OpenSea ${res.status} on ${path}: ${body.slice(0, 160)}`);
  }
  return res.json();
}

function listingEth(listing) {
  // v2 best-listings shape: price.current.value in wei, currency in payment_token
  const priceWei =
    listing.price?.current?.value ??
    listing.current_price ??
    listing.base_price ??
    null;
  if (priceWei == null) return null;
  const decimals = listing.price?.current?.decimals ?? 18;
  return Number(BigInt(priceWei)) / 10 ** decimals;
}

async function fetchTraitFloor(slug, traitObjs, limit, apiKey) {
  // Fetch both trait-filtered listings AND collection floor in parallel
  const traitsParam = JSON.stringify(traitObjs);

  const [listingsData, statsData] = await Promise.all([
    osGet(`/listings/collection/${slug}/best`, apiKey, {
      limit: String(limit),
      traits: traitsParam,
    }),
    osGet(`/collections/${slug}/stats`, apiKey),
  ]);

  const listings = listingsData.listings ?? listingsData.orders ?? [];

  // Derive collection floor from stats
  const d1 = statsData.intervals?.find((i) => i.interval === "one_day") || {};
  const collectionFloorEth =
    d1.floor_price ?? statsData.total?.floor_price ?? null;

  const items = listings
    .map((l) => {
      const eth = listingEth(l);
      const tokenId =
        l.protocol_data?.parameters?.offer?.[0]?.identifierOrCriteria ??
        l.token_id ??
        null;
      return { eth, tokenId };
    })
    .filter((i) => i.eth != null)
    .sort((a, b) => a.eth - b.eth);

  const traitFloorEth = items[0]?.eth ?? null;
  const premium =
    traitFloorEth != null && collectionFloorEth != null && collectionFloorEth > 0
      ? (traitFloorEth - collectionFloorEth) / collectionFloorEth
      : null;

  return {
    slug,
    traits: traitObjs,
    traitFloorEth,
    collectionFloorEth,
    premiumPct: premium != null ? premium * 100 : null,
    listings: items,
    listingsFound: items.length,
  };
}

function renderHuman(r) {
  const f = (n, d = 4) => (n == null ? "n/a" : Number(n).toFixed(d));
  const traitStr = r.traits.map((t) => `${t.traitType}:${t.value}`).join(" + ");

  const premiumStr =
    r.premiumPct == null
      ? ""
      : r.premiumPct >= 0
        ? `  (+${r.premiumPct.toFixed(1)}% vs collection floor)`
        : `  (${r.premiumPct.toFixed(1)}% vs collection floor)`;

  const lines = [
    `opensea-trait-floor  •  ${r.slug}  •  ${traitStr}`,
    `─────────────────────────────────────────────────────`,
    `trait floor:        ${f(r.traitFloorEth)} ETH${premiumStr}`,
    `collection floor:   ${f(r.collectionFloorEth)} ETH`,
    `listings found:     ${r.listingsFound}`,
  ];

  if (r.listings.length > 1) {
    lines.push(``);
    lines.push(`cheapest listings:`);
    for (const item of r.listings) {
      const id = item.tokenId != null ? `  #${item.tokenId}` : "";
      lines.push(`  ${f(item.eth)} ETH${id}`);
    }
  }

  lines.push(`─────────────────────────────────────────────────────`);
  return lines.join("\n");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.slug) usage("need <slug>");
  if (args.traits.length === 0) usage("need at least one Trait:Value");

  const traitObjs = args.traits.map(parseTrait);
  const apiKey = loadKey();

  const result = await fetchTraitFloor(args.slug, traitObjs, args.limit, apiKey);

  if (args.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  } else {
    process.stdout.write(renderHuman(result) + "\n");
  }
}

main().catch((err) => {
  process.stderr.write(`trait-floor failed: ${err.message}\n`);
  process.exit(1);
});
