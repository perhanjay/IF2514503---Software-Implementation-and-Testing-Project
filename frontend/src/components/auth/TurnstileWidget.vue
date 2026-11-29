<script setup>
import { ref, watch, onMounted, onBeforeUnmount } from 'vue'

const TURNSTILE_SCRIPT_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'

let scriptPromise = null

function hasRenderableTurnstile() {
  return Boolean(
    typeof window !== 'undefined' &&
      window.turnstile &&
      typeof window.turnstile.render === 'function'
  )
}

function loadTurnstileScript() {
  if (typeof window === 'undefined') {
    return Promise.reject(new Error('Window unavailable'))
  }
  if (hasRenderableTurnstile()) {
    scriptPromise = null
    return Promise.resolve(window.turnstile)
  }
  if (!scriptPromise) {
    scriptPromise = new Promise((resolve, reject) => {
      let script = document.querySelector('script[data-polaris-turnstile="true"]')
      if (script && script.dataset.polarisTurnstileLoaded === 'true') {
        script.remove()
        script = null
      }

      const handleSuccess = () => {
        if (script) script.dataset.polarisTurnstileLoaded = 'true'
        if (hasRenderableTurnstile()) {
          scriptPromise = null
          resolve(window.turnstile)
          return
        }
        script?.remove()
        scriptPromise = null
        reject(new Error('Skrip Cloudflare Turnstile tidak valid'))
      }

      const handleError = () => {
        script?.remove()
        scriptPromise = null
        reject(new Error('Gagal memuat skrip Cloudflare Turnstile'))
      }

      if (script) {
        script.addEventListener('load', handleSuccess, { once: true })
        script.addEventListener('error', handleError, { once: true })
        return
      }

      script = document.createElement('script')
      script.src = TURNSTILE_SCRIPT_SRC
      script.async = true
      script.defer = true
      script.dataset.polarisTurnstile = 'true'
      script.addEventListener('load', handleSuccess, { once: true })
      script.addEventListener('error', handleError, { once: true })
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
let renderSeq = 0

function clearWidget() {
  if (widgetId != null && window.turnstile && typeof window.turnstile.remove === 'function') {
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
  const seq = ++renderSeq
  loadError.value = ''
  clearWidget()
  emit('update:modelValue', '')

  try {
    const turnstile = await loadTurnstileScript()
    if (
      unmounted ||
      seq !== renderSeq ||
      !containerRef.value ||
      !turnstile ||
      typeof turnstile.render !== 'function'
    ) {
      return
    }
    clearWidget()
    const renderedId = turnstile.render(containerRef.value, {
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
    widgetId = renderedId ?? null
  } catch {
    if (!unmounted && seq === renderSeq) {
      loadError.value = 'Widget verifikasi keamanan gagal dimuat. Periksa koneksi Anda lalu muat ulang.'
      emit('error', 'script-load-failed')
    }
  }
}

function reset() {
  emit('update:modelValue', '')
  if (widgetId != null && window.turnstile && typeof window.turnstile.reset === 'function') {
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
  renderSeq += 1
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
