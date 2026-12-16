
import { onMounted, onUnmounted } from 'vue'
import { Coins, ArrowRight, UserPlus, X } from 'lucide-vue-next'

const props = defineProps({
  open: {
    type: Boolean,
    default: false
  },
  message: {
    type: String,
    default: ''
  },
  balance: {
    type: Number,
    default: 0
  },
  isGuest: {
    type: Boolean,
    default: false
  }
})

const emit = defineEmits(['close', 'go-billing', 'go-register'])

function handleKeyDown(e) {
  if (e.key === 'Escape' && props.open) {
    emit('close')
  }
}

onMounted(() => window.addEventListener('keydown', handleKeyDown))
onUnmounted(() => window.removeEventListener('keydown', handleKeyDown))
