import { mount } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import DeleteSessionModal from '../src/components/workspace/DeleteSessionModal.vue'
import InsufficientTokenModal from '../src/components/workspace/InsufficientTokenModal.vue'

let wrapper

function dialog() {
  return document.body.querySelector('[role="dialog"]')
}

function keydown(key) {
  window.dispatchEvent(new KeyboardEvent('keydown', { key }))
}

afterEach(() => wrapper?.unmount())

describe('workspace dialog dismissal', () => {
  it('names a legacy session, confirms deletion, and dismisses by Cancel, Escape or backdrop', async () => {
    wrapper = mount(DeleteSessionModal)
    keydown('Escape')
    expect(wrapper.emitted('close')).toBeUndefined()
    expect(dialog()).toBeNull()

    await wrapper.setProps({ session: { id: 'mix', name: 'Legacy session' } })
    const panel = dialog()
    expect(panel.textContent).toContain('Legacy session')
    const [cancel, confirm] = panel.querySelectorAll('button')
    confirm.click()
    expect(wrapper.emitted('confirm')).toEqual([[]])
    panel.click()
    keydown('Enter')
    expect(wrapper.emitted('close')).toBeUndefined()
    cancel.click()
    keydown('Escape')
    panel.parentElement.click()
    expect(wrapper.emitted('close')).toEqual([[], [], []])
  })

  it('blocks backdrop, button, and keyboard actions while deletion is pending', () => {
    wrapper = mount(DeleteSessionModal, { props: { session: { title: 'Mixdown' }, isDeleting: true } })
    const panel = dialog()
    expect(panel.textContent).toContain('Menghapus...')
    for (const button of panel.querySelectorAll('button')) {
      expect(button.disabled).toBe(true)
      button.click()
    }
    panel.parentElement.click()
    keydown('Escape')
    expect(wrapper.emitted('confirm')).toBeUndefined()
    expect(wrapper.emitted('close')).toBeUndefined()
  })

  it('ignores Escape while closed and supports both close buttons and backdrop dismissal', async () => {
    wrapper = mount(InsufficientTokenModal)
    keydown('Escape')
    expect(wrapper.emitted('close')).toBeUndefined()
    await wrapper.setProps({ open: true })
    const panel = dialog()
    expect(panel.textContent).toContain('Saldo token Anda tidak mencukupi')
    panel.click()
    expect(wrapper.emitted('close')).toBeUndefined()
    panel.querySelector('[aria-label="Tutup dialog token"]').click()
    Array.from(panel.querySelectorAll('button')).find((button) => button.textContent.trim() === 'Tutup').click()
    panel.parentElement.click()
    keydown('Escape')
    expect(wrapper.emitted('close')).toEqual([[], [], [], []])
  })
})
