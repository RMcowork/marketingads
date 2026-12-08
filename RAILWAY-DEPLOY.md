# Deploying MeatLocker ad agents to Railway

A step-by-step guide. You do the clicking; two commands on your computer check your settings and copy them to Railway
without showing your keys. Allow about 30 minutes. Railway costs about $5 a month for this service.

## Before you start, on your computer

**1. Fix what the check finds.** Run:

```bash
npm run deploy:check
```

It reads your `.env` as the cloud will get it and asks Anthropic, OpenAI and Telegram whether they accept your keys.
The calls are free, and it prints no key, token or password. Fix every `FAIL` line, then run it again until it ends
with "Ready to deploy". On 8 December 2026 it found two problems:

- **APP_PASSWORD is too short.** The cloud refuses fewer than 12 characters. Make a new one with
  `openssl rand -base64 24`, put it in `.env`, and keep it somewhere safe: it is the login to the web page.
- **The OpenAI key has expired.** Create a new key at https://platform.openai.com/api-keys and put it in `.env` as
  `OPENAI_API_KEY`.

**2. Choose the code Railway runs.** Railway builds a branch of the GitHub repository `RMcowork/marketingads`. Today
`main` has none of the open pull requests. Merge them into `main` in this order, on GitHub:

1. #6, the QA fixes
2. #7, the hours check
3. #8, the dead-key check
4. #9, the real burger photos
5. the pull request that adds this guide

When the second of #7 and #8 is merged, GitHub reports a conflict in `package.json`, in the `"test"` line. Keep both
test files in that line (`node test/hours.mjs` and `node test/imagekey.mjs`).

**3. Update the live agents.** PR #6 changes the agent's instructions. After merging it:

```bash
git checkout main && git pull
npm run agents:apply
```

If `claude-lock.json` changed, commit and push it.

## In Railway

**4. Create the project.** Go to https://railway.com, then New Project → Deploy from GitHub repo → choose
`RMcowork/marketingads`. The first time, Railway asks to be allowed into your GitHub account. Railway builds the
`Dockerfile` and starts the service right away. This first start fails because it has no password yet. That is
expected, and it fixes itself in step 6.

Check the branch: open the service → Settings → Source. It should say `main`.

**5. Add the volume.** The drafts, the pictures and the Telegram bot's state live in `/app/data`. Without a volume they
are lost on every deploy. Right-click the service → Attach volume → mount path `/app/data`.

**6. Copy your settings.** First stop the service on your computer if it is running. Only one copy may run per Telegram
bot: two copies fight over the messages. Then, on your computer:

```bash
npm run --silent deploy:vars | pbcopy
```

This copies your settings to the clipboard without showing them. In Railway: the service → Variables → Raw Editor →
paste → Update variables. Railway restarts the service with them. Besides your keys, it sets:

- `AD_REVIEW_FAIL=closed`: a draft is held back when the reviewer is down, instead of going out unreviewed.
- `AD_REFERENCE_DIR=/app/data/references`: where the burger photos go in step 7.

It leaves out `PORT` (Railway sets it) and the test-only settings.

**7. Copy the burger photos (optional).** The photos are not in git, so Railway has none. Without them, pictures are
drawn from the description, as before. To copy them, once, from the `ad-agents` folder:

```bash
railway link
```

Pick the project and the service. Then register your SSH key with Railway and add a shortcut for the service:

```bash
railway ssh keys add
```

```bash
railway ssh config --alias meatlocker-ads
```

Make the folder on the volume:

```bash
railway ssh -- mkdir -p /app/data/references
```

Copy the three photos:

```bash
scp ../Clients/MeatLocker/burger1.jpeg meatlocker-ads:/app/data/references/mushroom-burger.jpg
```

```bash
scp ../Clients/MeatLocker/burger2.jpeg meatlocker-ads:/app/data/references/double-cheeseburger.jpg
```

```bash
scp ../Clients/MeatLocker/burger3.jpeg meatlocker-ads:/app/data/references/smash-onion-burger.jpg
```

Never copy `burger4.jpeg`: it shows bacon, which is not on the menu. The next picture uses the photos. After a restart,
the log lists them. These commands come from the Railway CLI's own help and have not been tried on this project yet.
If one fails, skip this step: everything else works without the photos.

**8. Get the address.** The service → Settings → Networking → Generate Domain. Open
`https://<name>.up.railway.app` and log in with your new `APP_PASSWORD`.

## Check that it works

**9. Read the log.** The service → Deployments → View logs. You should see:

- `ad agents listening on ...`
- `picture key accepted by openai`
- `reference photos: ...` (only if you did step 7)
- a line from `telegram:` saying the bot started

You should not see any `[config]` line. Each one says what is wrong.

**10. Make one ad.** On the web page, or by writing to the bot on Telegram. It costs about $0.30. The picture should
have the logo at the top and the headline at the bottom.

## Keep in mind

- **Keep one copy.** Do not add replicas. The daily limit, the running jobs and the Telegram bot live in one process.
- **Every push to `main` deploys again.** Run `npm test` before you push.
- **Set a monthly spending limit** in the Anthropic and OpenAI consoles as well.
- **If a key leaks,** create a new one, update it in Railway (Variables), then delete the old one.
- **To run the service on your computer again,** for tests, blank the bot token in your `.env` first. Otherwise it
  fights with the cloud bot.
