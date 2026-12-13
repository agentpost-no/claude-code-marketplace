import type { IncomingMailItem } from "../../../plugins/agentpost/mail.js";

const UNVERIFIED = "unverified:";

/**
 * The identity OpenClaw matches against allowFrom. From is sender-chosen, so only a
 * DMARC-aligned From may stand as itself; anything else is tagged so it can never equal an
 * allowFrom entry, whichever field the SDK compares. Lowercased like allowFrom entries.
 */
export function senderIdentity(item: Pick<IncomingMailItem, "from" | "senderAuthenticated">): string {
	const from = item.from.trim().toLowerCase();
	return item.senderAuthenticated ? from : `${UNVERIFIED}${from}`;
}

/**
 * allowFrom normaliser. A pairing approval of an unverified sender would otherwise store
 * "unverified:x@y", which every later forged mail claiming x@y matches. Strip the tag so
 * approving grants the address itself - reachable only with a DMARC-aligned From.
 */
export function normalizeAllowEntry(raw: string): string {
	const entry = raw.trim().toLowerCase();
	return entry.startsWith(UNVERIFIED) ? entry.slice(UNVERIFIED.length) : entry;
}

/** Outbound recipient from a peer id: the tag is an identity marker, not part of the address. */
export function recipientAddress(peerId: string): string {
	return peerId.startsWith(UNVERIFIED) ? peerId.slice(UNVERIFIED.length) : peerId;
}
