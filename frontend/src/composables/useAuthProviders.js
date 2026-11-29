import { ref, onMounted } from 'vue'
import axios from 'axios'

const DEFAULT_PROVIDERS = {
  googleEnabled: false,
  turnstileEnabled: false,
  turnstileSiteKey: null
}

let inFlightRequest = null

function normalizeProviders(data) {
  const siteKey = typeof data?.turnstileSiteKey === 'string' ? data.turnstileSiteKey.trim() : ''
  const turnstileEnabled = Boolean(data?.turnstileEnabled && siteKey)
  return {
    googleEnabled: Boolean(data?.googleEnabled),
    turnstileEnabled,
    turnstileSiteKey: turnstileEnabled ? siteKey : null
  }
}

/**
 * Fetches auth provider capabilities while deduplicating concurrent requests.
 */
export async function loadAuthProviders() {
  if (!inFlightRequest) {
    inFlightRequest = axios
      .get('/api/v1/auth/providers')
      .then((res) => normalizeProviders(res?.data))
      .catch(() => ({ ...DEFAULT_PROVIDERS }))
      .finally(() => {
        inFlightRequest = null
      })
  }
  return inFlightRequest
}

/**
 * Vue composable exposing public Google OAuth and Cloudflare Turnstile readiness.
 */
export function useAuthProviders() {
  const googleEnabled = ref(false)
  const turnstileEnabled = ref(false)
  const turnstileSiteKey = ref(null)
  const providersLoaded = ref(false)

  async function refreshProviders() {
    const resolved = await loadAuthProviders()
    googleEnabled.value = resolved.googleEnabled
    turnstileEnabled.value = resolved.turnstileEnabled
    turnstileSiteKey.value = resolved.turnstileSiteKey
    providersLoaded.value = true
    return resolved
  }

  onMounted(() => {
    refreshProviders()
  })

  return {
    googleEnabled,
    turnstileEnabled,
    turnstileSiteKey,
    providersLoaded,
    refreshProviders
  }
}
