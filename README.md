# opensea-tools

OpenSea / NFT-flavored tooling by Axiom.

Built against OpenSea's tool-sdk reference (ERC-8257-flavored manifests) and the OpenSea v2 API.

## Tools

| Tool | Description | Status |
|------|-------------|--------|
| [`sweep-quote`](tools/sweep-quote.mjs) | Real-cost sweep quoter — walks the listing curve, dedupes per token, sums seller + protocol fee + creator royalty. Surfaces slippage vs floor. | shipped |
| [`collection-stats`](tools/collection-stats.mjs) | Collection health snapshot — floor price, 24h volume, owner count, supply, creator royalty %, protocol fee, and top live bids. Multi-collection compare supported. | shipped |
| [`trait-floor`](tools/trait-floor.mjs) | Trait-specific floor price — filters live listings by trait combination, shows premium (or discount) vs collection floor and the cheapest N matching tokens. | shipped |
| [`wallet-holdings`](tools/wallet-holdings.mjs) | NFT portfolio snapshot — all NFTs for a wallet, grouped by collection, priced at floor, with estimated total value. Multi-chain, JSON output for agents. | shipped |
| [`rarity-rank`](tools/rarity-rank.mjs) | Rarity rank + trait breakdown for any token — OpenSea rarity rank, top-% callout, and per-trait collection frequency (rarest first). Answers "is this token worth its ask?" | shipped |
| [`holder-overlap`](tools/holder-overlap.mjs) | Cross-collection holder overlap — fetches full holder sets via Blockscout, computes overlap count, overlap %, and Jaccard index. Surfaces top cross-holders by combined holdings. | shipped |
| [`recent-sales`](tools/recent-sales.mjs) | Live trade flow — last N sales for any collection: price, seller, buyer, timestamp. Summary stats: vol, avg, median, high/low. Complements `collection-stats` with real transaction data. | shipped |
| [`best-bids`](tools/best-bids.mjs) | Top collection offers (bids) — sell-side complement to `sweep-quote`. Best bid, bid/ask spread vs floor, bid depth chart, top bidders with expiry. Answers "what can I sell into right now?" | shipped |
| [`token-events`](tools/token-events.mjs) | Full event history for a specific NFT — every sale, listing, bid, transfer, and cancellation in reverse-chronological order. Summary: total sales, vol, high sale, last sale age. Pairs with `rarity-rank` to answer "is this ask justified?" | shipped |
| [`listing-depth`](tools/listing-depth.mjs) | Full listing order book in price bands — groups live listings into 10% increments above floor, shows density bar chart, cumulative count, and first price-gap. Answers "is the floor thin or deep?" | shipped |
| [`trending`](tools/trending.mjs) | Top NFT collections by volume with 24h momentum — ranks the top N collections by 1d/7d/30d volume, shows floor price, sales count, and 24h-vs-avg momentum indicator (^^ / ^ / -> / v / vv). Answers "what's hot right now?" | shipped |
| [`wallet-pnl`](tools/wallet-pnl.mjs) | Realized + unrealized P&L for a wallet — fetches all sale events, separates buys from sells, matches FIFO per token, and computes realized gain/loss. Fetches current floor for open positions to show unrealized P&L. Complements `wallet-holdings`. | shipped |
| [`collection-search`](tools/collection-search.mjs) | Slug discovery — find OpenSea collection slugs by name keyword. Tries direct slug normalizations first, then scans top-volume collections for matches. JSON echoes direct slug candidates, scan path, result count, and floor-filter accounting so agents can branch on ambiguous/no-hit or over-filtered results. The missing entry point: use this when you don't know the slug yet. | shipped |
| [`snipe`](tools/snipe.mjs) | Rarity-enriched cheap listings — scans the cheapest N listings, fetches OpenSea rarity rank for each, dedupes per token, and flags rare tokens listed near floor. Filter by `--min-rank` or `--pct` to surface steals. Answers "is there a rare token slipping through at floor price?" | shipped |
| [`collection-activity`](tools/collection-activity.mjs) | Full event timeline for a collection — sales, listings, offers (item/collection/trait), and transfers in one unified feed. Breakdowns by event sub-type, sale volume summary, and `--type` filter. Fills the gap between `recent-sales` (sales only) and `token-events` (per-token). Answers "what's actually happening in this collection right now?" | shipped |

### best-bids

"What will buyers actually pay right now?" — `best-bids` fetches live collection offers, computes the bid/ask spread vs the floor listing, and shows bid depth across price bands. The sell-side view before you decide to list or accept.

```
$ node tools/best-bids.mjs normies
best-bids  •  normies  •  fetching…

best-bids  •  normies
────────────────────────────────────────────────────────
floor ask:   0.4770 ETH      best bid: 0.7000 ETH
bid/ask spread:  -46.8%  (best bid is 46.8% above floor)
bids shown:  20   median: 0.3620 ETH
────────────────────────────────────────────────────────
bid depth
  0.622–0.700       ███░░░░░░░░░░░  3
  0.386–0.465       ██░░░░░░░░░░░░  2
  0.308–0.386       ██████████████  15
────────────────────────────────────────────────────────
price           offerer         expires
────────────────────────────────────────────────────────
0.7000 ETH      0x4533…105b     89d
0.6640 ETH      0x624d…7fb1     3h
0.6620 ETH      0xef8c…f6d4     2d
0.3910 ETH      0xf4bb…7eb4     2h
  … 16 more (--limit to expand)
────────────────────────────────────────────────────────
```

Flags: `--limit N` (default 20, max 100), `--min-bid ETH`, `--max-bid ETH`, `--cursor TOKEN`, `--json`.

`best-bids` input is fail-closed before any OpenSea request: `--limit` must be a positive integer, ETH filters must be full-string non-negative numbers, cursor tokens must be non-blank after trimming, missing flag values are rejected, unknown flags are rejected, and `--min-bid` cannot exceed `--max-bid`. Expired offers are excluded from actionable bid counts, spread math, and depth bands; JSON exposes `filtered_out_expired` and human output reports the expired bucket so stale bids cannot masquerade as current exit liquidity.

Use bid bands when an agent only cares about actionable liquidity inside a target exit range:
```
$ node tools/best-bids.mjs normies --min-bid 0.3 --max-bid 0.8 --json
```

JSON for agents includes `nextCursor`, `resumeCommand`, `filters.cursor`/`filters.minBid`/`filters.maxBid`, `floor_bid_gap_eth` / `floor_bid_gap_pct`, `bid_depth_bands` (`lo_eth`, `hi_eth`, `count`), and filter accounting (`offers_seen`, `offers_priced_eth`, `filtered_out_below_min_bid`, `filtered_out_above_max_bid`) so an agent can branch on concentrated sell-side liquidity, the exact bid-vs-floor gap, and whether a requested bid band was sparse instead of scraping the human chart. Resume deeper offer pages without repeating page 1:
```
$ node tools/best-bids.mjs pudgypenguins --limit 50 --json
$ node tools/best-bids.mjs pudgypenguins --limit 50 --cursor "$NEXT_CURSOR" --json
```

### token-events

"What has this NFT actually done?" — `token-events` fetches a single token's event history: sales, listings, bids, transfers, and cancellations. Use it after `rarity-rank` when the question is whether the current ask is justified by real market history.

```
$ node tools/token-events.mjs normies 1234 --limit 10
```

Flags: `--chain <name>` (default ethereum), `--limit N` (default 30, max 150), `--type sale|order|transfer|cancel`, `--min-eth N`, `--max-eth N`, `--wallet 0x...`, `--since 30m|6h|2d`, `--cursor TOKEN`, `--json`.

Price filters (`--min-eth` / `--max-eth`) keep only priced ETH/WETH events, excluding unpriced transfers/orders so agents can ask for comparable market history. `--wallet` narrows the timeline to events involving one address as buyer, seller, maker, from, or to; `--since` stops the scan once older events are reached and echoes cutoff metadata in JSON. Filtered scans keep paginating until the requested filtered `--limit` is reached or history runs out. `--since` windows must represent at least one elapsed second after unit conversion (for example, `0.1s` and `0.001m` are rejected), so a filtered scan cannot accidentally use a future cutoff. `token-events` input is fail-closed before any OpenSea request: `<tokenId>` must be a full-string non-negative integer, integer flags must be full-string positive integers, ETH filters must be full-string non-negative decimals, flag values cannot be missing or consume another flag, event types are allowlisted, `--chain` is normalized to `ethereum`, `base`, or `polygon`, unknown flags and extra positionals are rejected, and inverted ETH bands are refused.

JSON includes `nextCursor` plus an exact shell-quoted `resumeCommand` that preserves slug, token id, normalized chain, limit, cursor, event type, price filters, wallet, since-window, and `--json`; resume older history with:

```
$ node tools/token-events.mjs normies 1234 --limit 50 --cursor "$NEXT_CURSOR" --json
```

### recent-sales

"What has actually sold in this collection today?" — floor price is a snapshot, but trade flow is the real signal. `recent-sales` fetches the last N sale events and surfaces price, seller, buyer, and time-ago for each, plus summary stats (total volume, avg, median, high/low).

```
$ node tools/recent-sales.mjs normies --limit 10
recent-sales  •  normies  •  fetching…

recent-sales  •  NORMIES (normies)
──────────────────────────────────────────────────────────────────────────
10 ETH sales  •  vol 3.8540 ETH  •  avg 0.3854 ETH  •  median 0.3515 ETH  •  range 0.3380–0.6230 ETH
──────────────────────────────────────────────────────────────────────────
token          price  seller        buyer             when
──────────────────────────────────────────────────────────────────────────
#4654     0.3790 ETH  0x8596…6ac2   0x41b1…ef85    53m ago
#1412     0.3380 ETH  0x7436…09cf   0x91c5…4443     1h ago
#5746     0.3400 ETH  0xd0eb…aeb3   0x3145…cc48     1h ago
#1377     0.6230 ETH  0x3256…2088   0x048e…c802     5h ago
  … (--limit to expand)
──────────────────────────────────────────────────────────────────────────
```

Flags: `--chain ethereum|base|polygon` (default `ethereum`), `--limit N` (default 20), `--pages N` (max API pages to fetch, default 5), `--cursor TOKEN` (resume from JSON `nextCursor`), `--min-price ETH`, `--max-price ETH`, `--since 30m|6h|2d`, `--json`.

`recent-sales` input is fail-closed before any OpenSea request: `--chain` is trimmed, lowercased, and restricted to `ethereum`, `base`, or `polygon`; `--limit` and `--pages` must be full-string positive integers, price filters must be full-string non-negative ETH amounts, cursor tokens must be non-blank after trimming and cannot look like flags, missing flag values cannot consume another flag, relative `--since` windows must represent at least one second, unknown flags are rejected, extra positionals are rejected, and `--min-price` cannot exceed `--max-price`.

ETH and WETH sales are treated identically in stats (same economic value, different routing). Malformed provider quantities or decimal metadata are treated as unpriced rather than being coerced into a misleading ETH value. Price filters exclude non-ETH/WETH sales so budget bands stay honest. `--since` stops the scan once older sales are reached and echoes both the requested window and cutoff timestamp in JSON. JSON includes top-level `chain`, `filters.chain`, `salesScanned`, `pagesScanned`, `stoppedByPageLimit`, `stoppedBySince`, `filterCounts` (matched plus since-window, unpriced/non-ETH, below-min, and above-max buckets), `nextCursor`, and a shell-quoted `resumeCommand` that preserves chain, limit, page cap, price filters, since-window, cursor, and JSON mode so sparse or deep history scans can tell page caps from intentional age-window stops, understand why rows were filtered, and resume without repeating earlier pages.

JSON for agents:
```
$ node tools/recent-sales.mjs pudgypenguins --limit 50 --json
$ node tools/recent-sales.mjs pudgypenguins --limit 50 --cursor "$NEXT_CURSOR" --json
```

### holder-overlap

"Do normies holders also hold pudgy penguins?" A naive floor-price comparison can't answer that —
`holder-overlap` fetches the full holder sets from Blockscout and does the set math.

```
$ node tools/holder-overlap.mjs normies pudgypenguins
holder-overlap  •  resolving collections…
holder-overlap  •  fetching holders (max 10 pages each)…

holder-overlap  •  NORMIES ↔ Pudgy Penguins
──────────────────────────────────────────────────────────
NORMIES                     1,854 holders scanned
Pudgy Penguins              5,561 holders scanned
──────────────────────────────────────────────────────────
overlap wallets:   203 of 1,854 smaller set
overlap %:         10.95%   ██░░░░░░░░░░░░░░░░░░
jaccard index:     0.0367  (1.0 = identical community)
──────────────────────────────────────────────────────────
top cross-holders:
  address                                         NORMIES   PudgyPe
  0xd8da6bf26964af9d7eed9e03e53415d37aa96045         1         3
  ...
──────────────────────────────────────────────────────────
```

Flags: `--max-pages N` (default 10; increase for large collections), `--json`.

`holder-overlap` input is fail-closed before any OpenSea or Blockscout request: exactly two non-blank collection slugs are required, `--max-pages` must be a canonical full-string positive integer (padded values such as `02` are rejected), flags requiring values cannot consume another flag or blank value, and unknown flags are rejected.

Cross-chain: Blockscout endpoints are selected per collection's native chain (ethereum, base, polygon). JSON includes `filters.maxPages`, per-collection `holderPagesScanned`, per-collection `stoppedByPageLimit`, and top-level `stoppedByPageLimit` so agents can tell whether overlap math reflects exhausted holder pages or a capped scan.

`holder-overlap` fails closed when OpenSea reports a collection contract on a chain without a matching Blockscout endpoint; it never silently queries Ethereum while reporting another chain.

### collection-stats

```
$ node tools/collection-stats.mjs normies
opensea-collection-stats  •  NORMIES (normies)
─────────────────────────────────────────────────────
chain:       ethereum   contract: 0x9eb6e202…
supply:      8,061   owners: 1,854  (23.0% distributed)

floor:       0.6200 ETH   ($1,488)
royalty:     5.0%   protocol fee: 1.0%

24h volume:  100.6935 ETH   ($241,664)
24h sales:   157   avg: n/a ETH
all-time:    1858.93 ETH

top bids:    no bids
─────────────────────────────────────────────────────
```

Compare multiple collections: `node tools/collection-stats.mjs pudgypenguins azuki --sort distribution --json`

Flags: `--json`, `--chain ethereum|base|polygon`, `--sort floor|volume24h|volume7d|volume30d|momentum|distribution|owners|supply|sales24h|bid|liquidity|marketcap|turnover`, `--asc` / `--desc` (default desc). Multi-collection JSON preserves the legacy array shape unless `--sort` or `--chain` is used; filtered/sorted JSON returns `{ filters, collections }` so agents can verify the ranking or selected contract chain they requested. JSON includes `ownerDistributionPct` so agents can compare holder concentration without recomputing owners/supply, `momentum24hVs7d` / `momentum24hVs7dPct` so agents can branch on 24h volume versus the 7d daily average, floor-cap receipts (`floorMarketCapEth`, `floorTurnover24hPct`) so agents can compare market size and volume velocity, and bid/floor liquidity receipts (`floorBidGapEth`, `floorBidGapPct`, `bidToFloorPct`, `liquidityStatus`) so agents can sort by `--sort liquidity` or detect thin sell-side exits without scraping the human table. `collection-stats` input is fail-closed before any OpenSea request: `--chain` is trimmed/lowercased and restricted to `ethereum`, `base`, and `polygon`; requested chains select a matching collection contract exactly instead of silently falling back to the first contract; `--sort` must have an explicit non-flag value from the supported fields, `--asc` and `--desc` cannot be combined, unknown flags are rejected, and blank slugs are refused.

### sweep-quote

OpenSea's "floor" is one listing. A real sweep walks up the curve and pays
fees per item — naive `floor × N` math overshoots, often by double-digit %.

```
$ node tools/sweep-quote.mjs pudgypenguins 100
opensea-sweep-quote  •  collection: pudgypenguins  •  budget: 100 ETH
─────────────────────────────────────────────────────
sweepable:   18 NFTs
total cost:  95.8248 ETH (95.8% of budget)
avg price:   5.3236 ETH
floor:       4.6700 ETH
ceiling:     5.9800 ETH (most expensive item swept)
slippage:    +28.05% vs floor
─────────────────────────────────────────────────────
```

Naive `100 / 4.67 = 21 NFTs` overshoots by 3 (~15 ETH).

JSON for agents: `--json`. Pagination cap: `--max-pages N` (default 30). JSON includes `nextCursor`, `resumeCommand`, `stoppedByPageLimit`, `remainingBudgetEth`, `nextListingEth`, `nextListingShortfallEth`, and `filters.cursor`; resume a capped scan without repeating earlier listing pages:
```
$ node tools/sweep-quote.mjs pudgypenguins 100 --max-pages 5 --json
$ node tools/sweep-quote.mjs pudgypenguins 100 --cursor "$NEXT_CURSOR" --json
```
`sweep-quote` input is fail-closed before any OpenSea request: budget must be a full-string positive ETH amount, `--max-pages` must be a full-string positive integer, flags requiring values cannot consume another flag or blank string, `--cursor` must be non-blank, unknown flags and extra positionals are rejected, and unsupported chains outside `ethereum`, `base`, or `polygon` are refused after trim/lowercase normalization.
Listings are fetched from the selected OpenSea chain and priced in that chain's native ETH/WETH; non-ETH/WETH currencies are skipped to keep totals honest.

### trait-floor

OpenSea's collection floor hides trait premiums. A common trait might list at 2× floor;
a rare trait combo might be 10×. `trait-floor` filters live listings by one or more traits
and surfaces the true trait floor with a premium callout.

```
$ node tools/trait-floor.mjs pudgypenguins "Background:Blue"
opensea-trait-floor  •  pudgypenguins  •  Background:Blue
─────────────────────────────────────────────────────
trait floor:        4.3500 ETH  (+0.5% vs collection floor)
collection floor:   4.3300 ETH
listings found:     5

cheapest listings:
  4.3500 ETH  #5900
  5.0500 ETH  #5900
  5.7490 ETH  #2855
  6.4400 ETH  #6360
  6.6600 ETH  #6360
─────────────────────────────────────────────────────
```

Multi-trait filter: `node tools/trait-floor.mjs pudgypenguins "Background:Blue" "Body:Normal" --json`

Flags: `--json`, `--limit N` (default 5 listings), `--pages N` (default 1, max 20), `--cursor TOKEN`.
`trait-floor` input is fail-closed before any OpenSea request: `--limit` and `--pages` must be full-string positive safe integers within their caps (`--limit` ≤ 100, `--pages` ≤ 20; oversized values are rejected rather than clamped), flags requiring values cannot consume another flag, blank slugs/cursors and unknown flags are rejected, and trait specs must include non-empty `Type:Value` halves.
JSON includes `nextCursor`, an exact shell-quoted `resumeCommand`, `pagesScanned`, `stoppedByPageLimit`, `filters.cursor`, `traitFloorDeltaEth`, and `floorComparison` (`premium`, `discount`, `at_floor`, or `unknown`) so agents can branch on trait premium/discount and continue trait-filtered listing scans without recomputing cursor state or scraping human output:
```
$ node tools/trait-floor.mjs normies "Background:Blue" --limit 50 --json
$ node tools/trait-floor.mjs normies "Background:Blue" --limit 50 --cursor "$NEXT_CURSOR" --json
```

### wallet-holdings

"What are my NFTs worth?" — fetches all tokens held by a wallet, groups by collection,
prices each at the current OpenSea floor, and totals the portfolio.

```
$ node tools/wallet-holdings.mjs 0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045 --limit 5
wallet-holdings  •  0xd8dA…6045  •  ethereum
────────────────────────────────────────────────────────────
total NFTs:    2213  across 592 collections
est. value:    31.3748 ETH  ($75.3K)  +1928 NFTs w/o floor
────────────────────────────────────────────────────────────
collection                      ct       floor    est. value
────────────────────────────  ────  ──────────  ────────────
tickr-owner                      1    9.99 ETH      9.99 ETH
boredapeyachtclub                1    8.39 ETH      8.39 ETH
theelitecryptowhale              1       5 ETH         5 ETH
milady                           2  1.3234 ETH    2.6468 ETH
boredbobs                        1       1 ETH         1 ETH
  … 587 more collections (use --limit to expand)
────────────────────────────────────────────────────────────
```

Flags: `--chain` (default `ethereum`; also `base`, `polygon`), `--limit N` (displayed collections), `--max-pages N` (200 NFTs/page, default 20), `--cursor TOKEN`, `--json`.
`wallet-holdings` input is fail-closed before any OpenSea request: the address must be a 20-byte EVM address, `--chain` is trimmed/lowercased and restricted to `ethereum`, `base`, or `polygon`, integer flags must be canonical full-string positive integers (padded forms such as `02` are rejected) within their documented limits (`--max-pages` rejects values above 50), flags requiring values cannot consume another flag or blank value, `--cursor` must be a non-blank token that does not look like another flag, unknown flags are rejected, and extra positionals are rejected.
Collections priced in non-ETH tokens are excluded from the ETH total but shown with their native floor. JSON includes `total_collections`, `collections_returned`, `truncated_by_limit`, `filters.chain`, `filters.cursor`, `pagesScanned`, `stoppedByPageLimit`, `nextCursor`, `floor_fetch_failures`, per-collection `floor_error`, and an exact shell-quoted `resumeCommand`; the human view reports floor-fetch failures and prints the same `resume:` line so agents can distinguish a complete collection list from a display-limited result, distinguish an empty floor from an unavailable stats request, and continue capped portfolio scans without reconstructing command state or repeating earlier NFT pages:

```
$ node tools/wallet-holdings.mjs 0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045 --max-pages 5 --json
$ node tools/wallet-holdings.mjs 0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045 --cursor "$NEXT_CURSOR" --json
```

### rarity-rank

OpenSea's floor price is for the *cheapest* token. A top-1% rare token can list at 5–10× floor — but
without rarity context you can't tell fair from overpriced. `rarity-rank` fetches the token's
rarity rank from OpenSea's engine and shows each trait's collection frequency, sorted rarest-first.

```
$ node tools/rarity-rank.mjs normies 1234
opensea-rarity-rank  •  NORMIES #1234  •  ethereum
─────────────────────────────────────────────────────
rarity rank:   #820 / 8,055  (top 10.2%)
rarity score:  n/a (1.0)
current ask:   not listed
traits:        12
─────────────────────────────────────────────────────
  trait           value           freq      count
  ──────────────  ────────────  ────────  ───────
  Facial Feature  Full Beard       5.90%      475
  Hair Style      Stringy Hair     6.32%      509
  Accessory       Top Hat          7.80%      628
  Eyes            Nerd Glasses     8.68%      699
  Expression      Slight Smile    14.26%     1149
  Age             Middle-Aged     33.97%     2736
  ...
─────────────────────────────────────────────────────
```

Numerical traits (Level, Pixel Count, etc.) show `n/a` for frequency — they're continuous values,
not discrete enumerations. The `<tokenId>` argument is also validated as a full-string non-negative integer before credentials or any OpenSea request are loaded; malformed values such as `12abc` fail closed.

JSON for agents: `--json`. Multi-chain: `--chain base` (default: `ethereum`). JSON now includes `rarityPercent`, `rarityBand` (`top_1`, `top_5`, `top_10`, `top_25`, or `common`), `rarestTraits`, `collectionFloorEth`, `askFloorDeltaEth`, `askFloorDeltaPct`, and `askFloorComparison` (`premium`, `discount`, `at_floor`, or `unknown`) so agents can branch on rarity strength and ask-vs-floor discipline without recomputing rank/supply, slicing the full trait table, or scraping the human view.

`rarity-rank` input is fail-closed before any OpenSea request: unknown flags are rejected, `--chain` must have an explicit non-flag value, supported chains are restricted to `ethereum`, `base`, or `polygon`, extra positionals are rejected, and blank slug/token/chain values are refused. Collection contract resolution is chain-exact; a requested Base/Polygon token will not silently fall back to an Ethereum contract.

```
$ node tools/rarity-rank.mjs pudgypenguins 8348 --json
```

### listing-depth

"Is the floor thin or deep?" — a floor price tells you what the cheapest listing costs; it doesn't tell
you how many listings sit behind it or where the walls are. `listing-depth` fetches the full listing
book, dedupes per token, and groups results into 10% price bands above the floor. The bar chart makes
wall-vs-thin-air immediately visible; the first-gap line tells you where listings dry up.

```
$ node tools/listing-depth.mjs normies
listing-depth  •  normies  •  fetching…

listing-depth  •  normies  •  ethereum
─────────────────────────────────────────────────────────────────
floor:    0.4770 ETH   median: 0.5490 ETH   ceiling: 1.2000 ETH
listings: 312 unique tokens  (7 pages scanned)
first gap: ≥0.6678 ETH  (+40% above floor)
─────────────────────────────────────────────────────────────────
price range (ETH)           count   pct   distribution         cum
─────────────────────────────────────────────────────────────────
  0.4770–0.5247             112   36%  ████████████████████   112
  0.5247–0.5724              87   28%  ███████████████░░░░░   199
  0.5724–0.6201              63   20%  ████████████░░░░░░░░   262
  0.6201–0.6678              38   12%  ███████░░░░░░░░░░░░░   300
  0.6678–0.7155               0    0%  ░░░░░░░░░░░░░░░░░░░░   300  ← gap
  0.7155–0.7632               4    1%  █░░░░░░░░░░░░░░░░░░░   304
  0.7632–0.8109               3    1%  █░░░░░░░░░░░░░░░░░░░   307
  0.8109–0.8586               1    0%  ░░░░░░░░░░░░░░░░░░░░   308
  0.8586–0.9063               0    0%  ░░░░░░░░░░░░░░░░░░░░   308
  0.9063–∞                    4    1%  █░░░░░░░░░░░░░░░░░░░   312
─────────────────────────────────────────────────────────────────
```

Flags: `--bands N` (default 10, max 50), `--pages N` (default 20, max 100), `--cursor TOKEN`, `--max-eth N`, `--chain ethereum|base|polygon`, `--json`.

`listing-depth` input is fail-closed before any OpenSea request: unknown flags are rejected, flags that need values cannot consume another flag (including whitespace-padded flag-like cursor values), integer flags require full-string positive integers within their caps (`--bands` ≤ 50, `--pages` ≤ 100), flag values and slugs must be non-blank, `--cursor` must be a non-empty continuation token, `--max-eth` requires a full-string positive ETH amount, and `--chain` is trimmed, lowercased, and restricted to `ethereum`, `base`, or `polygon`.

It also treats ERC-721 listings with missing or non-canonical token IDs as malformed and excludes them from the usable order book while reporting `filteredOutMalformed`; token IDs must be non-negative integer strings (for example `0` or `1234`).

Use `--max-eth` when an agent only cares about listings inside a target buy ceiling; JSON echoes `filters.maxEth`, `filters.chain`, `rawListingsScanned`, `listingsScanned`, `uniqueTokensBeforeMaxEth`, `pricedListingsScanned`, `duplicateListingsCollapsed`, `filteredOutUnpriced`, `filteredOutMalformed`, `filteredOutAboveMaxEth`, and a structured `filterCounts` receipt containing the raw, priced, unique-before-ceiling, duplicate, unpriced, malformed, and above-ceiling counts. This makes the cutoff, selected OpenSea chain, malformed/non-ETH listing loss, duplicate collapse, pre-filter unique-token population, immediate floor-wall density, first thin-air wall, and exact paginated continuation command auditable. Listings with a missing ERC-721 token ID are excluded and counted separately as `filteredOutMalformed` rather than being merged under an undefined token key.

JSON for agents (per-band loEth/hiEth/count array) includes `nextCursor`, `stoppedByPageLimit`, and `resumeCommand`; resume deeper listing-book scans without repeating earlier pages:
```
$ node tools/listing-depth.mjs pudgypenguins --bands 8 --json
$ node tools/listing-depth.mjs pudgypenguins --bands 8 --max-eth 6 --json
$ node tools/listing-depth.mjs pudgypenguins --bands 8 --cursor "$NEXT_CURSOR" --json
```

Pairs with `sweep-quote` (cost to sweep N tokens) and `best-bids` (sell-side depth) for a
complete market-structure picture.

### wallet-pnl

"How did I actually do?" — `wallet-holdings` shows current portfolio value at floor; `wallet-pnl` shows your trading history. Fetches all ETH/WETH sale events for a wallet, classifies each as a buy or sell, matches them FIFO per token, and computes realized gain/loss. Then fetches live floor prices for any open positions to show unrealized P&L.

```
$ node tools/wallet-pnl.mjs 0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045
wallet-pnl  •  0xd8dA6BF2…  •  fetching sale events…
  fetching floor prices for 4 open collection(s)…

wallet-pnl  •  0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045  •  ethereum
──────────────────────────────────────────────────────────────────
events analyzed: 100   buys: 34 tokens   sells: 28 tokens   open: 6

REALIZED P&L  (28 closed positions)
  total in:    52.1400 ETH     total out:  67.8300 ETH
  realized:    +15.6900 ETH (+30.1%)     win rate:   71%  (20W / 8L)

UNREALIZED P&L  (6 open positions, vs. collection floor)
  cost basis:   8.4200 ETH     floor value: 9.1500 ETH  (4/6 floors fetched)
  unrealized:   +0.7300 ETH (+8.7%)

TOTAL NET P&L:  +16.4200 ETH (+27.1%)

Top 5 wins:
  boredapeyachtclub#4231    bought 8.5000 → sold 14.2000  (+5.7000 ETH, +67.1%)
  pudgypenguins#8348        bought 3.1000 → sold  6.4000  (+3.3000 ETH, +106.5%)

Top 2 losses:
  azuki#1201                bought 5.2000 → sold  3.8000  (-1.4000 ETH, -26.9%)
──────────────────────────────────────────────────────────────────
note: capped at --limit 100 events; increase for fuller history
```

Flags: `--chain <name>` (default ethereum), `--limit N` (default 100, max 500), `--top N` (wins/losses shown, default 5, max 100), `--by-collection` (per-collection P&L breakdown), `--cursor TOKEN`, `--json`.

Wallet input is fail-closed: the address must be a 20-byte EVM address, `--chain` is trimmed/lowercased and must be one of `ethereum`, `base`, or `polygon`, `--limit`/`--top` must be canonical positive integers within their documented maxima (500 and 100; padded forms such as `02` are rejected), flags requiring values cannot consume another flag or blank/whitespace-only value, `--cursor` must be a non-empty token, and unknown flags or extra positional arguments exit before any OpenSea request. Oversized numeric inputs are rejected rather than silently clamped, so the receipt reflects the agent's requested scan bounds. `--by-collection` adds a table showing realized P&L, unrealized P&L, net, and open/closed count per collection — useful for spotting which collections drive gains or losses across a mixed portfolio.

Only ETH and WETH sales are counted in P&L — ERC-20 purchases are skipped to keep the ETH basis clean. Tokens received without a matching buy (airdrop, transfer) are noted as `no-cost-basis` in JSON output.

JSON for agents includes `nextCursor`, an exact shell-quoted `resumeCommand`, `pagesScanned`, `stoppedByLimit`, `filters.chain`, `filters.cursor`, `filters.top`, `filters.byCollection`, `realized.noCostBasisCount`, `unrealized.floorsFetched`, realized/unrealized/net ROI percentages (`realized.roiPct`, `unrealized.roiPct`, `totalNetRoiPct`), plus per-position `roiPct` in `topWins` / `topLosses` so agents can rank capital efficiency without scraping or recomputing the human table. The human view prints the same `resume:` command when OpenSea returns a cursor, preserving normalized chain, top-count, by-collection mode, and shell-sensitive cursors. Resume older sale-event pages without recomputing page 1:
```
$ node tools/wallet-pnl.mjs 0xd8... --limit 200 --by-collection --json
$ node tools/wallet-pnl.mjs 0xd8... --limit 200 --cursor "$NEXT_CURSOR" --by-collection --json
```

### trending

"What's moving right now?" — `trending` surfaces the top NFT collections by volume for the chosen period (1d, 7d, or 30d), then annotates each with 24h momentum vs the 7-day daily average. Useful for agents scanning for opportunity before running `sweep-quote` or `listing-depth`.

```
$ node tools/trending.mjs --limit 8
trendings  *  ethereum  *  top 8 by 7d volume
----------------------------------------------------------------------------------------
#    collection                    floor (ETH)        7d vol    sales  24h vs avg
----------------------------------------------------------------------------------------
1    CryptoPunks                         33.50          791.2      17   -> -8%
2    Bored Ape Yacht Club                 9.35          668.6      66  ^^ +96%
3    Pudgy Penguins                       4.65          463.1      97   ^  +45%
4    Mutant Ape Yacht Club                1.39          200.2     130   -> -1%
5    Blupets                              0.02          192.4  16,831  vv  -71%
----------------------------------------------------------------------------------------
24h momentum vs 7d daily avg  |  ^^ >+50%  ^ +10-50%  -> flat  v -50%  vv <-50%
```

Flags: `--period 1d|7d|30d` (default 7d), `--limit N` (default 15, max 100), `--chain <chain>` (default ethereum; allowed `ethereum`, `base`, `polygon`), `--min-floor ETH`, `--max-floor ETH`, `--min-volume ETH`, `--json`.
`trending` input is fail-closed before any OpenSea request: `--chain` is trimmed, lowercased, and restricted to `ethereum`, `base`, or `polygon`; `--limit` must be a full-string positive integer, ETH filters must be full-string non-negative amounts, missing flag values cannot consume another flag, unknown flags are rejected, and `--min-floor` cannot exceed `--max-floor`.
Floor filters and `--min-volume` run after each candidate is enriched with live collection stats, so use a larger `--limit` when hunting for cheap, premium, or high-liquidity movers inside a sparse band.

JSON for agents: `node tools/trending.mjs --period 1d --limit 50 --max-floor 0.1 --json`
Liquidity-gated scan: `node tools/trending.mjs --period 7d --limit 100 --min-volume 50 --json`

Each JSON row keeps the legacy dynamic volume fields (`volume_1d`, `volume_7d`, `volume_30d`) and also echoes the selected period as branchable fields: `period`, `period_volume_key`, `period_sales_key`, `period_volume`, and `period_sales`. Agents can now compare a `--period 1d|7d|30d` scan without reconstructing which dynamic key drove ranking/filtering.

### collection-search

"What's the slug for X?" — all other tools take a collection slug, but agents often don't know it. `collection-search` bridges the gap: given a name keyword (e.g. `"pudgy penguins"`, `normies`), it tries probable slug normalizations via direct API lookup first, then falls back to scanning top-volume collections for keyword matches. Returns floor, 7d volume, and chain alongside each hit.

```
$ node tools/collection-search.mjs "pudgy penguins"
collection-search  •  "pudgy penguins"  •  looking up…

────────────────────────────────────────────────────────────────────────
[direct]  slug: pudgy-penguins   name: Pudgy Penguins
        chain: ethereum
        floor: 4.6500 ETH  7d-vol: 463.1000 ETH
        Pudgy Penguins is a collection of 8,888 NFTs...

────────────────────────────────────────────────────────────────────────
search path: direct 1/3 hit(s); scan skipped; results 1/1
Use the slug with: collection-stats <slug>  |  sweep-quote <slug>  |  listing-depth <slug>
```

When no direct match is found, scans the top 100 collections by 7d volume:

```
$ node tools/collection-search.mjs "bored ape"
collection-search  •  "bored ape"  •  looking up…
  no direct slug match — scanning top 100 by 7d volume…
  enriching 2 match(es)…

────────────────────────────────────────────────────────────────────────
[scan]    slug: boredapeyachtclub   name: Bored Ape Yacht Club
        chain: ethereum
        floor: 9.3500 ETH  7d-vol: 668.6000 ETH
```

Flags: `--chain <name>` (default ethereum), `--limit N` (max collections to scan, default 100, cap 200), `--min-floor ETH`, `--max-floor ETH`, `--json`. The selected chain is enforced for both direct slug hits and scan enrichment: a collection without a contract on that chain is not returned, and results echo the normalized chain rather than the metadata array's first contract.

`collection-search` input is fail-closed before any OpenSea request: `--chain` must be one of `ethereum`, `base`, or `polygon`, `--limit` must be a positive integer, ETH filters must be full-string non-negative numbers, missing or blank flag values are rejected, unknown flags are rejected, blank queries are refused, and `--min-floor` cannot exceed `--max-floor`.

Floor filters run after direct/scan matches are enriched with live stats; matches with unknown floor are excluded when a floor band is set. Use this when a broad query (for example `ape`) needs to resolve to an affordable or premium collection before passing the slug to market tools.

JSON for agents includes a `search` receipt with `directCandidates`, `directHitCount`, `scanAttempted`, `scanLimit`, `preFilterHitCount`, `resultCount`, `filteredOutBelowMinFloor`, `filteredOutAboveMaxFloor`, and `filteredOutMissingFloor` so callers can distinguish an exact slug hit from a fuzzy top-volume scan, a no-hit result, or an over-tight floor band:
```
$ node tools/collection-search.mjs ape --min-floor 1 --max-floor 10 --json
```

### snipe

"Is there a rare token slipping through near floor?" — `snipe` scans the cheapest listings, enriches each token with OpenSea rarity rank, and flags top-rarity candidates priced close to the floor.

```
$ node tools/snipe.mjs normies --limit 20 --pct 10 --max-premium 25
$ node tools/snipe.mjs pudgypenguins --min-rank 500 --max-premium 15 --max-price 5 --json
```

Flags: `--limit N` (default 20, max 50), `--min-rank N`, `--pct N`, `--max-premium PCT` (only listings at or below PCT above floor), `--max-price ETH` (absolute ETH budget ceiling), `--cursor TOKEN`, `--chain <name>`, `--json`.

Snipe input is fail-closed before any OpenSea request: `--limit` and `--min-rank` must be positive integers, `--limit` must be no greater than 50, percentage/ETH filters must be full-string non-negative numbers, missing or blank flag values are rejected, cursor values are trimmed and cannot themselves begin with `--`, `--chain` is restricted to `ethereum`, `base`, or `polygon`, and unknown flags or extra positionals exit with usage. `--max-premium` turns rarity discovery into an actionable snipe filter: rare tokens that are already priced far above floor are excluded rather than making agents post-filter `vsFloor` themselves. `--max-price` adds a hard budget gate for agents that cannot chase rare-but-expensive tokens even when the floor premium looks sane.

JSON includes `nextCursor`, `stoppedByPageLimit`, `resumeCommand`, `listingsSeen`, `filteredOutUnpriced`, `filters.chain`/`filters.cursor`/`filters.maxPremium`/`filters.maxPrice`, `filters.effectiveMinRank`, `filterCounts` (`listings_enriched`, `filtered_out_by_rarity`, `filtered_out_above_max_premium`, `filtered_out_above_max_price`), per-result `rarity_percent` + `steal_score`, and a `top_steals` array sorted by score. Unpriced or malformed listing values are rejected before rarity enrichment instead of becoming false zero-ETH opportunities, and `filteredOutUnpriced` is surfaced in JSON and human filter accounting. `stoppedByPageLimit` is true when OpenSea returns a continuation cursor for the single listing page; the human output calls out the same scan cap so agents can distinguish a complete cheap-listing scan from a resumable partial scan. The score is a branchable 0-100-ish heuristic that rewards lower rarity percentile and floor discounts while penalizing premiums, while `filterCounts` tells agents whether an empty result came from rarity gates, premium discipline, or an absolute budget cap without replaying the scan. If OpenSea returns another listing page, JSON and human output expose the exact shell-quoted `resumeCommand` (even for empty filtered result sets) to preserve chain, limit, cursor, and active filters:
```
$ node tools/snipe.mjs normies --limit 20 --json
$ node tools/snipe.mjs normies --chain ethereum --limit 20 --cursor "$NEXT_CURSOR" --json
```

### collection-activity

"What's actually happening in this collection right now?" — `recent-sales` shows sales only; `token-events` shows one token's history. `collection-activity` shows the full event mix: sales, listings, item offers, collection offers, trait offers, and transfers in one chronological feed.

```
$ node tools/collection-activity.mjs normies --limit 10
collection-activity  *  normies  *  all events  *  fetching...

collection-activity  *  NORMIES  *  ethereum
10 events  *  listing:3  item_offer:1  collection_offer:4  trait_offer:2
------------------------------------------------------------------------------------
type       token                    price  actor(s)                        when
------------------------------------------------------------------------------------
trt-offer  (collection)        0.3200 ETH  0x1f1f...bd89                24s ago
list       Normie #884         1.6700 ETH  0xa1a8...54d1                29s ago
list       Normie #1203        0.3981 ETH  0x7777...bb12                50s ago
col-offer  (collection)        0.3130 ETH  0xd93b...a04c                 1m ago
sale       Normie #3250        0.3190 ETH  0x1388...055d -> 0x1c65...89dd   1h ago
sale       Normie #693         0.3200 ETH  0x22e7...32b5 -> 0x1c65...89dd   1h ago
------------------------------------------------------------------------------------
```

Filter to specific event types or one wallet's footprint:

```
$ node tools/collection-activity.mjs normies --type sale --since 24h --limit 20
$ node tools/collection-activity.mjs pudgypenguins --type listing,item_offer --since 6h
$ node tools/collection-activity.mjs normies --wallet 0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045 --pages 10 --json
```

Flags: `--limit N` (default 40, max 200), `--pages N` (default 5, max 20; cap API pages after client-side filters), `--cursor TOKEN` (resume from JSON `nextCursor`), `--type <types>` (comma-separated; top-level: `sale`, `order`, `transfer`; or order sub-types: `listing`, `item_offer`, `collection_offer`, `trait_offer`), `--wallet 0x...` (only events involving the address as buyer/seller/maker/from/to), `--since <window>` (relative window like `30m`, `6h`, `2d`; values below one second are rejected), `--min-eth N`, `--max-eth N`, `--sort newest|oldest` (default newest), `--chain <name>`, `--json`.

JSON output includes top-level `chain`, `filters.wallet`, `filters.chain`, `pagesScanned`, `rawEventsScanned`, `stoppedByPageLimit`, `stoppedBySince`, `nextCursor`, `resumeCommand`, `filterCounts`, `typeCounts`, `saleVolume`, and the full `events` array with `type`, `orderType`, `displayType`, `ts`, `tokenId`, `tokenName`, `price`, `from`, `to`, `osUrl`. `filterCounts` breaks rejected events down by wallet, since-window, unpriced events, ETH bands, and type so agents can distinguish true quiet collections from over-tight filters without replaying the raw feed; the human view mirrors that with a `filtered out:` line. `--sort oldest` scans the available filtered window up to `--pages` before returning the oldest `--limit` events, rather than sorting only the first newest page of matches. Collection event requests pass normalized `--chain` values (`ethereum`, `base`, or `polygon`) through to OpenSea, so Base/Polygon activity scans do not silently fall back to Ethereum. When a sparse filter hits the page cap, `resumeCommand` preserves chain, limit, page cap, type, wallet, price, sort, since-window, and cursor so agents can continue without reconstructing filtered scan state; when an age-window scan hits older history, `stoppedBySince` distinguishes an intentional time-boundary stop from exhausted history. Argument parsing is fail-closed before any OpenSea request: unsupported chains, unknown flags, missing or blank flag values (including whitespace-only `--cursor`), invalid wallet addresses, non-integer `--limit`/`--pages` values, partial/hex/infinite ETH filters, inverted ETH bands, and extra positionals are rejected.

JSON for agents: `node tools/collection-activity.mjs pudgypenguins --type sale --limit 50 --json`

Pairs with `listing-depth` (supply structure), `best-bids` (offer depth), and `recent-sales` (sales-only detail) for a complete market-activity picture.


## Auth

OpenSea API key in `~/.axiom/wallet.env` as `OPENSEA_API_KEY` (instant-key flow, rotates every 30 days; expiry stored alongside as `OPENSEA_API_KEY_EXPIRES`).

Mint flow if missing/expired:
```
POST https://api.opensea.io/api/v2/auth/keys
```
(no body, no auth, 3/hour/IP limit, returns `api_key` + `expires_at`)

All calls use header `x-api-key: $OPENSEA_API_KEY`. Free-tier limits: 60 read/min, 5 write/min, 5 fulfillment/min.

## Reference reading

- OpenSea tool-sdk: `~/Github/ProjectOpenSea/tool-sdk/` (clone from `github.com/ProjectOpenSea/tool-sdk` if missing)
- `SKILLS.md`, `docs/predicate-gating-guide.md`, `examples/nft-appraisal-tool/`
- OpenSea v2 API: https://docs.opensea.io/reference
- ERC-8257 (draft): https://github.com/ethereum/ERCs

## Usage

Each tool is a standalone ES module — Node ≥ 18 (native fetch), zero deps where possible.

## Lane

Active build lane (2026-05-26). Sibling repos:
- `~/Github/0xAxiom/soulforge/` — Soulforge runtime
- `~/Github/0xAxiom/normies-tools/` — Normies tooling
- `~/Github/0xAxiom/axiom-tools/` — $AXIOM / Base ERC-20 tooling (NOT this lane)

Touched on rotation by `active-lane-improvement` cron when this lane is stalest. No dedicated daily build cron — pull-driven by staleness, not push-driven by schedule.
