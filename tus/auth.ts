// Shared-secret check for the worker routes.
// Fails closed: when AUTH_TOKEN is missing or empty, every request is rejected.
export function isAuthorized(authHeader: string | null | undefined, expectedToken: string | null | undefined): boolean {
  if (typeof expectedToken !== 'string' || expectedToken.length === 0) {
    return false
  }
  if (typeof authHeader !== 'string' || authHeader.length === 0) {
    return false
  }
  return timingSafeEqual(authHeader, expectedToken)
}

function timingSafeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder()
  const left = encoder.encode(a)
  const right = encoder.encode(b)
  let diff = left.length ^ right.length
  const length = Math.max(left.length, right.length)
  for (let i = 0; i < length; i++) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0)
  }
  return diff === 0
}
