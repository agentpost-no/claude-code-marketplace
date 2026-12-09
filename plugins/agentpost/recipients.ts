/**
 * Cc recipient rules. Pure: no I/O, no imports, so every host and the inbound parser
 * share one definition of "a usable address".
 *
 * Three callers, three strictness levels:
 *   - `normalizeCc`   the agent's own input. Strict: a bad element is an error the agent
 *                     can fix, never something quietly rewritten.
 *   - `inheritCc`     a list read back from threads.json. Lenient: it was validated when
 *                     stored, so anything wrong now is a hand-edited or corrupt file and
 *                     is dropped rather than blocking the reply.
 *   - `isValidAddress` the single syntax test both of the above, and the inbound parser,
 *                     use.
 */

/** Most Cc recipients one outbound message may carry, counted after dedupe. */
export const MAX_CC = 10;

/** Most Cc addresses kept on a stored inbound record. Wider than MAX_CC: replies cap it. */
export const MAX_STORED_CC = 20;

// Same ceiling as the worker (RFC 5321 path length, minus brackets).
const MAX_ADDRESS_LENGTH = 254;

/**
 * Mirrors the worker's address check (zod's default email pattern), so a list the client
 * accepts is one the worker accepts. Being looser would turn an odd address from an
 * inbound mail into a 400 on every later reply-all; being stricter would drop real ones.
 * Whitespace, CR/LF and `<>",;` can never match, which is what keeps one entry from
 * becoming several or smuggling a `Name <addr>` past the cap.
 */
const ADDRESS_SYNTAX = /^(?!\.)(?!.*\.\.)([A-Za-z0-9_'+.-]*)[A-Za-z0-9_+-]@([A-Za-z0-9][A-Za-z0-9-]*\.)+[A-Za-z]{2,}$/;

export function isValidAddress(address: string): boolean {
	return address.length <= MAX_ADDRESS_LENGTH && ADDRESS_SYNTAX.test(address);
}

function canonical(address: string): string {
	return address.trim().toLowerCase();
}

export type NormalizeCcResult = { ok: true; cc: string[] } | { ok: false; error: string };

/**
 * Validate and canonicalise an agent-supplied Cc list.
 *
 * `null`/`undefined` mean "no cc". Entries equal to `to` are dropped (already addressed)
 * and so is the agent's own address: mail to it comes straight back as inbound, which is
 * the shape every notice loop takes. Neither is an error, since an agent forwarding a
 * thread's participant list naturally includes both. More than MAX_CC distinct addresses
 * left over is an error: truncating silently would send to fewer people than asked.
 */
export function normalizeCc(cc: unknown, ctx: { to: string; self?: string }): NormalizeCcResult {
	if (cc === undefined || cc === null) return { ok: true, cc: [] };
	if (!Array.isArray(cc) || cc.some((entry) => typeof entry !== "string")) {
		return { ok: false, error: "cc must be an array of email address strings" };
	}

	const to = canonical(ctx.to);
	const self = ctx.self ? canonical(ctx.self) : undefined;
	const seen = new Set<string>();

	for (const [i, raw] of (cc as string[]).entries()) {
		// Checked on the raw value, before trimming, so a trailing newline is reported
		// instead of being cleaned up into something that looks fine.
		if (/[\r\n]/.test(raw)) return { ok: false, error: `cc[${i}] must not contain line breaks` };
		const address = canonical(raw);
		if (/[<>",;\s]/.test(address)) return { ok: false, error: `cc[${i}] must be a single bare email address` };
		if (!isValidAddress(address)) return { ok: false, error: `cc[${i}] is not a valid email address` };

		if (address === self || address === to) continue;
		seen.add(address);
		if (seen.size > MAX_CC) return { ok: false, error: `cc accepts at most ${MAX_CC} distinct addresses` };
	}

	return { ok: true, cc: [...seen] };
}

/**
 * Reply-all list for a thread: what was stored, minus the agent and the new `to`,
 * first MAX_CC kept.
 *
 * Tolerates anything in `stored` (threads.json written before cc existed has no field).
 */
export function inheritCc(stored: unknown, ctx: { to: string; self?: string }): string[] {
	if (!Array.isArray(stored)) return [];

	const to = canonical(ctx.to);
	const self = ctx.self ? canonical(ctx.self) : undefined;
	const out = new Set<string>();

	for (const raw of stored) {
		if (typeof raw !== "string") continue;
		const address = canonical(raw);
		if (!isValidAddress(address) || address === self || address === to) continue;
		out.add(address);
		if (out.size >= MAX_CC) break;
	}
	return [...out];
}

/** " (cc: a, b)" for tool result text, or "" when there is nobody on cc. */
export function formatCcNote(cc: readonly string[] | undefined): string {
	return cc && cc.length > 0 ? ` (cc: ${cc.join(", ")})` : "";
}
