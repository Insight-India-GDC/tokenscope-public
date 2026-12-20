export function rawLogins(raw: unknown): string[] {
  const out = new Set<string>()
  const visit = (v: unknown) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return
    const login = (v as { login?: unknown }).login
    if (typeof login === 'string' && login.trim() !== '') out.add(login.trim().toLowerCase())
  }
  if (Array.isArray(raw)) raw.forEach(visit)
  else visit(raw)
  return [...out]
}

export interface DayLine {
  key: string
  logins: string[]
}

export interface DayRow {
  id: string
  key: string
  logins: string[]
  live: boolean
  later: boolean
}

export interface DayDecision {
  replaced: Array<{ lines: number[]; retire: string[]; stamp: string[] }>
  held: number
}

export function decideCopilotDay(args: {
  lines: DayLine[]
  rows: DayRow[]
  asserted: ReadonlySet<string>
  heldTeammates?: ReadonlySet<string>
  countUntouched?: boolean
}): DayDecision {
  const { lines, asserted } = args
  const teammateOf = (key: string) => key.slice(0, key.indexOf('|'))
  const live = args.rows.filter((r) => r.live)
  const n = lines.length + live.length
  const parent = Array.from({ length: n }, (_, i) => i)
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]!]!
      i = parent[i]!
    }
    return i
  }
  const union = (a: number, b: number) => {
    const ra = find(a)
    const rb = find(b)
    if (ra !== rb) parent[rb] = ra
  }
  const firstByLink = new Map<string, number>()
  const link = (tag: string, node: number) => {
    const seen = firstByLink.get(tag)
    if (seen === undefined) firstByLink.set(tag, node)
    else union(seen, node)
  }
  const nodeKey = (i: number) => (i < lines.length ? lines[i]!.key : live[i - lines.length]!.key)
  const nodeLogins = (i: number) => (i < lines.length ? lines[i]!.logins : live[i - lines.length]!.logins)
  for (let i = 0; i < n; i++) {
    // why(invariant): a line and a row with the same key write the same row, so they are decided together even when they share no login.
    link(`key:${nodeKey(i)}`, i)
    for (const login of nodeLogins(i)) link(`login:${login}`, i)
  }

  const components = new Map<number, number[]>()
  for (let i = 0; i < n; i++) {
    const root = find(i)
    const list = components.get(root) ?? []
    list.push(i)
    components.set(root, list)
  }

  const rowsByLogin = new Map<string, DayRow[]>()
  for (const r of args.rows) {
    for (const l of r.logins) {
      const list = rowsByLogin.get(l) ?? []
      list.push(r)
      rowsByLogin.set(l, list)
    }
  }
  const order = new Map(args.rows.map((r, i) => [r, i] as const))
  const heldRow = (r: DayRow) => args.heldTeammates?.has(teammateOf(r.key)) === true
  const covered = new Set<string>()
  const blocked = new Set<string>()
  for (const [l, rs] of rowsByLogin) if (rs.some((r) => r.later || heldRow(r))) blocked.add(l)

  const decision: DayDecision = { replaced: [], held: 0 }
  for (const nodes of components.values()) {
    const logins = new Set<string>()
    for (const i of nodes) for (const l of nodeLogins(i)) logins.add(l)
    for (const l of logins) covered.add(l)
    const lineIdx = nodes.filter((i) => i < lines.length)
    const rowNodes = nodes.filter((i) => i >= lines.length).map((i) => live[i - lines.length]!)
    const allAsserted = [...logins].every((l) => asserted.has(l))
    const anyAsserted = [...logins].some((l) => asserted.has(l))
    const touched = lineIdx.length > 0 || anyAsserted
    // why(invariant): a stored group whose logins the adapter did not fetch stays as stored, and is counted so it can be seen.
    if (!touched) {
      if (args.countUntouched) decision.held += 1
      continue
    }
    const named = new Set<DayRow>(rowNodes)
    for (const l of logins) for (const r of rowsByLogin.get(l) ?? []) named.add(r)
    // why(invariant): a later run fetched later, so its figures stand; superseded rows count too, or an earlier fetch would undo a later correction to $0.
    const stale = [...named].some((r) => r.later)
    const personHeld = nodes.some((i) => args.heldTeammates?.has(teammateOf(nodeKey(i))) === true)
    if (!allAsserted || stale || personHeld) {
      decision.held += 1
      continue
    }
    const lineKeys = new Set(lineIdx.map((i) => lines[i]!.key))
    decision.replaced.push({
      lines: lineIdx,
      // why(invariant): rewritten is judged by key, never by what a write reports, so an unchanged category is not retired.
      retire: rowNodes.filter((r) => r.logins.length > 0 && !lineKeys.has(r.key)).map((r) => r.id),
      // why(invariant): every stored row of a replaced group, unchanged ones included, takes this run, so an earlier fetch committing later is held.
      stamp: [...named].sort((a, b) => order.get(a)! - order.get(b)!).map((r) => r.id),
    })
  }

  // why(invariant): a login asserted with no usage whose rows are all superseded forms no group, yet its rows take this run too, or an earlier fetch committing later would restore them.
  const quiet = args.rows.filter(
    (r) =>
      !r.live &&
      r.logins.length > 0 &&
      r.logins.every((l) => asserted.has(l) && !covered.has(l)) &&
      !heldRow(r) &&
      !r.logins.some((l) => blocked.has(l)),
  )
  if (quiet.length > 0) decision.replaced.push({ lines: [], retire: [], stamp: quiet.map((r) => r.id) })
  return decision
}
