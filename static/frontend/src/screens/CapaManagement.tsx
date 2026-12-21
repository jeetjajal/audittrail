import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ScreenId, useAppContext } from '../context/AppContext';
import { ApiClient } from '../services/api';
import { COLORS } from '../styles/theme';
import { CAPA, CapaRisk, CapaStatus, CapaType, Incident } from '../types';
import {
  DataTable,
  ErrorState,
  LoadingState,
  Modal,
  PageHeader,
  PermissionGuard,
  SearchFilter,
  SeverityBadge,
  StatusBadge,
} from '../components/Common';
import { IconRefresh } from '../components/Icons';

interface CapaManagementProps {
  onNavigate: (screen: ScreenId, entityId?: string) => void;
}

const ALL_CAPA_STATUSES: CapaStatus[] = [
  'OPEN',
  'ACTION_PLANNING',
  'IMPLEMENTATION',
  'VERIFICATION_PENDING',
  'EFFECTIVENESS_REVIEW',
  'CLOSED',
  'CANCELLED',
];

export const CapaManagement: React.FC<CapaManagementProps> = ({ onNavigate }) => {
  const { pushToast } = useAppContext();

  const [capas, setCapas] = useState<CAPA[]>([]);
  const [incidents, setIncidents] = useState<Incident[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [riskFilter, setRiskFilter] = useState('ALL');

  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [formData, setFormData] = useState({
    title: '',
    capaType: 'CORRECTIVE' as CapaType,
    riskLevel: 'HIGH' as CapaRisk,
    problemStatement: '',
    incidentId: '',
    dueDate: new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString().split('T')[0],
  });

  const loadCapas = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [capaRes, incRes] = await Promise.allSettled([
        ApiClient.getCapas({ limit: '100' }),
        ApiClient.getIncidents({ limit: '50' }),
      ]);
      if (capaRes.status === 'fulfilled') setCapas(capaRes.value.items || []);
      else setError(capaRes.reason?.message || 'Failed to load CAPA registry');

      if (incRes.status === 'fulfilled') setIncidents(incRes.value.items || []);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadCapas();
  }, [loadCapas]);

  const handleCreateCapa = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreating(true);
    try {
      const created = await ApiClient.createCapa({
        title: formData.title.trim(),
        capaType: formData.capaType,
        riskLevel: formData.riskLevel,
        problemStatement: formData.problemStatement.trim(),
        incidentId: formData.incidentId || undefined,
        dueDate: formData.dueDate,
      });
      setIsCreateOpen(false);
      setFormData({
        title: '',
        capaType: 'CORRECTIVE',
        riskLevel: 'HIGH',
        problemStatement: '',
        incidentId: '',
        dueDate: new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString().split('T')[0],
      });
      pushToast({ type: 'success', title: 'CAPA Initiated', message: `${created.capa_number} created.` });
      await loadCapas();
      onNavigate('capa-actions', created.id);
    } catch (err) {
      pushToast({ type: 'error', title: 'CAPA Creation Failed', message: (err as Error).message });
    } finally {
      setCreating(false);
    }
  };

  const filteredCapas = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return capas.filter((c) => {
      if (statusFilter !== 'ALL' && c.status !== statusFilter) return false;
      if (riskFilter !== 'ALL' && c.risk_level !== riskFilter) return false;
      if (q) {
        const match =
          c.capa_number.toLowerCase().includes(q) ||
          c.title.toLowerCase().includes(q) ||
          (c.incident_number || '').toLowerCase().includes(q);
        if (!match) return false;
      }
      return true;
    });
  }, [capas, searchTerm, statusFilter, riskFilter]);

  return (
    <div>
      <PageHeader
        title="CAPA Management"
        subtitle="Corrective & Preventive Actions with DAG dependency enforcement and effectiveness gates (21 CFR § 820.100)."
        breadcrumbs={[{ label: 'Corrective Actions & Evidence' }, { label: 'CAPA Management' }]}
        actions={
          <>
            <button type="button" className="at-btn at-btn-secondary" onClick={loadCapas}>
              <IconRefresh size={14} />
              <span>Refresh</span>
            </button>
            <PermissionGuard>
              <button type="button" className="at-btn at-btn-primary" onClick={() => setIsCreateOpen(true)}>
                + Initiate New CAPA
              </button>
            </PermissionGuard>
          </>
        }
      />

      <div className="at-card" style={{ padding: '16px', marginBottom: '18px', display: 'flex', gap: '12px', flexWrap: 'wrap', alignItems: 'center' }}>
        <SearchFilter
          value={searchTerm}
          onChange={setSearchTerm}
          placeholder="Search by CAPA #, title, or linked Incident #..."
        />
        <select
          aria-label="CAPA Status Filter"
          className="at-select at-filter-select"
          style={{ width: '190px' }}
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
        >
          <option value="ALL">Status: All</option>
          {ALL_CAPA_STATUSES.map((st) => (
            <option key={st} value={st}>{st.replace(/_/g, ' ')}</option>
          ))}
        </select>
        <select
          aria-label="CAPA Risk Filter"
          className="at-select at-filter-select"
          style={{ width: '160px' }}
          value={riskFilter}
          onChange={(e) => setRiskFilter(e.target.value)}
        >
          <option value="ALL">Risk: All</option>
          <option value="CRITICAL">CRITICAL</option>
          <option value="HIGH">HIGH</option>
          <option value="MEDIUM">MEDIUM</option>
          <option value="LOW">LOW</option>
        </select>
        <span style={{ fontSize: '12.5px', color: COLORS.textSecondary, fontWeight: 500 }}>
          Showing <strong>{filteredCapas.length}</strong> of {capas.length} CAPAs
        </span>
      </div>

      {error && (
        <div style={{ marginBottom: '16px' }}>
          <ErrorState message={error} onRetry={loadCapas} />
        </div>
      )}

      {loading ? (
        <LoadingState message="Loading CAPA Registry..." />
      ) : (
        <div className="at-card" style={{ overflow: 'hidden' }}>
          <DataTable
            keyExtractor={(row) => row.id}
            rows={filteredCapas}
            onRowClick={(row) => onNavigate('capa-actions', row.id)}
            emptyTitle="No matching CAPAs"
            emptyDescription="Adjust filters or initiate a new CAPA program."
            columns={[
              {
                key: 'capa_number',
                header: 'CAPA #',
                render: (row) => (
                  <span className="at-mono" style={{ fontWeight: 700, color: COLORS.primary }}>
                    {row.capa_number}
                  </span>
                ),
              },
              {
                key: 'title',
                header: 'Program Title',
                render: (row) => (
                  <div>
                    <div style={{ fontWeight: 600 }}>{row.title}</div>
                    {row.incident_number && (
                      <div className="at-mono" style={{ fontSize: '11.5px', color: COLORS.textSecondary }}>
                        Linked: {row.incident_number}
                      </div>
                    )}
                  </div>
                ),
              },
              {
                key: 'capa_type',
                header: 'Type',
                render: (row) => <StatusBadge status={row.capa_type} />,
              },
              {
                key: 'status',
                header: 'Status',
                render: (row) => <StatusBadge status={row.status} />,
              },
              {
                key: 'risk',
                header: 'Risk',
                render: (row) => <SeverityBadge severity={row.risk_level} />,
              },
              {
                key: 'due_date',
                header: 'Due Date',
                render: (row) => (
                  <span style={{ fontSize: '12.5px', color: COLORS.textSecondary }}>
                    {row.due_date ? new Date(row.due_date).toLocaleDateString() : '—'}
                  </span>
                ),
              },
              {
                key: 'owner',
                header: 'Owner',
                render: (row) => <span style={{ fontSize: '12.5px' }}>{row.owner_name}</span>,
              },
            ]}
          />
        </div>
      )}

      <Modal isOpen={isCreateOpen} title="Initiate New CAPA Program" onClose={() => setIsCreateOpen(false)} width="560px">
        <form onSubmit={handleCreateCapa} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <div>
            <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>CAPA Title *</label>
            <input
              type="text"
              className="at-input"
              required
              placeholder="e.g., Laser optics PM cadence & argon dew-point interlock"
              value={formData.title}
              onChange={(e) => setFormData({ ...formData, title: e.target.value })}
            />
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 150px), 1fr))', gap: '10px' }}>
            <div>
              <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>Type</label>
              <select
                className="at-select"
                value={formData.capaType}
                onChange={(e) => setFormData({ ...formData, capaType: e.target.value as CapaType })}
              >
                <option value="CORRECTIVE">CORRECTIVE</option>
                <option value="PREVENTIVE">PREVENTIVE</option>
              </select>
            </div>
            <div>
              <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>Risk Level</label>
              <select
                className="at-select"
                value={formData.riskLevel}
                onChange={(e) => setFormData({ ...formData, riskLevel: e.target.value as CapaRisk })}
              >
                <option value="CRITICAL">CRITICAL</option>
                <option value="HIGH">HIGH</option>
                <option value="MEDIUM">MEDIUM</option>
                <option value="LOW">LOW</option>
              </select>
            </div>
            <div>
              <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>Target Due Date *</label>
              <input
                type="date"
                className="at-input"
                required
                value={formData.dueDate}
                onChange={(e) => setFormData({ ...formData, dueDate: e.target.value })}
              />
            </div>
          </div>
          <div>
            <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>Linked Incident (Optional)</label>
            <select
              className="at-select"
              value={formData.incidentId}
              onChange={(e) => setFormData({ ...formData, incidentId: e.target.value })}
            >
              <option value="">Standalone CAPA</option>
              {incidents.map((inc) => (
                <option key={inc.id} value={inc.id}>
                  {inc.incident_number} — {inc.title}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>Problem Statement *</label>
            <textarea
              className="at-textarea"
              rows={3}
              required
              value={formData.problemStatement}
              onChange={(e) => setFormData({ ...formData, problemStatement: e.target.value })}
            />
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', marginTop: '6px' }}>
            <button type="button" className="at-btn at-btn-secondary" onClick={() => setIsCreateOpen(false)}>Cancel</button>
            <button type="submit" className="at-btn at-btn-primary" disabled={creating}>
              {creating ? 'Creating...' : 'Create CAPA'}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
};
