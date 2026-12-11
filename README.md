# Sneakstudy pilot

Guided learning, quick spaced review, and searchable lesson history. See [the product spec](product-spec.html).

## Run locally

Use Node 22.19+ and pnpm. Local development does not bypass Cloudflare Access; use `pnpm test` to exercise authenticated flows with signed test JWTs.

```sh
pnpm install --frozen-lockfile
pnpm dev
```

On the deployed pilot, sign in with the Cloudflare Access email code. Choose **Connect OpenRouter** in Settings to authorize through OAuth PKCE. Saved reviews do not need a connection.

## Verify and deploy

`pnpm check` typechecks the app. `pnpm test` builds and runs the Worker and SQLite integration tests locally.

The `pilot` branch deploys `sneakstudy-pilot` to `workers.dev`; it does not change the existing custom-domain Worker. Protect the pilot hostname with a Cloudflare Access application that allows one email via One-time PIN. Set GitHub variables `SNEAKSTUDY_ACCESS_ISSUER` (full team URL) and `SNEAKSTUDY_ACCESS_AUDIENCE` (application AUD tag). Set `SNEAKSTUDY_ACCESS_EMAIL` as a GitHub secret to match the policy. GitHub Actions also uses `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, and `SNEAKSTUDY_PILOT_CREDENTIAL_KEY`. Keep the encryption key stable across deployments.
