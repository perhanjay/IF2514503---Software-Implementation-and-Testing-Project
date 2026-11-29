<script setup>
import { ref, watch, onMounted, onBeforeUnmount } from 'vue'

const TURNSTILE_SCRIPT_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'

let scriptPromise = null

function loadTurnstileScript() {
  if (typeof window === 'undefined') {
    return Promise.reject(new Error('Window unavailable'))
  }
  if (window.turnstile && typeof window.turnstile.render === 'function') {
    return Promise.resolve(window.turnstile)
  }
  if (!scriptPromise) {
    scriptPromise = new Promise((resolve, reject) => {
      const existing = document.querySelector('script[data-polaris-turnstile="true"]')
      if (existing) {
        existing.addEventListener('load', () => resolve(window.turnstile), { once: true })
        existing.addEventListener('error', () => {
          scriptPromise = null
          reject(new Error('Gagal memuat skrip Cloudflare Turnstile'))
        }, { once: true })
        return
      }

      const script = document.createElement('script')
      script.src = TURNSTILE_SCRIPT_SRC
      script.async = true
      script.defer = true
      script.dataset.polarisTurnstile = 'true'
      script.onload = () => resolve(window.turnstile)
      script.onerror = () => {
        script.remove()
        scriptPromise = null
        reject(new Error('Gagal memuat skrip Cloudflare Turnstile'))
      }
      document.head.appendChild(script)
    })
  }
  return scriptPromise
}

const props = defineProps({
  siteKey: {
    type: String,
    required: true
  },
  action: {
    type: String,
    default: ''
  },
  modelValue: {
    type: String,
    default: ''
  }
})

const emit = defineEmits(['update:modelValue', 'ready', 'expired', 'error'])

const containerRef = ref(null)
const loadError = ref('')
let widgetId = null
let unmounted = false

function clearWidget() {
  if (widgetId !== null && window.turnstile && typeof window.turnstile.remove === 'function') {
    try {
      window.turnstile.remove(widgetId)
    } catch {
      // Ignore already-disposed DOM widget instances
    }
  }
  widgetId = null
}

async function renderWidget() {
  if (unmounted || !props.siteKey || !containerRef.value) return
  loadError.value = ''
  clearWidget()
  emit('update:modelValue', '')

  try {
    const turnstile = await loadTurnstileScript()
    if (unmounted || !containerRef.value || !turnstile || typeof turnstile.render !== 'function') {
      return
    }
    widgetId = turnstile.render(containerRef.value, {
      sitekey: props.siteKey,
      action: props.action || undefined,
      theme: 'light',
      appearance: 'always',
      size: 'flexible',
      callback: (token) => {
        loadError.value = ''
        emit('update:modelValue', typeof token === 'string' ? token : '')
        emit('ready', token)
      },
      'expired-callback': () => {
        emit('update:modelValue', '')
        emit('expired')
      },
      'error-callback': (code) => {
        emit('update:modelValue', '')
        emit('error', code)
      }
    })
  } catch {
    if (!unmounted) {
      loadError.value = 'Widget verifikasi keamanan gagal dimuat. Periksa koneksi Anda lalu muat ulang.'
      emit('error', 'script-load-failed')
    }
  }
}

function reset() {
  emit('update:modelValue', '')
  if (widgetId !== null && window.turnstile && typeof window.turnstile.reset === 'function') {
    try {
      window.turnstile.reset(widgetId)
    } catch {
      renderWidget()
    }
  }
}

defineExpose({ reset })

onMounted(() => {
  renderWidget()
})

watch(
  () => [props.siteKey, props.action],
  ([nextKey, nextAction], [prevKey, prevAction]) => {
    if (nextKey && (nextKey !== prevKey || nextAction !== prevAction)) {
      renderWidget()
    }
  }
)

onBeforeUnmount(() => {
  unmounted = true
  emit('update:modelValue', '')
  clearWidget()
})
</script>

<template>
  <div class="space-y-1.5">
    <div ref="containerRef" class="min-h-[65px] w-full"></div>
    <p v-if="loadError" role="status" class="text-[11px] font-medium text-[#dc2626]">
      {{ loadError }}
    </p>
  </div>
</template>
