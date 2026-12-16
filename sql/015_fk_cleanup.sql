-- ============================================================================
-- AUDITTRAIL AI — MIGRATION 015: COMPOSITE FOREIGN KEY & ON DELETE SET NULL HARDENING
-- Version: 1.0.0
-- Status: PREPARED / UNAPPLIED (Requires explicit DBA approval before execution)
--
-- Scope (F-P2-11):
--   1. Add missing tenant-scoped FK on public.root_causes(organization_id, verification_evidence_id)
--      referencing public.documents(organization_id, id) using PostgreSQL 15+ column-level
--      ON DELETE SET NULL (verification_evidence_id) + NOT VALID / VALIDATE CONSTRAINT.
--   2. Replace full-tuple ON DELETE SET NULL on composite tenant FKs in:
--      - public.rca_five_whys (fk_five_whys_doc)
--      - public.recurring_clusters (fk_clusters_device, fk_clusters_capa)
--      - public.audit_reports (fk_reports_document)
--      with column-specific ON DELETE SET NULL (<nullable_fk_column>) so deleting a parent
--      record never attempts to set NOT NULL organization_id to NULL.
-- ============================================================================

BEGIN;

-- 1. Fail-closed preflight checks
DO $$
BEGIN
    IF pg_catalog.to_regclass('public.root_causes') IS NULL
       OR pg_catalog.to_regclass('public.documents') IS NULL
       OR pg_catalog.to_regclass('public.rca_five_whys') IS NULL
       OR pg_catalog.to_regclass('public.recurring_clusters') IS NULL
       OR pg_catalog.to_regclass('public.audit_reports') IS NULL THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Required tables for Migration 015 are missing';
    END IF;

    IF pg_catalog.current_setting('server_version_num')::INT < 150000 THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: PostgreSQL 15+ required for column-specific ON DELETE SET NULL';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM public.root_causes rc
        WHERE rc.verification_evidence_id IS NOT NULL
          AND NOT EXISTS (
              SELECT 1
              FROM public.documents d
              WHERE d.organization_id = rc.organization_id
                AND d.id = rc.verification_evidence_id
          )
    ) THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Orphaned root_causes.verification_evidence_id references detected';
    END IF;
END $$;

-- 2. Add missing composite FK on root_causes.verification_evidence_id safely
ALTER TABLE public.root_causes
    DROP CONSTRAINT IF EXISTS fk_root_causes_verification_evidence;

ALTER TABLE public.root_causes
    ADD CONSTRAINT fk_root_causes_verification_evidence
    FOREIGN KEY (organization_id, verification_evidence_id)
    REFERENCES public.documents (organization_id, id)
    ON DELETE SET NULL (verification_evidence_id)
    NOT VALID;

ALTER TABLE public.root_causes
    VALIDATE CONSTRAINT fk_root_causes_verification_evidence;

-- 3. Replace composite ON DELETE SET NULL constraints with column-specific SET NULL
ALTER TABLE public.rca_five_whys
    DROP CONSTRAINT fk_five_whys_doc;

ALTER TABLE public.rca_five_whys
    ADD CONSTRAINT fk_five_whys_doc
    FOREIGN KEY (organization_id, evidence_document_id)
    REFERENCES public.documents (organization_id, id)
    ON DELETE SET NULL (evidence_document_id);

ALTER TABLE public.recurring_clusters
    DROP CONSTRAINT fk_clusters_device;

ALTER TABLE public.recurring_clusters
    ADD CONSTRAINT fk_clusters_device
    FOREIGN KEY (organization_id, device_id)
    REFERENCES public.medical_devices (organization_id, id)
    ON DELETE SET NULL (device_id);

ALTER TABLE public.recurring_clusters
    DROP CONSTRAINT fk_clusters_capa;

ALTER TABLE public.recurring_clusters
    ADD CONSTRAINT fk_clusters_capa
    FOREIGN KEY (organization_id, escalated_capa_id)
    REFERENCES public.capas (organization_id, id)
    ON DELETE SET NULL (escalated_capa_id);

ALTER TABLE public.audit_reports
    DROP CONSTRAINT fk_reports_document;

ALTER TABLE public.audit_reports
    ADD CONSTRAINT fk_reports_document
    FOREIGN KEY (organization_id, document_id)
    REFERENCES public.documents (organization_id, id)
    ON DELETE SET NULL (document_id);

-- 4. Fail-closed postflight verification
DO $$
DECLARE
    v_missing_count INT;
BEGIN
    SELECT count(*)
    INTO v_missing_count
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.connamespace
    WHERE n.nspname = 'public'
      AND c.contype = 'f'
      AND c.convalidated = TRUE
      AND c.confdeltype = 'n'
      AND c.conname IN (
          'fk_root_causes_verification_evidence',
          'fk_five_whys_doc',
          'fk_clusters_device',
          'fk_clusters_capa',
          'fk_reports_document'
      );

    IF v_missing_count <> 5 THEN
        RAISE EXCEPTION 'POSTCHECK_FAILED: Expected 5 validated ON DELETE SET NULL FKs, found %', v_missing_count;
    END IF;
END $$;

COMMIT;
