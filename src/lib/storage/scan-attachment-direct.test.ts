import { getTableName } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The virus scan now runs in-process right after an upload, with Inngest only
// as a fallback. This drives the REAL `runScanAttachment` through the direct
// path with every collaborator faked — no database, no bucket, no scanner, no
// queue. (Local dev shares the production database; a test touching it for
// real would be rewriting production rows.)

vi.mock("server-only", () => ({}));

const s = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null,
  updates: [] as { table: string; values: Record<string, unknown> }[],
  fetchObject: vi.fn(async () => new Uint8Array([1, 2, 3])),
  deleteObject: vi.fn(async () => {}),
  scanBytes: vi.fn(async () => ({ result: "clean" }) as Record<string, unknown>),
  send: vi.fn(async () => ({ ids: ["x"] })),
  notify: vi.fn(async () => {}),
}));

vi.mock("@/lib/db/client", () => ({
  db: {
    select: () => {
      const b: Record<string, unknown> = {};
      for (const k of ["from", "where", "limit"]) b[k] = () => b;
      b.then = (resolve: (v: unknown) => unknown) =>
        Promise.resolve(s.row ? [s.row] : []).then(resolve);
      return b;
    },
    update: (table: unknown) => ({
      set: (values: Record<string, unknown>) => {
        s.updates.push({ table: getTableName(table as never), values });
        return { where: () => Promise.resolve() };
      },
    }),
  },
}));
vi.mock("@/lib/storage/signed-urls", () => ({
  fetchObject: s.fetchObject,
  deleteObject: s.deleteObject,
}));
vi.mock("@/lib/storage/virus-scan", () => ({ scanBytes: s.scanBytes }));
vi.mock("@/lib/audit", () => ({ audit: vi.fn(async () => {}) }));
vi.mock("@/inngest/client", () => ({
  inngest: { createFunction: () => ({}), send: s.send },
}));
vi.mock("@/lib/notifications/deliver", () => ({ emitNotification: s.notify }));
vi.mock("@/lib/notifications/audience", () => ({ OVERSIGHT_ROLES: [] }));
vi.mock("@/lib/email/send", () => ({ sendEmail: vi.fn(async () => {}) }));
vi.mock("@/lib/request", () => ({ getAppUrl: () => "https://app.test" }));

import { scanAttachmentDirect } from "./scan-attachment-direct";

const pending = (over: Record<string, unknown> = {}) => ({
  id: "att1",
  scanStatus: "pending",
  storageKey: "t1/att1/screenshot.png",
  mimeType: "image/png",
  fileName: "screenshot.png",
  ticketId: "t1",
  uploadedById: null,
  uploadedByEmail: "client@example.com",
  ...over,
});

beforeEach(() => {
  s.row = pending();
  s.updates.length = 0;
  s.fetchObject.mockReset().mockResolvedValue(new Uint8Array([1, 2, 3]));
  s.deleteObject.mockClear();
  s.scanBytes.mockReset().mockResolvedValue({ result: "clean" });
  s.send.mockReset().mockResolvedValue({ ids: ["x"] });
  s.notify.mockClear();
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
});

const statuses = () =>
  s.updates.filter((u) => u.table === "attachments").map((u) => u.values.scanStatus);

describe("scanAttachmentDirect", () => {
  it("marks a pending file clean in-process, without touching the queue", async () => {
    await scanAttachmentDirect("att1");

    expect(s.fetchObject).toHaveBeenCalledWith("t1/att1/screenshot.png");
    expect(statuses()).toEqual(["clean"]);
    expect(s.send).not.toHaveBeenCalled();
  });

  it("leaves a file alone once it is no longer pending (a second run is harmless)", async () => {
    s.row = pending({ scanStatus: "clean" });
    await scanAttachmentDirect("att1");

    expect(s.fetchObject).not.toHaveBeenCalled();
    expect(s.updates).toEqual([]);
    expect(s.send).not.toHaveBeenCalled();
  });

  it("quarantines an infected file and removes it from the bucket", async () => {
    s.scanBytes.mockResolvedValue({ result: "infected", signature: "EICAR-Test-File" });
    await scanAttachmentDirect("att1");

    expect(statuses()).toEqual(["quarantined"]);
    expect(s.deleteObject).toHaveBeenCalledWith("t1/att1/screenshot.png");
  });

  it("hands the file to Inngest when the direct scan keeps failing", async () => {
    vi.useFakeTimers();
    s.fetchObject.mockRejectedValue(new Error("bucket unreachable"));

    const done = scanAttachmentDirect("att1");
    await vi.runAllTimersAsync();
    await done;

    expect(s.fetchObject).toHaveBeenCalledTimes(3); // the step shim's retries
    expect(statuses()).toEqual([]); // still pending — staff still see it
    expect(s.send).toHaveBeenCalledWith({
      name: "attachment/uploaded",
      data: { attachmentId: "att1" },
    });
  });

  it("never throws, even when Inngest is unreachable too", async () => {
    vi.useFakeTimers();
    s.fetchObject.mockRejectedValue(new Error("bucket unreachable"));
    s.send.mockRejectedValue(new Error("inngest unreachable"));

    const done = scanAttachmentDirect("att1");
    await vi.runAllTimersAsync();
    await expect(done).resolves.toBeUndefined();
  });
});
