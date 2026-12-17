// This fixed key is for local development and tests only. Production rejects it.
const DEVELOPMENT_JWT_SECRET = 'super_secret_polaris_jwt_key_2026_ippl'

/** Read the signing key and require a non-default key in production. */
export function getJwtSecret() {
  const configuredSecret = process.env.JWT_SECRET?.trim()

  if (process.env.NODE_ENV === 'production') {
    if (!configuredSecret || configuredSecret === DEVELOPMENT_JWT_SECRET) {
      const error = new Error('A unique JWT_SECRET must be configured in production')
      error.code = 'JWT_SECRET_MISCONFIGURED'
      throw error
    }

    return configuredSecret
  }

  return configuredSecret || DEVELOPMENT_JWT_SECRET
}
