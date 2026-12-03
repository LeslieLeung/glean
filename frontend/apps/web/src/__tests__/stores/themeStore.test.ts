import { describe, it, expect, vi, beforeEach } from 'vitest'
import { useThemeStore, initializeTheme } from '@/stores/themeStore'

describe('themeStore', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    vi.clearAllMocks()
    localStorage.clear()
    // Reset store to defaults
    useThemeStore.setState({
      theme: 'system',
      resolvedTheme: 'dark',
      lightPalette: 'classic',
      darkPalette: 'classic',
    })
    // Reset document state
    document.documentElement.removeAttribute('data-theme')
    document.documentElement.removeAttribute('data-palette')
    document.body.classList.remove('theme-transitioning')
  })

  it('should have correct initial state', () => {
    const state = useThemeStore.getState()
    expect(state.theme).toBe('system')
    // In jsdom, matchMedia returns false by default (set in setup), so system theme = light
    // But we reset to 'dark' in beforeEach
    expect(state.resolvedTheme).toBe('dark')
  })

  describe('setTheme', () => {
    it('should set theme to dark', () => {
      useThemeStore.getState().setTheme('dark')

      const state = useThemeStore.getState()
      expect(state.theme).toBe('dark')
      expect(state.resolvedTheme).toBe('dark')
    })

    it('should set theme to light and apply data-theme attribute', () => {
      useThemeStore.getState().setTheme('light')

      const state = useThemeStore.getState()
      expect(state.theme).toBe('light')
      expect(state.resolvedTheme).toBe('light')
      expect(document.documentElement.getAttribute('data-theme')).toBe('light')
    })

    it('should set theme to system', () => {
      useThemeStore.getState().setTheme('system')

      const state = useThemeStore.getState()
      expect(state.theme).toBe('system')
      // In jsdom with our mock, matchMedia returns false for prefers-color-scheme: dark
      expect(state.resolvedTheme).toBe('light')
    })

    it('should remove data-theme for dark theme', () => {
      useThemeStore.getState().setTheme('light')
      expect(document.documentElement.getAttribute('data-theme')).toBe('light')

      useThemeStore.getState().setTheme('dark')
      expect(document.documentElement.getAttribute('data-theme')).toBeNull()
    })

    it('applies Morning Haze as a light palette and restores the original light mode', () => {
      useThemeStore.getState().setTheme('light')
      useThemeStore.getState().setLightPalette('morning-haze')
      expect(document.documentElement.dataset.theme).toBe('light')
      expect(document.documentElement.dataset.palette).toBe('morning-haze')

      useThemeStore.getState().setLightPalette('classic')
      expect(document.documentElement.dataset.theme).toBe('light')
      expect(document.documentElement.dataset.palette).toBeUndefined()
    })

    it('applies Midnight as a dark palette and restores the original dark mode', () => {
      useThemeStore.getState().setTheme('dark')
      useThemeStore.getState().setDarkPalette('midnight')
      expect(document.documentElement.dataset.theme).toBeUndefined()
      expect(document.documentElement.dataset.palette).toBe('midnight')

      useThemeStore.getState().setDarkPalette('classic')
      expect(document.documentElement.dataset.palette).toBeUndefined()
    })

    it('should add theme-transitioning class during animation', () => {
      useThemeStore.getState().setTheme('light')
      expect(document.body.classList.contains('theme-transitioning')).toBe(true)
    })
  })

  describe('toggleTheme', () => {
    it('should cycle dark -> light -> system -> dark', () => {
      useThemeStore.setState({ theme: 'dark', resolvedTheme: 'dark' })

      useThemeStore.getState().toggleTheme()
      expect(useThemeStore.getState().theme).toBe('light')

      useThemeStore.getState().toggleTheme()
      expect(useThemeStore.getState().theme).toBe('system')

      useThemeStore.getState().toggleTheme()
      expect(useThemeStore.getState().theme).toBe('dark')
    })
  })

  describe('persist middleware', () => {
    it('should persist theme to localStorage', () => {
      useThemeStore.getState().setTheme('light')

      const stored = localStorage.getItem('glean-theme')
      expect(stored).toBeTruthy()
      const parsed = JSON.parse(stored!)
      expect(parsed.state.theme).toBe('light')
    })
  })

  describe('initializeTheme', () => {
    it('should read theme from localStorage', () => {
      localStorage.setItem('glean-theme', JSON.stringify({ state: { theme: 'light' } }))

      initializeTheme()

      expect(document.documentElement.getAttribute('data-theme')).toBe('light')
    })

    it('restores a previously selected sky palette', () => {
      localStorage.setItem('glean-theme', JSON.stringify({ state: { theme: 'midnight' } }))
      initializeTheme()
      expect(document.documentElement.dataset.palette).toBe('midnight')
      expect(useThemeStore.getState()).toMatchObject({
        theme: 'dark',
        lightPalette: 'classic',
        darkPalette: 'midnight',
      })
    })

    it('uses each saved palette in Auto and observes system changes only in Auto', () => {
      const media = Object.assign(new EventTarget(), { matches: false })
      vi.spyOn(window, 'matchMedia').mockReturnValue(media as unknown as MediaQueryList)
      localStorage.setItem(
        'glean-theme',
        JSON.stringify({
          version: 1,
          state: { theme: 'system', lightPalette: 'morning-haze', darkPalette: 'midnight' },
        })
      )
      initializeTheme()
      expect(document.documentElement.dataset.palette).toBe('morning-haze')

      media.matches = true
      media.dispatchEvent(new Event('change'))
      expect(document.documentElement.dataset.palette).toBe('midnight')

      useThemeStore.getState().setTheme('light')
      expect(document.documentElement.dataset.palette).toBe('morning-haze')
      media.dispatchEvent(new Event('change'))
      expect(document.documentElement.dataset.palette).toBe('morning-haze')
      expect(useThemeStore.getState().darkPalette).toBe('midnight')
    })

    it('should default to system when no stored theme', () => {
      initializeTheme()

      // System theme with our mock matchMedia (returns false for dark) = light
      expect(document.documentElement.getAttribute('data-theme')).toBe('light')
    })

    it('should handle corrupt localStorage gracefully', () => {
      localStorage.setItem('glean-theme', 'invalid-json')

      // Should not throw
      expect(() => initializeTheme()).not.toThrow()
    })

    it('should handle missing theme in parsed JSON', () => {
      localStorage.setItem('glean-theme', JSON.stringify({ state: {} }))

      // Should not throw, falls back to system
      expect(() => initializeTheme()).not.toThrow()
    })
  })
})
