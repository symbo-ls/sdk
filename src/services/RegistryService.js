import { BaseService } from './BaseService.js'

// RegistryService wraps the main server's /core/registry/* routes — the
// external company-registry proxy (bellforge D2-1). The server owns the
// provider chain (Pappers keyed → official keyless
// recherche-entreprises.api.gouv.fr → honest 502), the 1h cache, TEST_ECHO
// fixtures and normalization to ONE provider-agnostic wire row; this service
// is a thin authenticated reach. Not workspace-scoped (no tenant data) —
// public registry data, authed so it rides the server's cache + keys.
//
// Reached via sdk.getService('registry') (workspace shell module bridge) —
// no EntityDispatcher entity: modules consume it through the capability-
// gated `moduleRegistryLookup` context fn, never declaratively.
// One path segment for a SIREN, encoded. Kept out of the template hole so
// the hole has no `?`: the route-drift analyzer (server `check-drift`) reads
// a hole with a `?` as a query-string hole and drops the segment.
export const sirenSegment = (siren) => encodeURIComponent(String(siren ?? ''))

// The SIREN of a keyed route (frFinancials, frLegal): 9 digits, spaces
// dropped. Anything else is refused here, before a request, with an Error
// whose code is 'bad_query' (no `status`: no HTTP call was made). The server
// also checks the check digit (400 bad_query).
const sirenOrError = (siren) => {
  const s = String(siren ?? '').replace(/\s/g, '')
  if (/^\d{9}$/.test(s)) return s
  const err = new Error('siren must be 9 digits')
  err.code = 'bad_query'
  return err
}

export class RegistryService extends BaseService {
  // GET /core/registry/fr/status → { mode: 'live'|'test', providers: {…},
  //   searchFilters?: string[], financials?: boolean, legal?: boolean,
  //   caps?: { userDaily, platformDaily } } — searchFilters lists the
  //   /fr/search params the server understands (absent on a server without
  //   frFind's filter contract); financials / legal say whether
  //   frFinancials / frLegal answer; caps are the daily financials caps.
  frStatus () {
    return this._call('registry.frStatus', '/registry/fr/status')
  }

  // GET /core/registry/fr/search?q=&limit= → { rows: […], provider }
  frSearch (q, { limit } = {}) {
    const params = new URLSearchParams({ q: String(q ?? '') })
    if (limit != null) params.set('limit', String(limit))
    return this._call('registry.frSearch', `/registry/fr/search?${params.toString()}`)
  }

  /**
   * Structured FR registry search — q is optional when any filter is set
   * (deal sourcing: "PME pharma makers under 30 M EUR revenue").
   * GET /core/registry/fr/search?q=&naf=&section=&department=&region=
   *   &category=&revMin=&revMax=&netMin=&netMax=&page=&limit=
   * → { rows: […], provider, cached?, total, page, pages }
   *
   * List params (naf, section, department, region, category) take an array
   * or a comma list; arrays are joined with commas. Empty values are
   * dropped. A server without the filter contract ignores the filters —
   * feature-detect with `frStatus().searchFilters`. A bad value rejects with
   * the server's message naming the param (400 invalid_input).
   *
   * @param {object} [filters]
   * @param {string} [filters.q] free text, at least 2 characters
   * @param {string|string[]} [filters.naf] NAF codes, e.g. ['21.20Z', '72.19Z'] (max 20)
   * @param {string|string[]} [filters.section] NAF section letters A-U
   * @param {string|string[]} [filters.department] INSEE department codes, e.g. '69', '2A'
   * @param {string|string[]} [filters.region] INSEE region codes (2 digits)
   * @param {string|string[]} [filters.category] 'PME' | 'ETI' | 'GE'
   * @param {number|string} [filters.revMin] latest filed revenue lower bound, EUR
   * @param {number|string} [filters.revMax] latest filed revenue upper bound, EUR
   * @param {number|string} [filters.netMin] latest filed net result lower bound, EUR
   * @param {number|string} [filters.netMax] latest filed net result upper bound, EUR
   * @param {number|string} [filters.page] 1-based page (page * limit <= 10000)
   * @param {number|string} [filters.limit] page size 1-25 (server default 8)
   * @returns {Promise<{ rows: object[], provider: string, cached?: boolean, total: number, page: number, pages: number }>}
   */
  frFind ({
    q,
    naf,
    section,
    department,
    region,
    category,
    revMin,
    revMax,
    netMin,
    netMax,
    page,
    limit
  } = {}) {
    const params = new URLSearchParams()
    const put = (key, value) => {
      if (value == null) return
      const v = Array.isArray(value)
        ? value
          .map((x) => (x == null ? '' : String(x).trim()))
          .filter(Boolean)
          .join(',')
        : String(value).trim()
      if (v) params.set(key, v)
    }
    put('q', q)
    put('naf', naf)
    put('section', section)
    put('department', department)
    put('region', region)
    put('category', category)
    put('revMin', revMin)
    put('revMax', revMax)
    put('netMin', netMin)
    put('netMax', netMax)
    put('page', page)
    put('limit', limit)
    return this._call('registry.frFind', `/registry/fr/search?${params.toString()}`)
  }

  // GET /core/registry/fr/company/:siren → { company: {…}, provider }
  frCompany (siren) {
    return this._call(
      'registry.frCompany',
      `/registry/fr/company/${sirenSegment(siren)}`
    )
  }

  /**
   * Filed accounts + directors of one French company (Pappers, keyed and
   * PAID per call; the server caches 30 days). A real upstream call counts
   * once against the caller's and the platform's daily cap; a cache hit, a
   * 404 or a failed call counts nothing. Directors carry an age, never a
   * date of birth; the answer carries no phone or e-mail. Feature-detect
   * with `frStatus().financials` (and read the caps in force from
   * `frStatus().caps`).
   * GET /core/registry/fr/company/:siren/financials
   *
   * A SIREN that is not 9 digits rejects before any request (Error, code
   * 'bad_query', no `status`). The server rejects with an Error whose
   * `status` is the HTTP status and whose `cause.error` is the server code:
   * 400 bad_query (bad check digit), 404 not_found, 429 daily_cap_reached /
   * platform_cap_reached (reset at the next UTC day; `cause.retryAfter` =
   * seconds), 429 rate_limited, 503 provider_unconfigured / caps_unavailable,
   * 502 registry_unavailable.
   *
   * @param {string|number} siren 9-digit SIREN
   * @returns {Promise<{ financials: { siren: string, name: string|null, financialYear: number|null, revenue: number|null, netResult: number|null, equity: number|null, financialDebt: number|null, employees: string|number|null, website: string|null, directors: Array<{ name: string|null, role: string|null, age: number|null }>, oldestDirectorAge: number|null, successionSignal: boolean, source: 'pappers' }, provider: 'pappers'|'test', cached: boolean }>}
   */
  frFinancials (siren) {
    const s = sirenOrError(siren)
    if (s instanceof Error) return Promise.reject(s)
    return this._call(
      'registry.frFinancials',
      `/registry/fr/company/${sirenSegment(s)}/financials`
    )
  }

  /**
   * The INSEE Sirene legal-unit profile of one French company (keyed, free;
   * the server caches 7 days; no cap). Feature-detect with
   * `frStatus().legal`.
   * GET /core/registry/fr/company/:siren/legal
   *
   * Rejects like frFinancials: a SIREN that is not 9 digits before any
   * request (code 'bad_query'); then 400 bad_query (bad check digit),
   * 404 not_found, 429 rate_limited, 503 provider_unconfigured,
   * 502 registry_unavailable.
   *
   * @param {string|number} siren 9-digit SIREN
   * @returns {Promise<{ legal: { siren: string, name: string|null, nace: string|null, legalCategory: string|null, inScope: boolean, active: boolean, createdAt: string|null, headcountBracket: string|null, source: 'insee-sirene' }, provider: 'insee'|'test', cached: boolean }>}
   */
  frLegal (siren) {
    const s = sirenOrError(siren)
    if (s instanceof Error) return Promise.reject(s)
    return this._call(
      'registry.frLegal',
      `/registry/fr/company/${sirenSegment(s)}/legal`
    )
  }
}
