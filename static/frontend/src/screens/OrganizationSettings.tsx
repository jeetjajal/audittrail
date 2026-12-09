import React, { useCallback, useEffect, useState } from 'react';
import { useAppContext } from '../context/AppContext';
import { ApiClient } from '../services/api';
import { COLORS, TYPOGRAPHY } from '../styles/theme';
import { OrganizationProfile } from '../types';
import { ErrorState, LoadingState, PageHeader, PermissionGuard, StatusBadge } from '../components/Common';
import { IconBuilding, IconRefresh, IconShieldCheck } from '../components/Icons';

export const OrganizationSettings: React.FC = () => {
  const { refreshShellData, pushToast } = useAppContext();

  const [org, setOrg] = useState<OrganizationProfile | null>(null);
  const [dbHealth, setDbHealth] = useState<any | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [name, setName] = useState('');
  const [fdaId, setFdaId] = useState('');
  const [isoStandard, setIsoStandard] = useState('ISO 13485:2016');
  const [isoCertNumber, setIsoCertNumber] = useState('');
  const [isoValidUntil, setIsoValidUntil] = useState('');
  const [saving, setSaving] = useState(false);

  const loadSettings = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [orgRes, dbRes] = await Promise.allSettled([
        ApiClient.getOrganization(),
        ApiClient.getDatabaseHealth(),
      ]);
      if (orgRes.status === 'fulfilled') {
        const o = orgRes.value;
        setOrg(o);
        setName(o.name || '');
        setFdaId(o.fda_establishment_id || '');
        const firstIso = o.iso_certifications?.[0];
        if (firstIso) {
          setIsoStandard(firstIso.standard || 'ISO 13485:2016');
          setIsoCertNumber(firstIso.certificateNumber || '');
          setIsoValidUntil(firstIso.validUntil || '');
        }
      } else {
        setError(orgRes.reason?.message || 'Unable to load organization settings');
      }
      if (dbRes.status === 'fulfilled') setDbHealth(dbRes.value);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadSettings();
  }, [loadSettings]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const isoCertifications = isoCertNumber.trim()
        ? [{ standard: isoStandard, certificateNumber: isoCertNumber.trim(), validUntil: isoValidUntil || '2028-12-31' }]
        : org?.iso_certifications;

      await ApiClient.updateOrganization({
        name: name.trim(),
        fdaEstablishmentId: fdaId.trim() || undefined,
        isoCertifications,
      });
      pushToast({ type: 'success', title: 'Organization Profile Updated' });
      await loadSettings();
      await refreshShellData();
    } catch (err) {
      pushToast({ type: 'error', title: 'Update Failed', message: (err as Error).message });
    } finally {
      setSaving(false);
    }
  };

  if (loading) return <LoadingState message="Loading Organization & Tenant Governance..." />;
  if (error || !org) return <ErrorState message={error || 'Organization not found'} onRetry={loadSettings} />;

  return (
    <div>
      <PageHeader
        title="Organization Settings"
        subtitle="Tenant identity, FDA/ISO medical device registrations, and PostgreSQL RLS governance."
        breadcrumbs={[{ label: 'Administration' }, { label: 'Organization' }]}
        actions={
          <button type="button" className="at-btn at-btn-secondary" onClick={loadSettings}>
            <IconRefresh size={14} />
            <span>Refresh</span>
          </button>
        }
      />

      <form onSubmit={handleSave} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(360px, 1fr))', gap: '20px' }}>
        <section className="at-card" style={{ padding: '20px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <IconBuilding size={18} color={COLORS.primary} />
            <h2 style={{ ...TYPOGRAPHY.cardTitle, margin: 0 }}>Tenant & Regulatory Registration</h2>
          </div>

          <div>
            <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>Legal Organization Name *</label>
            <input type="text" className="at-input" required value={name} onChange={(e) => setName(e.target.value)} />
          </div>

          <div>
            <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>FDA Establishment Identifier (FEI)</label>
            <input type="text" className="at-input at-mono" value={fdaId} onChange={(e) => setFdaId(e.target.value)} />
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
            <div>
              <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>ISO Standard</label>
              <input type="text" className="at-input" value={isoStandard} onChange={(e) => setIsoStandard(e.target.value)} />
            </div>
            <div>
              <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>Certificate #</label>
              <input type="text" className="at-input at-mono" value={isoCertNumber} onChange={(e) => setIsoCertNumber(e.target.value)} />
            </div>
          </div>

          <div style={{ padding: '12px', borderRadius: '8px', backgroundColor: COLORS.surfaceMuted, border: `1px solid ${COLORS.border}`, fontSize: '12px' }}>
            <div><strong>Tenant UUID:</strong> <span className="at-mono">{org.id}</span></div>
            <div style={{ marginTop: '4px' }}><strong>Atlassian Cloud ID:</strong> <span className="at-mono">{org.atlassian_cloud_id || 'Not linked'}</span></div>
            <div style={{ marginTop: '4px' }}><strong>Registered Devices:</strong> {org.totalDevices ?? 0} • <strong>Active Personnel:</strong> {org.totalActiveUsers ?? 0}</div>
          </div>

          <PermissionGuard>
            <div>
              <button type="submit" className="at-btn at-btn-primary" disabled={saving}>
                {saving ? 'Saving...' : 'Save Organization Profile'}
              </button>
            </div>
          </PermissionGuard>
        </section>

        <section className="at-card" style={{ padding: '20px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <IconShieldCheck size={18} color={COLORS.success} />
            <h2 style={{ ...TYPOGRAPHY.cardTitle, margin: 0 }}>Security, RLS & Evidence Retention</h2>
          </div>

          <div style={{ padding: '12px', borderRadius: '8px', backgroundColor: COLORS.surfaceMuted, border: `1px solid ${COLORS.border}`, fontSize: '13px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span>Retention Standard</span>
              <strong>{org.retentionPolicy?.standard || '21 CFR Part 820 / QMSR'}</strong>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span>Minimum Retention</span>
              <strong>{org.retentionPolicy?.minimumYears ?? 10} Years</strong>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span>Object Lock Mode</span>
              <StatusBadge status={org.retentionPolicy?.storageWormEnabled ? org.retentionPolicy.objectLockMode : 'CONFIGURED (UNLOCKED)'} />
            </div>
          </div>

          {dbHealth && (
            <div style={{ padding: '12px', borderRadius: '8px', backgroundColor: COLORS.successSoft, border: '1px solid #BBF7D0', fontSize: '12.5px', display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <div><strong>Database:</strong> {dbHealth.databaseName} ({dbHealth.postgresVersion || 'PostgreSQL'})</div>
              <div><strong>Application Role:</strong> <span className="at-mono">{dbHealth.applicationRole}</span></div>
              <div><strong>RLS Enforcement:</strong> {dbHealth.rlsEnforcedTables} / {dbHealth.totalTables} tables enforced • Latency {dbHealth.latencyMs}ms</div>
            </div>
          )}
        </section>
      </form>
    </div>
  );
};
