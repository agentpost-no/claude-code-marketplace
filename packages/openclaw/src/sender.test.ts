import { describe, expect, it } from "bun:test";
import { senderIdentity } from "./sender.js";

describe("senderIdentity", () => {
	it("keeps a DMARC-aligned sender as its address, lowercased like allowFrom", () => {
		expect(senderIdentity({ from: " Ole@Gmail.com ", senderAuthenticated: true })).toBe("ole@gmail.com");
	});

	it("never lets an unauthenticated From equal an allowFrom entry", () => {
		const id = senderIdentity({ from: "ole@gmail.com", senderAuthenticated: false });
		expect(id).toBe("unverified:ole@gmail.com");
		expect(["ole@gmail.com"].includes(id)).toBe(false);
	});
});
