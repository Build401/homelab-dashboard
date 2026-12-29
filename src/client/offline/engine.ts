import {
  ApiResponseError,
  networkGet,
  networkSend,
  setDeviceAdapter,
  type DeviceAdapter,
  type DashboardDto,
} from "../lib/api";
import { onResume } from "../lib/refresh";
import { marker, Vault, saveEditors } from "./storage";
import { photos, picture, pull, status, type Meta } from "./remote";
import {
  apply,
  assets,
  createEdit,
  editable,
  homePath,
  links,
  prepare,
  resources,
  type Edit,
  type Snapshot,
} from "./model";
import { mergeSummary, type SavedDirectory, type ServiceSummary } from "../lib/deviceCache";
import { equal, type Conflict } from "./merge";
import { Transfer } from "./transfer";

type Method = Edit["method"];
const optional = [
  "/api/api-widget-templates",
  "/api/api-widget-suggestions",
  "/api/utilities/summary",
  "/api/home/summary",
  "/api/integrations",
];
const sections = ["home", "settings", "dashboard", "widgets", "extras"] as const;
type Notice = {
  connected: boolean;
  busy: boolean;
  pending: number;
  last: number;
  error?: string;
  conflicts?: Conflict[];
  action?: string;
};
const rowKey = (id: string) => "outbox/" + id;
const needsRevision = (path: string) => path.startsWith("/api/homepage/") || path === "/api/settings";

export class Editor implements DeviceAdapter {
  private meta!: Meta;
  private base!: Snapshot;
  private view!: Snapshot;
  private edits: Edit[] = [];
  private images: Record<string, string> = {};
  private transfer = new Transfer();
  private closed = false;
  private running = false;
  private serial = Promise.resolve();
  private stop?: () => void;
  private timer?: number;
  private retryAt = 0;
  private misses = 0;
  private listeners = new Set<() => void>();
  private reviewRevision?: number;
  private directory?: SavedDirectory;
  private lastSignals = 0;
  private disconnected = () => {
    this.retryAt = 0;
    this.announce({ connected: false });
  };
  private lastWrite = 0;
  private historyRequested = false;
  notice: Notice = { connected: false, busy: false, pending: 0, last: 0 };
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  getNotice = () => this.notice;
  private announce(update: Partial<Notice> = {}) {
    this.notice = { ...this.notice, ...update, pending: this.edits.length, last: this.meta.checked };
    this.listeners.forEach((fn) => fn());
  }
  private constructor(readonly vault: Vault) {}
  private get id() {
    return this.vault.header.device;
  }
  private async initialize(create: boolean) {
    if (create) {
      await saveEditors();
      const target = await status(this.id);
      const base = await pull(this.id, target);
      await Promise.all(
        optional.map(async (path) => {
          try {
            base.extras[path] = await networkGet(path, { signal: AbortSignal.timeout(5000) });
          } catch (error) {
            if (error instanceof ApiResponseError && error.status === 401) throw error;
          }
        }),
      );
      const images = await photos(this.vault, base.home, this.images);
      this.meta = {
        server: target.server,
        revision: target.revision,
        cursor: target.cursor,
        last: "first",
        pending: [],
        checked: Date.now(),
      };
      this.base = base;
      await status(this.id);
      await this.vault.write({ ...base, meta: this.meta, ...images });
      localStorage.setItem(marker, this.id);
      this.lastSignals = Date.now();
      void navigator.storage?.persist?.().catch(() => false);
      this.announce({ connected: true });
    } else {
      this.meta = await this.vault.read<Meta>("meta");
      const [home, settings, services, widgets, extras] = await Promise.all(
        sections.map((k) => this.vault.read(k)),
      );
      this.base = { home, settings, dashboard: services, widgets, extras } as Snapshot;
      this.edits = await Promise.all(this.meta.pending.map((id) => this.vault.read<Edit>(rowKey(id))));
      await photos(this.vault, this.base.home, this.images, true);
      this.announce();
    }
    Object.assign(this.images, this.base.extras.icons);
    this.rebuild();
  }
  static async start(password: string, create = false) {
    const vault = await Vault.acquire(password, create);
    const editor = new Editor(vault);
    try {
      await editor.initialize(create);
    } catch (error) {
      vault.close();
      throw error;
    }
    setDeviceAdapter(editor);
    editor.stop = onResume(async () => {
      await editor.sync(true);
      return true;
    });
    window.addEventListener("offline", editor.disconnected);
    editor.timer = window.setInterval(() => {
      if (!document.hidden) void editor.sync();
    }, 20000);
    if (!create) void editor.sync(true);
    return editor;
  }
  close() {
    this.closed = true;
    this.stop?.();
    clearInterval(this.timer);
    clearTimeout(this.lastWrite);
    window.removeEventListener("offline", this.disconnected);
    this.vault.close();
  }
  // Serialize only durable local commits. A slow VPN or reauthentication
  // dialog must never block a local edit.
  private commit<T>(work: () => Promise<T>) {
    const running = this.serial.then(() => {
      if (this.closed) throw new Error("Offline copy locked.");
      return work();
    });
    this.serial = running.then(
      () => {},
      () => {},
    );
    return running;
  }
  private rebuild() {
    const view = structuredClone(this.base);
    for (const edit of this.edits) {
      apply(view, edit, prepare(view, edit).body);
      if (edit.asset) this.images[assets + "/" + edit.asset] = "data:image/png;base64," + edit.body.body;
    }
    const previous = this.view;
    const revision = previous?.home.revision ?? view.home.revision;
    const changed =
      previous &&
      (!equal(previous.home.data, view.home.data) ||
        !equal(previous.home.bookmarks, view.home.bookmarks) ||
        !equal(previous.home.assets, view.home.assets) ||
        !equal({ ...previous.settings, revision: 0 }, { ...view.settings, revision: 0 }));
    view.home.revision = view.settings.revision = revision + (changed ? 1 : 0);
    this.view = view;
  }
  private write(operations: [string, object, Method?][], expected?: number) {
    return this.commit(async () => {
      if (expected !== undefined && expected !== this.view.home.revision)
        throw new ApiResponseError("Dashboard changed. Review the latest version before saving.", 409);
      // Notes and bookmark edits leave monitoring samples and cached media alone.
      const next = operations.every(([path]) => path.startsWith("/api/homepage/") || path === "/api/settings")
        ? { ...this.view, home: structuredClone(this.view.home), settings: { ...this.view.settings } }
        : structuredClone(this.view);
      const changes: Edit[] = [];
      const rows: Record<string, unknown> = {};
      for (const [path, body, method] of operations) {
        const edit = await createEdit(next, path, method ?? "POST", body);
        apply(next, edit, edit.body);
        rows[rowKey(edit.operation)] = edit;
        changes.push(edit);
      }
      // Compact unsent, consecutive workspace saves. Keep the head immutable
      // since it may have committed on the server without an acknowledgement.
      const tail = this.edits.at(-1);
      const replace =
        this.edits.length > 1 &&
        tail?.path === homePath &&
        changes.length === 1 &&
        changes[0].path === homePath;
      if (replace) changes[0].before = tail.before;
      const pending = replace ? this.meta.pending.slice(0, -1) : this.meta.pending;
      const meta = { ...this.meta, pending: [...pending, ...changes.map((edit) => edit.operation)] };
      await this.vault.write({ ...rows, meta }, replace ? [rowKey(tail.operation)] : []);
      if (replace) this.edits.pop();
      this.meta = meta;
      this.edits.push(...changes);
      for (const change of changes)
        if (change.asset)
          this.images[assets + "/" + change.asset] = "data:image/png;base64," + change.body.body;
      next.home.revision = next.settings.revision = this.view.home.revision + 1;
      this.view = next;
      this.announce();
      clearTimeout(this.lastWrite);
      this.lastWrite = window.setTimeout(() => void this.sync(), 500);
      return next;
    });
  }
  async send(
    path: string,
    method: Method,
    body?: unknown,
    headers?: Record<string, string>,
  ): Promise<unknown> {
    if (path.startsWith(links + "/import/"))
      return this.transfer.run(this.view, path, body, (ops) => this.write(ops, this.view.home.revision));
    if (!editable(path, method)) {
      if (!this.notice.connected && !path.startsWith("/api/auth/"))
        throw new Error("Reconnect to the dashboard for this action.");
      if (path.startsWith("/api/config/import") && this.edits.length)
        throw new Error("Sync pending changes before restoring a backup.");
      const result = await networkSend(path, method, body, headers);
      if (!path.startsWith("/api/auth/")) {
        this.lastSignals = 0;
        void this.sync(true);
      }
      return result;
    }
    const old = this.view.home;
    const next = await this.write(
      [[path, (body ?? {}) as object, method]],
      (body as { revision?: number })?.revision,
    );
    if (path === assets) {
      const bytes = Uint8Array.from(atob((body as { body: string }).body), (c) => c.charCodeAt(0));
      const id = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (n) =>
        n.toString(16).padStart(2, "0"),
      ).join("");
      return { snapshot: next.home, id };
    }
    if (path.startsWith("/api/homepage/")) return next.home;
    if (path === "/api/settings") return next.settings;
    return { previousRevision: old.revision, revision: next.home.revision };
  }
  image(path: string) {
    return this.images[path];
  }
  async rememberIcon(path: string) {
    if (!this.notice.connected || this.images[path] || this.closed) return;
    const icons = (this.base.extras.icons as Record<string, string>) ?? {};
    if (Object.keys(icons).length >= 128) return;
    const value = await picture(path, true);
    if (value.length > 96000) return;
    await this.commit(async () => {
      const next = { ...this.base.extras, icons: { ...(this.base.extras.icons as object), [path]: value } };
      await this.vault.write({ extras: next });
      this.base.extras = next;
      this.images[path] = value;
    });
  }
  async read(path: string, options?: Parameters<typeof networkGet>[1]): Promise<unknown> {
    options?.signal?.throwIfAborted();
    const s = this.view;
    if (path === "/api/config/revision") return { revision: s.home.revision };
    if (path === "/api/homepage") return s.home;
    if (path === "/api/settings") return s.settings;
    if (path === "/api/dashboard" || path === "/api/dashboard/summary") {
      if (path === "/api/dashboard") {
        if (Date.now() - this.lastSignals >= 30000) this.historyRequested = true;
        const favorites = s.home.bookmarks
          .filter((b) => b.favorite && !b.deletedAt)
          .map((b) => ({
            ...b,
            purpose: "bookmark",
            kind: "website",
            monitoringMode: "disabled",
            healthChecks: [],
          }));
        return { ...s.dashboard, ungroupedResources: [...s.dashboard.ungroupedResources, ...favorites] };
      }
      return s.dashboard;
    }
    if (path === "/api/api-widgets") return s.widgets;
    if (path === "/api/metrics/hosts") return s.dashboard.hostMonitors;
    if (path.startsWith(links + "/export?")) return this.transfer.export(s, path);
    if (path.startsWith("/api/resources/"))
      return resources(s.dashboard).find((r) => path.endsWith("/" + r.id));
    if (path.startsWith("/api/metrics/hosts/"))
      return s.dashboard.hostMonitors.find((r) => path.endsWith("/" + r.id));
    if (path.startsWith("/api/integrations/"))
      return s.dashboard.integrations.find((r) => path.endsWith("/" + r.id));
    if (optional.includes(path)) {
      if (this.notice.connected) {
        try {
          const value = await networkGet(path, options);
          if (!equal(value, this.base.extras[path]))
            await this.commit(async () => {
              const extras = { ...this.base.extras, [path]: value };
              await this.vault.write({ extras });
              this.base.extras = extras;
            });
          return value;
        } catch (error) {
          if (error instanceof ApiResponseError || options?.signal?.aborted) throw error;
        }
      }
      if (path in this.base.extras) return this.base.extras[path];
      if (path === "/api/integrations") return s.dashboard.integrations;
      if (path.startsWith("/api/api-widget-")) return [];
    }
    if (!this.notice.connected && !path.startsWith("/api/auth/"))
      throw new Error("Reconnect to the dashboard for this action.");
    return networkGet(path, options);
  }
  private async update(target: Awaited<ReturnType<typeof status>>, ack: boolean) {
    const base = await pull(this.id, target, this.base, this.meta);
    const images = await photos(this.vault, base.home, this.images);
    for (const asset of base.home.assets)
      if (!this.base.home.assets.some((old) => old.id === asset.id)) {
        const path = assets + "/" + asset.id;
        images[path] = this.images[path];
      }
    const removed = Object.keys(this.images).filter(
      (k) => k.startsWith(assets + "/") && !base.home.assets.some((a) => k === assets + "/" + a.id),
    );
    await this.commit(async () => {
      const previous = this.meta;
      const meta = {
        ...previous,
        cursor: target.cursor,
        revision: target.revision,
        checked: Date.now(),
        ...(ack ? { last: previous.pending[0], pending: previous.pending.slice(1) } : {}),
      };
      const rows: Record<string, unknown> = { meta, ...images };
      for (const k of sections) if (base[k] !== this.base[k] && k !== "extras") rows[k] = base[k];
      if (ack) removed.push(rowKey(previous.pending[0]));
      await this.vault.write(rows, removed);
      for (const key of removed) delete this.images[key];
      base.extras = this.base.extras;
      this.base = base;
      this.meta = meta;
      if (ack) this.edits.shift();
      this.rebuild();
      this.announce();
    });
    this.refresh();
  }
  private refresh() {
    window.dispatchEvent(new Event("homepage:changed"));
  }
  private async signals() {
    if (Date.now() - this.lastSignals < 30000) return;
    this.lastSignals = Date.now();
    // Keep bounded history for inspectors. Ordinary background checks need
    // only live signals and the directory if its digest changed.
    const history = this.historyRequested;
    const summary = history
      ? await networkGet<DashboardDto>("/api/dashboard", { prefer: "omit-bookmarks" })
      : await networkGet<ServiceSummary>("/api/dashboard/summary", {
          prefer: "omit-bookmarks, service-directory=" + (this.directory?.version ?? "new"),
        });
    const { dashboard: fresh, snapshot } = mergeSummary(summary, this.directory);
    this.directory = snapshot;
    if (history) this.historyRequested = false;
    else {
      const old = this.base.dashboard;
      const results = new Map(
        resources(old)
          .flatMap((r) => r.healthChecks ?? [])
          .map((c) => [c.id, c.results]),
      );
      for (const r of resources(fresh))
        for (const check of r.healthChecks ?? []) check.results = results.get(check.id);
      for (const host of fresh.hostMonitors)
        host.samples = old.hostMonitors.find((h) => h.id === host.id)?.samples;
      for (const source of fresh.integrations)
        source.samples = old.integrations.find((h) => h.id === source.id)?.samples;
      for (const widget of fresh.apiWidgets)
        widget.samples = old.apiWidgets.find((w) => w.id === widget.id)?.samples;
    }
    const check = await status(this.id);
    await this.commit(async () => {
      if (
        check.server !== this.meta.server ||
        check.revision !== this.meta.revision ||
        check.cursor !== this.meta.cursor
      )
        return;
      if (equal(this.base.dashboard, fresh)) return;
      await this.vault.write({ dashboard: fresh });
      this.base.dashboard = fresh;
      this.rebuild();
      this.refresh();
    });
  }
  async sync(force = false, choice?: "local" | "server") {
    if (
      this.closed ||
      this.running ||
      (!force && (Date.now() < this.retryAt || this.notice.error || this.notice.conflicts))
    )
      return;
    if (this.notice.conflicts && !choice) return;
    this.running = true;
    this.announce({ busy: true, error: undefined });
    try {
      do {
        const target = await status(this.id);
        if (this.closed) return;
        if (target.server !== this.meta.server) {
          this.announce({ error: "Different dashboard detected. Sync paused." });
          return;
        }
        this.misses = 0;
        this.retryAt = 0;
        this.announce({ connected: true });
        const head = this.edits[0];
        const ack = Boolean(head && target.receipt?.operation === head.operation);
        if (!ack && (target.receipt?.operation ?? "first") !== this.meta.last) {
          this.announce({ error: "Server history changed. Reconcile this copy before sending edits." });
          return;
        }
        if (ack || target.cursor !== this.meta.cursor || target.revision !== this.meta.revision)
          await this.update(target, ack);
        if (ack) {
          choice = undefined;
          continue;
        }
        if (!head) break;
        const { body, conflicts } = prepare(this.base, head);
        if (choice && this.reviewRevision !== target.revision) {
          this.reviewRevision = target.revision;
          this.announce({
            conflicts: conflicts.length ? conflicts : undefined,
            error: "The server changed during review. Check this edit again.",
            action: head.path,
          });
          return;
        }
        if (conflicts.length && !choice) {
          this.reviewRevision = target.revision;
          this.announce({ conflicts, action: head.path });
          return;
        }
        if (choice === "server") {
          await this.commit(async () => {
            const meta = { ...this.meta, pending: this.meta.pending.slice(1) };
            await this.vault.write({ meta }, [rowKey(head.operation)]);
            this.meta = meta;
            this.edits.shift();
            this.rebuild();
          });
          this.announce({ conflicts: undefined, error: undefined, action: undefined });
          this.refresh();
          choice = undefined;
          continue;
        }
        choice = undefined;
        this.announce({ conflicts: undefined, action: head.path });
        if (needsRevision(head.path)) body.revision = target.revision;
        if (this.closed) return;
        await networkSend(head.path, head.method, head.method === "DELETE" ? undefined : body, {
          Prefer: "return=minimal",
          "X-Sync-Device": this.id,
          "X-Sync-Server": target.server,
          "X-Sync-Operation": head.operation,
          "X-Sync-Revision": String(target.revision),
          "X-Sync-Previous": this.meta.last,
        });
      } while (this.edits.length && !this.closed);
      this.meta.checked = Date.now();
      this.announce({ action: undefined });
      await this.signals();
    } catch (error) {
      if (this.closed) return;
      if (
        (error instanceof ApiResponseError && error.status === 409 &&
          error.message === "Dashboard changed. Refresh before synchronizing.") ||
        (error instanceof Error && error.message === "Server changed during refresh. Retrying.")
      ) {
        this.retryAt = Date.now() + 1000;
      } else if (
        error instanceof TypeError ||
        error instanceof DOMException ||
        (error instanceof ApiResponseError && error.status >= 500)
      ) {
        this.retryAt = Date.now() + Math.min(60000, 5000 * 2 ** this.misses++);
        this.announce({ connected: false });
      } else {
        this.reviewRevision = this.meta.revision;
        this.announce({ error: error instanceof Error ? error.message : "Sync paused." });
      }
    } finally {
      this.running = false;
      this.announce({ busy: false });
    }
  }
}
