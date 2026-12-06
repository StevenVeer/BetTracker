// Bets uit screenshots of uit de tekst van een bookmakerpagina (via de
// browserextensie) halen via de Anthropic Messages API. De uitkomst is alleen een voorstel: de frontend toont
// het als bewerkbare preview en niets wordt opgeslagen voor de gebruiker het
// bevestigt.

import { applyEarlyPayout } from './earlyPayout.js';
import { MARKET_LABELS, isCategory } from './marketClassifier.js';

const CATEGORY_SCHEMA = {
  type: ['string', 'null'],
  enum: [...Object.keys(MARKET_LABELS), null],
  description:
    'Marktcategorie van deze selectie: team_wint (eindresultaat/1X2 incl. gelijkspel, 2UP), dubbelkans, btts (beide teams scoren), over_under (doelpunten in de hele wedstrijd), team_totals (doelpunten van één team), handicap (incl. 3-weg handicap, draw no bet), correct_score, speler_scoort (incl. eerste doelpuntenmaker), speler_schoten (schoten/schoten op doel van een speler), speler_assist (incl. scoort of geeft assist), anders (alles wat hier niet in past, bv. keeperreddingen, kaarten, corners, kwalificatie). Bij een bet builder met parts: null op de leg, de categorie per onderdeel.',
};

const API_URL = 'https://api.anthropic.com/v1/messages';
const MODEL = process.env.ANTHROPIC_MODEL || 'claude-sonnet-5';
const ALLOWED_MEDIA_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

// Kalenderdatum (YYYY-MM-DD) in Nederland; de container zelf draait in UTC.
export function amsterdamDate(time = Date.now()) {
  return new Date(time).toLocaleDateString('sv-SE', { timeZone: 'Europe/Amsterdam' });
}

const EXTRACT_TOOL = {
  name: 'register_bets',
  description: 'Registreer alle weddenschappen (bet slips) die op de screenshots of in de paginatekst staan.',
  input_schema: {
    type: 'object',
    properties: {
      bets: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            bookmaker: { type: ['string', 'null'], description: 'Naam van de bookmaker, alleen als die zichtbaar is (logo/naam/UI-stijl), anders null.' },
            stake: { type: ['number', 'null'], description: 'Inzet in euro.' },
            odds: { type: ['number', 'null'], description: 'Totale odds (bij een combi de gecombineerde odds; bij een single de odds van de selectie).' },
            status: { type: 'string', enum: ['open', 'won', 'lost', 'void', 'cashed_out'], description: 'open als nog niet afgehandeld.' },
            payout: { type: ['number', 'null'], description: 'Totaal uitbetaalbedrag in euro INCLUSIEF inzet: bij een open bet de mogelijke uitbetaling/potentiële winst ("Mogelijke uitbetaling", "Potential payout", "Te winnen", het bedrag achter een pijl → of het totaalbedrag onder de odds), bij een gewonnen bet de werkelijke uitbetaling, bij cash-out het cash-out bedrag. Is alleen de winst zonder inzet zichtbaar, tel de inzet erbij op. Anders null (ook bij een verloren bet).' },
            placedAt: { type: ['string', 'null'], description: 'Moment van plaatsen als lokale Nederlandse tijd "YYYY-MM-DDTHH:mm" zonder tijdzone, inclusief jaar en altijd met de tijd als die zichtbaar is (bv. "3 Okt 2026 • 16:00" → "2026-10-03T16:00"). Alleen als zichtbaar, anders null.' },
            settledAt: { type: ['string', 'null'], description: 'Moment van afhandeling als lokale Nederlandse tijd "YYYY-MM-DDTHH:mm" zonder tijdzone, alleen als expliciet zichtbaar (niet de aftrap). Anders null.' },
            couponId: { type: ['string', 'null'], description: 'Coupon-/ticket-/referentienummer van de bet, alleen als zichtbaar. Anders null.' },
            note: { type: ['string', 'null'], description: 'Korte opmerking alleen als iets afgeleid of onzeker is (bv. "odds leg 3 afgeleid uit totaal", "boost: odds per leg niet zichtbaar"). Anders null.' },
            legs: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  home: { type: ['string', 'null'], description: 'Thuisteam/speler 1.' },
                  away: { type: ['string', 'null'], description: 'Uitteam/speler 2.' },
                  selection: { type: 'string', description: 'De gekozen uitkomst letterlijk zoals op de slip, inclusief markt en teamnaam (bv. "Reguliere speeltijd: Engeland", "Eerste doelpuntenmaker: Harry Kane", "Beide teams scoren: Ja"). Niet herformuleren of vertalen, zodat er nooit een verkeerd team in komt; alleen vertalen als de slip niet in het Nederlands is.' },
                  odds: { type: ['number', 'null'], description: 'Odds van deze selectie (bij een bet builder de gezamenlijke odd).' },
                  category: CATEGORY_SCHEMA,
                  parts: {
                    type: ['array', 'null'],
                    description: 'Alleen bij een bet builder (meerdere selecties op deze wedstrijd met één gezamenlijke odd): de losse onderdelen, in de volgorde van de slip. Anders null.',
                    items: {
                      type: 'object',
                      properties: {
                        market: { type: ['string', 'null'], description: 'De markt letterlijk zoals op de slip (bv. "Aantal Goals - Over/Under 2.5", "Beide Teams Scoren"), of null als alleen de keuze zichtbaar is.' },
                        pick: { type: 'string', description: 'De gekozen uitkomst letterlijk zoals op de slip (bv. "Over 2.5", "Ja").' },
                        category: CATEGORY_SCHEMA,
                      },
                      required: ['pick'],
                    },
                  },
                  kickoffAt: { type: ['string', 'null'], description: 'Aftrap (datum + tijd) van deze wedstrijd als lokale Nederlandse tijd "YYYY-MM-DDTHH:mm" zonder tijdzone, alleen als zichtbaar op de slip. Anders null.' },
                },
                required: ['selection'],
              },
            },
          },
          required: ['status', 'legs'],
        },
      },
      skippedKnown: { type: 'integer', description: 'Aantal bets op de pagina dat is overgeslagen omdat het al in de lijst met bekende bets stond.' },
      skippedOld: { type: 'integer', description: 'Aantal bets op de pagina dat is overgeslagen omdat het te oud is. Alleen als er een datumgrens is meegegeven.' },
    },
    required: ['bets'],
  },
};

// Een functie en geen constante: de api-container draait dagen door, en met een
// datum van het opstartmoment klopt "vandaag"/"gisteren" op een pagina niet meer.
const systemPrompt = () => `Je leest screenshots of de platte tekst van een pagina met weddenschappen bij (Nederlandse) bookmakers en zet ze om naar gestructureerde data.
- Elke bet slip is één bet; een combi heeft meerdere legs, een single precies één.
- Een coupon/ticket met meerdere losse singles (elke selectie een eigen inzet en eigen uitbetaling, geen gecombineerde odd) is GEEN combi: registreer elke single als een aparte bet met één leg, eigen inzet, eigen odds en eigen payout. Ze mogen hetzelfde couponId hebben.
- Verzin niets: als een waarde niet zichtbaar is, geef je null. Gok geen bookmaker.
- Staat dezelfde bet op meerdere screenshots (overlap), registreer hem dan één keer.
- Paginatekst bevat ook menu's, promoties, wedstrijdaanbod en odds die niet gespeeld zijn: registreer alleen geplaatste bets (met een inzet), geen losse odds uit het aanbod of een lege betslip.
- Bet builder / meerdere selecties op dezelfde wedstrijd met alleen een gezamenlijke odd: maak daar één leg van met de gezamenlijke odd als odds, en zet ELK los onderdeel (markt + keuze) apart in parts, ook als de slip ze onder één kopje "Bet builder" toont. Geef selection dan als lege string (die wordt uit parts opgebouwd), nooit het woord "Bet builder". Zijn de losse onderdelen niet zichtbaar (ingeklapt), geef dan parts null en selection een lege string. Ook binnen een combi is een bet builder één leg. Dit geldt ook als er geen kopje "Bet builder" staat: selecties op dezelfde wedstrijd onder elkaar zonder eigen odds per selectie zijn samen één leg, geen losse legs.
- Ontbreekt in een combi precies één leg-odd en is er geen boost, leid die dan af als totale odds gedeeld door het product van de andere legs (2 decimalen) en zet dat in note. Bij een boost (totaal hoger dan het product) of als meer odds ontbreken: laat ze null.
- Krijg je een lijst met bekende bets, sla die dan over: registreer ze niet (ook niet als de status inmiddels veranderd is) en tel ze in skippedKnown. Een bet is bekend als het coupon-nummer overeenkomt, of anders inzet + totale odds + wedstrijden.
- Geef elke selectie (en bij een bet builder elk onderdeel) een category. Let op het verschil tussen doelpunten van de hele wedstrijd (over_under) en van één team (team_totals), en tussen een speler die scoort (speler_scoort) en schoten van een speler (speler_schoten). Twijfel je, kies dan anders.
- Vul payout altijd in zodra er een uitbetaal-/te-winnen-bedrag zichtbaar is, ook bij een bet die nog open staat.
- Lees bedragen en odds exact over (decimale odds, punt als scheidingsteken).
- De huidige datum is ${amsterdamDate()}; gebruik die voor "vandaag"/"gisteren" en om een jaar af te leiden als alleen dag/maand zichtbaar is. Een plaatsingsdatum ligt nooit in de toekomst.
- Krijg je een datumgrens, sla dan elke bet over die zichtbaar vóór die datum is geplaatst (ook als hij nog open staat): registreer hem niet en tel hem in skippedOld. Is geen plaatsingsdatum zichtbaar, registreer de bet dan gewoon.
- Laat velden die null zouden zijn helemaal weg; dat scheelt wachttijd.
Roep altijd de tool register_bets aan.`;

function inputError(message) {
  return Object.assign(new Error(message), { status: 400 });
}

// known: compacte regels met bets die al in de tracker staan, zodat het model
// die overslaat - dat scheelt output-tokens bij een lange historiepagina.
function knownBlock(known) {
  if (!known?.length) return [];
  return [{ type: 'text', text: `Bekende bets (staan al in de tracker, overslaan):\n${known.join('\n')}` }];
}

// since: datumgrens (YYYY-MM-DD); bets die daarvoor geplaatst zijn slaat het
// model over, zodat het bij een lange historiepagina veel minder hoeft te
// schrijven - en dat schrijven is vrijwel alle wachttijd.
function sinceBlock(since) {
  if (!since) return [];
  return [{ type: 'text', text: `Datumgrens: registreer alleen bets die op of na ${since} geplaatst zijn.` }];
}

export async function extractBetsFromImages(images, { known, since } = {}) {
  if (!Array.isArray(images) || images.length === 0) throw inputError('Geen afbeeldingen meegegeven');

  const content = [];
  for (const image of images) {
    const mediaType = ALLOWED_MEDIA_TYPES.has(image?.mediaType) ? image.mediaType : null;
    if (!mediaType || typeof image.data !== 'string') throw inputError('Ongeldige afbeelding (alleen jpeg/png/webp/gif)');
    content.push({ type: 'image', source: { type: 'base64', media_type: mediaType, data: image.data } });
  }
  content.push(...knownBlock(known), ...sinceBlock(since), { type: 'text', text: 'Haal alle bets uit deze screenshot(s).' });
  return runExtraction(content);
}

// Paginatekst (document.body.innerText) is meestal nauwkeuriger en goedkoper
// dan een screenshot en bevat ook wat buiten beeld gescrold staat. Erg lange
// pagina's (oneindig scrollende historie) kappen we af.
const MAX_PAGE_TEXT = 60000;

// innerText zit vol lege regels en inspringing; weg ermee vóór het afkappen.
function compactText(text) {
  return text
    .split('\n')
    .map((line) => line.replace(/[\s\u200b]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

export async function extractBetsFromText(text, { url, title, known, since } = {}) {
  if (typeof text !== 'string' || !text.trim()) throw inputError('Geen paginatekst meegegeven');
  const header = [url && `URL: ${url}`, title && `Titel: ${title}`].filter(Boolean).join('\n');
  const content = [
    ...knownBlock(known),
    ...sinceBlock(since),
    {
      type: 'text',
      text: `Haal alle geplaatste bets uit deze tekst van een bookmakerpagina.
${header}

<pagina>
${compactText(text).slice(0, MAX_PAGE_TEXT)}
</pagina>`,
    },
  ];
  return runExtraction(content);
}

const round2 = (n) => Math.round(n * 100) / 100;

// Vangnet: het model herkent een coupon met meerdere losse singles soms wel
// (zegt het zelfs in note) maar levert hem toch als één bet met meerdere legs.
// Een echte combi heeft als totale odds (minstens) het product van de legs; ligt
// dat product duidelijk boven de totale odds en wijst iets anders ook op
// singles, dan splitsen we hem in één bet per leg met een gelijk deel van de inzet.
function splitMultipleSingles(bet) {
  const legs = Array.isArray(bet?.legs) ? bet.legs : [];
  const total = Number(bet?.odds);
  const stake = Number(bet?.stake);
  if (legs.length < 2 || !(total > 1) || !(stake > 0)) return [bet];
  const legOdds = legs.map((leg) => Number(leg?.odds));
  if (legOdds.some((o) => !(o > 1))) return [bet];
  const product = legOdds.reduce((a, b) => a * b, 1);
  if (product <= total * 1.05) return [bet];

  const legStake = round2(stake / legs.length);
  const payout = Number(bet.payout);
  const noteSaysSingles = /single/i.test(String(bet.note || ''));
  const payoutMatchesSplit = payout > 0 && Math.abs(legOdds.reduce((sum, o) => sum + legStake * o, 0) - payout) < 0.05 * legs.length;
  const totalIsLegOdd = legOdds.some((o) => Math.abs(o - total) < 0.015);
  if (!noteSaysSingles && !payoutMatchesSplit && !totalIsLegOdd) return [bet];

  return legs.map((leg, i) => ({
    ...bet,
    stake: legStake,
    odds: legOdds[i],
    payout: bet.status === 'open' ? round2(legStake * legOdds[i]) : null,
    note: `Single ${i + 1}/${legs.length} van één coupon (automatisch gesplitst)`,
    legs: [leg],
  }));
}

// Bij een bet builder laat het model selection leeg; die volgt uit de parts.
function fillSelection(leg) {
  if (String(leg?.selection || '').trim() || !Array.isArray(leg?.parts)) return leg || {};
  const selection = leg.parts.map((p) => [p?.market, p?.pick].filter(Boolean).join(': ')).filter(Boolean).join(' + ');
  return { ...leg, selection };
}

async function runExtraction(content) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw Object.assign(new Error('ANTHROPIC_API_KEY ontbreekt op de server'), { status: 503 });

  const startedAt = Date.now();
  const response = await fetch(API_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: MODEL,
      // Een pagina met bet-historie kan tientallen slips bevatten.
      max_tokens: 16000,
      system: systemPrompt(),
      tools: [EXTRACT_TOOL],
      tool_choice: { type: 'tool', name: EXTRACT_TOOL.name },
      messages: [{ role: 'user', content }],
    }),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const detail = data?.error?.message || `status ${response.status}`;
    throw Object.assign(new Error(`Anthropic API: ${detail}`), { status: 502 });
  }
  console.log(
    `Import uitgelezen in ${((Date.now() - startedAt) / 1000).toFixed(1)}s (${data?.model}, ${data?.usage?.input_tokens} tokens in, ${data?.usage?.output_tokens} uit, stop: ${data?.stop_reason})`
  );
  const toolUse = data?.content?.find((block) => block.type === 'tool_use');
  // Het model levert `bets` soms als JSON-tekst i.p.v. als echte array (en
  // soms zelfs met de {bets: [...]} wrapper erbij); dat vangen we hier op.
  let bets = toolUse?.input?.bets;
  if (typeof bets === 'string') {
    try {
      bets = JSON.parse(bets);
    } catch {
      bets = [];
    }
  }
  if (bets && !Array.isArray(bets) && Array.isArray(bets.bets)) bets = bets.bets;
  bets = (Array.isArray(bets) ? bets : []).flatMap(splitMultipleSingles);
  // "Vroege uitbetaling" uit de tekst halen en als vlag op de leg zetten, zodat
  // de preview in de importmodal al de EP-markering toont.
  const cleaned = (Array.isArray(bets) ? bets : []).map((bet) => ({
    ...bet,
    legs: Array.isArray(bet?.legs)
      ? bet.legs.map((leg) => {
          const out = applyEarlyPayout(fillSelection(leg));
          // Onbekende categorie (model wijkt af van de enum) = automatisch afleiden.
          return {
            ...out,
            category: isCategory(leg?.category) ? leg.category : null,
            parts: Array.isArray(out.parts) ? out.parts.map((p) => ({ ...p, category: isCategory(p?.category) ? p.category : null })) : out.parts,
          };
        })
      : bet?.legs,
  }));
  return { bets: cleaned, skippedKnown: Number(toolUse?.input?.skippedKnown) || 0, skippedOld: Number(toolUse?.input?.skippedOld) || 0 };
}
