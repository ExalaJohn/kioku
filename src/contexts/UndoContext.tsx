import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { formatFriendlyError } from '../lib/errors'

const MAX_HISTORY_ENTRIES = 25

export interface UndoEntry {
  id: string
  label: string
  timestamp: number
  deckId?: string
  cardId?: string
  meta?: {
    deckId?: string
    cardId?: string
  }
  undo: () => Promise<void>
  redo: () => Promise<void>
}

export type PushUndoInput = Omit<UndoEntry, 'id' | 'timestamp'>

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
  pushUndo: (entry: PushUndoInput) => void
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

function generateHistoryId(): string {
  if (
    typeof crypto !== 'undefined' &&
    typeof crypto.randomUUID === 'function'
  ) {
    return crypto.randomUUID()
  }
  return `hist-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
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
  const [undoStack, setUndoStack] = useState<UndoEntry[]>([])
  const [redoStack, setRedoStack] = useState<UndoEntry[]>([])
  const [isUndoing, setIsUndoing] = useState(false)
  const [isRedoing, setIsRedoing] = useState(false)
  const [undoVersion, setUndoVersion] = useState(0)

  const undoStackRef = useRef<UndoEntry[]>([])
  const redoStackRef = useRef<UndoEntry[]>([])
  const isBusyRef = useRef(false)
  const localUndoHandlerRef = useRef<LocalUndoHandler | null>(null)
  const onUndoSuccessRef = useRef(onUndoSuccess)
  const onRedoSuccessRef = useRef(onRedoSuccess)
  const onUndoErrorRef = useRef(onUndoError)
  const onRedoErrorRef = useRef(onRedoError)
  const actionsRef = useRef<UndoRedoActions>({
    performUndo: async () => null,
    performRedo: async () => null,
  })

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

  const pushUndo = useCallback((input: PushUndoInput) => {
    const entry: UndoEntry = {
      ...input,
      id: generateHistoryId(),
      timestamp: Date.now(),
    }
    const nextUndo = [...undoStackRef.current, entry].slice(-MAX_HISTORY_ENTRIES)
    undoStackRef.current = nextUndo
    setUndoStack(nextUndo)

    // Standard undo/redo behavior: any new action clears the redo stack
    if (redoStackRef.current.length > 0) {
      redoStackRef.current = []
      setRedoStack([])
    }
  }, [])

  const clearUndo = useCallback(() => {
    undoStackRef.current = []
    redoStackRef.current = []
    setUndoStack([])
    setRedoStack([])
  }, [])

  const registerLocalUndoHandler = useCallback(
    (handler: LocalUndoHandler | null) => {
      localUndoHandlerRef.current = handler
    },
    [],
  )

  const performUndo = useCallback(async (): Promise<UndoEntry | null> => {
    if (isBusyRef.current) return null
    const current = undoStackRef.current
    if (current.length === 0) return null

    const top = current[current.length - 1]
    const remaining = current.slice(0, -1)
    undoStackRef.current = remaining
    setUndoStack(remaining)

    isBusyRef.current = true
    setIsUndoing(true)

    try {
      await top.undo()
      const nextRedo = [...redoStackRef.current, top].slice(-MAX_HISTORY_ENTRIES)
      redoStackRef.current = nextRedo
      setRedoStack(nextRedo)
      setUndoVersion((v) => v + 1)
      onUndoSuccessRef.current?.(top, actionsRef.current)
      return top
    } catch (err: unknown) {
      // Restore entry onto undoStack if DB restore failed
      const restored = [...undoStackRef.current, top].slice(-MAX_HISTORY_ENTRIES)
      undoStackRef.current = restored
      setUndoStack(restored)
      onUndoErrorRef.current?.(
        formatFriendlyError(err, `Unable to undo ${top.label.toLowerCase()}.`),
      )
      return null
    } finally {
      isBusyRef.current = false
      setIsUndoing(false)
    }
  }, [])

  const performRedo = useCallback(async (): Promise<UndoEntry | null> => {
    if (isBusyRef.current) return null
    const current = redoStackRef.current
    if (current.length === 0) return null

    const top = current[current.length - 1]
    const remaining = current.slice(0, -1)
    redoStackRef.current = remaining
    setRedoStack(remaining)

    isBusyRef.current = true
    setIsRedoing(true)

    try {
      await top.redo()
      const nextUndo = [...undoStackRef.current, top].slice(-MAX_HISTORY_ENTRIES)
      undoStackRef.current = nextUndo
      setUndoStack(nextUndo)
      setUndoVersion((v) => v + 1)
      onRedoSuccessRef.current?.(top, actionsRef.current)
      return top
    } catch (err: unknown) {
      // Restore entry onto redoStack if DB redo failed
      const restored = [...redoStackRef.current, top].slice(-MAX_HISTORY_ENTRIES)
      redoStackRef.current = restored
      setRedoStack(restored)
      onRedoErrorRef.current?.(
        formatFriendlyError(err, `Unable to redo ${top.label.toLowerCase()}.`),
      )
      return null
    } finally {
      isBusyRef.current = false
      setIsRedoing(false)
    }
  }, [])

  useEffect(() => {
    actionsRef.current = { performUndo, performRedo }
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

      if (isRedoShortcut) {
        if (redoStackRef.current.length === 0 || isBusyRef.current) return
        event.preventDefault()
        void performRedo()
        return
      }

      const localHandler = localUndoHandlerRef.current
      if (localHandler) {
        event.preventDefault()
        void Promise.resolve(localHandler()).then((handledLocally) => {
          if (
            !handledLocally &&
            undoStackRef.current.length > 0 &&
            !isBusyRef.current
          ) {
            void performUndo()
          }
        })
        return
      }

      if (undoStackRef.current.length === 0 || isBusyRef.current) return
      event.preventDefault()
      void performUndo()
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [performUndo, performRedo])

  const canUndo = undoStack.length > 0
  const topUndoLabel =
    undoStack.length > 0 ? undoStack[undoStack.length - 1].label : null
  const canRedo = redoStack.length > 0
  const topRedoLabel =
    redoStack.length > 0 ? redoStack[redoStack.length - 1].label : null
  const isBusy = isUndoing || isRedoing

  const value = useMemo<UndoContextValue>(
    () => ({
      pushUndo,
      performUndo,
      performRedo,
      clearUndo,
      canUndo,
      topUndoLabel,
      canRedo,
      topRedoLabel,
      isUndoing,
      isRedoing,
      isBusy,
      undoVersion,
      registerLocalUndoHandler,
    }),
    [
      pushUndo,
      performUndo,
      performRedo,
      clearUndo,
      canUndo,
      topUndoLabel,
      canRedo,
      topRedoLabel,
      isUndoing,
      isRedoing,
      isBusy,
      undoVersion,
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
