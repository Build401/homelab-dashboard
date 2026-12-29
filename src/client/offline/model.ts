import {
  bookmarkInputSchema,
  homepageDataSchema,
  type BookmarkInput,
  type HomepageSnapshot,
} from "../../shared/homepage";
import { syncId } from "../../shared/syncId";
import type {
  DashboardDto,
  DashboardResource,
  HealthCheckDto,
  SystemSettingsDto,
  ApiWidgetDto,
  HostMonitorDto,
} from "../lib/api";
import { equal, reconcile, type Conflict } from "./merge";

export type Snapshot = {
  home: HomepageSnapshot;
  settings: SystemSettingsDto;
  dashboard: DashboardDto;
  widgets: ApiWidgetDto[];
  extras: Record<string, unknown>;
};
type Fields = Record<string, unknown>;
type Method = "POST" | "PATCH" | "DELETE" | "PUT";
export type Edit = {
  operation: string;
  path: string;
  method: Method;
  body: Fields;
  before: unknown;
  time: string;
  asset?: string;
};
export const homePath = "/api/homepage/state";
export const links = "/api/homepage/bookmarks";
export const bulk = links + "/bulk";
export const batch = links + "/batch";
export const assets = "/api/homepage/assets";
const settings = "/api/settings";
const reorder = "/api/resources/reorder";
export const editable = (path: string, method: Method) =>
  (method === "POST" &&
    ([homePath, links, bulk, batch, assets, reorder].includes(path) ||
      /^\/api\/homepage\/assets\/[a-f0-9]{64}\/delete$/.test(path))) ||
  (method === "PATCH" && path === settings) ||
  ((method === "POST"
    ? /^\/api\/(groups|resources|health-checks|metrics\/hosts|api-widgets)$/
    : /^\/api\/(groups|resources|health-checks|metrics\/hosts|api-widgets)\/[\w-]+$/
  ).test(path) &&
    !path.endsWith("/test") &&
    method !== "PUT");
export const resources = (d: DashboardDto) => [
  ...d.groups.flatMap((g) => g.resources),
  ...d.ungroupedResources,
];
export const checks = (d: DashboardDto) => resources(d).flatMap((r) => r.healthChecks ?? []);
const ids = (body: Fields) => body.ids as string[];
const sort = <T extends { sortOrder: number; name: string }>(a: T, b: T) =>
  a.sortOrder - b.sortOrder || a.name.localeCompare(b.name);
function row(s: Snapshot, path: string) {
  const id = path.split("/").pop();
  const list = path.startsWith("/api/groups/")
    ? s.dashboard.groups
    : path.startsWith("/api/health-checks/")
      ? checks(s.dashboard)
      : path.startsWith("/api/api-widgets/")
        ? s.widgets
        : path.startsWith("/api/metrics/hosts/")
          ? s.dashboard.hostMonitors
          : resources(s.dashboard);
  return list.find((r) => r.id === id);
}
function select(item: object | undefined, keys: string[]) {
  const data = item as Fields | undefined;
  if (!data) return null;
  return Object.fromEntries(keys.filter((key) => Object.hasOwn(data, key)).map((key) => [key, data[key]]));
}
function baseline(s: Snapshot, path: string, method: Method, b: Fields): unknown {
  if (path === homePath) return s.home.data;
  if (path === settings)
    return select(
      s.settings,
      Object.keys(b).filter((k) => k !== "revision"),
    );
  if (path === links && b.id) {
    const r = s.home.bookmarks.find((v) => v.id === b.id);
    return r ? select(r, Object.keys(b.bookmark as Fields)) : null;
  }
  if (path === bulk || path === reorder) {
    const selected = new Set(ids(b));
    return (path === bulk ? s.home.bookmarks : resources(s.dashboard))
      .filter((r) => selected.has(r.id))
      .map((r) => ({
        ...select(r, [
          "id",
          "name",
          "url",
          "collectionId",
          "workspaceId",
          "favorite",
          "notes",
          "readingState",
        ]),
        // Server timestamps and sparse ranks differ from offline projections.
        trashed: Boolean(r.deletedAt),
      }));
  }
  if (method === "POST") return null;
  const r = row(s, path);
  if (!r) return null;
  const fields =
    method === "PATCH"
      ? Object.keys(b)
      : Object.keys(r).filter(
          (k) => !/^(latest|last|updatedAt|samples|results|consecutive|healthChecks|resources)/.test(k),
        );
  const selected = select(r, fields)!;
  if (b.primaryCheck && "healthChecks" in r)
    selected.primaryCheck = select(
      r.healthChecks?.find((v) => v.primary),
      ["type", "target"],
    );
  return selected;
}

export async function createEdit(s: Snapshot, path: string, method: Method, input: unknown): Promise<Edit> {
  const body = structuredClone((input ?? {}) as Fields);
  delete body.revision;
  if (path === links) body.bookmark = bookmarkInputSchema.parse(body.bookmark);
  if (path === homePath) body.data = homepageDataSchema.parse(body.data);
  const edit: Edit = {
    operation: crypto.randomUUID(),
    path,
    method,
    time: new Date().toISOString(),
    body,
    before: structuredClone(baseline(s, path, method, body)),
  };
  if (path === assets) {
    const bytes = Uint8Array.from(atob(String(body.body)), (c) => c.charCodeAt(0));
    if (bytes.length > 4 * 1024 * 1024 || bytes.slice(0, 8).join() !== "137,80,78,71,13,10,26,10")
      throw new Error("Choose a PNG under 4 MiB.");
    const png = new DataView(bytes.buffer);
    if (bytes.length < 24 || png.getUint32(16) * png.getUint32(20) > 4 * 1024 * 1024)
      throw new Error("Choose a PNG under 4 megapixels.");
    const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    const pixels = bitmap.width * bitmap.height;
    bitmap.close();
    if (pixels > 4 * 1024 * 1024) throw new Error("Choose a PNG under 4 megapixels.");
    edit.asset = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (n) =>
      n.toString(16).padStart(2, "0"),
    ).join("");
  }
  return edit;
}

export function prepare(s: Snapshot, edit: Edit) {
  const { path, method, before } = edit;
  const body = { ...edit.body };
  const conflicts: Conflict[] = [];
  const current = baseline(s, path, method, body);
  if (!equal(before, current)) {
    if (path === homePath) body.data = reconcile(before, body.data, current, conflicts, "Home");
    else if (path === links && current)
      body.bookmark = reconcile(before, body.bookmark, current, conflicts, "Bookmark");
    else if (method === "PATCH" && current && before)
      Object.assign(body, reconcile(before, body, current, conflicts, path));
    else conflicts.push({ field: path, local: method === "DELETE" ? "Delete" : body, server: current });
  }
  return { body, conflicts };
}

function localCheck(input: Fields, id: string, resourceId: string): HealthCheckDto {
  return {
    id,
    resourceId,
    type: "http",
    target: "",
    intervalSeconds: 60,
    timeoutMs: 3000,
    enabled: true,
    primary: false,
    managed: false,
    latestStatus: "unknown",
    latestLatencyMs: null,
    latestCheckedAt: null,
    latestError: null,
    consecutiveFailures: 0,
    consecutiveSuccesses: 0,
    failureThreshold: 1,
    successThreshold: 1,
    lastTransitionAt: null,
    results: [],
    ...input,
  } as HealthCheckDto;
}
function applyService(s: Snapshot, edit: Edit, b: Fields) {
  const d = s.dashboard;
  const { method, path } = edit;
  const create = method === "POST",
    remove = method === "DELETE";
  const id = create ? syncId(edit.operation) : path.split("/").pop()!;
  const old = create ? undefined : row(s, path);
  if (path === reorder) {
    const slots = new Map(ids(b).map((key, i) => [key, i]));
    for (const r of resources(d)) r.sortOrder = slots.get(r.id) ?? r.sortOrder;
  } else if (path.startsWith("/api/groups")) {
    if (create)
      d.groups.push({ id, name: String(b.name), resources: [], sortOrder: 0, collapsed: false, ...b });
    if (old && "resources" in old && remove) {
      old.resources.forEach((r) => {
        r.groupId = null;
        d.ungroupedResources.push(r);
      });
      d.groups = d.groups.filter((g) => g.id !== id);
    } else if (old) Object.assign(old, b);
  } else if (path.startsWith("/api/resources")) {
    const previous = old as DashboardResource | undefined;
    if (!previous && !create) return;
    const { primaryCheck, ...rest } = b;
    const r = {
      id,
      kind: "app",
      purpose: "service",
      monitoringMode: "auto",
      favorite: false,
      sortOrder: 0,
      healthChecks: [],
      ...previous,
      ...rest,
    } as DashboardResource;
    for (const group of d.groups) group.resources = group.resources.filter((v) => v.id !== id);
    d.ungroupedResources = d.ungroupedResources.filter((v) => v.id !== id);
    if (!remove) {
      const primary = r.healthChecks?.find((c) => c.managed && c.primary);
      const target =
        primaryCheck ??
        (r.monitoringMode === "auto" && r.url && (create || b.url)
          ? { type: "http", target: r.url }
          : undefined);
      if (target) {
        if (primary) Object.assign(primary, target);
        else {
          r.healthChecks?.forEach((c) => {
            c.primary = false;
          });
          r.healthChecks?.push(
            localCheck(
              { ...(target as Fields), managed: true, primary: true },
              syncId(edit.operation) + "m",
              id,
            ),
          );
        }
      }
      (d.groups.find((g) => g.id === r.groupId)?.resources ?? d.ungroupedResources).push(r);
    }
  } else if (path.startsWith("/api/health-checks")) {
    const r = resources(d).find((v) => v.id === (b.resourceId ?? (old as HealthCheckDto)?.resourceId));
    if (!r) return;
    const list = (r.healthChecks ??= []);
    if (remove) r.healthChecks = list.filter((c) => c.id !== id);
    else {
      const primary = b.primary === true || !list.some((c) => c.primary);
      if (primary)
        list.forEach((c) => {
          c.primary = false;
        });
      if (create) list.push(localCheck({ ...b, primary }, id, r.id));
      else if (old) Object.assign(old, b);
    }
  } else if (path.startsWith("/api/metrics/hosts")) {
    if (create)
      d.hostMonitors.push({
        id,
        enabled: true,
        latestStatus: "unknown",
        samples: [],
        ...(b as Partial<HostMonitorDto>),
      } as HostMonitorDto);
    if (remove) d.hostMonitors = d.hostMonitors.filter((v) => v.id !== id);
    else if (old) Object.assign(old, b);
  } else if (path.startsWith("/api/api-widgets")) {
    if (create)
      s.widgets.push({
        id,
        enabled: true,
        latestStatus: "unknown",
        latestSnapshot: null,
        samples: [],
        ...(b as Partial<ApiWidgetDto>),
      } as ApiWidgetDto);
    if (remove) s.widgets = s.widgets.filter((v) => v.id !== id);
    else if (old) Object.assign(old, b);
    d.apiWidgets = s.widgets.filter((w) => w.enabled);
  }
  d.groups.sort(sort);
  d.groups.forEach((g) => g.resources.sort(sort));
  d.ungroupedResources.sort(sort);
}

// Apply to a private working copy only. Network acceptance still goes through
// the original Fastify handlers and their validation and permission checks.
export function apply(s: Snapshot, edit: Edit, b: Fields) {
  const { path, time } = edit;
  const home = s.home;
  if (path === homePath) home.data = b.data as HomepageSnapshot["data"];
  else if (path === settings) Object.assign(s.settings, b);
  else if (path === assets) {
    if (!home.assets.some((a) => a.id === edit.asset))
      home.assets.push({ id: edit.asset!, mimeType: "image/png" });
  } else if (path.startsWith(assets + "/")) {
    const id = path.split("/")[4];
    if (Object.values(home.data.workspaces).some((w) => w.layout.background === "asset:" + id))
      throw new Error("Choose another background before deleting this one.");
    home.assets = home.assets.filter((a) => a.id !== id);
  } else if (path === links || path === batch) {
    const items =
      path === batch
        ? (b.links as { id: string; bookmark: BookmarkInput }[])
        : [{ id: String(b.id ?? syncId(edit.operation)), bookmark: b.bookmark as BookmarkInput }];
    const index = new Map(home.bookmarks.map((v) => [v.id, v]));
    for (const item of items) {
      const existing = index.get(item.id);
      if (existing) Object.assign(existing, item.bookmark, { updatedAt: time });
      else
        home.bookmarks.push({
          ...item.bookmark,
          id: item.id,
          updatedAt: time,
          deletedAt: null,
          sortOrder: 0,
        });
    }
    home.bookmarks.sort(sort);
  } else if (path === bulk) {
    const selected = new Set(ids(b));
    const rows = home.bookmarks.filter((row) => selected.has(row.id));
    if (b.action === "delete") home.bookmarks = home.bookmarks.filter((row) => !selected.has(row.id));
    if (b.action === "reorder") {
      const order = new Map(ids(b).map((key, i) => [key, i]));
      const sorted = [...rows].sort((a, b) => order.get(a.id)! - order.get(b.id)!);
      let position = 0;
      if (b.preserveSlots) {
        const list = home.bookmarks.filter((v) => v.workspaceId === rows[0]?.workspaceId && !v.deletedAt);
        let slot = 0;
        for (const row of list) (selected.has(row.id) ? sorted[slot++] : row).sortOrder = position++;
      } else
        sorted.forEach((r, i) => {
          r.sortOrder = i;
        });
    }
    for (const r of rows) {
      r.updatedAt = time;
      if (b.action === "trash") r.deletedAt = time;
      if (b.action === "restore") r.deletedAt = null;
      if (b.action === "favorite") r.favorite = b.favorite !== false;
      if (b.action === "move") {
        r.workspaceId = b.workspaceId as "home" | "work";
        r.collectionId = (b.collectionId as string | null) ?? null;
      }
    }
    home.bookmarks.sort(sort);
  } else applyService(s, edit, b);
}
