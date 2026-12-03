import type { Request } from 'express'

export interface PaginationParams {
  page: number
  limit: number
  pageSize: number
  skip: number
  take: number
}

export interface PaginationMeta {
  total: number
  page: number
  limit: number
  pageSize: number
  totalPages: number
}

export function isPaginatedRequest(req: Request): boolean {
  return (
    req.query.page !== undefined ||
    req.query.limit !== undefined ||
    req.query.pageSize !== undefined
  )
}

export function parsePagination(req: Request, defaultLimit = 10): PaginationParams {
  const rawPage = Number(req.query.page)
  const rawLimit = Number(req.query.limit ?? req.query.pageSize)
  const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1
  const limit =
    Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.min(100, Math.floor(rawLimit)) : defaultLimit
  const skip = (page - 1) * limit
  return { page, limit, pageSize: limit, skip, take: limit }
}

export function resolvePageWindow(total: number, requestedPage: number, limit: number) {
  const safeLimit = Math.max(1, limit)
  const totalPages = Math.max(1, Math.ceil(total / safeLimit))
  const page = Math.min(Math.max(1, requestedPage), totalPages)
  return {
    skip: (page - 1) * safeLimit,
    take: safeLimit,
    meta: {
      total,
      page,
      limit: safeLimit,
      pageSize: safeLimit,
      totalPages,
    } satisfies PaginationMeta,
  }
}
