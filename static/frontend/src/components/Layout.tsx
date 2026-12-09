import React, { useState } from 'react';
import { ScreenId, useAppContext } from '../context/AppContext';
import { COLORS, GlobalDesignStyles } from '../styles/theme';
import { AppSidebar } from './AppSidebar';
import { TopNavbar } from './TopNavbar';
import { ToastContainer } from './ui';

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
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const { pendingApprovals } = useAppContext();

  return (
    <div style={{ display: 'flex', height: '100vh', width: '100%', backgroundColor: COLORS.background, overflow: 'hidden' }}>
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

      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0, overflow: 'hidden' }}>
        <TopNavbar onNavigate={onSelectScreen} />
        <main style={{ flex: 1, overflowY: 'auto', padding: '24px 28px', minWidth: 0 }}>
          <div style={{ maxWidth: '1440px', margin: '0 auto', width: '100%' }}>{children}</div>
        </main>
      </div>

      <ToastContainer />
    </div>
  );
};
