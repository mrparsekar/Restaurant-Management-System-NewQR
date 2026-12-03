import type {
  AuditRow,
  BillView,
  DeliveryOutcome,
  DeliveryRow,
  DaySheet,
  DiningTable,
  FloorResponse,
  GuestOrderResult,
  GuestTable,
  LoginStaff,
  MailStatus,
  MenuCategory,
  OrderDetail,
  OrderSummary,
  PaymentMode,
  ReportSummary,
  Settings,
  SpecialItem,
  StaffMember,
  User,
  VerificationSection,
} from './types'

// Keep local calls on the Vite proxy and use the deployed API origin in Vercel.
// Normalizing the value prevents accidental `/api//auth/...` URLs.
const BASE = (import.meta.env.VITE_API_BASE || '/api').replace(/\/+$/, '')

/**
 * The API answers every failure as { error: { code, message } } where `message`
 * is already written for staff to read, so the UI can show it as-is instead of
 * inventing its own wording.
 */
export class ApiError extends Error {
  readonly status: number
  readonly code: string
  readonly details?: unknown

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.details = details
  }
}

/** Set by the auth provider so any 401 anywhere drops straight back to login. */
let onUnauthorised: (() => void) | null = null
export function setUnauthorisedHandler(handler: (() => void) | null): void {
  onUnauthorised = handler
}

type Options = { signal?: AbortSignal; raw?: boolean }
// Vercel/Supabase can occasionally need longer on a cold serverless/database
// wake-up. The poller prevents overlapping requests, so this does not create a
// request storm while we give the first request time to finish.
const REQUEST_TIMEOUT_MS = 30_000

let loginStaffCache: { staff: LoginStaff[] } | null = null
let loginStaffRequest: Promise<{ staff: LoginStaff[] }> | null = null

function getCachedLoginStaff(): Promise<{ staff: LoginStaff[] }> {
  if (loginStaffCache) return Promise.resolve(loginStaffCache)
  if (!loginStaffRequest) {
    loginStaffRequest = get<{ staff: LoginStaff[] }>('/auth/staff')
      .then((result) => {
        loginStaffCache = result
        return result
      })
      .finally(() => {
        loginStaffRequest = null
      })
  }
  return loginStaffRequest
}

type MenuResponse = { menu: MenuCategory[] }

// The menu is shared by the order pad and owner editor, and changes rarely.
// Keep one in-memory result per page session so reopening the order pad does not
// wait on the same request again. Writes clear it below.
let menuCache: MenuResponse | null = null
let menuRequest: Promise<MenuResponse> | null = null
const FLOOR_CACHE_MS = 3_000
let floorCache: { expiresAt: number; data?: FloorResponse; request?: Promise<FloorResponse> } | null = null
const REPORT_CACHE_MS = 30_000
const reportCache = new Map<string, { expiresAt: number; data?: ReportSummary; request?: Promise<ReportSummary> }>()
let daySheetCache: { expiresAt: number; data?: DaySheet; request?: Promise<DaySheet> } | null = null

function getCachedMenu(): Promise<MenuResponse> {
  if (menuCache) return Promise.resolve(menuCache)
  if (!menuRequest) {
    menuRequest = get<MenuResponse>('/menu')
      .then((result) => {
        menuCache = result
        return result
      })
      .finally(() => {
        menuRequest = null
      })
  }
  return menuRequest
}

function invalidateMenuCache(): void {
  menuCache = null
}

function getCachedFloor(): Promise<FloorResponse> {
  if (floorCache?.data && floorCache.expiresAt > Date.now()) return Promise.resolve(floorCache.data)
  if (floorCache?.request) return floorCache.request

  const request = get<FloorResponse>('/tables/floor')
    .then((data) => {
      floorCache = { data, expiresAt: Date.now() + FLOOR_CACHE_MS }
      return data
    })
    .catch((error: unknown) => {
      if (floorCache?.request === request) floorCache = null
      throw error
    })
  floorCache = { expiresAt: 0, request }
  return request
}

function invalidateLiveCache(path: string): void {
  if (path.startsWith('/tables/') || path.startsWith('/orders')) floorCache = null
}

/** Drop user-scoped data when the shared staff account changes on this device. */
export function clearSessionCaches(): void {
  menuCache = null
  menuRequest = null
  floorCache = null
  reportCache.clear()
  daySheetCache = null
}

function getCachedReport(range: { from?: string; to?: string } = {}): Promise<ReportSummary> {
  const key = `${range.from ?? ''}:${range.to ?? ''}`
  const existing = reportCache.get(key)
  if (existing?.data && existing.expiresAt > Date.now()) return Promise.resolve(existing.data)
  if (existing?.request) return existing.request

  const request = get<ReportSummary>(`/reports/summary${rangeQuery(range)}`)
    .then((data) => {
      reportCache.set(key, { data, expiresAt: Date.now() + REPORT_CACHE_MS })
      return data
    })
    .catch((error: unknown) => {
      const current = reportCache.get(key)
      if (current?.request === request) reportCache.delete(key)
      throw error
    })
  reportCache.set(key, { expiresAt: 0, request })
  return request
}

function getCachedDaySheet(): Promise<DaySheet> {
  if (daySheetCache?.data && daySheetCache.expiresAt > Date.now()) return Promise.resolve(daySheetCache.data)
  if (daySheetCache?.request) return daySheetCache.request

  const request = get<{ sheet: DaySheet }>('/reports/day-sheet')
    .then(({ sheet }) => {
      daySheetCache = { data: sheet, expiresAt: Date.now() + REPORT_CACHE_MS }
      return sheet
    })
    .catch((error: unknown) => {
      if (daySheetCache?.request === request) daySheetCache = null
      throw error
    })
  daySheetCache = { expiresAt: 0, request }
  return request
}

async function request<T>(
  method: string,
  path: string,
  body?: unknown,
  options: Options = {},
): Promise<T> {
  let response: Response
  const controller = new AbortController()
  const timeout = window.setTimeout(() => controller.abort('timeout'), REQUEST_TIMEOUT_MS)
  const abortFromCaller = () => controller.abort(options.signal?.reason)
  options.signal?.addEventListener('abort', abortFromCaller, { once: true })
  try {
    response = await fetch(`${BASE}${path}`, {
      method,
      // The session is an httpOnly cookie; without this it is never sent.
      credentials: 'include',
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    })
  } catch (cause) {
    if (controller.signal.reason === 'timeout') {
      throw new ApiError(0, 'timeout', 'The server took too long to respond. Please try again.', cause)
    }
    // Beach Wi-Fi drops. Say so plainly rather than showing "Failed to fetch".
    throw new ApiError(0, 'offline', 'No connection. Check the Wi-Fi and try again.', cause)
  } finally {
    window.clearTimeout(timeout)
    options.signal?.removeEventListener('abort', abortFromCaller)
  }

  if (response.status === 401 && !path.startsWith('/auth/')) onUnauthorised?.()

  if (method !== 'GET' && path.startsWith('/menu/')) invalidateMenuCache()
  if (method !== 'GET') invalidateLiveCache(path)

  if (response.status === 204) return undefined as T

  const text = await response.text()
  let payload: unknown = null
  if (text) {
    try {
      payload = JSON.parse(text)
    } catch {
      payload = null
    }
  }

  if (!response.ok) {
    const error = (payload as { error?: { code?: string; message?: string; details?: unknown } })
      ?.error
    throw new ApiError(
      response.status,
      error?.code ?? 'error',
      error?.message
        ? `${error.message}${error.details ? ` ${JSON.stringify(error.details)}` : ''}`
        : `Request failed (${response.status}).`,
      error?.details,
    )
  }

  return payload as T
}

// Reads are safe to retry; writes are not (a retried POST could double-submit
// an order or a payment). A rare dead connection or network blip should not
// surface as an error to someone just viewing the floor or the menu.
async function get<T>(path: string, options: Options = {}): Promise<T> {
  try {
    return await request<T>('GET', path, undefined, options)
  } catch (cause) {
    const retryable = cause instanceof ApiError && (cause.status === 0 || cause.status >= 500)
    if (!retryable || options.signal?.aborted) throw cause
    await new Promise((resolve) => window.setTimeout(resolve, 400))
    return request<T>('GET', path, undefined, options)
  }
}

const post = <T>(path: string, body?: unknown) => request<T>('POST', path, body)
const patch = <T>(path: string, body?: unknown) => request<T>('PATCH', path, body)
const put = <T>(path: string, body?: unknown) => request<T>('PUT', path, body)
const del = <T>(path: string) => request<T>('DELETE', path)

export type NewLine = {
  menuItemId: number
  variantId?: number | null
  qty: number
  note?: string | null
  /** Only for ask-for-price items: what the waiter keyed in, in paise. */
  unitPricePaise?: number | null
}

export const api = {
  guest: {
    table: (token: string, options?: Options) =>
      get<GuestTable>(`/guest/table/${encodeURIComponent(token)}`, options),
    order: (
      token: string,
      body: {
        guestName?: string | null
        guests: number
        items: NewLine[]
      },
    ) => post<GuestOrderResult>(`/guest/table/${encodeURIComponent(token)}/orders`, body),
  },

  auth: {
    me: () => get<{ user: User | null }>('/auth/me'),
    loginStaff: (options?: Options) => get<{ staff: LoginStaff[] }>('/auth/staff', options),
    loginStaffCached: getCachedLoginStaff,
    pin: (staffId: number, pin: string) => post<{ user: User }>('/auth/pin', { staffId, pin }),
    owner: (email: string, password: string) =>
      post<{ user: User }>('/auth/owner', { email, password }),
    logout: () => post<{ ok: true }>('/auth/logout'),
  },

  settings: {
    get: () => get<{ settings: Settings; mail?: MailStatus }>('/settings'),
    update: (patchBody: Partial<Settings>) =>
      patch<{ settings: Settings }>('/settings', patchBody),
  },

  menu: {
    get: () => get<MenuResponse>('/menu'),
    getCached: getCachedMenu,
    invalidateCache: invalidateMenuCache,
    verificationSheet: () => get<{ sections: VerificationSection[] }>('/menu/verification-sheet'),
    updateItem: (id: number, body: Record<string, unknown>) =>
      patch<{ item: unknown }>(`/menu/items/${id}`, body),
    createItem: (body: Record<string, unknown>) => post<{ item: unknown }>('/menu/items', body),
    deleteItem: (id: number) => del<{ ok: true }>(`/menu/items/${id}`),
    addVariant: (itemId: number, body: Record<string, unknown>) =>
      post<{ variant: unknown }>(`/menu/items/${itemId}/variants`, body),
    updateVariant: (id: number, body: Record<string, unknown>) =>
      patch<{ variant: unknown }>(`/menu/variants/${id}`, body),
    deleteVariant: (id: number) => del<{ ok: true }>(`/menu/variants/${id}`),
    categories: () => get<{ categories: unknown[] }>('/menu/categories'),
    updateSectionOrder: (order: string[]) =>
      post<{ menu: MenuCategory[] }>('/menu/section-order', { order }),
  },

  tables: {
    floor: (options?: Options) => get<FloorResponse>('/tables/floor', options),
    floorCached: getCachedFloor,
    list: (all = false) => get<{ tables: DiningTable[] }>(`/tables${all ? '?all=1' : ''}`),
    waiters: () => get<{ waiters: { id: number; name: string }[] }>('/tables/waiters'),
    create: (body: Record<string, unknown>) => post<{ table: DiningTable }>('/tables', body),
    update: (id: number, body: Record<string, unknown>) =>
      patch<{ table: DiningTable }>(`/tables/${id}`, body),
    qr: (id: number) => get<{ label: string; url: string; dataUrl: string }>(`/tables/${id}/qr`),
  },

  specials: {
    public: (options?: Options) =>
      get<{ restaurantName: string; tagline: string | null; items: SpecialItem[]; images: string[] }>(
        '/specials/public',
        options,
      ),
    list: () => get<{ items: SpecialItem[] }>('/specials'),
    gallery: () => get<{ images: string[] }>('/specials/gallery'),
    galleryHistory: () => get<{ galleries: { id: string; publishedAt: string; images: string[] }[] }>('/specials/gallery/history'),
    saveGallery: (images: string[]) => put<{ images: string[] }>('/specials/gallery', { images }),
    qr: () => get<{ dataUrl: string; url: string }>('/specials/qr'),
    history: (date: string) => get<{ date: string; items: SpecialItem[] }>(`/specials/history/${date}`),
    addMenuItem: (menuItemId: number) =>
      post<{ items: SpecialItem[] }>('/specials/menu-item', { menuItemId }),
    addCustom: (body: {
      name: string
      description?: string | null
      pricePaise?: number | null
      isVeg?: boolean | null
    }) => post<{ items: SpecialItem[] }>('/specials/custom', body),
    updateDays: (id: number, daysOfWeek: number[] | null) =>
      patch<{ items: SpecialItem[] }>(`/specials/${id}/days`, { daysOfWeek }),
    remove: (id: number) => del<{ ok: true }>(`/specials/${id}`),
  },

  orders: {
    running: (options?: Options) => get<{ orders: OrderSummary[] }>('/orders/running', options),
    list: (query: { status?: string; date?: string; waiterId?: number } = {}) => {
      const params = new URLSearchParams()
      if (query.status) params.set('status', query.status)
      if (query.date) params.set('date', query.date)
      if (query.waiterId) params.set('waiterId', String(query.waiterId))
      const suffix = params.toString()
      return get<{ orders: OrderSummary[] }>(`/orders${suffix ? `?${suffix}` : ''}`)
    },
    detail: (id: number, options?: Options) => get<OrderDetail>(`/orders/${id}`, options),
    open: (body: {
      orderType?: 'dine_in' | 'takeaway'
      diningTableId?: number | null
      guests?: number
      guestName?: string | null
    }) => post<{ order: OrderSummary }>('/orders', body),
    addItems: (id: number, items: NewLine[]) =>
      post<{ order: OrderSummary; roundNo: number }>(`/orders/${id}/items`, { items }),
    voidItem: (id: number, itemId: number, reason: string) =>
      post<{ order: OrderSummary }>(`/orders/${id}/items/${itemId}/void`, { reason }),
    updateGuest: (
      id: number,
      body: {
        guestName?: string | null
        guestPhone?: string | null
        guestEmail?: string | null
        guests?: number
        notes?: string | null
      },
    ) => patch<{ order: OrderSummary }>(`/orders/${id}/guest`, body),
    setDiscount: (id: number, discountType: 'none' | 'amount' | 'percent', discountValue: number) =>
      post<{ order: OrderSummary }>(`/orders/${id}/discount`, { discountType, discountValue }),
    markBilled: (id: number) =>
      post<{ order: OrderSummary; bill: BillView }>(`/orders/${id}/bill`),
    settle: (
      id: number,
      body: {
        paymentMode: PaymentMode
        guestName?: string | null
        guestPhone?: string | null
        guestEmail?: string | null
      },
    ) => post<{ order: OrderSummary; bill: BillView }>(`/orders/${id}/settle`, body),
    voidOrder: (id: number, reason: string) =>
      post<{ order: OrderSummary }>(`/orders/${id}/void`, { reason }),
    changeTable: (id: number, diningTableId: number) =>
      post<{ order: OrderSummary }>(`/orders/${id}/table`, { diningTableId }),
    joinTable: (id: number, diningTableId: number) =>
      post<{ order: OrderSummary }>(`/orders/${id}/join-table`, { diningTableId }),
  },

  bills: {
    public: (token: string, options?: Options) =>
      get<{ bill: BillView }>(`/bills/public/${token}`, options),
    whatsapp: (id: number, phone: string) =>
      post<{ delivery: DeliveryOutcome }>(`/bills/${id}/whatsapp`, { phone }),
    email: (id: number, email: string) =>
      post<{ delivery: DeliveryOutcome }>(`/bills/${id}/email`, { email }),
    deliveries: (id: number, options?: Options) =>
      get<{ deliveries: DeliveryRow[] }>(`/bills/${id}/deliveries`, options),
    upiQr: (id: number) => get<{ dataUrl: string; payUrl: string }>(`/bills/${id}/upi-qr`),
  },

  reports: {
    daySheetCached: getCachedDaySheet,
    summary: (range: { from?: string; to?: string } = {}) =>
      get<ReportSummary>(`/reports/summary${rangeQuery(range)}`),
    summaryCached: getCachedReport,
    audit: (query: { limit?: number; action?: string } = {}) => {
      const params = new URLSearchParams()
      if (query.limit) params.set('limit', String(query.limit))
      if (query.action) params.set('action', query.action)
      const suffix = params.toString()
      return get<{ entries: AuditRow[] }>(`/reports/audit${suffix ? `?${suffix}` : ''}`)
    },
    /** CSV is a file download, so it goes through the browser, not fetch. */
    exportUrl: (
      type: 'orders' | 'items' | 'daily' | 'categories' | 'waiters' | 'hours',
      range: { from?: string; to?: string },
    ) => {
      const params = new URLSearchParams({ type })
      if (range.from) params.set('from', range.from)
      if (range.to) params.set('to', range.to)
      return `${BASE}/reports/export?${params.toString()}`
    },
  },

  staff: {
    list: () => get<{ staff: StaffMember[] }>('/staff'),
    create: (body: {
      name: string
      role: 'owner' | 'waiter'
      email?: string | null
      password?: string | null
      pin?: string | null
    }) => post<{ member: StaffMember }>('/staff', body),
    update: (
      id: number,
      body: { name?: string; email?: string | null; isActive?: boolean; role?: 'owner' | 'waiter' },
    ) => patch<{ member: StaffMember }>(`/staff/${id}`, body),
    setPin: (id: number, pin: string) => post<{ ok: true }>(`/staff/${id}/pin`, { pin }),
    setPassword: (id: number, password: string) =>
      post<{ ok: true }>(`/staff/${id}/password`, { password }),
    unlock: (id: number) => post<{ ok: true }>(`/staff/${id}/unlock`),
  },
}

function rangeQuery(range: { from?: string; to?: string }): string {
  const params = new URLSearchParams()
  if (range.from) params.set('from', range.from)
  if (range.to) params.set('to', range.to)
  const suffix = params.toString()
  return suffix ? `?${suffix}` : ''
}
