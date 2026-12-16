import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { defineComponent, h, ref, toRef } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getFocusableElements, trapFocusKeydown, useDialogFocus } from '../src/composables/useDialogFocus.js'

const DialogHarness = defineComponent({
  props: { open: Boolean, ready: { type: Boolean, default: true } },
  setup(props, { slots }) {
    const container = ref(null)
    useDialogFocus(toRef(props, 'open'), container)

    return () => props.open && props.ready
      ? h('div', { ref: container, role: 'dialog', tabindex: -1 }, slots.default?.())
      : null
  },
})

let fixture

function mountDialog(open, buttons = []) {
  return mount(DialogHarness, {
    attachTo: fixture,
    props: { open },
    slots: { default: () => buttons.map((label) => h('button', label)) },
  })
}

function pressKey(key, { shiftKey = false } = {}) {
  const event = new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true })
  document.activeElement.dispatchEvent(event)
  return event
}

enableAutoUnmount(afterEach)

beforeEach(() => {
  fixture = document.createElement('div')
  document.body.append(fixture)
  // jsdom does not calculate layout. Give the rendered fixture controls a layout box.
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(function () {
    return this.isConnected && !this.closest('[hidden]') ? [new DOMRect(0, 0, 10, 10)] : []
  })
})

afterEach(() => {
  fixture.remove()
  vi.restoreAllMocks()
})

describe('dialog keyboard focus', () => {
  it('finds enabled keyboard stops in DOM order and skips hidden controls', () => {
    fixture.innerHTML = `
      <div id="dialog">
        <a id="link" href="/help">Help</a>
        <button disabled tabindex="0">Disabled</button>
        <button aria-hidden="true">Hidden from assistive technology</button>
        <input type="hidden">
        <input id="email" type="email">
        <div hidden><button>Without a layout box</button></div>
        <button style="visibility: hidden">Invisible</button>
        <select id="role"><option>Engineer</option></select>
        <textarea id="message"></textarea>
        <div tabindex="-1">Skipped</div>
        <div id="custom" tabindex="0">Custom control</div>
      </div>
    `

    expect(getFocusableElements(fixture.querySelector('#dialog')).map((element) => element.id))
      .toEqual(['link', 'email', 'role', 'message', 'custom'])
    expect(getFocusableElements(null)).toEqual([])
  })

  it('focuses the first control when opened and restores the launcher when closed', async () => {
    const launcher = document.createElement('button')
    fixture.append(launcher)
    launcher.focus()
    const wrapper = mountDialog(false, ['Close', 'Confirm'])

    await wrapper.setProps({ open: true })
    await flushPromises()

    expect(document.activeElement).toBe(wrapper.get('button').element)

    await wrapper.setProps({ open: false })
    await flushPromises()

    expect(document.activeElement).toBe(launcher)
    expect(pressKey('Tab').defaultPrevented).toBe(false)
  })

  it('wraps focus in both directions while allowing ordinary tabbing between controls', async () => {
    const wrapper = mountDialog(true, ['Close', 'Cancel', 'Confirm'])
    await flushPromises()
    const [first, middle, last] = wrapper.findAll('button').map((button) => button.element)

    expect(pressKey('Tab', { shiftKey: true }).defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(last)
    expect(pressKey('Tab').defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(first)

    middle.focus()
    expect(pressKey('Tab').defaultPrevented).toBe(false)
    expect(pressKey('Tab', { shiftKey: true }).defaultPrevented).toBe(false)
    expect(pressKey('ArrowRight').defaultPrevented).toBe(false)
  })

  it('returns escaped focus to the appropriate end of the dialog', async () => {
    const outside = document.createElement('button')
    fixture.append(outside)
    const wrapper = mountDialog(true, ['Close', 'Confirm'])
    await flushPromises()
    const [first, last] = wrapper.findAll('button').map((button) => button.element)

    outside.focus()
    expect(pressKey('Tab').defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(first)

    outside.focus()
    expect(pressKey('Tab', { shiftKey: true }).defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(last)

    wrapper.get('[role="dialog"]').element.focus()
    expect(pressKey('Tab', { shiftKey: true }).defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(last)
  })

  it('focuses an empty dialog and keeps Tab within its container', async () => {
    const outside = document.createElement('button')
    fixture.append(outside)
    const wrapper = mountDialog(true)
    await flushPromises()
    const container = wrapper.get('[role="dialog"]').element

    expect(document.activeElement).toBe(container)
    expect(pressKey('Tab').defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(container)

    outside.focus()
    expect(pressKey('Tab', { shiftKey: true }).defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(container)
  })

  it('lets Tab proceed when the dialog container is unavailable', () => {
    const event = new KeyboardEvent('keydown', { key: 'Tab', cancelable: true })

    trapFocusKeydown(event, null)

    expect(event.defaultPrevented).toBe(false)
  })

  it('keeps focus usable if a dialog has not rendered its container yet', async () => {
    const launcher = document.createElement('button')
    fixture.append(launcher)
    launcher.focus()
    const wrapper = mount(DialogHarness, {
      attachTo: fixture,
      props: { open: true, ready: false },
      slots: { default: () => h('button', 'Close') },
    })
    await flushPromises()

    expect(wrapper.find('[role="dialog"]').exists()).toBe(false)
    expect(document.activeElement).toBe(launcher)
    expect(pressKey('Tab').defaultPrevented).toBe(false)

    await wrapper.setProps({ open: false, ready: true })
    await flushPromises()
    await wrapper.setProps({ open: true })
    await flushPromises()
    expect(document.activeElement).toBe(wrapper.get('button').element)
  })

  it('traps focus only in the top dialog and restores the parent control on close', async () => {
    const parent = mountDialog(true, ['Dismiss', 'Open confirmation'])
    await flushPromises()
    const [dismiss, launcher] = parent.findAll('button').map((button) => button.element)
    launcher.focus()
    const child = mountDialog(true, ['Go back', 'Confirm'])
    await flushPromises()
    const [back, confirm] = child.findAll('button').map((button) => button.element)

    expect(document.activeElement).toBe(back)
    confirm.focus()
    expect(pressKey('Tab', { shiftKey: true }).defaultPrevented).toBe(false)
    launcher.focus()
    expect(pressKey('Tab', { shiftKey: true }).defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(confirm)

    await child.setProps({ open: false })
    await flushPromises()

    expect(document.activeElement).toBe(launcher)
    expect(pressKey('Tab').defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(dismiss)
  })

  it('falls back to the first parent control when a child dialog loses its launcher', async () => {
    const parent = mountDialog(true, ['Dismiss', 'Open confirmation'])
    await flushPromises()
    const [dismiss, launcher] = parent.findAll('button').map((button) => button.element)
    launcher.focus()
    const child = mountDialog(true, ['Confirm'])
    await flushPromises()
    launcher.remove()

    await child.setProps({ open: false })
    await flushPromises()

    expect(document.activeElement).toBe(dismiss)
  })

  it('returns keyboard trapping to the parent when an open child unmounts', async () => {
    const parent = mountDialog(true, ['Close parent', 'Confirm parent'])
    await flushPromises()
    const [first, last] = parent.findAll('button').map((button) => button.element)
    const child = mountDialog(true, ['Close child'])
    await flushPromises()

    child.unmount()
    last.focus()

    expect(pressKey('Tab').defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(first)
  })

  it('releases its pending focus and keyboard trap on unmount', async () => {
    const launcher = document.createElement('button')
    fixture.append(launcher)
    launcher.focus()
    const wrapper = mountDialog(true, ['Close'])
    wrapper.unmount()

    await flushPromises()

    expect(document.activeElement).toBe(launcher)
    expect(pressKey('Tab').defaultPrevented).toBe(false)
  })
})
