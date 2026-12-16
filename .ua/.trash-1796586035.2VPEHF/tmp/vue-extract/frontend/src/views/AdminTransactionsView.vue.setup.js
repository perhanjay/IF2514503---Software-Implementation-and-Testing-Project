
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import axios from 'axios'
import { AlertTriangle, ArrowDownLeft, Coins, Flame, Gift, RefreshCw, Search, X } from 'lucide-vue-next'
import AppNavbar from '../components/AppNavbar.vue'
import AdminTransactionsDirectory from '../components/admin/AdminTransactionsDirectory.vue'
import UserSupportDrawer from '../components/admin/UserSupportDrawer.vue'
import { formatNumberId } from '../utils/adminFormatters'

const TYPE_FILTER_OPTIONS = [
  { id: 'ALL', label: 'Semua' },
  { id: 'TOPUP', label: 'Top-Up' },
  { id: 'DEDUCTION', label: 'Pemakaian' },
  { id: 'WELCOME_GRANT', label: 'Bonus & Klaim' },
  { id: 'REFUND', label: 'Pengembalian' }
]

const transactions = ref([])
const metrics = ref({ totalInCirculation: 0, totalPurchased: 0, totalBurned: 0, totalGrants: 0 })
const pagination = ref({ page: 1, limit: 20, total: 0, totalPages: 1 })
const loading = ref(false)
const error = ref('')
const searchQuery = ref('')
const selectedType = ref('ALL')
const currentPage = ref(1)
const selectedUserId = ref(null)
const isDrawerOpen = ref(false)
let searchTimeout = null
let skipNextSearchWatch = false
let fetchRequestId = 0

const kpiCards = computed(() => [
  { key: 'circulation', label: 'Total Beredar', value: metrics.value.totalInCirculation, icon: Coins, iconBg: 'bg-[#87d7ff]' },
  { key: 'purchased', label: 'Total Pembelian', value: metrics.value.totalPurchased, icon: ArrowDownLeft, iconBg: 'bg-[#d8f3dc]' },
  { key: 'burned', label: 'Total Konsumsi DSP', value: metrics.value.totalBurned, icon: Flame, iconBg: 'bg-[#ffcae6]' },
  { key: 'grants', label: 'Hibah & Bonus', value: metrics.value.totalGrants, icon: Gift, iconBg: 'bg-[#fff099]' }
])

async function fetchTransactions() {
  const reqId = ++fetchRequestId
  loading.value = true
  error.value = ''
  try {
    const params = { page: currentPage.value, limit: 20 }
    if (searchQuery.value.trim()) params.q = searchQuery.value.trim()
    if (selectedType.value !== 'ALL') params.type = selectedType.value
    const res = await axios.get('/api/v1/admin/transactions', { params })
    if (reqId !== fetchRequestId) return
    transactions.value = res.data.transactions || []
    pagination.value = res.data.pagination || { page: 1, limit: 20, total: 0, totalPages: 1 }
    metrics.value = res.data.metrics || { totalInCirculation: 0, totalPurchased: 0, totalBurned: 0, totalGrants: 0 }
  } catch (err) {
    if (reqId !== fetchRequestId) return
    console.error('Failed to fetch admin transactions:', err)
    error.value = err.response?.data?.error || 'Gagal memuat rekam jejak transaksi token'
  } finally {
    if (reqId === fetchRequestId) loading.value = false
  }
}

watch(searchQuery, () => {
  if (skipNextSearchWatch) { skipNextSearchWatch = false; return }
  clearTimeout(searchTimeout)
  searchTimeout = setTimeout(() => { currentPage.value = 1; fetchTransactions() }, 300)
})

function selectType(typeId) {
  if (selectedType.value === typeId) return
  clearTimeout(searchTimeout)
  selectedType.value = typeId
  currentPage.value = 1
  fetchTransactions()
}

function goToPage(page) {
  if (page >= 1 && page <= (pagination.value.totalPages || 1) && page !== currentPage.value) {
    currentPage.value = page
    fetchTransactions()
  }
}

function clearFilters() {
  clearTimeout(searchTimeout)
  const hadSearch = searchQuery.value !== ''
  if (!hadSearch && selectedType.value === 'ALL' && currentPage.value === 1) return
  if (hadSearch) skipNextSearchWatch = true
  searchQuery.value = ''
  selectedType.value = 'ALL'
  currentPage.value = 1
  fetchTransactions()
}

function openUserDrawer(userId) {
  if (!userId) return
  selectedUserId.value = userId
  isDrawerOpen.value = true
}

onMounted(fetchTransactions)
onBeforeUnmount(() => clearTimeout(searchTimeout))
