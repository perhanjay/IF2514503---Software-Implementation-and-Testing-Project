
import { computed } from 'vue'
import { CheckCircle2, AlertTriangle, AlertCircle, Coins } from 'lucide-vue-next'

const props = defineProps({
  balance: {
    type: Number,
    default: 0
  },
  transactions: {
    type: Array,
    default: () => []
  },
  loading: {
    type: Boolean,
    default: false
  }
})

const statusMeta = computed(() => {
  if (props.balance <= 0) {
    return {
      label: 'Kuota Habis',
      pillClass: 'bg-[#ffcae6] text-[#111111]',
      icon: AlertCircle
    }
  }
  if (props.balance === 1) {
    return {
      label: 'Saldo Menipis',
      pillClass: 'bg-[#fff099] text-[#111111]',
      icon: AlertTriangle
    }
  }
  return {
    label: 'Siap Digunakan',
    pillClass: 'bg-[#d8f3dc] text-[#111111]',
    icon: CheckCircle2
  }
})

const ledgerSummary = computed(() => {
  const list = Array.isArray(props.transactions) ? props.transactions : []
  let totalCredit = 0
  let totalDebit = 0
  for (const tx of list) {
    const amt = Number(tx?.amount || 0)
    if (amt > 0) totalCredit += amt
    else if (amt < 0) totalDebit += Math.abs(amt)
  }
  return { totalCredit, totalDebit }
})
