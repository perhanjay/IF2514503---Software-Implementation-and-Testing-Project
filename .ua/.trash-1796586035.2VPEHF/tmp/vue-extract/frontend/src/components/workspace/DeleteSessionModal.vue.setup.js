
import { onMounted, onUnmounted } from 'vue'
import { Trash2 } from 'lucide-vue-next'

const props = defineProps({
  session: {
    type: Object,
    default: null
  },
  isDeleting: {
    type: Boolean,
    default: false
  }
})

const emit = defineEmits(['close', 'confirm'])

function handleKeyDown(e) {
  if (e.key === 'Escape' && props.session && !props.isDeleting) {
    emit('close')
  }
}

onMounted(() => window.addEventListener('keydown', handleKeyDown))
onUnmounted(() => window.removeEventListener('keydown', handleKeyDown))
