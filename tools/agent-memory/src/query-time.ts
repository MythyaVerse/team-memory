export interface QueryTime {
  from: Date;
  to: Date;
  textPatterns: string[];
  phrase: string;
}

const DAY = 86_400_000;
const PAD = DAY / 4;
const MONTHS: Record<string, number> = {
  jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2, apr: 3, april: 3, may: 4, jun: 5, june: 5,
  jul: 6, july: 6, aug: 7, august: 7, sep: 8, sept: 8, september: 8, oct: 9, october: 9, nov: 10, november: 10,
  dec: 11, december: 11
};
const MONTH = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const ORD = "(?:st|nd|rd|th)";

const utcDay = (y: number, m: number, d: number) => new Date(Date.UTC(y, m, d));
const startOfDay = (t: Date) => utcDay(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate());
const iso = (t: Date) => t.toISOString().slice(0, 10);
const validDay = (y: number, m: number, d: number) => {
  const t = utcDay(y, m, d);
  return t.getUTCFullYear() === y && t.getUTCMonth() === m && t.getUTCDate() === d ? t : null;
};

function dayRange(first: Date, days: number, phrase: string): QueryTime {
  const patterns: string[] = [];
  for (let i = 0; i < days && i < 31; i++) patterns.push(iso(new Date(first.getTime() + i * DAY)));
  return { from: new Date(first.getTime() - PAD), to: new Date(first.getTime() + days * DAY + PAD), textPatterns: patterns, phrase };
}

function monthRange(y: number, m: number, phrase: string): QueryTime {
  const first = utcDay(y, m, 1);
  const next = utcDay(y, m + 1, 1);
  return { from: new Date(first.getTime() - PAD), to: new Date(next.getTime() + PAD), textPatterns: [`${iso(first).slice(0, 8)}`], phrase };
}

function lastOccurrence(m: number, d: number, today: Date): Date | null {
  for (let y = today.getUTCFullYear(); y >= today.getUTCFullYear() - 8; y--) {
    const t = validDay(y, m, d);
    if (t && t.getTime() <= today.getTime()) return t;
  }
  return null;
}

export function parseQueryTime(text: string | undefined, now: Date = new Date()): QueryTime | null {
  if (!text) return null;
  const s = text.toLowerCase();
  const today = startOfDay(now);
  let m: RegExpExecArray | null;

  if ((m = /\b(20\d\d)-(\d\d)-(\d\d)\b/.exec(s))) {
    const t = validDay(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    if (t) return dayRange(t, 1, m[0]);
  }
  if ((m = new RegExp(`\\b(\\d{1,2})${ORD}?\\s+(?:of\\s+)?${MONTH}\\b(?:,?\\s+(20\\d\\d))?`).exec(s))) {
    const d = Number(m[1]), mo = MONTHS[m[2]];
    const t = m[3] ? validDay(Number(m[3]), mo, d) : lastOccurrence(mo, d, today);
    if (t) return dayRange(t, 1, m[0]);
  }
  if ((m = new RegExp(`\\b${MONTH}\\s+(\\d{1,2})${ORD}?\\b(?:,?\\s+(20\\d\\d))?`).exec(s))) {
    const mo = MONTHS[m[1]], d = Number(m[2]);
    const t = m[3] ? validDay(Number(m[3]), mo, d) : lastOccurrence(mo, d, today);
    if (t) return dayRange(t, 1, m[0]);
  }
  if ((m = new RegExp(`\\b(?:on|since|by|before|after|until|from)\\s+the\\s+(\\d{1,2})${ORD}\\b`).exec(s))) {
    const d = Number(m[1]);
    for (let back = 0; back <= 2; back++) {
      const first = utcDay(today.getUTCFullYear(), today.getUTCMonth() - back, 1);
      const t = validDay(first.getUTCFullYear(), first.getUTCMonth(), d);
      if (t && t.getTime() <= today.getTime()) return dayRange(t, 1, m[0]);
    }
  }
  if ((m = /\byesterday\b/.exec(s))) return dayRange(new Date(today.getTime() - DAY), 1, m[0]);
  if ((m = /\b(?:today|this morning|tonight)\b/.exec(s))) return dayRange(today, 1, m[0]);
  if ((m = /\b(\d{1,2}|two|three|four|five|six|seven)\s+days?\s+ago\b/.exec(s))) {
    const n = Number(m[1]) || ["two", "three", "four", "five", "six", "seven"].indexOf(m[1]) + 2;
    return dayRange(new Date(today.getTime() - n * DAY), 1, m[0]);
  }
  if ((m = /\b(?:last|past|previous)\s+(\d{1,2})\s+days\b/.exec(s))) {
    const n = Math.min(Number(m[1]), 31);
    return dayRange(new Date(today.getTime() - (n - 1) * DAY), n, m[0]);
  }
  const monday = new Date(today.getTime() - ((today.getUTCDay() + 6) % 7) * DAY);
  if ((m = /\b(?:last|previous|past)\s+week\b/.exec(s))) return dayRange(new Date(monday.getTime() - 7 * DAY), 7, m[0]);
  if ((m = /\bthis\s+week\b/.exec(s))) return dayRange(monday, Math.round((today.getTime() - monday.getTime()) / DAY) + 1, m[0]);
  if ((m = /\b(?:last|previous|past)\s+month\b/.exec(s))) return monthRangeFix(today, -1, m[0]);
  if ((m = /\bthis\s+month\b/.exec(s))) return monthRangeFix(today, 0, m[0]);
  if ((m = new RegExp(`\\b(?:in|during|since|throughout)\\s+${MONTH}\\b(?:\\s+(20\\d\\d))?`).exec(s))) {
    const mo = MONTHS[m[1]];
    const y = m[2] ? Number(m[2]) : mo <= today.getUTCMonth() ? today.getUTCFullYear() : today.getUTCFullYear() - 1;
    return monthRange(y, mo, m[0]);
  }
  return null;
}

function monthRangeFix(today: Date, offset: number, phrase: string): QueryTime {
  const t = utcDay(today.getUTCFullYear(), today.getUTCMonth() + offset, 1);
  return monthRange(t.getUTCFullYear(), t.getUTCMonth(), phrase);
}
