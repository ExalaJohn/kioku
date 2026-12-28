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

const MAX_UNDO_ENTRIES = 25

export interface UndoEntry {
  id: string
  label: string
  timestamp: number
  deckId?: string
  cardId?: string
  undo: () => Promise<void>
}

export type PushUndoInput = Omit<UndoEntry, 'id' | 'timestamp'>

/**
 * Optional local Undo interceptor (used by StudyScreen so Unflip runs before
 * popping the global Undo stack on Ctrl+Z / Cmd+Z). Return `true` if handled
 * locally, or `false` to fall through to the global stack.
 */
export type LocalUndoHandler = () => boolean | Promise<boolean>

interface UndoContextValue {
  pushUndo: (entry: PushUndoInput) => void
  performUndo: () => Promise<UndoEntry | null>
  clearUndo: () => void
  canUndo: boolean
  topUndoLabel: string | null
  isUndoing: boolean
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

function generateUndoId(): string {
  if (
    typeof crypto !== 'undefined' &&
    typeof crypto.randomUUID === 'function'
  ) {
    return crypto.randomUUID()
  }
  return `undo-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
}

interface UndoProviderProps {
  children: ReactNode
  onUndoSuccess?: (entry: UndoEntry) => void
  onUndoError?: (message: string) => void
}

export function UndoProvider({
  children,
  onUndoSuccess,
  onUndoError,
}: UndoProviderProps) {
  const [stack, setStack] = useState<UndoEntry[]>([])
  const [isUndoing, setIsUndoing] = useState(false)
  const [undoVersion, setUndoVersion] = useState(0)

  const stackRef = useRef<UndoEntry[]>([])
  const isUndoingRef = useRef(false)
  const localUndoHandlerRef = useRef<LocalUndoHandler | null>(null)
  const onUndoSuccessRef = useRef(onUndoSuccess)
  const onUndoErrorRef = useRef(onUndoError)

  useEffect(() => {
    onUndoSuccessRef.current = onUndoSuccess
  }, [onUndoSuccess])

  useEffect(() => {
    onUndoErrorRef.current = onUndoError
  }, [onUndoError])

  const pushUndo = useCallback((input: PushUndoInput) => {
    const entry: UndoEntry = {
      ...input,
      id: generateUndoId(),
      timestamp: Date.now(),
    }
    const next = [...stackRef.current, entry].slice(-MAX_UNDO_ENTRIES)
    stackRef.current = next
    setStack(next)
  }, [])

  const clearUndo = useCallback(() => {
    stackRef.current = []
    setStack([])
  }, [])

  const registerLocalUndoHandler = useCallback(
    (handler: LocalUndoHandler | null) => {
      localUndoHandlerRef.current = handler
    },
    [],
  )

  const performUndo = useCallback(async (): Promise<UndoEntry | null> => {
    if (isUndoingRef.current) return null
    const current = stackRef.current
    if (current.length === 0) return null

    const top = current[current.length - 1]
    const remaining = current.slice(0, -1)
    stackRef.current = remaining
    setStack(remaining)

    isUndoingRef.current = true
    setIsUndoing(true)

    try {
      await top.undo()
      setUndoVersion((v) => v + 1)
      onUndoSuccessRef.current?.(top)
      return top
    } catch (err: unknown) {
      // Restore the entry back onto the stack if the DB restore failed
      const restored = [...stackRef.current, top].slice(-MAX_UNDO_ENTRIES)
      stackRef.current = restored
      setStack(restored)
      onUndoErrorRef.current?.(
        formatFriendlyError(err, `Unable to undo ${top.label.toLowerCase()}.`),
      )
      return null
    } finally {
      isUndoingRef.current = false
      setIsUndoing(false)
    }
  }, [])

  // Global Ctrl+Z / Cmd+Z keyboard shortcut
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.repeat || event.altKey || event.shiftKey) return
      if (!(event.ctrlKey || event.metaKey)) return
      if (event.key.toLowerCase() !== 'z') return

      if (
        isEditableOrCodeEditorTarget(event.target) ||
        isEditableOrCodeEditorTarget(document.activeElement)
      ) {
        return
      }

      // Do not undo behind open modals/dialogs
      if (document.querySelector('[role="dialog"]')) {
        return
      }

      const localHandler = localUndoHandlerRef.current
      if (localHandler) {
        event.preventDefault()
        void Promise.resolve(localHandler()).then((handledLocally) => {
          if (!handledLocally && stackRef.current.length > 0) {
            void performUndo()
          }
        })
        return
      }

      if (stackRef.current.length === 0) return
      event.preventDefault()
      void performUndo()
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [performUndo])

  const canUndo = stack.length > 0
  const topUndoLabel = stack.length > 0 ? stack[stack.length - 1].label : null

  const value = useMemo<UndoContextValue>(
    () => ({
      pushUndo,
      performUndo,
      clearUndo,
      canUndo,
      topUndoLabel,
      isUndoing,
      undoVersion,
      registerLocalUndoHandler,
    }),
    [
      pushUndo,
      performUndo,
      clearUndo,
      canUndo,
      topUndoLabel,
      isUndoing,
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
