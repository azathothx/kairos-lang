// take(n, from:)・takeLast(n, until:) は、錨の外側で完結する註釈区間を輸送しない
// （ADR-37 改訂 11・F165・spec §4.10 の take 行と takeLast 行）
// - take は from: より前、takeLast は until: より後。数えが届かない側なので、条件は要らない
// - 錨の点を含む区間は残す（take は to > from:・takeLast は from ≤ until:）。数えに交差した区間の拡幅は従来どおり
// - 「分かっている表」と「真の表」の突き合わせ: 註釈を落とした評価では 2 つの結果が一致する（過小近似なし）。
//   註釈を残した評価では、2 つの結果が食い違う場面がある
// 変異で赤を実測してから数えた（写しの上で 1 か所ずつ）: take の条件を外す・takeLast の条件を外す・
// take の境を「to ≥ from:」に・take の境を 1 ms 先に・takeLast の境を「from < until:」に。
import { describe, it, expect } from 'vitest';
import { run } from '../src/index.ts';

/** 祝日表を差し替えられるカレンダー実体（bizDay ＝ everyDay \ (土日 | holidays)） */
const ENT = (holidays: string, covering: string) => `
premise TSE5 {
  calendar-system: Gregorian
  tz: "Asia/Tokyo"
  source: "test-calendar"
  asof: 2026-01-05
  satSun5 = everyDay |> filter(d => weekday(d) == Sat or weekday(d) == Sun)
  holidays = [${holidays}] covering: ${covering}
  nonWorking = satSun5 | holidays
}
premise JP5 { calendar-system: Gregorian; calendar: TSE5; tz: "Asia/Tokyo"; wkst: Mon }
@JP5
first1 = everyDay |> within(month) |> first
monthEnd1 = everyDay |> within(month) |> last
`;
const KNOWN = ENT('2026-01-01, 2026-02-11', '2026..2026');
/** 表の先（2027-01-01）が祝日だった場合 */
const TRUTH_TAIL = ENT('2026-01-01, 2026-02-11, 2027-01-01', '2026..2027');
/** 表の前（2025-12-31）が休みだった場合 */
const TRUTH_HEAD = ENT('2025-12-31, 2026-01-01, 2026-02-11', '2025..2026');

const JPX = `
premise JPX5 { calendar-system: Gregorian; tz: "Asia/Tokyo"; wkst: Mon }
@JPX5
tensha = [2026-01-06, 2026-03-05, 2026-05-25, 2026-07-24] covering: 2026..2026
`;

const res = (src: string, from: string, to: string) => run(src, { from, to }).results[0];
const Y = ['2026-01-01', '2027-01-01'] as const;

describe('takeLast(n, until:): until: より後に始まる註釈区間は輸送しない（ADR-37 改訂 11）', () => {
  const PREV = 'first1 |> roll(Preceding, on: bizDay)';

  it('前提: 入力（毎月 1 日を前の営業日へ）には、年末の註釈が載っている', () => {
    const up = res(KNOWN + PREV + '\n', ...Y);
    expect(up.annotations).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'out-of-coverage', from: '2026-12-31', to: '2027-01-01' }),
    ]));
  });

  it('until: が註釈区間より前: 直近 3 点は註釈なしで確定的に出る——真の表でも同じ 3 点', () => {
    const known = res(KNOWN + PREV + ' |> takeLast(3, until: 2026-10-22)\n', ...Y);
    expect(known.dates).toEqual(['2026-07-31', '2026-09-01', '2026-10-01']);
    expect(known.annotations).toEqual([]);
    const truth = res(TRUTH_TAIL + PREV + ' |> takeLast(3, until: 2026-10-22)\n', ...Y);
    expect(truth.dates).toEqual(known.dates);
  });

  it('境の手前: until: が註釈区間の始まりの前日——註釈なし・真の表でも同じ 3 点', () => {
    const known = res(KNOWN + PREV + ' |> takeLast(3, until: 2026-12-30)\n', ...Y);
    expect(known.dates).toEqual(['2026-10-01', '2026-10-30', '2026-12-01']);
    expect(known.annotations).toEqual([]);
    const truth = res(TRUTH_TAIL + PREV + ' |> takeLast(3, until: 2026-12-30)\n', ...Y);
    expect(truth.dates).toEqual(known.dates);
  });

  it('境の上: until: が註釈区間の始まりの点——註釈は残り、過去側すべてへ広がる（真の表では答えが変わる）', () => {
    const known = res(KNOWN + PREV + ' |> takeLast(3, until: 2026-12-31)\n', ...Y);
    expect(known.dates).toEqual(['2026-10-01', '2026-10-30', '2026-12-01']);
    expect(known.annotations).toHaveLength(1);
    expect(known.annotations[0]).toEqual(expect.objectContaining({ kind: 'out-of-coverage', from: '2026-01-01', to: '2027-01-01' }));
    // 真の表（2027-01-01 は祝日）では、1/1 の点が 12/31 へ寄って、直近 3 点に入る
    const truth = res(TRUTH_TAIL + PREV + ' |> takeLast(3, until: 2026-12-31)\n', ...Y);
    expect(truth.dates).toEqual(['2026-10-30', '2026-12-01', '2026-12-31']);
  });

  it('入力が表そのもの: 評価範囲が覆域の先まで延びていても、until: が覆域の中なら註釈なし', () => {
    const r = res(JPX + 'tensha |> takeLast(2, until: 2026-08-21)\n', '2026-01-01', '2027-06-01');
    expect(r.dates).toEqual(['2026-05-25', '2026-07-24']);
    expect(r.annotations).toEqual([]);
  });

  it('不変: until: が覆域の尾を越えると、全出力が暫定（註釈は評価範囲の全体）', () => {
    // 錨をまたぐ註釈区間の、until: より後の部分は切らない（切るかどうかは未決。90-open 3-30）
    const r = res(JPX + 'tensha |> takeLast(2, until: 2027-01-15)\n', '2026-01-01', '2027-06-01');
    expect(r.dates).toEqual(['2026-05-25', '2026-07-24']);
    expect(r.annotations).toHaveLength(1);
    expect(r.annotations[0]).toEqual(expect.objectContaining({ kind: 'out-of-coverage', from: '2026-01-01', to: '2027-06-01' }));
  });
});

describe('take(n, from:): from: より前で完結する註釈区間は輸送しない（ADR-37 改訂 11）', () => {
  const NEXT = 'monthEnd1 |> roll(Following, on: bizDay)';

  it('前提: 入力（月末を次の営業日へ）には、年初の註釈が載っている', () => {
    const up = res(KNOWN + NEXT + '\n', ...Y);
    expect(up.annotations).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'out-of-coverage', from: '2026-01-01', to: '2026-01-02' }),
    ]));
  });

  it('from: が註釈区間より後: 先頭 2 点は註釈なしで確定的に出る——真の表でも同じ 2 点', () => {
    const known = res(KNOWN + NEXT + ' |> take(2, from: 2026-03-01)\n', ...Y);
    expect(known.dates).toEqual(['2026-03-02', '2026-03-31']);
    expect(known.annotations).toEqual([]);
    const truth = res(TRUTH_HEAD + NEXT + ' |> take(2, from: 2026-03-01)\n', ...Y);
    expect(truth.dates).toEqual(known.dates);
  });

  it('境の先: from: が註釈区間の最後の点の翌日——註釈なし・真の表でも同じ 2 点', () => {
    const known = res(KNOWN + NEXT + ' |> take(2, from: 2026-01-03)\n', ...Y);
    expect(known.dates).toEqual(['2026-02-02', '2026-03-02']);
    expect(known.annotations).toEqual([]);
    const truth = res(TRUTH_HEAD + NEXT + ' |> take(2, from: 2026-01-03)\n', ...Y);
    expect(truth.dates).toEqual(known.dates);
  });

  it('境の上: from: が註釈区間の最後の点（最初の既知の営業日 1/2）——註釈は残る（真の表では答えが変わる）', () => {
    const known = res(KNOWN + NEXT + ' |> take(2, from: 2026-01-02)\n', ...Y);
    expect(known.dates).toEqual(['2026-02-02', '2026-03-02']);
    expect(known.annotations).toHaveLength(1);
    expect(known.annotations[0]).toEqual(expect.objectContaining({ kind: 'out-of-coverage', from: '2026-01-01', to: '2027-01-01' }));
    // 真の表（2025-12-31 は休み）では、12/31 の点が 1/2 へ寄って、先頭 2 点に入る
    const truth = res(TRUTH_HEAD + NEXT + ' |> take(2, from: 2026-01-02)\n', ...Y);
    expect(truth.dates).toEqual(['2026-01-02', '2026-02-02']);
  });

  it('入力が表そのもの: 評価範囲が覆域の前から始まっていても、from: が覆域の始まり以後なら註釈なし', () => {
    // 表の前の註釈区間は、覆域の始まり（2026-01-01 の 0 時）の手前で終わる＝from: の点を含まない
    const r = res(JPX + 'tensha |> take(2, from: 2026-01-01)\n', '2025-06-01', '2026-12-31');
    expect(r.dates).toEqual(['2026-01-06', '2026-03-05']);
    expect(r.annotations).toEqual([]);
  });

  it('不変: from: が覆域の前だと、数えが註釈に交差する——from: から先すべてが暫定', () => {
    // 錨をまたぐ註釈区間の、from: より前の部分は切らない（切るかどうかは未決。90-open 3-30）
    const r = res(JPX + 'tensha |> take(2, from: 2025-12-01)\n', '2025-06-01', '2026-12-31');
    expect(r.dates).toEqual(['2026-01-06', '2026-03-05']);
    expect(r.annotations).toHaveLength(1);
    expect(r.annotations[0]).toEqual(expect.objectContaining({ kind: 'out-of-coverage', from: '2025-06-01', to: '2026-12-31' }));
  });
});
