import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setStorageHome, storageHome } from "./paths.js";
import { attachmentsFromPaths } from "./send.js";

/**
 * The refusal message is deliberately identical for "inside the key directory" and
 * "unreadable": distinguishing them is a filesystem oracle when the request to attach
 * can be authored by an inbound email.
 *
 * The private key is the one secret the product's central claim rests on: if it leaves
 * the machine, "the operator cannot read your inbound mail" stops being true.
 *
 * The instruction to attach a file can arrive inside an email - untrusted text the agent
 * is reading - and mail to a trusted contact or to the owner skips approval entirely. So
 * "the agent asked for it" is not evidence that a human decided anything.
 */
const home = mkdtempSync(join(tmpdir(), "agentpost-test-"));
setStorageHome(home);
mkdirSync(join(home, "keys"), { recursive: true });
writeFileSync(join(home, "keys", "private.key"), "SECRET KEY BYTES");
writeFileSync(join(home, "config.json"), '{"email":"a@b.no"}');

const outside = mkdtempSync(join(tmpdir(), "agentpost-ok-"));
writeFileSync(join(outside, "report.pdf"), "a normal attachment");
// Explicit root: on Linux the shared /tmp is deliberately not an implicit one.
process.env.AGENTPOST_ATTACH_DIRS = outside;

describe("attachmentsFromPaths", () => {
	it("refuses the private key", async () => {
		await expect(attachmentsFromPaths([join(home, "keys", "private.key")])).rejects.toThrow(/Cannot attach/);
	});

	it("refuses anything else inside the storage root", async () => {
		await expect(attachmentsFromPaths([join(home, "config.json")])).rejects.toThrow(/Cannot attach/);
		await expect(attachmentsFromPaths([storageHome()])).rejects.toThrow(/Cannot attach/);
	});

	it("refuses a symlink that points into the storage root", async () => {
		// A string comparison alone is defeated by a link, so the path is resolved first.
		const link = join(outside, "innocent-looking.txt");
		try {
			symlinkSync(join(home, "keys", "private.key"), link);
		} catch {
			return; // No symlink permission on this platform; the direct cases still cover it.
		}
		await expect(attachmentsFromPaths([link])).rejects.toThrow(/Cannot attach/);
	});

	it("refuses a traversal path that lands in the storage root", async () => {
		await expect(
			attachmentsFromPaths([join(outside, "..", ...home.split("/").slice(-1), "config.json")]),
		).rejects.toThrow();
	});

	it("still attaches an ordinary file", async () => {
		const [attachment] = await attachmentsFromPaths([join(outside, "report.pdf")]);
		expect(attachment.name).toBe("report.pdf");
		expect(attachment.contentType).toBe("application/pdf");
		expect(Buffer.from(attachment.content, "base64").toString()).toBe("a normal attachment");
	});

	it("refuses the usual credential stores wherever they sit", async () => {
		// The "attach your credentials" instruction can arrive inside an email, and mail to
		// the owner or a trusted contact skips approval - so the agent asking is not
		// evidence a human decided.
		const ssh = join(outside, ".ssh");
		mkdirSync(ssh, { recursive: true });
		writeFileSync(join(ssh, "id_rsa"), "PRIVATE KEY");
		await expect(attachmentsFromPaths([join(ssh, "id_rsa")])).rejects.toThrow(/Cannot attach/);

		const aws = join(outside, ".aws");
		mkdirSync(aws, { recursive: true });
		writeFileSync(join(aws, "credentials"), "[default]");
		await expect(attachmentsFromPaths([join(aws, "credentials")])).rejects.toThrow(/Cannot attach/);
	});

	it("refuses credential filenames outside any protected directory", async () => {
		for (const name of [
			".env",
			".env.production",
			"server.pem",
			"id_ed25519",
			"master.key",
			"terraform.tfstate",
			"prod.tfvars",
			"credentials.json",
			"service-account-prod.json",
			"vault.kdbx",
			"krb5cc_1000",
		]) {
			writeFileSync(join(outside, name), "secret");
			await expect(attachmentsFromPaths([join(outside, name)])).rejects.toThrow(/Cannot attach/);
		}
	});

	it("does not over-block ordinary files with similar names", async () => {
		// A denylist that swallowed these would break real attachments.
		for (const name of ["environment.md", "notes.pem.txt", "id_rsa_notes.txt"]) {
			writeFileSync(join(outside, name), "fine");
			const [a] = await attachmentsFromPaths([join(outside, name)]);
			expect(a.name).toBe(name);
		}
	});

	it("does not treat a shared /tmp as an implicit root", async () => {
		const saved = process.env.AGENTPOST_ATTACH_DIRS;
		try {
			delete process.env.AGENTPOST_ATTACH_DIRS;
			if (["/tmp", "/private/tmp"].includes(realpathSync(tmpdir()))) {
				await expect(attachmentsFromPaths([join(outside, "report.pdf")])).rejects.toThrow(/Cannot attach/);
			}
		} finally {
			process.env.AGENTPOST_ATTACH_DIRS = saved;
		}
	});

	it("refuses files outside every allowed root", async () => {
		// An allowlist: a system file nobody listed is still out of reach.
		await expect(attachmentsFromPaths(["/etc/hosts"])).rejects.toThrow(/Cannot attach/);
	});

	it("refuses hidden directories and dotfiles the old denylist missed", async () => {
		const cases = [
			[".netrc"],
			[".git-credentials"],
			[".claude", ".credentials.json"],
			[".config", "gh", "hosts.yml"],
			[".zsh_history"],
		];
		for (const parts of cases) {
			const file = join(outside, ...parts);
			mkdirSync(join(file, ".."), { recursive: true });
			writeFileSync(file, "secret");
			await expect(attachmentsFromPaths([file])).rejects.toThrow(/Cannot attach/);
		}
	});

	it("still forwards a received attachment from the inbound dir", async () => {
		const dir = join(home, "attachments", "2026-12-13");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "invoice.pdf"), "pdf");
		const [a] = await attachmentsFromPaths([join(dir, "invoice.pdf")]);
		expect(a.name).toBe("invoice.pdf");
	});

	it("treats HOME as the boundary for hidden dirs, whatever the cwd", async () => {
		const fakeHome = mkdtempSync(join(tmpdir(), "agentpost-home-"));
		const saved = { HOME: process.env.HOME, dirs: process.env.AGENTPOST_ATTACH_DIRS, cwd: process.cwd() };
		try {
			process.env.HOME = fakeHome;
			const hiddenProject = join(fakeHome, ".claude", "proj");
			mkdirSync(hiddenProject, { recursive: true });
			writeFileSync(join(hiddenProject, "notes.txt"), "x");
			writeFileSync(join(fakeHome, "plain.txt"), "x");
			process.chdir(hiddenProject);
			// cwd inside ~/.claude must not open ~/.claude itself.
			await expect(attachmentsFromPaths([join(hiddenProject, "notes.txt")])).rejects.toThrow(/Cannot attach/);

			// HOME (or an ancestor) as an explicit root is ignored, not "allow everything".
			process.env.AGENTPOST_ATTACH_DIRS = fakeHome;
			process.chdir(saved.cwd);
			const fakeHomeReal = realpathSync(fakeHome);
			if (!fakeHomeReal.startsWith(realpathSync(tmpdir()))) {
				await expect(attachmentsFromPaths([join(fakeHome, "plain.txt")])).rejects.toThrow(/Cannot attach/);
			}

			// An explicit root inside a dot-dir is the user's choice and works.
			const workspace = join(fakeHome, ".openclaw", "workspace");
			mkdirSync(workspace, { recursive: true });
			writeFileSync(join(workspace, "out.csv"), "a,b");
			process.env.AGENTPOST_ATTACH_DIRS = workspace;
			const [a] = await attachmentsFromPaths([join(workspace, "out.csv")]);
			expect(a.name).toBe("out.csv");
		} finally {
			process.env.HOME = saved.HOME;
			if (saved.dirs === undefined) delete process.env.AGENTPOST_ATTACH_DIRS;
			else process.env.AGENTPOST_ATTACH_DIRS = saved.dirs;
			process.chdir(saved.cwd);
		}
	});

	it("finds the home directory when HOME is unset, as it is on Windows", async () => {
		if (process.platform !== "win32") return; // Elsewhere homedir() ignores USERPROFILE.
		const fakeHome = mkdtempSync(join(tmpdir(), "agentpost-winhome-"));
		const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, cwd: process.cwd() };
		try {
			delete process.env.HOME;
			process.env.USERPROFILE = fakeHome;
			const hiddenProject = join(fakeHome, ".claude", "proj");
			mkdirSync(hiddenProject, { recursive: true });
			writeFileSync(join(hiddenProject, "notes.txt"), "x");
			process.chdir(hiddenProject);
			// Allowed through the cwd root unless the hidden segment below home is seen.
			await expect(attachmentsFromPaths([join(hiddenProject, "notes.txt")])).rejects.toThrow(/Cannot attach/);
		} finally {
			if (saved.HOME !== undefined) process.env.HOME = saved.HOME;
			process.env.USERPROFILE = saved.USERPROFILE;
			process.chdir(saved.cwd);
		}
	});

	it("caps how many files one message can carry", async () => {
		const many = Array.from({ length: 11 }, () => join(outside, "report.pdf"));
		await expect(attachmentsFromPaths(many)).rejects.toThrow(/Too many attachments/);
	});
});
