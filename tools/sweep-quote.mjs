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
//   node sweep-quote.mjs <slug> <eth-budget> --cursor <nextCursor>
//   node sweep-quote.mjs <slug> <eth-budget> --chain base

import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const ETH_NATIVE = "0x0000000000000000000000000000000000000000";
// WETH contract differs per chain — listings priced in the wrong WETH are
// silently skipped, causing undercounted sweep quotes for non-Ethereum collections.
const WETH_BY_CHAIN = {
  ethereum: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
  base: "0x4200000000000000000000000000000000000006",
  polygon: "0x7ceb23fd6bc0add59e62ac25578270cff1b9f619",
};
const SUPPORTED_CHAINS = new Set(Object.keys(WETH_BY_CHAIN));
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
    `usage: sweep-quote <slug> <eth-budget> [--json] [--max-pages N] [--cursor TOKEN] [--chain <name>]\n` +
      `       sweep-quote normies 5.0\n` +
      `       sweep-quote pudgypenguins 50 --json\n` +
      `       sweep-quote pudgypenguins 50 --cursor <nextCursor> --json\n` +
      `       sweep-quote some-base-collection 1.0 --chain base\n` +
      `\nchains: ${[...SUPPORTED_CHAINS].join(", ")} (default: ethereum)\n`,
  );
  process.exit(msg ? 1 : 0);
}

function requireFlagValue(argv, index, flagName) {
  const value = argv[index + 1];
  if (value == null || value.startsWith("--")) usage(`${flagName} requires a value`);
  if (String(value).trim() === "") usage(`${flagName} requires a non-empty value`);
  return value;
}

function parsePositiveInt(raw, flagName) {
  const value = String(raw ?? "").trim();
  if (!/^[1-9]\d*$/.test(value)) usage(`${flagName} must be a positive integer`);
  const n = Number(value);
  if (!Number.isSafeInteger(n)) usage(`${flagName} is too large`);
  return n;
}

function parsePositiveEth(raw, fieldName) {
  const value = String(raw ?? "").trim();
  if (!/^(?:\d+|\d*\.\d+)$/.test(value)) usage(`${fieldName} must be a positive ETH amount`);
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) usage(`${fieldName} must be a positive ETH amount`);
  return n;
}

function parseChain(raw) {
  const value = String(raw ?? "").trim().toLowerCase();
  if (!value) usage("--chain requires a non-empty value");
  if (!SUPPORTED_CHAINS.has(value)) {
    usage(`unsupported chain: ${raw} -- allowed: ${[...SUPPORTED_CHAINS].join(", ")}`);
  }
  return value;
}

function parseCursor(raw) {
  const value = String(raw ?? "").trim();
  if (!value) usage("--cursor requires a non-empty value");
  return value;
}

function parseArgs(argv) {
  const positional = [];
  const flags = { json: false, maxPages: 30, cursor: null, chain: "ethereum" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") flags.json = true;
    else if (a === "--max-pages") flags.maxPages = parsePositiveInt(requireFlagValue(argv, i++, "--max-pages"), "--max-pages");
    else if (a === "--cursor") flags.cursor = parseCursor(requireFlagValue(argv, i++, "--cursor"));
    else if (a === "--chain") flags.chain = parseChain(requireFlagValue(argv, i++, "--chain"));
    else if (a === "-h" || a === "--help") usage();
    else if (a.startsWith("-")) usage(`unknown flag: ${a}`);
    else positional.push(a);
  }
  if (positional.length < 2) usage("need <slug> and <eth-budget>");
  if (positional.length > 2) usage(`unexpected argument: ${positional[2]}`);
  if (!positional[0]?.trim()) usage("slug must be non-blank");
  const budgetEth = parsePositiveEth(positional[1], "budget");
  return { positional, flags, budgetEth };
}

function weiToEth(wei) {
  return Number(BigInt(wei)) / 1e18;
}

// Extract { tokenId, totalCostWei } from a listing, or null if it's a kind we skip.
// weth: chain-specific WETH contract address (lowercase).
function priceListing(listing, weth) {
  const params = listing?.protocol_data?.parameters;
  if (!params) return null;

  const offer = params.offer?.[0];
  if (!offer || Number(offer.itemType) !== SEAPORT_ERC721) return null;
  const tokenId = offer.identifierOrCriteria;
  const contract = (offer.token || "").toLowerCase();

  const considerations = params.consideration || [];
  let totalWei = 0n;
  try {
    for (const c of considerations) {
      const itemType = Number(c.itemType);
      const token = (c.token || "").toLowerCase();
      if (itemType === SEAPORT_NATIVE && token === ETH_NATIVE) {
        totalWei += BigInt(String(c.startAmount ?? "").trim());
      } else if (itemType === SEAPORT_ERC20 && token === weth) {
        totalWei += BigInt(String(c.startAmount ?? "").trim());
      } else {
        // Listing priced in some other ERC20 — skip; mixing currencies would mislead.
        return null;
      }
    }
  } catch {
    // A malformed provider amount must not abort an otherwise usable quote.
    return null;
  }
  if (totalWei === 0n) return null;
  return { tokenId, contract, totalWei };
}

async function fetchPage(slug, apiKey, cursor, chain) {
  const url = new URL(
    `https://api.opensea.io/api/v2/listings/collection/${encodeURIComponent(slug)}/best`,
  );
  url.searchParams.set("limit", "50");
  url.searchParams.set("chain", chain);
  if (cursor) url.searchParams.set("next", cursor);
  const res = await fetch(url, { headers: { "X-API-KEY": apiKey, accept: "application/json" } });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`OpenSea ${res.status}: ${body.slice(0, 200)}`);
  }
  return res.json();
}

async function quoteSweep(slug, budgetEth, apiKey, maxPages, chain, startCursor = null) {
  const weth = WETH_BY_CHAIN[chain] ?? WETH_BY_CHAIN.ethereum;
  const budgetWei = BigInt(Math.round(budgetEth * 1e18));
  // tokenId -> { totalWei (cheapest), contract }
  const cheapest = new Map();
  let cursor = startCursor || "";
  let pages = 0;
  let listingsSeen = 0;
  let stoppedByPageLimit = false;
  let stoppedByBudgetHeuristic = false;

  while (pages < maxPages) {
    const page = await fetchPage(slug, apiKey, cursor, chain);
    pages++;
    const listings = page.listings || [];
    listingsSeen += listings.length;
    for (const l of listings) {
      const priced = priceListing(l, weth);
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
          stoppedByBudgetHeuristic = true;
        }
        break;
      }
      runningWei += item.totalWei;
    }
    if (!cursor) break;
  }
  stoppedByPageLimit = Boolean(cursor && pages >= maxPages);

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
  const nextListing = sorted[swept.length] ?? null;
  const remainingWei = budgetWei - totalWei;
  const nextShortfallWei = nextListing ? nextListing.totalWei - remainingWei : 0n;
  return {
    sweptCount: swept.length,
    totalEth: weiToEth(totalWei),
    avgEth: swept.length ? weiToEth(totalWei) / swept.length : 0,
    floorEth: floor ? weiToEth(floor) : 0,
    ceilingEth: ceiling ? weiToEth(ceiling) : 0,
    slippagePct:
      floor && ceiling ? (weiToEth(ceiling) / weiToEth(floor) - 1) * 100 : 0,
    budgetUsedPct: budgetEth > 0 ? (weiToEth(totalWei) / budgetEth) * 100 : 0,
    remainingBudgetEth: weiToEth(remainingWei),
    nextListingEth: nextListing ? weiToEth(nextListing.totalWei) : null,
    nextListingShortfallEth: nextListing ? weiToEth(nextShortfallWei > 0n ? nextShortfallWei : 0n) : null,
    tokenIds: swept.map((s) => s.tokenId),
    contract: swept[0]?.contract || null,
    pagesScanned: pages,
    listingsSeen,
    uniqueTokens: cheapest.size,
    nextCursor: cursor || null,
    stoppedByPageLimit,
    stoppedByBudgetHeuristic,
  };
}

function shellQuote(value) {
  const s = String(value);
  return /^[A-Za-z0-9_./:=@+-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`;
}

function buildResumeCommand(slug, budgetEth, flags, nextCursor) {
  if (!nextCursor) return null;
  const parts = [
    "node",
    "tools/sweep-quote.mjs",
    shellQuote(slug),
    shellQuote(budgetEth),
    "--chain",
    shellQuote(flags.chain),
    "--max-pages",
    String(flags.maxPages),
    "--cursor",
    shellQuote(nextCursor),
  ];
  if (flags.json) parts.push("--json");
  return parts.join(" ");
}

function renderHuman(slug, budgetEth, r, chain, resumeCommand) {
  const lines = [
    `opensea-sweep-quote  •  collection: ${slug}  •  chain: ${chain}  •  budget: ${budgetEth} ETH`,
    `─────────────────────────────────────────────────────`,
    `sweepable:   ${r.sweptCount} NFTs`,
    `total cost:  ${r.totalEth.toFixed(4)} ETH (${r.budgetUsedPct.toFixed(1)}% of budget)`,
    `remaining:   ${r.remainingBudgetEth.toFixed(4)} ETH`,
    `avg price:   ${r.avgEth.toFixed(4)} ETH`,
    `floor:       ${r.floorEth.toFixed(4)} ETH`,
    `ceiling:     ${r.ceilingEth.toFixed(4)} ETH (most expensive item swept)`,
    `slippage:    ${r.slippagePct >= 0 ? "+" : ""}${r.slippagePct.toFixed(2)}% vs floor`,
    `scanned:     ${r.listingsSeen} listings across ${r.pagesScanned} pages (${r.uniqueTokens} unique tokens)`,
    `─────────────────────────────────────────────────────`,
  ];
  if (r.nextListingEth != null) {
    const shortfall = r.nextListingShortfallEth ?? 0;
    lines.push(
      shortfall > 0
        ? `next NFT:   ${r.nextListingEth.toFixed(4)} ETH (+${shortfall.toFixed(4)} ETH over remaining budget)`
        : `next NFT:   ${r.nextListingEth.toFixed(4)} ETH (fits remaining budget)`,
    );
  }
  if (resumeCommand) {
    lines.push(`resume:     ${resumeCommand}`);
  } else if (r.stoppedByBudgetHeuristic) {
    lines.push(`scan stop:  deeper listings are unlikely to fit this budget`);
  }
  if (r.sweptCount > 0) {
    const ids = r.tokenIds.slice(0, 20).join(", ");
    const more = r.tokenIds.length > 20 ? ` (+${r.tokenIds.length - 20} more)` : "";
    lines.push(`token IDs:   ${ids}${more}`);
  }
  return lines.join("\n");
}

async function main() {
  const { positional, flags, budgetEth } = parseArgs(process.argv.slice(2));
  const slug = positional[0].trim();

  const apiKey = loadKey();
  const result = await quoteSweep(
    slug,
    budgetEth,
    apiKey,
    flags.maxPages,
    flags.chain,
    flags.cursor,
  );

  const resumeCommand = buildResumeCommand(slug, budgetEth, flags, result.nextCursor);

  if (flags.json) {
    process.stdout.write(
      JSON.stringify(
        {
          slug,
          chain: flags.chain,
          budgetEth,
          filters: { maxPages: flags.maxPages, cursor: flags.cursor, chain: flags.chain },
          ...result,
          resumeCommand,
        },
        null,
        2,
      ) + "\n",
    );
  } else {
    process.stdout.write(renderHuman(slug, budgetEth, result, flags.chain, resumeCommand) + "\n");
  }
}

main().catch((err) => {
  process.stderr.write(`sweep-quote failed: ${err.message}\n`);
  process.exit(1);
});
