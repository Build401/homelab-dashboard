import { expect, test, type Page } from "@playwright/test";
import type { HomepageSnapshot } from "../../src/shared/homepage";
import { firefox, request as apiRequest } from "@playwright/test";
import { createServer, request } from "node:http";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test.use({ serviceWorkers: "allow" });
const password = "test-only-offline-phrase";
const nav = (page: Page, name: string) =>
  page.getByRole("navigation", { name: "Primary" }).getByRole("button", { name, exact: true }).click();
async function setup(page: Page, prepare?: () => Promise<void>) {
  await page.route("**/api/resources/*/icon", (route) => route.fulfill({ status: 404 }));
  await page.request.post("/api/auth/login", { data: { password: "e2e-admin-password" } });
  await prepare?.();
  await page.goto("/");
  await nav(page, "Settings");
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
  await page.getByLabel("Offline password", { exact: true }).fill(password);
  await page.getByLabel("Confirm offline password").fill(password);
  await page.getByRole("button", { name: "Save dashboard on this device" }).click();
  await expect(page.getByText(/Offline ready ·/)).toBeVisible({ timeout: 25000 });
  await page.unrouteAll({ behavior: "wait" });
}
async function unlock(page: Page) {
  await page.getByLabel("Offline password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Unlock dashboard" }).click();
  await expect(page.locator(".device-state")).toBeVisible();
}
async function work(page: Page) {
  await nav(page, "Dashboard");
  await page
    .getByRole("navigation", { name: "Dashboard view" })
    .getByRole("button", { name: "Work", exact: true })
    .click();
  await page.getByRole("tab", { name: "Monday", exact: true }).click();
}
const read = async (page: Page): Promise<HomepageSnapshot> =>
  (await page.request.get("/api/homepage")).json();
test("offline editors survive reload, merge changes and retry a lost acknowledgement once", async ({
  page,
  context,
}) => {
  test.setTimeout(85000);
  await setup(page);
  const before = await read(page);
  try {
    await context.setOffline(true);
    await page.reload();
    await page.getByLabel("Offline password", { exact: true }).fill("incorrect password");
    await page.getByRole("button", { name: "Unlock dashboard" }).click();
    await expect(page.getByRole("alert")).toContainText("Could not unlock");
    await unlock(page);
    await nav(page, "Notes");
    await page.getByLabel("Workspace notes").fill("Saved on the train");
    await page.getByRole("button", { name: "Save notes", exact: true }).click();
    await expect(page.locator(".device-state")).toContainText("1 pending");
    await work(page);
    await page.getByLabel("Monday work notes").fill("Edited offline");
    await expect(page.locator(".device-state")).toContainText("2 pending");
    await page.reload();
    await unlock(page);
    await work(page);
    await expect(page.getByLabel("Monday work notes")).toHaveValue("Edited offline");
    await nav(page, "Settings");
    await expect(page.getByText(/Offline ready · 2 pending/)).toBeVisible();
    const other = structuredClone(before);
    other.data.workspaces.home.savedNotes.push({
      id: "otherdevice",
      title: "Remote update",
      text: "A different edit",
    });
    expect(
      (
        await page.request.post("/api/homepage/state", {
          data: { revision: other.revision, data: other.data },
        })
      ).ok(),
    ).toBe(true);
    // WebKit bypasses Playwright request routing on worker-controlled pages.
    // Let the real request commit, then lose the response at the fetch boundary.
    await page.evaluate(() => {
      const original = window.fetch;
      window.fetch = async (input, init) => {
        const result = await original(input, init);
        if (String(input) === "/api/homepage/state" && result.ok && init?.method === "POST") {
          window.fetch = original;
          document.body.dataset.lostResponse = "yes";
          throw new TypeError("Connection lost after commit");
        }
        return result;
      };
    });
    await context.setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(page.locator("body")).toHaveAttribute("data-lost-response", "yes");
    await expect(page.locator(".device-state")).toContainText("Offline");
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(page.locator(".device-state")).toHaveText("Synced", { timeout: 12000 });
    const final = await read(page);
    const notes = Object.values(final.data.workspaces).flatMap((w) => w.savedNotes);
    expect(notes.filter((n) => n.text === "Saved on the train")).toHaveLength(1);
    expect(notes.some((n) => n.id === "otherdevice")).toBe(true);
    expect(final.data.workspaces.work.timesheetWeeks.some((w) => w.days[0] === "Edited offline")).toBe(true);
    expect(final.revision - before.revision).toBe(6);
  } finally {
    await context.setOffline(false);
    const latest = await read(page);
    await page.request.post("/api/homepage/state", {
      data: { revision: latest.revision, data: before.data },
    });
  }
});

// A real non-loopback HTTP origin from Firefox's perspective. This relay
// listens on loopback only and is shut down entirely between browser launches.
test("HTTP Firefox exception reopens editors across process restarts and detects VPN return without an online event", async ({
  browserName,
  baseURL,
}) => {
  test.skip(browserName !== "firefox", "Firefox host exception");
  test.setTimeout(115000);
  const host = "offline-dashboard.test";
  const backend = new URL(baseURL!);
  const relay = createServer((req, res) => {
    if (req.url?.endsWith("/icon")) {
      res.writeHead(404);
      res.end();
      return;
    }
    const upstream = request(
      { host: "127.0.0.1", port: backend.port, path: req.url, method: req.method, headers: req.headers },
      (incoming) => {
        res.writeHead(incoming.statusCode!, incoming.headers);
        incoming.pipe(res);
      },
    );
    upstream.on("error", () => res.destroy());
    req.pipe(upstream);
  });
  const listen = async (port = 0) => {
    relay.listen(port, "127.0.0.1");
    await once(relay, "listening");
    const addr = relay.address();
    if (!addr || typeof addr === "string") throw new Error("Missing test address");
    return addr.port;
  };
  const stop = async () => {
    if (!relay.listening) return;
    const stopped = once(relay, "close");
    relay.close();
    relay.closeAllConnections();
    await stopped;
  };
  const dir = await mkdtemp(join(tmpdir(), "dashboard-firefox-"));
  const port = await listen();
  const site = "http://" + host + ":" + port;
  const launch = () =>
    firefox.launchPersistentContext(dir, {
      headless: true,
      baseURL: site,
      firefoxUserPrefs: {
        "network.dns.localDomains": host,
        "network.proxy.type": 0,
        "dom.securecontext.allowlist": host,
      },
    });
  let ctx = await launch();
  let original: HomepageSnapshot | undefined;
  try {
    let page = await ctx.newPage();
    await page.goto("/");
    expect(await page.evaluate(() => window.isSecureContext)).toBe(true);
    await page.getByLabel("Username").fill("admin");
    await page.getByLabel("Password").fill("e2e-admin-password");
    await page.getByRole("button", { name: "Unlock", exact: true }).click();
    await nav(page, "Settings");
    original = await page.evaluate(async () => (await fetch("/api/homepage")).json());
    await page.waitForFunction(() => !!navigator.serviceWorker.controller);
    await page.getByLabel("Offline password", { exact: true }).fill(password);
    await page.getByLabel("Confirm offline password").fill(password);
    await page.getByRole("button", { name: "Save dashboard on this device" }).click();
    await expect(page.getByText(/Offline ready ·/)).toBeVisible({ timeout: 20000 });
    await ctx.close();
    await stop();
    ctx = await launch();
    page = await ctx.newPage();
    const response = await page.goto("/");
    expect(response?.fromServiceWorker()).toBe(true);
    await unlock(page);
    await work(page);
    await page.getByLabel("Monday work notes").fill("Saved after restart");
    await expect(page.locator(".device-state")).toContainText("1 pending");
    await ctx.close();
    ctx = await launch();
    page = await ctx.newPage();
    await page.goto("/");
    await unlock(page);
    await work(page);
    await expect(page.getByLabel("Monday work notes")).toHaveValue("Saved after restart");
    await listen(port);
    // Firefox may remove session cookies at shutdown. Login never clears pending work.
    await expect(
      page.locator(".device-state").filter({ hasText: "Synced" }).or(page.getByLabel("Username")),
    ).toBeVisible({ timeout: 50000 });
    if (await page.getByLabel("Username").isVisible()) {
      await page.getByLabel("Username").fill("admin");
      await page.getByLabel("Password").fill("e2e-admin-password");
      await page.getByRole("button", { name: "Unlock", exact: true }).click();
      await unlock(page);
    }
    await expect(page.locator(".device-state")).toHaveText("Synced", { timeout: 10000 });
    const final: HomepageSnapshot = await page.evaluate(async () => (await fetch("/api/homepage")).json());
    expect(final.data.workspaces.work.timesheetWeeks.some((w) => w.days[0] === "Saved after restart")).toBe(
      true,
    );
  } finally {
    await ctx.close();
    await stop();
    await rm(dir, { recursive: true, force: true });
    if (original) {
      const admin = await apiRequest.newContext({ baseURL });
      await admin.post("/api/auth/login", { data: { password: "e2e-admin-password" } });
      const latest = await (await admin.get("/api/homepage")).json();
      await admin.post("/api/homepage/state", { data: { revision: latest.revision, data: original.data } });
      await admin.dispose();
    }
  }
});

test("offline bookmarks require server approval, with pending changes preserved through expiry", async ({
  page,
  context,
}) => {
  test.setTimeout(70000);
  await setup(page);
  try {
    await context.setOffline(true);
    await page.getByRole("button", { name: "Bookmarks & folders" }).click();
    await page.getByRole("button", { name: "Add bookmark", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "New bookmark" });
    await dialog.getByLabel("Name", { exact: true }).fill("Saved on device");
    await dialog.getByLabel("Website address").fill("https://offline.example.test/");
    await dialog.getByRole("button", { name: "Save bookmark" }).click();
    await expect(page.locator(".device-state")).toContainText("1 pending");
    await context.clearCookies();
    await context.setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await page.getByLabel("Username").fill("admin");
    await page.getByLabel("Password").fill("e2e-admin-password");
    await page.getByRole("button", { name: "Unlock", exact: true }).click();
    await unlock(page);
    await expect(page.getByLabel("Administrator password")).toBeVisible();
    expect((await read(page)).bookmarks.some((b) => b.name === "Saved on device")).toBe(false);
    await page.getByLabel("Administrator password").fill("e2e-admin-password");
    await page.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(page.locator(".device-state")).toHaveText("Synced", { timeout: 12000 });
    expect((await read(page)).bookmarks.filter((b) => b.name === "Saved on device")).toHaveLength(1);
  } finally {
    await context.setOffline(false);
    const saved = await read(page);
    const ids = saved.bookmarks.filter((b) => b.name === "Saved on device").map((b) => b.id);
    if (ids.length)
      for (const action of ["trash", "delete"]) {
        const latest = await read(page);
        await page.request.post("/api/homepage/bookmarks/bulk", {
          data: { revision: latest.revision, ids, action },
        });
      }
  }
});

test("simultaneous edits to the same day require an explicit choice", async ({ page, context }) => {
  test.setTimeout(70000);
  await setup(page);
  const before = await read(page);
  try {
    await context.setOffline(true);
    await work(page);
    await page.getByLabel("Monday work notes").fill("From the train");
    await expect(page.locator(".device-state")).toContainText("1 pending");
    const week = await page.evaluate(() => {
      const now = new Date();
      now.setDate(now.getDate() - ((now.getDay() + 6) % 7));
      return [
        now.getFullYear(),
        String(now.getMonth() + 1).padStart(2, "0"),
        String(now.getDate()).padStart(2, "0"),
      ].join("-");
    });
    const other = structuredClone(before.data);
    other.workspaces.work.timesheetWeeks = [{ weekStart: week, days: ["From the office", "", "", "", ""] }];
    expect(
      (
        await page.request.post("/api/homepage/state", { data: { revision: before.revision, data: other } })
      ).ok(),
    ).toBe(true);
    await context.setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(page.locator(".device-state")).toContainText("Conflict", { timeout: 12000 });
    await page.locator(".sync-detail summary").first().click();
    await expect(page.locator(".sync-detail")).toContainText("From the office");
    await expect(page.locator(".sync-detail")).toContainText("From the train");
    await page.locator(".sync-detail").getByRole("button", { name: "Keep my edits" }).click();
    await expect(page.locator(".device-state")).toHaveText("Synced");
    expect((await read(page)).data.workspaces.work.timesheetWeeks[0].days[0]).toBe("From the train");
  } finally {
    await context.setOffline(false);
    await page.request.post("/api/homepage/state", {
      data: { revision: (await read(page)).revision, data: before.data },
    });
  }
});

test("offline layout, groups and services remain editable across navigation and sync in order", async ({
  page,
  context,
}) => {
  test.setTimeout(75000);
  await setup(page);
  const initial = await read(page);
  const group = "Offline test group";
  const service = "Offline test service";
  try {
    await context.setOffline(true);
    await page.getByRole("button", { name: "Customize home", exact: true }).click();
    await page.getByLabel("Accent", { exact: true }).selectOption("amber");
    await page.getByRole("button", { name: "Save layout", exact: true }).click();
    await expect(page.locator(".device-state")).toContainText("1 pending");
    await page.getByRole("button", { name: "Services & checks" }).click();
    await page.getByRole("button", { name: "Group", exact: true }).click();
    await page.locator(".service-form-panel input[name=name]").fill(group);
    await page.getByRole("button", { name: "Add group", exact: true }).click();
    await expect(page.locator(".device-state")).toContainText("2 pending");
    await page.getByRole("button", { name: "Add service", exact: true }).click();
    const form = page.locator(".service-form-panel");
    await form.locator("[name=name]").fill(service);
    await form.locator("[name=url]").fill("https://service.example.test");
    await form.locator("[name=groupId]").selectOption({ label: group });
    await form.locator("[name=monitoringMode]").selectOption("disabled");
    await form.getByRole("button", { name: "Save service" }).click();
    await expect(page.locator(".device-state")).toContainText("3 pending");
    await page.reload();
    await unlock(page);
    await nav(page, "Settings");
    await page.getByRole("button", { name: "Services & checks" }).click();
    await expect(page.locator(".service-catalog-list").getByText(service, { exact: true })).toBeVisible();
    await context.setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await page.getByLabel("Administrator password").fill("e2e-admin-password");
    await page.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(page.locator(".device-state")).toHaveText("Synced", { timeout: 12000 });
    const dashboard = await (await page.request.get("/api/dashboard")).json();
    const actual = dashboard.groups.find((item: { name: string }) => item.name === group);
    expect(actual.resources[0].name).toBe(service);
    expect((await read(page)).data.workspaces.home.layout.accent).toBe("amber");
  } finally {
    await context.setOffline(false);
    const dashboard = await (await page.request.get("/api/dashboard")).json();
    const actual = dashboard.groups.find((item: { name: string }) => item.name === group);
    if (actual) {
      for (const r of actual.resources) await page.request.delete("/api/resources/" + r.id);
      await page.request.delete("/api/groups/" + actual.id);
    }
    await page.request.post("/api/homepage/state", {
      data: { revision: (await read(page)).revision, data: initial.data },
    });
  }
});

test("existing and newly uploaded backgrounds survive offline editing and synchronization", async ({
  page,
  context,
}) => {
  test.setTimeout(70000);
  const image = (color: string) =>
    page.evaluate((color) => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 4;
      const ctx = canvas.getContext("2d")!;
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 4, 4);
      return canvas.toDataURL("image/png").split(",")[1];
    }, color);
  let before: HomepageSnapshot | undefined;
  try {
    await setup(page, async () => {
      before = await read(page);
      const res = await page.request.post("/api/homepage/assets", {
        data: { body: await image("green"), revision: before.revision },
      });
      expect(res.ok()).toBe(true);
    });
    await context.setOffline(true);
    await page.reload();
    await unlock(page);
    await nav(page, "Settings");
    const customize = () => page.getByRole("button", { name: "Customize home", exact: true }).click();
    await customize();
    const select = page.getByLabel("Background", { exact: true });
    await select.selectOption({ label: "Uploaded background 1" });
    const preview = page.locator(".hp-background-preview");
    await expect(preview).toHaveAttribute("style", /data:image\/png/);
    const original = await select.inputValue();
    await page.getByLabel(/Upload PNG background/).setInputFiles({
      name: "uploaded.png",
      mimeType: "image/png",
      buffer: Buffer.from(await image("orange"), "base64"),
    });
    await expect(select).not.toHaveValue(original);
    const next = await select.inputValue();
    expect(next).toMatch(/^asset:[a-f0-9]{64}$/);
    await page.getByRole("button", { name: "Save layout", exact: true }).click();
    await expect(page.locator(".device-state")).toContainText("2 pending");
    await context.setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(page.locator(".device-state")).toHaveText("Synced", { timeout: 12000 });
    expect((await read(page)).data.workspaces.home.layout.background).toBe(next);
    await context.setOffline(true);
    await page.reload();
    await unlock(page);
    await nav(page, "Settings");
    await customize();
    await expect(select).toHaveValue(next);
    await expect(preview).toHaveAttribute("style", /data:image\/png/);
  } finally {
    await context.setOffline(false);
    if (before) {
      const latest = await read(page);
      await page.request.post("/api/homepage/state", {
        data: { revision: latest.revision, data: before.data },
      });
      for (const { id } of latest.assets) {
        if (before.assets.some((old) => old.id === id)) continue;
        await page.request.post("/api/homepage/assets/" + id + "/delete", {
          data: { revision: (await read(page)).revision },
        });
      }
    }
  }
});

test("offline bookmark import and undo replay in order after reconnect", async ({ page, context }) => {
  test.setTimeout(70000);
  await setup(page);
  try {
    await context.setOffline(true);
    await page.getByRole("button", { name: "Bookmarks & folders" }).click();
    await page.getByText("Import & export", { exact: true }).click();
    await page.getByLabel("Import browser HTML").setInputFiles({
      name: "favorites.html",
      mimeType: "text/html",
      buffer: Buffer.from('<DL><p><DT><A HREF="https://import.example.test/">Offline test import</A></DL>'),
    });
    await page.getByRole("button", { name: "Import 1 bookmarks" }).click();
    await expect(page.locator(".device-state")).toContainText("1 pending");
    await page.getByRole("button", { name: "Undo last import" }).click();
    await expect(page.locator(".device-state")).toContainText("3 pending");
    await context.setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await page.getByLabel("Administrator password").fill("e2e-admin-password");
    await page.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(page.locator(".device-state")).toHaveText("Synced", { timeout: 12000 });
    expect((await read(page)).bookmarks.some((b) => b.name === "Offline test import")).toBe(false);
  } finally {
    await context.setOffline(false);
  }
});

test("removal respects the editing tab and clears the encrypted copy and optional files", async ({
  page,
  context,
}) => {
  test.setTimeout(60000);
  await setup(page);
  const second = await context.newPage();
  await second.goto("/");
  await second.getByLabel("Offline password", { exact: true }).fill(password);
  await second.getByRole("button", { name: "Unlock dashboard" }).click();
  await expect(second.getByRole("alert")).toContainText("other editing tab");
  await second.close();
  const remove = page.getByRole("button", { name: "Remove dashboard from this device" });
  page.once("dialog", (dialog) => dialog.dismiss());
  await remove.click();
  await expect(page.locator(".device-state")).toBeVisible();
  page.once("dialog", (dialog) => dialog.accept());
  const reloaded = page.waitForEvent("domcontentloaded");
  await remove.click();
  await reloaded;
  await expect(page.getByRole("navigation", { name: "Primary" })).toBeVisible();
  await expect.poll(() => page.evaluate(() => localStorage.getItem("homelab-edit-v1"))).toBeNull();
  await expect.poll(() => page.evaluate(async () => {
    const stores = await caches.keys();
    const home = stores.find((key) => key.startsWith("homelab-home-"));
    if (!home || stores.includes("homelab-editor-opt-in")) return -1;
    return (await (await caches.open(home)).keys()).length;
  })).toBe(4);
  const remaining = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open("homelab-edit-v1");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const req = db.transaction("data").objectStore("data").count();
    db.close();
    return new Promise<number>((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  });
  expect(remaining).toBe(0);
});
