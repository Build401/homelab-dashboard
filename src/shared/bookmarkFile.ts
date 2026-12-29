import { parse, type DefaultTreeAdapterMap } from "parse5";
import { bookmarkInputSchema, type HomepageSnapshot } from "./homepage.js";
function bad(message: string): never {
  throw Object.assign(new Error(message), { statusCode: 400 });
}

export function parseBookmarkHtml(html: string) {
  if (new TextEncoder().encode(html).length > 5 * 1024 * 1024) bad("Bookmark file exceeds 5 MiB");
  if (!/<DL[\s>]/i.test(html)) bad("Expected a browser bookmark HTML export");
  const root = parse(html);
  const entries: { name: string; url: string; folders: string[] }[] = [];
  type Node = DefaultTreeAdapterMap["node"];
  function text(node: Node): string {
    const pending = [node];
    const parts: string[] = [];
    let visited = 0;
    while (pending.length) {
      if (++visited > 100_000) bad("Bookmark text is too complex");
      const current = pending.pop()!;
      if ("value" in current) parts.push(current.value);
      else if ("childNodes" in current)
        for (let index = current.childNodes.length - 1; index >= 0; index--)
          pending.push(current.childNodes[index]);
    }
    return parts.join("");
  }
  let pending: string | null = null;
  let count = 0;
  function visit(node: Node, folders: string[], depth: number) {
    if (++count > 100_000 || depth > 100) bad("Bookmark HTML is too complex");
    const tag = "tagName" in node ? node.tagName : "";
    if (["script", "style", "iframe", "template"].includes(tag)) return;
    if (tag === "h3") {
      pending = text(node).trim().slice(0, 120) || "Imported";
      return;
    }
    if (tag === "a" && "attrs" in node) {
      const href = node.attrs.find((a) => a.name === "href")?.value;
      if (!href) return;
      const parsed = bookmarkInputSchema.safeParse({
        name: text(node).trim().slice(0, 160) || href.slice(0, 160),
        url: href,
        workspaceId: "home",
      });
      if (!parsed.success) bad("The bookmark file contains an invalid or unsafe URL");
      entries.push({ name: parsed.data.name, url: parsed.data.url, folders });
      if (entries.length > 10_000) bad("A bookmark import is limited to 10,000 links");
      return;
    }
    let current = folders;
    if (tag === "dl" && pending) {
      current = [...folders, pending];
      pending = null;
      if (current.length > 20) bad("Collections cannot exceed 20 levels");
    }
    if ("childNodes" in node) for (const child of node.childNodes) visit(child, current, depth + 1);
  }
  visit(root, [], 0);
  if (!entries.length) bad("No bookmarks found");
  return entries;
}
export const htmlEscape = (v: string) =>
  v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export function exportLinks(
  snapshot: {
    data: HomepageSnapshot["data"];
    bookmarks: {
      url: string | null;
      workspaceId: string;
      deletedAt: Date | string | null;
      collectionId: string | null;
      name: string;
    }[];
  },
  workspaceId: string,
  format: string,
) {
  const items = snapshot.bookmarks.filter((b) => b.workspaceId === workspaceId && !b.deletedAt);
  function folder(parentId: string | null): string {
    const links = items
      .filter((b) => b.collectionId === parentId)
      .map((b) => `<DT><A HREF="${htmlEscape(b.url ?? "")}">${htmlEscape(b.name)}</A>`)
      .join("\n");
    return (
      links +
      snapshot.data.collections
        .filter((c) => c.workspaceId === workspaceId && c.parentId === parentId)
        .sort((a, b) => a.sortOrder - b.sortOrder)
        .map((c) => `<DT><H3>${htmlEscape(c.name)}</H3>\n<DL><p>\n${folder(c.id)}\n</DL><p>`)
        .join("\n")
    );
  }
  return {
    filename: `bookmarks-${workspaceId}.${format}`,
    content:
      format === "json"
        ? JSON.stringify(
            {
              version: 1,
              collections: snapshot.data.collections.filter((c) => c.workspaceId === workspaceId),
              bookmarks: items,
            },
            null,
            2,
          )
        : `<!DOCTYPE NETSCAPE-Bookmark-file-1>\n<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">\n<TITLE>Bookmarks</TITLE>\n<H1>Bookmarks</H1>\n<DL><p>\n${folder(null)}\n</DL><p>`,
  };
}
