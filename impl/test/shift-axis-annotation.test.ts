// shift(n, unit: 点列軸) の軸の註釈区間の依存像（ADR-37 改訂 8・F163・spec §4.10 の shift 行）
// - 軸が表の外で「値は出るが註釈つき」（bizDay の退化）のとき、その上を歩いた着地は註釈つきで出る
// - 註釈の有無は評価範囲の取り方（実体化の端の曜日）に依らない
// - 覆域の中だけの評価でも、歩きが表の外を読む着地は註釈される（負の n・覆域の頭側・中抜け）
// - 延ばすのは着地の側（n の向き）だけ。覆域の中に収まる狭い評価・完結した軸は、註釈ゼロのまま
// - 「分かっている表」と「真の表」の突き合わせ: 註釈の外では 2 つの結果が一致する（過小近似なし）
// 変異で赤を実測してから数えた（写しの上で 1 か所ずつ）: 依存像の項を落とす・延ばす向きを逆にする（歩き込む側だけ）・
// 歩数を 1 つ減らす（先の側・手前の側）・実体化の範囲の外の抑えを外す（先の側・手前の側）。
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
mon = everyDay |> filter(d => weekday(d) == Mon)
`;
const KNOWN = ENT('2026-01-01, 2026-02-11', '2026..2026');
/** 真の表: 2027 年の祝日が後から届いた版（2026 年の中身は同じ） */
const TRUE = ENT('2026-01-01, 2026-02-11, 2027-01-01, 2027-02-11', '2026..2027');

const JPX = `
premise JPX { calendar-system: Gregorian; tz: "Asia/Tokyo"; wkst: Mon }
@JPX
`;

const res = (src: string, from: string, to: string) => run(src, { from, to }).results[0];

describe('shift(unit: 点列軸): 軸の註釈区間の依存像（ADR-37 改訂 8）', () => {
  it('表の外で退化した bizDay の上を歩いた着地は、値を出しつつ註釈する', () => {
    const r = res(KNOWN + 'mon |> shift(+3, unit: bizDay)\n', '2027-02-01', '2027-02-20');
    expect(r.dates).toEqual(['2027-02-04', '2027-02-11', '2027-02-18']);   // 値は退化して出る（2/11 は実際は祝日）
    expect(r.annotations).toEqual([
      expect.objectContaining({ kind: 'out-of-coverage', source: 'TSE2.holidays', from: '2027-02-01', to: '2027-02-20' }),
    ]);
    // 同じ式を真の表で評価すると 2/11 は出ない——食い違う着地は註釈の中にある
    expect(res(TRUE + 'mon |> shift(+3, unit: bizDay)\n', '2027-02-01', '2027-02-20').dates)
      .toEqual(['2027-02-04', '2027-02-12', '2027-02-18']);
  });

  it('註釈の有無は評価範囲の終わりの取り方に依らない（実体化の端の曜日で変わっていた）', () => {
    // 旧: 註釈が付くのは、実体化の端（to+400 日）の直前の月曜が 3 歩ぶんの軸点を持たない日だけだった
    // （to=2027-02-18〜21 は註釈なし・それ以外は註釈あり）
    for (const to of ['2027-02-15', '2027-02-16', '2027-02-17', '2027-02-18', '2027-02-19', '2027-02-20', '2027-02-21', '2027-02-22']) {
      const r = res(KNOWN + 'mon |> shift(+3, unit: bizDay)\n', '2027-02-01', to);
      expect(r.annotations, `to=${to}`).toEqual([expect.objectContaining({ from: '2027-02-01', to })]);
    }
  });

  it('負の n: 覆域の中だけの評価でも、表の外から歩いてきた着地は註釈される', () => {
    // 2027-01-04（月）から 3 営業日前。分かっている表では 1/1（金）を営業日に数えて 12/30、真の表では 12/29
    const known = res(KNOWN + 'mon |> shift(-3, unit: bizDay)\n', '2026-12-25', '2027-01-01');
    const truth = res(TRUE + 'mon |> shift(-3, unit: bizDay)\n', '2026-12-25', '2027-01-01');
    expect(known.dates).toEqual(['2026-12-30']);
    expect(truth.dates).toEqual(['2026-12-29']);
    // 覆域の終わりの手前 3 個の既知軸点（12/29・12/30・12/31）までが着地の側（負の n の着地は手前）
    expect(known.annotations).toEqual([expect.objectContaining({ from: '2026-12-29', to: '2027-01-01' })]);
  });

  it('正の n: 覆域の頭側は、覆域の始まりから n 個目の既知軸点までが着地の側', () => {
    // 2025 年の祝日は未知。2025-12-29（月）から 3 営業日後は、分かっている表では 2026-01-02
    const r = res(KNOWN + 'mon |> shift(+3, unit: bizDay)\n', '2026-01-01', '2026-02-01');
    expect(r.dates[0]).toBe('2026-01-02');
    // 既知軸点は 1/2・1/5・1/6（1/1 は祝日）。註釈の終わりは 1/6 を含む
    expect(r.annotations).toHaveLength(1);
    expect(r.annotations[0].from).toBe('2026-01-01');
    expect(r.annotations[0].toMs).toBe(Date.UTC(2026, 0, 5, 15) + 1);   // 2026-01-06T00:00+09:00 の 1 ms 後
    expect(r.dates.filter(d => d > '2026-01-06')).toEqual(['2026-01-08', '2026-01-15', '2026-01-22', '2026-01-29']);
  });

  it('延ばすのは着地の側だけ: 表の外へ歩き込む入力の帯（n の逆向き）には付けない', () => {
    // 2026 年の中の評価。12/28（月）+3 は 12/31 で確定。12/29 以降から出た歩きは 2027 年へ着く——着地は評価範囲の外。
    // 範囲の中の結果は表の中だけで決まるので、註釈ゼロ（真の表でも同じ 5 点）
    const r = res(KNOWN + 'mon |> shift(+3, unit: bizDay)\n', '2026-12-01', '2027-01-01');
    expect(r.dates).toEqual(['2026-12-03', '2026-12-10', '2026-12-17', '2026-12-24', '2026-12-31']);
    expect(r.annotations).toEqual([]);
    expect(res(TRUE + 'mon |> shift(+3, unit: bizDay)\n', '2026-12-01', '2027-01-01').dates).toEqual(r.dates);
  });

  it('中抜けの覆域: 抜けを通り抜けた歩きの着地（抜けの先）も註釈される', () => {
    // ax は 2026 年と 2028 年だけが分かっている点の表。2027 年に点が在ったかは未知
    const src = JPX + `
ax = [2026-03-10, 2026-09-10, 2028-02-10, 2028-06-10, 2028-10-10] covering: 2026..2026, 2028..2028
([2026-09-10] covering: ..) |> shift(+1, unit: ax)
`;
    const r = res(src, '2028-01-01', '2029-01-01');
    expect(r.dates).toEqual(['2028-02-10']);                 // 分かっている表での着地
    // 2027 年に点が 1 つ在れば、着地はそこになり 2028-02-10 は出ない——抜けの先の 1 個目の既知軸点までが着地の側
    expect(r.annotations).toHaveLength(1);
    expect(r.annotations[0].from).toBe('2028-01-01');
    expect(r.annotations[0].toMs).toBe(Date.UTC(2028, 1, 9, 15) + 1);
  });

  it('覆域の中に収まる狭い評価は註釈ゼロのまま——狭い評価範囲を殺さない', () => {
    const r = res(KNOWN + 'mon |> shift(+3, unit: bizDay)\n', '2026-02-01', '2026-02-20');
    expect(r.dates).toEqual(['2026-02-05', '2026-02-13', '2026-02-19']);   // 2/11 を飛ばす
    expect(r.annotations).toEqual([]);
    expect(res(KNOWN + 'mon |> shift(-3, unit: bizDay)\n', '2026-06-01', '2026-07-01').annotations).toEqual([]);
  });

  it('完結した軸（covering: ..）は註釈を生まない', () => {
    const r = res(JPX + `
ax = [2026-03-10, 2026-09-10, 2028-02-10] covering: ..
([2026-09-10] covering: ..) |> shift(+1, unit: ax)
`, '2026-01-01', '2029-01-01');
    expect(r.dates).toEqual(['2028-02-10']);
    expect(r.annotations).toEqual([]);
  });

  it('n = 0 は所属だけを読む——軸の註釈区間そのまま（延ばさない）', () => {
    const r = res(KNOWN + 'mon |> shift(0, unit: bizDay)\n', '2026-12-01', '2027-01-20');
    expect(r.annotations).toEqual([expect.objectContaining({ from: '2027-01-01', to: '2027-01-20' })]);
  });

  it('実体化の範囲の外だけにある註釈区間は延ばさない（覆域を広げても註釈は増えない）', () => {
    // 覆域の終わり（2040 年末）は実体化の端（to+400 日）より先。300 営業日は 400 日より長いので、実体化の端から
    // 数えて延ばすと註釈が評価範囲へ入ってしまう——実体化された歩きは 2041 年に届かないので、延ばさない
    const wide = ENT('2026-01-01, 2026-02-11', '1955..2040');
    expect(res(wide + 'mon |> shift(-300, unit: bizDay)\n', '2026-06-01', '2026-07-01').annotations).toEqual([]);
    // 覆域の始まり（1955 年）は紀元より前。紀元の直後の評価に、頭側の註釈が入らない
    const head = JPX + `
h = [2026-02-11] covering: 1955..2040
ax = everyDay \\ h
([1970-01-02] covering: ..) |> shift(+3, unit: ax)
`;
    const r = res(head, '1970-01-01', '1970-02-01');
    expect(r.dates).toEqual(['1970-01-05']);
    expect(r.annotations).toEqual([]);
  });
});

// ---- 「分かっている表」と「真の表」の突き合わせ ----
// 真の表は、覆域の外に乱数で祝日（軸点が減る）または点（軸点が増える）を足したもの。覆域の中は同じ。
// 入力は、どちらの軸にも乗っている確かな点（covering: .. の表）。規範（過小近似は不可）＝註釈の外では結果が一致する。

const DAY = 86_400_000;
const rng = (seed: number) => () => {            // mulberry32
  seed = (seed + 0x6D2B79F5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
const D = (s: string) => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10));
const weekdays = (from: string, toExcl: string): number[] => {
  const out: number[] = [];
  for (let t = D(from); t < D(toExcl); t += DAY) { const w = new Date(t).getUTCDay(); if (w !== 0 && w !== 6) out.push(t); }
  return out;
};
const pick = (r: () => number, xs: number[], p: number) => xs.filter(() => r() < p);

interface Tally { trials: number; outside: number; inside: number }

/** 2 つの結果の食い違いを、分かっている表の側の註釈の内と外に分けて数える */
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

describe('shift(unit: 点列軸): 註釈の外では、分かっている表と真の表の結果が一致する', () => {
  it('祝日表の模型（真の表は覆域の外で軸点が減る）——頭・尾・中抜け', () => {
    const r = rng(20261126);
    const acc: Tally = { trials: 0, outside: 0, inside: 0 };
    for (let trial = 0; trial < 40; trial++) {
      const gap = r() < 0.4;                                             // 中抜け（2027 年が未知）か、2027 年までの表か
      const covering = gap ? '2026..2026, 2028..2028' : '2026..2027';
      const coveredDays = gap ? [...weekdays('2026-01-01', '2027-01-01'), ...weekdays('2028-01-01', '2029-01-01')]
        : weekdays('2026-01-01', '2028-01-01');
      const outsideDays = gap ? [...weekdays('2025-10-01', '2026-01-01'), ...weekdays('2027-01-01', '2028-01-01'), ...weekdays('2029-01-01', '2029-04-01')]
        : [...weekdays('2025-10-01', '2026-01-01'), ...weekdays('2028-01-01', '2028-04-01')];
      const inCov = pick(r, coveredDays, 0.06);
      const extra = pick(r, outsideDays, 0.25);                          // 真の表にだけ在る祝日
      const trueHol = new Set([...inCov, ...extra]);
      const n = (1 + Math.floor(r() * 6)) * (r() < 0.5 ? -1 : 1);
      // 評価範囲は覆域の端をまたぐ 40 日前後
      const edges = gap ? ['2026-01-01', '2027-01-01', '2028-01-01', '2029-01-01'] : ['2026-01-01', '2028-01-01'];
      const from = D(edges[Math.floor(r() * edges.length)]) + Math.floor((r() - 0.5) * 30) * DAY;
      const to = from + (20 + Math.floor(r() * 30)) * DAY;
      // 入力: 真の表でも営業日である日（分かっている表の軸にも乗る）
      const srcDays = pick(r, weekdays(iso(from - 20 * DAY), iso(to + 20 * DAY)).filter(t => !trueHol.has(t)), 0.3);
      if (srcDays.length === 0) continue;
      const tail = `src = [${srcDays.map(iso).join(', ')}] covering: ..\nsrc |> shift(${n}, unit: bizDay)\n`;
      const known = res(ENT(inCov.map(iso).join(', '), covering) + tail, iso(from), iso(to));
      const truth = res(ENT([...trueHol].sort((a, b) => a - b).map(iso).join(', '), '..') + tail, iso(from), iso(to));
      expect(truth.annotations).toEqual([]);
      tally(known, truth, acc);
    }
    expect(acc.outside).toBe(0);            // 註釈の外で食い違わない
    expect(acc.inside).toBeGreaterThan(20); // 空振りでない（食い違いは註釈の中に出ている）
    expect(acc.trials).toBeGreaterThan(30);
  }, 120_000);   // bizDay を紀元から実体化する評価を 80 回（混んだ機械でも時間切れにしない）

  it('点の表の模型（真の表は覆域の外で軸点が増える）——抜けを通り抜ける歩き', () => {
    const r = rng(1126);
    const acc: Tally = { trials: 0, outside: 0, inside: 0 };
    for (let trial = 0; trial < 120; trial++) {
      const all = pick(r, weekdays('2026-01-01', '2029-01-01'), 0.03);     // 真の軸（3 年・まばら）
      const knownAx = all.filter(t => t < D('2027-01-01') || t >= D('2028-01-01'));   // 2027 年は未知
      if (knownAx.length < 4) continue;
      const n = (1 + Math.floor(r() * 3)) * (r() < 0.5 ? -1 : 1);
      const srcPts = pick(r, knownAx, 0.5);                                 // どちらの軸にも乗る確かな点
      if (srcPts.length === 0) continue;
      const tail = `([${srcPts.map(iso).join(', ')}] covering: ..) |> shift(${n}, unit: ax)\n`;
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
