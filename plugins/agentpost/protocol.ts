/**
 * Wire protocol types shared between worker and client.
 * Copy this file to both worker/src/ and client/ when updating.
 */

/**
 * Bump when making breaking protocol changes. v3 added app-level ping/pong keepalive.
 * v4 added Cc recipients: `cc` on REST send and `SendEmailResult.cc`.
 */
export const PROTOCOL_VERSION = 4;
/** Minimum version the server accepts. */
export const MIN_PROTOCOL_VERSION = 2;
/** Clients at or above this version keep the connection alive with their own ping/pong. */
export const APP_PING_MIN_VERSION = 3;

/**
 * WebSocket close codes (application range 4000-4999).
 * The client uses these to decide whether to reconnect.
 */
export const WS_CLOSE = {
	/** Plugin too old. Terminal: client must update and restart. */
	PROTOCOL_TOO_OLD: 4010,
	/** Agent not registered/active. Terminal: client must re-register. */
	NOT_REGISTERED: 4001,
	/** Awaiting email verification. Transient: client retries slowly. */
	PENDING_VERIFICATION: 4002,
	/** Auth (challenge-response) failed. Terminal: keys are wrong. */
	AUTH_FAILED: 4003,
} as const;

/** Close codes after which the client must NOT auto-reconnect (no fix without a restart). */
export const TERMINAL_WS_CLOSE_CODES: readonly number[] = [
	WS_CLOSE.PROTOCOL_TOO_OLD,
	WS_CLOSE.NOT_REGISTERED,
	WS_CLOSE.AUTH_FAILED,
];

// --- Authentication ---

export interface AuthChallenge {
	type: "auth_challenge";
	/** Sealed box encrypted challenge (base64) */
	encryptedChallenge: string;
}

export interface AuthResponse {
	type: "auth_response";
	/** Decrypted challenge bytes (base64) */
	challenge: string;
}

export interface AuthResult {
	type: "auth_result";
	success: boolean;
	/** Short-lived access token for REST API (issued on success) */
	accessToken?: string;
	/** Token expiry in seconds */
	expiresIn?: number;
	error?: string;
}

// --- Access Token Refresh ---

export interface TokenRefresh {
	type: "token_refresh";
	/** New access token */
	accessToken: string;
	/** Token expiry in seconds */
	expiresIn: number;
}

// --- Keepalive ---

/**
 * Liveness ping. Client -> server: app-level probe (server auto-responds with pong
 * without waking the Durable Object). Server -> client: keepalive nudge for legacy
 * clients (< v3) whose own ping is a no-op, so any message resets their pong timer.
 */
export interface Ping {
	type: "ping";
}

export interface Pong {
	type: "pong";
}

// --- Email Messages ---

export interface EncryptedEmail {
	type: "encrypted_email";
	/** Unique message ID assigned by the worker */
	id: string;
	/** Sender address (plaintext metadata - not sensitive) */
	from: string;
	/** Recipient address */
	to: string;
	/** Timestamp of receipt (ISO 8601) */
	receivedAt: string;
	/** Size of the encrypted payload in bytes */
	size: number;
	/** Whether this is a verified reply to an outbound email (via Cloudflare HMAC) */
	isVerifiedReply: boolean;
	/** Sealed box encrypted raw MIME content (base64) */
	encryptedContent: string;
	/** Original Message-ID from the inbound email (for threading replies) */
	emailMessageId?: string;
	/** In-Reply-To header from the inbound email */
	inReplyTo?: string;
}

export interface EmailAck {
	type: "email_ack";
	/** Message ID being acknowledged */
	id: string;
}

// --- Sending (via REST, result delivered via WS) ---

export interface SendEmailResult {
	type: "send_email_result";
	/** Echoed request ID */
	requestId: string;
	success: boolean;
	/** Recipient address */
	to: string;
	/** Agent-supplied Cc addresses after normalisation (lowercase, deduped). Omitted when none. Excludes the owner copy auto-sent mail adds. */
	cc?: string[];
	/** Email subject */
	subject: string;
	/** Message-ID header assigned by the mail system */
	messageId?: string;
	error?: string;
	/** True when recipient was added to trusted contacts (approve_always) */
	contactTrusted?: boolean;
}

// --- Store and Forward ---

export interface StoreDrain {
	type: "store_drain";
	/** Number of stored messages about to be sent */
	count: number;
}

export interface StoreDrainComplete {
	type: "store_drain_complete";
}

// --- Registration ---

export interface RegisterRequest {
	username: string;
	/** X25519 public key (base64) */
	publicKey: string;
	/** Display name for outbound email (defaults to capitalized username) */
	displayName?: string;
	/** Owner's email for verification */
	ownerEmail: string;
}

export interface RegisterResponse {
	email: string;
	agentId: string;
	status: "pending" | "active";
	message?: string;
}

// --- Thread Ownership ---

export interface ClaimThreads {
	type: "claim_threads";
	/** Message-IDs of outbound emails this client owns */
	messageIds: string[];
}

// --- Delivery Notifications ---

export interface DeliveryNotification {
	type: "delivery_notification";
	/** Original Message-ID this notification is about */
	messageId: string;
	/** Event type */
	event: "delivered" | "bounced" | "spam_complaint" | "opened";
	/** Human-readable description */
	description: string;
	/** Recipient address */
	recipient: string;
	/** ISO timestamp of the event */
	timestamp: string;
}

// --- Union types for WebSocket messages ---

export type WorkerToClient =
	| AuthChallenge
	| AuthResult
	| TokenRefresh
	| EncryptedEmail
	| StoreDrain
	| StoreDrainComplete
	| SendEmailResult
	| DeliveryNotification
	| Ping
	| Pong;

export type ClientToWorker = AuthResponse | EmailAck | ClaimThreads | Ping;
