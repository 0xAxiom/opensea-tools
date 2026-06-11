#!/usr/bin/env node
// collection-stats.mjs — snapshot collection-level health metrics from OpenSea.
//
// Surfaces floor price, 24h volume, owner count, total supply, creator royalty,
// and top-5 live bids so you can size positions before sweeping.
//
// usage:
//   node collection-stats.mjs <slug>
//   node collection-stats.mjs <slug> --json
//   node collection-stats.mjs pudgypenguins azuki --json   # multi-collection compare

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
    `usage: collection-stats <slug> [slug2 ...] [--json]\n` +
      `       collection-stats pudgypenguins\n` +
      `       collection-stats pudgypenguins azuki boredapeyachtclub --json\n`,
  );
  process.exit(msg ? 1 : 0);
}

function parseArgs(argv) {
  const slugs = [];
  let json = false;
  for (const a of argv) {
    if (a === "--json") json = true;
    else if (a === "-h" || a === "--help") usage();
    else slugs.push(a);
  }
  return { slugs, json };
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

async function fetchStats(slug, apiKey) {
  const [col, stats, offers] = await Promise.all([
    osGet(`/collections/${slug}`, apiKey),
    osGet(`/collections/${slug}/stats`, apiKey),
    // top bids: collection-level offers, best 5
    osGet(`/offers/collection/${slug}/best?limit=5`, apiKey).catch(() => ({ offers: [] })),
  ]);

  const s = stats.total || {};
  const d1 = stats.intervals?.find((i) => i.interval === "one_day") || {};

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

  const topBids = (offers.offers || []).map((o) => {
    const priceWei = o.price?.value || o.current_price || "0";
    return Number(BigInt(priceWei)) / 1e18;
  });

  return {
    slug,
    name: col.name || slug,
    chain: col.contracts?.[0]?.chain || "ethereum",
    contract: col.contracts?.[0]?.address || null,
    totalSupply: col.total_supply ?? null,
    owners: s.num_owners ?? null,
    floorEth: d1.floor_price ?? s.floor_price ?? null,
    floorUsd: d1.floor_price_usd ?? s.floor_price_usd ?? null,
    volume24hEth: d1.volume ?? null,
    volumeUsd24h: d1.volume_usd ?? null,
    sales24h: d1.sales ?? null,
    avgPrice24hEth: d1.average_price ?? null,
    allTimeVolumeEth: s.volume ?? null,
    creatorRoyaltyPct,
    protocolFeePct,
    topBidsEth: topBids,
    bidFloorEth: topBids[0] ?? null,
  };
}

function ownerRatio(stats) {
  if (!stats.owners || !stats.totalSupply || stats.totalSupply === 0) return null;
  return stats.owners / stats.totalSupply;
}

function renderHuman(s) {
  const f = (n, d = 4) => (n == null ? "n/a" : Number(n).toFixed(d));
  const i = (n) => (n == null ? "n/a" : n.toLocaleString());
  const ratio = ownerRatio(s);

  const lines = [
    `opensea-collection-stats  •  ${s.name} (${s.slug})`,
    `─────────────────────────────────────────────────────`,
    `chain:       ${s.chain}${s.contract ? `   contract: ${s.contract.slice(0, 10)}…` : ""}`,
    `supply:      ${i(s.totalSupply)}   owners: ${i(s.owners)}${ratio != null ? `  (${(ratio * 100).toFixed(1)}% distributed)` : ""}`,
    ``,
    `floor:       ${f(s.floorEth)} ETH${s.floorUsd != null ? `   ($${Number(s.floorUsd).toFixed(0)})` : ""}`,
    `royalty:     ${s.creatorRoyaltyPct != null ? s.creatorRoyaltyPct.toFixed(1) + "%" : "n/a"}   protocol fee: ${s.protocolFeePct != null ? s.protocolFeePct.toFixed(1) + "%" : "n/a"}`,
    ``,
    `24h volume:  ${f(s.volume24hEth)} ETH${s.volumeUsd24h != null ? `   ($${Number(s.volumeUsd24h).toFixed(0)})` : ""}`,
    `24h sales:   ${i(s.sales24h)}   avg: ${f(s.avgPrice24hEth)} ETH`,
    `all-time:    ${f(s.allTimeVolumeEth, 2)} ETH`,
    ``,
    `top bids:    ${s.topBidsEth.length ? s.topBidsEth.map((b) => b.toFixed(4) + " ETH").join(" | ") : "no bids"}`,
    `─────────────────────────────────────────────────────`,
  ];
  return lines.join("\n");
}

async function main() {
  const { slugs, json } = parseArgs(process.argv.slice(2));
  if (slugs.length === 0) usage("need at least one <slug>");

  const apiKey = loadKey();

  const results = await Promise.all(slugs.map((slug) => fetchStats(slug, apiKey)));

  if (json) {
    process.stdout.write(JSON.stringify(results.length === 1 ? results[0] : results, null, 2) + "\n");
  } else {
    for (const s of results) {
      process.stdout.write(renderHuman(s) + "\n");
    }
  }
}

main().catch((err) => {
  process.stderr.write(`collection-stats failed: ${err.message}\n`);
  process.exit(1);
});
