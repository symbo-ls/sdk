import { BaseService } from './BaseService.js'
import { customerBearer } from '../utils/customerToken.js'

// PartyPortalService wraps the server's party portal
// (`/core/storefront/:workspaceId/portal/*`, `/party-portal/*`,
// `/settings/party-portal`). A general storefront feature: an outside person
// (a supplier, a distributor, later a client) signs in as a STOREFRONT
// CUSTOMER of the workspace and sees and manages only the rows of their own
// company (a CRM Party). Workspace setting `settings.storefront.partyPortal`
// turns it on; while it is off every outside route answers 404
// `portal_not_found`.
//
// Two identities, never mixed (the same rule as StorefrontService):
//
//   - OUTSIDE methods (`*Portal*`: getPortalMe, listPortalProducts, …) take
//     the storefront-customer token explicitly and attach it as a one-off
//     `Authorization` header. The token must come from an EMAIL CODE sign-in
//     to the invited address (`signInStorefrontCustomerWithOtp`, or a
//     `refreshStorefrontCustomerToken` of such a token): a password or
//     provider session answers 403 `portal_sign_in_required`. They are in
//     BaseService._requiresInit's no-session set, so the SDK's own signed-in
//     platform session never rides along.
//   - STAFF methods (`*PartyPortal*`: settings, access invite/list/revoke,
//     change-request decisions, a party's sales/statement) run on the SDK's
//     platform session (workspace role gates on the server).
//
// A change an outside person makes is a PROPOSAL (`proposePortalChange`):
// nothing applies until staff approve it (`approvePartyPortalChangeRequest`),
// and approve applies exactly the proposed fields.
//
// Errors throw with `err.status` and the server body on `err.cause`
// (`err.cause.error` = `portal_not_found` 404, `portal_sign_in_required` 403,
// `no_portal_access` 403, `invite_pending` 403 + `err.cause.invite`, `owner_only` 403, `not_found` 404, `invalid_period` 400,
// `field_not_proposable` 400 + `details`, `invalid_status` 409, `cannot_invite`
// 409, `colleague_limit` 409, …).
//
// Every path below is a literal template (`${qs(...)}` holes only) so the
// server route-drift analyzer reads it.

// `qs` (a whole word): the drift analyzer drops `${qs(...)}` holes.
const qs = (params) => {
  const usp = new URLSearchParams()
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null || v === '') continue
    usp.set(k, Array.isArray(v) ? v.join(',') : v instanceof Date ? v.toISOString() : String(v))
  }
  const s = usp.toString()
  return s ? `?${s}` : ''
}

const CHANGE_KINDS = ['product.update', 'product.create', 'stock.set', 'party.update']

const _need = (value, name) => {
  if (value === undefined || value === null || value === '') throw new Error(`${name} is required`)
}

const _customer = (customerToken) => {
  _need(customerToken, 'customerToken')
  return customerBearer(customerToken)
}

export class PartyPortalService extends BaseService {
  // ── Outside: a signed-in storefront customer with an active portal link ──

  // GET /portal/me → `{ access, party, agreement, permissions }` (`agreement`
  // = the contract in force now, or null).
  getPortalMe (workspaceId, customerToken) {
    _need(workspaceId, 'workspaceId')
    const headers = _customer(customerToken)
    return this._call(
      'getPortalMe',
      `/storefront/${encodeURIComponent(workspaceId)}/portal/me`,
      { headers }
    )
  }

  // GET /portal/products?limit&skip&q → `{ products, total, limit, skip }`.
  listPortalProducts (workspaceId, customerToken, { limit, skip, q } = {}) {
    _need(workspaceId, 'workspaceId')
    const headers = _customer(customerToken)
    return this._call(
      'listPortalProducts',
      `/storefront/${encodeURIComponent(workspaceId)}/portal/products${qs({ limit, skip, q })}`,
      { headers }
    )
  }

  // GET /portal/products/:id → `{ product }`; another party's id is 404.
  getPortalProduct (workspaceId, productId, customerToken) {
    _need(workspaceId, 'workspaceId')
    _need(productId, 'productId')
    const headers = _customer(customerToken)
    return this._call(
      'getPortalProduct',
      `/storefront/${encodeURIComponent(workspaceId)}/portal/products/${encodeURIComponent(productId)}`,
      { headers }
    )
  }

  // GET /portal/stock?productId&limit&skip → `{ stock, total, limit, skip }`.
  listPortalStock (workspaceId, customerToken, { productId, limit, skip } = {}) {
    _need(workspaceId, 'workspaceId')
    const headers = _customer(customerToken)
    return this._call(
      'listPortalStock',
      `/storefront/${encodeURIComponent(workspaceId)}/portal/stock${qs({ productId, limit, skip })}`,
      { headers }
    )
  }

  // GET /portal/sales?from&to&status&limit&skip → `{ lines, total, limit,
  // skip, period }`. Lines never carry buyer data. `from` inclusive, `to`
  // exclusive (ISO text or Date); `status` = a list of order statuses.
  listPortalSales (workspaceId, customerToken, { from, to, status, limit, skip } = {}) {
    _need(workspaceId, 'workspaceId')
    const headers = _customer(customerToken)
    return this._call(
      'listPortalSales',
      `/storefront/${encodeURIComponent(workspaceId)}/portal/sales${qs({ from, to, status, limit, skip })}`,
      { headers }
    )
  }

  // GET /portal/statement?from&to → the period statement (server math, minor
  // units, per line by the contract in force on the sale date).
  getPortalStatement (workspaceId, customerToken, { from, to } = {}) {
    _need(workspaceId, 'workspaceId')
    const headers = _customer(customerToken)
    _need(from, 'from')
    _need(to, 'to')
    return this._call(
      'getPortalStatement',
      `/storefront/${encodeURIComponent(workspaceId)}/portal/statement${qs({ from, to })}`,
      { headers }
    )
  }

  // GET /portal/agreements → `{ agreements }` (never a draft).
  listPortalAgreements (workspaceId, customerToken) {
    _need(workspaceId, 'workspaceId')
    const headers = _customer(customerToken)
    return this._call(
      'listPortalAgreements',
      `/storefront/${encodeURIComponent(workspaceId)}/portal/agreements`,
      { headers }
    )
  }

  // GET /portal/agreements/:id → `{ agreement }`.
  getPortalAgreement (workspaceId, agreementId, customerToken) {
    _need(workspaceId, 'workspaceId')
    _need(agreementId, 'agreementId')
    const headers = _customer(customerToken)
    return this._call(
      'getPortalAgreement',
      `/storefront/${encodeURIComponent(workspaceId)}/portal/agreements/${encodeURIComponent(agreementId)}`,
      { headers }
    )
  }

  // POST /portal/agreements/:id/accept → `{ agreement }`. Owner only; the
  // agreement must be `sent`. The accept is pinned to the version the person
  // read: pass that agreement's `updatedAt` (required) and its `termsHash`
  // (from getPortalAgreement / listPortalAgreements). A changed agreement
  // answers 409 `invalid_status` — read it again, show it, accept again.
  acceptPortalAgreement (
    workspaceId,
    agreementId,
    customerToken,
    { signerName, signerTitle, expectUpdatedAt, expectTermsHash } = {}
  ) {
    _need(workspaceId, 'workspaceId')
    _need(agreementId, 'agreementId')
    const headers = _customer(customerToken)
    _need(signerName, 'signerName')
    _need(expectUpdatedAt, 'expectUpdatedAt')
    return this._call(
      'acceptPortalAgreement',
      `/storefront/${encodeURIComponent(workspaceId)}/portal/agreements/${encodeURIComponent(agreementId)}/accept`,
      { method: 'POST', body: { signerName, signerTitle, expectUpdatedAt, expectTermsHash }, headers }
    )
  }

  // GET /portal/invoices?limit&skip → `{ invoices, total, limit, skip }`.
  listPortalInvoices (workspaceId, customerToken, { limit, skip } = {}) {
    _need(workspaceId, 'workspaceId')
    const headers = _customer(customerToken)
    return this._call(
      'listPortalInvoices',
      `/storefront/${encodeURIComponent(workspaceId)}/portal/invoices${qs({ limit, skip })}`,
      { headers }
    )
  }

  // GET /portal/transactions?limit&skip → `{ transactions, total, limit, skip }`.
  listPortalTransactions (workspaceId, customerToken, { limit, skip } = {}) {
    _need(workspaceId, 'workspaceId')
    const headers = _customer(customerToken)
    return this._call(
      'listPortalTransactions',
      `/storefront/${encodeURIComponent(workspaceId)}/portal/transactions${qs({ limit, skip })}`,
      { headers }
    )
  }

  // GET /portal/change-requests?status&limit&skip → `{ changeRequests, total,
  // limit, skip }` (every request of the caller's party).
  listPortalChangeRequests (workspaceId, customerToken, { status, limit, skip } = {}) {
    _need(workspaceId, 'workspaceId')
    const headers = _customer(customerToken)
    return this._call(
      'listPortalChangeRequests',
      `/storefront/${encodeURIComponent(workspaceId)}/portal/change-requests${qs({ status, limit, skip })}`,
      { headers }
    )
  }

  // POST /portal/change-requests → 201 `{ changeRequest }` (status
  // `proposed`). `change` is one of:
  //   { kind: 'product.update', productId, fields, note? }
  //   { kind: 'product.create', fields, note? }
  //   { kind: 'stock.set', productId, stockLineId?, quantityOnHand, note? }
  //   { kind: 'party.update', fields, note? }   (owner only)
  proposePortalChange (workspaceId, customerToken, change) {
    _need(workspaceId, 'workspaceId')
    const headers = _customer(customerToken)
    if (!change || typeof change !== 'object' || Array.isArray(change)) {
      throw new Error('change is required')
    }
    if (!CHANGE_KINDS.includes(change.kind)) {
      throw new Error(`change.kind must be one of: ${CHANGE_KINDS.join(', ')}`)
    }
    return this._call(
      'proposePortalChange',
      `/storefront/${encodeURIComponent(workspaceId)}/portal/change-requests`,
      { method: 'POST', body: change, headers }
    )
  }

  // GET /portal/content/:name?limit&skip → `{ items, total, limit, skip }`,
  // the newest first. `name` is one of `permissions.content` (getPortalMe):
  // the members-only lists the workspace declares in its party portal
  // settings. An item is `{ id, data, createdAt, updatedAt }`; `data` holds
  // the declared fields only. A name the workspace does not declare is 404.
  listPortalContent (workspaceId, name, customerToken, { limit, skip } = {}) {
    _need(workspaceId, 'workspaceId')
    _need(name, 'name')
    const headers = _customer(customerToken)
    return this._call(
      'listPortalContent',
      `/storefront/${encodeURIComponent(workspaceId)}/portal/content/${encodeURIComponent(name)}${qs({ limit, skip })}`,
      { headers }
    )
  }

  // GET /portal/content/:name/:id → `{ item }`. A row that is not published,
  // or that is for another company or role, is 404 like a missing one.
  getPortalContent (workspaceId, name, contentId, customerToken) {
    _need(workspaceId, 'workspaceId')
    _need(name, 'name')
    _need(contentId, 'contentId')
    const headers = _customer(customerToken)
    return this._call(
      'getPortalContent',
      `/storefront/${encodeURIComponent(workspaceId)}/portal/content/${encodeURIComponent(name)}/${encodeURIComponent(contentId)}`,
      { headers }
    )
  }

  // GET /portal/colleagues → `{ colleagues, max }`: the people of the
  // caller's own company. Owner only, and only where the workspace lets
  // companies manage their people (`permissions.manageColleagues`; else 403
  // `owner_only` / `colleagues_disabled`).
  listPortalColleagues (workspaceId, customerToken) {
    _need(workspaceId, 'workspaceId')
    const headers = _customer(customerToken)
    return this._call(
      'listPortalColleagues',
      `/storefront/${encodeURIComponent(workspaceId)}/portal/colleagues`,
      { headers }
    )
  }

  // POST /portal/colleagues `{ email }` → 201 `{ colleague, existing }`. The
  // colleague joins the caller's own company as a `member` when they accept the
  // invite after an email-code sign-in (acceptPortalInvite; an invite without an
  // answer ends after 14 days); no email is sent. 409 `cannot_invite` (the
  // address cannot join), 409 `colleague_limit`.
  invitePortalColleague (workspaceId, customerToken, { email } = {}) {
    _need(workspaceId, 'workspaceId')
    const headers = _customer(customerToken)
    _need(email, 'email')
    return this._call(
      'invitePortalColleague',
      `/storefront/${encodeURIComponent(workspaceId)}/portal/colleagues`,
      { method: 'POST', body: { email }, headers }
    )
  }

  // POST /portal/colleagues/:id/revoke → `{ colleague }`: ends a member of
  // the caller's own company (never an owner, never the caller).
  revokePortalColleague (workspaceId, colleagueId, customerToken) {
    _need(workspaceId, 'workspaceId')
    _need(colleagueId, 'colleagueId')
    const headers = _customer(customerToken)
    return this._call(
      'revokePortalColleague',
      `/storefront/${encodeURIComponent(workspaceId)}/portal/colleagues/${encodeURIComponent(colleagueId)}/revoke`,
      { method: 'POST', headers }
    )
  }

  // While an owner's invite waits for the signed-in person, every portal read
  // answers 403 `invite_pending` with `err.cause.invite` = `{ id, company,
  // invitedBy, invitedAt }`. These two answer it → `{ id, accepted }`; 404
  // `not_found` for an invite that is not this person's, ended or too old.
  acceptPortalInvite (workspaceId, inviteId, customerToken) {
    _need(workspaceId, 'workspaceId')
    _need(inviteId, 'inviteId')
    const headers = _customer(customerToken)
    return this._call(
      'acceptPortalInvite',
      `/storefront/${encodeURIComponent(workspaceId)}/portal/invites/${encodeURIComponent(inviteId)}/accept`,
      { method: 'POST', headers }
    )
  }

  declinePortalInvite (workspaceId, inviteId, customerToken) {
    _need(workspaceId, 'workspaceId')
    _need(inviteId, 'inviteId')
    const headers = _customer(customerToken)
    return this._call(
      'declinePortalInvite',
      `/storefront/${encodeURIComponent(workspaceId)}/portal/invites/${encodeURIComponent(inviteId)}/decline`,
      { method: 'POST', headers }
    )
  }

  // ── Staff: the platform session (workspace role gates on the server) ────

  // GET|PUT /settings/party-portal — owner|admin. PUT replaces the whole
  // setting (missing keys → defaults); 400 `invalid_config` + `details`.
  getPartyPortalSettings (workspaceId) {
    _need(workspaceId, 'workspaceId')
    return this._call(
      'getPartyPortalSettings',
      `/storefront/${encodeURIComponent(workspaceId)}/settings/party-portal`,
      { method: 'GET' }
    )
  }

  setPartyPortalSettings (workspaceId, settings) {
    _need(workspaceId, 'workspaceId')
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
      throw new Error('settings is required')
    }
    return this._call(
      'setPartyPortalSettings',
      `/storefront/${encodeURIComponent(workspaceId)}/settings/party-portal`,
      { method: 'PUT', body: settings }
    )
  }

  // GET /party-portal/access?partyId&status → `{ access }` — editor+.
  listPartyPortalAccess (workspaceId, { partyId, status } = {}) {
    _need(workspaceId, 'workspaceId')
    return this._call(
      'listPartyPortalAccess',
      `/storefront/${encodeURIComponent(workspaceId)}/party-portal/access${qs({ partyId, status })}`,
      { method: 'GET' }
    )
  }

  // POST /party-portal/access — admin+. Sending a branded invitation is opt-in.
  invitePartyPortalAccess (workspaceId, { partyId, email, role, sendEmail, lang } = {}) {
    _need(workspaceId, 'workspaceId')
    _need(partyId, 'partyId')
    _need(email, 'email')
    if (sendEmail !== undefined && typeof sendEmail !== 'boolean') {
      throw new Error('sendEmail must be a boolean')
    }
    if (lang !== undefined && typeof lang !== 'string') {
      throw new Error('lang must be a string')
    }
    const body = { partyId, email, role }
    if (sendEmail !== undefined) body.sendEmail = sendEmail
    if (lang !== undefined) body.lang = lang
    return this._call(
      'invitePartyPortalAccess',
      `/storefront/${encodeURIComponent(workspaceId)}/party-portal/access`,
      { method: 'POST', body }
    )
  }

  // POST /party-portal/access/:id/email — admin+. The recipient comes from the access record.
  sendPartyPortalAccessEmail (workspaceId, accessId, { template, lang, requestId } = {}) {
    _need(workspaceId, 'workspaceId')
    _need(accessId, 'accessId')
    const body = {}
    if (template !== undefined) body.template = template
    if (lang !== undefined) body.lang = lang
    if (requestId !== undefined) body.requestId = requestId
    return this._call(
      'sendPartyPortalAccessEmail',
      `/storefront/${encodeURIComponent(workspaceId)}/party-portal/access/${encodeURIComponent(accessId)}/email`,
      { method: 'POST', body }
    )
  }

  // GET /email-sends?template&status&from&to&limit — owner|admin.
  listPartyPortalEmailSends (workspaceId, { template, status, from, to, limit } = {}) {
    _need(workspaceId, 'workspaceId')
    return this._call(
      'listPartyPortalEmailSends',
      `/storefront/${encodeURIComponent(workspaceId)}/email-sends${qs({ template, status, from, to, limit })}`,
      { method: 'GET' }
    )
  }

  // GET /settings/email-brand — owner|admin.
  getPartyPortalEmailBrand (workspaceId) {
    _need(workspaceId, 'workspaceId')
    return this._call(
      'getPartyPortalEmailBrand',
      `/storefront/${encodeURIComponent(workspaceId)}/settings/email-brand`,
      { method: 'GET' }
    )
  }

  // PUT /settings/email-brand — owner|admin. Replaces the brand.
  setPartyPortalEmailBrand (workspaceId, brand) {
    _need(workspaceId, 'workspaceId')
    _need(brand, 'brand')
    return this._call(
      'setPartyPortalEmailBrand',
      `/storefront/${encodeURIComponent(workspaceId)}/settings/email-brand`,
      { method: 'PUT', body: brand }
    )
  }

  // POST /party-portal/access/:id/revoke → `{ access }` — admin+.
  revokePartyPortalAccess (workspaceId, accessId) {
    _need(workspaceId, 'workspaceId')
    _need(accessId, 'accessId')
    return this._call(
      'revokePartyPortalAccess',
      `/storefront/${encodeURIComponent(workspaceId)}/party-portal/access/${encodeURIComponent(accessId)}/revoke`,
      { method: 'POST' }
    )
  }

  // GET /party-portal/change-requests?status&partyId&limit&skip →
  // `{ changeRequests, total, limit, skip }` — editor+.
  listPartyPortalChangeRequests (workspaceId, { status, partyId, limit, skip } = {}) {
    _need(workspaceId, 'workspaceId')
    return this._call(
      'listPartyPortalChangeRequests',
      `/storefront/${encodeURIComponent(workspaceId)}/party-portal/change-requests${qs({ status, partyId, limit, skip })}`,
      { method: 'GET' }
    )
  }

  // POST /party-portal/change-requests/:id/approve → `{ changeRequest }`
  // (`executed`, or `failed` + `error`) — editor+ with a write grant on the
  // target.
  approvePartyPortalChangeRequest (workspaceId, changeRequestId) {
    _need(workspaceId, 'workspaceId')
    _need(changeRequestId, 'changeRequestId')
    return this._call(
      'approvePartyPortalChangeRequest',
      `/storefront/${encodeURIComponent(workspaceId)}/party-portal/change-requests/${encodeURIComponent(changeRequestId)}/approve`,
      { method: 'POST' }
    )
  }

  // POST /party-portal/change-requests/:id/reject `{ reason }` →
  // `{ changeRequest }` — editor+.
  rejectPartyPortalChangeRequest (workspaceId, changeRequestId, { reason } = {}) {
    _need(workspaceId, 'workspaceId')
    _need(changeRequestId, 'changeRequestId')
    return this._call(
      'rejectPartyPortalChangeRequest',
      `/storefront/${encodeURIComponent(workspaceId)}/party-portal/change-requests/${encodeURIComponent(changeRequestId)}/reject`,
      { method: 'POST', body: { reason } }
    )
  }

  // GET /party-portal/parties/:partyId/sales?from&to&status&limit&skip — the
  // outside sales view of one party, for staff (editor+).
  listPartyPortalSales (workspaceId, partyId, { from, to, status, limit, skip } = {}) {
    _need(workspaceId, 'workspaceId')
    _need(partyId, 'partyId')
    return this._call(
      'listPartyPortalSales',
      `/storefront/${encodeURIComponent(workspaceId)}/party-portal/parties/${encodeURIComponent(partyId)}/sales${qs({ from, to, status, limit, skip })}`,
      { method: 'GET' }
    )
  }

  // GET /party-portal/parties/:partyId/statement?from&to — editor+ (403
  // `amounts_hidden` behind the workspace amounts gate).
  getPartyPortalStatement (workspaceId, partyId, { from, to } = {}) {
    _need(workspaceId, 'workspaceId')
    _need(partyId, 'partyId')
    _need(from, 'from')
    _need(to, 'to')
    return this._call(
      'getPartyPortalStatement',
      `/storefront/${encodeURIComponent(workspaceId)}/party-portal/parties/${encodeURIComponent(partyId)}/statement${qs({ from, to })}`,
      { method: 'GET' }
    )
  }
}

export default PartyPortalService
