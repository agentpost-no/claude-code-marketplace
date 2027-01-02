# client (agentpost plugin)

Agentpost client core plus the Claude Code MCP adapter. Everything except `server.ts` is
host-independent and is reused by `packages/openclaw`.

## Stack

Bun (build) / Node 22+ (runtime), @modelcontextprotocol/sdk, libsodium-wrappers-sumo, postal-mime.

Two bundles: `dist/server.js` (bun target, used by the Claude Code plugin) and
`dist/server.node.mjs` (node target, used by any other MCP host and by `bin`).

**Both are committed and are what `.mcp.json` executes.** CI rebuilds and byte-compares
them against the tracked files, so a commit that edits only `dist/` - unreviewable in a
diff - fails. That comparison needs a pinned bun (`bun-version` in the CI workflow, not
`latest`): the bundler names variables differently between versions and would otherwise
fail on identical source. Build with that exact bun, and when bumping it, rebuild and
commit `dist/` in the same commit.

## Files

- `server.ts` - MCP server. Tools: register_email, send_email and reply_to_email (both with html_body, attachments, file_paths, cc), check_inbox, block_sender, unblock_sender.
- `blocks.ts` - blockSender/unblockSender: Bearer REST to worker `/api/agents/:name/blocks`. 404 without JSON = old worker.
- `mail.ts` - Host-independent inbound pipeline: decrypt, parse, persist, deliver, ack.
- `send.ts` - REST send, sendNewEmail (signs a thread id), replyToThread. Resolves cc for every host.
- `recipients.ts` - Cc rules, pure: isValidAddress, normalizeCc (tool input, strict), inheritCc (stored list, lenient).
- `worker-version.ts` - assertWorkerSupportsCc: `/version` probe gating non-empty cc.
- `inbox.ts` - Durable local inbox, so pull-only hosts can read mail the push never reached.
- `crypto.ts` - Key management (X25519 keypair, HMAC). Sealed box decryption. Base64 helpers.
- `ws-client.ts` - WebSocket client. Auth challenge-response, access token management, exponential backoff.
- `thread.ts` - HMAC thread signing. In-memory cache backed by threads.json (capped: 500 threads, 8k bodies).
- `notice.ts` - Delivery-notification formatting. Fences bounce reasons (written by the receiving mail server).
- `email-parser.ts` - MIME parsing. UNTRUSTED EXTERNAL CONTENT formatting. Attachment saving.
- `store.ts` - Config load/save. Worker registration via HTTP.
- `paths.ts` - Lazy storage paths. setStorageHome() > AGENTPOST_HOME > ~/.claude/channels/agentpost/.
- `legacy-home.ts` - Copies an identity out of the per-version plugin cache (0.0.13 and older, HOME unset).
- `file-store.ts` - Generic JSON file load/save with safe permissions. Waits out Windows file locks; a locked file is never treated as corrupt.
- `types.ts` - KeyPair, Config, WsClient (with getAccessToken), etc.
- `protocol.ts` - Wire protocol (keep in sync with worker/src/protocol.ts).

## Auth Flow

1. WS connect with `?v=PROTOCOL_VERSION`
2. Server sends encrypted challenge (sealed box with client public key). Plaintext is
   `"agentpost-auth-v1|"` + 32 random bytes.
3. Client decrypts, **refuses anything without that tag**, and replies with
   `sha256(plaintext)` - never the plaintext itself.
4. Server verifies, returns access token (HMAC, 15 min) in auth_result
5. Client uses Bearer token for REST send calls
6. Server pushes token_refresh via WS before expiry

Steps 2-3 are security-critical, not ceremony. Inbound mail is sealed to the same X25519
key, so a client that decrypted any sealed box the server offered and echoed the plaintext
would let a compromised worker replay stored R2 ciphertext as a challenge and read every
email - defeating the one property the sealing exists to provide. Do not relax the tag
check or reply with plaintext. The client also refuses every non-handshake frame until
auth_result succeeds, and answers at most one challenge per connection.

**Deploy the worker before the client** when changing this: a tag-requiring client cannot
authenticate against a worker that does not yet send the tag.

## Sending

- REST POST to `/api/agents/:name/send` with Bearer token
- Always JSON; attachments go as base64 in the body. There is no multipart path.
- `html_body`, `attachments`, `file_paths`: same on send_email and reply_to_email (`CONTENT_PROPERTIES` in server.ts).
- `file_paths` parameter: reads local files, auto-detects MIME type. Allowlist of roots (`attachRoots` in send.ts). Implicit: CLAUDE_PROJECT_DIR, cwd, tmpdir, ~/Downloads|Desktop|Documents - hidden segment anywhere below $HOME refused. Explicit: inbound attachments, `AGENTPOST_ATTACH_DIRS` - hidden segments checked below the root only. Roots equal to / or $HOME or its ancestors dropped. Credential filenames and storage home (except attachments/) refused. Claude Code runs the server with cwd = plugin cache in ~/.claude; the project only comes via CLAUDE_PROJECT_DIR.
- `attachments` parameter: base64 blobs for programmatic content
- Inline pictures: `<img src="cid:<attachment name>">` in `html_body`. Resolved by the worker (`worker/src/agent/html.ts`), which rejects a name that is not attached.
- Received inline pictures: `nameInlinePictures` turns `![](cid:...)` into the saved filename, which the `Attachments:` list shows with its full path. Pictures embedded as `data:` become a short note.
- `cc` parameter (send_email, reply_to_email): max 10 after dedupe. Bad syntax or CR/LF/`<>",;`/whitespace
  = error. Own address, `to` and duplicates dropped silently. Mirrors worker `normalizeCc`.

## Cc and reply-all

- Resolved in the core (`sendNewEmail`/`replyToThread`), never in a host. `guardSend` only sees `to`.
- Inbound: `parseEmail` sets `cc` = To + Cc addresses (lowercase, escaped, syntax-checked, max 20). `mail.ts`
  stores it on the `in:` record. Shown as `Cc:` in the UNTRUSTED fence (own address hidden from the
  display only, via `encrypted.to`; the stored list keeps it).
- Reply: Cc = stored list minus own address minus `to`, first 10. `cc` param given (even `[]`) REPLACES it.
  Omitted = inherit. The cc actually sent is stored on the outbound record (shown in the trusted block, escaped).
- Version gate: `sendViaRest` calls `assertWorkerSupportsCc` only when cc is non-empty (inherited counts).
  `/version` protocolVersion < 4 or unreadable = refuse, nothing sent. Positive answer cached 10 min per
  worker url. `cc: []` on a reply is the way out against an old worker.
- `protocol.ts` v4 (WS `?v=4`) is safe against a v3 worker: server only checks `< MIN_PROTOCOL_VERSION`
  and `< APP_PING_MIN_VERSION`; client only reads `minProtocolVersion` from `/version`.
- ThreadContext.cc is optional: threads.json written before cc loads unchanged.

## Adding a host

Implement two callbacks and reuse the core: pass `deliver` to `processIncomingEmail`
(mail.ts) for inbound, and call `sendNewEmail`/`replyToThread` (send.ts) for outbound
(both take `fromAddress` in the context; cc is resolved against it).
Call `setStorageHome()` before touching keys. Never re-implement decrypt, thread trust or
ack ordering - that logic is security-critical and lives in mail.ts only.

## Authentication-Results

`isFromDmarcAligned(from, authResults)` (email-parser.ts): true only for `dmarc=pass header.from=<From domain>` in the trusted receiver line. `IncomingMailItem.senderAuthenticated` / meta `sender_authenticated`. OpenClaw gateway prefixes unverified senders `unverified:` so they never match `allowFrom`. Anything granting trust by sender must use this, never bare From.

Cloudflare Email Routing stamps `Authentication-Results: mx.cloudflare.net; dkim=..; dmarc=..; spf=..`
in raw MIME (sampled 2026-12-09). Its prepended block: Received (by cloudflare-email.net), ARC-Seal,
ARC-Message-Signature, ARC-Authentication-Results, Received-SPF, Authentication-Results,
X-CF-SpamH-Score, then sender headers. `receiverAuthResults` accepts the A-R only if headers 0-6 match
that exact layout (RECEIVER_BLOCK), else returns undefined (fail closed). Residual: if CF prepended only
Received, a sender could forge the other six in place - only ARC-Seal verification would close that. Rendered inside UNTRUSTED fence (header.d/from are sender-chosen). If Cloudflare
changes the order, re-sample (temp log of header lines in worker `email()` + `wrangler tail`).

## Storage

All under `~/.claude/channels/agentpost/` (`userHome()`: HOME, else `os.homedir()`. Never a literal `~`) (or AGENTPOST_HOME / setStorageHome):
- `keys/` (0o700): public.key, private.key, hmac.key (0o600)
- `config.json`: workerUrl, agentId, email, username, status
- `threads.json`: thread contexts + message ID index (evicted oldest-first, outbound kept)
- `inbox.json`: unread emails, delivery reports and approval results
- `attachments/{date}/`: saved inbound attachments
