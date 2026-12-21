import React from 'react';

interface IconProps {
  size?: number;
  color?: string;
  className?: string;
}

const baseProps = (size: number, color: string, className?: string) => ({
  width: size,
  height: size,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: color,
  strokeWidth: 2,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  className,
  style: { flexShrink: 0, display: 'inline-block' } as React.CSSProperties,
});

export const IconDashboard: React.FC<IconProps> = ({ size = 16, color = 'currentColor', className }) => (
  <svg {...baseProps(size, color, className)}>
    <rect x="3" y="3" width="7" height="9" rx="1" />
    <rect x="14" y="3" width="7" height="5" rx="1" />
    <rect x="14" y="12" width="7" height="9" rx="1" />
    <rect x="3" y="16" width="7" height="5" rx="1" />
  </svg>
);

export const IconAlertTriangle: React.FC<IconProps> = ({ size = 16, color = 'currentColor', className }) => (
  <svg {...baseProps(size, color, className)}>
    <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
    <line x1="12" y1="9" x2="12" y2="13" />
    <line x1="12" y1="17" x2="12.01" y2="17" />
  </svg>
);

export const IconClipboardCheck: React.FC<IconProps> = ({ size = 16, color = 'currentColor', className }) => (
  <svg {...baseProps(size, color, className)}>
    <rect x="8" y="2" width="8" height="4" rx="1" />
    <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" />
    <path d="m9 14 2 2 4-4" />
  </svg>
);

export const IconFileSignature: React.FC<IconProps> = ({ size = 16, color = 'currentColor', className }) => (
  <svg {...baseProps(size, color, className)}>
    <path d="M20 19.5v.5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8.5L20 7.5V10" />
    <path d="M14 2v6h6" />
    <path d="M18.4 13.6a1.6 1.6 0 0 1 2.2 2.2L15 21.4l-3 .6.6-3 5.8-5.4z" />
  </svg>
);

export const IconShieldCheck: React.FC<IconProps> = ({ size = 16, color = 'currentColor', className }) => (
  <svg {...baseProps(size, color, className)}>
    <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
    <path d="m9 12 2 2 4-4" />
  </svg>
);

export const IconGitBranch: React.FC<IconProps> = ({ size = 16, color = 'currentColor', className }) => (
  <svg {...baseProps(size, color, className)}>
    <line x1="6" y1="3" x2="6" y2="15" />
    <circle cx="18" cy="6" r="3" />
    <circle cx="6" cy="18" r="3" />
    <path d="M18 9a9 9 0 0 1-9 9" />
  </svg>
);

export const IconFolderLock: React.FC<IconProps> = ({ size = 16, color = 'currentColor', className }) => (
  <svg {...baseProps(size, color, className)}>
    <path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z" />
    <rect x="9" y="11" width="6" height="5" rx="1" />
    <path d="M10.5 11V9.5a1.5 1.5 0 0 1 3 0V11" />
  </svg>
);

export const IconLinkChain: React.FC<IconProps> = ({ size = 16, color = 'currentColor', className }) => (
  <svg {...baseProps(size, color, className)}>
    <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
    <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
  </svg>
);

export const IconBarChart: React.FC<IconProps> = ({ size = 16, color = 'currentColor', className }) => (
  <svg {...baseProps(size, color, className)}>
    <line x1="12" y1="20" x2="12" y2="10" />
    <line x1="18" y1="20" x2="18" y2="4" />
    <line x1="6" y1="20" x2="6" y2="16" />
  </svg>
);

export const IconSettings: React.FC<IconProps> = ({ size = 16, color = 'currentColor', className }) => (
  <svg {...baseProps(size, color, className)}>
    <circle cx="12" cy="12" r="3" />
    <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
  </svg>
);

export const IconUsers: React.FC<IconProps> = ({ size = 16, color = 'currentColor', className }) => (
  <svg {...baseProps(size, color, className)}>
    <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
    <circle cx="9" cy="7" r="4" />
    <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
    <path d="M16 3.13a4 4 0 0 1 0 7.75" />
  </svg>
);

export const IconSearch: React.FC<IconProps> = ({ size = 16, color = 'currentColor', className }) => (
  <svg {...baseProps(size, color, className)}>
    <circle cx="11" cy="11" r="8" />
    <line x1="21" y1="21" x2="16.65" y2="16.65" />
  </svg>
);

export const IconBell: React.FC<IconProps> = ({ size = 16, color = 'currentColor', className }) => (
  <svg {...baseProps(size, color, className)}>
    <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
    <path d="M13.73 21a2 2 0 0 1-3.46 0" />
  </svg>
);

export const IconLock: React.FC<IconProps> = ({ size = 16, color = 'currentColor', className }) => (
  <svg {...baseProps(size, color, className)}>
    <rect x="3" y="11" width="18" height="11" rx="2" />
    <path d="M7 11V7a5 5 0 0 1 10 0v4" />
  </svg>
);

export const IconCheckCircle: React.FC<IconProps> = ({ size = 16, color = 'currentColor', className }) => (
  <svg {...baseProps(size, color, className)}>
    <circle cx="12" cy="12" r="10" />
    <path d="m9 12 2 2 4-4" />
  </svg>
);

export const IconXCircle: React.FC<IconProps> = ({ size = 16, color = 'currentColor', className }) => (
  <svg {...baseProps(size, color, className)}>
    <circle cx="12" cy="12" r="10" />
    <line x1="15" y1="9" x2="9" y2="15" />
    <line x1="9" y1="9" x2="15" y2="15" />
  </svg>
);

export const IconSparkles: React.FC<IconProps> = ({ size = 16, color = 'currentColor', className }) => (
  <svg {...baseProps(size, color, className)}>
    <path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z" />
  </svg>
);

export const IconArrowRight: React.FC<IconProps> = ({ size = 16, color = 'currentColor', className }) => (
  <svg {...baseProps(size, color, className)}>
    <line x1="5" y1="12" x2="19" y2="12" />
    <polyline points="12 5 19 12 12 19" />
  </svg>
);

export const IconChevronRight: React.FC<IconProps> = ({ size = 16, color = 'currentColor', className }) => (
  <svg {...baseProps(size, color, className)}>
    <polyline points="9 18 15 12 9 6" />
  </svg>
);

export const IconUpload: React.FC<IconProps> = ({ size = 16, color = 'currentColor', className }) => (
  <svg {...baseProps(size, color, className)}>
    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
    <polyline points="17 8 12 3 7 8" />
    <line x1="12" y1="3" x2="12" y2="15" />
  </svg>
);

export const IconDownload: React.FC<IconProps> = ({ size = 16, color = 'currentColor', className }) => (
  <svg {...baseProps(size, color, className)}>
    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
    <polyline points="7 10 12 15 17 10" />
    <line x1="12" y1="15" x2="12" y2="3" />
  </svg>
);

export const IconRefresh: React.FC<IconProps> = ({ size = 16, color = 'currentColor', className }) => (
  <svg {...baseProps(size, color, className)}>
    <polyline points="23 4 23 10 17 10" />
    <polyline points="1 20 1 14 7 14" />
    <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
  </svg>
);

export const IconX: React.FC<IconProps> = ({ size = 16, color = 'currentColor', className }) => (
  <svg {...baseProps(size, color, className)}>
    <line x1="18" y1="6" x2="6" y2="18" />
    <line x1="6" y1="6" x2="18" y2="18" />
  </svg>
);

export const IconMenu: React.FC<IconProps> = ({ size = 16, color = 'currentColor', className }) => (
  <svg {...baseProps(size, color, className)}>
    <line x1="3" y1="12" x2="21" y2="12" />
    <line x1="3" y1="6" x2="21" y2="6" />
    <line x1="3" y1="18" x2="21" y2="18" />
  </svg>
);

export const IconBuilding: React.FC<IconProps> = ({ size = 16, color = 'currentColor', className }) => (
  <svg {...baseProps(size, color, className)}>
    <rect x="4" y="2" width="16" height="20" rx="2" />
    <path d="M9 22v-4h6v4" />
    <path d="M8 6h.01M16 6h.01M12 6h.01M12 10h.01M12 14h.01M16 10h.01M16 14h.01M8 10h.01M8 14h.01" />
  </svg>
);

export const IconExternalLink: React.FC<IconProps> = ({ size = 16, color = 'currentColor', className }) => (
  <svg {...baseProps(size, color, className)}>
    <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
    <polyline points="15 3 21 3 21 9" />
    <line x1="10" y1="14" x2="21" y2="3" />
  </svg>
);

export const IconBrandLogo: React.FC<{ size?: number }> = ({ size = 32 }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 64 64"
    fill="none"
    style={{ flexShrink: 0, display: 'inline-block' }}
    aria-hidden="true"
  >
    <defs>
      <linearGradient id="atSidebarGrad" x1="6" y1="6" x2="58" y2="58" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stopColor="#2563EB" />
        <stop offset="100%" stopColor="#635BDB" />
      </linearGradient>
    </defs>
    <rect x="4" y="4" width="56" height="56" rx="14" fill="url(#atSidebarGrad)" />
    <path
      d="M32 13L47 19.2V31.5C47 41.2 40.6 48.9 32 52C23.4 48.9 17 41.2 17 31.5V19.2L32 13Z"
      fill="rgba(15, 23, 42, 0.18)"
      stroke="#FFFFFF"
      strokeWidth="2.8"
      strokeLinejoin="round"
    />
    <path
      d="M21.5 32.5H26L29 26.5L32.8 37.5L36.2 30.5L38.8 33.5L43 27.5"
      stroke="#FFFFFF"
      strokeWidth="2.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M49 11L50.3 14.2L53.5 15.5L50.3 16.8L49 20L47.7 16.8L44.5 15.5L47.7 14.2L49 11Z"
      fill="#FDE68A"
    />
  </svg>
);
