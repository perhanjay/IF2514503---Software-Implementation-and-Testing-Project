import { DOMWrapper, enableAutoUnmount, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, describe, expect, it } from 'vitest'
import AdminAccountSecurityCard from '../src/components/admin/AdminAccountSecurityCard.vue'
import AdminTokenAdjustmentForm from '../src/components/admin/AdminTokenAdjustmentForm.vue'
import AdminUserLedgerSection from '../src/components/admin/AdminUserLedgerSection.vue'
import AdminUserOverviewCard from '../src/components/admin/AdminUserOverviewCard.vue'

enableAutoUnmount(afterEach)

function button(wrapper, label) {
  const match = wrapper.findAll('button').find((candidate) => candidate.text() === label)
  expect(match, `Missing button: ${label}`).toBeDefined()
  return match
}

function expectSectionHeading(wrapper, label) {
  const section = wrapper.get('section[aria-labelledby]')
  const heading = section.get('h3')
  expect(section.attributes('aria-labelledby')).toBe(heading.attributes('id'))
  expect(heading.text()).toBe(label)
}

describe('AdminAccountSecurityCard', () => {
  it('offers suspension and session revocation for another active account', async () => {
    const wrapper = mount(AdminAccountSecurityCard, { props: { status: 'ACTIVE' } })

    expectSectionHeading(wrapper, 'Keamanan & Status Akun')
    expect(wrapper.text()).toContain('Aktif')
    expect(wrapper.text()).not.toContain('Alasan Penangguhan')
    expect(wrapper.findAll('button').map((control) => control.text())).toEqual([
      'Tangguhkan Akun', 'Cabut Semua Sesi',
    ])

    await button(wrapper, 'Tangguhkan Akun').trigger('click')
    await button(wrapper, 'Cabut Semua Sesi').trigger('click')

    expect(wrapper.emitted('request-suspend')).toEqual([[]])
    expect(wrapper.emitted('request-revoke')).toEqual([[]])
  })

  it('blocks self-suspension while leaving session revocation available', async () => {
    const wrapper = mount(AdminAccountSecurityCard, {
      props: { status: 'ACTIVE', isSelf: true },
    })

    const suspend = button(wrapper, 'Tangguhkan Akun')
    expect(suspend.element.disabled).toBe(true)
    expect(wrapper.text()).toContain('Akun Anda sendiri tidak dapat ditangguhkan.')
    await suspend.trigger('click')
    expect(wrapper.emitted('request-suspend')).toBeUndefined()

    await button(wrapper, 'Cabut Semua Sesi').trigger('click')
    expect(wrapper.emitted('request-revoke')).toEqual([[]])
  })

  it('locks suspension while an active account status change is pending', async () => {
    const wrapper = mount(AdminAccountSecurityCard, {
      props: { status: 'ACTIVE', statusLoading: true },
    })

    const suspend = button(wrapper, 'Tangguhkan Akun')
    expect(suspend.element.disabled).toBe(true)
    expect(button(wrapper, 'Cabut Semua Sesi').element.disabled).toBe(false)
    await suspend.trigger('click')
    expect(wrapper.emitted('request-suspend')).toBeUndefined()
  })

  it('shows the suspension reason, supplies a fallback, and emits reactivation', async () => {
    const wrapper = mount(AdminAccountSecurityCard, {
      props: { status: 'SUSPENDED', statusReason: 'Investigasi mutasi akun' },
    })

    expect(wrapper.text()).toContain('Ditangguhkan')
    expect(wrapper.text()).toContain('Alasan Penangguhan')
    expect(wrapper.text()).toContain('Investigasi mutasi akun')
    expect(wrapper.findAll('button').map((control) => control.text())).toEqual([
      'Aktifkan Kembali', 'Cabut Semua Sesi',
    ])

    await wrapper.setProps({ statusReason: '' })
    expect(wrapper.text()).toContain('Tidak ada alasan yang dicatat.')
    expect(wrapper.text()).not.toContain('Investigasi mutasi akun')

    await button(wrapper, 'Aktifkan Kembali').trigger('click')
    expect(wrapper.emitted('reactivate')).toEqual([[]])
  })

  it('shows independent pending states for reactivation and session revocation', async () => {
    const wrapper = mount(AdminAccountSecurityCard, {
      props: { status: 'SUSPENDED', statusLoading: true },
    })
    const reactivate = button(wrapper, 'Aktifkan Kembali')
    const revoke = button(wrapper, 'Cabut Semua Sesi')

    expect(reactivate.element.disabled).toBe(true)
    expect(reactivate.find('svg.animate-spin').exists()).toBe(true)
    expect(revoke.element.disabled).toBe(false)
    await reactivate.trigger('click')
    expect(wrapper.emitted('reactivate')).toBeUndefined()

    await wrapper.setProps({ statusLoading: false, revokeLoading: true })
    expect(reactivate.element.disabled).toBe(false)
    expect(reactivate.find('svg.animate-spin').exists()).toBe(false)
    expect(revoke.element.disabled).toBe(true)
    expect(revoke.find('svg.animate-spin').exists()).toBe(true)
    await revoke.trigger('click')
    expect(wrapper.emitted('request-revoke')).toBeUndefined()
  })
})

describe('AdminTokenAdjustmentForm', () => {
  const amountInput = (wrapper) => wrapper.get('input[type="number"]')
  const descriptionInput = (wrapper) => wrapper.get('textarea')
  const submitButton = (wrapper) => wrapper.get('button[type="submit"]')

  function expectSelectedType(wrapper, selected) {
    expect(wrapper.findAll('button[aria-pressed="true"]').map((control) => control.text()))
      .toEqual([selected])
    expect(wrapper.findAll('button[aria-pressed="false"]')).toHaveLength(2)
  }

  it('starts with a projected one-token top-up and submits a trimmed reason at the minimum length', async () => {
    const wrapper = mount(AdminTokenAdjustmentForm, { props: { balance: 1250 } })
    const amount = amountInput(wrapper)
    const reason = descriptionInput(wrapper)

    expectSectionHeading(wrapper, 'Penyesuaian Saldo Token')
    expect(wrapper.get(`label[for="${amount.attributes('id')}"]`).text()).toBe('Jumlah Token')
    expect(wrapper.get(`label[for="${reason.attributes('id')}"]`).text())
      .toBe('Alasan Penyesuaian (Min. 5 Karakter)')
    expectSelectedType(wrapper, 'Top-Up (+)')
    expect(amount.element.value).toBe('1')
    expect(wrapper.text()).toContain('1.250 → 1.251 Token')
    expect(submitButton(wrapper).element.disabled).toBe(true)

    await reason.setValue('  test  ')
    expect(submitButton(wrapper).element.disabled).toBe(true)
    await wrapper.get('form').trigger('submit')
    expect(wrapper.emitted('submit')).toBeUndefined()

    await reason.setValue('  valid  ')
    expect(submitButton(wrapper).element.disabled).toBe(false)
    await wrapper.get('form').trigger('submit')
    expect(wrapper.emitted('submit')).toEqual([
      [{ amount: 1, type: 'TOPUP', description: 'valid' }],
    ])
  })

  it.each(['', '0', '-1', '1.5'])('blocks an invalid amount %j and keeps the projected balance unchanged', async (input) => {
    const wrapper = mount(AdminTokenAdjustmentForm, { props: { balance: 8 } })
    await descriptionInput(wrapper).setValue('Koreksi saldo')
    await amountInput(wrapper).setValue(input)

    expect(wrapper.text()).toContain('8 → 8 Token')
    expect(submitButton(wrapper).element.disabled).toBe(true)
    await wrapper.get('form').trigger('submit')
    expect(wrapper.emitted('submit')).toBeUndefined()
  })

  it('selects a refund, projects the credit, and submits the refund amount', async () => {
    const wrapper = mount(AdminTokenAdjustmentForm)

    await button(wrapper, 'Refund (+)').trigger('click')
    await amountInput(wrapper).setValue('12')
    await descriptionInput(wrapper).setValue('Pengembalian token')

    expectSelectedType(wrapper, 'Refund (+)')
    expect(wrapper.text()).toContain('0 → 12 Token')
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    await wrapper.get('form').trigger('submit')
    expect(wrapper.emitted('submit')).toEqual([
      [{ amount: 12, type: 'REFUND', description: 'Pengembalian token' }],
    ])
  })

  it('blocks an overdrawn deduction and allows a deduction equal to the updated balance', async () => {
    const wrapper = mount(AdminTokenAdjustmentForm, { props: { balance: 8 } })
    await button(wrapper, 'Potong (-)').trigger('click')
    await amountInput(wrapper).setValue('9')
    await descriptionInput(wrapper).setValue('Koreksi tagihan')

    expectSelectedType(wrapper, 'Potong (-)')
    expect(wrapper.text()).toContain('8 → -1 Token')
    expect(wrapper.get('[role="alert"]').text()).toContain('pemotongan sebesar 9 Token')
    expect(submitButton(wrapper).element.disabled).toBe(true)
    await wrapper.get('form').trigger('submit')
    expect(wrapper.emitted('submit')).toBeUndefined()

    await wrapper.setProps({ balance: 9 })
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('9 → 0 Token')
    expect(submitButton(wrapper).element.disabled).toBe(false)
    await wrapper.get('form').trigger('submit')
    expect(wrapper.emitted('submit')).toEqual([
      [{ amount: 9, type: 'DEDUCTION', description: 'Koreksi tagihan' }],
    ])
  })

  it('disables all controls and prevents duplicate submission while saving', async () => {
    const wrapper = mount(AdminTokenAdjustmentForm, { props: { balance: 10 } })
    await descriptionInput(wrapper).setValue('Koreksi saldo')
    expect(submitButton(wrapper).element.disabled).toBe(false)

    await wrapper.setProps({ loading: true })
    const controls = wrapper.findAll('button, input, textarea')
    expect(controls).toHaveLength(6)
    expect(controls.every((control) => control.element.disabled)).toBe(true)
    expect(submitButton(wrapper).find('svg.animate-spin').exists()).toBe(true)

    await button(wrapper, 'Refund (+)').trigger('click')
    expectSelectedType(wrapper, 'Top-Up (+)')
    await wrapper.get('form').trigger('submit')
    expect(wrapper.emitted('submit')).toBeUndefined()
  })

  it('clears the amount and reason through the exposed reset while preserving the selected type', async () => {
    const wrapper = mount(AdminTokenAdjustmentForm, { props: { balance: 20 } })
    await button(wrapper, 'Potong (-)').trigger('click')
    await amountInput(wrapper).setValue('5')
    await descriptionInput(wrapper).setValue('Penyesuaian akun')

    wrapper.vm.resetForm()
    await nextTick()

    expectSelectedType(wrapper, 'Potong (-)')
    expect(amountInput(wrapper).element.value).toBe('1')
    expect(descriptionInput(wrapper).element.value).toBe('')
    expect(wrapper.text()).toContain('20 → 19 Token')
    expect(submitButton(wrapper).element.disabled).toBe(true)
  })
})

describe('AdminUserLedgerSection', () => {
  it('labels the history region and displays an empty state for the default ledger', () => {
    const wrapper = mount(AdminUserLedgerSection)

    expectSectionHeading(wrapper, 'Riwayat Transaksi')
    expect(wrapper.text()).toContain('0 Mutasi')
    expect(wrapper.text()).toContain('Belum ada catatan riwayat transaksi untuk akun ini.')
    expect(wrapper.findAll('p')).toHaveLength(0)
  })

  it('renders signed amounts, references, dates, and readable transaction fallbacks', () => {
    const createdAt = new Date(2026, 10, 3, 8, 15).toISOString()
    const wrapper = mount(AdminUserLedgerSection, {
      props: {
        transactions: [
          { id: 'topup', type: 'TOPUP', amount: 1250, description: 'Isi saldo via transfer', referenceId: 'PAY-001', createdAt },
          { id: 'deduct', type: 'DEDUCTION', amount: 12, description: 'Pemrosesan sesi', createdAt },
          { id: 'grant', type: 'WELCOME_GRANT', amount: 25, createdAt },
          { id: 'refund', type: 'REFUND', amount: 3, createdAt },
          { type: 'toString', amount: 0, description: 'Mutasi tanpa kategori', createdAt: 'invalid' },
          { amount: -2, description: 'Data lama tanpa tipe' },
        ],
      },
    })

    expect(wrapper.text()).toContain('6 Mutasi')
    const descriptions = wrapper.findAll('p')
    expect(descriptions.map((description) => description.text())).toEqual([
      'Isi saldo via transfer', 'Pemrosesan sesi', 'Bonus & Klaim', 'Pengembalian',
      'Mutasi tanpa kategori', 'Data lama tanpa tipe',
    ])

    const [topup, deduction, grant, refund, unknown, missingType] = descriptions.map(
      (description) => new DOMWrapper(description.element.parentElement),
    )
    expect(topup.text()).toContain('Top-Up')
    expect(topup.text()).toContain('+1.250 Token')
    expect(topup.get('[title="PAY-001"]').text()).toBe('PAY-001')
    expect(topup.text()).toContain('3 Nov 2026, 08.15')
    expect(deduction.text()).toContain('Pemakaian')
    expect(deduction.text()).toContain('-12 Token')
    expect(deduction.find('[title]').exists()).toBe(false)
    expect(grant.text()).toContain('+25 Token')
    expect(refund.text()).toContain('+3 Token')
    expect(unknown.text()).toContain('toString')
    expect(unknown.text()).toContain('0 Token')
    expect(unknown.find('svg.lucide-coins').exists()).toBe(true)
    expect(unknown.element.lastElementChild.textContent.trim()).toBe('-')
    expect(missingType.text()).toContain('-2 Token')
    expect(missingType.find('svg.lucide-coins').exists()).toBe(true)
    expect(missingType.element.lastElementChild.textContent.trim()).toBe('-')
  })

  it('labels an admin debit as Deduction in the account ledger', () => {
    const wrapper = mount(AdminUserLedgerSection, {
      props: { transactions: [{ type: 'DEDUCTION', amount: -3, referenceId: 'ADM:admin-42', description: 'Koreksi saldo' }] },
    })
    expect(wrapper.text()).toContain('Deduction')
    expect(wrapper.text()).toContain('-3 Token')
    expect(wrapper.text()).toContain('Koreksi saldo')
  })

  it('renders only the first twenty entries in order and refreshes when the ledger changes', async () => {
    const transactions = Array.from({ length: 21 }, (_, index) => ({
      id: `entry-${index + 1}`, type: 'TOPUP', amount: 1, description: `Mutasi ${index + 1}`,
    }))
    const wrapper = mount(AdminUserLedgerSection, { props: { transactions } })

    expect(wrapper.text()).toContain('20 Mutasi')
    const descriptions = wrapper.findAll('p')
    expect(descriptions).toHaveLength(20)
    expect(descriptions[0].text()).toBe('Mutasi 1')
    expect(descriptions[19].text()).toBe('Mutasi 20')
    expect(wrapper.text()).not.toContain('Mutasi 21')

    await wrapper.setProps({ transactions: [transactions[20]] })
    expect(wrapper.text()).toContain('1 Mutasi')
    expect(wrapper.findAll('p').map((description) => description.text())).toEqual(['Mutasi 21'])
  })

  it('falls back to an empty ledger when the API supplies a null transaction list', () => {
    const wrapper = mount(AdminUserLedgerSection, {
      props: { transactions: null },
    })

    expect(wrapper.text()).toContain('0 Mutasi')
    expect(wrapper.text()).toContain('Belum ada catatan riwayat transaksi untuk akun ini.')
  })
})

describe('AdminUserOverviewCard', () => {
  it('shows identity, account badges, and localized wallet and session totals', () => {
    const wrapper = mount(AdminUserOverviewCard, {
      props: {
        user: {
          name: 'Ari Pratama',
          email: 'ari@example.test',
          role: 'ADMIN',
          status: 'ACTIVE',
          wallet: { balance: 1250 },
          sessionStats: { total: 1234, successful: 1220, failed: 14 },
        },
      },
    })

    const region = wrapper.get('section[aria-label="Ringkasan Pengguna"]')
    expect(region.get('h3').text()).toBe('Ari Pratama')
    expect(region.text()).toContain('ari@example.test')
    expect(region.text()).toContain('Admin')
    expect(region.text()).toContain('Aktif')
    expect(region.text()).toMatch(/Saldo Token\s*1\.250\s*Token/)
    expect(region.text()).toMatch(/Total Sesi\s*1\.234/)
    expect(region.text()).toMatch(/Berhasil\s*1\.220/)
    expect(region.text()).toMatch(/Gagal\s*14/)
  })

  it('updates account badges and displays safe defaults for missing profile and session fields', async () => {
    const wrapper = mount(AdminUserOverviewCard, {
      props: {
        user: { name: 'Ari Pratama', email: 'ari@example.test', role: 'ADMIN', status: 'ACTIVE' },
      },
    })
    await wrapper.setProps({
      user: { role: 'AUDIO_ENGINEER', status: 'SUSPENDED', sessionStats: { failed: 2 } },
    })

    expect(wrapper.get('h3').text()).toBe('-')
    expect(wrapper.get('p').text()).toBe('-')
    expect(wrapper.text()).toContain('Audio Engineer')
    expect(wrapper.text()).toContain('Ditangguhkan')
    expect(wrapper.text()).not.toContain('Ari Pratama')
    expect(wrapper.text()).toMatch(/Saldo Token\s*0\s*Token/)
    expect(wrapper.text()).toMatch(/Total Sesi\s*0/)
    expect(wrapper.text()).toMatch(/Berhasil\s*0/)
    expect(wrapper.text()).toMatch(/Gagal\s*2/)

    await wrapper.setProps({ user: {} })
    expect(wrapper.text()).toMatch(/Gagal\s*0/)
    expect(wrapper.text()).not.toContain('Ditangguhkan')
  })
})
