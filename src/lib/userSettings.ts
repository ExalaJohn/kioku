import { supabase } from './supabase'
import type { UserSettings } from '../types/kioku'
import { isTouchCapableDevice } from './touchGestures'

const SETTINGS_CACHE_PREFIX = 'kioku-user-settings:'

interface CachedUserPreferences {
  simple_grading_mode?: boolean
  touch_gestures_enabled?: boolean
}

function getCacheKey(userId: string): string {
  return `${SETTINGS_CACHE_PREFIX}${userId}`
}

function readCachedPreferences(userId: string): CachedUserPreferences {
  try {
    const raw = window.localStorage.getItem(getCacheKey(userId))
    if (!raw) return {}
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const prefs: CachedUserPreferences = {}
    if (typeof parsed.simple_grading_mode === 'boolean') {
      prefs.simple_grading_mode = parsed.simple_grading_mode
    }
    if (typeof parsed.touch_gestures_enabled === 'boolean') {
      prefs.touch_gestures_enabled = parsed.touch_gestures_enabled
    }
    return prefs
  } catch {
    return {}
  }
}

function writeCachedPreferences(
  userId: string,
  patch: Partial<CachedUserPreferences>,
): void {
  try {
    const existing = readCachedPreferences(userId)
    const merged: CachedUserPreferences = {
      ...existing,
      ...patch,
    }
    window.localStorage.setItem(getCacheKey(userId), JSON.stringify(merged))
  } catch {
    // Ignore storage write errors
  }
}

/**
 * Synchronously reads the cached `simple_grading_mode` flag from localStorage
 * so the app and study screen initialize with zero flicker.
 */
export function readCachedSimpleGradingMode(userId: string): boolean {
  return Boolean(readCachedPreferences(userId).simple_grading_mode)
}

/**
 * Reads the persisted Touch Gestures study preference from localStorage.
 * Defaults to ON for touch devices when not yet saved.
 */
export function readTouchGesturesEnabled(userId: string): boolean {
  const cached = readCachedPreferences(userId).touch_gestures_enabled
  if (typeof cached === 'boolean') {
    return cached
  }
  return isTouchCapableDevice()
}

/**
 * Saves the Touch Gestures study preference to localStorage alongside
 * existing study preferences.
 */
export function writeTouchGesturesEnabled(
  userId: string,
  enabled: boolean,
): void {
  writeCachedPreferences(userId, { touch_gestures_enabled: enabled })
}

export function writeCachedUserSettings(settings: UserSettings): void {
  writeCachedPreferences(settings.user_id, {
    simple_grading_mode: settings.simple_grading_mode,
  })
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
