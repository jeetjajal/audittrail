import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useAppContext } from '../context/AppContext';
import { ApiClient } from '../services/api';
import { COLORS } from '../styles/theme';
import { AuditEvent } from '../types';
import {
  AuditEventDetails,
  DataTable,
  DateRangePicker,
  ErrorState,
  LoadingState,
  PageHeader,
  SearchFilter,
  SlideOverDrawer,
  StatusBadge,
} from '../components/Common';
import { IconAlertTriangle, IconDownload, IconRefresh, IconShieldCheck } from '../components/Icons';

export const AuditLedger: React.FC = () => {
  const { organization, pushToast } = useAppContext();
  const tenantId = organization?.id || '';

  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Filters
  const [searchTerm, setSearchTerm] = useState('');
  const [userFilter, setUserFilter] = useState('ALL');
  const [actionFilter, setActionFilter] = useState('ALL');
  const [entityFilter, setEntityFilter] = useState('ALL');
  const [sequenceSearch, setSequenceSearch] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [pageOffset, setPageOffset] = useState(0);
  const pageSize = 50;

  // Chain Verification State — NEVER defaults to Verified!
  const [verifying, setVerifying] = useState(false);
  const [verifyState, setVerifyState] = useState<{
    status: 'UNVERIFIED' | 'VERIFIED' | 'BROKEN' | 'ERROR';
    totalEventsVerified: number;
    fromSeq?: number;
    toSeq?: number;
    brokenSequenceNumber?: number;
    failureReason?: string;
    checkedAt?: string;
  }>({
    status: 'UNVERIFIED',
    totalEventsVerified: 0,
  });

  // Detail Drawer
  const [selectedEvent, setSelectedEvent] = useState<AuditEvent | null>(null);

  // Client-Side Cryptographic Tamper Simulator (never mutates backend DB)
  const [simOpen, setSimOpen] = useState(false);
  const [simTampered, setSimTampered] = useState(false);
  const [simExpectedHash, setSimExpectedHash] = useState('');
  const [simActualHash, setSimActualHash] = useState('');

  const simSampleEvent = events[0] || {
    sequence_number: 48291,
    action: 'PART11_SIGNATURE_RECORDED',
    entity_name: 'APPROVAL_STEP',
    entity_id: 'CAPA-2026-089',
    previous_event_hash: '7f9a3d1c8b02e4a56f91c20b88d17e3a94c5102b8e4f6a12d9c3b7a104e82f19',
    event_hash: '3c8e12a9b7d40f51e62a94c871d20b5e4a9c31f802d76e14b85a20f931c48d72',
  };
  const simBasePayload = `seq=${simSampleEvent.sequence_number}|action=${simSampleEvent.action}|entity=${simSampleEvent.entity_name}:${simSampleEvent.entity_id}|prev=${(simSampleEvent.previous_event_hash || 'GENESIS').slice(0, 16)}`;
  const simDisplayPayload = simTampered ? `${simBasePayload}!` : simBasePayload;

  useEffect(() => {
    let active = true;
    async function computeSimHashes() {
      try {
        if (typeof window !== 'undefined' && window.crypto?.subtle) {
          const enc = new TextEncoder();
          const bufExp = await window.crypto.subtle.digest('SHA-256', enc.encode(simBasePayload));
          const hexExp = Array.from(new Uint8Array(bufExp)).map((b) => b.toString(16).padStart(2, '0')).join('');
          const bufAct = await window.crypto.subtle.digest('SHA-256', enc.encode(simDisplayPayload));
          const hexAct = Array.from(new Uint8Array(bufAct)).map((b) => b.toString(16).padStart(2, '0')).join('');
          if (active) {
            setSimExpectedHash(hexExp);
            setSimActualHash(hexAct);
          }
        }
      } catch {
        // ignore WebCrypto fallback
      }
    }
    if (simOpen) {
      void computeSimHashes();
    }
    return () => {
      active = false;
    };
  }, [simOpen, simBasePayload, simDisplayPayload]);

  const loadEvents = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await ApiClient.getAuditEvents(
        pageSize,
        pageOffset,
        entityFilter !== 'ALL' ? entityFilter : undefined
      );
      setEvents(res.events || []);
    } catch (err) {
      setError((err as Error).message || 'Unable to load audit events.');
    } finally {
      setLoading(false);
    }
  }, [pageOffset, entityFilter]);

  useEffect(() => {
    loadEvents();
  }, [loadEvents]);

  const handleVerifyChain = async () => {
    setVerifying(true);
    try {
      const latestSeq = events.reduce((max, e) => Math.max(max, e.sequence_number), 1000);
      const toSeq = Math.max(1000, latestSeq);
      const res = await ApiClient.verifyAuditLedger(1, toSeq);
      setVerifyState({
        status: res.isValid ? 'VERIFIED' : 'BROKEN',
        totalEventsVerified: res.totalEventsVerified,
        fromSeq: 1,
        toSeq,
        brokenSequenceNumber: res.brokenSequenceNumber,
        failureReason: res.failureReason,
        checkedAt: new Date().toISOString(),
      });
      pushToast({
        type: res.isValid ? 'success' : 'error',
        title: res.isValid ? 'Cryptographic Chain Verified' : 'Integrity Anomaly Detected',
        message: res.isValid
          ? `${res.totalEventsVerified} blocks verified across sequence #1–#${toSeq}.`
          : res.failureReason || `Broken at sequence #${res.brokenSequenceNumber}`,
      });
    } catch (err) {
      setVerifyState({
        status: 'ERROR',
        totalEventsVerified: 0,
        failureReason: (err as Error).message,
        checkedAt: new Date().toISOString(),
      });
      pushToast({ type: 'error', title: 'Verification Request Failed', message: (err as Error).message });
    } finally {
      setVerifying(false);
    }
  };

  const uniqueActors = useMemo(() => {
    const names = new Set<string>();
    events.forEach((e) => {
      if (e.actor_name) names.add(e.actor_name);
    });
    return Array.from(names).sort();
  }, [events]);

  const uniqueActions = useMemo(() => {
    const actions = new Set<string>();
    events.forEach((e) => actions.add(e.action));
    return Array.from(actions).sort();
  }, [events]);

  const filteredEvents = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    const seqQ = sequenceSearch.trim();
    return events.filter((e) => {
      if (userFilter !== 'ALL' && (e.actor_name || 'System') !== userFilter) return false;
      if (actionFilter !== 'ALL' && e.action !== actionFilter) return false;
      if (seqQ && !String(e.sequence_number).includes(seqQ)) return false;
      if (startDate && e.created_at.slice(0, 10) < startDate) return false;
      if (endDate && e.created_at.slice(0, 10) > endDate) return false;
      if (q) {
        const hit =
          e.entity_id.toLowerCase().includes(q) ||
          e.entity_name.toLowerCase().includes(q) ||
          (e.reason_for_change || '').toLowerCase().includes(q) ||
          (e.event_hash || '').toLowerCase().includes(q);
        if (!hit) return false;
      }
      return true;
    });
  }, [events, searchTerm, userFilter, actionFilter, sequenceSearch, startDate, endDate]);

  const latestSeq = events[0]?.sequence_number ?? 0;

  const activeFilterCount =
    (searchTerm.trim() ? 1 : 0) +
    (userFilter !== 'ALL' ? 1 : 0) +
    (actionFilter !== 'ALL' ? 1 : 0) +
    (entityFilter !== 'ALL' ? 1 : 0) +
    (sequenceSearch.trim() ? 1 : 0) +
    (startDate ? 1 : 0) +
    (endDate ? 1 : 0);

  const clearAllFilters = () => {
    setSearchTerm('');
    setUserFilter('ALL');
    setActionFilter('ALL');
    setEntityFilter('ALL');
    setSequenceSearch('');
    setStartDate('');
    setEndDate('');
    setPageOffset(0);
  };

  const handleExportCsv = () => {
    const csvEscape = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const header = ['Sequence', 'Timestamp', 'Actor', 'Action', 'Entity', 'Entity ID', 'Reason', 'Event Hash'];
    const lines = [
      header.join(','),
      ...filteredEvents.map((e) =>
        [
          e.sequence_number,
          e.created_at,
          e.actor_name || 'System',
          e.action,
          e.entity_name,
          e.entity_id,
          e.reason_for_change || '',
          e.event_hash || '',
        ]
          .map(csvEscape)
          .join(',')
      ),
    ];
    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `audittrail-ledger-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    pushToast({ type: 'success', title: 'Audit Ledger Exported', message: `${filteredEvents.length} events exported to CSV.` });
  };

  const bannerStyle =
    verifyState.status === 'VERIFIED'
      ? { bg: COLORS.successSoft, border: '#BBF7D0', accent: COLORS.success }
      : verifyState.status === 'BROKEN' || verifyState.status === 'ERROR'
        ? { bg: COLORS.criticalSoft, border: '#FECACA', accent: COLORS.critical }
        : { bg: COLORS.warningSoft, border: '#FDE68A', accent: COLORS.warning };

  return (
    <div>
      <PageHeader
        title="Tamper-Evident Audit Ledger"
        subtitle="Complete, chronological and verifiable audit records."
        breadcrumbs={[{ label: 'Compliance & Audit' }, { label: 'Audit Ledger' }]}
        actions={
          <>
            <button type="button" className="at-btn at-btn-secondary" onClick={loadEvents}>
              <IconRefresh size={14} />
              <span>Refresh</span>
            </button>
            <button type="button" className="at-btn at-btn-secondary" onClick={handleExportCsv} disabled={filteredEvents.length === 0}>
              <IconDownload size={14} />
              <span>Export CSV</span>
            </button>
            <button
              type="button"
              className="at-btn at-btn-secondary"
              onClick={() => setSimOpen((prev) => !prev)}
            >
              <span>{simOpen ? 'Hide Tamper Sandbox' : 'Simulate Tamper Check'}</span>
            </button>
            <button
              type="button"
              className="at-btn at-btn-primary"
              disabled={verifying}
              onClick={handleVerifyChain}
            >
              <IconShieldCheck size={15} />
              <span>{verifying ? 'Verifying Chain...' : 'Verify Cryptographic Chain'}</span>
            </button>
          </>
        }
      />

      {/* Chain Status Banner — strictly reflects actual backend verification */}
      <div
        className="at-card"
        style={{
          padding: '16px 20px',
          marginBottom: '18px',
          backgroundColor: bannerStyle.bg,
          borderColor: bannerStyle.border,
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: '16px',
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
          {verifyState.status === 'VERIFIED' ? (
            <IconShieldCheck size={22} color={bannerStyle.accent} />
          ) : (
            <IconAlertTriangle size={22} color={bannerStyle.accent} />
          )}
          <div>
            <div style={{ fontSize: '14px', fontWeight: 700, color: COLORS.textMain }}>
              {verifyState.status === 'UNVERIFIED' && 'Verification Pending • Run Cryptographic Chain Check'}
              {verifyState.status === 'VERIFIED' && 'Unbroken Chain • RFC 8785 JCS'}
              {verifyState.status === 'BROKEN' && `Chain Tampering / Gap Detected at Sequence #${verifyState.brokenSequenceNumber ?? '?'}`}
              {verifyState.status === 'ERROR' && 'Verification Request Failed'}
            </div>
            <div style={{ fontSize: '12.5px', color: COLORS.textSecondary, marginTop: '2px' }}>
              {verifyState.status === 'VERIFIED' &&
                `Verified ${verifyState.totalEventsVerified} blocks (Range #${verifyState.fromSeq}–#${verifyState.toSeq}) • Checked ${new Date(verifyState.checkedAt!).toLocaleString()}`}
              {verifyState.status === 'UNVERIFIED' &&
                `Latest visible sequence: #${latestSeq} • Tenant ${tenantId.slice(0, 8)}... • Click "Verify Cryptographic Chain" to validate SHA-256 links.`}
              {(verifyState.status === 'BROKEN' || verifyState.status === 'ERROR') &&
                (verifyState.failureReason || 'Cryptographic chain verification did not pass.')}
            </div>
          </div>
        </div>
        <StatusBadge status={verifyState.status} />
      </div>

      {/* Non-Destructive Client-Side Tamper Simulator Sandbox */}
      {simOpen && (
        <div
          className="at-card"
          style={{
            padding: '16px 18px',
            marginBottom: '18px',
            borderColor: simTampered ? '#FECACA' : '#BFDBFE',
            backgroundColor: simTampered ? COLORS.criticalSoft : '#F8FAFC',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap', marginBottom: '12px' }}>
            <div>
              <div style={{ fontSize: '14px', fontWeight: 700, color: COLORS.textMain }}>
                SHA-256 Chain Tamper Simulator (Read-Only Sandbox)
              </div>
              <div style={{ fontSize: '12px', color: COLORS.textSecondary }}>
                Demonstrates RFC 8785 tamper-evidence in memory without modifying any database record.
              </div>
            </div>
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              {!simTampered ? (
                <button type="button" className="at-btn at-btn-danger" onClick={() => setSimTampered(true)}>
                  Simulate 1-Char Tamper
                </button>
              ) : (
                <button type="button" className="at-btn at-btn-success" onClick={() => setSimTampered(false)}>
                  Restore Verified State
                </button>
              )}
            </div>
          </div>

          <div className="at-grid-2" style={{ gap: '12px' }}>
            <div style={{ padding: '12px', borderRadius: '8px', backgroundColor: '#FFFFFF', border: `1px solid ${COLORS.border}` }}>
              <div style={{ fontSize: '11px', fontWeight: 700, textTransform: 'uppercase', color: COLORS.textSecondary }}>
                Block #{Math.max(1, simSampleEvent.sequence_number - 1)} → Canonical Payload
              </div>
              <div className="at-mono" style={{ fontSize: '11.5px', marginTop: '6px', wordBreak: 'break-all', color: simTampered ? COLORS.critical : COLORS.textMain }}>
                {simDisplayPayload}
              </div>
              <div style={{ fontSize: '11px', color: COLORS.textSecondary, marginTop: '6px' }}>
                {simTampered ? '1 character (!) injected into payload in memory.' : 'Unmodified canonical event payload.'}
              </div>
            </div>

            <div style={{ padding: '12px', borderRadius: '8px', backgroundColor: '#FFFFFF', border: `1px solid ${simTampered ? '#FECACA' : '#BBF7D0'}` }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', marginBottom: '6px' }}>
                <span style={{ fontSize: '11px', fontWeight: 700, textTransform: 'uppercase', color: COLORS.textSecondary }}>
                  Block #{simSampleEvent.sequence_number} SHA-256 Digest
                </span>
                <StatusBadge status={simTampered ? 'BROKEN' : 'VERIFIED'} />
              </div>
              <div style={{ fontSize: '11px', color: COLORS.textSecondary }}>Expected Hash:</div>
              <div className="at-mono" style={{ fontSize: '11px', wordBreak: 'break-all', color: COLORS.success, marginBottom: '6px' }}>
                {simExpectedHash || 'Computing...'}
              </div>
              <div style={{ fontSize: '11px', color: COLORS.textSecondary }}>Computed Hash:</div>
              <div className="at-mono" style={{ fontSize: '11px', wordBreak: 'break-all', color: simTampered ? COLORS.critical : COLORS.success }}>
                {simActualHash || 'Computing...'}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Multi-Facet Audit Filters */}
      <div className="at-card" style={{ padding: '16px', marginBottom: '18px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
        <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'center' }}>
          <SearchFilter
            value={searchTerm}
            onChange={setSearchTerm}
            placeholder="Search by Object ID, entity, reason, or hash..."
            minWidth="240px"
          />
          <select aria-label="User Filter" className="at-select at-filter-select" style={{ width: '180px' }} value={userFilter} onChange={(e) => setUserFilter(e.target.value)}>
            <option value="ALL">User: All Actors</option>
            {uniqueActors.map((name) => (
              <option key={name} value={name}>{name}</option>
            ))}
          </select>
          <select aria-label="Action Type Filter" className="at-select at-filter-select" style={{ width: '165px' }} value={actionFilter} onChange={(e) => setActionFilter(e.target.value)}>
            <option value="ALL">Action: All</option>
            {uniqueActions.map((act) => (
              <option key={act} value={act}>{act}</option>
            ))}
          </select>
          <select
            aria-label="Record Type Filter"
            className="at-select at-filter-select"
            style={{ width: '185px' }}
            value={entityFilter}
            onChange={(e) => {
              setPageOffset(0);
              setEntityFilter(e.target.value);
            }}
          >
            <option value="ALL">Record Type: All</option>
            <option value="incidents">incidents</option>
            <option value="investigations">investigations</option>
            <option value="capas">capas</option>
            <option value="capa_actions">capa_actions</option>
            <option value="documents">documents</option>
            <option value="electronic_signatures">electronic_signatures</option>
            <option value="approval_workflows">approval_workflows</option>
            <option value="users">users</option>
          </select>
        </div>

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' }}>
            <input
              type="text"
              className="at-input at-mono at-filter-select"
              style={{ width: '140px' }}
              placeholder="Sequence #"
              value={sequenceSearch}
              onChange={(e) => setSequenceSearch(e.target.value)}
            />
            <DateRangePicker
              startDate={startDate}
              endDate={endDate}
              onStartChange={setStartDate}
              onEndChange={setEndDate}
            />
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            {activeFilterCount > 0 && (
              <button
                type="button"
                className="at-btn at-btn-ghost"
                style={{ padding: '4px 10px', fontSize: '12px', color: COLORS.primary }}
                onClick={clearAllFilters}
              >
                Clear Filters ({activeFilterCount})
              </button>
            )}
            <span style={{ fontSize: '12.5px', color: COLORS.textSecondary }}>
              Showing <strong>{filteredEvents.length}</strong> events
            </span>
            <button
              type="button"
              className="at-btn at-btn-secondary"
              style={{ padding: '4px 10px', fontSize: '12px' }}
              disabled={pageOffset === 0}
              onClick={() => setPageOffset((p) => Math.max(0, p - pageSize))}
            >
              Prev
            </button>
            <button
              type="button"
              className="at-btn at-btn-secondary"
              style={{ padding: '4px 10px', fontSize: '12px' }}
              disabled={events.length < pageSize}
              onClick={() => setPageOffset((p) => p + pageSize)}
            >
              Next
            </button>
          </div>
        </div>
      </div>

      {error && (
        <div style={{ marginBottom: '16px' }}>
          <ErrorState message={error} onRetry={loadEvents} />
        </div>
      )}

      {loading ? (
        <LoadingState message="Loading immutable audit ledger..." />
      ) : (
        <div className="at-card" style={{ overflow: 'hidden' }}>
          <DataTable
            keyExtractor={(row) => row.id}
            rows={filteredEvents}
            onRowClick={(row) => setSelectedEvent(row)}
            emptyTitle="No audit events match filters"
            emptyDescription="Reset active filters or adjust sequence/date range."
            columns={[
              {
                key: 'sequence',
                header: 'Sequence',
                render: (row) => (
                  <span className="at-mono" style={{ fontWeight: 700, color: COLORS.textMain }}>
                    #{row.sequence_number}
                  </span>
                ),
              },
              {
                key: 'user',
                header: 'User',
                render: (row) => (
                  <div>
                    <div style={{ fontWeight: 600 }}>{row.actor_name || 'System'}</div>
                    <div style={{ fontSize: '11px', color: COLORS.textSecondary }}>
                      {new Date(row.created_at).toLocaleString()}
                    </div>
                  </div>
                ),
              },
              {
                key: 'action',
                header: 'Action',
                render: (row) => <StatusBadge status={row.action} />,
              },
              {
                key: 'object',
                header: 'Object',
                render: (row) => (
                  <div>
                    <div className="at-mono" style={{ fontSize: '12px', fontWeight: 600 }}>
                      {row.entity_name}
                    </div>
                    <div className="at-mono" style={{ fontSize: '11px', color: COLORS.textSecondary }}>
                      {row.entity_id.slice(0, 12)}...
                    </div>
                  </div>
                ),
              },
              {
                key: 'hash',
                header: 'Hash',
                render: (row) => (
                  <span className="at-mono" style={{ fontSize: '12px', color: COLORS.success }}>
                    {row.event_hash.slice(0, 8)}...{row.event_hash.slice(-4)}
                  </span>
                ),
              },
              {
                key: 'inspect',
                header: 'Details',
                render: (row) => (
                  <button
                    type="button"
                    className="at-btn at-btn-secondary"
                    style={{ padding: '4px 10px', fontSize: '12px' }}
                    onClick={(e) => {
                      e.stopPropagation();
                      setSelectedEvent(row);
                    }}
                  >
                    Inspect
                  </button>
                ),
              },
            ]}
          />
        </div>
      )}

      {/* Audit Event Detail Drawer */}
      <SlideOverDrawer
        isOpen={Boolean(selectedEvent)}
        title={selectedEvent ? `Audit Event #${selectedEvent.sequence_number}` : 'Audit Event'}
        subtitle={selectedEvent ? `Tenant: ${tenantId}` : undefined}
        onClose={() => setSelectedEvent(null)}
        width="680px"
      >
        <AuditEventDetails event={selectedEvent} verificationStatus={verifyState.status} />
      </SlideOverDrawer>
    </div>
  );
};
