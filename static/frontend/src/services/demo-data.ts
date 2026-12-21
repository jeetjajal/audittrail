import {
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

export const DEMO_ORG: OrganizationProfile = {
  id: 'a1b2c3d4-e5f6-7a8b-9c0d-1e2f3a4b5c6d',
  name: 'Apex Cardiac Technologies (Demo)',
  slug: 'apex-cardiac-demo',
  fda_establishment_id: 'FEI-3004829101',
  iso_certifications: [
    { standard: 'ISO 13485:2016', certificateNumber: 'MD-QMS-2026-8841', validUntil: '2028-12-31' },
  ],
  is_active: true,
  created_at: '2026-01-10T09:00:00Z',
  totalDevices: 18,
  totalActiveUsers: 4,
  retentionPolicy: {
    standard: '21 CFR Part 820 / FDA QMSR 2026',
    minimumYears: 10,
    objectLockMode: 'GOVERNANCE',
    storageWormEnabled: false,
  },
};

export const DEMO_USERS: AppUser[] = [
  {
    id: '11111111-1111-4111-8111-111111111111',
    email: 'eleanor.mitchell@apexcardiac.demo',
    full_name: 'Dr. Eleanor Mitchell',
    job_title: 'QA Lead',
    department: 'Quality Assurance',
    is_active: true,
    created_at: '2026-01-10T09:00:00Z',
    roles: [{ id: 'r1', code: 'QA_LEAD', name: 'QA Lead' }],
    permissions: ['*'],
  },
  {
    id: '22222222-2222-4222-8222-222222222222',
    email: 'r.shah@apexcardiac.demo',
    full_name: 'R. Shah',
    job_title: 'Lead Investigator',
    department: 'Manufacturing Quality',
    is_active: true,
    created_at: '2026-01-12T09:00:00Z',
    roles: [{ id: 'r2', code: 'INVESTIGATOR', name: 'Lead Investigator' }],
    permissions: ['incidents:read', 'incidents:write', 'investigations:write'],
  },
  {
    id: '33333333-3333-4333-8333-333333333333',
    email: 'j.carter@apexcardiac.demo',
    full_name: 'J. Carter',
    job_title: 'Process Engineer',
    department: 'Laser Welding Ops',
    is_active: true,
    created_at: '2026-01-15T09:00:00Z',
    roles: [{ id: 'r3', code: 'ENGINEER', name: 'Quality Engineer' }],
    permissions: ['evidence:upload', 'capas:update'],
  },
];

export const DEMO_INCIDENTS: Incident[] = [
  {
    id: 'c1000000-0000-0000-0000-000000000412',
    incident_number: 'INC-2026-0412',
    title: 'Hermetic laser weld porosity on CardioPulse 9000 enclosure',
    description:
      'Automated helium leak screening flagged micro-porosity along seam sector B on Lot L-992A during final hermeticity verification.',
    source: 'PRODUCTION_LINE',
    severity: 'CRITICAL',
    status: 'INVESTIGATING',
    occurrence_date: '2026-12-08T10:15:00Z',
    is_mdr_reportable: true,
    mdr_reportability_rationale: 'Class III implantable pulse generator hermeticity seal integrity risk.',
    patient_impact_level: 'SERIOUS_INJURY_REVERSIBLE',
    rpn_score: 240,
    reported_by_name: 'J. Carter',
    assigned_to_id: '22222222-2222-4222-8222-222222222222',
    assigned_to_name: 'R. Shah',
    created_at: '2026-12-08T10:20:00Z',
    devices: [
      {
        id: 'd1',
        device_id: 'dev-cp9000',
        device_model: 'CardioPulse 9000',
        udi_di: '00849201948210',
        classification: 'CLASS_III',
        lot_number: 'L-992A',
        quantity_affected: 420,
      },
    ],
    quarantineRecords: [
      {
        id: 'q1',
        quarantine_number: 'QHOLD-2026-0412',
        lot_number: 'L-992A',
        quantity_quarantined: 420,
        quarantine_location: 'Cleanroom B • Quarantine Cage 14-C',
        reason: 'Suspect laser weld porosity pending RCA & helium leak re-test',
        status: 'ACTIVE',
        quarantined_by_name: 'J. Carter',
        created_at: '2026-12-08T10:45:00Z',
      },
    ],
    statusHistory: [
      {
        id: 'sh1',
        from_status: 'SUBMITTED',
        to_status: 'CONTAINMENT_ACTIVE',
        reason_for_change: 'Quarantined 420 units from Lot L-992A per SOP-QA-402',
        changed_by_name: 'J. Carter',
        created_at: '2026-12-08T10:50:00Z',
      },
      {
        id: 'sh2',
        from_status: 'CONTAINMENT_ACTIVE',
        to_status: 'INVESTIGATING',
        reason_for_change: 'Assigned to Lead Investigator R. Shah for 5 Whys & Fishbone RCA',
        changed_by_name: 'Dr. Eleanor Mitchell',
        created_at: '2026-12-08T11:30:00Z',
      },
    ],
  },
  {
    id: 'c1000000-0000-0000-0000-000000000409',
    incident_number: 'INC-2026-0409',
    title: 'Telemetry RF carrier frequency drift during pacing interrogation',
    description: 'Benchtop RF spectrum check detected +18 kHz drift outside nominal band on pre-burn-in lot.',
    source: 'SERVICE_REPORT',
    severity: 'MAJOR',
    status: 'RCA_REVIEW',
    occurrence_date: '2026-12-05T14:00:00Z',
    is_mdr_reportable: false,
    patient_impact_level: 'NO_PATIENT_IMPACT',
    rpn_score: 120,
    reported_by_name: 'R. Shah',
    assigned_to_name: 'Dr. Eleanor Mitchell',
    created_at: '2026-12-05T14:15:00Z',
    devices: [
      {
        id: 'd2',
        device_id: 'dev-cp9000',
        device_model: 'CardioPulse 9000',
        udi_di: '00849201948210',
        classification: 'CLASS_III',
        lot_number: 'L-988B',
        quantity_affected: 48,
      },
    ],
  },
  {
    id: 'c1000000-0000-0000-0000-000000000398',
    incident_number: 'INC-2026-0398',
    title: 'EtO sterilization biological indicator incubation log delay',
    description: 'Automated SCADA export lagged by 22 minutes during cycle #442; physical BI strip verified negative.',
    source: 'INTERNAL_AUDIT',
    severity: 'MINOR',
    status: 'CLOSED',
    occurrence_date: '2026-11-28T09:00:00Z',
    is_mdr_reportable: false,
    patient_impact_level: 'NO_PATIENT_IMPACT',
    rpn_score: 36,
    reported_by_name: 'Dr. Eleanor Mitchell',
    assigned_to_name: 'J. Carter',
    created_at: '2026-11-28T09:20:00Z',
    devices: [
      {
        id: 'd3',
        device_id: 'dev-cath',
        device_model: 'NeuroLead Introducer Kit',
        udi_di: '00849201951104',
        classification: 'CLASS_II',
        lot_number: 'L-971C',
        quantity_affected: 120,
      },
    ],
  },
];

export const DEMO_INVESTIGATION: Investigation = {
  id: 'inv-2026-0412',
  incident_id: 'c1000000-0000-0000-0000-000000000412',
  incident_number: 'INC-2026-0412',
  incident_title: 'Hermetic laser weld porosity on CardioPulse 9000 enclosure',
  lead_investigator_name: 'R. Shah',
  methodology: 'HYBRID',
  summary: 'Evaluating laser optical train contamination and argon shielding gas dew-point telemetry from Line W04.',
  containment_actions: '420 units from Lot L-992A quarantined under QHOLD-2026-0412; Welder W04 placed on engineering hold.',
  status: 'IN_PROGRESS',
  started_at: '2026-12-08T11:35:00Z',
  fiveWhys: [
    {
      id: 'w1',
      step_number: 1,
      why_question: 'Why did Lot L-992A fail helium leak screening?',
      answer: 'Weld porosity detected along titanium seam sector B.',
      created_at: '2026-12-08T12:00:00Z',
    },
    {
      id: 'w2',
      step_number: 2,
      why_question: 'Why did weld porosity occur in sector B?',
      answer: 'Laser energy drop of 14% observed in PLC telemetry.',
      evidence_document_id: 'doc-plc-w04',
      created_at: '2026-12-08T12:20:00Z',
    },
    {
      id: 'w3',
      step_number: 3,
      why_question: 'Why did laser energy drop during the weld cycle?',
      answer: 'Protective focus lens contamination caused beam attenuation.',
      created_at: '2026-12-08T12:45:00Z',
    },
  ],
  fishboneNodes: [
    { id: 'fb1', category: 'MACHINE', factor: 'Focus lens spatter buildup past 400-cycle PM limit', is_primary_cause: true },
    { id: 'fb2', category: 'MATERIAL', factor: 'Argon shield gas dew point drift (-42°C vs -55°C spec)', is_primary_cause: false },
    { id: 'fb3', category: 'METHOD', factor: 'SOP-402 PM interval lacks optical power interlock', is_primary_cause: false },
  ],
  rootCauses: [],
};

export const DEMO_CAPAS: CAPA[] = [
  {
    id: 'c2000000-0000-0000-0000-000000000089',
    capa_number: 'CAPA-2026-089',
    title: 'Laser optics preventive maintenance & argon dew-point interlock',
    problem_statement: 'Eliminate hermetic weld porosity caused by lens contamination and shielding gas moisture drift.',
    capa_type: 'CORRECTIVE',
    status: 'IMPLEMENTATION',
    risk_level: 'CRITICAL',
    owner_name: 'R. Shah',
    due_date: '2027-01-15',
    created_at: '2026-12-08T13:00:00Z',
    incident_id: 'c1000000-0000-0000-0000-000000000412',
    incident_number: 'INC-2026-0412',
    actions: [
      {
        id: 'act-1',
        action_number: 1,
        action_type: 'PROCESS_CHANGE',
        description: 'Lot Quarantine & 100% Helium Leak Re-Screen (QHOLD-2026-0412)',
        assignee_name: 'J. Carter',
        due_date: '2026-12-12',
        status: 'COMPLETED',
        completed_at: '2026-12-09T16:00:00Z',
      },
      {
        id: 'act-2',
        action_number: 2,
        action_type: 'DMR_REVISION',
        description: 'Optics Replace, Power Calibration & SOP-402 PM Interlock',
        assignee_name: 'R. Shah',
        due_date: '2026-12-20',
        status: 'IN_PROGRESS',
      },
      {
        id: 'act-4',
        action_number: 4,
        action_type: 'RETRAINING',
        description: '30-Day Effectiveness Check (Leak rate < 0.05%)',
        assignee_name: 'Dr. Eleanor Mitchell',
        due_date: '2027-01-15',
        status: 'PENDING',
      },
    ],
    dependencies: [
      { action_id: 'act-2', depends_on_action_id: 'act-1', action_number: 2, depends_on_action_number: 1 },
      { action_id: 'act-4', depends_on_action_id: 'act-2', action_number: 4, depends_on_action_number: 2 },
    ],
    effectivenessReviews: [
      {
        id: 'eff-1',
        review_period_days: 30,
        acceptance_criteria: 'Leak rate less than 0.05% across 2,000 consecutive units',
        scheduled_date: '2027-01-15',
        evidence_summary: 'Pending completion of Task T-02 optics calibration.',
      },
    ],
  },
  {
    id: 'c2000000-0000-0000-0000-000000000086',
    capa_number: 'CAPA-2026-086',
    title: 'RF Oscillator thermal compensation calibration update',
    problem_statement: 'Prevent +18 kHz telemetry carrier drift under 45°C burn-in stress.',
    capa_type: 'PREVENTIVE',
    status: 'EFFECTIVENESS_REVIEW',
    risk_level: 'HIGH',
    owner_name: 'Dr. Eleanor Mitchell',
    due_date: '2026-12-28',
    created_at: '2026-12-01T10:00:00Z',
    incident_number: 'INC-2026-0409',
  },
];

export const DEMO_DOCUMENTS: ControlledDocument[] = [
  {
    id: 'doc-sop-402',
    document_code: 'SOP-402',
    title: 'SOP-402_WelderPM.pdf',
    classification: 'SOP',
    current_version_number: 4,
    active_file_name: 'SOP-402_WelderPM.pdf',
    active_sha256: '9e4f8b2c1d0a7f6e5d4c3b2a1908f7e6d5c4b3a29182736455647382910abc1a',
    active_mime_type: 'application/pdf',
    active_file_size_bytes: 1842200,
    is_locked: false,
    created_at: '2026-12-08T11:00:00Z',
    versions: [
      {
        id: 'dv1',
        version_number: 4,
        file_name: 'SOP-402_WelderPM.pdf',
        storage_s3_uri: 's3://audittrail-evidence/SOP-402_WelderPM.pdf',
        sha256_checksum: '9e4f8b2c1d0a7f6e5d4c3b2a1908f7e6d5c4b3a29182736455647382910abc1a',
        mime_type: 'application/pdf',
        file_size_bytes: 1842200,
        virus_scan_status: 'CLEAN',
        retention_expiration_date: '2036-12-08',
        uploaded_by_name: 'J. Carter',
        created_at: '2026-12-08T11:00:00Z',
      },
    ],
    attachments: [
      { id: 'att1', entity_type: 'CAPA', entity_id: 'c2000000-0000-0000-0000-000000000089', created_at: '2026-12-08T11:05:00Z' },
    ],
  },
  {
    id: 'doc-plc-w04',
    document_code: 'EVD-2026-0412',
    title: 'PLC_Telemetry_W04.csv',
    classification: 'EVIDENCE',
    current_version_number: 1,
    active_file_name: 'PLC_Telemetry_W04.csv',
    active_sha256: 'c7614a09e2f31d8b5a6c7d8e9f0123456789abcdef0123456789abcdef018e2f',
    active_mime_type: 'text/csv',
    active_file_size_bytes: 428910,
    is_locked: false,
    created_at: '2026-12-08T12:15:00Z',
    versions: [
      {
        id: 'dv2',
        version_number: 1,
        file_name: 'PLC_Telemetry_W04.csv',
        storage_s3_uri: 's3://audittrail-evidence/PLC_Telemetry_W04.csv',
        sha256_checksum: 'c7614a09e2f31d8b5a6c7d8e9f0123456789abcdef0123456789abcdef018e2f',
        mime_type: 'text/csv',
        file_size_bytes: 428910,
        virus_scan_status: 'CLEAN',
        retention_expiration_date: '2036-12-08',
        uploaded_by_name: 'R. Shah',
        created_at: '2026-12-08T12:15:00Z',
      },
    ],
    attachments: [
      { id: 'att2', entity_type: 'INCIDENT', entity_id: 'c1000000-0000-0000-0000-000000000412', created_at: '2026-12-08T12:16:00Z' },
    ],
  },
  {
    id: 'doc-cal-cert',
    document_code: 'VAL-2026-021',
    title: 'Calibration_Cert.pdf',
    classification: 'VALIDATION_REPORT',
    current_version_number: 2,
    active_file_name: 'Calibration_Cert.pdf',
    active_sha256: '420d9f8e7c6b5a4938271605f4e3d2c1b0a9f8e7d6c5b4a39281706f5e4d3c99',
    active_mime_type: 'application/pdf',
    active_file_size_bytes: 912040,
    is_locked: false,
    created_at: '2026-12-04T09:30:00Z',
  },
];

export const DEMO_APPROVALS: ApprovalStep[] = [
  {
    step_id: 'step-capa-089',
    step_order: 1,
    step_name: 'CAPA-2026-089 Action Plan Sign-Off',
    step_status: 'PENDING',
    workflow_id: 'wf-089',
    entity_type: 'CAPA',
    entity_id: 'c2000000-0000-0000-0000-000000000089',
    workflow_type: 'CAPA_CLOSURE',
    workflow_created_at: '2026-12-09T09:00:00Z',
    required_role_name: 'QA Lead',
  },
  {
    step_id: 'step-sop-402',
    step_order: 1,
    step_name: 'SOP-402 Revision 4.2 Approval',
    step_status: 'PENDING',
    workflow_id: 'wf-402',
    entity_type: 'INVESTIGATION',
    entity_id: 'inv-2026-0412',
    workflow_type: 'INVESTIGATION_SIGN_OFF',
    workflow_created_at: '2026-12-09T11:15:00Z',
    required_role_name: 'QA Lead',
  },
  {
    step_id: 'step-eff-086',
    step_order: 2,
    step_name: 'CAPA-2026-086 Effectiveness Verification',
    step_status: 'PENDING',
    workflow_id: 'wf-086',
    entity_type: 'CAPA',
    entity_id: 'c2000000-0000-0000-0000-000000000086',
    workflow_type: 'EFFECTIVENESS_APPROVAL',
    workflow_created_at: '2026-12-08T16:40:00Z',
    required_role_name: 'QA Lead',
  },
];

export const DEMO_AUDIT_EVENTS: AuditEvent[] = [
  {
    id: 'ae-48291',
    sequence_number: 48291,
    entity_name: 'electronic_signatures',
    entity_id: 'doc-sop-402',
    action: 'PART11_SIGN_APPRV',
    actor_id: '11111111-1111-4111-8111-111111111111',
    actor_name: 'Dr. Eleanor Mitchell',
    reason_for_change: 'Approved SOP-402 optical maintenance checklist update',
    previous_event_hash: 'c7614a09e2f31d8b5a6c7d8e9f0123456789abcdef0123456789abcdef018e2f',
    event_hash: '9e4f8b2c1d0a7f6e5d4c3b2a1908f7e6d5c4b3a29182736455647382910abc1a',
    before_state: { status: 'PENDING' },
    after_state: { status: 'APPROVED', meaning: 'APPROVED' },
    created_at: '2026-12-09T14:22:00Z',
  },
  {
    id: 'ae-48290',
    sequence_number: 48290,
    entity_name: 'documents',
    entity_id: 'doc-sop-402',
    action: 'EVIDENCE_UPLOAD',
    actor_id: '33333333-3333-4333-8333-333333333333',
    actor_name: 'J. Carter',
    reason_for_change: 'Uploaded controlled document SOP-402_WelderPM.pdf (v4)',
    previous_event_hash: '420d9f8e7c6b5a4938271605f4e3d2c1b0a9f8e7d6c5b4a39281706f5e4d3c99',
    event_hash: 'c7614a09e2f31d8b5a6c7d8e9f0123456789abcdef0123456789abcdef018e2f',
    after_state: { fileName: 'SOP-402_WelderPM.pdf', version: 4 },
    created_at: '2026-12-09T11:05:00Z',
  },
  {
    id: 'ae-48289',
    sequence_number: 48289,
    entity_name: 'capas',
    entity_id: 'c2000000-0000-0000-0000-000000000089',
    action: 'CAPA_UPDATE',
    actor_id: '22222222-2222-4222-8222-222222222222',
    actor_name: 'R. Shah',
    reason_for_change: 'Updated CAPA-2026-089 Task T-02 optics calibration progress',
    previous_event_hash: '1f9d7e6c5b4a39281706f5e4d3c2b1a09f8e7d6c5b4a39281706f5e4d3c2b177',
    event_hash: '420d9f8e7c6b5a4938271605f4e3d2c1b0a9f8e7d6c5b4a39281706f5e4d3c99',
    after_state: { capaNumber: 'CAPA-2026-089', status: 'IMPLEMENTATION' },
    created_at: '2026-12-08T17:10:00Z',
  },
  {
    id: 'ae-48288',
    sequence_number: 48288,
    entity_name: 'investigations',
    entity_id: 'c1000000-0000-0000-0000-000000000412',
    action: 'RCA_UPDATE',
    actor_id: '22222222-2222-4222-8222-222222222222',
    actor_name: 'R. Shah',
    reason_for_change: 'Recorded 5-Whys Step 3 lens contamination finding for INC-2026-0412',
    previous_event_hash: '0000000000000000000000000000000000000000000000000000000000000000',
    event_hash: '1f9d7e6c5b4a39281706f5e4d3c2b1a09f8e7d6c5b4a39281706f5e4d3c2b177',
    after_state: { stepNumber: 3, incident: 'INC-2026-0412' },
    created_at: '2026-12-08T12:45:00Z',
  },
  {
    id: 'ae-48287',
    sequence_number: 48287,
    entity_name: 'documents',
    entity_id: 'doc-plc-w04',
    action: 'EVIDENCE_UPLOAD',
    actor_id: '22222222-2222-4222-8222-222222222222',
    actor_name: 'R. Shah',
    reason_for_change: 'Uploaded PLC_Telemetry_W04.csv (v1) for INC-2026-0412',
    previous_event_hash: '0000000000000000000000000000000000000000000000000000000000000000',
    event_hash: 'c7614a09e2f31d8b5a6c7d8e9f0123456789abcdef0123456789abcdef018e2f',
    after_state: { fileName: 'PLC_Telemetry_W04.csv', version: 1 },
    created_at: '2026-12-08T12:15:00Z',
  },
  {
    id: 'ae-48286',
    sequence_number: 48286,
    entity_name: 'documents',
    entity_id: 'doc-cal-cert',
    action: 'EVIDENCE_UPLOAD',
    actor_id: '33333333-3333-4333-8333-333333333333',
    actor_name: 'J. Carter',
    reason_for_change: 'Uploaded Calibration_Cert.pdf (v2)',
    previous_event_hash: '0000000000000000000000000000000000000000000000000000000000000000',
    event_hash: '420d9f8e7c6b5a4938271605f4e3d2c1b0a9f8e7d6c5b4a39281706f5e4d3c99',
    after_state: { fileName: 'Calibration_Cert.pdf', version: 2 },
    created_at: '2026-12-04T09:30:00Z',
  },
];

export const DEMO_ANALYTICS: AnalyticsOverview = {
  incidents: {
    total: 14,
    critical: 3,
    major: 6,
    minor: 5,
    open: 8,
    investigating: 4,
    closed: 2,
    mdrReportable: 3,
  },
  capas: {
    total: 9,
    open: 3,
    inProgress: 5,
    closed: 1,
    highRisk: 4,
    overdue: 0,
    effectivenessRatePercent: 96,
  },
  investigations: {
    total: 6,
    active: 4,
    completed: 2,
  },
  monthlyTrends: [
    { month: '2026-07', incidentCount: 4, criticalCount: 1 },
    { month: '2026-08', incidentCount: 6, criticalCount: 1 },
    { month: '2026-09', incidentCount: 5, criticalCount: 0 },
    { month: '2026-10', incidentCount: 8, criticalCount: 2 },
    { month: '2026-11', incidentCount: 7, criticalCount: 1 },
    { month: '2026-12', incidentCount: 14, criticalCount: 3 },
  ],
  queryPeriod: { startDate: null, endDate: null },
};

const demoOrg: OrganizationProfile = {
  ...DEMO_ORG,
  iso_certifications: [...(DEMO_ORG.iso_certifications || [])],
};
const demoUsers = [...DEMO_USERS];
const demoIncidents = [...DEMO_INCIDENTS];
const demoCapas = [...DEMO_CAPAS];
const demoApprovals = [...DEMO_APPROVALS];
const demoAudit = [...DEMO_AUDIT_EVENTS];
const demoDocs = [...DEMO_DOCUMENTS];
const demoReports: Array<{
  id: string;
  report_number: string;
  title: string;
  report_type: string;
  status: string;
  generated_by_name: string;
  created_at: string;
}> = [
  {
    id: 'rep-1',
    report_number: 'RPT-2026-0014',
    title: 'Q4 FDA QMSR Readiness Assessment',
    report_type: 'INSPECTION_READINESS_PACKAGE',
    status: 'SEALED',
    generated_by_name: 'Dr. Eleanor Mitchell',
    created_at: '2026-12-09T10:00:00Z',
  },
];
const demoInvestigation: Investigation = {
  ...DEMO_INVESTIGATION,
  fiveWhys: [...(DEMO_INVESTIGATION.fiveWhys || [])],
  fishboneNodes: [...(DEMO_INVESTIGATION.fishboneNodes || [])],
  rootCauses: [...(DEMO_INVESTIGATION.rootCauses || [])],
};

function appendDemoAudit(entityName: string, entityId: string, action: string, reason: string) {
  const prev = demoAudit[0];
  const nextSeq = (prev?.sequence_number || 48291) + 1;
  demoAudit.unshift({
    id: `ae-${Date.now()}`,
    sequence_number: nextSeq,
    entity_name: entityName,
    entity_id: entityId,
    action,
    actor_name: 'Dr. Eleanor Mitchell',
    actor_email: 'eleanor.mitchell@apexcardiac.demo',
    reason_for_change: reason,
    previous_event_hash: prev?.event_hash || '7f9a3d1c8b02e4a56f91c20b88d17e3a',
    event_hash: `${nextSeq.toString(16).padStart(8, '0')}e94878a580423010c2ec49bdbeb119eecab3871b`,
    created_at: new Date().toISOString(),
  });
}

export async function handleDemoApiRequest<T>(endpoint: string, options: RequestInit = {}): Promise<T> {
  const method = (options.method || 'GET').toUpperCase();
  const [path, queryString = ''] = endpoint.split('?');
  const queryParams = new URLSearchParams(queryString);
  const body = options.body && typeof options.body === 'string' ? JSON.parse(options.body) : {};

  if (path === '/organization' && method === 'PUT') {
    if (body.name) demoOrg.name = body.name;
    if (body.fdaEstablishmentId !== undefined) demoOrg.fda_establishment_id = body.fdaEstablishmentId;
    if (Array.isArray(body.isoCertifications)) demoOrg.iso_certifications = body.isoCertifications;
    appendDemoAudit('organizations', demoOrg.id, 'ORGANIZATION_UPDATED', 'Updated organization regulatory profile');
    return demoOrg as unknown as T;
  }
  if (path === '/organization') return demoOrg as unknown as T;
  if (path === '/organization/retention') return demoOrg.retentionPolicy as unknown as T;
  if (path === '/health/database') {
    return {
      status: 'UP',
      database: 'CONNECTED',
      databaseName: 'audittrail_demo',
      applicationRole: 'audittrail_app',
      postgresVersion: 'PostgreSQL 18.6',
      totalTables: 44,
      rlsEnforcedTables: 42,
      latencyMs: 3,
    } as unknown as T;
  }

  if (path === '/users') return { items: demoUsers, total: demoUsers.length } as unknown as T;
  if (path === '/users/roles') {
    return {
      items: [
        { id: 'r1', code: 'QA_LEAD', name: 'QA Lead', description: '21 CFR Part 11 Final Approval Authority', assigned_users_count: 1 },
        { id: 'r2', code: 'INVESTIGATOR', name: 'Lead Investigator', description: 'RCA & CAPA Ownership', assigned_users_count: 1 },
        { id: 'r3', code: 'ENGINEER', name: 'Quality Engineer', description: 'Containment & Evidence Upload', assigned_users_count: 1 },
      ],
      total: 3,
    } as unknown as T;
  }
  if (path === '/users/permissions') {
    return {
      items: [
        { code: 'incidents:write', description: 'Create & transition quality incidents' },
        { code: 'investigations:write', description: 'Perform RCA & review AI suggestions' },
        { code: 'capas:write', description: 'Manage CAPA workflows & effectiveness' },
        { code: 'signatures:execute', description: 'Execute 21 CFR Part 11 electronic signatures' },
      ],
      total: 4,
    } as unknown as T;
  }
  if (path.startsWith('/users/') && path.endsWith('/status') && method === 'PATCH') {
    const id = path.split('/')[2];
    const target = demoUsers.find((u) => u.id === id);
    if (target) {
      target.is_active = Boolean(body.isActive);
      appendDemoAudit('users', target.id, target.is_active ? 'USER_ACTIVATED' : 'USER_DEACTIVATED', body.reasonForChange || 'Status updated');
      return target as unknown as T;
    }
    return {} as T;
  }
  if (path.startsWith('/users/')) {
    const id = path.split('/')[2];
    const user = demoUsers.find((u) => u.id === id) || demoUsers[0];
    return user as unknown as T;
  }

  if (path === '/analytics/overview') return DEMO_ANALYTICS as unknown as T;
  if (path === '/analytics/reports' && method === 'GET') {
    return { items: demoReports, total: demoReports.length } as unknown as T;
  }
  if (path === '/analytics/reports/generate' && method === 'POST') {
    const rep = {
      id: `rep-${Date.now()}`,
      report_number: `RPT-2026-00${15 + demoReports.length}`,
      title: body.title || 'Compiled Regulatory Dossier',
      report_type: body.reportType || 'INSPECTION_READINESS_PACKAGE',
      status: 'SEALED',
      generated_by_name: 'Dr. Eleanor Mitchell',
      created_at: new Date().toISOString(),
    };
    demoReports.unshift(rep);
    appendDemoAudit('reports', rep.id, 'REPORT_GENERATED', `Compiled ${rep.report_number}`);
    return rep as unknown as T;
  }

  if (path === '/incidents' && method === 'GET') {
    return { items: demoIncidents, total: demoIncidents.length } as unknown as T;
  }
  if (path === '/incidents' && method === 'POST') {
    const newInc: Incident = {
      id: `c1000000-0000-0000-0000-${Date.now().toString().slice(-12)}`,
      incident_number: `INC-2026-0${413 + demoIncidents.length}`,
      title: body.title || 'New Demo Incident',
      description: body.description || '',
      source: body.source || 'PRODUCTION_LINE',
      severity: body.severity || 'MAJOR',
      status: 'SUBMITTED',
      occurrence_date: body.occurrenceDate || new Date().toISOString(),
      is_mdr_reportable: Boolean(body.isMdrReportable),
      mdr_reportability_rationale: body.mdrRationale,
      patient_impact_level: body.patientImpactLevel || 'NO_PATIENT_IMPACT',
      rpn_score: body.rpnScore,
      reported_by_name: 'Dr. Eleanor Mitchell',
      created_at: new Date().toISOString(),
    };
    demoIncidents.unshift(newInc);
    appendDemoAudit('incidents', newInc.id, 'INCIDENT_CREATED', `Created ${newInc.incident_number}`);
    return { incidentId: newInc.id, incidentNumber: newInc.incident_number, title: newInc.title, severity: newInc.severity, status: newInc.status } as unknown as T;
  }
  if (path.startsWith('/incidents/') && path.endsWith('/assign') && method === 'POST') {
    const id = path.split('/')[2];
    const inc = demoIncidents.find((i) => i.id === id);
    const assignee = demoUsers.find((u) => u.id === body.assignedToUserId) || demoUsers[0];
    if (inc) {
      inc.assigned_to_id = assignee.id;
      inc.assigned_to_name = assignee.full_name;
      appendDemoAudit('incidents', inc.id, 'INCIDENT_ASSIGNED', body.notes || `Assigned to ${assignee.full_name}`);
    }
    return { id, incident_number: inc?.incident_number, assigned_to_id: assignee.id, assignee } as unknown as T;
  }
  if (path.startsWith('/incidents/') && path.endsWith('/transition') && method === 'POST') {
    const id = path.split('/')[2];
    const inc = demoIncidents.find((i) => i.id === id);
    if (inc) {
      const prevStatus = inc.status;
      inc.status = body.toStatus || inc.status;
      if (inc.status === 'CLOSED') inc.closed_at = new Date().toISOString();
      inc.statusHistory = [
        ...(inc.statusHistory || []),
        {
          id: `sh-${Date.now()}`,
          from_status: prevStatus,
          to_status: inc.status,
          reason_for_change: body.reasonForChange || 'Lifecycle transition',
          changed_by_name: 'Dr. Eleanor Mitchell',
          created_at: new Date().toISOString(),
        },
      ];
      appendDemoAudit('incidents', inc.id, 'INCIDENT_TRANSITIONED', `${prevStatus} -> ${inc.status}: ${body.reasonForChange || ''}`);
    }
    return { id, incident_number: inc?.incident_number, status: inc?.status, closed_at: inc?.closed_at } as unknown as T;
  }
  if (path.startsWith('/incidents/') && path.endsWith('/investigations') && method === 'POST') {
    const id = path.split('/')[2];
    const created: Investigation = {
      ...demoInvestigation,
      id: `inv-${Date.now()}`,
      incident_id: id,
      methodology: body.methodology || 'FIVE_WHYS_AND_FISHBONE',
      summary: body.summary || 'Initiated quality investigation.',
      containment_actions: body.containmentActions,
      status: 'IN_PROGRESS',
    };
    appendDemoAudit('investigations', created.id, 'INVESTIGATION_STARTED', `Started investigation for incident ${id}`);
    return created as unknown as T;
  }
  if (path.startsWith('/incidents/') && path.endsWith('/evidence')) {
    return {
      items: demoDocs.slice(0, 2).map((d) => ({
        document_id: d.id,
        document_code: d.document_code,
        title: d.title,
        file_name: d.active_file_name,
        version_number: d.current_version_number,
        sha256_checksum: d.active_sha256,
        virus_scan_status: 'CLEAN',
      })),
    } as unknown as T;
  }
  if (path.startsWith('/incidents/') && method === 'GET') {
    const id = path.split('/')[2];
    const found = demoIncidents.find((i) => i.id === id) || demoIncidents[0];
    return { ...found, investigations: [demoInvestigation] } as unknown as T;
  }

  if (path.startsWith('/investigations/') && path.endsWith('/five-whys') && method === 'POST') {
    const step = {
      id: `w-${Date.now()}`,
      step_number: body.stepNumber || (demoInvestigation.fiveWhys?.length || 0) + 1,
      why_question: body.whyQuestion,
      answer: body.answer,
      evidence_document_id: body.evidenceDocumentId,
      created_at: new Date().toISOString(),
    };
    demoInvestigation.fiveWhys?.push(step);
    return step as unknown as T;
  }
  if (path.startsWith('/investigations/') && path.endsWith('/fishbone') && method === 'POST') {
    const node = {
      id: `fb-${Date.now()}`,
      category: body.category,
      factor: body.factor,
      is_primary_cause: Boolean(body.isPrimaryCause),
    };
    demoInvestigation.fishboneNodes?.push(node);
    return node as unknown as T;
  }
  if (path.startsWith('/investigations/') && path.endsWith('/root-causes') && method === 'POST') {
    const rc = {
      id: `rc-${Date.now()}`,
      statement: body.statement,
      category: body.category || 'PROCESS_EQUIPMENT',
      verification_method: body.verificationMethod || 'Investigator review',
      is_verified: true,
      verified_by_name: 'Dr. Eleanor Mitchell',
      verified_at: new Date().toISOString(),
    };
    demoInvestigation.rootCauses?.push(rc);
    appendDemoAudit('investigations', demoInvestigation.id, 'ROOT_CAUSE_VERIFIED', rc.statement);
    return rc as unknown as T;
  }
  if (path.startsWith('/investigations/') && method === 'GET') {
    return demoInvestigation as unknown as T;
  }

  if (path === '/capas' && method === 'GET') {
    return { items: demoCapas, total: demoCapas.length } as unknown as T;
  }
  if (path === '/capas' && method === 'POST') {
    const newCapa: CAPA = {
      id: `cap-${Date.now()}`,
      capa_number: `CAPA-2026-0${90 + demoCapas.length}`,
      title: body.title || 'New CAPA Action Plan',
      problem_statement: body.problemStatement || '',
      capa_type: body.capaType || 'CORRECTIVE',
      status: 'OPEN',
      risk_level: body.riskLevel || 'HIGH',
      owner_name: 'Dr. Eleanor Mitchell',
      due_date: body.dueDate || new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10),
      created_at: new Date().toISOString(),
      incident_id: body.incidentId,
      actions: [],
      dependencies: [],
      effectivenessReviews: [],
    };
    demoCapas.unshift(newCapa);
    appendDemoAudit('capas', newCapa.id, 'CAPA_CREATED', `Initiated ${newCapa.capa_number}`);
    return { id: newCapa.id, capa_number: newCapa.capa_number, status: newCapa.status } as unknown as T;
  }
  if (path.startsWith('/capas/actions/') && method === 'PATCH') {
    const actionId = path.split('/')[3];
    for (const c of demoCapas) {
      const act = c.actions?.find((a) => a.id === actionId);
      if (act && body.status) {
        act.status = body.status;
        if (body.completionNotes) act.completion_notes = body.completionNotes;
        appendDemoAudit('capa_actions', actionId, 'CAPA_ACTION_UPDATED', `Action transitioned to ${act.status}`);
        return act as unknown as T;
      }
    }
    return {} as T;
  }
  if (path.startsWith('/capas/') && path.endsWith('/actions') && method === 'POST') {
    const capaId = path.split('/')[2];
    const capa = demoCapas.find((c) => c.id === capaId) || demoCapas[0];
    const assignee = demoUsers.find((u) => u.id === body.assigneeId) || demoUsers[0];
    const newActionId = `act-${Date.now()}`;
    const newAct = {
      id: newActionId,
      action_number: body.actionNumber || (capa.actions?.length || 0) + 1,
      action_type: body.actionType || 'PROCESS_CHANGE',
      description: body.description || 'CAPA Task',
      assignee_id: assignee.id,
      assignee_name: assignee.full_name,
      due_date: body.dueDate || new Date().toISOString().slice(0, 10),
      status: 'PENDING' as const,
    };
    capa.actions = [...(capa.actions || []), newAct];
    if (Array.isArray(body.dependsOnActionIds)) {
      const deps = body.dependsOnActionIds.map((depId: string) => {
        const depAct = capa.actions?.find((a) => a.id === depId);
        return {
          action_id: newActionId,
          depends_on_action_id: depId,
          action_number: newAct.action_number,
          depends_on_action_number: depAct?.action_number || 1,
        };
      });
      capa.dependencies = [...(capa.dependencies || []), ...deps];
    }
    return { actionId: newActionId, status: newAct.status } as unknown as T;
  }
  if (path.startsWith('/capas/') && path.endsWith('/effectiveness-review') && method === 'POST') {
    const capaId = path.split('/')[2];
    const capa = demoCapas.find((c) => c.id === capaId) || demoCapas[0];
    const rev = {
      id: `eff-${Date.now()}`,
      review_period_days: body.reviewPeriodDays || 30,
      acceptance_criteria: body.acceptanceCriteria || 'Zero recurrence across 3 consecutive lots',
      scheduled_date: body.scheduledDate || new Date().toISOString().slice(0, 10),
      evaluated_at: new Date().toISOString(),
      evaluator_name: 'Dr. Eleanor Mitchell',
      is_effective: body.isEffective ?? true,
      evidence_summary: body.evidenceSummary,
      unsuccessful_action_plan: body.unsuccessfulActionPlan,
    };
    capa.effectivenessReviews = [...(capa.effectivenessReviews || []), rev];
    appendDemoAudit('capas', capa.id, 'EFFECTIVENESS_EVALUATED', `Effectiveness=${String(rev.is_effective)}`);
    return rev as unknown as T;
  }
  if (path.startsWith('/capas/') && path.endsWith('/close') && method === 'POST') {
    const capaId = path.split('/')[2];
    const capa = demoCapas.find((c) => c.id === capaId) || demoCapas[0];
    capa.status = 'CLOSED';
    capa.closed_at = new Date().toISOString();
    appendDemoAudit('capas', capa.id, 'CAPA_CLOSED', `Closed ${capa.capa_number}`);
    return { capaId: capa.id, status: 'CLOSED', message: `${capa.capa_number} closed.` } as unknown as T;
  }
  if (path.startsWith('/capas/') && method === 'GET') {
    const id = path.split('/')[2];
    return (demoCapas.find((c) => c.id === id) || demoCapas[0]) as unknown as T;
  }

  if (path === '/approvals/pending') {
    return { items: demoApprovals, total: demoApprovals.length } as unknown as T;
  }
  if (path === '/approvals' && method === 'POST') {
    const wfId = `wf-${Date.now()}`;
    const firstStep = body.steps?.[0] || { stepOrder: 1, stepName: 'QA Approval Sign-Off' };
    demoApprovals.unshift({
      step_id: `step-${Date.now()}`,
      step_order: firstStep.stepOrder || 1,
      step_name: firstStep.stepName || 'QA Approval Sign-Off',
      step_status: 'PENDING',
      workflow_id: wfId,
      entity_type: body.entityType || 'CAPA',
      entity_id: body.entityId || demoCapas[0]?.id || 'cap-1',
      workflow_type: body.workflowType || 'CAPA_CLOSURE',
      workflow_created_at: new Date().toISOString(),
      required_role_name: 'QA Lead',
    });
    return { id: wfId, status: 'PENDING' } as unknown as T;
  }
  if (path === '/signatures/challenges' && method === 'POST') {
    return {
      challengeId: `chg-${Date.now()}`,
      challengeToken: 'demo-part11-challenge-token',
      approvalStepId: body.approvalStepId,
      targetEntityType: 'CAPA',
      targetEntityId: 'CAPA-2026-089',
      meaningOfSignature: body.meaningOfSignature || 'APPROVED',
      reauthMechanism: body.reauthMechanism || 'PASSWORD_STEP_UP',
      recordDigestSha256: '4b92e1a0c7f38291d4a605e8b71c320f9e41d8c520a3f974b68c2e10a593d7f2',
      expiresAt: new Date(Date.now() + 300000).toISOString(),
      maxAttempts: 3,
    } as unknown as T;
  }
  if (path.startsWith('/approvals/') && path.endsWith('/approve') && method === 'POST') {
    const stepId = decodeURIComponent(path.split('/')[2]);
    const idx = demoApprovals.findIndex((s) => s.step_id === stepId);
    const removed = idx >= 0 ? demoApprovals.splice(idx, 1)[0] : undefined;
    appendDemoAudit('electronic_signatures', removed?.entity_id || stepId, 'PART11_SIGNATURE_RECORDED', `${body.meaningOfSignature || 'APPROVED'}: ${body.notes || 'Verified'}`);
    return {
      signatureId: `sig-${Date.now()}`,
      signerName: 'Dr. Eleanor Mitchell',
      meaning: body.meaningOfSignature || 'APPROVED',
      signedAt: new Date().toISOString(),
      manifestHash: '9e4f8b2c1d0a7f6e5d4c3b2a1908f7e6',
      recordDigestSha256: '4b92e1a0c7f38291d4a605e8b71c320f',
      reauthChallengeId: body.challengeId || 'chg-demo',
      stepStatus: 'COMPLETED',
      workflowStatus: 'APPROVED',
    } as unknown as T;
  }
  if (path.startsWith('/approvals/') && path.endsWith('/reject') && method === 'POST') {
    const stepId = decodeURIComponent(path.split('/')[2]);
    const idx = demoApprovals.findIndex((s) => s.step_id === stepId);
    const removed = idx >= 0 ? demoApprovals.splice(idx, 1)[0] : undefined;
    appendDemoAudit('approval_workflows', removed?.entity_id || stepId, 'APPROVAL_REJECTED', body.rejectionReason || 'Rejected');
    return { stepId, status: 'REJECTED', rejectionReason: body.rejectionReason || '' } as unknown as T;
  }

  if (path === '/audit/events') {
    const entityFilter = queryParams.get('entityName');
    const events = entityFilter ? demoAudit.filter((e) => e.entity_name === entityFilter) : demoAudit;
    return { events, total: events.length } as unknown as T;
  }
  if (path === '/audit/verify') {
    return { isValid: true, totalEventsVerified: 48291 + Math.max(0, demoAudit.length - DEMO_AUDIT_EVENTS.length) } as unknown as T;
  }

  if (path === '/documents/presign-upload' && method === 'POST') {
    const s3Key = `demo-evidence/${Date.now()}-${body.fileName || 'artifact.pdf'}`;
    return {
      uploadUrl: 'https://demo-worm-storage.invalid/presigned',
      s3Uri: `s3://audittrail-worm-demo/${s3Key}`,
      s3Key,
      bucket: 'audittrail-worm-demo',
      expiresInSeconds: 300,
      objectLockEnabled: true,
      objectLockMode: 'GOVERNANCE',
      maxFileSizeBytes: 52428800,
      isMock: true,
    } as unknown as T;
  }
  if (path === '/documents' && method === 'POST') {
    const doc: ControlledDocument = {
      id: `doc-${Date.now()}`,
      document_code: body.documentCode || `EVD-2026-0${demoDocs.length + 1}`,
      title: body.title || body.fileName || 'Controlled Evidence',
      classification: body.classification || 'EVIDENCE',
      current_version_number: 1,
      active_file_name: body.fileName || 'evidence.pdf',
      active_sha256: body.sha256Checksum || 'a1b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef0123456789abcdef0',
      active_mime_type: body.mimeType || 'application/pdf',
      active_s3_uri: body.storageS3Uri || 's3://audittrail-worm-demo/evidence.pdf',
      active_file_size_bytes: body.fileSizeBytes || 20480,
      is_locked: true,
      created_at: new Date().toISOString(),
    };
    demoDocs.unshift(doc);
    appendDemoAudit('documents', doc.id, 'DOCUMENT_REGISTERED', `Registered ${doc.document_code}`);
    return { ...doc, integrityVerified: true } as unknown as T;
  }
  if (path.startsWith('/documents/') && path.endsWith('/versions') && method === 'POST') {
    const id = path.split('/')[2];
    const doc = demoDocs.find((d) => d.id === id);
    if (doc) {
      doc.current_version_number += 1;
      doc.active_file_name = body.fileName || doc.active_file_name;
      if (body.sha256Checksum) doc.active_sha256 = body.sha256Checksum;
      appendDemoAudit('documents', doc.id, 'DOCUMENT_VERSION_ADDED', body.reasonForChange || `v${doc.current_version_number}`);
    }
    return doc as unknown as T;
  }
  if (path.startsWith('/documents/') && path.endsWith('/verify')) {
    const doc = demoDocs.find((d) => d.id === path.split('/')[2]) || demoDocs[0];
    return { verified: true, documentId: doc.id, documentCode: doc.document_code, sha256Checksum: doc.active_sha256, fileSizeBytes: doc.active_file_size_bytes || 1842200, verifiedAt: new Date().toISOString(), isMock: true } as unknown as T;
  }
  if (path.startsWith('/documents/') && path.endsWith('/download-url')) {
    const doc = demoDocs.find((d) => d.id === path.split('/')[2]) || demoDocs[0];
    return { documentId: doc.id, documentCode: doc.document_code, title: doc.title, fileName: doc.active_file_name, mimeType: doc.active_mime_type, fileSizeBytes: doc.active_file_size_bytes || 1024, sha256Checksum: doc.active_sha256, isLocked: doc.is_locked, downloadUrl: '#', s3Key: doc.active_file_name, expiresInSeconds: 300, isMock: true } as unknown as T;
  }
  if (path.startsWith('/documents/')) {
    const id = path.split('/')[2];
    return (demoDocs.find((d) => d.id === id) || demoDocs[0]) as unknown as T;
  }

  if (path === '/ai/incident-analysis') {
    return {
      analysisId: 'ai-demo-1',
      suggestionId: 'sug-demo-412',
      modelName: 'gemini-1.5-pro-002',
      modelConfidence: 0.91,
      generatedAt: new Date().toISOString(),
      analysis: { aiGenerated: true },
      suggestion: {
        id: 'sug-demo-412',
        suggestion_type: 'ROOT_CAUSE_HYPOTHESIS',
        structured_content: {
          statement: 'Argon gas dew point drift could be a contributing factor to laser energy instability and weld porosity.',
          category: 'MATERIAL_SUPPLIER',
          confidenceScore: 0.91,
          rationale: 'Correlated with PLC_Telemetry_W04.csv beam power drop and shield gas moisture readings.',
        },
        human_review_status: 'PENDING_REVIEW',
        created_at: new Date().toISOString(),
      },
    } as unknown as T;
  }
  if (path === '/ai/investigation-summary') {
    return {
      investigationId: body.investigationId,
      aiGenerated: true,
      modelName: 'gemini-1.5-pro-002',
      summary: {
        executiveNarrative:
          'Containment of 420 units from Lot L-992A completed per SOP-QA-402. Root cause telemetry correlates weld porosity with shield gas moisture drift; CAPA-2026-089 remediation tasks initiated.',
        keyFindings: ['Lot L-992A quarantined at 100% containment', 'Shield gas dew point drift isolated via 5-Whys'],
        regulatoryConsideration: '21 CFR Part 803 MDR assessment and ISO 13485 Clause 8.5.2 corrective action verification active.',
      },
    } as unknown as T;
  }
  if (path === '/ai/root-cause-suggestions') {
    return {
      incidentId: body.incidentId,
      investigationId: body.investigationId,
      aiGenerated: true,
      modelName: 'gemini-1.5-pro-002',
      humanReviewRequired: true,
      suggestions: [
        {
          statement: 'Argon shield gas moisture contamination exceeding -65°C dew point limit.',
          category: 'MATERIAL_SUPPLIER',
          confidenceScore: 0.91,
          verificationMethod: 'In-line hygrometer verification across 3 consecutive lots',
          rationale: 'Historical similarity match (87%) to INC-2025-0188.',
        },
      ],
    } as unknown as T;
  }
  if (path === '/ai/capa-recommendations') {
    return {
      aiGenerated: true,
      modelName: 'gemini-1.5-pro-002',
      humanReviewRequired: true,
      disclaimer: 'Advisory only — requires QA authorization.',
      recommendations: [
        {
          actionNumber: 1,
          actionType: 'PROCESS_CHANGE',
          title: 'Install Dual-Stage In-Line Dew Point Interlock',
          description: 'Configure PLC hard-stop when shield gas dew point exceeds -65°C.',
          expectedEffectivenessMetric: '0 hermetic porosity failures over 30-day run',
          suggestedDurationDays: 14,
        },
      ],
    } as unknown as T;
  }
  if (path === '/ai/historical-matching') {
    return {
      incidentId: body.incidentId,
      totalMatchesFound: 1,
      matches: [
        { incidentId: 'prev-1', incidentNumber: 'INC-2025-0188', title: 'Titanium housing seam porosity on Line W02', severity: 'MAJOR', status: 'CLOSED', similarityScore: 0.87 },
      ],
    } as unknown as T;
  }
  if (path === '/ai/feedback') {
    appendDemoAudit('ai_suggestions', body.suggestionId || 'sug-demo', `AI_FEEDBACK_${body.disposition || 'RECORDED'}`, body.rejectionReason || 'Human-in-the-loop review');
    return { status: 'SUCCESS', disposition: body.disposition } as unknown as T;
  }

  return {} as T;
}

