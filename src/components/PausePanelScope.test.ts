import { expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import PausePanel from './PausePanel.vue'

it('tells the administrator that the submit scope stops the inputs of users, not only batches', async () => {
  const w = mount(PausePanel)
  expect(w.text().replace(/\s+/g, ' ')).toContain('A pending administrator change for what is paused waits too: its delay starts over when the pause ends.')
  expect(w.find('label[for="s-submit"]').text()).toBe('Inputs and batches')
  expect(w.find('[data-slot="submit-scope"]').text()).toContain('refuses every deposit, call, storage purchase and deploy, and every batch')
  await w.find('#s-relay').trigger('click')
  expect(w.find('[data-slot="submit-scope"]').exists()).toBe(false)
  w.unmount()
})

it('says that only a relay pause of every domain halts the settlement of fees', async () => {
  const w = mount(PausePanel)
  await w.find('#s-relay').trigger('click')
  const warning = () => w.find('[data-slot="relay-warning"]').text()
  expect(warning()).toMatch(/^Pausing relay halts withdrawal release(?!,)/)
  await w.find('#t-global').trigger('click')
  expect(warning()).toMatch(/^Pausing relay halts withdrawal release, fee settlement and the collection of rewards/)
  w.unmount()
})
