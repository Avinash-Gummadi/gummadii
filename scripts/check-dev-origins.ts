// Self-checks for lib/admin-origins.ts: in development a phone on the same Wi-Fi may call the APIs
// (private network addresses over http only); a production build never allows it.
// Run: npx tsx scripts/check-dev-origins.ts (no network).
import assert from 'node:assert/strict';
import { isAppAdminOrigin, isDevLanOrigin } from '../lib/admin-origins';

const env = process.env as Record<string, string | undefined>;

env.NODE_ENV = 'development';
for (const ok of ['http://192.168.1.5:3002', 'http://10.0.0.7:3002', 'http://172.16.4.2:3002', 'http://172.31.255.1', 'http://192.168.0.10:3000']) {
    assert.ok(isDevLanOrigin(ok), `should allow ${ok}`);
}
for (const bad of [
    'https://192.168.1.5:3002', // our dev servers are http; anything else is not them
    'http://172.15.0.1:3002', 'http://172.32.0.1:3002', // outside the private range
    'http://8.8.8.8:3002', 'http://192.168.1.5.evil.com', 'http://evil.com/?http://192.168.1.5',
    'http://192.168.1.5:3002/path', 'http://user@192.168.1.5:3002', 'null', '',
]) {
    assert.ok(!isDevLanOrigin(bad), `should refuse ${bad}`);
}
assert.ok(isAppAdminOrigin('http://192.168.1.5:3002'), 'Bills on the phone may use the admin login');
assert.ok(!isAppAdminOrigin('http://192.168.1.5:4000'), 'only Bills (port 3002), not any local app');

env.NODE_ENV = 'production';
assert.ok(!isDevLanOrigin('http://192.168.1.5:3002'), 'never in production');
assert.ok(!isAppAdminOrigin('http://192.168.1.5:3002'), 'never in production');

console.log('dev origin self-checks: all passed');
