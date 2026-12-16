
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import axios from 'axios'
import { AlertTriangle, AudioLines, Ban, RefreshCw, Search, Users, X } from 'lucide-vue-next'
import AppNavbar from '../components/AppNavbar.vue'
import RetroSelect from '../components/ui/RetroSelect.vue'
import AdminUsersDirectory from '../components/admin/AdminUsersDirectory.vue'
import UserSupportDrawer from '../components/admin/UserSupportDrawer.vue'
import { formatNumberId } from '../utils/adminFormatters'

const ROLE_OPTIONS = [
  { value: 'ALL', label: 'Semua Peran' },
  { value: 'AUDIO_ENGINEER', label: 'Audio Engineer' },
  { value: 'ADMIN', label: 'Admin' }
]
const STATUS_OPTIONS = [
  { value: 'ALL', label: 'Semua Status' },
  { value: 'ACTIVE', label: 'Aktif' },
  { value: 'SUSPENDED', label: 'Ditangguhkan' }
]

const users = ref([])
const stats = ref({ totalUsers: 0, activeEngineers: 0, suspendedAccounts: 0 })
const pagination = ref({ page: 1, limit: 20, total: 0, totalPages: 1 })
const loading = ref(false)
const error = ref('')
const searchQuery = ref('')
const selectedRole = ref('ALL')
const selectedStatus = ref('ALL')
const currentPage = ref(1)
const selectedUserId = ref(null)
const isDrawerOpen = ref(false)
let searchTimeout = null
let skipNextSearchWatch = false
let fetchRequestId = 0

const kpiCards = computed(() => [
  { key: 'total', label: 'Total Pengguna', value: stats.value.totalUsers, icon: Users, iconBg: 'bg-[#87d7ff]', valueClass: 'text-[#111111]' },
  { key: 'engineers', label: 'Engineer Aktif', value: stats.value.activeEngineers, icon: AudioLines, iconBg: 'bg-[#d8f3dc]', valueClass: 'text-[#111111]' },
  { key: 'suspended', label: 'Akun Ditangguhkan', value: stats.value.suspendedAccounts, icon: Ban, iconBg: stats.value.suspendedAccounts > 0 ? 'bg-[#ffcae6]' : 'bg-[#f5f3eb]', valueClass: stats.value.suspendedAccounts > 0 ? 'text-[#be123c]' : 'text-[#111111]' }
])

async function fetchUsers() {
  const reqId = ++fetchRequestId
  loading.value = true
  error.value = ''
  try {
    const params = { page: currentPage.value, limit: 20 }
    if (searchQuery.value.trim()) params.q = searchQuery.value.trim()
    if (selectedRole.value !== 'ALL') params.role = selectedRole.value
    if (selectedStatus.value !== 'ALL') params.status = selectedStatus.value
    const res = await axios.get('/api/v1/admin/users', { params })
    if (reqId !== fetchRequestId) return
    users.value = res.data.users || []
    pagination.value = res.data.pagination || { page: 1, limit: 20, total: 0, totalPages: 1 }
    stats.value = res.data.stats || { totalUsers: 0, activeEngineers: 0, suspendedAccounts: 0 }
  } catch (err) {
    if (reqId !== fetchRequestId) return
    console.error('Failed to fetch admin users:', err)
    error.value = err.response?.data?.error || 'Gagal memuat direktori pengguna'
  } finally {
    if (reqId === fetchRequestId) loading.value = false
  }
}

watch(searchQuery, () => {
  if (skipNextSearchWatch) { skipNextSearchWatch = false; return }
  clearTimeout(searchTimeout)
  searchTimeout = setTimeout(() => { currentPage.value = 1; fetchUsers() }, 300)
})

function selectRole(role) {
  if (selectedRole.value === role) return
  clearTimeout(searchTimeout)
  selectedRole.value = role
  currentPage.value = 1
  fetchUsers()
}

function selectStatus(status) {
  if (selectedStatus.value === status) return
  clearTimeout(searchTimeout)
  selectedStatus.value = status
  currentPage.value = 1
  fetchUsers()
}

function goToPage(page) {
  if (page >= 1 && page <= (pagination.value.totalPages || 1) && page !== currentPage.value) {
    currentPage.value = page
    fetchUsers()
  }
}

function clearFilters() {
  clearTimeout(searchTimeout)
  const hadSearch = searchQuery.value !== ''
  if (!hadSearch && selectedRole.value === 'ALL' && selectedStatus.value === 'ALL' && currentPage.value === 1) return
  if (hadSearch) skipNextSearchWatch = true
  searchQuery.value = ''
  selectedRole.value = 'ALL'
  selectedStatus.value = 'ALL'
  currentPage.value = 1
  fetchUsers()
}

function openManageUser(userId) {
  selectedUserId.value = userId
  isDrawerOpen.value = true
}

onMounted(fetchUsers)
onBeforeUnmount(() => clearTimeout(searchTimeout))
