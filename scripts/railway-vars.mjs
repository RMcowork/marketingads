// The variables for Railway, from your .env, in the form its Raw Editor takes (KEY=value, one per line).
// It prints your keys, so it refuses to print them on the screen: pipe it to the clipboard instead.
//   npm run --silent deploy:vars | pbcopy        (macOS; then Railway → the service → Variables → Raw Editor → paste)
// Left out on purpose: PORT (Railway sets it), NODE_ENV (the Dockerfile sets it), DATA_DIR (the volume is /app/data),
// test settings, and provider addresses (*_API_BASE). Added for the cloud: AD_REVIEW_FAIL=closed, and the folder
// of the burger photos on the volume.
import { config } from '../src/env.mjs';

if (process.stdout.isTTY && !process.argv.includes('--show')) {
  console.error('This prints your keys and password, so it does not show them on the screen.\nCopy them instead:  npm run --silent deploy:vars | pbcopy\nThen paste into Railway → your service → Variables → Raw Editor. (--show prints them anyway.)');
  process.exit(1);
}

const env = (k) => String(process.env[k] ?? '').trim();
const out = [];
const add = (k, v) => { if (v !== '' && v != null) out.push([k, String(v)]); };

add('APP_PASSWORD', env('APP_PASSWORD'));
add('ANTHROPIC_API_KEY', env('ANTHROPIC_API_KEY'));
add('IMAGE_PROVIDER', config.imageProvider);
if (config.imageProvider === 'openai') add('OPENAI_API_KEY', env('OPENAI_API_KEY'));
if (config.imageProvider === 'gemini') add('GEMINI_API_KEY', env('GEMINI_API_KEY'));
// The bot token under its current name, also when .env still uses the older TELEGRAM.
add('TELEGRAM_BOT_TOKEN', config.telegramToken);
if (config.telegramToken) add('TELEGRAM_ALLOWED_CHAT_IDS', config.telegramAllowedChats.join(','));
for (const k of [
  'IMAGE_MODEL', 'IMAGE_QUALITY', 'TIMEZONE', 'AD_AGENT_ID', 'AD_ENVIRONMENT_ID', 'AD_REVIEWER_AGENT_ID',
  'AD_SESSION_BUDGET_CENTS', 'AD_TURN_TIMEOUT_SECONDS', 'MAX_REJECTIONS', 'MAX_RUNS_PER_DAY', 'MAX_PARALLEL_RUNS',
  'AD_REVIEW', 'AD_REVIEW_BUDGET_CENTS', 'AD_REVIEW_TIMEOUT_SECONDS', 'AD_REVIEW_MAX_FIXES', 'AD_OVERLAY', 'AD_FONT',
  'AD_REFERENCE_PHOTOS', 'AUTH_MAX_FAILURES', 'AUTH_WINDOW_MINUTES', 'AUTH_LOCKOUT_MINUTES', 'TELEGRAM_LONG_POLL_SECONDS',
]) add(k, env(k));
// In the cloud, a draft the reviewer could not look at is held back (unless .env says otherwise on purpose).
add('AD_REVIEW_FAIL', env('AD_REVIEW_FAIL') || 'closed');
// The burger photos are not in git: in the cloud they live on the volume (RAILWAY-DEPLOY.md, step 7).
if (config.imageProvider === 'openai' && config.referencePhotos) add('AD_REFERENCE_DIR', '/app/data/references');

// .env quoting has no escapes, so a value is wrapped in a quote character it does not contain: '…' first (taken
// literally), then "…", then `…`. A value with all three, or a line break, cannot be written safely: set that one by hand.
const quote = (v) => {
  if (/^[\w@%+=:,./-]*$/.test(v)) return v;
  if (/[\r\n]/.test(v)) return null;
  const q = ["'", '"', '`'].find((c) => !v.includes(c));
  return q ? `${q}${v}${q}` : null;
};
const lines = [];
for (const [k, v] of out) {
  const q = quote(v);
  if (q === null) console.error(`warning: ${k} has characters a Raw Editor line cannot hold; it is left out. Set it by hand in Railway.`);
  else lines.push(`${k}=${q}`);
}
process.stdout.write(lines.join('\n') + '\n');
for (const k of ['APP_PASSWORD', 'ANTHROPIC_API_KEY']) if (!env(k)) console.error(`warning: ${k} is not set`);
