/**
 * Date-triggered special episodes (first: the Dec 31, 2026 year-in-review
 * specials, Shankar's ask 2026-12-30). Each show gets its OWN special —
 * its own 2026 review themes and its own bold 2027 predictions, built
 * from that show's archive — never a combined episode.
 *
 * A special replaces the day's news slate: opening acknowledgment that
 * 2026 was the show's first year and it has learnt and matured, a
 * 2026-in-review segment from the archive themes below, a search-grounded
 * 2027 outlook brief (same grounding discipline as the evergreen and
 * connectivity briefs), and numbered, falsifiable predictions the hosts
 * invite listeners to score next December. Predictions are labelled
 * predictions in the material, never reported facts.
 *
 * Failure discipline mirrors the rest of the engine: if the outlook brief
 * or the special script fails, run.ts logs it loudly and falls back to
 * the normal daily pipeline — the day is never lost to the special.
 */
import { GoogleGenAI } from '@google/genai';
import { ShowConfig, RankedStory, EpisodeRecord } from './types.js';
import { phoenixDate } from './dates.js';
import { isNonRetryable } from './news.js';

function ai() {
  return new GoogleGenAI({ apiKey: process.env.API_KEY });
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

export interface SpecialPrediction {
  call: string;
  wrongIf: string;
}

export interface SpecialEpisode {
  /** Phoenix calendar date the special airs (YYYY-MM-DD). */
  date: string;
  title: string;
  /** The first-year acknowledgment the hosts open with, in their words. */
  opening: string;
  reviewHeadline: string;
  /** This show's own 2026 themes, drawn from what it actually aired. */
  reviewFacts: string;
  reviewContext: string;
  /** What the search-grounded 2027 outlook brief must research. */
  outlookFocus: string;
  /** This show's own bold predictions — specific and falsifiable. */
  predictions: SpecialPrediction[];
}

const OPENING =
  '2026 was our first year, and we have learnt and matured. We started as a daily summary; we learnt — in public — to be fact-dense, to go deeper on thin days instead of padding, to stop repeating ourselves, and to anchor opinion to evidence. This episode is what that year taught us, what 2027 is setting up, and the specific calls we are willing to be scored on next December.';

/**
 * Keyed `${showId}:${phoenixDate}`. Content prepared 2026-12-30 from each
 * show's own archive (Group Insurance: 178 episodes from Apr 15, 2026;
 * Healthcare: 218 episodes from Feb 20, 2026 — counts recomputed live at
 * build time in buildSpecialStories).
 */
const SPECIALS: Record<string, SpecialEpisode> = {
  'group-insurance:2026-12-31': {
    date: '2026-12-31',
    title: '2026 in Review: Our First Year, the 2027 Outlook, and Bold Predictions',
    opening: OPENING,
    reviewHeadline: '2026 in review: the leave-and-absence year, legacy blocks de-risked, connectivity became table stakes',
    reviewFacts: [
      'Archive weight across the year: Prudential, Unum, MetLife and Aflac dominated carrier coverage; claims, premiums, acquisitions and reinsurance recurred all year; AI appeared throughout, and API/connectivity coverage built toward year-end, with the first guaranteed Friday connectivity segment airing Dec 25.',
      'Theme 1 — the leave-and-absence year: New York Life Group Benefit Solutions research showed only about a third of workers comfortable taking the leave they need, and its leadership handover takes effect Jan 1, 2027; absence moved from administration to workforce strategy.',
      'Theme 2 — long-term care and reinsurance repricing: Unum\'s LTC reinsurance and reserve scrutiny and Mutual of Omaha\'s in-force LTCI rate adjustments showed legacy blocks being actively de-risked, not just reserved against.',
      'Theme 3 — connectivity became table stakes: EDI plus EOI single sign-on plus EOI decision APIs became the baseline employers and platforms expect; real-time eligibility and plan-design APIs are the frontier.',
      'Theme 4 — trust and security: carrier data breaches and class actions, including Mutual of Omaha\'s, sat alongside AI adoption all year.',
    ].join('\n'),
    reviewContext:
      'The through-line of 2026: group carriers stopped selling only products and started competing on the machinery around them — absence management, legacy-block clean-up, and how easily an employer can connect.',
    outlookFocus:
      'the 2027 outlook for US group insurance: leave and absence management, long-term care legacy blocks and reinsurance, employer-carrier API connectivity (EOI, eligibility, plan design), carrier data security and AI adoption, and any named 2027 regulatory or market deadlines already on the calendar',
    predictions: [
      {
        call: 'At least two top-10 group carriers will announce a real-time eligibility or plan-design API — not just EOI — by Dec 31, 2027.',
        wrongIf: 'announcements stay at the EOI and single sign-on level.',
      },
      {
        call: 'A major carrier will exit or reinsure another legacy long-term care block in 2027, following the Unum pattern.',
        wrongIf: 'no such transaction is announced in 2027.',
      },
      {
        call: 'Leave and absence management will be sold as a standalone platform by at least one carrier that today only bundles it.',
        wrongIf: 'packaging is unchanged at the end of 2027.',
      },
      {
        call: 'One carrier data breach in 2027 will trigger a named regulatory action, not just class actions.',
        wrongIf: 'breaches draw only private suits.',
      },
    ],
  },
  'healthcare:2026-12-31': {
    date: '2026-12-31',
    title: '2026 in Review: Our First Year, the 2027 Outlook, and Bold Predictions',
    opening: OPENING,
    reviewHeadline: '2026 in review: prior-auth reform reached legislation, consolidation met its referee, AI moved to governance',
    reviewFacts: [
      'Archive weight across the year: hospitals, acquisitions, Medicaid, Medicare Advantage and prior authorization dominated; AI was the single most recurring technology theme; GLP-1 moved from a drug story to a benefit-design story, including co-branded 2027 Medicare Advantage plans integrating GLP-1 access.',
      'Theme 1 — prior authorization reform reached legislation: the year-end package paired Medicare physician payment relief with prior-auth reform.',
      'Theme 2 — consolidation met its referee: the FTC forced unwinding of Texas anesthesia acquisitions while large deals kept coming.',
      'Theme 3 — public-program pressure: Medicaid eligibility and 340B rollbacks and Medicare payment rules set the margin story heading into 2027.',
      'Theme 4 — AI moved from pilots to governance: regulatory sandboxes for AI-enabled devices arrived alongside deployment.',
    ].join('\n'),
    reviewContext:
      'The through-line of 2026: the money and the rules moved at the same time — payers and providers consolidated and automated while regulators and public programs rewrote the terms underneath them.',
    outlookFocus:
      'the 2027 outlook for US healthcare: prior-authorization reform implementation, FTC scrutiny of provider consolidation, Medicaid and Medicare Advantage payment and eligibility policy, GLP-1 coverage and benefit design, and AI governance in clinical settings, including any named 2027 deadlines already on the calendar',
    predictions: [
      {
        call: 'Prior-authorization reform will produce measurable turnaround-time reporting by at least three national payers in 2027.',
        wrongIf: 'reform stays statutory with no published metrics.',
      },
      {
        call: 'GLP-1 access will be a named differentiator in 2028 Medicare Advantage marketing filed during 2027.',
        wrongIf: 'plans keep it as formulary fine print.',
      },
      {
        call: 'The FTC will challenge at least one more provider roll-up on the anesthesia precedent.',
        wrongIf: 'no new challenge is filed in 2027.',
      },
      {
        call: 'At least one health system will disclose AI-related clinical incidents in a public quality report in 2027.',
        wrongIf: 'AI governance stays entirely internal.',
      },
    ],
  },
};

/** The special scheduled for this show today (Phoenix), or null. */
export function specialFor(cfg: ShowConfig, now: Date = new Date()): SpecialEpisode | null {
  return SPECIALS[`${cfg.id}:${phoenixDate(now)}`] ?? null;
}

/** Pure prompt builder for the outlook brief — exported so tests can pin it. */
export function outlookBriefPrompt(cfg: ShowConfig, special: SpecialEpisode, now: Date = new Date()): string {
  const today = now.toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'America/Phoenix',
  });
  return `Act as a Senior Industry Researcher preparing the 2027 outlook segment of a year-in-review special for "${cfg.title}", a show for senior industry leaders.

TODAY'S DATE IS: ${today}.

TASK: Research ${special.outlookFocus}. Produce a compact, fact-dense brief the hosts can build a 3-4 minute outlook segment from. Ground it in what is already known and scheduled: named companies, regulators, and programs; reported numbers; rules and deadlines with their actual effective dates in 2027. Distinguish clearly between what is already decided or scheduled and what is merely expected. Never invent a development, date, or figure, and do not present speculation as fact — the hosts' own predictions come in a separate segment.

OUTPUT FORMAT — exactly these labeled lines:
FACTS: [5-7 bullets: named examples, dates, numbers, scheduled 2027 milestones]
CONTEXT: [2-3 sentences: the main tension or trade-off a senior leader should watch in 2027]

Do not add any other text.`;
}

/**
 * Search-grounded 2027 outlook brief — same grounding discipline as
 * evergreenBrief/connectivityBrief in news.ts.
 */
export async function outlookBrief(
  cfg: ShowConfig,
  special: SpecialEpisode
): Promise<{ facts: string; context: string }> {
  const response = await withRetry(() =>
    ai().models.generateContent({
      model: cfg.textModel,
      contents: outlookBriefPrompt(cfg, special),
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
 * Build the special's segment slate from this show's own material: the
 * first-year opening (archive stats computed live), the show's 2026
 * review themes, the grounded 2027 outlook, and its own numbered bold
 * predictions with their wrong-if conditions.
 */
export function buildSpecialStories(
  cfg: ShowConfig,
  special: SpecialEpisode,
  episodes: EpisodeRecord[],
  outlook: { facts: string; context: string }
): RankedStory[] {
  const aired = episodes.filter((e) => e.date && !Number.isNaN(new Date(e.date).getTime()));
  const first = aired.length ? aired[aired.length - 1] : null;
  const firstDate = first
    ? new Date(first.date).toLocaleDateString('en-US', {
        month: 'long',
        day: 'numeric',
        year: 'numeric',
        timeZone: 'America/Phoenix',
      })
    : 'earlier this year';
  const predictionFacts = special.predictions
    .map((p, i) => `Prediction ${i + 1}: ${p.call} We are wrong if ${p.wrongIf}`)
    .join('\n');
  return [
    {
      rank: 1,
      headline: 'Our first year: what 2026 taught this show',
      facts: `This show launched ${firstDate} and has aired ${aired.length} episodes in 2026, its first year. The hosts open by acknowledging exactly that, in this spirit: "${special.opening}" The show matured over the year: it moved from summarizing headlines to fact-dense coverage, deeper treatment on thin days instead of padding, a hard rule against repeating stories, and opinion anchored to stated facts.`,
      context:
        'This is a year-in-review special, not a news day: the hosts look back at what the industry did in 2026, look ahead to 2027, and put specific predictions on the record.',
      lens: 'Year in review',
    },
    {
      rank: 2,
      headline: special.reviewHeadline,
      facts: special.reviewFacts,
      context: special.reviewContext,
      lens: 'Year in review',
    },
    {
      rank: 3,
      headline: 'The 2027 outlook: what is already in motion',
      facts: outlook.facts,
      context: outlook.context,
      lens: '2027 outlook',
    },
    {
      rank: 4,
      headline: 'Bold predictions for 2027 — score us next December',
      facts: predictionFacts,
      context:
        'These are the hosts\' own predictions, stated as predictions, each specific enough to be proven wrong. The hosts invite listeners to hold them to account when the show scores them next December.',
      lens: 'Bold predictions',
    },
  ];
}
