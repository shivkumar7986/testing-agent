-- MySQL 8.0+ Immutability Triggers for AuditLog, StepLog, and Run
-- Apply after tables are created:
--   npx prisma migrate dev --create-only --name immutability_triggers
--   (copy this file into the generated migration.sql and run: npx prisma migrate dev)
-- Or execute directly:
--   npx prisma db execute --file=packages/db/prisma/triggers.sql --schema=packages/db/prisma/schema.prisma

-- 1. AuditLog: strictly append-only (no UPDATE or DELETE)
DROP TRIGGER IF EXISTS trg_audit_log_no_update;
CREATE TRIGGER trg_audit_log_no_update
BEFORE UPDATE ON `AuditLog`
FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000'
    SET MESSAGE_TEXT = 'AuditLog is append-only and cannot be updated';
END;

DROP TRIGGER IF EXISTS trg_audit_log_no_delete;
CREATE TRIGGER trg_audit_log_no_delete
BEFORE DELETE ON `AuditLog`
FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000'
    SET MESSAGE_TEXT = 'AuditLog is append-only and cannot be deleted';
END;

-- 2. StepLog: immutable except retention cleanup nullifying requestSummary / responseSummary
DROP TRIGGER IF EXISTS trg_step_log_no_update;
CREATE TRIGGER trg_step_log_no_update
BEFORE UPDATE ON `StepLog`
FOR EACH ROW
BEGIN
  IF NOT (
    NEW.id = OLD.id
    AND NEW.runId = OLD.runId
    AND NEW.caseId = OLD.caseId
    AND NEW.stepId = OLD.stepId
    AND NEW.status = OLD.status
    AND NEW.startedAt = OLD.startedAt
    AND NEW.endedAt = OLD.endedAt
    AND NEW.durationMs = OLD.durationMs
    AND NEW.checkPerformed = OLD.checkPerformed
    AND (NEW.errorCategory <=> OLD.errorCategory)
    AND (NEW.errorMessage <=> OLD.errorMessage)
    AND NEW.requestSummary IS NULL
    AND NEW.responseSummary IS NULL
  ) THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'StepLog is immutable (only retention cleanup may clear request/response summaries)';
  END IF;
END;

DROP TRIGGER IF EXISTS trg_step_log_no_delete;
CREATE TRIGGER trg_step_log_no_delete
BEFORE DELETE ON `StepLog`
FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000'
    SET MESSAGE_TEXT = 'StepLog records are immutable and cannot be deleted';
END;

-- 3. Run: immutable once finishedAt is set (cannot update or delete finished runs)
DROP TRIGGER IF EXISTS trg_run_immutable_after_finish;
CREATE TRIGGER trg_run_immutable_after_finish
BEFORE UPDATE ON `Run`
FOR EACH ROW
BEGIN
  IF OLD.finishedAt IS NOT NULL THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'Finished Run records are immutable';
  END IF;
END;

DROP TRIGGER IF EXISTS trg_run_no_delete;
CREATE TRIGGER trg_run_no_delete
BEFORE DELETE ON `Run`
FOR EACH ROW
BEGIN
  IF OLD.finishedAt IS NOT NULL THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'Finished Run records cannot be deleted';
  END IF;
END;

