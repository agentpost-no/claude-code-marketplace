import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { CHANNEL_DIR, hasExplicitStorageHome, setStorageHome, storageHome, userHome } from "./paths.js";

/**
 * Carry over an identity stored in the wrong place by plugin 0.0.13 and older.
 *
 * Those versions fell back to a literal "~" when HOME was unset, which is the normal case
 * on Windows. The path was relative, and Claude Code starts the server inside the plugin
 * cache (.claude/plugins/cache/<marketplace>/<plugin>/<version>), so keys and config landed
 * in a folder that belongs to one plugin version. An update then started with new keys,
 * and the worker refuses a new key for a taken name: the agent had lost its address.
 *
 * Copies, never moves or deletes: the old folder is the only other copy of the private key.
 * Only the plugin cache is searched. Any other working directory may be a project someone
 * else wrote, and a planted "~" folder there must not become the user's mail identity.
 */
export function adoptLegacyHome(cwd: string = process.cwd(), log: (m: string) => void = console.error): void {
	if (process.env.HOME || hasExplicitStorageHome()) return;
	const target = storageHome();
	if (existsSync(join(target, "config.json"))) return;

	const claudeDir = process.env.CLAUDE_CONFIG_DIR?.trim() || join(userHome(), ".claude");
	const cacheRoot = resolve(claudeDir, "plugins") + sep;
	if (!resolve(cwd).toLowerCase().startsWith(cacheRoot.toLowerCase())) return;

	const found = findLegacyHomes(cwd);
	if (found.length === 0) return;
	const source = found[0];
	if (found.length > 1) {
		log(`[agentpost] Several old identities found, using the latest. Left in place: ${found.slice(1).join(", ")}`);
	}

	const staging = `${target}.${process.pid}.tmp`;
	try {
		mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
		cpSync(source, staging, { recursive: true });
		// Checked again: another session may have finished the same copy meanwhile.
		if (existsSync(join(target, "config.json"))) {
			rmSync(staging, { recursive: true, force: true });
			return;
		}
		// Without a config these are keys no address was registered for. Set aside, not deleted.
		if (existsSync(target)) renameSync(target, `${target}.unregistered-${Date.now()}`);
		renameSync(staging, target);
		log(`[agentpost] Moved to a permanent location: copied ${source} to ${target}`);
	} catch (err) {
		rmSync(staging, { recursive: true, force: true });
		// Another session may have finished the same copy first.
		if (existsSync(join(target, "config.json"))) return;
		// Keep the address working from where it is rather than starting with new keys.
		setStorageHome(source);
		log(`[agentpost] Could not copy ${source} to ${target}, using it in place: ${String(err)}`);
	}
}

/** Registered identities under this plugin version and its siblings: active first, then newest. */
function findLegacyHomes(cwd: string): string[] {
	const versions = dirname(resolve(cwd));
	const out: Array<{ dir: string; active: boolean; modified: number }> = [];
	for (const entry of readdirSync(versions, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const dir = join(versions, entry.name, "~", CHANNEL_DIR);
		try {
			const configFile = join(dir, "config.json");
			const config = JSON.parse(readFileSync(configFile, "utf-8")) as { status?: string } | null;
			if (!config || !existsSync(join(dir, "keys", "private.key"))) continue;
			out.push({ dir, active: config.status === "active", modified: statSync(configFile).mtimeMs });
		} catch {
			// No identity here, or one that cannot be read.
		}
	}
	return out
		.sort((a, b) => Number(b.active) - Number(a.active) || b.modified - a.modified)
		.map((candidate) => candidate.dir);
}
