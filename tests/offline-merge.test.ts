import { DEFAULT_DASHBOARD_HOME_CONFIG } from "../src/server/homeContext";
import { DEFAULT_DASHBOARD_UTILITIES_CONFIG } from "../src/server/dashboardUtilities";
import { describe, it, expect } from "vitest";
import { reconcile, type Conflict } from "../src/client/offline/merge";
import {
  apply,
  prepare,
  createEdit,
  editable,
  links,
  bulk,
  homePath,
  type Snapshot,
} from "../src/client/offline/model";
import { defaultHomepage } from "../src/shared/homepage";
import { syncId } from "../src/shared/syncId";
import { emptyAppData } from "../src/client/features/types";

const fixture = () =>
  ({
    home: { data: defaultHomepage(), revision: 0, bookmarks: [], assets: [] },
    dashboard: structuredClone(emptyAppData.dashboard),
    settings: {
      autoPingIntervalSeconds: 60,
      dashboardUtilities: DEFAULT_DASHBOARD_UTILITIES_CONFIG,
      dashboardHome: DEFAULT_DASHBOARD_HOME_CONFIG,
    },
    widgets: [],
    extras: {},
  }) as Snapshot;
describe("saved dashboard", () => {
  it("merges notes by id and concurrent changes to different weekdays", () => {
    const changes: Conflict[] = [];
    const local = {
      savedNotes: [{ id: "train", text: "station" }],
      weeks: [{ weekStart: "2026-02-02", days: ["one", "", "", "", ""] }],
    };
    const remote = {
      savedNotes: [{ id: "desk", text: "office" }],
      weeks: [{ weekStart: "2026-02-02", days: ["", "two", "", "", ""] }],
    };
    expect(reconcile({ savedNotes: [], weeks: [] }, local, remote, changes)).toEqual({
      savedNotes: [...remote.savedNotes, ...local.savedNotes],
      weeks: [{ weekStart: "2026-02-02", days: ["one", "two", "", "", ""] }],
    });
    expect(changes).toEqual([]);
  });
  it("keeps both sides of a delete/edit conflict and detects same-day changes", () => {
    const issues: Conflict[] = [];
    const saved = { id: "note", text: "old" };
    reconcile([saved], [{ ...saved, text: "new" }], [], issues, "notes");
    reconcile(["", "", "", "", ""], ["left", "", "", "", ""], ["right", "", "", "", ""], issues, "week.days");
    expect(issues).toEqual([
      { field: "notes[note]", local: { id: "note", text: "new" }, server: undefined },
      { field: "week.days.Mon", local: "left", server: "right" },
    ]);
  });
  it("updates nested configuration without reverting remote changes", async () => {
    const s = fixture();
    const data = structuredClone(s.home.data);
    data.workspaces.home.layout.clock = "hidden";
    const op = await createEdit(s, homePath, "POST", { data });
    s.home.data.workspaces.work.notes = "other";
    const plan = prepare(s, op);
    expect(plan.conflicts).toEqual([]);
    apply(s, op, plan.body);
    expect(s.home.data.workspaces.work.notes).toBe("other");
    expect(s.home.data.workspaces.home.layout.clock).toBe("hidden");
  });
  it("keeps stable IDs for dependent service, monitor and bookmark edits", async () => {
    const s = fixture();
    async function write(path: string, body: object, method: "POST" | "PATCH" | "DELETE" = "POST") {
      const op = await createEdit(s, path, method, body);
      apply(s, op, op.body);
      return syncId(op.operation);
    }
    const groupId = await write("/api/groups", { name: "Group" });
    const resourceId = await write("/api/resources", { groupId, name: "Status", monitoringMode: "disabled" });
    await write("/api/resources/" + resourceId, { name: "Renamed" }, "PATCH");
    const checkId = await write("/api/health-checks", {
      resourceId,
      type: "http",
      target: "https://example.test",
    });
    expect(s.dashboard.groups[0].resources[0]).toMatchObject({
      name: "Renamed",
      healthChecks: [{ id: checkId }],
    });
    await write("/api/groups/" + groupId, {}, "DELETE");
    expect(s.dashboard.ungroupedResources[0].groupId).toBe(null);
    const id = await write(links, {
      bookmark: { name: "Example", url: "https://example.test", workspaceId: "work" },
    });
    await write(bulk, { ids: [id], action: "move", workspaceId: "home" });
    await write(bulk, { ids: [id], action: "trash" });
    expect(s.home.bookmarks[0]).toMatchObject({ id, workspaceId: "home", deletedAt: expect.any(String) });
    await write(bulk, { ids: [id], action: "restore" });
    expect(s.home.bookmarks[0].deletedAt).toBe(null);
    await expect(
      write(links, { bookmark: { name: "Invalid", url: "javascript:alert(1)", workspaceId: "home" } }),
    ).rejects.toThrow();
  });
  it("never queues login, credential changes, live actions, restores or security settings", () => {
    for (const path of [
      "/api/auth/password",
      "/api/auth/reauth",
      "/api/siem",
      "/api/config/import/apply",
      "/api/resources/id/run",
      "/api/health-checks/test",
    ])
      for (const method of ["POST", "PATCH", "DELETE"] as const) expect(editable(path, method)).toBe(false);
  });
});
