import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import TurnstileWidget from '../src/components/auth/TurnstileWidget.vue'

const scriptSelector = 'script[data-polaris-turnstile="true"]'

function addTurnstileScript({ loaded = false } = {}) {
  const script = document.createElement('script')
  script.dataset.polarisTurnstile = 'true'
  if (loaded) script.dataset.polarisTurnstileLoaded = 'true'
  document.head.appendChild(script)
  return script
}

enableAutoUnmount(afterEach)

afterEach(() => {
  delete window.turnstile
  document.querySelectorAll(scriptSelector).forEach((script) => script.remove())
})

describe('TurnstileWidget', () => {
  it('waits for an existing script without injecting a second copy', async () => {
    const script = addTurnstileScript()
    const wrapper = mount(TurnstileWidget, { props: { siteKey: 'login-site-key', action: 'login' } })
    await flushPromises()

    expect([...document.querySelectorAll(scriptSelector)]).toEqual([script])
    expect(wrapper.find('[role="status"]').exists()).toBe(false)

    window.turnstile = { render: vi.fn(() => 'login-widget'), remove: vi.fn() }
    script.dispatchEvent(new Event('load'))
    await flushPromises()

    expect(script.dataset.polarisTurnstileLoaded).toBe('true')
    expect(window.turnstile.render).toHaveBeenCalledOnce()
    expect(window.turnstile.render).toHaveBeenCalledWith(
      expect.any(HTMLElement),
      expect.objectContaining({ sitekey: 'login-site-key', action: 'login' }),
    )
  })

  it('replaces a stale script and reports a network failure to the form', async () => {
    const staleScript = addTurnstileScript({ loaded: true })
    const wrapper = mount(TurnstileWidget, { props: { siteKey: 'verify-site-key' } })

    const scripts = [...document.querySelectorAll(scriptSelector)]
    expect(scripts).toHaveLength(1)
    const [replacement] = scripts
    expect(staleScript.isConnected).toBe(false)
    expect(replacement.src).toBe('https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit')

    replacement.dispatchEvent(new Event('error'))
    await flushPromises()

    expect(wrapper.get('[role="status"]').text()).toMatch(/widget verifikasi keamanan gagal dimuat/i)
    expect(wrapper.emitted('error')).toEqual([['script-load-failed']])
    expect(replacement.isConnected).toBe(false)
  })

  it('ignores a script rejection after the widget unmounts', async () => {
    const onError = vi.fn()
    const onTokenUpdate = vi.fn()
    const wrapper = mount(TurnstileWidget, {
      props: { siteKey: 'verify-site-key', onError, 'onUpdate:modelValue': onTokenUpdate },
    })
    const script = document.querySelector(scriptSelector)
    expect(script).not.toBeNull()

    wrapper.unmount()
    script.dispatchEvent(new Event('error'))
    await flushPromises()

    expect(onError).not.toHaveBeenCalled()
    expect(onTokenUpdate.mock.calls).toEqual([[''], ['']])
    expect(script.isConnected).toBe(false)
  })

  it('starts when a site key becomes available and recreates a widget if reset fails', async () => {
    window.turnstile = {
      render: vi.fn().mockReturnValueOnce('old-widget').mockReturnValueOnce('new-widget'),
      reset: vi.fn().mockImplementationOnce(() => { throw new Error('Widget already disposed') }),
      remove: vi.fn().mockImplementationOnce(() => { throw new Error('Widget already disposed') }),
    }
    const wrapper = mount(TurnstileWidget, { props: { siteKey: '' } })
    await wrapper.setProps({ action: 'verify' })
    expect(window.turnstile.render).not.toHaveBeenCalled()

    await wrapper.setProps({ siteKey: 'verify-site-key', action: '' })
    await flushPromises()

    const options = window.turnstile.render.mock.calls[0][1]
    expect(options.action).toBeUndefined()
    options.callback(42)
    expect(wrapper.emitted('update:modelValue').at(-1)).toEqual([''])
    options.callback('verified-token')
    expect(wrapper.emitted('ready').at(-1)).toEqual(['verified-token'])
    expect(wrapper.emitted('update:modelValue').at(-1)).toEqual(['verified-token'])
    options['error-callback']('widget-error')
    expect(wrapper.emitted('error')).toEqual([['widget-error']])
    expect(wrapper.emitted('update:modelValue').at(-1)).toEqual([''])

    wrapper.vm.reset()
    await flushPromises()
    expect(window.turnstile.reset).toHaveBeenCalledWith('old-widget')
    expect(window.turnstile.remove).toHaveBeenCalledWith('old-widget')
    expect(window.turnstile.render).toHaveBeenCalledTimes(2)

    wrapper.unmount()
    expect(window.turnstile.remove).toHaveBeenLastCalledWith('new-widget')
  })
})
