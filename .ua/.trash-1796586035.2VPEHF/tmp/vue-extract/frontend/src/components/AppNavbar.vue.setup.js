
import { ref, computed, watch, onMounted, onUnmounted } from 'vue'
import { useRouter, useRoute } from 'vue-router'
import axios from 'axios'
import {
  ChevronDown,
  User,
  Settings,
  KeyRound,
  LogOut,
  Coins,
  ShieldCheck,
  Menu,
  X,
  ArrowUpRight
} from 'lucide-vue-next'
import { useAuthStore } from '../stores/auth'
import { isGuestUser } from '../utils/guest'

const router = useRouter()
const route = useRoute()
const authStore = useAuthStore()

const props = defineProps({
  fluid: {
    type: Boolean,
    default: true
  }
})

const isFluid = computed(() => {
  if (props.fluid !== null && props.fluid !== undefined) return props.fluid
  return true
})

const mobileMenuOpen = ref(false)
const accountMenuOpen = ref(false)
const accountMenuRef = ref(null)
const accountTriggerRef = ref(null)

// UC-04 & UC-05: Modal Pengaturan Akun
const showSettingsModal = ref(false)
const settingsTab = ref('profile') // 'profile' | 'security'

const profileName = ref('')
const profileLoading = ref(false)
const profileError = ref('')
const profileSuccess = ref('')

const currentPassword = ref('')
const newPassword = ref('')
const confirmPassword = ref('')
const securityLoading = ref(false)
const securityError = ref('')
const securitySuccess = ref('')

const isGuest = computed(() => isGuestUser(authStore.user))

const hasLocalPassword = computed(() => {
  return authStore.user?.hasPassword !== false
})

watch(() => route.fullPath, () => {
  accountMenuOpen.value = false
  mobileMenuOpen.value = false
})

function toggleAccountMenu() {
  accountMenuOpen.value = !accountMenuOpen.value
}

function closeAccountMenu(restoreFocus = false) {
  accountMenuOpen.value = false
  if (restoreFocus) {
    accountTriggerRef.value?.focus()
  }
}

function handleDocumentClick(e) {
  if (accountMenuOpen.value && accountMenuRef.value && !accountMenuRef.value.contains(e.target)) {
    accountMenuOpen.value = false
  }
}

function openSettingsModal(tab = 'profile') {
  settingsTab.value = tab
  profileName.value = authStore.user?.name || ''
  profileError.value = ''
  profileSuccess.value = ''
  currentPassword.value = ''
  newPassword.value = ''
  confirmPassword.value = ''
  securityError.value = ''
  securitySuccess.value = ''
  accountMenuOpen.value = false
  mobileMenuOpen.value = false
  showSettingsModal.value = true
}

function closeSettingsModal() {
  showSettingsModal.value = false
  profileError.value = ''
  profileSuccess.value = ''
  securityError.value = ''
  securitySuccess.value = ''
}

function handleKeyDown(e) {
  if (e.key !== 'Escape') return
  if (showSettingsModal.value) {
    closeSettingsModal()
  } else if (accountMenuOpen.value) {
    closeAccountMenu(true)
  } else if (mobileMenuOpen.value) {
    mobileMenuOpen.value = false
  }
}

onMounted(() => {
  window.addEventListener('keydown', handleKeyDown)
  document.addEventListener('click', handleDocumentClick)
})

onUnmounted(() => {
  window.removeEventListener('keydown', handleKeyDown)
  document.removeEventListener('click', handleDocumentClick)
})

async function handleUpdateProfile() {
  profileError.value = ''
  profileSuccess.value = ''
  if (!profileName.value || !profileName.value.trim()) {
    profileError.value = 'Nama lengkap wajib diisi'
    return
  }
  profileLoading.value = true
  try {
    const res = await axios.patch('/api/v1/auth/profile', {
      name: profileName.value.trim()
    })
    if (authStore.user) {
      authStore.user.name = res.data.user.name
      localStorage.setItem('polaris_user', JSON.stringify(authStore.user))
    }
    profileSuccess.value = res.data.message || 'Profil berhasil diperbarui'
  } catch (err) {
    profileError.value = err.response?.data?.error || 'Gagal memperbarui profil'
  } finally {
    profileLoading.value = false
  }
}

async function handleChangePassword() {
  securityError.value = ''
  securitySuccess.value = ''
  if (!hasLocalPassword.value) {
    securityError.value = 'Akun ini belum memiliki kata sandi lokal. Gunakan fitur Lupa Kata Sandi untuk membuatnya.'
    return
  }
  if (!currentPassword.value || !newPassword.value || !confirmPassword.value) {
    securityError.value = 'Seluruh kolom kata sandi wajib diisi'
    return
  }
  if (newPassword.value !== confirmPassword.value) {
    securityError.value = 'Konfirmasi kata sandi baru tidak cocok'
    return
  }
  if (newPassword.value.length < 8 || !/(?=.*[a-zA-Z])(?=.*[0-9])/.test(newPassword.value)) {
    securityError.value = 'Kata sandi baru minimal 8 karakter dan mengandung kombinasi huruf serta angka'
    return
  }
  securityLoading.value = true
  try {
    const res = await axios.post('/api/v1/auth/change-password', {
      currentPassword: currentPassword.value,
      newPassword: newPassword.value,
      confirmPassword: confirmPassword.value
    })
    securitySuccess.value = (res.data.message || 'Kata sandi berhasil diperbarui') + '. Mengalihkan ke login...'
    currentPassword.value = ''
    newPassword.value = ''
    confirmPassword.value = ''
    setTimeout(() => {
      handleLogout()
    }, 1500)
  } catch (err) {
    securityError.value = err.response?.data?.error || 'Gagal memperbarui kata sandi'
  } finally {
    securityLoading.value = false
  }
}

function handleLogout() {
  authStore.logout()
  accountMenuOpen.value = false
  mobileMenuOpen.value = false
  router.push('/login')
}
