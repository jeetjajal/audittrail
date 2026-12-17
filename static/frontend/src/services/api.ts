/**
 * AuditTrail AI — Frontend API Client
 * Interfaces with Atlassian Forge Remote / Fastify Backend
 */

import {
  AiSuggestion,
  AnalyticsOverview,
  ApprovalStep,
  AppUser,
  AuditEvent,
  CAPA,
  ControlledDocument,
  Incident,
  Investigation,
  OrganizationProfile,
} from '../types';

import { handleDemoApiRequest } from './demo-data';

declare const __AUDITTRAIL_API_BASE__: string | undefined;

const API_BASE =
  (typeof __AUDITTRAIL_API_BASE__ !== 'undefined' && __AUDITTRAIL_API_BASE__) ||
  '/api/v1';

let activeBearerToken: string | undefined;
let activeCsrfToken: string | undefined;
let demoModeEnabled = false;

export function setApiDemoMode(enabled: boolean) {
  demoModeEnabled = enabled;
}

export function isApiDemoMode(): boolean {
  return demoModeEnabled;
}

export function setApiBearerToken(token?: string) {
  activeBearerToken = token;
}

export function getApiBearerToken(): string | undefined {
  return activeBearerToken;
}

export function setApiCsrfToken(token?: string) {
  activeCsrfToken = token;
}

export class ApiClient {
  private static async request<T>(endpoint: string, options: RequestInit = {}): Promise<T> {
    if (demoModeEnabled) {
      return handleDemoApiRequest<T>(endpoint, options);
    }
    const url = endpoint.startsWith('http') ? endpoint : `${API_BASE}${endpoint}`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(activeBearerToken ? { Authorization: `Bearer ${activeBearerToken}` } : {}),
      ...((options.headers as Record<string, string>) || {}),
    };

    const response = await fetch(url, { ...options, headers, credentials: 'include' });
    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      throw new Error(errorData.message || errorData.error || `HTTP ${response.status}`);
    }
    return (await response.json()) as T;
  }

  // Health
  public static async getHealth() {
    return this.request<{ status: string; uptime: number; version: string }>('/health');
  }

  public static async getDatabaseHealth() {
    return this.request<{
      status: string;
      database: string;
      databaseName: string;
      applicationRole: string;
      postgresVersion?: string;
      totalTables: number;
      rlsEnforcedTables: number;
      latencyMs: number;
    }>('/health/database');
  }

  // Incidents
  public static async getIncidents(params?: { status?: string; severity?: string; limit?: string; offset?: string }) {
    const cleanParams: Record<string, string> = {};
    if (params) {
      Object.entries(params).forEach(([k, v]) => {
        if (v !== undefined && v !== '') cleanParams[k] = v;
      });
    }
    const query = new URLSearchParams(cleanParams).toString();
    return this.request<{ items: Incident[]; total: number }>(`/incidents${query ? '?' + query : ''}`);
  }

  public static async getIncident(id: string) {
    return this.request<Incident>(`/incidents/${id}`);
  }

  public static async createIncident(data: {
    title: string;
    description: string;
    source: string;
    severity: string;
    occurrenceDate: string;
    isMdrReportable?: boolean;
    mdrRationale?: string;
    patientImpactLevel?: string;
    rpnScore?: number;
    jiraIssueKey?: string;
    devices?: Array<{ deviceId: string; lotId?: string; unitId?: string; quantityAffected?: number }>;
  }) {
    return this.request<{ incidentId: string; incidentNumber: string; title: string; severity: string; status: string }>('/incidents', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  public static async updateIncident(id: string, data: Record<string, unknown>) {
    return this.request<Incident>(`/incidents/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  }

  public static async assignIncident(id: string, assignedToUserId: string, notes?: string) {
    return this.request<{ id: string; incident_number: string; assigned_to_id: string; assignee: { id: string; full_name: string; email: string } }>(`/incidents/${id}/assign`, {
      method: 'POST',
      body: JSON.stringify({ assignedToUserId, notes }),
    });
  }

  public static async transitionIncident(id: string, toStatus: string, reasonForChange: string) {
    return this.request<{ id: string; incident_number: string; status: string; closed_at?: string }>(`/incidents/${id}/transition`, {
      method: 'POST',
      body: JSON.stringify({ toStatus, reasonForChange }),
    });
  }

  // Investigations & RCA
  public static async startInvestigation(
    incidentId: string,
    data: { leadInvestigatorId?: string; methodology?: string; summary?: string; containmentActions?: string }
  ) {
    return this.request<Investigation>(`/incidents/${incidentId}/investigations`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  public static async getInvestigation(id: string) {
    return this.request<Investigation>(`/investigations/${id}`);
  }

  public static async addRootCause(
    investigationId: string,
    data: { statement: string; category: string; verificationMethod: string; isVerified?: boolean }
  ) {
    return this.request<any>(`/investigations/${investigationId}/root-causes`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  public static async addFiveWhys(
    investigationId: string,
    data: { stepNumber: number; whyQuestion: string; answer: string; evidenceDocumentId?: string }
  ) {
    return this.request<any>(`/investigations/${investigationId}/five-whys`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  public static async addFishbone(
    investigationId: string,
    data: { category: string; factor: string; isPrimaryCause?: boolean; notes?: string }
  ) {
    return this.request<any>(`/investigations/${investigationId}/fishbone`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  // CAPA
  public static async getCapas(params?: { status?: string; riskLevel?: string; limit?: string; offset?: string }) {
    const cleanParams: Record<string, string> = {};
    if (params) {
      Object.entries(params).forEach(([k, v]) => {
        if (v !== undefined && v !== '') cleanParams[k] = v;
      });
    }
    const query = new URLSearchParams(cleanParams).toString();
    return this.request<{ items: CAPA[]; total: number }>(`/capas${query ? '?' + query : ''}`);
  }

  public static async getCapa(id: string) {
    return this.request<CAPA>(`/capas/${id}`);
  }

  public static async createCapa(data: {
    incidentId?: string;
    investigationId?: string;
    capaType: string;
    title: string;
    problemStatement: string;
    riskLevel: string;
    dueDate: string;
  }) {
    return this.request<{ id: string; capa_number: string; status: string }>('/capas', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  public static async addCapaAction(
    capaId: string,
    data: {
      actionNumber: number;
      actionType: string;
      description: string;
      assigneeId: string;
      dueDate: string;
      dependsOnActionIds?: string[];
    }
  ) {
    return this.request<{ actionId: string; status: string }>(`/capas/${capaId}/actions`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  public static async updateCapaAction(
    actionId: string,
    data: { status?: string; completionNotes?: string; verifiedById?: string }
  ) {
    return this.request<any>(`/capas/actions/${actionId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  }

  public static async submitEffectivenessReview(
    capaId: string,
    data: {
      acceptanceCriteria: string;
      reviewPeriodDays?: number;
      scheduledDate: string;
      isEffective?: boolean;
      evidenceSummary?: string;
      unsuccessfulActionPlan?: string;
    }
  ) {
    return this.request<any>(`/capas/${capaId}/effectiveness-review`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  public static async closeCapa(capaId: string) {
    return this.request<{ capaId: string; status: string; message: string }>(`/capas/${capaId}/close`, {
      method: 'POST',
    });
  }

  // Documents & Evidence
  public static async getDocument(id: string) {
    return this.request<ControlledDocument>(`/documents/${id}`);
  }

  public static async createDocument(data: {
    documentCode?: string;
    title: string;
    classification: string;
    fileName: string;
    storageS3Uri: string;
    sha256Checksum?: string;
    mimeType: string;
    fileSizeBytes?: number;
    retentionExpirationDate?: string;
    attachedTo?: { entityType: string; entityId: string };
  }) {
    return this.request<ControlledDocument & { integrityVerified?: boolean }>('/documents', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  public static async addDocumentVersion(
    documentId: string,
    data: {
      fileName: string;
      storageS3Uri: string;
      sha256Checksum?: string;
      mimeType: string;
      fileSizeBytes?: number;
      reasonForChange?: string;
    }
  ) {
    return this.request<any>(`/documents/${documentId}/versions`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  public static async getIncidentEvidence(incidentId: string) {
    return this.request<{ items: any[] }>(`/incidents/${incidentId}/evidence`);
  }

  public static async presignEvidenceUpload(data: {
    fileName: string;
    mimeType: string;
    sha256Checksum: string;
    fileSizeBytes?: number;
    retentionYears?: number;
  }) {
    return this.request<{
      uploadUrl: string;
      s3Uri: string;
      s3Key: string;
      bucket: string;
      expiresInSeconds: number;
      objectLockEnabled: boolean;
      objectLockMode?: string;
      retentionUntilDate?: string;
      maxFileSizeBytes: number;
      isMock: boolean;
    }>('/documents/presign-upload', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  public static async getEvidenceDownloadUrl(documentId: string) {
    return this.request<{
      documentId: string;
      documentCode: string;
      title: string;
      fileName: string;
      mimeType: string;
      fileSizeBytes: number;
      sha256Checksum: string;
      isLocked: boolean;
      downloadUrl: string;
      s3Key: string;
      expiresInSeconds: number;
      isMock: boolean;
    }>(`/documents/${documentId}/download-url`);
  }

  public static async verifyDocumentIntegrity(documentId: string) {
    return this.request<{
      verified: boolean;
      documentId: string;
      documentCode: string;
      sha256Checksum: string;
      fileSizeBytes: number;
      verifiedAt: string;
      isMock: boolean;
    }>(`/documents/${documentId}/verify`);
  }

  // Approvals & Signatures (21 CFR Part 11)
  public static async getPendingApprovals() {
    return this.request<{ items: ApprovalStep[]; total: number }>('/approvals/pending');
  }

  public static async getApprovalWorkflow(id: string) {
    return this.request<any>(`/approvals/${id}`);
  }

  public static async createApprovalWorkflow(data: {
    entityType: 'INCIDENT' | 'INVESTIGATION' | 'CAPA';
    entityId: string;
    workflowType: 'CAPA_CLOSURE' | 'INVESTIGATION_SIGN_OFF' | 'NC_DISPOSITION' | 'EFFECTIVENESS_APPROVAL';
    steps: Array<{ stepOrder: number; stepName: string; requiredRoleId?: string }>;
  }) {
    return this.request<any>('/approvals', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  public static async approveStep(
    stepId: string,
    payload: {
      meaningOfSignature: 'AUTHORED' | 'REVIEWED' | 'APPROVED' | 'VERIFIED';
      reauthMechanism: 'PASSWORD_STEP_UP' | 'MFA_TOTP' | 'FIDO2_PASSKEY' | 'ATLASSIAN_REAUTH_JWT';
      challengeId: string;
      challengeToken: string;
      password?: string;
      reauthProofToken?: string;
      notes?: string;
    }
  ) {
    return this.request<{
      signatureId: string;
      signerName: string;
      meaning: string;
      signedAt: string;
      manifestHash: string;
      recordDigestSha256: string;
      reauthChallengeId: string;
      stepStatus: string;
      workflowStatus: string;
    }>(`/approvals/${encodeURIComponent(stepId)}/approve`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  public static async rejectStep(stepId: string, rejectionReason: string) {
    return this.request<{ stepId: string; status: string; rejectionReason: string }>(
      `/approvals/${encodeURIComponent(stepId)}/reject`,
      {
        method: 'POST',
        body: JSON.stringify({ rejectionReason }),
      }
    );
  }

  public static async createSignatureChallenge(payload: {
    approvalStepId: string;
    meaningOfSignature: 'AUTHORED' | 'REVIEWED' | 'APPROVED' | 'VERIFIED';
    reauthMechanism?: 'PASSWORD_STEP_UP' | 'ATLASSIAN_REAUTH_JWT';
  }) {
    return this.request<{
      challengeId: string;
      challengeToken: string;
      approvalStepId: string;
      targetEntityType: string;
      targetEntityId: string;
      meaningOfSignature: string;
      reauthMechanism: string;
      recordDigestSha256: string;
      expiresAt: string;
      maxAttempts: number;
    }>('/signatures/challenges', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  public static async executeSignature(payload: {
    approvalStepId: string;
    meaningOfSignature: 'AUTHORED' | 'REVIEWED' | 'APPROVED' | 'VERIFIED';
    reauthMechanism: 'PASSWORD_STEP_UP' | 'MFA_TOTP' | 'FIDO2_PASSKEY' | 'ATLASSIAN_REAUTH_JWT';
    challengeId: string;
    challengeToken: string;
    password?: string;
    reauthProofToken?: string;
  }) {
    return this.request<{
      signatureId: string;
      signerName: string;
      meaning: string;
      signedAt: string;
      recordDigestSha256: string;
      signatureManifestHash: string;
      status: string;
    }>('/signatures/execute', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  public static async loginStandalone(email: string, password: string) {
    const data = await this.request<{
      accessToken: string;
      csrfToken: string;
      expiresIn: number;
      user: AppUser;
      organization: OrganizationProfile;
    }>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    });
    setApiBearerToken(data.accessToken);
    setApiCsrfToken(data.csrfToken);
    return data;
  }

  public static async logoutStandalone() {
    try {
      await this.request('/auth/logout', {
        method: 'POST',
        headers: activeCsrfToken ? { 'X-CSRF-Token': activeCsrfToken } : {},
      });
    } finally {
      setApiBearerToken(undefined);
      setApiCsrfToken(undefined);
    }
  }

  // AI Decision Support
  public static async analyzeIncident(incidentId: string) {
    return this.request<{
      analysisId: string;
      suggestionId: string;
      modelName: string;
      promptTemplateVersion?: string;
      modelConfidence: number;
      generatedAt?: string;
      analysis: any;
      suggestion: AiSuggestion;
    }>('/ai/incident-analysis', {
      method: 'POST',
      body: JSON.stringify({ incidentId }),
    });
  }

  public static async getRootCauseSuggestions(incidentId: string, investigationId?: string) {
    return this.request<{
      incidentId: string;
      investigationId?: string;
      aiGenerated: boolean;
      modelName: string;
      humanReviewRequired: boolean;
      suggestions: Array<{
        statement: string;
        category: string;
        confidenceScore: number;
        verificationMethod: string;
        rationale: string;
      }>;
    }>('/ai/root-cause-suggestions', {
      method: 'POST',
      body: JSON.stringify({ incidentId, investigationId }),
    });
  }

  public static async getCapaRecommendations(params: {
    incidentId?: string;
    investigationId?: string;
    rootCauseId?: string;
  }) {
    return this.request<{
      aiGenerated: boolean;
      modelName: string;
      humanReviewRequired: boolean;
      disclaimer: string;
      recommendations: Array<{
        actionNumber: number;
        actionType: string;
        title: string;
        description: string;
        expectedEffectivenessMetric: string;
        suggestedDurationDays: number;
      }>;
    }>('/ai/capa-recommendations', {
      method: 'POST',
      body: JSON.stringify(params),
    });
  }

  public static async getInvestigationSummary(investigationId: string) {
    return this.request<{
      investigationId: string;
      aiGenerated: boolean;
      modelName: string;
      summary: {
        executiveNarrative: string;
        keyFindings: string[];
        regulatoryConsideration: string;
      };
    }>('/ai/investigation-summary', {
      method: 'POST',
      body: JSON.stringify({ investigationId }),
    });
  }

  public static async getHistoricalMatches(incidentId: string) {
    return this.request<{ incidentId: string; totalMatchesFound: number; matches: any[] }>('/ai/historical-matching', {
      method: 'POST',
      body: JSON.stringify({ incidentId }),
    });
  }

  public static async submitAiFeedback(
    suggestionId: string,
    disposition: 'ACCEPTED_AS_IS' | 'EDITED_BEFORE_ACCEPT' | 'DISMISSED',
    feedback?: { editedContent?: string; rejectionReason?: string; usefulnessScore?: number }
  ) {
    return this.request<{ status: string; disposition: string }>('/ai/feedback', {
      method: 'POST',
      body: JSON.stringify({ suggestionId, disposition, ...feedback }),
    });
  }

  // Audit
  public static async getAuditEvents(limit: number = 50, offset: number = 0, entityName?: string) {
    const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
    if (entityName) params.set('entityName', entityName);
    return this.request<{ events: AuditEvent[]; total: number }>(`/audit/events?${params.toString()}`);
  }

  public static async getAuditEvent(id: string) {
    return this.request<AuditEvent>(`/audit/events/${id}`);
  }

  public static async verifyAuditLedger(fromSeq: number = 1, toSeq: number = 1000) {
    return this.request<{
      isValid: boolean;
      totalEventsVerified: number;
      brokenSequenceNumber?: number;
      failureReason?: string;
    }>(`/audit/verify?fromSeq=${fromSeq}&toSeq=${toSeq}`);
  }

  // Analytics & Reporting
  public static async getAnalyticsOverview(params?: { startDate?: string; endDate?: string }) {
    const cleanParams: Record<string, string> = {};
    if (params?.startDate) cleanParams.startDate = params.startDate;
    if (params?.endDate) cleanParams.endDate = params.endDate;
    const query = new URLSearchParams(cleanParams).toString();
    return this.request<AnalyticsOverview>(`/analytics/overview${query ? '?' + query : ''}`);
  }

  public static async getAnalyticsReports() {
    return this.request<{ items: any[]; total: number }>('/analytics/reports');
  }

  public static async generateReport(data: {
    reportType: string;
    title: string;
    parameters?: Record<string, unknown>;
  }) {
    return this.request<any>('/analytics/reports/generate', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  // Organization & Settings
  public static async getOrganization() {
    return this.request<OrganizationProfile>('/organization');
  }

  public static async updateOrganization(data: {
    name?: string;
    fdaEstablishmentId?: string;
    isoCertifications?: any[];
  }) {
    return this.request<OrganizationProfile>('/organization', {
      method: 'PUT',
      body: JSON.stringify(data),
    });
  }

  public static async getRetentionPolicy() {
    return this.request<any>('/organization/retention');
  }

  // Users & Roles
  public static async getUsers() {
    return this.request<{ items: AppUser[]; total: number }>('/users');
  }

  public static async getUser(id: string) {
    return this.request<AppUser>(`/users/${id}`);
  }

  public static async updateUserStatus(id: string, isActive: boolean, reasonForChange: string) {
    return this.request<any>(`/users/${id}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ isActive, reasonForChange }),
    });
  }

  public static async getRoles() {
    return this.request<{ items: any[]; total: number }>('/users/roles');
  }

  public static async getPermissions() {
    return this.request<{ items: any[]; total: number }>('/users/permissions');
  }
}
