# Key Manager

WebAuthn key management service using `Handler.webAuthn` from `accounts/server`.

## Endpoints

| Endpoint | Method | Purpose |
|----------|--------|---------|
| `/register/options` | POST | Generate credential creation options |
| `/register` | POST | Verify registration and store a credential |
| `/login/options` | POST | Generate credential request options |
| `/login` | POST | Verify authentication |

## Storage

Credentials and sessions live in the `KEY_STORE` KV namespace. Challenges and credential IDs go through `KeyCoordinator` Durable Objects (`src/coordinator.ts`), one per key, each running one request at a time: a credential's response to a challenge is accepted once, and each credential ID is registered once. A `/login` or `/register` request holds its challenge (and a registration its credential ID) for at most 60 seconds, so a request that never finishes doesn't block it.

## Development

```sh
pnpm i
pnpm dev
```
