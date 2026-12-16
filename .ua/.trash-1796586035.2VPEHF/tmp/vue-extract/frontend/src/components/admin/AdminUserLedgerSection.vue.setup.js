
import { computed } from 'vue'
import { History, ArrowDownLeft, ArrowUpRight, Gift, RotateCcw, Coins } from 'lucide-vue-next'
import {
  getAdminTxMeta,
  formatDateTimeId,
  getTxAmountClass,
  formatTxSignedAmount
} from '../../utils/adminFormatters'

const props = defineProps({
  transactions: { type: Array, default: () => [] }
})

const TX_ICON_MAP = {
  TOPUP: ArrowDownLeft,
  DEDUCTION: ArrowUpRight,
  WELCOME_GRANT: Gift,
  REFUND: RotateCcw
}

const visibleTransactions = computed(() => {
  return Array.isArray(props.transactions) ? props.transactions.slice(0, 20) : []
})

function resolveTxIcon(type) {
  return (type && Object.hasOwn(TX_ICON_MAP, type)) ? TX_ICON_MAP[type] : Coins
}
