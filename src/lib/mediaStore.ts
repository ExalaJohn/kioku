import { DriveReauthError } from './driveBackup'
import { supabase } from './supabase'

export type MediaKind = 'image' | 'audio' | 'font'

export interface UserMediaRecord {
  id: string
  filename: string
  drive_file_id: string
  mime_type: string
  size_bytes: number
  kind: MediaKind
}

export class DriveNotConnectedError extends Error {
  constructor(
    message = 'Connect Google Drive in Backups first to attach media.',
  ) {
    super(message)
    this.name = 'DriveNotConnectedError'
  }
}

interface CachedMediaEntry {
  driveFileId: string
  mimeType: string
  blob: Blob
  cachedAt: number
}

const IDB_NAME = 'kioku-media-cache'
const IDB_VERSION = 1
const IDB_STORE = 'files'
const PAGE_SIZE = 1000
const MAX_DATA_URL_CACHE = 120

const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL as string
const SUPABASE_PUBLISHABLE_KEY = import.meta.env
  .VITE_SUPABASE_PUBLISHABLE_KEY as string

let dbPromise: Promise<IDBDatabase | null> | null = null

let cachedMediaUserId: string | null = null
let cachedMediaMap: Map<string, UserMediaRecord> | null = null
let inFlightMediaMapLoad: {
  userId: string
  promise: Promise<Map<string, UserMediaRecord>>
} | null = null

const inFlightBlobFetches = new Map<string, Promise<Blob>>()
const dataUrlCache = new Map<string, string>()

function openMediaDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') {
    return Promise.resolve(null)
  }
  if (dbPromise) {
    return dbPromise
  }

  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const request = indexedDB.open(IDB_NAME, IDB_VERSION)
      request.onupgradeneeded = () => {
        const db = request.result
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE, { keyPath: 'driveFileId' })
        }
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => resolve(null)
    } catch {
      resolve(null)
    }
  })

  return dbPromise
}

async function idbGetEntry(driveFileId: string): Promise<CachedMediaEntry | null> {
  const db = await openMediaDb()
  if (!db) return null

  return new Promise<CachedMediaEntry | null>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly')
      const req = tx.objectStore(IDB_STORE).get(driveFileId)
      req.onsuccess = () => {
        const val = req.result as CachedMediaEntry | undefined
        resolve(val && val.blob instanceof Blob ? val : null)
      }
      req.onerror = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
}

async function idbPutEntry(entry: CachedMediaEntry): Promise<void> {
  const db = await openMediaDb()
  if (!db) return

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite')
      tx.objectStore(IDB_STORE).put(entry)
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
      tx.onabort = () => resolve()
    } catch {
      resolve()
    }
  })
}

async function idbDeleteEntry(driveFileId: string): Promise<void> {
  const db = await openMediaDb()
  if (!db) return

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite')
      tx.objectStore(IDB_STORE).delete(driveFileId)
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
      tx.onabort = () => resolve()
    } catch {
      resolve()
    }
  })
}

function setDataUrlCache(driveFileId: string, dataUrl: string): void {
  if (dataUrlCache.has(driveFileId)) {
    dataUrlCache.delete(driveFileId)
  } else if (dataUrlCache.size >= MAX_DATA_URL_CACHE) {
    const oldestKey = dataUrlCache.keys().next().value
    if (oldestKey !== undefined) {
      dataUrlCache.delete(oldestKey)
    }
  }
  dataUrlCache.set(driveFileId, dataUrl)
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result)
      } else {
        reject(new Error('Failed converting media blob to data URL.'))
      }
    }
    reader.onerror = () =>
      reject(reader.error ?? new Error('Failed reading media blob.'))
    reader.readAsDataURL(blob)
  })
}

async function getAccessTokenOrThrow(): Promise<string> {
  const {
    data: { session },
    error,
  } = await supabase.auth.getSession()
  if (error || !session?.access_token) {
    throw new Error('Your session has expired. Please sign in again.')
  }
  return session.access_token
}

async function parseErrorResponse(res: Response, fallback: string): Promise<Error> {
  let serverError = ''
  try {
    const body = (await res.clone().json()) as { error?: unknown }
    if (typeof body?.error === 'string') {
      serverError = body.error.trim()
    }
  } catch {
    // Non-JSON response
  }

  if (serverError === 'DRIVE_REAUTH_REQUIRED') {
    return new DriveReauthError()
  }
  if (
    serverError.toLowerCase().includes('google drive is not connected') ||
    serverError.toLowerCase().includes('not connected')
  ) {
    return new DriveNotConnectedError()
  }
  return new Error(serverError || fallback)
}

async function computeFileSha256Hex(file: File): Promise<string> {
  const buffer = await file.arrayBuffer()
  const digest = await window.crypto.subtle.digest('SHA-256', buffer)
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('')
}

function normalizeMediaRow(row: Record<string, unknown>): UserMediaRecord {
  const rawKind = typeof row.kind === 'string' ? row.kind : 'image'
  const kind: MediaKind =
    rawKind === 'audio' || rawKind === 'font' ? rawKind : 'image'
  return {
    id: String(row.id),
    filename: String(row.filename),
    drive_file_id: String(row.drive_file_id),
    mime_type:
      typeof row.mime_type === 'string' && row.mime_type
        ? row.mime_type
        : 'application/octet-stream',
    size_bytes: typeof row.size_bytes === 'number' ? row.size_bytes : 0,
    kind,
  }
}

export async function loadUserMediaMap(
  userId: string,
  forceRefresh = false,
): Promise<Map<string, UserMediaRecord>> {
  if (!forceRefresh && cachedMediaUserId === userId && cachedMediaMap) {
    return cachedMediaMap
  }

  if (!forceRefresh && inFlightMediaMapLoad?.userId === userId) {
    return inFlightMediaMapLoad.promise
  }

  const promise = (async () => {
    const map = new Map<string, UserMediaRecord>()
    let offset = 0

    while (true) {
      const { data, error } = await supabase
        .from('user_media')
        .select('id, filename, drive_file_id, mime_type, size_bytes, kind')
        .eq('user_id', userId)
        .order('id', { ascending: true })
        .range(offset, offset + PAGE_SIZE - 1)

      if (error) {
        throw new Error(error.message)
      }

      const batch = (data ?? []) as Record<string, unknown>[]
      for (const row of batch) {
        const record = normalizeMediaRow(row)
        map.set(record.filename, record)
      }

      if (batch.length < PAGE_SIZE) {
        break
      }
      offset += PAGE_SIZE
    }

    cachedMediaUserId = userId
    cachedMediaMap = map
    return map
  })().finally(() => {
    if (inFlightMediaMapLoad?.promise === promise) {
      inFlightMediaMapLoad = null
    }
  })

  inFlightMediaMapLoad = { userId, promise }
  return promise
}

export async function refreshUserMediaMap(
  userId: string,
): Promise<Map<string, UserMediaRecord>> {
  return loadUserMediaMap(userId, true)
}

export function clearUserMediaCache(): void {
  cachedMediaUserId = null
  cachedMediaMap = null
  inFlightMediaMapLoad = null
}

function safeDecodeUri(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function decodeBasicHtmlEntities(value: string): string {
  return value
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
}

export function findMediaRecordInMap(
  mediaMap: Map<string, UserMediaRecord>,
  rawFilename: string,
): UserMediaRecord | null {
  const cleaned = decodeBasicHtmlEntities(rawFilename).trim()
  if (!cleaned) return null

  const candidates = new Set<string>([
    cleaned,
    safeDecodeUri(cleaned),
    cleaned.split(/[?#]/)[0],
    safeDecodeUri(cleaned.split(/[?#]/)[0]),
  ])

  for (const candidate of candidates) {
    const exact = mediaMap.get(candidate)
    if (exact) return exact
    const base = candidate.split(/[/\\]/).pop()
    if (base) {
      const byBase = mediaMap.get(base)
      if (byBase) return byBase
    }
  }

  // Case-insensitive fallback
  const lowerCandidates = new Set(
    Array.from(candidates).flatMap((c) => {
      const base = c.split(/[/\\]/).pop() ?? c
      return [c.toLowerCase(), base.toLowerCase()]
    }),
  )
  for (const [name, record] of mediaMap) {
    if (lowerCandidates.has(name.toLowerCase())) {
      return record
    }
  }

  return null
}

export async function uploadMediaFile(
  userId: string,
  file: File,
  kind: MediaKind,
): Promise<UserMediaRecord> {
  const accessToken = await getAccessTokenOrThrow()
  const sha256 = await computeFileSha256Hex(file)

  const formData = new FormData()
  formData.append('action', 'upload-media')
  formData.append('kind', kind)
  formData.append('sha256', sha256)
  formData.append('file', file, file.name)

  const res = await fetch(`${SUPABASE_URL}/functions/v1/google-drive`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      apikey: SUPABASE_PUBLISHABLE_KEY,
    },
    body: formData,
  })

  if (!res.ok) {
    throw await parseErrorResponse(res, 'Unable to upload media to Google Drive.')
  }

  const body = (await res.json()) as { media?: Record<string, unknown> }
  if (!body?.media) {
    throw new Error('Server did not return uploaded media details.')
  }

  const record = normalizeMediaRow(body.media)

  // Cache uploaded blob directly in IndexedDB so there is no redundant re-download
  const mimeType = record.mime_type || file.type || 'application/octet-stream'
  const cachedBlob =
    file.type === mimeType ? file : new Blob([file], { type: mimeType })
  await idbPutEntry({
    driveFileId: record.drive_file_id,
    mimeType,
    blob: cachedBlob,
    cachedAt: Date.now(),
  })

  if (cachedMediaUserId === userId && cachedMediaMap) {
    cachedMediaMap.set(record.filename, record)
  } else {
    // Hydrate cache lazily next time, or initialize with current record if map was empty
    void loadUserMediaMap(userId, true).catch(() => undefined)
  }

  return record
}

export async function getMediaBlob(driveFileId: string): Promise<Blob> {
  const cached = await idbGetEntry(driveFileId)
  if (cached) {
    return cached.blob
  }

  const inFlight = inFlightBlobFetches.get(driveFileId)
  if (inFlight) {
    return inFlight
  }

  const promise = (async () => {
    const accessToken = await getAccessTokenOrThrow()
    const res = await fetch(`${SUPABASE_URL}/functions/v1/google-drive`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        apikey: SUPABASE_PUBLISHABLE_KEY,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        action: 'get-media',
        driveFileId,
      }),
    })

    if (!res.ok) {
      throw await parseErrorResponse(res, 'Unable to fetch media from Google Drive.')
    }

    const rawBlob = await res.blob()
    const mimeType =
      res.headers.get('content-type')?.split(';')[0]?.trim() ||
      rawBlob.type ||
      'application/octet-stream'
    const blob =
      rawBlob.type === mimeType
        ? rawBlob
        : new Blob([rawBlob], { type: mimeType })

    await idbPutEntry({
      driveFileId,
      mimeType,
      blob,
      cachedAt: Date.now(),
    })

    return blob
  })().finally(() => {
    inFlightBlobFetches.delete(driveFileId)
  })

  inFlightBlobFetches.set(driveFileId, promise)
  return promise
}

export async function getMediaDataUrl(driveFileId: string): Promise<string> {
  const cached = dataUrlCache.get(driveFileId)
  if (cached) {
    return cached
  }

  const blob = await getMediaBlob(driveFileId)
  const dataUrl = await blobToDataUrl(blob)
  setDataUrlCache(driveFileId, dataUrl)
  return dataUrl
}

export async function deleteMediaFile(
  userId: string,
  target: { driveFileId?: string; filename?: string },
): Promise<void> {
  const accessToken = await getAccessTokenOrThrow()
  const res = await fetch(`${SUPABASE_URL}/functions/v1/google-drive`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      apikey: SUPABASE_PUBLISHABLE_KEY,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      action: 'delete-media',
      driveFileId: target.driveFileId,
      filename: target.filename,
    }),
  })

  if (!res.ok) {
    throw await parseErrorResponse(res, 'Unable to delete media file.')
  }

  if (target.driveFileId) {
    dataUrlCache.delete(target.driveFileId)
    await idbDeleteEntry(target.driveFileId)
  }

  if (cachedMediaUserId === userId && cachedMediaMap) {
    for (const [name, rec] of cachedMediaMap) {
      if (
        (target.driveFileId && rec.drive_file_id === target.driveFileId) ||
        (target.filename && name === target.filename)
      ) {
        cachedMediaMap.delete(name)
      }
    }
  }
}

export function escapeHtmlAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

const SOUND_TOKEN_REGEX = /\[sound:([^\]]+)\]/gi
const IMG_SRC_REGEX =
  /(<img\b[^>]*?\bsrc\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi
const EXTERNAL_OR_INLINE_URL = /^(?:https?:|data:|blob:|\/\/|#)/i

export interface ResolvedCardMedia {
  html: string
  sounds: string[]
}

/**
 * Resolves Anki-compatible media references inside rendered card HTML:
 * 1. Replaces `[sound:filename]` tokens with compact replay buttons and collects
 *    the ordered list of sound filenames.
 * 2. Resolves relative `<img src="filename">` references found in `user_media`
 *    into `data:` URLs from IndexedDB / Google Drive for sandboxed iframe rendering.
 */
export async function resolveCardMedia(
  userId: string,
  html: string,
): Promise<ResolvedCardMedia> {
  const sounds: string[] = []

  // Step 1: Replace [sound:filename] tokens with compact replay buttons
  let workingHtml = html.replace(
    SOUND_TOKEN_REGEX,
    (_match, rawFilename: string) => {
      const filename = decodeBasicHtmlEntities(rawFilename).trim()
      if (!filename) return ''
      sounds.push(filename)
      const escaped = escapeHtmlAttribute(filename)
      return `<button type="button" class="kioku-sound-btn" data-kioku-sound="${escaped}" aria-label="Play audio ${escaped}">▶</button>`
    },
  )

  // Step 2: Find relative <img src="..."> targets
  const imgMatches: Array<{ rawSrc: string }> = []
  IMG_SRC_REGEX.lastIndex = 0
  let match = IMG_SRC_REGEX.exec(workingHtml)
  while (match !== null) {
    const rawSrc = match[2] ?? match[3] ?? match[4] ?? ''
    const trimmed = rawSrc.trim()
    if (trimmed && !EXTERNAL_OR_INLINE_URL.test(trimmed)) {
      imgMatches.push({ rawSrc })
    }
    match = IMG_SRC_REGEX.exec(workingHtml)
  }

  if (imgMatches.length === 0) {
    return { html: workingHtml, sounds }
  }

  let mediaMap: Map<string, UserMediaRecord>
  try {
    mediaMap = await loadUserMediaMap(userId)
  } catch {
    return { html: workingHtml, sounds }
  }

  // Deduplicate and resolve all matched images in parallel
  const resolvedByRawSrc = new Map<string, string>()
  const uniqueRawSrcs = Array.from(new Set(imgMatches.map((m) => m.rawSrc)))

  await Promise.all(
    uniqueRawSrcs.map(async (rawSrc) => {
      const record = findMediaRecordInMap(mediaMap, rawSrc)
      if (!record) return
      try {
        const dataUrl = await getMediaDataUrl(record.drive_file_id)
        resolvedByRawSrc.set(rawSrc, dataUrl)
      } catch {
        // Keep original src if fetch fails
      }
    }),
  )

  if (resolvedByRawSrc.size > 0) {
    IMG_SRC_REGEX.lastIndex = 0
    workingHtml = workingHtml.replace(
      IMG_SRC_REGEX,
      (
        fullMatch: string,
        prefix: string,
        dqVal: string | undefined,
        sqVal: string | undefined,
        uqVal: string | undefined,
      ) => {
        const rawSrc = dqVal ?? sqVal ?? uqVal ?? ''
        const resolved = resolvedByRawSrc.get(rawSrc)
        if (!resolved) return fullMatch
        return `${prefix}"${resolved}"`
      },
    )
  }

  return { html: workingHtml, sounds }
}
