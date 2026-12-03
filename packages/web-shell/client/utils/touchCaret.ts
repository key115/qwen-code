/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Caret math for the touch editing-row keys. Use Intl.Segmenter for true
// grapheme boundaries when available. The fallback walks code points without
// splitting valid surrogate pairs; it does not synthesize full clusters.
// Vertical navigation uses the *displayed* lines: a long
// paragraph soft-wraps, and the keys must move between those visual lines the
// way the native arrow keys do, not between '\n' separators only.
//
// 日本語
// タッチ端末向け編集行キー（入力欄の上に出る ←→↑↓ などのボタン）のためのキャレット（カーソル位置）計算。
// 利用可能なら Intl.Segmenter を使って本物の書記素（grapheme。見た目上の 1 文字）境界を求める。
// フォールバックではコードポイント単位で進み、正しいサロゲートペアは分割しないが、
// 結合文字列全体（クラスター）までは合成しない。
// 上下移動は「表示上の」行を使う: 長い段落はソフトラップ（自動折り返し）されるので、キーは
// ネイティブの矢印キーと同じように見た目の行の間を移動しなければならず、'\n' 区切りだけで動いてはいけない。
//
// 【補足】このファイルの役割（続き）: 呼び出し元は hooks/useComposerCore.ts（入力欄の中核フック）。
// textarea の中で折り返し後の行位置はブラウザ API から直接取れないため、textarea と同じスタイルの
// 不可視 div（mirror）を画面外に作り、そこで文字の位置（getBoundingClientRect）を測って見た目の行を求める。
// 用語: offset = 文字列内の位置（UTF-16 コード単位）、論理行 = '\n' で区切られた行、
// 表示行（visual line）= 折り返しを含めて画面に見える行。

// 【補足】Intl.Segmenter のうち使う部分だけを自前で型定義している。TypeScript の lib 設定によっては
// Intl.Segmenter の型が無いため、型に依存せず存在確認してから使えるようにしている。
interface GraphemeSegmenter {
  segment(text: string): Iterable<{ index: number }>;
}

type SegmenterCtor = new (
  locales?: string,
  options?: { granularity: 'grapheme' },
) => GraphemeSegmenter;

// 【補足】Intl.Segmenter のコンストラクター（クラス）が存在すれば返す。古いブラウザでは undefined。
function segmenterCtor(): SegmenterCtor | undefined {
  const intl = Intl as unknown as { Segmenter?: SegmenterCtor };
  return typeof intl.Segmenter === 'function' ? intl.Segmenter : undefined;
}

/** Grapheme start offsets, always ending with text.length. （各書記素の開始位置の配列。末尾は常に text.length） */
// 【補足】例: 'a👍b' → [0, 1, 3, 4]（👍 は UTF-16 で 2 コード単位）。家族の絵文字のような結合文字列も
// Segmenter があれば 1 文字として扱われ、カーソルが絵文字の途中に入らない。
export function graphemeBoundaries(text: string): number[] {
  const boundaries: number[] = [0];
  const Ctor = segmenterCtor();
  if (Ctor) {
    for (const segment of new Ctor(undefined, {
      granularity: 'grapheme',
    }).segment(text)) {
      if (segment.index > 0) boundaries.push(segment.index);
    }
  } else {
    // Code-point fallback: still never splits a surrogate pair.
    // （訳）コードポイント単位のフォールバック: それでもサロゲートペアは決して分割しない。
    // 【補足】0xD800–0xDBFF が上位サロゲート、0xDC00–0xDFFF が下位サロゲート。組なら 2 単位まとめて進む。
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      if (
        code >= 0xd800 &&
        code <= 0xdbff &&
        i + 1 < text.length &&
        text.charCodeAt(i + 1) >= 0xdc00 &&
        text.charCodeAt(i + 1) <= 0xdfff
      ) {
        i += 1;
      }
      if (i + 1 < text.length) boundaries.push(i + 1);
    }
  }
  if (boundaries[boundaries.length - 1] !== text.length) {
    boundaries.push(text.length);
  }
  return boundaries;
}

// 【補足】caret より後ろの最初の書記素境界（→キーで 1 文字進んだ位置）。
export function nextGraphemeBoundary(text: string, caret: number): number {
  for (const boundary of graphemeBoundaries(text)) {
    if (boundary > caret) return boundary;
  }
  return text.length;
}

// 【補足】論理行（'\n' 区切り）の開始位置の配列。例: 'ab\ncd' → [0, 3]。
export function logicalLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\n') starts.push(i + 1);
  }
  return starts;
}

// 【補足】caret が何行目にあるか（lineStarts の中で caret 以下の最後の要素の添字）。
export function lineIndexAt(lineStarts: number[], caret: number): number {
  let index = 0;
  for (let i = 0; i < lineStarts.length; i += 1) {
    if (lineStarts[i] <= caret) index = i;
    else break;
  }
  return index;
}

/**
 * Content end of a displayed line. An explicit newline is skipped, but a
 * soft-wrap boundary has no separator to skip: subtracting one there would
 * chop the final grapheme of the wrapped line (splitting a surrogate pair).
 *
 * 日本語
 * 表示行の内容の終わり位置。明示的な改行はスキップするが、ソフトラップの境界にはスキップすべき
 * 区切り文字が無い: そこで 1 を引くと、折り返された行の最後の書記素を切り落としてしまう
 * （サロゲートペアを分割してしまう）。
 */
export function lineContentEnd(
  text: string,
  lineStarts: number[],
  index: number,
): number {
  if (index + 1 >= lineStarts.length) return text.length;
  const next = lineStarts[index + 1];
  return text[next - 1] === '\n' ? next - 1 : next;
}

/** Grapheme column of caret within its line. （行内でのキャレットの書記素単位の列番号） */
// 【補足】上下移動で「同じ列」に移るために使う。UTF-16 の位置ではなく見た目の文字数で数える。
export function caretGraphemeColumn(
  text: string,
  caret: number,
  lineStarts: number[],
): number {
  const index = lineIndexAt(lineStarts, caret);
  const lineStart = lineStarts[index];
  const lineEnd = lineContentEnd(text, lineStarts, index);
  const boundaries = graphemeBoundaries(text.slice(lineStart, lineEnd));
  const column = caret - lineStart;
  let count = 0;
  for (const boundary of boundaries) {
    if (boundary >= column) break;
    count += 1;
  }
  return count;
}

/** Offset of the given grapheme column within a line, clamped to its length. （行内の指定した書記素列に対応する位置。行の長さで頭打ちにする） */
// 【補足】移動先の行が短ければ行末に止まる（ネイティブの上下キーと同じ挙動）。
export function offsetAtGraphemeColumn(
  text: string,
  lineStart: number,
  lineEnd: number,
  column: number,
): number {
  const boundaries = graphemeBoundaries(text.slice(lineStart, lineEnd));
  const clamped = Math.min(column, boundaries.length - 1);
  return lineStart + boundaries[clamped];
}

// 【補足】textarea ごとの mirror のキャッシュ。text と fingerprint（レイアウトに影響する値の要約）が
// 同じなら作り直さず再利用する。node は mirror 内のテキストノード（Range で位置を測る対象）。
interface MirrorCache {
  text: string;
  fingerprint: string;
  mirror: HTMLDivElement;
  node: Text;
}

/** Inputs and font readiness that determine the mirrored wrapping layout. （mirror の折り返しレイアウトを決める入力値とフォントの読み込み状態） */
// 【補足】textarea から mirror にコピーする CSS プロパティ。これらが一致しないと折り返し位置がずれる。
const MIRRORED_STYLE_PROPERTIES = [
  'font',
  'fontSize',
  'fontFamily',
  'fontWeight',
  'letterSpacing',
  'wordSpacing',
  'lineHeight',
  'tabSize',
  'textIndent',
  'paddingTop',
  'paddingRight',
  'paddingBottom',
  'paddingLeft',
  'borderTopWidth',
  'borderRightWidth',
  'borderBottomWidth',
  'borderLeftWidth',
] as const;

// 【補足】textarea の「内容が折り返される幅」を求める。clientWidth を直接使わないのは、
// CSS transform（拡大縮小）の影響を受けないレイアウト上の幅（getComputedStyle の width）を基準にしたいため。
// box-sizing に応じて padding / border / スクロールバー幅を足し引きし、clientWidth 相当（padding 込み、
// border とスクロールバーを除く）に揃える。
function measureTouchClientWidth(el: HTMLTextAreaElement): number {
  const style = window.getComputedStyle(el);
  const layoutWidth = Number.parseFloat(style.width);
  // Computed width belongs to layout, not the transformed painted rect.
  // （訳）計算済みの width はレイアウト上の値で、transform 後に描画された矩形の値ではない。
  if (!Number.isFinite(layoutWidth)) return el.clientWidth;
  const borderWidth =
    (parseFloat(style.borderLeftWidth) || 0) +
    (parseFloat(style.borderRightWidth) || 0);
  const scrollbarWidth = Math.max(
    0,
    el.offsetWidth - el.clientWidth - borderWidth,
  );
  const paddingWidth =
    style.boxSizing === 'content-box'
      ? (parseFloat(style.paddingLeft) || 0) +
        (parseFloat(style.paddingRight) || 0)
      : 0;
  // content-box width already excludes a native scrollbar track.
  // （訳）content-box の width はネイティブのスクロールバー領域をすでに含まない。
  return Math.max(
    0,
    layoutWidth +
      paddingWidth -
      (style.boxSizing === 'border-box' ? borderWidth + scrollbarWidth : 0),
  );
}

// 【補足】レイアウトに影響する値（幅、各スタイル、フォント読み込み状態）を JSON 文字列にまとめた「指紋」。
// これが変わったら mirror を作り直す（フォント読み込み完了で文字幅が変わる場合にも対応）。
export function touchLayoutFingerprint(el: HTMLTextAreaElement): string {
  const style = window.getComputedStyle(el);
  return JSON.stringify([
    measureTouchClientWidth(el),
    ...MIRRORED_STYLE_PROPERTIES.map((property) => style[property]),
    document.fonts?.status ?? '',
  ]);
}

// 【補足】WeakMap はキー（textarea）への弱参照で値を持つ Map。textarea が DOM から消えて
// GC されればキャッシュも自動的に解放される（Java の WeakHashMap に相当）。
const mirrorCache = new WeakMap<HTMLTextAreaElement, MirrorCache>();

/**
 * Build (or reuse) a mirror replicating the textarea's wrapping styles. The
 * mirror is cached by text and layout fingerprint, so an unchanged layout
 * reuses its measurement instead of rebuilding it for each keypress.
 * Measuring line tops never enumerates the whole draft —
 * `topAt` answers in O(log n) binary searches around the caret instead of a
 * per-grapheme rect loop, which would block the key handler on long drafts.
 *
 * 日本語
 * textarea の折り返し関連スタイルを複製した mirror を作る（または再利用する）。mirror はテキストと
 * レイアウトの指紋でキャッシュされるので、レイアウトが変わらなければキーを押すたびに作り直さず
 * 測定結果を再利用できる。行の上端を測るときに下書き全体を列挙することはない —
 * 書記素ごとに矩形を測るループ（長い下書きではキー処理をブロックしてしまう）の代わりに、
 * `topAt` を使ってキャレット周辺を O(log n) の二分探索で調べる。
 */
function getMirror(el: HTMLTextAreaElement, text: string): MirrorCache | null {
  const width = measureTouchClientWidth(el);
  if (typeof document === 'undefined' || width <= 0) return null;
  const fingerprint = touchLayoutFingerprint(el);
  const cached = mirrorCache.get(el);

  if (cached && cached.text === text && cached.fingerprint === fingerprint) {
    return cached;
  }
  // Never abandon a superseded mirror in the document: it would hold a full
  // copy of that old draft for the life of the page. One live mirror per
  // textarea, discarded on clear/unmount via discardMirror.
  // （訳）置き換えられた古い mirror を document に放置しない: ページが続く限り古い下書きの完全なコピーを
  // 抱え続けることになる。textarea ごとに生きている mirror は 1 つだけで、クリア/アンマウント時に
  // discardMirror で破棄する。
  // 【補足】以下で mirror を画面外（left: -99999px）に不可視で配置し、折り返し規則（pre-wrap 等）を
  // textarea と同じにする。
  cached?.mirror.remove();
  mirrorCache.delete(el);
  const style = window.getComputedStyle(el);
  const mirror = document.createElement('div');
  mirror.setAttribute('aria-hidden', 'true');
  mirror.setAttribute('data-web-shell-caret-mirror', 'true');
  mirror.style.position = 'fixed';
  mirror.style.left = '-99999px';
  mirror.style.top = '0';
  mirror.style.visibility = 'hidden';
  mirror.style.pointerEvents = 'none';
  mirror.style.boxSizing = 'border-box';
  mirror.style.whiteSpace = 'pre-wrap';
  mirror.style.overflowWrap = 'break-word';
  mirror.style.wordBreak = 'normal';
  // clientWidth includes padding but excludes borders; the outer border-box
  // width needs exactly those two border tracks, not another copy of padding.
  // （訳）clientWidth は padding を含み border を含まない。外側の border-box 幅には、padding をもう一度
  // 足すのではなく、左右 2 本の border の幅だけを足せばよい。
  mirror.style.width = `${
    width +
    (parseFloat(style.borderLeftWidth) || 0) +
    (parseFloat(style.borderRightWidth) || 0)
  }px`;
  for (const property of MIRRORED_STYLE_PROPERTIES) {
    mirror.style[property] = style[property];
  }
  mirror.style.borderStyle = 'solid';
  mirror.style.borderColor = 'transparent';
  // A trailing '\n' only renders its empty line box when something follows
  // it; the zero-width sentinel makes the last visual line measurable.
  // （訳）末尾の '\n' は、後ろに何かがある場合にしか空の行ボックスを描画しない。ゼロ幅の目印文字
  // （\u200b = ゼロ幅スペース）を足すことで、最後の表示行を測定できるようにする。
  const node = document.createTextNode(
    text.endsWith('\n') ? `${text}\u200b` : text,
  );
  mirror.appendChild(node);
  document.body.appendChild(mirror);
  const entry: MirrorCache = { text, fingerprint, mirror, node };
  mirrorCache.set(el, entry);
  return entry;
}

/** Drop a textarea's mirror node and its cached draft text. （textarea の mirror ノードとキャッシュした下書きテキストを破棄する） */
export function discardMirror(el: HTMLTextAreaElement | null): void {
  if (!el) return;
  mirrorCache.get(el)?.mirror.remove();
  mirrorCache.delete(el);
}

/** Layout top of the displayed line containing offset. （offset を含む表示行の、レイアウト上の上端座標） */
// 【補足】同じ表示行の文字は top が同じになるので、top の比較で「同じ行か」「次の行か」を判定できる。
function topAt(cache: MirrorCache, text: string, offset: number): number {
  if (cache.node.length === 0) return 0;
  let o = offset;
  if (o >= text.length) o = cache.node.length - 1;
  // A consecutive newline owns an empty row; do not measure the prior row.
  // （訳）連続する改行は空の行を持つので、その前の行を測ってはいけない。
  // 【補足】単独の '\n' 自体は前の行の末尾にあるため、その直前の文字で測る。
  else if (text[o] === '\n' && o > 0 && text[o - 1] !== '\n') o = o - 1;
  // Character rect, not a collapsed caret: a collapsed range at a wrap
  // boundary reports the previous line's end (upstream affinity).
  // （訳）幅 0 のキャレット位置ではなく、1 文字分の矩形を測る: 折り返し境界での幅 0 の Range は
  // 前の行の末尾を報告してしまう（上流側への親和性 = upstream affinity）。
  const range = document.createRange();
  range.setStart(cache.node, o);
  range.setEnd(cache.node, Math.min(o + 1, cache.node.length));
  const top = range.getBoundingClientRect().top;
  range.detach();
  return top;
}

/** First offset in [lo, hi] whose line top >= target (tops are monotonic). （[lo, hi] の中で行の上端が target 以上になる最初の位置。上端は単調増加） */
// 【補足】offset が増えると top は減らない（単調）ので二分探索できる。0.5px の許容誤差は小数座標の丸め対策。
// `>>> 1` は符号なし右シフトで、(lo + hi) / 2 の切り捨てを高速・安全に求める慣用句。
function firstAtLeast(
  cache: MirrorCache,
  text: string,
  lo: number,
  hi: number,
  target: number,
): number {
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (topAt(cache, text, mid) >= target - 0.5) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/** First offset in [lo, hi] whose line top > target. （[lo, hi] の中で行の上端が target より大きくなる最初の位置＝次の表示行の開始） */
function firstAbove(
  cache: MirrorCache,
  text: string,
  lo: number,
  hi: number,
  target: number,
): number {
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (topAt(cache, text, mid) > target + 0.5) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/**
 * Displayed line starts around the caret: previous visual line (if any),
 * current visual line and next visual line. Only these boundaries are
 * measured — the up/down keys move one line per press, so the array need
 * not enumerate the whole draft. Falls back to all logical lines when
 * layout is unavailable (jsdom).
 *
 * 日本語
 * キャレット周辺の表示行の開始位置: 前の表示行（あれば）、現在の表示行、次の表示行。
 * 測定するのはこれらの境界だけ — 上下キーは 1 回で 1 行しか動かないので、配列で下書き全体を
 * 列挙する必要はない。レイアウトが使えない場合（jsdom のテスト環境など）はすべての論理行にフォールバックする。
 *
 * 【補足】手順:
 *   1. キャレットがある論理行の範囲 [logicalStart, logicalEnd] を求める
 *   2. キャレットの top と同じ top を持つ最初の位置 = 現在の表示行の開始（二分探索）
 *   3. 前の表示行: 同じ論理行内で折り返されていればその 1 つ前の表示行、論理行の先頭なら前の論理行の最後の表示行
 *   4. 次の表示行: 同じ論理行内で続きがあれば次の折り返し位置、無ければ次の論理行の先頭。
 *      さらに次の表示行の「終わり」も加え、移動先の行の長さを正しく制限できるようにする
 *   5. 重複を除いて昇順に並べて返す
 * 呼び出し側（useComposerCore.ts）は、この配列と caretGraphemeColumn / offsetAtGraphemeColumn を組み合わせて
 * 「1 行上/下の同じ列」の位置を計算する。
 */
export function visualLineStartsAround(
  el: HTMLTextAreaElement,
  text: string,
  caret: number,
): number[] {
  const logicalStarts = logicalLineStarts(text);
  const cache = getMirror(el, text);
  if (!cache) return logicalStarts;
  const index = lineIndexAt(logicalStarts, caret);
  const logicalStart = logicalStarts[index];
  const logicalEnd =
    index + 1 < logicalStarts.length
      ? logicalStarts[index + 1] - 1
      : text.length;
  const top = topAt(cache, text, caret);
  const currentStart = firstAtLeast(cache, text, logicalStart, caret, top);
  const starts: number[] = [];
  if (currentStart > logicalStart) {
    const prevTop = topAt(cache, text, currentStart - 1);
    starts.push(
      firstAtLeast(cache, text, logicalStart, currentStart - 1, prevTop),
    );
  } else if (index > 0) {
    // The current visual line opens this logical line; the previous visual
    // line is the last of the preceding logical line.
    // （訳）現在の表示行がこの論理行の先頭なので、前の表示行は 1 つ前の論理行の最後の表示行になる。
    const prevTop = topAt(cache, text, logicalStarts[index] - 1);
    starts.push(
      firstAtLeast(
        cache,
        text,
        logicalStarts[index - 1],
        logicalStarts[index] - 1,
        prevTop,
      ),
    );
  }
  starts.push(currentStart);
  const lastTop = topAt(cache, text, logicalEnd);
  if (top < lastTop - 0.5) {
    const nextStart = firstAbove(cache, text, caret + 1, logicalEnd, top);
    starts.push(nextStart);
    // The next visual line also needs its own end boundary: without it the
    // target-line clamp would read to the end of the whole document.
    // （訳）次の表示行にも自身の終わりの境界が必要: それが無いと、移動先の行での列の頭打ちが
    // 文書全体の末尾まで読んでしまう。
    const nextTop = topAt(cache, text, nextStart);
    const nextEnd =
      nextTop < lastTop - 0.5
        ? firstAbove(cache, text, nextStart + 1, logicalEnd, nextTop)
        : logicalEnd;
    if (nextEnd > nextStart) starts.push(nextEnd);
  } else if (index + 1 < logicalStarts.length) {
    const nextStart = logicalStarts[index + 1];
    starts.push(nextStart);
    // A wrapped next logical line must contribute its opening displayed line
    // too, or Down skips straight into a later wrap. Otherwise the sentinel
    // after a logical line is the *start* of the line after next, not next-1:
    // an empty next line is zero-length, and next-1 would collapse onto
    // nextStart and drop the boundary entirely.
    // （訳）折り返された次の論理行も、その最初の表示行を加えなければならない。そうしないと Down キーで
    // 後ろの折り返し行まで飛んでしまう。それ以外の場合、論理行の後の目印は「その次の次の行の開始」であって
    // 「次の行の開始 - 1」ではない: 空の次の行は長さ 0 なので、- 1 すると nextStart と重なり、
    // 境界がまるごと消えてしまう。
    const nextTop = topAt(cache, text, nextStart);
    const nextLogicalEnd =
      index + 2 < logicalStarts.length
        ? logicalStarts[index + 2] - 1
        : text.length;
    const nextEnd =
      nextLogicalEnd > nextStart &&
      nextTop < topAt(cache, text, nextLogicalEnd) - 0.5
        ? firstAbove(cache, text, nextStart + 1, nextLogicalEnd, nextTop)
        : index + 2 < logicalStarts.length
          ? logicalStarts[index + 2]
          : text.length;
    if (nextEnd > nextStart) starts.push(nextEnd);
  } else if (caret < text.length) {
    // The document-end sentinel bounds the current line, but it must not
    // become a pseudo line start when the caret sits on it — otherwise the
    // caret reads as column 0 of that phantom line and up/down mis-step.
    // （訳）文書末尾の目印は現在の行の終わりを示すが、キャレットがその位置にあるときに疑似的な行の開始に
    // なってはいけない — そうなるとキャレットがその幻の行の 0 列目と解釈され、上下移動がずれる。
    starts.push(text.length);
  }
  return [...new Set(starts)].sort((a, b) => a - b);
}

/** Scroll the caret's displayed line into the textarea's scrollport. （キャレットのある表示行が textarea の表示領域に入るようにスクロールする） */
// 【補足】プログラムでキャレットを動かした場合、ブラウザは自動でスクロールしないことがあるため自前で行う。
// mirror が使えれば測った top、使えなければ「論理行番号 × 行の高さ」で位置を見積もる。
export function revealCaret(
  el: HTMLTextAreaElement,
  text: string,
  caret: number,
): void {
  const style = window.getComputedStyle(el);
  const lineHeight =
    parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.6;
  let caretTop: number;
  const cache = getMirror(el, text);
  if (cache) {
    // Use the fallback's content origin: padding must not hide the final row.
    // （訳）フォールバックと同じ内容の原点（padding 上端）を使う: padding のせいで最後の行が隠れてはいけない。
    caretTop =
      (parseFloat(style.paddingTop) || 0) +
      topAt(cache, text, caret) -
      topAt(cache, text, 0);
  } else {
    caretTop =
      (parseFloat(style.paddingTop) || 0) +
      lineIndexAt(logicalLineStarts(text), caret) * lineHeight;
  }

  if (caretTop < el.scrollTop) {
    el.scrollTop = caretTop;
  } else if (caretTop + lineHeight > el.scrollTop + el.clientHeight) {
    el.scrollTop = caretTop + lineHeight - el.clientHeight;
  }
}
