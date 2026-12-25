import { BaseService } from './BaseService.js'
import { logger } from '../utils/logger.js'
import { readSseStream } from '../utils/sseParser.js'
import { isRequestTimeout } from '../utils/requestLimit.js'

// An aborted turnStream rejects with an AbortError whatever the signal's
// reason was (fetch rejects with the reason itself), so callers can test
// `err.name === 'AbortError'` — or simply their own signal.aborted.
const _abortErrorOf = (signal, cause) => {
  const reason = signal && signal.reason
  if (reason && reason.name === 'AbortError') return reason
  if (cause && cause.name === 'AbortError') return cause
  const err = new Error('[sdk.ai] the turn was aborted', { cause: reason || cause })
  err.name = 'AbortError'
  return err
}

// AiService — single entry point for every UI surface that talks to an
// LLM (AppAssistant, CanvasPromptTextarea, ticket standup/detail editor,
// meet transcript analysis, the simone extension, …).
//
// Transport: a WORKSPACE-scoped agent conversation served over SSE. Every
// interactive turn opens a per-workspace conversation (cached in
// localStorage) and streams the assistant's reply back as
// `event: <name>\ndata: <json>\n\n` frames:
//
//   base = `${apiUrl}/core/agents/workspaces/${workspaceId}/conversations`  (default)
//   base = `${apiUrl}/core/agents/projects/${projectId}/conversations`      (when scoped)
//   POST base                      { title? }  → { success, data:{ id } }
//   POST base/:id/messages         { content, modelMode }
//                                  → { success, data:{ conversation, userMessage, assistantMessage } }
//   GET  base/:id/stream           → SSE frames:
//        event: conversation.snapshot  data { conversation, messages:[…] }
//        event: message.created        data { id, role, content:[{type:'text',text}], … }
//        event: message.delta          data { message:'<delta>' }   (may not be emitted yet)
//        event: conversation.heartbeat data { … }
//
// Why route here instead of per-consumer:
//   - One transport, one place to add capabilities later. Consumers just
//     call sdk.ai.stream({…}, {onChunk,…}) and stay agnostic.
//   - The simone extension, workspace AppAssistant, canvas freestyler, and
//     tickets' standup AI used to each maintain their own dispatch path.
//     Migrating them to sdk.ai removes ~5 forked transport implementations.
//
// Wire shape consumers depend on (preserved):
//   stream(payload, { onChunk, onDone, onError }) → cancel()
//   dispatch(payload, callbacks) → Promise<{ intent, text? | spec? }>
//   completion(payload) → Promise<{ text, usage, raw }>   — STATELESS
//   meetAnalyze(payload) → Promise<result>

const STORAGE_KEY_MODEL_MODE = 'symbols_ai_model_mode'
const STORAGE_KEY_AUTH_MODE = 'symbols_ai_auth_mode'
const DEFAULT_MODEL_MODE = 'auto'
const DEFAULT_AUTH_MODE = 'ask'

// Model-mode catalog — the upstream provider routing the workspace agent
// should use for a turn. Persisted in localStorage and sent as `modelMode`
// on every appended message. Mirrors the server's AgentModelModes enum
// (packages/agent-core/agentRuntime.js) — 'simone' was missing here until
// 2026-08-08 (tickets/server.md "restore simone as the default AI mode"),
// which meant setModelMode('simone') THREW even though the server has
// always accepted it as an explicit mode: this list, not the server, was
// the reason the picker could never offer it.
const MODEL_MODES = [
  'auto',
  'simone',
  'openai',
  'openrouter',
  'anthropic',
  'gemini',
  'research',
  'cheap'
]

// How long to wait after the message POST resolves before falling back to
// a one-shot getConversation() read — the server publishes message.created
// synchronously during the POST, so the SSE frame normally beats this.
const ASSISTANT_FALLBACK_MS = 1000

// Backstop for a 202 `{ accepted: true }` turn (the server acks a slow turn
// after its WORKSPACE_TURN_ACK_TIMEOUT_MS, 8 s by default, and keeps running).
// The answer then rides ONLY the SSE stream — and with several API replicas
// it reaches the browser only if the server's cross-replica Redis bridge is
// live. When it is not, the stream stays open on heartbeats, never
// reconnects, and the turn sat on "Thinking" forever with no error. So after
// the ack, with no turn frame on the stream, the SDK reads the conversation:
//   - first TURN_BACKSTOP_FIRST_MS after the ack (half the server's ack
//     window: the turn already ran that long, a frame normally follows fast),
//   - then every TURN_BACKSTOP_INTERVAL_MS,
//   - until TURN_BACKSTOP_MAX_MS: the server's WORKSPACE_TURN_LOCK_TTL_MS
//     (10 min) after which a lost turn is reconciled into a stored error
//     message on the next conversation read, plus one minute for that read.
// Any turn frame on the stream (delta, message.created, tool.call_required,
// tool.activity, …) proves the stream delivers for this turn and stops it.
export const TURN_BACKSTOP_FIRST_MS = 4000
export const TURN_BACKSTOP_INTERVAL_MS = 5000
export const TURN_BACKSTOP_MAX_MS = 11 * 60 * 1000

// Stream events that prove the stream delivers THIS turn's frames.
// `conversation.snapshot` / `conversation.heartbeat` are sent by the replica
// that holds the GET itself, so they prove nothing about the bridge.
const TURN_FRAME_EVENTS = new Set([
  'message.delta',
  'message.created',
  'message.reset',
  'tool.call_required',
  'tool.activity',
  'agent.started',
  'agent.completed'
])

const textOfMessage = (m) =>
  (m?.content || [])
    .filter((p) => p && p.type === 'text')
    .map((p) => p.text)
    .join('')

/**
 * What a conversation read says about ONE turn — the backstop's decision.
 * `envelope` = `{ conversation, messages }` as GET …/conversations/:id serves
 * it. Only messages AFTER this turn's user message count (`userMessageId`,
 * from the 202 ack); without it, messages created since `sinceTs` (5 s clock
 * slack, the same bound _fallbackToLatestAssistant uses).
 * → `{ answer, pending }`: the turn's final assistant message (never an
 *   intermediate tool_call one) or null; the conversation's stored pending
 *   client call when no tool-result message resolved it, or null.
 */
export const turnOutcomeFromConversation = (
  envelope,
  { userMessageId = null, sinceTs = 0 } = {}
) => {
  const messages = Array.isArray(envelope?.messages) ? envelope.messages : []
  let scoped = messages
  const uid = userMessageId ? String(userMessageId) : ''
  const at = uid
    ? messages.findIndex((m) => String(m?.id || m?._id || '') === uid)
    : -1
  if (at >= 0) scoped = messages.slice(at + 1)
  else if (sinceTs) {
    scoped = messages.filter((m) => {
      const ts = Date.parse(m?.createdAt || m?.created_at || '') || 0
      return ts >= sinceTs - 5000
    })
  }
  const answer =
    [...scoped]
      .reverse()
      .find(
        (m) =>
          m?.role === 'assistant' && !isToolCallMessage(m) && textOfMessage(m)
      ) || null

  let pending = null
  const raw = envelope?.conversation?.metadata?.pendingClientCall
  const callId = raw && String(raw.callId || '')
  if (callId && raw.fn) {
    const resolved = messages.some(
      (m) =>
        m?.metadata?.kind === 'workspace_client_action' &&
        String(m.metadata.callId || '') === callId
    )
    if (!resolved) {
      pending = {
        callId,
        tool: String(raw.tool || raw.fn),
        fn: String(raw.fn),
        args: Array.isArray(raw.args) ? raw.args : [],
        confirm: !!raw.confirm,
        readOnly: !!raw.readOnly
      }
    }
  }
  return { answer, pending }
}

// Deterministic short fingerprint of a string — used below to scope the
// conversation cache key by API plane, not just workspace id (tickets/
// sonnet.md "stale cached conversation id permanently bricks the workspace
// AI", the "widens the fix" follow-up: two dev origins on one machine can
// resolve to DIFFERENT backends for the SAME workspace id — e.g.
// `localhost:4506` -> dev.api.symbols.app while `workspace.localhost:1355`
// -> localhost:8080 — and without the plane in the key they fight over one
// localStorage slot). Not cryptographic: it only needs to differ across
// API origins and stay identical for the same one. FNV-1a, 32-bit,
// hex-encoded to 8 chars.
const _fnv1aHex = (str) => {
  let h = 0x811c9dc5
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i)
    h = (h * 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, '0')
}

// Intent contract — every prompt the user submits to sdk.ai.dispatch
// classifies into exactly one of these three intents. The workspace agent
// transport is answer-only, so dispatch resolves ANSWER for everything
// except the one client-side hard hint: text starting with `/new` always
// goes to BUILD without a round-trip.
//
//   BUILD   — "make me a landing page", "/new dashboard with kanban"
//             → returns { intent:'build', spec } so the caller hands off
//               to the freestyler pipeline (canvas/functions/freestyleBridge
//               for in-canvas tile, or pages/add-app for full-page).
//
//   ANSWER  — "what time is the meeting?", "explain RLS"
//             → streams text via { onChunk, onDone } so the caller can
//               surface it in AppAssistant drawer or inline reply.
//
//   ACTION  — "create a ticket for the bug Imad mentioned", "move 2231 to In Review"
//             → returns { intent:'action', actions:[{ kind, params, sdkCall }] }
//               and the caller renders AiActionConfirmCard (ask mode) OR
//               executes immediately (auto mode) via sdk.execute(...).
//
// Action proposal shape — every entry in `actions` is self-describing:
//   { kind: 'ticket.create' | 'ticket.update' | 'ticket.move' |
//           'event.create' | 'note.create' | 'doc.create' | …,
//     params: { … },     // entity-specific
//     summary: 'string', // one-line human-readable summary for the card
//     sdkCall: {         // resolved-call descriptor — the confirm handler
//       service: 'tickets',     just does sdk[service].execute(method, args)
//       method: 'create',
//       args: [...]
//     }
//   }
export const INTENT_BUILD = 'build'
export const INTENT_ANSWER = 'answer'
export const INTENT_ACTION = 'action'

// ==================== ASSISTANT-MESSAGE METADATA READERS ====================
//
// An assistant message carries three server-computed bags on its `metadata`,
// and every one of them is read in more than one place (the live SSE frame, the
// POST response, the fallback conversation read, and a consumer restoring
// history). One reader each, exported, so a surface never re-derives the shape
// and the four call sites can never disagree about it.
//
//   suggestions — [{ label, prompt }] follow-up buttons.
//   sources     — [{ ref, type, id, title, use, verified }] (server spec §4.2).
//                 `verified:false` = the model NAMED that ref but the turn never
//                 actually read it. Kept on purpose so a reviewer sees the
//                 unverifiable claim; a renderer should mark it, not hide it.
//   confidence  — { score, band, bandLabel, tone, breakdown, caps, reason,
//                   sourceCount, escalate, stated } (server spec §4.3). COMPUTED
//                 server-side from the retrieval — never the model's own number.
//
// All three are absent on older messages and on non-workspace turns, so every
// reader returns a safe empty value rather than throwing.

/**
 * True for an assistant TOOL-CALL message — a `tool_call` content part, or
 * `metadata.kind === 'tool_call'`. Such a message is never the turn's answer:
 * since the server keeps what a model said beside its calls (callText) it can
 * carry text, and ending the turn on it stopped a live multi-step turn at its
 * first call. Every answer-picking path below skips it.
 */
export const isToolCallMessage = (msg) =>
  !!msg &&
  typeof msg === 'object' &&
  ((Array.isArray(msg.content) &&
    msg.content.some((p) => p && p.type === 'tool_call')) ||
    (msg.metadata && msg.metadata.kind === 'tool_call'))

/** Follow-up suggestion buttons, or []. */
export const messageSuggestions = (msg) => {
  const list = msg && msg.metadata && msg.metadata.suggestions
  return Array.isArray(list) ? list : []
}

/** The answer's verified source list, or []. */
export const messageSources = (msg) => {
  const list = msg && msg.metadata && msg.metadata.sources
  return Array.isArray(list) ? list : []
}

/** The computed confidence verdict, or null when the message carries none. */
export const messageConfidence = (msg) => {
  const c = msg && msg.metadata && msg.metadata.confidence
  return c && typeof c === 'object' ? c : null
}

export class AiService extends BaseService {
  // ==================== MODEL MODE ====================

  // Which upstream provider the workspace agent routes a turn through.
  // Persisted in localStorage and sent as `modelMode` on every message.
  getModelMode() {
    try {
      return localStorage.getItem(STORAGE_KEY_MODEL_MODE) || DEFAULT_MODEL_MODE
    } catch (_) {
      return DEFAULT_MODEL_MODE
    }
  }

  setModelMode(mode) {
    if (!MODEL_MODES.includes(mode)) {
      throw new Error(
        `[sdk.ai] unknown modelMode "${mode}". Valid: ${MODEL_MODES.join(', ')}`
      )
    }
    try {
      localStorage.setItem(STORAGE_KEY_MODEL_MODE, mode)
    } catch (_) {}
  }

  // The picker UI reads this via sdk.ai.modes() to render the model-mode
  // dropdown. Returns [{ key, label }] with the active mode flagged.
  modes() {
    const current = this.getModelMode()
    return MODEL_MODES.map((key) => ({
      key,
      label:
        key === 'auto' ? 'Auto' : key.charAt(0).toUpperCase() + key.slice(1),
      active: key === current
    }))
  }

  // Real per-provider diagnostics for the model picker — GET
  // /core/ai/providers (AiProviderController, backed by
  // ModelRouterService.describeConfiguredProviders()/listDemotedProviders()).
  // Returns { defaultMode, providers:[{provider,usable,enabled,available,
  // hasCredentials,demoted,model,reason,demotedUntil}], demotedProviders }
  // so a picker can show EVERY mode and, for the unusable ones, WHY — never
  // configured, disabled, missing credentials, or temporarily demoted (self-
  // heals; see ProviderHealthTracker). Never throws: callers render the
  // picker with plain mode labels (no reason badges) on failure rather than
  // losing the picker entirely — this is a diagnostics enhancement, not a
  // hard dependency of picking a mode.
  async describeProviders() {
    try {
      return await this._request('/ai/providers', {
        method: 'GET',
        methodName: 'ai.describeProviders'
      })
    } catch (error) {
      logger.warn('[sdk.ai] describeProviders failed:', error)
      return {
        defaultMode: DEFAULT_MODEL_MODE,
        providers: [],
        demotedProviders: []
      }
    }
  }

  // ==================== MODE (deprecated shims) ====================

  // Provider/transport mode-switching is gone — every turn flows through
  // the workspace agent. These shims stay so any straggler consumer that
  // still calls setMode/getMode keeps working without throwing.
  getMode() {
    return 'workspace'
  }

  setMode() {
    console.warn('[sdk.ai] setMode is deprecated; use setModelMode')
  }

  // ==================== AUTH MODE (ask / auto) ====================

  // Whether SDK actions proposed by the LLM (intent:'action') need user
  // confirmation before execution.
  //
  //   'ask'  (default) — sdk.ai.dispatch returns the proposed actions and
  //                      the UI shows AiActionConfirmCard with Confirm /
  //                      Reject buttons. SDK call fires on confirm.
  //   'auto'           — sdk.ai.dispatch executes the SDK calls itself and
  //                      returns the resolved results in `actions[i].result`.
  //                      No UI confirmation. Suited for power users +
  //                      sandboxed test runs; lets the AI act on the
  //                      workspace without an extra click.
  //
  // build + answer intents are unaffected — build always confirms via the
  // freestyler preview pane, and answer is read-only.
  getAuthMode() {
    try {
      return localStorage.getItem(STORAGE_KEY_AUTH_MODE) || DEFAULT_AUTH_MODE
    } catch (_) {
      return DEFAULT_AUTH_MODE
    }
  }

  setAuthMode(authMode) {
    if (authMode !== 'ask' && authMode !== 'auto') {
      throw new Error(
        `[sdk.ai] unknown authMode "${authMode}". Valid: 'ask', 'auto'`
      )
    }
    try {
      localStorage.setItem(STORAGE_KEY_AUTH_MODE, authMode)
    } catch (_) {}
  }

  // ==================== DISPATCH (intent-classified turn) ====================

  // Single entry point for every interactive AI surface (CanvasPromptTextarea,
  // AppAssistant, the simone extension). Classifies the prompt into BUILD /
  // ANSWER and returns a normalized response shape the UI can route on.
  //
  // payload:
  //   text:        the user's prompt
  //   context:     freeform JSON the caller surface adds (active route,
  //                selected ticket, calendar event, …)
  //   attachments?: image attachments for this turn (ANSWER path)
  //   model?:      upstream model id — BUILD turns only
  //
  // History is the member's conversation, resolved server-side: an ANSWER
  // turn streams into it and a BUILD turn does not use one, so NEITHER path
  // reads a caller `messages` / `threadId`. A caller that must supply its own
  // transcript or system prompt wants `completion()` / `turn()` instead — see
  // the note on `stream()`
  // (CORE-SDK-AI-COMPLETION-DROPS-MESSAGES-AND-SYSTEM-OVERRIDE-1).
  //
  // callbacks (for the streamed text portion of an ANSWER intent):
  //   onChunk(deltaText)
  //   onDone(result)              — also fired for build so the caller has a
  //                                 single completion hook
  //   onError(err)
  //
  // Returns: Promise<{
  //   intent: 'build' | 'answer' | 'action',
  //   text?: string,                          // ANSWER: full assistant reply
  //   spec?: { name, source } | { pages, components }  // BUILD: renderable DOMQL
  // }>
  //
  // Build gating: a prompt is a BUILD turn when it starts with `/new`
  // (case-insensitive, optional trailing space) OR the caller passes
  // `{ build: true }` explicitly. BUILD turns route to the server's
  // intent-classified `/ai-chat/dispatch` endpoint (AiChatDispatchController),
  // which runs a code-generation pass and returns a renderable
  // `{ intent:'build', spec }` — a single `{ name, source }` or a multi-page
  // `{ pages, components }`. The spec is returned to the caller AS-IS so the
  // canvas split-view / add-app builder can paint real DOMQL.
  //
  // Everything else (ANSWER / ACTION — the shared chat backbone) takes the
  // UNCHANGED workspace-agent streaming path below. authMode is still read for
  // forward-compat but currently unused.
  async dispatch(payload = {}, callbacks = {}) {
    const text = String(payload.text || payload.content || '').trim()
    const forcedBuild = /^\/new(\s|$)/i.test(text) || payload.build === true

    // BUILD turn — hit the server build endpoint and pass its { intent, spec }
    // through untouched. Strip a leading `/new` so the generator sees the bare
    // description, not the routing prefix.
    if (forcedBuild) {
      const description = text.replace(/^\/new\s*/i, '')
      return this._dispatchBuild(
        { ...payload, text: description, content: description },
        callbacks
      )
    }

    // Everything else is an ANSWER streamed from the workspace agent. We
    // buffer the streamed text and resolve once the turn completes.
    return new Promise((resolve) => {
      let buffered = ''
      this._streamWorkspaceTurn(
        { ...payload, content: text || payload.content, text },
        {
          onChunk: (delta) => {
            buffered += delta
            callbacks.onChunk?.(delta)
          },
          onDone: (donePayload) => {
            const result = {
              intent: INTENT_ANSWER,
              text: donePayload?.text || buffered,
              conversationId: donePayload?.conversationId || null,
              // Server assistant-message id — the transport re-keys its
              // optimistic message into the server id-space with this.
              messageId: donePayload?.messageId || null,
              // Follow-up suggestions (server-validated) — rendered as
              // tappable pills under the reply.
              suggestions: Array.isArray(donePayload?.suggestions)
                ? donePayload.suggestions
                : [],
              // The answer's SOURCES and its COMPUTED confidence verdict
              // (server spec §4.2/§4.3). Surfaced on the dispatch result — not
              // only on `metadata` — because they are first-class parts of the
              // answer: a surface renders source chips and a confidence pill
              // from these, and an "Intelligence"/decision-log page reads them
              // to review what the assistant grounded an answer in. `sources`
              // is [] and `confidence` is null for a turn that produced
              // neither (an older server, or a non-workspace turn).
              sources: Array.isArray(donePayload?.sources)
                ? donePayload.sources
                : [],
              confidence: donePayload?.confidence || null,
              // The assistant message's own metadata (tickets/opus.md
              // "credits-exhausted UX") — carries `{ kind:'error', errorCode,
              // errorMessage, retryable, creditsExhausted }` when
              // failWorkspaceLoop synthesized this answer after a loop
              // failure. Passed through VERBATIM (never re-derived here) so
              // the consumer's metadata-key check matches byte-for-byte what
              // the server persisted. Previously dropped entirely — every
              // live turn lost the structured signal and only history reloads
              // (which don't restore it either — see sessions.js) could have
              // recovered it.
              metadata: donePayload?.metadata || null
            }
            callbacks.onDone?.(result)
            resolve(result)
          },
          onError: (err) => {
            callbacks.onError?.(err)
            resolve({
              intent: INTENT_ANSWER,
              text: buffered,
              error: err?.message || String(err)
            })
          },
          // Browser-run platform actions (navigate / theme / search / confirm).
          // The consumer resolves (callId, tool, args) → result; the SDK submits
          // it to resume the loop. Without a handler, the server gets an error
          // result and the model adapts.
          onToolCall: callbacks.onToolCall,
          // Structured tool-activity frames ({ phase:'started'|'completed',
          // callId, tool, args?, ok?, summary? }) for EVERY tool the loop runs —
          // the consumer renders these as the live agentic timeline instead of
          // any tool traffic ever appearing as message text.
          onToolEvent: callbacks.onToolEvent,
          // Live active-process events (delegated/chained sub-agents starting +
          // finishing) — informational; the consumer renders the process panel +
          // canvas activity from these.
          onProcessActive: callbacks.onProcessActive
        }
      )
    })
  }

  // BUILD-only transport. POSTs the prompt to the server's intent-classified
  // `/ai-chat/dispatch` SSE endpoint (AiChatDispatchController), which runs a
  // DOMQL code-generation pass and returns the FINAL `{ done:true, intent,
  // spec, ... }` frame. We pass the server's `{ intent, spec }` through
  // VERBATIM — no flattening to `intent:'answer'`, no dropping `spec` — so the
  // canvas split-view / add-app builder receives the renderable spec
  // (`{ name, source }` or `{ pages, components }`).
  //
  // Wire shape — matches AiChatDispatchController.writeEvent: plain `data:`
  // JSON frames, NO `event:` line, terminated by `data: [DONE]`:
  //   data: { "done": true, "intent": "build", "spec": {…} }   ← final
  //   data: [DONE]                                              ← terminator
  //   data: { "error": "…" }                                   ← failure
  // `_streamPost` already decodes exactly this: `parsed.done` → onDone,
  // `parsed.error` → onError, `parsed.text` → onChunk (the endpoint emits no
  // text chunks today, but wiring onChunk keeps a future progress stream
  // working without another SDK change). `: ping` comments are skipped.
  //
  // Resilience: a transport/HTTP error, an error frame, or a synchronous throw
  // resolves to a build result with NO spec + an `error` field — the caller
  // (aiGeneratePages Phase-4 error handling) clears its loader and leaves the
  // overlay empty rather than throwing. This Promise NEVER rejects.
  _dispatchBuild(payload, callbacks = {}) {
    const { onChunk, onDone, onError } = callbacks
    return new Promise((resolve) => {
      let settled = false
      const finish = (result) => {
        if (settled) return
        settled = true
        resolve(result)
      }
      try {
        this._streamPost(
          '/ai-chat/dispatch',
          {
            text: payload.text || payload.content || '',
            mode: 'simone',
            authMode: this.getAuthMode(),
            model: payload.model || null,
            projectId:
              payload.projectId ||
              (payload.context && payload.context.projectId) ||
              null,
            context: payload.context || null
          },
          {
            onChunk: (delta) => {
              onChunk?.(delta)
            },
            onDone: (donePayload) => {
              // Pass the server envelope through as-is. Default the intent to
              // build (this path is only entered for build turns) but DO NOT
              // synthesize or drop the spec.
              const result = {
                intent: donePayload?.intent || INTENT_BUILD,
                spec: donePayload?.spec,
                ...(donePayload?.text ? { text: donePayload.text } : {}),
                ...(donePayload?.actions
                  ? { actions: donePayload.actions }
                  : {})
              }
              onDone?.(result)
              finish(result)
            },
            onError: (err) => {
              onError?.(err)
              // Degrade gracefully — a build with no spec; the caller clears
              // loading and leaves the overlay empty.
              finish({
                intent: INTENT_BUILD,
                spec: null,
                error: err?.message || String(err)
              })
            }
          }
        )
      } catch (err) {
        // Synchronous throw out of _streamPost (e.g. service not ready) —
        // surface to onError and degrade to a spec-less build. Never reject.
        onError?.(err)
        finish({
          intent: INTENT_BUILD,
          spec: null,
          error: err?.message || String(err)
        })
      }
    })
  }

  // Execute a list of ProposedAction descriptors. Called by the
  // AiActionConfirmCard's Confirm button. Resolves each action via the
  // SDK's service surface — no domain knowledge in the AI service itself.
  //
  // Action descriptor shape:
  //   { sdkCall: { service:'tickets', method:'create', args:[{…}] } }
  //
  // Returns an array of { action, result?, error? } in input order.
  async _executeActions(actions) {
    const out = []
    for (const action of actions) {
      const call = action?.sdkCall
      if (!call?.service || !call?.method) {
        out.push({
          action,
          error: new Error('[sdk.ai] action missing sdkCall.service/method')
        })
        continue
      }
      try {
        // Resolve the target service dynamically so the AI service stays
        // decoupled from specific service shapes. `_sibling` also loads a
        // service that `lazyServices` has not loaded yet; `this._sdk` stays
        // the fallback for a host that injects one.
        const target =
          (await this._sibling(call.service)) || this._sdk?.[call.service]
        if (!target || typeof target[call.method] !== 'function') {
          throw new Error(
            `[sdk.ai] unknown action ${call.service}.${call.method}`
          )
        }
        const result = await target[call.method](...(call.args || []))
        out.push({ action, result })
      } catch (err) {
        out.push({ action, error: err })
      }
    }
    return out
  }

  // Public wrapper consumed by AiActionConfirmCard on Confirm click. Kept
  // public (vs the _executeActions internal) because the UI workflow is:
  //   1. dispatch() returns actions + requiresConfirmation
  //   2. UI shows AiActionConfirmCard
  //   3. user clicks Confirm → UI calls sdk.ai.executeActions(actions)
  executeActions(actions) {
    return this._executeActions(actions)
  }

  // ==================== STREAM ====================

  // Unified streaming turn. Signature matches AiChatService.stream so
  // consumers can swap by changing `sdk.aiChat.stream` to `sdk.ai.stream`.
  //
  // payload — EXACTLY the fields this path reads, and nothing else:
  //   { content | text, context?, attachments?, projectId?, targetAgentId? }
  // `attachments` — image attachments for this turn; see the POST body in
  // _streamWorkspaceTurn for the accepted shapes and the server-side caps.
  //
  // A streamed turn is a turn IN the member's persistent conversation, so the
  // thread itself is the history and the agent's own system instruction is
  // resolved server-side. `messages`, `systemPromptOverride`, `threadId`,
  // `attachedCard` and `model` therefore have no meaning here — this list
  // once named them and three surfaces sent them, which posted an empty user
  // turn with no system instruction
  // (CORE-SDK-AI-COMPLETION-DROPS-MESSAGES-AND-SYSTEM-OVERRIDE-1). A caller
  // that needs its own transcript or system prompt wants a STATELESS turn:
  // `completion()` / `turn()`. Do not re-add a field to this list that the
  // POST body below does not read.
  // callbacks:
  //   onChunk(deltaText), onDone({ text, … }), onError(err)
  // returns: cancel() — abort the in-flight turn
  stream(payload = {}, callbacks = {}) {
    return this._streamHttp(payload, callbacks)
  }

  _streamHttp(payload, callbacks) {
    return this._streamWorkspaceTurn(payload, callbacks)
  }

  // ==================== WORKSPACE AGENT TURN (private) ====================

  // Stream one turn through the workspace-scoped agent conversation.
  //
  //   1. Resolve the active workspace; bail via onError if none.
  //   2. Resolve (or lazily create + cache) the conversation id for it.
  //   3. Open the SSE stream BEFORE posting the message — a FAST turn still
  //      runs synchronously during the POST and publishes message.created,
  //      so we must be subscribed first to catch it; a SLOW turn (SSE-first,
  //      tickets/opus.md "fix the >30s POST death") acks the POST early
  //      with `{ accepted: true }` and keeps running server-side, so the
  //      SAME subscription is what delivers its answer too — there is no
  //      separate "slow path" transport, only a POST that may resolve
  //      before or after the loop finishes. This subscription is durable:
  //      `_streamSSE` reconnects with backoff if the connection drops
  //      mid-turn, and a reconnect's `conversation.snapshot` frame is
  //      checked for an answer the server persisted while disconnected
  //      (see the `conversation.snapshot` handler below) — without this the
  //      SSE-first move would have merely relocated the ">30s POST death"
  //      onto the stream instead of fixing it (tickets/opus2 audit,
  //      2026-08-14).
  //   4. POST the message ({ content, modelMode }).
  //   5. If the POST resolves with a final answer/suspension, use it
  //      directly. If it resolves with `{ accepted: true }` (turn still
  //      running) or a 409 (a turn was already in flight on this
  //      conversation), do nothing further here — the SSE stream carries the
  //      answer. Otherwise (POST resolved with neither — a legacy/edge
  //      shape), fall back to a one-shot getConversation() read after
  //      ASSISTANT_FALLBACK_MS and surface the latest assistant message.
  //
  // Returns cancel() — aborts the SSE stream and marks the turn cancelled.
  _streamWorkspaceTurn(payload, callbacks = {}) {
    const {
      onChunk,
      onDone,
      onError,
      onToolCall,
      onToolEvent,
      onProcessActive,
      onReset
    } = callbacks

    // Scope: workspace is the DEFAULT ("most common"); a project-scoped
    // conversation is used when a projectId is supplied — agents work on both.
    // Both hit /core/agents/<scope>/conversations (note the /core prefix —
    // _requestExternal/_streamSSE take a full URL, so we add it here).
    const projectId = payload?.projectId || this._context?.activeProjectId
    // Plane fingerprint — see `_fnv1aHex` above. Included in the cache key
    // so an id minted against one API base can never be retrieved (or
    // overwritten) by a different one for the same workspace/project.
    const plane = this._planeTag()
    let base, cacheKey
    if (projectId) {
      base = `${this._apiUrl}/core/agents/projects/${encodeURIComponent(projectId)}/conversations`
      cacheKey = `symbols_ai_conversation_project_${projectId}_${plane}`
    } else {
      const wsId = this._activeWorkspaceId()
      if (!wsId) {
        onError?.(new Error('[sdk.ai] no active workspace or project selected'))
        return () => {}
      }
      base = `${this._apiUrl}/core/agents/workspaces/${encodeURIComponent(wsId)}/conversations`
      cacheKey = `symbols_ai_conversation_${wsId}_${plane}`
    }

    let answered = false
    let cancelled = false
    let resolvedConvId = null
    let streamedAny = false
    let clientToolPending = false
    let cancelStream = () => {}
    let fallbackTimer = null
    // Accepted-turn backstop (TURN_BACKSTOP_*): the timer of the next
    // conversation read, and whether the backstop is over for this turn.
    let backstopTimer = null
    let backstopOver = false
    // This turn's user message as the 202 ack served it — bounds the read.
    let turnUserMessage = null
    // A cached conversation id can still go stale (deleted server-side, or
    // the backend was reseeded / repointed at a different Mongo) — tickets/
    // sonnet.md "stale cached conversation id permanently bricks the
    // workspace AI", 2026-08-15. Both the stream GET and the message POST
    // 404 instantly in that case, and nothing ever cleared the cache key on
    // that error — every subsequent turn 404s forever. One bounded retry
    // with a freshly-created conversation self-heals it; the flag caps this
    // to exactly once so a genuinely broken backend can't loop.
    //
    // Note this is now ONLY the genuine-staleness case: the cross-plane
    // collision this ticket also described (two dev origins fighting over
    // one cache slot for the same workspace id) is prevented structurally
    // by `plane` above — a different API base resolves a different cache
    // key, so it can never read or clobber another plane's id in the first
    // place, and never pays this 404 round-trip to find out.
    let retriedStaleConversation404 = false
    // Turn boundary for the assistant fallback read — see
    // _fallbackToLatestAssistant: only messages from THIS turn may be
    // surfaced as its answer.
    const turnStartedAt = Date.now()
    // Client tools handled this turn — the same call can arrive over BOTH the
    // SSE frame (fast-path) and a POST response (reliable path); run it once.
    const handledCalls = new Set()

    const stopStream = () => {
      try {
        cancelStream()
      } catch (_) {}
    }
    const clearFallback = () => {
      if (fallbackTimer) {
        clearTimeout(fallbackTimer)
        fallbackTimer = null
      }
    }
    const stopBackstop = () => {
      backstopOver = true
      if (backstopTimer) {
        clearTimeout(backstopTimer)
        backstopTimer = null
      }
    }

    // Pull the joined text out of an assistant message's content blocks.
    const blocksToText = (content) =>
      (content || [])
        .filter((p) => p && p.type === 'text')
        .map((p) => p.text)
        .join('')

    const finishAnswer = (txt, messageId, suggestions, metadata) => {
      if (answered || cancelled) return
      answered = true
      clearFallback()
      stopBackstop()
      // If text deltas already streamed in, the chunks are already applied —
      // re-emitting the full text here would double it. Just finalize.
      if (!streamedAny) onChunk?.(txt)
      // Surface the conversation id this turn used so the caller can track the
      // active thread (esp. a NEW thread whose id was lazily created here), plus
      // the SERVER assistant message id so the caller can re-key its optimistic
      // message into the server id-space — without that, the live buffer (synthetic
      // a-… ids) and reloaded history (Mongo _ids) never reconcile and messages
      // duplicate or vanish on the next thread switch/reload.
      // `suggestions` = the server-validated follow-up actions from the
      // assistant message's metadata (buttons the surface renders under the
      // reply); [] when the answer carries none.
      // `metadata` = the assistant message's raw metadata object (tickets/
      // opus.md "credits-exhausted UX") — carries `{ kind:'error',
      // errorCode, errorMessage, retryable, creditsExhausted }` when
      // failWorkspaceLoop synthesized this answer; null otherwise. Passed
      // through untouched — see `messageMetadata` below.
      onDone?.({
        text: txt,
        conversationId: resolvedConvId,
        messageId: messageId || null,
        suggestions: Array.isArray(suggestions) ? suggestions : [],
        // Sources + confidence are derived from `metadata` HERE, in the one
        // place every delivery path funnels through (the SSE assistant frame,
        // the POST response, a client-tool resume, and the fallback
        // conversation read all call finishAnswer). Deriving them at each call
        // site instead is how one path ends up silently dropping them — which
        // is exactly what happened to `metadata` itself before it was threaded
        // through. Empty list / null when the server sent none.
        sources: messageSources({ metadata }),
        confidence: messageConfidence({ metadata }),
        metadata: metadata || null
      })
      stopStream()
    }

    // Pull the raw metadata object off a serialized assistant message — see
    // finishAnswer's `metadata` param above.
    const messageMetadata = (msg) => (msg && msg.metadata) || null

    const fail = (err) => {
      if (answered || cancelled) return
      answered = true
      clearFallback()
      stopBackstop()
      // Carry the conversation id on the error — the transport's post-error
      // reconciliation re-reads the conversation to adopt an answer the
      // server finished while the connection was dead, and without this it
      // had no id to read on a first-turn/cached-id failure (seen live).
      try {
        const cid =
          resolvedConvId || (payload && payload.conversationId) || null
        if (err && !err.conversationId && cid) err.conversationId = cid
      } catch (_) {}
      onError?.(err)
      stopStream()
    }

    // Run one client (browser) tool and submit its outcome to resume the loop.
    // Reached from the SSE `tool.call_required` frame AND from suspended POST
    // responses — the latter is the reliable path: a proxied/idle stream can
    // die between suspensions, and a chained client tool whose frame is lost
    // used to strand the turn (observed: ask_user confirm → follow-on
    // aiDeleteTicket never delivered). The resume response likewise carries
    // either the NEXT suspension (chain again) or the final answer (finish).
    const runClientTool = (call) => {
      const id = String(call?.callId || '')
      if (!id || handledCalls.has(id) || answered || cancelled) return
      handledCalls.add(id)
      clientToolPending = true
      clearFallback()
      Promise.resolve(
        onToolCall
          ? onToolCall(id, call.tool, call.args, call)
          : {
              ok: false,
              error: 'No client-tool handler registered for this surface.'
            }
      )
        // Scoped to the TOOL EXECUTION only — a rejection here means the
        // tool itself threw, so ok:false is the truth. This must resolve
        // BEFORE submitToolResult is ever called, so a transport rejection
        // of that POST (409 workspace_turn_in_progress, 5xx, timeout) can
        // never land in this `.catch` and get reported as a second,
        // fabricated tool outcome for a tool that actually succeeded
        // (SDK-TOOLRESULT-REJECTED-POST-FALSE-FAILURE-1).
        .catch((err) => ({
          ok: false,
          error: String(err?.message || err)
        }))
        .then((result) =>
          this.submitToolResult(
            resolvedConvId,
            id,
            result === undefined ? { ok: true } : result,
            {
              projectId: payload?.projectId
            }
          )
        )
        .then((resume) => {
          if (!resume) return
          // The RESUMED loop outlived the ack window too: its answer rides
          // the stream again, so the backstop reads again (TURN_BACKSTOP_*).
          if (resume.accepted) {
            if (resolvedConvId) startBackstop(resolvedConvId, turnUserMessage)
            return
          }
          if (resume.suspended) {
            if (resume.fn && resume.callId) runClientTool(resume)
            return
          }
          const txt = isToolCallMessage(resume.assistantMessage)
            ? ''
            : blocksToText(resume.assistantMessage?.content)
          if (txt) {
            finishAnswer(
              txt,
              resume.assistantMessage?._id ||
                resume.assistantMessage?.id ||
                null,
              messageSuggestions(resume.assistantMessage),
              messageMetadata(resume.assistantMessage)
            )
          }
        })
        .catch(() => {
          /* Reaches here only when submitToolResult itself rejected (its
             own bounded retry already ran) or the resume-response
             consumption threw — both best-effort: a transport failure at
             this point gets no second, invented result. */
        })
        .finally(() => {
          clientToolPending = false
        })
    }

    // After a 202 `{ accepted: true }` ack, read the conversation on a bounded
    // schedule (TURN_BACKSTOP_*) until the turn is answered, the stream
    // delivers a turn frame, the turn is cancelled, or the bound runs out. A
    // stored answer goes through finishAnswer — the one path every delivery
    // takes, so `answered` makes it exactly-once against a late SSE frame for
    // the same message. A stored pending client call goes through
    // runClientTool, deduped by callId against the tool.call_required frame.
    // A failed read is never a turn error (the stream may still deliver); a
    // 404 means the conversation is gone, which the stream reports itself.
    const startBackstop = (conversationId, userMessage) => {
      stopBackstop()
      if (answered || cancelled) return
      backstopOver = false
      if (userMessage) turnUserMessage = userMessage
      const ackAt = Date.now()
      const userMessageId =
        (turnUserMessage && (turnUserMessage.id || turnUserMessage._id)) ||
        null
      const schedule = (ms) => {
        if (backstopOver || answered || cancelled) return
        backstopTimer = setTimeout(tick, ms)
        // Never hold a Node process (tests, CLI) open for a background read.
        if (backstopTimer && typeof backstopTimer.unref === 'function')
          backstopTimer.unref()
      }
      const tick = async () => {
        backstopTimer = null
        if (backstopOver || answered || cancelled) return
        if (Date.now() - ackAt > TURN_BACKSTOP_MAX_MS) {
          stopBackstop()
          return
        }
        if (!clientToolPending) {
          try {
            const res = await this._requestExternal(
              `${base}/${conversationId}`,
              { method: 'GET', methodName: 'ai.getConversation' }
            )
            if (backstopOver || answered || cancelled) return
            const env =
              res && typeof res === 'object' && 'data' in res ? res.data : res
            const { answer, pending } = turnOutcomeFromConversation(env, {
              userMessageId,
              sinceTs: turnStartedAt
            })
            if (answer) {
              finishAnswer(
                textOfMessage(answer),
                answer.id || answer._id || null,
                messageSuggestions(answer),
                messageMetadata(answer)
              )
              return
            }
            if (pending) runClientTool(pending)
          } catch (err) {
            if (err && err.status === 404) {
              stopBackstop()
              return
            }
            /* a transient read failure: the next tick reads again */
          }
        }
        schedule(TURN_BACKSTOP_INTERVAL_MS)
      }
      schedule(TURN_BACKSTOP_FIRST_MS)
    }

    // Returns true (and kicks off the one-shot retry) if `err` is a 404 this
    // turn hasn't already retried past — callers should stop their own error
    // handling (skip fail()) when this returns true, since runTurn(true)
    // owns finishing/failing the turn from here.
    const handleStaleConversation404 = (err) => {
      if (answered || cancelled) return false
      if (!err || err.status !== 404 || retriedStaleConversation404)
        return false
      retriedStaleConversation404 = true
      try {
        this._clearStorage(cacheKey)
      } catch (_) {}
      stopStream()
      runTurn(true).catch((retryErr) => fail(retryErr))
      return true
    }

    // On a stale-conversation 404, drop the cache key and re-run this whole
    // resolve→subscribe→post sequence once with a freshly-created
    // conversation (forceNewConv) instead of the caller's original id/cache.
    const runTurn = async (forceNewConv) => {
      let conversationId
      try {
        // Honor the caller's active thread: if a real conversation id is passed
        // (from the session UI's activeSessionId), append to THAT thread —
        // otherwise fall back to the per-workspace cached/lazily-created one.
        // This is what makes "new thread" and "switch thread" actually route the
        // message to the selected conversation instead of one sticky cache id.
        const wanted = !forceNewConv && payload && payload.conversationId
        conversationId =
          wanted && !String(wanted).startsWith('s-')
            ? String(wanted)
            : await this._resolveConversationId(cacheKey, base, {
                // The caller explicitly opened a NEW thread (payload.newConversation,
                // set by the workspace transport when the active session is a local
                // 's-…' placeholder), or this is the one-shot stale-id retry above —
                // either way, create a fresh server conversation instead of resuming
                // the cached/requested one.
                forceNew: forceNewConv || !!(payload && payload.newConversation)
              })
        resolvedConvId = conversationId
        // Keep the per-(workspace|project) cache tracking the LAST-USED thread,
        // not the first-ever one. _resolveConversationId only writes the cache when
        // it CREATES a conversation, so once a real id is passed (the session UI's
        // activeSessionId) the cache stayed pinned to the first conversation —
        // meaning any later turn arriving with a blank/local id fell back to that
        // first thread and independent threads collapsed onto it (the "messages
        // mixed up" bug). Write through so the cache always names the active thread.
        try {
          this._writeStorage(cacheKey, conversationId)
        } catch (_) {}
      } catch (err) {
        fail(err)
        return
      }
      if (cancelled) return

      // Subscribe FIRST so we don't miss the synchronously-published
      // message.created frame, then POST the message.
      cancelStream = this._streamSSE(`${base}/${conversationId}/stream`, {
        onEvent: ({ event, data }) => {
          if (answered || cancelled) return
          // The stream delivers THIS turn's frames — the backstop read is
          // not needed (TURN_FRAME_EVENTS; snapshots/heartbeats prove nothing).
          if (TURN_FRAME_EVENTS.has(event)) stopBackstop()
          if (event === 'message.delta' && data?.message) {
            streamedAny = true
            onChunk?.(data.message)
            return
          }
          // Client (browser) tool fast-path — the reliable path is the POST
          // responses (see runClientTool); dedupe by callId.
          if (event === 'tool.call_required' && data?.callId) {
            runClientTool(data)
            return
          }
          // Structured tool-activity frames — the loop opened ('started') or
          // closed ('completed') a tool row. PURELY INFORMATIONAL like the
          // process events; the consumer renders the live agentic timeline
          // from these (never from message text).
          if (event === 'tool.activity') {
            onToolEvent?.(data || {})
            return
          }
          // Discard boundary: the server threw away an unpersisted first
          // draft (leaked build call / scratchpad dump) and is about to
          // rerun the whole loop from scratch. Both generations stream over
          // this SAME message.delta channel with no other marker, so
          // without this frame the retry's tokens read as a silent
          // continuation of the first draft — the user watches one answer
          // get wholesale-replaced by an unrelated one. Fires strictly
          // BETWEEN the two loop runs; never on a clean single-pass turn.
          if (event === 'message.reset') {
            onReset?.()
            return
          }
          // Active-process events: a delegated/chained sub-agent started or
          // finished. PURELY INFORMATIONAL — they do NOT end or suspend the turn
          // (no finishAnswer, no fallback-timer touch), so the final assistant
          // answer still resolves normally. The consumer renders them as a live
          // "who's working on what" panel + lights up the canvas.
          if (event === 'agent.started' || event === 'agent.completed') {
            onProcessActive?.({ event, ...(data || {}) })
            return
          }
          // Fires on every (re)connect of the stream above — including a
          // RECOVERY reconnect after the connection dropped mid-turn
          // (tickets/opus2 "SSE-first moved the fragile link to the stream,
          // and the stream had no reconnect", 2026-08-14 audit). `_streamSSE`
          // now reconnects with backoff on a dropped connection, but this
          // endpoint assigns no per-event id (no Last-Event-ID resume is
          // possible), so the server's actual resume contract is: every
          // connect gets a fresh `conversation.snapshot` of the latest
          // messages. If this turn's answer was persisted by the server
          // while we were disconnected, it is in here — recover it the same
          // way `_fallbackToLatestAssistant` does (bounded to THIS turn via
          // `turnStartedAt`, 5s clock-skew slack), so a mid-turn drop no
          // longer strands an already-finished answer client-side.
          if (event === 'conversation.snapshot') {
            const messages = Array.isArray(data?.messages) ? data.messages : []
            const freshEnough = (m) => {
              const ts = Date.parse(m?.createdAt || m?.created_at || '') || 0
              return ts >= turnStartedAt - 5000
            }
            const assistant = [...messages]
              .reverse()
              .find(
                (m) =>
                  m?.role === 'assistant' &&
                  !isToolCallMessage(m) &&
                  blocksToText(m.content) &&
                  freshEnough(m)
              )
            if (assistant) {
              finishAnswer(
                blocksToText(assistant.content),
                assistant.id || assistant._id || null,
                messageSuggestions(assistant),
                messageMetadata(assistant)
              )
            }
            return
          }
          if (event === 'message.created' && data?.role === 'assistant') {
            // A multi-step agentic turn persists intermediate assistant
            // `tool_call` messages before the final answer. They can carry
            // TEXT (callText — what the model said beside its call), so text
            // alone does not make an answer: a tool-call message never ends
            // the turn (isToolCallMessage). Only the final, text-bearing
            // assistant message does.
            if (isToolCallMessage(data)) return
            const txt = blocksToText(data.content)
            if (txt) {
              finishAnswer(
                txt,
                data.id || data._id || null,
                messageSuggestions(data),
                messageMetadata(data)
              )
            }
          }
        },
        onError: (err) => {
          if (!handleStaleConversation404(err)) fail(err)
        }
      })

      // POST the user message. The assistant reply comes back over the SSE
      // stream above (message.created), not in this response.
      this._requestExternal(`${base}/${conversationId}/messages`, {
        method: 'POST',
        body: {
          content: payload.content || payload.text || '',
          modelMode: this.getModelMode(),
          targetAgentId:
            (payload &&
              (payload.targetAgentId ||
                (payload.context && payload.context.targetAgentId))) ||
            null,
          // Forward the caller's freeform per-turn context (page awareness:
          // currentPage / pageData / pageActions) so the server can surface it
          // in the agent's system instruction. Null when the caller passes none.
          //
          // STRUCTURED ATTACHMENTS ride here too: `context.attached =
          // { refs: EntityRef[], canvas?: { projectId, boardPageId, title,
          // nodes[], connections[] } }` (server spec §4.1). It is forwarded
          // UNCHANGED and deliberately NOT re-shaped here — the server owns the
          // validation and the caps, and a client that also trimmed the bag
          // would be a second, drifting copy of that contract. Do not add an
          // allowlist to this line: `context` is passed through whole, which is
          // what lets a new context field ship server-side without an SDK
          // release.
          context: (payload && payload.context) || null,
          // AI-EARLY-ACK-COMPAT-1 — declare that this client understands a 202
          // `{ accepted: true }` ack (handled below: return, let SSE deliver).
          // The server only takes the early-ack path for clients that say so,
          // because a client without the guard reads that response as "no
          // answer" and fails the turn at its 1s race-guard. Sending the flag
          // is what restores the SSE-first behaviour for THIS sdk; omitting it
          // is what keeps older deployed bundles working.
          earlyAck: true,
          // Image attachments for THIS turn — an array of
          // `{ name, mime, size, dataUrl }` (dataUrl = the full
          // `data:<mime>;base64,<data>` string a FileReader produced), or bare
          // data-URL strings; the server accepts both. It applies the
          // count/size caps (agent-core IMAGE_ATTACHMENT_LIMITS) and persists
          // the survivors as `image` content parts on the user message, which
          // the multimodal providers send as real image blocks.
          //
          // OMITTED ENTIRELY when the turn carries none, so every text-only
          // turn posts the exact byte-for-byte body it posted before this
          // field existed.
          ...(Array.isArray(payload?.attachments) && payload.attachments.length
            ? { attachments: payload.attachments }
            : {})
        },
        methodName: 'ai.appendMessage'
      })
        .then((res) => {
          if (answered || cancelled) return
          // The POST response is the RELIABLE turn outcome: it carries either a
          // client-tool suspension (run it here — the SSE frame is a fast-path
          // that dies with the stream) or the final assistant message.
          const outcome = this._unwrap(res)
          if (outcome && outcome.suspended && outcome.fn && outcome.callId) {
            runClientTool(outcome)
            return
          }
          const finalTxt = isToolCallMessage(outcome?.assistantMessage)
            ? ''
            : blocksToText(outcome?.assistantMessage?.content)
          if (finalTxt) {
            finishAnswer(
              finalTxt,
              outcome?.assistantMessage?._id ||
                outcome?.assistantMessage?.id ||
                null,
              messageSuggestions(outcome?.assistantMessage),
              messageMetadata(outcome?.assistantMessage)
            )
            return
          }
          // SSE-first (tickets/opus.md "fix the >30s POST death"). A turn that
          // takes longer than the server's short ack window now resolves this
          // POST early with `{ accepted: true }` — no assistantMessage, no
          // suspension — INSTEAD of holding the connection open for however
          // long the loop takes (that hold was the bug: the LB cuts a long-idle
          // connection while the server keeps working and persists an answer
          // nobody is left to receive). This is not "the POST resolved with
          // nothing" (the race-guard case below); it is an explicit
          // still-working signal. The turn keeps running server-side and its
          // answer (or the next client-tool suspension) streams over the SSE
          // connection already subscribed above via message.created /
          // tool.call_required — never start the short race-guard fallback for
          // it, which would fire long before a multi-minute turn finishes and
          // wrongly report "no assistant response".
          //
          // The SSE stream is not trusted ALONE for it, though: with several
          // API replicas its frames cross a Redis bridge that can be down
          // while the stream itself stays open — see TURN_BACKSTOP_*.
          if (outcome && outcome.accepted) {
            startBackstop(conversationId, outcome.userMessage)
            return
          }
          // Race guard: if the assistant frame hasn't arrived shortly after
          // the POST resolves, read the conversation directly and use the
          // latest assistant message.
          clearFallback()
          if (clientToolPending) return
          fallbackTimer = setTimeout(() => {
            this._fallbackToLatestAssistant(
              base,
              conversationId,
              finishAnswer,
              fail,
              turnStartedAt
            )
          }, ASSISTANT_FALLBACK_MS)
        })
        .catch((err) => {
          // A conversation-level "turn already in progress" (409) means this
          // POST was correctly rejected as a duplicate/racing submit — the
          // conversation's existing turn is still legitimately running and
          // will deliver its answer over the SSE stream already subscribed
          // above. Surface nothing rather than a spurious "Failed to fetch"-
          // shaped error for a request that did exactly what it should.
          if (err && err.status === 409) return
          if (handleStaleConversation404(err)) return
          fail(err)
        })
    }

    runTurn(false)

    return () => {
      cancelled = true
      clearFallback()
      stopBackstop()
      stopStream()
    }
  }

  // Resolve the conversation id for a workspace, creating + caching one on
  // first use. Cached per-workspace-AND-PLANE in localStorage (see `_planeTag`
  // and the `cacheKey` construction in `_streamWorkspaceTurn`) so a surface
  // reopened later resumes the same conversation, and so two API backends
  // sharing the same workspace id never read or overwrite each other's
  // cached id. `forceNew` skips the cache READ and creates a fresh
  // conversation (still write-through cached): the "new thread" path — a
  // local placeholder session has no server id yet, and falling back to the
  // cached id silently appended the "new" thread's messages (and their full
  // model context) onto the previous conversation.
  async _resolveConversationId(cacheKey, base, { forceNew = false } = {}) {
    const cached = forceNew ? null : this._readStorage(cacheKey)
    if (cached) return cached

    const res = await this._requestExternal(base, {
      method: 'POST',
      body: {},
      methodName: 'ai.createConversation'
    })
    // _requestExternal returns the raw body — unwrap the { success, data }
    // envelope when present, else accept a bare conversation object.
    const data =
      res && typeof res === 'object' && 'data' in res ? res.data : res
    const id = data?.id
    if (!id) throw new Error('[sdk.ai] createConversation returned no id')
    this._writeStorage(cacheKey, id)
    return id
  }

  // One-shot read of the conversation, surfacing the latest assistant
  // message's text. Fallback for when no streamed assistant frame arrived.
  // `sinceTs` bounds the scan to THIS turn: without it, a turn that produced
  // no text surfaced the PREVIOUS turn's answer as if it were the reply —
  // a silent wrong-answer substitution (observed in the 2026-08-11 audit).
  async _fallbackToLatestAssistant(
    base,
    conversationId,
    finishAnswer,
    fail,
    sinceTs = 0
  ) {
    try {
      const res = await this._requestExternal(`${base}/${conversationId}`, {
        method: 'GET',
        methodName: 'ai.getConversation'
      })
      const data =
        res && typeof res === 'object' && 'data' in res ? res.data : res
      const messages = data?.messages || []
      // Find the latest assistant message that is an ANSWER — skip the
      // intermediate `tool_call` assistant messages of a multi-step agentic
      // turn, with or without text (callText; isToolCallMessage).
      const textOf = (m) =>
        (m?.content || [])
          .filter((p) => p && p.type === 'text')
          .map((p) => p.text)
          .join('')
      const freshEnough = (m) => {
        if (!sinceTs) return true
        const ts = Date.parse(m?.createdAt || m?.created_at || '') || 0
        // 5s of slack for client/server clock skew — better to accept a
        // borderline own-turn message than to resurrect an older answer.
        return ts >= sinceTs - 5000
      }
      const assistant = [...messages]
        .reverse()
        .find(
          (m) =>
            m?.role === 'assistant' &&
            !isToolCallMessage(m) &&
            textOf(m) &&
            freshEnough(m)
        )
      const txt = assistant ? textOf(assistant) : ''
      const sg =
        assistant &&
        assistant.metadata &&
        Array.isArray(assistant.metadata.suggestions)
          ? assistant.metadata.suggestions
          : []
      const meta = (assistant && assistant.metadata) || null
      if (txt)
        finishAnswer(
          txt,
          (assistant && (assistant.id || assistant._id)) || null,
          sg,
          meta
        )
      else fail(new Error('[sdk.ai] no assistant response'))
    } catch (err) {
      fail(err)
    }
  }

  // ==================== CONVERSATIONS (thread history) ====================
  // Per-member workspace conversation history (server: WorkspaceMemberConversation).
  // Default scope is the active workspace; pass { projectId } for a project thread.
  // Used by simone's Sessions ▾ thread selector.

  // Base URL for the active scope (project when in scope, else active workspace).
  _conversationBase(opts = {}) {
    const projectId = opts?.projectId || this._context?.activeProjectId
    if (projectId) {
      return `${this._apiUrl}/core/agents/projects/${encodeURIComponent(projectId)}/conversations`
    }
    const wsId = this._activeWorkspaceId()
    if (!wsId)
      throw new Error('[sdk.ai] no active workspace or project selected')
    return `${this._apiUrl}/core/agents/workspaces/${encodeURIComponent(wsId)}/conversations`
  }

  // List the active workspace's AI-built extensions (Project{metadata.extension})
  // with their DOMQL source → [{ id, name, key, route, source, updatedAt }].
  // Powers the /add-app sidebar: created extensions appear and survive reload
  // (clicking re-renders the persisted source into the pane).
  async listExtensions(opts = {}) {
    const wsId = this._activeWorkspaceId(opts?.workspaceId)
    if (!wsId) return []
    const res = await this._requestExternal(
      `${this._apiUrl}/core/agents/workspaces/${encodeURIComponent(wsId)}/extensions`,
      { method: 'GET', methodName: 'ai.listExtensions' }
    )
    return this._unwrap(res) || []
  }

  // Persist a NEW extension from a client Save (no agent turn) — the /add-app
  // Save button and the drawn-view "Save as app" affordance. body:
  // { workspaceId?, name, source, scope?:'private'|'shared' }. Returns the
  // created { projectId, key, name, route }. The saved extension appears in
  // listExtensions (→ the /add-app sidebar) and survives reload.
  async createExtension(body = {}) {
    const wsId = this._activeWorkspaceId(body?.workspaceId)
    if (!wsId)
      throw new Error('[sdk.ai] no active workspace for createExtension')
    const res = await this._requestExternal(
      `${this._apiUrl}/core/agents/workspaces/${encodeURIComponent(wsId)}/extensions`,
      {
        method: 'POST',
        body: { name: body.name, source: body.source, scope: body.scope },
        methodName: 'ai.createExtension'
      }
    )
    return this._unwrap(res)
  }

  // Re-save an existing extension's source and/or scope. body:
  // { workspaceId?, source?, scope? }. Owner/admin only (server-enforced).
  async updateExtension(projectId, body = {}) {
    const wsId = this._activeWorkspaceId(body?.workspaceId)
    if (!wsId)
      throw new Error('[sdk.ai] no active workspace for updateExtension')
    if (!projectId)
      throw new Error('[sdk.ai] projectId required for updateExtension')
    const res = await this._requestExternal(
      `${this._apiUrl}/core/agents/workspaces/${encodeURIComponent(wsId)}/extensions/${encodeURIComponent(projectId)}`,
      {
        method: 'PATCH',
        body: { source: body.source, scope: body.scope },
        methodName: 'ai.updateExtension'
      }
    )
    return this._unwrap(res)
  }

  // Cancel a running agent task of a workspace (CRUD sweep item 6): POST
  // /core/agents/workspaces/:workspaceId/runs/:runId/cancel { note? }. The
  // workspace owner/admin stops a run of the workspace (the ticket
  // orchestration's runs); a stuck one used to keep its agent from deletion.
  // 409 `agent_run_finished` when it already ended; 404 when the workspace
  // holds no such run. Answers the run after the cancel. The workspace: the
  // explicit one, else the active one.
  async cancelWorkspaceRun(runId, { workspaceId, note } = {}) {
    if (!runId)
      throw new Error('[sdk.ai] runId required for cancelWorkspaceRun')
    const wsId = this._activeWorkspaceId(workspaceId)
    if (!wsId)
      throw new Error('[sdk.ai] no active workspace for cancelWorkspaceRun')
    const res = await this._requestExternal(
      `${this._apiUrl}/core/agents/workspaces/${encodeURIComponent(wsId)}/runs/${encodeURIComponent(runId)}/cancel`,
      {
        method: 'POST',
        body: note ? { note } : {},
        methodName: 'ai.cancelWorkspaceRun'
      }
    )
    return this._unwrap(res)
  }

  _unwrap(res) {
    return res && typeof res === 'object' && 'data' in res ? res.data : res
  }

  // Thread list for the active scope → [{ id, conversationId, title,
  // lastMessageAt, pinned, unread }].
  async listConversations(opts = {}) {
    const res = await this._requestExternal(this._conversationBase(opts), {
      method: 'GET',
      methodName: 'ai.listConversations'
    })
    return this._unwrap(res) || []
  }

  // Load one thread → { conversation, messages }. Side effect: marks read.
  async getConversation(conversationId, opts = {}) {
    const res = await this._requestExternal(
      `${this._conversationBase(opts)}/${encodeURIComponent(conversationId)}`,
      { method: 'GET', methodName: 'ai.getConversation' }
    )
    return this._unwrap(res)
  }

  // Resume a turn that paused on a client (browser) tool: POST the outcome of
  // the el.call platform action so the server-side agentic loop continues.
  // `callId` is the id carried by the `tool.call_required` SSE event. Normally
  // invoked automatically by the streaming layer's onToolCall plumbing; exposed
  // for callers that drive the round-trip themselves. Returns the server's
  // { suspended, callId?, assistantMessage? } envelope.
  async submitToolResult(conversationId, callId, result, opts = {}) {
    const doPost = () =>
      this._requestExternal(
        `${this._conversationBase(opts)}/${encodeURIComponent(conversationId)}/tool-result`,
        {
          method: 'POST',
          body: {
            callId,
            result,
            // AI-EARLY-ACK-COMPAT-1 — same opt-in as appendMessage; a resumed
            // turn can outlive the ack window just as easily as a fresh one.
            earlyAck: true,
            ...(opts?.modelMode ? { modelMode: opts.modelMode } : {})
          },
          methodName: 'ai.submitToolResult'
        }
      )
    // Transport failures retry with backoff — the server resolves each
    // callId exactly ONCE (duplicate submits are acknowledged, not
    // re-appended), so retrying is safe, and a lost submit used to strand
    // the suspended turn with an executed-but-unreported side effect
    // (2026-08-11: a clear ran, its result never landed, the loop re-drew).
    // A 409 workspace_turn_in_progress is transport too, not a real
    // rejection of this result: the lock is short-lived (measured live —
    // 14-17ms hold, then 200 on release), so it belongs on the same
    // schedule as a 5xx or a network blip, never re-cast as a tool failure
    // (SDK-TOOLRESULT-REJECTED-POST-FALSE-FAILURE-1).
    const RETRY_DELAYS = [1500, 4000]
    const isRetryableTransport = (err) => {
      const status = err?.status
      if (status === 409 || (typeof status === 'number' && status >= 500)) {
        return true
      }
      if (err?.code === 'NETWORK_UNREACHABLE' || isRequestTimeout(err)) return true
      return /failed to fetch|network unreachable|networkerror|load failed|socket|ECONNRESET|timeout/i.test(
        String(err?.message || '')
      )
    }
    let lastErr
    for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt++) {
      try {
        const res = await doPost()
        return this._unwrap(res)
      } catch (err) {
        lastErr = err
        if (!isRetryableTransport(err) || attempt === RETRY_DELAYS.length) {
          throw err
        }
        await new Promise((r) => setTimeout(r, RETRY_DELAYS[attempt]))
      }
    }
    throw lastErr
  }

  // Create a fresh thread. Returns the conversation summary ({ id, ... }).
  // Ephemeral one-shot turn — the conversations pipeline (router → simone
  // provider lead) with ZERO persistence: no conversation row, no messages.
  // The default for stateless consumers (ticket standups, inline
  // completions). payload: { content } or { messages:[{role,content}] },
  // optional system + modelMode.
  async turn(payload = {}, opts = {}) {
    // Workspace-scoped only — the /turn route lives on the workspace, so an
    // active project context must not divert the URL to /projects/:id.
    const wsId = this._activeWorkspaceId(opts?.workspaceId)
    if (!wsId) throw new Error('[sdk.ai] no active workspace selected')
    const url = `${this._apiUrl}/core/agents/workspaces/${encodeURIComponent(wsId)}/turn`
    const body = this._turnBody(payload)
    // Bellforge B10 — `opts.signal` (an AbortSignal) rides straight into
    // fetch via _requestExternal (which spreads init). A caller Cancel then
    // closes the request, and the server's ephemeral /turn maps that close to
    // an abort of the UPSTREAM model call (server 45cb40a6) — the run stops,
    // not just the UI.
    const res = await this._requestExternal(url, {
      method: 'POST',
      body,
      methodName: 'ai.turn',
      ...(opts && opts.signal ? { signal: opts.signal } : {})
    })
    const data = this._unwrap(res)
    // usage {inputTokens, outputTokens} surfaces top-level so bridge callers
    // (moduleAiBridge) read r.usage without knowing the raw envelope (B1/B2).
    return {
      text: (data && data.text) || '',
      usage: (data && data.usage) || null,
      raw: data
    }
  }

  // The /turn request body — ONE builder for `turn` and `turnStream`, so the
  // streamed turn can never send a different request than the JSON one.
  _turnBody(payload = {}) {
    return {
      ...(Array.isArray(payload.messages) && payload.messages.length
        ? { messages: payload.messages }
        : { content: String(payload.content || payload.text || '') }),
      ...(payload.system ? { system: payload.system } : {}),
      // Server-stored system prompt key (AgentSystemPrompt, B1) — resolved
      // server-side and prepended ahead of `system`; dropping it here would
      // silently strip the caller's charter (Bellforge B3 regression).
      ...(payload.systemRef ? { systemRef: String(payload.systemRef) } : {}),
      // Opt out of the ephemeral read-tool loop (prose-only turns).
      ...(payload.allowTools === false ? { allowTools: false } : {}),
      modelMode: payload.modelMode || this.getModelMode() || 'auto'
    }
  }

  // Streamed ephemeral turn — the SAME POST /core/agents/workspaces/:id/turn
  // as `turn` (zero persistence, the same server gate, cap and credits),
  // asked with `stream: true` + `Accept: text/event-stream`. The server
  // answers SSE:
  //   event: delta  data {text}               — words, appended
  //   event: reset  data {reason}             — drop what was shown (a tool
  //                                             step's narration, a failed
  //                                             model's partial answer)
  //   event: done   data {text, type, usage}  — the JSON turn's data
  //   event: error  data {message, code}      — a failure after the stream
  //                                             opened
  //   : heartbeat                             — ignored
  // A refusal before the stream opens (no access, ai_cap_exceeded, a bad
  // request) is the normal JSON error, rejected like `turn` rejects it.
  //
  // Resolves { text, usage, raw } — the shape `turn` resolves. Rejects with
  // the server's message (+ `code`, `status`) on an HTTP error or an `error`
  // frame; with code STREAM_TRUNCATED when the stream ends without `done`;
  // with an AbortError when `opts.signal` aborts (the server then aborts the
  // upstream model call and releases the credit reservation).
  //
  // opts.onDelta(deltaText, fullText) — after every delta. RENDER fullText:
  //   it restarts after a `reset` (onDelta('', '') fires then), so a
  //   consumer that only appends deltaText would keep words the server
  //   dropped. opts.onReset(reason) — optional, for consumers that append.
  //   A listener that throws never breaks the turn.
  // A server that predates the stream answers the JSON turn; turnStream then
  // resolves with it and calls onDelta once with the whole text.
  async turnStream(payload = {}, opts = {}) {
    const wsId = this._activeWorkspaceId(opts?.workspaceId)
    if (!wsId) throw new Error('[sdk.ai] no active workspace selected')
    const signal = opts?.signal || null
    const onDelta = typeof opts?.onDelta === 'function' ? opts.onDelta : null
    const onReset = typeof opts?.onReset === 'function' ? opts.onReset : null
    const notify = (fn, ...args) => {
      if (!fn) return
      try {
        fn(...args)
      } catch (_) {
        // a consumer's render fault never breaks the turn
      }
    }
    const url = `${this._apiUrl}/core/agents/workspaces/${encodeURIComponent(wsId)}/turn`
    const res = await this._requestStream(url, {
      method: 'POST',
      body: { ...this._turnBody(payload), stream: true },
      headers: { Accept: 'text/event-stream' },
      methodName: 'ai.turnStream',
      ...(signal ? { signal } : {})
    })

    const contentType = (res.headers && res.headers.get && res.headers.get('content-type')) || ''
    if (!res.ok || !/text\/event-stream/i.test(contentType) || !res.body) {
      return this._turnStreamJsonAnswer(res, url, (text) => notify(onDelta, text, text))
    }

    let full = ''
    let outcome = null
    try {
      await readSseStream(res.body, ({ event, data }) => {
        let frame
        try {
          frame = JSON.parse(data)
        } catch (_) {
          return // not a frame of this protocol
        }
        if (event === 'delta') {
          const piece = typeof frame?.text === 'string' ? frame.text : ''
          if (!piece) return
          full += piece
          notify(onDelta, piece, full)
        } else if (event === 'reset') {
          full = ''
          notify(onReset, (frame && frame.reason) || '')
          notify(onDelta, '', '')
        } else if (event === 'done') {
          outcome = { done: frame || {} }
          return false
        } else if (event === 'error') {
          outcome = { error: frame || {} }
          return false
        }
      })
    } catch (error) {
      if (signal && signal.aborted) throw _abortErrorOf(signal, error)
      const broken = new Error(
        '[sdk.ai] the turn stream broke before the answer was complete',
        { cause: error }
      )
      broken.code = 'STREAM_INTERRUPTED'
      this._trackServiceError(broken, { endpoint: url, methodName: 'ai.turnStream' })
      throw broken
    }

    if (outcome && outcome.error) {
      const err = new Error(outcome.error.message || 'AI turn failed', { cause: outcome.error })
      if (outcome.error.code) err.code = outcome.error.code
      this._trackServiceError(err, { endpoint: url, methodName: 'ai.turnStream' })
      throw err
    }
    if (!outcome) {
      if (signal && signal.aborted) throw _abortErrorOf(signal)
      const err = new Error('[sdk.ai] the turn stream ended before the answer was complete')
      err.code = 'STREAM_TRUNCATED'
      this._trackServiceError(err, { endpoint: url, methodName: 'ai.turnStream' })
      throw err
    }
    const done = outcome.done
    const text = typeof done.text === 'string' ? done.text : full
    // The server's deltas always add up to done.text; should a server ever
    // differ, the final text wins and the renderer is told.
    if (text !== full) notify(onDelta, '', text)
    return { text, usage: done.usage || null, raw: done }
  }

  // turnStream's non-SSE answer: the JSON error of a refused request, or —
  // from a server without the stream — the JSON turn itself.
  async _turnStreamJsonAnswer(res, url, onWholeText) {
    let body = null
    try {
      const raw = await res.text()
      body = raw ? JSON.parse(raw) : null
    } catch (_) {
      body = null
    }
    if (res.ok && body && body.success !== false) {
      const data = body.data && typeof body.data === 'object' ? body.data : body
      const text = (data && data.text) || ''
      if (text) onWholeText(text)
      return { text, usage: (data && data.usage) || null, raw: data }
    }
    const err = new Error(
      (body && (body.message || body.error)) || `HTTP ${res.status}: ${res.statusText}`,
      { cause: body }
    )
    err.status = res.status
    if (body && typeof body.code === 'string') err.code = body.code
    this._trackServiceError(err, {
      endpoint: url,
      methodName: 'ai.turnStream',
      status: res.status,
      statusText: res.statusText
    })
    throw err
  }

  // Monthly AI usage for the active (or given) workspace — powers admin
  // AI-settings panels (B1/B7): GET /core/agents/workspaces/:id/ai-usage →
  // { month, calls, inputTokens, outputTokens, capTokens|null }.
  async usage(opts = {}) {
    const wsId = this._activeWorkspaceId(opts?.workspaceId)
    if (!wsId) throw new Error('[sdk.ai] no active workspace selected')
    const res = await this._requestExternal(
      `${this._apiUrl}/core/agents/workspaces/${encodeURIComponent(wsId)}/ai-usage`,
      { method: 'GET', methodName: 'ai.usage' }
    )
    return this._unwrap(res)
  }

  // Per-day tool-turn success rates for the active (or given) workspace —
  // the reader for the server's turn telemetry (AI-210): GET
  // /core/agents/workspaces/:id/ai-turn-stats?days=N → { sinceDay, days,
  // rows: [{ day, turns, toolTurns, okToolTurns, successRate|null,
  // textLeakTurns, dedupedWrites }] }. Same member-readable audience as
  // `usage()` (route-level parity is pinned server-side). `rows` is `[]` for
  // a workspace with no recorded turns — an asserted contract, so consumers
  // must render "no turns yet" from an empty ARRAY, never from a missing key.
  // `days` clamps server-side to [1, 90], default 14 (UTC days).
  async turnStats(opts = {}) {
    const wsId = this._activeWorkspaceId(opts?.workspaceId)
    if (!wsId) throw new Error('[sdk.ai] no active workspace selected')
    const days = Number(opts?.days)
    const qs = Number.isFinite(days) && days > 0 ? `?days=${Math.trunc(days)}` : ''
    const res = await this._requestExternal(
      `${this._apiUrl}/core/agents/workspaces/${encodeURIComponent(wsId)}/ai-turn-stats${qs}`,
      { method: 'GET', methodName: 'ai.turnStats' }
    )
    return this._unwrap(res)
  }

  async createConversation(opts = {}) {
    const targetAgentId =
      (opts &&
        (opts.targetAgentId || (opts.context && opts.context.targetAgentId))) ||
      null
    const res = await this._requestExternal(this._conversationBase(opts), {
      method: 'POST',
      body: { title: opts.title, ...(targetAgentId ? { targetAgentId } : {}) },
      methodName: 'ai.createConversation'
    })
    return this._unwrap(res)
  }

  // Pin / archive / rename a thread for the current member.
  async patchConversation(conversationId, patch = {}, opts = {}) {
    const res = await this._requestExternal(
      `${this._conversationBase(opts)}/${encodeURIComponent(conversationId)}`,
      { method: 'PATCH', body: patch, methodName: 'ai.patchConversation' }
    )
    return this._unwrap(res)
  }

  // Delete a thread for the current member: the server marks this member's
  // link deleted, and the thread never comes back for them (GET and PATCH
  // answer 404). A thread that nobody else shares or holds also loses its
  // messages, which cannot be undone; other members keep a shared thread.
  async deleteConversation(conversationId, opts = {}) {
    await this._requestExternal(
      `${this._conversationBase(opts)}/${encodeURIComponent(conversationId)}`,
      { method: 'DELETE', methodName: 'ai.deleteConversation' }
    )
    return true
  }

  // ==================== COMPLETION ====================

  // Non-streaming, STATELESS one-shot turn. Mirrors AiChatService.completion's
  // payload and its `{ text, … }` return so consumers swap cleanly:
  //   { content | messages:[{role,content}], systemPromptOverride?, system?,
  //     systemRef?, modelMode?, allowTools? } → { text, usage, raw }
  // `systemPromptOverride` is AiChatService's name for the per-turn system
  // instruction; it is accepted here under that name (and under `system`)
  // because that is the payload every consumer of this method already sends.
  //
  // It delegates to `turn()` — the ephemeral /turn route — and NOT to
  // `stream()`. stream() posts into the member's PERSISTENT workspace
  // conversation and composes its body from `content` alone, so `messages`
  // and `systemPromptOverride` were read nowhere on that path: every
  // documented caller posted an EMPTY user turn with no system instruction.
  // Measured on dev 2026-10-22 — HTTP_400 on a fresh thread, a freewheeling
  // answer on a thread with history, and an error row left in the member's
  // own visible thread either way
  // (CORE-SDK-AI-COMPLETION-DROPS-MESSAGES-AND-SYSTEM-OVERRIDE-1). A
  // field-synthesis or starter-generation turn is also not conversation
  // history, so the ephemeral route is the right shape for it regardless:
  // nothing is persisted and the member's thread stays theirs. Provider-mode
  // routing — the reason these callers moved off `sdk.aiChat.completion` —
  // is preserved: `turn()` sends `modelMode`.
  completion(payload = {}, opts = {}) {
    const system = payload.systemPromptOverride || payload.system
    return this.turn({ ...payload, ...(system ? { system } : {}) }, opts)
  }

  // ==================== MEET ANALYZE ====================

  // Pass-through to the existing aiChat.meetAnalyze — meet transcripts use
  // a specialized server-side path that loads the room transcript and runs
  // a fixed-shape extraction prompt. No mode routing needed (the upstream
  // provider is server-side regardless), but exposing it under sdk.ai keeps
  // the consumer-facing namespace consistent.
  meetAnalyze(payload) {
    return this._call('ai.meetAnalyze', '/ai-chat/meet-analyze', {
      method: 'POST',
      body: { payload }
    })
  }

  // ==================== STORAGE HELPERS (private) ====================

  // Resolve the active workspaceId for a call — thin wrapper over
  // BaseService._resolveWorkspaceId (shared with AiChatService,
  // TicketService, WorkspaceProjectService; see tickets/sdk.md "hoist a
  // BaseService tenant-scope defaulter"): explicit arg wins, then the live
  // `_context.activeWorkspaceId` (boot sets per tab), then the persisted
  // storage pointer (MWT-aware: sessionStorage's per-tab pointer before
  // localStorage's shared "last default" — see
  // BaseService._readActiveWorkspaceStorage for the precedence rationale).
  _activeWorkspaceId(explicit) {
    return this._resolveWorkspaceId(explicit, { fallbackToStorage: true })
  }

  // Short fingerprint of the API plane (base URL) this instance is bound
  // to — folded into the conversation cache key so ids minted against one
  // backend can never collide with another (see `_fnv1aHex` at the top of
  // this file). `_apiUrl` is set once by `BaseService.init` and stable for
  // the lifetime of the instance, so this needs no memoization.
  _planeTag() {
    return _fnv1aHex(String(this._apiUrl || ''))
  }

  _readStorage(key) {
    try {
      return localStorage.getItem(key)
    } catch (_) {
      return null
    }
  }

  _writeStorage(key, value) {
    try {
      localStorage.setItem(key, value)
    } catch (_) {}
  }

  _clearStorage(key) {
    try {
      localStorage.removeItem(key)
    } catch (_) {}
  }
}

export const createAiService = (config) => new AiService(config)
