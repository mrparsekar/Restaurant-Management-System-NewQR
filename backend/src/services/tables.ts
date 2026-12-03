import { randomBytes } from 'node:crypto'

import { and, asc, eq, inArray } from 'drizzle-orm'

import { db } from '../db/index.js'
import { diningTables, orders, staff, type DiningTable } from '../db/schema.js'
import { ApiError } from '../lib/http.js'
import { listRunningOrders, type OrderSummary } from './orders.js'

export type FloorTable = {
  id: number
  label: string
  section: DiningTable['section']
  seats: number
  sort: number
  /**
   * Summary only - who has it and how much is on it. The itemised tab stays
   * behind the per-order access check, so one waiter cannot read another's order.
   */
  order: OrderSummary | null
  /** True when this table was pushed together with another and shares its order. */
  joined: boolean
}

export async function getFloor(): Promise<FloorTable[]> {
  const [tables, running] = await Promise.all([
    db
      .select()
      .from(diningTables)
      .where(eq(diningTables.isActive, true))
      .orderBy(asc(diningTables.sort), asc(diningTables.label)),
    listRunningOrders(),
  ])

  const byTable = new Map<number, OrderSummary>()
  const byOrderId = new Map<number, OrderSummary>()
  for (const order of running) {
    byOrderId.set(order.id, order)
    if (order.diningTableId != null && !byTable.has(order.diningTableId)) {
      byTable.set(order.diningTableId, order)
    }
  }

  return tables.map((table) => {
    const own = byTable.get(table.id) ?? null
    const joined = own ? null : (table.joinedOrderId ? (byOrderId.get(table.joinedOrderId) ?? null) : null)
    return {
      id: table.id,
      label: table.label,
      section: table.section,
      seats: table.seats,
      sort: table.sort,
      order: own ?? joined,
      joined: own === null && joined !== null,
    }
  })
}

export async function listTables(includeInactive = false): Promise<DiningTable[]> {
  const rows = await db
    .select()
    .from(diningTables)
    .where(includeInactive ? undefined : eq(diningTables.isActive, true))
    .orderBy(asc(diningTables.sort), asc(diningTables.label))
  return rows
}

export type TableInput = {
  label: string
  section?: DiningTable['section']
  seats?: number
  sort?: number
}

export async function createTable(input: TableInput): Promise<DiningTable> {
  const existing = (
    await db.select({ id: diningTables.id }).from(diningTables).where(eq(diningTables.label, input.label)).limit(1)
  )[0]
  if (existing) throw ApiError.conflict('A table with that name already exists.')

  const created = (
    await db
      .insert(diningTables)
      .values({
        label: input.label,
        section: input.section ?? 'indoor',
        seats: input.seats ?? 4,
        sort: input.sort ?? 0,
      qrToken: randomBytes(24).toString('base64url'),
      })
      .returning()
  )[0]
  if (!created) throw new Error('Could not add the table')
  return created
}

export async function tableQrToken(id: number): Promise<{ label: string; token: string }> {
  const table = (await db.select().from(diningTables).where(eq(diningTables.id, id)).limit(1))[0]
  if (!table) throw ApiError.notFound('That table does not exist.')

  if (table.qrToken) return { label: table.label, token: table.qrToken }

  const token = randomBytes(24).toString('base64url')
  const updated = (
    await db
      .update(diningTables)
      .set({ qrToken: token })
      .where(eq(diningTables.id, id))
      .returning({ label: diningTables.label, token: diningTables.qrToken })
  )[0]
  if (!updated?.token) throw new Error('Could not create the table QR code')
  return { label: updated.label, token: updated.token }
}

export async function updateTable(
  id: number,
  patch: Partial<TableInput & { isActive: boolean }>,
): Promise<DiningTable> {
  if (patch.isActive === false) {
    const busy = (
      await db
        .select({ orderNo: orders.orderNo })
        .from(orders)
        .where(and(eq(orders.diningTableId, id), inArray(orders.status, ['open', 'billed'])))
        .limit(1)
    )[0]
    if (busy) throw ApiError.conflict(`Order #${busy.orderNo} is still running on this table.`)
  }

  const updated = (
    await db.update(diningTables).set(patch).where(eq(diningTables.id, id)).returning()
  )[0]
  if (!updated) throw ApiError.notFound('That table does not exist.')
  return updated
}

/** Who is on shift, for the owner's board filters. */
export async function listWaiters(): Promise<{ id: number; name: string }[]> {
  return db
    .select({ id: staff.id, name: staff.name })
    .from(staff)
    .where(and(eq(staff.isActive, true), eq(staff.role, 'waiter')))
    .orderBy(asc(staff.name))
}
