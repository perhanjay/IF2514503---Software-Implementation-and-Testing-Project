import { enableAutoUnmount, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import AdminTransactionsDirectory from '../src/components/admin/AdminTransactionsDirectory.vue'
import AdminUsersDirectory from '../src/components/admin/AdminUsersDirectory.vue'

enableAutoUnmount(afterEach)

const joinedAt = '2026-11-03T14:05:00'
const engineer = { id: 'engineer-42', name: 'Ayu Lestari', email: 'ayu@example.test' }
const users = [
  { id: 'admin-17', name: 'Raka Putra', email: 'raka@example.test', role: 'ADMIN', status: 'ACTIVE', wallet: { balance: 1250 }, createdAt: joinedAt },
  { ...engineer, role: 'AUDIO_ENGINEER', status: 'SUSPENDED', wallet: null },
]
const transactions = [
  { id: 'tx-1', type: 'TOPUP', amount: 1250, user: engineer, description: 'Pembelian paket studio', referenceId: 'payment-order-42', createdAt: joinedAt },
  { id: 'tx-2', type: 'DEDUCTION', amount: 25, description: '', referenceId: null },
  { id: 'tx-3', type: 'WELCOME_GRANT', amount: 10 },
  { id: 'tx-4', type: 'REFUND', amount: 5 },
  { id: 'tx-5', type: 'MANUAL_ADJUSTMENT', amount: -2 },
  { id: 'tx-6', amount: 0 },
]

function button(wrapper, label) {
  const match = wrapper.findAll('button').find((candidate) => candidate.text() === label)
  expect(match, `Expected a button labeled '${label}'`).toBeDefined()
  return match
}

function paginationControls(wrapper) {
  return [button(wrapper, 'Sebelumnya'), button(wrapper, 'Berikutnya')]
}

function assertPagesDisabled(wrapper, previous, next) {
  expect(paginationControls(wrapper).map((control) => control.element.disabled)).toEqual([previous, next])
}

describe.each([
  {
    label: 'Direktori Pengguna',
    component: AdminUsersDirectory,
    entries: { users },
    emptyText: 'Tidak ada pengguna ditemukan',
    totalLabel: 'pengguna',
    count: users.length,
  },
  {
    label: 'Direktori Transaksi Token',
    component: AdminTransactionsDirectory,
    entries: { transactions },
    emptyText: 'Tidak ada transaksi ditemukan',
    totalLabel: 'mutasi',
    count: transactions.length,
  },
])('$label shared directory states', ({ label, component, entries, emptyText, totalLabel, count }) => {
  it('announces initial loading and prioritizes it over a stale error', async () => {
    const wrapper = mount(component, { props: { loading: true, error: 'Galat sebelumnya' } })

    const region = wrapper.get(`section[aria-label="${label}"]`)
    const loading = region.get('[aria-busy="true"][aria-live="polite"]')
    expect(loading.element.children).toHaveLength(5)
    expect(region.find('[role="alert"]').exists()).toBe(false)
    expect(region.find('table').exists()).toBe(false)
    expect(region.text()).not.toContain(emptyText)

    await wrapper.setProps({ loading: false })
    expect(region.find('[aria-busy="true"]').exists()).toBe(false)
    expect(region.get('[role="alert"]').text()).toContain('Galat sebelumnya')
    await button(region, 'Coba Lagi').trigger('click')
    expect(wrapper.emitted('retry')).toEqual([[]])
  })

  it('offers to reset filters only when the empty result was filtered', async () => {
    const wrapper = mount(component)

    expect(wrapper.text()).toContain(emptyText)
    expect(wrapper.find('table').exists()).toBe(false)
    expect(wrapper.findAll('button')).toHaveLength(0)

    await wrapper.setProps({ hasActiveFilters: true })
    await button(wrapper, 'Reset Filter').trigger('click')
    expect(wrapper.emitted('clear-filters')).toEqual([[]])
    expect(wrapper.emitted('retry')).toBeUndefined()

    await wrapper.setProps({ hasActiveFilters: false })
    expect(wrapper.text()).toContain(emptyText)
    expect(wrapper.findAll('button')).toHaveLength(0)
  })

  it('keeps results during refresh and emits only permitted neighboring pages', async () => {
    const wrapper = mount(component, {
      props: { ...entries, currentPage: 2, pagination: { page: 2, limit: 20, total: 1234, totalPages: 3 } },
    })

    expect(wrapper.text()).toContain(`Menampilkan ${count} dari 1.234 ${totalLabel}`)
    expect(wrapper.text()).toContain('Halaman 2 dari 3')
    assertPagesDisabled(wrapper, false, false)

    const [previous, next] = paginationControls(wrapper)
    await previous.trigger('click')
    await next.trigger('click')
    expect(wrapper.emitted('page-change')).toEqual([[1], [3]])

    await wrapper.setProps({ loading: true, error: 'Gagal menyegarkan data' })
    expect(wrapper.findAll('tbody tr')).toHaveLength(count)
    expect(wrapper.find('[aria-busy="true"]').exists()).toBe(false)
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    assertPagesDisabled(wrapper, true, true)
    previous.element.click()
    next.element.click()
    expect(wrapper.emitted('page-change')).toEqual([[1], [3]])

    await wrapper.setProps({ loading: false, currentPage: 1, pagination: { page: 1, total: 1234, totalPages: 3 } })
    assertPagesDisabled(wrapper, true, false)
    await wrapper.setProps({ currentPage: 3, pagination: { page: 3, total: 1234, totalPages: 3 } })
    expect(wrapper.text()).toContain('Halaman 3 dari 3')
    assertPagesDisabled(wrapper, false, true)
  })

  it('falls back to a single page when the response has no page counts', async () => {
    const wrapper = mount(component, { props: entries })

    expect(wrapper.text()).toContain('Halaman 1 dari 1')
    assertPagesDisabled(wrapper, true, true)

    await wrapper.setProps({ pagination: { page: 0, total: count, totalPages: 0 } })
    expect(wrapper.text()).toContain(`Menampilkan ${count} dari ${count} ${totalLabel}`)
    expect(wrapper.text()).toContain('Halaman 1 dari 1')
    assertPagesDisabled(wrapper, true, true)
  })
})

describe('AdminUsersDirectory populated results', () => {
  it('shows identity, role, status, quota and join date on desktop and mobile', async () => {
    const wrapper = mount(AdminUsersDirectory, { props: { users } })
    const rows = wrapper.findAll('tbody tr')
    const cards = wrapper.findAll('[class~="md:hidden"] > div')
    expect(rows).toHaveLength(users.length)
    expect(cards).toHaveLength(users.length)

    const displays = [
      { role: 'Admin', status: 'Aktif', quota: '1.250', date: '3 Nov 2026', icon: 'circle-check' },
      { role: 'Audio Engineer', status: 'Ditangguhkan', quota: '0', date: '-', icon: 'ban' },
    ]

    for (const [index, { role, status, quota, date, icon }] of displays.entries()) {
      const { name, email } = users[index]
      const [identity, roleCell, statusCell, quotaCell, dateCell] = rows[index].findAll('td')
      expect(identity.findAll('div').map((element) => element.text())).toEqual([name, email])
      expect(roleCell.text()).toBe(role)
      expect(statusCell.text()).toBe(status)
      expect(statusCell.find(`.lucide-${icon}`).exists()).toBe(true)
      expect(quotaCell.findAll('span').map((span) => span.text())).toEqual([quota, 'Token'])
      expect(dateCell.text()).toBe(date)

      const card = cards[index]
      expect(card.text()).toContain(name)
      expect(card.text()).toContain(email)
      expect(card.text()).toContain(role)
      expect(card.text()).toContain(status)
      expect(card.find(`.lucide-${icon}`).exists()).toBe(true)
      expect(card.get('strong').text()).toBe(`${quota} Token`)
      expect(card.findAll('span').some((span) => span.text() === date)).toBe(true)
    }

    await button(rows[0], 'Kelola').trigger('click')
    await button(cards[1], 'Kelola').trigger('click')
    expect(wrapper.emitted('manage-user')).toEqual([['admin-17'], ['engineer-42']])
  })
})

describe('AdminTransactionsDirectory populated results', () => {
  it('shows ledger entries and opens the associated user through either layout', async () => {
    const wrapper = mount(AdminTransactionsDirectory, { props: { transactions } })
    const rows = wrapper.findAll('tbody tr')
    const cards = wrapper.findAll('[class~="lg:hidden"] > div')
    expect(rows).toHaveLength(transactions.length)
    expect(cards).toHaveLength(transactions.length)

    const [time, user, , amount, description, reference] = rows[0].findAll('td')
    expect(time.text()).toMatch(/^3 Nov 2026.*14[.:]05$/)
    expect(user.text()).toContain(engineer.email)
    expect(amount.findAll('span').map((span) => span.text())).toEqual(['+1.250', 'Token'])
    expect(description.text()).toBe('Pembelian paket studio')
    expect(reference.get('[title="payment-order-42"]').text()).toBe('payment-order-42')
    expect(cards[0].get('[title="payment-order-42"]').text()).toBe('payment-order-42')
    expect(cards[0].get('p').text()).toBe('Pembelian paket studio')
    expect(cards[0].text()).toMatch(/3 Nov 2026.*14[.:]05/)

    const missingUserRow = rows[1]
    const [missingTime, missingUser, , missingUserAmount, ...missingFields] = missingUserRow.findAll('td')
    expect(missingTime.text()).toBe('-')
    expect(missingUser.text()).toBe('Pengguna Tidak Tersedia')
    expect(missingUserAmount.findAll('span').map((span) => span.text())).toEqual(['-25', 'Token'])
    expect(missingFields.map((cell) => cell.text())).toEqual(['-', '-', '-'])
    expect(missingUserRow.findAll('button')).toHaveLength(0)
    expect(cards[1].text()).toContain('Pengguna Tidak Tersedia')
    expect(cards[1].get('p').text()).toBe('-')
    expect(cards[1].find('[title]').exists()).toBe(false)
    expect(cards[1].findAll('button')).toHaveLength(0)

    for (const entry of [rows[0], cards[0]]) {
      const userLink = entry.findAll('button').find((control) => control.text().includes(engineer.email))
      expect(userLink?.text()).toContain(engineer.name)
      await userLink.trigger('click')
      await button(entry, 'Detail Pengguna').trigger('click')
    }
    expect(wrapper.emitted('open-user')).toEqual(Array.from({ length: 4 }, () => [engineer.id]))
  })

  it('uses the matching labels, icons and signed amounts for known and fallback types', () => {
    const wrapper = mount(AdminTransactionsDirectory, { props: { transactions } })
    const rows = wrapper.findAll('tbody tr')
    const cards = wrapper.findAll('[class~="lg:hidden"] > div')
    const presentations = [
      ['Top-Up', 'arrow-down-left', '+1.250', 'text-[#15803d]'],
      ['Pemakaian', 'arrow-up-right', '-25', 'text-[#be123c]'],
      ['Bonus & Klaim', 'gift', '+10', 'text-[#15803d]'],
      ['Pengembalian', 'rotate-ccw', '+5', 'text-[#15803d]'],
      ['MANUAL_ADJUSTMENT', 'coins', '-2', 'text-[#be123c]'],
      ['-', 'coins', '0', 'text-[#60605e]'],
    ]

    for (const [index, [label, icon, amount, color]] of presentations.entries()) {
      for (const entry of [rows[index], cards[index]]) {
        const iconElement = entry.get(`.lucide-${icon}`)
        expect(iconElement.element.parentElement.textContent).toBe(label)
        const amountElement = entry.findAll('span').find((span) => span.text() === amount)
        expect(amountElement?.classes()).toContain(color)
      }
    }
  })

  it('labels an admin debit as Deduction in both directory layouts', () => {
    const wrapper = mount(AdminTransactionsDirectory, {
      props: { transactions: [{ id: 'admin-debit', type: 'DEDUCTION', amount: -3, referenceId: 'ADM:admin-42' }] },
    })
    for (const row of [wrapper.get('tbody tr'), wrapper.get('[class~="lg:hidden"] > div')]) {
      expect(row.get('.lucide-arrow-up-right').element.parentElement.textContent).toBe('Deduction')
    }
  })
})
