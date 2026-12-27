export type FolderPermissionState = 'granted' | 'prompt' | 'denied'
export type CaptureMediaKind = 'image' | 'audio'

interface FsPermissionDescriptor {
  mode?: 'read' | 'readwrite'
}

interface FsHandleLike {
  readonly kind: 'file' | 'directory'
  readonly name: string
  isSameEntry(other: FsHandleLike): Promise<boolean>
  queryPermission?: (
    descriptor?: FsPermissionDescriptor,
  ) => Promise<FolderPermissionState>
  requestPermission?: (
    descriptor?: FsPermissionDescriptor,
  ) => Promise<FolderPermissionState>
}

interface FsFileHandleLike extends FsHandleLike {
  readonly kind: 'file'
  getFile(): Promise<File>
}

interface FsDirectoryHandleLike extends FsHandleLike {
  readonly kind: 'directory'
  getFileHandle(name: string): Promise<FsFileHandleLike>
  values(): AsyncIterableIterator<FsHandleLike>
}

interface DirectoryPickerWindow extends Window {
  showDirectoryPicker?: (options?: {
    id?: string
    mode?: 'read' | 'readwrite'
  }) => Promise<FsDirectoryHandleLike>
}

interface StoredFolderRecord {
  id: string
  name: string
  handle: FsDirectoryHandleLike
  addedAt: number
}

export interface LinkedFolderInfo {
  id: string
  name: string
  permission: FolderPermissionState
  addedAt: number
}

export interface RecentCaptureItem {
  folderId: string
  folderName: string
  name: string
  kind: CaptureMediaKind
  size: number
  lastModified: number
  file: File
  getFile: () => Promise<File>
}

export interface SkippedLargeFolder {
  id: string
  name: string
  skippedReason: 'large'
}

export interface RecentCapturesScanResult {
  items: RecentCaptureItem[]
  skippedFolders: SkippedLargeFolder[]
}

const IDB_NAME = 'kioku-local-folders'
const IDB_VERSION = 1
const IDB_STORE = 'folders'
const LARGE_FOLDER_ENTRY_CAP = 500

const IMAGE_EXTENSIONS = new Set([
  'png',
  'jpg',
  'jpeg',
  'webp',
  'gif',
  'avif',
])

const AUDIO_EXTENSIONS = new Set([
  'mp3',
  'wav',
  'ogg',
  'm4a',
  'opus',
  'flac',
  'aac',
  'webm',
])

let foldersDbPromise: Promise<IDBDatabase | null> | null = null

export function isLocalFolderSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    'showDirectoryPicker' in window &&
    typeof (window as DirectoryPickerWindow).showDirectoryPicker === 'function'
  )
}

export function classifySupportedMediaFilename(
  filename: string,
): CaptureMediaKind | null {
  const dotIdx = filename.lastIndexOf('.')
  if (dotIdx === -1 || dotIdx === filename.length - 1) return null
  const ext = filename.slice(dotIdx + 1).toLowerCase()
  if (IMAGE_EXTENSIONS.has(ext)) return 'image'
  if (AUDIO_EXTENSIONS.has(ext)) return 'audio'
  return null
}

export function classifySupportedMediaFile(file: File): CaptureMediaKind | null {
  const mime = (file.type || '').toLowerCase()
  if (mime.startsWith('image/')) return 'image'
  if (mime.startsWith('audio/')) return 'audio'
  return classifySupportedMediaFilename(file.name)
}

function openFoldersDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') {
    return Promise.resolve(null)
  }
  if (foldersDbPromise) {
    return foldersDbPromise
  }

  foldersDbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const request = indexedDB.open(IDB_NAME, IDB_VERSION)
      request.onupgradeneeded = () => {
        const db = request.result
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE, { keyPath: 'id' })
        }
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => resolve(null)
    } catch {
      resolve(null)
    }
  })

  return foldersDbPromise
}

async function idbGetAllFolders(): Promise<StoredFolderRecord[]> {
  const db = await openFoldersDb()
  if (!db) return []

  return new Promise<StoredFolderRecord[]>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly')
      const req = tx.objectStore(IDB_STORE).getAll()
      req.onsuccess = () => {
        const list = Array.isArray(req.result)
          ? (req.result as StoredFolderRecord[])
          : []
        list.sort((a, b) => a.addedAt - b.addedAt)
        resolve(list)
      }
      req.onerror = () => resolve([])
    } catch {
      resolve([])
    }
  })
}

async function idbGetFolder(id: string): Promise<StoredFolderRecord | null> {
  const db = await openFoldersDb()
  if (!db) return null

  return new Promise<StoredFolderRecord | null>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly')
      const req = tx.objectStore(IDB_STORE).get(id)
      req.onsuccess = () =>
        resolve((req.result as StoredFolderRecord | undefined) ?? null)
      req.onerror = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
}

async function idbPutFolder(record: StoredFolderRecord): Promise<void> {
  const db = await openFoldersDb()
  if (!db) return

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite')
      tx.objectStore(IDB_STORE).put(record)
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
      tx.onabort = () => resolve()
    } catch {
      resolve()
    }
  })
}

async function idbDeleteFolder(id: string): Promise<void> {
  const db = await openFoldersDb()
  if (!db) return

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite')
      tx.objectStore(IDB_STORE).delete(id)
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
      tx.onabort = () => resolve()
    } catch {
      resolve()
    }
  })
}

async function queryReadPermission(
  handle: FsDirectoryHandleLike,
): Promise<FolderPermissionState> {
  if (typeof handle.queryPermission !== 'function') {
    return 'granted'
  }
  try {
    return await handle.queryPermission({ mode: 'read' })
  } catch {
    return 'denied'
  }
}

async function requestReadPermission(
  handle: FsDirectoryHandleLike,
): Promise<FolderPermissionState> {
  if (typeof handle.requestPermission !== 'function') {
    return queryReadPermission(handle)
  }
  try {
    return await handle.requestPermission({ mode: 'read' })
  } catch {
    return 'denied'
  }
}

export async function listLinkedFolders(): Promise<LinkedFolderInfo[]> {
  if (!isLocalFolderSupported()) return []
  const records = await idbGetAllFolders()
  const infos = await Promise.all(
    records.map(async (record): Promise<LinkedFolderInfo> => ({
      id: record.id,
      name: record.name,
      permission: await queryReadPermission(record.handle),
      addedAt: record.addedAt,
    })),
  )
  return infos
}

export async function pickAndLinkFolder(): Promise<{
  folders: LinkedFolderInfo[]
  added: boolean
  cancelled: boolean
}> {
  if (!isLocalFolderSupported()) {
    return { folders: [], added: false, cancelled: true }
  }

  const picker = (window as DirectoryPickerWindow).showDirectoryPicker
  if (!picker) {
    return { folders: [], added: false, cancelled: true }
  }

  let pickedHandle: FsDirectoryHandleLike
  try {
    pickedHandle = await picker({ mode: 'read' })
  } catch (err: unknown) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      return {
        folders: await listLinkedFolders(),
        added: false,
        cancelled: true,
      }
    }
    throw err
  }

  const existing = await idbGetAllFolders()
  let alreadyLinked = false
  for (const record of existing) {
    try {
      if (await record.handle.isSameEntry(pickedHandle)) {
        alreadyLinked = true
        break
      }
    } catch {
      // Ignore comparison errors on stale handles
    }
  }

  if (!alreadyLinked) {
    await idbPutFolder({
      id: window.crypto.randomUUID(),
      name: pickedHandle.name,
      handle: pickedHandle,
      addedAt: Date.now(),
    })
  }

  return {
    folders: await listLinkedFolders(),
    added: !alreadyLinked,
    cancelled: false,
  }
}

export async function reconnectFolder(id: string): Promise<FolderPermissionState> {
  if (!isLocalFolderSupported()) return 'denied'
  const record = await idbGetFolder(id)
  if (!record) return 'denied'
  return requestReadPermission(record.handle)
}

export async function reconnectAllFolders(): Promise<LinkedFolderInfo[]> {
  if (!isLocalFolderSupported()) return []
  const records = await idbGetAllFolders()

  for (const record of records) {
    const current = await queryReadPermission(record.handle)
    if (current === 'prompt') {
      await requestReadPermission(record.handle)
    }
  }

  return listLinkedFolders()
}

export async function unlinkFolder(id: string): Promise<LinkedFolderInfo[]> {
  await idbDeleteFolder(id)
  return listLinkedFolders()
}

function safeDecodeFilename(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function buildLookupCandidates(rawFilename: string): string[] {
  const base = (rawFilename.trim().split(/[/\\]/).pop() ?? rawFilename).trim()
  if (!base) return []

  const decoded = safeDecodeFilename(base)
  const candidates = new Set<string>([
    base,
    base.normalize('NFC'),
    base.normalize('NFD'),
    decoded,
    decoded.normalize('NFC'),
    decoded.normalize('NFD'),
  ])

  return Array.from(candidates).filter((c) => c.length > 0)
}

/**
 * Direct O(1) lookup across all granted linked folders using `getFileHandle(candidate)`.
 * Never iterates directory entries so huge folders like `collection.media` stay instant.
 */
export async function findFileInLinkedFolders(
  filename: string,
): Promise<File | null> {
  if (!isLocalFolderSupported()) return null
  const candidates = buildLookupCandidates(filename)
  if (candidates.length === 0) return null

  const records = await idbGetAllFolders()
  for (const record of records) {
    const perm = await queryReadPermission(record.handle)
    if (perm !== 'granted') continue

    for (const candidate of candidates) {
      try {
        const fileHandle = await record.handle.getFileHandle(candidate)
        return await fileHandle.getFile()
      } catch {
        // Not found under this candidate; try next candidate or folder
      }
    }
  }

  return null
}

/**
 * Scans granted linked folders for recent image/audio captures.
 * Folders with more than 500 entries are skipped and reported with `skippedReason: 'large'`
 * while remaining active for direct O(1) `findFileInLinkedFolders` lookups.
 */
export async function scanRecentCaptures(
  limit = 16,
): Promise<RecentCapturesScanResult> {
  if (!isLocalFolderSupported()) {
    return { items: [], skippedFolders: [] }
  }

  const records = await idbGetAllFolders()
  const collected: RecentCaptureItem[] = []
  const skippedFolders: SkippedLargeFolder[] = []

  for (const record of records) {
    const perm = await queryReadPermission(record.handle)
    if (perm !== 'granted') continue

    let entryCount = 0
    let isLarge = false
    const matchedHandles: Array<{
      handle: FsFileHandleLike
      kind: CaptureMediaKind
    }> = []

    try {
      for await (const entry of record.handle.values()) {
        entryCount += 1
        if (entryCount > LARGE_FOLDER_ENTRY_CAP) {
          isLarge = true
          break
        }
        if (entry.kind !== 'file') continue
        const kind = classifySupportedMediaFilename(entry.name)
        if (!kind) continue
        matchedHandles.push({
          handle: entry as FsFileHandleLike,
          kind,
        })
      }
    } catch {
      continue
    }

    if (isLarge) {
      skippedFolders.push({
        id: record.id,
        name: record.name,
        skippedReason: 'large',
      })
      continue
    }

    const files = await Promise.all(
      matchedHandles.map(async ({ handle, kind }) => {
        try {
          const file = await handle.getFile()
          return {
            folderId: record.id,
            folderName: record.name,
            name: file.name,
            kind,
            size: file.size,
            lastModified: file.lastModified,
            file,
            getFile: () => handle.getFile(),
          } satisfies RecentCaptureItem
        } catch {
          return null
        }
      }),
    )

    for (const item of files) {
      if (item) collected.push(item)
    }
  }

  collected.sort((a, b) => b.lastModified - a.lastModified)

  return {
    items: collected.slice(0, Math.max(0, limit)),
    skippedFolders,
  }
}
