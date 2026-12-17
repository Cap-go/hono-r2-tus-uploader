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

For local dev, create a `.dev.vars` file (git ignored) with `AUTH_TOKEN=<your local token>`, then paste the same value in the demo's "Auth token" field. The demo sends it as the `Authorization` header. The demo refuses endpoints that are neither https nor localhost, and its download button fetches the file with the header. The camera stream demo has the same token field. Plain links and video tags cannot send the header, so they return 401.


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
3. Set the shared secret: `bunx wrangler secret put AUTH_TOKEN`
4. Deploy with wrangler

```
bunx wrangler deploy
```

## Migrating an existing deployment

Older versions set `AUTH_TOKEN` as a plaintext variable under `[vars]`. Cloudflare refuses a secret with the same binding name while that variable exists, so the secret cannot be added before the variable is gone. 

1. Deploy this version first. `wrangler.toml` no longer defines `AUTH_TOKEN`, so the deploy removes the plaintext variable. From that deploy until step 2 finishes, every upload request is rejected with 401, because the Worker fails closed without a token. Do it in a quiet window and run step 2 right after.
2. Set the secret: `bunx wrangler secret put AUTH_TOKEN`. It applies without another deploy, and requests are accepted again.
3. Check that `bunx wrangler secret list` shows `AUTH_TOKEN` and that the dashboard no longer lists it under Variables.

If the old variable was also added by hand in the Cloudflare dashboard, delete it there before step 2.

The cutover pauses authorized writes at the Worker but not the Durable Object expiry clock, and nothing here enforces a drain or bounds the interruption: an upload whose saved state expires during the 401 window is cleaned up and its client must restart it, and setting the secret afterwards cannot bring it back. Before the cutover, finish or drain uploads that are close to their expiry. A paused upload whose final attempt lands between steps 1 and 2 is rejected, and if its expiry passes before the secret is set, its saved offset is cleaned up and that client must restart the upload.

Clients keep sending the same `Authorization` value. Use a new value in step 2 if the old one was ever committed, then update the clients.

## Rollback

This version is the read auth gate for files in the R2 bucket. Older versions of this Worker serve GET downloads to anyone who knows the URL, so rolling back to one of them on the same `attachments` bucket makes every stored file readable again without a token.

- Do not roll back to a version older than this one on the same bucket. To undo a later change, roll back only to a version that still has this auth check (for example with `bunx wrangler rollback <version-id>` to a version deployed from this branch or later).
- If an older handler must run, run it as a separate deployment (its own Worker name and its own Durable Object namespace, so it has isolated upload state) on a different bucket, or keep another read check in front of it (for example Cloudflare Access or a WAF rule that requires the header) before it receives traffic. Do not only rebind the R2 bucket of this Worker while keeping its Durable Object namespace: saved upload offsets would point at bytes that are missing from the new bucket, the next PATCH would miss them, and the handler would clear the saved state, which switching the bucket back does not restore. If the bucket under an existing namespace must change, drain uploads first (let them finish, or have clients restart them).
- A rollback does not remove the `AUTH_TOKEN` secret; leave it in place so a later redeploy of this version works at once.

## Access model and client compatibility

There is one shared token for every route. Anyone who holds it can upload, resume and download for any attachment key, so do not hand it to download only consumers. If you need separate read and write access, put a second check (for example a different token for GET) in front of the Worker.

Download requests need the `Authorization` header as well. Clients that cannot send custom headers on downloads (plain links, video tags, and any updater download that only takes a URL, such as the ZIP and manifest downloads of CapacitorUpdater) will get 401 after this change. Check how your clients fetch files before you deploy, and add header support or a signed URL layer in front of the Worker first. This repository does not provide signed URLs.

Known consumers, checked on 2026-12-16: a search of every repository in the Cap-go GitHub organization (`gh search code --owner Cap-go` for `hono-r2-tus-uploader`, `tus-uploader`, `workers.dev/upload`, `ATTACHMENT_UPLOAD_HANDLER` and `AttachmentUploadHandler`) found no Capgo app, console, CLI or CapacitorUpdater code that downloads from this Worker. This Worker has no custom route, so it only answers on its `workers.dev` host. Capgo production uploads and CapacitorUpdater downloads go through the files Worker in `Cap-go/capgo.app` (`cloudflare_workers/files`), which has its own copy of the upload handler and its own auth, not through this Worker. The only hits for this repository's name are this repository and internal notes. The search covers code in GitHub only; it does not see clients outside the organization, so check the Worker's request logs for GET traffic before the cutover.

# License

Copyright 2024 Capgo, Digital shift OU

Licensed under the [AGPLv3](LICENSE)

# Credit

This is a hard fork of https://github.com/signalapp/tus-server/blob/main/README.md

Rewrited to work in the [Capgo (live update for CapacitorJS apps)](https://capgo.app) tech stack, and in frontend

