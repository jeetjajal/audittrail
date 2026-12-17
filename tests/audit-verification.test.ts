import crypto from 'crypto';
import { dbPool, withTenantTransaction } from '../src/middleware/tenant-context';
import { AuditService } from '../src/services/audit-service';

describe('AUDITTRAIL AI — Live Audit Ledger Security & Integrity Verification Suite', () => {
  const tenantA = crypto.randomUUID();
  const tenantB = crypto.randomUUID();
  const userA = crypto.randomUUID();
  const userB = crypto.randomUUID();
  const roleA = crypto.randomUUID();
  const roleB = crypto.randomUUID();

  beforeAll(async () => {
    // 1. Provision Tenant A
    await withTenantTransaction(tenantA, async (client) => {
      await client.query(
        `INSERT INTO organizations (id, name, slug, atlassian_cloud_id, atlassian_installation_id, fda_establishment_id)
         VALUES ($1, 'Audit AuditCorp A', $2, $3, $4, 'FDA-AUD-0001')
         ON CONFLICT (id) DO NOTHING;`,
        [tenantA, `org-aud-a-${Date.now()}`, `cloud-aud-a-${Date.now()}`, `inst-aud-a-${Date.now()}`]
      );
      await client.query(
        `INSERT INTO users (id, organization_id, atlassian_account_id, email, full_name, job_title, is_active)
         VALUES ($1, $2, $3, 'auditor.a@audcorp.com', 'Auditor Alice', 'Lead Quality Auditor', TRUE)
         ON CONFLICT (id) DO NOTHING;`,
        [userA, tenantA, `acc-a-${Date.now()}`]
      );
      await client.query(
        `INSERT INTO roles (id, organization_id, code, name, description)
         VALUES ($1, $2, 'QA_APPROVER', 'QA Approver Role', 'Approver for verification')
         ON CONFLICT (organization_id, code) DO NOTHING;`,
        [roleA, tenantA]
      );
    });

    // 2. Provision Tenant B
    await withTenantTransaction(tenantB, async (client) => {
      await client.query(
        `INSERT INTO organizations (id, name, slug, atlassian_cloud_id, atlassian_installation_id, fda_establishment_id)
         VALUES ($1, 'Audit AuditCorp B', $2, $3, $4, 'FDA-AUD-0002')
         ON CONFLICT (id) DO NOTHING;`,
        [tenantB, `org-aud-b-${Date.now()}`, `cloud-aud-b-${Date.now()}`, `inst-aud-b-${Date.now()}`]
      );
      await client.query(
        `INSERT INTO users (id, organization_id, atlassian_account_id, email, full_name, job_title, is_active)
         VALUES ($1, $2, $3, 'auditor.b@audcorp.com', 'Auditor Bob', 'Lead Quality Auditor', TRUE)
         ON CONFLICT (id) DO NOTHING;`,
        [userB, tenantB, `acc-b-${Date.now()}`]
      );
    });
  });

  afterAll(async () => {
    await dbPool.end();
  });

  // Test 1: Event creation
  it('1. Event creation: creates audit event with atomic sequence number and trigger-generated hash', async () => {
    const testEntityId = crypto.randomUUID();
    const eventHash = await withTenantTransaction(tenantA, async (client) => {
      return AuditService.recordAuditEvent(client, {
        organizationId: tenantA,
        entityName: 'incidents',
        entityId: testEntityId,
        action: 'INSERT',
        actorId: userA,
        correlationId: 'corr-test-1',
        reasonForChange: 'Initial verification event creation',
        afterState: { status: 'DRAFT', severity: 'HIGH' },
      });
    });

    expect(eventHash).toBeDefined();
    expect(eventHash).toMatch(/^[a-f0-9]{64}$/);

    // Verify counter and row
    await withTenantTransaction(tenantA, async (client) => {
      const eventRes = await client.query(
        'SELECT * FROM audit_events WHERE organization_id = $1 AND entity_id = $2;',
        [tenantA, testEntityId]
      );
      expect(eventRes.rows.length).toBe(1);
      const row = eventRes.rows[0];
      expect(row.sequence_number).toBe('1');
      expect(row.previous_event_hash).toBe('0000000000000000000000000000000000000000000000000000000000000000');
      expect(row.event_hash).toBe(eventHash);

      const counterRes = await client.query(
        'SELECT current_sequence, last_event_hash FROM audit_sequence_counters WHERE organization_id = $1;',
        [tenantA]
      );
      expect(counterRes.rows[0].current_sequence).toBe('1');
      expect(counterRes.rows[0].last_event_hash).toBe(eventHash);
    });
  });

  // Test 2: Unauthorized modification
  it('2. Unauthorized modification: database trigger strictly prohibits UPDATE on audit_events', async () => {
    let errorCaught: any = null;
    await withTenantTransaction(tenantA, async (client) => {
      try {
        await client.query(
          `UPDATE audit_events SET reason_for_change = 'Malicious retroactive modification'
           WHERE organization_id = $1;`,
          [tenantA]
        );
      } catch (err) {
        errorCaught = err;
      }
    });

    // Migration 014 revokes UPDATE on public.audit_events from audittrail_app (SQLSTATE 42501),
    // blocking tampering at the privilege layer before trg_prohibit_audit_update_delete fires.
    // Trigger-specific REGULATORY_VIOLATION_21CFR11 behavior requires a separate owner-level test.
    expect(errorCaught).toBeDefined();
    expect(errorCaught.code).toBe('42501');
    expect(errorCaught.message).toContain('permission denied for table audit_events');
  });

  // Test 3: Unauthorized deletion
  it('3. Unauthorized deletion: database trigger & role privileges strictly prohibit DELETE on audit_events', async () => {
    let errorCaught: any = null;
    await withTenantTransaction(tenantA, async (client) => {
      try {
        await client.query('DELETE FROM audit_events WHERE organization_id = $1;', [tenantA]);
      } catch (err) {
        errorCaught = err;
      }
    });

    expect(errorCaught).toBeDefined();
    // Either permission denied (REVOKE DELETE) or trigger exception
    const isPermissionOrTrigger =
      errorCaught.message.includes('REGULATORY_VIOLATION_21CFR11') ||
      errorCaught.message.includes('permission denied for table audit_events');
    expect(isPermissionOrTrigger).toBe(true);
  });

  // Test 4: Hash tampering detection
  it('4. Hash tampering: verifyTenantChain detects corrupted payloads or tampered hashes', async () => {
    // Add second event to tenant A
    const entityId2 = crypto.randomUUID();
    await withTenantTransaction(tenantA, async (client) => {
      await AuditService.recordAuditEvent(client, {
        organizationId: tenantA,
        entityName: 'incidents',
        entityId: entityId2,
        action: 'UPDATE',
        actorId: userA,
        reasonForChange: 'Second event for chain verification',
        afterState: { status: 'UNDER_INVESTIGATION' },
      });
    });

    // Valid chain verification
    await withTenantTransaction(tenantA, async (client) => {
      const validRes = await AuditService.verifyTenantChain(client, tenantA, 1, 2);
      expect(validRes.isValid).toBe(true);
      expect(validRes.totalEventsVerified).toBe(2);
      expect(validRes.failureReason).toBeUndefined();
    });

    // Mock client simulating database tampering
    const mockClientWithTamper: any = {
      query: jest.fn().mockImplementation(async () => {
        return {
          rows: [
            {
              sequence_number: '1',
              previous_event_hash: '0000000000000000000000000000000000000000000000000000000000000000',
              event_hash: 'abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890',
              entity_name: 'incidents',
              entity_id: 'i111',
              action: 'INSERT',
              actor_id: userA,
              canonical_before: '{}',
              canonical_after: '{"status":"DRAFT"}',
              reason_for_change: 'Intake',
              created_at_iso: '2026-10-18T14:00:00.000000Z',
            },
            {
              sequence_number: '2',
              previous_event_hash: 'abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890',
              event_hash: '1111111111111111111111111111111111111111111111111111111111111111', // Tampered!
              entity_name: 'incidents',
              entity_id: 'i111',
              action: 'UPDATE',
              actor_id: userA,
              canonical_before: '{"status":"DRAFT"}',
              canonical_after: '{"status":"CLOSED"}',
              reason_for_change: 'Unauthorized modification',
              created_at_iso: '2026-10-18T14:30:00.000000Z',
            },
          ],
        };
      }),
    };

    const tamperedRes = await AuditService.verifyTenantChain(mockClientWithTamper, tenantA, 1, 2);
    expect(tamperedRes.isValid).toBe(false);
    expect(tamperedRes.failureReason).toContain('TAMPER_DETECTED');
  });

  // Test 5: Missing events detection
  it('5. Missing events: verifyTenantChain detects missing sequence gaps', async () => {
    const seq1 = {
      sequence_number: '1',
      previous_event_hash: '0000000000000000000000000000000000000000000000000000000000000000',
      entity_name: 'incidents',
      entity_id: 'i111',
      action: 'INSERT',
      actor_id: userA,
      canonical_before: '{}',
      canonical_after: '{"status":"DRAFT"}',
      reason_for_change: 'Intake',
      created_at_iso: '2026-10-18T14:00:00.000000Z',
    };
    const seq1Payload = `${seq1.previous_event_hash}|${seq1.sequence_number}|${tenantA}|${seq1.entity_name}|${seq1.entity_id}|${seq1.action}|${seq1.actor_id}|${seq1.canonical_before}|${seq1.canonical_after}|${seq1.reason_for_change}|${seq1.created_at_iso}`;
    const seq1Hash = crypto.createHash('sha256').update(seq1Payload).digest('hex');

    const mockClientWithGap: any = {
      query: jest.fn().mockImplementation(async () => {
        return {
          rows: [
            {
              ...seq1,
              event_hash: seq1Hash,
            },
            // Sequence 2 is missing! Sequence 3 follows
            {
              sequence_number: '3',
              previous_event_hash: 'hash2',
              event_hash: 'hash3',
              entity_name: 'incidents',
              entity_id: 'i111',
              action: 'STATUS_CHANGE',
              actor_id: userA,
              canonical_before: '{}',
              canonical_after: '{"status":"CLOSED"}',
              reason_for_change: 'Skip',
              created_at_iso: '2026-10-18T14:45:00.000000Z',
            },
          ],
        };
      }),
    };

    const gapRes = await AuditService.verifyTenantChain(mockClientWithGap, tenantA, 1, 3);
    expect(gapRes.isValid).toBe(false);
    expect(gapRes.brokenSequenceNumber).toBe(2);
    expect(gapRes.failureReason).toContain('SEQUENCE_GAP_DETECTED');
  });

  // Test 6: Concurrent events
  it('6. Concurrent events: concurrent transactions correctly serialize sequence counter without gaps or race conditions', async () => {
    const concurrentTenant = crypto.randomUUID();
    const concurrentUser = crypto.randomUUID();

    await withTenantTransaction(concurrentTenant, async (client) => {
      await client.query(
        `INSERT INTO organizations (id, name, slug, atlassian_cloud_id, atlassian_installation_id)
         VALUES ($1, 'Concurrent Test Org', $2, $3, $4);`,
        [concurrentTenant, `org-concur-${Date.now()}`, `cloud-concur-${Date.now()}`, `inst-concur-${Date.now()}`]
      );
      await client.query(
        `INSERT INTO users (id, organization_id, atlassian_account_id, email, full_name, is_active)
         VALUES ($1, $2, $3, 'concur.user@test.com', 'Concurrent User', TRUE);`,
        [concurrentUser, concurrentTenant, `acc-concur-${Date.now()}`]
      );
    });

    const CONCURRENCY_COUNT = 8;
    const promises = Array.from({ length: CONCURRENCY_COUNT }).map((_, idx) => {
      return withTenantTransaction(concurrentTenant, async (client) => {
        return AuditService.recordAuditEvent(client, {
          organizationId: concurrentTenant,
          entityName: 'incidents',
          entityId: crypto.randomUUID(),
          action: 'INSERT',
          actorId: concurrentUser,
          reasonForChange: `Concurrent event ${idx + 1}`,
          afterState: { index: idx },
        });
      });
    });

    const hashes = await Promise.all(promises);
    expect(hashes.length).toBe(CONCURRENCY_COUNT);

    // Verify all sequence numbers from 1 to CONCURRENCY_COUNT exist with unbroken chain
    await withTenantTransaction(concurrentTenant, async (client) => {
      const res = await client.query(
        `SELECT sequence_number, event_hash, previous_event_hash
         FROM audit_events
         WHERE organization_id = $1
         ORDER BY sequence_number ASC;`,
        [concurrentTenant]
      );

      expect(res.rows.length).toBe(CONCURRENCY_COUNT);
      const sequences = res.rows.map((r) => Number(r.sequence_number));
      expect(sequences).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

      // Complete cryptographic verification over the concurrent set
      const verification = await AuditService.verifyTenantChain(client, concurrentTenant, 1, CONCURRENCY_COUNT);
      expect(verification.isValid).toBe(true);
      expect(verification.totalEventsVerified).toBe(CONCURRENCY_COUNT);
    });
  });

  // Test 7: Cross-tenant access
  it('7. Cross-tenant access: PostgreSQL RLS prevents cross-tenant SELECT and cross-tenant INSERT on audit_events', async () => {
    // Under Tenant B session context, attempting to SELECT Tenant A audit events
    await withTenantTransaction(tenantB, async (client) => {
      const resA = await client.query(
        'SELECT * FROM audit_events WHERE organization_id = $1;',
        [tenantA]
      );
      // RLS filters out rows of tenant A
      expect(resA.rows.length).toBe(0);

      // Attempting to cross-insert into Tenant A's ledger while in Tenant B's session context
      let crossInsertError: any = null;
      try {
        await client.query(
          `INSERT INTO audit_events (
            organization_id, entity_name, entity_id, action, actor_id, reason_for_change
          ) VALUES ($1, 'incidents', $2, 'INSERT', $3, 'Cross-tenant illegal insertion');`,
          [tenantA, crypto.randomUUID(), userA]
        );
      } catch (err) {
        crossInsertError = err;
      }

      expect(crossInsertError).toBeDefined();
      expect(crossInsertError.message).toContain('violates row-level security policy');
    });
  });

  // Test 8: Failed transaction behavior
  it('8. Failed transaction behavior: aborted transactions roll back audit events and do not advance counter', async () => {
    let initialSeq = 0;
    await withTenantTransaction(tenantA, async (client) => {
      const res = await client.query(
        'SELECT current_sequence FROM audit_sequence_counters WHERE organization_id = $1;',
        [tenantA]
      );
      initialSeq = Number(res.rows[0].current_sequence);
    });

    // Deliberately fail inside withTenantTransaction
    let txError: any = null;
    try {
      await withTenantTransaction(tenantA, async (client) => {
        await AuditService.recordAuditEvent(client, {
          organizationId: tenantA,
          entityName: 'incidents',
          entityId: crypto.randomUUID(),
          action: 'INSERT',
          actorId: userA,
          reasonForChange: 'This should be rolled back',
        });
        throw new Error('SIMULATED_BUSINESS_TRANSACTION_FAILURE');
      });
    } catch (err: any) {
      txError = err;
    }

    expect(txError).toBeDefined();
    expect(txError.message).toBe('SIMULATED_BUSINESS_TRANSACTION_FAILURE');

    // Confirm counter was NOT incremented and event was NOT committed
    await withTenantTransaction(tenantA, async (client) => {
      const res = await client.query(
        'SELECT current_sequence FROM audit_sequence_counters WHERE organization_id = $1;',
        [tenantA]
      );
      expect(Number(res.rows[0].current_sequence)).toBe(initialSeq);

      const eventsCount = await client.query(
        'SELECT count(*) FROM audit_events WHERE organization_id = $1 AND reason_for_change = $2;',
        [tenantA, 'This should be rolled back']
      );
      expect(Number(eventsCount.rows[0].count)).toBe(0);
    });
  });

  // Test 9: Evidence-to-audit traceability
  it('9. Evidence-to-audit traceability: document upload and electronic signatures record traceable audit entries', async () => {
    const docId = crypto.randomUUID();
    const docVersionId = crypto.randomUUID();
    const docSha256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
    const sigId = crypto.randomUUID();
    const incidentId = crypto.randomUUID();

    await withTenantTransaction(tenantA, async (client) => {
      // 1. Create parent incident
      await client.query(
        `INSERT INTO incidents (
          id, organization_id, incident_number, title, description, source, severity, status,
          reported_by_id, occurrence_date, patient_impact_level
        ) VALUES ($1, $2, 'INC-AUD-009', 'Traceability Verification Incident', 'Test Description',
                  'INTERNAL_AUDIT', 'CRITICAL', 'SUBMITTED', $3, CURRENT_TIMESTAMP, 'NO_PATIENT_IMPACT');`,
        [incidentId, tenantA, userA]
      );

      // 2. Insert document & version
      await client.query(
        `INSERT INTO documents (
          id, organization_id, document_code, title, classification, current_version_number, is_locked
        ) VALUES ($1, $2, 'DOC-AUD-001', 'Validation Protocol', 'EVIDENCE', 1, TRUE);`,
        [docId, tenantA]
      );

      await client.query(
        `INSERT INTO document_versions (
          id, organization_id, document_id, version_number, file_name, storage_s3_uri,
          sha256_checksum, mime_type, file_size_bytes, retention_expiration_date, uploaded_by_id
        ) VALUES ($1, $2, $3, 1, 'validation_protocol.pdf', 's3://audittrail-worm/doc1.pdf',
                  $4, 'application/pdf', 1024, CURRENT_DATE + INTERVAL '5 years', $5);`,
        [docVersionId, tenantA, docId, docSha256, userA]
      );

      await client.query(
        `UPDATE documents SET current_version_id = $1 WHERE organization_id = $2 AND id = $3;`,
        [docVersionId, tenantA, docId]
      );

      await AuditService.recordAuditEvent(client, {
        organizationId: tenantA,
        entityName: 'documents',
        entityId: docId,
        action: 'INSERT',
        actorId: userA,
        reasonForChange: 'Controlled evidence document registration with SHA-256',
        afterState: { documentCode: 'DOC-AUD-001', sha256Checksum: docSha256, version: 1 },
      });

      // 3. Insert approval workflow, step, and electronic signature
      const wfId = crypto.randomUUID();
      const stepId = crypto.randomUUID();
      await client.query(
        `INSERT INTO approval_workflows (id, organization_id, entity_type, entity_id, workflow_type, status)
         VALUES ($1, $2, 'INCIDENT', $3, 'NC_DISPOSITION', 'IN_PROGRESS');`,
        [wfId, tenantA, incidentId]
      );
      await client.query(
        `INSERT INTO approval_steps (id, organization_id, workflow_id, step_order, step_name, required_role_id, status)
         VALUES ($1, $2, $3, 1, 'QA Disposition Approval', $4, 'COMPLETED');`,
        [stepId, tenantA, wfId, roleA]
      );

      await client.query(
        `INSERT INTO electronic_signatures (
          id, organization_id, approval_step_id, signer_id, signer_name_snapshot,
          signer_title_snapshot, meaning_of_signature, reauth_mechanism, ip_address,
          record_digest_sha256, signature_manifest_hash
        ) VALUES ($1, $2, $3, $4, 'Auditor Alice', 'Lead Quality Auditor', 'APPROVED',
                  'ATLASSIAN_REAUTH_JWT', '127.0.0.1', $5, $5);`,
        [sigId, tenantA, stepId, userA, docSha256]
      );

      await AuditService.recordAuditEvent(client, {
        organizationId: tenantA,
        entityName: 'electronic_signatures',
        entityId: sigId,
        action: 'APPROVE',
        actorId: userA,
        reasonForChange: '21 CFR Part 11 Electronic Signature execution',
        afterState: {
          signatureId: sigId,
          stepId: stepId,
          meaning: 'APPROVAL',
          signerId: userA,
          certificateFingerprint: 'FINGERPRINT_SHA256_CERT',
        },
      });
    });

    // Verify traceability in audit ledger
    await withTenantTransaction(tenantA, async (client) => {
      const res = await client.query(
        `SELECT entity_name, entity_id, action, after_state, actor_id
         FROM audit_events
         WHERE organization_id = $1 AND entity_id IN ($2, $3)
         ORDER BY sequence_number ASC;`,
        [tenantA, docId, sigId]
      );

      expect(res.rows.length).toBe(2);
      expect(res.rows[0].entity_name).toBe('documents');
      expect(res.rows[0].after_state.sha256Checksum).toBe(docSha256);
      expect(res.rows[1].entity_name).toBe('electronic_signatures');
      expect(res.rows[1].action).toBe('APPROVE');
      expect(res.rows[1].actor_id).toBe(userA);
    });
  });
});
