<script setup>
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
</script>

<template>
  <header class="sticky top-0 z-40 w-full bg-white/75 backdrop-blur-lg transition-all">
    <div
      :class="isFluid ? 'w-full max-w-[1800px] 2xl:max-w-[1920px] mx-auto px-4 sm:px-6 md:px-8 lg:px-12' : 'max-w-[1200px] mx-auto px-6'"
      class="h-16 grid grid-cols-[1fr_auto] md:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-4"
    >
      <!-- Left: Logo Branding -->
      <router-link
        :to="authStore.user?.role === 'ADMIN' ? '/admin/users' : '/'"
        class="justify-self-start inline-flex items-center shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#111111] rounded-[6px]"
        aria-label="Polaris Audio"
      >
        <img
          src="../assets/polaris-logo.svg"
          alt="Polaris Audio"
          class="h-10 sm:h-11 w-auto select-none"
        />
      </router-link>

      <!-- Center: Primary Navigation (Strictly centered, no underlines) -->
      <nav aria-label="Navigasi Utama" class="hidden md:flex items-center justify-center gap-6 lg:gap-8 justify-self-center text-xs">
        <template v-if="authStore.user?.role === 'ADMIN'">
          <router-link
            to="/admin/users"
            :class="route.path === '/admin/users' ? 'text-black font-semibold' : 'text-[#60605e] hover:text-black font-medium'"
            class="py-1 whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-black"
          >
            Admin: Pengguna
          </router-link>
          <router-link
            to="/admin/transactions"
            :class="route.path === '/admin/transactions' ? 'text-black font-semibold' : 'text-[#60605e] hover:text-black font-medium'"
            class="py-1 whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-black"
          >
            Audit Transaksi
          </router-link>
        </template>
        <template v-else>
          <router-link
            to="/"
            :class="route.path === '/' ? 'text-black font-semibold' : 'text-[#60605e] hover:text-black font-medium'"
            class="py-1 whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#111111] rounded-[6px]"
          >
            Beranda
          </router-link>
          <router-link
            to="/workbench"
            :class="route.path === '/workbench' ? 'text-black font-semibold' : 'text-[#60605e] hover:text-black font-medium'"
            class="py-1 whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#111111] rounded-[6px]"
          >
            Audio Workbench
          </router-link>
          <router-link
            to="/dashboard"
            :class="route.path === '/dashboard' ? 'text-black font-semibold' : 'text-[#60605e] hover:text-black font-medium'"
            class="py-1 whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#111111] rounded-[6px]"
          >
            Studio Workspace
          </router-link>
          <router-link
            to="/billing"
            :class="route.path === '/billing' || route.path === '/wallet' ? 'text-black font-semibold' : 'text-[#60605e] hover:text-black font-medium'"
            class="py-1 whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#111111] rounded-[6px]"
          >
            Dompet & Kuota
          </router-link>
        </template>
      </nav>

      <!-- Right: Account Dropdown (Desktop) & Hamburger (Mobile) -->
      <div class="justify-self-end flex items-center gap-2">
        <!-- Desktop Authenticated / Guest Account Dropdown -->
        <div v-if="authStore.isAuthenticated" ref="accountMenuRef" class="hidden md:block relative">
          <button
            ref="accountTriggerRef"
            type="button"
            @click="toggleAccountMenu"
            aria-haspopup="menu"
            :aria-expanded="accountMenuOpen"
            aria-controls="navbar-account-menu"
            class="inline-flex items-center gap-2 px-2.5 py-1.5 rounded-[10px] text-xs transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#111111]"
            :class="accountMenuOpen ? 'bg-[#f5f3eb] text-[#111111] border-[1.5px] border-[#111111]' : 'text-[#60605e] hover:text-[#111111] hover:bg-[#f5f3eb]/70 border-[1.5px] border-transparent'"
          >
            <User class="w-3.5 h-3.5 shrink-0" :stroke-width="2" />
            <span class="font-semibold text-[#111111] truncate max-w-[110px] lg:max-w-[160px]">
              {{ isGuest ? 'Sesi Tamu' : authStore.user?.name }}
            </span>
            <ChevronDown
              class="w-3.5 h-3.5 transition-transform duration-150 shrink-0"
              :class="{ 'rotate-180 text-[#111111]': accountMenuOpen }"
              :stroke-width="2"
            />
          </button>

          <!-- Dropdown Menu Panel (Opaque High-Contrast v2 Card) -->
          <div
            v-if="accountMenuOpen"
            id="navbar-account-menu"
            role="menu"
            aria-label="Menu Akun"
            class="absolute right-0 mt-2 w-64 bg-white border-2 border-[#111111] shadow-[4px_5px_0_#111111] rounded-[16px] overflow-hidden z-50 animate-fade-in"
          >
            <!-- Identity Header -->
            <div class="px-4 py-3.5 bg-[#f5f3eb] border-b border-[#111111]/12">
              <template v-if="isGuest">
                <p class="text-xs font-bold text-[#111111] truncate">Sesi Studio Instan</p>
                <p class="text-[11px] text-[#60605e] truncate mt-0.5">Akun Tamu Sementara</p>
              </template>
              <template v-else>
                <p class="text-xs font-bold text-[#111111] truncate">{{ authStore.user?.name }}</p>
                <p class="text-[11px] text-[#60605e] truncate mt-0.5">{{ authStore.user?.email }}</p>
                <span
                  v-if="authStore.user?.role === 'ADMIN'"
                  class="inline-flex items-center gap-1.5 mt-2 px-2.5 py-0.5 rounded-full bg-[#ffda40] border-[1.5px] border-[#111111] text-[10px] font-bold uppercase tracking-wider text-[#111111]"
                >
                  <ShieldCheck class="w-3 h-3" :stroke-width="2" />
                  <span>Admin Operator</span>
                </span>
              </template>
            </div>

            <!-- Token Quota Row (Non-Admin) -->
            <router-link
              v-if="authStore.user?.role !== 'ADMIN'"
              to="/billing"
              role="menuitem"
              @click="closeAccountMenu()"
              class="flex items-center justify-between px-4 py-2.5 bg-white hover:bg-[#fff9db] border-b border-[#111111]/12 transition-colors group"
            >
              <span class="flex items-center gap-2 text-xs font-medium text-[#60605e] group-hover:text-[#111111]">
                <Coins class="w-3.5 h-3.5 shrink-0" :stroke-width="2" />
                <span>{{ isGuest ? 'Kuota Demo' : 'Kuota Token' }}</span>
              </span>
              <span class="inline-flex items-center gap-1 rounded-full border-[1.5px] border-[#111111] bg-[#d8f3dc] px-2.5 py-0.5 font-sans tabular-nums text-[11px] font-bold text-[#111111]">
                <span>{{ authStore.walletBalance }} Token</span>
                <ArrowUpRight class="w-3 h-3" :stroke-width="2.2" />
              </span>
            </router-link>

            <!-- Menu Actions -->
            <div class="p-1.5 bg-white space-y-0.5">
              <template v-if="!isGuest">
                <button
                  type="button"
                  role="menuitem"
                  @click="openSettingsModal('profile')"
                  class="w-full flex items-center gap-2.5 px-3 py-2 rounded-[10px] text-xs font-medium text-[#60605e] hover:text-[#111111] hover:bg-[#f5f3eb] transition-colors text-left cursor-pointer"
                >
                  <Settings class="w-3.5 h-3.5 shrink-0" :stroke-width="2" />
                  <span>Pengaturan Akun</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  @click="openSettingsModal('security')"
                  class="w-full flex items-center gap-2.5 px-3 py-2 rounded-[10px] text-xs font-medium text-[#60605e] hover:text-[#111111] hover:bg-[#f5f3eb] transition-colors text-left cursor-pointer"
                >
                  <KeyRound class="w-3.5 h-3.5 shrink-0" :stroke-width="2" />
                  <span>Ubah Kata Sandi</span>
                </button>
                <div class="my-1 border-t border-[#111111]/10"></div>
                <button
                  type="button"
                  role="menuitem"
                  @click="handleLogout"
                  class="w-full flex items-center gap-2.5 px-3 py-2 rounded-[10px] text-xs font-semibold text-rose-700 hover:bg-[#ffcae6]/40 transition-colors text-left cursor-pointer"
                >
                  <LogOut class="w-3.5 h-3.5 shrink-0" :stroke-width="2" />
                  <span>Keluar</span>
                </button>
              </template>
              <template v-else>
                <router-link
                  to="/login"
                  role="menuitem"
                  @click="closeAccountMenu()"
                  class="w-full flex items-center gap-2.5 px-3 py-2 rounded-[10px] text-xs font-medium text-[#60605e] hover:text-[#111111] hover:bg-[#f5f3eb] transition-colors"
                >
                  <User class="w-3.5 h-3.5 shrink-0" :stroke-width="2" />
                  <span>Masuk ke Akun</span>
                </router-link>
                <router-link
                  to="/register"
                  role="menuitem"
                  @click="closeAccountMenu()"
                  class="w-full flex items-center gap-2.5 px-3 py-2 rounded-[10px] text-xs font-bold text-[#111111] hover:bg-[#fff9db] transition-colors"
                >
                  <ArrowUpRight class="w-3.5 h-3.5 text-[#111111] shrink-0" :stroke-width="2" />
                  <span>Daftar Akun Permanen</span>
                </router-link>
                <div class="my-1 border-t border-[#111111]/10"></div>
                <button
                  type="button"
                  role="menuitem"
                  @click="handleLogout"
                  class="w-full flex items-center gap-2.5 px-3 py-2 rounded-[10px] text-xs font-semibold text-rose-700 hover:bg-[#ffcae6]/40 transition-colors text-left cursor-pointer"
                >
                  <LogOut class="w-3.5 h-3.5 shrink-0" :stroke-width="2" />
                  <span>Akhiri Sesi Tamu</span>
                </button>
              </template>
            </div>
          </div>
        </div>

        <!-- Desktop Unauthenticated Actions -->
        <div v-else class="hidden md:flex items-center gap-3">
          <router-link
            to="/login"
            class="inline-flex items-center text-xs font-semibold text-[#60605e] hover:text-[#111111] px-2.5 py-1.5 rounded-[8px] transition-colors whitespace-nowrap"
          >
            Masuk
          </router-link>
          <router-link
            to="/register"
            class="btn-keycap btn-keycap-mini btn-keycap-blue px-4 py-1.5 text-xs whitespace-nowrap"
          >
            Daftar Akun
          </router-link>
        </div>

        <!-- Mobile Menu Hamburger Button -->
        <button
          @click="mobileMenuOpen = !mobileMenuOpen"
          type="button"
          aria-label="Navigasi Menu"
          :aria-expanded="mobileMenuOpen"
          class="md:hidden p-2 rounded-[10px] border-[1.5px] border-[#111111]/20 bg-white text-[#111111] hover:border-[#111111] cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#111111]"
        >
          <Menu v-if="!mobileMenuOpen" class="w-5 h-5" :stroke-width="2" />
          <X v-else class="w-5 h-5" :stroke-width="2" />
        </button>
      </div>
    </div>

    <!-- Mobile Drawer Menu -->
    <div v-if="mobileMenuOpen" class="md:hidden border-t-2 border-[#111111] bg-[#fcfcfb] shadow-[0_6px_0_rgba(17,17,17,0.12)] px-4 py-4 space-y-1.5 animate-fade-in">
      <template v-if="authStore.user?.role === 'ADMIN'">
        <router-link
          to="/admin/users"
          @click="mobileMenuOpen = false"
          :class="route.path === '/admin/users' ? 'bg-[#f5f3eb] border-[#111111] text-[#111111] font-bold' : 'border-transparent text-[#60605e] hover:bg-[#f5f3eb]/60 hover:text-[#111111] font-medium'"
          class="block px-3.5 py-2.5 rounded-[10px] border-[1.5px] text-sm transition-colors"
        >
          Admin: Pengguna
        </router-link>
        <router-link
          to="/admin/transactions"
          @click="mobileMenuOpen = false"
          :class="route.path === '/admin/transactions' ? 'bg-[#f5f3eb] border-[#111111] text-[#111111] font-bold' : 'border-transparent text-[#60605e] hover:bg-[#f5f3eb]/60 hover:text-[#111111] font-medium'"
          class="block px-3.5 py-2.5 rounded-[10px] border-[1.5px] text-sm transition-colors"
        >
          Audit Transaksi
        </router-link>
      </template>
      <template v-else>
        <router-link
          to="/"
          @click="mobileMenuOpen = false"
          :class="route.path === '/' ? 'bg-[#f5f3eb] border-[#111111] text-[#111111] font-bold' : 'border-transparent text-[#60605e] hover:bg-[#f5f3eb]/60 hover:text-[#111111] font-medium'"
          class="block px-3.5 py-2.5 rounded-[10px] border-[1.5px] text-sm transition-colors"
        >
          Beranda
        </router-link>
        <router-link
          to="/workbench"
          @click="mobileMenuOpen = false"
          :class="route.path === '/workbench' ? 'bg-[#f5f3eb] border-[#111111] text-[#111111] font-bold' : 'border-transparent text-[#60605e] hover:bg-[#f5f3eb]/60 hover:text-[#111111] font-medium'"
          class="block px-3.5 py-2.5 rounded-[10px] border-[1.5px] text-sm transition-colors"
        >
          Audio Workbench
        </router-link>
        <router-link
          to="/dashboard"
          @click="mobileMenuOpen = false"
          :class="route.path === '/dashboard' ? 'bg-[#f5f3eb] border-[#111111] text-[#111111] font-bold' : 'border-transparent text-[#60605e] hover:bg-[#f5f3eb]/60 hover:text-[#111111] font-medium'"
          class="block px-3.5 py-2.5 rounded-[10px] border-[1.5px] text-sm transition-colors"
        >
          Studio Workspace
        </router-link>
        <router-link
          to="/billing"
          @click="mobileMenuOpen = false"
          :class="route.path === '/billing' || route.path === '/wallet' ? 'bg-[#f5f3eb] border-[#111111] text-[#111111] font-bold' : 'border-transparent text-[#60605e] hover:bg-[#f5f3eb]/60 hover:text-[#111111] font-medium'"
          class="block px-3.5 py-2.5 rounded-[10px] border-[1.5px] text-sm transition-colors"
        >
          Dompet &amp; Kuota
        </router-link>
      </template>

      <div class="pt-3 mt-2 border-t border-[#111111]/12 flex flex-col gap-2">
        <template v-if="authStore.isAuthenticated && !isGuest">
          <router-link
            v-if="authStore.user?.role !== 'ADMIN'"
            to="/billing"
            @click="mobileMenuOpen = false"
            class="flex items-center justify-between px-3.5 py-2.5 rounded-[12px] bg-white border-[1.5px] border-[#111111] text-xs transition-colors"
          >
            <span class="text-[#60605e] font-medium">Kuota Token</span>
            <span class="font-sans tabular-nums font-bold text-[#111111]">
              {{ authStore.walletBalance }} Token
            </span>
          </router-link>
          <div class="px-3 py-1 flex items-center justify-between">
            <div>
              <span class="block text-xs font-bold text-[#111111]">{{ authStore.user?.name }}</span>
              <span class="text-[11px] text-[#60605e] font-sans">
                {{ authStore.user?.role === 'ADMIN' ? 'Admin Operator' : 'Pro Engineer' }}
              </span>
            </div>
            <button
              type="button"
              @click="openSettingsModal('profile')"
              class="btn-keycap btn-keycap-mini btn-keycap-white px-3 py-1.5 text-xs"
            >
              Pengaturan Akun
            </button>
          </div>
          <button
            @click="handleLogout"
            class="text-left w-full text-xs font-semibold text-rose-700 px-3.5 py-2 rounded-[10px] hover:bg-[#ffcae6]/40 transition-colors cursor-pointer"
          >
            Keluar Akun
          </button>
        </template>
        <template v-else-if="authStore.isAuthenticated && isGuest">
          <router-link
            to="/billing"
            @click="mobileMenuOpen = false"
            class="flex items-center justify-between px-3.5 py-2.5 rounded-[12px] bg-white border-[1.5px] border-[#111111] text-xs transition-colors"
          >
            <span class="text-[#60605e] font-medium">Kuota Demo</span>
            <span class="font-sans tabular-nums font-bold text-[#111111]">
              {{ authStore.walletBalance }} Token
            </span>
          </router-link>
          <router-link
            to="/login"
            @click="mobileMenuOpen = false"
            class="btn-keycap btn-keycap-sm btn-keycap-white w-full py-2.5 text-xs text-center"
          >
            Masuk ke Studio
          </router-link>
          <router-link
            to="/register"
            @click="mobileMenuOpen = false"
            class="btn-keycap btn-keycap-sm btn-keycap-blue w-full py-2.5 text-xs text-center"
          >
            Daftar Akun Permanen
          </router-link>
        </template>
        <template v-else>
          <router-link
            to="/login"
            @click="mobileMenuOpen = false"
            class="btn-keycap btn-keycap-sm btn-keycap-white w-full py-2.5 text-xs text-center"
          >
            Masuk ke Studio
          </router-link>
          <router-link
            to="/register"
            @click="mobileMenuOpen = false"
            class="btn-keycap btn-keycap-sm btn-keycap-blue w-full py-2.5 text-xs text-center"
          >
            Daftar Akun Baru
          </router-link>
        </template>
      </div>
    </div>
  </header>

  <!-- Modal Pengaturan Akun -->
  <Teleport to="body">
    <div 
      v-if="showSettingsModal" 
      class="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-[#111111]/55 backdrop-blur-xs overflow-y-auto animate-fade-in"
      @click="closeSettingsModal">
      <div 
        role="dialog"
        aria-modal="true"
        aria-label="Pengaturan Akun"
        class="retro-glass-panel p-6 sm:p-7 max-w-md w-full relative my-auto max-h-[90vh] overflow-y-auto font-sans"
        @click.stop>
        <!-- Modal Header -->
        <div class="flex items-center justify-between pb-4 border-b border-[#111111]/12 mb-5">
          <div class="flex items-center gap-3">
            <div class="w-9 h-9 rounded-[10px] bg-[#ffda40] border-2 border-[#111111] shadow-[2px_2.5px_0_#111111] text-[#111111] flex items-center justify-center font-medium text-sm shrink-0">
              <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z" />
              </svg>
            </div>
            <div>
              <h3 class="font-display text-base font-bold text-[#111111]">Pengaturan Akun</h3>
              <p class="text-xs text-[#60605e]">Kelola identitas dan keamanan akun engineer Anda</p>
            </div>
          </div>
          <button 
            @click="closeSettingsModal" 
            type="button"
            title="Tutup (Esc)"
            aria-label="Tutup dialog pengaturan"
            class="btn-keycap btn-keycap-mini btn-keycap-white w-8 h-8 shrink-0">
            <svg class="w-4 h-4 text-[#111111]" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        <!-- Tab Controls -->
        <div class="flex items-center gap-2.5 mb-5">
          <button 
            type="button"
            @click="settingsTab = 'profile'"
            class="btn-keycap btn-keycap-sm flex-1 py-2 text-xs text-center"
            :class="settingsTab === 'profile' ? 'btn-keycap-blue' : 'btn-keycap-white opacity-80 hover:opacity-100'">
            Profil Akun
          </button>
          <button 
            type="button"
            @click="settingsTab = 'security'"
            class="btn-keycap btn-keycap-sm flex-1 py-2 text-xs text-center"
            :class="settingsTab === 'security' ? 'btn-keycap-blue' : 'btn-keycap-white opacity-80 hover:opacity-100'">
            Ubah Kata Sandi
          </button>
        </div>

        <!-- Tab 1: Ubah Profil -->
        <form v-if="settingsTab === 'profile'" @submit.prevent="handleUpdateProfile" class="space-y-4">
          <div v-if="profileError" class="bg-rose-50 border border-rose-300 text-rose-800 text-xs rounded-[12px] p-3 flex items-start gap-2">
            <svg class="w-4 h-4 text-rose-600 shrink-0 mt-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
            </svg>
            <span class="leading-relaxed">{{ profileError }}</span>
          </div>

          <div v-if="profileSuccess" class="bg-emerald-50 border border-emerald-300 text-emerald-800 text-xs rounded-[12px] p-3 flex items-start gap-2">
            <svg class="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7" />
            </svg>
            <span class="leading-relaxed">{{ profileSuccess }}</span>
          </div>

          <div>
            <label class="block text-xs font-bold text-[#111111] mb-1.5">Alamat Email</label>
            <input 
              :value="authStore.user?.email" 
              type="email" 
              disabled 
              class="w-full bg-[#eaeef4]/80 border border-[#111111]/15 rounded-[10px] px-4 py-2.5 text-xs text-[#60605e] cursor-not-allowed font-medium"
            />
            <p class="text-[11px] text-[#60605e] mt-1 font-normal">Alamat email terdaftar bersifat permanen.</p>
          </div>

          <div>
            <label class="block text-xs font-bold text-[#111111] mb-1.5">Nama Lengkap / Tampilan</label>
            <input 
              v-model="profileName" 
              type="text" 
              required 
              placeholder="Masukkan nama lengkap"
              class="w-full bg-white border-[1.5px] border-[#111111]/20 rounded-[10px] px-4 py-2.5 text-sm text-[#111111] placeholder-[#60605e] focus:outline-none focus:border-[#111111] transition-all"
            />
          </div>

          <div class="flex items-center justify-end gap-2.5 pt-2">
            <button 
              type="button"
              @click="closeSettingsModal"
              class="btn-keycap btn-keycap-sm btn-keycap-white px-4 py-2 text-xs">
              Tutup
            </button>
            <button 
              type="submit" 
              :disabled="profileLoading"
              class="btn-keycap btn-keycap-sm btn-keycap-dark px-5 py-2 text-xs">
              <svg v-if="profileLoading" class="animate-spin w-3.5 h-3.5 text-white" viewBox="0 0 24 24" fill="none">
                <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle>
                <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z"></path>
              </svg>
              <span>{{ profileLoading ? 'Menyimpan...' : 'Simpan Profil' }}</span>
            </button>
          </div>
        </form>

        <!-- Tab 2: Ubah Kata Sandi -->
        <div v-else-if="!hasLocalPassword" role="status" class="space-y-4">
          <div class="rounded-[12px] border-[1.5px] border-[#111111]/25 bg-[#f5f3eb] p-4 text-xs text-[#111111] space-y-2 leading-relaxed">
            <p class="font-bold">Akun Belum Memiliki Kata Sandi Lokal</p>
            <p class="text-[#60605e]">
              Akun Anda terhubung dengan metode masuk eksternal (OAuth) dan belum memiliki kata sandi lokal. Jika ingin menambahkan kata sandi untuk login via email, gunakan fitur <strong class="text-[#111111]">Lupa Kata Sandi</strong> pada halaman masuk.
            </p>
          </div>
          <div class="flex items-center justify-end pt-1">
            <button
              type="button"
              @click="closeSettingsModal"
              class="btn-keycap btn-keycap-sm btn-keycap-white px-4 py-2 text-xs"
            >
              Tutup
            </button>
          </div>
        </div>

        <form v-else @submit.prevent="handleChangePassword" class="space-y-3.5">
          <div v-if="securityError" class="bg-rose-50 border border-rose-300 text-rose-800 text-xs rounded-[12px] p-3 flex items-start gap-2">
            <svg class="w-4 h-4 text-rose-600 shrink-0 mt-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
            </svg>
            <span class="leading-relaxed">{{ securityError }}</span>
          </div>

          <div v-if="securitySuccess" class="bg-emerald-50 border border-emerald-300 text-emerald-800 text-xs rounded-[12px] p-3 flex items-start gap-2">
            <svg class="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7" />
            </svg>
            <span class="leading-relaxed">{{ securitySuccess }}</span>
          </div>

          <div>
            <label class="block text-xs font-bold text-[#111111] mb-1">Kata Sandi Saat Ini</label>
            <input 
              v-model="currentPassword" 
              type="password" 
              required 
              placeholder="••••••••"
              class="w-full bg-white border-[1.5px] border-[#111111]/20 rounded-[10px] px-4 py-2 text-sm text-[#111111] placeholder-[#60605e] focus:outline-none focus:border-[#111111] transition-all"
            />
          </div>

          <div>
            <label class="block text-xs font-bold text-[#111111] mb-1">Kata Sandi Baru</label>
            <input 
              v-model="newPassword" 
              type="password" 
              required 
              placeholder="Minimal 8 karakter kombinasi huruf &amp; angka"
              class="w-full bg-white border-[1.5px] border-[#111111]/20 rounded-[10px] px-4 py-2 text-sm text-[#111111] placeholder-[#60605e] focus:outline-none focus:border-[#111111] transition-all"
            />
          </div>

          <div>
            <label class="block text-xs font-bold text-[#111111] mb-1">Konfirmasi Kata Sandi Baru</label>
            <input 
              v-model="confirmPassword" 
              type="password" 
              required 
              placeholder="Ketik ulang kata sandi baru"
              class="w-full bg-white border-[1.5px] border-[#111111]/20 rounded-[10px] px-4 py-2 text-sm text-[#111111] placeholder-[#60605e] focus:outline-none focus:border-[#111111] transition-all"
            />
          </div>

          <div class="flex items-center justify-end gap-2.5 pt-2">
            <button 
              type="button"
              @click="closeSettingsModal"
              class="btn-keycap btn-keycap-sm btn-keycap-white px-4 py-2 text-xs">
              Tutup
            </button>
            <button 
              type="submit" 
              :disabled="securityLoading"
              class="btn-keycap btn-keycap-sm btn-keycap-dark px-5 py-2 text-xs">
              <svg v-if="securityLoading" class="animate-spin w-3.5 h-3.5 text-white" viewBox="0 0 24 24" fill="none">
                <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle>
                <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z"></path>
              </svg>
              <span>{{ securityLoading ? 'Menyimpan...' : 'Perbarui Kata Sandi' }}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  </Teleport>
</template>
