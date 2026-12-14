import http from 'node:http';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWorkshopServer } from '../server.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

const VERIFIED_URL_SET = new Set([
  'https://antigravity.google',
  'https://antigravity.google/download',
  'https://aistudio.google.com',
  'https://ai.google.dev',
  'https://developers.google.com/program',
  'https://developers.google.com',
  'https://developers.google.com/apis-explorer',
  'https://developers.google.com/innovators',
  'https://developers.google.com/edge',
  'https://developer.android.com/studio/preview',
  'https://developer.chrome.com/',
  'https://cloud.google.com/startup',
  'https://labs.google',
  'https://idx.dev',
  'https://g.co/androidbeta',
  'https://firebase.google.com/docs/app-distribution',
  'https://github.com/google-gemini/gemini-cli/releases',
  'https://github.com/google-gemini/gemini-api-cli/releases',
  'https://github.com/microsoft/terminal/releases',
  'https://github.com/microsoft/terminal/discussions/16121',
  'https://github.com/anthropics/claude-code',
  'https://claude-code.mintlify.site/',
  'https://github.com/openai/codex',
  'https://learn.chatgpt.com/docs/codex/cli',
  'https://play.google.com/store/apps/details?id=com.google.android.apps.bard',
  'https://play.google.com/store/apps/details?id=com.anthropic.claude',
  'https://play.google.com/store/apps/details?id=com.openai.chatgpt',
  'https://github.com/mjeanhudson-dev'
]);

// 1. Check zero OS username / home-path leakage across all authored files.
// Look for the account as part of a home path (C:\Users\name, /home/name,
// /Users/name) or the literal home directory, rather than the bare name: a
// short account name such as "user" or "dev" also appears in ordinary words
// like "user-select" and would fail the check on any machine using it.
const osUser = os.userInfo().username;
const escapeRe = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const homeDir = os.homedir();
const leakPatterns = [
  new RegExp(`(?:Users|home)[\\\\/]+${escapeRe(osUser)}(?![A-Za-z0-9_.-])`, 'i'),
  ...(homeDir && homeDir.length > 1 ? [new RegExp(escapeRe(homeDir), 'i')] : [])
];
const leaksHome = (text) => leakPatterns.some((re) => re.test(text));
const authoredFiles = ['index.html', 'styles.css', 'app.js', 'server.mjs', 'Start-Workshop.ps1', 'README.md', 'package.json'];
for (const file of authoredFiles) {
  const full = path.join(rootDir, file);
  const text = fs.readFileSync(full, 'utf8');
  assert.equal(leaksHome(text), false, `OS username or home path leaked inside ${file}`);
}
console.log('PASS: Zero OS username leakage across all authored files');

// 2. Check every https:// URL in app.js matches the verified URL set
const appJs = fs.readFileSync(path.join(rootDir, 'app.js'), 'utf8');
const foundUrls = [...new Set(appJs.match(/https:\/\/[^\s'"`<>]+/g) || [])];
assert(foundUrls.length >= 20, `Expected >=20 verified portal URLs, found ${foundUrls.length}`);
for (const u of foundUrls) {
  assert(VERIFIED_URL_SET.has(u), `Unverified URL found in app.js: ${u}`);
}
console.log(`PASS: All ${foundUrls.length} portal URLs in app.js match verified whitelist`);

// 3. Start ephemeral server & verify HTTP + CSRF + read-only probe endpoints
const server = createWorkshopServer();
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const baseUrl = `http://127.0.0.1:${port}`;

try {
  const healthRes = await fetch(`${baseUrl}/health`);
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.status, 'ok');

  const htmlRes = await fetch(`${baseUrl}/`);
  assert.equal(htmlRes.status, 200);
  const html = await htmlRes.text();
  assert(!html.includes('__WORKSHOP_TOKEN__'), 'Placeholder token was not injected');
  const tokenMatch = html.match(/name="workshop-token"\s+content="([a-f0-9]+)"/);
  assert(tokenMatch, 'Missing injected workshop-token meta tag');
  const token = tokenMatch[1];

  const cssRes = await fetch(`${baseUrl}/styles.css`);
  assert.equal(cssRes.status, 200);
  const jsRes = await fetch(`${baseUrl}/app.js`);
  assert.equal(jsRes.status, 200);

  const deniedStatic = await fetch(`${baseUrl}/server.mjs`);
  assert.equal(deniedStatic.status, 404);

  const unauthProbe = await fetch(`${baseUrl}/api/probe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ target: 'overview' })
  });
  assert.equal(unauthProbe.status, 403);

  for (const target of ['overview', 'hooks', 'models', 'prompts', 'auth']) {
    const res = await fetch(`${baseUrl}/api/probe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-workshop-token': token
      },
      body: JSON.stringify({ target })
    });
    assert.equal(res.status, 200, `Probe ${target} failed with ${res.status}`);
    const payload = await res.json();
    assert.equal(payload.target, target);
    const rawJson = JSON.stringify(payload);
    assert.equal(leaksHome(rawJson), false, `OS username or home path leaked inside probe response for ${target}`);
  }

  console.log('PASS: HTTP static allowlist, CSRF token guard, and all 5 live /api/probe endpoints verified');

  // 4. DNS rebinding and cross-origin guards
  const rawRequest = ({ method = 'GET', urlPath = '/', headers = {}, body }) =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
      });
      req.on('error', reject);
      if (body !== undefined) req.write(body);
      req.end();
    });

  const rebindPage = await rawRequest({ urlPath: '/', headers: { Host: `attacker.example:${port}` } });
  assert.equal(rebindPage.status, 421, 'Foreign Host header must not receive index.html');
  assert(!rebindPage.body.includes(token), 'Session token leaked to a foreign Host');

  const rebindProbe = await rawRequest({
    method: 'POST',
    urlPath: '/api/probe',
    headers: { Host: `attacker.example:${port}`, 'Content-Type': 'application/json', 'x-workshop-token': token },
    body: JSON.stringify({ target: 'overview' })
  });
  assert.equal(rebindProbe.status, 421, 'Foreign Host header must not reach /api/probe');

  const crossOrigin = await rawRequest({
    method: 'POST',
    urlPath: '/api/probe',
    headers: {
      Host: `127.0.0.1:${port}`,
      Origin: 'https://evil.example',
      'Content-Type': 'application/json',
      'x-workshop-token': token
    },
    body: JSON.stringify({ target: 'overview' })
  });
  assert.equal(crossOrigin.status, 403, 'Cross-origin probe must be refused even with a token');

  const localhostPage = await rawRequest({ urlPath: '/', headers: { Host: `localhost:${port}` } });
  assert.equal(localhostPage.status, 200);
  const csp = localhostPage.headers['content-security-policy'] || '';
  assert(csp.includes("frame-ancestors 'none'"), 'CSP header missing');
  assert(/script-src 'self' 'sha256-[A-Za-z0-9+/=]+'/.test(csp), 'CSP must hash the inline theme script');

  console.log('PASS: DNS-rebinding Host guard, cross-origin probe guard, and CSP headers verified');

  // 5. A malformed request target must get an error reply, not crash the server.
  const net = await import('node:net');
  const badStatus = await new Promise((resolve) => {
    const sock = net.connect(port, '127.0.0.1');
    let data = '';
    sock.on('data', (c) => { data += c; });
    sock.on('close', () => resolve(data.split('\r\n')[0]));
    sock.on('error', () => resolve(data.split('\r\n')[0]));
    sock.write(`GET http://[ HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
  });
  assert.match(badStatus, /^HTTP\/1\.1 400/, `Malformed URL should get 400, got: ${badStatus}`);
  const stillAlive = await fetch(`${baseUrl}/health`);
  assert.equal(stillAlive.status, 200, 'Server must survive a malformed request target');

  console.log('PASS: Malformed request target answered with 400 and server stays up');
} finally {
  await new Promise((resolve) => server.close(resolve));
}
