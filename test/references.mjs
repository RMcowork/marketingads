// The real burger photos go to the image model as references. Run: npm run test:references  (offline: a fake OpenAI)
// Before this, the image model drew every burger from words only, so pictures showed a generic burger, not MeatLocker's.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import sharp from 'sharp';

const ROOT = resolve(import.meta.dirname, '..');
const WORK = mkdtempSync(join(tmpdir(), 'ad-agents-refs-'));
const PORT = 3123, FAKE_PORT = 3124;
const FAKE = `http://127.0.0.1:${FAKE_PORT}`;
const KEY = 'sk-test-references-not-a-real-key-0000';

const results = [];
const check = (name, ok, detail = '') => { results.push(Boolean(ok)); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? `  (${detail})` : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Test photos of our own, one colour per burger, in a folder of their own. The client's real photos are not in git.
const PHOTOS = join(WORK, 'photos');
mkdirSync(PHOTOS);
const photo = (color) => sharp({ create: { width: 64, height: 48, channels: 3, background: color } }).jpeg().toBuffer();
const BYTES = { 'double-cheeseburger.jpg': await photo('#c08040'), 'smash-onion-burger.jpg': await photo('#804020'), 'mushroom-burger.jpg': await photo('#605040') };
for (const [f, b] of Object.entries(BYTES)) writeFileSync(join(PHOTOS, f), b);
const dataUrl = (f) => `data:image/jpeg;base64,${BYTES[f].toString('base64')}`;

// ---------- in this process ----------
process.chdir(WORK);
Object.assign(process.env, { AD_AGENT_DRIVER: 'fake', IMAGE_PROVIDER: 'openai', OPENAI_API_KEY: KEY, OPENAI_API_BASE: FAKE, AD_REFERENCE_DIR: PHOTOS, AD_REFERENCE_PHOTOS: 'on', DATA_DIR: join(WORK, 'unit-data'), TELEGRAM_BOT_TOKEN: '', TELEGRAM: '' });
const { referenceList, pickReferences, composePrompt } = await import('../src/image.mjs');
const { config } = await import('../src/env.mjs');
const { facts } = await import('../src/ads.mjs');
const FACTS = facts();
const names = (refs) => refs.map((r) => r.name).join(', ');

// The list that is committed (assets/references/references.json).
const list = referenceList();
check('the photo list names the three burgers on the menu', names(list) === 'Mushroom Burger, Double Cheeseburger, Smash Onion Burger', names(list));
check('every burger in the list is on the menu in prompts/facts.md', list.every((b) => FACTS.includes(b.name)));
check('no photo of a burger with bacon, pork or ham is listed', !/bacon|pork|ham\b|חזיר|בייקון/i.test(readFileSync(join(ROOT, 'assets/references/references.json'), 'utf8').replace(/"about":.*\n/, '')));
check('the photos themselves are git-ignored (the repository is public), the list is not', /^assets\/references\/\*$/m.test(readFileSync(join(ROOT, '.gitignore'), 'utf8')) && /^!assets\/references\/references\.json$/m.test(readFileSync(join(ROOT, '.gitignore'), 'utf8')));

// Which photo goes with which ad.
const brief = (scene, factsUsed = [], headline = '') => ({ image: { scene, aspect: 'square', text_in_image: '', avoid: [] }, facts_used: factsUsed, copy: { headline } });
check('the burger named in the scene gets its photo', names(pickReferences(brief('A double cheeseburger on a glossy brioche bun, two seared patties.'), FACTS)) === 'Double Cheeseburger');
check('the path is the photo in AD_REFERENCE_DIR', pickReferences(brief('A smash onion burger, close.'), FACTS)[0]?.path === join(PHOTOS, 'smash-onion-burger.jpg'));
check('two burgers: both photos, in the order the scene names them', names(pickReferences(brief('Two burgers side by side: a Smash Onion Burger on the left and a mushroom burger on the right.'), FACTS)) === 'Smash Onion Burger, Mushroom Burger');
check('never more than two photos', pickReferences(brief('A mushroom burger, a double cheeseburger and a smash onion burger in a row.'), FACTS).length === 2);
check('no burger in the scene: the one in facts_used is used', names(pickReferences(brief('A tall burger on a slate board, steam rising.', ['Mushroom Burger ₪56']), FACTS)) === 'Mushroom Burger');
check('no burger named anywhere: no photo, drawn as before', pickReferences(brief('Golden fries and a milkshake on a slate board.', ['Fries ₪18']), FACTS).length === 0);
check('a burger that is no longer on the menu gets no photo', pickReferences(brief('A mushroom burger, close.'), FACTS.replace(/Mushroom Burger/g, 'Veggie Burger')).length === 0);
config.referenceDir = join(WORK, 'empty');
check('a missing photo file: no photo, drawn as before', pickReferences(brief('A double cheeseburger.'), FACTS).length === 0);
config.referenceDir = PHOTOS;
config.imageProvider = 'gemini';
check('Gemini gets no photos (only the OpenAI adapter sends them)', pickReferences(brief('A double cheeseburger.'), FACTS).length === 0);
config.imageProvider = 'openai'; config.referencePhotos = false;
check('AD_REFERENCE_PHOTOS=off: no photos', pickReferences(brief('A double cheeseburger.'), FACTS).length === 0);
config.referencePhotos = true;

// The prompt says what the photo is for: the burger, not the photo's grey studio look.
const image = brief('A double cheeseburger on a charcoal slate board, warm rim light.').image;
const plain = composePrompt(image);
const withPhoto = composePrompt(image, pickReferences(brief(image.scene), FACTS));
check('without photos the prompt does not mention one', !/attached photo/i.test(plain));
check('with a photo the prompt names the burger and keeps the brand look', /attached photo shows the real Double Cheeseburger/.test(withPhoto) && /pale grey background, its flat light and its camera angle are not used/.test(withPhoto));
check('the photo line sits between the scene and the format line, and the rest is unchanged', withPhoto.replace(/\n\nThe attached photo[^\n]*/, '') === plain && withPhoto.indexOf('attached photo') > withPhoto.indexOf('charcoal slate board') && withPhoto.indexOf('attached photo') < withPhoto.indexOf('composition with the subject'));
const two = composePrompt(image, pickReferences(brief('A smash onion burger beside a mushroom burger.'), FACTS));
check('two photos are told apart in the prompt', /real Smash Onion Burger \(first photo\) and Mushroom Burger \(second photo\)/.test(two));

// ---------- a fake OpenAI ----------
let mode = 'ok';
const calls = []; // { path, body }
let picture = await sharp({ create: { width: 256, height: 256, channels: 3, background: '#301010' } }).jpeg().toBuffer();
const fake = createServer((req, res) => {
  const path = new URL(req.url, FAKE).pathname;
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    let body = null; try { body = raw ? JSON.parse(raw) : null; } catch { /* not JSON */ }
    calls.push({ path, body, auth: req.headers.authorization });
    const reply = (status, json) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(json)); };
    if (path === '/v1/models') return reply(200, { data: [{ id: 'gpt-image-test' }] });
    if (path === '/v1/images/edits') {
      if (mode === 'reject-photos') return reply(400, { error: { message: "Unknown parameter: 'images'.", type: 'invalid_request_error', code: 'unknown_parameter' } });
      if (mode === 'quota') return reply(429, { error: { message: 'You exceeded your current quota.', type: 'insufficient_quota', code: 'insufficient_quota' } });
    }
    if (path === '/v1/images/edits' || path === '/v1/images/generations') return reply(200, { data: [{ b64_json: picture.toString('base64') }], usage: { input_tokens: 10 } });
    reply(404, { error: { message: 'not found' } });
  });
});
await new Promise((r) => fake.listen(FAKE_PORT, '127.0.0.1', r));

// ---------- the whole service ----------
const BASE = `http://localhost:${PORT}`;
const PASSWORD = 'test-password-123';
const DATA = join(WORK, 'data');
const env = {
  ...process.env, PORT: String(PORT), APP_PASSWORD: PASSWORD, AD_AGENT_DRIVER: 'fake', IMAGE_PROVIDER: 'openai', IMAGE_MODEL: '',
  OPENAI_API_KEY: KEY, OPENAI_API_BASE: FAKE, AD_REFERENCE_DIR: PHOTOS, FAKE_AGENT_DELAY_MS: '100', DATA_DIR: DATA, TELEGRAM_BOT_TOKEN: '', TELEGRAM: '', NODE_ENV: '',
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
const auth = { authorization: 'Basic ' + Buffer.from(`x:${PASSWORD}`).toString('base64') };
const get = (path) => fetch(BASE + path, { headers: auth });
const post = (path, body) => fetch(BASE + path, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(body) });
async function newAd() {
  const { id } = await (await post('/api/ads', { request: 'מודעה ליום שישי: דאבל צ׳יזבורגר, מבשרת ציון' })).json();
  for (let i = 0; i < 80; i++) { const j = await (await get(`/api/ads/${id}`)).json(); if (j.status !== 'working') return j; await sleep(150); }
  throw new Error(`job ${id} did not finish`);
}
const stored = (id) => JSON.parse(readFileSync(join(DATA, 'ads', `${id}.json`), 'utf8'));
const drawCalls = (from) => calls.slice(from).filter((c) => c.path.startsWith('/v1/images/'));

try {
  // Start-up: say which photos are here. Leave one out to see the warning.
  const partial = join(WORK, 'partial');
  mkdirSync(partial);
  for (const f of ['double-cheeseburger.jpg', 'smash-onion-burger.jpg']) writeFileSync(join(partial, f), BYTES[f]);
  let server = start({ AD_REFERENCE_DIR: partial });
  await up(server);
  await sleep(300);
  check('start-up: the photos that are here are listed', /reference photos: Double Cheeseburger, Smash Onion Burger/.test(server.log()));
  check('start-up: a missing photo is a warning that names it', /\[config\] no reference photo for Mushroom Burger \(mushroom-burger\.jpg\)/.test(server.log()));
  server.kill(); await server.done;

  server = start();
  await up(server);

  // The fake agent's brief is a double cheeseburger.
  let n = calls.length;
  let job = await newAd();
  let draws = drawCalls(n);
  check('a new ad is drawn as usual', job.status === 'draft' && job.image?.count === 1, job.error ?? job.status);
  check('…through the edits endpoint, once, with the photo of that burger', draws.length === 1 && draws[0].path === '/v1/images/edits' && draws[0].body?.images?.length === 1 && draws[0].body.images[0].image_url === dataUrl('double-cheeseburger.jpg'), draws.map((c) => c.path).join(','));
  check('…with the same size, quality and format as before', draws[0]?.body?.size === '1024x1024' && draws[0]?.body?.quality === 'medium' && draws[0]?.body?.output_format === 'jpeg' && draws[0]?.body?.n === 1);
  check('…and the prompt tells the model what the photo is for', /attached photo shows the real Double Cheeseburger/.test(draws[0]?.body?.prompt ?? ''));
  let rec = stored(job.id).images[0];
  check('the job file records which photo was used, and the prompt that went with it', rec.references?.join() === 'Double Cheeseburger' && /attached photo/.test(rec.prompt));
  check('the log says the picture was drawn from the photo', /drawn \([^)]*from the photo of the Double Cheeseburger/.test(server.log()));

  // OpenAI refuses the photos themselves (here: an API that does not know the field): the ad is drawn without them.
  mode = 'reject-photos'; n = calls.length;
  job = await newAd();
  draws = drawCalls(n);
  check('photos refused: the ad is still made', job.status === 'draft' && job.image?.count === 1, job.error ?? job.status);
  check('…by drawing once more without them, from the plain prompt', draws.map((c) => c.path).join(',') === '/v1/images/edits,/v1/images/generations' && !/attached photo/i.test(draws[1]?.body?.prompt ?? 'attached photo'));
  rec = stored(job.id).images[0];
  check('…and the job file says no photo was used, and why', rec.references?.length === 0 && /400/.test(rec.referenceError ?? '') && !/attached photo/.test(rec.prompt));
  check('…and the log warns', /reference photos were not accepted, drawing without them/.test(server.log()));

  // A quota or key problem is not about the photos: no second, photo-less try that would fail the same way.
  mode = 'quota'; n = calls.length;
  job = await newAd();
  draws = drawCalls(n);
  check('a quota error still fails the ad, without a pointless second try', job.status === 'failed' && draws.length === 1 && /429/.test(job.error ?? ''), job.error);
  mode = 'ok';
  server.kill(); await server.done;

  // Switched off: drawn from words only, as before.
  server = start({ AD_REFERENCE_PHOTOS: 'off' });
  await up(server);
  n = calls.length;
  job = await newAd();
  draws = drawCalls(n);
  check('AD_REFERENCE_PHOTOS=off: drawn with the generations endpoint and no photo', job.status === 'draft' && draws.map((c) => c.path).join(',') === '/v1/images/generations' && !draws[0]?.body?.images);
  check('…and the start-up log does not talk about photos', !/reference photo/.test(server.log()));
} catch (e) {
  check('the test ran without crashing', false, e?.stack ?? e);
} finally {
  for (const p of procs) p.kill();
  fake.close();
}

const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} passed  (work dir: ${WORK})`);
process.exit(failed ? 1 : 0);
