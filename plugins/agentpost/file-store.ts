import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Distinguishes concurrent writes from one process; the pid distinguishes processes. */
let tmpCounter = 0;

const LOCK_ERRORS = new Set(["EPERM", "EACCES", "EBUSY"]);
const LOCK_ATTEMPTS = 60;

/**
 * Run a file operation, waiting out another process that has the file open.
 *
 * Windows refuses to replace or open a file while another session is replacing it, and
 * virus scanners hold new files for a moment. POSIX has no such lock, so there a
 * permission error is final and is thrown at once. Waits up to about 1.5 seconds.
 */
function retryWhileLocked<T>(operation: () => T): T {
	for (let attempt = 1; ; attempt++) {
		try {
			return operation();
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code ?? "";
			if (process.platform !== "win32" || !LOCK_ERRORS.has(code) || attempt >= LOCK_ATTEMPTS) throw err;
			// Random, so two writers do not keep colliding in step.
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5 + Math.random() * 40);
		}
	}
}

export function loadJsonFile<T>(path: string, defaultValue: T): T {
	let raw: string;
	try {
		raw = retryWhileLocked(() => readFileSync(path, "utf-8"));
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return defaultValue;
		// Unreadable is not corrupt. Returning the default here would let the next save
		// overwrite a good file with an empty one.
		throw err;
	}
	try {
		return JSON.parse(raw);
	} catch {
		// The file exists but is not parseable (e.g. a write was interrupted mid-flush).
		// Preserve it as .bad instead of silently discarding it - the next save would
		// otherwise overwrite the only recoverable copy with the default value.
		try {
			renameSync(path, `${path}.bad`);
		} catch {
			// Best-effort backup; fall through to the default either way.
		}
		return defaultValue;
	}
}

export function saveJsonFile<T>(path: string, data: T): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	// Write to a temp file then atomically rename into place, so a crash mid-write can
	// never leave a truncated/invalid JSON file (rename is atomic on POSIX).
	//
	// The temp name must be unique per writer. Two Claude Code sessions both run this MCP
	// server against the same default storage home, which is the ordinary setup rather
	// than an exotic one - and with a fixed `${path}.tmp` their writeFileSync calls
	// (O_TRUNC) interleave, so the atomic rename publishes mixed bytes. A corrupt
	// inbox.json is the bad direction: loadJsonFile resets it, the dedupe set is lost, and
	// mail.ts then gives the agent a second turn for an email the server redelivers.
	tmpCounter = (tmpCounter + 1) % 1_000_000;
	const tmp = `${path}.${process.pid}.${tmpCounter}.tmp`;
	try {
		writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
		chmodSync(tmp, 0o600);
		retryWhileLocked(() => renameSync(tmp, path));
	} catch (err) {
		rmSync(tmp, { force: true });
		throw err;
	}
}
