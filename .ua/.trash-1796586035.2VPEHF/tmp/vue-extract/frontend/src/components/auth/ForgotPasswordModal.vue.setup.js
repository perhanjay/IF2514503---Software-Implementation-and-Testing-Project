
import { ref, toRef, watch, onUnmounted } from 'vue'
import axios from 'axios'
import { KeyRound, X, AlertTriangle, CheckCircle2, ArrowLeft, Loader2 } from 'lucide-vue-next'
import { useDialogFocus } from '../../composables/useDialogFocus'
import TurnstileWidget from './TurnstileWidget.vue'
import { useAuthProviders } from '../../composables/useAuthProviders'

const props = defineProps({
  isOpen: {
    type: Boolean,
    default: false
  },
  initialEmail: {
    type: String,
    default: ''
  },
  initialResetToken: {
    type: String,
    default: ''
  }
})

const emit = defineEmits(['close', 'reset-complete'])

const dialogRef = ref(null)
const resetStep = ref(1)
const resetEmail = ref('')
const resetToken = ref('')
const resetNewPassword = ref('')
const resetConfirmPassword = ref('')
const resetLoading = ref(false)
const resetErrorMsg = ref('')
const resetSuccessMsg = ref('')
const { turnstileEnabled, turnstileSiteKey, refreshProviders } = useAuthProviders()
const resetTurnstileToken = ref('')
const resetTurnstileRef = ref(null)

useDialogFocus(toRef(props, 'isOpen'), dialogRef)

function handleKeyDown(e) {
  if (e.key === 'Escape' && props.isOpen && !resetLoading.value) {
    emit('close')
  }
}

watch(
  [() => props.isOpen, () => props.initialResetToken],
  ([open, tokenParam]) => {
    if (open) {
      const presetToken = (tokenParam || '').trim()
      resetStep.value = presetToken ? 2 : 1
      resetEmail.value = props.initialEmail || ''
      resetToken.value = presetToken
      resetNewPassword.value = ''
      resetConfirmPassword.value = ''
      resetErrorMsg.value = ''
      resetSuccessMsg.value = ''
      window.addEventListener('keydown', handleKeyDown)
    } else {
      window.removeEventListener('keydown', handleKeyDown)
    }
  },
  { immediate: true }
)

onUnmounted(() => {
  window.removeEventListener('keydown', handleKeyDown)
})

function requestClose() {
  if (resetLoading.value) return
  emit('close')
}

async function handleRequestReset() {
  resetErrorMsg.value = ''
  resetSuccessMsg.value = ''
  if (!resetEmail.value.trim()) {
    resetErrorMsg.value = 'Alamat email wajib diisi'
    return
  }
  if (turnstileEnabled.value && !resetTurnstileToken.value) {
    resetErrorMsg.value = 'Selesaikan verifikasi keamanan terlebih dahulu'
    return
  }
  resetLoading.value = true
  try {
    const res = await axios.post('/api/v1/auth/forgot-password', {
      email: resetEmail.value.trim(),
      ...(turnstileEnabled.value ? { turnstileToken: resetTurnstileToken.value } : {})
    })
    resetSuccessMsg.value =
      res.data?.message ||
      'Tautan pemulihan kata sandi telah dikirim ke email Anda. Silakan periksa kotak masuk.'
  } catch (err) {
    if (err.response?.data?.code === 'turnstile_missing') {
      await refreshProviders()
    }
    resetErrorMsg.value = err.response?.data?.error || 'Gagal memproses permintaan reset kata sandi'
  } finally {
    resetLoading.value = false
    resetTurnstileRef.value?.reset()
  }
}

async function handleExecuteReset() {
  resetErrorMsg.value = ''
  resetSuccessMsg.value = ''
  if (!resetToken.value.trim()) {
    resetErrorMsg.value = 'Token pemulihan wajib diisi'
    return
  }
  if (!resetNewPassword.value || resetNewPassword.value.length < 8 || !/(?=.*[a-zA-Z])(?=.*[0-9])/.test(resetNewPassword.value)) {
    resetErrorMsg.value = 'Kata sandi baru minimal 8 karakter dan harus mengandung kombinasi huruf serta angka'
    return
  }
  if (resetNewPassword.value !== resetConfirmPassword.value) {
    resetErrorMsg.value = 'Konfirmasi kata sandi baru tidak cocok'
    return
  }
  resetLoading.value = true
  try {
    const res = await axios.post('/api/v1/auth/reset-password', {
      token: resetToken.value.trim(),
      newPassword: resetNewPassword.value,
      confirmPassword: resetConfirmPassword.value
    })
    emit('reset-complete', {
      email: resetEmail.value.trim(),
      message: res.data.message || 'Kata sandi berhasil diperbarui. Silakan masuk menggunakan kata sandi baru.'
    })
  } catch (err) {
    resetErrorMsg.value = err.response?.data?.error || 'Gagal mengatur ulang kata sandi'
  } finally {
    resetLoading.value = false
  }
}
