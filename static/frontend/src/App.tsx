import React, { useCallback, useEffect, useState } from 'react';
import { AppProvider, ScreenId, useAppContext } from './context/AppContext';
import { Layout } from './components/Layout';
import { ApiClient } from './services/api';
import { ExecutiveDashboard } from './screens/ExecutiveDashboard';
import { IncidentManagement } from './screens/IncidentManagement';
import { IncidentDetails } from './screens/IncidentDetails';
import { InvestigationWorkspace } from './screens/InvestigationWorkspace';
import { RootCauseAnalysis } from './screens/RootCauseAnalysis';
import { AiInvestigationAssistant } from './screens/AiInvestigationAssistant';
import { CapaManagement } from './screens/CapaManagement';
import { CapaActionDetails } from './screens/CapaActionDetails';
import { EvidenceCenter } from './screens/EvidenceCenter';
import { ApprovalCenter } from './screens/ApprovalCenter';
import { AuditLedger } from './screens/AuditLedger';
import { ReportsAnalytics } from './screens/ReportsAnalytics';
import { OrganizationSettings } from './screens/OrganizationSettings';
import { UserManagement } from './screens/UserManagement';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function safeUuidSegment(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = decodeURIComponent(value).trim();
  return UUID_REGEX.test(trimmed) ? trimmed : undefined;
}

function parseRouteFromHash(): { screen: ScreenId; entityId?: string } {
  const raw = window.location.hash.replace(/^#/, '') || window.location.pathname;
  const cleaned = raw.replace(/^\/+/, '');
  const parts = cleaned.split('/').filter(Boolean);

  if (parts.length === 0 || parts[0] === 'dashboard') return { screen: 'dashboard' };
  if (parts[0] === 'incidents' && parts[2] === 'rca') {
    const id = safeUuidSegment(parts[1]);
    return id ? { screen: 'root-cause', entityId: id } : { screen: 'incidents' };
  }
  if (parts[0] === 'incidents' && parts[1]) {
    const id = safeUuidSegment(parts[1]);
    return id ? { screen: 'incident-details', entityId: id } : { screen: 'incidents' };
  }
  if (parts[0] === 'incidents') return { screen: 'incidents' };
  if (parts[0] === 'rca') return { screen: 'root-cause' };
  if (parts[0] === 'capa' && parts[1]) {
    const id = safeUuidSegment(parts[1]);
    return id ? { screen: 'capa-actions', entityId: id } : { screen: 'capas' };
  }
  if (parts[0] === 'capa') return { screen: 'capas' };
  if (parts[0] === 'evidence') return { screen: 'evidence' };
  if (parts[0] === 'approvals') return { screen: 'approvals' };
  if (parts[0] === 'audit-ledger') return { screen: 'audit-ledger' };
  if (parts[0] === 'reports') return { screen: 'reports' };
  if (parts[0] === 'settings') return { screen: 'settings' };
  if (parts[0] === 'users') return { screen: 'users' };
  return { screen: 'dashboard' };
}

function buildHashForScreen(screen: ScreenId, incidentId?: string, capaId?: string): string {
  switch (screen) {
    case 'dashboard':
      return '#/dashboard';
    case 'incidents':
      return '#/incidents';
    case 'incident-details':
      return incidentId ? `#/incidents/${incidentId}` : '#/incidents';
    case 'root-cause':
    case 'investigation':
    case 'ai-assistant':
      return incidentId ? `#/incidents/${incidentId}/rca` : '#/rca';
    case 'capas':
      return '#/capa';
    case 'capa-actions':
      return capaId ? `#/capa/${capaId}` : '#/capa';
    case 'evidence':
      return '#/evidence';
    case 'approvals':
      return '#/approvals';
    case 'audit-ledger':
      return '#/audit-ledger';
    case 'reports':
      return '#/reports';
    case 'settings':
      return '#/settings';
    case 'users':
      return '#/users';
    default:
      return '#/dashboard';
  }
}

const AppShell: React.FC = () => {
  const { isDemoMode } = useAppContext();
  const initialRoute = parseRouteFromHash();
  const [currentScreen, setCurrentScreen] = useState<ScreenId>(initialRoute.screen);
  const [selectedIncidentId, setSelectedIncidentId] = useState<string>(
    initialRoute.screen === 'incident-details' || initialRoute.screen === 'root-cause'
      ? initialRoute.entityId || ''
      : ''
  );
  const [selectedCapaId, setSelectedCapaId] = useState<string>(
    initialRoute.screen === 'capa-actions' ? initialRoute.entityId || '' : ''
  );

  // Hydrate default active incident/CAPA IDs from live backend so contextual RCA/CAPA routes work out of the box
  useEffect(() => {
    let active = true;
    (async () => {
      const [incRes, capaRes] = await Promise.allSettled([
        ApiClient.getIncidents({ limit: '1' }),
        ApiClient.getCapas({ limit: '1' }),
      ]);
      if (!active) return;
      if (incRes.status === 'fulfilled' && incRes.value.items?.[0]?.id) {
        setSelectedIncidentId((prev) => prev || incRes.value.items[0].id);
      }
      if (capaRes.status === 'fulfilled' && capaRes.value.items?.[0]?.id) {
        setSelectedCapaId((prev) => prev || capaRes.value.items[0].id);
      }
    })();
    return () => {
      active = false;
    };
  }, [isDemoMode]);

  useEffect(() => {
    const onHashChange = () => {
      const parsed = parseRouteFromHash();
      setCurrentScreen(parsed.screen);
      if (parsed.entityId && (parsed.screen === 'incident-details' || parsed.screen === 'root-cause')) {
        setSelectedIncidentId(parsed.entityId);
      } else if (parsed.entityId && parsed.screen === 'capa-actions') {
        setSelectedCapaId(parsed.entityId);
      }
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  const handleNavigate = useCallback(
    (screen: ScreenId, entityId?: string) => {
      let nextInc = selectedIncidentId;
      let nextCapa = selectedCapaId;
      if (entityId) {
        if (
          screen === 'incident-details' ||
          screen === 'investigation' ||
          screen === 'root-cause' ||
          screen === 'ai-assistant'
        ) {
          nextInc = entityId;
          setSelectedIncidentId(entityId);
        } else if (screen === 'capa-actions') {
          nextCapa = entityId;
          setSelectedCapaId(entityId);
        }
      }
      setCurrentScreen(screen);
      const nextHash = buildHashForScreen(screen, nextInc, nextCapa);
      if (window.location.hash !== nextHash) {
        window.location.hash = nextHash;
      }
    },
    [selectedIncidentId, selectedCapaId]
  );

  return (
    <Layout
      currentScreen={currentScreen}
      onSelectScreen={handleNavigate}
      selectedIncidentId={selectedIncidentId}
      selectedCapaId={selectedCapaId}
    >
      {currentScreen === 'dashboard' && <ExecutiveDashboard onNavigate={handleNavigate} />}
      {currentScreen === 'incidents' && <IncidentManagement onNavigate={handleNavigate} />}
      {currentScreen === 'incident-details' && (
        <IncidentDetails incidentId={selectedIncidentId} onNavigate={handleNavigate} />
      )}
      {currentScreen === 'investigation' && (
        <InvestigationWorkspace incidentId={selectedIncidentId} onNavigate={handleNavigate} />
      )}
      {currentScreen === 'root-cause' && (
        <RootCauseAnalysis investigationId={selectedIncidentId} onNavigate={handleNavigate} />
      )}
      {currentScreen === 'ai-assistant' && (
        <AiInvestigationAssistant incidentId={selectedIncidentId} onNavigate={handleNavigate} />
      )}
      {currentScreen === 'capas' && <CapaManagement onNavigate={handleNavigate} />}
      {currentScreen === 'capa-actions' && (
        <CapaActionDetails capaId={selectedCapaId} onNavigate={handleNavigate} />
      )}
      {currentScreen === 'evidence' && <EvidenceCenter onNavigate={handleNavigate} />}
      {currentScreen === 'approvals' && <ApprovalCenter onNavigate={handleNavigate} />}
      {currentScreen === 'audit-ledger' && <AuditLedger />}
      {currentScreen === 'reports' && <ReportsAnalytics onNavigate={handleNavigate} />}
      {currentScreen === 'settings' && <OrganizationSettings />}
      {currentScreen === 'users' && <UserManagement />}
    </Layout>
  );
};

export const App: React.FC = () => (
  <AppProvider>
    <AppShell />
  </AppProvider>
);
