import React from 'react';
import { ScreenId } from '../context/AppContext';
import { RootCauseAnalysis } from './RootCauseAnalysis';

interface InvestigationWorkspaceProps {
  incidentId: string;
  onNavigate: (screen: ScreenId, entityId?: string) => void;
}

export const InvestigationWorkspace: React.FC<InvestigationWorkspaceProps> = ({ incidentId, onNavigate }) => (
  <RootCauseAnalysis investigationId={incidentId} onNavigate={onNavigate} />
);
