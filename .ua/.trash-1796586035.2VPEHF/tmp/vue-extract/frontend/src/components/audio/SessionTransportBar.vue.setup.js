
import { computed } from 'vue'

const props = defineProps({
  session: {
    type: Object,
    required: true
  }
})

const stereoCount = computed(() => {
  return props.session.tracks?.filter(t => t.isStereo).length || 0
})

const monoCount = computed(() => {
  return props.session.tracks?.filter(t => !t.isStereo).length || 0
})

const totalTracks = computed(() => {
  return props.session.tracks?.length || 0
})

const sampleRateLabel = computed(() => {
  const firstTrack = props.session.tracks?.[0]
  if (firstTrack?.sampleRate) {
    return `${(firstTrack.sampleRate / 1000).toFixed(1)} kHz`
  }
  return '48.0 kHz'
})

const bitDepthLabel = computed(() => {
  const firstTrack = props.session.tracks?.[0]
  return firstTrack?.bitDepth ? `${firstTrack.bitDepth}-bit` : '24-bit'
})
