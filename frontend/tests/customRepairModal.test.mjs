import { DOMWrapper, enableAutoUnmount, mount } from '@vue/test-utils'
import { reactive } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import CustomRepairModal from '../src/components/workspace/CustomRepairModal.vue'

enableAutoUnmount(afterEach)
afterEach(() => vi.restoreAllMocks())

const session = { tracks: [
  { id: 'lead', fileName: 'lead.wav', instrumentLabel: 'Vocals: Lead', detectedLabel: 'Other' },
  { id: 'bass', fileName: 'bass.wav', detectedLabel: 'Bass' },
  { id: 'fx', fileName: 'fx.wav' },
] }

const settingsForTrack = (settings = {}) => ({
  flipPolarity: false,
  alignDelay: false,
  fixFakeStereo: false,
  removeDcOffset: false,
  filterSubRumble: false,
  gainStaging: false,
  ...settings,
})

function mountModal(props = {}) {
  return mount(CustomRepairModal, { props: { open: true, session, customSettings: {}, ...props } })
}

function dialog() {
  const node = document.body.querySelector('[role="dialog"][aria-labelledby="custom-repair-title"]')
  expect(node).not.toBeNull()
  return new DOMWrapper(node)
}

function keydown(key) {
  window.dispatchEvent(new KeyboardEvent('keydown', { key }))
}

describe('CustomRepairModal', () => {
  it('renders the dialog when open with a session', async () => {
    const modal = mountModal({ open: false, session: null })
    expect(document.getElementById('custom-repair-title')).toBeNull()
    await modal.setProps({ open: true })
    expect(document.getElementById('custom-repair-title')).toBeNull()
    await modal.setProps({ session })
    expect(dialog().attributes('aria-modal')).toBe('true')
    expect(document.getElementById('custom-repair-title').textContent).toContain('Kustomisasi Modul Perbaikan DSP')
  })

  it('mutates only the edited track and submits the selected repair modules', async () => {
    const customSettings = reactive({
      lead: settingsForTrack({ flipPolarity: true }),
      bass: settingsForTrack(),
    })
    const modal = mountModal({ customSettings })
    const rows = dialog().findAll('.retro-telemetry-plate')
    expect(rows).toHaveLength(3)
    expect(rows[0].text()).toContain('Vocals: Lead')
    expect(rows[1].text()).toContain('Bass')
    expect(rows[2].text()).toContain('Other')
    expect(rows[2].findAll('input')).toHaveLength(0)

    const options = [
      ['Invert Polaritas', 'flipPolarity', false],
      ['Micro-Delay Align', 'alignDelay', true],
      ['True Mono', 'fixFakeStereo', true],
      ['Buang DC Offset', 'removeDcOffset', true],
      ['Filter Sub-Rumble', 'filterSubRumble', true],
      ['Gain Staging', 'gainStaging', true],
    ]
    for (const [label, key, checked] of options) {
      const control = rows[0].findAll('label').find((labelNode) => labelNode.text().includes(label))
      expect(control).toBeDefined()
      await control.get('input[type="checkbox"]').setValue(checked)
      expect(customSettings.lead[key]).toBe(checked)
    }

    expect(customSettings.bass).toEqual(settingsForTrack())
    await dialog().get('button[type="button"].btn-keycap-blue').trigger('click')
    expect(modal.emitted('submit')).toEqual([[]])
    expect(modal.emitted('close')).toBeUndefined()
  })

  it('accepts Escape, backdrop, header close and cancel, and ignores clicks inside', async () => {
    const modal = mountModal()
    keydown('Enter')
    await dialog().trigger('click')
    expect(modal.emitted('close')).toBeUndefined()

    keydown('Escape')
    const backdrop = new DOMWrapper(dialog().element.parentElement)
    await backdrop.trigger('click')
    await dialog().get('[aria-label="Tutup dialog"]').trigger('click')
    const cancel = dialog().findAll('button').find((candidate) => candidate.text() === 'Batal')
    await cancel.trigger('click')
    expect(modal.emitted('close')).toEqual([[], [], [], []])

    await modal.setProps({ open: false })
    keydown('Escape')
    expect(modal.emitted('close')).toHaveLength(4)
  })

  it('locks dismissal and duplicate submission while repair is processing', async () => {
    const modal = mountModal({ isRepairing: true })
    const actions = dialog().findAll('button')
    expect(actions.map((item) => item.element.disabled)).toEqual([true, true, true])
    expect(actions[2].text()).toBe('Memproses...')
    expect(actions[2].find('svg.animate-spin').exists()).toBe(true)

    for (const action of actions) await action.trigger('click')
    await new DOMWrapper(dialog().element.parentElement).trigger('click')
    keydown('Escape')
    expect(modal.emitted('close')).toBeUndefined()
    expect(modal.emitted('submit')).toBeUndefined()

    await modal.setProps({ isRepairing: false })
    expect(dialog().findAll('button').every((item) => !item.element.disabled)).toBe(true)
    keydown('Escape')
    expect(modal.emitted('close')).toEqual([[]])
  })

  it('unregisters its Escape listener on unmount', () => {
    const add = vi.spyOn(window, 'addEventListener')
    const remove = vi.spyOn(window, 'removeEventListener')
    const modal = mountModal()
    const registration = add.mock.calls.find(([event]) => event === 'keydown')
    expect(registration).toBeDefined()
    modal.unmount()
    expect(remove).toHaveBeenCalledWith(...registration)
    expect(document.getElementById('custom-repair-title')).toBeNull()
  })
})
