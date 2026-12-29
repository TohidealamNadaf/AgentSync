import { z } from 'zod';

export const credentialStatusSchema = z.enum(['active', 'revoked']);
export type CredentialStatus = z.infer<typeof credentialStatusSchema>;

export const developerCredentialSchema = z.object({
  credentialId: z.string().min(1),
  developerId: z.string().trim().min(1),
  label: z.string().trim().min(1),
  tokenHash: z.string().min(64),
  tokenPrefix: z.string().min(4),
  allowedRepositories: z.array(z.string().trim().min(1)).min(1),
  status: credentialStatusSchema,
  createdAt: z.string().datetime(),
  revokedAt: z.string().datetime().nullable().optional(),
});
export type DeveloperCredential = z.infer<typeof developerCredentialSchema>;

export const publicDeveloperCredentialSchema = developerCredentialSchema.omit({
  tokenHash: true,
});
export type PublicDeveloperCredential = z.infer<typeof publicDeveloperCredentialSchema>;

export const authenticatedDeveloperSchema = z.object({
  credentialId: z.string().min(1),
  developerId: z.string().trim().min(1),
  label: z.string().trim().min(1),
  allowedRepositories: z.array(z.string().trim().min(1)).min(1),
});
export type AuthenticatedDeveloper = z.infer<typeof authenticatedDeveloperSchema>;
