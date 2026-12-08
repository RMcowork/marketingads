// The picture key is checked before money is spent. Run: npm run test:imagekey  (offline: a fake OpenAI and Gemini)
// Before this check, an expired OpenAI key showed up only after the agent session and the review had been paid for:
// the job then failed at the drawing step with "openai images 401 expired_secret_key". Nothing warned at start-up.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const WORK = mkdtempSync(join(tmpdir(), 'ad-agents-key-'));
const PORT = 3120, FAKE_PORT = 3121, DEAD_PORT = 3122;
const FAKE = `http://127.0.0.1:${FAKE_PORT}`;
const OPENAI_KEY = 'sk-test-imagekey-not-a-real-key-0000';
const GEMINI_KEY = 'AIza-test-imagekey-not-a-real-key-000';

const results = [];
const check = (name, ok, detail = '') => { results.push(Boolean(ok)); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? `  (${detail})` : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- a fake picture provider ----------
let mode = 'ok';
const seen = []; // { method, path, auth, goog }
const OPENAI_ANSWERS = {
  ok: [200, { object: 'list', data: [{ id: 'gpt-image-test' }] }],
  expired: [401, { error: { message: 'Your API key has expired. Create a new API key to continue.', type: 'invalid_request_error', code: 'expired_secret_key' } }],
  wrongkey: [401, { error: { message: 'Incorrect API key provided: sk-proj-********************abcd. You can find your API key at https://platform.openai.com/account/api-keys.', type: 'invalid_request_error', code: 'invalid_api_key' } }],
  scope: [401, { error: { message: 'You have insufficient permissions for this operation. Missing scopes: api.model.read.', type: 'invalid_request_error', code: null } }],
  down: [503, { error: { message: 'The server is overloaded.', type: 'server_error' } }],
};
const GEMINI_ANSWERS = {
  ok: [200, { models: [{ name: 'models/test' }] }],
  invalid: [400, { error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT', details: [{ reason: 'API_KEY_INVALID' }] } }],
  quota: [429, { error: { code: 429, message: 'Quota exceeded.', status: 'RESOURCE_EXHAUSTED' } }],
};
let picture = null; // set once sharp has made one
const fake = createServer((req, res) => {
  const path = new URL(req.url, FAKE).pathname;
  seen.push({ method: req.method, path, auth: req.headers.authorization ?? '', goog: req.headers['x-goog-api-key'] ?? '' });
  req.resume();
  const reply = ([status, body]) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (path === '/v1/models') return reply(OPENAI_ANSWERS[mode] ?? OPENAI_ANSWERS.ok);
  if (path === '/v1beta/models') return reply(GEMINI_ANSWERS[mode] ?? GEMINI_ANSWERS.ok);
  if (path === '/v1/images/generations') {
    return mode === 'ok' ? reply([200, { data: [{ b64_json: picture.toString('base64') }] }]) : reply(OPENAI_ANSWERS[mode] ?? OPENAI_ANSWERS.expired);
  }
  reply([404, { error: { message: 'not found' } }]);
});
await new Promise((r) => fake.listen(FAKE_PORT, '127.0.0.1', r));
const since = (n) => seen.slice(n);

// ---------- the check itself, in this process ----------
// Settings first, then the modules (they read them when loaded). The test runs in a scratch folder, so a local .env is not read.
process.chdir(WORK);
Object.assign(process.env, {
  AD_AGENT_DRIVER: 'fake', IMAGE_PROVIDER: 'openai', OPENAI_API_KEY: OPENAI_KEY, GEMINI_API_KEY: GEMINI_KEY,
  OPENAI_API_BASE: FAKE, GEMINI_API_BASE: FAKE, DATA_DIR: join(WORK, 'unit-data'), TELEGRAM_BOT_TOKEN: '', TELEGRAM: '',
});
const { checkImageKey } = await import('../src/image.mjs');
const { config } = await import('../src/env.mjs');
const { solidJpeg } = await import('../src/overlay.mjs');
picture = await solidJpeg(256);

let n = seen.length;
let k = await checkImageKey({ force: true });
check('OpenAI: an accepted key is ok', k.ok === true, k.reason);
check('OpenAI: the check is GET /v1/models with the key as a Bearer token (free, draws nothing)', since(n).length === 1 && since(n)[0].method === 'GET' && since(n)[0].path === '/v1/models' && since(n)[0].auth === `Bearer ${OPENAI_KEY}`);

mode = 'expired'; n = seen.length;
k = await checkImageKey();
check('an accepted key is not asked about again within 10 minutes', k.ok === true && since(n).length === 0);
k = await checkImageKey({ force: true });
check('OpenAI: an expired key is refused, and the reason names the key and the code', k.ok === false && /OPENAI_API_KEY/.test(k.reason) && /expired_secret_key/.test(k.reason), k.reason);
n = seen.length;
k = await checkImageKey();
check('a refused key is not remembered as good: the next check asks again', k.ok === false && since(n).length === 1);

mode = 'wrongkey';
k = await checkImageKey({ force: true });
check('OpenAI: a wrong key is refused', k.ok === false && /invalid_api_key/.test(k.reason), k.reason);
mode = 'scope';
k = await checkImageKey({ force: true });
check('OpenAI: a restricted key that may not list models is not refused (the draw decides)', k.ok === null, k.reason);
mode = 'down';
k = await checkImageKey({ force: true });
check('OpenAI: a server error is "could not tell", not refused', k.ok === null && /503/.test(k.reason), k.reason);

const realBase = config.openaiApiBase;
config.openaiApiBase = `http://127.0.0.1:${DEAD_PORT}`;
k = await checkImageKey({ force: true });
check('no answer at all (connection refused) is "could not tell", not refused', k.ok === null && /could not reach/.test(k.reason), k.reason);
config.openaiApiBase = realBase;

delete process.env.OPENAI_API_KEY;
n = seen.length;
k = await checkImageKey({ force: true });
check('a missing key is refused without a call', k.ok === false && /OPENAI_API_KEY is not set/.test(k.reason) && since(n).length === 0);
process.env.OPENAI_API_KEY = OPENAI_KEY;

config.imageProvider = 'gemini';
mode = 'ok'; n = seen.length;
k = await checkImageKey({ force: true });
check('Gemini: an accepted key is ok, sent as x-goog-api-key to GET /v1beta/models', k.ok === true && since(n).length === 1 && since(n)[0].path === '/v1beta/models' && since(n)[0].goog === GEMINI_KEY && !since(n)[0].auth);
mode = 'invalid';
k = await checkImageKey({ force: true });
check('Gemini: an invalid key is refused', k.ok === false && /GEMINI_API_KEY/.test(k.reason), k.reason);
mode = 'quota';
k = await checkImageKey({ force: true });
check('Gemini: a quota answer is "could not tell", not refused', k.ok === null, k.reason);

config.imageProvider = 'mock'; n = seen.length;
k = await checkImageKey({ force: true });
check('the mock provider needs no key and makes no call', k.ok === true && since(n).length === 0);
config.imageProvider = 'openai';

// ---------- the whole service ----------
const BASE = `http://localhost:${PORT}`;
const PASSWORD = 'test-password-123';
const FAKE_LOG = join(WORK, 'fake.jsonl');
const env = {
  ...process.env, PORT: String(PORT), APP_PASSWORD: PASSWORD, AD_AGENT_DRIVER: 'fake', IMAGE_PROVIDER: 'openai', IMAGE_MODEL: '',
  OPENAI_API_KEY: OPENAI_KEY, OPENAI_API_BASE: FAKE, FAKE_AGENT_LOG: FAKE_LOG, FAKE_AGENT_DELAY_MS: '100',
  AD_REFERENCE_PHOTOS: 'off', // this test is about the key; the burger photos have their own test (test/references.mjs)
  DATA_DIR: join(WORK, 'data'), TELEGRAM_BOT_TOKEN: '', TELEGRAM: '', NODE_ENV: '',
};
const procs = [];
function start(extra = {}) {
  const p = spawn('node', [join(ROOT, 'src/server.mjs')], { cwd: WORK, env: { ...env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
  procs.push(p);
  let out = '';
  p.stdout.on('data', (d) => { out += d; });
  p.stderr.on('data', (d) => { out += d; });
  p.log = () => out;
  p.done = new Promise((r) => p.on('exit', (code) => r(code)));
  return p;
}
async function up(p) {
  for (let i = 0; i < 40; i++) { try { await fetch(`${BASE}/health`); return; } catch { await sleep(150); } }
  throw new Error(`the server did not start:\n${p.log()}`);
}
async function logShows(p, re) { for (let i = 0; i < 30; i++) { if (re.test(p.log())) return true; await sleep(100); } return false; }
const auth = { authorization: 'Basic ' + Buffer.from(`x:${PASSWORD}`).toString('base64') };
const get = (path) => fetch(BASE + path, { headers: auth });
const post = (path, body) => fetch(BASE + path, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(body) });
async function until(id) {
  for (let i = 0; i < 80; i++) { const j = await (await get(`/api/ads/${id}`)).json(); if (j.status !== 'working') return j; await sleep(150); }
  throw new Error(`job ${id} did not finish`);
}
const agentOps = () => (existsSync(FAKE_LOG) ? readFileSync(FAKE_LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l).op) : []);
const count = (op) => agentOps().filter((o) => o === op).length;
const REQUEST = 'מודעה ליום חמישי: סמאש אוניון בורגר, מבשרת ציון';

try {
  // An insecure provider address is refused: the key would travel in clear text.
  const insecure = start({ PORT: String(DEAD_PORT), OPENAI_API_BASE: 'http://example.com' });
  check('the server refuses to start with an http OPENAI_API_BASE', (await insecure.done) === 1 && /OPENAI_API_BASE must be https/.test(insecure.log()));

  // A dead key: a warning at start-up, and a new ad stops before the agent runs.
  mode = 'expired';
  let server = start();
  await up(server);
  check('start-up: a dead key is reported in the log', await logShows(server, /\[config\] openai refused OPENAI_API_KEY \(401 expired_secret_key/), server.log().split('\n').find((l) => l.includes('[config]')));
  check('start-up: the service still runs (the health check passes)', (await fetch(`${BASE}/health`)).status === 200);

  n = seen.length;
  let job = await until((await (await post('/api/ads', { request: REQUEST })).json()).id);
  check('a new ad with a dead key fails', job.status === 'failed', job.status);
  check('…and says why and what to do', /expired_secret_key/.test(job.error ?? '') && /nothing was spent/.test(job.error ?? '') && /OPENAI_API_KEY/.test(job.error ?? ''), job.error);
  check('…before any agent session was created (nothing paid for)', count('create') === 0, agentOps().join(','));
  check('…and without trying to draw', !since(n).some((r) => r.path === '/v1/images/generations'));

  mode = 'wrongkey';
  job = await until((await (await post('/api/ads', { request: REQUEST })).json()).id);
  check('a refused key echoed back by the provider never reaches the owner', job.status === 'failed' && !/sk-proj|abcd/.test(job.error ?? '') && /\[redacted\]/.test(job.error ?? ''), job.error);

  // A good key: the ad is made, and the picture is drawn through the same provider address.
  mode = 'ok'; n = seen.length;
  job = await until((await (await post('/api/ads', { request: REQUEST })).json()).id);
  check('with a working key the ad is made as before', job.status === 'draft' && job.image?.count === 1, job.error ?? job.status);
  check('…the key was checked, then the picture drawn', since(n).map((r) => r.path).join(',') === '/v1/models,/v1/images/generations', since(n).map((r) => r.path).join(','));
  check('…and the picture is served', (await get(job.image.url)).headers.get('content-type') === 'image/jpeg');
  const draftId = job.id;

  // The key dies while the service is down; it starts again with the same drafts.
  server.kill(); await server.done;
  mode = 'expired';
  server = start();
  await up(server);
  await logShows(server, /\[config\] openai refused/);

  const turnsBefore = count('turn');
  job = await until((await (await post(`/api/ads/${draftId}/reply`, { text: 'קצר יותר' })).json()).id);
  check('a copy-only change needs no picture, so it still goes ahead with a dead key', job.status === 'draft' && count('turn') === turnsBefore + 1, job.error ?? job.status);

  const turnsMid = count('turn');
  job = await until((await (await post(`/api/ads/${draftId}/reply`, { text: '', redraw: true })).json()).id);
  check('"New picture" with a dead key fails before the agent turn', job.status === 'failed' && count('turn') === turnsMid && /OPENAI_API_KEY/.test(job.error ?? ''), job.error ?? job.status);
  check('…and the draft keeps its picture', job.image?.count === 1);
} catch (e) {
  check('the test ran without crashing', false, e?.stack ?? e);
} finally {
  for (const p of procs) p.kill();
  fake.close();
}

const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} passed  (work dir: ${WORK})`);
process.exit(failed ? 1 : 0);
