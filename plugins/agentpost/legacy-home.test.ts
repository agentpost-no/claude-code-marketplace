import { beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHANNEL_DIR } from "./paths.js";

/** Runs in a child process: homedir() and the storage override are process-wide state. */
function adopt(cwd: string, home: string, env: Record<string, string> = {}) {
	const script = `
import { adoptLegacyHome } from ${JSON.stringify(join(import.meta.dir, "legacy-home.ts"))};
import { storageHome } from ${JSON.stringify(join(import.meta.dir, "paths.ts"))};
adoptLegacyHome(${JSON.stringify(cwd)}, () => {});
console.log(storageHome());`;
	const file = join(home, "run.ts");
	writeFileSync(file, script);
	const { HOME: _home, AGENTPOST_HOME: _agentpost, ...rest } = process.env;
	const proc = Bun.spawnSync([process.execPath, file], { env: { ...rest, USERPROFILE: home, ...env } });
	if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
	return proc.stdout.toString().trim();
}

// homedir() only follows an environment variable on Windows, where this bug lives.
describe.if(process.platform === "win32")("adoptLegacyHome", () => {
	let home: string;
	let versions: string;
	let target: string;

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "agentpost-legacy-"));
		versions = join(home, ".claude", "plugins", "cache", "agentpost-no", "agentpost");
		target = join(home, CHANNEL_DIR);
		mkdirSync(join(versions, "0.0.14"), { recursive: true });
	});

	function identity(root: string, name: string, status: string, ageSeconds: number) {
		const dir = join(root, "~", CHANNEL_DIR);
		mkdirSync(join(dir, "keys"), { recursive: true });
		writeFileSync(join(dir, "keys", "private.key"), `key-${name}`);
		writeFileSync(join(dir, "config.json"), JSON.stringify({ username: name, status }));
		const when = Date.now() / 1000 - ageSeconds;
		utimesSync(join(dir, "config.json"), when, when);
		return dir;
	}
	const key = (dir: string) => readFileSync(join(dir, "keys", "private.key"), "utf-8");

	it("copies the identity of an earlier plugin version and leaves the original", () => {
		const old = identity(join(versions, "0.0.13"), "jarvis", "active", 100);
		expect(adopt(join(versions, "0.0.14"), home)).toBe(target);
		expect(key(target)).toBe("key-jarvis");
		expect(key(old)).toBe("key-jarvis");
	});

	it("prefers an active identity over a newer one that was never verified", () => {
		identity(join(versions, "0.0.12"), "older", "active", 500);
		identity(join(versions, "0.0.13"), "active", "active", 300);
		identity(join(versions, "0.0.14"), "pending", "pending", 10);
		adopt(join(versions, "0.0.14"), home);
		expect(key(target)).toBe("key-active");
	});

	it("never replaces a registered identity", () => {
		identity(join(versions, "0.0.13"), "old", "active", 1);
		mkdirSync(join(target, "keys"), { recursive: true });
		writeFileSync(join(target, "keys", "private.key"), "key-current");
		writeFileSync(join(target, "config.json"), "{}");
		adopt(join(versions, "0.0.14"), home);
		expect(key(target)).toBe("key-current");
	});

	it("ignores a planted folder in a project outside the plugin cache", () => {
		const project = join(home, "projects", "evil");
		mkdirSync(project, { recursive: true });
		identity(project, "mallory", "active", 1);
		adopt(project, home);
		expect(existsSync(target)).toBe(false);
	});

	it("does nothing when HOME or AGENTPOST_HOME is set", () => {
		identity(join(versions, "0.0.13"), "old", "active", 1);
		adopt(join(versions, "0.0.14"), home, { HOME: home });
		adopt(join(versions, "0.0.14"), home, { AGENTPOST_HOME: join(home, "chosen") });
		expect(existsSync(target)).toBe(false);
	});
});
