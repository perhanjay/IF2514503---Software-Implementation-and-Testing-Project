
import { onMounted, onUnmounted } from 'vue'
import { SlidersHorizontal, X } from 'lucide-vue-next'

const props = defineProps({
  open: {
    type: Boolean,
    default: false
  },
  session: {
    type: Object,
    default: null
  },
  customSettings: {
    type: Object,
    required: true
  },
  isRepairing: {
    type: Boolean,
    default: false
  }
})

const emit = defineEmits(['close', 'submit'])

function handleKeyDown(e) {
  if (e.key === 'Escape' && props.open && !props.isRepairing) {
    emit('close')
  }
}

onMounted(() => window.addEventListener('keydown', handleKeyDown))
onUnmounted(() => window.removeEventListener('keydown', handleKeyDown))
