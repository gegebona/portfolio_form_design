import { useState } from 'react'
import { Button } from '../components/ui/button'
import { Modal } from '../components/ui/dialog'
import { Radio, RadioGroup } from '../components/ui/selection'
import { WeightField } from '../components/ui/weight'
import { cn } from '../lib/cn'
import { f2, round2, usePortfolio, type SimRow } from '../state/portfolio'

/**
 * Automatic redistribution (requirements REQ-13 to REQ-20). The positions the user set by hand (touched) never move;
 * the gap to 100% is spread over the untouched positions, cash included unless it was set by hand.
 * Underweight: increase proportionally, equally, or put it all in cash.
 * Overweight: reduce proportionally, equally, or reduce cash to a weight the user enters; when that does not cover the
 * overweight, the rest is reduced proportionally or equally over the other untouched positions.
 */
type Method = 'proportional' | 'equal' | 'cash'
type Spread = 'proportional' | 'equal'

const active = (rows: SimRow[]) => rows.filter((r) => !r.removed)
/** Untouched positions that can take part: weight only goes to (or comes from) positions already held. */
const pool = (rows: SimRow[]) => active(rows).filter((r) => !r.touched && r.nw > 0)
const cashRow = (rows: SimRow[]) => active(rows).find((r) => r.cls === 'Liquidity')

/**
 * Change per position for spreading `amount` (positive: added, negative: taken) over `targets`, 2 decimals summing
 * exactly to `amount` (the rounding residual goes to the largest position). Null when it is not possible.
 */
function spread(targets: SimRow[], amount: number, method: Spread): Map<string, number> | null {
  if (!targets.length) return null
  const base = targets.reduce((t, r) => t + r.nw, 0)
  if (method === 'proportional' && base <= 0) return null
  const add = new Map<string, number>()
  targets.forEach((r) => add.set(r.id, round2(method === 'proportional' ? (amount * r.nw) / base : amount / targets.length)))
  const big = [...targets].sort((a, b) => b.nw - a.nw)[0]
  add.set(big.id, round2((add.get(big.id) ?? 0) + amount - [...add.values()].reduce((t, v) => t + v, 0)))
  // No weight can go below 0%.
  if (targets.some((r) => r.nw + (add.get(r.id) ?? 0) < -0.004)) return null
  return add
}

export function AutoRedistribute({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const { state, update } = usePortfolio()
  const rows = state.sim.rows
  const total = round2(active(rows).reduce((t, r) => t + r.nw, 0))
  const gap = round2(100 - total) // > 0 underweight, < 0 overweight
  const over = gap < 0
  const untouched = pool(rows)
  const cash = cashRow(rows)
  const cashFree = !!cash && !cash.touched
  const lockedN = active(rows).filter((r) => r.touched).length

  const [method, setMethod] = useState<Method>('proportional')
  const [newCash, setNewCash] = useState<number | null>(null)
  const [rest, setRest] = useState<Spread>('proportional')

  // The plan for the chosen option: the change per position, or a reason it cannot be done.
  const plan = (m: Method): { add: Map<string, number> | null; why: string; left?: number } => {
    if (m !== 'cash') {
      const add = spread(untouched, gap, m)
      return { add, why: !untouched.length ? 'No untouched positions to adjust.' : add ? '' : 'A position would go below 0%.' }
    }
    if (!cash) return { add: null, why: 'There is no cash position.' }
    if (!cashFree) return { add: null, why: 'The cash weight was set by hand.' }
    if (!over) return { add: new Map([[cash.id, gap]]), why: '' }
    // Overweight through cash: the user enters the new cash weight (above 0%, below the current weight).
    if (cash.nw <= 0) return { add: null, why: 'The cash position is at 0%.' }
    if (newCash === null) return { add: null, why: 'Enter the new cash weight.' }
    if (newCash <= 0 || newCash >= cash.nw) return { add: null, why: `The new cash weight must be above 0% and below ${f2(cash.nw)}%.` }
    const cut = round2(cash.nw - newCash)
    const left = round2(-gap - cut) // overweight still to remove; negative = cash cut beyond the overweight
    const add = new Map([[cash.id, -cut]])
    if (left <= 0.004) return { add, why: '', left }
    const others = untouched.filter((r) => r.id !== cash.id)
    const more = spread(others, -left, rest)
    if (!more) return { add: null, why: !others.length ? 'No other untouched positions to reduce.' : 'A position would go below 0%.', left }
    more.forEach((v, k) => add.set(k, v))
    return { add, why: '', left }
  }

  const current = plan(method)
  const after = current.add ? round2(total + [...current.add.values()].reduce((t, v) => t + v, 0)) : null

  const effect = (m: Method) => {
    const p = plan(m)
    if (m === 'cash' && cash && cashFree && over) return `${cash.name} ${f2(cash.nw)}% → you choose`
    if (!p.add) return 'Not possible'
    if (m === 'cash' && cash) return `${cash.name} ${f2(cash.nw)} → ${f2(cash.nw + (p.add.get(cash.id) ?? 0))}`
    const sg = (v: number) => (v >= 0 ? '+' : '−') + f2(Math.abs(v))
    if (m === 'equal') return `${sg(gap / untouched.length)} each · ${untouched.length} positions`
    const extreme = [...p.add.values()].sort((a, b) => Math.abs(b) - Math.abs(a))[0]
    return `largest ${sg(extreme)} · ${untouched.length} positions`
  }

  const options: { id: Method; label: string; help: string }[] = over
    ? [
        { id: 'proportional', label: 'Reduce proportionally', help: 'Each untouched position gives up weight in proportion to its weight.' },
        { id: 'equal', label: 'Reduce equally', help: 'Each untouched position gives up the same amount.' },
        { id: 'cash', label: 'Reduce cash', help: 'Set a lower cash weight. Any overweight left is then reduced over the other untouched positions.' },
      ]
    : [
        { id: 'proportional', label: 'Increase proportionally', help: 'Each untouched position gets weight in proportion to its weight.' },
        { id: 'equal', label: 'Increase equally', help: 'Each untouched position gets the same amount.' },
        { id: 'cash', label: 'Increase cash', help: 'The cash position absorbs the full underweight.' },
      ]

  const close = () => { onOpenChange(false); setMethod('proportional'); setNewCash(null); setRest('proportional') }
  const apply = () => {
    const add = current.add
    if (!add) return
    // Redistribution never marks positions as touched: cash changed here stays available to later redistributions.
    update((s) => { s.sim.rows.forEach((r) => { if (add.has(r.id)) r.nw = round2(r.nw + (add.get(r.id) ?? 0)) }) })
    close()
  }

  const left = current.left ?? 0
  return (
    <Modal
      open={open}
      onOpenChange={(o) => (o ? onOpenChange(true) : close())}
      title="Automatic redistribution"
      meta={`Total ${f2(total)}% · ${over ? `${f2(-gap)}% over the 100% maximum` : `${f2(gap)}% below full allocation`}`}
      footer={
        <>
          <span className="mr-auto text-xs text-fg-muted">{after !== null && `Total after: ${f2(after)}%`}</span>
          <Button size="sm" onClick={close}>Cancel</Button>
          <Button size="sm" variant="primary" disabled={!current.add} onClick={apply}>Apply</Button>
        </>
      }
    >
      <p className="mt-3 text-xs text-fg-muted">
        {lockedN > 0
          ? `${lockedN} ${lockedN === 1 ? 'position you set by hand stays' : 'positions you set by hand stay'} as ${lockedN === 1 ? 'it is' : 'they are'} (locked). `
          : ''}
        Choose how to {over ? 'remove the overweight from' : 'spread the underweight over'} the untouched positions{cashFree ? ', cash included' : ''}.
      </p>
      <RadioGroup aria-label="Redistribution method" value={method} onValueChange={(v) => setMethod(v as Method)} className="mt-2 border-t border-line">
        {options.map((o) => (
          <label key={o.id} className="flex cursor-pointer items-start gap-2.5 border-b border-line py-2.5 hover:bg-surface-subtle">
            <Radio value={o.id} className="mt-0.5" />
            <span className="min-w-0 flex-1"><span className="block text-sm">{o.label}</span><span className="text-xs text-fg-muted">{o.help}</span></span>
            <span className={cn('text-xs whitespace-nowrap tabular-nums', effect(o.id) === 'Not possible' ? 'text-error' : 'text-fg-muted')}>{effect(o.id)}</span>
          </label>
        ))}
      </RadioGroup>

      {method === 'cash' && over && cash && cashFree && cash.nw > 0 && (
        <div className="mt-4 border-l-2 border-l-selected pl-4">
          <div className="text-sm font-semibold">Step 1 · New cash weight</div>
          <div className="mt-1.5 flex items-center gap-3 text-xs">
            <WeightField size="sm" value={newCash ?? cash.nw} onValueChange={setNewCash} aria-label="New cash weight in percent" />
            <span className="text-fg-muted">Now {f2(cash.nw)}% · must stay above 0%</span>
          </div>
          {newCash !== null && newCash > 0 && newCash < cash.nw && left > 0.004 && (
            <div className="mt-4">
              <div className="text-sm font-semibold">Step 2 · Remaining overweight {f2(left)}%</div>
              <p className="text-xs text-fg-muted">Cash covers {f2(round2(cash.nw - newCash))}%. Choose how to reduce the rest over the other untouched positions.</p>
              <RadioGroup aria-label="Reduce the remaining overweight" value={rest} onValueChange={(v) => setRest(v as Spread)} className="mt-1.5 border-t border-line">
                {(['proportional', 'equal'] as const).map((m) => (
                  <label key={m} className="flex cursor-pointer items-center gap-2.5 border-b border-line py-2 hover:bg-surface-subtle">
                    <Radio value={m} />
                    <span className="text-sm">{m === 'proportional' ? 'Reduce proportionally' : 'Reduce equally'}</span>
                  </label>
                ))}
              </RadioGroup>
            </div>
          )}
          {newCash !== null && newCash > 0 && newCash < cash.nw && left < -0.004 && (
            <p className="mt-3 text-xs text-fg-muted">Cash is cut by {f2(-left)}% more than the overweight. The total will be {f2(100 + left)}%: adjust by hand or run Automatic redistribution again.</p>
          )}
        </div>
      )}

      {!current.add && current.why && (method !== 'cash' || !over || newCash !== null || !cashFree) && (
        <p role="alert" className="mt-3 text-xs text-error">{current.why}</p>
      )}
    </Modal>
  )
}
