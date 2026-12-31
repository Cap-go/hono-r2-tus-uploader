import { describe, expect, it } from 'bun:test'
import worker from '../index.ts'
import { UploadHandler } from '../tus/uploadHandler.ts'

const AUTH_TOKEN = 'test-token'
const FILE_KEY = 'folder/my-file.bin'

function createUploadHandler() {
  const store = new Map<string, unknown>()
  const state = {
    storage: {
      get: async (key: string) => store.get(key),
      put: async (key: string, value: unknown) => { store.set(key, value) },
      deleteAll: async () => { store.clear() },
      deleteAlarm: async () => {},
      getAlarm: async () => Date.now() + 60_000,
      setAlarm: async () => {},
    },
    id: { toString: () => 'test-do-id' },
  } as any
  return new UploadHandler(state, { ATTACHMENT_BUCKET: {} as any, AUTH_TOKEN })
}

function createEnv(onHandlerAccess: () => void = () => {}) {
  const handler = createUploadHandler()
  return {
    AUTH_TOKEN,
    ATTACHMENT_UPLOAD_HANDLER: {
      idFromName: (name: string) => name,
      get: () => {
        onHandlerAccess()
        return handler
      },
    },
  }
}

function createUploadRequest(path: string, token: string | null = AUTH_TOKEN) {
  return new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: {
      ...(token == null ? {} : { Authorization: token }),
      'Tus-Resumable': '1.0.0',
      'Upload-Length': '10',
      'Upload-Metadata': `filename ${btoa(FILE_KEY)}`,
    },
  })
}

for (const path of ['/files/attachments', '/files/attachments/']) {
  describe(`upload creation at ${path}`, () => {
    it('creates an upload through the worker and durable object, then resumes it from Location', async () => {
      const env = createEnv()
      const response = await worker.fetch(createUploadRequest(path), env)

      expect(response.status).toBe(201)
      const location = response.headers.get('Location')
      expect(location).toBe(`http://localhost/files/attachments/${FILE_KEY}`)

      const head = await worker.fetch(new Request(location!, {
        method: 'HEAD',
        headers: { Authorization: AUTH_TOKEN },
      }), env)
      expect(head.status).toBe(200)
      expect(head.headers.get('Upload-Offset')).toBe('0')
      expect(head.headers.get('Upload-Length')).toBe('10')
    })

    for (const [label, token] of [['missing', null], ['wrong', 'wrong-token']] as const) {
      it(`rejects POST with a ${label} token before reaching the durable object`, async () => {
        let handlerAccesses = 0
        const env = createEnv(() => { handlerAccesses++ })
        const response = await worker.fetch(createUploadRequest(path, token), env)

        expect(response.status).toBe(400)
        expect(await response.json()).toEqual({ error: 'Unauthorized' })
        expect(handlerAccesses).toBe(0)
      })
    }

    it('answers OPTIONS in the worker', async () => {
      const response = await worker.fetch(new Request(`http://localhost${path}`, { method: 'OPTIONS' }), createEnv())

      expect(response.status).toBe(204)
      expect(response.headers.get('Tus-Resumable')).toBe('1.0.0')
      expect(response.headers.get('Access-Control-Allow-Methods')).toContain('POST')
    })

    it('answers OPTIONS in the durable object', async () => {
      const response = await createUploadHandler().fetch(new Request(`http://do${path}`, { method: 'OPTIONS' }))

      expect(response.status).toBe(204)
      expect(response.headers.get('Tus-Resumable')).toBe('1.0.0')
    })
  })
}
