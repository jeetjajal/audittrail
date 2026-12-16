-- ============================================================================
-- AUDITTRAIL AI — MIGRATION 014 ROLLBACK
-- Version: 1.2.0
-- Status: PREPARED / UNAPPLIED
-- ============================================================================

BEGIN;

DROP INDEX IF EXISTS public.idx_sig_reauth_active_expiry;

-- Restore prior fn_audit_chain_trigger() definition without AT TIME ZONE 'UTC'
-- while preserving SECURITY DEFINER and fixed search_path.
CREATE OR REPLACE FUNCTION public.fn_audit_chain_trigger()
RETURNS TRIGGER AS $$
DECLARE
    v_seq BIGINT;
    v_prev_hash CHAR(64);
    v_canonical_before TEXT;
    v_canonical_after TEXT;
    v_payload TEXT;
BEGIN
    INSERT INTO public.audit_sequence_counters (organization_id, current_sequence, last_event_hash)
    VALUES (NEW.organization_id, 0, pg_catalog.repeat('0', 64))
    ON CONFLICT (organization_id) DO NOTHING;

    SELECT current_sequence, last_event_hash
    INTO v_seq, v_prev_hash
    FROM public.audit_sequence_counters
    WHERE organization_id = NEW.organization_id
    FOR UPDATE;

    v_seq := v_seq + 1;
    NEW.sequence_number := v_seq;
    NEW.previous_event_hash := v_prev_hash;

    IF NEW.created_at IS NULL THEN
        NEW.created_at := CURRENT_TIMESTAMP;
    END IF;

    v_canonical_before := COALESCE(public.fn_canonical_json_text(NEW.before_state), '{}');
    v_canonical_after := COALESCE(public.fn_canonical_json_text(NEW.after_state), '{}');

    v_payload := NEW.previous_event_hash || '|' ||
                 NEW.sequence_number::TEXT || '|' ||
                 NEW.organization_id::TEXT || '|' ||
                 NEW.entity_name || '|' ||
                 NEW.entity_id::TEXT || '|' ||
                 NEW.action || '|' ||
                 COALESCE(NEW.actor_id::TEXT, 'SYSTEM') || '|' ||
                 v_canonical_before || '|' ||
                 v_canonical_after || '|' ||
                 COALESCE(NEW.reason_for_change, '') || '|' ||
                 pg_catalog.to_char(NEW.created_at, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"');

    NEW.event_hash := pg_catalog.encode(
        pg_catalog.sha256(pg_catalog.convert_to(v_payload, 'UTF8')),
        'hex'
    );

    UPDATE public.audit_sequence_counters
    SET current_sequence = v_seq,
        last_event_hash = NEW.event_hash,
        updated_at = CURRENT_TIMESTAMP
    WHERE organization_id = NEW.organization_id;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp;

REVOKE ALL ON FUNCTION public.fn_audit_chain_trigger() FROM PUBLIC, audittrail_app, audittrail_readonly_auditor;

COMMIT;
