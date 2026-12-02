import { describe, it, expect, vi } from 'vitest'
import { AxiosHeaders, isAxiosError, type InternalAxiosRequestConfig } from 'axios'
import { isAllowedApiUrl, isLoopbackHost, isSafeExternalUrl, normalizeApiUrl } from '../desktop'
import { createDesktopFetchAdapter } from '../desktopFetchAdapter'

describe('desktop URL helpers', () => {
  it('identifies loopback hosts accurately', () => {
    expect(isLoopbackHost('localhost')).toBe(true)
    expect(isLoopbackHost('127.0.0.1')).toBe(true)
    expect(isLoopbackHost('::1')).toBe(true)
    expect(isLoopbackHost('[::1]')).toBe(true)
    expect(isLoopbackHost('example.com')).toBe(false)
  })

  it('normalizes user-entered URLs consistently', () => {
    expect(normalizeApiUrl('glean.example.com')).toBe('https://glean.example.com')
    expect(normalizeApiUrl('https://glean.example.com/')).toBe('https://glean.example.com')
    expect(normalizeApiUrl('https://glean.example.com/api/')).toBe('https://glean.example.com')
    expect(normalizeApiUrl('localhost:8000')).toBe('http://localhost:8000')
    expect(normalizeApiUrl('127.0.0.1:8000/api')).toBe('http://127.0.0.1:8000')
    expect(normalizeApiUrl('  https://glean.example.com/subpath/  ')).toBe(
      'https://glean.example.com/subpath'
    )
    expect(normalizeApiUrl('')).toBe('')
  })

  it('requires HTTPS for non-loopback API URLs and blocks embedded credentials', () => {
    expect(isAllowedApiUrl('https://glean.example.com')).toBe(true)
    expect(isAllowedApiUrl('http://localhost:8000')).toBe(true)
    expect(isAllowedApiUrl('http://127.0.0.1:8000')).toBe(true)
    expect(isAllowedApiUrl('http://remote.example.com:8000')).toBe(false)
    expect(isAllowedApiUrl('https://user:pass@glean.example.com')).toBe(false)
    expect(isAllowedApiUrl('file:///etc/passwd')).toBe(false)
  })

  it('allows only http and https external URLs', () => {
    expect(isSafeExternalUrl('https://example.com')).toBe(true)
    expect(isSafeExternalUrl('http://example.com')).toBe(true)
    expect(isSafeExternalUrl('file:///System/Applications')).toBe(false)
    expect(isSafeExternalUrl('javascript:alert(1)')).toBe(false)
    expect(isSafeExternalUrl('smb://attacker/share')).toBe(false)
  })
})

describe('createDesktopFetchAdapter', () => {
  it('forwards JSON requests and returns parsed response + headers', async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ status: 'healthy', version: '0.2.7' }), {
        status: 200,
        headers: { 'content-type': 'application/json', etag: '"v1"' },
      })
    )

    const adapter = createDesktopFetchAdapter(mockFetch)
    const config: InternalAxiosRequestConfig = {
      baseURL: 'https://glean.example.com/api',
      url: '/health',
      method: 'get',
      headers: new AxiosHeaders({ Authorization: 'Bearer abc' }),
    }

    const response = await adapter(config)
    expect(mockFetch).toHaveBeenCalledWith(
      'https://glean.example.com/api/health',
      expect.objectContaining({ method: 'GET' })
    )
    expect(response.status).toBe(200)
    expect(response.data).toEqual({ status: 'healthy', version: '0.2.7' })
    expect(response.headers['etag']).toBe('"v1"')
  })

  it('throws AxiosError on non-2xx responses so 401 interceptor works', async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ detail: 'Unauthorized' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      })
    )

    const adapter = createDesktopFetchAdapter(mockFetch)
    const config: InternalAxiosRequestConfig = {
      baseURL: 'https://glean.example.com/api',
      url: '/auth/me',
      method: 'get',
      headers: new AxiosHeaders(),
    }

    await expect(adapter(config)).rejects.toSatisfy((err: unknown) => {
      return isAxiosError(err) && err.response?.status === 401
    })
  })
})
