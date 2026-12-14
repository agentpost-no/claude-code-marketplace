/**
 * Inbound blocklist on the worker. Mail from a blocked address or @domain is dropped
 * before storage: the agent never sees it and the sender gets no bounce.
 */
import type { SendContext } from "./send.js";

export interface BlockResult {
	ok: boolean;
	error?: string;
	pattern?: string;
	expiresAt?: string | null;
	removed?: boolean;
}

async function call(ctx: SendContext, method: "POST" | "DELETE", body: object): Promise<BlockResult> {
	if (!ctx.accessToken) return { ok: false, error: "No access token. Wait for WebSocket authentication." };
	try {
		const res = await fetch(`${ctx.workerUrl}/api/agents/${ctx.username}/blocks`, {
			method,
			headers: { "Content-Type": "application/json", Authorization: `Bearer ${ctx.accessToken}` },
			body: JSON.stringify(body),
		});
		const data = (await res.json().catch(() => null)) as (BlockResult & { error?: string }) | null;
		if (res.status === 404 && !data) return { ok: false, error: "Server does not support blocking yet." };
		if (!res.ok || !data) return { ok: false, error: data?.error ?? `HTTP ${res.status}` };
		return { ...data, ok: true };
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}
}

/** Block `address` (user@domain or @domain) for `days` (1-365), or until removed when omitted. */
export function blockSender(ctx: SendContext, address: string, days?: number): Promise<BlockResult> {
	return call(ctx, "POST", days === undefined ? { address } : { address, days });
}

export function unblockSender(ctx: SendContext, address: string): Promise<BlockResult> {
	return call(ctx, "DELETE", { address });
}
