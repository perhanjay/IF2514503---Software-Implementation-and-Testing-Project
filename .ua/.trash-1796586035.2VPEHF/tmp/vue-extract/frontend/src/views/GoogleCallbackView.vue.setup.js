
import { ref, onMounted, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import axios from 'axios'
import {
  ArrowLeft,
  ArrowRight,
  AlertTriangle,
  CheckCircle2,
  Loader2,
  ShieldCheck
} from 'lucide-vue-next'
import { useAuthStore } from '../stores/auth'

const route = useRoute()
const router = useRouter()
const authStore = useAuthStore()

const status = ref('exchanging') // 'exchanging' | 'success' | 'error'
const statusMessage = ref('Menyelesaikan autentikasi Google dan menyiapkan Studio Workspace Anda...')
const errorMsg = ref('')

async function exchangeGoogleCode(rawCode) {
  const code = typeof rawCode === 'string' ? rawCode.trim() : ''
  errorMsg.value = ''

  if (!code) {
    status.value = 'error'
    errorMsg.value = 'Kode otorisasi Google tidak ditemukan atau tautan tidak lengkap.'
    return
  }

  status.value = 'exchanging'
  statusMessage.value = 'Menyelesaikan autentikasi Google dan menyiapkan Studio Workspace Anda...'

  try {
    const res = await axios.post('/api/v1/auth/google/exchange', { code })
    authStore.setAuth(
      res.data.user,
      res.data.token,
      res.data.wallet?.balance ?? 0
    )
    status.value = 'success'
    statusMessage.value =
      res.data.message || 'Login Google berhasil. Mengalihkan ke Studio Dashboard...'
    await router.push(res.data.user?.role === 'ADMIN' ? '/admin/users' : '/dashboard')
  } catch (err) {
    status.value = 'error'
    errorMsg.value =
      err.response?.data?.error || 'Sesi autentikasi Google tidak valid atau telah kedaluwarsa.'
  }
}

onMounted(() => {
  exchangeGoogleCode(route.query?.code)
})

watch(
  () => route.query?.code,
  (nextCode, prevCode) => {
    if (
      route.path === '/auth/google/callback' &&
      typeof nextCode === 'string' &&
      nextCode.trim() &&
      nextCode !== prevCode
    ) {
      exchangeGoogleCode(nextCode)
    }
  }
)
