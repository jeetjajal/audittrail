import React from 'react';
import { ScreenId } from '../context/AppContext';
import { RootCauseAnalysis } from './RootCauseAnalysis';

interface AiAssistantProps {
  incidentId: string;
  onNavigate: (screen: ScreenId, entityId?: string) => void;
}

export const AiInvestigationAssistant: React.FC<AiAssistantProps> = ({ incidentId, onNavigate }) => (
  <RootCauseAnalysis investigationId={incidentId} onNavigate={onNavigate} />
);
