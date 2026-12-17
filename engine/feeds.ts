/**
 * Trade-press RSS scouring layer.
 *
 * Named sources in shows/<id>/feeds.yaml are fetched directly on every run —
 * deterministically, not left to search grounding to surface. Headlines from
 * the last 72 hours that match the show's keywords are injected into the
 * recall prompt as candidate seeds; the researcher model then verifies and
 * expands the qualifying ones via search. A feed that fails (timeout, 403,
 * malformed) is logged and skipped — it never blocks the episode.
 */

export interface FeedSource {
  name: string;
  url: string;
}

export interface FeedItem {
  source: string;
  title: string;
  link: string;
  published?: Date;
  summary?: string;
}

const FETCH_TIMEOUT_MS = 10_000;
const MAX_AGE_MS = 72 * 60 * 60 * 1000; // seeds may predate the 48h window slightly; recall enforces dates
const MAX_SEEDS = 40;

function decodeEntities(s: string): string {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tag(block: string, name: string): string {
  const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i'));
  return m ? decodeEntities(m[1]) : '';
}

/** Parse RSS 2.0 <item> and Atom <entry> blocks. Tolerant by design: no XML dependency. */
export function parseFeed(xml: string, sourceName: string): FeedItem[] {
  const items: FeedItem[] = [];
  const blocks = xml.match(/<(item|entry)(?:\s[^>]*)?>[\s\S]*?<\/\1>/gi) || [];
  for (const block of blocks) {
    const title = tag(block, 'title');
    if (!title) continue;
    // RSS: <link>url</link>; Atom: <link href="url" .../>
    let link = tag(block, 'link');
    if (!link) {
      const href = block.match(/<link[^>]*href="([^"]+)"/i);
      link = href ? href[1] : '';
    }
    const dateStr = tag(block, 'pubDate') || tag(block, 'published') || tag(block, 'updated') || tag(block, 'dc:date');
    const published = dateStr ? new Date(dateStr) : undefined;
    const summary = tag(block, 'description') || tag(block, 'summary');
    items.push({
      source: sourceName,
      title,
      link,
      published: published && !isNaN(published.getTime()) ? published : undefined,
      summary: summary ? summary.slice(0, 300) : undefined,
    });
  }
  return items;
}

export function matchesKeywords(item: FeedItem, keywords: string[]): boolean {
  if (!keywords.length) return true;
  const hay = `${item.title} ${item.summary || ''}`.toLowerCase();
  return keywords.some((k) => hay.includes(String(k).toLowerCase()));
}

async function fetchFeed(src: FeedSource): Promise<FeedItem[]> {
  const res = await fetch(src.url, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; PulseEngine/2.0; +https://github.com/sunisankara/group-insurance-pulse)' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return parseFeed(await res.text(), src.name);
}

/**
 * Scour all configured feeds and return a prompt block of candidate seeds,
 * or '' when the show has no feeds / nothing matched. Never throws.
 */
export async function feedSeedBlock(
  feeds: FeedSource[],
  keywords: string[],
  now: Date = new Date(),
): Promise<string> {
  if (!feeds.length) return '';
  const results = await Promise.allSettled(feeds.map(fetchFeed));
  const items: FeedItem[] = [];
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') {
      console.log(`   feed ${feeds[i].name}: ${r.value.length} items`);
      items.push(...r.value);
    } else {
      console.log(`   feed ${feeds[i].name}: FAILED (${r.reason?.message || r.reason}) — skipped`);
    }
  });

  const fresh = items
    .filter((it) => !it.published || now.getTime() - it.published.getTime() <= MAX_AGE_MS)
    .filter((it) => matchesKeywords(it, keywords))
    .sort((a, b) => (b.published?.getTime() || 0) - (a.published?.getTime() || 0));

  // Dedupe near-identical headlines across outlets (same wire story).
  const seen = new Set<string>();
  const seeds: FeedItem[] = [];
  for (const it of fresh) {
    const key = it.title.toLowerCase().replace(/[^a-z0-9 ]/g, '').split(' ').slice(0, 8).join(' ');
    if (seen.has(key)) continue;
    seen.add(key);
    seeds.push(it);
    if (seeds.length >= MAX_SEEDS) break;
  }

  console.log(`   feed seeds: ${seeds.length} keyword-matched headlines from ${feeds.length} sources`);
  if (!seeds.length) return '';

  const lines = seeds.map((it) => {
    const when = it.published ? ` (${it.published.getMonth() + 1}/${it.published.getDate()})` : '';
    return `- [${it.source}${when}] ${it.title}${it.link ? ` — ${it.link}` : ''}`;
  });
  return `
TRADE-PRESS FEED HEADLINES — scoured directly from named industry sources this run. These are real, current headlines, not search results. Treat them as candidate seeds: for any that fit the verticals, targets, and date rules above, verify and expand them via search (hard numbers, background) and include them as candidates with that outlet as SOURCE. A qualifying story found here must not be dropped just because general coverage has not picked it up. Ignore seeds that fall outside the date window or the show's scope.
${lines.join('\n')}
`;
}
