import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, userEvent, waitFor, within } from 'storybook/test'
import { t } from '@/i18n'
import { setAiEnabled } from '@/stores/aiEnabled'
import { noteServerLlm, resetServerAiNoticeState } from '@/services/transcription/serverAiNotice'
import AIProviderSection from './AIProviderSection'
import type { AiProfile } from '@/services/settings/aiProviderCatalog'
import { resetModelCatalogCache } from './useRemoteModelCatalog'

const profiles = [
  {
    id: 'ai-storybook-openai',
    provider: 'openai',
    apiUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-storybook-openai',
    model: 'gpt-5-mini',
    reasoningEffort: 'high',
    serviceTier: 'priority',
    check: {
      ok: true,
      at: Date.now() - 15 * 60 * 1000,
      latencyMs: 180,
    },
  },
  {
    id: 'ai-storybook-ollama',
    provider: 'ollama',
    apiUrl: 'http://127.0.0.1:11434',
    apiKey: '',
    model: 'qwen2.5:7b',
    check: {
      ok: false,
      at: Date.now() - 45 * 60 * 1000,
      reason: 'The local endpoint refused the connection',
    },
  },
  {
    id: 'ai-storybook-compatible',
    provider: 'openai_compat',
    apiUrl: 'https://gateway.example.test/v1',
    apiKey: 'sk-storybook-compatible',
    model: 'deepseek-chat',
  },
] satisfies AiProfile[]

/** Explicit name for the generic OpenAI-compatible card used by the stories below. */
const compatibleProfile = profiles.find((profile) => profile.provider === 'openai_compat')
if (!compatibleProfile) throw new Error('The openai_compat story fixture is missing')

const blankOllamaProfile = {
  id: 'ai-storybook-ollama-blank',
  provider: 'ollama',
  apiUrl: 'http://127.0.0.1:11434',
  apiKey: '',
  model: '',
} satisfies AiProfile

const openRouterProfile = {
  id: 'ai-storybook-openrouter',
  provider: 'openrouter',
  apiUrl: 'https://openrouter.ai/api/v1',
  apiKey: 'sk-or-v1-storybook',
  model: 'google/gemma-4-26b-a4b-it:free',
} satisfies AiProfile

const groqProfile = {
  id: 'ai-storybook-groq',
  provider: 'groq',
  apiUrl: 'https://api.groq.com/openai/v1',
  apiKey: 'storybook-placeholder',
  model: 'openai/gpt-oss-120b',
  reasoningEffort: 'low',
  check: {
    ok: true,
    at: Date.now() - 10 * 60 * 1000,
    latencyMs: 220,
  },
} satisfies AiProfile

const truncatedReplyProfile = {
  id: 'ai-storybook-groq-truncated',
  provider: 'groq',
  apiUrl: 'https://api.groq.com/openai/v1',
  apiKey: 'storybook-placeholder',
  model: 'openai/gpt-oss-120b',
  reasoningEffort: 'medium',
  check: {
    ok: false,
    at: Date.now() - 5 * 60 * 1000,
    code: 'truncated_completion',
    reason: t('err.provider.truncatedCompletion'),
  },
} satisfies AiProfile

const settingsFor = (nextProfiles: AiProfile[], activeId: string, workMode: string, serverAiSource: string) => ({
  'cloudAi.profiles': nextProfiles,
  'cloudAi.activeProfileId': activeId,
  'cloudAi.profilesMigrated': true,
  workMode,
  'server.aiSource': serverAiSource,
})

const remoteCatalog = {
  ok: true,
  message: '',
  models: [
    { id: 'gpt-5-mini', name: 'GPT-5 mini', input_price_per_million: 0.25, output_price_per_million: 2 },
    { id: 'gpt-5-nano', name: 'GPT-5 nano', input_price_per_million: 0.05, output_price_per_million: 0.4 },
    { id: 'gpt-oss-20b', name: 'gpt-oss 20B', input_price_per_million: 0, output_price_per_million: 0 },
    { id: 'custom-router', name: 'Custom router' },
  ],
}

const emptySettings = settingsFor([], '', 'cloud_api', 'managed')

const aiCleanup = (enabled: boolean) => async () => {
  // The catalog cache is session state: reset it so each story starts from its own commands.
  resetModelCatalogCache()
  resetServerAiNoticeState()
  await setAiEnabled(enabled)
}

/** The editor is a Modal portaled into document.body, outside the story canvas. */
function bodyOf(canvasElement: HTMLElement) {
  return within(canvasElement.ownerDocument.body)
}

async function openNewDialog(canvasElement: HTMLElement) {
  await userEvent.click(await within(canvasElement).findByRole('button', { name: /^new$/i }))
  return within(await bodyOf(canvasElement).findByRole('dialog', { name: /new ai provider/i }))
}

const meta = {
  title: 'settings/AIProviderSection',
  component: AIProviderSection,
  parameters: { tauri: { commands: { set_tray_ai_enabled: () => null } } },
  beforeEach: aiCleanup(true),
} satisfies Meta<typeof AIProviderSection>

export default meta
type Story = StoryObj<typeof meta>

export const ConfiguredProfiles: Story = {
  parameters: {
    tauri: {
      settings: settingsFor(profiles, profiles[0].id, 'cloud_api', 'managed'),
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)

    const group = within(await canvas.findByRole('radiogroup', { name: 'AI providers' }))
    await expect(group.getAllByRole('radio')).toHaveLength(profiles.length)

    // The dashed tile is the last grid cell but not a radio option, so it stays outside the group.
    await expect(canvas.getByRole('button', { name: /^new$/i })).toBeVisible()
    await expect(group.queryByRole('button', { name: /^new$/i })).toBeNull()
    await expect(canvas.getByRole('button', { name: 'Test all' })).toBeEnabled()
  },
}

export const ServerModeCustomAI: Story = {
  parameters: {
    tauri: {
      settings: settingsFor(profiles, compatibleProfile.id, 'server', 'custom'),
    },
  },
}

export const ServerModeManagedAI: Story = {
  parameters: {
    tauri: {
      settings: settingsFor(profiles, profiles[0].id, 'server', 'managed'),
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)

    await expect(await canvas.findByText(/server handles ai processing for ordinary dictation/i)).toBeVisible()
  },
}

export const ServerModeManagedNoAi: Story = {
  parameters: {
    tauri: {
      settings: settingsFor(profiles, profiles[0].id, 'server', 'managed'),
    },
  },
  beforeEach: () => {
    noteServerLlm(false)
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)

    await expect(await canvas.findByText(t('ai.serverSource.descManagedNoAi'))).toBeVisible()
    await expect(await canvas.findByText(t('ai.inactiveServerNoAi'))).toBeVisible()
  },
}

export const AiCleanupOff: Story = {
  parameters: {
    tauri: {
      settings: settingsFor(profiles, profiles[0].id, 'cloud_api', 'managed'),
    },
  },
  beforeEach: aiCleanup(false),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)

    await expect(await canvas.findByText(/ai processing is off/i)).toBeVisible()
    // The hint must not make the editable and testable cards look unavailable.
    await expect(canvas.getByRole('button', { name: /^new$/i })).toBeEnabled()
    const cards = await canvas.findAllByRole('radio')
    await expect(cards[0]).toBeEnabled()
  },
}

export const EmptyState: Story = {
  parameters: {
    tauri: {
      settings: settingsFor([], '', 'cloud_api', 'managed'),
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)

    // With no cards the tile carries the "no services" note and is the only action.
    const tile = await canvas.findByRole('button', { name: /^new$/i })
    await expect(tile).toHaveAccessibleDescription('No AI providers configured yet.')
    await expect(canvas.getByText('No AI providers configured yet.')).toBeVisible()
    await expect(canvas.queryByRole('radiogroup')).toBeNull()
    await expect(canvas.getByRole('button', { name: 'Test all' })).toBeDisabled()
  },
}

export const NewServiceDialog: Story = {
  parameters: { tauri: { settings: emptySettings } },
  play: async ({ canvasElement }) => {
    const dialog = await openNewDialog(canvasElement)

    // No model is preselected: a preset would be saved next to whatever the user picks.
    await expect(dialog.getByRole('combobox', { name: 'Model' })).toHaveValue('')
    await expect(dialog.queryAllByRole('button', { name: /^remove /i })).toHaveLength(0)
    await expect(dialog.getByText(/each model becomes its own card/i)).toBeVisible()
    await expect(dialog.getByRole('button', { name: 'Save' })).toBeVisible()
  },
}

export const NewServiceProviderGroups: Story = {
  parameters: { tauri: { settings: emptySettings } },
  play: async ({ canvasElement }) => {
    const body = bodyOf(canvasElement)
    const dialog = await openNewDialog(canvasElement)

    await userEvent.click(dialog.getByRole('button', { name: 'OpenAI-compatible' }))
    for (const heading of ['Global', 'China', 'Local and custom']) {
      await expect(await body.findByText(heading)).toBeVisible()
    }

    await userEvent.click(body.getByRole('button', { name: 'Groq' }))
    await expect(dialog.getByRole('button', { name: 'Groq' })).toBeVisible()
  },
}

export const NewServiceSeveralModels: Story = {
  parameters: { tauri: { settings: emptySettings } },
  play: async ({ canvasElement }) => {
    const dialog = await openNewDialog(canvasElement)

    const field = dialog.getByRole('combobox', { name: 'Model' })
    await userEvent.type(field, 'model-a{Enter}model-b{Enter}')

    await expect(dialog.getByRole('button', { name: 'Remove model-a' })).toBeVisible()
    await expect(dialog.getByRole('button', { name: 'Remove model-b' })).toBeVisible()
    // Each chip becomes its own card, and the Save button says how many.
    await expect(dialog.getByRole('button', { name: 'Save (2)' })).toBeVisible()
  },
}

export const NewServiceLoadedCatalog: Story = {
  parameters: {
    tauri: {
      settings: emptySettings,
      commands: { list_remote_models: () => remoteCatalog },
    },
  },
  play: async ({ canvasElement }) => {
    const body = bodyOf(canvasElement)
    const dialog = await openNewDialog(canvasElement)

    await userEvent.type(dialog.getByRole('combobox', { name: 'Model' }), 'typed-model{Enter}')
    // The list loads on its own once the key is present; no "Load models" action is needed.
    await userEvent.type(dialog.getByLabelText('API Key'), 'sk-test')
    await userEvent.click(dialog.getByRole('combobox', { name: 'Model' }))

    // The same field turns into a combobox over the loaded catalog; the typed chip stays.
    await body.findByRole('option', { name: /gpt-oss 20b/i }, { timeout: 2000 })
    await expect(dialog.getByRole('button', { name: 'Remove typed-model' })).toBeVisible()

    const listbox = within(await body.findByRole('listbox'))
    await expect(listbox.getAllByRole('option')).toHaveLength(remoteCatalog.models.length)
    await expect(listbox.getByRole('option', { name: /gpt-oss 20b/i })).toHaveTextContent('Free')

    await userEvent.click(listbox.getByRole('option', { name: /gpt-5 mini/i }))
    await userEvent.click(listbox.getByRole('option', { name: /gpt-5 nano/i }))
    await expect(dialog.getByRole('button', { name: 'Remove gpt-5-mini' })).toBeVisible()
    await expect(dialog.getByRole('button', { name: 'Remove gpt-5-nano' })).toBeVisible()
    await expect(dialog.getByRole('button', { name: 'Save (3)' })).toBeVisible()

    // Un-choosing a row removes its chip again.
    await userEvent.click(listbox.getByRole('option', { name: /gpt-5 nano/i }))
    await waitFor(() => expect(dialog.queryByRole('button', { name: 'Remove gpt-5-nano' })).toBeNull())
  },
}

export const EditServiceDialog: Story = {
  parameters: {
    tauri: {
      settings: settingsFor(profiles, profiles[0].id, 'cloud_api', 'managed'),
      commands: { list_remote_models: () => remoteCatalog },
    },
  },
  play: async ({ canvasElement }) => {
    const body = bodyOf(canvasElement)
    // A card's actions appear on hover or focus, and synthetic pointer events do not trigger :hover, so focus reveals the button.
    const editButton = await within(canvasElement).findByRole('button', { name: `Edit ${profiles[0].model}` })
    editButton.focus()
    await userEvent.click(editButton)
    const dialog = within(await body.findByRole('dialog', { name: /edit ai provider/i }))

    // An existing card holds exactly one model, so the field is plain text: no chips, no extra hint.
    await expect(dialog.getByRole('combobox', { name: 'Model' })).toHaveValue(profiles[0].model)
    await expect(dialog.queryAllByRole('button', { name: /^remove /i })).toHaveLength(0)

    // The catalog loads on its own from the saved key and endpoint.
    const field = await dialog.findByRole('combobox', { name: 'Model' })
    await userEvent.click(field)
    const listbox = within(await body.findByRole('listbox'))
    await listbox.findByRole('option', { name: /gpt-5 nano/i }, { timeout: 2000 })
    await userEvent.click(listbox.getByRole('option', { name: /gpt-5 nano/i }))

    // Picking replaces the text and closes the list.
    await expect(field).toHaveValue('gpt-5-nano')
    await waitFor(() => expect(body.queryByRole('listbox')).toBeNull())
  },
}

export const CompatibleServiceReasoning: Story = {
  parameters: {
    tauri: {
      settings: settingsFor(profiles, compatibleProfile.id, 'cloud_api', 'managed'),
      commands: { list_remote_models: () => remoteCatalog },
    },
  },
  play: async ({ canvasElement }) => {
    const body = bodyOf(canvasElement)
    const editButton = await within(canvasElement).findByRole('button', { name: `Edit ${compatibleProfile.model}` })
    editButton.focus()
    await userEvent.click(editButton)
    const dialog = within(await body.findByRole('dialog', { name: /edit ai provider/i }))

    // A generic compatible endpoint is opt-in: the level is available, but unset sends no field.
    const effort = dialog.getByRole('button', { name: 'Reasoning effort' })
    await expect(effort).toHaveTextContent('Not set')
    await expect(dialog.queryByRole('button', { name: 'Service tier' })).toBeNull()

    await userEvent.click(effort)
    await userEvent.click(await body.findByRole('button', { name: 'minimal' }))
    await expect(effort).toHaveTextContent('minimal')
  },
}

export const ReasoningLevelRejected: Story = {
  parameters: {
    tauri: {
      settings: settingsFor([groqProfile], groqProfile.id, 'cloud_api', 'managed'),
      commands: {
        test_ai_connection: () => ({
          ok: false,
          message: 'sayit_error:connect_failed:API returned 400 [http=400]: reasoning_effort must be one of low, medium, or high',
          elapsed_ms: 0,
        }),
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const testButton = await canvas.findByLabelText(t('ai.testAria', { title: groqProfile.model }))
    testButton.focus()
    await userEvent.click(testButton)

    const message = t('err.provider.reasoningEffortInvalid', { levels: 'low, medium, high' })
    const notice = await canvas.findByText(message)
    await expect(notice).toBeVisible()
    // The dedicated message replaces the generic "isn't working" wrapper.
    await expect(canvas.queryByText(t('ai.msg.modelFailed', {
      model: groqProfile.model,
      message,
    }))).toBeNull()

    // A rejected level is a configuration error, so the card stays red.
    const chip = canvas.getByText(t('ai.status.unavailable'))
    await expect(chip.className).toContain('text-destructive-strong')
  },
}

export const TruncatedReplyWarning: Story = {
  parameters: {
    tauri: {
      settings: settingsFor([truncatedReplyProfile], truncatedReplyProfile.id, 'cloud_api', 'managed'),
    },
  },
  play: async ({ canvasElement }) => {
    const body = bodyOf(canvasElement)
    const canvas = within(canvasElement)

    const chip = await canvas.findByText(t('ai.status.truncated'))
    await expect(chip).toBeVisible()
    await expect(chip.className).toContain('bg-warning/10')
    await expect(chip.className).toContain('text-warning-strong')
    // The connection is alive; the card must not claim the provider is unreachable.
    await expect(canvas.queryByText(t('ai.status.unavailable'))).toBeNull()

    // The short chip keeps the full explanation in its tooltip.
    await userEvent.hover(chip.parentElement as HTMLElement)
    const hint = await body.findByText((content) => content.includes(t('ai.status.verdictTruncated')))
    await expect(hint).toBeVisible()
  },
}

export const KeylessBlankModelTest: Story = {
  parameters: {
    tauri: {
      settings: settingsFor([blankOllamaProfile], blankOllamaProfile.id, 'cloud_api', 'managed'),
      commands: {
        list_remote_models: () => remoteCatalog,
        test_ai_connection: () => ({
          ok: true,
          message: '',
          elapsed_ms: 120,
          detail: 'Elapsed: 120ms\nModel: qwen2.5:7b\nSent: "test"\nReply: OK',
        }),
      },
    },
  },
  play: async ({ canvasElement }) => {
    const body = bodyOf(canvasElement)
    const dialog = await openNewDialog(canvasElement)
    const field = dialog.getByRole('combobox', { name: 'Model' })
    await expect(field).toHaveValue('')

    await userEvent.click(dialog.getByRole('button', { name: t('ai.testConnection') }))
    const chip = await dialog.findByRole('button', { name: t('ai.checkDetails', { latency: '120ms' }) })
    await userEvent.click(chip)
    const details = within(await body.findByRole('dialog', { name: t('ai.checkDetails', { latency: '120ms' }) }))
    await expect(details.getByText(t('ai.msg.ok', {
      model: t('ai.defaultModel'),
      latency: '120ms',
      grade: t('grade.instant'),
    }))).toBeVisible()
    await expect(details.getByText(new RegExp(t('ai.detail.model', { value: t('ai.defaultModel') })))).toBeVisible()

    await userEvent.click(dialog.getByRole('button', { name: t('common.save') }))
    await expect(within(canvasElement).getByText(t('ai.msg.savedOne'))).toBeVisible()
    await expect(body.queryByText(t('ai.msg.savedNoModel'))).toBeNull()
  },
}

export const KeyedBlankModelRequiresModel: Story = {
  parameters: {
    tauri: {
      settings: settingsFor([profiles[0]], profiles[0].id, 'cloud_api', 'managed'),
      commands: {
        list_remote_models: () => remoteCatalog,
        test_ai_connection: () => ({ ok: true, message: '', elapsed_ms: 120, detail: '' }),
      },
    },
  },
  play: async ({ canvasElement }) => {
    const dialog = await openNewDialog(canvasElement)
    await userEvent.type(dialog.getByLabelText('API Key'), 'sk-test')
    await userEvent.click(dialog.getByRole('button', { name: t('ai.testConnection') }))

    await expect(await dialog.findByText(t('ai.err.testNoModel'))).toBeVisible()
  },
}

export const SavedKeylessBlankModelCheck: Story = {
  parameters: {
    tauri: {
      settings: settingsFor([blankOllamaProfile], blankOllamaProfile.id, 'cloud_api', 'managed'),
      commands: {
        list_remote_models: () => remoteCatalog,
        test_ai_connection: () => ({
          ok: true,
          message: '',
          elapsed_ms: 120,
          detail: 'Elapsed: 120ms\nModel: qwen2.5:7b\nSent: "test"\nReply: OK',
        }),
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const testButton = await canvas.findByLabelText(t('ai.testAria', {
      title: t('aiProvider.noModel'),
    }))
    testButton.focus()
    await userEvent.click(testButton)

    const notice = await canvas.findByText(t('ai.msg.ok', {
      model: t('ai.defaultModel'),
      latency: '120ms',
      grade: t('grade.instant'),
    }))
    const feedback = notice.closest('[role="status"]') as HTMLElement
    await expect(within(feedback).getByText(
      new RegExp(t('ai.detail.model', { value: t('ai.defaultModel') })),
    )).toBeVisible()
  },
}

export const NewOpenRouterServiceRecommended: Story = {
  parameters: {
    tauri: { settings: settingsFor([openRouterProfile], openRouterProfile.id, 'cloud_api', 'managed') },
  },
  play: async ({ canvasElement }) => {
    const body = bodyOf(canvasElement)
    // "New" starts from the active card's provider, so OpenRouter's curated models are offered right away.
    const dialog = await openNewDialog(canvasElement)

    // Before a key is entered the panel still explains the list and pins the curated picks.
    await userEvent.click(dialog.getByRole('combobox', { name: 'Model' }))
    const section = within(await body.findByRole('group', { name: 'Recommended' }))
    await expect(section.getByRole('option', { name: /deepseek\/deepseek-v4\.1-flash-1017/ })).toBeVisible()
    await expect(body.getByText('Add a key to see all models.')).toBeVisible()
    await userEvent.click(section.getByRole('option', { name: /anthropic\/claude-haiku-5\.5/ }))

    await expect(dialog.getByRole('button', { name: 'Remove anthropic/claude-haiku-5.5' })).toBeVisible()
    await expect(section.getByRole('option', { name: /anthropic\/claude-haiku-5\.5/ })).toHaveAttribute('aria-selected', 'true')
  },
}
