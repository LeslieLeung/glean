import { Routes, Route, Navigate } from 'react-router-dom'
import { ProtectedRoute } from './components/ProtectedRoute'
import { Layout } from './components/Layout'
import { DesktopUpdatesHost } from './components/DesktopUpdatesHost'
import { ServerSetupPage } from './components/ServerSetupPage'
import { useAuthStore } from './stores/authStore'
import { useServerConfigStore } from './stores/serverConfigStore'
import { isDesktopApp } from '@glean/api-client'
import { useTranslation } from '@glean/i18n'

// Lazy load pages
import { lazy, Suspense, useEffect, useState } from 'react'

const LoginPage = lazy(() => import('./pages/LoginPage'))
const RegisterPage = lazy(() => import('./pages/RegisterPage'))
const ReaderPage = lazy(() => import('./pages/ReaderPage'))
const SettingsPage = lazy(() => import('./pages/SettingsPage'))
const SubscriptionsPage = lazy(() => import('./pages/SubscriptionsPage'))
// M2 pages
const BookmarksPage = lazy(() => import('./pages/BookmarksPage'))
// M3 pages
const PreferencePage = lazy(() => import('./pages/PreferencePage'))
// Auth callback
const AuthCallbackPage = lazy(() => import('./pages/AuthCallbackPage'))
// Public API documentation
const ApiDocsPage = lazy(() => import('./pages/ApiDocsPage'))

/**
 * Loading spinner component with branding
 */
function LoadingSpinner() {
  const { t } = useTranslation('common')

  return (
    <div className="bg-background flex min-h-screen items-center justify-center">
      <div className="flex flex-col items-center gap-4">
        <div className="relative">
          <div className="bg-primary/30 absolute inset-0 animate-ping rounded-xl" />
          <img
            src={`${import.meta.env.BASE_URL}glean-logo.png`}
            alt=""
            className="relative size-16"
          />
        </div>
        <div className="text-muted-foreground text-sm font-medium">{t('actions.loading')}</div>
      </div>
    </div>
  )
}

/**
 * Root application component.
 *
 * Defines the main routing structure for the web application.
 */
function App() {
  const { loadUser } = useAuthStore()
  const {
    isInitialized: isServerInitialized,
    isConfigured: isServerConfigured,
    initialize: initializeServerConfig,
  } = useServerConfigStore()
  const [isAuthInitialized, setIsAuthInitialized] = useState(false)

  useEffect(() => {
    void initializeServerConfig()
  }, [initializeServerConfig])

  useEffect(() => {
    if (!isServerInitialized) {
      return
    }
    if (!isServerConfigured) {
      setIsAuthInitialized(true)
      return
    }

    setIsAuthInitialized(false)
    loadUser().finally(() => {
      setIsAuthInitialized(true)
    })
  }, [isServerInitialized, isServerConfigured, loadUser])

  let content: React.ReactNode
  if (!isServerInitialized || !isAuthInitialized) {
    content = <LoadingSpinner />
  } else if (isDesktopApp() && !isServerConfigured) {
    // First-run desktop onboarding: ask for backend server before login
    content = <ServerSetupPage />
  } else {
    content = (
      <Suspense fallback={<LoadingSpinner />}>
        <Routes>
          {/* Public routes */}
          <Route path="/login" element={<LoginPage />} />
          <Route path="/register" element={<RegisterPage />} />
          <Route path="/auth/callback" element={<AuthCallbackPage />} />
          <Route path="/docs/api" element={<ApiDocsPage />} />

          {/* Protected routes */}
          <Route
            path="/"
            element={
              <ProtectedRoute>
                <Layout />
              </ProtectedRoute>
            }
          >
            <Route index element={<Navigate to="/reader?view=smart&tab=unread" replace />} />
            <Route path="reader" element={<ReaderPage />} />
            <Route path="subscriptions" element={<SubscriptionsPage />} />
            <Route path="bookmarks" element={<BookmarksPage />} />
            <Route path="preference" element={<PreferencePage />} />
            <Route path="settings" element={<SettingsPage />} />
          </Route>

          {/* 404 fallback */}
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Suspense>
    )
  }

  return (
    <>
      <DesktopUpdatesHost />
      {content}
    </>
  )
}

export default App
