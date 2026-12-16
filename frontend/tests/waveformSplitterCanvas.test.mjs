import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import WaveformSplitterCanvas from '../src/components/audio/WaveformSplitterCanvas.vue'

const durationSec = 10
const regions = [
  { id: 'intro', startSec: 1, endSec: 2 },
  { id: 'bridge', startSec: 3, endSec: 5 },
  { id: 'outro', startSec: 7, endSec: 9 },
]

describe('WaveformSplitterCanvas', () => {
  let wrapper
  let bounds
  let context
  let frames
  let resize
  let observer
  let cancelFrame

  beforeEach(() => {
    bounds = { left: 20, top: 30, width: 400, height: 100 }
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(bounds.left, bounds.top, bounds.width, bounds.height),
    )
    context = Object.fromEntries([
      'save', 'restore', 'setTransform', 'fillRect', 'fillText', 'setLineDash',
      'beginPath', 'moveTo', 'lineTo', 'quadraticCurveTo', 'closePath', 'fill', 'stroke',
    ].map((method) => [method, vi.fn()]))
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context)

    frames = new Map()
    let nextFrameId = 0
    vi.stubGlobal('requestAnimationFrame', (callback) => {
      const id = ++nextFrameId
      frames.set(id, callback)
      return id
    })
    cancelFrame = vi.fn((id) => frames.delete(id))
    vi.stubGlobal('cancelAnimationFrame', cancelFrame)

    observer = { observe: vi.fn(), disconnect: vi.fn() }
    vi.stubGlobal('ResizeObserver', function ResizeObserver(callback) {
      resize = callback
      return observer
    })
    vi.stubGlobal('devicePixelRatio', 2)
  })

  afterEach(() => {
    wrapper?.unmount()
    wrapper = undefined
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  function open(props = {}) {
    wrapper = mount(WaveformSplitterCanvas, {
      attachTo: document.body,
      props: { durationSec, peaks: [0, 0.4, -0.7, 1.2], regions, ...props },
    })
    return wrapper
  }

  function canvas() {
    return wrapper.get('canvas').element
  }

  function drawFrame() {
    const scheduled = [...frames.values()]
    frames.clear()
    for (const callback of scheduled) callback(0)
  }

  function pointer(type, { time = 0, y = 55, target = canvas(), button = 0 } = {}) {
    target.dispatchEvent(new MouseEvent(`pointer${type}`, {
      clientX: bounds.left + bounds.width * (time / durationSec),
      clientY: bounds.top + y,
      button,
    }))
  }

  it('draws selected handles, skips invalid and narrow regions, and shows the sorted region number', () => {
    vi.stubGlobal('devicePixelRatio', 4)
    const view = open({
      currentTimeSec: 4.5,
      isPlaying: true,
      selectedRegionId: 'bridge',
      regions: [
        { id: 'late', startSec: 9.3, endSec: 12 },
        { id: 'pin', startSec: 8, endSec: 8.2 },
        regions[1],
        null,
        { startSec: 0, endSec: 2 },
        { id: 'empty', startSec: 4, endSec: 4 },
        { id: 'intro', startSec: -1, endSec: 1 },
      ],
    })
    drawFrame()

    expect(view.text()).toContain('#02 IN 0:03.0 – OUT 0:05.0')
    expect(view.text()).toContain('0:04.5 / 0:10.0')
    expect(canvas().width).toBe(1200)
    expect(canvas().height).toBe(300)
    expect(context.setTransform).toHaveBeenCalledWith(3, 0, 0, 3, 0, 0)
    expect(context.fillRect).toHaveBeenCalledWith(120, 0, 80, 100)
    expect(context.moveTo).toHaveBeenCalledWith(180, 0)
    expect(context.fillText.mock.calls.map(([label]) => label)).toEqual(['01', '04', 'IN', 'OUT', '02'])
  })

  it('keeps wide-region badges above the signal and skips neighboring badges that collide with the handles', async () => {
    open({
      selectedRegionId: 'main',
      regions: [
        { id: 'main', startSec: 1, endSec: 4 },
        { id: 'near-handle', startSec: 4, endSec: 4.65 },
        { id: 'far', startSec: 6, endSec: 8 },
      ],
    })
    drawFrame()
    expect(context.fillText.mock.calls.map(([label]) => label)).toEqual(['02', '03', 'IN', 'OUT', '01'])
    expect(context.fillText).toHaveBeenCalledWith('01', 84, 12.5)

    await wrapper.setProps({ selectedRegionId: 'far', regions: [
      { id: 'before', startSec: 4, endSec: 4.7 },
      { id: 'near-handle', startSec: 5.4, endSec: 6 },
      { id: 'far', startSec: 6, endSec: 8 },
    ] })
    context.fillText.mockClear()
    drawFrame()
    expect(context.fillText.mock.calls.map(([label]) => label)).toEqual(['01', 'IN', 'OUT', '03'])
  })

  it('renders a loading state before peaks arrive and shades the entire waveform when there are no regions', async () => {
    const view = open({ peaks: [], regions: [], durationSec: 0 })
    drawFrame()
    expect(view.text()).toContain('0:00.0 / 0:00.0')
    expect(context.fillText).toHaveBeenCalledWith('MEMUAT SINYAL GELOMBANG...', 200, expect.any(Number))
    expect(canvas().style.cursor).toBe('default')
    pointer('down', { time: 4 })
    expect(view.emitted('seek')).toBeUndefined()

    await view.setProps({ peaks: [0.2, 0.6], durationSec })
    context.fillRect.mockClear()
    drawFrame()
    expect(view.text()).toContain('0 Region')
    expect(context.fillRect.mock.calls).toEqual([[0, 0, 400, 100], [0, 0, 400, 100]])
    expect(context.quadraticCurveTo).toHaveBeenCalled()
  })

  it('selects a region, scrubs outside canvas bounds, and stops seeking on pointer release', async () => {
    const view = open()
    pointer('down', { time: 4, button: 2 })
    expect(view.emitted('seek')).toBeUndefined()

    pointer('down', { time: 4 })
    expect(view.emitted('selectRegion')).toEqual([['bridge']])
    expect(view.emitted('seek')).toEqual([[4]])
    pointer('move', { target: window, time: -2 })
    pointer('move', { target: window, time: 12 })
    pointer('up', { target: window })
    pointer('move', { target: window, time: 6 })
    expect(view.emitted('seek')).toEqual([[4], [0], [10]])

    await view.setProps({ selectedRegionId: 'bridge' })
    pointer('down', { time: 4 })
    pointer('up', { target: window })
    expect(view.emitted('selectRegion')).toEqual([['bridge']])
    pointer('down', { time: 6 })
    pointer('cancel', { target: window })
    pointer('move', { target: window, time: 8 })
    expect(view.emitted('selectRegion')).toEqual([['bridge'], [null]])
    expect(view.emitted('seek')).toEqual([[4], [0], [10], [4], [6]])
  })

  it('clamps both IN and OUT handle drags against neighbors and the minimum region length', async () => {
    const view = open({ selectedRegionId: 'bridge' })
    pointer('move', { time: 3.5, y: 10 })
    await nextTick()
    expect(canvas().style.cursor).toBe('ew-resize')
    pointer('down', { time: 3.5, y: 10 })
    pointer('move', { target: window, time: 0 })
    pointer('move', { target: window, time: 7 })
    pointer('up', { target: window })
    expect(view.emitted('updateRegionBounds')).toEqual([
      [{ id: 'bridge', startSec: 3.5, endSec: 5 }],
      [{ id: 'bridge', startSec: 2, endSec: 5 }],
      [{ id: 'bridge', startSec: 4.95, endSec: 5 }],
    ])

    pointer('down', { time: 4.4, y: 10 })
    pointer('move', { target: window, time: 0 })
    pointer('move', { target: window, time: 9 })
    pointer('cancel', { target: window })
    pointer('leave')
    await nextTick()
    expect(canvas().style.cursor).toBe('pointer')
    expect(view.emitted('updateRegionBounds').slice(3)).toEqual([
      [{ id: 'bridge', startSec: 3, endSec: 4.4 }],
      [{ id: 'bridge', startSec: 3, endSec: 3.05 }],
      [{ id: 'bridge', startSec: 3, endSec: 7 }],
    ])
    expect(view.emitted('selectRegion')).toBeUndefined()
    expect(view.emitted('seek')).toBeUndefined()
  })

  it('chooses the nearer handle for a short region and ignores drags after the region is removed', async () => {
    const shortRegion = { id: 'clip', startSec: 4, endSec: 4.3 }
    const view = open({ selectedRegionId: 'clip', regions: [shortRegion] })

    pointer('down', { time: 4.125 })
    pointer('up', { target: window })
    pointer('down', { time: 4.175 })
    expect(view.emitted('updateRegionBounds')).toEqual([
      [{ id: 'clip', startSec: 4.125, endSec: 4.3 }],
      [{ id: 'clip', startSec: 4, endSec: 4.175 }],
    ])
    await view.setProps({ regions: [] })
    pointer('move', { target: window, time: 8 })
    pointer('up', { target: window })
    expect(view.emitted('updateRegionBounds')).toHaveLength(2)
  })

  it('draws the blade guide and emits a split only at a valid point inside a region', async () => {
    const view = open({ toolMode: 'split' })
    drawFrame()
    pointer('move', { time: 4 })
    drawFrame()
    expect(context.setLineDash).toHaveBeenCalledWith([3, 3])
    expect(context.moveTo).toHaveBeenCalledWith(160, 0)
    pointer('down', { time: 4 })
    expect(view.emitted('splitRegionAt')).toEqual([[{ id: 'bridge', timeSec: 4 }]])

    context.setLineDash.mockClear()
    pointer('move', { time: 3.025 })
    pointer('down', { time: 3.025 })
    pointer('down', { time: 4.975 })
    pointer('down', { time: 6 })
    drawFrame()
    expect(context.setLineDash).not.toHaveBeenCalledWith([3, 3])
    expect(view.emitted('splitRegionAt')).toHaveLength(1)
    expect(view.emitted('seek')).toBeUndefined()

    pointer('move', { time: 4 })
    pointer('leave')
    drawFrame()
    expect(context.setLineDash).not.toHaveBeenCalledWith([3, 3])
    pointer('move', { time: 4 })
    await view.setProps({ toolMode: 'select' })
    drawFrame()
    expect(context.setLineDash).not.toHaveBeenCalledWith([3, 3])
  })

  it('keeps the blade inactive over gaps and clears an old preview when duration is reset', async () => {
    const view = open({ toolMode: 'split', selectedRegionId: 'bridge' })
    pointer('move', { time: 6 })
    await nextTick()
    expect(canvas().style.cursor).toBe('crosshair')
    pointer('move', { time: 4.975 })
    await nextTick()
    expect(canvas().style.cursor).toBe('crosshair')
    pointer('move', { time: 4 })
    await nextTick()
    expect(canvas().style.cursor).toContain('url(')

    await view.setProps({ durationSec: 0 })
    pointer('move', { time: 4 })
    pointer('move', { time: 4 })
    await nextTick()
    expect(canvas().style.cursor).toBe('default')
    expect(view.text()).not.toContain('#02')
    drawFrame()
    expect(context.fillText).toHaveBeenCalledWith('MEMUAT SINYAL GELOMBANG...', 200, expect.any(Number))

    context.setLineDash.mockClear()
    await view.setProps({ durationSec })
    drawFrame()
    expect(canvas().style.cursor).toBe('crosshair')
    expect(context.setLineDash).not.toHaveBeenCalledWith([3, 3])
  })

  it('keeps both handles usable when the two boundaries appear on the same pixel', async () => {
    const view = open({
      selectedRegionId: 'left',
      regions: [
        { id: 'left', startSec: 2, endSec: 2.005 },
        { id: 'right', startSec: 8, endSec: 8.005 },
      ],
    })
    drawFrame()
    expect(context.fillText.mock.calls.map(([label]) => label)).toEqual(['IN', 'OUT', '01'])
    expect(context.fillRect).not.toHaveBeenCalledWith(80, 0, expect.closeTo(0.2), 100)

    pointer('down', { time: 2, y: 10 })
    pointer('up', { target: window })
    pointer('down', { time: 1.9 })
    pointer('up', { target: window })
    pointer('down', { time: 2.01 })
    pointer('up', { target: window })
    await view.setProps({ selectedRegionId: 'right' })
    pointer('down', { time: 8 })
    pointer('up', { target: window })
    expect(view.emitted('updateRegionBounds')).toEqual([
      [{ id: 'left', startSec: 2, endSec: 2.05 }],
      [{ id: 'left', startSec: 1.9, endSec: 2.005 }],
      [{ id: 'left', startSec: 2, endSec: 2.05 }],
      [{ id: 'right', startSec: 7.955, endSec: 8.005 }],
    ])
    expect(view.emitted('seek')).toBeUndefined()
  })

  it('numbers long edit lists, resolving equal starts and suppressing overlapping badges', () => {
    bounds.width = 9600
    const cuts = Array.from({ length: 100 }, (_, index) => ({
      id: `cut-${index}`,
      startSec: index / 10,
      endSec: (index + 1) / 10,
    }))
    const view = open({
      durationSec: 12,
      selectedRegionId: 'cut-99',
      regions: [
        { id: 'missing-end', startSec: 5 },
        { id: 'alternate-start', endSec: 0.15 },
        ...cuts,
      ],
    })
    drawFrame()
    const printedLabels = context.fillText.mock.calls.map(([label]) => label)
    expect(printedLabels).toContain('01')
    expect(printedLabels).not.toContain('02')
    expect(printedLabels.slice(-4)).toEqual(['100', 'IN', 'OUT', '101'])
    expect(view.text()).toContain('#101 IN 0:09.9 – OUT 0:10.0')
  })

  it('retains drag state over the canvas and resumes handling hover after release', async () => {
    const view = open({ selectedRegionId: 'bridge' })
    pointer('move', { time: 5, y: 40 })
    await nextTick()
    expect(canvas().style.cursor).toBe('ew-resize')
    pointer('down', { time: 5, y: 40 })
    pointer('move', { time: 6 })
    pointer('leave')
    await nextTick()
    expect(canvas().style.cursor).toBe('ew-resize')
    pointer('up', { target: window })
    pointer('move', { time: 6 })
    await nextTick()
    expect(canvas().style.cursor).toBe('pointer')
    expect(view.emitted('updateRegionBounds')).toEqual([[{ id: 'bridge', startSec: 3, endSec: 5 }]])
  })

  it('paints without ResizeObserver and lets the IN line be dragged below the handle badge', () => {
    vi.stubGlobal('ResizeObserver', undefined)
    const view = open({ selectedRegionId: 'bridge' })
    drawFrame()
    expect(canvas().width).toBe(800)
    expect(context.fillText.mock.calls.map(([label]) => label)).toContain('IN')
    expect(observer.observe).not.toHaveBeenCalled()

    pointer('down', { time: 3, y: 50 })
    pointer('move', { target: window, time: 3.25 })
    pointer('up', { target: window })
    expect(view.emitted('updateRegionBounds')).toEqual([
      [{ id: 'bridge', startSec: 3, endSec: 5 }],
      [{ id: 'bridge', startSec: 3.25, endSec: 5 }],
    ])
    expect(view.emitted('seek')).toBeUndefined()
  })

  it('handles temporarily unavailable canvas layout and drawing context', () => {
    vi.stubGlobal('devicePixelRatio', undefined)
    const view = open()
    vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValueOnce(null)
    drawFrame()
    expect(context.fillRect).not.toHaveBeenCalled()

    pointer('down', { time: 6 })
    expect(view.emitted('seek')).toEqual([[6]])
    expect(view.emitted('selectRegion')).toBeUndefined()
    bounds.width = 0
    pointer('move', { target: window, time: 4 })
    pointer('up', { target: window })
    pointer('move', { time: 4 })
    expect(view.emitted('seek')).toEqual([[6]])

    bounds.width = 400
    resize()
    drawFrame()
    expect(canvas().width).toBe(400)
    expect(canvas().height).toBe(100)
    expect(context.setTransform).toHaveBeenCalledExactlyOnceWith(1, 0, 0, 1, 0, 0)
  })

  it('resizes at device pixel ratio and disposes observation, pending paint, and pointer listeners on unmount', async () => {
    const view = open()
    expect(observer.observe).toHaveBeenCalledExactlyOnceWith(canvas().parentElement)
    bounds.width = 0
    resize()
    drawFrame()
    expect(context.fillRect).not.toHaveBeenCalled()
    pointer('down', { time: 4 })
    expect(view.emitted('seek')).toBeUndefined()

    bounds.width = 237.9
    bounds.height = 79.8
    resize()
    drawFrame()
    expect(canvas().width).toBe(474)
    expect(canvas().height).toBe(158)
    expect(context.fillRect).toHaveBeenCalledWith(0, 0, 237, 79)

    const addListener = vi.spyOn(window, 'addEventListener')
    const removeListener = vi.spyOn(window, 'removeEventListener')
    pointer('down', { time: 4 })
    expect(view.emitted('seek')).toEqual([[4]])
    const dragEvents = ['pointermove', 'pointerup', 'pointercancel']
    const registered = addListener.mock.calls.filter(([event]) => dragEvents.includes(event))
    expect(registered.map(([event]) => event)).toEqual(dragEvents)
    await view.setProps({ currentTimeSec: 1 })
    expect(frames.size).toBe(1)
    const [pendingId] = frames.keys()
    view.unmount()
    wrapper = undefined
    expect(observer.disconnect).toHaveBeenCalledOnce()
    expect(cancelFrame).toHaveBeenCalledWith(pendingId)
    for (const [event, listener] of registered) {
      expect(removeListener).toHaveBeenCalledWith(event, listener)
    }
  })
})
