import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ClassificationSettingsPage from '../../pages/ClassificationSettingsPage'
import type { ClassificationConfigResponse } from '../../hooks/useClassificationConfig'

const { save, test, reclassify, initial, configState } = vi.hoisted(() => {
  const available_providers: ClassificationConfigResponse['available_providers'] = [
    {
      id: 'jev',
      name: 'Jev',
      default_base_url: 'https://api.typesafe.ai',
      default_model: 'jev-latest',
      suggested_models: ['jev-latest', 'jev-preview'],
      allow_custom_model: true,
      requires_api_key: true,
      uses_base_url: true,
      uses_account_id: false,
      connection_test_runs_inference: false,
    },
    {
      id: 'clef',
      name: 'Clef (Cloudflare)',
      default_base_url: null,
      default_model: 'clef-flash',
      suggested_models: ['clef-flash', 'clef'],
      allow_custom_model: false,
      requires_api_key: true,
      uses_base_url: false,
      uses_account_id: true,
      connection_test_runs_inference: true,
    },
    {
      id: 'gemini',
      name: 'Google Gemini Decisions',
      default_base_url: null,
      default_model: 'gemini-decision-1',
      suggested_models: ['gemini-decision-1'],
      allow_custom_model: false,
      requires_api_key: true,
      uses_base_url: false,
      uses_account_id: false,
      connection_test_runs_inference: true,
    },
    {
      id: 'laya',
      name: 'Laya',
      default_base_url: 'http://localhost:8000',
      default_model: 'multilingual',
      suggested_models: ['multilingual', 'english', 'typed-decisions'],
      allow_custom_model: true,
      requires_api_key: false,
      uses_base_url: true,
      uses_account_id: false,
      connection_test_runs_inference: true,
    },
    {
      id: 'custom',
      name: 'Custom System One',
      default_base_url: null,
      default_model: null,
      suggested_models: [],
      allow_custom_model: true,
      requires_api_key: false,
      uses_base_url: true,
      uses_account_id: false,
      connection_test_runs_inference: true,
    },
  ]

  const defaults: ClassificationConfigResponse['defaults'] = {
    enabled: false,
    provider: 'jev',
    providers: {
      jev: { base_url: 'https://api.typesafe.ai', model: 'jev-latest', account_id: null },
      clef: { base_url: null, model: 'clef-flash', account_id: null },
      gemini: { base_url: null, model: 'gemini-decision-1', account_id: null },
      laya: { base_url: 'http://localhost:8000', model: 'multilingual', account_id: null },
      custom: { base_url: null, model: null, account_id: null },
    },
    ai_prompt: 'Was this written by AI?',
    classify_content: true,
    content_prompt: 'Choose one category.',
    categories: [{ id: 'original', label: 'Original', description: 'First-hand writing' }],
  }

  const initial: ClassificationConfigResponse = {
    ...defaults,
    base_url: 'https://api.typesafe.ai',
    model: 'jev-latest',
    account_id: null,
    api_key_set: true,
    providers: {
      jev: { ...defaults.providers.jev, api_key_set: true },
      clef: { ...defaults.providers.clef, api_key_set: false },
      gemini: { ...defaults.providers.gemini, api_key_set: false },
      laya: { ...defaults.providers.laya, api_key_set: false },
      custom: { ...defaults.providers.custom, api_key_set: false },
    },
    available_providers,
    defaults,
  }

  return {
    save: vi.fn(),
    test: vi.fn(),
    reclassify: vi.fn(),
    initial,
    configState: { current: initial },
  }
})

vi.mock('@glean/i18n', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock('../../hooks/useClassificationConfig', () => ({
  useClassificationConfig: () => ({ data: configState.current }),
  useSaveClassificationConfig: () => ({ mutateAsync: save, isPending: false }),
  useTestClassificationConfig: () => ({ mutateAsync: test, isPending: false }),
  useReclassifyEntries: () => ({ mutateAsync: reclassify, isPending: false }),
  useClassificationStatus: () => ({ data: { counts: { pending: 1 }, last_error: null } }),
}))

beforeEach(() => {
  vi.clearAllMocks()
  configState.current = initial
  save.mockImplementation(async (request) => ({
    ...configState.current,
    ...request,
    providers: Object.fromEntries(
      Object.entries(request.providers).map(([id, profile]) => [
        id,
        {
          ...(profile as ClassificationConfigResponse['defaults']['providers'][string]),
          api_key_set: configState.current.providers[id]?.api_key_set ?? false,
        },
      ])
    ),
  }))
  test.mockResolvedValue({})
})
afterEach(cleanup)

describe('Classification admin settings', () => {
  it('collapses categories by default and saves custom criteria while preserving saved API keys', async () => {
    render(<ClassificationSettingsPage />)
    expect(screen.queryByLabelText('classification.categoryName')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Original/ }))
    fireEvent.change(screen.getByLabelText('classification.aiPrompt'), {
      target: { value: 'Is this AI-generated?' },
    })
    fireEvent.change(screen.getByLabelText('classification.categoryName'), {
      target: { value: 'Research' },
    })
    fireEvent.change(screen.getByLabelText('classification.categoryDescription'), {
      target: { value: 'Scientific research' },
    })
    fireEvent.change(screen.getByLabelText('classification.contentPrompt'), {
      target: { value: 'Choose a topic.' },
    })
    expect(save).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'classification.save' }))
    await waitFor(() => expect(save).toHaveBeenCalledOnce())
    expect(save.mock.calls[0][0]).toMatchObject({
      provider: 'jev',
      ai_prompt: 'Is this AI-generated?',
      content_prompt: 'Choose a topic.',
      categories: [{ id: 'original', label: 'Research', description: 'Scientific research' }],
    })
    expect(save.mock.calls[0][0]).not.toHaveProperty('api_key')
    expect(save.mock.calls[0][0]).not.toHaveProperty('provider_api_keys')
    expect(await screen.findByText('classification.saved')).toBeTruthy()
  })

  it('switches providers and tests draft Clef and keyless Laya connections without saving', async () => {
    render(<ClassificationSettingsPage />)

    // Switch to Clef
    fireEvent.change(screen.getByLabelText('classification.provider'), {
      target: { value: 'clef' },
    })
    expect(screen.queryByLabelText('classification.server')).toBeNull()
    const accountInput = screen.getByLabelText('classification.accountId')
    expect(accountInput).toBeTruthy()
    const clefModelSelect = screen.getByLabelText('classification.model') as HTMLSelectElement
    expect(clefModelSelect.tagName).toBe('SELECT')
    expect(screen.getByText('classification.inferenceTestHint')).toBeTruthy()

    const accountId = 'a'.repeat(32)
    fireEvent.change(accountInput, { target: { value: accountId } })
    fireEvent.change(clefModelSelect, { target: { value: 'clef' } })
    fireEvent.change(screen.getByLabelText('classification.cloudflareApiToken'), {
      target: { value: 'cf-draft-token' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'classification.testConnection' }))

    await waitFor(() => expect(test).toHaveBeenCalledTimes(1))
    expect(test.mock.calls[0][0]).toMatchObject({
      provider: 'clef',
      providers: {
        clef: { account_id: accountId, model: 'clef', base_url: null },
      },
      provider_api_keys: { clef: 'cf-draft-token' },
    })
    expect(save).not.toHaveBeenCalled()
    expect(await screen.findByText('classification.connected')).toBeTruthy()

    // Switch to Laya (keyless)
    fireEvent.change(screen.getByLabelText('classification.provider'), {
      target: { value: 'laya' },
    })
    const serverInput = screen.getByLabelText('classification.server') as HTMLInputElement
    const modelInput = screen.getByLabelText('classification.model') as HTMLInputElement
    const keyInput = screen.getByLabelText('classification.apiKey') as HTMLInputElement
    expect(serverInput.value).toBe('http://localhost:8000')
    expect(modelInput.value).toBe('multilingual')
    expect(keyInput.placeholder).toBe('classification.optionalKeyPlaceholder')

    fireEvent.click(screen.getByRole('button', { name: 'classification.testConnection' }))
    await waitFor(() => expect(test).toHaveBeenCalledTimes(2))
    expect(test.mock.calls[1][0]).toMatchObject({
      provider: 'laya',
      providers: {
        laya: { base_url: 'http://localhost:8000', model: 'multilingual', account_id: null },
        clef: { account_id: accountId, model: 'clef', base_url: null },
      },
    })
    expect(test.mock.calls[1][0]).not.toHaveProperty('provider_api_keys')

    // Switch to Custom
    fireEvent.change(screen.getByLabelText('classification.provider'), {
      target: { value: 'custom' },
    })
    expect((screen.getByLabelText('classification.server') as HTMLInputElement).value).toBe('')
    expect((screen.getByLabelText('classification.model') as HTMLInputElement).value).toBe('')
  })

  it('tests Google Gemini Decisions with a draft Gemini API key and a fixed model', async () => {
    render(<ClassificationSettingsPage />)
    expect(screen.getByRole('option', { name: 'Google Gemini Decisions' })).toBeTruthy()
    fireEvent.change(screen.getByLabelText('classification.provider'), {
      target: { value: 'gemini' },
    })

    const model = screen.getByLabelText<HTMLSelectElement>('classification.model')
    expect(model.value).toBe('gemini-decision-1')
    expect(model.options).toHaveLength(1)
    expect(screen.queryByLabelText('classification.server')).toBeNull()
    expect(screen.queryByLabelText('classification.accountId')).toBeNull()
    expect(screen.getByText('classification.providers.gemini.hint')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('classification.apiKey'), {
      target: { value: 'gemini-draft-key' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'classification.testConnection' }))

    await waitFor(() => expect(test).toHaveBeenCalledOnce())
    expect(test.mock.calls[0][0]).toMatchObject({
      provider: 'gemini',
      providers: { gemini: { base_url: null, account_id: null, model: 'gemini-decision-1' } },
      provider_api_keys: { gemini: 'gemini-draft-key' },
    })
    expect(save).not.toHaveBeenCalled()
    expect(await screen.findByText('classification.connected')).toBeTruthy()
  })

  it('auto-expands a newly added category and explicitly clears the active provider saved key', async () => {
    render(<ClassificationSettingsPage />)
    fireEvent.click(screen.getByRole('button', { name: 'classification.addCategory' }))
    const names = screen.getAllByLabelText('classification.categoryName')
    expect(names).toHaveLength(1)
    fireEvent.change(names[0], { target: { value: 'Repost' } })
    fireEvent.click(screen.getByRole('button', { name: 'classification.clearKey' }))
    fireEvent.click(screen.getByRole('button', { name: 'classification.save' }))
    await waitFor(() => expect(save).toHaveBeenCalledOnce())
    expect(save.mock.calls[0][0].provider_api_keys).toEqual({ jev: '' })
    expect(save.mock.calls[0][0].categories).toHaveLength(2)
  })

  it('selects, tests, and saves a dynamically registered plugin provider', async () => {
    const acmeDescriptor = {
      id: 'acme',
      name: 'Acme Decision',
      default_base_url: 'https://acme.example',
      default_model: 'acme-v1',
      suggested_models: ['acme-v1'],
      allow_custom_model: true,
      requires_api_key: true,
      uses_base_url: true,
      uses_account_id: false,
      connection_test_runs_inference: false,
    }
    const acmeProfile = {
      base_url: 'https://acme.example',
      model: 'acme-v1',
      account_id: null,
    }
    configState.current = {
      ...initial,
      available_providers: [...initial.available_providers, acmeDescriptor],
      providers: {
        ...initial.providers,
        acme: { ...acmeProfile, api_key_set: false },
      },
      defaults: {
        ...initial.defaults,
        providers: {
          ...initial.defaults.providers,
          acme: acmeProfile,
        },
      },
    }

    render(<ClassificationSettingsPage />)
    fireEvent.change(screen.getByLabelText('classification.provider'), {
      target: { value: 'acme' },
    })
    expect(screen.queryByText('classification.providers.acme.hint')).toBeNull()

    fireEvent.change(screen.getByLabelText('classification.server'), {
      target: { value: 'https://custom.acme.example' },
    })
    fireEvent.change(screen.getByLabelText('classification.model'), {
      target: { value: 'acme-v2' },
    })
    fireEvent.change(screen.getByLabelText('classification.apiKey'), {
      target: { value: 'acme-secret' },
    })

    fireEvent.click(screen.getByRole('button', { name: 'classification.testConnection' }))
    await waitFor(() => expect(test).toHaveBeenCalledOnce())
    expect(test.mock.calls[0][0]).toMatchObject({
      provider: 'acme',
      providers: {
        acme: {
          base_url: 'https://custom.acme.example',
          model: 'acme-v2',
          account_id: null,
        },
      },
      provider_api_keys: { acme: 'acme-secret' },
    })

    fireEvent.click(screen.getByRole('button', { name: 'classification.save' }))
    await waitFor(() => expect(save).toHaveBeenCalledOnce())
    expect(save.mock.calls[0][0]).toMatchObject({
      provider: 'acme',
      providers: {
        acme: {
          base_url: 'https://custom.acme.example',
          model: 'acme-v2',
          account_id: null,
        },
      },
      provider_api_keys: { acme: 'acme-secret' },
    })
  })
})
