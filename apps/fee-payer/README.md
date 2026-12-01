# Fee Payer Service

A Cloudflare Worker that provides fee sponsorship for Tempo transactions.

```bash
cp .env.example .env  # Copy example environment variables
pnpm install          # Install dependencies
pnpm dev              # Start development server
pnpm dev:playground   # Start playground
```

## Testing

```bash
pnpm test                            # Run integration tests (requires Docker)
TEMPO_ENV=moderato pnpm test         # Run tests against moderato (42431)
```

Tests use Cloudflare's [vitest-pool-workers](https://developers.cloudflare.com/workers/testing/vitest-integration/) to run the Worker in a local Miniflare environment.

**Transaction sponsorship tests** require a local Tempo node. The test setup automatically starts a Tempo container via [Prool](https://github.com/wevm/prool) when Docker is running. No manual setup is required - the sponsor account is derived from a deterministic test mnemonic and is pre-funded on localnet.

Environment variables:
- `TEMPO_ENV` - `localnet` (default), `moderato`, or `devnet` (`testnet` is accepted as a backwards-compatible alias of `moderato`)
- `TEMPO_TAG` - Docker image tag for localnet (default: `latest`)
- `TEMPO_RPC_AUTH` - optional Tempo RPC Basic Auth credentials in `client_id:api_key` format; configure production values as a Cloudflare secret

Production secrets such as `TEMPO_RPC_AUTH` are managed in the Cloudflare Deploy Broker dashboard (https://cf.tehq.net/, Workers tab), and every deploy keeps them. Pushes to `main` deploy `fee-payer-moderato` and `fee-payer-mainnet` through the broker, which accepts only builds that match their entries in [`cloudflare-deploy-policies`](https://github.com/tempoxyz/cloudflare-deploy-policies/blob/main/policies/tempoxyz/tempo-apps.yaml).

## API

| Method | Route | Params |
|--------|-------|--------|
| GET | `/usage` | - optional: `blockTimestampFrom` (epoch seconds)<br>- optional: `blockTimestampTo` (epoch seconds) |
| GET | `/llms.txt`, `/llms-full.txt` | None. Overview and full reference for LLMs, rendered from the routes and `src/lib/llms` |
| POST | `*` | JSON-RPC request body for fee sponsorship. Mainnet requests require an API key in the path (`/tp_...`); testnet requests may use `/` anonymously.<br>Supported sponsorship methods: `eth_signRawTransaction`, `eth_sendRawTransactionSync` (other JSON-RPC methods may be proxied, e.g. `eth_chainId`) |
