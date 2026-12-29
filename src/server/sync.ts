import { syncId } from "../shared/syncId.js";
import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { homepageDataSchema } from "../shared/homepage.js";

const identity = "dashboard_sync_id_v1";
const device = z.string().uuid();
const version = z.coerce.number().int().nonnegative();
const metadata = {
  "x-sync-device": device,
  "x-sync-operation": device,
  "x-sync-server": device,
  "x-sync-previous": z.union([device, z.literal("first")]),
  "x-sync-revision": version,
};
const state = { where: { id: "main" }, select: { revision: true } };
const limit = 4096;
export async function registerSync(app: FastifyInstance, db: PrismaClient) {
  const server = (
    await db.systemConfig.upsert({
      where: { key: identity },
      create: { key: identity, value: randomUUID() },
      update: {},
    })
  ).value;
  app.get("/api/sync/status", async (request) => {
    const { id } = z.object({ id: device }).parse(request.query);
    const [home, latest, receipt] = await db.$transaction([
      db.homepageState.findUniqueOrThrow(state),
      db.syncChange.findFirst({ orderBy: { cursor: "desc" } }),
      db.syncReceipt.findUnique({ where: { device: id } }),
    ]);
    return { server, revision: home.revision, cursor: latest?.cursor ?? 0, receipt };
  });

  // Only config edits enter this log. A cursor outside the retention window
  // requires a fresh snapshot, with the encrypted outbox left intact.
  app.get("/api/sync/changes", async (request) => {
    const { since } = z.object({ since: version }).parse(request.query);
    return db.$transaction(async (tx) => {
      const rows = await tx.syncChange.findMany({
        where: { cursor: { gt: since } },
        orderBy: { cursor: "asc" },
        take: limit + 1,
      });
      if (rows.length > limit || (rows.length && rows[0].cursor !== since + 1)) return { reset: true };
      const kinds = [...new Set(rows.map((r) => r.kind))];
      const ids = [...new Set(rows.filter((r) => r.kind === "bookmark").map((r) => r.item))];
      if (ids.length > 500) return { reset: true };
      const bookmarks = ids.length
        ? await tx.resource.findMany({
            where: { purpose: "bookmark", id: { in: ids } },
            select: {
              id: true,
              name: true,
              url: true,
              notes: true,
              favorite: true,
              workspaceId: true,
              collectionId: true,
              readingState: true,
              deletedAt: true,
              sortOrder: true,
              updatedAt: true,
            },
          })
        : [];
      const home = await tx.homepageState.findUniqueOrThrow({ where: state.where });
      return {
        cursor: rows.at(-1)?.cursor ?? since,
        revision: home.revision,
        kinds,
        ids,
        bookmarks: bookmarks.map((b) => ({ ...b, notes: b.notes ?? "" })),
        data: kinds.includes("HomepageState") ? homepageDataSchema.parse(home.data) : undefined,
        assets: kinds.includes("HomepageAsset")
          ? await tx.homepageAsset.findMany({ select: { id: true, mimeType: true } })
          : undefined,
      };
    });
  });
}

// Reuse the same validators, reauthentication checks and mutation handlers.
// Inside the outer transaction, nested transactions join its lifetime. Prisma
// promises from the array form execute in order on the same connection.
function joined(tx: Prisma.TransactionClient): PrismaClient {
  return new Proxy(tx, {
    get(target, property) {
      if (property !== "$transaction") return Reflect.get(target, property);
      return async (work: ((client: Prisma.TransactionClient) => Promise<unknown>) | Promise<unknown>[]) => {
        if (typeof work === "function") return work(tx);
        const values = [];
        for (const step of work) values.push(await step);
        return values;
      };
    },
  }) as PrismaClient;
}

export function creationId(request: FastifyRequest) {
  const operation = request.headers["x-sync-operation"];
  return operation ? syncId(device.parse(operation)) : undefined;
}

export function syncWrite(
  db: PrismaClient,
  handler: (request: FastifyRequest, reply: FastifyReply, prisma: PrismaClient) => Promise<unknown>,
) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.headers["x-sync-operation"] === undefined) return handler(request, reply, db);
    const headers = z.object(metadata).parse(request.headers);
    const id = headers["x-sync-device"];
    const operation = headers["x-sync-operation"];
    const previous = headers["x-sync-previous"];
    return db.$transaction(
      async (tx) => {
        const current = await tx.homepageState.findUniqueOrThrow(state);
        const receipt = await tx.syncReceipt.findUnique({ where: { device: id } });
        const server = await tx.systemConfig.findUniqueOrThrow({ where: { key: identity } });
        if (
          server.value !== headers["x-sync-server"] ||
          current.revision !== headers["x-sync-revision"] ||
          previous !== (receipt?.operation ?? "first") ||
          operation === previous
        ) {
          return reply.code(409).send({ error: "Dashboard changed. Refresh before synchronizing." });
        }
        const result = await handler(request, reply, joined(tx));
        if (reply.sent || reply.statusCode >= 400) return result;
        await tx.syncReceipt.upsert({
          where: { device: id },
          create: { device: id, operation },
          update: { operation },
        });
        return result;
      },
      { timeout: 15000 },
    );
  };
}
