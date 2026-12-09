import React from 'react';

export const COLORS = {
  sidebar: '#14243A',
  sidebarHover: '#1E3350',
  sidebarActive: '#2563EB',
  sidebarText: '#CBD5E1',
  sidebarMuted: '#94A3B8',
  primary: '#2563EB',
  primaryHover: '#1D4ED8',
  primarySoft: '#EFF6FF',
  success: '#16834A',
  successSoft: '#ECFDF5',
  ai: '#635BDB',
  aiSoft: '#EEF2FF',
  background: '#F5F7FA',
  card: '#FFFFFF',
  textMain: '#172033',
  textSecondary: '#64748B',
  critical: '#DC2626',
  criticalSoft: '#FEF2F2',
  warning: '#D97706',
  warningSoft: '#FFFBEB',
  border: '#E2E8F0',
  borderStrong: '#CBD5E1',
  surfaceMuted: '#F8FAFC',
} as const;

export const TYPOGRAPHY = {
  fontSans: "'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif",
  fontMono: "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
  pageTitle: { fontSize: '24px', fontWeight: 700, lineHeight: 1.25, letterSpacing: '-0.02em', color: COLORS.textMain },
  sectionTitle: { fontSize: '18px', fontWeight: 600, lineHeight: 1.3, letterSpacing: '-0.01em', color: COLORS.textMain },
  cardTitle: { fontSize: '15px', fontWeight: 600, lineHeight: 1.4, color: COLORS.textMain },
  body: { fontSize: '13.5px', fontWeight: 400, lineHeight: 1.5, color: COLORS.textMain },
  metadata: { fontSize: '11.5px', fontWeight: 500, lineHeight: 1.4, color: COLORS.textSecondary },
} as const;

export const SHADOWS = {
  card: '0 1px 2px rgba(15, 23, 42, 0.05), 0 1px 3px rgba(15, 23, 42, 0.04)',
  elevated: '0 10px 25px -5px rgba(15, 23, 42, 0.12), 0 8px 10px -6px rgba(15, 23, 42, 0.08)',
  drawer: '-8px 0 30px rgba(15, 23, 42, 0.14)',
} as const;

const GLOBAL_CSS = `
  .at-card {
    background: ${COLORS.card};
    border: 1px solid ${COLORS.border};
    border-radius: 10px;
    box-shadow: ${SHADOWS.card};
  }
  .at-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    border-radius: 7px;
    font-family: ${TYPOGRAPHY.fontSans};
    font-size: 13px;
    font-weight: 600;
    padding: 8px 14px;
    cursor: pointer;
    transition: background-color 0.15s ease, border-color 0.15s ease, color 0.15s ease, box-shadow 0.15s ease;
    border: 1px solid transparent;
    white-space: nowrap;
  }
  .at-btn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
  .at-btn-primary {
    background: ${COLORS.primary};
    color: #FFFFFF;
  }
  .at-btn-primary:hover:not(:disabled) {
    background: ${COLORS.primaryHover};
  }
  .at-btn-secondary {
    background: #FFFFFF;
    color: ${COLORS.textMain};
    border-color: ${COLORS.borderStrong};
  }
  .at-btn-secondary:hover:not(:disabled) {
    background: ${COLORS.surfaceMuted};
  }
  .at-btn-success {
    background: ${COLORS.success};
    color: #FFFFFF;
  }
  .at-btn-danger {
    background: ${COLORS.critical};
    color: #FFFFFF;
  }
  .at-btn-ai {
    background: ${COLORS.ai};
    color: #FFFFFF;
  }
  .at-btn-ghost {
    background: transparent;
    color: ${COLORS.textSecondary};
  }
  .at-btn-ghost:hover:not(:disabled) {
    background: ${COLORS.surfaceMuted};
    color: ${COLORS.textMain};
  }
  .at-input, .at-select, .at-textarea {
    width: 100%;
    border: 1px solid ${COLORS.borderStrong};
    border-radius: 7px;
    padding: 8px 11px;
    font-family: ${TYPOGRAPHY.fontSans};
    font-size: 13px;
    color: ${COLORS.textMain};
    background: #FFFFFF;
    outline: none;
    transition: border-color 0.15s ease, box-shadow 0.15s ease;
  }
  .at-input:focus, .at-select:focus, .at-textarea:focus {
    border-color: ${COLORS.primary};
    box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.14);
  }
  .at-table-wrap {
    width: 100%;
    overflow-x: auto;
  }
  .at-table {
    width: 100%;
    border-collapse: collapse;
    text-align: left;
  }
  .at-table th {
    padding: 11px 14px;
    font-size: 11px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: ${COLORS.textSecondary};
    background: ${COLORS.surfaceMuted};
    border-bottom: 1px solid ${COLORS.border};
    white-space: nowrap;
  }
  .at-table td {
    padding: 12px 14px;
    font-size: 13px;
    color: ${COLORS.textMain};
    border-bottom: 1px solid ${COLORS.border};
    vertical-align: middle;
  }
  .at-table tbody tr:hover {
    background: #F8FAFC;
  }
  .at-mono {
    font-family: ${TYPOGRAPHY.fontMono};
  }
  .at-tab-btn {
    padding: 10px 14px;
    border: none;
    background: transparent;
    font-family: ${TYPOGRAPHY.fontSans};
    font-size: 13px;
    font-weight: 600;
    color: ${COLORS.textSecondary};
    cursor: pointer;
    border-bottom: 2px solid transparent;
    white-space: nowrap;
  }
  .at-tab-btn.active {
    color: ${COLORS.primary};
    border-bottom-color: ${COLORS.primary};
  }
`;

export const GlobalDesignStyles: React.FC = () =>
  React.createElement('style', { dangerouslySetInnerHTML: { __html: GLOBAL_CSS } });
