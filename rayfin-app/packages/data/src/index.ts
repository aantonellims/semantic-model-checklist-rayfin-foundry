import { AgentSession } from './AgentSession.js';
import { ReviewRun } from './ReviewRun.js';
import { ReviewFinding } from './ReviewFinding.js';
import { AgentArtifact } from './AgentArtifact.js';

export type { UniversalAppSchema } from '@rayfin-app/shared';
export { AgentSession, ReviewRun, ReviewFinding, AgentArtifact };
export const schema = [AgentSession, ReviewRun, ReviewFinding, AgentArtifact];
