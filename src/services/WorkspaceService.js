import { BaseService } from './BaseService.js'
import { WORKSPACE_MEMBER_ROLES, TEAM_GRANT_ROLES } from '../constants/roles.js'

const workspaceEnvironment = (options = {}) =>
  options.environment || options.environmentKey || options.envKey || options.env

const environmentQuery = (environment) =>
  `?environment=${encodeURIComponent(environment)}`

const canonicalWorkspaceEnvironmentInput = (input = {}) => {
  const { environmentKey: _environmentKey, envKey: _envKey, env: _env, ...canonical } = input
  return { ...canonical, environment: workspaceEnvironment(input) }
}

/**
 * An installed app's entry in `workspace.settings.workspaceApps[]`, as the
 * workspace read (`getWorkspace`) returns it.
 *
 * `nav` — the navbar fields the SERVER stores on the entry so a shell can
 * paint the app's navbar tab and launcher tile before the app's payload
 * arrives. Server-owned: derived from the app's own data (its manifest
 * `configDefaults.navbar` / `.apps` and the slice of its `designSystem.lang`
 * those rows' keys resolve through) at install time, kept in step when the
 * app's data changes; a `nav` sent in a settings write is ignored. Absent on
 * an entry that was never derived. A project app carries
 * `{ v, navbar, apps, lang, source, hash, syncedAt }`; an AI-built extension
 * carries `{ v, name, key, hash, syncedAt }` (the shell owns its route).
 *
 * @typedef {{ label: string, path: string, icon?: string, order?: number }} WorkspaceAppNavRow
 * @typedef {{ title: string, caption?: string, icon?: string, iconBg?: string,
 *   route: string, order?: number }} WorkspaceAppNavTile
 * @typedef {{ v: 1, navbar: WorkspaceAppNavRow[], apps: WorkspaceAppNavTile[],
 *   lang: Object<string, Object<string, string>>,
 *   source: { branch: string, version: (string|null) }, hash: string,
 *   syncedAt: string }} WorkspaceAppNav
 * @typedef {{ v: 1, name: (string|null), key: (string|null), hash: string,
 *   syncedAt: string }} WorkspaceExtensionNav
 * @typedef {{ type?: ('project'|'extension'), owner?: string, key?: string,
 *   projectId?: string, channel?: string, version?: (string|null), tier?: string,
 *   installMode?: string, capabilities?: Object,
 *   nav?: (WorkspaceAppNav|WorkspaceExtensionNav) }} WorkspaceAppRef
 */

export class WorkspaceService extends BaseService {
  // ==================== WORKSPACE CRUD ====================

  async createWorkspace ({ organization, displayName, slug }) {
    if (!organization) throw new Error('organization is required')
    if (!displayName) throw new Error('displayName is required')
    return this._call('createWorkspace', '/workspaces', {
      method: 'POST',
      body: { organization, displayName, slug },
    })
  }

  async listWorkspaces ({ organization, page, limit } = {}) {
    const params = new URLSearchParams()
    if (organization) params.set('organization', organization)
    if (page) params.set('page', String(page))
    if (limit) params.set('limit', String(limit))
    const qs = params.toString() ? `?${params}` : ''
    return this._call('listWorkspaces', `/workspaces${qs}`)
  }

  /**
   * @param {string} workspaceId
   * @returns {Promise<{ settings?: { workspaceApps?: WorkspaceAppRef[] } & Object<string, any> } & Object<string, any>>}
   *   the workspace; each installed app's entry may carry server-owned `nav`
   *   fields (see WorkspaceAppRef).
   */
  async getWorkspace (workspaceId) {
    if (!workspaceId) throw new Error('workspaceId is required')
    return this._call('getWorkspace', `/workspaces/${workspaceId}`)
  }

  async updateWorkspace (workspaceId, updates) {
    if (!workspaceId) throw new Error('workspaceId is required')
    return this._call('updateWorkspace', `/workspaces/${workspaceId}`, {
      method: 'PATCH',
      body: updates,
    })
  }

  /**
   * Merge-safe partial write of a workspace's `settings` bag. Mirrors
   * PATCH /workspaces/:id/settings
   * (WorkspaceController.updateWorkspaceSettings) — the server deep-merges
   * each provided key into `Workspace.settings` via a per-key `$set`
   * (`settings.<key>`), so a UI write of ONE key never clobbers its
   * siblings. `updateWorkspace` (PATCH /workspaces/:id) no longer replaces
   * `settings`: a `settings` field in its body is sent through this same
   * per-key writer. Mixed with displayName / slug / visibility, the body is
   * split: the settings part first, the document fields only when it is
   * accepted. A refused settings part writes nothing. When the settings
   * landed but the document part failed, the response carries
   * `settingsApplied: true`. A split success also returns this writer's
   * answer under `settings`.
   *
   * `partialSettings` is a FLAT object of settings keys — only the keys you
   * pass are touched. Server whitelist:
   * `navbar`, `apps`, `home_default_panels`, `designSystem`,
   * `workspaceModule`, `workspaceApps`, `language`, `layoutDirection`,
   * `modules`, `companyInfo`, `featureFlags`, `appAccessControl`, `voice`,
   * `aiProvider`, `ai`, `publicOnboarding`
   * (unknown keys are rejected). Owner/admin gated server-side (same
   * `requireWorkspaceRole(['owner','admin'])` as `updateWorkspace`). When
   * `workspaceModule` is present the server validates the module reference
   * (project resolves, is `metadata.workspaceModule`, org-readable) and
   * clamps its `tier` before persisting.
   *
   * `language` is the workspace-level DEFAULT interface language — what
   * members who never chose one for themselves boot into. It is VALIDATED
   * against the shipped-language list: an unshipped or malformed code answers
   * 400 `{ error: 'invalid_language' }` and writes nothing at all (the whole
   * request is refused, siblings included). `null` clears the default.
   * `updateWorkspace({ settings })` goes through this same writer, so there
   * is no second door.
   *
   * @param {string} workspaceId
   * @param {{ navbar?: any, apps?: any, home_default_panels?: any, designSystem?: any, workspaceModule?: any, language?: any, layoutDirection?: any, modules?: any }} partialSettings
   * @returns {Promise<{ settings: object }>} unwrapped server data (server sends `{ settings }`)
   */
  async updateWorkspaceSettings (workspaceId, partialSettings) {
    if (!workspaceId) throw new Error('workspaceId is required')
    if (!partialSettings || typeof partialSettings !== 'object' || Array.isArray(partialSettings)) {
      throw new Error('partialSettings object is required')
    }
    return this._call('updateWorkspaceSettings', `/workspaces/${workspaceId}/settings`, {
      method: 'PATCH',
      body: partialSettings,
    })
  }

  async deleteWorkspace (workspaceId) {
    if (!workspaceId) throw new Error('workspaceId is required')
    return this._call('deleteWorkspace', `/workspaces/${workspaceId}`, { method: 'DELETE' })
  }

  // ==================== MEMBERS ====================

  async listWorkspaceMembers (workspaceId) {
    if (!workspaceId) throw new Error('workspaceId is required')
    return this._call('listWorkspaceMembers', `/workspaces/${workspaceId}/members`)
  }

  async addWorkspaceMember (workspaceId, { userId, role = 'editor' }) {
    if (!workspaceId) throw new Error('workspaceId is required')
    if (!userId) throw new Error('userId is required')
    if (!WORKSPACE_MEMBER_ROLES.includes(role)) {
      throw new Error(`Invalid role: ${role}. Must be one of: ${WORKSPACE_MEMBER_ROLES.join(', ')}`)
    }
    return this._call('addWorkspaceMember', `/workspaces/${workspaceId}/members`, {
      method: 'POST',
      body: { userId, role },
    })
  }

  async updateWorkspaceMemberRole (workspaceId, userId, { role }) {
    if (!workspaceId || !userId || !role) throw new Error('workspaceId, userId, role are required')
    if (!WORKSPACE_MEMBER_ROLES.includes(role)) {
      throw new Error(`Invalid role: ${role}. Must be one of: ${WORKSPACE_MEMBER_ROLES.join(', ')}`)
    }
    return this._call('updateWorkspaceMemberRole', `/workspaces/${workspaceId}/members/${userId}`, {
      method: 'PATCH',
      body: { role },
    })
  }

  async removeWorkspaceMember (workspaceId, userId) {
    if (!workspaceId || !userId) throw new Error('workspaceId and userId are required')
    return this._call('removeWorkspaceMember', `/workspaces/${workspaceId}/members/${userId}`, {
      method: 'DELETE',
    })
  }

  /**
   * Leave ONE workspace yourself (any member, the caller only; the
   * organization has its own `leaveOrganization`). The server ends the same
   * things an admin removal ends. `remainingRole` is not null when an
   * organization or team role still opens the workspace.
   * Refusals: 409 `last_owner_cannot_leave` (make another owner first), 409
   * `no_direct_membership` (the access comes from the organization), 404
   * `workspace_not_found`.
   * @param {string} workspaceId
   * @returns {Promise<{workspaceId: string, remainingRole: string|null}>}
   */
  async leaveWorkspace (workspaceId) {
    if (!workspaceId) throw new Error('workspaceId is required')
    return this._call('leaveWorkspace', `/workspaces/${workspaceId}/leave`, {
      method: 'POST'
    })
  }

  // ==================== DATA EXPORT ("export any time") ====================
  //
  // An owner/admin archive of the workspace data (server domains/workspaceExport).
  // The server gates every call: a signed-in session, owner or admin by the
  // caller's real role, and only the requester sees or downloads a job. The
  // archive is a ZIP (JSON + CSV per collection) kept 7 days; the download
  // link is a fresh 5-minute signed URL per call.

  async startWorkspaceExport (workspaceId) {
    if (!workspaceId) throw new Error('Workspace ID is required')
    return this._call('startWorkspaceExport', `/workspaces/${workspaceId}/exports`, {
      method: 'POST',
    })
  }

  async listWorkspaceExports (workspaceId) {
    if (!workspaceId) throw new Error('Workspace ID is required')
    return this._call('listWorkspaceExports', `/workspaces/${workspaceId}/exports`)
  }

  async getWorkspaceExport (workspaceId, exportId) {
    if (!workspaceId) throw new Error('Workspace ID is required')
    if (!exportId) throw new Error('Export ID is required')
    return this._call('getWorkspaceExport', `/workspaces/${workspaceId}/exports/${exportId}`)
  }

  async getWorkspaceExportDownloadUrl (workspaceId, exportId) {
    if (!workspaceId) throw new Error('Workspace ID is required')
    if (!exportId) throw new Error('Export ID is required')
    return this._call(
      'getWorkspaceExportDownloadUrl',
      `/workspaces/${workspaceId}/exports/${exportId}/download`,
      { method: 'POST' },
    )
  }

  async deleteWorkspaceExport (workspaceId, exportId) {
    if (!workspaceId) throw new Error('Workspace ID is required')
    if (!exportId) throw new Error('Export ID is required')
    return this._call('deleteWorkspaceExport', `/workspaces/${workspaceId}/exports/${exportId}`, {
      method: 'DELETE',
    })
  }

  // ==================== MEMBER RECORD SCOPE (LOCATION axis) ====================
  //
  // The caller side of the records-plane scope-field mechanism (server
  // f94da4cd/b8e05de5; HTTP path server a95cda9f "records: a real HTTP path
  // to read/assign WorkspaceMember.recordScope"; tickets/natali.md
  // "NAT-V1-02"). Mirrors GET/PATCH
  // /workspaces/:workspaceId/members/:userId/record-scope — a dedicated
  // sub-resource under the member (same relationship `updateWorkspace` has
  // to `updateWorkspaceSettings` above), never a key on the role PATCH, so
  // the self-assignment refusal lives on one verb.

  /**
   * Read a member's records-plane scope-field assignment — the
   * `recordScope` that NARROWS a `scoped` member's row set on every
   * records-plane request. Reads are laxer than writes: the server allows
   * a member to read their OWN scope (self === userId) as well as
   * owner/admin reading anyone's; every other combination 403s.
   *
   * @param {string} workspaceId
   * @param {string} userId
   * @returns {Promise<{ workspaceId: string, userId: string, role: string, recordScope: Record<string, Array<string>>|null, scopeFields: Array<string> }>}
   */
  async getWorkspaceMemberRecordScope (workspaceId, userId) {
    if (!workspaceId || !userId) throw new Error('workspaceId and userId are required')
    return this._call(
      'getWorkspaceMemberRecordScope',
      `/workspaces/${workspaceId}/members/${userId}/record-scope`
    )
  }

  /**
   * Assign (or clear, via `recordScope: null`) a member's records-plane
   * scope-field assignment. Owner/admin only — same gate as
   * `updateWorkspaceMemberRole`/`removeWorkspaceMember`. The server
   * refuses self-assignment UNCONDITIONALLY (not even an owner may set
   * their own scope), so `userId` must never be the caller's own id —
   * expect a 403 `forbidden_self_scope` if it is. Field names inside
   * `recordScope` are validated server-side against the workspace's OWN
   * declared grant `scopeField`s; an unknown field 400s (`err.cause`
   * carries `knownFields`) rather than silently fail-closing the member.
   *
   * `recordScope` must be explicitly provided (an object of
   * `{ scopeField: [values] }`, or `null` to clear) — omitting the key
   * entirely throws client-side before any request is sent, same as the
   * server's own `hasOwnProperty` guard.
   *
   * @param {string} workspaceId
   * @param {string} userId
   * @param {{ recordScope: Record<string, Array<string>> | null }} options
   * @returns {Promise<{ workspaceId: string, userId: string, role: string, recordScope: Record<string, Array<string>>|null, scopeFields: Array<string> }>}
   */
  async updateWorkspaceMemberRecordScope (workspaceId, userId, options = {}) {
    if (!workspaceId || !userId) throw new Error('workspaceId and userId are required')
    if (!Object.prototype.hasOwnProperty.call(options, 'recordScope')) {
      throw new Error(
        'recordScope is required (an object of { scopeField: [values] }, or null to clear)'
      )
    }
    return this._call(
      'updateWorkspaceMemberRecordScope',
      `/workspaces/${workspaceId}/members/${userId}/record-scope`,
      { method: 'PATCH', body: { recordScope: options.recordScope } }
    )
  }

  // ==================== TEAM GRANTS (TeamWorkspaceAccess) ====================

  async grantWorkspaceTeamAccess (workspaceId, { teamId, role = 'guest' }) {
    if (!workspaceId || !teamId) throw new Error('workspaceId and teamId are required')
    if (!TEAM_GRANT_ROLES.includes(role)) {
      throw new Error(`Invalid role: ${role}. Must be one of: ${TEAM_GRANT_ROLES.join(', ')}`)
    }
    return this._call('grantWorkspaceTeamAccess', `/workspaces/${workspaceId}/team-access`, {
      method: 'POST',
      body: { teamId, role },
    })
  }

  async revokeWorkspaceTeamAccess (workspaceId, teamId) {
    if (!workspaceId || !teamId) throw new Error('workspaceId and teamId are required')
    return this._call(
      'revokeWorkspaceTeamAccess',
      `/workspaces/${workspaceId}/team-access/${teamId}`,
      { method: 'DELETE' },
    )
  }

  // ==================== BILLING + CREDITS ====================

  async getBilling (workspaceId) {
    if (!workspaceId) throw new Error('workspaceId is required')
    return this._call('getBilling', `/workspaces/${workspaceId}/billing`)
  }

  async getCreditBalance (workspaceId) {
    if (!workspaceId) throw new Error('workspaceId is required')
    return this._call('getCreditBalance', `/workspaces/${workspaceId}/credits/balance`)
  }

  async getCreditLedger (workspaceId, { limit, before, reason } = {}) {
    if (!workspaceId) throw new Error('workspaceId is required')
    const params = new URLSearchParams()
    if (limit) params.set('limit', String(limit))
    if (before) params.set('before', String(before))
    if (reason) params.set('reason', String(reason))
    const qs = params.toString() ? `?${params}` : ''
    return this._call('getCreditLedger', `/workspaces/${workspaceId}/credits/ledger${qs}`)
  }

  // CREDITS-CLAIM (tickets/sonnet.md "CREDITS-CLAIM client wiring") — the
  // one-time "claim 100 free credits" signup grant, for surfaces OTHER than
  // the signup form itself (which claims inline via `register({ claimCredits:
  // true })` and reads `data.creditsClaim` off the register response). This
  // pair backs the "existing signed-in free user who never claimed" surface
  // (billing/settings): GET reports eligibility without mutating, POST
  // performs the claim. Both idempotent server-side (CreditLedger.
  // idempotencyKey keyed on the user id) — safe to call GET then POST, and
  // safe to POST twice.
  //
  // GET resolves `{ claimed, claimableCredits }`.
  async getSignupClaimStatus (workspaceId) {
    if (!workspaceId) throw new Error('workspaceId is required')
    return this._call('getSignupClaimStatus', `/workspaces/${workspaceId}/credits/claim-signup`)
  }

  // POST resolves `{ claimed, alreadyClaimed, grantRemaining, topupRemaining,
  // total, scope }` — `claimed: true` on a fresh grant, `claimed: false,
  // alreadyClaimed: true` on a re-claim (never an error).
  async claimSignupCredits (workspaceId) {
    if (!workspaceId) throw new Error('workspaceId is required')
    return this._call(
      'claimSignupCredits',
      `/workspaces/${workspaceId}/credits/claim-signup`,
      { method: 'POST' },
    )
  }

  /**
   * Workspace credit-meter usage rollup. Mirrors
   * `GET /workspaces/:workspaceId/usage` (UsageController.workspaceSummary,
   * server PR #349). Server aggregates UsageMeterEvent → UsageRollup rows
   * by reason for the requested period (`day` | `month` | explicit
   * `from`/`to`). Returns totals per reason + ratedCredits + eventCount.
   * Workspace member access required server-side.
   *
   * @param {string} workspaceId
   * @param {{ period?: 'day'|'month', from?: string|Date, to?: string|Date, reason?: string }} [options]
   * @returns {Promise<object>}
   */
  async getWorkspaceUsage (workspaceId, { period, from, to, reason } = {}) {
    if (!workspaceId) throw new Error('workspaceId is required')
    const params = new URLSearchParams()
    if (period) params.set('period', String(period))
    if (from) params.set('from', from instanceof Date ? from.toISOString() : String(from))
    if (to) params.set('to', to instanceof Date ? to.toISOString() : String(to))
    if (reason) params.set('reason', String(reason))
    const qs = params.toString() ? `?${params}` : ''
    return this._call('getWorkspaceUsage', `/workspaces/${workspaceId}/usage${qs}`)
  }

  /**
   * Workspace credit-meter usage rollup grouped by ACTOR instead of by
   * reason — "who spent the credits, and what the system spent on its
   * own". Sibling of `getWorkspaceUsage` (same period/from/to window),
   * grouped on `CreditLedger.actorType`/`createdBy`/`systemCause`/
   * `machineLabel` (server `b99f86b0`, tickets/fable.md CREDITS-ATTR-1)
   * instead of `reason`.
   *
   * CONTRACT, not yet verified live (tickets/sonnet.md CREDITS-ATTR-2 owns
   * `GET /workspaces/:workspaceId/usage/by-actor` — the server route,
   * final field names, and per-member cap enforcement). This wrapper
   * defines the agreed shape from the CREDITS-ATTR-1 actor model so the
   * CREDITS-ATTR-3 attribution page (workspace `admin/usage.js`) has a
   * real named method to call today. Until CREDITS-ATTR-2 ships the
   * route, this 404s — callers MUST treat that as an empty/missing state,
   * never a hard error (see `_loadAll` in `admin/usage.js`, which already
   * falls back to `{ error }` for every call in its `Promise.all`).
   *
   * Expected response shape:
   *   {
   *     period, from, to,
   *     totalCredits: number,
   *     members:  [{ userId, name, email, avatar, credits, eventCount }],
   *     system:   [{ cause, credits, eventCount }],   // cause ∈ SYSTEM_CAUSES
   *     machines: [{ machineLabel, credits, eventCount }],
   *     unattributed: { credits, eventCount, before: ISODateString|null }
   *   }
   *
   * `unattributed` is pre-feature history (`actorType` absent on the
   * ledger row) — its own bucket, permanently un-attributable to any
   * member. Never fold it into `members` (as someone's 0) or `system`.
   *
   * @param {string} workspaceId
   * @param {{ period?: 'day'|'month', from?: string|Date, to?: string|Date }} [options]
   * @returns {Promise<object>}
   */
  async getWorkspaceUsageByActor (workspaceId, { period, from, to } = {}) {
    if (!workspaceId) throw new Error('workspaceId is required')
    const params = new URLSearchParams()
    if (period) params.set('period', String(period))
    if (from) params.set('from', from instanceof Date ? from.toISOString() : String(from))
    if (to) params.set('to', to instanceof Date ? to.toISOString() : String(to))
    const qs = params.toString() ? `?${params}` : ''
    return this._call('getWorkspaceUsageByActor', `/workspaces/${workspaceId}/usage/by-actor${qs}`)
  }

  /**
   * Start a Stripe Checkout session for a workspace credit top-up.
   * Mirrors POST /workspaces/:workspaceId/billing/topups/checkout
   * (WorkspaceController.createCreditTopupCheckout).
   *
   * Top-ups are FREEFORM: name an AMOUNT and the server derives the credits
   * at the flat retail rate. There are no packs — the fixed
   * 1,000/6,000/36,000 table was retired (server `475b2c6b`).
   *
   * `amountCents` is integer cents, minimum **2000** ($20). The floor and the
   * rate are also published on `GET /core/credits/rates`
   * (`topupMinCents`, `topupMaxCents`, `centsPerCredit`) — read them from
   * there rather than hardcoding, so a pricing change does not need an SDK
   * release.
   *
   * The client-side checks below are for INSTANT FEEDBACK ONLY. The server
   * re-validates and its 400 is the authority; never treat a passing local
   * check as permission to charge.
   *
   * Owner/admin only on the workspace.
   *
   * @param {string} workspaceId
   * @param {{ amountCents: number, successUrl?: string, cancelUrl?: string }} [options]
   * @returns {Promise<{ type: 'checkout_required', url: string, sessionId: string }>}
   */
  async createCreditTopupCheckout (workspaceId, { amountCents, successUrl, cancelUrl, credits } = {}) {
    if (!workspaceId) throw new Error('workspaceId is required')

    // Fail loudly on the retired `credits` argument instead of translating it.
    // Under the old pack table `credits: 6000` cost $100; mapping it onto the
    // flat rate would silently charge $120 for the same call. The server
    // rejects it too — this just turns a round-trip into an immediate,
    // actionable error.
    if (amountCents == null && credits != null) {
      throw new Error(
        'createCreditTopupCheckout: `credits` is no longer accepted — top-ups are freeform. ' +
        'Pass `amountCents` (integer cents, minimum 2000).'
      )
    }
    if (!Number.isInteger(Number(amountCents))) {
      throw new Error('createCreditTopupCheckout: `amountCents` must be an integer number of cents')
    }

    const body = { amountCents: Number(amountCents) }
    if (successUrl) body.successUrl = successUrl
    if (cancelUrl) body.cancelUrl = cancelUrl
    return this._call(
      'createCreditTopupCheckout',
      `/workspaces/${workspaceId}/billing/topups/checkout`,
      { method: 'POST', body }
    )
  }

  /**
   * Confirm a paid credit top-up from its return page. The success URL of
   * the checkout carries `?session_id=<cs_…>`; the server reads that session
   * from Stripe, checks it is a PAID top-up of THIS workspace, and grants the
   * credits exactly once (the Stripe webhook and this call share one
   * fulfilment — a repeat answers `alreadyApplied`). Owner/admin only.
   * Mirrors POST /workspaces/:workspaceId/billing/topups/confirm.
   *
   * @param {string} workspaceId
   * @param {string} sessionId - the Stripe checkout session id (`cs_…`)
   * @returns {Promise<{ applied: boolean, alreadyApplied: boolean, credits: number, balance: object }>}
   *   404 `topup_not_found` (not a top-up of this workspace), 409 `topup_not_paid`.
   */
  async confirmCreditTopup (workspaceId, sessionId) {
    if (!workspaceId) throw new Error('workspaceId is required')
    if (!sessionId) throw new Error('sessionId is required')
    return this._call(
      'confirmCreditTopup',
      `/workspaces/${workspaceId}/billing/topups/confirm`,
      { method: 'POST', body: { sessionId } }
    )
  }

  // ==================== SPEND CONTROLS ====================

  /** Auto-top-up is workspace-scoped. Setup requires explicit recurring-charge consent. */
  async getAutoTopup (workspaceId) {
    if (!workspaceId) throw new Error('workspaceId is required')
    return this._call('getAutoTopup', `/workspaces/${workspaceId}/billing/auto-topup`)
  }

  async setupAutoTopup (workspaceId, { thresholdCredits, amountCents, monthlyLimitCents, consent, returnUrl } = {}) {
    if (!workspaceId) throw new Error('workspaceId is required')
    return this._call('setupAutoTopup', `/workspaces/${workspaceId}/billing/auto-topup/setup`, {
      method: 'POST', body: { thresholdCredits, amountCents, monthlyLimitCents, consent, returnUrl }
    })
  }

  async pauseAutoTopup (workspaceId) {
    if (!workspaceId) throw new Error('workspaceId is required')
    return this._call('pauseAutoTopup', `/workspaces/${workspaceId}/billing/auto-topup/pause`, { method: 'POST' })
  }

  async refreshAutoTopup (workspaceId) {
    if (!workspaceId) throw new Error('workspaceId is required')
    return this._call('refreshAutoTopup', `/workspaces/${workspaceId}/billing/auto-topup/refresh`, { method: 'POST' })
  }

  async getSpendControls (workspaceId) {
    if (!workspaceId) throw new Error('workspaceId is required')
    return this._call('getSpendControls', `/workspaces/${workspaceId}/spend-controls`)
  }

  async updateSpendControls (workspaceId, controls) {
    if (!workspaceId) throw new Error('workspaceId is required')
    return this._call('updateSpendControls', `/workspaces/${workspaceId}/spend-controls`, {
      method: 'PATCH',
      body: controls,
    })
  }

  // ==================== CONFIG + SECRETS ====================

  /**
   * List public configuration for one workspace environment. Available to
   * every workspace member; values returned by this route are explicitly
   * classified as safe for frontend use.
   *
   * @param {string} workspaceId
   * @param {{ environment?: string, environmentKey?: string, envKey?: string, env?: string }} options
   * @returns {Promise<{ environment: string, config: Record<string, string> }>}
   */
  async getWorkspacePublicConfig (workspaceId, options = {}) {
    if (!workspaceId) throw new Error('workspaceId is required')
    const environment = workspaceEnvironment(options)
    if (!environment) throw new Error('environment is required')
    return this._call(
      'getWorkspacePublicConfig',
      `/workspaces/${encodeURIComponent(workspaceId)}/config/public${environmentQuery(environment)}`
    )
  }

  /**
   * PUBLIC (no sign-in): the workspace's PUBLISHED site config for one
   * environment — only the rows written with `isPublic: true`, key → value
   * (for example a site's other addresses, `BUSINESS_URL`). The read a
   * logged-out published site uses; it never attaches the SDK's session token
   * (a signed-in member on the site is an anonymous reader here too). The
   * server answers with `Cache-Control: public, max-age=60`.
   *
   * @param {string} workspaceId
   * @param {{ environment?: string, environmentKey?: string, envKey?: string, env?: string }} options
   * @returns {Promise<{ environment: string, config: Record<string, string> }>}
   */
  async getWorkspaceSiteConfig (workspaceId, options = {}) {
    if (!workspaceId) throw new Error('workspaceId is required')
    const environment = workspaceEnvironment(options)
    if (!environment) throw new Error('environment is required')
    return this._call(
      'getWorkspaceSiteConfig',
      `/workspaces/${encodeURIComponent(workspaceId)}/config/site${environmentQuery(environment)}`
    )
  }

  /**
   * Create or replace a public config value. The server restricts this to
   * workspace admins and owners and rejects secret-shaped public keys.
   *
   * @param {string} workspaceId
   * @param {{ environment?: string, environmentKey?: string, envKey?: string, env?: string, key: string, value: unknown, description?: string }} input
   * @returns {Promise<object>}
   */
  async upsertWorkspacePublicConfig (workspaceId, input = {}) {
    if (!workspaceId) throw new Error('workspaceId is required')
    if (!workspaceEnvironment(input)) throw new Error('environment is required')
    if (!input.key) throw new Error('key is required')
    if (input.value === undefined || input.value === null) throw new Error('value is required')
    return this._call(
      'upsertWorkspacePublicConfig',
      `/workspaces/${encodeURIComponent(workspaceId)}/config/public`,
      { method: 'POST', body: canonicalWorkspaceEnvironmentInput(input) }
    )
  }

  /**
   * Delete a public config value from one workspace environment.
   *
   * @param {string} workspaceId
   * @param {string} key
   * @param {{ environment?: string, environmentKey?: string, envKey?: string, env?: string }} options
   * @returns {Promise<{ deleted: boolean }>}
   */
  async deleteWorkspacePublicConfig (workspaceId, key, options = {}) {
    if (!workspaceId) throw new Error('workspaceId is required')
    if (!key) throw new Error('key is required')
    const environment = workspaceEnvironment(options)
    if (!environment) throw new Error('environment is required')
    return this._call(
      'deleteWorkspacePublicConfig',
      `/workspaces/${encodeURIComponent(workspaceId)}/config/public/${encodeURIComponent(key)}${environmentQuery(environment)}`,
      { method: 'DELETE' }
    )
  }

  /**
   * List private-secret metadata for an environment. This method never
   * returns plaintext values or provider references.
   *
   * @param {string} workspaceId
   * @param {{ environment?: string, environmentKey?: string, envKey?: string, env?: string }} options
   * @returns {Promise<{ environment: string, secrets: Array<object> }>}
   */
  async listWorkspaceSecrets (workspaceId, options = {}) {
    if (!workspaceId) throw new Error('workspaceId is required')
    const environment = workspaceEnvironment(options)
    if (!environment) throw new Error('environment is required')
    return this._call(
      'listWorkspaceSecrets',
      `/workspaces/${encodeURIComponent(workspaceId)}/secrets${environmentQuery(environment)}`
    )
  }

  /**
   * Create or rotate a write-only workspace secret. The response contains
   * metadata only; the supplied value is never readable through this SDK.
   *
   * @param {string} workspaceId
   * @param {{ environment?: string, environmentKey?: string, envKey?: string, env?: string, key: string, value: string, description?: string, allowedConsumers: Array<{ type: 'backend_service'|'integration_job'|'function'|'workspace_backend', id: string }> }} input
   * @returns {Promise<object>}
   */
  async upsertWorkspaceSecret (workspaceId, input = {}) {
    if (!workspaceId) throw new Error('workspaceId is required')
    if (!workspaceEnvironment(input)) throw new Error('environment is required')
    if (!input.key) throw new Error('key is required')
    if (input.value === undefined || input.value === null || input.value === '') {
      throw new Error('value is required')
    }
    if (!Array.isArray(input.allowedConsumers) || input.allowedConsumers.length === 0) {
      throw new Error('allowedConsumers are required')
    }
    return this._call(
      'upsertWorkspaceSecret',
      `/workspaces/${encodeURIComponent(workspaceId)}/secrets`,
      { method: 'POST', body: canonicalWorkspaceEnvironmentInput(input) }
    )
  }

  /**
   * Delete a private secret from one workspace environment.
   *
   * @param {string} workspaceId
   * @param {string} key
   * @param {{ environment?: string, environmentKey?: string, envKey?: string, env?: string }} options
   * @returns {Promise<{ deleted: boolean }>}
   */
  async deleteWorkspaceSecret (workspaceId, key, options = {}) {
    if (!workspaceId) throw new Error('workspaceId is required')
    if (!key) throw new Error('key is required')
    const environment = workspaceEnvironment(options)
    if (!environment) throw new Error('environment is required')
    return this._call(
      'deleteWorkspaceSecret',
      `/workspaces/${encodeURIComponent(workspaceId)}/secrets/${encodeURIComponent(key)}${environmentQuery(environment)}`,
      { method: 'DELETE' }
    )
  }

  // ==================== APP INTERDEPENDENCIES (Manifest v2.1) ====================
  // spec-app-dependencies.md §6 — distinct from the whole-array
  // `updateWorkspaceSettings({workspaceApps})` writer above: this is the
  // atomic, dependency-aware install/uninstall surface — transitive
  // resolution, all-or-nothing multi-install, and an uninstall guard that
  // blocks removing an app a `required` dependent still needs.

  /**
   * Resolve one app's full transitive dependency tree against this
   * workspace's currently-installed apps. Any workspace member may read —
   * informational, needed before a non-admin member even proposes an
   * install.
   *
   * @param {string} workspaceId
   * @param {string} appId - `owner/key` (or `owner--key`)
   * @returns {Promise<{ resolved: Array<{ id, requirement:'required'|'optional', kind:string[], provides:string[], reason:string, status:'installed'|'missing', transitive:boolean }>, cycles: Array<{ path: string[] }> }>}
   */
  async getWorkspaceAppDependencies (workspaceId, appId) {
    if (!workspaceId) throw new Error('workspaceId is required')
    if (!appId) throw new Error('appId is required')
    // `raw: true` — this controller returns `{success, resolved, cycles}`
    // flat (no `data` envelope), unlike most workspace routes, so the plain
    // `_call` `.data` unwrap would silently resolve to `undefined`.
    const response = await this._call(
      'getWorkspaceAppDependencies',
      `/workspaces/${workspaceId}/apps/${encodeURIComponent(appId)}/dependencies`,
      { method: 'GET', raw: true },
    )
    return { resolved: response.resolved || [], cycles: response.cycles || [] }
  }

  /**
   * Install an app plus an explicitly-approved set of sibling dependencies
   * in ONE atomic write — every requested app installs, or none do. The
   * server refuses the whole request (400 `missing_required_dependencies`)
   * if a `required` dependency is neither already installed nor included in
   * `alsoInstall`. A concurrent install of the same app(s) by another caller
   * returns 409 `apps_install_conflict`.
   *
   * @param {string} workspaceId
   * @param {{ appId: string, alsoInstall?: string[] }} args
   * @returns {Promise<{ installed: string[], alreadyInstalled: string[], workspaceApps: WorkspaceAppRef[] }>}
   *   `workspaceApps` — the stored list after the write; each new entry
   *   carries its server-derived `nav` fields.
   */
  async installWorkspaceApps (workspaceId, { appId, alsoInstall } = {}) {
    if (!workspaceId) throw new Error('workspaceId is required')
    if (!appId) throw new Error('appId is required')
    // Same flat-envelope note as getWorkspaceAppDependencies above — this
    // controller replies `{success, installed, alreadyInstalled,
    // workspaceApps}`, not `{success, data}`.
    const response = await this._call('installWorkspaceApps', `/workspaces/${workspaceId}/apps`, {
      method: 'POST',
      body: { appId, ...(alsoInstall ? { alsoInstall } : {}) },
      raw: true,
    })
    return {
      installed: response.installed || [],
      alreadyInstalled: response.alreadyInstalled || [],
      workspaceApps: response.workspaceApps || [],
    }
  }

  /**
   * Uninstall an app from a workspace. Returns 409 with a `dependents` list
   * (`{id, requirement}[]`) when an installed `required` dependent still
   * needs it — pass `force: true` to override (the UI must surface that
   * choice explicitly, never default to it).
   *
   * @param {string} workspaceId
   * @param {string} appId - `owner/key` (or `owner--key`)
   * @param {{ force?: boolean }} [options]
   * @returns {Promise<{ uninstalled: string, dependents: Array<{id,requirement}>, forced: boolean }>}
   */
  // A 409 `app_has_dependents` response is a THROWN Error here (`_request`
  // throws on any non-2xx status) — never a resolved `{ok:false}` value.
  // `err.status === 409` and `err.cause` carries the parsed body
  // (`{error, dependents, message}`), so a caller does:
  //   try { await sdk.removeWorkspaceApp(wsId, appId) }
  //   catch (err) { if (err.status === 409) showDependentsDialog(err.cause.dependents) }
  async removeWorkspaceApp (workspaceId, appId, { force } = {}) {
    if (!workspaceId) throw new Error('workspaceId is required')
    if (!appId) throw new Error('appId is required')
    const qs = force ? '?force=true' : ''
    const response = await this._call(
      'removeWorkspaceApp',
      `/workspaces/${workspaceId}/apps/${encodeURIComponent(appId)}${qs}`,
      { method: 'DELETE', raw: true },
    )
    return {
      uninstalled: response.uninstalled,
      dependents: response.dependents || [],
      forced: !!response.forced,
    }
  }

  // ==================== BUILT-APP CRM LEADS ====================
  // "CRM leads, opt-in per app" (Nika 2026-10-30): a built app's sign-up form
  // can send its entries to the workspace CRM as leads, only when the app's
  // owner turns it on. Owner / admin only (the server answers 403 otherwise).

  /**
   * Read a built app's "send sign-ups to CRM" setting.
   *
   * @param {string} workspaceId
   * @param {string} projectId - the built app's Project id
   * @returns {Promise<{ projectId: string, enabled: boolean, signupForms: Array<{ collection: string, fields: { name?: string, firstName?: string, lastName?: string, email?: string, phone?: string } }>, crmInstalled: boolean, active: boolean, reason: null|'no_signup_form'|'crm_not_installed'|'off', updatedAt: string|null }>}
   */
  async getBuiltAppCrmLeads (workspaceId, projectId) {
    if (!workspaceId) throw new Error('workspaceId is required')
    if (!projectId) throw new Error('projectId is required')
    return this._call(
      'getBuiltAppCrmLeads',
      `/workspaces/${workspaceId}/built-apps/${projectId}/crm-leads`,
      { method: 'GET' },
    )
  }

  /**
   * Turn a built app's "send sign-ups to CRM" on or off. Answers the same
   * view as getBuiltAppCrmLeads (`active` / `reason` say whether sign-ups
   * flow now).
   *
   * @param {string} workspaceId
   * @param {string} projectId - the built app's Project id
   * @param {{ enabled: boolean }} args
   */
  async setBuiltAppCrmLeads (workspaceId, projectId, { enabled } = {}) {
    if (!workspaceId) throw new Error('workspaceId is required')
    if (!projectId) throw new Error('projectId is required')
    if (typeof enabled !== 'boolean') throw new Error('enabled must be true or false')
    return this._call(
      'setBuiltAppCrmLeads',
      `/workspaces/${workspaceId}/built-apps/${projectId}/crm-leads`,
      { method: 'PATCH', body: { enabled } },
    )
  }

  // ==================== WORKSPACE PRESETS ====================
  // The server's preset registry (core/constants/industryPresets.js) — the
  // App Store "Workspace presets" row, the new-account wizard, Fly and the
  // landing all read it here. The server owns WHICH apps and setup a preset
  // gives; every surface owns how it NAMES the preset.

  /**
   * The Workspace Presets registry, in registry order (the featured ones
   * first). PUBLIC: the landing and Fly read it signed out, so no
   * Authorization header is attached.
   *
   * @returns {Promise<Array<{ key: string, apps: string[], suggested: string[],
   *   setup: { channels: Array<{ name: string, topic: string }>, folders: string[] },
   *   featured: boolean, order: number }>>}
   *   `apps` in install order (first = the primary app); `suggested` = apps
   *   to offer unticked; `setup` = what an apply creates besides apps.
   */
  async listWorkspacePresets () {
    const data = await this._call('listWorkspacePresets', '/presets')
    return Array.isArray(data?.presets) ? data.presets : []
  }

  /**
   * Apply a Workspace Preset to a workspace (owner/admin of it). Installs the
   * preset's apps − `exclude` + `include` (any catalog workspace app,
   * `owner/key`, at most 20 per list), then its setup (public chat channels +
   * root folders of Files) unless `setup: false`, and records
   * `workspace.settings.preset = { key, appliedAt, appliedBy, apps }`.
   * Idempotent: it only ADDS what is missing; a re-apply is "Add what is
   * missing". One app or setup item that fails is a line in the answer
   * (`failed`, `setup.*.failed` — show it with a retry), never a thrown call.
   *
   * Throws (the `_request` HTTP error: `err.status`, `err.cause` = the body)
   * on 403 (not an owner/admin — `err.cause.error` is
   * `forbidden_workspace_role` / `forbidden_workspace_member_required`), 404
   * (`unknown_preset`, or the workspace), 400 (`invalid_picks`,
   * `invalid_setup`).
   *
   * @param {string} workspaceId
   * @param {string} presetKey - a registry key (`virtual-assistance`, `real-estate`, …)
   * @param {{ include?: string[], exclude?: string[], setup?: boolean }} [options]
   * @returns {Promise<{ ok: boolean, preset: string, installed: string[], skipped: string[],
   *   failed: Array<{ appId: string, error: string, message: (string|null) }>,
   *   setup: { channels: { created: string[], existing: string[], failed: Array<{ name: string, error: string }> },
   *            folders: { created: string[], existing: string[], failed: Array<{ name: string, error: string }> } },
   *   workspacePreset: ({ key: string, appliedAt: string, appliedBy: (string|null), apps: string[] }|null) }>}
   *   `ok` — at least one of the apply's apps is present afterwards (or it
   *   asked for none); when `ok` is false nothing is recorded in
   *   `settings.preset` and `workspacePreset` is the earlier record, if any.
   *   `failed[].error` is `app_not_found` for an app this environment does
   *   not carry yet.
   */
  async applyWorkspacePreset (workspaceId, presetKey, { include, exclude, setup } = {}) {
    if (!workspaceId) throw new Error('workspaceId is required')
    if (!presetKey) throw new Error('presetKey is required')
    const body = {}
    if (include !== undefined) body.include = include
    if (exclude !== undefined) body.exclude = exclude
    if (setup !== undefined) body.setup = setup
    return this._call(
      'applyWorkspacePreset',
      `/workspaces/${workspaceId}/presets/${encodeURIComponent(presetKey)}/apply`,
      { method: 'POST', body }
    )
  }

  // ==================== BLUEPRINT + WORKSPACE SETUP ====================
  // The Fly Blueprint the server keeps for a workspace — owner/admin only,
  // never in workspace.settings — and the setup job that builds the
  // workspace from it with one status per step (server lane S1). Make it
  // real: saveWorkspaceBlueprint → startWorkspaceSetup → hand over; the
  // workspace polls getWorkspaceSetup and opens the first thread.

  /**
   * Keep the Blueprint of a workspace (owner/admin of it). The server checks
   * every key, list and text against its caps and bumps `rev` only when the
   * content changed: a re-sent identical Blueprint is `changed: false` and
   * starts nothing. No answer ever carries `summary` — `hasSummary` says
   * whether the store holds one (the setup moves it into the first thread).
   *
   * Throws (the `_request` HTTP error: `err.status`, `err.cause` = the body)
   * on 400 `invalid_blueprint` (`err.cause.path` names the field,
   * `err.cause.reason` is `unknown_key` · `bad_type` · `too_long` ·
   * `too_many` · `bad_value` · `bad_app_id` · `control_char` — never the
   * value), 403 (not an owner/admin), 409 `setup_running` (a setup run is
   * reading the Blueprint) or `blueprint_conflict` (a concurrent write — send
   * it again).
   *
   * @param {string} workspaceId
   * @param {object} blueprint - the Blueprint (`v: 1`, company, industry, apps,
   *   site, concepts, lang, theme, summary, preset, …)
   * @returns {Promise<{ blueprint: object, hasSummary: boolean, rev: number,
   *   updatedAt: (string|null), updatedBy: (string|null), changed: boolean }>}
   */
  async saveWorkspaceBlueprint (workspaceId, blueprint) {
    if (!workspaceId) throw new Error('workspaceId is required')
    if (!blueprint || typeof blueprint !== 'object' || Array.isArray(blueprint)) {
      throw new Error('blueprint must be an object')
    }
    return this._call(
      'saveWorkspaceBlueprint',
      `/workspaces/${workspaceId}/blueprint`,
      { method: 'PUT', body: blueprint }
    )
  }

  /**
   * The Blueprint the server keeps for a workspace (owner/admin of it), or
   * `null` before the first save. Never its `summary` (see `hasSummary`).
   *
   * @param {string} workspaceId
   * @returns {Promise<({ blueprint: object, hasSummary: boolean, rev: number,
   *   updatedAt: (string|null), updatedBy: (string|null) }|null)>}
   */
  async getWorkspaceBlueprint (workspaceId) {
    if (!workspaceId) throw new Error('workspaceId is required')
    return this._call(
      'getWorkspaceBlueprint',
      `/workspaces/${workspaceId}/blueprint`
    )
  }

  /**
   * Start the workspace setup from the kept Blueprint (owner/admin). The
   * server runs `name`, `language`, `theme`, `onboarding` and `thread` (the
   * first thread with the plan and summary notes — no AI turn, no charge)
   * BEFORE it answers, then the apps (one `app:<owner/key>` step each), the
   * preset and the website in the background. Idempotent: the same Blueprint
   * revision answers its job unchanged; `retry: true` runs the `failed`
   * steps of a finished job again.
   *
   * `from` is the way back: the page the setup was started from (an https
   * link on a platform host, or http on localhost). It is sent only when it
   * is a string. The server keeps its origin + pathname on the person's
   * onboarding record (`userPrefs.onboarding.from`) when this call starts a
   * fresh run that writes the record; a retry and an existing record ignore
   * it, and a bad value is dropped (never a 400).
   *
   * Throws (the `_request` HTTP error) on 400 `invalid_setup`, 403, 409
   * `no_blueprint` (save one first) or `setup_running` (a run of an older
   * Blueprint is still going).
   *
   * @param {string} workspaceId
   * @param {{ retry?: boolean, from?: string }} [options]
   * @returns {Promise<SetupStatus>} the job — see getWorkspaceSetup. `threadId`
   *   is set once the `thread` step is done.
   */
  async startWorkspaceSetup (workspaceId, { retry, from } = {}) {
    if (!workspaceId) throw new Error('workspaceId is required')
    const body = {}
    if (retry !== undefined) body.retry = retry
    if (typeof from === 'string') body.from = from
    return this._call(
      'startWorkspaceSetup',
      `/workspaces/${workspaceId}/setup`,
      { method: 'POST', body }
    )
  }

  /**
   * The setup job of a workspace (owner/admin), or `null` before the first
   * start. A run whose server process died (`stale: true`) is resumed by this
   * read once its lease has expired.
   *
   * @typedef {{ id: string, run: number, rev: number,
   *   status: ('running'|'done'|'failed'), reason?: string, stale: boolean,
   *   steps: Array<{ key: string, status: ('pending'|'running'|'done'|'skipped'|'failed'),
   *     at: (string|null), reason?: string, detail?: object }>,
   *   counts: { pending: number, running: number, done: number, skipped: number, failed: number },
   *   threadId: (string|null), projectId: (string|null),
   *   startedAt: (string|null), finishedAt: (string|null) }} SetupStatus
   *   `steps` in run order; a step's `reason` is a code (`app_not_found` for
   *   an app this environment does not carry yet, `free_cap_reached`, …).
   *
   * @param {string} workspaceId
   * @returns {Promise<(SetupStatus|null)>}
   */
  async getWorkspaceSetup (workspaceId) {
    if (!workspaceId) throw new Error('workspaceId is required')
    return this._call(
      'getWorkspaceSetup',
      `/workspaces/${workspaceId}/setup`
    )
  }

  /**
   * The price of a builder turn BEFORE it is sent (server CORE-EST, S1-API.md
   * "CORE-EST — build estimate"): the credits its first model step reserves,
   * what this workspace can spend, and whether the first-build waiver covers
   * it — so a client never guesses "enough". A member of the workspace.
   *
   * `body` is the body the builder turn will POST to
   * `/core/agents/workspaces/:id/conversations/:cid/messages` — `content`,
   * `context` (with `surface: 'add-app-builder'`), `modelMode`,
   * `targetAgentId`, `attachments` — plus `conversationId` when the thread
   * exists (absent: the first turn of a thread not created yet). It is sent
   * whole and unchanged, in the POST body only (never in the URL); the server
   * reads it the way the turn does, and never logs, stores or echoes it. No
   * model call, no write.
   *
   * Answer: `step` — `full` (what the first step reserves) and `min` (the
   * smallest balance the step still starts on: a capped answer); `build` —
   * null for now, with `basis: 'first-step-only'`; `balance`; `waived` and
   * `waiver` (`{ reason, threadId, projectId, expiresAt, capRemaining }` |
   * null); `allocationExceeded` (an org pool's monthly cap refuses the step);
   * `canStart` (the turn runs now) and `enough` (the build is likely paid
   * through).
   *
   * Throws (the `_request` HTTP error) on 400 `unknown_surface` (not a
   * builder turn), 401, 404 `workspace_not_found` (not a member) or a thread
   * the caller cannot use, 503 `NO_AI_PROVIDERS`.
   *
   * @param {string} workspaceId
   * @param {{ content: (string|Array), context: { surface: string },
   *   conversationId?: string, modelMode?: string, targetAgentId?: string,
   *   attachments?: Array }} body - the builder turn's body
   * @returns {Promise<{ surface: string, step: { full: number, min: number },
   *   build: null, basis: string, balance: number, waived: boolean,
   *   waiver: (object|null), allocationExceeded: boolean, canStart: boolean,
   *   enough: boolean }>}
   */
  async estimateBuild (workspaceId, body) {
    if (!workspaceId) throw new Error('workspaceId is required')
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new Error('body must be an object')
    }
    return this._call(
      'estimateBuild',
      `/workspaces/${workspaceId}/build-estimate`,
      { method: 'POST', body }
    )
  }

  // ==================== PERMISSIONS ====================

  /**
   * Return the caller's resolved workspace permissions — source-of-truth
   * for UI gating (edit/invite/billing/etc.). Open to any workspace
   * member.
   * @param {string} workspaceId
   */
  async getWorkspacePermissions (workspaceId) {
    if (!workspaceId) throw new Error('workspaceId is required')
    return this._call(
      'getWorkspacePermissions',
      `/workspaces/${workspaceId}/permissions`
    )
  }

  // ==================== WORKSPACE-SCOPED PROJECTS ====================

  /**
   * Create a project scoped to a workspace. Server aliases this to
   * `POST /projects` with the workspace FK pre-populated — owner is the
   * calling user, workspace is the path param.
   * @param {string} workspaceId
   * @param {object} projectData - same shape as `projectService.createProject`
   */
  async createWorkspaceProject (workspaceId, projectData) {
    if (!workspaceId) throw new Error('workspaceId is required')
    return this._call('createWorkspaceProject', `/workspaces/${workspaceId}/projects`, {
      method: 'POST',
      body: projectData,
    })
  }

  // ==================== INVITATIONS ====================
  //
  // Email-based invites scoped to a workspace. Owner/admin-gated for
  // create + revoke; listing returns only the caller's pending invites
  // for non-admin members. Accept is public (authenticated) — the token
  // carries the workspaceId + inviteId.

  /**
   * List pending workspace invitations. Owner/admin see all; regular
   * members see only their own.
   * @param {string} workspaceId
   */
  async listWorkspaceInvitations (workspaceId) {
    if (!workspaceId) throw new Error('workspaceId is required')
    return this._call(
      'listWorkspaceInvitations',
      `/workspaces/${workspaceId}/invitations`
    )
  }

  /**
   * Send a workspace invitation by email.
   * @param {string} workspaceId
   * @param {{email: string, role?: string, recipientName?: string, teams?: string[], message?: string, subject?: string}} args
   *   role defaults to 'editor'; `teams` (GA-W2.1) is an optional list of
   *   platform Team slugs or ids — resolved server-side against the
   *   workspace's OWN org and attached on accept; unknown entries reject
   *   the invite with `invalid_teams`. `message` (optional, plain text,
   *   multi-paragraph, any script, ≤ 4000 chars) shows as a labelled block
   *   "Message from <inviter>" below the fixed header that names the inviter
   *   and the workspace — a blank line starts a paragraph; `subject`
   *   (optional, one line, ≤ 120 chars) is the custom part of the subject:
   *   the server always appends " — <workspace> on Symbols". The server
   *   escapes both; a non-string or an over-cap value is a 400
   *   `invalid_input`. Owner/admin only (like any invite), rate-limited per
   *   user (60/h → 429).
   */
  async createWorkspaceInvitation (
    workspaceId,
    { email, role = 'editor', recipientName, teams, message, subject } = {}
  ) {
    if (!workspaceId) throw new Error('workspaceId is required')
    if (!email) throw new Error('email is required')
    return this._call(
      'createWorkspaceInvitation',
      `/workspaces/${workspaceId}/invitations`,
      {
        method: 'POST',
        body: {
          email,
          role,
          ...(recipientName ? { recipientName } : {}),
          ...(Array.isArray(teams) && teams.length ? { teams } : {}),
          ...(message ? { message } : {}),
          ...(subject ? { subject } : {})
        },
      }
    )
  }

  /**
   * Revoke a pending workspace invitation. 404 if already accepted or
   * revoked.
   * @param {string} workspaceId
   * @param {string} inviteId
   */
  async revokeWorkspaceInvitation (workspaceId, inviteId) {
    if (!workspaceId) throw new Error('workspaceId is required')
    if (!inviteId) throw new Error('inviteId is required')
    return this._call(
      'revokeWorkspaceInvitation',
      `/workspaces/${workspaceId}/invitations/${inviteId}/revoke`,
      { method: 'POST' }
    )
  }

  /**
   * Accept a workspace invitation. The signed token carries
   * workspaceId + inviteId + invited email — no path params. Idempotent:
   * double-click on the same invite returns 200 without creating
   * duplicate memberships.
   * @param {{token: string}} args
   */
  async acceptWorkspaceInvitation ({ token } = {}) {
    if (!token) throw new Error('token is required')
    return this._call(
      'acceptWorkspaceInvitation',
      '/workspaces/accept-invitation',
      { method: 'POST', body: { token } }
    )
  }

  /**
   * PUBLIC invitation preview by token (INVITE-JOIN-PAGE-PERSONALIZED-1)
   * — display data only, for the personalized join/signup pages, covering
   * ALL membership kinds (workspace / organization / team; the token
   * carries its own kind). Unauthenticated on the server by design; POST
   * so the token stays out of URLs and access logs.
   * @param {{token: string}} args
   * @returns {Promise<{kind: string, status: string, inviteeEmail: string,
   *   role: string, workspaceName?: string, orgName?: string,
   *   inviterName?: string}>}
   */
  async getInvitationPreview ({ token } = {}) {
    if (!token) throw new Error('token is required')
    return this._call(
      'getInvitationPreview',
      '/invitations/preview',
      { method: 'POST', body: { token } }
    )
  }
}
