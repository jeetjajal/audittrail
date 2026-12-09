# AuditTrail AI — UI Implementation Pre-Audit Report

**Date:** 2026-12-09  
**Repository:** `f:\codegeist` (`main` branch, HEAD `a473824`)  
**Scope:** Phase 0 Safety Audit & Baseline Assessment prior to Enterprise UI Redesign (Phases 1–8)

---

## 1. Git Baseline & Protected Security Work

Before any UI changes, the repository working tree was audited:
- **Active Branch:** `main` (synchronized with `origin/main` at `a473824`).
- **Preserved Uncommitted Work (Phase B2 / B2.1 / B2.4-1 / B2.4-2):**
  - `src/middleware/fit-verifier.ts` (JWKS dependency injection + explicit `RS256` algorithm enforcement)
  - `src/server.ts` (`BuildServerOptions`, CORS allowlist, cookie registration, `/api/v1/auth` mounting)
  - `src/auth/*`, `src/routes/auth.ts`, `sql/011_transactional_email_outbox*.sql`
  - `scripts/run-db-tests.ts`, `tests/helpers/*`, `tests/fit-auth.test.ts`, `tests/health-routes.test.ts`, `tests/outbox-db-isolation.test.ts`, `tests/test-db-guard.test.ts`, `tests/auth-b2-routes.test.ts`, `tests/auth-outbox.test.ts`, `tests/audit-verification.test.ts`
  - Documentation reports (`PHASE_B2_3_SECURITY_REMEDIATION_PLAN.md`, `PHASE_B2_4_1_TEST_INFRASTRUCTURE_REPORT.md`, `AUDIT_TRAIL_FINAL_REVIEW.md`, `AUDIT_TRAIL_FINAL_VERIFICATION_REPORT.md`, `CLOUDFLARE_R2_STORAGE_CAPACITY_REPORT.md`)
- **Isolation Commitment:** None of the above files will be modified, reverted, or staged in the UI commit. Production database schemas (`sql/`) and records remain untouched.

---

## 2. Existing Frontend Architecture

- **Stack:** React `^18.2.0` + ReactDOM `^18.2.0` + TypeScript `^5.4.3`, bundled via `esbuild` (`^0.28.2`) into `static/frontend/build/bundle.js` and served locally from `src/server.ts` (`GET /`, `GET /bundle.js`, `GET /bundle.js.map`).
- **Entry Point:** `static/frontend/public/index.html` mounts `<div id="root"></div>` via `static/frontend/src/index.tsx` -> `static/frontend/src/App.tsx`.
- **Styling Approach:** Currently 100% inline `React.CSSProperties` objects with no CSS design tokens, no shared stylesheet (`Inter` font not loaded/configured), and no shared component primitives beyond `Common.tsx`.
- **State & Routing:** State-only switching (`useState<ScreenId>('dashboard')`) in `App.tsx`; browser URL paths (`/dashboard`, `/incidents`, `/incidents/:incidentId/rca`, `/capa`, `/evidence`, `/audit-ledger`) are not synced with `window.location` or `history.pushState`.

---

## 3. Existing Routes & Navigation

`static/frontend/src/components/Layout.tsx` defines 14 `ScreenId` targets across 4 groups:
1. **Quality Operations:** `dashboard`, `incidents`, `incident-details` (disabled if no `selectedIncidentId`), `investigation`, `root-cause`, `ai-assistant`
2. **Corrective Actions & Evidence:** `capas`, `capa-actions` (disabled if no `selectedCapaId`), `evidence`, `approvals`
3. **Compliance & Audit:** `audit-ledger`, `reports`
4. **Administration:** `settings`, `users`

**Known Navigation Defect:**
- `App.tsx`'s `handleNavigate(screen, entityId)` updates `selectedIncidentId` only for `incident-details`, `investigation`, and `ai-assistant`, ignoring `'root-cause'`. `RootCauseAnalysis` receives `selectedIncidentId` instead of an `investigationId`.

---

## 4. Existing Components Inventory

| File | Exported Symbols | Role / Gaps |
|---|---|---|
| `static/frontend/src/components/Layout.tsx` | `Layout`, `ScreenId` | Hardcodes tenant name (`Apex Cardiac Technologies`) and user (`Dr. Eleanor Mitchell`); fixed 260px sidebar with no collapse/responsive drawer; no global search, notifications, or tenant/role switcher. |
| `static/frontend/src/components/Common.tsx` | `StatusBadge`, `MetricCard`, `Modal` | Minimal primitives; missing `AppSidebar`, `TopNavbar`, `PageHeader`, `Breadcrumbs`, `KPIStatCard`, `DataTable`, `SeverityBadge`, `SearchFilter`, `DateRangePicker`, `ActivityTimeline`, `EmptyState`, `LoadingState`, `ErrorState`, `ConfirmationDialog`, `AuditEventDetails`, `PermissionGuard`, `Part11SignatureModal`. |
| `static/frontend/src/services/api.ts` | `ApiClient` | Covers most backend endpoints, but omits `PATCH /capas/actions/:actionId`, `POST /capas/:id/effectiveness-review`, `GET /documents/:id/verify`, `POST /ai/root-cause-suggestions`, `POST /ai/capa-recommendations`, `POST /ai/investigation-summary`, `GET /users/permissions`, and `entityName` filter on `GET /audit/events`. `approveStep` hardcodes `reauthProofToken: 'mfa-verified-token'`. |
| `static/frontend/src/types/index.ts` | Domain interfaces | Missing typed interfaces for analytics overview, organization profile, user/role/permission payloads, and AI recommendations/feedback. |

---

## 5. API Integration & Hardcoded Data Audit (All 14 Screens)

| Screen | Wired APIs | Critical Gaps / Hardcoded Mock Fallbacks |
|---|---|---|
| `ExecutiveDashboard.tsx` | `getIncidents`, `getCapas`, `getPendingApprovals`, `verifyAuditLedger` | Uses `\|\| 1` / `\|\| 3` fallbacks hiding real counts; hardcodes pending approval cards (`CAPA-2026-0012`, `INC-2026-0042`); ignores `getAnalyticsOverview()` and `getAuditEvents()`; no trend chart, date filter, or loading UI. |
| `IncidentManagement.tsx` | `getIncidents`, `createIncident` | Status filter missing 7 of 12 `IncidentStatus` values; modal omits `occurrenceDate`, `mdrRationale`, `patientImpactLevel`, `rpnScore`, and device/lot inputs; no right-side detail drawer or product class / UDI / lot / date range / investigator filters. |
| `IncidentDetails.tsx` | `getIncident`, `transitionIncident` | Quarantine Hold & Traceability Triad panels contain hardcoded fallbacks (`CardioPulse 9000`, `QHOLD-2026-0042`) instead of reading `quarantineRecords`/`devices`; no assignment (`assignIncident`) or attached evidence (`getIncidentEvidence`) UI. |
| `InvestigationWorkspace.tsx` | `getIncident`, `getInvestigation`, `startInvestigation` | Progress cards hardcoded; controlled inputs force non-empty hardcoded defaults; Save always POSTs even if investigation exists. |
| `RootCauseAnalysis.tsx` | `addFiveWhys`, `addFishbone`, `addRootCause` | **Never fetches data** (`no useEffect` / `getInvestigation`); initial state is 100% hardcoded; receives `incidentId` instead of `investigationId`; lacks tabs for Fishbone, Data & Evidence, History, Conclusion. |
| `AiInvestigationAssistant.tsx` | `analyzeIncident`, `submitAiFeedback` | Initial state completely hardcoded; `handleRunAnalysis` discards most of API response; `handleDisposition` hardcodes `'sug-1'` and `usefulnessScore: 5`; no confirmation dialog or human-reviewed RCA creation on Accept. |
| `CapaManagement.tsx` | `getCapas`, `createCapa` | Missing `VERIFICATION_PENDING` and `CANCELLED` status filters, risk filter, and `incidentId` linking in creation form. |
| `CapaActionDetails.tsx` | `getCapa`, `addCapaAction`, `closeCapa` | Effectiveness Review card is completely hardcoded (`isEffectivenessModalOpen` unused); DAG prerequisites hardcoded instead of reading `capa.dependencies`; no action status update (`PATCH /capas/actions/:actionId`) or visual DAG arrows. |
| `EvidenceCenter.tsx` | `presignEvidenceUpload`, `createDocument`, `getEvidenceDownloadUrl` | Initial documents hardcoded (`doc-1`, `doc-2`), no backend document discovery on mount; silently falls back to fake S3 URLs on error; integrity renders hardcoded `'CLEAN'`; no Detail Drawer or `GET /documents/:id/verify`. |
| `ApprovalCenter.tsx` | `getPendingApprovals`, `approveStep`, `rejectStep`, `getApprovalWorkflow` | Captures password input but never passes real reauth proof; `onNavigate` unused; uses `window.alert()`. |
| `AuditLedger.tsx` | `getAuditEvents`, `verifyAuditLedger` | Initial `verificationResult` hardcoded `isValid: true` before verification runs; no filters (`entityName`, action, user, object ID, date range, sequence #), pagination, or slide-over drawer. |
| `ReportsAnalytics.tsx` | `getAnalyticsOverview`, `getAnalyticsReports`, `generateReport` | No dossier preview/hash inspection; uses empty-string SHA-256 fallback and hardcoded `VERIFIED` badge. |
| `OrganizationSettings.tsx` | `getOrganization`, `updateOrganization` | `isoCertifications` has no edit/display UI; retention & RLS indicators are static text. |
| `UserManagement.tsx` | `getUsers`, `getRoles`, `updateUserStatus` | No search/filter, no user detail/permissions drawer (`getUser(id)`), uses `DISMISSED` badge for inactive users. |

---

## 6. Authentication & Authorization Flow

- **Backend Protected API (`/api/v1/*`):** Enforces `fitVerifier` (`src/middleware/fit-verifier.ts`) + `resolveTenantOrganization` (`src/middleware/tenant-context.ts`).
  - In `development`/`test` (`config.environment !== 'production'`), requests with `x-tenant-id` (and optional `x-user-id`) resolve the tenant context for local/browser exploration.
  - In `production`, RS256 Forge Invocation Token (FIT) Bearer tokens are verified against Atlassian JWKS (`forge/invocation-token`, `config.forgeAppAri`, `config.forgeAppId`).
- **Standalone Auth (`/api/v1/auth/*`):** Implemented in `src/routes/auth.ts` (register, login, refresh with HttpOnly + CSRF double-submit cookies, logout, forgot/reset password). Returns `503` when `AUTH_STANDALONE_ENABLED !== 'true'`.
- **RBAC:** User roles and permission codes are exposed via `GET /api/v1/users`, `GET /api/v1/users/:id` (`permissions: string[]`), `GET /api/v1/users/roles`, and `GET /api/v1/users/permissions`.

---

## 7. Existing Design System vs Target Design System

- **Current:** Ad-hoc inline Atlassian colors (`#0052CC` top bar, `#F4F5F7` sidebar, `#FAFBFC` canvas), emoji icons (`📊`, `🚨`, `⛓️`), inconsistent spacing, `window.alert()` notifications, and horizontal table clipping at `1280px` width.
- **Target (Phase 1):** Deep Navy sidebar (`#14243A`), Royal Blue primary (`#2563EB`), Forest Green success (`#16834A`), Indigo AI (`#635BDB`), Light Gray canvas (`#F5F7FA`), Dark Navy text (`#172033`), Slate Gray secondary (`#64748B`), Critical Red (`#DC2626`), Warning Amber (`#D97706`), Light Slate border (`#E2E8F0`), `Inter` typography scale, crisp SVG icons, and reusable component library.

---

## 8. Missing Components & Integration Risks

### Missing UI Capabilities
- Reusable component kit (`AppSidebar`, `TopNavbar`, `PageHeader`, `Breadcrumbs`, `KPIStatCard`, `DataTable`, `StatusBadge`, `SeverityBadge`, `SearchFilter`, `DateRangePicker`, `ActivityTimeline`, `EmptyState`, `LoadingState`, `ErrorState`, `ConfirmationDialog`, `AuditEventDetails`, `PermissionGuard`, `Part11SignatureModal`).
- Right-side Slide-Over Drawers for Incident Details (6 tabs), Evidence Details, and Audit Event Details.
- Visual CAPA Action Dependency DAG with lock reasons and prerequisite links.
- Real-time client-side + server-side Evidence verification and non-fakeable `Part11SignatureModal`.

### Integration Risks & Mitigations
1. **Evidence Listing Without Backend Schema/Route Changes:** `src/routes/evidence.ts` provides `GET /api/v1/documents/:id`, `GET /api/v1/incidents/:id/evidence`, `GET /api/v1/documents/:id/verify`, and `GET /api/v1/documents/:id/download-url`, but no `GET /api/v1/documents` list endpoint.  
   - *Mitigation:* Query `GET /api/v1/audit/events?limit=100&entityName=documents` + `GET /api/v1/incidents` evidence attachments and hydrate real records via `GET /api/v1/documents/:id` without altering backend business logic.
2. **Storage Provider Accuracy (Cloudflare R2 / Backblaze B2 / Local Mock):** `S3Service` uses `@aws-sdk/client-s3` (S3-compatible endpoint or in-memory mock store when credentials are absent).  
   - *Mitigation:* Display storage & immutability state strictly from backend `objectLockEnabled` and `isMock` fields; never claim WORM lock unless `objectLockEnabled === true`.
3. **Audit Verification Honesty:** Never default the Audit Ledger banner to "Verified"; start in `PENDING_VERIFICATION` until `GET /api/v1/audit/verify` returns a verified backend result.
4. **Part 11 Re-authentication:** Passwords must never be stored in `localStorage`/`sessionStorage` or logged. When signing, require password input + meaning + reason, attempt standalone re-auth verification if `/api/v1/auth` is active (handling `503` cleanly when in Forge/dev mode without standalone auth), and submit authoritative backend approval/signature endpoints without fabricating cryptographic proofs on the frontend.
5. **History / URL Routing:** Support URL paths (`/dashboard`, `/incidents`, `/incidents/:incidentId/rca`, `/capa`, `/evidence`, `/audit-ledger`, `/approvals`, `/reports`, `/settings`, `/users`) via `window.history.pushState` / `popstate` while keeping `src/server.ts`'s `/` and `/bundle.js` serving intact (hash/state fallback + path parsing).
