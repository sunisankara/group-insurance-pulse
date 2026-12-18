import { GoogleGenAI } from '@google/genai';
import fs from 'fs';
import path from 'path';
import { ShowConfig, RankedStory, EpisodeRecord, ConnectivityFraming } from './types.js';
import { feedSeedBlock } from './feeds.js';
import { phoenixDate, isPhoenixFriday } from './dates.js';

function ai() {
  return new GoogleGenAI({ apiKey: process.env.API_KEY });
}

/**
 * Errors that retrying can never fix: billing/quota exhaustion (402 /
 * RESOURCE_EXHAUSTED — the 2026-11-03/04 outage, where the engine burned
 * its retries against an empty AI Studio prepay balance), bad keys and
 * permission failures. Fail fast and loud instead.
 */
export function isNonRetryable(error: any): boolean {
  const msg = String(error?.message || error || '');
  return (
    msg.includes('RESOURCE_EXHAUSTED') ||
    msg.includes('"code":402') ||
    msg.includes('prepayment credits are depleted') ||
    msg.includes('PERMISSION_DENIED') ||
    msg.includes('API key not valid') ||
    msg.includes('API_KEY_INVALID')
  );
}

async function withRetry<T>(fn: () => Promise<T>, retries = 3, delay = 1000): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (retries <= 0 || isNonRetryable(error)) throw error;
    await new Promise((r) => setTimeout(r, delay));
    return withRetry(fn, retries - 1, delay * 2);
  }
}

/** Last-48h window as M/D strings, safe across month boundaries. */
export function newsWindow(now: Date = new Date()): { day1: string; day2: string } {
  const fmt = (d: Date) => `${d.getMonth() + 1}/${d.getDate()}`;
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  return { day1: fmt(yesterday), day2: fmt(now) };
}

function recentStoryCorpus(rssDir: string, episodes = 5): string[] {
  try {
    const epPath = path.join(process.cwd(), rssDir, 'episodes.json');
    if (!fs.existsSync(epPath)) return [];
    const eps = JSON.parse(fs.readFileSync(epPath, 'utf8'));
    return eps
      .filter((e: any) => !e.digest) // digests recap old stories; they must not block fresh coverage
      .slice(0, episodes)
      .map((e: any) => [e.title, ...(e.mainStories || [])].join(' '))
      .filter((s: string) => s.trim());
  } catch {
    return [];
  }
}

/** Full recent episode records (newest first) — audit history, continuity, digest material. */
export function getRecentEpisodes(rssDir: string, n = 5): EpisodeRecord[] {
  try {
    const epPath = path.join(process.cwd(), rssDir, 'episodes.json');
    if (!fs.existsSync(epPath)) return [];
    const eps = JSON.parse(fs.readFileSync(epPath, 'utf8'));
    return Array.isArray(eps) ? eps.slice(0, n) : [];
  } catch {
    return [];
  }
}

/** Exported so run.ts can hard-dedupe ranked stories against the same corpus. */
export function getRecentCorpus(rssDir: string): string[] {
  return recentStoryCorpus(rssDir, 5); // 5 weekday episodes ~= 7-day window
}

function recentTopics(rssDir: string): string {
  const r = recentStoryCorpus(rssDir, 5).join(' | ');
  return r ? `RECENTLY COVERED TOPICS (DO NOT REPEAT unless a major new development): ${r}` : '';
}

/** Generic industry words that must not count as "same story" evidence. */
const STOP = new Set(
  `a an the and or for with from that this will its are was were has have had been being into over under after before between during through about across per via among within without than then also as at by in of on to up
   insurance insurer insurers carrier carriers group health healthcare plan plans benefit benefits policy policies coverage market markets industry business company companies corporate
   announce announced announces announcement launch launched launches expand expands expansion report reported reports quarter quarterly earnings revenue revenues growth deal partnership platform digital technology tech data executive executives leadership appoints appointed named names chief officer officers board merger acquisition acquire acquires acquired sell sells sale stake billion million percent guidance outlook forecast update latest amid`.split(/\s+/)
);

function sigTokens(s: string): Set<string> {
  return new Set(
    s.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/)
      .filter((t) => t.length >= 4 && !STOP.has(t))
  );
}

/**
 * Hard 7-day dedup: drop a story if it shares a distinctive token (len>=5)
 * AND at least 2 significant tokens with any recent story. This catches
 * "variation of the same story" rewrites (e.g. the Prudential repeat) while
 * letting genuinely different developments from the same company through,
 * and it never confuses two carriers' earnings reports.
 */
function isRepeat(headline: string, facts: string, corpus: string[]): boolean {
  const a = sigTokens(headline + ' ' + facts);
  if (a.size === 0) return false;
  return corpus.some((c) => {
    const b = sigTokens(c);
    const inter = [...a].filter((t) => b.has(t));
    const distinctive = inter.filter((t) => t.length >= 5);
    return inter.length >= 2 && distinctive.length >= 1;
  });
}

export function dedupeStories(stories: RankedStory[], recentCorpus: string[]): RankedStory[] {
  const kept: RankedStory[] = [];
  const seen = [...recentCorpus];
  for (const s of stories) {
    if (isRepeat(s.headline, s.facts, seen)) {
      console.log(`   x Dropped repeat: "${s.headline}"`);
      continue;
    }
    kept.push(s);
    seen.push(s.headline + ' ' + s.facts); // also dedupe within the episode
  }
  return kept;
}

const dateString = (now: Date) =>
  now.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });

/**
 * Stage 1 — broad recall: pull 10-12 candidate stories so ranking has
 * something to choose from (the old prompt asked for 3-5 directly, which
 * is why major stories never bubbled up).
 */
export async function recallCandidates(cfg: ShowConfig): Promise<string> {
  const now = new Date();
  const { day1, day2 } = newsWindow(now);
  const priority = extractPriorityWatch(cfg.newsDoc);
  const { start: weekStart } = priorityWindow(now);
  const priorityBlock = priority.length
    ? `
PRIORITY WATCH — standing editorial priority; this OVERRIDES the 48-hour rule for these companies only: ${priority.join('; ')}.
- Actively search for developments from these companies, including their own press releases — do not wait for them to surface in general coverage.
- If no development from a priority-watch company is dated ${day1} or ${day2}, widen the window for that company only: include its most recent genuine development dated between ${weekStart} and ${day2} that is NOT in RECENTLY COVERED TOPICS.
- Whenever such a development exists, the candidate list MUST include at least one story per priority-watch company. A candidate list with none, when one exists, is a failure.`
    : '';
  const seeds = await feedSeedBlock(cfg.feeds, cfg.feedKeywords, now);
  const prompt = `Act as a Senior Industry News Researcher.
TODAY'S DATE IS: ${dateString(now)}.
${recentTopics(cfg.rssDir)}

${cfg.newsDoc}
${seeds}
TASK: Research and list 10 to 12 candidate business developments from the LAST 48 HOURS (${day1} or ${day2}).
Cast a wide net across all the verticals and targets above — include M&A, regulatory moves, earnings signals, tech deployments, and distribution news. Prefer stories from major outlets and primary sources (company press releases, regulatory filings).

For each candidate provide:
- HEADLINE: [Title]
- DATE: [M/D published]
- SOURCE: [Outlet or primary source]
- FACTS: [5-7 bullet points: the hard numbers, companies, dates, and terms of the development itself]
- BACKGROUND: [2-3 sentences of depth the hosts can draw on: a snapshot of the company (size, segment, recent results), the history of this issue, prior related moves by this company or its competitors, and market-context numbers (market size, growth rates, typical benchmarks)]

RULES:
- Every story MUST be dated ${day1} or ${day2}. IGNORE anything older.
- Every story MUST include hard numbers (dollars, percentages, or dates) and specific company names.
- Do not repeat items from RECENTLY COVERED TOPICS unless there is a genuinely new development in the last 24 hours.${priorityBlock}`;

  const response = await withRetry(() =>
    ai().models.generateContent({
      model: cfg.textModel,
      contents: prompt,
      config: { tools: [{ googleSearch: {} }], thinkingConfig: { thinkingBudget: 0 } },
    })
  );
  return response.text || '';
}

/**
 * Stage 2 — rank: score candidates on an explicit rubric and return the
 * top stories with an assigned analytical lens for each.
 */
/** Lens names from a lenses.md doc ("- **The Name** — ..."). Exported for tests. */
export function extractLensNames(lensesDoc: string): string[] {
  return [...lensesDoc.matchAll(/-\s*\*\*(.+?)\*\*/g)].map((m) => m[1].trim());
}

/**
 * Priority-watch entities from a news.md doc: the bold names inside its
 * "## Priority watch" section. A priority-watch company is a standing
 * editorial priority (for Group Insurance: New York Life Group Benefit
 * Solutions, which Shankar wants covered at least twice a week). Recall
 * searches for these companies actively and may look back 7 days for
 * them; the ranker must include a genuine priority-watch story when one
 * is among the candidates. Exported for tests.
 */
export function extractPriorityWatch(newsDoc: string): string[] {
  const start = newsDoc.search(/^##\s*Priority watch.*$/m);
  if (start < 0) return [];
  const rest = newsDoc.slice(start);
  const next = rest.slice(3).search(/^##\s/m);
  const section = next < 0 ? rest : rest.slice(0, next + 3);
  return [...section.matchAll(/\*\*(.+?)\*\*/g)].map((m) => m[1].trim()).filter(Boolean);
}

/** 7-day lookback window (today-6 .. today) as M/D strings — the window
 *  priority-watch companies may be recalled from when the last 48 hours
 *  hold nothing of theirs. */
export function priorityWindow(now: Date = new Date()): { start: string; end: string } {
  const fmt = (d: Date) => `${d.getMonth() + 1}/${d.getDate()}`;
  const start = new Date(now);
  start.setDate(now.getDate() - 6);
  return { start: fmt(start), end: fmt(now) };
}

export async function rankStories(cfg: ShowConfig, candidates: string, keep = 5): Promise<RankedStory[]> {
  const lensNames = extractLensNames(cfg.lensesDoc);
  const lensList = lensNames.length ? lensNames.join(', ') : 'general';
  const priority = extractPriorityWatch(cfg.newsDoc);
  const priorityBlock = priority.length
    ? `
STANDING EDITORIAL PRIORITY: ${priority.join('; ')} are priority-watch companies. If a candidate covers one of them and is a genuine business development, it MUST be among the selected stories — rank it on merit within the selection, but never drop it in favour of a non-priority story.
`
    : '';
  const prompt = `You are the executive producer of "${cfg.title}", a daily briefing for senior industry leaders.

CANDIDATE STORIES (from the last 48h):
${candidates}

AVAILABLE LENSES — for each story copy EXACTLY one of these names, the most revealing angle:
${lensList}

TASK: Rank the candidates and select the stories that matter MOST to senior leaders, up to ${keep}. Score each on:
1. P&L / business impact — does this move revenue, margin, or risk?
2. Strategic surprise — is this unexpected or a first-of-its-kind move?
3. Regulatory / policy weight — does it change the rules?
4. Breadth — does it affect many carriers / the whole market, not one niche player?

Drop incremental press-release fluff and vendor announcements with no hard numbers.
IMPORTANT: quality over quantity. Return ONLY stories that genuinely clear the bar — if just 3 of the candidates are strong, return 3. Never pad the list with a weak story to hit a number; a thin day is covered by going deeper on fewer stories, not by promoting filler.
${priorityBlock}

OUTPUT FORMAT — for each selected story, in rank order, with EXACTLY these labeled lines:
[RANK n]
HEADLINE: [Title]
LENS: [one name copied exactly from the available lenses list]
FACTS: [4-6 bullets: the hard numbers, companies, dates, and terms]
CONTEXT: [Why this matters — 2-3 sentences for a senior leader]
BACKGROUND: [Deeper material drawn from the candidate's background: company snapshot, history of the issue, prior related moves, market-context numbers — 2-4 sentences the hosts can use to go beyond the headline]

Do not add any other text.`;

  const response = await withRetry(() =>
    ai().models.generateContent({
      model: cfg.textModel,
      contents: prompt,
      config: { temperature: 0.4, maxOutputTokens: 9000, thinkingConfig: { thinkingBudget: 0 } },
    })
  );
  const stories = parseRanked(response.text || '');
  console.log(`   (ranker returned ${stories.length}/${keep} stories)`);
  if (stories.some((s) => !s.lens)) {
    console.log('   (lens missing on some stories; raw ranker output follows)');
    console.log((response.text || '').slice(0, 3000));
  }
  return stories;
}

/**
 * Evergreen topic bank (shows/<id>/evergreen.md): practical-briefing
 * topics for thin-news days, in the same "- **Topic** — angle" shape as
 * lenses.md. On a day with very few fresh stories, run.ts picks one
 * topic (rotating by day of year) and builds a search-grounded brief so
 * the episode closes with a substantive practical segment instead of
 * padding the news or repeating a recent story. Exported for tests.
 */
export interface EvergreenTopic {
  topic: string;
  angle: string;
}

export function extractEvergreenTopics(evergreenDoc: string): EvergreenTopic[] {
  return [...evergreenDoc.matchAll(/-\s*\*\*(.+?)\*\*\s*—\s*(.+)/g)].map((m) => ({
    topic: m[1].trim(),
    angle: m[2].trim(),
  }));
}

export function pickEvergreenTopic(cfg: ShowConfig, now: Date = new Date()): EvergreenTopic | null {
  const topics = extractEvergreenTopics(cfg.evergreenDoc);
  if (topics.length === 0) return null;
  const dayOfYear = Math.floor((now.getTime() - new Date(now.getFullYear(), 0, 0).getTime()) / 86400000);
  return topics[dayOfYear % topics.length];
}

/**
 * Search-grounded brief for one evergreen topic — same grounding
 * discipline as news recall: named companies and reported numbers only,
 * so the practical segment is as fact-anchored as the news segments.
 */
export async function evergreenBrief(
  cfg: ShowConfig,
  t: EvergreenTopic
): Promise<{ facts: string; context: string }> {
  const prompt = `Act as a Senior Industry Researcher preparing a practical briefing for "${cfg.title}", a show for senior industry leaders.

TOPIC: ${t.topic}
ANGLE: ${t.angle}

TASK: Research this topic and produce a compact, fact-dense brief the hosts can build a 3-4 minute practical segment from. Use current, real-world material: named carriers / companies / brokers / health systems and what they actually did, reported numbers and benchmarks, concrete practices and playbooks, common failure modes. No generic advice untethered to a named example or a number.

OUTPUT FORMAT — exactly these labeled lines:
FACTS: [5-7 bullets: named examples, numbers, concrete practices]
CONTEXT: [2-3 sentences: why this matters to a senior leader right now, and the main tension or trade-off]

Do not add any other text.`;

  const response = await withRetry(() =>
    ai().models.generateContent({
      model: cfg.textModel,
      contents: prompt,
      config: { tools: [{ googleSearch: {} }], thinkingConfig: { thinkingBudget: 0 } },
    })
  );
  const text = response.text || '';
  const get = (label: string) => {
    const m = text.match(new RegExp(`${label}:\\s*([\\s\\S]*?)(?=\\n[A-Z]+:|$)`, 'i'));
    return m ? m[1].trim() : '';
  };
  return { facts: get('FACTS'), context: get('CONTEXT') };
}

/**
 * Friday B2B/API connectivity segment (cadence set 2026-12-17, spec in
 * shows/group-insurance/news.md): one connectivity update per week in the
 * Friday episode — technology players, what carriers are doing, and
 * standards/formats/trends; a quiet week gets a short trend check, never
 * silence. This is deterministic engine behaviour mirroring the evergreen
 * mechanism above, because the cadence as prompt text alone failed on its
 * first Friday (Dec 18, 2026: fresh episode, zero connectivity content,
 * the thin-day evergreen segment filled the slot instead). Gated by show
 * config (`fridayConnectivitySegment`), so Healthcare is unaffected.
 * Exported for tests.
 */

/** Catch-up phase: older landmark stories deliberately included. Phoenix dates, inclusive. */
export const CONNECTIVITY_CATCHUP_START = '2026-12-18';
export const CONNECTIVITY_CATCHUP_END = '2027-01-15';

/** Lens label for the segment story; run.ts excludes it from mainStories
 *  (and therefore the 7-day dedup corpus), exactly like 'Evergreen briefing'. */
export const CONNECTIVITY_LENS = 'Connectivity update';

export function connectivityFraming(now: Date = new Date()): ConnectivityFraming {
  const d = phoenixDate(now);
  return d >= CONNECTIVITY_CATCHUP_START && d <= CONNECTIVITY_CATCHUP_END ? 'catch-up' : 'weekly';
}

export function connectivityHeadline(framing: ConnectivityFraming): string {
  return framing === 'catch-up'
    ? 'Connectivity catch-up: how employers and carriers are wiring up EOI and eligibility'
    : 'Weekly connectivity update: EOI, eligibility, and the carrier API race';
}

/**
 * Landmark stories for the catch-up phase (news.md). Rotated two at a
 * time by week so consecutive catch-up Fridays do not brief the same
 * landmark twice — the segment is kept out of the dedup corpus like
 * evergreen, so rotation, not dedup, is the anti-repeat mechanism here.
 */
export const CONNECTIVITY_LANDMARKS = [
  'the Employee Navigator EOI API wave (Principal, Reliance Matrix)',
  'Pacific Life × Selerix on-platform EOI',
  'Lincoln LincSmart',
  'Securian Platform Connect',
  'Noyo joining ThreeFlow',
  'LIMRA LDEx BEM 2.0 / EOIS / BCM releases',
];

export function pickCatchUpLandmarks(now: Date = new Date()): string[] {
  const start = new Date(`${CONNECTIVITY_CATCHUP_START}T12:00:00Z`).getTime();
  const weeks = Math.max(0, Math.floor((now.getTime() - start) / (7 * 86400000)));
  const n = CONNECTIVITY_LANDMARKS.length;
  return [CONNECTIVITY_LANDMARKS[(2 * weeks) % n], CONNECTIVITY_LANDMARKS[(2 * weeks + 1) % n]];
}

/**
 * Strong connectivity signals: named connection players/programs and the
 * standards vocabulary. Deliberately NOT bare 'eligibility', 'Workday',
 * 'ADP', or 'Alight' — those appear in earnings and general benefits
 * stories that are not connectivity coverage, and a false positive here
 * would suppress the week's only segment.
 */
const CONNECTIVITY_TERMS: RegExp[] = [
  /\bemployee navigator\b/i,
  /\bselerix\b/i,
  /\bbswift\b/i,
  /\bbusinessolver\b/i,
  /\bbenefitfocus\b/i,
  /\bplansource\b/i,
  /\bnoyo\b/i,
  /\bthreeflow\b/i,
  /\bempyrean\b/i,
  /\blincsmart\b/i,
  /\bplatform connect\b/i,
  /\bldex\b/i,
  /\bevidence of insurability\b/i,
  /\beoi\b/i,
  /\b834\b/,
  /\bcarrier connection/i,
  /\bcarrier api/i,
  /\bconnectivity\b/i,
  /\bbenefits administration platform/i,
  /\b(eligibility|enrollment|plan[-\s]design|case[-\s]setup) api/i,
  /\bapi integration/i,
];

export function storyIsConnectivity(s: RankedStory): boolean {
  const text = `${s.headline} ${s.facts} ${s.context} ${s.background || ''}`;
  return CONNECTIVITY_TERMS.some((re) => re.test(text));
}

export function slateHasConnectivity(stories: RankedStory[]): boolean {
  return stories.some(storyIsConnectivity);
}

export interface ConnectivityDecision {
  /** The cadence applies today (right show, Friday in Phoenix). */
  due: boolean;
  /** A segment must be added (due, and the slate does not already cover it). */
  add: boolean;
  framing: ConnectivityFraming;
  reason: string;
}

export function shouldAddConnectivitySegment(
  cfg: ShowConfig,
  stories: RankedStory[],
  now: Date = new Date()
): ConnectivityDecision {
  const framing = connectivityFraming(now);
  if (!cfg.fridayConnectivitySegment) {
    return { due: false, add: false, framing, reason: `show '${cfg.id}' has no Friday connectivity segment` };
  }
  if (!isPhoenixFriday(now)) {
    return { due: false, add: false, framing, reason: 'not a Friday in America/Phoenix' };
  }
  if (slateHasConnectivity(stories)) {
    return {
      due: true,
      add: false,
      framing,
      reason: 'ranked slate already contains a connectivity story; no second segment',
    };
  }
  return { due: true, add: true, framing, reason: `Friday connectivity segment due (${framing} framing)` };
}

/** Pure prompt builder for the brief — exported so tests can pin the framing. */
export function connectivityBriefPrompt(
  cfg: ShowConfig,
  framing: ConnectivityFraming,
  now: Date = new Date()
): string {
  const framingBlock =
    framing === 'catch-up'
      ? `FRAMING — CATCH-UP PHASE (Dec 18, 2026 – Jan 15, 2027): the audience is coming up to speed on this space, so deliberately include one or two OLDER landmark stories from 2025–2026 alongside anything fresh this week. This week's catch-up focus: ${pickCatchUpLandmarks(now).join('; ')}. Research those properly — named carrier or player, named counterpart, a number, and the ORIGINAL date it happened. Frame them as catch-up ("one you may have missed earlier this year"); never present an older landmark as this week's news. If something genuinely major moved this week, lead with it and use one landmark.`
      : `FRAMING — WEEKLY UPDATE: cover what moved THIS WEEK (the last 7 days) across players, carriers, and standards — latest news only, no older landmark stories. If it was a quiet week with no genuine development, say so plainly in the brief and produce a short TREND CHECK instead: where EOI APIs, eligibility/enrollment APIs, and plan-design/case-setup APIs stand right now, who is ahead, and what the hard numbers say (EOI completion rates, decision turnaround, error/reconciliation rates). A quiet week still gets a segment — never return an empty brief.`;
  return `Act as a Senior Industry Researcher preparing the Friday B2B/API connectivity update for "${cfg.title}", a show for senior leaders at major US group insurance carriers.

TODAY'S DATE IS: ${dateString(now)}.
${framingBlock}

Cover the three angles, as far as real material allows:
1. TECHNOLOGY PLAYERS — benefits administration platforms (Employee Navigator, Selerix, bswift, Businessolver, Benefitfocus, PlanSource, ADP, Workday, Alight, Empyrean), connection networks and API intermediaries (Noyo/ThreeFlow and peers), HRIS/payroll connectors, new entrants: who is building what, partnerships, funding, M&A, pricing.
2. WHAT CARRIERS ARE DOING — named API/integration programs (e.g. Lincoln LincSmart, Securian Platform Connect), EOI APIs and on-platform EOI launches, eligibility/enrollment file vs API models, plan-configuration/case-setup APIs, partner tiers, and how each carrier is reducing employer/broker implementation effort (setup time, file testing, single sign-on, decision callbacks).
3. STANDARDS, FORMATS, AND TRENDS — LIMRA LDEx (BEM/EOIS/BCM), EDI 834 and companion-guide sprawl, proprietary layouts vs APIs, real-time vs batch, employee-population/census data quality, and hard results.

TASK: Research this and produce a compact, fact-dense brief the hosts can build a 3-4 minute segment from. The bar is named carrier or player + named counterpart + a number; generic "digital transformation" releases are not material. No generic advice untethered to a named example or a number, and never invent a development, date, or figure.

OUTPUT FORMAT — exactly these labeled lines:
FACTS: [5-7 bullets: named examples, counterparties, dates, numbers, concrete results]
CONTEXT: [2-3 sentences: why this matters to a senior carrier leader right now, who is ahead, and the main tension or trade-off]

Do not add any other text.`;
}

/**
 * Search-grounded brief for the Friday connectivity segment — same
 * grounding discipline as evergreenBrief.
 */
export async function connectivityBrief(
  cfg: ShowConfig,
  framing: ConnectivityFraming,
  now: Date = new Date()
): Promise<{ facts: string; context: string }> {
  const response = await withRetry(() =>
    ai().models.generateContent({
      model: cfg.textModel,
      contents: connectivityBriefPrompt(cfg, framing, now),
      config: { tools: [{ googleSearch: {} }], thinkingConfig: { thinkingBudget: 0 } },
    })
  );
  const text = response.text || '';
  const get = (label: string) => {
    const m = text.match(new RegExp(`${label}:\\s*([\\s\\S]*?)(?=\\n[A-Z]+:|$)`, 'i'));
    return m ? m[1].trim() : '';
  };
  return { facts: get('FACTS'), context: get('CONTEXT') };
}

export function parseRanked(text: string): RankedStory[] {
  const stories: RankedStory[] = [];
  const blocks = text.split(/\[RANK\s*\d+\]/i).filter((b) => b.trim());
  blocks.forEach((block, i) => {
    const get = (label: string) => {
      const m = block.match(new RegExp(`${label}:\\s*([\\s\\S]*?)(?=\\n[A-Z]+:|$)`, 'i'));
      return m ? m[1].trim() : '';
    };
    const headline = get('HEADLINE');
    if (!headline) return;
    stories.push({
      rank: i + 1,
      headline: headline.replace(/^\[|\]$/g, ''),
      facts: get('FACTS'),
      context: get('CONTEXT'),
      background: get('BACKGROUND'),
      lens: get('LENS'),
      source: get('SOURCE'),
    });
  });
  return stories;
}
