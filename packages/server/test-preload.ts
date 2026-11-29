// Bun test preload: runs before any test file is loaded, so auth.ts and
// trusted-proxy.ts (which read these env vars once at module load) see the
// same config no matter which test file imports them first. Needed when the
// suite runs from the repo root, where tests/auth.test.ts loads them first.
process.env.FLUX_ADMIN_USERS = 'drew';
process.env.FLUX_TRUSTED_PROXY_HOSTS = '172.18.0.9,10.0.0.0/8,192.168.0.0/16';
