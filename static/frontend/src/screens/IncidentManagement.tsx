import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ScreenId, useAppContext } from '../context/AppContext';
import { ApiClient } from '../services/api';
import { COLORS, TYPOGRAPHY } from '../styles/theme';
import { CAPA, Incident, IncidentSeverity, IncidentStatus } from '../types';
import {
  ActivityTimeline,
  DataTable,
  DateRangePicker,
  ErrorState,
  LoadingState,
  Modal,
  PageHeader,
  PermissionGuard,
  SearchFilter,
  SeverityBadge,
  SlideOverDrawer,
  StatusBadge,
} from '../components/Common';
import { IconCheckCircle, IconDownload, IconExternalLink, IconGitBranch, IconRefresh } from '../components/Icons';

interface IncidentManagementProps {
  onNavigate: (screen: ScreenId, entityId?: string) => void;
}

const ALL_INCIDENT_STATUSES: IncidentStatus[] = [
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

export const IncidentManagement: React.FC<IncidentManagementProps> = ({ onNavigate }) => {
  const { users, hasPermission, pushToast } = useAppContext();

  const [incidents, setIncidents] = useState<Incident[]>([]);
  const [capas, setCapas] = useState<CAPA[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Filters
  const [searchTerm, setSearchTerm] = useState('');
  const [productClassFilter, setProductClassFilter] = useState('ALL');
  const [severityFilter, setSeverityFilter] = useState('ALL');
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [investigatorFilter, setInvestigatorFilter] = useState('ALL');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');

  // Create Modal
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createForm, setCreateForm] = useState({
    title: '',
    description: '',
    severity: 'CRITICAL' as IncidentSeverity,
    source: 'PRODUCTION_LINE',
    occurrenceDate: new Date().toISOString().split('T')[0],
    patientImpactLevel: 'NO_PATIENT_IMPACT',
    rpnScore: '',
    isMdrReportable: false,
    mdrRationale: '',
  });

  // Right-Side Detail Drawer
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerLoading, setDrawerLoading] = useState(false);
  const [selectedIncident, setSelectedIncident] = useState<Incident | null>(null);
  const [drawerEvidence, setDrawerEvidence] = useState<any[]>([]);
  const [drawerTab, setDrawerTab] = useState<'overview' | 'containment' | 'mdr' | 'investigation' | 'evidence' | 'history'>('overview');

  // Drawer actions
  const [assigneeId, setAssigneeId] = useState('');
  const [assignNotes, setAssignNotes] = useState('');
  const [transitionTo, setTransitionTo] = useState<IncidentStatus>('INVESTIGATING');
  const [transitionReason, setTransitionReason] = useState('');
  const [actionBusy, setActionBusy] = useState(false);

  const loadIncidents = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [incRes, capaRes] = await Promise.allSettled([
        ApiClient.getIncidents({ limit: '100' }),
        ApiClient.getCapas({ limit: '100' }),
      ]);
      if (incRes.status === 'fulfilled') {
        setIncidents(incRes.value.items || []);
      } else {
        setError(incRes.reason?.message || 'Failed to load incidents');
      }
      if (capaRes.status === 'fulfilled') {
        setCapas(capaRes.value.items || []);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadIncidents();
  }, [loadIncidents]);

  const openIncidentDrawer = async (incidentId: string) => {
    setDrawerOpen(true);
    setDrawerLoading(true);
    setDrawerTab('overview');
    try {
      const [detail, evRes] = await Promise.allSettled([
        ApiClient.getIncident(incidentId),
        ApiClient.getIncidentEvidence(incidentId),
      ]);
      if (detail.status === 'fulfilled') {
        setSelectedIncident(detail.value);
        setAssigneeId(detail.value.assigned_to_id || '');
        setTransitionTo(detail.value.status === 'SUBMITTED' ? 'INVESTIGATING' : detail.value.status);
      }
      if (evRes.status === 'fulfilled') {
        setDrawerEvidence(evRes.value.items || []);
      }
    } catch (err) {
      pushToast({ type: 'error', title: 'Error Loading Incident', message: (err as Error).message });
    } finally {
      setDrawerLoading(false);
    }
  };

  const handleCreateIncident = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreating(true);
    try {
      const created = await ApiClient.createIncident({
        title: createForm.title.trim(),
        description: createForm.description.trim(),
        source: createForm.source,
        severity: createForm.severity,
        occurrenceDate: new Date(createForm.occurrenceDate).toISOString(),
        patientImpactLevel: createForm.patientImpactLevel,
        rpnScore: createForm.rpnScore ? parseInt(createForm.rpnScore, 10) : undefined,
        isMdrReportable: createForm.isMdrReportable,
        mdrRationale: createForm.isMdrReportable ? createForm.mdrRationale.trim() : undefined,
      });
      setIsCreateOpen(false);
      setCreateForm({
        title: '',
        description: '',
        severity: 'CRITICAL',
        source: 'PRODUCTION_LINE',
        occurrenceDate: new Date().toISOString().split('T')[0],
        patientImpactLevel: 'NO_PATIENT_IMPACT',
        rpnScore: '',
        isMdrReportable: false,
        mdrRationale: '',
      });
      pushToast({ type: 'success', title: 'Incident Created', message: `${created.incidentNumber} logged.` });
      await loadIncidents();
      await openIncidentDrawer(created.incidentId);
    } catch (err) {
      pushToast({ type: 'error', title: 'Incident Creation Failed', message: (err as Error).message });
    } finally {
      setCreating(false);
    }
  };

  const handleAssign = async () => {
    if (!selectedIncident || !assigneeId) return;
    setActionBusy(true);
    try {
      await ApiClient.assignIncident(selectedIncident.id, assigneeId, assignNotes.trim() || undefined);
      setAssignNotes('');
      pushToast({ type: 'success', title: 'Investigator Assigned' });
      await openIncidentDrawer(selectedIncident.id);
      await loadIncidents();
    } catch (err) {
      pushToast({ type: 'error', title: 'Assignment Failed', message: (err as Error).message });
    } finally {
      setActionBusy(false);
    }
  };

  const handleTransition = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedIncident || !transitionReason.trim()) return;
    setActionBusy(true);
    try {
      await ApiClient.transitionIncident(selectedIncident.id, transitionTo, transitionReason.trim());
      setTransitionReason('');
      pushToast({ type: 'success', title: 'Status Transition Recorded', message: `Transitioned to ${transitionTo}` });
      await openIncidentDrawer(selectedIncident.id);
      await loadIncidents();
    } catch (err) {
      pushToast({ type: 'error', title: 'Transition Rejected', message: (err as Error).message });
    } finally {
      setActionBusy(false);
    }
  };

  const filteredIncidents = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return incidents.filter((inc) => {
      if (severityFilter !== 'ALL' && inc.severity !== severityFilter) return false;
      if (statusFilter !== 'ALL' && inc.status !== statusFilter) return false;
      if (investigatorFilter !== 'ALL' && (inc.assigned_to_name || '') !== investigatorFilter) return false;

      if (productClassFilter !== 'ALL') {
        const classes = (inc.devices || []).map((d) => (d.classification || '').toUpperCase());
        if (!classes.some((c) => c.includes(productClassFilter))) return false;
      }

      if (startDate && inc.occurrence_date && inc.occurrence_date.slice(0, 10) < startDate) return false;
      if (endDate && inc.occurrence_date && inc.occurrence_date.slice(0, 10) > endDate) return false;

      if (q) {
        const udis = (inc.devices || []).map((d) => `${d.udi_di} ${d.lot_number || ''}`).join(' ').toLowerCase();
        const matches =
          inc.incident_number.toLowerCase().includes(q) ||
          inc.title.toLowerCase().includes(q) ||
          udis.includes(q);
        if (!matches) return false;
      }
      return true;
    });
  }, [incidents, searchTerm, productClassFilter, severityFilter, statusFilter, investigatorFilter, startDate, endDate]);

  const relatedCapas = useMemo(() => {
    if (!selectedIncident) return [];
    return capas.filter(
      (c) => c.incident_id === selectedIncident.id || c.incident_number === selectedIncident.incident_number
    );
  }, [capas, selectedIncident]);

  return (
    <div>
      <PageHeader
        title="Incident Management"
        subtitle="Track, investigate and manage quality incidents."
        breadcrumbs={[{ label: 'Quality Operations' }, { label: 'Incident Management' }]}
        actions={
          <>
            <button type="button" className="at-btn at-btn-secondary" onClick={loadIncidents}>
              <IconRefresh size={14} />
              <span>Refresh</span>
            </button>
            <button
              type="button"
              className="at-btn at-btn-secondary"
              disabled={filteredIncidents.length === 0}
              onClick={() => {
                const csvEscape = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
                const header = ['Incident #', 'Title', 'Severity', 'Status', 'MDR Reportable', 'Occurrence Date', 'Assignee'];
                const lines = [
                  header.join(','),
                  ...filteredIncidents.map((inc) =>
                    [
                      inc.incident_number,
                      inc.title,
                      inc.severity,
                      inc.status,
                      inc.is_mdr_reportable ? 'YES' : 'NO',
                      inc.occurrence_date,
                      inc.assigned_to_name || 'Unassigned',
                    ]
                      .map(csvEscape)
                      .join(',')
                  ),
                ];
                const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = `audittrail-incidents-${new Date().toISOString().slice(0, 10)}.csv`;
                a.click();
                URL.revokeObjectURL(url);
                pushToast({ type: 'success', title: 'Incidents Exported', message: `${filteredIncidents.length} incidents exported to CSV.` });
              }}
            >
              <IconDownload size={14} />
              <span>Export CSV</span>
            </button>
            <PermissionGuard>
              <button
                type="button"
                className="at-btn at-btn-primary"
                onClick={() => setIsCreateOpen(true)}
              >
                + New Incident
              </button>
            </PermissionGuard>
          </>
        }
      />

      {/* Multi-Facet Filter Bar */}
      <div className="at-card" style={{ padding: '16px', marginBottom: '18px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
        <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'center' }}>
          <SearchFilter
            value={searchTerm}
            onChange={setSearchTerm}
            placeholder="Search by Incident ID, title, UDI, or Lot Number..."
            minWidth="260px"
          />
          <select
            aria-label="Product Classification"
            className="at-select at-filter-select"
            style={{ width: '165px' }}
            value={productClassFilter}
            onChange={(e) => setProductClassFilter(e.target.value)}
          >
            <option value="ALL">Class: All Devices</option>
            <option value="CLASS_I">Class I</option>
            <option value="CLASS_II">Class II</option>
            <option value="CLASS_III">Class III</option>
          </select>
          <select
            aria-label="Severity Filter"
            className="at-select at-filter-select"
            style={{ width: '150px' }}
            value={severityFilter}
            onChange={(e) => setSeverityFilter(e.target.value)}
          >
            <option value="ALL">Severity: All</option>
            <option value="CRITICAL">CRITICAL</option>
            <option value="MAJOR">MAJOR</option>
            <option value="MINOR">MINOR</option>
            <option value="NEGLIGIBLE">NEGLIGIBLE</option>
          </select>
          <select
            aria-label="Incident Status Filter"
            className="at-select at-filter-select"
            style={{ width: '185px' }}
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
          >
            <option value="ALL">Status: All</option>
            {ALL_INCIDENT_STATUSES.map((st) => (
              <option key={st} value={st}>
                {st.replace(/_/g, ' ')}
              </option>
            ))}
          </select>
        </div>

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <select
              aria-label="Assigned Investigator Filter"
              className="at-select at-filter-select"
              style={{ width: '210px' }}
              value={investigatorFilter}
              onChange={(e) => setInvestigatorFilter(e.target.value)}
            >
              <option value="ALL">Investigator: All</option>
              {users.map((u) => (
                <option key={u.id} value={u.full_name}>
                  {u.full_name}
                </option>
              ))}
            </select>
            <DateRangePicker
              startDate={startDate}
              endDate={endDate}
              onStartChange={setStartDate}
              onEndChange={setEndDate}
            />
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            {(() => {
              const activeCount =
                (searchTerm.trim() ? 1 : 0) +
                (productClassFilter !== 'ALL' ? 1 : 0) +
                (severityFilter !== 'ALL' ? 1 : 0) +
                (statusFilter !== 'ALL' ? 1 : 0) +
                (investigatorFilter !== 'ALL' ? 1 : 0) +
                (startDate ? 1 : 0) +
                (endDate ? 1 : 0);
              return activeCount > 0 ? (
                <button
                  type="button"
                  className="at-btn at-btn-ghost"
                  style={{ padding: '4px 10px', fontSize: '12px', color: COLORS.primary }}
                  onClick={() => {
                    setSearchTerm('');
                    setProductClassFilter('ALL');
                    setSeverityFilter('ALL');
                    setStatusFilter('ALL');
                    setInvestigatorFilter('ALL');
                    setStartDate('');
                    setEndDate('');
                  }}
                >
                  Clear Filters ({activeCount})
                </button>
              ) : null;
            })()}
            <div style={{ fontSize: '12.5px', color: COLORS.textSecondary, fontWeight: 500 }}>
              Showing <strong>{filteredIncidents.length}</strong> of {incidents.length} incidents
            </div>
          </div>
        </div>
      </div>

      {error && (
        <div style={{ marginBottom: '16px' }}>
          <ErrorState message={error} onRetry={loadIncidents} />
        </div>
      )}

      {loading ? (
        <LoadingState message="Loading Incident Registry..." />
      ) : (
        <div className="at-card" style={{ overflow: 'hidden' }}>
          <DataTable
            keyExtractor={(row) => row.id}
            rows={filteredIncidents}
            onRowClick={(row) => openIncidentDrawer(row.id)}
            emptyTitle="No matching incidents"
            emptyDescription="Clear active filters or click + New Incident to log a non-conformance."
            columns={[
              {
                key: 'incident_number',
                header: 'Incident ID',
                render: (row) => (
                  <div>
                    <div className="at-mono" style={{ fontWeight: 700, color: COLORS.primary }}>
                      {row.incident_number}
                    </div>
                    <div style={{ fontSize: '11px', color: COLORS.textSecondary }}>
                      {row.occurrence_date ? new Date(row.occurrence_date).toLocaleDateString() : '—'}
                    </div>
                  </div>
                ),
              },
              {
                key: 'title',
                header: 'Title & Source',
                render: (row) => (
                  <div>
                    <div style={{ fontWeight: 600, color: COLORS.textMain }}>{row.title}</div>
                    <div style={{ fontSize: '11.5px', color: COLORS.textSecondary }}>
                      {row.source?.replace(/_/g, ' ')} {row.is_mdr_reportable ? '• MDR Reportable' : ''}
                    </div>
                  </div>
                ),
              },
              {
                key: 'severity',
                header: 'Severity',
                render: (row) => <SeverityBadge severity={row.severity} />,
              },
              {
                key: 'status',
                header: 'Status',
                render: (row) => <StatusBadge status={row.status} />,
              },
              {
                key: 'assigned',
                header: 'Investigator',
                render: (row) => (
                  <span style={{ fontSize: '12.5px', color: row.assigned_to_name ? COLORS.textMain : COLORS.textSecondary }}>
                    {row.assigned_to_name || 'Unassigned'}
                  </span>
                ),
              },
              {
                key: 'actions',
                header: 'Actions',
                render: (row) => (
                  <div style={{ display: 'flex', gap: '6px' }}>
                    <button
                      type="button"
                      className="at-btn at-btn-secondary"
                      style={{ padding: '4px 10px', fontSize: '12px' }}
                      onClick={(e) => {
                        e.stopPropagation();
                        openIncidentDrawer(row.id);
                      }}
                    >
                      Inspect
                    </button>
                    <button
                      type="button"
                      className="at-btn at-btn-ghost"
                      style={{ padding: '4px 8px', fontSize: '12px' }}
                      onClick={(e) => {
                        e.stopPropagation();
                        onNavigate('root-cause', row.id);
                      }}
                      title="Open RCA Workspace"
                    >
                      <IconGitBranch size={14} />
                    </button>
                  </div>
                ),
              },
            ]}
          />
        </div>
      )}

      {/* Right-Side Incident Detail Drawer */}
      <SlideOverDrawer
        isOpen={drawerOpen}
        title={selectedIncident ? `${selectedIncident.incident_number} — ${selectedIncident.title}` : 'Incident Record'}
        subtitle={
          selectedIncident
            ? `Reported ${new Date(selectedIncident.created_at).toLocaleString()} by ${selectedIncident.reported_by_name || 'QA Intake'}`
            : undefined
        }
        onClose={() => setDrawerOpen(false)}
        width="700px"
      >
        {drawerLoading || !selectedIncident ? (
          <LoadingState message="Loading incident details & traceability..." />
        ) : (
          <div>
            {/* Top Quick Actions */}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', marginBottom: '14px', flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                <SeverityBadge severity={selectedIncident.severity} />
                <StatusBadge status={selectedIncident.status} />
                {selectedIncident.is_mdr_reportable && <StatusBadge status="MDR REPORTABLE" />}
              </div>
              <div style={{ display: 'flex', gap: '8px' }}>
                <button
                  type="button"
                  className="at-btn at-btn-secondary"
                  style={{ padding: '6px 10px', fontSize: '12px' }}
                  onClick={() => {
                    setDrawerOpen(false);
                    onNavigate('incident-details', selectedIncident.id);
                  }}
                >
                  <IconExternalLink size={13} />
                  <span>Full View</span>
                </button>
                <button
                  type="button"
                  className="at-btn at-btn-primary"
                  style={{ padding: '6px 10px', fontSize: '12px' }}
                  onClick={() => {
                    setDrawerOpen(false);
                    onNavigate('root-cause', selectedIncident.id);
                  }}
                >
                  <IconGitBranch size={13} />
                  <span>Open RCA</span>
                </button>
              </div>
            </div>

            {/* 6 Drawer Tabs */}
            <div style={{ display: 'flex', gap: '4px', borderBottom: `1px solid ${COLORS.border}`, marginBottom: '16px', overflowX: 'auto' }}>
              {(
                [
                  { id: 'overview', label: 'Overview' },
                  { id: 'containment', label: 'Containment' },
                  { id: 'mdr', label: 'MDR Screening' },
                  { id: 'investigation', label: 'Investigation' },
                  { id: 'evidence', label: `Evidence (${drawerEvidence.length})` },
                  { id: 'history', label: 'History' },
                ] as const
              ).map((t) => (
                <button
                  key={t.id}
                  type="button"
                  className={`at-tab-btn ${drawerTab === t.id ? 'active' : ''}`}
                  onClick={() => setDrawerTab(t.id)}
                >
                  {t.label}
                </button>
              ))}
            </div>

            {/* Tab 1: Overview */}
            {drawerTab === 'overview' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
                <div style={{ padding: '14px', borderRadius: '8px', backgroundColor: COLORS.surfaceMuted, border: `1px solid ${COLORS.border}` }}>
                  <div style={TYPOGRAPHY.metadata}>Description</div>
                  <p style={{ margin: '6px 0 0 0', fontSize: '13.5px', lineHeight: 1.55 }}>{selectedIncident.description}</p>
                </div>

                {/* Device Traceability */}
                <div>
                  <div style={{ fontSize: '13px', fontWeight: 700, marginBottom: '8px' }}>Affected Device & Lot Traceability</div>
                  {(selectedIncident.devices || []).length === 0 ? (
                    <div style={{ fontSize: '12.5px', color: COLORS.textSecondary }}>No device/lot records linked to this incident.</div>
                  ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                      {selectedIncident.devices!.map((dev) => (
                        <div
                          key={dev.id}
                          className="at-grid-2"
                          style={{
                            padding: '10px 12px',
                            borderRadius: '8px',
                            border: `1px solid ${COLORS.border}`,
                            gap: '8px',
                            fontSize: '12.5px',
                          }}
                        >
                          <div>
                            <strong>Model:</strong> {dev.device_model} ({dev.classification})
                          </div>
                          <div>
                            <strong>UDI:</strong> <span className="at-mono">{dev.udi_di}</span>
                          </div>
                          <div>
                            <strong>Lot #:</strong> <span className="at-mono">{dev.lot_number || '—'}</span>
                          </div>
                          <div>
                            <strong>Qty Affected:</strong> {dev.quantity_affected}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Investigator Assignment */}
                <PermissionGuard>
                  <div style={{ padding: '14px', borderRadius: '8px', border: `1px solid ${COLORS.border}` }}>
                    <div style={{ fontSize: '13px', fontWeight: 700, marginBottom: '8px' }}>Assign Investigator</div>
                    <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                      <select
                        className="at-select"
                        style={{ flex: '1 1 200px' }}
                        value={assigneeId}
                        onChange={(e) => setAssigneeId(e.target.value)}
                      >
                        <option value="">Select authorized personnel...</option>
                        {users
                          .filter((u) => u.is_active)
                          .map((u) => (
                            <option key={u.id} value={u.id}>
                              {u.full_name} ({u.job_title || 'QA'})
                            </option>
                          ))}
                      </select>
                      <input
                        type="text"
                        className="at-input"
                        style={{ flex: '1 1 180px' }}
                        placeholder="Assignment notes (optional)"
                        value={assignNotes}
                        onChange={(e) => setAssignNotes(e.target.value)}
                      />
                      <button
                        type="button"
                        className="at-btn at-btn-primary"
                        disabled={!assigneeId || actionBusy}
                        onClick={handleAssign}
                      >
                        Assign
                      </button>
                    </div>
                  </div>
                </PermissionGuard>

                {/* Status Transition */}
                <PermissionGuard>
                  <form onSubmit={handleTransition} style={{ padding: '14px', borderRadius: '8px', border: `1px solid ${COLORS.border}` }}>
                    <div style={{ fontSize: '13px', fontWeight: 700, marginBottom: '8px' }}>Lifecycle Status Transition</div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                      <select
                        className="at-select"
                        value={transitionTo}
                        onChange={(e) => setTransitionTo(e.target.value as IncidentStatus)}
                      >
                        {ALL_INCIDENT_STATUSES.map((st) => (
                          <option key={st} value={st}>
                            {st.replace(/_/g, ' ')}
                          </option>
                        ))}
                      </select>
                      <input
                        type="text"
                        className="at-input"
                        required
                        placeholder="Mandatory 21 CFR Part 11 reason for status change..."
                        value={transitionReason}
                        onChange={(e) => setTransitionReason(e.target.value)}
                      />
                      <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                        <button type="submit" className="at-btn at-btn-secondary" disabled={actionBusy || !hasPermission()}>
                          Commit Transition
                        </button>
                      </div>
                    </div>
                  </form>
                </PermissionGuard>
              </div>
            )}

            {/* Tab 2: Containment */}
            {drawerTab === 'containment' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
                <div style={{ padding: '14px', borderRadius: '8px', backgroundColor: COLORS.surfaceMuted, border: `1px solid ${COLORS.border}` }}>
                  <div style={{ fontSize: '13px', fontWeight: 700, marginBottom: '10px' }}>SOP Containment Gate Checklist</div>
                  {(() => {
                    const qRecords = selectedIncident.quarantineRecords || [];
                    const totalQuarantined = qRecords.reduce((acc, r) => acc + (r.quantity_quarantined || 0), 0);
                    const hasQuarantine = qRecords.length > 0;
                    const hasMdrDecision = selectedIncident.is_mdr_reportable !== undefined;
                    const invApproved = (selectedIncident.investigations || []).some((inv) => inv.status === 'APPROVED');
                    const checks = [
                      {
                        done: totalQuarantined > 0,
                        label: hasQuarantine
                          ? `${totalQuarantined} units quarantined across ${qRecords.length} hold record(s).`
                          : 'No quarantined units recorded yet.',
                      },
                      {
                        done: hasQuarantine,
                        label: hasQuarantine
                          ? `Quarantine reference recorded (${qRecords.map((q) => q.quarantine_number).join(', ')}).`
                          : 'Quarantine hold reference pending.',
                      },
                      {
                        done: hasMdrDecision,
                        label: `FDA MDR screening recorded (${selectedIncident.is_mdr_reportable ? 'Reportable' : 'Non-Reportable'}).`,
                      },
                      {
                        done: invApproved,
                        label: invApproved ? 'Investigation approved.' : 'Investigation approval pending.',
                      },
                    ];

                    return (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                        {checks.map((c, idx) => (
                          <div key={idx} style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px' }}>
                            <IconCheckCircle size={16} color={c.done ? COLORS.success : COLORS.borderStrong} />
                            <span style={{ color: c.done ? COLORS.textMain : COLORS.textSecondary }}>{c.label}</span>
                          </div>
                        ))}
                      </div>
                    );
                  })()}
                </div>

                {(selectedIncident.quarantineRecords || []).length === 0 ? (
                  <div style={{ fontSize: '13px', color: COLORS.textSecondary }}>
                    No physical inventory quarantine records exist in PostgreSQL for this incident.
                  </div>
                ) : (
                  selectedIncident.quarantineRecords!.map((q) => (
                    <div key={q.id} style={{ padding: '12px 14px', borderRadius: '8px', border: `1px solid ${COLORS.border}` }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                        <span className="at-mono" style={{ fontWeight: 700 }}>{q.quarantine_number}</span>
                        <StatusBadge status={q.status} />
                      </div>
                      <div style={{ fontSize: '12.5px', color: COLORS.textSecondary }}>
                        Lot <strong className="at-mono">{q.lot_number}</strong> • {q.quantity_quarantined} units • {q.quarantine_location}
                      </div>
                      <div style={{ fontSize: '12.5px', marginTop: '4px' }}>{q.reason}</div>
                    </div>
                  ))
                )}
              </div>
            )}

            {/* Tab 3: MDR Screening */}
            {drawerTab === 'mdr' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                <div style={{ padding: '14px', borderRadius: '8px', border: `1px solid ${COLORS.border}`, backgroundColor: selectedIncident.is_mdr_reportable ? COLORS.criticalSoft : COLORS.surfaceMuted }}>
                  <div style={TYPOGRAPHY.metadata}>FDA 21 CFR Part 803 MDR Reportability</div>
                  <div style={{ fontSize: '16px', fontWeight: 700, marginTop: '4px', color: selectedIncident.is_mdr_reportable ? COLORS.critical : COLORS.textMain }}>
                    {selectedIncident.is_mdr_reportable ? 'MDR REPORTABLE (30-Day / 5-Day Clock Applicable)' : 'Not Marked MDR Reportable'}
                  </div>
                </div>
                <div className="at-grid-2">
                  <div className="at-card" style={{ padding: '12px' }}>
                    <div style={TYPOGRAPHY.metadata}>Patient Impact Level</div>
                    <div style={{ fontWeight: 600, marginTop: '4px' }}>{selectedIncident.patient_impact_level?.replace(/_/g, ' ')}</div>
                  </div>
                  <div className="at-card" style={{ padding: '12px' }}>
                    <div style={TYPOGRAPHY.metadata}>Risk Priority Number (RPN)</div>
                    <div className="at-mono" style={{ fontWeight: 700, fontSize: '16px', marginTop: '4px' }}>{selectedIncident.rpn_score ?? 'Not scored'}</div>
                  </div>
                </div>
                <div className="at-card" style={{ padding: '14px' }}>
                  <div style={TYPOGRAPHY.metadata}>Clinical / Regulatory Rationale</div>
                  <div style={{ marginTop: '4px', fontSize: '13px' }}>
                    {selectedIncident.mdr_reportability_rationale || 'No separate MDR rationale documented.'}
                  </div>
                </div>
              </div>
            )}

            {/* Tab 4: Investigation & Related CAPAs */}
            {drawerTab === 'investigation' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
                <div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px' }}>
                    <strong style={{ fontSize: '13.5px' }}>Linked Investigations</strong>
                    <button
                      type="button"
                      className="at-btn at-btn-primary"
                      style={{ padding: '6px 10px', fontSize: '12px' }}
                      onClick={() => {
                        setDrawerOpen(false);
                        onNavigate('root-cause', selectedIncident.id);
                      }}
                    >
                      Open RCA Workspace
                    </button>
                  </div>
                  {(selectedIncident.investigations || []).length === 0 ? (
                    <div style={{ fontSize: '13px', color: COLORS.textSecondary }}>No investigation started yet.</div>
                  ) : (
                    selectedIncident.investigations!.map((inv) => (
                      <div key={inv.id} style={{ padding: '12px', borderRadius: '8px', border: `1px solid ${COLORS.border}`, marginBottom: '8px' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                          <span style={{ fontWeight: 600 }}>{inv.methodology.replace(/_/g, ' ')}</span>
                          <StatusBadge status={inv.status} />
                        </div>
                        <div style={{ fontSize: '12.5px', color: COLORS.textSecondary, marginTop: '4px' }}>{inv.summary}</div>
                      </div>
                    ))
                  )}
                </div>

                <div>
                  <strong style={{ fontSize: '13.5px', display: 'block', marginBottom: '8px' }}>Related CAPAs</strong>
                  {relatedCapas.length === 0 ? (
                    <div style={{ fontSize: '13px', color: COLORS.textSecondary }}>No CAPA linked to this incident.</div>
                  ) : (
                    relatedCapas.map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        onClick={() => {
                          setDrawerOpen(false);
                          onNavigate('capa-actions', c.id);
                        }}
                        style={{
                          width: '100%',
                          textAlign: 'left',
                          padding: '10px 12px',
                          borderRadius: '8px',
                          border: `1px solid ${COLORS.border}`,
                          backgroundColor: '#FFFFFF',
                          cursor: 'pointer',
                          marginBottom: '8px',
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                        }}
                      >
                        <div>
                          <div className="at-mono" style={{ fontWeight: 700, color: COLORS.primary }}>{c.capa_number}</div>
                          <div style={{ fontSize: '12.5px', color: COLORS.textMain }}>{c.title}</div>
                        </div>
                        <StatusBadge status={c.status} />
                      </button>
                    ))
                  )}
                </div>
              </div>
            )}

            {/* Tab 5: Evidence */}
            {drawerTab === 'evidence' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                {drawerEvidence.length === 0 ? (
                  <div style={{ fontSize: '13px', color: COLORS.textSecondary }}>
                    No controlled evidence documents attached to this incident.
                  </div>
                ) : (
                  drawerEvidence.map((ev) => (
                    <div key={ev.attachment_id || ev.document_id} style={{ padding: '12px', borderRadius: '8px', border: `1px solid ${COLORS.border}` }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <span style={{ fontWeight: 600 }}>{ev.file_name || ev.title}</span>
                        <StatusBadge status={ev.virus_scan_status || 'CLEAN'} />
                      </div>
                      <div className="at-mono" style={{ fontSize: '11.5px', color: COLORS.textSecondary, marginTop: '4px' }}>
                        {ev.document_code} • v{ev.version_number} • SHA-256: {(ev.sha256_checksum || '').slice(0, 16)}...
                      </div>
                    </div>
                  ))
                )}
              </div>
            )}

            {/* Tab 6: History */}
            {drawerTab === 'history' && (
              <ActivityTimeline
                emptyText="No status transitions logged yet."
                entries={(selectedIncident.statusHistory || []).map((h) => ({
                  id: h.id,
                  title: `${h.from_status || 'INTAKE'} -> ${h.to_status}`,
                  subtitle: h.reason_for_change,
                  actor: h.changed_by_name,
                  timestamp: h.created_at,
                  badge: h.to_status,
                }))}
              />
            )}
          </div>
        )}
      </SlideOverDrawer>

      {/* New Incident Modal */}
      <Modal isOpen={isCreateOpen} title="Intake New Quality Incident" onClose={() => setIsCreateOpen(false)} width="580px">
        <form onSubmit={handleCreateIncident} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <div>
            <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>Incident Title *</label>
            <input
              type="text"
              className="at-input"
              required
              placeholder="e.g., Laser weld porosity detected on Lot L-992A"
              value={createForm.title}
              onChange={(e) => setCreateForm({ ...createForm, title: e.target.value })}
            />
          </div>

          <div className="at-grid-2">
            <div>
              <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>Severity *</label>
              <select
                className="at-select"
                value={createForm.severity}
                onChange={(e) => setCreateForm({ ...createForm, severity: e.target.value as IncidentSeverity })}
              >
                <option value="CRITICAL">CRITICAL</option>
                <option value="MAJOR">MAJOR</option>
                <option value="MINOR">MINOR</option>
                <option value="NEGLIGIBLE">NEGLIGIBLE</option>
              </select>
            </div>
            <div>
              <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>Source *</label>
              <select
                className="at-select"
                value={createForm.source}
                onChange={(e) => setCreateForm({ ...createForm, source: e.target.value })}
              >
                <option value="PRODUCTION_LINE">Production Line</option>
                <option value="CUSTOMER_COMPLAINT">Customer Complaint</option>
                <option value="INTERNAL_AUDIT">Internal Audit</option>
                <option value="SUPPLIER_NC">Supplier NC</option>
                <option value="SERVICE_REPORT">Service Report</option>
                <option value="CLINICAL_TRIAL">Clinical Trial</option>
              </select>
            </div>
            <div>
              <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>Occurrence Date *</label>
              <input
                type="date"
                className="at-input"
                required
                value={createForm.occurrenceDate}
                onChange={(e) => setCreateForm({ ...createForm, occurrenceDate: e.target.value })}
              />
            </div>
            <div>
              <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>Patient Impact</label>
              <select
                className="at-select"
                value={createForm.patientImpactLevel}
                onChange={(e) => setCreateForm({ ...createForm, patientImpactLevel: e.target.value })}
              >
                <option value="NO_PATIENT_IMPACT">No Patient Impact</option>
                <option value="MINOR_INJURY_TRANSIENT">Minor Injury (Transient)</option>
                <option value="SERIOUS_INJURY_REVERSIBLE">Serious Injury (Reversible)</option>
                <option value="LIFE_THREATENING_PERMANENT">Life Threatening / Permanent</option>
                <option value="DEATH">Death</option>
              </select>
            </div>
          </div>

          <div>
            <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>Detailed Description *</label>
            <textarea
              className="at-textarea"
              rows={3}
              required
              placeholder="Describe observed non-conformance, affected batch/lot, and immediate containment..."
              value={createForm.description}
              onChange={(e) => setCreateForm({ ...createForm, description: e.target.value })}
            />
          </div>

          <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', fontWeight: 600 }}>
            <input
              type="checkbox"
              checked={createForm.isMdrReportable}
              onChange={(e) => setCreateForm({ ...createForm, isMdrReportable: e.target.checked })}
            />
            <span>Flag as FDA 21 CFR Part 803 MDR Reportable</span>
          </label>

          {(createForm.severity === 'CRITICAL' ||
            createForm.isMdrReportable ||
            ['SERIOUS_INJURY_REVERSIBLE', 'LIFE_THREATENING_PERMANENT', 'DEATH'].includes(createForm.patientImpactLevel)) && (
            <div
              style={{
                padding: '10px 12px',
                borderRadius: '8px',
                backgroundColor: COLORS.warningSoft,
                border: '1px solid #FDE68A',
                fontSize: '12px',
                color: '#92400E',
                fontWeight: 600,
              }}
            >
              FDA 21 CFR Part 803 • 30-Day / 5-Day MDR Assessment Recommended based on selected severity or patient impact.
            </div>
          )}

          {createForm.isMdrReportable && (
            <div>
              <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>MDR Screening Rationale</label>
              <input
                type="text"
                className="at-input"
                value={createForm.mdrRationale}
                onChange={(e) => setCreateForm({ ...createForm, mdrRationale: e.target.value })}
                placeholder="Document reportability rationale..."
              />
            </div>
          )}

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', marginTop: '6px' }}>
            <button type="button" className="at-btn at-btn-secondary" onClick={() => setIsCreateOpen(false)}>
              Cancel
            </button>
            <button type="submit" className="at-btn at-btn-primary" disabled={creating}>
              {creating ? 'Logging...' : 'Create Incident'}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
};
