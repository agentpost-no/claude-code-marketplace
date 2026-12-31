import { readFile, realpath } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, join, resolve, sep } from "node:path";
import { attachmentsDir, storageHome } from "./paths.js";
import { inheritCc, normalizeCc } from "./recipients.js";
import { lookupThread, signThread, storeThreadContext } from "./thread.js";
import { assertWorkerSupportsCc } from "./worker-version.js";

/** Outbound send over the worker REST API. Shared by every host adapter. */

export interface SendAttachment {
	name: string;
	content: string;
	contentType: string;
}

export interface SendParams {
	to: string;
	/** Already normalised (see recipients.ts). Omitted, not empty, when nobody is on cc. */
	cc?: string[];
	subject: string;
	body: string;
	html_body?: string;
	custom_headers?: Record<string, string>;
	footer_language?: "no" | "en";
	attachments?: SendAttachment[];
}

/**
 * Extension to MIME type. Deliberately a short list of what an agent actually attaches:
 * a wrong type on an unusual extension is worse than the octet-stream fallback, which
 * every mail client handles.
 */
const MIME_BY_EXTENSION: Record<string, string> = {
	pdf: "application/pdf",
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	svg: "image/svg+xml",
	csv: "text/csv",
	txt: "text/plain",
	md: "text/markdown",
	json: "application/json",
	html: "text/html",
	xml: "application/xml",
	zip: "application/zip",
	doc: "application/msword",
	docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	xls: "application/vnd.ms-excel",
	xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

const MAX_ATTACHED_FILES = 10;

/**
 * Where `file_paths` may read from. An allowlist, not a denylist: the earlier denylist
 * (.ssh, .aws, ...) missed ~/.netrc, ~/.git-credentials, ~/.claude, gh's hosts.yml and
 * every credential store nobody thought of, and it can never be complete.
 *
 * The instruction to attach a file can arrive inside an email - untrusted text the agent
 * is reading - and mail to the owner or a trusted contact skips approval, so "the agent
 * asked for it" is not evidence that a human decided anything. Inside an allowed root,
 * any dot-segment (hidden dir or file) is still refused, as are credential filenames.
 *
 * In Claude Code this is defence in depth: the host's own file tools can read anything
 * and pass it as base64 `attachments`, which no guard covers. Owner approval remains the
 * real control.
 *
 * Roots, all compared as realpaths:
 * - implicit: the Claude Code project (CLAUDE_PROJECT_DIR), the working directory, the OS temp dir, ~/Downloads, ~/Desktop, ~/Documents.
 *   A hidden segment anywhere below $HOME is refused (cwd may itself sit in ~/.claude or
 *   another dot-dir, which must not make the dot-dir's siblings attachable).
 * - explicit: our inbound attachments dir (forwarding received files) and
 *   AGENTPOST_ATTACH_DIRS (path-delimiter separated). The user chose these, so only
 *   segments below the root are checked.
 * No root may be /, $HOME or an ancestor of $HOME: that would allow everything.
 */
interface AttachRoot {
	dir: string;
	explicit: boolean;
}

async function attachRoots(home: string | null): Promise<AttachRoot[]> {
	// Claude Code starts the server with cwd = the plugin cache under ~/.claude, so the
	// user's project only arrives as CLAUDE_PROJECT_DIR. Other hosts get their cwd.
	const implicit = [process.cwd()];
	// The temp dir only when it is per-user (macOS /var/folders/...). Linux /tmp and
	// /var/tmp are shared: Kerberos tickets (krb5cc_*) and other tools' dumps live there.
	const tmp = tmpdir();
	if (!["/tmp", "/var/tmp", "/private/tmp", "/private/var/tmp"].includes(resolve(tmp))) implicit.push(tmp);
	if (process.env.CLAUDE_PROJECT_DIR?.trim()) implicit.push(process.env.CLAUDE_PROJECT_DIR.trim());
	if (home) implicit.push(join(home, "Downloads"), join(home, "Desktop"), join(home, "Documents"));
	const explicit = [attachmentsDir(), ...(process.env.AGENTPOST_ATTACH_DIRS ?? "").split(delimiter)];
	const all = [
		...implicit.map((dir) => ({ dir, explicit: false })),
		...explicit.filter((d) => d.trim()).map((dir) => ({ dir: dir.trim(), explicit: true })),
	];
	const out: AttachRoot[] = [];
	for (const r of all) {
		const dir = await realOrSelf(resolve(r.dir));
		if (dir === sep || (home && isWithin(home, dir))) continue;
		out.push({ dir, explicit: r.explicit });
	}
	return out;
}

/** Filenames that are credentials wherever they sit. */
const PROTECTED_FILES =
	/^(\.env(\..*)?|id_(rsa|dsa|ecdsa|ed25519)|.*\.(pem|p12|pfx|keystore|jks|kdbx|tfstate|tfstate\.backup|tfvars)|master\.key|credentials\.(json|ya?ml|toml)|secrets?\.(json|ya?ml|toml)|service[-_]?account.*\.json|krb5cc.*)$/i;

async function realOrSelf(p: string): Promise<string> {
	try {
		return await realpath(p);
	} catch {
		return p;
	}
}

/** `inner` equals `outer` or lies below it. */
function isWithin(inner: string, outer: string): boolean {
	return inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : outer + sep);
}

function hasHiddenSegmentBelow(path: string, base: string): boolean {
	return path
		.slice(base.length)
		.split(sep)
		.some((seg) => seg.startsWith("."));
}

/**
 * Read local files into base64 attachments.
 *
 * Throws on the first unreadable or disallowed path rather than sending a mail that is
 * quietly missing what the agent said it attached. Symlinks are resolved before the
 * check, because a link is the obvious way around a string comparison, and the key
 * directory is refused even if a root happens to contain it.
 */
export async function attachmentsFromPaths(paths: readonly string[]): Promise<SendAttachment[]> {
	if (paths.length > MAX_ATTACHED_FILES) {
		throw new Error(`Too many attachments: ${paths.length}, limit is ${MAX_ATTACHED_FILES}`);
	}

	// Both sides must be resolved, not just the candidate. On macOS the temp dir and often
	// the storage root sit under /var, a symlink to /private/var: comparing a realpath'd
	// candidate against an unresolved root never matches.
	// Windows does not set HOME for native processes. Without the fallback ~/Downloads and
	// friends are no roots there, and the hidden-segment check below home never runs.
	const homePath = process.env.HOME || homedir();
	const home = homePath ? await realOrSelf(resolve(homePath)) : null;
	const protectedRoot = await realOrSelf(resolve(storageHome()));
	const inboundDir = await realOrSelf(resolve(attachmentsDir()));
	const roots = await attachRoots(home);

	const out: SendAttachment[] = [];
	for (const filePath of paths) {
		const resolved = await realOrSelf(resolve(filePath));
		const allowed = roots.some((r) => {
			if (resolved === r.dir || !isWithin(resolved, r.dir)) return false;
			if (hasHiddenSegmentBelow(resolved, r.dir)) return false;
			if (!r.explicit && home && isWithin(resolved, home) && hasHiddenSegmentBelow(resolved, home)) return false;
			return true;
		});
		const inStorage = isWithin(resolved, protectedRoot) && !isWithin(resolved, inboundDir);

		if (!allowed || inStorage || PROTECTED_FILES.test(basename(resolved))) {
			// No path in the message: the refusal itself is the answer. Distinguishing
			// "not allowed" from "missing" tells a prober where things are, and the
			// prober can be an email.
			throw new Error(`Cannot attach ${basename(filePath)}`);
		}

		let buf: Buffer;
		try {
			buf = await readFile(resolved);
		} catch {
			// Deliberately no errno and no path: ENOENT versus EACCES versus EISDIR is a
			// filesystem oracle when the request can be authored by an inbound email.
			throw new Error(`Cannot attach ${basename(filePath)}`);
		}
		const ext = filePath.split(".").pop()?.toLowerCase() ?? "";
		out.push({
			name: basename(resolved),
			content: buf.toString("base64"),
			contentType: MIME_BY_EXTENSION[ext] ?? "application/octet-stream",
		});
	}
	return out;
}

/**
 * Local ceiling on outbound sends, and a refusal to mail the agent itself.
 *
 * The server rate-limits too, but that protects the server: by the time it refuses, the
 * mail has already been sent. A notice loop reached twenty messages in seven minutes
 * before the server stopped it, and mail addressed to the agent's own address is the
 * shape every such loop takes - the reply arrives as new inbound and produces another.
 *
 * State is per-process, which is the right scope: each host runs one agent identity.
 */
const SEND_WINDOW_MS = 60_000;
const MAX_SENDS_PER_WINDOW = 8;
const sendTimes: number[] = [];

/**
 * Cc is deliberately not checked here. A cc equal to the agent's own address is dropped by
 * normalizeCc (sendNewEmail and replyToThread run it for every host), which is the same
 * protection without turning a harmless entry in a copied participant list into an error.
 * Only `to` can be refused outright.
 */
export function guardSend(
	to: string,
	ownAddress: string | undefined,
	log?: (m: string) => void,
): { success: false; error: string } | null {
	if (ownAddress && to.trim().toLowerCase() === ownAddress.toLowerCase()) {
		const error = "refusing to send to the agent's own address";
		log?.(error);
		return { success: false, error };
	}

	const now = Date.now();
	while (sendTimes.length > 0 && now - sendTimes[0] > SEND_WINDOW_MS) sendTimes.shift();
	if (sendTimes.length >= MAX_SENDS_PER_WINDOW) {
		const error = `local send limit reached (${MAX_SENDS_PER_WINDOW} per minute); refusing to send`;
		log?.(error);
		return { success: false, error };
	}
	sendTimes.push(now);
	return null;
}

export interface SendContext {
	workerUrl: string;
	username: string;
	/** Short-lived access token from the WebSocket auth handshake. */
	accessToken: string | null;
}

export interface SendResult {
	success: boolean;
	messageId?: string;
	error?: string;
	/** "awaiting_approval" when the owner still has to approve the send. */
	status?: string;
	requestId?: string;
	/** The Cc that went out. Set locally by sendNewEmail/replyToThread, never taken from the worker. */
	cc?: string[];
}

export async function sendViaRest(params: SendParams, ctx: SendContext): Promise<SendResult> {
	if (!ctx.accessToken) {
		return { success: false, error: "No access token. Wait for WebSocket authentication." };
	}

	try {
		// Gate on what is on the wire, so every host and both send paths are covered. An
		// inherited reply-all list counts: it is a non-empty cc like any other.
		if (params.cc?.length) await assertWorkerSupportsCc(ctx.workerUrl);

		const res = await fetch(`${ctx.workerUrl}/api/agents/${ctx.username}/send`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${ctx.accessToken}`,
			},
			body: JSON.stringify(params),
		});
		return (await res.json()) as SendResult;
	} catch (err) {
		return { success: false, error: err instanceof Error ? err.message : "REST send failed" };
	}
}

/** `{ cc }` for a resolved list, or nothing when it is empty, so the key never reaches the wire or the record. */
function ccField(cc: readonly string[]): { cc?: string[] } {
	return cc.length > 0 ? { cc: [...cc] } : {};
}

/**
 * Send a new email and record it as an outbound thread, returning the thread id the
 * agent uses to follow up.
 *
 * The thread id is an HMAC tag, but nothing verifies it and nothing should read that as
 * a security property: it is used only as an opaque, unguessable lookup key, and a random
 * UUID would serve identically. What actually stops an inbound reply from claiming an
 * outbound thread is the write-once guard in thread.ts (an inbound record can never
 * replace an outbound one) plus keying inbound threads on the server-assigned id rather
 * than the sender's own Message-ID.
 */
export async function sendNewEmail(
	params: Omit<SendParams, "custom_headers"> & { on_behalf_of?: string },
	ctx: SendContext & { fromAddress: string; hmacKey: Uint8Array },
): Promise<SendResult & { threadId: string }> {
	const nonce = crypto.randomUUID();
	const timestamp = new Date().toISOString();
	const threadId = signThread(ctx.hmacKey, {
		from: ctx.fromAddress,
		to: params.to,
		subject: params.subject,
		timestamp,
		nonce,
	});

	// Every host funnels through here, so the Cc rules are applied once, in the core.
	const recipients = normalizeCc(params.cc, { to: params.to, self: ctx.fromAddress });
	if (!recipients.ok) return { success: false, error: recipients.error, threadId };
	const ccOut = ccField(recipients.cc);

	const custom_headers: Record<string, string> = {
		"X-Agentpost-Thread-Id": threadId,
		"X-Agentpost-Nonce": nonce,
	};
	if (params.on_behalf_of) custom_headers["X-Agentpost-On-Behalf-Of"] = params.on_behalf_of;

	const { on_behalf_of: _omit, cc: _cc, ...rest } = params;
	const result = await sendViaRest({ ...rest, ...ccOut, custom_headers }, ctx);

	if (result.success) {
		storeThreadContext(threadId, {
			to: params.to,
			subject: params.subject,
			body: params.body,
			timestamp,
			messageId: result.messageId,
			...ccOut,
			outbound: true,
		});
	}

	return { ...result, cc: ccOut.cc, threadId };
}

/** What a reply can carry besides its plain text. */
export type ReplyContent = Pick<SendParams, "html_body" | "attachments">;

/**
 * Reply inside an existing thread, keeping In-Reply-To so the mail client threads it.
 *
 * Reply-all: with `cc` omitted the reply carries the thread's stored Cc list, minus the
 * agent and the recipient. Passing `cc` - even an empty array - replaces that list, which
 * is how the agent drops or adds people. Whatever actually goes out is stored on the
 * outbound record, so a later reply in the thread keeps it.
 */
export async function replyToThread(
	threadId: string,
	body: string,
	ctx: SendContext & { fromAddress: string },
	cc?: readonly string[] | null,
	content: ReplyContent = {},
): Promise<SendResult & { to?: string; subject?: string }> {
	const thread = lookupThread(threadId);
	if (!thread) return { success: false, error: `Thread not found: ${threadId}` };

	const recipientCtx = { to: thread.to, self: ctx.fromAddress };
	let resolved: string[];
	if (cc === undefined || cc === null) {
		resolved = inheritCc(thread.cc, recipientCtx);
	} else {
		const explicit = normalizeCc(cc, recipientCtx);
		if (!explicit.ok) return { success: false, error: explicit.error };
		resolved = explicit.cc;
	}
	const ccOut = ccField(resolved);

	const subject = thread.subject.startsWith("Re:") ? thread.subject : `Re: ${thread.subject}`;
	const result = await sendViaRest(
		{
			to: thread.to,
			...ccOut,
			subject,
			body,
			...(content.html_body ? { html_body: content.html_body } : {}),
			...(content.attachments?.length ? { attachments: content.attachments } : {}),
			custom_headers: {
				"X-Agentpost-Thread-Id": threadId,
				...(thread.messageId ? { "In-Reply-To": thread.messageId } : {}),
			},
		},
		ctx,
	);

	if (result.success) {
		storeThreadContext(threadId, {
			to: thread.to,
			subject,
			body,
			timestamp: new Date().toISOString(),
			messageId: result.messageId,
			...ccOut,
			outbound: true,
		});
	}

	return { ...result, cc: ccOut.cc, to: thread.to, subject };
}
