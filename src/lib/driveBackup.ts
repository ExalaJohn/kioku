import { formatFriendlyError } from './errors'
import { supabase } from './supabase'

export const DRIVE_OAUTH_STATE_KEY = 'kioku-drive-oauth-state'
export const DRIVE_CALLBACK_PATH = '/drive-callback'
export const AUTO_BACKUP_INTERVAL_MS = 24 * 60 * 60 * 1000
const AUTO_BACKUP_SESSION_KEY_PREFIX = 'kioku-drive-auto-checked:'

export class DriveReauthError extends Error {
  constructor(
    message = 'Google Drive access expired or was revoked. Please reconnect Google Drive.',
  ) {
    super(message)
    this.name = 'DriveReauthError'
  }
}

export interface DriveStatus {
  connected: boolean
  lastBackupAt: string | null
  autoBackupEnabled: boolean
}

export type DriveBackupResult =
  | {
      skipped: true
      reason: 'disabled' | 'recent' | 'empty'
      lastBackupAt?: string | null
    }
  | {
      skipped: false
      file: DriveBackupFile
      prunedCount: number
    }

export interface DriveBackupFile {
  id: string
  name: string
  size?: string
  createdTime?: string
}

export interface RestoreCounts {
  note_types: number
  decks: number
  notes: number
  cards: number
  revlog: number
}

export interface KiokuBackupFileSummary {
  exportedAt: string | null
  noteTypes: number
  decks: number
  notes: number
  cards: number
  revlog: number
}

export interface DriveCallbackJob {
  promise: Promise<{ ok: true } | { ok: false; error: string }>
}

let activeDriveCallbackJob: DriveCallbackJob | null = null
const autoBackupSessionJobs = new Map<
  string,
  Promise<{ reauthRequired: boolean }>
>()

export function getDriveRedirectUri(): string {
  return `${window.location.origin}${DRIVE_CALLBACK_PATH}`
}

function generateOAuthState(): string {
  const bytes = new Uint8Array(24)
  window.crypto.getRandomValues(bytes)
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

export function startGoogleDriveOAuth(): void {
  const clientId = (import.meta.env.VITE_GOOGLE_CLIENT_ID as string | undefined)?.trim()
  if (!clientId) {
    throw new Error(
      'Google Drive is not configured yet (missing VITE_GOOGLE_CLIENT_ID).',
    )
  }

  const state = generateOAuthState()
  try {
    window.sessionStorage.setItem(DRIVE_OAUTH_STATE_KEY, state)
  } catch {
    throw new Error('Unable to access session storage to start Google sign-in.')
  }

  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: getDriveRedirectUri(),
    response_type: 'code',
    scope: 'https://www.googleapis.com/auth/drive.file',
    access_type: 'offline',
    prompt: 'consent',
    state,
  })

  window.location.assign(
    `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`,
  )
}

async function invokeGoogleDrive<T>(
  body: Record<string, unknown>,
): Promise<T> {
  const { data, error } = await supabase.functions.invoke('google-drive', {
    method: 'POST',
    body,
  })

  if (error) {
    const maybeContext = (error as { context?: Response }).context
    if (maybeContext && typeof maybeContext.json === 'function') {
      try {
        const errBody = (await maybeContext.clone().json()) as { error?: string }
        if (errBody?.error === 'DRIVE_REAUTH_REQUIRED') {
          throw new DriveReauthError()
        }
        if (typeof errBody?.error === 'string' && errBody.error.trim()) {
          throw new Error(errBody.error)
        }
      } catch (innerErr) {
        if (innerErr instanceof DriveReauthError) {
          throw innerErr
        }
        if (innerErr instanceof Error && innerErr.message !== error.message) {
          throw innerErr
        }
      }
    }
    throw new Error(error.message || 'Google Drive request failed.')
  }

  if (
    typeof data === 'object' &&
    data !== null &&
    'error' in data &&
    typeof (data as { error?: unknown }).error === 'string'
  ) {
    const serverErr = (data as { error: string }).error
    if (serverErr === 'DRIVE_REAUTH_REQUIRED') {
      throw new DriveReauthError()
    }
    throw new Error(serverErr)
  }

  return data as T
}

export async function getDriveStatus(): Promise<DriveStatus> {
  const res = await invokeGoogleDrive<{
    connected: boolean
    lastBackupAt: string | null
    autoBackupEnabled?: boolean
  }>({ action: 'status' })
  return {
    connected: Boolean(res.connected),
    lastBackupAt: res.lastBackupAt ?? null,
    autoBackupEnabled: res.autoBackupEnabled ?? true,
  }
}

export async function setDriveAutoBackup(
  enabled: boolean,
): Promise<{ autoBackupEnabled: boolean }> {
  return invokeGoogleDrive<{ autoBackupEnabled: boolean }>({
    action: 'set-auto-backup',
    enabled,
  })
}

export async function exchangeDriveCode(
  code: string,
  redirectUri: string,
): Promise<{ connected: boolean }> {
  return invokeGoogleDrive<{ connected: boolean }>({
    action: 'exchange-code',
    code,
    redirectUri,
  })
}

export async function disconnectDrive(): Promise<void> {
  await invokeGoogleDrive<{ connected: boolean }>({ action: 'disconnect' })
}

export async function backupToDrive(options?: {
  auto?: boolean
}): Promise<DriveBackupResult> {
  return invokeGoogleDrive<DriveBackupResult>({
    action: 'backup',
    auto: Boolean(options?.auto),
  })
}

export function isAutoBackupDue(lastBackupAt: string | null | undefined): boolean {
  if (!lastBackupAt) return true
  const lastMs = Date.parse(lastBackupAt)
  if (Number.isNaN(lastMs)) return true
  return Date.now() - lastMs >= AUTO_BACKUP_INTERVAL_MS
}

/**
 * Runs the silent once-per-session daily auto-backup check for a signed-in user.
 * Guarded by both an in-memory promise map (StrictMode-safe) and sessionStorage.
 */
export function runBackgroundAutoBackupCheck(
  userId: string,
): Promise<{ reauthRequired: boolean }> | null {
  const existing = autoBackupSessionJobs.get(userId)
  if (existing) {
    return existing
  }

  const storageKey = `${AUTO_BACKUP_SESSION_KEY_PREFIX}${userId}`
  try {
    if (window.sessionStorage.getItem(storageKey) === '1') {
      return null
    }
    window.sessionStorage.setItem(storageKey, '1')
  } catch {
    // Proceed with in-memory guard if sessionStorage is unavailable.
  }

  const job = (async (): Promise<{ reauthRequired: boolean }> => {
    try {
      const status = await getDriveStatus()
      if (!status.connected || !status.autoBackupEnabled) {
        return { reauthRequired: false }
      }
      if (!isAutoBackupDue(status.lastBackupAt)) {
        return { reauthRequired: false }
      }
      await backupToDrive({ auto: true })
      return { reauthRequired: false }
    } catch (err: unknown) {
      if (err instanceof DriveReauthError) {
        return { reauthRequired: true }
      }
      return { reauthRequired: false }
    }
  })()

  autoBackupSessionJobs.set(userId, job)
  return job
}

export function getBackupKind(fileName: string): 'auto' | 'manual' | null {
  if (fileName.startsWith('kioku-auto-')) return 'auto'
  if (fileName.startsWith('kioku-backup-')) return 'manual'
  return null
}

export async function listDriveBackups(): Promise<DriveBackupFile[]> {
  const res = await invokeGoogleDrive<{ files?: DriveBackupFile[] }>({
    action: 'list-backups',
  })
  return Array.isArray(res.files) ? res.files : []
}

export async function downloadDriveBackup(fileId: string): Promise<unknown> {
  return invokeGoogleDrive<unknown>({
    action: 'download-backup',
    fileId,
  })
}

export async function restoreFromDriveBackup(
  fileId: string,
): Promise<RestoreCounts> {
  const res = await invokeGoogleDrive<{ restored: RestoreCounts }>({
    action: 'restore-backup',
    fileId,
  })
  return res.restored
}

export async function restoreFromLocalBackup(
  backup: unknown,
): Promise<RestoreCounts> {
  const res = await invokeGoogleDrive<{ restored: RestoreCounts }>({
    action: 'restore-backup',
    backup,
  })
  return res.restored
}

export function hasPendingDriveCallback(): boolean {
  if (activeDriveCallbackJob) return true
  if (typeof window === 'undefined') return false
  return window.location.pathname.replace(/\/+$/, '') === DRIVE_CALLBACK_PATH
}

/**
 * Captures and processes `/drive-callback` once in a StrictMode-safe way:
 * cleans the URL via `history.replaceState`, validates CSRF `state`, and ensures
 * the single-use OAuth `code` is exchanged at most once.
 */
export function getOrStartDriveCallbackJob(): DriveCallbackJob | null {
  if (activeDriveCallbackJob) {
    return activeDriveCallbackJob
  }

  const normalizedPath = window.location.pathname.replace(/\/+$/, '')
  if (normalizedPath !== DRIVE_CALLBACK_PATH) {
    return null
  }

  const params = new URLSearchParams(window.location.search)
  const code = params.get('code')?.trim() ?? ''
  const returnedState = params.get('state')?.trim() ?? ''
  const oauthError = params.get('error')?.trim() ?? ''

  let expectedState: string | null = null
  try {
    expectedState = window.sessionStorage.getItem(DRIVE_OAUTH_STATE_KEY)
    window.sessionStorage.removeItem(DRIVE_OAUTH_STATE_KEY)
  } catch {
    expectedState = null
  }

  window.history.replaceState({}, '', '/')

  const redirectUri = getDriveRedirectUri()

  const promise: Promise<{ ok: true } | { ok: false; error: string }> = (async () => {
    if (oauthError) {
      return {
        ok: false as const,
        error:
          oauthError === 'access_denied'
            ? 'Google Drive connection was cancelled.'
            : `Google Drive authorization failed (${oauthError}).`,
      }
    }

    if (!expectedState || !returnedState || returnedState !== expectedState) {
      return {
        ok: false as const,
        error:
          'Security verification failed (OAuth state mismatch). Please try connecting again.',
      }
    }

    if (!code) {
      return {
        ok: false as const,
        error: 'Google did not return an authorization code. Please try again.',
      }
    }

    try {
      await exchangeDriveCode(code, redirectUri)
      return { ok: true as const }
    } catch (err: unknown) {
      return {
        ok: false as const,
        error: formatFriendlyError(
          err,
          'Unable to finish connecting Google Drive. Please try again.',
        ),
      }
    }
  })()

  activeDriveCallbackJob = { promise }
  return activeDriveCallbackJob
}

export function clearDriveCallbackJob(): void {
  activeDriveCallbackJob = null
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function validateLocalBackupJson(raw: unknown): {
  payload: Record<string, unknown>
  summary: KiokuBackupFileSummary
} {
  if (!isPlainObject(raw)) {
    throw new Error('This file is not a valid Kioku backup JSON object.')
  }

  if (raw.version !== 1) {
    throw new Error('Unsupported backup version. Expected a Kioku v1 backup file.')
  }

  if (!isPlainObject(raw.data)) {
    throw new Error('Invalid backup file: missing collection data.')
  }

  const requiredTables = ['note_types', 'decks', 'notes', 'cards', 'revlog'] as const
  for (const table of requiredTables) {
    if (!Array.isArray(raw.data[table])) {
      throw new Error(`Invalid backup file: missing "${table}" list.`)
    }
  }

  return {
    payload: raw,
    summary: {
      exportedAt: typeof raw.exportedAt === 'string' ? raw.exportedAt : null,
      noteTypes: (raw.data.note_types as unknown[]).length,
      decks: (raw.data.decks as unknown[]).length,
      notes: (raw.data.notes as unknown[]).length,
      cards: (raw.data.cards as unknown[]).length,
      revlog: (raw.data.revlog as unknown[]).length,
    },
  }
}

export function triggerJsonFileDownload(data: unknown, fileName: string): void {
  const safeName = fileName.endsWith('.json') ? fileName : `${fileName}.json`
  const json = JSON.stringify(data, null, 2)
  const blob = new Blob([json], { type: 'application/json;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = safeName
  document.body.appendChild(anchor)
  anchor.click()
  document.body.removeChild(anchor)
  URL.revokeObjectURL(url)
}

export function formatBackupTimestamp(iso: string | null | undefined): string {
  if (!iso) return 'Never'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(date)
}

export function formatBackupSize(size: string | number | undefined): string {
  const bytes = typeof size === 'string' ? Number(size) : size
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    return ''
  }
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}
