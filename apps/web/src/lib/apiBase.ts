export function getApiBaseUrl(): string {
  if (typeof window !== 'undefined') {
    return '/api/v1'
  }
  return (process.env.NEXT_PUBLIC_API_URL || 'http://127.0.0.1:4000/api/v1').replace(/\/+$/, '')
}

export function getWsUrl(): string {
  if (typeof window !== 'undefined') {
    return window.location.origin
  }
  return (process.env.NEXT_PUBLIC_WS_URL || 'http://127.0.0.1:4000').replace(/\/+$/, '')
}
