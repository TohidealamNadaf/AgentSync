import { z } from 'zod';

export const taskStatusSchema = z.enum([
  'in_progress',
  'blocked',
  'ready_for_review',
  'cancelled',
]);
export type TaskStatus = z.infer<typeof taskStatusSchema>;

export const taskRecordSchema = z.object({
  taskId: z.string().trim().min(1),
  agentId: z.string().trim().min(1),
  developerId: z.string().trim().min(1),
  repositoryId: z.string().trim().min(1),
  branch: z.string().trim().min(1),
  baseCommitSha: z.string().trim().min(4),
  title: z.string().trim().min(1),
  description: z.string(),
  plannedFiles: z.array(z.string().min(1)),
  status: taskStatusSchema,
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type TaskRecord = z.infer<typeof taskRecordSchema>;
