import axios, {
  type AxiosResponse,
  type AxiosInstance,
  type AxiosRequestConfig,
  type InternalAxiosRequestConfig,
} from 'axios'
import { getDesktopBridge, isAllowedApiUrl, normalizeApiUrl } from './desktop'
import { createDesktopFetchAdapter } from './desktopFetchAdapter'
import { tokenStorage } from './tokenStorage'
import {
  coordinateTokenRefresh,
  extractBearerToken,
  hasUpdatedAccessToken,
  shouldClearTokensAfterRefreshFailure,
} from './refreshCoordinator'
import { logger } from '@glean/logger'

interface RetryableRequestConfig extends InternalAxiosRequestConfig {
  _serverGeneration?: number
  _retry?: boolean
  _skipAuthRefresh?: boolean
}

const USER_AUTH_REFRESH_LOCK = 'glean-user-auth'

/**
 * API client for communicating with the Glean backend.
 *
 * Provides typed HTTP methods with automatic token handling
 * and error interception.
 *
 * @example
 * ```ts
 * const client = new ApiClient({ baseURL: '/api' })
 * const feeds = await client.get<Feed[]>('/feeds')
 * ```
 */
export class ApiClient {
  private client: AxiosInstance
  private refresh: { generation: number; promise: Promise<string> } | null = null
  private serverGeneration = 0
  private switchingServer = false
  private readonly tokenWrites = new Set<Promise<void>>()
  private cachedApiUrl: string | null = null
  private defaultBasePath: string

  constructor(config: { baseURL?: string; timeout?: number } = {}) {
    this.defaultBasePath = config.baseURL || '/api'

    this.client = axios.create({
      baseURL: this.defaultBasePath,
      timeout: config.timeout || 30000,
      headers: { 'Content-Type': 'application/json' },
      withCredentials: true,
    })

    // Request interceptor: Attach auth token and resolve desktop API URL / native fetch adapter
    this.client.interceptors.request.use(async (reqConfig: RetryableRequestConfig) => {
      const generation = reqConfig._serverGeneration ?? this.serverGeneration
      this.assertCurrentServer(generation)
      reqConfig._serverGeneration = generation
      const bridge = getDesktopBridge()
      if (bridge) {
        const apiUrl = await this.getApiUrl(generation)
        this.assertCurrentServer(generation)
        if (apiUrl) {
          if (!isAllowedApiUrl(apiUrl)) {
            console.error('Refusing to use invalid API URL in request:', apiUrl)
            return Promise.reject(new Error('Invalid API URL configuration'))
          }

          const currentBase = reqConfig.baseURL || this.defaultBasePath
          if (!/^https?:\/\//i.test(currentBase)) {
            const normalizedPath = currentBase.startsWith('/') ? currentBase : `/${currentBase}`
            reqConfig.baseURL = `${apiUrl}${normalizedPath}`
          }
        }

        if (bridge.fetch && typeof reqConfig.adapter !== 'function') {
          reqConfig.adapter = createDesktopFetchAdapter(bridge.fetch)
        }
      }

      const token = await tokenStorage.getAccessToken()
      this.assertCurrentServer(generation)
      if (token) {
        reqConfig.headers.Authorization = `Bearer ${token}`
      }

      // Log request in development mode
      if (import.meta.env?.MODE !== 'production') {
        logger.debug(`API Request: ${reqConfig.method?.toUpperCase()} ${reqConfig.url}`)
      }

      return reqConfig
    })

    // Response interceptor: Handle 401 errors with token refresh
    this.client.interceptors.response.use(
      (response: AxiosResponse) => {
        this.assertCurrentServer(
          (response.config as RetryableRequestConfig)._serverGeneration ?? this.serverGeneration
        )
        // Log response in development mode
        if (import.meta.env?.MODE !== 'production') {
          logger.debug(`API Response: ${response.status} ${response.config.url}`)
        }
        return response
      },
      async (error) => {
        const originalRequest = error.config as RetryableRequestConfig | undefined
        const generation = originalRequest?._serverGeneration ?? this.serverGeneration
        this.assertCurrentServer(generation)

        // Log error (but not for 304 Not Modified, which is a normal caching response)
        const status = error.response?.status
        if (status !== 304) {
          const message = `API Error: ${status || 'Network Error'} ${originalRequest?.url}`
          if (originalRequest?.url === '/auth/me/password') {
            // The Axios error includes the request body and its password hashes.
            logger.error(message)
          } else {
            logger.error(message, error)
          }
        }

        // Let internal refresh calls surface directly to coordinateTokenRefresh without eagerly wiping shared tokens.
        if (originalRequest?._skipAuthRefresh) {
          return Promise.reject(error)
        }

        // If error is not 401 or request already retried, reject
        if (error.response?.status !== 401 || !originalRequest || originalRequest._retry) {
          return Promise.reject(error)
        }

        // Don't try to refresh if this is already a refresh request or one-time auth exchange.
        // OIDC callback is not idempotent because state/nonce are single-use.
        if (
          originalRequest.url?.includes('/auth/refresh') ||
          originalRequest.url?.includes('/auth/login') ||
          originalRequest.url?.includes('/auth/oauth/oidc/callback') ||
          originalRequest.url?.includes('/auth/oauth/oidc/authorize')
        ) {
          logger.warn('Authentication failed, redirecting to login')
          await this.clearTokensAndRedirect(generation)
          return Promise.reject(error)
        }

        const failedAccessToken = extractBearerToken(originalRequest.headers)
        const { accessToken, refreshToken } = await this.readTokens(generation)
        this.assertCurrentServer(generation)

        // If another tab or concurrent call already rotated the access token, retry immediately.
        if (accessToken && failedAccessToken && accessToken !== failedAccessToken) {
          originalRequest._retry = true
          originalRequest.headers = originalRequest.headers || {}
          originalRequest.headers.Authorization = `Bearer ${accessToken}`
          return this.client(originalRequest)
        }

        // Check if we have a refresh token
        if (!refreshToken) {
          logger.warn('No refresh token available, redirecting to login')
          await this.clearTokensAndRedirect(generation)
          return Promise.reject(error)
        }

        originalRequest._retry = true

        if (this.refresh?.generation !== generation) {
          const promise = this.refreshAccessToken(
            generation,
            failedAccessToken,
            refreshToken
          ).finally(() => {
            if (this.refresh?.promise === promise) this.refresh = null
          })
          this.refresh = { generation, promise }
        }

        try {
          const newAccessToken = await this.refresh.promise
          this.assertCurrentServer(generation)
          originalRequest.headers = originalRequest.headers || {}
          originalRequest.headers.Authorization = `Bearer ${newAccessToken}`
          logger.info('Token refreshed successfully, retrying request')
          return this.client(originalRequest)
        } catch (refreshError) {
          return Promise.reject(refreshError)
        }
      }
    )
  }

  /**
   * Update the cached desktop API URL immediately (e.g. after switching servers)
   * without requiring a full page reload.
   */
  setApiUrlCache(url: string | null): void {
    const normalized = url ? normalizeApiUrl(url) : ''
    const nextUrl = isAllowedApiUrl(normalized) ? normalized : null
    if (nextUrl !== this.cachedApiUrl) {
      this.serverGeneration++
      this.cachedApiUrl = nextUrl
    }
  }

  /**
   * Clear the cached desktop API URL so the next request re-reads from the desktop bridge.
   */
  clearApiUrlCache(): void {
    this.serverGeneration++
    this.cachedApiUrl = null
  }

  /**
   * Invalidate old requests and drain token writes before changing the desktop server.
   */
  async withServerSwitch<T>(switchServer: () => Promise<T>): Promise<T> {
    if (this.switchingServer) throw new Error('A desktop server switch is already in progress')
    this.switchingServer = true
    this.serverGeneration++
    try {
      await Promise.allSettled(this.tokenWrites)
      return await switchServer()
    } finally {
      this.switchingServer = false
    }
  }

  private assertCurrentServer(generation: number): void {
    if (this.switchingServer || generation !== this.serverGeneration) {
      throw new Error('API request cancelled because the desktop server changed')
    }
  }

  private async readTokens(generation: number) {
    this.assertCurrentServer(generation)
    const [accessToken, refreshToken] = await Promise.all([
      tokenStorage.getAccessToken(),
      tokenStorage.getRefreshToken(),
    ])
    this.assertCurrentServer(generation)
    return { accessToken, refreshToken }
  }

  private async writeTokens(generation: number, write: () => Promise<void>): Promise<void> {
    this.assertCurrentServer(generation)
    const pending = write()
    this.tokenWrites.add(pending)
    try {
      await pending
      this.assertCurrentServer(generation)
    } finally {
      this.tokenWrites.delete(pending)
    }
  }

  /**
   * Get API URL with caching for performance.
   */
  private async getApiUrl(generation: number): Promise<string> {
    if (this.cachedApiUrl) {
      return this.cachedApiUrl
    }

    const bridge = getDesktopBridge()
    if (!bridge) {
      return ''
    }

    try {
      const rawUrl = await bridge.getApiUrl()
      if (!rawUrl) {
        return ''
      }
      const normalized = normalizeApiUrl(rawUrl)
      if (isAllowedApiUrl(normalized)) {
        if (generation === this.serverGeneration) this.cachedApiUrl = normalized
        return normalized
      } else {
        console.error('Invalid API URL retrieved from desktop bridge:', rawUrl)
        return ''
      }
    } catch (error) {
      console.error('Failed to get API URL from desktop bridge:', error)
      return ''
    }
  }

  /**
   * Refresh the access token using cross-tab lock coordination and storage reconciliation.
   */
  private async refreshAccessToken(
    generation: number,
    failedAccessToken: string | null,
    attemptedRefreshToken: string
  ): Promise<string> {
    try {
      return await coordinateTokenRefresh({
        lockName: USER_AUTH_REFRESH_LOCK,
        failedAccessToken,
        readTokens: () => this.readTokens(generation),
        writeTokens: ({ accessToken, refreshToken }) =>
          this.writeTokens(generation, async () => {
            await tokenStorage.setAccessToken(accessToken)
            this.assertCurrentServer(generation)
            await tokenStorage.setRefreshToken(refreshToken)
          }),
        performRefresh: async (refreshToken) => {
          this.assertCurrentServer(generation)
          logger.info('Attempting to refresh authentication token')
          const response = await this.client.post<{ access_token: string; refresh_token: string }>(
            '/auth/refresh',
            { refresh_token: refreshToken },
            { _skipAuthRefresh: true, _serverGeneration: generation } as AxiosRequestConfig
          )
          const { access_token, refresh_token: newRefreshToken } = response.data
          return {
            accessToken: access_token,
            refreshToken: newRefreshToken,
          }
        },
      })
    } catch (refreshError) {
      const currentTokens = await this.readTokens(generation)
      this.assertCurrentServer(generation)
      const { accessToken: currentAccessToken } = currentTokens
      if (
        hasUpdatedAccessToken(currentTokens, failedAccessToken, attemptedRefreshToken) &&
        currentAccessToken
      ) {
        return currentAccessToken
      }

      if (
        shouldClearTokensAfterRefreshFailure(
          currentTokens,
          failedAccessToken,
          attemptedRefreshToken,
          refreshError
        )
      ) {
        logger.error('Token refresh failed', refreshError)
        await this.clearTokensAndRedirect(generation)
      } else {
        logger.warn('Token refresh aborted without clearing shared session', refreshError)
      }
      throw refreshError
    }
  }

  /**
   * Clear tokens and redirect to login page.
   */
  private async clearTokensAndRedirect(generation: number): Promise<void> {
    logger.info('Clearing authentication tokens and redirecting to login')
    await this.writeTokens(generation, () => tokenStorage.clearTokens())
    this.assertCurrentServer(generation)
    // Only redirect if not already on login page
    if (!window.location.pathname.includes('/login')) {
      window.location.href = '/login'
    }
  }

  /**
   * Make a GET request.
   */
  async get<T>(url: string, config?: AxiosRequestConfig): Promise<T> {
    const response = await this.client.get<T>(url, config)
    return response.data
  }

  /**
   * Make a GET request and return both data and headers.
   * Useful for ETag-based caching.
   */
  async getWithHeaders<T>(
    url: string,
    config?: AxiosRequestConfig
  ): Promise<{ data: T; headers: Headers }> {
    const response = await this.client.get<T>(url, config)
    // Convert axios headers to standard Headers object
    const headers = new Headers()
    Object.entries(response.headers).forEach(([key, value]) => {
      if (value) headers.set(key, String(value))
    })
    return { data: response.data, headers }
  }

  /**
   * Make a POST request.
   */
  async post<T>(url: string, data?: unknown, config?: AxiosRequestConfig): Promise<T> {
    const response = await this.client.post<T>(url, data, config)
    return response.data
  }

  async put<T>(url: string, data?: unknown, config?: AxiosRequestConfig): Promise<T> {
    const response = await this.client.put<T>(url, data, config)
    return response.data
  }

  /**
   * Make a PATCH request.
   */
  async patch<T>(url: string, data?: unknown, config?: AxiosRequestConfig): Promise<T> {
    const response = await this.client.patch<T>(url, data, config)
    return response.data
  }

  /**
   * Make a DELETE request.
   */
  async delete<T>(url: string, config?: AxiosRequestConfig): Promise<T> {
    const response = await this.client.delete<T>(url, config)
    return response.data
  }
}

/** Default API client instance */
export const apiClient = new ApiClient()
