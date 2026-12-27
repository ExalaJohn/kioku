import { useState, type FormEvent } from 'react'
import { formatFriendlyError } from '../lib/errors'
import { supabase } from '../lib/supabase'
import { HankoMark } from './HankoMark'
import { ThemeToggle } from './ThemeToggle'

type AuthMode = 'login' | 'signup'

interface AuthScreenProps {
  isDark: boolean
  onToggleTheme: () => void
}

export function AuthScreen({ isDark, onToggleTheme }: AuthScreenProps) {
  const [mode, setMode] = useState<AuthMode>('login')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError(null)
    setNotice(null)

    const trimmedEmail = email.trim()
    if (!trimmedEmail || !password) {
      setError('Please enter both your email and password.')
      return
    }

    if (mode === 'signup' && password.length < 6) {
      setError('Password must be at least 6 characters.')
      return
    }

    setSubmitting(true)
    try {
      if (mode === 'login') {
        const { error: signInError } = await supabase.auth.signInWithPassword({
          email: trimmedEmail,
          password,
        })
        if (signInError) {
          setError(formatFriendlyError(signInError, 'Unable to log in right now.'))
        }
      } else {
        const { data, error: signUpError } = await supabase.auth.signUp({
          email: trimmedEmail,
          password,
        })
        if (signUpError) {
          setError(
            formatFriendlyError(signUpError, 'Unable to create your account right now.'),
          )
        } else if (!data.session) {
          setNotice(
            'Account created. Check your inbox to confirm your email, then log in.',
          )
          setMode('login')
          setPassword('')
        }
      }
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="relative flex min-h-dvh flex-col items-center justify-center bg-bg px-4 py-12 text-text">
      <div className="absolute top-4 right-4">
        <ThemeToggle isDark={isDark} onToggle={onToggleTheme} />
      </div>

      <div className="w-full max-w-sm">
        <div className="mb-8 flex flex-col items-center text-center">
          <HankoMark size="md" />
          <p className="mt-2.5 text-xs tracking-wide text-text-muted">
            記憶 · Spaced repetition notebook
          </p>
        </div>

        <div className="rounded-md border border-border bg-surface p-6">
          <div
            role="tablist"
            aria-label="Authentication mode"
            className="mb-6 grid grid-cols-2 border-b border-border"
          >
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'login'}
              onClick={() => {
                setMode('login')
                setError(null)
                setNotice(null)
              }}
              className={`min-h-[44px] border-b-2 text-sm font-medium transition-colors ${
                mode === 'login'
                  ? 'border-accent text-text'
                  : 'border-transparent text-text-muted hover:text-text'
              }`}
            >
              Log In
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'signup'}
              onClick={() => {
                setMode('signup')
                setError(null)
                setNotice(null)
              }}
              className={`min-h-[44px] border-b-2 text-sm font-medium transition-colors ${
                mode === 'signup'
                  ? 'border-accent text-text'
                  : 'border-transparent text-text-muted hover:text-text'
              }`}
            >
              Sign Up
            </button>
          </div>

          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label
                htmlFor="auth-email"
                className="mb-1.5 block text-xs font-medium text-text-muted"
              >
                Email
              </label>
              <input
                id="auth-email"
                type="email"
                required
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@example.com"
                className="min-h-[44px] w-full rounded-md border border-border bg-bg px-3 py-2 text-sm text-text placeholder:text-text-muted/60 focus:border-accent focus:outline-none"
              />
            </div>

            <div>
              <label
                htmlFor="auth-password"
                className="mb-1.5 block text-xs font-medium text-text-muted"
              >
                Password
              </label>
              <input
                id="auth-password"
                type="password"
                required
                minLength={6}
                autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="At least 6 characters"
                className="min-h-[44px] w-full rounded-md border border-border bg-bg px-3 py-2 text-sm text-text placeholder:text-text-muted/60 focus:border-accent focus:outline-none"
              />
            </div>

            {error && (
              <div
                role="alert"
                className="rounded-md border border-stamp/40 bg-stamp/5 px-3 py-2.5 text-sm text-stamp"
              >
                {error}
              </div>
            )}

            {notice && (
              <div
                role="status"
                className="rounded-md border border-rating-good/40 bg-rating-good/5 px-3 py-2.5 text-sm text-rating-good"
              >
                {notice}
              </div>
            )}

            <button
              type="submit"
              disabled={submitting}
              className="mt-1 min-h-[44px] w-full rounded-md bg-accent px-4 py-2.5 text-sm font-medium text-[#FCFBF8] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50 dark:text-[#141413]"
            >
              {submitting
                ? mode === 'login'
                  ? 'Logging in…'
                  : 'Creating account…'
                : mode === 'login'
                  ? 'Log In'
                  : 'Create Account'}
            </button>
          </form>
        </div>
      </div>
    </div>
  )
}
