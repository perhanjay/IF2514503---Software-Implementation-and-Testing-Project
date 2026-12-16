import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { expect, it } from 'vitest'
import RetroSelect from '../src/components/ui/RetroSelect.vue'

it('closes the open listbox on Escape and preserves the selected option', async () => {
  const wrapper = mount(RetroSelect, {
    props: {
      ariaLabel: 'Filter status',
      modelValue: 'active',
      options: [{ label: 'Aktif', value: 'active' }, { label: 'Ditangguhkan', value: 'suspended' }],
    },
  })
  try {
    const trigger = wrapper.get('button[aria-label="Filter status"]')
    await trigger.trigger('click')
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    await nextTick()
    expect(wrapper.get('[role="option"][aria-selected="true"]').text()).toBe('Aktif')

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await nextTick()
    expect(trigger.attributes('aria-expanded')).toBe('false')
    expect(trigger.text()).toBe('Aktif')
    expect(wrapper.find('[role="listbox"]').exists()).toBe(false)
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
  } finally {
    wrapper.unmount()
  }
})
