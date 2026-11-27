import { prisma } from '@testing-agent/db'
import { encryptSecret } from '../../utils/crypto'
import { AppError } from '../../utils/errors'

export const configsService = {
  async getCurrentConfig(websiteId: string) {
    const [current, versions, credentials] = await Promise.all([
      prisma.websiteConfig.findFirst({
        where: { websiteId, isCurrent: true },
        include: { roles: true, modules: true, rules: true },
      }),
      prisma.websiteConfig.findMany({
        where: { websiteId },
        orderBy: { version: 'desc' },
        select: { id: true, version: true, summary: true, createdAt: true, createdById: true },
      }),
      prisma.credential.findMany({
        where: { websiteId },
        include: { role: { select: { name: true } } },
      }),
    ])
    if (!current) throw new AppError(404, 'CONFIG_NOT_FOUND', 'Website configuration not found')

    return {
      websiteId,
      version: current.version,
      roles: current.roles,
      modules: current.modules,
      authFlow: current.authFlow,
      businessRules: current.rules,
      customInstructions: current.customInstructions ?? '',
      credentials: credentials.map((c) => ({
        roleId: c.roleId,
        roleName: c.role.name,
        hasCredentials: true,
        hasPassword: true,
        usernameMasked: '••••••••',
        secretMasked: '••••••••••••',
        lastUpdated: c.updatedAt.toISOString(),
        updatedAt: c.updatedAt,
      })),
      versions,
    }
  },

  async saveNewVersion(websiteId: string, payload: any, actor: { sub: string; name: string; role: string }) {
    await prisma.$transaction(async (tx) => {
      const current = await tx.websiteConfig.findFirst({
        where: { websiteId, isCurrent: true },
        include: { roles: true, modules: true, rules: true },
      })
      const nextVersion = (current?.version ?? 0) + 1

      await tx.websiteConfig.updateMany({
        where: { websiteId, isCurrent: true },
        data: { isCurrent: false },
      })

      const rolesToSave = payload.roles ?? current?.roles ?? []
      const modulesToSave = payload.modules ?? current?.modules ?? []
      const rulesToSave = payload.businessRules ?? current?.rules ?? []

      const created = await tx.websiteConfig.create({
        data: {
          websiteId,
          version: nextVersion,
          summary: payload.summary || `Updated configuration v${nextVersion}`,
          authFlow: payload.authFlow ?? current?.authFlow ?? {},
          customInstructions: payload.customInstructions ?? current?.customInstructions ?? '',
          isCurrent: true,
          createdById: actor.sub,
          roles: {
            create: rolesToSave.map((r: any) => ({
              name: r.name,
              description: r.description,
              landingPath: r.landingPath,
              allowedModules: r.allowedModules ?? [],
            })),
          },
          modules: {
            create: modulesToSave.map((m: any) => ({
              name: m.name,
              path: m.path,
              expectedHeading: m.expectedHeading,
              keyElements: m.keyElements,
              navPath: m.navPath,
            })),
          },
          rules: {
            create: rulesToSave.map((b: any) => ({
              moduleId: b.moduleId,
              text: b.text,
              priority:
                b.priority === 'P1' || b.priority === 'high'
                  ? 'high'
                  : b.priority === 'P3' || b.priority === 'low'
                    ? 'low'
                    : 'medium',
              isActive: b.isActive ?? true,
            })),
          },
        },
        include: { roles: true, modules: true, rules: true },
      })

      await tx.auditLog.create({
        data: {
          userId: actor.sub,
          actorName: actor.name,
          actorRole: actor.role,
          action: 'website.config_updated',
          entityType: 'website_config',
          entityId: created.id,
          diffPreview: `version: ${current?.version ?? 0} → ${nextVersion}`,
        },
      })

      return created
    })

    return configsService.getCurrentConfig(websiteId)
  },

  async upsertCredential(
    websiteId: string,
    roleId: string,
    username: string,
    password: string,
    actor: { sub: string; name: string; role: string }
  ) {
    const usernameEncrypted = encryptSecret(username)
    const passwordEncrypted = encryptSecret(password)

    await prisma.credential.upsert({
      where: { websiteId_roleId: { websiteId, roleId } },
      update: { usernameEncrypted, passwordEncrypted },
      create: { websiteId, roleId, usernameEncrypted, passwordEncrypted },
    })

    await prisma.auditLog.create({
      data: {
        userId: actor.sub,
        actorName: actor.name,
        actorRole: actor.role,
        action: 'credential.updated',
        entityType: 'credential',
        entityId: `${websiteId}:${roleId}`,
      },
    })

    return { roleId, hasCredentials: true, maskedUsername: '••••••••' }
  },

  async deleteCredential(websiteId: string, roleId: string, actor: { sub: string; name: string; role: string }) {
    await prisma.credential.deleteMany({ where: { websiteId, roleId } })
    await prisma.auditLog.create({
      data: {
        userId: actor.sub,
        actorName: actor.name,
        actorRole: actor.role,
        action: 'credential.deleted',
        entityType: 'credential',
        entityId: `${websiteId}:${roleId}`,
      },
    })
    return { deleted: true }
  },
}

