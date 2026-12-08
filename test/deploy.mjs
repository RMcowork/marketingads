// The deploy helpers: npm run deploy:check and npm run deploy:vars. Run: npm run test:deploy  (offline: fake providers)
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const WORK = mkdtempSync(join(tmpdir(), 'ad-agents-deploy-'));
const FAKE_PORT = 3125;
const FAKE = `http://127.0.0.1:${FAKE_PORT}`;

const results = [];
const check = (name, ok, detail = '') => { results.push(Boolean(ok)); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? `  (${detail})` : ''}`); };

// A fake Anthropic, OpenAI and Telegram. A key or token with "dead" in it is refused.
const fake = createServer((req, res) => {
  const url = new URL(req.url, FAKE);
  const reply = (status, json) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(json)); };
  req.resume();
  if (url.pathname === '/v1/models' && req.headers['x-api-key']) {
    return /dead/.test(req.headers['x-api-key']) ? reply(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }) : reply(200, { data: [{ id: 'claude-test' }] });
  }
  if (url.pathname === '/v1/models') {
    return /dead/.test(req.headers.authorization ?? '') ? reply(401, { error: { message: 'Your API key has expired.', code: 'expired_secret_key' } }) : reply(200, { data: [] });
  }
  const tg = /^\/bot([^/]+)\/getMe$/.exec(url.pathname);
  if (tg) return /dead/.test(tg[1]) ? reply(401, { ok: false, description: 'Unauthorized' }) : reply(200, { ok: true, result: { username: 'meatlocker_test_bot' } });
  reply(404, {});
});
await new Promise((r) => fake.listen(FAKE_PORT, '127.0.0.1', r));

const SECRETS = {
  APP_PASSWORD: 'Long-Test-Password-#42 "quoted"',
  ANTHROPIC_API_KEY: 'sk-ant-test-deploycheck-good-000000',
  OPENAI_API_KEY: 'sk-test-deploycheck-good-0000000000',
  TELEGRAM: '123456789:TESTtokenTESTtokenTESTtokenTESTtok',
};
// Every run starts from a clean environment: nothing from this machine's shell or .env (the scripts run in WORK).
const base = {
  PATH: process.env.PATH, HOME: process.env.HOME,
  ...SECRETS, IMAGE_PROVIDER: 'openai', TELEGRAM_ALLOWED_CHAT_IDS: '111,222',
  ANTHROPIC_BASE_URL: FAKE, OPENAI_API_BASE: FAKE, TELEGRAM_API_BASE: FAKE,
};
function run(script, extraEnv = {}) {
  return new Promise((done) => {
    const p = spawn('node', [join(ROOT, 'scripts', script)], { cwd: WORK, env: { ...base, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('exit', (code) => done({ code, out, err }));
  });
}
const leaked = (text, secrets) => Object.entries(secrets).filter(([, v]) => text.includes(v) || text.includes(v.split(':')[1] ?? '\u0000')).map(([k]) => k);

try {
  // ---------- deploy:check ----------
  let r = await run('deploy-check.mjs');
  check('deploy:check: a good setup passes (exit 0)', r.code === 0 && /Ready to deploy/.test(r.out), r.out.split('\n').filter((l) => /^FAIL/.test(l)).join(' | '));
  check('…it confirms the password length, each key and the bot', /OK\s+APP_PASSWORD is 31 characters/.test(r.out) && /OK\s+ANTHROPIC_API_KEY is accepted/.test(r.out) && /OK\s+OPENAI_API_KEY is accepted/.test(r.out) && /OK\s+The bot token is accepted \(@meatlocker_test_bot\)/.test(r.out));
  check('…it reminds that only one copy may run per bot', /Only one copy may run per bot/.test(r.out));
  check('…it says the burger photos are not on Railway until copied', /not in git, so Railway has none/.test(r.out));
  check('…it warns that provider addresses other than the real ones must not go to the cloud', /OPENAI_API_BASE points to 127\.0\.0\.1:3125, not api\.openai\.com/.test(r.out) && /ANTHROPIC_BASE_URL points to 127\.0\.0\.1/.test(r.out));
  check('…and it prints no secret', !leaked(r.out + r.err, SECRETS).length, leaked(r.out + r.err, SECRETS).join(','));

  const DEAD = { APP_PASSWORD: 'short8ch', ANTHROPIC_API_KEY: 'sk-ant-test-dead-key-000000000000', OPENAI_API_KEY: 'sk-test-dead-key-00000000000000000', TELEGRAM: '987654321:deadTOKENdeadTOKENdeadTOKENdeadTOK' };
  r = await run('deploy-check.mjs', DEAD);
  check('deploy:check: a short password, dead keys and a dead bot token fail (exit 1)', r.code === 1);
  check('…the password is named, with how to make a new one', /FAIL\s+APP_PASSWORD is 8 characters\. The cloud refuses fewer than 12/.test(r.out));
  check('…each dead key is named', /FAIL\s+ANTHROPIC_API_KEY is refused \(401/.test(r.out) && /FAIL\s+openai refused OPENAI_API_KEY \(401 expired_secret_key/.test(r.out) && /FAIL\s+The bot token is refused/.test(r.out));
  check('…and still no secret is printed (the bot token is in the URL it calls)', !leaked(r.out + r.err, DEAD).length, leaked(r.out + r.err, DEAD).join(','));

  // (the fake driver and mock pictures make this run call nothing: only the address check is looked at)
  r = await run('deploy-check.mjs', { ANTHROPIC_BASE_URL: 'https://api.anthropic.com', OPENAI_API_BASE: 'https://api.openai.com/', TELEGRAM_API_BASE: 'https://api.telegram.org', TELEGRAM: '', AD_AGENT_DRIVER: 'fake', IMAGE_PROVIDER: 'mock' });
  check('deploy:check: an address that is the real provider is not warned about', !/ANTHROPIC_BASE_URL points/.test(r.out) && !/OPENAI_API_BASE points/.test(r.out));

  r = await run('deploy-check.mjs', { AD_AGENT_DRIVER: 'fake', IMAGE_PROVIDER: 'mock' });
  check('deploy:check: test settings (fake agent, mock pictures) fail', r.code === 1 && /FAIL\s+AD_AGENT_DRIVER=fake/.test(r.out) && /FAIL\s+IMAGE_PROVIDER=mock/.test(r.out));

  r = await run('deploy-check.mjs', { TELEGRAM: '', TELEGRAM_BOT_TOKEN: '', APP_PASSWORD: '' });
  check('deploy:check: no password fails; no bot token is fine', r.code === 1 && /FAIL\s+APP_PASSWORD is not set/.test(r.out) && /NOTE\s+No bot token/.test(r.out));

  // ---------- deploy:vars ----------
  r = await run('railway-vars.mjs', { PORT: '3000', DATA_DIR: '/tmp/x', NODE_ENV: 'development', AD_AGENT_DRIVER: 'managed', MAX_RUNS_PER_DAY: '20' });
  const names = r.out.trim().split('\n').map((l) => l.split('=')[0]);
  check('deploy:vars: prints the block when piped', r.code === 0 && names.includes('APP_PASSWORD'), r.err);
  check('…the bot token goes under its current name, from the older TELEGRAM', names.includes('TELEGRAM_BOT_TOKEN') && !names.includes('TELEGRAM'));
  check('…with the allowed chats and the settings that are set', /^TELEGRAM_ALLOWED_CHAT_IDS=111,222$/m.test(r.out) && /^MAX_RUNS_PER_DAY=20$/m.test(r.out));
  check('…adds the cloud settings: the review fails closed, the photos live on the volume', /^AD_REVIEW_FAIL=closed$/m.test(r.out) && /^AD_REFERENCE_DIR=\/app\/data\/references$/m.test(r.out));
  check('…leaves out PORT, NODE_ENV, DATA_DIR, the provider addresses and the agent driver', !names.some((n) => ['PORT', 'NODE_ENV', 'DATA_DIR', 'OPENAI_API_BASE', 'ANTHROPIC_BASE_URL', 'TELEGRAM_API_BASE', 'AD_AGENT_DRIVER'].includes(n)), names.join(','));
  const file = join(WORK, 'vars.env');
  writeFileSync(file, r.out);
  const before = { ...process.env };
  for (const k of names) delete process.env[k];
  process.loadEnvFile(file);
  const back = Object.fromEntries(names.map((k) => [k, process.env[k]]));
  for (const k of names) { if (k in before) process.env[k] = before[k]; else delete process.env[k]; }
  check('…and the block reads back to exactly the same values (a password with spaces, # and quotes too)', back.APP_PASSWORD === SECRETS.APP_PASSWORD && back.ANTHROPIC_API_KEY === SECRETS.ANTHROPIC_API_KEY && back.TELEGRAM_BOT_TOKEN === SECRETS.TELEGRAM, JSON.stringify({ pw: back.APP_PASSWORD === SECRETS.APP_PASSWORD }));

  r = await run('railway-vars.mjs', { APP_PASSWORD: `all'three"quotes\`here-12` });
  check('deploy:vars: a value no quoting can hold is left out with a warning, never written wrong', !/^APP_PASSWORD=/m.test(r.out) && /APP_PASSWORD has characters a Raw Editor line cannot hold/.test(r.err) && !r.err.includes('three"quotes'));

  r = await run('railway-vars.mjs', { AD_REVIEW_FAIL: 'open', AD_REFERENCE_PHOTOS: 'off' });
  check('deploy:vars: an explicit AD_REVIEW_FAIL is kept, and no photo folder when photos are off', /^AD_REVIEW_FAIL=open$/m.test(r.out) && !/AD_REFERENCE_DIR/.test(r.out));
} catch (e) {
  check('the test ran without crashing', false, e?.stack ?? e);
} finally {
  fake.close();
}

const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} passed  (work dir: ${WORK})`);
process.exit(failed ? 1 : 0);
