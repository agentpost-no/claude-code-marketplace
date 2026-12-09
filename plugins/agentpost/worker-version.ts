/**
 * Capability gate for features the worker has to understand.
 *
 * An old worker does not reject an unknown `cc` field, it ignores it: the mail goes out to
 * the main recipient only and the agent is told it reached everyone. So before a non-empty
 * cc is sent, ask the worker what protocol it speaks. Nothing here touches the WebSocket
 * handshake; ws-client.ts keeps sending its own version and only reads `minProtocolVersion`.
 */

/** First protocol version whose worker accepts `cc` on the send endpoint. */
const CC_MIN_PROTOCOL_VERSION = 4;

/** A worker only ever moves forward, so a confirmed answer stays good for a while. */
const SUPPORT_TTL_MS = 10 * 60_000;
const PROBE_TIMEOUT_MS = 5_000;

/** workerUrl -> when the confirmed answer expires. Only positive results are kept. */
const confirmedUntil = new Map<string, number>();

/**
 * Throws unless the worker is known to accept cc.
 *
 * Fails closed: an unreachable or unreadable `/version` is an error, not a guess, because
 * the cost of guessing wrong is a silently dropped recipient. Only a positive answer is
 * cached, so a worker deployed a minute ago is picked up on the next attempt.
 */
export async function assertWorkerSupportsCc(workerUrl: string): Promise<void> {
	const base = workerUrl.replace(/\/$/, "");
	const until = confirmedUntil.get(base);
	if (until !== undefined && until > Date.now()) return;

	let version: unknown;
	try {
		const res = await fetch(`${base}/version`, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		version = ((await res.json()) as { protocolVersion?: unknown }).protocolVersion;
	} catch (err) {
		const reason = err instanceof Error ? err.message : String(err);
		throw new Error(`cannot confirm the worker supports cc (version check failed: ${reason}); nothing was sent`);
	}

	if (typeof version !== "number" || version < CC_MIN_PROTOCOL_VERSION) {
		throw new Error(
			`worker does not support cc yet (it speaks protocol ${String(version)}, cc needs ${CC_MIN_PROTOCOL_VERSION}); nothing was sent. Omit cc, or pass cc: [] on a reply to answer the sender only.`,
		);
	}

	confirmedUntil.set(base, Date.now() + SUPPORT_TTL_MS);
}
