<script setup>
import { ref, onUnmounted } from 'vue'
import { useRouter } from 'vue-router'
import axios from 'axios'
import {
  ArrowLeft,
  ArrowRight,
  AlertTriangle,
  CheckCircle2,
  Eye,
  EyeOff,
  Loader2,
  Mail,
  RefreshCw,
  UserPlus
} from 'lucide-vue-next'
import { useAuthStore } from '../stores/auth'
import GoogleOAuthButton from '../components/auth/GoogleOAuthButton.vue'
import TurnstileWidget from '../components/auth/TurnstileWidget.vue'
import { useAuthProviders } from '../composables/useAuthProviders'

const router = useRouter()
const authStore = useAuthStore()

const name = ref('')
const email = ref('')
const password = ref('')
const showPassword = ref(false)
const errorMsg = ref('')
const loading = ref(false)
const { turnstileEnabled, turnstileSiteKey, refreshProviders } = useAuthProviders()
const registerTurnstileToken = ref('')
const registerTurnstileRef = ref(null)
const resendTurnstileToken = ref('')
const resendTurnstileRef = ref(null)

const pendingVerificationEmail = ref('')
const verificationMessage = ref('')
const resendLoading = ref(false)
const resendError = ref('')
const resendSuccess = ref('')
const resendCooldownSeconds = ref(0)
let cooldownInterval = null

function clearCooldownTimer() {
  if (cooldownInterval) {
    clearInterval(cooldownInterval)
    cooldownInterval = null
  }
}

function startCooldown(seconds = 60) {
  clearCooldownTimer()
  resendCooldownSeconds.value = Math.max(1, Math.ceil(Number(seconds) || 60))
  cooldownInterval = setInterval(() => {
    if (resendCooldownSeconds.value <= 1) {
      resendCooldownSeconds.value = 0
      clearCooldownTimer()
    } else {
      resendCooldownSeconds.value -= 1
    }
  }, 1000)
}

onUnmounted(() => {
  clearCooldownTimer()
})

async function handleRegister() {
  errorMsg.value = ''
  resendError.value = ''
  resendSuccess.value = ''
  if (turnstileEnabled.value && !registerTurnstileToken.value) {
    errorMsg.value = 'Selesaikan verifikasi keamanan terlebih dahulu'
    return
  }
  loading.value = true
  try {
    const res = await axios.post('/api/v1/auth/register', {
      name: name.value,
      email: email.value,
      password: password.value,
      ...(turnstileEnabled.value ? { turnstileToken: registerTurnstileToken.value } : {})
    })
    if (res.status === 202 || res.data?.requiresVerification) {
      pendingVerificationEmail.value = res.data.email || email.value.trim().toLowerCase()
      verificationMessage.value =
        res.data.message ||
        'Tautan verifikasi telah dikirim ke email Anda. Silakan periksa kotak masuk untuk mengaktifkan akun.'
      return
    }
  } catch (err) {
    if (err.response?.data?.code === 'turnstile_missing') {
      await refreshProviders()
    }
    errorMsg.value = err.response?.data?.error || 'Gagal mendaftar akun baru'
  } finally {
    loading.value = false
    registerTurnstileRef.value?.reset()
  }
}

async function handleResendVerification() {
  if (!pendingVerificationEmail.value || resendCooldownSeconds.value > 0) return
  resendError.value = ''
  resendSuccess.value = ''
  if (turnstileEnabled.value && !resendTurnstileToken.value) {
    resendError.value = 'Selesaikan verifikasi keamanan terlebih dahulu'
    return
  }
  resendLoading.value = true
  try {
    const res = await axios.post('/api/v1/auth/resend-verification', {
      email: pendingVerificationEmail.value,
      ...(turnstileEnabled.value ? { turnstileToken: resendTurnstileToken.value } : {})
    })
    resendSuccess.value = res.data?.message || 'Tautan verifikasi baru telah dikirim ke email Anda.'
    startCooldown(60)
  } catch (err) {
    if (err.response?.data?.code === 'turnstile_missing') {
      await refreshProviders()
    }
    if (err.response?.status === 429) {
      const waitSeconds = err.response?.data?.retryAfterSeconds || 60
      resendError.value =
        err.response?.data?.error ||
        `Mohon tunggu ${waitSeconds} detik sebelum mengirim ulang email verifikasi.`
      startCooldown(waitSeconds)
    } else {
      resendError.value = err.response?.data?.error || 'Gagal mengirim ulang email verifikasi'
    }
  } finally {
    resendLoading.value = false
    resendTurnstileRef.value?.reset()
  }
}

function resetPendingState() {
  pendingVerificationEmail.value = ''
  verificationMessage.value = ''
  resendError.value = ''
  resendSuccess.value = ''
  resendCooldownSeconds.value = 0
  clearCooldownTimer()
}
</script>

<template>
  <div class="min-h-screen notebook-paper relative overflow-x-clip text-[#111111] flex flex-col justify-center items-center px-4 py-8 sm:p-6 selection:bg-[#ff82c2] selection:text-[#111111] font-sans">
    <!-- Ambient Pastel Halos -->
    <div aria-hidden="true" class="pointer-events-none fixed -top-24 -left-24 w-[420px] h-[420px] rounded-full bg-[#20afff]/14 blur-[110px]"></div>
    <div aria-hidden="true" class="pointer-events-none fixed top-[35%] -right-28 w-[420px] h-[420px] rounded-full bg-[#ffda40]/16 blur-[120px]"></div>
    <div aria-hidden="true" class="pointer-events-none fixed -bottom-28 left-[18%] w-[380px] h-[380px] rounded-full bg-[#ff82c2]/12 blur-[120px]"></div>

    <div class="relative z-10 w-full max-w-md space-y-5">
      <!-- Top Studio Navigation -->
      <nav aria-label="Navigasi Autentikasi" class="flex flex-wrap items-center justify-between gap-2.5">
        <router-link
          to="/"
          class="btn-keycap btn-keycap-mini btn-keycap-white px-3 py-1.5 text-xs"
        >
          <ArrowLeft class="w-3.5 h-3.5" :stroke-width="2.2" />
          <span>Kembali ke Beranda</span>
        </router-link>

        <router-link
          to="/dashboard"
          class="btn-keycap btn-keycap-mini btn-keycap-yellow px-3 py-1.5 text-xs"
        >
          <span>Studio Instan</span>
          <ArrowRight class="w-3.5 h-3.5" :stroke-width="2.2" />
        </router-link>
      </nav>

      <!-- Main Studio Register Card -->
      <main class="rounded-[18px] border-2 border-[#111111] bg-white/95 backdrop-blur-md shadow-[3px_4px_0_#111111] p-6 sm:p-9">
        <div class="text-center mb-7">
          <router-link to="/" class="inline-block group focus-visible:outline-2 focus-visible:outline-[#111111] focus-visible:outline-offset-4 rounded-[12px]">
            <div class="w-11 h-11 rounded-[12px] border-2 border-[#111111] bg-[#ffda40] shadow-[2px_3px_0_#111111] text-[#111111] flex items-center justify-center font-editorial font-bold text-xl mx-auto mb-3.5 transition-transform group-hover:-translate-y-0.5">
              <span>P</span>
            </div>
          </router-link>
          <h1 class="font-editorial text-2xl sm:text-3xl font-bold text-[#111111] tracking-[-0.025em]">
            Daftar Akun Baru
          </h1>
          <p class="text-xs sm:text-sm text-[#60605e] mt-1.5">
            Dapatkan kuota 5 token awal untuk verifikasi fasa &amp; perbaikan stem audio
          </p>
        </div>

        <!-- Check-Inbox Pending Verification State -->
        <section v-if="pendingVerificationEmail" aria-live="polite" class="space-y-5">
          <div class="rounded-[14px] border-[1.5px] border-[#111111] bg-[#f5f3eb] p-5 space-y-3">
            <div class="flex items-start gap-3">
              <span class="w-9 h-9 rounded-[10px] border-[1.5px] border-[#111111] bg-[#d8f3dc] flex items-center justify-center shrink-0">
                <Mail class="w-4 h-4 text-[#111111]" :stroke-width="2.2" />
              </span>
              <div class="space-y-1">
                <h2 class="font-editorial font-bold text-base text-[#111111]">
                  Periksa Kotak Masuk Email Anda
                </h2>
                <p class="text-xs text-[#60605e] leading-relaxed">
                  {{ verificationMessage }}
                </p>
              </div>
            </div>

            <div class="rounded-[10px] border border-[#111111]/20 bg-white px-3.5 py-2.5 text-xs font-semibold text-[#111111] break-all">
              {{ pendingVerificationEmail }}
            </div>

            <p class="text-[11px] text-[#60605e] leading-relaxed">
              Tautan verifikasi berlaku selama <strong class="text-[#111111]">60 menit</strong>. Setelah diklik, akun dan kuota 5 token awal Anda akan langsung aktif.
            </p>
          </div>

          <div
            v-if="resendError"
            role="alert"
            class="rounded-[12px] border-[1.5px] border-[#111111] bg-[#ffcae6]/55 text-[#111111] text-xs px-4 py-3 flex items-start gap-2.5 font-medium"
          >
            <AlertTriangle class="w-4 h-4 text-rose-700 shrink-0 mt-0.5" :stroke-width="2.2" />
            <div class="leading-relaxed">{{ resendError }}</div>
          </div>

          <div
            v-if="resendSuccess"
            role="status"
            class="rounded-[12px] border-[1.5px] border-[#111111] bg-[#d8f3dc] text-[#111111] text-xs px-4 py-3 flex items-start gap-2.5 font-medium"
          >
            <CheckCircle2 class="w-4 h-4 text-emerald-800 shrink-0 mt-0.5" :stroke-width="2.2" />
            <div class="leading-relaxed">{{ resendSuccess }}</div>
          </div>

          <div class="space-y-2.5">
            <TurnstileWidget
              v-if="turnstileEnabled && turnstileSiteKey"
              ref="resendTurnstileRef"
              v-model="resendTurnstileToken"
              :site-key="turnstileSiteKey"
              action="resend_verification"
            />

            <button
              type="button"
              @click="handleResendVerification"
              :disabled="resendLoading || resendCooldownSeconds > 0 || (turnstileEnabled && !resendTurnstileToken)"
              class="w-full btn-keycap btn-keycap-blue py-3 px-4 text-xs sm:text-sm"
            >
              <Loader2 v-if="resendLoading" class="w-4 h-4 animate-spin" :stroke-width="2.2" />
              <RefreshCw v-else class="w-4 h-4" :stroke-width="2.2" />
              <span>
                {{
                  resendLoading
                    ? 'Mengirim Ulang...'
                    : resendCooldownSeconds > 0
                      ? `Kirim Ulang (${resendCooldownSeconds} dtk)`
                      : 'Kirim Ulang Email Verifikasi'
                }}
              </span>
            </button>

            <button
              type="button"
              @click="resetPendingState"
              class="w-full btn-keycap btn-keycap-white py-2.5 px-4 text-xs"
            >
              Gunakan Alamat Email Lain
            </button>
          </div>
        </section>

        <!-- Error Banner -->
        <template v-else>
          <div
            v-if="errorMsg"
            role="alert"
            class="rounded-[14px] border-[1.5px] border-[#111111] bg-[#ffcae6]/55 text-[#111111] text-xs px-4 py-3 mb-5 flex items-start gap-2.5 font-medium"
          >
            <AlertTriangle class="w-4 h-4 text-rose-700 shrink-0 mt-0.5" :stroke-width="2.2" />
            <div class="leading-relaxed">{{ errorMsg }}</div>
          </div>

          <form @submit.prevent="handleRegister" class="space-y-4">
          <div>
            <label for="register-name" class="block text-xs font-bold text-[#111111] mb-1.5">
              Nama Lengkap
            </label>
            <input
              id="register-name"
              v-model="name"
              type="text"
              required
              autocomplete="name"
              placeholder="Nama Lengkap Engineer"
              class="w-full rounded-[12px] border-[1.5px] border-[#111111]/25 bg-white px-4 py-3 text-sm text-[#111111] placeholder:text-[#60605e]/60 focus:outline-none focus:border-[#111111] focus:ring-2 focus:ring-[#20afff]/35 transition-colors"
            />
          </div>

          <div>
            <label for="register-email" class="block text-xs font-bold text-[#111111] mb-1.5">
              Alamat Email
            </label>
            <input
              id="register-email"
              v-model="email"
              type="email"
              required
              autocomplete="email"
              placeholder="engineer@studio.com"
              class="w-full rounded-[12px] border-[1.5px] border-[#111111]/25 bg-white px-4 py-3 text-sm text-[#111111] placeholder:text-[#60605e]/60 focus:outline-none focus:border-[#111111] focus:ring-2 focus:ring-[#20afff]/35 transition-colors"
            />
          </div>

          <div>
            <label for="register-password" class="block text-xs font-bold text-[#111111] mb-1.5">
              Kata Sandi
            </label>
            <div class="relative">
              <input
                id="register-password"
                v-model="password"
                :type="showPassword ? 'text' : 'password'"
                required
                autocomplete="new-password"
                placeholder="Minimal 8 karakter alfanumerik"
                class="w-full rounded-[12px] border-[1.5px] border-[#111111]/25 bg-white pl-4 pr-11 py-3 text-sm text-[#111111] placeholder:text-[#60605e]/60 focus:outline-none focus:border-[#111111] focus:ring-2 focus:ring-[#20afff]/35 transition-colors"
              />
              <button
                type="button"
                @click="showPassword = !showPassword"
                :aria-label="showPassword ? 'Sembunyikan kata sandi' : 'Tampilkan kata sandi'"
                class="absolute inset-y-0 right-0 px-3.5 flex items-center text-[#60605e] hover:text-[#111111] cursor-pointer focus-visible:outline-2 focus-visible:outline-[#111111] rounded-r-[12px]"
              >
                <EyeOff v-if="showPassword" class="w-4 h-4" :stroke-width="2" />
                <Eye v-else class="w-4 h-4" :stroke-width="2" />
              </button>
            </div>
            <span class="text-[11px] text-[#60605e] mt-1.5 block">
              Minimal 8 karakter (kombinasi huruf &amp; angka)
            </span>
          </div>

          <TurnstileWidget
            v-if="turnstileEnabled && turnstileSiteKey"
            ref="registerTurnstileRef"
            v-model="registerTurnstileToken"
            :site-key="turnstileSiteKey"
            action="register"
          />

          <button
            type="submit"
            :disabled="loading || (turnstileEnabled && !registerTurnstileToken)"
            class="w-full btn-keycap btn-keycap-blue py-3.5 px-5 text-sm mt-1"
          >
            <Loader2 v-if="loading" class="w-4 h-4 animate-spin" :stroke-width="2.2" />
            <UserPlus v-else class="w-4 h-4" :stroke-width="2.2" />
            <span>{{ loading ? 'Mendaftarkan Akun...' : 'Daftar & Klaim 5 Token' }}</span>
          </button>
          </form>

          <GoogleOAuthButton label="Daftar dengan Google" />
        </template>

        <div class="text-center mt-7 pt-5 border-t border-[#111111]/10 text-xs text-[#60605e]">
          Sudah memiliki akun?
          <router-link
            to="/login"
            class="font-bold text-[#111111] underline underline-offset-4 hover:text-[#0284c7] ml-1 focus-visible:outline-2 focus-visible:outline-[#111111] rounded-[4px]"
          >
            Masuk di sini
          </router-link>
        </div>
      </main>
    </div>
  </div>
</template>
