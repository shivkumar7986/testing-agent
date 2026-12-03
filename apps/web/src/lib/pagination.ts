export interface PaginationMeta {
  total: number
  page: number
  limit: number
  pageSize?: number
  totalPages: number
  actions?: string[]
}

export interface PaginatedResult<T> {
  items: T[]
  meta: PaginationMeta
}

export function paginateArray<T>(
  allItems: T[],
  requestedPage = 1,
  requestedLimit = 10
): PaginatedResult<T> {
  const limit = Math.max(1, Math.min(100, Math.floor(requestedLimit || 10)))
  const total = allItems.length
  const totalPages = Math.max(1, Math.ceil(total / limit))
  const page = Math.min(Math.max(1, Math.floor(requestedPage || 1)), totalPages)
  const start = (page - 1) * limit
  return {
    items: allItems.slice(start, start + limit),
    meta: { total, page, limit, pageSize: limit, totalPages },
  }
}
