import { supabase } from './supabase'
import type { UserSettings } from '../types/kioku'

const SETTINGS_CACHE_PREFIX = 'kioku-user-settings:'

function getCacheKey(userId: string): string {
  return `${SETTINGS_CACHE_PREFIX}${userId}`
}

/**
 * Synchronously reads the cached `simple_grading_mode` flag from localStorage
 * so the app and study screen initialize with zero flicker.
 */
export function readCachedSimpleGradingMode(userId: string): boolean {
  try {
    const raw = window.localStorage.getItem(getCacheKey(userId))
    if (!raw) return false
    const parsed = JSON.parse(raw) as { simple_grading_mode?: unknown }
    return Boolean(parsed.simple_grading_mode)
  } catch {
    return false
  }
}

export function writeCachedUserSettings(settings: UserSettings): void {
  try {
    window.localStorage.setItem(
      getCacheKey(settings.user_id),
      JSON.stringify({ simple_grading_mode: settings.simple_grading_mode }),
    )
  } catch {
    // Ignore storage write errors
  }
}

/**
 * Fetches global settings from `public.user_settings`, defaulting to
 * `{ simple_grading_mode: false }` if no row exists yet, and refreshes local cache.
 */
export async function fetchUserSettings(userId: string): Promise<UserSettings> {
  const { data, error } = await supabase
    .from('user_settings')
    .select('user_id, simple_grading_mode')
    .eq('user_id', userId)
    .maybeSingle()

  if (error) {
    throw new Error(error.message)
  }

  const settings: UserSettings = {
    user_id: userId,
    simple_grading_mode: Boolean(data?.simple_grading_mode),
  }

  writeCachedUserSettings(settings)
  return settings
}

/**
 * Upserts `user_settings.simple_grading_mode` and updates the local cache.
 */
export async function updateSimpleGradingMode(
  userId: string,
  enabled: boolean,
): Promise<UserSettings> {
  const { data, error } = await supabase
    .from('user_settings')
    .upsert(
      {
        user_id: userId,
        simple_grading_mode: enabled,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'user_id' },
    )
    .select('user_id, simple_grading_mode')
    .single()

  if (error) {
    throw new Error(error.message)
  }

  const settings: UserSettings = {
    user_id: userId,
    simple_grading_mode: Boolean(data?.simple_grading_mode),
  }

  writeCachedUserSettings(settings)
  return settings
}
