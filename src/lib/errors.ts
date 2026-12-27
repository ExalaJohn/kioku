/**
 * Translates raw Supabase / Postgres / network errors into concise,
 * human-readable messages per DESIGN.md.
 */
export function formatFriendlyError(error: unknown, fallback: string): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : ''

  if (!raw) return fallback

  const lower = raw.toLowerCase()

  if (lower.includes('invalid login credentials')) {
    return 'Incorrect email or password. Please try again.'
  }
  if (lower.includes('email not confirmed')) {
    return 'Please confirm your email address before logging in.'
  }
  if (lower.includes('user already registered')) {
    return 'An account with this email already exists. Try logging in instead.'
  }
  if (lower.includes('password should be at least')) {
    return 'Password must be at least 6 characters.'
  }
  if (
    lower.includes('foreign key constraint') ||
    lower.includes('violates foreign key') ||
    lower.includes('23503')
  ) {
    return 'This item is still referenced by existing notes or cards and cannot be deleted yet.'
  }
  if (lower.includes('duplicate key') || lower.includes('23505')) {
    return 'An item with that name already exists.'
  }
  if (lower.includes('row-level security') || lower.includes('42501')) {
    return 'You do not have permission to perform this action. Try logging in again.'
  }
  if (
    lower.includes('failed to fetch') ||
    lower.includes('networkerror') ||
    lower.includes('load failed')
  ) {
    return 'Unable to reach the server. Check your internet connection and try again.'
  }
  if (
    lower.includes('pgrst') ||
    lower.includes('relation "') ||
    lower.includes('syntax error') ||
    lower.includes('column "')
  ) {
    return fallback
  }

  return raw
}
