import { useCallback, useEffect, useState } from 'react'

const THEME_STORAGE_KEY = 'kioku-theme'

function readDomDarkState(): boolean {
  if (typeof document === 'undefined') return false
  return document.documentElement.classList.contains('dark')
}

export function useTheme() {
  const [isDark, setIsDark] = useState<boolean>(readDomDarkState)

  useEffect(() => {
    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)')

    function handleSystemChange(event: MediaQueryListEvent) {
      try {
        const stored = localStorage.getItem(THEME_STORAGE_KEY)
        if (stored === 'light' || stored === 'dark') {
          return
        }
      } catch {
        // Ignore storage read errors and follow system preference.
      }
      document.documentElement.classList.toggle('dark', event.matches)
      setIsDark(event.matches)
    }

    mediaQuery.addEventListener('change', handleSystemChange)
    return () => {
      mediaQuery.removeEventListener('change', handleSystemChange)
    }
  }, [])

  const toggleTheme = useCallback(() => {
    setIsDark((prev) => {
      const next = !prev
      document.documentElement.classList.toggle('dark', next)
      try {
        localStorage.setItem(THEME_STORAGE_KEY, next ? 'dark' : 'light')
      } catch {
        // Ignore storage write errors (e.g., private browsing restrictions).
      }
      return next
    })
  }, [])

  return { isDark, toggleTheme }
}
