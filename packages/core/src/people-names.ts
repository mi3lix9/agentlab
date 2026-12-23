// People's names and numbers as keys: what makes "Muhammad al-Sayed" and "محمد السيد" the same name, and "+49 170 1234567"
// and "0049 170 1234567" the same number. Pure: no I/O and no model, so the owner's address book never leaves the service.

// --- numbers --------------------------------------------------------------------------------------------------------

// Country calling codes by length; they are prefix-free (ITU E.164), so a number has one code or none.
const ONE_DIGIT = new Set(['1', '7']);
const TWO_DIGITS = new Set(
  '20 27 30 31 32 33 34 36 39 40 41 43 44 45 46 47 48 49 51 52 53 54 55 56 57 58 60 61 62 63 64 65 66 81 82 84 86 90 91 92 93 94 95 98'.split(
    ' ',
  ),
);
const THREE_DIGIT_RANGES: readonly (readonly [number, number])[] = [
  [211, 213],
  [216, 216],
  [218, 218],
  [220, 258],
  [260, 269],
  [290, 291],
  [297, 299],
  [350, 359],
  [370, 389],
  [420, 421],
  [423, 423],
  [500, 509],
  [590, 599],
  [670, 692],
  [850, 850],
  [852, 853],
  [855, 856],
  [880, 880],
  [886, 886],
  [960, 998],
];

// The calling code a run of international digits starts with ('' when none does).
export function callingCode(digits: string): string {
  if (ONE_DIGIT.has(digits.slice(0, 1))) return digits.slice(0, 1);
  if (TWO_DIGITS.has(digits.slice(0, 2))) return digits.slice(0, 2);
  const three = Number(digits.slice(0, 3));
  return THREE_DIGIT_RANGES.some(([lo, hi]) => three >= lo && three <= hi) ? digits.slice(0, 3) : '';
}

// A number as a key: `e164` is "+<digits>", `assumed` when the country code was the owner's own (a national number).
export interface Phone {
  e164: string;
  assumed: boolean;
}

const MIN_DIGITS = 8;
const MAX_DIGITS = 15;

// A WhatsApp number's digits (a JID's user part) as a phone; null when they can't be one.
export function phoneOfDigits(digits: string): Phone | null {
  return /^\d+$/.test(digits) && digits.length >= MIN_DIGITS && digits.length <= MAX_DIGITS
    ? { e164: `+${digits}`, assumed: false }
    : null;
}

// A number as a person typed it ("+49 (0) 170 123-4567", "0049 170 1234567", "0170 1234567"). One with "+" or "00" names
// its own country; a national one (a single leading 0, or ten digits in North America) takes `home`, the calling code of
// the owner's own number, and says so; anything else (no country anywhere) is no number.
export function parsePhone(text: string, home = ''): Phone | null {
  const cleaned = text
    .replace(/\(\s*0\s*\)/g, '')
    .replace(/(ext|x|dw)\.?\s*\d+\s*$/i, '')
    .trim();
  const digits = cleaned.replace(/\D/g, '');
  if (cleaned.startsWith('+')) return callingCode(digits) ? phoneOfDigits(digits) : null;
  if (digits.startsWith('00')) {
    const rest = digits.slice(2);
    return callingCode(rest) ? phoneOfDigits(rest) : null;
  }
  if (!home) return null;
  if (home === '1')
    return digits.length === 10 && !/^[01]/.test(digits) ? { e164: `+1${digits}`, assumed: true } : null;
  if (home === '7') return null;
  if (digits.startsWith('0') && !digits.startsWith('00')) {
    const full = phoneOfDigits(`${home}${digits.slice(1)}`);
    return full ? { ...full, assumed: true } : null;
  }
  return null;
}

// --- names ----------------------------------------------------------------------------------------------------------

// One word of a name, as it compares: its loose Latin spelling (or its Arabic letters), the consonants it is written
// with in either script, and the name it is a spelling of when it is a common one.
export interface Word {
  fold: string;
  arabic: boolean;
  skeleton: string;
  canon: string;
  initial: boolean; // "M" of "M. Hassan"
  article: boolean; // written with an "al-" of its own ("Al-Khatib", "الخطيب")
  bare?: Word; // "Khatib" of "Alkhatib", which counts beside a name that shows the al- is one; "Albert" has it too
}

export interface Name {
  words: Word[];
}

const ARABIC = /[؀-ۿ]/;
const ARABIC_ONLY = /^[؀-ۿ]+$/;

// Arabic letters as the consonants a Latin spelling has too: vowels and the letters that are mostly vowels have none.
const ARABIC_CONSONANTS: Record<string, string> = {
  ب: 'b',
  ت: 't',
  ث: 's',
  ج: 'j',
  ح: 'h',
  خ: 'x',
  د: 'd',
  ذ: 'z',
  ر: 'r',
  ز: 'z',
  س: 's',
  ش: 'c',
  ص: 's',
  ض: 'd',
  ط: 't',
  ظ: 'z',
  غ: 'g',
  ف: 'f',
  ق: 'k',
  ك: 'k',
  ل: 'l',
  م: 'm',
  ن: 'n',
  ه: 'h',
};

// Common names, each with the spellings people give it (Latin lowercase, Arabic as normalised below): a word in any of
// them compares as the first.
const NAME_GROUPS: readonly (readonly string[])[] = [
  ['muhammad', 'mohammed', 'mohammad', 'muhammed', 'mohamed', 'mohamad', 'muhamad', 'mohamud', 'mohd', 'محمد', 'mhmd'],
  ['ahmad', 'ahmed', 'ahmet', 'achmed', 'احمد'],
  ['omar', 'umar', 'oumar', 'omer', 'عمر'],
  ['amr', 'amro', 'عمرو'],
  ['ali', 'aly', 'علي'],
  ['hassan', 'hasan', 'حسن'],
  ['hussein', 'hussain', 'husain', 'hosein', 'hossein', 'husayn', 'حسين'],
  ['ibrahim', 'ebrahim', 'ibraheem', 'abraham', 'ابراهيم'],
  ['yusuf', 'yousef', 'youssef', 'yousuf', 'yosef', 'yussef', 'يوسف'],
  ['khalid', 'khaled', 'khaled', 'خالد'],
  ['mustafa', 'mostafa', 'moustafa', 'mustapha', 'مصطفي'],
  ['mahmoud', 'mahmood', 'mahmud', 'محمود'],
  ['abdallah', 'abdullah', 'abdulla', 'abdalla', 'abdellah', 'abdulah', 'عبدالله'],
  ['rahman', 'rahmaan', 'rahmane', 'rehman', 'رحمن'],
  ['fatima', 'fatma', 'fatimah', 'فاطمه'],
  ['aisha', 'ayesha', 'aysha', 'aicha', 'عايشه'],
  ['zainab', 'zaynab', 'zeinab', 'zaineb', 'زينب'],
  ['sara', 'sarah', 'ساره'],
  ['layla', 'laila', 'leila', 'lila', 'ليلي'],
  ['nour', 'noor', 'nur', 'نور'],
  ['karim', 'kareem', 'كريم'],
  ['tariq', 'tarek', 'tarik', 'tareq', 'طارق'],
  ['samir', 'sameer', 'سمير'],
  ['sami', 'samy', 'سامي'],
  ['hamza', 'hamzah', 'حمزه'],
  ['ziad', 'ziyad', 'zeyad', 'زياد'],
  ['bilal', 'belal', 'بلال'],
  ['mariam', 'maryam', 'meriem', 'مريم'],
  ['saleh', 'salih', 'صالح'],
  ['salah', 'صلاح'],
  ['nasser', 'naser', 'nasir', 'ناصر'],
  ['walid', 'waleed', 'وليد'],
  ['faisal', 'feisal', 'faysal', 'فيصل'],
  ['rashid', 'rasheed', 'راشد', 'رشيد'],
  ['yasmin', 'yasmine', 'yasmeen', 'jasmin', 'ياسمين'],
  ['osama', 'usama', 'اسامه'],
  ['hisham', 'hesham', 'هشام'],
  ['adel', 'adil', 'عادل'],
  ['hadi', 'hady', 'هادي'],
  ['majed', 'majid', 'maged', 'ماجد'],
  ['jamal', 'gamal', 'جمال'],
  ['mansour', 'mansur', 'mansoor', 'منصور'],
  ['suleiman', 'sulaiman', 'soliman', 'سليمان'],
  ['idris', 'driss', 'ادريس'],
  ['ismail', 'ismael', 'smail', 'اسماعيل'],
  ['zakaria', 'zakariya', 'zackaria', 'زكريا'],
  ['anas', 'انس'],
  ['maha', 'مها'],
  ['huda', 'hoda', 'هدي'],
  ['salma', 'سلمي'],
  ['rania', 'ranya', 'رانيا'],
  ['dina', 'deena', 'دينا'],
  ['lina', 'leena', 'لينا'],
  ['hana', 'hanaa', 'hanan', 'هنا', 'حنان'],
  ['mona', 'مني'],
  ['amina', 'amna', 'امينه'],
  ['sayed', 'sayyid', 'said', 'saeed', 'sayid', 'سيد', 'سعيد'],
  ['hejazi', 'hijazi', 'حجازي'],
  ['najjar', 'naggar', 'nagar', 'نجار'],
  ['haddad', 'حداد'],
  ['khoury', 'khouri', 'خوري'],
];

// A name's spellings by the form they are looked up in.
const CANON = new Map<string, string>();
for (const group of NAME_GROUPS) {
  const [first = ''] = group;
  for (const spelling of group) if (!CANON.has(spelling)) CANON.set(spelling, first);
}

// The letters the Arabic script spells one way in the names it carries: alef forms, ya, ta marbuta and hamzas.
function plainArabic(text: string): string {
  return text
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/[ىئ]/g, 'ي')
    .replace(/[ةھ]/g, 'ه')
    .replace(/ؤ/g, 'و')
    .replace(/ء/g, '')
    .replace(/ـ/g, '');
}

// A Latin word's loose spelling: the ways one name is written in Latin letters (ou/u/oo, ee/i/y, ph/f, q/k, a doubled
// letter, a closing h) fold to one.
function foldLatin(word: string): string {
  return word
    .replace(/ph/g, 'f')
    .replace(/ck/g, 'k')
    .replace(/q/g, 'k')
    .replace(/ou|oo|ow/g, 'u')
    .replace(/ee|ie|ei|ey|y/g, 'i')
    .replace(/aa/g, 'a')
    .replace(/([aeiou])h$/, '$1')
    .replace(/(.)\1+/g, '$1');
}

function skeletonLatin(fold: string): string {
  return fold
    .replace(/kh/g, 'x')
    .replace(/sh|ch/g, 'c')
    .replace(/gh/g, 'g')
    .replace(/th/g, 's')
    .replace(/dh/g, 'z')
    .replace(/[aeiouw]/g, '')
    .replace(/(.)\1+/g, '$1');
}

function skeletonArabic(word: string): string {
  return Array.from(word)
    .map((ch) => ARABIC_CONSONANTS[ch] ?? '')
    .join('')
    .replace(/(.)\1+/g, '$1');
}

// Names that begin with "Abd" (servant of): "Abd al-Rahman", "Abdulrahman", "عبد الرحمن" are one word.
const ABD = /^(?:abdul|abdel|abdal|abdu|abd)(?=[a-z]{3,}$)/;
const ABD_WORDS = new Set(['abd', 'abdul', 'abdel', 'abdal', 'abdu', 'عبد']);

const ARTICLE = 'al-';
const plain = (word: string): string => (word.startsWith(ARTICLE) ? word.slice(ARTICLE.length) : word);

// What a name is made of: the words of it that count, in order. A leading "al-"/"el-"/"ال" (the) is dropped; diacritics,
// case, punctuation and digits don't count. A word that had one says so with "al-" in front.
export function wordsOf(name: string): string[] {
  const text = plainArabic(
    name
      .normalize('NFKD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .replace(/['’‘ʻʿʾ`´]/g, ''),
  );
  const raw = text.split(/[^\p{L}]+/u).filter(Boolean);
  const words: string[] = [];
  let article = false;
  for (let i = 0; i < raw.length; i++) {
    let word = raw[i] ?? '';
    if (word === 'al' || word === 'el' || word === 'ال') {
      article = true;
      continue;
    }
    if (ARABIC_ONLY.test(word) && word.startsWith('ال') && word.length > 3) {
      word = word.slice(2);
      article = true;
    }
    // "Alsayed": an al- joined to a name the table knows (any other word starting "al" is a name of its own: Albert)
    if (/^[a-z]+$/.test(word) && /^(?:al|el)/.test(word) && !CANON.has(word) && CANON.has(word.slice(2))) {
      word = word.slice(2);
    }
    if (!CANON.has(word) && ARABIC_ONLY.test(word) && word.startsWith('عبد') && word.length > 4) {
      raw.splice(i + 1, 0, word.slice(3));
      word = 'عبد';
    }
    if (!CANON.has(word) && ABD.test(word)) {
      const cut = ABD.exec(word)?.[0] ?? '';
      raw.splice(i + 1, 0, word.slice(cut.length));
      word = 'abd';
    }
    words.push(article ? `${ARTICLE}${word}` : word);
    article = false;
  }
  // "abd" and the word after it are one name
  const joined: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i] ?? '';
    const next = words[i + 1];
    if (ABD_WORDS.has(plain(word)) && next && plain(next).length > 1) {
      joined.push(`abd+${plain(next)}`);
      i++;
    } else {
      joined.push(word);
    }
  }
  return joined;
}

function wordOf(text: string): Word {
  if (text.startsWith('abd+')) {
    const rest = wordOf(text.slice(4));
    return {
      ...rest,
      fold: `abd+${rest.fold}`,
      canon: `abd+${rest.canon || rest.fold}`,
      skeleton: `bd${rest.skeleton}`,
      initial: false,
      article: false,
    };
  }
  if (text.startsWith(ARTICLE)) return { ...wordOf(plain(text)), article: true };
  const arabic = ARABIC.test(text);
  const fold = arabic ? text : foldLatin(text);
  const canon = CANON.get(text) ?? CANON.get(fold) ?? '';
  const skeleton = arabic ? skeletonArabic(text) : skeletonLatin(fold);
  const word = { fold, arabic, skeleton, canon, initial: Array.from(text).length === 1, article: false };
  return !canon && /^(?:al|el)[a-z]{3,}$/.test(text) ? { ...word, bare: wordOf(text.slice(2)) } : word;
}

// A name as it compares.
export function nameOf(name: string): Name {
  return { words: wordsOf(name).map(wordOf) };
}

// Are these two words one? Equal spellings; spellings of one common name; across the two scripts, the same consonants; or
// one joined to the al- that the other has apart ("Alkhatib" and "Al-Khatib").
export function sameWord(a: Word, b: Word): boolean {
  if (a.bare && b.article && sameWord(a.bare, b)) return true;
  if (b.bare && a.article && sameWord(a, b.bare)) return true;
  if (a.fold === b.fold) return true;
  if (a.canon && a.canon === b.canon) return true;
  return a.arabic !== b.arabic && a.skeleton.length >= 2 && a.skeleton === b.skeleton;
}

function sameStart(initial: Word, full: Word): boolean {
  return initial.initial && !full.initial && full.fold.startsWith(initial.fold);
}

// How two names compare:
//   equal    every word equal, in order, with at least two words ("Muhammad Al-Sayed" and "محمد السيد")
//   partial  one name's words are among the other's in order, or an initial stands for a word ("Omar" and "Omar Hejazi",
//            "M. Hassan" and "Mohammed Hassan"), or a single word is equal
//   none     anything else
export type NameMatch = 'equal' | 'partial' | 'none';

export function compareNames(a: Name, b: Name): NameMatch {
  const [short, long] = a.words.length <= b.words.length ? [a.words, b.words] : [b.words, a.words];
  if (!short.length) return 'none';
  if (short.length === long.length && short.length >= 2 && short.every((w, i) => sameWord(w, long[i] as Word))) {
    return 'equal';
  }
  // every word of the shorter name in the longer one, in order (of two names as long, either way round)
  return within(short, long) || (short.length === long.length && within(long, short)) ? 'partial' : 'none';
}

function within(short: readonly Word[], long: readonly Word[]): boolean {
  let at = 0;
  for (const w of short) {
    while (at < long.length && !sameWord(w, long[at] as Word) && !sameStart(w, long[at] as Word)) at++;
    if (at >= long.length) return false;
    at++;
  }
  return true;
}

// Does a person listed as `listed` answer to the name that was asked for? Every word asked for has to be there ("Omar" finds
// "Omar Hejazi", "Omar Hejazi" never finds an "Omar"); an initial stands for a word only beside a word that is the same, and one
// in the listed name only when that name has no further word ("Omar H.", not "Omar H Khalil").
export function answersTo(asked: Name, listed: Name): boolean {
  if (!asked.words.length || asked.words.length > listed.words.length) return false;
  const short = asked.words.length === listed.words.length;
  let at = 0;
  let whole = 0;
  for (const w of asked.words) {
    const found = listed.words.findIndex(
      (l, i) => i >= at && (sameWord(w, l) || sameStart(w, l) || (short && sameStart(l, w))),
    );
    if (found === -1) return false;
    if (sameWord(w, listed.words[found] as Word)) whole++;
    at = found + 1;
  }
  return whole > 0;
}

// Is this the same name, however many words it has ("Omar" and "عمر"; the way a name typed to be looked up is exact)?
export function sameName(a: Name, b: Name): boolean {
  return (
    a.words.length > 0 && a.words.length === b.words.length && a.words.every((w, i) => sameWord(w, b.words[i] as Word))
  );
}

// The words of a name as one key, for grouping names that compare equal (any spelling of a common name is its first).
export function nameKey(name: Name): string {
  return name.words.map((w) => w.canon || w.fold).join(' ');
}

// --- how a person is shown --------------------------------------------------------------------------------------------

// A name made of marks only ("." "-" "…" or blank) is no name.
export const hasName = (name: string): boolean => /[\p{L}\p{N}]/u.test(name);

// A number as it reads: "+971501234567" as "+971 501 234 567" (the calling code, then groups of three).
export function formatPhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  if (!digits) return '';
  const code = callingCode(digits);
  const rest = digits.slice(code.length).replace(/(\d{3})(?=\d)/g, '$1 ');
  return `+${[code, rest].filter(Boolean).join(' ')}`;
}

// What an identity is called where it is shown: the name its app gave, else its @handle, else its number, else that
// nobody knows it ("Unknown WhatsApp contact"); an id is never a name.
export function shownName(who: { name: string; handle: string; phone: string }, app: string): string {
  const name = who.name.trim();
  if (hasName(name)) return name;
  return who.handle || formatPhone(who.phone) || `Unknown ${app} contact`;
}
