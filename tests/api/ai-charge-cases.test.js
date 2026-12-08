import test from 'node:test'
import assert from 'node:assert/strict'
import { chargeUsage } from '../../api/_lib/ai/estimate.js'
import { SETTLE_OUTCOMES } from '../../api/_lib/ai/ledgerToken.js'
import { CHARGE_CASES } from './charge-cases.js'

test('the shared charge table covers every settle outcome x usage variant x reply length, with unique names', () => {
  assert.equal(CHARGE_CASES.length, SETTLE_OUTCOMES.length * 5 * 5)
  assert.equal(new Set(CHARGE_CASES.map((c) => c.name)).size, CHARGE_CASES.length)
  for (const outcome of SETTLE_OUTCOMES) assert.ok(CHARGE_CASES.some((c) => c.outcome === outcome))
})

test('JS oracle: unknown usage is never charged as zero, and released_unsent with unknown usage is the only zero', () => {
  for (const c of CHARGE_CASES) {
    const { chargedIn, chargedOut, basis } = chargeUsage(c)
    const believable = c.usageKnown && (c.usageIn > 0 || c.usageOut > 0)
    if (!believable && c.outcome !== 'released_unsent') {
      assert.equal(basis, 'estimated', c.name)
      assert.ok(chargedIn > 0 && chargedOut > 0, c.name)
    }
    if (!believable && c.outcome === 'released_unsent') assert.deepEqual({ chargedIn, chargedOut, basis }, { chargedIn: 0, chargedOut: 0, basis: 'none' }, c.name)
    if (believable) assert.equal(basis, 'actual', c.name)
  }
})
