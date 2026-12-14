import { afterEach, describe, expect, it, mock } from "bun:test";
import { blockSender, unblockSender } from "./blocks";

const ctx = { workerUrl: "https://w.test", username: "sigmund", accessToken: "tok" };
const realFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = realFetch;
});

function stubFetch(status: number, body: unknown) {
	const calls: Array<{ url: string; init: RequestInit }> = [];
	globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
		calls.push({ url: String(url), init: init ?? {} });
		return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
	}) as unknown as typeof fetch;
	return calls;
}

describe("blockSender", () => {
	it("POSTs address and days with the bearer token", async () => {
		const calls = stubFetch(200, { ok: true, pattern: "spam@x.no", expiresAt: "2026-12-21T00:00:00.000Z" });
		const res = await blockSender(ctx, "Spam@x.no", 7);
		expect(res).toMatchObject({ ok: true, pattern: "spam@x.no" });
		expect(calls[0].url).toBe("https://w.test/api/agents/sigmund/blocks");
		expect(calls[0].init.method).toBe("POST");
		expect((calls[0].init.headers as Record<string, string>).Authorization).toBe("Bearer tok");
		expect(JSON.parse(String(calls[0].init.body))).toEqual({ address: "Spam@x.no", days: 7 });
	});

	it("omits days for a permanent block", async () => {
		const calls = stubFetch(200, { ok: true, pattern: "@x.no", expiresAt: null });
		await blockSender(ctx, "@x.no");
		expect(JSON.parse(String(calls[0].init.body))).toEqual({ address: "@x.no" });
	});

	it("surfaces the worker's error", async () => {
		stubFetch(400, { error: "Cannot block the owner" });
		expect(await blockSender(ctx, "owner@x.no")).toEqual({ ok: false, error: "Cannot block the owner" });
	});

	it("explains an old worker without the endpoint", async () => {
		stubFetch(404, "Not Found");
		expect((await blockSender(ctx, "a@x.no")).error).toContain("does not support");
	});

	it("refuses without a token and sends nothing", async () => {
		const calls = stubFetch(200, {});
		expect((await blockSender({ ...ctx, accessToken: null }, "a@x.no")).ok).toBe(false);
		expect(calls).toHaveLength(0);
	});
});

describe("unblockSender", () => {
	it("DELETEs and reports whether a block existed", async () => {
		const calls = stubFetch(200, { ok: true, removed: false });
		expect(await unblockSender(ctx, "a@x.no")).toEqual({ ok: true, removed: false });
		expect(calls[0].init.method).toBe("DELETE");
	});
});
