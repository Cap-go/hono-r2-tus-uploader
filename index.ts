// import { cors } from 'hono/cors'
import { Hono } from 'hono/tiny'
import type { Context, Next } from 'hono'
import { parseUploadMetadata } from './tus/parse.ts'
import { buildForwardUploadUrl, fetchUploadHandlerWithRetry } from './tus/doForward.ts'
import { DEFAULT_RETRY_PARAMS, RetryBucket } from './tus/retry.ts'
import { MAX_UPLOAD_LENGTH_BYTES, TUS_VERSION, X_CHECKSUM_SHA256 } from './tus/uploadHandler.ts'
import { isAuthorized } from './tus/auth.ts'
import { ALLOWED_HEADERS, ALLOWED_METHODS, EXPOSED_HEADERS, isSafeAttachmentKey, toBase64 } from './tus/util.ts'
import type { R2Bucket, R2Object, R2Range, DurableObjectNamespace } from '@cloudflare/workers-types'

const ATTACHMENT_PREFIX = 'attachments'

export { AttachmentUploadHandler, UploadHandler } from './tus/uploadHandler.ts'

const app = new Hono()

app.options(`/files/${ATTACHMENT_PREFIX}`, optionsHandler)
app.post(`/files/${ATTACHMENT_PREFIX}`, corsHeaders, setKeyFromMetadata, uploadHandler)

app.options(`/files/${ATTACHMENT_PREFIX}/:id{.+}`, optionsHandler)
app.get(`/files/${ATTACHMENT_PREFIX}/:id{.+}`, setKeyFromIdParam, corsHeaders, getHandler)
app.patch(`/files/${ATTACHMENT_PREFIX}/:id{.+}`, setKeyFromIdParam, corsHeaders, uploadHandler)

app.all('*', (c) => {
  console.log('all upload_bundle', c.req.url)
  return c.json({ error: 'Not Found' }, 404)
})

// Browser clients (such as the demo) upload and download cross-origin with the Authorization
// header, so every response, including cache hits and errors, must carry CORS headers.
async function corsHeaders(c: Context, next: Next) {
  await next()
  const headers = new Headers(c.res.headers)
  headers.set('Access-Control-Allow-Origin', '*')
  headers.set('Access-Control-Expose-Headers', EXPOSED_HEADERS)
  c.res = new Response(c.res.body, { status: c.res.status, statusText: c.res.statusText, headers })
}

async function checkAppAccess(c: Context) {
  if (!isAuthorized(c.req.header('Authorization'), c.env?.AUTH_TOKEN)) {
    throw new Error('Unauthorized')
  }
}

function accessErrorResponse(c: Context, error: unknown): Response {
  const message = (error as any)?.message || 'Unknown error'
  return c.json({ error: message }, message === 'Unauthorized' ? 401 : 400)
}

function validateRequestId(requestId: string) {
  if (!isSafeAttachmentKey(requestId)) {
    throw new Error('Invalid file path')
  }
  return true
}

async function getHandler(c: Context): Promise<Response> {
  // Hono/tiny routes HEAD requests through GET handlers; TUS resume uses HEAD for Upload-Offset.
  if (c.req.method === 'HEAD') {
    return uploadHandler(c)
  }

  const requestId = c.get('fileId')
  try {
    validateRequestId(requestId)
    await checkAppAccess(c)
  }
  catch (error) {
    console.log({ requestId: c.get('requestId'), context: 'checkAppAccess', error })
    return accessErrorResponse(c, error)
  }

  const bucket: R2Bucket = c.env.ATTACHMENT_BUCKET

  if (bucket == null) {
    console.log('getHandler upload_bundle', 'bucket is null')
    return c.json({ error: 'Not Found' }, 404)
  }

  // @ts-expect-error-next-line
  const cache = caches.default
  const cacheKey = new Request(new URL(c.req.url), c.req)
  let response = await cache.match(cacheKey)
  if (response != null) {
    const cachedHeaders = new Headers(response.headers)
    applyDownloadSecurityHeaders(cachedHeaders)
    return new Response(response.body, { status: response.status, headers: cachedHeaders })
  }

  const object = await new RetryBucket(bucket, DEFAULT_RETRY_PARAMS).get(requestId, {
    range: c.req.raw.headers as any,
  })
  if (object == null) {
    console.log('getHandler upload_bundle', 'object is null')
    return c.json({ error: 'Not Found' }, 404)
  }
  const headers = objectHeaders(object)
  if (object.range != null && c.req.header('range')) {
    headers.set('content-range', rangeHeader(object.size, object.range))
    response = new Response(object.body as any, { headers, status: 206 })
    return response
  }
  else {
    response = new Response(object.body as any, { headers })
    c.executionCtx.waitUntil(cache.put(cacheKey, response.clone()))
    return response
  }
}

export function applyDownloadSecurityHeaders(headers: Headers): void {
  headers.set('x-content-type-options', 'nosniff')
  headers.set('content-security-policy', 'sandbox')
}

function objectHeaders(object: R2Object): Headers {
  const headers = new Headers()
  object.writeHttpMetadata(headers as any)
  headers.set('etag', object.httpEtag)
  applyDownloadSecurityHeaders(headers)

  // the sha256 checksum was provided to R2 in the upload
  if (object.checksums.sha256 != null) {
    headers.set(X_CHECKSUM_SHA256, toBase64(object.checksums.sha256))
  }

  // it was a multipart upload, so we were forced to write a sha256 checksum as a custom header
  if (object.customMetadata?.[X_CHECKSUM_SHA256] != null) {
    headers.set(X_CHECKSUM_SHA256, object.customMetadata[X_CHECKSUM_SHA256])
  }
  return headers
}

function rangeHeader(objLen: number, r2Range: R2Range): string {
  let startIndexInclusive = 0
  let endIndexInclusive = objLen - 1
  if ('offset' in r2Range && r2Range.offset != null) {
    startIndexInclusive = r2Range.offset
  }
  if ('length' in r2Range && r2Range.length != null) {
    endIndexInclusive = startIndexInclusive + r2Range.length - 1
  }
  if ('suffix' in r2Range) {
    startIndexInclusive = objLen - r2Range.suffix
  }
  return `bytes ${startIndexInclusive}-${endIndexInclusive}/${objLen}`
}

function optionsHandler(c: Context): Response {
  console.log('optionsHandler upload_bundle', 'optionsHandler')
  return c.newResponse(null, 204, {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': ALLOWED_METHODS,
    'Access-Control-Allow-Headers': ALLOWED_HEADERS,
    'Access-Control-Expose-Headers': EXPOSED_HEADERS,
    'Tus-Resumable': TUS_VERSION,
    'Tus-Version': TUS_VERSION,
    'Tus-Max-Size': MAX_UPLOAD_LENGTH_BYTES.toString(),
    'Tus-Extension': 'creation,creation-defer-length,creation-with-upload,expiration',
  })
}

// TUS protocol requests (POST/PATCH/HEAD) that get forwarded to a durable object
async function uploadHandler(c: Context): Promise<Response> {
  const requestId = c.get('fileId')
  try {
    validateRequestId(requestId)
    await checkAppAccess(c)
  }
  catch (error) {
    console.log({ requestId: c.get('requestId'), context: 'checkAppAccess', error })
    return accessErrorResponse(c, error)
  }
  // make requestId  safe
  console.log('upload_bundle req', 'uploadHandler', requestId, c.req.method, c.req.url)
  const durableObjNs: DurableObjectNamespace = c.env.ATTACHMENT_UPLOAD_HANDLER

  if (durableObjNs == null) {
    console.log('upload_bundle', 'durableObjNs is null')
    return c.json({ error: 'Invalid bucket configuration' }, 500)
  }

  const handler = durableObjNs.get(durableObjNs.idFromName(requestId))
  console.log('can handler')

  const requestUrl = new URL(c.req.url)
  const forwardUrl = buildForwardUploadUrl(requestUrl, c.req.method, ATTACHMENT_PREFIX, requestId)
  if (forwardUrl == null) {
    return c.json({ error: 'Invalid file path' }, 400)
  }

  const headers = new Headers(c.req.raw.headers)
  const requestInit: RequestInit & { duplex?: 'half' } = {
    method: c.req.method,
    headers,
  }
  const uploadBody = c.req.method === 'HEAD' ? null : c.req.raw.body
  if (uploadBody != null) {
    requestInit.body = uploadBody as any
    requestInit.duplex = 'half'
  }

  const request = new Request(forwardUrl, requestInit)
  return await fetchUploadHandlerWithRetry(handler, request)
}

async function setKeyFromMetadata(c: Context, next: Next) {
  const fileId = parseUploadMetadata(c.req.raw.headers).filename
  if (fileId == null) {
    console.log('upload_bundle', 'fileId is null')
    return c.json({ error: 'Not Found' }, 404)
  }
  c.set('fileId', fileId)
  await next()
}

async function setKeyFromIdParam(c: Context, next: Next) {
  const fileId = c.req.param('id')
  if (fileId == null) {
    console.log('upload_bundle', 'fileId is null')
    return c.json({ error: 'Not Found' }, 404)
  }
  c.set('fileId', fileId)
  await next()
}

export default {
  fetch: app.fetch,
}
