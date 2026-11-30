// Kairos 評価器（参照実装）
//
// 設計:
// - core 演算子だけを実装し、Gregorian は stdlib/gregorian.kairos（Kairos ソース）を評価して立てる。
// - 時間ストリームは計算範囲 [紀元 1970-01-01, to+マージン) で有界に実体化する（I7 の遅延・無限は
//   参照実装では近似。範囲外・1970 以前は未対応）。
// - TZ は固定オフセットのみ（DST 未対応）。市民日＝24h に縮退する。
// - カレンダー実体（ADR-35）と整列検査（ADR-36）は実装済み——整列タグは評価時伝播（静的検査の近似）で、
//   tz 成分は名札（幾何はグローバル固定オフセット）。
// - 範囲外出自（ADR-37）は実装済み——値随伴の区間註釈（輸送表 §4.10）・実効被覆域の分類器・
//   被覆主張・被覆サマリ。クリップは runProgram の結果組み立てで一度だけ（判断 8）。
// - 窓所属の述語 coincides（仮称）と stride の入力相対（ADR-38）は実装済み——証人規則の三分岐・
//   tz 静的検査・filter 輸送の逆像拡幅（F75）・stride の n 域検査。
// - 日付ラベル保存の再錨 rebase（仮称・ADR-40）と免除系の tz 名検査（ADR-36 改訂 2）は実装済み。
// - 営業時間の供給規約と標準導出（ADR-41）は実装済み——sessionOpens/sessionCloses の対宣言・整合性検査
//   （結合実効被覆域∩実体化範囲の局所交互・端の切り欠き・同時刻対の文脈順序）・実体相対の
//   bizOpen/bizClose/isOpen（証人三分岐・実体キーのメモ化）。時刻付き anchor/from: の日内
//   オフセットは壁時計ラベル読み（ADR-31 改訂 2＝F87 の修正）。
// - 未実装: Modified ロール・everyInstant の一般合成。詳細は README。
// - 前文 tz: は写像を要する評価の利用時に発火し、未宣言は誘導つき静的エラー（§3.6・ADR-33 判断 8。1.1.0 までは実行既定 tz に黙って落としていた＝90-open 3-23 (3)）。
import { clipMessage } from './lexer.js';
import { getTz, utcOfCivil } from './tz.js';
import { parseCoveringText, MEMBER_KEYS } from './parser.js';
/** 統治されたエラー。文言は長さ上限で切る（clipMessage——利用者の値を写す診断が 1 MB になっていた。三巡目） */
/** 前文メンバーのキー（§3.3 の表）——本体で裸名として参照され未解決のとき、宣言の誘導に使う */
const PREMISE_MEMBER_KEYS = new Set(['calendar-system', 'calendar', 'axis', 'roll', 'wkst', 'tz', 'source', 'granularity', 'asof', 'epoch']);
export class KairosError extends Error {
    constructor(msg) { super(clipMessage(msg)); }
}
/** 供給エラー（ADR-46 判断 7 (a)）: 解決失敗の機械可読な部分類。実装系（発報層等）は本分類を
 *  boot throw から除外して劣化運転に落としてよい——契約違反（KairosError）とは区別される */
export class SupplyError extends KairosError {
}
const DAY_MS = 86_400_000;
/** 実体化する窓・点の数の上限（参照実装の制限・言語の上限ではない）。配列の上限（2^32−1）を下回っていても
 *  ヒープが先に尽きるとプロセスごと落ち、診断にできない（還流 2026-10-26 緊急便 §2＝grid 1s で OOM・F147）。grid の窓列と strideBy の
 *  経過時間幅の点列は実体化しない（紀元または from: からの算術）——全列挙が要る形だけ、個数がこれを越えるとき誘導つき静的エラーで止める。
 *  grid の全列挙（窓列を点列に読む・split・span の全窓）は窓の上限 2^24 で統一＝点列に読んだ先でも窓が付いて回る（2^24〜2^27 の点列が
 *  選択子で崩れていた＝2026-10-29 所見 7）。strideBy の点列の全列挙（述語 filter・snapTo・shift・roll・結合子・segmentBy のマーカー・
 *  窓インスタンス参照）は 2^26＝V8 の packed double 配列が push で RangeError になる長さの下（Node 24 は 2^27 ちょうどで投げ、Node 22／20 は容量の伸び〈1.5 倍〉が先に越えて 112,813,858 で投げる＝2026-10-31 殻のセキュリティレビュー所見 5・engines >=20 の最も低い版で守れる値。これより上げない）。
 *  範囲に応じた実体化（点列直読み・選択子・take／takeLast・stride・filter(on:)）は範囲内の点数に比例し、この上限に掛かるのは
 *  範囲内の点数そのものが越えるときだけ（90-open 3-19） */
const GRID_WINDOWS_MAX = 2 ** 24; // 約 1,677 万窓（grid の全列挙の上限＝窓列も units も）
const STRIDE_POINTS_MAX = 2 ** 26; // 約 6,710 万点（strideBy の点の全列挙の上限＝旧の構築時の事前判定と同じ）
/** strideBy の範囲内の切り出し（出口・take／takeLast＝出力になる点）の上限。2^26 の内側でも出力の点ごとの値（日付文字列）が既定ヒープ
 *  （約 2 GB）を尽くす帯があり、実測では約 600 万点でプロセスごと落ちる（2026-10-30 機械レビュー所見 1）。その手前の 2 の冪＝約 419 万点で
 *  誘導つき静的エラーにする（grid の 2^24 は全列挙の上限で、出力の帯はこの PR の範囲外＝90-open 3-19 の註）。言語の上限ではない */
const STRIDE_RANGE_MAX = 2 ** 22; // 約 419 万点（strideBy の範囲内の切り出しの上限）
/** 上限値の表示（診断文）: 既定値（2^24・2^26・2^22）には出自の「（2^n）」を添える＝文言は従来どおり。RunOptions.limits で下げた値は実値だけ（1.1.1） */
const limitDesc = (n) => `${n.toLocaleString('en-US')}`
    + (n === GRID_WINDOWS_MAX || n === STRIDE_POINTS_MAX || n === STRIDE_RANGE_MAX ? `（2^${Math.log2(n)}）` : '');
const ARITH = Symbol('arith');
function arithOf(a) { return a[ARITH]; }
/** 算術グリッドの末端（最後の窓の end） */
function arithEnd(a) { return a.t0 + a.n * a.step; }
/** ms を含む窓の添字（なければ -1）。末端以後も -1＝実体化地平線（to+400 日）より先の時点を最後の窓に丸めない
 *  （丸めると 1.0 で止まっていた形が無言の捏造点になる。2026-10-29 所見 1） */
function arithIndexOf(a, ms) {
    if (a.n === 0 || ms < a.t0 || ms >= arithEnd(a))
        return -1;
    return Math.floor((ms - a.t0) / a.step);
}
/** start が ms 以上の最初の窓の添字（0..n。末端より先なら n） */
function arithLowerBound(a, ms) {
    return Math.min(a.n, Math.max(0, Math.ceil((ms - a.t0) / a.step)));
}
/** [lo, hi) に交差する窓の添字の範囲 [first, last]（交差しなければ undefined） */
function arithIntersect(a, lo, hi) {
    if (a.n === 0 || hi <= a.t0 || lo >= arithEnd(a))
        return undefined;
    const first = Math.max(0, Math.floor((lo - a.t0) / a.step));
    const last = Math.min(a.n - 1, Math.ceil((hi - a.t0) / a.step) - 1);
    return last >= first ? [first, last] : undefined;
}
function lazyArray(a, elem) {
    return new Proxy([], {
        get(target, key, recv) {
            if (key === 'length')
                return a.n;
            if (key === ARITH)
                return a;
            if (typeof key === 'string') {
                const i = Number(key);
                if (Number.isInteger(i) && i >= 0)
                    return i < a.n ? elem(i) : undefined;
            }
            const v = Reflect.get(target, key, recv);
            // 配列の既定メソッド（総称＝length と添字で動く）は at 以外すべて全列挙＝手書きの拒否リストでなく関数値のキーで判定
            // （ES2023 の toSorted／toReversed／with なども漏れない。2026-10-29 所見 14）
            if (typeof v === 'function' && key !== 'at' && a.n > a.limit)
                a.tooMany(a.est ?? a.n);
            return v;
        },
        has(target, key) {
            if (typeof key === 'string') {
                const i = Number(key);
                if (Number.isInteger(i))
                    return i >= 0 && i < a.n;
            }
            return Reflect.has(target, key);
        },
    });
}
/** 枠窓が算術グリッドのとき、選択子が回すべき窓の添字＝点を含む窓（昇順・重複なし）。pts は昇順なので直前値との比較で重複を除く
 *  （Set は 2^24 要素で生の RangeError＝2026-10-29 所見 2）。註釈区間に交差する窓は列挙しない＝選択子が区間ごとに O(1) で拡幅する（所見 4）。
 *  点列も算術列（strideBy）なら、点の数と点の張る窓の数の少ない方を回す（どちらも 1 歩 O(1)・点は実体化しない。90-open 3-19） */
function relevantWindowIdx(a, pts, tooMany, limit) {
    const out = [];
    const pa = arithOf(pts);
    if (pa) {
        if (pa.n === 0)
            return out;
        const span = arithIntersect(a, pa.t0, pa.t0 + (pa.n - 1) * pa.step + 1); // 点の張る閉区間に交差する窓
        if (!span)
            return out;
        if (span[1] - span[0] + 1 <= pa.n) {
            for (let i = span[0]; i <= span[1]; i++) { // 窓ごと: 窓 [s, e) に点があるか＝s 以上の最初の点の添字 < e 以上の最初の点の添字
                const s = a.t0 + i * a.step;
                if (arithLowerBound(pa, s) >= arithLowerBound(pa, s + a.step))
                    continue;
                if (out.length >= limit)
                    tooMany(out.length + 1);
                out.push(i);
            }
            return out;
        }
    }
    let prev = -1;
    for (let k = 0, len = pts.length; k < len; k++) { // 添字で回す＝遅延配列の全列挙の門（反復子）に掛けない
        const i = arithIndexOf(a, pts[k]);
        if (i < 0 || i === prev)
            continue;
        if (out.length >= limit)
            tooMany(out.length + 1);
        out.push(i);
        prev = i;
    }
    return out;
}
/** [lo, hi) に交差する窓の数（算術グリッドは O(1)） */
function countIvIn(iv, lo, hi) {
    const a = arithOf(iv);
    if (!a)
        return iv.filter(w => w.start < hi && w.end > lo).length;
    const r = arithIntersect(a, lo, hi);
    return r ? r[1] - r[0] + 1 : 0;
}
/** 範囲外分類の失敗（ADR-37 判断 6）: 失敗した参照点が依存の実効被覆域の外。
 *  ストリーム文脈（filter の述語）は捕まえて「落として註釈」、純値文脈はそのまま
 *  範囲外分類の明示エラーとして表面化する（「値なし」スロットは導入しない） */
export class OutOfCoverageSignal extends KairosError {
    entries;
    /** 述語が読んだ窓の区間（窓越し参照＝coincides 等）。filter の輸送はこの逆像へ拡幅する（F75・ADR-37 改訂 2） */
    window;
    constructor(msg, entries, window) {
        // 構築の間だけスタック採取を止める（90-open 2-1 ①・意味論不変）: at 展開の述語は覆域外の点を万単位で
        // 評価し、この構築が支配項になる（profile 首位）。捕捉側は instanceof と entries/window しか読まず
        // stack は見ない。他の KairosError は 1 回限りの診断なのでここだけ。finally で元の値に必ず戻す
        const limit = Error.stackTraceLimit;
        Error.stackTraceLimit = 0;
        try {
            super(msg);
        }
        finally {
            Error.stackTraceLimit = limit;
        }
        this.entries = entries;
        this.window = window;
    }
}
/** 実体化地平線の失敗（ADR-37 判断 8）: 述語の参照（cycle 射影・ordinalIn・epochOrdinal・coincides・ラベル射影）が
 *  計算範囲（to+400 日）の先、または実体化下限（紀元）より前の点を引いた。窓が無いのは言語の地平線ではなく参照実装の
 *  計算範囲なので、ストリーム文脈（filter の述語）はその点を落として `horizon-clip` 警告（snapTo／shift の三分岐①と
 *  同じ経路）、純値文脈はそのまま明示エラー。1.0.5 の F144（市民日への snapTo は地平線の先の点も残す）で、残した点が
 *  後段の weekday 等で「cycle: 点が対象窓の外」の硬エラーになっていた退行の直し（2026-11-08・F161） */
export class HorizonClipSignal extends KairosError {
    op;
    ms;
    constructor(op, ms, msg) {
        super(msg);
        this.op = op;
        this.ms = ms;
    }
}
/** 空テーブルの整列＝空虚適合（ADR-45・F98）: 違反しうる点が無いため全ての整列に空虚に適合する
 *  第三状態。「なし」（主張できない＝検査に落ちる）と別で、検査には**通り**、結合では相手の整列を
 *  継承する。tz 名検査（checkTzMembership）は kind が civil でないため自動で素通し（点ゼロに
 *  1 日ずれは起き得ない） */
const VACUOUS_GRAIN = { kind: 'vacuous', step: 0, phase: 0, off: 0, tz: '' };
const isVacuous = (a) => a?.kind === 'vacuous';
function gridEq(a, b) {
    if (isVacuous(a) || isVacuous(b))
        return true; // 空虚適合は相手が「なし」でも通す（ADR-45）
    return !!a && !!b && a.kind === b.kind && a.step === b.step && a.phase === b.phase
        && a.off === b.off && a.tz === b.tz;
}
const gridDesc = (a) => isVacuous(a) ? '空虚適合（空テーブル）'
    : a ? `${a.kind === 'civil' ? `市民日 ${a.step}d` : `経過 ${a.step}ms`} 位相 ${a.phase}`
        + `${a.off ? ` 日内 +${a.off}ms` : ''}${a.tz ? ` tz "${a.tz}"` : ''}` : 'なし';
function resultGrain(g) {
    if (!g || g.kind === 'vacuous')
        return null;
    return g.kind === 'civil' ? { kind: 'civil', step: g.step, phase: g.phase, off: g.off, tz: g.tz }
        : { kind: 'elapsed', step: g.step, phase: g.phase };
}
const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
/** 値型（数値・列挙名/文字列・論理）か——適用の引数型 dispatch（ADR-42 判断 4） */
const isValueV = (v) => typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean';
const kindOf = (v) => Array.isArray(v) ? 'list' : typeof v === 'object' && v !== null ? v.k : typeof v;
/** ラベル値の診断表示（識別子形はそのまま・数値・論理値は字面）と値域の表示（ADR-54 の診断）。値域は先頭 12 個まで表示し
 *  13 個以上は「, …」で打ち切る（干支 60 級の値域で診断が膨らまないため。reference/labelOrdinal.md「値域の外」に明記） */
const labelText = (l) => String(l);
const domainText = (domain) => `[${domain.slice(0, 12).map(labelText).join(', ')}${domain.length > 12 ? ', …' : ''}]`;
export class PremiseInstance {
    name;
    members;
    defs;
    base;
    constructor(name, members, defs, base) {
        this.name = name;
        this.members = members;
        this.defs = defs;
        this.base = base;
    }
    findDef(name) {
        return this.defs.get(name) ?? this.base?.findDef(name);
    }
    /** 定義側 premise の特定（external のスナップショット単位＝ADR-46 判断 5。member 解決規則の
     *  「定義側優先」〈ADR-35 判断 8〉と同じ向きの探索） */
    findDefOwner(name) {
        const def = this.defs.get(name);
        if (def)
            return { def, owner: this };
        return this.base?.findDefOwner(name);
    }
}
function childEnv(env, locals) {
    return { ...env, locals, parent: env };
}
export const DEFAULT_LIMITS = Object.freeze({
    gridWindows: GRID_WINDOWS_MAX, stridePoints: STRIDE_POINTS_MAX, strideRange: STRIDE_RANGE_MAX,
});
/** 区間註釈の正準一行表示。CLI と doctest（`#~>` 照合）で共有——書式のズレを封じる */
export function formatAnnotation(a) {
    return `範囲外 ${a.from}..${a.to}（${a.source} covering ${a.covering}${a.asof ? `, asof ${a.asof}` : ''}）`;
}
export class Runtime {
    premises = new Map();
    topBindings = new Map();
    /** stdlib（Gregorian・Fiscal・ISOWeek）の束縛定義の実体＝登録時に捕捉（registerPremise(st, true)＝index.ts）。標準糖衣 at／since／before の
     *  名指し検査はこの集合への所属で判定する（名前の再解決は利用側の premise Gregorian {…} 再定義に掛かる。2026-10-29 所見 8） */
    stdlibDecls = new Set();
    warnings = [];
    /** 本体式の段ごとの記録を残す（RunOptions.explain） */
    explain = false;
    /** 結果の出口のラベルを計算する（RunOptions.labels。false＝人間表示・next の探索窓では計算しない） */
    labels = true;
    /** 実体化の上限（RunOptions.limits で既定より下げる。index.ts が検査して入れる） */
    limits = { ...DEFAULT_LIMITS };
    /** external の解決子（ADR-46。RunOptions.resolve から） */
    resolver;
    /** 被覆サマリの収集（ADR-37 判断 7 (b)）: 評価が参照した各データ源・被覆主張 */
    coverage = new Map();
    vocab = new Set(['Following', 'Preceding', 'Modified', 'latest',
        'clip', 'drop', 'error', 'keep']);
    tzName; // 実行既定 tz（CLI/API 引数）＝評価範囲の端点と表示だけ。写像の tz は在圏の前文 tz:（tzNameOf）
    tz; // 実行既定 tz の幾何（表示・from/to 解決）
    epoch; // 1970-01-01T00:00（実行既定 tz）の UTC ms＝実体化の下限
    computeEnd;
    fromMs;
    toMs;
    constructor(fromMs, toMs, tz) {
        this.fromMs = fromMs;
        this.toMs = toMs;
        this.tzName = tz;
        this.tz = getTz(tz);
        this.epoch = this.tz.civilDayStart(1970, 1, 1);
        this.computeEnd = toMs + 400 * DAY_MS;
        if (fromMs < this.epoch)
            throw new KairosError('参照実装の評価範囲は 1970-01-01 以降（実装定義の下限。言語の軸に下限はない）');
        // 逆順の範囲は黙って 0 点だった（境界チェックリスト 2026-09-29・F117）。from = to は空の範囲として正当
        if (toMs < fromMs)
            throw new KairosError('評価範囲が逆順: to が from より前（[from, to) は半開区間・to は排他。from = to なら空の範囲）');
    }
    /** 実行既定 tz での錨打ち（表示・asof 等の寛容な文脈。隙間→最初の瞬間・重複→最初の候補） */
    dateToMs(d) {
        const local = utcOfCivil(d.y, d.mo, d.d, d.h, d.mi, Math.floor(d.s), Math.round((d.s % 1) * 1000));
        return this.tz.anchor(local).ms;
    }
    /** 表示形（実行既定 tz の市民ラベル） */
    fmt(ms) {
        return this.tz.format(ms);
    }
}
// ---- 補助: explain の字面（引数は名前・数値・文字列・日付だけ展開＝実行計画の見出し） ----
function exprLabel(e) {
    switch (e.t) {
        case 'name': return e.name;
        case 'qualified': return `${e.ns}.${e.name}`;
        case 'num': return String(e.v);
        case 'str': return JSON.stringify(e.v);
        case 'call': return `${exprLabel(e.callee)}(${e.args.map(argLabel).join(', ')})`;
        case 'pipe': return `(${exprLabel(e.head)} |> …)`;
        case 'combine': return `(${exprLabel(e.l)} ${e.op} ${exprLabel(e.r)})`;
        case 'list': return '[…]';
        case 'lambda': return 'λ';
        default: return '…';
    }
}
function argLabel(a) {
    const v = exprLabel(a.value);
    return a.name ? `${a.name}: ${v}` : v;
}
function stageLabel(st) {
    const name = `${st.ns ? `${st.ns}.` : ''}${st.name}`;
    return st.args.length ? `${name}(${st.args.map(argLabel).join(', ')})` : name;
}
// ---- 補助: 結果の出口のラベル（1.0 追補 29・90-open 2-7）——本体式が参照する束縛の列挙 ----
/** 本体式の自由名（name・qualified）を文書順に・重複なく集める。ラムダの仮引数で束縛された名前・core 語・段名は除く
 *  （段名は糖衣＝ラムダでラベル源にならない）。字面で数える＝評価が走らなかった枝（0 点の filter の述語）も参照に数える */
function freeNames(e, bound, out) {
    const go = (x) => freeNames(x, bound, out);
    switch (e.t) {
        case 'name':
            if (!bound.has(e.name) && !CORE_WORDS.has(e.name) && !out.has(e.name))
                out.set(e.name, e);
            break;
        case 'qualified': {
            const k = `${e.ns}.${e.name}`;
            if (!out.has(k))
                out.set(k, e);
            break;
        }
        case 'num':
        case 'date':
        case 'time':
        case 'width':
        case 'str': break;
        case 'list':
            for (const el of e.elems) {
                if (el.t === 'range') {
                    go(el.a);
                    go(el.b);
                }
                else
                    go(el);
            }
            for (const c of e.covering ?? []) {
                if (c.a)
                    go(c.a);
                if (c.b)
                    go(c.b);
            }
            if (e.labels)
                go(e.labels);
            break;
        case 'cycleLabels':
            go(e.list);
            go(e.anchor);
            break;
        case 'lambda':
            freeNames(e.body, new Set([...bound, ...e.params]), out);
            break;
        case 'call':
            go(e.callee);
            for (const a of e.args)
                go(a.value);
            break;
        case 'index':
            go(e.target);
            go(e.index);
            break;
        case 'pipe':
            go(e.head);
            for (const st of e.stages)
                for (const a of st.args)
                    go(a.value);
            break;
        case 'combine':
        case 'bin':
            go(e.l);
            go(e.r);
            break;
        case 'not':
        case 'neg':
            go(e.e);
            break;
        case 'ternary':
            go(e.c);
            go(e.a);
            go(e.b);
            break;
        case 'gen':
            go(e.operand);
            go(e.arg);
            for (const v of Object.values(e.named))
                go(v);
            break;
    }
    return out;
}
/** ラベル付き束縛の判定（2-7 の規則）: external／テーブルリテラルの `labels:`（点列への並行ラベル）・cycle（周期ラベル）・
 *  segmentBy の `labels:`（窓列への並行・周期ラベル）。`label:` 付与式（計算ラベル）は含めない */
function isLabeledV(v) {
    if (!isObj(v))
        return false;
    if (v.k === 'cycle')
        return true;
    if (v.k === 'table')
        return v.labels !== undefined;
    if (v.k === 'stream' && v.wins.length > 0) {
        const top = v.wins[v.wins.length - 1];
        return top.labels !== undefined || top.labelsCycle !== undefined;
    }
    return false;
}
// ---- 補助: 区間・点列 ----
/** start でソート済みの区間列から ms を含む区間の添字（なければ -1） */
function ivIndexOf(iv, ms) {
    const a = arithOf(iv);
    if (a)
        return arithIndexOf(a, ms);
    let lo = 0, hi = iv.length - 1, ans = -1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (iv[mid].start <= ms) {
            ans = mid;
            lo = mid + 1;
        }
        else
            hi = mid - 1;
    }
    return ans >= 0 && ms < iv[ans].end ? ans : -1;
}
// ---- 点列の補助。点列は昇順の number[] で、strideBy（経過時間幅）の点列は算術の遅延配列（arithOf が立つ）でもある（90-open 3-19）。
// 遅延配列は length と添字だけで引く（関数値のキー＝全列挙の門に掛けない）。全列挙が要る消費側は ptPlain で明示的に実体化する（門はそこ） ----
/** 算術点列（t0 + i·step・i ∈ [0, n)）での ms の添字（点でなければ -1） */
function arithPointIndex(a, ms) {
    const d = ms - a.t0;
    if (d < 0 || d % a.step !== 0)
        return -1;
    const i = d / a.step;
    return i < a.n ? i : -1;
}
function ptIndexOf(pts, ms) {
    const a = arithOf(pts);
    if (a)
        return arithPointIndex(a, ms);
    let lo = 0, hi = pts.length - 1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (pts[mid] === ms)
            return mid;
        if (pts[mid] < ms)
            lo = mid + 1;
        else
            hi = mid - 1;
    }
    return -1;
}
/** ソート済み点列で ms より大きい最初の添字（なければ length） */
function ptUpperBound(pts, ms) {
    const a = arithOf(pts);
    if (a)
        return Math.min(a.n, Math.max(0, Math.floor((ms - a.t0) / a.step) + 1));
    let lo = 0, hi = pts.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (pts[mid] <= ms)
            lo = mid + 1;
        else
            hi = mid;
    }
    return lo;
}
/** ソート済み点列で ms 以上の最初の添字（なければ length）＝findIndex(p => p >= ms) の二分探索形（-1 でなく length） */
function ptLowerBound(pts, ms) {
    const a = arithOf(pts);
    if (a)
        return arithLowerBound(a, ms);
    let lo = 0, hi = pts.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (pts[mid] < ms)
            lo = mid + 1;
        else
            hi = mid;
    }
    return lo;
}
/** 点列に ms があるか */
function ptHas(pts, ms) { return ptIndexOf(pts, ms) >= 0; }
/** 算術点列の添字 [lo, hi) を配列にする（門は呼び手） */
function arithSlice(a, lo, hi) {
    const out = new Array(hi - lo);
    for (let i = lo; i < hi; i++)
        out[i - lo] = a.t0 + i * a.step;
    return out;
}
/** 添字 [lo, hi) の切り出し（実体化＝出口・take／takeLast＝出力になる点）。算術点列は個数が全列挙の門（limit）か、出力の門（sliceLimit＝
 *  strideBy の 2^22）を越えると診断。旧版が to+400 日の見積もりで止めていた入力（0.01s × 1 日＝範囲内 864 万点）がヒープ枯渇で落ちる帯を塞ぐ */
function ptSlice(pts, lo, hi) {
    const a = arithOf(pts);
    if (!a)
        return pts.slice(lo, hi);
    lo = Math.max(0, lo);
    hi = Math.min(a.n, hi);
    if (hi <= lo)
        return [];
    if (hi - lo > a.limit)
        a.tooMany(a.est ?? a.n);
    if (a.sliceLimit !== undefined && hi - lo > a.sliceLimit)
        a.tooManySlice(hi - lo);
    return arithSlice(a, lo, hi);
}
/** 全列挙の実体化（述語 filter・snapTo・shift・roll・結合子・segmentBy のマーカー・窓インスタンス参照）。算術点列は全列挙の門（limit＝
 *  従来の strideBy の構築時の上限と同じ診断）だけで止まる＝出力の門は掛けない（全列挙の先で点が減る形を旧どおり通す）。普通の配列はそのまま返す */
function ptPlain(pts) {
    const a = arithOf(pts);
    if (!a)
        return pts;
    if (a.n > a.limit)
        a.tooMany(a.est ?? a.n);
    return arithSlice(a, 0, a.n);
}
/** [lo, hi) に入る点（評価範囲への切り取り）。算術点列は添字の区間で切り出す＝範囲外の点は作らない */
function ptRange(pts, lo, hi) {
    if (arithOf(pts))
        return ptSlice(pts, ptLowerBound(pts, lo), ptLowerBound(pts, hi));
    return pts.filter(p => p >= lo && p < hi);
}
/** ソート済み点列の集合演算（算術点列は和は実体化・積と差は相手側を回して所属を引く＝同じ集合・同じ順） */
function ptUnion(a, b) {
    a = ptPlain(a);
    b = ptPlain(b);
    const out = [];
    let i = 0, j = 0;
    while (i < a.length || j < b.length) {
        if (j >= b.length || (i < a.length && a[i] < b[j]))
            out.push(a[i++]);
        else if (i >= a.length || b[j] < a[i])
            out.push(b[j++]);
        else {
            out.push(a[i]);
            i++;
            j++;
        }
    }
    return out;
}
function ptInter(a, b) {
    const aa = arithOf(a), ba = arithOf(b);
    if (aa || ba) {
        // 少ない方（算術どうしなら個数の少ない方）を回し、相手への所属を引く。同値の連続（重複）は 1 回
        const [small, big] = !aa ? [a, b] : !ba ? [b, a] : aa.n <= ba.n ? [a, b] : [b, a];
        const out = [];
        let prev = NaN;
        const src = ptPlain(small);
        for (let k = 0; k < src.length; k++) {
            const p = src[k];
            if (p !== prev && ptHas(big, p))
                out.push(p);
            prev = p;
        }
        return out;
    }
    const out = [];
    let i = 0, j = 0;
    while (i < a.length && j < b.length) {
        if (a[i] < b[j])
            i++;
        else if (b[j] < a[i])
            j++;
        else {
            out.push(a[i]);
            i++;
            j++;
        }
    }
    return out;
}
function ptDiff(a, b) {
    a = ptPlain(a);
    if (arithOf(b))
        return a.filter(p => !ptHas(b, p));
    const out = [];
    let i = 0, j = 0;
    while (i < a.length) {
        while (j < b.length && b[j] < a[i])
            j++;
        if (j >= b.length || b[j] !== a[i])
            out.push(a[i]);
        i++;
    }
    return out;
}
// ---- 補助: 区間列（±Infinity 可）と評価註釈（ADR-37） ----
/** 区間列を整列・併合した正規形 */
function mergeIv(iv) {
    const s = iv.filter(x => x.end > x.start).sort((a, b) => a.start - b.start);
    const out = [];
    for (const x of s) {
        const last = out[out.length - 1];
        if (last && x.start <= last.end)
            last.end = Math.max(last.end, x.end);
        else
            out.push({ ...x });
    }
    return out;
}
/** 全時間 (-∞, +∞) に対する区間列の補集合 */
function complementIv(iv) {
    const m = mergeIv(iv);
    const out = [];
    let cur = -Infinity;
    for (const x of m) {
        if (x.start > cur)
            out.push({ start: cur, end: x.start });
        cur = Math.max(cur, x.end);
    }
    if (cur < Infinity)
        out.push({ start: cur, end: Infinity });
    return out;
}
function ivContainsPoint(iv, ms) {
    return iv.some(x => x.start <= ms && ms < x.end);
}
/** c ⊆ ∪iv か（被覆主張の必要条件検査・ADR-37 判断 5） */
function ivCovers(iv, c) {
    return mergeIv(iv).some(x => x.start <= c.start && c.end <= x.end);
}
const annKey = (a) => `${a.source}#${a.covering}#${a.asof ?? ''}`;
/** 同一属性（源・covering・asof）の註釈区間を整列・併合した正規形 */
function normAnn(list) {
    const groups = new Map();
    for (const a of list) {
        if (a.to <= a.from)
            continue;
        const k = annKey(a);
        const g = groups.get(k);
        if (g)
            g.push(a);
        else
            groups.set(k, [a]);
    }
    const out = [];
    for (const g of groups.values()) {
        g.sort((x, y) => x.from - y.from);
        let cur = { ...g[0] };
        for (let i = 1; i < g.length; i++) {
            if (g[i].from <= cur.to)
                cur.to = Math.max(cur.to, g[i].to);
            else {
                out.push(cur);
                cur = { ...g[i] };
            }
        }
        out.push(cur);
    }
    return out.sort((x, y) => x.from - y.from || x.to - y.to);
}
/** 註釈の和（結合子の輸送規則。自動相殺なし＝ADR-37 判断 4） */
function annUnion(...lists) {
    return normAnn(lists.flat());
}
/** ms を含む註釈エントリ（分類器の基準＝実効被覆域の外か） */
function annAt(ann, ms) {
    return ann.filter(a => a.from <= ms && ms < a.to);
}
/** 評価範囲へのクリップ（表面で一度だけ＝ADR-37 判断 8） */
function clipAnn(ann, from, to) {
    return normAnn(ann.map(a => ({ ...a, from: Math.max(a.from, from), to: Math.min(a.to, to) })));
}
/** roll による入力註釈の像（過大近似・単調）: 区間内の点の着地はこの包に収まる。
 *  軸が空のときの早期 return は健全（F99 検証で確認）——未知入力の着地は既知軸点が無ければ
 *  成立せず、未知の軸点への着地依存は dependImageAnn（軸註釈の依存像）が引き受ける */
function rollImageAnn(ann, axis, conv) {
    if (axis.length === 0)
        return normAnn(ann);
    return normAnn(ann.map(a => {
        if (conv === 'Following') {
            if (a.to === Infinity)
                return { ...a };
            const j = ptUpperBound(axis, a.to - 1); // a.to 以上の最初の軸点＝着地の上界
            return j < axis.length ? { ...a, to: Math.max(a.to, axis[j] + 1) } : { ...a, to: Infinity };
        }
        if (a.from === -Infinity)
            return { ...a };
        const j = ptUpperBound(axis, a.from) - 1; // a.from 以下の最後の軸点＝着地の下界
        return j >= 0 ? { ...a, from: Math.min(a.from, axis[j]) } : { ...a, from: -Infinity };
    }));
}
/** 軸の註釈区間の依存像（ADR-37 判断 4 roll 行・改訂 9＝F164）: 区間を両側へ、最寄りの既知軸点まで拡張する。
 *  - 歩き込む側（規約の逆方向）: 直前（Following）／直後（Preceding）の既知軸点まで——その帯の入力は未知の軸点へ着地し得た。
 *  - 着地の側（規約の方向）: 区間を抜けた先の最初の既知軸点まで（その点を含む）——区間の中の入力は、真の軸に点が無ければ
 *    そこへ寄る。分かっている軸（退化した計算値）では区間の中に留まっていても同じ。旧形はこの側を広げず、表の端の
 *    すぐ外の点が端の既知軸点へ寄る着地が、註釈なしで欠けていた（F164）。
 *  Following と Preceding で 2 つの側が入れ替わるので、広げ方は規約によらない。
 *  軸が空（点ゼロのテーブル等・F99）でも一般則がそのまま働く——既知軸点が無ければ帯は ±∞ へ
 *  広がり、開端 covering（完結主張）なら axisAnn が空で拡張対象なし＝註釈なしの空が保存される */
function dependImageAnn(axisAnn, axis) {
    const back = (a) => {
        if (a.from === -Infinity)
            return a.from;
        const j = ptUpperBound(axis, a.from - 1) - 1;
        return j >= 0 ? Math.min(a.from, axis[j]) : -Infinity;
    };
    const fwd = (a) => {
        if (a.to === Infinity)
            return a.to;
        const j = ptUpperBound(axis, a.to - 1);
        return j < axis.length ? Math.max(a.to, axis[j] + 1) : Infinity;
    };
    return normAnn(axisAnn.map(a => ({ ...a, from: back(a), to: fwd(a) })));
}
/** shift（窓語 unit）の平行移動像: 区間端を同じ窓添字ずらしで写す（過大近似可）。
 *  実体化範囲外の端は ±∞ でなく端別に挟む（F106）——旧形の「外→安全側 ±∞」は、紀元より前へ
 *  伸びる covering の補集合（遠い過去の註釈端）を全軸註釈に爆発させ（from=-∞ の区間の to 端だけが
 *  +∞ へ飛ぶ）、覆域を広げるほど註釈が増える単調性の逆転を生んでいた。窓単位 shift は順序保存
 *  （窓添字 +n・窓内オフセット保存）なので、範囲外の端も「その値自身」（n の逆方向は動かない）と
 *  「範囲内最寄り窓からの n 歩」で抑えられる——from は下界・to は上界のまま、いずれも過大近似 */
function shiftAnnByWindows(ann, iv, n) {
    const moveIn = (ms, i) => {
        const j = i + n;
        if (j < 0)
            return -Infinity;
        if (j >= iv.length)
            return Infinity;
        return iv[j].start + (ms - iv[i].start);
    };
    const lo = (ms) => {
        if (!isFinite(ms))
            return ms;
        const i = ivIndexOf(iv, ms);
        if (i >= 0)
            return moveIn(ms, i);
        if (n >= 0)
            return ms;
        if (iv.length > 0 && ms >= iv[iv.length - 1].end) {
            const j = iv.length + n; // 右外: 範囲内最終窓の次からの n 歩
            return j >= 0 && j < iv.length ? iv[j].start : -Infinity;
        }
        return -Infinity;
    };
    const hi = (ms) => {
        if (!isFinite(ms))
            return ms;
        const i = ivIndexOf(iv, ms);
        if (i >= 0)
            return moveIn(ms, i);
        if (n <= 0)
            return ms;
        if (iv.length > 0 && ms < iv[0].start) { // 左外: 範囲内先頭窓からの n 歩
            return n < iv.length ? iv[n].start : Infinity;
        }
        return Infinity;
    };
    return normAnn(ann.map(a => ({ ...a, from: lo(a.from), to: hi(a.to) })));
}
/** shift（点列軸 unit）の平行移動像: 区間端を軸上の n 歩で写す（過大近似可） */
function shiftAnnByAxis(ann, axis, n) {
    if (axis.length === 0)
        return normAnn(ann);
    const step = (k) => (k < 0 ? -Infinity : k >= axis.length ? Infinity : axis[k]);
    return normAnn(ann.map(a => {
        const from = a.from === -Infinity ? -Infinity
            : step(ptUpperBound(axis, a.from - 1) + n); // 区間内最初の軸点から n 歩
        const toBase = a.to === Infinity ? Infinity
            : step(ptUpperBound(axis, a.to - 1) - 1 + n); // 区間内最後の軸点から n 歩
        return { ...a, from, to: toBase === Infinity ? Infinity : toBase + 1 };
    }));
}
/** shift（点列軸 unit）の軸の註釈区間の依存像（ADR-37 改訂 8・F163）: 区間を n の向きへ、区間の先の |n| 個目の既知軸点まで拡張する。
 *  軸の註釈区間 a の中は、軸点の有無が未知（退化した計算値は出ている）。歩きが a に触れた点は、数えが真の軸とずれ得る——
 *  a の中から出た歩きも、a を通り抜けた歩きも同じ。a を「最後に触れた註釈区間」とすると、a の先で踏む軸点は既知で
 *  高々 |n| 個なので、着地は a の中か、a の先の |n| 個目の既知軸点までに収まる（分かっている軸でも真の軸でも）。
 *  n = 0 は a のまま（所属だけを読む）。既知軸点が足りなければ ±∞（過大近似）。
 *  延ばすのは着地の側だけ。a へ歩き込む入力の帯（n の逆向き）は延ばさない——その帯の着地は a の中か先で、上の包に入る。
 *  生成子由来の軸（endless）で、区間が実体化の範囲の外だけにあるときは延ばさない——実体化された歩きはその区間に
 *  届かない（判断 8 の実装地平線の領分。F106 と同じ抑え方） */
function shiftDependAnn(axisAnn, axis, n, endless) {
    if (n === 0)
        return normAnn(axisAnn);
    const k = Math.abs(n);
    return normAnn(axisAnn.map(a => {
        if (n < 0) { // 着地は手前: a.from より前の k 個目の既知軸点まで
            if (a.from === -Infinity)
                return { ...a };
            const i0 = ptLowerBound(axis, a.from); // a.from 以上の最初の軸点
            if (endless && i0 >= axis.length)
                return { ...a }; // 実体化の先だけにある区間
            const i = i0 - k;
            return { ...a, from: i >= 0 ? Math.min(a.from, axis[i]) : -Infinity };
        }
        if (a.to === Infinity)
            return { ...a }; // 着地は先: a.to 以上の k 個目の既知軸点まで（その点を含む）
        if (endless && axis.length > 0 && a.to < axis[0])
            return { ...a }; // 実体化の下限より前だけにある区間
        const j = ptLowerBound(axis, a.to) + k - 1;
        return { ...a, to: j < axis.length ? Math.max(a.to, axis[j] + 1) : Infinity };
    }));
}
/** snapTo の註釈の像: 端点を属する窓の先頭へ床処理（覆域の端を窓粒度で解決する操作形） */
function snapAnn(ann, w) {
    const floor = (ms) => {
        if (!isFinite(ms))
            return ms;
        const i = ivIndexOf(w, ms);
        return i >= 0 ? w[i].start : ms;
    };
    return normAnn(ann.map(a => ({ ...a, from: floor(a.from), to: floor(a.to) })));
}
// ---- 評価器 ----
const CORE_STAGES = new Set(['within', 'segmentBy', 'first', 'nth', 'last', 'roll', 'shift',
    'snapTo', 'rebase', 'filter', 'stride', 'strideBy', 'take', 'takeLast']);
const CORE_WORDS = new Set([...CORE_STAGES, 'everyDay', 'everyInstant', 'chronos',
    'grid', 'span', 'split', 'cycle', 'ordinalIn', 'epochOrdinal', 'coincides', 'external',
    'labelOrdinal']); // labelOrdinal＝1.1 の追加拡張（ADR-54）
/** 1.1 以降に追加した語（ADR-54 判断 8・ADR-55 判断 8＝共通の規約）: core・stdlib を問わず予約語——同名の利用側 top-level
 *  束縛は誘導つき静的エラー（改名を案内）。1.0 の語の挙動は不変。core 語（labelOrdinal）は CORE_WORDS のガードが先に効き
 *  coreRedefErr が誘導文を添える。stdlib 糖衣（since／before）は CORE_WORDS を経ないので top-level 束縛のガードで独立に検査する
 *  （reservedWordErr）。premise ブロック内・派生 `with` の同名束縛は従来どおり（§4.8——利用側が勝つ既存挙動を 1.1 でも変えない） */
const WORDS_SINCE_1_1 = new Set(['labelOrdinal', 'since', 'before']);
/** 実在日の検査（ADR-43 の字句検査の解決値向け再執行——external は字句層を経ないため。ADR-46） */
function isRealDate(y, mo, d) {
    if (mo < 1 || mo > 12 || d < 1)
        return false;
    const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
    return d <= [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1];
}
/** external 呼び出しの構造判定（位置検査・tz 必須執行が共用） */
function isExternalCall(x) {
    return !!x && typeof x === 'object' && x.t === 'call'
        && x.callee?.t === 'name' && x.callee.name === 'external';
}
export class Evaluator {
    /** premise 公開語のメモ（参照しうる文脈メンバー wkst・tz・calendar-system をキーに含める。I6）。
     *  tzChecks＝右辺評価中に踏んだ predicateAlign 文脈の tz 名検査の記録（ADR-53＝還流第 16 便 §2:
     *  ヒット時にも現在の predicateAlign で再実行——検査の順序独立性と値の同一性を両立） */
    defCache = new Map();
    /** 評価中の束縛の tz 名検査ログ（ネスト束縛は全層へ記録——外側ヒット時は内側評価が走らないため）。
     *  baseAlign＝束縛評価開始時の predicateAlign（記録条件②の基準。還流第 17 便 §2） */
    tzCheckLogs = [];
    /** 評価中の label: 付与式（再入ガード。自己参照＝定義中の束縛名のラベル射影を検出。ADR-34） */
    labelStack = new Set();
    /** 導出中のカレンダー実体（自己・相互循環の検出。ADR-35 判断 8——ADR-41 の導出鎖
     *  isOpen → bizOpen → C.nonWorking 越しの自己・相互参照もこの集合で捕まる） */
    derivingEntities = new Set();
    /** 解決中の束縛（引数なし束縛の自己・相互循環の検出＝§4.8 の依存解析。F110） */
    resolvingDefs = [];
    /** 解決中の前文メンバーの値（`axis: axis`・`roll: roll`・`axis: roll; roll: axis` のように値が前文メンバー名へ
     *  戻る自己・相互参照の検出。鍵は値 Expr の参照同一性＝継承・後置とも同じ Expr を運ぶ。F115） */
    resolvingMembers = new Set();
    /** 適用評価中のラムダ本体（糖衣定義の再帰適用の検出＝§4.8「展開は有限」。F110。
     *  鍵は本体 Expr の参照同一性——lambda 値は解決ごとに再生成されるが本体 AST は同一。
     *  正当な再適用（f(a) | f(b)）は逐次・ネスト f(g(s)) は先に引数を評価するため再入しない） */
    applyingBodies = new Map();
    /** 細粒度導出（ADR-41）のメモ——実体名＋文脈キー（defCache と同じ面。ADR-41 帰結） */
    fineCache = new Map();
    /** external のスナップショット（ADR-46 判断 5）: 一評価一解決。キー＝定義側 premise#束縛#解決後 source
     *  ——with 派生・多文脈・修飾参照は同一スナップショットを見る。変換（錨打ち・covering 端）は
     *  defCache 側＝評価文脈ごと（リテラルの再錨と同型） */
    socketCache = new Map();
    /** 評価中の premise 束縛（external の合法位置の文脈。null＝本体層・top-level＝external 不可） */
    externalCtx = null;
    /** filter 述語に流れている点列の整列（免除系 tz 検査の評価時近似＝ADR-36 改訂 2/ADR-40。
     *  点はデータを運ばない（ADR-30/33）ため、静的検査の近似として評価文脈で運ぶ） */
    predicateAlign = null;
    /** 束縛右辺の評価中、遮断した呼び出し側 locals 鎖（誘導文言用。ADR-53＝還流第 16 便 §1）。
     *  束縛右辺の名前解決は「束縛・premise 語・前文メンバー・列挙」で閉じる——呼び出し側の
     *  ラムダ変数には落とさない（定義の意味が使用箇所の変数名に依存する捕獲は静的エラー） */
    severedLocalsEnv = null;
    rt;
    constructor(rt) { this.rt = rt; }
    // ---------- プログラム ----------
    runProgram(program, defaultMembers) {
        const results = [];
        let env = { rt: this.rt, premise: null, members: defaultMembers, locals: null, parent: null };
        // 同じプログラム内の premise 同名再定義は後勝ちで黙っていた（境界チェックリスト 2026-09-29・F123）。
        // stdlib の premise を利用者が同名で定義し直す形（登録は index.ts 側）は従来どおり受理する
        const declared = new Set();
        const execStatements = (stmts, env0) => {
            let cur = env0;
            for (const st of stmts) {
                switch (st.t) {
                    case 'premiseDef':
                        if (declared.has(st.name))
                            this.err(`premise の再定義は静的エラー: ${st.name}（同じ名前の premise は一度だけ宣言する。派生は \`premise ${st.name}2 = ${st.name} with { … }\` の形で）`);
                        declared.add(st.name);
                        this.registerPremise(st);
                        break;
                    case 'preamble': {
                        const members = new Map(defaultMembers);
                        let premise = null;
                        if (st.name) {
                            premise = this.rt.premises.get(st.name)
                                ?? this.err(`未定義の premise: @${st.name}`);
                            for (const [k, v] of premise.members)
                                members.set(k, v);
                        }
                        if (st.members.some(m => m.key === 'epoch')) {
                            this.err('epoch: は原始的定義のメンバー——利用側の前文には置けない（ADR-31）');
                        }
                        this.checkMemberDecls(st.members, `@${st.name ?? ''}`);
                        for (const m of st.members)
                            members.set(m.key, m.value);
                        const next = { rt: this.rt, premise, members, locals: null, parent: null };
                        if (st.block) {
                            execStatements(st.block, next);
                        }
                        else
                            cur = next; // 次の前文まで以降の文を統べる（§3.2）
                        break;
                    }
                    case 'binding': {
                        if (CORE_WORDS.has(st.name))
                            this.coreRedefErr(st.name);
                        if (WORDS_SINCE_1_1.has(st.name))
                            this.reservedWordErr(st.name); // stdlib 糖衣 since／before の予約（ADR-55 判断 8）
                        if (this.rt.topBindings.has(st.name))
                            this.err(`束縛の再定義は静的エラー: ${st.name}（同じ名前の束縛は一度だけ。後の定義が黙って勝つことはない）`); // F134
                        this.rt.topBindings.set(st.name, { params: st.params, rhs: st.rhs, covering: st.covering });
                        this.scanVocab(st.rhs);
                        break;
                    }
                    case 'streamExpr': {
                        // explain（軽量形・1.0 追補 23）: 本体式が pipe なら段ごとに、さもなくば式全体で 1 段を記録
                        let stages;
                        let v;
                        if (this.rt.explain && st.expr.t === 'pipe') {
                            const tr = [];
                            v = this.evalPipe(st.expr, cur, (label, sv) => tr.push(this.traceStage(label, sv)));
                            stages = tr;
                        }
                        else {
                            v = this.evalExpr(st.expr, cur);
                        }
                        const s = this.toStream(v);
                        if (this.rt.explain && !stages)
                            stages = [this.traceStage(exprLabel(st.expr), s)];
                        const trimmed = ptRange(s.pts, this.rt.fromMs, this.rt.toMs); // 算術点列は範囲内だけを切り出す（3-19）
                        // 区間註釈は評価範囲 [from, to) にクリップして結果と同格に返す（表面で一度だけ＝ADR-37 判断 8）。
                        // 表示形は閉端→半開端変換の ε（+1ms。輸送の依存像で生じる）を正規化する——正規化しないと
                        // 真夜中の端が「2026-01-02T00:00」と印字され日付裸の端と不統一になる。fromMs/toMs は正確なまま
                        const disp = (ms) => this.rt.fmt(ms % 1000 === 1 ? ms - 1 : ms);
                        const annotations = clipAnn(s.ann, this.rt.fromMs, this.rt.toMs).map(a => ({
                            kind: 'out-of-coverage',
                            from: disp(a.from), to: disp(a.to), fromMs: a.from, toMs: a.to,
                            source: a.source, covering: a.covering, ...(a.asof ? { asof: a.asof } : {}),
                        }));
                        // 結果の出口のラベル（1.0 追補 29・90-open 2-7）: 値層は不変——点列が決まった後に、出口だけが射影を読む
                        const labels = this.rt.labels ? this.resultLabels(st.expr, cur, trimmed) : undefined;
                        results.push({ source: '', line: st.line ?? 0, points: trimmed, dates: trimmed.map(p => this.rt.fmt(p)), annotations,
                            grain: resultGrain(s.align), // 最後の段の整列（1.1.1・組み込みの口 (2)）
                            ...(stages ? { stages } : {}), ...(labels ? { labels } : {}) });
                        break;
                    }
                }
            }
            return cur;
        };
        execStatements(program.statements, env);
        return results;
    }
    /** 結果の出口のラベル（1.0 追補 29・90-open 2-7）。規則: 本体式が参照するラベル付き束縛（external／テーブルリテラルの
     *  `labels:`・cycle・segmentBy の `labels:`）が**ちょうど 1 つ**のとき、結果の各点 d に既存の射影 B(d)（applyValue の
     *  束縛名射影＝ADR-30/39/47 と同じ経路）を評価して添える。射影が立たない点（B の表に無い・窓の外・範囲外）は null。
     *  0 か 2 つ以上なら添えない（undefined＝`--json` に鍵が出ない）。値層・言語は不変——点列・註釈・警告・被覆サマリは
     *  このあとも同じ（射影が触った警告・被覆サマリ・メモ化は元に戻す＝出口が観測面を変えない。メモ化を残すと後続の式が被覆サマリに登録しなくなる）。
     *  参照は字面（本体式の自由名）で数える・解決できない名前（列挙名の裸書き・premise 名）は飛ばす */
    resultLabels(expr, env, pts) {
        const refs = freeNames(expr, new Set(), new Map());
        if (refs.size === 0)
            return undefined;
        const warnN = this.rt.warnings.length;
        const covKeys = new Set(this.rt.coverage.keys());
        const defKeys = new Set(this.defCache.keys());
        const fineKeys = new Set(this.fineCache.keys());
        try {
            let hit;
            for (const [name, ref] of refs) {
                let v;
                try {
                    v = this.evalExpr(ref, env);
                }
                catch (e) {
                    if (e instanceof KairosError)
                        continue;
                    throw e;
                }
                if (!isLabeledV(v))
                    continue;
                if (hit)
                    return undefined; // 2 つ以上＝添えない（式を分けて書けば各式に付く）
                hit = { name, v };
            }
            if (!hit)
                return undefined;
            const { name, v } = hit;
            return pts.map(ms => {
                try {
                    const l = this.applyValue(v, [{ k: 'point', ms }], env, name);
                    return typeof l === 'string' ? l : typeof l === 'number' || typeof l === 'boolean' ? String(l) : null;
                }
                catch (e) {
                    if (e instanceof KairosError)
                        return null; // 範囲外シグナルも「表に無い・窓の外」の硬エラーも、出口では null
                    throw e;
                }
            });
        }
        finally {
            this.rt.warnings.length = warnN;
            for (const k of [...this.rt.coverage.keys()])
                if (!covKeys.has(k))
                    this.rt.coverage.delete(k);
            // メモ化も巻き戻す（2026-10-24・レビュー所見）: 射影が初めて強制した束縛（0 点の filter の述語内の名前など）を defCache に残すと、
            // 後続の式がキャッシュに当たり、被覆サマリへの登録と警告が二度と走らない（1.0.11 には出ていた後続の式の登録が消えた）。
            // socketCache（external の一評価一解決）は残す＝再評価は同じスナップショットを読む
            for (const k of [...this.defCache.keys()])
                if (!defKeys.has(k))
                    this.defCache.delete(k);
            for (const k of [...this.fineCache.keys()])
                if (!fineKeys.has(k))
                    this.fineCache.delete(k);
        }
    }
    registerPremise(st, stdlib = false) {
        const members = new Map();
        const defs = new Map();
        let base = null;
        const absorb = (block) => {
            this.checkMemberDecls(block.members, `premise ${st.name}`);
            for (const m of block.members)
                members.set(m.key, m.value);
            for (const b of block.bindings) {
                if (CORE_WORDS.has(b.name))
                    this.coreRedefErr(b.name);
                if (defs.has(b.name))
                    this.err(`premise ${st.name} の束縛の再定義は静的エラー: ${b.name}（同じブロックに同じ名前は一度だけ）`); // F134
                defs.set(b.name, { params: b.params, rhs: b.rhs, covering: b.covering });
                this.scanVocab(b.rhs);
            }
        };
        if (st.block)
            absorb(st.block);
        if (st.expr) {
            base = this.rt.premises.get(st.expr.base) ?? this.err(`未定義の premise: ${st.expr.base}`);
            // 1.0.2: 前文メンバー（calendar:/tz:/axis:/wkst:/roll:/source:/epoch:）は基底連鎖から継承し、ブロックの宣言が
            // 上書きする（ADR-35 改訂 3＝還流 2026-09-23 定期便 §3）。公開語の内側（evalDef の overlayMembers＝判断 8）と
            // 同じ集合を入口の本体層にも見せる——source: も同様（判断 5「nonWorking を上書きする派生は source: も上書き」は
            // 宣言必須「寄り」で未執行＝従来どおり）。
            for (const [k, v] of this.overlayMembers(new Map(), base))
                members.set(k, v);
            if (st.expr.withBlock)
                absorb(st.expr.withBlock);
            for (const stage of st.expr.stages) {
                if (stage.name !== 'rephase')
                    this.err(`premise 段 ${stage.name} は参照実装では未対応`);
                const { d, W, U } = this.rephaseArgs(stage);
                defs.set(W, this.expandShiftBoundary(base, d, W, U));
            }
        }
        // tz: 宣言必須の執行（ADR-35 判断 1 / ADR-37 判断 1・執行点＝宣言時）:
        // covering: または日付テーブルを持つ premise は、覆域の端と錨打ちの市民日が利用側 tz で
        // 動かないよう tz: を宣言する（base 連鎖の宣言でもよい＝member 解決規則で内側固定）
        if (!members.has('tz') && ![...(function* (b) {
                for (; b; b = b.base)
                    yield b;
            })(base)].some(b => b.members.has('tz'))) {
            for (const [dn, decl] of defs) {
                if (this.hasDateTable(decl.rhs)) {
                    this.err(`covering:/日付テーブルを持つ premise は tz: を宣言する（覆域の端と錨打ちの市民日の内側固定`
                        + `——ADR-33/35/37）: ${st.name}（束縛 ${dn}）`);
                }
            }
        }
        // epoch: メンバー（ADR-31）——参照実装は言語既定（1970-01-01）のみ対応
        const epochE = members.get('epoch');
        if (epochE !== undefined) {
            const env = { rt: this.rt, premise: null, members: new Map(), locals: null, parent: null };
            const v = typeof epochE === 'string' ? undefined : this.evalExpr(epochE, env);
            if (!(v && typeof v === 'object' && !Array.isArray(v) && v.k === 'point' && v.ms === this.rt.epoch)) {
                this.err('参照実装は既定紀元（1970-01-01）のみ対応（epoch: の別値は未実装。ADR-31）');
            }
        }
        this.rt.premises.set(st.name, new PremiseInstance(st.name, members, defs, base));
        if (stdlib)
            for (const d of defs.values())
                this.rt.stdlibDecls.add(d); // 標準糖衣の名指し検査の判定材料（所見 8）
    }
    /** rephase(δ, on: W, unit: U) → W = U span (_ => k) phase: φ₀+δ（§3.7） */
    rephaseArgs(stage) {
        let d, W, U;
        for (const a of stage.args) {
            if (!a.name)
                d = this.constNum(a.value);
            else if (a.name === 'on')
                W = a.value.t === 'name' ? a.value.name : undefined;
            else if (a.name === 'unit')
                U = a.value.t === 'name' ? a.value.name : undefined;
        }
        if (d === undefined || !W || !U)
            this.err('rephase(δ, on: W, unit: U) の引数が不足');
        if (!Number.isInteger(d))
            this.err(`rephase: δ は整数（${d} は不可。単位 U の個数で書く）`); // 非整数は phase 経由で統治外エラーだった（F129）
        return { d: d, W: W, U: U };
    }
    expandShiftBoundary(base, d, W, U) {
        const def = base.findDef(W) ?? this.err(`rephase: base に窓 ${W} がない`);
        const rhs = def.rhs;
        if (rhs.t !== 'gen' || rhs.word !== 'span' || rhs.operand.t !== 'name' || rhs.operand.name !== U) {
            this.err(`rephase の射程外: base の ${W} は「${U} span (定数)」の形でない（§3.7）`);
        }
        const g = rhs;
        const k = this.constLambdaValue(g.arg);
        const phi0 = g.named.phase ? this.constNum(g.named.phase) : 0;
        // 位相は k を法として合成（負の δ も正規化＝F65）。base の label: は保存する（ADR-34 帰結・§3.7）
        const named = { phase: { t: 'num', v: ((phi0 + d) % k + k) % k } };
        if (g.named.label)
            named.label = g.named.label;
        return {
            params: [],
            rhs: {
                t: 'gen', operand: { t: 'name', name: U }, word: 'span',
                arg: { t: 'lambda', params: ['_'], body: { t: 'num', v: k } },
                named,
            },
        };
    }
    constNum(e) {
        if (e.t === 'num')
            return e.v;
        if (e.t === 'neg')
            return -this.constNum(e.e);
        this.err('数値定数を期待');
    }
    constLambdaValue(e) {
        if (e.t === 'lambda' && e.body.t === 'num')
            return e.body.v;
        this.err('rephase の射程は k 定数の span のみ（§3.7）');
    }
    /** rhs が covering: つき、または日付要素を含むテーブルリテラルを含むか（tz: 必須の執行の判定）。
     *  external 束縛も対象（解決値 covering の端と kind: dates の錨は定義側 tz で解決——ADR-46 判断 4） */
    hasDateTable(e) {
        if (!e || typeof e !== 'object')
            return false;
        if (isExternalCall(e))
            return true;
        if (e.t === 'list') {
            if (e.covering)
                return true;
            if (e.elems.some(el => ('t' in el) && (el.t === 'date' || el.t === 'range')))
                return true;
        }
        for (const v of Object.values(e)) {
            if (Array.isArray(v)) {
                if (v.some(x => x && typeof x === 'object' && this.hasDateTable(x)))
                    return true;
            }
            else if (v && typeof v === 'object' && 't' in v && this.hasDateTable(v))
                return true;
        }
        return false;
    }
    /** 列挙ラベル語彙への登録。1.1 以降に追加した語（予約語）はラベル名にも使えない（2026-10-24・レビュー所見）: 名前解決は premise の
     *  公開語がラベル語彙より先（上の名前解決の順）なので、1.0 で `before` をラベルにしていた定義は 1.1 で別の文言のエラーに化けていた
     *  （cycle は「ラベルは名前」・== before は型違い）→ 束縛と同じ誘導つき静的エラーに揃える（ADR-55 判断 8） */
    addVocab(name) {
        if (WORDS_SINCE_1_1.has(name)) {
            this.err(`${name} は 1.1 で追加した語（予約語）——ラベル名（cycle のラベル列・labels:）にも使えない（§4.8）。ラベルは別の名に改名する（ADR-55 判断 8）`);
        }
        this.rt.vocab.add(name);
    }
    /** cycle のラベル列・labels: 列から列挙ラベル語彙を集める（名前解決のフォールバック用） */
    scanVocab(e) {
        const visit = (x) => {
            if (!x || typeof x !== 'object')
                return;
            if (x.t === 'gen' && x.word === 'cycle' && x.arg.t === 'list') {
                for (const el of x.arg.elems)
                    if ('t' in el && el.t === 'name')
                        this.addVocab(el.name);
            }
            if (x.t === 'list' && x.labels && x.labels.t === 'list') {
                for (const el of x.labels.elems)
                    if ('t' in el && el.t === 'name')
                        this.addVocab(el.name);
            }
            // segmentBy の labels: 引数（ADR-39）の列挙名も語彙に収集（named-arg の形で現れる）
            if (!('t' in x) && x.name === 'labels' && x.value?.t === 'list') {
                for (const el of x.value.elems) {
                    if ('t' in el && el.t === 'name')
                        this.addVocab(el.name);
                }
            }
            // labels: cycle 形（ADR-47）の列挙名も同様に収集
            if (!('t' in x) && x.name === 'labels' && x.value?.t === 'cycleLabels'
                && x.value.list?.t === 'list') {
                for (const el of x.value.list.elems) {
                    if ('t' in el && el.t === 'name')
                        this.addVocab(el.name);
                }
            }
            for (const v of Object.values(x)) {
                if (Array.isArray(v))
                    v.forEach(visit);
                else if (v && typeof v === 'object' && 't' in v)
                    visit(v);
            }
        };
        visit(e);
    }
    // ---------- 名前解決（§3.4: premise 相対） ----------
    resolve(name, env) {
        // calendar: の在圏では bizDay は言語予約の導出名（手動束縛は静的エラー。ADR-35 判断 4）
        if (name === 'bizDay' && env.members.has('calendar')) {
            if (this.isBoundName('bizDay', env)) {
                this.err('calendar: の在圏では bizDay は言語予約の導出名——手動束縛は静的エラー（独自軸は別名で。ADR-35）');
            }
            return this.deriveBizDay(env);
        }
        // calendar: の在圏では bizOpen/bizClose も言語予約の導出名（細粒度の標準導出。ADR-41 判断 3）
        if ((name === 'bizOpen' || name === 'bizClose') && env.members.has('calendar')) {
            if (this.isBoundName(name, env)) {
                this.err(`calendar: の在圏では ${name} は言語予約の導出名——手動束縛は静的エラー（独自の列は別名で。ADR-41）`);
            }
            const fine = this.deriveBizFine(env);
            return name === 'bizOpen' ? fine.open : fine.close;
        }
        for (let e = env; e; e = e.parent) {
            if (e.locals?.has(name))
                return e.locals.get(name);
        }
        // 在圏 premise の公開語（機構 A: ルートは env.premise のまま）
        if (env.premise) {
            const def = env.premise.findDef(name);
            if (def)
                return this.evalDef(env.premise, name, def, env);
            const cs = this.calendarSystemOf(env);
            if (cs) {
                const def2 = cs.findDef(name);
                if (def2)
                    return this.evalDef(cs, name, def2, env);
            }
        }
        else {
            const cs = this.calendarSystemOf(env);
            if (cs) {
                const def = cs.findDef(name);
                if (def)
                    return this.evalDef(cs, name, def, env);
            }
        }
        // 前文メンバー（wkst 等の遅延解決。§3.6・§4.8）
        if (env.members.has(name)) {
            const m = env.members.get(name);
            if (typeof m === 'string')
                return m;
            // 値が前文メンバー名へ戻る形（axis: axis・roll: roll・相互）は名前解決が無限再帰し、誘導の無い
            // RangeError で落ちていた——解決中の値の再入で止める（F115＝還流 2026-09-28 定期便 #4）。同名の
            // 公開語があれば上で先に解決されるので、ここに来るのは本当に自分へ戻る値だけ
            if (this.resolvingMembers.has(m)) {
                this.err(`前文メンバーの自己参照: ${name}: の値が ${name} 自身へ戻る（直接または相互）——値には規約`
                    + `（Following/Preceding）・点列や premise の名前・文字列を書く（前文メンバー名は値にならない。§3.3）`);
            }
            this.resolvingMembers.add(m);
            try {
                return this.evalExpr(m, env);
            }
            catch (err) {
                // `wkst: Xyz`・`granularity: nope` は使用時に「未解決の名前: Xyz」とだけ出て、原因（前文の値）を指さなかった（軽微 11）
                if (err instanceof KairosError && err.constructor === KairosError && err.message.startsWith('未解決の名前: ')
                    && !err.message.includes('前文メンバー')) {
                    this.err(`${err.message}——前文メンバー ${name}: の値が解決できない（値の綴りを確かめる）`);
                }
                throw err;
            }
            finally {
                this.resolvingMembers.delete(m);
            }
        }
        if (this.rt.topBindings.has(name)) {
            const b = this.rt.topBindings.get(name);
            if (b.params.length > 0)
                this.err(`${name} は引数付き束縛（呼び出しが必要）`);
            // 評価文脈ごとのメモ化（premise 公開語の defCache と同じ面・同じ文脈キー）: 述語内の
            // 束縛名射影（sekkiMonth(d) 級）が実体化全点で右辺を再評価する O(N²) の封止
            const key = `#top#${env.premise?.name ?? ''}#${name}#` + this.memberKey(env.members);
            const hit = this.defCache.get(key);
            if (hit !== undefined) {
                // 記録済みの tz 名検査を現在の predicateAlign で再実行（ADR-53 §2——順序独立の安全ゲート）
                for (const c of hit.tzChecks)
                    this.checkTzMembership(this.predicateAlign, c.win, c.ctx, true);
                // ↑ fromPredicate=true: 再実行された検査は、評価中の外側束縛のフレームへも再記録する
                //（「ネスト束縛は全層へ記録——外側ヒット時は内側評価が走らない」の維持。第 17 便処置が
                // ここを既定 false のまま落とし、間接参照 B = T 経由で順序独立が破れた＝還流第 18 便）
                return hit.v;
            }
            // 束縛の循環検出（§4.8 の依存解析・F110）: premise 公開語（evalDef）と同じ網を本体層にも
            const defId = name;
            if (this.resolvingDefs.includes(defId)) {
                this.err(`束縛の循環参照は静的エラー: ${[...this.resolvingDefs.slice(this.resolvingDefs.indexOf(defId)), defId].join(' → ')}（§4.8 の依存解析）`);
            }
            this.resolvingDefs.push(defId);
            // top-level 束縛は external 不可（source: 統治が premise に要る。ADR-46）——premise 定義の
            // 評価中に参照されても文脈を継がない（合法位置のすり抜け防止）
            const prevCtx = this.externalCtx;
            this.externalCtx = null;
            // 右辺の名前解決は呼び出し側 locals 鎖を遮断する（ADR-53＝還流第 16 便 §1: 定義の意味が
            // 使用箇所のラムダ変数名に依存する捕獲と、メモ化の誤共有〈焼き付き〉を根で断つ）
            const prevSevered = this.severedLocalsEnv;
            this.severedLocalsEnv = this.severedLocalsEnv ?? env; // 最外の遮断点＝ユーザーのラムダ変数が居る env を保持（ネストで上書きしない）
            const rhsEnv = { ...env, locals: null, parent: null };
            const tzFrame = { log: [], baseAlign: this.predicateAlign };
            this.tzCheckLogs.push(tzFrame);
            let v;
            try {
                v = this.evalExpr(b.rhs, rhsEnv);
            }
            finally {
                this.externalCtx = prevCtx;
                this.severedLocalsEnv = prevSevered;
                this.resolvingDefs.pop();
                this.tzCheckLogs.pop();
            }
            if (isObj(v) && v.k === 'table' && !v.src)
                v = { ...v, src: name }; // 出自の焼印（ADR-37 判断 2）
            if (isObj(v) && v.k === 'windows' && !v.name)
                v = { ...v, name }; // 診断用の束縛名（ADR-42）
            if (b.covering)
                v = this.applyClaim(v, b.covering, name, env); // 明示の被覆主張（判断 5）
            this.defCache.set(key, { v, tzChecks: tzFrame.log });
            return v;
        }
        if (name === 'chronos')
            return { k: 'chronos' };
        if (name === 'everyDay')
            return this.everyDay(env);
        if (name === 'everyInstant')
            return { k: 'instant' };
        if (this.rt.vocab.has(name))
            return name; // 列挙ラベル（意味論で区別。§5.6 注記）
        // 遮断された呼び出し側ラムダ変数なら誘導つき静的エラー（ADR-53——「未解決」より原因が深い）
        if (this.severedLocalsEnv && this.lookupLocal(name, this.severedLocalsEnv) !== undefined) {
            this.err(`束縛の右辺から呼び出し側のラムダ変数は見えない: ${name}——束縛の意味は定義単体で閉じる`
                + `（点に依存する値は引数付き束縛のパラメータで受ける: T(x) = … の右辺では x を使い、`
                + `呼び出し側で T(${name}) と渡す。ADR-53）`);
        }
        // 標準語彙（day・month・weekday…）は calendar-system が持ち込む——宣言が無い・名前が premise でないときは
        // 「未解決の名前: day」とだけ出て原因を指さなかった（境界チェックリスト 軽微 12）
        // 前文メンバー名そのもの（wkst 等）が未解決＝宣言が無い: calendar-system の誘導ではなく、そのメンバーの宣言を指す（1.1.1・90-open 3-23 (3) の同型）
        if (PREMISE_MEMBER_KEYS.has(name) && !env.members.has(name)) {
            this.err(`未解決の名前: ${name}（premise 相対解決 §3.4）——在圏の前文に ${name}: の宣言が無い（危険メンバーは黙って既定に落とさない。§3.3`
                + `${name === 'wkst' ? '。例 wkst: Mon' : ''}）`);
        }
        const csM = env.members.get('calendar-system');
        const csName = csM === undefined ? null : typeof csM === 'string' ? csM : csM.t === 'name' ? csM.name : '';
        const csHint = csName === null
            ? '——在圏の前文に calendar-system: の宣言が無い（day・month などの標準語彙は calendar-system が持ち込む。例 calendar-system: Gregorian）'
            : !this.rt.premises.has(csName)
                ? `——calendar-system: ${csName} という premise は無い（標準は Gregorian・Fiscal・ISOWeek）`
                : '';
        this.err(`未解決の名前: ${name}（premise 相対解決 §3.4）${csHint}`);
    }
    /** 名前が束縛（locals・premise 公開語・メンバー・top-level）として解決可能か（軸位置の曖昧性検出用） */
    isBoundName(name, env) {
        if (this.lookupLocal(name, env) !== undefined)
            return true;
        if (env.premise?.findDef(name))
            return true;
        const cs = this.calendarSystemOf(env);
        if (cs?.findDef(name))
            return true;
        if (env.members.has(name))
            return true;
        if (this.rt.topBindings.has(name))
            return true;
        return false;
    }
    calendarSystemOf(env) {
        const m = env.members.get('calendar-system');
        if (!m)
            return null;
        const name = typeof m === 'string' ? m : m.t === 'name' ? m.name : null;
        if (!name)
            return null;
        const inst = this.rt.premises.get(name) ?? null;
        // 逆向き正体判定: nonWorking を持つ premise は calendar-system: に立てない（ADR-35 判断 2）
        if (inst?.findDef('nonWorking')) {
            this.err(`calendar-system: にカレンダー実体は立てられない: ${name}（nonWorking を持つ premise。ADR-35 正体判定）`);
        }
        return inst;
    }
    /** member 解決規則（ADR-35 判断 8）: 定義側（root と base 連鎖）が宣言するメンバーは定義側の値で
     *  固定し、宣言しないメンバーだけ利用側で解決する（tz: の内側固定と wkst: の遅延解決が同居する形） */
    overlayMembers(base, root) {
        const chain = [];
        for (let p = root; p; p = p.base)
            chain.unshift(p);
        if (chain.every(p => p.members.size === 0))
            return base;
        const m = new Map(base);
        for (const p of chain)
            for (const [k, v] of p.members)
                m.set(k, v);
        return m;
    }
    memberStr(members, key) {
        const m = members.get(key);
        if (m === undefined)
            return '';
        if (typeof m === 'string')
            return m;
        if (m.t === 'name')
            return m.name;
        if (m.t === 'str')
            return m.v;
        return JSON.stringify(m); // その他の式も一意にキー化（'?' への潰しは衝突源。I6 の文脈キー）
    }
    /** 前文メンバー宣言の検査（境界チェックリスト 2026-09-29）: 同一ブロック内の二重宣言は後勝ちで黙っていた（F122）・
     *  `tz: ""` は未宣言と同じ扱いで黙って機械 tz に落ちていた（F118）。上書きは派生 with か軽量形の後置で行う */
    checkMemberDecls(ms, where) {
        const seen = new Set();
        for (const m of ms) {
            if (seen.has(m.key))
                this.err(`前文メンバーの二重宣言: ${m.key}:（${where}。同じブロックに同じメンバーは一度だけ——上書きは派生 with か軽量形の後置で）`);
            seen.add(m.key);
            if (m.key === 'tz' && (m.value === '' || (typeof m.value !== 'string' && m.value.t === 'str' && m.value.v === ''))) {
                this.err(`tz: は空にできない（${where}。IANA 名か固定オフセット正準形 "±HH:MM" を書く——危険メンバーは未宣言と空を区別する。ADR-33）`);
            }
        }
    }
    /** メモ化の文脈キー（defCache／fineCache 共通）: 前文メンバー**全語**（parser の MEMBER_KEYS）の値を並べる。
     *  以前は 8 語の手書きで `granularity:`（と `epoch:`）が無く、`within(granularity)` を読む右辺が
     *  「先に何を評価したか」で値を変えた（@Base〈month〉を先に評価すると @Mine〈week〉が基底の値を返す。
     *  F114＝還流 2026-09-28 定期便 #3）。鍵の語は列挙を手で写さず MEMBER_KEYS に追従させる */
    memberKey(members) {
        return [...MEMBER_KEYS].map(k => this.memberStr(members, k)).join('#');
    }
    /** premise 公開語の評価。裸名は root（利用側の premise）で再解決される＝機構 A。
     *  前文メンバーは定義側優先で上書き重ね（ADR-35 判断 8） */
    evalDef(root, name, def, env) {
        const members = this.overlayMembers(env.members, root);
        // 右辺の名前解決は呼び出し側 locals 鎖を遮断する（ADR-53＝還流第 16 便 §1。引数付き束縛の
        // 閉包 env も同じ——右辺は自分の引数・premise・前文メンバーで閉じる）
        const defEnv = { ...env, premise: root, members, locals: null, parent: null };
        this.checkExternalPositions(root, name, def); // external の合法位置（ADR-46 判断 1）
        if (def.params.length > 0) {
            // 引数付き束縛は lambda 値として返す。stdlib の定義そのものなら出自を付ける＝修飾参照 Gregorian.at(…)(s) も裸名の
            // 呼び出し形（evalCall）と同じ名指し検査を applyValue で通る（2026-10-30 クラウド機械レビュー所見 3＝1.0.12 からの持ち越し）
            const lam = { k: 'lambda', params: def.params.map(p => p.name), body: def.rhs, env: defEnv };
            return this.isStdlibDecl(def) ? { ...lam, std: { name, decl: def } } : lam;
        }
        // asof/source をキーに含める（版差の誤共有防止——註釈が asof を運ぶ。ADR-37）
        const key = `${root.name}#${name}#` + this.memberKey(members);
        const hit = this.defCache.get(key);
        if (hit !== undefined) {
            // 記録済みの tz 名検査を現在の predicateAlign で再実行（ADR-53 §2——順序独立の安全ゲート）
            for (const c of hit.tzChecks)
                this.checkTzMembership(this.predicateAlign, c.win, c.ctx, true);
            // ↑ fromPredicate=true: 再実行された検査は、評価中の外側束縛のフレームへも再記録する
            //（「ネスト束縛は全層へ記録——外側ヒット時は内側評価が走らない」の維持。第 17 便処置が
            // ここを既定 false のまま落とし、間接参照 B = T 経由で順序独立が破れた＝還流第 18 便）
            return hit.v;
        }
        // 束縛の循環検出（§4.8 の依存解析・F110）: 右辺評価中に自分（または相互参照先）へ戻ったら静的エラー
        const defId = `${root.name}.${name}`;
        if (this.resolvingDefs.includes(defId)) {
            this.err(`束縛の循環参照は静的エラー: ${[...this.resolvingDefs.slice(this.resolvingDefs.indexOf(defId)), defId].join(' → ')}（§4.8 の依存解析）`);
        }
        this.resolvingDefs.push(defId);
        const prevCtx = this.externalCtx;
        this.externalCtx = { root, name };
        const prevSevered = this.severedLocalsEnv;
        this.severedLocalsEnv = this.severedLocalsEnv ?? env; // 最外の遮断点を保持（ネストで上書きしない）
        const tzFrame = { log: [], baseAlign: this.predicateAlign };
        this.tzCheckLogs.push(tzFrame);
        let v;
        try {
            v = this.evalExpr(def.rhs, defEnv);
        }
        finally {
            this.externalCtx = prevCtx;
            this.severedLocalsEnv = prevSevered;
            this.resolvingDefs.pop();
            this.tzCheckLogs.pop();
        }
        if (isObj(v) && v.k === 'table' && !v.src)
            v = { ...v, src: `${root.name}.${name}` }; // 出自の焼印
        if (isObj(v) && v.k === 'windows' && !v.name)
            v = { ...v, name: `${root.name}.${name}` }; // 診断用の束縛名（ADR-42）
        if (def.covering)
            v = this.applyClaim(v, def.covering, `${root.name}.${name}`, defEnv); // 被覆主張
        this.defCache.set(key, { v, tzChecks: tzFrame.log });
        return v;
    }
    /** 明示の被覆主張（ADR-37 判断 5）: 成分由来の註釈をこの束縛の主張の補集合で置き換える
     *  （相殺の唯一の口）。必要条件検査: 主張範囲 ⊆（成分の covering の和 ∪ 註釈区間の補集合）
     *  ——規則ベースの成分（註釈なし）は補集合側が全時間を語る */
    applyClaim(v, claim, source, env) {
        if (isObj(v) && v.k === 'lambda')
            this.err(`被覆主張は引数なしの束縛にのみ付く: ${source}（ADR-37）`);
        const { iv, desc, concluded } = this.resolveCovering(claim, env);
        const s = this.toStream(v);
        const spoken = mergeIv([
            ...complementIv(s.ann.map(a => ({ start: a.from, end: a.to }))),
            ...s.ann.flatMap(a => a.covIv),
        ]);
        for (const c of iv) {
            if (!ivCovers(spoken, c)) {
                this.err(`被覆主張が成分覆域を越える: ${source} covering ${desc}`
                    + `——どの成分も語れない区間の完全性は主張できない（必要条件・ADR-37 判断 5）`);
            }
        }
        const asof = this.asofOf(env.members);
        const ann = complementIv(iv).map(x => ({
            from: x.start, to: x.end, source, covering: desc, covIv: iv, ...(asof ? { asof } : {}),
        }));
        this.registerCoverage(source, desc, iv, concluded, asof); // 主張は被覆サマリに常時表示
        return { ...s, ann };
    }
    /** external の合法位置の静的検査（ADR-46 判断 1）: premise 束縛の rhs 自身または pipe の先頭のみ。
     *  引数つき束縛・深い位置（ラムダ内・引数内・結合子の枝）は静的エラー */
    checkExternalPositions(root, name, def) {
        const legal = new Set();
        if (isExternalCall(def.rhs))
            legal.add(def.rhs);
        if (def.rhs.t === 'pipe' && isExternalCall(def.rhs.head))
            legal.add(def.rhs.head);
        let found = false;
        const walk = (x) => {
            if (!x || typeof x !== 'object')
                return;
            if (isExternalCall(x)) {
                found = true;
                if (!legal.has(x)) {
                    this.err(`external は premise 束縛の右辺の先頭でのみ書ける: ${root.name}.${name}`
                        + '（合成は external(…) |> … の形・本体層/ラムダ内/引数位置は不可。ADR-46）');
                }
            }
            for (const v of Object.values(x)) {
                if (Array.isArray(v))
                    v.forEach(walk);
                else
                    walk(v);
            }
        };
        walk(def.rhs);
        if (found && def.params.length > 0) {
            this.err(`external は引数なしの束縛にのみ書ける: ${root.name}.${name}（ADR-46）`);
        }
    }
    /** 外部供給宣言 external（ADR-46）: 実行時に解決されるテーブルリテラル。宣言（kind・labels 値域・
     *  source）が字面の代役＝静的知識を先取りし、解決値にリテラルと同一の統治検査を課す */
    evalExternal(e, env) {
        const ctx = this.externalCtx;
        if (!ctx) {
            this.err('external は premise 束縛の右辺（先頭）でのみ書ける'
                + '（source: 統治が premise に要る——本体層・top-level 束縛は不可。ADR-46）');
        }
        // 宣言の構造読み（kind 値・labels 値域は評価しない——位置依存のキーワード解釈＝ADR-42 の統一原理）
        let kind;
        let declLabels;
        let srcOverride;
        for (const a of e.args) {
            if (!a.name)
                this.err('external は named-arg のみを取る（kind: が必須。ADR-46）');
            if (a.name === 'kind') {
                if (a.value.t !== 'name' || (a.value.name !== 'dates' && a.value.name !== 'instants')) {
                    this.err('external の kind: は dates | instants（整列の主張＝字面クラスの宣言。ADR-46）');
                }
                kind = a.value.name;
            }
            else if (a.name === 'labels') {
                if (a.value.t !== 'list')
                    this.err('external の labels: はラベル値域の列挙リスト（ADR-46）');
                declLabels = a.value.elems.map(el => ('t' in el && el.t === 'name') ? el.name : this.err('external の labels: の要素はラベル名'));
                if (declLabels.length === 0)
                    this.err('external の labels: は空にできない（無宣言＝ラベルなし。ADR-46）');
            }
            else if (a.name === 'source') {
                const v = this.evalExpr(a.value, env);
                if (typeof v !== 'string')
                    this.err(`external の source: は文字列リテラル: ${kindOf(v)}`);
                srcOverride = v;
            }
            else {
                this.err(`external の未知の引数: ${a.name}:（黙って捨てない——ADR-39/46）`);
            }
        }
        if (!kind)
            this.err('external は kind: が必須（dates | instants＝整列の主張。ADR-46）');
        const owner = ctx.root.findDefOwner(ctx.name)?.owner ?? ctx.root;
        const source = srcOverride ?? this.memberStr(env.members, 'source');
        if (!source) {
            this.err(`external は source: が必須（premise メンバーまたは named-arg。ADR-46）: ${owner.name}.${ctx.name}`);
        }
        // スナップショット（判断 5）: 一評価一解決——キー＝定義側 premise#束縛#解決後 source
        const snapKey = `${owner.name}#${ctx.name}#${source}`;
        let data = this.socketCache.get(snapKey);
        if (data === undefined) {
            const decl = { kind, ...(declLabels ? { labels: declLabels } : {}), source };
            if (!this.rt.resolver) {
                throw new SupplyError(`供給エラー: 解決子がない——external ${owner.name}.${ctx.name}`
                    + `（source: "${source}"）は解決できない（ADR-46 判断 7 (a)）`);
            }
            try {
                data = this.rt.resolver(owner.name, ctx.name, decl);
            }
            catch (err) {
                if (err instanceof KairosError)
                    throw err;
                throw new SupplyError(`供給エラー: 解決に失敗——external ${owner.name}.${ctx.name}`
                    + `（source: "${source}"）: ${err instanceof Error ? err.message : String(err)}`);
            }
            if (!data) {
                throw new SupplyError(`供給エラー: 解決値が無い——external ${owner.name}.${ctx.name}（source: "${source}"）`);
            }
            // 解決子は同期——async 関数を渡すと Promise が来て「covering がない」へ誤誘導していた（三巡目・F143）
            if (typeof data.then === 'function') {
                throw new SupplyError(`供給エラー: 解決子が Promise を返した——external ${owner.name}.${ctx.name}`
                    + `（source: "${source}"）。解決子は同期で値を返す（取得は run() の前に await で済ませ、結果を返す関数を渡す。ADR-46）`);
            }
            if (typeof data !== 'object' || Array.isArray(data)) {
                throw new SupplyError(`供給エラー: 解決値がオブジェクトでない——external ${owner.name}.${ctx.name}`
                    + `（source: "${source}"）。{dates|instants, covering, asof [, labels]} を返す（ADR-46）`);
            }
            this.socketCache.set(snapKey, data);
        }
        return this.externalToTable(owner, ctx.name, kind, declLabels, data, env);
    }
    /** 解決値→テーブル値の変換と契約検査（ADR-46 判断 6。リテラルと同一の統治・文言体系） */
    externalToTable(owner, name, kind, declLabels, data, env) {
        const src = `${owner.name}.${name}`;
        if (typeof data.covering !== 'string' || data.covering.trim() === '') {
            this.supplyErr(`契約違反: covering がない——external ${src}（解決値は覆域の主張を必ず運ぶ。ADR-46）`);
        }
        let claim;
        try {
            claim = parseCoveringText(data.covering);
        }
        catch (err) {
            this.supplyErr(`契約違反: covering が読めない——external ${src}: ${err.message}`);
        }
        let r;
        try {
            r = this.resolveCovering(claim, env);
        }
        catch (err) {
            if (err instanceof KairosError)
                this.supplyErr(`契約違反: ${err.message}——external ${src}`);
            throw err;
        }
        if (typeof data.asof !== 'string' || data.asof.trim() === '') {
            this.supplyErr(`契約違反: asof がない——external ${src}（データの観測日はデータと一緒に来る。ADR-46）`);
        }
        let asof = data.asof;
        const staticAsof = this.asofOf(env.members);
        if (staticAsof && staticAsof !== 'latest' && staticAsof !== asof) {
            asof = `${asof}（宣言 asof ${staticAsof} と不一致）`; // 黙って上書きしない——被覆サマリ・註釈に常時表示
        }
        let pts;
        if (kind === 'dates') {
            if (!Array.isArray(data.dates)) {
                this.supplyErr(`契約違反: kind: dates の解決値は dates（"YYYY-MM-DD" の列）を運ぶ——external ${src}`);
            }
            if (data.instants)
                this.supplyErr(`契約違反: kind: dates に instants が来た——external ${src}`);
            const tz = this.tzObjOf(env); // 定義側 tz（覆域端と同じ解決＝判断 4）で錨打ち——派生の tz 上書きで再錨可能
            pts = data.dates.map(s => {
                const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s))
                    ?? this.supplyErr(`契約違反: 日付の形式が不正——external ${src}: ${s}（"YYYY-MM-DD"）`);
                const y = +m[1], mo = +m[2], d = +m[3];
                if (!isRealDate(y, mo, d)) {
                    this.supplyErr(`契約違反: 実在しない日付——external ${src}: ${s}`
                        + '（黙ったロールオーバーの封止＝ADR-43 の字句検査の解決値向け再執行。ADR-46）');
                }
                return tz.civilDayStart(y, mo, d);
            });
        }
        else {
            if (!Array.isArray(data.instants)) {
                this.supplyErr(`契約違反: kind: instants の解決値は instants（epoch ms の列）を運ぶ——external ${src}`);
            }
            if (data.dates)
                this.supplyErr(`契約違反: kind: instants に dates が来た——external ${src}`);
            for (const v of data.instants) {
                if (typeof v !== 'number' || !Number.isInteger(v)) {
                    this.supplyErr(`契約違反: instants は有限整数の epoch ms——external ${src}: ${v}`);
                }
                // 時刻として表せない値（±8.64e15 ms の外）は黙って通り、診断の日付が NaN-NaN-NaN になっていた（三巡目・F140）
                if (Math.abs(v) > 8.64e15) {
                    this.supplyErr(`契約違反: instants が時刻の表現範囲の外——external ${src}: ${v}（epoch ms は ±8.64e15 以内。秒やマイクロ秒で渡していないか）`);
                }
            }
            pts = data.instants.slice();
        }
        for (let i = 1; i < pts.length; i++) {
            if (pts[i] <= pts[i - 1])
                this.supplyErr(`契約違反: 解決値は昇順・重複なし——external ${src}（§3.8 と同じ整列則）`);
        }
        for (const p of pts) {
            if (!ivContainsPoint(r.iv, p)) {
                this.supplyErr(`契約違反: 解決値の点が covering の外——external ${src}: ${this.rt.fmt(p)}`
                    + '（列の全要素は covering に包含——ADR-37 判断 1）');
            }
        }
        let labels;
        if (declLabels) {
            if (!Array.isArray(data.labels))
                this.supplyErr(`契約違反: labels 宣言つきの external にラベルが来ない——${src}`);
            if (data.labels.length !== pts.length)
                this.supplyErr(`契約違反: labels は時点列と同長——external ${src}（ADR-30）`);
            for (const l of data.labels) {
                if (!declLabels.includes(l)) {
                    this.supplyErr(`契約違反: 宣言値域の外のラベル——external ${src}: ${l}（域外の封止＝ADR-42 判断 7 の契約版）`);
                }
            }
            labels = data.labels.slice();
        }
        else if (data.labels) {
            this.supplyErr(`契約違反: labels 無宣言の external にラベルが来た——${src}（黙って捨てない＝ADR-39 の統治）`);
        }
        // 整列は宣言から静的に決まる（空でも宣言どおり＝ADR-46 判断 2。dates の目盛り所属は錨打ちの構成で保証）
        const align = kind === 'dates' ? this.dayGrain(env) : null;
        return { k: 'table', pts, labels, covIv: r.iv, covDesc: r.desc, concluded: r.concluded, asof, src, align,
            ...(declLabels ? { domain: declLabels.slice() } : {}) }; // 宣言値域＝labelOrdinal の源（ADR-54 判断 1）
    }
    /** asof: メンバーの表示形（註釈・被覆サマリの属性） */
    asofOf(members) {
        const m = members.get('asof');
        if (m === undefined)
            return undefined;
        if (typeof m === 'string')
            return m;
        if (m.t === 'date')
            return this.rt.fmt(this.rt.dateToMs(m.v));
        if (m.t === 'str')
            return m.v;
        if (m.t === 'name')
            return m.name;
        return JSON.stringify(m);
    }
    /** 被覆サマリへの登録（ADR-37 判断 7 (b)）: 評価が参照した各データ源・被覆主張 */
    registerCoverage(source, covDesc, covIv, concluded, asof, domain) {
        const key = `${source}#${covDesc}#${asof ?? ''}`;
        if (this.rt.coverage.has(key))
            return;
        // 区間リストは昇順（resolveCovering が検査）だが、合成覆域も通るので最大・最小を畳み込みで取る——
        // Math.max(...) のスプレッドは区間 13 万個で RangeError（統治外）になった（境界チェックリスト三巡目・F136）。
        // 始端と宣言値域は 1.1.1（組み込みの口 (3)）＝供給源の継ぎ目を利用側が判定するための監視面
        let covEnd = covIv.length ? -Infinity : Infinity;
        let covStart = covIv.length ? Infinity : -Infinity;
        for (const x of covIv) {
            if (x.end > covEnd)
                covEnd = x.end;
            if (x.start < covStart)
                covStart = x.start;
        }
        this.rt.coverage.set(key, { source, covering: covDesc, ...(asof ? { asof } : {}), concluded, covStart, covEnd,
            ...(domain ? { domain: domain.slice() } : {}) });
    }
    /** テーブルの範囲外註釈＝覆域の補集合（ADR-37 判断 1: 値は列が決め、註釈は covering が決める） */
    tableAnn(t) {
        const src = t.src ?? '(無名テーブル)';
        return complementIv(t.covIv).map(x => ({
            from: x.start, to: x.end, source: src, covering: t.covDesc, covIv: t.covIv,
            ...(t.asof ? { asof: t.asof } : {}),
        }));
    }
    /** labelOrdinal の値域（ADR-54 判断 1）: 宣言リスト 3 形に限る——(i) external の labels: 宣言（TableV.domain）・
     *  (ii) 窓束縛 cycle のリスト（CycleV.labels）・(iii) segmentBy の labels: cycle のリスト（WinLevel.labelsCycle.list）。
     *  並行ラベル列（segmentBy の静的 labels:・テーブルリテラルの labels:）は窓順・点順の割り当て列で列挙順ではなく
     *  （labels: [m12, m1, …] の m1 は位置 2）、label: ラムダは列挙不能（ADR-42 判断 7 (g)）——いずれも誘導つき静的エラー */
    labelDomainOf(bV, who) {
        const guideParallel = (what) => this.err(`labelOrdinal: ${who} の labels: は${what}（窓順・点順の割り当て列）で列挙順ではない`
            + '——値域は宣言リスト（external の labels:・窓束縛 cycle・segmentBy の labels: cycle）に限る。'
            + '番号が要るなら labels: に数値を直接書く（stdlib/kyureki の形）か epochOrdinal の差で（ADR-54 判断 1）');
        const guideLambda = () => this.err(`labelOrdinal: ${who} のラベル源は label: ラムダ（計算ラベル）で値域を列挙できない`
            + `——値域を持つ側の束縛を渡す（labelOrdinal(B, ${who}(d)) の形〈B＝値域を宣言した束縛〉。ADR-42 判断 7 (g)・ADR-54 判断 1）`);
        const guideNone = (what) => this.err(`labelOrdinal: ${who}（${what}）にラベル源がない——第 1 引数は値域を宣言した束縛`
            + '（external の labels:・窓束縛 cycle・segmentBy の labels: cycle。ADR-54 判断 1）');
        let domain;
        if (isObj(bV)) {
            if (bV.k === 'cycle')
                domain = bV.labels;
            else if (bV.k === 'table') {
                if (bV.domain)
                    domain = bV.domain;
                else if (bV.labels)
                    guideParallel('テーブルの点列への並行ラベル列');
                else
                    guideNone('テーブル');
            }
            else if (bV.k === 'stream' && bV.wins.length > 0) {
                const top = bV.wins[bV.wins.length - 1];
                if (top.labelsCycle)
                    domain = top.labelsCycle.list;
                else if (top.labels)
                    guideParallel('窓列への並行ラベル列');
                else if (top.labelFn)
                    guideLambda();
                else
                    guideNone('窓束縛');
            }
            else if (bV.k === 'windows') {
                if (bV.labelFn)
                    guideLambda();
                guideNone('窓');
            }
        }
        if (!domain) {
            this.err('labelOrdinal: 第 1 引数は値域を宣言した束縛（external の labels:・窓束縛 cycle・segmentBy の labels: cycle）'
                + `——${kindOf(bV)} は受け取れない（ADR-54 判断 1）`);
        }
        if (domain.length === 0)
            this.err(`labelOrdinal: ${who} の値域が空`);
        return domain;
    }
    /** 窓相当の値の註釈（窓列の実効被覆域の補集合）。生成語の windows（暦法純粋）は無註釈 */
    winAnnOfV(v) {
        if (isObj(v) && v.k === 'stream' && v.wins.length > 0)
            return v.wins[v.wins.length - 1].ann;
        return [];
    }
    /** 窓リーダーの覆域検査（ADR-37 判断 4/6・F82）: 点が窓に解決できても、その窓が窓列自身の
     *  註釈区間（マーカー覆域の補集合）に交差するなら窓境界そのものが未知——証人・序数の判定
     *  以前に範囲外へ分類する（過小近似は不可。合成マーカー（openTick | closeTick 級）の帯が
     *  覆域の尽きた側で黙って 24 時間帯化して読まれる欠陥の封止） */
    winCovOrOut(win, ann, what) {
        const overlap = ann.filter(a => a.from < win.end && win.start < a.to);
        if (overlap.length === 0)
            return;
        const a = overlap[0];
        throw new OutOfCoverageSignal(`範囲外（out-of-coverage）: ${what}の窓 [${this.rt.fmt(Math.max(win.start, -8.64e15))}, `
            + `${this.rt.fmt(Math.min(win.end, 8.64e15))}) はマーカー覆域の外に掛かり境界が未知`
            + `（${a.source} covering ${a.covering}${a.asof ? `, asof ${a.asof}` : ''}——ADR-37 判断 4/6・F82）`, overlap, win);
    }
    /** 分類器（ADR-37 判断 6）: 失敗点が依存の実効被覆域の外＝註釈区間の内なら範囲外シグナル・
     *  内（覆域内の失敗）なら従来どおり硬エラー（取り違え＝ADR-16 の統治のまま） */
    outOrErr(ms, depAnn, hardMsg) {
        const hit = annAt(depAnn, ms);
        if (hit.length > 0) {
            const a = hit[0];
            throw new OutOfCoverageSignal(`範囲外（out-of-coverage）: 参照点 ${this.rt.fmt(ms)} は ${a.source} の実効被覆域の外`
                + `（covering ${a.covering}${a.asof ? `, asof ${a.asof}` : ''}——判定は外部・ADR-37）`, hit);
        }
        this.horizonOrErr(ms, hardMsg);
    }
    /** 分類器の第 3 分岐（ADR-37 判断 8）: 覆域内の失敗でも、点が実体化地平線（計算範囲 to+400 日）の先か
     *  実体化下限（紀元）より前なら「窓が無い」のは参照実装の計算範囲のせい——地平線シグナル（filter の共通経路が
     *  落として horizon-clip 警告）。それ以外は従来どおり硬エラー（取り違え＝ADR-16 の統治のまま）。F161 */
    horizonOrErr(ms, hardMsg, opName) {
        if (ms >= this.rt.computeEnd || ms < this.rt.epoch) {
            const op = opName ?? hardMsg.split(/[:：]/)[0];
            throw new HorizonClipSignal(op, ms, `${op}: 点 ${this.rt.fmt(ms)} は計算範囲 to+400日 の実体化地平線の先`
                + '——参照実装の計算範囲であって言語の地平線ではない（ADR-37 判断 8）');
        }
        this.err(hardMsg);
    }
    everyDay(env) {
        const day = this.resolve('day', env);
        if (kindOf(day) !== 'windows')
            this.err('everyDay: 在圏暦法に day がない');
        const dw = day;
        return { k: 'stream', pts: dw.units.slice(), wins: [], align: dw.grain, ann: [], endless: true };
    }
    /** 在圏 tz 名（ADR-36 判断 6: リテラル文字列の等値）。未宣言は誘導つき静的エラー（§3.3「前文でも段でも解決できない危険メンバーは静的エラー」・
     *  §3.6「写像を要する評価が在圏で tz: を解決できなければエラー」・ADR-33 判断 8＝利用時に発火）。1.1.0 までは実行既定 tz（rt.tzName）へ黙って
     *  落としていて、`@Gregorian` の裸の利用や `premise P { calendar-system: Gregorian }` が CLI／API の既定 tz で評価されていた（90-open 3-23 (3)・
     *  検定の模擬受験 2026-10-31＝仕様を読んだ受験者は静的エラーと答えた）。実行既定 tz の役目は評価範囲の端点と表示だけ（rt.tz） */
    tzNameOf(env) {
        const tz = this.memberStr(env.members, 'tz');
        if (tz)
            return tz;
        // 誘導文に premise 名は出さない——定義の評価中は env.premise が定義の所有者（Gregorian）になり、利用側の名（@P）と食い違う
        this.err('tz: が未宣言（在圏の前文にも基底の連鎖にも tz: が無い）——市民座標への写像（日付リテラルの錨・市民時幅の grid・snapTo(day)・at・市民日グリッド・紀元）には tz: が要る。'
            + '前文の束に tz: "Asia/Tokyo" のように宣言するか、軽量形の後置（例 @Gregorian tz: "Asia/Tokyo"）で与える（危険メンバーは黙って既定に落とさない。§3.3／§3.6・ADR-33）');
    }
    /** 在圏 tz の幾何（ADR-33 射影パラメータモデル）——タグの tz 名と実グリッドはここで一致する */
    tzObjOf(env) {
        return getTz(this.tzNameOf(env));
    }
    /** 日付・時刻リテラルの錨打ち（在圏 tz。ADR-33）: 日付のみ＝市民日の最初の瞬間・
     *  時刻付きで DST の隙間（存在しない時刻）・重複（二意の時刻）は明示エラー */
    anchorDate(d, env) {
        const tz = this.tzObjOf(env);
        if (!d.hasTime)
            return tz.civilDayStart(d.y, d.mo, d.d);
        const local = utcOfCivil(d.y, d.mo, d.d, d.h, d.mi, Math.floor(d.s), Math.round((d.s % 1) * 1000));
        const a = tz.anchor(local);
        const p = (n) => String(n).padStart(2, '0');
        const lit = `${d.y}-${p(d.mo)}-${p(d.d)}T${p(d.h)}:${p(d.mi)}`;
        if (a.kind === 'gap') {
            this.err(`存在しない時刻: ${lit}（tz "${tz.name}" の DST の隙間に落ちる——実在の壁時計で書く。ADR-33）`);
        }
        if (a.kind === 'overlap') {
            this.err(`二意の時刻: ${lit}（tz "${tz.name}" の DST の重複に落ちる——解決規約は将来の opt-in。ADR-33）`);
        }
        return a.ms;
    }
    /** 単独時刻リテラルの錨打ち（ADR-51）: epoch 錨日 1970-01-01（在圏 tz）＋日内時刻。
     *  現行 tzdb 全ゾーンで 1969-12-30〜1970-01-04 に DST 遷移は無い（悉皆確認済み）が、
     *  錨打ちは anchorDate と同じ厳格規約を通す（万一の非一意は黙らせない） */
    anchorTimeOfDay(todMs, env) {
        const tz = this.tzObjOf(env);
        const a = tz.anchor(Date.UTC(1970, 0, 1) + todMs);
        if (a.kind !== 'unique') {
            this.err(`単独時刻リテラルの錨打ちが一意でない（tz "${tz.name}" の 1970-01-01 に DST 遷移）——`
                + '日付つきの日時リテラルで錨を明示する（ADR-51）');
        }
        return a.ms;
    }
    /** 市民日グリッド（1d・既定整列・在圏 tz）——テーブル・day 原子の整列の既定形 */
    dayGrain(env) {
        return { kind: 'civil', step: 1, phase: 0, off: 0, tz: this.tzNameOf(env) };
    }
    /** 整列の検査（ADR-36 判断 3）: 等値所属の両辺は同一 G を要求 */
    checkAlign(input, axis, ctx) {
        if (!gridEq(input, axis)) {
            this.err(`${ctx}: 両辺の整列が同一でない——点の等値所属が黙って空振りする形（ADR-36）。`
                + `入力=${gridDesc(input)}・軸/右辺=${gridDesc(axis)}。同じ点が意図なら snapTo で明示的に整合する`
                + `（同じ所属〈日〉が意図なら coincides。ADR-38）`);
        }
    }
    /** 免除系の tz 名検査（ADR-36 改訂 2・ADR-40 判断 6）: 区間所属は幅・位相を問わない（免除は維持）が、
     *  tz 名だけは日付座標系そのもの——市民グリッド入力 × 市民の窓要素グリッドの不一致は
     *  「ラベル 1 日ずれの束ね・曜日読み」が黙って通る形なので静的エラー。snapTo は除外（chronos 所属） */
    checkTzMembership(input, win, ctx, fromPredicate = false) {
        // predicateAlign 文脈の検査要求を、評価中の束縛のキャッシュエントリへ記録する（ADR-53＝還流
        // 第 16 便 §2）: 検査は値でなく評価器状態（predicateAlign）に依るため、キャッシュヒット時にも
        // 記録済みの検査だけ再実行する——「最初に評価された文脈の検査 1 回で以降の文脈が素通る」順序
        // 依存の黙殺を防ぐ。値は align 非依存なのでキャッシュ再利用自体は正しい（キーは変えない——
        // 解決値のクロージャ同一性が labelStack ガードの前提。ADR-34/42 判断 7 (f)）。
        // 記録条件の精密化（還流第 17 便 §2）: ①記録するのは predicateAlign を入力に据える呼び出し元
        // だけ——fromPredicate の明示渡し（参照等値の推測は、値由来の検査〈within・単位窓×枠窓〉が
        // 偶然同一オブジェクトになる経路で誤記録し、診断の誤帰属と偽陽性を生んだ）②かつ predicateAlign
        // が束縛評価開始時（frame.baseAlign）のままの検査だけ——右辺内の filter が自分で確定した
        // align での検査は右辺内で完結し、呼び出し文脈に依存しない（再実行は過剰停止になる）
        if (fromPredicate) {
            // 重複排除（同じ検査が点ごとに積まれると、ヒット時再実行が O(N²) を戻す）——ユニークな
            // (win, ctx) は式中の射影箇所数程度なので線形走査で足りる
            for (const f of this.tzCheckLogs) {
                if (this.predicateAlign === f.baseAlign
                    && !f.log.some(c => c.ctx === ctx && gridEq(c.win, win)))
                    f.log.push({ win, ctx });
            }
        }
        if (input && input.kind === 'civil' && input.tz && win && win.kind === 'civil' && win.tz
            && input.tz !== win.tz) {
            this.err(`${ctx}: 入力と窓の tz 名が不一致（入力="${input.tz}"・窓="${win.tz}"）——ラベル 1 日ずれの`
                + `所属が黙って通る形（ADR-36 改訂 2/ADR-40）。同じ日付の所属が意図なら rebase(to: "${win.tz}") で再錨する`);
        }
    }
    /** 軸位置の名前の評価（ADR-35 判断 4）: 束縛は通常解決・premise 名だけならカレンダー実体の
     *  読み替え（標準導出 bizDay）・両方に解決できる名前は曖昧＝静的エラー */
    evalAxis(e, env) {
        if (e.t === 'name' && this.rt.premises.has(e.name)) {
            if (this.isBoundName(e.name, env)) {
                this.err(`軸位置の名前 ${e.name} は束縛にも premise 名にも解決できて曖昧（ADR-35/17）`);
            }
            return this.deriveBizDay(env, this.rt.premises.get(e.name));
        }
        return this.evalExpr(e, env);
    }
    /** 在圏 calendar: の実体の解決（deriveBizDay / deriveBizFine の共通部） */
    calendarEntity(env, what) {
        const m = env.members.get('calendar');
        if (m === undefined)
            this.err(`${what}: 在圏に calendar: がない（前文で宣言する。§3.3/§3.9）`);
        const name = typeof m === 'string' ? m : m.t === 'name' ? m.name : null;
        if (!name)
            this.err('calendar: はカレンダー実体（premise 名）を取る（ADR-35）');
        return this.rt.premises.get(name) ?? this.err(`calendar: が指す premise が未定義: ${name}`);
    }
    /** bizDay 標準導出（ADR-35 判断 3/4）: everyDay \ C.nonWorking——everyDay は在圏解決・
     *  C.nonWorking は C にピン（member 解決規則で内側固定）。正体判定込み */
    deriveBizDay(env, entity) {
        const ent = entity ?? this.calendarEntity(env, 'bizDay');
        // 正体判定（ADR-35 判断 2。実体としての初回使用時に走る）
        const nw = ent.findDef('nonWorking')
            ?? this.err(`カレンダー実体ではない: ${ent.name}（公開語 nonWorking を持たない。ADR-35 正体判定）`);
        if (nw.params.length > 0)
            this.err(`正体判定: nonWorking は引数なしの束縛（ADR-35）: ${ent.name}`);
        const entMembers = this.overlayMembers(new Map(), ent);
        if (!entMembers.has('tz')) {
            this.err(`正体判定: カレンダー実体は tz: を宣言する（内側固定の執行点。ADR-33/35）: ${ent.name}`);
        }
        if (this.derivingEntities.has(ent.name)) {
            this.err(`カレンダー実体の循環（自己・相互参照）: ${ent.name}（ADR-35 判断 8）`);
        }
        // 導出のメモ化（公開語の defCache と同じ文脈キー）: 述語内の bizDay 参照（coincides 等）が
        // 評価点ごとに再導出して二次コストになるのを防ぐ
        // 在圏 premise 名も鍵に含める——everyDay は在圏解決（day を上書きした派生では別の点列）なので、
        // 同じ実体・同じメンバー値でも在圏が違えば導出は別物（F114: 基底を先に評価すると派生の整列エラーが消えた）
        const cacheKey = `bizDay⌗${ent.name}⌗${env.premise?.name ?? ''}⌗` + this.memberKey(env.members);
        const hit = this.defCache.get(cacheKey);
        if (hit !== undefined) {
            // 記録済みの tz 名検査を現在の predicateAlign で再実行（ADR-53 §2——順序独立の安全ゲート）
            for (const c of hit.tzChecks)
                this.checkTzMembership(this.predicateAlign, c.win, c.ctx, true);
            // ↑ fromPredicate=true: 再実行された検査は、評価中の外側束縛のフレームへも再記録する
            //（「ネスト束縛は全層へ記録——外側ヒット時は内側評価が走らない」の維持。第 17 便処置が
            // ここを既定 false のまま落とし、間接参照 B = T 経由で順序独立が破れた＝還流第 18 便）
            return hit.v;
        }
        this.derivingEntities.add(ent.name);
        const tzFrame = { log: [], baseAlign: this.predicateAlign };
        this.tzCheckLogs.push(tzFrame);
        try {
            const nwV = this.toStream(this.evalDef(ent, 'nonWorking', nw, env));
            // 正体判定: nonWorking は実体 tz の市民日グリッドに整列（「日粒度で読む」の操作的定義）
            const entDay = { kind: 'civil', step: 1, phase: 0, off: 0,
                tz: this.memberStr(this.overlayMembers(env.members, ent), 'tz') || this.rt.tzName };
            if (!gridEq(nwV.align, entDay)) {
                this.err(`正体判定: nonWorking は実体 tz の市民日グリッドに整列する（ADR-35。細粒度は別の束縛に）: `
                    + `${ent.name} の nonWorking の整列=${gridDesc(nwV.align)}`);
            }
            const every = this.everyDay(env);
            this.checkAlign(every.align, nwV.align, `bizDay 標準導出（everyDay \\ ${ent.name}.nonWorking）`);
            // 差 \ は両辺の註釈の和（ADR-35 判断 3 / ADR-37）: 祝日データの尽きた先の退化は、するが観測可能
            const v = { k: 'stream', pts: ptDiff(every.pts, nwV.pts), wins: [], align: every.align,
                ann: annUnion(every.ann, nwV.ann), endless: true };
            this.defCache.set(cacheKey, { v, tzChecks: tzFrame.log });
            return v;
        }
        finally {
            this.derivingEntities.delete(ent.name);
            this.tzCheckLogs.pop();
        }
    }
    /** 細粒度標準導出（ADR-41）: bizOpen・bizClose・isOpen の共通実体化。評価は実体相対
     *  （判断 3）——C の env（member 解決＝定義側優先・ADR-35 判断 8）で C.sessionOpens・C.sessionCloses・
     *  C.nonWorking・C.everyDay を読む。対宣言と整合性の検査は細粒度導出の初回使用時 */
    deriveBizFine(env) {
        const ent = this.calendarEntity(env, '細粒度導出（bizOpen/bizClose/isOpen）');
        // 正体判定（ADR-35 判断 2）
        if (!ent.findDef('nonWorking')) {
            this.err(`カレンダー実体ではない: ${ent.name}（公開語 nonWorking を持たない。ADR-35 正体判定）`);
        }
        if (!this.overlayMembers(new Map(), ent).has('tz')) {
            this.err(`正体判定: カレンダー実体は tz: を宣言する（内側固定の執行点。ADR-33/35）: ${ent.name}`);
        }
        // 供給規約＝対宣言（ADR-41 判断 1）: with 派生は継承込みで判定（findDef が base 連鎖を辿る）
        const opensDef = ent.findDef('sessionOpens');
        const closesDef = ent.findDef('sessionCloses');
        if (!opensDef && !closesDef) {
            this.err(`実体 ${ent.name} は sessionOpens/sessionCloses を宣言していない`
                + `——細粒度導出（bizOpen/bizClose/isOpen）は静的エラー（ADR-41）`);
        }
        if (!opensDef || !closesDef) {
            this.err(`sessionOpens/sessionCloses は対で宣言する——実体 ${ent.name} は ${opensDef ? 'sessionOpens' : 'sessionCloses'} だけ`
                + `（片方だけは静的エラー・with 派生は継承込みで判定。ADR-41）`);
        }
        if (opensDef.params.length > 0 || closesDef.params.length > 0) {
            this.err(`sessionOpens/sessionCloses は引数なしの時間ストリーム束縛（ADR-41）: ${ent.name}`);
        }
        // メモ化は実体名＋文脈キー（定義側優先で重ねたメンバー。defCache と同じ面——ADR-41 帰結）
        const entMembers = this.overlayMembers(env.members, ent);
        const key = `bizFine⌗${ent.name}⌗${env.premise?.name ?? ''}⌗` + this.memberKey(entMembers);
        const hit = this.fineCache.get(key);
        if (hit)
            return hit;
        if (this.derivingEntities.has(ent.name)) {
            this.err(`カレンダー実体の循環（自己・相互参照）: ${ent.name}`
                + `（ADR-35 判断 8——導出鎖 isOpen → bizOpen → nonWorking 越しも検査）`);
        }
        this.derivingEntities.add(ent.name);
        try {
            const entEnv = { ...env, premise: ent, members: entMembers };
            const entTz = this.tzObjOf(entEnv);
            // 実体相対の評価（判断 3）: 点は実体 tz の市民座標の事実（ADR-33 判断 10 の内側固定）
            const opensS = this.toStream(this.evalDef(ent, 'sessionOpens', opensDef, env));
            const closesS = this.toStream(this.evalDef(ent, 'sessionCloses', closesDef, env));
            const nwS = this.toStream(this.evalDef(ent, 'nonWorking', ent.findDef('nonWorking'), env));
            const entDay = { kind: 'civil', step: 1, phase: 0, off: 0, tz: entTz.name };
            if (!gridEq(nwS.align, entDay)) {
                this.err(`正体判定: nonWorking は実体 tz の市民日グリッドに整列する（ADR-35。細粒度は sessionOpens/sessionCloses に）: `
                    + `${ent.name} の nonWorking の整列=${gridDesc(nwS.align)}`);
            }
            const every = this.everyDay(entEnv);
            const bizDays = new Set(ptDiff(every.pts, nwS.pts)); // C の営業日＝C.everyDay \ C.nonWorking
            const dayAnn = annUnion(every.ann, nwS.ann);
            const markerAnn = annUnion(opensS.ann, closesS.ann);
            const opens = ptPlain(opensS.pts), closes = ptPlain(closesS.pts); // セッション断片の構築は全走査（strideBy 由来なら門で止まる）
            // 整合性検査（判断 2）: 初回使用時・データ相対の層
            this.checkAlternation(ent, opens, closes, markerAnn);
            // セッション断片の構築: 開場マーカーごとの半開区間 [open, close)。同時刻の open/close は
            // 両点保持——順序は文脈で一意（直前が open 状態なら close→open＝連続営業・closed 状態なら
            // open→close＝幅 0 セッション＝空）。落ちた断片（開場日が非営業日）も isOpen の偽の材料に保持
            const segIv = [];
            const segDayStart = [];
            const segKept = [];
            const closeSet = new Set(); // 断片を閉じた実 close（bizClose の候補）
            let since = -1; // 現セッションの開場点（-1＝閉場中）
            let sinceDay = 0;
            const push = (end) => {
                if (end > since) { // 幅 0 のセッションは空（区間の和に現れない。判断 2）
                    segIv.push({ start: since, end });
                    segDayStart.push(sinceDay);
                    segKept.push(bizDays.has(sinceDay));
                }
            };
            let i = 0, j = 0;
            while (i < opens.length || j < closes.length) {
                const to = i < opens.length ? opens[i] : Infinity;
                const tc = j < closes.length ? closes[j] : Infinity;
                if (to === tc) {
                    // 同時刻対: 開場中なら close→open（断片を切って即開く＝連続営業）・閉場中なら幅 0
                    if (since >= 0) {
                        push(to);
                        closeSet.add(to);
                        since = to;
                        sinceDay = entTz.floorToDay(to);
                    }
                    i++;
                    j++;
                }
                else if (to < tc) {
                    if (since < 0) {
                        since = to;
                        sinceDay = entTz.floorToDay(to);
                    } // 交互破れは検査済み
                    i++;
                }
                else {
                    if (since >= 0) {
                        push(tc);
                        closeSet.add(tc);
                        since = -1;
                    }
                    j++;
                }
            }
            if (since >= 0)
                push(this.rt.computeEnd); // 尾の孤立 open（切り欠き）＝実体化端まで開く
            // bizOpen＝営業日の開場点（判断 3。帰属は開場日固定——実体 tz の市民日で読む）
            const bizOpens = opens.filter(o => bizDays.has(entTz.floorToDay(o)));
            // bizClose＝bizOpen セッションの併合区間の和の右端（接する断片は融合・実体化端の仮端は除く）
            const bizCloses = mergeIv(segIv.filter((_, k) => segKept[k]))
                .map(x => x.end).filter(e2 => closeSet.has(e2));
            const ann = annUnion(markerAnn, dayAnn); // 導出は sessionOpens/sessionCloses/nonWorking の註釈に依存（判断 3）
            const fine = {
                open: { k: 'stream', pts: bizOpens, wins: [], align: null, ann, endless: opensS.endless },
                close: { k: 'stream', pts: bizCloses, wins: [], align: null, ann, endless: closesS.endless },
                segIv, segDayStart, segKept,
                markers: ptUnion(opens, closes), markerAnn, dayAnn,
            };
            this.fineCache.set(key, fine);
            return fine;
        }
        finally {
            this.derivingEntities.delete(ent.name);
        }
    }
    /** 整合性検査（ADR-41 判断 2）: マーカー列（sessionOpens/sessionCloses の成分別の素性つきマージ）の局所交互。
     *  定義域＝結合実効被覆域（両ストリームの註釈区間の補集合）∩ 実体化範囲——註釈区間は未知で
     *  あって違反ではない。定義域の頭の孤立 close・尾の孤立 open は切り欠きとして合法。
     *  同時刻の open/close は両点保持——順序は文脈で一意なので状態を変えない。層はデータ相対 */
    checkAlternation(ent, sessionOpens, sessionCloses, markerAnn) {
        const domain = complementIv(markerAnn.map(a => ({ start: a.from, end: a.to })))
            .map(x => ({ start: Math.max(x.start, this.rt.epoch), end: Math.min(x.end, this.rt.computeEnd) }))
            .filter(x => x.start < x.end);
        for (const D of domain) {
            let state = null; // 定義域の頭は不定（切り欠き許容）
            let i = ptUpperBound(sessionOpens, D.start - 1);
            let j = ptUpperBound(sessionCloses, D.start - 1);
            for (;;) {
                const to = i < sessionOpens.length && sessionOpens[i] < D.end ? sessionOpens[i] : Infinity;
                const tc = j < sessionCloses.length && sessionCloses[j] < D.end ? sessionCloses[j] : Infinity;
                if (to === Infinity && tc === Infinity)
                    break;
                if (to === tc) {
                    i++;
                    j++;
                    continue;
                } // 同時刻対＝close→open か open→close（状態不変）
                if (to < tc) {
                    if (state === 'open') {
                        this.err(`カレンダー実体 ${ent.name} の開場列/閉場列の交互が破れている: `
                            + `${this.rt.fmt(to)} の open の直前のマーカーも open`
                            + `（sessionOpens/sessionCloses は半開区間の列を定める——データ相対エラー・ADR-41 判断 2）`);
                    }
                    state = 'open';
                    i++;
                }
                else {
                    if (state === 'closed') {
                        this.err(`カレンダー実体 ${ent.name} の開場列/閉場列の交互が破れている: `
                            + `${this.rt.fmt(tc)} の close の直前のマーカーも close`
                            + `（sessionOpens/sessionCloses は半開区間の列を定める——データ相対エラー・ADR-41 判断 2）`);
                    }
                    state = 'closed';
                    j++;
                }
            }
        }
    }
    /** isOpen(t) の判定（ADR-41 判断 3）: t が bizOpen セッションの半開区間の和に入るか。
     *  覆域は証人規則の三分岐——真偽が sessionOpens/sessionCloses/nonWorking の註釈区間に依存するなら範囲外
     *  （filter 文脈は落として註釈・純値文脈は明示エラー。ADR-37 判断 6 の分類器と同じ層） */
    isOpenAt(ms, env) {
        const f = this.deriveBizFine(env);
        const k = ivIndexOf(f.segIv, ms);
        if (k >= 0) {
            // セッション断片内: 判定材料＝[開場点, t] のマーカー既知性・開場日の営業日性
            const o = f.segIv[k].start;
            const hit = [
                ...f.markerAnn.filter(a => a.from <= ms && a.to > o),
                ...annAt(f.dayAnn, f.segDayStart[k]),
            ];
            if (hit.length > 0)
                this.openOut(ms, hit);
            return f.segKept[k];
        }
        // セッション外: 直前の既知マーカー〜t に未知のマーカー（註釈区間）が挟まらなければ閉場で確定
        const j = ptUpperBound(f.markers, ms) - 1;
        const lo = j >= 0 ? f.markers[j] : this.rt.epoch; // 実体化の頭は閉扱い（頭の切り欠き＝保守側）
        const hit = f.markerAnn.filter(a => a.from <= ms && a.to > lo);
        if (hit.length > 0)
            this.openOut(ms, hit);
        return false;
    }
    /** isOpen の範囲外シグナル（ADR-41 判断 3 の範囲外側・ADR-37 の分類器の流儀） */
    openOut(ms, hit) {
        const a = hit[0];
        throw new OutOfCoverageSignal(`範囲外（out-of-coverage）: isOpen の判定点 ${this.rt.fmt(ms)} は ${a.source} の実効被覆域に依存する`
            + `（covering ${a.covering}${a.asof ? `, asof ${a.asof}` : ''}——判定は外部・ADR-41/ADR-37）`, hit);
    }
    // ---------- 式 ----------
    evalExpr(e, env) {
        switch (e.t) {
            case 'num': return e.v;
            case 'str': return e.v;
            case 'name': return this.resolve(e.name, env);
            case 'qualified': {
                const inst = this.rt.premises.get(e.ns) ?? this.err(`未定義の premise: ${e.ns}`);
                const def = inst.findDef(e.name) ?? this.err(`${e.ns}.${e.name} は未定義`);
                return this.evalDef(inst, e.name, def, env); // 修飾参照は base 値にピン（機構 A）
            }
            case 'date': return { k: 'point', ms: this.anchorDate(e.v, env) }; // 錨打ちは在圏 tz（ADR-33）
            case 'time': return { k: 'time', todMs: e.tod }; // 単独時刻リテラル（ADR-51）
            case 'width': return { k: 'width', w: e.v };
            case 'lambda': return { k: 'lambda', params: e.params, body: e.body, env };
            case 'list': return this.evalList(e, env);
            case 'neg': {
                const v = this.evalExpr(e.e, env);
                // `strideBy(-1s, …)` は「数値ではない: width」で誘導が無かった（境界チェックリスト 軽微 16）
                if (isObj(v) && v.k === 'width')
                    this.err('幅は正の量（負の幅は書けない——向きは shift の符号や takeLast で表す）');
                return -this.num(v);
            }
            case 'not': return !this.bool(this.evalExpr(e.e, env));
            case 'ternary':
                return this.bool(this.evalExpr(e.c, env)) ? this.evalExpr(e.a, env) : this.evalExpr(e.b, env);
            case 'bin': return this.evalBin(e, env);
            case 'index': {
                const l = this.evalExpr(e.target, env);
                if (!Array.isArray(l))
                    this.err('添字はリストにのみ適用できる');
                const i = this.num(this.evalExpr(e.index, env));
                if (i < 0 || i >= l.length)
                    this.err(`添字が範囲外: ${i}`);
                return l[i];
            }
            case 'call': return this.evalCall(e, env);
            case 'pipe': return this.evalPipe(e, env);
            case 'combine': {
                const ls = this.toStream(this.evalExpr(e.l, env));
                const rs = this.toStream(this.evalExpr(e.r, env));
                // ADR-36: & と \ は両辺同一 G を要求。| は不問（混合の出力は整列なし）。
                // 空虚適合（空テーブル・ADR-45）は検査に通り、出力整列は相手側を継承する
                let align;
                if (e.op === '|') {
                    align = isVacuous(ls.align) ? rs.align : isVacuous(rs.align) ? ls.align
                        : gridEq(ls.align, rs.align) ? ls.align : null;
                }
                else {
                    this.checkAlign(ls.align, rs.align, `結合子 ${e.op}`);
                    align = isVacuous(ls.align) ? rs.align : ls.align;
                }
                const a = ls.pts, b = rs.pts;
                const pts = e.op === '|' ? ptUnion(a, b) : e.op === '&' ? ptInter(a, b) : ptDiff(a, b);
                // 註釈は両辺の和・自動相殺なし（`|` も例外にしない。ADR-37 判断 4）。
                // endless: 和は片方でも無限なら無限・積は両方・差は左辺（右辺は削るだけ）
                const endless = e.op === '|' ? ls.endless || rs.endless
                    : e.op === '&' ? ls.endless && rs.endless : ls.endless;
                return { k: 'stream', pts, wins: [], align, ann: annUnion(ls.ann, rs.ann), endless };
            }
            case 'gen': return this.evalGen(e, env);
            default: this.err(`未対応の式: ${e.t}`);
        }
    }
    evalList(e, env) {
        const vals = [];
        for (const el of e.elems) {
            if ('t' in el && el.t === 'range') {
                const a = this.point(this.evalExpr(el.a, env));
                const b = this.point(this.evalExpr(el.b, env));
                const tz = this.tzObjOf(env);
                for (let p = a; p <= b; p = tz.addCivilDays(p, 1)) { // 連続日への展開糖衣（§3.8・市民日歩進）
                    vals.push({ k: 'point', ms: p });
                }
            }
            else {
                vals.push(this.evalExpr(el, env));
            }
        }
        // 時点要素のリストは時間ストリーム定数に昇格（ADR-26）
        if (vals.length > 0 && vals.every(v => isObj(v) && v.k === 'point')) {
            const pts = vals.map(p => p.ms);
            for (let i = 1; i < pts.length; i++) {
                if (pts[i] <= pts[i - 1])
                    this.err('テーブルリテラルは昇順・重複なし（§3.8 静的エラー）');
            }
            let labels;
            if (e.labels) {
                if (e.labels.t !== 'list')
                    this.err('labels: はリストを取る');
                const ls = e.labels.elems.map(el => ('t' in el && el.t === 'name') ? el.name : this.err('labels: の要素はラベル名'));
                if (ls.length !== pts.length)
                    this.err('labels: は時点列と同長（ADR-30）');
                labels = ls;
            }
            let covIv;
            let covDesc;
            let concluded = false;
            if (e.covering) {
                const r = this.resolveCovering(e.covering, env);
                covIv = r.iv;
                covDesc = r.desc;
                concluded = r.concluded;
                // 静的検査（ADR-37 判断 1）: 主張と値の整合——列の全要素は covering に包含
                for (const p of pts) {
                    if (!ivContainsPoint(covIv, p)) {
                        this.err(`テーブルの要素が covering の外: ${this.rt.fmt(p)}（列の全要素は covering に包含——ADR-37）`);
                    }
                }
            }
            else {
                // 省略時は列の端（閉区間 [先頭要素, 末尾要素]）が覆域＝最狭の主張（ADR-26/37 既定）
                covIv = [{ start: pts[0], end: pts[pts.length - 1] + 1 }];
                covDesc = `${this.rt.fmt(pts[0])}..${this.rt.fmt(pts[pts.length - 1])}`;
            }
            const asof = this.asofOf(env.members);
            // ADR-36: 全要素が「日付のみの字句」→ 錨打ちに使われた tz の市民日グリッド。
            // 時刻付き・字句でない要素（計算値・名前参照）を含む → なし
            const dateOnly = e.elems.every(el => ('t' in el && el.t === 'range')
                ? el.a.t === 'date' && !el.a.v.hasTime && el.b.t === 'date' && !el.b.v.hasTime
                : el.t === 'date' && !el.v.hasTime);
            return { k: 'table', pts, labels, covIv, covDesc, concluded, ...(asof ? { asof } : {}),
                align: dateOnly ? this.dayGrain(env) : null };
        }
        // 空テーブル（ADR-45・F98）: 空リストは covering: 後置に限り時間ストリーム定数に昇格する。
        // 「点ゼロだが覆域は主張したい」の一次形——包含・昇順・同長の各検査は空虚に成立し、
        // 整列は空虚適合（全整列に適合する第三状態）。生成器は行数 0..N で同一の出力形になる
        if (vals.length === 0 && e.covering) {
            let labels;
            if (e.labels) {
                if (e.labels.t !== 'list')
                    this.err('labels: はリストを取る');
                if (e.labels.elems.length !== 0)
                    this.err('labels: は時点列と同長（ADR-30）——空テーブルに付く labels: は [] のみ');
                labels = [];
            }
            const r = this.resolveCovering(e.covering, env);
            const asof = this.asofOf(env.members);
            return { k: 'table', pts: [], labels, covIv: r.iv, covDesc: r.desc, concluded: r.concluded,
                ...(asof ? { asof } : {}), align: VACUOUS_GRAIN };
        }
        if (vals.length === 0 && e.labels) {
            this.err('空テーブルは covering: を明示する（省略既定「列の端」が空列で定義できない。ADR-45）');
        }
        if (e.labels || e.covering)
            this.err('labels:/covering: は時点列（テーブルリテラル）にのみ付く');
        return vals;
    }
    /** covering-list の解決（ADR-37 判断 9）: 端は premise tz の市民日・年は暦年・
     *  端の省略＝開端（完結主張＝±∞）・区間リスト＝中抜けの申告 */
    resolveCovering(list, env) {
        const iv = [];
        const parts = [];
        const tz = this.tzObjOf(env);
        const dateStr = (ms) => {
            const f = tz.localFields(ms);
            const p = (n) => String(n).padStart(2, '0');
            return `${f.y}-${p(f.mo)}-${p(f.d)}`;
        };
        for (const r of list) {
            const start = r.a ? this.coveringEdge(r.a, env, false) : -Infinity;
            const end = r.b ? this.coveringEdge(r.b, env, true) : Infinity;
            if (end <= start)
                this.err('covering: 区間の端が逆順');
            iv.push({ start, end });
            parts.push(`${r.a ? dateStr(start) : ''}..${r.b ? dateStr(end - 1) : ''}`);
        }
        for (let i = 1; i < iv.length; i++) {
            if (iv[i].start < iv[i - 1].end)
                this.err('covering: 区間リストは昇順・重複なし（ADR-37 判断 9）');
        }
        return { iv, desc: parts.join(', '), concluded: iv.some(x => x.start === -Infinity || x.end === Infinity) };
    }
    /** covering の端は premise の tz の市民日で解決する（ADR-37 判断 1） */
    coveringEdge(e, env, isEnd) {
        const tz = this.tzObjOf(env);
        if (e.t === 'date' && !e.v.hasTime) { // 日付略記はフィールドで市民日解決（+1 日も市民日歩進）
            return tz.civilDayStart(e.v.y, e.v.mo, isEnd ? e.v.d + 1 : e.v.d);
        }
        const v = this.evalExpr(e, env);
        if (typeof v === 'number') { // 年だけの略記（§5.6 covering-range）
            // 年は 4 桁（日付リテラルと同じ範囲。F121 の covering 版）——10000 以上は黙って通り、275760 を越えると
            // 端が NaN になって「要素が covering の外」へ誤誘導した（境界チェックリスト三巡目・F141）
            if (!Number.isInteger(v) || v < 0 || v > 9999)
                this.err(`covering: 年は 4 桁の整数（0000..9999）: ${v}`);
            return tz.civilDayStart(isEnd ? v + 1 : v, 1, 1);
        }
        if (isObj(v) && v.k === 'point')
            return isEnd ? tz.addCivilDays(tz.floorToDay(v.ms), 1) : v.ms;
        this.err('covering: の端は年または日付');
    }
    evalBin(e, env) {
        if (e.op === 'and')
            return this.bool(this.evalExpr(e.l, env)) && this.bool(this.evalExpr(e.r, env));
        if (e.op === 'or')
            return this.bool(this.evalExpr(e.l, env)) || this.bool(this.evalExpr(e.r, env));
        const l = this.evalExpr(e.l, env);
        const r = this.evalExpr(e.r, env);
        switch (e.op) {
            case '+': return this.num(l) + this.num(r);
            case '-': return this.num(l) - this.num(r);
            case '*': return this.num(l) * this.num(r);
            // 0 除算は黙って偽（NaN）だった（境界チェックリスト 2026-09-29・F125）
            case '/': {
                const b = this.num(r);
                if (b === 0)
                    this.err('0 で割れない（/ の右辺は 0 以外。§4.9）');
                return this.num(l) / b;
            }
            case 'mod': {
                const a = this.num(l), b = this.num(r);
                if (b === 0)
                    this.err('0 で割れない（mod の右辺は 0 以外。§4.9）');
                return ((a % b) + b) % b;
            }
            case 'div': {
                const b = this.num(r);
                if (b === 0)
                    this.err('0 で割れない（div の右辺は 0 以外。§4.9）');
                return Math.floor(this.num(l) / b);
            }
            case '<':
            case '<=':
            case '>':
            case '>=': return this.ord(e.op, l, r); // 数値どうし・時点どうし（§4.9・ADR-55）
            case '==': return this.eq(l, r);
            case '!=': return !this.eq(l, r);
            case 'in': {
                if (!Array.isArray(r))
                    this.err('in の右辺はリスト');
                return r.some(x => this.eq(l, x));
            }
            default: this.err(`未対応の演算子: ${e.op}`);
        }
    }
    eq(l, r) {
        if (isObj(l) && l.k === 'point' && isObj(r) && r.k === 'point')
            return l.ms === r.ms;
        if (isObj(l) && l.k === 'time' && isObj(r) && r.k === 'time')
            return l.todMs === r.todMs; // ADR-51（忘れると恒偽）
        // 異なる型どうしの等値は黙って偽だった（境界チェックリスト 2026-09-29・F124）。ラベルは文字列値なので識別子形と
        // 文字列形の等値（§5.5・F111）は保たれる
        const tl = this.typeName(l), tr = this.typeName(r);
        if (tl !== tr)
            this.err(`等値比較の両辺の型が異なる: ${tl} と ${tr}（比較は同じ型どうし。§4.9）`);
        return l === r;
    }
    /** 順序比較（§4.9「等値・順序の型」）: 数値どうし・時点どうしに定義する。時点の順序は chronos 上の瞬間の全順序＝等値の
     *  時点規則と同じ台で単位を持たない（1.1 の追加拡張＝ADR-55 判断 2。1.0 では「数値ではない: point」の評価エラーだった形の合法化）。
     *  型違いは typeName（日本語）で両辺を見て診断する（判断 3）——単独時刻は ADR-51 の錨の明示へ・ラベルは labelOrdinal へ誘導 */
    ord(op, l, r) {
        const cmp = (a, b) => op === '<' ? a < b : op === '<=' ? a <= b : op === '>' ? a > b : a >= b;
        if (typeof l === 'number' && typeof r === 'number')
            return cmp(l, r);
        if (isObj(l) && l.k === 'point' && isObj(r) && r.k === 'point')
            return cmp(l.ms, r.ms);
        const tl = this.typeName(l), tr = this.typeName(r);
        if ((isObj(l) && l.k === 'time') || (isObj(r) && r.k === 'time')) {
            // 単独時刻は chronos 上の位置を持たない——単独時刻どうしの順序も定義しない（ADR-55 判断 3・3-11 と同時）
            this.err(`順序比較 ${op} の両辺（${tl} と ${tr}）に単独時刻リテラルがある——単独時刻リテラルは strideBy(1d, from:)（壁時計 tick）の`
                + '位置でのみ使える。ここでは日付つきの日時リテラルで錨を明示する（ADR-51。単独時刻どうしの順序も定義しない＝ADR-55）');
        }
        if (tl !== tr)
            this.err(`順序比較の両辺の型が異なる: ${tl} と ${tr}（順序比較は数値どうし・時点どうし。§4.9・ADR-55）`);
        if (typeof l === 'string') {
            this.err(`ラベルの順序は定義しない: ${tl} どうしの ${op}——ラベルの順序は labelOrdinal(B, x) で宣言値域の序数（数値）にしてから`
                + '比較する（§4.9・ADR-54／55）');
        }
        this.err(`順序比較は数値どうし・時点どうしに限る: ${tl} どうしの ${op}（§4.9・ADR-55）`);
    }
    typeName(v) {
        if (typeof v === 'number')
            return '数値';
        if (typeof v === 'string')
            return '文字列（ラベル）';
        if (typeof v === 'boolean')
            return '論理値';
        if (Array.isArray(v))
            return 'リスト';
        if (isObj(v))
            return v.k === 'point' ? '時点' : v.k === 'time' ? '時刻' : v.k === 'stream' ? '時間ストリーム' : v.k;
        return typeof v;
    }
    evalCall(e, env) {
        if (e.callee.t === 'name') {
            const name = e.callee.name;
            if (name === 'external')
                return this.evalExternal(e, env); // 外部供給宣言（ADR-46）
            // 射影（§4.9・ADR-30）。窓所属の失敗は実効被覆域で分類（ADR-37 判断 6）
            if (name === 'ordinalIn') {
                this.positionalArity(e, 'ordinalIn', 3, '（単位, 窓, 点）——ordinalIn(day, month, d) のように単位・窓・点を書く'); // 2026-10-29（epochOrdinal と同じ穴）
                const [uV, wV, dV] = e.args.map(a => this.evalExpr(a.value, env));
                const d = this.point(dV);
                // 免除系の tz 名検査（ADR-40）: 単位窓×枠窓・述語入力×枠窓
                this.checkTzMembership(this.winGrainOf(uV), this.winGrainOf(wV), 'ordinalIn（単位窓×枠窓）');
                this.checkTzMembership(this.predicateAlign, this.winGrainOf(wV), 'ordinalIn', true);
                const u = this.intervalsOf(uV, env);
                const w = this.intervalsOf(wV, env);
                const wi = ivIndexOf(w, d);
                if (wi < 0)
                    this.outOrErr(d, this.winAnnOfV(wV), 'ordinalIn: 点が枠窓の外');
                const ui = ivIndexOf(u, d);
                if (ui < 0)
                    this.outOrErr(d, this.winAnnOfV(uV), 'ordinalIn: 点が単位窓の外');
                this.winCovOrOut(w[wi], this.winAnnOfV(wV), 'ordinalIn（枠窓）');
                this.winCovOrOut(u[ui], this.winAnnOfV(uV), 'ordinalIn（単位窓）');
                // 整合検査（ADR-50・ADR-36 判断 7 の免除の精密化）: 経過幅グリッドの単位窓 × 枠窓では
                // 枠窓の開始が単位の目盛り上にあること（per-instance・tz 履歴依存＝データ相対の層）。
                // 外れると「半端な序数」が黙って出る（紀元差が単位幅の整数倍でない tz——Kathmandu 1986・
                // Singapore 1981・Lord_Howe の半時 DST）——黙らせず明示エラーにする
                const ug = this.winGrainOf(uV);
                if (ug && ug.kind === 'elapsed' && ug.step > 0) {
                    const rem = ((w[wi].start - ug.phase) % ug.step + ug.step) % ug.step;
                    if (rem !== 0) {
                        this.err(`ordinalIn: 枠窓の開始 ${this.rt.fmt(w[wi].start)} が単位グリッドの目盛り上に`
                            + 'ない（経過幅タイルと市民窓の不整合——紀元差が単位幅の整数倍でない tz。壁時計の帯は'
                            + ' isOpen・壁時計の時点は at(Thh:mm) が正準。ADR-50/51）');
                    }
                }
                // 枠窓の先頭以後の最初の単位窓: 算術グリッドは O(1)——後退走査は 1 歩ごとに Proxy 越しの窓生成で、grid 60s では点ごとに
                // 数百万歩の無言のハングだった（2026-10-29 所見 6）
                const ua = arithOf(u);
                let first = ui;
                if (ua)
                    first = Math.min(ui, arithLowerBound(ua, w[wi].start));
                else
                    while (first > 0 && u[first - 1].start >= w[wi].start)
                        first--;
                return ui - first + 1; // 1 起点（ADR-30）
            }
            if (name === 'epochOrdinal') {
                // 引数の数（2026-10-29・1.0 由来の宿題）: 1 つだけ（epochOrdinal(T09:00) など）だと点が undefined になり「時点ではない: undefined」と語名なしで漏れていた
                this.positionalArity(e, 'epochOrdinal', 2, '（単位, 点）——epochOrdinal(month, d) のように窓と点を書く');
                const [uV, dV] = e.args.map(a => this.evalExpr(a.value, env));
                const d = this.point(dV);
                this.checkTzMembership(this.predicateAlign, this.winGrainOf(uV), 'epochOrdinal', true); // ADR-40
                const uIv = this.intervalsOf(uV, env);
                const idx = ivIndexOf(uIv, d);
                if (idx < 0)
                    this.outOrErr(d, this.winAnnOfV(uV), 'epochOrdinal: 点が窓の外');
                this.winCovOrOut(uIv[idx], this.winAnnOfV(uV), 'epochOrdinal');
                return idx; // 存在する窓列の通し序数（先頭 0。データ由来窓の規則は F60＝ADR-31 改訂で確定）
            }
            // 列挙ラベルの序数射影（ADR-54・1.1 の追加拡張）: labelOrdinal(B, x)＝x が B の宣言値域の中で第何番目か（1 起点・宣言順）。
            // 意味論は定義的等式 labelOrdinal(B, v) ≡ v == E₁ ? 1 : … : v == Eₙ ? n : ⊥——三項 12 段の畳み込みで、既定枝だけが
            // ⊥＝明示エラー「値域の外」に変わる（判断 2）。点形 labelOrdinal(B, d) ≡ labelOrdinal(B, B(d))——B(d) の射影経路を
            // そのまま通すので、範囲外の註釈輸送（§4.10）と tz 名検査（ADR-40）を継承し、本語自身は註釈を生まない（判断 3）
            if (name === 'labelOrdinal') {
                // 引数は位置 2 個に固定——名前付き引数は個数ではなく「名前付き」を理由に止める（射影語 3 つで同じ規則・同じ文言＝2026-10-30 所見 2）
                this.positionalArity(e, 'labelOrdinal', 2, '（B, x）——B は値域を宣言した束縛・x はラベル値または点（ADR-54）');
                const bExpr = e.args[0].value;
                const who = bExpr.t === 'name' ? bExpr.name : bExpr.t === 'qualified' ? `${bExpr.ns}.${bExpr.name}` : '(式)';
                const bV = this.evalExpr(bExpr, env);
                const domain = this.labelDomainOf(bV, who);
                // 値域の重複は呼び出し時の静的エラー（判断 5）——宣言側は 1.0 で合法のまま（4 勤 4 休 cycle [On, On, …] は窓ラベルとして動く）
                const seen = new Set();
                for (const l of domain) {
                    if (seen.has(l)) {
                        this.err(`labelOrdinal: ${who} の値域に ${labelText(l)} が重複——序数が一意でない`
                            + '（宣言は合法のまま。位相の量〈サイクルの何日目〉は epochOrdinal の差で書く。ADR-54 判断 5）');
                    }
                    seen.add(l);
                }
                let x = this.evalExpr(e.args[1].value, env);
                if (isObj(x) && x.k === 'point')
                    x = this.applyValue(bV, [x], env, who); // 点形（判断 3）: B(d) の射影経路
                if (typeof x !== typeof domain[0]) {
                    this.err(`labelOrdinal: x の型（${this.typeName(x)}）が ${who} の値域の型（${this.typeName(domain[0])}）と`
                        + '不一致（==/!= と同じ規則——比較は同じ型どうし。§4.9・ADR-54 判断 2）');
                }
                const i = domain.indexOf(x);
                if (i < 0) {
                    this.err(`labelOrdinal: ${labelText(x)} は ${who} の値域の外`
                        + `（値域 ${domainText(domain)}。三項形の既定枝が黙って吸っていた形＝ADR-54 判断 2）`);
                }
                return i + 1; // 1 起点（判断 4。0 起点は添字 l[i]・epochOrdinal に温存）
            }
            // 窓所属の述語（仮称 coincides。ADR-38）: 点 d の属する w 窓の中に S の点が在るか——
            // 値式の有界存在量化。整列要求（同一 G）は課さない（区間所属＝ADR-36 判断 7 の免除系）
            if (name === 'coincides') {
                if (e.args.length !== 3)
                    this.err('coincides(S, w, d) は 3 引数（ADR-38）');
                // S: 軸位置と同一規則の準用（束縛名・修飾名・インライン式→有効点ストリーム）。
                // premise 名の読み替えは適用しない（標準導出は bizDay の名で書ける）
                const sV = this.evalExpr(e.args[0].value, env);
                if (isObj(sV) && sV.k === 'windows') {
                    this.err('coincides: S に窓語は置けない——原子点列への暗黙降格は恒真化の罠'
                        + '（点列を意図するなら month |> first を書く。ADR-38 判断 3）');
                }
                const S = this.toStream(sV);
                const wV = this.evalExpr(e.args[1].value, env);
                if (isObj(wV) && wV.k === 'cycle') {
                    this.err('coincides: w に cycle 名は立てられない——cycle は窓でなくラベル（ADR-21/38）');
                }
                const w = this.intervalsOf(wV, env);
                const d = this.point(this.evalExpr(e.args[2].value, env));
                // tz の静的検査（ADR-38 判断 5）: 幅・位相は不問（所属だから細分は許す）が、tz 名だけは
                // 日付座標系そのもの——クロス tz の黙った 1 日ずれを免除系の裏口から再開させない。
                // S の整列「なし」は検査不能（合法）——coincides は chronos 所属であり「同じ日付ラベル」ではない（F69）
                const wg = this.winGrainOf(wV);
                if (S.align && S.align.kind === 'civil' && S.align.tz
                    && wg && wg.kind === 'civil' && wg.tz && S.align.tz !== wg.tz) {
                    this.err(`coincides: S と w の tz 名が不一致（S="${S.align.tz}"・w="${wg.tz}"）`
                        + '——chronos 所属であり「同じ日付ラベル」の所属ではない（F69 の再錨の領分。ADR-38 判断 5）');
                }
                const wi = ivIndexOf(w, d);
                if (wi < 0)
                    this.outOrErr(d, this.winAnnOfV(wV), 'coincides: 点が窓の外');
                const win = w[wi];
                // (0) 窓列自身の覆域検査（F82）: 窓境界が未知なら証人の有無以前に範囲外
                this.winCovOrOut(win, this.winAnnOfV(wV), 'coincides');
                // 証人規則の三分岐（ADR-38 判断 4。基準は実効被覆域＝輸送済み註釈区間の補集合）:
                // (i) 窓内に非註釈区間の S の点（証人）→ 真（∃ は単調・註釈不要）。
                //     註釈区間内の点は証人にならない（everyDay \ holidays の退化尾部を確信に使わない）
                for (let i = ptUpperBound(S.pts, win.start - 1); i < S.pts.length && S.pts[i] < win.end; i++) {
                    if (annAt(S.ann, S.pts[i]).length === 0)
                        return true;
                }
                // (ii') 窓が覆域端で閉じた最終窓（終端未確定・ADR-37 改訂 6）なら、証人なしは偽と確定できない——真の窓は
                //       覆域端の先へ続き得る（閏月検出 `not coincides(chukiDay, lunarMonth, p)` が最終月で偽の閏月を出す形）。
                //       窓列自身の尾部註釈（覆域端に始まる）を運んで範囲外（読んだ窓を運び filter が逆像拡幅する）
                if (win.openEnd === true) {
                    const tail = this.winAnnOfV(wV).filter(a => a.from <= win.end && win.start < a.to);
                    if (tail.length > 0) {
                        const a = tail[0];
                        throw new OutOfCoverageSignal(`範囲外（out-of-coverage）: coincides の窓 [${this.rt.fmt(Math.max(win.start, -8.64e15))}, `
                            + `${this.rt.fmt(win.end)}) は覆域端で閉じた最終窓で終端が未確定——証人（非註釈区間の点）が無く偽と確定できない`
                            + `（${a.source} covering ${a.covering}${a.asof ? `, asof ${a.asof}` : ''}——判定は外部・ADR-37 改訂 6・ADR-38 判断 4）`, tail, win);
                    }
                }
                // (ii) 証人なし ∧ 窓 ∩ S の註釈区間 ≠ ∅ → 範囲外（読んだ窓を運び filter が逆像拡幅する＝F75）
                const overlap = S.ann.filter(a => a.from < win.end && win.start < a.to);
                if (overlap.length > 0) {
                    const a = overlap[0];
                    throw new OutOfCoverageSignal(`範囲外（out-of-coverage）: coincides の窓 [${this.rt.fmt(Math.max(win.start, -8.64e15))}, `
                        + `${this.rt.fmt(Math.min(win.end, 8.64e15))}) は ${a.source} の実効被覆域に掛かり、証人（非註釈区間の点）が無い`
                        + `（covering ${a.covering}${a.asof ? `, asof ${a.asof}` : ''}——判定は外部・ADR-38 判断 4）`, overlap, win);
                }
                return false; // (iii) 窓が完全に実効被覆域内 → 偽（覆域完全性に依存する側）
            }
            // 営業中の導出値述語（仮称 isOpen。ADR-41 判断 3）: t が bizOpen セッションの半開区間の
            // 和に入るか——実体相対（C の文化で解決する chronos 述語。読み手の tz に依存しないので
            // coincides と違い tz の静的検査は掛からない＝F89）。calendar: 非在圏では自由な束縛名
            if (name === 'isOpen' && env.members.has('calendar')) {
                if (this.isBoundName('isOpen', env)) {
                    this.err('calendar: の在圏では isOpen は言語予約の導出名——手動束縛は静的エラー（独自の述語は別名で。ADR-41）');
                }
                if (e.args.length !== 1 || e.args[0].name)
                    this.err('isOpen(t) は位置引数 1 個（ADR-41）');
                return this.isOpenAt(this.point(this.evalExpr(e.args[0].value, env)), env);
            }
            if (name === 'not')
                return !this.bool(this.evalExpr(e.args[0].value, env));
            // 引数付き束縛（糖衣・値関数）: 呼び出し時の在圏 premise で遅延解決（§4.8）
            const local = this.lookupLocal(name, env);
            if (local === undefined) {
                const binding = this.lookupBinding(name, env);
                if (binding && binding.decl.params.length > 0) {
                    const locals = this.bindParams(binding.decl.params, e.args, env, name);
                    // 標準糖衣 at／since／before の名指し検査＝段の形（applyStage）と同じ 1 か所。呼び出し形 at(…)(s) は段の検査を素通りしていた（2026-10-29 所見 9）
                    const std = this.checkStdlibSugarArgs(name, binding.decl, locals);
                    // 引数付き束縛の右辺も呼び出し側 locals 鎖を遮断（ADR-53 判断 3 の完遂＝還流第 17 便 §1:
                    // この経路だけ漏れて「T(x) = dayNo(d)」が使用箇所の変数名に依存していた。実引数は遮断前の
                    // env で評価済み——値渡しの意味は不変）
                    const base = { ...(binding.premise ? { ...env, premise: binding.premise } : env),
                        locals: null, parent: null };
                    const prevSevered = this.severedLocalsEnv;
                    this.severedLocalsEnv = this.severedLocalsEnv ?? env; // 最外の遮断点を保持
                    try {
                        const v = this.evalExpr(binding.decl.rhs, childEnv(base, locals));
                        // stdlib の at(Thh:mm) が返す変換（s => …）に出自を付ける＝窓付き入力への適用を applyValue で止める（所見 9・段の形と同じ検査）
                        return std === 'at' && isObj(v) && v.k === 'lambda' ? { ...v, stdAt: true } : v;
                    }
                    finally {
                        this.severedLocalsEnv = prevSevered;
                    }
                }
            }
        }
        const callee = this.evalExpr(e.callee, env);
        // 束縛名を診断用に随伴（窓束縛のインスタンス参照・射影のエラーメッセージ。ADR-42）
        const calleeName = e.callee.t === 'name' ? e.callee.name
            : e.callee.t === 'qualified' ? `${e.callee.ns}.${e.callee.name}` : undefined;
        return this.applyValue(callee, e.args.map(a => this.evalExpr(a.value, env)), env, calleeName);
    }
    lookupLocal(name, env) {
        for (let e = env; e; e = e.parent) {
            if (e.locals?.has(name))
                return e.locals.get(name);
        }
        return undefined;
    }
    lookupBinding(name, env) {
        if (env.premise) {
            const d = env.premise.findDef(name);
            if (d)
                return { decl: d, premise: env.premise };
        }
        const cs = this.calendarSystemOf(env);
        if (cs) {
            const d = cs.findDef(name);
            if (d)
                return { decl: d, premise: cs };
        }
        const t = this.rt.topBindings.get(name);
        if (t)
            return { decl: t, premise: null };
        return null;
    }
    bindParams(params, args, env, name) {
        const locals = new Map();
        const positional = args.filter(a => !a.name);
        let pi = 0;
        for (const p of params) {
            const arg = p.key !== undefined
                ? args.find(a => a.name === p.key) ?? this.err(`${name}: 名前付き引数 ${p.key}: が必要`)
                : positional[pi++] ?? this.err(`${name}: 引数が不足`);
            locals.set(p.name, this.evalExpr(arg.value, env));
        }
        // 未知の名前付き引数・余剰の位置引数を黙って捨てない（ADR-39——タイポの検査面）
        const keys = new Set(params.filter(p => p.key !== undefined).map(p => p.key));
        for (const a of args) {
            if (a.name && !keys.has(a.name))
                this.err(`${name}: 未知の名前付き引数 ${a.name}:（黙って捨てない——ADR-39）`);
        }
        if (pi < positional.length)
            this.err(`${name}: 引数が多すぎる（位置引数 ${positional.length} 個・仮引数 ${pi} 個）`);
        return locals;
    }
    /** 値の適用: ラムダ・cycle（点→ラベル）・ラベル付きテーブル（点→ラベル。ADR-30 束縛名射影）・
     *  label: 付与式つきの窓（点→ラベル。§4.9・ADR-34 束縛名射影）。
     *  窓束縛は引数の型で dispatch（ADR-42 判断 4: 点→射影・値→窓インスタンス参照＝逆像。
     *  判定時点は糖衣展開後・実引数束縛後＝実引数の評価値の型） */
    applyValue(callee, args, env, calleeName) {
        if (isObj(callee)) {
            if (callee.k === 'lambda') {
                // stdlib の at(Thh:mm)(s) の呼び出し形: 段の形（… |> at(Thh:mm)）と同じく窓付き入力は取らない（所見 9）
                if (callee.stdAt && args.length === 1 && isObj(args[0]) && args[0].k === 'stream' && args[0].wins.length > 0)
                    this.atWindowedErr();
                // 糖衣定義の再帰適用の検出（§4.8「展開＝有限の機械的差し込み」・F110）: 本体評価中に
                // 同じ本体の適用が再入したら静的エラー（自己再帰も相互再帰もここで止まる）
                if (this.applyingBodies.has(callee.body)) {
                    const path = [...this.applyingBodies.values(), calleeName ?? '(無名ラムダ)'].join(' → ');
                    this.err(`糖衣定義の循環参照は静的エラー: ${path}——糖衣の展開は有限（再帰は書けない。§4.8 の依存解析）`);
                }
                this.applyingBodies.set(callee.body, calleeName ?? '(無名ラムダ)');
                try {
                    // 仮引数と実引数の個数が違うと undefined が黙って束縛されていた（F132）
                    if (args.length !== callee.params.length) {
                        this.err(`引数の個数が違う: ${calleeName ?? '(無名ラムダ)'} は仮引数 ${callee.params.length} 個（${args.length} 個渡された）`);
                    }
                    const locals = new Map();
                    callee.params.forEach((p, i) => locals.set(p, args[i]));
                    // stdlib の at／since／before を修飾参照で適用した形も evalCall と同じ名指し検査（2026-10-30 所見 3）
                    const std = callee.std ? this.checkStdlibSugarArgs(callee.std.name, callee.std.decl, locals) : undefined;
                    const v = this.evalExpr(callee.body, childEnv(callee.env, locals));
                    return std === 'at' && isObj(v) && v.k === 'lambda' ? { ...v, stdAt: true } : v;
                }
                finally {
                    this.applyingBodies.delete(callee.body);
                }
            }
            if (callee.k === 'cycle') {
                if (isValueV(args[0])) { // ADR-42 判断 5/7 (b): 値引数は窓束縛のみ
                    this.err('インスタンス参照（値引数適用）は窓束縛のみ——cycle は台の点列を filter で書く'
                        + '（everyDay |> filter(d => weekday(d) == Mon)。ADR-42 判断 5/7 (b)）');
                }
                this.checkTzMembership(this.predicateAlign, callee.grain, 'cycle 射影', true); // ADR-40（weekday 等）
                const ms = this.point(args[0]);
                const idx = ivIndexOf(callee.iv, ms);
                if (idx < 0)
                    this.horizonOrErr(ms, 'cycle: 点が対象窓の外', calleeName); // 地平線の先は横に落とす（F161）・覆域内の外は硬エラー
                const L = callee.labels.length;
                return callee.labels[(((idx - callee.anchor) % L) + L) % L];
            }
            if (callee.k === 'table') {
                if (isValueV(args[0])) { // ADR-42 判断 5/7 (b): 値引数は窓束縛のみ
                    this.err('インスタンス参照（値引数適用）は窓束縛のみ——テーブルは台の点列を filter で書く'
                        + '（sekki |> filter(s => sekki(s) == 立春)。ADR-42 判断 5/7 (b)）');
                }
                if (!callee.labels)
                    this.err('ラベル列（labels:）のないテーブルは射影できない');
                this.registerCoverage(callee.src ?? '(無名テーブル)', callee.covDesc, callee.covIv, callee.concluded, callee.asof, callee.domain);
                const ms = this.point(args[0]);
                const i = ptIndexOf(callee.pts, ms);
                if (i < 0)
                    this.outOrErr(ms, this.tableAnn(callee), 'テーブル射影: 点が列にない');
                return callee.labels[i];
            }
            if (callee.k === 'windows') {
                const who = `窓束縛 ${calleeName ?? callee.name ?? '(無名)'}`;
                if (isValueV(args[0])) { // 値引数＝窓インスタンス参照（ADR-42 判断 4）
                    if (!callee.labelFn) {
                        this.err(`${who} にラベル源（label:/labels:）がない——インスタンス参照には label: を`
                            + '付けるか、値関数の filter（everyDay |> filter(d => isoYearNo(d) == 2026) 級）で'
                            + '書く（ADR-42 判断 7 (a)）');
                    }
                    return this.windowInstance(who, { fn: callee.labelFn }, callee.iv, callee.units, callee.grain ?? null, [], [], true, args[0], env);
                }
                if (callee.labelFn) {
                    this.checkArgIsPoint(args[0], who); // ADR-42 判断 7 (e)
                    this.checkTzMembership(this.predicateAlign, callee.grain, 'label 射影', true); // ADR-40
                    return this.projectLabel(callee.labelFn, callee.iv, [], args[0], env);
                }
            }
            if (callee.k === 'stream' && callee.wins.length > 0) {
                const top = callee.wins[callee.wins.length - 1];
                const who = `窓束縛 ${calleeName ?? top.name ?? '(無名)'}`;
                if (isValueV(args[0])) { // 値引数＝窓インスタンス参照（ADR-42 判断 4。segmentBy 由来の表現）
                    if (!top.labelFn && !top.labels && !top.labelsCycle) {
                        this.err(`${who} にラベル源（label:/labels:）がない——インスタンス参照には label: を`
                            + '付けるか、値関数の filter（everyDay |> filter(d => isoYearNo(d) == 2026) 級）で'
                            + '書く（ADR-42 判断 7 (a)）');
                    }
                    return this.windowInstance(who, { fn: top.labelFn, labels: top.labels, labelsCycle: top.labelsCycle }, top.iv, callee.pts, callee.align, top.ann, callee.ann, callee.endless, args[0], env);
                }
                if (top.labelFn || top.labels || top.labelsCycle) {
                    this.checkArgIsPoint(args[0], who); // ADR-42 判断 7 (e)
                    this.checkTzMembership(this.predicateAlign, top.grain, 'ラベル射影', true); // ADR-40
                }
                if (top.labelFn)
                    return this.projectLabel(top.labelFn, top.iv, top.ann, args[0], env);
                // 窓列への並行ラベル列の束縛名射影（ADR-39）: 名前(d) ≡ labels[窓列序数(d の属する窓)]。
                // 読みは区間所属——空窓のラベルもマーカー点等の窓区間内の任意の点から読める
                if (top.labels || top.labelsCycle) {
                    const ms = this.point(args[0]);
                    const idx = ivIndexOf(top.iv, ms);
                    if (idx < 0)
                        this.outOrErr(ms, top.ann, 'ラベル射影: 点が窓の外');
                    this.winCovOrOut(top.iv[idx], top.ann, 'ラベル射影');
                    if (top.labelsCycle) { // 周期ラベル（ADR-47）: list[(i − i0) mod N]・負も法で正規化（F65 規約）
                        const { list, i0 } = top.labelsCycle;
                        const N = list.length;
                        return list[(((idx - i0) % N) + N) % N];
                    }
                    if (idx >= top.labels.length)
                        this.err('ラベル射影: 窓列序数がラベル列を越えた（内部整合）');
                    return top.labels[idx];
                }
            }
            if (callee.k === 'stream' && isValueV(args[0])) { // ADR-42 判断 7 (b): 点列束縛
                this.err('インスタンス参照（値引数適用）は窓束縛のみ——点列束縛は filter で書く'
                    + '（S |> filter(d => …)。ADR-42 判断 7 (b)）');
            }
        }
        // 公開語と同名の top-level 束縛は在圏 premise の公開語に隠れる（名前解決の順＝在圏 premise → calendar-system → top-level。
        // 90-open 3-17）——「day = day cycle […]」の day(d) がここに落ちる。影の規則は未規定のまま、診断に誘導だけ添える（1.1.0・言語不変）
        const shadowed = calleeName !== undefined && this.rt.topBindings.has(calleeName)
            && !!(env.premise?.findDef(calleeName) ?? this.calendarSystemOf(env)?.findDef(calleeName));
        this.err(`適用できない値: ${kindOf(callee)}` + (shadowed
            ? `（${calleeName} は在圏 premise の公開語で、同名の利用側 top-level 束縛は隠れる＝束縛を別の名に改名する。§3.4・90-open 3-17）` : ''));
    }
    /** 窓束縛への引数の型域（ADR-42 判断 7 (e)）: 点（射影）か値（インスタンス参照）のみ */
    checkArgIsPoint(arg, who) {
        if (!isObj(arg) || arg.k !== 'point') {
            this.err(`${who}: 引数は点（射影）か値（インスタンス参照）——ストリーム等は置けない`
                + `（窓所属は within/coincides で。ADR-42 判断 7 (e)）: ${kindOf(arg)}`);
        }
    }
    /** 窓インスタンス参照（ADR-42 判断 2）: W(v) ≡ W の要素点列 |> filter(d => W(d) == v)。
     *  要素点列＝W の定義が窓に束ねた入力点列のうち W の窓に属する点（grid/span/split 連鎖では
     *  原子グリッドの目盛りと同値・segmentBy では入力ストリームの点＝F93 の修正）。
     *  出力の註釈区間＝窓列の実効被覆域の補集合（判断 3 の輸送行＝F94・segmentBy 行の継承）。
     *  ラベルは窓ごとに一定（付与式は窓先頭点で評価＝ADR-34 の構造保証）なので窓単位で評価する
     *  （外延等価の最適化——ADR-42 帰結）。ラベル一意でなければ全マッチの和・ゼロマッチは空（ADR-15） */
    windowInstance(who, src, iv, inputPts, align, winAnn, baseAnn, endless, v, env) {
        // (f) 自束縛への値引数適用の締め（ADR-34 改訂）: 逆像は定義上ラベル射影を内包する——
        // 「射影を呼ぶ形」だけの検査は W(v) 経由の無限再帰を見逃す（相互参照も labelStack が捕まえる）
        if (src.fn && this.labelStack.has(src.fn)) {
            this.err('label: 付与式は定義中の束縛名（自己または相互）への値引数適用（インスタンス参照）を'
                + '呼べない——逆像は射影を内包する（ADR-34 改訂・ADR-42 判断 7 (f)）');
        }
        // labels: リテラル＝値域が静的に列挙できる束縛: 型域 (c) と域外 (g) を先に検査（ADR-42 判断 7。
        // cycle 形〈ADR-47〉のリストも静的な全値域として同じ検査に乗る）
        const domain = src.labels ?? src.labelsCycle?.list;
        if (domain) {
            if (typeof domain[0] !== typeof v) {
                this.err(`${who}: 値引数の型（${typeof v}）がラベル値の型域（${typeof domain[0]}）と`
                    + '不一致（ADR-42 判断 7 (c)）');
            }
            if (!domain.includes(v)) {
                this.err(`${who}(${typeof v === 'string' ? `"${v}"` : v}): ラベル値域（labels: リテラル）の外`
                    + '——域外の値引数は静的エラー（タイポが「註釈なしの空」で流れるのを封じる。'
                    + 'ADR-42 判断 7 (g)。計算ラベル〈label: 式〉は列挙不能なので該当なし＝空）');
            }
        }
        // 要素点列（判断 2）: 窓列・点列ともソート済み＝スイープで窓所属だけ拾う
        const elemPts = [];
        let wi = 0;
        for (const p of ptPlain(inputPts)) { // 窓所属の掃引＝全列挙（算術点列は門で止まる）
            while (wi < iv.length && p >= iv[wi].end)
                wi++;
            if (wi >= iv.length)
                break;
            if (p >= iv[wi].start)
                elemPts.push(p);
        }
        // 輸送行（判断 3・F94）: マーカー覆域の外では要素点そのものが無く filter が一度も走らない——
        // 窓列の実効被覆域の補集合をここで湧かせないと F61 と同型の黙った退化になる
        const elem = { k: 'stream', pts: elemPts, wins: [], align,
            ann: annUnion(baseAnn, winAnn), endless };
        // 覆域外に張られた窓（境界未知＝F82 の第 5 の窓リーダーサイト）はラベル評価が範囲外シグナルを
        // 投げ、filter 共通経路が「落として註釈」＋窓の逆像への拡幅（F75）で輸送する。
        // 窓単位のメモはシグナルも保存（点ごとの再投げで輸送は filter と共有・評価は窓 1 回）
        const memo = new Map();
        const labelAt = (i) => {
            const m = memo.get(i);
            if (m) {
                if (m.sig)
                    throw m.sig;
                return m.label;
            }
            try {
                let label;
                if (src.fn) {
                    label = this.projectLabel(src.fn, iv, winAnn, { k: 'point', ms: iv[i].start }, env);
                }
                else if (src.labelsCycle) { // 周期ラベル（ADR-47）
                    this.winCovOrOut(iv[i], winAnn, 'インスタンス参照');
                    const { list, i0 } = src.labelsCycle;
                    const N = list.length;
                    label = list[(((i - i0) % N) + N) % N];
                }
                else {
                    this.winCovOrOut(iv[i], winAnn, 'インスタンス参照');
                    if (i >= src.labels.length)
                        this.err('インスタンス参照: 窓列序数がラベル列を越えた（内部整合）');
                    label = src.labels[i];
                }
                memo.set(i, { label });
                return label;
            }
            catch (e) {
                if (e instanceof OutOfCoverageSignal)
                    memo.set(i, { sig: e });
                throw e;
            }
        };
        let typeChecked = !!domain;
        return this.filterByPredicate(elem, ms => {
            const i = ivIndexOf(iv, ms);
            if (i < 0)
                return false; // 要素点列は窓所属で作るので来ない（防御）
            const label = labelAt(i);
            if (!typeChecked) { // (c) 計算ラベルの型域は最初の窓の値で検査（ADR-34 判断 3 の等質前提）
                if (typeof label !== typeof v) {
                    this.err(`${who}: 値引数の型（${typeof v}）がラベル値の型域（${typeof label}）と`
                        + '不一致（ADR-42 判断 7 (c)）');
                }
                typeChecked = true;
            }
            return label === v;
        });
    }
    /** 述語 filter の共通経路（ADR-37 判断 4/6・F75）: 述語が範囲外参照を要求した点は落とし、
     *  依存の註釈区間（窓越し参照は読んだ窓の逆像へ拡幅）を出力へ輸送する。filter 段と
     *  窓インスタンス参照（ADR-42 判断 3）が共有する。
     *  predicateAlign＝述語に流れる点の整列（免除系 tz 検査の評価時近似の文脈。ADR-40） */
    filterByPredicate(stream, test) {
        const kept = [];
        let ann = stream.ann;
        const prevAlign = this.predicateAlign;
        this.predicateAlign = stream.align;
        try {
            for (const p of ptPlain(stream.pts)) { // 述語は点ごと＝全列挙（算術点列は門で止まる＝従来の strideBy の構築時と同じ診断）
                try {
                    if (test(p))
                        kept.push(p);
                }
                catch (err) {
                    if (err instanceof OutOfCoverageSignal) {
                        let extra = err.entries;
                        if (err.window) {
                            const w = err.window;
                            extra = [...extra, ...err.entries.map(a => ({ ...a, from: w.start, to: w.end }))];
                        }
                        ann = annUnion(ann, extra);
                    }
                    else if (err instanceof HorizonClipSignal && err.ms === p) {
                        // 地平線の先の点（F144 で残した市民日・テーブル由来の点）を述語が参照できない＝その点を落として警告（判断 8）。
                        // 失敗点が流れてきた点そのものでないとき（述語の中の定数の参照）は落とす点が無い＝明示エラーのまま
                        this.rt.warnings.push(`horizon-clip: filter ${this.rt.fmt(p)}`
                            + `（${err.op} は計算範囲 to+400日 の実体化地平線の先の点を参照できない——言語の地平線ではない。ADR-37 判断 8）`);
                    }
                    else
                        throw err;
                }
            }
        }
        finally {
            this.predicateAlign = prevAlign;
        }
        return { ...stream, pts: kept, ann };
    }
    /** label: 射影（§4.9・ADR-34）: 名前(d) ≡ 付与式(d の属する窓の先頭点)。評価は射影時・遅延（I7） */
    projectLabel(fn, iv, depAnn, arg, env) {
        if (this.labelStack.has(fn)) {
            this.err('label: 付与式は定義中の束縛名（自己または相互）のラベル射影を呼べない（隣接窓参照の裏面・I7）');
        }
        const idx = ivIndexOf(iv, this.point(arg));
        if (idx < 0)
            this.outOrErr(this.point(arg), depAnn, 'label 射影: 点が窓の外');
        this.winCovOrOut(iv[idx], depAnn, 'label 射影');
        this.labelStack.add(fn);
        try {
            const v = this.applyValue(fn, [{ k: 'point', ms: iv[idx].start }], env);
            // ラベル値の型域は値型（数値・論理・列挙名・文字列。ADR-34 判断 3）——点・窓・ストリーム等は不可
            if (typeof v !== 'number' && typeof v !== 'string' && typeof v !== 'boolean') {
                this.err(`label: 付与式の値は値型（ADR-34）: ${kindOf(v)}`);
            }
            return v;
        }
        finally {
            this.labelStack.delete(fn);
        }
    }
    // ---------- premise 層: 窓生成語（§3.6） ----------
    /** gen 語ごとの既知 named-arg（ADR-39: 未知の名前付き引数を黙って捨てない）。
     *  cycle の label: は既知に含め、genLabelFn の専用エラー（ADR-34）に委ねる */
    static GEN_NAMED = {
        grid: new Set(['anchor', 'label']),
        span: new Set(['phase', 'label']),
        split: new Set(['by', 'label']),
        cycle: new Set(['anchor', 'label']),
    };
    evalGen(e, env) {
        for (const key of Object.keys(e.named)) {
            if (!Evaluator.GEN_NAMED[e.word].has(key)) {
                this.err(`${e.word}: 未知の名前付き引数 ${key}:（黙って捨てない——ADR-39。`
                    + `窓のデータラベルは segmentBy の labels:・周期ラベルは窓束縛 cycle か labels: cycle〈ADR-47〉）`);
            }
        }
        const labelFn = this.genLabelFn(e, env); // label: 付与式（§4.9・ADR-34）。cycle は対象外
        const operand = this.evalExpr(e.operand, env);
        switch (e.word) {
            case 'grid': {
                if (kindOf(operand) !== 'chronos')
                    this.err('grid は chronos だけが受け取る（ADR-29）');
                const w = this.evalExpr(e.arg, env);
                if (!isObj(w) || w.k !== 'width')
                    this.err('grid は幅リテラルを取る');
                // 0 幅は実体化が前進せず停止しなかった（F130＝strideBy の F112 と同型。境界チェックリスト二巡目 2026-09-30）
                if ((w.w.kind === 'civil' ? w.w.days : w.w.ms) <= 0) {
                    this.err('grid: 幅は正の量（0 幅は前進しない＝無限ループ。1d・1h のような正の幅を書く。ADR-38 判断 12）');
                }
                const mod = (a, b) => ((a % b) + b) % b;
                if (w.w.kind === 'civil') {
                    // 市民時幅（ADR-31/33）: 位相は在圏 tz の市民日の開始瞬間——DST 切替日は 23/25 時間
                    //（1d は市民日であって 86400s ではない＝ADR-11/12 の幅規約）。anchor: で位相・日内オフセット上書き
                    const tz = this.tzObjOf(env);
                    const days = tz.dayStarts(this.rt.computeEnd + (w.w.days + 2) * DAY_MS);
                    const stepDays = w.w.days;
                    let phase = 0; // 紀元（在圏 tz の 1970-01-01 の市民日）からの日序数 mod 幅
                    let off = 0; // 日内オフセット（壁時計）
                    if (e.named.anchor) {
                        const anchor = this.point(this.evalExpr(e.named.anchor, env));
                        const aDay = tz.floorToDay(anchor);
                        // 日内オフセットは壁時計ラベル読み（経過 ms ではない・ADR-31 改訂 2＝F87 の修正）:
                        // anchor が DST 切替日でも全目盛りが anchor の壁時計時刻を通り、同じ壁時計 anchor の
                        // 2 本が同一 G になる。市民日の開始点は日整列（真夜中遷移 tz の 01:00 開始も off 0）
                        off = anchor === aDay ? 0 : tz.timeOfDayLabel(anchor);
                        phase = mod(tz.dayIndex(aDay), stepDays);
                    }
                    const iv = [];
                    for (let i = phase; i + stepDays < days.length; i += stepDays) {
                        const s = off === 0 ? days[i] : tz.atTimeOfDay(days[i], off);
                        if (s >= this.rt.computeEnd)
                            break;
                        iv.push({ start: s, end: off === 0 ? days[i + stepDays] : tz.atTimeOfDay(days[i + stepDays], off) });
                    }
                    const grain = { kind: 'civil', step: stepDays, phase, off, tz: this.tzNameOf(env) };
                    return { k: 'windows', iv, units: iv.map(x => x.start), labelFn, grain };
                }
                // 経過時間幅: 既定位相は在圏 tz の紀元（epoch: 上書きは未対応＝ADR-31）・anchor: で上書き
                const step = w.w.ms;
                const tzEpoch = this.tzObjOf(env).civilDayStart(1970, 1, 1);
                let t0 = tzEpoch;
                if (e.named.anchor) {
                    const anchor = this.point(this.evalExpr(e.named.anchor, env));
                    const k = Math.ceil((tzEpoch - anchor) / step);
                    t0 = anchor + k * step; // 紀元以後で最初の位相点（それ以前は参照実装の評価範囲外）
                }
                // 窓列は実体化しない（90-open 3-19 の根本・1.1.0）: 紀元 t0 からの算術で引く配列もどき＝添字の意味は従来と同一。
                // 全列挙が要る操作（窓列を点列に読む・split・span の全窓）だけ上限（2^24）で止める（F137・F147）。units も窓の上限＝点列に
                // 読んだ先でも窓が付いて回る（2^24〜2^27 の点列は選択子で崩れていた。2026-10-29 所見 7）
                const n = Math.max(0, Math.ceil((this.rt.computeEnd - t0) / step));
                const L = this.rt.limits.gridWindows; // 既定 2^24（RunOptions.limits で下げられる・1.1.1）
                const a = { t0, step, n, limit: L, tooMany: k => this.tooManyPoints('grid', k, L) };
                const iv = lazyArray(a, i => ({ start: t0 + i * step, end: t0 + (i + 1) * step }));
                const units = lazyArray(a, i => t0 + i * step);
                const grain = { kind: 'elapsed', step, phase: mod(t0, step), off: 0, tz: '' };
                return { k: 'windows', iv, units, labelFn, grain };
            }
            case 'span': {
                const units = this.windowsOf(operand);
                const ua = arithOf(units.iv);
                if (ua && ua.n > this.rt.limits.gridWindows)
                    this.tooManyPoints('span', ua.n, this.rt.limits.gridWindows); // 全窓を回す＝列挙の上限
                const f = this.evalExpr(e.arg, env);
                const phase = e.named.phase ? this.num(this.evalExpr(e.named.phase, env)) : 0;
                if (!Number.isInteger(phase) || phase < 0)
                    this.err(`span: phase は 0 以上の整数（${phase} は不可。負位相は周期を法として正規化して書く。F65／F129）`);
                const iv = [];
                // phase > 0 のとき、紀元前に始まる窓の切れ端を先頭に張る。I5 では窓は全域を覆うが、
                // 有界実体化（紀元起点）は頭の単位 phase 個を覆えず、ordinalIn が「枠窓の外」を誤報していた
                if (phase > 0 && units.iv.length > 0) {
                    const cut = Math.min(phase, units.iv.length);
                    iv.push({ start: units.iv[0].start, end: units.iv[cut - 1].end });
                }
                let idx = phase, n = 0;
                while (idx < units.iv.length) {
                    const k = this.num(this.applyValue(f, [n], env));
                    if (!Number.isInteger(k) || k < 1)
                        this.err(`span: 個数は 1 以上の整数（${k} は不可）`); // 非整数は統治外エラーだった（F127）
                    const last = Math.min(idx + k, units.iv.length) - 1;
                    iv.push({ start: units.iv[idx].start, end: units.iv[last].end });
                    idx += k;
                    n++;
                }
                return { k: 'windows', iv, units: units.units, labelFn, grain: units.grain };
            }
            case 'split': {
                const parent = this.splitWindowsOf(operand, '親');
                const g = this.evalExpr(e.arg, env);
                const byName = e.named.by;
                if (!byName)
                    this.err('split は by: で幅の単位を明示する（§3.6）');
                const u = this.splitWindowsOf(this.evalExpr(byName, env), 'by:');
                // 境界整合検査（ADR-48 新設）: 親窓の両端が u の窓境界に一致すること（per-instance・
                // 実体化の端は免除）。ADR-36 の G 同一検査は本件を覆わない（暦年×isoWeek はどちらも
                // day グリッドで通ってしまう）——非整列（暦年×週など）はここで弾く
                // by: が算術グリッドなら境界・親窓内の単位数・最初の単位の添字はすべて算術（O(1)）——Proxy 越しの全走査は main の
                // 10 倍の CPU で、完走していたプログラムが完走しなくなっていた（2026-10-29 所見 3）
                const ua = arithOf(u.iv);
                const uBounds = ua ? null : new Set();
                if (uBounds)
                    for (const x of u.iv) {
                        uBounds.add(x.start);
                        uBounds.add(x.end);
                    }
                const isBound = (x) => ua ? x >= ua.t0 && x <= arithEnd(ua) && (x - ua.t0) % ua.step === 0 : uBounds.has(x);
                const iv = [];
                parent.iv.forEach((p, y) => {
                    if (p.start > this.rt.epoch && p.end < this.rt.computeEnd
                        && (!isBound(p.start) || !isBound(p.end))) {
                        this.err(`split: 親窓の境界（${this.rt.fmt(p.start)}..${this.rt.fmt(p.end)}）が by: 単位の`
                            + '窓境界に一致しない——非整列の親×単位（暦年×週など）は分割できない（ADR-48）');
                    }
                    const widths = this.applyValue(g, [y], env);
                    if (!Array.isArray(widths))
                        this.err('split の g は幅リストを返す');
                    // 親窓内の単位窓を幅リストで割る。幅総和＝親は I5 で検査
                    // 親窓内の単位窓＝start >= p.start かつ end <= p.end（「含まれる」。countIvIn の「交差」とは違う）
                    let ui, inParent;
                    if (ua) {
                        const lo = arithLowerBound(ua, p.start);
                        ui = lo < ua.n ? lo : -1;
                        inParent = Math.max(0, Math.min(ua.n, Math.floor((p.end - ua.t0) / ua.step)) - lo);
                    }
                    else {
                        ui = u.iv.findIndex(x => x.start >= p.start);
                        inParent = u.iv.filter(x => x.start >= p.start && x.end <= p.end).length;
                    }
                    const endIdx = ui + inParent - 1; // 親窓内の最後の単位
                    for (const w of widths) { // 0・負・非整数の幅は統治外エラーだった（F128）
                        const wn = this.num(w);
                        if (!Number.isInteger(wn) || wn < 1)
                            this.err(`split: 幅は 1 以上の整数（${wn} は不可）`);
                    }
                    const total = widths.reduce((s, w) => s + this.num(w), 0);
                    // 実体化の両端に接する親窓は切れ端でありうる（span の頭の切れ端・末尾の打ち切り）ため検査しない。
                    // 強度はエラー（ADR-48 裁定＝「黙って 53 週目を落とさない」を警告でなくエラーで保証）
                    if (total !== inParent && p.start > this.rt.epoch && p.end < this.rt.computeEnd) {
                        this.err(`I5: split の幅総和 ${total} ≠ 親窓内の単位数 ${inParent}`
                            + `（親窓 ${this.rt.fmt(p.start)}..${this.rt.fmt(p.end)}。可変長の親は g が親序数で`
                            + '分岐するか segmentBy 正準形へ。ADR-48）');
                    }
                    for (const w of widths) {
                        const k = this.num(w);
                        if (ui + k - 1 > endIdx)
                            break; // 幅ぶんの単位が親窓内にない（実体化の端）
                        iv.push({ start: u.iv[ui].start, end: u.iv[ui + k - 1].end });
                        ui += k;
                    }
                    // 実体化の端（切れ端の親窓）では残りの単位にも切れ端窓を張る（I5: 全域を覆う）
                    if (ui <= endIdx)
                        iv.push({ start: u.iv[ui].start, end: u.iv[endIdx].end });
                });
                return { k: 'windows', iv, units: parent.units, labelFn, grain: parent.grain };
            }
            case 'cycle': {
                const target = this.windowsOf(operand);
                const labelsV = this.evalExpr(e.arg, env);
                if (!Array.isArray(labelsV))
                    this.err('cycle はラベルのリストを取る');
                const labels = labelsV.map(l => typeof l === 'string' ? l : this.err('cycle のラベルは名前'));
                if (labels.length === 0)
                    this.err('cycle: ラベル列が空（1 つ以上のラベルを並べる。§3.6）'); // 空は黙って通っていた（F135）
                const anchorE = e.named.anchor ?? this.err('cycle は anchor: が必要（§3.6）');
                const anchor = ivIndexOf(target.iv, this.point(this.evalExpr(anchorE, env)));
                if (anchor < 0)
                    this.err('cycle: anchor が対象窓の外');
                return { k: 'cycle', iv: target.iv, labels, anchor, grain: target.grain };
            }
        }
    }
    /** segmentBy の labels: リストの評価（ADR-39）: リテラルまたはリスト束縛名。
     *  ラベル値の型域は ADR-34 判断 3 と同一（スカラー値・等質・空リスト不可） */
    windowLabelList(e, env) {
        const v = this.evalExpr(e, env);
        if (!Array.isArray(v)) {
            this.err(`segmentBy(labels:): リスト（リテラルまたはリスト束縛名）を取る: ${kindOf(v)}（ADR-39）`);
        }
        if (v.length === 0)
            this.err('segmentBy(labels:): 空リストは不可（ADR-39）');
        const out = [];
        for (const x of v) {
            if (typeof x !== 'number' && typeof x !== 'string' && typeof x !== 'boolean') {
                this.err(`segmentBy(labels:): ラベル値は値型（数値・論理・列挙名・文字列。ADR-34 判断 3）: ${kindOf(x)}`);
            }
            out.push(x);
        }
        if (!out.every(x => typeof x === typeof out[0])) {
            this.err('segmentBy(labels:): ラベル列は等質（同一の値型。ADR-34 判断 3）');
        }
        return out;
    }
    /** gen-expr の label: 付与式（§4.9・ADR-34）。ラムダ値を評価時の環境ごと閉包として保持し、
     *  評価は射影時まで遅延する（I7。premise 相対の遅延解決＝ADR-17 はラムダの env が担う） */
    genLabelFn(e, env) {
        const labelE = e.named.label;
        if (labelE === undefined)
            return undefined;
        if (e.word === 'cycle')
            this.err('cycle は label: を取らない（ラベル列は cycle 自身が持つ。ADR-34）');
        return this.labelLambda(labelE, env);
    }
    labelLambda(labelE, env) {
        const v = this.evalExpr(labelE, env);
        if (!isObj(v) || v.k !== 'lambda')
            this.err(`label: はラムダ（付与式）を取る: ${kindOf(v)}（§4.9）`);
        return v;
    }
    // ---------- 本体層: core 段（§4） ----------
    /** core 段ごとの既知 named-arg（ADR-39: 未知の名前付き引数を黙って捨てない——タイポの検査面） */
    static STAGE_NAMED = {
        within: new Set([]),
        segmentBy: new Set(['edges', 'empties', 'label', 'labels']),
        first: new Set(['of']), nth: new Set(['of']), last: new Set(['of']),
        filter: new Set(['on']),
        roll: new Set(['on']),
        shift: new Set(['unit']),
        snapTo: new Set([]),
        rebase: new Set(['to']),
        stride: new Set(['from']),
        strideBy: new Set(['from']),
        take: new Set(['from']),
        takeLast: new Set(['until']),
    };
    /** pipe 式の評価。onStage を渡すと先頭と各段の後のストリームを受け取れる（explain の軽量形＝1.0 追補 23。
     *  評価そのものは不変——記録は本体式の段だけで、束縛・糖衣の内側の段は展開先の意味どおり黙って流れる） */
    evalPipe(e, env, onStage) {
        const v = this.evalExpr(e.head, env);
        let s;
        let rest = e.stages;
        // everyInstant は連続基底の全点＝実体化できないので strideBy が直接受ける（§4.2）
        if (isObj(v) && v.k === 'instant') {
            if (e.stages[0]?.name !== 'strideBy') {
                this.err('everyInstant は strideBy を直後に要する（参照実装の制限）');
            }
            const empty = { k: 'stream', pts: [], wins: [], align: null, ann: [], endless: true };
            onStage?.(exprLabel(e.head), empty);
            s = this.applyStage(empty, e.stages[0], env);
            onStage?.(stageLabel(e.stages[0]), s);
            rest = e.stages.slice(1);
        }
        else {
            s = this.toStream(v, e.head.t === 'name' ? e.head.name : undefined);
            onStage?.(exprLabel(e.head), s);
        }
        for (const st of rest) {
            s = this.applyStage(s, st, env);
            onStage?.(stageLabel(st), s);
        }
        return s;
    }
    /** explain の 1 段の記録（評価範囲 [from, to) で数える） */
    traceStage(label, s) {
        const lo = this.rt.fromMs, hi = this.rt.toMs;
        let count = 0, first = -1, last = -1;
        if (arithOf(s.pts)) { // 算術点列は添字の区間で数える（実体化しない）
            const i0 = ptLowerBound(s.pts, lo), i1 = ptLowerBound(s.pts, hi);
            count = i1 - i0;
            if (count > 0) {
                first = s.pts[i0];
                last = s.pts[i1 - 1];
            }
        }
        else {
            for (const p of s.pts) {
                if (p < lo || p >= hi)
                    continue;
                if (first < 0)
                    first = p;
                last = p;
                count++;
            }
        }
        const top = s.wins.length > 0 ? s.wins[s.wins.length - 1] : undefined;
        const windows = top ? countIvIn(top.iv, lo, hi) : undefined;
        return { stage: label, count,
            ...(first >= 0 ? { first: this.rt.fmt(first), last: this.rt.fmt(last) } : {}),
            ...(windows !== undefined ? { windows } : {}),
            annotations: clipAnn(s.ann, lo, hi).length };
    }
    applyStage(stream, stage, env) {
        const named = (key) => stage.args.find(a => a.name === key)?.value;
        const positional = stage.args.filter(a => !a.name).map(a => a.value);
        if (CORE_STAGES.has(stage.name)) {
            const known = Evaluator.STAGE_NAMED[stage.name];
            for (const a of stage.args) {
                if (a.name && !known.has(a.name)) {
                    // 錨の取り違えは専用診断（ADR-52——一族の from:/until: 双対の教示）
                    if (stage.name === 'takeLast' && a.name === 'from') {
                        this.err('takeLast の錨は until:（末尾は終端から数える）——先頭からは take(n, from:)（ADR-52）');
                    }
                    if (stage.name === 'take' && a.name === 'until') {
                        this.err('take の錨は from:（先頭は起点から数える）——末尾からは takeLast(n, until:)（ADR-52）');
                    }
                    this.err(`${stage.name}: 未知の名前付き引数 ${a.name}:（黙って捨てない——ADR-39）`);
                }
            }
        }
        switch (stage.name) {
            case 'within': {
                const wname = positional[0]?.t === 'name' ? positional[0].name : undefined;
                const w = this.evalExpr(positional[0] ?? this.err('within(w) の窓名が必要'), env);
                const iv = this.intervalsOf(w, env);
                this.checkPartition(iv, wname ?? 'within');
                // ラベルは随伴させない——射影はラベル付き束縛名に限る（ADR-30 の範囲を広げない。ADR-34 帰結）
                const wgrain = isObj(w) && w.k === 'windows' ? w.grain : this.winGrainOf(w);
                this.checkTzMembership(stream.align, wgrain, 'within'); // 免除系の tz 名検査（ADR-40）
                return { k: 'stream', pts: stream.pts,
                    wins: [...stream.wins, { name: wname, iv, grain: wgrain, ann: this.winAnnOfV(w) }],
                    align: stream.align, ann: stream.ann, endless: stream.endless };
            }
            case 'segmentBy': {
                const labelE = named('label');
                const labelFn = labelE ? this.labelLambda(labelE, env) : undefined; // label: 付与式（§4.9・ADR-34）
                const edges = named('edges') ?? this.err('segmentBy は edges: が必須（I5・§4.2）');
                const empties = named('empties') ?? this.err('segmentBy は empties: が必須（I5・§4.2）');
                const edgesV = this.sym(this.evalExpr(edges, env));
                const emptiesV = this.sym(this.evalExpr(empties, env));
                const markerS = this.toStream(this.evalExpr(positional[0] ?? this.err('segmentBy にマーカーが必要'), env));
                const markers = ptPlain(markerS.pts); // マーカーは全窓を張る＝全列挙（算術点列は門で止まる）
                if (markers.length < 1)
                    this.err('segmentBy: マーカーが空');
                let inPlain; // 入力の点の全走査（edges: error・empties: の判定・edges: drop）は要るときだけ実体化
                const inPts = () => (inPlain ??= ptPlain(stream.pts));
                // マーカーの実効被覆域（ADR-37 判断 4）: 覆域は「範囲内に他のマーカーは無い」を保証する——
                // edges:/empties: の発火判定は覆域の端であって列の端ではない
                const cov = complementIv(markerS.ann.map(a => ({ start: a.from, end: a.to })));
                const covOf = (ms) => cov.find(x => x.start <= ms && ms < x.end);
                // 窓列への並行ラベル列（ADR-39）: 前提条件と締め・覆域基準の同長性検査（F62 の器）。
                // 検査は窓束縛の評価と同時＝射影の有無に依らず走る（長さ検査はラベル射影を遅延させない）
                const labelsE = named('labels');
                let labels;
                let labelsCycle;
                if (labelsE) {
                    const form = labelsE.t === 'cycleLabels' ? 'labels: cycle' : 'labels:';
                    if (labelFn) {
                        this.err('segmentBy: labels: と label: は同居できない——ラベル源の二重化'
                            + '（束縛名射影の一意性。ADR-39 判断 4）');
                    }
                    if (edgesV === 'clip') {
                        this.err(`segmentBy(${form}): edges: clip とは組めない——擬似窓（マーカー起点でない窓）が`
                            + '窓列序数とリスト添字の対応を黙ってずらす（edges: drop へ。ADR-39 判断 4）');
                    }
                    if (emptiesV === 'drop') {
                        this.err(`segmentBy(${form}): empties: drop とは組めない——空窓の除去が序数を詰め、`
                            + 'どのラベルが落ちたかリストから判別できない（empties: keep/error へ。ADR-39 判断 4）');
                    }
                    if (markerS.endless) {
                        this.err(`segmentBy(${form}): 規則マーカー（無限の点列）の窓列はデータラベルの対象外——`
                            + '周期ラベルは窓束縛 cycle・計算番号は ordinalIn か label: ラムダで（ADR-39 判断 4・ADR-47）');
                    }
                    // マーカー流の実効被覆域は全マーカー点を包む単一の無註釈区間であること（合成マーカーの締め。
                    // 静的形は窓数確定・cycle 形は位相確定の根拠——註釈域内の未知マーカーは位相を黙ってずらす）
                    const home = cov.find(x => x.start <= markers[0] && markers[markers.length - 1] < x.end);
                    if (!home) {
                        this.err(`segmentBy(${form}): マーカーの実効被覆域が全マーカーを包む単一の無註釈区間でない`
                            + '——窓数・位相が確定しない（合成マーカーは束縛後置の covering: で覆域を確定してから。'
                            + 'ADR-39 判断 4 / ADR-37 判断 5）');
                    }
                    if (labelsE.t === 'cycleLabels') {
                        // 周期ラベル（ADR-47）: 同長性検査は課さない（周期は任意の窓数を覆う）。
                        // i0 はマーカー列基準で計算＝実体化・評価範囲に依存しない（ADR-39 判断 2 の原則）
                        const list = this.windowLabelList(labelsE.list, env);
                        const anchorMs = this.point(this.evalExpr(labelsE.anchor, env));
                        if (anchorMs < markers[0] || anchorMs >= home.end) {
                            this.err('segmentBy(labels: cycle): anchor が窓列のいずれの窓にも属さない（頭側・範囲外'
                                + '——位相が定まらない）。覆域の更新で anchor の窓が消えた場合は、anchor をリスト周期'
                                + '（N 窓）分先の対応する実日へ進めれば全ラベル不変（ADR-47）');
                        }
                        let i0 = markers.length - 1;
                        for (let j = 0; j < markers.length - 1; j++) {
                            if (anchorMs < markers[j + 1]) {
                                i0 = j;
                                break;
                            }
                        }
                        labelsCycle = { list, i0 };
                    }
                    else {
                        labels = this.windowLabelList(labelsE, env);
                        // 同長性検査（覆域基準）: 期待窓数＝マーカー数（ADR-37 の覆域端確定の最終窓を含む。
                        // 評価範囲・実体化範囲に依存しない正確な数え方）
                        if (labels.length !== markers.length) {
                            this.err(`segmentBy(labels:): ラベル列の長さ ${labels.length} ≠ 窓数 ${markers.length}`
                                + '（窓数は覆域基準＝マーカー数。マーカーとラベルは対で更新する——ADR-39/F62）');
                        }
                    }
                }
                const iv = [];
                for (let i = 0; i < markers.length - 1; i++)
                    iv.push({ start: markers[i], end: markers[i + 1] });
                // 覆域内では最終マーカー起点の窓も覆域端まで確定して張る（＝窓列の実効被覆域）
                const mLast = markers[markers.length - 1];
                const tailCov = covOf(mLast);
                const fEnd = Math.min(tailCov ? tailCov.end : mLast, this.rt.computeEnd);
                // 覆域端で閉じた最終窓の終端は未確定（ADR-37 改訂 6）: 所属・始端は覆域内で確定する（「範囲内は完全」＝最終マーカーと
                // 覆域端の間に他のマーカーは無い）が、真の窓は覆域端の先へ続き得る。終端を読む段（last・既知部分に要素の足りない nth・
                // 証人の無い coincides）は、この窓を覆域端に始まる註釈区間に接するものとして扱う（点集合は変えず註釈だけを足す＝
                // 判断 4 の規範「過小近似は不可」の適用）。計算範囲（to+400 日）で切れた形は実装地平線（判断 8）の領分＝印は付けない
                if (fEnd > mLast) {
                    const openEnd = tailCov !== undefined && Number.isFinite(tailCov.end) && fEnd === tailCov.end;
                    iv.push(openEnd ? { start: mLast, end: fEnd, openEnd: true } : { start: mLast, end: fEnd });
                }
                const defEnd = iv.length ? iv[iv.length - 1].end : mLast; // 確定窓の末端
                // 頭側（覆域始端〜最初のマーカー）だけが edges: の領分。覆域外の点は範囲外＝註釈が引き受ける
                if (edgesV === 'error') {
                    const headCov = covOf(markers[0]);
                    const headStart = Math.max(headCov ? headCov.start : markers[0], this.rt.epoch);
                    const outside = inPts().some(p => p >= headStart && p < markers[0]);
                    if (outside)
                        this.err('segmentBy(edges: error): 窓の外に点がある');
                }
                let windows = iv;
                if (edgesV === 'clip') {
                    windows = [{ start: this.rt.epoch, end: markers[0] }, ...iv];
                    if (defEnd < this.rt.computeEnd)
                        windows = [...windows, { start: defEnd, end: this.rt.computeEnd }];
                }
                if (emptiesV !== 'keep') {
                    // スイープで各窓の要素数を数える（点・窓ともソート済み）
                    const nonEmpty = new Set();
                    let wi = 0;
                    for (const p of inPts()) {
                        while (wi < windows.length && p >= windows[wi].end)
                            wi++;
                        if (wi >= windows.length)
                            break;
                        if (p >= windows[wi].start)
                            nonEmpty.add(wi);
                    }
                    const empties_ = windows.map((_, i) => i).filter(i => !nonEmpty.has(i));
                    // 生成子由来の入力（everyDay・day…）は [紀元, to+400 日) にしか実体化されない——その外に掛かる窓に点が無いのは
                    // 「空窓」ではなく「未実体化」。日付テーブルのマーカーが計算範囲の先まで延びる形（期の開始日・朔日の表）や、
                    // 1970 年より前に始まる表（元号）を評価すると「空窓がある」の偽エラーになっていた（三巡目・F145）。
                    // 紀元は tz 相対なので頭側は 1 日の余裕を取る。テーブル由来の入力は全点を持つので従来どおり全窓を判定
                    // ——ただし有限の入力でも、生成子と交わった形（everyDay & st・st |> roll(…)）は実体化範囲の外に点を持てない。
                    // F144 でマーカー（表 |> snapTo(day)）が地平線の先まで延びると、その先の窓が「空窓がある」の偽エラーになっていた
                    // （2026-11-08・F162）。入力自身が地平線の先（下限より前）に点を持つときだけ、その側の窓を判定する
                    const inAll = inPts();
                    const inMax = inAll.length ? inAll[inAll.length - 1] : -Infinity;
                    const inMin = inAll.length ? inAll[0] : Infinity;
                    const judged = (x) => stream.endless
                        ? (x.start >= this.rt.epoch + DAY_MS && x.end <= this.rt.computeEnd)
                        : !((x.start >= this.rt.computeEnd && inMax < this.rt.computeEnd)
                            || (x.end <= this.rt.epoch + DAY_MS && inMin >= this.rt.epoch + DAY_MS));
                    if (emptiesV === 'error' && empties_.some(i => judged(windows[i])))
                        this.err('segmentBy(empties: error): 空窓がある');
                    if (emptiesV === 'drop')
                        windows = windows.filter((_, i) => nonEmpty.has(i));
                }
                const pts = edgesV === 'drop'
                    ? inPts().filter(p => p >= markers[0] && p < defEnd)
                    : stream.pts;
                // 窓の切れ目＝マーカー点なので、この窓列の grain はマーカーの整列（snapTo の主張に使う）。
                // 窓列の註釈＝マーカー覆域の補集合（判断 4）——分類器（判断 6）の基準になる実効被覆域。
                // 精密化（ADR-37 改訂 3・F105）: マーカー覆域内でも窓の張られていない区間（edges: drop/error の
                // 頭側・empties: drop の中抜け）は窓列としては語れない——窓列由来の註釈にする（射影・coincides の
                // 分類器が「落として註釈」を選べる。末尾の覆域端確定＝F72 の頭側対称）。覆域註釈のない
                // 規則マーカーは従来どおり対象外
                let winAnn = markerS.ann;
                if (markerS.ann.length > 0 && windows.length > 0) {
                    const like = markerS.ann.find(a => a.to <= windows[0].start) ?? markerS.ann[0];
                    const lo = Math.max(covOf(markers[0])?.start ?? markers[0], this.rt.epoch);
                    const gaps = [];
                    let prev = lo;
                    for (const w of windows) {
                        if (prev < w.start)
                            gaps.push({ ...like, from: prev, to: w.start });
                        prev = Math.max(prev, w.end);
                    }
                    if (gaps.length > 0)
                        winAnn = annUnion(markerS.ann, gaps);
                }
                return { k: 'stream', pts,
                    wins: [...stream.wins, { iv: windows, labelFn, grain: markerS.align, ann: winAnn, labels, labelsCycle }],
                    align: stream.align, ann: annUnion(stream.ann, markerS.ann), endless: stream.endless };
            }
            case 'first':
            case 'last':
            case 'nth': {
                if (stream.wins.length === 0)
                    this.err(`選択子 ${stage.name} は窓なしでは型エラー（I4）`);
                let n = 1;
                if (stage.name === 'nth')
                    n = this.num(this.evalExpr(positional[0] ?? this.err('nth(n) の n が必要'), env));
                // nth(0)・nth(-1)・nth(1.5) は黙って 0 点だった（境界チェックリスト 2026-09-29・F120）。要素が n 個に満たない窓の空は正当のまま
                if (stage.name === 'nth' && (!Number.isInteger(n) || n < 1))
                    this.err(`nth: n は 1 以上の整数（${n} は不可。ADR-38 判断 12 と同規約）`);
                const ofE = named('of');
                let level = stream.wins.length - 1; // 既定は最内窓（§4.3）
                if (ofE) {
                    const ofName = ofE.t === 'name' ? ofE.name : this.err('of: は窓名');
                    level = stream.wins.findIndex(w => w.name === ofName);
                    if (level < 0)
                        this.err(`of: ${ofName} に該当する窓がない`);
                }
                const iv = stream.wins[level].iv;
                this.checkTzMembership(stream.align, stream.wins[level].grain, `選択子 ${stage.name}`); // ADR-40
                // 判断 4（選択子）: 対象窓が註釈区間に交差したら窓全域へ拡幅（窓内の序数は覆域外を覗き得る）
                const combined = annUnion(stream.ann, stream.wins[level].ann);
                const widened = [];
                const out = [];
                let pi = 0;
                const arith = arithOf(iv);
                const order = arith ? relevantWindowIdx(arith, stream.pts, k => this.tooManyWindows(`選択子 ${stage.name}`, k), this.rt.limits.gridWindows) : null;
                if (arith) {
                    // 註釈区間に交差する窓への拡幅は区間ごとに O(1)（交差する窓の和＝1 区間。経過幅グリッドは openEnd を持たないので readsEnd は常に偽）
                    // ——窓を列挙して積むと、利用者が書いていない先頭註釈 × 細かい幅で紀元からの窓数を「from: を近づける」と誤って診断していた（2026-10-29 所見 4）
                    for (const x of combined) {
                        const r = arithIntersect(arith, x.from, x.to);
                        if (r)
                            widened.push({ ...x, from: arith.t0 + r[0] * arith.step, to: arith.t0 + (r[1] + 1) * arith.step });
                    }
                }
                const total = order ? order.length : iv.length;
                const pts = stream.pts, pa = arithOf(pts);
                for (let k = 0; k < total; k++) {
                    const w = order ? iv[order[k]] : iv[k];
                    // 窓内の点＝添字の区間 [lo, hi)。点列が算術列（strideBy）なら下界の算術で O(1)・さもなくば従来の単調な掃引（窓は昇順）
                    let lo, hi;
                    if (pa) {
                        lo = arithLowerBound(pa, w.start);
                        hi = arithLowerBound(pa, w.end);
                    }
                    else {
                        while (pi < pts.length && pts[pi] < w.start)
                            pi++;
                        let pj = pi;
                        while (pj < pts.length && pts[pj] < w.end)
                            pj++;
                        lo = pi;
                        hi = pj;
                        pi = pj;
                    }
                    const cnt = hi - lo;
                    // 覆域端で閉じた最終窓（終端未確定・ADR-37 改訂 6）: 終端を読む段——last・既知部分に要素の足りない nth・既知部分が
                    // 空の first/nth——は、窓の終端に始まる註釈区間にも交差するものとして窓全域へ拡幅する。始端・所属を読む first と
                    // 足りている nth は従来どおり（註釈なし）。点集合は変わらない（註釈の追加のみ＝過小近似の是正）
                    const readsEnd = w.openEnd === true
                        && (stage.name === 'last' || cnt === 0 || (stage.name === 'nth' && n > cnt));
                    for (const a of combined) {
                        if ((readsEnd ? a.from <= w.end : a.from < w.end) && w.start < a.to)
                            widened.push({ ...a, from: w.start, to: w.end });
                    }
                    if (cnt === 0)
                        continue; // 空は正当な値（I15/ADR-15）
                    if (stage.name === 'first')
                        out.push(pts[lo]);
                    else if (stage.name === 'last')
                        out.push(pts[hi - 1]);
                    else if (n >= 1 && n <= cnt)
                        out.push(pts[lo + n - 1]);
                }
                return { k: 'stream', pts: out, wins: stream.wins.slice(0, level), align: stream.align,
                    ann: annUnion(combined, widened), endless: stream.endless }; // 対象窓と内側を消費
            }
            case 'filter': {
                const onE = named('on');
                if (onE || !positional[0]) {
                    // on: 明示、または前文 axis: の畳み込み（どちらも軸＝等値所属。ADR-35 の読み替えも通す）
                    const axisS = this.toStream(this.evalAxis(onE ?? this.axisMember(env, 'filter'), env));
                    this.checkAlign(stream.align, axisS.align, 'filter(on:)');
                    // 等値所属＝入力と軸の積（同じ集合・同じ順）。算術点列（strideBy）が絡めば ptInter が少ない方を回す（3-19）
                    const pts = arithOf(stream.pts) || arithOf(axisS.pts) ? ptInter(stream.pts, axisS.pts)
                        : (set => stream.pts.filter(p => set.has(p)))(new Set(axisS.pts));
                    return { ...stream, pts,
                        ann: annUnion(stream.ann, axisS.ann), // 等値所属は軸の覆域に依存（判断 4）
                        endless: stream.endless && axisS.endless }; // 積と同型（軸が有限なら出力も有限）
                }
                const pred = this.evalExpr(positional[0], env);
                // 判断 4/6: 述語が範囲外参照を要求した点は落とし、依存の註釈区間を出力に註釈（共通経路）
                return this.filterByPredicate(stream, p => this.bool(this.applyValue(pred, [{ k: 'point', ms: p }], env)));
            }
            case 'roll': {
                const conv = this.sym(this.evalExpr(positional[0] ?? this.rollMember(env), env));
                const axisS = this.toStream(this.evalAxis(named('on') ?? this.axisMember(env, 'roll'), env));
                this.checkAlign(stream.align, axisS.align, 'roll(on:)');
                const axis = axisS.pts;
                if (conv === 'Modified')
                    this.err('Modified は参照実装では未実装');
                if (conv !== 'Following' && conv !== 'Preceding')
                    this.err(`未知のロール規約: ${conv}`);
                const pts = [];
                for (const p of ptPlain(stream.pts)) { // 点ごとの写像＝全列挙（算術点列は門で止まる）。軸は添字と二分探索だけで引く
                    if (ptIndexOf(axis, p) >= 0) {
                        pts.push(p);
                        continue;
                    } // 有効点は動かない
                    if (conv === 'Following') {
                        const i = ptUpperBound(axis, p);
                        if (i < axis.length) {
                            this.windowClip(`roll(${conv})`, p, axis[i]);
                            pts.push(axis[i]);
                            continue;
                        }
                    }
                    else {
                        const i = ptUpperBound(axis, p) - 1;
                        if (i >= 0) {
                            this.windowClip(`roll(${conv})`, p, axis[i]);
                            pts.push(axis[i]);
                            continue;
                        }
                    }
                    // 着地先が無い＝軸の尽き。三分岐（ADR-37 判断 6/8）:
                    if (annAt(axisS.ann, p).length > 0)
                        continue; // ②実効被覆域外→空＋註釈（依存像が張る）
                    if (axis.length > 0
                        && (conv === 'Following' ? axis[axis.length - 1] >= this.rt.toMs : axis[0] <= this.rt.fromMs)) {
                        // ①実体化地平線（軸は評価需要域の外まで実体化されている＝データ端ではない）
                        this.rt.warnings.push(`horizon-clip: roll(${conv}) ${this.rt.fmt(p)}`
                            + '（計算範囲 to+400日 の実体化地平線——言語の地平線ではない。ADR-37 判断 8）');
                        continue;
                    }
                    continue; // ③完結データ（開端 covering）の正当な尽き→註釈なしの空（ADR-15）
                }
                // 出力註釈＝入力註釈の像 ∪ 軸の註釈区間の依存像（判断 4 の roll 行。依存像は両側＝改訂 9）
                const ann = annUnion(rollImageAnn(stream.ann, axis, conv), dependImageAnn(axisS.ann, axis));
                return { ...stream, pts: [...new Set(pts)].sort((a, b) => a - b), ann };
            }
            case 'shift': {
                const n = this.num(this.evalExpr(positional[0] ?? this.err('shift(n) の n が必要'), env));
                // 非整数は統治外エラー（窓単位＝TypeError・点列軸＝NaN の日付が warnings に漏れる）だった。F116（境界チェックリスト 2026-09-29）
                if (!Number.isInteger(n))
                    this.err(`shift: n は整数（${n} は不可。方向は符号で表す。§5.2）`);
                const unitV = this.evalAxis(named('unit') ?? this.axisMember(env, 'shift'), env);
                const pts = [];
                let align;
                let ann;
                if (isObj(unitV) && unitV.k === 'windows') {
                    // 窓単位: 属する窓の添字を n 動かし、窓内オフセットを保存（区間所属＝整列検査なし。ADR-36）。
                    // 出力整列は「入力整列＝単位窓の要素グリッド」なら保存、さもなくば なし
                    align = gridEq(stream.align, unitV.grain) ? stream.align : null;
                    for (const p of ptPlain(stream.pts)) { // 点ごとの写像＝全列挙（算術点列は門で止まる）
                        const i = ivIndexOf(unitV.iv, p);
                        if (i < 0) {
                            if (p >= this.rt.computeEnd || p < this.rt.epoch) { // ①実体化地平線（判断 8）
                                this.rt.warnings.push(`horizon-clip: shift ${this.rt.fmt(p)}`
                                    + '（計算範囲 to+400日 の実体化地平線——言語の地平線ではない。ADR-37 判断 8）');
                                continue;
                            }
                            if (p < this.windowFloorOf(unitV)) { // ①' 単位窓列の実体化下限（紀元は tz 相対＝ADR-33。F107）
                                this.rt.warnings.push(`horizon-clip: shift ${this.rt.fmt(p)}`
                                    + '（単位窓列の実体化下限より前——紀元は tz 相対・言語の地平線ではない。ADR-37 判断 8・F107）');
                                continue;
                            }
                            this.err('shift: 点が単位窓の外');
                        }
                        const j = i + n;
                        if (j < 0 || j >= unitV.iv.length) { // ①窓語 unit は暦法純粋＝地平線
                            this.rt.warnings.push(`horizon-clip: shift ${this.rt.fmt(p)}`
                                + '（計算範囲 to+400日 の実体化地平線——言語の地平線ではない。ADR-37 判断 8）');
                            continue;
                        }
                        const q = unitV.iv[j].start + (p - unitV.iv[i].start);
                        this.windowClip(`shift(${n})`, p, q);
                        pts.push(q);
                    }
                    // 判断 4: 入力註釈 ∪ n·U 平行移動した像（窓添字ずらしの像）
                    ann = annUnion(stream.ann, shiftAnnByWindows(stream.ann, unitV.iv, n));
                }
                else {
                    // 点列軸（bizDay 等）: 軸上の位置を n 動かす。等値所属なので整列検査（ADR-36）
                    const axisS = this.toStream(unitV);
                    this.checkAlign(stream.align, axisS.align, 'shift(unit: 点列軸)');
                    align = axisS.align;
                    const axis = axisS.pts;
                    let extra = [];
                    for (const p of ptPlain(stream.pts)) { // 点ごとの写像＝全列挙。軸（strideBy でも可）は添字と二分探索だけで引く
                        const i = ptIndexOf(axis, p);
                        if (i < 0) {
                            const hit = annAt(axisS.ann, p);
                            if (hit.length > 0) {
                                extra = annUnion(extra, hit);
                                continue;
                            } // ②範囲外→落として註釈
                            this.err('shift: 点が軸上にない（先に roll で有効点へ寄せる）');
                        }
                        const j = i + n;
                        if (j >= 0 && j < axis.length) {
                            this.windowClip(`shift(${n})`, p, axis[j]);
                            pts.push(axis[j]);
                            continue;
                        }
                        // 着地が軸の外＝軸の尽き。三分岐（判断 6/8）
                        const beyond = j >= axis.length;
                        const edgeProbe = beyond ? axis[axis.length - 1] + 1 : axis[0] - 1;
                        const hit = annAt(axisS.ann, edgeProbe);
                        if (hit.length > 0) {
                            extra = annUnion(extra, hit);
                            continue;
                        } // ②
                        if (beyond ? axis[axis.length - 1] >= this.rt.toMs : axis[0] <= this.rt.fromMs) {
                            this.rt.warnings.push(`horizon-clip: shift ${this.rt.fmt(p)}`
                                + '（計算範囲 to+400日 の実体化地平線——言語の地平線ではない。ADR-37 判断 8）');
                            continue; // ①
                        }
                        continue; // ③完結の尽き
                    }
                    // 判断 4: 入力註釈 ∪ 軸上 n 歩の平行移動像（満了 90 日前通知の漏れを塞ぐ側）∪ 軸の註釈区間の依存像（改訂 8）。
                    // 依存像が無いと、表の外で退化した軸（bizDay）の上を歩いた着地が註釈なしで出る——着地が軸の中にある限り、
                    // 上の②（extra）は軸の註釈を読まない。extra は依存像に含まれるが、②の出どころとして残す
                    ann = annUnion(stream.ann, shiftAnnByAxis(stream.ann, axis, n), shiftDependAnn(axisS.ann, axis, n, axisS.endless), extra);
                }
                return { ...stream, pts: pts.sort((a, b) => a - b), align, ann };
            }
            case 'snapTo': {
                const wV = this.evalExpr(positional[0] ?? this.err('snapTo(w) の窓が必要'), env);
                const w = this.intervalsOf(wV, env);
                const wAnn = this.winAnnOfV(wV);
                const pts = [];
                let extra = [];
                // 対象が市民日そのもの（幅 1d・日内オフセット 0）なら、実体化地平線の先の点も日の先頭へ解析的に寄せられる
                // ——朔テーブル ｜> snapTo(day) のマーカーが to+400 日で切られ、segmentBy(labels:) の同長性検査が狭い評価窓で
                // 「ラベル列の長さ ≠ 窓数」の偽エラーになっていた（spec §4.2 の「覆域基準＝評価範囲非依存」に実装を合わせる。
                // 90-open の実装宿題・境界チェックリスト三巡目 2026-09-30・F144）。地平線の先へ出るのはテーブル由来の点だけ
                const dayGrid = this.civilDayGridOf(wV, w);
                for (const p of ptPlain(stream.pts)) { // 点ごとの写像＝全列挙（算術点列は門で止まる）
                    const i = ivIndexOf(w, p);
                    if (i >= 0) {
                        this.windowClip('snapTo', p, w[i].start);
                        pts.push(w[i].start);
                        continue;
                    }
                    if (dayGrid && p >= this.rt.computeEnd) {
                        pts.push(dayGrid.floorToDay(p));
                        continue;
                    }
                    // 点が窓の外。三分岐（ADR-37 判断 6/8）:
                    if (p >= this.rt.computeEnd || p < this.rt.epoch) { // ①実体化地平線
                        this.rt.warnings.push(`horizon-clip: snapTo ${this.rt.fmt(p)}`
                            + '（計算範囲 to+400日 の実体化地平線——言語の地平線ではない。ADR-37 判断 8）');
                        continue;
                    }
                    const hit = annAt(wAnn, p);
                    if (hit.length > 0) {
                        extra = annUnion(extra, hit);
                        continue;
                    } // ②範囲外→落として註釈
                    if (p < this.windowFloorOf(wV)) { // ①' 窓列の実体化下限（紀元は tz 相対＝ADR-33。F107）
                        this.rt.warnings.push(`horizon-clip: snapTo ${this.rt.fmt(p)}`
                            + '（対象窓列の実体化下限より前——紀元は tz 相対・言語の地平線ではない。ADR-37 判断 8・F107）');
                        continue;
                    }
                    this.err('snapTo: 点が窓の外'); // ③覆域内→硬エラー維持
                }
                // ADR-36 判断 5: 出力は w の要素グリッドを主張（＝再整列の明示手段）。
                // 註釈の像は端点を窓先頭へ床処理（覆域の端を窓粒度で解決）
                return { ...stream, pts: [...new Set(pts)].sort((a, b) => a - b), align: this.winGrainOf(wV),
                    ann: annUnion(snapAnn(stream.ann, w), extra) };
            }
            case 'rebase': {
                // 日付ラベル保存の再錨（仮称 rebase・ADR-40）: 各点（source tz の市民日の先頭点）の日付ラベルを
                // to tz の同日付の市民日の最初の瞬間へ写す（ADR-33 判断 4）。単射・順序保存
                const toE = named('to') ?? this.err('rebase は to: が必須（対象座標系の tz 名。ADR-40）');
                const toV = this.evalExpr(toE, env);
                if (typeof toV !== 'string') {
                    this.err(`rebase: to: は tz 名の文字列リテラルを取る: ${kindOf(toV)}（premise 名は不可——ADR-40 判断 5）`);
                }
                // 入力は既定整列の day グリッド（G＝幅 1d・日内オフセット 0・tz 名つき）——source tz は整列から
                const g = stream.align;
                if (isVacuous(g))
                    return stream; // 空テーブル＝点ゼロの再錨は恒等（空虚適合。ADR-45）
                if (!g || g.kind !== 'civil' || g.step !== 1 || g.off !== 0 || !g.tz) {
                    this.err('rebase: 入力は既定整列の day グリッド（幅 1d・日内オフセット 0・tz 名つき）を要求'
                        + `——現在の整列=${gridDesc(g)}。時刻つき・anchor つき・整列なしは静的エラー`
                        + '（時刻保存の再錨は将来拡張——rebase＋同 tz 化後の coincides で書ける。ADR-40 判断 4）');
                }
                if (g.tz === toV)
                    return stream; // source == to は恒等（ADR-40 判断 5）
                const srcTz = getTz(g.tz);
                const toTz = getTz(toV);
                const mapDay = (dayStart) => {
                    const f = srcTz.localFields(dayStart);
                    const t = toTz.civilDayStart(f.y, f.mo, f.d);
                    const tf = toTz.localFields(t);
                    if (tf.y !== f.y || tf.mo !== f.mo || tf.d !== f.d) {
                        const pp = (n) => String(n).padStart(2, '0');
                        this.err(`rebase: 存在しない日付 ${f.y}-${pp(f.mo)}-${pp(f.d)}（tz "${toV}" に無い——`
                            + '日付変更線の移動で消えた日。ADR-33 判断 9 のデータ相対エラー・ADR-40 判断 3）');
                    }
                    return t;
                };
                // 日付順は tz に依らず同順＝単射・順序保存。写像は東行きで最大 1 日ぶん実体化範囲を
                // 越え得るため、計算範囲端でクリップ（実装の近似地平線——ADR-37 判断 8 と同じ据え方）
                const pts = stream.pts.map(mapDay).filter(p => p < this.rt.computeEnd);
                // 註釈の輸送（ADR-37 輸送表の rebase 行）: 端点を source の day 窓へ floor/ceil で膨らませて
                // からラベル対応で写す（過大近似許容）。存在しない日付の端は安全側の隣日へ広げる
                const mapEdge = (ms, up) => {
                    if (!isFinite(ms))
                        return ms;
                    let day = srcTz.floorToDay(ms);
                    if (up && day < ms)
                        day = srcTz.addCivilDays(day, 1); // ceil
                    for (let k = 0; k < 3; k++) {
                        const f = srcTz.localFields(day);
                        const t = toTz.civilDayStart(f.y, f.mo, f.d);
                        const tf = toTz.localFields(t);
                        if (tf.y === f.y && tf.mo === f.mo && tf.d === f.d)
                            return t;
                        day = srcTz.addCivilDays(day, up ? 1 : -1);
                    }
                    return up ? Infinity : -Infinity;
                };
                const ann = normAnn(stream.ann.map(a => ({ ...a, from: mapEdge(a.from, false), to: mapEdge(a.to, true) })));
                // 出力整列は to tz の day グリッド（構成的・ADR-36 整列表の rebase 行）
                const align = { kind: 'civil', step: 1, phase: 0, off: 0, tz: toV };
                return { ...stream, pts, align, ann };
            }
            case 'stride': {
                const n = this.num(this.evalExpr(positional[0] ?? this.err('stride(n) の n が必要'), env));
                // n の域（ADR-38 判断 12）: stride(0) が JS 剰余で「黙って空」になる故障クラスの根絶
                if (!Number.isInteger(n) || n < 1) {
                    this.err(`stride: n は 1 以上の整数（${n} は不可。ADR-38 判断 12）`);
                }
                const fromE = named('from') ?? this.err('stride: from: が必須（起点の明示。ADR-31・§4.7）');
                const anchor = this.point(this.evalExpr(fromE, env));
                // 判断 4（ストライド）: 歩行が註釈区間に交差したら最初の交差点から先すべて（位相は状態＝汚染は伝染）
                const tails = stream.ann.filter(a => a.to > anchor)
                    .map(a => ({ ...a, from: Math.max(a.from, anchor), to: Infinity }));
                const ann = annUnion(stream.ann, tails);
                const pa = arithOf(stream.pts);
                if (pa) {
                    // 算術点列の n 歩おきは算術点列（起点＝from: 以後の最初の点・幅 n 倍）＝実体化しない。門と診断の個数は元の strideBy のまま
                    const start = arithLowerBound(pa, anchor);
                    if (start >= pa.n)
                        return { ...stream, pts: [], ann };
                    const d = { t0: pa.t0 + start * pa.step, step: pa.step * n, n: Math.ceil((pa.n - start) / n),
                        limit: pa.limit, tooMany: pa.tooMany, est: pa.est ?? pa.n };
                    return { ...stream, pts: lazyArray(d, i => d.t0 + i * d.step), ann };
                }
                const start = stream.pts.findIndex(p => p >= anchor);
                if (start < 0)
                    return { ...stream, pts: [], ann };
                return { ...stream, pts: stream.pts.slice(start).filter((_, i) => i % n === 0), ann };
            }
            case 'take': {
                // 先頭 N 選択（ADR-49）: from: 以後の入力点の先頭 n 点だけを通す
                if (stream.wins.length > 0) {
                    this.err('take: 窓付き入力は取らない——「窓ごとの先頭 N」は within の後の nth（第 N）か'
                        + ' ordinalIn の述語で（take は通し数え。ADR-49）');
                }
                const n = this.num(this.evalExpr(positional[0] ?? this.err('take(n) の n が必要'), env));
                if (!Number.isInteger(n) || n < 1) {
                    this.err(`take: n は 1 以上の整数（${n} は不可。ADR-38 判断 12 と同規約）`);
                }
                const fromE = named('from') ?? this.err('take: from: が必須（起点の明示。ADR-31・§4.7）');
                const anchor = this.point(this.evalExpr(fromE, env));
                // from: 以後の最初の点＝下界（二分探索・算術点列は O(1)）。n 点だけを切り出す＝算術点列でも範囲に比例（3-19）
                const start = ptLowerBound(stream.pts, anchor);
                const pts = start >= stream.pts.length ? [] : ptSlice(stream.pts, start, start + n);
                // 輸送行（ADR-49）: 数えに交差した註釈は交差点から先すべて（stride 行の同型）。
                // take 固有の縮小——第 n 点が交差より前に確定したら、確定後に始まる註釈は輸送しない
                // （出力は入力の先頭 n 点にしか依存しない＝n 到達後は正当な空・ADR-37 判断 2）
                const settled = pts.length === n ? pts[n - 1] : Infinity;
                // 錨の外側（ADR-37 改訂 11・F165）: from: より前で完結する註釈区間は輸送しない——数えは from: 以後の
                // 入力しか見ない（条件なし。半開区間 [from, to) は to ≤ from: なら from: 以後の点を含まない）
                const relevant = stream.ann.filter(a => a.from <= settled && a.to > anchor);
                const tails = relevant.filter(a => a.to > anchor)
                    .map(a => ({ ...a, from: Math.max(a.from, anchor), to: Infinity }));
                // 出力は静的有限（≤ n）＝ADR-39 の有限性分類（ADR-52 の検証で判明した素通しを修正）
                return { ...stream, pts, ann: annUnion(relevant, tails), endless: false };
            }
            case 'takeLast': {
                // 末尾 N 選択（ADR-52）: until: 以前（until: の点を含む）の入力点の末尾 n 点だけを通す（take の鏡像）
                if (stream.wins.length > 0) {
                    this.err('takeLast: 窓付き入力は取らない——「窓ごとの最後の 1」は within の後の last で・'
                        + '「最後の N」は窓境界点からの shift(-k, unit: 軸) の和で（takeLast は通し数え。ADR-52）');
                }
                const n = this.num(this.evalExpr(positional[0] ?? this.err('takeLast(n) の n が必要'), env));
                if (!Number.isInteger(n) || n < 1) {
                    this.err(`takeLast: n は 1 以上の整数（${n} は不可。ADR-38 判断 12 と同規約）`);
                }
                const untilE = named('until') ?? this.err('takeLast: until: が必須（終端の明示。ADR-31 の対称・§4.7）');
                const until = this.point(this.evalExpr(untilE, env));
                // 実装地平線ガード①（ADR-37 判断 8）: endless 入力で until: が実体化域を越えると
                // 「実体化済みの末尾」の取り違えで誤った点が表示窓に出得る——警告して実体化末尾から数える
                if (stream.endless && until >= this.rt.computeEnd) {
                    this.rt.warnings.push(`horizon-clip: takeLast until ${this.rt.fmt(until)}`
                        + '（計算範囲 to+400日 の実体化地平線——実体化済みの末尾から数える。言語の地平線ではない。ADR-37 判断 8）');
                }
                const end = ptUpperBound(stream.pts, until);
                const pts = ptSlice(stream.pts, Math.max(0, end - n), end); // 末尾 n 点だけを切り出す（算術点列でも範囲に比例・3-19）
                // 実装地平線ガード②（F107 同族）: 生成子由来で n 個に満たない＝実体化下限で切れている
                // （テーブル由来の n 未満は正当——covering の頭は註釈の経路が受け持つ）
                // 入力そのものが空（述語が一度も真にならない等）のときは地平線の話ではない——警告しない（軽微 15）
                if (stream.endless && pts.length < n && stream.pts.length > 0) {
                    this.rt.warnings.push(`horizon-clip: takeLast ${this.rt.fmt(until)}`
                        + `（実体化下限で切れ——n=${n} 個中 ${pts.length} 個のみ。紀元は tz 相対・言語の地平線ではない。ADR-37 判断 8・F107）`);
                }
                // 輸送行（ADR-52＝ADR-49 判断 5 の鏡像）: 逆向き数えに交差した註釈は交差点から過去側すべて。
                // 縮小——逆向き数えが交差せず第 n 点（過去端）が確定した場合に限り、それより過去で完結する
                // 註釈区間は輸送しない（出力は [第 n 点, until] の入力にしか依存しない。交差があれば当該
                // 区間の head 拡幅 (-∞, …) が過去側を覆うため、この filter は過小近似にならない）
                const settledL = pts.length === n ? pts[0] : -Infinity;
                // 錨の外側（ADR-37 改訂 11・F165）: until: より後に始まる註釈区間は輸送しない——数えは until: 以前
                // （until: の点を含む）の入力しか見ない（条件なし。from = until: の区間は until: の点を含むので残す）
                const relevantL = stream.ann.filter(a => a.to >= settledL && a.from <= until);
                const heads = relevantL.filter(a => a.from <= until)
                    .map(a => ({ ...a, from: -Infinity, to: Math.min(a.to, until) }));
                return { ...stream, pts, ann: annUnion(relevantL, heads), endless: false };
            }
            case 'strideBy': {
                const wV = this.evalExpr(positional[0] ?? this.err('strideBy(w) の幅が必要'), env);
                if (!isObj(wV) || wV.k !== 'width')
                    this.err('strideBy は幅リテラルを取る');
                // 幅は正——0 幅は前進しない無限ループになる（2026-09-29 レッドチーム監査で `strideBy(0s, …)` が停止しないことを実測＝F112）。
                // stride(0) の「黙って空」根絶（ADR-38 判断 12）の strideBy 版: 黙って回り続ける方がなお悪いので静的エラーで止める
                if ((wV.w.kind === 'civil' ? wV.w.days : wV.w.ms) <= 0) {
                    this.err('strideBy: 幅は正の量（0 幅は前進しない＝無限ループ。1s・1d のような正の幅を書く。ADR-38 判断 12）');
                }
                const fromE = named('from') ?? this.err('strideBy: from: が必須（起点の明示。ADR-31・§4.7）');
                const fromV = this.evalExpr(fromE, env);
                let anchor;
                if (isObj(fromV) && fromV.k === 'time') {
                    // 単独時刻リテラル（ADR-51）: 市民 1d の壁時計 tick 専用——epoch 錨日で錨打ち。
                    // 他の幅は位相が黙って epoch 日に固定される罠になるため静的エラー（錨の明示を要求）
                    if (!(wV.w.kind === 'civil' && wV.w.days === 1)) {
                        this.err('strideBy: 単独時刻リテラルの from: は市民日幅 1d 専用（壁時計 tick）——'
                            + '他の幅は日付つきの日時リテラルで錨を明示する（ADR-51）');
                    }
                    anchor = this.anchorTimeOfDay(fromV.todMs, env);
                }
                else {
                    anchor = this.point(fromV);
                }
                const mod = (a, b) => ((a % b) + b) % b;
                let pts = [];
                let align;
                if (wV.w.kind === 'civil') {
                    // 市民時幅は市民日で歩進＝壁時計保存（DST の日は 23/25h。ADR-11/12）。
                    // 日内オフセットは壁時計ラベル読み——grid の時刻付き anchor と同じ規定（ADR-31 改訂 2＝F87）
                    const tz = this.tzObjOf(env);
                    const aDay = tz.floorToDay(anchor);
                    const off = anchor === aDay ? 0 : tz.timeOfDayLabel(anchor);
                    const days = tz.dayStarts(this.rt.computeEnd + DAY_MS);
                    const aIdx = tz.dayIndex(aDay);
                    for (let i = aIdx; i < days.length; i += wV.w.days) {
                        const t = off === 0 ? days[i] : tz.atTimeOfDay(days[i], off);
                        if (t >= this.rt.computeEnd)
                            break;
                        pts.push(t);
                    }
                    align = { kind: 'civil', step: wV.w.days, phase: mod(aIdx, wV.w.days), off,
                        tz: this.tzNameOf(env) };
                }
                else {
                    const step = wV.w.ms;
                    // 経過時間幅の点列は実体化しない（90-open 3-19・1.1.1・言語不変）: 起点 anchor からの算術 anchor + k·step（k ∈ [0, n)・
                    // n は計算範囲の端 to+400 日まで）で引く遅延配列。消費側は範囲内の点だけを添字の区間で切り出す（点列直読み・選択子・
                    // take／takeLast・stride・filter(on:)）＝メモリと時間は範囲内の点数に比例し、紀元や from: から範囲の手前までの点は作らない。
                    // 全列挙が要る形（述語 filter・snapTo・shift・roll・結合子・segmentBy のマーカー・窓インスタンス参照）だけは個数の上限
                    // （2^26＝どの対応 Node でも V8 の packed double 配列が push で RangeError にならない長さ）で誘導つき静的エラー（F137・F147・F159）＝従来の構築時の
                    // 事前判定と同じ文言（個数は to+400 日までの見積もり）。言語の上限ではない
                    const n = Math.max(0, Math.ceil((this.rt.computeEnd - anchor) / step));
                    const LP = this.rt.limits.stridePoints, LR = this.rt.limits.strideRange; // 既定 2^26・2^22（RunOptions.limits で下げられる・1.1.1）
                    const a = { t0: anchor, step, n, limit: LP,
                        tooMany: k => this.tooManyPoints('strideBy', k, LP),
                        sliceLimit: LR, tooManySlice: k => this.tooManyInRange('strideBy', k, LR) };
                    pts = lazyArray(a, i => anchor + i * step);
                    align = { kind: 'elapsed', step, phase: mod(anchor, step), off: 0, tz: '' };
                }
                // ADR-36: strideBy の出力は定義上 anchor 付きグリッドの目盛りそのもの。
                // 生成子（入力の点に依存しない幅の等差列）＝暦法純粋な再生成なので註釈を生まない
                return { k: 'stream', pts, wins: [], align, ann: [], endless: true };
            }
            default: {
                // 糖衣段: 束縛を呼び出し時の在圏 premise で解決し、右辺を機械的に差し込む（§4.8）
                const binding = this.lookupBinding(stage.name, env);
                if (!binding)
                    this.err(`未知の段: ${stage.name}`);
                const locals = this.bindParams(binding.decl.params, stage.args, env, stage.name);
                // 標準糖衣 at の名指し検査（ADR-51 追記＝還流第 15 便 (a)(c)）: 展開形は入力 s を
                // 述語として読み直すため、窓と anchor 引数の逸脱が黙って誤結果になる——展開前に塞ぐ。
                // 検査は標準語彙の名の防御＝stdlib の定義そのもの（decl の同一性・since／before と同じ判定）に掛かる。
                // 「calendar-system 側で解決された at」の判定（1.0.12 まで）は premise P = Gregorian with {…} と
                // @Gregorian で掛からなかった（還流 2026-10-26 緊急便・ADR-51 改訂 1）。利用側 premise の
                // 同名再定義（派生 with の上書きを含む＝別の decl）には掛からない
                // since／before も同じ検査（2026-10-24・レビュー所見）。段の形と呼び出し形（evalCall）で 1 か所＝checkStdlibSugarArgs
                this.checkStdlibSugarArgs(stage.name, binding.decl, locals, stream);
                // 糖衣右辺も呼び出し側 locals 鎖を遮断（ADR-53 の同一原則——実引数は遮断前の env で評価済み）
                const base = { ...(binding.premise ? { ...env, premise: binding.premise } : env),
                    locals: null, parent: null };
                const defEnv = childEnv(base, locals);
                const prevSevered = this.severedLocalsEnv;
                this.severedLocalsEnv = this.severedLocalsEnv ?? env; // 最外の遮断点＝ユーザーのラムダ変数が居る env を保持（ネストで上書きしない）
                try {
                    return this.applyTransform(binding.decl.rhs, defEnv, stream);
                }
                finally {
                    this.severedLocalsEnv = prevSevered;
                }
            }
        }
    }
    /** 糖衣右辺の変換適用: 基底 B（s => s |> …）とポイントフリー略記 A の両方（§4.8） */
    applyTransform(rhs, env, stream) {
        if (rhs.t === 'lambda') { // 基底 B
            const v = this.applyValue({ k: 'lambda', params: rhs.params, body: rhs.body, env }, [stream], env);
            return this.toStream(v);
        }
        if (rhs.t === 'pipe') { // 略記 A: 先頭段から合成
            let s = this.applyTransform(rhs.head, env, stream);
            for (const st of rhs.stages)
                s = this.applyStage(s, st, env);
            return s;
        }
        if (rhs.t === 'call' && rhs.callee.t === 'name') {
            return this.applyStage(stream, { name: rhs.callee.name, args: rhs.args }, env);
        }
        if (rhs.t === 'name') {
            return this.applyStage(stream, { name: rhs.name, args: [] }, env);
        }
        this.err('糖衣の右辺を変換として適用できない（生成子を含む糖衣は生成子位置で使う）');
    }
    /** 評価範囲 [from, to) の内側にあった点が段（roll・shift・snapTo）で外側へ動いたとき警告（window-clip）。
     *  意味論は §7.8 の切り取り（範囲外の点は出力に含まれない）で不変——月単位で評価する運用者に「発火が消えた」と
     *  見える形を黙らせない（手当て (b)・2026-09-29 裁定・1.0 追補 22）。実体化地平線（to+400 日）の話は
     *  horizon-clip（ADR-37 判断 8）＝別物。範囲外→範囲外（実体化域の点）は対象外 */
    windowClip(op, p, q) {
        const inWin = (x) => x >= this.rt.fromMs && x < this.rt.toMs;
        if (inWin(p) && !inWin(q)) {
            this.rt.warnings.push(`window-clip: ${op} ${this.rt.fmt(p)} → ${this.rt.fmt(q)}`
                + '（評価範囲 [from, to) の外へ動いた点は出力に含まれない——範囲を広げて評価する。§7.8）');
        }
    }
    /** 実体化の見積もりが上限を越えたときの診断（F137・F147）。上限値は処理系のもの——言語の上限ではない。
     *  strideBy は全列挙（門）か範囲内の切り出しの個数が上限を越えたときに出す。個数は to+400 日までの見積もり（≥ 実体化しようとした個数） */
    tooManyPoints(op, estimate, limit) {
        this.err(`${op}: 点が多すぎて実体化できない（紀元または from: から計算範囲の端 to+400 日まで約 ${Math.ceil(estimate).toLocaleString('en-US')} 個`
            + `——参照実装の実体化の上限 ${limitDesc(limit)}。幅を粗くするか、from: と評価範囲を近づける。言語の上限ではない）`);
    }
    /** 範囲内の切り出し（出口・take／takeLast）の点数が上限を越えたときの診断（2026-10-30 機械レビュー所見 1・2）。個数は実際に切り出す点数＝
     *  評価範囲内の点なので、誘導は「評価範囲を狭める」（from: を近づけても減らない）。上限値は処理系のもの——言語の上限ではない */
    tooManyInRange(op, count, limit) {
        this.err(`${op}: 評価範囲内の点が多すぎて実体化できない（約 ${Math.ceil(count).toLocaleString('en-US')} 個`
            + `——参照実装の出力の上限 ${limitDesc(limit)}。幅を粗くするか、評価範囲を狭める。言語の上限ではない）`);
    }
    /** 選択子が回す窓（点の属する窓）の数が上限を越えたときの診断（2026-10-29 所見 2・4＝註釈由来の窓は数えないので紀元からの個数ではない） */
    tooManyWindows(op, n) {
        this.err(`${op}: 点の属する窓が多すぎて実体化できない（約 ${n.toLocaleString('en-US')} 個——参照実装の実体化の上限 `
            + `${limitDesc(this.rt.limits.gridWindows)}。幅を粗くするか、評価範囲を狭める。言語の上限ではない）`);
    }
    /** 前文メンバー roll:（spec §3.3＝ロール規約の畳み込み・1.0.2 で実装）: 規約の位置引数が無いときの既定 */
    rollMember(env) {
        const m = env.members.get('roll');
        if (!m)
            this.err('roll は規約が必要（I3）——位置引数で Following/Preceding を書くか前文で roll: を宣言');
        return typeof m === 'string' ? { t: 'name', name: m } : m;
    }
    axisMember(env, op) {
        const m = env.members.get('axis');
        if (!m)
            this.err(`${op}: 軸がない（on:/unit: を書くか前文で axis: を宣言。§3.3 は宣言必須）`);
        return typeof m === 'string' ? { t: 'name', name: m } : m;
    }
    // ---------- 型の取り出し・変換 ----------
    toStream(v, name) {
        if (isObj(v)) {
            if (v.k === 'stream')
                return v;
            if (v.k === 'windows') {
                return { k: 'stream', pts: v.units.filter(p => p < this.rt.computeEnd),
                    wins: [{ name: name ?? v.name, iv: v.iv, labelFn: v.labelFn, grain: v.grain, ann: [] }],
                    align: v.grain, ann: [], endless: true };
            }
            if (v.k === 'table') {
                // 覆域の補集合＝範囲外註釈（ADR-37 判断 1）。参照は被覆サマリにも記録（判断 7 (b)）
                this.registerCoverage(v.src ?? '(無名テーブル)', v.covDesc, v.covIv, v.concluded, v.asof, v.domain);
                return { k: 'stream', pts: v.pts.slice(), wins: [], align: v.align, ann: this.tableAnn(v),
                    endless: false };
            }
            if (v.k === 'point')
                return { k: 'stream', pts: [v.ms], wins: [], align: null, ann: [], endless: false };
            if (v.k === 'instant')
                this.err('everyInstant は strideBy(w, from:) と併用する（参照実装の制限）');
        }
        this.err(`時間ストリームではない: ${kindOf(v)}`
            + (Array.isArray(v) && v.length === 0 ? '（空リストは covering: を付ければ空テーブル。ADR-45）' : ''));
    }
    /** snapTo/within の対象窓の要素グリッド（ADR-36 判断 2 の「要素グリッド」）。
     *  windows＝生成連鎖の grain・窓つきストリーム＝最内窓の grain（segmentBy はマーカーの整列） */
    winGrainOf(v) {
        if (isObj(v)) {
            if (v.k === 'windows')
                return v.grain;
            if (v.k === 'stream' && v.wins.length > 0)
                return v.wins[v.wins.length - 1].grain ?? null;
        }
        return null;
    }
    /** 窓列が市民日そのもの（幅 1d・位相 0・日内オフセット 0 の市民グリッドのセル）なら、その tz を返す（F144）。
     *  month など日を束ねた窓は grain が同じ day グリッドを指すので、実体化済みの両端のセル幅で見分ける */
    civilDayGridOf(v, w) {
        if (!isObj(v) || v.k !== 'windows' || w.length === 0)
            return null;
        const g = v.grain;
        if (!g || g.kind !== 'civil' || g.step !== 1 || g.off !== 0 || !g.tz)
            return null;
        const tz = getTz(g.tz);
        const isDay = (x) => tz.floorToDay(x.start) === x.start && tz.addCivilDays(x.start, 1) === x.end;
        return isDay(w[0]) && isDay(w[w.length - 1]) ? tz : null;
    }
    /** 対象窓列の実体化下限＝窓 tz の紀元の市民日開始（紀元は tz 相対＝ADR-33。F107）。
     *  市民グリッド以外（経過・整列なし）は実行既定 tz の紀元（従来判定）に落とす——
     *  anchored grid の位相による頭の切り欠き（紀元以後・窓なし）は従来どおり③硬エラー側 */
    windowFloorOf(v) {
        const g = this.winGrainOf(v);
        return g && g.kind === 'civil' && g.tz ? getTz(g.tz).civilDayStart(1970, 1, 1) : this.rt.epoch;
    }
    toPoints(v) {
        return this.toStream(v).pts;
    }
    windowsOf(v) {
        if (isObj(v) && v.k === 'windows')
            return v;
        this.err(`窓（パーティション）ではない: ${kindOf(v)}`);
    }
    /** split の親・by: の受理（ADR-48）: パーティション窓に加え、規則マーカー由来の実効パーティション
     *  （覆域註釈のない segmentBy 製窓列＝within が受けるものの部分集合）を受ける。
     *  データ由来（covering 付き）マーカーの窓列は受理しない——覆域編集で g(i) の序数が動く
     *  （関数 g には labels: の同長性検査に相当する防波堤が無い）。empties: drop の親（非連続）も不可。 */
    splitWindowsOf(v, role) {
        if (isObj(v) && v.k === 'windows')
            return v;
        if (isObj(v) && v.k === 'stream' && v.wins.length > 0) {
            const top = v.wins[v.wins.length - 1];
            if (top.ann.length > 0) {
                this.err(`split(${role}): データ由来（covering 付き）マーカーの窓列は受理しない——覆域の`
                    + '編集で g の引く序数が黙って動く（規則マーカーの窓列か segmentBy 正準形へ。ADR-48）');
            }
            // 算術グリッドは構成上 elem(i).end === elem(i+1).start——添字走査は上限に掛からず grid 1s で 37 分スピンしていた（2026-10-29 所見 5）
            if (!arithOf(top.iv))
                for (let i = 1; i < top.iv.length; i++) {
                    if (top.iv[i].start !== top.iv[i - 1].end) {
                        this.err(`split(${role}): 窓列が連続でない（empties: drop の親は受理しない——空窓の除去が`
                            + '序数を詰める。keep/error へ。ADR-48）');
                    }
                }
            return { k: 'windows', iv: top.iv, units: ptPlain(v.pts).slice(), labelFn: top.labelFn, grain: top.grain ?? null };
        }
        this.err(`窓（パーティション）ではない: ${kindOf(v)}${isObj(v) && v.k === 'cycle'
            ? '（cycle は並列ラベル束——分割対象の窓列ではない。ADR-48）' : ''}`);
    }
    /** 窓相当（windows・cycle・窓つきストリーム）から区間列を得る */
    intervalsOf(v, env) {
        if (isObj(v)) {
            if (v.k === 'windows')
                return v.iv;
            if (v.k === 'cycle')
                return v.iv;
            if (v.k === 'stream' && v.wins.length > 0)
                return v.wins[v.wins.length - 1].iv;
        }
        this.err(`窓として使えない値: ${kindOf(v)}`);
    }
    checkPartition(iv, name) {
        if (arithOf(iv))
            return; // 算術グリッドは構成上の分割（隣接・隙間なし）
        for (let i = 1; i < iv.length; i++) {
            if (iv[i].start !== iv[i - 1].end) {
                this.rt.warnings.push(`I5: 窓 ${name} は連続でない（${this.rt.fmt(iv[i - 1].end)} 付近）`);
                return;
            }
        }
    }
    // ---------- プリミティブ取り出し ----------
    num(v) {
        if (typeof v === 'number')
            return v;
        this.err(`数値ではない: ${kindOf(v)}`);
    }
    bool(v) {
        if (typeof v === 'boolean')
            return v;
        this.err(`論理値ではない: ${kindOf(v)}`);
    }
    sym(v) {
        if (typeof v === 'string')
            return v;
        this.err(`ラベルではない: ${kindOf(v)}`);
    }
    point(v) {
        if (isObj(v) && v.k === 'point')
            return v.ms;
        if (isObj(v) && v.k === 'time') {
            this.err('単独時刻リテラルは strideBy(1d, from:)（壁時計 tick）の位置でのみ使える——'
                + 'ここでは日付つきの日時リテラルで錨を明示する（ADR-51）');
        }
        this.err(`時点ではない: ${kindOf(v)}`);
    }
    err(msg) {
        throw new KairosError(msg);
    }
    /** core 語の再定義（§4.8）。1.1 以降の追加語には予約語の規約（ADR-54 判断 8）の誘導＝改名の案内を添える */
    coreRedefErr(name) {
        const since = WORDS_SINCE_1_1.has(name)
            ? `——${name} は 1.1 で追加した語（予約語）。利用側の束縛は別の名に改名する（ADR-54 判断 8）` : '';
        this.err(`core 語 ${name} の再定義は静的エラー（§4.8）${since}`);
    }
    /** stdlib の定義そのものか＝登録時に捕捉した decl の集合（Runtime.stdlibDecls）への所属。呼び出し時に premises.get('Gregorian') を名指しで
     *  引く判定は、利用側の premise Gregorian {…} 再定義で利用者の定義に掛かり、@Fiscal 配下の本物の stdlib 定義に掛からなくなっていた
     *  （2026-10-29 所見 8）。派生 with で上書きした同名束縛は別の decl＝利用側が勝つ既存挙動 */
    isStdlibDecl(decl) { return this.rt.stdlibDecls.has(decl); }
    /** 標準糖衣 at／since／before の名指し検査（段の形と呼び出し形の共通経路・2026-10-29 所見 9）。stdlib の定義そのもの（decl の同一性）に
     *  限る＝利用側 premise の同名再定義（派生 with の上書きを含む）は利用側の定義のまま（§4.8・ADR-51 改訂 1）。
     *  at（ADR-51 追記＝還流第 15 便 (a)(c)）: 展開形は入力 s を述語として読み直すため、窓と anchor 引数の逸脱が黙って誤結果になる——展開前に塞ぐ。
     *  since／before（2026-10-24）: 展開 filter(t => t >= p) は点が流れたときにしか ord() を通らず、列が空だと単独時刻や型違いの p が黙って通っていた。
     *  返り値＝検査した語（stdlib の定義でなければ undefined） */
    checkStdlibSugarArgs(name, decl, locals, stream) {
        if (!this.isStdlibDecl(decl))
            return undefined;
        if (name === 'at') {
            if (stream && stream.wins.length > 0)
                this.atWindowedErr();
            const p0 = decl.params[0];
            const a0 = p0 ? locals.get(p0.name) : undefined;
            if (!(a0 !== undefined && isObj(a0) && a0.k === 'time')) {
                this.err('at: 引数は単独時刻リテラル（Thh:mm）のみ——日付つきの錨は前方専用で anchor より'
                    + '前の点が黙って空になる（anchor 引数形は不採＝ADR-51 判断 8）。日の調整は日の層で: '
                    + 'shift(±k, unit: day) |> at(Thh:mm)');
            }
            return 'at';
        }
        if (name === 'since' || name === 'before') {
            this.checkSinceBeforeArg(name, locals.get(decl.params[0].name));
            return name;
        }
        return undefined;
    }
    atWindowedErr() {
        this.err('at: 窓付き入力は取らない——展開形は入力の窓を引き継がない（通し数えや選択子の'
            + '型エラーに化ける）。窓は at の後で切る: … |> at(Thh:mm) |> within(…)（外延同値。ADR-51 追記）');
    }
    /** 射影語の引数＝位置引数 n 個に固定（2026-10-29）: 名前付き引数は位置で数えず「名前付き」を理由に止める（labelOrdinal・bindParams と同じ規則。所見 10） */
    positionalArity(e, name, n, sig) {
        if (e.args.some(a => a.name))
            this.err(`${name}: 名前付き引数は受け取らない——位置引数 ${n} 個${sig}`);
        if (e.args.length !== n)
            this.err(`${name}: 引数は ${n} つ${sig}（渡されたのは ${e.args.length} 個）`);
    }
    /** since(p)／before(p) の p＝日付つきの日時リテラル（時点）。単独時刻は ADR-51 の誘導（ord() と同じ趣旨・呼び出し時に） */
    checkSinceBeforeArg(name, p) {
        if (p !== undefined && isObj(p) && p.k === 'time') {
            this.err(`${name}(p) の p に単独時刻リテラルは渡せない——単独時刻リテラルは strideBy(1d, from:)（壁時計 tick）の位置でのみ使える。`
                + '日付つきの日時リテラルで錨を明示する（ADR-51・ADR-55）');
        }
        if (!(p !== undefined && isObj(p) && p.k === 'point')) {
            this.err(`${name}(p) の p は日付つきの日時リテラル（時点）: ${p === undefined ? '（なし）' : this.typeName(p)} が渡された（ADR-55）`);
        }
    }
    /** 1.1 以降に追加した stdlib 語（since／before）と同名の利用側 top-level 束縛（ADR-55 判断 8）。1.0 の stdlib 語（at 等）は
     *  黙って覆う既存挙動のまま＝ここは WORDS_SINCE_1_1 の語だけ */
    reservedWordErr(name) {
        this.err(`${name} は 1.1 で追加した語（予約語・stdlib の標準糖衣）——同名の利用側 top-level 束縛は静的エラー（§4.8）。`
            + `利用側の束縛は別の名に改名する（ADR-55 判断 8）`);
    }
    /** 解決値の契約違反（昇順・覆域の包含・labels の同長と値域・形）は供給側の責任＝SupplyError（CLI／MCP の error.kind は supply。1.0 追補 28） */
    supplyErr(msg) {
        throw new SupplyError(msg);
    }
}
