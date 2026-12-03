/**
 * How much of a request the conversation backs up (2026-11-20).
 *
 * What it is for: people say the same thing more than once. The words carry it, the conversation carries it, the task
 * in hand carries it. That redundancy is what lets a listener catch a slip: a misheard word, a dictation error, a
 * message meant for another chat. A long request brings its own redundancy. A short follow-up brings none and leans
 * on the conversation, so when it points at a thing "as already known" and the conversation never had that thing,
 * nothing is left to check the reading against. A careful listener hesitates there: he looks for what was meant,
 * and asks when he does not find it.
 *
 * How it was derived: on 2026-11-20 a three-word go-ahead was followed, two minutes later, by a dictated follow-up
 * that asked to see a graph by a name no graph had. Dictation had turned one word into another, and a public push was
 * next. The ambiguity screen read the two messages at 0.75 and 0.60 under a 0.8 cut-off and said nothing. Over the 178
 * prompts the owner typed that week, the phrase rule below marks 4 with a 3,500-character view of the conversation;
 * the judge question `unanchored-reference` then reads only those, so the screen costs no call on the rest.
 *
 * What it does not do: it does not decide. It lists the phrases a second detector (the judge) is then asked about, and
 * it never reads a first message, a long request, or a turn nobody typed.
 *
 * What would change it: the reviewer's verdicts on `unanchored-reference` flags. If a class of phrase keeps coming up
 * as noise, add its word to `GENERIC` or `ADVERBS`; if a miss is found, look at `MAX_WORDS` and the word order rule.
 */

/** A request longer than this carries its own context; only shorter ones are profiled for gaps. */
export const MAX_WORDS = 12;
/** Below this many characters there is no conversation to lean on. */
export const MIN_CONVERSATION = 80;

const WORD = /[\p{L}][\p{L}\p{N}'’-]*/gu;
/** Between two words: anything that ends a clause, so a phrase never spans it. */
const CLAUSE_BREAK = /[.,;:!?()[\]{}"“”«»\n]/;

const list = (s: string): Set<string> => new Set(s.trim().split(/\s+/));

/** Words that carry no topic: function words and the everyday verbs of an instruction (English, Spanish, Catalan). */
const STOP = list(`
  a an the and or but if then so of to in on at for from by with without into onto over under about as is are was were
  be been being am do does did done doing have has had having will would can could should shall may might must not no
  yes it its this that these those there here i me my mine we us our you your he him his she her they them their what
  which who whom whose when where why how all any some each every both either neither more most less least much many
  few such own than too very just also only even still yet ever never always often
  want wants wanted need needs needed like please let lets make makes made get gets got give gives take takes put puts
  see sees look looks show shows tell tells say says said go goes going come comes keep keeps try tries use uses using
  used think thinks know knows thing things stuff way ways two three
  fix fixes fixed add adds added remove removes removed change changes changed update updates updated check checks
  checked create creates created run runs running work works working start starts started stop stops stopped help
  que qué de la el los las un una unos unas y o pero si no sí en con sin por para al del lo le les se me te mi tu su es
  son era fue ser está están hay como cómo más menos muy ya también solo sólo este esta esto ese esa eso aquel aquella
  els uns unes i però amb sense per perquè ho li em et com més menys molt també només aquest aquesta això aquell és
  són hi ha
`);

/** Qualifiers that pick nothing out by themselves ("the same one", "the last graph"): never the new word of a gap. */
const GENERIC = list(`
  whole same last next new old other first second third only main current previous following latest rest full real
  actual right wrong big small little long short good best better worse entire damn bloody
  mismo misma último última próximo próxima nuevo nueva otro otra primer primero primera
  mateix mateixa últim última proper propera nou nova altre altra primer primera
`);

/** Words of place and time that follow a noun without qualifying it ("the comments somewhere"). */
const ADVERBS = list(`
  somewhere anywhere everywhere nowhere now today tomorrow yesterday again already together later soon back away
  ahora hoy mañana ayer luego ara avui demà ahir després
`);

/** A stand-in for a thing the conversation is expected to supply ("the green one"). */
const PRO_FORMS = list("one ones");

/** English points with the qualifier first ("the community chart"); Spanish and Catalan put it after the noun. */
const POINTERS_QUALIFIER_FIRST = list("the that this those these");
const POINTERS_QUALIFIER_LAST = list(`
  el la los las els les aquest aquesta aquests aquestes aquell aquella aquells aquelles ese esa esos esas este esta
  estos estas
`);

/** Opens by correcting what came before ("but …", "no, …", "actually …"). Recorded, never a flag by itself. */
const CORRECTION =
  /^\s*(?:but|no[,.! ]|nope|actually|instead|wait|however|rather|pero|però|en realidad|mejor|millor)(?![\p{L}])/iu;

interface Token {
  /** Lower-case form. */
  w: string;
  /** Where the word starts and ends in the request. */
  from: number;
  to: number;
  /** A clause break sits between the word before and this one. */
  breakBefore: boolean;
}

function tokenize(text: string): Token[] {
  const out: Token[] = [];
  let last = 0;
  for (const m of text.matchAll(WORD)) {
    const from = m.index ?? 0;
    out.push({
      w: m[0].normalize("NFKC").toLowerCase(),
      from,
      to: from + m[0].length,
      breakBefore: CLAUSE_BREAK.test(text.slice(last, from)),
    });
    last = from + m[0].length;
  }
  return out;
}

/** A light stem, enough to match "graphs" with "graph" and "published" with "publish". */
export function stem(w: string): string {
  for (const suffix of ["ing", "ed", "es", "s"]) {
    if (w.length > suffix.length + 3 && w.endsWith(suffix)) return w.slice(0, -suffix.length);
  }
  return w;
}

/** A word that can name or qualify a thing: long enough, not a function word, no digits (codes, sizes, dates). */
function topical(w: string): boolean {
  return w.length >= 3 && !/\p{N}/u.test(w) && !STOP.has(w) && !GENERIC.has(w) && !ADVERBS.has(w);
}

export interface RedundancyProfile {
  /** Words in the request. */
  words: number;
  /** There is a conversation before the request to lean on. */
  hasConversation: boolean;
  /** Few enough words that the conversation has to carry the meaning. */
  short: boolean;
  /** The request opens by correcting what came before. */
  correction: boolean;
  /**
   * Phrases that point at a thing as already known ("the community chart", "the green one") whose qualifier the
   * conversation never used, while the thing itself is in the conversation or is a stand-in for it. Empty unless the
   * request is a short follow-up.
   */
  gaps: string[];
}

/**
 * Profile a request against the conversation before it. Pure and cheap: no model, no file, a few hundred words.
 * `conversation` is whatever of the earlier exchange is in view; pass more of it for fewer false gaps.
 */
export function redundancyProfile(request: string, conversation: string): RedundancyProfile {
  const req = String(request ?? "");
  const conv = String(conversation ?? "");
  const toks = tokenize(req);
  const hasConversation = conv.trim().length >= MIN_CONVERSATION;
  const short = toks.length > 0 && toks.length <= MAX_WORDS;
  const profile: RedundancyProfile = {
    words: toks.length,
    hasConversation,
    short,
    correction: CORRECTION.test(req),
    gaps: [],
  };
  if (!hasConversation || !short) return profile;

  const known = new Set<string>();
  for (const m of conv.matchAll(WORD)) known.add(stem(m[0].normalize("NFKC").toLowerCase()));
  const inConversation = (w: string): boolean => known.has(stem(w));

  for (let i = 0; i < toks.length; i++) {
    const pointer = toks[i].w;
    const qualifierFirst = POINTERS_QUALIFIER_FIRST.has(pointer);
    if (!qualifierFirst && !POINTERS_QUALIFIER_LAST.has(pointer)) continue;
    // Step over one or two empty qualifiers: "the same old weekly chart" still points at "weekly chart".
    let j = i + 1;
    while (j < toks.length && j <= i + 2 && !toks[j].breakBefore && GENERIC.has(toks[j].w)) j++;
    const a = toks[j];
    const b = toks[j + 1];
    if (!a || !b || a.breakBefore || b.breakBefore) continue;
    const [qualifier, thing] = qualifierFirst ? [a, b] : [b, a];
    if (!topical(qualifier.w)) continue;
    const standIn = PRO_FORMS.has(thing.w);
    if (!standIn && !topical(thing.w)) continue;
    // The thing is in the conversation (or stands in for something there); its qualifier is not.
    if ((standIn || inConversation(thing.w)) && !inConversation(qualifier.w)) {
      const phrase = req.slice(toks[i].from, b.to).replace(/\s+/g, " ");
      if (!profile.gaps.includes(phrase)) profile.gaps.push(phrase);
    }
  }
  return profile;
}

/** After this long without a word in the chat, a short go-ahead answers an offer the state may have left behind. */
export const STALE_MS = 12 * 3_600_000;
/** A go-ahead longer than this says what to do, so it is a request of its own. */
const GO_AHEAD_MAX_WORDS = 6;

const APPROVAL =
  "ok|okay|good|great|fine|yes|yep|yeah|sure|perfect|right|alright|please|vale|sí|si|bien|bueno|d'acord|perfecte|bé|molt bé";
const GO =
  "do it|go ahead|go on|go for it|proceed|continue|carry on|keep going|adelante|endavant|fes-ho|hazlo|ship it|publish it|send it|merge it|run it|apply it|push it|deploy it";
const GO_AHEAD = new RegExp(
  `^\\s*(?:(?:${APPROVAL})[\\s,.!]*)*(?:(?:then|now|pues|doncs)\\s+)?(?:(?:${GO})(?:\\s+with\\s+(?:it|all|everything|that))?)?[\\s,.!]*(?:(?:${APPROVAL})[\\s,.!]*)*$`,
  "iu",
);

/**
 * A short go-ahead: words of approval, a word that says "go", or both, and nothing that says what to do ("ok do it",
 * "ok", "keep going", "endavant"). Its whole meaning is in the offer it answers.
 */
export function isGoAhead(request: string): boolean {
  const req = String(request ?? "").trim();
  if (!req) return false;
  const words = req.match(WORD)?.length ?? 0;
  return words > 0 && words <= GO_AHEAD_MAX_WORDS && GO_AHEAD.test(req);
}

/** A span of time as a person says it: "40 minutes", "14 hours", "2 days". */
export function ageText(ms: number): string {
  const hours = ms / 3_600_000;
  if (hours < 1) return `${Math.max(1, Math.round(ms / 60_000))} minutes`;
  if (hours < 36) return `${Math.round(hours)} hours`;
  return `${Math.round(hours / 24)} days`;
}
