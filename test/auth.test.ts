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

function fakeUploadHandler() {
  const calls: { key: string, method: string }[] = []
  return {
    calls,
    namespace: {
      idFromName: (key: string) => key,
      get: (key: string) => ({
        fetch: async (request: Request) => {
          calls.push({ key, method: request.method })
          if (request.method === 'HEAD')
            return new Response(null, { status: 200, headers: { 'Upload-Offset': '42' } })
          if (request.method === 'PATCH')
            return new Response(null, { status: 204, headers: { 'Upload-Offset': '5' } })
          return new Response(null, { status: 201, headers: { Location: url } })
        },
      }),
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

describe('worker auth for forwarded TUS requests', () => {
  const requests: {
    method: string
    target: string
    headers: Record<string, string>
    body?: string
    okStatus: number
    okHeader: [string, string]
  }[] = [
    {
      method: 'HEAD',
      target: url,
      headers: { 'Tus-Resumable': '1.0.0' },
      okStatus: 200,
      okHeader: ['Upload-Offset', '42'],
    },
    {
      method: 'POST',
      target: 'http://localhost/files/attachments',
      headers: {
        'Tus-Resumable': '1.0.0',
        'Upload-Length': '5',
        'Upload-Metadata': `filename ${btoa('some/file.bin')}`,
      },
      okStatus: 201,
      okHeader: ['Location', url],
    },
    {
      method: 'PATCH',
      target: url,
      headers: {
        'Tus-Resumable': '1.0.0',
        'Upload-Offset': '0',
        'Content-Type': 'application/offset+octet-stream',
      },
      body: 'hello',
      okStatus: 204,
      okHeader: ['Upload-Offset', '5'],
    },
  ]

  for (const { method, target, headers, body, okStatus, okHeader } of requests) {
    const send = (namespace: unknown, authToken?: string, authorization?: string) => worker.fetch(new Request(target, {
      method,
      body,
      headers: authorization == null ? headers : { ...headers, Authorization: authorization },
    }), { ATTACHMENT_UPLOAD_HANDLER: namespace, AUTH_TOKEN: authToken }, ctx)

    it(`rejects ${method} without a token`, async () => {
      const { namespace, calls } = fakeUploadHandler()
      expect((await send(namespace, 'secret')).status).toBe(401)
      expect(calls).toEqual([])
    })

    it(`rejects ${method} with a wrong token`, async () => {
      const { namespace, calls } = fakeUploadHandler()
      expect((await send(namespace, 'secret', 'nope')).status).toBe(401)
      expect((await send(namespace, 'secret', 'secreT')).status).toBe(401)
      expect(calls).toEqual([])
    })

    it(`rejects ${method} when AUTH_TOKEN is not configured`, async () => {
      const { namespace, calls } = fakeUploadHandler()
      expect((await send(namespace)).status).toBe(401)
      expect((await send(namespace, undefined, 'anything')).status).toBe(401)
      expect(calls).toEqual([])
    })

    it(`forwards an authorized ${method} to the upload handler`, async () => {
      const { namespace, calls } = fakeUploadHandler()
      const res = await send(namespace, 'secret', 'secret')
      expect(res.status).toBe(okStatus)
      expect(res.headers.get(okHeader[0])).toBe(okHeader[1])
      expect(calls).toEqual([{ key: 'some/file.bin', method }])
    })

    it(`adds CORS headers to ${method} responses, including 401`, async () => {
      const { namespace } = fakeUploadHandler()
      for (const res of [await send(namespace, 'secret'), await send(namespace, 'secret', 'secret')]) {
        expect(res.headers.get('access-control-allow-origin')).toBe('*')
        expect(res.headers.get('access-control-expose-headers')).toContain('Upload-Offset')
      }
    })
  }
})
