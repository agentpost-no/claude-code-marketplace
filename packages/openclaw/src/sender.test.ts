import { describe, expect, it } from "bun:test";
import { normalizeAllowEntry, recipientAddress, senderIdentity } from "./sender.js";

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

describe("normalizeAllowEntry / recipientAddress", () => {
	it("approving an unverified pairing grants the address, not the forgeable tag", () => {
		expect(normalizeAllowEntry(" Unverified:Ole@Gmail.com ")).toBe("ole@gmail.com");
		const forged = senderIdentity({ from: "ole@gmail.com", senderAuthenticated: false });
		expect(forged).not.toBe(normalizeAllowEntry("unverified:ole@gmail.com"));
	});

	it("sends to the bare address", () => {
		expect(recipientAddress("unverified:ole@gmail.com")).toBe("ole@gmail.com");
		expect(recipientAddress("ole@gmail.com")).toBe("ole@gmail.com");
	});
});
