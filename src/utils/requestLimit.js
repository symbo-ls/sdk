// One time limit for each request. fetch() has none: a request whose
// connection died without a word waits for as long as the browser keeps the
// line, and so does the person who pressed Save.

// The code of an error that means "no answer in time". It has no `status`:
// the server said nothing. A write that ended this way may still be stored,
// so nothing here sends it again.
export const REQUEST_TIMEOUT = 'REQUEST_TIMEOUT'

// Longer than any answer can take: the edge in front of the API ends a silent
// request itself after 125 s, with a 524.
export const DEFAULT_TIMEOUT_MS = 150000

// A large body gets the time a slow line needs to send it, on top.
const UPLOAD_BYTES_PER_MS = 32

// setTimeout fires at once for a longer wait.
const LONGEST_TIMER_MS = 2 ** 31 - 1

// Infinity for a body with no size (a stream): it has no limit then.
const _sizeOf = (body) => {
  if (body === undefined || body === null) return 0
  if (typeof body === 'string') return body.length
  if (body instanceof FormData) {
    return [...body.values()].reduce((sum, value) => sum + _sizeOf(value), 0)
  }
  return body.size ?? body.byteLength ?? Infinity
}

/**
 * Did this error come from the time limit of a request? Many methods wrap the
 * error of a request, so its `cause` counts too.
 */
export const isRequestTimeout = (error) => {
  const seen = new Set()
  for (let e = error; e && typeof e === 'object' && !seen.has(e); e = e.cause) {
    if (e.code === REQUEST_TIMEOUT) return true
    seen.add(e)
  }
  return false
}

/**
 * Start the limit of one fetch. Give `signal` to the fetch, call `restart()`
 * when its head is there (the body has the same time again), `end()` when
 * nothing is left to wait for.
 *
 * @param {object} [options]
 * @param {number} [options.timeoutMs] 0 or Infinity = no limit
 * @param {string} [options.method]
 * @param {*} [options.body] the body as fetch gets it
 * @param {AbortSignal} [options.signal] the signal of the caller, still obeyed
 */
export const startRequestLimit = ({ timeoutMs = DEFAULT_TIMEOUT_MS, method = 'GET', body, signal } = {}) => {
  const controller = new AbortController()
  let timer
  let passed = false

  const start = (ms) => {
    clearTimeout(timer)
    if (!(ms > 0 && ms <= LONGEST_TIMER_MS)) return
    timer = setTimeout(() => {
      passed = true
      controller.abort()
    }, ms)
  }

  const follow = () => controller.abort(signal.reason)
  if (signal?.aborted) follow()
  else signal?.addEventListener('abort', follow, { once: true })

  start(timeoutMs && timeoutMs + _sizeOf(body) / UPLOAD_BYTES_PER_MS)

  const timeoutError = () => {
    const isRead = method === 'GET' || method === 'HEAD'
    const error = new Error(
      `No answer in ${Math.round(timeoutMs / 1000)} seconds.${isRead ? '' : ' The change may still be saved.'}`
    )
    error.code = REQUEST_TIMEOUT
    return error
  }

  return {
    signal: controller.signal,
    restart: () => start(timeoutMs),
    // The head is there and the body belongs to the caller now: no limit any
    // more, but the signal of the caller still stops it.
    release: () => clearTimeout(timer),
    end: () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', follow)
    },
    // What to throw for `error`. An HTTP status is an answer, so it stays.
    explain: (error) => (passed && error?.status === undefined ? timeoutError() : error),
    isPassed: () => passed
  }
}

/**
 * Run `run(limit)` (one fetch and the read of its body) under a limit.
 */
export const withinRequestLimit = async (options, run) => {
  const limit = startRequestLimit(options)
  try {
    const result = await run(limit)
    // `run` may swallow a body that was cut (`.json().catch(() => ({}))`).
    if (limit.isPassed()) throw limit.explain()
    return result
  } catch (error) {
    throw limit.explain(error)
  } finally {
    limit.end()
  }
}
