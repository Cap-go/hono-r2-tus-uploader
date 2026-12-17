import { describe, expect, it } from 'bun:test'
import worker from '../index.ts'
import { isAuthorized } from '../tus/auth.ts'

function fakeBucket() {
  const calls: string[] = []
  return {
    calls,
    bucket: {
      get: async (key: string) => {
        calls.push(key)
        return null
      },
    },
  }
}

const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as any
const url = 'http://localhost/files/attachments/some/file.bin'

describe('isAuthorized', () => {
  it('rejects every header when the token is unset or empty', () => {
    expect(isAuthorized('anything', undefined)).toBe(false)
    expect(isAuthorized('anything', '')).toBe(false)
    expect(isAuthorized('', '')).toBe(false)
    expect(isAuthorized(undefined, undefined)).toBe(false)
  })

  it('rejects a missing or wrong header', () => {
    expect(isAuthorized(undefined, 'secret')).toBe(false)
    expect(isAuthorized('', 'secret')).toBe(false)
    expect(isAuthorized('secre', 'secret')).toBe(false)
    expect(isAuthorized('secret2', 'secret')).toBe(false)
  })

  it('rejects a wrong token of the same length as the secret', () => {
    expect(isAuthorized('secreT', 'secret')).toBe(false)
    expect(isAuthorized('xxxxxx', 'secret')).toBe(false)
    expect(isAuthorized('Bearer aaaa', 'Bearer aaab')).toBe(false)
  })

  it('accepts the exact token', () => {
    expect(isAuthorized('secret', 'secret')).toBe(true)
  })
})

describe('worker auth', () => {
  it('rejects GET downloads without a valid Authorization header', async () => {
    const { bucket, calls } = fakeBucket()
    const env = { ATTACHMENT_BUCKET: bucket, AUTH_TOKEN: 'secret' }
    const noHeader = await worker.fetch(new Request(url), env, ctx)
    expect(noHeader.status).toBe(401)
    const wrongHeader = await worker.fetch(new Request(url, { headers: { Authorization: 'nope' } }), env, ctx)
    expect(wrongHeader.status).toBe(401)
    expect(calls).toEqual([])
  })

  it('rejects a GET with a same length wrong token and never touches the bucket', async () => {
    const { bucket, calls } = fakeBucket()
    const env = { ATTACHMENT_BUCKET: bucket, AUTH_TOKEN: 'secret' }
    const res = await worker.fetch(new Request(url, { headers: { Authorization: 'secreT' } }), env, ctx)
    expect(res.status).toBe(401)
    expect(calls).toEqual([])
  })

  it('rejects GET downloads when AUTH_TOKEN is not configured', async () => {
    const { bucket, calls } = fakeBucket()
    const res = await worker.fetch(new Request(url), { ATTACHMENT_BUCKET: bucket }, ctx)
    expect(res.status).toBe(401)
    expect(calls).toEqual([])
  })

  it('rejects uploads when AUTH_TOKEN is not configured', async () => {
    const res = await worker.fetch(new Request(url, {
      method: 'PATCH',
      headers: { 'Authorization': 'anything', 'Tus-Resumable': '1.0.0' },
      body: 'x',
    }), { ATTACHMENT_BUCKET: {} }, ctx)
    expect(res.status).toBe(401)
  })

  it('lets an authorized GET reach the bucket', async () => {
    const { bucket, calls } = fakeBucket()
    ;(globalThis as any).caches = { default: { match: async () => undefined, put: async () => {} } }
    const res = await worker.fetch(new Request(url, { headers: { Authorization: 'secret' } }), { ATTACHMENT_BUCKET: bucket, AUTH_TOKEN: 'secret' }, ctx)
    expect(res.status).toBe(404)
    expect(calls).toEqual(['some/file.bin'])
  })

  it('adds CORS headers to download responses, including 401', async () => {
    const denied = await worker.fetch(new Request(url), { ATTACHMENT_BUCKET: {}, AUTH_TOKEN: 'secret' }, ctx)
    expect(denied.status).toBe(401)
    expect(denied.headers.get('access-control-allow-origin')).toBe('*')

    const { bucket } = fakeBucket()
    ;(globalThis as any).caches = { default: { match: async () => undefined, put: async () => {} } }
    const missing = await worker.fetch(new Request(url, { headers: { Authorization: 'secret' } }), { ATTACHMENT_BUCKET: bucket, AUTH_TOKEN: 'secret' }, ctx)
    expect(missing.headers.get('access-control-allow-origin')).toBe('*')
  })
})
