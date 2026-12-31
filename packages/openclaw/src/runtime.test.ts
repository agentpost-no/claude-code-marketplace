import { describe, expect, it } from "bun:test";
import { staysInThread } from "./runtime.js";

describe("staysInThread", () => {
	it("keeps a file in the thread when it is addressed to the thread's recipient", () => {
		expect(staysInThread("carol@example.com", " Carol@Example.com ", true)).toBe(true);
	});

	it("never sends a file to a thread recipient it was not addressed to", () => {
		expect(staysInThread("mallory@example.com", "carol@example.com", true)).toBe(false);
	});

	it("leaves text replies as they were", () => {
		expect(staysInThread("mallory@example.com", "carol@example.com", false)).toBe(true);
	});
});
