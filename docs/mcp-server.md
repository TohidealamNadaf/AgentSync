# AgentSync MCP Server Architecture

## 1. SDK & Protocol Compatibility

- **SDK**: `@modelcontextprotocol/sdk@1.32.3`
- **Transport**: Stateless Streamable HTTP (`StreamableHTTPServerTransport` with `sessionIdGenerator: undefined`, `enableJsonResponse: true`) mounted at `POST /mcp` on the existing Express 5 server.
- **Runtime compatibility**: Verified with Node.js `v26.13.0`, TypeScript `5.9.3`, Express `5.3.0`, and Zod `3.25.76`.
- **Stateless rationale**: Every HTTP `POST /mcp` request is authenticated via `Authorization: Bearer <token>`, instantiates a request-scoped `McpServer` bound to the verified `AuthenticatedDeveloper` context, and delegates all persistent coordination state to Redis. No in-memory session state is retained between requests. `GET /mcp` and `DELETE /mcp` return `405 Method Not Allowed`.

## 2. Authentication & Authorization Boundaries

1. **Transport Security (`mcp-security.ts`)**:
   - **Host header validation**: Rejects requests whose `Host` is not in `MCP_ALLOWED_HOSTS` (default `127.0.0.1,localhost,::1`) to mitigate DNS rebinding attacks.
   - **Origin header validation**: Validates any `Origin` header against `MCP_ALLOWED_ORIGINS` (or localhost origins in local development).
   - **HTTPS enforcement**: Controlled by `REQUIRE_HTTPS=true` for remote deployments.
   - **Request-size & rate limits**: Enforces `MCP_MAX_BODY_SIZE` (`256kb` default) and per-credential rate limiting (`MCP_RATE_LIMIT_MAX_REQUESTS` per `MCP_RATE_LIMIT_WINDOW_MS`).
2. **Credential Storage & Identity**:
   - Developer tokens (`ags_<256-bit base64url>`) are generated via CSPRNG and stored in Redis **only as SHA-256 hashes** (`{prefix}:auth:hash:{sha256}`).
   - `developerId` is always derived from the verified Bearer credential — never trusted from tool arguments.
   - Every tool checks `assertRepositoryAccess(auth, repositoryId)` before reading or mutating repository state.
3. **Agent, Task & Lock Ownership Isolation**:
   - `agentId` is bound to `auth.developerId` on registration; another developer cannot register or heartbeat an existing `agentId`.
   - Each task stores a server-internal `internalOwnerToken` (256-bit CSPRNG) in Redis that is **never returned** in any MCP response or logged (enforced via Pino `redact` rules and sanitized `PublicFileLock` / `PublicTaskReservation` schemas).
   - Lock/reservation mutations validate `(developerId -> agentId -> taskId)` ownership before delegating to Phase 2 Redis Lua services with `task.internalOwnerToken`.

## 3. Registered MCP Tools (18)

| Category | Tools |
| --- | --- |
| **Project & Agent** | `get_project_context`, `register_agent`, `list_active_agents`, `heartbeat` |
| **Task** | `begin_task`, `get_active_tasks`, `get_task`, `update_task_status`, `complete_task`, `cancel_task` |
| **File Coordination** | `reserve_files`, `acquire_file_locks`, `renew_file_locks`, `release_file_locks`, `check_file_access`, `list_file_locks`, `list_file_reservations`, `check_conflicts` |

## 4. Known Limitations

- **Rate limiter scope**: The MVP rate limiter is in-memory per server process; multi-replica deployments should move rate limiting to Redis.
- **No SSE server-push notifications**: Stateless Streamable HTTP does not maintain persistent `GET /mcp` SSE streams; agents poll via `get_project_context`, `check_conflicts`, and `heartbeat`.
- **No automated GitHub merge detection or Antigravity edit hooks**: Deferred to later phases; `complete_task` marks tasks `ready_for_review` while preserving persistent reservations.
- **Live Antigravity IDE connection**: Protocol compliance is verified via the official `@modelcontextprotocol/sdk` `Client` + `StreamableHTTPClientTransport`; an actual Antigravity IDE client connection must be verified separately once configured locally.
