#!/usr/bin/env node
// sweep-quote.mjs — quote a real sweep cost on an OpenSea collection.
//
// OpenSea's "floor" is the single cheapest listing. A real sweep walks up
// the listing curve, pays seller + protocol fee + creator royalty per item,
// and skips duplicate listings on the same token. This tells you what N
// NFTs will actually cost you.
//
// usage:
//   node sweep-quote.mjs <slug> <eth-budget>
//   node sweep-quote.mjs <slug> <eth-budget> --json
//   node sweep-quote.mjs <slug> <eth-budget> --max-pages 40

import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const ETH_NATIVE = "0x0000000000000000000000000000000000000000";
const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const SEAPORT_ERC721 = 2;
const SEAPORT_NATIVE = 0;
const SEAPORT_ERC20 = 1;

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
    `usage: sweep-quote <slug> <eth-budget> [--json] [--max-pages N]\n` +
      `       sweep-quote normies 5.0\n` +
      `       sweep-quote pudgypenguins 50 --json\n`,
  );
  process.exit(msg ? 1 : 0);
}

function parseArgs(argv) {
  const positional = [];
  const flags = { json: false, maxPages: 30 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") flags.json = true;
    else if (a === "--max-pages") flags.maxPages = parseInt(argv[++i], 10);
    else if (a === "-h" || a === "--help") usage();
    else positional.push(a);
  }
  return { positional, flags };
}

function weiToEth(wei) {
  return Number(BigInt(wei)) / 1e18;
}

// Extract { tokenId, totalCostWei } from a listing, or null if it's a kind we skip.
function priceListing(listing) {
  const params = listing?.protocol_data?.parameters;
  if (!params) return null;

  const offer = params.offer?.[0];
  if (!offer || Number(offer.itemType) !== SEAPORT_ERC721) return null;
  const tokenId = offer.identifierOrCriteria;
  const contract = (offer.token || "").toLowerCase();

  const considerations = params.consideration || [];
  let totalWei = 0n;
  for (const c of considerations) {
    const itemType = Number(c.itemType);
    const token = (c.token || "").toLowerCase();
    if (itemType === SEAPORT_NATIVE && token === ETH_NATIVE) {
      totalWei += BigInt(c.startAmount);
    } else if (itemType === SEAPORT_ERC20 && token === WETH) {
      totalWei += BigInt(c.startAmount);
    } else {
      // Listing priced in some other ERC20 — skip; mixing currencies would mislead.
      return null;
    }
  }
  if (totalWei === 0n) return null;
  return { tokenId, contract, totalWei };
}

async function fetchPage(slug, apiKey, cursor) {
  const url = new URL(
    `https://api.opensea.io/api/v2/listings/collection/${encodeURIComponent(slug)}/best`,
  );
  url.searchParams.set("limit", "50");
  if (cursor) url.searchParams.set("next", cursor);
  const res = await fetch(url, { headers: { "X-API-KEY": apiKey, accept: "application/json" } });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`OpenSea ${res.status}: ${body.slice(0, 200)}`);
  }
  return res.json();
}

async function quoteSweep(slug, budgetEth, apiKey, maxPages) {
  const budgetWei = BigInt(Math.round(budgetEth * 1e18));
  // tokenId -> { totalWei (cheapest), contract }
  const cheapest = new Map();
  let cursor = "";
  let pages = 0;
  let listingsSeen = 0;

  while (pages < maxPages) {
    const page = await fetchPage(slug, apiKey, cursor);
    pages++;
    const listings = page.listings || [];
    listingsSeen += listings.length;
    for (const l of listings) {
      const priced = priceListing(l);
      if (!priced) continue;
      const existing = cheapest.get(priced.tokenId);
      if (!existing || priced.totalWei < existing.totalWei) {
        cheapest.set(priced.tokenId, { totalWei: priced.totalWei, contract: priced.contract });
      }
    }
    cursor = page.next || "";
    if (!cursor) break;

    // Cheap stopping rule: if the cheapest unsweepable item already exceeds
    // remaining budget by 3x, more pages won't help — listings only get pricier.
    const sortedSoFar = [...cheapest.values()].sort((a, b) =>
      a.totalWei < b.totalWei ? -1 : 1,
    );
    let runningWei = 0n;
    for (const item of sortedSoFar) {
      if (runningWei + item.totalWei > budgetWei) {
        if (item.totalWei > budgetWei * 3n) {
          cursor = "";
        }
        break;
      }
      runningWei += item.totalWei;
    }
    if (!cursor) break;
  }

  const sorted = [...cheapest.entries()]
    .map(([tokenId, v]) => ({ tokenId, totalWei: v.totalWei, contract: v.contract }))
    .sort((a, b) => (a.totalWei < b.totalWei ? -1 : 1));

  const swept = [];
  let totalWei = 0n;
  for (const item of sorted) {
    if (totalWei + item.totalWei > budgetWei) break;
    swept.push(item);
    totalWei += item.totalWei;
  }

  const floor = sorted[0]?.totalWei ?? 0n;
  const ceiling = swept[swept.length - 1]?.totalWei ?? 0n;
  return {
    sweptCount: swept.length,
    totalEth: weiToEth(totalWei),
    avgEth: swept.length ? weiToEth(totalWei) / swept.length : 0,
    floorEth: floor ? weiToEth(floor) : 0,
    ceilingEth: ceiling ? weiToEth(ceiling) : 0,
    slippagePct:
      floor && ceiling ? (weiToEth(ceiling) / weiToEth(floor) - 1) * 100 : 0,
    budgetUsedPct: budgetEth > 0 ? (weiToEth(totalWei) / budgetEth) * 100 : 0,
    tokenIds: swept.map((s) => s.tokenId),
    contract: swept[0]?.contract || null,
    pagesScanned: pages,
    listingsSeen,
    uniqueTokens: cheapest.size,
  };
}

function renderHuman(slug, budgetEth, r) {
  const lines = [
    `opensea-sweep-quote  •  collection: ${slug}  •  budget: ${budgetEth} ETH`,
    `─────────────────────────────────────────────────────`,
    `sweepable:   ${r.sweptCount} NFTs`,
    `total cost:  ${r.totalEth.toFixed(4)} ETH (${r.budgetUsedPct.toFixed(1)}% of budget)`,
    `avg price:   ${r.avgEth.toFixed(4)} ETH`,
    `floor:       ${r.floorEth.toFixed(4)} ETH`,
    `ceiling:     ${r.ceilingEth.toFixed(4)} ETH (most expensive item swept)`,
    `slippage:    ${r.slippagePct >= 0 ? "+" : ""}${r.slippagePct.toFixed(2)}% vs floor`,
    `scanned:     ${r.listingsSeen} listings across ${r.pagesScanned} pages (${r.uniqueTokens} unique tokens)`,
    `─────────────────────────────────────────────────────`,
  ];
  if (r.sweptCount > 0) {
    const ids = r.tokenIds.slice(0, 20).join(", ");
    const more = r.tokenIds.length > 20 ? ` (+${r.tokenIds.length - 20} more)` : "";
    lines.push(`token IDs:   ${ids}${more}`);
  }
  return lines.join("\n");
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  if (positional.length < 2) usage("need <slug> and <eth-budget>");
  const slug = positional[0];
  const budgetEth = parseFloat(positional[1]);
  if (!isFinite(budgetEth) || budgetEth <= 0) usage("budget must be a positive number");

  const apiKey = loadKey();
  const result = await quoteSweep(slug, budgetEth, apiKey, flags.maxPages);

  if (flags.json) {
    process.stdout.write(
      JSON.stringify({ slug, budgetEth, ...result }, null, 2) + "\n",
    );
  } else {
    process.stdout.write(renderHuman(slug, budgetEth, result) + "\n");
  }
}

main().catch((err) => {
  process.stderr.write(`sweep-quote failed: ${err.message}\n`);
  process.exit(1);
});
