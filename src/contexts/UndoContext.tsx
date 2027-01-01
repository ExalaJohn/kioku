import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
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
 * Optional local Undo interceptor (used by StudyScreen so Unflip runs before
 * popping the global Undo stack on Ctrl+Z / Cmd+Z). Return `true` if handled
 * locally, or `false` to fall through to the global stack.
 */
export type LocalUndoHandler = () => boolean | Promise<boolean>

export interface UndoRedoActions {
  performUndo: () => Promise<UndoEntry | null>
  performRedo: () => Promise<UndoEntry | null>
}

interface UndoContextValue {
  performUndo: () => Promise<UndoEntry | null>
  performRedo: () => Promise<UndoEntry | null>
  clearUndo: () => void
  canUndo: boolean
  topUndoLabel: string | null
  canRedo: boolean
  topRedoLabel: string | null
  isUndoing: boolean
  isRedoing: boolean
  isBusy: boolean
  undoVersion: number
  lastHistoryEvent: UndoHistoryEvent | null
  registerLocalUndoHandler: (handler: LocalUndoHandler | null) => void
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

  const localUndoHandlerRef = useRef<LocalUndoHandler | null>(null)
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

  const performUndo = useCallback(() => performGlobalUndo(), [])
  const performRedo = useCallback(() => performGlobalRedo(), [])
  const clearUndo = useCallback(() => clearUndoHistory(), [])

  const registerLocalUndoHandler = useCallback(
    (handler: LocalUndoHandler | null) => {
      localUndoHandlerRef.current = handler
    },
    [],
  )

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

      const current = getUndoHistorySnapshot()

      if (isRedoShortcut) {
        if (!current.canRedo || current.isBusy) return
        event.preventDefault()
        void performRedo()
        return
      }

      const localHandler = localUndoHandlerRef.current
      if (localHandler) {
        event.preventDefault()
        void Promise.resolve(localHandler()).then((handledLocally) => {
          const latest = getUndoHistorySnapshot()
          if (!handledLocally && latest.canUndo && !latest.isBusy) {
            void performUndo()
          }
        })
        return
      }

      if (!current.canUndo || current.isBusy) return
      event.preventDefault()
      void performUndo()
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [performUndo, performRedo])

  const value = useMemo<UndoContextValue>(
    () => ({
      performUndo,
      performRedo,
      clearUndo,
      canUndo: snapshot.canUndo,
      topUndoLabel: snapshot.topUndoLabel,
      canRedo: snapshot.canRedo,
      topRedoLabel: snapshot.topRedoLabel,
      isUndoing: snapshot.isUndoing,
      isRedoing: snapshot.isRedoing,
      isBusy: snapshot.isBusy,
      undoVersion: snapshot.undoVersion,
      lastHistoryEvent: snapshot.lastHistoryEvent,
      registerLocalUndoHandler,
    }),
    [
      performUndo,
      performRedo,
      clearUndo,
      snapshot.canUndo,
      snapshot.topUndoLabel,
      snapshot.canRedo,
      snapshot.topRedoLabel,
      snapshot.isUndoing,
      snapshot.isRedoing,
      snapshot.isBusy,
      snapshot.undoVersion,
      snapshot.lastHistoryEvent,
      registerLocalUndoHandler,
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
