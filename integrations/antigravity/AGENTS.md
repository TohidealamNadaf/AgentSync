# AgentSync Coordination Instructions for Google Antigravity

When working in a repository coordinated by **AgentSync**, you MUST follow this workflow on every task to prevent conflicting edits across parallel Antigravity instances and Git branches.

## Mandatory Workflow

1. **Register your session**
   - At the start of a session, call `register_agent` with the current `repositoryId`, your `deviceId`, current Git `branch`, and `headCommitSha`.
   - Call `heartbeat` periodically during long-running work to keep your presence `online`.

2. **Inspect project context and active tasks**
   - Call `get_project_context` or `get_active_tasks` to see which agents, branches, files, and reservations are currently active.

3. **Register intended changes before touching code**
   - Call `begin_task` with your `agentId`, a clear `title`, `description`, `branch`, `baseCommitSha`, and `plannedFiles`.

4. **Check for conflicts and reserve files**
   - Call `check_conflicts` and `reserve_files` for all repository-relative files you intend to modify.
   - **Respect other agents' reservations.** If a file is reserved or locked by another task, do NOT modify it, do NOT attempt to release another agent's lock, and do NOT work around the conflict on another branch. Report the conflict and either coordinate a handover or choose non-overlapping files.

5. **Acquire valid editing leases before modifying any file**
   - Call `acquire_file_locks` atomically for the files you are about to edit and record the returned `fencingToken` for each file.
   - Before editing a file (especially after pauses or long operations), verify write permission with `check_file_access` using your `fencingToken`.
   - Renew active leases with `renew_file_locks` before they expire.

6. **Stop editing immediately if access cannot be verified**
   - If `acquire_file_locks` fails, `check_file_access` returns `allowed: false`, or the AgentSync MCP server / Redis is unreachable (`REDIS_UNAVAILABLE`), **stop editing immediately**. Never assume write permission when coordination state cannot be verified.

7. **Preserve existing changes**
   - Never overwrite, revert, or discard unrelated work or unmerged changes belonging to other tasks or branches.

8. **Complete your task without prematurely releasing reservations**
   - When your edits are finished, optionally release your short-lived editing leases via `release_file_locks`, update progress with `update_task_status`, and call `complete_task` to mark the task `ready_for_review`.
   - **Do NOT release or cancel persistent file reservations on task completion.** Reservations must remain active until your branch is confirmed integrated. Only call `cancel_task` if the task is genuinely abandoned.
