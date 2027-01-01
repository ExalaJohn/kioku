import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import { formatFriendlyError } from '../lib/errors'
import {
  clearUndoHistory,
  getUndoHistorySnapshot,
  performGlobalRedo,
  performGlobalUndo,
  setUndoHistoryCallbacks,
  subscribeUndoHistory,
  type UndoEntry,
  type UndoHistoryEvent,
} from '../lib/undoEngine'

export type { UndoEntry, UndoHistoryEvent }

/**
 * Local UI-only Undo/Redo bridge (used by StudyScreen for symmetric flip
 * Undo/Redo without writing flips to Supabase or the row-diff DB stack).
 */
export interface LocalUndoRedoBridge {
  canUndo: boolean
  undoLabel: string | null
  canRedo: boolean
  redoLabel: string | null
  /** Optional guard returning true when keyboard Undo/Redo should be suppressed. */
  isBlocked?: () => boolean
  /** Runs when Undo is triggered while `canUndo` is true (e.g., unflip answer -> question). */
  onLocalUndo: () => void | Promise<void>
  /** Runs when Redo is triggered while `canRedo` is true (e.g., reflip question -> answer). */
  onLocalRedo: () => void | Promise<void>
  /** Runs right before falling through to a DB Undo (e.g., clears `redoFlipCardId`). */
  onBeforeGlobalUndo?: () => void
}

interface LocalBridgeMeta {
  canUndo: boolean
  undoLabel: string | null
  canRedo: boolean
  redoLabel: string | null
}

const EMPTY_LOCAL_BRIDGE_META: LocalBridgeMeta = {
  canUndo: false,
  undoLabel: null,
  canRedo: false,
  redoLabel: null,
}

export interface UndoRedoActions {
  performUndo: () => Promise<UndoEntry | null>
  performRedo: () => Promise<UndoEntry | null>
}

interface UndoContextValue {
  performUndo: () => Promise<UndoEntry | null>
  performRedo: () => Promise<UndoEntry | null>
  clearUndo: () => void
  /** Effective Undo availability (includes StudyScreen local flip state + DB Undo stack). */
  canUndo: boolean
  topUndoLabel: string | null
  /** Effective Redo availability (includes StudyScreen local flip state + DB Redo stack). */
  canRedo: boolean
  topRedoLabel: string | null
  /** Raw DB-only Undo/Redo availability (useful on Study completion screens). */
  canDbUndo: boolean
  canDbRedo: boolean
  isUndoing: boolean
  isRedoing: boolean
  isBusy: boolean
  undoVersion: number
  lastHistoryEvent: UndoHistoryEvent | null
  registerLocalHistoryBridge: (bridge: LocalUndoRedoBridge | null) => void
}

const UndoContext = createContext<UndoContextValue | null>(null)

function isEditableOrCodeEditorTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  if (
    target.closest(
      'input, textarea, select, [contenteditable="true"], [contenteditable=""], .cm-editor, .cm-content, .kioku-code-editor',
    )
  ) {
    return true
  }
  return target instanceof HTMLElement && target.isContentEditable
}

interface UndoProviderProps {
  children: ReactNode
  onUndoSuccess?: (entry: UndoEntry, actions: UndoRedoActions) => void
  onRedoSuccess?: (entry: UndoEntry, actions: UndoRedoActions) => void
  onUndoError?: (message: string) => void
  onRedoError?: (message: string) => void
}

export function UndoProvider({
  children,
  onUndoSuccess,
  onRedoSuccess,
  onUndoError,
  onRedoError,
}: UndoProviderProps) {
  const snapshot = useSyncExternalStore(
    subscribeUndoHistory,
    getUndoHistorySnapshot,
    getUndoHistorySnapshot,
  )

  const localBridgeRef = useRef<LocalUndoRedoBridge | null>(null)
  const [localMeta, setLocalMeta] = useState<LocalBridgeMeta>(
    EMPTY_LOCAL_BRIDGE_META,
  )

  const onUndoSuccessRef = useRef(onUndoSuccess)
  const onRedoSuccessRef = useRef(onRedoSuccess)
  const onUndoErrorRef = useRef(onUndoError)
  const onRedoErrorRef = useRef(onRedoError)

  useEffect(() => {
    onUndoSuccessRef.current = onUndoSuccess
  }, [onUndoSuccess])

  useEffect(() => {
    onRedoSuccessRef.current = onRedoSuccess
  }, [onRedoSuccess])

  useEffect(() => {
    onUndoErrorRef.current = onUndoError
  }, [onUndoError])

  useEffect(() => {
    onRedoErrorRef.current = onRedoError
  }, [onRedoError])

  const registerLocalHistoryBridge = useCallback(
    (bridge: LocalUndoRedoBridge | null) => {
      localBridgeRef.current = bridge
      const next: LocalBridgeMeta = bridge
        ? {
            canUndo: bridge.canUndo,
            undoLabel: bridge.undoLabel,
            canRedo: bridge.canRedo,
            redoLabel: bridge.redoLabel,
          }
        : EMPTY_LOCAL_BRIDGE_META

      setLocalMeta((prev) =>
        prev.canUndo === next.canUndo &&
        prev.undoLabel === next.undoLabel &&
        prev.canRedo === next.canRedo &&
        prev.redoLabel === next.redoLabel
          ? prev
          : next,
      )
    },
    [],
  )

  const performUndo = useCallback(async (): Promise<UndoEntry | null> => {
    const bridge = localBridgeRef.current
    if (bridge?.canUndo) {
      await bridge.onLocalUndo()
      return null
    }
    bridge?.onBeforeGlobalUndo?.()
    return performGlobalUndo()
  }, [])

  const performRedo = useCallback(async (): Promise<UndoEntry | null> => {
    const bridge = localBridgeRef.current
    if (bridge?.canRedo) {
      await bridge.onLocalRedo()
      return null
    }
    return performGlobalRedo()
  }, [])

  const clearUndo = useCallback(() => clearUndoHistory(), [])

  useEffect(() => {
    const actions: UndoRedoActions = { performUndo, performRedo }
    setUndoHistoryCallbacks({
      onUndoSuccess: (entry) => {
        onUndoSuccessRef.current?.(entry, actions)
      },
      onRedoSuccess: (entry) => {
        onRedoSuccessRef.current?.(entry, actions)
      },
      onUndoError: (entry, err) => {
        onUndoErrorRef.current?.(
          formatFriendlyError(err, `Unable to undo ${entry.label.toLowerCase()}.`),
        )
      },
      onRedoError: (entry, err) => {
        onRedoErrorRef.current?.(
          formatFriendlyError(err, `Unable to redo ${entry.label.toLowerCase()}.`),
        )
      },
    })
    return () => {
      setUndoHistoryCallbacks({})
    }
  }, [performUndo, performRedo])

  // Global keyboard shortcuts:
  // - Undo: Ctrl+Z / Cmd+Z
  // - Redo: Ctrl+Y or Ctrl+Shift+Z / Cmd+Shift+Z
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.repeat || event.altKey) return
      if (!(event.ctrlKey || event.metaKey)) return

      const key = event.key.toLowerCase()
      const isUndoShortcut = key === 'z' && !event.shiftKey
      const isRedoShortcut =
        (key === 'y' && !event.shiftKey && event.ctrlKey) ||
        (key === 'z' && event.shiftKey)

      if (!isUndoShortcut && !isRedoShortcut) return

      if (
        isEditableOrCodeEditorTarget(event.target) ||
        isEditableOrCodeEditorTarget(document.activeElement)
      ) {
        return
      }

      // Do not undo/redo behind open modals/dialogs
      if (document.querySelector('[role="dialog"]')) {
        return
      }

      const bridge = localBridgeRef.current
      if (bridge?.isBlocked?.()) {
        return
      }

      const current = getUndoHistorySnapshot()
      if (current.isBusy) return

      if (isRedoShortcut) {
        if (!bridge?.canRedo && !current.canRedo) return
        event.preventDefault()
        void performRedo()
        return
      }

      if (!bridge?.canUndo && !current.canUndo) return
      event.preventDefault()
      void performUndo()
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [performUndo, performRedo])

  const canUndo = localMeta.canUndo || snapshot.canUndo
  const topUndoLabel = localMeta.canUndo
    ? (localMeta.undoLabel ?? 'show answer')
    : snapshot.topUndoLabel
  const canRedo = localMeta.canRedo || snapshot.canRedo
  const topRedoLabel = localMeta.canRedo
    ? (localMeta.redoLabel ?? 'show answer')
    : snapshot.topRedoLabel

  const value = useMemo<UndoContextValue>(
    () => ({
      performUndo,
      performRedo,
      clearUndo,
      canUndo,
      topUndoLabel,
      canRedo,
      topRedoLabel,
      canDbUndo: snapshot.canUndo,
      canDbRedo: snapshot.canRedo,
      isUndoing: snapshot.isUndoing,
      isRedoing: snapshot.isRedoing,
      isBusy: snapshot.isBusy,
      undoVersion: snapshot.undoVersion,
      lastHistoryEvent: snapshot.lastHistoryEvent,
      registerLocalHistoryBridge,
    }),
    [
      performUndo,
      performRedo,
      clearUndo,
      canUndo,
      topUndoLabel,
      canRedo,
      topRedoLabel,
      snapshot.canUndo,
      snapshot.canRedo,
      snapshot.isUndoing,
      snapshot.isRedoing,
      snapshot.isBusy,
      snapshot.undoVersion,
      snapshot.lastHistoryEvent,
      registerLocalHistoryBridge,
    ],
  )

  return <UndoContext.Provider value={value}>{children}</UndoContext.Provider>
}

export function useUndo(): UndoContextValue {
  const ctx = useContext(UndoContext)
  if (!ctx) {
    throw new Error('useUndo must be used within an UndoProvider')
  }
  return ctx
}
