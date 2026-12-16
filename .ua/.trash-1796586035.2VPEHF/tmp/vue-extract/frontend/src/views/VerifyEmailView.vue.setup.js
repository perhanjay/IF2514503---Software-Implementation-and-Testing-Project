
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
