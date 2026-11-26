<script setup>
import { ref } from 'vue'
import { useRouter } from 'vue-router'
import axios from 'axios'
import {
  ArrowLeft,
  ArrowRight,
  AlertTriangle,
  Eye,
  EyeOff,
  Loader2,
  UserPlus
} from 'lucide-vue-next'
import { useAuthStore } from '../stores/auth'

const router = useRouter()
const authStore = useAuthStore()

const name = ref('')
const email = ref('')
const password = ref('')
const showPassword = ref(false)
const errorMsg = ref('')
const loading = ref(false)

async function handleRegister() {
  errorMsg.value = ''
  loading.value = true
  try {
    const res = await axios.post('/api/v1/auth/register', {
      name: name.value,
      email: email.value,
      password: password.value
    })
    authStore.setAuth(res.data.user, res.data.token, res.data.wallet.balance)
    router.push('/dashboard')
  } catch (err) {
    errorMsg.value = err.response?.data?.error || 'Gagal mendaftar akun baru'
  } finally {
    loading.value = false
  }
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

        <!-- Error Banner -->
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

          <button
            type="submit"
            :disabled="loading"
            class="w-full btn-keycap btn-keycap-blue py-3.5 px-5 text-sm mt-1"
          >
            <Loader2 v-if="loading" class="w-4 h-4 animate-spin" :stroke-width="2.2" />
            <UserPlus v-else class="w-4 h-4" :stroke-width="2.2" />
            <span>{{ loading ? 'Mendaftarkan Akun...' : 'Daftar & Klaim 5 Token' }}</span>
          </button>
        </form>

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
