// Live-wedstrijden overzicht - volledig los van de bet-settlement/Odds API-
// flow in index.js. Odds API kost credits en wordt daarom spaarzaam gepolld;
// deze feed komt van ESPN's publieke (gratis, onofficiële) scoreboard-API en
// mag dus vaak ververst worden zonder ooit tegen een quotum aan te lopen.
// Eén gedeelde poll-cyclus voor alle open tabbladen samen, niet een aparte
// upstream-call per binnenkomende /api/live-scores-request.
import { LEAGUES } from './leagues.js';
import { teamNameSimilarity, teamNamesMatch } from './teamMatch.js';

// 'all' levert alle voetbalwedstrijden van een dag in één call; zonder limit
// kapt ESPN af op 100 events, en op een drukke dag zijn dat er ruim 400.
const ESPN_SCOREBOARD_URL = 'https://site.api.espn.com/apis/site/v2/sports/soccer/all/scoreboard';
// Twee tempo's: elke POLL_MS alle drie de dagen (gisteren/vandaag/morgen),
// en daartussen elke LIVE_POLL_MS alleen de dag(en) waarop op dat moment
// iets live is. Zo ververst een lopende wedstrijd snel zonder dat we ESPN de
// hele dag met drie grote requests per paar seconden bestoken.
const POLL_MS = Number(process.env.LIVE_SCORES_POLL_MS || 60000);
const LIVE_POLL_MS = Number(process.env.LIVE_SCORES_LIVE_POLL_MS || 10000);
// Bij een 429 (of ander teken van blokkade) pauzeren we een paar cycli i.p.v.
// gewoon door te blijven proberen, zodat we het niet erger maken.
const BACKOFF_MS = 2 * 60 * 1000;
const RETENTION_TZ = 'Europe/Amsterdam';

// ESPN-competitie-ID's (het l:<id>-deel van event.uid) per competitie uit
// leagues.js. Bewust op ID gematcht en niet op naam: ESPN heeft ook
// vrouwencompetities e.d. waarvan de teamnamen identiek zijn (Real Madrid in
// Liga F i.p.v. La Liga). ID's zijn geverifieerd tegen de per-competitie
// scoreboards (site/v2/sports/soccer/<slug>/scoreboard -> leagues[0].id).
const ESPN_LEAGUE_IDS = {
  soccer_epl: '700',
  soccer_spain_la_liga: '740',
  soccer_germany_bundesliga: '720',
  soccer_italy_serie_a: '730',
  soccer_france_ligue_one: '710',
  soccer_netherlands_eredivisie: '725',
  soccer_uefa_champs_league: '775',
  soccer_uefa_europa_league: '776',
  soccer_uefa_europa_conference_league: '20296',
  soccer_uefa_champs_league_women: '19483',
  soccer_portugal_primeira_liga: '715',
  soccer_portugal_taca: '20922',
  soccer_netherlands_eerste_divisie: '3933',
  soccer_efl_champ: '3914',
  soccer_fa_cup: '3918',
  soccer_england_efl_cup: '3920',
  soccer_spl: '735',
  soccer_italy_serie_b: '3931',
  soccer_italy_coppa_italia: '3956',
  soccer_germany_bundesliga2: '3927',
  soccer_germany_dfb_pokal: '3954',
  soccer_france_ligue_two: '3926',
  soccer_spain_segunda_division: '3921',
  soccer_spain_copa_del_rey: '3951',
  // soccer_switzerland_superleague ('3944') bewust niet: ESPN is blijven
  // hangen op seizoen 2025-26 en levert geen Zwitserse wedstrijden meer
  // (ook niet via sui.1). Blijft wel in de dropdown via de Odds API.
  soccer_belgium_first_div: '3901',
  soccer_turkey_super_league: '3946',
  soccer_sweden_allsvenskan: '3945',
  soccer_norway_eliteserien: '3960',
  soccer_usa_mls: '770',
  soccer_saudi_arabia_pro_league: '21231',
  soccer_fifa_world_cup: '606',
  soccer_uefa_european_championship: '781',
  soccer_uefa_nations_league: '2395',
  soccer_africa_cup_of_nations: '3908',
  soccer_africa_cup_of_nations_qual: '8315',
  soccer_concacaf_gold_cup: '4004',
  soccer_concacaf_gold_cup_qual: '19778',
  soccer_concacaf_nations_league: '19267',
  soccer_england_league1: '3915',
  soccer_england_league2: '3916',
  soccer_england_wsl: '8097',
  soccer_netherlands_knvb_beker: '3957',
  soccer_greece_super_league: '3955',
  soccer_denmark_superliga: '3913',
  soccer_austria_bundesliga: '3907',
  soccer_brazil_campeonato: '630',
  soccer_brazil_serie_b: '4007',
  soccer_argentina_primera_division: '745',
  soccer_colombia_primera_a: '650',
  soccer_paraguay_primera_division: '3934',
  soccer_conmebol_copa_libertadores: '783',
  soccer_conmebol_copa_sudamericana: '5454',
  soccer_caf_champions_league: '2391',
  soccer_fifa_intercontinental_cup: '22902',
  soccer_international_friendlies: '3922',
  soccer_gulf_cup: '23107',
};

// ESPN-ID -> { index, name } - index bepaalt de volgorde (dezelfde tier-
// volgorde als de dropdown, top eerst), name is onze eigen leesbare naam.
const LEAGUE_BY_ESPN_ID = new Map();
LEAGUES.forEach((league, index) => {
  const id = ESPN_LEAGUE_IDS[league.key];
  if (id) LEAGUE_BY_ESPN_ID.set(id, { index, name: league.name });
});

const IN_PLAY_STATUSES = new Set(['1H', '2H', 'HT', 'ET', 'ET1', 'ET2']);

// De rest van de app (live-tab, overlay op open picks) werkt met de korte
// statuscodes uit de vroegere bron (1H/HT/2H/ET/FT/AET/PEN/...); ESPN's
// status.type.name wordt hier naar dezelfde codes vertaald zodat de UI niet
// hoeft te weten waar de data vandaan komt. Onbekende namen vallen terug op
// status.type.state (pre/in/post) i.p.v. een wedstrijd stil te laten hangen.
const ESPN_STATUS_CODES = {
  STATUS_SCHEDULED: 'NS',
  STATUS_FIRST_HALF: '1H',
  STATUS_HALFTIME: 'HT',
  STATUS_SECOND_HALF: '2H',
  STATUS_END_OF_REGULATION: 'HT',
  STATUS_FIRST_HALF_EXTRA_TIME: 'ET',
  STATUS_HALFTIME_ET: 'ET',
  STATUS_SECOND_HALF_EXTRA_TIME: 'ET',
  STATUS_END_OF_EXTRA_TIME: 'ET',
  STATUS_EXTRA_TIME: 'ET',
  STATUS_SHOOTOUT: 'PEN',
  STATUS_FULL_TIME: 'FT',
  STATUS_FINAL: 'FT',
  STATUS_FINAL_AET: 'AET',
  STATUS_FINAL_PEN: 'AET',
  STATUS_POSTPONED: 'POST',
  STATUS_CANCELED: 'CANC',
  STATUS_CANCELLED: 'CANC',
  STATUS_ABANDONED: 'CANC',
};

function toStatusCode(status) {
  const type = status?.type;
  if (!type) return null;
  const mapped = ESPN_STATUS_CODES[type.name];
  if (mapped) return mapped;
  if (type.state === 'in') return status.period === 1 ? '1H' : '2H';
  if (type.state === 'post') return 'FT';
  return 'NS';
}

// Wordt zowel voor het live-tabblad als voor de live-overlay op open picks
// (zie findLiveMatchFor hieronder) gebruikt: 1H/2H/HT/ET tellen als "live",
// de rest (FT, AET, PEN, ...) als afgerond.
function toOverlayStatus(status) {
  return IN_PLAY_STATUSES.has(status) ? 'live' : 'finished';
}

// Specifiek voor het automatisch uitzetten van de favorieten-ster als een
// wedstrijd is afgelopen (zie /api/live-scores in index.js) - bewust smaller
// dan "niet live": NS (nog niet begonnen) en PEN (penalty's, nog bezig) mogen
// niet meetellen, anders verdwijnt een favoriet vóór aftrap of midden in een
// shootout.
export const FINISHED_STATUSES = new Set(['FT', 'AET']);

// Eigen state per wedstrijd-ID, zodat een wedstrijd tot 02:00 de volgende dag
// zichtbaar blijft ongeacht welke dagen ESPN in een poll teruggeeft.
const matchStore = new Map(); // id -> genormaliseerde match (incl. kickoff)
// Nog niet begonnen wedstrijden (gisteren t/m morgen), los van matchStore
// zodat de live-tab ze niet ziet - alleen als kandidaat voor koppel-
// suggesties (zie findLinkCandidates) en om een vooraf gelegde koppeling
// als "gekoppeld, nog niet begonnen" te herkennen. Elke poll volledig
// vervangen; zodra een wedstrijd begint verhuist hij vanzelf naar matchStore.
let upcomingStore = new Map();

let cache = { matches: [], updatedAt: null, error: null };
let pausedUntil = 0;

// "45'+3'" -> "45+3" (de UI plakt zelf de apostrof erachter).
function normalizeMinute(displayClock) {
  if (!displayClock) return null;
  const cleaned = String(displayClock).replace(/'/g, '').trim();
  return cleaned || null;
}

// Doelpunten en rode kaarten uit competition.details (zit gewoon in de
// scoreboard-response, dus geen extra request). Gele kaarten laten we weg -
// die zijn te frequent om als "actie" te melden. De key is stabiel over polls
// heen, zodat het zijpaneel nieuwe acties kan herkennen.
function normalizeEvents(competition, home, away) {
  const sideByTeamId = new Map([
    [String(home.team?.id), 'home'],
    [String(away.team?.id), 'away'],
  ]);
  const events = [];
  for (const detail of competition?.details || []) {
    if (detail.shootout) continue;
    const type = detail.scoringPlay ? 'goal' : detail.redCard ? 'red' : null;
    if (!type) continue;
    const side = sideByTeamId.get(String(detail.team?.id)) || null;
    const minute = normalizeMinute(detail.clock?.displayValue);
    const player = detail.athletesInvolved?.[0];
    events.push({
      key: `${type}:${side}:${minute}:${player?.id || ''}`,
      type,
      side,
      minute,
      player: player?.shortName || player?.displayName || null,
      ownGoal: Boolean(detail.ownGoal),
      penalty: Boolean(detail.penaltyKick),
    });
  }
  return events;
}

function normalizeMatch(event, { includeScheduled = false } = {}) {
  const leagueId = (event.uid || '').match(/~l:(\d+)/)?.[1];
  const info = LEAGUE_BY_ESPN_ID.get(leagueId);
  if (!info) return null; // niet een van onze getrackte competities - overslaan
  const status = event.status;
  // Nog niet begonnen: de live-tab toont alleen wat bezig is of net is
  // afgelopen, niet het hele programma van de dag.
  const scheduled = status?.type?.state === 'pre';
  if (scheduled && !includeScheduled) return null;
  const competition = event.competitions?.[0];
  const home = competition?.competitors?.find((c) => c.homeAway === 'home');
  const away = competition?.competitors?.find((c) => c.homeAway === 'away');
  if (!home || !away) return null;
  const toScore = (c) => (c.score !== undefined && c.score !== null && c.score !== '' ? Number(c.score) : null);
  return {
    id: String(event.id),
    league: info.name,
    sortIndex: info.index,
    home: home.team.displayName,
    away: away.team.displayName,
    homeScore: scheduled ? null : toScore(home),
    awayScore: scheduled ? null : toScore(away),
    status: toStatusCode(status), // bv. '1H', 'HT', '2H', 'FT'
    minute: normalizeMinute(status?.displayClock),
    kickoff: event.date || null, // ISO met Z-suffix, echt UTC
    events: scheduled ? [] : normalizeEvents(competition, home, away),
    ...(scheduled ? { scheduled: true } : {}),
  };
}

// Parseert een aftraptijd als UTC, ook als het suffix ontbreekt - zodat de
// tijdzone van de servermachine nooit meespeelt.
export function parseKickoffUtc(kickoffIso) {
  const hasOffset = /[Zz]$|[+-]\d\d:\d\d$/.test(kickoffIso);
  return new Date(hasOffset ? kickoffIso : `${kickoffIso}Z`);
}

export function amsterdamDateParts(date) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: RETENTION_TZ, year: 'numeric', month: '2-digit', day: '2-digit' })
      .formatToParts(date)
      .map((p) => [p.type, p.value])
  );
  return { year: Number(parts.year), month: Number(parts.month), day: Number(parts.day) };
}

// Zet een lokale (Amsterdamse) wandkloktijd om naar een echt UTC-tijdstip -
// via een gok-en-corrigeer aanpak, zodat dit klopt ongeacht winter-/
// zomertijd en ongeacht in welke tijdzone de servermachine zelf draait.
export function amsterdamWallTimeToUtcMs(year, month, day, hour, minute) {
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0);
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: RETENTION_TZ,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
      .formatToParts(new Date(guess))
      .map((p) => [p.type, p.value])
  );
  const shownAsUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour) % 24,
    Number(parts.minute),
    Number(parts.second)
  );
  return guess + (guess - shownAsUtc);
}

// Een wedstrijd blijft zichtbaar tot 02:00 (Nederlandse tijd) de dag NA de
// wedstrijddag - een wedstrijd op zaterdag 11:00 blijft dus tot zondag 02:00
// staan, ongeacht hoe laat op zaterdag hij precies was.
function retentionCutoffMs(kickoffIso) {
  const kickoff = parseKickoffUtc(kickoffIso);
  const { year, month, day } = amsterdamDateParts(kickoff);
  const nextDay = new Date(Date.UTC(year, month - 1, day + 1)); // dag+1 normaliseert vanzelf over maandgrenzen
  return amsterdamWallTimeToUtcMs(nextDay.getUTCFullYear(), nextDay.getUTCMonth() + 1, nextDay.getUTCDate(), 2, 0);
}

function pruneExpired() {
  const now = Date.now();
  for (const [id, match] of matchStore) {
    if (!match.kickoff || now >= retentionCutoffMs(match.kickoff)) matchStore.delete(id);
  }
}

function buildSortedMatches() {
  return [...matchStore.values()].sort((a, b) => {
    if (a.sortIndex !== b.sortIndex) return a.sortIndex - b.sortIndex;
    return parseKickoffUtc(a.kickoff) - parseKickoffUtc(b.kickoff);
  });
}

function yyyymmdd(date) {
  return date.toISOString().slice(0, 10).replace(/-/g, '');
}

// ESPN's scoreboard is per dag; een wedstrijd van gisteravond laat kan nog
// lopen (of net afgelopen zijn) terwijl het al een nieuwe UTC-dag is, dus we
// halen gisteren én vandaag op - plus morgen, zodat je een pick voor een
// wedstrijd van morgen al vooraf kunt koppelen.
// Laatste ESPN-response per dag, zodat een snelle poll van alleen de live
// dag(en) samen met de rest van de vorige volledige poll verwerkt kan worden
// (de "uit de response gevallen = FT"-logica in poll() gaat uit van alle dagen).
const eventsByDay = new Map();
let lastFullPollAt = 0;
let pollInFlight = false;

function scoreboardDays() {
  const now = Date.now();
  const DAY_MS = 24 * 60 * 60 * 1000;
  return [yyyymmdd(new Date(now - DAY_MS)), yyyymmdd(new Date(now)), yyyymmdd(new Date(now + DAY_MS))];
}

async function fetchScoreboardDays(days) {
  const responses = await Promise.all(days.map((day) => fetch(`${ESPN_SCOREBOARD_URL}?dates=${day}&limit=500`)));
  const results = [];
  for (const response of responses) {
    if (response.status === 429 || response.status === 403) {
      pausedUntil = Date.now() + BACKOFF_MS;
      throw new Error(`geblokkeerd/rate limited door ESPN (${response.status}) - pauzeer even`);
    }
    if (!response.ok) throw new Error(`ESPN gaf status ${response.status}`);
    const data = await response.json();
    results.push(data.events || []);
  }
  days.forEach((day, i) => eventsByDay.set(day, results[i]));
}

// Volledige poll als die aan de beurt is, anders alleen de dagen met een
// lopende wedstrijd (ESPN's eigen state 'in'). Geeft null als er niets op te
// halen viel - dan blijft de cache zoals hij is.
async function fetchScoreboardEvents() {
  const days = scoreboardDays();
  for (const day of eventsByDay.keys()) {
    if (!days.includes(day)) eventsByDay.delete(day);
  }
  if (Date.now() - lastFullPollAt >= POLL_MS) {
    await fetchScoreboardDays(days);
    lastFullPollAt = Date.now();
  } else {
    const liveDays = days.filter((day) => (eventsByDay.get(day) || []).some((e) => e.status?.type?.state === 'in'));
    if (liveDays.length === 0) return null;
    await fetchScoreboardDays(liveDays);
  }
  return days.flatMap((day) => eventsByDay.get(day) || []);
}

async function poll() {
  if (Date.now() < pausedUntil || pollInFlight) return;
  pollInFlight = true;
  try {
    const events = await fetchScoreboardEvents();
    if (!events) return;
    const normalized = events.map((event) => normalizeMatch(event, { includeScheduled: true })).filter(Boolean);
    const incoming = normalized.filter((m) => !m.scheduled);
    upcomingStore = new Map(normalized.filter((m) => m.scheduled && !matchStore.has(m.id)).map((m) => [m.id, m]));
    const incomingIds = new Set(incoming.map((m) => m.id));
    // ESPN levert een afgelopen wedstrijd gewoon met FT, dus dit hoort zelden
    // te gebeuren. Valt een in-play wedstrijd toch uit de response (bv. een
    // dag-grens of een hik), zet 'm dan op FT i.p.v. voor eeuwig op de laatst
    // bekende minuut te laten hangen - komt hij een poll later terug, dan
    // overschrijft de merge hieronder dit weer met de echte status.
    for (const [id, existing] of matchStore) {
      if (!incomingIds.has(id) && IN_PLAY_STATUSES.has(existing.status)) {
        matchStore.set(id, { ...existing, status: 'FT' });
      }
    }
    for (const match of incoming) {
      matchStore.set(match.id, match);
    }
    pruneExpired();
    cache = { matches: buildSortedMatches(), updatedAt: new Date().toISOString(), error: null };
  } catch (error) {
    console.error('[live-scores] poll mislukt:', error.message);
    // Bestaande wedstrijden blijven staan (tot hun eigen 02:00-cutoff) i.p.v.
    // dat een enkele mislukte poll de weergave meteen leegtrekt.
    pruneExpired();
    cache = { matches: buildSortedMatches(), updatedAt: cache.updatedAt, error: error.message };
  } finally {
    pollInFlight = false;
  }
}

// Kleine marge tegen een langgezocht vals-positief: dezelfde twee teams
// kunnen (zelden) meerdere keren tegen elkaar spelen binnen de periode dat
// we afgelopen wedstrijden bewaren (tot 02:00 de volgende dag) - alleen
// koppelen als de aftraptijden ook echt bij elkaar in de buurt liggen.
const MATCH_TIME_WINDOW_MS = 18 * 60 * 60 * 1000;

// Live-overlay voor open picks (zie /api/live-scores/open-matches in
// index.js) - matcht op exact dezelfde competitienaam (beide kanten gebruiken
// leagues.js) en fuzzy teamnamen.
// Puur informatief: dit raakt nooit bet_legs.status of een payout, alleen de
// weergave van een nog open pick. Mislukt de match, dan blijft de bestaande
// "Live scores ophalen"-knop gewoon werken zoals altijd.
function toOverlay(live) {
  return {
    homeScore: live.homeScore,
    awayScore: live.awayScore,
    status: toOverlayStatus(live.status),
    minute: live.minute,
  };
}

function findLiveRecordFor({ home, away, competition, commenceTime }, { includeUpcoming = false } = {}) {
  const commence = commenceTime ? new Date(commenceTime).getTime() : null;
  const candidates = includeUpcoming ? [...matchStore.values(), ...upcomingStore.values()] : matchStore.values();
  for (const live of candidates) {
    if (live.league !== competition) continue;
    if (!teamNamesMatch(live.home, home) || !teamNamesMatch(live.away, away)) continue;
    if (commence !== null && live.kickoff) {
      const liveKickoffMs = parseKickoffUtc(live.kickoff).getTime();
      if (Math.abs(liveKickoffMs - commence) > MATCH_TIME_WINDOW_MS) continue;
    }
    return live;
  }
  return null;
}

export function findLiveMatchFor(params) {
  const live = findLiveRecordFor(params);
  return live ? toOverlay(live) : null;
}

// Zelfde fuzzy match als findLiveMatchFor, maar geeft het live-ID terug i.p.v.
// de overlay - gebruikt om favorieten-op-basis-van-een-bet te herkennen (zie
// getFavoriteState() in index.js) zonder de matching-logica te dupliceren.
// includeUpcoming zoekt ook in de nog niet begonnen wedstrijden, zodat een
// bet op een wedstrijd van vanavond al vóór de aftrap als favoriet telt.
export function findLiveMatchIdFor(params, options) {
  const live = findLiveRecordFor(params, options);
  return live ? live.id : null;
}

// Handmatige koppeling (zie PATCH /api/matches/:id/live-link) - overschrijft
// de fuzzy-matching hierboven met een expliciet gekozen live-ID, voor als de
// automatische match een keer misgrijpt (bv. een afwijkende teamnaamspelling).
// De koppeling zelf staat in matches.tsdb_live_id (historische kolomnaam, bevat
// nu ESPN-event-ID's); hier alleen opzoeken of die wedstrijd op dit moment
// ook echt in de live-cache zit (staat hij er niet meer in - bv. na de
// 02:00-cutoff, of is het een oud ID uit de vorige bron - dan gewoon niets
// tonen, net als een mislukte automatische match).
export function getLiveMatchOverlayById(liveId) {
  const live = matchStore.get(liveId);
  if (live) return toOverlay(live);
  // Vooraf gekoppeld aan een wedstrijd die nog moet beginnen: wel "gevonden"
  // (dus geen koppelknop meer), alleen nog zonder score.
  return upcomingStore.has(liveId) ? { homeScore: null, awayScore: null, status: 'scheduled', minute: null } : null;
}

// Koppelsuggesties (zie GET /api/live-link-suggestions in index.js): alle
// wedstrijden uit de feed - bezig, afgelopen of nog te beginnen - met een
// losse teamnaam-score, beste eerst. Thuis/uit moeten allebei een beetje
// lijken (min 50%), anders matcht elk "United"-duel. Een bekende aftraptijd
// filtert kandidaten die er ver naast zitten en geeft een kleine bonus als
// hij vrijwel klopt.
const MIN_TEAM_SCORE = 0.5;
export function findLinkCandidates({ home, away, kickoff }, limit = 3) {
  const kickoffMs = kickoff ? new Date(kickoff).getTime() : null;
  const candidates = [];
  for (const live of [...matchStore.values(), ...upcomingStore.values()]) {
    const homeScore = teamNameSimilarity(live.home, home);
    const awayScore = teamNameSimilarity(live.away, away);
    if (homeScore < MIN_TEAM_SCORE || awayScore < MIN_TEAM_SCORE) continue;
    let score = (homeScore + awayScore) / 2;
    if (kickoffMs !== null && live.kickoff) {
      const diff = Math.abs(parseKickoffUtc(live.kickoff).getTime() - kickoffMs);
      if (diff > MATCH_TIME_WINDOW_MS) continue;
      if (diff <= 15 * 60 * 1000) score = Math.min(1, score + 0.1);
    }
    candidates.push({
      id: live.id,
      league: live.league,
      home: live.home,
      away: live.away,
      kickoff: live.kickoff,
      status: live.status,
      homeScore: live.homeScore,
      awayScore: live.awayScore,
      score: Math.round(score * 100) / 100,
    });
  }
  return candidates.sort((a, b) => b.score - a.score).slice(0, limit);
}

// Voor de detailpagina (zie matchDetail.js): de opgeslagen match zelf.
export function getLiveMatchById(liveId) {
  return matchStore.get(String(liveId)) || null;
}

export function isInPlayStatus(status) {
  return IN_PLAY_STATUSES.has(status);
}

export function getLiveScores() {
  return cache;
}

// Nog niet begonnen wedstrijden uit de getrackte competities (vandaag en
// morgen), op aftrap - voor de sectie "Aankomende wedstrijden" in het zijpaneel.
export function getUpcomingMatches() {
  return [...upcomingStore.values()].sort((a, b) => parseKickoffUtc(a.kickoff) - parseKickoffUtc(b.kickoff));
}

export function startLiveScoresPoller() {
  poll();
  // Tikt op het snelle tempo; poll() bepaalt zelf of het een volledige of
  // een live-only ronde wordt (of helemaal niets als er niets live is).
  setInterval(poll, Math.min(POLL_MS, LIVE_POLL_MS));
}
