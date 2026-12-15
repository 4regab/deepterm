/**
 * Integration tests for the generate-reviewer route: PDFs and images go to
 * Gemini inline (base64), never through the Files API.
 */

import { describe, it, expect, beforeEach, afterEach, mock } from 'bun:test'
import { NextRequest } from 'next/server'
import { GeminiBusyError } from '@/services/geminiFallback'

const mockCheckAndIncrementAIUsage = mock(() => Promise.resolve({
  allowed: true,
  remaining: 9,
  resetAt: new Date(),
  userId: 'test-user-id',
  authenticated: true,
  unavailable: false,
}))

const reviewerJson = JSON.stringify({
  title: 'Notes',
  extractionMode: 'full',
  categories: [{ name: 'Bio', color: '#E0F2FE', terms: [{ term: 'Cell', definition: 'Basic unit of life' }] }],
})
const mockGenerateContentWithRotation = mock(() => Promise.resolve({ text: reviewerJson }))
const mockRefundAIGeneration = mock(() => Promise.resolve(true))
// Kept only to prove the route no longer touches the Files API.
const mockUploadFileWithRotation = mock(() => Promise.reject(new Error('Files API must not be used')))

mock.module('@/services/rateLimit', () => ({
  checkAndIncrementAIUsage: mockCheckAndIncrementAIUsage,
  refundAIGeneration: mockRefundAIGeneration,
}))

mock.module('@/config/supabase/server', () => ({
  createServerSupabaseClient: mock(() => Promise.resolve({
    auth: { getUser: () => Promise.resolve({ data: { user: { id: 'test-user-id' } }, error: null }) },
  })),
}))

// Spread the real module so other test files that import it still see every export.
const actualGeminiClient = await import('@/services/geminiClient')
mock.module('@/services/geminiClient', () => ({
  ...actualGeminiClient,
  generateContentWithRotation: mockGenerateContentWithRotation,
  uploadFileWithRotation: mockUploadFileWithRotation,
  getApiKeyCount: () => 1,
}))

const { POST } = await import('@/app/api/generate-reviewer/route')

function createFormDataRequest(data: { textContent?: string; file?: File }): NextRequest {
  const formData = new FormData()
  if (data.textContent !== undefined) formData.append('textContent', data.textContent)
  if (data.file) formData.append('file', data.file)
  formData.append('cf-turnstile-response', 'test-turnstile-token')
  return new NextRequest('http://localhost:3000/api/generate-reviewer', { method: 'POST', body: formData })
}

type Part = { text?: string; inlineData?: { mimeType: string; data: string }; fileData?: unknown }

describe('POST /api/generate-reviewer (file input)', () => {
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    globalThis.fetch = mock((url: string | URL | Request) => {
      if (String(url).includes('challenges.cloudflare.com/turnstile/v0/siteverify')) {
        return Promise.resolve(new Response(JSON.stringify({ success: true, hostname: 'localhost' }), { status: 200 }))
      }
      return originalFetch(url)
    }) as unknown as typeof fetch
    mockCheckAndIncrementAIUsage.mockClear()
    mockGenerateContentWithRotation.mockClear()
    mockUploadFileWithRotation.mockClear()
    mockRefundAIGeneration.mockClear()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it.each([
    ['application/pdf', 'notes.pdf'],
    ['image/png', 'page.png'],
  ])('sends a %s file inline to Gemini and does not use the Files API', async (mimeType, name) => {
    const bytes = new Uint8Array([37, 80, 68, 70, 45, 49, 46, 52, 0, 255, 128, 10])
    const response = await POST(createFormDataRequest({ file: new File([bytes], name, { type: mimeType }) }))

    expect(response.status).toBe(200)
    expect(mockUploadFileWithRotation).not.toHaveBeenCalled()
    expect(mockGenerateContentWithRotation).toHaveBeenCalledTimes(1)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const callArgs = (mockGenerateContentWithRotation.mock.calls as any[])[0]?.[0] as {
      contents: Array<{ parts: Part[] }>
    }
    const parts = callArgs.contents[0].parts
    expect(parts[0].inlineData).toEqual({ mimeType, data: Buffer.from(bytes).toString('base64') })
    expect(parts[0].fileData).toBeUndefined()
    expect(parts[1].text).toContain('Extract EVERY SINGLE term')

    const body = await response.json()
    expect(body.categories).toHaveLength(1)
  })

  it('asks Gemini for the fallback model list, not a single model', async () => {
    await POST(createFormDataRequest({ textContent: 'Cells are the basic unit of life.' }))

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const callArgs = (mockGenerateContentWithRotation.mock.calls as any[])[0]?.[0] as { model: string[] }
    expect(callArgs.model).toEqual(['gemini-2.5-flash-lite', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'])
  })

  it('returns 503 with the busy message and refunds when every Gemini model is overloaded', async () => {
    mockGenerateContentWithRotation.mockRejectedValueOnce(new GeminiBusyError())

    const response = await POST(createFormDataRequest({ textContent: 'Cells are the basic unit of life.' }))

    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ error: 'The AI service is busy right now. Please try again in a minute.' })
    expect(mockRefundAIGeneration).toHaveBeenCalledTimes(1)
  })

  it('still sends text content as plain text', async () => {
    const response = await POST(createFormDataRequest({ textContent: 'Cells are the basic unit of life.' }))

    expect(response.status).toBe(200)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const callArgs = (mockGenerateContentWithRotation.mock.calls as any[])[0]?.[0] as {
      contents: Array<{ parts: Part[] }>
    }
    expect(callArgs.contents[0].parts[0].text).toContain('Cells are the basic unit of life.')
    expect(callArgs.contents[0].parts[0].inlineData).toBeUndefined()
  })
})
