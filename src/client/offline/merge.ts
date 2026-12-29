type Fields = Record<string, unknown>;
const object = (v: unknown): v is Fields => v !== null && typeof v === "object" && !Array.isArray(v);
export function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => equal(v, b[i]));
  return (
    object(a) &&
    object(b) &&
    Object.keys(a).length === Object.keys(b).length &&
    Object.keys(a).every((k) => Object.hasOwn(b, k) && equal(a[k], b[k]))
  );
}

export type Conflict = { field: string; local: unknown; server: unknown };
// Three-way reconciliation. An absent array member means deletion. A week
// independently started on both machines has five initially blank days.
export function reconcile(
  base: unknown,
  local: unknown,
  remote: unknown,
  conflicts: Conflict[],
  field = "",
): unknown {
  if (equal(base, local)) return remote;
  if (equal(base, remote) || equal(local, remote)) return local;
  if (object(local) && object(remote)) {
    if (base === undefined && typeof local.weekStart === "string" && local.weekStart === remote.weekStart)
      base = { weekStart: local.weekStart, days: ["", "", "", "", ""] };
    if (object(base)) {
      const values: [string, unknown][] = [];
      for (const key of new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(remote)])) {
        const next = reconcile(
          base[key],
          local[key],
          remote[key],
          conflicts,
          field ? field + "." + key : key,
        );
        if (next !== undefined) values.push([key, next]);
      }
      return Object.fromEntries(values);
    }
  }
  if (Array.isArray(base) && Array.isArray(local) && Array.isArray(remote)) {
    if (field.endsWith(".days") && base.length === 5 && local.length === 5 && remote.length === 5) {
      const days = base;
      return local.map((v, i) =>
        reconcile(days[i], v, remote[i], conflicts, field + "." + ["Mon", "Tue", "Wed", "Thu", "Fri"][i]),
      );
    }
    const id = (row: Fields) => String(row.id ?? row.weekStart);
    if ([...base, ...local, ...remote].every((v) => object(v) && typeof (v.id ?? v.weekStart) === "string")) {
      const index = (rows: Fields[]) => new Map(rows.map((v) => [id(v), v]));
      const a = index(base),
        b = index(local),
        c = index(remote);
      const common = (rows: Fields[]) => rows.map(id).filter((key) => a.has(key) && b.has(key) && c.has(key));
      const ours = !equal(common(base), common(local));
      if (ours && !equal(common(base), common(remote)) && !equal(common(local), common(remote)))
        conflicts.push({ field: field + ".order", local: common(local), server: common(remote) });
      const keys = new Set(ours ? [...b.keys(), ...c.keys()] : [...c.keys(), ...b.keys()]);
      return [...keys]
        .map((k) => reconcile(a.get(k), b.get(k), c.get(k), conflicts, field + "[" + k + "]"))
        .filter((v) => v !== undefined);
    }
  }
  conflicts.push({ field, local, server: remote });
  return local;
}
