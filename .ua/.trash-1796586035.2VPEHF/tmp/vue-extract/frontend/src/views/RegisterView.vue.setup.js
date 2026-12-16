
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
