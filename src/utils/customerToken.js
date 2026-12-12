// The ONE Authorization header of a storefront-customer call.
//
// A customer token is a JWT / base64url string: a non-empty run of visible
// ASCII. Anything else is refused here, BEFORE a request is built: fetch
// throws a TypeError on a header value with a control character (CR, LF, NUL)
// or a byte outside Latin-1, and that TypeError quotes the value; _request
// wraps the message ("Request failed: ...") into the thrown error and the
// error tracking, so a malformed token would leave the SDK in plain text.
// The refusal carries a fixed message and never the value.

const TOKEN_CHARS = /^[\x21-\x7E]+$/

export const CUSTOMER_TOKEN_INVALID = 'customerToken must be a token string'

export const isCustomerToken = (value) =>
  typeof value === 'string' && TOKEN_CHARS.test(value)

export const customerBearer = (customerToken) => {
  if (!isCustomerToken(customerToken)) throw new Error(CUSTOMER_TOKEN_INVALID)
  return { Authorization: `Bearer ${customerToken}` }
}
