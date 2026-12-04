// カレンダーページの「cron を貼る」（/calendar/・/en/calendar/＝2026-12-04・段 1）:
// crontab の行を読み、同じ日時になる Kairos の式に写す。写した式を評価器で評価した結果は、cron の決まりのとおりに並べた日時と同じ。
// 突き合わせの両側（写す・並べる）は同じ読み取り（parseCronExpr）を使うので、読み取りの誤りは、手で数えた日時の件で見る。
// 評価が重なるので it を分ける（1 本に束ねると、スイートの負荷時に既定の 30 秒を超える＝calendar.test.ts と同じ事情）。
import { describe, it, expect } from 'vitest';

type Field = { star: boolean; values: number[] };
type Cron = { expr: string; minute: Field; hour: Field; dom: Field; month: Field; dow: Field };
type Item = { text: string; status: 'ok' | 'error' | 'unsupported'; code?: string; detail?: string; times?: number; note?: string; cron?: Cron; kairos?: string[] };
type Range = { from: string; to: string; tz: string };
type CronMod = {
  MAX_LINES: number; MAX_TIMES: number; MAX_POINTS: number;
  normalizeCrontab: (t: string) => string;
  parseCrontab: (t: string) => { text: string; cron?: Cron; error?: { code: string; detail: string }; note?: string }[];
  parseCronExpr: (e: string) => Cron;
  cronToKairos: (c: Cron, n?: number) => { bindings: string[]; expr: string } | { unsupported: string; times: number };
  cronPlan: (t: string) => { items: Item[]; body: string; count: number };
  expandCron: (c: Cron, from: string, to: string) => string[];
  verifyCron: (c: Cron, dates: string[], r: Range) => { same: boolean; count: number; skipped: number; onlyCron: string[]; onlyExpr: string[] };
  estimatePoints: (t: string, from: string, to: string) => number;
  dstDays: (tz: string, from: string, to: string) => Set<string>;
  timesPerDay: (c: Cron) => number;
  cronTitle: (lang: string, t: string) => string;
  restateCron: (c: Cron, n?: number) => Restated | null;
  restateGain: (literal: string[], restated: string[]) => { runs: number; less: number } | null;
};
type Restated = { kind: 'nth' | 'eom'; n?: number; wd?: string; lo?: number; hi?: number; kairos: string[] };
type Cal = {
  buildSource: (lang: string, id: string, v: Record<string, string>) => string;
  packValues: (lang: string, id: string, v: Record<string, string>) => string;
  unpackValues: (lang: string, id: string, packed?: string) => Record<string, string>;
  defaultValues: (lang: string, id: string) => Record<string, string>;
  nameOf: (source: string) => string;
  restateName: (lang: string, rs: Restated) => string;
  restateSource: (lang: string, text: string, rs: Restated) => string;
};
type Run = (s: string, o: Range) => { results: { dates: string[]; annotations: unknown[] }[] };

const cron = await import(new URL('../../calendar/cron.js', import.meta.url).href) as CronMod;
const cal = await import(new URL('../../calendar/core.js', import.meta.url).href) as Cal;
const { run } = await import(new URL('../../playground/js/index.js', import.meta.url).href) as { run: Run };

const JST = 'Asia/Tokyo', NY = 'America/New_York';
const wall = (l: string) => (l.length === 10 ? `${l}T00:00` : l.slice(0, 16));
/** 1 行を写して評価した、壁時計の日時 */
const evalLine = (lang: string, line: string, r: Range) => {
  const res = run(cal.buildSource(lang, 'cron', { cron: line }), r).results;
  expect(res.length, line).toBe(1);
  return res[0].dates.map(wall);
};
/** 写した式が、cron の決まりで並べた日時と同じ */
const agree = (line: string, r: Range) => {
  const c = cron.parseCrontab(line)[0].cron!;
  const dates = run(cal.buildSource('ja', 'cron', { cron: line }), r).results[0].dates;
  const v = cron.verifyCron(c, dates, r);
  expect(v, `${line} [${r.from}, ${r.to})`).toMatchObject({ same: true, skipped: 0, onlyCron: [], onlyExpr: [] });
  expect(v.count, line).toBe(cron.expandCron(c, r.from, r.to).length);
  return v.count;
};
const Q = { from: '2026-12-01', to: '2027-03-01', tz: JST };   // 2026-12-01 は火曜。2 月（28 日まで）を含む

describe('カレンダーの「cron を貼る」: 貼った行と同じ日時になる式に写す', () => {
  it('読み取り: コメント・空行・環境変数の行は飛ばす・行末のコマンドは読み捨てる・あだ名・名前・読めない行は理由つき', () => {
    const pasted = [
      '# m h dom mon dow command', 'MAILTO=root', '', '  0 9 * * 1-5   /usr/local/bin/backup.sh --full', '@daily /opt/daily --token=SECRET',
      '0 22 * * MON,WED,FRI /opt/x', '0 0 12 * * ?', '0 0 L * *', '0 0 15W * *', '0 0 * * 5#2', '@reboot /opt/start', '30 2 * *', '61 0 * * *', '0 0 5-1 * *', '0 0 */0 * *',
    ].join('\r\n');
    const clean = cron.normalizeCrontab(pasted);
    expect(clean).not.toMatch(/backup|SECRET|opt|MAILTO|command/);                 // コマンドと環境変数は、状態にも URL にも残らない
    expect(clean.split('\n')[0]).toBe('0 9 * * 1-5');
    expect(cron.normalizeCrontab(clean)).toBe(clean);                              // 直した形は、もう 1 度通しても変わらない
    const lines = cron.parseCrontab(pasted);
    expect(lines.map(l => [l.text, l.error?.code ?? 'ok'])).toEqual([
      ['0 9 * * 1-5', 'ok'], ['@daily', 'ok'], ['0 22 * * MON,WED,FRI', 'ok'], ['0 0 12 * *', 'ok'],
      ['0 0 L * *', 'quartz'], ['0 0 15W * *', 'quartz'], ['0 0 * * 5#2', 'quartz'], ['@reboot', 'reboot'],
      ['30 2 * *', 'short'], ['61 0 * * *', 'field'], ['0 0 5-1 * *', 'field'], ['0 0 */0 * *', 'field'],
    ]);
    expect(lines[3].note).toBe('sixth');                                           // 6 つめの欄が「?」＝Quartz かもしれない、と知らせる
    expect(lines[0].note).toBeUndefined();
    expect(lines[2].cron!.dow.values).toEqual([1, 3, 5]);                         // WED の W は名前の一部（Quartz の W ではない）
    expect(lines[1].cron!.expr).toBe('0 0 * * *');
    // 欄の読み方: 一覧・範囲・刻み・名前・7 も日曜・「*」で始まるか
    const c = cron.parseCronExpr('*/20 8-10,22 1,15 jan-mar,DEC sun,7');
    expect(c.minute).toEqual({ star: true, values: [0, 20, 40] });
    expect(c.hour).toEqual({ star: false, values: [8, 9, 10, 22] });
    expect(c.dom.values).toEqual([1, 15]);
    expect(c.month.values).toEqual([1, 2, 3, 12]);
    expect(c.dow.values).toEqual([0]);
    expect(cron.parseCronExpr('5/15 * * * *').minute.values).toEqual([5, 20, 35, 50]);   // 「5/15」は 5 から 15 おき
    expect(cron.timesPerDay(c)).toBe(12);
    expect(() => cron.parseCronExpr('* * * *')).toThrow();
    // 上限: 行は 20 まで
    expect(cron.parseCrontab(Array.from({ length: 30 }, () => '0 0 * * *').join('\n')).length).toBe(cron.MAX_LINES);
    // 題（.ics の予定名・印刷の題）
    expect(cron.cronTitle('ja', '0 9 * * 1-5')).toBe('cron: 0 9 * * 1-5');
    expect(cron.cronTitle('ja', '0 9 * * 1-5\n@daily\n@reboot')).toBe('cron: 0 9 * * 1-5 ほか 2 行');
    expect(cron.cronTitle('en', '0 9 * * 1-5\n@daily')).toBe('cron: 0 9 * * 1-5 and 1 more');
    expect(cron.cronTitle('ja', '')).toBe('cron');
  });

  it('手で数えた日時と同じ（読み取りの誤りは、突き合わせでは見つからないので、ここで見る）', () => {
    const dec = { from: '2026-12-01', to: '2027-01-01', tz: JST };
    const T = (days: number[], time: string) => days.map(d => `2026-12-${String(d).padStart(2, '0')}T${time}`);
    // 2026 年 12 月: 1 日が火曜。月曜は 7・14・21・28、金曜は 4・11・18・25、日曜は 6・13・20・27
    expect(evalLine('ja', '0 9 * * 1-5', { ...dec, to: '2026-12-09' })).toEqual(T([1, 2, 3, 4, 7, 8], '09:00'));
    expect(evalLine('ja', '0 0 13 * 5', dec)).toEqual(T([4, 11, 13, 18, 25], '00:00'));            // 日と曜日の両方に制限＝どちらか
    expect(evalLine('ja', '0 0 1-7 * 1', dec)).toEqual(T([1, 2, 3, 4, 5, 6, 7, 14, 21, 28], '00:00'));   // 「第 1 月曜」にはならない
    expect(evalLine('ja', '0 0 */2 * 1', dec)).toEqual(T([7, 21], '00:00'));                       // 「*」で始まる欄が在れば、両方
    expect(evalLine('ja', '30 8,17 1,15 * *', dec)).toEqual(['2026-12-01T08:30', '2026-12-01T17:30', '2026-12-15T08:30', '2026-12-15T17:30']);
    for (const sunday of ['0 0 * * 0', '0 0 * * 7', '0 0 * * sun', '@weekly']) expect(evalLine('ja', sunday, dec), sunday).toEqual(T([6, 13, 20, 27], '00:00'));
    expect(evalLine('ja', '55 23 28-31 * *', { from: '2027-02-01', to: '2027-03-01', tz: JST })).toEqual(['2027-02-28T23:55']);   // 2027 年の 2 月は 28 日まで
    expect(evalLine('ja', '@monthly', Q)).toEqual(['2026-12-01T00:00', '2027-01-01T00:00', '2027-02-01T00:00']);
    expect(evalLine('ja', '0 0 29 2 *', { from: '2027-01-01', to: '2029-01-01', tz: JST })).toEqual(['2028-02-29T00:00']);        // うるう日
    expect(evalLine('ja', '0 0 31 * *', { from: '2027-01-01', to: '2027-07-01', tz: JST })).toEqual(['2027-01-31T00:00', '2027-03-31T00:00', '2027-05-31T00:00']);
    expect(evalLine('ja', '*/20 23 31 12 *', dec)).toEqual(['2026-12-31T23:00', '2026-12-31T23:20', '2026-12-31T23:40']);
  });

  it('写した式は、cron の決まりで並べた日時と同じ（日と曜日と月の形）', () => {
    const forms = ['0 9 * * *', '0 9 * * 1-5', '0 0 1,15 * *', '0 0 31 * *', '0 0 13 * 5', '0 6 * 1,7 *', '0 0 */2 * *', '5 4 * * sun', '0 22 * * mon-fri',
      '0 0 1 jan *', '15 3 * * 7', '0 0 */2 * 1', '0 0 1-7 * 1', '0 0 10-20 * 1,5', '0 12 * */3 *', '0 0 10-31/7 * *', '0 0 2-30/7 * *', '0 0 * 2 2-4'];
    let total = 0;
    for (const f of forms) total += agree(f, Q);
    expect(total).toBeGreaterThan(400);                                            // 空振りでない（点が在る）
  });

  it('写した式は、cron の決まりで並べた日時と同じ（時と分の形: 一覧・刻み・毎時）', () => {
    const month = { from: '2026-12-01', to: '2027-01-01', tz: JST };
    const forms = ['30 8,17 * * *', '55 23 28-31 * *', '0 */6 * * *', '0 */8 * * *', '0 9-17 * * 1-5', '0 * * * 6', '*/15 * * * *', '*/7 * * * *', '5 * * * *', '* * * * *', '0,30 * * * *', '10,20 3-4 * * 1'];
    let total = 0;
    for (const f of forms) total += agree(f, f === '* * * * *' ? { ...month, to: '2026-12-04' } : month);
    expect(total).toBeGreaterThan(10000);
    // 写し方の形: 毎日・毎時は刻み、時刻の組が少なければ at の和、日の条件は filter
    const k = (line: string) => cron.cronToKairos(cron.parseCronExpr(line), 3);
    expect(k('*/15 * * * *')).toEqual({ bindings: [], expr: 'everyInstant |> strideBy(15m, from: 2000-01-01T00:00)' });
    expect(k('0 * * * *')).toEqual({ bindings: [], expr: 'everyInstant |> strideBy(1h, from: 2000-01-01T00:00)' });
    expect(k('5 * * * *')).toEqual({ bindings: [], expr: '(everyInstant |> strideBy(1h, from: 2000-01-01T00:05))' });
    expect(k('0 9 * * 1-5')).toEqual({ bindings: [], expr: 'everyDay |> filter(d => weekday(d) != Sat and weekday(d) != Sun) |> at(T09:00)' });
    expect(k('30 8,17 * * *')).toEqual({ bindings: [], expr: '(everyDay |> at(T08:30)) | (everyDay |> at(T17:30))' });
    expect(k('0 9,18 1 * *')).toEqual({ bindings: ['days3 = everyDay |> filter(d => dayNo(d) == 1)'], expr: '(days3 |> at(T09:00)) | (days3 |> at(T18:00))' });
    expect(k('55 23 28-31 * *')).toEqual({ bindings: [], expr: 'everyDay |> filter(d => dayNo(d) >= 28) |> at(T23:55)' });
    expect(k('0 0 */2 * *')).toEqual({ bindings: [], expr: 'everyDay |> filter(d => dayNo(d) mod 2 == 1) |> at(T00:00)' });
    expect(k('0 0 10-20 * 1,5')).toEqual({ bindings: [], expr: 'everyDay |> filter(d => (dayNo(d) >= 10 and dayNo(d) <= 20) or weekday(d) == Mon or weekday(d) == Fri) |> at(T00:00)' });
    expect(k('0 0 1 1,7 *')).toEqual({ bindings: [], expr: 'everyDay |> filter(d => (monthNo(d) == 1 or monthNo(d) == 7) and dayNo(d) == 1) |> at(T00:00)' });
    // 段 1 では写さない形: 時刻の組が上限を超えて、毎日・毎時の刻みでもない
    expect(k('*/5 9-17 * * 1-5')).toEqual({ unsupported: 'dense', times: 108 });
    expect(k('*/10 * * * 1-5')).toEqual({ unsupported: 'dense', times: 144 });
    expect(cron.MAX_TIMES).toBe(48);
  });

  it('crontab まるごと: 行ごとの式が 1 つの定義に並ぶ・読めない行は飛ばして残りを評価する・穴の値は URL の v と往復する', () => {
    const pasted = '0 9 * * 1-5 /a\n0 9,18 1 * * /b\n@reboot /c\n*/5 9-17 * * 1-5 /d\n0 0 L * *\n*/30 * * * * /e\n10,20 3 * * 1 /f';
    const clean = cron.normalizeCrontab(pasted);
    const plan = cron.cronPlan(clean);
    expect(plan.items.map(i => i.status)).toEqual(['ok', 'ok', 'error', 'unsupported', 'error', 'ok', 'ok']);
    expect(plan.count).toBe(4);
    expect(plan.body.split('\n')).toEqual([
      'days2 = everyDay |> filter(d => dayNo(d) == 1)', 'days7 = everyDay |> filter(d => weekday(d) == Mon)',
      'everyDay |> filter(d => weekday(d) != Sat and weekday(d) != Sun) |> at(T09:00)', '(days2 |> at(T09:00)) | (days2 |> at(T18:00))',
      'everyInstant |> strideBy(30m, from: 2000-01-01T00:00)', '(days7 |> at(T03:10)) | (days7 |> at(T03:20))',
    ]);
    const src = cal.buildSource('ja', 'cron', { cron: clean });
    expect(cal.nameOf(src)).toBe('cron: 0 9 * * 1-5 ほか 6 行');
    const res = run(src, Q).results;
    expect(res.length).toBe(4);                                                    // 評価の結果の i 番めは、status が ok の i 番めの行
    const ok = plan.items.filter(i => i.status === 'ok');
    ok.forEach((it, i) => expect(cron.verifyCron(it.cron!, res[i].dates, Q), it.text).toMatchObject({ same: true, skipped: 0 }));
    // 突き合わせは、ずれを見つける（別の行の結果と比べると合わない）
    expect(cron.verifyCron(ok[0].cron!, res[1].dates, Q).same).toBe(false);
    expect(cron.verifyCron(ok[0].cron!, res[0].dates.slice(1), Q)).toMatchObject({ same: false, onlyCron: ['2026-12-01T09:00'], onlyExpr: [] });
    // 読める行が無くても、評価できる（0 点）
    expect(run(cal.buildSource('ja', 'cron', { cron: '@reboot' }), Q).results.map(r => r.dates.length)).toEqual([0]);
    expect(run(cal.buildSource('ja', 'cron', { cron: '' }), Q).results.map(r => r.dates.length)).toEqual([0]);
    // URL の v: text の穴は base64url。カンマ・改行・空白を含んでも往復する。壊れた値・無い値は既定に戻す
    const v = cal.packValues('ja', 'cron', { cron: clean });
    expect(v).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(cal.unpackValues('ja', 'cron', v)).toEqual({ cron: clean });
    expect(cal.unpackValues('ja', 'cron', undefined)).toEqual(cal.defaultValues('ja', 'cron'));
    expect(cal.unpackValues('ja', 'cron', '%%%')).toEqual(cal.defaultValues('ja', 'cron'));
    expect(cal.unpackValues('ja', 'cron', cal.packValues('ja', 'cron', { cron: '0 9 * * * /bin/secret' }))).toEqual({ cron: '0 9 * * *' });   // URL から来た値も、式の部分だけにする
    expect(cal.defaultValues('en', 'cron')).toEqual({ cron: '0 9 * * 1-5' });
    // 歯止め: 範囲の中の見込みの点数（日の条件を見ない上限）
    expect(cron.estimatePoints('* * * * *', '2026-12-01', '2027-12-01')).toBe(525600);
    expect(cron.estimatePoints('*/15 * * * *\n0 9 * * 1-5\n@reboot', '2026-12-01', '2027-12-01')).toBe(365 * 97);
    expect(cron.MAX_POINTS).toBe(200000);
  });

  it('夏時間の在る tz（英語のページ＝America/New_York）: 切り替えの日の前後を除いて同じ・切り替えの日の違いは決まった形', () => {
    const mar = { from: '2027-03-01', to: '2027-04-01', tz: NY }, nov = { from: '2027-11-01', to: '2027-12-01', tz: NY };
    expect([...cron.dstDays(NY, mar.from, mar.to)]).toEqual(['2027-03-14', '2027-03-13']);   // 3/14 に 1 時間進む
    expect([...cron.dstDays(NY, nov.from, nov.to)]).toEqual(['2027-11-07', '2027-11-06']);   // 11/7 に 1 時間戻る
    expect(cron.dstDays(JST, '2026-01-01', '2028-01-01').size).toBe(0);
    expect(cron.dstDays('No/Such_Zone', mar.from, mar.to).size).toBe(0);
    for (const r of [mar, nov]) {
      for (const line of ['30 2 * * *', '30 1 * * *', '0 * * * *', '*/15 * * * *', '0 */6 * * *', '0 9 * * 1-5']) {
        const c = cron.parseCrontab(line)[0].cron!;
        const dates = run(cal.buildSource('en', 'cron', { cron: line }), r).results[0].dates;
        expect(cron.verifyCron(c, dates, r), `${line} ${r.from}`).toMatchObject({ same: true, skipped: 2 });
      }
    }
    // 切り替えの日: 飛ぶ時刻（02:30）は 03:00 に寄る・2 回ある時刻（01:30）は 1 回だけ
    expect(evalLine('en', '30 2 * * *', { from: '2027-03-13', to: '2027-03-16', tz: NY })).toEqual(['2027-03-13T02:30', '2027-03-14T03:00', '2027-03-15T02:30']);
    expect(evalLine('en', '30 1 * * *', { from: '2027-11-06', to: '2027-11-09', tz: NY })).toEqual(['2027-11-06T01:30', '2027-11-07T01:30', '2027-11-08T01:30']);
  });
  it('日と曜日のどちらも * で始まらず、片方が全部の値を含む形は、毎日動く（「どちらか」がいつも成り立つ）', () => {
    // 2026-12-01 から 3 か月は 31 + 31 + 28 = 90 日
    for (const line of ['0 0 1-31 * 1', '0 0 5 * 0-6', '0 0 1-31 * sun-sat', '0 0 5 * 0-7']) {
      const k = cron.cronToKairos(cron.parseCronExpr(line), 1);
      expect(k, line).toEqual({ bindings: [], expr: 'everyDay |> at(T00:00)' });
      expect(agree(line, Q), line).toBe(90);
    }
    // 片方が * で始まれば「両方」＝いままでどおり
    expect(cron.cronToKairos(cron.parseCronExpr('0 0 * * 1'), 1)).toEqual({ bindings: [], expr: 'everyDay |> filter(d => weekday(d) == Mon) |> at(T00:00)' });
    expect(cron.cronToKairos(cron.parseCronExpr('0 0 5 * *'), 1)).toEqual({ bindings: [], expr: 'everyDay |> filter(d => dayNo(d) == 5) |> at(T00:00)' });
  });

  // ---- 定番の言い直し（2026-12-04・段 2）: cron に無い語（第 n ○曜・月末）の回り道に、「このつもりなら」の式を添える ----
  const restate = (line: string, n = 1) => cron.restateCron(cron.parseCronExpr(line), n);
  /** 言い直した式を評価した日時（評価器のラベルのまま） */
  const evalRestated = (lang: string, line: string, r: Range) => {
    const rs = restate(line);
    expect(rs, line).not.toBeNull();
    return run(cal.restateSource(lang, line, rs!), r).results[0].dates;
  };

  it('定番の言い直し: 当たる形は「第 n ○曜」と「月末」だけ。月と時刻の欄は引き継ぐ。当たらない形には何も出さない', () => {
    const NTH = 'everyDay |> filter(d => weekday(d) == ';
    expect(restate('0 0 1-7 * 1')).toEqual({ kind: 'nth', n: 1, wd: 'Mon', lo: 1, hi: 7, kairos: [`${NTH}Mon) |> within(month) |> nth(1) |> at(T00:00)`] });
    expect(restate('30 8 8-14 * wed')).toEqual({ kind: 'nth', n: 2, wd: 'Wed', lo: 8, hi: 14, kairos: [`${NTH}Wed) |> within(month) |> nth(2) |> at(T08:30)`] });
    expect(restate('0 0 15-21 * 0')).toMatchObject({ kind: 'nth', n: 3, wd: 'Sun', lo: 15, hi: 21 });
    expect(restate('0 0 22-28 * 7')).toEqual({ kind: 'nth', n: 4, wd: 'Sun', lo: 22, hi: 28, kairos: [`${NTH}Sun) |> within(month) |> nth(4) |> at(T00:00)`] });
    // 時刻が 2 つ以上: 日の列を束縛に出す（名前は行の番号から）
    expect(restate('0 9,17 1-7 * 5', 3)!.kairos).toEqual([`days3 = ${NTH}Fri) |> within(month) |> nth(1)`, '(days3 |> at(T09:00)) | (days3 |> at(T17:00))']);
    // 月の欄は、後ろの filter で引き継ぐ
    expect(restate('0 0 1-7 1,7 1')!.kairos).toEqual([`${NTH}Mon) |> within(month) |> nth(1) |> filter(d => monthNo(d) == 1 or monthNo(d) == 7) |> at(T00:00)`]);
    expect(restate('0 0 28-31 * *')).toEqual({ kind: 'eom', kairos: ['monthEnd |> at(T00:00)'] });
    expect(restate('0 0 28,29,30,31 * *')).toEqual({ kind: 'eom', kairos: ['monthEnd |> at(T00:00)'] });
    expect(restate('15 6 28-31 3-5 *')!.kairos).toEqual(['monthEnd |> filter(d => monthNo(d) >= 3 and monthNo(d) <= 5) |> at(T06:15)']);
    // 当たらない形: 曜日の欄が *（曜日が分からない）・最終○曜のつもりの 25-31・1 日ずれた範囲・曜日が 2 つ・曜日つきの 28-31・28-30・
    // 0-6 と書いた曜日（cron は毎日動く）・平日（営業日への言い直しは入れない）・* で始まる日の欄・1 日に 48 回を超える形
    for (const line of ['0 0 1-7 * *', '0 0 25-31 * 5', '0 0 1-8 * 1', '0 0 2-8 * 1', '0 0 1-6 * 1', '0 0 1-7 * 1,3', '0 0 28-31 * 1', '0 0 28-30 * *', '0 0 29-31 * *',
      '0 0 28-31 * 0-6', '0 9 * * 1-5', '0 0 */7 * 1', '* * 1-7 * 1', '0 0 * * 1', '0 0 1 * *', '@monthly',
      '0 0 1,7 * 1', '0 0 28,31 * *', '0 0 1-7 * */7', '0 0 28-31 * */2']) {   // 端だけ合う並び・* で始まる曜日の欄（cron は「両方」で動く）
      const c = line.startsWith('@') ? cron.parseCrontab(line)[0].cron! : cron.parseCronExpr(line);
      expect(cron.restateCron(c, 1), line).toBeNull();
    }
    // 名前と、題の行（「この式で見る」の先の、予定の名前になる）
    expect([restate('0 0 1-7 * 1')!, restate('0 0 22-28 * 7')!, restate('0 0 28-31 * *')!].map(rs => cal.restateName('ja', rs))).toEqual(['第 1 月曜', '第 4 日曜', '月末']);
    expect([restate('0 0 1-7 * 1')!, restate('30 8 8-14 * wed')!, restate('0 0 15-21 * 0')!, restate('0 0 22-28 * 7')!, restate('0 0 28-31 * *')!].map(rs => cal.restateName('en', rs)))
      .toEqual(['the first Monday of the month', 'the second Wednesday of the month', 'the third Sunday of the month', 'the fourth Sunday of the month', 'the last day of the month']);
    expect(cal.nameOf(cal.restateSource('ja', '0 0 1-7 * 1', restate('0 0 1-7 * 1')!))).toBe('cron: 0 0 1-7 * 1 → 第 1 月曜');
    expect(cal.nameOf(cal.restateSource('en', '0 0 28-31 * *', restate('0 0 28-31 * *')!))).toBe('cron: 0 0 28-31 * * → the last day of the month');
    expect(cal.restateSource('en', '0 0 28-31 * *', restate('0 0 28-31 * *')!).split('\n').slice(-2)).toEqual(['@US', 'monthEnd |> at(T00:00)']);
    expect(cal.restateSource('ja', '0 0 28-31 * *', restate('0 0 28-31 * *')!).split('\n').slice(-2)).toEqual(['@JP', 'monthEnd |> at(T00:00)']);
  });

  it('定番の言い直し: 手で数えた日付と同じ', () => {
    // 2026 年 12 月は 1 日が火曜、2027 年 1 月は 1 日が金曜、2 月は 1 日が月曜（28 日まで）
    expect(evalRestated('ja', '0 0 1-7 * 1', Q)).toEqual(['2026-12-07', '2027-01-04', '2027-02-01']);                       // 第 1 月曜
    expect(evalRestated('ja', '30 8 8-14 * 3', Q)).toEqual(['2026-12-09T08:30', '2027-01-13T08:30', '2027-02-10T08:30']);   // 第 2 水曜
    expect(evalRestated('ja', '0 0 15-21 * 5', Q)).toEqual(['2026-12-18', '2027-01-15', '2027-02-19']);                     // 第 3 金曜
    expect(evalRestated('ja', '0 0 22-28 * 7', Q)).toEqual(['2026-12-27', '2027-01-24', '2027-02-28']);                     // 第 4 日曜
    expect(evalRestated('ja', '0 0 28-31 * *', Q)).toEqual(['2026-12-31', '2027-01-31', '2027-02-28']);                     // 月末
    expect(evalRestated('ja', '0 0 28-31 2 *', { from: '2027-01-01', to: '2029-01-01', tz: JST })).toEqual(['2027-02-28', '2028-02-29']);   // うるう年の 2 月
    // 月の欄つき: 2027 年の 1 月と 7 月の第 1 月曜（7 月 1 日は木曜）
    expect(evalRestated('ja', '0 0 1-7 1,7 1', { from: '2027-01-01', to: '2028-01-01', tz: JST })).toEqual(['2027-01-04', '2027-07-05']);
    // 時刻が 2 つ: 2026 年 12 月の第 1 金曜は 4 日
    expect(evalRestated('ja', '0 9,17 1-7 * 5', { from: '2026-12-01', to: '2027-01-01', tz: JST })).toEqual(['2026-12-04T09:00', '2026-12-04T17:00']);
    // 英語のページ（America/New_York・@US）でも同じ日付
    expect(evalRestated('en', '0 0 1-7 * 1', { ...Q, tz: NY })).toEqual(['2026-12-07', '2027-01-04', '2027-02-01']);
    expect(evalRestated('en', '0 0 28-31 * *', { ...Q, tz: NY })).toEqual(['2026-12-31', '2027-01-31', '2027-02-28']);
  });

  it('定番の言い直し: 言い直した式の点は、写した式の点に全部含まれる（増える点は無い）。画面に出すのは、数が減るときだけ', () => {
    const two = { from: '2026-01-01', to: '2028-01-01' };
    for (const [lang, tz] of [['ja', JST], ['en', NY]] as const) {
      for (const line of ['0 0 1-7 * 1', '30 8 8-14 * 3', '0 0 15-21 * 5', '0 0 22-28 * 7', '0 9,17 1-7 * 5', '0 0 1-7 1,7 1', '0 0 28-31 * *', '15 6 28-31 3-5 *', '30 2 28-31 * *']) {
        const r = { ...two, tz };
        const literal = run(cal.buildSource(lang, 'cron', { cron: line }), r).results[0].dates;
        const restated = evalRestated(lang, line, r);
        const lit = new Set(literal);
        expect(restated.filter(x => !lit.has(x)), `${lang} ${line}`).toEqual([]);
        expect(restated.length, `${lang} ${line}`).toBeGreaterThan(0);
        expect(cron.restateGain(literal, restated), `${lang} ${line}`).toEqual({ runs: restated.length, less: literal.length - restated.length });
      }
    }
    // 回数（3 か月）: 第 1 月曜は 30 回が 3 回に、月末は 9 回が 3 回に
    const gain = (line: string) => cron.restateGain(run(cal.buildSource('ja', 'cron', { cron: line }), Q).results[0].dates, evalRestated('ja', line, Q));
    expect(gain('0 0 1-7 * 1')).toEqual({ runs: 3, less: 27 });
    expect(gain('0 0 28-31 * *')).toEqual({ runs: 3, less: 6 });
    // 出さない場合: 写しに無い点が 1 つでも在る・数が減らない（2027 年 2 月だけの範囲の 28-31 は、写しも月末も 28 日の 1 回）
    expect(cron.restateGain(['2026-12-01', '2026-12-07'], ['2026-12-07', '2026-12-08'])).toBeNull();
    expect(cron.restateGain(['2026-12-01', '2026-12-07'], ['2026-12-08'])).toBeNull();
    expect(cron.restateGain(['2027-02-28'], ['2027-02-28'])).toBeNull();
    expect(cron.restateGain(['2026-12-01', '2026-12-07'], ['2026-12-07'])).toEqual({ runs: 1, less: 1 });
    const feb = { from: '2027-02-01', to: '2027-03-01', tz: JST };
    expect(cron.restateGain(run(cal.buildSource('ja', 'cron', { cron: '0 0 28-31 * *' }), feb).results[0].dates, evalRestated('ja', '0 0 28-31 * *', feb))).toBeNull();
  });
});
