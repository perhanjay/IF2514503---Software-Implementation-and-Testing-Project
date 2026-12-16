
import { ref, computed, onMounted, onUnmounted } from 'vue'
import { useRouter } from 'vue-router'
import axios from 'axios'
import { Gift, ArrowRight, AlertTriangle, CheckCircle2, Info, X } from 'lucide-vue-next'
import AppNavbar from '../components/AppNavbar.vue'
import WalletBalanceCard from '../components/billing/WalletBalanceCard.vue'
import TokenPackageSelector from '../components/billing/TokenPackageSelector.vue'
import TokenLedgerCard from '../components/billing/TokenLedgerCard.vue'
import { useAuthStore } from '../stores/auth'
import { isGuestUser } from '../utils/guest'

const router = useRouter()
const authStore = useAuthStore()

const isGuest = computed(() => isGuestUser(authStore.user))

const walletDetails = ref(null)
const loadingWallet = ref(true)
const walletError = ref('')

const claiming = ref(false)
const claimMsg = ref('')
const claimError = ref('')

const packages = ref([])
const loadingPackages = ref(true)
const packagesError = ref('')
const selectedPackage = ref('PKG-25')

const MAX_SILENT_POLL_ATTEMPTS = 120

const checkoutLoading = ref(false)
const checkingStatus = ref(false)
const activeOrder = ref(null)
let orderPollTimer = null
let silentPollInFlight = false
let silentPollCount = 0
let isDisposed = false

const notification = ref(null)
let notificationTimeout = null

function stopOrderPolling() {
  if (orderPollTimer) {
    clearInterval(orderPollTimer)
    orderPollTimer = null
  }
  silentPollInFlight = false
  silentPollCount = 0
}

function startOrderPolling() {
  stopOrderPolling()
  if (isDisposed || !activeOrder.value?.orderId) return
  orderPollTimer = setInterval(() => {
    if (isDisposed || !activeOrder.value?.orderId) {
      stopOrderPolling()
      return
    }
    if (silentPollCount >= MAX_SILENT_POLL_ATTEMPTS) {
      stopOrderPolling()
      return
    }
    silentPollCount += 1
    handleCheckOrderStatus({ silent: true })
  }, 5000)
}

function notify(message, type = 'info') {
  if (notificationTimeout) clearTimeout(notificationTimeout)
  notification.value = { message, type }
  notificationTimeout = setTimeout(() => {
    notification.value = null
  }, 5000)
}

function dismissNotification() {
  if (notificationTimeout) clearTimeout(notificationTimeout)
  notification.value = null
}

async function loadWallet() {
  loadingWallet.value = true
  walletError.value = ''
  try {
    const res = await axios.get('/api/v1/wallet/details')
    walletDetails.value = res.data
    authStore.updateBalance(res.data.balance)
  } catch (err) {
    console.warn('Wallet not loaded', err)
    walletError.value = err.response?.data?.error || 'Tidak dapat terhubung ke layanan dompet token.'
  } finally {
    loadingWallet.value = false
  }
}

async function loadPackages() {
  loadingPackages.value = true
  packagesError.value = ''
  try {
    const res = await axios.get('/api/v1/payments/packages')
    packages.value = res.data.packages || []
    if (packages.value.length && !packages.value.some(p => p.id === selectedPackage.value)) {
      selectedPackage.value = packages.value[0].id
    }
  } catch (err) {
    console.warn('Packages not loaded', err)
    packagesError.value = err.response?.data?.error || 'Tidak dapat mengambil daftar paket Midtrans.'
  } finally {
    loadingPackages.value = false
  }
}

async function handleClaimDaily() {
  if (isGuest.value) {
    notify('Silakan daftar akun atau masuk untuk mengklaim bonus token harian.', 'info')
    router.push('/register')
    return
  }

  claimMsg.value = ''
  claimError.value = ''
  claiming.value = true
  try {
    const res = await axios.post('/api/v1/wallet/claim-daily')
    claimMsg.value = res.data.message
    await loadWallet()
  } catch (err) {
    claimError.value = err.response?.data?.error || 'Gagal klaim token harian'
  } finally {
    claiming.value = false
  }
}

async function handleCheckout() {
  if (isGuest.value) {
    notify('Untuk melakukan pembelian paket token via Midtrans, silakan daftar atau masuk ke akun Anda terlebih dahulu.', 'info')
    router.push('/login')
    return
  }

  checkoutLoading.value = true
  stopOrderPolling()
  activeOrder.value = null
  try {
    const res = await axios.post('/api/v1/payments/checkout', { packageId: selectedPackage.value })
    if (isDisposed) return
    activeOrder.value = res.data
    startOrderPolling()
  } catch (err) {
    if (!isDisposed) {
      notify(err.response?.data?.error || 'Gagal memulai checkout Midtrans', 'error')
    }
  } finally {
    if (!isDisposed) {
      checkoutLoading.value = false
    }
  }
}

async function handleCheckOrderStatus({ silent = false } = {}) {
  const orderId = activeOrder.value?.orderId
  if (!orderId || isDisposed) return
  if (silent && silentPollInFlight) return
  if (!silent && checkingStatus.value) return

  if (silent) {
    silentPollInFlight = true
  } else {
    checkingStatus.value = true
  }

  try {
    const res = await axios.get(`/api/v1/payments/orders/${encodeURIComponent(orderId)}/status`)
    if (isDisposed || activeOrder.value?.orderId !== orderId) return

    const status = res.data?.status
    if (status === 'PAID') {
      stopOrderPolling()
      activeOrder.value = null
      notify('Pembayaran Midtrans berhasil dikonfirmasi. Token telah ditambahkan ke akun Anda.', 'success')
      await loadWallet()
    } else if (status === 'EXPIRED' || status === 'FAILED') {
      stopOrderPolling()
      activeOrder.value = null
      notify('Pesanan pembayaran telah kedaluwarsa atau gagal. Silakan buat transaksi baru.', 'error')
    } else if (!silent) {
      notify('Pembayaran masih menunggu konfirmasi dari Midtrans Sandbox.', 'info')
    }
  } catch (err) {
    if (isDisposed || activeOrder.value?.orderId !== orderId) return
    const httpStatus = err.response?.status
    if (httpStatus === 401 || httpStatus === 403 || httpStatus === 404) {
      stopOrderPolling()
    }
    if (!silent) {
      notify(err.response?.data?.error || 'Gagal memeriksa status pembayaran', 'error')
    }
  } finally {
    if (silent) {
      silentPollInFlight = false
    } else {
      checkingStatus.value = false
    }
  }
}

function handleCancelOrder() {
  stopOrderPolling()
  activeOrder.value = null
}

onUnmounted(() => {
  isDisposed = true
  stopOrderPolling()
  if (notificationTimeout) clearTimeout(notificationTimeout)
})

onMounted(async () => {
  if (!authStore.isAuthenticated) {
    try {
      const res = await axios.post('/api/v1/auth/guest-session')
      authStore.setAuth(res.data.user, res.data.token, res.data.wallet.balance)
    } catch (err) {
      console.warn('Guest initialization failed', err)
    }
  } else {
    await authStore.fetchMe()
  }
  await Promise.all([loadWallet(), loadPackages()])
})
