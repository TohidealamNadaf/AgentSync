# AgentSync

Centralized multi-agent collaborative coding system enabling multiple Google Antigravity instances across different machines to work on separate Git branches of the same repository while preventing conflicting code modifications.

## Monorepo Structure

```text
agentsync/
├── apps/
│   ├── server/        # Express + TypeScript coordination API server
│   ├── client/        # Reserved for client / agent integration
│   └── dashboard/     # Reserved for Angular dashboard (not yet initialized)
├── packages/
│   └── shared/        # Shared TypeScript types and contracts (@agentsync/shared)
├── docs/              # Architecture and design documentation
├── .env.example       # Environment variable template
├── .gitignore
├── docker-compose.yml # Local Redis service with persistent storage
├── eslint.config.mjs  # Shared ESLint flat configuration
├── pnpm-workspace.yaml
├── tsconfig.base.json # Strict shared TypeScript compiler configuration
└── package.json
```

## Prerequisites

- **Node.js** `>= 20.0.0`
- **pnpm** `>= 9.0.0`
- **Git**
- **Docker** (with Docker Compose v2) for running the local Redis instance

## Installation

1. Install workspace dependencies:

   ```bash
   pnpm install
   ```

2. Create your local `.env` file from the template:

   **Windows (PowerShell):**
   ```powershell
   Copy-Item .env.example .env
   ```

   **macOS / Linux:**
   ```bash
   cp .env.example .env
   ```

3. Build shared packages:

   ```bash
   pnpm build
   ```

## Environment Configuration

All configuration is validated at startup using Zod (`apps/server/src/config/env.ts`):

| Variable | Default | Description |
| --- | --- | --- |
| `NODE_ENV` | `development` | Runtime environment (`development`, `test`, `production`) |
| `HOST` | `127.0.0.1` | HTTP bind host |
| `PORT` | `4000` | HTTP server port |
| `LOG_LEVEL` | `info` | Pino log level (`fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent`) |
| `REDIS_PORT` | `6379` | Local host port exposed by Docker Compose (bound to `127.0.0.1` only) |
| `REDIS_URL` | `redis://127.0.0.1:6379` | Redis connection URL (required in `production`) |
| `REDIS_CONNECT_TIMEOUT_MS` | `5000` | Redis connection timeout in milliseconds |
| `LOCK_LEASE_TTL_MS` | `120000` | Default editing lease TTL in milliseconds |
| `LOCK_RENEW_INTERVAL_MS` | `20000` | Recommended client heartbeat renewal interval in milliseconds (must be `< LOCK_LEASE_TTL_MS`) |

See [docs/locking-and-reservations.md](./docs/locking-and-reservations.md) for the distributed file-locking and task-reservation architecture.

## Running Redis & the Server

### Start Redis (Docker Compose)

Redis is configured with AOF persistence (`agentsync_redis_data` volume) and exposed **only on `127.0.0.1`**.

```bash
pnpm redis:up
```

To view Redis logs or stop Redis:

```bash
pnpm redis:logs
pnpm redis:down
```

### Start the Server (Development)

```bash
pnpm dev
```

### Start the Server (Production Build)

```bash
pnpm build
pnpm --filter @agentsync/server start
```

### Verify Health Endpoint

```bash
curl http://127.0.0.1:4000/health
```

- Returns **`200 OK`** when both the server and Redis are healthy.
- Returns **`503 Service Unavailable`** with `"status": "degraded"` if Redis is unreachable.

## Available Scripts

| Command | Description |
| --- | --- |
| `pnpm dev` | Run `apps/server` in watch mode (`tsx watch`) |
| `pnpm build` | Compile all TypeScript workspace packages |
| `pnpm typecheck` | Run strict TypeScript type checks across workspaces |
| `pnpm lint` | Run ESLint across the repository |
| `pnpm test` | Run Vitest automated tests |
| `pnpm redis:up` | Start local Redis container via Docker Compose |
| `pnpm redis:down` | Stop local Redis container |
| `pnpm redis:logs` | Tail Redis container logs |
