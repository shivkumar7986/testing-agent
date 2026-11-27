import type { Request } from 'express'

export function parsePagination(req: Request) {
  const page = Math.max(1, Number(req.query.page) || 1)
  const pageSize = Math.min(100, Math.max(1, Number(req.query.pageSize) || 20))
  const skip = (page - 1) * pageSize
  return { page, pageSize, skip, take: pageSize }
}

