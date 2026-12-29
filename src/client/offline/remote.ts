import { networkGet, type DashboardDto, type SystemSettingsDto, type ApiWidgetDto } from "../lib/api";
import { assets, type Snapshot } from "./model";
import type { HomepageSnapshot } from "../../shared/homepage";
import type { Vault } from "./storage";

type Status = { server: string; revision: number; cursor: number; receipt: { operation: string } | null };
type Delta = Partial<HomepageSnapshot> & { reset?: boolean; kinds: string[]; cursor: number; ids: string[] };
export type Meta = {
  server: string;
  cursor: number;
  revision: number;
  last: string;
  pending: string[];
  checked: number;
};
export async function status(id: string) {
  const value = await networkGet<Status>("/api/sync/status?id=" + id, { signal: AbortSignal.timeout(4500) });
  if (!value?.server || !Number.isSafeInteger(value.cursor) || !Number.isSafeInteger(value.revision))
    throw new Error("Unrecognized dashboard response.");
  return value;
}
export function dashboard() {
  return networkGet<DashboardDto>("/api/dashboard", { prefer: "omit-bookmarks" });
}
export async function pull(device: string, target: Status, base?: Snapshot, meta?: Meta) {
  const changes =
    meta && target.cursor >= meta.cursor
      ? await networkGet<Delta>("/api/sync/changes?since=" + meta.cursor)
      : null;
  const full = !base || !changes || changes.reset;
  const serviceChange =
    full || changes.kinds.some((k) => ["Resource", "HealthCheck", "ApiWidget", "DashboardGroup", "HostMonitor"].includes(k));
  const [home, settings, services, widgets] = await Promise.all([
    full ? networkGet<HomepageSnapshot>("/api/homepage") : base.home,
    full || changes.kinds.includes("settings")
      ? networkGet<SystemSettingsDto>("/api/settings")
      : base.settings,
    serviceChange ? dashboard() : base.dashboard,
    full || changes.kinds.includes("ApiWidget")
      ? networkGet<ApiWidgetDto[]>("/api/api-widgets")
      : base.widgets,
  ]);
  const next: Snapshot = {
    home: { ...home, revision: target.revision },
    settings: { ...settings, revision: target.revision },
    dashboard: services,
    widgets,
    extras: base?.extras ?? {},
  };
  if (!full) {
    if (changes.data) next.home.data = changes.data;
    if (changes.assets) next.home.assets = changes.assets;
    if (changes.ids.length) {
      const changed = new Set(changes.ids);
      next.home.bookmarks = home.bookmarks
        .filter((b) => !changed.has(b.id))
        .concat(changes.bookmarks ?? [])
        .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));
    }
  }
  const after = await status(device);
  if (
    after.revision !== target.revision ||
    after.cursor !== target.cursor ||
    after.server !== target.server ||
    after.receipt?.operation !== target.receipt?.operation
  )
    throw new Error("Server changed during refresh. Retrying.");
  return next;
}

export async function picture(path: string, icon = false) {
  const res = await fetch(path, {
    redirect: "error",
    credentials: "same-origin",
    signal: AbortSignal.timeout(8000),
  });
  const blob = await res.blob();
  if (
    !res.ok ||
    blob.size > (icon ? 512 * 1024 : 4 * 1024 * 1024) ||
    !(icon
      ? /^image\/(png|jpeg|webp|gif|x-icon|vnd.microsoft.icon)$/.test(blob.type)
      : blob.type === "image/png")
  )
    throw new Error("Image unavailable.");
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("Could not store image."));
    reader.readAsDataURL(blob);
  });
}
export async function photos(
  vault: Vault,
  home: HomepageSnapshot,
  images: Record<string, string>,
  saved = false,
) {
  const parts: Record<string, string> = {};
  for (const item of home.assets) {
    const path = assets + "/" + item.id;
    if (images[path]) continue;
    images[path] = saved ? await vault.read<string>(path) : await picture(path);
    if (!saved) parts[path] = images[path];
  }
  return parts;
}
