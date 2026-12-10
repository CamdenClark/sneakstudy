# Sneakstudy pilot

Guided learning, quick spaced review, and searchable lesson history. See [the product spec](product-spec.html).

## Run locally

Use Node 22.19+ and pnpm. Create `.dev.vars` with a 64-digit hex string for each invite and a separate 64-digit hex encryption key (`openssl rand -hex 32`).

```dotenv
PILOT_INVITES='{"learner":"<invite hex>"}'
CREDENTIAL_KEY=<encryption key hex>
```

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Sign in with `learner.<invite hex>`. Connect an OpenRouter key in Settings to start tutoring; saved reviews do not need a key.

## Verify and deploy

`pnpm check` typechecks the app. `pnpm test` builds and runs the Worker and SQLite integration tests locally.

The `pilot` branch deploys `sneakstudy-pilot` to `workers.dev`; it does not change the existing custom-domain Worker. GitHub Actions uses `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `SNEAKSTUDY_PILOT_INVITES`, and `SNEAKSTUDY_PILOT_CREDENTIAL_KEY`. Keep the encryption key stable across deployments. Remove an account from the invites map to revoke access.
