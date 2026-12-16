
import { computed } from 'vue'

const props = defineProps({
  value: {
    type: Number,
    default: null
  },
  isClipped: {
    type: Boolean,
    default: false
  },
  segmentsCount: {
    type: Number,
    default: 10
  }
})

// Segment calibration thresholds (in dBFS)
// -36, -24, -18, -12, -9, -6, -3, -1.5, -0.5, 0 (Clip)
const thresholds = [-36, -24, -18, -12, -9, -6, -3, -1.5, -0.5, 0]

const segments = computed(() => {
  const currentVal = props.value !== null ? props.value : -60

  return thresholds.map((thresh, idx) => {
    const isLit = currentVal >= thresh || (idx === 9 && props.isClipped)
    
    // Color mapping by zone (high-contrast on light studio meter slot)
    // 0 to 6 (<= -3 dBFS): Safe crisp green
    // 7 & 8 (-1.5 to -0.5 dBFS): Caution amber
    // 9 (>= 0 dBFS): Danger / Clipping Crimson
    let activeClass = 'bg-[#22c55e] border border-[#111111]/35'
    if (idx >= 7 && idx <= 8) {
      activeClass = 'bg-[#ffda40] border border-[#111111]/45'
    } else if (idx === 9) {
      activeClass = 'bg-[#ef4444] border border-[#111111]/45 shadow-[0_0_5px_rgba(239,68,68,0.45)]'
    }

    return {
      threshold: thresh,
      isLit,
      activeClass,
      inactiveClass: 'bg-[#d4d4d0]/75'
    }
  })
})
