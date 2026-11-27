-- CreateTable
CREATE TABLE `User` (
    `id` CHAR(36) NOT NULL,
    `name` VARCHAR(120) NOT NULL,
    `email` VARCHAR(191) NOT NULL,
    `passwordHash` TEXT NOT NULL,
    `role` ENUM('admin', 'qa_lead', 'qa_engineer') NOT NULL DEFAULT 'qa_engineer',
    `isActive` BOOLEAN NOT NULL DEFAULT true,
    `failedLogins` INTEGER NOT NULL DEFAULT 0,
    `lockedUntil` DATETIME(3) NULL,
    `lastLoginAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `User_email_key`(`email`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Session` (
    `id` CHAR(36) NOT NULL,
    `userId` CHAR(36) NOT NULL,
    `ip` VARCHAR(45) NULL,
    `userAgent` VARCHAR(255) NULL,
    `lastActiveAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `expiresAt` DATETIME(3) NOT NULL,
    `revokedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `Session_userId_revokedAt_idx`(`userId`, `revokedAt`),
    INDEX `Session_expiresAt_idx`(`expiresAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ApiToken` (
    `id` CHAR(36) NOT NULL,
    `userId` CHAR(36) NOT NULL,
    `name` VARCHAR(120) NOT NULL,
    `tokenHash` VARCHAR(128) NOT NULL,
    `lastUsedAt` DATETIME(3) NULL,
    `expiresAt` DATETIME(3) NULL,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `AiProvider` (
    `id` CHAR(36) NOT NULL,
    `kind` ENUM('ollama', 'gemini') NOT NULL,
    `baseUrl` VARCHAR(255) NULL,
    `defaultModel` VARCHAR(120) NOT NULL,
    `apiKeyEncrypted` TEXT NULL,
    `isDefault` BOOLEAN NOT NULL DEFAULT false,
    `isEnabled` BOOLEAN NOT NULL DEFAULT true,
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `AiProvider_kind_key`(`kind`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `WorkspaceSetting` (
    `key` VARCHAR(100) NOT NULL,
    `value` JSON NOT NULL,

    PRIMARY KEY (`key`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Website` (
    `id` CHAR(36) NOT NULL,
    `name` VARCHAR(150) NOT NULL,
    `baseUrl` VARCHAR(255) NOT NULL,
    `loginUrl` VARCHAR(255) NOT NULL,
    `environment` ENUM('dev', 'staging', 'qa', 'production') NOT NULL,
    `groupKey` VARCHAR(100) NULL,
    `isInternal` BOOLEAN NOT NULL DEFAULT false,
    `status` ENUM('active', 'archived') NOT NULL DEFAULT 'active',
    `createdById` CHAR(36) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `Website_environment_status_idx`(`environment`, `status`),
    UNIQUE INDEX `Website_baseUrl_environment_key`(`baseUrl`, `environment`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `WebsiteConfig` (
    `id` CHAR(36) NOT NULL,
    `websiteId` CHAR(36) NOT NULL,
    `version` INTEGER NOT NULL,
    `summary` VARCHAR(255) NULL,
    `authFlow` JSON NOT NULL,
    `customInstructions` TEXT NULL,
    `isCurrent` BOOLEAN NOT NULL DEFAULT true,
    `createdById` CHAR(36) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `WebsiteConfig_websiteId_isCurrent_idx`(`websiteId`, `isCurrent`),
    UNIQUE INDEX `WebsiteConfig_websiteId_version_key`(`websiteId`, `version`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `WebsiteRole` (
    `id` CHAR(36) NOT NULL,
    `configId` CHAR(36) NOT NULL,
    `name` VARCHAR(100) NOT NULL,
    `description` TEXT NULL,
    `landingPath` VARCHAR(255) NOT NULL,
    `allowedModules` JSON NOT NULL,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `WebsiteModule` (
    `id` CHAR(36) NOT NULL,
    `configId` CHAR(36) NOT NULL,
    `name` VARCHAR(120) NOT NULL,
    `path` VARCHAR(255) NOT NULL,
    `expectedHeading` VARCHAR(255) NULL,
    `keyElements` JSON NULL,
    `navPath` JSON NULL,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `BusinessRule` (
    `id` CHAR(36) NOT NULL,
    `configId` CHAR(36) NOT NULL,
    `moduleId` CHAR(36) NULL,
    `text` TEXT NOT NULL,
    `priority` ENUM('high', 'medium', 'low') NOT NULL DEFAULT 'medium',
    `isActive` BOOLEAN NOT NULL DEFAULT true,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Credential` (
    `id` CHAR(36) NOT NULL,
    `websiteId` CHAR(36) NOT NULL,
    `roleId` CHAR(36) NOT NULL,
    `usernameEncrypted` TEXT NOT NULL,
    `passwordEncrypted` TEXT NOT NULL,
    `keyVersion` INTEGER NOT NULL DEFAULT 1,
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `Credential_websiteId_roleId_key`(`websiteId`, `roleId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Task` (
    `id` CHAR(36) NOT NULL,
    `websiteId` CHAR(36) NOT NULL,
    `configVersion` INTEGER NOT NULL,
    `title` VARCHAR(200) NOT NULL,
    `prompt` TEXT NOT NULL,
    `roleId` CHAR(36) NULL,
    `providerKind` ENUM('ollama', 'gemini') NOT NULL,
    `model` VARCHAR(120) NULL,
    `priority` ENUM('high', 'medium', 'low') NOT NULL DEFAULT 'medium',
    `tags` JSON NOT NULL,
    `status` ENUM('draft', 'plan_generated', 'approved', 'running', 'completed', 'failed', 'archived') NOT NULL DEFAULT 'draft',
    `createdById` CHAR(36) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `Task_websiteId_status_idx`(`websiteId`, `status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `AiGeneration` (
    `id` CHAR(36) NOT NULL,
    `taskId` CHAR(36) NOT NULL,
    `planId` CHAR(36) NULL,
    `providerKind` ENUM('ollama', 'gemini') NOT NULL,
    `model` VARCHAR(120) NOT NULL,
    `promptSnapshot` JSON NOT NULL,
    `rawResponse` JSON NULL,
    `tokensIn` INTEGER NULL,
    `tokensOut` INTEGER NULL,
    `latencyMs` INTEGER NULL,
    `status` VARCHAR(30) NOT NULL,
    `error` TEXT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `AiGeneration_taskId_createdAt_idx`(`taskId`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `TestPlan` (
    `id` CHAR(36) NOT NULL,
    `taskId` CHAR(36) NOT NULL,
    `version` INTEGER NOT NULL,
    `status` ENUM('draft', 'in_review', 'approved', 'rejected', 'superseded') NOT NULL DEFAULT 'draft',
    `generatedBy` VARCHAR(20) NOT NULL,
    `engine` ENUM('ollama', 'gemini') NULL,
    `model` VARCHAR(120) NULL,
    `tokensUsed` INTEGER NULL,
    `summary` TEXT NULL,
    `feedbackNote` TEXT NULL,
    `rejectionReason` TEXT NULL,
    `approvedById` CHAR(36) NULL,
    `approvedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `TestPlan_taskId_version_key`(`taskId`, `version`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `TestCase` (
    `id` CHAR(36) NOT NULL,
    `planId` CHAR(36) NOT NULL,
    `position` INTEGER NOT NULL,
    `title` VARCHAR(255) NOT NULL,
    `objective` TEXT NULL,
    `expectedOutcome` TEXT NOT NULL,
    `isOptional` BOOLEAN NOT NULL DEFAULT false,

    UNIQUE INDEX `TestCase_planId_position_key`(`planId`, `position`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `TestStep` (
    `id` CHAR(36) NOT NULL,
    `caseId` CHAR(36) NOT NULL,
    `position` INTEGER NOT NULL,
    `action` TEXT NOT NULL,
    `validationType` ENUM('route_check', 'form_structure', 'auth_response', 'redirect', 'navigation', 'heading', 'content_rule', 'custom') NOT NULL,
    `target` JSON NULL,
    `expected` JSON NULL,

    UNIQUE INDEX `TestStep_caseId_position_key`(`caseId`, `position`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Run` (
    `id` CHAR(36) NOT NULL,
    `planId` CHAR(36) NOT NULL,
    `taskId` CHAR(36) NOT NULL,
    `runNumber` INTEGER NOT NULL,
    `idempotencyKey` VARCHAR(128) NULL,
    `trigger` ENUM('manual', 'rerun', 'schedule') NOT NULL DEFAULT 'manual',
    `status` ENUM('queued', 'running', 'passed', 'failed', 'error', 'cancelled') NOT NULL DEFAULT 'queued',
    `executor` VARCHAR(30) NOT NULL DEFAULT 'http',
    `startedAt` DATETIME(3) NULL,
    `finishedAt` DATETIME(3) NULL,
    `durationMs` INTEGER NULL,
    `triggeredById` CHAR(36) NOT NULL,

    UNIQUE INDEX `Run_idempotencyKey_key`(`idempotencyKey`),
    INDEX `Run_taskId_startedAt_idx`(`taskId`, `startedAt`),
    INDEX `Run_status_idx`(`status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `RunCaseResult` (
    `id` CHAR(36) NOT NULL,
    `runId` CHAR(36) NOT NULL,
    `caseId` CHAR(36) NOT NULL,
    `status` ENUM('passed', 'failed', 'skipped', 'error') NOT NULL,
    `durationMs` INTEGER NULL,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `StepLog` (
    `id` CHAR(36) NOT NULL,
    `runId` CHAR(36) NOT NULL,
    `caseId` CHAR(36) NOT NULL,
    `stepId` CHAR(36) NOT NULL,
    `status` ENUM('passed', 'failed', 'skipped', 'error') NOT NULL,
    `startedAt` DATETIME(3) NOT NULL,
    `endedAt` DATETIME(3) NOT NULL,
    `durationMs` INTEGER NOT NULL,
    `checkPerformed` TEXT NOT NULL,
    `requestSummary` JSON NULL,
    `responseSummary` JSON NULL,
    `errorCategory` VARCHAR(60) NULL,
    `errorMessage` TEXT NULL,

    INDEX `StepLog_runId_startedAt_idx`(`runId`, `startedAt`),
    INDEX `StepLog_status_idx`(`status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `QaNote` (
    `id` CHAR(36) NOT NULL,
    `stepLogId` CHAR(36) NOT NULL,
    `userId` CHAR(36) NOT NULL,
    `note` TEXT NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Report` (
    `id` CHAR(36) NOT NULL,
    `runId` CHAR(36) NOT NULL,
    `summary` JSON NOT NULL,
    `passRate` DOUBLE NOT NULL,
    `shareToken` VARCHAR(128) NULL,
    `shareExpiresAt` DATETIME(3) NULL,
    `pdfPath` VARCHAR(255) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `Report_runId_key`(`runId`),
    UNIQUE INDEX `Report_shareToken_key`(`shareToken`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `AuditLog` (
    `id` CHAR(36) NOT NULL,
    `userId` CHAR(36) NULL,
    `actorName` VARCHAR(120) NOT NULL,
    `actorRole` VARCHAR(30) NOT NULL,
    `action` VARCHAR(100) NOT NULL,
    `entityType` VARCHAR(60) NOT NULL,
    `entityId` VARCHAR(120) NOT NULL,
    `before` JSON NULL,
    `after` JSON NULL,
    `diffPreview` TEXT NULL,
    `ip` VARCHAR(45) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `AuditLog_entityType_entityId_createdAt_idx`(`entityType`, `entityId`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Notification` (
    `id` CHAR(36) NOT NULL,
    `userId` CHAR(36) NOT NULL,
    `type` VARCHAR(60) NOT NULL,
    `payload` JSON NOT NULL,
    `readAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `Notification_userId_readAt_idx`(`userId`, `readAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `Session` ADD CONSTRAINT `Session_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ApiToken` ADD CONSTRAINT `ApiToken_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Website` ADD CONSTRAINT `Website_createdById_fkey` FOREIGN KEY (`createdById`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `WebsiteConfig` ADD CONSTRAINT `WebsiteConfig_websiteId_fkey` FOREIGN KEY (`websiteId`) REFERENCES `Website`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `WebsiteRole` ADD CONSTRAINT `WebsiteRole_configId_fkey` FOREIGN KEY (`configId`) REFERENCES `WebsiteConfig`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `WebsiteModule` ADD CONSTRAINT `WebsiteModule_configId_fkey` FOREIGN KEY (`configId`) REFERENCES `WebsiteConfig`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `BusinessRule` ADD CONSTRAINT `BusinessRule_configId_fkey` FOREIGN KEY (`configId`) REFERENCES `WebsiteConfig`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Credential` ADD CONSTRAINT `Credential_websiteId_fkey` FOREIGN KEY (`websiteId`) REFERENCES `Website`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Credential` ADD CONSTRAINT `Credential_roleId_fkey` FOREIGN KEY (`roleId`) REFERENCES `WebsiteRole`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Task` ADD CONSTRAINT `Task_websiteId_fkey` FOREIGN KEY (`websiteId`) REFERENCES `Website`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Task` ADD CONSTRAINT `Task_createdById_fkey` FOREIGN KEY (`createdById`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `AiGeneration` ADD CONSTRAINT `AiGeneration_taskId_fkey` FOREIGN KEY (`taskId`) REFERENCES `Task`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `TestPlan` ADD CONSTRAINT `TestPlan_taskId_fkey` FOREIGN KEY (`taskId`) REFERENCES `Task`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `TestCase` ADD CONSTRAINT `TestCase_planId_fkey` FOREIGN KEY (`planId`) REFERENCES `TestPlan`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `TestStep` ADD CONSTRAINT `TestStep_caseId_fkey` FOREIGN KEY (`caseId`) REFERENCES `TestCase`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Run` ADD CONSTRAINT `Run_planId_fkey` FOREIGN KEY (`planId`) REFERENCES `TestPlan`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Run` ADD CONSTRAINT `Run_taskId_fkey` FOREIGN KEY (`taskId`) REFERENCES `Task`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Run` ADD CONSTRAINT `Run_triggeredById_fkey` FOREIGN KEY (`triggeredById`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `RunCaseResult` ADD CONSTRAINT `RunCaseResult_runId_fkey` FOREIGN KEY (`runId`) REFERENCES `Run`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `StepLog` ADD CONSTRAINT `StepLog_runId_fkey` FOREIGN KEY (`runId`) REFERENCES `Run`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `QaNote` ADD CONSTRAINT `QaNote_stepLogId_fkey` FOREIGN KEY (`stepLogId`) REFERENCES `StepLog`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Report` ADD CONSTRAINT `Report_runId_fkey` FOREIGN KEY (`runId`) REFERENCES `Run`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Notification` ADD CONSTRAINT `Notification_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
