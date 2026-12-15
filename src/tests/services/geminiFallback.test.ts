import { describe, expect, it } from 'bun:test'
import {
  GEMINI_EXTRACTION_MODELS,
  GeminiBusyError,
  classifyGeminiError,
  runWithFallback,
} from '@/services/geminiFallback'

const BUSY_503 =
  '{"error":{"code":503,"message":"This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.","status":"UNAVAILABLE"}}'

const noSleep = () => Promise.resolve()
const quiet = () => {}

type Call = { model: string; keyIndex: number }

/** Runs the fallback with a scripted attempt function; records every call. */
function run(
  script: (call: Call, signal: AbortSignal) => Promise<{ text: string }>,
  extra: Partial<Parameters<typeof runWithFallback<{ text: string }>>[0]> = {},
) {
  const calls: Call[] = []
  const promise = runWithFallback<{ text: string }>({
    keyCount: 1,
    models: ['m1', 'm2', 'm3'],
    sleep: noSleep,
    log: quiet,
    attempt: ({ model, keyIndex, signal }) => {
      const call = { model, keyIndex }
      calls.push(call)
      return script(call, signal)
    },
    ...extra,
  })
  return { calls, promise }
}

describe('classifyGeminiError', () => {
  it('treats overload and server errors as transient classes', () => {
    expect(classifyGeminiError(new Error(BUSY_503))).toBe('overloaded')
    expect(classifyGeminiError(Object.assign(new Error('x'), { status: 503 }))).toBe('overloaded')
    expect(classifyGeminiError(new Error('The model is overloaded'))).toBe('overloaded')
    expect(classifyGeminiError(new Error('{"error":{"code":500,"status":"INTERNAL"}}'))).toBe('server_error')
    expect(classifyGeminiError(new TypeError('fetch failed'))).toBe('network')
    expect(classifyGeminiError(new Error('read ECONNRESET'))).toBe('network')
  })

  it('keeps quota and dead-key handling', () => {
    expect(classifyGeminiError(new Error('429 Too Many Requests'))).toBe('quota')
    expect(classifyGeminiError(new Error('RESOURCE_EXHAUSTED'))).toBe('quota')
    expect(classifyGeminiError(new Error('API key not valid. Please pass a valid API key.'))).toBe('invalid_key')
  })

  it('fails fast on prompt, safety and bad-request errors', () => {
    expect(classifyGeminiError(new Error('{"error":{"code":400,"message":"Request contains an invalid argument."}}'))).toBe('fatal')
    expect(classifyGeminiError(new Error('{"error":{"code":400,"message":"internal field is missing"}}'))).toBe('fatal')
    expect(classifyGeminiError(new Error('safety filter blocked the prompt'))).toBe('fatal')
    expect(classifyGeminiError(new Error('maxOutputTokens must be below 65536 and 5000 or more'))).toBe('fatal')
  })
})

describe('GEMINI_EXTRACTION_MODELS', () => {
  it('lists only models that are live and not retired, primary first', () => {
    expect(GEMINI_EXTRACTION_MODELS).toEqual(['gemini-2.5-flash-lite', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'])
  })
})

describe('runWithFallback', () => {
  it('falls back to the next model after a 503 and returns its result', async () => {
    const { calls, promise } = run(async ({ model }) => {
      if (model === 'm1') throw new Error(BUSY_503)
      return { text: `from ${model}` }
    })

    const result = await promise
    expect(result).toEqual({ text: 'from m2', model: 'm2', keyIndex: 0 })
    expect(calls.map((c) => c.model)).toEqual(['m1', 'm2'])
  })

  it('tries the next key on the same model before moving to the next model', async () => {
    const { calls, promise } = run(
      async ({ model, keyIndex }) => {
        if (model === 'm1' || (model === 'm2' && keyIndex === 0)) throw new Error(BUSY_503)
        return { text: 'ok' }
      },
      { keyCount: 2, preferredKeyIndex: 1 },
    )

    const result = await promise
    expect(calls.map((c) => `${c.model}:${c.keyIndex}`)).toEqual(['m1:1', 'm1:0', 'm2:1'])
    expect(result.model).toBe('m2')
    expect(result.keyIndex).toBe(1)
  })

  it('waits about 0.5 s, then about 1.5 s, with jitter between transient retries', async () => {
    const waits: number[] = []
    const { promise } = run(
      async ({ model }) => {
        if (model !== 'm3') throw new Error(BUSY_503)
        return { text: 'ok' }
      },
      { sleep: (ms) => { waits.push(ms); return Promise.resolve() }, random: () => 0.5 },
    )

    await promise
    expect(waits).toEqual([500, 1500])

    const jittered: number[] = []
    const lowHigh = [0, 0.999]
    await run(
      async ({ model }) => {
        if (model !== 'm3') throw new Error(BUSY_503)
        return { text: 'ok' }
      },
      { sleep: (ms) => { jittered.push(ms); return Promise.resolve() }, random: () => lowHigh.shift() ?? 0.5 },
    ).promise
    expect(jittered[0]).toBe(375)
    expect(jittered[1]).toBeGreaterThan(1800)
  })

  it('throws GeminiBusyError when every model and key is overloaded', async () => {
    const { calls, promise } = run(async () => { throw new Error(BUSY_503) }, { keyCount: 2 })

    await expect(promise).rejects.toBeInstanceOf(GeminiBusyError)
    expect(calls).toHaveLength(6)
  })

  it('fails fast on a 400 with no fallback', async () => {
    const bad = new Error('{"error":{"code":400,"message":"Request contains an invalid argument.","status":"INVALID_ARGUMENT"}}')
    const { calls, promise } = run(async () => { throw bad }, { keyCount: 2 })

    await expect(promise).rejects.toBe(bad)
    expect(calls).toHaveLength(1)
  })

  it('falls back when an attempt hangs past its own timeout', async () => {
    let firstSignal: AbortSignal | undefined
    const { calls, promise } = run(
      async ({ model }, signal) => {
        if (model === 'm1') {
          firstSignal = signal
          return new Promise<{ text: string }>(() => {}) // never settles
        }
        return { text: 'from m2' }
      },
      { attemptTimeoutMs: { first: 20, rest: 20 } },
    )

    const result = await promise
    expect(result.text).toBe('from m2')
    expect(calls.map((c) => c.model)).toEqual(['m1', 'm2'])
    expect(firstSignal?.aborted).toBe(true)
  })

  it('reports GeminiBusyError when every attempt times out', async () => {
    const { calls, promise } = run(() => new Promise<{ text: string }>(() => {}), {
      attemptTimeoutMs: { first: 10, rest: 10 },
    })

    await expect(promise).rejects.toBeInstanceOf(GeminiBusyError)
    expect(calls).toHaveLength(3)
  })

  it('stops at once when the overall signal aborts, with no more attempts', async () => {
    const overall = new AbortController()
    const { calls, promise } = run(
      async () => {
        await Promise.resolve()
        overall.abort()
        throw new Error(BUSY_503)
      },
      { signal: overall.signal },
    )

    await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
    expect(calls).toHaveLength(1)
  })

  it('does not call Gemini when the signal is already aborted', async () => {
    const overall = new AbortController()
    overall.abort()
    const { calls, promise } = run(async () => ({ text: 'ok' }), { signal: overall.signal })

    await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
    expect(calls).toHaveLength(0)
  })

  it('keeps rotating keys on quota errors without waiting, and is not reported as busy', async () => {
    const waits: number[] = []
    const { calls, promise } = run(
      async () => { throw new Error('429 RESOURCE_EXHAUSTED') },
      { keyCount: 2, sleep: (ms) => { waits.push(ms); return Promise.resolve() } },
    )

    const error = await promise.catch((e: unknown) => e)
    expect(error).not.toBeInstanceOf(GeminiBusyError)
    expect((error as Error).message).toContain('All API keys exhausted')
    expect(calls).toHaveLength(6)
    expect(waits).toEqual([])
  })

  it('does not log request content', async () => {
    const lines: string[] = []
    await run(
      async ({ model }) => {
        if (model === 'm1') throw new Error(`${BUSY_503} secret-user-text`)
        return { text: 'ok' }
      },
      { log: (line) => lines.push(line) },
    ).promise

    expect(lines).toEqual([
      '[GeminiClient] model=m1 key=1/1 failed class=overloaded',
      '[GeminiClient] model=m2 key=1/1 ok',
    ])
  })
})
