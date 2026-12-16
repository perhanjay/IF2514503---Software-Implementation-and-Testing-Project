import { enableAutoUnmount, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import TokenLedgerCard from '../src/components/billing/TokenLedgerCard.vue'
import TokenPackageSelector from '../src/components/billing/TokenPackageSelector.vue'
import WalletBalanceCard from '../src/components/billing/WalletBalanceCard.vue'

enableAutoUnmount(afterEach)

function controlByText(wrapper, selector, label) {
  const control = wrapper.findAll(selector).find((candidate) => candidate.text() === label)
  expect(control, `Missing control: ${label}`).toBeDefined()
  return control
}

describe('TokenLedgerCard', () => {
  it('renders transaction labels, cleans claim descriptions and formats signed amounts and dates', () => {
    const createdAt = '2026-11-28T14:30:00.000Z'
    const formattedDate = new Intl.DateTimeFormat('id-ID', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(createdAt))
    const wrapper = mount(TokenLedgerCard, {
      props: {
        transactions: [
          { id: 'topup', type: 'TOPUP', amount: 25, description: '  Paket Studio  ', createdAt },
          { id: 'grant', type: 'WELCOME_GRANT', amount: 5, createdAt: 'invalid-date' },
          { id: 'daily-tag', type: 'WELCOME_GRANT', amount: 1, description: '[Klaim Harian]  Hadiah Senin' },
          { id: 'daily-code', type: 'WELCOME_GRANT', amount: '1', description: 'DAILY_FREE_CLAIM' },
          { id: 'refund', type: 'REFUND', amount: 3, description: '   ' },
          { id: 'debit', type: 'DEDUCTION', amount: -5, description: 'Perbaikan stem' },
        ],
      },
    })

    const rows = wrapper.findAll('[role="list"] li')
    expect(rows).toHaveLength(6)
    const expectedRows = [
      ['Top-Up Paket', 'Paket Studio', formattedDate, '+25'],
      ['Bonus Selamat Datang', 'Bonus Selamat Datang', '-', '+5'],
      ['Klaim Harian', 'Hadiah Senin', '-', '+1'],
      ['Klaim Harian', 'Klaim Harian', '-', '+1'],
      ['Pengembalian Token', 'Pengembalian Token', '-', '+3'],
      ['Pemrosesan Sesi', 'Perbaikan stem', '-', '-5'],
    ]
    rows.forEach((row, index) => {
      const [label, description, date, amount] = expectedRows[index]
      expect(row.findAll('span').map((span) => span.text())).toEqual(
        expect.arrayContaining([label, date, amount]),
      )
      expect(row.get('p').text()).toBe(description)
      expect(row.get('p').attributes('title')).toBe(description)
    })
    expect(wrapper.text()).toContain('6 Mutasi')
    expect(wrapper.text()).not.toContain('Tampilkan Semua')
  })

  it('filters credits and debits, expands past six rows, and resets expansion when switching tabs', async () => {
    const credits = Array.from({ length: 7 }, (_, index) => ({
      id: `credit-${index + 1}`,
      amount: String(index + 1),
      type: 'TOPUP',
      description: `Pembelian ${index + 1}`,
    }))
    const usage = { id: 'debit', amount: '-3', type: 'DEDUCTION', description: 'Ekspor sesi' }
    const zero = { id: 'zero', amount: 0, description: 'Penyesuaian saldo' }
    const wrapper = mount(TokenLedgerCard, { props: { transactions: [usage, zero, ...credits] } })
    const tablist = wrapper.get('[role="tablist"]')
    const tab = (label) => controlByText(tablist, '[role="tab"]', label)
    const descriptions = () => wrapper.findAll('li p').map((row) => row.text())
    const expectedCredits = credits.map(({ description }) => description)

    expect(tab('Semua').attributes('aria-selected')).toBe('true')
    expect(wrapper.text()).toContain('9 Mutasi')
    expect(descriptions()).toEqual([usage.description, zero.description, ...expectedCredits.slice(0, 4)])

    await tab('Token Masuk').trigger('click')
    expect(tab('Token Masuk').attributes('aria-selected')).toBe('true')
    expect(tab('Semua').attributes('aria-selected')).toBe('false')
    expect(wrapper.text()).toContain('7 Mutasi')
    expect(descriptions()).toEqual(expectedCredits.slice(0, 6))

    await controlByText(wrapper, 'button', 'Tampilkan Semua').trigger('click')
    expect(descriptions()).toEqual(expectedCredits)
    await controlByText(wrapper, 'button', 'Tampilkan Lebih Sedikit').trigger('click')
    expect(descriptions()).toEqual(expectedCredits.slice(0, 6))

    await controlByText(wrapper, 'button', 'Tampilkan Semua').trigger('click')
    await tab('Pemakaian').trigger('click')
    expect(tab('Pemakaian').attributes('aria-selected')).toBe('true')
    expect(wrapper.text()).toContain('1 Mutasi')
    expect(descriptions()).toEqual([usage.description])
    expect(wrapper.text()).not.toContain('Tampilkan Lebih Sedikit')

    await tab('Token Masuk').trigger('click')
    expect(descriptions()).toEqual(expectedCredits.slice(0, 6))
    expect(controlByText(wrapper, 'button', 'Tampilkan Semua').element.disabled).toBe(false)
  })

  it('shows an admin deduction separately from tokens used to process a session', async () => {
    const wrapper = mount(TokenLedgerCard, {
      props: {
        transactions: [
          { id: 'admin', type: 'DEDUCTION', amount: -3, referenceId: 'ADM:admin-42', description: 'Koreksi saldo' },
          { id: 'session', type: 'DEDUCTION', amount: -5, referenceId: 'session-42', description: 'Perbaikan stem' },
          { id: 'refund', type: 'REFUND', amount: 2, referenceId: 'ADM:admin-42', description: 'Kompensasi pengguna' },
        ],
      },
    })
    const [adminDebit, usage, refund] = wrapper.findAll('li')
    expect(adminDebit.text()).toContain('Deduction')
    expect(adminDebit.text()).toContain('Koreksi saldo')
    expect(adminDebit.text()).toContain('-3')
    expect(usage.text()).toContain('Pemrosesan Sesi')
    expect(refund.text()).toContain('Pengembalian Token')

    await controlByText(wrapper, '[role="tab"]', 'Deduction').trigger('click')
    expect(wrapper.findAll('li p').map((entry) => entry.text())).toEqual(['Koreksi saldo'])
    await controlByText(wrapper, '[role="tab"]', 'Pemakaian').trigger('click')
    expect(wrapper.findAll('li p').map((entry) => entry.text())).toEqual(['Perbaikan stem'])
  })

  it('offers distinct guidance for a missing ledger and a filter with no matches', async () => {
    const wrapper = mount(TokenLedgerCard)
    expect(wrapper.text()).toContain('0 Mutasi')
    expect(wrapper.text()).toContain('Belum ada catatan mutasi')
    expect(wrapper.text()).toContain('Gunakan tombol Klaim Token Harian')
    expect(wrapper.find('[role="list"]').exists()).toBe(false)

    await wrapper.setProps({ transactions: [{ id: 'only-credit', amount: 5, type: 'TOPUP' }] })
    await controlByText(wrapper, '[role="tab"]', 'Pemakaian').trigger('click')
    expect(wrapper.text()).toContain('0 Mutasi')
    expect(wrapper.text()).toContain('Tidak ada mutasi pada filter ini')
    expect(wrapper.text()).toContain('Pilih tab Semua')

    await controlByText(wrapper, '[role="tab"]', 'Semua').trigger('click')
    expect(wrapper.get('[role="list"]').text()).toContain('+5')
    await wrapper.setProps({ transactions: null })
    expect(wrapper.text()).toContain('Belum ada catatan mutasi')
  })

  it('locks refresh during loading, retries a failed fetch, and keeps existing rows visible during refresh', async () => {
    const wrapper = mount(TokenLedgerCard, { props: { loading: true, error: 'Koneksi terputus' } })
    const refresh = controlByText(wrapper, 'button', 'Segarkan')
    expect(wrapper.get('[aria-busy="true"]').attributes('aria-label')).toBe('Memuat riwayat mutasi token')
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    expect(refresh.element.disabled).toBe(true)
    await refresh.trigger('click')
    expect(wrapper.emitted('refresh')).toBeUndefined()

    await wrapper.setProps({ loading: false })
    const alert = wrapper.get('[role="alert"]')
    expect(alert.text()).toContain('Gagal memuat riwayat mutasi')
    expect(alert.text()).toContain('Koneksi terputus')
    await controlByText(alert, 'button', 'Coba Lagi').trigger('click')
    expect(wrapper.emitted('refresh')).toEqual([[]])

    await wrapper.setProps({ transactions: [{ id: 'prior-credit', amount: 8, type: 'TOPUP' }] })
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    expect(wrapper.get('[role="list"]').text()).toContain('+8')
    await refresh.trigger('click')
    expect(wrapper.emitted('refresh')).toEqual([[], []])

    await wrapper.setProps({ loading: true })
    expect(refresh.element.disabled).toBe(true)
    expect(wrapper.find('[aria-busy="true"]').exists()).toBe(false)
    expect(wrapper.get('[role="list"]').text()).toContain('+8')
  })
})

describe('WalletBalanceCard', () => {
  it.each([
    [0, 'Kuota Habis', '0x Sesi/Stem · 0x Split · 0x PDF'],
    [1, 'Saldo Menipis', '0x Sesi/Stem · 0x Split · 0x PDF'],
    [2, 'Siap Digunakan', '0x Sesi/Stem · 0x Split · 1x PDF'],
    [17, 'Siap Digunakan', '3x Sesi/Stem · 5x Split · 8x PDF'],
  ])('shows the balance status and whole-service capacity for %i tokens', (balance, status, capacity) => {
    const wrapper = mount(WalletBalanceCard, { props: { balance } })
    expect(wrapper.get('#wallet-balance-heading').text()).toBe('Saldo Kuota Studio')
    expect(wrapper.text()).toContain(status)
    expect(wrapper.text()).toContain(capacity)
    expect(wrapper.text()).toMatch(new RegExp(`Saldo Kuota Aktif\\s*${balance}\\s*Token`))
    expect(wrapper.text()).toContain('+0 Masuk')
    expect(wrapper.text()).toContain('-0 Terpakai')
  })

  it('sums numeric credits and absolute debits and updates when the wallet data changes', async () => {
    const wrapper = mount(WalletBalanceCard, {
      props: {
        balance: 6,
        transactions: [
          { amount: '11' }, { amount: 4 }, { amount: -5 }, { amount: '-2' },
          { amount: 0 }, { amount: 'invalid' }, {}, null,
        ],
      },
    })

    expect(wrapper.text()).toContain('+15 Masuk')
    expect(wrapper.text()).toContain('-7 Terpakai')

    await wrapper.setProps({ balance: 1, transactions: [{ amount: -5 }] })
    expect(wrapper.text()).toContain('Saldo Menipis')
    expect(wrapper.text()).toContain('+0 Masuk')
    expect(wrapper.text()).toContain('-5 Terpakai')

    await wrapper.setProps({ transactions: null })
    expect(wrapper.text()).toContain('+0 Masuk')
    expect(wrapper.text()).toContain('-0 Terpakai')
  })

  it('announces loading before exposing the balance and ledger summary', async () => {
    const wrapper = mount(WalletBalanceCard, {
      props: { loading: true, balance: 9, transactions: [{ amount: 10 }, { amount: -1 }] },
    })

    expect(wrapper.get('[aria-busy="true"]').attributes('aria-label')).toBe('Memuat informasi saldo token')
    expect(wrapper.text()).not.toContain('Saldo Kuota Aktif')
    expect(wrapper.text()).not.toContain('Siap Digunakan')
    expect(wrapper.text()).not.toContain('Ringkasan Mutasi Terbaru')

    await wrapper.setProps({ loading: false })
    expect(wrapper.find('[aria-busy="true"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('Siap Digunakan')
    expect(wrapper.text()).toContain('1x Sesi/Stem · 3x Split · 4x PDF')
    expect(wrapper.text()).toContain('+10 Masuk')
    expect(wrapper.text()).toContain('-1 Terpakai')
  })
})

describe('TokenPackageSelector', () => {
  const starter = { id: 'PKG-10', name: 'Starter', tokens: 10, priceIdr: 25000 }
  const studio = { id: 'PKG-25', name: 'Studio', tokens: 25, priceIdr: 50000, description: 'Untuk studio kecil' }
  const pro = { id: 'PKG-60', name: 'Pro', tokens: 60, priceIdr: 90000 }

  it('announces catalog loading, offers retry on failure, and explains an empty catalog', async () => {
    const wrapper = mount(TokenPackageSelector, { props: { loading: true, error: 'Katalog tidak dapat diakses' } })

    expect(wrapper.get('[aria-busy="true"]').attributes('aria-label')).toBe('Memuat paket token')
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    expect(wrapper.find('[role="radiogroup"]').exists()).toBe(false)
    expect(wrapper.find('button').exists()).toBe(false)

    await wrapper.setProps({ loading: false })
    const alert = wrapper.get('[role="alert"]')
    expect(alert.text()).toContain('Gagal memuat daftar paket token')
    expect(alert.text()).toContain('Katalog tidak dapat diakses')
    await controlByText(alert, 'button', 'Muat Ulang Paket').trigger('click')
    expect(wrapper.emitted('retry')).toEqual([[]])

    await wrapper.setProps({ error: '' })
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('Belum ada paket token yang tersedia saat ini.')
    expect(wrapper.find('button').exists()).toBe(false)
  })

  it('shows per-token value and popularity, and updates the chosen package through the radio group', async () => {
    const wrapper = mount(TokenPackageSelector, { props: { packages: [starter, studio, pro] } })
    const group = wrapper.get('[role="radiogroup"]')
    const [starterLabel, studioLabel, proLabel] = group.findAll('label')
    const radio = (label) => label.get('input[type="radio"]')

    expect(group.attributes('aria-labelledby')).toBe(wrapper.get('h2').attributes('id'))
    expect(starterLabel.text()).toContain('Rp 25.000')
    expect(starterLabel.text()).toContain('Rp 2.500 / token')
    expect(starterLabel.get('p').text()).toBe('10 Token')
    expect(starterLabel.text()).not.toContain('Paling Hemat')
    expect(studioLabel.text()).toContain('Populer')
    expect(studioLabel.text()).toContain('25 Token · Untuk studio kecil')
    expect(proLabel.text()).toContain('Paling Hemat')
    expect(proLabel.text()).toContain('Rp 1.500 / token')
    expect(radio(studioLabel).element.checked).toBe(true)
    expect(radio(proLabel).element.checked).toBe(false)

    await radio(proLabel).setValue(true)
    expect(wrapper.emitted('update:modelValue')).toEqual([['PKG-60']])
    await wrapper.setProps({ modelValue: 'PKG-60', loading: true, error: 'Gangguan sementara' })
    expect(wrapper.find('[aria-busy="true"]').exists()).toBe(false)
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    expect(radio(studioLabel).element.checked).toBe(false)
    expect(radio(proLabel).element.checked).toBe(true)
  })

  it('uses a guest checkout prompt and prevents duplicate checkout while connecting to Midtrans', async () => {
    const wrapper = mount(TokenPackageSelector, { props: { packages: [studio], isGuest: true } })

    expect(wrapper.text()).toContain('Populer')
    expect(wrapper.text()).not.toContain('Paling Hemat')
    await controlByText(wrapper, 'button', 'Daftar atau Masuk untuk Beli Token').trigger('click')
    expect(wrapper.emitted('checkout')).toEqual([[]])

    await wrapper.setProps({ isGuest: false, checkoutLoading: true })
    const pendingCheckout = controlByText(wrapper, 'button', 'Menghubungkan Midtrans Sandbox...')
    expect(pendingCheckout.element.disabled).toBe(true)
    await pendingCheckout.trigger('click')
    expect(wrapper.emitted('checkout')).toEqual([[]])

    await wrapper.setProps({ checkoutLoading: false })
    await controlByText(wrapper, 'button', 'Lanjutkan ke Pembayaran Midtrans').trigger('click')
    expect(wrapper.emitted('checkout')).toEqual([[], []])
  })

  it('keeps an order actionable during status checks even when its payment details are incomplete', async () => {
    const wrapper = mount(TokenPackageSelector, {
      props: { activeOrder: { orderId: 'POLARIS-PENDING' }, checkingStatus: true },
    })

    expect(wrapper.text()).toContain('Menunggu Pembayaran Midtrans')
    expect(wrapper.text()).toContain('POLARIS-PENDING')
    expect(wrapper.text()).toMatch(/Total Pembayaran\s*Rp 0/)
    expect(wrapper.find('a').exists()).toBe(false)
    const pendingStatus = controlByText(wrapper, 'button', 'Memeriksa Status...')
    expect(pendingStatus.element.disabled).toBe(true)
    await pendingStatus.trigger('click')
    expect(wrapper.emitted('check-status')).toBeUndefined()

    await wrapper.get('button[aria-label="Tutup pratinjau pesanan"]').trigger('click')
    expect(wrapper.emitted('cancel-order')).toEqual([[]])

    await wrapper.setProps({ checkingStatus: false })
    await controlByText(wrapper, 'button', 'Periksa Status Pembayaran').trigger('click')
    expect(wrapper.emitted('check-status')).toEqual([[]])

    await wrapper.setProps({ activeOrder: null })
    expect(wrapper.text()).not.toContain('POLARIS-PENDING')
    expect(wrapper.find('button[aria-label="Tutup pratinjau pesanan"]').exists()).toBe(false)
  })
})
