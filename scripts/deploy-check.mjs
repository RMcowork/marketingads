// Before you deploy: checks your settings (.env, or the shell) the way the cloud will get them, and asks each provider
// whether it accepts its key. Every call it makes is free. It prints no key, token or password, only what is wrong.
//   npm run deploy:check
// Exit code 1 when something would stop the service or every ad in the cloud (a FAIL line).
import { execFileSync } from 'node:child_process';
import { config, ROOT } from '../src/env.mjs';
import { redact } from '../src/log.mjs';
import { checkImageKey, referenceStatus } from '../src/image.mjs';
import { lock } from '../src/agent.mjs';

const lines = [];
const say = (level, text) => { lines.push({ level, text }); console.log(`${level.padEnd(4)}  ${redact(text)}`); };
const ok = (t) => say('OK', t), warnL = (t) => say('WARN', t), fail = (t) => say('FAIL', t), note = (t) => say('NOTE', t);
const env = (k) => String(process.env[k] ?? '').trim();
const git = (...a) => { try { return execFileSync('git', a, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; } };
const get = async (url, headers) => {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(10_000) });
  return { status: res.status, json: await res.json().catch(() => ({})) };
};

console.log('Pre-deploy check. Reads .env as the cloud will get it. No secret is printed.\n');

// 1. Settings for tests or for this computer only.
console.log('Settings');
if (config.adAgentDriver === 'fake') fail('AD_AGENT_DRIVER=fake is a test setting: the cloud would make fake ads. Remove it.');
if (config.imageProvider === 'mock') fail('IMAGE_PROVIDER=mock is a test setting: the cloud would draw blank pictures. Use openai or gemini.');
// A provider address that is not the provider's own sends the key elsewhere. (Pointing at the real one is harmless.)
const OFFICIAL = { OPENAI_API_BASE: 'api.openai.com', GEMINI_API_BASE: 'generativelanguage.googleapis.com', TELEGRAM_API_BASE: 'api.telegram.org', ANTHROPIC_BASE_URL: 'api.anthropic.com' };
const hostOf = (u) => { try { return new URL(u).host; } catch { return u; } };
for (const [k, host] of Object.entries(OFFICIAL)) if (env(k) && hostOf(env(k)) !== host) warnL(`${k} points to ${hostOf(env(k))}, not ${host}. Leave it out in the cloud: it sends your key somewhere other than the provider.`);
if (env('PORT')) warnL('PORT is set. Leave it out in the cloud: Railway sets it.');
if (env('DATA_DIR')) warnL('DATA_DIR is set. Leave it out in the cloud: the drafts belong on the volume at /app/data, the default there.');
if (!config.appPassword) fail('APP_PASSWORD is not set. The service will not start.');
else if (config.appPassword.length < 12) fail(`APP_PASSWORD is ${config.appPassword.length} characters. The cloud refuses fewer than 12. Make one: openssl rand -base64 24`);
else ok(`APP_PASSWORD is ${config.appPassword.length} characters.`);
if (!config.reviewEnabled) warnL('AD_REVIEW=off: ads go out without the second-model review.');
if (!config.reviewFailClosed) note('AD_REVIEW_FAIL is not "closed". deploy:vars sets it to closed for the cloud, so a draft is held back when the reviewer is down.');

// 2. Anthropic: the key, and the two agents it runs.
console.log('\nAnthropic (the research and review agents)');
if (config.adAgentDriver !== 'fake') {
  if (!env('ANTHROPIC_API_KEY')) fail('ANTHROPIC_API_KEY is not set. No ad can be made.');
  else {
    try {
      const base = (env('ANTHROPIC_BASE_URL') || 'https://api.anthropic.com').replace(/\/+$/, '');
      const { status, json } = await get(`${base}/v1/models?limit=1`, { 'x-api-key': env('ANTHROPIC_API_KEY'), 'anthropic-version': '2023-06-01' });
      if (status === 200) ok('ANTHROPIC_API_KEY is accepted.');
      else if (status === 401 || status === 403) fail(`ANTHROPIC_API_KEY is refused (${status} ${json?.error?.message ?? ''}). Create a new key, with a workspace (README "Get your API keys").`);
      else warnL(`Anthropic answered ${status} to the key check: ${json?.error?.message ?? 'no detail'}.`);
    } catch (e) { warnL(`Could not reach Anthropic to check the key: ${e?.message ?? e}`); }
  }
  const l = lock();
  const researcher = config.adAgentId || l?.resources?.['./agents/ad-researcher.md']?.id;
  const environment = config.adEnvironmentId || l?.resources?.['./environments/ad-research.yaml']?.id;
  const reviewer = config.reviewerAgentId || l?.resources?.['./agents/ad-reviewer.md']?.id;
  if (!researcher || !environment) fail('The research agent is not created: run npm run agents:apply and commit claude-lock.json.');
  else ok('The research agent and its environment are set up.');
  if (!reviewer) warnL('The reviewer agent is not created: ads will not be reviewed. Run npm run agents:apply.');
  else ok('The reviewer agent is set up.');
  if (l && !config.adAgentId) {
    if (git('ls-files', '--error-unmatch', 'claude-lock.json') === null) fail('claude-lock.json is not in git. Railway builds from GitHub, so it would not find the agents. Commit and push it.');
    else if (git('status', '--porcelain', '--', 'claude-lock.json')) warnL('claude-lock.json has changes that are not committed. Commit and push them, or the cloud uses the old agent IDs.');
  }
}

// 3. The picture key.
console.log('\nPictures');
const k = await checkImageKey({ force: true });
if (k.ok === true) ok(config.imageProvider === 'mock' ? 'No picture key needed (mock).' : `${config.imageProvider === 'gemini' ? 'GEMINI_API_KEY' : 'OPENAI_API_KEY'} is accepted.`);
else if (k.ok === false) fail(`${k.reason}. Every ad would stop before the agent runs. Create a new key.`);
else warnL(`The picture key could not be checked: ${k.reason}`);
if (config.imageProvider === 'openai' && config.referencePhotos) {
  const { found, missing } = referenceStatus();
  note(`Burger photos here: ${found.length ? found.map((b) => b.name).join(', ') : 'none'}${missing.length ? `; missing: ${missing.map((b) => b.name).join(', ')}` : ''}. They are not in git, so Railway has none until you copy them to the volume (RAILWAY-DEPLOY.md, step 7). Without them, pictures are drawn from the description.`);
}

// 4. Telegram.
console.log('\nTelegram');
if (!config.telegramToken) note('No bot token: the cloud runs without Telegram.');
else {
  try {
    const { status, json } = await get(`${config.telegramApiBase}/bot${config.telegramToken}/getMe`);
    if (status === 200 && json.ok) ok(`The bot token is accepted (@${json.result?.username ?? '?'}).`);
    else if (status === 401 || status === 404) fail('The bot token is refused. Get a new one from @BotFather.');
    else warnL(`Telegram answered ${status} to the token check.`);
  } catch (e) { warnL(`Could not reach Telegram to check the token: ${e?.message ?? e}`); }
  if (!config.telegramAllowedChats.length) warnL('TELEGRAM_ALLOWED_CHAT_IDS is empty: the bot will make no ads for anyone.');
  else ok(`${config.telegramAllowedChats.length} chat id(s) may use the bot.`);
  note('Only one copy may run per bot. Stop the service on this computer (or blank its token) before the cloud one starts.');
}

// 5. What Railway will build.
console.log('\nCode');
if (git('ls-files', '--error-unmatch', '.env') !== null) fail('.env is in git. Remove it (git rm --cached .env), and replace every key in it: they are in the history.');
const branch = git('branch', '--show-current');
if (branch !== null) {
  if (git('status', '--porcelain', '--untracked-files=no')) warnL(`There are changes that are not committed on ${branch}. Railway builds only what is pushed to GitHub.`);
  const ahead = git('rev-list', '--count', '@{upstream}..HEAD');
  if (ahead === null) warnL(`Branch ${branch} is not pushed to GitHub.`);
  else if (Number(ahead) > 0) warnL(`Branch ${branch} has ${ahead} commit(s) not pushed to GitHub.`);
  if (branch !== 'main' && git('merge-base', '--is-ancestor', 'HEAD', 'main') === null) note(`You are on ${branch}, which is not in main yet. Railway deploys main unless you choose this branch in its settings (RAILWAY-DEPLOY.md, step 2).`);
}

const fails = lines.filter((l) => l.level === 'FAIL').length, warns = lines.filter((l) => l.level === 'WARN').length;
console.log(`\n${fails ? `${fails} problem(s) to fix before deploying` : 'Ready to deploy'}${warns ? `, ${warns} warning(s)` : ''}.`);
process.exit(fails ? 1 : 0);
