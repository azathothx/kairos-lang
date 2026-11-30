// roll(規約, on: 軸) の軸の註釈区間の依存像——着地の側（ADR-37 改訂 9・F164・spec §4.10 の roll 行）
// - 軸の註釈区間の中から出た寄せは、区間を抜けた先の最初の既知軸点に着き得る。その点までを註釈する
//   （Preceding は区間の手前・Following は区間の先。旧形は、歩き込む側〈規約の逆方向〉だけを広げていた）
// - 歩き込む側は従来どおり。覆域の中に収まる狭い評価・完結した軸は、註釈ゼロのまま
// - 「分かっている表」と「真の表」の突き合わせ: 註釈の外では 2 つの結果が一致する（過小近似なし）
// 変異で赤を実測してから数えた（写しの上で 1 か所ずつ）: 先の側を広げない・手前の側を広げない・先の既知軸点そのものを含めない。
import { describe, it, expect } from 'vitest';
import { run } from '../src/index.ts';

/** 祝日表を差し替えられるカレンダー実体（bizDay ＝ everyDay \ (土日 | holidays)） */
const ENT = (holidays: string, covering: string) => `
premise TSE2 {
  calendar-system: Gregorian
  tz: "Asia/Tokyo"
  source: "test-calendar"
  asof: 2026-01-05
  satSun2 = everyDay |> filter(d => weekday(d) == Sat or weekday(d) == Sun)
  holidays = [${holidays}] covering: ${covering}
  nonWorking = satSun2 | holidays
}
premise JP3 { calendar-system: Gregorian; calendar: TSE2; tz: "Asia/Tokyo"; wkst: Mon }
@JP3
first1 = everyDay |> within(month) |> first
monthEnd1 = everyDay |> within(month) |> last
`;
const KNOWN = ENT('2026-01-01, 2026-02-11', '2026..2026');

const JPX = `
premise JPX { calendar-system: Gregorian; tz: "Asia/Tokyo"; wkst: Mon }
@JPX
`;

const res = (src: string, from: string, to: string) => run(src, { from, to }).results[0];
/** JST の日の始まり（ms） */
const J = (y: number, m: number, d: number) => Date.UTC(y, m - 1, d) - 9 * 3_600_000;

describe('roll(on: 軸): 軸の註釈区間の依存像——着地の側（ADR-37 改訂 9）', () => {
  it('Preceding・尾側: 表の先の点が、表の最後の営業日へ寄り得る——その日を註釈する', () => {
    // 毎月 1 日を前の営業日へ。2027-01-01（金）は、分かっている表では営業日なので動かない（評価範囲の外）
    const known = res(KNOWN + 'first1 |> roll(Preceding, on: bizDay)\n', '2026-12-01', '2027-01-01');
    expect(known.dates).toEqual(['2026-12-01']);
    expect(known.annotations).toEqual([
      expect.objectContaining({ kind: 'out-of-coverage', source: 'TSE2.holidays', from: '2026-12-31', to: '2027-01-01' }),
    ]);
    // 真の表（2027-01-01 は祝日）では、1/1 の点が 12/31 へ寄る——食い違う着地は註釈の中にある
    const truth = res(ENT('2026-01-01, 2026-02-11, 2027-01-01', '2026..2027') + 'first1 |> roll(Preceding, on: bizDay)\n', '2026-12-01', '2027-01-01');
    expect(truth.dates).toEqual(['2026-12-01', '2026-12-31']);
  });

  it('Following・頭側: 表の前の点が、表の最初の営業日へ寄り得る——その日までを註釈する', () => {
    // 月末を次の営業日へ。2025-12-31（水）は、分かっている表では営業日なので動かない（評価範囲の外）
    const known = res(KNOWN + 'monthEnd1 |> roll(Following, on: bizDay)\n', '2026-01-01', '2026-01-20');
    expect(known.dates).toEqual([]);
    expect(known.annotations).toHaveLength(1);
    expect(known.annotations[0].from).toBe('2026-01-01');
    expect(known.annotations[0].toMs).toBe(J(2026, 1, 2) + 1);       // 最初の既知の営業日 1/2（1/1 は祝日）を含む
    // 真の表（2025-12-31 は休み）では、12/31 の点が 2026-01-02 へ寄る
    const truth = res(ENT('2025-12-31, 2026-01-01, 2026-02-11', '2025..2026') + 'monthEnd1 |> roll(Following, on: bizDay)\n', '2026-01-01', '2026-01-20');
    expect(truth.dates).toEqual(['2026-01-02']);
  });

  it('中抜けの覆域: 抜けの中の点は、抜けの先（Following）・手前（Preceding）の既知軸点へ寄る——その点を註釈する', () => {
    // ax は 2026 年と 2028 年だけが分かっている点の表。2027 年に点が在ったかは未知
    const AX = 'ax = [2026-02-10, 2026-09-10, 2028-02-10, 2028-10-10] covering: 2026..2026, 2028..2028\n';
    const f = res(JPX + AX + '([2027-06-01] covering: ..) |> roll(Following, on: ax)\n', '2028-01-01', '2028-06-01');
    expect(f.dates).toEqual(['2028-02-10']);                 // 2027 年の後半に点が在れば、着地はそこになり 2028-02-10 は出ない
    expect(f.annotations).toHaveLength(1);
    expect(f.annotations[0].from).toBe('2028-01-01');
    expect(f.annotations[0].toMs).toBe(J(2028, 2, 10) + 1);  // 抜けの先の最初の既知軸点を含む
    const p = res(JPX + AX + '([2027-06-01] covering: ..) |> roll(Preceding, on: ax)\n', '2026-06-01', '2027-01-01');
    expect(p.dates).toEqual(['2026-09-10']);                 // 2027 年の前半に点が在れば、着地はそこになる
    expect(p.annotations).toEqual([expect.objectContaining({ from: '2026-09-10', to: '2027-01-01' })]);   // 抜けの手前の最後の既知軸点から
  });

  it('歩き込む側（規約の逆方向）は従来どおり: 表の端の手前の点は、表の外へ寄り得る', () => {
    // 月末を次の営業日へ。12/31（木）は営業日でそのまま。註釈は最後の既知軸点 12/31 から
    const r = res(KNOWN + 'monthEnd1 |> roll(Following, on: bizDay)\n', '2026-12-01', '2027-01-01');
    expect(r.dates).toEqual(['2026-12-31']);
    expect(r.annotations).toEqual([expect.objectContaining({ from: '2026-12-31', to: '2027-01-01' })]);
  });

  it('覆域の中に収まる狭い評価は註釈ゼロのまま・完結した軸は註釈を生まない', () => {
    expect(res(KNOWN + 'first1 |> roll(Preceding, on: bizDay)\n', '2026-06-01', '2026-07-01').annotations).toEqual([]);
    expect(res(KNOWN + 'monthEnd1 |> roll(Following, on: bizDay)\n', '2026-06-01', '2026-07-01').annotations).toEqual([]);
    const r = res(JPX + `
ax = [2026-03-10, 2028-02-10] covering: ..
([2027-06-01] covering: ..) |> roll(Following, on: ax)
`, '2026-01-01', '2029-01-01');
    expect(r.dates).toEqual(['2028-02-10']);
    expect(r.annotations).toEqual([]);
  });
});

// ---- 「分かっている表」と「真の表」の突き合わせ（shift-axis-annotation.test.ts と同じ型） ----

const DAY = 86_400_000;
const rng = (seed: number) => () => {            // mulberry32
  seed = (seed + 0x6D2B79F5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
const D = (s: string) => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10));
const daysOf = (from: string, toExcl: string, weekdaysOnly: boolean): number[] => {
  const out: number[] = [];
  for (let t = D(from); t < D(toExcl); t += DAY) { const w = new Date(t).getUTCDay(); if (!weekdaysOnly || (w !== 0 && w !== 6)) out.push(t); }
  return out;
};
const pick = (r: () => number, xs: number[], p: number) => xs.filter(() => r() < p);

interface Tally { trials: number; outside: number; inside: number }
function tally(known: ReturnType<typeof res>, truth: ReturnType<typeof res>, acc: Tally): void {
  const ms = new Map<string, number>();
  known.dates.forEach((d, i) => ms.set(d, known.points[i]));
  truth.dates.forEach((d, i) => ms.set(d, truth.points[i]));
  const k = new Set(known.dates), t = new Set(truth.dates);
  for (const [d, p] of ms) {
    if (k.has(d) === t.has(d)) continue;
    if (known.annotations.some(a => a.fromMs <= p && p < a.toMs)) acc.inside++; else acc.outside++;
  }
  acc.trials++;
}

describe('roll(on: 軸): 註釈の外では、分かっている表と真の表の結果が一致する', () => {
  it('祝日表の模型（真の表は覆域の外で軸点が減る）——頭・尾・中抜け・両方の規約', () => {
    const r = rng(20261127);
    const acc: Tally = { trials: 0, outside: 0, inside: 0 };
    for (let trial = 0; trial < 40; trial++) {
      const gap = r() < 0.4;
      const covering = gap ? '2026..2026, 2028..2028' : '2026..2027';
      const coveredDays = gap ? [...daysOf('2026-01-01', '2027-01-01', true), ...daysOf('2028-01-01', '2029-01-01', true)]
        : daysOf('2026-01-01', '2028-01-01', true);
      const outsideDays = gap ? [...daysOf('2025-10-01', '2026-01-01', true), ...daysOf('2027-01-01', '2028-01-01', true), ...daysOf('2029-01-01', '2029-04-01', true)]
        : [...daysOf('2025-10-01', '2026-01-01', true), ...daysOf('2028-01-01', '2028-04-01', true)];
      const inCov = pick(r, coveredDays, 0.06);
      const extra = pick(r, outsideDays, 0.35);                          // 真の表にだけ在る祝日
      const trueHol = [...inCov, ...extra].sort((a, b) => a - b);
      const conv = r() < 0.5 ? 'Following' : 'Preceding';
      const edges = gap ? ['2026-01-01', '2027-01-01', '2028-01-01', '2029-01-01'] : ['2026-01-01', '2028-01-01'];
      const from = D(edges[Math.floor(r() * edges.length)]) + Math.floor((r() - 0.5) * 30) * DAY;
      const to = from + (20 + Math.floor(r() * 30)) * DAY;
      const srcDays = pick(r, daysOf(iso(from - 20 * DAY), iso(to + 20 * DAY), false), 0.3);   // 確かな入力（土日・休みも含む）
      if (srcDays.length === 0) continue;
      const tail = `src = [${srcDays.map(iso).join(', ')}] covering: ..\nsrc |> roll(${conv}, on: bizDay)\n`;
      const known = res(ENT(inCov.map(iso).join(', '), covering) + tail, iso(from), iso(to));
      const truth = res(ENT(trueHol.map(iso).join(', '), '..') + tail, iso(from), iso(to));
      expect(truth.annotations).toEqual([]);
      tally(known, truth, acc);
    }
    expect(acc.outside).toBe(0);            // 註釈の外で食い違わない
    expect(acc.inside).toBeGreaterThan(20); // 空振りでない
    expect(acc.trials).toBeGreaterThan(30);
  }, 120_000);   // bizDay を紀元から実体化する評価を 80 回（混んだ機械でも時間切れにしない）

  it('点の表の模型（真の表は覆域の外で軸点が増える）——抜けの中から寄る点', () => {
    const r = rng(1127);
    const acc: Tally = { trials: 0, outside: 0, inside: 0 };
    for (let trial = 0; trial < 120; trial++) {
      const all = pick(r, daysOf('2026-01-01', '2029-01-01', true), 0.03);     // 真の軸（3 年・まばら）
      const knownAx = all.filter(t => t < D('2027-01-01') || t >= D('2028-01-01'));   // 2027 年は未知
      if (knownAx.length < 4) continue;
      const conv = r() < 0.5 ? 'Following' : 'Preceding';
      const srcPts = pick(r, daysOf('2026-01-01', '2029-01-01', false), 0.02);  // 確かな入力
      if (srcPts.length === 0) continue;
      const tail = `([${srcPts.map(iso).join(', ')}] covering: ..) |> roll(${conv}, on: ax)\n`;
      const known = res(JPX + `ax = [${knownAx.map(iso).join(', ')}] covering: 2026..2026, 2028..2028\n` + tail, '2026-01-01', '2029-01-01');
      const truth = res(JPX + `ax = [${all.map(iso).join(', ')}] covering: ..\n` + tail, '2026-01-01', '2029-01-01');
      expect(truth.annotations).toEqual([]);
      tally(known, truth, acc);
    }
    expect(acc.outside).toBe(0);
    expect(acc.inside).toBeGreaterThan(20);
    expect(acc.trials).toBeGreaterThan(100);
  });
});
