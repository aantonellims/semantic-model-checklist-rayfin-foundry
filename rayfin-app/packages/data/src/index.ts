import { ReviewRun } from './ReviewRun.js';
import { ReviewFinding } from './ReviewFinding.js';
import { AgentArtifact } from './AgentArtifact.js';

export type { UniversalAppSchema } from '@rayfin-app/shared';
export { ReviewRun, ReviewFinding, AgentArtifact };
export const schema = [ReviewRun, ReviewFinding, AgentArtifact];
