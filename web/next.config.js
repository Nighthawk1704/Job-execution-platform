/** @type {import('next').NextConfig} */
const API = process.env.API_URL || 'http://localhost:4000';
module.exports = {
  async rewrites() {
    return [{ source: '/api/:path*', destination: `${API}/api/:path*` }];
  },
};
