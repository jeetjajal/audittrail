import React, { useCallback, useEffect, useState } from 'react';
import { ScreenId, useAppContext } from '../context/AppContext';
import { ApiClient } from '../services/api';
import { COLORS, TYPOGRAPHY } from '../styles/theme';
import { AnalyticsOverview, ApprovalStep, AuditEvent, CAPA, Incident } from '../types';
import {
  ActivityTimeline,
  DataTable,
  DateRangePicker,
  EmptyState,
  ErrorState,
  KPIStatCard,
  LoadingState,
  PageHeader,
  PermissionGuard,
  SeverityBadge,
  StatusBadge,
} from '../components/Common';
import {
  IconAlertTriangle,
  IconArrowRight,
  IconClipboardCheck,
  IconFileSignature,
  IconRefresh,
  IconShieldCheck,
} from '../components/Icons';
import { Part11SignatureModal } from '../components/Part11SignatureModal';

interface ExecutiveDashboardProps {
  onNavigate: (screen: ScreenId, entityId?: string) => void;
}

export const ExecutiveDashboard: React.FC<ExecutiveDashboardProps> = ({ onNavigate }) => {
  const { currentUser, hasPermission, refreshShellData } = useAppContext();

  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [analytics, setAnalytics] = useState<AnalyticsOverview | null>(null);
  const [incidents, setIncidents] = useState<Incident[]>([]);
  const [capas, setCapas] = useState<CAPA[]>([]);
  const [pendingApprovals, setPendingApprovals] = useState<ApprovalStep[]>([]);
  const [recentAuditEvents, setRecentAuditEvents] = useState<AuditEvent[]>([]);
  const [auditVerify, setAuditVerify] = useState<{
    checked: boolean;
    isValid: boolean;
    totalEventsVerified: number;
    brokenSequenceNumber?: number;
  }>({ checked: false, isValid: false, totalEventsVerified: 0 });

  const [reviewStep, setReviewStep] = useState<ApprovalStep | null>(null);

  const loadDashboard = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [overviewRes, incRes, capaRes, appRes, verifyRes, auditRes] = await Promise.allSettled([
        ApiClient.getAnalyticsOverview({
          ...(startDate ? { startDate } : {}),
          ...(endDate ? { endDate } : {}),
        }),
        ApiClient.getIncidents({ limit: '6' }),
        ApiClient.getCapas({ limit: '6' }),
        ApiClient.getPendingApprovals(),
        ApiClient.verifyAuditLedger(1, 5000),
        ApiClient.getAuditEvents(8, 0),
      ]);

      const failures: string[] = [];
      if (overviewRes.status === 'fulfilled') setAnalytics(overviewRes.value);
      else failures.push('analytics');

      if (incRes.status === 'fulfilled') setIncidents(incRes.value.items || []);
      else failures.push('incidents');

      if (capaRes.status === 'fulfilled') setCapas(capaRes.value.items || []);
      else failures.push('capas');

      if (appRes.status === 'fulfilled') setPendingApprovals(appRes.value.items || []);
      else failures.push('approvals');

      if (verifyRes.status === 'fulfilled') {
        setAuditVerify({
          checked: true,
          isValid: verifyRes.value.isValid,
          totalEventsVerified: verifyRes.value.totalEventsVerified,
          brokenSequenceNumber: verifyRes.value.brokenSequenceNumber,
        });
      }

      if (auditRes.status === 'fulfilled') setRecentAuditEvents(auditRes.value.events || []);

      if (failures.length >= 4) {
        setError('Unable to reach eQMS backend services. Please verify server connectivity.');
      }
    } catch (err) {
      setError((err as Error).message || 'Failed to load dashboard data.');
    } finally {
      setLoading(false);
    }
  }, [startDate, endDate]);

  useEffect(() => {
    loadDashboard();
  }, [loadDashboard]);

  const openIncidentsCount = analytics
    ? analytics.incidents.open + analytics.incidents.investigating
    : incidents.filter((i) => i.status !== 'CLOSED' && i.status !== 'CANCELLED').length;
  const criticalIncidentsCount = analytics
    ? analytics.incidents.critical
    : incidents.filter((i) => i.severity === 'CRITICAL').length;
  const activeCapasCount = analytics
    ? Math.max(0, analytics.capas.total - analytics.capas.closed)
    : capas.filter((c) => c.status !== 'CLOSED' && c.status !== 'CANCELLED').length;
  const pendingCount = pendingApprovals.length;

  const userSubtitle = currentUser
    ? `Overall Quality System Health • Signed in as ${currentUser.full_name} (${currentUser.roles?.[0]?.name || currentUser.job_title || 'QA Lead'})`
    : 'Overall Quality System Health';

  const trends = analytics?.monthlyTrends || [];
  const maxTrendValue = Math.max(
    1,
    ...trends.map((t) => t.incidentCount),
    analytics?.incidents.open || 0,
    analytics?.incidents.closed || 0
  );

  return (
    <div>
      <PageHeader
        title="Executive Dashboard"
        subtitle={userSubtitle}
        breadcrumbs={[{ label: 'Quality Operations' }, { label: 'Executive Dashboard' }]}
        actions={
          <>
            <DateRangePicker
              startDate={startDate}
              endDate={endDate}
              onStartChange={setStartDate}
              onEndChange={setEndDate}
            />
            {(startDate || endDate) && (
              <button
                type="button"
                className="at-btn at-btn-ghost"
                onClick={() => {
                  setStartDate('');
                  setEndDate('');
                }}
              >
                Reset
              </button>
            )}
            <button type="button" className="at-btn at-btn-secondary" onClick={loadDashboard}>
              <IconRefresh size={14} />
              <span>Refresh</span>
            </button>
          </>
        }
      />

      {error && (
        <div style={{ marginBottom: '18px' }}>
          <ErrorState message={error} onRetry={loadDashboard} />
        </div>
      )}

      {loading && !analytics && incidents.length === 0 ? (
        <LoadingState message="Loading Executive Quality Telemetry..." />
      ) : (
        <>
          {/* 4 Top-Level KPI Cards */}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))',
              gap: '16px',
              marginBottom: '22px',
            }}
          >
            <KPIStatCard
              title="Open Incidents"
              value={openIncidentsCount}
              badgeText={`${criticalIncidentsCount} Critical`}
              subtitle={`${analytics?.incidents.total ?? incidents.length} total tracked • ${analytics?.incidents.closed ?? 0} closed`}
              accent="red"
              icon={<IconAlertTriangle size={18} />}
              onClick={() => onNavigate('incidents')}
            />
            <KPIStatCard
              title="Active CAPAs"
              value={activeCapasCount}
              badgeText="Active"
              subtitle={`${analytics?.capas.total ?? capas.length} total • ${analytics?.capas.overdue ?? 0} overdue`}
              accent="blue"
              icon={<IconClipboardCheck size={18} />}
              onClick={() => onNavigate('capas')}
            />
            <KPIStatCard
              title="Pending E-Signatures"
              value={pendingCount}
              badgeText={pendingCount > 0 ? 'Pending Approval' : 'Clear'}
              subtitle="21 CFR Part 11 multi-stage queue"
              accent="indigo"
              icon={<IconFileSignature size={18} />}
              onClick={() => onNavigate('approvals')}
            />
            <KPIStatCard
              title="Audit Chain"
              value={!auditVerify.checked ? 'Checking' : auditVerify.isValid ? 'Verified' : 'Broken'}
              badgeText={`${auditVerify.totalEventsVerified.toLocaleString()} Blocks`}
              subtitle={
                !auditVerify.checked
                  ? 'Awaiting verification result'
                  : auditVerify.isValid
                    ? 'SHA-256 RFC 8785 chain intact'
                    : `Integrity gap at seq #${auditVerify.brokenSequenceNumber ?? '?'}`
              }
              accent={!auditVerify.checked ? 'amber' : auditVerify.isValid ? 'green' : 'red'}
              icon={<IconShieldCheck size={18} />}
              onClick={() => onNavigate('audit-ledger')}
            />
          </div>

          {/* Middle Grid: Incident Trend Chart + Right-Side Approval Queue */}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(360px, 1fr))',
              gap: '20px',
              marginBottom: '22px',
            }}
          >
            {/* A. Incident Trend Chart */}
            <section className="at-card" style={{ padding: '20px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px', gap: '10px', flexWrap: 'wrap' }}>
                <div>
                  <h2 style={{ ...TYPOGRAPHY.cardTitle, margin: 0 }}>Incident Trend Overview</h2>
                  <div style={{ fontSize: '12px', color: COLORS.textSecondary }}>
                    Monthly incident intake, critical spikes & lifecycle status distribution
                  </div>
                </div>
                <div style={{ display: 'flex', gap: '12px', fontSize: '11.5px', color: COLORS.textSecondary }}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                    <span style={{ width: '9px', height: '9px', borderRadius: '2px', backgroundColor: COLORS.primary }} />
                    Total / Open
                  </span>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                    <span style={{ width: '9px', height: '9px', borderRadius: '2px', backgroundColor: COLORS.critical }} />
                    Critical
                  </span>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                    <span style={{ width: '9px', height: '9px', borderRadius: '2px', backgroundColor: COLORS.success }} />
                    Closed ({analytics?.incidents.closed ?? 0})
                  </span>
                </div>
              </div>

              {/* Status Distribution Bar */}
              {analytics && (
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
                    gap: '10px',
                    marginBottom: '18px',
                    padding: '12px',
                    borderRadius: '8px',
                    backgroundColor: COLORS.surfaceMuted,
                    border: `1px solid ${COLORS.border}`,
                  }}
                >
                  <div>
                    <div style={TYPOGRAPHY.metadata}>Open / Investigating</div>
                    <div style={{ fontSize: '18px', fontWeight: 700, color: COLORS.primary }}>
                      {analytics.incidents.open + analytics.incidents.investigating}
                    </div>
                  </div>
                  <div>
                    <div style={TYPOGRAPHY.metadata}>Closed Incidents</div>
                    <div style={{ fontSize: '18px', fontWeight: 700, color: COLORS.success }}>
                      {analytics.incidents.closed}
                    </div>
                  </div>
                  <div>
                    <div style={TYPOGRAPHY.metadata}>Critical Incidents</div>
                    <div style={{ fontSize: '18px', fontWeight: 700, color: COLORS.critical }}>
                      {analytics.incidents.critical}
                    </div>
                  </div>
                </div>
              )}

              {trends.length === 0 ? (
                <EmptyState
                  title="No trend buckets for selected period"
                  description="Adjust the date filter or log quality incidents to populate monthly trend telemetry."
                />
              ) : (
                <div style={{ display: 'flex', alignItems: 'flex-end', gap: '12px', height: '165px', paddingTop: '12px' }}>
                  {trends.map((bucket) => {
                    const totalH = Math.max(10, Math.round((bucket.incidentCount / maxTrendValue) * 125));
                    const critH = bucket.criticalCount > 0 ? Math.max(8, Math.round((bucket.criticalCount / maxTrendValue) * 125)) : 0;
                    return (
                      <div
                        key={bucket.month}
                        style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '6px', minWidth: '40px' }}
                      >
                        <div style={{ fontSize: '11px', fontWeight: 600, color: COLORS.textSecondary }}>
                          {bucket.incidentCount}
                        </div>
                        <div style={{ display: 'flex', alignItems: 'flex-end', gap: '4px', height: '125px' }}>
                          <div
                            title={`${bucket.month}: ${bucket.incidentCount} incidents`}
                            style={{
                              width: '16px',
                              height: `${totalH}px`,
                              backgroundColor: COLORS.primary,
                              borderRadius: '4px 4px 0 0',
                            }}
                          />
                          {critH > 0 && (
                            <div
                              title={`${bucket.month}: ${bucket.criticalCount} critical`}
                              style={{
                                width: '12px',
                                height: `${critH}px`,
                                backgroundColor: COLORS.critical,
                                borderRadius: '4px 4px 0 0',
                              }}
                            />
                          )}
                        </div>
                        <div className="at-mono" style={{ fontSize: '10.5px', color: COLORS.textSecondary }}>
                          {bucket.month}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* B. Right-Side Approval Queue */}
            <section className="at-card" style={{ padding: '20px', display: 'flex', flexDirection: 'column' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px' }}>
                <div>
                  <h2 style={{ ...TYPOGRAPHY.cardTitle, margin: 0 }}>Approval Queue</h2>
                  <div style={{ fontSize: '12px', color: COLORS.textSecondary }}>
                    Authorized 21 CFR Part 11 sign-offs awaiting action
                  </div>
                </div>
                <button
                  type="button"
                  className="at-btn at-btn-ghost"
                  style={{ fontSize: '12px', padding: '5px 8px' }}
                  onClick={() => onNavigate('approvals')}
                >
                  <span>View All</span>
                  <IconArrowRight size={14} />
                </button>
              </div>

              <div style={{ flex: 1 }}>
                {pendingApprovals.length === 0 ? (
                  <EmptyState
                    title="No pending approvals"
                    description="All quality approval steps are currently signed or dispositioned."
                  />
                ) : (
                  <DataTable
                    keyExtractor={(row) => row.step_id}
                    rows={pendingApprovals.slice(0, 5)}
                    columns={[
                      {
                        key: 'ref',
                        header: 'Reference',
                        render: (row) => (
                          <div>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                if (row.entity_type === 'CAPA') onNavigate('capa-actions', row.entity_id);
                                else if (row.entity_type === 'INCIDENT') onNavigate('incident-details', row.entity_id);
                                else onNavigate('approvals');
                              }}
                              style={{
                                background: 'none',
                                border: 'none',
                                padding: 0,
                                color: COLORS.primary,
                                fontWeight: 600,
                                cursor: 'pointer',
                                fontSize: '12.5px',
                              }}
                            >
                              {row.entity_type} #{row.entity_id.slice(0, 8)}
                            </button>
                            <div style={{ fontSize: '11px', color: COLORS.textSecondary }}>{row.step_name}</div>
                          </div>
                        ),
                      },
                      {
                        key: 'type',
                        header: 'Type',
                        render: (row) => <span style={{ fontSize: '12px' }}>{row.workflow_type.replace(/_/g, ' ')}</span>,
                      },
                      {
                        key: 'status',
                        header: 'Status',
                        render: (row) => <StatusBadge status={row.step_status} />,
                      },
                      {
                        key: 'action',
                        header: 'Action',
                        render: (row) => (
                          <PermissionGuard
                            fallback={
                              <span style={{ fontSize: '11.5px', color: COLORS.textSecondary }}>View Only</span>
                            }
                          >
                            <button
                              type="button"
                              className="at-btn at-btn-primary"
                              style={{ padding: '5px 10px', fontSize: '12px' }}
                              onClick={(e) => {
                                e.stopPropagation();
                                if (!hasPermission()) return;
                                setReviewStep(row);
                              }}
                            >
                              Review
                            </button>
                          </PermissionGuard>
                        ),
                      },
                    ]}
                  />
                )}
              </div>
            </section>
          </div>

          {/* Bottom Grid: Active Quality Incidents + C. Recent Activities */}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(380px, 1fr))',
              gap: '20px',
            }}
          >
            <section className="at-card" style={{ padding: '20px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px' }}>
                <div>
                  <h2 style={{ ...TYPOGRAPHY.cardTitle, margin: 0 }}>Priority Quality Incidents</h2>
                  <div style={{ fontSize: '12px', color: COLORS.textSecondary }}>
                    Click any record to inspect device traceability & containment
                  </div>
                </div>
                <button
                  type="button"
                  className="at-btn at-btn-ghost"
                  style={{ fontSize: '12px', padding: '5px 8px' }}
                  onClick={() => onNavigate('incidents')}
                >
                  <span>Registry</span>
                  <IconArrowRight size={14} />
                </button>
              </div>
              <DataTable
                keyExtractor={(row) => row.id}
                rows={incidents}
                onRowClick={(row) => onNavigate('incident-details', row.id)}
                emptyTitle="No active incidents"
                emptyDescription="Incident intake queue is currently empty."
                columns={[
                  {
                    key: 'number',
                    header: 'Incident ID',
                    render: (row) => (
                      <span className="at-mono" style={{ fontWeight: 600, color: COLORS.primary }}>
                        {row.incident_number}
                      </span>
                    ),
                  },
                  {
                    key: 'title',
                    header: 'Summary',
                    render: (row) => (
                      <span style={{ fontWeight: 500 }}>
                        {row.title.length > 48 ? `${row.title.slice(0, 48)}...` : row.title}
                      </span>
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
                ]}
              />
            </section>

            {/* C. Recent Activities */}
            <section className="at-card" style={{ padding: '20px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px' }}>
                <div>
                  <h2 style={{ ...TYPOGRAPHY.cardTitle, margin: 0 }}>Recent Activities</h2>
                  <div style={{ fontSize: '12px', color: COLORS.textSecondary }}>
                    Live incidents, CAPA updates, evidence uploads & Part 11 signatures
                  </div>
                </div>
                <button
                  type="button"
                  className="at-btn at-btn-ghost"
                  style={{ fontSize: '12px', padding: '5px 8px' }}
                  onClick={() => onNavigate('audit-ledger')}
                >
                  <span>Audit Ledger</span>
                  <IconArrowRight size={14} />
                </button>
              </div>

              <ActivityTimeline
                emptyText="No recent audit events recorded."
                entries={recentAuditEvents.map((ev) => ({
                  id: ev.id,
                  title: `${ev.entity_name.replace(/_/g, ' ').toUpperCase()} — ${ev.action}`,
                  subtitle: ev.reason_for_change,
                  actor: ev.actor_name || 'System',
                  timestamp: ev.created_at,
                  badge: `#${ev.sequence_number}`,
                }))}
              />
            </section>
          </div>
        </>
      )}

      {reviewStep && (
        <Part11SignatureModal
          isOpen={Boolean(reviewStep)}
          stepId={reviewStep.step_id}
          recordLabel={`${reviewStep.entity_type} #${reviewStep.entity_id.slice(0, 8)} (${reviewStep.step_name})`}
          requiredRoleName={reviewStep.required_role_name}
          onClose={() => setReviewStep(null)}
          onSuccess={() => {
            setReviewStep(null);
            loadDashboard();
            refreshShellData();
          }}
        />
      )}
    </div>
  );
};
