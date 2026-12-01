import axios, {
  AxiosError,
  AxiosHeaders,
  type AxiosAdapter,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from 'axios'
import type { DesktopFetchFn } from './desktop'

type FetchBodyInit = NonNullable<Parameters<typeof fetch>[1]>['body']

/**
 * Create an Axios adapter backed by a native desktop `fetch` implementation
 * (such as `@tauri-apps/plugin-http`).
 *
 * This lets desktop API requests bypass WebView CORS restrictions while
 * preserving Axios interceptors, ETag headers, JSON/FormData payloads,
 * and Blob responses (e.g. OPML export).
 */
export function createDesktopFetchAdapter(desktopFetch: DesktopFetchFn): AxiosAdapter {
  return async (config: InternalAxiosRequestConfig): Promise<AxiosResponse> => {
    const fullUrl = axios.getUri(config)
    const method = (config.method || 'get').toUpperCase()

    const headers = new Headers()
    if (config.headers) {
      const normalized = AxiosHeaders.from(config.headers).toJSON()
      for (const [key, value] of Object.entries(normalized)) {
        if (value === undefined || value === null) continue
        if (Array.isArray(value)) {
          headers.set(key, value.join(', '))
        } else {
          headers.set(key, String(value))
        }
      }
    }

    let body: FetchBodyInit | undefined
    if (
      config.data !== undefined &&
      config.data !== null &&
      method !== 'GET' &&
      method !== 'HEAD'
    ) {
      if (
        config.data instanceof FormData ||
        config.data instanceof Blob ||
        config.data instanceof URLSearchParams ||
        typeof config.data === 'string' ||
        config.data instanceof ArrayBuffer ||
        ArrayBuffer.isView(config.data)
      ) {
        if (config.data instanceof FormData) {
          // Let fetch compute multipart boundary automatically
          headers.delete('content-type')
        }
        body = config.data as FetchBodyInit
      } else {
        body = JSON.stringify(config.data)
        if (!headers.has('content-type')) {
          headers.set('content-type', 'application/json')
        }
      }
    }

    const signals: AbortSignal[] = []
    if (config.signal instanceof AbortSignal) {
      signals.push(config.signal)
    }
    if (config.timeout && config.timeout > 0 && typeof AbortSignal.timeout === 'function') {
      signals.push(AbortSignal.timeout(config.timeout))
    }

    const combinedSignal =
      signals.length === 0
        ? undefined
        : signals.length === 1
          ? signals[0]
          : typeof AbortSignal.any === 'function'
            ? AbortSignal.any(signals)
            : signals[0]

    let response: Response
    try {
      response = await desktopFetch(fullUrl, {
        method,
        headers,
        body,
        signal: combinedSignal,
      })
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error))
      const isTimeout = err.name === 'TimeoutError'
      throw new AxiosError(
        err.message || 'Network Error',
        isTimeout ? AxiosError.ECONNABORTED : AxiosError.ERR_NETWORK,
        config
      )
    }

    const responseHeaders: Record<string, string> = {}
    response.headers.forEach((value, key) => {
      responseHeaders[key.toLowerCase()] = value
    })

    let data: unknown
    if (response.status === 204 || response.status === 304) {
      data = ''
    } else if (config.responseType === 'blob') {
      data = await response.blob()
    } else if (config.responseType === 'arraybuffer') {
      data = await response.arrayBuffer()
    } else if (config.responseType === 'text') {
      data = await response.text()
    } else {
      const text = await response.text()
      if (!text) {
        data = ''
      } else {
        const contentType = responseHeaders['content-type'] || ''
        if (contentType.includes('application/json') || config.responseType === 'json') {
          try {
            data = JSON.parse(text)
          } catch {
            data = text
          }
        } else {
          try {
            data = JSON.parse(text)
          } catch {
            data = text
          }
        }
      }
    }

    const axiosResponse: AxiosResponse = {
      data,
      status: response.status,
      statusText: response.statusText,
      headers: responseHeaders,
      config,
      request: null,
    }

    const validateStatus =
      config.validateStatus || ((status: number) => status >= 200 && status < 300)

    if (!validateStatus(response.status)) {
      throw new AxiosError(
        `Request failed with status code ${response.status}`,
        response.status >= 500 ? AxiosError.ERR_BAD_RESPONSE : AxiosError.ERR_BAD_REQUEST,
        config,
        null,
        axiosResponse
      )
    }

    return axiosResponse
  }
}
