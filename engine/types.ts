export interface HostConfig {
  name: string;
  voice: string; // Gemini prebuilt voice name, e.g. 'Kore'
  chirpVoice?: string; // Google Cloud TTS Chirp 3 HD voice name, e.g. 'en-US-Chirp3-HD-Aoede'
}

export type TtsProvider = 'gemini' | 'chirp';

export interface ShowConfig {
  id: string; // 'group-insurance' | 'healthcare'
  title: string; // "Group Insurance Daily Pulse"
  feedTitle: string;
  author: string;
  email: string;
  summary: string;
  description: string;
  categories: string[];
  coverFile: string;
  language: string;
  hosts: HostConfig[]; // exactly 2
  /** Per-show TTS provider override; when unset, TTS_PROVIDER env, then 'gemini'. */
  ttsProvider?: TtsProvider;
  ttsModel: string;
  textModel: string;
  targetMinutes: number;
  wordsPerMinute: number;
  /**
   * Deterministic Friday B2B/API connectivity segment (show.yaml
   * `fridayConnectivitySegment: true`). Only Group Insurance sets it;
   * shows without it (Healthcare) never get the segment.
   */
  fridayConnectivitySegment?: boolean;
  rssDir: string; // relative output dir, e.g. 'rss' or 'rss/healthcare'
  scheduleCron: string;
  // loaded markdown docs
  hostsDoc: string;
  lensesDoc: string;
  newsDoc: string;
  /** Evergreen practical-segment topic bank (shows/<id>/evergreen.md); '' when the show has none. */
  evergreenDoc: string;
  /** Trade-press RSS sources scoured directly each run (shows/<id>/feeds.yaml); [] when none. */
  feeds: { name: string; url: string }[];
  /** Headline filter for feed seeds; empty = keep everything fresh. */
  feedKeywords: string[];
}

/**
 * Framing for the Friday connectivity segment: 'catch-up' during the
 * Dec 18, 2026 – Jan 15, 2027 window (older landmark stories deliberately
 * included while the audience comes up to speed), 'weekly' otherwise
 * (latest news only, quiet week = short trend check).
 */
export type ConnectivityFraming = 'catch-up' | 'weekly';

export interface RankedStory {
  rank: number;
  headline: string;
  facts: string;
  context: string;
  /** Deeper background: company snapshot, history of the issue, prior related moves, market context. */
  background?: string;
  lens: string; // lens name from lenses.md
  source?: string;
}

export interface EpisodeRecord {
  id: string;
  date: string;
  title: string;
  script: string;
  audioUrl: string;
  topics: string[];
  mainStories: string[];
  status: string;
  auditIssues: string[];
  /** Real MP3 size in bytes (backfilled at publish; legacy items may lack it). */
  audioBytes?: number;
  /** Real MP3 duration in seconds (backfilled at publish). */
  durationSec?: number;
  /** True for digest/look-back fallback episodes — excluded from the story dedup corpus. */
  digest?: boolean;
  /** For encore fallback episodes: the id of the original episode republished. */
  encoreOf?: string;
}

export interface AuditResult {
  /** Fully clean: no hard issues and no soft warnings. */
  passed: boolean;
  /** No hard (publishing-blocking) issues; soft warnings may remain. */
  hardPassed: boolean;
  /** Hard issues: defects that must never reach the feed. */
  issues: string[];
  /** Soft warnings: style/quality problems that trigger regeneration but never veto a day on their own. */
  warnings: string[];
  feedbackPrompt?: string;
  estimatedMinutes?: number;
  /** Dialogue word count behind estimatedMinutes. */
  wordCount?: number;
  /** The day's scaled target the duration band was checked against. */
  targetMinutes?: number;
  /** Set only when estimated duration fell outside the band. */
  durationIssue?: 'short' | 'long';
}
