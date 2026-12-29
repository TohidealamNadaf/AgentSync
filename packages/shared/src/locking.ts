import { z } from 'zod';

export const pathCasePolicySchema = z.enum(['case-sensitive', 'case-insensitive']);
export type PathCasePolicy = z.infer<typeof pathCasePolicySchema>;

export const fencingTokenSchema = z.number().int().positive();
export type FencingToken = z.infer<typeof fencingTokenSchema>;

export const lockErrorCodeSchema = z.enum([
  'FILE_LOCKED',
  'FILE_RESERVED',
  'INVALID_PATH',
  'LOCK_NOT_FOUND',
  'LOCK_OWNERSHIP_MISMATCH',
  'LEASE_EXPIRED',
  'STALE_FENCING_TOKEN',
  'RESERVATION_CONFLICT',
  'REDIS_UNAVAILABLE',
]);
export type LockErrorCode = z.infer<typeof lockErrorCodeSchema>;

export const lockOwnerSchema = z.object({
  agentId: z.string().trim().min(1),
  taskId: z.string().trim().min(1),
  branch: z.string().trim().min(1),
  ownerToken: z.string().min(16),
});
export type LockOwner = z.infer<typeof lockOwnerSchema>;

export const lockLeaseSchema = z.object({
  ttlMs: z.number().int().positive(),
  acquiredAt: z.string().datetime(),
  renewedAt: z.string().datetime(),
  expiresAt: z.string().datetime(),
});
export type LockLease = z.infer<typeof lockLeaseSchema>;

export const fileLockSchema = z.object({
  repositoryId: z.string().trim().min(1),
  filePath: z.string().min(1),
  casePolicy: pathCasePolicySchema,
  agentId: z.string().trim().min(1),
  taskId: z.string().trim().min(1),
  branch: z.string().trim().min(1),
  ownerToken: z.string().min(16),
  fencingToken: fencingTokenSchema,
  lease: lockLeaseSchema,
  expiresAt: z.string().datetime(),
});
export type FileLock = z.infer<typeof fileLockSchema>;

export const publicFileLockSchema = fileLockSchema.omit({ ownerToken: true });
export type PublicFileLock = z.infer<typeof publicFileLockSchema>;

export const lockRequestSchema = z.object({
  repositoryId: z.string().trim().min(1),
  filePaths: z.array(z.string().min(1)).min(1),
  agentId: z.string().trim().min(1),
  taskId: z.string().trim().min(1),
  branch: z.string().trim().min(1),
  ownerToken: z.string().min(16).optional(),
  ttlMs: z.number().int().positive().optional(),
  casePolicy: pathCasePolicySchema.default('case-sensitive'),
  expectedFencingToken: fencingTokenSchema.optional(),
});
export type LockRequest = z.input<typeof lockRequestSchema>;
export type ParsedLockRequest = z.output<typeof lockRequestSchema>;

export const lockConflictHolderSchema = z.object({
  agentId: z.string().trim().min(1),
  taskId: z.string().trim().min(1),
  branch: z.string().trim().min(1),
  fencingToken: fencingTokenSchema,
  expiresAt: z.string().datetime().optional(),
});
export type LockConflictHolder = z.infer<typeof lockConflictHolderSchema>;

export const lockConflictSchema = z.object({
  repositoryId: z.string().trim().min(1),
  filePath: z.string().min(1),
  reason: z.enum(['FILE_LOCKED', 'FILE_RESERVED', 'RESERVATION_CONFLICT']),
  heldBy: lockConflictHolderSchema,
});
export type LockConflict = z.infer<typeof lockConflictSchema>;

export const lockResultSchema = z.discriminatedUnion('acquired', [
  z.object({
    acquired: z.literal(true),
    locks: z.array(fileLockSchema).min(1),
    conflicts: z.tuple([]),
  }),
  z.object({
    acquired: z.literal(false),
    locks: z.tuple([]),
    conflicts: z.array(lockConflictSchema).min(1),
  }),
]);
export type LockResult = z.infer<typeof lockResultSchema>;

export const reservationStateSchema = z.enum([
  'active',
  'handover_pending',
  'released',
  'cancelled',
  'integrated',
]);
export type ReservationState = z.infer<typeof reservationStateSchema>;

export const taskReservationSchema = z.object({
  reservationId: z.string().min(1),
  repositoryId: z.string().trim().min(1),
  filePath: z.string().min(1),
  casePolicy: pathCasePolicySchema,
  agentId: z.string().trim().min(1),
  taskId: z.string().trim().min(1),
  branch: z.string().trim().min(1),
  ownerToken: z.string().min(16),
  fencingToken: fencingTokenSchema,
  state: reservationStateSchema,
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  releasedAt: z.string().datetime().nullable().optional(),
});
export type TaskReservation = z.infer<typeof taskReservationSchema>;

export const publicTaskReservationSchema = taskReservationSchema.omit({ ownerToken: true });
export type PublicTaskReservation = z.infer<typeof publicTaskReservationSchema>;

export const reservationRequestSchema = z.object({
  repositoryId: z.string().trim().min(1),
  filePaths: z.array(z.string().min(1)).min(1),
  agentId: z.string().trim().min(1),
  taskId: z.string().trim().min(1),
  branch: z.string().trim().min(1),
  ownerToken: z.string().min(16).optional(),
  casePolicy: pathCasePolicySchema.default('case-sensitive'),
});
export type ReservationRequest = z.input<typeof reservationRequestSchema>;
export type ParsedReservationRequest = z.output<typeof reservationRequestSchema>;
