import { BaseService } from './BaseService.js'
import { openUserSocket } from '../utils/userSocket.js'
import {
  ROLE_PERMISSIONS,
  TIER_FEATURES,
  PROJECT_ROLE_PERMISSIONS
} from '../utils/permission.js'
import { logger } from '../utils/logger.js'
import { ambiguousKeyError } from '../utils/ambiguousKey.js'
import environment from '../config/environment.js'

const PLUGIN_SESSION_STORAGE_KEY = 'plugin_auth_session'

// "Sign in with Symbols" for a project's own site (server CORE-APP-OAUTH-1).
// The pending request (PKCE verifier, app, workspace, return path) lives in
// the page's sessionStorage under the prefix + its `state`, at most
// APP_AUTH_MAX_AGE_MS. The token of a finished sign-in and its scope live in
// the tab's sessionStorage too (TokenManager source 'app'): never in
// localStorage, never a refresh token.
const APP_AUTH_STORAGE_PREFIX = 'symbols_app_auth:'
const APP_SCOPE_STORAGE_KEY = 'symbols_app_scope'
const APP_AUTH_MAX_AGE_MS = 10 * 60 * 1000
const APP_ID_RE = /^[a-z0-9][a-z0-9._-]{0,99}\/[a-z0-9][a-z0-9._-]{0,99}$/i
const HEX24_RE = /^[a-f0-9]{24}$/i

const _b64url = (bytes) => {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

const _randomB64url = (n) => {
  const a = new Uint8Array(n)
  globalThis.crypto.getRandomValues(a)
  return _b64url(a)
}

const _s256 = async (verifier) => {
  const digest = await globalThis.crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(verifier)
  )
  return _b64url(new Uint8Array(digest))
}

// A path of THIS site only: one leading "/", no "//" or "/\\", no control
// character, space or backslash anywhere (the URL parser strips tab / CR / LF,
// so "/<TAB>/host" would read as "//host"; fresh review N8), and it must stay
// on the same origin when resolved. Anything else is "/".
const _RETURN_PATH_BASE = 'https://return-path.invalid'
const _safeReturnPath = (p) => {
  if (typeof p !== 'string' || !p.startsWith('/') || p.startsWith('//')) return '/'
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0020\u007f\\]/.test(p)) return '/'
  try {
    if (new URL(p, _RETURN_PATH_BASE).origin !== _RETURN_PATH_BASE) return '/'
  } catch (_) {
    return '/'
  }
  return p
}

// Take `code`, `state` and `error` out of the address (the rest stays).
const _stripAppAuthParams = (win, loc) => {
  try {
    const params = new URLSearchParams(loc.search || '')
    for (const k of ['code', 'state', 'error', 'error_description']) params.delete(k)
    const q = params.toString()
    win.history?.replaceState?.(win.history.state, '', `${loc.pathname || '/'}${q ? `?${q}` : ''}${loc.hash || ''}`)
  } catch (_) {
    /* the address keeps the spent code: harmless, it is single-use */
  }
}

const _appAuthError = (code, message, cause) => {
  const err = new Error(message || code, cause ? { cause } : undefined)
  err.code = code
  if (cause?.status !== undefined) err.status = cause.status
  return err
}

// A demo answer names its user by id alone (`userId`); the rest comes with the
// next full read. Without an id the session names nobody, and never the user
// from before.
const _userOfDemoAnswer = ({ userId }) => (userId ? { id: userId, _id: userId } : null)

export class AuthService extends BaseService {
  constructor(config) {
    super(config)
    this._userRoles = new Set(['guest', 'editor', 'admin', 'owner'])
    this._projectTiers = new Set([
      'ready',
      'starter',
      'pro1',
      'pro2',
      'enterprise'
    ])
    this._projectRoleCache = new Map() // Cache for project roles
    this._roleCacheExpiry = 5 * 60 * 1000 // 5 minutes cache expiry
    this._pluginSession = null
    // Listener registry for SDK-side auth state subscriptions. Replaces
    // Supabase's `auth.onAuthStateChange` for consumers migrating off
    // direct supabase-js usage. Listeners receive the latest session
    // snapshot (or null on sign-out). Storage events from other tabs +
    // explicit login/logout/refresh paths emit through `_emitAuth`.
    this._authListeners = new Set()
    // How many clearLocalSession() calls ran. logout() reads it at its start:
    // a local clear while its request was out already ended that sign-out
    // (R103 LOW-2).
    this._localClears = 0

    this._resolvePluginSession(
      config?.session ||
        config?.pluginSession ||
        config?.options?.pluginSession ||
        config?.context?.pluginSession ||
        null
    )
  }

  // Use BaseService.init/_request/_requireReady implementations

  // ==================== AUTH METHODS ====================

  /**
   * The sign-up policy (server CORE r1, GET /core/auth/signup-policy): what a
   * sign-up form shows BEFORE the person types — the password rule the server
   * enforces, whether a new account's first build is free, and the AI credits
   * a new workspace gets. PUBLIC: no bearer token is attached (a signed-out
   * Fly page or sign-up form reads it); the server answers the same object to
   * everyone, `Cache-Control: public, max-age=300`. The answer is the server's
   * BARE object (no `{ success, data }` envelope), returned as it came.
   *
   * @returns {Promise<{
   *   password: { minLength: number, lower: boolean, upper: boolean, digit: boolean, special: string },
   *   firstBuildFree: boolean,
   *   signupCredits: number
   * }>}
   */
  async getSignupPolicy() {
    return this._call('getSignupPolicy', '/auth/signup-policy')
  }

  async register(userData, options = {}) {
    try {
      const { payload, session } = this._preparePluginPayload(
        { ...(userData || {}) },
        options.session
      )

      const response = await this._request('/auth/register', {
        method: 'POST',
        body: JSON.stringify(payload),
        methodName: 'register'
      })
      // The server answers a sign-up like login: { user, tokens }.
      // `options.signIn === true` completes the session the way login does —
      // tokens, cached user, SIGNED_IN — so a standalone site's auth-state
      // subscriber hears of the new account without a second login
      // round-trip (every SDK sign-in path that mints a session must emit
      // SIGNED_IN). Opt-in, for backward compatibility: the workspace shell's
      // sign-up keeps `data.tokens` aside and adopts them only when the person
      // presses Continue (shared/pages/auth/signup.js openSignupSession), so a
      // default sign-in would open the account under its "check your email"
      // card. Without the option nothing is stored and no event fires, as
      // before. The return value is the same either way.
      if (
        options.signIn === true &&
        response.success &&
        response.data &&
        response.data.tokens?.accessToken
      ) {
        const { tokens } = response.data
        if (this._tokenManager) {
          this._tokenManager.setTokens({
            access_token: tokens.accessToken,
            refresh_token: tokens.refreshToken,
            expires_in: tokens.accessTokenExp?.expiresIn,
            token_type: 'Bearer'
          })
        }
        this._currentUser = response.data?.user || null
        this._emitAuth?.('SIGNED_IN')
      }
      if (response.success) {
        if (session) {
          this._clearPluginSession(session)
        }

        // Register username.symbo.ls DNS records
        const username = response.data?.user?.username
        if (username) {
          this._createSubdomainRecords(username).catch((err) => {
            logger.warn(
              'Failed to create DNS records for user:',
              err?.message || err
            )
          })
        }

        return response.data
      }
      throw new Error(response.message)
    } catch (error) {
      throw new Error(`Registration failed: ${error.message}`, { cause: error })
    }
  }

  async login(email, password, options = {}) {
    try {
      const { payload, session } = this._preparePluginPayload(
        {
          email,
          password
        },
        options.session
      )

      const response = await this._request('/auth/login', {
        method: 'POST',
        body: JSON.stringify(payload),
        methodName: 'login'
      })

      // Handle new response format: response.data.tokens
      if (response.success && response.data && response.data.tokens) {
        const { tokens } = response.data
        const tokenData = {
          access_token: tokens.accessToken,
          refresh_token: tokens.refreshToken,
          expires_in: tokens.accessTokenExp?.expiresIn,
          token_type: 'Bearer'
        }

        // Set tokens in TokenManager (will handle persistence and refresh scheduling)
        if (this._tokenManager) {
          this._tokenManager.setTokens(tokenData)
        }
        // Cache the user record so getSession() returns a complete session
        // without needing a follow-up getMe() round-trip.
        this._currentUser = response.data?.user || null
        this._emitAuth?.('SIGNED_IN')
      }

      if (response.success) {
        if (session) {
          this._clearPluginSession(session)
        }
        return response.data
      }
      throw new Error(response.message)
    } catch (error) {
      throw new Error(`Login failed: ${error.message}`, { cause: error })
    }
  }

  async startDemo({ email } = {}) {
    try {
      const response = await this._request('/demo/start', {
        method: 'POST',
        body: JSON.stringify({ email }),
        methodName: 'startDemo'
      })
      if (response.success && response.data) {
        const { accessToken, refreshToken } = response.data
        // An EXISTING demo email gets no tokens: the server mails a sign-in
        // link and answers { isNew:false, signInLinkSent:true }. Only a
        // response that carries an accessToken is a sign-in.
        if (accessToken) {
          if (this._tokenManager) {
            this._tokenManager.setTokens({
              access_token: accessToken,
              refresh_token: refreshToken || null,
              token_type: 'Bearer'
            })
          }
          this._currentUser = _userOfDemoAnswer(response.data)
          this._emitAuth?.('SIGNED_IN')
        }
        return response.data
      }
      throw new Error(response.message)
    } catch (error) {
      throw new Error(`Demo start failed: ${error.message}`, { cause: error })
    }
  }

  async enterDemo() {
    try {
      const response = await this._request('/demo/enter', {
        method: 'POST',
        body: JSON.stringify({}),
        methodName: 'enterDemo'
      })
      if (response.success && response.data) {
        const { accessToken, refreshToken } = response.data
        if (accessToken && this._tokenManager) {
          this._tokenManager.setTokens({
            access_token: accessToken,
            refresh_token: refreshToken || null,
            token_type: 'Bearer'
          })
        }
        if (accessToken) this._currentUser = _userOfDemoAnswer(response.data)
        this._emitAuth?.('SIGNED_IN')
        return response.data
      }
      throw new Error(response.message)
    } catch (error) {
      throw new Error(`Demo enter failed: ${error.message}`, { cause: error })
    }
  }

  async claimDemoAccount({ email, password, name } = {}) {
    return this._call('claimDemoAccount', '/demo/claim', {
      method: 'POST',
      body: { email, password, name }
    })
  }

  async cloneDemoWorkspace({ demoOrgId } = {}) {
    return this._call('cloneDemoWorkspace', '/demo/clone', {
      method: 'POST',
      body: { demoOrgId }
    })
  }

  async logout() {
    this._requireReady('logout')
    // A caller that stops waiting for this request and calls
    // clearLocalSession() has ended the sign-out locally. The request still
    // runs to its end (its revoke is what stops the copies other tabs hold),
    // but when it settles it must not clear again: that would emit a second
    // SIGNED_OUT, or clear a session signed in since then (R103 LOW-2).
    const clearsAtStart = this._localClears
    const clearUnlessDone = () => {
      if (this._localClears === clearsAtStart) this._clearLocalSession()
    }
    const tm = this._tokenManager
    // Hand the session's refresh token to the server so it is REVOKED, not
    // merely forgotten locally: a copy taken before sign-out (another tab, a
    // canvas that kept the shell's token aside) must stop working the moment
    // the user signs out. Read straight from memory BEFORE any request —
    // `logout` is in the no-init set, so `_request` never runs a refresh
    // first (a refresh would rotate the very token we are about to revoke and
    // leave its successor live). A borrowed session (marked 'bridge' by the
    // session bridge) is access-only: any refresh token in its storage is not
    // its own, so it sends none.
    //
    // Memory can be stale: another tab of this origin may have rotated
    // R1 -> R2 (the server removed R1 during that rotation). Sending R1 would
    // revoke nothing and leave R2 live, so adopt the shared storage first —
    // but ONLY when it names the same user: if another tab signed in as a
    // different user, adopting would revoke THAT user's session and leave
    // ours live. Skipped for a borrowed session, whose storage may hold a
    // refresh token that is not its own.
    const borrowed = Boolean(tm?.isBorrowedSession?.())
    if (tm && !borrowed) tm.adoptStoredTokensIfSameUser?.()
    const refreshToken = tm && !borrowed ? tm.getRefreshToken() : null
    // The SESSION access token, never the per-tab persona overlay: the server
    // must see the user who owns the refresh token.
    const sessionAccess = tm?.tokens?.accessToken || null
    try {
      await this._request('/auth/logout', {
        method: 'POST',
        body: JSON.stringify(refreshToken ? { refreshToken } : {}),
        headers: sessionAccess
          ? { Authorization: `${tm.tokens.tokenType || 'Bearer'} ${sessionAccess}` }
          : {},
        methodName: 'logout'
      })
    } catch (error) {
      // Even if the API call fails (network down, expired access token on an
      // older server), the local session is cleared here.
      clearUnlessDone()
      throw new Error(`Logout failed: ${error.message}`, { cause: error })
    }
    clearUnlessDone()
  }

  /**
   * End the session locally, with no server call: clear this origin's
   * stored session (memory and storage, the persona overlay and the
   * cross-app bridge copy with it), forget the app-scope session key, drop
   * the session user and emit SIGNED_OUT once. Synchronous, so it works
   * while the network hangs. A refresh or session re-ask still out for this
   * session is dropped when it answers.
   *
   * Other open tabs of the origin keep their session in memory: only the
   * server revoke in `logout()` ends their copies. So a caller that stops
   * waiting for `logout()` calls this and lets the logout request run on.
   * `destroy()` is no substitute: it stops the refresh timer and leaves the
   * stored tokens in place.
   */
  clearLocalSession() {
    this._localClears++
    if (this._tokenManager) {
      this._tokenManager.clearTokens()
    }
    try {
      globalThis.sessionStorage?.removeItem(APP_SCOPE_STORAGE_KEY)
    } catch (_) {
      /* locked storage: nothing to forget */
    }
    this._currentUser = null
    this._emitAuth?.('SIGNED_OUT')
  }

  // logout()'s local half; the body is the public clearLocalSession().
  _clearLocalSession() {
    this.clearLocalSession()
  }

  async refreshToken(refreshToken) {
    try {
      const response = await this._request('/auth/refresh', {
        method: 'POST',
        body: JSON.stringify({ refreshToken }),
        methodName: 'refreshToken'
      })
      if (response.success) {
        return response.data
      }
      throw new Error(response.message)
    } catch (error) {
      throw new Error(`Token refresh failed: ${error.message}`, {
        cause: error
      })
    }
  }

  async googleAuth(idToken, inviteToken = null, options = {}) {
    try {
      const { payload, session } = this._preparePluginPayload(
        { idToken },
        options.session
      )
      if (inviteToken) {
        payload.inviteToken = inviteToken
      }

      const response = await this._request('/auth/google', {
        method: 'POST',
        body: JSON.stringify(payload),
        methodName: 'googleAuth'
      })

      // Handle new response format: response.data.tokens
      if (response.success && response.data && response.data.tokens) {
        const { tokens } = response.data
        const tokenData = {
          access_token: tokens.accessToken,
          refresh_token: tokens.refreshToken,
          expires_in: tokens.accessTokenExp?.expiresIn,
          token_type: 'Bearer'
        }

        // Set tokens in TokenManager
        if (this._tokenManager) {
          this._tokenManager.setTokens(tokenData)
        }
        // Complete the session the way login does: cache the user and tell
        // auth-state subscribers, or they never hear of this sign-in.
        this._currentUser = response.data?.user || null
        this._emitAuth?.('SIGNED_IN')
      }

      if (response.success) {
        if (session) {
          this._clearPluginSession(session)
        }
        return response.data
      }
      throw new Error(response.message)
    } catch (error) {
      throw new Error(`Google auth failed: ${error.message}`, { cause: error })
    }
  }

  async githubAuth(code, inviteToken = null, options = {}) {
    try {
      const { payload, session } = this._preparePluginPayload(
        { code },
        options.session
      )
      if (inviteToken) {
        payload.inviteToken = inviteToken
      }

      const response = await this._request('/auth/github', {
        method: 'POST',
        body: JSON.stringify(payload),
        methodName: 'githubAuth'
      })

      // Handle new response format: response.data.tokens
      if (response.success && response.data && response.data.tokens) {
        const { tokens } = response.data
        const tokenData = {
          access_token: tokens.accessToken,
          refresh_token: tokens.refreshToken,
          expires_in: tokens.accessTokenExp?.expiresIn,
          token_type: 'Bearer'
        }

        // Set tokens in TokenManager
        if (this._tokenManager) {
          this._tokenManager.setTokens(tokenData)
        }
        // Complete the session the way login does: cache the user and tell
        // auth-state subscribers, or they never hear of this sign-in.
        this._currentUser = response.data?.user || null
        this._emitAuth?.('SIGNED_IN')
      }

      if (response.success) {
        if (session) {
          this._clearPluginSession(session)
        }
        return response.data
      }
      throw new Error(response.message)
    } catch (error) {
      throw new Error(`GitHub auth failed: ${error.message}`, { cause: error })
    }
  }

  async googleAuthCallback(
    code,
    redirectUri,
    inviteToken = null,
    options = {}
  ) {
    try {
      const { payload: body, session } = this._preparePluginPayload(
        { code, redirectUri },
        options.session
      )
      if (inviteToken) {
        body.inviteToken = inviteToken
      }

      const response = await this._request('/auth/google/callback', {
        method: 'POST',
        body: JSON.stringify(body),
        methodName: 'googleAuthCallback'
      })

      // Handle new response format: response.data.tokens
      if (response.success && response.data && response.data.tokens) {
        const { tokens } = response.data
        const tokenData = {
          access_token: tokens.accessToken,
          refresh_token: tokens.refreshToken,
          expires_in: tokens.accessTokenExp?.expiresIn,
          token_type: 'Bearer'
        }

        // Set tokens in TokenManager
        if (this._tokenManager) {
          this._tokenManager.setTokens(tokenData)
        }
        // Complete the session the way login does: cache the user and tell
        // auth-state subscribers, or they never hear of this sign-in.
        this._currentUser = response.data?.user || null
        this._emitAuth?.('SIGNED_IN')
      }

      if (response.success) {
        if (session) {
          this._clearPluginSession(session)
        }
        return response.data
      }
      throw new Error(response.message)
    } catch (error) {
      throw new Error(`Google auth callback failed: ${error.message}`, {
        cause: error
      })
    }
  }

  /**
   * Native-shell OAuth (Tauri iOS — tickets/ipad.md): redeem the one-time
   * exchange token (`xt`) delivered by the `symbols://auth-callback` deep
   * link for a normal session. `state` MUST be the same nonce the shell
   * generated for the authorize request — the server bound the token to it
   * at mint time. Single-use, ≤60s TTL: replay / expiry / nonce mismatch
   * answer 401. Rethrows with `error.status` preserved so the shell UI can
   * feature-detect route availability (404 = server predates the flow).
   */
  async exchangeNativeAuthToken (xt, state, inviteToken = null) {
    if (!xt) {
      throw new Error('[sdk.exchangeNativeAuthToken] xt is required')
    }
    try {
      const body = { xt }
      if (state) body.state = state
      if (inviteToken) body.inviteToken = inviteToken

      const response = await this._request('/auth/native/exchange', {
        method: 'POST',
        body: JSON.stringify(body),
        methodName: 'exchangeNativeAuthToken'
      })

      // Same session wiring as googleAuth: response.data.tokens
      if (response.success && response.data && response.data.tokens) {
        const { tokens } = response.data
        const tokenData = {
          access_token: tokens.accessToken,
          refresh_token: tokens.refreshToken,
          expires_in: tokens.accessTokenExp?.expiresIn,
          token_type: 'Bearer'
        }

        // Set tokens in TokenManager
        if (this._tokenManager) {
          this._tokenManager.setTokens(tokenData)
        }
        this._currentUser = response.data.user || null
        this._emitAuth?.('SIGNED_IN')
      }

      if (response.success) {
        return response.data
      }
      throw new Error(response.message)
    } catch (error) {
      const wrapped = new Error(`Native auth exchange failed: ${error.message}`, { cause: error })
      if (error?.status !== undefined) wrapped.status = error.status
      throw wrapped
    }
  }

  // Server CORE-AUTH-TAKEOVER-PATHS D9: a browser/plugin sign-in session
  // (`/login?session=<id>`) is armed only by an explicit Continue. The step
  // first reads what to show: when and from where the session was started,
  // which client, and whether the device's code is required. No session
  // needed (the facts are keyed by the unguessable session id).
  async getSignInSessionInfo(sessionId) {
    try {
      const info = await this._request(
        `/auth/session/info?session=${encodeURIComponent(sessionId)}`,
        { method: 'GET', methodName: 'getSignInSessionInfo' }
      )
      return {
        status: info?.status ?? null,
        createdAt: info?.created_at ?? null,
        requesterIp: info?.requester_ip ?? null,
        client: info?.client ?? null,
        codeRequired: !!info?.code_required
      }
    } catch (error) {
      throw new Error(`Sign-in session lookup failed: ${error.message}`, { cause: error })
    }
  }

  // D9: arm the sign-in session for the signed-in account (the Continue
  // click). `userCode` is the code the requesting device shows; the server
  // requires it when its flag is on (403 wrong, 410 after five misses, 404
  // gone, 409 already used — the status rides on `cause`).
  async activateSignInSession(sessionId, userCode) {
    this._requireReady('activateSignInSession')
    try {
      return await this._request('/auth/session/activate', {
        method: 'POST',
        body: JSON.stringify(userCode ? { session_id: sessionId, user_code: userCode } : { session_id: sessionId }),
        methodName: 'activateSignInSession'
      })
    } catch (error) {
      throw new Error(`Sign-in session activation failed: ${error.message}`, { cause: error })
    }
  }

  // ==================== SIGN IN WITH SYMBOLS (app scope) ====================
  // Server CORE-APP-OAUTH-1. A project's own site (its platform host or an
  // active custom domain) signs a person in through the shell's consent page
  // and gets a token that works only for that app and ONE workspace: the
  // authorization code flow with PKCE S256. No refresh token; when the token
  // ends the page signs in again.

  /**
   * Shell side: the consent page's facts for an authorization request (the
   * query of `/authorize-app`). Needs the shell's signed-in session.
   * @param {Record<string,string>} params response_type, client_id, workspace,
   *   redirect_uri, state, code_challenge, code_challenge_method, scope?
   * @returns {Promise<{ app: { id: string, name: string }, workspace: { id: string, name: string },
   *   redirectUri: string, redirectHost: string, scopes: string[], expiresIn: number, denyTo: string }>}
   */
  async describeAppAuthorization(params = {}) {
    const qs = new URLSearchParams(params).toString()
    return this._call('describeAppAuthorization', `/oauth/app/authorize?${qs}`)
  }

  /**
   * Shell side: the consent Continue. Answers `{ redirect_to }`, the checked
   * redirect URI with the one-time `code` and the request's `state`.
   */
  async approveAppAuthorization(params = {}) {
    return this._call('approveAppAuthorization', '/oauth/app/authorize', {
      method: 'POST',
      body: params
    })
  }

  /**
   * App side, step 1: send the browser to the shell's consent page. Keeps the
   * PKCE verifier and the return path in this page's sessionStorage.
   * @param {{ appId: string, workspaceId: string, returnTo?: string,
   *   scope?: string, navigate?: boolean }} opts appId = 'owner/key' of the
   *   app project; workspaceId = the workspace the app is installed in.
   * @returns {Promise<{ url: string, state: string }>}
   */
  async startAppAuthorization({ appId, workspaceId, returnTo, scope, navigate = true } = {}) {
    if (typeof appId !== 'string' || !APP_ID_RE.test(appId)) {
      throw _appAuthError('invalid_app', '[sdk.startAppAuthorization] appId must be "owner/key"')
    }
    if (typeof workspaceId !== 'string' || !HEX24_RE.test(workspaceId)) {
      throw _appAuthError('invalid_workspace', '[sdk.startAppAuthorization] workspaceId must be a workspace id')
    }
    const win = globalThis.window
    const loc = win?.location
    const store = globalThis.sessionStorage
    if (!loc || !store || !globalThis.crypto?.subtle) {
      throw _appAuthError('unsupported', '[sdk.startAppAuthorization] needs a browser page (https)')
    }
    const shell = this._context?.shellUrl || environment.shellUrl
    if (!shell) throw _appAuthError('unsupported', '[sdk.startAppAuthorization] no shell URL')

    const state = _randomB64url(24)
    const verifier = _randomB64url(32)
    const challenge = await _s256(verifier)
    const redirectUri = `${loc.origin}/`
    const back = _safeReturnPath(
      returnTo !== undefined ? returnTo : `${loc.pathname || '/'}${loc.search || ''}${loc.hash || ''}`
    )
    this._pruneAppAuthRequests(store)
    store.setItem(
      APP_AUTH_STORAGE_PREFIX + state,
      JSON.stringify({ v: verifier, appId, workspaceId, redirectUri, returnTo: back, at: Date.now() })
    )
    const url = new URL('/authorize-app', shell)
    const q = {
      response_type: 'code',
      client_id: appId,
      workspace: workspaceId,
      redirect_uri: redirectUri,
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256'
    }
    if (scope) q.scope = scope
    url.search = new URLSearchParams(q).toString()
    if (navigate) loc.assign(url.toString())
    return { url: url.toString(), state }
  }

  // The own full session of this origin (never a borrowed or an app one):
  // send its refresh token to /auth/logout with its own access token, before
  // the app token replaces it. Best effort; never throws, never awaited.
  _revokeReplacedSession() {
    const tm = this._tokenManager
    if (!tm || tm.isBorrowedSession?.() || tm.isAppSession?.()) return null
    const refreshToken = tm.getRefreshToken?.() || null
    if (!refreshToken) return null
    const access = tm.tokens?.accessToken || null
    const p = this._request('/auth/logout', {
      method: 'POST',
      body: JSON.stringify({ refreshToken }),
      headers: access ? { Authorization: `${tm.tokens.tokenType || 'Bearer'} ${access}` } : {},
      methodName: 'logout',
      maxRetries: 0
    })
    return Promise.resolve(p).catch(() => null)
  }

  // Drop pending requests older than APP_AUTH_MAX_AGE_MS (and broken ones).
  _pruneAppAuthRequests(store) {
    try {
      const now = Date.now()
      for (let i = store.length - 1; i >= 0; i--) {
        const k = store.key(i)
        if (!k || !k.startsWith(APP_AUTH_STORAGE_PREFIX)) continue
        let at = 0
        try {
          at = Number(JSON.parse(store.getItem(k))?.at) || 0
        } catch (_) {
          at = 0
        }
        if (!at || now - at > APP_AUTH_MAX_AGE_MS) store.removeItem(k)
      }
    } catch (_) {
      /* locked storage */
    }
  }

  /**
   * The bare code + PKCE exchange (POST /core/oauth/app/token). No bearer
   * token rides it. Resolves the server's token object.
   */
  async exchangeAppAuthorizationCode({ clientId, code, redirectUri, codeVerifier } = {}) {
    try {
      return await this._request('/oauth/app/token', {
        method: 'POST',
        body: JSON.stringify({
          grant_type: 'authorization_code',
          client_id: clientId,
          code,
          redirect_uri: redirectUri,
          code_verifier: codeVerifier
        }),
        methodName: 'exchangeAppAuthorizationCode',
        maxRetries: 0
      })
    } catch (error) {
      const code = error?.cause?.error || 'exchange_failed'
      throw _appAuthError(code, `App sign-in exchange failed: ${code}`, error)
    }
  }

  /**
   * App side, step 2: on the return from the consent page, finish the
   * sign-in. Resolves null when this page load is no such return. Otherwise
   * it removes `code` / `state` from the address (history.replaceState to the
   * saved return path), exchanges the code with the saved verifier, keeps the
   * app token as this page's session (access-only) and resolves
   * `{ appId, workspaceId, scope, expiresIn, returnTo }`. A refusal on the
   * consent page or a bad return throws with `code` (`access_denied`,
   * `state_mismatch`, `state_expired`, `invalid_grant`, …).
   */
  async completeAppAuthorization() {
    const win = globalThis.window
    const loc = win?.location
    if (!loc) return null
    const params = new URLSearchParams(loc.search || '')
    const state = params.get('state')
    const code = params.get('code')
    const error = params.get('error')
    if (!state || (!code && !error)) return null

    const store = globalThis.sessionStorage
    const key = APP_AUTH_STORAGE_PREFIX + state
    let saved = null
    try {
      saved = JSON.parse(store?.getItem(key) || 'null')
      store?.removeItem(key)
    } catch (_) {
      saved = null
    }
    if (!saved) {
      // Not a request of this tab (a stale or forged return): take the code
      // and the state out of the address all the same, so a later copy of
      // the address (a share, a bookmark, a Referer) never carries them.
      _stripAppAuthParams(win, loc)
      throw _appAuthError('state_mismatch', 'App sign-in: no pending request for this state')
    }
    const back = _safeReturnPath(saved.returnTo)
    // Every refusal from here on names the page the person started from, so
    // the site can show the message on that page (`err.returnTo`).
    const refuse = (code, message, cause) =>
      Object.assign(_appAuthError(code, message, cause), { returnTo: back })
    try {
      win.history?.replaceState?.(win.history.state, '', back)
    } catch (_) {
      /* the address keeps the spent code: harmless, it is single-use */
    }
    if (error) throw refuse(String(error), `App sign-in refused: ${error}`)
    if (!saved.at || Date.now() - saved.at > APP_AUTH_MAX_AGE_MS) {
      throw refuse('state_expired', 'App sign-in: the request expired')
    }
    if (saved.redirectUri !== `${loc.origin}/`) {
      throw refuse('state_mismatch', 'App sign-in: the request was made on another origin')
    }

    let out
    try {
      out = await this.exchangeAppAuthorizationCode({
        clientId: saved.appId,
        code,
        redirectUri: saved.redirectUri,
        codeVerifier: saved.v
      })
    } catch (e) {
      throw Object.assign(e, { returnTo: back })
    }
    if (!out?.access_token) throw refuse('exchange_failed', 'App sign-in: no token')
    if (String(out.workspace_id || '').toLowerCase() !== String(saved.workspaceId).toLowerCase()) {
      throw refuse('state_mismatch', 'App sign-in: the token names another workspace')
    }
    // Re-review N3: adopting the app token drops any full session this
    // origin kept (TokenManager wipes it). Revoke that session on the server
    // too, so a copy of its refresh token taken earlier stops working. Fire
    // and forget: the sign-in never waits on it.
    this._revokeReplacedSession()
    if (this._tokenManager?.adoptAccessToken) {
      this._tokenManager.adoptAccessToken(
        { access_token: out.access_token, expires_in: out.expires_in },
        { source: 'app' }
      )
    }
    const scope = {
      appId: out.app_id || saved.appId,
      workspaceId: String(out.workspace_id),
      scope: out.scope || ''
    }
    try {
      globalThis.sessionStorage?.setItem(APP_SCOPE_STORAGE_KEY, JSON.stringify(scope))
    } catch (_) {
      /* locked storage: the session still works this page load */
    }
    this._currentUser = null
    this._emitAuth?.('SIGNED_IN')
    return { ...scope, expiresIn: out.expires_in, returnTo: back }
  }

  /**
   * The app scope of this page's session — `{ appId, workspaceId, scope }` —
   * or null when the session is not an app sign-in (or there is none).
   */
  getAppAuthorization() {
    if (!this._tokenManager?.isAppSession?.()) return null
    try {
      const v = JSON.parse(globalThis.sessionStorage?.getItem(APP_SCOPE_STORAGE_KEY) || 'null')
      return v && v.appId && v.workspaceId ? v : null
    } catch (_) {
      return null
    }
  }

  async requestPasswordReset(email) {
    try {
      const response = await this._request('/auth/request-password-reset', {
        method: 'POST',
        body: JSON.stringify({ email }),
        methodName: 'requestPasswordReset'
      })
      if (response.success) {
        return response.data
      }
      throw new Error(response.message)
    } catch (error) {
      throw new Error(`Password reset request failed: ${error.message}`, {
        cause: error
      })
    }
  }

  async confirmPasswordReset(token, password) {
    try {
      const response = await this._request('/auth/reset-password-confirm', {
        method: 'POST',
        body: JSON.stringify({ token, password }),
        methodName: 'confirmPasswordReset'
      })
      if (response.success) {
        return response.data
      }
      throw new Error(response.message)
    } catch (error) {
      throw new Error(`Password reset confirmation failed: ${error.message}`, {
        cause: error
      })
    }
  }

  // `password` (optional, core/auth-takeover-paths review r3 D4): the
  // password typed at signup, sent as a proof. With it the server keeps the
  // pre-set password; without it a first proof drops that password and the
  // answer carries a fresh session plus a single-use `setPasswordToken`
  // (see setInitialPassword).
  async confirmRegistration(token, { password } = {}) {
    try {
      const response = await this._request('/auth/register-confirmation', {
        method: 'POST',
        body: JSON.stringify(password ? { token, password } : { token }),
        methodName: 'confirmRegistration'
      })
      if (response.success) {
        // core/auth-takeover-paths: a first proof of the address from a
        // browser with no session for this account (the link opened on
        // another device) drops the password set before the proof and
        // answers with a fresh session in `data.tokens`. Adopt it the way
        // login does, or the inbox owner is left with no password and no
        // session. The cached user may belong to whoever was signed in here
        // before — drop it; getSession() falls back to the token claims.
        const tokens = response.data?.tokens
        if (tokens?.accessToken) {
          if (this._tokenManager) {
            this._tokenManager.setTokens({
              access_token: tokens.accessToken,
              refresh_token: tokens.refreshToken,
              expires_in: tokens.accessTokenExp?.expiresIn,
              token_type: 'Bearer'
            })
          }
          this._currentUser = null
          this._emitAuth?.('SIGNED_IN')
        }
        return response.data
      }
      throw new Error(response.message)
    } catch (error) {
      throw new Error(`Registration confirmation failed: ${error.message}`, {
        cause: error
      })
    }
  }

  // POST /auth/set-initial-password (core/auth-takeover-paths review r3 D4):
  // the step after a confirm whose answer carried `setPasswordToken`. The
  // token is the only credential — no bearer is read — and it is single-use.
  // Server review r4 N2: the address a confirmation token confirms, read
  // from the server (never from the `email` URL param, which anyone can
  // write). The confirm page names it before Continue and warns when the
  // browser holds a session for another account. Read only, no session.
  async previewRegisterConfirmation(token) {
    try {
      const response = await this._request('/auth/register-confirmation/preview', {
        method: 'POST',
        body: JSON.stringify({ token }),
        methodName: 'previewRegisterConfirmation'
      })
      if (response.success) return response.data
      throw new Error(response.message)
    } catch (error) {
      throw new Error(`Confirmation preview failed: ${error.message}`, { cause: error })
    }
  }

  async setInitialPassword(token, password) {
    try {
      const response = await this._request('/auth/set-initial-password', {
        method: 'POST',
        body: JSON.stringify({ token, password }),
        methodName: 'setInitialPassword'
      })
      if (response.success) return response.data ?? { success: true }
      throw new Error(response.message)
    } catch (error) {
      throw new Error(`Set password failed: ${error.message}`, { cause: error })
    }
  }

  async requestPasswordChange() {
    this._requireReady('requestPasswordChange')
    try {
      const response = await this._request('/auth/request-password-change', {
        method: 'POST',
        methodName: 'requestPasswordChange'
      })
      if (response.success) {
        return response.data
      }
      throw new Error(response.message)
    } catch (error) {
      throw new Error(`Password change request failed: ${error.message}`, {
        cause: error
      })
    }
  }

  async confirmPasswordChange(currentPassword, newPassword, code) {
    this._requireReady('confirmPasswordChange')
    try {
      const response = await this._request('/auth/confirm-password-change', {
        method: 'POST',
        body: JSON.stringify({ currentPassword, newPassword, code }),
        methodName: 'confirmPasswordChange'
      })
      if (response.success) {
        return response.data
      }
      throw new Error(response.message)
    } catch (error) {
      throw new Error(`Password change confirmation failed: ${error.message}`, {
        cause: error
      })
    }
  }

  async getMe(options = {}) {
    this._requireReady('getMe')
    const session = this._resolvePluginSession(options.session)
    // In-flight dedup: multiple consumers calling getMe() in the same
    // tick (workspace boot has bootShell, analyzing, AppHeader, app.js, data.js
    // all firing in parallel) used to each pay a network round-trip. Now the
    // first caller starts the fetch and every concurrent caller awaits the
    // SAME promise. After resolution a 50ms TTL keeps the dedup window open
    // long enough to absorb the boot burst, then clears so fresh callers
    // (post setActiveOrganization, after a few RAFs, etc.) get fresh data.
    // Keyed by session string so different `?session=` snapshots don't
    // collide with the default-session lane.
    const inflightKey = session || '__default__'
    this._getMeInflight ||= new Map()
    if (this._getMeInflight.has(inflightKey)) {
      return this._getMeInflight.get(inflightKey)
    }
    const promise = this._fetchMe(session, inflightKey)
    this._getMeInflight.set(inflightKey, promise)
    return promise
  }

  async _fetchMe(session, inflightKey) {
    try {
      const response = session
        ? await this._request(
            `/auth/me?session=${encodeURIComponent(session)}`,
            {
              method: 'GET',
              methodName: 'getMe'
            }
          )
        : await this._request('/auth/me', {
            method: 'GET',
            methodName: 'getMe'
          })
      if (response.success) {
        this._currentUser = response.data?.user || response.data || null
        this._emitAuth?.('USER_UPDATED')
        // Schedule cache clear so a follow-up call after the boot burst
        // can fetch fresh. 50ms is wide enough to catch every mount-time
        // caller in workspace, narrow enough that subsequent intentional
        // refreshes (e.g., after PATCH /auth/me/active-org) re-fetch.
        setTimeout(() => {
          this._getMeInflight?.delete(inflightKey)
        }, 50)
        return response.data
      }
      throw new Error(response.message)
    } catch (error) {
      // On error, clear immediately so callers can retry without waiting
      // out the TTL. Don't swallow — propagate with the original wrap.
      this._getMeInflight?.delete(inflightKey)
      throw new Error(`Failed to get user profile: ${error.message}`, {
        cause: error
      })
    }
  }

  /**
   * Update the current user's profile / preferences.
   * Replaces the (now-removed) `sdk.auth.updateMe(...)` call sites that
   * existed before SERVICE_METHODS flattened auth methods. Body shape is
   * forwarded to /auth/me PATCH VERBATIM — this method filters nothing; the
   * server decides what columns are mutable.
   *
   * Mutable today: `name`, `username`, `avatar`, `timezone`, `type` (the
   * signup account type, stored as `preferences.accountType`), and
   * `preferences.lang` — the account-level interface language.
   *
   * `preferences.lang` is the ONE field here that REFUSES a bad value instead
   * of dropping it: an unshipped or malformed code answers 400
   * `{ error: 'invalid_language' }`, because a language is an explicit,
   * user-initiated setting and a silent drop is indistinguishable from a
   * broken switcher. Callers that write it must handle the rejection — see
   * `UserController.updateProfile` in the server repo. Every other field
   * follows the historical silent-drop contract.
   */
  async updateMe(payload) {
    this._requireReady('updateMe')
    try {
      const response = await this._request('/auth/me', {
        method: 'PATCH',
        body: JSON.stringify(payload || {}),
        methodName: 'updateMe'
      })
      if (response.success) {
        this._currentUser =
          response.data?.user || response.data || this._currentUser
        this._emitAuth?.('USER_UPDATED')
        return response.data
      }
      throw new Error(response.message)
    } catch (error) {
      throw new Error(`Failed to update user profile: ${error.message}`, {
        cause: error
      })
    }
  }

  /**
   * Fetch the caller's permission set, optionally scoped to an org.
   * Replaces sb()-side workspace_role lookups + the legacy
   * sdk.auth.getPermissions() call sites in the workspace switchers.
   */
  async getPermissions(orgId) {
    this._requireReady('getPermissions')
    try {
      const url = orgId
        ? `/auth/permissions?org=${encodeURIComponent(orgId)}`
        : '/auth/permissions'
      const response = await this._request(url, {
        method: 'GET',
        methodName: 'getPermissions'
      })
      if (response.success) return response.data
      throw new Error(response.message)
    } catch (error) {
      throw new Error(`Failed to fetch permissions: ${error.message}`, {
        cause: error
      })
    }
  }

  getAuthToken() {
    if (!this._tokenManager) {
      return null
    }
    return this._tokenManager.getAccessToken()
  }

  // ==================== SESSION + STATE-CHANGE ====================
  //
  // SDK-side equivalents of Supabase auth.getSession() / auth.onAuthStateChange().
  // These let frontend consumers migrate off direct supabase-js usage without
  // losing their auth-state observation pattern. The shape mimics Supabase's
  // session object so call sites only need a one-line shim during migration.

  /**
   * Returns the currently-active session, or null when there are no tokens.
   * Shape:
   *   { access_token, refresh_token, expires_at, token_type: 'bearer', user }
   */
  getSession() {
    const tm = this._tokenManager
    if (!tm || !tm.hasTokens?.()) return null
    const access_token = tm.getAccessToken?.()
    const refresh_token = tm.getRefreshToken?.()
    if (!access_token) return null
    return {
      access_token,
      refresh_token,
      expires_at: tm.tokens?.expiresAt || null,
      token_type: 'bearer',
      // _currentUser is hydrated by getMe()/login()/boot()/refresh paths.
      // When none of those has resolved yet, synthesize the user from the
      // access token's own claims — the session contract PROMISES `user`
      // whenever a session exists, and consumers (workspace auth handler,
      // calendar email filters) treat a user-less session as signed-out
      // and tear down seeded identity (the recurring empty-chrome boot).
      user: this._currentUser || this._userFromTokenClaims() || null
    }
  }

  /**
   * Adopt an externally-fetched user object as the session user — the exact
   * hydration getMe() performs, minus the round-trip. The composite
   * /core/boot's `me` section replays /auth/me verbatim, so boot-only
   * clients hydrate through here. Emits USER_UPDATED so auth-state
   * subscribers that registered BEFORE the boot resolved (and therefore
   * received a user-less INITIAL_SESSION) get a corrective tick with the
   * user attached.
   */
  adoptSessionUser(user) {
    if (!user || typeof user !== 'object') return
    this._currentUser = user
    this._emitAuth?.('USER_UPDATED')
  }

  // Last-resort session user decoded from the access token's payload.
  // Claims-only — no network, no fabrication: absent claim fields stay
  // absent. `app_metadata` carries the full claim set so claim-derived
  // enrichment (orgs, workspaces, active_workspace_id) reads identically
  // to a server-fetched user's app_metadata.
  _userFromTokenClaims() {
    try {
      const raw = this._tokenManager?.getAccessToken?.()
      if (!raw) return null
      const seg = String(raw).split('.')[1]
      if (!seg) return null
      const b64 = seg.replace(/-/g, '+').replace(/_/g, '/')
      const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4)
      const json =
        typeof atob === 'function'
          ? atob(padded)
          : Buffer.from(padded, 'base64').toString('utf8')
      const payload = JSON.parse(json)
      const id =
        payload.sub || payload.user_id || payload.id || payload._id || null
      if (!id) return null
      const user = { id, _id: payload._id || id, app_metadata: payload }
      if (payload.email) user.email = payload.email
      if (payload.username) user.username = payload.username
      return user
    } catch (_) {
      return null
    }
  }

  /**
   * Subscribe to auth state transitions (login, logout, token refresh).
   * Returns an unsubscribe function. Mirrors Supabase's
   * `onAuthStateChange((event, session) => {...})` callback shape so
   * migrating call sites only need to swap the import.
   *
   * Events:
   *   'INITIAL_SESSION'  — fires once on subscribe, current session (or null)
   *   'SIGNED_IN'        — login / register success
   *   'SIGNED_OUT'       — logout / token clear
   *   'TOKEN_REFRESHED'  — refresh path completed
   *   'USER_UPDATED'     — getMe / updateMe / adoptSessionUser (composite
   *                        boot) refreshed _currentUser
   */
  onAuthStateChange(callback) {
    if (typeof callback !== 'function') return () => {}
    this._authListeners.add(callback)
    // Fire INITIAL_SESSION immediately so callers can hydrate without
    // waiting for the next state transition.
    try {
      callback('INITIAL_SESSION', this.getSession())
    } catch (_) {}
    return () => {
      this._authListeners.delete(callback)
    }
  }

  // Internal: emit an auth event to all subscribers. Login/logout/refresh
  // call this on completion so consumers stay in sync without polling.
  _emitAuth(event) {
    const session = this.getSession()
    for (const listener of this._authListeners) {
      try {
        listener(event, session)
      } catch (_) {
        /* listener errors don't propagate */
      }
    }
  }

  /**
   * Get stored authentication state (backward compatibility method)
   * Replaces AuthService.getStoredAuthState()
   */
  async getStoredAuthState() {
    try {
      if (!this._tokenManager) {
        return {
          userId: false,
          authToken: false
        }
      }

      const tokenStatus = this._tokenManager.getTokenStatus()

      if (!tokenStatus.hasTokens) {
        return {
          userId: false,
          authToken: false
        }
      }

      // If tokens exist but are invalid, try to refresh — or, for an
      // access-only session, reacquire it (TokenManager.setSessionReacquirer)
      if (
        !tokenStatus.isValid &&
        (tokenStatus.hasRefreshToken || this._tokenManager.hasSessionReacquirer?.())
      ) {
        try {
          await this._tokenManager.ensureValidToken()
        } catch (error) {
          logger.warn('[AuthService] Token refresh failed:', error.message)
          // Only clear tokens if it's definitely an auth error, not a network error
          const msg = error?.message || ''
          if (
            error?.status === 401 ||
            error?.status === 403 ||
            msg.includes('invalid') ||
            msg.includes('expired')
          ) {
            this._tokenManager.clearTokens()
            return {
              userId: false,
              authToken: false,
              error: `Authentication failed: ${error.message}`
            }
          }
          // For network errors, keep tokens and return what we have
          return {
            userId: false,
            authToken: this._tokenManager.getAccessToken(),
            error: `Network error during token refresh: ${error.message}`,
            hasTokens: true
          }
        }
      }

      // Check if we have a valid token now
      const currentAccessToken = this._tokenManager.getAccessToken()
      if (!currentAccessToken) {
        return {
          userId: false,
          authToken: false
        }
      }

      // Get current user data if we have valid tokens
      // Be more lenient with API failures - don't immediately clear tokens
      try {
        const currentUser = await this.getMe()

        return {
          userId: currentUser.user.id,
          authToken: currentAccessToken,
          ...currentUser,
          error: null
        }
      } catch (error) {
        logger.warn('[AuthService] Failed to get user data:', error.message)

        // Only clear tokens if it's an auth error (401, 403), not network errors
        if (error?.status === 401 || error?.status === 403) {
          this._tokenManager.clearTokens()
          return {
            userId: false,
            authToken: false,
            error: `Authentication failed: ${error.message}`
          }
        }

        // For other errors (network, 500, etc.), keep tokens but return minimal state
        return {
          userId: false,
          authToken: currentAccessToken,
          error: `Failed to get user data: ${error.message}`,
          hasTokens: true
        }
      }
    } catch (error) {
      logger.error(
        '[AuthService] Unexpected error in getStoredAuthState:',
        error
      )
      return {
        userId: false,
        authToken: false,
        error: `Failed to get stored auth state: ${error.message}`
      }
    }
  }

  // ==================== USER METHODS ====================

  async getUserProfile() {
    this._requireReady('getUserProfile')
    try {
      const response = await this._request('/users/profile', {
        method: 'GET',
        methodName: 'getUserProfile'
      })
      if (response.success) {
        return response.data
      }
      throw new Error(response.message)
    } catch (error) {
      throw new Error(`Failed to get user profile: ${error.message}`, {
        cause: error
      })
    }
  }

  async updateUserProfile(profileData) {
    this._requireReady('updateUserProfile')
    try {
      const response = await this._request('/users/profile', {
        method: 'PATCH',
        body: JSON.stringify(profileData),
        methodName: 'updateUserProfile'
      })
      if (response.success) {
        return response.data
      }
      throw new Error(response.message)
    } catch (error) {
      throw new Error(`Failed to update user profile: ${error.message}`, {
        cause: error
      })
    }
  }

  // Write the HR subset of ANOTHER user's profile — bio / city / country /
  // notes / position / status — through the target-scoped route
  // `PATCH /core/users/:userId/hr-profile` (UserHrProfileService, server
  // 972b0af0).
  //
  // WHY THIS EXISTS SEPARATELY FROM `workspaceProject.userProfiles.update`.
  // That entity addressed the `/sb` PostgREST passthrough, which lists
  // `user_profiles` in USER_SCOPED_TABLES and therefore OVERWRITES the
  // request's `user_id` with the caller's own on both the URL filter and the
  // body. A caller that passed someone else's id got a 200 having written its
  // OWN row — the id was accepted and silently discarded. Any admin surface
  // acting on behalf of a different user needs a route that scopes by the
  // TARGET, and this is it: the server resolves the reference across all three
  // id spaces the people roster emits (Mongo _id | supabaseUserId UUID |
  // email), allows a self-write unconditionally, requires a platform admin for
  // anyone else, and answers 403 instead of corrupting a row.
  //
  // `userId` is REQUIRED and load-bearing — do not add a "defaults to me"
  // fallback. Self-writes have their own self-scoped path
  // (`workspaceProject.userProfiles.update`); an omitted id here means the
  // caller lost track of its target, which is precisely the bug this replaces.
  //
  // Returns the proxy's wire shape — `[{ user_id, ...hr columns }]`.
  async updateUserHrProfile(userId, payload) {
    this._requireReady('updateUserHrProfile')
    if (!userId) {
      throw new Error(
        'updateUserHrProfile requires a target userId — refusing to fall back to the caller'
      )
    }
    try {
      const response = await this._request(
        `/users/${encodeURIComponent(userId)}/hr-profile`,
        {
          method: 'PATCH',
          body: JSON.stringify(payload || {}),
          methodName: 'updateUserHrProfile'
        }
      )
      if (response.success) {
        return response.data
      }
      throw new Error(response.message)
    } catch (error) {
      throw new Error(`Failed to update user HR profile: ${error.message}`, {
        cause: error
      })
    }
  }

  async getUserProjects() {
    this._requireReady('getUserProjects')
    try {
      const response = await this._request('/users/projects', {
        method: 'GET',
        methodName: 'getUserProjects'
      })
      if (response.success) {
        return response.data.map((project) => ({
          ...project,
          ...(project.icon && {
            icon: {
              src: `${this._apiUrl}/core/files/public/${project.icon.id}/download`,
              ...project.icon
            }
          })
        }))
      }
      throw new Error(response.message)
    } catch (error) {
      throw new Error(`Failed to get user projects: ${error.message}`, {
        cause: error
      })
    }
  }

  async getUser(userId) {
    this._requireReady('getUser')
    if (!userId) {
      throw new Error('User ID is required')
    }
    try {
      const response = await this._request(`/users/${userId}`, {
        method: 'GET',
        methodName: 'getUser'
      })
      if (response.success) {
        return response.data
      }
      throw new Error(response.message)
    } catch (error) {
      throw new Error(`Failed to get user: ${error.message}`, { cause: error })
    }
  }

  // List intranet members (cross-tenant) with HR profile merged.
  // Replaces the legacy `workspaceProject.people.list()` path that read
  // from the Supabase public.people view. Identity fields (email, name,
  // avatar, timezone, status) come from canonical Mongo User; HR fields
  // (department, position, location, github, working_hours_*, …) come
  // from the Mongo user-profile records, merged server-side.
  //
  // UI consumers should treat this as a drop-in for the legacy shape —
  // the row shape matches the old people-view rows exactly.
  // Multi-tab (MULTI_WORKSPACE_TABS.md): pass the workspace (or org slug) the
  // tab is actually VIEWING — the server resolves that tenant's org
  // (membership-verified via resolveRequestOrgId) instead of falling back to
  // the caller's global activeOrganization, which lags URL-based workspace
  // browsing and returned another org's roster. `orgSlug` serves the boot-time
  // prime, which only knows the /w/<slug> segment before the workspace record
  // resolves. Accepts a bare workspaceId string (back-compat) or
  // { workspaceId?, orgSlug? }. Omit to keep the legacy claim-scoped read.
  async listMembers(scope) {
    this._requireReady('listMembers')
    try {
      const opts =
        typeof scope === 'string' ? { workspaceId: scope } : scope || {}
      const params = new URLSearchParams()
      if (opts.workspaceId) params.set('workspaceId', opts.workspaceId)
      else if (opts.orgSlug) params.set('orgSlug', opts.orgSlug)
      const qs = params.toString() ? `?${params.toString()}` : ''
      const response = await this._request(`/users/members${qs}`, {
        method: 'GET',
        methodName: 'listMembers'
      })
      if (response?.success) return response.data
      return response?.data || response
    } catch (error) {
      throw new Error(`Failed to list people: ${error.message}`, {
        cause: error
      })
    }
  }

  // §unified-perms PR #10 (2026-05-23) — agent roster from Mongo.
  // Returns User docs with kind === 'agent'. Replaces the hardcoded
  // SEED_AGENTS array on /team-and-agents so adding/removing an agent
  // is a server-side data op, not a client redeploy.
  //
  // Org-scoped (2026-06-06): pass the active orgId — the server
  // returns only that org's agents (metadata.organization match).
  // Omitting it falls back to the legacy unstamped subset, never the
  // cross-tenant roster.
  //
  // `includeDeletedSeeds: true` (CRUD sweep item 6) adds the org's DELETED
  // default agents as rows (`includeDeletedSeeds=1`, read only with an
  // orgId), so the canvas can show Restore on each; Restore is
  // createAgent({ seedSlug }). Without the option the request is unchanged.
  async listAgents(orgId, options) {
    this._requireReady('listAgents')
    try {
      const params = []
      if (orgId) params.push(`orgId=${encodeURIComponent(orgId)}`)
      if (options?.includeDeletedSeeds) params.push('includeDeletedSeeds=1')
      const qs = params.length ? `?${params.join('&')}` : ''
      const response = await this._request(`/users/agents${qs}`, {
        method: 'GET',
        methodName: 'listAgents'
      })
      if (response?.success) return response.data
      return response?.data || response
    } catch (error) {
      throw new Error(`Failed to list agents: ${error.message}`, {
        cause: error
      })
    }
  }

  async createAgent(payload = {}) {
    this._requireReady('createAgent')
    try {
      const response = await this._request('/users/agents', {
        method: 'POST',
        body: JSON.stringify(payload),
        methodName: 'createAgent'
      })
      if (response?.success) return response.data
      return response?.data || response
    } catch (error) {
      throw new Error(`Failed to create agent: ${error.message}`, {
        cause: error
      })
    }
  }

  // Full agent record (incl. metadata: instructions / permissions /
  // userRole / capabilities / scopedProject) for the agent settings editor.
  // listAgents returns a lean roster; this hydrates every tab of the modal.
  async getAgent(agentId) {
    this._requireReady('getAgent')
    if (!agentId) throw new Error('agentId is required')
    try {
      const response = await this._request(
        `/users/agents/${encodeURIComponent(agentId)}`,
        {
          method: 'GET',
          methodName: 'getAgent'
        }
      )
      if (response?.success) return response.data
      return response?.data || response
    } catch (error) {
      throw new Error(`Failed to get agent: ${error.message}`, { cause: error })
    }
  }

  // Partial update of an agent's editable config (Instructions / Permissions
  // / Tools tabs). Body: { instructions?, role?, userRole?, permissions?,
  // capabilities?, scopedProject? }. Persists onto User.metadata so the
  // agent runtime reads it at turn time.
  async updateAgent(agentId, updates = {}) {
    this._requireReady('updateAgent')
    if (!agentId) throw new Error('agentId is required')
    try {
      const response = await this._request(
        `/users/agents/${encodeURIComponent(agentId)}`,
        {
          method: 'PATCH',
          body: JSON.stringify(updates),
          methodName: 'updateAgent'
        }
      )
      if (response?.success) return response.data
      return response?.data || response
    } catch (error) {
      throw new Error(`Failed to update agent: ${error.message}`, {
        cause: error
      })
    }
  }

  // Runtime capability/tool catalog that backs the editor's "Tools" tab —
  // { capabilities, categories, catalog } sourced from agent-core, so the
  // UI never hardcodes the capability list.
  async getAgentToolCatalog() {
    this._requireReady('getAgentToolCatalog')
    try {
      const response = await this._request('/users/agents/tool-catalog', {
        method: 'GET',
        methodName: 'getAgentToolCatalog'
      })
      if (response?.success) return response.data
      return response?.data || response
    } catch (error) {
      throw new Error(`Failed to get agent tool catalog: ${error.message}`, {
        cause: error
      })
    }
  }

  // Deactivate / reactivate an agent (CRUD sweep item 6): PATCH
  // /core/users/agents/:agentId/status { status }. An inactive agent starts
  // no run; the deactivation cancels its QUEUED runs (data.runs.cancelled),
  // a started run goes on to its end (data.runs.started). The allowed values
  // are the server's — a wrong one is 400 naming them; the SDK does not copy
  // the list. _call, not the wrap above: a refusal reaches the caller as the
  // HTTP error itself (status + the server body as `cause`).
  async setAgentStatus(agentId, status) {
    if (!agentId) throw new Error('agentId is required')
    if (!status) throw new Error('status is required')
    return this._call(
      'setAgentStatus',
      `/users/agents/${encodeURIComponent(agentId)}/status`,
      { method: 'PATCH', body: { status } }
    )
  }

  // Delete an agent (CRUD sweep item 6): DELETE /core/users/agents/:agentId.
  // 409 `agent_has_active_runs` while a run is under way (cancel it first:
  // ai.cancelWorkspaceRun). A deleted default agent comes back through
  // createAgent({ seedSlug }) — listAgents(orgId, { includeDeletedSeeds })
  // lists them.
  async deleteAgent(agentId) {
    if (!agentId) throw new Error('agentId is required')
    return this._call(
      'deleteAgent',
      `/users/agents/${encodeURIComponent(agentId)}`,
      { method: 'DELETE' }
    )
  }

  // ==================== OWN SESSIONS (CRUD sweep item 6) ====================
  //
  // The signed-in user's OWN sessions — a signed-in web session only (a CLI,
  // plugin, OAuth or delegated token is refused). The current session is the
  // `sid` of the caller's token, so no call names it. Another user's, an
  // unknown or an expired sid all answer 404. Named "My…" because
  // `analyzed.listSessions` (visitor analytics) owns "listSessions".

  // GET /core/auth/sessions → the caller's live sessions (the current one
  // marked by the server).
  async listMySessions() {
    return this._call('listMySessions', '/auth/sessions')
  }

  // DELETE /core/auth/sessions/:sid → { revoked }. Sign out ONE other
  // session; the caller's own is 409 (signing out is logout).
  async revokeMySession(sid) {
    if (!sid) throw new Error('sid is required')
    return this._call(
      'revokeMySession',
      `/auth/sessions/${encodeURIComponent(sid)}`,
      { method: 'DELETE' }
    )
  }

  // POST /core/auth/sessions/revoke-others → { revoked }. Sign out every
  // session but the caller's own.
  async revokeMyOtherSessions() {
    return this._call('revokeMyOtherSessions', '/auth/sessions/revoke-others', {
      method: 'POST'
    })
  }

  async getUserByEmail(email) {
    this._requireReady('getUserByEmail')
    if (!email) {
      throw new Error('Email is required')
    }
    try {
      const response = await this._request(`/auth/user?email=${email}`, {
        method: 'GET',
        methodName: 'getUserByEmail'
      })
      if (response.success) {
        return response.data.user
      }
      throw new Error(response.message)
    } catch (error) {
      throw new Error(`Failed to get user by email: ${error.message}`, {
        cause: error
      })
    }
  }

  // Same GET /auth/user lookup as getUserByEmail, keyed by username —
  // WS-SDK-AUTH-USER-LOOKUP-METHOD-1: workspace's userProfileData used to
  // raw-fetch this endpoint because no wrapper existed. Server side is
  // AuthController.getUserBy: another user's profile comes back as the
  // LIMITED public shape { id, name, username, avatar } (no email) unless
  // the caller is the user themselves or a platform superuser — callers
  // must not assume `email` is present. Routed through _call (the
  // envelope-aware helper new wrappers use) instead of the hand-rolled
  // _request unwrap the older sibling carries.
  async getUserByUsername(username) {
    if (!username) {
      throw new Error('Username is required')
    }
    const data = await this._call(
      'getUserByUsername',
      `/auth/user?username=${encodeURIComponent(username)}`
    )
    return data?.user || data
  }

  // Username self-service availability probe (INVITE-ONBOARDING-USERNAME-
  // NOT-ORG-1) — pairs with `updateMe({ username })`. Server normalizes
  // the candidate the same way the setter does; `available` is advisory
  // (the setter still enforces uniqueness at write time).
  // @returns {Promise<{available: boolean, suggestion?: string}>}
  async checkUsernameAvailable({ username } = {}) {
    if (!username) throw new Error('username is required')
    return this._call(
      'checkUsernameAvailable',
      `/auth/username-available?u=${encodeURIComponent(username)}`
    )
  }

  // ==================== PROJECT ROLE METHODS ====================

  /**
   * Get the current user's role for a specific project by project ID
   * Uses caching to avoid repeated API calls
   */
  async getMyProjectRole(projectId) {
    this._requireReady('getMyProjectRole')
    if (!projectId) {
      throw new Error('Project ID is required')
    }

    // If there are no valid tokens, treat user as guest for public access
    if (!this.hasValidTokens()) {
      return 'guest'
    }

    // Check cache first
    const cacheKey = `role_${projectId}`
    const cached = this._projectRoleCache.get(cacheKey)

    if (cached && Date.now() - cached.timestamp < this._roleCacheExpiry) {
      return cached.role
    }

    try {
      const response = await this._request(`/projects/${projectId}/role`, {
        method: 'GET',
        methodName: 'getMyProjectRole'
      })

      if (response.success) {
        const { role } = response.data
        // Cache the result
        this._projectRoleCache.set(cacheKey, {
          role,
          timestamp: Date.now()
        })
        return role
      }
      throw new Error(response.message)
    } catch (error) {
      const message = error?.message || ''
      // If request failed due to missing/invalid auth, default to guest
      if (/401|403|unauthorized|no token|invalid token/iu.test(message)) {
        return 'guest'
      }
      throw new Error(`Failed to get project role: ${message}`, {
        cause: error
      })
    }
  }

  /**
   * Get the current user's role for a specific project by project key.
   *
   * Pass `{owner, key}` to use the collision-safe 2-seg route when the
   * owner is known. Cache is scoped by the full (owner, key) tuple so two
   * owners sharing a bare key never share a cached role entry.
   *
   * @param {string | { owner?: string, key: string }} keyOrSpec
   */
  async getMyProjectRoleByKey(keyOrSpec) {
    this._requireReady('getMyProjectRoleByKey')

    let owner = null
    let projectKey = null
    if (keyOrSpec && typeof keyOrSpec === 'object') {
      owner = keyOrSpec.owner || null
      projectKey = keyOrSpec.key
    } else {
      projectKey = keyOrSpec
    }
    if (!projectKey) throw new Error('Project key is required')

    // If there are no valid tokens, treat user as guest for public access
    if (!this.hasValidTokens()) {
      return 'guest'
    }

    // Cache is scoped by (owner, key) so bare-key collisions across owners
    // don't share a cached role entry.
    const cacheKey = owner
      ? `role_key_${owner}/${projectKey}`
      : `role_key_${projectKey}`
    const cached = this._projectRoleCache.get(cacheKey)

    if (cached && Date.now() - cached.timestamp < this._roleCacheExpiry) {
      return cached.role
    }

    const path = owner
      ? `${encodeURIComponent(owner)}/${encodeURIComponent(projectKey)}`
      : encodeURIComponent(projectKey)
    try {
      const response = await this._request(`/projects/key/${path}/role`, {
        method: 'GET',
        methodName: 'getMyProjectRoleByKey'
      })

      if (response.success) {
        const { role } = response.data
        // Cache the result
        this._projectRoleCache.set(cacheKey, {
          role,
          timestamp: Date.now()
        })
        return role
      }
      throw new Error(response.message)
    } catch (error) {
      // If request failed due to missing/invalid auth, default to guest
      if (error?.status === 401 || error?.status === 403) {
        return 'guest'
      }
      // A bare key held by several owners: the structured 409 (candidates),
      // never a role for a guessed project.
      const ambiguous = ambiguousKeyError(error, keyOrSpec)
      if (ambiguous) throw ambiguous
      const message = error?.message || ''
      throw new Error(`Failed to get project role by key: ${message}`, {
        cause: error
      })
    }
  }

  /**
   * Clear the project role cache for a specific project or all projects
   */
  clearProjectRoleCache(projectId = null) {
    if (projectId) {
      // Clear specific project cache
      this._projectRoleCache.delete(`role_${projectId}`)
      // Also clear by key if we have it cached
      for (const [key] of this._projectRoleCache) {
        if (key.startsWith('role_key_')) {
          this._projectRoleCache.delete(key)
        }
      }
    } else {
      // Clear all cache
      this._projectRoleCache.clear()
    }
  }

  /**
   * Get project role with fallback to user projects list
   * This method tries to get the role from user projects first,
   * then falls back to API call if not found
   */
  async getProjectRoleWithFallback(projectId, userProjects = null) {
    this._requireReady('getProjectRoleWithFallback')
    if (!projectId) {
      throw new Error('Project ID is required')
    }

    // First try to find in user projects if provided
    if (userProjects && Array.isArray(userProjects)) {
      const userProject = userProjects.find((p) => p.id === projectId)
      if (userProject && userProject.role) {
        return userProject.role
      }
    }

    // Fallback to API call
    return await this.getMyProjectRole(projectId)
  }

  /**
   * Get project role with fallback to user projects list (by project key)
   * This method tries to get the role from user projects first,
   * then falls back to API call if not found
   */
  async getProjectRoleByKeyWithFallback(keyOrSpec, userProjects = null) {
    this._requireReady('getProjectRoleByKeyWithFallback')
    // `{ owner, key }` (or 'owner/key') names one project; a bare key can name
    // several owners' projects.
    let spec = keyOrSpec && typeof keyOrSpec === 'object' ? keyOrSpec : null
    if (!spec && typeof keyOrSpec === 'string') {
      const at = keyOrSpec.indexOf('/')
      spec =
        at > 0
          ? { owner: keyOrSpec.slice(0, at), key: keyOrSpec.slice(at + 1) }
          : { owner: null, key: keyOrSpec }
    }
    if (!spec || !spec.key) {
      throw new Error('Project key is required')
    }

    // The user's own projects answer only an owner + key match: a bare key
    // used to take the FIRST of the user's projects holding it. A bare key
    // goes to the API, which names its project or answers the structured
    // 409 ambiguous_key.
    if (spec.owner && userProjects && Array.isArray(userProjects)) {
      const ownerOf = (p) =>
        (p && p.owner && typeof p.owner === 'object' ? p.owner.slug : p?.owner) ||
        p?.ownerSlug ||
        null
      const userProject = userProjects.find(
        (p) => p && p.key === spec.key && ownerOf(p) === spec.owner
      )
      if (userProject && userProject.role) {
        return userProject.role
      }
    }

    // Fallback to API call
    return await this.getMyProjectRoleByKey(
      spec.owner ? { owner: spec.owner, key: spec.key } : spec.key
    )
  }

  // ==================== AUTH HELPER METHODS ====================

  /**
   * Debug method to check token status
   */
  getTokenDebugInfo() {
    if (!this._tokenManager) {
      return {
        tokenManagerExists: false,
        error: 'TokenManager not initialized'
      }
    }

    const tokenStatus = this._tokenManager.getTokenStatus()
    const { tokens } = this._tokenManager

    return {
      tokenManagerExists: true,
      tokenStatus,
      hasAccessToken: Boolean(tokens.accessToken),
      hasRefreshToken: Boolean(tokens.refreshToken),
      accessTokenPreview: tokens.accessToken
        ? `${tokens.accessToken.substring(0, 20)}...`
        : null,
      expiresAt: tokens.expiresAt,
      timeToExpiry: tokenStatus.timeToExpiry,
      authHeader: this._tokenManager.getAuthHeader()
    }
  }

  /**
   * Helper method to check if user is authenticated
   */
  isAuthenticated() {
    if (!this._tokenManager) {
      return false
    }
    return this._tokenManager.hasTokens()
  }

  /**
   * Helper method to check if user has valid tokens
   */
  hasValidTokens() {
    if (!this._tokenManager) {
      return false
    }
    return (
      this._tokenManager.hasTokens() && this._tokenManager.isAccessTokenValid()
    )
  }

  /**
   * Helper method to get current user info
   */
  async getCurrentUser() {
    try {
      return await this.getMe()
    } catch (error) {
      throw new Error(`Failed to get current user: ${error.message}`, {
        cause: error
      })
    }
  }

  /**
   * Helper method to validate user data for registration
   */
  validateRegistrationData(userData) {
    const errors = []

    if (!userData.email || typeof userData.email !== 'string') {
      errors.push('Email is required and must be a string')
    } else if (!this._isValidEmail(userData.email)) {
      errors.push('Email must be a valid email address')
    }

    if (!userData.password || typeof userData.password !== 'string') {
      errors.push('Password is required and must be a string')
    } else if (userData.password.length < 8) {
      errors.push('Password must be at least 8 characters long')
    }

    if (userData.username && typeof userData.username !== 'string') {
      errors.push('Username must be a string')
    } else if (userData.username && userData.username.length < 3) {
      errors.push('Username must be at least 3 characters long')
    }

    return {
      isValid: errors.length === 0,
      errors
    }
  }

  /**
   * Helper method to register with validation
   */
  async registerWithValidation(userData, options = {}) {
    const validation = this.validateRegistrationData(userData)
    if (!validation.isValid) {
      throw new Error(`Validation failed: ${validation.errors.join(', ')}`)
    }

    return await this.register(userData, options)
  }

  /**
   * Helper method to login with validation
   */
  async loginWithValidation(email, password, options = {}) {
    if (!email || typeof email !== 'string') {
      throw new Error('Email is required and must be a string')
    }

    if (!password || typeof password !== 'string') {
      throw new Error('Password is required and must be a string')
    }

    if (!this._isValidEmail(email)) {
      throw new Error('Email must be a valid email address')
    }

    return await this.login(email, password, options)
  }

  /**
   * Private helper to validate email format
   */
  _isValidEmail(email) {
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u
    return emailRegex.test(email)
  }

  // ==================== PERMISSION METHODS (Existing) ====================

  hasPermission(requiredPermission) {
    const authState = this._context?.state
    if (!authState) {
      return false
    }

    if (this.hasGlobalPermission(authState.globalRole, requiredPermission)) {
      return true
    }

    return this.checkProjectPermission(
      authState.projectRole,
      requiredPermission
    )
  }

  hasGlobalPermission(globalRole, requiredPermission) {
    return ROLE_PERMISSIONS[globalRole]?.includes(requiredPermission) || false
  }

  checkProjectPermission(projectRole, requiredPermission) {
    return (
      PROJECT_ROLE_PERMISSIONS[projectRole]?.includes(requiredPermission) ||
      false
    )
  }

  checkProjectFeature(projectTier, feature) {
    if (feature.startsWith('aiCopilot') || feature.startsWith('aiChatbot')) {
      const [featureBase] = feature.split(':')
      const tierFeature = TIER_FEATURES[projectTier]?.find((f) =>
        f.startsWith(featureBase)
      )
      if (!tierFeature) {
        return false
      }
      const [, tierTokens] = tierFeature.split(':')
      return parseInt(tierTokens, 10) || 0
    }

    return TIER_FEATURES[projectTier]?.includes(feature) || false
  }

  // Operation checking
  async canPerformOperation(projectId, operation, options = {}) {
    this._requireReady()
    if (!projectId) {
      throw new Error('Project ID is required')
    }

    const { checkFeatures = true, requireAll = true } = options

    const operationConfig = this._permissionMap[operation]
    if (!operationConfig) {
      return false
    }

    const { permissions = [], features = [] } = operationConfig

    try {
      // Check permissions
      const permissionResults = await Promise.all(
        permissions.map((permission) =>
          this.checkProjectPermission(projectId, permission)
        )
      )

      const hasPermissions = requireAll
        ? permissionResults.every(Boolean)
        : permissionResults.some(Boolean)

      if (!hasPermissions) {
        return false
      }

      // Check features if required
      if (checkFeatures && features.length > 0) {
        const featureResults = features.map((feature) => {
          const result = this.hasProjectFeature(projectId, feature)
          return feature.includes(':')
            ? typeof result === 'number' && result > 0
            : result
        })

        const hasFeatures = requireAll
          ? featureResults.every(Boolean)
          : featureResults.some(Boolean)

        if (!hasFeatures) {
          return false
        }
      }

      return true
    } catch (error) {
      this._setError(error)
      return false
    }
  }

  // Higher-level permission methods
  async withPermission(projectId, operation, action) {
    this._requireReady()
    if (!projectId) {
      throw new Error('Project ID is required')
    }

    const canPerform = await this.canPerformOperation(projectId, operation)
    if (!canPerform) {
      throw new Error(
        `Permission denied: Cannot perform ${operation} operation`
      )
    }

    return action()
  }

  // Cleanup
  destroy() {
    if (this._tokenManager) {
      this._tokenManager.destroy()
      this._tokenManager = null
    }
    // Clear project role cache
    this._projectRoleCache.clear()
    this._setReady(false)
  }

  _preparePluginPayload(payload, sessionOverride = null) {
    const target = payload && typeof payload === 'object' ? { ...payload } : {}

    const session = this._resolvePluginSession(sessionOverride)

    if (session && !Object.hasOwn(target, 'session')) {
      target.session = session
      return { payload: target, session }
    }

    return { payload: target, session: null }
  }

  _resolvePluginSession(sessionOverride = null) {
    if (sessionOverride) {
      return this._cachePluginSession(sessionOverride)
    }

    if (this._pluginSession) {
      return this._pluginSession
    }

    const optionSession = this._options?.pluginSession
    if (optionSession) {
      return this._cachePluginSession(optionSession)
    }

    const contextSession = this._context?.pluginSession
    if (contextSession) {
      return this._cachePluginSession(contextSession)
    }

    // CORE-AUTH-TAKEOVER-PATHS D9 / app-oauth re-review N2 (Nika 2026-11-26
    // 04:28, "Require a user code"): the SDK no longer reads `?session=` from
    // the page address. Any page of any site that runs the SDK used to adopt
    // a sign-in session id from a link someone else made and send it on the
    // next getMe — the side-effect arm. A sign-in page that carries a session
    // passes it explicitly (`login(…, { session })`, `googleAuth(…, { session })`)
    // and the signed-in case goes to the explicit Continue
    // (`activateSignInSession`). Only an id this browser stored itself on
    // that explicit path is read back.
    if (typeof window !== 'undefined') {
      try {
        if (window.localStorage) {
          const stored = window.localStorage.getItem(PLUGIN_SESSION_STORAGE_KEY)
          if (stored) {
            this._pluginSession = stored
            return stored
          }
        }
      } catch {
        // Ignore storage access issues
      }
    }

    return null
  }

  _cachePluginSession(session) {
    if (!session) {
      return null
    }

    this._pluginSession = session

    if (typeof window !== 'undefined') {
      try {
        if (window.localStorage) {
          window.localStorage.setItem(PLUGIN_SESSION_STORAGE_KEY, session)
        }
      } catch {
        // Ignore storage access issues
      }
    }

    return session
  }

  setPluginSession(session) {
    this._cachePluginSession(session)
  }

  _clearPluginSession(session = null) {
    if (!session || this._pluginSession === session) {
      this._pluginSession = null
    }

    if (typeof window !== 'undefined') {
      try {
        if (window.localStorage) {
          window.localStorage.removeItem(PLUGIN_SESSION_STORAGE_KEY)
        }
      } catch {
        // Ignore storage access issues
      }
    }
  }

  /**
   * Cross-org notification badge counts for the org-switcher dropdown.
   * NEEDED_FOR_INTRANET §I8. Fails-soft to `{counts: {}}` when the
   * `/auth/me/org-notifications` endpoint is unavailable.
   *
   * @returns {Promise<{counts: Record<string, {mentions?: number, ticketsAssigned?: number, meetingInvites?: number}>}>}
   */
  async getMyOrgNotifications() {
    this._requireReady('getMyOrgNotifications')
    const response = await this._request('/auth/me/org-notifications', {
      method: 'GET',
      methodName: 'getMyOrgNotifications'
    })
    if (response?.success) return response.data
    return { counts: {} }
  }

  /**
   * Set the caller's active organization. Persisted on Mongo so the
   * choice survives reloads, AND broadcast in real time via the
   * socket.io `user:<id>` room — every other signed-in session for the
   * same user receives an `active-org-changed` event and re-keys its UI.
   *
   * Server validates membership; throws 403 if the user isn't actually
   * in the target org (covers the case where a stale id is replayed
   * after `removeMember`).
   *
   * Hydrates `_currentUser.activeOrganization` on success so the next
   * `getMe()` reflects the change without a round-trip. Does NOT call
   * `sdk.switchOrg` itself — callers that want the local-tab side-
   * effects (per-service cache invalidation, `sdk.orgSwitched` bus
   * emit) should chain it explicitly:
   *
   *   await sdk.setActiveOrganization(id)
   *   await sdk.switchOrg(id)
   *
   * Splitting the two keeps the service single-responsibility (REST
   * write) and lets the shell decide whether to also drive the local
   * bus immediately or wait on the socket fan-out.
   *
   * @param {string} orgId - Mongo ObjectId of the target org.
   * @returns {Promise<{activeOrganization: string}>}
   */
  async setActiveOrganization(orgId) {
    this._requireReady('setActiveOrganization')
    if (!orgId) throw new Error('[sdk.setActiveOrganization] orgId is required')
    const response = await this._request('/auth/me/active-org', {
      method: 'PATCH',
      body: JSON.stringify({ orgId: String(orgId) }),
      methodName: 'setActiveOrganization'
    })
    const next = response?.data?.activeOrganization || String(orgId)
    if (this._currentUser && typeof this._currentUser === 'object') {
      this._currentUser.activeOrganization = next
    }
    // Mongo is the sole source of truth for the active org — the
    // `symbols-refresh-claims` edge-fn projection onto a workspace-project
    // Supabase session (WORKSPACE-AUTH-DRIFT's original fix) was retired
    // with the rest of the auth federation plane (2026-07-31); the
    // `/workspace-project/*` wrapper now resolves the tenant straight off
    // this Mongo write via the SDK access token, no claim re-mint needed.
    return { activeOrganization: next }
  }

  // PATCH /auth/me/active-workspace — Mongo-native workspace switch. Persists
  // the chosen workspace on the User doc (the workspace-project userResolver
  // reads it). This is the sole authoritative write — the old Supabase
  // federation re-mint that used to also fire on workspace switch is
  // retired.
  async setActiveWorkspace(workspaceId) {
    this._requireReady('setActiveWorkspace')
    if (!workspaceId)
      throw new Error('[sdk.setActiveWorkspace] workspaceId is required')
    const response = await this._request('/auth/me/active-workspace', {
      method: 'PATCH',
      body: JSON.stringify({ workspaceId: String(workspaceId) }),
      methodName: 'setActiveWorkspace'
    })
    const next = response?.data?.activeWorkspace || String(workspaceId)
    if (this._currentUser && typeof this._currentUser === 'object') {
      this._currentUser.activeWorkspace = next
    }
    return { activeWorkspace: next }
  }

  /**
   * Subscribe to per-user real-time events. Opens a socket.io connection
   * to the server's `/user-socket` namespace, joins the `user:<id>`
   * room (server-side handshake decodes the SDK access token and maps
   * the connection to the authenticated user), and dispatches every
   * incoming event by name to the matching handler in `handlers`.
   *
   * Today's event vocabulary (mirrors `server/packages/socket/user.js`):
   *   `connected`            — { userId, at }     handshake landed
   *   `active-org-changed`   — { orgId, at }      `setActiveOrganization`
   *                                                fired in another session
   *
   * Why this is in SDK rather than in each shell: the auth token,
   * realtime transport, and event vocabulary all belong with the SDK
   * surface. Workspace shells should never need to import
   * `socket.io-client` directly — that's a wire detail the SDK owns,
   * same as `CollabService` owns the project-collab transport.
   *
   * Usage:
   *   const unsub = sdk.subscribeUserEvents({
   *     'active-org-changed': ({ orgId }) => sdk.switchOrg(orgId, { skipPersist: true })
   *   })
   *   // later: unsub()
   *
   * Fail-soft: returns a no-op unsubscribe when no auth token is
   * available, no API URL is configured, or the transport throws on
   * construct. Callers don't need defensive guards.
   *
   * @param {Record<string, (payload: any) => void>} handlers
   * @returns {() => void} unsubscribe — closes the socket and removes listeners.
   */
  subscribeUserEvents(handlers = {}) {
    if (!this._tokenManager) return () => {}
    const token = this._tokenManager.getAccessToken?.()
    if (!token) return () => {}
    const baseUrl = this._apiUrl
    if (!baseUrl) return () => {}

    // socket.io-client loads on this first subscription (utils/userSocket.js);
    // the stop function exists at once. `_ioFactory` is a test seam.
    return openUserSocket({
      label: 'subscribeUserEvents',
      baseUrl,
      token,
      io: this._ioFactory,
      setup: (socket) => {
        for (const [event, fn] of Object.entries(handlers)) {
          if (typeof fn === 'function') socket.on(event, fn)
        }
      }
    })
  }

  /**
   * Subscribe to socket-based PRESENCE on `/user-socket` — the Mongo/socket
   * replacement for the Supabase presence channel. Emits `presence:join` on
   * every (re)connect and forwards each `presence:sync` for `scope` to
   * `onSync(state)`, where `state` is the Supabase-`presenceState()`-compatible
   * shape `{ [userKey]: [{ online_at, ...meta }] }` — so the workspace consumer
   * (`presence.js`) is unchanged. Opens its own dedicated `/user-socket`
   * connection; the returned unsubscribe disconnects it (the server drops the
   * user from the roster on disconnect, so no explicit leave is needed).
   *
   * Fail-soft: no-op unsubscribe when no token / API url / transport / scope.
   *
   * @param {{ scope: string, userKey?: string, meta?: object }} opts
   * @param {(state: Record<string, Array<object>>) => void} onSync
   * @returns {() => void} unsubscribe
   */
  subscribePresence({ scope, userKey, meta, onCursor } = {}, onSync) {
    if (!this._tokenManager || typeof onSync !== 'function' || !scope)
      return () => {}
    const token = this._tokenManager.getAccessToken?.()
    if (!token) return () => {}
    const baseUrl = this._apiUrl
    if (!baseUrl) return () => {}

    // Set once the socket exists — socket.io-client loads on the first
    // subscription (utils/userSocket.js), after this method has returned.
    let socket = null
    const stop = openUserSocket({
      label: 'subscribePresence',
      baseUrl,
      token,
      io: this._ioFactory,
      setup: (opened) => {
        socket = opened
        // (Re)announce presence on every connect so a reconnect re-joins the scope.
        const join = () => {
          try {
            socket.emit('presence:join', { scope, userKey, meta: meta || {} })
          } catch (_) {}
        }
        socket.on('connect', join)
        socket.on('presence:sync', (payload) => {
          if (!payload || payload.scope !== scope) return
          try {
            onSync(payload.state || {})
          } catch (_) {
            /* listener errors don't propagate */
          }
        })
        // Live-cursor relay riding the same presence socket: the server
        // rebroadcasts `presence:cursor` to every OTHER member of the scope room,
        // stamping peerId (socket id — two tabs of one user are two cursors) +
        // an authoritative userId. Opt-in: no onCursor → no listener.
        if (typeof onCursor === 'function') {
          socket.on('presence:cursor', (payload) => {
            if (!payload || payload.scope !== scope) return
            try {
              onCursor(payload)
            } catch (_) {
              /* listener errors don't propagate */
            }
          })
        }
      }
    })

    const unsubscribe = () => {
      socket = null
      stop()
    }
    // Throttle-friendly cursor emitter for the scope this subscription joined.
    // Fire-and-forget; the server relays volatile (dropped frames are fine —
    // a move before the socket exists is one of them).
    unsubscribe.sendCursor = (data = {}) => {
      try {
        socket?.emit('presence:cursor', { ...data, scope, userKey })
      } catch (_) {
        /* socket mid-reconnect — next move resends */
      }
    }
    return unsubscribe
  }

  /**
   * Cross-org calendar busy slots for the unified calendar.
   * NEEDED_FOR_INTRANET §I9. Fails-soft to `{slots: []}`.
   *
   * @param {{from: string, to: string}} window - ISO 8601 timestamps
   * @returns {Promise<{slots: Array<{workspaceId: string, orgId: string, start_at: string, end_at: string, title?: string}>}>}
   */
  async getMyFreebusy({ from, to }) {
    this._requireReady('getMyFreebusy')
    if (!from || !to) throw new Error('from + to (ISO 8601) required')
    const qs = new URLSearchParams({ from, to }).toString()
    const response = await this._request(`/auth/me/freebusy?${qs}`, {
      method: 'GET',
      methodName: 'getMyFreebusy'
    })
    if (response?.success) return response.data
    return { slots: [] }
  }

  /**
   * List every project the authenticated user has any role on, across
   * every org they're a member of. Combines owner + collaborator
   * projects into one flat list. Server paginates by default.
   *
   * @returns {Promise<{projects: Array<object>, total?: number}>}
   */
  async getMyProjects() {
    this._requireReady('getMyProjects')
    const response = await this._request('/auth/me/projects', {
      method: 'GET',
      methodName: 'getMyProjects'
    })
    if (response?.success) return response.data
    return { projects: [] }
  }

  /**
   * List every team the authenticated user belongs to, grouped by org.
   * Mirrors the `teams[]` claim surfaced via sessionClaims — but a
   * direct fetch avoids stale free-tier claims.
   *
   * @returns {Promise<{teams: Array<{id: string, name: string, organization: string, type: string, role: string}>}>}
   */
  async getMyTeams() {
    this._requireReady('getMyTeams')
    const response = await this._request('/auth/me/teams', {
      method: 'GET',
      methodName: 'getMyTeams'
    })
    if (response?.success) return response.data
    return { teams: [] }
  }

  /**
   * List every org the authenticated user is a member of, with role +
   * ownership flags. Source for workspace-switcher UIs.
   *
   * @returns {Promise<{memberships: Array<{orgId: string, role: string, isOwner: boolean, workspaces?: Array<object>}>}>}
   */
  async getMyOrgMemberships() {
    this._requireReady('getMyOrgMemberships')
    const response = await this._request('/auth/me/org-memberships', {
      method: 'GET',
      methodName: 'getMyOrgMemberships'
    })
    if (response?.success) return response.data
    return { memberships: [] }
  }

  /**
   * Resend the email verification link for the authenticated user.
   * Requires auth (the server takes `req.user` as the resend target).
   * No-op idempotent on the client — server rate-limits resends.
   */
  async resendVerification() {
    return this._call('resendVerification', '/auth/resend-verification', {
      method: 'POST'
    })
  }

  /**
   * Confirm email verification using a token. The token is the one
   * emailed to the user — no auth required; verification completes the
   * sign-up flow for the user the token identifies.
   * @param {string} token
   */
  async verifyEmail(token) {
    if (!token) throw new Error('token is required')
    return this._call(
      'verifyEmail',
      `/auth/verify-email/${encodeURIComponent(token)}`
    )
  }

  /**
   * Role-enrichment feed for the People page. Returns every OrgMember
   * row in `orgId` with the user's email attached, so consumers can
   * match by email (common join key in legacy views) and read the raw
   * role key (builtin or custom). Caller must be an org member.
   *
   * Replaces legacy `public.people` + `public.user_roles` view reliance
   * per NEEDED_FOR_INTRANET §90.
   *
   * @param {string} orgId
   * @returns {Promise<{members: Array<{email: string, role: string}>}>}
   */
  async getOrgMemberRoles(orgId) {
    this._requireReady('getOrgMemberRoles')
    if (!orgId) throw new Error('orgId is required')
    const response = await this._request(
      `/auth/org/${encodeURIComponent(orgId)}/member-roles`,
      {
        method: 'GET',
        methodName: 'getOrgMemberRoles'
      }
    )
    if (response?.success) return response.data
    return { members: [] }
  }
}
