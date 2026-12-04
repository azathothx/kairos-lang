// Kairos カレンダー: crontab の行を読んで、同じ日時になる Kairos の式に写す（2026-12-04・段 1＝5 欄の cron）。
// 純関数だけ（DOM も評価器も触らない）＝impl/test から直接呼べる。
//  - parseCrontab(text)   貼られた文字を行ごとに読む（コメント・空行・環境変数の行は飛ばす。行末のコマンドは読み捨てる）
//  - cronToKairos(c, n)   読んだ 1 行を、束縛と式に写す（写せない形は理由を返す）
//  - expandCron(c, f, t)  cron の決まりのとおりに、壁時計の日時を並べる（突き合わせの相手）
//  - verifyCron(...)      評価器の結果と、expandCron の結果を比べる（夏時間の切り替えの日は比べない）
//  - restateCron(c, n)    回り道の形（第 n ○曜・月末）に、「このつもりなら」の式を添える（段 2＝定番の言い直し）
// 読むのは Vixie／cronie の 5 欄（分 時 日 月 曜日）と、@daily などのあだ名。Quartz の拡張（? L W #・秒の欄）は読まない。

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DOWS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const NAMES = new RegExp(`\\b(${[...MONTHS, ...DOWS].join('|')})\\b`, 'gi');
const NICK = {
  '@yearly': '0 0 1 1 *', '@annually': '0 0 1 1 *', '@monthly': '0 0 1 * *', '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *', '@midnight': '0 0 * * *', '@hourly': '0 * * * *',
};
/** 読む行の上限・1 行の長さの上限（URL に載るので、際限なく受けない） */
export const MAX_LINES = 20;
const MAX_EXPR = 80;
/** `at` の和で書く時刻の組の上限（これを超えて、毎時の刻みでもない形は、段 1 では写さない） */
export const MAX_TIMES = 48;
/** 範囲の中の見込みの点数の上限（超えたら評価しない＝範囲を短くしてもらう） */
export const MAX_POINTS = 200000;

class CronError extends Error {
  constructor(code, detail) { super(code); this.code = code; this.detail = detail; }
}

/** 1 欄を読む: 値の集合（昇順）と、「*」で始まるか（日と曜日の「どちらか」の判定に使う） */
function parseField(text, lo, hi, names) {
  const set = new Set();
  const num = s => {
    if (/^\d+$/.test(s)) return Number(s);
    const i = names ? names.indexOf(s.toLowerCase()) : -1;
    if (i < 0) throw new CronError('field', text);
    return names === MONTHS ? i + 1 : i;
  };
  for (const part of text.split(',')) {
    const [range, stepText, extra] = part.split('/');
    if (extra !== undefined || range === '' || stepText === '') throw new CronError('field', text);
    const step = stepText === undefined ? 1 : /^\d+$/.test(stepText) ? Number(stepText) : NaN;
    let a, b;
    if (range === '*') { a = lo; b = hi; }
    else if (range.includes('-')) {
      const ends = range.split('-');
      if (ends.length !== 2 || ends[0] === '' || ends[1] === '') throw new CronError('field', text);
      a = num(ends[0]); b = num(ends[1]);
    } else { a = num(range); b = stepText === undefined ? a : hi; }
    if (!(step >= 1) || a < lo || b > hi || a > b) throw new CronError('field', text);
    for (let v = a; v <= b; v += step) set.add(v);
  }
  return { star: text.startsWith('*'), values: [...set].sort((x, y) => x - y) };
}

/** 5 欄の式を読む。読めなければ CronError（code: 'field'・detail: 欄の文字） */
export function parseCronExpr(expr) {
  const f = expr.trim().split(/\s+/);
  if (f.length !== 5) throw new CronError('short', expr);
  const minute = parseField(f[0], 0, 59), hour = parseField(f[1], 0, 23), dom = parseField(f[2], 1, 31);
  const month = parseField(f[3], 1, 12, MONTHS), dow = parseField(f[4], 0, 7, DOWS);
  if (dow.values.includes(7)) dow.values = [...new Set(dow.values.map(v => v % 7))].sort((x, y) => x - y);   // 7 も日曜
  return { expr: f.join(' '), minute, hour, dom, month, dow };
}

/** 貼られた文字から、式の部分だけを残す（行末のコマンド・コメント・環境変数の行を落とす）。URL と状態に載るのは、この形 */
export function normalizeCrontab(text) {
  const out = [];
  for (const raw of String(text ?? '').replace(/\r/g, '').split('\n')) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#') || /^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(line)) continue;
    const tokens = line.split(/\s+/);
    const expr = (tokens[0].startsWith('@') ? tokens.slice(0, 1) : tokens.slice(0, 5)).join(' ');
    // 6 欄めも時刻の欄に見えるとき（Quartz の「?」など）は、印として残す
    const sixth = !tokens[0].startsWith('@') && tokens[5] !== undefined && /^[\d*?,\-/LW#]+$/.test(tokens[5]) ? ' ' + tokens[5] : '';
    out.push((expr + sixth).replace(/[^A-Za-z0-9*/,\-@?# ]/g, '').slice(0, MAX_EXPR));
    if (out.length === MAX_LINES) break;
  }
  return out.join('\n');
}

/** 貼られた文字を行ごとに読む: [{ text, cron } | { text, error: { code, detail } }]。note は注意（'sixth'＝6 欄めも時刻の欄に見える） */
export function parseCrontab(text) {
  const lines = [];
  for (const line of normalizeCrontab(text).split('\n')) {
    if (line === '') continue;
    const tokens = line.split(' ');
    const item = { text: tokens[0].startsWith('@') ? tokens[0] : tokens.slice(0, 5).join(' ') };
    try {
      if (tokens[0].startsWith('@')) {
        const nick = tokens[0].toLowerCase();
        if (nick === '@reboot') throw new CronError('reboot', nick);
        if (!Object.hasOwn(NICK, nick)) throw new CronError('field', tokens[0]);
        item.cron = parseCronExpr(NICK[nick]);
      } else {
        if (tokens.length < 5) throw new CronError('short', line);
        // 月と曜日の名前を除いた残りに ? L W # が在れば、Quartz の書き方（WED の W は名前の一部）
        const quartz = tokens.slice(0, 5).find(t => /[?LW#]/i.test(t.replace(NAMES, '')));
        if (quartz) throw new CronError('quartz', quartz);
        item.cron = parseCronExpr(item.text);
        if (tokens[5] !== undefined) item.note = 'sixth';
      }
    } catch (e) {
      if (!(e instanceof CronError)) throw e;
      item.error = { code: e.code, detail: e.detail };
    }
    lines.push(item);
  }
  return lines;
}

// ---- Kairos の式に写す ----
const p2 = n => String(n).padStart(2, '0');
const paren = s => (/ (or|and) /.test(s) ? `(${s})` : s);

/** 数の欄の条件（fn は monthNo(d)・dayNo(d)）。連続は不等式に、等間隔で端まで続く並びは mod に、ほかは等式の or に */
function condNum(fn, values, lo, hi) {
  if (values.length === 1) return `${fn} == ${values[0]}`;
  const step = values[1] - values[0];
  const even = values.every((v, i) => i === 0 || v - values[i - 1] === step);
  if (even && step === 1) {
    const [a, b] = [values[0], values.at(-1)];
    return a === lo ? `${fn} <= ${b}` : b === hi ? `${fn} >= ${a}` : `${fn} >= ${a} and ${fn} <= ${b}`;
  }
  if (even && step >= 2 && values.length >= 4 && values[0] - step < lo && values.at(-1) + step > hi) return `${fn} mod ${step} == ${values[0] % step}`;
  const runs = [];
  for (const v of values) { const r = runs.at(-1); if (r && r[1] === v - 1) r[1] = v; else runs.push([v, v]); }
  return runs.map(([a, b]) => (a === b ? `${fn} == ${a}` : b - a === 1 ? `${fn} == ${a} or ${fn} == ${b}` : `(${fn} >= ${a} and ${fn} <= ${b})`)).join(' or ');
}
/** 曜日の欄の条件（0＝日曜）。5 つ以上なら、外れる曜日を != で書く */
function condDow(values) {
  const order = v => (v + 6) % 7;   // 月曜から並べる
  if (values.length >= 5) return [0, 1, 2, 3, 4, 5, 6].filter(v => !values.includes(v)).sort((a, b) => order(a) - order(b)).map(v => `weekday(d) != ${WD[v]}`).join(' and ');
  return [...values].sort((a, b) => order(a) - order(b)).map(v => `weekday(d) == ${WD[v]}`).join(' or ');
}
/** 日の条件（無ければ null）。日と曜日の両方に制限が在るとき、cron は「どちらか」で動く（どちらかの欄が * で始まる形だけは「両方」） */
function dayCond(c) {
  const conds = [];
  if (c.month.values.length < 12) conds.push(condNum('monthNo(d)', c.month.values, 1, 12));
  const dom = c.dom.values.length < 31 ? condNum('dayNo(d)', c.dom.values, 1, 31) : null;
  const dow = c.dow.values.length < 7 ? condDow(c.dow.values) : null;
  const parenAnd = s => (s.includes(' and ') && !s.startsWith('(') ? `(${s})` : s);
  if (c.dom.star || c.dow.star) {
    if (dom && dow) conds.push(`${paren(dom)} and ${paren(dow)}`);
    else if (dom || dow) conds.push(dom ?? dow);
  } else if (dom && dow) conds.push(`${parenAnd(dom)} or ${parenAnd(dow)}`);
  // どちらの欄も * で始まらず、片方が全部の値を含む形（`1-31` や `0-6`）は、「どちらか」がいつも成り立つ＝毎日（日の条件は付かない）
  if (conds.length === 0) return null;
  return conds.length === 1 ? conds[0] : conds.map(paren).join(' and ');
}

/** 1 日に動く回数（時の数 × 分の数） */
export const timesPerDay = c => c.hour.values.length * c.minute.values.length;

/** 読んだ 1 行を写す: { bindings: [束縛の行], expr: 式 }。写せない形は { unsupported: 'dense', times }。n は行の番号（束縛の名前に使う） */
export function cronToKairos(c, n = 1) {
  const cond = dayCond(c);
  const days = cond ? `everyDay |> filter(d => ${cond})` : 'everyDay';
  const H = c.hour.values, M = c.minute.values;
  if (H.length === 24 && !cond) {
    // 毎時・毎日: 経過の刻みで書ける（分の位置は、1 時間ずれる夏時間の切り替えでも動かない）
    const step = M.length > 1 ? M[1] - M[0] : 60;
    const regular = M[0] === 0 && 60 % step === 0 && M.length === 60 / step && M.every((v, i) => v === i * step);
    if (regular) return { bindings: [], expr: `everyInstant |> strideBy(${step === 60 ? '1h' : step + 'm'}, from: 2000-01-01T00:00)` };
    return { bindings: [], expr: M.map(m => `(everyInstant |> strideBy(1h, from: 2000-01-01T00:${p2(m)}))`).join(' | ') };
  }
  return atTimes(c, days, n);
}
/** 日の列（days）に、時と分の組を付ける。組が 2 つ以上で、日の列に条件が在れば、日の列を束縛に出す */
function atTimes(c, days, n) {
  const times = c.hour.values.flatMap(h => c.minute.values.map(m => `T${p2(h)}:${p2(m)}`));
  if (times.length > MAX_TIMES) return { unsupported: 'dense', times: times.length };
  if (times.length === 1) return { bindings: [], expr: `${days} |> at(${times[0]})` };
  if (days === 'everyDay') return { bindings: [], expr: times.map(t => `(everyDay |> at(${t}))`).join(' | ') };
  const name = `days${n}`;
  return { bindings: [`${name} = ${days}`], expr: times.map(t => `(${name} |> at(${t}))`).join(' | ') };
}

// ---- 定番の言い直し（2026-12-04・段 2）----
// cron に無い語（第 n ○曜・月末）を、日の欄の回り道で書いた行に、「このつもりなら」の式を添える。
// 写した式（cronToKairos）は cron と同じ日時になる。言い直した式は、わざと違う日時になる（本人のつもりを当てにいく）。
// 決まり: 言い直した式の点は、写した式の点に全部含まれる（増える点は無い）。画面は、これを確かめてから出す。
const WEEKS = [[1, 7], [8, 14], [15, 21], [22, 28]];
/** 読んだ 1 行が、回り道の形に当たれば { kind, kairos: [束縛…, 式] } を返す。当たらなければ null。n は行の番号（束縛の名前）
 *  - kind: 'nth'＝第 n ○曜（n・wd・lo・hi つき）: 日の欄が 1-7／8-14／15-21／22-28 のどれかちょうどで、曜日の欄が曜日 1 つ。
 *    どちらの欄も * で始まらない（cron は「どちらか」で動くので、その 7 日間の毎日と、毎週のその曜日に動く）
 *  - kind: 'eom'＝月末: 日の欄が 28〜31 ちょうどで、曜日の欄が *（cron は 28〜31 日の毎日に動く）
 *  月の欄と、時・分の欄は、そのまま引き継ぐ。25-31 と曜日（最終○曜のつもり）は、月の長さでずれるので当てない */
export function restateCron(c, n = 1) {
  const dom = c.dom.values, dow = c.dow.values;
  const span = ([a, b]) => dom.length === b - a + 1 && dom[0] === a && dom.at(-1) === b;   // 値は昇順で重複が無い
  const month = c.month.values.length < 12 ? ` |> filter(d => ${condNum('monthNo(d)', c.month.values, 1, 12)})` : '';
  const k = WEEKS.findIndex(span);
  let hit = null, days = '';
  if (k >= 0 && dow.length === 1 && !c.dom.star && !c.dow.star) {
    hit = { kind: 'nth', n: k + 1, wd: WD[dow[0]], lo: WEEKS[k][0], hi: WEEKS[k][1] };
    days = `everyDay |> filter(d => weekday(d) == ${WD[dow[0]]}) |> within(month) |> nth(${k + 1})${month}`;
  } else if (span([28, 31]) && c.dow.star && dow.length === 7) {
    hit = { kind: 'eom' };
    days = `monthEnd${month}`;
  }
  if (!hit) return null;
  const t = atTimes(c, days, n);
  return t.unsupported ? null : { ...hit, kairos: [...t.bindings, t.expr] };
}

/** 貼られた文字の全体を写す: 行ごとの結果（items）と、式の本体（body）。評価の結果の i 番めは、status が 'ok' の i 番めの行 */
export function cronPlan(text) {
  const items = [], bindings = [], exprs = [];
  parseCrontab(text).forEach((line, i) => {
    if (line.error) { items.push({ text: line.text, status: 'error', code: line.error.code, detail: line.error.detail }); return; }
    const k = cronToKairos(line.cron, i + 1);
    if (k.unsupported) { items.push({ text: line.text, status: 'unsupported', code: k.unsupported, times: k.times, cron: line.cron }); return; }
    bindings.push(...k.bindings); exprs.push(k.expr);
    items.push({ text: line.text, status: 'ok', note: line.note, cron: line.cron, kairos: [...k.bindings, k.expr] });
  });
  // 読める行が無いときも、評価できる形にする（空の列）
  const body = exprs.length ? [...bindings, ...exprs].join('\n') : 'everyDay \\ everyDay';
  return { items, body, count: exprs.length };
}

// ---- cron の決まりのとおりに並べる（突き合わせの相手） ----
const utc = s => Date.parse(s + 'T00:00:00Z');
const DAY = 86400000;
/** [from, to) の中で、cron が動く壁時計の日時（'YYYY-MM-DDTHH:MM'）。時刻帯は見ない（壁時計のまま） */
export function expandCron(c, from, to) {
  const out = [];
  const months = new Set(c.month.values), doms = new Set(c.dom.values), dows = new Set(c.dow.values);
  for (let t = utc(from); t < utc(to); t += DAY) {
    const d = new Date(t);
    if (!months.has(d.getUTCMonth() + 1)) continue;
    const domOk = doms.has(d.getUTCDate()), dowOk = dows.has(d.getUTCDay());
    if (!(c.dom.star || c.dow.star ? domOk && dowOk : domOk || dowOk)) continue;
    const day = d.toISOString().slice(0, 10);
    for (const h of c.hour.values) for (const m of c.minute.values) out.push(`${day}T${p2(h)}:${p2(m)}`);
  }
  return out;
}

/** 言い直した式の点（restated）が、写した式の点（literal）に全部含まれて、数が減っていれば { runs, less }。そうでなければ null（画面に出さない） */
export function restateGain(literal, restated) {
  const lit = new Set(literal);
  if (!restated.every(x => lit.has(x)) || restated.length >= literal.length) return null;
  return { runs: restated.length, less: literal.length - restated.length };
}

/** 範囲の中の見込みの点数（日の条件を見ない上限）。評価の前の歯止めに使う */
export function estimatePoints(text, from, to) {
  const days = Math.max(0, Math.round((utc(to) - utc(from)) / DAY));
  return parseCrontab(text).reduce((n, l) => n + (l.cron ? timesPerDay(l.cron) * days : 0), 0);
}

/** [from, to) の中で、時刻帯のずれ（UTC との差）が前の日と変わる日（夏時間の切り替えの日）。その日と前の日を返す */
export function dstDays(tz, from, to) {
  const out = new Set();
  let fmt;
  try { fmt = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }); } catch { return out; }
  const offset = ms => {
    const p = Object.fromEntries(fmt.formatToParts(ms).map(x => [x.type, x.value]));
    return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute)) - ms;
  };
  let prev = offset(utc(from) - DAY / 2);
  for (let t = utc(from); t < utc(to); t += DAY) {
    const cur = offset(t + DAY / 2);   // その日の正午（UTC の）で読む
    if (cur !== prev) { out.add(new Date(t).toISOString().slice(0, 10)); out.add(new Date(t - DAY).toISOString().slice(0, 10)); }
    prev = cur;
  }
  return out;
}

/** 評価器の日時のラベルを、壁時計の 'YYYY-MM-DDTHH:MM' にそろえる（0 時は日付だけで出る・重なる時刻には UTC との差が付く） */
const wall = label => (label.length === 10 ? `${label}T00:00` : label.slice(0, 16));

/** 評価器の結果（dates）と、cron の決まりで並べた結果を比べる。skip の日（夏時間の切り替え）は、両方から外す。
 *  返す: { same, count, skipped, onlyCron: 先頭 3 つ, onlyExpr: 先頭 3 つ } */
export function verifyCron(c, dates, { from, to, tz }) {
  const skip = dstDays(tz, from, to);
  const keep = l => !skip.has(l.slice(0, 10));
  const want = expandCron(c, from, to).filter(keep), got = dates.map(wall).filter(keep);
  const a = new Set(want), b = new Set(got);
  const onlyCron = want.filter(x => !b.has(x)), onlyExpr = got.filter(x => !a.has(x));
  return { same: onlyCron.length === 0 && onlyExpr.length === 0 && want.length === got.length, count: want.length, skipped: skip.size, onlyCron: onlyCron.slice(0, 3), onlyExpr: onlyExpr.slice(0, 3) };
}

/** 題（先頭のコメント行＝.ics の予定名・印刷の題）に使う短い名前 */
export function cronTitle(lang, text) {
  const lines = parseCrontab(text);
  if (lines.length === 0) return 'cron';
  const more = lines.length - 1;
  return `cron: ${lines[0].text}` + (more === 0 ? '' : lang === 'ja' ? ` ほか ${more} 行` : ` and ${more} more`);
}
