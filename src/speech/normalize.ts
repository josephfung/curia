// normalize.ts — spoken form of the text a local voice reads (#2470).
//
// Cartesia does this on its side. Pocket reads digits but garbles an email and
// drops a phone digit without it, and Moonshine's G2P reads a bare "a" as the
// article, so the letter A is spelled "ae". Applied before the text is sent.

const ONES = [
  'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen',
];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const ORDINAL_IRREGULAR: Record<string, string> = {
  one: 'first', two: 'second', three: 'third', five: 'fifth', eight: 'eighth', nine: 'ninth', twelve: 'twelfth',
};
const MONTHS = 'January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec';
const LETTERS: Record<string, string> = {
  a: 'ae', b: 'bee', c: 'see', d: 'dee', e: 'ee', f: 'eff', g: 'jee', h: 'aitch',
  i: 'eye', j: 'jay', k: 'kay', l: 'el', m: 'em', n: 'en', o: 'oh', p: 'pee', q: 'cue',
  r: 'ar', s: 'ess', t: 'tee', u: 'you', v: 'vee', w: 'double you', x: 'ex', y: 'why', z: 'zee',
};

export function cardinal(n: number): string {
  if (n < 0) return `minus ${cardinal(-n)}`;
  if (n < 20) return ONES[n] ?? String(n);
  if (n < 100) {
    const tens = Math.floor(n / 10);
    const ones = n % 10;
    return TENS[tens] + (ones ? `-${ONES[ones]}` : '');
  }
  if (n < 1000) {
    const hundreds = Math.floor(n / 100);
    const rest = n % 100;
    return `${ONES[hundreds]} hundred${rest ? ` ${cardinal(rest)}` : ''}`;
  }
  for (const [size, word] of [[1_000_000_000, 'billion'], [1_000_000, 'million'], [1000, 'thousand']] as const) {
    if (n >= size) {
      const quotient = Math.floor(n / size);
      const rest = n % size;
      return `${cardinal(quotient)} ${word}${rest ? ` ${cardinal(rest)}` : ''}`;
    }
  }
  return String(n);
}

export function ordinal(n: number): string {
  const words = cardinal(n);
  const lastSpace = words.lastIndexOf(' ');
  const lastHyphen = words.lastIndexOf('-');
  const splitAt = Math.max(lastSpace, lastHyphen);
  const head = splitAt >= 0 ? words.slice(0, splitAt) : '';
  const last = splitAt >= 0 ? words.slice(splitAt + 1) : words;
  const sep = splitAt === lastHyphen && lastHyphen > lastSpace ? '-' : ' ';
  let spoken = last;
  if (ORDINAL_IRREGULAR[last]) spoken = ORDINAL_IRREGULAR[last];
  else if (last.endsWith('y')) spoken = `${last.slice(0, -1)}ieth`;
  else spoken = `${last}th`;
  return head ? `${head}${sep}${spoken}` : spoken;
}

function year(n: number): string {
  if (n >= 2000 && n <= 2009) return cardinal(n);
  const hi = Math.floor(n / 100);
  const lo = n % 100;
  if (lo === 0) return `${cardinal(hi)} hundred`;
  return `${cardinal(hi)} ${lo < 10 ? `oh ${ONES[lo]}` : cardinal(lo)}`;
}

function digits(value: string): string {
  return [...value].filter((c) => c >= '0' && c <= '9').map((c) => ONES[Number(c)]).join(' ');
}

function spell(value: string): string {
  return [...value].filter((c) => c.trim()).map((c) => LETTERS[c.toLowerCase()] ?? c).join(' ');
}

function time(hour: number, minute: string | undefined, ampm: string | undefined): string {
  let out = cardinal(hour);
  if (minute && minute !== '00') {
    out += minute.startsWith('0') ? ` oh ${ONES[Number(minute)]}` : ` ${cardinal(Number(minute))}`;
  } else if (minute === '00' && !ampm) {
    out += " o'clock";
  }
  if (ampm) out += ` ${spell(ampm.replaceAll('.', '').toLowerCase())}`;
  return out;
}

function emailPart(value: string): string {
  const spaced = value.replaceAll('.', ' dot ').replaceAll('_', ' underscore ').replaceAll('-', ' dash ');
  const withDigits = spaced.replace(/\d+/g, (d) => digits(d));
  return withDigits.replace(/\b[A-Za-z]{1,2}\b/g, (word) => {
    const lower = word.toLowerCase();
    return lower === 'at' || lower === 'dot' ? word : spell(word);
  });
}

function email(user: string, domain: string): string {
  const labels = domain.split('.');
  const tld = labels[labels.length - 1] ?? '';
  const spokenTld = ['com', 'org', 'net', 'edu', 'gov', 'io'].includes(tld.toLowerCase()) ? tld : spell(tld);
  const spoken = [...labels.slice(0, -1).map(emailPart), spokenTld];
  return `${emailPart(user)} at ${spoken.join(' dot ')}`;
}

/** The words a local voice should read. The input is not modified in place. */
export function normalizeSpeech(text: string): string {
  let t = text;
  t = t.replace(/\b([\w.+-]+)@([\w-]+(?:\.[\w-]+)+)\b/g, (_m, user: string, domain: string) => email(user, domain));
  t = t.replace(/(?<!\w)(?:\+?1[ .-]?)?\(?\d{3}\)?[ .-]\d{3}[ .-]\d{4}\b/g, (phone) => {
    const groups = phone.match(/\d+/g) ?? [];
    return groups.map(digits).join(', ');
  });
  t = t.replace(/\$(\d[\d,]*)(?:\.(\d{2}))?/g, (_m, whole: string, cents: string | undefined) => {
    const amount = Number(whole.replaceAll(',', ''));
    let out = `${cardinal(amount)} ${amount === 1 ? 'dollar' : 'dollars'}`;
    if (cents && Number(cents)) out += ` and ${cardinal(Number(cents))} cents`;
    return out;
  });
  t = t.replace(/\b(\d{1,2})(?::(\d{2}))?\s*([AaPp]\.[Mm]\.|[AaPp][Mm]\b)/g, (_m, hour: string, minute: string | undefined, ampm: string) => (
    time(Number(hour), minute, ampm)
  ));
  t = t.replace(/\b(\d{1,2}):(\d{2})\b/g, (_m, hour: string, minute: string) => time(Number(hour), minute, undefined));
  t = t.replace(/\b(\d+)(st|nd|rd|th)\b/g, (_m, n: string) => ordinal(Number(n)));
  t = t.replace(new RegExp(`\\b(${MONTHS})\\.? (\\d{1,2})\\b`, 'g'), (_m, month: string, day: string) => (
    `${month} ${ordinal(Number(day))}`
  ));
  t = t.replace(/\b(1[5-9]\d\d|20\d\d)\b/g, (_m, n: string) => year(Number(n)));
  t = t.replace(/\b(?=\w*\d)(?=\w*[A-Za-z])[A-Za-z0-9]+\b/g, (code) => (
    [...code].map((c) => (c >= '0' && c <= '9' ? ONES[Number(c)] : LETTERS[c.toLowerCase()] ?? c)).join(' ')
  ));
  t = t.replace(/(\d+(?:\.\d+)?)%/g, '$1 percent');
  t = t.replace(/\b(\d[\d,]*)\.(\d+)\b/g, (_m, whole: string, frac: string) => (
    `${cardinal(Number(whole.replaceAll(',', '')))} point ${digits(frac)}`
  ));
  t = t.replace(/\b\d[\d,]*\b/g, (n) => cardinal(Number(n.replaceAll(',', ''))));
  return t;
}
