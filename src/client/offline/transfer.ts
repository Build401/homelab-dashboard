import { exportLinks, parseBookmarkHtml } from "../../shared/bookmarkFile";
import { syncId } from "../../shared/syncId";
import { bookmarkInputSchema, type WorkspaceId } from "../../shared/homepage";
import { batch, bulk, homePath, type Snapshot } from "./model";

export class Transfer {
  private preview?: {
    token: string;
    workspaceId: WorkspaceId;
    revision: number;
    items: ReturnType<typeof parseBookmarkHtml>;
  };
  private undo?: { token: string; ids: string[]; revision: number };
  export(s: Snapshot, path: string) {
    const params = new URL(path, location.origin).searchParams;
    return exportLinks(s.home, params.get("workspaceId")!, params.get("format")!);
  }
  async run(
    s: Snapshot,
    path: string,
    input: unknown,
    save: (operations: [string, object][]) => Promise<Snapshot>,
  ) {
    const { token, workspaceId, html } = input as { token: string; workspaceId: WorkspaceId; html: string };
    const home = s.home;
    if (path.endsWith("/preview")) {
      const urls = new Set(home.bookmarks.filter((b) => b.workspaceId === workspaceId).map((b) => b.url));
      const entries = parseBookmarkHtml(html);
      const items = entries.filter((b) => !urls.has(b.url) && urls.add(b.url));
      this.preview = { token: crypto.randomUUID(), workspaceId, revision: home.revision, items };
      return {
        token: this.preview.token,
        additions: items.length,
        duplicates: entries.length - items.length,
        collections: [...new Set(items.map((b) => b.folders.join(" / ")).filter(Boolean))],
        sample: items.slice(0, 20),
      };
    }
    if (path.endsWith("/undo")) {
      if (!this.undo || this.undo.revision !== home.revision || this.undo.token !== token)
        throw new Error("Import has changed since it was saved.");
      const { ids } = this.undo;
      const next = await save([
        [bulk, { action: "trash", ids }],
        [bulk, { action: "delete", ids }],
      ]);
      this.undo = undefined;
      return next.home;
    }
    if (!this.preview || this.preview.token !== token || this.preview.revision !== home.revision)
      throw new Error("Preview expired. Retry import.");
    const preview = this.preview;
    if (preview.items.length + home.bookmarks.length > 10000) throw new Error("Bookmark limit reached.");
    const data = structuredClone(home.data);
    const ops: [string, object][] = [];
    const rows = preview.items.map((entry) => {
      let parent: string | null = null;
      for (const name of entry.folders) {
        let c = data.collections.find(
          (v) => v.workspaceId === preview.workspaceId && v.parentId === parent && v.name === name,
        );
        if (!c) {
          c = {
            name,
            parentId: parent,
            workspaceId: preview.workspaceId,
            sortOrder: data.collections.length,
            id: crypto.randomUUID(),
          };
          data.collections.push(c);
        }
        parent = c.id;
      }
      return {
        id: syncId(crypto.randomUUID()),
        bookmark: bookmarkInputSchema.parse({
          url: entry.url,
          name: entry.name,
          workspaceId: preview.workspaceId,
          collectionId: parent,
        }),
      };
    });
    if (home.data.collections.length !== data.collections.length) ops.push([homePath, { data }]);
    for (let i = 0; i < rows.length; i += 500) ops.push([batch, { links: rows.slice(i, i + 500) }]);
    const result = await save(ops);
    this.undo = { token, ids: rows.map((row) => row.id), revision: result.home.revision };
    return { ...result.home, undoToken: token };
  }
}
