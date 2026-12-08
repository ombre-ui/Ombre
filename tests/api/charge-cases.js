// Shared table of settlement cases. Used by the JS unit test and by the real-Postgres parity test, which feeds the SAME
// inputs to private.ai_charge() and compares with chargeUsage() in api/_lib/ai/estimate.js. Values stay within int4 because
// the SQL parameters are integers.
import { SETTLE_OUTCOMES } from '../../api/_lib/ai/ledgerToken.js'

export const EST = { estIn: 5000, estOut: 1400 }
const USAGE = [
  { label: 'known', usageKnown: true, usageIn: 4100, usageOut: 812 },
  { label: 'known-input-only', usageKnown: true, usageIn: 700, usageOut: 0 },
  { label: 'known-zeros', usageKnown: true, usageIn: 0, usageOut: 0 },
  { label: 'unknown', usageKnown: false, usageIn: 0, usageOut: 0 },
  { label: 'known-over-estimate', usageKnown: true, usageIn: 9000, usageOut: 1500 },
]
const REPLY_CHARS = [0, 1, 600, 1400, 5000]

export const CHARGE_CASES = SETTLE_OUTCOMES.flatMap((outcome) =>
  USAGE.flatMap((u) =>
    REPLY_CHARS.map((replyChars) => ({
      name: `${outcome}/${u.label}/reply${replyChars}`,
      outcome,
      usageKnown: u.usageKnown,
      usageIn: u.usageIn,
      usageOut: u.usageOut,
      estIn: EST.estIn,
      estOut: EST.estOut,
      replyChars,
    })),
  ),
)
