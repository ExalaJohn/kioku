import { DriveReauthError } from './driveBackup'
import {
  findFileInLinkedFolders,
  isLocalFolderSupported,
  listLinkedFolders,
} from './localFolders'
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

async function idbClearAllEntries(): Promise<void> {
  const db = await openMediaDb()
  if (!db) return

  await new Promise<void>((resolve, reject) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite')
      tx.objectStore(IDB_STORE).clear()
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error ?? new Error('Failed clearing media cache.'))
      tx.onabort = () => reject(tx.error ?? new Error('Media cache clear aborted.'))
    } catch (err) {
      reject(err)
    }
  })
}

/**
 * Clears all locally cached blobs in IndexedDB (`kioku-media-cache`) and
 * in-memory data URLs without touching Google Drive or Supabase.
 */
export async function clearLocalMediaCache(): Promise<void> {
  dataUrlCache.clear()
  await idbClearAllEntries()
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
  target: { driveFileId?: string; filename?: string; mediaId?: string },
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
      mediaId: target.mediaId,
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
        (target.mediaId && rec.id === target.mediaId) ||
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
const IMG_SRC_ATTR_REGEX =
  /(<img\b[^>]*?\s)src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi
const EXTERNAL_OR_INLINE_URL = /^(?:https?:|data:|blob:|\/\/|#)/i

export interface ResolvedCardMedia {
  html: string
  imageFilenames: string[]
  soundFilenames: string[]
}

export interface MediaReference {
  filename: string
  kind: 'image' | 'audio'
}

export interface AutoIngestResult {
  uploaded: string[]
  missing: string[]
  needsReconnect: boolean
}

/**
 * Extracts all Anki-compatible `[sound:filename]` and relative `<img src="filename">`
 * media references from a field string (ignoring external/inline URLs).
 */
export function extractMediaReferences(text: string): MediaReference[] {
  if (!text) return []

  const results: MediaReference[] = []
  const seen = new Set<string>()

  SOUND_TOKEN_REGEX.lastIndex = 0
  let soundMatch = SOUND_TOKEN_REGEX.exec(text)
  while (soundMatch !== null) {
    const filename = decodeBasicHtmlEntities(soundMatch[1]).trim()
    if (filename) {
      const key = `audio:${filename}`
      if (!seen.has(key)) {
        seen.add(key)
        results.push({ filename, kind: 'audio' })
      }
    }
    soundMatch = SOUND_TOKEN_REGEX.exec(text)
  }

  IMG_SRC_ATTR_REGEX.lastIndex = 0
  let imgMatch = IMG_SRC_ATTR_REGEX.exec(text)
  while (imgMatch !== null) {
    const rawSrc = imgMatch[2] ?? imgMatch[3] ?? imgMatch[4] ?? ''
    const filename = decodeBasicHtmlEntities(rawSrc).trim()
    if (filename && !EXTERNAL_OR_INLINE_URL.test(filename)) {
      const key = `image:${filename}`
      if (!seen.has(key)) {
        seen.add(key)
        results.push({ filename, kind: 'image' })
      }
    }
    imgMatch = IMG_SRC_ATTR_REGEX.exec(text)
  }

  return results
}

/**
 * Finds referenced `[sound:...]` / relative `<img src="...">` files missing from
 * `user_media`, looks them up in granted linked local folders via direct O(1) lookup,
 * and uploads any found files to Google Drive (caching in IndexedDB).
 */
export async function autoIngestMissingMedia(
  userId: string,
  texts: readonly string[],
): Promise<AutoIngestResult> {
  const uniqueRefs: MediaReference[] = []
  const seen = new Set<string>()

  for (const text of texts) {
    for (const ref of extractMediaReferences(text)) {
      const key = `${ref.kind}:${ref.filename}`
      if (!seen.has(key)) {
        seen.add(key)
        uniqueRefs.push(ref)
      }
    }
  }

  if (uniqueRefs.length === 0) {
    return { uploaded: [], missing: [], needsReconnect: false }
  }

  const mediaMap = await loadUserMediaMap(userId)
  const missingRefs = uniqueRefs.filter(
    (ref) => !findMediaRecordInMap(mediaMap, ref.filename),
  )

  if (missingRefs.length === 0) {
    return { uploaded: [], missing: [], needsReconnect: false }
  }

  if (!isLocalFolderSupported()) {
    return {
      uploaded: [],
      missing: missingRefs.map((r) => r.filename),
      needsReconnect: false,
    }
  }

  const folders = await listLinkedFolders()
  if (folders.length === 0) {
    return {
      uploaded: [],
      missing: missingRefs.map((r) => r.filename),
      needsReconnect: false,
    }
  }

  const hasGranted = folders.some((f) => f.permission === 'granted')
  const hasPrompt = folders.some((f) => f.permission === 'prompt')

  if (!hasGranted) {
    return {
      uploaded: [],
      missing: missingRefs.map((r) => r.filename),
      needsReconnect: hasPrompt,
    }
  }

  const uploaded: string[] = []
  const stillMissing: string[] = []

  for (const ref of missingRefs) {
    const localFile = await findFileInLinkedFolders(ref.filename)
    if (!localFile) {
      stillMissing.push(ref.filename)
      continue
    }

    const fileToUpload =
      localFile.name === ref.filename
        ? localFile
        : new File([localFile], ref.filename, {
            type: localFile.type,
            lastModified: localFile.lastModified,
          })

    const record = await uploadMediaFile(userId, fileToUpload, ref.kind)
    uploaded.push(record.filename)
  }

  return {
    uploaded,
    missing: stillMissing,
    needsReconnect: stillMissing.length > 0 && hasPrompt,
  }
}

/**
 * Prepares Anki-compatible card HTML for lightweight sandboxed `iframe.srcdoc` rendering:
 * 1. Replaces `[sound:filename]` tokens with compact `.kioku-sound-btn` replay buttons
 *    and collects `soundFilenames` in order.
 * 2. Replaces relative `<img src="filename">` matching `user_media` with a lightweight
 *    `data-kioku-img="filename"` placeholder (stripping the broken relative `src` and
 *    never inlining base64 into `srcdoc`) and returns the deduplicated `imageFilenames`.
 */
export async function resolveCardMedia(
  userId: string,
  html: string,
): Promise<ResolvedCardMedia> {
  const soundFilenames: string[] = []

  // Step 1: Replace [sound:filename] tokens with compact replay buttons
  let workingHtml = html.replace(
    SOUND_TOKEN_REGEX,
    (_match, rawFilename: string) => {
      const filename = decodeBasicHtmlEntities(rawFilename).trim()
      if (!filename) return ''
      soundFilenames.push(filename)
      const escaped = escapeHtmlAttribute(filename)
      return `<button type="button" class="kioku-sound-btn" data-kioku-sound="${escaped}" aria-label="Play audio ${escaped}">▶</button>`
    },
  )

  // Step 2: Check for relative <img src="..."> targets
  IMG_SRC_ATTR_REGEX.lastIndex = 0
  let hasRelativeImg = false
  let scanMatch = IMG_SRC_ATTR_REGEX.exec(workingHtml)
  while (scanMatch !== null) {
    const rawSrc = scanMatch[2] ?? scanMatch[3] ?? scanMatch[4] ?? ''
    const trimmed = rawSrc.trim()
    if (trimmed && !EXTERNAL_OR_INLINE_URL.test(trimmed)) {
      hasRelativeImg = true
      break
    }
    scanMatch = IMG_SRC_ATTR_REGEX.exec(workingHtml)
  }

  if (!hasRelativeImg) {
    return { html: workingHtml, imageFilenames: [], soundFilenames }
  }

  let mediaMap: Map<string, UserMediaRecord>
  try {
    mediaMap = await loadUserMediaMap(userId)
  } catch {
    return { html: workingHtml, imageFilenames: [], soundFilenames }
  }

  const matchedFilenames = new Set<string>()
  IMG_SRC_ATTR_REGEX.lastIndex = 0
  workingHtml = workingHtml.replace(
    IMG_SRC_ATTR_REGEX,
    (
      fullMatch: string,
      prefix: string,
      dqVal: string | undefined,
      sqVal: string | undefined,
      uqVal: string | undefined,
    ) => {
      const rawSrc = dqVal ?? sqVal ?? uqVal ?? ''
      const trimmed = rawSrc.trim()
      if (!trimmed || EXTERNAL_OR_INLINE_URL.test(trimmed)) {
        return fullMatch
      }
      const record = findMediaRecordInMap(mediaMap, rawSrc)
      if (!record) {
        return fullMatch
      }
      matchedFilenames.add(record.filename)
      return `${prefix}data-kioku-img="${escapeHtmlAttribute(record.filename)}"`
    },
  )

  return {
    html: workingHtml,
    imageFilenames: Array.from(matchedFilenames),
    soundFilenames,
  }
}

/**
 * Resolves a list of `user_media` image filenames (used on a single card side)
 * into a `{ [filename]: dataUrl }` map for `postMessage` injection into the iframe.
 */
export async function resolveImageDataUrls(
  userId: string,
  imageFilenames: readonly string[],
): Promise<Record<string, string>> {
  if (imageFilenames.length === 0) return {}

  let mediaMap: Map<string, UserMediaRecord>
  try {
    mediaMap = await loadUserMediaMap(userId)
  } catch {
    return {}
  }

  const images: Record<string, string> = {}
  const uniqueNames = Array.from(new Set(imageFilenames))

  await Promise.all(
    uniqueNames.map(async (filename) => {
      const record = findMediaRecordInMap(mediaMap, filename)
      if (!record) return
      try {
        images[filename] = await getMediaDataUrl(record.drive_file_id)
      } catch {
        // Leave image unresolved on error without breaking card render
      }
    }),
  )

  return images
}
