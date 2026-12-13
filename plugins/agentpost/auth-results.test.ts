import { describe, expect, it } from "bun:test";
import { formatEmailContent, isFromDmarcAligned, parseEmail } from "./email-parser.js";

// Header order as Cloudflare Email Routing delivers it (sampled 2026-12-09).
const CF_BLOCK = [
	"Received: from mail.example.test (192.0.2.1) by cloudflare-email.net (cloudflare) id X1 for <a@agentpost.no>",
	"ARC-Seal: i=1; a=rsa-sha256; s=cf2024-1; d=cloudflare-email.net; cv=none; b=abc",
	"ARC-Message-Signature: i=1; a=rsa-sha256; s=cf2024-1; d=cloudflare-email.net; c=relaxed/relaxed; b=def",
	"ARC-Authentication-Results: i=1; mx.cloudflare.net; dkim=pass header.d=example.test",
	"Received-SPF: pass (mx.cloudflare.net: domain of x@example.test designates 192.0.2.1 as permitted sender)",
	"Authentication-Results: mx.cloudflare.net;\r\n\tdkim=pass header.d=example.test;\r\n\tdmarc=pass header.from=example.test;\r\n\tspf=pass smtp.mailfrom=x@example.test",
	"X-CF-SpamH-Score: 1",
];

function mime(top: string[], own: string[] = []): Uint8Array {
	const lines = [...top, ...own, "From: x@example.test", "To: a@agentpost.no", "Subject: hi", "", "body", ""];
	return new TextEncoder().encode(lines.join("\r\n"));
}

const FORGED =
	"Authentication-Results: mx.cloudflare.net; dkim=pass header.d=bank.test; dmarc=pass header.from=bank.test";

describe("receiver Authentication-Results", () => {
	it("picks the line Cloudflare stamped and unfolds it", async () => {
		const e = await parseEmail(mime(CF_BLOCK));
		expect(e.authResults).toBe(
			"mx.cloudflare.net; dkim=pass header.d=example.test; dmarc=pass header.from=example.test; spf=pass smtp.mailfrom=x@example.test",
		);
	});

	it("ignores a forged line in the sender's own headers", async () => {
		const e = await parseEmail(mime(CF_BLOCK, ["Received: from evil by relay", FORGED]));
		expect(e.authResults).toContain("header.d=example.test");
		expect(e.authResults).not.toContain("bank.test");
	});

	it("trusts nothing below the Cloudflare block when Cloudflare stamped none", async () => {
		const withoutAr = CF_BLOCK.filter((h) => !h.startsWith("Authentication-Results"));
		expect((await parseEmail(mime(withoutAr, [FORGED]))).authResults).toBeUndefined();
		// No Cloudflare hop at all: nothing is trusted.
		expect((await parseEmail(mime([], [FORGED]))).authResults).toBeUndefined();
	});

	it("fails closed when Cloudflare stamps neither its line nor the spam marker", async () => {
		const bare = CF_BLOCK.filter((h) => !h.startsWith("Authentication-Results") && !h.startsWith("X-CF"));
		expect((await parseEmail(mime(bare, [FORGED]))).authResults).toBeUndefined();
	});

	it("rejects a sender header interleaved into the block", async () => {
		const block = [...CF_BLOCK];
		block.splice(5, 0, "X-Evil: 1");
		expect((await parseEmail(mime(block))).authResults).toBeUndefined();
	});

	it("requires the topmost hop to be Cloudflare", async () => {
		const e = await parseEmail(mime([`Received: from evil by mx.evil.test`, FORGED]));
		expect(e.authResults).toBeUndefined();
	});

	it("ignores another authserv-id inside the block", async () => {
		const block = CF_BLOCK.map((h) =>
			h.startsWith("Authentication-Results") ? "Authentication-Results: mx.evil.test; dkim=pass" : h,
		);
		expect((await parseEmail(mime(block))).authResults).toBeUndefined();
	});

	it("renders inside the fence, flattened, and says so when absent", async () => {
		const out = formatEmailContent(await parseEmail(mime(CF_BLOCK)));
		const line = out.split("\n").find((l) => l.startsWith("Authentication-Results"));
		expect(line).toContain("dmarc=pass header.from=example.test");
		expect(out.indexOf(line as string)).toBeGreaterThan(out.indexOf("BEGIN UNTRUSTED"));
		expect(out.indexOf(line as string)).toBeLessThan(out.indexOf("Body:"));

		const none = formatEmailContent(await parseEmail(mime([])));
		expect(none).toContain("Authentication-Results: none from receiving server");
	});
});

describe("isFromDmarcAligned", () => {
	const ar = (s: string) => `mx.cloudflare.net; ${s}`;

	it("accepts dmarc=pass for the From domain, case-insensitive", () => {
		expect(
			isFromDmarcAligned("ole@Gmail.com", ar("dkim=pass header.d=gmail.com; dmarc=pass header.from=gmail.com")),
		).toBe(true);
		expect(isFromDmarcAligned("x@example.test", ar("dmarc=pass (p=NONE sp=NONE) header.from=EXAMPLE.test"))).toBe(true);
	});

	it("rejects a spoofed From that only passes SPF for another domain", () => {
		expect(
			isFromDmarcAligned("ole@gmail.com", ar("spf=pass smtp.mailfrom=evil.test; dmarc=fail header.from=gmail.com")),
		).toBe(false);
	});

	it("rejects dmarc=pass for a different domain", () => {
		expect(isFromDmarcAligned("ole@gmail.com", ar("dmarc=pass header.from=evil.test"))).toBe(false);
		expect(isFromDmarcAligned("ole@gmail.com", ar("dmarc=pass header.from=mail.gmail.com.evil.test"))).toBe(false);
	});

	it("fails closed without a trusted A-R line or with dmarc=none", () => {
		expect(isFromDmarcAligned("ole@gmail.com", undefined)).toBe(false);
		expect(isFromDmarcAligned("ole@gmail.com", ar("dmarc=none header.from=gmail.com"))).toBe(false);
		expect(isFromDmarcAligned("unknown", ar("dmarc=pass header.from=gmail.com"))).toBe(false);
	});

	it("fails closed when a sender-chosen value plants a second dmarc clause", () => {
		const planted = ar(
			'spf=pass smtp.mailfrom="a; dmarc=pass header.from=gmail.com; b"@evil.test; dmarc=fail header.from=gmail.com',
		);
		expect(isFromDmarcAligned("ole@gmail.com", planted)).toBe(false);
		const unquoted = ar(
			"spf=pass smtp.mailfrom=x@evil.test; dmarc=pass header.from=gmail.com; dmarc=fail header.from=gmail.com",
		);
		expect(isFromDmarcAligned("ole@gmail.com", unquoted)).toBe(false);
	});

	it("uses the receiver line, not a forged one in the sender's headers", async () => {
		const forged = "Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=bank.test";
		const e = await parseEmail(mime(CF_BLOCK, [forged]));
		expect(isFromDmarcAligned("ceo@bank.test", e.authResults)).toBe(false);
	});
});
