import { sql, type SQL } from 'drizzle-orm'

export function conversationKeyExpr(tableRef = 'ar'): SQL {
  if (!/^[a-z_][a-z0-9_]*$/i.test(tableRef)) {
    throw new Error(`conversation-key: unsafe tableRef ${JSON.stringify(tableRef)}`)
  }
  return sql.raw(`COALESCE(${tableRef}.claude_session_id, ${tableRef}.instance_id::text)`)
}

// why(perf): an OR of two indexable equalities, because COALESCE(...) = key cannot be served by any attribution_record index.
export function unallocatedConversationSpendExpr(keyExpr: SQL, teammateExpr: SQL): SQL {
  return sql`COALESCE((
    SELECT SUM(ar.cost_usd) FROM attribution_record ar
     WHERE ar.teammate_id = ${teammateExpr}
       AND ar.project_id IS NULL
       AND (ar.claude_session_id = ${keyExpr}
            OR (ar.claude_session_id IS NULL AND ar.instance_id::text = ${keyExpr}))
  ), 0)`
}

const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

// why(perf): the same match as `conversationKeyExpr(ar) = key`, as two equalities an index can answer; the legacy arm (the key is the instance id) is cast to uuid so it is indexable too, and is dropped when the key cannot be one.
export function conversationKeyMatchSql(key: string, tableRef = 'ar'): SQL {
  if (!/^[a-z_][a-z0-9_]*$/i.test(tableRef)) {
    throw new Error(`conversation-key: unsafe tableRef ${JSON.stringify(tableRef)}`)
  }
  const t = sql.raw(tableRef)
  return CANONICAL_UUID.test(key)
    ? sql`(${t}.claude_session_id = ${key} OR (${t}.claude_session_id IS NULL AND ${t}.instance_id = ${key}::uuid))`
    : sql`${t}.claude_session_id = ${key}`
}

// why(perf): the many-keys form of conversationKeyMatchSql; an `instance_id::text` arm would leave the whole OR to a scan of every row the person ever had.
export function conversationKeysMatchSql(keys: readonly string[], tableRef = 'ar'): SQL {
  if (!/^[a-z_][a-z0-9_]*$/i.test(tableRef)) {
    throw new Error(`conversation-key: unsafe tableRef ${JSON.stringify(tableRef)}`)
  }
  const t = sql.raw(tableRef)
  const sessions = sql`${t}.claude_session_id = ANY(${sql.param([...keys])}::text[])`
  const instances = keys.filter((k) => CANONICAL_UUID.test(k))
  return instances.length > 0
    ? sql`(${sessions} OR (${t}.claude_session_id IS NULL AND ${t}.instance_id = ANY(${sql.param(instances)}::uuid[])))`
    : sessions
}
