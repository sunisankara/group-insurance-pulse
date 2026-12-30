import { loadShowConfig, resolveTtsProvider } from './engine/config.js';
import { parseRanked, newsWindow, dedupeStories, extractLensNames, extractPriorityWatch, priorityWindow, extractEvergreenTopics, pickEvergreenTopic, shouldAddConnectivitySegment, connectivityFraming, connectivityBriefPrompt, connectivityHeadline, pickCatchUpLandmarks, slateHasConnectivity } from './engine/news.js';
import { splitSegments, splitOversizedSegment, connectivitySegmentNote, specialSegmentNote } from './engine/script.js';
import { specialFor, outlookBriefPrompt, buildSpecialStories } from './engine/special.js';
import { auditScript, isPublishableShortFresh } from './engine/audit.js';
import { generateRSSFeed } from './engine/rss.js';
import { phoenixDate, publishedToday } from './engine/dates.js';
import { pickEncoreSource } from './engine/encore.js';
import {
  CHIRP_TTS_ENDPOINT,
  CHIRP_SSML_TAGS,
  applyPronunciations,
  buildTurnSsml,
  prosodyForHost,
  parseTurns,
  splitTurnText,
  chirpSynthesizeSsml,
  synthesizeSegmentChirp,
  getChirpUsage,
  resetChirpUsage,
} from './engine/chirp.js';

let pass = 0, fail = 0;
const ok = (name: string, cond: boolean) => { cond ? pass++ : (fail++, console.log('FAIL:', name)); };

// 1. configs load, voices distinct per show, and distinct ACROSS shows
const gi = loadShowConfig('group-insurance');
const hc = loadShowConfig('healthcare');
ok('gi title', gi.title === 'Group Insurance Daily Pulse');
ok('gi rssDir legacy', gi.rssDir === 'rss');
ok('hc rssDir', hc.rssDir === 'rss/healthcare');
const allVoices = [...gi.hosts, ...hc.hosts].map(h => h.voice);
ok('4 unique voices across shows', new Set(allVoices).size === 4);
ok('gi keeps Kore+Puck', gi.hosts[0].voice === 'Kore' && gi.hosts[1].voice === 'Puck');
ok('hc gets Charon+Aoede', hc.hosts[0].voice === 'Charon' && hc.hosts[1].voice === 'Aoede');
ok('hosts docs loaded', gi.hostsDoc.includes('Aria') && hc.hostsDoc.includes('Alex'));
ok('lenses docs loaded', gi.lensesDoc.includes('The Regulator') && hc.lensesDoc.includes('The CMS Regulator'));

// 2. newsWindow handles month boundary
const w = newsWindow(new Date(2026, 9, 1)); // Oct 1
ok('month boundary', w.day1 === '9/30' && w.day2 === '10/1');

// 3. parseRanked
const ranked = parseRanked(`[RANK 1]\nHEADLINE: MetLife buys X\nFACTS: $2B deal\nCONTEXT: Big for carriers\nLENS: The CFO\n[RANK 2]\nHEADLINE: DOI acts\nFACTS: fine $5M\nCONTEXT: compliance\nLENS: The Regulator`);
ok('parse 2 stories', ranked.length === 2 && ranked[0].lens === 'The CFO' && ranked[1].headline === 'DOI acts');

// 4. segment splitting keeps speaker labels on oversized pieces
const seg = 'Aria: ' + 'x '.repeat(3000) + '\nDorian: short reply here.';
const pieces = splitOversizedSegment(seg, ['Aria', 'Dorian'], 4500);
ok('oversized split keeps labels', pieces.length === 2 && pieces[1].startsWith('Dorian:'));
const script = `Aria: Headline one is here today.\nDorian: I agree, and here is why it matters for brokers.\n[TRANSITION]\nAria: Second story headline.\nDorian: The numbers back it up.`;
ok('splitSegments', splitSegments(script).length === 2);

// 5. audit catches problems, passes good script
const topics = ['loss ratios in group disability', 'broker consolidation trends', 'PFML mandate expansion', 'claims automation pilots', 'reinsurance treaty renewals', 'enrollment platform upgrades'];
const good = Array.from({length: 60}, (_, i) =>
  `Aria: On ${topics[i % topics.length]}, the development numbered ${i} deserves scrutiny because the underlying economics shift materially for carriers.\nDorian: From the field, item ${i} lands differently — the enrollment data points to a practical opening here worth testing this quarter.`).join('\n')
  + '\nAria: Thanks for joining us on Group Insurance Daily Pulse.\nDorian: We\'ll be back tomorrow — see you then.';
const aGood = auditScript(gi, good);
ok('audit passes decent script', aGood.passed);
const bad = 'Aria: hi.\n'.repeat(50);
const aBad = auditScript(gi, bad);
ok('audit fails tiny script', !aBad.passed && aBad.issues.some(i => i.includes('duration')));
// duplicated story across two segments must be caught
const dupStory = 'Aria: MetLife announced a two billion dollar acquisition of a dental carrier today, expanding its voluntary benefits footprint significantly across the midwest region.\nDorian: That dental deal reshapes the voluntary market in ways brokers will feel immediately this enrollment season.';
const dup = Array.from({length: 30}, () => `Aria: Fresh analysis point here with completely original wording about market dynamics today.\nDorian: And a genuinely different distribution take with new phrasing nobody has used before.`).join('\n')
  + '\n[TRANSITION]\n' + dupStory
  + '\n[TRANSITION]\n' + dupStory;
const aDup = auditScript(gi, dup);
ok('audit catches duplicated story', !aDup.passed && aDup.warnings.some(i => i.includes('duplicated story')));

// 5b. Oct 2026 regressions: truncated script (mid-sentence, no sign-off) must
// fail; AI-tell phrases must fail. Nov 27, 2026 (facts-first revamp):
// fabricated first-person anecdotes are a HARD failure in ANY episode —
// fresh or repeated — and so are asterisks and closing reprises.
const truncated = good.slice(0, good.length - 400) + ' and that is why brokers are so';
ok('audit fails truncated script', !auditScript(gi, truncated).passed);
const withTell = good.replace('deserves scrutiny', 'deserves scrutiny — moreover, it is a landscape worth mapping');
ok('audit fails AI-tell phrasing', !auditScript(gi, withTell).passed);
ok('AI-tell is a soft warning, not a veto', auditScript(gi, withTell).hardPassed);
ok('truncated script is a hard failure', !auditScript(gi, truncated).hardPassed);
const roomToday = good + '\nAria: One more thing before we go.\nDorian: I was in a room in Dallas where a broker said the same thing.';
const roomRecent = ['Aria: Earlier.\nDorian: I was in a room last week where this exact fight played out.'];
ok('audit fails repeated room anecdote', !auditScript(gi, roomToday, roomRecent).passed);
ok('audit hard-fails room anecdote even when fresh', !auditScript(gi, roomToday, []).hardPassed);
const clientAnecdote = good + '\nDorian: I talked to a client the other day who is seeing exactly this.';
ok('audit hard-fails client anecdote', !auditScript(gi, clientAnecdote).hardPassed && auditScript(gi, clientAnecdote).issues.some(i => i.includes('anecdote')));
const withAsterisk = good.replace('deserves scrutiny', 'deserves *real* scrutiny');
ok('audit hard-fails asterisk', !auditScript(gi, withAsterisk).hardPassed && auditScript(gi, withAsterisk).issues.some(i => i.includes('asterisk')));
// Closing reprise: the final segment replays an early segment verbatim.
const repriseChunk = 'Aria: MetLife announced a two billion dollar acquisition of a dental carrier today, expanding its voluntary benefits footprint significantly across the midwest region.\nDorian: That dental deal reshapes the voluntary market in ways brokers will feel immediately this enrollment season.';
const repriseFiller = Array.from({length: 55}, (_, i) => `Aria: Analysis point ${i} covers market dynamic number ${i} with fresh wording about carrier economics and buyer behaviour today.\nDorian: Agreed, and point ${i} adds a separate angle on distribution practice that nobody has phrased quite this way before.`).join('\n');
const reprise = repriseChunk + '\n' + repriseFiller + '\n[TRANSITION]\n' + repriseChunk + '\nAria: Thanks for listening, everyone.\nDorian: We\'ll be back tomorrow — see you then.';
const aReprise = auditScript(gi, reprise);
ok('audit hard-fails closing reprise', !aReprise.hardPassed && aReprise.issues.some(i => i.includes('repeats dialogue from earlier')));
// Scaled duration band: a ~9-minute script fails the full-length band but
// passes when the day's target is scaled down (thin-day episodes).
const shortScript = Array.from({length: 40}, (_, i) => `Aria: Briefing point ${i} covers development number ${i} in the market with specific figures and named companies for leaders.\nDorian: Point ${i} matters because buyers and brokers adjust plans when numbers like these move during the quarter ahead.`).join('\n')
  + '\nAria: Thanks for listening.\nDorian: We\'ll be back tomorrow.';
ok('short script fails full-length band', auditScript(gi, shortScript).issues.some(i => i.includes('outside')));
ok('short script passes scaled band', auditScript(gi, shortScript, [], { targetMinutes: 9 }).hardPassed);
// Dec 17, 2026: all three fresh attempts ran 1,200-1,400 words against a
// 15-minute target, hard-failed duration, and the show shipped a digest
// for the second day running. Retry feedback must now carry the numeric
// deficit, and a complete script whose only hard defect is shortness
// (above the stub floor) must be publishable ahead of any digest — while
// a tiny stub or a short script with any other hard defect still is not.
const aShort = auditScript(gi, shortScript);
ok('short audit reports word count + short flag', aShort.durationIssue === 'short' && (aShort.wordCount ?? 0) > 1000);
ok('length feedback states the word deficit', /add at least \d+ words/.test(aShort.feedbackPrompt || '') && (aShort.feedbackPrompt || '').includes('Do not rewrite at the same length'));
ok('fresh-but-short beats digest', isPublishableShortFresh(aShort));
ok('tiny stub never publishable-short', !isPublishableShortFresh(aBad));
ok('short plus asterisk never publishable-short', !isPublishableShortFresh(auditScript(gi, shortScript.replace('specific figures', '*specific* figures'))));
ok('in-band script is not publishable-short (it just passes)', !isPublishableShortFresh(auditScript(gi, shortScript, [], { targetMinutes: 9 })));

// 5c. Oct 31 regressions (the five-day GI outage): a digest script recycles
// recent episodes BY DESIGN — it must fail the recycled-phrase check as a
// fresh script and pass it in digest mode. And a sign-off followed by one
// short closing segment must still count as signed off.
const aRecycledFresh = auditScript(gi, good, [good]);
ok('fresh audit fails wholesale recycling', !aRecycledFresh.passed && aRecycledFresh.warnings.some(i => i.includes('recycled')));
ok('recycling is a soft warning, not a veto', aRecycledFresh.hardPassed);
ok('digest audit exempt from recycling check', auditScript(gi, good, [good], { digest: true }).passed);
const trailedOff = good + '\n[TRANSITION]\nAria: Quick final note — the enrollment window opens Monday.\nDorian: Brokers, set your reminders tonight.';
ok('sign-off counts within last 400 chars', auditScript(gi, trailedOff).passed);

// 6b. Hard 7-day dedup: variation-of-same-story is dropped, different
// developments from the same company and two carriers' earnings both survive
const recent = ['Prudential launches AI underwriting for group disability'];
const mk = (h: string, f: string) => ({ rank: 1, headline: h, facts: f, context: '', lens: 'The CFO', source: '' });
const prudVar = mk('Prudential expands AI underwriting platform to voluntary benefits', 'Prudential is rolling its underwriting engine into voluntary products');
const prudNew = mk('Prudential acquires a dental carrier for $800M', 'Prudential announced an $800M acquisition of a dental carrier');
const earnA = mk('MetLife Q3 earnings beat expectations', 'MetLife reported Q3 earnings with revenue up 6 percent');
const earnB = mk('Prudential Q3 earnings miss on investment losses', 'Prudential posted Q3 earnings below estimates on investment losses');
ok('dedup drops Prudential variation', dedupeStories([prudVar], recent).length === 0);
ok('dedup keeps genuinely new Prudential development', dedupeStories([prudNew], recent).length === 1);
ok('dedup keeps both carriers earnings', dedupeStories([earnA, earnB], []).length === 2);

// 6c. Lens names extract from lenses.md for the rank prompt
const giLenses = extractLensNames(gi.lensesDoc);
ok('lens names extracted', giLenses.includes('The CFO') && giLenses.includes('The Actuary') && giLenses.length >= 8);
// LENS parses even when the model writes it lowercase
const lower = parseRanked(`[RANK 1]\nHEADLINE: X\nlens: The Regulator\nFACTS: y\nCONTEXT: z`);
ok('lens label case-insensitive', lower.length === 1 && lower[0].lens === 'The Regulator');

// 6c2. Priority watch: NYL GBS is parsed from the GI news doc, absent for HC,
// and the 7-day lookback window spans month boundaries correctly.
const giPriority = extractPriorityWatch(gi.newsDoc);
ok('priority watch finds NYL GBS', giPriority.some((e) => e.includes('New York Life Group Benefit Solutions')));
ok('priority watch empty for healthcare', extractPriorityWatch(hc.newsDoc).length === 0);
const pw = priorityWindow(new Date(2026, 10, 2)); // Nov 2 -> start Oct 27
ok('priority window spans month boundary', pw.start === '10/27' && pw.end === '11/2');

// 6c3. Evergreen topic banks parse for both shows and the daily pick works.
const giEvergreen = extractEvergreenTopics(gi.evergreenDoc);
ok('evergreen topics parsed (gi)', giEvergreen.length >= 8 && giEvergreen.some((t) => /life/i.test(t.topic)));
ok('evergreen topics parsed (hc)', extractEvergreenTopics(hc.evergreenDoc).length >= 6);
ok('evergreen daily pick returns a topic', !!pickEvergreenTopic(gi, new Date(2026, 10, 27)));

// 6d. Idempotency guard: an episode already published today (Phoenix)
// blocks a second run; yesterday's episode does not. Phoenix is UTC-7
// year-round, so 2026-11-04T18:36Z is 11:36 AM Phoenix the same day,
// while 2026-11-04T06:30Z is still Nov 3 in Phoenix.
const epRec = (iso: string) => ({ id: 'x', date: iso, title: 't', script: '', audioUrl: 'x.mp3', topics: [], mainStories: [], status: 'published', auditIssues: [] });
const nowNov4 = new Date('2026-11-04T19:00:00Z');
ok('guard: same Phoenix day blocks rerun', publishedToday([epRec('2026-11-04T18:36:38Z')], nowNov4));
ok('guard: early-UTC episode is still yesterday in Phoenix', !publishedToday([epRec('2026-11-04T06:30:00Z')], nowNov4));
ok('guard: yesterday does not block', !publishedToday([epRec('2026-11-03T17:50:47Z')], nowNov4));
ok('guard: empty archive does not block', !publishedToday([], nowNov4));
ok('phoenix date formats', phoenixDate(new Date('2026-11-04T06:30:00Z')) === '2026-11-03');

// 6e. Encore picker: oldest real episode at least 10 days old, never a
// digest, never an episode that was already encored, never a legacy
// http-hosted file.
const arc = (id: string, iso: string, extra: object = {}) => ({ ...epRec(iso), id, audioUrl: `${id}.mp3`, ...extra });
const archive = [
  arc('new1', '2026-11-03T18:00:00Z'),
  arc('mid1', '2026-10-28T18:00:00Z'),
  arc('old1', '2026-10-20T18:00:00Z'),
  arc('old2', '2026-10-15T18:00:00Z', { digest: true }),
  arc('old3', '2026-10-12T18:00:00Z'),
];
ok('encore picks oldest eligible episode', pickEncoreSource(archive, nowNov4)?.id === 'old3');
ok('encore never re-encores a used source', pickEncoreSource([...archive, arc('enc1', '2026-11-04T18:00:00Z', { encoreOf: 'old3', digest: true })], nowNov4)?.id === 'old1');
ok('encore refuses a too-young archive', pickEncoreSource(archive.slice(0, 2), nowNov4) === null);
ok('encore refuses http-hosted audio', pickEncoreSource([arc('h1', '2026-10-01T18:00:00Z', { audioUrl: 'https://example.com/x.mp3' })], nowNov4) === null);

// 6. RSS feed builds with per-show metadata
const feed = generateRSSFeed([{ id: '1', date: new Date().toISOString(), title: 'Test & Title', script: 'Aria: hello', audioUrl: 'rss/ep.mp3', topics: [], mainStories: ['a & b'], status: 'published', auditIssues: [] }], gi, 'https://sunisankara.github.io/group-insurance-pulse/rss');
ok('rss escapes + title', feed.includes('Test &amp; Title') && feed.includes('<title>Group Insurance Daily Pulse</title>'));

// 7. Chirp 3 HD provider: voice config + provider resolution
ok('gi chirp voices', gi.hosts[0].chirpVoice === 'en-US-Chirp3-HD-Aoede' && gi.hosts[1].chirpVoice === 'en-US-Chirp3-HD-Fenrir');
ok('hc chirp voices', hc.hosts[0].chirpVoice === 'en-US-Chirp3-HD-Puck' && hc.hosts[1].chirpVoice === 'en-US-Chirp3-HD-Zephyr');
delete process.env.TTS_PROVIDER;
ok('provider defaults to gemini', resolveTtsProvider({ ...gi, ttsProvider: undefined }) === 'gemini');
ok('show pin beats default', resolveTtsProvider(gi) === 'chirp');
process.env.TTS_PROVIDER = 'chirp';
ok('TTS_PROVIDER env enables chirp', resolveTtsProvider(gi) === 'chirp');
ok('show config beats env default', resolveTtsProvider({ ...gi, ttsProvider: 'gemini' }) === 'gemini');
delete process.env.TTS_PROVIDER;

// 7b. SSML builder: pronunciations, breaks, escaping, tag-subset compliance.
// Pronunciations are plain-text respells from the shared dictionary — NO
// <sub> and NO <say-as interpret-as="characters"> anymore (the say-as
// wrapper stretched acronyms letter by letter: the artificial slow-down
// removed 2026-11-12). Standard acronyms pass through untouched for
// Chirp to render natively.
const pron = applyPronunciations('fund your 401(k) and check the HMO before EBITDA at Aflac');
ok('respell for 401(k)', pron.includes('four oh one k') && !pron.includes('401(k)'));
ok('acronyms pass through natively (no say-as slow-down)', pron.includes('check the HMO before') && !pron.includes('<say-as') && !pron.includes('<sub'));
ok('respell for EBITDA', pron.includes('ee-bit-dah'));
ok('respell for Aflac', pron.includes('AFF-lack'));
ok('respell catches AFLAC in caps', applyPronunciations('AFLAC posted results') === 'AFF-lack posted results');
ok('respell catches Aflac possessive', applyPronunciations("Aflac's dividend grew") === "AFF-lack's dividend grew");
ok('respell catches curly possessive', applyPronunciations('Aflac’s streak is long') === 'AFF-lack’s streak is long');
ok('respell for Unum', applyPronunciations('Unum Group posted results') === 'You-num Group posted results');
ok('respell leaves lowercase prose alone', applyPronunciations('the hmo down the road') === 'the hmo down the road');
ok('turn ssml carries respell, no say-as', buildTurnSsml('Unum grew again.', prosodyForHost(0)).includes('You-num') && !buildTurnSsml('Unum grew again.', prosodyForHost(0)).includes('<say-as'));
const ssml = buildTurnSsml('First topic point.\n\nSecond topic point & more.', prosodyForHost(0));
ok('ssml wraps in speak', ssml.startsWith('<speak>') && ssml.endsWith('</speak>'));
ok('ssml break at paragraph transition', ssml.includes('<break time="650ms"/>'));
ok('ssml escapes ampersand', ssml.includes('&amp;') && !ssml.includes(' & '));
ok('ssml prosody per host', ssml.includes('<prosody rate="100%" pitch="+0.5st">') && buildTurnSsml('x', prosodyForHost(1)).includes('rate="97%"'));
const tagsUsed = [...ssml.matchAll(/<\/?([a-z][a-z-]*)/g)].map((m) => m[1]);
ok('ssml emits only chirp-supported tags', tagsUsed.length > 0 && tagsUsed.every((t) => CHIRP_SSML_TAGS.includes(t)));
const turns = parseTurns('Aria: Hello there.\nDorian: Hi back.\nAria: Next point.', gi.hosts);
ok('parseTurns routes lines to hosts', turns.length === 3 && turns[0].hostIndex === 0 && turns[1].hostIndex === 1 && turns[2].text === 'Next point.');
const longChunks = splitTurnText('Word. '.repeat(900));
ok('splitTurnText keeps requests under limit', longChunks.length >= 2 && longChunks.every((c) => c.length <= 3200));

// 7c. Request shaping with mocked HTTP, WAV stripping, char accounting,
// and the per-segment Gemini fallback on provider failure.
function fakeWav(pcm: Buffer): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(24000, 24);
  header.writeUInt32LE(48000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}
const testPcm = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
let captured: { url: string; init: any } | null = null;
const mockOk = async (url: any, init: any) => {
  captured = { url: String(url), init };
  return {
    ok: true,
    status: 200,
    json: async () => ({ audioContent: fakeWav(testPcm).toString('base64') }),
    text: async () => '',
  };
};
resetChirpUsage();
const pcmOut = await chirpSynthesizeSsml('<speak>hello</speak>', 'en-US-Chirp3-HD-Aoede', {
  fetchFn: mockOk as any,
  apiKey: 'test-key',
  sleep: async () => {},
});
ok('chirp returns raw pcm (wav header stripped)', pcmOut.equals(testPcm));
ok('chirp posts to the cloud tts endpoint', captured !== null && captured.url === CHIRP_TTS_ENDPOINT);
const sentBody = JSON.parse(captured!.init.body);
ok(
  'chirp request shaping (voice, language, LINEAR16 24kHz)',
  sentBody.voice.name === 'en-US-Chirp3-HD-Aoede' &&
    sentBody.voice.languageCode === 'en-US' &&
    sentBody.audioConfig.audioEncoding === 'LINEAR16' &&
    sentBody.audioConfig.sampleRateHertz === 24000
);
ok(
  'chirp request carries ssml + api key header',
  sentBody.input.ssml === '<speak>hello</speak>' && captured!.init.headers['X-Goog-Api-Key'] === 'test-key'
);
ok(
  'chirp usage counts ssml characters',
  getChirpUsage().characters === '<speak>hello</speak>'.length && getChirpUsage().calls === 1
);
const mockFail = async () => ({ ok: false, status: 500, json: async () => ({}), text: async () => 'boom' });
const fbOut = await synthesizeSegmentChirp(gi, 'Aria: An HMO update for brokers today.', async () => ['gemini-audio'], {
  fetchFn: mockFail as any,
  apiKey: 'test-key',
  sleep: async () => {},
});
ok('chirp failure falls back to gemini for the segment', fbOut.length === 1 && fbOut[0] === 'gemini-audio');
ok('chirp fallback is counted', getChirpUsage().fallbacks === 1);
const noneOut = await synthesizeSegmentChirp(gi, '[TRANSITION]', async () => ['should-not-happen'], {
  fetchFn: mockFail as any,
  apiKey: 'test-key',
  sleep: async () => {},
});
ok('empty segment reaches neither provider', noneOut.length === 0 && getChirpUsage().fallbacks === 1);
// Single asterisks must be stripped before synthesis (the voices read a
// surviving * aloud as the word "asterisk" — Nov 27, 2026).
captured = null;
const starOut = await synthesizeSegmentChirp(gi, 'Aria: A *big* update and a **bold** claim for brokers today.', async () => ['should-not-fallback'], {
  fetchFn: mockOk as any,
  apiKey: 'test-key',
  sleep: async () => {},
});
const starBody = JSON.parse(captured!.init.body);
ok('chirp strips single asterisks before synthesis', starOut.length === 1 && !starBody.input.ssml.includes('*') && starBody.input.ssml.includes('big'));

// Trade-press feed scouring: RSS + Atom parsing, keyword filter, config load
const { parseFeed, matchesKeywords, feedSeedBlock } = await import('./engine/feeds.js');
const rssItems = parseFeed(`<rss><channel><item><title><![CDATA[MetLife reveals data breach]]></title><link>https://example.com/a</link><pubDate>Tue, 15 Dec 2026 06:58:00 GMT</pubDate><description>Group benefits portals exposed</description></item><item><title>Local weather</title><link>https://example.com/b</link></item></channel></rss>`, 'TestWire');
ok('rss parse', rssItems.length === 2 && rssItems[0].title === 'MetLife reveals data breach' && rssItems[0].published?.getUTCFullYear() === 2026);
const atomItems = parseFeed(`<feed><entry><title>Aon completes acquisition</title><link href="https://example.com/c"/><published>2026-11-16T17:05:00Z</published><summary>Broker deal</summary></entry></feed>`, 'TestAtom');
ok('atom parse', atomItems.length === 1 && atomItems[0].link === 'https://example.com/c');
ok('keyword filter', matchesKeywords(rssItems[0], ['metlife']) && !matchesKeywords(rssItems[1], ['metlife']));
ok('gi feeds configured', gi.feeds.length >= 5 && gi.feedKeywords.includes('MetLife'));
ok('hc feeds empty is fine', Array.isArray(hc.feeds));
ok('seed block empty without feeds', (await feedSeedBlock([], [])) === '');

// Friday B2B/API connectivity segment (cadence set 2026-12-17; the
// prompt-only version shipped zero connectivity content on Fri Dec 18,
// 2026). Deterministic: GI Fridays always add it unless the slate already
// carries a connectivity story; other days and Healthcare never do.
// Phoenix is UTC-7 year-round: 18:00Z is 11:00 AM Phoenix the same day.
const connSlate = [mk('Mutual of Omaha discloses data breach', 'Mutual of Omaha said a breach exposed policyholder data')];
const friDec18 = new Date('2026-12-18T18:00:00Z'); // Friday, catch-up phase opens
const thuDec17 = new Date('2026-12-17T18:00:00Z'); // Thursday
ok('connectivity gated on in gi config only', gi.fridayConnectivitySegment === true && !hc.fridayConnectivitySegment);
ok('friday gi adds connectivity segment', shouldAddConnectivitySegment(gi, connSlate, friDec18).add);
ok('non-friday gi does not add connectivity', !shouldAddConnectivitySegment(gi, connSlate, thuDec17).add && !shouldAddConnectivitySegment(gi, connSlate, thuDec17).due);
ok('healthcare friday does not add connectivity', !shouldAddConnectivitySegment(hc, connSlate, friDec18).add && !shouldAddConnectivitySegment(hc, connSlate, friDec18).due);
// Phoenix day boundary: 06:30Z Saturday is still Friday 23:30 in Phoenix;
// 06:30Z Friday is still Thursday 23:30 in Phoenix.
ok('connectivity uses phoenix friday (late)', shouldAddConnectivitySegment(gi, connSlate, new Date('2026-12-19T06:30:00Z')).add);
ok('connectivity uses phoenix friday (early utc is thursday)', !shouldAddConnectivitySegment(gi, connSlate, new Date('2026-12-18T06:30:00Z')).add);
const connAlready = [mk('Principal launches EOI API on Employee Navigator', 'Principal said evidence of insurability decisions now return in minutes')];
const dupDecision = shouldAddConnectivitySegment(gi, connAlready, friDec18);
ok('slate already carrying connectivity does not duplicate', dupDecision.due && !dupDecision.add);
ok('connectivity detection: breach/earnings are not connectivity', !slateHasConnectivity(connSlate) && !slateHasConnectivity([mk('Workday Q3 earnings beat', 'Workday reported revenue up 12 percent')]));
ok('connectivity detection: LDEx standard counts', slateHasConnectivity([mk('LIMRA releases LDEx BCM update', 'The LDEx standard adds plan-design fields')]));
// Catch-up framing Dec 18, 2026 – Jan 15, 2027 inclusive, weekly after.
ok('catch-up framing on Dec 18 2026', connectivityFraming(friDec18) === 'catch-up');
ok('catch-up framing on Jan 15 2027 (last catch-up friday)', connectivityFraming(new Date('2027-01-15T18:00:00Z')) === 'catch-up' && shouldAddConnectivitySegment(gi, connSlate, new Date('2027-01-15T18:00:00Z')).add);
ok('weekly framing after Jan 15 2027', connectivityFraming(new Date('2027-01-22T18:00:00Z')) === 'weekly' && shouldAddConnectivitySegment(gi, connSlate, new Date('2027-01-22T18:00:00Z')).add);
const catchUpPrompt = connectivityBriefPrompt(gi, 'catch-up', friDec18);
ok('catch-up brief prompt carries landmarks + honest framing', catchUpPrompt.includes('Employee Navigator EOI API wave') && catchUpPrompt.includes('may have missed') && catchUpPrompt.includes('never present an older landmark as this week'));
const weeklyPrompt = connectivityBriefPrompt(gi, 'weekly', new Date('2027-01-22T18:00:00Z'));
ok('weekly brief prompt is latest-only with quiet-week trend check', weeklyPrompt.includes('TREND CHECK') && weeklyPrompt.includes('quiet week') && !weeklyPrompt.includes('Noyo joining ThreeFlow'));
ok('brief prompt covers the three angles', catchUpPrompt.includes('TECHNOLOGY PLAYERS') && catchUpPrompt.includes('WHAT CARRIERS ARE DOING') && catchUpPrompt.includes('STANDARDS, FORMATS, AND TRENDS'));
ok('catch-up landmarks rotate by week', pickCatchUpLandmarks(friDec18).join() !== pickCatchUpLandmarks(new Date('2026-12-25T18:00:00Z')).join());
ok('connectivity headline follows framing', connectivityHeadline('catch-up') !== connectivityHeadline('weekly'));
ok('script note names friday check + catch-up honesty', connectivitySegmentNote({ framing: 'catch-up' }).includes('Friday connectivity check') && connectivitySegmentNote({ framing: 'catch-up' }).includes('NEVER present a catch-up item'));
ok('script note weekly quiet-week trend check', connectivitySegmentNote({ framing: 'weekly' }).includes('trend check'));

// Dec 31, 2026 year-in-review specials (Shankar's ask 2026-12-30): each
// show airs its OWN review/predictions special from its own archive —
// never a combined episode — and only on the scheduled Phoenix date.
const dec31 = new Date('2026-12-31T18:00:00Z'); // Thu Dec 31, 11:00 Phoenix
const giSpecial = specialFor(gi, dec31);
const hcSpecial = specialFor(hc, dec31);
ok('gi special scheduled Dec 31 2026', !!giSpecial && giSpecial.date === '2026-12-31');
ok('hc special scheduled Dec 31 2026', !!hcSpecial && hcSpecial.date === '2026-12-31');
ok('no special Dec 30 or Jan 1', !specialFor(gi, new Date('2026-12-30T18:00:00Z')) && !specialFor(hc, new Date('2027-01-01T18:00:00Z')));
// Phoenix boundary: 06:30Z Jan 1 is still Dec 31 23:30 in Phoenix.
ok('special uses phoenix date (late)', !!specialFor(gi, new Date('2027-01-01T06:30:00Z')));
ok('specials are per-show, not combined', !!giSpecial && !!hcSpecial && giSpecial.reviewFacts !== hcSpecial.reviewFacts && giSpecial.predictions[0].call !== hcSpecial.predictions[0].call);
ok('each special has 4 falsifiable predictions', !!giSpecial && !!hcSpecial && giSpecial.predictions.length === 4 && hcSpecial.predictions.length === 4 && [...giSpecial.predictions, ...hcSpecial.predictions].every(p => p.call.length > 20 && p.wrongIf.length > 10));
ok('opening acknowledges first year, learnt and matured', !!giSpecial && giSpecial.opening.includes('first year') && giSpecial.opening.includes('learnt') && giSpecial.opening.includes('matured'));
const fakeArchive = [
  { id: '2', date: '2026-12-30T10:40:00Z', title: 'x', script: '', audioUrl: 'a.mp3', topics: [], mainStories: [], status: 'published' },
  { id: '1', date: '2026-04-15T10:40:00Z', title: 'y', script: '', audioUrl: 'b.mp3', topics: [], mainStories: [], status: 'published' },
];
const giStories = buildSpecialStories(gi, giSpecial!, fakeArchive as any, { facts: 'FACT A', context: 'CTX A' });
ok('special slate is 4 segments in order', giStories.length === 4 && giStories[0].headline.includes('first year') && giStories[3].headline.includes('Bold predictions'));
ok('special opening carries live archive stats', giStories[0].facts.includes('2 episodes') && giStories[0].facts.includes('April 15, 2026'));
ok('predictions numbered with wrong-if', giStories[3].facts.includes('Prediction 1:') && giStories[3].facts.includes('Prediction 4:') && giStories[3].facts.includes('We are wrong if'));
ok('outlook brief lands in segment 3', giStories[2].facts === 'FACT A' && giStories[2].context === 'CTX A');
const outlookPrompt = outlookBriefPrompt(hc, hcSpecial!, dec31);
ok('outlook prompt is grounded, no speculation as fact', outlookPrompt.includes('2027 outlook') && outlookPrompt.includes('Never invent') && outlookPrompt.includes('do not present speculation as fact'));
ok('special script note: first year + numbered + score next December', specialSegmentNote().includes('first year') && specialSegmentNote().includes('learnt and matured') && specialSegmentNote().includes('NUMBERED') && specialSegmentNote().includes('score the predictions'));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
