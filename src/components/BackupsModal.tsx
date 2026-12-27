import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
} from 'react'
import {
  backupToDrive,
  disconnectDrive,
  downloadDriveBackup,
  DriveReauthError,
  formatBackupSize,
  formatBackupTimestamp,
  getBackupKind,
  getDriveStatus,
  listDriveBackups,
  restoreFromDriveBackup,
  restoreFromLocalBackup,
  setDriveAutoBackup,
  startGoogleDriveOAuth,
  triggerJsonFileDownload,
  validateLocalBackupJson,
  type DriveBackupFile,
  type DriveStatus,
  type KiokuBackupFileSummary,
  type RestoreCounts,
} from '../lib/driveBackup'
import { formatFriendlyError } from '../lib/errors'

export type DriveOAuthModalState =
  | { status: 'idle' }
  | { status: 'exchanging' }
  | { status: 'connected' }
  | { status: 'error'; message: string }

interface BackupsModalProps {
  oauthState: DriveOAuthModalState
  initialReauthRequired?: boolean
  onReauthStateChange?: (needed: boolean) => void
  onClearOAuthState: () => void
  onClose: () => void
  onRestored: () => Promise<void>
  onNotify: (text: string, tone?: 'success' | 'info') => void
}

type PendingRestoreTarget =
  | {
      source: 'drive'
      file: DriveBackupFile
    }
  | {
      source: 'local'
      fileName: string
      payload: Record<string, unknown>
      summary: KiokuBackupFileSummary
    }

function formatRestoreSummary(counts: RestoreCounts): string {
  return `${counts.decks} ${counts.decks === 1 ? 'deck' : 'decks'} · ${counts.notes} ${counts.notes === 1 ? 'note' : 'notes'} · ${counts.cards} ${counts.cards === 1 ? 'card' : 'cards'} · ${counts.revlog} ${counts.revlog === 1 ? 'review' : 'reviews'}`
}

export function BackupsModal({
  oauthState,
  initialReauthRequired = false,
  onReauthStateChange,
  onClearOAuthState,
  onClose,
  onRestored,
  onNotify,
}: BackupsModalProps) {
  const localFileInputRef = useRef<HTMLInputElement>(null)
  const confirmInputRef = useRef<HTMLInputElement>(null)
  const confirmPanelRef = useRef<HTMLDivElement>(null)

  const [driveStatus, setDriveStatus] = useState<DriveStatus>({
    connected: false,
    lastBackupAt: null,
    autoBackupEnabled: true,
  })
  const [loadingStatus, setLoadingStatus] = useState(true)
  const [reauthRequired, setReauthRequired] = useState(initialReauthRequired)

  const [files, setFiles] = useState<DriveBackupFile[]>([])
  const [loadingFiles, setLoadingFiles] = useState(false)

  const [backingUp, setBackingUp] = useState(false)
  const [togglingAutoBackup, setTogglingAutoBackup] = useState(false)
  const [disconnecting, setDisconnecting] = useState(false)
  const [downloadingFileId, setDownloadingFileId] = useState<string | null>(null)
  const [restoring, setRestoring] = useState(false)

  const updateReauthRequired = useCallback(
    (needed: boolean) => {
      setReauthRequired(needed)
      onReauthStateChange?.(needed)
    },
    [onReauthStateChange],
  )

  const [pendingRestore, setPendingRestore] = useState<PendingRestoreTarget | null>(
    null,
  )
  const [confirmText, setConfirmText] = useState('')

  const [error, setError] = useState<string | null>(null)
  const [successMessage, setSuccessMessage] = useState<string | null>(null)

  const isBusy =
    oauthState.status === 'exchanging' ||
    backingUp ||
    disconnecting ||
    restoring

  const loadDriveBackups = useCallback(async () => {
    setLoadingFiles(true)
    try {
      const nextFiles = await listDriveBackups()
      setFiles(nextFiles)
      updateReauthRequired(false)
    } catch (err: unknown) {
      if (err instanceof DriveReauthError) {
        updateReauthRequired(true)
        setFiles([])
      } else {
        setError(formatFriendlyError(err, 'Unable to load Drive backups.'))
      }
    } finally {
      setLoadingFiles(false)
    }
  }, [updateReauthRequired])

  useEffect(() => {
    if (oauthState.status === 'exchanging') {
      return
    }

    let cancelled = false

    getDriveStatus()
      .then(async (status) => {
        if (cancelled) return
        setDriveStatus(status)
        setError(null)

        if (!status.connected) {
          updateReauthRequired(false)
          setFiles([])
          return
        }

        setLoadingFiles(true)
        try {
          const nextFiles = await listDriveBackups()
          if (!cancelled) {
            setFiles(nextFiles)
            updateReauthRequired(false)
          }
        } catch (err: unknown) {
          if (!cancelled) {
            if (err instanceof DriveReauthError) {
              updateReauthRequired(true)
              setFiles([])
            } else {
              setError(formatFriendlyError(err, 'Unable to load Drive backups.'))
            }
          }
        } finally {
          if (!cancelled) {
            setLoadingFiles(false)
          }
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          if (err instanceof DriveReauthError) {
            updateReauthRequired(true)
          } else {
            setError(
              formatFriendlyError(err, 'Unable to check Google Drive status.'),
            )
          }
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoadingStatus(false)
        }
      })

    return () => {
      cancelled = true
    }
  }, [oauthState.status, updateReauthRequired])

  useEffect(() => {
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape' && !isBusy) {
        onClose()
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => {
      document.body.style.overflow = previousOverflow
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [isBusy, onClose])

  useEffect(() => {
    if (pendingRestore) {
      confirmPanelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
      confirmInputRef.current?.focus()
    }
  }, [pendingRestore])

  function handleConnectDrive() {
    setError(null)
    setSuccessMessage(null)
    onClearOAuthState()
    try {
      startGoogleDriveOAuth()
    } catch (err: unknown) {
      setError(
        formatFriendlyError(err, 'Unable to start Google Drive authorization.'),
      )
    }
  }

  async function handleBackupNow() {
    if (isBusy) return
    setError(null)
    setSuccessMessage(null)
    onClearOAuthState()
    setBackingUp(true)

    try {
      const result = await backupToDrive({ auto: false })
      if (!result.skipped) {
        const { file } = result
        setDriveStatus((prev) => ({
          ...prev,
          connected: true,
          lastBackupAt: file.createdTime ?? new Date().toISOString(),
        }))
        updateReauthRequired(false)
        setFiles((prev) => [file, ...prev.filter((item) => item.id !== file.id)])
        setSuccessMessage(`Backup saved to Kioku/Backups/${file.name}`)
        onNotify('Backup saved to Google Drive')
      }
    } catch (err: unknown) {
      if (err instanceof DriveReauthError) {
        updateReauthRequired(true)
      } else {
        setError(formatFriendlyError(err, 'Unable to create Google Drive backup.'))
      }
    } finally {
      setBackingUp(false)
    }
  }

  async function handleToggleAutoBackup() {
    if (isBusy || togglingAutoBackup) return
    setError(null)
    setSuccessMessage(null)
    const nextEnabled = !driveStatus.autoBackupEnabled
    setTogglingAutoBackup(true)

    try {
      const res = await setDriveAutoBackup(nextEnabled)
      setDriveStatus((prev) => ({
        ...prev,
        autoBackupEnabled: res.autoBackupEnabled,
      }))
      onNotify(
        res.autoBackupEnabled
          ? 'Daily auto-backup enabled'
          : 'Daily auto-backup paused',
        'info',
      )
    } catch (err: unknown) {
      if (err instanceof DriveReauthError) {
        updateReauthRequired(true)
      } else {
        setError(
          formatFriendlyError(err, 'Unable to update auto-backup setting.'),
        )
      }
    } finally {
      setTogglingAutoBackup(false)
    }
  }

  async function handleDisconnect() {
    if (isBusy) return
    setError(null)
    setSuccessMessage(null)
    onClearOAuthState()
    setDisconnecting(true)

    try {
      await disconnectDrive()
      setDriveStatus({
        connected: false,
        lastBackupAt: null,
        autoBackupEnabled: true,
      })
      updateReauthRequired(false)
      setFiles([])
      if (pendingRestore?.source === 'drive') {
        setPendingRestore(null)
        setConfirmText('')
      }
      onNotify('Google Drive disconnected', 'info')
    } catch (err: unknown) {
      setError(formatFriendlyError(err, 'Unable to disconnect Google Drive.'))
    } finally {
      setDisconnecting(false)
    }
  }

  async function handleDownloadFile(file: DriveBackupFile) {
    if (downloadingFileId || isBusy) return
    setError(null)
    setSuccessMessage(null)
    setDownloadingFileId(file.id)

    try {
      const data = await downloadDriveBackup(file.id)
      triggerJsonFileDownload(data, file.name)
      onNotify(`Downloaded ${file.name}`)
    } catch (err: unknown) {
      if (err instanceof DriveReauthError) {
        updateReauthRequired(true)
      } else {
        setError(formatFriendlyError(err, 'Unable to download backup file.'))
      }
    } finally {
      setDownloadingFileId(null)
    }
  }

  function handleSelectDriveRestore(file: DriveBackupFile) {
    setError(null)
    setSuccessMessage(null)
    setConfirmText('')
    setPendingRestore({ source: 'drive', file })
  }

  async function handleLocalFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return

    setError(null)
    setSuccessMessage(null)
    onClearOAuthState()

    try {
      const rawText = await file.text()
      let parsed: unknown
      try {
        parsed = JSON.parse(rawText)
      } catch {
        setError('The selected file is not valid JSON.')
        return
      }

      const { payload, summary } = validateLocalBackupJson(parsed)
      setConfirmText('')
      setPendingRestore({
        source: 'local',
        fileName: file.name,
        payload,
        summary,
      })
    } catch (err: unknown) {
      setError(formatFriendlyError(err, 'Unable to read the selected backup file.'))
    }
  }

  async function handleConfirmRestore(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!pendingRestore || confirmText !== 'RESTORE' || isBusy) return

    setError(null)
    setSuccessMessage(null)
    setRestoring(true)

    try {
      const restored =
        pendingRestore.source === 'drive'
          ? await restoreFromDriveBackup(pendingRestore.file.id)
          : await restoreFromLocalBackup(pendingRestore.payload)

      setPendingRestore(null)
      setConfirmText('')
      await onRestored()

      const summaryText = `Restored: ${formatRestoreSummary(restored)}`
      setSuccessMessage(summaryText)
      onNotify(summaryText)
    } catch (err: unknown) {
      if (err instanceof DriveReauthError) {
        updateReauthRequired(true)
        setPendingRestore(null)
        setConfirmText('')
      } else {
        setError(formatFriendlyError(err, 'Unable to restore backup.'))
      }
    } finally {
      setRestoring(false)
    }
  }

  const displayedError =
    error ?? (oauthState.status === 'error' ? oauthState.message : null)

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="backups-modal-title"
      onClick={(event) => {
        if (event.target === event.currentTarget && !isBusy) {
          onClose()
        }
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-2.5 sm:p-4"
    >
      <div className="flex max-h-[90dvh] w-full max-w-2xl flex-col overflow-hidden rounded-md border border-border bg-surface text-text">
        {/* Modal header */}
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3.5 py-3 sm:px-5">
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <h2
              id="backups-modal-title"
              className="font-serif text-lg font-semibold text-text"
            >
              Backups
            </h2>
            <span className="text-xs text-text-muted">Google Drive · JSON</span>
          </div>
          <button
            type="button"
            disabled={isBusy}
            onClick={onClose}
            aria-label="Close backups modal"
            className="inline-flex min-h-[40px] min-w-[40px] shrink-0 items-center justify-center rounded-md text-lg text-text-muted hover:bg-surface-subtle hover:text-text disabled:opacity-40 sm:min-h-[36px] sm:min-w-[36px]"
          >
            ×
          </button>
        </div>

        {/* Scrollable body */}
        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto overscroll-contain p-3.5 sm:p-5">
          {/* 1. Google Drive Connection Section */}
          <div className="space-y-3 rounded-md border border-border bg-bg p-3.5 sm:p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-semibold tracking-wide text-text-muted uppercase">
                Google Drive
              </h3>
              {driveStatus.connected && !reauthRequired && oauthState.status !== 'exchanging' && (
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-rating-good">
                  <span
                    aria-hidden="true"
                    className="h-2 w-2 rounded-full bg-rating-good"
                  />
                  Connected
                </span>
              )}
            </div>

            {oauthState.status === 'exchanging' ? (
              <p className="text-sm text-text-muted">
                Connecting your Google Drive account…
              </p>
            ) : reauthRequired ? (
              <div className="space-y-3">
                <p className="text-sm leading-relaxed text-text">
                  Your Google Drive authorization expired or was revoked. Reconnect
                  to continue creating and viewing Drive backups.
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={handleConnectDrive}
                    className="min-h-[44px] rounded-md bg-accent px-4 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 disabled:opacity-50 sm:min-h-[38px]"
                  >
                    Reconnect Google Drive
                  </button>
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => void handleDisconnect()}
                    className="min-h-[44px] rounded-md border border-border bg-surface px-3.5 text-sm font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-stamp disabled:opacity-50 sm:min-h-[38px]"
                  >
                    {disconnecting ? 'Disconnecting…' : 'Disconnect'}
                  </button>
                </div>
              </div>
            ) : loadingStatus ? (
              <p className="text-sm text-text-muted">
                Checking Google Drive connection…
              </p>
            ) : !driveStatus.connected ? (
              <div className="space-y-3">
                <p className="text-sm leading-relaxed text-text-muted">
                  Back up your entire Kioku collection (decks, note types, notes,
                  cards, FSRS review history, and font metadata) as JSON inside{' '}
                  <span className="font-mono text-xs text-text">
                    My Drive/Kioku/Backups
                  </span>
                  . Kioku only requests access to files it creates.
                </p>
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={handleConnectDrive}
                  className="min-h-[44px] rounded-md bg-accent px-4 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 disabled:opacity-50 sm:min-h-[38px]"
                >
                  Connect Google Drive
                </button>
              </div>
            ) : (
              <div className="space-y-3">
                <p className="text-xs text-text-muted">
                  Last backup:{' '}
                  <span className="font-medium text-text">
                    {formatBackupTimestamp(driveStatus.lastBackupAt)}
                  </span>
                </p>

                <div className="flex items-center justify-between gap-3 rounded-md border border-border bg-surface px-3 py-2.5">
                  <div className="min-w-0">
                    <p
                      id="auto-backup-label"
                      className="text-xs font-medium text-text"
                    >
                      Auto-backup daily
                    </p>
                    <p
                      id="auto-backup-desc"
                      className="mt-0.5 text-[11px] text-text-muted"
                    >
                      Runs once every 24h on open · keeps last 30
                    </p>
                  </div>

                  <button
                    type="button"
                    role="switch"
                    aria-checked={driveStatus.autoBackupEnabled}
                    aria-labelledby="auto-backup-label"
                    aria-describedby="auto-backup-desc"
                    disabled={isBusy || togglingAutoBackup}
                    onClick={() => void handleToggleAutoBackup()}
                    className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-end focus:outline-none disabled:opacity-50 sm:min-h-[32px]"
                  >
                    <span
                      className={`relative inline-flex h-6 w-11 items-center rounded-full border transition-colors ${
                        driveStatus.autoBackupEnabled
                          ? 'border-accent bg-accent'
                          : 'border-border bg-surface-subtle'
                      }`}
                    >
                      <span
                        className={`inline-block h-4 w-4 rounded-full transition-transform ${
                          driveStatus.autoBackupEnabled
                            ? 'translate-x-5 bg-[#FCFBF8]'
                            : 'translate-x-1 bg-text-muted'
                        }`}
                      />
                    </span>
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => void handleBackupNow()}
                    className="min-h-[44px] rounded-md bg-accent px-4 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 disabled:opacity-50 sm:min-h-[38px]"
                  >
                    {backingUp ? 'Backing up…' : 'Backup to Drive Now'}
                  </button>

                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => void handleDisconnect()}
                    className="min-h-[44px] rounded-md border border-border bg-surface px-3.5 text-sm font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-stamp disabled:opacity-50 sm:min-h-[38px]"
                  >
                    {disconnecting ? 'Disconnecting…' : 'Disconnect'}
                  </button>
                </div>

                <p className="text-[11px] text-text-muted">
                  Disconnecting stops future backups without deleting existing files in
                  Google Drive.
                </p>
              </div>
            )}
          </div>

          {/* 2. Drive Backups List */}
          {driveStatus.connected &&
            !reauthRequired &&
            oauthState.status !== 'exchanging' && (
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-baseline gap-2">
                    <h3 className="text-xs font-semibold tracking-wide text-text-muted uppercase">
                      Drive Backups
                    </h3>
                    <span className="font-mono text-[11px] text-text-muted">
                      Kioku/Backups
                    </span>
                  </div>
                  <button
                    type="button"
                    disabled={loadingFiles || isBusy}
                    onClick={() => void loadDriveBackups()}
                    className="min-h-[36px] rounded-md border border-border bg-surface px-2.5 text-xs font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text disabled:opacity-45 sm:min-h-[30px]"
                  >
                    {loadingFiles ? 'Refreshing…' : 'Refresh'}
                  </button>
                </div>

                {loadingFiles && files.length === 0 ? (
                  <div className="rounded-md border border-border bg-bg p-4 text-center text-xs text-text-muted">
                    Loading backups from Google Drive…
                  </div>
                ) : files.length === 0 ? (
                  <div className="rounded-md border border-border bg-bg p-4 text-center text-xs text-text-muted">
                    No backups in <span className="font-mono">Kioku/Backups</span> yet.
                  </div>
                ) : (
                  <ul className="divide-y divide-border overflow-hidden rounded-md border border-border bg-bg">
                    {files.map((file) => {
                      const sizeLabel = formatBackupSize(file.size)
                      const backupKind = getBackupKind(file.name)
                      const isDownloading = downloadingFileId === file.id
                      const isSelectedForRestore =
                        pendingRestore?.source === 'drive' &&
                        pendingRestore.file.id === file.id

                      return (
                        <li
                          key={file.id}
                          className="flex flex-col gap-2.5 px-3.5 py-3 sm:flex-row sm:items-center sm:justify-between"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <p className="min-w-0 break-all font-mono text-xs font-medium text-text sm:truncate">
                                {file.name}
                              </p>
                              {backupKind === 'auto' && (
                                <span className="shrink-0 rounded-[4px] border border-border bg-surface-subtle px-1.5 py-0.5 text-[10px] font-medium tracking-wide text-text-muted uppercase">
                                  Auto
                                </span>
                              )}
                              {backupKind === 'manual' && (
                                <span className="shrink-0 rounded-[4px] border border-border bg-surface px-1.5 py-0.5 text-[10px] font-medium tracking-wide text-text uppercase">
                                  Manual
                                </span>
                              )}
                            </div>
                            <p className="mt-0.5 text-[11px] text-text-muted">
                              {formatBackupTimestamp(file.createdTime)}
                              {sizeLabel ? ` · ${sizeLabel}` : ''}
                            </p>
                          </div>

                          <div className="flex shrink-0 items-center gap-2">
                            <button
                              type="button"
                              disabled={Boolean(downloadingFileId) || isBusy}
                              onClick={() => void handleDownloadFile(file)}
                              className="min-h-[44px] flex-1 rounded-md border border-border bg-surface px-3 text-xs font-medium text-text transition-colors hover:bg-surface-subtle disabled:opacity-45 sm:min-h-[32px] sm:flex-initial"
                            >
                              {isDownloading ? 'Saving…' : 'Download'}
                            </button>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => handleSelectDriveRestore(file)}
                              className={`min-h-[44px] flex-1 rounded-md border px-3 text-xs font-medium transition-colors disabled:opacity-45 sm:min-h-[32px] sm:flex-initial ${
                                isSelectedForRestore
                                  ? 'border-stamp bg-stamp/10 text-stamp'
                                  : 'border-border bg-surface text-text-muted hover:border-stamp/50 hover:text-stamp'
                              }`}
                            >
                              Restore
                            </button>
                          </div>
                        </li>
                      )
                    })}
                  </ul>
                )}
              </div>
            )}

          {/* 3. Local Backup / Disaster Recovery Section */}
          <div className="space-y-2">
            <div className="flex items-baseline gap-2">
              <h3 className="text-xs font-semibold tracking-wide text-text-muted uppercase">
                Local Restore
              </h3>
              <span className="text-[11px] text-text-muted">
                Disaster recovery
              </span>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border bg-bg p-3.5">
              <div className="min-w-0 flex-1">
                <p className="text-xs font-medium text-text">
                  Restore from a local Kioku backup file
                </p>
                <p className="mt-0.5 text-[11px] text-text-muted">
                  Works anytime from a downloaded <span className="font-mono">.json</span>{' '}
                  backup, even when Google Drive is not connected.
                </p>
              </div>

              <div>
                <input
                  ref={localFileInputRef}
                  type="file"
                  accept=".json,application/json"
                  onChange={handleLocalFileChange}
                  className="sr-only"
                  aria-label="Restore from local JSON backup file"
                />
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => localFileInputRef.current?.click()}
                  className="min-h-[44px] rounded-md border border-border bg-surface px-3.5 text-xs font-medium text-text transition-colors hover:bg-surface-subtle disabled:opacity-45 sm:min-h-[36px]"
                >
                  Restore from Local .json File
                </button>
              </div>
            </div>
          </div>

          {/* 4. Restore Confirmation Panel */}
          {pendingRestore && (
            <div
              ref={confirmPanelRef}
              className="space-y-3 rounded-md border border-stamp/40 bg-stamp/5 p-3.5 sm:p-4"
            >
              <div>
                <h3 className="font-serif text-sm font-semibold text-text">
                  Confirm Collection Restore
                </h3>
                <p className="mt-1 text-xs leading-relaxed text-text-muted">
                  Restoring{' '}
                  <span className="break-all font-mono font-medium text-text">
                    {pendingRestore.source === 'drive'
                      ? pendingRestore.file.name
                      : pendingRestore.fileName}
                  </span>{' '}
                  will permanently replace all of your current{' '}
                  <strong className="font-medium text-text">
                    decks, note types, notes, cards, and review history
                  </strong>
                  .
                </p>

                {pendingRestore.source === 'local' && (
                  <p className="mt-1.5 text-[11px] text-text-muted">
                    Backup contents:{' '}
                    <span className="font-medium text-text">
                      {pendingRestore.summary.decks}{' '}
                      {pendingRestore.summary.decks === 1 ? 'deck' : 'decks'} ·{' '}
                      {pendingRestore.summary.noteTypes}{' '}
                      {pendingRestore.summary.noteTypes === 1
                        ? 'note type'
                        : 'note types'}{' '}
                      · {pendingRestore.summary.notes}{' '}
                      {pendingRestore.summary.notes === 1 ? 'note' : 'notes'} ·{' '}
                      {pendingRestore.summary.cards}{' '}
                      {pendingRestore.summary.cards === 1 ? 'card' : 'cards'} ·{' '}
                      {pendingRestore.summary.revlog}{' '}
                      {pendingRestore.summary.revlog === 1 ? 'review' : 'reviews'}
                    </span>
                  </p>
                )}
              </div>

              <form onSubmit={handleConfirmRestore} className="space-y-3">
                <div>
                  <label
                    htmlFor="restore-confirm-input"
                    className="mb-1.5 block text-xs font-medium text-text-muted"
                  >
                    Type{' '}
                    <span className="font-mono font-semibold text-text">
                      RESTORE
                    </span>{' '}
                    to confirm
                  </label>
                  <input
                    ref={confirmInputRef}
                    id="restore-confirm-input"
                    type="text"
                    autoComplete="off"
                    spellCheck={false}
                    disabled={restoring}
                    value={confirmText}
                    onChange={(e) => setConfirmText(e.target.value)}
                    placeholder="RESTORE"
                    className="min-h-[44px] w-full rounded-md border border-border bg-surface px-3 font-mono text-sm text-text placeholder:text-text-muted/50 focus:border-stamp focus:outline-none disabled:opacity-60 sm:min-h-[38px]"
                  />
                </div>

                <div className="flex flex-wrap items-center justify-end gap-2">
                  <button
                    type="button"
                    disabled={restoring}
                    onClick={() => {
                      setPendingRestore(null)
                      setConfirmText('')
                    }}
                    className="min-h-[44px] rounded-md border border-border bg-surface px-3.5 text-xs font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text disabled:opacity-45 sm:min-h-[36px]"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={confirmText !== 'RESTORE' || restoring}
                    className="min-h-[44px] rounded-md bg-stamp px-4 text-xs font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40 sm:min-h-[36px]"
                  >
                    {restoring ? 'Restoring…' : 'Restore Collection'}
                  </button>
                </div>
              </form>
            </div>
          )}

          {displayedError && (
            <div
              role="alert"
              className="rounded-md border border-stamp/40 bg-stamp/5 px-3.5 py-2.5 text-sm text-stamp"
            >
              {displayedError}
            </div>
          )}

          {successMessage && (
            <div
              role="status"
              className="rounded-md border border-rating-good/40 bg-rating-good/5 px-3.5 py-2.5 text-sm font-medium text-rating-good"
            >
              {successMessage}
            </div>
          )}
        </div>

        {/* Modal footer */}
        <div className="flex shrink-0 items-center justify-end border-t border-border bg-surface-subtle/30 px-3.5 py-3 sm:px-5">
          <button
            type="button"
            disabled={isBusy}
            onClick={onClose}
            className="min-h-[44px] rounded-md border border-border bg-surface px-4 text-sm font-medium text-text-muted transition-colors hover:bg-surface-subtle hover:text-text disabled:opacity-50 sm:min-h-[38px]"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  )
}
