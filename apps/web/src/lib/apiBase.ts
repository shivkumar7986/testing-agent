export function getApiBaseUrl(): string {
  if (typeof window !== 'undefined') {
    return '/api/v1'
  }
  return (process.env.NEXT_PUBLIC_API_URL || 'http://127.0.0.1:4000/api/v1').replace(/\/+$/, '')
}

export function getWsUrl(): string {
  const configuredUrl = process.env.NEXT_PUBLIC_WS_URL
  if (typeof window !== 'undefined') {
    if (configuredUrl) return configuredUrl.replace(/\/+$/, '')
    const url = new URL(window.location.origin)
    url.port = process.env.NEXT_PUBLIC_WS_PORT || '4000'
    return url.origin
  }
  return (configuredUrl || 'http://127.0.0.1:4000').replace(/\/+$/, '')
}
