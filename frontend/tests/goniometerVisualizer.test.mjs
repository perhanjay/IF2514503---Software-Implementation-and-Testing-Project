import { createApp, nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import GoniometerVisualizer from '../src/components/audio/GoniometerVisualizer.vue'

function makeCanvasContext() {
  return {
    fillRect: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    beginPath: vi.fn(),
    arc: vi.fn(),
    stroke: vi.fn(),
    fill: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    clip: vi.fn(),
    setLineDash: vi.fn(),
    fillText: vi.fn(),
  }
}

describe('GoniometerVisualizer component', () => {
  let context
  let getContext
  let originalDescriptor
  let animationCallbacks
  let nextFrameId
  let cancelFrame

  beforeEach(() => {
    context = makeCanvasContext()
    originalDescriptor = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'getContext')
    getContext = vi.fn(() => context)
    Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
      configurable: true,
      value: getContext,
    })

    animationCallbacks = new Map()
    nextFrameId = 1
    vi.stubGlobal('requestAnimationFrame', vi.fn((callback) => {
      const id = nextFrameId++
      animationCallbacks.set(id, callback)
      return id
    }))
    cancelFrame = vi.fn((id) => animationCallbacks.delete(id))
    vi.stubGlobal('cancelAnimationFrame', cancelFrame)
  })

  afterEach(() => {
    if (originalDescriptor) {
      Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', originalDescriptor)
    } else {
      delete HTMLCanvasElement.prototype.getContext
    }
    vi.unstubAllGlobals()
  })

  function mount(props) {
    const host = document.createElement('div')
    const app = createApp(GoniometerVisualizer, props)
    app.mount(host)
    return { host, unmount: () => app.unmount() }
  }

  it('draws the idle reticle and center indicator, then cancels animation on unmount', () => {
    const { host, unmount } = mount({ getData: vi.fn(), size: 180 })
    const canvas = host.querySelector('canvas')

    expect(canvas.width).toBe(180)
    expect(canvas.height).toBe(180)
    expect(getContext).toHaveBeenCalledWith('2d')
    expect(context.fillRect).toHaveBeenCalledOnce()
    expect(context.fillText).toHaveBeenCalledWith('+M', 90, 90 - (90 - 18) - 9)
    expect(context.fillText).toHaveBeenCalledWith('S', 90 + (90 - 18) + 9, 90)
    expect(context.arc.mock.calls.some(([, , radius]) => radius === 2.5)).toBe(true)
    expect(host.textContent).toContain('+1.00')
    expect(context.fillStyle).toBe('#16a34a')

    unmount()
    expect(cancelFrame).toHaveBeenCalledWith(1)
  })

  it('renders an in-phase green trace and reports positive full correlation', () => {
    const getData = vi.fn((left, right) => {
      left.fill(0.5)
      right.fill(0.5)
      return true
    })
    const { host, unmount } = mount({ getData, isPlaying: true })

    expect(getData).toHaveBeenCalledOnce()
    expect(context.strokeStyle).toBe('#16a34a')
    expect(host.textContent).toContain('+1.00')
    expect(host.querySelector('.bg-\\[\\#5ad363\\]')).not.toBeNull()
    expect(context.arc.mock.calls.some(([, , radius]) => radius === 2.5)).toBe(false)
    unmount()
  })

  it('keeps the correlation finite for silent channels and ignores frames after unmount', () => {
    const getData = vi.fn((left, right) => {
      left.fill(0)
      right.fill(0)
      return true
    })
    const { host, unmount } = mount({ getData, isPlaying: true })
    expect(host.textContent).toContain('+1.00')
    expect(context.strokeStyle).toBe('#16a34a')
    expect(context.moveTo).toHaveBeenLastCalledWith(120, 120)

    const queuedDraw = animationCallbacks.get(1)
    unmount()
    queuedDraw()
    expect(getData).toHaveBeenCalledOnce()
    expect(animationCallbacks.size).toBe(0)
  })

  it('renders an inverted red trace and negative correlation telemetry', async () => {
    const getData = vi.fn((left, right) => {
      left.fill(0.5)
      right.fill(-0.5)
      return true
    })
    const { host, unmount } = mount({ getData, isPlaying: true })
    await nextTick()

    expect(context.strokeStyle).toBe('#e11d48')
    expect(host.textContent).toContain('-1.00')
    expect(host.querySelector('.bg-\\[\\#ff82c2\\]')).not.toBeNull()
    expect(host.querySelector('.bg-\\[\\#ff6138\\]')).not.toBeNull()
    unmount()
  })

  it('renders the low-correlation blue trace and handles unavailable analyser data', async () => {
    const getData = vi.fn((left, right) => {
      left.fill(0.5)
      for (let i = 0; i < right.length; i++) right[i] = i % 4 === 0 ? 0.5 : -0.5
      return true
    })
    const { host, unmount } = mount({ getData, isPlaying: true })
    await nextTick()

    expect(context.strokeStyle).toBe('#0284c7')
    expect(host.textContent).toContain('0.00')
    expect(host.querySelector('.bg-\\[\\#ffda40\\]')).not.toBeNull()
    unmount()

    context = makeCanvasContext()
    Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
      configurable: true,
      value: vi.fn(() => context),
    })
    const unavailable = vi.fn(() => false)
    const secondMount = mount({ getData: unavailable, isPlaying: true })
    expect(unavailable).toHaveBeenCalledOnce()
    expect(secondMount.host.textContent).toContain('+1.00')
    secondMount.unmount()
  })

  it('clips and rescales hot multitrack signals so the trace never overflows the reticle circle', () => {
    const getData = vi.fn((left, right) => {
      left.fill(2.0)
      right.fill(2.0)
      return true
    })
    const { unmount } = mount({ getData, isPlaying: true, size: 240 })

    expect(context.clip).toHaveBeenCalledOnce()

    const center = 120
    const radius = center - 18
    const traceStartCall = context.moveTo.mock.calls.at(-1)
    const traceDrawCalls = [traceStartCall, ...context.lineTo.mock.calls.slice(-(256 - 1))]
    for (const [px, py] of traceDrawCalls) {
      expect(Math.hypot(px - center, py - center)).toBeLessThanOrEqual(radius)
    }

    unmount()
  })
})
