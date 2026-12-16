
import { ref } from 'vue'

const props = defineProps({
  trackId: {
    type: [String, Number],
    required: true
  },
  initialMuted: {
    type: Boolean,
    default: false
  },
  initialSolo: {
    type: Boolean,
    default: false
  }
})

const emit = defineEmits(['toggle-mute', 'toggle-solo'])

const isMuted = ref(props.initialMuted)
const isSolo = ref(props.initialSolo)

function toggleMute() {
  isMuted.value = !isMuted.value
  emit('toggle-mute', { trackId: props.trackId, muted: isMuted.value })
}

function toggleSolo() {
  isSolo.value = !isSolo.value
  emit('toggle-solo', { trackId: props.trackId, solo: isSolo.value })
}
