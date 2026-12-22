# AuditTrail AI — Complete Prototype Analysis for Codegeist 2026 Submission

**Analysis Date:** December 22, 2026  
**Repository:** `f:\codegeist` (`https://github.com/jeetjajal/audittrail`, branch `chore/deps-fastify5-zod4`)  
**Analyzed Backend Version:** `2.1.0` (`https://audittrail-ai-backend-qrc8.onrender.com`)  
**Target Hackathon:** Atlassian Codegeist 2026 (*Build with context. Ship with confidence.*)  

---

## 1. Executive Summary

**AuditTrail AI (v2.1.0)** is an Electronic Quality Management System (eQMS) prototype designed for medical device manufacturers operating under **FDA QMSR (2026)**, **21 CFR Part 11**, and **ISO 13485:2016**, built to integrate with **Jira Cloud** via **Atlassian Forge Remote** and **Custom UI**.

An evidence-based inspection of the actual source code (`src/`, `static/frontend/src/`, `sql/`, `manifest.yml`) and live read-only endpoints reveals a **strong, security-hardened transactional backend and rich React 18 frontend**, alongside **specific AI and Forge integration gaps** that must be represented accurately in any hackathon submission:

- **What Is Genuinely Built & Working:**
  - **Production-Grade Security & Multi-Tenancy:** Fastify 5.12.9 + TypeScript 5.4.3 backend (`src/server.ts`) with PostgreSQL Row-Level Security (`ENABLE` + `FORCE ROW LEVEL SECURITY` across 36 tenant tables + `organizations`), dual authentication (Forge Invocation Token RS256 JWKS verification + standalone HS256 JWT with Argon2id passwords), 25 tenant RBAC permissions, two-stage Redis/in-memory rate limiting, strict CORS allowlist, and HSTS/CSP-aligned security headers.
  - **Cryptographic Integrity & 21 CFR Part 11:** RFC 8785 JSON Canonicalization (`canonicalizeJson`) + SHA-256 hash-chained `audit_events` (`src/services/audit-service.ts`), challenge-based step-up electronic signatures with Separation of Duties (`src/services/signature-service.ts`), CAPA Directed Acyclic Graph (DAG) dependency & closure enforcement (`src/services/capa-service.ts`), and S3/Cloudflare R2 WORM presigned URL storage with magic-byte validation (`src/services/s3-service.ts`) and fail-closed ClamAV malware scanning (`src/services/malware-scanner-service.ts`).
  - **Rich Frontend UI:** 14 React 18 screen modules (`static/frontend/src/screens/`), mobile-responsive layout with bottom navigation (`static/frontend/src/styles/theme.ts`), PWA install/refresh support, print-ready FDA Inspection Dossier, and a full client-side Demo/Sandbox mode (`static/frontend/src/services/demo-data.ts`).
  - **Live Backend:** `https://audittrail-ai-backend-qrc8.onrender.com` is live (`200 OK` on `/health` and `/health/ready`, PostgreSQL `CONNECTED`, Redis & Storage configured, `401` on unauthenticated `/api/v1/incidents`, `403` on unapproved CORS origins).
- **Critical Gaps & Caveats Identified in Code:**
  - **AI Inference Endpoints Return `501` in Production:** `src/routes/ai.ts` does **not** call Google Vertex AI or any external LLM SDK. In `development`/`test`, `/incident-analysis`, `/root-cause-suggestions`, `/capa-recommendations`, and `/investigation-summary` return **hardcoded static mock responses**. In `production`/`staging`, they explicitly return **`501 AI_PROVIDER_NOT_CONFIGURED`**. Only `VectorService.findSimilarIncidents` (`pgvector` HNSW / `REAL[]` cosine fallback) and `/api/v1/ai/feedback` are genuinely backed by database logic (and on-the-fly embedding fallback uses a SHA-256 deterministic pseudo-vector).
  - **Forge Integration Is Partial / Unverified End-to-End:** `manifest.yml` configures `remotes` to `https://audittrail-backend.onrender.com` (which returned `503 suspend-by-user` when checked), whereas the live backend is at `https://audittrail-ai-backend-qrc8.onrender.com`. Additionally, `static/frontend/src/services/forge-bridge.ts` reads `window.__FORGE_BRIDGE__` rather than importing `@forge/bridge`, and no Jira REST API calls (`asApp`/`asUser`) are implemented.

---

## 2. Project Architecture

### 2.1 High-Level Stack

| Layer | Technology / Version | Entry Point(s) |
|---|---|---|
| **Atlassian Forge App** | Forge Remote + Custom UI (`manifest.yml`) | `src/index.ts` (`resolver-fn`), `static/frontend/build` |
| **Frontend (Custom UI / Web)** | React `18.2.0`, TypeScript `5.4.3`, `esbuild` `0.28.2` | `static/frontend/src/index.tsx`, `static/frontend/src/App.tsx` |
| **Backend API** | Fastify `5.12.9`, Node.js 20+ (Docker `node:20-slim`), Zod `4.6.7` | `src/server.ts`, `src/config.ts` |
| **Database** | PostgreSQL (with optional `pgvector` + `pgcrypto` + RLS) | `sql/001_*.sql` – `sql/015_*.sql`, `src/middleware/tenant-context.ts` |
| **Object Storage** | S3-compatible / Cloudflare R2 (`@aws-sdk/client-s3` `3.1161.0`) | `src/services/s3-service.ts` |
| **Rate Limiting & Cache** | Redis (`RATE_LIMIT_REDIS_URL`, required in prod/staging) | `src/middleware/redis-rate-limit.ts` |
| **Auth & Crypto** | `jose` `5.2.3`, `argon2` `0.45.2`, Node `crypto` | `src/auth/*`, `src/middleware/fit-verifier.ts` |
| **Email Outbox** | Transactional DB outbox + Resend provider | `src/auth/email-outbox-service.ts`, `src/auth/email-provider.ts` |
| **Malware Scanning** | ClamAV `clamd` TCP `zINSTREAM` (fail-closed if unconfigured) | `src/services/malware-scanner-service.ts` |

### 2.2 Request Flow Architecture

1. **Forge / Browser Client** (`static/frontend/src/services/api.ts`) resolves session mode via `ForgeBridgeClient` (`FORGE` FIT token) or standalone email/password JWT (`STANDALONE`), or falls back to `demo-data.ts` when in Demo/Sandbox mode (`?demo=1` or unauthenticated non-Forge browser).
2. **CORS & Security Hooks** (`src/server.ts`) validate `Origin` against `allowedFrontendOrigins`, assign/validate `X-Correlation-ID`, and attach `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: SAMEORIGIN`, `Cache-Control: no-store` (for `/api/*`), and HSTS.
3. **Two-Stage Rate Limiting** (`src/middleware/redis-rate-limit.ts`):
   - Stage 1 (`onRequest`): IP + route pattern (`max: 120` per 60s).
   - Stage 2 (`preHandler`, post-auth): Per-actor and per-tenant aggregate limits.
4. **Unified Authentication & Tenant Resolution** (`src/middleware/auth-rbac.ts` + `src/middleware/tenant-context.ts`):
   - Verifies either Atlassian FIT (RS256 via remote JWKS) or standalone Access JWT (HS256).
   - Resolves `organization_id` via `public.fn_auth_lookup_organization_by_atlassian($1, $2)` (`SECURITY DEFINER`) with a 60s bounded in-memory cache (`MAX_TENANT_CACHE_ENTRIES = 5000`).
5. **Tenant-Isolated Transaction** (`withTenantTransaction`): Acquires a `pg` pool client, begins a transaction, and sets `SET LOCAL app.current_organization_id = '<uuid>'` so PostgreSQL `FORCE ROW LEVEL SECURITY` enforces tenant boundaries on every query.

---

## 3. Frontend Analysis

All frontend code resides in `static/frontend/src/` using React 18 with hash-based routing (`#/dashboard`, `#/incidents`, `#/incidents/:id`, `#/incidents/:id/rca`, `#/capa`, `#/capa/:id`, `#/evidence`, `#/approvals`, `#/audit-ledger`, `#/reports`, `#/settings`, `#/users`). No third-party UI library (e.g., Atlaskit) is imported in `static/frontend/package.json`; instead, custom components and CSS-in-JS (`static/frontend/src/styles/theme.ts`) are used.

### 3.1 Module-by-Module UI/UX Breakdown

| Module | File(s) | Capabilities & Workflows | Status | Limitations |
|---|---|---|---|---|
| **1. Dashboard & Overview** | `ExecutiveDashboard.tsx` | KPI cards, date-range filtering, pending Part 11 approvals list with inline signature trigger, recent incidents/CAPAs, audit ledger verification summary, recent activity timeline. | **Implemented** | Relies on `demo-data.ts` when unauthenticated outside Forge. |
| **2. Incident Management** | `IncidentManagement.tsx`, `IncidentDetails.tsx` | Search/filter incidents by status/severity, create new incident with MDR (21 CFR Part 803) screening, inspect device/lot genealogy, transition incident status, launch investigation. | **Implemented** | Full create/read/transition workflows present. |
| **3. Investigations & RCA** | `InvestigationWorkspace.tsx`, `RootCauseAnalysis.tsx`, `AiInvestigationAssistant.tsx` | Start investigation (`FIVE_WHYS`, `FISHBONE`, `HYBRID`, `FAULT_TREE`), 5 Whys editor, 6M Ishikawa Fishbone builder, root cause conclusion modal, historical similarity tab, AI hypothesis review panel (accept/edit/dismiss with audit reason). | **Implemented** | `AiInvestigationAssistant.tsx` is a 12-line wrapper rendering `RootCauseAnalysis`. Live AI endpoints return `501` in prod. |
| **4. CAPA & Corrective Actions** | `CapaManagement.tsx`, `CapaActionDetails.tsx` | Create/filter CAPAs, manage action items (`PROCESS_CHANGE`, `RETRAINING`, etc.) with DAG prerequisite dependencies, verify actions, record effectiveness reviews, close CAPA with SoD & approval checks. | **Implemented** | Visualizes dependency locks before closure. |
| **5. Evidence Management** | `EvidenceCenter.tsx` | Upload files (client-side SHA-256 hashing, presigned URL upload, server SHA-256 verification), filter by classification, inspect WORM retention metadata, download verified files. | **Implemented** | In Demo Mode, mock download URLs can open a blank tab; live ClamAV scanner fails closed (`503`) if `clamd` is not running. |
| **6. Document Management** | `EvidenceCenter.tsx` | Controlled document metadata (`classification`: `EVIDENCE`, `SOP`, `DMR`, etc.) is handled inside `EvidenceCenter.tsx` (`ControlledDocument` type). | **Partial** | No dedicated Document Control module (SOP versioning/redlining/training sign-off lifecycle) exists. |
| **7. Approval Center & Signatures** | `ApprovalCenter.tsx`, `Part11SignatureModal.tsx` | View pending/completed approval workflows, execute 21 CFR Part 11 step-up electronic signatures (captures meaning: `AUTHORED`/`REVIEWED`/`APPROVED`/`VERIFIED`, password re-auth, legal attestation). | **Implemented** | Supports `PASSWORD_STEP_UP` and `ATLASSIAN_REAUTH_JWT` (backend); `MFA_TOTP`/`FIDO2_PASSKEY` are typed but not enrolled in UI. |
| **8. Audit Logs & Ledger** | `AuditLedger.tsx` | Filterable/paginated immutable audit event table, slide-over detail drawer with before/after JSON diff, live **Verify Cryptographic Chain** action, client-side **Tamper Simulator** (non-mutating), JSON/CSV export. | **Implemented** | Banner starts as `UNVERIFIED` until user triggers verification. |
| **9. Reports & Analytics** | `ReportsAnalytics.tsx` | Date-filtered analytics KPIs, generate inspection readiness packages, print/export **FDA 21 CFR Part 11 / ISO 13485 Dossier** (`@media print` stylesheet). | **Implemented** | PDF generation relies on browser print-to-PDF rather than server-side PDF rendering. |
| **10. User Management & RBAC** | `UserManagement.tsx` | List organization users, filter active/inactive, inspect granted RBAC permissions in slide-over drawer, activate/deactivate users with mandatory reason for change. | **Partial** | No UI or API endpoint to create/invite new users or assign/edit user roles. |
| **11. Organization Settings** | `OrganizationSettings.tsx` | View/edit organization name, FDA Establishment ID, ISO 13485 certification details; view live database health status and Atlassian Cloud ID linkage. | **Implemented** | Editing requires `organization:manage` permission. |
| **12. Authentication & Login** | `TopNavbar.tsx`, `AppContext.tsx` | Top-bar modal for standalone email/password sign-in, live backend health check button, Sandbox/Demo mode toggle (`?demo=1`), logout. | **Implemented** | No self-service user registration UI; standalone accounts are provisioned via backend/DB. |
| **13. Notifications** | `TopNavbar.tsx` | Top-bar bell icon with badge count for `pendingApprovals`, popover listing pending signature tasks with mark-as-read state (client-side) and deep-link navigation. | **Partial** | Derived from `pendingApprovals` polling/load; no real-time WebSocket/SSE push notifications. |

### 3.2 Mobile Responsiveness & PWA
- `static/frontend/src/styles/theme.ts` implements responsive breakpoints at `<= 1024px`, `<= 768px`, `<= 640px`, `<= 480px`, `<= 420px`, and `<= 359px`.
- On mobile (`<= 768px`), the desktop sidebar hides (`.at-sidebar-desktop`), tables switch to card views (`.at-table-mobile-cards`), a fixed bottom navigation bar appears (`.at-mobile-bottom-nav`), and a slide-out drawer (`mobileMenuOpen`) provides full navigation.
- `TopNavbar.tsx` includes `beforeinstallprompt` PWA installation handling and a hard-refresh cache-busting action.

---

## 4. Backend Analysis

### 4.1 REST API Surface (`src/routes/*.ts`)

| Route Module | Prefix / Endpoints | Purpose |
|---|---|---|
| `health.ts` | `GET /health`, `GET /api/v1/health`, `GET /health/ready`, `GET /api/v1/health/db` | Liveness, readiness (DB + Redis + Storage flags), and tenant-scoped DB health. |
| `auth.ts` | `POST /api/v1/auth/*` (10 endpoints: login, refresh, logout, password reset, email verify, etc.) | Standalone email/password auth, Argon2id, HS256 JWTs, encrypted transactional email outbox. |
| `incidents.ts` | `GET /api/v1/incidents`, `GET /:id`, `POST /`, `PATCH /:id/status` (and device/quarantine subroutes) | Incident intake, MDR screening, device/lot linkage, state transitions. |
| `investigations.ts` | `GET /api/v1/investigations/:id`, `POST /`, 5-Whys, Fishbone, Root Causes | Structured RCA workspace persistence. |
| `capas.ts` | `GET /api/v1/capas`, `POST /`, actions, DAG dependencies, effectiveness reviews, closure | CAPA lifecycle and DAG validation. |
| `evidence.ts` | `POST /api/v1/evidence/presign-upload`, `POST /confirm`, `POST /verify`, `GET /documents`, download URL | Presigned S3/R2 uploads, SHA-256 verification, malware scan gate. |
| `approvals.ts` | `GET /api/v1/approvals/pending`, `POST /api/v1/approvals/workflows`, reject | Approval workflow creation, listing, rejection. |
| `signatures.ts` | `POST /api/v1/signatures/challenges`, `POST /api/v1/signatures/execute` | 21 CFR Part 11 challenge issuance & step-up signature execution. |
| `ai.ts` | `POST /incident-analysis`, `/investigate`, `/historical-matching`, `/similarity`, `/root-cause-suggestions`, `/capa-recommendations`, `/investigation-summary`, `/feedback` | Vector similarity + human feedback (live); mock/501 for generative endpoints. |
| `audit.ts` | `GET /api/v1/audit/events`, `GET /api/v1/audit/verify` | Paginated audit trail & cryptographic chain verification. |
| `analytics.ts` | `GET /api/v1/analytics/overview`, `GET /reports`, `POST /reports` | Aggregated eQMS metrics and inspection report generation. |
| `organization.ts` | `GET /api/v1/organization`, `PUT /api/v1/organization`, `GET /status` | Tenant profile & regulatory IDs. |
| `users.ts` | `GET /api/v1/users`, `GET /:id`, `GET /roles/list`, `PATCH /:id/status` | User directory, permission inspection, activation/deactivation. |

### 4.2 Implemented vs. Configured Functionality
- **Implemented & Unit-Tested:** Canonical JSON + SHA-256 hash chain (`canonical-hash.test.ts`), CAPA DAG cycle/closure (`capa-dag.test.ts`), RLS isolation (`rls-isolation.test.ts`), FIT auth (`fit-auth.test.ts`), RBAC/Signatures/Storage security hardening (`security-hardening-*.test.ts`), outbox crypto (`auth-outbox.test.ts`), tenant resolution (`tenant-resolution.test.ts`). Executing `npm test` (`npm run test:unit`) on December 22, 2026 passed **15/15 test suites (91/91 tests)** in `47.948s`. *(Note: DB integration suites in `npm run test:db` were not run.)*
- **Configured / Environment-Dependent:** ClamAV malware scanning (`CLAMAV_HOST`, `CLAMAV_PORT` — fails closed with `503` if no `clamd` daemon is reachable), Resend email delivery (`RESEND_API_KEY`), Cloudflare R2 Object Lock (`S3_*`), and Redis rate limiting (`RATE_LIMIT_REDIS_URL` — mandatory in `production`/`staging` per `src/server.ts` lines 81–90).

---

## 5. Database and Security Analysis

- **Schema & Migrations (`sql/001` – `sql/015` + `sql/staging/`):** Covers organizations, RBAC (`users`, `roles`, `role_permissions`, `user_roles`), device traceability (`medical_devices`, `regulatory_approvals`, `device_lots`, `device_units`), quality workflows (`incidents`, `investigations`, `rca_five_whys`, `rca_fishbone_nodes`, `root_causes`, `capas`, `capa_actions`, `capa_action_dependencies`, `capa_effectiveness_reviews`), controlled evidence (`documents`, `document_versions`, `entity_attachments`), Part 11 signatures (`approval_workflows`, `approval_steps`, `electronic_signatures`), AI tracking (`ai_analyses`, `ai_suggestions`, `ai_human_feedback`, `incident_embeddings`), and immutable ledger (`audit_sequence_counters`, `audit_events`, `audit_ledger_anchors`).
- **Row-Level Security (`sql/008_rls_and_security.sql`):**
  - Least-privilege DB role `audittrail_app` (`NOBYPASSRLS`, `NOSUPERUSER`) with `REVOKE DELETE ON audit_events, audit_sequence_counters, audit_ledger_anchors, electronic_signatures`.
  - `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` applied to **36 tenant-owned tables** plus `organizations`, enforcing `organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::UUID`.
- **Tamper-Evident Audit Chain (`src/services/audit-service.ts`):**
  - `canonicalizeJson()` implements RFC 8785 (JCS) to match PostgreSQL's `fn_canonical_json_text()` byte-for-byte.
  - `verifyTenantChain(client, orgId, fromSeq, toSeq)` verifies genesis hash (`'0'.repeat(64)`), sequence continuity, predecessor hash linkage, and recomputes SHA-256 over `${previous_event_hash}|${sequence_number}|${organizationId}|${entity_name}|${entity_id}|${action}|${actor_id || 'SYSTEM'}|${canonicalBefore}|${canonicalAfter}|${reason_for_change || ''}|${created_at_iso}`.
- **21 CFR Part 11 Electronic Signatures (`src/services/signature-service.ts`):**
  - Two-step flow: `POST /api/v1/signatures/challenges` issues a time-limited, attempt-bounded challenge bound to a `recordDigestSha256`; `POST /api/v1/signatures/execute` verifies step sequence, role authorization, Separation of Duties (`SOD_VIOLATION` if signer owns/authored the record or signed an earlier step), and step-up re-authentication.
- **Docker Deployment (`Dockerfile`, `render.yaml`):** Multi-stage `node:20-slim` build, rebuilds `argon2` from source, runs as non-root `USER node`, exposes `3000`, and includes a `/health` `HEALTHCHECK`.

---

## 6. AI Capability Analysis

> **Strict Assessment:** Conventional hashing, rule-based CAPA DAG checks, and SQL analytics are **not** counted as AI. Below is the exact status of every AI-related component in the codebase.

| AI Capability | Implemented? | Location | API / Model / Mechanism | Working or Incomplete? | UI Integration | Test Evidence |
|---|---|---|---|---|---|---|
| **Incident Analysis / Triage** (`POST /api/v1/ai/incident-analysis`, `/investigate`) | **Mocked in Dev/Test; Disabled in Prod** | `src/routes/ai.ts` (L82–182) | No LLM API called. Inserts hardcoded JSON (`Sub-surface wire bond micro-fracture...`) with literal `'GOOGLE_VERTEX_AI'` / `'gemini-1.5-pro-002'`. | **Incomplete** — returns `501 AI_PROVIDER_NOT_CONFIGURED` in `production`/`staging`. | Yes (`RootCauseAnalysis.tsx` + `demo-data.ts` fallback). | No live LLM test. |
| **Root Cause Suggestions** (`POST /api/v1/ai/root-cause-suggestions`) | **Mocked in Dev/Test; Disabled in Prod** | `src/routes/ai.ts` (L270–321) | Hardcoded 2-item array; no LLM call. | **Incomplete** — returns `501` in `production`/`staging`. | Yes (`RootCauseAnalysis.tsx`). | No live LLM test. |
| **CAPA Recommendations** (`POST /api/v1/ai/capa-recommendations`) | **Mocked in Dev/Test; Disabled in Prod** | `src/routes/ai.ts` (L324–391) | Hardcoded 2-item array; no LLM call. | **Incomplete** — returns `501` in `production`/`staging`. | Yes (`RootCauseAnalysis.tsx`). | No live LLM test. |
| **Investigation Summary** (`POST /api/v1/ai/investigation-summary`) | **Mocked in Dev/Test; Disabled in Prod** | `src/routes/ai.ts` (L394–442) | Template string interpolation from DB row; no LLM call. | **Incomplete** — returns `501` in `production`/`staging`. | Yes (`RootCauseAnalysis.tsx`). | No live LLM test. |
| **Historical Incident Vector Matching** (`POST /api/v1/ai/historical-matching`, `/similarity`) | **Partially Implemented (Real Vector Search, Pseudo-Embedding Fallback)** | `src/services/vector-service.ts`, `src/routes/ai.ts` (L184–243) | Queries `incident_embeddings` (768-dim) via `pgvector` HNSW (`<=>`) or `REAL[]` cosine similarity fallback. | **Working** for stored embeddings; **incomplete** for new text because missing embeddings fall back to a deterministic SHA-256 byte-hash vector (L215–218), not a semantic embedding model. | Yes (`RootCauseAnalysis.tsx` History tab). | Tested via DB/route architecture; no embedding model integration. |
| **Human-in-the-Loop AI Feedback & Audit** (`POST /api/v1/ai/feedback`) | **Fully Implemented** | `src/routes/ai.ts` (L445–512) | Persists `ACCEPTED_AS_IS` / `EDITED_BEFORE_ACCEPT` / `DISMISSED` to `ai_human_feedback`, updates `ai_suggestions`, writes `AuditService` event. | **Working** in all environments (provided a suggestion row exists). | Yes (`RootCauseAnalysis.tsx` Accept/Edit/Dismiss modals). | Covered by RBAC/route patterns. |

**Bottom Line on AI:** No LLM provider SDK (`@google-cloud/vertexai`, `@google/generative-ai`, `openai`, etc.) is installed in `package.json`. The **database schema, human-in-the-loop governance, audit logging, and `pgvector`/cosine similarity engine** are real, while **generative LLM inference is not yet wired**.

---

## 7. Atlassian Forge Integration Analysis

**Classification: Partially Implemented**

- **What Is Implemented:**
  - `manifest.yml` defines three Jira Cloud Custom UI modules (`jira:globalPage`, `jira:projectPage`, `jira:issuePanel`), a Forge function (`resolver-fn` -> `index.run`), a remote compute backend (`remotes: audittrail-remote-backend`), a remote endpoint (`route: /api/v1/*`), and scopes (`read:jira-work`, `read:jira-user`, `storage:app`).
  - `src/index.ts` implements `run(event, context)` handling `getContext`, `getBackendBaseUrl`, and `ping`, returning `cloudId`, `accountId`, `installationId`, and `extension` (`issue` / `project`).
  - `static/frontend/src/services/forge-bridge.ts` implements `ForgeBridgeClient.isForgeRuntime()` and `resolveForgeSession()` to obtain context and the Forge Invocation Token (FIT).
  - Backend `src/middleware/fit-verifier.ts` verifies Atlassian FIT RS256 JWTs against `https://forge.cdn.prod.atlassian-dev.net/.well-known/jwks.json` (`issuer: 'forge/invocation-token'`, `audience: config.forgeAppAri`), and `src/middleware/tenant-context.ts` resolves `cloudId`/`installationId` to `organization_id`.
- **Gaps Preventing "Fully Implemented and Tested" Classification:**
  1. **Remote URL Mismatch in `manifest.yml`:** `manifest.yml` (lines 30 & 52) points to `https://audittrail-backend.onrender.com`, which returned `503 suspend-by-user` during verification, rather than the live backend `https://audittrail-ai-backend-qrc8.onrender.com`.
  2. **Bridge Binding Assumption:** `forge-bridge.ts` looks for `window.__FORGE_BRIDGE__` rather than importing `@forge/bridge` (`static/frontend/package.json` has only `react` and `react-dom`). Unless injected externally, `ForgeBridgeClient.isForgeRuntime()` falls back to checking `ancestorOrigins` for `.atlassian.net` and `resolveForgeSession()` returns `UNAUTHENTICATED` when `provider` is null.
  3. **No Jira REST API Usage:** No calls to Atlassian's Jira REST API (`api.asApp().requestJira(...)` or `asUser()`) exist in `src/index.ts` or `src/routes/`. Jira issues are referenced by context/ID, not synced bi-directionally.
  4. **No Rovo / MCP / Teamwork Graph Modules:** `manifest.yml` contains no `rovo:agent`, `rovo:action`, or `rovo:mcp` modules.

---

## 8. Live Deployment Verification

Read-only HTTP checks executed on **December 22, 2026 at ~21:38 IST (16:08 UTC)** against `https://audittrail-ai-backend-qrc8.onrender.com`:

| Check | Endpoint / Request | Observed HTTP Status | Observed Response / Headers |
|---|---|---|---|
| **Liveness** | `GET /health` | `200 OK` | `{"status":"UP","uptime":6.5559332,"service":"audittrail-ai-remote-backend","version":"2.1.0"}` |
| **Readiness** | `GET /health/ready` | `200 OK` | `{"status":"READY","database":"CONNECTED","dependencies":{"database":"CONNECTED","redisConfigured":true,"storageConfigured":true},"pool":{"total":1,"idle":0,"waiting":0},"latencyMs":4}` |
| **Unauthenticated API** | `GET /api/v1/incidents` | `401 Unauthorized` | `{"statusCode":401,"error":"UNAUTHORIZED","message":"Missing or malformed Authorization header with Bearer token"}` + `x-ratelimit-limit: 120`, `x-ratelimit-remaining: 119`, `Cache-Control: no-store`, `strict-transport-security`, `x-content-type-options: nosniff`, `x-frame-options: SAMEORIGIN` |
| **CORS Enforcement** | `GET /api/v1/incidents` (`Origin: https://evil.example.com`) | `403 Forbidden` | `{"statusCode":403,"error":"AuthServiceError","message":"Origin not permitted by CORS policy"}` |

- **Additional Check:** `https://audittrail-backend.onrender.com/health` (referenced in `manifest.yml`) returned **`503 Service Unavailable`** (`x-render-routing: suspend-by-user`).
- **Frontend Deployment:** Not verified as live on a public URL (Custom UI is built locally to `static/frontend/build` for Forge hosting).

---

## 9. Feature Implementation Matrix

| Feature Area | Backend API | Database / RLS | Frontend UI | Overall Status |
|---|---|---|---|---|
| **Multi-Tenant RLS & RBAC** | Implemented | 36+ tables (`FORCE RLS`) | PermissionGuard + Drawer | **Fully Implemented** |
| **Dual Auth (FIT + Standalone)** | Implemented | `users`, `auth_*`, outbox | Login modal + ForgeBridge | **Implemented** (Forge bridge needs `@forge/bridge` wiring) |
| **Incident & MDR Screening** | Implemented | `incidents`, `incident_devices`, `quarantine_records` | Full CRUD & transitions | **Fully Implemented** |
| **Investigations (5 Whys / Fishbone)** | Implemented | `investigations`, `rca_*`, `root_causes` | Full interactive workspace | **Fully Implemented** |
| **CAPA & DAG Enforcement** | Implemented | `capas`, `capa_actions`, `capa_action_dependencies` | Full UI + dependency lock | **Fully Implemented** |
| **21 CFR Part 11 Signatures** | Implemented | `approval_workflows`, `approval_steps`, `electronic_signatures` | `Part11SignatureModal` | **Fully Implemented** |
| **Tamper-Evident Audit Ledger** | Implemented | `audit_events` + triggers | `AuditLedger` + Tamper Sim | **Fully Implemented** |
| **Evidence & WORM Storage** | Implemented | `documents`, `document_versions` | `EvidenceCenter` | **Implemented** (Malware scan requires `clamd`) |
| **Vector Similarity Search** | Implemented | `incident_embeddings` | History tab in RCA | **Partial** (Pseudo-embedding fallback if unindexed) |
| **Generative AI (RCA / CAPA)** | `501` in prod / Mock in dev | `ai_analyses`, `ai_suggestions` | Full UI + Demo fallback | **Mocked / Not Wired to LLM** |
| **Reports & FDA Dossier** | Implemented | `audit_reports` | `ReportsAnalytics` + Print | **Implemented** |
| **User Management** | Read + Status Toggle | `users`, `roles`, `user_roles` | List, Inspect, Activate/Deactivate | **Partial** (No create/role-edit) |
| **Jira Cloud / Forge App** | FIT Verifier + Tenant Lookup | `organizations` Atlassian cols | `ForgeBridgeClient` | **Partial** (`manifest.yml` URL & `@forge/bridge` gap) |

---

## 10. Product Differentiation

- **Problem Solved:** Medical device manufacturers face FDA QMSR (effective 2026, harmonizing 21 CFR Part 820 with ISO 13485:2016) and 21 CFR Part 11 requirements. Engineering teams track defects in Jira, while quality teams rely on disconnected spreadsheets or legacy eQMS tools lacking cryptographic proof.
- **Target Users:** Quality Assurance Engineers, Regulatory Affairs Leads, R&D/Hardware Engineers, and Internal/FDA Auditors at small-to-mid-size medical device manufacturers.
- **Strongest Technical Innovation:** **Atomic, Tenant-Isolated Cryptographic Audit Chaining + Enforced CAPA DAGs** — RFC 8785 canonical JSON parity between TypeScript and PostgreSQL triggers, paired with relational DAG cycle prevention and mandatory effectiveness verification before CAPA closure.
- **Strongest Security Capability:** **Defense-in-Depth Multi-Tenancy** — `FORCE ROW LEVEL SECURITY` on 36+ tables with `NOBYPASSRLS` application roles, RS256 Forge Invocation Token (FIT) verification, challenge-based Part 11 step-up signatures with Separation of Duties, and fail-closed malware scanning.
- **Practical Business Value:** Keeps engineering investigations linked to Jira context while providing inspection-ready FDA/ISO 13485 dossiers, immutable evidence checksums, and verifiable audit chains.

---

## 11. Technical Challenges

Observed directly from codebase comments, migrations, and architecture:
1. **Cross-Platform Vector Search (`AUD-06`):** Supporting `pgvector` HNSW (`<=>`) in Linux/cloud PostgreSQL while gracefully falling back to `REAL[]` cosine similarity in TypeScript for environments without `pgvector` (`src/services/vector-service.ts`).
2. **RFC 8785 Byte-for-Byte Parity (`AUD-04`):** Ensuring TypeScript `canonicalizeJson()` produces identical output to PostgreSQL `fn_canonical_json_text()` so server-side chain verification never produces false positives (`src/services/audit-service.ts`).
3. **Dual Auth Without Header Spoofing (`AUD-05`):** Supporting both Atlassian Forge FIT tokens and standalone email/password JWTs on `/api/v1/*` while strictly gating `x-tenant-id`/`x-user-id` dev bypasses out of `production` and `staging` (`src/middleware/fit-verifier.ts`, `src/middleware/auth-rbac.ts`).
4. **Native `argon2` Builds in Docker:** Rebuilding `argon2` from source in `Dockerfile` (`node:20-slim`) to avoid glibc/prebuild mismatches on Render.

---

## 12. Limitations and Missing Features

1. **No Live LLM Integration:** Generative AI routes return `501` in production and static fixtures in dev/test.
2. **Forge Manifest & Bridge Wiring:** `manifest.yml` references the suspended `audittrail-backend.onrender.com` URL instead of `audittrail-ai-backend-qrc8.onrender.com`, and `forge-bridge.ts` does not import `@forge/bridge`.
3. **No Bi-Directional Jira Issue Sync:** Read/write Jira REST API calls (`asApp`/`asUser`) are not implemented.
4. **User Provisioning & Role Assignment:** `users.ts` only supports listing, inspecting, and toggling `is_active`; creating users or assigning roles via UI/API is missing.
5. **Dedicated Document Control Lifecycle:** No standalone SOP/DMR revisioning, redlining, or employee training sign-off module.
6. **External Dependencies Required for Full Prod:** Requires live ClamAV (`clamd`) for non-503 evidence scan completion and Resend API key for email delivery.

---

## 13. Judge-Oriented Review

- **Strengths:** Exceptional security engineering for a hackathon prototype (RLS, RFC 8785 hash chaining, Part 11 SoD signatures, two-stage rate limiting, Zod 4 validation, Docker hardening); cohesive, responsive 14-screen UI with an accessible Demo/Sandbox mode.
- **Weaknesses:** Generative AI is not connected to a real LLM in production; Forge Remote `manifest.yml` points to a suspended URL and lacks `@forge/bridge` import or Jira REST API sync; no Rovo/MCP bonus modules.
- **Missing Evidence:** End-to-end screenshots/video of the app running **inside a live Jira Cloud site** (existing demo recordings used standalone/demo mode).
- **Likely Judge Questions:**
  1. *"How does your Forge Custom UI invoke `getContext` and `getInvocationToken` without `@forge/bridge` in `static/frontend/package.json`?"*
  2. *"Which AI features are actually calling an LLM today vs. using static responses?"*
  3. *"Does the app read or update Jira issue fields/comments via the Jira REST API, or only render inside Forge panels?"*

---

## 14. Codegeist 2026 Devpost Submission Draft (Evidence-Based)

### A. Project Title
**AuditTrail AI — Medical Device eQMS for Jira Cloud**

### B. Elevator Pitch
Turn Jira Cloud into an FDA QMSR (2026), 21 CFR Part 11 & ISO 13485 eQMS with tamper-evident SHA-256 audit chains, CAPA DAGs, and tenant-isolated PostgreSQL RLS.

### C. Inspiration
Medical device engineering teams already track defects and firmware issues in Jira, yet FDA's Quality Management System Regulation (QMSR, effective 2026) and 21 CFR Part 11 require strict traceability, step-up electronic signatures, Separation of Duties, and tamper-evident audit logs. Teams are forced into disconnected spreadsheets or legacy eQMS silos. We built AuditTrail AI to bring regulatory-grade quality workflows directly alongside Jira without sacrificing cryptographic rigor.

### D. What It Does
- **Incident Intake & MDR Screening:** Logs quality events with severity classification, 21 CFR Part 803 MDR screening, device/lot linkage, and quarantine tracking.
- **Structured Root Cause Analysis (RCA):** Provides interactive 5 Whys, 6M Ishikawa Fishbone diagrams, historical similarity matching (`pgvector` / cosine similarity), and a human-in-the-loop AI hypothesis review workflow.
- **DAG-Enforced CAPA Management:** Enforces prerequisite action dependencies (preventing cycles and out-of-order closures), effectiveness reviews, and Separation of Duties.
- **21 CFR Part 11 Electronic Signatures:** Executes challenge-based step-up re-authentication with signature meaning (`AUTHORED`, `REVIEWED`, `APPROVED`, `VERIFIED`) and legal attestation.
- **WORM Evidence Center & Audit Ledger:** Verifies client/server SHA-256 file checksums for S3/Cloudflare R2 storage and maintains an append-only, RFC 8785 + SHA-256 hash-chained audit ledger with one-click chain verification and printable FDA/ISO 13485 dossiers.

### E. How We Built It
We built a **Fastify 5 + TypeScript** backend (`src/server.ts`) backed by **PostgreSQL** with `FORCE ROW LEVEL SECURITY` across 36+ tenant tables, **Redis** two-stage rate limiting, **S3/Cloudflare R2** presigned WORM storage, and a **React 18** Custom UI (`static/frontend/`) with responsive mobile/PWA support. Cryptographic parity between TypeScript (`canonicalizeJson`) and PostgreSQL (`fn_canonical_json_text`) ensures verifiable audit chains.

### F. AI Integration
Our database and API architecture (`src/routes/ai.ts`, `src/services/vector-service.ts`) implements **tenant-isolated vector similarity search** over 768-dimensional incident embeddings (`pgvector` HNSW with `REAL[]` cosine fallback) and a **human-in-the-loop AI feedback & audit workflow** (`ACCEPTED_AS_IS`, `EDITED_BEFORE_ACCEPT`, `DISMISSED`). *Current Limitation:* Generative LLM endpoints (`/incident-analysis`, `/root-cause-suggestions`, `/capa-recommendations`, `/investigation-summary`) currently operate with structured mock hypotheses in development/test and return `501 AI_PROVIDER_NOT_CONFIGURED` in production until an external Vertex AI/LLM key is provisioned.

### G. Atlassian Integration
AuditTrail AI is structured for **Atlassian Forge Remote** (`manifest.yml` + `src/index.ts`) targeting three Jira Cloud extension points (`jira:globalPage`, `jira:projectPage`, `jira:issuePanel`) and `remotes` routing for `/api/v1/*`. The backend implements **Forge Invocation Token (FIT) RS256 JWKS verification** (`src/middleware/fit-verifier.ts`) and maps Atlassian `cloudId`/`installationId` to isolated PostgreSQL tenants (`fn_auth_lookup_organization_by_atlassian`).

### H. Challenges We Faced
- Achieving **byte-for-byte RFC 8785 JSON canonicalization parity** between Node.js and PostgreSQL triggers for audit chain verification.
- Building a **dual-platform vector similarity engine** supporting `pgvector` HNSW in production and `REAL[]` cosine fallback in environments without `pgvector`.
- Designing **dual authentication (Forge FIT + standalone JWT)** while ensuring zero trust in client-supplied tenant/user headers in production.

### I. What We Learned
Regulatory software demands fail-closed defaults: from `FORCE RLS` and Separation of Duties in electronic signatures to fail-closed malware scanning and non-auto-approved AI workflows.

### J. What's Next
1. Wire live **Google Vertex AI / Gemini** inference and real text-embedding generation into `src/routes/ai.ts` (replacing the `501`/mock stubs).
2. Update `manifest.yml` to the active Render URL, bundle `@forge/bridge` in `static/frontend`, and add bi-directional **Jira REST API** issue syncing.
3. Add **Atlassian Rovo Agent (`rovo:agent`)** and **MCP (`rovo:mcp`)** modules for conversational CAPA/incident triage inside Jira.
4. Add self-service user provisioning, role assignment, and a dedicated SOP/Document Control lifecycle.

### K. Why It Matters
Medical device manufacturers shouldn't have to choose between modern engineering velocity in Jira and FDA QMSR / 21 CFR Part 11 compliance. AuditTrail AI demonstrates how multi-tenant cryptographic integrity, enforced CAPA governance, and human-verified AI workflows can unify engineering and quality assurance.
