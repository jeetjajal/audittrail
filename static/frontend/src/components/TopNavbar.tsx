import React, { useEffect, useRef, useState } from 'react';
import { ScreenId, useAppContext } from '../context/AppContext';
import { ApiClient } from '../services/api';
import { COLORS, SHADOWS } from '../styles/theme';
import { IconBell, IconBrandLogo, IconBuilding, IconDownload, IconMenu, IconRefresh, IconSearch, IconShieldCheck, IconX } from './Icons';
import { Modal } from './ui';

interface TopNavbarProps {
  onNavigate: (screen: ScreenId, entityId?: string) => void;
  onOpenMobileMenu?: () => void;
}

export const TopNavbar: React.FC<TopNavbarProps> = ({ onNavigate, onOpenMobileMenu }) => {
  const {
    organization,
    currentUser,
    currentPermissions,
    pendingApprovals,
    isAuthenticated,
    isDemoMode,
    loginWithEmailPassword,
    logout,
    pushToast,
  } = useAppContext();

  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<
    Array<{ id: string; label: string; sublabel: string; screen: ScreenId; entityId?: string }>
  >([]);
  const [searchOpen, setSearchOpen] = useState(false);
  const [mobileSearchOpen, setMobileSearchOpen] = useState(false);
  const [notifOpen, setNotifOpen] = useState(false);
  const [deferredInstallPrompt, setDeferredInstallPrompt] = useState<any>(null);
  const [installHelpOpen, setInstallHelpOpen] = useState(false);
  const [isStandaloneApp, setIsStandaloneApp] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.matchMedia('(display-mode: standalone)').matches : false
  );
  const [isRefreshingApp, setIsRefreshingApp] = useState(false);
  const [liveModalOpen, setLiveModalOpen] = useState(false);
  const [liveEmail, setLiveEmail] = useState('');
  const [livePassword, setLivePassword] = useState('');
  const [liveBusy, setLiveBusy] = useState(false);
  const [liveError, setLiveError] = useState<string | null>(null);
  const [liveHealthStatus, setLiveHealthStatus] = useState<string | null>(null);
  const [checkingHealth, setCheckingHealth] = useState(false);
  const searchBoxRef = useRef<HTMLDivElement | null>(null);
  const notifBoxRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (notifOpen && notifBoxRef.current && !notifBoxRef.current.contains(target)) {
        setNotifOpen(false);
      }
      if (searchOpen && searchBoxRef.current && !searchBoxRef.current.contains(target)) {
        setSearchOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setNotifOpen(false);
        setSearchOpen(false);
        setMobileSearchOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [notifOpen, searchOpen]);

  useEffect(() => {
    const onBeforeInstall = (e: Event) => {
      e.preventDefault();
      setDeferredInstallPrompt(e);
    };
    const onAppInstalled = () => {
      setDeferredInstallPrompt(null);
      setIsStandaloneApp(true);
    };
    window.addEventListener('beforeinstallprompt', onBeforeInstall);
    window.addEventListener('appinstalled', onAppInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', onBeforeInstall);
      window.removeEventListener('appinstalled', onAppInstalled);
    };
  }, []);

  const handleInstallApp = async () => {
    if (deferredInstallPrompt && typeof deferredInstallPrompt.prompt === 'function') {
      try {
        await deferredInstallPrompt.prompt();
        await deferredInstallPrompt.userChoice;
      } catch {
        // fallback to guide
      }
      setDeferredInstallPrompt(null);
      return;
    }
    setInstallHelpOpen(true);
  };

  const handleHardRefresh = async () => {
    setIsRefreshingApp(true);
    try {
      if ('caches' in window) {
        const keys = await window.caches.keys();
        await Promise.all(keys.map((k) => window.caches.delete(k)));
      }
      if ('serviceWorker' in navigator) {
        const regs = await navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map((r) => r.update().catch(() => {})));
      }
    } catch {
      // ignore cache cleanup errors
    }
    const url = new URL(window.location.href);
    url.searchParams.set('v', String(Date.now()));
    window.location.replace(url.toString());
  };

  const handleCheckLiveServer = async () => {
    setCheckingHealth(true);
    setLiveError(null);
    setLiveHealthStatus('Waking up eQMS server (~50s cold start on free tier)...');
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 55000);
      const res = await fetch('https://audittrail-ai-backend-qrc8.onrender.com/health/ready', {
        signal: controller.signal,
      });
      clearTimeout(timer);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.message || `HTTP ${res.status}`);
      }
      setLiveHealthStatus(`READY • DB: ${data.database || 'CONNECTED'} (${data.latencyMs ?? 0}ms)`);
    } catch (err) {
      setLiveHealthStatus(null);
      setLiveError((err as Error).name === 'AbortError' ? 'Server wake-up timed out. Please retry in a few seconds.' : (err as Error).message);
    } finally {
      setCheckingHealth(false);
    }
  };

  const handleLiveSignIn = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!liveEmail.trim() || !livePassword) return;
    setLiveBusy(true);
    setLiveError(null);
    try {
      await loginWithEmailPassword(liveEmail.trim(), livePassword);
      setLivePassword('');
      setLiveModalOpen(false);
      pushToast({ type: 'success', title: 'Live Session Active', message: 'Connected to production AuditTrail AI backend.' });
    } catch (err) {
      setLiveError((err as Error).message || 'Sign-in failed. Verify credentials or backend AUTH_STANDALONE_ENABLED.');
    } finally {
      setLiveBusy(false);
    }
  };
  const [readNotifIds, setReadNotifIds] = useState<string[]>(() => {
    try {
      const raw = window.localStorage.getItem('audittrail_read_notifs');
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  });

  const persistReadIds = (ids: string[]) => {
    setReadNotifIds(ids);
    try {
      window.localStorage.setItem('audittrail_read_notifs', JSON.stringify(ids));
    } catch {
      // ignore storage errors
    }
  };

  const unreadCount = pendingApprovals.filter((step) => !readNotifIds.includes(step.step_id)).length;

  const markAllNotificationsRead = () => {
    const merged = Array.from(new Set([...readNotifIds, ...pendingApprovals.map((s) => s.step_id)]));
    persistReadIds(merged);
  };

  const markNotificationRead = (stepId: string) => {
    if (!readNotifIds.includes(stepId)) {
      persistReadIds([...readNotifIds, stepId]);
    }
  };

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
    <>
    <header className="at-topnav">
      {/* Left: Mobile Menu Trigger + Authenticated Organization Badge + Global Search */}
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flex: 1, minWidth: 0 }}>
        {onOpenMobileMenu && (
          <button
            type="button"
            className="at-btn at-btn-secondary at-mobile-only at-topnav-icon-btn"
            style={{ padding: '8px', minWidth: '44px', minHeight: '44px', flexShrink: 0 }}
            aria-label="Open navigation menu"
            onClick={onOpenMobileMenu}
          >
            <IconMenu size={18} />
          </button>
        )}
        <div
          className="at-btn at-btn-secondary"
          style={{ padding: '6px 10px', fontSize: '12px', cursor: 'default', minWidth: 0, maxWidth: '100%' }}
          title="Authenticated Organization (server-enforced)"
        >
          <IconBuilding size={15} color={COLORS.primary} />
          <span className="at-topnav-org-name" style={{ maxWidth: 'min(180px, 34vw)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {organization?.name || (isAuthenticated ? 'Loading Tenant...' : 'AuditTrail AI')}
          </span>
          {organization?.fda_establishment_id && (
            <span className="at-mono at-desktop-only" style={{ fontSize: '11px', color: COLORS.textSecondary }}>
              • {organization.fda_establishment_id.startsWith('FEI') ? organization.fda_establishment_id : `FEI ${organization.fda_establishment_id}`}
            </span>
          )}
        </div>

        {/* Global Search (Desktop) */}
        <div ref={searchBoxRef} className="at-desktop-only" style={{ position: 'relative', flex: '1 1 260px', maxWidth: '400px' }}>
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

      {/* Right: Mobile Search, Install App, Force Refresh, Notifications, Role & Permission Indicator, User Profile */}
      <div className="at-topnav-actions" style={{ display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
        <button
          type="button"
          className="at-btn at-btn-secondary at-mobile-only at-topnav-icon-btn"
          style={{ padding: '8px', minWidth: '40px', minHeight: '40px' }}
          aria-label={mobileSearchOpen ? 'Close search' : 'Open global search'}
          aria-expanded={mobileSearchOpen}
          onClick={() => setMobileSearchOpen((prev) => !prev)}
        >
          <IconSearch size={16} />
        </button>

        {!isStandaloneApp && (
          <button
            type="button"
            className="at-btn at-btn-secondary at-topnav-icon-btn"
            style={{ padding: '7px 10px', minWidth: '40px' }}
            aria-label="Download / Install AuditTrail AI App"
            title="Install AuditTrail AI App on mobile or desktop"
            onClick={() => void handleInstallApp()}
          >
            <IconDownload size={16} color={COLORS.primary} />
            <span className="at-desktop-only" style={{ fontSize: '12px' }}>Install App</span>
          </button>
        )}

        <button
          type="button"
          className="at-btn at-btn-secondary at-topnav-icon-btn"
          style={{ padding: '7px 10px', minWidth: '40px' }}
          aria-label="Refresh app for latest updates"
          title="Refresh app & fetch latest updates"
          disabled={isRefreshingApp}
          onClick={() => void handleHardRefresh()}
        >
          <IconRefresh size={16} className={isRefreshingApp ? 'at-spin' : undefined} />
          <span className="at-desktop-only" style={{ fontSize: '12px' }}>Update</span>
        </button>

        {/* Notifications */}
        <div ref={notifBoxRef} style={{ position: 'relative' }}>
          <button
            type="button"
            className="at-btn at-btn-secondary at-topnav-icon-btn"
            style={{ padding: '7px 10px', position: 'relative', minWidth: '44px' }}
            aria-label="Notifications"
            aria-expanded={notifOpen}
            onClick={() => setNotifOpen((prev) => !prev)}
          >
            <IconBell size={16} />
            {unreadCount > 0 && (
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
                {unreadCount}
              </span>
            )}
          </button>

          {notifOpen && (
            <div className="at-notif-popover">
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '8px',
                  marginBottom: '10px',
                  paddingBottom: '8px',
                  borderBottom: `1px solid ${COLORS.border}`,
                }}
              >
                <div style={{ fontSize: '13px', fontWeight: 700, color: COLORS.textMain, minWidth: 0 }}>
                  Authorizations ({unreadCount > 0 ? `${unreadCount} unread` : `${pendingApprovals.length}`})
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexShrink: 0 }}>
                  {unreadCount > 0 && (
                    <button
                      type="button"
                      onClick={markAllNotificationsRead}
                      style={{
                        border: 'none',
                        background: 'transparent',
                        color: COLORS.primary,
                        fontSize: '11.5px',
                        fontWeight: 600,
                        cursor: 'pointer',
                        padding: '4px 6px',
                        borderRadius: '6px',
                      }}
                    >
                      Mark all as read
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setNotifOpen(false)}
                    aria-label="Close notifications"
                    style={{
                      border: 'none',
                      background: COLORS.surfaceMuted,
                      color: COLORS.textSecondary,
                      borderRadius: '6px',
                      width: '30px',
                      height: '30px',
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      cursor: 'pointer',
                    }}
                  >
                    <IconX size={15} />
                  </button>
                </div>
              </div>
              {pendingApprovals.length === 0 ? (
                <div style={{ fontSize: '12px', color: COLORS.textSecondary, padding: '8px 0' }}>
                  No pending electronic signatures.
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', maxHeight: '240px', overflowY: 'auto' }}>
                  {pendingApprovals.slice(0, 5).map((step) => {
                    const isRead = readNotifIds.includes(step.step_id);
                    return (
                      <button
                        key={step.step_id}
                        type="button"
                        onClick={() => {
                          markNotificationRead(step.step_id);
                          setNotifOpen(false);
                          onNavigate('approvals');
                        }}
                        style={{
                          textAlign: 'left',
                          padding: '8px 10px',
                          borderRadius: '7px',
                          border: `1px solid ${isRead ? COLORS.border : '#BFDBFE'}`,
                          backgroundColor: isRead ? COLORS.surfaceMuted : COLORS.primarySoft,
                          cursor: 'pointer',
                          opacity: isRead ? 0.8 : 1,
                        }}
                      >
                        <div style={{ fontSize: '12.5px', fontWeight: 600, color: COLORS.textMain }}>
                          {step.step_name}
                        </div>
                        <div style={{ fontSize: '11.5px', color: COLORS.textSecondary }}>
                          {step.entity_type} • Role: {step.required_role_name}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Connection Mode & Role Indicator */}
        <button
          type="button"
          className="at-desktop-only"
          onClick={() => setLiveModalOpen(true)}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '6px',
            padding: '5px 10px',
            borderRadius: '999px',
            backgroundColor: isAuthenticated && !isDemoMode ? COLORS.successSoft : COLORS.aiSoft,
            border: `1px solid ${isAuthenticated && !isDemoMode ? '#BBF7D0' : '#C7D2FE'}`,
            fontSize: '11.5px',
            fontWeight: 600,
            color: isAuthenticated && !isDemoMode ? COLORS.success : COLORS.ai,
            cursor: 'pointer',
          }}
          title={`${isAuthenticated && !isDemoMode ? 'Live API Connected' : 'Sandbox Demo Mode'} • Click to configure live sign-in`}
        >
          <IconShieldCheck size={14} />
          <span>{isAuthenticated && !isDemoMode ? `Live API • ${primaryRole}` : `Sandbox • ${primaryRole}`}</span>
        </button>

        {/* Authenticated User Profile / Live Sign-In Trigger */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <button
            type="button"
            onClick={() => setLiveModalOpen(true)}
            style={{
              width: '32px',
              height: '32px',
              borderRadius: '50%',
              backgroundColor: COLORS.sidebar,
              color: '#FFFFFF',
              border: 'none',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontSize: '12px',
              fontWeight: 700,
              flexShrink: 0,
              cursor: 'pointer',
            }}
            aria-label="Account & Live Connection"
            title={`${currentUser?.full_name || 'Guest'} — Click for Live Backend & Sign-In`}
          >
            {initials}
          </button>
          <div className="at-desktop-only" style={{ fontSize: '12.5px', fontWeight: 600, color: COLORS.textMain }}>
            {currentUser?.full_name || 'Guest'}
          </div>
          {isAuthenticated && !isDemoMode && (
            <button
              type="button"
              className="at-btn at-btn-secondary"
              style={{ padding: '5px 10px', fontSize: '11.5px' }}
              onClick={() => void logout()}
            >
              Sign Out
            </button>
          )}
        </div>
      </div>
    </header>
    {mobileSearchOpen && (
      <div
        className="at-mobile-only"
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: '8px',
          padding: '10px 12px',
          backgroundColor: '#FFFFFF',
          borderBottom: `1px solid ${COLORS.border}`,
          position: 'relative',
          zIndex: 39,
          width: '100%',
        }}
      >
        <div style={{ position: 'relative', width: '100%' }}>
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
            placeholder="Search Incident #, CAPA #..."
            style={{ paddingLeft: '32px', backgroundColor: COLORS.surfaceMuted }}
          />
        </div>
        {searchResults.length > 0 && (
          <div
            style={{
              backgroundColor: '#FFFFFF',
              border: `1px solid ${COLORS.border}`,
              borderRadius: '8px',
              overflow: 'hidden',
              maxHeight: '220px',
              overflowY: 'auto',
            }}
          >
            {searchResults.map((hit) => (
              <button
                key={hit.id}
                type="button"
                onClick={() => {
                  onNavigate(hit.screen, hit.entityId);
                  setSearchOpen(false);
                  setMobileSearchOpen(false);
                  setSearchQuery('');
                }}
                style={{
                  width: '100%',
                  textAlign: 'left',
                  padding: '10px 12px',
                  border: 'none',
                  borderBottom: `1px solid ${COLORS.border}`,
                  backgroundColor: '#FFFFFF',
                  cursor: 'pointer',
                  minHeight: '44px',
                }}
              >
                <div style={{ fontSize: '13px', fontWeight: 600, color: COLORS.textMain }}>{hit.label}</div>
                <div style={{ fontSize: '11.5px', color: COLORS.textSecondary }}>{hit.sublabel}</div>
              </button>
            ))}
          </div>
        )}
      </div>
    )}

    <Modal isOpen={liveModalOpen} title="Live eQMS Connection & Sign-In" onClose={() => setLiveModalOpen(false)} width="460px">
      <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
        <div style={{ padding: '10px 12px', borderRadius: '8px', backgroundColor: COLORS.surfaceMuted, border: `1px solid ${COLORS.border}`, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
          <div>
            <div style={{ fontSize: '12.5px', fontWeight: 700, color: COLORS.textMain }}>
              Mode: {isAuthenticated && !isDemoMode ? 'Live API Connected' : 'Sandbox Demo (Graceful Fallback)'}
            </div>
            <div style={{ fontSize: '11.5px', color: COLORS.textSecondary }}>
              {liveHealthStatus || 'Verify Render backend readiness or sign in to a live tenant.'}
            </div>
          </div>
          <button type="button" className="at-btn at-btn-secondary" style={{ fontSize: '12px', padding: '6px 10px' }} disabled={checkingHealth} onClick={() => void handleCheckLiveServer()}>
            <IconRefresh size={13} className={checkingHealth ? 'at-spin' : undefined} />
            <span>{checkingHealth ? 'Checking...' : 'Check Server'}</span>
          </button>
        </div>

        {liveError && (
          <div style={{ padding: '9px 12px', borderRadius: '7px', backgroundColor: COLORS.criticalSoft, border: '1px solid #FECACA', color: COLORS.critical, fontSize: '12px' }}>
            {liveError}
          </div>
        )}

        {!isAuthenticated || isDemoMode ? (
          <form onSubmit={(e) => void handleLiveSignIn(e)} style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            <div>
              <label style={{ display: 'block', fontSize: '12px', fontWeight: 600, marginBottom: '4px' }}>Work Email</label>
              <input
                type="email"
                className="at-input"
                required
                placeholder="qa.lead@company.com"
                value={liveEmail}
                onChange={(e) => setLiveEmail(e.target.value)}
              />
            </div>
            <div>
              <label style={{ display: 'block', fontSize: '12px', fontWeight: 600, marginBottom: '4px' }}>Password</label>
              <input
                type="password"
                className="at-input"
                required
                placeholder="Enter password..."
                value={livePassword}
                onChange={(e) => setLivePassword(e.target.value)}
              />
            </div>
            <div className="at-modal-actions" style={{ marginTop: '4px' }}>
              <button type="button" className="at-btn at-btn-secondary" onClick={() => setLiveModalOpen(false)}>
                Continue in Sandbox
              </button>
              <button type="submit" className="at-btn at-btn-primary" disabled={liveBusy}>
                {liveBusy ? 'Signing In...' : 'Sign In to Live API'}
              </button>
            </div>
          </form>
        ) : (
          <div className="at-modal-actions" style={{ marginTop: '4px' }}>
            <button type="button" className="at-btn at-btn-secondary" onClick={() => setLiveModalOpen(false)}>Close</button>
            <button type="button" className="at-btn at-btn-danger" onClick={() => { void logout(); setLiveModalOpen(false); }}>
              Sign Out
            </button>
          </div>
        )}
      </div>
    </Modal>

    <Modal isOpen={installHelpOpen} title="Install AuditTrail AI App" onClose={() => setInstallHelpOpen(false)} width="440px">
      <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
          <IconBrandLogo size={42} />
          <div>
            <div style={{ fontSize: '15px', fontWeight: 700, color: COLORS.textMain }}>AuditTrail AI</div>
            <div style={{ fontSize: '12px', color: COLORS.textSecondary }}>Installable Progressive Web App (eQMS)</div>
          </div>
        </div>
        <div style={{ padding: '12px', borderRadius: '8px', backgroundColor: COLORS.surfaceMuted, border: `1px solid ${COLORS.border}`, fontSize: '12.5px', color: COLORS.textMain }}>
          <div style={{ fontWeight: 700, marginBottom: '4px' }}>Android / Chrome / Edge:</div>
          <div style={{ color: COLORS.textSecondary }}>Open browser menu (⋮) and tap <strong>Install app</strong> or <strong>Add to Home screen</strong>.</div>
          <div style={{ fontWeight: 700, marginTop: '10px', marginBottom: '4px' }}>iPhone / iPad (Safari):</div>
          <div style={{ color: COLORS.textSecondary }}>Tap the <strong>Share</strong> icon (↑) and select <strong>Add to Home Screen</strong>.</div>
        </div>
        <div className="at-modal-actions" style={{ marginTop: '4px' }}>
          <button type="button" className="at-btn at-btn-primary" onClick={() => setInstallHelpOpen(false)}>
            Got it
          </button>
        </div>
      </div>
    </Modal>
    </>
  );
};
