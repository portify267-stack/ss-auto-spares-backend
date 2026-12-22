const SECURITY_HEADERS: Record<string, string> = {
  'Cache-Control': 'no-store',
  Pragma: 'no-cache',
  'X-Content-Type-Options': 'nosniff',
};

export function resolveAllowedOrigin(requestOrigin: string | null, allowedOriginsEnv?: string): string {
  if (!allowedOriginsEnv || allowedOriginsEnv.trim() === '') {
    return requestOrigin ?? '*';
  }

  const allowed = allowedOriginsEnv
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

  if (requestOrigin && allowed.includes(requestOrigin)) {
    return requestOrigin;
  }

  return allowed[0] ?? 'null';
}

export function buildCorsHeaders(requestOrigin: string | null, allowedOriginsEnv?: string): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': resolveAllowedOrigin(requestOrigin, allowedOriginsEnv),
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    Vary: 'Origin',
    ...SECURITY_HEADERS,
  };
}

export function jsonResponse(
  body: unknown,
  status: number,
  requestOrigin: string | null,
  allowedOriginsEnv?: string
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...buildCorsHeaders(requestOrigin, allowedOriginsEnv),
    },
  });
}
