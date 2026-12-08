// Composes the image prompt from three layers (prompts/image-prompt.md), plus a line about the reference photos when
// there are any, and draws it through the configured provider. draw(prompt, aspect, options) returns JPEG bytes.
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { config, ROOT } from './env.mjs';
import { warn } from './log.mjs';
import { overlayActive, solidJpeg } from './overlay.mjs';

const OPENAI_SIZES = { square: '1024x1024', portrait: '1024x1536', landscape: '1536x1024' };
const GEMINI_RATIOS = { square: '1:1', portrait: '2:3', landscape: '3:2' };
const SHAPE = { square: 'Square', portrait: 'Vertical', landscape: 'Wide' };

export function brandLayer() {
  const f = join(ROOT, 'prompts/image-brand-layer.txt');
  return existsSync(f) ? readFileSync(f, 'utf8').trim() : '';
}

// ---------- reference photos of the real burgers ----------
// The image model draws a burger from words, so it draws a generic one. When the restaurant has a photo of the
// burger the ad is about, that photo goes with the prompt, and the model draws that burger in the brand's style.
// The list is assets/references/references.json. A photo is used only while its burger is on the menu in the facts.

/** The burgers that have a reference photo: { name, file, match[] }. Empty when the list is missing or broken. */
export function referenceList() {
  try {
    const list = JSON.parse(readFileSync(join(ROOT, 'assets/references/references.json'), 'utf8')).burgers;
    return (Array.isArray(list) ? list : [])
      .filter((b) => b && typeof b.name === 'string' && typeof b.file === 'string' && /^[\w.-]+\.(jpe?g|png|webp)$/i.test(b.file))
      .map((b) => ({ name: b.name, file: b.file, match: (Array.isArray(b.match) ? b.match : []).concat(b.name).map((m) => String(m).toLowerCase()) }));
  } catch { return []; }
}

/** For the start-up log: which listed photos are in AD_REFERENCE_DIR and which are not. */
export function referenceStatus() {
  const list = referenceList();
  return { found: list.filter((b) => existsSync(join(config.referenceDir, b.file))), missing: list.filter((b) => !existsSync(join(config.referenceDir, b.file))) };
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const firstAt = (text, words) => Math.min(...words.map((w) => { const m = new RegExp(`\\b${escapeRe(w)}`, 'i').exec(text); return m ? m.index : Infinity; }));

/**
 * The reference photos for one ad: the burgers named in the picture's scene, or else in facts_used and the headline.
 * At most two (the "two burgers" shot), in the order the scene names them. Only for OpenAI, only for burgers that are
 * on the menu in `facts`, and only photos that are really there.
 * @returns {{ name: string, file: string, path: string }[]}
 */
export function pickReferences(brief, facts) {
  if (!config.referencePhotos || config.imageProvider !== 'openai') return [];
  const menu = String(facts ?? '').toLowerCase();
  const burgers = referenceList().filter((b) => menu.includes(b.name.toLowerCase()) && existsSync(join(config.referenceDir, b.file)));
  const named = (text) => burgers.map((b) => ({ b, at: firstAt(String(text ?? ''), b.match) })).filter((x) => x.at !== Infinity).sort((x, y) => x.at - y.at).map((x) => x.b);
  let hits = named(brief?.image?.scene);
  if (!hits.length) hits = named(`${(Array.isArray(brief?.facts_used) ? brief.facts_used : []).join(' ')} ${brief?.copy?.headline ?? ''}`);
  return hits.slice(0, 2).map((b) => ({ name: b.name, file: b.file, path: join(config.referenceDir, b.file) }));
}

/** The sentence that tells the model what the attached photos are for: the burger, not the photo's look. */
export function referenceLayer(refs) {
  if (!refs?.length) return '';
  const which = refs.length === 1
    ? `The attached photo shows the real ${refs[0].name} from this restaurant. Draw exactly this burger`
    : `The attached photos show the real ${refs[0].name} (first photo) and ${refs[1].name} (second photo) from this restaurant. Draw exactly these burgers`;
  return `${which}: the same bun, patty, cheese, sauce and toppings, stacked in the same order and in the same amounts. Take only the burger from the photo: its pale grey background, its flat light and its camera angle are not used. The setting, the light and the angle are the ones described above.`;
}

export function composePrompt(image, refs = []) {
  const shape = SHAPE[image.aspect] ?? 'Square';
  const avoid = (image.avoid ?? []).map((s) => String(s).trim()).filter(Boolean);
  const avoidLine = avoid.length ? ` Do not include: ${avoid.join(', ')}.` : '';
  const text = String(image.text_in_image ?? '').trim();
  // The logo goes at the top and the headline at the bottom (src/overlay.mjs): keep both strips empty.
  const room = overlayActive() ? ' Keep the top fifth and the bottom fifth of the frame free of the subject, plain counter and wall only, because a logo and a headline are added there afterwards.' : '';
  const format = text
    ? `${shape} composition with the subject centred and a little room at the edges for cropping.${room} Render this text once, exactly as written, large and clearly legible: "${text}". No other text, letters, numbers, logos or watermarks.${avoidLine}`
    : `${shape} composition with the subject centred and a little room at the edges for cropping.${room} No text, letters, numbers, logos or watermarks anywhere in the image.${avoidLine}`;
  return [brandLayer(), String(image.scene ?? '').trim(), referenceLayer(refs), format].filter(Boolean).join('\n\n');
}

async function drawOpenAIWithPhotos(prompt, aspect, refs) {
  // The edits endpoint with the photos as data URLs (up to 16 for GPT image models; we send at most 2).
  const images = refs.map((r) => ({ image_url: `data:image/${/\.png$/i.test(r.file) ? 'png' : /\.webp$/i.test(r.file) ? 'webp' : 'jpeg'};base64,${readFileSync(r.path).toString('base64')}` }));
  const res = await fetch(`${config.openaiApiBase}/v1/images/edits`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: config.imageModel, prompt, images, size: OPENAI_SIZES[aspect] ?? OPENAI_SIZES.square, quality: config.imageQuality, output_format: 'jpeg', n: 1 }),
    signal: AbortSignal.timeout(180_000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(`openai image edits ${res.status}: ${JSON.stringify(json).slice(0, 200)}`); e.status = res.status; throw e; }
  const b64 = json.data?.[0]?.b64_json;
  if (!b64) throw new Error('openai image edits: no b64_json in response');
  return { bytes: Buffer.from(b64, 'base64'), usage: json.usage ?? null };
}

async function drawOpenAI(prompt, aspect) {
  const res = await fetch(`${config.openaiApiBase}/v1/images/generations`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: config.imageModel, prompt, size: OPENAI_SIZES[aspect] ?? OPENAI_SIZES.square, quality: config.imageQuality, output_format: 'jpeg', n: 1 }),
    signal: AbortSignal.timeout(180_000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(`openai images ${res.status}: ${JSON.stringify(json).slice(0, 200)}`); e.status = res.status; throw e; }
  const b64 = json.data?.[0]?.b64_json;
  if (!b64) throw new Error('openai images: no b64_json in response');
  return { bytes: Buffer.from(b64, 'base64'), usage: json.usage ?? null };
}

async function drawGemini(prompt, aspect) {
  // Port of the Nano Banana adapter in prompts/image-prompt.md. Less tested than the OpenAI adapter.
  const res = await fetch(`${config.geminiApiBase}/v1beta/interactions`, {
    method: 'POST',
    headers: { 'x-goog-api-key': process.env.GEMINI_API_KEY ?? '', 'content-type': 'application/json' },
    body: JSON.stringify({ model: config.imageModel, input: prompt, response_format: { type: 'image', mime_type: 'image/jpeg', aspect_ratio: GEMINI_RATIOS[aspect] ?? '1:1', image_size: '1K' } }),
    signal: AbortSignal.timeout(180_000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(`gemini images ${res.status}: ${JSON.stringify(json).slice(0, 200)}`); e.status = res.status; throw e; }
  const b64 = json.output_image?.data;
  if (!b64) throw new Error('gemini images: no output_image.data in response');
  return { bytes: Buffer.from(b64, 'base64'), usage: null };
}

// ---------- is the picture key alive? ----------
// A picture is drawn last, after the agent session and the review have been paid for. An expired or revoked key
// would only show up then. So the key is checked first, with a call that costs nothing: listing the models.
const KEY_OK_MS = 10 * 60_000; // an accepted key is not asked about again for 10 minutes
let keyOkUntil = 0;

/**
 * Asks the picture provider whether it accepts the key. Free: OpenAI GET /v1/models, Gemini GET /v1beta/models.
 * @returns {Promise<{ ok: true|false|null, reason: string }>}
 *   true: accepted (or a provider with no key, such as mock). false: missing or refused, so no picture can be drawn.
 *   null: could not tell (no network, a timeout, a server error, a key that may not list models): go ahead.
 */
export async function checkImageKey({ force = false } = {}) {
  const provider = config.imageProvider;
  if (provider !== 'openai' && provider !== 'gemini') return { ok: true, reason: '' };
  if (!force && Date.now() < keyOkUntil) return { ok: true, reason: '' };
  const name = provider === 'openai' ? 'OPENAI_API_KEY' : 'GEMINI_API_KEY';
  const key = process.env[name];
  if (!key) return { ok: false, reason: `${name} is not set` };
  let res, json;
  try {
    res = provider === 'openai'
      ? await fetch(`${config.openaiApiBase}/v1/models`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(8000) })
      : await fetch(`${config.geminiApiBase}/v1beta/models?pageSize=1`, { headers: { 'x-goog-api-key': key }, signal: AbortSignal.timeout(8000) });
    json = await res.json().catch(() => ({}));
  } catch (e) {
    return { ok: null, reason: `could not reach ${provider} to check ${name}: ${e?.message ?? e}` };
  }
  if (res.ok) { keyOkUntil = Date.now() + KEY_OK_MS; return { ok: true, reason: '' }; }
  keyOkUntil = 0;
  const err = json?.error ?? {};
  const detail = [typeof err.code === 'string' ? err.code : err.status, err.message].filter(Boolean).join(': ').replace(/\s+/g, ' ').slice(0, 120);
  const said = `${res.status}${detail ? ` ${detail}` : ''}`;
  // Refused means the key itself is bad: wrong, expired or revoked. A restricted OpenAI key that may draw but not
  // list models also gets a 401 ("insufficient permissions"); that one is not refused, the draw decides.
  const refused = provider === 'openai'
    ? res.status === 401 && !/insufficient permissions|missing scope/i.test(String(err.message ?? ''))
    : /API_KEY_INVALID|API_KEY_EXPIRED|API key (not valid|expired)/i.test(JSON.stringify(json));
  return refused ? { ok: false, reason: `${provider} refused ${name} (${said})` } : { ok: null, reason: `${provider} answered the key check with ${said}` };
}

// A 1x1 white JPEG, for tests.
const MOCK_JPEG = Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/yQALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==', 'base64');

/**
 * Draws the picture. With `references` (OpenAI only), the photos go along and `prompt` must already say what they
 * are for (composePrompt(image, refs)). If OpenAI will not take the photos (a request it rejects as such, not a key or
 * quota problem), the picture is drawn without them from `fallbackPrompt`, so an ad never fails because of a photo.
 * @returns {Promise<{bytes: Buffer, usage: object|null, references: string[], referenceError?: string}>}
 *   references: the names of the burgers whose photos were really used.
 */
export async function draw(prompt, aspect, { references = [], fallbackPrompt = prompt } = {}) {
  switch (config.imageProvider) {
    case 'openai':
      if (references.length) {
        try {
          return { ...(await drawOpenAIWithPhotos(prompt, aspect, references)), references: references.map((r) => r.name) };
        } catch (e) {
          if (![400, 404, 415, 422].includes(e.status)) throw e;
          warn(`the reference photos were not accepted, drawing without them: ${e.message}`);
          return { ...(await drawOpenAI(fallbackPrompt, aspect)), references: [], referenceError: String(e.message).slice(0, 200) };
        }
      }
      return { ...(await drawOpenAI(prompt, aspect)), references: [] };
    case 'gemini': return drawGemini(prompt, aspect);
    case 'mock': return { bytes: Number(process.env.MOCK_IMAGE_PX) > 1 ? await solidJpeg(Number(process.env.MOCK_IMAGE_PX)) : MOCK_JPEG, usage: null };
    default: throw new Error(`unknown IMAGE_PROVIDER "${config.imageProvider}" (openai | gemini | mock)`);
  }
}
