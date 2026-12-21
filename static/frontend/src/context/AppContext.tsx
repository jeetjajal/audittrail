import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { ApiClient, getApiBearerToken, isApiDemoMode, setApiBearerToken, setApiDemoMode } from '../services/api';
import { AuthMode, ForgeBridgeClient } from '../services/forge-bridge';
import { AppUser, ApprovalStep, OrganizationProfile } from '../types';

export type ScreenId =
  | 'dashboard'
  | 'incidents'
  | 'incident-details'
  | 'investigation'
  | 'root-cause'
  | 'ai-assistant'
  | 'capas'
  | 'capa-actions'
  | 'evidence'
  | 'approvals'
  | 'audit-ledger'
  | 'reports'
  | 'settings'
  | 'users';

export interface ToastMessage {
  id: string;
  type: 'success' | 'error' | 'info' | 'warning';
  title: string;
  message?: string;
}

interface AppContextValue {
  organization: OrganizationProfile | null;
  users: AppUser[];
  currentUser: AppUser | null;
  currentPermissions: string[];
  pendingApprovals: ApprovalStep[];
  isAuthenticated: boolean;
  isDemoMode: boolean;
  toggleDemoMode: (enabled?: boolean) => void;
  toasts: ToastMessage[];
  setAuthToken: (token?: string) => void;
  loginWithEmailPassword: (email: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  refreshShellData: () => Promise<void>;
  hasPermission: (permissionCode?: string) => boolean;
  pushToast: (toast: Omit<ToastMessage, 'id'>) => void;
  dismissToast: (id: string) => void;
}

const AppContext = createContext<AppContextValue | undefined>(undefined);

export const AppProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [organization, setOrganization] = useState<OrganizationProfile | null>(null);
  const [users, setUsers] = useState<AppUser[]>([]);
  const [currentUser, setCurrentUser] = useState<AppUser | null>(null);
  const [currentPermissions, setCurrentPermissions] = useState<string[]>([]);
  const [pendingApprovals, setPendingApprovals] = useState<ApprovalStep[]>([]);
  const [isAuthenticated, setIsAuthenticated] = useState<boolean>(Boolean(getApiBearerToken()));
  const [isDemoMode, setIsDemoModeState] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    if (window.location.search.includes('demo=0')) {
      setApiDemoMode(false);
      return false;
    }
    const enabled =
      window.location.search.includes('demo=1') ||
      (!ForgeBridgeClient.isForgeRuntime() && !getApiBearerToken());
    setApiDemoMode(enabled);
    return enabled;
  });
  const [authMode, setAuthMode] = useState<AuthMode>(
    getApiBearerToken() ? 'STANDALONE' : 'UNAUTHENTICATED'
  );
  const [toasts, setToasts] = useState<ToastMessage[]>([]);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const pushToast = useCallback(
    (toast: Omit<ToastMessage, 'id'>) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      setToasts((prev) => [...prev, { ...toast, id }]);
      setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, 5000);
    },
    []
  );

  const loadAuthenticatedUser = useCallback(async (userId: string, fallbackUser?: AppUser) => {
    try {
      const detail = await ApiClient.getUser(userId);
      setCurrentUser(detail);
      setCurrentPermissions(detail.permissions || []);
    } catch {
      if (fallbackUser) {
        setCurrentUser(fallbackUser);
      }
      setCurrentPermissions([]);
    }
  }, []);

  const refreshShellData = useCallback(async () => {
    if (!getApiBearerToken() && !isApiDemoMode()) {
      setOrganization(null);
      setUsers([]);
      setCurrentUser(null);
      setCurrentPermissions([]);
      setPendingApprovals([]);
      setIsAuthenticated(false);
      return;
    }

    const [orgRes, usersRes, approvalsRes] = await Promise.allSettled([
      ApiClient.getOrganization(),
      ApiClient.getUsers(),
      ApiClient.getPendingApprovals(),
    ]);

    if (orgRes.status === 'fulfilled') {
      setOrganization(orgRes.value);
      setIsAuthenticated(true);
    }
    if (approvalsRes.status === 'fulfilled') {
      setPendingApprovals(approvalsRes.value.items || []);
    }
    if (usersRes.status === 'fulfilled') {
      const list = usersRes.value.items || [];
      setUsers(list);
      if (currentUser?.id) {
        const matched = list.find((u) => u.id === currentUser.id);
        if (matched) {
          await loadAuthenticatedUser(matched.id, matched);
        }
      }
    }
  }, [currentUser?.id, loadAuthenticatedUser]);

  useEffect(() => {
    let cancelled = false;
    async function bootstrapSession() {
      if (!getApiBearerToken() && ForgeBridgeClient.isForgeRuntime()) {
        try {
          const forgeSession = await ForgeBridgeClient.resolveForgeSession();
          if (!cancelled && forgeSession.mode === 'FORGE' && forgeSession.token) {
            setApiBearerToken(forgeSession.token);
            setAuthMode('FORGE');
            setIsAuthenticated(true);
          }
        } catch {
          if (!cancelled) {
            setApiBearerToken(undefined);
            setAuthMode('UNAUTHENTICATED');
            setIsAuthenticated(false);
          }
        }
      }
      if (!cancelled) {
        await refreshShellData();
      }
    }
    void bootstrapSession();
    return () => {
      cancelled = true;
    };
  }, [refreshShellData]);

  const setAuthToken = useCallback(
    (token?: string) => {
      setApiBearerToken(token);
      setAuthMode(token ? 'STANDALONE' : 'UNAUTHENTICATED');
      setIsAuthenticated(Boolean(token));
      void refreshShellData();
    },
    [refreshShellData]
  );

  const loginWithEmailPassword = useCallback(
    async (email: string, password: string) => {
      const wasDemo = isDemoMode;
      setApiDemoMode(false);
      try {
        const session = await ApiClient.loginStandalone(email, password);
        setIsDemoModeState(false);
        setAuthMode('STANDALONE');
        setOrganization(session.organization);
        setCurrentUser(session.user);
        setCurrentPermissions((session.user as AppUser & { permissions?: string[] }).permissions || []);
        setIsAuthenticated(true);
        await refreshShellData();
      } catch (err) {
        if (wasDemo) {
          setApiDemoMode(true);
        }
        throw err;
      }
    },
    [isDemoMode, refreshShellData]
  );

  const logout = useCallback(async () => {
    if (authMode === 'STANDALONE') {
      await ApiClient.logoutStandalone();
    } else {
      setApiBearerToken(undefined);
    }
    setAuthMode('UNAUTHENTICATED');
    const restoreDemo = typeof window !== 'undefined' && !window.location.search.includes('demo=0');
    setApiDemoMode(restoreDemo);
    setIsDemoModeState(restoreDemo);
    setOrganization(null);
    setUsers([]);
    setCurrentUser(null);
    setCurrentPermissions([]);
    setPendingApprovals([]);
    setIsAuthenticated(false);
    if (restoreDemo) {
      await refreshShellData();
    }
  }, [authMode, refreshShellData]);

  const toggleDemoMode = useCallback(
    (enabled?: boolean) => {
      const next = enabled !== undefined ? enabled : !isDemoMode;
      setApiDemoMode(next);
      setIsDemoModeState(next);
      if (next) {
        pushToast({
          type: 'info',
          title: 'Demo Mode Enabled',
          message: 'Showing temporary sample eQMS data across all modules.',
        });
      } else {
        setOrganization(null);
        setUsers([]);
        setCurrentUser(null);
        setCurrentPermissions([]);
        setPendingApprovals([]);
        setIsAuthenticated(false);
      }
      void refreshShellData();
    },
    [isDemoMode, pushToast, refreshShellData]
  );

  const hasPermission = useCallback(
    (permissionCode?: string) => {
      if (!permissionCode) return false;
      if (isDemoMode) return true;
      if (!currentUser || !currentUser.is_active) return false;
      return currentPermissions.includes(permissionCode);
    },
    [currentUser, currentPermissions, isDemoMode]
  );

  return (
    <AppContext.Provider
      value={{
        organization,
        users,
        currentUser,
        currentPermissions,
        pendingApprovals,
        isAuthenticated,
        isDemoMode,
        toggleDemoMode,
        toasts,
        setAuthToken,
        loginWithEmailPassword,
        logout,
        refreshShellData,
        hasPermission,
        pushToast,
        dismissToast,
      }}
    >
      {children}
    </AppContext.Provider>
  );
};

export function useAppContext() {
  const ctx = useContext(AppContext);
  if (!ctx) {
    throw new Error('useAppContext must be used inside AppProvider');
  }
  return ctx;
}
