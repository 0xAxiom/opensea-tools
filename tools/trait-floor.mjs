#!/usr/bin/env node
// trait-floor.mjs — floor price for a specific trait (or trait combination) in a collection.
//
// OpenSea's collection floor is the cheapest *anything* listed. For rarity-priced traits
// (e.g. "Normies Background:Enchanted Forest") that number is useless. This tool
// walks the best listings filtered by trait and surfaces trait-specific floor + premium vs
// collection floor.
//
// usage:
//   node trait-floor.mjs <slug> <Trait:Value> [Trait2:Value2 ...] [options]
//   node trait-floor.mjs normies "Background:Enchanted Forest"
//   node trait-floor.mjs pudgypenguins "Background:Blue" "Body:Normal" --json
//
// Trait:Value pairs are colon-separated; spaces allowed if quoted.
// Flags: --limit N (default 5), --pages N (default 1), --cursor TOKEN, --json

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
    `usage: trait-floor <slug> <Trait:Value> [Trait2:Value2 ...] [--json] [--limit N] [--pages N] [--cursor TOKEN]\n` +
      `       trait-floor normies "Background:Enchanted Forest"\n` +
      `       trait-floor pudgypenguins "Background:Blue" "Body:Normal" --json\n` +
      `       trait-floor normies "Background:Blue" --pages 3 --cursor "$NEXT_CURSOR" --json\n`,
  );
  process.exit(msg ? 1 : 0);
}

function requireFlagValue(argv, index, flagName) {
  const value = argv[index + 1];
  if (value == null || value.startsWith("--")) usage(`${flagName} requires a value`);
  return value;
}

function parsePositiveInt(raw, flagName, max) {
  if (!/^[1-9]\d*$/.test(String(raw))) usage(`${flagName} must be a positive integer`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) usage(`${flagName} is too large`);
  if (max != null && n > max) usage(`${flagName} must be no greater than ${max}`);
  return n;
}

function parseSlug(raw) {
  const value = String(raw ?? "").trim();
  if (!value) usage("collection slug cannot be blank");
  if (value.startsWith("--")) usage(`unknown flag: ${value}`);
  return value;
}

function parseCursor(raw) {
  const value = String(raw ?? "").trim();
  if (!value) usage("--cursor cannot be blank");
  return value;
}

function parseArgs(argv) {
  const args = { slug: null, traits: [], json: false, limit: 5, pages: 1, cursor: null };
  let i = 0;
  while (i < argv.length) {
    const a = argv[i];
    if (a === "--json") { args.json = true; }
    else if (a === "--limit") { args.limit = parsePositiveInt(requireFlagValue(argv, i, "--limit"), "--limit", 100); i++; }
    else if (a === "--pages") { args.pages = parsePositiveInt(requireFlagValue(argv, i, "--pages"), "--pages", 20); i++; }
    else if (a === "--cursor") { args.cursor = parseCursor(requireFlagValue(argv, i, "--cursor")); i++; }
    else if (a === "-h" || a === "--help") usage();
    else if (a.startsWith("--")) usage(`unknown flag: ${a}`);
    else if (!args.slug) { args.slug = parseSlug(a); }
    else { args.traits.push(a); }
    i++;
  }
  return args;
}

function parseTrait(str) {
  const idx = str.indexOf(":");
  if (idx < 1) throw new Error(`bad trait spec ${JSON.stringify(str)} — expected "Type:Value"`);
  const traitType = str.slice(0, idx).trim();
  const value = str.slice(idx + 1).trim();
  if (!traitType || !value) throw new Error(`bad trait spec ${JSON.stringify(str)} — trait type and value are required`);
  return { traitType, value };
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

async function fetchTraitListings(slug, traitObjs, limit, pages, startCursor, apiKey) {
  const traitsParam = JSON.stringify(traitObjs);
  const listings = [];
  let cursor = startCursor;
  let pagesScanned = 0;
  let stoppedByPageLimit = false;

  while (listings.length < limit && pagesScanned < pages) {
    const data = await osGet(`/listings/collection/${slug}/best`, apiKey, {
      limit: String(Math.min(50, limit - listings.length)),
      traits: traitsParam,
      ...(cursor ? { next: cursor } : {}),
    });
    const pageListings = data.listings ?? data.orders ?? [];
    pagesScanned++;
    listings.push(...pageListings);
    cursor = data.next ?? null;
    if (!cursor || pageListings.length === 0) break;
  }

  if (cursor && listings.length < limit && pagesScanned >= pages) {
    stoppedByPageLimit = true;
  }

  return { listings: listings.slice(0, limit), pagesScanned, stoppedByPageLimit, nextCursor: cursor };
}

async function fetchTraitFloor(slug, traitObjs, limit, pages, cursor, apiKey) {
  // Fetch both trait-filtered listings AND collection floor in parallel
  const [listingScan, statsData] = await Promise.all([
    fetchTraitListings(slug, traitObjs, limit, pages, cursor, apiKey),
    osGet(`/collections/${slug}/stats`, apiKey),
  ]);

  // Derive collection floor from stats
  const d1 = statsData.intervals?.find((i) => i.interval === "one_day") || {};
  const collectionFloorEth =
    d1.floor_price ?? statsData.total?.floor_price ?? null;

  const items = listingScan.listings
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
  const traitFloorDeltaEth =
    traitFloorEth != null && collectionFloorEth != null
      ? traitFloorEth - collectionFloorEth
      : null;
  const floorComparison =
    traitFloorDeltaEth == null
      ? "unknown"
      : Math.abs(traitFloorDeltaEth) < 1e-12
        ? "at_floor"
        : traitFloorDeltaEth > 0
          ? "premium"
          : "discount";

  return {
    slug,
    traits: traitObjs,
    filters: { limit, pages, cursor },
    traitFloorEth,
    collectionFloorEth,
    traitFloorDeltaEth,
    floorComparison,
    premiumPct: premium != null ? premium * 100 : null,
    listings: items,
    listingsFound: items.length,
    pagesScanned: listingScan.pagesScanned,
    stoppedByPageLimit: listingScan.stoppedByPageLimit,
    nextCursor: listingScan.nextCursor,
  };
}

function shellQuote(value) {
  const s = String(value ?? "");
  if (/^[A-Za-z0-9_./:=@+-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, `'"'"'`)}'`;
}

function buildResumeCommand(args, nextCursor) {
  if (!nextCursor) return null;
  const parts = ["node", "tools/trait-floor.mjs", args.slug, ...args.traits];
  if (args.limit !== 5) parts.push("--limit", String(args.limit));
  if (args.pages !== 1) parts.push("--pages", String(args.pages));
  parts.push("--cursor", nextCursor);
  if (args.json) parts.push("--json");
  return parts.map(shellQuote).join(" ");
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
    `listings found:     ${r.listingsFound}  (pages ${r.pagesScanned}/${r.filters.pages})`,
  ];

  if (r.nextCursor) {
    lines.push(`next page:         available in JSON as nextCursor (resume with --cursor)`);
  }

  if (r.resumeCommand) {
    lines.push(`resume:           ${r.resumeCommand}`);
  }

  if (r.stoppedByPageLimit) {
    lines.push(`page cap hit:      use resume command, JSON nextCursor, or raise --pages`);
  }

  if (r.listings.length > 0) {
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

  const result = await fetchTraitFloor(args.slug, traitObjs, args.limit, args.pages, args.cursor, apiKey);
  result.resumeCommand = buildResumeCommand(args, result.nextCursor);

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
