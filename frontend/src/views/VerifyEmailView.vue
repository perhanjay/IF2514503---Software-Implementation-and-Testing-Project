<script setup>
import { ref, onMounted, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import axios from 'axios'
import {
  ArrowLeft,
  ArrowRight,
  AlertTriangle,
  CheckCircle2,
  Loader2,
  MailCheck
} from 'lucide-vue-next'
import { useAuthStore } from '../stores/auth'

const route = useRoute()
const router = useRouter()
const authStore = useAuthStore()

const status = ref('verifying') // 'verifying' | 'success' | 'error'
const statusMessage = ref('Memverifikasi token email dan mengaktifkan kuota 5 token studio Anda...')
const errorMsg = ref('')

async function claimVerificationToken(rawToken) {
  const token = typeof rawToken === 'string' ? rawToken.trim() : ''
  errorMsg.value = ''

  if (!token) {
    status.value = 'error'
    errorMsg.value = 'Token verifikasi tidak ditemukan pada tautan atau tautan tidak lengkap.'
    return
  }

  status.value = 'verifying'
  statusMessage.value = 'Memverifikasi token email dan mengaktifkan kuota 5 token studio Anda...'

  try {
    const res = await axios.post('/api/v1/auth/verify-email', { token })
    authStore.setAuth(
      res.data.user,
      res.data.token,
      res.data.wallet?.balance ?? 5
    )
    status.value = 'success'
    statusMessage.value =
      res.data.message || 'Email berhasil diverifikasi. Mengalihkan ke Studio Dashboard...'
    await router.push(res.data.user?.role === 'ADMIN' ? '/admin/users' : '/dashboard')
  } catch (err) {
    status.value = 'error'
    errorMsg.value =
      err.response?.data?.error || 'Token verifikasi tidak valid atau telah kedaluwarsa'
  }
}

onMounted(() => {
  claimVerificationToken(route.query?.token)
})

watch(
  () => route.query?.token,
  (nextToken, prevToken) => {
    if (nextToken !== prevToken) {
      claimVerificationToken(nextToken)
    }
  }
)
</script>

<template>
  <div class="min-h-screen notebook-paper relative overflow-x-clip text-[#111111] flex flex-col justify-center items-center px-4 py-8 sm:p-6 selection:bg-[#ff82c2] selection:text-[#111111] font-sans">
    <div aria-hidden="true" class="pointer-events-none fixed -top-24 -left-24 w-[420px] h-[420px] rounded-full bg-[#20afff]/14 blur-[110px]"></div>
    <div aria-hidden="true" class="pointer-events-none fixed top-[35%] -right-28 w-[420px] h-[420px] rounded-full bg-[#ffda40]/16 blur-[120px]"></div>

    <div class="relative z-10 w-full max-w-md space-y-5">
      <nav aria-label="Navigasi Verifikasi Email" class="flex flex-wrap items-center justify-between gap-2.5">
        <router-link
          to="/"
          class="btn-keycap btn-keycap-mini btn-keycap-white px-3 py-1.5 text-xs"
        >
          <ArrowLeft class="w-3.5 h-3.5" :stroke-width="2.2" />
          <span>Kembali ke Beranda</span>
        </router-link>

        <router-link
          to="/login"
          class="btn-keycap btn-keycap-mini btn-keycap-yellow px-3 py-1.5 text-xs"
        >
          <span>Masuk</span>
          <ArrowRight class="w-3.5 h-3.5" :stroke-width="2.2" />
        </router-link>
      </nav>

      <main class="rounded-[18px] border-2 border-[#111111] bg-white/95 backdrop-blur-md shadow-[3px_4px_0_#111111] p-6 sm:p-9 space-y-6">
        <div class="text-center space-y-3">
          <div class="w-12 h-12 rounded-[12px] border-2 border-[#111111] bg-[#ffda40] shadow-[2px_3px_0_#111111] text-[#111111] flex items-center justify-center mx-auto">
            <MailCheck class="w-5 h-5" :stroke-width="2.2" />
          </div>
          <h1 class="font-editorial text-2xl font-bold text-[#111111] tracking-[-0.025em]">
            Verifikasi Email Akun
          </h1>
        </div>

        <div
          v-if="status === 'verifying'"
          role="status"
          class="rounded-[14px] border-[1.5px] border-[#111111] bg-[#f5f3eb] text-[#111111] p-4 flex items-center gap-3 text-xs sm:text-sm font-medium"
        >
          <Loader2 class="w-5 h-5 animate-spin shrink-0 text-[#111111]" :stroke-width="2.2" />
          <span class="leading-relaxed">{{ statusMessage }}</span>
        </div>

        <div
          v-else-if="status === 'success'"
          role="status"
          class="rounded-[14px] border-[1.5px] border-[#111111] bg-[#d8f3dc] text-[#111111] p-4 flex items-start gap-3 text-xs sm:text-sm font-medium"
        >
          <CheckCircle2 class="w-5 h-5 text-emerald-800 shrink-0 mt-0.5" :stroke-width="2.2" />
          <span class="leading-relaxed">{{ statusMessage }}</span>
        </div>

        <div v-else class="space-y-4">
          <div
            role="alert"
            class="rounded-[14px] border-[1.5px] border-[#111111] bg-[#ffcae6]/55 text-[#111111] p-4 flex items-start gap-3 text-xs sm:text-sm font-medium"
          >
            <AlertTriangle class="w-5 h-5 text-rose-700 shrink-0 mt-0.5" :stroke-width="2.2" />
            <div class="leading-relaxed">{{ errorMsg }}</div>
          </div>

          <div class="flex flex-col sm:flex-row gap-2.5">
            <router-link
              to="/register"
              class="btn-keycap btn-keycap-blue py-3 px-4 text-xs flex-1 justify-center"
            >
              Daftar Ulang
            </router-link>
            <router-link
              to="/login"
              class="btn-keycap btn-keycap-white py-3 px-4 text-xs flex-1 justify-center"
            >
              Ke Halaman Masuk
            </router-link>
          </div>
        </div>
      </main>
    </div>
  </div>
</template>
