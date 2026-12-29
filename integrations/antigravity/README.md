# Connecting Google Antigravity to AgentSync (Local MCP)

This directory contains template configuration and agent instructions for connecting local Google Antigravity instances to the AgentSync Streamable HTTP MCP endpoint (`/mcp`).

## 1. Prerequisites

- Redis is running (`pnpm redis:up`)
- AgentSync server is running locally on `http://127.0.0.1:4000` (`pnpm dev` or `pnpm --filter @agentsync/server start`)
- `GET http://127.0.0.1:4000/health` returns `200 OK`

## 2. Issue Developer Credentials

Generate a separate credential for each developer with explicit repository access:

```bash
pnpm creds:issue --developer dev-alice --repos my-repo --label "Alice Workstation"
pnpm creds:issue --developer dev-bob --repos my-repo --label "Bob Workstation"
```

Copy the generated `token` (`ags_...`) immediately — it is stored only as a SHA-256 hash in Redis and cannot be retrieved later.

To list or revoke credentials:

```bash
pnpm creds:list
pnpm creds:revoke --id cred_<id>
```

## 3. Configure Antigravity MCP

Copy [`mcp_config.example.json`](./mcp_config.example.json) into your Antigravity MCP configuration (for example, `~/.gemini/antigravity/mcp_config.json`) and replace `REPLACE_WITH_AGENT_TOKEN` with your issued `ags_...` token:

```json
{
  "mcpServers": {
    "agentsync": {
      "serverUrl": "http://127.0.0.1:4000/mcp",
      "headers": {
        "Authorization": "Bearer REPLACE_WITH_AGENT_TOKEN"
      }
    }
  }
}
```

> **Security**: Never commit real tokens to Git. Keep `mcp_config.json` outside version control. For future remote (non-localhost) deployments, terminate TLS and set `REQUIRE_HTTPS=true` and `MCP_ALLOWED_HOSTS` on the server.

## 4. Install Agent Instructions

Copy or reference [`AGENTS.md`](./AGENTS.md) in the target repository so every Antigravity session follows the AgentSync registration, reservation, locking, and completion workflow.

## 5. Troubleshooting

| Symptom | Cause | Resolution |
| --- | --- | --- |
| `401 Unauthorized` | Missing, malformed, invalid, or revoked Bearer token | Re-check `Authorization: Bearer <token>` header or issue a new credential with `pnpm creds:issue` |
| `403 INVALID_HOST` / `403 INVALID_ORIGIN` | Request `Host` or `Origin` header not in allowlist | Connect via `http://127.0.0.1:4000/mcp` or configure `MCP_ALLOWED_HOSTS` / `MCP_ALLOWED_ORIGINS` in `.env` |
| `403 REPOSITORY_ACCESS_DENIED` | Credential does not grant access to `repositoryId` | Issue a credential whose `--repos` list includes the target repository ID |
| `429 RATE_LIMIT_EXCEEDED` | Client exceeded `MCP_RATE_LIMIT_MAX_REQUESTS` | Respect the `Retry-After` header or tune rate-limit settings in `.env` |
| `503 REDIS_UNAVAILABLE` | Redis container is down or unreachable | Start Redis (`pnpm redis:up`) and verify `GET http://127.0.0.1:4000/health` |
