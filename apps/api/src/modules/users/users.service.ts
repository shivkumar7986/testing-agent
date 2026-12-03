import argon2 from 'argon2'
import { prisma } from '@testing-agent/db'
import { AppError } from '../../utils/errors'
import { resolvePageWindow, type PaginationMeta } from '../../utils/pagination'
import { authService } from '../auth/auth.service'

export const usersService = {
  async list(filters?: {
    actorRole?: string
    search?: string
    role?: string
    page?: number
    limit?: number
  }): Promise<any[] | { items: any[]; meta: PaginationMeta }> {
    const roleFilter =
      filters?.role && filters.role !== 'all'
        ? (filters.role as any)
        : filters?.actorRole === 'qa_lead'
          ? { in: ['qa_lead', 'qa_engineer'] as any[] }
          : undefined

    const where: any = {
      ...(roleFilter ? { role: roleFilter } : {}),
      ...(filters?.search
        ? { OR: [{ name: { contains: filters.search } }, { email: { contains: filters.search } }] }
        : {}),
    }

    const isPaginated = filters?.page !== undefined || filters?.limit !== undefined
    let windowInfo: ReturnType<typeof resolvePageWindow> | null = null
    if (isPaginated) {
      const total = await prisma.user.count({ where })
      windowInfo = resolvePageWindow(total, filters?.page ?? 1, filters?.limit ?? 10)
    }

    const users = await prisma.user.findMany({
      where,
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        isActive: true,
        lastLoginAt: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'desc' },
      ...(windowInfo ? { skip: windowInfo.skip, take: windowInfo.take } : {}),
    })

    const items = users.map((u) => ({
      ...u,
      status: u.isActive ? 'active' : 'disabled',
      lastLogin: u.lastLoginAt
        ? u.lastLoginAt.toISOString().slice(0, 16).replace('T', ' ')
        : 'Never',
    }))

    return windowInfo ? { items, meta: windowInfo.meta } : items
  },

  async create(
    input: { name: string; email: string; password: string; role: 'admin' | 'qa_lead' | 'qa_engineer' },
    actor: { sub: string; name: string; role: string }
  ) {
    if (actor.role === 'qa_lead' && input.role !== 'qa_engineer') {
      throw new AppError(403, 'FORBIDDEN', 'QA Lead can only invite QA Engineers')
    }
    const existing = await prisma.user.findUnique({ where: { email: input.email } })
    if (existing) throw new AppError(409, 'EMAIL_EXISTS', 'Email already registered')

    const passwordHash = await argon2.hash(input.password)
    const user = await prisma.user.create({
      data: { name: input.name, email: input.email, passwordHash, role: input.role },
      select: { id: true, name: true, email: true, role: true, isActive: true, createdAt: true },
    })

    await prisma.auditLog.create({
      data: {
        userId: actor.sub,
        actorName: actor.name,
        actorRole: actor.role,
        action: 'user.invited',
        entityType: 'user',
        entityId: user.id,
        diffPreview: `email: "${user.email}"\nrole: "${user.role}"`,
      },
    })
    return user
  },

  async update(
    id: string,
    updates: { name?: string; role?: 'admin' | 'qa_lead' | 'qa_engineer'; isActive?: boolean },
    actor: { sub: string; name: string; role: string }
  ) {
    const target = await prisma.user.findUnique({ where: { id } })
    if (!target) throw new AppError(404, 'NOT_FOUND', 'User not found')
    if (actor.role === 'qa_lead' && target.role !== 'qa_engineer') {
      throw new AppError(403, 'FORBIDDEN', 'QA Lead can only manage QA Engineers')
    }
    if (id === actor.sub && updates.isActive === false) {
      throw new AppError(400, 'CANNOT_DISABLE_SELF', 'You cannot disable your own account')
    }

    const updated = await prisma.user.update({
      where: { id },
      data: updates,
      select: { id: true, name: true, email: true, role: true, isActive: true, lastLoginAt: true },
    })

    if (updates.isActive === false || (updates.role && updates.role !== target.role)) {
      await authService.revokeAllUserSessions(id)
    }

    await prisma.auditLog.create({
      data: {
        userId: actor.sub,
        actorName: actor.name,
        actorRole: actor.role,
        action: updates.role ? 'user.role_changed' : 'user.updated',
        entityType: 'user',
        entityId: id,
      },
    })
    return updated
  },
}

