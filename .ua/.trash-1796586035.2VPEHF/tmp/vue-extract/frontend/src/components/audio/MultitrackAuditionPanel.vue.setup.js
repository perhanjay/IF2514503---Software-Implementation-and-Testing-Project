
import { ref, computed, onMounted, onUnmounted, watch } from 'vue'
import axios from 'axios'
import { useMultitrackPlayer } from '../../composables/useMultitrackPlayer'
import { mixWaveformPeaks } from '../../utils/waveformPeaks'
import GoniometerVisualizer from './GoniometerVisualizer.vue'
import LedPeakMeter from './LedPeakMeter.vue'
import TrackTallyButtons from './TrackTallyButtons.vue'
import WaveformPlayerCanvas from './WaveformPlayerCanvas.vue'

const props = defineProps({
  session: {
    type: Object,
    required: true
  },
  isOpen: {
    type: Boolean,
    default: true
  }
})

const emit = defineEmits(['close'])

const player = useMultitrackPlayer()

// Auto-pause bila panel ditutup (v-show = false) & auto-reload jika dibuka kembali dan ada perbaikan baru
watch(() => props.isOpen, (open) => {
  if (!open && player.isPlaying.value) {
    player.pause()
  } else if (open) {
    const hasPendingRepaired = player.tracks.value.some(t => !t.hasRepairedAudio)
    if (props.session?.status === 'REPAIRED' && hasPendingRepaired && !isFetchingSources.value && !player.isLoading.value) {
      loadAudioSources()
    }
  }
})

// Watcher: jika status sesi berubah menjadi REPAIRED atau data sesi di-update dari luar (repair auto/custom)
watch(
  [() => props.session?.status, () => props.session?.updatedAt],
  ([newStatus, newUpdated], [oldStatus, oldUpdated]) => {
    if (newStatus === 'REPAIRED' && (oldStatus !== 'REPAIRED' || newUpdated !== oldUpdated)) {
      loadAudioSources()
    }
  }
)

const isFetchingSources = ref(false)
const fetchError = ref(null)

const hasAnyRepairedAudio = computed(() => {
  return player.tracks.value.some(t => t.hasRepairedAudio)
})

const hasAnySolo = computed(() => {
  return player.tracks.value.some(t => Boolean(t.isSolo))
})

const masterPeaks = computed(() => {
  return mixWaveformPeaks(player.tracks.value, player.playbackMode.value, 360)
})

function isTrackDimmed(track) {
  return Boolean(track.isMuted || (hasAnySolo.value && !track.isSolo))
}

function getTrackPeaks(track) {
  if (player.playbackMode.value === 'B') {
    return track.repairedPeaks || track.rawPeaks || []
  }
  return track.rawPeaks || track.repairedPeaks || []
}

// Format waktu mm:ss.ms
function formatTime(sec) {
  if (isNaN(sec) || sec < 0) return '00:00.0'
  const mins = Math.floor(sec / 60)
  const secs = Math.floor(sec % 60)
  const tenths = Math.floor((sec % 1) * 10)
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${tenths}`
}

async function loadAudioSources() {
  isFetchingSources.value = true
  fetchError.value = null
  try {
    const res = await axios.get(`/api/v1/sessions/${props.session.id}/audio-sources`, {
      params: { _t: Date.now() }
    })
    const tracksData = res.data.tracks || []
    if (tracksData.length === 0) {
      throw new Error('Tidak ada stem audio yang tersedia pada sesi ini.')
    }
    await player.loadSessionAudio(tracksData)
  } catch (err) {
    console.error('Gagal mengambil audio sources:', err)
    fetchError.value = err.response?.data?.error || err.message || 'Gagal memuat sumber audio'
  } finally {
    isFetchingSources.value = false
  }
}

function handleKeydown(e) {
  if (!props.isOpen) return
  if (['INPUT', 'TEXTAREA'].includes(e.target.tagName)) return

  if (e.code === 'Space') {
    e.preventDefault()
    if (player.isPlaying.value) {
      player.pause()
    } else {
      player.play()
    }
  } else if (e.key === 'a' || e.key === 'A') {
    player.setPlaybackMode('A')
  } else if (e.key === 'b' || e.key === 'B') {
    player.setPlaybackMode('B')
  } else if (e.key === 'm' || e.key === 'M') {
    player.toggleMonoCheck()
  }
}

onMounted(() => {
  window.addEventListener('keydown', handleKeydown)
  loadAudioSources()
})

onUnmounted(() => {
  window.removeEventListener('keydown', handleKeydown)
  player.dispose()
})
