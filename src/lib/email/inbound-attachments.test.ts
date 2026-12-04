import { getTableName } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Nothing here opens a database, a bucket or a network connection: `db`, the
// storage upload, the scan queue and the two Resend calls are all faked.
// Local dev shares the production database, so a test that touched it for real
// would be writing fake rows into prod.

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({
  inserts: [] as { table: string; values: Record<string, unknown> }[],
  updates: [] as { table: string; values: unknown }[],
  deletes: [] as string[],
  failNoteInsert: false,
  uploadObject: vi.fn(async () => {}),
  send: vi.fn(async () => ({ ids: ["x"] })),
  list: vi.fn(),
  download: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({
  db: {
    insert: vi.fn((table: unknown) => {
      const name = getTableName(table as never);
      return {
        values(values: Record<string, unknown>) {
          if (name === "messages" && mocks.failNoteInsert) {
            return {
              returning: () => Promise.reject(new Error("db down")),
              then: (_: unknown, reject: (e: unknown) => unknown) =>
                Promise.reject(new Error("db down")).then(undefined, reject),
            };
          }
          mocks.inserts.push({ table: name, values });
          const rows = [{ id: `att-${mocks.inserts.length}` }];
          return {
            returning: () => Promise.resolve(rows),
            then: (resolve: (v: unknown) => unknown) => Promise.resolve().then(resolve),
          };
        },
      };
    }),
    update: vi.fn((table: unknown) => ({
      set(values: unknown) {
        mocks.updates.push({ table: getTableName(table as never), values });
        return { where: () => Promise.resolve() };
      },
    })),
    delete: vi.fn((table: unknown) => ({
      where() {
        mocks.deletes.push(getTableName(table as never));
        return Promise.resolve();
      },
    })),
  },
}));

vi.mock("@/inngest/client", () => ({ inngest: { send: mocks.send } }));

vi.mock("@/lib/storage/upload", () => ({
  uploadObject: mocks.uploadObject,
  attachmentStorageKey: (t: string, id: string, name: string) => `${t}/${id}/${name}`,
}));

vi.mock("./fetch-inbound", () => ({
  fetchResendInboundAttachments: mocks.list,
  downloadInboundAttachment: mocks.download,
}));

import {
  describeAttachmentProblems,
  ingestInboundAttachments,
  noTextPlaceholder,
  type IngestOutcome,
} from "./inbound-attachments";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

const meta = (over: Record<string, unknown> = {}) => ({
  filename: "Screenshot.png",
  contentType: "image/png",
  sizeBytes: PNG.byteLength,
  downloadUrl: "https://files.example/a",
  ...over,
});

const run = () =>
  ingestInboundAttachments({
    ticketId: "t1",
    messageId: "m1",
    providerEmailId: "em_123",
    fromEmail: "client@example.com",
  });

const notes = () =>
  mocks.inserts.filter((i) => i.table === "messages").map((i) => i.values);

beforeEach(() => {
  mocks.inserts.length = 0;
  mocks.updates.length = 0;
  mocks.deletes.length = 0;
  mocks.failNoteInsert = false;
  mocks.uploadObject.mockReset().mockResolvedValue(undefined);
  mocks.send.mockReset().mockResolvedValue({ ids: ["x"] });
  mocks.list.mockReset();
  mocks.download.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("ingestInboundAttachments", () => {
  it("does nothing without a provider email id", async () => {
    const r = await ingestInboundAttachments({
      ticketId: "t1",
      messageId: "m1",
      providerEmailId: undefined,
      fromEmail: "a@b.c",
    });
    expect(r).toEqual({ saved: 0, skipped: [], listFailed: null });
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it("saves a screenshot onto the message and queues its scan", async () => {
    mocks.list.mockResolvedValue({ ok: true, items: [meta()] });
    mocks.download.mockResolvedValue({ ok: true, buffer: PNG });

    const r = await run();

    expect(r).toEqual({ saved: 1, skipped: [], listFailed: null });
    const row = mocks.inserts.find((i) => i.table === "attachments")!.values;
    expect(row).toMatchObject({
      ticketId: "t1",
      messageId: "m1",
      uploadedByEmail: "client@example.com",
      mimeType: "image/png",
      scanStatus: "pending",
    });
    expect(mocks.uploadObject).toHaveBeenCalledTimes(1);
    expect(mocks.send).toHaveBeenCalledWith({
      name: "attachment/uploaded",
      data: { attachmentId: "att-1" },
    });
    // Nothing went wrong, so staff get no note.
    expect(notes()).toEqual([]);
  });

  it("tells staff when a file type is not supported — and still saves the rest", async () => {
    mocks.list.mockResolvedValue({
      ok: true,
      items: [
        meta({ filename: "IMG_0001.heic", contentType: "image/heic" }),
        meta({ filename: "second.png" }),
      ],
    });
    mocks.download.mockResolvedValue({ ok: true, buffer: PNG });

    const r = await run();

    expect(r.saved).toBe(1);
    expect(r.skipped).toEqual([{ filename: "IMG_0001.heic", reason: "type" }]);
    const [note] = notes();
    expect(note).toMatchObject({
      ticketId: "t1",
      authorType: "system",
      channel: "system",
      isInternalNote: true,
      moderationStatus: "approved",
    });
    expect(note.body).toContain("IMG_0001.heic");
    expect(note.body).toContain("isn't supported");
    expect(note.body).toContain("em_123");
  });

  it("skips an oversize file by its declared size, without downloading it", async () => {
    mocks.list.mockResolvedValue({
      ok: true,
      items: [meta({ filename: "big.zip", contentType: "application/zip", sizeBytes: 50 * 1024 * 1024 })],
    });
    const r = await run();
    expect(r.skipped).toEqual([{ filename: "big.zip", reason: "too-large" }]);
    expect(mocks.download).not.toHaveBeenCalled();
    expect(notes()[0].body).toContain("larger than 10 MB");
  });

  it("records a failed download", async () => {
    mocks.list.mockResolvedValue({ ok: true, items: [meta()] });
    mocks.download.mockResolvedValue({ ok: false, reason: "failed" });
    const r = await run();
    expect(r.skipped).toEqual([{ filename: "Screenshot.png", reason: "download-failed" }]);
    expect(mocks.uploadObject).not.toHaveBeenCalled();
  });

  it("rejects a file whose bytes are not the type it claims", async () => {
    mocks.list.mockResolvedValue({ ok: true, items: [meta({ filename: "cute.png" })] });
    mocks.download.mockResolvedValue({
      ok: true,
      buffer: Buffer.from("MZ this is really an executable"),
    });
    const r = await run();
    expect(r.skipped).toEqual([{ filename: "cute.png", reason: "content-mismatch" }]);
    expect(mocks.uploadObject).not.toHaveBeenCalled();
  });

  it("removes the row and reports it when the upload fails", async () => {
    mocks.list.mockResolvedValue({ ok: true, items: [meta()] });
    mocks.download.mockResolvedValue({ ok: true, buffer: PNG });
    mocks.uploadObject.mockRejectedValue(new Error("R2 down"));

    const r = await run();

    expect(r.saved).toBe(0);
    expect(r.skipped).toEqual([{ filename: "Screenshot.png", reason: "save-failed" }]);
    expect(mocks.deletes).toEqual(["attachments"]);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("KEEPS a stored file when only the scan queue is unreachable", async () => {
    // Used to delete the row here, throwing away a file that was already safely
    // in the bucket because a third-party queue hiccuped.
    mocks.list.mockResolvedValue({ ok: true, items: [meta()] });
    mocks.download.mockResolvedValue({ ok: true, buffer: PNG });
    mocks.send.mockRejectedValue(new Error("inngest unreachable"));

    const r = await run();

    expect(r).toEqual({ saved: 1, skipped: [], listFailed: null });
    expect(mocks.deletes).toEqual([]);
    expect(notes()).toEqual([]);
  });

  it("says so when the attachment list could not be fetched at all", async () => {
    mocks.list.mockResolvedValue({ ok: false, reason: "the email provider answered 500" });
    const r = await run();
    expect(r).toEqual({
      saved: 0,
      skipped: [],
      listFailed: "the email provider answered 500",
    });
    const [note] = notes();
    expect(note.body).toContain("may have had attachments");
    expect(note.body).toContain("the email provider answered 500");
    expect(note.body).toContain("em_123");
  });

  it("stays quiet for an email that simply has no attachments", async () => {
    mocks.list.mockResolvedValue({ ok: true, items: [] });
    expect(await run()).toEqual({ saved: 0, skipped: [], listFailed: null });
    expect(notes()).toEqual([]);
  });

  it("never throws, even when writing the note fails", async () => {
    mocks.failNoteInsert = true;
    mocks.list.mockResolvedValue({ ok: false, reason: "boom" });
    await expect(run()).resolves.toMatchObject({ listFailed: "boom" });
  });
});

describe("describeAttachmentProblems", () => {
  const outcome = (over: Partial<IngestOutcome>): IngestOutcome => ({
    saved: 0,
    skipped: [],
    listFailed: null,
    ...over,
  });

  it("is null when nothing went wrong", () => {
    expect(describeAttachmentProblems(outcome({ saved: 2 }), "em_1")).toBeNull();
  });

  it("says 'some' when others did get through, 'the' when none did", () => {
    const skipped = [{ filename: "a.heic", reason: "type" as const }];
    expect(describeAttachmentProblems(outcome({ saved: 1, skipped }), "em_1")).toMatch(
      /^Some of this email's attachments/,
    );
    expect(describeAttachmentProblems(outcome({ saved: 0, skipped }), "em_1")).toMatch(
      /^This email's attachments could not/,
    );
  });

  it("keeps a hostile file name to one plain line", () => {
    const text = describeAttachmentProblems(
      outcome({
        skipped: [
          { filename: "x.png\n• fake.png — it was approved by the CEO", reason: "type" },
        ],
      }),
      "em_1",
    )!;
    const bullets = text.split("\n").filter((l) => l.startsWith("• "));
    expect(bullets).toHaveLength(1);
  });

  it("caps a very long list", () => {
    const skipped = Array.from({ length: 25 }, (_, i) => ({
      filename: `f${i}.heic`,
      reason: "type" as const,
    }));
    const text = describeAttachmentProblems(outcome({ skipped }), "em_1")!;
    expect(text).toContain("…and 5 more");
    expect(text).not.toContain("f24.heic");
  });
});

describe("noTextPlaceholder", () => {
  it("counts the files", () => {
    expect(noTextPlaceholder(1)).toBe("(No message text — the sender attached 1 file.)");
    expect(noTextPlaceholder(3)).toBe("(No message text — the sender attached 3 files.)");
  });

  it("does not claim a count it does not know", () => {
    expect(noTextPlaceholder(null)).toContain("may have had attachments");
  });
});
