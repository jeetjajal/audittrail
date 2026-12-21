import React from 'react';
import { COLORS, SHADOWS, TYPOGRAPHY } from '../styles/theme';
import {
  IconAlertTriangle,
  IconCheckCircle,
  IconChevronRight,
  IconLock,
  IconRefresh,
  IconSearch,
  IconX,
  IconXCircle,
} from './Icons';
import { AuditEvent } from '../types';
import { useAppContext } from '../context/AppContext';

export const StatusBadge: React.FC<{
  type?: 'severity' | 'status' | 'capa' | 'review';
  value?: string;
  status?: string;
}> = ({ value, status }) => {
  const badgeValue = (value || status || 'UNKNOWN').toString().toUpperCase();
  let bg = '#F1F5F9';
  let color = '#334155';
  let border = '#CBD5E1';

  if (['CRITICAL', 'REJECTED', 'DISMISSED', 'CANCELLED', 'BROKEN', 'FAILED', 'INACTIVE', 'DEACTIVATED'].includes(badgeValue)) {
    bg = COLORS.criticalSoft;
    color = COLORS.critical;
    border = '#FECACA';
  } else if (['MAJOR', 'CONTAINMENT_ACTIVE', 'HIGH', 'PENDING_REVIEW', 'PENDING', 'APPROVAL_PENDING', 'EFFECTIVENESS_REVIEW', 'VERIFICATION_PENDING', 'REOPENED'].includes(badgeValue)) {
    bg = COLORS.warningSoft;
    color = '#B45309';
    border = '#FDE68A';
  } else if (['CLOSED', 'VERIFIED', 'APPROVED', 'COMPLETED', 'ACCEPTED', 'ACCEPTED_AS_IS', 'ACTIVE', 'CLEAN', 'DONE', 'EFFECTIVE', 'READY', 'UNBROKEN'].includes(badgeValue)) {
    bg = COLORS.successSoft;
    color = COLORS.success;
    border = '#BBF7D0';
  } else if (['INVESTIGATING', 'IN_PROGRESS', 'OPEN', 'ACTION_PLANNING', 'IMPLEMENTATION', 'SUBMITTED', 'TRIAGED', 'RCA_REVIEW', 'CAPA_EVALUATION', 'CAPA_PENDING'].includes(badgeValue)) {
    bg = COLORS.primarySoft;
    color = COLORS.primary;
    border = '#BFDBFE';
  } else if (['AI_ASSISTED', 'NON_BINDING', 'MINOR', 'MEDIUM', 'EDITED_BEFORE_ACCEPT'].includes(badgeValue)) {
    bg = COLORS.aiSoft;
    color = COLORS.ai;
    border = '#C7D2FE';
  }

  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        padding: '2px 8px',
        borderRadius: '999px',
        fontSize: '11px',
        fontWeight: 600,
        textTransform: 'uppercase',
        letterSpacing: '0.03em',
        backgroundColor: bg,
        color,
        border: `1px solid ${border}`,
        whiteSpace: 'nowrap',
      }}
    >
      {badgeValue.replace(/_/g, ' ')}
    </span>
  );
};

export const SeverityBadge: React.FC<{ severity?: string }> = ({ severity }) => {
  const val = (severity || 'MINOR').toUpperCase();
  const colors: Record<string, { bg: string; color: string; dot: string; border: string }> = {
    CRITICAL: { bg: COLORS.criticalSoft, color: COLORS.critical, dot: COLORS.critical, border: '#FECACA' },
    HIGH: { bg: COLORS.criticalSoft, color: COLORS.critical, dot: COLORS.critical, border: '#FECACA' },
    MAJOR: { bg: COLORS.warningSoft, color: '#B45309', dot: COLORS.warning, border: '#FDE68A' },
    MEDIUM: { bg: COLORS.warningSoft, color: '#B45309', dot: COLORS.warning, border: '#FDE68A' },
    MINOR: { bg: COLORS.primarySoft, color: COLORS.primary, dot: COLORS.primary, border: '#BFDBFE' },
    NEGLIGIBLE: { bg: '#F1F5F9', color: COLORS.textSecondary, dot: '#94A3B8', border: COLORS.border },
    LOW: { bg: '#F1F5F9', color: COLORS.textSecondary, dot: '#94A3B8', border: COLORS.border },
  };
  const style = colors[val] || colors.MINOR;

  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: '5px',
        padding: '2px 8px',
        borderRadius: '999px',
        fontSize: '11px',
        fontWeight: 600,
        textTransform: 'uppercase',
        backgroundColor: style.bg,
        color: style.color,
        border: `1px solid ${style.border}`,
        whiteSpace: 'nowrap',
      }}
    >
      <span style={{ width: '6px', height: '6px', borderRadius: '50%', backgroundColor: style.dot }} />
      {val}
    </span>
  );
};

export interface BreadcrumbItem {
  label: string;
  onClick?: () => void;
}

export const Breadcrumbs: React.FC<{ items: BreadcrumbItem[] }> = ({ items }) => (
  <nav aria-label="Breadcrumb" style={{ display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '6px', flexWrap: 'wrap' }}>
    {items.map((item, idx) => (
      <React.Fragment key={idx}>
        {idx > 0 && <IconChevronRight size={13} color={COLORS.textSecondary} />}
        {item.onClick ? (
          <button
            type="button"
            onClick={item.onClick}
            style={{
              background: 'none',
              border: 'none',
              padding: 0,
              fontSize: '12px',
              fontWeight: 500,
              color: COLORS.primary,
              cursor: 'pointer',
            }}
          >
            {item.label}
          </button>
        ) : (
          <span style={{ fontSize: '12px', fontWeight: 500, color: COLORS.textSecondary }}>{item.label}</span>
        )}
      </React.Fragment>
    ))}
  </nav>
);

export const PageHeader: React.FC<{
  title: string;
  subtitle?: string;
  breadcrumbs?: BreadcrumbItem[];
  actions?: React.ReactNode;
}> = ({ title, subtitle, breadcrumbs, actions }) => (
  <div
    style={{
      display: 'flex',
      justifyContent: 'space-between',
      alignItems: 'flex-start',
      gap: '14px',
      marginBottom: '20px',
      flexWrap: 'wrap',
    }}
  >
    <div style={{ minWidth: 0, flex: '1 1 240px' }}>
      {breadcrumbs && breadcrumbs.length > 0 && <Breadcrumbs items={breadcrumbs} />}
      <h1 className="at-page-title">{title}</h1>
      {subtitle && (
        <p style={{ margin: '4px 0 0 0', fontSize: '13.5px', color: COLORS.textSecondary, wordBreak: 'break-word' }}>{subtitle}</p>
      )}
    </div>
    {actions && (
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', maxWidth: '100%' }}>
        {actions}
      </div>
    )}
  </div>
);

export const KPIStatCard: React.FC<{
  title: string;
  value: string | number;
  subtitle?: string;
  badgeText?: string;
  accent?: 'red' | 'blue' | 'indigo' | 'green' | 'amber';
  icon?: React.ReactNode;
  onClick?: () => void;
}> = ({ title, value, subtitle, badgeText, accent = 'blue', icon, onClick }) => {
  const accentMap = {
    red: { bar: COLORS.critical, soft: COLORS.criticalSoft, text: COLORS.critical },
    blue: { bar: COLORS.primary, soft: COLORS.primarySoft, text: COLORS.primary },
    indigo: { bar: COLORS.ai, soft: COLORS.aiSoft, text: COLORS.ai },
    green: { bar: COLORS.success, soft: COLORS.successSoft, text: COLORS.success },
    amber: { bar: COLORS.warning, soft: COLORS.warningSoft, text: '#B45309' },
  };
  const palette = accentMap[accent];

  return (
    <div
      className="at-card at-kpi-card"
      onClick={onClick}
      role={onClick ? 'button' : undefined}
      tabIndex={onClick ? 0 : undefined}
      onKeyDown={(e) => {
        if (onClick && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault();
          onClick();
        }
      }}
      style={{
        padding: '18px 20px',
        cursor: onClick ? 'pointer' : 'default',
        borderTop: `3px solid ${palette.bar}`,
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'space-between',
        gap: '10px',
        minWidth: 0,
        transition: 'transform 0.12s ease, box-shadow 0.12s ease',
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px' }}>
        <span style={{ fontSize: '12px', fontWeight: 600, color: COLORS.textSecondary, textTransform: 'uppercase', letterSpacing: '0.04em', minWidth: 0 }}>
          {title}
        </span>
        {icon && (
          <div
            style={{
              width: '32px',
              height: '32px',
              borderRadius: '8px',
              backgroundColor: palette.soft,
              color: palette.text,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            {icon}
          </div>
        )}
      </div>
      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '6px', flexWrap: 'wrap', minWidth: 0 }}>
        <span className="at-kpi-value" style={{ fontSize: '28px', fontWeight: 700, color: COLORS.textMain, lineHeight: 1.1 }}>{value}</span>
        {badgeText && (
          <span
            style={{
              fontSize: '11px',
              fontWeight: 600,
              padding: '3px 8px',
              borderRadius: '999px',
              backgroundColor: palette.soft,
              color: palette.text,
              maxWidth: '100%',
              whiteSpace: 'nowrap',
            }}
          >
            {badgeText}
          </span>
        )}
      </div>
      {subtitle && <span style={{ fontSize: '12px', color: COLORS.textSecondary }}>{subtitle}</span>}
    </div>
  );
};

export interface DataColumn<T> {
  key: string;
  header: string;
  width?: string;
  render: (row: T) => React.ReactNode;
}

export function DataTable<T>({
  columns,
  rows,
  keyExtractor,
  onRowClick,
  emptyTitle = 'No records found',
  emptyDescription = 'Try adjusting your filters or create a new record.',
}: {
  columns: DataColumn<T>[];
  rows: T[];
  keyExtractor: (row: T) => string;
  onRowClick?: (row: T) => void;
  emptyTitle?: string;
  emptyDescription?: string;
}) {
  if (rows.length === 0) {
    return <EmptyState title={emptyTitle} description={emptyDescription} />;
  }

  return (
    <>
      <div className="at-table-wrap at-table-desktop">
        <table className="at-table">
          <thead>
            <tr>
              {columns.map((col) => (
                <th key={col.key} style={col.width ? { width: col.width } : undefined}>
                  {col.header}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr
                key={keyExtractor(row)}
                onClick={() => onRowClick && onRowClick(row)}
                style={{ cursor: onRowClick ? 'pointer' : 'default' }}
              >
                {columns.map((col) => (
                  <td key={col.key}>{col.render(row)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="at-table-mobile-cards">
        {rows.map((row) => (
          <div
            key={keyExtractor(row)}
            onClick={() => onRowClick && onRowClick(row)}
            role={onRowClick ? 'button' : undefined}
            tabIndex={onRowClick ? 0 : undefined}
            onKeyDown={(e) => {
              if (onRowClick && (e.key === 'Enter' || e.key === ' ')) {
                e.preventDefault();
                onRowClick(row);
              }
            }}
            style={{
              backgroundColor: '#FFFFFF',
              border: `1px solid ${COLORS.border}`,
              borderRadius: '10px',
              padding: '12px 14px',
              display: 'flex',
              flexDirection: 'column',
              gap: '8px',
              cursor: onRowClick ? 'pointer' : 'default',
            }}
          >
            {columns.map((col) => (
              <div
                key={col.key}
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'flex-start',
                  gap: '12px',
                  fontSize: '12.5px',
                }}
              >
                <span
                  style={{
                    fontSize: '11px',
                    fontWeight: 700,
                    textTransform: 'uppercase',
                    color: COLORS.textSecondary,
                    flexShrink: 0,
                    paddingTop: '2px',
                  }}
                >
                  {col.header}
                </span>
                <div style={{ textAlign: 'right', minWidth: 0, wordBreak: 'break-word' }}>{col.render(row)}</div>
              </div>
            ))}
          </div>
        ))}
      </div>
    </>
  );
}

export const SearchFilter: React.FC<{
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  minWidth?: string;
}> = ({ value, onChange, placeholder = 'Search...', minWidth = '240px' }) => (
  <div style={{ position: 'relative', flex: '1 1 auto', minWidth: `min(100%, ${minWidth})` }}>
    <span
      style={{
        position: 'absolute',
        left: '11px',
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
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder}
      style={{ paddingLeft: '34px' }}
    />
  </div>
);

export const DateRangePicker: React.FC<{
  startDate: string;
  endDate: string;
  onStartChange: (value: string) => void;
  onEndChange: (value: string) => void;
}> = ({ startDate, endDate, onStartChange, onEndChange }) => (
  <div className="at-date-range">
    <input
      type="date"
      className="at-input at-date-input"
      aria-label="Start date"
      value={startDate}
      onChange={(e) => onStartChange(e.target.value)}
    />
    <span style={{ fontSize: '12px', color: COLORS.textSecondary }}>to</span>
    <input
      type="date"
      className="at-input at-date-input"
      aria-label="End date"
      value={endDate}
      onChange={(e) => onEndChange(e.target.value)}
    />
  </div>
);

export interface TimelineEntry {
  id: string;
  title: string;
  subtitle?: string;
  actor?: string;
  timestamp: string;
  badge?: string;
}

export const ActivityTimeline: React.FC<{ entries: TimelineEntry[]; emptyText?: string }> = ({
  entries,
  emptyText = 'No activity recorded yet.',
}) => {
  if (entries.length === 0) {
    return <div style={{ fontSize: '13px', color: COLORS.textSecondary, padding: '12px 0' }}>{emptyText}</div>;
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
      {entries.map((entry, idx) => (
        <div key={entry.id} style={{ display: 'flex', gap: '12px', position: 'relative' }}>
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
            <span
              style={{
                width: '10px',
                height: '10px',
                borderRadius: '50%',
                backgroundColor: COLORS.primary,
                marginTop: '5px',
                flexShrink: 0,
              }}
            />
            {idx < entries.length - 1 && (
              <span style={{ width: '2px', flex: 1, backgroundColor: COLORS.border, marginTop: '4px' }} />
            )}
          </div>
          <div style={{ flex: 1, paddingBottom: '6px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <span style={{ fontSize: '13px', fontWeight: 600, color: COLORS.textMain }}>{entry.title}</span>
              {entry.badge && <StatusBadge status={entry.badge} />}
            </div>
            {entry.subtitle && (
              <div style={{ fontSize: '12.5px', color: COLORS.textSecondary, marginTop: '2px' }}>{entry.subtitle}</div>
            )}
            <div style={{ fontSize: '11.5px', color: COLORS.textSecondary, marginTop: '4px' }}>
              {entry.actor ? `${entry.actor} • ` : ''}
              {new Date(entry.timestamp).toLocaleString()}
            </div>
          </div>
        </div>
      ))}
    </div>
  );
};

export const EmptyState: React.FC<{
  title: string;
  description?: string;
  action?: React.ReactNode;
}> = ({ title, description, action }) => (
  <div
    style={{
      padding: '36px 20px',
      textAlign: 'center',
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'center',
      gap: '8px',
      color: COLORS.textSecondary,
    }}
  >
    <div style={{ fontSize: '15px', fontWeight: 600, color: COLORS.textMain }}>{title}</div>
    {description && <div style={{ fontSize: '13px', maxWidth: '420px' }}>{description}</div>}
    {action && <div style={{ marginTop: '8px' }}>{action}</div>}
  </div>
);

export const LoadingState: React.FC<{ message?: string }> = ({ message = 'Loading authorized eQMS records...' }) => (
  <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
    <div className="at-card" style={{ padding: '14px 18px', display: 'flex', alignItems: 'center', gap: '10px', color: COLORS.textSecondary }}>
      <IconRefresh size={16} color={COLORS.primary} className="at-spin" />
      <span style={{ fontSize: '13px', fontWeight: 600 }}>{message}</span>
    </div>
    <div className="at-grid-kpi">
      {[0, 1, 2, 3].map((i) => (
        <div key={i} className="at-card" style={{ padding: '18px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
          <div className="at-skeleton" style={{ height: '12px', width: '55%' }} />
          <div className="at-skeleton" style={{ height: '26px', width: '40%' }} />
          <div className="at-skeleton" style={{ height: '11px', width: '75%' }} />
        </div>
      ))}
    </div>
    <div className="at-card" style={{ padding: '18px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
      {[0, 1, 2].map((r) => (
        <div key={r} style={{ display: 'flex', gap: '12px', alignItems: 'center' }}>
          <div className="at-skeleton" style={{ height: '14px', width: '18%' }} />
          <div className="at-skeleton" style={{ height: '14px', width: '52%' }} />
          <div className="at-skeleton" style={{ height: '14px', width: '24%' }} />
        </div>
      ))}
    </div>
  </div>
);

export const ErrorState: React.FC<{
  title?: string;
  message: string;
  onRetry?: () => void;
}> = ({ title = 'Unable to load records', message, onRetry }) => (
  <div
    className="at-card"
    style={{
      padding: '20px',
      borderColor: '#FECACA',
      backgroundColor: COLORS.criticalSoft,
      display: 'flex',
      justifyContent: 'space-between',
      alignItems: 'center',
      gap: '16px',
      flexWrap: 'wrap',
    }}
  >
    <div style={{ display: 'flex', alignItems: 'flex-start', gap: '10px' }}>
      <IconAlertTriangle size={18} color={COLORS.critical} />
      <div>
        <div style={{ fontSize: '14px', fontWeight: 600, color: COLORS.critical }}>{title}</div>
        <div style={{ fontSize: '13px', color: '#7F1D1D', marginTop: '2px' }}>{message}</div>
      </div>
    </div>
    {onRetry && (
      <button type="button" className="at-btn at-btn-secondary" onClick={onRetry}>
        Retry
      </button>
    )}
  </div>
);

export const Modal: React.FC<{
  isOpen: boolean;
  title: string;
  onClose: () => void;
  children: React.ReactNode;
  width?: string;
}> = ({ isOpen, title, onClose, children, width = '580px' }) => {
  if (!isOpen) return null;

  return (
    <div className="at-modal-backdrop" onClick={onClose} role="dialog" aria-modal="true" aria-label={title}>
      <div className="at-modal-card" onClick={(e) => e.stopPropagation()} style={{ width }}>
        <div className="at-modal-header">
          <h3 style={{ margin: 0, fontSize: '17px', fontWeight: 600, color: COLORS.textMain, minWidth: 0 }}>{title}</h3>
          <button
            type="button"
            className="at-btn at-btn-ghost"
            onClick={onClose}
            aria-label="Close modal"
            style={{ padding: '6px', minWidth: '40px', minHeight: '40px' }}
          >
            <IconX size={18} />
          </button>
        </div>
        <div className="at-modal-body">{children}</div>
      </div>
    </div>
  );
};

export const ConfirmationDialog: React.FC<{
  isOpen: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  variant?: 'primary' | 'danger';
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  children?: React.ReactNode;
}> = ({
  isOpen,
  title,
  message,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  variant = 'primary',
  busy = false,
  onConfirm,
  onCancel,
  children,
}) => (
  <Modal isOpen={isOpen} title={title} onClose={onCancel} width="480px">
    <p style={{ margin: '0 0 14px 0', fontSize: '13.5px', color: COLORS.textSecondary }}>{message}</p>
    {children}
    <div className="at-modal-actions">
      <button type="button" className="at-btn at-btn-secondary" onClick={onCancel} disabled={busy}>
        {cancelLabel}
      </button>
      <button
        type="button"
        className={`at-btn ${variant === 'danger' ? 'at-btn-danger' : 'at-btn-primary'}`}
        onClick={onConfirm}
        disabled={busy}
      >
        {busy ? 'Processing...' : confirmLabel}
      </button>
    </div>
  </Modal>
);

export const SlideOverDrawer: React.FC<{
  isOpen: boolean;
  title: string;
  subtitle?: string;
  onClose: () => void;
  width?: string;
  children: React.ReactNode;
}> = ({ isOpen, title, subtitle, onClose, width = '660px', children }) => {
  if (!isOpen) return null;

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        backgroundColor: 'rgba(15, 23, 42, 0.42)',
        display: 'flex',
        justifyContent: 'flex-end',
        zIndex: 950,
      }}
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      <aside
        onClick={(e) => e.stopPropagation()}
        style={{
          width,
          maxWidth: '100vw',
          height: '100dvh',
          backgroundColor: '#FFFFFF',
          boxShadow: SHADOWS.drawer,
          display: 'flex',
          flexDirection: 'column',
          borderLeft: `1px solid ${COLORS.border}`,
        }}
      >
        <div
          style={{
            padding: '16px 18px',
            borderBottom: `1px solid ${COLORS.border}`,
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'flex-start',
            gap: '12px',
          }}
        >
          <div style={{ minWidth: 0 }}>
            <h2 style={{ margin: 0, fontSize: '17px', fontWeight: 700, color: COLORS.textMain, wordBreak: 'break-word' }}>{title}</h2>
            {subtitle && (
              <div style={{ fontSize: '12.5px', color: COLORS.textSecondary, marginTop: '2px', wordBreak: 'break-word' }}>{subtitle}</div>
            )}
          </div>
          <button
            type="button"
            className="at-btn at-btn-ghost"
            onClick={onClose}
            aria-label="Close drawer"
            style={{ padding: '6px', minWidth: '40px', minHeight: '40px', flexShrink: 0 }}
          >
            <IconX size={18} />
          </button>
        </div>
        <div style={{ flex: 1, overflowY: 'auto', WebkitOverflowScrolling: 'touch', padding: '16px 18px' }}>{children}</div>
      </aside>
    </div>
  );
};

export const AuditEventDetails: React.FC<{
  event: AuditEvent | null;
  verificationStatus?: string;
}> = ({ event, verificationStatus }) => {
  if (!event) return null;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      <div
        className="at-grid-2"
        style={{
          backgroundColor: COLORS.surfaceMuted,
          padding: '14px',
          borderRadius: '8px',
          border: `1px solid ${COLORS.border}`,
        }}
      >
        <div>
          <div style={TYPOGRAPHY.metadata}>Sequence Number</div>
          <div className="at-mono" style={{ fontWeight: 700, marginTop: '2px' }}>#{event.sequence_number}</div>
        </div>
        <div>
          <div style={TYPOGRAPHY.metadata}>Verification Status</div>
          <div style={{ marginTop: '2px' }}>
            <StatusBadge status={verificationStatus || 'UNVERIFIED'} />
          </div>
        </div>
        <div>
          <div style={TYPOGRAPHY.metadata}>Event ID</div>
          <div className="at-mono" style={{ fontSize: '11.5px', wordBreak: 'break-all', marginTop: '2px' }}>{event.id}</div>
        </div>
        <div>
          <div style={TYPOGRAPHY.metadata}>Timestamp</div>
          <div style={{ fontSize: '12.5px', marginTop: '2px' }}>{new Date(event.created_at).toLocaleString()}</div>
        </div>
        <div>
          <div style={TYPOGRAPHY.metadata}>Actor</div>
          <div style={{ fontSize: '13px', fontWeight: 600, marginTop: '2px' }}>
            {event.actor_name || 'System'} {event.actor_id ? `(${event.actor_id.slice(0, 8)}...)` : ''}
          </div>
        </div>
        <div>
          <div style={TYPOGRAPHY.metadata}>Entity & Action</div>
          <div style={{ display: 'flex', gap: '6px', alignItems: 'center', marginTop: '2px', flexWrap: 'wrap' }}>
            <span className="at-mono" style={{ fontSize: '12px' }}>{event.entity_name}</span>
            <StatusBadge status={event.action} />
          </div>
        </div>
        <div style={{ gridColumn: '1 / -1' }}>
          <div style={TYPOGRAPHY.metadata}>Entity ID</div>
          <div className="at-mono" style={{ fontSize: '12px', wordBreak: 'break-all', marginTop: '2px' }}>{event.entity_id}</div>
        </div>
        <div style={{ gridColumn: '1 / -1' }}>
          <div style={TYPOGRAPHY.metadata}>Reason for Change</div>
          <div style={{ fontSize: '13px', marginTop: '2px' }}>{event.reason_for_change}</div>
        </div>
      </div>

      <div style={{ padding: '14px', borderRadius: '8px', border: `1px solid ${COLORS.border}`, backgroundColor: '#FFFFFF' }}>
        <div style={{ fontSize: '12px', fontWeight: 700, color: COLORS.textMain, marginBottom: '8px' }}>
          Cryptographic Chain Metadata (RFC 8785 JCS • SHA-256)
        </div>
        <div style={{ marginBottom: '8px' }}>
          <div style={TYPOGRAPHY.metadata}>Previous Event Hash</div>
          <div className="at-mono" style={{ fontSize: '11.5px', wordBreak: 'break-all', color: COLORS.textSecondary }}>
            {event.previous_event_hash || 'GENESIS'}
          </div>
        </div>
        <div>
          <div style={TYPOGRAPHY.metadata}>Current Event Hash</div>
          <div className="at-mono" style={{ fontSize: '11.5px', wordBreak: 'break-all', color: COLORS.success }}>
            {event.event_hash}
          </div>
        </div>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '12px' }}>
        <div>
          <div style={{ fontSize: '12px', fontWeight: 700, marginBottom: '6px', color: COLORS.textSecondary }}>Before State</div>
          <pre
            className="at-mono"
            style={{
              margin: 0,
              padding: '10px',
              backgroundColor: COLORS.surfaceMuted,
              border: `1px solid ${COLORS.border}`,
              borderRadius: '6px',
              fontSize: '11px',
              overflow: 'auto',
              maxHeight: '200px',
            }}
          >
            {event.before_state ? JSON.stringify(event.before_state, null, 2) : 'null'}
          </pre>
        </div>
        <div>
          <div style={{ fontSize: '12px', fontWeight: 700, marginBottom: '6px', color: COLORS.textSecondary }}>After State</div>
          <pre
            className="at-mono"
            style={{
              margin: 0,
              padding: '10px',
              backgroundColor: COLORS.surfaceMuted,
              border: `1px solid ${COLORS.border}`,
              borderRadius: '6px',
              fontSize: '11px',
              overflow: 'auto',
              maxHeight: '200px',
            }}
          >
            {event.after_state ? JSON.stringify(event.after_state, null, 2) : 'null'}
          </pre>
        </div>
      </div>
    </div>
  );
};

export const PermissionGuard: React.FC<{
  permission?: string;
  fallback?: React.ReactNode;
  children: React.ReactNode;
}> = ({ permission, fallback, children }) => {
  const { hasPermission } = useAppContext();
  if (!hasPermission(permission)) {
    return fallback ? (
      <>{fallback}</>
    ) : (
      <div
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: '6px',
          padding: '6px 10px',
          borderRadius: '6px',
          backgroundColor: COLORS.surfaceMuted,
          border: `1px solid ${COLORS.border}`,
          fontSize: '12px',
          color: COLORS.textSecondary,
        }}
      >
        <IconLock size={13} />
        <span>Restricted by Role Policy</span>
      </div>
    );
  }
  return <>{children}</>;
};

export const ToastContainer: React.FC = () => {
  const { toasts, dismissToast } = useAppContext();
  if (toasts.length === 0) return null;

  return (
    <div
      style={{
        position: 'fixed',
        bottom: '76px',
        right: '14px',
        left: '14px',
        marginLeft: 'auto',
        zIndex: 1200,
        display: 'flex',
        flexDirection: 'column',
        gap: '10px',
        maxWidth: '380px',
      }}
    >
      {toasts.map((toast) => {
        const isErr = toast.type === 'error';
        const isWarn = toast.type === 'warning';
        const isOk = toast.type === 'success';
        const border = isErr ? '#FECACA' : isWarn ? '#FDE68A' : isOk ? '#BBF7D0' : '#BFDBFE';
        const bg = isErr ? COLORS.criticalSoft : isWarn ? COLORS.warningSoft : isOk ? COLORS.successSoft : COLORS.primarySoft;
        const iconColor = isErr ? COLORS.critical : isWarn ? COLORS.warning : isOk ? COLORS.success : COLORS.primary;

        return (
          <div
            key={toast.id}
            style={{
              backgroundColor: bg,
              border: `1px solid ${border}`,
              borderRadius: '8px',
              padding: '12px 14px',
              boxShadow: SHADOWS.elevated,
              display: 'flex',
              alignItems: 'flex-start',
              gap: '10px',
            }}
          >
            {isErr ? (
              <IconXCircle size={17} color={iconColor} />
            ) : isWarn ? (
              <IconAlertTriangle size={17} color={iconColor} />
            ) : (
              <IconCheckCircle size={17} color={iconColor} />
            )}
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: '13px', fontWeight: 600, color: COLORS.textMain }}>{toast.title}</div>
              {toast.message && (
                <div style={{ fontSize: '12px', color: COLORS.textSecondary, marginTop: '2px' }}>{toast.message}</div>
              )}
            </div>
            <button
              type="button"
              onClick={() => dismissToast(toast.id)}
              style={{ border: 'none', background: 'none', cursor: 'pointer', color: COLORS.textSecondary, padding: 0 }}
            >
              <IconX size={14} />
            </button>
          </div>
        );
      })}
    </div>
  );
};
