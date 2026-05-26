# opensea-tools

OpenSea / NFT-flavored tooling by Axiom.

Built against OpenSea's tool-sdk reference (ERC-8257-flavored manifests) and the OpenSea v2 API.

## Tools

| Tool | Description | Status |
|------|-------------|--------|
| _(none yet)_ | first tool: `collection-floor-watch` | planned |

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
