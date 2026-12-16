
import { computed } from 'vue'
import { RefreshCw, Zap } from 'lucide-vue-next'

const props = defineProps({
  score: {
    type: Number,
    default: 100
  },
  rating: {
    type: String,
    default: 'EXCELLENT'
  },
  ratingLabel: {
    type: String,
    default: 'Optimal & Siap Mix'
  },
  totalTracks: {
    type: Number,
    default: 0
  },
  cleanTracks: {
    type: Number,
    default: 0
  },
  warningTracks: {
    type: Number,
    default: 0
  },
  criticalTracks: {
    type: Number,
    default: 0
  },
  estimatedTokens: {
    type: Number,
    default: 1
  },
  isRescanning: {
    type: Boolean,
    default: false
  }
})

const emit = defineEmits(['rescan'])

const colorConfig = computed(() => {
  if (props.score >= 90) {
    return {
      scoreText: 'text-[#5ad363]',
      badgeBg: 'bg-[#5ad363]/20',
      badgeBorder: 'border-[#111111]/20',
      badgeText: 'text-emerald-900'
    }
  } else if (props.score >= 65) {
    return {
      scoreText: 'text-[#ffda40]',
      badgeBg: 'bg-[#ffda40]/45',
      badgeBorder: 'border-[#111111]/20',
      badgeText: 'text-amber-950'
    }
  } else {
    return {
      scoreText: 'text-rose-300',
      badgeBg: 'bg-[#ff82c2]/30',
      badgeBorder: 'border-[#111111]/20',
      badgeText: 'text-rose-950'
    }
  }
})
