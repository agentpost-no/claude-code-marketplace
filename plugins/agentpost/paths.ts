import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Storage root for keys, config, threads and the local inbox.
 *
 * Resolved lazily rather than at module load: a host that embeds this client (OpenClaw,
 * or any other MCP host) decides where its state lives, and only knows its state
 * directory once its own runtime has started. Every path is derived through a function
 * so there is no import-order hazard.
 *
 * Precedence: setStorageHome() > AGENTPOST_HOME > the Claude Code channel directory.
 */
let override: string | null = null;

export function setStorageHome(dir: string): void {
	override = dir;
}

/** The user's home directory. Windows does not set HOME for native processes. */
export function userHome(): string {
	return process.env.HOME || homedir();
}

/** The default storage root, relative to a home directory. */
export const CHANNEL_DIR = join(".claude", "channels", "agentpost");

/** Whether the host or the user chose the storage root, rather than the default applying. */
export function hasExplicitStorageHome(): boolean {
	return override !== null || Boolean(process.env.AGENTPOST_HOME?.trim());
}

export function storageHome(): string {
	return override ?? (process.env.AGENTPOST_HOME?.trim() || join(userHome(), CHANNEL_DIR));
}

export function keysDir(): string {
	return join(storageHome(), "keys");
}

export function attachmentsDir(): string {
	return join(storageHome(), "attachments");
}

export function configPath(): string {
	return join(storageHome(), "config.json");
}

export function threadsPath(): string {
	return join(storageHome(), "threads.json");
}

export function inboxPath(): string {
	return join(storageHome(), "inbox.json");
}
