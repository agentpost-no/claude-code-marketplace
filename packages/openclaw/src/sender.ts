import type { IncomingMailItem } from "../../../plugins/agentpost/mail.js";

/**
 * The identity OpenClaw matches against allowFrom. From is sender-chosen, so only a
 * DMARC-aligned From may stand as itself; anything else is tagged so it can never equal an
 * allowFrom entry, whichever field the SDK compares. Lowercased like allowFrom entries.
 */
export function senderIdentity(item: Pick<IncomingMailItem, "from" | "senderAuthenticated">): string {
	const from = item.from.trim().toLowerCase();
	return item.senderAuthenticated ? from : `unverified:${from}`;
}
