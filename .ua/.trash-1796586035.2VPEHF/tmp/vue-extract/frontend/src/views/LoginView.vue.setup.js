
import { ref, onMounted, watch } from 'vue'
import { useRouter, useRoute } from 'vue-router'
import axios from 'axios'
import {
  ArrowLeft,
  ArrowRight,
  AlertTriangle,
  CheckCircle2,
  Eye,
  EyeOff,
  Loader2,
  LogIn
} from 'lucide-vue-next'
import ForgotPasswordModal from '../components/auth/ForgotPasswordModal.vue'
import GoogleOAuthButton from '../components/auth/GoogleOAuthButton.vue'
import TurnstileWidget from '../components/auth/TurnstileWidget.vue'
import { useAuthProviders } from '../composables/useAuthProviders'
import { useAuthStore } from '../stores/auth'

const OAUTH_ERROR_MESSAGES = {
  access_denied: 'Autentikasi Google dibatalkan sebelum selesai.',
  oauth_denied: 'Autentikasi Google ditolak. Silakan coba lagi.',
  invalid_state: 'Sesi login Google kedaluwarsa atau tidak valid. Silakan ulangi.',
  invalid_code: 'Kode otorisasi Google tidak lengkap. Silakan coba lagi.',
  unverified_email: 'Alamat email akun Google Anda belum terverifikasi atau tidak diizinkan.',
  suspended: 'Akun Anda telah ditangguhkan oleh administrator. Silakan hubungi tim dukungan.',
  oauth_unconfigured: 'Masuk dengan Google belum tersedia pada server saat ini.',
  oauth_failed: 'Gagal menyelesaikan login melalui Google. Silakan coba lagi.'
}

const router = useRouter()
const route = useRoute()
const authStore = useAuthStore()

const email = ref('')
const password = ref('')
const rememberMe = ref(false)
const showPassword = ref(false)
const errorMsg = ref('')
const infoMsg = ref('')
const loading = ref(false)

const showResetModal = ref(false)
const initialResetToken = ref('')
const hasOAuthError = ref(false)
const { turnstileEnabled, turnstileSiteKey, refreshProviders } = useAuthProviders()
const turnstileToken = ref('')
const turnstileRef = ref(null)

function syncRouteParams() {
  const tokenParam = route.query?.resetToken
  if (typeof tokenParam === 'string' && tokenParam.trim()) {
    initialResetToken.value = tokenParam.trim()
    showResetModal.value = true
  }
  const oauthErr = route.query?.oauthError
  if (typeof oauthErr === 'string' && oauthErr.trim()) {
    errorMsg.value = OAUTH_ERROR_MESSAGES[oauthErr.trim()] || OAUTH_ERROR_MESSAGES.oauth_failed
    hasOAuthError.value = true
  } else if (hasOAuthError.value) {
    errorMsg.value = ''
    hasOAuthError.value = false
  }
}

onMounted(syncRouteParams)
watch(() => [route.query?.resetToken, route.query?.oauthError], syncRouteParams)

function closeResetModal() {
  showResetModal.value = false
  initialResetToken.value = ''
  if (route.query?.resetToken) {
    const nextQuery = { ...route.query }
    delete nextQuery.resetToken
    router.replace({ query: nextQuery })
  }
}

async function handleLogin() {
  errorMsg.value = ''
  infoMsg.value = ''
  if (turnstileEnabled.value && !turnstileToken.value) {
    errorMsg.value = 'Selesaikan verifikasi keamanan terlebih dahulu'
    return
  }
  loading.value = true
  try {
    const res = await axios.post('/api/v1/auth/login', {
      email: email.value,
      password: password.value,
      rememberMe: rememberMe.value,
      ...(turnstileEnabled.value ? { turnstileToken: turnstileToken.value } : {})
    })
    authStore.setAuth(res.data.user, res.data.token, res.data.wallet.balance)
    router.push(res.data.user?.role === 'ADMIN' ? '/admin/users' : '/dashboard')
  } catch (err) {
    if (err.response?.data?.code === 'turnstile_missing') {
      await refreshProviders()
    }
    errorMsg.value = err.response?.data?.error || 'Gagal login ke sistem'
  } finally {
    loading.value = false
    turnstileRef.value?.reset()
  }
}

function handleResetComplete({ email: resetMail, message }) {
  closeResetModal()
  errorMsg.value = ''
  hasOAuthError.value = false
  infoMsg.value = message
  if (resetMail) email.value = resetMail
  password.value = ''
}
