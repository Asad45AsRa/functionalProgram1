-- Admin console records: one generic table for the operational pages that have no table of their own
-- (tickets, announcements, email templates and log, coupons, competitions, approvals, notes, KYC cases, demo accounts,
-- alert rules and history, error events, webhook logs, incidents, backups, ledger runs, console settings, audit seals).
CREATE TABLE "AdminRecord" (
  "id"        UUID         NOT NULL DEFAULT gen_random_uuid(),
  "resource"  TEXT         NOT NULL,
  "ref"       TEXT         NOT NULL,
  "status"    TEXT         NOT NULL DEFAULT '',
  "data"      JSONB        NOT NULL DEFAULT '{}',
  "version"   INTEGER      NOT NULL DEFAULT 1,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "AdminRecord_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "AdminRecord_resource_ref_key" ON "AdminRecord"("resource", "ref");
CREATE INDEX "AdminRecord_resource_status_idx" ON "AdminRecord"("resource", "status");
CREATE INDEX "AdminRecord_resource_createdAt_idx" ON "AdminRecord"("resource", "createdAt");