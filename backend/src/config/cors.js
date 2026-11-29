const DEV_DEFAULT_ORIGINS = [
  'http://localhost:5173',
  'http://localhost:5174',
  'http://127.0.0.1:5173',
  'http://127.0.0.1:5174'
];

function tryNormalizeOrigin(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Resolves the allowlist of permitted browser CORS origins from environment settings.
 */
export function resolveAllowedOrigins() {
  const allowed = new Set();
  const rawSources = [
    ...(process.env.ALLOWED_ORIGINS || '').split(','),
    process.env.CLIENT_URL || '',
    process.env.APP_BASE_URL || ''
  ];

  for (const candidate of rawSources) {
    const normalized = tryNormalizeOrigin(candidate);
    if (normalized) {
      allowed.add(normalized);
    }
  }

  if (process.env.NODE_ENV !== 'production') {
    for (const devOrigin of DEV_DEFAULT_ORIGINS) {
      allowed.add(devOrigin);
    }
  }

  return allowed;
}

/**
 * Express / Socket.IO origin validator that denies unapproved origins without emitting wildcard headers.
 */
export function createCorsOriginValidator() {
  return (origin, callback) => {
    if (!origin) {
      return callback(null, true);
    }

    const allowedOrigins = resolveAllowedOrigins();
    return callback(null, allowedOrigins.has(origin));
  };
}

export function createCorsOptions() {
  return {
    origin: createCorsOriginValidator(),
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']
  };
}
