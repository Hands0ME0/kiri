/*
 * Kiri Nudge — напоминания из переписки.
 *
 * Как работает:
 *  1. Через «Автоматизацию чатов» Telegram присылает серверу каждое сообщение из личных чатов (это же подключение
 *     использует Echo, Telegram разрешает только одного такого бота). Nudge смотрит только на ВАШИ сообщения.
 *  2. Если вы написали что-то вроде «хорошо, договорились в 10» или «скину завтра», Nudge понимает время
 *     и ставит напоминание. В чат с ботом приходит тихое сообщение «Напомню…» с кнопкой «Отменить».
 *  3. Раз в минуту Cloudflare будит сервер (Cron Trigger), и бот присылает напоминания, которым пора.
 *  4. Можно написать боту и напрямую: «напомни завтра в 9 позвонить в банк».
 *  5. Готовое напоминание можно поправить сообщением боту: «за 50 минут», «на 20 минут раньше», «поставь на 13:30».
 *
 * Время понимается своими правилами, без нейросети: это быстро, бесплатно и предсказуемо.
 */

const DEFAULTS = { enabled: 1, lead: 15, tz: 'Europe/Moscow', morning: 10 };

export const NUDGE_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS nudges (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id INTEGER NOT NULL, chat_id INTEGER, chat_name TEXT, msg_id INTEGER,
    text TEXT, what TEXT, event_at INTEGER, due_at INTEGER NOT NULL, has_time INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'pending', source TEXT NOT NULL DEFAULT 'chat',
    notice_id INTEGER, created_at INTEGER, sent_at INTEGER)`,
  `CREATE INDEX IF NOT EXISTS nudges_due ON nudges (status, due_at)`,
  `CREATE INDEX IF NOT EXISTS nudges_msg ON nudges (owner_id, chat_id, msg_id)`,
  `CREATE TABLE IF NOT EXISTS nudge_prefs (owner_id INTEGER PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 1,
    lead INTEGER NOT NULL DEFAULT 15, tz TEXT, morning INTEGER NOT NULL DEFAULT 10)`,
  // Какое сообщение бота про какое напоминание: чтобы на него можно было ответить «за 50 минут».
  `CREATE TABLE IF NOT EXISTS nudge_msgs (owner_id INTEGER NOT NULL, message_id INTEGER NOT NULL, nudge_id INTEGER NOT NULL, PRIMARY KEY (owner_id, message_id))`,
];

/* ================= Разбор времени ================= */

const MONTHS = ['январ', 'феврал', 'март', 'апрел', 'ма', 'июн', 'июл', 'август', 'сентябр', 'октябр', 'ноябр', 'декабр'];
const MONTH_RE = '(января|февраля|марта|апреля|мая|июня|июля|августа|сентября|октября|ноября|декабря)';
const WEEKDAYS = [
  ['воскресенье', 'воскресенья', 'воскресеньям', 'вс'],
  ['понедельник', 'понедельника', 'пн'],
  ['вторник', 'вторника', 'вт'],
  ['среду', 'среда', 'среды', 'ср'],
  ['четверг', 'четверга', 'чт'],
  ['пятницу', 'пятница', 'пятницы', 'пт'],
  ['субботу', 'суббота', 'субботы', 'сб'],
];
const NUM_WORDS = {
  одну: 1, один: 1, одна: 1, две: 2, два: 2, пару: 2, три: 3, четыре: 4, пять: 5, шесть: 6, семь: 7, восемь: 8,
  девять: 9, десять: 10, пятнадцать: 15, двадцать: 20, тридцать: 30, сорок: 40, пятьдесят: 50,
};
const ORDINALS = {
  первого: 1, второго: 2, третьего: 3, четвертого: 4, пятого: 5, шестого: 6, седьмого: 7, восьмого: 8,
  девятого: 9, десятого: 10, одиннадцатого: 11, двенадцатого: 12,
};
// Слова, по которым понятно, что человек о чём-то договорился или что-то пообещал.
const CUE = /договорил|договорим|давай|созвон|встрет|встреч|увидимся|буду|будем|приеду|приедем|подъеду|заеду|зайду|выйду|выезжа|напомн|напишу|позвоню|наберу|скину|пришлю|отправлю|сделаю|в силе|(^|[^а-я])ок([^а-я]|$)|окей|хорошо|ладно|жду|заберу|успею|обещаю|постараюсь|планир|запиш|забронир|приду|придем|подойду|освобожусь|перезвоню|отвечу|проверю|посмотрю|гляну|верну|отдам|оплачу|переведу|куплю|принесу|захвачу|забегу|созвонимся|договор|решим|обсудим|покажу|отпишусь|маякну|подъедем|едем|идем|пойдем|поедем|норм|подойдет|удобно|согласен|согласна|супер|отлично|точно|(^|[^а-я])го([^а-я]|$)|(^|[^а-я])идет([^а-я]|$)/;
// «Не могу в среду» — это отказ, а не договорённость.
const REFUSE = /не (могу|смогу|получится|выйдет|успею|успеваю|приду|буду)|занят|отмен|перенес/;
// После «в 10» стоит единица измерения — значит, это не время («в 10 раз», «на 5 минут», «в 3 классе»).
const NOT_TIME_AFTER = /^\s*(раз|лет|год|процент|%|руб|р\.|₽|\$|€|шт|км|кг|кило|грамм|гр|человек|чел|минут|мин|сек|этаж|класс|кв|тыс|млн|метр|м\b|см|мм|литр|градус|°|сери|сезон|дн|день|недел|месяц|числ|штук|ряд|мест|страниц|стр|пункт|глав|урок|задач|упражн)/;

const lc = s => String(s || '').toLowerCase().replace(/ё/g, 'е');
// В JS «\b» не работает с русскими буквами, поэтому границы слова проверяем сами.
const W = '(?:^|[^а-яa-z0-9])';
const WE = '(?=$|[^а-яa-z0-9])';

/* Часовой пояс: Cloudflare работает в UTC, а «в 10» — это 10 по времени владельца. */
function tzOffsetMin(tz, ms) {
  try {
    const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
    const p = Object.fromEntries(f.formatToParts(new Date(ms)).map(x => [x.type, x.value]));
    return Math.round((Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second) - Math.floor(ms / 1000) * 1000) / 60000);
  } catch (e) { return 180; }
}
function local(ms, tz) {
  const d = new Date(ms + tzOffsetMin(tz, ms) * 60000);
  return { y: d.getUTCFullYear(), mo: d.getUTCMonth(), d: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes(), wd: d.getUTCDay() };
}
function fromLocal(y, mo, d, h, mi, tz) {
  const guess = Date.UTC(y, mo, d, h, mi);
  let t = guess - tzOffsetMin(tz, guess) * 60000;
  const off2 = tzOffsetMin(tz, t);
  t = guess - off2 * 60000;
  return t;
}

/**
 * Находит в тексте момент времени.
 * Возвращает { at (мс, когда событие), hasTime (названо ли время суток), relative (через N…), phrase } или null.
 * opts.strict — нужно ли слово-договорённость (для сообщений собеседникам; в чате с ботом не нужно).
 */
export function parseWhen(text, nowMs, tz, opts = {}) {
  const s = lc(text);
  if (!s.trim()) return null;
  const explicit = /напомн/.test(s);
  if (opts.strict && !explicit && (!CUE.test(s) || REFUSE.test(s))) return null;
  const morning = opts.morning ?? DEFAULTS.morning;
  const n = local(nowMs, tz);
  const found = [];

  // --- «через 15 минут», «через полчаса», «через 2 часа», «через 3 дня»
  let m = new RegExp(W + 'через\\s+(?:(\\d+(?:[.,]5)?|' + Object.keys(NUM_WORDS).join('|') + '|полтора|полторы)\\s+)?(полчаса|минут[уы]?|мин|час(?:а|ов)?|дн(?:я|ей)|день|сутки|недел[юиь]|месяц(?:а|ев)?)' + WE).exec(s);
  if (m) {
    let k = m[1] == null ? 1 : (m[1] === 'полтора' || m[1] === 'полторы') ? 1.5 : NUM_WORDS[m[1]] ?? parseFloat(m[1].replace(',', '.'));
    const u = m[2];
    if (u === 'полчаса') { k = 30; }
    const unitMin = u === 'полчаса' ? 1 : /^мин/.test(u) ? 1 : /^час/.test(u) ? 60 : /^(дн|день|сутки)/.test(u) ? 1440 : /^недел/.test(u) ? 10080 : 43200;
    if (k > 0 && k * unitMin <= 366 * 1440) {
      if (unitMin < 1440) return { at: nowMs + Math.round(k * unitMin) * 60000, hasTime: true, relative: true, phrase: m[0].trim() };
      found.push({ kind: 'days', days: Math.round(k * unitMin / 1440), phrase: m[0].trim() });
    }
  }

  // --- Время суток: «в 10», «в 10:30», «к 7 вечера», «в 18.00», «в половине восьмого», «в полдень», «вечером»
  let time = null;
  m = new RegExp(W + '(?:в|во|к|на|до|около|часов в|часам к)?\\s*(?:пол|половине)\\s*(' + Object.keys(ORDINALS).join('|') + ')' + WE).exec(s);
  if (m) time = { h: ORDINALS[m[1]] - 1, mi: 30, sure: true, phrase: m[0].trim() };
  if (!time) {
    m = new RegExp(W + '(в|к|на|до|около|часам к)?\\s*([01]?\\d|2[0-3])[:.]([0-5]\\d)' + WE + '(?:\\s*(утра|дня|вечера|ночи))?').exec(s);
    if (m && (m[1] || !/\d[.,]\d\d\s*(руб|р|₽|\$|€|%|кг|км|м|л)/.test(s.slice(m.index, m.index + m[0].length + 6)))) {
      time = { h: +m[2], mi: +m[3], part: m[4], sure: true, phrase: m[0].trim() };
    }
  }
  if (!time) {
    const re = new RegExp(W + '(в|к|на|до|около|часам к)\\s*(\\d{1,2})(?:\\s*(?:час(?:а|ов)?|ч))?(?:\\s*(утра|дня|вечера|ночи))?' + WE, 'g');
    while ((m = re.exec(s))) {
      const h = +m[2];
      const after = s.slice(m.index + m[0].length);
      if (h > 23) continue;
      if (!m[3] && NOT_TIME_AFTER.test(after)) continue;
      // «на 5» без «часов» — почти всегда не время («на 5 человек» уже отсеяли, но «на 5 баллов» и т. п.)
      if (m[1] === 'на' && !m[3] && !/час/.test(m[0])) continue;
      if (/^\s*[-–]\s*\d/.test(after) && !m[3]) continue; // «в 2-3 раза»
      time = { h, mi: 0, part: m[3], sure: !!m[3] || /час/.test(m[0]), phrase: m[0].trim() };
      break;
    }
  }
  if (!time) {
    m = new RegExp(W + '(в\\s+)?(полдень|полночь|утром|днем|вечером|ночью|с утра|к вечеру|к обеду|в обед)' + WE).exec(s);
    if (m) {
      const map = { полдень: [12, 0], полночь: [23, 59], утром: [morning, 0], 'с утра': [morning, 0], днем: [13, 0], 'в обед': [13, 0], 'к обеду': [12, 0], вечером: [19, 0], 'к вечеру': [18, 0], ночью: [23, 0] };
      const [h, mi] = map[m[2]] || map[(m[1] || '').trim() + ' ' + m[2]] || [morning, 0];
      time = { h, mi, part: null, sure: true, soft: true, phrase: m[0].trim() };
    }
  }
  if (time && time.part) {
    if ((time.part === 'дня' || time.part === 'вечера') && time.h < 12) time.h += 12;
    if (time.part === 'ночи' && time.h === 12) time.h = 0;
    if (time.part === 'утра' && time.h === 12) time.h = 0;
  }

  // --- День: сегодня / завтра / послезавтра / в пятницу / 25 декабря / 25.12
  let day = null;
  if (new RegExp(W + 'послезавтра' + WE).test(s)) day = { add: 2 };
  else if (new RegExp(W + 'завтра' + WE).test(s)) day = { add: 1 };
  else if (new RegExp(W + '(сегодня|сегодняшн)' + WE).test(s)) day = { add: 0, today: true };
  if (!day) {
    m = new RegExp(W + '(\\d{1,2})\\s+' + MONTH_RE + WE).exec(s);
    if (m) {
      const mo = MONTHS.findIndex(p => m[2].startsWith(p));
      day = { date: [+m[1], mo] };
    }
  }
  if (!day) {
    m = new RegExp(W + '([0-3]?\\d)[./]([01]?\\d)(?:[./](\\d{2,4}))?' + WE).exec(s);
    if (m && +m[2] >= 1 && +m[2] <= 12 && +m[1] >= 1 && +m[1] <= 31 && !(time && time.phrase.includes(m[0].trim()))) {
      day = { date: [+m[1], +m[2] - 1, m[3] ? (+m[3] < 100 ? 2000 + +m[3] : +m[3]) : null] };
    }
  }
  if (!day) {
    for (let wd = 0; wd < 7 && !day; wd++) {
      for (const w of WEEKDAYS[wd]) {
        if (w.length <= 2) continue; // «пн», «вт» слишком легко спутать с другими словами
        if (new RegExp(W + w + WE).test(s)) { day = { wd }; break; }
      }
    }
  }
  const rel = found.find(f => f.kind === 'days');
  if (!day && rel) day = { add: rel.days };

  if (!day && !time) return null;
  // «Сегодня» без часа в переписке слишком расплывчато («иду гулять сегодня»): напоминание не ставим.
  if (opts.strict && !explicit && !time && day && day.today) return null;
  // Без слова-договорённости «в 10» в одиночку слишком часто бывает не про встречу.
  if (opts.strict && !explicit && time && !time.sure && !day && !CUE.test(s)) return null;

  // Собираем дату.
  let y = n.y, mo = n.mo, d = n.d;
  let dayFixed = false;
  if (day) {
    dayFixed = true;
    if (day.add != null) d += day.add;
    else if (day.wd != null) { let diff = (day.wd - n.wd + 7) % 7; d += diff; day.sameWd = diff === 0; }
    else if (day.date) {
      [d, mo] = day.date; y = day.date[2] || n.y;
      if (!day.date[2] && Date.UTC(y, mo, d) < Date.UTC(n.y, n.mo, n.d)) y += 1;
    }
  }
  let h, mi;
  const hasTime = !!time;
  if (time) { h = time.h; mi = time.mi; } else { h = morning; mi = 0; }

  // «В 3» без «дня/ночи» — почти всегда 15:00, а не 3 ночи.
  if (time && !time.part && !time.soft && time.h >= 1 && time.h <= 6) h += 12;

  let at = fromLocal(y, mo, d, h, mi, tz);
  if (time && !time.part && !time.soft && h >= 7 && h <= 9 && at <= nowMs && (!dayFixed || day.today)) {
    // «в 8», когда утро уже прошло: скорее всего, 20:00. А «в 10» днём — это завтра в 10, а не 22:00.
    const pm = fromLocal(y, mo, d, h + 12, mi, tz);
    if (pm > nowMs) at = pm;
  }
  if (at <= nowMs) {
    if (!dayFixed) at = fromLocal(y, mo, d + 1, h, mi, tz);
    else if (day.wd != null && day.sameWd) at = fromLocal(y, mo, d + 7, h, mi, tz);
    else if (!hasTime && day.add === 0) at = nowMs + 3600 * 1000; // «сегодня» без времени, а утро уже прошло — через час
    else return null; // время в прошлом: «вчера в 10», «сегодня в 8» вечером
  }
  const phrase = [time && time.phrase, day && (rel ? rel.phrase : null)].filter(Boolean).join(' ');
  return { at, hasTime, relative: false, dayFixed, phrase };
}

/* ================= Разбор правок: «за 50 минут», «на 20 минут раньше» ================= */

const NUM = '\\d{1,4}(?:[.,]5)?|полтора|полторы|' + Object.keys(NUM_WORDS).join('|');
const MIN = '(?:минут[уы]?|мин|м)', HOUR = '(?:час(?:а|ов|ик)?|ч)';
const UNIT = `(${MIN}|${HOUR}|дн(?:я|ей)|день|сутки|суток|недел[юиь])`;
const num = w => (/^полтор/.test(w) ? 1.5 : NUM_WORDS[w] ?? parseFloat(w.replace(',', '.')));
const unitMin = u => (/^м/.test(u) ? 1 : /^ч/.test(u) ? 60 : /^недел/.test(u) ? 10080 : 1440);
// Слова, которые не меняют смысл правки. Если осталось что-то ещё, это уже не правка, а новое напоминание.
const FILLER = new Set(('поставь поставить перестав переставь перенеси перенести перенесли сдвинь сдвинуть сдвинули отложи отложить измени исправь сделай напомни напоминай напомнить напоминание '
  + 'мне меня давай лучше пожалуйста плиз чтобы чтоб можешь можно это его нужно надо хочу до встречи встречу встреча записи запись события начала примерно где-то где то ну а и не нет на за к по '
  + 'например примеру всегда умолчанию обычно теперь заранее тогда там ок вот раньше пораньше позже попозже позднее время мало').split(' '));
const tokens = t => t.split(/[^а-яa-z0-9#:-]+/).filter(x => /[а-яa-z0-9#]/.test(x));
const fillerOnly = t => tokens(t).every(x => FILLER.has(x));

/**
 * Понимает правку времени. Возвращает null или
 * { min, dir: 'lead' (за N до события) | 'earlier' | 'later', za, event (сдвинулась сама встреча), always, rem, only }.
 */
export function parseEdit(text) {
  // «не за 15, а за 50 минут» — то, от чего отказались, убираем.
  const s = lc(text).trim().replace(new RegExp(`(?<![а-я])не\\s+за\\s+(?:${NUM})\\s*(?:${UNIT})?${WE}`), ' ').trim();
  if (!s || s.length > 1000) return null;
  const dir = new RegExp(W + '(раньше|пораньше)' + WE).test(s) ? 'earlier' : new RegExp(W + '(позже|попозже|позднее)' + WE).test(s) ? 'later' : null;
  // Прячем время на часах («в 14 часов 15 минут») и «через 2 часа»: это не «за сколько».
  const hide = (t, re) => t.replace(new RegExp(re, 'g'), x => '#'.repeat(x.length));
  let t = hide(s, `(?<![а-яa-z0-9])(?:в|к)\\s+(?:\\d{1,2}\\s*${HOUR}(?:\\s*\\d{1,2}\\s*${MIN})?|час)${WE}`);
  t = hide(t, `(?<![а-яa-z0-9])через\\s+(?:(?:${NUM})\\s+)?(?:полчаса|${UNIT})${WE}`);
  if (!dir) t = hide(t, `(?<![а-яa-z0-9])на\\s+\\d{1,2}\\s*${HOUR}${WE}`);

  const B = '(?<![а-яa-z0-9:.,])';
  let min = null, m;
  if ((m = new RegExp(`${B}(?:(${NUM})\\s*)?${HOUR}\\s*(?:и\\s+)?(${NUM})\\s*${MIN}${WE}`).exec(t))) min = (m[1] ? num(m[1]) : 1) * 60 + num(m[2]);
  else if ((m = new RegExp(`${B}(${NUM})\\s*${UNIT}${WE}`).exec(t))) min = num(m[1]) * unitMin(m[2]);
  else if ((m = new RegExp(`${B}(минут|мин|часа|часов)\\s+(${NUM})${WE}`).exec(t))) min = num(m[2]) * unitMin(m[1]); // «за минут 50»
  else if ((m = new RegExp(`${B}(полчаса|час|часик|день|сутки|неделю)${WE}`).exec(t))) min = m[1] === 'полчаса' ? 30 : unitMin(m[1]);
  else if ((m = new RegExp(`${B}(\\d{1,3})(?![0-9:.,])${WE}`).exec(t))) {
    // Просто число: «за 50», «на 20 раньше», «50». Без «за» маленькое число может быть часом («на 18»).
    const za = /(^|[^а-я])за\s*$/.test(t.slice(0, m.index));
    const rest = t.slice(0, m.index) + ' ' + t.slice(m.index + m[0].length);
    if (/(^|[^а-я])в\s*$/.test(t.slice(0, m.index)) || !fillerOnly(rest) || !(za || dir || +m[1] > 23)) return null;
    min = +m[1];
  }
  if (!(min > 0) || min > 30 * 1440) return null;
  min = Math.round(min);
  const za = /(^|[^а-я])за\s*$/.test(t.slice(0, m.index)) || /(^|[^а-я])за\s+$/.test(t.slice(0, m.index + 1));
  const cutOut = x => x.slice(0, m.index) + ' ' + x.slice(m.index + m[0].length);
  const push = /перенес|сдвин|отложи/.test(s);
  return {
    min, za, dir: za ? 'lead' : dir || (push ? 'later' : 'lead'),
    event: !za && /перенесли|сдвинули/.test(s),
    always: new RegExp(W + '(всегда|обычно|по умолчанию)' + WE).test(s),
    rem: cutOut(s), only: fillerOnly(cutOut(t)),
  };
}

// Новое напоминание: время события и, если сказано, за сколько напомнить («запись в 14:15, напомни за 50 минут»).
function readNew(text, prefs, strict) {
  const opts = { strict, morning: prefs.morning };
  const ed = !strict || /напомн/i.test(text) ? parseEdit(text) : null;
  if (ed && ed.za) {
    const p = parseWhen(ed.rem, Date.now(), prefs.tz, opts);
    if (p) return { p, lead: ed.min };
  }
  const p = parseWhen(text, Date.now(), prefs.tz, opts);
  return p ? { p } : null;
}

/* Когда присылать: к встрече с точным временем — заранее (за lead минут), остальное — ровно в срок. */
function dueFor(p, prefs, explicit, nowMs, lead) {
  const want = lead ?? (!p.hasTime || p.relative || explicit ? 0 : prefs.lead);
  // Если до встречи осталось меньше, чем просили, берём ближайшее, что ещё успеваем.
  for (const l of [want, ...[30, 15, 10, 5].filter(x => x < want)]) {
    if (l && p.at - l * 60000 > nowMs + 60000) return p.at - l * 60000;
  }
  return p.at;
}

/* ================= Подписи ================= */

const WD_SHORT = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];
const MON_SHORT = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
export function whenLabel(ms, tz, nowMs) {
  const a = local(ms, tz), n = local(nowMs, tz);
  const hm = `${a.h}:${String(a.mi).padStart(2, '0')}`;
  const days = Math.round((Date.UTC(a.y, a.mo, a.d) - Date.UTC(n.y, n.mo, n.d)) / 86400000);
  const dayStr = days === 0 ? 'сегодня' : days === 1 ? 'завтра' : days === 2 ? 'послезавтра'
    : `${WD_SHORT[a.wd]}, ${a.d} ${MON_SHORT[a.mo]}${a.y !== n.y ? ' ' + a.y : ''}`;
  return `${dayStr} в ${hm}`;
}
function inLabel(ms, nowMs) {
  const min = Math.round((ms - nowMs) / 60000);
  if (min <= 0) return 'сейчас';
  if (min < 60) return `через ${min} мин`;
  const h = Math.floor(min / 60), r = min % 60;
  if (h < 24) return `через ${h} ч${r ? ' ' + r + ' мин' : ''}`;
  return '';
}

export function durLabel(min) {
  if (min < 60) return `${min} мин`;
  if (min % 1440 === 0) return `${min / 1440} дн`;
  const h = Math.floor(min / 60), r = min % 60;
  return min === 60 ? 'час' : `${h} ч${r ? ' ' + r + ' мин' : ''}`;
}
// «сегодня в 13:25, за 50 мин до 14:15»
function dueLabel(row, tz, nowMs = Date.now()) {
  const due = whenLabel(row.due_at * 1000, tz, nowMs), ev = whenLabel(row.event_at * 1000, tz, nowMs);
  const lead = Math.round((row.event_at - row.due_at) / 60);
  if (lead <= 0) return due;
  const [dDay] = due.split(' в '), [eDay, eTime] = ev.split(' в ');
  return `${due}, за ${durLabel(lead)} до ${dDay === eDay ? eTime : eDay + ', ' + eTime}`;
}

/* ================= Настройки ================= */

async function getPrefs(env, owner) {
  const r = await env.DB.prepare('SELECT * FROM nudge_prefs WHERE owner_id = ?').bind(owner).first();
  return { ...DEFAULTS, ...(r || {}), tz: (r && r.tz) || DEFAULTS.tz };
}

async function savePrefs(env, owner, p) {
  await env.DB.prepare(`INSERT INTO nudge_prefs (owner_id, enabled, lead, tz, morning) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(owner_id) DO UPDATE SET enabled = excluded.enabled, lead = excluded.lead, tz = excluded.tz, morning = excluded.morning`)
    .bind(owner, p.enabled, p.lead, p.tz, p.morning).run();
}

/* ================= Создание напоминаний ================= */

async function create(env, h, owner, prefs, { chatId, chatName, msgId, text, source, p, lead, explicit }) {
  const nowMs = Date.now();
  const due = dueFor(p, prefs, explicit, nowMs, lead);
  if (p.at - nowMs < 2 * 60000 && !p.relative) return null; // событие через минуту — напоминать поздно
  const r = await env.DB.prepare(`INSERT INTO nudges (owner_id, chat_id, chat_name, msg_id, text, event_at, due_at, has_time, source, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`)
    .bind(owner, chatId ?? null, chatName || null, msgId ?? null, String(text || '').slice(0, 2000), Math.floor(p.at / 1000), Math.floor(due / 1000), p.hasTime ? 1 : 0, source, Math.floor(nowMs / 1000)).first();
  const row = { id: r.id, chat_name: chatName, text, event_at: Math.floor(p.at / 1000), due_at: Math.floor(due / 1000), has_time: p.hasTime ? 1 : 0 };
  const sent = await h.tg(env, 'sendMessage', {
    chat_id: owner, parse_mode: 'HTML', disable_notification: true,
    text: noticeText(row, prefs.tz),
    reply_markup: noticeKb(row),
  });
  if (sent && sent.ok) {
    await env.DB.prepare('UPDATE nudges SET notice_id = ? WHERE id = ?').bind(sent.result.message_id, r.id).run();
    await remember(env, owner, sent, r.id);
  }
  return row;
}

async function remember(env, owner, sent, nudgeId) {
  if (!sent || !sent.ok || !sent.result || !sent.result.message_id) return;
  await env.DB.prepare('INSERT OR REPLACE INTO nudge_msgs (owner_id, message_id, nudge_id) VALUES (?, ?, ?)').bind(owner, sent.result.message_id, nudgeId).run();
}

function noticeText(row, tz) {
  return `<b>Напомню</b>${row.chat_name ? ' · ' + esc(row.chat_name) : ''}\n${dueLabel(row, tz)}` + quote(row.text)
    + '\n<i>Изменить: ответьте «за 50 минут» или «в 13:30».</i>';
}
function noticeKb(row) {
  const nowS = Math.floor(Date.now() / 1000), cur = Math.round((row.event_at - row.due_at) / 60);
  const leads = [30, 40, 50, 60].filter(l => l !== cur && row.event_at - l * 60 > nowS + 60);
  const kb = [[{ text: 'Отменить', callback_data: `nz:x:${row.id}` }, { text: 'Позже на час', callback_data: `nz:p:${row.id}` }]];
  if (leads.length) kb.unshift(leads.map(l => ({ text: `За ${durLabel(l)}`, callback_data: `nz:l${l}:${row.id}` })));
  return { inline_keyboard: kb };
}

/* ===== Правка готового напоминания ===== */

// ch: { lead } — за сколько до события, { shift } — сдвинуть напоминание, { move } — сдвинулась сама встреча, { at } — точное время.
// Возвращает { ok, row } или { ok: false, error } с понятным объяснением; тогда напоминание не меняется.
async function applyChange(env, h, owner, row, ch, prefs) {
  const nowS = Math.floor(Date.now() / 1000), pending = row.status === 'pending';
  const clock = sec => whenLabel(sec * 1000, prefs.tz, Date.now());
  const kept = pending ? ` Оставил как было: ${clock(row.due_at)}.` : '';
  let due = row.due_at, ev = row.event_at;
  if (ch.lead != null) {
    if (ev <= nowS) return { ok: false, error: `Время события уже прошло: ${clock(ev)}.` };
    due = ev - ch.lead * 60;
    if (due <= nowS) return { ok: false, error: `За ${durLabel(ch.lead)} уже не успеть: осталось ${durLabel(Math.max(1, Math.round((ev - nowS) / 60)))}.${kept}` };
  } else if (ch.move != null) {
    ev += ch.move * 60; due += ch.move * 60;
  } else if (ch.shift != null) {
    // Напоминание уже пришло — «на 30 минут позже» считаем от текущего момента.
    due = !pending && ch.shift > 0 ? nowS + ch.shift * 60 : due + ch.shift * 60;
    if (pending && row.due_at <= ev && due > ev) return { ok: false, error: `Тогда напоминание придёт позже самого события (${clock(ev)}).${kept} Если сдвинулась сама встреча, напишите «встречу перенесли на ${durLabel(ch.shift)}».` };
  } else {
    due = Math.floor(ch.at / 1000);
    if (due > ev) ev = due;
  }
  if (due <= nowS) return { ok: false, error: `Это время уже прошло: ${clock(due)}.${kept}` };
  await env.DB.prepare(`UPDATE nudges SET due_at = ?, event_at = ?, status = 'pending', sent_at = NULL WHERE id = ?`).bind(due, ev, row.id).run();
  const upd = { ...row, due_at: due, event_at: ev, status: 'pending' };
  if (row.notice_id) await h.tg(env, 'editMessageText', { chat_id: owner, message_id: row.notice_id, parse_mode: 'HTML', text: noticeText(upd, prefs.tz), reply_markup: noticeKb(upd) });
  return { ok: true, row: upd };
}

// Время из ответа («в 13:30») относится к дню самого события, если другой день не назван.
function anchorToEvent(p, row, tz) {
  if (p.relative || p.dayFixed || !p.hasTime) return p.at;
  const t = local(p.at, tz), e = local(row.event_at * 1000, tz), ev = row.event_at * 1000;
  const at = h => fromLocal(e.y, e.mo, e.d, h, t.mi, tz);
  const variants = [at(t.h), ...(t.h >= 12 ? [at(t.h - 12)] : [])].filter(x => x > Date.now());
  return variants.find(x => x <= ev) ?? variants[0] ?? p.at;
}

async function findByMessage(env, owner, messageId) {
  return env.DB.prepare(`SELECT * FROM nudges WHERE owner_id = ?1 AND (notice_id = ?2 OR id = (SELECT nudge_id FROM nudge_msgs WHERE owner_id = ?1 AND message_id = ?2)) LIMIT 1`)
    .bind(owner, messageId).first();
}
// Без ответа на сообщение правим то напоминание, о котором бот писал последним.
async function findLatest(env, owner) {
  return env.DB.prepare(`SELECT n.*, MAX(COALESCE(n.notice_id, 0), COALESCE((SELECT MAX(message_id) FROM nudge_msgs m WHERE m.owner_id = n.owner_id AND m.nudge_id = n.id), 0)) AS last_msg
      FROM nudges n WHERE n.owner_id = ? AND (n.status = 'pending' OR (n.status = 'sent' AND n.sent_at > ?)) ORDER BY last_msg DESC, n.id DESC LIMIT 1`)
    .bind(owner, Math.floor(Date.now() / 1000) - 12 * 3600).first();
}

/* ===== Ваше сообщение в личном чате ===== */

export async function nudgeOnOwnMessage(env, h, owner, m) {
  const text = m.text || m.caption;
  if (!text || text.length > 1000) return;
  const prefs = await getPrefs(env, owner);
  if (!prefs.enabled) return;
  const r = readNew(text, prefs, true);
  if (!r) return;
  const dup = await env.DB.prepare(`SELECT id FROM nudges WHERE owner_id = ? AND chat_id = ? AND msg_id = ?`).bind(owner, m.chat.id, m.message_id).first();
  if (dup) return;
  await create(env, h, owner, prefs, { chatId: m.chat.id, chatName: h.chatName(m.chat), msgId: m.message_id, text, source: 'chat', ...r, explicit: /напомн/i.test(text) });
}

/* ===== Вы изменили своё сообщение: «в 10» → «в 11» ===== */

export async function nudgeOnOwnEdit(env, h, owner, m) {
  const text = m.text || m.caption || '';
  const row = await env.DB.prepare(`SELECT * FROM nudges WHERE owner_id = ? AND chat_id = ? AND msg_id = ? AND status = 'pending'`).bind(owner, m.chat.id, m.message_id).first();
  if (!row) return nudgeOnOwnMessage(env, h, owner, m);
  const prefs = await getPrefs(env, owner);
  const r = readNew(text, prefs, true);
  if (!r) {
    await env.DB.prepare(`UPDATE nudges SET status = 'cancelled' WHERE id = ?`).bind(row.id).run();
    if (row.notice_id) await h.tg(env, 'editMessageText', { chat_id: owner, message_id: row.notice_id, parse_mode: 'HTML', text: `<b>Отменено</b>: сообщение изменили, времени в нём больше нет.` + quote(text) });
    return;
  }
  const p = r.p;
  // Если вы уже выбрали «за 50 минут», после правки сообщения это сохраняется.
  const chosen = row.has_time && p.hasTime && !p.relative && row.event_at > row.due_at ? Math.round((row.event_at - row.due_at) / 60) : undefined;
  const due = dueFor(p, prefs, /напомн/i.test(text), Date.now(), r.lead ?? chosen);
  await env.DB.prepare(`UPDATE nudges SET text = ?, event_at = ?, due_at = ?, has_time = ? WHERE id = ?`)
    .bind(text.slice(0, 2000), Math.floor(p.at / 1000), Math.floor(due / 1000), p.hasTime ? 1 : 0, row.id).run();
  const upd = { ...row, text, event_at: Math.floor(p.at / 1000), due_at: Math.floor(due / 1000), has_time: p.hasTime ? 1 : 0 };
  if (row.notice_id) await h.tg(env, 'editMessageText', {
    chat_id: owner, message_id: row.notice_id, parse_mode: 'HTML', text: noticeText(upd, prefs.tz).replace('<b>Напомню</b>', '<b>Напомню</b> (время изменено)'),
    reply_markup: noticeKb(upd),
  });
}

/* ===== Вы удалили своё сообщение — напоминание больше не нужно ===== */

export async function nudgeOnDeleted(env, h, owner, chatId, ids) {
  if (!ids || !ids.length) return;
  for (let i = 0; i < ids.length; i += 90) {
    const part = ids.slice(i, i + 90);
    const rows = (await env.DB.prepare(`SELECT * FROM nudges WHERE owner_id = ? AND chat_id = ? AND status = 'pending' AND msg_id IN (${part.map(() => '?').join(',')})`)
      .bind(owner, chatId, ...part).all()).results;
    for (const r of rows) {
      await env.DB.prepare(`UPDATE nudges SET status = 'cancelled' WHERE id = ?`).bind(r.id).run();
      if (r.notice_id) await h.tg(env, 'editMessageText', { chat_id: owner, message_id: r.notice_id, parse_mode: 'HTML', text: `<b>Отменено</b>: сообщение удалено.` + quote(r.text) });
    }
  }
}

/* ===== Сообщение прямо боту: «напомни завтра в 9 позвонить в банк» ===== */

export async function nudgeOnBotChat(env, h, owner, m) {
  const text = m.text || '';
  if (text.startsWith('/')) return false;
  const prefs = await getPrefs(env, owner);
  const say = async (t, nudgeId) => {
    const sent = await h.tg(env, 'sendMessage', { chat_id: owner, parse_mode: 'HTML', disable_notification: true, text: t });
    if (nudgeId) await remember(env, owner, sent, nudgeId);
    return true;
  };
  const change = async (row, ch) => {
    const r = await applyChange(env, h, owner, row, ch, prefs);
    const who = row.chat_name ? ' · ' + esc(row.chat_name) : '';
    return say(r.ok ? `<b>Изменил</b>${who}\nНапомню ${dueLabel(r.row, prefs.tz)}` + quote(row.text) : esc(r.error) + quote(row.text), row.id);
  };

  // Правка: ответ на сообщение бота или просто «за 50 минут» — тогда правим последнее напоминание.
  const ref = m.reply_to_message ? await findByMessage(env, owner, m.reply_to_message.message_id) : null;
  const ed = parseEdit(text);
  if (ed && ed.always && ed.only && ed.dir === 'lead') {
    if (ed.min > 1440) return say('По умолчанию можно напоминать не раньше чем за сутки.');
    await savePrefs(env, owner, { ...prefs, lead: ed.min });
    return say(`Запомнил: о новых встречах буду напоминать за ${durLabel(ed.min)}. Уже поставленные напоминания не изменились.`);
  }
  if (ed && (ed.only || ref)) {
    const row = ref || await findLatest(env, owner);
    if (!row) return say('Сейчас нет напоминаний, которые можно изменить.');
    return change(row, ed.dir === 'lead' ? { lead: ed.min } : ed.event ? { move: ed.dir === 'earlier' ? -ed.min : ed.min } : { shift: ed.dir === 'earlier' ? -ed.min : ed.min });
  }
  if (ref) {
    const p = parseWhen(text, Date.now(), prefs.tz, { morning: prefs.morning });
    return p ? change(ref, { at: anchorToEvent(p, ref, prefs.tz) }) : say('Не понял, на когда переставить. Напишите, например, «за 50 минут», «на 20 минут раньше» или «в 13:30».', ref.id);
  }
  const r = readNew(text, prefs, false);
  if (!r) return false;
  // «Поставь на 13:30» без других слов — тоже правка последнего напоминания.
  if (/постав|перестав|перенес|сдвин|измени|исправ|лучше/.test(lc(text)) && fillerOnly(lc(text).replace(r.p.phrase, ' ').replace(/послезавтра|завтра|сегодня/g, ' '))) {
    const row = await findLatest(env, owner);
    if (row) return change(row, { at: anchorToEvent(r.p, row, prefs.tz) });
  }
  const row = await create(env, h, owner, prefs, { chatId: null, chatName: null, msgId: null, text, source: 'bot', ...r, explicit: true });
  if (!row) await say('Это уже прямо сейчас, напоминать поздно.');
  return true;
}

/* ===== Кнопки под сообщениями бота ===== */

export async function nudgeCallback(env, h, cq) {
  const m = /^nz:([a-z0-9]+):(\d+)$/.exec(cq.data || '');
  if (!m) return false;
  const [, act, idStr] = m;
  const row = await env.DB.prepare('SELECT * FROM nudges WHERE id = ? AND owner_id = ?').bind(+idStr, cq.from.id).first();
  const answer = text => h.tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, text });
  if (!row) { await answer('Напоминание не найдено'); return true; }
  const prefs = await getPrefs(env, cq.from.id);
  const msg = cq.message;
  const nowS = Math.floor(Date.now() / 1000);
  const edit = (text, kb) => msg && h.tg(env, 'editMessageText', { chat_id: msg.chat.id, message_id: msg.message_id, parse_mode: 'HTML', text, reply_markup: kb ? { inline_keyboard: kb } : undefined });

  if (act === 'x') {
    await env.DB.prepare(`UPDATE nudges SET status = 'cancelled' WHERE id = ?`).bind(row.id).run();
    await edit(`<b>Отменено</b>${row.chat_name ? ' · ' + esc(row.chat_name) : ''}` + quote(row.text));
    await answer('Отменено');
  } else if (act === 'p') {
    // «Позже на час» до срабатывания: сдвигаем и время напоминания, и время встречи.
    await env.DB.prepare(`UPDATE nudges SET due_at = due_at + 3600, event_at = event_at + 3600, status = 'pending' WHERE id = ?`).bind(row.id).run();
    const upd = { ...row, due_at: row.due_at + 3600, event_at: row.event_at + 3600 };
    await edit(noticeText(upd, prefs.tz), noticeKb(upd).inline_keyboard);
    await answer('Сдвинул на час');
  } else if (/^l\d+$/.test(act)) {
    // «За 50 мин»: сообщение обновит applyChange.
    const r = await applyChange(env, h, cq.from.id, row, { lead: +act.slice(1) }, prefs);
    await answer(r.ok ? `Напомню ${dueLabel(r.row, prefs.tz)}` : r.error.slice(0, 190));
  } else if (act === 's10' || act === 's60' || act === 'stm') {
    // Отложить уже пришедшее напоминание.
    let due = nowS + (act === 's10' ? 600 : 3600);
    if (act === 'stm') { const n = local(Date.now(), prefs.tz); due = Math.floor(fromLocal(n.y, n.mo, n.d + 1, prefs.morning, 0, prefs.tz) / 1000); }
    await env.DB.prepare(`UPDATE nudges SET due_at = ?, status = 'pending' WHERE id = ?`).bind(due, row.id).run();
    await edit(`<b>Отложено</b> до ${whenLabel(due * 1000, prefs.tz, Date.now())}${row.chat_name ? ' · ' + esc(row.chat_name) : ''}` + quote(row.text));
    await answer('Отложено');
  } else if (act === 'd') {
    await env.DB.prepare(`UPDATE nudges SET status = 'done' WHERE id = ?`).bind(row.id).run();
    await edit(`<b>Готово</b>${row.chat_name ? ' · ' + esc(row.chat_name) : ''}` + quote(row.text));
    await answer('Готово');
  } else await answer('');
  return true;
}

/* ===== Раз в минуту: присылаем напоминания, которым пора ===== */

export async function nudgeTick(env, h) {
  const nowS = Math.floor(Date.now() / 1000);
  const rows = (await env.DB.prepare(`SELECT * FROM nudges WHERE status = 'pending' AND due_at <= ? ORDER BY due_at LIMIT 30`).bind(nowS).all()).results;
  for (const r of rows) {
    // Захватываем запись, чтобы два одновременных запуска не прислали одно и то же дважды.
    const claim = await env.DB.prepare(`UPDATE nudges SET status = 'sending' WHERE id = ? AND status = 'pending'`).bind(r.id).run();
    if (!claim.meta || claim.meta.changes !== 1) continue;
    const prefs = await getPrefs(env, r.owner_id);
    const ev = r.event_at * 1000;
    const late = nowS - r.due_at > 15 * 60 ? '\n<i>Напоминание пришло с опозданием.</i>' : '';
    const evLine = r.has_time ? `${whenLabel(ev, prefs.tz, Date.now())}${ev > Date.now() ? ' · ' + inLabel(ev, Date.now()) : ''}` : '';
    const text = `<b>Напоминание</b>${r.chat_name ? ' · ' + esc(r.chat_name) : ''}${evLine ? '\n' + evLine : ''}` + quote(r.text) + late;
    const res = await h.tg(env, 'sendMessage', {
      chat_id: r.owner_id, parse_mode: 'HTML', text,
      reply_markup: { inline_keyboard: [
        [{ text: 'Через 10 мин', callback_data: `nz:s10:${r.id}` }, { text: 'Через час', callback_data: `nz:s60:${r.id}` }, { text: 'Завтра', callback_data: `nz:stm:${r.id}` }],
        [{ text: 'Готово', callback_data: `nz:d:${r.id}` }],
      ] },
    });
    await remember(env, r.owner_id, res, r.id);
    await env.DB.prepare(`UPDATE nudges SET status = ?, sent_at = ? WHERE id = ?`).bind(res && res.ok ? 'sent' : 'failed', nowS, r.id).run();
  }
  // Старую историю чистим.
  if (Math.random() < 0.05) {
    await env.DB.prepare(`DELETE FROM nudges WHERE status != 'pending' AND due_at < ?`).bind(nowS - 30 * 86400).run();
    await env.DB.prepare(`DELETE FROM nudge_msgs WHERE nudge_id NOT IN (SELECT id FROM nudges)`).run();
  }
}

/* ================= API для страницы Kiri → Nudge ================= */

export async function nudgeApi(req, url, env, h, user) {
  const owner = user.id;
  const path = url.pathname;
  const body = req.method === 'POST' ? await req.json().catch(() => ({})) : {};
  const nowS = Math.floor(Date.now() / 1000);

  if (path === '/api/nudge/state') {
    const prefs = await getPrefs(env, owner);
    const on = await env.DB.prepare('SELECT 1 FROM conns WHERE user_id = ? AND enabled = 1').bind(owner).first();
    const cols = 'id, chat_name, text, event_at, due_at, has_time, status, source, created_at';
    const upcoming = (await env.DB.prepare(`SELECT ${cols} FROM nudges WHERE owner_id = ? AND status = 'pending' ORDER BY due_at LIMIT 100`).bind(owner).all()).results;
    const recent = (await env.DB.prepare(`SELECT ${cols} FROM nudges WHERE owner_id = ? AND status != 'pending' AND created_at > ? ORDER BY COALESCE(sent_at, created_at) DESC LIMIT 30`).bind(owner, nowS - 14 * 86400).all()).results;
    const cron = await h.getSetting(env, 'nudge_tick');
    return h.json({ prefs, connected: !!on, upcoming, recent, now: nowS, cron: cron ? Number(cron) : null });
  }
  if (path === '/api/nudge/prefs' && req.method === 'POST') {
    const cur = await getPrefs(env, owner);
    const next = {
      enabled: body.enabled == null ? cur.enabled : body.enabled ? 1 : 0,
      lead: Number.isInteger(body.lead) && body.lead >= 0 && body.lead <= 1440 ? body.lead : cur.lead,
      tz: typeof body.tz === 'string' && validTz(body.tz) ? body.tz : cur.tz,
      morning: Number.isInteger(body.morning) && body.morning >= 5 && body.morning <= 12 ? body.morning : cur.morning,
    };
    await savePrefs(env, owner, next);
    return h.json({ ok: true, prefs: next });
  }
  if (path === '/api/nudge/parse' && req.method === 'POST') {
    // Проверка фразы со страницы: как Nudge поймёт сообщение в чате.
    const prefs = await getPrefs(env, owner);
    const text = String(body.text || '').slice(0, 1000);
    const strict = readNew(text, prefs, true), r = strict || readNew(text, prefs, false);
    if (!r) return h.json({ ok: false });
    const at = r.p.at, due = dueFor(r.p, prefs, /напомн/i.test(text), Date.now(), r.lead);
    return h.json({ ok: true, inChat: !!strict, event: whenLabel(at, prefs.tz, Date.now()), due: whenLabel(due, prefs.tz, Date.now()), hasTime: r.p.hasTime, early: due !== at });
  }
  if (path === '/api/nudge/add' && req.method === 'POST') {
    const prefs = await getPrefs(env, owner);
    const text = String(body.text || '').slice(0, 1000);
    const r = readNew(text, prefs, false);
    if (!r) return h.json({ error: 'no_time' }, 400);
    const row = await create(env, h, owner, prefs, { text, source: 'app', ...r, explicit: /напомн/i.test(text) });
    if (!row) return h.json({ error: 'too_soon' }, 400);
    return h.json({ ok: true });
  }
  if (path === '/api/nudge/cancel' && req.method === 'POST') {
    const r = await env.DB.prepare(`SELECT * FROM nudges WHERE id = ? AND owner_id = ?`).bind(body.id, owner).first();
    if (!r) return h.json({ error: 'not_found' }, 404);
    await env.DB.prepare(`UPDATE nudges SET status = 'cancelled' WHERE id = ?`).bind(r.id).run();
    if (r.notice_id && r.status === 'pending') await h.tg(env, 'editMessageText', { chat_id: owner, message_id: r.notice_id, parse_mode: 'HTML', text: `<b>Отменено</b>${r.chat_name ? ' · ' + esc(r.chat_name) : ''}` + quote(r.text) });
    return h.json({ ok: true });
  }
  if (path === '/api/nudge/lead' && req.method === 'POST') {
    const min = body.minutes;
    if (!Number.isInteger(min) || min < 0 || min > 30 * 1440) return h.json({ error: 'bad_lead' }, 400);
    const row = await env.DB.prepare(`SELECT * FROM nudges WHERE id = ? AND owner_id = ? AND status = 'pending'`).bind(body.id, owner).first();
    if (!row) return h.json({ error: 'not_found' }, 404);
    const r = await applyChange(env, h, owner, row, { lead: min }, await getPrefs(env, owner));
    return h.json(r.ok ? { ok: true } : { ok: false, message: r.error });
  }
  if (path === '/api/nudge/move' && req.method === 'POST') {
    const due = Math.floor(Number(body.due_at));
    if (!due || due < nowS + 30) return h.json({ error: 'bad_time' }, 400);
    await env.DB.prepare(`UPDATE nudges SET due_at = ?, status = 'pending' WHERE id = ? AND owner_id = ?`).bind(due, body.id, owner).run();
    return h.json({ ok: true });
  }
  if (path === '/api/nudge/delete' && req.method === 'POST') {
    if (body.all) await env.DB.prepare(`DELETE FROM nudges WHERE owner_id = ? AND status != 'pending'`).bind(owner).run();
    else await env.DB.prepare(`DELETE FROM nudges WHERE id = ? AND owner_id = ? AND status != 'pending'`).bind(body.id, owner).run();
    return h.json({ ok: true });
  }
  return h.json({ error: 'not_found' }, 404);
}

function validTz(tz) { try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch (e) { return false; } }
function esc(s) { return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function quote(s) { return s ? `\n<blockquote>${esc(s.length > 1500 ? s.slice(0, 1500) + '…' : s)}</blockquote>` : ''; }
