# Distributed File Locking & Task Reservation Architecture

This document describes the Phase 2 coordination primitives in AgentSync: **ephemeral editing leases (file locks)** and **persistent task reservations**, backed by atomic Redis Lua scripts.

## 1. Core Concepts: Editing Lease vs. Task Reservation

AgentSync intentionally separates short-lived write exclusion from long-lived change ownership:

| Concept | Purpose | Expiration | Removed on Lease Expiry? |
| --- | --- | --- | --- |
| **Editing Lease (`FileLock`)** | Grants an active agent temporary exclusive permission to edit a file | Automatic Redis `PX` TTL (`LOCK_LEASE_TTL_MS`, default `120000ms`), extended via heartbeats (`LOCK_RENEW_INTERVAL_MS`, default `20000ms`) | Yes (by definition) |
| **Task Reservation (`TaskReservation`)** | Persists ownership of planned or unmerged changes across agent restarts, network pauses, or lease expiry | **No TTL** — persists until explicit authorized `released`, `cancelled`, `integrated`, or `handover` | **No** |

```mermaid
stateDiagram-v2
    [*] --> Reserved: reserveFile / reserveFiles
    Reserved --> ReservedAndLeased: acquireLock (authorized task + ownerToken)
    ReservedAndLeased --> Reserved: lease expires or releaseLock
    Reserved --> Reserved: handoverReservation (new task + higher fencingToken)
    Reserved --> Released: releaseReservation
    Reserved --> Cancelled: cancelReservation
    Reserved --> Integrated: markIntegrated
    Released --> [*]
    Cancelled --> [*]
    Integrated --> [*]
```

## 2. Lock Identity & Path Normalization

- Lock identity is strictly `(repositoryId, normalizedFilePath)` — **independent of Git branch**. Two agents on different branches cannot concurrently lock or reserve the same file.
- `normalizeRepoRelativePath` converts Windows backslashes (`\`) to POSIX forward slashes (`/`), collapses redundant separators and `.` segments, resolves internal `..` segments, and rejects:
  - Empty or control-character paths
  - POSIX absolute paths (`/etc/passwd`) and Windows root-relative paths (`\Windows`)
  - Windows drive-letter paths (`C:\...`, `c:/...`, `D:...`)
  - UNC paths (`\\server\share`, `//server/share`)
  - Repository escape traversals (`../...`, `a/../../b`)
- Case sensitivity is governed by an explicit `PathCasePolicy` (`case-sensitive` | `case-insensitive`), ensuring equivalent paths map to the exact same Redis key.

## 3. Redis Key Structure

All keys share a configurable namespace prefix (`agentsync` by default; isolated per-run UUID prefix in tests):

| Key Pattern | Redis Type | TTL | Purpose |
| --- | --- | --- | --- |
| `{prefix}:fencing:seq` | String (Integer) | None | Monotonically increasing global fencing token generator (`INCR`) |
| `{prefix}:lock:{encodedRepoId}:{normalizedPath}` | String (JSON `FileLock`) | `PX ttlMs` | Active editing lease for a single file |
| `{prefix}:locks:active` | Sorted Set (`ZSET`) | None | Global active lock index scored by `expiresAtMs` |
| `{prefix}:locks:repo:{encodedRepoId}` | Sorted Set (`ZSET`) | None | Per-repository active lock index scored by `expiresAtMs` |
| `{prefix}:reservation:{encodedRepoId}:{normalizedPath}` | String (JSON `TaskReservation`) | **None** | Persistent task reservation for a single file |
| `{prefix}:reservations:active` | Set (`SET`) | None | Global active reservation index |
| `{prefix}:reservations:repo:{encodedRepoId}` | Set (`SET`) | None | Per-repository active reservation index |
| `{prefix}:fencing:file:{encodedRepoId}:{normalizedPath}` | String (JSON metadata) | None | Highest `fencingToken` and SHA-256 hash of last `ownerToken` for stale-token & expired-lease diagnostics |

## 4. Atomicity & Concurrency Guarantees

- **No GET-then-SET races**: Acquisition, renewal, release, reservation creation, and reservation state transitions execute inside single Redis Lua scripts (`EVAL`).
- **All-or-nothing multi-file acquisition**: `ACQUIRE_LOCKS_LUA` validates all requested files (both reservations and active locks) in Phase 1 before mutating any key in Phase 2. If any file conflicts, zero locks are created.
- **Idempotency**: Repeated acquisition requests from the same valid `(agentId, taskId, ownerToken)` safely extend the existing lease without self-conflicting or rotating the fencing token.
- **Fail-closed on Redis outage**: If the Redis client is not ready or an operation fails, services throw `REDIS_UNAVAILABLE` and never grant write permissions.

## 5. Security Boundaries & Fencing Token Limitations

- **Internal services only (Phase 2)**: No unauthenticated HTTP endpoints are exposed for lock or reservation mutations.
- **Secret hygiene**: Ownership tokens are generated with 256 bits of CSPRNG entropy (`crypto.randomBytes(32)`), omitted from `LockConflict` payloads, hashed with SHA-256 in metadata keys, and never written to structured logs.
- **Fencing token enforcement boundary**: Monotonically increasing fencing tokens **only prevent split-brain/stale writes when downstream mutation and integration boundaries validate them** (for example, rejecting any write, patch application, or branch integration whose fencing token is lower than the highest token already accepted for that file). Without downstream validation, fencing tokens are advisory metadata rather than a hard storage barrier.

## 6. Known Limitations

1. **Single-node Redis durability**: Redis AOF (`--appendonly yes`) minimizes data loss on restart, but a single Redis instance does not provide multi-node Raft/Paxos consensus. If Redis failover is introduced later, asynchronous replication can lose recently acknowledged locks.
2. **Wall-clock timestamps vs. Redis TTL**: Expiration enforcement relies on Redis `PX` relative TTL (monotonic on the Redis server), while ISO `expiresAt` timestamps and `ZSET` index scores use the Node.js server clock.
3. **Manual integration confirmation**: `markIntegrated` is an explicit domain transition; automated GitHub merge detection is intentionally deferred to a later phase.
