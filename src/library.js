// library.js - WTG neo
// Zero-dependency, single-file implementation of the World Time Generator clock.
// Derivative of WTG 2.0 by thedenial. - Apache 2.0 - See LICENSE
//
// Architecture (see README.md for the full contract):
//   S0 collect  -> S1 contextualize -> S2 resolve -> S3 decide -> S4 bound
//   S5 ledger   -> S6 apply   (applyClockAdd is the only function that moves
//                              the clock; every mover writes one ledger entry)
// The three hooks are thin: onInput_WTG / onContext_WTG / onOutput_WTG.

// ============================================================================
// 0. CONSTANTS
// ============================================================================

// Scene start fallback, used only when the "WTG Scene Config" card says nothing.
const WTG_SCENE_START_DATE = '04/04/2026';

// Opening window, in actions: the first generated response. One definition
// (P1-2) - the AI command guard, the estimate skip, the player declaration
// skip, the opening clock re-roll and the anchor seeding all read
// isOpeningWindow(). /new used 2 for the re-roll and 1 for the guard, so at
// actionCount 2 the clock still re-rolled while the guard had already closed;
// one constant that the first committed turn ends cannot drift that way.
const WTG_MAX_OPENING_ACTIONS = 1;

// Calibration defaults for the text-length baseline: 600 chars x 30 turns/hour
// -> 300 chars per in-game minute. Both knobs are ordinary settings-card lines.
const WTG_DEFAULT_TEXT_CHARS_PER_TURN = 600;
const WTG_DEFAULT_TURNS_PER_HOUR = 30;

// The single outer envelope on one turn's displacement, in minutes (30 days).
// Applied by the turn budget in applyClockAdd and reported in the debug trace.
const WTG_MAX_TURN_MINUTES = 43200;
// The per-turn floor for text-derived time: a turn always costs at least this
// much, so a run of short turns cannot leave the clock standing still.
const WTG_MIN_TURN_MINUTES = 1;

// A bare "You sleep." - exactly that, with no qualifier, object or description -
// is the player's direct clock authority, equivalent to [sleep].
const WTG_BARE_SLEEP_DECLARATION = /^\s*>?\s*you\s+sleep\s*\.?\s*$/i;

// The day's parts: one table of names and the clock minute each one names.
// Everything else derives from it - the anchor a phase word resolves to, the
// display label the model sees, and the sleep range. Aliases are input
// spellings, not separate positions, so they cannot drift from the part they
// name.
const WTG_DAY_PARTS = [
  {name: 'midnight', anchor: 0},
  {name: 'small hours', anchor: 120},
  {name: 'dawn', anchor: 360},
  {name: 'morning', anchor: 480},
  {name: 'noon', anchor: 720},
  {name: 'afternoon', anchor: 840},
  {name: 'evening', anchor: 1080},
  {name: 'dusk', anchor: 1200},
  {name: 'night', anchor: 1320},
  {name: 'late night', anchor: 1410}
];
const WTG_PHASE_ALIASES = {
  sunrise: 'dawn',
  'early morning': 'dawn',
  midday: 'noon',
  nightfall: 'evening',
  sunset: 'dusk'
};

// Phase word -> anchor minute: canonical names plus their aliases, built once.
const WTG_PHASE_DEFS = (function buildPhaseDefs() {
  const defs = {};
  for (const part of WTG_DAY_PARTS) defs[part.name] = part.anchor;
  for (const alias of Object.keys(WTG_PHASE_ALIASES)) {
    defs[alias] = defs[WTG_PHASE_ALIASES[alias]];
  }
  return defs;
})();
const WTG_PHASE_WORDS = Object.keys(WTG_PHASE_DEFS).join('|');

// The display partition, derived from the same table: a part owns the span that
// begins at its own anchor. There is no second set of boundaries, so a label and
// its anchor cannot disagree - the hand-written buckets this replaces put noon
// (720) inside "afternoon" and dusk (1200) inside "night".
const WTG_DAY_PART_BOUNDS = WTG_DAY_PARTS
  .slice()
  .sort((a, b) => a.anchor - b.anchor)
  .map(part => ({name: part.name, start: part.anchor}));

// A phase or clock reading this close to the current clock describes the
// present rather than an arrival. This is a property of the information
// available, not a tunable: inside the radius the two readings are textually
// identical, so no value of this constant removes the ambiguity.
const WTG_NT_NEIGHBORHOOD_MINUTES = 60;

// How far a bare clock reading may wrap to its next occurrence. Half a day is
// the symmetry point of the cycle: beyond it "the scene arrived there" and "the
// text names another day's schedule" ("the shop opens at 9:00 AM") are equally
// readable, and a forward marker ("tomorrow at 6:00 AM") is what settles it.
// Same kind of constant as the radius above, not a tuning knob.
const WTG_NT_CLOCK_WRAP_LIMIT_MINUTES = 720;

// Decision policy (D2). Higher wins; inside one level the largest delta wins.
// A declared span is what the text states outright, a clock reading and an
// interval phrase are landing points, and a whole-day jump or a phase word is
// the coarsest signal. A day jump sits below a clock reading on purpose: "the
// next day, at 6:00 AM" is one displacement, and the clock reading already
// lands on the next day.
const WTG_NT_PRIORITY = {span: 3, clock: 2, interval: 2, dayjump: 1, weekday: 1, phase: 1};


// Bounded storage.
const WTG_MAX_TURN_DATA_RECORDS = 150;
const WTG_MAX_STORED_TEXT_LENGTH = 400;
const WTG_MAX_RETRIES_PER_RECORD = 4;
const WTG_RETRY_TEXT_CAP = 200;
const WTG_MAX_ALT_BRANCHES = 3;
const WTG_MAX_BRANCH_RECORDS = 12;
const WTG_BRANCH_TEXT_CAP = 200;
const WTG_MAX_BACKFILL_RECORDS = 8;
const WTG_MAX_LEDGER_ENTRIES = 24;
const WTG_MAX_STORYCARDS_TO_PROCESS = 200;
const WTG_DEBUG_VIEW_BUDGET = 20000;

const WTG_TURN_TIME_MARKER_REGEX = /\[\[-?\d+y\d+m\d+d\d+h\d+n\d+s\]\]/g;

// [ \t] (not \s) between the date and the rest: a hand-written date-only line
// ("Met on 4/4/2026") must never swallow the NEXT line as its "time".
// Year width is 1-6 digits: the clock legitimately produces 5+ digit years.
const WTG_STORYCARD_TIMESTAMP_REGEX = /(?:^|\n+)(Discovered on|Met on|Visited) (\d{1,2}\/\d{1,2}\/\d{1,6})[ \t]+([^\n]+)/;
const WTG_STORYCARD_TIMESTAMP_REMOVE_REGEX = /\n*(?:Discovered on|Met on|Visited) \d{1,2}\/\d{1,2}\/\d{1,6}[ \t]+[^\n]+/;

const DAYS_OF_WEEK = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

// Weekday names are the only new vocabulary here. Abbreviations are folded
// into resolveDayOfWeek(), so this list only needs the canonical day names.
const WTG_WEEKDAY_SOURCE = DAYS_OF_WEEK.map(day => day.toLowerCase()).join('|');
const WTG_WEEKDAY_RE = new RegExp(
  '\\b(this|next|following|on)\\s+(?:the\\s+)?(' + WTG_WEEKDAY_SOURCE + ')\\b', 'gi');

const WTG_MONTH_NAME_TO_NUMBER = new Map([
  ['jan', 1], ['january', 1], ['feb', 2], ['february', 2], ['mar', 3], ['march', 3],
  ['apr', 4], ['april', 4], ['may', 5], ['jun', 6], ['june', 6], ['jul', 7], ['july', 7],
  ['aug', 8], ['august', 8], ['sep', 9], ['sept', 9], ['september', 9], ['oct', 10],
  ['october', 10], ['nov', 11], ['november', 11], ['dec', 12], ['december', 12]
]);
const WTG_MONTH_NAME_PATTERN = 'jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?';
const WTG_PRESENT_TIME_HINT_REGEX = /\b(now|right now|currently|present(?:ly)?|at present|by now|today|tonight|this (?:morning|afternoon|evening|night))\b/i;

// Sleep bands by clock minute, deliberately independent of the day-part table:
// how long a sleep lasts depends on the hour, not on which label that hour is
// displayed under. A band may name a wake window instead of a duration, for
// the hours where "sleep until morning" is the only sensible reading. The
// boundaries are the long-standing ones (0 / 5 / 8 / 12 / 17 / 20), so re-cutting
// the day parts can no longer move a sleep roll.
const WTG_SLEEP_BANDS = [
  {from: 0, to: 300, wakeWindow: [360, 480]},   // 00:00-05:00 -> wake 6:00-8:00 AM
  {from: 300, to: 480, hours: [1, 3]},          // 05:00-08:00
  {from: 480, to: 720, hours: [1, 4]},          // 08:00-12:00
  {from: 720, to: 1020, hours: [1, 3]},         // 12:00-17:00
  {from: 1020, to: 1200, hours: [3, 6]},        // 17:00-20:00
  {from: 1200, to: 1440, hours: [6, 9]}         // 20:00-24:00
];

/** The band a minute-of-day falls in (wrapped into a day). */
function getSleepBand(minuteOfDay) {
  const minute = ((Number(minuteOfDay) || 0) % 1440 + 1440) % 1440;
  for (const band of WTG_SLEEP_BANDS) {
    if (minute >= band.from && minute < band.to) return band;
  }
  return WTG_SLEEP_BANDS[WTG_SLEEP_BANDS.length - 1];
}

// ============================================================================
// 1. SMALL UTILITIES
// ============================================================================

function escapeRegexLiteral(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Stable identity form of a text: the same normalization is used by every
 * comparison against the host's history, so retry/erase flows agree.
 */
function normalizeActionText(text) {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/\s+/g, ' ')
    .trim();
}

function randomIntInclusive(min, max, random) {
  const rnd = typeof random === 'function' ? random : Math.random;
  return Math.floor(rnd() * (max - min + 1)) + min;
}

/** FNV-1a over a string, used to derive a stable seed. */
function wtgHashString(str) {
  const text = String(str || '');
  let hash = 2166136261 >>> 0;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash >>> 0;
}

/**
 * Deterministic PRNG (mulberry32). Random amounts must be idempotent across a
 * retry, and a retry re-runs onOutput with the same actionCount, so the seed
 * has to be derived from things that do not change: the position and the
 * command text. Math.random() would re-roll and break the guarantee (P0-6).
 */
function wtgMakeRng(seedKey) {
  let state32 = wtgHashString(seedKey);
  return function () {
    state32 = (state32 + 0x6D2B79F5) >>> 0;
    let t = state32;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Ensures a leading space, so the host does not glue output to its prompt. */
function ensureLeadingSpace(actionText) {
  if (!actionText || typeof actionText !== 'string') return actionText;
  return actionText.charAt(0) === ' ' ? actionText : ' ' + actionText;
}

function formatReadableDuration(minutes) {
  const total = Math.max(0, Math.round(Number(minutes) || 0));
  const days = Math.floor(total / 1440);
  const hours = Math.floor((total % 1440) / 60);
  const mins = total % 60;
  const parts = [];
  if (days) parts.push(days + 'd');
  if (hours) parts.push(hours + 'h');
  if (mins || parts.length === 0) parts.push(mins + 'm');
  return parts.join(' ');
}

function formatReadableTurnTime(stamp) {
  const tt = parseTurnTime(stamp);
  if (!tt) return '';
  const parts = [];
  if (tt.years) parts.push(tt.years + 'y');
  if (tt.months) parts.push(tt.months + 'mo');
  if (tt.days) parts.push(tt.days + 'd');
  if (tt.hours) parts.push(tt.hours + 'h');
  if (tt.minutes) parts.push(tt.minutes + 'm');
  if (tt.seconds) parts.push(tt.seconds + 's');
  return parts.length ? parts.join(' ') : '0m';
}

// ============================================================================
// 2. CALENDAR AND CLOCK CORE
// ============================================================================

/** Formats validated 24-hour clock parts as the display form h:mm AM/PM. */
function formatClockTime(hour, min, sec = 0) {
  let displayHour = hour;
  const period = displayHour < 12 ? 'AM' : 'PM';
  if (displayHour === 0) displayHour = 12;
  if (displayHour > 12) displayHour -= 12;
  return `${displayHour}:${String(min).padStart(2, '0')}${sec > 0 ? `:${String(sec).padStart(2, '0')}` : ''} ${period}`;
}

/**
 * Descriptive clock labels, derived from the one phase table so a phase is
 * added or changed in exactly one place. Each entry is the canonical display
 * time; sleep durations deliberately do not live here (see WTG_SLEEP_BANDS).
 */
const descriptiveMap = (function buildDescriptiveMap() {
  const map = new Map();
  for (const name of Object.keys(WTG_PHASE_DEFS)) {
    const minutes = WTG_PHASE_DEFS[name];
    map.set(name, {defaultTime: formatClockTime(Math.floor(minutes / 60) % 24, minutes % 60)});
  }
  return map;
})();

// Memoized: the descriptive map is static, so the alternation is built once
// instead of on every history entry scanned by [reset] / clock recovery.
let _descriptiveAltCache = null;
function getDescriptiveTimeAlternation() {
  if (!_descriptiveAltCache) {
    _descriptiveAltCache = [...descriptiveMap.keys()]
      .sort((a, b) => b.length - a.length)
      .map(escapeRegexLiteral)
      .join('|');
  }
  return _descriptiveAltCache;
}

function getDescriptiveTimeConfig(str) {
  if (!str) return null;
  return descriptiveMap.get(String(str).toLowerCase()) || null;
}

/**
 * Strictly parses numeric or configured descriptive time expressions.
 * @returns {{hour:number,min:number,sec:number,display:string}|null}
 */
function parseClockTime(str) {
  if (!str || typeof str !== 'string') return null;
  const raw = str.trim();
  if (!raw || raw === 'Unknown') return null;

  const descriptive = getDescriptiveTimeConfig(raw);
  if (descriptive) return parseClockTime(descriptive.defaultTime);

  const normalized = raw.replace(/\./g, '').replace(/\s+/g, ' ');

  const twelveHourMatch = normalized.match(/^(\d{1,2})(?::(\d{2}))?(?::(\d{2}))?\s*(AM|PM)$/i);
  if (twelveHourMatch) {
    let hour = parseInt(twelveHourMatch[1], 10);
    const min = twelveHourMatch[2] === undefined ? 0 : parseInt(twelveHourMatch[2], 10);
    const sec = twelveHourMatch[3] === undefined ? 0 : parseInt(twelveHourMatch[3], 10);
    const period = twelveHourMatch[4].toUpperCase();
    if (hour < 1 || hour > 12 || min < 0 || min > 59 || sec < 0 || sec > 59) return null;
    if (period === 'PM' && hour < 12) hour += 12;
    if (period === 'AM' && hour === 12) hour = 0;
    return {hour, min, sec, display: formatClockTime(hour, min, sec)};
  }

  const twentyFourHourMatch = normalized.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (twentyFourHourMatch) {
    const hour = parseInt(twentyFourHourMatch[1], 10);
    const min = parseInt(twentyFourHourMatch[2], 10);
    const sec = twentyFourHourMatch[3] === undefined ? 0 : parseInt(twentyFourHourMatch[3], 10);
    if (hour < 0 || hour > 23 || min < 0 || min > 59 || sec < 0 || sec > 59) return null;
    return {hour, min, sec, display: formatClockTime(hour, min, sec)};
  }

  return null;
}

function normalizeTime(str) {
  const parsed = parseClockTime(str);
  return parsed ? parsed.display : null;
}

function parseTime(str) {
  const parsed = parseClockTime(str);
  if (!parsed) return {hour: 0, min: 0, sec: 0, valid: false};
  return {hour: parsed.hour, min: parsed.min, sec: parsed.sec, valid: true};
}

function isPreciseTime(timeStr) {
  return Boolean(timeStr && /\d/.test(timeStr) && parseClockTime(timeStr));
}

/** True when the month/day/year triple is a real calendar date. */
function isValidDate(month, day, year) {
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && (date.getMonth() + 1) === month && date.getDate() === day;
}

function getDaysInMonth(year, month) {
  return new Date(year, month, 0).getDate();
}

function addCalendarMonthsClampedParts(year, month, day, deltaMonths) {
  const target = new Date(year, month - 1 + deltaMonths, 1);
  const targetYear = target.getFullYear();
  const targetMonth = target.getMonth() + 1;
  const targetDay = Math.min(day, getDaysInMonth(targetYear, targetMonth));
  return {year: targetYear, month: targetMonth, day: targetDay};
}

function buildDateFromParts(parts, timeParts = {}) {
  return new Date(
    parts.year,
    parts.month - 1,
    parts.day,
    timeParts.hour || 0,
    timeParts.min || 0,
    timeParts.sec || 0
  );
}

/**
 * Normalizes a date expression to mm/dd/yyyy, accepting dd/mm/yyyy only when
 * it is unambiguous (first part > 12, second part <= 12). Two-digit years are
 * read as 20xx.
 */
function normalizeDateInput(dateStr) {
  const raw = String(dateStr || '').trim().replace(/[.-]/g, '/');
  const parts = raw.split('/');
  if (parts.length !== 3 || !parts.every(part => /^\d+$/.test(part))) {
    return {error: '[Invalid date. Use mm/dd/yyyy or an unambiguous dd/mm/yyyy date.]'};
  }

  let [part1, part2, year] = parts.map(Number);
  if (year < 100) year += 2000;

  let month = part1;
  let day = part2;
  if (month > 12 && day <= 12) {
    month = part2;
    day = part1;
  }

  if (!isValidDate(month, day, year)) {
    return {error: `[Invalid date: ${raw}. Use mm/dd/yyyy or an unambiguous dd/mm/yyyy date.]`};
  }

  return {
    date: `${String(month).padStart(2, '0')}/${String(day).padStart(2, '0')}/${year}`,
    month, day, year
  };
}

/** Advances a date by whole days. */
function advanceDate(dateStr, days = 0) {
  let [month, day, year] = dateStr.split('/').map(Number);
  if (year < 100) year += 2000;
  const date = new Date(year, month - 1, day);
  date.setDate(date.getDate() + days);
  return `${String(date.getMonth() + 1).padStart(2, '0')}/${String(date.getDate()).padStart(2, '0')}/${date.getFullYear()}`;
}

/** Advances a clock by hours/minutes/seconds, reporting the day overflow. */
function advanceTime(timeStr, hours = 0, minutes = 0, seconds = 0) {
  const parsed = parseClockTime(timeStr);
  if (!parsed) return {time: 'Unknown', days: 0, valid: false};
  const currentSeconds = parsed.hour * 3600 + parsed.min * 60 + parsed.sec;
  const totalSeconds = currentSeconds + hours * 3600 + minutes * 60 + seconds;
  const extraDays = Math.floor(totalSeconds / 86400);
  const wrappedSeconds = totalSeconds - extraDays * 86400;
  const hour = Math.floor(wrappedSeconds / 3600);
  const remaining = wrappedSeconds % 3600;
  return {
    time: formatClockTime(hour, Math.floor(remaining / 60), remaining % 60),
    days: extraDays,
    valid: true
  };
}

/**
 * Advances a date/time pair. Years and months move by whole calendar months and
 * clamp to the target month's last day (Jan 31 + 1 month -> Feb 28/29); days,
 * hours, minutes and seconds then apply in order, carrying into the date.
 * @returns {{date:string,time:string}|null}
 */
function advanceDateTimeValue(dateStr, timeStr, add = {}) {
  const parsedDate = normalizeDateInput(dateStr);
  const parsedTime = parseClockTime(timeStr);
  if (parsedDate.error || !parsedTime) return null;

  const totalMonths = (add.years || 0) * 12 + (add.months || 0);
  const dateParts = totalMonths
    ? addCalendarMonthsClampedParts(parsedDate.year, parsedDate.month, parsedDate.day, totalMonths)
    : {year: parsedDate.year, month: parsedDate.month, day: parsedDate.day};
  const date = buildDateFromParts(dateParts);
  date.setDate(date.getDate() + (add.days || 0));

  const advancedTime = advanceTime(parsedTime.display, add.hours || 0, add.minutes || 0, add.seconds || 0);
  if (!advancedTime.valid) return null;

  date.setDate(date.getDate() + advancedTime.days);
  return {
    date: `${String(date.getMonth() + 1).padStart(2, '0')}/${String(date.getDate()).padStart(2, '0')}/${date.getFullYear()}`,
    time: advancedTime.time
  };
}

function parseDateTime(dateStr, timeStr) {
  const parsedDate = normalizeDateInput(dateStr);
  if (parsedDate.error) return null;
  const time = parseTime(timeStr);
  if (!time.valid) return null;
  const [month, day, year] = parsedDate.date.split('/').map(Number);
  return buildDateFromParts({year, month, day}, time);
}

// ---------------------------------------------------------------------------
// Turn-time vector: [[+-NNyNNmNNdNNhNNnNNs]]. Everything measures against it.
// ---------------------------------------------------------------------------

const ZERO_TURN_TIME = {sign: 1, years: 0, months: 0, days: 0, hours: 0, minutes: 0, seconds: 0};

function parseTurnTime(str) {
  const match = String(str || '').match(/^(-?)(\d+)y(\d+)m(\d+)d(\d+)h(\d+)n(\d+)s$/);
  if (!match) return null;
  return normalizeTurnTimeSign({
    sign: match[1] === '-' ? -1 : 1,
    years: parseInt(match[2], 10),
    months: parseInt(match[3], 10),
    days: parseInt(match[4], 10),
    hours: parseInt(match[5], 10),
    minutes: parseInt(match[6], 10),
    seconds: parseInt(match[7], 10)
  });
}

function hasTurnTimeMagnitude(tt) {
  return Boolean(tt && ((tt.years || 0) || (tt.months || 0) || (tt.days || 0) ||
    (tt.hours || 0) || (tt.minutes || 0) || (tt.seconds || 0)));
}

function getTurnTimeSign(tt) {
  return tt && tt.sign === -1 && hasTurnTimeMagnitude(tt) ? -1 : 1;
}

function normalizeTurnTimeSign(tt) {
  const source = tt || ZERO_TURN_TIME;
  const normalized = {
    sign: source.sign === -1 ? -1 : 1,
    years: Math.abs(source.years || 0),
    months: Math.abs(source.months || 0),
    days: Math.abs(source.days || 0),
    hours: Math.abs(source.hours || 0),
    minutes: Math.abs(source.minutes || 0),
    seconds: Math.abs(source.seconds || 0)
  };
  if (!hasTurnTimeMagnitude(normalized)) normalized.sign = 1;
  return normalized;
}

function formatTurnTime(tt) {
  const normalized = normalizeTurnTimeSign(tt || ZERO_TURN_TIME);
  const signPrefix = getTurnTimeSign(normalized) === -1 ? '-' : '';
  return `${signPrefix}${String(normalized.years).padStart(2, '0')}y` +
    `${String(normalized.months).padStart(2, '0')}m` +
    `${String(normalized.days).padStart(2, '0')}d` +
    `${String(normalized.hours).padStart(2, '0')}h` +
    `${String(normalized.minutes).padStart(2, '0')}n` +
    `${String(normalized.seconds).padStart(2, '0')}s`;
}

function turnTimeToApproxSeconds(tt) {
  const normalized = normalizeTurnTimeSign(tt);
  const magnitudeSeconds = (((((normalized.years || 0) * 365 + (normalized.months || 0) * 30 +
    (normalized.days || 0)) * 24 + (normalized.hours || 0)) * 60 + (normalized.minutes || 0)) * 60) +
    (normalized.seconds || 0);
  return getTurnTimeSign(normalized) * magnitudeSeconds;
}

function secondsToTurnTime(totalSeconds) {
  const sign = totalSeconds < 0 ? -1 : 1;
  let remaining = Math.abs(Math.round(totalSeconds));
  const days = Math.floor(remaining / 86400);
  remaining %= 86400;
  const hours = Math.floor(remaining / 3600);
  remaining %= 3600;
  const minutes = Math.floor(remaining / 60);
  const seconds = remaining % 60;
  return normalizeTurnTimeSign({sign, years: 0, months: 0, days, hours, minutes, seconds});
}

/**
 * Adds a duration to a turn time. Positive vectors carry digit by digit
 * (60s->1m, 60m->1h, 24h->1d, 12mo->1y); a negative sign takes the
 * approximate-seconds path, because calendar-aware subtraction is not
 * expressible in this vector.
 */
function addToTurnTime(tt, add) {
  const base = normalizeTurnTimeSign(tt || ZERO_TURN_TIME);
  const delta = normalizeTurnTimeSign(add || ZERO_TURN_TIME);

  if (getTurnTimeSign(base) === -1 || getTurnTimeSign(delta) === -1) {
    return secondsToTurnTime(turnTimeToApproxSeconds(base) + turnTimeToApproxSeconds(delta));
  }

  const next = Object.assign({}, base);
  next.seconds += delta.seconds || 0;
  next.minutes += Math.floor(next.seconds / 60);
  next.seconds %= 60;
  next.minutes += delta.minutes || 0;
  next.hours += Math.floor(next.minutes / 60);
  next.minutes %= 60;
  next.hours += delta.hours || 0;
  next.days += Math.floor(next.hours / 24);
  next.hours %= 24;
  next.days += delta.days || 0;
  next.months += delta.months || 0;
  next.years += Math.floor(next.months / 12);
  next.months %= 12;
  next.years += delta.years || 0;
  return normalizeTurnTimeSign(next);
}

/**
 * Derives the displayed clock from start + vector. This is the only direction
 * of derivation: the vector is authoritative, the display is a projection.
 */
function computeCurrent(startingDate, startingTime, tt) {
  const normalized = normalizeTurnTimeSign(tt || ZERO_TURN_TIME);
  const sign = getTurnTimeSign(normalized);

  if (startingTime === 'Unknown' || !parseClockTime(startingTime)) {
    const approxDays = sign * ((normalized.years || 0) * 365 + (normalized.months || 0) * 30 +
      (normalized.days || 0));
    return {currentDate: advanceDate(startingDate, approxDays), currentTime: 'Unknown'};
  }

  const [month, day, year] = startingDate.split('/').map(Number);
  const totalCalendarMonths = sign * (((normalized.years || 0) * 12) + (normalized.months || 0));
  const dateParts = totalCalendarMonths
    ? addCalendarMonthsClampedParts(year, month, day, totalCalendarMonths)
    : {year, month, day};
  const date = buildDateFromParts(dateParts);
  date.setDate(date.getDate() + sign * (normalized.days || 0));
  const advanced = advanceTime(startingTime, sign * (normalized.hours || 0),
    sign * (normalized.minutes || 0), sign * (normalized.seconds || 0));
  date.setDate(date.getDate() + advanced.days);
  return {
    currentDate: `${String(date.getMonth() + 1).padStart(2, '0')}/${String(date.getDate()).padStart(2, '0')}/${date.getFullYear()}`,
    currentTime: advanced.time
  };
}

/**
 * Reduces a turn time to one comparable number via the real calendar. Inherits
 * local-time DST quirks (up to ~1h twice a year); the advance math itself is
 * integer/calendar based and immune. Accepted approximation for a story clock.
 */
function getComparableTurnTimeValue(tt) {
  if (typeof state === 'undefined' || !state || !state.startingDate || !state.startingTime ||
    !parseClockTime(state.startingTime)) {
    return NaN;
  }
  const current = computeCurrent(state.startingDate, state.startingTime, tt);
  const parsed = parseDateTime(current.currentDate, current.currentTime);
  return parsed ? parsed.getTime() : NaN;
}

function compareTurnTime(tt1, tt2) {
  if (!tt1 || !tt2) return 0;
  const first = normalizeTurnTimeSign(tt1);
  const second = normalizeTurnTimeSign(tt2);
  const comparable1 = getComparableTurnTimeValue(first);
  const comparable2 = getComparableTurnTimeValue(second);
  if (Number.isFinite(comparable1) && Number.isFinite(comparable2)) {
    if (comparable1 < comparable2) return -1;
    if (comparable1 > comparable2) return 1;
    return 0;
  }

  const sign1 = getTurnTimeSign(first);
  const sign2 = getTurnTimeSign(second);
  if (sign1 !== sign2) return sign1 < sign2 ? -1 : 1;
  const direction = sign1 === -1 ? -1 : 1;
  const fields = ['years', 'months', 'days', 'hours', 'minutes', 'seconds'];
  for (const field of fields) {
    if (first[field] !== second[field]) return direction * (first[field] < second[field] ? -1 : 1);
  }
  return 0;
}

/**
 * Difference between two absolute date/time values, as a turn-time vector.
 * Forward differences decompose into whole calendar months + whole days +
 * h/m/s. A negative difference takes the pure-seconds path (30-day months),
 * intentionally asymmetric with the forward path: live-clock callers reject
 * negative diffs, so this only feeds short back-dated ranges.
 */
function getDateDiff(startStr, startTimeStr, endStr, endTimeStr) {
  const startDate = normalizeDateInput(startStr);
  const endDate = normalizeDateInput(endStr);
  const startParsed = parseTime(startTimeStr);
  const endParsed = parseTime(endTimeStr);
  if (startDate.error || endDate.error || !startParsed.valid || !endParsed.valid) {
    return Object.assign({}, ZERO_TURN_TIME);
  }

  const [sMonth, sDay, sYear] = startDate.date.split('/').map(Number);
  const start = buildDateFromParts({year: sYear, month: sMonth, day: sDay}, startParsed);
  const [eMonth, eDay, eYear] = endDate.date.split('/').map(Number);
  const end = buildDateFromParts({year: eYear, month: eMonth, day: eDay}, endParsed);
  if (end < start) return secondsToTurnTime((end.getTime() - start.getTime()) / 1000);

  let totalMonths = (eYear - sYear) * 12 + (eMonth - sMonth);
  let cursorParts = addCalendarMonthsClampedParts(sYear, sMonth, sDay, totalMonths);
  let cursor = buildDateFromParts(cursorParts, startParsed);
  while (totalMonths > 0 && cursor > end) {
    totalMonths--;
    cursorParts = addCalendarMonthsClampedParts(sYear, sMonth, sDay, totalMonths);
    cursor = buildDateFromParts(cursorParts, startParsed);
  }

  const days = Math.floor((end.getTime() - cursor.getTime()) / 86400000);
  cursor.setDate(cursor.getDate() + days);
  let remainingSeconds = Math.max(0, Math.round((end.getTime() - cursor.getTime()) / 1000));
  const hours = Math.floor(remainingSeconds / 3600);
  remainingSeconds %= 3600;
  const minutes = Math.floor(remainingSeconds / 60);
  const seconds = remainingSeconds % 60;

  return normalizeTurnTimeSign({
    sign: 1,
    years: Math.floor(totalMonths / 12),
    months: totalMonths % 12,
    days, hours, minutes, seconds
  });
}

// ============================================================================
// 3. SCENE START CONFIGURATION
// ============================================================================
// The opening clock comes from the "WTG Scene Config" card, an explicit
// [settime], or a roll. Weekday is an anchor: later days derive from it, so a
// fictional calendar stays internally consistent.

const WTG_SCENE_CONFIG_CARD_TITLE = 'WTG Scene Config';

function resolveDayOfWeek(name) {
  const lower = String(name || '').toLowerCase().trim();
  if (!lower) return -1;
  return DAYS_OF_WEEK.findIndex(day => day.toLowerCase().startsWith(lower) && lower.length >= 3);
}

function getDayOfWeek(dateStr) {
  const parsed = normalizeDateInput(dateStr);
  if (parsed.error) return null;

  const anchorName = state.wtgSceneStartWeekday;
  if (anchorName) {
    const anchorIndex = resolveDayOfWeek(anchorName);
    if (anchorIndex >= 0) {
      const anchor = normalizeDateInput(getSceneStartDate());
      if (!anchor.error) {
        const diffMs = buildDateFromParts(
          {year: parsed.year, month: parsed.month, day: parsed.day}
        ).getTime() - buildDateFromParts(
          {year: anchor.year, month: anchor.month, day: anchor.day}
        ).getTime();
        const diffDays = Math.round(diffMs / 86400000);
        return DAYS_OF_WEEK[(anchorIndex + diffDays % 7 + 7) % 7];
      }
    }
  }

  const date = buildDateFromParts({year: parsed.year, month: parsed.month, day: parsed.day});
  return DAYS_OF_WEEK[date.getDay()] || null;
}

/**
 * Parses one token of the Starting Timerange list into a [startMin, endMin)
 * span. A start later than the end wraps past midnight.
 */
function parseStartWindowToken(token) {
  const raw = String(token || '').trim();
  if (!raw) return null;
  const rangeMatch = raw.match(/^(.+?)\s*-\s*(.+)$/);
  if (!rangeMatch) return null;
  const startParsed = parseClockTime(rangeMatch[1]);
  const endParsed = parseClockTime(rangeMatch[2]);
  if (!startParsed || !endParsed) return null;
  const startMin = startParsed.hour * 60 + startParsed.min;
  let endMin = endParsed.hour * 60 + endParsed.min;
  if (startMin === endMin) return null;
  if (endMin < startMin) endMin += 1440;
  return [startMin, endMin];
}

/**
 * Rolls one uniform point across the union of the allowed windows, so minutes
 * outside every window have zero probability.
 */
function randomTimeInWindows(spans) {
  const totalMinutes = spans.reduce((sum, span) => sum + (span[1] - span[0]), 0);
  let point = Math.floor(Math.random() * totalMinutes);
  for (const span of spans) {
    const width = span[1] - span[0];
    if (point < width) {
      const minuteOfDay = (span[0] + point) % 1440;
      return formatClockTime(Math.floor(minuteOfDay / 60), minuteOfDay % 60);
    }
    point -= width;
  }
  return getSceneDefaultStartTime();
}

/**
 * Parses one token of the Starting Daterange list into a closed {start, days}
 * span. Reverse order is accepted and treated as the same interval.
 */
function parseStartDaterangeToken(token) {
  const raw = String(token || '').trim();
  if (!raw) return null;
  const rangeMatch = raw.match(/^(.+?)\s*-\s*(.+)$/);
  if (!rangeMatch) return null;
  const startParsed = normalizeDateInput(rangeMatch[1].trim());
  const endParsed = normalizeDateInput(rangeMatch[2].trim());
  if (startParsed.error || endParsed.error) return null;

  const startDT = buildDateFromParts({year: startParsed.year, month: startParsed.month, day: startParsed.day});
  const endDT = buildDateFromParts({year: endParsed.year, month: endParsed.month, day: endParsed.day});
  const diffDays = Math.round((endDT.getTime() - startDT.getTime()) / 86400000);
  const days = Math.abs(diffDays) + 1;
  if (days < 1) return null;
  return {start: diffDays >= 0 ? startParsed.date : endParsed.date, days};
}

/** Rolls one date uniformly across the union of the daterange spans. */
function randomDateInSpans(spans, random) {
  const rnd = typeof random === 'function' ? random : Math.random;
  const list = Array.isArray(spans) ? spans.filter(span => span && span.start && span.days > 0) : [];
  if (list.length === 0) return '';
  const totalDays = list.reduce((sum, span) => sum + span.days, 0);
  let point = Math.floor(rnd() * totalDays);
  for (const span of list) {
    if (point < span.days) return advanceDate(span.start, point);
    point -= span.days;
  }
  const last = list[list.length - 1];
  return advanceDate(last.start, last.days - 1);
}

/**
 * Default opening time: an explicit Starting Time is used as-is (deterministic
 * opening); otherwise the clock rolls, honouring Starting Timerange when given.
 */
function getSceneDefaultStartTime() {
  if (state.wtgSceneStartTime) {
    return normalizeTime(state.wtgSceneStartTime) || '8:00 PM';
  }

  if (Array.isArray(state.wtgSceneStartTimerange) && state.wtgSceneStartTimerange.length > 0) {
    const spans = state.wtgSceneStartTimerange.map(parseStartWindowToken).filter(Boolean);
    if (spans.length > 0) return randomTimeInWindows(spans);
  }

  const randHour = Math.floor(Math.random() * 12) + 1;
  const randMinute = Math.floor(Math.random() * 60);
  const ampm = Math.random() < 0.5 ? 'AM' : 'PM';
  return `${randHour}:${String(randMinute).padStart(2, '0')} ${ampm}`;
}

function readSceneConfigCard() {
  const card = storyCards.find(item => item.title === WTG_SCENE_CONFIG_CARD_TITLE);
  if (!card || !card.entry) return null;

  const config = {};
  const dateMatch = card.entry.match(/^\s*Starting Date:\s*(.+)\s*$/im);
  if (dateMatch) {
    const parsed = normalizeDateInput(dateMatch[1]);
    if (!parsed.error) config.date = parsed.date;
  }
  const timeMatch = card.entry.match(/^\s*Starting Time:\s*(.+)\s*$/im);
  if (timeMatch) {
    const normalized = normalizeTime(timeMatch[1]);
    if (normalized) config.time = normalized;
  }
  const weekdayMatch = card.entry.match(/^\s*Starting Weekday:\s*(.+)\s*$/im);
  if (weekdayMatch) {
    const weekday = resolveDayOfWeek(weekdayMatch[1]);
    if (weekday >= 0) config.weekday = DAYS_OF_WEEK[weekday];
  }
  const timerangeMatch = card.entry.match(/^\s*Starting Timerange:\s*(.+)\s*$/im);
  if (timerangeMatch) {
    const tokens = timerangeMatch[1].split(',').map(token => token.trim()).filter(Boolean);
    const valid = tokens.filter(token => parseStartWindowToken(token) !== null);
    if (valid.length > 0) config.timerange = valid;
  }
  const daterangeMatch = card.entry.match(/^\s*Starting Daterange:\s*(.+)\s*$/im);
  if (daterangeMatch) {
    const tokens = daterangeMatch[1].split(',').map(token => token.trim()).filter(Boolean);
    const valid = tokens.map(token => parseStartDaterangeToken(token)).filter(Boolean);
    if (valid.length > 0) config.daterange = valid;
  }

  return (config.date || config.time || config.weekday || config.timerange || config.daterange) ? config : null;
}

/**
 * Applies scene-config overrides once. The card stays in place so it keeps
 * documenting the scenario.
 */
function applySceneConfigCard() {
  if (state.wtgSceneConfigApplied) return null;
  const config = readSceneConfigCard();
  if (!config) return null;

  state.wtgSceneConfigApplied = true;
  if (config.date) {
    state.wtgSceneStartDate = config.date;
  } else if (config.daterange) {
    // Only the span list is stored: the opening assignment paths roll the date
    // fresh on each opening generation, mirroring the random time re-roll.
    state.wtgSceneStartDaterange = config.daterange;
  }
  if (config.time) state.wtgSceneStartTime = config.time;
  if (config.weekday) state.wtgSceneStartWeekday = config.weekday;
  if (config.timerange) state.wtgSceneStartTimerange = config.timerange;
  return config;
}

function getSceneStartDate() {
  return state.wtgSceneStartDate || WTG_SCENE_START_DATE;
}

function rollSceneStartDate() {
  const daterange = state.wtgSceneStartDaterange;
  if (Array.isArray(daterange) && daterange.length > 0) return randomDateInSpans(daterange);
  return getSceneStartDate();
}

// ============================================================================
// 4. HOST ACCESSORS
// ============================================================================
// The only place that reaches into the host's globals. Everything above reads
// these, so a missing host field degrades in one known spot instead of many.

function hostInfo() {
  return (typeof info !== 'undefined' && info) ? info : null;
}

function hostActionCount() {
  const host = hostInfo();
  return host && Number.isInteger(host.actionCount) ? host.actionCount : null;
}

function hostHistory() {
  return (typeof history !== 'undefined' && Array.isArray(history)) ? history : [];
}

function hostStoryCards() {
  return (typeof storyCards !== 'undefined' && Array.isArray(storyCards)) ? storyCards : [];
}

/** The host pre-increments for the pending action, so committed is one less. */
function committedCountOf(host) {
  const source = host || hostInfo();
  const count = source && Number.isInteger(source.actionCount)
    ? source.actionCount
    : hostActionCount();
  return count === null ? null : count - 1;
}

function getActionCount() {
  const value = hostActionCount();
  return value === null ? hostHistory().length : value;
}

function getHostActionType(fallback = 'continue') {
  const host = hostInfo();
  if (host) {
    if (host.isContinue === true) return 'continue';
    const actionType = String(host.actionType || '').toLowerCase();
    if (actionType === 'do' || actionType === 'say' || actionType === 'story') return actionType;
  }
  return fallback;
}

/** Budget available to context injection, or null when the host says nothing. */
function hostMaxChars() {
  const host = hostInfo();
  return host && Number.isInteger(host.maxChars) && host.maxChars > 0 ? host.maxChars : null;
}

// ============================================================================
// 5. SYSTEM STORY CARDS
// ============================================================================

function getWTGDataCard() {
  let dataCard = hostStoryCards().find(card => card.title === 'WTG Data');
  if (!dataCard) {
    addStoryCard('WTG Data');
    dataCard = hostStoryCards().find(card => card.title === 'WTG Data');
    if (dataCard) {
      dataCard.type = 'System';
      dataCard.keys = '';
      dataCard.entry = '';
      dataCard.description = 'System data for World Time Generator - Internal use only, do not include in context';
    }
  }
  if (dataCard) {
    dataCard.type = 'System';
    dataCard.keys = '';
  }
  return dataCard;
}

function getCurrentDateTimeCard() {
  let dateTimeCard = hostStoryCards().find(card => card.title === 'Current Date and Time');
  if (!dateTimeCard) {
    addStoryCard('Current Date and Time');
    const cards = hostStoryCards();
    dateTimeCard = cards[cards.length - 1];
    // No keys: the card documents the clock and holds internal turn-time data.
    // Key-triggered activation would leak that ledger into context on words
    // like "time" or "clock"; the context injection is the intended channel.
    dateTimeCard.keys = '';
    dateTimeCard.description = 'Commands:\n' +
      '[settime mm/dd/yyyy time] - Set starting date and time\n' +
      '[setcurrent mm/dd/yyyy [time]] or [setcurrent h:mm AM/PM] - Set current date/time without changing the start\n' +
      '[advance N [minutes|hours|days|months|years] or combos like 1month 2days] - Advance time/date\n' +
      '[sleep] or [sleep N hours] - Sleep using the current clock or an explicit duration\n' +
      '[reset] - Reset to most recent mention in history\n' +
      '[time] - Show the current clock';
  }
  dateTimeCard.type = 'System';
  dateTimeCard.keys = '';
  return dateTimeCard;
}

function getWTGDebugCard(createIfMissing = true) {
  let debugCard = hostStoryCards().find(card => card.title === 'WTG Debug');
  if (!debugCard && createIfMissing) {
    addStoryCard('WTG Debug');
    const cards = hostStoryCards();
    debugCard = cards[cards.length - 1];
    debugCard.type = 'System';
    debugCard.keys = '';
    debugCard.description = 'WTG debug information. Empty keys keep this card out of AI context.';
  }
  if (debugCard) {
    debugCard.type = 'System';
    debugCard.keys = '';
  }
  return debugCard;
}

function isWTGInternalCard(card) {
  if (!card || !card.title) return false;
  return card.title === 'WTG Data'
    || card.title === 'Current Date and Time'
    || card.title === 'WTG Settings'
    || card.title === 'WTG Debug'
    || card.title === WTG_SCENE_CONFIG_CARD_TITLE;
}

/**
 * Rebuilds the display clock from start + vector. Called after every mover;
 * the display is never edited directly.
 */
function refreshDisplayClock() {
  const current = computeCurrent(
    state.startingDate || getSceneStartDate(),
    state.startingTime || 'Unknown',
    state.turnTime
  );
  state.currentDate = current.currentDate;
  state.currentTime = current.currentTime;
  return current;
}

function clockString() {
  return (state.currentDate || '?') + ' ' + (state.currentTime || '?');
}

function updateDateTimeCard() {
  const dateTimeCard = getCurrentDateTimeCard();
  const weekday = state.currentDate && state.currentDate !== 'Unknown' ? getDayOfWeek(state.currentDate) : null;
  const weekdaySuffix = weekday ? ` ${weekday}` : '';
  dateTimeCard.entry = `Current date: ${state.currentDate || 'Unknown'}${weekdaySuffix}\n` +
    `Current time: ${state.currentTime || 'Unknown'}\n` +
    `Starting date: ${state.startingDate || 'Unknown'}\n` +
    `Starting time: ${state.startingTime || 'Unknown'}\n` +
    `Turn time: ${formatTurnTime(state.turnTime)}`;
  updateWTGDebugCard();
}

/**
 * Renders the debug card from the ledger (S5) rather than from the last
 * estimate: every mover writes one entry, so a displacement cannot be invisible.
 */
function updateWTGDebugCard() {
  if (!getWTGBooleanSetting('Debug Mode')) {
    const existingCard = getWTGDebugCard(false);
    if (existingCard) existingCard.entry = '';
    delete state.wtgLastEstimate;
    return;
  }

  const debugCard = getWTGDebugCard(true);
  if (!debugCard) return;

  if (state.wtgClockUnverified) {
    debugCard.entry = [
      'WTG Debug - clock unverified',
      'Reason: ' + (state.wtgClockUnverifiedReason || 'unknown') + '; timestamp cleanup is paused.',
      'Recover with [settime] / [setcurrent] / [advance], or let the story re-establish time.'
    ].join('\n');
    return;
  }

  const currentCount = hostActionCount();
  const estimate = state.wtgLastEstimate;
  const estimateFresh = estimate && Number.isInteger(estimate.atCount) && Number.isInteger(currentCount) &&
    currentCount - estimate.atCount >= 0 && currentCount - estimate.atCount <= 1;

  if (!estimateFresh) {
    const lines = ['WTG Debug - turn #' + currentCount + ' - no text estimate'];
    lines.push('Result: opening guard, or the turn was settled by a player command or declaration.');
    lines.push('Check WTG Data -> pacing / timestamp for the applied value.');
    const ledgerLines = renderLedgerLines(currentCount);
    if (ledgerLines.length > 0) lines.push('Ledger: ' + ledgerLines.join('; '));
    debugCard.entry = lines.join('\n');
    return;
  }

  const scanned = estimate.candidates || 0;
  const used = estimate.accepted || 0;
  const lower = estimate.lower || 0;
  const rejected = estimate.rejected || 0;
  const reasons = (estimate.rejectionReasons || []).join(', ');
  const lines = [
    'WTG Debug - turn #' + estimate.atCount + ' - ' + estimate.mode,
    'Clock: ' + estimate.clockBefore + ' -> ' + estimate.clockAfter,
    'Advanced: +' + estimate.minutes + ' min (' + formatReadableDuration(estimate.minutes) + ')',
    'Source: ' + (estimate.source || 'none') +
      (estimate.origin && estimate.origin !== 'none' ? ' - from ' + estimate.origin : ''),
    'Trace: ' + (estimate.trace || 'unavailable'),
    'Candidates: ' + scanned + ' scanned - ' + used + ' used, ' + lower +
      ' lower priority, ' + rejected + ' rejected' + (reasons ? ' - ' + reasons : '')
  ];
  const ledgerLines = renderLedgerLines(estimate.atCount);
  if (ledgerLines.length > 0) lines.push('Ledger: ' + ledgerLines.join('; '));
  debugCard.entry = lines.join('\n');
}

// ---------------------------------------------------------------------------
// Story-card timestamps
// ---------------------------------------------------------------------------

function hasTimestamp(card) {
  return Boolean(card && card.entry && WTG_STORYCARD_TIMESTAMP_REGEX.test(card.entry));
}

function getCardTimestamp(card) {
  if (!card || !card.entry) return null;
  const match = card.entry.match(WTG_STORYCARD_TIMESTAMP_REGEX);
  return match ? `${match[2]} ${match[3]}` : null;
}

function addTimestampToCard(card, timestamp) {
  if (!timestamp || timestamp.includes('Unknown') || isWTGInternalCard(card)) return;
  if (!card || !card.entry || hasTimestamp(card)) return;

  let discoveryVerb = 'Discovered on';
  if (card.type === 'character') discoveryVerb = 'Met on';
  else if (card.type === 'location' || card.type === 'place' || card.type === 'area') discoveryVerb = 'Visited';

  card.entry += `\n\n${discoveryVerb} ${timestamp}`;
}

/**
 * Collapses duplicate stamps down to the newest one. Stamps are appended
 * chronologically, so the last one is the newest. Idempotent: fewer than two
 * stamp lines is left untouched.
 */
function collapseDuplicateCardStamps(card) {
  if (!card || !card.entry) return;
  const stampRe = new RegExp(WTG_STORYCARD_TIMESTAMP_REGEX.source, 'g');
  const stamps = [];
  let match;
  while ((match = stampRe.exec(card.entry)) !== null) stamps.push(`${match[1]} ${match[2]} ${match[3]}`);
  if (stamps.length < 2) return;

  const newestStamp = stamps[stamps.length - 1];
  const removeRe = new RegExp(WTG_STORYCARD_TIMESTAMP_REMOVE_REGEX.source, 'g');
  const cleaned = card.entry.replace(removeRe, '').trimEnd();
  card.entry = cleaned ? `${cleaned}\n\n${newestStamp}` : newestStamp;
}

function isCardKeywordMentioned(card, text) {
  if (!card || !card.keys || !text) return false;
  const normalizedText = String(text).toLowerCase();
  const keys = card.keys.split(',').map(key => key.trim().toLowerCase());
  for (const key of keys) {
    if (!key) continue;
    const keyRegex = new RegExp(`(^|[^A-Za-z0-9_])${escapeRegexLiteral(key)}(?=$|[^A-Za-z0-9_])`, 'i');
    if (keyRegex.test(normalizedText)) return true;
  }
  return false;
}

/** Realigns placeholder timestamps left by a previous timeline. */
function updateAllStoryCardTimestamps(newDate, newTime) {
  const timestamp = `${newDate} ${newTime}`;
  const cards = hostStoryCards();
  const scanCount = Math.min(cards.length, WTG_MAX_STORYCARDS_TO_PROCESS);
  for (let i = 0; i < scanCount; i++) {
    const card = cards[i];
    if (isWTGInternalCard(card) || !card.entry) continue;
    if (!/(Discovered on|Met on|Visited)/.test(card.entry) || !card.entry.includes('Unknown')) continue;
    card.entry = card.entry.replace(
      /(Discovered on|Met on|Visited) \d{1,2}\/\d{1,2}\/\d{1,6}[ \t]+Unknown/g,
      `$1 ${timestamp}`
    );
  }
}

// ============================================================================
// 6. SETTINGS
// ============================================================================
// The card has four everyday knobs, in this order, plus the two calibration
// numbers that appear under a group header only while Debug Mode is on. Their
// values live in state.wtgSettingStore, so hiding a line never loses what the
// player set.

const WTG_SETTING_DEFAULTS = [
  {name: 'WTG Disabled', value: 'false'},
  {name: 'AI Time Commands', value: 'true'},
  {name: 'Time Duration Multiplier', value: '1.0'},
  {name: 'Debug Mode', value: 'false'}
];

const WTG_GATED_SETTINGS = [
  {id: 'charsPerTurn', name: 'Text Characters per Turn', flag: 'Debug Mode', fallback: WTG_DEFAULT_TEXT_CHARS_PER_TURN},
  {id: 'turnsPerHour', name: 'Number of Turns per Hour', flag: 'Debug Mode', fallback: WTG_DEFAULT_TURNS_PER_HOUR}
];
const WTG_GATED_GROUP_TITLE = '=== Debug setting ===';

const WTG_LEGACY_SETTING_LINES = ['Disable WTG Entirely', 'Disable WTG', 'Enable Dynamic Time'];

function readFlagFromEntry(entry, flagName) {
  const match = String(entry || '').match(
    new RegExp(`^\\s*${escapeRegexLiteral(flagName)}:\\s*(true|false)\\s*$`, 'im')
  );
  return match ? match[1].toLowerCase() === 'true' : false;
}

function readNumberLine(entry, name) {
  const match = String(entry || '').match(
    new RegExp(`^\\s*${escapeRegexLiteral(name)}:\\s*((?:\\d+(?:\\.\\d*)?)|(?:\\.\\d+))\\s*$`, 'im')
  );
  if (!match) return null;
  const value = parseFloat(match[1]);
  return Number.isFinite(value) ? value : null;
}

/** Removes every gated setting line and the group header from an entry. */
function stripGatedSection(entry) {
  let out = String(entry || '');
  for (const spec of WTG_GATED_SETTINGS) {
    out = out.replace(
      new RegExp(`^\\s*${escapeRegexLiteral(spec.name)}:[^\\n]*(?:\\n|$)`, 'gim'), ''
    );
  }
  out = out.replace(new RegExp(`^\\s*${escapeRegexLiteral(WTG_GATED_GROUP_TITLE)}\\s*(?:\\n|$)`, 'gim'), '');
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Keeps the gated settings in sync with their flag. Reads happen every call
 * (cheap): any gated line present in the entry has its value copied into
 * state.wtgSettingStore, so editing it under Debug Mode takes effect at once.
 * Writes happen only when the visible set actually changed, so an unchanged
 * card is never rewritten.
 */
function syncGatedSettings(settingsCard) {
  if (!settingsCard) return;
  const entry = String(settingsCard.entry || '');
  const store = state.wtgSettingStore || (state.wtgSettingStore = {});

  const rows = WTG_GATED_SETTINGS.map(spec => {
    const value = readNumberLine(entry, spec.name);
    if (value !== null) store[spec.id] = value;
    return {spec, visible: readFlagFromEntry(entry, spec.flag), present: value !== null};
  });

  const signature = rows.map(row => (row.visible ? '1' : '0')).join('');
  const outOfSync = rows.some(row => row.visible !== row.present);
  if (state.wtgGatedSignature === signature && !outOfSync) return;
  state.wtgGatedSignature = signature;

  const visibleSpecs = rows.filter(row => row.visible).map(row => row.spec);
  let next = stripGatedSection(entry);
  if (visibleSpecs.length > 0) {
    const lines = visibleSpecs.map(spec => {
      const value = Number.isFinite(Number(store[spec.id])) ? store[spec.id] : spec.fallback;
      return `${spec.name}: ${value}`;
    });
    next = `${next}\n\n${WTG_GATED_GROUP_TITLE}\n${lines.join('\n')}`;
  }
  settingsCard.entry = next;
}

/** Reads a gated setting by id, falling back to its declared default. */
function getGatedSetting(id) {
  const spec = WTG_GATED_SETTINGS.find(entry => entry.id === id);
  if (!spec) return 0;
  const store = state.wtgSettingStore || {};
  const value = Number(store[id]);
  return Number.isFinite(value) && value > 0 ? value : spec.fallback;
}

/** Adds a boolean line when the entry has no parsable one yet. */
function ensureBooleanLine(entry, name, value) {
  if (new RegExp(`^\\s*${escapeRegexLiteral(name)}:\\s*(true|false)\\s*$`, 'im').test(entry)) {
    return entry;
  }
  const body = String(entry || '').trim();
  return body ? `${body}\n${name}: ${value}` : `${name}: ${value}`;
}

/**
 * Folds the retired setting names into their modern counterparts and drops the
 * one line an earlier build of this file added, so an existing card converges
 * on the /new shape without losing a player's values.
 */
function migrateWTGSettings(settingsCard) {
  if (!settingsCard) return;
  settingsCard.entry = settingsCard.entry || '';

  const legacyDisableMatch = settingsCard.entry.match(/^\s*(?:Disable WTG Entirely|Disable WTG):\s*(true|false)\s*$/im);
  settingsCard.entry = ensureBooleanLine(
    settingsCard.entry,
    'WTG Disabled',
    legacyDisableMatch ? legacyDisableMatch[1].toLowerCase() : 'false'
  );
  settingsCard.entry = ensureBooleanLine(settingsCard.entry, 'AI Time Commands', 'true');

  // Remove the whole line, newline included: dropping only the text would
  // leave a blank line behind in the card face.
  const retired = WTG_LEGACY_SETTING_LINES.concat(['Auto Time From Text']);
  for (const name of retired) {
    settingsCard.entry = settingsCard.entry.replace(
      new RegExp(`^[ \\t]*${escapeRegexLiteral(name)}:[^\\n]*(?:\\n|$)`, 'gim'), ''
    );
  }
  settingsCard.entry = settingsCard.entry.replace(/\n{3,}/g, '\n\n').trim();
}

function getWTGSettingsCard() {
  let settingsCard = hostStoryCards().find(card => card.title === 'WTG Settings');
  if (!settingsCard) {
    addStoryCard('WTG Settings');
    const cards = hostStoryCards();
    settingsCard = cards[cards.length - 1];
    settingsCard.type = 'System';
    settingsCard.keys = '';
    settingsCard.description = 'WTG Settings - Edit the values below to configure the system.';
    settingsCard.entry = WTG_SETTING_DEFAULTS.map(line => `${line.name}: ${line.value}`).join('\n');
  } else {
    settingsCard.type = 'System';
    settingsCard.keys = '';
    migrateWTGSettings(settingsCard);
  }
  syncGatedSettings(settingsCard);
  return settingsCard;
}

function getWTGBooleanSetting(settingName) {
  const settingsCard = getWTGSettingsCard();
  return readFlagFromEntry(settingsCard && settingsCard.entry, settingName);
}

function isWTGDisabled() {
  return getWTGBooleanSetting('WTG Disabled');
}

function areAITimeCommandsEnabled() {
  return getWTGBooleanSetting('AI Time Commands');
}

function isDebugMode() {
  return getWTGBooleanSetting('Debug Mode');
}

function getTimeMultiplier() {
  const settingsCard = getWTGSettingsCard();
  const value = readNumberLine(settingsCard && settingsCard.entry, 'Time Duration Multiplier');
  return value !== null && value > 0 ? value : 1.0;
}

/**
 * Characters per in-game minute, from the two gated calibration settings
 * (600 chars x 30 turns/hour / 60 = 300 by default).
 */
function getCharsPerMinute() {
  getWTGSettingsCard(); // refresh state.wtgSettingStore from the card first
  return (getGatedSetting('charsPerTurn') * getGatedSetting('turnsPerHour')) / 60;
}

// ============================================================================
// 7. TURN LOG (one record per action)
// ============================================================================
// state.wtgLog is authoritative; the WTG Data card is only a rendered view.
// Records carry actionCount from the host, so pruning is a comparison rather
// than a text search. The /new v3 text-matching fallback is gone (B6): a
// record without an actionCount cannot be aligned, so it is dropped at load
// and the clock is re-established from surviving evidence instead.

const WTG_RECORD_VERSION = 5;

function normalizeRetryList(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(-WTG_MAX_RETRIES_PER_RECORD).map(entry => ({
    timestamp: String(entry && entry.timestamp || ''),
    pacing: String(entry && entry.pacing || ''),
    estimate: Number.isInteger(entry && entry.estimate) ? entry.estimate : 0,
    text: String(entry && entry.text || '').slice(0, WTG_RETRY_TEXT_CAP)
  }));
}

function normalizeTurnDataRecord(record) {
  const rawActionCount = record && record.actionCount;
  const actionCount = rawActionCount === null || rawActionCount === undefined
    ? null
    : Number(rawActionCount);
  return {
    version: WTG_RECORD_VERSION,
    actionCount: Number.isInteger(actionCount) && actionCount >= 0 ? actionCount : null,
    actionType: String(record && record.actionType || ''),
    actionText: String(record && record.actionText || ''),
    responseText: String(record && record.responseText || ''),
    timestamp: String(record && record.timestamp || ''),
    // True when responseText was head-truncated at the storage cap: matching
    // then uses prefix semantics (see storedResponseMatchesHistory).
    truncated: Boolean(record && record.truncated),
    pacing: String(record && record.pacing || ''),
    estimate: Number.isInteger(record && record.estimate) ? record.estimate : 0,
    retries: normalizeRetryList(record && record.retries)
  };
}

/** Builds a record with every field present; every writer goes through here. */
function makeRecord(partial) {
  return normalizeTurnDataRecord(Object.assign({
    actionCount: null,
    actionType: '',
    actionText: '',
    responseText: '',
    timestamp: '',
    truncated: false,
    pacing: '',
    estimate: 0,
    retries: []
  }, partial || {}));
}

function boundStoredText(text) {
  const raw = String(text || '');
  if (raw.length <= WTG_MAX_STORED_TEXT_LENGTH) return {text: raw, truncated: false};
  return {text: raw.slice(0, WTG_MAX_STORED_TEXT_LENGTH), truncated: true};
}

/**
 * Compares a stored response with a history text. Untruncated records match by
 * equality; truncated ones by prefix, because only the head was kept.
 */
function storedResponseMatchesHistory(storedText, storedWasTruncated, historyText) {
  if (!storedText || !historyText) return false;
  if (storedText === historyText) return true;
  if (!storedWasTruncated) return false;
  return historyText.startsWith(storedText);
}

function hasSettimeMarker(entry) {
  return Boolean(entry && String(entry).includes('[SETTIME_INITIALIZED]'));
}

function writeTurnData(records) {
  state.wtgLog = records.slice(-WTG_MAX_TURN_DATA_RECORDS);
  renderTurnDataCard(state.wtgLog);
}

/**
 * Loads the turn log. Legacy records (v3/v4) without an actionCount cannot be
 * aligned with the host position, so they are dropped once; records this build
 * wrote are kept even when the host reports no actionCount, because their
 * timestamps are still usable evidence.
 */
function getTurnData() {
  if (!Array.isArray(state.wtgLog)) {
    state.wtgLog = [];
    return state.wtgLog;
  }
  const usable = state.wtgLog.filter(record => {
    if (!record) return false;
    if (Number(record.version) >= WTG_RECORD_VERSION) return true;
    return record.actionCount !== null && record.actionCount !== undefined;
  }).map(record => normalizeTurnDataRecord(record));
  if (usable.length !== state.wtgLog.length) {
    writeTurnData(usable);
  }
  return state.wtgLog;
}

function renderRecordDebugBlock(record) {
  const count = record.actionCount == null ? '?' : record.actionCount;
  const actionText = normalizeActionText(record.actionText) || '(none)';
  const responseText = String(record.responseText || '').trim() || '(none)';
  const stamp = String(record.timestamp || '?');
  const readableStamp = stamp === '?' ? '' : formatReadableTurnTime(stamp);
  const lines = [
    '#' + count + ' ' + (record.actionType || '?') + ' @ ' + stamp +
      (readableStamp ? ' (' + readableStamp + ' elapsed)' : ''),
    '  action: ' + actionText,
    '  response: ' + responseText + (record.truncated ? ' [truncated]' : '')
  ];
  if (record.pacing) lines.push('  pacing: ' + record.pacing);
  if (record.estimate) lines.push('  estimate: +' + record.estimate + ' min');
  if (Array.isArray(record.retries) && record.retries.length > 0) {
    lines.push('  retries: ' + record.retries.length + '/' + WTG_MAX_RETRIES_PER_RECORD);
  }
  return lines.join('\n');
}

/**
 * Renders the WTG Data card as a view of the turn log. Debug Mode renders a
 * detailed newest-first view under a display budget; otherwise a compact
 * last-10 summary. The [SETTIME_INITIALIZED] marker is carried over so the
 * recovery signal survives re-renders.
 */
function renderTurnDataCard(records) {
  const dataCard = getWTGDataCard();
  if (!dataCard) return;
  const parts = [];
  if (hasSettimeMarker(dataCard.entry)) parts.push('[SETTIME_INITIALIZED]');

  if (isDebugMode()) {
    parts.push('WTG Data - debug view (state.wtgLog, ' + records.length + ' records)');
    if (state.wtgChangeType) parts.push('turn: ' + state.wtgChangeType);
    if (Array.isArray(state.wtgAltBranches) && state.wtgAltBranches.length > 0) {
      const branchSizes = state.wtgAltBranches.map(branch => branch.records.length).join('/');
      parts.push('branches: ' + state.wtgAltBranches.length + ' (' + branchSizes + ' turns)');
    }
    if (state.wtgRetryAmbiguous) parts.push('retry: ambiguous pick');
    if (state.wtgClockUnverified) {
      parts.push('clock unverified: ' + (state.wtgClockUnverifiedReason || 'unknown'));
    }
    let used = 0;
    let omitted = 0;
    for (let i = records.length - 1; i >= 0; i--) {
      const block = renderRecordDebugBlock(records[i]);
      if (used > 0 && used + block.length > WTG_DEBUG_VIEW_BUDGET) {
        omitted = i + 1;
        break;
      }
      parts.push(block);
      used += block.length + 1;
    }
    if (omitted > 0) parts.push('... ' + omitted + ' older record(s) omitted (view budget)');
  } else {
    parts.push('Recent turns (latest last; full log in state.wtgLog):');
    for (const record of records.slice(-10)) {
      const count = record.actionCount == null ? '?' : record.actionCount;
      const pacing = record.pacing ? '  ' + record.pacing : '';
      parts.push('#' + count + ' ' + (record.actionType || '?') + ' ' + (record.timestamp || '?') + pacing);
    }
  }
  dataCard.entry = parts.join('\n');
}

/**
 * Appends a turn record. A same-position rewrite (retry) replaces the stale
 * record so the log holds one entry per turn; Continue generations never
 * replace the player-action record they share a count with.
 */
function addTurnData(actionType, actionText, responseText, timestamp, options = {}) {
  const actionCount = hostActionCount();
  const pending = state.wtgPendingRetries && state.wtgPendingRetries.count === actionCount
    ? state.wtgPendingRetries
    : null;
  // A retry arrives with no pending input: carry the regenerated action's own
  // type and text so the record replaces its predecessor instead of piling up
  // as an anonymous continue.
  const finalActionType = (actionType === 'continue' && pending && pending.actionType)
    ? pending.actionType
    : actionType;
  const finalActionText = actionText || (pending ? pending.actionText : '');
  const boundedResponse = boundStoredText(responseText);
  const record = makeRecord({
    actionCount,
    actionType: finalActionType,
    actionText: boundStoredText(finalActionText).text,
    responseText: boundedResponse.text,
    timestamp,
    truncated: boundedResponse.truncated,
    pacing: options.pacing || '',
    estimate: options.estimate || 0,
    retries: takePendingRetries(actionCount)
  });

  const records = getTurnData();
  const replaceSameCount = options.replaceSameCount !== false &&
    actionCount !== null && finalActionType !== 'continue';

  let keptRecords;
  if (replaceSameCount) {
    keptRecords = records.filter(item => item.actionCount !== actionCount);
  } else if (actionType === 'continue') {
    // Retrying a Continue reuses the count and never re-fires input, so a
    // previous generation's record would pile up. Its output is gone from
    // history, so drop same-count continue records whose text is gone too.
    const historyTexts = new Set(hostHistory().map(item => normalizeActionText(item && item.text)).filter(Boolean));
    keptRecords = records.filter(item => {
      if (item.actionType !== 'continue' || item.actionCount !== actionCount) return true;
      const stored = normalizeActionText(item.responseText);
      if (!stored) return true;
      if (historyTexts.has(stored)) return true;
      return (item.truncated || stored.length >= WTG_MAX_STORED_TEXT_LENGTH) &&
        [...historyTexts].some(text => text.startsWith(stored));
    });
  } else {
    keptRecords = records;
  }

  writeTurnData(keptRecords.concat([record]));
}

// ---------------------------------------------------------------------------
// Retry chain
// ---------------------------------------------------------------------------

function rememberPendingRetries(record) {
  const prior = Array.isArray(record.retries) ? record.retries : [];
  const snapshot = {
    timestamp: record.timestamp,
    pacing: record.pacing,
    estimate: record.estimate,
    text: String(record.responseText || '').slice(0, WTG_RETRY_TEXT_CAP)
  };
  state.wtgPendingRetries = {
    count: record.actionCount,
    list: prior.concat([snapshot]).slice(-WTG_MAX_RETRIES_PER_RECORD),
    // The regenerated turn runs no input hook, so the action's own identity
    // would otherwise be lost and the record would land as a bare "continue".
    actionText: String(record.actionText || ''),
    actionType: String(record.actionType || '')
  };
}

function takePendingRetries(actionCount) {
  const pending = state.wtgPendingRetries;
  if (!pending || actionCount === null || pending.count !== actionCount) return [];
  delete state.wtgPendingRetries;
  return normalizeRetryList(pending.list);
}

/**
 * Finds which attempt of the newest record's action the host actually kept.
 * Flipping between retries runs no hook, so text is the only witness.
 */
function resolveKeptRetry(record, historyItems) {
  if (!record || !Array.isArray(record.retries) || record.retries.length === 0) return null;
  const items = Array.isArray(historyItems) ? historyItems : [];
  const lastText = normalizeActionText(items[items.length - 1] && items[items.length - 1].text);
  if (!lastText) return null;
  if (storedResponseMatchesHistory(
    normalizeActionText(record.responseText), Boolean(record.truncated), lastText
  )) return null;

  const matches = record.retries.filter(entry => entry.text && lastText.startsWith(entry.text));
  if (matches.length > 1) state.wtgRetryAmbiguous = true;
  return matches.length > 0 ? matches[matches.length - 1] : null;
}

// ---------------------------------------------------------------------------
// Pruning and branch archive
// ---------------------------------------------------------------------------

/**
 * Prunes by the host's action count: records above the committed position
 * belong to a discarded branch (a rewind) or are the response being
 * regenerated (a retry). A lone drop at the pending action is a retry and its
 * chain rides forward; anything else is archived as a restorable branch.
 */
function pruneTurnDataByActionCount(turnData) {
  const result = {records: turnData, changed: false, dropped: 0, retry: false};
  const currentCount = hostActionCount();
  if (currentCount === null || currentCount <= 0) return result;

  const cutoff = currentCount - 1;
  const droppedRecords = turnData.filter(record => record.actionCount !== null && record.actionCount > cutoff);
  const keptRecords = turnData.filter(record => record.actionCount === null || record.actionCount <= cutoff);
  if (droppedRecords.length === 0) return result;

  const isRetry = droppedRecords.length === 1 && droppedRecords[0].actionCount === currentCount;
  if (isRetry) rememberPendingRetries(droppedRecords[0]);
  else saveAltBranch(cutoff, droppedRecords);

  writeTurnData(keptRecords);
  return {records: keptRecords, changed: true, dropped: droppedRecords.length, retry: isRetry};
}


/**
 * The compact form an archived branch keeps: enough to recognise the branch by
 * text and to restore it, not a second copy of the turn log.
 */
function toLedgerRecord(record) {
  const text = String(record.responseText || '');
  return {
    actionCount: record.actionCount,
    actionType: record.actionType,
    timestamp: record.timestamp,
    pacing: record.pacing,
    estimate: record.estimate,
    retries: normalizeRetryList(record.retries),
    responseText: text.slice(0, WTG_BRANCH_TEXT_CAP),
    truncated: Boolean(record.truncated) || text.length > WTG_BRANCH_TEXT_CAP
  };
}

function saveAltBranch(cutoff, dropped) {
  const records = dropped.slice(-WTG_MAX_BRANCH_RECORDS).map(toLedgerRecord);
  if (records.length === 0) return;
  const branches = (Array.isArray(state.wtgAltBranches) ? state.wtgAltBranches : []).filter(
    branch => !(branch.cutoff === cutoff && branch.records[0] &&
      branch.records[0].actionCount === records[0].actionCount)
  );
  state.wtgAltBranches = [{cutoff, records}].concat(branches).slice(0, WTG_MAX_ALT_BRANCHES);
}

function branchMatchesHistory(records, committedCount, historyItems) {
  const items = Array.isArray(historyItems) ? historyItems : [];
  return records.every(record => {
    const item = items[items.length - (committedCount - record.actionCount) - 1];
    if (!item) return false;
    return storedResponseMatchesHistory(
      normalizeActionText(record.responseText),
      Boolean(record.truncated),
      normalizeActionText(item.text)
    );
  });
}

function findRestorableBranch(committedCount, maxLoggedCount) {
  const branches = Array.isArray(state.wtgAltBranches) ? state.wtgAltBranches : [];
  for (const branch of branches) {
    const candidates = branch.records.filter(record => (
      record.actionCount > maxLoggedCount && record.actionCount <= committedCount
    ));
    if (candidates.length === 0) continue;
    if (maxLoggedCount >= 0 && candidates[0].actionCount !== maxLoggedCount + 1) continue;
    if (!branchMatchesHistory(candidates, committedCount, hostHistory())) continue;
    return candidates;
  }
  return null;
}

function restoreAltBranch(turnData, committedCount) {
  const maxLoggedCount = turnData.reduce((acc, record) => (
    record.actionCount !== null && record.actionCount > acc ? record.actionCount : acc
  ), -1);
  const records = findRestorableBranch(committedCount, maxLoggedCount);
  if (!records) return {records: turnData, restored: 0};

  const kept = turnData.filter(record => record.actionCount === null || record.actionCount <= maxLoggedCount);
  const merged = kept.concat(records.map(record => makeRecord(record)));
  writeTurnData(merged);
  state.wtgAltBranches = (state.wtgAltBranches || []).filter(
    branch => !(branch.records[0] && records[0] && branch.records[0].actionCount === records[0].actionCount)
  );
  return {records: merged, restored: records.length};
}

/**
 * Seeds anchor records for actions this log never saw: a mid-adventure install,
 * or a log whose front was evicted by the record cap. Timestamps are
 * interpolated backwards from the current clock at the baseline rate.
 */
function backfillTurnLogFromHistory(turnData, historyItems) {
  if (state.wtgClockUnverified) return {records: turnData, seeded: 0};
  if (turnData.length > 0) return {records: turnData, seeded: 0};
  const items = Array.isArray(historyItems) ? historyItems : [];
  const committedCount = committedCountOf(hostInfo());
  if (committedCount === null || items.length === 0 || committedCount <= 0) {
    return {records: turnData, seeded: 0};
  }
  // Seeding is for a story already in progress; during the opening window the
  // empty log is the signal the opening clock re-rolls on.
  if (isOpeningWindow()) return {records: turnData, seeded: 0};

  const cpm = getCharsPerMinute();
  let seconds = turnTimeToApproxSeconds(normalizeTurnTimeSign(state.turnTime));
  const seeded = [];
  for (let offset = 0; offset < WTG_MAX_BACKFILL_RECORDS; offset++) {
    const item = items[items.length - 1 - offset];
    const count = committedCount - offset;
    if (!item || count <= 0 || seconds <= 0) break;
    seeded.unshift(makeRecord({
      actionCount: count,
      actionType: String(item.type || 'continue'),
      timestamp: formatTurnTime(secondsToTurnTime(seconds))
    }));
    seconds -= Math.max(1, Math.round(String(item.text || '').length / cpm * 60));
  }
  if (seeded.length === 0) return {records: turnData, seeded: 0};
  writeTurnData(seeded);
  state.wtgBackfilled = true;
  return {records: seeded, seeded: seeded.length};
}

/**
 * Refreshes record texts from the host history, which is the source of truth
 * after the player edits an entry.
 */
function freshenTurnLog(turnData, historyItems) {
  const committed = committedCountOf(hostInfo());
  const items = Array.isArray(historyItems) ? historyItems : [];
  if (committed === null || items.length === 0 || turnData.length === 0) return turnData;

  let changed = false;
  for (const record of turnData) {
    if (record.actionCount === null) continue;
    const item = items[items.length - (committed - record.actionCount) - 1];
    if (!item) continue;
    const type = String(item.type || '').toLowerCase();
    if (type === 'do' || type === 'say' || type === 'story') continue;
    const hostText = normalizeActionText(item.text);
    if (!hostText) continue;
    if (storedResponseMatchesHistory(
      normalizeActionText(record.responseText), Boolean(record.truncated), hostText
    )) continue;
    const bounded = boundStoredText(hostText);
    record.responseText = bounded.text;
    record.truncated = bounded.truncated;
    changed = true;
  }
  if (changed) writeTurnData(turnData);
  return turnData;
}

// ---------------------------------------------------------------------------
// Evidence recovery
// ---------------------------------------------------------------------------

function getLastTimestampFromWTGData(records = getTurnData()) {
  for (let i = records.length - 1; i >= 0; i--) {
    const timestamp = records[i].timestamp;
    if (timestamp && timestamp.match(/-?\d+y\d+m\d+d\d+h\d+n\d+s/)) return parseTurnTime(timestamp);
  }
  return null;
}

function cleanupWTGDataCardByTimestamp(currentTT, records = getTurnData()) {
  if (state.wtgClockUnverified || records.length === 0) return;
  const keptRecords = records.filter(record => {
    const entryTT = parseTurnTime(record.timestamp);
    return entryTT && compareTurnTime(entryTT, currentTT) <= 0;
  });
  if (keptRecords.length !== records.length) writeTurnData(keptRecords);
}

function cleanupStoryCardsByTimestamp(currentDate, currentTime) {
  if (state.wtgClockUnverified) return;
  const currentDateTime = parseDateTime(currentDate, currentTime);
  if (!currentDateTime) return;

  const cards = hostStoryCards();
  for (let i = cards.length - 1; i >= 0 && i >= cards.length - WTG_MAX_STORYCARDS_TO_PROCESS; i--) {
    const card = cards[i];
    if (isWTGInternalCard(card) || !card.entry) continue;
    const cardTimestamp = getCardTimestamp(card);
    if (!cardTimestamp) continue;
    const separatorIndex = cardTimestamp.indexOf(' ');
    const cardDateTime = parseDateTime(cardTimestamp.slice(0, separatorIndex), cardTimestamp.slice(separatorIndex + 1));
    if (!cardDateTime) continue;
    if (cardDateTime > currentDateTime) {
      card.entry = card.entry.replace(WTG_STORYCARD_TIMESTAMP_REMOVE_REGEX, '').trimEnd();
    }
  }
}

function getMaxCardStamp() {
  let best = null;
  const cards = hostStoryCards();
  const scanCount = Math.min(cards.length, WTG_MAX_STORYCARDS_TO_PROCESS);
  for (let i = 0; i < scanCount; i++) {
    const card = cards[i];
    if (!card.entry || isWTGInternalCard(card)) continue;
    const match = card.entry.match(WTG_STORYCARD_TIMESTAMP_REGEX);
    if (!match) continue;
    const dt = parseDateTime(match[2], match[3]);
    if (dt && (!best || dt > best.dt)) best = {date: match[2], time: match[3], dt};
  }
  return best;
}

/**
 * Raises the clock to the newest card stamp. Only ever raises, and refuses
 * while the clock is unverified (stamps may describe a discarded future). The
 * baseline is the live turn time, not the displayed clock: mid-hook the
 * display can still show the pre-prune future.
 */
function applyCardStampFloor() {
  if (state.wtgClockUnverified) return false;
  const stamp = getMaxCardStamp();
  if (!stamp) return false;

  const parsedStampDate = normalizeDateInput(stamp.date);
  const normalizedTime = normalizeTime(stamp.time);
  if (parsedStampDate.error || !normalizedTime) return false;

  const base = computeCurrent(state.startingDate, state.startingTime, state.turnTime);
  const currentDT = parseDateTime(base.currentDate, base.currentTime);
  if (currentDT && stamp.dt <= currentDT) return false;

  state.turnTime = getDateDiff(state.startingDate, state.startingTime, parsedStampDate.date, normalizedTime);
  state.currentDate = parsedStampDate.date;
  state.currentTime = normalizedTime;
  state.changed = true;
  return true;
}

/**
 * Re-establishes the clock from surviving evidence after a rewind landed
 * before the whole tracked span:
 *   1. surviving turn-log anchor (newest timestamp),
 *   2. most recent date/time mention in retained history,
 *   3. newest card stamp (floor: only raises time).
 */
function recoverUnverifiedClock(records = getTurnData()) {
  if (!state.wtgClockUnverified) return false;

  const anchorTT = getLastTimestampFromWTGData(records);
  if (anchorTT) {
    state.turnTime = anchorTT;
    refreshDisplayClock();
    delete state.wtgClockUnverified;
    state.changed = true;
    return true;
  }

  // Mentions before the starting date are flashbacks, not scene time: a
  // negative turn time would clear the flag and let cleanup destroy evidence.
  const histDate = getCurrentDateFromHistory('', true);
  const histTime = getCurrentTimeFromHistory('', true);
  if (histDate) {
    const parsedDate = normalizeDateInput(histDate);
    const normalizedTime = histTime ? normalizeTime(histTime) : state.startingTime;
    if (!parsedDate.error && normalizedTime && parseClockTime(normalizedTime)) {
      const diff = getDateDiff(state.startingDate, state.startingTime, parsedDate.date, normalizedTime);
      if (getTurnTimeSign(diff) !== -1) {
        state.turnTime = diff;
        state.currentDate = parsedDate.date;
        state.currentTime = normalizedTime;
        delete state.wtgClockUnverified;
        state.changed = true;
        return true;
      }
    }
  }

  delete state.wtgClockUnverified;
  const floored = applyCardStampFloor();
  if (!floored) state.wtgClockUnverified = true;
  return floored;
}

function getLastTurnTime(historyItems) {
  let lastTT = Object.assign({}, ZERO_TURN_TIME);
  let found = false;
  const items = Array.isArray(historyItems) ? historyItems : [];
  for (let i = items.length - 1; i >= 0; i--) {
    const actionText = String(items[i] && items[i].text || '');
    const markerRegex = /\[\[(-?\d+y\d+m\d+d\d+h\d+n\d+s)\]\]/g;
    let match;
    let lastMatch = null;
    while ((match = markerRegex.exec(actionText)) !== null) lastMatch = match;
    if (lastMatch) {
      lastTT = parseTurnTime(lastMatch[1]);
      found = true;
      break;
    }
  }
  return {lastTT, found};
}

// ---------------------------------------------------------------------------
// Date/time mentions in text (used by [reset] and clock recovery)
// ---------------------------------------------------------------------------

function scoreTemporalMention(text, startIndex, rawLength) {
  const start = Math.max(0, startIndex - 48);
  const end = Math.min(String(text || '').length, startIndex + rawLength + 48);
  const nearby = String(text || '').slice(start, end);
  return (WTG_PRESENT_TIME_HINT_REGEX.test(nearby) ? 1000000 : 0) + startIndex;
}

function pickPreferredTemporalMatch(candidates) {
  if (!candidates || candidates.length === 0) return null;
  candidates.sort((a, b) => (b.score - a.score) || (b.index - a.index));
  return candidates[0].value;
}

function buildNarrativeDate(month, day, year) {
  const fullYear = year < 100 ? year + 2000 : year;
  if (!isValidDate(month, day, fullYear)) return null;
  return `${String(month).padStart(2, '0')}/${String(day).padStart(2, '0')}/${fullYear}`;
}

function collectDateMentions(text) {
  const source = String(text || '');
  if (!source) return [];

  const candidates = [];
  const numericDateRegex = /\d{1,2}[\/.-]\d{1,2}[\/.-]\d{2,6}/g;
  let match;
  while ((match = numericDateRegex.exec(source)) !== null) {
    const raw = match[0];
    const start = match.index;
    const end = start + raw.length;
    const prev = start > 0 ? source[start - 1] : '';
    const next = end < source.length ? source[end] : '';
    if (/[A-Za-z0-9]/.test(prev) || /[A-Za-z]/.test(next)) continue;
    const parsed = normalizeDateInput(raw.replace(/[.-]/g, '/'));
    if (!parsed.error) {
      candidates.push({value: parsed.date, index: start, score: scoreTemporalMention(source, start, raw.length)});
    }
  }

  const monthFirstRegex = new RegExp(`\\b(${WTG_MONTH_NAME_PATTERN})\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,\\s*|\\s+)(\\d{1,6})\\b`, 'gi');
  while ((match = monthFirstRegex.exec(source)) !== null) {
    const normalized = buildNarrativeDate(WTG_MONTH_NAME_TO_NUMBER.get(match[1].toLowerCase()),
      parseInt(match[2], 10), parseInt(match[3], 10));
    if (normalized) {
      candidates.push({value: normalized, index: match.index, score: scoreTemporalMention(source, match.index, match[0].length)});
    }
  }

  const dayFirstRegex = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(${WTG_MONTH_NAME_PATTERN})(?:,\\s*|\\s+)(\\d{1,6})\\b`, 'gi');
  while ((match = dayFirstRegex.exec(source)) !== null) {
    const normalized = buildNarrativeDate(WTG_MONTH_NAME_TO_NUMBER.get(match[2].toLowerCase()),
      parseInt(match[1], 10), parseInt(match[3], 10));
    if (normalized) {
      candidates.push({value: normalized, index: match.index, score: scoreTemporalMention(source, match.index, match[0].length)});
    }
  }

  return candidates;
}

function collectTimeMentions(text) {
  const source = String(text || '');
  if (!source) return [];
  const descriptiveAlt = getDescriptiveTimeAlternation();
  const timeRegex = new RegExp(
    `(\\d{1,2}(?::\\d{2})?\\s*(?:AM|PM|a\\.m\\.|p\\.m\\.))|(\\d{1,2}:\\d{2})|\\b(${descriptiveAlt})\\b`,
    'gi'
  );
  const candidates = [];
  const currentIsPrecise = state.currentTime && /\d{1,2}:\d{2} [AP]M/.test(state.currentTime);
  let match;
  while ((match = timeRegex.exec(source)) !== null) {
    const raw = match[0].trim();
    if (descriptiveMap.has(raw.toLowerCase()) && currentIsPrecise) continue;
    const normalized = normalizeTime(raw);
    if (normalized) {
      candidates.push({value: normalized, index: match.index, score: scoreTemporalMention(source, match.index, match[0].length)});
    }
  }
  return candidates;
}

function getCurrentDateFromHistory(currentOutput = '', useHistory = false) {
  const direct = pickPreferredTemporalMatch(collectDateMentions(currentOutput));
  if (direct) return direct;
  if (useHistory) {
    const items = hostHistory();
    for (let i = items.length - 1; i >= 0; i--) {
      const found = pickPreferredTemporalMatch(collectDateMentions(items[i] && items[i].text));
      if (found) return found;
    }
  }
  return null;
}

function getCurrentTimeFromHistory(currentOutput = '', useHistory = false) {
  const direct = pickPreferredTemporalMatch(collectTimeMentions(currentOutput));
  if (direct) return direct;
  if (useHistory) {
    const items = hostHistory();
    for (let i = items.length - 1; i >= 0; i--) {
      const found = pickPreferredTemporalMatch(collectTimeMentions(items[i] && items[i].text));
      if (found) return found;
    }
  }
  return null;
}

// ============================================================================
// 8. CLOCK STATE
// ============================================================================

function hasExplicitClockInitializationMarker() {
  const dataCard = hostStoryCards().find(card => card.title === 'WTG Data');
  return hasSettimeMarker(dataCard && dataCard.entry);
}

function hasSettimeBeenInitialized() {
  if (state.settimeInitialized) return true;
  if (state.startingDate && state.startingTime && state.startingTime !== 'Unknown' &&
    /\d/.test(state.startingTime)) {
    state.settimeInitialized = true;
    return true;
  }
  if (hasExplicitClockInitializationMarker()) {
    state.settimeInitialized = true;
    return true;
  }
  return false;
}

function markSettimeAsInitialized() {
  state.settimeInitialized = true;
  const dataCard = getWTGDataCard();
  if (dataCard) {
    if (!dataCard.entry) dataCard.entry = '[SETTIME_INITIALIZED]';
    else if (!dataCard.entry.includes('[SETTIME_INITIALIZED]')) {
      dataCard.entry = '[SETTIME_INITIALIZED]\n' + dataCard.entry;
    }
  }
  getWTGSettingsCard();
}

function recoverClockStateFromDateTimeCard() {
  const dateTimeCard = hostStoryCards().find(card => card.title === 'Current Date and Time');
  if (!dateTimeCard || !dateTimeCard.entry) return false;

  const startingDateMatch = dateTimeCard.entry.match(/^\s*Starting date:\s*(.+)\s*$/im);
  const startingTimeMatch = dateTimeCard.entry.match(/^\s*Starting time:\s*(.+)\s*$/im);
  const turnTimeMatch = dateTimeCard.entry.match(/^\s*Turn time:\s*(-?\d+y\d+m\d+d\d+h\d+n\d+s)\s*$/im);
  if (!startingDateMatch || !startingTimeMatch || !turnTimeMatch) return false;

  const parsedDate = normalizeDateInput(startingDateMatch[1]);
  const normalizedTime = normalizeTime(startingTimeMatch[1]);
  const parsedTurnTime = parseTurnTime(turnTimeMatch[1]);
  if (parsedDate.error || !normalizedTime || !parsedTurnTime) return false;

  state.startingDate = parsedDate.date;
  state.startingTime = normalizedTime;
  state.turnTime = parsedTurnTime;
  refreshDisplayClock();
  state.settimeInitialized = true;
  return true;
}

function ensureClockStateInitialized() {
  const existingDateTimeCard = hostStoryCards().find(card => card.title === 'Current Date and Time');
  if (existingDateTimeCard) existingDateTimeCard.type = 'System';

  // The scene config card must be read before any default clock is established.
  applySceneConfigCard();

  const parsedStartDate = state.startingDate ? normalizeDateInput(state.startingDate) : {error: true};
  const validStartTime = state.startingTime && parseClockTime(state.startingTime);

  if (parsedStartDate.error || !validStartTime) {
    if (recoverClockStateFromDateTimeCard()) return;
    state.startingDate = rollSceneStartDate();
    state.wtgSceneStartDate = state.startingDate;
    state.startingTime = getSceneDefaultStartTime();
    state.turnTime = Object.assign({}, ZERO_TURN_TIME);
    state.settimeInitialized = true;
  } else {
    state.startingDate = parsedStartDate.date;
    state.startingTime = validStartTime.display;
    state.turnTime = normalizeTurnTimeSign(state.turnTime);
  }

  refreshDisplayClock();
}

/**
 * The opening window: nothing has happened yet. One definition for the AI
 * command guard, the estimate skip, the player declaration skip, the opening
 * clock re-roll and the anchor seeding gate (P1-2: /new had three different
 * thresholds for this).
 */
function isOpeningWindow() {
  if (state.wtgBackfilled) return false;
  if (getActionCount() > WTG_MAX_OPENING_ACTIONS) return false;
  return !hasTurnTimeMagnitude(normalizeTurnTimeSign(state.turnTime));
}

/**
 * Re-rolls the opening clock while the scene has not started. An explicit
 * Starting Time or an explicit settime makes the opening deterministic, so
 * there is nothing to re-roll.
 */
function refreshOpeningClockForRetry(turnData = getTurnData()) {
  applySceneConfigCard();
  if (state.wtgSceneStartTime) return false;
  if (hasExplicitClockInitializationMarker()) return false;
  if (!isOpeningWindow()) return false;

  // Only when nothing has been committed beyond the generation in flight: a
  // committed opening turn must not have its clock re-rolled under it.
  const currentCount = hostActionCount();
  const onlyPending = turnData.every(record => record.actionCount === null || record.actionCount === currentCount);
  if (!onlyPending) return false;

  state.startingDate = rollSceneStartDate();
  state.wtgSceneStartDate = state.startingDate;
  state.startingTime = getSceneDefaultStartTime();
  state.turnTime = Object.assign({}, ZERO_TURN_TIME);
  refreshDisplayClock();
  state.settimeInitialized = true;
  delete state.wtgClockUnverified;
  state.changed = true;
  return true;
}

// ---------------------------------------------------------------------------
// Pending player input
// ---------------------------------------------------------------------------

function rememberPendingPlayerInput(text) {
  const normalizedText = normalizeActionText(text);
  if (!normalizedText) return;
  state.wtgPendingPlayerInputText = normalizedText;
  state.wtgPendingPlayerInputRaw = String(text || '');
  state.wtgPendingPlayerInputType = getHostActionType('do');
  state.wtgPendingPlayerInputNeedsTiming = true;
}

function clearPendingPlayerInput() {
  delete state.wtgPendingPlayerInputText;
  delete state.wtgPendingPlayerInputRaw;
  delete state.wtgPendingPlayerInputType;
  delete state.wtgPendingPlayerInputNeedsTiming;
}

function hasPendingPlayerInput() {
  return Boolean(state.wtgPendingPlayerInputText);
}

function hasFreshPendingPlayerInput() {
  return Boolean(state.wtgPendingPlayerInputText && state.wtgPendingPlayerInputNeedsTiming);
}

// ============================================================================
// 9. LEDGER (S5)
// ============================================================================
// Every mover appends one entry. The ledger is what makes a displacement
// attributable: the debug card renders it, and the turn record's pacing line
// is built from it, so no jump is ever unattributed.

function pushLedgerEntry(entry) {
  const ledger = Array.isArray(state.wtgLedger) ? state.wtgLedger : [];
  ledger.push({
    at: Number.isInteger(entry.at) ? entry.at : hostActionCount(),
    source: String(entry.source || 'unknown'),
    minutes: Math.round(Number(entry.minutes) || 0),
    reason: String(entry.reason || ''),
    from: String(entry.from || ''),
    to: String(entry.to || ''),
    clamped: Boolean(entry.clamped)
  });
  state.wtgLedger = ledger.slice(-WTG_MAX_LEDGER_ENTRIES);
}

function ledgerEntriesFor(atCount) {
  const ledger = Array.isArray(state.wtgLedger) ? state.wtgLedger : [];
  if (!Number.isInteger(atCount)) return ledger.slice();
  return ledger.filter(entry => entry.at === atCount);
}

function renderLedgerLines(atCount) {
  return ledgerEntriesFor(atCount).map(entry => {
    const sign = entry.minutes >= 0 ? '+' : '';
    return entry.source + ' ' + sign + entry.minutes + ' min' + (entry.clamped ? ' (envelope)' : '');
  });
}

// ============================================================================
// 10. CLOCK APPLICATION (S6)
// ============================================================================
// applyClockAdd is the ONLY function that moves the clock. Commands, player
// declarations, the narrative pipeline and the character baseline all go
// through it, so every displacement has one code path, one envelope and one
// ledger entry. The /new code had three independent movers and two of them
// unlogged.

/**
 * Per-turn budget: the outer envelope (30 days) applies to the sum of this
 * turn's displacements, not to each one separately.
 */
function turnBudget() {
  const count = hostActionCount();
  if (!state.wtgTurnBudget || state.wtgTurnBudget.at !== count) {
    state.wtgTurnBudget = {at: count, used: 0};
  }
  return state.wtgTurnBudget;
}

/**
 * Applies a duration to the clock and records it.
 * @param {Object} add - {years?, months?, days?, hours?, minutes?, seconds?}
 * @param {Object} meta - {source, reason, bypassEnvelope}
 * @returns {{applied:number, clamped:boolean, exhausted:boolean}}
 */
function applyClockAdd(add, meta = {}) {
  const before = clockString();
  const normalized = normalizeTurnTimeSign(Object.assign({sign: 1}, add || {}));
  const wantedMinutes = Math.round(turnTimeToApproxSeconds(normalized) / 60);
  const budget = turnBudget();
  // The envelope bounds what the system infers or the model improvises. An
  // explicit player command is the highest clock authority and is taken at
  // face value: [advance 60 days] must move 60 days, not 30.
  const remaining = meta.bypassEnvelope === true
    ? Infinity
    : WTG_MAX_TURN_MINUTES - budget.used;

  if (wantedMinutes <= 0) return {applied: 0, clamped: false, exhausted: false};
  if (remaining <= 0) return {applied: 0, clamped: true, exhausted: true};

  let effective = normalized;
  let appliedMinutes = wantedMinutes;
  let clamped = false;
  if (wantedMinutes > remaining) {
    appliedMinutes = remaining;
    clamped = true;
    effective = {sign: 1, minutes: remaining};
  }

  const current = computeCurrent(
    state.startingDate || getSceneStartDate(),
    state.startingTime || 'Unknown',
    state.turnTime
  );

  // Calendar path when the displacement names months/years/days (month-end
  // clamping lives there); the vector path otherwise, because it is exact and
  // drift-free for hour/minute steps.
  let advanced = null;
  if (effective.years || effective.months || effective.days) {
    advanced = advanceDateTimeValue(current.currentDate, current.currentTime, effective);
  }

  if (advanced) {
    state.currentDate = advanced.date;
    state.currentTime = advanced.time;
    state.turnTime = getDateDiff(state.startingDate, state.startingTime, state.currentDate, state.currentTime);
  } else {
    state.turnTime = addToTurnTime(state.turnTime, effective);
    refreshDisplayClock();
  }

  // An envelope-exempt move is taken at face value and must not eat the budget
  // that bounds what the system infers for the rest of the turn: a 60-day
  // player command or a three-month calendar span would otherwise silence
  // every later move in the same turn.
  if (meta.bypassEnvelope !== true) budget.used += appliedMinutes;
  pushLedgerEntry({
    at: budget.at,
    source: meta.source || 'unknown',
    minutes: appliedMinutes,
    reason: meta.reason || '',
    from: before,
    to: clockString(),
    clamped
  });
  state.changed = true;
  return {applied: appliedMinutes, clamped, exhausted: false};
}

// ============================================================================
// 11. NARRATIVE TIME PIPELINE (S0-S4)
// ============================================================================
// One scan, one contextualization, one resolution rule, one decision. The
// tables below only DECODE words into numbers; the decision uses clock distance
// plus non-semantic signals (who wrote it, where it sits, quotation, a crossing
// marker). There is no vocabulary of "arrival verbs" or "idiom exceptions",
// because such a list only grows and never becomes correct.

const WTG_NT_UNITS = {
  minutes: 1, minute: 1, mins: 1, min: 1,
  hours: 60, hour: 60, hrs: 60, hr: 60,
  days: 1440, day: 1440,
  weeks: 10080, week: 10080
};

// A month or a year has no fixed minute count, so a span that names one keeps
// a calendar add and is only approximated for the comparison in S3.
const WTG_NT_CALENDAR_UNITS = {
  months: 'months', month: 'months',
  years: 'years', year: 'years'
};

// Interval-to-destination phrases: a closed preposition set crossed with the
// day-part table. "until noon" aims at the start of noon, "through the night"
// at the end of the night. The prepositions are the only new vocabulary; the
// destinations all come from WTG_PHASE_DEFS.
const WTG_NT_INTERVAL_PREPOSITIONS = {
  until: 'start', till: 'start', by: 'start', into: 'start', past: 'start',
  through: 'end', all: 'end'
};
const WTG_NT_INTERVAL_PREPOSITIONS_SOURCE = Object.keys(WTG_NT_INTERVAL_PREPOSITIONS).join('|');
// A phase right after one of these words is a landing point even in a later
// sentence. "at" is added here; the rest are the interval prepositions above.
const WTG_NT_PHASE_TARGET_RE = new RegExp('\\b(?:at|' + WTG_NT_INTERVAL_PREPOSITIONS_SOURCE + ')\\s+(?:the\\s+)?$', 'i');
// Span words that are not day parts, and the parts whose real-world span is
// longer than their table slot: "all day" runs from morning to evening, and
// "through the night" ends at dawn, not at the next boundary.
const WTG_NT_INTERVAL_SPANS = {
  day: {start: 'morning', end: 'evening'},
  night: {start: 'night', end: 'dawn'},
  'late night': {start: 'night', end: 'dawn'}
};
const WTG_NT_INTERVAL_PARTS_SOURCE = WTG_PHASE_WORDS + '|day';

const WTG_NT_AMOUNTS = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5,
  six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
  half: 0.5, quarter: 0.25, couple: 2, few: 3, several: 4
};

// "forty-five", "twenty five": without this the scan matches the trailing
// ones-word alone, a silent 9x under-count (P0-3).
const WTG_NT_COMPOUND_TENS = '(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:[-\\s](?:one|two|three|four|five|six|seven|eight|nine))?';
const WTG_NT_AMOUNT_SOURCE = `(?:\\d+(?:\\.\\d+)?|${WTG_NT_COMPOUND_TENS}|half|quarter|couple|few|several|a|an|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)`;
const WTG_NT_UNIT_SOURCE = 'minutes|minute|mins|min|hours|hour|hrs|hr|days|day|weeks|week|months|month|years|year';
const WTG_NT_CROSSING_RE = /\b(?:next|tomorrow|following)\b/i;

// Forward-transition markers: a calendar span (month / year) pays only when one
// of these carries it. "until noon" is not this - it starts from now.
const WTG_NT_TRANSITION_BEFORE = /\b(?:after|following)\s+(?:(?:about|around|almost|nearly|over|under|more\s+than|less\s+than|some)\s+)*$/i;
const WTG_NT_TRANSITION_AFTER = /^\s*(?:(?:have|has|had)\s+)?(?:later|on|passed|passes|pass|elapsed|went\s+by|go\s+by)\b/i;

/**
 * Days from the current weekday to the named one. Weeks run Monday to Sunday;
 * "next" means the same weekday in the following week, so it never resolves to
 * today. The current weekday comes from getDayOfWeek(), which already honours
 * the scene's weekday anchor, so a fictional calendar stays consistent.
 */
function weekdayOffsetFrom(currentWeekdayName, weekdayName, modifier) {
  const target = resolveDayOfWeek(weekdayName);
  const current = resolveDayOfWeek(currentWeekdayName);
  if (target < 0 || current < 0) return null;
  const targetIndex = (target + 6) % 7;
  const currentIndex = (current + 6) % 7;
  let delta = (targetIndex - currentIndex + 7) % 7;
  if (modifier === 'next' && delta === 0) delta = 7;
  return delta;
}

/** Decodes an amount word/number, including compound tens and fractions. */
function ntParseAmount(text) {
  const normalized = String(text || '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (!normalized) return null;
  if (/^\d+(?:\.\d+)?$/.test(normalized)) return parseFloat(normalized);
  if (Object.prototype.hasOwnProperty.call(WTG_NT_AMOUNTS, normalized)) return WTG_NT_AMOUNTS[normalized];
  const compound = normalized.match(
    /^(twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:[-\s](one|two|three|four|five|six|seven|eight|nine))?$/
  );
  if (compound) {
    return WTG_NT_AMOUNTS[compound[1]] + (compound[2] ? WTG_NT_AMOUNTS[compound[2]] : 0);
  }
  return null;
}

/**
 * Sentence split with absolute offsets. Candidate and quote positions are
 * measured against the raw string, so trimming must not shift a sentence start.
 */
function ntSplitSentences(text) {
  const raw = String(text || '');
  const out = [];
  const re = /[.!?]+(?:\s+|$)|(?:\n\s*\n)/g;
  let start = 0;
  let match;
  while ((match = re.exec(raw)) !== null) {
    const end = match.index + match[0].length;
    const piece = raw.slice(start, end);
    const trimmed = piece.trim();
    const leading = piece.match(/^\s*/)[0].length;
    if (trimmed) out.push({text: trimmed, index: start + leading});
    start = end;
  }
  const tailPiece = raw.slice(start);
  const tail = tailPiece.trim();
  const tailLeading = tailPiece.match(/^\s*/)[0].length;
  if (tail) out.push({text: tail, index: start + tailLeading});
  return out;
}

/** Quotation intervals, straight and typographic. */
function ntQuotedSpans(text) {
  const spans = [];
  const re = /"[^"]*"|\u201c[^\u201d]*\u201d/g;
  let match;
  while ((match = re.exec(String(text || ''))) !== null) {
    spans.push([match.index, match.index + match[0].length]);
  }
  return spans;
}

/**
 * S0 collect: every decidable time candidate in the text, with the structural
 * facts needed later (quotation, sentence position, crossing marker, exclusion
 * window). Collection never decides anything.
 */
function ntCollectCandidates(text, origin, currentWeekdayName) {
  const raw = String(text || '');
  const sentences = ntSplitSentences(raw);
  const quotedSpans = ntQuotedSpans(raw);
  const out = [];

  // Ordered longest-form-first so "two and a half hours" cannot be read as
  // "half hours" and "half an hour" cannot be read as "an hour". Each pattern
  // declares which group holds the amount and whether it carries the "+ a half"
  // fraction, because that information cannot be recovered from the match text
  // alone once the unit follows the fraction (P0-3).
  const spanPatterns = [
    // "two and a half hours", "a day and a half"
    {re: new RegExp(`\\b(${WTG_NT_AMOUNT_SOURCE})\\s+and\\s+a\\s+half\\s+(${WTG_NT_UNIT_SOURCE})\\b`, 'gi'),
      amountGroup: 1, unitGroup: 2, half: true},
    // "two hours and a half"
    {re: new RegExp(`\\b(${WTG_NT_AMOUNT_SOURCE})\\s+(${WTG_NT_UNIT_SOURCE})\\s+and\\s+a\\s+half\\b`, 'gi'),
      amountGroup: 1, unitGroup: 2, half: true},
    // "half an hour", "half hour"
    {re: new RegExp(`\\bhalf\\s+(?:an?\\s+)?(${WTG_NT_UNIT_SOURCE})\\b`, 'gi'),
      amountGroup: null, unitGroup: 1, half: false, fixedAmount: 0.5},
    // "a quarter of an hour", "an hour", "twenty minutes", "1.5 hours"
    {re: new RegExp(`\\b(${WTG_NT_AMOUNT_SOURCE})\\s+(?:of\\s+)?(?:an?\\s+)?(${WTG_NT_UNIT_SOURCE})\\b`, 'gi'),
      amountGroup: 1, unitGroup: 2, half: false}
  ];
  const phaseRegex = new RegExp(`\\b(?:(?:the\\s+)?(next|following|tomorrow)\\s+)?(${WTG_PHASE_WORDS})\\b`, 'gi');
  const intervalRegex = new RegExp(
    `\\b(${WTG_NT_INTERVAL_PREPOSITIONS_SOURCE})\\s+(?:the\\s+)?(${WTG_NT_INTERVAL_PARTS_SOURCE})\\b`, 'gi');
  // Two adverbs name a destination without a preposition.
  const intervalAdverbRegex = /\b(overnight|the\s+rest\s+of\s+the\s+(?:day|night))\b/gi;
  const clockRegex = /\b(\d{1,2}):(\d{2})\s*(AM|PM)\b/gi;
  // A whole-day jump. "tomorrow morning" belongs to the phase path, so a day
  // part right after "tomorrow" disqualifies the bare form.
  const dayJumpRegex = new RegExp(
    '\\b(?:the\\s+)?(?:next|following)\\s+day\\b|\\btomorrow\\b(?!\\s+(?:' + WTG_PHASE_WORDS + ')\\b)', 'gi');
  const weekdayRegex = new RegExp(WTG_WEEKDAY_RE.source, 'gi');
  // What may stand in front of a rate denominator: a numerator span ("three
  // days a week") or a multiplier ("twice a week").
  const rateBefore = new RegExp(
    '(?:(?:\\d+|' + WTG_NT_AMOUNT_SOURCE + ')\\s+(?:' + WTG_NT_UNIT_SOURCE + ')|once|twice|thrice|times)\\s*$', 'i');

  function isQuoted(absoluteIndex) {
    return quotedSpans.some(span => absoluteIndex >= span[0] && absoluteIndex < span[1]);
  }

  function exclusionAt(lower, matchIndex, matchLength) {
    const window = sentenceScopedWindow(lower, matchIndex, matchLength);
    const match = window.match(WTG_SAY_DO_EXCLUSION_REGEX);
    // The marker itself travels with the candidate: a rejection that cannot say
    // which word vetoed it is not diagnosable.
    return match ? String(match[0]).toLowerCase() : null;
  }

  // A calendar span (months / years) is a passage only when a forward
  // transition carries it: "after forty years", "forty years later", "forty
  // years passed". "for forty years" / "has been ... for forty years" is a
  // state that was already true - backstory, not elapsed time - and is not
  // paid. Both markers are function words, not content verbs: persist /
  // continue / stand never need to be listed.
  function transitionAt(lower, matchIndex, matchLength) {
    const before = lower.slice(0, matchIndex);
    const after = lower.slice(matchIndex + matchLength);
    return WTG_NT_TRANSITION_BEFORE.test(before) || WTG_NT_TRANSITION_AFTER.test(after);
  }

  sentences.forEach(function (sentence, order) {
    const lower = sentence.text.toLowerCase();
    const sentenceCrossing = WTG_NT_CROSSING_RE.test(lower);
    const atOpening = order === 0;

    function add(rawMatch, matchIndex, extra) {
      const absolute = sentence.index + matchIndex;
      out.push(Object.assign({
        raw: rawMatch,
        index: absolute,
        origin: origin,
        sentenceIndex: order,
        atOpening: atOpening,
        crossing: sentenceCrossing,
        inQuote: isQuoted(absolute)
      }, extra));
    }

    for (const pattern of spanPatterns) {
      pattern.re.lastIndex = 0;
      let match;
      while ((match = pattern.re.exec(lower)) !== null) {
        const amount = pattern.fixedAmount != null
          ? pattern.fixedAmount
          : ntParseAmount(match[pattern.amountGroup]);
        if (amount === null) continue;
        const unit = String(match[pattern.unitGroup]).toLowerCase();
        const unitMinutes = WTG_NT_UNITS[unit];
        const calendarField = WTG_NT_CALENDAR_UNITS[unit];
        if (!unitMinutes && !calendarField) continue;
        const total = amount + (pattern.half ? 0.5 : 0);
        // The amount word and the text right before the match are kept for the
        // rate test: "three days a week" is only recognisable from them.
        const amountWord = pattern.fixedAmount != null
          ? 'half'
          : String(match[pattern.amountGroup] || '').toLowerCase();
        const preceding = lower.slice(Math.max(0, match.index - 24), match.index);
        if (calendarField) {
          // A calendar unit stays whole; a fraction of a month is not
          // expressible, so such a phrase is not collected at all.
          if (!Number.isInteger(total) || total <= 0) continue;
          const calendar = {};
          calendar[calendarField] = total;
          add(match[0], match.index, {
            type: 'span',
            calendar: calendar,
            minutes: Math.round(turnTimeToApproxSeconds(calendar) / 60),
            amountWord: amountWord,
            preceding: preceding,
            unit: unit,
            transition: transitionAt(lower, match.index, match[0].length),
            exclusionMarker: exclusionAt(lower, match.index, match[0].length)
          });
          continue;
        }
        add(match[0], match.index, {
          type: 'span',
          minutes: Math.round(total * unitMinutes),
          amountWord: amountWord,
          preceding: preceding,
          unit: unit,
          transition: transitionAt(lower, match.index, match[0].length),
          exclusionMarker: exclusionAt(lower, match.index, match[0].length)
        });
      }
    }

    let match;

    intervalRegex.lastIndex = 0;
    while ((match = intervalRegex.exec(lower)) !== null) {
      const preposition = match[1].toLowerCase();
      add(match[0], match.index, {
        type: 'interval',
        part: match[2].toLowerCase(),
        edge: WTG_NT_INTERVAL_PREPOSITIONS[preposition] || 'start',
        exclusionMarker: exclusionAt(lower, match.index, match[0].length)
      });
    }

    intervalAdverbRegex.lastIndex = 0;
    while ((match = intervalAdverbRegex.exec(lower)) !== null) {
      const phrase = match[1].toLowerCase().replace(/\s+/g, ' ');
      add(match[0], match.index, {
        type: 'interval',
        // "overnight" and "the rest of the night" name the night span, "the
        // rest of the day" the day span; all three are traversed spans.
        part: /night$/.test(phrase) ? 'night' : 'day',
        edge: 'end',
        exclusionMarker: exclusionAt(lower, match.index, match[0].length)
      });
    }

    phaseRegex.lastIndex = 0;
    while ((match = phaseRegex.exec(lower)) !== null) {
      add(match[0], match.index, {
        type: 'phase',
        phase: match[2].toLowerCase(),
        crossing: Boolean(match[1]),
        targeted: WTG_NT_PHASE_TARGET_RE.test(lower.slice(Math.max(0, match.index - 16), match.index)),
        exclusionMarker: exclusionAt(lower, match.index, match[0].length)
      });
    }

    clockRegex.lastIndex = 0;
    while ((match = clockRegex.exec(lower)) !== null) {
      let hour = parseInt(match[1], 10) % 12;
      if (/pm/i.test(match[3])) hour += 12;
      add(match[0], match.index, {
        type: 'clock',
        minutes: hour * 60 + parseInt(match[2], 10),
        // "tomorrow at 6:00 AM" names the day, so the wrap has no ceiling;
        // a bare reading does.
        forwardMarker: WTG_NT_CROSSING_RE.test(lower.slice(Math.max(0, match.index - 32), match.index)),
        exclusionMarker: exclusionAt(lower, match.index, match[0].length)
      });
    }

    dayJumpRegex.lastIndex = 0;
    while ((match = dayJumpRegex.exec(lower)) !== null) {
      add(match[0], match.index, {
        type: 'dayjump',
        exclusionMarker: exclusionAt(lower, match.index, match[0].length)
      });
    }

    weekdayRegex.lastIndex = 0;
    while ((match = weekdayRegex.exec(lower)) !== null) {
      add(match[0], match.index, {
        type: 'weekday',
        weekday: match[2].toLowerCase(),
        modifier: match[1].toLowerCase(),
        hasYou: /\byou\b/i.test(lower),
        exclusionMarker: exclusionAt(lower, match.index, match[0].length)
      });
    }
  });

  // A rate ("three days a week", "twice a week") is not a displacement: the
  // denominator sits right behind the numerator, and neither span is a length
  // of time the scene spent.
  for (const candidate of out) {
    if (candidate.type !== 'span' || !/^(?:a|an)$/.test(candidate.amountWord || '')) continue;
    if (!rateBefore.test(candidate.preceding || '')) continue;
    candidate.rate = true;
    const numerator = out
      .filter(other => other.type === 'span' && other !== candidate &&
        other.sentenceIndex === candidate.sentenceIndex &&
        other.index + other.raw.length <= candidate.index)
      .sort((a, b) => b.index - a.index)[0];
    if (numerator) numerator.rate = true;
  }

  for (const candidate of out) candidate.exclusionKind = ntExclusionKind(candidate.exclusionMarker);

  // "at dawn ... twenty minutes later" is one landing point, not two votes.
  // The span borrows the anchor's type so the decision compares the whole
  // passage, while the anchor itself is removed from the ballot.
  for (const candidate of out) {
    if (candidate.type !== 'span' || candidate.calendar || candidate.rate || !candidate.transition) continue;
    const anchor = out
      .filter(other => (other.type === 'phase' || other.type === 'clock') &&
        other.sentenceIndex === candidate.sentenceIndex &&
        other.index + other.raw.length <= candidate.index &&
        !other.inQuote && !ntIsVetoed(other))
      .sort((a, b) => b.index - a.index)[0];
    if (!anchor) continue;
    candidate.relativeTo = anchor;
    candidate.relativeRaw = anchor.raw;
    anchor.consumedBy = candidate;
  }

  // A named day does not pick the hour. It hands the hour to any phase or
  // clock reading in the same sentence or the next one, by setting dayOffset.
  function markNamedDay(sentenceIndexes, offset, source) {
    for (const candidate of out) {
      const near = sentenceIndexes.has(candidate.sentenceIndex) ||
        sentenceIndexes.has(candidate.sentenceIndex - 1);
      if (!near) continue;
      if (candidate.type !== 'phase' && candidate.type !== 'clock') continue;
      if (candidate.type === 'phase' && candidate.crossing) continue;
      if (offset > (Number(candidate.dayOffset) || 0)) {
        candidate.dayOffset = offset;
        candidate.dayQualified = true;
        candidate.daySource = source;
      }
    }
  }

  const dayJumpSentences = new Set(out
    .filter(candidate => candidate.type === 'dayjump' && candidate.origin === 'narration' &&
      !candidate.inQuote && !ntIsVetoed(candidate))
    .map(candidate => candidate.sentenceIndex));
  if (dayJumpSentences.size > 0) markNamedDay(dayJumpSentences, 1, 'dayjump');

  if (currentWeekdayName) {
    for (const candidate of out) {
      if (candidate.type !== 'weekday' || candidate.inQuote || ntIsVetoed(candidate)) continue;
      const offset = weekdayOffsetFrom(currentWeekdayName, candidate.weekday, candidate.modifier);
      if (offset === null) continue;
      candidate.dayOffset = offset;
      markNamedDay(new Set([candidate.sentenceIndex]), offset, candidate.raw);
      candidate.qualifiesOther = out.some(other => other.daySource === candidate.raw &&
        (other.type === 'phase' || other.type === 'clock'));
    }
  }

  // A day part consumed by an interval phrase is not also a bare phase: the
  // interval already names the destination, and judging both would read the
  // same words twice.
  const intervalSpans = out
    .filter(candidate => candidate.type === 'interval')
    .map(candidate => [candidate.index, candidate.index + candidate.raw.length]);
  const collected = out.filter(candidate => candidate.type !== 'phase' ||
    !intervalSpans.some(span => candidate.index >= span[0] && candidate.index < span[1]));

  // Overlapping matches from different span patterns describe the same words;
  // keep the longest at each start so a phrase is judged exactly once.
  const deduped = [];
  const sorted = collected.slice().sort((a, b) => (a.index - b.index) || (b.raw.length - a.raw.length));
  for (const candidate of sorted) {
    const duplicate = deduped.some(existing =>
      existing.type === candidate.type &&
      candidate.index < existing.index + existing.raw.length &&
      existing.index < candidate.index + candidate.raw.length
    );
    if (!duplicate) deduped.push(candidate);
  }
  return deduped.sort((a, b) => a.index - b.index);
}

/**
 * S1 contextualize: what kind of statement is this candidate?
 *   quoted      - inside quotation marks; punctuation, not a time claim
 *   memory      - inside a memory/hypothetical/intention window
 *   plan        - a phase word, clock reading, interval or day jump in the
 *                 player's own action (intent, not arrival)
 *   description - a bare phase with no crossing marker, no named day and not
 *                 at the opening; or a day jump that is not the scene's own
 *                 opening
 *   arrival     - a landing point the narration reached
 *   declared    - an explicit duration
 */
function ntDisposition(candidate) {
  if (candidate.inQuote) return 'quoted';
  // One veto gate for all five candidate types. A clock or a crossing phase
  // carries the same sentence markers as a span; checking them per type let
  // reported speech and hypotheticals slip straight through to arrival.
  if (ntIsVetoed(candidate)) return 'memory';
  if (candidate.type === 'span') return 'declared';
  if (candidate.type === 'phase') {
    if (candidate.origin === 'player') return 'plan';
    return (candidate.crossing || candidate.atOpening || candidate.dayQualified || candidate.targeted)
      ? 'arrival' : 'description';
  }
  if (candidate.type === 'interval') return candidate.origin === 'player' ? 'plan' : 'arrival';
  if (candidate.type === 'dayjump') {
    if (candidate.origin === 'player') return 'plan';
    return candidate.atOpening ? 'arrival' : 'description';
  }
  if (candidate.type === 'weekday') {
    if (candidate.origin === 'player') return 'plan';
    return (candidate.atOpening || candidate.hasYou) ? 'arrival' : 'description';
  }
  if (candidate.type === 'clock') return candidate.origin === 'player' ? 'plan' : 'arrival';
  return 'description';
}

/**
 * The span an interval phrase names, as {start, end} minutes-of-day where end
 * may run past midnight. A 'start' phrase aims at the named part's own anchor
 * and is a point; an 'end' phrase aims at the boundary that follows the part,
 * unless the part names a span longer than its table slot ("through the night"
 * ends at dawn) or is not a part at all ("all day" runs morning to evening).
 */
function ntIntervalSpan(candidate) {
  if (candidate.edge !== 'end') {
    const anchor = WTG_PHASE_DEFS[candidate.part];
    return anchor === undefined ? null : {start: anchor, end: anchor, point: true};
  }

  const override = WTG_NT_INTERVAL_SPANS[candidate.part];
  if (override) {
    const start = WTG_PHASE_DEFS[override.start];
    const end = WTG_PHASE_DEFS[override.end];
    if (start === undefined || end === undefined) return null;
    return {start: start, end: end <= start ? end + 1440 : end, point: false};
  }

  const anchor = WTG_PHASE_DEFS[candidate.part];
  if (anchor === undefined) return null;
  for (const bound of WTG_DAY_PART_BOUNDS) {
    if (bound.start > anchor) return {start: anchor, end: bound.start, point: false};
  }
  return {start: anchor, end: 1440, point: false};
}

/** The destination minute-of-day an interval phrase names, for the trace. */
function ntIntervalTargetMin(candidate) {
  const span = ntIntervalSpan(candidate);
  if (!span) return null;
  if (span.point) return span.start;
  return span.end > 1440 ? span.end - 1440 : span.end;
}

/**
 * S2 resolve: turn a disposition into minutes, using the clock's numeric
 * distance only. Phase and clock share one crossing rule (P0-2).
 */
function ntResolve(candidate, clockMin, disposition) {
  if (disposition === 'quoted') return {minutes: 0, reason: 'inside quotation'};
  if (disposition === 'memory') {
    const marker = candidate.exclusionMarker || '';
    const kind = WTG_NT_HYPOTHETICAL_MARKER.test(marker)
      ? 'estimate or hypothetical'
      : 'memory or reported speech';
    return {minutes: 0, reason: marker ? kind + ' (' + marker + ')' : kind};
  }
  if (disposition === 'plan') return {minutes: 0, reason: 'destination named in player action'};
  if (disposition === 'description') {
    if (candidate.type === 'dayjump') return {minutes: 0, reason: 'day jump outside the opening'};
    if (candidate.type === 'weekday') return {minutes: 0, reason: 'weekday outside arrival context'};
    return {minutes: 0, reason: 'bare phase outside opening'};
  }

  if (candidate.type === 'span') {
    if (candidate.rate) return {minutes: 0, reason: 'rate construction'};
    if (!(candidate.minutes > 0)) return {minutes: 0, reason: 'zero-length span'};
    if (candidate.relativeTo) {
      const anchor = candidate.relativeTo;
      const anchorResolved = ntResolve(anchor, clockMin, ntDisposition(anchor));
      if (!(anchorResolved.minutes > 0)) {
        return {minutes: 0, reason: 'relative span has no landing point'};
      }
      return {
        minutes: anchorResolved.minutes + candidate.minutes,
        typeOverride: anchor.type,
        reason: 'from ' + anchor.raw + ', then ' + candidate.raw
      };
    }
    if (candidate.calendar) {
      // A month/year span in narration needs a forward transition ("after
      // forty years", "forty years later", "forty years passed"). Without one
      // it states how long something has already held - backstory - and paying
      // it would move the clock by decades. A player's own text is an
      // authority and skips this test (payPlayerTimeDeclaration).
      if (candidate.origin === 'narration' && !candidate.transition) {
        return {minutes: 0, reason: 'calendar span describes a state'};
      }
      return {minutes: candidate.minutes, add: candidate.calendar, reason: 'declared calendar span', bypass: true};
    }
    const explicitPass = candidate.transition && /^(?:days?|weeks?)$/.test(candidate.unit || '');
    return {minutes: candidate.minutes, reason: 'declared span', bypass: explicitPass};
  }

  if (candidate.type === 'dayjump') {
    // The phrase names the day; the hour has to come from a day part or a clock
    // reading in the same text, and those candidates already carry the day
    // (see dayOffset in S0). Paying 1440 here would be a guess between "the
    // scene moved to tomorrow" and "something is scheduled for tomorrow".
    return {minutes: 0, reason: 'day jump names the day, not the hour'};
  }

  if (candidate.type === 'weekday') {
    // If this weekday already gave its day to a clock or phase reading, it has
    // done its job and must not pay a second time. Otherwise the scene moved
    // to that weekday at the current time of day.
    if (candidate.qualifiesOther) {
      return {minutes: 0, reason: 'weekday only names the day, not the hour'};
    }
    if (!(candidate.dayOffset >= 0)) return {minutes: 0, reason: 'weekday unreadable'};
    return {
      minutes: candidate.dayOffset * 1440,
      add: {days: candidate.dayOffset},
      reason: 'weekday arrival (' + candidate.modifier + ' ' + candidate.weekday + ')',
      bypass: true
    };
  }

  if (candidate.type === 'phase') {
    if (clockMin === null) return {minutes: 0, reason: 'clock unknown'};
    const anchor = WTG_PHASE_DEFS[candidate.phase];
    if (anchor === undefined) return {minutes: 0, reason: 'unknown phase'};
    const namedDays = Number(candidate.dayOffset) || ((candidate.crossing || candidate.dayQualified) ? 1 : 0);
    const nextDay = namedDays * 1440;
    const delta = anchor + nextDay - clockMin;
    if (Math.abs(delta) <= WTG_NT_NEIGHBORHOOD_MINUTES) return {minutes: 0, reason: 'describes present phase'};
    if (delta > WTG_NT_NEIGHBORHOOD_MINUTES) {
      return {minutes: delta, reason: candidate.dayQualified ? 'phase on the named day' : 'phase ahead of current clock'};
    }
    return {minutes: 0, reason: 'phase behind current clock'};
  }

  if (candidate.type === 'interval') {
    if (clockMin === null) return {minutes: 0, reason: 'clock unknown'};
    const span = ntIntervalSpan(candidate);
    if (!span) return {minutes: 0, reason: 'unknown interval destination'};
    const clock = ((clockMin % 1440) + 1440) % 1440;

    if (span.point) {
      const delta = span.start - clock;
      if (Math.abs(delta) <= WTG_NT_NEIGHBORHOOD_MINUTES) return {minutes: 0, reason: 'interval describes present'};
      if (delta > WTG_NT_NEIGHBORHOOD_MINUTES) return {minutes: delta, reason: 'interval destination ahead'};
      // No wrap, unlike a clock reading: a destination already behind the
      // clock is a state ("open until noon") or a span already traversed, and
      // wrapping would turn a decorative phrase into tomorrow.
      return {minutes: 0, reason: 'interval destination behind clock'};
    }

    // A traversed span only counts while the clock sits inside it: "through
    // the night" at 22:00 ends at dawn, "worked all morning" at 14:00 is past.
    const inside = clock >= span.start ? clock < span.end : clock < span.end - 1440;
    if (!inside) return {minutes: 0, reason: 'interval span not open at this clock'};
    const delta = clock >= span.start ? span.end - clock : span.end - 1440 - clock;
    if (delta <= WTG_NT_NEIGHBORHOOD_MINUTES) return {minutes: 0, reason: 'interval describes present'};
    return {minutes: delta, reason: 'interval span ends ahead'};
  }

  if (candidate.type === 'clock') {
    if (clockMin === null) return {minutes: 0, reason: 'clock unknown'};
    if (candidate.dayQualified) {
      // A day jump or weekday in the same text already named the day: the
      // reading lands there, with no wrap and no ceiling.
      const namedDays = Number(candidate.dayOffset) || 1;
      const delta = candidate.minutes + namedDays * 1440 - clockMin;
      return delta > 0
        ? {minutes: delta, reason: 'clock on the named day'}
        : {minutes: 0, reason: 'clock out of range'};
    }
    const delta = candidate.minutes - clockMin;
    if (Math.abs(delta) <= WTG_NT_NEIGHBORHOOD_MINUTES) return {minutes: 0, reason: 'restates current time'};
    if (delta > WTG_NT_NEIGHBORHOOD_MINUTES) return {minutes: delta, reason: 'absolute clock ahead'};
    // A clock reading behind the current one is the next occurrence of that
    // time. /new dropped these, which is why a wake-up at 6:00 AM never
    // aligned (P0-2). Past half a day the reading is as likely to name another
    // day's schedule ("the shop opens at 9:00 AM") as to name an arrival, so a
    // bare reading stops there; "tomorrow at 6:00 AM" carries its own day.
    const wrapped = delta + 1440;
    if (!candidate.forwardMarker && wrapped > WTG_NT_CLOCK_WRAP_LIMIT_MINUTES) {
      return {minutes: 0, reason: 'clock reading names another day', wrapped: wrapped};
    }
    if (wrapped > WTG_NT_NEIGHBORHOOD_MINUTES) return {minutes: wrapped, reason: 'clock ahead (next day)'};
    return {minutes: 0, reason: 'clock out of range'};
  }

  return {minutes: 0, reason: 'informational only'};
}

/**
 * S3 decide: graded priority, largest delta inside a level (D2). A declared
 * span outranks a clock reading, which outranks a phase word, so an explicit
 * "twenty minutes" is no longer overruled by a nearby "evening".
 */
function ntDecide(decisions) {
  const positive = decisions.filter(decision => decision.minutes > 0);
  if (positive.length === 0) return null;
  let best = positive[0];
  for (const decision of positive) {
    const priority = WTG_NT_PRIORITY[decision.type] || 0;
    const bestPriority = WTG_NT_PRIORITY[best.type] || 0;
    if (priority > bestPriority || (priority === bestPriority && decision.minutes > best.minutes)) {
      best = decision;
    }
  }
  return best;
}

/**
 * Reads narration (and the player action) and answers how much time should have
 * passed. Pure: nothing here moves the clock.
 * @param {Object} input - {text, playerText, currentTime, currentDate}
 */
function analyzeNarrativeTime(input) {
  const data = input || {};
  const clockMin = ntParseClock(data.currentTime);
  const currentWeekday = data.currentDate ? getDayOfWeek(data.currentDate) : null;
  const candidates = ntCollectCandidates(String(data.playerText || ''), 'player', currentWeekday)
    .concat(ntCollectCandidates(String(data.text || ''), 'narration', currentWeekday));

  const decisions = candidates.filter(candidate => !candidate.consumedBy).map(candidate => {
    const disposition = ntDisposition(candidate);
    const resolved = ntResolve(candidate, clockMin, disposition);
    return {
      candidate,
      type: resolved.typeOverride || candidate.type,
      origin: candidate.origin,
      disposition,
      minutes: resolved.minutes,
      reason: resolved.reason,
      wrapped: resolved.wrapped,
      bypass: Boolean(resolved.bypass),
      add: resolved.add || null
    };
  });

  // With two or more clock readings in one passage, the later one is the
  // landing point. A single suppressed reading is still just a schedule.
  const clockDecisions = decisions.filter(decision => decision.type === 'clock' &&
    (decision.minutes > 0 || Number.isFinite(decision.wrapped)));
  if (clockDecisions.length >= 2) {
    const forwardOf = decision => Number.isFinite(decision.wrapped) ? decision.wrapped : decision.minutes;
    const latest = Math.max.apply(null, clockDecisions.map(forwardOf));
    for (const decision of clockDecisions) {
      if (forwardOf(decision) === latest) {
        decision.minutes = latest;
        decision.reason = 'last clock reading in the same passage';
      }
    }
  }

  const chosen = ntDecide(decisions);
  const rejected = decisions.filter(decision => decision.minutes === 0);
  const lowerPriority = chosen
    ? decisions.filter(decision => decision.minutes > 0 && decision !== chosen).length
    : 0;
  const rejectionReasons = [];
  for (const decision of rejected) {
    if (rejectionReasons.indexOf(decision.reason) === -1) rejectionReasons.push(decision.reason);
  }

  const clockDependent = candidates.some(candidate =>
    candidate.type === 'phase' || candidate.type === 'clock' || candidate.type === 'interval');
  const fallbackReason = clockMin === null && clockDependent
    ? 'clock unreadable; no phase or time-of-day decision possible'
    : 'no usable time signal';

  let basis = fallbackReason;
  if (chosen) {
    const candidate = chosen.candidate;
    if (candidate.type === 'span') {
      basis = candidate.raw + ' -> stated ' + chosen.minutes + ' min' +
        (candidate.calendar ? ' (calendar span, applied at face value)' : '');
    } else if (candidate.type === 'dayjump') {
      basis = candidate.raw + ' -> whole day, delta ' + chosen.minutes + ' min';
    } else if (candidate.type === 'weekday') {
      basis = candidate.raw + ' -> ' + candidate.modifier + ' ' + candidate.weekday +
        ', +' + (candidate.dayOffset || 0) + ' day(s)';
    } else {
      const targetMin = candidate.type === 'phase'
        ? WTG_PHASE_DEFS[candidate.phase] + (candidate.crossing ? 1440 : 0)
        : (candidate.type === 'interval' ? ntIntervalTargetMin(candidate) : candidate.minutes);
      basis = candidate.raw + ' -> target ' + targetMin + ' min, start ' + clockMin +
        ' min, delta ' + chosen.minutes + ' min';
    }
  }

  return {
    minutes: chosen ? chosen.minutes : 0,
    priority: chosen ? (WTG_NT_PRIORITY[chosen.type] || 0) : 0,
    type: chosen ? chosen.type : 'none',
    origin: chosen ? chosen.origin : 'none',
    evidence: chosen ? chosen.candidate.raw : '',
    reason: chosen ? chosen.reason : fallbackReason,
    calendar: chosen ? (chosen.candidate.calendar || chosen.add || null) : null,
    bypass: chosen ? Boolean(chosen.bypass) : false,
    candidates: candidates.length,
    basis,
    rejectedCount: rejected.length,
    rejectionReasons: rejectionReasons.slice(0, 3),
    lowerPriority
  };
}

/** Clock minutes-of-day for a display clock, or null when unreadable. */
function ntParseClock(str) {
  const parsed = parseClockTime(str);
  if (!parsed) return null;
  return parsed.hour * 60 + parsed.min;
}

/**
 * S4 bound: multiplier, per-turn floor and the outer envelope, in that order,
 * so the result is always inside every limit at once.
 * @returns {{minutes:number, trace:string, floored:boolean}}
 */
function ntBound(minutes, options = {}) {
  const multiplier = Number.isFinite(options.multiplier) ? options.multiplier : 1;
  const floor = Number.isFinite(options.floor) ? Math.max(0, options.floor) : 0;

  let value = Math.round(Math.max(0, minutes) * multiplier);
  const trace = [];
  if (multiplier !== 1) trace.push('multiplier ' + multiplier.toFixed(2));
  let floored = false;
  if (floor > 0 && value < floor) {
    value = floor;
    floored = true;
    trace.push('per-turn floor ' + floor + ' min');
  }
  if (options.bypassEnvelope !== true && value > WTG_MAX_TURN_MINUTES) {
    value = WTG_MAX_TURN_MINUTES;
    trace.push('envelope ' + WTG_MAX_TURN_MINUTES + ' min (clamped)');
  }
  return {minutes: value, trace: trace.join('; '), floored};
}

// ============================================================================
// PROMISE -> FULFILMENT
// ============================================================================
// A character says a trip or a job takes N minutes; the next scene shows the
// place or the finished job, usually with no time word at all. The one link
// that needs no word list is the target phrase itself: "to the Tiergarten"
// now, "at the Tiergarten" later. A promise with no such anchor ("there",
// "it") is not recorded and falls back to the baseline.

const WTG_PROMISE_TURNS = 2;
const WTG_PROMISE_MAX = 2;
const WTG_PROMISE_STOPWORDS = /^(?:the|a|an|this|that|these|those|it|its|they|them|their|there|here|he|she|him|her|his|we|us|our|you|your|i|me|my|to|of|in|on|at|for|with|from|by|and|or|but|as|into|onto|over|under|about|after|before|will|would|can|could|may|might|shall|should|must|is|are|was|were|be|been|being|do|does|did|done|have|has|had|not|no|so|than|then|when|where|what|who|which|how|why|if|all|any|some|more|most|very|just|now|one|two|three|four|five|six|seven|eight|nine|ten)$/i;

/** The last word of the target phrase after the duration ("to the Tiergarten"). */
function promiseAnchorFor(text, candidate) {
  const sentence = ntSplitSentences(text)[candidate.sentenceIndex];
  if (!sentence) return null;
  const offset = candidate.index - sentence.index;
  if (offset < 0) return null;
  let tail = sentence.text.slice(offset + candidate.raw.length);
  const stop = tail.search(/[,.;:!?]/);
  if (stop >= 0) tail = tail.slice(0, stop);
  if (!/\bto\b/i.test(tail)) return null;
  const words = tail.toLowerCase().match(/[a-z][a-z-]*/g) || [];
  if (words.length === 0) return null;
  const anchor = words[words.length - 1];
  if (anchor.length < 3 || WTG_PROMISE_STOPWORDS.test(anchor)) return null;
  return anchor;
}

/**
 * Records durations that are not paid now because they are plans or estimates
 * ("It will take two hours to the Tiergarten", "two hours to finish the
 * report"), keyed by the target word.
 */
function rememberTimePromises(text) {
  const raw = String(text || '');
  const now = hostActionCount();
  let list = (Array.isArray(state.wtgPromises) ? state.wtgPromises : [])
    .filter(p => Number.isInteger(p.at) && now - p.at <= WTG_PROMISE_TURNS);
  if (normalizeActionText(raw)) {
    for (const candidate of ntCollectCandidates(raw, 'narration')) {
      if (candidate.type !== 'span' || candidate.rate) continue;
      const hypothetical = candidate.exclusionMarker &&
        WTG_NT_HYPOTHETICAL_MARKER.test(candidate.exclusionMarker);
      if (!candidate.inQuote && !hypothetical) continue;
      if (!(candidate.minutes > 0)) continue;
      const anchor = promiseAnchorFor(raw, candidate);
      if (!anchor) continue;
      const entry = {
        anchor: anchor,
        minutes: candidate.minutes,
        add: candidate.calendar || null,
        at: now,
        evidence: candidate.raw
      };
      const index = list.findIndex(p => p.anchor === anchor);
      if (index >= 0) list[index] = entry;
      else list.push(entry);
    }
  }
  state.wtgPromises = list.slice(-WTG_PROMISE_MAX);
}

/**
 * A promise from an earlier turn is fulfilled when its anchor word shows up in
 * narration outside quotation. Paid once, then dropped.
 */
function findFulfilledPromise(text) {
  const raw = String(text || '');
  const list = Array.isArray(state.wtgPromises) ? state.wtgPromises : [];
  if (list.length === 0 || !raw) return null;
  const now = hostActionCount();
  const live = list.filter(p => Number.isInteger(p.at) && now - p.at >= 1 && now - p.at <= WTG_PROMISE_TURNS);
  const quoted = ntQuotedSpans(raw);
  for (const promise of live) {
    const regex = new RegExp('\\b' + escapeRegexLiteral(promise.anchor) + '\\b', 'gi');
    let match;
    while ((match = regex.exec(raw)) !== null) {
      if (quoted.some(span => match.index >= span[0] && match.index < span[1])) continue;
      return promise;
    }
  }
  return null;
}

function consumeFulfilledPromise(promise) {
  if (!promise) return;
  state.wtgPromises = (Array.isArray(state.wtgPromises) ? state.wtgPromises : [])
    .filter(entry => entry !== promise);
}

// ============================================================================
// 12. SHARED VERB AND EXCLUSION VOCABULARY
// ============================================================================
// One bounded vocabulary, split by what it marks. A sentence carrying one of
// these markers does not state that the scene moved, so the time mention in it
// is not paid. New failure classes are NOT added here: they get a structural
// rule (magnitude, construction, position) or nothing at all.

// Reported speech: the mention belongs to what someone said.
const WTG_VETO_SPEECH = 'said|asked|replied|answered|told|spoke|spoken|talked|whispered|muttered|shouted|argued|explained|mentioned|recounted|narrated|according to';
// Recap: the mention looks back at something already over.
const WTG_VETO_RECAP = 'ago|had\\s|lasted|lasts|used to|once|previously|earlier|remember(?:ed|s)?|recall(?:ed|s)?|dream(?:ed|t)|envision(?:ed|s)?|imagined?';
// Estimate or hypothetical: the sentence says what it would take, not what happened.
const WTG_VETO_MODAL = 'would|could|should|might|can|must|will|need to|if|maybe';
// Intention: the sentence states a plan nobody has lived through yet.
const WTG_VETO_INTENTION = 'let\'s|let us|we\'ll|we will|we can|we must|we need to|going to|gonna|about to|supposed to|meant to|won\'t|\\w+\'ll\\b|suggest(?:s|ed|ing)?|propos(?:es|ed|ing)?|plan(?:s|ned|ning)?|intend(?:s|ed|ing)?|agree(?:s|d)? to|decide(?:s|d)? to|vow(?:s|ed)? to|promise(?:s|d)? to|volunteer(?:s|ed)? to|offer(?:s|ed)? to|hopes? to|wants? to|wishes? to';

const WTG_SAY_DO_EXCLUSION_SOURCE = [WTG_VETO_SPEECH, WTG_VETO_RECAP, WTG_VETO_MODAL, WTG_VETO_INTENTION].join('|');
const WTG_SAY_DO_EXCLUSION_REGEX = new RegExp('\\b(' + WTG_SAY_DO_EXCLUSION_SOURCE + ')\\b', 'i');

// Which kind of veto fired, derived from the same groups so the two can never
// drift: the modal and intention groups mean the sentence states an estimate, a
// hypothetical or a plan; the other two report a memory or someone else's
// words. The split only labels the rejection - it never changes the decision.
const WTG_NT_HYPOTHETICAL_MARKER = new RegExp('^(?:' + WTG_VETO_MODAL + '|' + WTG_VETO_INTENTION + ')$');
const WTG_NT_EXCLUSION_KINDS = [
  {id: 'speech', re: new RegExp('^(?:' + WTG_VETO_SPEECH + ')$')},
  {id: 'recap', re: new RegExp('^(?:' + WTG_VETO_RECAP + ')$')},
  {id: 'modal', re: new RegExp('^(?:' + WTG_VETO_MODAL + ')$')},
  {id: 'intention', re: new RegExp('^(?:' + WTG_VETO_INTENTION + ')$')}
];

function ntExclusionKind(marker) {
  if (!marker) return null;
  for (const entry of WTG_NT_EXCLUSION_KINDS) {
    if (entry.re.test(String(marker))) return entry.id;
  }
  return 'other';
}

/** A recap auxiliary does not veto a calendar span that visibly moves forward. */
function ntIsVetoed(candidate) {
  if (!candidate || !candidate.exclusionMarker) return false;
  if (candidate.type === 'span' && candidate.calendar && candidate.transition &&
    candidate.exclusionKind === 'recap') return false;
  return true;
}

/**
 * Isolates the sentence containing a match: +/-60 characters of context cut
 * down to sentence boundaries, so exclusion markers in neighbouring sentences
 * neither poison the match nor get poisoned by it.
 */
function sentenceScopedWindow(lower, matchIndex, matchLength) {
  const ctxStart = Math.max(0, matchIndex - 60);
  const ctxEnd = Math.min(lower.length, matchIndex + matchLength + 60);
  let window = lower.slice(ctxStart, ctxEnd);
  let matchOffset = matchIndex - ctxStart;
  let matchEndOffset = matchOffset + matchLength;

  const frontCut = Math.max(
    window.lastIndexOf('. ', matchOffset),
    window.lastIndexOf('! ', matchOffset),
    window.lastIndexOf('? ', matchOffset)
  );
  if (frontCut > 0) {
    window = window.slice(frontCut + 1);
    matchOffset = Math.max(0, matchOffset - (frontCut + 1));
    matchEndOffset = Math.max(0, matchEndOffset - (frontCut + 1));
  }

  const backCut = [window.indexOf('. ', matchEndOffset), window.indexOf('! ', matchEndOffset),
    window.indexOf('? ', matchEndOffset)]
    .filter(index => index !== -1)
    .sort((a, b) => a - b)[0];
  if (backCut !== undefined) window = window.slice(0, backCut);
  return window;
}

// ============================================================================
// 13. DURATIONS AND SLEEP
// ============================================================================

/**
 * Parses a duration specification into a calendar-agnostic add object.
 * Accepts a single number (legacy: hours), spaced pairs ("1 month 2 days") and
 * compact pairs ("1month 2days").
 */
function parseAdvanceSpec(spec) {
  const rawSpec = String(spec || '').trim();
  if (!rawSpec) return {error: '[Invalid advance amount. Use a positive integer.]'};

  if (/^\d+$/.test(rawSpec)) {
    const hours = parseInt(rawSpec, 10);
    return {add: {hours}, summary: `${hours} hour${hours === 1 ? '' : 's'}`};
  }

  const add = {years: 0, months: 0, days: 0, hours: 0, minutes: 0};
  const summaryParts = [];
  const tokenRegex = /(\d+)\s*(minute|minutes|hour|hours|day|days|week|weeks|month|months|year|years)\b/gi;
  let lastIndex = 0;
  let matched = false;
  let match;

  while ((match = tokenRegex.exec(rawSpec)) !== null) {
    const between = rawSpec.slice(lastIndex, match.index).trim();
    if (between) {
      return {error: '[Invalid advance unit. Supported units: minutes, hours, days, weeks, months, years.]'};
    }
    matched = true;
    const amount = parseInt(match[1], 10);
    const unit = match[2].toLowerCase();
    if (!Number.isFinite(amount) || amount <= 0) {
      return {error: '[Invalid advance amount. Use a positive integer.]'};
    }
    if (unit === 'minute' || unit === 'minutes') {
      add.minutes += amount;
      summaryParts.push(`${amount} minute${amount === 1 ? '' : 's'}`);
    } else if (unit === 'hour' || unit === 'hours') {
      add.hours += amount;
      summaryParts.push(`${amount} hour${amount === 1 ? '' : 's'}`);
    } else if (unit === 'day' || unit === 'days') {
      add.days += amount;
      summaryParts.push(`${amount} day${amount === 1 ? '' : 's'}`);
    } else if (unit === 'week' || unit === 'weeks') {
      add.days += amount * 7;
      summaryParts.push(`${amount} week${amount === 1 ? '' : 's'}`);
    } else if (unit === 'month' || unit === 'months') {
      add.months += amount;
      summaryParts.push(`${amount} month${amount === 1 ? '' : 's'}`);
    } else if (unit === 'year' || unit === 'years') {
      add.years += amount;
      summaryParts.push(`${amount} year${amount === 1 ? '' : 's'}`);
    }
    lastIndex = tokenRegex.lastIndex;
  }

  if (!matched || rawSpec.slice(lastIndex).trim()) {
    return {error: '[Invalid advance unit. Supported units: minutes, hours, days, weeks, months, years.]'};
  }
  return {add, summary: summaryParts.join(' ')};
}

/**
 * Names the day part the clock currently sits in. Derived from the same table
 * as the phase anchors, so the label shown to the model and the anchor the
 * decision uses can never disagree.
 */
function getDescriptiveBucketFromPreciseTime(timeStr) {
  const {hour, min} = parseTime(timeStr);
  const totalMinutes = ((hour * 60 + min) % 1440 + 1440) % 1440;
  let name = WTG_DAY_PART_BOUNDS[0].name;
  for (const bound of WTG_DAY_PART_BOUNDS) {
    if (totalMinutes >= bound.start) name = bound.name;
  }
  return name;
}

/**
 * Chooses a sleep duration for the current time of day.
 * Deterministic given a seed key: a retry re-runs onOutput with the same
 * actionCount, so the roll must not change under it (P0-6).
 * The band is a function of the clock minute alone, so the day-part labels can
 * be re-cut without moving a single roll.
 */
function getSleepDuration(currentTime, seedKey) {
  const rng = wtgMakeRng(seedKey || ('sleep:' + String(currentTime || '') + ':' + getActionCount()));
  // parseClockTime resolves a descriptive name ("evening") to its anchor too,
  // so one path covers precise and descriptive clocks.
  const parsed = parseClockTime(currentTime);
  if (!parsed) return {days: 1, hours: 8, minutes: 0};

  const currentMinute = parsed.hour * 60 + parsed.min;
  const band = getSleepBand(currentMinute);

  // After midnight, aim for an early-morning wake time instead of adding a
  // whole night's sleep from an already-late starting point.
  if (band.wakeWindow) {
    const wakeMinute = randomIntInclusive(band.wakeWindow[0], band.wakeWindow[1], rng);
    const durationMinutes = Math.max(0, wakeMinute - currentMinute);
    return {hours: Math.floor(durationMinutes / 60), minutes: durationMinutes % 60};
  }

  const hours = randomIntInclusive(band.hours[0], band.hours[1], rng);
  const minutes = randomIntInclusive(0, 59, rng);
  return {hours, minutes};
}

// ============================================================================
// 14. PLAYER TIME DECLARATION
// ============================================================================

/**
 * The player's own prose can state how long something takes or when it ends.
 * That is the same clock authority as [advance], so it is paid immediately, in
 * this turn, and the turn's text is not estimated a second time: "You rest for
 * half an hour" moves the clock half an hour, whether or not the model narrates
 * the passage.
 *
 * Only declarations are paid: a quoted duration, a memory/hypothetical window,
 * or a bare day-part with no preposition is not a declaration. Durations and
 * destinations come from the same tables the narration path uses. When one
 * action names several, the largest one is paid: a destination already covers
 * the durations leading up to it, and no sequence engine is built for the rest.
 * @returns {{applied:number, evidence:string}|null} Paid declaration, or null
 */
function payPlayerTimeDeclaration(text) {
  const raw = String(text || '');
  if (!normalizeActionText(raw)) return null;
  // The opening text sets the scene; nothing has happened yet. The same window
  // that suppresses the text estimate and model commands also suppresses
  // declarations: a duration named there is the scenario's backstory, not a
  // passage the player declared.
  if (isOpeningWindow()) return null;
  const now = state.currentTime && state.currentTime !== 'Unknown' ? parseClockTime(state.currentTime) : null;
  if (!now) return null;
  const nowMin = now.hour * 60 + now.min;

  const candidates = ntCollectCandidates(raw, 'player', getDayOfWeek(state.currentDate))
    .filter(candidate => !candidate.inQuote && !ntIsVetoed(candidate) && !candidate.rate);

  // A clock reading or a day part is a declaration only behind a preposition:
  // "until 6:00 AM" names an arrival, "the clock says 6:00 AM" does not.
  const targetPrefix = new RegExp('\\b(?:' + WTG_NT_INTERVAL_PREPOSITIONS_SOURCE + ')\\s+(?:the\\s+)?$', 'i');
  const hasTargetPrefix = candidate => targetPrefix.test(raw.slice(0, candidate.index));
  // A declared destination wraps to its next occurrence and ignores the
  // narration's "describes present" radius: "I wait until 6:00 AM" at 5:00 is
  // unambiguous, and "until morning" at 23:00 means tomorrow morning.
  const wrapTo = target => ((target - nowMin) % 1440 + 1440) % 1440;

  let best = null;
  for (const candidate of candidates) {
    let add = null;
    if (candidate.type === 'span') {
      add = candidate.calendar || {minutes: Math.round(candidate.minutes)};
    } else if (candidate.type === 'interval') {
      const target = ntIntervalTargetMin(candidate);
      if (target === null) continue;
      add = {minutes: wrapTo(target)};
    } else if (candidate.type === 'clock' && hasTargetPrefix(candidate)) {
      add = {minutes: wrapTo(candidate.minutes)};
    } else if (candidate.type === 'dayjump' && hasTargetPrefix(candidate)) {
      // "until tomorrow": the player committed to the whole day.
      add = {days: 1};
    } else if (candidate.type === 'weekday' && hasTargetPrefix(candidate) &&
      Number.isInteger(candidate.dayOffset)) {
      // "until next Monday": the named weekday is the player's destination.
      add = {days: candidate.dayOffset};
    } else if (candidate.type === 'phase' && candidate.crossing && hasTargetPrefix(candidate)) {
      // "until tomorrow morning": the crossing marker already names the next day.
      add = {minutes: Math.max(0, WTG_PHASE_DEFS[candidate.phase] + 1440 - nowMin)};
    } else {
      continue;
    }
    if (!add) continue;
    const magnitude = Math.round(turnTimeToApproxSeconds(add) / 60);
    if (magnitude <= 0) continue;
    if (!best || magnitude > best.magnitude) best = {add, magnitude, evidence: candidate.raw};
  }
  if (!best) return null;

  const outcome = applyClockAdd(best.add, {
    source: 'player-declaration',
    reason: '"' + best.evidence + '"',
    bypassEnvelope: true
  });
  if (outcome.applied <= 0) return null;

  // The turn's own prose is the narration of this passage, so it is not
  // estimated again on top, and a model command cannot stack a second jump on
  // the same turn.
  state.wtgSkipNextAutomaticTiming = true;
  state.wtgPendingPlayerInputNeedsTiming = false;
  // Attribution for the turn record: every move must be traceable to its
  // source in WTG Data, the same rule the ledger follows.
  state.wtgLastDeclaration = {at: hostActionCount(), applied: outcome.applied, evidence: best.evidence};
  return {applied: outcome.applied, evidence: best.evidence};
}

// ============================================================================
// 15. OUTPUT SANITIZATION
// ============================================================================

/**
 * Removes accidental system leakage from visible output. Only clear system
 * formats are touched, so naturally occurring narrative time statements survive.
 */
function sanitizeSystemLeakage(outputText) {
  if (!outputText || typeof outputText !== 'string') return outputText;
  let cleaned = outputText.replace(/\r\n/g, '\n');

  cleaned = cleaned.replace(/^\s*Current date:\s*.*(?:\n|$)/gim, '');
  cleaned = cleaned.replace(/^\s*Current time:\s*.*(?:\n|$)/gim, '');
  // The injected hygiene line (see onContext_WTG) and the closed-loop feedback:
  // both are system text the model may echo back.
  cleaned = cleaned.replace(/^\s*Do not write player commands in \[square brackets\].*(?:\n|$)/gim, '');
  cleaned = cleaned.replace(/^\s*Last pacing:.*(?:\n|$)/gim, '');

  cleaned = cleaned.replace(/<scratchpad>[\s\S]*?<\/scratchpad>/gi, '');
  cleaned = cleaned.replace(/\[(?:settime|setcurrent|advance)(?:\s+[^\]]*)?\]/gi, '');
  cleaned = cleaned.replace(/\[(?:reset|sleep|time)(?:\s+[^\]]*)?\]/gi, '');
  // Bare-line pacing attempts (the model dropped the parentheses): they never
  // execute, so clean them like bracket echoes. Duration-bearing forms only.
  cleaned = cleaned.replace(/^[ \t]*(?:advance|sleep)\s+\d+\s+(?:minutes?|mins?|hours?|hrs?|days?|weeks?)[ \t]*$/gim, '');
  cleaned = cleaned.replace(WTG_TURN_TIME_MARKER_REGEX, '');

  cleaned = cleaned.replace(/[ \t]{2,}/g, ' ');
  cleaned = cleaned.replace(/\n{3,}/g, '\n\n').trim();
  return cleaned;
}

// ============================================================================
// 16. RECONCILIATION (Context stage)
// ============================================================================
// Rewind, retry and redo run no hook at the moment they happen, so the next
// Context hook reconciles the log against the host's position. Everything here
// is idempotent: running it twice on the same host state changes nothing.

function reconcileTurnLog() {
  // An explicit clock reset discards the log on purpose: the old history
  // belongs to a timeline that no longer applies and must not be re-seeded.
  const skipBackfill = Boolean(state.wtgSkipBackfill);
  delete state.wtgSkipBackfill;

  let turnData = getTurnData();
  let historyRolledBack = false;
  let rollbackTurnTime = null;
  let changeType = 'new';
  delete state.wtgRetryAmbiguous;

  const pruned = pruneTurnDataByActionCount(turnData);
  turnData = pruned.records;
  if (pruned.changed) {
    rollbackTurnTime = getLastTimestampFromWTGData(turnData);
    historyRolledBack = true;
    changeType = pruned.retry ? 'retry' : 'rewind';
    // The turn being regenerated starts from a fresh envelope budget.
    delete state.wtgTurnBudget;
  }

  // A retry chain belongs to one action: anything left over from a turn that
  // never wrote its record must not attach to a later one.
  const pendingCount = state.wtgPendingRetries ? state.wtgPendingRetries.count : null;
  const currentCount = hostActionCount();
  if (pendingCount !== null && pendingCount !== currentCount) delete state.wtgPendingRetries;

  // Redo: the host position jumped past the log's end, so restore the saved
  // branch that still matches what the host kept.
  const committedCount = committedCountOf(hostInfo());
  if (committedCount !== null && committedCount > 0) {
    const maxLoggedCount = turnData.reduce((acc, record) => (
      record.actionCount !== null && record.actionCount > acc ? record.actionCount : acc
    ), -1);
    const restored = committedCount > maxLoggedCount + 1
      ? restoreAltBranch(turnData, committedCount)
      : {records: turnData, restored: 0};
    turnData = restored.records;
    if (restored.restored > 0) {
      rollbackTurnTime = getLastTimestampFromWTGData(turnData);
      historyRolledBack = true;
      changeType = 'redo';
      delete state.wtgClockUnverified;
      delete state.wtgClockUnverifiedReason;
    }
  }

  // Anchor seeding: a restored branch is exact, interpolation is a guess, so it
  // only runs when nothing better exists. It must never run on a pruned turn:
  // the seeded anchors would be interpolated from the pre-prune clock and then
  // read back as evidence, which is how a retry could re-advance the clock.
  if (!skipBackfill && !historyRolledBack) {
    turnData = backfillTurnLogFromHistory(turnData, hostHistory()).records;
  }

  // The attempt the player kept is only visible here, by text.
  const keptRetry = resolveKeptRetry(turnData[turnData.length - 1], hostHistory());
  if (keptRetry) {
    const keptTT = parseTurnTime(keptRetry.timestamp);
    if (keptTT) {
      rollbackTurnTime = keptTT;
      historyRolledBack = true;
      changeType = 'retry';
    }
  }

  turnData = freshenTurnLog(turnData, hostHistory());

  const lastTurnTime = getLastTurnTime(hostHistory());
  const lastTT = lastTurnTime.lastTT;
  const markerFound = lastTurnTime.found;
  if (historyRolledBack) {
    // Ledger entries from the erased future describe a timeline the player left.
    const keptUpTo = committedCount === null ? -1 : committedCount;
    const ledger = Array.isArray(state.wtgLedger) ? state.wtgLedger : [];
    state.wtgLedger = ledger.filter(entry => !Number.isInteger(entry.at) || entry.at <= keptUpTo);
    if (!rollbackTurnTime && !markerFound) {
      // Nothing survived: freeze destructive cleanup until evidence returns.
      state.wtgClockUnverified = true;
      state.wtgClockUnverifiedReason = 'rewind-past-tracking';
    }
  }

  const openingClockRefreshed = refreshOpeningClockForRetry(turnData);

  let baseTT = normalizeTurnTimeSign(state.turnTime);
  if (historyRolledBack || openingClockRefreshed) {
    baseTT = rollbackTurnTime || (markerFound ? lastTT : Object.assign({}, ZERO_TURN_TIME));
  }

  // A precise [[turntime]] marker at the end of the newest history entry is
  // authoritative evidence; trust it instead of accumulating again.
  let useLastTTDirectly = false;
  const items = hostHistory();
  if (items.length > 0) {
    const lastActionText = String(items[items.length - 1] && items[items.length - 1].text || '');
    if (lastActionText.match(/\[\[(-?\d+y\d+m\d+d\d+h\d+n\d+s)\]\]\s*$/)) useLastTTDirectly = true;
  }

  if (useLastTTDirectly && markerFound) {
    state.turnTime = lastTT;
    refreshDisplayClock();
    delete state.wtgClockUnverified;
    state.changed = true;
  } else {
    state.turnTime = baseTT;
  }
  if (historyRolledBack || openingClockRefreshed) state.changed = true;

  recoverUnverifiedClock(turnData);

  if (turnData.length === 0 && items.length === 0) changeType = 'start';
  state.wtgChangeType = changeType;
  return turnData;
}

// ============================================================================
// 17. CONTEXT INJECTION
// ============================================================================

/**
 * Appends the injection while respecting the host's context budget when it
 * reports one. The clock line is the last thing to lose: if the budget cannot
 * hold everything, optional hints are dropped whole rather than truncated
 * mid-sentence, and the fact is recorded for the debug card (P1-3).
 */
function appendInjectionWithinBudget(baseText, essential, optional) {
  const base = String(baseText || '');
  const required = String(essential || '');
  const extra = String(optional || '');
  const budget = hostMaxChars();
  if (budget === null) {
    delete state.wtgInjectionTrimmed;
    return base + extra + required;
  }

  const full = base + extra + required;
  if (full.length <= budget) {
    delete state.wtgInjectionTrimmed;
    return full;
  }

  state.wtgInjectionTrimmed = full.length - budget;
  return base + required;
}

/**
 * The clock line: the only channel that tells the model what time it is.
 * Carries the closed-loop contrast: what the text alone bought this turn.
 */
function buildClockLine(lastRecord, lastRecordFresh) {
  if (!hasSettimeBeenInitialized() || state.currentTime === 'Unknown') return '';
  const timeBucket = isPreciseTime(state.currentTime)
    ? ` (${getDescriptiveBucketFromPreciseTime(state.currentTime)})`
    : '';
  const textMinutes = lastRecordFresh && Number(lastRecord.estimate) > 0 ? Number(lastRecord.estimate) : 0;
  const textSuffix = textMinutes > 0 ? `, +${textMinutes} min from text` : '';

  const weekday = getDayOfWeek(state.currentDate);
  const weekdayPrefix = weekday ? `${weekday}, ` : '';
  return `\nCurrent date: ${weekdayPrefix}${state.currentDate}; Current time: ${state.currentTime}${timeBucket}${textSuffix}`;
}

function onContext_WTG(text) {
  state.turnTime = state.turnTime || Object.assign({}, ZERO_TURN_TIME);
  if (isWTGDisabled()) {
    clearPendingPlayerInput();
    delete state.wtgPendingPlayerCommand;
    return text;
  }

  ensureClockStateInitialized();
  const turnData = reconcileTurnLog();
  refreshDisplayClock();

  // Drop records and stamps that now sit in the future of the reconstructed clock.
  cleanupWTGDataCardByTimestamp(state.turnTime, turnData);
  cleanupStoryCardsByTimestamp(state.currentDate, state.currentTime);
  updateWTGDebugCard();

  const lastRecord = turnData.length > 0 ? turnData[turnData.length - 1] : null;
  const lastRecordTT = lastRecord ? parseTurnTime(lastRecord.timestamp) : null;
  const lastRecordFresh = Boolean(lastRecordTT && compareTurnTime(lastRecordTT, state.turnTime) <= 0);

  // Closed-loop feedback: the previous turn's pacing outcome rides along with
  // the clock, so the model sees what its command actually did.
  const pacingNote = lastRecordFresh && lastRecord.pacing ? `\nLast pacing: ${lastRecord.pacing}` : '';

  // The script informs, it does not steer: the clock line states the time and
  // one hygiene line keeps system text out of the prose. Nothing here tells the
  // model how to write - that is the player's business, not the script's.
  const instructions = '\nDo not write player commands in [square brackets] or expose system metadata.';

  return appendInjectionWithinBudget(
    text,
    buildClockLine(lastRecord, lastRecordFresh),
    instructions + pacingNote
  );
}

// ============================================================================
// 18. INPUT HOOK
// ============================================================================

function rememberPlayerCommandForRetry(text) {
  const count = hostActionCount();
  if (count === null) return;
  state.wtgPendingPlayerCommand = {count, text: String(text || '').trim()};
}

/**
 * Executes one player bracket command, including the bare "You sleep." form.
 * Retry does not run Input, so Output replays this path from the saved command
 * after reconciliation rolls the clock back to the action's starting point.
 */
function applyPlayerTimeCommand(rawInput, messages) {
  const sleepCommandMatch = WTG_BARE_SLEEP_DECLARATION.test(rawInput)
    ? ['[sleep]', undefined]
    : rawInput.trim().match(/^\[sleep(?:\s+([^\]]+))?\]$/i);

  if (sleepCommandMatch) {
    rememberPlayerCommandForRetry(rawInput);
    state.wtgSkipNextAutomaticTiming = true;
    const explicitSleepSpec = String(sleepCommandMatch[1] || '').trim();

    if (explicitSleepSpec) {
      if (state.startingTime === 'Unknown' || !parseClockTime(state.startingTime)) {
        messages.push('[Sleep duration not applied as current time is descriptive. Use [settime] to set a numeric time if needed.]');
      } else {
        const parsedSleep = parseAdvanceSpec(explicitSleepSpec);
        if (parsedSleep.error) {
          messages.push('[Invalid sleep duration. Use [sleep] or [sleep 9 hours].]');
        } else {
          const outcome = applyClockAdd(parsedSleep.add, {
            source: 'player-command',
            reason: '[sleep ' + explicitSleepSpec + ']',
            bypassEnvelope: true
          });
          if (outcome.applied <= 0) {
            messages.push('[Sleep duration could not be applied to the current clock.]');
          } else {
            const ttMarker = formatTurnTime(state.turnTime);
            messages.push(`\n\n[SYSTEM] You sleep for ${parsedSleep.summary} and wake up on ${state.currentDate} at ${state.currentTime}. [[${ttMarker}]]\n\n`);
            delete state.wtgClockUnverified;
          }
        }
      }
    } else if (state.currentTime !== 'Unknown') {
      // A bare [sleep] uses the time-of-day model and leaves the scene start alone.
      const add = getSleepDuration(state.currentTime, 'player-sleep:' + getActionCount());
      const outcome = applyClockAdd(add, {source: 'player-command', reason: '[sleep]', bypassEnvelope: true});
      const ttMarker = formatTurnTime(state.turnTime);
      messages.push(`\n\n[SYSTEM] You go to sleep and wake up on ${state.currentDate} at ${state.currentTime}. [[${ttMarker}]]\n\n`);
      if (outcome.applied <= 0) messages.push('[Sleep duration could not be applied to the current clock.]');
      delete state.wtgClockUnverified;
    } else {
      // Unknown clock: keep the fixed start and advance the day count only.
      applyClockAdd({days: 1}, {source: 'player-command', reason: '[sleep] (unknown clock)', bypassEnvelope: true});
      const ttMarker = formatTurnTime(state.turnTime);
      messages.push(`\n\n[SYSTEM] You go to sleep and wake up on ${state.currentDate} at ${state.currentTime}. [[${ttMarker}]]\n\n`);
      delete state.wtgClockUnverified;
    }
    return true;
  }

  const trimmedText = rawInput.trim();
  const bracketMatch = trimmedText.match(/^\[(.+?)\]$/);
  if (!bracketMatch) return false;

  rememberPlayerCommandForRetry(trimmedText);
  state.wtgSkipNextAutomaticTiming = true;

  const commandStr = bracketMatch[1].trim().toLowerCase();
  const parts = commandStr.split(/\s+/);
  const command = parts[0];

  if (command === 'settime') {
    handleSettimeCommand(parts, messages);
  } else if (command === 'setcurrent') {
    handleSetcurrentCommand(parts, messages);
  } else if (command === 'advance') {
    handleAdvanceCommand(parts, messages);
  } else if (command === 'reset') {
    handleResetCommand(messages);
  } else if (command === 'time') {
    if (state.currentTime && state.currentTime !== 'Unknown') {
      messages.push(`\n\n[SYSTEM] It is ${state.currentTime} on ${state.currentDate}. [[${formatTurnTime(state.turnTime)}]]\n\n`);
    } else {
      messages.push('[Current time is not established yet. Use [settime mm/dd/yyyy h:mm AM/PM] first.]');
    }
  } else {
    messages.push('[Invalid command. Available: settime, setcurrent, advance, reset, sleep, time.]');
  }
  return true;
}

function onInput_WTG(text) {
  state.turnTime = state.turnTime || Object.assign({}, ZERO_TURN_TIME);
  if (isWTGDisabled()) {
    clearPendingPlayerInput();
    delete state.wtgPendingPlayerCommand;
    return text;
  }

  ensureClockStateInitialized();
  // A deep rewind may have left the clock unverified; re-establish it before
  // any command operates on the base time.
  recoverUnverifiedClock();
  state.changed = state.changed || false;

  let modifiedText = text;
  const messages = [];
  clearPendingPlayerInput();
  delete state.wtgSkipNextAutomaticTiming;
  delete state.wtgPendingPlayerCommand;

  const rawInput = String(text || '');
  if (applyPlayerTimeCommand(rawInput, messages)) {
    modifiedText = '';
  } else if (rawInput.trim()) {
    rememberPendingPlayerInput(text);
    // A duration or a destination the player's own prose states is the same
    // clock authority as [advance]: it is paid now, in this turn, and the
    // turn is not estimated a second time.
    payPlayerTimeDeclaration(text);
  }

  if (messages.length > 0) {
    modifiedText = messages.join('\n') + (modifiedText ? '\n' + modifiedText : '');
  }
  return modifiedText;
}

/**
 * [settime] replaces the starting point and resets cumulative turn time. It is
 * not a displacement, it is a new origin, so it clears the ledger and the
 * per-turn budget instead of writing an entry.
 */
function handleSettimeCommand(parts, messages) {
  const dateStr = parts[1];
  const timeStr = parts.slice(2).join(' ');
  if (!dateStr) {
    messages.push('[Invalid date. Use command: settime mm/dd/yyyy h:mm AM/PM.]');
    return;
  }
  const parsedDate = normalizeDateInput(dateStr);
  const normalizedTime = normalizeTime(timeStr);
  if (parsedDate.error) {
    messages.push(parsedDate.error);
    return;
  }
  if (!normalizedTime) {
    messages.push(`[Invalid time: ${timeStr || '(missing)'}. Use h:mm AM/PM, HH:mm, or a configured descriptive time such as morning.]`);
    return;
  }

  state.startingDate = parsedDate.date;
  state.wtgSceneStartDate = parsedDate.date;
  state.startingTime = normalizedTime;
  state.turnTime = Object.assign({}, ZERO_TURN_TIME);
  refreshDisplayClock();

  updateAllStoryCardTimestamps(state.currentDate, state.currentTime);
  const ttMarker = formatTurnTime(state.turnTime);
  messages.push(`\n[SYSTEM] Starting date and time set to ${state.startingDate} ${state.startingTime}. [[${ttMarker}]]\n`);
  markSettimeAsInitialized();
  writeTurnData([]);
  state.wtgSkipBackfill = true;
  // The clock restarts at zero: ledger entries from the old timeline are void.
  delete state.wtgLedger;
  delete state.wtgTurnBudget;
  delete state.wtgClockUnverified;
  state.changed = true;
}

/**
 * [setcurrent] moves the current clock without touching the start. Accepted:
 *   [setcurrent mm/dd/yyyy [time]]  absolute date, optional time
 *   [setcurrent h:mm AM/PM]         time only: today if not yet passed
 *   [setcurrent H:MM]               bare hour: nearer of AM/PM
 */
function handleSetcurrentCommand(parts, messages) {
  const firstArgIsDate = /^\d{1,2}[\/\.-]\d{1,2}[\/\.-]\d{2,4}$/.test(parts[1] || '');
  let dateStr = firstArgIsDate ? parts[1] : null;
  let timeStr = firstArgIsDate ? parts.slice(2).join(' ') : parts.slice(1).join(' ');

  if (!dateStr && !timeStr) {
    messages.push('[Invalid date. Use command: setcurrent mm/dd/yyyy [time] or setcurrent h:mm AM/PM.]');
    return;
  }
  if (!state.startingDate || !state.startingTime || state.startingTime === 'Unknown' ||
    !parseClockTime(state.startingTime)) {
    messages.push('[Current date/time cannot be recalculated until a numeric starting time exists. Use [settime mm/dd/yyyy h:mm AM/PM] first.]');
    return;
  }

  let parsedDate = dateStr ? normalizeDateInput(dateStr) : null;
  const fallbackTime = parseClockTime(state.currentTime) ? state.currentTime : state.startingTime;

  // Bare H:MM without meridiem: pick the nearer of AM/PM. Must run BEFORE the
  // day roll below, which would otherwise read the bare hour as 24-hour time.
  if (timeStr && !/\b(?:am|pm)\b/i.test(timeStr) && /^\d{1,2}:\d{2}$/.test(timeStr.trim())) {
    const bare = parseTime(timeStr);
    if (bare.valid && bare.hour >= 1 && bare.hour <= 12) {
      const currentParsed = parseTime(state.currentTime);
      if (currentParsed.valid) {
        const curMinutes = currentParsed.hour * 60 + currentParsed.min;
        const amMinutes = (bare.hour === 12 ? 0 : bare.hour) * 60 + bare.min;
        const pmMinutes = (bare.hour === 12 ? 12 : bare.hour + 12) * 60 + bare.min;
        const target = Math.abs(amMinutes - curMinutes) <= Math.abs(pmMinutes - curMinutes) ? amMinutes : pmMinutes;
        timeStr = formatClockTime(Math.floor(target / 60), target % 60);
      }
    }
  }

  if (!dateStr) {
    const targetParsed = parseClockTime(timeStr);
    if (!targetParsed) {
      messages.push(`[Invalid time: ${timeStr}. Use h:mm AM/PM, HH:mm, or mm/dd/yyyy with an optional time.]`);
      return;
    }
    const currentParsed = parseTime(state.currentTime);
    const targetMinutes = targetParsed.hour * 60 + targetParsed.min;
    const currentMinutes = currentParsed.valid ? currentParsed.hour * 60 + currentParsed.min : -1;
    const dayOffset = targetMinutes <= currentMinutes ? 1 : 0;
    parsedDate = {date: advanceDate(state.currentDate, dayOffset)};
  }

  const normalizedTime = timeStr ? normalizeTime(timeStr) : fallbackTime;
  if (parsedDate && parsedDate.error) {
    messages.push(parsedDate.error);
    return;
  }
  if (!parsedDate || !parsedDate.date) {
    messages.push('[Invalid date. Use command: setcurrent mm/dd/yyyy [time] or setcurrent h:mm AM/PM.]');
    return;
  }
  if (!normalizedTime || !parseClockTime(normalizedTime)) {
    messages.push(`[Invalid time: ${timeStr || '(current time unavailable)'}. Use h:mm AM/PM, HH:mm, or omit time to keep the current clock.]`);
    return;
  }

  const before = clockString();
  const beforeAbsolute = turnTimeToApproxSeconds(state.turnTime) / 60;
  state.turnTime = getDateDiff(state.startingDate, state.startingTime, parsedDate.date, normalizedTime);
  state.currentDate = parsedDate.date;
  state.currentTime = normalizedTime;

  updateAllStoryCardTimestamps(state.currentDate, state.currentTime);
  cleanupWTGDataCardByTimestamp(state.turnTime);
  cleanupStoryCardsByTimestamp(state.currentDate, state.currentTime);
  delete state.wtgTurnBudget;

  pushLedgerEntry({
    at: hostActionCount(),
    source: 'setcurrent',
    minutes: Math.round(turnTimeToApproxSeconds(state.turnTime) / 60 - beforeAbsolute),
    reason: 'clock moved directly',
    from: before,
    to: clockString()
  });

  const ttMarker = formatTurnTime(state.turnTime);
  messages.push(`\n\n[SYSTEM] Current date/time set to ${state.currentDate} ${state.currentTime}. Elapsed turn time recalculated from start: ${ttMarker}. [[${ttMarker}]]\n\n`);
  markSettimeAsInitialized();
  delete state.wtgClockUnverified;
  state.changed = true;
}

function handleAdvanceCommand(parts, messages) {
  if (state.startingTime === 'Unknown' || !parseClockTime(state.startingTime)) {
    messages.push(`[Time advancement not applied as current time is descriptive (${state.startingTime}). Use [settime] to set a numeric time if needed.]`);
    return;
  }
  const parsedAdvance = parseAdvanceSpec(parts.slice(1).join(' '));
  if (parsedAdvance.error) {
    messages.push(parsedAdvance.error);
    return;
  }
  const outcome = applyClockAdd(parsedAdvance.add, {
    source: 'player-command',
    reason: '[advance ' + parts.slice(1).join(' ') + ']',
    bypassEnvelope: true
  });
  if (outcome.applied <= 0) {
    messages.push('[Time advancement could not be calculated from the current date/time.]');
    return;
  }
  const ttMarker = formatTurnTime(state.turnTime);
  messages.push(`\n\n[SYSTEM] Advanced ${parsedAdvance.summary}. New date/time: ${state.currentDate} ${state.currentTime}. [[${ttMarker}]]\n\n`);
  delete state.wtgClockUnverified;
}

/**
 * [reset] realigns the clock from surviving evidence: newest turn-log anchor,
 * then the most recent date/time mention in history, then the card-stamp floor.
 */
function handleResetCommand(messages) {
  const before = clockString();
  const beforeAbsolute = turnTimeToApproxSeconds(state.turnTime) / 60;
  let valid = false;

  const anchorTT = getLastTimestampFromWTGData();
  if (anchorTT) {
    state.turnTime = anchorTT;
    refreshDisplayClock();
    valid = true;
  } else {
    const newDate = getCurrentDateFromHistory('', true);
    const newTime = getCurrentTimeFromHistory('', true);
    if (newDate) {
      const parsedDate = normalizeDateInput(newDate);
      const tempTime = newTime ? normalizeTime(newTime) : state.startingTime;
      if (!parsedDate.error && tempTime && parseClockTime(tempTime)) {
        state.turnTime = getDateDiff(state.startingDate, state.startingTime, parsedDate.date, tempTime);
        state.currentDate = parsedDate.date;
        state.currentTime = tempTime;
        valid = true;
      }
    }
  }

  if (!valid) {
    const wasUnverified = Boolean(state.wtgClockUnverified);
    delete state.wtgClockUnverified;
    valid = applyCardStampFloor();
    if (!valid && wasUnverified) state.wtgClockUnverified = true;
  }

  if (!valid) {
    messages.push('[No date or time mentions found in history.]');
    return;
  }

  updateAllStoryCardTimestamps(state.currentDate, state.currentTime);
  delete state.wtgClockUnverified;
  delete state.wtgTurnBudget;

  pushLedgerEntry({
    at: hostActionCount(),
    source: 'reset',
    minutes: Math.round(turnTimeToApproxSeconds(state.turnTime) / 60 - beforeAbsolute),
    reason: 'recovered from evidence',
    from: before,
    to: clockString()
  });

  messages.push(`\n\n[SYSTEM] Date and time reset to most recent mention: ${state.currentDate} ${state.currentTime}. [[${formatTurnTime(state.turnTime)}]]\n\n`);
  state.changed = true;
}

// ============================================================================
// 19. OUTPUT HOOK
// ============================================================================

/**
 * Scans story cards for a [settime ...] command at the very beginning of a
 * scene, applies it, and removes the command from the card so it never repeats.
 */
function applyOpeningSettimeFromCards() {
  const cards = hostStoryCards();
  const scanCount = Math.min(cards.length, WTG_MAX_STORYCARDS_TO_PROCESS);
  for (let i = 0; i < scanCount; i++) {
    const card = cards[i];
    if (!card.entry) continue;
    const match = card.entry.match(/\[settime\s+(\d{1,2}[\/\.-]\d{1,2}[\/\.-]\d{2,4})\s+(.+?)\]/i);
    if (!match) continue;
    const parsedDate = normalizeDateInput(match[1]);
    const normalizedTime = normalizeTime(match[2].trim());
    if (parsedDate.error || !normalizedTime) continue;

    state.startingDate = parsedDate.date;
    state.wtgSceneStartDate = parsedDate.date;
    state.startingTime = normalizedTime;
    state.turnTime = Object.assign({}, ZERO_TURN_TIME);
    refreshDisplayClock();
    state.changed = true;

    markSettimeAsInitialized();
    writeTurnData([]);
    state.wtgSkipBackfill = true;
    updateDateTimeCard();
    getWTGSettingsCard();
    getWTGDataCard();

    card.entry = card.entry.replace(/\[settime\s+\d{1,2}[\/\.-]\d{1,2}[\/\.-]\d{2,4}\s+.+?\]/i, '').trim();
    return true;
  }
  return false;
}

/**
 * Output hook. Order matters: commands execute before the estimate (so their
 * wording is not read twice as prose), a turn the player already settled is
 * neither estimated nor allowed to run a second mover, and every move lands in
 * the ledger.
 */
function onOutput_WTG(text) {
  state.turnTime = state.turnTime || Object.assign({}, ZERO_TURN_TIME);
  let turnEstimateMinutes = 0;
  let modifiedText = text;

  if (isWTGDisabled()) {
    clearPendingPlayerInput();
    delete state.wtgPendingPlayerCommand;
    return text;
  }

  ensureClockStateInitialized();
  if (!state.settimeInitialized && hasExplicitClockInitializationMarker()) state.settimeInitialized = true;

  // At the start of a scene, a [settime ...] written in a story card may
  // establish the clock.
  if (state.startingDate === getSceneStartDate() && getActionCount() <= 1) {
    applyOpeningSettimeFromCards();
  }

  // The most recent player action, for turn classification.
  let lastAction = null;
  let actionType = 'continue';
  const items = hostHistory();
  for (let i = items.length - 1; i >= 0; i--) {
    const action = items[i];
    if (action && (action.type === 'do' || action.type === 'say' || action.type === 'story')) {
      lastAction = action;
      actionType = action.type;
      break;
    }
  }
  actionType = getHostActionType(actionType);

  const pendingPlayerInput = hasPendingPlayerInput();
  const freshPendingPlayerInput = hasFreshPendingPlayerInput();
  const playerText = pendingPlayerInput
    ? String(state.wtgPendingPlayerInputRaw || state.wtgPendingPlayerInputText || '')
    : '';

  // The input side already settled this turn's time (a command, or a duration
  // the player's prose declared). Nothing on the output side may move it again.
  let skipAutomaticTiming = Boolean(state.wtgSkipNextAutomaticTiming);

  // A retry regenerates the same action without re-running the input hook, and
  // the reconcile rolled the clock back to before the first attempt. Replay the
  // player's command or prose declaration from that action before validating
  // the echoed marker: the first attempt's marker names the post-payment clock.
  // Continue shares the count but never re-ran Input, so it must not replay.
  if (state.wtgChangeType === 'retry' && actionType !== 'continue' && !skipAutomaticTiming) {
    const savedCommand = state.wtgPendingPlayerCommand;
    if (savedCommand && savedCommand.count === hostActionCount()) {
      applyPlayerTimeCommand(savedCommand.text, []);
      delete state.wtgPendingPlayerCommand;
      skipAutomaticTiming = true;
    } else if (lastAction && normalizeActionText(lastAction.text)) {
      if (payPlayerTimeDeclaration(String(lastAction.text || ''))) skipAutomaticTiming = true;
    }
  }
  if (state.wtgPendingPlayerCommand && state.wtgPendingPlayerCommand.count !== hostActionCount()) {
    delete state.wtgPendingPlayerCommand;
  }

  // The model may echo the turn-time marker; validate it and strip it.
  const markerMatch = modifiedText.match(/\[\[(-?\d+y\d+m\d+d\d+h\d+n\d+s)\]\]\s*$/);
  const parsedTT = markerMatch ? parseTurnTime(markerMatch[1]) : null;
  let narrative = markerMatch
    ? modifiedText.replace(/\[\[-?\d+y\d+m\d+d\d+h\d+n\d+s\]\]\s*$/, '').trim()
    : modifiedText.trim();
  if (parsedTT && compareTurnTime(parsedTT, state.turnTime) !== 0) {
    narrative += '\n[Warning: Turn time metadata altered by AI. Please retry.]';
  }
  modifiedText = narrative;

  const turnStartClock = state.currentTime;
  const clockBefore = clockString();

  // "AI Time Commands" is the master switch for time taken from the model's
  // text: with it off, only the player's commands and prose declarations move
  // the clock.
  const shouldEstimateTime = areAITimeCommandsEnabled() &&
    !skipAutomaticTiming &&
    (!pendingPlayerInput || freshPendingPlayerInput) &&
    !isOpeningWindow();

  if (shouldEstimateTime) {
    const multiplier = getTimeMultiplier();
    const analysis = analyzeNarrativeTime({
      text: narrative,
      playerText,
      currentTime: turnStartClock,
      currentDate: state.currentDate
    });
    // A promise is spent when its anchor shows up. If the same passage also
    // states a time, take the larger of the two instead of dropping the promise.
    const promise = findFulfilledPromise(narrative);
    const usePromise = promise && (analysis.minutes === 0 || promise.minutes > analysis.minutes)
      ? promise : null;
    if (promise) consumeFulfilledPromise(promise);
    let mode;
    let source;
    let trace;
    let bounded;
    let calendarAdd = null;

    if (usePromise) {
      bounded = ntBound(usePromise.minutes, {
        multiplier,
        floor: WTG_MIN_TURN_MINUTES
      });
      mode = 'promise';
      source = 'promise "' + usePromise.evidence + '"';
      trace = 'promise ("' + usePromise.evidence + '" at turn #' + usePromise.at + ') -> "' +
        usePromise.anchor + '" in narration' +
        (analysis.minutes > 0 ? ', chosen over ' + analysis.minutes + ' min from text' : '') +
        (bounded.trace ? '; ' + bounded.trace : '');
      if (usePromise.add) calendarAdd = usePromise.add;
    } else if (analysis.minutes > 0 && analysis.calendar) {
      // A declared month or year is a calendar jump, not an inference: it is
      // applied at face value like a player command, so neither the envelope
      // nor the multiplier scales it.
      calendarAdd = analysis.calendar;
      bounded = {minutes: analysis.minutes, trace: '', floored: false};
      mode = 'narrative';
      source = analysis.reason;
      trace = analysis.basis;
    } else if (analysis.minutes > 0) {
      bounded = ntBound(analysis.minutes, {
        multiplier,
        floor: WTG_MIN_TURN_MINUTES,
        bypassEnvelope: analysis.bypass
      });
      mode = 'narrative';
      source = analysis.reason;
      trace = analysis.basis + (bounded.trace ? '; ' + bounded.trace : '');
      if (promise) {
        trace += '; promise "' + promise.evidence + '" spent, smaller than the text signal';
      }
    } else {
      const cpm = getCharsPerMinute();
      const rawMinutes = narrative.length / cpm;
      bounded = ntBound(rawMinutes, {
        multiplier,
        floor: WTG_MIN_TURN_MINUTES
      });
      mode = 'baseline';
      source = analysis.reason === 'no usable time signal'
        ? 'character count'
        : 'character count / ' + analysis.reason;
      trace = narrative.length + ' chars / ' + cpm + ' chars per min' +
        (multiplier !== 1 ? ' x ' + Number(multiplier).toFixed(2) : '') +
        ' = ' + bounded.minutes + ' min' +
        (bounded.trace ? '; ' + bounded.trace : '') + '; ' + analysis.reason;
    }
    if (analysis.lowerPriority > 0) {
      trace += '; ' + analysis.lowerPriority + ' lower-priority candidate(s) discarded';
    }

    turnEstimateMinutes = bounded.minutes;
    state.wtgPendingPlayerInputNeedsTiming = false;

    const ledgerSource = mode === 'narrative' ? 'narrative'
      : (mode === 'promise' ? 'promise' : 'baseline');
    if (calendarAdd) {
      applyClockAdd(calendarAdd, {
        source: ledgerSource,
        reason: source,
        bypassEnvelope: mode === 'promise' || mode === 'narrative'
      });
    } else if (bounded.minutes > 0) {
      applyClockAdd({minutes: bounded.minutes}, {
        source: ledgerSource,
        reason: source,
        bypassEnvelope: analysis.bypass
      });
    }

    const estimate = {
      mode,
      minutes: bounded.minutes,
      source,
      origin: usePromise ? 'promise' : analysis.origin,
      evidence: usePromise ? usePromise.anchor : analysis.evidence,
      trace,
      candidates: analysis.candidates,
      accepted: analysis.minutes > 0 ? 1 : 0,
      lower: analysis.lowerPriority,
      rejected: analysis.rejectedCount,
      rejectionReasons: analysis.rejectionReasons
    };
    if (isDebugMode()) {
      state.wtgLastEstimate = Object.assign({}, estimate, {
        atCount: hostActionCount(),
        clockBefore,
        clockAfter: clockString()
      });
    }
    updateWTGDebugCard();
  }

  // Durations said this turn as plans/estimates are kept for a later sentence
  // that names the same target ("to the Tiergarten" -> "at the Tiergarten").
  rememberTimePromises(narrative);

  // Every mover has already written its own ledger entry by this point: the
  // input side paid the player's declaration, a player command paid itself,
  // and the estimate paid the text. There is no arc left to top up.
  const pacingParts = [];
  const declaration = state.wtgLastDeclaration;
  const declarationCount = hostActionCount();
  // The input and output hooks can disagree by one on the action count.
  if (declaration && Number.isInteger(declaration.at) && Number.isInteger(declarationCount) &&
    declarationCount - declaration.at >= 0 && declarationCount - declaration.at <= 1) {
    pacingParts.push('player declaration -> +' + declaration.applied +
      ' min ("' + declaration.evidence + '")');
  }
  delete state.wtgLastDeclaration;
  delete state.wtgSkipNextAutomaticTiming;

  // Timestamp story cards mentioned in the combined action + response text.
  // Skipped while the clock is unverified: the clock may still move backwards
  // and a stamp written now would pin a wrong discovery date.
  if (!state.wtgClockUnverified && lastAction && hasSettimeBeenInitialized() &&
    state.currentTime !== 'Unknown') {
    const combinedText = String(lastAction.text || '') + ' ' + modifiedText;
    const cards = hostStoryCards();
    const scanCount = Math.min(cards.length, WTG_MAX_STORYCARDS_TO_PROCESS);
    for (let i = 0; i < scanCount; i++) {
      const card = cards[i];
      if (isWTGInternalCard(card)) continue;
      // Self-heal a pre-existing duplicate stamp pile before re-stamping.
      collapseDuplicateCardStamps(card);
      if (card.entry && !hasTimestamp(card) && isCardKeywordMentioned(card, combinedText)) {
        addTimestampToCard(card, `${state.currentDate} ${state.currentTime}`);
      }
    }
  }

  // Persist every visible output as a rewind anchor. Continue generations must
  // be recorded too: they can be erased without changing player actions.
  const persistedResponse = sanitizeSystemLeakage(modifiedText);
  const persistedActionType = pendingPlayerInput
    ? (state.wtgPendingPlayerInputType || actionType || 'do')
    : 'continue';
  if (normalizeActionText(persistedResponse)) {
    addTurnData(persistedActionType, playerText, persistedResponse, formatTurnTime(state.turnTime), {
      pacing: pacingParts.join('; '),
      estimate: turnEstimateMinutes
    });
  }

  if (pendingPlayerInput) clearPendingPlayerInput();

  // Refresh the visible date/time card when the clock moved, on the first
  // action, or at periodic checkpoints.
  const actionCount = getActionCount();
  if (state.changed || actionCount === 1 || actionCount % 5 === 0) {
    updateDateTimeCard();
    delete state.changed;
  }

  return ensureLeadingSpace(persistedResponse);
}
