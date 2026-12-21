import React, { useCallback, useEffect, useState } from 'react';
import { ScreenId, useAppContext } from '../context/AppContext';
import { ApiClient } from '../services/api';
import { COLORS, TYPOGRAPHY } from '../styles/theme';
import { AiSuggestion, FishboneNode, FiveWhysStep, Incident, Investigation, RootCause } from '../types';
import {
  ConfirmationDialog,
  EmptyState,
  ErrorState,
  LoadingState,
  Modal,
  PageHeader,
  PermissionGuard,
  StatusBadge,
} from '../components/Common';
import { IconCheckCircle, IconRefresh, IconSparkles, IconXCircle } from '../components/Icons';

interface RootCauseAnalysisProps {
  investigationId: string; // Receives incidentId (or investigationId fallback) cleanly
  onNavigate: (screen: ScreenId, entityId?: string) => void;
}

const FISHBONE_CATEGORIES: FishboneNode['category'][] = [
  'MAN',
  'MACHINE',
  'MATERIAL',
  'METHOD',
  'MEASUREMENT',
  'ENVIRONMENT',
];

export const RootCauseAnalysis: React.FC<RootCauseAnalysisProps> = ({ investigationId, onNavigate }) => {
  const { currentUser, pushToast } = useAppContext();

  const [incident, setIncident] = useState<Incident | null>(null);
  const [availableIncidents, setAvailableIncidents] = useState<Incident[]>([]);
  const [investigation, setInvestigation] = useState<Investigation | null>(null);
  const [evidenceDocs, setEvidenceDocs] = useState<any[]>([]);
  const [historicalMatches, setHistoricalMatches] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [activeTab, setActiveTab] = useState<'five-whys' | 'fishbone' | 'evidence' | 'history' | 'conclusion'>('five-whys');

  // 5 Whys Editor
  const [whyForm, setWhyForm] = useState({
    stepNumber: 1,
    whyQuestion: '',
    answer: '',
    evidenceDocumentId: '',
  });
  const [isWhyModalOpen, setIsWhyModalOpen] = useState(false);

  // Fishbone Modal
  const [isFishboneOpen, setIsFishboneOpen] = useState(false);
  const [fishboneForm, setFishboneForm] = useState<{
    category: FishboneNode['category'];
    factor: string;
    isPrimaryCause: boolean;
    notes: string;
  }>({
    category: 'MACHINE',
    factor: '',
    isPrimaryCause: false,
    notes: '',
  });

  // Root Cause Modal
  const [isCauseModalOpen, setIsCauseModalOpen] = useState(false);
  const [causeForm, setCauseForm] = useState({
    statement: '',
    category: 'PROCESS_EQUIPMENT',
    verificationMethod: '',
  });

  // Start Investigation Modal (when incident has no investigation yet)
  const [startMethodology, setStartMethodology] = useState<'FIVE_WHYS' | 'FISHBONE' | 'HYBRID' | 'FAULT_TREE'>('HYBRID');
  const [startSummary, setStartSummary] = useState('');
  const [startContainment, setStartContainment] = useState('');

  // AI Assistant Panel State (real backend calls, never auto-approved)
  const [aiBusy, setAiBusy] = useState(false);
  const [aiSuggestion, setAiSuggestion] = useState<AiSuggestion | null>(null);
  const [aiModelName, setAiModelName] = useState<string | null>(null);
  const [aiConfidence, setAiConfidence] = useState<number | null>(null);
  const [aiDecisionLog, setAiDecisionLog] = useState<
    Array<{ id: string; statement: string; status: string; actor: string; timestamp: string; reason?: string }>
  >([]);
  const [acceptDialogOpen, setAcceptDialogOpen] = useState(false);
  const [acceptEditedText, setAcceptEditedText] = useState('');
  const [acceptVerificationMethod, setAcceptVerificationMethod] = useState('Physical inspection & calibration verification');
  const [rejectDialogOpen, setRejectDialogOpen] = useState(false);
  const [rejectReason, setRejectReason] = useState('');
  const [aiSummary, setAiSummary] = useState<{ executiveNarrative: string; keyFindings: string[]; regulatoryConsideration: string } | null>(null);

  const [saving, setSaving] = useState(false);

  const loadWorkspace = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      if (!investigationId) {
        const listRes = await ApiClient.getIncidents({ limit: '25' });
        const list = listRes.items || [];
        setAvailableIncidents(list);
        setIncident(null);
        setInvestigation(null);
        return;
      }

      // investigationId prop is the active incidentId from /incidents/:incidentId/rca
      let inc: Incident | null = null;
      let inv: Investigation | null = null;

      try {
        inc = await ApiClient.getIncident(investigationId);
        if (inc.investigations && inc.investigations.length > 0) {
          inv = await ApiClient.getInvestigation(inc.investigations[0].id);
        }
      } catch {
        // Fallback: maybe investigationId actually IS an investigation UUID
        inv = await ApiClient.getInvestigation(investigationId);
        if (inv?.incident_id) {
          inc = await ApiClient.getIncident(inv.incident_id);
        }
      }

      setIncident(inc);
      setInvestigation(inv);

      if (inc) {
        const [evRes, histRes] = await Promise.allSettled([
          ApiClient.getIncidentEvidence(inc.id),
          ApiClient.getHistoricalMatches(inc.id),
        ]);
        if (evRes.status === 'fulfilled') setEvidenceDocs(evRes.value.items || []);
        if (histRes.status === 'fulfilled') setHistoricalMatches(histRes.value.matches || []);
      }

      const existingWhys = inv?.fiveWhys || [];
      setWhyForm((prev) => ({ ...prev, stepNumber: existingWhys.length + 1 }));
    } catch (err) {
      setError((err as Error).message || 'Unable to load RCA Workspace.');
    } finally {
      setLoading(false);
    }
  }, [investigationId]);

  useEffect(() => {
    loadWorkspace();
  }, [loadWorkspace]);

  const handleStartInvestigation = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!incident) return;
    setSaving(true);
    try {
      await ApiClient.startInvestigation(incident.id, {
        leadInvestigatorId: currentUser?.id,
        methodology: startMethodology,
        summary: startSummary.trim() || `Structured root cause investigation for ${incident.incident_number}`,
        containmentActions: startContainment.trim() || undefined,
      });
      pushToast({ type: 'success', title: 'Investigation Initiated' });
      await loadWorkspace();
    } catch (err) {
      pushToast({ type: 'error', title: 'Failed to Start Investigation', message: (err as Error).message });
    } finally {
      setSaving(false);
    }
  };

  const handleSaveWhyStep = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!investigation) return;
    setSaving(true);
    try {
      await ApiClient.addFiveWhys(investigation.id, {
        stepNumber: whyForm.stepNumber,
        whyQuestion: whyForm.whyQuestion.trim(),
        answer: whyForm.answer.trim(),
        evidenceDocumentId: whyForm.evidenceDocumentId || undefined,
      });
      setIsWhyModalOpen(false);
      setWhyForm({ stepNumber: (investigation.fiveWhys?.length || 0) + 2, whyQuestion: '', answer: '', evidenceDocumentId: '' });
      pushToast({ type: 'success', title: '5-Whys Step Recorded' });
      await loadWorkspace();
    } catch (err) {
      pushToast({ type: 'error', title: 'Failed to Save Why Step', message: (err as Error).message });
    } finally {
      setSaving(false);
    }
  };

  const handleAddFishbone = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!investigation) return;
    setSaving(true);
    try {
      await ApiClient.addFishbone(investigation.id, {
        category: fishboneForm.category,
        factor: fishboneForm.factor.trim(),
        isPrimaryCause: fishboneForm.isPrimaryCause,
        notes: fishboneForm.notes.trim() || undefined,
      });
      setIsFishboneOpen(false);
      setFishboneForm({ category: 'MACHINE', factor: '', isPrimaryCause: false, notes: '' });
      pushToast({ type: 'success', title: '6M Fishbone Factor Added' });
      await loadWorkspace();
    } catch (err) {
      pushToast({ type: 'error', title: 'Failed to Add Fishbone Factor', message: (err as Error).message });
    } finally {
      setSaving(false);
    }
  };

  const handleAddRootCause = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!investigation) return;
    setSaving(true);
    try {
      await ApiClient.addRootCause(investigation.id, {
        statement: causeForm.statement.trim(),
        category: causeForm.category,
        verificationMethod: causeForm.verificationMethod.trim(),
        isVerified: true,
      });
      setIsCauseModalOpen(false);
      setCauseForm({ statement: '', category: 'PROCESS_EQUIPMENT', verificationMethod: '' });
      pushToast({ type: 'success', title: 'Verified Root Cause Recorded' });
      await loadWorkspace();
    } catch (err) {
      pushToast({ type: 'error', title: 'Failed to Record Root Cause', message: (err as Error).message });
    } finally {
      setSaving(false);
    }
  };

  const handleGenerateAiHypothesis = async () => {
    if (!incident) return;
    setAiBusy(true);
    try {
      const [res, matchRes] = await Promise.allSettled([
        ApiClient.analyzeIncident(incident.id),
        ApiClient.getHistoricalMatches(incident.id),
      ]);
      if (res.status === 'fulfilled') {
        setAiSuggestion(res.value.suggestion);
        setAiModelName(res.value.modelName);
        setAiConfidence(res.value.modelConfidence);
        setAcceptEditedText(res.value.suggestion?.structured_content?.statement || '');
      } else {
        throw res.reason;
      }
      if (matchRes.status === 'fulfilled') {
        setHistoricalMatches(matchRes.value.matches || []);
      }
      pushToast({
        type: 'info',
        title: 'AI Hypothesis Generated (Non-Binding)',
        message: 'Human review is required before committing to RCA.',
      });
    } catch (err) {
      pushToast({ type: 'error', title: 'AI Analysis Failed', message: (err as Error).message });
    } finally {
      setAiBusy(false);
    }
  };

  const handleAcceptAiToRca = async () => {
    if (!aiSuggestion || !investigation) return;
    setSaving(true);
    try {
      const originalStatement = aiSuggestion.structured_content?.statement || '';
      const finalStatement = acceptEditedText.trim() || originalStatement;
      const wasEdited = finalStatement !== originalStatement;

      await ApiClient.submitAiFeedback(
        aiSuggestion.id,
        wasEdited ? 'EDITED_BEFORE_ACCEPT' : 'ACCEPTED_AS_IS',
        wasEdited ? { editedContent: finalStatement, usefulnessScore: 5 } : { usefulnessScore: 5 }
      );

      await ApiClient.addRootCause(investigation.id, {
        statement: finalStatement,
        category: aiSuggestion.structured_content?.category || 'PROCESS_EQUIPMENT',
        verificationMethod: acceptVerificationMethod.trim() || 'Investigator verification',
        isVerified: true,
      });

      const actorName = currentUser?.full_name || 'Authenticated Investigator';
      setAiDecisionLog((prev) => [
        {
          id: aiSuggestion.id,
          statement: finalStatement,
          status: wasEdited ? 'EDITED_BEFORE_ACCEPT' : 'ACCEPTED_AS_IS',
          actor: actorName,
          timestamp: new Date().toISOString(),
        },
        ...prev,
      ]);
      setAiSuggestion({ ...aiSuggestion, human_review_status: wasEdited ? 'MODIFIED' : 'ACCEPTED' });
      setAcceptDialogOpen(false);
      pushToast({ type: 'success', title: 'AI Hypothesis Verified & Committed to RCA' });
      await loadWorkspace();
    } catch (err) {
      pushToast({ type: 'error', title: 'Failed to Accept Hypothesis', message: (err as Error).message });
    } finally {
      setSaving(false);
    }
  };

  const handleRejectAi = async () => {
    if (!aiSuggestion || !rejectReason.trim()) return;
    setSaving(true);
    try {
      await ApiClient.submitAiFeedback(aiSuggestion.id, 'DISMISSED', {
        rejectionReason: rejectReason.trim(),
      });
      const actorName = currentUser?.full_name || 'Authenticated Investigator';
      setAiDecisionLog((prev) => [
        {
          id: aiSuggestion.id,
          statement: aiSuggestion.structured_content?.statement || '',
          status: 'REJECTED',
          actor: actorName,
          timestamp: new Date().toISOString(),
          reason: rejectReason.trim(),
        },
        ...prev,
      ]);
      setAiSuggestion({ ...aiSuggestion, human_review_status: 'REJECTED' });
      setRejectReason('');
      setRejectDialogOpen(false);
      pushToast({ type: 'warning', title: 'AI Hypothesis Rejected & Logged' });
    } catch (err) {
      pushToast({ type: 'error', title: 'Rejection Failed', message: (err as Error).message });
    } finally {
      setSaving(false);
    }
  };

  const handleGenerateSummary = async () => {
    if (!investigation) return;
    setAiBusy(true);
    try {
      const res = await ApiClient.getInvestigationSummary(investigation.id);
      setAiSummary(res.summary);
    } catch (err) {
      pushToast({ type: 'error', title: 'Summary Generation Failed', message: (err as Error).message });
    } finally {
      setAiBusy(false);
    }
  };

  if (loading) return <LoadingState message="Loading RCA Workspace & Investigation Telemetry..." />;
  if (error) return <ErrorState message={error} onRetry={loadWorkspace} />;

  if (!investigationId || !incident) {
    return (
      <div>
        <PageHeader
          title="RCA Workspace"
          subtitle="Select an incident to conduct 5 Whys, Ishikawa 6M Fishbone, and AI-assisted Root Cause Analysis."
          breadcrumbs={[{ label: 'Quality Operations' }, { label: 'RCA Workspace' }]}
          actions={
            <button type="button" className="at-btn at-btn-secondary" onClick={loadWorkspace}>
              <IconRefresh size={14} />
              <span>Refresh</span>
            </button>
          }
        />
        <div className="at-card" style={{ padding: '24px', maxWidth: '720px' }}>
          <h2 style={{ ...TYPOGRAPHY.sectionTitle, margin: '0 0 8px 0' }}>Select Quality Incident</h2>
          {availableIncidents.length === 0 ? (
            <EmptyState
              title="No incident selected"
              description="Open Incident Management to log or choose an incident for Root Cause Analysis."
              action={
                <button type="button" className="at-btn at-btn-primary" onClick={() => onNavigate('incidents')}>
                  Go to Incidents
                </button>
              }
            />
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', marginTop: '12px' }}>
              {availableIncidents.map((inc) => (
                <button
                  key={inc.id}
                  type="button"
                  onClick={() => onNavigate('root-cause', inc.id)}
                  style={{
                    textAlign: 'left',
                    padding: '12px 14px',
                    borderRadius: '8px',
                    border: `1px solid ${COLORS.border}`,
                    backgroundColor: '#FFFFFF',
                    cursor: 'pointer',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: '10px',
                  }}
                >
                  <div>
                    <div className="at-mono" style={{ fontWeight: 700, color: COLORS.primary }}>
                      {inc.incident_number}
                    </div>
                    <div style={{ fontSize: '13.5px', fontWeight: 600, color: COLORS.textMain }}>{inc.title}</div>
                  </div>
                  <StatusBadge status={inc.status} />
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    );
  }

  const fiveWhys: FiveWhysStep[] = investigation?.fiveWhys || [];
  const fishboneNodes: FishboneNode[] = investigation?.fishboneNodes || [];
  const rootCauses: RootCause[] = investigation?.rootCauses || [];

  return (
    <div>
      <PageHeader
        title="RCA Workspace"
        subtitle={`Root Cause Analysis and Investigation${incident ? ` • ${incident.incident_number}: ${incident.title}` : ''}`}
        breadcrumbs={[
          { label: 'Incidents', onClick: () => onNavigate('incidents') },
          ...(incident
            ? [{ label: incident.incident_number, onClick: () => onNavigate('incident-details', incident.id) }]
            : []),
          { label: 'RCA Workspace' },
        ]}
        actions={
          <button type="button" className="at-btn at-btn-secondary" onClick={loadWorkspace}>
            <IconRefresh size={14} />
            <span>Refresh</span>
          </button>
        }
      />

      {!investigation ? (
        <div className="at-card" style={{ padding: '24px', maxWidth: '680px' }}>
          <h2 style={{ ...TYPOGRAPHY.sectionTitle, margin: '0 0 6px 0' }}>Start Formal Investigation</h2>
          <p style={{ margin: '0 0 16px 0', fontSize: '13px', color: COLORS.textSecondary }}>
            No active investigation record exists for {incident?.incident_number || 'this incident'} yet. Initiate one to begin 5 Whys, Fishbone, and Root Cause verification.
          </p>
          <form onSubmit={handleStartInvestigation} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div>
              <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>Methodology</label>
              <select
                className="at-select"
                value={startMethodology}
                onChange={(e) => setStartMethodology(e.target.value as any)}
              >
                <option value="HYBRID">Hybrid (5 Whys + Ishikawa 6M)</option>
                <option value="FIVE_WHYS">5 Whys</option>
                <option value="FISHBONE">Ishikawa 6M Fishbone</option>
                <option value="FAULT_TREE">Fault Tree Analysis</option>
              </select>
            </div>
            <div>
              <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>Initial Containment Actions</label>
              <input
                type="text"
                className="at-input"
                placeholder="e.g., Quarantined affected lot and paused line..."
                value={startContainment}
                onChange={(e) => setStartContainment(e.target.value)}
              />
            </div>
            <div>
              <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>Investigation Scope & Narrative</label>
              <textarea
                className="at-textarea"
                rows={3}
                placeholder="Outline investigation objectives and testing plan..."
                value={startSummary}
                onChange={(e) => setStartSummary(e.target.value)}
              />
            </div>
            <div>
              <PermissionGuard>
                <button type="submit" className="at-btn at-btn-primary" disabled={saving}>
                  {saving ? 'Starting...' : 'Initiate Investigation'}
                </button>
              </PermissionGuard>
            </div>
          </form>
        </div>
      ) : (
        <div className="at-grid-2-1">
          {/* Left Main Workspace */}
          <div className="at-card" style={{ padding: '20px' }}>
            {/* 5 Tabs */}
            <div style={{ display: 'flex', gap: '4px', borderBottom: `1px solid ${COLORS.border}`, marginBottom: '18px', flexWrap: 'wrap' }}>
              {(
                [
                  { id: 'five-whys', label: `5 Whys (${fiveWhys.length})` },
                  { id: 'fishbone', label: `Fishbone Diagram (${fishboneNodes.length})` },
                  { id: 'evidence', label: `Data & Evidence (${evidenceDocs.length})` },
                  { id: 'history', label: 'Investigation History' },
                  { id: 'conclusion', label: `Conclusion (${rootCauses.length})` },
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

            {/* Tab 1: 5 Whys */}
            {activeTab === 'five-whys' && (
              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px' }}>
                  <div>
                    <h2 style={{ ...TYPOGRAPHY.cardTitle, margin: 0 }}>5-Whys Causal Progression</h2>
                    <div style={{ fontSize: '12px', color: COLORS.textSecondary }}>
                      Structured iterative questioning with evidence attachment & investigator attribution
                    </div>
                  </div>
                  <PermissionGuard>
                    <button
                      type="button"
                      className="at-btn at-btn-primary"
                      onClick={() => {
                        setWhyForm({
                          stepNumber: fiveWhys.length + 1,
                          whyQuestion: `Why ${fiveWhys.length + 1}`,
                          answer: '',
                          evidenceDocumentId: '',
                        });
                        setIsWhyModalOpen(true);
                      }}
                    >
                      + Add Why Step
                    </button>
                  </PermissionGuard>
                </div>

                {fiveWhys.length === 0 ? (
                  <EmptyState
                    title="No 5-Whys steps recorded"
                    description="Click + Add Why Step to begin causal questioning."
                  />
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                    {fiveWhys.map((step) => {
                      const linkedDoc = evidenceDocs.find((d) => d.document_id === step.evidence_document_id);
                      return (
                        <div
                          key={step.id}
                          style={{
                            padding: '14px',
                            borderRadius: '8px',
                            border: `1px solid ${COLORS.border}`,
                            backgroundColor: COLORS.surfaceMuted,
                          }}
                        >
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                            <span style={{ fontSize: '12px', fontWeight: 700, color: COLORS.primary }}>
                              WHY #{step.step_number}
                            </span>
                            <span style={{ fontSize: '11.5px', color: COLORS.textSecondary }}>
                              {investigation.lead_investigator_name} • {new Date(step.created_at).toLocaleString()}
                            </span>
                          </div>
                          <div style={{ fontWeight: 600, marginBottom: '4px' }}>{step.why_question}</div>
                          <div style={{ fontSize: '13.5px', color: COLORS.textMain }}>{step.answer}</div>
                          {linkedDoc && (
                            <div className="at-mono" style={{ fontSize: '11.5px', color: COLORS.primary, marginTop: '6px' }}>
                              Evidence: {linkedDoc.file_name || linkedDoc.document_code}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {/* Tab 2: Fishbone Diagram */}
            {activeTab === 'fishbone' && (
              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px' }}>
                  <div>
                    <h2 style={{ ...TYPOGRAPHY.cardTitle, margin: 0 }}>Ishikawa 6M Fishbone Analysis</h2>
                    <div style={{ fontSize: '12px', color: COLORS.textSecondary }}>
                      Categorized contributing factors across Man, Machine, Material, Method, Measurement, Environment
                    </div>
                  </div>
                  <PermissionGuard>
                    <button type="button" className="at-btn at-btn-primary" onClick={() => setIsFishboneOpen(true)}>
                      + Add 6M Factor
                    </button>
                  </PermissionGuard>
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '12px' }}>
                  {FISHBONE_CATEGORIES.map((cat) => {
                    const catNodes = fishboneNodes.filter((n) => n.category === cat);
                    return (
                      <div key={cat} style={{ padding: '12px', borderRadius: '8px', border: `1px solid ${COLORS.border}`, backgroundColor: COLORS.surfaceMuted }}>
                        <div style={{ fontSize: '11.5px', fontWeight: 700, color: COLORS.sidebar, marginBottom: '8px', letterSpacing: '0.04em' }}>
                          {cat} ({catNodes.length})
                        </div>
                        {catNodes.length === 0 ? (
                          <div style={{ fontSize: '12px', color: COLORS.textSecondary }}>No factors logged</div>
                        ) : (
                          catNodes.map((n) => (
                            <div
                              key={n.id}
                              style={{
                                padding: '8px',
                                borderRadius: '6px',
                                backgroundColor: '#FFFFFF',
                                border: `1px solid ${n.is_primary_cause ? COLORS.critical : COLORS.border}`,
                                marginBottom: '6px',
                                fontSize: '12.5px',
                              }}
                            >
                              <div style={{ fontWeight: 600 }}>{n.factor}</div>
                              {n.is_primary_cause && <StatusBadge status="PRIMARY CAUSE" />}
                            </div>
                          ))
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Tab 3: Data & Evidence */}
            {activeTab === 'evidence' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
                <div>
                  <h2 style={{ ...TYPOGRAPHY.cardTitle, margin: '0 0 8px 0' }}>Linked Objective Evidence</h2>
                  {evidenceDocs.length === 0 ? (
                    <EmptyState
                      title="No evidence attached to this incident"
                      description="Upload evidence in Evidence Center and attach it to this incident to cite it during RCA."
                    />
                  ) : (
                    evidenceDocs.map((ev) => (
                      <div key={ev.attachment_id || ev.document_id} style={{ padding: '12px', borderRadius: '8px', border: `1px solid ${COLORS.border}`, marginBottom: '8px' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                          <strong>{ev.file_name || ev.title}</strong>
                          <StatusBadge status={ev.virus_scan_status || 'CLEAN'} />
                        </div>
                        <div className="at-mono" style={{ fontSize: '11.5px', color: COLORS.textSecondary, marginTop: '4px' }}>
                          {ev.document_code} • v{ev.version_number} • SHA-256: {ev.sha256_checksum}
                        </div>
                      </div>
                    ))
                  )}
                </div>

                <div>
                  <h2 style={{ ...TYPOGRAPHY.cardTitle, margin: '0 0 8px 0' }}>Historical Vector Similarity Matches</h2>
                  {historicalMatches.length === 0 ? (
                    <div style={{ fontSize: '13px', color: COLORS.textSecondary }}>No historical incident vector matches found.</div>
                  ) : (
                    historicalMatches.map((m, idx) => (
                      <div key={m.incidentId || idx} style={{ padding: '10px 12px', borderRadius: '8px', border: `1px solid ${COLORS.border}`, marginBottom: '8px' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                          <span className="at-mono" style={{ fontWeight: 700, color: COLORS.primary }}>{m.incidentNumber}</span>
                          <span style={{ fontSize: '12px', fontWeight: 600, color: COLORS.ai }}>
                            {Math.round((m.similarityScore || 0) * 100)}% similarity
                          </span>
                        </div>
                        <div style={{ fontSize: '13px', fontWeight: 500 }}>{m.title}</div>
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}

            {/* Tab 4: Investigation History */}
            {activeTab === 'history' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                <div className="at-grid-2" style={{ padding: '14px', borderRadius: '8px', backgroundColor: COLORS.surfaceMuted, border: `1px solid ${COLORS.border}` }}>
                  <div>
                    <div style={TYPOGRAPHY.metadata}>Lead Investigator</div>
                    <div style={{ fontWeight: 600 }}>{investigation.lead_investigator_name}</div>
                  </div>
                  <div>
                    <div style={TYPOGRAPHY.metadata}>Status</div>
                    <StatusBadge status={investigation.status} />
                  </div>
                  <div>
                    <div style={TYPOGRAPHY.metadata}>Methodology</div>
                    <div style={{ fontWeight: 600 }}>{investigation.methodology.replace(/_/g, ' ')}</div>
                  </div>
                  <div>
                    <div style={TYPOGRAPHY.metadata}>Started At</div>
                    <div>{new Date(investigation.started_at).toLocaleString()}</div>
                  </div>
                </div>
                <div className="at-card" style={{ padding: '14px' }}>
                  <div style={TYPOGRAPHY.metadata}>Investigation Narrative</div>
                  <p style={{ margin: '6px 0 0 0', fontSize: '13.5px' }}>{investigation.summary}</p>
                </div>
                {investigation.containment_actions && (
                  <div className="at-card" style={{ padding: '14px' }}>
                    <div style={TYPOGRAPHY.metadata}>Containment Actions</div>
                    <p style={{ margin: '6px 0 0 0', fontSize: '13.5px' }}>{investigation.containment_actions}</p>
                  </div>
                )}
              </div>
            )}

            {/* Tab 5: Conclusion */}
            {activeTab === 'conclusion' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
                  <h2 style={{ ...TYPOGRAPHY.cardTitle, margin: 0 }}>Human-Verified Root Causes</h2>
                  <div style={{ display: 'flex', gap: '8px' }}>
                    <button type="button" className="at-btn at-btn-secondary" onClick={handleGenerateSummary} disabled={aiBusy}>
                      <IconSparkles size={14} color={COLORS.ai} />
                      <span>Draft Summary</span>
                    </button>
                    <PermissionGuard>
                      <button type="button" className="at-btn at-btn-primary" onClick={() => setIsCauseModalOpen(true)}>
                        + Record Verified Root Cause
                      </button>
                    </PermissionGuard>
                  </div>
                </div>

                {rootCauses.length === 0 ? (
                  <EmptyState
                    title="No formal root cause verified yet"
                    description="Verify findings from 5 Whys / Fishbone or review an AI hypothesis before recording."
                  />
                ) : (
                  rootCauses.map((rc) => (
                    <div key={rc.id} style={{ padding: '14px', borderRadius: '8px', border: `1px solid ${COLORS.border}`, backgroundColor: COLORS.successSoft }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                        <StatusBadge status={rc.is_verified ? 'VERIFIED' : 'PENDING'} />
                        <span style={{ fontSize: '11.5px', color: COLORS.textSecondary }}>
                          {rc.verified_by_name ? `Verified by ${rc.verified_by_name}` : ''}
                        </span>
                      </div>
                      <div style={{ fontWeight: 600, fontSize: '14px', marginBottom: '4px' }}>{rc.statement}</div>
                      <div style={{ fontSize: '12.5px', color: COLORS.textSecondary }}>
                        Verification Method: {rc.verification_method}
                      </div>
                    </div>
                  ))
                )}

                {aiSummary && (
                  <div style={{ padding: '14px', borderRadius: '8px', border: `1px solid #C7D2FE`, backgroundColor: COLORS.aiSoft }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '6px' }}>
                      <span style={{ fontSize: '12px', fontWeight: 700, color: COLORS.ai }}>AI-Assisted • Non-Binding Summary</span>
                      <span style={{ fontSize: '11px', color: COLORS.ai }}>Human Verification Required</span>
                    </div>
                    <p style={{ margin: '0 0 8px 0', fontSize: '13px' }}>{aiSummary.executiveNarrative}</p>
                    <div style={{ fontSize: '12px', color: COLORS.textSecondary }}>{aiSummary.regulatoryConsideration}</div>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Right Indigo AI Assistant Panel */}
          <aside
            className="at-card"
            style={{
              padding: '18px',
              borderColor: '#C7D2FE',
              borderTop: `3px solid ${COLORS.ai}`,
              backgroundColor: '#FFFFFF',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', marginBottom: '10px', flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <IconSparkles size={17} color={COLORS.ai} />
                <span style={{ fontSize: '15px', fontWeight: 700, color: COLORS.textMain }}>AI Assistant</span>
              </div>
              <span
                style={{
                  fontSize: '11px',
                  fontWeight: 700,
                  padding: '2px 8px',
                  borderRadius: '999px',
                  backgroundColor: COLORS.aiSoft,
                  color: COLORS.ai,
                  border: '1px solid #C7D2FE',
                }}
              >
                AI-Assisted • Non-Binding
              </span>
            </div>

            <div
              style={{
                padding: '9px 11px',
                borderRadius: '7px',
                backgroundColor: COLORS.warningSoft,
                border: '1px solid #FDE68A',
                fontSize: '11.5px',
                fontWeight: 600,
                color: '#92400E',
                marginBottom: '12px',
              }}
            >
              Human Verification Required — AI suggestions are advisory only and never auto-approve RCA or close incidents.
            </div>

            <button
              type="button"
              className="at-btn at-btn-ai"
              style={{ width: '100%', marginBottom: '14px' }}
              disabled={aiBusy || !incident}
              onClick={handleGenerateAiHypothesis}
            >
              <IconSparkles size={14} />
              <span>{aiBusy ? 'Analyzing Incident...' : 'Generate AI Hypothesis'}</span>
            </button>

            {aiSuggestion ? (
              <div
                style={{
                  padding: '14px',
                  borderRadius: '8px',
                  backgroundColor: COLORS.aiSoft,
                  border: '1px solid #C7D2FE',
                  marginBottom: '14px',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px', gap: '6px', flexWrap: 'wrap' }}>
                  <span style={{ fontSize: '11px', fontWeight: 700, color: COLORS.ai }}>
                    {aiModelName || 'Gemini Model'} {aiConfidence ? `• ${Math.round(aiConfidence * 100)}% Confidence (pgvector)` : '• pgvector RAG'}
                  </span>
                  <StatusBadge status={aiSuggestion.human_review_status} />
                </div>
                <p style={{ margin: '0 0 8px 0', fontSize: '13px', fontWeight: 600, color: COLORS.textMain }}>
                  {aiSuggestion.structured_content?.statement || 'No hypothesis statement returned.'}
                </p>
                {aiSuggestion.structured_content?.rationale && (
                  <details style={{ marginBottom: '8px' }}>
                    <summary style={{ fontSize: '11.5px', fontWeight: 700, color: COLORS.ai, cursor: 'pointer' }}>
                      Why AI Suggested This (Citations & Context)
                    </summary>
                    <p style={{ margin: '6px 0 0 0', fontSize: '12px', color: COLORS.textSecondary, lineHeight: 1.45 }}>
                      {aiSuggestion.structured_content.rationale}
                    </p>
                  </details>
                )}
                {evidenceDocs.length > 0 && (
                  <div style={{ fontSize: '11.5px', color: COLORS.textSecondary, marginBottom: '10px' }}>
                    Accessible Evidence:{' '}
                    <span className="at-mono" style={{ color: COLORS.primary }}>
                      {evidenceDocs[0].file_name || evidenceDocs[0].document_code}
                    </span>
                  </div>
                )}

                {historicalMatches.length > 0 && (
                  <div style={{ marginBottom: '10px', padding: '8px 10px', borderRadius: '6px', backgroundColor: '#FFFFFF', border: '1px solid #C7D2FE' }}>
                    <div style={{ fontSize: '10.5px', fontWeight: 700, textTransform: 'uppercase', color: COLORS.ai, marginBottom: '4px' }}>
                      pgvector Historical Matches ({historicalMatches.length})
                    </div>
                    {historicalMatches.slice(0, 3).map((m) => (
                      <div key={m.incidentId} style={{ fontSize: '11.5px', color: COLORS.textMain, display: 'flex', justifyContent: 'space-between', gap: '6px', marginTop: '3px' }}>
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          <strong className="at-mono">{m.incidentNumber}</strong> — {m.title}
                        </span>
                        <span className="at-mono" style={{ fontWeight: 700, color: COLORS.ai, flexShrink: 0 }}>
                          {Math.round((m.similarityScore || 0) * 100)}%
                        </span>
                      </div>
                    ))}
                  </div>
                )}

                {aiSuggestion.human_review_status === 'PENDING_REVIEW' && (
                  <PermissionGuard>
                    <div style={{ display: 'flex', gap: '8px' }}>
                      <button
                        type="button"
                        className="at-btn at-btn-success"
                        style={{ flex: 1, padding: '7px 10px', fontSize: '12px' }}
                        onClick={() => {
                          setAcceptEditedText(aiSuggestion.structured_content?.statement || '');
                          setAcceptDialogOpen(true);
                        }}
                      >
                        <IconCheckCircle size={14} />
                        <span>Accept to RCA</span>
                      </button>
                      <button
                        type="button"
                        className="at-btn at-btn-secondary"
                        style={{ flex: 1, padding: '7px 10px', fontSize: '12px', color: COLORS.critical, borderColor: '#FECACA' }}
                        onClick={() => setRejectDialogOpen(true)}
                      >
                        <IconXCircle size={14} />
                        <span>Reject</span>
                      </button>
                    </div>
                  </PermissionGuard>
                )}
              </div>
            ) : (
              <div style={{ fontSize: '12.5px', color: COLORS.textSecondary, marginBottom: '12px' }}>
                Click <strong>Generate AI Hypothesis</strong> to request non-binding decision support grounded in this incident&apos;s telemetry.
              </div>
            )}

            {aiDecisionLog.length > 0 && (
              <div>
                <div style={{ fontSize: '11.5px', fontWeight: 700, color: COLORS.textSecondary, textTransform: 'uppercase', marginBottom: '6px' }}>
                  Human Review Audit Log
                </div>
                {aiDecisionLog.map((d, i) => (
                  <div key={`${d.id}-${i}`} style={{ padding: '8px 10px', borderRadius: '6px', border: `1px solid ${COLORS.border}`, fontSize: '12px', marginBottom: '6px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                      <StatusBadge status={d.status} />
                      <span style={{ fontSize: '11px', color: COLORS.textSecondary }}>{d.actor}</span>
                    </div>
                    <div style={{ marginTop: '4px' }}>{d.statement}</div>
                    {d.reason && <div style={{ color: COLORS.critical, marginTop: '2px' }}>Reason: {d.reason}</div>}
                  </div>
                ))}
              </div>
            )}
          </aside>
        </div>
      )}

      {/* Add Why Modal */}
      <Modal isOpen={isWhyModalOpen} title="Add 5-Whys Investigation Step" onClose={() => setIsWhyModalOpen(false)} width="520px">
        <form onSubmit={handleSaveWhyStep} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <div>
            <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>Step Number</label>
            <input
              type="number"
              min={1}
              max={10}
              className="at-input"
              value={whyForm.stepNumber}
              onChange={(e) => setWhyForm({ ...whyForm, stepNumber: parseInt(e.target.value, 10) || 1 })}
            />
          </div>
          <div>
            <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>Why Question *</label>
            <input
              type="text"
              className="at-input"
              required
              placeholder="e.g., Why did laser energy drop during weld cycle?"
              value={whyForm.whyQuestion}
              onChange={(e) => setWhyForm({ ...whyForm, whyQuestion: e.target.value })}
            />
          </div>
          <div>
            <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>Finding / Answer *</label>
            <textarea
              className="at-textarea"
              rows={3}
              required
              placeholder="Document objective finding..."
              value={whyForm.answer}
              onChange={(e) => setWhyForm({ ...whyForm, answer: e.target.value })}
            />
          </div>
          <div>
            <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>Supporting Evidence Document (Optional)</label>
            <select
              className="at-select"
              value={whyForm.evidenceDocumentId}
              onChange={(e) => setWhyForm({ ...whyForm, evidenceDocumentId: e.target.value })}
            >
              <option value="">None linked</option>
              {evidenceDocs.map((ev) => (
                <option key={ev.document_id} value={ev.document_id}>
                  {ev.document_code} — {ev.file_name || ev.title}
                </option>
              ))}
            </select>
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
            <button type="button" className="at-btn at-btn-secondary" onClick={() => setIsWhyModalOpen(false)}>Cancel</button>
            <button type="submit" className="at-btn at-btn-primary" disabled={saving}>Save Step</button>
          </div>
        </form>
      </Modal>

      {/* Add Fishbone Modal */}
      <Modal isOpen={isFishboneOpen} title="Add Ishikawa 6M Factor" onClose={() => setIsFishboneOpen(false)} width="480px">
        <form onSubmit={handleAddFishbone} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <div>
            <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>6M Category</label>
            <select
              className="at-select"
              value={fishboneForm.category}
              onChange={(e) => setFishboneForm({ ...fishboneForm, category: e.target.value as FishboneNode['category'] })}
            >
              {FISHBONE_CATEGORIES.map((c) => (
                <option key={c} value={c}>{c}</option>
              ))}
            </select>
          </div>
          <div>
            <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>Contributing Factor *</label>
            <input
              type="text"
              className="at-input"
              required
              value={fishboneForm.factor}
              onChange={(e) => setFishboneForm({ ...fishboneForm, factor: e.target.value })}
            />
          </div>
          <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px' }}>
            <input
              type="checkbox"
              checked={fishboneForm.isPrimaryCause}
              onChange={(e) => setFishboneForm({ ...fishboneForm, isPrimaryCause: e.target.checked })}
            />
            <span>Flag as Primary Contributing Cause</span>
          </label>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
            <button type="button" className="at-btn at-btn-secondary" onClick={() => setIsFishboneOpen(false)}>Cancel</button>
            <button type="submit" className="at-btn at-btn-primary" disabled={saving}>Add Factor</button>
          </div>
        </form>
      </Modal>

      {/* Add Root Cause Modal */}
      <Modal isOpen={isCauseModalOpen} title="Record Verified Root Cause" onClose={() => setIsCauseModalOpen(false)} width="520px">
        <form onSubmit={handleAddRootCause} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <div>
            <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>Root Cause Statement *</label>
            <textarea
              className="at-textarea"
              rows={3}
              required
              value={causeForm.statement}
              onChange={(e) => setCauseForm({ ...causeForm, statement: e.target.value })}
            />
          </div>
          <div>
            <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>Category</label>
            <select
              className="at-select"
              value={causeForm.category}
              onChange={(e) => setCauseForm({ ...causeForm, category: e.target.value })}
            >
              <option value="PROCESS_EQUIPMENT">Process / Equipment</option>
              <option value="DESIGN_DEFECT">Design Defect</option>
              <option value="MATERIAL_SUPPLIER">Material / Supplier</option>
              <option value="TRAINING_HUMAN_FACTOR">Training / Human Factor</option>
              <option value="SOFTWARE_FIRMWARE">Software / Firmware</option>
            </select>
          </div>
          <div>
            <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>Objective Verification Method *</label>
            <input
              type="text"
              className="at-input"
              required
              value={causeForm.verificationMethod}
              onChange={(e) => setCauseForm({ ...causeForm, verificationMethod: e.target.value })}
            />
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
            <button type="button" className="at-btn at-btn-secondary" onClick={() => setIsCauseModalOpen(false)}>Cancel</button>
            <button type="submit" className="at-btn at-btn-primary" disabled={saving}>Confirm & Save</button>
          </div>
        </form>
      </Modal>

      {/* Accept AI Hypothesis Confirmation Dialog */}
      <ConfirmationDialog
        isOpen={acceptDialogOpen}
        title="Verify & Accept AI Hypothesis to RCA"
        message={`By confirming, ${currentUser?.full_name || 'the investigator'} attests that this hypothesis has been independently verified against objective evidence.`}
        confirmLabel="Verify & Commit to RCA"
        busy={saving}
        onConfirm={handleAcceptAiToRca}
        onCancel={() => setAcceptDialogOpen(false)}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          {acceptEditedText.trim() !== (aiSuggestion?.structured_content?.statement || '').trim() && (
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', padding: '8px 10px', borderRadius: '6px', backgroundColor: COLORS.aiSoft, border: '1px solid #C7D2FE', flexWrap: 'wrap' }}>
              <span style={{ fontSize: '11.5px', fontWeight: 600, color: COLORS.ai }}>Human-in-the-Loop Modification Detected</span>
              <StatusBadge status="EDITED_BEFORE_ACCEPT" />
            </div>
          )}
          <div>
            <label style={{ display: 'block', fontSize: '12px', fontWeight: 600, marginBottom: '4px' }}>Verified Root Cause Statement</label>
            <textarea
              className="at-textarea"
              rows={3}
              value={acceptEditedText}
              onChange={(e) => setAcceptEditedText(e.target.value)}
            />
          </div>
          <div>
            <label style={{ display: 'block', fontSize: '12px', fontWeight: 600, marginBottom: '4px' }}>Verification Method</label>
            <input
              type="text"
              className="at-input"
              value={acceptVerificationMethod}
              onChange={(e) => setAcceptVerificationMethod(e.target.value)}
            />
          </div>
        </div>
      </ConfirmationDialog>

      {/* Reject AI Hypothesis Confirmation Dialog */}
      <ConfirmationDialog
        isOpen={rejectDialogOpen}
        title="Reject AI Hypothesis"
        message="Provide a justification for rejecting this non-binding AI suggestion. The original AI output and decision will remain in the audit record."
        confirmLabel="Confirm Rejection"
        variant="danger"
        busy={saving}
        onConfirm={handleRejectAi}
        onCancel={() => setRejectDialogOpen(false)}
      >
        <textarea
          className="at-textarea"
          rows={3}
          required
          placeholder="Document technical reason for rejection..."
          value={rejectReason}
          onChange={(e) => setRejectReason(e.target.value)}
        />
      </ConfirmationDialog>
    </div>
  );
};
