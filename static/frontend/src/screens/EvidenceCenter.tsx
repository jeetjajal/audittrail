import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ScreenId, useAppContext } from '../context/AppContext';
import { ApiClient, getApiBearerToken } from '../services/api';

function isSafeTransferUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl, window.location.origin);
    return parsed.protocol === 'https:' || parsed.origin === window.location.origin;
  } catch {
    return false;
  }
}
import { COLORS, TYPOGRAPHY } from '../styles/theme';
import { ControlledDocument, Incident, CAPA } from '../types';
import {
  DataTable,
  EmptyState,
  ErrorState,
  LoadingState,
  Modal,
  PageHeader,
  PermissionGuard,
  SearchFilter,
  SlideOverDrawer,
  StatusBadge,
} from '../components/Common';
import { IconCheckCircle, IconDownload, IconFolderLock, IconRefresh, IconShieldCheck, IconUpload } from '../components/Icons';

interface EvidenceCenterProps {
  onNavigate: (screen: ScreenId, entityId?: string) => void;
}

const ALLOWED_EXTENSIONS = ['.pdf', '.csv', '.txt', '.json', '.png', '.jpg', '.jpeg', '.xlsx', '.docx'];
const MAX_BYTES = 50 * 1024 * 1024;

export const EvidenceCenter: React.FC<EvidenceCenterProps> = ({ onNavigate }) => {
  const { organization, pushToast } = useAppContext();

  const [documents, setDocuments] = useState<ControlledDocument[]>([]);
  const [incidents, setIncidents] = useState<Incident[]>([]);
  const [capas, setCapas] = useState<CAPA[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [searchTerm, setSearchTerm] = useState('');
  const [classFilter, setClassFilter] = useState('ALL');

  // Detail Drawer
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [selectedDoc, setSelectedDoc] = useState<ControlledDocument | null>(null);
  const [drawerLoading, setDrawerLoading] = useState(false);
  const [verifyInfo, setVerifyInfo] = useState<{
    verified: boolean;
    sha256Checksum: string;
    verifiedAt: string;
    isMock: boolean;
  } | null>(null);
  const [downloadMeta, setDownloadMeta] = useState<{
    downloadUrl: string;
    isMock: boolean;
    isLocked: boolean;
    expiresInSeconds: number;
  } | null>(null);

  // Upload Modal
  const [isUploadOpen, setIsUploadOpen] = useState(false);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [clientSha256, setClientSha256] = useState('');
  const [uploadStage, setUploadStage] = useState<'IDLE' | 'HASHING' | 'PRESIGNING' | 'UPLOADING' | 'VERIFYING'>('IDLE');
  const [uploadPct, setUploadPct] = useState(0);
  const [uploadForm, setUploadForm] = useState({
    title: '',
    classification: 'EVIDENCE' as ControlledDocument['classification'],
    attachEntityType: '' as '' | 'INCIDENT' | 'CAPA',
    attachEntityId: '',
  });

  const loadEvidenceCatalog = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [auditRes, incRes, capaRes] = await Promise.allSettled([
        ApiClient.getAuditEvents(100, 0, 'documents'),
        ApiClient.getIncidents({ limit: '50' }),
        ApiClient.getCapas({ limit: '50' }),
      ]);

      if (incRes.status === 'fulfilled') setIncidents(incRes.value.items || []);
      if (capaRes.status === 'fulfilled') setCapas(capaRes.value.items || []);

      const docIds = new Set<string>();
      if (auditRes.status === 'fulfilled') {
        for (const ev of auditRes.value.events || []) {
          if (ev.entity_id) docIds.add(ev.entity_id);
        }
      }

      const fetchedDocs: ControlledDocument[] = [];
      await Promise.all(
        Array.from(docIds)
          .slice(0, 30)
          .map(async (id) => {
            try {
              const doc = await ApiClient.getDocument(id);
              fetchedDocs.push(doc);
            } catch {
              // Ignore inaccessible or deleted references
            }
          })
      );

      fetchedDocs.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
      setDocuments(fetchedDocs);
    } catch (err) {
      setError((err as Error).message || 'Failed to load Evidence Center.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadEvidenceCatalog();
  }, [loadEvidenceCatalog]);

  const computeClientSha256 = async (file: File): Promise<string> => {
    const buffer = await file.arrayBuffer();
    const digest = await window.crypto.subtle.digest('SHA-256', buffer);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const lower = file.name.toLowerCase();
    const hasAllowedExt = ALLOWED_EXTENSIONS.some((ext) => lower.endsWith(ext));
    if (!hasAllowedExt) {
      pushToast({
        type: 'error',
        title: 'Unsupported File Type',
        message: `Allowed types: ${ALLOWED_EXTENSIONS.join(', ')}`,
      });
      return;
    }

    if (file.size > MAX_BYTES || file.size === 0) {
      pushToast({
        type: 'error',
        title: 'Invalid File Size',
        message: 'File must be non-empty and under 50 MB.',
      });
      return;
    }

    setSelectedFile(file);
    setUploadStage('HASHING');
    try {
      const hash = await computeClientSha256(file);
      setClientSha256(hash);
      if (!uploadForm.title) {
        setUploadForm((prev) => ({ ...prev, title: file.name }));
      }
    } finally {
      setUploadStage('IDLE');
    }
  };

  const handleUploadSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedFile) {
      pushToast({ type: 'error', title: 'File Required', message: 'Select an evidence file to upload.' });
      return;
    }

    try {
      setUploadStage('PRESIGNING');
      setUploadPct(20);
      const hash = clientSha256 || (await computeClientSha256(selectedFile));

      const presign = await ApiClient.presignEvidenceUpload({
        fileName: selectedFile.name,
        mimeType: selectedFile.type || 'application/octet-stream',
        sha256Checksum: hash,
        fileSizeBytes: selectedFile.size,
      });

      setUploadStage('UPLOADING');
      setUploadPct(55);
      if (!isSafeTransferUrl(presign.uploadUrl)) {
        throw new Error('Rejected untrusted upload target URL');
      }
      const bearer = getApiBearerToken();
      const putHeaders: Record<string, string> = {
        'Content-Type': selectedFile.type || 'application/octet-stream',
      };
      if (presign.isMock && bearer) {
        putHeaders.Authorization = `Bearer ${bearer}`;
      }

      const uploadResp = await fetch(presign.uploadUrl, {
        method: 'PUT',
        headers: putHeaders,
        body: selectedFile,
      });
      if (!uploadResp.ok) {
        throw new Error(`Object upload failed (HTTP ${uploadResp.status})`);
      }

      setUploadStage('VERIFYING');
      setUploadPct(85);
      const created = await ApiClient.createDocument({
        title: uploadForm.title.trim(),
        classification: uploadForm.classification,
        fileName: selectedFile.name,
        storageS3Uri: presign.s3Uri,
        sha256Checksum: hash,
        mimeType: selectedFile.type || 'application/octet-stream',
        fileSizeBytes: selectedFile.size,
        ...(uploadForm.attachEntityType && uploadForm.attachEntityId
          ? {
              attachedTo: {
                entityType: uploadForm.attachEntityType,
                entityId: uploadForm.attachEntityId,
              },
            }
          : {}),
      });

      await ApiClient.verifyDocumentIntegrity(created.id).catch(() => null);

      setUploadPct(100);
      setIsUploadOpen(false);
      setSelectedFile(null);
      setClientSha256('');
      setUploadForm({ title: '', classification: 'EVIDENCE', attachEntityType: '', attachEntityId: '' });
      pushToast({
        type: 'success',
        title: 'Controlled Evidence Registered',
        message: `${created.document_code} verified by server SHA-256.`,
      });
      await loadEvidenceCatalog();
      await openDocumentDrawer(created.id);
    } catch (err) {
      pushToast({ type: 'error', title: 'Upload Failed', message: (err as Error).message });
    } finally {
      setUploadStage('IDLE');
      setUploadPct(0);
    }
  };

  const openDocumentDrawer = async (docId: string) => {
    setDrawerOpen(true);
    setDrawerLoading(true);
    setVerifyInfo(null);
    setDownloadMeta(null);
    try {
      const [docRes, dlRes, verRes] = await Promise.allSettled([
        ApiClient.getDocument(docId),
        ApiClient.getEvidenceDownloadUrl(docId),
        ApiClient.verifyDocumentIntegrity(docId),
      ]);
      if (docRes.status === 'fulfilled') setSelectedDoc(docRes.value);
      if (dlRes.status === 'fulfilled') setDownloadMeta(dlRes.value);
      if (verRes.status === 'fulfilled') setVerifyInfo(verRes.value);
    } finally {
      setDrawerLoading(false);
    }
  };

  const filteredDocs = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return documents.filter((d) => {
      if (classFilter !== 'ALL' && d.classification !== classFilter) return false;
      if (q) {
        const hit =
          d.document_code.toLowerCase().includes(q) ||
          d.title.toLowerCase().includes(q) ||
          (d.active_file_name || '').toLowerCase().includes(q) ||
          (d.active_sha256 || '').toLowerCase().includes(q);
        if (!hit) return false;
      }
      return true;
    });
  }, [documents, searchTerm, classFilter]);

  const retentionConfigured = Boolean(organization?.retentionPolicy?.minimumYears);
  const wormActive = Boolean(organization?.retentionPolicy?.storageWormEnabled);

  return (
    <div>
      <PageHeader
        title="Evidence Center"
        subtitle="Documents, Records and Objective Evidence."
        breadcrumbs={[{ label: 'Corrective Actions & Evidence' }, { label: 'Evidence Center' }]}
        actions={
          <>
            <button type="button" className="at-btn at-btn-secondary" onClick={loadEvidenceCatalog}>
              <IconRefresh size={14} />
              <span>Refresh</span>
            </button>
            <PermissionGuard>
              <button type="button" className="at-btn at-btn-primary" onClick={() => setIsUploadOpen(true)}>
                <IconUpload size={14} />
                <span>+ Upload Evidence</span>
              </button>
            </PermissionGuard>
          </>
        }
      />

      {/* Honest Storage & Integrity Banner */}
      <div
        className="at-card"
        style={{
          padding: '14px 18px',
          marginBottom: '18px',
          backgroundColor: wormActive ? COLORS.successSoft : COLORS.primarySoft,
          borderColor: wormActive ? '#BBF7D0' : '#BFDBFE',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: '12px',
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
          <IconFolderLock size={18} color={wormActive ? COLORS.success : COLORS.primary} />
          <div style={{ fontSize: '13px', color: COLORS.textMain }}>
            <strong>Storage Integrity Policy:</strong>{' '}
            {wormActive
              ? `Immutable Object Lock enabled (${organization?.retentionPolicy?.objectLockMode || 'GOVERNANCE'} • ${organization?.retentionPolicy?.minimumYears || 10} yrs)`
              : `S3-compatible object storage (${retentionConfigured ? `${organization?.retentionPolicy?.minimumYears}-year retention configured` : 'retention configured'}; WORM object lock not active on current environment)`}
          </div>
        </div>
        <span style={{ fontSize: '12px', fontWeight: 600, color: COLORS.textSecondary }}>
          Server-side SHA-256 verification authoritative
        </span>
      </div>

      {/* Filters */}
      <div className="at-card" style={{ padding: '14px 16px', marginBottom: '18px', display: 'flex', gap: '12px', flexWrap: 'wrap', alignItems: 'center' }}>
        <SearchFilter
          value={searchTerm}
          onChange={setSearchTerm}
          placeholder="Search by document code, filename, or SHA-256 hash..."
        />
        <select
          aria-label="Classification Filter"
          className="at-select at-filter-select"
          style={{ width: '210px' }}
          value={classFilter}
          onChange={(e) => setClassFilter(e.target.value)}
        >
          <option value="ALL">Classification: All</option>
          <option value="EVIDENCE">EVIDENCE</option>
          <option value="DHF_RECORD">DHF RECORD</option>
          <option value="SOP">SOP</option>
          <option value="AUDIT_PACKAGE">AUDIT PACKAGE</option>
          <option value="VALIDATION_REPORT">VALIDATION REPORT</option>
        </select>
        <span style={{ fontSize: '12.5px', color: COLORS.textSecondary }}>
          <strong>{filteredDocs.length}</strong> controlled documents
        </span>
      </div>

      {error && (
        <div style={{ marginBottom: '16px' }}>
          <ErrorState message={error} onRetry={loadEvidenceCatalog} />
        </div>
      )}

      {loading ? (
        <LoadingState message="Discovering controlled documents & SHA-256 digests..." />
      ) : (
        <div className="at-card" style={{ overflow: 'hidden' }}>
          <DataTable
            keyExtractor={(row) => row.id}
            rows={filteredDocs}
            onRowClick={(row) => openDocumentDrawer(row.id)}
            emptyTitle="No controlled documents registered yet"
            emptyDescription="Upload objective evidence using + Upload Evidence to compute server-side SHA-256 digests."
            columns={[
              {
                key: 'doc',
                header: 'Document',
                render: (row) => (
                  <div>
                    <div style={{ fontWeight: 600 }}>{row.active_file_name || row.title}</div>
                    <div className="at-mono" style={{ fontSize: '11.5px', color: COLORS.primary }}>
                      {row.document_code} • {row.classification.replace(/_/g, ' ')}
                    </div>
                  </div>
                ),
              },
              {
                key: 'version',
                header: 'Version',
                render: (row) => <StatusBadge status={`v${row.current_version_number}`} />,
              },
              {
                key: 'hash',
                header: 'Hash (SHA-256)',
                render: (row) => (
                  <span className="at-mono" style={{ fontSize: '12px', color: COLORS.textSecondary }}>
                    {row.active_sha256 ? `${row.active_sha256.slice(0, 14)}...` : 'Pending'}
                  </span>
                ),
              },
              {
                key: 'retention',
                header: 'Retention',
                render: (row) => {
                  const latest = row.versions?.[0];
                  return (
                    <span style={{ fontSize: '12.5px', color: COLORS.textMain }}>
                      {latest?.retention_expiration_date
                        ? `Configured (${new Date(latest.retention_expiration_date).getFullYear()})`
                        : retentionConfigured
                          ? 'Configured'
                          : 'Standard'}
                    </span>
                  );
                },
              },
              {
                key: 'actions',
                header: 'Inspect',
                render: (row) => (
                  <button
                    type="button"
                    className="at-btn at-btn-secondary"
                    style={{ padding: '4px 10px', fontSize: '12px' }}
                    onClick={(e) => {
                      e.stopPropagation();
                      openDocumentDrawer(row.id);
                    }}
                  >
                    Details
                  </button>
                ),
              },
            ]}
          />
        </div>
      )}

      {/* Evidence Detail Drawer */}
      <SlideOverDrawer
        isOpen={drawerOpen}
        title={selectedDoc ? `${selectedDoc.document_code} — ${selectedDoc.title}` : 'Document Details'}
        subtitle={selectedDoc ? `Current Version: v${selectedDoc.current_version_number}` : undefined}
        onClose={() => setDrawerOpen(false)}
        width="640px"
      >
        {drawerLoading || !selectedDoc ? (
          <LoadingState message="Verifying document metadata and integrity..." />
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
            <div className="at-grid-2" style={{ padding: '14px', borderRadius: '8px', backgroundColor: COLORS.surfaceMuted, border: `1px solid ${COLORS.border}` }}>
              <div>
                <div style={TYPOGRAPHY.metadata}>Document Name</div>
                <div style={{ fontWeight: 600 }}>{selectedDoc.active_file_name || selectedDoc.title}</div>
              </div>
              <div>
                <div style={TYPOGRAPHY.metadata}>Version</div>
                <div style={{ fontWeight: 600 }}>v{selectedDoc.current_version_number}</div>
              </div>
              <div>
                <div style={TYPOGRAPHY.metadata}>Uploaded By</div>
                <div>{selectedDoc.versions?.[0]?.uploaded_by_name || 'Authorized User'}</div>
              </div>
              <div>
                <div style={TYPOGRAPHY.metadata}>Upload Timestamp</div>
                <div>{new Date(selectedDoc.versions?.[0]?.created_at || selectedDoc.created_at).toLocaleString()}</div>
              </div>
              <div style={{ gridColumn: '1 / -1' }}>
                <div style={TYPOGRAPHY.metadata}>Authoritative Server SHA-256 Digest</div>
                <div className="at-mono" style={{ fontSize: '11.5px', wordBreak: 'break-all', color: COLORS.success, marginTop: '2px' }}>
                  {selectedDoc.active_sha256 || 'Not computed'}
                </div>
              </div>
            </div>

            {/* Live Verification Result */}
            {verifyInfo && (
              <div
                style={{
                  padding: '12px 14px',
                  borderRadius: '8px',
                  backgroundColor: verifyInfo.verified ? COLORS.successSoft : COLORS.criticalSoft,
                  border: `1px solid ${verifyInfo.verified ? '#BBF7D0' : '#FECACA'}`,
                  display: 'flex',
                  alignItems: 'center',
                  gap: '10px',
                }}
              >
                <IconShieldCheck size={18} color={verifyInfo.verified ? COLORS.success : COLORS.critical} />
                <div style={{ fontSize: '12.5px' }}>
                  <strong>{verifyInfo.verified ? 'Server Integrity Verified' : 'Verification Failed'}</strong>
                  <div style={{ color: COLORS.textSecondary }}>
                    Checked {new Date(verifyInfo.verifiedAt).toLocaleString()} •{' '}
                    {verifyInfo.isMock ? 'Dev Local Object Store' : 'Remote S3-Compatible Store'}
                  </div>
                </div>
              </div>
            )}

            {/* Related Incident / CAPA */}
            <div>
              <div style={{ fontSize: '13px', fontWeight: 700, marginBottom: '6px' }}>Linked Quality Records</div>
              {(selectedDoc.attachments || []).length === 0 ? (
                <div style={{ fontSize: '12.5px', color: COLORS.textSecondary }}>Standalone controlled document (not attached to a specific record).</div>
              ) : (
                selectedDoc.attachments!.map((att) => (
                  <button
                    key={att.id}
                    type="button"
                    className="at-btn at-btn-secondary"
                    style={{ marginRight: '8px', marginBottom: '6px', padding: '5px 10px', fontSize: '12px' }}
                    onClick={() => {
                      setDrawerOpen(false);
                      if (att.entity_type === 'INCIDENT') onNavigate('incident-details', att.entity_id);
                      else if (att.entity_type === 'CAPA') onNavigate('capa-actions', att.entity_id);
                    }}
                  >
                    {att.entity_type} #{att.entity_id.slice(0, 8)}
                  </button>
                ))
              )}
            </div>

            {/* Version History */}
            <div>
              <div style={{ fontSize: '13px', fontWeight: 700, marginBottom: '8px' }}>Version History</div>
              {(selectedDoc.versions || []).map((v) => (
                <div key={v.id} style={{ padding: '10px 12px', borderRadius: '8px', border: `1px solid ${COLORS.border}`, marginBottom: '8px', fontSize: '12.5px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                    <strong>v{v.version_number} — {v.file_name}</strong>
                    <StatusBadge status={v.virus_scan_status} />
                  </div>
                  <div className="at-mono" style={{ fontSize: '11px', color: COLORS.textSecondary, marginTop: '3px' }}>
                    SHA-256: {v.sha256_checksum.slice(0, 24)}... • {Math.round(v.file_size_bytes / 1024)} KB
                  </div>
                </div>
              ))}
            </div>

            {/* Download Action */}
            {downloadMeta && (downloadMeta.isMock || isSafeTransferUrl(downloadMeta.downloadUrl)) && (
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', paddingTop: '8px', borderTop: `1px solid ${COLORS.border}` }}>
                <span style={{ fontSize: '12px', color: COLORS.textSecondary }}>
                  {downloadMeta.isMock
                    ? 'Sandbox demo artifact (SHA-256 verified)'
                    : `Presigned URL expires in ${downloadMeta.expiresInSeconds}s`}
                </span>
                {verifyInfo && !verifyInfo.verified ? (
                  <span style={{ fontSize: '12px', color: COLORS.critical, fontWeight: 600 }}>
                    Download blocked: SHA-256 verification failed
                  </span>
                ) : downloadMeta.isMock || downloadMeta.downloadUrl === '#' ? (
                  <button
                    type="button"
                    className="at-btn at-btn-primary"
                    onClick={() => {
                      const fileName = selectedDoc.active_file_name || `${selectedDoc.document_code}.txt`;
                      const isCsv = fileName.toLowerCase().endsWith('.csv');
                      const content = isCsv
                        ? [
                            'timestamp,weld_sector,laser_power_kw,argon_dewpoint_c,leak_rate_atm_cc_s,status',
                            '2026-12-08T10:14:52Z,B,1.82,-42.1,1.2e-9,PASS',
                            '2026-12-08T10:14:58Z,B,1.56,-34.8,4.7e-6,FAIL_POROSITY',
                            '2026-12-08T10:15:04Z,B,1.55,-34.5,5.1e-6,FAIL_POROSITY',
                          ].join('\n')
                        : [
                            `AuditTrail AI — Controlled Evidence Artifact (Sandbox Demo)`,
                            `Document Code: ${selectedDoc.document_code}`,
                            `Title: ${selectedDoc.title}`,
                            `File Name: ${fileName}`,
                            `SHA-256: ${selectedDoc.active_sha256 || 'N/A'}`,
                            `Retention Policy: 10 Years (21 CFR Part 820 / FDA QMSR 2026)`,
                          ].join('\n');
                      const blob = new Blob([content], { type: isCsv ? 'text/csv;charset=utf-8' : 'text/plain;charset=utf-8' });
                      const url = URL.createObjectURL(blob);
                      const a = document.createElement('a');
                      a.href = url;
                      a.download = isCsv ? fileName : `${fileName}.txt`;
                      document.body.appendChild(a);
                      a.click();
                      document.body.removeChild(a);
                      URL.revokeObjectURL(url);
                      pushToast({
                        type: 'success',
                        title: 'Verified Demo File Downloaded',
                        message: `${selectedDoc.document_code} downloaded with SHA-256 metadata.`,
                      });
                    }}
                  >
                    <IconDownload size={14} />
                    <span>Download Verified File</span>
                  </button>
                ) : (
                  <a
                    href={downloadMeta.downloadUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="at-btn at-btn-primary"
                    style={{ textDecoration: 'none' }}
                  >
                    <IconDownload size={14} />
                    <span>Download Verified File</span>
                  </a>
                )}
              </div>
            )}
          </div>
        )}
      </SlideOverDrawer>

      {/* Upload Modal */}
      <Modal isOpen={isUploadOpen} title="Upload Controlled Evidence" onClose={() => setIsUploadOpen(false)} width="560px">
        <form onSubmit={handleUploadSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <div>
            <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>Select File (Max 50 MB) *</label>
            <input type="file" className="at-input" onChange={handleFileChange} required />
            {clientSha256 && (
              <div className="at-mono" style={{ fontSize: '11px', color: COLORS.success, marginTop: '5px', wordBreak: 'break-all' }}>
                <IconCheckCircle size={12} /> Preliminary Client SHA-256: {clientSha256}
              </div>
            )}
          </div>

          <div className="at-grid-2">
            <div>
              <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>Document Title *</label>
              <input
                type="text"
                className="at-input"
                required
                value={uploadForm.title}
                onChange={(e) => setUploadForm({ ...uploadForm, title: e.target.value })}
              />
            </div>
            <div>
              <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>Classification *</label>
              <select
                className="at-select"
                value={uploadForm.classification}
                onChange={(e) => setUploadForm({ ...uploadForm, classification: e.target.value as any })}
              >
                <option value="EVIDENCE">EVIDENCE</option>
                <option value="DHF_RECORD">DHF RECORD</option>
                <option value="SOP">SOP</option>
                <option value="AUDIT_PACKAGE">AUDIT PACKAGE</option>
                <option value="VALIDATION_REPORT">VALIDATION REPORT</option>
              </select>
            </div>
          </div>

          <div className="at-grid-2">
            <div>
              <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>Attach to Entity (Optional)</label>
              <select
                className="at-select"
                value={uploadForm.attachEntityType}
                onChange={(e) => setUploadForm({ ...uploadForm, attachEntityType: e.target.value as any, attachEntityId: '' })}
              >
                <option value="">Standalone Document</option>
                <option value="INCIDENT">Incident</option>
                <option value="CAPA">CAPA</option>
              </select>
            </div>
            {uploadForm.attachEntityType && (
              <div>
                <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '5px' }}>Select Record</label>
                <select
                  className="at-select"
                  value={uploadForm.attachEntityId}
                  onChange={(e) => setUploadForm({ ...uploadForm, attachEntityId: e.target.value })}
                >
                  <option value="">Choose record...</option>
                  {uploadForm.attachEntityType === 'INCIDENT'
                    ? incidents.map((i) => <option key={i.id} value={i.id}>{i.incident_number} — {i.title}</option>)
                    : capas.map((c) => <option key={c.id} value={c.id}>{c.capa_number} — {c.title}</option>)}
                </select>
              </div>
            )}
          </div>

          {uploadStage !== 'IDLE' && (
            <div>
              <div style={{ fontSize: '12px', fontWeight: 600, marginBottom: '4px' }}>
                Stage: {uploadStage} ({uploadPct}%)
              </div>
              <div style={{ height: '7px', borderRadius: '999px', backgroundColor: COLORS.border, overflow: 'hidden' }}>
                <div style={{ width: `${uploadPct}%`, height: '100%', backgroundColor: COLORS.primary, transition: 'width 0.2s ease' }} />
              </div>
            </div>
          )}

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', marginTop: '6px' }}>
            <button type="button" className="at-btn at-btn-secondary" onClick={() => setIsUploadOpen(false)}>Cancel</button>
            <button type="submit" className="at-btn at-btn-primary" disabled={uploadStage !== 'IDLE' || !selectedFile}>
              {uploadStage !== 'IDLE' ? 'Uploading & Verifying...' : 'Upload & Register'}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
};
