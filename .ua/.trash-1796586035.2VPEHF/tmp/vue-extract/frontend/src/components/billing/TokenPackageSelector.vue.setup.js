
import { computed } from 'vue'
import { CreditCard, ExternalLink, Loader2, Receipt, RefreshCw, X, AlertTriangle } from 'lucide-vue-next'

const props = defineProps({
  packages: {
    type: Array,
    default: () => []
  },
  modelValue: {
    type: String,
    default: 'PKG-25'
  },
  loading: {
    type: Boolean,
    default: false
  },
  error: {
    type: String,
    default: ''
  },
  checkoutLoading: {
    type: Boolean,
    default: false
  },
  checkingStatus: {
    type: Boolean,
    default: false
  },
  activeOrder: {
    type: Object,
    default: null
  },
  isGuest: {
    type: Boolean,
    default: false
  }
})

const emit = defineEmits(['update:modelValue', 'checkout', 'check-status', 'cancel-order', 'retry'])

const bestValuePackageId = computed(() => {
  if (!props.packages.length) return null
  let best = props.packages[0]
  let lowestPerToken = best.priceIdr / best.tokens
  for (const pkg of props.packages) {
    const unitPrice = pkg.priceIdr / pkg.tokens
    if (unitPrice < lowestPerToken) {
      lowestPerToken = unitPrice
      best = pkg
    }
  }
  return best.id
})

function formatIdr(amount) {
  return Number(amount || 0).toLocaleString('id-ID')
}

function getBadgeMeta(pkg) {
  if (pkg.id === bestValuePackageId.value && props.packages.length > 1) {
    return { label: 'Paling Hemat', cls: 'bg-[#d8f3dc]' }
  }
  if (pkg.id === 'PKG-25') {
    return { label: 'Populer', cls: 'bg-[#87d7ff]' }
  }
  return null
}
