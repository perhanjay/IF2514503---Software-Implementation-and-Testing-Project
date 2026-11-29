import { mount, flushPromises } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import router from '../src/router/index.js'
import PrivacyView from '../src/views/PrivacyView.vue'
import TermsView from '../src/views/TermsView.vue'

describe('Public Privacy Policy and Terms of Service pages', () => {
  it('resolves /privacy and /terms publicly without redirecting unauthenticated users', async () => {
    localStorage.clear()

    await router.push('/privacy')
    await router.isReady()
    expect(router.currentRoute.value.path).toBe('/privacy')

    const privacyWrapper = mount(PrivacyView, {
      global: { plugins: [router] }
    })
    await flushPromises()
    expect(privacyWrapper.text()).toContain('Kebijakan Privasi Polaris Audio')
    expect(privacyWrapper.text()).toContain('Google OAuth')
    expect(privacyWrapper.text()).toContain('Cloudflare R2')
    privacyWrapper.unmount()

    await router.push('/terms')
    await flushPromises()
    expect(router.currentRoute.value.path).toBe('/terms')

    const termsWrapper = mount(TermsView, {
      global: { plugins: [router] }
    })
    await flushPromises()
    expect(termsWrapper.text()).toContain('Syarat & Ketentuan Polaris Audio')
    expect(termsWrapper.text()).toContain('250 MB per berkas')
    termsWrapper.unmount()
  })
})
