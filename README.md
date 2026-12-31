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

Deploy on push from `main` does not work today. The deploy job in `.github/workflows/deploy.yml` passes `secrets.CF_API_TOKEN` and `secrets.CF_ACCOUNT_ID`, and neither is set for this repository; the organization provides `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` instead. Until the workflow or the secret names are fixed, deploy by hand with wrangler (`bunx wrangler deploy`) after setting the secret first.

## Notes

Change the auth system, to implement your own current one works with a shared secret, that is used in tus-server and tus-resumable-upload-js


## One time setup
1. Create an R2 bucket and update the binding in `wrangler.toml`
2. Change the auth system to your needs
3. Generate a fresh token (see Token rotation below) and set it first: `bunx wrangler secret put AUTH_TOKEN`
4. Deploy with wrangler

```
bunx wrangler deploy
```

5. Run the checks in step 6 of the secret-first order below.

## Migrating an existing deployment

Older versions set `AUTH_TOKEN` as a plaintext variable under `[vars]`. This version reads it only as a secret.

### Token rotation (required)

Older versions committed `AUTH_TOKEN = "Basic dGVzdDp0ZXN0"` (HTTP Basic for `test:test`) in `wrangler.toml`, so that value is public in the git history. Do not reuse it. Generate a fresh, strong random token and use it as the secret:

```sh
echo "Bearer $(openssl rand -hex 32)"
```

Clients must send that exact value as the `Authorization` header. A client still on `test:test` gets 401 once the new value is set, so update the clients at the same time.

### Secret-first order

Set the secret first, then deploy. Never deploy first and set the secret afterwards: from that deploy until the secret exists, every request gets 401, and uploads whose saved state expires in that gap are lost.

This Worker has no `[env]` sections, so it has one environment. If you add environments, repeat steps 2 to 4 for each one (`--env <name>`).

1. Before the cutover:
   - Check the Worker's request logs for GET callers that send no `Authorization` header. They will get 401 after this change (see "Access model and client compatibility").
   - Finish or drain uploads that are close to their expiry.
2. Generate a fresh token (see Token rotation).
3. Set the secret before deploying this version:
   - New Worker, or no plaintext `AUTH_TOKEN` variable: run `bunx wrangler secret put AUTH_TOKEN`.
   - Existing Worker that still has the plaintext variable from `[vars]`: Cloudflare refuses a secret with the same binding name, so `wrangler secret put` fails until the variable is gone. Instead, in the dashboard (Workers, `hono-r2-tus-uploader`, Settings, Variables and Secrets), edit `AUTH_TOKEN`, change its type to Secret, enter the new value and deploy. The running version reads the same binding, so it keeps working with the new value.
   - If the variable was also added by hand in the dashboard, convert that entry the same way.
   - If you cannot do this step, do not deploy.
4. Check: `bunx wrangler secret list` shows `AUTH_TOKEN`, and the dashboard no longer lists it as a plaintext variable.
5. Deploy this version: `bunx wrangler deploy`. Secrets survive deploys, so there is no 401 window for clients that hold the new token.
6. Verify. First run this line on its own, then type or paste the new token at the silent prompt and press Enter. The token is not echoed and never lands in shell history:

```sh
read -rs T; echo
```

Only after the token is entered, paste the checks into the same shell. Keep the two steps separate: in a shell without bracketed paste (such as the macOS bash 3.2), `read` would take the next pasted line as the token.

```sh
W=https://hono-r2-tus-uploader.<your-subdomain>.workers.dev
# hand the header to curl as a config on stdin (curl -K -), never as a command argument;
# printf is a shell builtin, so the value does not show up in the process list either
auth() { printf 'header = "Authorization: %s"
' "$T"; }
# fresh key under a reserved probe prefix, so the check never overwrites a real attachment
KEY="cutover-check/$(openssl rand -hex 8).txt"
META="filename $(printf %s "$KEY" | base64)"
# create without the token: expect 401
curl -s -o /dev/null -w '%{http_code}
' -X POST "$W/files/attachments" -H 'Tus-Resumable: 1.0.0' -H 'Upload-Length: 5' -H "Upload-Metadata: $META"
# create with the token: expect 201, keep the Location
LOC=$(auth | curl -K - -s -D - -o /dev/null -X POST "$W/files/attachments" -H 'Tus-Resumable: 1.0.0' -H 'Upload-Length: 5' -H "Upload-Metadata: $META" | awk 'tolower($1)=="location:"{print $2}' | tr -d '\r')
# finish the upload: expect 204
auth | curl -K - -s -o /dev/null -w '%{http_code}
' -X PATCH "$LOC" -H 'Tus-Resumable: 1.0.0' -H 'Upload-Offset: 0' -H 'Content-Type: application/offset+octet-stream' --data-binary hello
# download without the token: expect 401, with the token: expect 200
curl -s -o /dev/null -w '%{http_code}
' "$W/files/attachments/$KEY"
auth | curl -K - -s -o /dev/null -w '%{http_code}
' "$W/files/attachments/$KEY"
# the old public value must be rejected: expect 401
curl -s -o /dev/null -w '%{http_code}
' -H 'Authorization: Basic dGVzdDp0ZXN0' "$W/files/attachments/$KEY"
# remove the probe object, then drop the token from the shell
bunx wrangler r2 object delete "attachments/$KEY" --remote
unset T
```

The cutover does not pause the Durable Object expiry clock. An upload that a client cannot finish (for example a client still on the old token) is cleaned up when its saved state expires, and that client must restart it.

## Rollback

This version is the read auth gate for files in the R2 bucket. Older versions of this Worker serve GET downloads to anyone who knows the URL, so rolling back to one of them on the same `attachments` bucket makes every stored file readable again without a token.

- Do not roll back to a version older than this one on the same bucket. To undo a later change, roll back only to a version that still has this auth check (for example with `bunx wrangler rollback <version-id>` to a version deployed from this branch or later).
- If an older handler must run, run it as a separate deployment (its own Worker name and its own Durable Object namespace, so it has isolated upload state) on a different bucket, or keep another read check in front of it (for example Cloudflare Access or a WAF rule that requires the header) before it receives traffic. Do not only rebind the R2 bucket of this Worker while keeping its Durable Object namespace: saved upload offsets would point at bytes that are missing from the new bucket, the next PATCH would miss them, and the handler would clear the saved state, which switching the bucket back does not restore. If the bucket under an existing namespace must change, drain uploads first (let them finish, or have clients restart them).
- A rollback does not remove the `AUTH_TOKEN` secret; leave it in place so a later redeploy of this version works at once.

## Access model and client compatibility

There is one shared token for every route. Anyone who holds it can upload, resume and download for any attachment key, so do not hand it to download only consumers. If you need separate read and write access, put a second check (for example a different token for GET) in front of the Worker.

Download requests need the `Authorization` header as well. Clients that cannot send custom headers on downloads (plain links, video tags, and any updater download that only takes a URL, such as the ZIP and manifest downloads of CapacitorUpdater) will get 401 after this change. Check how your clients fetch files before you deploy, and add header support or a signed URL layer in front of the Worker first. This repository does not provide signed URLs.

Upload and download responses carry CORS headers: `corsHeaders` in `index.ts` sets `Access-Control-Allow-Origin: *` and `Access-Control-Expose-Headers` on every POST, PATCH, HEAD and GET response of the attachment routes, including cache hits and errors. Browser clients such as the demo upload and fetch files cross-origin with the `Authorization` header, and need these headers to read the response. This does not open any route: every one of these requests still requires the `Authorization` header to match `AUTH_TOKEN`, and without it a valid request gets 401 and no file content.

Known consumers, checked on 2026-12-16: a search of every repository in the Cap-go GitHub organization (`gh search code --owner Cap-go` for `hono-r2-tus-uploader`, `tus-uploader`, `workers.dev/upload`, `ATTACHMENT_UPLOAD_HANDLER` and `AttachmentUploadHandler`) found no Capgo app, console, CLI or CapacitorUpdater code that downloads from this Worker. This Worker has no custom route, so it only answers on its `workers.dev` host. Capgo production uploads and CapacitorUpdater downloads go through the files Worker in `Cap-go/capgo.app` (`cloudflare_workers/files`), which has its own copy of the upload handler and its own auth, not through this Worker. The only hits for this repository's name are this repository and internal notes. The search covers code in GitHub only; it does not see clients outside the organization, so check the Worker's request logs for GET traffic before the cutover. Those logs were not read for this change (no Cloudflare access from where it was prepared): an operator with access must look at GET requests on the Worker (dashboard Observability, or `bunx wrangler tail --method GET`) for callers without the header before step 3 of the secret-first order.

# License

Copyright 2024 Capgo, Digital shift OU

Licensed under the [AGPLv3](LICENSE)

# Credit

This is a hard fork of https://github.com/signalapp/tus-server/blob/main/README.md

Rewrited to work in the [Capgo (live update for CapacitorJS apps)](https://capgo.app) tech stack, and in frontend

