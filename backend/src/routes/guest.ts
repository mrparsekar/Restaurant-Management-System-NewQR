import { Router } from 'express'
import { z } from 'zod'

import { asyncHandler, parseBody, strParam } from '../lib/http.js'
import { getGuestTable, placeGuestOrder } from '../services/guest.js'

export const guestRouter = Router()

guestRouter.get(
  '/table/:token',
  asyncHandler(async (req, res) => {
    res.json(await getGuestTable(strParam(req.params.token)))
  }),
)

const guestLine = z.object({
  menuItemId: z.number().int().positive(),
  variantId: z.number().int().positive().nullish(),
  qty: z.number().int().min(1).max(20),
  note: z.string().trim().max(200).nullish(),
})

guestRouter.post(
  '/table/:token/orders',
  asyncHandler(async (req, res) => {
    const body = parseBody(
      z.object({
        guestName: z.string().trim().min(1).max(80).nullish(),
        guests: z.number().int().min(1).max(60).default(1),
        items: z.array(guestLine).min(1).max(50),
      }),
      req.body,
    )
    const result = await placeGuestOrder(strParam(req.params.token), body)
    res.status(201).json(result)
  }),
)
