import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ScreenId, useAppContext } from '../context/AppContext';
import { ApiClient } from '../services/api';
import { COLORS, TYPOGRAPHY } from '../styles/theme';
import { AuditEvent, CAPA, CAPAAction } from '../types';
import {
  ActivityTimeline,
  EmptyState,
  ErrorState,
  LoadingState,
  Modal,
  PageHeader,
  PermissionGuard,
  SeverityBadge,
  StatusBadge,
} from '../components/Common';
import { IconArrowRight, IconCheckCircle, IconLock, IconRefresh } from '../components/Icons';

interface CapaActionDetailsProps {
  capaId: string;
  onNavigate: (screen: ScreenId, entityId?: string) => void;
}

export const CapaActionDetails: React.FC<CapaActionDetailsProps> = ({ capaId, onNavigate }) => {
  const { users, pushToast } = useAppContext();

  const [capa, setCapa] = useState<CAPA | null>(null);
  const [auditEvents, setAuditEvents] = useState<AuditEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<'overview' | 'dag' | 'effectiveness' | 'history' | 'evidence'>('dag');

  const [isAddActionOpen, setIsAddActionOpen] = useState(false);
  const [isEffOpen, setIsEffOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const [actionForm, setActionForm] = useState({
    actionNumber: 1,
    actionType: 'PROCESS_CHANGE',
    description: '',
    assigneeId: '',
    dueDate: new Date(Date.now() + 14 * 24 * 3600 * 1000).toISOString().split('T')[0],
    dependsOnActionIds: [] as string[],
  });

  const [effForm, setEffForm] = useState({
    acceptanceCriteria: 'Leak rate less than 0.05%',
    reviewPeriodDays: 30,
    scheduledDate: new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString().split('T')[0],
    isEffective: true,
    evidenceSummary: '',
    unsuccessfulActionPlan: '',
  });

  const loadCapa = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [detail, auditRes] = await Promise.allSettled([
        ApiClient.getCapa(capaId),
        ApiClient.getAuditEvents(50, 0),
      ]);
      if (detail.status === 'fulfilled') {
        const c = detail.value;
        setCapa(c);
        const nextNum = (c.actions?.length || 0) + 1;
        setActionForm((prev) => ({
          ...prev,
          actionNumber: nextNum,
          assigneeId: prev.assigneeId || users.find((u) => u.is_active)?.id || '',
        }));
      } else {
        setError(detail.reason?.message || 'Unable to load CAPA details');
      }
      if (auditRes.status === 'fulfilled') {
        const related = (auditRes.value.events || []).filter((e) => e.entity_id === capaId);
        setAuditEvents(related);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, [capaId, users]);

  useEffect(() => {
    loadCapa();
  }, [loadCapa]);

  const actions = capa?.actions || [];
  const dependencies = capa?.dependencies || [];
  const effectivenessReviews = capa?.effectivenessReviews || [];

  const completionPct = useMemo(() => {
    if (actions.length === 0) return 0;
    const doneCount = actions.filter((a) => a.status === 'COMPLETED' || a.status === 'VERIFIED').length;
    return Math.round((doneCount / actions.length) * 100);
  }, [actions]);

  const getPrerequisitesForAction = (actionId: string): CAPAAction[] => {
    const depIds = dependencies.filter((d) => d.action_id === actionId).map((d) => d.depends_on_action_id);
    return actions.filter((a) => depIds.includes(a.id));
  };

  const isActionLocked = (action: CAPAAction): { locked: boolean; reason?: string } => {
    const prereqs = getPrerequisitesForAction(action.id);
    const blocking = prereqs.filter((p) => p.status !== 'COMPLETED' && p.status !== 'VERIFIED');
    if (blocking.length === 0) return { locked: false };
    return {
      locked: true,
      reason: `Locked until ${blocking.map((b) => `T-${String(b.action_number).padStart(2, '0')}`).join(', ')} is completed`,
    };
  };

  const handleAddAction = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!capa) return;
    setBusy(true);
    try {
      await ApiClient.addCapaAction(capa.id, {
        actionNumber: actionForm.actionNumber,
        actionType: actionForm.actionType,
        description: actionForm.description.trim(),
        assigneeId: actionForm.assigneeId || users.find((u) => u.is_active)?.id || '',
        dueDate: actionForm.dueDate,
        dependsOnActionIds: actionForm.dependsOnActionIds,
      });
      setIsAddActionOpen(false);
      setActionForm((prev) => ({ ...prev, description: '', dependsOnActionIds: [] }));
      pushToast({ type: 'success', title: 'CAPA Action Task Added' });
      await loadCapa();
    } catch (err) {
      pushToast({ type: 'error', title: 'Failed to Add Action', message: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const handleUpdateActionStatus = async (action: CAPAAction, nextStatus: CAPAAction['status']) => {
    setBusy(true);
    try {
      await ApiClient.updateCapaAction(action.id, {
        status: nextStatus,
        completionNotes: `Updated to ${nextStatus} via CAPA DAG workflow`,
      });
      pushToast({ type: 'success', title: `Task T-${String(action.action_number).padStart(2, '0')} Updated`, message: nextStatus });
      await loadCapa();
    } catch (err) {
      pushToast({ type: 'error', title: 'Backend DAG / Status Gate Blocked Update', message: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const handleSubmitEffectiveness = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!capa) return;
    setBusy(true);
    try {
      await ApiClient.submitEffectivenessReview(capa.id, {
        acceptanceCriteria: effForm.acceptanceCriteria.trim(),
        reviewPeriodDays: effForm.reviewPeriodDays,
        scheduledDate: effForm.scheduledDate,
        isEffective: effForm.isEffective,
        evidenceSummary: effForm.evidenceSummary.trim() || undefined,
        unsuccessfulActionPlan: !effForm.isEffective ? effForm.unsuccessfulActionPlan.trim() : undefined,
      });
      setIsEffOpen(false);
      pushToast({ type: 'success', title: 'Effectiveness Review Recorded' });
      await loadCapa();
    } catch (err) {
      pushToast({ type: 'error', title: 'Effectiveness Review Failed', message: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const handleCloseCapa = async () => {
    if (!capa) return;
    setBusy(true);
    try {
      const res = await ApiClient.closeCapa(capa.id);
      pushToast({ type: 'success', title: 'CAPA Closed', message: res.message });
      await loadCapa();
    } catch (err) {
      pushToast({ type: 'error', title: 'CAPA Closure Gate Blocked', message: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };

  if (loading) return <LoadingState message="Loading CAPA DAG & Effectiveness Telemetry..." />;
  if (error || !capa) return <ErrorState message={error || 'CAPA not found'} onRetry={loadCapa} />;

  return (
    <div>
      <PageHeader
        title={`${capa.capa_number} — ${capa.title}`}
        subtitle={`Owner: ${capa.owner_name} • Due ${new Date(capa.due_date).toLocaleDateString()} • Completion: ${completionPct}%`}
        breadcrumbs={[
          { label: 'CAPA Management', onClick: () => onNavigate('capas') },
          { label: capa.capa_number },
        ]}
        actions={
          <>
            <button type="button" className="at-btn at-btn-secondary" onClick={loadCapa}>
              <IconRefresh size={14} />
              <span>Refresh</span>
            </button>
            <PermissionGuard>
              <button type="button" className="at-btn at-btn-secondary" onClick={() => setIsAddActionOpen(true)}>
                + Add Task
              </button>
              <button
                type="button"
                className="at-btn at-btn-success"
                disabled={busy || capa.status === 'CLOSED'}
                onClick={handleCloseCapa}
              >
                <IconCheckCircle size={14} />
                <span>{capa.status === 'CLOSED' ? 'Closed' : 'Formal CAPA Closure'}</span>
              </button>
            </PermissionGuard>
          </>
        }
      />

      <div style={{ display: 'flex', gap: '8px', marginBottom: '18px', flexWrap: 'wrap', alignItems: 'center' }}>
        <StatusBadge status={capa.status} />
        <SeverityBadge severity={capa.risk_level} />
        <StatusBadge status={capa.capa_type} />
        {capa.incident_number && (
          <span className="at-mono" style={{ fontSize: '12px', color: COLORS.primary, fontWeight: 600 }}>
            Linked Incident: {capa.incident_number}
          </span>
        )}
      </div>

      {/* 5 Tabs */}
      <div className="at-card" style={{ padding: '20px' }}>
        <div style={{ display: 'flex', gap: '4px', borderBottom: `1px solid ${COLORS.border}`, marginBottom: '18px', overflowX: 'auto' }}>
          {(
            [
              { id: 'overview', label: 'Overview' },
              { id: 'dag', label: `Action Plan (DAG • ${actions.length})` },
              { id: 'effectiveness', label: `Effectiveness (${effectivenessReviews.length})` },
              { id: 'history', label: 'History' },
              { id: 'evidence', label: 'Evidence' },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              className={`at-tab-btn ${activeTab === tab.id ? 'active' : ''}`}
              onClick={() => setActiveTab(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {/* Overview Tab */}
        {activeTab === 'overview' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
            <div style={{ padding: '14px', borderRadius: '8px', backgroundColor: COLORS.surfaceMuted, border: `1px solid ${COLORS.border}` }}>
              <div style={TYPOGRAPHY.metadata}>Problem Statement</div>
              <p style={{ margin: '6px 0 0 0', fontSize: '13.5px', lineHeight: 1.55 }}>{capa.problem_statement}</p>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '12px' }}>
              <div className="at-card" style={{ padding: '14px' }}>
                <div style={TYPOGRAPHY.metadata}>Overall Action Completion</div>
                <div style={{ fontSize: '22px', fontWeight: 700, marginTop: '4px' }}>{completionPct}%</div>
                <div style={{ height: '7px', borderRadius: '999px', backgroundColor: COLORS.border, marginTop: '8px', overflow: 'hidden' }}>
                  <div style={{ width: `${completionPct}%`, height: '100%', backgroundColor: COLORS.success }} />
                </div>
              </div>
              <div className="at-card" style={{ padding: '14px' }}>
                <div style={TYPOGRAPHY.metadata}>Closure Gate Requirements</div>
                <div style={{ fontSize: '12.5px', color: COLORS.textSecondary, marginTop: '4px' }}>
                  All actions must be completed/verified, effectiveness criteria satisfied, and backend gates passed before closure.
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Action Plan (DAG) Tab */}
        {activeTab === 'dag' && (
          <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px', flexWrap: 'wrap', gap: '10px' }}>
              <div>
                <h2 style={{ ...TYPOGRAPHY.cardTitle, margin: 0 }}>Directed Acyclic Graph (DAG) Action Workflow</h2>
                <div style={{ fontSize: '12px', color: COLORS.textSecondary }}>
                  Dependent tasks remain locked until prerequisite tasks complete on the backend.
                </div>
              </div>
              <div style={{ fontSize: '12px', fontWeight: 600, color: COLORS.textMain }}>
                Progress: {completionPct}% ({actions.filter((a) => a.status === 'COMPLETED' || a.status === 'VERIFIED').length}/{actions.length} tasks)
              </div>
            </div>

            {actions.length === 0 ? (
              <EmptyState
                title="No action tasks defined"
                description="Click + Add Task to build the CAPA execution DAG."
              />
            ) : (
              <>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '6px',
                    flexWrap: 'wrap',
                    padding: '10px 12px',
                    marginBottom: '12px',
                    borderRadius: '8px',
                    backgroundColor: COLORS.surfaceMuted,
                    border: `1px solid ${COLORS.border}`,
                  }}
                >
                  <span style={{ fontSize: '11px', fontWeight: 700, textTransform: 'uppercase', color: COLORS.textSecondary, marginRight: '4px' }}>
                    DAG Flow:
                  </span>
                  {actions.map((act, idx) => {
                    const lockState = isActionLocked(act);
                    const isDone = act.status === 'COMPLETED' || act.status === 'VERIFIED';
                    const bg = isDone ? COLORS.successSoft : lockState.locked ? '#E2E8F0' : COLORS.primarySoft;
                    const fg = isDone ? COLORS.success : lockState.locked ? COLORS.textSecondary : COLORS.primary;
                    return (
                      <React.Fragment key={`mini-${act.id}`}>
                        {idx > 0 && <span style={{ color: COLORS.textSecondary, fontSize: '12px', fontWeight: 700 }}>→</span>}
                        <span
                          className="at-mono"
                          style={{
                            fontSize: '11px',
                            fontWeight: 700,
                            padding: '3px 8px',
                            borderRadius: '999px',
                            backgroundColor: bg,
                            color: fg,
                            border: `1px solid ${COLORS.border}`,
                          }}
                        >
                          T-{String(act.action_number).padStart(2, '0')} {isDone ? '✓' : lockState.locked ? 'Locked' : 'Ready'}
                        </span>
                      </React.Fragment>
                    );
                  })}
                </div>
                <div style={{ display: 'flex', alignItems: 'stretch', gap: '12px', overflowX: 'auto', paddingBottom: '10px' }}>
                {actions.map((act, idx) => {
                  const lockState = isActionLocked(act);
                  const prereqs = getPrerequisitesForAction(act.id);
                  const isDone = act.status === 'COMPLETED' || act.status === 'VERIFIED';
                  const isInProgress = act.status === 'IN_PROGRESS';
                  const borderColor = lockState.locked
                    ? COLORS.borderStrong
                    : isDone
                      ? COLORS.success
                      : isInProgress
                        ? COLORS.primary
                        : COLORS.border;

                  return (
                    <React.Fragment key={act.id}>
                      <div
                        style={{
                          minWidth: '260px',
                          maxWidth: '300px',
                          flex: '1 0 260px',
                          padding: '14px',
                          borderRadius: '10px',
                          border: `2px solid ${borderColor}`,
                          backgroundColor: lockState.locked ? COLORS.surfaceMuted : '#FFFFFF',
                          display: 'flex',
                          flexDirection: 'column',
                          justifyContent: 'space-between',
                          gap: '10px',
                        }}
                      >
                        <div>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                            <span className="at-mono" style={{ fontSize: '12px', fontWeight: 700, color: COLORS.textMain }}>
                              T-{String(act.action_number).padStart(2, '0')} • {act.action_type.replace(/_/g, ' ')}
                            </span>
                            {lockState.locked ? (
                              <span
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '4px',
                                  padding: '2px 8px',
                                  borderRadius: '999px',
                                  backgroundColor: '#E2E8F0',
                                  color: COLORS.textSecondary,
                                  fontSize: '11px',
                                  fontWeight: 700,
                                }}
                              >
                                <IconLock size={11} />
                                LOCKED
                              </span>
                            ) : (
                              <StatusBadge status={isDone ? 'DONE' : act.status} />
                            )}
                          </div>

                          <div style={{ fontSize: '13.5px', fontWeight: 600, color: COLORS.textMain, marginBottom: '6px' }}>
                            {act.description}
                          </div>

                          <div style={{ fontSize: '12px', color: COLORS.textSecondary }}>
                            Owner: <strong>{act.assignee_name}</strong>
                          </div>
                          <div style={{ fontSize: '12px', color: COLORS.textSecondary }}>
                            Due: {new Date(act.due_date).toLocaleDateString()}
                          </div>

                          {prereqs.length > 0 && (
                            <div style={{ fontSize: '11.5px', color: lockState.locked ? COLORS.warning : COLORS.textSecondary, marginTop: '6px' }}>
                              Prerequisites: {prereqs.map((p) => `T-${String(p.action_number).padStart(2, '0')}`).join(', ')}
                            </div>
                          )}
                          {lockState.locked && lockState.reason && (
                            <div style={{ fontSize: '11.5px', color: COLORS.critical, marginTop: '4px', fontWeight: 500 }}>
                              {lockState.reason}
                            </div>
                          )}
                        </div>

                        <PermissionGuard>
                          <div style={{ display: 'flex', gap: '6px', paddingTop: '8px', borderTop: `1px solid ${COLORS.border}`, flexWrap: 'wrap' }}>
                            {act.status === 'PENDING' && (
                              <button
                                type="button"
                                className="at-btn at-btn-primary"
                                style={{ padding: '5px 10px', fontSize: '11.5px', flex: 1 }}
                                disabled={busy || lockState.locked}
                                onClick={() => handleUpdateActionStatus(act, 'IN_PROGRESS')}
                              >
                                Start Task
                              </button>
                            )}
                            {(act.status === 'PENDING' || act.status === 'IN_PROGRESS') && (
                              <button
                                type="button"
                                className="at-btn at-btn-success"
                                style={{ padding: '5px 10px', fontSize: '11.5px', flex: 1 }}
                                disabled={busy || lockState.locked}
                                onClick={() => handleUpdateActionStatus(act, 'COMPLETED')}
                              >
                                Complete
                              </button>
                            )}
                            {act.status === 'COMPLETED' && (
                              <button
                                type="button"
                                className="at-btn at-btn-secondary"
                                style={{ padding: '5px 10px', fontSize: '11.5px', flex: 1 }}
                                disabled={busy}
                                onClick={() => handleUpdateActionStatus(act, 'VERIFIED')}
                              >
                                Verify
                              </button>
                            )}
                          </div>
                        </PermissionGuard>
                      </div>

                      {idx < actions.length - 1 && (
                        <div style={{ display: 'flex', alignItems: 'center', color: COLORS.textSecondary, flexShrink: 0 }}>
                          <IconArrowRight size={20} />
                        </div>
                      )}
                    </React.Fragment>
                  );
                })}
              </div>
              </>
            )}
          </div>
        )}

        {/* Effectiveness Tab */}
        {activeTab === 'effectiveness' && (
          <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px', flexWrap: 'wrap', gap: '10px' }}>
              <div>
                <h2 style={{ ...TYPOGRAPHY.cardTitle, margin: 0 }}>Quantitative Effectiveness Monitoring</h2>
                <div style={{ fontSize: '12px', color: COLORS.textSecondary }}>
                  Required objective verification before formal CAPA closure
                </div>
              </div>
              <PermissionGuard>
                <button type="button" className="at-btn at-btn-primary" onClick={() => setIsEffOpen(true)}>
                  + Record Effectiveness Review
                </button>
              </PermissionGuard>
            </div>

            {effectivenessReviews.length === 0 ? (
              <EmptyState
                title="No effectiveness review recorded"
                description="Define quantitative acceptance criteria (e.g., Leak rate less than 0.05%) and evaluate post-implementation performance."
              />
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                {effectivenessReviews.map((rev) => (
                  <div key={rev.id} style={{ padding: '16px', borderRadius: '8px', border: `1px solid ${COLORS.border}`, backgroundColor: COLORS.surfaceMuted }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                      <strong>Target Criteria: {rev.acceptance_criteria}</strong>
                      <StatusBadge
                        status={
                          rev.is_effective === true
                            ? 'EFFECTIVE'
                            : rev.is_effective === false
                              ? 'FAILED'
                              : 'PENDING'
                        }
                      />
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '10px', fontSize: '12.5px' }}>
                      <div><strong>Measurement Period:</strong> {rev.review_period_days} days</div>
                      <div><strong>Scheduled Date:</strong> {new Date(rev.scheduled_date).toLocaleDateString()}</div>
                      <div><strong>Evaluator:</strong> {rev.evaluator_name || 'Pending'}</div>
                      <div><strong>Evaluated At:</strong> {rev.evaluated_at ? new Date(rev.evaluated_at).toLocaleDateString() : 'Pending'}</div>
                    </div>
                    {rev.evidence_summary && (
                      <div style={{ marginTop: '8px', fontSize: '13px' }}>
                        <strong>Measured Summary:</strong> {rev.evidence_summary}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* History Tab */}
        {activeTab === 'history' && (
          <ActivityTimeline
            emptyText="No audit events or action timestamps logged for this CAPA yet."
            entries={[
              ...auditEvents.map((ev) => ({
                id: ev.id,
                title: `${ev.action} — ${ev.entity_name}`,
                subtitle: ev.reason_for_change,
                actor: ev.actor_name,
                timestamp: ev.created_at,
                badge: `#${ev.sequence_number}`,
              })),
              ...actions
                .filter((a) => a.completed_at)
                .map((a) => ({
                  id: `act-${a.id}`,
                  title: `Task T-${String(a.action_number).padStart(2, '0')} Completed`,
                  subtitle: a.completion_notes || a.description,
                  actor: a.assignee_name,
                  timestamp: a.completed_at!,
                  badge: a.status,
                })),
            ]}
          />
        )}

        {/* Evidence Tab */}
        {activeTab === 'evidence' && (
          <div>
            <p style={{ fontSize: '13px', color: COLORS.textSecondary, marginTop: 0 }}>
              Attach and verify objective evidence for {capa.capa_number} in the Evidence Center.
            </p>
            <button type="button" className="at-btn at-btn-secondary" onClick={() => onNavigate('evidence')}>
              Open Evidence Center
            </button>
          </div>
        )}
      </div>

      {/* Add Action Modal */}
      <Modal isOpen={isAddActionOpen} title="Add CAPA Action Task" onClose={() => setIsAddActionOpen(false)} width="520px">
        <form onSubmit={handleAddAction} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <div className="at-grid-label-input">
            <div>
              <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>Task #</label>
              <input
                type="number"
                min={1}
                className="at-input"
                value={actionForm.actionNumber}
                onChange={(e) => setActionForm({ ...actionForm, actionNumber: parseInt(e.target.value, 10) || 1 })}
              />
            </div>
            <div>
              <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>Action Type</label>
              <select
                className="at-select"
                value={actionForm.actionType}
                onChange={(e) => setActionForm({ ...actionForm, actionType: e.target.value })}
              >
                <option value="PROCESS_CHANGE">PROCESS CHANGE</option>
                <option value="DMR_REVISION">DMR REVISION</option>
                <option value="RETRAINING">RETRAINING</option>
                <option value="SUPPLIER_SCAR">SUPPLIER SCAR</option>
                <option value="DESIGN_CHANGE">DESIGN CHANGE</option>
                <option value="SOFTWARE_PATCH">SOFTWARE PATCH</option>
              </select>
            </div>
          </div>

          <div>
            <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>Task Description *</label>
            <textarea
              className="at-textarea"
              rows={2}
              required
              value={actionForm.description}
              onChange={(e) => setActionForm({ ...actionForm, description: e.target.value })}
            />
          </div>

          <div className="at-grid-2">
            <div>
              <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>Assignee *</label>
              <select
                className="at-select"
                required
                value={actionForm.assigneeId}
                onChange={(e) => setActionForm({ ...actionForm, assigneeId: e.target.value })}
              >
                <option value="">Select owner...</option>
                {users.filter((u) => u.is_active).map((u) => (
                  <option key={u.id} value={u.id}>{u.full_name}</option>
                ))}
              </select>
            </div>
            <div>
              <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>Due Date *</label>
              <input
                type="date"
                className="at-input"
                required
                value={actionForm.dueDate}
                onChange={(e) => setActionForm({ ...actionForm, dueDate: e.target.value })}
              />
            </div>
          </div>

          {actions.length > 0 && (
            <div>
              <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>DAG Prerequisites (Optional)</label>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', maxHeight: '110px', overflowY: 'auto', padding: '8px', border: `1px solid ${COLORS.border}`, borderRadius: '6px' }}>
                {actions.map((a) => (
                  <label key={a.id} style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12.5px' }}>
                    <input
                      type="checkbox"
                      checked={actionForm.dependsOnActionIds.includes(a.id)}
                      onChange={(e) => {
                        const next = e.target.checked
                          ? [...actionForm.dependsOnActionIds, a.id]
                          : actionForm.dependsOnActionIds.filter((id) => id !== a.id);
                        setActionForm({ ...actionForm, dependsOnActionIds: next });
                      }}
                    />
                    <span>T-{String(a.action_number).padStart(2, '0')}: {a.description}</span>
                  </label>
                ))}
              </div>
            </div>
          )}

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', marginTop: '6px' }}>
            <button type="button" className="at-btn at-btn-secondary" onClick={() => setIsAddActionOpen(false)}>Cancel</button>
            <button type="submit" className="at-btn at-btn-primary" disabled={busy}>Add Task</button>
          </div>
        </form>
      </Modal>

      {/* Effectiveness Review Modal */}
      <Modal isOpen={isEffOpen} title="Record Quantitative Effectiveness Review" onClose={() => setIsEffOpen(false)} width="520px">
        <form onSubmit={handleSubmitEffectiveness} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <div>
            <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>Acceptance Criteria *</label>
            <input
              type="text"
              className="at-input"
              required
              value={effForm.acceptanceCriteria}
              onChange={(e) => setEffForm({ ...effForm, acceptanceCriteria: e.target.value })}
            />
          </div>
          <div className="at-grid-2">
            <div>
              <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>Measurement Period (Days)</label>
              <input
                type="number"
                min={1}
                className="at-input"
                value={effForm.reviewPeriodDays}
                onChange={(e) => setEffForm({ ...effForm, reviewPeriodDays: parseInt(e.target.value, 10) || 30 })}
              />
            </div>
            <div>
              <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>Scheduled / Review Date</label>
              <input
                type="date"
                className="at-input"
                required
                value={effForm.scheduledDate}
                onChange={(e) => setEffForm({ ...effForm, scheduledDate: e.target.value })}
              />
            </div>
          </div>
          <div>
            <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>Outcome</label>
            <select
              className="at-select"
              value={effForm.isEffective ? 'true' : 'false'}
              onChange={(e) => setEffForm({ ...effForm, isEffective: e.target.value === 'true' })}
            >
              <option value="true">Effective (Target Met)</option>
              <option value="false">Not Effective (Additional Action Required)</option>
            </select>
          </div>
          <div>
            <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>Measured Results & Evidence Summary</label>
            <textarea
              className="at-textarea"
              rows={3}
              value={effForm.evidenceSummary}
              onChange={(e) => setEffForm({ ...effForm, evidenceSummary: e.target.value })}
              placeholder="Document baseline vs actual measured values..."
            />
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
            <button type="button" className="at-btn at-btn-secondary" onClick={() => setIsEffOpen(false)}>Cancel</button>
            <button type="submit" className="at-btn at-btn-primary" disabled={busy}>Submit Review</button>
          </div>
        </form>
      </Modal>
    </div>
  );
};
