
import { ref, computed, watch } from 'vue'
import { Play, Pause, Loader2, Pencil, Check, X, Link2 } from 'lucide-vue-next'
import { useStemAudioPlayer, formatTime } from '../composables/useStemAudioPlayer'
import RetroSelect from './ui/RetroSelect.vue'

const props = defineProps({
  track: {
    type: Object,
    required: true
  },
  sessionId: {
    type: String,
    default: ''
  },
  pairedTrack: {
    type: Object,
    default: null
  },
  pairInfo: {
    type: Object,
    default: null
  },
  availableTracks: {
    type: Array,
    default: () => []
  }
})

const emit = defineEmits(['update-label', 'unpair', 'create-pair'])

const player = useStemAudioPlayer()

const isEditing = ref(false)
const selectedLabel = ref(props.track.instrumentLabel || props.track.detectedLabel || 'Other')

const instrumentCategories = [
  { label: 'Drums: Kick', value: 'Drums: Kick' },
  { label: 'Drums: Snare', value: 'Drums: Snare' },
  { label: 'Drums: Hi-Hat', value: 'Drums: Hi-Hat' },
  { label: 'Drums: Toms', value: 'Drums: Toms' },
  { label: 'Drums: Overhead', value: 'Drums: Overhead' },
  { label: 'Bass', value: 'Bass' },
  { label: 'Guitars: Electric', value: 'Guitars: Electric' },
  { label: 'Guitars: Acoustic', value: 'Guitars: Acoustic' },
  { label: 'Vocals: Lead', value: 'Vocals: Lead' },
  { label: 'Vocals: Backing', value: 'Vocals: Backing' },
  { label: 'Keys / Synth', value: 'Keys / Synth' },
  { label: 'Other', value: 'Other' }
]

function openEdit() {
  selectedLabel.value = props.track.instrumentLabel || props.track.detectedLabel || 'Other'
  isEditing.value = true
}

function cancelEdit() {
  selectedLabel.value = props.track.instrumentLabel || props.track.detectedLabel || 'Other'
  isEditing.value = false
}

watch(() => props.track.instrumentLabel, (newVal) => {
  if (!isEditing.value) {
    selectedLabel.value = newVal || props.track.detectedLabel || 'Other'
  }
})

const confidenceScore = computed(() => {
  const conf = props.track.waveformPeaksJson?.confidence ?? props.track.confidenceScore ?? props.track.confidence
  if (conf !== undefined && conf !== null) {
    return conf <= 1 ? Math.round(conf * 100) : Math.round(conf)
  }
  return props.track.detectedLabel ? 92 : 50
})

const isNeedsReview = computed(() => {
  return confidenceScore.value < 80
})

function saveLabel() {
  emit('update-label', { trackId: props.track.id, label: selectedLabel.value })
  isEditing.value = false
}

// Audio Player Computed Properties & Handlers
const isActiveThis = computed(() => player.currentPlayingTrackId.value === props.track.id)
const isPlayingThis = computed(() => isActiveThis.value && player.isPlaying.value)
const isLoadingThis = computed(() => isActiveThis.value && player.isLoading.value)

const trackDuration = computed(() => {
  if (player.duration.value && !isNaN(player.duration.value) && player.duration.value > 0) {
    return player.duration.value
  }
  return props.track.durationSec || 0
})

function handlePlayToggle() {
  const sId = props.sessionId || props.track.sessionId
  player.togglePlay(sId, props.track)
}

function handleSeek(e) {
  const val = parseFloat(e.target.value)
  player.seek(val)
}
