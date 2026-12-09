import React, { useCallback, useEffect, useState } from 'react';
import { ScreenId, useAppContext } from '../context/AppContext';
import { ApiClient } from '../services/api';
import { COLORS, TYPOGRAPHY } from '../styles/theme';
import { AnalyticsOverview } from '../types';
import {
  DataTable,
  DateRangePicker,
  ErrorState,
  KPIStatCard,
  LoadingState,
  Modal,
  PageHeader,
  PermissionGuard,
  StatusBadge,
} from '../components/Common';
import { IconAlertTriangle, IconBarChart, IconClipboardCheck, IconRefresh, IconShieldCheck } from '../components/Icons';

interface ReportsProps {
  onNavigate: (screen: ScreenId, entityId?: string) => void;
}

export const ReportsAnalytics: React.FC<ReportsProps> = () => {
  const { pushToast } = useAppContext();

  const [overview, setOverview] = useState<AnalyticsOverview | null>(null);
  const [reports, setReports] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');

  const [isGenerateOpen, setIsGenerateOpen] = useState(false);
  const [reportType, setReportType] = useState('INSPECTION_READINESS_PACKAGE');
  const [title, setTitle] = useState('');
  const [generating, setGenerating] = useState(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [ovRes, repRes] = await Promise.allSettled([
        ApiClient.getAnalyticsOverview({
          ...(startDate ? { startDate } : {}),
          ...(endDate ? { endDate } : {}),
        }),
        ApiClient.getAnalyticsReports(),
      ]);

      if (ovRes.status === 'fulfilled') setOverview(ovRes.value);
      else setError(ovRes.reason?.message || 'Unable to load analytics overview');

      if (repRes.status === 'fulfilled') setReports(repRes.value.items || []);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, [startDate, endDate]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const handleGenerate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;
    setGenerating(true);
    try {
      const res = await ApiClient.generateReport({
        reportType,
        title: title.trim(),
        parameters: { startDate: startDate || null, endDate: endDate || null },
      });
      setIsGenerateOpen(false);
      setTitle('');
      pushToast({
        type: 'success',
        title: 'Audit Dossier Compiled',
        message: `${res.report_number || 'Report'} generated.`,
      });
      await loadData();
    } catch (err) {
      pushToast({ type: 'error', title: 'Report Generation Failed', message: (err as Error).message });
    } finally {
      setGenerating(false);
    }
  };

  return (
    <div>
      <PageHeader
        title="Reports & Regulatory Analytics"
        subtitle="Quality performance metrics and FDA/ISO inspection readiness dossiers."
        breadcrumbs={[{ label: 'Compliance & Audit' }, { label: 'Reports' }]}
        actions={
          <>
            <button type="button" className="at-btn at-btn-secondary" onClick={loadData}>
              <IconRefresh size={14} />
              <span>Refresh</span>
            </button>
            <PermissionGuard>
              <button type="button" className="at-btn at-btn-primary" onClick={() => setIsGenerateOpen(true)}>
                + Compile & Seal Dossier
              </button>
            </PermissionGuard>
          </>
        }
      />

      <div className="at-card" style={{ padding: '14px 16px', marginBottom: '18px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '12px' }}>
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
            Reset Dates
          </button>
        )}
      </div>

      {error && (
        <div style={{ marginBottom: '16px' }}>
          <ErrorState message={error} onRetry={loadData} />
        </div>
      )}

      {loading && !overview ? (
        <LoadingState message="Compiling quality telemetry & sealed dossiers..." />
      ) : (
        <>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '16px', marginBottom: '20px' }}>
            <KPIStatCard
              title="Total Incidents"
              value={overview?.incidents.total ?? 0}
              badgeText={`${overview?.incidents.critical ?? 0} Critical`}
              subtitle={`${overview?.incidents.mdrReportable ?? 0} MDR Reportable`}
              accent="red"
              icon={<IconAlertTriangle size={18} />}
            />
            <KPIStatCard
              title="Active & Closed CAPAs"
              value={overview?.capas.total ?? 0}
              badgeText={`${overview?.capas.closed ?? 0} Closed`}
              subtitle={`${overview?.capas.overdue ?? 0} Overdue`}
              accent="blue"
              icon={<IconClipboardCheck size={18} />}
            />
            <KPIStatCard
              title="CAPA Effectiveness"
              value={`${overview?.capas.effectivenessRatePercent ?? 0}%`}
              badgeText="Evaluated"
              subtitle="Quantitative verification rate"
              accent="green"
              icon={<IconShieldCheck size={18} />}
            />
            <KPIStatCard
              title="Investigations"
              value={overview?.investigations.total ?? 0}
              badgeText={`${overview?.investigations.active ?? 0} Active`}
              subtitle={`${overview?.investigations.completed ?? 0} Completed`}
              accent="indigo"
              icon={<IconBarChart size={18} />}
            />
          </div>

          <div className="at-card" style={{ padding: '20px' }}>
            <h2 style={{ ...TYPOGRAPHY.cardTitle, margin: '0 0 12px 0' }}>Generated Regulatory Dossiers</h2>
            <DataTable
              keyExtractor={(row) => row.id}
              rows={reports}
              emptyTitle="No dossiers compiled yet"
              emptyDescription="Click + Compile & Seal Dossier to generate an inspection-ready package."
              columns={[
                {
                  key: 'num',
                  header: 'Report #',
                  render: (row) => <span className="at-mono" style={{ fontWeight: 700, color: COLORS.primary }}>{row.report_number}</span>,
                },
                {
                  key: 'title',
                  header: 'Title',
                  render: (row) => <span style={{ fontWeight: 600 }}>{row.title}</span>,
                },
                {
                  key: 'type',
                  header: 'Package Type',
                  render: (row) => <StatusBadge status={row.report_type} />,
                },
                {
                  key: 'status',
                  header: 'Status',
                  render: (row) => <StatusBadge status={row.status} />,
                },
                {
                  key: 'by',
                  header: 'Generated By',
                  render: (row) => <span>{row.generated_by_name || 'Authorized User'}</span>,
                },
                {
                  key: 'created',
                  header: 'Timestamp',
                  render: (row) => <span style={{ fontSize: '12px', color: COLORS.textSecondary }}>{new Date(row.created_at).toLocaleString()}</span>,
                },
              ]}
            />
          </div>
        </>
      )}

      <Modal isOpen={isGenerateOpen} title="Compile Regulatory Audit Dossier" onClose={() => setIsGenerateOpen(false)} width="500px">
        <form onSubmit={handleGenerate} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <div>
            <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>Dossier Type</label>
            <select className="at-select" value={reportType} onChange={(e) => setReportType(e.target.value)}>
              <option value="INSPECTION_READINESS_PACKAGE">Inspection Readiness Package</option>
              <option value="INCIDENT_DOSSIER">Incident Investigation Dossier</option>
              <option value="CAPA_CLOSURE_PACKAGE">CAPA Closure Package</option>
              <option value="INTERNAL_AUDIT_PACK">Internal Audit Pack</option>
              <option value="MANAGEMENT_REVIEW_SUMMARY">Management Review Summary</option>
            </select>
          </div>
          <div>
            <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>Dossier Title *</label>
            <input
              type="text"
              className="at-input"
              required
              placeholder="e.g., Q4 FDA QMSR Readiness Assessment"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
            <button type="button" className="at-btn at-btn-secondary" onClick={() => setIsGenerateOpen(false)}>Cancel</button>
            <button type="submit" className="at-btn at-btn-primary" disabled={generating}>
              {generating ? 'Compiling...' : 'Generate Dossier'}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
};
