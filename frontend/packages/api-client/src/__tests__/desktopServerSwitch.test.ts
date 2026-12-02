import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiClient } from '../client'
import { registerDesktopBridge } from '../desktop'

const oldServer = 'https://old.example.com'
const newServer = 'https://new.example.com'
const serverChanged = 'API request cancelled because the desktop server changed'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((finish) => {
    resolve = finish
  })
  return { promise, resolve }
}

function setup() {
  const bridge = {
    isDesktop: true as const,
    getApiUrl: vi.fn().mockResolvedValue(oldServer),
    setApiUrl: vi.fn().mockResolvedValue(true),
    testServerConnection: vi.fn(),
    getPlatform: vi.fn(),
    getAccessToken: vi.fn().mockResolvedValue('old-access'),
    getRefreshToken: vi.fn().mockResolvedValue('old-refresh'),
    setAccessToken: vi.fn().mockResolvedValue(true),
    setRefreshToken: vi.fn().mockResolvedValue(true),
    clearTokens: vi.fn().mockResolvedValue(true),
    openExternalUrl: vi.fn(),
    fetch: vi.fn<typeof fetch>(),
  }
  registerDesktopBridge(bridge)
  const client = new ApiClient()
  client.setApiUrlCache(oldServer)
  return { bridge, client }
}

describe('desktop API server switches', () => {
  afterEach(() => registerDesktopBridge(null))

  it('rejects a delayed 401 from the previous server without reading or using the new tokens', async () => {
    const { bridge, client } = setup()
    const oldResponse = deferred<Response>()
    bridge.fetch.mockReturnValueOnce(oldResponse.promise)
    const rejected = expect(client.get('/entries')).rejects.toThrow(serverChanged)
    await vi.waitFor(() => expect(bridge.fetch).toHaveBeenCalledTimes(1))

    client.setApiUrlCache(newServer)
    bridge.getAccessToken.mockClear().mockResolvedValue('new-access')
    bridge.getRefreshToken.mockClear().mockResolvedValue('new-refresh')
    oldResponse.resolve(new Response(null, { status: 401 }))
    await rejected

    expect(bridge.getAccessToken).not.toHaveBeenCalled()
    expect(bridge.getRefreshToken).not.toHaveBeenCalled()
    expect(bridge.clearTokens).not.toHaveBeenCalled()
    expect(bridge.fetch).toHaveBeenCalledTimes(1)

    bridge.fetch.mockResolvedValueOnce(new Response('{}'))
    await client.get('/entries')
    const [url, init] = bridge.fetch.mock.lastCall!
    expect(url).toBe(`${newServer}/api/entries`)
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer new-access')
  })

  it('rejects a request still awaiting its token when the server changes', async () => {
    const { bridge, client } = setup()
    const pendingToken = deferred<string>()
    bridge.getAccessToken.mockReturnValueOnce(pendingToken.promise)
    const rejected = expect(client.get('/entries')).rejects.toThrow(serverChanged)
    await vi.waitFor(() => expect(bridge.getAccessToken).toHaveBeenCalledOnce())

    await client.withServerSwitch(async () => client.setApiUrlCache(newServer))
    pendingToken.resolve('new-access')
    await rejected

    expect(bridge.fetch).not.toHaveBeenCalled()
  })

  it('ignores a refresh response that arrives after the server switch', async () => {
    const { bridge, client } = setup()
    const oldRefresh = deferred<Response>()
    bridge.fetch
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockReturnValueOnce(oldRefresh.promise)
    const rejected = expect(client.get('/entries')).rejects.toThrow(serverChanged)
    await vi.waitFor(() => expect(bridge.fetch).toHaveBeenCalledTimes(2))

    await client.withServerSwitch(async () => client.setApiUrlCache(newServer))
    oldRefresh.resolve(Response.json({ access_token: 'rotated-old', refresh_token: 'rotated-old' }))
    await rejected

    expect(bridge.setAccessToken).not.toHaveBeenCalled()
    expect(bridge.setRefreshToken).not.toHaveBeenCalled()
    expect(bridge.clearTokens).not.toHaveBeenCalled()
    expect(bridge.fetch).toHaveBeenCalledTimes(2)
  })

  it('drains a token write already sent to desktop storage before switching', async () => {
    const { bridge, client } = setup()
    const tokenWrite = deferred<boolean>()
    bridge.setAccessToken.mockReturnValueOnce(tokenWrite.promise)
    bridge.fetch
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(
        Response.json({ access_token: 'rotated-old', refresh_token: 'rotated-old' })
      )
    const rejected = expect(client.get('/entries')).rejects.toThrow(serverChanged)
    await vi.waitFor(() => expect(bridge.setAccessToken).toHaveBeenCalledWith('rotated-old'))

    const save = vi.fn(async () => client.setApiUrlCache(newServer))
    const switching = client.withServerSwitch(save)
    await expect(client.get('/entries')).rejects.toThrow(serverChanged)
    expect(save).not.toHaveBeenCalled()

    tokenWrite.resolve(true)
    await switching
    await rejected
    expect(save).toHaveBeenCalledOnce()
    expect(bridge.setRefreshToken).not.toHaveBeenCalled()
  })
})
