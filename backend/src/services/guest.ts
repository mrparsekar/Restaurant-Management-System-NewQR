import { and, asc, eq, inArray } from 'drizzle-orm'

import { db } from '../db/index.js'
import { diningTables, orders, staff } from '../db/schema.js'
import { ApiError } from '../lib/http.js'
import type { SessionPayload } from '../lib/session.js'
import { getMenu } from './menu.js'
import { addItems, getOrderDetail, openOrder, type NewItemInput } from './orders.js'
import { getSettings } from './settings.js'

type GuestOrderInput = {
  guestName?: string | null
  guests: number
  items: readonly NewItemInput[]
}

function sessionFor(member: { id: number; role: 'owner' | 'waiter'; name: string }): SessionPayload {
  const now = Math.floor(Date.now() / 1000)
  return { sub: member.id, role: member.role, name: member.name, iat: now, exp: now + 3600 }
}

async function tableByToken(token: string) {
  if (token.length < 24 || token.length > 100) throw ApiError.notFound('This table QR code is not valid.')
  const table = (
    await db
      .select()
      .from(diningTables)
      .where(and(eq(diningTables.qrToken, token), eq(diningTables.isActive, true)))
      .limit(1)
  )[0]
  if (!table) throw ApiError.notFound('This table QR code is no longer active.')
  return table
}

export async function getGuestTable(token: string) {
  const [table, settings, menu] = await Promise.all([tableByToken(token), getSettings(), getMenu()])
  return {
    restaurantName: settings.restaurantName,
    tagline: settings.tagline,
    table: { label: table.label, seats: table.seats },
    menu,
  }
}

async function runningOrder(table: Awaited<ReturnType<typeof tableByToken>>) {
  if (table.joinedOrderId) {
    const joined = (
      await db
        .select()
        .from(orders)
        .where(and(eq(orders.id, table.joinedOrderId), inArray(orders.status, ['open', 'billed'])))
        .limit(1)
    )[0]
    if (joined) return joined
  }

  return (
    await db
      .select()
      .from(orders)
      .where(and(eq(orders.diningTableId, table.id), inArray(orders.status, ['open', 'billed'])))
      .limit(1)
  )[0]
}

async function availableStaff(): Promise<SessionPayload> {
  const waiter = (
    await db
      .select({ id: staff.id, role: staff.role, name: staff.name })
      .from(staff)
      .where(and(eq(staff.isActive, true), eq(staff.role, 'waiter')))
      .orderBy(asc(staff.id))
      .limit(1)
  )[0]
  const member = waiter ?? (
    await db
      .select({ id: staff.id, role: staff.role, name: staff.name })
      .from(staff)
      .where(and(eq(staff.isActive, true), eq(staff.role, 'owner')))
      .orderBy(asc(staff.id))
      .limit(1)
  )[0]
  if (!member) throw ApiError.conflict('Ordering is not open yet. Please ask a staff member for help.')
  return sessionFor(member)
}

export async function placeGuestOrder(token: string, input: GuestOrderInput) {
  const table = await tableByToken(token)
  let order = await runningOrder(table)
  let session: SessionPayload

  if (order) {
    const member = (
      await db
        .select({ id: staff.id, role: staff.role, name: staff.name })
        .from(staff)
        .where(eq(staff.id, order.waiterId))
        .limit(1)
    )[0]
    if (!member) throw ApiError.conflict('Please ask a staff member to reopen ordering for this table.')
    session = sessionFor(member)
  } else {
    session = await availableStaff()
    try {
      order = await openOrder(
        {
          orderType: 'dine_in',
          diningTableId: table.id,
          guests: input.guests,
          guestName: input.guestName ?? null,
        },
        session,
      )
    } catch (cause) {
      if (!(cause instanceof ApiError) || cause.status !== 409) throw cause
      order = await runningOrder(table)
      if (!order) throw cause
      const detail = await getOrderDetail(order.id)
      session = sessionFor({ id: order.waiterId, role: 'waiter', name: detail.waiterName })
    }
  }

  const placed = await addItems(order.id, input.items, session)
  return {
    orderNo: placed.order.orderNo,
    roundNo: placed.roundNo,
    tableLabel: table.label,
    totalPaise: placed.order.totalPaise,
  }
}
