import React, { useEffect, useState } from 'react';
import { ScreenId, useAppContext } from '../context/AppContext';
import { COLORS, GlobalDesignStyles } from '../styles/theme';
import { AppSidebar } from './AppSidebar';
import { TopNavbar } from './TopNavbar';
import { ToastContainer } from './ui';
import {
  IconAlertTriangle,
  IconClipboardCheck,
  IconDashboard,
  IconFileSignature,
  IconMenu,
} from './Icons';

export type { ScreenId } from '../context/AppContext';

interface LayoutProps {
  currentScreen: ScreenId;
  onSelectScreen: (screen: ScreenId, entityId?: string) => void;
  selectedIncidentId?: string;
  selectedCapaId?: string;
  children: React.ReactNode;
}

export const Layout: React.FC<LayoutProps> = ({
  currentScreen,
  onSelectScreen,
  selectedIncidentId,
  selectedCapaId,
  children,
}) => {
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth <= 1024 && window.innerWidth > 768 : false
  );
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const { pendingApprovals, isDemoMode } = useAppContext();

  useEffect(() => {
    if (!mobileMenuOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMobileMenuOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [mobileMenuOpen]);

  const bottomTabs: Array<{ id: ScreenId | 'more'; label: string; icon: React.ReactNode; badge?: number }> = [
    { id: 'dashboard', label: 'Home', icon: <IconDashboard size={18} /> },
    { id: 'incidents', label: 'Incidents', icon: <IconAlertTriangle size={18} /> },
    { id: 'capas', label: 'CAPAs', icon: <IconClipboardCheck size={18} /> },
    {
      id: 'approvals',
      label: 'Sign',
      icon: <IconFileSignature size={18} />,
      badge: pendingApprovals.length > 0 ? pendingApprovals.length : undefined,
    },
    { id: 'more', label: 'More', icon: <IconMenu size={18} /> },
  ];

  const isTabActive = (tabId: ScreenId | 'more') => {
    if (tabId === 'more') return mobileMenuOpen;
    if (tabId === currentScreen) return true;
    if (tabId === 'incidents' && (currentScreen === 'incident-details' || currentScreen === 'root-cause')) return true;
    if (tabId === 'capas' && currentScreen === 'capa-actions') return true;
    return false;
  };

  return (
    <div style={{ display: 'flex', height: '100dvh', width: '100%', backgroundColor: COLORS.background, overflow: 'hidden' }}>
      <GlobalDesignStyles />
      <AppSidebar
        currentScreen={currentScreen}
        onSelectScreen={(screen) => onSelectScreen(screen)}
        collapsed={sidebarCollapsed}
        onToggleCollapse={() => setSidebarCollapsed((c) => !c)}
        selectedIncidentId={selectedIncidentId}
        selectedCapaId={selectedCapaId}
        pendingCount={pendingApprovals.length}
      />

      {/* Mobile Slide-Out Navigation Drawer */}
      {mobileMenuOpen && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            backgroundColor: 'rgba(15, 23, 42, 0.56)',
            zIndex: 90,
            display: 'flex',
          }}
          onClick={() => setMobileMenuOpen(false)}
        >
          <div onClick={(e) => e.stopPropagation()} style={{ height: '100%' }}>
            <AppSidebar
              currentScreen={currentScreen}
              onSelectScreen={(screen) => onSelectScreen(screen)}
              collapsed={false}
              onToggleCollapse={() => setMobileMenuOpen(false)}
              selectedIncidentId={selectedIncidentId}
              selectedCapaId={selectedCapaId}
              pendingCount={pendingApprovals.length}
              isMobileDrawer
              onCloseMobileDrawer={() => setMobileMenuOpen(false)}
            />
          </div>
        </div>
      )}

      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0, overflow: 'hidden' }}>
        <TopNavbar onNavigate={onSelectScreen} onOpenMobileMenu={() => setMobileMenuOpen(true)} />
        <main className="at-main-scroll">
          <div key={isDemoMode ? 'demo' : 'live'} style={{ maxWidth: '1440px', margin: '0 auto', width: '100%' }}>
            {children}
          </div>
        </main>
      </div>

      {/* Mobile App Bottom Navigation Bar */}
      <nav aria-label="Mobile quick navigation" className="at-mobile-bottom-nav">
        {bottomTabs.map((tab) => {
          const active = isTabActive(tab.id);
          return (
            <button
              key={tab.id}
              type="button"
              aria-current={active ? 'page' : undefined}
              aria-expanded={tab.id === 'more' ? mobileMenuOpen : undefined}
              onClick={() => {
                if (tab.id === 'more') {
                  setMobileMenuOpen((prev) => !prev);
                } else {
                  setMobileMenuOpen(false);
                  onSelectScreen(tab.id);
                }
              }}
              style={{
                flex: 1,
                minHeight: '44px',
                border: 'none',
                background: 'transparent',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '3px',
                padding: '4px 2px',
                color: active ? COLORS.primary : COLORS.textSecondary,
                fontSize: '10.5px',
                fontWeight: active ? 700 : 500,
                cursor: 'pointer',
                position: 'relative',
              }}
            >
              <span style={{ position: 'relative', display: 'inline-flex' }}>
                {tab.icon}
                {tab.badge !== undefined && (
                  <span
                    style={{
                      position: 'absolute',
                      top: '-5px',
                      right: '-8px',
                      backgroundColor: COLORS.critical,
                      color: '#FFFFFF',
                      borderRadius: '999px',
                      fontSize: '9px',
                      fontWeight: 700,
                      padding: '0 4px',
                      lineHeight: '14px',
                    }}
                  >
                    {tab.badge}
                  </span>
                )}
              </span>
              <span>{tab.label}</span>
            </button>
          );
        })}
      </nav>

      <ToastContainer />
    </div>
  );
};
