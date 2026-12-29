import { z } from 'zod';

export const agentStatusSchema = z.enum(['online', 'idle', 'offline']);
export type AgentStatus = z.infer<typeof agentStatusSchema>;

export const agentSessionSchema = z.object({
  agentId: z.string().trim().min(1),
  developerId: z.string().trim().min(1),
  deviceId: z.string().trim().min(1),
  repositoryId: z.string().trim().min(1),
  branch: z.string().trim().min(1),
  headCommitSha: z.string().trim().min(4),
  currentTaskId: z.string().trim().min(1).nullable(),
  status: agentStatusSchema,
  registeredAt: z.string().datetime(),
  lastHeartbeatAt: z.string().datetime(),
});
export type AgentSession = z.infer<typeof agentSessionSchema>;
