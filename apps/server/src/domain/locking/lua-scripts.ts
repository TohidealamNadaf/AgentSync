/**
 * Atomic Redis Lua scripts for distributed file locking and task reservations.
 *
 * Every multi-key check-and-set executes inside a single Lua script invocation,
 * eliminating TOCTOU race conditions and preventing partial multi-file locks.
 */

export const ACQUIRE_LOCKS_LUA = `
local fencingSeqKey = KEYS[1]
local activeLocksKey = KEYS[2]
local repoLocksKey = KEYS[3]

local nowIso = ARGV[1]
local ttlMs = tonumber(ARGV[2])
local expiresAtMs = tonumber(ARGV[3])
local expiresAtIso = ARGV[4]
local repositoryId = ARGV[5]
local agentId = ARGV[6]
local taskId = ARGV[7]
local branch = ARGV[8]
local ownerToken = ARGV[9]
local ownerTokenHash = ARGV[10]
local casePolicy = ARGV[11]
local expectedFencingTokenStr = ARGV[12]
local fileCount = tonumber(ARGV[13])

local expectedFencingToken = nil
if expectedFencingTokenStr ~= '' then
  expectedFencingToken = tonumber(expectedFencingTokenStr)
end

local conflicts = {}
local existingLocks = {}

-- Phase 1: Validate all requested files without mutating any state.
for i = 1, fileCount do
  local keyBase = 3 + (i - 1) * 3
  local lockKey = KEYS[keyBase + 1]
  local reservationKey = KEYS[keyBase + 2]
  local fencingMetaKey = KEYS[keyBase + 3]

  local argBase = 13 + (i - 1) * 2
  local filePath = ARGV[argBase + 1]

  -- Check persistent task reservation first.
  local rawRes = redis.call('GET', reservationKey)
  if rawRes then
    local res = cjson.decode(rawRes)
    if res.state == 'active' or res.state == 'handover_pending' then
      local isAuthorizedTaskOwner = (res.taskId == taskId and res.ownerToken == ownerToken)
      if not isAuthorizedTaskOwner then
        table.insert(conflicts, {
          repositoryId = repositoryId,
          filePath = filePath,
          reason = 'FILE_RESERVED',
          heldBy = {
            agentId = res.agentId,
            taskId = res.taskId,
            branch = res.branch,
            fencingToken = res.fencingToken
          }
        })
      end
    end
  end

  -- Check active editing lease.
  local rawLock = redis.call('GET', lockKey)
  if rawLock then
    local existing = cjson.decode(rawLock)
    local isSameOwner = (
      existing.ownerToken == ownerToken and
      existing.taskId == taskId and
      existing.agentId == agentId
    )
    if isSameOwner then
      if expectedFencingToken and expectedFencingToken < existing.fencingToken then
        return cjson.encode({
          ok = false,
          error = 'STALE_FENCING_TOKEN',
          filePath = filePath,
          currentToken = existing.fencingToken
        })
      end
      existingLocks[i] = existing
    else
      if expectedFencingToken and expectedFencingToken < existing.fencingToken then
        return cjson.encode({
          ok = false,
          error = 'STALE_FENCING_TOKEN',
          filePath = filePath,
          currentToken = existing.fencingToken
        })
      end
      table.insert(conflicts, {
        repositoryId = repositoryId,
        filePath = filePath,
        reason = 'FILE_LOCKED',
        heldBy = {
          agentId = existing.agentId,
          taskId = existing.taskId,
          branch = existing.branch,
          fencingToken = existing.fencingToken,
          expiresAt = existing.expiresAt
        }
      })
    end
  elseif expectedFencingToken then
    local rawMeta = redis.call('GET', fencingMetaKey)
    if rawMeta then
      local meta = cjson.decode(rawMeta)
      if meta.lastFencingToken and expectedFencingToken < meta.lastFencingToken then
        return cjson.encode({
          ok = false,
          error = 'STALE_FENCING_TOKEN',
          filePath = filePath,
          currentToken = meta.lastFencingToken
        })
      end
    end
  end
end

if #conflicts > 0 then
  return cjson.encode({
    ok = false,
    conflicts = conflicts
  })
end

-- Phase 2: All files passed validation; acquire or idempotently renew atomically.
local acquiredLocks = {}
for i = 1, fileCount do
  local keyBase = 3 + (i - 1) * 3
  local lockKey = KEYS[keyBase + 1]
  local fencingMetaKey = KEYS[keyBase + 3]

  local argBase = 13 + (i - 1) * 2
  local filePath = ARGV[argBase + 1]
  local member = ARGV[argBase + 2]

  local lockObj
  if existingLocks[i] then
    lockObj = existingLocks[i]
    lockObj.branch = branch
    lockObj.casePolicy = casePolicy
    lockObj.lease.ttlMs = ttlMs
    lockObj.lease.renewedAt = nowIso
    lockObj.lease.expiresAt = expiresAtIso
    lockObj.expiresAt = expiresAtIso
  else
    local token = redis.call('INCR', fencingSeqKey)
    lockObj = {
      repositoryId = repositoryId,
      filePath = filePath,
      casePolicy = casePolicy,
      agentId = agentId,
      taskId = taskId,
      branch = branch,
      ownerToken = ownerToken,
      fencingToken = token,
      lease = {
        ttlMs = ttlMs,
        acquiredAt = nowIso,
        renewedAt = nowIso,
        expiresAt = expiresAtIso
      },
      expiresAt = expiresAtIso
    }
    redis.call('SET', fencingMetaKey, cjson.encode({
      lastFencingToken = token,
      lastOwnerHash = ownerTokenHash,
      lastTaskId = taskId
    }))
  end

  redis.call('SET', lockKey, cjson.encode(lockObj), 'PX', ttlMs)
  redis.call('ZADD', activeLocksKey, expiresAtMs, member)
  redis.call('ZADD', repoLocksKey, expiresAtMs, member)

  table.insert(acquiredLocks, lockObj)
end

return cjson.encode({
  ok = true,
  locks = acquiredLocks
})
`;

export const RENEW_LOCK_LUA = `
local lockKey = KEYS[1]
local activeLocksKey = KEYS[2]
local repoLocksKey = KEYS[3]
local fencingMetaKey = KEYS[4]

local nowIso = ARGV[1]
local ttlMs = tonumber(ARGV[2])
local expiresAtMs = tonumber(ARGV[3])
local expiresAtIso = ARGV[4]
local ownerToken = ARGV[5]
local ownerTokenHash = ARGV[6]
local expectedFencingTokenStr = ARGV[7]
local member = ARGV[8]

local expectedFencingToken = nil
if expectedFencingTokenStr ~= '' then
  expectedFencingToken = tonumber(expectedFencingTokenStr)
end

local rawLock = redis.call('GET', lockKey)
if not rawLock then
  local rawMeta = redis.call('GET', fencingMetaKey)
  if rawMeta then
    local meta = cjson.decode(rawMeta)
    if expectedFencingToken and meta.lastFencingToken and expectedFencingToken < meta.lastFencingToken then
      return cjson.encode({
        ok = false,
        error = 'STALE_FENCING_TOKEN',
        currentToken = meta.lastFencingToken
      })
    end
    if meta.lastOwnerHash == ownerTokenHash then
      return cjson.encode({ ok = false, error = 'LEASE_EXPIRED' })
    end
  end
  return cjson.encode({ ok = false, error = 'LOCK_NOT_FOUND' })
end

local lockObj = cjson.decode(rawLock)
if lockObj.ownerToken ~= ownerToken then
  if expectedFencingToken and expectedFencingToken < lockObj.fencingToken then
    return cjson.encode({
      ok = false,
      error = 'STALE_FENCING_TOKEN',
      currentToken = lockObj.fencingToken
    })
  end
  return cjson.encode({ ok = false, error = 'LOCK_OWNERSHIP_MISMATCH' })
end

if expectedFencingToken and expectedFencingToken < lockObj.fencingToken then
  return cjson.encode({
    ok = false,
    error = 'STALE_FENCING_TOKEN',
    currentToken = lockObj.fencingToken
  })
end

lockObj.lease.ttlMs = ttlMs
lockObj.lease.renewedAt = nowIso
lockObj.lease.expiresAt = expiresAtIso
lockObj.expiresAt = expiresAtIso

redis.call('SET', lockKey, cjson.encode(lockObj), 'PX', ttlMs)
redis.call('ZADD', activeLocksKey, expiresAtMs, member)
redis.call('ZADD', repoLocksKey, expiresAtMs, member)

return cjson.encode({
  ok = true,
  lock = lockObj
})
`;

export const RELEASE_LOCK_LUA = `
local lockKey = KEYS[1]
local activeLocksKey = KEYS[2]
local repoLocksKey = KEYS[3]
local fencingMetaKey = KEYS[4]

local ownerToken = ARGV[1]
local ownerTokenHash = ARGV[2]
local expectedFencingTokenStr = ARGV[3]
local member = ARGV[4]

local expectedFencingToken = nil
if expectedFencingTokenStr ~= '' then
  expectedFencingToken = tonumber(expectedFencingTokenStr)
end

local rawLock = redis.call('GET', lockKey)
if not rawLock then
  local rawMeta = redis.call('GET', fencingMetaKey)
  if rawMeta then
    local meta = cjson.decode(rawMeta)
    if expectedFencingToken and meta.lastFencingToken and expectedFencingToken < meta.lastFencingToken then
      return cjson.encode({
        ok = false,
        error = 'STALE_FENCING_TOKEN',
        currentToken = meta.lastFencingToken
      })
    end
    if meta.lastOwnerHash == ownerTokenHash then
      return cjson.encode({ ok = false, error = 'LEASE_EXPIRED' })
    end
  end
  return cjson.encode({ ok = false, error = 'LOCK_NOT_FOUND' })
end

local lockObj = cjson.decode(rawLock)
if lockObj.ownerToken ~= ownerToken then
  if expectedFencingToken and expectedFencingToken < lockObj.fencingToken then
    return cjson.encode({
      ok = false,
      error = 'STALE_FENCING_TOKEN',
      currentToken = lockObj.fencingToken
    })
  end
  return cjson.encode({ ok = false, error = 'LOCK_OWNERSHIP_MISMATCH' })
end

if expectedFencingToken and expectedFencingToken < lockObj.fencingToken then
  return cjson.encode({
    ok = false,
    error = 'STALE_FENCING_TOKEN',
    currentToken = lockObj.fencingToken
  })
end

redis.call('DEL', lockKey)
redis.call('ZREM', activeLocksKey, member)
redis.call('ZREM', repoLocksKey, member)

return cjson.encode({
  ok = true,
  lock = lockObj
})
`;

export const ACQUIRE_RESERVATIONS_LUA = `
local fencingSeqKey = KEYS[1]
local activeResKey = KEYS[2]
local repoResKey = KEYS[3]

local nowIso = ARGV[1]
local repositoryId = ARGV[2]
local agentId = ARGV[3]
local taskId = ARGV[4]
local branch = ARGV[5]
local ownerToken = ARGV[6]
local ownerTokenHash = ARGV[7]
local casePolicy = ARGV[8]
local fileCount = tonumber(ARGV[9])

local conflicts = {}
local existingReservations = {}

-- Phase 1: Validate all requested files without mutating state.
for i = 1, fileCount do
  local keyBase = 3 + (i - 1) * 3
  local reservationKey = KEYS[keyBase + 1]
  local lockKey = KEYS[keyBase + 2]

  local argBase = 9 + (i - 1) * 3
  local filePath = ARGV[argBase + 1]

  local rawRes = redis.call('GET', reservationKey)
  if rawRes then
    local existing = cjson.decode(rawRes)
    if existing.state == 'active' or existing.state == 'handover_pending' then
      local isSameOwner = (existing.taskId == taskId and existing.ownerToken == ownerToken)
      if isSameOwner then
        existingReservations[i] = existing
      else
        table.insert(conflicts, {
          repositoryId = repositoryId,
          filePath = filePath,
          reason = 'RESERVATION_CONFLICT',
          heldBy = {
            agentId = existing.agentId,
            taskId = existing.taskId,
            branch = existing.branch,
            fencingToken = existing.fencingToken
          }
        })
      end
    end
  end

  local rawLock = redis.call('GET', lockKey)
  if rawLock then
    local existingLock = cjson.decode(rawLock)
    local isSameLockOwner = (existingLock.taskId == taskId and existingLock.ownerToken == ownerToken)
    if not isSameLockOwner then
      table.insert(conflicts, {
        repositoryId = repositoryId,
        filePath = filePath,
        reason = 'FILE_LOCKED',
        heldBy = {
          agentId = existingLock.agentId,
          taskId = existingLock.taskId,
          branch = existingLock.branch,
          fencingToken = existingLock.fencingToken,
          expiresAt = existingLock.expiresAt
        }
      })
    end
  end
end

if #conflicts > 0 then
  return cjson.encode({
    ok = false,
    conflicts = conflicts
  })
end

-- Phase 2: Persist reservations without TTL.
local reservations = {}
for i = 1, fileCount do
  local keyBase = 3 + (i - 1) * 3
  local reservationKey = KEYS[keyBase + 1]
  local fencingMetaKey = KEYS[keyBase + 3]

  local argBase = 9 + (i - 1) * 3
  local filePath = ARGV[argBase + 1]
  local member = ARGV[argBase + 2]
  local reservationId = ARGV[argBase + 3]

  local resObj
  if existingReservations[i] then
    resObj = existingReservations[i]
    resObj.branch = branch
    resObj.updatedAt = nowIso
    redis.call('SET', reservationKey, cjson.encode(resObj))
  else
    local token = redis.call('INCR', fencingSeqKey)
    resObj = {
      reservationId = reservationId,
      repositoryId = repositoryId,
      filePath = filePath,
      casePolicy = casePolicy,
      agentId = agentId,
      taskId = taskId,
      branch = branch,
      ownerToken = ownerToken,
      fencingToken = token,
      state = 'active',
      createdAt = nowIso,
      updatedAt = nowIso,
      releasedAt = cjson.null
    }
    redis.call('SET', reservationKey, cjson.encode(resObj))
    redis.call('SET', fencingMetaKey, cjson.encode({
      lastFencingToken = token,
      lastOwnerHash = ownerTokenHash,
      lastTaskId = taskId
    }))
  end

  redis.call('SADD', activeResKey, member)
  redis.call('SADD', repoResKey, member)
  table.insert(reservations, resObj)
end

return cjson.encode({
  ok = true,
  reservations = reservations
})
`;

export const TRANSITION_RESERVATION_LUA = `
local reservationKey = KEYS[1]
local activeResKey = KEYS[2]
local repoResKey = KEYS[3]
local lockKey = KEYS[4]
local activeLocksKey = KEYS[5]
local repoLocksKey = KEYS[6]
local fencingSeqKey = KEYS[7]
local fencingMetaKey = KEYS[8]

local action = ARGV[1]
local nowIso = ARGV[2]
local ownerToken = ARGV[3]
local expectedFencingTokenStr = ARGV[4]
local member = ARGV[5]
local newAgentId = ARGV[6]
local newTaskId = ARGV[7]
local newBranch = ARGV[8]
local newOwnerToken = ARGV[9]
local newOwnerTokenHash = ARGV[10]

local expectedFencingToken = nil
if expectedFencingTokenStr ~= '' then
  expectedFencingToken = tonumber(expectedFencingTokenStr)
end

local rawRes = redis.call('GET', reservationKey)
if not rawRes then
  return cjson.encode({ ok = false, error = 'LOCK_NOT_FOUND' })
end

local resObj = cjson.decode(rawRes)
if resObj.ownerToken ~= ownerToken then
  if expectedFencingToken and expectedFencingToken < resObj.fencingToken then
    return cjson.encode({
      ok = false,
      error = 'STALE_FENCING_TOKEN',
      currentToken = resObj.fencingToken
    })
  end
  return cjson.encode({ ok = false, error = 'LOCK_OWNERSHIP_MISMATCH' })
end

if expectedFencingToken and expectedFencingToken < resObj.fencingToken then
  return cjson.encode({
    ok = false,
    error = 'STALE_FENCING_TOKEN',
    currentToken = resObj.fencingToken
  })
end

if action == 'handover' then
  -- If the outgoing owner holds an active editing lease, release it so the incoming
  -- owner acquires a fresh lease with a strictly higher fencing token.
  local rawLock = redis.call('GET', lockKey)
  if rawLock then
    local lockObj = cjson.decode(rawLock)
    if lockObj.ownerToken ~= ownerToken then
      return cjson.encode({ ok = false, error = 'FILE_LOCKED' })
    end
    redis.call('DEL', lockKey)
    redis.call('ZREM', activeLocksKey, member)
    redis.call('ZREM', repoLocksKey, member)
  end

  local token = redis.call('INCR', fencingSeqKey)
  resObj.agentId = newAgentId
  resObj.taskId = newTaskId
  resObj.branch = newBranch
  resObj.ownerToken = newOwnerToken
  resObj.fencingToken = token
  resObj.state = 'active'
  resObj.updatedAt = nowIso

  redis.call('SET', reservationKey, cjson.encode(resObj))
  redis.call('SET', fencingMetaKey, cjson.encode({
    lastFencingToken = token,
    lastOwnerHash = newOwnerTokenHash,
    lastTaskId = newTaskId
  }))

  return cjson.encode({
    ok = true,
    reservation = resObj
  })
end

-- Terminal transitions: released, cancelled, integrated
resObj.state = action
resObj.updatedAt = nowIso
resObj.releasedAt = nowIso

redis.call('DEL', reservationKey)
redis.call('SREM', activeResKey, member)
redis.call('SREM', repoResKey, member)

return cjson.encode({
  ok = true,
  reservation = resObj
})
`;
