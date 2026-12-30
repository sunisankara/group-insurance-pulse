/**
 * Pulse Engine — single entry point for all shows.
 * Usage: npx tsx engine/run.ts --show group-insurance [--dry-run]
 *
 * Pipeline: recall news -> rank stories -> generate script -> audit (HARD
 *   GATE) -> synthesize audio -> master mp3 -> update feed.
 * Script fallback chain: fresh script (3 attempts) -> longest complete
 *   fresh-but-short script (duration its only hard defect, above the stub
 *   floor) -> digest episode built from recent episodes (2 attempts) ->
 *   encore -> skip the day (exit non-zero).
 * A broken or truncated script is NEVER published: a missing day costs a
 * day, a 2-minute stub costs listener trust. (Rule set 2026-10-22 after
 * the Oct 21 stub episode and a run of mid-sentence endings.)
 * Exits non-zero on any failure so GitHub Actions reports red, not green.
 */
import process from 'process';
import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';
import { Buffer } from 'buffer';
import { loadShowConfig } from './config.js';
import {
  recallCandidates,
  rankStories,
  getRecentCorpus,
  dedupeStories,
  pickEvergreenTopic,
  evergreenBrief,
  shouldAddConnectivitySegment,
  connectivityBrief,
  connectivityHeadline,
  CONNECTIVITY_LENS,
} from './news.js';
import { generateScript, splitSegments, ContinuityContext } from './script.js';
import { specialFor, outlookBrief, buildSpecialStories } from './special.js';
import { synthesizeSegment } from './voices.js';
import { getChirpUsage } from './chirp.js';
import { auditScript, isPublishableShortFresh } from './audit.js';
import { buildDigestMaterial, generateDigestScript } from './digest.js';
import { generateRSSFeed } from './rss.js';
import { phoenixDate, publishedToday } from './dates.js';
import { pickEncoreSource } from './encore.js';
import { AuditResult, ConnectivityFraming, EpisodeRecord, RankedStory } from './types.js';

const args = process.argv.slice(2);
const showId = args[args.indexOf('--show') + 1];
const DRY_RUN = args.includes('--dry-run') || process.env.IS_DRY_RUN === 'true';

if (!showId) {
  console.error('Usage: npx tsx engine/run.ts --show <show-id> [--dry-run]');
  process.exit(2);
}

interface ScriptOutcome {
  script: string;
  audit: AuditResult;
  digest: boolean;
  /** Special episodes carry their own title instead of the top headline. */
  titleOverride?: string;
  /** Special episodes stay out of the 7-day dedup corpus, like digests. */
  excludeFromCorpus?: boolean;
}

/**
 * Run the fresh-script attempt loop: generate, audit, regenerate with the
 * audit's own feedback. A generation error (e.g. truncated response) counts
 * as a failed attempt, not a crashed run. Returns null if all attempts fail.
 */
async function tryFreshScript(
  cfg: ReturnType<typeof loadShowConfig>,
  stories: Parameters<typeof generateScript>[1],
  recentScripts: string[],
  continuity: ContinuityContext,
  targetMinutes: number,
  evergreen: { topic: string; angle: string } | null,
  connectivity: { framing: ConnectivityFraming } | null = null,
  special = false
): Promise<ScriptOutcome | null> {
  let feedback: string | undefined;
  let lastIssues: string[] = [];
  let softOutcome: ScriptOutcome | null = null;
  let shortOutcome: ScriptOutcome | null = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const script = await generateScript(cfg, stories, feedback, continuity, { targetMinutes, evergreen, connectivity, special });
      const audit = auditScript(cfg, script, recentScripts, { targetMinutes });
      if (audit.passed) {
        console.log(`Script audit passed on attempt ${attempt} (~${audit.estimatedMinutes?.toFixed(1)} min estimated).`);
        return { script, audit, digest: false };
      }
      if (isPublishableShortFresh(audit)) {
        // Complete and clean except for length: keep the longest such
        // attempt. Remaining attempts still try to hit the band (the
        // numeric length feedback tells them exactly how far to expand);
        // this only airs if none of them does — fresh-but-short beats a
        // repeat digest (Dec 17, 2026, second digest day running).
        if (!shortOutcome || (audit.wordCount ?? 0) > (shortOutcome.audit.wordCount ?? 0)) {
          shortOutcome = { script, audit, digest: false };
        }
        console.log(
          `Script attempt ${attempt}/3 is fresh but short (~${audit.estimatedMinutes?.toFixed(1)} min, ~${audit.wordCount} words) — held as the fallback ahead of any digest.`
        );
      }
      if (audit.hardPassed) {
        // Publishable, just not pretty: keep it as the fallback outcome and
        // let the remaining attempts try to beat it on style.
        softOutcome = { script, audit, digest: false };
        console.log(`Script audit soft-failed (attempt ${attempt}/3) — publishable, style warnings:`, audit.warnings.join('; '));
      } else {
        console.log(`Script audit failed (attempt ${attempt}/3):`, audit.issues.join('; '));
      }
      lastIssues = [...audit.issues, ...audit.warnings];
      feedback = audit.feedbackPrompt;
    } catch (err: any) {
      lastIssues = [`generation error: ${err?.message || err}`];
      feedback = `The previous attempt failed during generation (${err?.message || err}). Write a complete script that ends with a proper sign-off.`;
      console.log(`Script generation failed (attempt ${attempt}/3):`, err?.message || err);
    }
  }
  if (softOutcome) {
    console.log(
      'Publishing the best fresh script despite style warnings (soft checks never veto a day):',
      softOutcome.audit.warnings.join('; ')
    );
    softOutcome.audit = {
      ...softOutcome.audit,
      issues: softOutcome.audit.warnings.map((w) => `waived warning: ${w}`),
    };
    return softOutcome;
  }
  if (shortOutcome) {
    console.log(
      `Publishing the longest fresh-but-short script (~${shortOutcome.audit.estimatedMinutes?.toFixed(1)} min vs ~${targetMinutes} min target) instead of a repeat digest.`
    );
    shortOutcome.audit = {
      ...shortOutcome.audit,
      issues: [
        ...shortOutcome.audit.issues.map((i) => `waived short-duration: ${i}`),
        ...shortOutcome.audit.warnings.map((w) => `waived warning: ${w}`),
      ],
    };
    return shortOutcome;
  }
  console.log('Fresh script failed all 3 attempts. Last issues:', lastIssues.join('; '));
  return null;
}

/** Digest fallback: recap episode generated from the show's own archive. */
async function tryDigestScript(
  cfg: ReturnType<typeof loadShowConfig>,
  recentEpisodes: EpisodeRecord[],
  recentScripts: string[]
): Promise<ScriptOutcome | null> {
  const material = buildDigestMaterial(recentEpisodes, 4);
  if (!material) {
    console.log('Digest fallback unavailable: fewer than 2 usable recent episodes.');
    return null;
  }
  console.log(`Trying digest fallback from ${material.episodes.length} recent episodes...`);
  let feedback: string | undefined;
  let softOutcome: ScriptOutcome | null = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const script = await generateDigestScript(cfg, material, feedback);
      const audit = auditScript(cfg, script, recentScripts, { digest: true });
      if (audit.passed) {
        console.log(`Digest script audit passed on attempt ${attempt} (~${audit.estimatedMinutes?.toFixed(1)} min estimated).`);
        return { script, audit, digest: true };
      }
      if (audit.hardPassed) {
        softOutcome = { script, audit, digest: true };
        console.log(`Digest audit soft-failed (attempt ${attempt}/2) — publishable, style warnings:`, audit.warnings.join('; '));
      } else {
        console.log(`Digest audit failed (attempt ${attempt}/2):`, audit.issues.join('; '));
      }
      feedback = audit.feedbackPrompt;
    } catch (err: any) {
      feedback = `The previous attempt failed during generation (${err?.message || err}). Write a complete script that ends with a proper sign-off.`;
      console.log(`Digest generation failed (attempt ${attempt}/2):`, err?.message || err);
    }
  }
  if (softOutcome) {
    console.log('Publishing digest despite style warnings (soft checks never veto a day):', softOutcome.audit.warnings.join('; '));
    softOutcome.audit = {
      ...softOutcome.audit,
      issues: softOutcome.audit.warnings.map((w) => `waived warning: ${w}`),
    };
    return softOutcome;
  }
  return null;
}

/**
 * Encore publish: copy an older episode's MP3 into today's feed slot.
 * Zero API calls — this is the fallback that still works when the entire
 * text pipeline is down (billing outage, provider outage). Returns false
 * when the source audio file is missing from the checkout.
 */
function publishEncore(
  cfg: ReturnType<typeof loadShowConfig>,
  rssDir: string,
  dbPath: string,
  episodes: EpisodeRecord[],
  source: EpisodeRecord
): boolean {
  const srcPath = path.join(rssDir, source.audioUrl);
  if (!fs.existsSync(srcPath)) {
    console.log(`Encore source audio missing from checkout: ${source.audioUrl}`);
    return false;
  }
  const id = Date.now().toString();
  const filename = `${cfg.id}-${id}.mp3`;
  fs.copyFileSync(srcPath, path.join(rssDir, filename));
  episodes.unshift({
    id,
    date: new Date().toISOString(),
    title: `${cfg.title} Encore — ${source.title}`,
    script: source.script,
    audioUrl: filename,
    topics: [],
    mainStories: [],
    status: 'published-encore',
    auditIssues: ['encore fallback: fresh and digest generation were both unavailable'],
    audioBytes: source.audioBytes,
    durationSec: source.durationSec,
    digest: true, // encores stay out of the dedup corpus and continuity, like digests
    encoreOf: source.id,
  });
  fs.writeFileSync(dbPath, JSON.stringify(episodes, null, 2));
  const repoPath = process.env.GITHUB_REPOSITORY || 'owner/repo';
  const [owner, repoName] = repoPath.split('/');
  const baseUrl = `https://${owner}.github.io/${repoName}`;
  const feedBase = cfg.rssDir === 'rss' ? `${baseUrl}/rss` : `${baseUrl}/${cfg.rssDir}`;
  fs.writeFileSync(path.join(rssDir, 'feed.xml'), generateRSSFeed(episodes, cfg, feedBase));
  console.log(`Publishing ENCORE episode: "${source.title}" (first aired ${source.date}).`);
  console.log('--- BROADCAST COMPLETE (encore) ---');
  return true;
}

async function run() {
  const cfg = loadShowConfig(showId);
  console.log(`--- ${cfg.title.toUpperCase()}: PULSE ENGINE ---`);

  const rssDir = path.join(process.cwd(), cfg.rssDir);
  if (!fs.existsSync(rssDir)) fs.mkdirSync(rssDir, { recursive: true });
  const dbPath = path.join(rssDir, 'episodes.json');

  const id = Date.now().toString();
  const filename = `${cfg.id}-${id}.mp3`;
  const filePath = path.join(rssDir, filename);
  const pcmFile = path.join(rssDir, `temp-${id}.pcm`);

  // History first: audit cross-checks, host continuity, and digest material
  // all read the archive before today's episode exists.
  const episodes: EpisodeRecord[] = fs.existsSync(dbPath) ? JSON.parse(fs.readFileSync(dbPath, 'utf8')) : [];
  if (!DRY_RUN && publishedToday(episodes)) {
    console.log(`An episode for today (${phoenixDate(new Date())}, Phoenix) is already in the feed — nothing to do.`);
    console.log('--- BROADCAST COMPLETE (already published today) ---');
    return;
  }
  const recentScripts = episodes.slice(0, 3).map((e) => e.script || '');
  const prev = episodes[0];
  const continuity: ContinuityContext = {
    previousStories: prev && !prev.digest ? prev.mainStories || [] : [],
    previousTail: prev ? (prev.script || '').slice(-900) : '',
  };

  // Date-triggered special episode (Dec 31, 2026 year-in-review specials,
  // Shankar's ask 2026-12-30): each show airs its OWN review/outlook/
  // predictions special built from its own archive — never a combined
  // episode. The special replaces today's news slate; if its outlook
  // brief or script fails, fall through to the normal daily pipeline so
  // the day is never lost to the special.
  let outcome: ScriptOutcome | null = null;
  let stories: RankedStory[] = [];
  const special = specialFor(cfg);
  if (special) {
    console.log(`Special episode today: "${special.title}" — building from this show's own archive.`);
    try {
      const outlook = await outlookBrief(cfg, special);
      if (!outlook.facts) throw new Error('2027 outlook brief came back empty');
      stories = buildSpecialStories(cfg, special, episodes, outlook);
      outcome = await tryFreshScript(cfg, stories, recentScripts, continuity, cfg.targetMinutes, null, null, true);
      if (outcome) {
        outcome.titleOverride = special.title;
        outcome.excludeFromCorpus = true;
        console.log('Special episode script passed the audit gate.');
      } else {
        console.error('ERROR: special episode script failed all attempts — falling back to a normal episode today.');
      }
    } catch (err: any) {
      console.error(`ERROR: special episode failed (${err?.message || err}) — falling back to a normal episode today.`);
      outcome = null;
    }
  }

  if (!outcome) {
    console.log('Step 1: Recalling candidate stories...');
    const candidates = await recallCandidates(cfg);
    if (!candidates.trim()) throw new Error('News recall returned empty');

    console.log('Step 2: Ranking stories (up to 8 candidates, hard-deduped)...');
    const ranked = await rankStories(cfg, candidates, 8);
    if (ranked.length === 0) throw new Error('Ranking returned no stories');
    const fresh = dedupeStories(ranked, getRecentCorpus(cfg.rssDir));
    // Facts-first revamp (Nov 27, 2026): NO repeat refill anymore. The old
    // code topped a thin slate back up to 3 with stories from the last 7
    // days; Shankar's direction is the opposite — fewer stories covered
    // deeper, a shorter episode, and an evergreen practical segment on
    // truly thin days. Zero fresh stories still fails the day into the
    // digest/encore chain.
    stories = fresh.slice(0, 5);
    if (stories.length === 0) throw new Error('Ranking returned no fresh stories after dedup');
    if (stories.length < fresh.length || stories.length < ranked.length) {
      console.log(`Slate: ${stories.length} fresh stor${stories.length === 1 ? 'y' : 'ies'} (ranked ${ranked.length}, fresh after dedup ${fresh.length}).`);
    }

    // Friday connectivity segment (Group Insurance only, cadence set
    // 2026-12-17): deterministic, mirroring the evergreen mechanism below —
    // a search-grounded brief pushed as a segment story. Decided against
    // the ranked news slate BEFORE any evergreen segment is added, so an
    // evergreen topic can never suppress it, and skipped only when the
    // slate already carries a connectivity story. A failed/empty brief
    // never kills the day, but it is logged as an ERROR naming the missed
    // cadence — the segment must never vanish silently (that is exactly
    // what happened on Dec 18, 2026, when it existed only as prompt text).
    const newsCount = stories.length;
    const connectivityDecision = shouldAddConnectivitySegment(cfg, stories);
    let connectivity: { framing: ConnectivityFraming } | null = null;
    if (connectivityDecision.add) {
      try {
        const brief = await connectivityBrief(cfg, connectivityDecision.framing);
        if (brief.facts) {
          connectivity = { framing: connectivityDecision.framing };
          stories.push({
            rank: stories.length + 1,
            headline: connectivityHeadline(connectivityDecision.framing),
            facts: brief.facts,
            context: brief.context,
            lens: CONNECTIVITY_LENS,
          });
          console.log(`Friday connectivity segment added (${connectivityDecision.framing} framing).`);
        } else {
          console.error(
            'ERROR: Friday connectivity brief came back empty — publishing WITHOUT the weekly connectivity update; the Friday cadence is missed this week.'
          );
        }
      } catch (err: any) {
        console.error(
          `ERROR: Friday connectivity brief failed (${err?.message || err}) — publishing WITHOUT the weekly connectivity update; the Friday cadence is missed this week.`
        );
      }
    } else if (connectivityDecision.due) {
      console.log(`Friday connectivity cadence covered by the slate: ${connectivityDecision.reason}.`);
    }

    // Thin day (1-2 fresh stories): close with an evergreen practical
    // segment built from a search-grounded brief — substantive and
    // fact-anchored, not padding. A failed brief never kills the day.
    // Keyed on the news count, not stories.length, so a Friday connectivity
    // segment does not mask a thin slate. Both segments may air together
    // (thin Friday): connectivity after the news, evergreen closing; the
    // target math below adds ~3 min for each, so a 1-2 story Friday lands
    // at 14-15 min rather than padding the news.
    let evergreen: { topic: string; angle: string } | null = null;
    if (newsCount <= 2) {
      const picked = pickEvergreenTopic(cfg);
      if (picked) {
        try {
          const brief = await evergreenBrief(cfg, picked);
          if (brief.facts) {
            evergreen = picked;
            stories.push({
              rank: stories.length + 1,
              headline: picked.topic,
              facts: brief.facts,
              context: brief.context,
              lens: 'Evergreen briefing',
            });
            console.log(`Thin day: evergreen segment added — "${picked.topic}".`);
          } else {
            console.log('Thin day: evergreen brief came back empty; continuing without it.');
          }
        } catch (err: any) {
          console.log(`Thin day: evergreen brief failed (${err?.message || err}); continuing without it.`);
        }
      }
    }

    // Episode length scales with the material: a full 5-story slate gets
    // the show's full target; each missing story trims ~2 minutes; an
    // evergreen segment adds ~3 back, and so does the Friday connectivity
    // segment (a full-slate Friday therefore targets ~18 min — the weekly
    // segment is an addition, not a substitution). Shorter on thin days by
    // design — the audit band follows this target, so nobody pads to a quota.
    const TARGET_BY_COUNT: Record<number, number> = { 5: cfg.targetMinutes, 4: 13, 3: 11, 2: 9, 1: 8 };
    const targetMinutes =
      (TARGET_BY_COUNT[newsCount] ?? cfg.targetMinutes) + (evergreen ? 3 : 0) + (connectivity ? 3 : 0);
    console.log('Ranked:', stories.map((s) => `${s.rank}. ${s.headline} [${s.lens}]`).join('\n'));
    console.log(
      `Episode target: ~${targetMinutes} min (${newsCount} news stor${newsCount === 1 ? 'y' : 'ies'}${connectivity ? ' + connectivity' : ''}${evergreen ? ' + evergreen' : ''}).`
    );

    console.log('Step 3: Generating script (audit is a hard gate)...');
    outcome = await tryFreshScript(cfg, stories, recentScripts, continuity, targetMinutes, evergreen, connectivity);
  }

  if (DRY_RUN) {
    if (outcome) {
      console.log('--- DRY RUN: SCRIPT ---');
      console.log(outcome.script);
      console.log('--- END DRY RUN ---');
    } else {
      console.log('--- DRY RUN: fresh script failed all attempts; production would try the digest fallback, then skip the day. ---');
      process.exitCode = 1;
    }
    return;
  }

  const finalOutcome = outcome ?? (await tryDigestScript(cfg, episodes, recentScripts));
  if (!finalOutcome) {
    // Terminal guarantee: if the whole text pipeline is down, an honestly
    // labeled encore of an older episode still ships. A skipped day is
    // worse than a rerun; a broken stub stays unacceptable.
    // Old archive entries may point at MP3s the prune step already removed
    // from the repo, so walk candidates until one actually publishes.
    const tried = new Set<string>();
    for (let i = 0; i < episodes.length; i++) {
      const source = pickEncoreSource(episodes.filter((e) => !tried.has(e.id)));
      if (!source) break;
      tried.add(source.id);
      if (publishEncore(cfg, rssDir, dbPath, episodes, source)) {
        return;
      }
    }
    throw new Error('Script generation failed (fresh x3, digest x2) and no encore source is available. Skipping today\'s episode rather than publishing a broken one.');
  }
  if (finalOutcome.digest) {
    console.log('Publishing DIGEST episode (fresh script could not pass the audit today).');
  }
  const { script, audit } = finalOutcome;

  console.log('Step 4: Synthesizing audio (one call per segment)...');
  const segments = splitSegments(script);
  if (fs.existsSync(pcmFile)) fs.unlinkSync(pcmFile);
  // ~0.45s of silence between segments: concatenated TTS with no gaps is a
  // machine tell; human podcasts breathe between topics.
  const SILENCE = Buffer.alloc(Math.floor(24000 * 2 * 0.45));
  for (let i = 0; i < segments.length; i++) {
    console.log(`   -> Segment ${i + 1}/${segments.length}...`);
    const chunks = await synthesizeSegment(cfg, segments[i]);
    for (const chunk of chunks) {
      fs.appendFileSync(pcmFile, Buffer.from(chunk, 'base64'));
    }
    if (i < segments.length - 1) fs.appendFileSync(pcmFile, SILENCE);
  }
  if (!fs.existsSync(pcmFile)) throw new Error('No audio produced');
  // Chirp bills (and free-tier-counts) synthesized characters including
  // SSML markup; log the run total so monthly usage vs the 1M free tier
  // can be tracked from the Actions logs.
  const chirpUsage = getChirpUsage();
  if (chirpUsage.calls > 0 || chirpUsage.fallbacks > 0) {
    console.log(
      `Chirp TTS usage this run: ${chirpUsage.characters} characters (incl. SSML markup) ` +
        `across ${chirpUsage.calls} call(s); ${chirpUsage.fallbacks} segment(s) fell back to Gemini.`
    );
  }

  console.log('Step 5: Mastering (loudness-normalized)...');
  execSync(
    `ffmpeg -y -f s16le -ar 24000 -ac 1 -i "${pcmFile}" -af loudnorm=I=-16:TP=-1.5:LRA=11 -acodec libmp3lame -ab 128k "${filePath}"`
  );
  fs.unlinkSync(pcmFile);

  console.log('Step 6: Updating feed...');
  const audioBytes = fs.statSync(filePath).size;
  let durationSec: number | undefined;
  try {
    const out = execSync(`ffprobe -v error -show_entries format=duration -of csv=p=0 "${filePath}"`).toString().trim();
    const parsed = parseFloat(out);
    if (Number.isFinite(parsed) && parsed > 0) durationSec = Math.round(parsed);
  } catch {
    console.log('WARNING: ffprobe duration lookup failed; feed will carry the target duration for this episode.');
  }

  // The evergreen and connectivity segments are briefings, not news
  // stories: keep them out of the episode's story list (and therefore out
  // of the 7-day dedup corpus, where their generic wording — or a
  // catch-up landmark — could block real news).
  const topStories = finalOutcome.excludeFromCorpus
    ? []
    : stories
        .filter((s) => s.lens !== 'Evergreen briefing' && s.lens !== CONNECTIVITY_LENS)
        .map((s) => s.headline);
  episodes.unshift({
    id,
    date: new Date().toISOString(),
    title: finalOutcome.digest
      ? `${cfg.title} Digest — Week in Review`
      : finalOutcome.titleOverride || topStories[0] || `${cfg.title} Briefing`,
    script,
    audioUrl: filename, // feed base already includes the rss dir
    topics: finalOutcome.digest ? [] : topStories,
    mainStories: finalOutcome.digest ? [] : topStories,
    status: finalOutcome.digest ? 'published-digest' : 'published',
    auditIssues: audit.issues,
    audioBytes,
    durationSec,
    digest: finalOutcome.digest || undefined,
  });

  // Backfill real sizes/durations for older episodes whose MP3s sit in this
  // directory, so the feed stops advertising length="0" / a fake duration.
  for (const e of episodes) {
    if (e.audioBytes && e.durationSec) continue;
    if (!e.audioUrl || e.audioUrl.startsWith('http')) continue; // legacy audio hosted elsewhere
    const p = path.join(rssDir, e.audioUrl);
    if (!fs.existsSync(p)) continue;
    try {
      if (!e.audioBytes) e.audioBytes = fs.statSync(p).size;
      if (!e.durationSec) {
        const out = execSync(`ffprobe -v error -show_entries format=duration -of csv=p=0 "${p}"`).toString().trim();
        const parsed = parseFloat(out);
        if (Number.isFinite(parsed) && parsed > 0) e.durationSec = Math.round(parsed);
      }
    } catch {
      /* backfill is best-effort; never fail a broadcast over feed metadata */
    }
  }

  fs.writeFileSync(dbPath, JSON.stringify(episodes, null, 2));

  const repoPath = process.env.GITHUB_REPOSITORY || 'owner/repo';
  const [owner, repoName] = repoPath.split('/');
  const baseUrl = `https://${owner}.github.io/${repoName}`;
  const feedBase = cfg.rssDir === 'rss' ? `${baseUrl}/rss` : `${baseUrl}/${cfg.rssDir}`;
  fs.writeFileSync(path.join(rssDir, 'feed.xml'), generateRSSFeed(episodes, cfg, feedBase));

  console.log('--- BROADCAST COMPLETE ---');
}

run().catch((err) => {
  console.error('--- ENGINE ERROR ---', err?.message || err);
  const msg = String(err?.message || err || '');
  if (
    msg.includes('RESOURCE_EXHAUSTED') ||
    msg.includes('prepayment credits are depleted') ||
    msg.includes('"code":402')
  ) {
    console.error(
      'ACTION REQUIRED: the Gemini API project is out of AI Studio prepayment credits. ' +
        'Top up at https://ai.studio/projects (enable auto-recharge) — every show will keep failing at Step 1 until this is done.'
    );
  }
  process.exit(1);
});
