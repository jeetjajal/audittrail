-- ============================================================================
-- AUDITTRAIL AI — MIGRATION 015 ROLLBACK
-- Version: 1.1.0
-- Status: PREPARED / UNAPPLIED
--
-- Scope:
--   Restores the exact pre-015 schema state:
--     1. Drops fk_root_causes_verification_evidence from public.root_causes.
--     2. Restores fk_five_whys_doc, fk_clusters_device, fk_clusters_capa, and
--        fk_reports_document to their original pre-015 full-tuple ON DELETE SET NULL
--        definitions (preserving all other constraints).
--   Note: Rollback restores schema behavior only, not previously deleted data.
-- ============================================================================

BEGIN;

-- 1. Fail-closed preconditions: abort if schema does not match expected post-015 state
DO $$
DECLARE
    v_post015_count INT;
BEGIN
    IF pg_catalog.to_regclass('public.root_causes') IS NULL
       OR pg_catalog.to_regclass('public.rca_five_whys') IS NULL
       OR pg_catalog.to_regclass('public.recurring_clusters') IS NULL
       OR pg_catalog.to_regclass('public.audit_reports') IS NULL
       OR pg_catalog.to_regclass('public.documents') IS NULL
       OR pg_catalog.to_regclass('public.medical_devices') IS NULL
       OR pg_catalog.to_regclass('public.capas') IS NULL THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Required tables for Migration 015 rollback are missing';
    END IF;

    SELECT count(*)
    INTO v_post015_count
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.connamespace
    WHERE n.nspname = 'public'
      AND c.contype = 'f'
      AND c.confdeltype = 'n'
      AND c.conname IN (
          'fk_root_causes_verification_evidence',
          'fk_five_whys_doc',
          'fk_clusters_device',
          'fk_clusters_capa',
          'fk_reports_document'
      );

    IF v_post015_count <> 5 THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Expected post-015 state (5 FKs), found %', v_post015_count;
    END IF;
END $$;

-- 2. Drop Migration 015 new constraint
ALTER TABLE public.root_causes
    DROP CONSTRAINT IF EXISTS fk_root_causes_verification_evidence;

-- 3. Restore original pre-015 full-tuple ON DELETE SET NULL definitions
ALTER TABLE public.rca_five_whys
    DROP CONSTRAINT IF EXISTS fk_five_whys_doc;

ALTER TABLE public.rca_five_whys
    ADD CONSTRAINT fk_five_whys_doc
    FOREIGN KEY (organization_id, evidence_document_id)
    REFERENCES public.documents (organization_id, id)
    ON DELETE SET NULL;

ALTER TABLE public.recurring_clusters
    DROP CONSTRAINT IF EXISTS fk_clusters_device;

ALTER TABLE public.recurring_clusters
    ADD CONSTRAINT fk_clusters_device
    FOREIGN KEY (organization_id, device_id)
    REFERENCES public.medical_devices (organization_id, id)
    ON DELETE SET NULL;

ALTER TABLE public.recurring_clusters
    DROP CONSTRAINT IF EXISTS fk_clusters_capa;

ALTER TABLE public.recurring_clusters
    ADD CONSTRAINT fk_clusters_capa
    FOREIGN KEY (organization_id, escalated_capa_id)
    REFERENCES public.capas (organization_id, id)
    ON DELETE SET NULL;

ALTER TABLE public.audit_reports
    DROP CONSTRAINT IF EXISTS fk_reports_document;

ALTER TABLE public.audit_reports
    ADD CONSTRAINT fk_reports_document
    FOREIGN KEY (organization_id, document_id)
    REFERENCES public.documents (organization_id, id)
    ON DELETE SET NULL;

-- 4. Fail-closed postflight verification of restored pre-015 state
DO $$
DECLARE
    v_restored_count INT;
BEGIN
    IF EXISTS (
        SELECT 1
        FROM pg_catalog.pg_constraint c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.connamespace
        WHERE n.nspname = 'public'
          AND c.conname = 'fk_root_causes_verification_evidence'
    ) THEN
        RAISE EXCEPTION 'POSTCHECK_FAILED: fk_root_causes_verification_evidence still exists after rollback';
    END IF;

    SELECT count(*)
    INTO v_restored_count
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.connamespace
    WHERE n.nspname = 'public'
      AND c.contype = 'f'
      AND c.convalidated = TRUE
      AND c.confdeltype = 'n'
      AND c.confdelsetcols IS NULL
      AND c.conname IN (
          'fk_five_whys_doc',
          'fk_clusters_device',
          'fk_clusters_capa',
          'fk_reports_document'
      );

    IF v_restored_count <> 4 THEN
        RAISE EXCEPTION 'POSTCHECK_FAILED: Expected 4 restored pre-015 full-tuple ON DELETE SET NULL FKs, found %', v_restored_count;
    END IF;
END $$;

COMMIT;
