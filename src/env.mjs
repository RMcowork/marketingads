// Settings. Locally they come from ./.env (copied from .env.example, ignored by git). On Railway or
// DigitalOcean there is no .env: the platform injects the same names as service variables.
// A variable that is already set always wins over the file.
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

if (existsSync('.env')) {
  try { process.loadEnvFile('.env'); } catch (e) { console.warn('[env] could not load .env:', e.message); }
}

/** The project folder: agents/, prompts/, public/ and claude-lock.json are read from here. */
export const ROOT = resolve(import.meta.dirname, '..');

const num = (name, fallback) => {
  const v = Number(process.env[name] || fallback);
  return Number.isFinite(v) ? v : fallback;
};

const flag = (name, fallback) => {
  const v = String(process.env[name] ?? '').trim().toLowerCase();
  return v ? ['1', 'true', 'on', 'yes'].includes(v) : fallback;
};

export const config = {
  port: num('PORT', 3000),
  // Everything except /health needs this password (HTTP Basic auth, any user name).
  appPassword: process.env.APP_PASSWORD || '',
  // Jobs and pictures. Relative to the folder the server starts in; mount a volume here in the cloud.
  dataDir: resolve(process.env.DATA_DIR || 'data'),
  timezone: process.env.TIMEZONE || 'Asia/Jerusalem',
  // Managed Agents IDs. Empty = read them from claude-lock.json (written by `npm run agents:apply`).
  adAgentId: process.env.AD_AGENT_ID || '',
  adEnvironmentId: process.env.AD_ENVIRONMENT_ID || '',
  adAgentDriver: process.env.AD_AGENT_DRIVER || 'managed', // managed | fake (tests)
  adTurnTimeoutMs: num('AD_TURN_TIMEOUT_SECONDS', 420) * 1000,
  adSessionBudgetCents: String(num('AD_SESSION_BUDGET_CENTS', 300)),
  // The course rule: at most three rejected briefs per run, then the agent stops and explains.
  maxRejections: num('MAX_REJECTIONS', 3),
  // Agent runs (new ads + revisions) allowed per rolling 24 hours, and at the same time. Cost control.
  maxRunsPerDay: num('MAX_RUNS_PER_DAY', 30),
  maxParallelRuns: num('MAX_PARALLEL_RUNS', 2),
  // The second opinion (src/review.mjs): a different model reviews every accepted brief, for language and
  // brand, before a picture is drawn. AD_REVIEW=off skips it. The reviewer is its own agent (agents/ad-reviewer.md).
  reviewEnabled: String(process.env.AD_REVIEW || 'on').toLowerCase() !== 'off',
  reviewProvider: (process.env.AD_AGENT_DRIVER || 'managed') === 'fake' ? 'fake' : 'claude', // claude | fake (tests)
  reviewerAgentId: process.env.AD_REVIEWER_AGENT_ID || '',
  reviewBudgetCents: String(num('AD_REVIEW_BUDGET_CENTS', 50)),
  reviewTimeoutMs: num('AD_REVIEW_TIMEOUT_SECONDS', 120) * 1000,
  // How many times the writer may be sent back to fix what the reviewer found, before the draft is held back.
  reviewMaxFixes: num('AD_REVIEW_MAX_FIXES', 2),
  imageProvider: process.env.IMAGE_PROVIDER || 'openai', // openai | gemini | mock (tests)
  imageModel: process.env.IMAGE_MODEL || (process.env.IMAGE_PROVIDER === 'gemini' ? 'gemini-nano-banana-2.1' : 'gpt-image-2.6-sunburst'),
  imageQuality: process.env.IMAGE_QUALITY || 'medium',
  // Real photos of the menu burgers, sent to OpenAI as references (src/image.mjs). AD_REFERENCE_PHOTOS=off draws from
  // the description only. The list of photos is assets/references/references.json; the photo files live in this folder.
  referencePhotos: String(process.env.AD_REFERENCE_PHOTOS || 'on').toLowerCase() !== 'off',
  referenceDir: resolve(ROOT, process.env.AD_REFERENCE_DIR || 'assets/references'),
  // Where the picture providers are reached. Change only for a proxy or a local fake in tests: the key goes with every call.
  openaiApiBase: (process.env.OPENAI_API_BASE || 'https://api.openai.com').replace(/\/+$/, ''),
  geminiApiBase: (process.env.GEMINI_API_BASE || 'https://generativelanguage.googleapis.com').replace(/\/+$/, ''),
  // Logo and headline added to every picture (src/overlay.mjs). AD_OVERLAY=off keeps pictures as drawn.
  overlay: String(process.env.AD_OVERLAY || 'on').toLowerCase() !== 'off',
  // Telegram front door (src/telegram.mjs). Off when there is no token. TELEGRAM is accepted as an older name.
  telegramToken: process.env.TELEGRAM_BOT_TOKEN || process.env.TELEGRAM || '',
  // Chat ids allowed to make ads, comma-separated. Anyone else can only ask the bot for their own id.
  telegramAllowedChats: String(process.env.TELEGRAM_ALLOWED_CHAT_IDS || '').split(/[\s,]+/).filter(Boolean),
  telegramApiBase: (process.env.TELEGRAM_API_BASE || 'https://api.telegram.org').replace(/\/+$/, ''),
  telegramLongPollSeconds: num('TELEGRAM_LONG_POLL_SECONDS', 25),
  telegramWaitPollMs: num('TELEGRAM_WAIT_POLL_MS', 3000),
  // ---- Security (SECURITY-ASSESSMENT.md) ----
  production: process.env.NODE_ENV === 'production',
  // True when the service sits behind a proxy that sets X-Forwarded-For and X-Forwarded-Proto (Railway, App Platform, Caddy).
  // Then the client address is the last X-Forwarded-For entry, and a plain-http request is refused. Default: on in production.
  trustProxy: flag('AD_TRUST_PROXY', process.env.NODE_ENV === 'production'),
  // Wrong passwords allowed per client within the window, then that client is locked out for the lockout time.
  authMaxFailures: num('AUTH_MAX_FAILURES', 8),
  authWindowMs: num('AUTH_WINDOW_MINUTES', 15) * 60_000,
  authLockoutMs: num('AUTH_LOCKOUT_MINUTES', 15) * 60_000,
  // What a reviewer that is down does: "open" lets the ad through (marked not reviewed), "closed" holds the draft back.
  reviewFailClosed: String(process.env.AD_REVIEW_FAIL || 'open').toLowerCase() === 'closed',
};

/** Problems that stop the server from starting, and ones that only stop ads from working. */
export function checkConfig() {
  const fatal = [];
  const warnings = [];
  if (!config.appPassword) fatal.push('APP_PASSWORD is not set. Choose a long password: anyone with the URL could otherwise spend your API credit.');
  else if (config.appPassword.length < 12) {
    // A short password is the weakest link: in production (the cloud) the server refuses to start with one.
    const msg = `APP_PASSWORD is only ${config.appPassword.length} characters. Use 12 or more: a long random one (openssl rand -base64 24).`;
    (config.production ? fatal : warnings).push(msg);
  }
  if (config.telegramToken && !/^https:\/\//.test(config.telegramApiBase) && !/^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(config.telegramApiBase)) {
    fatal.push('TELEGRAM_API_BASE must be https (the bot token is sent in every request).');
  }
  for (const [name, base] of [['OPENAI_API_BASE', config.openaiApiBase], ['GEMINI_API_BASE', config.geminiApiBase]]) {
    if (!/^https:\/\//.test(base) && !/^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(base)) fatal.push(`${name} must be https (the picture key is sent in every request).`);
  }
  if (config.adAgentDriver === 'managed' && !process.env.ANTHROPIC_API_KEY) warnings.push('ANTHROPIC_API_KEY is not set: the research agent cannot run.');
  if (config.imageProvider === 'openai' && !process.env.OPENAI_API_KEY) warnings.push('OPENAI_API_KEY is not set: pictures cannot be drawn.');
  if (config.imageProvider === 'gemini' && !process.env.GEMINI_API_KEY) warnings.push('GEMINI_API_KEY is not set: pictures cannot be drawn.');
  if (config.telegramToken && !config.telegramAllowedChats.length) warnings.push('TELEGRAM_ALLOWED_CHAT_IDS is empty: the Telegram bot will only tell people their chat id (send it /myid), and will make no ads until you add it.');
  return { fatal, warnings };
}
