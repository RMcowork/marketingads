// Opening hours in an ad must come from the facts or the owner's request, like prices. Run: npm run test:hours
// Before this check, a caption such as "open Saturday night until 02:00" was accepted although facts.md says
// Saturday hours must not be stated, and only the reviewer agent (which lets ads through when it is down) could stop it.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateBrief } from '../src/brief.mjs';

// ads.mjs reads the real prompts/ files. Load it with the fake drivers and a throwaway data folder, so the test
// needs no key and leaves no files behind in data/.
process.env.AD_AGENT_DRIVER = 'fake';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'ad-hours-'));
const { brandSheet, facts } = await import('../src/ads.mjs');

const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? `  (${detail})` : ''}`); };

// The real brand sheet and facts, so the test follows what the client's ads are checked against.
const request = 'מודעה ליום חמישי: סמאש אוניון בורגר, מבשרת ציון';
const ctx = { brandSheet: brandSheet(), facts: facts(), request };
const scene = 'A smash onion burger on a glossy amber brioche bun, a smashed seared patty under a pile of caramelised onions, melted cheese sauce running down the sides and pickles peeking out. It sits centred on a charcoal slate board on a dark counter, with a smoky oxblood wall behind. Warm rim light from behind-left, straight-on at eye level, shallow depth of field.';
const brief = ({ caption = 'פטיס מעוך ובצל מקורמל. ₪54 במבשרת ציון.', cta = 'יום חמישי, מבשרת ציון', headline = 'Smash Onion. ₪54.', textInImage = '', factsUsed = ['Smash Onion Burger ₪54', 'Sunday to Thursday 12:00-24:00'] } = {}) => ({
  language: 'he', angle: 'Thursday night burger.',
  copy: { headline, caption, cta, hashtags: ['#MeatLocker', '#המבורגר', '#מבשרתציון'] },
  image: { scene, aspect: 'square', text_in_image: textInImage, avoid: [] },
  facts_used: factsUsed, sources: [], redraw_image: true, notes_for_owner: '',
});
const timeProblems = (v) => v.problems.filter((p) => p.includes('the time'));

check('the facts used here really give these hours', /Sunday to Thursday 12:00-24:00/.test(ctx.facts) && /Friday 12:00-16:00/.test(ctx.facts));

// Accepted: hours that are in facts_used.
let v = validateBrief(brief({ caption: 'פטיס מעוך ובצל מקורמל. ₪54 במבשרת ציון, עד 24:00.', cta: 'ראשון עד חמישי, מ-12:00' }), ctx);
check('listed hours in the caption and the CTA are accepted', v.ok, v.problems[0]);
v = validateBrief(brief({ cta: 'שישי, 12:00-16:00', factsUsed: ['Smash Onion Burger ₪54', 'Friday 12:00-16:00'] }), ctx);
check('the Friday hours, listed, are accepted', v.ok, v.problems[0]);
v = validateBrief(brief({ cta: 'יום חמישי מ-9:00', factsUsed: ['Smash Onion Burger ₪54'] }), { ...ctx, request: `${request}, פתיחה מוקדמת ב-09:00` });
check('a time the owner wrote in the request is accepted (9:00 = 09:00)', v.ok, v.problems[0]);
v = validateBrief(brief(), ctx);
check('copy with no time needs no hours in facts_used', v.ok, v.problems[0]);

// Rejected: the cases from the QA report (m7), and the same times in every public field.
v = validateBrief(brief({ caption: 'פטיס מעוך ובצל מקורמל. ₪54. פתוחים גם במוצאי שבת עד 02:00.' }), ctx);
check('Saturday night until 02:00 (facts give no Saturday hours) is rejected and named', !v.ok && timeProblems(v).some((p) => p.includes('"02:00"')), v.problems[0]);
v = validateBrief(brief({ cta: 'שישי עד 23:00' }), ctx);
check('Friday until 23:00 (facts: Friday until 16:00) is rejected', !v.ok && timeProblems(v).some((p) => p.includes('"23:00"')));
v = validateBrief(brief({ caption: 'פותחים כבר ב-10:00! סמאש אוניון ₪54.' }), ctx);
check('opening at 10:00 (facts: 12:00) is rejected', !v.ok && timeProblems(v).some((p) => p.includes('"10:00"')));
v = validateBrief(brief({ headline: 'פתוחים עד 1:00' }), ctx);
check('a time in the headline is checked, written without a leading zero', !v.ok && timeProblems(v).some((p) => p.includes('"01:00"')));
v = validateBrief(brief({ textInImage: 'עד 03:00' }), ctx);
check('a time drawn on the picture is checked', !v.ok && timeProblems(v).some((p) => p.includes('"03:00"')));
v = validateBrief(brief({ cta: 'ראשון עד חמישי, מ-12:00', factsUsed: ['Smash Onion Burger ₪54'] }), ctx);
check('a true time that is not listed in facts_used is rejected, like an unlisted price', !v.ok && timeProblems(v).some((p) => p.includes('"12:00"')));
check('the rejection tells the agent what to do', /list them in facts_used/.test(v.result) && v.result.startsWith('rejected'));
v = validateBrief(brief({ caption: 'פטיס מעוך. פתוחים 12:00-02:00.', factsUsed: ['Smash Onion Burger ₪54', 'Sunday to Thursday 12:00-24:00'] }), ctx);
check('one wrong end of a range is enough to reject, and only it is named', !v.ok && timeProblems(v).length === 1 && timeProblems(v)[0].includes('"02:00"'));

// Not times: these must not trip the check.
v = validateBrief(brief({ caption: 'פטיס מעוך ובצל מקורמל. ₪54 במבשרת ציון. 2 ב-100, יחס 1:1 של כיף.' }), ctx);
check('a price, "2 ב-100" and a ratio like 1:1 are not read as times', !timeProblems(v).length, timeProblems(v)[0]);

const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
