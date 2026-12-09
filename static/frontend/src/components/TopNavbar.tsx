import React, { useEffect, useState } from 'react';
import { ScreenId, useAppContext } from '../context/AppContext';
import { ApiClient } from '../services/api';
import { COLORS, SHADOWS } from '../styles/theme';
import { IconBell, IconBuilding, IconSearch, IconShieldCheck } from './Icons';

interface TopNavbarProps {
  onNavigate: (screen: ScreenId, entityId?: string) => void;
}

export const TopNavbar: React.FC<TopNavbarProps> = ({ onNavigate }) => {
  const {
    organization,
    users,
    currentUser,
    currentPermissions,
    pendingApprovals,
    tenantId,
    setTenantId,
    selectCurrentUser,
  } = useAppContext();

  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<
    Array<{ id: string; label: string; sublabel: string; screen: ScreenId; entityId?: string }>
  >([]);
  const [searchOpen, setSearchOpen] = useState(false);
  const [notifOpen, setNotifOpen] = useState(false);
  const [tenantMenuOpen, setTenantMenuOpen] = useState(false);
  const [customTenantInput, setCustomTenantInput] = useState(tenantId);

  useEffect(() => {
    setCustomTenantInput(tenantId);
  }, [tenantId]);

  useEffect(() => {
    const q = searchQuery.trim().toLowerCase();
    if (q.length < 2) {
      setSearchResults([]);
      return;
    }

    let cancelled = false;
    const timer = setTimeout(async () => {
      const [incRes, capaRes] = await Promise.allSettled([
        ApiClient.getIncidents({ limit: '25' }),
        ApiClient.getCapas({ limit: '25' }),
      ]);
      if (cancelled) return;

      const hits: Array<{ id: string; label: string; sublabel: string; screen: ScreenId; entityId?: string }> = [];
      if (incRes.status === 'fulfilled') {
        for (const inc of incRes.value.items || []) {
          if (
            inc.incident_number.toLowerCase().includes(q) ||
            inc.title.toLowerCase().includes(q)
          ) {
            hits.push({
              id: `inc-${inc.id}`,
              label: `${inc.incident_number} — ${inc.title}`,
              sublabel: `Incident • ${inc.severity} • ${inc.status}`,
              screen: 'incident-details',
              entityId: inc.id,
            });
          }
        }
      }
      if (capaRes.status === 'fulfilled') {
        for (const c of capaRes.value.items || []) {
          if (c.capa_number.toLowerCase().includes(q) || c.title.toLowerCase().includes(q)) {
            hits.push({
              id: `capa-${c.id}`,
              label: `${c.capa_number} — ${c.title}`,
              sublabel: `CAPA • ${c.risk_level} • ${c.status}`,
              screen: 'capa-actions',
              entityId: c.id,
            });
          }
        }
      }
      setSearchResults(hits.slice(0, 8));
      setSearchOpen(true);
    }, 220);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [searchQuery]);

  const primaryRole = currentUser?.roles?.[0]?.name || currentUser?.job_title || 'Quality User';
  const initials = currentUser?.full_name
    ? currentUser.full_name
        .split(' ')
        .map((n) => n[0])
        .join('')
        .slice(0, 2)
        .toUpperCase()
    : 'QA';

  return (
    <header
      style={{
        height: '60px',
        backgroundColor: '#FFFFFF',
        borderBottom: `1px solid ${COLORS.border}`,
        padding: '0 24px',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '16px',
        flexShrink: 0,
        position: 'relative',
        zIndex: 40,
      }}
    >
      {/* Left: Organization / Tenant Selector + Global Search */}
      <div style={{ display: 'flex', alignItems: 'center', gap: '14px', flex: 1, minWidth: 0 }}>
        <div style={{ position: 'relative' }}>
          <button
            type="button"
            onClick={() => setTenantMenuOpen((prev) => !prev)}
            className="at-btn at-btn-secondary"
            style={{ padding: '6px 12px', fontSize: '12.5px' }}
          >
            <IconBuilding size={15} color={COLORS.primary} />
            <span style={{ maxWidth: '220px', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {organization?.name || 'Loading Tenant...'}
            </span>
            {organization?.fda_establishment_id && (
              <span className="at-mono" style={{ fontSize: '11px', color: COLORS.textSecondary }}>
                • {organization.fda_establishment_id.startsWith('FEI') ? organization.fda_establishment_id : `FEI ${organization.fda_establishment_id}`}
              </span>
            )}
          </button>

          {tenantMenuOpen && (
            <div
              style={{
                position: 'absolute',
                top: '110%',
                left: 0,
                width: '320px',
                backgroundColor: '#FFFFFF',
                border: `1px solid ${COLORS.border}`,
                borderRadius: '10px',
                boxShadow: SHADOWS.elevated,
                padding: '14px',
                zIndex: 100,
              }}
            >
              <div style={{ fontSize: '12px', fontWeight: 700, color: COLORS.textMain, marginBottom: '6px' }}>
                Active Organization / Tenant Context
              </div>
              <div style={{ fontSize: '11.5px', color: COLORS.textSecondary, marginBottom: '10px' }}>
                PostgreSQL RLS isolates all queries to this Tenant UUID.
              </div>
              <input
                type="text"
                className="at-input at-mono"
                style={{ fontSize: '11.5px', marginBottom: '10px' }}
                value={customTenantInput}
                onChange={(e) => setCustomTenantInput(e.target.value)}
                aria-label="Tenant UUID"
              />
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
                <button
                  type="button"
                  className="at-btn at-btn-secondary"
                  style={{ padding: '5px 10px', fontSize: '12px' }}
                  onClick={() => setTenantMenuOpen(false)}
                >
                  Close
                </button>
                <button
                  type="button"
                  className="at-btn at-btn-primary"
                  style={{ padding: '5px 10px', fontSize: '12px' }}
                  onClick={() => {
                    if (customTenantInput.trim()) {
                      setTenantId(customTenantInput.trim());
                    }
                    setTenantMenuOpen(false);
                  }}
                >
                  Switch Tenant
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Global Search */}
        <div style={{ position: 'relative', flex: '1 1 280px', maxWidth: '420px' }}>
          <span
            style={{
              position: 'absolute',
              left: '10px',
              top: '50%',
              transform: 'translateY(-50%)',
              color: COLORS.textSecondary,
              pointerEvents: 'none',
              display: 'flex',
            }}
          >
            <IconSearch size={15} />
          </span>
          <input
            type="text"
            className="at-input"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onFocus={() => searchResults.length > 0 && setSearchOpen(true)}
            placeholder="Global search: Incident #, CAPA #..."
            style={{ paddingLeft: '32px', backgroundColor: COLORS.surfaceMuted }}
          />
          {searchOpen && searchResults.length > 0 && (
            <div
              style={{
                position: 'absolute',
                top: '110%',
                left: 0,
                right: 0,
                backgroundColor: '#FFFFFF',
                border: `1px solid ${COLORS.border}`,
                borderRadius: '10px',
                boxShadow: SHADOWS.elevated,
                overflow: 'hidden',
                zIndex: 100,
              }}
            >
              {searchResults.map((hit) => (
                <button
                  key={hit.id}
                  type="button"
                  onClick={() => {
                    onNavigate(hit.screen, hit.entityId);
                    setSearchOpen(false);
                    setSearchQuery('');
                  }}
                  style={{
                    width: '100%',
                    textAlign: 'left',
                    padding: '10px 14px',
                    border: 'none',
                    borderBottom: `1px solid ${COLORS.border}`,
                    backgroundColor: '#FFFFFF',
                    cursor: 'pointer',
                  }}
                >
                  <div style={{ fontSize: '13px', fontWeight: 600, color: COLORS.textMain }}>{hit.label}</div>
                  <div style={{ fontSize: '11.5px', color: COLORS.textSecondary }}>{hit.sublabel}</div>
                </button>
              ))}
              <button
                type="button"
                onClick={() => setSearchOpen(false)}
                style={{
                  width: '100%',
                  padding: '6px 12px',
                  border: 'none',
                  backgroundColor: COLORS.surfaceMuted,
                  fontSize: '11.5px',
                  color: COLORS.textSecondary,
                  cursor: 'pointer',
                }}
              >
                Dismiss search
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Right: Notifications, Role & Permission Indicator, User Profile */}
      <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
        {/* Notifications */}
        <div style={{ position: 'relative' }}>
          <button
            type="button"
            className="at-btn at-btn-secondary"
            style={{ padding: '7px 10px', position: 'relative' }}
            aria-label="Notifications"
            onClick={() => setNotifOpen((prev) => !prev)}
          >
            <IconBell size={16} />
            {pendingApprovals.length > 0 && (
              <span
                style={{
                  position: 'absolute',
                  top: '-5px',
                  right: '-5px',
                  backgroundColor: COLORS.critical,
                  color: '#FFFFFF',
                  borderRadius: '999px',
                  fontSize: '10px',
                  fontWeight: 700,
                  padding: '1px 5px',
                }}
              >
                {pendingApprovals.length}
              </span>
            )}
          </button>

          {notifOpen && (
            <div
              style={{
                position: 'absolute',
                top: '112%',
                right: 0,
                width: '320px',
                backgroundColor: '#FFFFFF',
                border: `1px solid ${COLORS.border}`,
                borderRadius: '10px',
                boxShadow: SHADOWS.elevated,
                padding: '12px',
                zIndex: 100,
              }}
            >
              <div style={{ fontSize: '13px', fontWeight: 700, marginBottom: '8px', color: COLORS.textMain }}>
                Pending Quality Authorizations ({pendingApprovals.length})
              </div>
              {pendingApprovals.length === 0 ? (
                <div style={{ fontSize: '12px', color: COLORS.textSecondary, padding: '8px 0' }}>
                  No pending electronic signatures.
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', maxHeight: '240px', overflowY: 'auto' }}>
                  {pendingApprovals.slice(0, 5).map((step) => (
                    <button
                      key={step.step_id}
                      type="button"
                      onClick={() => {
                        setNotifOpen(false);
                        onNavigate('approvals');
                      }}
                      style={{
                        textAlign: 'left',
                        padding: '8px 10px',
                        borderRadius: '7px',
                        border: `1px solid ${COLORS.border}`,
                        backgroundColor: COLORS.surfaceMuted,
                        cursor: 'pointer',
                      }}
                    >
                      <div style={{ fontSize: '12.5px', fontWeight: 600, color: COLORS.textMain }}>
                        {step.step_name}
                      </div>
                      <div style={{ fontSize: '11.5px', color: COLORS.textSecondary }}>
                        {step.entity_type} • Role: {step.required_role_name}
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Role & Permission Indicator */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '6px',
            padding: '5px 10px',
            borderRadius: '999px',
            backgroundColor: COLORS.successSoft,
            border: '1px solid #BBF7D0',
            fontSize: '11.5px',
            fontWeight: 600,
            color: COLORS.success,
          }}
          title={`${currentPermissions.length} authorized permissions active`}
        >
          <IconShieldCheck size={14} />
          <span>{primaryRole}</span>
          {currentPermissions.length > 0 && <span>({currentPermissions.length} perms)</span>}
        </div>

        {/* User Profile */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <div
            style={{
              width: '32px',
              height: '32px',
              borderRadius: '50%',
              backgroundColor: COLORS.sidebar,
              color: '#FFFFFF',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontSize: '12px',
              fontWeight: 700,
              flexShrink: 0,
            }}
          >
            {initials}
          </div>
          <select
            aria-label="Active User Profile"
            className="at-select"
            value={currentUser?.id || ''}
            onChange={(e) => e.target.value && selectCurrentUser(e.target.value)}
            style={{ width: 'auto', minWidth: '170px', padding: '5px 8px', fontSize: '12.5px', fontWeight: 600 }}
          >
            {users.length === 0 ? (
              <option value="">Dr. Eleanor Mitchell</option>
            ) : (
              users
                .filter((u) => u.is_active)
                .map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.full_name}
                  </option>
                ))
            )}
          </select>
        </div>
      </div>
    </header>
  );
};
