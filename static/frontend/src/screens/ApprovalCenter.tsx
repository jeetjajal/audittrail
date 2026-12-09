import React, { useCallback, useEffect, useState } from 'react';
import { ScreenId, useAppContext } from '../context/AppContext';
import { ApiClient } from '../services/api';
import { COLORS, TYPOGRAPHY } from '../styles/theme';
import { ApprovalStep } from '../types';
import {
  DataTable,
  ErrorState,
  LoadingState,
  Modal,
  PageHeader,
  PermissionGuard,
  StatusBadge,
} from '../components/Common';
import { IconFileSignature, IconRefresh, IconShieldCheck } from '../components/Icons';
import { Part11SignatureModal } from '../components/Part11SignatureModal';

interface ApprovalCenterProps {
  onNavigate: (screen: ScreenId, entityId?: string) => void;
}

export const ApprovalCenter: React.FC<ApprovalCenterProps> = ({ onNavigate }) => {
  const { refreshShellData, pushToast } = useAppContext();

  const [pendingSteps, setPendingSteps] = useState<ApprovalStep[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [signingStep, setSigningStep] = useState<ApprovalStep | null>(null);
  const [workflowDetails, setWorkflowDetails] = useState<any | null>(null);

  const loadPending = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await ApiClient.getPendingApprovals();
      setPendingSteps(res.items || []);
    } catch (err) {
      setError((err as Error).message || 'Failed to load pending approvals.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadPending();
  }, [loadPending]);

  const handleInspectWorkflow = async (workflowId: string) => {
    try {
      const details = await ApiClient.getApprovalWorkflow(workflowId);
      setWorkflowDetails(details);
    } catch (err) {
      pushToast({ type: 'error', title: 'Workflow Load Failed', message: (err as Error).message });
    }
  };

  return (
    <div>
      <PageHeader
        title="Approval Center (21 CFR Part 11)"
        subtitle="Multi-stage regulatory authorizations with re-authentication, meaning binding, and cryptographic signature manifests."
        breadcrumbs={[{ label: 'Corrective Actions & Evidence' }, { label: 'Part 11 Approvals' }]}
        actions={
          <button type="button" className="at-btn at-btn-secondary" onClick={loadPending}>
            <IconRefresh size={14} />
            <span>Refresh Queue</span>
          </button>
        }
      />

      <div
        className="at-card"
        style={{
          padding: '14px 18px',
          marginBottom: '18px',
          backgroundColor: COLORS.primarySoft,
          borderColor: '#BFDBFE',
          display: 'flex',
          alignItems: 'center',
          gap: '10px',
        }}
      >
        <IconShieldCheck size={18} color={COLORS.primary} />
        <span style={{ fontSize: '13px', color: '#1E3A8A' }}>
          <strong>21 CFR Part 11 (§ 11.50 & § 11.200):</strong> Every electronic signature binds signer identity, timestamp,
          meaning of signature, and record SHA-256 digest on the backend.
        </span>
      </div>

      {error && (
        <div style={{ marginBottom: '16px' }}>
          <ErrorState message={error} onRetry={loadPending} />
        </div>
      )}

      {loading ? (
        <LoadingState message="Loading pending electronic signature queue..." />
      ) : (
        <div className="at-card" style={{ overflow: 'hidden' }}>
          <DataTable
            keyExtractor={(row) => row.step_id}
            rows={pendingSteps}
            emptyTitle="No pending 21 CFR Part 11 signatures"
            emptyDescription="All active approval workflow stages have been completed or dispositioned."
            columns={[
              {
                key: 'step',
                header: 'Approval Stage',
                render: (row) => (
                  <div>
                    <div style={{ fontWeight: 600 }}>{row.step_name}</div>
                    <div style={{ fontSize: '11.5px', color: COLORS.textSecondary }}>
                      Stage {row.step_order} • {row.workflow_type.replace(/_/g, ' ')}
                    </div>
                  </div>
                ),
              },
              {
                key: 'entity',
                header: 'Target Record',
                render: (row) => (
                  <button
                    type="button"
                    onClick={() => {
                      if (row.entity_type === 'CAPA') onNavigate('capa-actions', row.entity_id);
                      else if (row.entity_type === 'INCIDENT') onNavigate('incident-details', row.entity_id);
                    }}
                    style={{
                      background: 'none',
                      border: 'none',
                      padding: 0,
                      color: COLORS.primary,
                      fontWeight: 600,
                      cursor: 'pointer',
                    }}
                  >
                    {row.entity_type} #{row.entity_id.slice(0, 8)}
                  </button>
                ),
              },
              {
                key: 'role',
                header: 'Required Authority',
                render: (row) => <StatusBadge status={row.required_role_name} />,
              },
              {
                key: 'status',
                header: 'Status',
                render: (row) => <StatusBadge status={row.step_status} />,
              },
              {
                key: 'actions',
                header: 'Actions',
                render: (row) => (
                  <div style={{ display: 'flex', gap: '8px' }}>
                    <button
                      type="button"
                      className="at-btn at-btn-secondary"
                      style={{ padding: '5px 10px', fontSize: '12px' }}
                      onClick={() => handleInspectWorkflow(row.workflow_id)}
                    >
                      Workflow
                    </button>
                    <PermissionGuard>
                      <button
                        type="button"
                        className="at-btn at-btn-primary"
                        style={{ padding: '5px 12px', fontSize: '12px' }}
                        onClick={() => setSigningStep(row)}
                      >
                        <IconFileSignature size={13} />
                        <span>Sign (Part 11)</span>
                      </button>
                    </PermissionGuard>
                  </div>
                ),
              },
            ]}
          />
        </div>
      )}

      {signingStep && (
        <Part11SignatureModal
          isOpen={Boolean(signingStep)}
          stepId={signingStep.step_id}
          recordLabel={`${signingStep.entity_type} #${signingStep.entity_id.slice(0, 8)} — ${signingStep.step_name}`}
          requiredRoleName={signingStep.required_role_name}
          onClose={() => setSigningStep(null)}
          onSuccess={() => {
            setSigningStep(null);
            loadPending();
            refreshShellData();
          }}
        />
      )}

      <Modal
        isOpen={Boolean(workflowDetails)}
        title="Approval Workflow Progression"
        onClose={() => setWorkflowDetails(null)}
        width="600px"
      >
        {workflowDetails && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '10px', padding: '12px', borderRadius: '8px', backgroundColor: COLORS.surfaceMuted }}>
              <div>
                <div style={TYPOGRAPHY.metadata}>Workflow Type</div>
                <div style={{ fontWeight: 600 }}>{workflowDetails.workflow_type}</div>
              </div>
              <div>
                <div style={TYPOGRAPHY.metadata}>Status</div>
                <StatusBadge status={workflowDetails.status} />
              </div>
            </div>
            {(workflowDetails.steps || []).map((s: any) => (
              <div key={s.id} style={{ padding: '12px', borderRadius: '8px', border: `1px solid ${COLORS.border}` }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <strong>Stage {s.step_order}: {s.step_name}</strong>
                  <StatusBadge status={s.status} />
                </div>
                {s.signer_name_snapshot && (
                  <div className="at-mono" style={{ fontSize: '11.5px', color: COLORS.success, marginTop: '6px' }}>
                    Signed by {s.signer_name_snapshot} ({s.meaning_of_signature}) • Manifest: {(s.signature_manifest_hash || '').slice(0, 20)}...
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </Modal>
    </div>
  );
};
