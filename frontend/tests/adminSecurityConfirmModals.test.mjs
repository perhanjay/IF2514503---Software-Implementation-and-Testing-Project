import { DOMWrapper, enableAutoUnmount, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, describe, expect, it } from 'vitest'
import AdminSecurityConfirmModals from '../src/components/admin/AdminSecurityConfirmModals.vue'

enableAutoUnmount(afterEach)

function dialogInBody() {
  return new DOMWrapper(document.body).get('[role="dialog"]')
}

function button(dialog, label) {
  const match = dialog.findAll('button').find((candidate) => candidate.text() === label)
  expect(match, `Expected a button labeled '${label}'`).toBeDefined()
  return match
}

describe('AdminSecurityConfirmModals', () => {
  it('shows no dialog initially, moves focus on open, and restores it on close', async () => {
    const opener = document.createElement('button')
    opener.textContent = 'Tangguhkan Akun'
    document.body.append(opener)

    try {
      const wrapper = mount(AdminSecurityConfirmModals)

      expect(document.body.querySelector('[role="dialog"]')).toBeNull()
      opener.focus()
      await wrapper.setProps({ showSuspend: true })
      await nextTick()

      const dialog = dialogInBody()
      expect(dialog.attributes('aria-modal')).toBe('true')
      expect(document.activeElement).toBe(dialog.element)

      await button(dialog, 'Batal').trigger('click')
      expect(wrapper.emitted('update:showSuspend')).toEqual([[false]])
      await wrapper.setProps({ showSuspend: false })
      await nextTick()
      expect(document.body.querySelector('[role="dialog"]')).toBeNull()
      expect(document.activeElement).toBe(opener)
    } finally {
      opener.remove()
    }
  })

  it('describes suspension, edits the optional audit reason and confirms it', async () => {
    const wrapper = mount(AdminSecurityConfirmModals, {
      props: { showSuspend: true, userName: 'Ayu Lestari', suspendReason: 'Catatan awal' },
    })
    const dialog = dialogInBody()

    expect(dialog.attributes('aria-labelledby')).toBe('suspend-user-modal-title')
    expect(dialog.get('h3#suspend-user-modal-title').text()).toBe('Tangguhkan akun Ayu Lestari?')
    expect(dialog.text()).toContain('Penangguhan Akun')
    expect(dialog.text()).toContain('Seluruh sesi aktif dicabut dan pengguna tidak dapat masuk atau memproses audio hingga diaktifkan kembali.')
    expect(dialog.find('[role="alert"]').exists()).toBe(false)

    const reason = dialog.get('#suspend-reason-input')
    expect(dialog.get('label[for="suspend-reason-input"]').text()).toBe('Alasan Penangguhan (Opsional)')
    expect(reason.element.value).toBe('Catatan awal')
    await reason.setValue('Konfirmasi peninjauan akun')
    expect(wrapper.emitted('update:suspendReason')).toEqual([['Konfirmasi peninjauan akun']])

    await button(dialog, 'Ya, Tangguhkan').trigger('click')
    expect(wrapper.emitted('confirm-suspend')).toEqual([[]])
    expect(wrapper.emitted('confirm-revoke')).toBeUndefined()
    expect(wrapper.emitted('update:showSuspend')).toBeUndefined()
  })

  it('prioritizes suspension while both flags are open and switches to revocation when cleared', async () => {
    const wrapper = mount(AdminSecurityConfirmModals, { props: { showSuspend: true, showRevoke: true } })

    expect(document.body.querySelectorAll('[role="dialog"]')).toHaveLength(1)
    expect(dialogInBody().get('h3').text()).toBe('Tangguhkan akun pengguna?')
    await wrapper.setProps({ showSuspend: false })

    const dialog = dialogInBody()
    expect(document.body.querySelectorAll('[role="dialog"]')).toHaveLength(1)
    expect(dialog.attributes('aria-labelledby')).toBe('revoke-sessions-modal-title')
    expect(dialog.get('h3#revoke-sessions-modal-title').text()).toBe('Cabut semua sesi pengguna?')
    expect(dialog.text()).toContain('Keamanan Sesi')
    expect(dialog.text()).toContain('Semua token autentikasi aktif akan dibatalkan sehingga pengguna langsung keluar dari seluruh perangkat.')
    expect(dialog.find('textarea').exists()).toBe(false)

    await button(dialog, 'Cabut Semua Sesi').trigger('click')
    expect(wrapper.emitted('confirm-revoke')).toEqual([[]])
    expect(wrapper.emitted('confirm-suspend')).toBeUndefined()
  })

  describe.each([
    {
      label: 'suspension',
      open: 'showSuspend',
      loading: 'statusLoading',
      closeLabel: 'Tutup modal penangguhan',
      confirmLabel: 'Ya, Tangguhkan',
      busyLabel: 'Memproses...',
      confirmEvent: 'confirm-suspend',
    },
    {
      label: 'revocation',
      open: 'showRevoke',
      loading: 'revokeLoading',
      closeLabel: 'Tutup modal cabut sesi',
      confirmLabel: 'Cabut Semua Sesi',
      busyLabel: 'Mencabut...',
      confirmEvent: 'confirm-revoke',
    },
  ])('$label dismissal and request states', ({ open, loading, closeLabel, confirmLabel, busyLabel, confirmEvent }) => {
    it('emits dismissal for the close button, cancel button, and backdrop', async () => {
      const wrapper = mount(AdminSecurityConfirmModals, { props: { [open]: true } })
      const dialog = dialogInBody()
      const backdrop = new DOMWrapper(dialog.element.parentElement)

      await dialog.get('h3').trigger('click')
      expect(wrapper.emitted(`update:${open}`)).toBeUndefined()

      await dialog.get(`button[aria-label="${closeLabel}"]`).trigger('click')
      await button(dialog, 'Batal').trigger('click')
      await backdrop.trigger('click')
      expect(wrapper.emitted(`update:${open}`)).toEqual([[false], [false], [false]])
      expect(wrapper.emitted(confirmEvent)).toBeUndefined()
    })

    it('blocks duplicate actions during the request and makes failures retryable', async () => {
      const wrapper = mount(AdminSecurityConfirmModals, { props: { [open]: true, [loading]: true } })
      const dialog = dialogInBody()
      const backdrop = new DOMWrapper(dialog.element.parentElement)
      const close = dialog.get(`button[aria-label="${closeLabel}"]`)
      const cancel = button(dialog, 'Batal')
      const busy = button(dialog, busyLabel)

      expect(busy.find('.lucide-rotate-cw').exists()).toBe(true)
      for (const control of [close, cancel, busy]) {
        expect(control.element.disabled).toBe(true)
        control.element.click()
      }
      const reason = dialog.find('textarea')
      if (reason.exists()) expect(reason.element.disabled).toBe(true)
      await backdrop.trigger('click')
      expect(wrapper.emitted(`update:${open}`)).toBeUndefined()
      expect(wrapper.emitted(confirmEvent)).toBeUndefined()

      await wrapper.setProps({ [loading]: false, modalError: 'Server menolak perubahan keamanan' })
      expect(dialog.get('[role="alert"]').text()).toBe('Server menolak perubahan keamanan')
      expect(close.element.disabled).toBe(false)
      expect(cancel.element.disabled).toBe(false)
      if (reason.exists()) expect(reason.element.disabled).toBe(false)

      const confirm = button(dialog, confirmLabel)
      expect(confirm.element.disabled).toBe(false)
      expect(confirm.find('.lucide-rotate-cw').exists()).toBe(false)
      await confirm.trigger('click')
      expect(wrapper.emitted(confirmEvent)).toEqual([[]])
    })
  })
})
