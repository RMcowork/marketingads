// Ad jobs. One Managed Agents session per job. A job starts from a request, runs in the background,
// and ends as a draft (brief + picture), a question from the agent, or a failure. Revisions go into
// the same session, so the agent remembers the brand sheet, the facts and its last brief.
// State on disk: <DATA_DIR>/ads/<id>.json, with the pictures next to it.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { config, ROOT } from './env.mjs';
import { info, warn, redact } from './log.mjs';
import { composeCaption } from './brief.mjs';
import { composePrompt, draw, checkImageKey, pickReferences } from './image.mjs';
import { brandImage } from './overlay.mjs';
import { reviewEnabled, reviewOffReason, reviewBrief, reviewMessage, formatProblems } from './review.mjs';

const driver = config.adAgentDriver === 'fake' ? await import('./agent-fake.mjs') : await import('./agent.mjs');

export const ADS_DIR = join(config.dataDir, 'ads');
mkdirSync(ADS_DIR, { recursive: true });

/** Sent into the session when the "new picture" box is ticked. */
export const REDRAW_TEXT = 'New picture, please: draw a new picture for the same ad (set redraw_image to true). Keep the copy unless it has to change.';
const CAPTION_LIMIT = 2200; // Instagram's caption limit; the copy itself is far shorter

/** An error the API returns as-is, with its HTTP status. */
export class UserError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// ---------- the kickoff message (prompts/kickoff-message.md) ----------
const read = (rel) => { const f = join(ROOT, rel); return existsSync(f) ? readFileSync(f, 'utf8') : ''; };
const stripNotes = (md) => md.split('\n').filter((l) => !l.trimStart().startsWith('>')).join('\n').trim();

export const brandSheet = () => stripNotes(read('prompts/brand-sheet.md'));
export const brandName = () => /^#\s*Brand sheet:\s*(.+)$/m.exec(read('prompts/brand-sheet.md'))?.[1]?.trim() ?? '';

/** prompts/facts.md below its "---" line, after a line with today's date in the configured time zone. */
export function facts() {
  const raw = read('prompts/facts.md');
  const i = raw.indexOf('\n---');
  const body = (i >= 0 ? raw.slice(i + 4) : raw).trim();
  const now = new Date();
  const weekday = new Intl.DateTimeFormat('en-GB', { timeZone: config.timezone, weekday: 'long' }).format(now);
  const ymd = new Intl.DateTimeFormat('en-CA', { timeZone: config.timezone }).format(now);
  return `Today: ${weekday} ${ymd}. Time zone: ${config.timezone}.\n${body}`;
}
export const kickoff = (request, ctx) => `<brand_sheet>\n${ctx.brandSheet}\n</brand_sheet>\n\n<facts>\n${ctx.facts}\n</facts>\n\n<request>\n${request}\n</request>`;
export const replyMessage = (text) => `<reply>\n${text}\n</reply>`;

// ---------- storage ----------
const ID = /^ad_[a-z0-9]{6,12}_[a-f0-9]{6}$/;
export const validId = (id) => ID.test(String(id ?? ''));
const jobFile = (id) => join(ADS_DIR, `${id}.json`);
const saveJob = (job) => { job.updatedAt = new Date().toISOString(); writeFileSync(jobFile(job.id), JSON.stringify(job, null, 2)); };

export function loadJob(id) {
  if (!validId(id) || !existsSync(jobFile(id))) return null;
  try { return JSON.parse(readFileSync(jobFile(id), 'utf8')); } catch { return null; }
}

/** Path of picture n (1-based) of a job, or its latest picture; null if there is none. */
export function imagePath(job, n) {
  const img = n ? job?.images?.[n - 1] : job?.images?.at(-1);
  if (!img || !/^ad_[a-z0-9_]+\.jpg$/.test(img.file)) return null;
  const p = join(ADS_DIR, img.file);
  return existsSync(p) ? p : null;
}

/** What the API shows about a job. */
export function publicJob(job) {
  const b = job.brief;
  const img = job.images?.at(-1);
  return {
    id: job.id,
    status: job.status, // working | draft | needs_input | failed
    request: job.request,
    // The owner's own words: the instruction the "New picture" box adds for the agent is shown as "[new picture]".
    replies: (job.replies ?? []).map((r) => (String(r.text).includes(REDRAW_TEXT)
      ? { ...r, text: [String(r.text).replace(REDRAW_TEXT, '').trim(), '[new picture]'].filter(Boolean).join(' ') }
      : r)),
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    agentText: job.agentText ?? '',
    error: job.error ?? null,
    brief: b ? { language: b.language, angle: b.angle, copy: b.copy, image: b.image, facts_used: b.facts_used, sources: b.sources, notes_for_owner: b.notes_for_owner } : null,
    caption: job.caption ?? '',
    image: img ? { url: `/api/ads/${job.id}/image?n=${job.images.length}`, count: job.images.length, aspect: img.aspect } : null,
    rejections: (job.turns ?? []).reduce((n, t) => n + (t.rejections ?? 0), 0),
    usage: job.usage ?? null,
    // The independent reviewer's verdict (src/review.mjs): pass | fix (held back) | skipped (not reviewed).
    review: job.review ? { verdict: job.review.verdict, model: job.review.model ?? null, fixes: job.review.fixes ?? 0, reason: job.review.reason ?? null, problems: job.review.problems ?? [], rounds: (job.review.rounds ?? []).map((r) => ({ round: r.round, verdict: r.verdict, problems: r.problems ?? [] })) } : null,
  };
}

export function listJobs(limit = 30) {
  return readdirSync(ADS_DIR)
    .filter((f) => f.endsWith('.json'))
    .map((f) => loadJob(f.slice(0, -5)))
    .filter(Boolean)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .slice(0, limit)
    .map((j) => ({ id: j.id, status: j.status, request: j.request.slice(0, 120), headline: j.brief?.copy?.headline ?? '', createdAt: j.createdAt }));
}

// A restart in the middle of a run leaves a job marked "working" forever. Mark those as failed.
for (const f of readdirSync(ADS_DIR).filter((x) => x.endsWith('.json'))) {
  const job = loadJob(f.slice(0, -5));
  if (job?.status === 'working') { job.status = 'failed'; job.error = 'The server restarted during this run. Send the change again.'; saveJob(job); }
}

// ---------- limits ----------
const running = new Set();   // job ids with an agent run in progress
const runTimes = [];         // start times of runs in the last 24 hours (resets on restart)

function admit(jobId) {
  if (running.has(jobId)) throw new UserError(409, 'This ad is still being worked on. Wait for the draft.');
  if (running.size >= config.maxParallelRuns) throw new UserError(429, `${running.size} ads are being made right now. Try again in a minute.`);
  const now = Date.now();
  while (runTimes.length && now - runTimes[0] > 86_400_000) runTimes.shift();
  if (runTimes.length >= config.maxRunsPerDay) throw new UserError(429, `The daily limit of ${config.maxRunsPerDay} agent runs is reached (MAX_RUNS_PER_DAY).`);
  runTimes.push(now);
}
export const usageToday = () => ({ runs: runTimes.filter((t) => Date.now() - t < 86_400_000).length, limit: config.maxRunsPerDay, running: running.size });

function cleanText(text, what) {
  if (text !== undefined && text !== null && typeof text !== 'string') throw new UserError(400, `Write ${what} as text.`);
  const t = String(text ?? '').trim();
  if (!t) throw new UserError(400, `Write ${what}.`);
  if (t.length > 2000) throw new UserError(400, 'That is too long: 2,000 characters at most.');
  return t;
}

// ---------- the flow ----------
export function createJob(request) {
  const text = cleanText(request, 'what the ad is for');
  const id = `ad_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;
  admit(id);
  const job = { id, request: text, replies: [], status: 'working', createdAt: new Date().toISOString(), sessionId: null, brief: null, caption: '', images: [], agentText: '', error: null, turns: [] };
  saveJob(job);
  info(`${id}: new ad: ${text.replace(/\s+/g, ' ').slice(0, 100)}`);
  run(job, async () => {
    await needImageKey(job); // a new ad always ends in a picture: stop now if it cannot be drawn
    job.sessionId = await driver.createSession({ title: `Ad: ${text.slice(0, 60)}`, metadata: { job: id } });
    saveJob(job);
    info(`${id}: session ${job.sessionId} ${driver.consoleUrl(job.sessionId)}`);
    const ctx = { brandSheet: brandSheet(), facts: facts(), request: text };
    await agentTurn(job, kickoff(text, ctx), ctx, true);
  });
  return publicJob(job);
}

export function replyToJob(id, text, { redraw = false } = {}) {
  const job = loadJob(id);
  if (!job) throw new UserError(404, 'No ad with that id.');
  if (!job.sessionId) throw new UserError(409, 'This ad never reached the agent. Start a new one.');
  const typed = String(text ?? '').trim();
  const message = cleanText(redraw ? [typed, REDRAW_TEXT].filter(Boolean).join('\n\n') : typed, 'what to change');
  admit(id);
  job.replies.push({ at: new Date().toISOString(), text: message });
  job.status = 'working'; job.error = null;
  saveJob(job);
  info(`${id}: revision: ${message.replace(/\s+/g, ' ').slice(0, 100)}`);
  // Facts the owner states in a reply count as facts for the validator, like the original request.
  const ctx = { brandSheet: brandSheet(), facts: facts(), request: [job.request, ...job.replies.map((r) => r.text)].join('\n') };
  run(job, async () => {
    // A copy-only change needs no picture and goes ahead. "New picture", or an ad that has none yet, needs one.
    if (redraw || !job.images?.length) await needImageKey(job);
    return agentTurn(job, replyMessage(message), ctx, false, redraw);
  });
  return publicJob(job);
}

/**
 * Stops a run before anything is paid for when the picture key is missing or refused (checkImageKey in image.mjs).
 * When the check cannot tell (the network, a provider hiccup), the run goes ahead and the draw has the last word.
 */
async function needImageKey(job) {
  const k = await checkImageKey();
  if (k.ok === false) {
    const name = config.imageProvider === 'gemini' ? 'GEMINI_API_KEY' : 'OPENAI_API_KEY';
    throw new Error(`No picture can be drawn, so the agent was not started and nothing was spent. Put a working key in ${name} and restart the service. Details: ${k.reason}.`);
  }
  if (k.ok === null) warn(`${job.id}: picture key not checked, going ahead: ${k.reason}`);
}

/** The owner said "ok": remember it on the job. Nothing is posted anywhere. */
export function approveJob(id) {
  const job = loadJob(id);
  if (!job) return null;
  job.approved = true;
  saveJob(job);
  info(`${id}: approved by the owner`);
  return publicJob(job);
}

function run(job, fn) {
  running.add(job.id);
  fn()
    .catch((e) => {
      warn(`${job.id}: failed: ${e?.message ?? e}`);
      job.status = 'failed';
      // This text is shown to the owner (the page, Telegram): any key a provider echoed back is removed first.
      job.error = redact(String(e?.message ?? e)).slice(0, 300);
      saveJob(job);
    })
    .finally(() => running.delete(job.id));
}

/**
 * The second opinion (src/review.mjs). An independent reviewer model checks the accepted brief for language
 * and brand. If it finds problems, the writer is sent back to fix them (a <review> message, up to
 * AD_REVIEW_MAX_FIXES times) and the new brief is reviewed again. Nothing is drawn until it passes.
 * A reviewer that fails or is not set up never stops an ad: the ad goes through, marked "skipped".
 * @returns {{ brief: object, review: object }}  review.verdict is pass | fix (still failing) | skipped
 */
async function reviewLoop(job, ctx, brief) {
  const rounds = [];
  if (!reviewEnabled()) return { brief, review: { verdict: 'skipped', reason: reviewOffReason(), fixes: 0, rounds } };
  let fixes = 0;
  for (let round = 1; ; round++) {
    let r;
    try {
      r = await reviewBrief({ brief, ctx, jobId: job.id, round });
    } catch (e) {
      warn(`${job.id}: review ${round} failed, going on without it: ${e?.message ?? e}`);
      rounds.push({ round, verdict: 'skipped', error: String(e?.message ?? e).slice(0, 200) });
      return { brief, review: { verdict: 'skipped', reason: 'the reviewer failed', fixes, rounds } };
    }
    rounds.push({ round, verdict: r.verdict, problems: r.problems, model: r.model, costCents: r.costCents });
    info(`${job.id}: review ${round} by ${r.model || 'the reviewer'}: ${r.verdict}${r.problems.length ? ` (${r.problems.length} problems)` : ''}`);
    if (r.verdict === 'pass') return { brief, review: { verdict: 'pass', model: r.model, fixes, rounds } };
    if (fixes >= config.reviewMaxFixes) return { brief, review: { verdict: 'fix', model: r.model, fixes, problems: r.problems, rounds } };

    fixes += 1;
    const t0 = Date.now();
    const fix = await driver.runTurn({ sessionId: job.sessionId, text: reviewMessage(r.problems), ctx });
    job.turns.push({ at: new Date().toISOString(), first: false, review: round, ms: Date.now() - t0, rejections: fix.rejections, problems: fix.problems, agentText: fix.text, accepted: Boolean(fix.brief) });
    if (!fix.brief) return { brief, review: { verdict: 'fix', model: r.model, fixes, problems: r.problems, rounds, writerSaid: fix.text } };
    brief = fix.brief;
  }
}

async function agentTurn(job, message, ctx, first, forceRedraw = false) {
  const t0 = Date.now();
  const turn = await driver.runTurn({ sessionId: job.sessionId, text: message, ctx });
  job.turns.push({ at: new Date().toISOString(), first, ms: Date.now() - t0, rejections: turn.rejections, problems: turn.problems, agentText: turn.text, accepted: Boolean(turn.brief) });
  job.agentText = turn.text;
  const usage = await driver.getUsage(job.sessionId);
  if (usage) job.usage = usage;

  if (!turn.brief) {
    // The agent asked a question, or could not produce a valid brief: show its words and wait for a reply.
    job.status = 'needs_input';
    saveJob(job);
    info(`${job.id}: the agent needs more input`);
    return;
  }

  // The second opinion, before any picture is drawn (and paid for).
  const reviewed = await reviewLoop(job, ctx, turn.brief);
  turn.brief = reviewed.brief;
  job.review = reviewed.review;
  if (reviewed.review.fixes) { const u = await driver.getUsage(job.sessionId); if (u) job.usage = u; }
  const reviewCents = reviewed.review.rounds.reduce((n, r) => n + (Number(r.costCents) || 0), 0);
  if (reviewCents) job.usage = { ...(job.usage ?? {}), reviewCents };

  job.brief = turn.brief;
  job.caption = composeCaption(turn.brief, CAPTION_LIMIT);

  // Failing closed: when the service is set to AD_REVIEW_FAIL=closed, a draft the reviewer could not look at is
  // held back too (the owner switching the review off on purpose, AD_REVIEW=off, is not a failure).
  if (reviewed.review.verdict === 'skipped' && config.reviewFailClosed && reviewed.review.reason !== 'AD_REVIEW=off') {
    job.status = 'needs_input';
    job.agentText = 'The independent reviewer is not available right now, and this service holds drafts back without it (AD_REVIEW_FAIL=closed). No picture was drawn. Send your message again in a moment.';
    saveJob(job);
    warn(`${job.id}: held back, the reviewer was unavailable (${reviewed.review.reason})`);
    return;
  }

  if (reviewed.review.verdict === 'fix') {
    // Still failing after the allowed fixes: show why, draw nothing, and wait for the owner.
    job.status = 'needs_input';
    job.agentText = `The independent reviewer would not pass this draft yet, so no picture was drawn:\n${formatProblems(reviewed.review.problems)}\n\nTell me what to change, or ask for another angle.`;
    saveJob(job);
    info(`${job.id}: held back by the reviewer after ${reviewed.review.fixes} fix round(s)`);
    return;
  }

  if (first || forceRedraw || turn.brief.redraw_image === true || !job.images.length) {
    // The real photo of the burger this picture shows, when there is one (assets/references/).
    const refs = pickReferences(turn.brief, ctx.facts);
    const plainPrompt = composePrompt(turn.brief.image);
    const photoPrompt = refs.length ? composePrompt(turn.brief.image, refs) : plainPrompt;
    const t1 = Date.now();
    const drawn = await draw(photoPrompt, turn.brief.image.aspect, { references: refs, fallbackPrompt: plainPrompt });
    const { bytes, usage: imageUsage } = drawn;
    const references = drawn.references ?? []; // empty when there was no photo, or OpenAI would not take it
    const prompt = references.length ? photoPrompt : plainPrompt;
    const drawMs = Date.now() - t1;
    const n = job.images.length + 1;
    const headline = turn.brief.copy.headline;
    const branded = await brandImage(bytes, { headline, hasText: Boolean(turn.brief.image.text_in_image), seed: `${job.id}_${n}` });
    const file = `${job.id}_${n}.jpg`;
    writeFileSync(join(ADS_DIR, file), branded.bytes);
    // The picture as drawn is kept next to the branded one, so a new headline can be put on it without drawing again.
    let rawFile = null;
    if (branded.branded) { rawFile = `${job.id}_${n}_raw.jpg`; writeFileSync(join(ADS_DIR, rawFile), bytes); }
    job.images.push({ file, rawFile, headline: branded.branded ? headline : null, font: branded.font, aspect: turn.brief.image.aspect, prompt, references, ...(drawn.referenceError ? { referenceError: drawn.referenceError } : {}), bytes: branded.bytes.length, drawMs, usage: imageUsage ?? null });
    info(`${job.id}: picture ${job.images.length} drawn (${branded.bytes.length} bytes, ${drawMs} ms${references.length ? `, from the photo of the ${references.join(' and the ')}` : ''}${branded.branded ? ', logo and headline added' : ''})`);
  } else {
    // A copy-only change: if the headline changed, the one on the picture is out of date. Put the new one on the raw picture.
    const last = job.images.at(-1);
    const headline = turn.brief.copy.headline;
    if (last?.rawFile && last.headline !== headline && existsSync(join(ADS_DIR, last.rawFile))) {
      // The font stays the one this picture already has, unless the headline changed language.
      const branded = await brandImage(readFileSync(join(ADS_DIR, last.rawFile)), { headline, hasText: Boolean(turn.brief.image.text_in_image), seed: `${job.id}_${job.images.length}`, font: last.font ?? '' });
      if (branded.branded) {
        const file = `${job.id}_${job.images.length + 1}.jpg`;
        writeFileSync(join(ADS_DIR, file), branded.bytes);
        job.images.push({ ...last, file, headline, font: branded.font, bytes: branded.bytes.length });
        info(`${job.id}: new headline put on the picture`);
      }
    }
  }
  job.status = 'draft';
  saveJob(job);
  info(`${job.id}: draft ready (${Date.now() - t0} ms)`);
}
