const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
}

export function withCors(headers?: HeadersInit): Headers {
  const result = new Headers(headers)
  for (const [name, value] of Object.entries(CORS_HEADERS)) {
    result.set(name, value)
  }
  return result
}

export function jsonResponse(
  value: unknown,
  status = 200,
  headers?: HeadersInit,
): Response {
  const responseHeaders = withCors(headers)
  responseHeaders.set('Content-Type', 'application/json; charset=utf-8')
  return new Response(JSON.stringify(value), {
    status,
    headers: responseHeaders,
  })
}

export function optionsResponse(): Response {
  return new Response(null, {
    status: 204,
    headers: withCors(),
  })
}
