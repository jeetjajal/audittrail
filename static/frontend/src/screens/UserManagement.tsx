import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useAppContext } from '../context/AppContext';
import { ApiClient } from '../services/api';
import { COLORS, TYPOGRAPHY } from '../styles/theme';
import { AppUser } from '../types';
import {
  DataTable,
  ErrorState,
  LoadingState,
  Modal,
  PageHeader,
  PermissionGuard,
  SearchFilter,
  SlideOverDrawer,
  StatusBadge,
} from '../components/Common';
import { IconRefresh } from '../components/Icons';

export const UserManagement: React.FC = () => {
  const { refreshShellData, pushToast } = useAppContext();

  const [users, setUsers] = useState<AppUser[]>([]);
  const [roles, setRoles] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'ACTIVE' | 'INACTIVE'>('ALL');

  const [drawerUser, setDrawerUser] = useState<AppUser | null>(null);
  const [toggleUser, setToggleUser] = useState<AppUser | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [uRes, rRes] = await Promise.allSettled([ApiClient.getUsers(), ApiClient.getRoles()]);
      if (uRes.status === 'fulfilled') setUsers(uRes.value.items || []);
      else setError(uRes.reason?.message || 'Unable to load users');

      if (rRes.status === 'fulfilled') setRoles(rRes.value.items || []);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const handleInspectUser = async (user: AppUser) => {
    setDrawerUser(user);
    try {
      const detailed = await ApiClient.getUser(user.id);
      setDrawerUser({ ...user, permissions: detailed.permissions || [] });
    } catch {
      // keep summary user
    }
  };

  const handleToggleStatus = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!toggleUser || !reason.trim()) return;
    setBusy(true);
    try {
      const nextActive = !toggleUser.is_active;
      await ApiClient.updateUserStatus(toggleUser.id, nextActive, reason.trim());
      setToggleUser(null);
      setReason('');
      pushToast({
        type: 'success',
        title: nextActive ? 'User Activated' : 'User Deactivated',
        message: toggleUser.full_name,
      });
      await loadData();
      await refreshShellData();
    } catch (err) {
      pushToast({ type: 'error', title: 'Status Update Failed', message: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const filteredUsers = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return users.filter((u) => {
      if (statusFilter === 'ACTIVE' && !u.is_active) return false;
      if (statusFilter === 'INACTIVE' && u.is_active) return false;
      if (q) {
        const hit =
          u.full_name.toLowerCase().includes(q) ||
          u.email.toLowerCase().includes(q) ||
          (u.job_title || '').toLowerCase().includes(q);
        if (!hit) return false;
      }
      return true;
    });
  }, [users, searchTerm, statusFilter]);

  return (
    <div>
      <PageHeader
        title="Users & Role Authority"
        subtitle="Authorized personnel, RBAC role assignments, and 21 CFR Part 11 signoff authority."
        breadcrumbs={[{ label: 'Administration' }, { label: 'Users & Roles' }]}
        actions={
          <button type="button" className="at-btn at-btn-secondary" onClick={loadData}>
            <IconRefresh size={14} />
            <span>Refresh</span>
          </button>
        }
      />

      <div className="at-card" style={{ padding: '14px 16px', marginBottom: '18px', display: 'flex', gap: '12px', flexWrap: 'wrap', alignItems: 'center' }}>
        <SearchFilter
          value={searchTerm}
          onChange={setSearchTerm}
          placeholder="Search by name, email, or title..."
        />
        <select
          aria-label="User Status Filter"
          className="at-select at-filter-select"
          style={{ width: '170px' }}
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value as any)}
        >
          <option value="ALL">Status: All</option>
          <option value="ACTIVE">ACTIVE</option>
          <option value="INACTIVE">INACTIVE</option>
        </select>
        <span style={{ fontSize: '12.5px', color: COLORS.textSecondary }}>
          <strong>{filteredUsers.length}</strong> personnel
        </span>
      </div>

      {error && (
        <div style={{ marginBottom: '16px' }}>
          <ErrorState message={error} onRetry={loadData} />
        </div>
      )}

      {loading ? (
        <LoadingState message="Loading authorized personnel and roles..." />
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
          <div className="at-card" style={{ overflow: 'hidden' }}>
            <DataTable
              keyExtractor={(row) => row.id}
              rows={filteredUsers}
              onRowClick={handleInspectUser}
              columns={[
                {
                  key: 'name',
                  header: 'Personnel',
                  render: (row) => (
                    <div>
                      <div style={{ fontWeight: 600 }}>{row.full_name}</div>
                      <div style={{ fontSize: '12px', color: COLORS.textSecondary }}>{row.email}</div>
                    </div>
                  ),
                },
                {
                  key: 'title',
                  header: 'Job Title / Dept',
                  render: (row) => (
                    <span style={{ fontSize: '12.5px' }}>
                      {row.job_title || '—'} {row.department ? `• ${row.department}` : ''}
                    </span>
                  ),
                },
                {
                  key: 'roles',
                  header: 'Assigned Roles',
                  render: (row) => (
                    <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                      {(row.roles || []).length === 0 ? (
                        <span style={{ fontSize: '12px', color: COLORS.textSecondary }}>None</span>
                      ) : (
                        row.roles!.map((r) => <StatusBadge key={r.id} status={r.name} />)
                      )}
                    </div>
                  ),
                },
                {
                  key: 'status',
                  header: 'Status',
                  render: (row) => <StatusBadge status={row.is_active ? 'ACTIVE' : 'INACTIVE'} />,
                },
                {
                  key: 'action',
                  header: 'Action',
                  render: (row) => (
                    <PermissionGuard>
                      <button
                        type="button"
                        className="at-btn at-btn-secondary"
                        style={{ padding: '4px 10px', fontSize: '12px' }}
                        onClick={(e) => {
                          e.stopPropagation();
                          setToggleUser(row);
                        }}
                      >
                        {row.is_active ? 'Deactivate' : 'Activate'}
                      </button>
                    </PermissionGuard>
                  ),
                },
              ]}
            />
          </div>

          <div className="at-card" style={{ padding: '20px' }}>
            <h2 style={{ ...TYPOGRAPHY.cardTitle, margin: '0 0 12px 0' }}>System Roles & Signoff Authority Matrix</h2>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '12px' }}>
              {roles.map((r) => (
                <div key={r.id} style={{ padding: '12px', borderRadius: '8px', border: `1px solid ${COLORS.border}`, backgroundColor: COLORS.surfaceMuted }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '4px' }}>
                    <strong>{r.name}</strong>
                    <span className="at-mono" style={{ fontSize: '11px', color: COLORS.textSecondary }}>{r.assigned_users_count} users</span>
                  </div>
                  <div style={{ fontSize: '12px', color: COLORS.textSecondary }}>{r.description || r.code}</div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      <SlideOverDrawer
        isOpen={Boolean(drawerUser)}
        title={drawerUser?.full_name || 'User Details'}
        subtitle={drawerUser?.email}
        onClose={() => setDrawerUser(null)}
        width="500px"
      >
        {drawerUser && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            <div style={{ display: 'flex', gap: '8px' }}>
              <StatusBadge status={drawerUser.is_active ? 'ACTIVE' : 'INACTIVE'} />
              {(drawerUser.roles || []).map((r) => <StatusBadge key={r.id} status={r.name} />)}
            </div>
            <div>
              <div style={{ fontSize: '13px', fontWeight: 700, marginBottom: '6px' }}>Granted Permissions ({drawerUser.permissions?.length || 0})</div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                {(drawerUser.permissions || []).length === 0 ? (
                  <span style={{ fontSize: '12.5px', color: COLORS.textSecondary }}>No explicit permissions returned.</span>
                ) : (
                  drawerUser.permissions!.map((p) => (
                    <span key={p} className="at-mono" style={{ fontSize: '11px', padding: '3px 7px', borderRadius: '5px', backgroundColor: COLORS.surfaceMuted, border: `1px solid ${COLORS.border}` }}>
                      {p}
                    </span>
                  ))
                )}
              </div>
            </div>
          </div>
        )}
      </SlideOverDrawer>

      <Modal
        isOpen={Boolean(toggleUser)}
        title={`${toggleUser?.is_active ? 'Deactivate' : 'Activate'} Personnel Account`}
        onClose={() => setToggleUser(null)}
        width="460px"
      >
        <form onSubmit={handleToggleStatus} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <p style={{ margin: 0, fontSize: '13px', color: COLORS.textSecondary }}>
            21 CFR Part 11 requires an auditable justification to change account status for <strong>{toggleUser?.full_name}</strong>.
          </p>
          <textarea
            className="at-textarea"
            rows={3}
            required
            placeholder="Reason for change..."
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
            <button type="button" className="at-btn at-btn-secondary" onClick={() => setToggleUser(null)}>Cancel</button>
            <button type="submit" className="at-btn at-btn-primary" disabled={busy}>Confirm</button>
          </div>
        </form>
      </Modal>
    </div>
  );
};
