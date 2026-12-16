import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import WaveformPlayerCanvas from '../src/components/audio/WaveformPlayerCanvas.vue'

describe('WaveformPlayerCanvas', () => {
  let wrapper
  let bounds
  let context
  let getContext
  let frames
  let resize
  let observer

  beforeEach(() => {
    bounds = { left: 20, width: 320, height: 96 }
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => bounds.width)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => bounds.height)
    vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(bounds.left, 0, bounds.width, bounds.height),
    )
    context = Object.fromEntries([
      'save', 'restore', 'setTransform', 'fillRect', 'fillText', 'setLineDash',
      'beginPath', 'moveTo', 'lineTo', 'quadraticCurveTo', 'closePath', 'fill', 'stroke',
    ].map((method) => [method, vi.fn()]))
    getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context)
    frames = new Map()
    let nextFrameId = 0
    vi.stubGlobal('requestAnimationFrame', (callback) => {
      const id = ++nextFrameId
      frames.set(id, callback)
      return id
    })
    vi.stubGlobal('cancelAnimationFrame', (id) => frames.delete(id))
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
    wrapper = mount(WaveformPlayerCanvas, { attachTo: document.body, props })
    return wrapper
  }

  const slider = () => wrapper.get('[role="slider"]')
  const canvas = () => wrapper.get('canvas').element

  function drawFrame() {
    const scheduled = [...frames.values()]
    frames.clear()
    for (const callback of scheduled) callback(0)
  }

  function pointer(type, clientX, { target = canvas(), button = 0 } = {}) {
    const event = new MouseEvent(`pointer${type}`, { clientX, button, cancelable: true })
    target.dispatchEvent(event)
    return event
  }

  function keydown(key, shiftKey = false) {
    const event = new KeyboardEvent('keydown', { key, shiftKey, cancelable: true })
    slider().element.dispatchEvent(event)
    return event
  }

  it('draws the master ruler, progress, and live playhead when audio peaks arrive', async () => {
    vi.stubGlobal('devicePixelRatio', 4)
    const view = open({ ariaLabel: 'Master mix' })
    expect(slider().attributes('aria-label')).toBe('Master mix')
    expect(slider().attributes('aria-valuemax')).toBe('0')
    drawFrame()
    expect(context.fillText).toHaveBeenCalledWith('MEMUAT SINYAL GELOMBANG...', 160, 48)

    await view.setProps({ peaks: [0, -0.5, 1.4], durationSec: 70, currentTimeSec: 35, isPlaying: true })
    expect(frames.size).toBe(1)
    drawFrame()
    expect(view.text().match(/\d:\d{2}\.\d/g)).toEqual(['0:00.0', '0:17.5', '0:35.0', '0:52.5', '1:10.0'])
    expect(slider().attributes('aria-valuemax')).toBe('70')
    expect(slider().attributes('aria-valuenow')).toBe('35')
    expect(canvas().width).toBe(960)
    expect(canvas().height).toBe(288)
    expect(context.setTransform).toHaveBeenLastCalledWith(3, 0, 0, 3, 0, 0)
    expect(context.fillRect).toHaveBeenLastCalledWith(0, 0, 160, 96)
    expect(context.moveTo).toHaveBeenCalledWith(160, 0)
    expect(context.shadowBlur).toBe(5)
  })

  it('renders a compact waveform with an optional ruler and dimmed signal', async () => {
    const view = open({ variant: 'mini', durationSec: 20 })
    drawFrame()
    expect(view.text()).toBe('')
    expect(context.fillText).not.toHaveBeenCalled()

    await view.setProps({ showRuler: true, peaks: [0.5], currentTimeSec: 5, isPlaying: true })
    drawFrame()
    expect(view.text()).toContain('0:20.0')
    expect(context.shadowBlur).toBe(3)

    const fills = []
    context.fillRect.mockImplementation((...bounds) => fills.push([context.fillStyle, ...bounds]))
    await view.setProps({ showRuler: false, dimmed: true })
    pointer('move', 100)
    drawFrame()
    expect(view.text()).toBe('')
    expect(fills).toContainEqual(['rgba(2, 132, 199, 0.03)', 0, 0, 80, 96])
    expect(context.setLineDash).not.toHaveBeenCalled()
  })

  it('draws a hover guide, limits scrubbing to the track, and clears the guide on leave', async () => {
    const view = open({ durationSec: 12, peaks: [0.5] })
    drawFrame()
    pointer('leave', 0)
    expect(frames.size).toBe(0)
    pointer('down', 100, { button: 2 })
    expect(view.emitted('seek')).toBeUndefined()

    pointer('move', 100)
    await nextTick()
    drawFrame()
    expect(slider().text()).toBe('0:03.0')
    expect(context.setLineDash).toHaveBeenCalledWith([3, 3])
    expect(context.moveTo).toHaveBeenCalledWith(80, 0)

    context.setLineDash.mockClear()
    expect(pointer('down', 180).defaultPrevented).toBe(true)
    pointer('move', 200)
    drawFrame()
    expect(context.setLineDash).not.toHaveBeenCalled()
    pointer('move', -30, { target: window })
    pointer('move', 420, { target: window })
    pointer('cancel', 420, { target: window })
    pointer('move', 180, { target: window })
    expect(view.emitted('seek')).toEqual([[6], [0], [12]])

    pointer('leave', 0)
    await nextTick()
    drawFrame()
    expect(slider().text()).toBe('')
  })

  it('supports keyboard seeking and keeps inactive controls inert before audio metadata loads', async () => {
    const view = open()
    expect(keydown('ArrowRight').defaultPrevented).toBe(false)
    expect(pointer('down', 100).defaultPrevented).toBe(false)
    pointer('move', 100)
    expect(view.emitted('seek')).toBeUndefined()
    expect(slider().text()).toBe('')

    await view.setProps({ durationSec: 10, currentTimeSec: 8 })
    expect(keydown('Tab').defaultPrevented).toBe(false)
    expect(keydown('ArrowRight', true).defaultPrevented).toBe(true)
    expect(keydown('ArrowLeft').defaultPrevented).toBe(true)
    expect(keydown('Home').defaultPrevented).toBe(true)
    expect(keydown('End').defaultPrevented).toBe(true)
    expect(view.emitted('seek')).toEqual([[10], [6], [0], [10]])
  })

  it('waits for usable layout and context and disposes a pending render and drag on unmount', async () => {
    bounds.width = 0
    const onSeek = vi.fn()
    const view = open({ durationSec: 10, peaks: [0.5], onSeek })
    expect(observer.observe).toHaveBeenCalledExactlyOnceWith(slider().element)
    drawFrame()
    expect(getContext).not.toHaveBeenCalled()
    pointer('move', 100)
    pointer('down', 100)
    expect(view.emitted('seek')).toBeUndefined()
    pointer('up', 100, { target: window })

    bounds.width = 160
    getContext.mockReturnValueOnce(null)
    resize()
    drawFrame()
    expect(context.fillRect).not.toHaveBeenCalled()
    resize()
    drawFrame()
    expect(context.fillRect).toHaveBeenCalledWith(0, 0, 160, 96)

    const addListener = vi.spyOn(window, 'addEventListener')
    const removeListener = vi.spyOn(window, 'removeEventListener')
    pointer('down', 100)
    expect(onSeek).toHaveBeenCalledExactlyOnceWith(5)
    await view.setProps({ currentTimeSec: 5 })
    expect(frames.size).toBe(1)
    const detached = canvas()
    view.unmount()
    wrapper = undefined
    pointer('move', 140, { target: window })
    expect(onSeek).toHaveBeenCalledExactlyOnceWith(5)
    expect(detached.isConnected).toBe(false)
    const dragEvents = ['pointermove', 'pointerup', 'pointercancel']
    const registered = addListener.mock.calls.filter(([event]) => dragEvents.includes(event))
    expect(registered.map(([event]) => event)).toEqual(dragEvents)
    for (const [event, listener] of registered) {
      expect(removeListener).toHaveBeenCalledWith(event, listener)
    }
    expect(observer.disconnect).toHaveBeenCalledOnce()
    expect(frames.size).toBe(0)
  })

  it('renders at unit scale when device pixel ratio and resize observation are unavailable', () => {
    vi.stubGlobal('devicePixelRatio', undefined)
    vi.stubGlobal('ResizeObserver', undefined)
    open({ peaks: [0, 0.5], durationSec: 12 })
    drawFrame()
    expect(canvas().width).toBe(320)
    expect(canvas().height).toBe(96)
    expect(context.setTransform).toHaveBeenCalledExactlyOnceWith(1, 0, 0, 1, 0, 0)
  })
})
