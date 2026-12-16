# Overview

[![Deploy to Cloudflare Workers](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Capgo/hono-r2-tus-uploader)

tus-server provides an implementation of the [TUS protocol](https://tus.io) for resumable uploads built on [cloudflare workers](https://www.cloudflare.com/products/workers/) and [R2](https://www.cloudflare.com/products/r2/). 

![Demo TUS](files/demo_tus.png)

# Building
You'll need [Bun.sh]([https://nodejs.org/](https://bun.sh/)). (The code is in TS, it remove the need to transpile, You can use Nodejs with --experimental-strip-types and npm)

To install dependencies,
```
bun install
```

In order to deploy to cloudflare or use non-local dev mode, use the [`wrangler`](https://developers.cloudflare.com/workers/wrangler/install-and-update/) utility. Follow those instructions to authenticate with your cloudflare account.

# Testing

All routes (upload and download) require the `Authorization` header to match the `AUTH_TOKEN` secret. When `AUTH_TOKEN` is not set, every request is rejected.

For local dev, create a `.dev.vars` file (git ignored) with `AUTH_TOKEN=<your local token>`, then paste the same value in the demo's "Auth token" field. The demo sends it as the `Authorization` header. Plain download links in the demo (anchor and video) cannot send that header, so they return 401.


To run a dev server you can interact with over localhost with local wrangler
```
bun run start:server
```

Open another shell and run: 
```
bun run start:demo
```

# Deploying

## Notes

Change the auth system, to implement your own current one works with a shared secret, that is used in tus-server and tus-resumable-upload-js


## One time setup
1. Create an R2 bucket and update the binding in `wrangler.toml`
2. Change the auth system to your needs
3. Set the shared secret for each environment you deploy: `bunx wrangler secret put AUTH_TOKEN -e <staging|production>` (drop `-e` if you deploy without environments)
4. Deploy with wrangler

```
bunx wrangler deploy -e <staging|production>
```

## Migrating an existing deployment

Older versions set `AUTH_TOKEN` as a plaintext variable under `[vars]`. Cloudflare refuses a secret with the same binding name while that variable exists, so the secret cannot be added before the variable is gone. For each environment:

1. Deploy this version first. `wrangler.toml` no longer defines `AUTH_TOKEN`, so the deploy removes the plaintext variable. From that deploy until step 2 finishes, every upload request is rejected with 401, because the Worker fails closed without a token. Do it in a quiet window and run step 2 right after.
2. Set the secret: `bunx wrangler secret put AUTH_TOKEN -e <staging|production>`. It applies without another deploy, and requests are accepted again.
3. Check that `bunx wrangler secret list -e <staging|production>` shows `AUTH_TOKEN` and that the dashboard no longer lists it under Variables.

If the old variable was also added by hand in the Cloudflare dashboard, delete it there before step 2.

Clients keep sending the same `Authorization` value. Use a new value in step 2 if the old one was ever committed, then update the clients.

# License

Copyright 2024 Capgo, Digital shift OU

Licensed under the [AGPLv3](LICENSE)

# Credit

This is a hard fork of https://github.com/signalapp/tus-server/blob/main/README.md

Rewrited to work in the [Capgo (live update for CapacitorJS apps)](https://capgo.app) tech stack, and in frontend

