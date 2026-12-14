/**
 * Bearer-token auth for the AI routes (native app clients).
 *
 * Supabase is faked at the network edge (global fetch), so the real
 * supabase-js client and the real rate-limit code run. Only the cookie
 * client and Gemini are mocked.
 */

import { describe, it, expect, beforeEach, afterEach, mock } from 'bun:test'
import { NextRequest } from 'next/server'

const GOOD_TOKEN = 'good-token'
const EVIL_ORIGIN = 'https://evil.example'

interface CookieClient {
  auth: { getUser: () => Promise<{ data: { user: { id: string } | null }; error: null }> }
}

const createServerSupabaseClient = mock((): Promise<CookieClient> =>
  Promise.resolve({
    auth: { getUser: () => Promise.resolve({ data: { user: { id: 'cookie-user' } }, error: null }) },
  }),
)
const generateContentWithRotation = mock(() =>
  Promise.resolve({ text: '[{"term": "A", "definition": "Plain def"}]' }),
)

mock.module('@/config/supabase/server', () => ({ createServerSupabaseClient }))
// Spread the real module so other test files that import it still see every export.
const actualGeminiClient = await import('@/services/geminiClient')
mock.module('@/services/geminiClient', () => ({
  ...actualGeminiClient,
  generateContentWithRotation,
  uploadFileWithRotation: mock(() => Promise.reject(new Error('unused'))),
  getApiKeyCount: () => 1,
}))

const { POST: generateCards } = await import('@/app/api/generate-cards/route')
const { POST: generateReviewer } = await import('@/app/api/generate-reviewer/route')
const { GET: aiUsage } = await import('@/app/api/ai-usage/route')
const { proxy } = await import('@/proxy')

interface SupabaseCall {
  path: string
  authorization: string | null
}

let supabaseCalls: SupabaseCall[]
let profileRows: unknown[]
const originalFetch = globalThis.fetch
const originalEnv = {
  url: process.env.NEXT_PUBLIC_SUPABASE_URL,
  key: process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY,
  turnstile: process.env.TURNSTILE_SECRET,
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

function fakeSupabaseFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input))
  const headers = new Headers(input instanceof Request ? input.headers : undefined)
  new Headers(init?.headers).forEach((value, key) => headers.set(key, value))
  const authorization = headers.get('authorization')
  supabaseCalls.push({ path: url.pathname, authorization })

  if (url.pathname === '/auth/v1/user') {
    return Promise.resolve(
      authorization === `Bearer ${GOOD_TOKEN}`
        ? json({ id: 'bearer-user', aud: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: '2024-01-01T00:00:00Z' })
        : json({ code: 401, error_code: 'bad_jwt', msg: 'invalid JWT' }, 401),
    )
  }
  if (url.pathname === '/rest/v1/profiles') return Promise.resolve(json(profileRows))
  if (url.pathname === '/rest/v1/unlimited_users') {
    // .single() asks for one object and fails when there is no row; .maybeSingle() gets an empty list.
    return Promise.resolve(
      headers.get('accept')?.includes('vnd.pgrst.object')
        ? json({ code: 'PGRST116', message: 'no rows', details: '', hint: '' }, 406)
        : json([]),
    )
  }
  if (url.pathname === '/rest/v1/rpc/check_and_increment_ai_usage') {
    return Promise.resolve(json([{ allowed: true, new_count: 3 }]))
  }
  if (url.pathname === '/rest/v1/rpc/refund_ai_usage') return Promise.resolve(json(true))
  if (url.pathname === '/rest/v1/ai_usage') {
    return Promise.resolve(json([{ generation_count: 4, reset_date: new Date().toISOString().split('T')[0] }]))
  }
  return Promise.resolve(json({ message: `unexpected ${url.pathname}` }, 500))
}

function request(path: string, headers: Record<string, string>, method: 'GET' | 'POST' = 'POST') {
  const init: ConstructorParameters<typeof NextRequest>[1] = { method, headers }
  if (method === 'POST') {
    const form = new FormData()
    form.append('textContent', 'Photosynthesis turns light into energy.')
    init.body = form
  }
  return new NextRequest(`http://localhost:3000${path}`, init)
}

const bearer = (token = GOOD_TOKEN) => ({ Authorization: `Bearer ${token}`, Origin: EVIL_ORIGIN })

beforeEach(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://test.supabase.co'
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_test'
  // Captcha is enforced whenever a secret is set, so set one for every test here.
  process.env.TURNSTILE_SECRET = 'turnstile-test-secret'
  supabaseCalls = []
  profileRows = []
  globalThis.fetch = mock(fakeSupabaseFetch) as unknown as typeof fetch
  createServerSupabaseClient.mockClear()
  generateContentWithRotation.mockClear()
})

afterEach(() => {
  globalThis.fetch = originalFetch
  if (originalEnv.url === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL
  else process.env.NEXT_PUBLIC_SUPABASE_URL = originalEnv.url
  if (originalEnv.key === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY
  else process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = originalEnv.key
  if (originalEnv.turnstile === undefined) delete process.env.TURNSTILE_SECRET
  else process.env.TURNSTILE_SECRET = originalEnv.turnstile
})

describe('bearer auth on AI routes', () => {
  describe('POST /api/generate-cards', () => {
    it('accepts a valid token, skips the origin check, and runs every query as that user', async () => {
      const response = await generateCards(request('/api/generate-cards', bearer()))

      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.cards).toEqual([{ term: 'A', definition: 'Plain def' }])
      expect(body.remaining).toBe(7)
      expect(createServerSupabaseClient).not.toHaveBeenCalled()

      const rest = supabaseCalls.filter((call) => call.path.startsWith('/rest/v1/'))
      expect(rest.some((call) => call.path.endsWith('/check_and_increment_ai_usage'))).toBe(true)
      for (const call of rest) expect(call.authorization).toBe(`Bearer ${GOOD_TOKEN}`)
    })

    it('refunds with the same bearer client when generation fails', async () => {
      generateContentWithRotation.mockResolvedValueOnce({ text: '  ' })

      const response = await generateCards(request('/api/generate-cards', bearer()))

      expect(response.status).toBe(500)
      const refund = supabaseCalls.find((call) => call.path.endsWith('/refund_ai_usage'))
      expect(refund?.authorization).toBe(`Bearer ${GOOD_TOKEN}`)
    })

    it('returns 401 for an invalid token without billing or generating', async () => {
      const response = await generateCards(request('/api/generate-cards', bearer('bad-token')))

      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ error: 'Not authenticated' })
      expect(generateContentWithRotation).not.toHaveBeenCalled()
      expect(supabaseCalls.some((call) => call.path.startsWith('/rest/v1/'))).toBe(false)
      expect(createServerSupabaseClient).not.toHaveBeenCalled()
    })

    it('returns 401 for a Bearer header with no token', async () => {
      const response = await generateCards(request('/api/generate-cards', { Authorization: 'Bearer ', Origin: EVIL_ORIGIN }))

      expect(response.status).toBe(401)
      expect(supabaseCalls).toHaveLength(0)
    })

    it('returns 403 when the account is scheduled for deletion', async () => {
      profileRows = [{ deleted_at: '2024-01-01T00:00:00Z' }]

      const response = await generateCards(request('/api/generate-cards', bearer()))

      expect(response.status).toBe(403)
      expect(generateContentWithRotation).not.toHaveBeenCalled()
    })

    it('still returns 403 for a bad origin when there is no bearer header', async () => {
      const response = await generateCards(request('/api/generate-cards', { Origin: EVIL_ORIGIN }))

      expect(response.status).toBe(403)
      expect(await response.json()).toEqual({ error: 'Forbidden' })
      expect(createServerSupabaseClient).not.toHaveBeenCalled()
    })

    it('uses the cookie session when there is no bearer header and the origin is trusted', async () => {
      createServerSupabaseClient.mockResolvedValueOnce({
        auth: { getUser: () => Promise.resolve({ data: { user: null }, error: null }) },
      })

      const response = await generateCards(request('/api/generate-cards', { Origin: 'https://deepterm.app' }))

      expect(createServerSupabaseClient).toHaveBeenCalledTimes(1)
      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ error: 'Not authenticated' })
      expect(supabaseCalls).toHaveLength(0)
    })
  })

  describe('captcha (Turnstile secret is set)', () => {
    const cookie = { Origin: 'https://deepterm.app' }
    const siteverifyCalls = () => supabaseCalls.filter((call) => call.path.includes('siteverify'))

    it('cards: bearer without a captcha field passes the captcha step', async () => {
      const response = await generateCards(request('/api/generate-cards', bearer()))

      expect(response.status).toBe(200)
      expect(generateContentWithRotation).toHaveBeenCalledTimes(1)
    })

    it('reviewer: bearer without a captcha field passes the captcha step', async () => {
      generateContentWithRotation.mockResolvedValueOnce({
        text: JSON.stringify({
          title: 'T',
          extractionMode: 'full',
          categories: [{ name: 'C', color: '#E0F2FE', terms: [{ term: 'A', definition: 'Plain def' }] }],
        }),
      })

      const response = await generateReviewer(request('/api/generate-reviewer', bearer()))

      expect(response.status).toBe(200)
    })

    it('bearer still counts against the per-user daily limit', async () => {
      await generateCards(request('/api/generate-cards', bearer()))

      expect(supabaseCalls.some((call) => call.path.endsWith('/check_and_increment_ai_usage'))).toBe(true)
    })

    it('cards: cookie without a captcha field still gets 403 "Captcha verification required"', async () => {
      const response = await generateCards(request('/api/generate-cards', cookie))

      expect(response.status).toBe(403)
      expect(await response.json()).toEqual({ error: 'Captcha verification required' })
      expect(generateContentWithRotation).not.toHaveBeenCalled()
      expect(supabaseCalls.some((call) => call.path.endsWith('/check_and_increment_ai_usage'))).toBe(false)
      expect(siteverifyCalls()).toHaveLength(0)
    })

    it('reviewer: cookie without a captcha field still gets 403 "Captcha verification required"', async () => {
      const response = await generateReviewer(request('/api/generate-reviewer', cookie))

      expect(response.status).toBe(403)
      expect(await response.json()).toEqual({ error: 'Captcha verification required' })
      expect(generateContentWithRotation).not.toHaveBeenCalled()
    })
  })

  describe('POST /api/generate-reviewer', () => {
    it('accepts a valid token and skips the origin check', async () => {
      generateContentWithRotation.mockResolvedValueOnce({
        text: JSON.stringify({
          title: 'T',
          extractionMode: 'full',
          categories: [{ name: 'C', color: '#E0F2FE', terms: [{ term: 'A', definition: 'Plain def' }] }],
        }),
      })

      const response = await generateReviewer(request('/api/generate-reviewer', bearer()))

      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.title).toBe('T')
      expect(body.remaining).toBe(7)
      expect(createServerSupabaseClient).not.toHaveBeenCalled()
    })

    it('returns 401 for an invalid token', async () => {
      const response = await generateReviewer(request('/api/generate-reviewer', bearer('bad-token')))

      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ error: 'Not authenticated' })
    })

    it('still returns 403 for a bad origin when there is no bearer header', async () => {
      const response = await generateReviewer(request('/api/generate-reviewer', { Origin: EVIL_ORIGIN }))

      expect(response.status).toBe(403)
    })
  })

  describe('GET /api/ai-usage', () => {
    it('accepts a valid token and skips the origin check', async () => {
      const response = await aiUsage(request('/api/ai-usage', bearer(), 'GET'))

      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.remaining).toBe(6)
      expect(typeof body.resetAt).toBe('string')
      expect(createServerSupabaseClient).not.toHaveBeenCalled()
    })

    it('returns 401 Unauthorized for an invalid token', async () => {
      const response = await aiUsage(request('/api/ai-usage', bearer('bad-token'), 'GET'))

      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ error: 'Unauthorized' })
    })

    it('still returns 403 for a bad origin when there is no bearer header', async () => {
      const response = await aiUsage(request('/api/ai-usage', { Origin: EVIL_ORIGIN }, 'GET'))

      expect(response.status).toBe(403)
    })
  })

  describe('proxy gate', () => {
    const noCookies = (path: string, headers: Record<string, string> = {}) =>
      proxy(request(path, headers, 'GET'))

    it.each(['/api/generate-cards', '/api/generate-reviewer', '/api/ai-usage'])(
      'lets a bearer request to %s reach the route handler',
      async (path) => {
        const response = await noCookies(path, { Authorization: `Bearer ${GOOD_TOKEN}` })

        expect(response.status).toBe(200)
      },
    )

    it('still returns 401 without a bearer header', async () => {
      const response = await noCookies('/api/ai-usage')

      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ error: 'Authentication required' })
    })

    it('does not extend bearer access to other protected API routes', async () => {
      const response = await noCookies('/api/share', { Authorization: `Bearer ${GOOD_TOKEN}` })

      expect(response.status).toBe(401)
    })
  })
})
