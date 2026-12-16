import { flushPromises, mount } from '@vue/test-utils'
import axios from 'axios'
import { createPinia } from 'pinia'
import { nextTick } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAuthStore } from '../src/stores/auth.js'
import { useWorkbenchStore } from '../src/stores/workbench.js'
import LandingView from '../src/views/LandingView.vue'

vi.mock('axios', () => ({
  default: { get: vi.fn(), post: vi.fn(), defaults: { headers: { common: {} } } },
}))

const guest = { id: 'guest-1', isGuest: true }
const guestSession = { user: guest, token: 'test-guest', wallet: { balance: 3 } }
const engineer = { id: 'engineer-1', role: 'AUDIO_ENGINEER' }

function button(wrapper, label) {
  const match = wrapper.findAll('button').find((candidate) => candidate.text() === label)
  expect(match, `Missing button: ${label}`).toBeDefined()
  return match
}

describe('LandingView', () => {
  let wrapper
  let pinia
  let router
  let auth
  let workbench

  beforeEach(async () => {
    vi.resetAllMocks()
    localStorage.clear()
    pinia = createPinia()
    auth = useAuthStore(pinia)
    workbench = useWorkbenchStore(pinia)
    const routeComponent = { template: '<div />' }
    router = createRouter({
      history: createMemoryHistory(),
      routes: ['/dashboard', '/workbench', '/register', '/billing', '/login', '/privacy', '/terms', '/']
        .map((path) => ({ path, component: routeComponent })),
    })
    await router.push('/')
  })

  afterEach(() => {
    wrapper?.unmount()
    wrapper = undefined
    auth.logout()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  async function openLanding({ authenticated = false } = {}) {
    if (authenticated) {
      auth.setAuth(engineer, 'test-engineer', 5)
      axios.get.mockResolvedValue({ data: { user: engineer, wallet: { balance: 12 } } })
    }
    wrapper = mount(LandingView, {
      attachTo: document.body,
      global: { plugins: [pinia, router], stubs: { AppNavbar: true } },
    })
    await flushPromises()
    return wrapper
  }

  function hero() {
    return wrapper.get('section')
  }

  function moduleTab(id) {
    return wrapper.get(`#folder-tab-${id}`)
  }

  function modulePanel() {
    return wrapper.get('[role="tabpanel"]')
  }

  function poster(number) {
    return wrapper.get(`[role="button"][aria-label^="Kartu ${number}:"]`)
  }

  function expectActivePoster(number) {
    expect(poster(number).element.style.zIndex).toBe('50')
    const controls = wrapper.get('button[aria-label="Kartu berikutnya"]').element.parentElement
    expect(controls.textContent).toContain(`${String(number).padStart(2, '0')} / 06`)
  }

  it('creates a guest for Studio, shows the pending state, and persists the returned session', async () => {
    await openLanding()
    let resolveGuest
    axios.post.mockReturnValueOnce(new Promise((resolve) => { resolveGuest = resolve }))
    expect(axios.get).not.toHaveBeenCalled()

    await button(hero(), 'Buka Studio Instan').trigger('click')

    expect(axios.post).toHaveBeenCalledExactlyOnceWith('/api/v1/auth/guest-session')
    expect(router.currentRoute.value.path).toBe('/')
    expect(button(hero(), 'Menyiapkan Studio...').element.disabled).toBe(true)
    expect(button(hero(), 'Audio Workbench').element.disabled).toBe(true)
    expect(button(wrapper.get('footer'), 'Menyiapkan...').element.disabled).toBe(true)

    resolveGuest({ data: guestSession })
    await flushPromises()
    expect(router.currentRoute.value.path).toBe('/dashboard')
    expect(auth.user).toEqual(guest)
    expect(auth.walletBalance).toBe(3)
    expect(localStorage.getItem('polaris_token')).toBe('test-guest')
    expect(axios.defaults.headers.common.Authorization).toBe('Bearer test-guest')
    expect(button(hero(), 'Buka Studio Instan').element.disabled).toBe(false)
    expect(button(hero(), 'Audio Workbench').element.disabled).toBe(false)
  })

  it('creates a guest for the Asset Splitter and preserves the chosen Workbench tab', async () => {
    await openLanding()
    axios.post.mockResolvedValueOnce({ data: guestSession })
    await moduleTab('asset-splitter').trigger('click')
    await button(modulePanel(), 'Buka Asset Splitter').trigger('click')
    await flushPromises()

    expect(axios.post).toHaveBeenCalledExactlyOnceWith('/api/v1/auth/guest-session')
    expect(auth.isAuthenticated).toBe(true)
    expect(workbench.activeTab).toBe('splitter')
    expect(router.currentRoute.value).toMatchObject({ path: '/workbench', query: { tab: 'splitter' } })
  })

  it.each([
    ['Buka Studio Instan', '/dashboard', {}, 'Failed to launch guest session'],
    ['Audio Workbench', '/workbench', { tab: 'separator' }, 'Failed to launch audio workbench'],
  ])('clears the pending state and opens %s when guest creation fails', async (label, path, query, logMessage) => {
    await openLanding()
    const failure = new Error('Guest endpoint unavailable')
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    axios.post.mockRejectedValueOnce(failure)

    await button(hero(), label).trigger('click')
    await flushPromises()

    expect(axios.post).toHaveBeenCalledExactlyOnceWith('/api/v1/auth/guest-session')
    expect(log).toHaveBeenCalledWith(logMessage, failure)
    expect(auth.isAuthenticated).toBe(false)
    expect(router.currentRoute.value).toMatchObject({ path, query })
    expect(button(hero(), label).element.disabled).toBe(false)
  })

  it.each([
    ['phase', 'Uji Modul di Studio', '/dashboard', {}],
    ['fake-stereo', 'Uji Modul di Studio', '/dashboard', {}],
    ['stem-separator', 'Buka Stem Separator', '/workbench', { tab: 'separator' }],
  ])('launches the %s module with the existing session', async (moduleId, label, path, query) => {
    await openLanding({ authenticated: true })
    expect(axios.get).toHaveBeenCalledExactlyOnceWith('/api/v1/auth/me')
    expect(auth.walletBalance).toBe(12)
    workbench.setActiveTab('splitter')
    await moduleTab(moduleId).trigger('click')
    await button(modulePanel(), label).trigger('click')
    await flushPromises()

    expect(axios.post).not.toHaveBeenCalled()
    expect(auth.token).toBe('test-engineer')
    expect(router.currentRoute.value).toMatchObject({ path, query })
    expect(workbench.activeTab).toBe(query.tab ?? 'splitter')
  })

  it('opens the Stem Separator from the FAQ shortcut when the Splitter was last active', async () => {
    await openLanding({ authenticated: true })
    workbench.setActiveTab('splitter')

    await button(wrapper.get('#faq-studio'), 'Workbench').trigger('click')
    await flushPromises()

    expect(workbench.activeTab).toBe('separator')
    expect(router.currentRoute.value).toMatchObject({
      path: '/workbench',
      query: { tab: 'separator' },
    })
    expect(axios.post).not.toHaveBeenCalled()
  })

  it('selects all five module previews and wraps navigation in both directions', async () => {
    await openLanding()
    const modules = [
      ['phase', 'Deteksi Fasa & Comb Filtering', 'Correlation +0.94'],
      ['fake-stereo', 'Pembersihan Fake Stereo', 'Haas Leak Detected'],
      ['true-peak', 'True-Peak & DC Offset Guard', '4x Oversampling'],
      ['stem-separator', 'AI Stem Separator (4-Stem)', '4-Stem AI'],
      ['asset-splitter', 'Asset Splitter Multi-Region', 'Auto-Slice + Fade'],
    ]
    expect(moduleTab('phase').attributes('aria-selected')).toBe('true')
    for (const [id, title, preview] of modules) {
      await moduleTab(id).trigger('click')
      const tab = moduleTab(id)
      expect(tab.attributes('aria-selected')).toBe('true')
      expect(tab.attributes('aria-controls')).toBe(modulePanel().attributes('id'))
      expect(modulePanel().get('h3').text()).toBe(title)
      expect(modulePanel().text()).toContain(preview)
    }

    await moduleTab('asset-splitter').trigger('keydown', { key: 'ArrowRight' })
    expect(moduleTab('phase').attributes('aria-selected')).toBe('true')
    await moduleTab('phase').trigger('keydown', { key: 'ArrowLeft' })
    expect(moduleTab('asset-splitter').attributes('aria-selected')).toBe('true')
    await moduleTab('asset-splitter').trigger('keydown', { key: 'ArrowUp' })
    expect(moduleTab('asset-splitter').attributes('aria-selected')).toBe('true')
  })

  it('navigates the FAQ with wrapping controls and direct question selection', async () => {
    await openLanding()
    const faq = wrapper.get('#faq-studio')
    const answer = faq.get('[aria-live="polite"]')
    expect(answer.get('h3').text()).toContain('fasa terbalik dan comb filtering')

    await button(faq, 'Mundur').trigger('click')
    expect(faq.get('[aria-label="Pertanyaan 5"]').attributes('aria-selected')).toBe('true')
    expect(answer.get('h3').text()).toContain('top-up kuota')
    await button(faq, 'Lanjut').trigger('click')
    expect(faq.get('[aria-label="Pertanyaan 1"]').attributes('aria-selected')).toBe('true')

    await faq.get('[aria-label="Pertanyaan 4"]').trigger('click')
    expect(faq.get('[aria-label="Pertanyaan 4"]').attributes('aria-selected')).toBe('true')
    expect(faq.get('[aria-label="Pertanyaan 1"]').attributes('aria-selected')).toBe('false')
    expect(answer.get('h3').text()).toContain('AI Stem Separator dan Asset Splitter')
    expect(answer.get('p').text()).toContain('ekspor ZIP')
  })

  it('moves the poster carousel with wraparound, click, and Enter', async () => {
    await openLanding()
    expectActivePoster(1)
    await wrapper.get('button[aria-label="Kartu sebelumnya"]').trigger('click')
    expectActivePoster(6)
    await wrapper.get('button[aria-label="Kartu berikutnya"]').trigger('click')
    expectActivePoster(1)
    await poster(4).trigger('click')
    expectActivePoster(4)
    await poster(2).trigger('keydown', { key: 'Enter' })
    expectActivePoster(2)
  })

  it('responds to horizontal drag, clamps the preview, and ignores movements below the swipe threshold', async () => {
    await openLanding()
    const stage = poster(1).element.parentElement.parentElement
    const pointer = async (type, x) => {
      stage.dispatchEvent(new MouseEvent(`pointer${type}`, { clientX: x, bubbles: true }))
      await nextTick()
    }

    await pointer('move', 200)
    await pointer('leave', 200)
    expectActivePoster(1)

    await pointer('down', 150)
    await pointer('move', 105)
    await pointer('up', 105)
    expectActivePoster(1)

    await pointer('down', 400)
    await pointer('move', 160)
    const clampedTransform = poster(1).element.style.transform
    await pointer('move', 0)
    expect(poster(1).element.style.transform).toBe(clampedTransform)
    expect(poster(1).element.style.transition).toBe('none')
    await poster(4).trigger('click')
    await pointer('up', 0)
    expectActivePoster(2)
    expect(poster(2).element.style.transition).toContain('transform 460ms')

    await pointer('down', 100)
    await pointer('move', 160)
    await pointer('cancel', 160)
    expectActivePoster(1)
  })

  it('adapts the carousel to viewport breakpoints and removes its resize listener on unmount', async () => {
    vi.stubGlobal('innerWidth', 480)
    const addListener = vi.spyOn(window, 'addEventListener')
    const removeListener = vi.spyOn(window, 'removeEventListener')
    const view = await openLanding()
    const offset = () => Number(poster(2).element.style.transform.match(/translate3d\(([^p]+)px/)[1])
    const mobileOffset = offset()
    expect(mobileOffset).toBeGreaterThan(0)

    vi.stubGlobal('innerWidth', 768)
    window.dispatchEvent(new Event('resize'))
    await nextTick()
    const tabletOffset = offset()
    expect(tabletOffset).toBeGreaterThan(mobileOffset)
    vi.stubGlobal('innerWidth', 1240)
    window.dispatchEvent(new Event('resize'))
    await nextTick()
    expect(offset()).toBeGreaterThan(tabletOffset)

    const registration = addListener.mock.calls.find(([event]) => event === 'resize')
    expect(registration).toBeDefined()
    view.unmount()
    wrapper = undefined
    expect(removeListener).toHaveBeenCalledWith(...registration)
  })

  it('scrolls to feature and FAQ sections and back to the top from the footer', async () => {
    await openLanding()
    const featureScroll = vi.fn()
    const faqScroll = vi.fn()
    wrapper.get('#studio-features').element.scrollIntoView = featureScroll
    wrapper.get('#faq-studio').element.scrollIntoView = faqScroll
    const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => {})

    await wrapper.get('[aria-label="Gulir ke fitur studio"]').trigger('click')
    expect(featureScroll).toHaveBeenCalledExactlyOnceWith({ behavior: 'smooth' })
    const footer = wrapper.get('footer')
    await button(footer, 'Pertanyaan Umum').trigger('click')
    expect(faqScroll).toHaveBeenCalledExactlyOnceWith({ behavior: 'smooth' })
    await button(footer, 'Beranda').trigger('click')
    await button(footer, 'Kembali ke Atas').trigger('click')
    const top = { top: 0, behavior: 'smooth' }
    expect(scrollTo.mock.calls).toEqual([[top], [top]])
    expect(footer.get('a[href="/privacy"]').text()).toBe('Kebijakan Privasi')
    expect(footer.get('a[href="/terms"]').text()).toContain('Ketentuan')
  })
})
