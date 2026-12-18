import fs from 'fs';
import path from 'path';
import { parse } from 'yaml';
import { ShowConfig, TtsProvider } from './types.js';

export function loadShowConfig(showId: string, repoRoot: string = process.cwd()): ShowConfig {
  const showDir = path.join(repoRoot, 'shows', showId);
  const yamlPath = path.join(showDir, 'show.yaml');
  if (!fs.existsSync(yamlPath)) {
    throw new Error(`Unknown show '${showId}': ${yamlPath} not found`);
  }
  const raw = parse(fs.readFileSync(yamlPath, 'utf8'));

  const readDoc = (name: string) => {
    const p = path.join(showDir, name);
    if (!fs.existsSync(p)) throw new Error(`Missing ${name} for show '${showId}'`);
    return fs.readFileSync(p, 'utf8');
  };

  const readOptionalDoc = (name: string) => {
    const p = path.join(showDir, name);
    return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
  };

  if (!raw.hosts || raw.hosts.length !== 2) {
    throw new Error(`show.yaml for '${showId}' must define exactly 2 hosts`);
  }
  if (raw.ttsProvider !== undefined && raw.ttsProvider !== 'gemini' && raw.ttsProvider !== 'chirp') {
    throw new Error(`show.yaml for '${showId}': ttsProvider must be 'gemini' or 'chirp'`);
  }
  const voices = raw.hosts.map((h: any) => h.voice);
  if (new Set(voices).size !== 2) {
    throw new Error(`show.yaml for '${showId}': the two hosts must use different voices`);
  }

  return {
    id: showId,
    title: raw.title,
    feedTitle: raw.feedTitle || raw.title,
    author: raw.author,
    email: raw.email,
    summary: raw.summary,
    description: raw.description,
    categories: raw.categories || [],
    coverFile: raw.coverFile || 'cover.jpg',
    language: raw.language || 'en-us',
    hosts: raw.hosts,
    ttsProvider: raw.ttsProvider,
    ttsModel: raw.ttsModel || 'gemini-3.8-flash-tts',
    textModel: raw.textModel || 'gemini-2.5-flash',
    targetMinutes: raw.targetMinutes || 15,
    wordsPerMinute: raw.wordsPerMinute || 150,
    fridayConnectivitySegment: raw.fridayConnectivitySegment === true,
    rssDir: raw.rssDir,
    scheduleCron: raw.scheduleCron || '',
    hostsDoc: readDoc('hosts.md'),
    lensesDoc: readDoc('lenses.md'),
    newsDoc: readDoc('news.md'),
    evergreenDoc: readOptionalDoc('evergreen.md'),
    ...loadFeeds(showDir),
  };
}

/** Optional shows/<id>/feeds.yaml: { feeds: [{name, url}], keywords: [...] }. */
function loadFeeds(showDir: string): { feeds: { name: string; url: string }[]; feedKeywords: string[] } {
  const p = path.join(showDir, 'feeds.yaml');
  if (!fs.existsSync(p)) return { feeds: [], feedKeywords: [] };
  const raw = parse(fs.readFileSync(p, 'utf8')) || {};
  const feeds = (raw.feeds || []).filter((f: any) => f?.name && f?.url);
  // YAML parses unquoted numeric keywords (e.g. 834) as numbers — coerce to
  // strings so a keyword can never crash keyword matching (2026-12-17).
  const feedKeywords = (raw.keywords || []).map((k: unknown) => String(k));
  return { feeds, feedKeywords };
}

/**
 * Which TTS provider voices a show. Resolution order: the show's own
 * `ttsProvider` in show.yaml wins (per-show opt in/out), then the
 * TTS_PROVIDER environment variable (global switch — set it to 'chirp' to
 * make Chirp 3 HD the default), then 'gemini' so the existing path stays
 * the default until the new one is deliberately enabled.
 */
export function resolveTtsProvider(cfg: ShowConfig): TtsProvider {
  if (cfg.ttsProvider) return cfg.ttsProvider;
  const env = process.env.TTS_PROVIDER;
  if (env === 'chirp' || env === 'gemini') return env;
  return 'gemini';
}

export function listShows(repoRoot: string = process.cwd()): string[] {
  const dir = path.join(repoRoot, 'shows');
  return fs.readdirSync(dir).filter((d) => fs.statSync(path.join(dir, d)).isDirectory());
}
