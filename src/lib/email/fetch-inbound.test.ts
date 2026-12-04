import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import {
  downloadInboundAttachment,
  fetchResendInboundAttachments,
  fetchWithRetry,
} from "./fetch-inbound";

// Every call here is a faked `fetch`: nothing reaches Resend or any bucket.

const fetchMock = vi.fn();
const noSleep = vi.fn(async () => {});

function res(status: number, body?: unknown, headers: Record<string, string> = {}) {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers,
  });
}

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("RESEND_API_KEY", "re_test_key");
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  fetchMock.mockReset();
  noSleep.mockClear();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("fetchWithRetry", () => {
  it("returns the first answer when it is fine", async () => {
    fetchMock.mockResolvedValueOnce(res(200, {}));
    const r = await fetchWithRetry("https://x", undefined, { sleep: noSleep });
    expect(r.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(noSleep).not.toHaveBeenCalled();
  });

  it("tries again after a 429 and then succeeds", async () => {
    fetchMock
      .mockResolvedValueOnce(res(429))
      .mockResolvedValueOnce(res(200, {}));
    const r = await fetchWithRetry("https://x", undefined, { sleep: noSleep });
    expect(r.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(noSleep).toHaveBeenCalledTimes(1);
  });

  it("tries again after a 5xx", async () => {
    fetchMock
      .mockResolvedValueOnce(res(503))
      .mockResolvedValueOnce(res(502))
      .mockResolvedValueOnce(res(200, {}));
    const r = await fetchWithRetry("https://x", undefined, { sleep: noSleep });
    expect(r.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("tries again after a network error", async () => {
    fetchMock
      .mockRejectedValueOnce(new Error("socket hang up"))
      .mockResolvedValueOnce(res(200, {}));
    const r = await fetchWithRetry("https://x", undefined, { sleep: noSleep });
    expect(r.status).toBe(200);
  });

  it("does not retry a 404 (asking twice will not help)", async () => {
    fetchMock.mockResolvedValue(res(404));
    const r = await fetchWithRetry("https://x", undefined, { sleep: noSleep });
    expect(r.status).toBe(404);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("gives up after three attempts and hands back the last error answer", async () => {
    fetchMock.mockResolvedValue(res(500));
    const r = await fetchWithRetry("https://x", undefined, { sleep: noSleep });
    expect(r.status).toBe(500);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("throws when every attempt fails to get any answer", async () => {
    fetchMock.mockRejectedValue(new Error("offline"));
    await expect(
      fetchWithRetry("https://x", undefined, { sleep: noSleep }),
    ).rejects.toThrow("offline");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("honours Retry-After, but never waits longer than the cap", async () => {
    fetchMock
      .mockResolvedValueOnce(res(429, undefined, { "retry-after": "1" }))
      .mockResolvedValueOnce(res(429, undefined, { "retry-after": "60" }))
      .mockResolvedValueOnce(res(200, {}));
    await fetchWithRetry("https://x", undefined, { sleep: noSleep });
    expect(noSleep).toHaveBeenNthCalledWith(1, 1000);
    expect(noSleep).toHaveBeenNthCalledWith(2, 2000);
  });
});

describe("fetchResendInboundAttachments", () => {
  const item = (over: Record<string, unknown> = {}) => ({
    filename: "Screenshot.png",
    content_type: "image/png",
    size: 1234,
    download_url: "https://files.example/a",
    ...over,
  });

  it("lists the attachments", async () => {
    fetchMock.mockResolvedValueOnce(res(200, { data: [item()] }));
    const r = await fetchResendInboundAttachments("em_1");
    expect(r).toEqual({
      ok: true,
      items: [
        {
          filename: "Screenshot.png",
          contentType: "image/png",
          sizeBytes: 1234,
          downloadUrl: "https://files.example/a",
        },
      ],
    });
  });

  it("says ok with nothing in it when the email has no attachments", async () => {
    fetchMock.mockResolvedValueOnce(res(200, { data: [] }));
    expect(await fetchResendInboundAttachments("em_1")).toEqual({
      ok: true,
      items: [],
    });
  });

  it("skips entries with no download link", async () => {
    fetchMock.mockResolvedValueOnce(
      res(200, { data: [item({ download_url: null }), item()] }),
    );
    const r = await fetchResendInboundAttachments("em_1");
    expect(r.ok && r.items).toHaveLength(1);
  });

  it("recovers from a rate limit instead of reporting no files", async () => {
    // This is the old bug: a single 429 used to read as "no attachments".
    vi.useFakeTimers();
    try {
      fetchMock
        .mockResolvedValueOnce(res(429))
        .mockResolvedValueOnce(res(200, { data: [item()] }));
      const pending = fetchResendInboundAttachments("em_1");
      await vi.runAllTimersAsync();
      const r = await pending;
      expect(r.ok && r.items).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a failure (not an empty list) when Resend keeps failing", async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockResolvedValue(res(500));
      const pending = fetchResendInboundAttachments("em_1");
      await vi.runAllTimersAsync();
      const r = await pending;
      expect(r).toEqual({ ok: false, reason: "the email provider answered 500" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a failure when the API key is missing", async () => {
    vi.stubEnv("RESEND_API_KEY", "");
    const r = await fetchResendInboundAttachments("em_1");
    expect(r.ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reports a failure when the answer is not JSON", async () => {
    fetchMock.mockResolvedValueOnce(new Response("<html>", { status: 200 }));
    const r = await fetchResendInboundAttachments("em_1");
    expect(r.ok).toBe(false);
  });
});

describe("downloadInboundAttachment", () => {
  const bytes = (n: number) => new Uint8Array(n).fill(1);

  it("returns the bytes", async () => {
    fetchMock.mockResolvedValueOnce(new Response(bytes(10), { status: 200 }));
    const r = await downloadInboundAttachment("https://files.example/a", 100);
    expect(r.ok && r.buffer.byteLength).toBe(10);
  });

  it("says too-large when the declared length is over the cap", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(bytes(10), { status: 200, headers: { "content-length": "5000" } }),
    );
    expect(await downloadInboundAttachment("https://x", 100)).toEqual({
      ok: false,
      reason: "too-large",
    });
  });

  it("says too-large when the real bytes are over the cap", async () => {
    fetchMock.mockResolvedValueOnce(new Response(bytes(200), { status: 200 }));
    expect(await downloadInboundAttachment("https://x", 100)).toEqual({
      ok: false,
      reason: "too-large",
    });
  });

  it("says failed for an empty body", async () => {
    fetchMock.mockResolvedValueOnce(new Response(new Uint8Array(0), { status: 200 }));
    expect(await downloadInboundAttachment("https://x", 100)).toEqual({
      ok: false,
      reason: "failed",
    });
  });

  it("says failed on a 403 without retrying", async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 403 }));
    expect(await downloadInboundAttachment("https://x", 100)).toEqual({
      ok: false,
      reason: "failed",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
