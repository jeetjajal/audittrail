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

  /* Responsive App & Web Layout Utilities */
  .at-main-scroll {
    flex: 1;
    overflow-y: auto;
    -webkit-overflow-scrolling: touch;
    padding: 24px 28px;
    min-width: 0;
  }
  .at-topnav {
    height: 60px;
    background-color: #FFFFFF;
    border-bottom: 1px solid ${COLORS.border};
    padding: 0 24px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 14px;
    flex-shrink: 0;
    position: relative;
    z-index: 40;
  }
  .at-grid-2-1 {
    display: grid;
    grid-template-columns: minmax(0, 2fr) minmax(320px, 1fr);
    gap: 20px;
    align-items: start;
  }
  .at-grid-auto {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 340px), 1fr));
    gap: 20px;
  }
  .at-grid-kpi {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 16px;
  }
  .at-grid-2 {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 12px;
  }
  .at-grid-3 {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 10px;
  }
  .at-grid-label-input {
    display: grid;
    grid-template-columns: 110px minmax(0, 1fr);
    gap: 10px;
  }
  .at-chart-scroll {
    width: 100%;
    overflow-x: auto;
    -webkit-overflow-scrolling: touch;
  }
  .at-date-range {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    max-width: 100%;
  }
  .at-date-input {
    flex: 1 1 130px;
    min-width: 120px;
    width: auto !important;
  }
  .at-page-title {
    margin: 0;
    font-size: 24px;
    font-weight: 700;
    line-height: 1.25;
    letter-spacing: -0.02em;
    color: ${COLORS.textMain};
  }
  .at-notif-popover {
    position: absolute;
    top: 112%;
    right: 0;
    width: min(320px, calc(100vw - 24px));
    background-color: #FFFFFF;
    border: 1px solid ${COLORS.border};
    border-radius: 10px;
    box-shadow: ${SHADOWS.elevated};
    padding: 12px;
    z-index: 100;
  }
  .at-modal-backdrop {
    position: fixed;
    inset: 0;
    background-color: rgba(15, 23, 42, 0.56);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 1000;
    padding: 16px;
  }
  .at-modal-card {
    background-color: #FFFFFF;
    border-radius: 12px;
    max-width: 94vw;
    max-height: 90dvh;
    display: flex;
    flex-direction: column;
    box-shadow: ${SHADOWS.elevated};
    overflow: hidden;
  }
  .at-modal-header {
    padding: 16px 22px;
    border-bottom: 1px solid ${COLORS.border};
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 10px;
  }
  .at-modal-body {
    padding: 20px 22px;
    overflow-y: auto;
    -webkit-overflow-scrolling: touch;
  }
  .at-modal-actions {
    display: flex;
    justify-content: flex-end;
    gap: 10px;
    margin-top: 18px;
    flex-wrap: wrap;
  }
  .at-table-mobile-cards {
    display: none;
  }
  .at-mobile-only {
    display: none !important;
  }
  .at-mobile-bottom-nav {
    display: none;
  }

  @media (max-width: 1200px) {
    .at-grid-kpi {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
  }

  @media (max-width: 1024px) {
    .at-grid-2-1 {
      grid-template-columns: minmax(0, 1fr);
    }
    .at-main-scroll {
      padding: 20px 20px;
    }
  }

  @media (max-width: 768px) {
    .at-desktop-only {
      display: none !important;
    }
    .at-mobile-only {
      display: inline-flex !important;
    }
    .at-sidebar-desktop {
      display: none !important;
    }
    .at-topnav {
      padding: 0 12px;
      height: 56px;
      gap: 8px;
    }
    .at-main-scroll {
      padding: 14px 14px calc(80px + env(safe-area-inset-bottom, 0px)) 14px;
    }
    .at-btn {
      min-height: 44px;
      padding: 8px 12px;
    }
    .at-input, .at-select, .at-textarea {
      font-size: 16px;
      min-height: 44px;
    }
    .at-date-range {
      flex-wrap: nowrap;
      gap: 6px;
      width: 100%;
    }
    .at-input.at-date-input {
      flex: 1 1 0;
      min-width: 0;
      font-size: 13px;
      min-height: 36px;
      height: 36px;
      padding: 5px 8px;
    }
    .at-tab-btn {
      min-height: 44px;
      padding: 10px 12px;
    }
    .at-table-desktop {
      display: none;
    }
    .at-table-mobile-cards {
      display: flex;
      flex-direction: column;
      gap: 10px;
      padding: 12px;
    }
    .at-mobile-bottom-nav {
      display: flex;
      position: fixed;
      left: 0;
      right: 0;
      bottom: 0;
      z-index: 60;
      background: #FFFFFF;
      border-top: 1px solid ${COLORS.border};
      padding: 4px 6px calc(6px + env(safe-area-inset-bottom, 0px)) 6px;
      justify-content: space-around;
      align-items: center;
      box-shadow: 0 -4px 16px rgba(15, 23, 42, 0.08);
    }
  }

  @media (max-width: 640px) {
    .at-filter-select {
      width: 100% !important;
      flex: 1 1 100% !important;
    }
  }

  @media (max-width: 480px) {
    .at-grid-2,
    .at-grid-3,
    .at-grid-label-input {
      grid-template-columns: minmax(0, 1fr);
    }
    .at-grid-kpi {
      gap: 10px;
    }
    .at-kpi-card {
      padding: 14px 12px !important;
    }
    .at-kpi-value {
      font-size: 22px !important;
    }
    .at-page-title {
      font-size: 20px;
    }
    .at-notif-popover {
      position: fixed;
      top: 60px;
      left: 12px;
      right: 12px;
      width: auto;
    }
    .at-modal-backdrop {
      padding: 10px;
    }
    .at-modal-card {
      max-width: 100%;
      max-height: 92dvh;
    }
    .at-modal-header {
      padding: 14px 16px;
    }
    .at-modal-body {
      padding: 14px 16px;
    }
    .at-modal-actions > button {
      flex: 1 1 120px;
    }
  }

  @media (max-width: 420px) {
    .at-topnav {
      padding: 0 8px;
      gap: 4px;
    }
    .at-topnav-actions {
      gap: 4px !important;
    }
    .at-topnav-icon-btn {
      padding: 6px !important;
      min-width: 36px !important;
    }
    .at-topnav-org-name {
      max-width: 108px !important;
    }
  }

  @media (max-width: 359px) {
    .at-grid-kpi {
      grid-template-columns: minmax(0, 1fr);
    }
  }

  @keyframes at-shimmer {
    0% { background-position: 200% 0; }
    100% { background-position: -200% 0; }
  }
  .at-skeleton {
    background: linear-gradient(90deg, #F1F5F9 25%, #E2E8F0 50%, #F1F5F9 75%);
    background-size: 200% 100%;
    animation: at-shimmer 1.4s ease-in-out infinite;
    border-radius: 6px;
  }

  @media print {
    .at-sidebar-desktop,
    .at-topnav,
    .at-mobile-bottom-nav,
    .at-no-print,
    .at-btn {
      display: none !important;
    }
    .at-main-scroll {
      overflow: visible !important;
      padding: 0 !important;
      height: auto !important;
    }
    .at-card {
      box-shadow: none !important;
      break-inside: avoid;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    *, *::before, *::after {
      transition-duration: 0.01ms !important;
      animation-duration: 0.01ms !important;
      scroll-behavior: auto !important;
    }
  }
`;

export const GlobalDesignStyles: React.FC = () =>
  React.createElement('style', { dangerouslySetInnerHTML: { __html: GLOBAL_CSS } });
