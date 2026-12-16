
import { ref, computed } from 'vue'
import {
  AudioLines,
  Mic,
  Link2,
  ChevronDown,
  ChevronUp,
  AlertCircle,
  AlertTriangle,
  Zap,
  Ban,
  TrendingDown,
  Scale,
  CheckCircle2,
  Wrench
} from 'lucide-vue-next'
import LedPeakMeter from './audio/LedPeakMeter.vue'

const props = defineProps({
  track: {
    type: Object,
    required: true
  },
  diagnostic: {
    type: Object,
    default: null
  },
  pairedTrack: {
    type: Object,
    default: null
  },
  pairInfo: {
    type: Object,
    default: null
  }
})

const showDetails = ref(false)

const diag = computed(() => {
  return props.diagnostic || props.track?.diagnosticResult || null
})

// Phase correlation mapped to percentage 0% to 100% (-1.0 -> 0%, 0.0 -> 50%, +1.0 -> 100%)
const correlationPercent = computed(() => {
  const val = diag.value?.phaseCorrelation ?? 1.0
  return Math.max(0, Math.min(100, ((val + 1.0) / 2.0) * 100))
})

const phaseTone = computed(() => {
  const val = diag.value?.phaseCorrelation ?? 1.0
  if (val < 0.0) {
    return {
      pill: 'bg-[#ff82c2] border-[#111111] text-[#111111]',
      label: 'Fasa Batal (Out of Phase)'
    }
  }
  if (val < 0.4) {
    return {
      pill: 'bg-[#ffda40] border-[#111111] text-[#111111]',
      label: 'Stereo Lebar'
    }
  }
  return {
    pill: 'bg-[#5ad363] border-[#111111] text-[#111111]',
    label: 'Fasa Terpadu (In Phase)'
  }
})

const statusBadge = computed(() => {
  if (props.track?.status === 'REPAIRED' || props.track?.repairedStorageKey) {
    return {
      label: 'Telah Diperbaiki',
      pillClass: 'bg-[#5ad363] border-[#111111] text-[#111111] shadow-[1.5px_2px_0_#111111]'
    }
  }
  if (!diag.value) {
    return {
      label: 'Belum Dipindai',
      pillClass: 'bg-[#eaeef4] border-[#111111]/25 text-[#60605e]'
    }
  }
  const s = diag.value?.healthStatus || 'Clean'
  if (s === 'Critical') {
    return {
      label: 'Kritis',
      pillClass: 'bg-[#ff82c2] border-[#111111] text-[#111111] shadow-[1.5px_2px_0_#111111]'
    }
  } else if (s === 'Warning') {
    return {
      label: 'Perhatian',
      pillClass: 'bg-[#ffda40] border-[#111111] text-[#111111] shadow-[1.5px_2px_0_#111111]'
    }
  } else {
    return {
      label: 'Bersih',
      pillClass: 'bg-[#5ad363] border-[#111111] text-[#111111] shadow-[1.5px_2px_0_#111111]'
    }
  }
})

const hasAnyAnomalies = computed(() => {
  if (!diag.value) return false
  return Boolean(
    diag.value.hasPolarityInvert ||
    diag.value.hasFakeStereo ||
    diag.value.hasCombFiltering ||
    diag.value.hasClipping ||
    diag.value.hasSubRumble ||
    diag.value.hasDcOffset
  )
})
