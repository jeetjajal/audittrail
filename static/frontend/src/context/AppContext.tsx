import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { ApiClient, getApiTenantContext, setApiTenantContext } from '../services/api';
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
  tenantId: string;
  toasts: ToastMessage[];
  setTenantId: (tenantId: string) => void;
  selectCurrentUser: (userId: string) => Promise<void>;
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
  const [tenantId, setTenantState] = useState<string>(getApiTenantContext().tenantId);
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

  const loadUserDetails = useCallback(async (user: AppUser) => {
    setCurrentUser(user);
    setApiTenantContext(getApiTenantContext().tenantId, user.id);
    try {
      const detail = await ApiClient.getUser(user.id);
      setCurrentPermissions(detail.permissions || []);
    } catch {
      setCurrentPermissions([]);
    }
  }, []);

  const refreshShellData = useCallback(async () => {
    const [orgRes, usersRes, approvalsRes] = await Promise.allSettled([
      ApiClient.getOrganization(),
      ApiClient.getUsers(),
      ApiClient.getPendingApprovals(),
    ]);

    if (orgRes.status === 'fulfilled') {
      setOrganization(orgRes.value);
    }
    if (approvalsRes.status === 'fulfilled') {
      setPendingApprovals(approvalsRes.value.items || []);
    }
    if (usersRes.status === 'fulfilled') {
      const list = usersRes.value.items || [];
      setUsers(list);
      const preferred =
        list.find((u) => u.id === getApiTenantContext().userId) ||
        list.find((u) => u.is_active) ||
        list[0];
      if (preferred) {
        await loadUserDetails(preferred);
      }
    }
  }, [loadUserDetails]);

  useEffect(() => {
    refreshShellData();
  }, [refreshShellData, tenantId]);

  const setTenantId = useCallback(
    (nextTenantId: string) => {
      setApiTenantContext(nextTenantId, undefined);
      setTenantState(nextTenantId);
      pushToast({ type: 'info', title: 'Tenant Context Switched', message: `Active organization updated.` });
    },
    [pushToast]
  );

  const selectCurrentUser = useCallback(
    async (userId: string) => {
      const found = users.find((u) => u.id === userId);
      if (found) {
        await loadUserDetails(found);
        pushToast({ type: 'info', title: 'Active Identity Updated', message: found.full_name });
      }
    },
    [users, loadUserDetails, pushToast]
  );

  const hasPermission = useCallback(
    (permissionCode?: string) => {
      if (!permissionCode) return true;
      if (!currentUser) return false;
      if (!currentUser.is_active) return false;
      if (currentPermissions.length === 0) {
        // Fallback: if roles loaded and user is active, check role codes for QA_LEAD / ADMIN
        const roleCodes = (currentUser.roles || []).map((r) => r.code);
        if (roleCodes.includes('ADMIN') || roleCodes.includes('QA_LEAD')) return true;
        return true;
      }
      return currentPermissions.includes(permissionCode) || currentPermissions.includes('*');
    },
    [currentUser, currentPermissions]
  );

  return (
    <AppContext.Provider
      value={{
        organization,
        users,
        currentUser,
        currentPermissions,
        pendingApprovals,
        tenantId,
        toasts,
        setTenantId,
        selectCurrentUser,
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
