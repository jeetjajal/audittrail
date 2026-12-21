import React, { useCallback, useEffect, useState } from 'react';
import { ScreenId, useAppContext } from '../context/AppContext';
import { ApiClient } from '../services/api';
import { COLORS, TYPOGRAPHY } from '../styles/theme';
import { Incident, IncidentStatus } from '../types';
import {
  ActivityTimeline,
  ErrorState,
  LoadingState,
  Modal,
  PageHeader,
  PermissionGuard,
  SeverityBadge,
  StatusBadge,
} from '../components/Common';
import { IconGitBranch, IconSparkles } from '../components/Icons';

interface IncidentDetailsProps {
  incidentId: string;
  onNavigate: (screen: ScreenId, entityId?: string) => void;
}

const ALL_STATUSES: IncidentStatus[] = [
  'DRAFT',
  'SUBMITTED',
  'TRIAGED',
  'CONTAINMENT_ACTIVE',
  'INVESTIGATING',
  'RCA_REVIEW',
  'CAPA_EVALUATION',
  'CAPA_PENDING',
  'APPROVAL_PENDING',
  'CLOSED',
  'REOPENED',
  'CANCELLED',
];

export const IncidentDetails: React.FC<IncidentDetailsProps> = ({ incidentId, onNavigate }) => {
  const { users, pushToast } = useAppContext();
  const [incident, setIncident] = useState<Incident | null>(null);
  const [evidence, setEvidence] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [isTransitionOpen, setIsTransitionOpen] = useState(false);
  const [newStatus, setNewStatus] = useState<IncidentStatus>('INVESTIGATING');
  const [reason, setReason] = useState('');
  const [assignUserId, setAssignUserId] = useState('');
  const [busy, setBusy] = useState(false);

  const loadDetails = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [inc, ev] = await Promise.allSettled([
        ApiClient.getIncident(incidentId),
        ApiClient.getIncidentEvidence(incidentId),
      ]);
      if (inc.status === 'fulfilled') {
        setIncident(inc.value);
        setAssignUserId(inc.value.assigned_to_id || '');
        setNewStatus(inc.value.status === 'SUBMITTED' ? 'INVESTIGATING' : inc.value.status);
      } else {
        setError(inc.reason?.message || 'Incident not found');
      }
      if (ev.status === 'fulfilled') setEvidence(ev.value.items || []);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, [incidentId]);

  useEffect(() => {
    loadDetails();
  }, [loadDetails]);

  const handleTransition = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reason.trim()) return;
    setBusy(true);
    try {
      await ApiClient.transitionIncident(incidentId, newStatus, reason.trim());
      setIsTransitionOpen(false);
      setReason('');
      pushToast({ type: 'success', title: 'Lifecycle Status Updated', message: `Transitioned to ${newStatus}` });
      await loadDetails();
    } catch (err) {
      pushToast({ type: 'error', title: 'Transition Failed', message: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const handleAssign = async () => {
    if (!assignUserId) return;
    setBusy(true);
    try {
      await ApiClient.assignIncident(incidentId, assignUserId);
      pushToast({ type: 'success', title: 'Investigator Assigned' });
      await loadDetails();
    } catch (err) {
      pushToast({ type: 'error', title: 'Assignment Failed', message: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };

  if (loading) return <LoadingState message="Loading incident record..." />;
  if (error || !incident) {
    return (
      <ErrorState
        message={error || 'Incident record unavailable'}
        onRetry={loadDetails}
      />
    );
  }

  return (
    <div>
      <PageHeader
        title={`${incident.incident_number} — ${incident.title}`}
        subtitle={`Occurred ${new Date(incident.occurrence_date).toLocaleDateString()} • Reported by ${incident.reported_by_name || 'QA Intake'}`}
        breadcrumbs={[
          { label: 'Incidents', onClick: () => onNavigate('incidents') },
          { label: incident.incident_number },
        ]}
        actions={
          <>
            <PermissionGuard>
              <button type="button" className="at-btn at-btn-secondary" onClick={() => setIsTransitionOpen(true)}>
                Advance Status
              </button>
            </PermissionGuard>
            <button
              type="button"
              className="at-btn at-btn-ai"
              onClick={() => onNavigate('root-cause', incident.id)}
            >
              <IconGitBranch size={14} />
              <span>RCA & AI Workspace</span>
            </button>
          </>
        }
      />

      <div style={{ display: 'flex', gap: '8px', marginBottom: '18px', flexWrap: 'wrap' }}>
        <SeverityBadge severity={incident.severity} />
        <StatusBadge status={incident.status} />
        {incident.is_mdr_reportable && <StatusBadge status="MDR REPORTABLE" />}
      </div>

      {(incident.severity === 'CRITICAL' ||
        incident.is_mdr_reportable ||
        ['SERIOUS_INJURY_REVERSIBLE', 'LIFE_THREATENING_PERMANENT', 'DEATH'].includes(incident.patient_impact_level || '')) && (
        <div
          style={{
            padding: '10px 14px',
            borderRadius: '8px',
            backgroundColor: COLORS.warningSoft,
            border: '1px solid #FDE68A',
            fontSize: '12.5px',
            color: '#92400E',
            fontWeight: 600,
            marginBottom: '16px',
          }}
        >
          FDA 21 CFR Part 803 • 30-Day / 5-Day MDR Assessment Recommended — Ensure regulatory screening rationale and containment evidence are documented.
        </div>
      )}

      <div className="at-grid-auto" style={{ marginBottom: '20px' }}>
        <div className="at-card" style={{ padding: '20px' }}>
          <h2 style={{ ...TYPOGRAPHY.cardTitle, margin: '0 0 10px 0' }}>Incident Overview</h2>
          <p style={{ margin: '0 0 14px 0', fontSize: '13.5px', lineHeight: 1.55 }}>{incident.description}</p>
          <div className="at-grid-2" style={{ fontSize: '12.5px', paddingTop: '12px', borderTop: `1px solid ${COLORS.border}` }}>
            <div><strong>Source:</strong> {incident.source?.replace(/_/g, ' ')}</div>
            <div><strong>Patient Impact:</strong> {incident.patient_impact_level?.replace(/_/g, ' ')}</div>
            <div><strong>RPN Score:</strong> {incident.rpn_score ?? 'Not scored'}</div>
            <div><strong>Assignee:</strong> {incident.assigned_to_name || 'Unassigned'}</div>
          </div>
          <PermissionGuard>
            <div style={{ display: 'flex', gap: '8px', marginTop: '14px', paddingTop: '12px', borderTop: `1px solid ${COLORS.border}` }}>
              <select className="at-select" value={assignUserId} onChange={(e) => setAssignUserId(e.target.value)}>
                <option value="">Assign investigator...</option>
                {users.filter((u) => u.is_active).map((u) => (
                  <option key={u.id} value={u.id}>{u.full_name}</option>
                ))}
              </select>
              <button type="button" className="at-btn at-btn-primary" disabled={!assignUserId || busy} onClick={handleAssign}>
                Assign
              </button>
            </div>
          </PermissionGuard>
        </div>

        <div className="at-card" style={{ padding: '20px' }}>
          <h2 style={{ ...TYPOGRAPHY.cardTitle, margin: '0 0 10px 0' }}>Device Traceability & Quarantine</h2>
          {(incident.devices || []).length === 0 ? (
            <div style={{ fontSize: '13px', color: COLORS.textSecondary, marginBottom: '12px' }}>No device units linked.</div>
          ) : (
            incident.devices!.map((d) => (
              <div key={d.id} style={{ padding: '10px', borderRadius: '8px', backgroundColor: COLORS.surfaceMuted, border: `1px solid ${COLORS.border}`, marginBottom: '10px', fontSize: '12.5px' }}>
                <div><strong>{d.device_model}</strong> ({d.classification})</div>
                <div className="at-mono" style={{ fontSize: '11.5px', color: COLORS.textSecondary }}>UDI: {d.udi_di} • Lot: {d.lot_number || '—'}</div>
              </div>
            ))
          )}
          <div style={{ fontSize: '13px', fontWeight: 600, margin: '10px 0 6px 0' }}>Quarantine Holds ({incident.quarantineRecords?.length || 0})</div>
          {(incident.quarantineRecords || []).length === 0 ? (
            <div style={{ fontSize: '12.5px', color: COLORS.textSecondary }}>No quarantine hold records on file.</div>
          ) : (
            incident.quarantineRecords!.map((q) => (
              <div key={q.id} style={{ padding: '10px', borderRadius: '8px', border: `1px solid ${COLORS.border}`, marginBottom: '8px', fontSize: '12.5px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <span className="at-mono" style={{ fontWeight: 700 }}>{q.quarantine_number}</span>
                  <StatusBadge status={q.status} />
                </div>
                <div style={{ color: COLORS.textSecondary }}>{q.quantity_quarantined} units • {q.quarantine_location}</div>
              </div>
            ))
          )}
        </div>
      </div>

      <div className="at-grid-auto">
        <div className="at-card" style={{ padding: '20px' }}>
          <h2 style={{ ...TYPOGRAPHY.cardTitle, margin: '0 0 12px 0' }}>Attached Evidence ({evidence.length})</h2>
          {evidence.length === 0 ? (
            <div style={{ fontSize: '13px', color: COLORS.textSecondary }}>No evidence documents attached.</div>
          ) : (
            evidence.map((ev) => (
              <div key={ev.attachment_id || ev.document_id} style={{ padding: '10px', borderRadius: '8px', border: `1px solid ${COLORS.border}`, marginBottom: '8px' }}>
                <div style={{ fontWeight: 600 }}>{ev.file_name || ev.title}</div>
                <div className="at-mono" style={{ fontSize: '11.5px', color: COLORS.textSecondary }}>{ev.document_code} • v{ev.version_number}</div>
              </div>
            ))
          )}
        </div>

        <div className="at-card" style={{ padding: '20px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
            <h2 style={{ ...TYPOGRAPHY.cardTitle, margin: 0 }}>Lifecycle Transition Audit History</h2>
            <button type="button" className="at-btn at-btn-ghost" style={{ fontSize: '12px', padding: '4px 8px' }} onClick={() => onNavigate('ai-assistant', incident.id)}>
              <IconSparkles size={13} />
              <span>AI Summary</span>
            </button>
          </div>
          <ActivityTimeline
            entries={(incident.statusHistory || []).map((h) => ({
              id: h.id,
              title: `${h.from_status || 'INTAKE'} -> ${h.to_status}`,
              subtitle: h.reason_for_change,
              actor: h.changed_by_name,
              timestamp: h.created_at,
              badge: h.to_status,
            }))}
          />
        </div>
      </div>

      <Modal isOpen={isTransitionOpen} title="Advance Incident Lifecycle Status" onClose={() => setIsTransitionOpen(false)} width="480px">
        <form onSubmit={handleTransition} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <div>
            <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>Target Status</label>
            <select className="at-select" value={newStatus} onChange={(e) => setNewStatus(e.target.value as IncidentStatus)}>
              {ALL_STATUSES.map((st) => (
                <option key={st} value={st}>{st.replace(/_/g, ' ')}</option>
              ))}
            </select>
          </div>
          <div>
            <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>Reason for Change *</label>
            <textarea className="at-textarea" rows={3} required value={reason} onChange={(e) => setReason(e.target.value)} />
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
            <button type="button" className="at-btn at-btn-secondary" onClick={() => setIsTransitionOpen(false)}>Cancel</button>
            <button type="submit" className="at-btn at-btn-primary" disabled={busy}>Commit</button>
          </div>
        </form>
      </Modal>
    </div>
  );
};
