
import { ref, computed } from 'vue'
import { Coins, RotateCw, AlertTriangle } from 'lucide-vue-next'
import { formatNumberId } from '../../utils/adminFormatters'

const props = defineProps({
  balance: { type: Number, default: 0 },
  loading: { type: Boolean, default: false }
})

const emit = defineEmits(['submit'])

const TYPE_OPTIONS = [
  { value: 'TOPUP', label: 'Top-Up (+)', activeClass: 'bg-[#d8f3dc] text-[#111111] shadow-[1.5px_2px_0_#111111]' },
  { value: 'REFUND', label: 'Refund (+)', activeClass: 'bg-[#87d7ff] text-[#111111] shadow-[1.5px_2px_0_#111111]' },
  { value: 'DEDUCTION', label: 'Potong (-)', activeClass: 'bg-[#ffcae6] text-[#111111] shadow-[1.5px_2px_0_#111111]' }
]

const type = ref('TOPUP')
const amount = ref(1)
const description = ref('')

const parsedAmount = computed(() => Number(amount.value))
const isAmountValid = computed(() => Number.isInteger(parsedAmount.value) && parsedAmount.value >= 1)
const isDescriptionValid = computed(() => description.value.trim().length >= 5)
const isInsufficientBalance = computed(() => {
  return type.value === 'DEDUCTION' && Number.isFinite(parsedAmount.value) && parsedAmount.value > props.balance
})

const projectedBalance = computed(() => {
  const delta = isAmountValid.value ? parsedAmount.value : 0
  return type.value === 'DEDUCTION' ? props.balance - delta : props.balance + delta
})

const canSubmit = computed(() => {
  return !props.loading && isAmountValid.value && isDescriptionValid.value && !isInsufficientBalance.value
})

function resetForm() {
  amount.value = 1
  description.value = ''
}

function handleSubmit() {
  if (!canSubmit.value) return
  emit('submit', {
    amount: parsedAmount.value,
    type: type.value,
    description: description.value.trim()
  })
}

defineExpose({ resetForm })
