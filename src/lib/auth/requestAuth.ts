import { NextResponse } from 'next/server'
import { createClient, type SupabaseClient, type User } from '@supabase/supabase-js'
import { createServerSupabaseClient } from '@/config/supabase/server'
import { forbiddenUnlessSameOrigin } from './assertSameOrigin'

export interface RequestAuth {
  supabase: SupabaseClient
  user: User
}

/** Returns the token from `Authorization: Bearer <token>`, or null. */
export function getBearerToken(request: Request): string | null {
  const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(request.headers.get('authorization') ?? '')
  return match ? match[1] : null
}

/** True when the header uses the Bearer scheme, even if the token is empty. */
export function hasBearerScheme(request: Request): boolean {
  return /^Bearer(\s|$)/i.test(request.headers.get('authorization') ?? '')
}

/**
 * Authenticates an API request in one of two modes.
 *
 * - `Authorization: Bearer <supabase access token>` (native apps): no CSRF
 *   check, because browsers never attach this header on their own. The token
 *   is verified with Supabase and every later query runs as that user.
 * - Otherwise (browsers): same-origin check, then the cookie session.
 *
 * Returns the Supabase client and user, or a ready-made error response.
 */
export async function authenticateRequest(
  request: Request,
  { unauthorizedError = 'Not authenticated' }: { unauthorizedError?: string } = {},
): Promise<RequestAuth | NextResponse> {
  const unauthorized = () =>
    NextResponse.json({ error: unauthorizedError }, { status: 401 })

  if (hasBearerScheme(request)) {
    const token = getBearerToken(request)
    if (!token) return unauthorized()

    const supabase = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
      {
        global: { headers: { Authorization: `Bearer ${token}` } },
        auth: { persistSession: false, autoRefreshToken: false },
      },
    )
    const { data: { user }, error } = await supabase.auth.getUser(token)
    if (error || !user) return unauthorized()

    // The proxy enforces this lockout for cookie sessions only.
    const { data: profile } = await supabase
      .from('profiles')
      .select('deleted_at')
      .eq('id', user.id)
      .maybeSingle()
    if (profile?.deleted_at) {
      return NextResponse.json(
        { error: 'Account is scheduled for deletion. Visit /account to cancel.' },
        { status: 403 },
      )
    }

    return { supabase, user }
  }

  const csrf = forbiddenUnlessSameOrigin(request)
  if (csrf) return csrf

  const supabase = await createServerSupabaseClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return unauthorized()

  return { supabase, user }
}
