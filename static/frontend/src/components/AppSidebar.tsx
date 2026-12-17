import React from 'react';
import { ScreenId } from '../context/AppContext';
import { COLORS } from '../styles/theme';
import {
  IconAlertTriangle,
  IconBarChart,
  IconBuilding,
  IconClipboardCheck,
  IconDashboard,
  IconFileSignature,
  IconFolderLock,
  IconGitBranch,
  IconLinkChain,
  IconMenu,
  IconShieldCheck,
  IconUsers,
} from './Icons';

interface AppSidebarProps {
  currentScreen: ScreenId;
  onSelectScreen: (screen: ScreenId) => void;
  collapsed: boolean;
  onToggleCollapse: () => void;
  selectedIncidentId?: string;
  selectedCapaId?: string;
  pendingCount: number;
  isMobileDrawer?: boolean;
  onCloseMobileDrawer?: () => void;
}

interface NavItem {
  id: ScreenId;
  label: string;
  icon: React.ReactNode;
  badge?: number;
  disabled?: boolean;
}

export const AppSidebar: React.FC<AppSidebarProps> = ({
  currentScreen,
  onSelectScreen,
  collapsed,
  onToggleCollapse,
  selectedIncidentId,
  pendingCount,
  isMobileDrawer = false,
  onCloseMobileDrawer,
}) => {
  const navGroups: Array<{ title: string; items: NavItem[] }> = [
    {
      title: 'Quality Operations',
      items: [
        { id: 'dashboard', label: 'Dashboard', icon: <IconDashboard size={17} /> },
        { id: 'incidents', label: 'Incidents', icon: <IconAlertTriangle size={17} /> },
        {
          id: 'root-cause',
          label: 'RCA Workspace',
          icon: <IconGitBranch size={17} />,
        },
        { id: 'capas', label: 'CAPA Management', icon: <IconClipboardCheck size={17} /> },
        { id: 'evidence', label: 'Evidence Center', icon: <IconFolderLock size={17} /> },
        {
          id: 'approvals',
          label: 'Part 11 Approvals',
          icon: <IconFileSignature size={17} />,
          badge: pendingCount > 0 ? pendingCount : undefined,
        },
      ],
    },
    {
      title: 'Compliance & Audit',
      items: [
        { id: 'audit-ledger', label: 'Audit Ledger', icon: <IconLinkChain size={17} /> },
        { id: 'reports', label: 'Reports', icon: <IconBarChart size={17} /> },
      ],
    },
    {
      title: 'Administration',
      items: [
        { id: 'settings', label: 'Organization', icon: <IconBuilding size={17} /> },
        { id: 'users', label: 'Users & Roles', icon: <IconUsers size={17} /> },
      ],
    },
  ];

  const isNavItemActive = (itemId: ScreenId) => {
    if (itemId === currentScreen) return true;
    if (itemId === 'incidents' && currentScreen === 'incident-details') return true;
    if (itemId === 'root-cause' && (currentScreen === 'investigation' || currentScreen === 'ai-assistant')) return true;
    if (itemId === 'capas' && currentScreen === 'capa-actions') return true;
    return false;
  };

  return (
    <aside
      className={isMobileDrawer ? undefined : 'at-sidebar-desktop'}
      style={{
        width: isMobileDrawer ? '268px' : collapsed ? '72px' : '248px',
        height: '100%',
        backgroundColor: COLORS.sidebar,
        color: '#FFFFFF',
        display: 'flex',
        flexDirection: 'column',
        flexShrink: 0,
        transition: 'width 0.18s ease',
        borderRight: '1px solid rgba(255,255,255,0.08)',
      }}
    >
      {/* Brand Header */}
      <div
        style={{
          height: '60px',
          padding: collapsed ? '0 14px' : '0 18px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: collapsed ? 'center' : 'space-between',
          borderBottom: '1px solid rgba(255,255,255,0.08)',
        }}
      >
        {!collapsed && (
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 }}>
            <div
              style={{
                width: '32px',
                height: '32px',
                borderRadius: '8px',
                backgroundColor: COLORS.primary,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0,
              }}
            >
              <IconShieldCheck size={18} color="#FFFFFF" />
            </div>
            <div style={{ overflow: 'hidden' }}>
              <div style={{ fontSize: '15px', fontWeight: 700, color: '#FFFFFF', letterSpacing: '-0.01em' }}>
                AuditTrail AI
              </div>
              <div style={{ fontSize: '10.5px', color: COLORS.sidebarMuted, whiteSpace: 'nowrap' }}>
                Medical Device eQMS
              </div>
            </div>
          </div>
        )}
        <button
          type="button"
          onClick={isMobileDrawer ? onCloseMobileDrawer : onToggleCollapse}
          aria-label={isMobileDrawer ? 'Close navigation' : collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          style={{
            border: 'none',
            background: 'rgba(255,255,255,0.07)',
            color: COLORS.sidebarText,
            borderRadius: '6px',
            width: isMobileDrawer ? '40px' : '30px',
            height: isMobileDrawer ? '40px' : '30px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            cursor: 'pointer',
          }}
        >
          <IconMenu size={16} />
        </button>
      </div>

      {/* Navigation Groups */}
      <nav aria-label="Primary navigation" style={{ flex: 1, overflowY: 'auto', padding: '14px 10px' }}>
        {navGroups.map((group) => (
          <div key={group.title} style={{ marginBottom: '18px' }}>
            {!collapsed && (
              <div
                style={{
                  fontSize: '10.5px',
                  fontWeight: 700,
                  textTransform: 'uppercase',
                  letterSpacing: '0.07em',
                  color: COLORS.sidebarMuted,
                  padding: '0 10px 6px 10px',
                }}
              >
                {group.title}
              </div>
            )}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
              {group.items.map((item) => {
                const active = isNavItemActive(item.id);
                return (
                  <button
                    key={item.id}
                    type="button"
                    disabled={item.disabled}
                    aria-current={active ? 'page' : undefined}
                    onClick={() => {
                      if (!item.disabled) {
                        onSelectScreen(item.id);
                        onCloseMobileDrawer?.();
                      }
                    }}
                    title={collapsed ? item.label : undefined}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: collapsed ? 'center' : 'space-between',
                      gap: '10px',
                      width: '100%',
                      minHeight: isMobileDrawer ? '44px' : undefined,
                      padding: collapsed ? '10px 0' : isMobileDrawer ? '10px 12px' : '9px 12px',
                      borderRadius: '7px',
                      border: 'none',
                      backgroundColor: active ? COLORS.sidebarActive : 'transparent',
                      color: item.disabled ? '#475569' : active ? '#FFFFFF' : COLORS.sidebarText,
                      fontSize: '13px',
                      fontWeight: active ? 600 : 500,
                      cursor: item.disabled ? 'not-allowed' : 'pointer',
                      textAlign: 'left',
                      transition: 'background-color 0.14s ease, color 0.14s ease',
                    }}
                  >
                    <span style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 }}>
                      {item.icon}
                      {!collapsed && (
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {item.label}
                        </span>
                      )}
                    </span>
                    {!collapsed && item.badge !== undefined && (
                      <span
                        style={{
                          fontSize: '11px',
                          fontWeight: 700,
                          padding: '1px 7px',
                          borderRadius: '999px',
                          backgroundColor: active ? 'rgba(255,255,255,0.22)' : COLORS.ai,
                          color: '#FFFFFF',
                        }}
                      >
                        {item.badge}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </nav>

      {/* Footer Compliance Indicator */}
      {!collapsed && (
        <div
          style={{
            padding: '12px 14px',
            borderTop: '1px solid rgba(255,255,255,0.08)',
            fontSize: '11px',
            color: COLORS.sidebarMuted,
          }}
        >
          <div style={{ fontWeight: 600, color: COLORS.sidebarText }}>FDA QMSR • ISO 13485</div>
          <div style={{ marginTop: '2px' }}>21 CFR Part 11 • RLS Enforced</div>
        </div>
      )}
    </aside>
  );
};
