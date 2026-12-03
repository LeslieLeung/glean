import { create } from 'zustand'
import { persist } from 'zustand/middleware'

export type ColorMode = 'dark' | 'light'
export type Theme = ColorMode | 'system'
export type LightPalette = 'classic' | 'morning-haze'
export type DarkPalette = 'classic' | 'midnight'
export type ResolvedTheme = ColorMode | Exclude<LightPalette | DarkPalette, 'classic'>

interface Appearance {
  theme: Theme
  lightPalette: LightPalette
  darkPalette: DarkPalette
}

interface ThemeState extends Appearance {
  resolvedTheme: ResolvedTheme
  setTheme: (theme: Theme) => void
  setLightPalette: (lightPalette: LightPalette) => void
  setDarkPalette: (darkPalette: DarkPalette) => void
  toggleTheme: () => void
}

const storageKey = 'glean-theme'
const systemQuery = '(prefers-color-scheme: dark)'
const defaults: Appearance = { theme: 'system', lightPalette: 'classic', darkPalette: 'classic' }

function readAppearance(stored: unknown): Appearance {
  if (!stored || typeof stored !== 'object') return defaults

  const value = stored as Record<string, unknown>
  const { theme } = value
  return {
    theme:
      theme === 'light' || theme === 'morning-haze'
        ? 'light'
        : theme === 'dark' || theme === 'midnight'
          ? 'dark'
          : 'system',
    lightPalette:
      theme === 'morning-haze' || value.lightPalette === 'morning-haze'
        ? 'morning-haze'
        : 'classic',
    darkPalette: theme === 'midnight' || value.darkPalette === 'midnight' ? 'midnight' : 'classic',
  }
}

function resolveTheme({ theme, lightPalette, darkPalette }: Appearance): ResolvedTheme {
  const mode =
    theme === 'system'
      ? typeof window === 'undefined' || window.matchMedia(systemQuery).matches
        ? 'dark'
        : 'light'
      : theme

  return mode === 'light'
    ? lightPalette === 'classic'
      ? 'light'
      : lightPalette
    : darkPalette === 'classic'
      ? 'dark'
      : darkPalette
}

let transitionTimeout: ReturnType<typeof setTimeout> | undefined

function applyTheme(theme: ResolvedTheme, animate: boolean) {
  const root = document.documentElement
  const body = document.body

  if (animate && body) {
    clearTimeout(transitionTimeout)
    body.classList.add('theme-transitioning')
    transitionTimeout = setTimeout(() => body.classList.remove('theme-transitioning'), 450)
  }

  if (theme === 'morning-haze' || theme === 'midnight') {
    root.dataset.palette = theme
  } else {
    delete root.dataset.palette
  }

  if (theme === 'light' || theme === 'morning-haze') {
    root.dataset.theme = 'light'
  } else {
    delete root.dataset.theme
  }
}

let mediaQuery: MediaQueryList | undefined

function handleSystemChange() {
  const state = useThemeStore.getState()
  if (state.theme !== 'system') return

  const resolvedTheme = resolveTheme(state)
  useThemeStore.setState({ resolvedTheme })
  applyTheme(resolvedTheme, true)
}

export const useThemeStore = create<ThemeState>()(
  persist(
    (set, get) => {
      function updateAppearance(update: Partial<Appearance>) {
        const current = get()
        const resolvedTheme = resolveTheme({ ...current, ...update })
        set({ ...update, resolvedTheme })
        if (resolvedTheme !== current.resolvedTheme) applyTheme(resolvedTheme, true)
      }

      return {
        ...defaults,
        resolvedTheme: resolveTheme(defaults),
        setTheme: (theme) => updateAppearance({ theme }),
        setLightPalette: (lightPalette) => updateAppearance({ lightPalette }),
        setDarkPalette: (darkPalette) => updateAppearance({ darkPalette }),
        toggleTheme: () => {
          const themes: Theme[] = ['dark', 'light', 'system']
          get().setTheme(themes[(themes.indexOf(get().theme) + 1) % themes.length])
        },
      }
    },
    {
      name: storageKey,
      version: 1,
      skipHydration: true,
      partialize: ({ theme, lightPalette, darkPalette }) => ({ theme, lightPalette, darkPalette }),
      migrate: readAppearance,
      merge: (stored, current) => {
        const appearance = readAppearance(stored)
        return { ...current, ...appearance, resolvedTheme: resolveTheme(appearance) }
      },
    }
  )
)

export function initializeTheme() {
  // Load preferences before the first render, without animating the initial theme.
  void useThemeStore.persist.rehydrate()
  applyTheme(useThemeStore.getState().resolvedTheme, false)
  mediaQuery?.removeEventListener('change', handleSystemChange)
  mediaQuery = window.matchMedia(systemQuery)
  mediaQuery.addEventListener('change', handleSystemChange)
}
