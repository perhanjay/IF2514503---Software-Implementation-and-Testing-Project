<script setup>
import { ref, computed, watch, onMounted, onUnmounted } from 'vue'

const props = defineProps({
  peaks: {
    type: Array,
    default: () => []
  },
  durationSec: {
    type: Number,
    default: 0
  },
  currentTimeSec: {
    type: Number,
    default: 0
  },
  isPlaying: {
    type: Boolean,
    default: false
  },
  variant: {
    type: String,
    default: 'master',
    validator: (v) => v === 'master' || v === 'mini'
  },
  dimmed: {
    type: Boolean,
    default: false
  },
  showRuler: {
    type: Boolean,
    default: null
  },
  ariaLabel: {
    type: String,
    default: 'Waveform pemutar audio'
  }
})

const emit = defineEmits(['seek'])

const containerRef = ref(null)
const canvasRef = ref(null)
const canvasCssWidth = ref(0)
const canvasCssHeight = ref(0)
const hoverState = ref({ active: false, x: 0, timeSec: 0 })

let resizeObserver = null
let isDragging = false
let rafId = null

const effectiveShowRuler = computed(() => {
  if (typeof props.showRuler === 'boolean') return props.showRuler
  return props.variant === 'master'
})

function clamp(val, min, max) {
  return Math.min(Math.max(val, min), max)
}

function formatTimecode(seconds) {
  const safe = Math.max(0, Number(seconds) || 0)
  const mins = Math.floor(safe / 60)
  const secs = Math.floor(safe % 60)
  const tenths = Math.floor((safe % 1) * 10)
  return `${mins}:${String(secs).padStart(2, '0')}.${tenths}`
}

const rulerTicks = computed(() => {
  const dur = Number(props.durationSec) || 0
  const count = 4
  const ticks = []
  for (let i = 0; i <= count; i++) {
    const ratio = i / count
    ticks.push({
      percent: ratio * 100,
      label: formatTimecode(dur * ratio)
    })
  }
  return ticks
})

function drawRoundedRect(ctx, x, y, w, h, radius) {
  const r = Math.min(radius, w / 2, h / 2)
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.lineTo(x + w - r, y)
  ctx.quadraticCurveTo(x + w, y, x + w, y + r)
  ctx.lineTo(x + w, y + h - r)
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h)
  ctx.lineTo(x + r, y + h)
  ctx.quadraticCurveTo(x, y + h, x, y + h - r)
  ctx.lineTo(x, y + r)
  ctx.quadraticCurveTo(x, y, x + r, y)
  ctx.closePath()
}

function renderCanvas() {
  const canvas = canvasRef.value
  if (!canvas) return
  const width = canvasCssWidth.value
  const height = canvasCssHeight.value
  if (width <= 0 || height <= 0) return

  const dpr = Math.min(window.devicePixelRatio || 1, 3)
  const targetW = Math.round(width * dpr)
  const targetH = Math.round(height * dpr)
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW
    canvas.height = targetH
  }

  const ctx = canvas.getContext('2d')
  if (!ctx) return

  const isMini = props.variant === 'mini'

  ctx.save()
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)

  // 1. Light studio paper surface (#fcfcfb)
  ctx.fillStyle = '#fcfcfb'
  ctx.fillRect(0, 0, width, height)

  const vPad = isMini ? 4 : 8
  const waveTop = vPad
  const waveHeight = Math.max(12, height - vPad * 2)
  const centerY = waveTop + waveHeight / 2
  const maxHalfH = waveHeight / 2

  // 2. Crisp light-paper grid lines
  ctx.strokeStyle = isMini ? 'rgba(17, 17, 17, 0.06)' : 'rgba(17, 17, 17, 0.08)'
  ctx.lineWidth = 1

  const hLines = isMini
    ? [centerY]
    : [centerY, centerY - maxHalfH * 0.5, centerY + maxHalfH * 0.5, waveTop, waveTop + waveHeight]

  for (const ly of hLines) {
    ctx.beginPath()
    ctx.moveTo(0, Math.round(ly) + 0.5)
    ctx.lineTo(width, Math.round(ly) + 0.5)
    ctx.stroke()
  }

  const gridCols = isMini ? 4 : 5
  for (let i = 1; i < gridCols; i++) {
    const gx = Math.round((i / gridCols) * width) + 0.5
    ctx.beginPath()
    ctx.moveTo(gx, 0)
    ctx.lineTo(gx, height)
    ctx.stroke()
  }

  const dur = Number(props.durationSec) || 0
  const peaks = Array.isArray(props.peaks) ? props.peaks : []

  if (peaks.length === 0 || dur <= 0) {
    if (!isMini) {
      ctx.fillStyle = '#60605e'
      ctx.font = '600 10px "JetBrains Mono", ui-monospace, monospace'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText('MEMUAT SINYAL GELOMBANG...', width / 2, centerY)
    }
    ctx.restore()
    return
  }

  const playRatio = clamp((Number(props.currentTimeSec) || 0) / dur, 0, 1)
  const playheadX = clamp(playRatio * width, 1, width - 1)

  // 3. Subtle played-region progress wash
  if (playheadX > 1) {
    ctx.fillStyle = props.dimmed ? 'rgba(2, 132, 199, 0.03)' : 'rgba(2, 132, 199, 0.07)'
    ctx.fillRect(0, 0, playheadX, height)
  }

  // 4. Signal Blue rounded vertical amplitude bars (#0284c7)
  const barWidth = isMini ? 2 : 2.5
  const barGap = isMini ? 1.25 : 1.5
  const barRadius = isMini ? 1 : 1.25
  const step = barWidth + barGap
  const barCount = Math.max(1, Math.floor(width / step))

  ctx.fillStyle = props.dimmed ? 'rgba(2, 132, 199, 0.28)' : '#0284c7'

  for (let i = 0; i < barCount; i++) {
    const x = i * step
    const binStart = Math.floor((i / barCount) * peaks.length)
    const binEnd = Math.max(binStart + 1, Math.floor(((i + 1) / barCount) * peaks.length))

    let peakVal = 0
    for (let j = binStart; j < binEnd && j < peaks.length; j++) {
      const val = Math.abs(Number(peaks[j]) || 0)
      if (val > peakVal) peakVal = val
    }
    peakVal = clamp(peakVal, 0, 1)

    const barH = Math.max(2, peakVal * waveHeight * 0.94)
    const barY = centerY - barH / 2
    drawRoundedRect(ctx, x, barY, barWidth, barH, barRadius)
    ctx.fill()
  }

  // 5. Hover seek guide hairline & timestamp tag (master variant)
  if (!isMini && hoverState.value.active && !isDragging) {
    const hx = clamp(hoverState.value.x, 1, width - 1)
    ctx.save()
    ctx.strokeStyle = 'rgba(17, 17, 17, 0.24)'
    ctx.lineWidth = 1
    ctx.setLineDash([3, 3])
    ctx.beginPath()
    ctx.moveTo(hx, 0)
    ctx.lineTo(hx, height)
    ctx.stroke()
    ctx.restore()
  }

  // 6. Ember Orange Playhead Cursor (#ff5a2c)
  ctx.save()
  if (props.isPlaying && !props.dimmed) {
    ctx.shadowColor = 'rgba(255, 90, 44, 0.4)'
    ctx.shadowBlur = isMini ? 3 : 5
  }
  ctx.strokeStyle = '#ff5a2c'
  ctx.lineWidth = isMini ? 1.5 : 2
  ctx.beginPath()
  ctx.moveTo(playheadX, 0)
  ctx.lineTo(playheadX, height)
  ctx.stroke()

  const capHalfW = isMini ? 3.5 : 5
  const capH = isMini ? 5 : 7
  ctx.fillStyle = '#ff5a2c'
  ctx.beginPath()
  ctx.moveTo(playheadX - capHalfW, 0)
  ctx.lineTo(playheadX + capHalfW, 0)
  ctx.lineTo(playheadX, capH)
  ctx.closePath()
  ctx.fill()
  ctx.restore()

  ctx.restore()
}

function scheduleRender() {
  if (rafId !== null) return
  rafId = requestAnimationFrame(() => {
    rafId = null
    renderCanvas()
  })
}

function updateCanvasSize() {
  const el = containerRef.value
  if (!el) return
  canvasCssWidth.value = el.clientWidth
  canvasCssHeight.value = el.clientHeight
  scheduleRender()
}

function seekFromClientX(clientX) {
  const canvas = canvasRef.value
  const dur = Number(props.durationSec) || 0
  if (!canvas || dur <= 0) return
  const rect = canvas.getBoundingClientRect()
  if (rect.width <= 0) return
  const ratio = clamp((clientX - rect.left) / rect.width, 0, 1)
  emit('seek', ratio * dur)
}

function handleWindowPointerMove(e) {
  if (!isDragging) return
  seekFromClientX(e.clientX)
}

function stopDragging() {
  if (!isDragging) return
  isDragging = false
  window.removeEventListener('pointermove', handleWindowPointerMove)
  window.removeEventListener('pointerup', stopDragging)
  window.removeEventListener('pointercancel', stopDragging)
}

function handlePointerDown(e) {
  if (typeof e.button === 'number' && e.button !== 0) return
  const dur = Number(props.durationSec) || 0
  if (dur <= 0) return
  e.preventDefault()
  isDragging = true
  seekFromClientX(e.clientX)
  window.addEventListener('pointermove', handleWindowPointerMove)
  window.addEventListener('pointerup', stopDragging)
  window.addEventListener('pointercancel', stopDragging)
}

function handlePointerMove(e) {
  if (props.variant === 'mini') return
  const canvas = canvasRef.value
  const dur = Number(props.durationSec) || 0
  if (!canvas || dur <= 0) return
  const rect = canvas.getBoundingClientRect()
  if (rect.width <= 0) return
  const x = clamp(e.clientX - rect.left, 0, rect.width)
  hoverState.value = {
    active: true,
    x,
    timeSec: (x / rect.width) * dur
  }
  scheduleRender()
}

function handlePointerLeave() {
  if (!hoverState.value.active) return
  hoverState.value = { active: false, x: 0, timeSec: 0 }
  scheduleRender()
}

function handleKeydown(e) {
  const dur = Number(props.durationSec) || 0
  if (dur <= 0) return
  const step = e.shiftKey ? 5 : 2
  const current = clamp(Number(props.currentTimeSec) || 0, 0, dur)

  if (e.key === 'ArrowRight') {
    e.preventDefault()
    emit('seek', clamp(current + step, 0, dur))
  } else if (e.key === 'ArrowLeft') {
    e.preventDefault()
    emit('seek', clamp(current - step, 0, dur))
  } else if (e.key === 'Home') {
    e.preventDefault()
    emit('seek', 0)
  } else if (e.key === 'End') {
    e.preventDefault()
    emit('seek', dur)
  }
}

watch(
  () => props.peaks,
  () => {
    scheduleRender()
  },
  { deep: true }
)

watch(
  () => [props.durationSec, props.currentTimeSec, props.isPlaying, props.dimmed, props.variant],
  () => {
    scheduleRender()
  }
)

onMounted(() => {
  updateCanvasSize()
  if (typeof ResizeObserver !== 'undefined' && containerRef.value) {
    resizeObserver = new ResizeObserver(() => {
      updateCanvasSize()
    })
    resizeObserver.observe(containerRef.value)
  }
})

onUnmounted(() => {
  stopDragging()
  if (resizeObserver) {
    resizeObserver.disconnect()
    resizeObserver = null
  }
  if (rafId !== null) {
    cancelAnimationFrame(rafId)
    rafId = null
  }
})
</script>

<template>
  <div class="w-full select-none">
    <!-- Optional Top JetBrains Mono Time Ruler (Master Variant) -->
    <div v-if="effectiveShowRuler" class="relative h-4 mb-1 flex items-end">
      <div
        v-for="(tick, idx) in rulerTicks"
        :key="idx"
        class="absolute bottom-0 font-telemetry text-[10px] font-bold leading-none text-[#60605e] tabular-nums pointer-events-none"
        :style="{
          left: `${tick.percent}%`,
          transform: idx === 0 ? 'translateX(0%)' : idx === rulerTicks.length - 1 ? 'translateX(-100%)' : 'translateX(-50%)'
        }"
      >
        {{ tick.label }}
      </div>
    </div>

    <!-- HiDPI Waveform Surface -->
    <div
      ref="containerRef"
      tabindex="0"
      role="slider"
      :aria-label="ariaLabel"
      aria-valuemin="0"
      :aria-valuemax="durationSec || 0"
      :aria-valuenow="currentTimeSec || 0"
      @keydown="handleKeydown"
      class="relative w-full overflow-hidden border-[1.5px] border-[#111111] bg-[#fcfcfb] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#20afff]"
      :class="variant === 'mini' ? 'h-11 rounded-[8px]' : 'h-24 sm:h-28 rounded-[10px]'"
    >
      <canvas
        ref="canvasRef"
        class="block w-full h-full touch-none"
        :class="durationSec > 0 ? 'cursor-pointer' : 'cursor-default'"
        @pointerdown="handlePointerDown"
        @pointermove="handlePointerMove"
        @pointerleave="handlePointerLeave"
      />

      <!-- Floating hover time readout (Master Variant) -->
      <div
        v-if="variant === 'master' && hoverState.active && durationSec > 0"
        class="pointer-events-none absolute top-1.5 right-2 rounded-full bg-white/95 border border-[#111111]/80 px-2 py-0.5 font-telemetry text-[10px] font-bold text-[#111111] leading-none tabular-nums"
      >
        {{ formatTimecode(hoverState.timeSec) }}
      </div>
    </div>
  </div>
</template>
