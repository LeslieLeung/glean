import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App.tsx'
import './styles/globals.css'
import { initializeLanguage } from '@glean/i18n'
import { useLanguageStore } from './stores/languageStore'

const systemTheme = window.matchMedia('(prefers-color-scheme: dark)')
const applySystemTheme = () => {
  document.documentElement.dataset.theme = systemTheme.matches ? 'dark' : 'light'
}

applySystemTheme()
systemTheme.addEventListener('change', applySystemTheme)

// Initialize i18n
initializeLanguage()

// Initialize language store
useLanguageStore.getState().initializeLanguage()

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
)
