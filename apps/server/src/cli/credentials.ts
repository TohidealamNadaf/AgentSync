import { loadDotEnv, parseEnv } from '../config/env.js';
import { createCredentialService } from '../domain/auth/credential.service.js';
import { createLogger } from '../infrastructure/logger.js';
import { createRedisService } from '../infrastructure/redis.js';

function getArgValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) {
    return undefined;
  }
  return args[idx + 1];
}

function printUsage(): void {
  console.log(`AgentSync Credential Management CLI

Usage:
  pnpm creds:issue --developer <devId> --repos <repo1,repo2> [--label <label>]
  pnpm creds:revoke --id <credentialId>
  pnpm creds:list
`);
}

async function main(): Promise<void> {
  const [, , command, ...rest] = process.argv;

  if (!command || command === '--help' || command === '-h') {
    printUsage();
    return;
  }

  loadDotEnv();
  const env = parseEnv();
  const logger = createLogger({ NODE_ENV: 'test', LOG_LEVEL: 'silent' });

  const redis = createRedisService({
    url: env.REDIS_URL,
    connectTimeoutMs: env.REDIS_CONNECT_TIMEOUT_MS,
    logger,
  });

  await redis.connect();
  const credentialService = createCredentialService({ redis, logger });

  try {
    if (command === 'issue') {
      const developerId = getArgValue(rest, '--developer');
      const reposArg = getArgValue(rest, '--repos');
      const label = getArgValue(rest, '--label') ?? `${developerId ?? 'developer'}-local`;

      if (!developerId || !reposArg) {
        console.error('Error: --developer and --repos are required for "issue".');
        printUsage();
        process.exitCode = 1;
        return;
      }

      const allowedRepositories = reposArg
        .split(',')
        .map((r) => r.trim())
        .filter(Boolean);

      const issued = await credentialService.issueCredential({
        developerId,
        label,
        allowedRepositories,
      });

      console.log('Credential issued successfully (save this token now; it will not be shown again):');
      console.log(JSON.stringify(issued, null, 2));
      return;
    }

    if (command === 'revoke') {
      const credentialId = getArgValue(rest, '--id');
      if (!credentialId) {
        console.error('Error: --id is required for "revoke".');
        printUsage();
        process.exitCode = 1;
        return;
      }

      const revoked = await credentialService.revokeCredential(credentialId);
      if (!revoked) {
        console.error(`Credential "${credentialId}" not found.`);
        process.exitCode = 1;
        return;
      }

      console.log('Credential revoked:');
      console.log(JSON.stringify(revoked, null, 2));
      return;
    }

    if (command === 'list') {
      const credentials = await credentialService.listCredentials();
      console.log(JSON.stringify(credentials, null, 2));
      return;
    }

    console.error(`Unknown command: ${command}`);
    printUsage();
    process.exitCode = 1;
  } finally {
    await redis.disconnect();
  }
}

void main();
