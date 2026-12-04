/** @type {import('next').NextConfig} */
const apiOrigin = (process.env.INTERNAL_API_URL || 'http://127.0.0.1:4000').replace(/\/+$/, '')

const nextConfig = {
  reactStrictMode: true,
  async rewrites() {
    return [
      {
        source: '/api/v1/:path*',
        destination: `${apiOrigin}/api/v1/:path*`,
      },
      {
        source: '/socket.io/:path*',
        destination: `${apiOrigin}/socket.io/:path*`,
      },
    ]
  },
}

module.exports = nextConfig
