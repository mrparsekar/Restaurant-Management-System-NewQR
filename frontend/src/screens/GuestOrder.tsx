import { useMemo, useState, type ReactNode } from 'react'
import { useParams } from 'react-router-dom'

import { Button, ErrorNote, Input, Money, Spinner, Stepper } from '../components/ui'
import { api } from '../lib/api'
import { useAction, useAsync, useStoredState } from '../lib/hooks'
import type { GuestOrderResult, MenuItem, MenuVariant } from '../lib/types'

type CartLine = {
  key: string
  menuItemId: number
  variantId: number | null
  name: string
  variant: string | null
  unitPricePaise: number
  qty: number
}

export default function GuestOrder(): ReactNode {
  const { token = '' } = useParams()
  const state = useAsync((signal) => api.guest.table(token, { signal }), [token])
  const [cart, setCart] = useStoredState<CartLine[]>(`lp.guest-cart.${token}`, [])
  const [categoryId, setCategoryId] = useState<number | null>(null)
  const [query, setQuery] = useState('')
  const [variantByItem, setVariantByItem] = useState<Record<number, number>>({})
  const [reviewing, setReviewing] = useState(false)
  const [guestName, setGuestName] = useState('')
  const [guests, setGuests] = useState('2')
  const [placed, setPlaced] = useState<GuestOrderResult | null>(null)
  const action = useAction()

  const categories = state.data?.menu ?? []
  const items = useMemo(() => {
    const needle = query.trim().toLowerCase()
    const source = categoryId === null ? categories : categories.filter((entry) => entry.id === categoryId)
    const unique = new Map<number, MenuItem>()
    for (const item of source.flatMap((entry) => entry.items)) {
      if (!needle || `${item.name} ${item.description ?? ''}`.toLowerCase().includes(needle)) unique.set(item.id, item)
    }
    return [...unique.values()]
  }, [categories, categoryId, query])

  const total = cart.reduce((sum, line) => sum + line.unitPricePaise * line.qty, 0)
  const count = cart.reduce((sum, line) => sum + line.qty, 0)

  const add = (item: MenuItem) => {
    const pricedVariants = item.variants.filter((variant) => variant.pricePaise != null)
    const selected = pricedVariants.find((variant) => variant.id === variantByItem[item.id]) ?? pricedVariants[0]
    const price = selected?.pricePaise ?? item.basePricePaise
    if (price == null || !item.available || !item.servingNow) return
    const key = `${item.id}:${selected?.id ?? ''}`
    const current = cart.find((line) => line.key === key)
    setCart(
      current
        ? cart.map((line) => line.key === key ? { ...line, qty: Math.min(20, line.qty + 1) } : line)
        : [...cart, {
            key,
            menuItemId: item.id,
            variantId: selected?.id ?? null,
            name: item.name,
            variant: selected?.label ?? null,
            unitPricePaise: price,
            qty: 1,
          }],
    )
  }

  const changeQty = (key: string, qty: number) => {
    setCart(qty === 0 ? cart.filter((line) => line.key !== key) : cart.map((line) => line.key === key ? { ...line, qty } : line))
  }

  const submit = async () => {
    const partySize = Number(guests)
    if (!Number.isInteger(partySize) || partySize < 1 || partySize > 60) return
    const result = await action.run(() => api.guest.order(token, {
      guestName: guestName.trim() || null,
      guests: partySize,
      items: cart.map(({ menuItemId, variantId, qty }) => ({ menuItemId, variantId, qty })),
    }))
    if (!result) return
    setCart([])
    setPlaced(result)
    setReviewing(false)
  }

  if (state.loading && !state.data) return <GuestFrame><Spinner label="Opening the menu" /></GuestFrame>
  if (state.error || !state.data) {
    return <GuestFrame><ErrorNote message={state.error?.message ?? 'This menu could not be opened.'} onRetry={state.reload} /></GuestFrame>
  }

  if (placed) {
    return (
      <GuestFrame>
        <div className="mx-auto max-w-md py-12 text-center">
          <div className="mx-auto mb-5 flex size-16 items-center justify-center rounded-full bg-green-100 text-sm font-black uppercase tracking-wide text-green-800" aria-hidden>Sent</div>
          <h1 className="text-3xl font-black tracking-[-0.03em]">Order sent to the kitchen</h1>
          <p className="mt-3 text-slate-600">Order #{placed.orderNo}, round {placed.roundNo}, for {placed.tableLabel}.</p>
          <p className="mt-2 text-sm text-slate-500">A staff member will bring it to your table.</p>
          <Button size="lg" block className="mt-8" onClick={() => setPlaced(null)}>Order another round</Button>
        </div>
      </GuestFrame>
    )
  }

  if (reviewing) {
    return (
      <GuestFrame>
        <button className="mb-5 min-h-11 font-semibold text-slate-600 underline underline-offset-4" onClick={() => setReviewing(false)}>Back to menu</button>
        <h1 className="text-3xl font-black tracking-[-0.03em]">Review your order</h1>
        <p className="mt-1 text-sm text-slate-500">{state.data.table.label}</p>

        <ul className="mt-6 divide-y divide-slate-200 border-y border-slate-200 bg-white">
          {cart.map((line) => (
            <li key={line.key} className="flex items-center gap-4 py-4">
              <div className="min-w-0 flex-1">
                <p className="font-bold">{line.name}</p>
                <p className="text-sm text-slate-500">{line.variant ?? 'Regular'} · <Money paise={line.unitPricePaise * line.qty} /></p>
              </div>
              <Stepper value={line.qty} min={0} max={20} label={line.name} onChange={(qty) => changeQty(line.key, qty)} />
            </li>
          ))}
        </ul>

        <div className="mt-6 grid gap-4 sm:grid-cols-2">
          <label className="block">
            <span className="mb-1 block text-sm font-semibold">Your name <span className="font-normal text-slate-500">(optional)</span></span>
            <Input value={guestName} maxLength={80} autoComplete="name" onChange={(event) => setGuestName(event.target.value)} placeholder="Name for the table" />
          </label>
          <label className="block">
            <span className="mb-1 block text-sm font-semibold">Number of guests</span>
            <Input value={guests} type="number" min={1} max={60} inputMode="numeric" onChange={(event) => setGuests(event.target.value)} />
          </label>
        </div>

        {action.error ? <div className="mt-4"><ErrorNote message={action.error} /></div> : null}
        <div className="mt-8 flex items-center justify-between border-t border-slate-300 pt-5">
          <span><span className="block text-sm text-slate-500">Estimated total</span><Money paise={total} strong className="text-2xl" /></span>
          <Button size="lg" disabled={action.busy || cart.length === 0} onClick={submit}>{action.busy ? 'Sending…' : 'Place order'}</Button>
        </div>
      </GuestFrame>
    )
  }

  return (
    <div className="min-h-dvh bg-cream pb-28 text-ink">
      <header className="safe-top bg-ink text-cream">
        <div className="mx-auto max-w-5xl px-4 py-5 sm:px-6">
          <p className="text-sm font-semibold text-sand">{state.data.table.label}</p>
          <h1 className="mt-1 text-2xl font-black tracking-[-0.03em]">{state.data.restaurantName}</h1>
          {state.data.tagline ? <p className="mt-1 max-w-xl text-sm text-slate-300">{state.data.tagline}</p> : null}
        </div>
      </header>

      <main className="mx-auto max-w-5xl px-4 py-5 sm:px-6">
        <label className="block">
          <span className="sr-only">Search the menu</span>
          <Input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search dishes and drinks" />
        </label>

        <div className="no-scrollbar -mx-4 mt-4 flex gap-2 overflow-x-auto px-4 pb-2 sm:mx-0 sm:px-0" aria-label="Menu sections">
          <CategoryButton active={categoryId === null} onClick={() => setCategoryId(null)}>All</CategoryButton>
          {categories.filter((category, index) => categories.findIndex((entry) => entry.id === category.id) === index).map((category) => (
            <CategoryButton key={category.id} active={categoryId === category.id} onClick={() => setCategoryId(category.id)}>{category.name}</CategoryButton>
          ))}
        </div>

        {items.length === 0 ? <p className="py-14 text-center text-slate-500">No menu items match that search.</p> : (
          <ul className="mt-4 grid gap-px overflow-hidden rounded-2xl bg-slate-200 sm:grid-cols-2">
            {items.map((item) => (
              <MenuRow key={item.id} item={item} selectedVariantId={variantByItem[item.id]} onVariant={(id) => setVariantByItem((current) => ({ ...current, [item.id]: id }))} onAdd={() => add(item)} />
            ))}
          </ul>
        )}
      </main>

      <div className="safe-bottom fixed inset-x-0 bottom-0 border-t border-slate-300 bg-white p-3 shadow-[0_-10px_30px_rgba(15,23,42,0.12)]">
        <div className="mx-auto flex max-w-5xl items-center gap-3">
          <div className="min-w-0 flex-1"><span className="block text-sm font-semibold">{count === 0 ? 'Your cart is empty' : `${count} item${count === 1 ? '' : 's'}`}</span><Money paise={total} className="text-sm text-slate-500" /></div>
          <Button size="lg" disabled={cart.length === 0} onClick={() => setReviewing(true)}>Review order</Button>
        </div>
      </div>
    </div>
  )
}

function GuestFrame({ children }: { children: ReactNode }): ReactNode {
  return <main className="min-h-dvh bg-cream px-4 py-8 text-ink"><div className="mx-auto max-w-3xl">{children}</div></main>
}

function CategoryButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: ReactNode }): ReactNode {
  return <button onClick={onClick} aria-pressed={active} className={`min-h-11 shrink-0 rounded-full px-4 text-sm font-semibold ${active ? 'bg-ink text-cream' : 'border border-slate-300 bg-white text-ink'}`}>{children}</button>
}

function MenuRow({ item, selectedVariantId, onVariant, onAdd }: { item: MenuItem; selectedVariantId?: number; onVariant: (id: number) => void; onAdd: () => void }): ReactNode {
  const variants = item.variants.filter((variant): variant is MenuVariant & { pricePaise: number } => variant.pricePaise != null)
  const selected = variants.find((variant) => variant.id === selectedVariantId) ?? variants[0]
  const price = selected?.pricePaise ?? item.basePricePaise
  const available = item.available && item.servingNow && price != null
  const reason = !item.available ? 'Sold out' : !item.servingNow ? item.windowLabel ?? 'Not served right now' : price == null ? 'Ask staff for today’s price' : null

  return (
    <li className="flex min-h-40 flex-col bg-white p-4">
      <div className="flex-1">
        <div className="flex items-start gap-3">
          <span aria-label={item.isVeg ? 'Vegetarian' : item.isVeg === false ? 'Non-vegetarian' : undefined} className={`mt-1 size-3 shrink-0 border-2 ${item.isVeg ? 'border-veg' : item.isVeg === false ? 'border-nonveg' : 'border-slate-300'}`} />
          <div className="min-w-0"><h2 className="font-bold leading-snug">{item.name}</h2>{item.description ? <p className="mt-1 text-sm leading-relaxed text-slate-500">{item.description}</p> : null}</div>
        </div>
      </div>
      {variants.length > 0 ? (
        <select aria-label={`Size for ${item.name}`} value={selected?.id ?? ''} onChange={(event) => onVariant(Number(event.target.value))} className="mt-3 min-h-11 rounded-xl border border-slate-300 bg-white px-3 text-sm">
          {variants.map((variant) => <option key={variant.id} value={variant.id}>{variant.label} · ₹{variant.pricePaise / 100}</option>)}
        </select>
      ) : null}
      <div className="mt-3 flex items-end justify-between gap-3">
        <span>{price != null ? <Money paise={price} strong /> : <span className="text-sm font-semibold text-amber-800">{reason}</span>}</span>
        <Button variant="secondary" disabled={!available} onClick={onAdd}>{available ? 'Add' : reason ?? 'Unavailable'}</Button>
      </div>
    </li>
  )
}
