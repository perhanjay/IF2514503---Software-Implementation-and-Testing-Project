import { mount } from '@vue/test-utils'
import { defineStore } from 'pinia'
import { defineComponent, h, nextTick } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import SectionBadge from '../src/components/SectionBadge.vue'

describe('application bootstrap', () => {
  let root
  let app
  let router
  let http

  beforeEach(() => {
    vi.resetModules()
    localStorage.clear()
    root = document.createElement('div')
    root.id = 'app'
    document.body.appendChild(root)
    http = { defaults: { headers: { common: {} } } }

    const useWorkspace = defineStore('bootstrap-workspace', {
      state: () => ({ title: 'Polaris Audio' }),
    })
    const makePage = (section) => defineComponent({
      setup() {
        const workspace = useWorkspace()
        return () => h('h1', `${workspace.title} · ${section}`)
      },
    })
    router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: makePage('Beranda') },
        { path: '/workbench', component: makePage('Workbench') },
      ],
    })
    const installRouter = router.install.bind(router)
    router.install = (application) => {
      app = application
      installRouter(application)
    }
    vi.doMock('../src/router/index.js', () => ({ default: router }))
    vi.doMock('axios', () => ({ default: http }))
  })

  afterEach(() => {
    app?.unmount()
    app = undefined
    root.remove()
    localStorage.clear()
    vi.doUnmock('../src/router/index.js')
    vi.doUnmock('axios')
  })

  it('mounts the routed app and installs Pinia for an anonymous visitor', async () => {
    await import('../src/main.js')
    await router.isReady()
    await nextTick()

    expect(root.querySelector('h1')?.textContent).toBe('Polaris Audio · Beranda')
    expect(http.defaults.headers.common).not.toHaveProperty('Authorization')

    await router.push('/workbench')
    await nextTick()
    expect(root.querySelector('h1')?.textContent).toBe('Polaris Audio · Workbench')
  })

  it('sets the HTTP authorization header from the persisted token at startup', async () => {
    localStorage.setItem('polaris_token', 'bootstrap-test-token')
    await import('../src/main.js')
    await router.isReady()
    await nextTick()

    expect(root.querySelector('h1')?.textContent).toBe('Polaris Audio · Beranda')
    expect(http.defaults.headers.common.Authorization).toBe('Bearer bootstrap-test-token')
  })
})

describe('SectionBadge', () => {
  it('renders its label as text and updates when the label changes', async () => {
    const badge = mount(SectionBadge, { props: { label: 'Audit DSP' } })
    try {
      expect(badge.text()).toBe('Audit DSP')
      await badge.setProps({ label: '<Studio Workspace>' })
      expect(badge.text()).toBe('<Studio Workspace>')
      expect(badge.find('studio').exists()).toBe(false)
    } finally {
      badge.unmount()
    }
  })
})
