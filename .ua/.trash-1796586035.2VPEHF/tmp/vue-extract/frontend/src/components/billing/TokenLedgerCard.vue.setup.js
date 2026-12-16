
import { ref, computed } from 'vue'
import {
  History,
  RefreshCw,
  ArrowDownLeft,
  ArrowUpRight,
  Gift,
  Sparkles,
  RotateCcw,
  AlertTriangle,
  ChevronDown,
  ChevronUp
} from 'lucide-vue-next'

const props = defineProps({
  transactions: {
    type: Array,
    default: () => []
  },
  loading: {
    type: Boolean,
    default: false
  },
  error: {
    type: String,
    default: ''
  }
})

const emit = defineEmits(['refresh'])

const activeFilter = ref('all') // 'all' | 'credit' | 'debit'
const showAll = ref(false)
const INITIAL_VISIBLE = 6

const filterTabs = [
  { id: 'all', label: 'Semua' },
  { id: 'credit', label: 'Token Masuk' },
  { id: 'debit', label: 'Pemakaian' }
]

const filteredTransactions = computed(() => {
  const list = Array.isArray(props.transactions) ? props.transactions : []
  if (activeFilter.value === 'credit') {
    return list.filter(tx => Number(tx.amount) > 0)
  }
  if (activeFilter.value === 'debit') {
    return list.filter(tx => Number(tx.amount) < 0)
  }
  return list
})

const visibleTransactions = computed(() => {
  if (showAll.value) return filteredTransactions.value
  return filteredTransactions.value.slice(0, INITIAL_VISIBLE)
})

const hasOverflow = computed(() => filteredTransactions.value.length > INITIAL_VISIBLE)

function setFilter(filterId) {
  activeFilter.value = filterId
  showAll.value = false
}

function getTxMeta(tx) {
  const desc = tx?.description || ''
  if (tx?.type === 'TOPUP') {
    return {
      label: 'Top-Up Paket',
      badgeClass: 'bg-[#d8f3dc]',
      icon: ArrowDownLeft
    }
  }
  if (tx?.type === 'WELCOME_GRANT') {
    if (desc.includes('Klaim Harian') || desc === 'DAILY_FREE_CLAIM') {
      return {
        label: 'Klaim Harian',
        badgeClass: 'bg-[#fff099]',
        icon: Gift
      }
    }
    return {
      label: 'Bonus Selamat Datang',
      badgeClass: 'bg-[#87d7ff]',
      icon: Sparkles
    }
  }
  if (tx?.type === 'REFUND') {
    return {
      label: 'Pengembalian Token',
      badgeClass: 'bg-[#fff099]',
      icon: RotateCcw
    }
  }
  return {
    label: 'Pemrosesan Sesi',
    badgeClass: 'bg-[#ffcae6]',
    icon: ArrowUpRight
  }
}

function cleanDescription(tx) {
  const raw = (tx?.description || '').trim()
  if (!raw || raw === 'DAILY_FREE_CLAIM') {
    return getTxMeta(tx).label
  }
  return raw.replace(/^\[Klaim Harian\]\s*/i, '')
}

function formatDateTime(isoDate) {
  if (!isoDate) return '-'
  const date = new Date(isoDate)
  if (Number.isNaN(date.getTime())) return '-'
  return new Intl.DateTimeFormat('id-ID', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  }).format(date)
}
