import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2'

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers':
    'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token'
const GOOGLE_REVOKE_ENDPOINT = 'https://oauth2.googleapis.com/revoke'
const DRIVE_FILES_ENDPOINT = 'https://www.googleapis.com/drive/v3/files'
const DRIVE_UPLOAD_ENDPOINT = 'https://www.googleapis.com/upload/drive/v3/files'
const FOLDER_MIME_TYPE = 'application/vnd.google-apps.folder'

const ACCESS_TOKEN_BUFFER_MS = 2 * 60 * 1000
const AUTO_BACKUP_INTERVAL_MS = 24 * 60 * 60 * 1000
const MAX_AUTO_BACKUPS = 30
const MAX_MEDIA_SIZE_BYTES = 25 * 1024 * 1024
const AUTO_BACKUP_PREFIX = 'kioku-auto-'
const MANUAL_BACKUP_PREFIX = 'kioku-backup-'
const FETCH_PAGE_SIZE = 1000
const INSERT_BATCH_SIZE = 200
const VALID_MEDIA_KINDS = new Set(['image', 'audio', 'font'])

class DriveApiError extends Error {
  status: number
  code?: string

  constructor(message: string, status: number, code?: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

interface DriveTokenRow {
  user_id: string
  refresh_token: string
  access_token: string | null
  access_token_expires_at: string | null
  backup_folder_id: string | null
  media_folder_id: string | null
  last_backup_at: string | null
  auto_backup_enabled: boolean | null
}

interface UserMediaRow {
  id: string
  user_id: string
  filename: string
  drive_file_id: string
  mime_type: string
  size_bytes: number
  kind: 'image' | 'audio' | 'font'
  sha256: string | null
}

interface ValidatedBackupPayload {
  version: 1
  data: {
    note_types: Record<string, unknown>[]
    decks: Record<string, unknown>[]
    notes: Record<string, unknown>[]
    cards: Record<string, unknown>[]
    revlog: Record<string, unknown>[]
    user_media: Record<string, unknown>[]
    user_fonts: Record<string, unknown>[]
  }
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'application/json',
    },
  })
}

function getGoogleOAuthCredentials(): { clientId: string; clientSecret: string } {
  const clientId = Deno.env.get('GOOGLE_CLIENT_ID')
  const clientSecret = Deno.env.get('GOOGLE_CLIENT_SECRET')
  if (!clientId || !clientSecret) {
    throw new DriveApiError('Google Drive server credentials are missing.', 500)
  }
  return { clientId, clientSecret }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function formatBackupFileName(date: Date, isAuto: boolean): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  const yyyy = date.getUTCFullYear()
  const mm = pad(date.getUTCMonth() + 1)
  const dd = pad(date.getUTCDate())
  const hh = pad(date.getUTCHours())
  const min = pad(date.getUTCMinutes())
  const prefix = isAuto ? AUTO_BACKUP_PREFIX : MANUAL_BACKUP_PREFIX
  return `${prefix}${yyyy}-${mm}-${dd}-${hh}${min}.json`
}

async function getValidAccessToken(
  admin: SupabaseClient,
  userId: string,
): Promise<string> {
  const { data: row, error } = await admin
    .from('user_drive_tokens')
    .select('user_id, refresh_token, access_token, access_token_expires_at')
    .eq('user_id', userId)
    .maybeSingle<Pick<DriveTokenRow, 'user_id' | 'refresh_token' | 'access_token' | 'access_token_expires_at'>>()

  if (error) {
    throw new DriveApiError(`Failed reading Google Drive credentials: ${error.message}`, 500)
  }

  if (!row || !row.refresh_token) {
    throw new DriveApiError('Google Drive is not connected.', 400)
  }

  if (row.access_token && row.access_token_expires_at) {
    const expiresAtMs = Date.parse(row.access_token_expires_at)
    if (!Number.isNaN(expiresAtMs) && expiresAtMs - Date.now() > ACCESS_TOKEN_BUFFER_MS) {
      return row.access_token
    }
  }

  const { clientId, clientSecret } = getGoogleOAuthCredentials()

  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: row.refresh_token,
    grant_type: 'refresh_token',
  })

  const tokenRes = await fetch(GOOGLE_TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  })

  const tokenData = (await tokenRes.json().catch(() => ({}))) as {
    access_token?: string
    expires_in?: number
    refresh_token?: string
    error?: string
    error_description?: string
  }

  if (!tokenRes.ok || !tokenData.access_token) {
    if (tokenData.error === 'invalid_grant') {
      throw new DriveApiError('DRIVE_REAUTH_REQUIRED', 401, 'DRIVE_REAUTH_REQUIRED')
    }
    throw new DriveApiError(
      tokenData.error_description || tokenData.error || 'Failed to refresh Google Drive access token.',
      502,
    )
  }

  const expiresInSec =
    typeof tokenData.expires_in === 'number' && tokenData.expires_in > 0
      ? tokenData.expires_in
      : 3600
  const expiresAtIso = new Date(Date.now() + expiresInSec * 1000).toISOString()

  const updatePayload: Record<string, string> = {
    access_token: tokenData.access_token,
    access_token_expires_at: expiresAtIso,
  }
  if (tokenData.refresh_token) {
    updatePayload.refresh_token = tokenData.refresh_token
  }

  const { error: updateError } = await admin
    .from('user_drive_tokens')
    .update(updatePayload)
    .eq('user_id', userId)

  if (updateError) {
    throw new DriveApiError(
      `Failed saving refreshed Google Drive token: ${updateError.message}`,
      500,
    )
  }

  return tokenData.access_token
}

async function driveFetchJson<T>(
  url: string,
  accessToken: string,
  init: RequestInit = {},
): Promise<T> {
  const headers = new Headers(init.headers)
  headers.set('Authorization', `Bearer ${accessToken}`)

  const res = await fetch(url, {
    ...init,
    headers,
  })

  if (res.status === 401) {
    throw new DriveApiError('DRIVE_REAUTH_REQUIRED', 401, 'DRIVE_REAUTH_REQUIRED')
  }

  const text = await res.text()
  let parsed: unknown = null
  if (text) {
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = null
    }
  }

  if (!res.ok) {
    const apiMessage =
      isPlainObject(parsed) &&
      isPlainObject(parsed.error) &&
      typeof parsed.error.message === 'string'
        ? parsed.error.message
        : `Google Drive request failed (${res.status}).`
    throw new DriveApiError(apiMessage, res.status >= 400 && res.status < 500 ? res.status : 502)
  }

  return parsed as T
}

async function isDriveFolderUsable(
  folderId: string,
  accessToken: string,
): Promise<boolean> {
  const url = `${DRIVE_FILES_ENDPOINT}/${encodeURIComponent(folderId)}?fields=id,trashed,mimeType,parents`
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  })

  if (res.status === 401) {
    throw new DriveApiError('DRIVE_REAUTH_REQUIRED', 401, 'DRIVE_REAUTH_REQUIRED')
  }

  if (!res.ok) {
    return false
  }

  const meta = (await res.json().catch(() => null)) as {
    id?: string
    trashed?: boolean
    mimeType?: string
    parents?: string[]
  } | null

  if (!meta || meta.trashed || meta.mimeType !== FOLDER_MIME_TYPE) {
    return false
  }

  // Also ensure parent "Kioku" folder was not trashed
  const parentId = meta.parents?.[0]
  if (parentId) {
    const parentUrl = `${DRIVE_FILES_ENDPOINT}/${encodeURIComponent(parentId)}?fields=id,trashed`
    const parentRes = await fetch(parentUrl, {
      headers: { Authorization: `Bearer ${accessToken}` },
    })
    if (parentRes.status === 401) {
      throw new DriveApiError('DRIVE_REAUTH_REQUIRED', 401, 'DRIVE_REAUTH_REQUIRED')
    }
    if (!parentRes.ok) {
      return false
    }
    const parentMeta = (await parentRes.json().catch(() => null)) as {
      trashed?: boolean
    } | null
    if (!parentMeta || parentMeta.trashed) {
      return false
    }
  }

  return true
}

async function findOrCreateChildFolder(
  name: string,
  parentId: string,
  accessToken: string,
): Promise<string> {
  const escapedName = name.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
  const escapedParent = parentId.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
  const q = `name = '${escapedName}' and mimeType = '${FOLDER_MIME_TYPE}' and '${escapedParent}' in parents and trashed = false`

  const listParams = new URLSearchParams({
    q,
    spaces: 'drive',
    fields: 'files(id,name)',
    pageSize: '1',
  })

  const listed = await driveFetchJson<{ files?: Array<{ id?: string }> }>(
    `${DRIVE_FILES_ENDPOINT}?${listParams.toString()}`,
    accessToken,
  )

  const existingId = listed.files?.[0]?.id
  if (existingId) {
    return existingId
  }

  const created = await driveFetchJson<{ id?: string }>(
    `${DRIVE_FILES_ENDPOINT}?fields=id`,
    accessToken,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name,
        mimeType: FOLDER_MIME_TYPE,
        parents: [parentId],
      }),
    },
  )

  if (!created.id) {
    throw new DriveApiError(`Failed to create "${name}" folder in Google Drive.`, 502)
  }

  return created.id
}

function sanitizeMediaFilename(rawName: string, mimeType: string): string {
  const baseName = (rawName.split(/[/\\]/).pop() ?? rawName).trim()
  const dotIdx = baseName.lastIndexOf('.')
  let ext = ''
  let stem = baseName

  if (dotIdx > 0 && dotIdx < baseName.length - 1) {
    const rawExt = baseName.slice(dotIdx + 1).toLowerCase().replace(/[^a-z0-9]/g, '')
    if (rawExt.length > 0 && rawExt.length <= 10) {
      ext = `.${rawExt}`
      stem = baseName.slice(0, dotIdx)
    }
  }

  if (!ext) {
    const extByMime: Record<string, string> = {
      'image/png': '.png',
      'image/jpeg': '.jpg',
      'image/webp': '.webp',
      'image/gif': '.gif',
      'image/svg+xml': '.svg',
      'audio/mpeg': '.mp3',
      'audio/mp3': '.mp3',
      'audio/wav': '.wav',
      'audio/ogg': '.ogg',
      'audio/mp4': '.m4a',
      'audio/webm': '.webm',
      'font/ttf': '.ttf',
      'font/otf': '.otf',
      'font/woff': '.woff',
      'font/woff2': '.woff2',
    }
    ext = extByMime[mimeType.toLowerCase()] ?? ''
  }

  const cleanedStem = Array.from(stem.trim())
    .filter((ch) => ch.charCodeAt(0) >= 32)
    .join('')
    .replace(/\s+/g, '_')
    .replace(/[<>:"/\\|?*[\]#%&]/g, '')
    .replace(/^\.+/, '')
    .slice(0, 120)

  const finalStem = cleanedStem || 'media'
  return `${finalStem}${ext}`
}

function appendFilenameSuffix(filename: string, suffix: string): string {
  const dotIdx = filename.lastIndexOf('.')
  if (dotIdx > 0 && dotIdx < filename.length - 1) {
    return `${filename.slice(0, dotIdx)}-${suffix}${filename.slice(dotIdx)}`
  }
  return `${filename}-${suffix}`
}

async function computeSha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer)
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

async function ensureMediaFolder(
  admin: SupabaseClient,
  userId: string,
  accessToken: string,
): Promise<string> {
  const { data: row, error } = await admin
    .from('user_drive_tokens')
    .select('media_folder_id')
    .eq('user_id', userId)
    .maybeSingle<Pick<DriveTokenRow, 'media_folder_id'>>()

  if (error) {
    throw new DriveApiError(`Failed checking cached media folder: ${error.message}`, 500)
  }

  if (row?.media_folder_id) {
    const usable = await isDriveFolderUsable(row.media_folder_id, accessToken)
    if (usable) {
      return row.media_folder_id
    }
  }

  const kiokuFolderId = await findOrCreateChildFolder('Kioku', 'root', accessToken)
  const mediaFolderId = await findOrCreateChildFolder('Media', kiokuFolderId, accessToken)

  const { error: updateError } = await admin
    .from('user_drive_tokens')
    .update({ media_folder_id: mediaFolderId })
    .eq('user_id', userId)

  if (updateError) {
    throw new DriveApiError(`Failed caching media folder ID: ${updateError.message}`, 500)
  }

  return mediaFolderId
}

async function ensureBackupFolder(
  admin: SupabaseClient,
  userId: string,
  accessToken: string,
): Promise<string> {
  const { data: row, error } = await admin
    .from('user_drive_tokens')
    .select('backup_folder_id')
    .eq('user_id', userId)
    .maybeSingle<Pick<DriveTokenRow, 'backup_folder_id'>>()

  if (error) {
    throw new DriveApiError(`Failed checking cached backup folder: ${error.message}`, 500)
  }

  if (row?.backup_folder_id) {
    const usable = await isDriveFolderUsable(row.backup_folder_id, accessToken)
    if (usable) {
      return row.backup_folder_id
    }
  }

  const kiokuFolderId = await findOrCreateChildFolder('Kioku', 'root', accessToken)
  const backupsFolderId = await findOrCreateChildFolder('Backups', kiokuFolderId, accessToken)

  const { error: updateError } = await admin
    .from('user_drive_tokens')
    .update({ backup_folder_id: backupsFolderId })
    .eq('user_id', userId)

  if (updateError) {
    throw new DriveApiError(`Failed caching backup folder ID: ${updateError.message}`, 500)
  }

  return backupsFolderId
}

async function fetchAllUserRows(
  admin: SupabaseClient,
  table: string,
  userId: string,
): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = []
  let offset = 0

  while (true) {
    const { data, error } = await admin
      .from(table)
      .select('*')
      .eq('user_id', userId)
      .order('id', { ascending: true })
      .range(offset, offset + FETCH_PAGE_SIZE - 1)

    if (error) {
      throw new DriveApiError(`Failed exporting ${table}: ${error.message}`, 500)
    }

    const batch = (data ?? []) as Record<string, unknown>[]
    rows.push(...batch)

    if (batch.length < FETCH_PAGE_SIZE) {
      break
    }
    offset += FETCH_PAGE_SIZE
  }

  return rows
}

async function downloadDriveFileJson(
  fileId: string,
  accessToken: string,
): Promise<unknown> {
  const url = `${DRIVE_FILES_ENDPOINT}/${encodeURIComponent(fileId)}?alt=media`
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  })

  if (res.status === 401) {
    throw new DriveApiError('DRIVE_REAUTH_REQUIRED', 401, 'DRIVE_REAUTH_REQUIRED')
  }

  if (!res.ok) {
    throw new DriveApiError(
      res.status === 404
        ? 'Backup file was not found in Google Drive.'
        : `Failed downloading backup file from Google Drive (${res.status}).`,
      res.status >= 400 && res.status < 500 ? res.status : 502,
    )
  }

  const rawText = await res.text()
  try {
    return JSON.parse(rawText)
  } catch {
    throw new DriveApiError('Backup file is not valid JSON.', 400)
  }
}

function validateBackupPayload(input: unknown): ValidatedBackupPayload {
  if (!isPlainObject(input)) {
    throw new DriveApiError('Invalid backup format: expected a JSON object.', 400)
  }

  if (input.version !== 1) {
    throw new DriveApiError('Unsupported backup version. Expected version 1.', 400)
  }

  if (!isPlainObject(input.data)) {
    throw new DriveApiError('Invalid backup format: missing "data" section.', 400)
  }

  const requiredTables = ['note_types', 'decks', 'notes', 'cards', 'revlog'] as const
  for (const table of requiredTables) {
    const arr = input.data[table]
    if (!Array.isArray(arr)) {
      throw new DriveApiError(`Invalid backup format: "data.${table}" must be an array.`, 400)
    }
    for (let i = 0; i < arr.length; i += 1) {
      if (!isPlainObject(arr[i])) {
        throw new DriveApiError(
          `Invalid backup format: "data.${table}[${i}]" must be an object.`,
          400,
        )
      }
    }
  }

  const optionalTables = ['user_media', 'user_fonts'] as const
  const optionalData: Record<'user_media' | 'user_fonts', Record<string, unknown>[]> = {
    user_media: [],
    user_fonts: [],
  }
  for (const table of optionalTables) {
    const rawArr = input.data[table]
    if (rawArr === undefined || rawArr === null) {
      optionalData[table] = []
      continue
    }
    if (!Array.isArray(rawArr)) {
      throw new DriveApiError(`Invalid backup format: "data.${table}" must be an array.`, 400)
    }
    for (let i = 0; i < rawArr.length; i += 1) {
      if (!isPlainObject(rawArr[i])) {
        throw new DriveApiError(
          `Invalid backup format: "data.${table}[${i}]" must be an object.`,
          400,
        )
      }
    }
    optionalData[table] = rawArr as Record<string, unknown>[]
  }

  return {
    version: 1,
    data: {
      note_types: input.data.note_types as Record<string, unknown>[],
      decks: input.data.decks as Record<string, unknown>[],
      notes: input.data.notes as Record<string, unknown>[],
      cards: input.data.cards as Record<string, unknown>[],
      revlog: input.data.revlog as Record<string, unknown>[],
      user_media: optionalData.user_media,
      user_fonts: optionalData.user_fonts,
    },
  }
}

function remapBackupRowsForUser(
  data: ValidatedBackupPayload['data'],
  userId: string,
): ValidatedBackupPayload['data'] {
  const allRows = [
    ...data.note_types,
    ...data.decks,
    ...data.notes,
    ...data.cards,
    ...data.revlog,
    ...data.user_media,
    ...data.user_fonts,
  ]

  // If the backup originated from a different user account, generate fresh UUIDs
  // while preserving every foreign key relationship so cross-account restores on
  // the same Supabase project never hit primary-key collisions.
  const isForeignUserBackup = allRows.some(
    (row) => typeof row.user_id === 'string' && row.user_id.length > 0 && row.user_id !== userId,
  )

  if (!isForeignUserBackup) {
    return {
      note_types: data.note_types.map((row) => ({ ...row, user_id: userId })),
      decks: data.decks.map((row) => ({ ...row, user_id: userId })),
      notes: data.notes.map((row) => ({ ...row, user_id: userId })),
      cards: data.cards.map((row) => ({ ...row, user_id: userId })),
      revlog: data.revlog.map((row) => ({ ...row, user_id: userId })),
      user_media: data.user_media.map((row) => ({ ...row, user_id: userId })),
      user_fonts: data.user_fonts.map((row) => ({ ...row, user_id: userId })),
    }
  }

  const noteTypeIdMap = new Map<string, string>()
  const deckIdMap = new Map<string, string>()
  const noteIdMap = new Map<string, string>()
  const cardIdMap = new Map<string, string>()

  const noteTypes = data.note_types.map((row) => {
    const newId = crypto.randomUUID()
    if (typeof row.id === 'string' && row.id) {
      noteTypeIdMap.set(row.id, newId)
    }
    return { ...row, id: newId, user_id: userId }
  })

  const decks = data.decks.map((row) => {
    const newId = crypto.randomUUID()
    if (typeof row.id === 'string' && row.id) {
      deckIdMap.set(row.id, newId)
    }
    return { ...row, id: newId, user_id: userId }
  })

  const notes = data.notes.map((row) => {
    const newId = crypto.randomUUID()
    if (typeof row.id === 'string' && row.id) {
      noteIdMap.set(row.id, newId)
    }
    const oldNtId = typeof row.note_type_id === 'string' ? row.note_type_id : ''
    return {
      ...row,
      id: newId,
      user_id: userId,
      note_type_id: noteTypeIdMap.get(oldNtId) ?? row.note_type_id,
    }
  })

  const cards = data.cards.map((row) => {
    const newId = crypto.randomUUID()
    if (typeof row.id === 'string' && row.id) {
      cardIdMap.set(row.id, newId)
    }
    const oldNoteId = typeof row.note_id === 'string' ? row.note_id : ''
    const oldDeckId = typeof row.deck_id === 'string' ? row.deck_id : ''
    return {
      ...row,
      id: newId,
      user_id: userId,
      note_id: noteIdMap.get(oldNoteId) ?? row.note_id,
      deck_id: deckIdMap.get(oldDeckId) ?? row.deck_id,
    }
  })

  const revlog = data.revlog.map((row) => {
    const oldCardId = typeof row.card_id === 'string' ? row.card_id : ''
    return {
      ...row,
      id: crypto.randomUUID(),
      user_id: userId,
      card_id: cardIdMap.get(oldCardId) ?? row.card_id,
    }
  })

  const userMedia = data.user_media.map((row) => ({
    ...row,
    id: crypto.randomUUID(),
    user_id: userId,
  }))

  const userFonts = data.user_fonts.map((row) => ({
    ...row,
    id: crypto.randomUUID(),
    user_id: userId,
  }))

  return {
    note_types: noteTypes,
    decks,
    notes,
    cards,
    revlog,
    user_media: userMedia,
    user_fonts: userFonts,
  }
}

async function insertRowsInBatches(
  admin: SupabaseClient,
  table: string,
  rows: Record<string, unknown>[],
): Promise<void> {
  for (let i = 0; i < rows.length; i += INSERT_BATCH_SIZE) {
    const chunk = rows.slice(i, i + INSERT_BATCH_SIZE)
    const { error } = await admin.from(table).insert(chunk)
    if (error) {
      throw new DriveApiError(`Failed inserting into ${table}: ${error.message}`, 500)
    }
  }
}

async function handleStatus(
  admin: SupabaseClient,
  userId: string,
): Promise<Response> {
  const { data, error } = await admin
    .from('user_drive_tokens')
    .select('user_id, last_backup_at, auto_backup_enabled')
    .eq('user_id', userId)
    .maybeSingle<Pick<DriveTokenRow, 'user_id' | 'last_backup_at' | 'auto_backup_enabled'>>()

  if (error) {
    throw new DriveApiError(`Failed checking Google Drive status: ${error.message}`, 500)
  }

  return jsonResponse(
    {
      connected: Boolean(data),
      lastBackupAt: data?.last_backup_at ?? null,
      autoBackupEnabled: data ? (data.auto_backup_enabled ?? true) : true,
    },
    200,
  )
}

async function handleSetAutoBackup(
  admin: SupabaseClient,
  userId: string,
  payload: Record<string, unknown>,
): Promise<Response> {
  if (typeof payload.enabled !== 'boolean') {
    throw new DriveApiError('Missing or invalid "enabled" boolean field.', 400)
  }

  const { data, error } = await admin
    .from('user_drive_tokens')
    .update({ auto_backup_enabled: payload.enabled })
    .eq('user_id', userId)
    .select('auto_backup_enabled')
    .maybeSingle<Pick<DriveTokenRow, 'auto_backup_enabled'>>()

  if (error) {
    throw new DriveApiError(
      `Failed updating auto-backup preference: ${error.message}`,
      500,
    )
  }

  if (!data) {
    throw new DriveApiError('Google Drive is not connected.', 400)
  }

  return jsonResponse(
    {
      autoBackupEnabled: data.auto_backup_enabled ?? payload.enabled,
    },
    200,
  )
}

async function handleExchangeCode(
  admin: SupabaseClient,
  userId: string,
  payload: Record<string, unknown>,
): Promise<Response> {
  const code = typeof payload.code === 'string' ? payload.code.trim() : ''
  const redirectUri =
    typeof payload.redirectUri === 'string' ? payload.redirectUri.trim() : ''

  if (!code || !redirectUri) {
    throw new DriveApiError('Missing authorization code or redirect URI.', 400)
  }

  const { clientId, clientSecret } = getGoogleOAuthCredentials()

  const formBody = new URLSearchParams({
    code,
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
  })

  const tokenRes = await fetch(GOOGLE_TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: formBody.toString(),
  })

  const tokenData = (await tokenRes.json().catch(() => ({}))) as {
    access_token?: string
    refresh_token?: string
    expires_in?: number
    error?: string
    error_description?: string
  }

  if (!tokenRes.ok) {
    throw new DriveApiError(
      tokenData.error_description || tokenData.error || 'Google OAuth code exchange failed.',
      400,
    )
  }

  if (!tokenData.refresh_token) {
    throw new DriveApiError(
      'Google did not return a refresh token. Please remove Kioku from your Google Account permissions and connect again.',
      400,
    )
  }

  const expiresInSec =
    typeof tokenData.expires_in === 'number' && tokenData.expires_in > 0
      ? tokenData.expires_in
      : 3600
  const expiresAtIso = new Date(Date.now() + expiresInSec * 1000).toISOString()

  const { error: upsertError } = await admin.from('user_drive_tokens').upsert(
    {
      user_id: userId,
      refresh_token: tokenData.refresh_token,
      access_token: tokenData.access_token ?? null,
      access_token_expires_at: expiresAtIso,
    },
    { onConflict: 'user_id' },
  )

  if (upsertError) {
    throw new DriveApiError(`Failed saving Google Drive connection: ${upsertError.message}`, 500)
  }

  return jsonResponse({ connected: true }, 200)
}

async function handleDisconnect(
  admin: SupabaseClient,
  userId: string,
): Promise<Response> {
  const { data: row, error: fetchError } = await admin
    .from('user_drive_tokens')
    .select('refresh_token')
    .eq('user_id', userId)
    .maybeSingle<Pick<DriveTokenRow, 'refresh_token'>>()

  if (fetchError) {
    throw new DriveApiError(`Failed reading Google Drive connection: ${fetchError.message}`, 500)
  }

  if (row?.refresh_token) {
    try {
      await fetch(GOOGLE_REVOKE_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: row.refresh_token }).toString(),
      })
    } catch {
      // Best-effort revocation; still disconnect locally.
    }
  }

  const { error: deleteError } = await admin
    .from('user_drive_tokens')
    .delete()
    .eq('user_id', userId)

  if (deleteError) {
    throw new DriveApiError(`Failed disconnecting Google Drive: ${deleteError.message}`, 500)
  }

  return jsonResponse({ connected: false }, 200)
}

async function pruneOldAutoBackups(
  folderId: string,
  accessToken: string,
): Promise<number> {
  const escapedFolderId = folderId.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
  const autoFiles: Array<{ id: string; name: string }> = []
  let pageToken: string | undefined

  try {
    do {
      const params = new URLSearchParams({
        q: `'${escapedFolderId}' in parents and trashed = false and mimeType != '${FOLDER_MIME_TYPE}' and name contains '${AUTO_BACKUP_PREFIX}'`,
        orderBy: 'createdTime desc',
        fields: 'nextPageToken,files(id,name)',
        pageSize: '100',
      })
      if (pageToken) {
        params.set('pageToken', pageToken)
      }

      const listed = await driveFetchJson<{
        nextPageToken?: string
        files?: Array<{ id?: string; name?: string }>
      }>(`${DRIVE_FILES_ENDPOINT}?${params.toString()}`, accessToken)

      for (const file of listed.files ?? []) {
        if (
          typeof file.id === 'string' &&
          file.id &&
          typeof file.name === 'string' &&
          file.name.startsWith(AUTO_BACKUP_PREFIX)
        ) {
          autoFiles.push({ id: file.id, name: file.name })
        }
      }

      pageToken = listed.nextPageToken
    } while (pageToken)
  } catch {
    // Best-effort pruning; never fail the backup response.
    return 0
  }

  if (autoFiles.length <= MAX_AUTO_BACKUPS) {
    return 0
  }

  const toDelete = autoFiles.slice(MAX_AUTO_BACKUPS)
  let prunedCount = 0

  for (const file of toDelete) {
    try {
      const res = await fetch(
        `${DRIVE_FILES_ENDPOINT}/${encodeURIComponent(file.id)}`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${accessToken}` },
        },
      )
      if (res.ok || res.status === 404) {
        prunedCount += 1
      }
    } catch {
      // Best-effort per-file delete; continue pruning remaining old auto-backups.
    }
  }

  return prunedCount
}

async function handleBackup(
  admin: SupabaseClient,
  userId: string,
  payload: Record<string, unknown>,
): Promise<Response> {
  const isAuto = payload.auto === true

  if (isAuto) {
    const { data: tokenRow, error: tokenErr } = await admin
      .from('user_drive_tokens')
      .select('auto_backup_enabled, last_backup_at')
      .eq('user_id', userId)
      .maybeSingle<Pick<DriveTokenRow, 'auto_backup_enabled' | 'last_backup_at'>>()

    if (tokenErr) {
      throw new DriveApiError(
        `Failed checking Google Drive backup settings: ${tokenErr.message}`,
        500,
      )
    }

    if (!tokenRow) {
      throw new DriveApiError('Google Drive is not connected.', 400)
    }

    if (tokenRow.auto_backup_enabled === false) {
      return jsonResponse({ skipped: true, reason: 'disabled' }, 200)
    }

    if (tokenRow.last_backup_at) {
      const lastBackupMs = Date.parse(tokenRow.last_backup_at)
      if (
        !Number.isNaN(lastBackupMs) &&
        Date.now() - lastBackupMs < AUTO_BACKUP_INTERVAL_MS
      ) {
        return jsonResponse(
          {
            skipped: true,
            reason: 'recent',
            lastBackupAt: tokenRow.last_backup_at,
          },
          200,
        )
      }
    }
  }

  const [noteTypes, decks, notes, cards, revlog, userFonts, userMedia] =
    await Promise.all([
      fetchAllUserRows(admin, 'note_types', userId),
      fetchAllUserRows(admin, 'decks', userId),
      fetchAllUserRows(admin, 'notes', userId),
      fetchAllUserRows(admin, 'cards', userId),
      fetchAllUserRows(admin, 'revlog', userId),
      fetchAllUserRows(admin, 'user_fonts', userId),
      fetchAllUserRows(admin, 'user_media', userId),
    ])

  if (isAuto && decks.length === 0 && notes.length === 0 && revlog.length === 0) {
    return jsonResponse({ skipped: true, reason: 'empty' }, 200)
  }

  const accessToken = await getValidAccessToken(admin, userId)
  const folderId = await ensureBackupFolder(admin, userId, accessToken)

  const now = new Date()
  const exportedAt = now.toISOString()
  const fileName = formatBackupFileName(now, isAuto)

  const backupPayload = {
    version: 1,
    app: 'kioku',
    exportedAt,
    counts: {
      note_types: noteTypes.length,
      decks: decks.length,
      notes: notes.length,
      cards: cards.length,
      revlog: revlog.length,
      user_fonts: userFonts.length,
      user_media: userMedia.length,
    },
    data: {
      note_types: noteTypes,
      decks,
      notes,
      cards,
      revlog,
      user_fonts: userFonts,
      user_media: userMedia,
    },
  }

  const boundary = `kioku_backup_${crypto.randomUUID().replace(/-/g, '')}`
  const metadataPart = JSON.stringify({
    name: fileName,
    parents: [folderId],
    mimeType: 'application/json',
  })
  const mediaPart = JSON.stringify(backupPayload)

  const multipartString =
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${metadataPart}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${mediaPart}\r\n` +
    `--${boundary}--`

  const encodedBody = new TextEncoder().encode(multipartString)

  const uploaded = await driveFetchJson<{
    id?: string
    name?: string
    size?: string
    createdTime?: string
  }>(
    `${DRIVE_UPLOAD_ENDPOINT}?uploadType=multipart&fields=id,name,size,createdTime`,
    accessToken,
    {
      method: 'POST',
      headers: {
        'Content-Type': `multipart/related; boundary=${boundary}`,
      },
      body: encodedBody,
    },
  )

  const { error: updateErr } = await admin
    .from('user_drive_tokens')
    .update({ last_backup_at: exportedAt })
    .eq('user_id', userId)

  if (updateErr) {
    throw new DriveApiError(`Backup uploaded, but failed updating last_backup_at: ${updateErr.message}`, 500)
  }

  const prunedCount = isAuto
    ? await pruneOldAutoBackups(folderId, accessToken)
    : 0

  return jsonResponse(
    {
      skipped: false,
      file: {
        id: uploaded.id ?? '',
        name: uploaded.name ?? fileName,
        size: uploaded.size ?? String(encodedBody.byteLength),
        createdTime: uploaded.createdTime ?? exportedAt,
      },
      prunedCount,
    },
    200,
  )
}

async function handleListBackups(
  admin: SupabaseClient,
  userId: string,
): Promise<Response> {
  const accessToken = await getValidAccessToken(admin, userId)
  const folderId = await ensureBackupFolder(admin, userId, accessToken)

  const escapedFolderId = folderId.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
  const params = new URLSearchParams({
    q: `'${escapedFolderId}' in parents and trashed = false and mimeType != '${FOLDER_MIME_TYPE}'`,
    orderBy: 'createdTime desc',
    fields: 'files(id,name,size,createdTime)',
    pageSize: '100',
  })

  const listed = await driveFetchJson<{
    files?: Array<{
      id: string
      name: string
      size?: string
      createdTime?: string
    }>
  }>(`${DRIVE_FILES_ENDPOINT}?${params.toString()}`, accessToken)

  return jsonResponse({ files: listed.files ?? [] }, 200)
}

async function handleDownloadBackup(
  admin: SupabaseClient,
  userId: string,
  payload: Record<string, unknown>,
): Promise<Response> {
  const fileId = typeof payload.fileId === 'string' ? payload.fileId.trim() : ''
  if (!fileId) {
    throw new DriveApiError('Missing fileId.', 400)
  }

  const accessToken = await getValidAccessToken(admin, userId)
  const backupJson = await downloadDriveFileJson(fileId, accessToken)

  return jsonResponse(backupJson, 200)
}

async function handleRestoreBackup(
  admin: SupabaseClient,
  userId: string,
  payload: Record<string, unknown>,
): Promise<Response> {
  let rawBackup: unknown = payload.backup

  if (rawBackup === undefined || rawBackup === null) {
    const fileId = typeof payload.fileId === 'string' ? payload.fileId.trim() : ''
    if (!fileId) {
      throw new DriveApiError('Provide either a Drive fileId or a backup JSON payload.', 400)
    }
    const accessToken = await getValidAccessToken(admin, userId)
    rawBackup = await downloadDriveFileJson(fileId, accessToken)
  }

  // 1. Validate structure strictly BEFORE deleting any live data
  const validated = validateBackupPayload(rawBackup)
  const remapped = remapBackupRowsForUser(validated.data, userId)

  // 2. Delete existing user rows in strict FK-safe order
  const deleteOrder = [
    'revlog',
    'cards',
    'notes',
    'decks',
    'note_types',
    'user_media',
    'user_fonts',
  ] as const
  for (const table of deleteOrder) {
    const { error } = await admin.from(table).delete().eq('user_id', userId)
    if (error) {
      throw new DriveApiError(`Failed clearing existing ${table}: ${error.message}`, 500)
    }
  }

  // 3. Insert restored rows in strict parent-first order in batches of 200
  const insertOrder = [
    'note_types',
    'decks',
    'notes',
    'cards',
    'revlog',
    'user_media',
    'user_fonts',
  ] as const
  for (const table of insertOrder) {
    const rows = remapped[table]
    if (rows.length > 0) {
      await insertRowsInBatches(admin, table, rows)
    }
  }

  return jsonResponse(
    {
      restored: {
        note_types: remapped.note_types.length,
        decks: remapped.decks.length,
        notes: remapped.notes.length,
        cards: remapped.cards.length,
        revlog: remapped.revlog.length,
        user_media: remapped.user_media.length,
        user_fonts: remapped.user_fonts.length,
      },
    },
    200,
  )
}

async function handleUploadMedia(
  admin: SupabaseClient,
  userId: string,
  req: Request,
): Promise<Response> {
  let formData: FormData
  try {
    formData = await req.formData()
  } catch {
    throw new DriveApiError('Invalid multipart form data.', 400)
  }

  const action = formData.get('action')
  if (action !== 'upload-media') {
    throw new DriveApiError('Invalid multipart action. Expected "upload-media".', 400)
  }

  const fileEntry = formData.get('file')
  if (!(fileEntry instanceof File)) {
    throw new DriveApiError('Missing media file.', 400)
  }

  const kindEntry = formData.get('kind')
  const kind = typeof kindEntry === 'string' ? kindEntry.trim().toLowerCase() : ''
  if (!VALID_MEDIA_KINDS.has(kind)) {
    throw new DriveApiError('Invalid media kind. Expected image, audio, or font.', 400)
  }

  if (fileEntry.size === 0) {
    throw new DriveApiError('Media file is empty.', 400)
  }

  if (fileEntry.size > MAX_MEDIA_SIZE_BYTES) {
    throw new DriveApiError('Media file exceeds the 25 MB limit.', 413)
  }

  const fileBytes = new Uint8Array(await fileEntry.arrayBuffer())
  if (fileBytes.byteLength > MAX_MEDIA_SIZE_BYTES) {
    throw new DriveApiError('Media file exceeds the 25 MB limit.', 413)
  }

  const clientSha = formData.get('sha256')
  const normalizedClientSha =
    typeof clientSha === 'string' && /^[a-f0-9]{64}$/i.test(clientSha.trim())
      ? clientSha.trim().toLowerCase()
      : null
  const resolvedSha256 = normalizedClientSha ?? (await computeSha256Hex(fileBytes))

  // Deduplication: return existing media record immediately when sha256 matches
  const { data: existingByHash, error: hashLookupErr } = await admin
    .from('user_media')
    .select('id, filename, drive_file_id, mime_type, size_bytes, kind')
    .eq('user_id', userId)
    .eq('sha256', resolvedSha256)
    .maybeSingle<Omit<UserMediaRow, 'user_id' | 'sha256'>>()

  if (hashLookupErr) {
    throw new DriveApiError(`Failed checking existing media: ${hashLookupErr.message}`, 500)
  }

  if (existingByHash) {
    return jsonResponse({ media: existingByHash }, 200)
  }

  const accessToken = await getValidAccessToken(admin, userId)
  const folderId = await ensureMediaFolder(admin, userId, accessToken)

  const mimeType = fileEntry.type?.trim() || 'application/octet-stream'
  let finalFilename = sanitizeMediaFilename(fileEntry.name || 'media', mimeType)

  // Collision safety: if filename already exists with a different hash, add suffix
  const { data: existingByName, error: nameLookupErr } = await admin
    .from('user_media')
    .select('id')
    .eq('user_id', userId)
    .eq('filename', finalFilename)
    .maybeSingle()

  if (nameLookupErr) {
    throw new DriveApiError(`Failed checking media filename: ${nameLookupErr.message}`, 500)
  }

  if (existingByName) {
    const hashSuffix = resolvedSha256.slice(0, 6)
    finalFilename = appendFilenameSuffix(finalFilename, hashSuffix)

    const { data: secondCheck } = await admin
      .from('user_media')
      .select('id')
      .eq('user_id', userId)
      .eq('filename', finalFilename)
      .maybeSingle()

    if (secondCheck) {
      finalFilename = appendFilenameSuffix(
        sanitizeMediaFilename(fileEntry.name || 'media', mimeType),
        crypto.randomUUID().slice(0, 6),
      )
    }
  }

  // Upload raw binary bytes via Drive v3 multipart/related upload
  const boundary = `kioku_media_${crypto.randomUUID().replace(/-/g, '')}`
  const encoder = new TextEncoder()
  const metadataPart = JSON.stringify({
    name: finalFilename,
    parents: [folderId],
    mimeType,
  })
  const preamble = encoder.encode(
    `--${boundary}\r\n` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${metadataPart}\r\n` +
      `--${boundary}\r\n` +
      `Content-Type: ${mimeType}\r\n\r\n`,
  )
  const epilogue = encoder.encode(`\r\n--${boundary}--`)

  const multipartBytes = new Uint8Array(
    preamble.byteLength + fileBytes.byteLength + epilogue.byteLength,
  )
  multipartBytes.set(preamble, 0)
  multipartBytes.set(fileBytes, preamble.byteLength)
  multipartBytes.set(epilogue, preamble.byteLength + fileBytes.byteLength)

  const uploaded = await driveFetchJson<{ id?: string }>(
    `${DRIVE_UPLOAD_ENDPOINT}?uploadType=multipart&fields=id,name,size,mimeType`,
    accessToken,
    {
      method: 'POST',
      headers: {
        'Content-Type': `multipart/related; boundary=${boundary}`,
      },
      body: multipartBytes,
    },
  )

  if (!uploaded.id) {
    throw new DriveApiError('Google Drive did not return a file ID for uploaded media.', 502)
  }

  const { data: inserted, error: insertErr } = await admin
    .from('user_media')
    .insert({
      user_id: userId,
      filename: finalFilename,
      drive_file_id: uploaded.id,
      mime_type: mimeType,
      size_bytes: fileBytes.byteLength,
      kind,
      sha256: resolvedSha256,
    })
    .select('id, filename, drive_file_id, mime_type, size_bytes, kind')
    .single<Omit<UserMediaRow, 'user_id' | 'sha256'>>()

  if (insertErr || !inserted) {
    throw new DriveApiError(
      `Media uploaded to Drive, but failed saving metadata: ${insertErr?.message ?? 'unknown error'}`,
      500,
    )
  }

  return jsonResponse({ media: inserted }, 200)
}

async function lookupOwnedMedia(
  admin: SupabaseClient,
  userId: string,
  payload: Record<string, unknown>,
): Promise<Omit<UserMediaRow, 'user_id' | 'sha256'> | null> {
  const driveFileId =
    typeof payload.driveFileId === 'string' ? payload.driveFileId.trim() : ''
  const filename =
    typeof payload.filename === 'string' ? payload.filename.trim() : ''

  if (!driveFileId && !filename) {
    throw new DriveApiError('Provide either driveFileId or filename.', 400)
  }

  let query = admin
    .from('user_media')
    .select('id, filename, drive_file_id, mime_type, size_bytes, kind')
    .eq('user_id', userId)

  query = driveFileId
    ? query.eq('drive_file_id', driveFileId)
    : query.eq('filename', filename)

  const { data, error } = await query.maybeSingle<Omit<UserMediaRow, 'user_id' | 'sha256'>>()
  if (error) {
    throw new DriveApiError(`Failed looking up media record: ${error.message}`, 500)
  }

  return data ?? null
}

async function handleGetMedia(
  admin: SupabaseClient,
  userId: string,
  payload: Record<string, unknown>,
): Promise<Response> {
  const mediaRow = await lookupOwnedMedia(admin, userId, payload)
  if (!mediaRow) {
    throw new DriveApiError('Media file not found.', 404)
  }

  const accessToken = await getValidAccessToken(admin, userId)
  const url = `${DRIVE_FILES_ENDPOINT}/${encodeURIComponent(mediaRow.drive_file_id)}?alt=media`

  const driveRes = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  })

  if (driveRes.status === 401) {
    throw new DriveApiError('DRIVE_REAUTH_REQUIRED', 401, 'DRIVE_REAUTH_REQUIRED')
  }

  if (!driveRes.ok) {
    throw new DriveApiError(
      driveRes.status === 404
        ? 'Media file was not found in Google Drive.'
        : `Failed fetching media from Google Drive (${driveRes.status}).`,
      driveRes.status >= 400 && driveRes.status < 500 ? driveRes.status : 502,
    )
  }

  return new Response(driveRes.body, {
    status: 200,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': mediaRow.mime_type || 'application/octet-stream',
      'Cache-Control': 'private, max-age=31536000, immutable',
    },
  })
}

async function deleteOwnedMediaRow(
  admin: SupabaseClient,
  userId: string,
  accessToken: string,
  mediaRow: Omit<UserMediaRow, 'user_id' | 'sha256'>,
): Promise<void> {
  const driveRes = await fetch(
    `${DRIVE_FILES_ENDPOINT}/${encodeURIComponent(mediaRow.drive_file_id)}`,
    {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${accessToken}` },
    },
  )

  if (driveRes.status === 401) {
    throw new DriveApiError('DRIVE_REAUTH_REQUIRED', 401, 'DRIVE_REAUTH_REQUIRED')
  }

  // Treat HTTP 404 (already manually deleted in Drive) as success so metadata is still cleaned up
  if (!driveRes.ok && driveRes.status !== 404) {
    throw new DriveApiError(
      `Failed deleting "${mediaRow.filename}" from Google Drive (${driveRes.status}).`,
      driveRes.status >= 400 && driveRes.status < 500 ? driveRes.status : 502,
    )
  }

  const { error: deleteErr } = await admin
    .from('user_media')
    .delete()
    .eq('user_id', userId)
    .eq('id', mediaRow.id)

  if (deleteErr) {
    throw new DriveApiError(
      `Failed deleting media metadata for "${mediaRow.filename}": ${deleteErr.message}`,
      500,
    )
  }
}

async function handleDeleteMedia(
  admin: SupabaseClient,
  userId: string,
  payload: Record<string, unknown>,
): Promise<Response> {
  // Batch delete support: { driveFileIds?: string[], mediaIds?: string[] }
  const rawDriveIds = Array.isArray(payload.driveFileIds)
    ? payload.driveFileIds.filter(
        (v): v is string => typeof v === 'string' && v.trim().length > 0,
      )
    : []
  const rawMediaIds = Array.isArray(payload.mediaIds)
    ? payload.mediaIds.filter(
        (v): v is string => typeof v === 'string' && v.trim().length > 0,
      )
    : []

  if (rawDriveIds.length > 0 || rawMediaIds.length > 0) {
    let query = admin
      .from('user_media')
      .select('id, filename, drive_file_id, mime_type, size_bytes, kind')
      .eq('user_id', userId)

    query =
      rawMediaIds.length > 0
        ? query.in('id', rawMediaIds)
        : query.in('drive_file_id', rawDriveIds)

    const { data, error } = await query
    if (error) {
      throw new DriveApiError(`Failed verifying media ownership: ${error.message}`, 500)
    }

    const ownedRows = (data ?? []) as Omit<UserMediaRow, 'user_id' | 'sha256'>[]
    if (ownedRows.length === 0) {
      return jsonResponse({ deletedIds: [], failed: [] }, 200)
    }

    const accessToken = await getValidAccessToken(admin, userId)
    const deletedIds: string[] = []
    const failed: Array<{ id: string; filename: string; error: string }> = []

    for (const row of ownedRows) {
      try {
        await deleteOwnedMediaRow(admin, userId, accessToken, row)
        deletedIds.push(row.id)
      } catch (err: unknown) {
        if (err instanceof DriveApiError && err.code === 'DRIVE_REAUTH_REQUIRED') {
          throw err
        }
        failed.push({
          id: row.id,
          filename: row.filename,
          error: err instanceof Error ? err.message : 'Delete failed.',
        })
      }
    }

    return jsonResponse({ deletedIds, failed }, 200)
  }

  // Single-item delete support: { driveFileId?, filename?, mediaId? }
  let mediaRow: Omit<UserMediaRow, 'user_id' | 'sha256'> | null = null
  const mediaId =
    typeof payload.mediaId === 'string' ? payload.mediaId.trim() : ''

  if (mediaId) {
    const { data, error } = await admin
      .from('user_media')
      .select('id, filename, drive_file_id, mime_type, size_bytes, kind')
      .eq('user_id', userId)
      .eq('id', mediaId)
      .maybeSingle<Omit<UserMediaRow, 'user_id' | 'sha256'>>()

    if (error) {
      throw new DriveApiError(`Failed looking up media record: ${error.message}`, 500)
    }
    mediaRow = data ?? null
  } else {
    mediaRow = await lookupOwnedMedia(admin, userId, payload)
  }

  if (!mediaRow) {
    return jsonResponse({ deleted: false }, 200)
  }

  const accessToken = await getValidAccessToken(admin, userId)
  await deleteOwnedMediaRow(admin, userId, accessToken, mediaRow)

  return jsonResponse({ deleted: true, id: mediaRow.id }, 200)
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: CORS_HEADERS })
  }

  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed.' }, 405)
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL')
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  if (!supabaseUrl || !serviceRoleKey) {
    return jsonResponse({ error: 'Server configuration missing.' }, 500)
  }

  const authHeader = req.headers.get('Authorization')
  const token = authHeader?.replace(/^Bearer\s+/i, '').trim()
  if (!token) {
    return jsonResponse({ error: 'Missing Authorization token.' }, 401)
  }

  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  })

  // Validate caller JWT via admin.auth.getUser(token) on every request
  const {
    data: { user },
    error: authError,
  } = await admin.auth.getUser(token)

  if (authError || !user) {
    return jsonResponse(
      { error: authError?.message ?? 'Invalid or expired session.' },
      401,
    )
  }

  const contentType = (req.headers.get('content-type') ?? '').toLowerCase()
  if (contentType.includes('multipart/form-data')) {
    try {
      return await handleUploadMedia(admin, user.id, req)
    } catch (err: unknown) {
      if (err instanceof DriveApiError) {
        return jsonResponse({ error: err.code ?? err.message }, err.status)
      }
      const message =
        err instanceof Error ? err.message : 'Unexpected server error.'
      return jsonResponse({ error: message }, 500)
    }
  }

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return jsonResponse({ error: 'Invalid JSON request body.' }, 400)
  }

  if (!isPlainObject(body) || typeof body.action !== 'string') {
    return jsonResponse({ error: 'Missing or invalid "action" field.' }, 400)
  }

  try {
    switch (body.action) {
      case 'status':
        return await handleStatus(admin, user.id)
      case 'set-auto-backup':
        return await handleSetAutoBackup(admin, user.id, body)
      case 'exchange-code':
        return await handleExchangeCode(admin, user.id, body)
      case 'disconnect':
        return await handleDisconnect(admin, user.id)
      case 'backup':
        return await handleBackup(admin, user.id, body)
      case 'list-backups':
        return await handleListBackups(admin, user.id)
      case 'download-backup':
        return await handleDownloadBackup(admin, user.id, body)
      case 'restore-backup':
        return await handleRestoreBackup(admin, user.id, body)
      case 'get-media':
        return await handleGetMedia(admin, user.id, body)
      case 'delete-media':
        return await handleDeleteMedia(admin, user.id, body)
      default:
        return jsonResponse({ error: `Unknown action: ${body.action}` }, 400)
    }
  } catch (err: unknown) {
    if (err instanceof DriveApiError) {
      return jsonResponse({ error: err.code ?? err.message }, err.status)
    }
    const message =
      err instanceof Error ? err.message : 'Unexpected server error.'
    return jsonResponse({ error: message }, 500)
  }
})
