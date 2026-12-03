import { Router } from 'express'
import { z } from 'zod'

import { asyncHandler, intParam, parseBody } from '../lib/http.js'
import { qrDataUrl } from '../lib/bill.js'
import { env } from '../env.js'
import { countActive } from '../lib/presence.js'
import { requireAuth, requireOwner } from '../middleware/auth.js'
import { createTable, getFloor, listTables, listWaiters, tableQrToken, updateTable } from '../services/tables.js'

export const tableRouter = Router()

tableRouter.use(requireAuth)

/**
 * The waiter's home screen: every table tinted by what is running on it.
 * `activeStaff` lets the client poll fast only while a collision between two
 * waiters claiming the same table is actually possible.
 */
tableRouter.get(
  '/floor',
  asyncHandler(async (_req, res) => {
    res.json({ tables: await getFloor(), activeStaff: countActive() })
  }),
)

tableRouter.get(
  '/',
  asyncHandler(async (req, res) => {
    const includeInactive = req.query.all === '1' && req.session?.role === 'owner'
    res.json({ tables: await listTables(includeInactive) })
  }),
)

tableRouter.get(
  '/waiters',
  requireOwner,
  asyncHandler(async (_req, res) => {
    res.json({ waiters: await listWaiters() })
  }),
)

tableRouter.get(
  '/:id/qr',
  requireOwner,
  asyncHandler(async (req, res) => {
    const table = await tableQrToken(intParam(req.params.id))
    const url = `${env.publicAppUrl}/table/${table.token}`
    res.json({ label: table.label, url, dataUrl: await qrDataUrl(url) })
  }),
)

const tableBody = z.object({
  label: z.string().trim().min(1).max(30),
  section: z.enum(['indoor', 'bar', 'garden', 'beach']).optional(),
  seats: z.number().int().min(1).max(40).optional(),
  sort: z.number().int().min(0).max(9999).optional(),
})

tableRouter.post(
  '/',
  requireOwner,
  asyncHandler(async (req, res) => {
    res.status(201).json({ table: await createTable(parseBody(tableBody, req.body)) })
  }),
)

tableRouter.patch(
  '/:id',
  requireOwner,
  asyncHandler(async (req, res) => {
    const body = parseBody(tableBody.partial().extend({ isActive: z.boolean().optional() }), req.body)
    res.json({ table: await updateTable(intParam(req.params.id), body) })
  }),
)
