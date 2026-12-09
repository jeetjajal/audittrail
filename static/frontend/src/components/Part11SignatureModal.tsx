import React, { useState } from 'react';
import { ApiClient } from '../services/api';
import { useAppContext } from '../context/AppContext';
import { COLORS } from '../styles/theme';
import { Modal } from './ui';
import { IconFileSignature, IconShieldCheck } from './Icons';

export type Part11MeaningChoice = 'APPROVED' | 'REVIEWED' | 'VERIFIED' | 'REJECTED';

export interface Part11SignatureResult {
  action: 'SIGNED' | 'REJECTED';
  signatureId?: string;
  signerName?: string;
  meaning: Part11MeaningChoice;
  signedAt?: string;
  manifestHash?: string;
  workflowStatus?: string;
}

interface Part11SignatureModalProps {
  isOpen: boolean;
  stepId: string;
  recordLabel: string;
  requiredRoleName?: string;
  onClose: () => void;
  onSuccess: (result: Part11SignatureResult) => void;
}

export const Part11SignatureModal: React.FC<Part11SignatureModalProps> = ({
  isOpen,
  stepId,
  recordLabel,
  requiredRoleName,
  onClose,
  onSuccess,
}) => {
  const { currentUser, pushToast } = useAppContext();
  const [meaning, setMeaning] = useState<Part11MeaningChoice>('APPROVED');
  const [reason, setReason] = useState('');
  const [password, setPassword] = useState('');
  const [attestationChecked, setAttestationChecked] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const resetForm = () => {
    setMeaning('APPROVED');
    setReason('');
    setPassword('');
    setAttestationChecked(false);
    setErrorMsg(null);
  };

  const handleClose = () => {
    if (submitting) return;
    resetForm();
    onClose();
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    if (!reason.trim()) {
      setErrorMsg('Reason for signature is mandatory under 21 CFR Part 11.');
      return;
    }
    if (!password.trim()) {
      setErrorMsg('Password / reauthentication credential is required.');
      return;
    }
    if (!attestationChecked) {
      setErrorMsg('You must confirm the legal equivalency attestation before signing.');
      return;
    }

    setSubmitting(true);
    try {
      // Attempt backend credential re-authentication if standalone auth is active.
      // Never store or log the password anywhere.
      const actorEmail = currentUser?.email;
      let reauthMechanism: 'MFA_TOTP' | 'FIDO2_PASSKEY' | 'ATLASSIAN_REAUTH_JWT' = 'ATLASSIAN_REAUTH_JWT';
      let reauthProofToken: string | undefined;

      if (actorEmail) {
        const reauthRes = await ApiClient.verifyCredentialsIfEnabled(actorEmail, password);
        if (reauthRes.mode === 'STANDALONE_VERIFIED' && reauthRes.accessToken) {
          reauthMechanism = 'ATLASSIAN_REAUTH_JWT';
          reauthProofToken = reauthRes.accessToken;
        }
      }

      if (meaning === 'REJECTED') {
        await ApiClient.rejectStep(stepId, reason.trim());
        setPassword('');
        pushToast({
          type: 'warning',
          title: 'Approval Step Rejected',
          message: `Recorded rejection for ${recordLabel}.`,
        });
        onSuccess({ action: 'REJECTED', meaning });
        resetForm();
        return;
      }

      const res = await ApiClient.approveStep(stepId, {
        meaningOfSignature: meaning,
        reauthMechanism,
        ...(reauthProofToken ? { reauthProofToken } : {}),
        notes: reason.trim(),
      });

      // Clear password from memory immediately after backend verification
      setPassword('');
      pushToast({
        type: 'success',
        title: '21 CFR Part 11 Signature Recorded',
        message: `Signed by ${res.signerName} (${res.meaning})`,
      });
      onSuccess({
        action: 'SIGNED',
        signatureId: res.signatureId,
        signerName: res.signerName,
        meaning,
        signedAt: res.signedAt,
        manifestHash: res.manifestHash,
        workflowStatus: res.workflowStatus,
      });
      resetForm();
    } catch (err) {
      setErrorMsg((err as Error).message || 'Failed to record electronic signature.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal isOpen={isOpen} title="21 CFR Part 11 — Electronic Signature" onClose={handleClose} width="540px">
      <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
        <div
          style={{
            padding: '12px 14px',
            borderRadius: '8px',
            backgroundColor: COLORS.primarySoft,
            border: '1px solid #BFDBFE',
            display: 'flex',
            gap: '10px',
            alignItems: 'flex-start',
          }}
        >
          <IconShieldCheck size={18} color={COLORS.primary} />
          <div style={{ fontSize: '12.5px', color: '#1E3A8A' }}>
            <div>
              <strong>Target Record:</strong> {recordLabel}
            </div>
            <div>
              <strong>Authenticated Signer:</strong> {currentUser?.full_name || 'Current User'}{' '}
              {requiredRoleName ? `• Required Role: ${requiredRoleName}` : ''}
            </div>
          </div>
        </div>

        {errorMsg && (
          <div
            style={{
              padding: '10px 12px',
              borderRadius: '7px',
              backgroundColor: COLORS.criticalSoft,
              border: '1px solid #FECACA',
              color: COLORS.critical,
              fontSize: '12.5px',
              fontWeight: 500,
            }}
          >
            {errorMsg}
          </div>
        )}

        <div>
          <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '6px' }}>
            Meaning of Signature *
          </label>
          <select
            className="at-select"
            value={meaning}
            onChange={(e) => setMeaning(e.target.value as Part11MeaningChoice)}
          >
            <option value="APPROVED">Approved</option>
            <option value="REVIEWED">Reviewed</option>
            <option value="VERIFIED">Verified</option>
            <option value="REJECTED">Rejected</option>
          </select>
        </div>

        <div>
          <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '6px' }}>
            Reason for Signature *
          </label>
          <textarea
            className="at-textarea"
            rows={3}
            required
            placeholder="Document regulatory rationale, verification observations, or rejection justification..."
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
        </div>

        <div>
          <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 600, marginBottom: '6px' }}>
            Password / Reauthentication *
          </label>
          <input
            type="password"
            className="at-input"
            required
            autoComplete="current-password"
            placeholder="Re-enter your account password to execute step-up verification"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          <div style={{ fontSize: '11.5px', color: COLORS.textSecondary, marginTop: '4px' }}>
            Credentials are verified directly with the backend and never persisted in browser storage.
          </div>
        </div>

        <label
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            gap: '10px',
            padding: '10px 12px',
            borderRadius: '8px',
            backgroundColor: COLORS.surfaceMuted,
            border: `1px solid ${COLORS.border}`,
            fontSize: '12px',
            color: COLORS.textMain,
            cursor: 'pointer',
          }}
        >
          <input
            type="checkbox"
            checked={attestationChecked}
            onChange={(e) => setAttestationChecked(e.target.checked)}
            style={{ marginTop: '2px' }}
          />
          <span>
            I attest that this electronic signature is the legally binding equivalent of my handwritten signature under
            21 CFR Part 11 (§ 11.50 / § 11.200) and binds my identity, timestamp, and signature meaning to this record.
          </span>
        </label>

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', paddingTop: '6px' }}>
          <button type="button" className="at-btn at-btn-secondary" onClick={handleClose} disabled={submitting}>
            Cancel
          </button>
          <button
            type="submit"
            className={`at-btn ${meaning === 'REJECTED' ? 'at-btn-danger' : 'at-btn-primary'}`}
            disabled={submitting}
          >
            <IconFileSignature size={15} />
            <span>{submitting ? 'Executing...' : 'Sign (Part 11)'}</span>
          </button>
        </div>
      </form>
    </Modal>
  );
};
