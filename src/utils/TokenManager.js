import { logger } from './logger.js'
import { REQUEST_TIMEOUT, withinRequestLimit } from './requestLimit.js'

// A refresh that never REACHED the server says nothing about whether the
// session is still valid — it is a statement about the network, not about the
// credential. Distinguishing the two is essential: treating a transport blip as
// an auth rejection is what silently signed users out whenever the API bounced
// (a nodemon restart in dev, a rolling deploy in prod), which then surfaced
// downstream as "Couldn't switch to <org>" and as network errors in the AI chat.
// Mirrors BaseService's _isNetworkFailure so both layers classify identically.
const _NETWORK_RX = /failed to fetch|networkerror|load failed|network request failed/i
export const isNetworkFailure = (err) =>
  !!err &&
  (err.code === 'NETWORK_UNREACHABLE' ||
    err.code === REQUEST_TIMEOUT ||
    (err instanceof TypeError && _NETWORK_RX.test(err.message || '')) ||
    (err.name === 'TypeError' && _NETWORK_RX.test(err.message || '')))

// Decode a JWT payload WITHOUT verifying it (identity hint only — never an
// authorization decision). Returns null for anything that is not a JWT.
const _decodeJwtClaims = (token) => {
  if (!token || typeof token !== 'string') return null
  const parts = token.split('.')
  if (parts.length !== 3) return null
  try {
    let payload = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    while (payload.length % 4) payload += '='
    const json = typeof atob === 'function'
      ? atob(payload)
      : Buffer.from(payload, 'base64').toString('utf8')
    const claims = JSON.parse(json)
    return claims && typeof claims === 'object' ? claims : null
  } catch {
    return null
  }
}

// The user a Symbols token names: `userId` (server HS256 tokens), else `sub`.
const _jwtUser = (token) => {
  const c = _decodeJwtClaims(token)
  const id = c?.userId ?? c?.sub
  return id == null || id === '' ? null : String(id)
}

/**
 * TokenManager - Handles access and refresh token management
 * Provides persistence, automatic refresh, and token lifecycle management
 */
export class TokenManager {
  constructor (options = {}) {
    this.config = {
      storagePrefix: 'symbols_',
      storageType: (typeof window === 'undefined' || process.env.NODE_ENV === 'test' || process.env.NODE_ENV === 'testing') ? 'memory' : 'localStorage', // 'localStorage' | 'sessionStorage' | 'memory'
      refreshBuffer: 60 * 1000, // Refresh 1 minute before expiry
      maxRetries: 3,
      apiUrl: options.apiUrl || '/api',
      onTokenRefresh: options.onTokenRefresh || null,
      onTokenExpired: options.onTokenExpired || null,
      onTokenError: options.onTokenError || null,
      // SESSION REACQUIRER — see setSessionReacquirer below. null = none.
      reacquireSession: typeof options.reacquireSession === 'function' ? options.reacquireSession : null,
      // The wait the SDK hands the reacquirer (`opts.timeoutMs`): the bridge
      // answer is a FULL owner-shell boot in a hidden iframe, so the expiry
      // re-ask gets the cold-boot budget (8 s), not the helper's 4 s default.
      reacquireTimeoutMs: 8000,
      ...options
    }

    this.tokens = {
      accessToken: null,
      refreshToken: null,
      expiresAt: null,
      expiresIn: null
    }

    this.refreshPromise = null
    this._reacquirePromise = null
    this._reacquiredShortLived = false
    this.refreshTimeout = null
    this.retryCount = 0

    // SESSION EPOCH (R103 MED-1). clearTokens() bumps it. A refresh or a
    // session re-ask reads it before its request and DROPS an answer that
    // comes back after a bump: that answer belongs to a session that has
    // ended, and writing it back would put a live session in storage under a
    // UI that shows "signed out" (a reload would restore it).
    this._sessionEpoch = 0

    // The PER-TAB persona overlay (see the block comment on setPersonaToken).
    // Held separately from `this.tokens` so the admin's real session is never
    // overwritten, only shadowed.
    this._personaToken = null

    // An app-scoped session (adoptAccessToken source 'app') lives in this
    // tab's sessionStorage, never in localStorage: it ends with the tab and
    // is never shared with another tab of the origin.
    this._appSession = this._hasStoredAppSession()

    // Load tokens from storage on initialization
    this.loadTokens()
    this.loadPersonaToken()
  }

  _hasStoredAppSession () {
    try {
      const tab = this._tabStorage
      const keys = this.storageKeys
      return tab.getItem(keys.sessionSource) === 'app' && Boolean(tab.getItem(keys.accessToken))
    } catch {
      return false
    }
  }

  /**
   * Storage keys
   */
  get storageKeys () {
    return {
      accessToken: `${this.config.storagePrefix}access_token`,
      refreshToken: `${this.config.storagePrefix}refresh_token`,
      expiresAt: `${this.config.storagePrefix}expires_at`,
      expiresIn: `${this.config.storagePrefix}expires_in`,
      // WHO owns this session (review D1, 2026-10-09): 'own' = a sign-in on
      // this origin stored the refresh token (setTokens); 'bridge' = adopted
      // from the /_session-bridge peer (adoptAccessToken); 'app' = an
      // app-scoped "Sign in with Symbols" token (adoptAccessToken with
      // source 'app', kept in sessionStorage only). A consumer reads
      // an UNMARKED refresh token on its borrowing origin as a copy an older
      // bridge build handed over.
      sessionSource: `${this.config.storagePrefix}session_source`
    }
  }

  /**
   * Keys of the access-token COPY the cross-app bridge helper writes beside
   * the session (crossAppAuth.js DEFAULT_TOKEN_KEYS). Nothing here reads or
   * writes them, so they are not storageKeys; clearTokens() removes them.
   */
  get bridgeCopyKeys () {
    return [
      `${this.config.storagePrefix}bridge_access_token`,
      `${this.config.storagePrefix}bridge_expires_at`
    ]
  }

  /**
   * Storage key for the per-tab persona overlay. Deliberately NOT one of
   * `storageKeys` — nothing that walks that map may touch the overlay.
   */
  get personaStorageKey () {
    return `${this.config.storagePrefix}persona_access_token`
  }

  /**
   * The overlay's storage is ALWAYS sessionStorage when one exists, whatever
   * `config.storageType` says. That is the whole isolation guarantee, and it
   * must not be configurable away: sessionStorage is per-tab by construction,
   * so a persona started in one tab cannot reach the admin's other tabs.
   *
   * Falls back to the in-memory store (SSR, Node, opaque origins, storage
   * disabled) — where "per tab" is trivially satisfied by "per process".
   */
  get _tabStorage () {
    if (typeof window === 'undefined') return this._memoryStorage
    try {
      const storage = window.sessionStorage
      const testKey = `${this.config.storagePrefix}__tm_persona_test__`
      storage.setItem(testKey, '1')
      storage.removeItem(testKey)
      return storage
    } catch {
      return this._memoryStorage
    }
  }

  /**
   * Get storage instance based on configuration
   */
  get storage () {
    if (this._appSession) return this._tabStorage
    if (typeof window === 'undefined') {
      // Node.js environment - use memory storage
      return this._memoryStorage
    }

    // Guard against environments where accessing storage throws (e.g., opaque origins)
    const safeGetStorage = (provider) => {
      try {
        const storage = provider()
        // Try a simple set/remove cycle to ensure it is usable
        const testKey = `${this.config.storagePrefix}__tm_test__`
        storage.setItem(testKey, '1')
        storage.removeItem(testKey)
        return storage
      } catch {
        return null
      }
    }

    const localStorageInstance = safeGetStorage(() => window.localStorage)
    const sessionStorageInstance = safeGetStorage(() => window.sessionStorage)

    switch (this.config.storageType) {
      case 'sessionStorage':
        return sessionStorageInstance || this._memoryStorage
      case 'memory':
        return this._memoryStorage
      default:
        return localStorageInstance || this._memoryStorage
    }
  }

  /**
   * Memory storage fallback for server-side rendering
   */
  _memoryStorage = {
    _data: {},
    getItem: (key) => this._memoryStorage._data[key] || null,
    setItem: (key, value) => { this._memoryStorage._data[key] = value },
    removeItem: (key) => { delete this._memoryStorage._data[key] },
    clear: () => { this._memoryStorage._data = {} }
  }

  /**
   * Set tokens and persist to storage
   */
  setTokens (tokenData) {
    const {
      access_token: accessToken,
      refresh_token: refreshToken,
      expires_in: expiresIn,
      token_type: tokenType = 'Bearer'
    } = tokenData

    if (!accessToken) {
      throw new Error('Access token is required')
    }

    // A full sign-in replaces an app-scoped session: forget it first (its
    // sessionStorage keys), then store this one where sessions live.
    if (this._appSession) this._dropAppSession()

    // Calculate expiry time
    const now = Date.now()
    const expiresAt = expiresIn ? now + (expiresIn * 1000) : null

    // Update internal state
    this.tokens = {
      accessToken,
      refreshToken: refreshToken || this.tokens.refreshToken,
      expiresAt,
      expiresIn,
      tokenType
    }

    // Persist to storage
    this.saveTokens()
    // Every SDK sign-in (password, OAuth, signup, demo, magic link) and every
    // own rotation stores its tokens here: a refresh token is this origin's
    // own login (review D1).
    if (this.tokens.refreshToken) this._markSessionSource('own')

    // Schedule automatic refresh
    this.scheduleRefresh()

    // Trigger callback
    if (this.config.onTokenRefresh) {
      this.config.onTokenRefresh(this.tokens)
    }

    return this.tokens
  }

  /**
   * Get current access token — the persona overlay when one is active in
   * THIS tab, otherwise the admin's own token.
   *
   * Every outbound call resolves its credential through here (getAuthHeader
   * → getAccessToken), so overlaying at this single point is what makes a
   * persona cover the whole SDK surface rather than one route family.
   */
  getAccessToken () {
    return this._personaToken || this.tokens.accessToken
  }

  /**
   * Install a persona token over this tab's session.
   *
   * ── Why an overlay instead of setTokens() ──────────────────────────────
   * `setTokens()` writes `symbols_access_token` in localStorage — the admin's
   * OWN session key, shared by every tab on the origin. Adopting a persona
   * that way silently downgrades the admin's other tabs to the persona's
   * permissions, and the only way back is a token refresh that can fail.
   * The overlay instead SHADOWS the base token, per tab:
   *   - the admin's localStorage session is never written and never lost;
   *   - other tabs keep reading their own base token and stay admin;
   *   - exiting is a delete (clearPersonaToken), not a recovery operation
   *     that can leave the lens stuck on when the network is down.
   *
   * The overlay is STICKY until explicitly cleared — including when the
   * persona token expires. Silently falling back to the base token would
   * restore full admin power underneath a UI still showing the persona,
   * which is the exact "confident wrong answer" this feature exists to
   * prevent; an expired persona must 401 honestly instead.
   *
   * @param {string} token persona-claimed JWT from POST /core/persona/start
   * @returns {boolean} whether the overlay is now installed
   */
  setPersonaToken (token) {
    if (typeof token !== 'string' || !token) {
      logger.warn('[TokenManager] refusing to install an empty persona token')
      return false
    }
    this._personaToken = token
    try {
      this._tabStorage.setItem(this.personaStorageKey, token)
    } catch (error) {
      // In-memory overlay still holds for this page's lifetime; it just will
      // not survive a reload. Say so rather than reporting success.
      logger.warn('[TokenManager] persona overlay not persisted to sessionStorage:', error)
    }
    return true
  }

  /**
   * The active persona token for this tab, or null.
   */
  getPersonaToken () {
    return this._personaToken
  }

  /**
   * Whether this tab is currently viewing through a persona.
   */
  hasPersonaToken () {
    return !!this._personaToken
  }

  /**
   * Remove the overlay — the admin's own token becomes current again with no
   * refresh, no network call, and no chance of being left half-applied.
   */
  clearPersonaToken () {
    this._personaToken = null
    try {
      this._tabStorage.removeItem(this.personaStorageKey)
    } catch {
      /* locked storage — the in-memory overlay is already gone */
    }
  }

  /**
   * Restore this tab's overlay at boot. sessionStorage survives a reload of
   * its own tab, so a persona stays in force across F5 — matching the
   * server-side session, which outlives the page.
   */
  loadPersonaToken () {
    try {
      const stored = this._tabStorage.getItem(this.personaStorageKey)
      this._personaToken = typeof stored === 'string' && stored ? stored : null
    } catch {
      this._personaToken = null
    }
  }

  /**
   * SESSION REACQUIRER — how a session that holds NO refresh token of its own
   * gets a new access token.
   *
   * Refresh tokens are single-use: every /core/auth/refresh retires the token
   * it was sent. An origin that received its session from a SIBLING origin
   * (the workspace `/_session-bridge` iframe handoff: shell <-> canvas) used
   * to receive a copy of the sibling's refresh token too. Two origins then
   * held one single-use token; whichever refreshed second sent a retired
   * token, got 401 REVOKED, and was signed out — about once per access-token
   * lifetime for every user of both apps.
   *
   * The handoff now carries the ACCESS token only. The origin that owns the
   * login keeps the refresh token and is the only one that refreshes. A peer
   * origin registers a reacquirer here: an async function that asks the
   * owner again and resolves `{ access_token, expires_at }` (`expires_at` in
   * epoch ms; `expires_in` seconds is accepted too) or null.
   *
   * The reacquirer runs ONLY in ensureValidToken when the access token is
   * expired and there is NO refresh token — an access-only session adopted
   * from the owner — instead of clearing that session.
   *
   * It is called with `{ timeoutMs, onNoSession }`: `timeoutMs` is how long it
   * may wait for the owner (config.reacquireTimeoutMs, 8 s — a bridge answer
   * is a full shell boot in a hidden iframe); `onNoSession()` is how it reports
   * the owner's DEFINITE "no session here". Resolving null without calling
   * onNoSession means NO ANSWER (a timeout, an error): a token that still
   * lives is kept and the next call asks again; only a REAL expiry or a
   * definite "no session" signs this origin out (once — a signed-out manager
   * never asks again). While the token still lives (inside the refresh
   * buffer) the ask runs in the background and no request waits on it; only
   * a really-expired token makes the call wait (up to timeoutMs). A
   * reacquirer that ignores the argument still works.
   *
   * It never runs for a session that holds its own refresh token: that
   * session OWNS the login. When the server refuses its refresh token on
   * purpose (revoked, suspended, sign-out-everywhere) it signs out; it must
   * never borrow a peer's access token (review M2, 2026-10-09). It never runs
   * for a signed-out manager (no access token at all), and a refresh is never
   * sent without a refresh token.
   *
   * @param {Function|null} fn
   */
  setSessionReacquirer (fn) {
    this.config.reacquireSession = typeof fn === 'function' ? fn : null
  }

  hasSessionReacquirer () {
    return typeof this.config.reacquireSession === 'function'
  }

  /**
   * Run the reacquirer once (concurrent callers share one call) and adopt
   * what it returns. Resolves the new access token, or null.
   */
  async reacquireSession () {
    return (await this._reacquire()).token
  }

  // A re-ask that holds no request: one in flight at a time (concurrent
  // callers share it). An answer is adopted as usual; NO answer keeps the
  // token (the next call asks again); the owner's definite "no session" ends
  // THIS borrowed session — unless it changed meanwhile (a new token, an own
  // login).
  _reacquireInBackground () {
    if (this._reacquirePromise) return
    const asked = this.tokens.accessToken
    this._reacquire()
      .then(({ token, noSession }) => {
        if (token || !noSession) return
        if (this.tokens.accessToken !== asked || this.hasRefreshToken()) return
        this.clearTokens()
        if (this.config.onTokenExpired) this.config.onTokenExpired()
      })
      .catch((error) => {
        logger.warn('[TokenManager] background session re-ask failed:', error?.message || error)
      })
  }

  // The re-ask with the owner's verdict: `{ token, noSession }`. `noSession`
  // is true only when the reacquirer reported a DEFINITE "no session here"
  // (opts.onNoSession); a timeout, an error or an unusable answer is no
  // verdict at all (token null, noSession false).
  async _reacquire () {
    if (!this.hasSessionReacquirer()) return { token: null, noSession: false }
    if (this._reacquirePromise) return this._reacquirePromise
    this._reacquirePromise = (async () => {
      const epoch = this._sessionEpoch
      let noSession = false
      let data = null
      try {
        data = await this.config.reacquireSession({
          timeoutMs: this.config.reacquireTimeoutMs,
          onNoSession: () => {
            noSession = true
          }
        })
      } catch (error) {
        logger.warn('[TokenManager] session reacquirer failed:', error?.message || error)
        return { token: null, noSession: noSession && epoch === this._sessionEpoch }
      }
      // Cleared while the owner was asked: the answer (a token or a "no
      // session" verdict) is for a session that has ended. Adopt nothing.
      if (epoch !== this._sessionEpoch) {
        this._dropStaleAnswer('session re-ask')
        return { token: null, noSession: false }
      }
      if (!this.adoptAccessToken(data)) return { token: null, noSession }
      this._reacquiredToken = this.tokens.accessToken
      // A handover that ARRIVED inside the refresh buffer (the owner's own
      // token is about to run out too) is asked for once — see the D2
      // back-off in ensureValidToken. A long-lived one is asked for again
      // when IT enters the buffer, while it still lives.
      this._reacquiredShortLived = !this.isAccessTokenValid()
      return { token: this.getAccessToken(), noSession: false }
    })()
    try {
      return await this._reacquirePromise
    } finally {
      this._reacquirePromise = null
    }
  }

  /**
   * Adopt an access-only session (no refresh token). Any refresh token this
   * manager held is DROPPED, in memory and in storage: a session handed over
   * by another origin must never be refreshed from here. Returns false (and
   * changes nothing) for a missing or already-expired token.
   */
  adoptAccessToken (data, { source = 'bridge' } = {}) {
    const accessToken = data?.access_token || data?.accessToken
    if (!accessToken || typeof accessToken !== 'string') return false
    const now = Date.now()
    let expiresAt = Number(data.expires_at ?? data.expiresAt) || null
    if (!expiresAt && Number(data.expires_in)) expiresAt = now + Number(data.expires_in) * 1000
    if (expiresAt && expiresAt <= now) return false

    if (source === 'app') {
      // An app-scoped token: wipe any session this origin kept in its
      // shared storage (no full account session stays beside it), then keep
      // this one in the tab's sessionStorage only.
      if (!this._appSession) {
        try {
          const shared = this.storage
          Object.values(this.storageKeys).forEach((key) => shared.removeItem(key))
        } catch (_) {
          /* locked storage */
        }
      }
      this._appSession = true
    } else if (this._appSession) {
      this._dropAppSession()
    }

    this.tokens = {
      accessToken,
      refreshToken: null,
      expiresAt,
      expiresIn: expiresAt ? Math.max(0, Math.floor((expiresAt - now) / 1000)) : null,
      tokenType: 'Bearer'
    }
    this.saveTokens()
    try {
      const { storage } = this
      const keys = this.storageKeys
      storage.removeItem(keys.refreshToken)
      if (!expiresAt) {
        storage.removeItem(keys.expiresAt)
        storage.removeItem(keys.expiresIn)
      }
    } catch (_) {
      /* locked storage — memory already holds the access-only session */
    }
    this._markSessionSource(source === 'app' ? 'app' : 'bridge')
    // Clears any pending refresh timer; schedules none (no refresh token).
    this.scheduleRefresh()
    this.retryCount = 0
    if (this.config.onTokenRefresh) {
      this.config.onTokenRefresh(this.tokens)
    }
    return true
  }

  /** Forget an app-scoped session (its tab keys); storage is shared again. */
  _dropAppSession () {
    try {
      const tab = this._tabStorage
      Object.values(this.storageKeys).forEach((key) => tab.removeItem(key))
    } catch (_) {
      /* locked storage */
    }
    this._appSession = false
  }

  /** 'own' | 'bridge' | 'app' | null — who owns this session (storageKeys). */
  getSessionSource () {
    try {
      return this.storage.getItem(this.storageKeys.sessionSource) || null
    } catch {
      return null
    }
  }

  /** True while this tab holds an app-scoped "Sign in with Symbols" session. */
  isAppSession () {
    return Boolean(this._appSession && this.tokens.accessToken)
  }

  _markSessionSource (source) {
    try {
      this.storage.setItem(this.storageKeys.sessionSource, source)
    } catch (_) {
      /* locked storage — the mark is advisory */
    }
  }

  /**
   * Get current refresh token
   */
  getRefreshToken () {
    return this.tokens.refreshToken
  }

  /**
   * True when this origin's session was BORROWED through the session bridge
   * (`<prefix>session_source === 'bridge'`, written by the workspace bridge
   * requester). Such a session is access-only: a refresh token found in its
   * storage belongs to someone else (a kept-aside copy) and must never be
   * sent — logout reads this before handing a refresh token to the server.
   */
  isBorrowedSession () {
    try {
      const source = this.storage.getItem(this.storageKeys.sessionSource)
      return source === 'bridge' || source === 'app'
    } catch {
      return false
    }
  }

  /**
   * Get authorization header value
   */
  getAuthHeader () {
    const token = this.getAccessToken()
    if (!token) {return null}

    return `${this.tokens.tokenType || 'Bearer'} ${token}`
  }

  /**
   * Decode `exp` (seconds since epoch) from a JWT access token without
   * verifying the signature. Returns null when the token is not a JWT or
   * the payload can't be parsed. Used as a fallback when `expiresAt` was
   * never persisted alongside the token — e.g. an external auth flow
   * dropped `symbols_access_token` into localStorage directly, or a stale
   * session lingers from a previous build.
   */
  _decodeJwtExpMs () {
    const token = this.tokens.accessToken
    if (!token || typeof token !== 'string') return null
    const parts = token.split('.')
    if (parts.length !== 3) return null
    try {
      let payload = parts[1].replace(/-/g, '+').replace(/_/g, '/')
      while (payload.length % 4) payload += '='
      const json = typeof atob === 'function'
        ? atob(payload)
        : Buffer.from(payload, 'base64').toString('utf8')
      const claims = JSON.parse(json)
      const exp = typeof claims?.exp === 'number' ? claims.exp : null
      return exp != null ? exp * 1000 : null
    } catch {
      return null
    }
  }

  /**
   * Resolve the effective access-token expiry in ms. Prefers the stored
   * `expiresAt` (set via setTokens from `expires_in`); falls back to the
   * JWT `exp` claim when stored expiry is missing. Returns null when no
   * expiry info is available from either source.
   */
  _resolveAccessTokenExpiryMs () {
    if (this.tokens.expiresAt) return this.tokens.expiresAt
    return this._decodeJwtExpMs()
  }

  /**
   * Check if access token is valid and not expired
   */
  isAccessTokenValid () {
    if (!this.tokens.accessToken) {return false}
    const expiresAt = this._resolveAccessTokenExpiryMs()
    if (!expiresAt) {return true} // No expiry info anywhere, assume valid

    const now = Date.now()
    const isValid = now < (expiresAt - this.config.refreshBuffer)

    if (!isValid) {
      logger.log('[TokenManager] Access token is expired or near expiry:', {
        now: new Date(now).toISOString(),
        expiresAt: new Date(expiresAt).toISOString(),
        refreshBuffer: this.config.refreshBuffer
      })
    }

    return isValid
  }

  /**
   * Check if access token exists and is not expired (without refresh buffer)
   */
  isAccessTokenActuallyValid () {
    if (!this.tokens.accessToken) {return false}
    const expiresAt = this._resolveAccessTokenExpiryMs()
    if (!expiresAt) {return true} // No expiry info anywhere, assume valid

    const now = Date.now()
    return now < expiresAt
  }

  /**
   * Check if tokens exist (regardless of expiry)
   */
  hasTokens () {
    return Boolean(this.tokens.accessToken)
  }

  /**
   * Check if refresh token exists
   */
  hasRefreshToken () {
    return Boolean(this.tokens.refreshToken)
  }

  /**
   * Automatically refresh tokens if needed
   */
  async ensureValidToken () {
    // If no tokens, return null
    if (!this.hasTokens()) {
      return null
    }

    // If token is still valid, return it
    if (this.isAccessTokenValid()) {
      return this.getAccessToken()
    }

    // No refresh token: an access-only session (see setSessionReacquirer).
    // Ask the owner again before giving up; never send a refresh without a
    // refresh token.
    if (!this.hasRefreshToken()) {
      // BACK-OFF (review D2): a handover with less than refreshBuffer left
      // reads as "expired" at once. Ask ONCE per token; then keep using it
      // until it has really expired, instead of one bridge load per call.
      // Only a handover that ARRIVED short-lived: a long-lived one is asked
      // for again when it enters the buffer, while it still lives.
      if (
        this._reacquiredToken &&
        this._reacquiredToken === this.tokens.accessToken &&
        this._reacquiredShortLived &&
        this.isAccessTokenActuallyValid()
      ) {
        return this.getAccessToken()
      }
      if (this.hasSessionReacquirer()) {
        // NO ANSWER is not a sign-out (2026-10-19, live on canvas.dev: the
        // bridge — a full shell boot in a hidden iframe — missed its budget
        // and this branch cleared a token with up to 60 s of life, so the
        // next call went out with no bearer). A token that still lives goes
        // out NOW and the owner is asked in the BACKGROUND — a request never
        // waits on a bridge load while its token works; a failed ask keeps
        // the token and the next authenticated call asks again. Only a token
        // that has REALLY expired waits for the owner here; the owner's
        // definite "no session" signs out either way (once).
        if (this.isAccessTokenActuallyValid()) {
          this._reacquireInBackground()
          return this.getAccessToken()
        }
        const epoch = this._sessionEpoch
        const { token } = await this._reacquire()
        if (token) return token
        // Cleared while the owner was asked: that session has ended already,
        // and whatever holds the tokens now is not this call's to clear.
        if (epoch !== this._sessionEpoch) return this.getAccessToken()
      }
      this.clearTokens()
      if (this.config.onTokenExpired) {
        this.config.onTokenExpired()
      }
      return null
    }

    // Attempt to refresh token
    try {
      await this.refreshTokens()
      return this.getAccessToken()
    } catch (error) {
      // A refresh that never reached the server is NOT proof the session ended.
      // Clearing here on a transport failure is what signed users out every time
      // the API bounced: the dev server restarts under nodemon, this refresh
      // fires mid-restart, `fetch` throws `TypeError: Failed to fetch`, and the
      // whole session was destroyed — surfacing downstream as "Couldn't switch
      // to <org>" and as network errors in the AI chat. Keep the credentials and
      // rethrow so the caller can retry once the API is reachable again.
      if (isNetworkFailure(error)) {
        logger.warn('[TokenManager] refresh unreachable — keeping session for retry')
        throw error
      }
      // The server refused this session's OWN refresh token: sign out. Never
      // reacquire here — an owner must not borrow a peer's token (review M2).
      this.clearTokens()
      if (this.config.onTokenError) {
        this.config.onTokenError(error)
      }
      throw error
    }
  }

  /**
   * Refresh access token using refresh token
   */
  async refreshTokens () {
    // Prevent multiple simultaneous refresh requests
    if (this.refreshPromise) {
      return this.refreshPromise
    }

    if (!this.hasRefreshToken()) {
      throw new Error('No refresh token available')
    }

    if (this.retryCount >= this.config.maxRetries) {
      throw new Error('Max refresh retries exceeded')
    }

    this.refreshPromise = this._performRefresh()

    try {
      const result = await this.refreshPromise
      this.retryCount = 0 // Reset retry count on success
      return result
    } catch (error) {
      // Only a genuine rejection counts toward the lockout. Counting transport
      // failures meant three API restarts permanently tripped 'Max refresh
      // retries exceeded' for the rest of the session, with no way back short
      // of a full re-login.
      if (!isNetworkFailure(error)) this.retryCount++
      throw error
    } finally {
      this.refreshPromise = null
    }
  }

  /**
   * Perform the actual token refresh request.
   *
   * CROSS-TAB ROTATION (2026-09-02 — the /login?next renderer-OOM loop):
   * refresh tokens are SINGLE-USE. Two tabs of one origin each hold a copy;
   * whichever rotates first invalidates the other's. The loser used to send
   * its stale copy, read the server's refusal as "session dead", clear the
   * SHARED storage (killing the winner's persisted session too) and bounce
   * to /login — where the winner's re-written tokens forwarded it straight
   * back: the ping-pong that OOM-crashed the renderer (four Crashpad dumps,
   * 2026-09-01/02; workspace 3ade58b39 carries the guard-side breaker).
   * Three layers close the race itself:
   *   1. a Web-Locks mutex serializes rotation across the origin's tabs;
   *   2. after acquiring the lock, storage is re-read — a rotation that
   *      happened while waiting ends this refresh with ZERO network;
   *   3. if the server still refuses AND storage now holds a DIFFERENT
   *      refresh token than the one sent, the race was lost mid-flight:
   *      adopt the winner's tokens and retry once instead of clearing a
   *      healthy session.
   * Node/tests (no navigator.locks) keep the direct path; the persona
   * overlay lives in `_personaToken`, never in `this.tokens`, so base-token
   * adoption cannot disturb it.
   */
  async _performRefresh () {
    // The session this refresh is for (R103 MED-1): read BEFORE the lock, so
    // a clear while it waits ends it with zero network.
    const epoch = this._sessionEpoch
    const run = () => this._performRefreshExclusive(epoch)
    const hasLocks = typeof navigator !== 'undefined' &&
      navigator.locks && typeof navigator.locks.request === 'function'
    return hasLocks
      ? navigator.locks.request('symbols_token_rotation', run)
      : run()
  }

  async _performRefreshExclusive (epoch = this._sessionEpoch) {
    // Cleared while this refresh waited on the lock: nothing to refresh.
    if (epoch !== this._sessionEpoch) return this._dropStaleAnswer('refresh')
    // Layer 2 — another tab may have rotated while we waited on the lock.
    if (this._adoptStoredTokens() && this.isAccessTokenValid()) {
      return this.tokens
    }
    const sent = this.getRefreshToken()
    try {
      return await this._rotateWith(sent, epoch)
    } catch (error) {
      // Cleared while the request was out: this failure belongs to the ended
      // session. Never rotate again with whatever storage holds now.
      if (epoch !== this._sessionEpoch) return this._dropStaleAnswer('refresh')
      // Layer 3 — refute-then-recheck. A transport failure says nothing
      // about the token, so it keeps the existing keep-and-rethrow path.
      if (isNetworkFailure(error)) throw error
      const changed = this._adoptStoredTokens()
      const current = this.getRefreshToken()
      if (changed && current && current !== sent) {
        logger.warn('[TokenManager] refresh lost a cross-tab rotation race — adopting the winner\'s tokens')
        if (this.isAccessTokenValid()) return this.tokens
        return this._rotateWith(current, epoch)
      }
      throw error
    }
  }

  // `epoch`: the session this rotation is for. An answer that comes back
  // after clearTokens() bumped it — a new pair OR a refusal — is dropped: no
  // write-back of an ended session, and no clear of a session signed in
  // since (R103 MED-1).
  //
  // Under the time limit of a request: every call waits for the refresh, and
  // the lock holds the other tabs too, so one that never ends stops them all.
  _rotateWith (refreshToken, epoch = this._sessionEpoch) {
    return withinRequestLimit({ method: 'POST' }, ({ signal }) =>
      this._sendRotation(refreshToken, epoch, signal))
  }

  async _sendRotation (refreshToken, epoch, signal) {
    const response = await fetch(`${this.config.apiUrl}/core/auth/refresh`, {
      method: 'POST',
      signal,
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ refreshToken })
    })
    if (epoch !== this._sessionEpoch) return this._dropStaleAnswer('refresh')

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}))
      if (epoch !== this._sessionEpoch) return this._dropStaleAnswer('refresh')
      // Carry the server's verdict (status + reason, e.g. 401 'revoked') so a
      // caller can tell a refused session from any other failure.
      const refused = new Error(errorData.message || `Token refresh failed: ${response.status}`)
      refused.status = response.status
      if (errorData.reason) refused.reason = errorData.reason
      if (errorData.code) refused.code = errorData.code
      throw refused
    }

    const responseData = await response.json()
    if (epoch !== this._sessionEpoch) return this._dropStaleAnswer('refresh')

    // Handle new response format: responseData.data.tokens
    if (responseData.success && responseData.data && responseData.data.tokens) {
      const { tokens } = responseData.data
      const tokenData = {
        access_token: tokens.accessToken,
        refresh_token: tokens.refreshToken,
        expires_in: tokens.accessTokenExp?.expiresIn,
        token_type: 'Bearer'
      }
      return this.setTokens(tokenData)
    }
      // Fallback to old format for backward compatibility
      return this.setTokens(responseData)

  }

  // An answer for a session that clearTokens() ended while the request was
  // out (R103 MED-1): write nothing, clear nothing, and answer the CURRENT
  // tokens (none, or a session signed in since).
  _dropStaleAnswer (kind) {
    logger.warn(`[TokenManager] ${kind} answered after the session was cleared; answer dropped`)
    return this.tokens
  }

  /**
   * Re-read the base tokens from the shared storage and adopt any values
   * another tab wrote since our last read. Returns true when memory changed.
   * Memory-mode storage is process-local (the same object this instance
   * writes), so this is a no-op there by construction and tests stay
   * deterministic. Never touches the per-tab persona overlay.
   */
  _adoptStoredTokens () {
    try {
      const { storage } = this
      const keys = this.storageKeys
      const accessToken = storage.getItem(keys.accessToken)
      const refreshToken = storage.getItem(keys.refreshToken)
      if (!accessToken && !refreshToken) return false
      const changed = accessToken !== this.tokens.accessToken ||
        refreshToken !== this.tokens.refreshToken
      if (!changed) return false
      const expiresAt = storage.getItem(keys.expiresAt)
      const expiresIn = storage.getItem(keys.expiresIn)
      this.tokens = {
        accessToken,
        refreshToken,
        expiresAt: expiresAt ? parseInt(expiresAt, 10) : null,
        expiresIn: expiresIn ? parseInt(expiresIn, 10) : null,
        tokenType: 'Bearer'
      }
      this.scheduleRefresh()
      return true
    } catch (_) {
      return false
    }
  }

  /**
   * Adopt the shared storage's tokens ONLY when they belong to the same user
   * as this instance's memory — another tab rotated OUR session (R1 -> R2).
   * If another tab signed in as a DIFFERENT user, or either side's identity
   * cannot be read (not a JWT), nothing is adopted: a sign-out here must
   * never revoke someone else's session. Requires both a stored access and
   * a stored refresh token. Returns true when memory changed.
   */
  adoptStoredTokensIfSameUser () {
    try {
      const mine = _jwtUser(this.tokens.refreshToken) || _jwtUser(this.tokens.accessToken)
      if (!mine) return false
      const { storage } = this
      const keys = this.storageKeys
      const storedRefresh = storage.getItem(keys.refreshToken)
      const storedAccess = storage.getItem(keys.accessToken)
      if (!storedRefresh || !storedAccess) return false
      if (_jwtUser(storedRefresh) !== mine || _jwtUser(storedAccess) !== mine) return false
      return this._adoptStoredTokens()
    } catch (_) {
      return false
    }
  }

  /**
   * Schedule automatic token refresh
   */
  scheduleRefresh () {
    // Clear existing timeout
    if (this.refreshTimeout) {
      clearTimeout(this.refreshTimeout)
      this.refreshTimeout = null
    }

    // Don't schedule if no expiry info or no refresh token
    if (!this.tokens.expiresAt || !this.hasRefreshToken()) {
      return
    }

    const now = Date.now()
    const refreshTime = this.tokens.expiresAt - this.config.refreshBuffer
    const delay = Math.max(0, refreshTime - now)

    this.refreshTimeout = setTimeout(async () => {
      try {
        await this.refreshTokens()
      } catch (error) {
        logger.error('Automatic token refresh failed:', error)
        if (this.config.onTokenError) {
          this.config.onTokenError(error)
        }
      }
    }, delay)
  }

  /**
   * Save tokens to storage
   */
  saveTokens () {
    try {
      const {storage} = this
      const keys = this.storageKeys

      if (this.tokens.accessToken) {
        storage.setItem(keys.accessToken, this.tokens.accessToken)
      }

      if (this.tokens.refreshToken) {
        storage.setItem(keys.refreshToken, this.tokens.refreshToken)
      }

      if (this.tokens.expiresAt) {
        storage.setItem(keys.expiresAt, this.tokens.expiresAt.toString())
      }

      if (this.tokens.expiresIn) {
        storage.setItem(keys.expiresIn, this.tokens.expiresIn.toString())
      }

    } catch (error) {
      logger.error('[TokenManager] Error saving tokens to storage:', error)
      // Don't throw here as it would break the token setting flow
      // but log the error for debugging
    }
  }

  /**
   * Load tokens from storage
   */
  loadTokens () {
    try {
      const {storage} = this
      const keys = this.storageKeys

      const accessToken = storage.getItem(keys.accessToken)
      const refreshToken = storage.getItem(keys.refreshToken)
      const expiresAt = storage.getItem(keys.expiresAt)
      const expiresIn = storage.getItem(keys.expiresIn)

      if (accessToken) {
        this.tokens = {
          accessToken,
          refreshToken,
          expiresAt: expiresAt ? parseInt(expiresAt, 10) : null,
          expiresIn: expiresIn ? parseInt(expiresIn, 10) : null,
          tokenType: 'Bearer'
        }

        // Schedule refresh for loaded tokens
        this.scheduleRefresh()
      }
    } catch (error) {
      logger.error('[TokenManager] Error loading tokens from storage:', error)
      this.tokens = {
        accessToken: null,
        refreshToken: null,
        expiresAt: null,
        expiresIn: null
      }
    }
  }

  /**
   * Clear all tokens
   */
  clearTokens () {
    // A refresh or re-ask still out is for the session ending here: its
    // answer is dropped when it comes back (R103 MED-1).
    this._sessionEpoch++

    // Clear memory
    this.tokens = {
      accessToken: null,
      refreshToken: null,
      expiresAt: null,
      expiresIn: null
    }

    // A sign-out drops the persona with the session it was layered over —
    // leaving the overlay behind would present a persona token as the only
    // credential of a signed-out tab.
    this.clearPersonaToken()

    // Clear storage
    const {storage} = this
    const keys = this.storageKeys

    Object.values(keys).forEach(key => {
      storage.removeItem(key)
    })
    // An app-scoped session ends here; the next session uses shared storage.
    if (this._appSession) this._dropAppSession()

    // The access-token COPY the cross-app bridge helper keeps beside the
    // session (crossAppAuth.js, hydrateAuthFromIframeBridge): a bearer token
    // too, so a sign-out removes it (R103 MED-2). From the shared storage,
    // where the helper writes it.
    const shared = this.storage
    this.bridgeCopyKeys.forEach(key => {
      shared.removeItem(key)
    })

    // Clear scheduled refresh
    if (this.refreshTimeout) {
      clearTimeout(this.refreshTimeout)
      this.refreshTimeout = null
    }

    // Reset retry count
    this.retryCount = 0
  }

  /**
   * Get token status information.
   *
   * The `status` field is the high-level summary the workspace shell uses
   * to decide between "render data" / "render expired-banner" / "render
   * sign-in form". Three states:
   *  - `'missing'`  — no access token at all
   *  - `'expired'`  — token exists but JWT `exp` is in the past AND no
   *                   refresh token is available to recover
   *  - `'valid'`    — token exists and isAccessTokenValid() agrees
   *                   (covers "refresh-token present, will auto-rotate"
   *                   as well as "long-lived token still in window")
   */
  getTokenStatus () {
    const hasTokens = this.hasTokens()
    const isValid = this.isAccessTokenValid()
    const expiresAt = this._resolveAccessTokenExpiryMs()
    const timeToExpiry = expiresAt ? expiresAt - Date.now() : null
    let status = 'missing'
    if (hasTokens) {
      if (isValid) {
        status = 'valid'
      } else if (this.hasRefreshToken() || this.hasSessionReacquirer()) {
        // Expired but recoverable (a refresh, or a reacquire for an
        // access-only session) — treat as valid for UI purposes; the
        // next request will trigger refreshTokens() automatically.
        status = 'valid'
      } else {
        status = 'expired'
      }
    }

    return {
      status,
      hasTokens,
      isValid,
      hasRefreshToken: this.hasRefreshToken(),
      expiresAt,
      timeToExpiry,
      willExpireSoon: timeToExpiry ? timeToExpiry < this.config.refreshBuffer : false
    }
  }

  /**
   * Cleanup resources
   */
  destroy () {
    if (this.refreshTimeout) {
      clearTimeout(this.refreshTimeout)
      this.refreshTimeout = null
    }

    this.refreshPromise = null
  }
}

// The DEFAULT TokenManager is parked on globalThis, not held in a
// module-scoped `let`.
//
// One realm routinely evaluates this module more than once — a bundled sdk
// copy (smbls' framework registry) plus the host app's own `@symbo.ls/sdk`
// import is the everyday case in canvas, preview and the workspace shell. A
// module-scoped singleton gives each copy its OWN TokenManager over ONE
// localStorage session: both load the same refresh token at construction, the
// first to rotate spends it, the second then presents a token the server has
// already retired, and the user is signed out with nothing thrown and nothing
// logged. `state/rootEventBus.js` parks its singleton the same way, for the
// same reason.
//
// `createTokenManager()` below is unaffected — it stays per-call by design.
const GLOBAL_TOKEN_MANAGER_KEY = '__SMBLS_TOKEN_MANAGER__'

export const getTokenManager = (options) => {
  if (!globalThis[GLOBAL_TOKEN_MANAGER_KEY]) {
    globalThis[GLOBAL_TOKEN_MANAGER_KEY] = new TokenManager(options)
  }
  return globalThis[GLOBAL_TOKEN_MANAGER_KEY]
}

export const createTokenManager = (options) => new TokenManager(options)