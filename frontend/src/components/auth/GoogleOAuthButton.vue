<script setup>
import { ref, onMounted } from 'vue'
import axios from 'axios'

defineProps({
  label: {
    type: String,
    default: 'Masuk dengan Google'
  }
})

const googleEnabled = ref(false)

onMounted(async () => {
  try {
    const res = await axios.get('/api/v1/auth/providers')
    googleEnabled.value = Boolean(res?.data?.googleEnabled)
  } catch {
    googleEnabled.value = false
  }
})
</script>

<template>
  <div v-if="googleEnabled" class="mt-4 space-y-4">
    <div class="flex items-center gap-3 text-[11px] font-semibold uppercase tracking-wider text-[#60605e]">
      <span class="h-px flex-1 bg-[#111111]/12"></span>
      <span>atau</span>
      <span class="h-px flex-1 bg-[#111111]/12"></span>
    </div>

    <a
      href="/api/v1/auth/google"
      class="w-full btn-keycap btn-keycap-white py-3 px-5 text-sm inline-flex items-center justify-center gap-2.5"
    >
      <svg aria-hidden="true" class="w-4 h-4 shrink-0" viewBox="0 0 24 24">
        <path
          fill="#EA4335"
          d="M12 10.2v3.9h5.4c-.2 1.3-1.5 3.9-5.4 3.9-3.3 0-6-2.7-6-6s2.7-6 6-6c1.9 0 3.1.8 3.8 1.5l2.6-2.5C16.7 3.5 14.6 2.6 12 2.6 6.8 2.6 2.6 6.8 2.6 12s4.2 9.4 9.4 9.4c5.4 0 9-3.8 9-9.1 0-.6-.1-1.1-.2-1.6H12z"
        />
        <path
          fill="#34A853"
          d="M3.7 7.4l3.2 2.3C7.8 7.5 9.7 6 12 6c1.9 0 3.1.8 3.8 1.5l2.6-2.5C16.7 3.5 14.6 2.6 12 2.6 8.3 2.6 5.2 4.7 3.7 7.4z"
        />
        <path
          fill="#4A90E2"
          d="M12 21.4c2.6 0 4.8-.9 6.4-2.4l-3-2.4c-.8.6-1.9 1-3.4 1-2.6 0-4.9-1.8-5.7-4.2l-3.2 2.4c1.6 3.3 4.9 5.6 8.9 5.6z"
        />
        <path
          fill="#FBBC05"
          d="M6.3 13.4c-.2-.6-.3-1.2-.3-1.9s.1-1.3.3-1.9L3.1 7.2C2.4 8.6 2 10.2 2 11.9s.4 3.3 1.1 4.7l3.2-2.4z"
        />
      </svg>
      <span>{{ label }}</span>
    </a>
  </div>
</template>
