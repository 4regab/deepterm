/**
 * Integration Tests for generate-cards API Route
 * 
 * These tests follow TDD principles and FIRST guidelines:
 * - Fast: Mocks external AI service
 * - Independent: Each test has isolated state
 * - Repeatable: Deterministic mocks
 * - Self-validating: Clear expect assertions
 * - Timely: Written to verify API contract
 */

import { describe, it, expect, beforeEach, mock, afterEach } from 'bun:test'
import { NextRequest } from 'next/server'
import { mockGeminiResponse, resetAllMocks } from '../setup'
import { GeminiBusyError } from '@/services/geminiFallback'

// Mock the dependencies before importing the route
const mockCheckAndIncrementAIUsage = mock(() => Promise.resolve({ 
  allowed: true, 
  remaining: 9, 
  resetAt: new Date(),
  userId: 'test-user-id',
  authenticated: true,
  unavailable: false,
}))

const mockGenerateContentWithRotation = mock(() => Promise.resolve({
  text: mockGeminiResponse.text
}))

// Kept only to prove the route no longer touches the Files API for PDFs and images.
const mockUploadFileWithRotation = mock(() => Promise.reject(new Error('Files API must not be used')))

const mockGetApiKeyCount = mock(() => 1)
const mockRefundAIGeneration = mock(() => Promise.resolve(true))

// Mock modules before importing the route
mock.module('@/services/rateLimit', () => ({
  checkAndIncrementAIUsage: mockCheckAndIncrementAIUsage,
  refundAIGeneration: mockRefundAIGeneration,
}))

// The route authenticates through the cookie client; give it a signed-in user.
mock.module('@/config/supabase/server', () => ({
  createServerSupabaseClient: mock(() => Promise.resolve({
    auth: { getUser: () => Promise.resolve({ data: { user: { id: 'test-user-id' } }, error: null }) },
  })),
}))

mock.module('@/services/geminiClient', () => ({
  generateContentWithRotation: mockGenerateContentWithRotation,
  uploadFileWithRotation: mockUploadFileWithRotation,
  getApiKeyCount: mockGetApiKeyCount,
  Type: { ARRAY: 'ARRAY', OBJECT: 'OBJECT', STRING: 'STRING' },
}))

// Import the actual route handler AFTER mocking dependencies
import { POST } from '@/app/api/generate-cards/route'

/**
 * Helper to create a NextRequest with FormData
 */
function createFormDataRequest(data: { textContent?: string; file?: File }): NextRequest {
  const formData = new FormData()
  
  if (data.textContent !== undefined) {
    formData.append('textContent', data.textContent)
  }
  
  if (data.file) {
    formData.append('file', data.file)
  }

  formData.append('cf-turnstile-response', 'test-turnstile-token')
  
  return new NextRequest('http://localhost:3000/api/generate-cards', {
    method: 'POST',
    body: formData,
  })
}

describe('POST /api/generate-cards', () => {
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    globalThis.fetch = mock((url: string | URL | Request) => {
      if (String(url).includes('challenges.cloudflare.com/turnstile/v0/siteverify')) {
        return Promise.resolve(
          new Response(JSON.stringify({ success: true, hostname: 'localhost' }), { status: 200 }),
        )
      }
      return originalFetch(url)
    }) as unknown as typeof fetch
    resetAllMocks()
    mockCheckAndIncrementAIUsage.mockClear()
    mockGenerateContentWithRotation.mockClear()
    mockUploadFileWithRotation.mockClear()
    mockGetApiKeyCount.mockClear()
    mockRefundAIGeneration.mockClear()
    
    // Reset to default successful responses
    mockGetApiKeyCount.mockReturnValue(1)
    mockCheckAndIncrementAIUsage.mockResolvedValue({ 
      allowed: true, 
      remaining: 9, 
      resetAt: new Date(),
      userId: 'test-user-id',
      authenticated: true,
      unavailable: false,
    })
    mockGenerateContentWithRotation.mockResolvedValue({
      text: mockGeminiResponse.text
    })
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    mock.restore()
  })

  describe('API Key Configuration', () => {
    it('should return 500 when no API keys are configured', async () => {
      mockGetApiKeyCount.mockReturnValue(0)
      
      const request = createFormDataRequest({ textContent: 'Test content' })
      const response = await POST(request)
      
      expect(response.status).toBe(500)
      const body = await response.json()
      expect(body.error).toBe('No Gemini API keys configured')
    })
  })

  describe('Rate Limiting', () => {
    it('should return 429 when rate limit exceeded', async () => {
      const resetTime = new Date('2024-01-02T00:00:00Z')
      mockCheckAndIncrementAIUsage.mockResolvedValueOnce({ 
        allowed: false, 
        remaining: 0, 
        resetAt: resetTime,
        userId: 'test-user-id',
        authenticated: true,
        unavailable: false,
      })

      const request = createFormDataRequest({ textContent: 'Test content' })
      const response = await POST(request)
      
      expect(response.status).toBe(429)
      const body = await response.json()
      expect(body.error).toBe('Daily AI generation limit reached (10/day)')
      expect(body.remaining).toBe(0)
      expect(body.resetAt).toBe(resetTime.toISOString())
    })

    it('should return 503 when the rate limit service is unavailable', async () => {
      mockCheckAndIncrementAIUsage.mockResolvedValueOnce({
        allowed: false,
        remaining: 0,
        resetAt: new Date(),
        userId: 'test-user-id',
        authenticated: true,
        unavailable: true,
      })

      const request = createFormDataRequest({ textContent: 'Test content' })
      const response = await POST(request)

      expect(response.status).toBe(503)
      const body = await response.json()
      expect(body.error).toBe('Rate limit service unavailable. Please try again.')
    })

    it('should include remaining count in successful response', async () => {
      mockCheckAndIncrementAIUsage.mockResolvedValueOnce({ 
        allowed: true, 
        remaining: 5, 
        resetAt: new Date(),
        userId: 'test-user-id',
        authenticated: true,
        unavailable: false,
      })

      const request = createFormDataRequest({ textContent: 'Test content' })
      const response = await POST(request)
      
      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.remaining).toBe(5)
    })
  })

  describe('Input Validation', () => {
    it('should return 400 when no file or text content provided', async () => {
      const request = createFormDataRequest({})
      const response = await POST(request)
      
      expect(response.status).toBe(400)
      const body = await response.json()
      expect(body.error).toBe('No file or text content provided')
      expect(mockCheckAndIncrementAIUsage).not.toHaveBeenCalled()
    })

    it('should return 400 when text content exceeds maximum length', async () => {
      const longText = 'a'.repeat(100001) // Exceeds 100k character limit
      
      const request = createFormDataRequest({ textContent: longText })
      const response = await POST(request)
      
      expect(response.status).toBe(400)
      const body = await response.json()
      expect(body.error).toBe('Invalid input')
      expect(body.details).toBeDefined()
    })

    it('should accept valid text content', async () => {
      const request = createFormDataRequest({ textContent: 'Valid study material content' })
      const response = await POST(request)
      
      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.cards).toBeDefined()
      expect(Array.isArray(body.cards)).toBe(true)
    })
  })

  describe('File Validation', () => {
    it('should return 400 for unsupported file types', async () => {
      const textFile = new File(['test content'], 'test.txt', { type: 'text/plain' })
      
      const request = createFormDataRequest({ file: textFile })
      const response = await POST(request)
      
      expect(response.status).toBe(400)
      const body = await response.json()
      expect(body.error).toContain('Unsupported file type')
      expect(mockCheckAndIncrementAIUsage).not.toHaveBeenCalled()
    })

    it('should return 400 for files exceeding size limit', async () => {
      // Create a file larger than the generate upload ceiling (Vercel body limit headroom)
      const largeContent = new Uint8Array(5 * 1024 * 1024) // 5MB
      const largeFile = new File([largeContent], 'large.pdf', { type: 'application/pdf' })
      
      const request = createFormDataRequest({ file: largeFile })
      const response = await POST(request)
      
      expect(response.status).toBe(400)
      const body = await response.json()
      expect(body.error).toContain('File too large')
    })
  })

  describe('Successful Card Generation', () => {
    it.each([
      ['application/pdf', 'notes.pdf'],
      ['image/png', 'page.png'],
    ])('sends a %s file inline to Gemini and does not use the Files API', async (mimeType, name) => {
      const bytes = new Uint8Array([37, 80, 68, 70, 45, 49, 46, 52, 0, 255, 128, 10])
      const request = createFormDataRequest({ file: new File([bytes], name, { type: mimeType }) })

      const response = await POST(request)

      expect(response.status).toBe(200)
      expect(mockUploadFileWithRotation).not.toHaveBeenCalled()
      expect(mockGenerateContentWithRotation).toHaveBeenCalledTimes(1)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const callArgs = (mockGenerateContentWithRotation.mock.calls as any[])[0]?.[0] as {
        contents: Array<{ parts: Array<{ text?: string; inlineData?: { mimeType: string; data: string }; fileData?: unknown }> }>
      }
      const parts = callArgs.contents[0].parts
      expect(parts[0].inlineData).toEqual({ mimeType, data: Buffer.from(bytes).toString('base64') })
      expect(parts[0].fileData).toBeUndefined()
      expect(parts[1].text).toContain('Extract EVERY SINGLE term')
    })

    it('should return generated cards from text content', async () => {
      const request = createFormDataRequest({ textContent: 'Photosynthesis is the process by which plants convert sunlight into energy.' })
      const response = await POST(request)
      
      expect(response.status).toBe(200)
      const body = await response.json()
      
      expect(body.cards).toBeDefined()
      expect(Array.isArray(body.cards)).toBe(true)
      expect(body.cards.length).toBeGreaterThan(0)
      expect(body.cards[0]).toHaveProperty('term')
      expect(body.cards[0]).toHaveProperty('definition')
    })

    it('should call generateContentWithRotation with correct parameters', async () => {
      const testContent = 'Test study material'
      const request = createFormDataRequest({ textContent: testContent })
      
      await POST(request)
      
      expect(mockGenerateContentWithRotation).toHaveBeenCalledTimes(1)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const calls = (mockGenerateContentWithRotation.mock.calls as any[])
      expect(calls.length).toBeGreaterThan(0)
      
      const callArgs = calls[0]?.[0] as { model: string[]; contents: Array<{ parts: Array<{ text?: string }> }> } | undefined
      expect(callArgs).toBeDefined()
      expect(callArgs?.model).toEqual(['gemini-2.5-flash-lite', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'])
      expect(callArgs?.contents[0]?.parts[0]?.text).toContain(testContent)
    })
  })

  describe('AI Response Processing', () => {
    it('should parse valid JSON array from AI response', async () => {
      mockGenerateContentWithRotation.mockResolvedValueOnce({
        text: '[{"term": "Mitosis", "definition": "Cell division process"}]'
      })

      const request = createFormDataRequest({ textContent: 'Test content' })
      const response = await POST(request)
      
      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.cards).toEqual([{ term: 'Mitosis', definition: 'Cell division process' }])
    })

    it('should return 500 when AI response has extra text around JSON (structured output guarantees pure JSON)', async () => {
      // Note: With responseMimeType: "application/json" and responseSchema, Gemini returns pure JSON.
      // This test verifies the route correctly rejects malformed responses that shouldn't occur in production.
      mockGenerateContentWithRotation.mockResolvedValueOnce({
        text: 'Here are the flashcards: [{"term": "A", "definition": "B"}] Hope this helps!'
      })

      const request = createFormDataRequest({ textContent: 'Test content' })
      const response = await POST(request)
      
      // Route uses JSON.parse directly since structured output guarantees valid JSON
      // Extra text around JSON will fail parsing as expected
      expect(response.status).toBe(500)
      const body = await response.json()
      expect(body.error).toBe('Failed to parse AI response')
    })

    it('should return 500 when AI response has no valid JSON', async () => {
      mockGenerateContentWithRotation.mockResolvedValueOnce({
        text: 'Invalid response without JSON array'
      })

      const request = createFormDataRequest({ textContent: 'Test content' })
      const response = await POST(request)
      
      expect(response.status).toBe(500)
      const body = await response.json()
      expect(body.error).toBe('Failed to parse AI response')
    })
  })

  describe('Edge Cases', () => {
    it('should handle unicode content in cards', async () => {
      mockGenerateContentWithRotation.mockResolvedValueOnce({
        text: '[{"term": "数学", "definition": "Mathematics in Chinese"}]'
      })

      const request = createFormDataRequest({ textContent: '数学 means mathematics' })
      const response = await POST(request)
      
      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.cards[0].term).toBe('数学')
    })

    it('should handle special characters in cards', async () => {
      mockGenerateContentWithRotation.mockResolvedValueOnce({
        text: '[{"term": "Test & <tag>", "definition": "A \\"quoted\\" value"}]'
      })

      const request = createFormDataRequest({ textContent: 'Test content' })
      const response = await POST(request)
      
      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.cards[0].term).toBe('Test & <tag>')
    })

    it('should handle empty cards array from AI', async () => {
      mockGenerateContentWithRotation.mockResolvedValueOnce({
        text: '[]'
      })

      const request = createFormDataRequest({ textContent: 'Test content' })
      const response = await POST(request)
      
      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.cards).toEqual([])
    })

    it('should handle multiple cards in response', async () => {
      mockGenerateContentWithRotation.mockResolvedValueOnce({
        text: '[{"term": "Term1", "definition": "Def1"}, {"term": "Term2", "definition": "Def2"}, {"term": "Term3", "definition": "Def3"}]'
      })

      const request = createFormDataRequest({ textContent: 'Test content with multiple concepts' })
      const response = await POST(request)
      
      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.cards).toHaveLength(3)
    })
  })

  describe('Error Handling', () => {
    it('returns 503 with the busy message and refunds when every Gemini model is overloaded', async () => {
      mockGenerateContentWithRotation.mockRejectedValueOnce(new GeminiBusyError())

      const response = await POST(createFormDataRequest({ textContent: 'Test content' }))

      expect(response.status).toBe(503)
      expect(await response.json()).toEqual({ error: 'The AI service is busy right now. Please try again in a minute.' })
      expect(mockRefundAIGeneration).toHaveBeenCalledTimes(1)
    })

    it('should return 500 with sanitized error message on unexpected errors', async () => {
      mockGenerateContentWithRotation.mockRejectedValueOnce(new Error('Internal AI service error'))

      const request = createFormDataRequest({ textContent: 'Test content' })
      const response = await POST(request)
      
      expect(response.status).toBe(500)
      const body = await response.json()
      // Should return sanitized error, not internal details
      expect(body.error).toBe('Failed to generate cards. Please try again.')
    })
  })
})
