import { NextResponse } from 'next/server'
import { getRemainingAIGenerations } from '@/services/rateLimit'
import { authenticateRequest } from '@/lib/auth/requestAuth'

export async function GET(request: Request) {
  const auth = await authenticateRequest(request, { unauthorizedError: 'Unauthorized' })
  if (auth instanceof NextResponse) return auth

  const usage = await getRemainingAIGenerations(auth.supabase, auth.user)
  if (usage.unavailable) {
    return NextResponse.json({ error: 'Usage service unavailable' }, { status: 503 })
  }

  return NextResponse.json({
    remaining: usage.remaining,
    resetAt: usage.resetAt.toISOString(),
  })
}
