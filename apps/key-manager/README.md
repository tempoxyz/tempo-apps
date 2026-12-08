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

Credentials and sessions live in the `KEY_STORE` KV namespace. Challenges and credential IDs go through the `KeyCoordinator` Durable Object (`src/coordinator.ts`), which runs one request at a time: each challenge is accepted once, and each credential ID is registered once.

## Development

```sh
pnpm i
pnpm dev
```
