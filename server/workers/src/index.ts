import { AsrProviderError } from './asr'
import { sendBudgetAlert } from './budget-alert'
import { getConfig, type WorkerConfig, type WorkerEnv } from './config'
import { jsonResponse, optionsResponse } from './cors'
import { hashQuotaValue, normalizeQuotaIp } from './hash'
import { writeLog } from './logger'
import { getAsrProviderDefinition } from './providers'
import { TranscribeSession, type SessionDependencies } from './session'
import { UsageGuard, type ChargeDecision, type ChargeInput } from './usage-guard'

export interface RouterOverrides {
  config?: WorkerConfig
  fetchImpl?: typeof fetch
  alertFetch?: typeof fetch
  now?: () => number
  transcribe?: SessionDependencies['transcribe']
  charge?: SessionDependencies['charge']
  hash?: SessionDependencies['hash']
  limiter?: { limit(input: { key: string }): Promise<{ success: boolean }> }
}

export function healthzPayload(config: WorkerConfig): Record<string, unknown> {
  if (config.serverDisabled || !config.asrReady) {
    return {
      status: 'ok',
      asr: false,
      asr_engine: null,
      asr_model: null,
      llm: false,
    }
  }

  return {
    status: 'ok',
    asr: true,
    asr_engine: config.asrEngine,
    asr_model: config.asrModel,
    llm: false,
  }
}

function connectionId(): string {
  return crypto.randomUUID().replaceAll('-', '').slice(0, 8)
}

function clientIp(request: Request): string {
  return request.headers.get('CF-Connecting-IP')?.trim() || 'unknown'
}

function defaultHash(config: WorkerConfig): SessionDependencies['hash'] {
  return (kind, value) => hashQuotaValue(
    config.quotaHashSalt,
    kind,
    kind === 'ip' ? normalizeQuotaIp(value) : value,
  )
}

function defaultCharge(env: WorkerEnv): SessionDependencies['charge'] {
  return async (input: ChargeInput): Promise<ChargeDecision> => {
    const stub = env.USAGE_GUARD.getByName('global')
    return stub.charge({
      ipHash: input.ipHash,
      deviceHash: input.deviceHash,
      seconds: input.seconds,
    })
  }
}

function withBudgetAlert(
  charge: SessionDependencies['charge'],
  config: WorkerConfig,
  ctx: ExecutionContext,
  alertFetch: typeof fetch | undefined,
): SessionDependencies['charge'] {
  return async (input: ChargeInput): Promise<ChargeDecision> => {
    const decision = await charge(input)
    if (decision.budgetExhausted !== undefined) {
      ctx.waitUntil(sendBudgetAlert(
        config.telegramAlert,
        decision.budgetExhausted,
        config.alertTimeZone,
        alertFetch,
      ))
    }
    return decision
  }
}

export async function handleRequest(
  request: Request,
  env: WorkerEnv,
  ctx: ExecutionContext,
  overrides: RouterOverrides = {},
): Promise<Response> {
  const url = new URL(request.url)
  if (request.method === 'OPTIONS') return optionsResponse()

  const config = overrides.config ?? getConfig(env)
  if (url.pathname === '/healthz' && request.method === 'GET') {
    return jsonResponse(healthzPayload(config), 200, { 'Cache-Control': 'no-store' })
  }

  if (url.pathname === '/api/notice' && request.method === 'GET') {
    return jsonResponse(config.notice ?? {}, 200, { 'Cache-Control': 'no-store' })
  }

  if (url.pathname === '/ws/transcribe') {
    if (request.method !== 'GET' || request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return jsonResponse({ error: 'upgrade_required' }, 426)
    }

    if (url.searchParams.get('c') !== 'sayit' || url.searchParams.get('v') !== '1') {
      return jsonResponse({ error: 'client_marker_required' }, 403)
    }

    const limiter = overrides.limiter ?? env.ASR_CONNECT_LIMITER
    if (limiter === undefined || limiter === null) {
      writeLog('warn', { event: 'rate_limiter_error', error: 'missing_binding' })
    } else {
      try {
        const result = await limiter.limit({ key: normalizeQuotaIp(clientIp(request)) })
        if (result.success === false) return jsonResponse({ error: 'rate_limited' }, 429)
      } catch {
        writeLog('warn', { event: 'rate_limiter_error', error: 'exception' })
      }
    }

    const pair = new WebSocketPair()
    const client = pair[0]
    const server = pair[1]
    server.binaryType = 'arraybuffer'
    server.accept()

    const clientConnectionId = connectionId()
    const providerDefinition = getAsrProviderDefinition(config.asrProviderId)
    const provider = providerDefinition?.create({
      apiKey: config.asrApiKey,
      mipOptOut: config.deepgramMipOptOut,
      fetchImpl: overrides.fetchImpl,
    }) ?? null
    const session = new TranscribeSession({
      socket: server,
      connectionId: clientConnectionId,
      clientIp: clientIp(request),
      config,
      transcribe: overrides.transcribe ?? ((input) => provider
        ? provider.transcribe(input)
        : Promise.reject(new AsrProviderError('config'))),
      charge: withBudgetAlert(
        overrides.charge ?? defaultCharge(env),
        config,
        ctx,
        overrides.alertFetch,
      ),
      hash: overrides.hash ?? defaultHash(config),
      waitUntil: (promise) => ctx.waitUntil(promise),
      now: overrides.now,
    })

    server.addEventListener('message', (event) => {
      if (typeof event.data === 'string') {
        session.handleMessage(event.data)
      } else if (event.data instanceof ArrayBuffer) {
        session.handleMessage(event.data)
      }
    })
    server.addEventListener('close', () => session.handleClose())
    server.addEventListener('error', () => session.handleClose())

    writeLog('info', { event: 'ws_accepted', connection_id: clientConnectionId })
    return new Response(null, { status: 101, webSocket: client })
  }

  return jsonResponse({ error: 'not_found' }, 404)
}

const worker = {
  fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> {
    return handleRequest(request, env, ctx)
  },
}

export default worker satisfies ExportedHandler<WorkerEnv>
export { UsageGuard }
