// Composes the image prompt from three layers (prompts/image-prompt.md) and draws it
// through the configured provider. draw(prompt, aspect) returns JPEG bytes.
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { config, ROOT } from './env.mjs';
import { overlayActive, solidJpeg } from './overlay.mjs';

const OPENAI_SIZES = { square: '1024x1024', portrait: '1024x1536', landscape: '1536x1024' };
const GEMINI_RATIOS = { square: '1:1', portrait: '2:3', landscape: '3:2' };
const SHAPE = { square: 'Square', portrait: 'Vertical', landscape: 'Wide' };

export function brandLayer() {
  const f = join(ROOT, 'prompts/image-brand-layer.txt');
  return existsSync(f) ? readFileSync(f, 'utf8').trim() : '';
}

export function composePrompt(image) {
  const shape = SHAPE[image.aspect] ?? 'Square';
  const avoid = (image.avoid ?? []).map((s) => String(s).trim()).filter(Boolean);
  const avoidLine = avoid.length ? ` Do not include: ${avoid.join(', ')}.` : '';
  const text = String(image.text_in_image ?? '').trim();
  // The logo goes at the top and the headline at the bottom (src/overlay.mjs): keep both strips empty.
  const room = overlayActive() ? ' Keep the top fifth and the bottom fifth of the frame free of the subject, plain counter and wall only, because a logo and a headline are added there afterwards.' : '';
  const format = text
    ? `${shape} composition with the subject centred and a little room at the edges for cropping.${room} Render this text once, exactly as written, large and clearly legible: "${text}". No other text, letters, numbers, logos or watermarks.${avoidLine}`
    : `${shape} composition with the subject centred and a little room at the edges for cropping.${room} No text, letters, numbers, logos or watermarks anywhere in the image.${avoidLine}`;
  return [brandLayer(), String(image.scene ?? '').trim(), format].filter(Boolean).join('\n\n');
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

/** @returns {Promise<{bytes: Buffer, usage: object|null}>} */
export async function draw(prompt, aspect) {
  switch (config.imageProvider) {
    case 'openai': return drawOpenAI(prompt, aspect);
    case 'gemini': return drawGemini(prompt, aspect);
    case 'mock': return { bytes: Number(process.env.MOCK_IMAGE_PX) > 1 ? await solidJpeg(Number(process.env.MOCK_IMAGE_PX)) : MOCK_JPEG, usage: null };
    default: throw new Error(`unknown IMAGE_PROVIDER "${config.imageProvider}" (openai | gemini | mock)`);
  }
}
