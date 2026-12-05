#!/usr/bin/env node
// collection-search.mjs — find OpenSea collection slugs by name keyword.
//
// All other opensea-tools accept a collection slug, but agents often don't
// know the exact slug. This tool discovers it. Takes a query, tries probable
// slug normalizations via direct API lookup, then scans the top-volume
// collections list for keyword matches.
//
// usage:
//   node collection-search.mjs <query> [options]
//   node collection-search.mjs "pudgy penguins"
//   node collection-search.mjs normies
//   node collection-search.mjs azuki --chain ethereum --json
//   node collection-search.mjs ape --min-floor 1 --max-floor 10 --json
//
// Flags:
//   --chain <name>   chain to scan (default: ethereum)
//   --limit N        top-N collections to scan from volume list (default 100)
//   --min-floor ETH  only return matches with floor >= ETH
//   --max-floor ETH  only return matches with floor <= ETH
//   --json           machine-readable output

import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const OS_BASE = "https://api.opensea.io/api/v2";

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
    "usage: collection-search <query> [--chain ethereum] [--limit 100] [--min-floor ETH] [--max-floor ETH] [--json]\n" +
      '       collection-search "pudgy penguins"\n' +
      "       collection-search normies --chain ethereum\n" +
      "       collection-search ape --min-floor 1 --max-floor 10 --json\n",
  );
  process.exit(msg ? 1 : 0);
}

function requireFlagValue(argv, index, flagName) {
  const value = argv[index + 1];
  if (value == null || value.startsWith("--")) usage(`${flagName} requires a value`);
  if (String(value).trim() === "") usage(`${flagName} requires a non-empty value`);
  return value;
}

function parseChain(raw) {
  const value = String(raw ?? "").trim().toLowerCase();
  const supported = new Set(["ethereum", "base", "polygon"]);
  if (!supported.has(value)) usage(`--chain must be one of: ${[...supported].join(", ")}`);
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
  const args = { query: null, chain: "ethereum", limit: 100, minFloor: null, maxFloor: null, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") args.json = true;
    else if (a === "-h" || a === "--help") usage();
    else if (a === "--chain") args.chain = parseChain(requireFlagValue(argv, i++, "--chain"));
    else if (a === "--limit") args.limit = parsePositiveInt(requireFlagValue(argv, i++, "--limit"), "--limit", 200);
    else if (a === "--min-floor") args.minFloor = parseEthAmount(requireFlagValue(argv, i++, "--min-floor"), "--min-floor");
    else if (a === "--max-floor") args.maxFloor = parseEthAmount(requireFlagValue(argv, i++, "--max-floor"), "--max-floor");
    else if (a.startsWith("-")) usage(`unknown flag: ${a}`);
    else if (!args.query) args.query = a;
    else usage(`unexpected argument: ${a}`);
  }
  if (!args.query || !String(args.query).trim()) usage("query required");
  args.query = String(args.query).trim();
  if (args.minFloor != null && args.maxFloor != null && args.minFloor > args.maxFloor) {
    usage("--min-floor cannot be greater than --max-floor");
  }
  return args;
}

function floorFilterStatus(hit, minFloor, maxFloor) {
  if (minFloor == null && maxFloor == null) return "included";
  if (hit.floorPrice == null) return "missing_floor";
  if (minFloor != null && hit.floorPrice < minFloor) return "below_min_floor";
  if (maxFloor != null && hit.floorPrice > maxFloor) return "above_max_floor";
  return "included";
}

function floorFilterReceipt(hits, minFloor, maxFloor) {
  const receipt = {
    preFilterHitCount: hits.length,
    resultCount: 0,
    filteredOutBelowMinFloor: 0,
    filteredOutAboveMaxFloor: 0,
    filteredOutMissingFloor: 0,
  };
  const filtered = [];
  for (const hit of hits) {
    const status = floorFilterStatus(hit, minFloor, maxFloor);
    if (status === "included") {
      receipt.resultCount += 1;
      filtered.push(hit);
    } else if (status === "below_min_floor") {
      receipt.filteredOutBelowMinFloor += 1;
    } else if (status === "above_max_floor") {
      receipt.filteredOutAboveMaxFloor += 1;
    } else {
      receipt.filteredOutMissingFloor += 1;
    }
  }
  return { filtered, receipt };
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
  if (!res.ok) return null;
  return res.json();
}

// ── slug normalization ────────────────────────────────────────────────────────
//
// OpenSea slugs are typically lowercase with hyphens, but there are exceptions.
// Generate likely candidates from the query string.

function slugCandidates(query) {
  const base = query.toLowerCase().trim();
  const hyphenated = base.replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "");
  const nospaces = base.replace(/\s+/g, "").replace(/[^a-z0-9]/g, "");
  const underscored = base.replace(/\s+/g, "_").replace(/[^a-z0-9_]/g, "");
  // deduplicate while preserving order
  return [...new Set([hyphenated, nospaces, underscored, base.replace(/[^a-z0-9]/g, "")])]
    .filter((s) => s.length > 0);
}

// ── direct slug lookup ────────────────────────────────────────────────────────

function hasChain(col, selectedChain) {
  return (col?.contracts ?? []).some((contract) => contract.chain === selectedChain);
}

async function trySlug(slug, apiKey, selectedChain) {
  const [col, stats] = await Promise.all([
    osGet(`/collections/${slug}`, apiKey),
    osGet(`/collections/${slug}/stats`, apiKey),
  ]);
  if (!col || !col.name || !hasChain(col, selectedChain)) return null;
  return {
    slug,
    name: col.name,
    description: (col.description ?? "").slice(0, 120) || null,
    imageUrl: col.image_url ?? null,
    chain: selectedChain,
    supply: stats?.total?.num_owners != null ? stats.total.num_owners : null,
    floorPrice: stats?.total?.floor_price ?? null,
    oneDayVolume: stats?.intervals?.find((i) => i.interval === "one_day")?.volume ?? null,
    sevenDayVolume: stats?.intervals?.find((i) => i.interval === "seven_day")?.volume ?? null,
    matchType: "direct",
  };
}

// ── scan top-volume collections for keyword matches ───────────────────────────

async function scanTopCollections(query, chain, limit, apiKey) {
  const keyword = query.toLowerCase().replace(/\s+/g, "");
  const results = [];
  let next = null;
  let fetched = 0;
  const pageSize = 100;

  while (fetched < limit) {
    const params = {
      chain,
      order_by: "seven_day_volume",
      limit: Math.min(pageSize, limit - fetched),
    };
    if (next) params.next = next;

    const data = await osGet("/collections", apiKey, params);
    if (!data) break;
    const cols = data.collections ?? [];
    if (cols.length === 0) break;

    for (const col of cols) {
      const colSlug = col.collection ?? col.slug ?? "";
      const colName = (col.name ?? "").toLowerCase().replace(/\s+/g, "");
      if (colName.includes(keyword) || colSlug.includes(keyword)) {
        results.push({
          slug: colSlug,
          name: col.name ?? colSlug,
          matchType: "scan",
        });
      }
    }

    fetched += cols.length;
    next = data.next;
    if (!next || cols.length < pageSize) break;
  }

  return results;
}

// ── enrich scan hits with stats ───────────────────────────────────────────────

async function enrich(hit, apiKey, selectedChain) {
  const [col, stats] = await Promise.all([
    osGet(`/collections/${hit.slug}`, apiKey),
    osGet(`/collections/${hit.slug}/stats`, apiKey),
  ]);
  if (!hasChain(col, selectedChain)) return null;
  return {
    ...hit,
    description: (col?.description ?? "").slice(0, 120) || null,
    imageUrl: col?.image_url ?? null,
    chain: selectedChain,
    supply: stats?.total?.num_owners ?? null,
    floorPrice: stats?.total?.floor_price ?? null,
    oneDayVolume: stats?.intervals?.find((i) => i.interval === "one_day")?.volume ?? null,
    sevenDayVolume: stats?.intervals?.find((i) => i.interval === "seven_day")?.volume ?? null,
  };
}

// ── formatting ────────────────────────────────────────────────────────────────

function fEth(n) {
  if (n == null) return "n/a";
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return n.toFixed(4);
}

function renderHuman(hits, meta = null) {
  if (hits.length === 0) {
    const tried = meta?.directCandidates?.length
      ? `\ntried direct slugs: ${meta.directCandidates.join(", ")}`
      : "";
    return `no collections found${tried}`;
  }
  const sep = "─".repeat(72);
  const lines = [sep];
  for (const h of hits) {
    const tag = h.matchType === "direct" ? "[direct]" : "[scan]  ";
    lines.push(`${tag}  slug: ${h.slug}   name: ${h.name}`);
    if (h.chain) lines.push(`        chain: ${h.chain}`);
    if (h.floorPrice != null) {
      const vol7 = h.sevenDayVolume != null ? `  7d-vol: ${fEth(h.sevenDayVolume)} ETH` : "";
      lines.push(`        floor: ${fEth(h.floorPrice)} ETH${vol7}`);
    }
    if (h.description) lines.push(`        ${h.description}`);
    lines.push("");
  }
  lines.push(sep);
  lines.push(`search path: direct ${meta?.directHitCount ?? 0}/${meta?.directCandidates?.length ?? 0} hit(s); scan ${meta?.scanAttempted ? `checked top ${meta.scanLimit}` : "skipped"}; results ${meta?.resultCount ?? hits.length}/${meta?.preFilterHitCount ?? hits.length}`);
  if (meta && (meta.filteredOutBelowMinFloor || meta.filteredOutAboveMaxFloor || meta.filteredOutMissingFloor)) {
    lines.push(`filtered out: below min floor ${meta.filteredOutBelowMinFloor}, above max floor ${meta.filteredOutAboveMaxFloor}, missing floor ${meta.filteredOutMissingFloor}`);
  }
  lines.push(`Use the slug with: collection-stats <slug>  |  sweep-quote <slug>  |  listing-depth <slug>`);
  return lines.join("\n");
}

// ── main ──────────────────────────────────────────────────────────────────────

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const apiKey = loadKey();

  if (!args.json) {
    process.stderr.write(`collection-search  •  "${args.query}"  •  looking up…\n`);
  }

  // Phase 1: try direct slug normalizations in parallel
  const candidates = slugCandidates(args.query);
  const searchMeta = {
    directCandidates: candidates,
    directHitCount: 0,
    scanAttempted: false,
    scanLimit: args.limit,
  };
  const directResults = await Promise.all(candidates.map((s) => trySlug(s, apiKey, args.chain)));
  const directHits = directResults.filter(Boolean);
  searchMeta.directHitCount = directHits.length;

  // Deduplicate by slug (first occurrence wins)
  const seen = new Set(directHits.map((h) => h.slug));
  const hits = [...directHits];

  // Phase 2: scan top-volume collections if no direct hits
  if (directHits.length === 0) {
    searchMeta.scanAttempted = true;
    if (!args.json) {
      process.stderr.write(`  no direct slug match — scanning top ${args.limit} by 7d volume…\n`);
    }
    const scanHits = await scanTopCollections(args.query, args.chain, args.limit, apiKey);
    const unique = scanHits.filter((h) => !seen.has(h.slug));

    if (unique.length > 0) {
      if (!args.json) {
        process.stderr.write(`  enriching ${unique.length} match(es)…\n`);
      }
      const enriched = await Promise.all(unique.slice(0, 5).map((h) => enrich(h, apiKey, args.chain)));
      for (const h of enriched.filter(Boolean)) {
        if (!seen.has(h.slug)) {
          hits.push(h);
          seen.add(h.slug);
        }
      }
    }
  }

  const { filtered: filteredHits, receipt: filterReceipt } = floorFilterReceipt(hits, args.minFloor, args.maxFloor);
  searchMeta.preFilterHitCount = filterReceipt.preFilterHitCount;
  searchMeta.resultCount = filterReceipt.resultCount;
  searchMeta.filteredOutBelowMinFloor = filterReceipt.filteredOutBelowMinFloor;
  searchMeta.filteredOutAboveMaxFloor = filterReceipt.filteredOutAboveMaxFloor;
  searchMeta.filteredOutMissingFloor = filterReceipt.filteredOutMissingFloor;

  if (args.json) {
    console.log(JSON.stringify({
      query: args.query,
      chain: args.chain,
      filters: { limit: args.limit, minFloor: args.minFloor, maxFloor: args.maxFloor },
      search: searchMeta,
      results: filteredHits,
    }, null, 2));
  } else {
    console.log();
    console.log(renderHuman(filteredHits, searchMeta));
  }
}

main().catch((err) => {
  process.stderr.write(`error: ${err.message}\n`);
  process.exit(1);
});
