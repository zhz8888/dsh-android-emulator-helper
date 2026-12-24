/**
 * Contract tests for the faithful SettingsFormModel double.
 *
 * The render harness asserts markup and the bundled page against this double.
 * If the double stops mirroring the shipped model's staging, plan and save
 * rules, those render assertions stop observing what a real page does. These
 * tests pin the exact no-op rules, the baseline revision sent to mutate, and
 * the stale-write conflict path that keeps the user's drafts on screen.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SettingsFormModel, settingsTextField } from './helpers/primitives-double.mjs'

/** A config-form scope whose mutate result and snapshot the test controls. */
function formScope(options = {}) {
  const calls = []
  const unsubscribe = { count: 0 }
  const scope = {
    getSnapshot: () => ({
      status: 'ready',
      value: { name: 'served', other: 'unchanged' },
      base: { name: 'base', other: 'unchanged' },
      user: { name: 'served' },
      writable: true,
      revision: 7,
    }),
    subscribe: (listener) => {
      void listener
      return () => {
        unsubscribe.count += 1
      }
    },
    mutate: async (ops, revision) => {
      calls.push({ ops, revision })
      return options.accept ? options.accept(calls.length) : true
    },
  }
  return { scope, calls, unsubscribe }
}

test('the form-model double skips clears of unstored fields and drafts equal to the served text', () => {
  const { scope, unsubscribe } = formScope()
  const model = new SettingsFormModel(scope, [settingsTextField('name'), settingsTextField('other')])
  const actions = model.actions()

  // The user layer does not carry `other`, so clearing it would write nothing.
  actions.resetField('other')
  assert.deepEqual(model.plan(), [], 'clearing an unstored field must not emit an unset')

  // Parsed equality is not enough: the shipped model compares the formatted
  // text, so the exact served text is a no-op but surrounding whitespace stays.
  actions.edit('name', 'served')
  assert.deepEqual(model.plan(), [], 'a draft equal to the formatted served value is a no-op')
  actions.edit('name', ' served ')
  assert.deepEqual(model.plan(), [{ field: 'name', op: { op: 'set', path: ['name'], value: 'served' } }])

  // A real reset of a stored field is an unset.
  actions.resetField('name')
  assert.deepEqual(model.plan(), [{ field: 'name', op: { op: 'unset', path: ['name'] } }])

  model.dispose()
  assert.equal(unsubscribe.count, 1, 'dispose releases the scope subscription')
})

test('the form-model double sends the staged baseline revision and keeps drafts on a stale-write conflict', async () => {
  const { scope, calls } = formScope({ accept: (attempt) => attempt > 1 })
  const model = new SettingsFormModel(scope, [settingsTextField('name')])
  const projection = model.bind(() => model.shell())
  const actions = model.actions()
  let notifications = 0
  projection.subscribe(() => {
    notifications += 1
  })

  actions.edit('name', 'first draft')
  await model.save()
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], {
    ops: [{ op: 'set', path: ['name'], value: 'first draft' }],
    revision: 7,
  })
  assert.equal(model.shell().failed, true, 'a rejected mutate marks the form failed')
  assert.equal(model.shell().saving, false)
  assert.equal(model.field('name').text, 'first draft', 'the draft must stay editable after a conflict')
  assert.equal(model.shell().dirty, true)

  // Staging another draft clears the previous failure, and the baseline
  // revision is still the snapshot the edits were made against.
  actions.edit('name', 'second draft')
  assert.equal(model.shell().failed, false, 'staging a new draft clears the failed banner')
  await model.save()
  assert.equal(calls.length, 2)
  assert.equal(calls[1].revision, 7)
  assert.deepEqual(calls[1].ops, [{ op: 'set', path: ['name'], value: 'second draft' }])
  assert.equal(model.shell().failed, false)
  assert.equal(model.shell().dirty, false, 'a landed save clears the staged drafts')
  assert.equal(model.field('name').text, 'served')

  // Discarding clears drafts and the baseline without issuing a write.
  actions.edit('name', 'abandoned')
  actions.discard()
  assert.equal(model.shell().dirty, false)
  assert.equal(model.field('name').text, 'served')
  assert.equal(calls.length, 2)
  assert.ok(notifications > 0, 'publication notifies bound store subscribers')
  model.dispose()
})
