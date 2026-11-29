// @vitest-environment jsdom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import TokenPackageSelector from '../src/components/billing/TokenPackageSelector.vue'

describe('TokenPackageSelector Midtrans Sandbox flow', () => {
  it('renders Midtrans redirectUrl anchor and check-status CTA without simulation bypass button', async () => {
    const wrapper = mount(TokenPackageSelector, {
      props: {
        packages: [
          { id: 'PKG-10', name: 'Starter', tokens: 10, priceIdr: 25000, description: 'Starter' }
        ],
        modelValue: 'PKG-10',
        activeOrder: {
          orderId: 'POLARIS-123',
          redirectUrl: 'https://app.sandbox.midtrans.com/snap/v2/vtweb/snap-tok',
          package: { id: 'PKG-10', name: 'Starter', tokens: 10, priceIdr: 25000 }
        }
      }
    })

    const redirectAnchor = wrapper.find('a[href="https://app.sandbox.midtrans.com/snap/v2/vtweb/snap-tok"]')
    expect(redirectAnchor.exists()).toBe(true)
    expect(redirectAnchor.attributes('target')).toBe('_blank')
    expect(redirectAnchor.attributes('rel')).toContain('noopener')

    expect(wrapper.text()).not.toContain('Simulasi Konfirmasi Pembayaran')

    const statusBtn = wrapper.findAll('button').find((b) => b.text().includes('Periksa Status Pembayaran'))
    expect(statusBtn).toBeTruthy()
    await statusBtn.trigger('click')
    expect(wrapper.emitted('check-status')).toBeTruthy()
  })
})
