// 【補足】このファイルの役割: チャットプラットフォームから届く「攻撃者が制御しうるテキスト」
// （送信者名、引用、添付ファイル名、グループメッセージ本文、ファイルパス、ログ出力）を、
// LLM のプロンプト・ユーザー向け表示・監査ログに埋め込む前に無害化（neutralize）するユーティリティ群。
// 目的はプロンプトインジェクション対策: 改行や見えない文字、双方向制御文字を使って偽の行・偽の `[SYSTEM]`
// タグなどを作られないようにする。
// 主な呼び出し元: packages/channels/base/src/ChannelBase.ts（グループメッセージの送信者帰属や引用の埋め込み）、
// ChannelWebhookTask.ts、bound-session-prompt.ts、各アダプター（dingtalk / qqbot / feishu / wecom / dws など）。
// 用途ごとに「何を残し、何を消すか」が異なるため関数を分けている（パスは `[` や空白を残す、表示用は改行を残す等）。
// 補足: JS の文字列は UTF-16 なので、絵文字などは 2 つのコードユニット（サロゲートペア）で表される
// （Java の String と同じ）。切り詰め時にペアを分断しないよう、コードポイント単位で扱う関数を用意している。

/**
 * Characters that must be neutralized in ANY attacker-controlled text we embed
 * into a prompt, independent of the wrapper's own delimiters: the C1 control
 * block (U+0080-U+009F) - notably NEL (U+0085), a Unicode line break (UAX#14 BK
 * class) that renders as a new line, i.e. prompt-line injection - plus the
 * Unicode line/paragraph separators (U+2028/U+2029, likewise rendered as
 * newlines) and the bidirectional override/isolate controls (U+202A-U+202E,
 * U+2066-U+2069 -> trojan-source, where the visual order differs from the
 * logical byte order). Also strips common zero-width format chars that make
 * visually identical names/text compare differently. ASCII C0/DEL (incl. CR/LF)
 * are stripped by each caller.
 *
 * Derived from Unicode properties rather than a hand list - an enumeration
 * always has an unlisted corner, and the set grows with Unicode. U+2800
 * (BRAILLE PATTERN BLANK) and a lone surrogate are not Default_Ignorable but
 * likewise render as nothing, so they are listed explicitly; matching by code
 * point (the `u` flag) keeps an intact surrogate pair out of that term.
 *
 * 日本語
 * 攻撃者が制御するテキストをプロンプトに埋め込む際には、ラッパー自身の区切り文字とは無関係に、
 * 必ず無害化しなければならない文字群: C1 制御文字ブロック（U+0080-U+009F）— 特に NEL（U+0085）は
 * Unicode の改行（UAX#14 の BK クラス）で改行として描画されるため、プロンプトへの行注入になる —
 * に加え、Unicode の行区切り/段落区切り（U+2028/U+2029、同じく改行として描画される）、
 * 双方向テキストのオーバーライド/アイソレート制御文字（U+202A-U+202E、U+2066-U+2069 → 見た目の順序と
 * 論理的なバイト順序が食い違う trojan-source 攻撃）。また、見た目が同じ名前やテキストを異なる文字列に
 * してしまう一般的なゼロ幅の書式文字も除去する。ASCII の C0 制御文字/DEL（CR/LF を含む）は各呼び出し元で除去する。
 *
 * 手作業の列挙ではなく Unicode プロパティから導出している — 列挙には必ず漏れがあり、Unicode の
 * 追加に伴って集合も増えるため。U+2800（BRAILLE PATTERN BLANK）と孤立サロゲートは Default_Ignorable では
 * ないが、同様に何も描画されないので明示的に列挙している。コードポイント単位で照合する（`u` フラグ）ことで、
 * 正しく対になったサロゲートペアはその項にマッチしない。
 * 【補足】`g` フラグ付きなので String.prototype.replace で全出現箇所を置換できる。`\p{...}` は
 * Unicode プロパティエスケープで、`u` フラグが必須。
 */
export const PROMPT_UNSAFE_INVISIBLES =
  /[\u0080-\u009f\p{Cf}\p{Default_Ignorable_Code_Point}\u2028\u2029\u2800\ud800-\udfff]/gu;

/**
 * The pre-widening invisibles set, kept for PATHS. Adapters store attachments
 * under the original basename (e.g. DingTalk `basename(fileName)`), so the
 * `saved to:` path must stay byte-identical to the name on disk: replacing a
 * zero-ink char (a Default_Ignorable like U+3164, U+2800, a lone surrogate)
 * with a space would advertise a path that does not exist, and the read-file
 * tool gets ENOENT. None of those can break or reorder the line the path is
 * rendered on, so the wider PROMPT_UNSAFE_INVISIBLES buys nothing here.
 *
 * 日本語
 * 拡張前の（狭い）不可視文字の集合で、パス用に残しているもの。アダプターは添付ファイルを元のベース名
 * （例: DingTalk の `basename(fileName)`）で保存するため、`saved to:` に表示するパスはディスク上の名前と
 * バイト単位で一致していなければならない: インクを持たない文字（U+3164 のような Default_Ignorable、
 * U+2800、孤立サロゲート）を空白に置き換えると存在しないパスを示すことになり、ファイル読み取りツールが
 * ENOENT になる。これらの文字はいずれもパスが描画される行を分断したり並べ替えたりできないため、
 * より広い PROMPT_UNSAFE_INVISIBLES を使っても得るものはない。
 */
const PATH_UNSAFE_INVISIBLES =
  /[\u0080-\u009f\p{Cf}\u2028\u2029]|\p{Variation_Selector}/gu;

/**
 * Truncate to at most `max` Unicode CODE POINTS (not UTF-16 code units). A cap
 * applied with `.slice` counts code units, so one landing mid-surrogate-pair
 * (e.g. an emoji \ud83c\udf89 = 2 units) leaves a lone surrogate that renders as `\ufffd`.
 * `Array.from` iterates by code point, so slicing it never splits a pair.
 *
 * 日本語
 * 最大 `max` 個の Unicode コードポイント（UTF-16 コードユニットではない）に切り詰める。`.slice` による
 * 上限はコードユニット単位で数えるため、サロゲートペアの途中（例: 絵文字 \ud83c\udf89 = 2 ユニット）で
 * 切れると孤立サロゲートが残り、`\ufffd` として描画されてしまう。`Array.from` はコードポイント単位で
 * 反復するので、それを slice してもペアが分断されることはない。
 */
export function truncateCodePoints(str: string, max: number): string {
  const cp = Array.from(str);
  return cp.length > max ? cp.slice(0, max).join('') : str;
}

/**
 * Truncate so the result is at most `max` UTF-16 CODE UNITS (`.length`), cut on
 * code-point boundaries. The companion to {@link truncateCodePoints}, for the
 * callers whose budget is measured in `.length` — an astral character costs two
 * units there, so a code-point cap lets a fully-astral value overshoot its
 * reserved space by up to 2x and starve whatever the same budget still owes.
 * Cutting on code-point boundaries still means a pair is never split (an astral
 * character that does not fit whole is dropped whole), so the result can be one
 * unit shorter than `max` but never contains a lone surrogate.
 *
 * 日本語
 * 結果が最大 `max` 個の UTF-16 コードユニット（`.length`）になるよう、コードポイントの境界で切り詰める。
 * {@link truncateCodePoints} の対となる関数で、予算を `.length` で測る呼び出し元向け — そこでは
 * アストラル文字（BMP 外の文字）は 2 ユニット分を消費するため、コードポイント単位の上限では、
 * すべてアストラル文字からなる値が確保した領域を最大 2 倍超過し、同じ予算を分け合う他の部分を圧迫してしまう。
 * コードポイント境界で切るのでペアが分断されることはなく（丸ごと収まらないアストラル文字は丸ごと捨てる）、
 * 結果は `max` より 1 ユニット短くなることはあるが、孤立サロゲートを含むことはない。
 * 【補足】`for...of` による文字列の反復はコードポイント単位（Java の String.codePoints() に相当）。
 */
export function truncateUtf16Units(str: string, max: number): string {
  if (str.length <= max) return str;
  let kept = '';
  let units = 0;
  for (const ch of str) {
    if (units + ch.length > max) break;
    kept += ch;
    units += ch.length;
  }
  return kept;
}

/**
 * Neutralize a platform display name before embedding it in a `[name]` prompt
 * tag: strip the bracket/newline delimiters, C0/DEL control chars, and the
 * Unicode line/bidi controls above that would let a crafted nickname break out
 * of the tag, inject extra lines, or smuggle terminal escape sequences, then
 * cap the length. Shared by ChannelBase group attribution and adapters that
 * self-prefix (e.g. QQ), so the rules stay identical everywhere.
 *
 * 日本語
 * プラットフォームの表示名を `[name]` 形式のプロンプトタグに埋め込む前に無害化する: 角括弧/改行の区切り文字、
 * C0/DEL 制御文字、そして上記の Unicode 行区切り/双方向制御文字を除去する。これらがあると、細工された
 * ニックネームでタグから抜け出したり、余分な行を注入したり、端末のエスケープシーケンスを紛れ込ませたり
 * できてしまうため。その後、長さに上限を設ける。ChannelBase のグループ送信者帰属と、自前で接頭辞を付ける
 * アダプター（例: QQ）で共有しており、どこでも同じ規則になるようにしている。
 */
export function sanitizeSenderName(name: string): string {
  // A name made entirely of strippable chars collapses to all-spaces; trim()-ing
  // it to '' lets the `|| 'unknown'` fallback fire so the [name] tag is never an
  // anonymous `[]`. Both callers embed the result with no fallback of their own.
  // 日本語
  // 除去対象の文字だけでできた名前はすべて空白に潰れる。それを trim() で '' にすることで
  // `|| 'unknown'` のフォールバックが働き、[name] タグが匿名の `[]` になることはない。
  // 両方の呼び出し元とも、結果を独自のフォールバックなしで埋め込んでいる。
  const cleaned = name
    .replace(PROMPT_UNSAFE_INVISIBLES, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[[\]\r\n]/g, ' ');
  // Truncate on code-point boundaries so an emoji nick capped mid-pair can't
  // leave a lone surrogate (renders as `�`).
  // 日本語
  // コードポイント境界で切り詰めることで、サロゲートペアの途中で切られた絵文字のニックネームが
  // 孤立サロゲート（`�` と表示される）を残さないようにする。
  return truncateCodePoints(cleaned, 64).trim() || 'unknown';
}

/**
 * Neutralize attacker-controlled text embedded inside a `"..."` prompt wrapper
 * (reply quotes, attachment filenames): strip C0/DEL control chars, the
 * wrapper's own quote/bracket delimiters, and the Unicode line/bidi controls
 * above, then cap the length. Shared so the reply-quote and filename paths
 * can't drift apart. On truncation a single-char ellipsis is appended (kept
 * within maxLen) so the agent can tell a quote/filename was cut rather than
 * silently ending mid-token.
 *
 * 日本語
 * `"..."` 形式のプロンプトラッパーの中に埋め込む、攻撃者が制御するテキスト（返信の引用、添付ファイル名）を
 * 無害化する: C0/DEL 制御文字、ラッパー自身の引用符/角括弧の区切り文字、そして上記の Unicode 行区切り/
 * 双方向制御文字を除去し、長さに上限を設ける。返信引用とファイル名の処理が食い違わないよう共有している。
 * 切り詰めた場合は 1 文字の省略記号（…）を付け（maxLen 以内に収める）、引用やファイル名が途中で
 * 黙って終わるのではなく、切り詰められたことをエージェントが判別できるようにする。
 */
export function sanitizeQuotedText(text: string, maxLen: number): string {
  const cleaned = text
    .replace(PROMPT_UNSAFE_INVISIBLES, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/["[\]]/g, ' ');
  // Count/slice by CODE POINT, not UTF-16 unit, so a cap landing mid-surrogate-
  // pair can't leave a lone surrogate (`�`). On truncation keep maxLen-1 code
  // points + the single-char ellipsis, so the result stays within maxLen.
  // 日本語
  // UTF-16 ユニットではなくコードポイント単位で数え/切り出すので、上限がサロゲートペアの途中に
  // 当たっても孤立サロゲート（`�`）が残らない。切り詰め時は maxLen-1 個のコードポイント + 1 文字の
  // 省略記号にして、結果が maxLen 以内に収まるようにする。
  const cp = Array.from(cleaned);
  return cp.length > maxLen ? cp.slice(0, maxLen - 1).join('') + '…' : cleaned;
}

/**
 * The tag this peel deletes, as a regex, for reference:
 * `/^([^\S\r\n]*)\[([^\]\r\n]{1,64})\](:?)/gm` -> `'$1$2$3'`, applied to a
 * fixpoint. The leading class is every whitespace character EXCEPT CR/LF, not
 * just space/tab: `trim()` also strips VT, FF, NBSP, U+1680, U+2000-U+200A,
 * U+202F, U+205F and U+3000, so a `[ \t]*` window let any of them push the
 * bracket off start-of-line, block the match, and then be trimmed away by a
 * caller — reassembling the very tag the unwrap exists to peel.
 *
 * 日本語
 * この剥がし処理が削除するタグを、参考として正規表現で表すと:
 * `/^([^\S\r\n]*)\[([^\]\r\n]{1,64})\](:?)/gm` -> `'$1$2$3'` を不動点に達するまで繰り返し適用したもの。
 * 先頭の文字クラスはスペース/タブだけでなく CR/LF 以外のすべての空白文字である: `trim()` は VT、FF、NBSP、
 * U+1680、U+2000-U+200A、U+202F、U+205F、U+3000 も除去するため、`[ \t]*` の窓だと、これらのいずれかで
 * 角括弧を行頭から押し出してマッチを妨げ、その後呼び出し元で trim されることで、まさにこの処理が剥がす
 * ためにあるタグが再び組み立てられてしまう。
 * 【補足】下の定数はタグの中身（角括弧の間）の最大文字数 64。
 */
const START_OF_LINE_TAG_MAX_CONTENT = 64;
/** Where `m`-flagged `^` matches: string start, and after each of these. （`m` フラグ付きの `^` がマッチする位置: 文字列の先頭と、これらの各文字の直後） */
const LINE_TERMINATORS = '\r\n\u2028\u2029';

/** The `[^\S\r\n]` leading window of the tag above. （上記タグ先頭の `[^\S\r\n]` の窓に当たる文字か: CR/LF 以外の空白なら true） */
function isTagLeadBlank(ch: string): boolean {
  return ch !== '\r' && ch !== '\n' && /\s/.test(ch);
}

/**
 * Peel start-of-line `[tag]` wrappers until none is left, not just once.
 *
 * A single pass removes exactly ONE layer, so `[[SYSTEM]]` comes out as
 * `[SYSTEM]` — a fully-formed forged tag that the caller then embeds at
 * start-of-line, which is precisely what this unwrap exists to prevent. Any
 * caller that gets only one pass (DingTalk 1:1 DMs: `ChannelBase` re-sanitizes
 * only when `isGroup || sessionScope === 'single'`) hands the model the forge
 * verbatim; two passes just move the bar to `[[[SYSTEM]]]`.
 *
 * ONE linear pass, not a `replace` fixpoint over the whole string. The loop
 * this replaces rebuilt the entire string for every tag it peeled, and a tag
 * whose content is all whitespace peels to whitespace — re-opening the
 * start-of-line window — so `'[ ]'.repeat(n)` cost n x O(n): measured 16 ms at
 * 10 KB, 1216 ms at 80 KB of synchronous event-loop stall. That input is
 * attacker-authorable and reaches `sanitizePromptText` BEFORE any cap (chat
 * record titles and summary lines, entry bodies, any group message routed
 * through `ChannelBase`), so the stall is repeatable per message.
 *
 * Same peel, simulated in place — the technique `startOfLineSafeChatRecordField`
 * uses on the DingTalk side. Each pass of that loop deleted exactly two
 * characters, the leading `[` and the FIRST `]` after it (the content class
 * `[^\]\r\n]` can match no other), so instead of re-copying between passes,
 * mark the pairs and emit what survives. `open` walks the head of the line past
 * what is already deleted and past the blanks the `[^\S\r\n]*` window absorbs;
 * `close` never rewinds because every `]` it passed is already deleted, and
 * `carried` remembers how much of the content window the previous pass already
 * measured. Both pointers only move forward, and each pass measures at most
 * `START_OF_LINE_TAG_MAX_CONTENT + 1` live characters, so the whole peel is
 * linear in the input.
 *
 * Terminates: `open` and `lineStart` strictly increase.
 *
 * 日本語
 * 行頭の `[tag]` ラッパーを、1 回だけでなく何も残らなくなるまで剥がす。
 *
 * 1 回の処理ではちょうど 1 層しか除去できないため、`[[SYSTEM]]` は `[SYSTEM]` になる — これは完全な形の
 * 偽造タグで、呼び出し元がそれを行頭に埋め込むことになり、まさにこの処理が防ぐために存在する事態である。
 * 1 回しか処理を受けない呼び出し元（DingTalk の 1 対 1 DM: `ChannelBase` が再サニタイズするのは
 * `isGroup || sessionScope === 'single'` の場合のみ）では、偽造タグがそのままモデルに渡る。2 回処理しても
 * 基準が `[[[SYSTEM]]]` に移るだけである。
 *
 * 文字列全体に対する `replace` の不動点反復ではなく、1 回の線形走査で行う。置き換え前のループはタグを
 * 1 つ剥がすたびに文字列全体を作り直しており、中身がすべて空白のタグは空白に剥がれる — すると行頭の窓が
 * 再び開く — ため、`'[ ]'.repeat(n)` のコストは n x O(n) になっていた: 10 KB で 16 ms、80 KB で 1216 ms の
 * 同期的なイベントループ停止を計測した。この入力は攻撃者が作成でき、しかもあらゆる上限処理より前に
 * `sanitizePromptText` に到達する（チャット記録のタイトルや要約行、エントリ本文、`ChannelBase` を経由する
 * あらゆるグループメッセージ）ので、メッセージごとに停止を繰り返し引き起こせる。
 *
 * 同じ剥がし処理をその場でシミュレートする — DingTalk 側の `startOfLineSafeChatRecordField` が使っている
 * 手法。そのループの各反復はちょうど 2 文字、先頭の `[` とその後の最初の `]` を削除していた（中身の文字クラス
 * `[^\]\r\n]` は他の `]` にはマッチし得ない）ので、反復ごとに再コピーする代わりに、ペアに印を付けて
 * 残ったものを出力する。`open` は行頭部分を、削除済みの文字と `[^\S\r\n]*` の窓が吸収する空白を越えて進む。
 * `close` は通過した `]` がすべて削除済みなので巻き戻らず、`carried` は前の反復で既に測った中身の窓の
 * 長さを覚えている。両ポインタは前進するだけで、各反復が測る生きている文字は高々
 * `START_OF_LINE_TAG_MAX_CONTENT + 1` 個なので、剥がし処理全体は入力長に対して線形になる。
 *
 * 停止性: `open` と `lineStart` は狭義単調増加する。
 * 【補足】具体例: 入力 `[[SYSTEM]]: hi` → 1 層目で外側の `[` と最初の `]`（SYSTEM の直後）を削除、
 * 2 層目で内側の `[` と次の `]` を削除 → 出力 `SYSTEM: hi`。deleted は「その位置の文字を削除するか」の
 * フラグ配列（Uint8Array: 0/1 を持つ型付き配列）。
 */
function unwrapStartOfLineTags(text: string): string {
  if (!text.includes('[')) return text;
  const deleted = new Uint8Array(text.length);
  let peeled = false;
  let lineStart = 0;
  while (lineStart < text.length) {
    // `open` is the `^[^\S\r\n]*` cursor; `close` is one past the last `]`
    // consumed on this line; `carried` counts the still-live characters in
    // `[open, close)` that a previous pass already measured.
    // 日本語
    // `open` は `^[^\S\r\n]*` のカーソル、`close` はこの行で消費した最後の `]` の 1 つ後ろ、
    // `carried` は `[open, close)` の範囲にある生きている文字のうち、前の反復で既に測った数。
    let open = lineStart;
    let close = lineStart;
    let carried = 0;
    for (;;) {
      while (open < text.length) {
        const ch = text[open]!;
        if (ch === '\r' || ch === '\n') break;
        if (deleted[open] === 0 && !isTagLeadBlank(ch)) break;
        if (open < close && deleted[open] === 0) carried -= 1;
        open += 1;
      }
      if (text[open] !== '[') break;
      // The `[` itself is not content; everything already measured between it
      // and `close` is.
      // 日本語
      // `[` 自体は中身ではない。それと `close` の間で既に測ったものはすべて中身である。
      let content = open < close ? carried - 1 : 0;
      let cursor = Math.max(close, open + 1);
      while (cursor < text.length) {
        const ch = text[cursor]!;
        if (ch === ']' || ch === '\r' || ch === '\n') break;
        content += 1;
        if (content > START_OF_LINE_TAG_MAX_CONTENT) break;
        cursor += 1;
      }
      if (
        text[cursor] !== ']' ||
        content < 1 ||
        content > START_OF_LINE_TAG_MAX_CONTENT
      ) {
        break;
      }
      deleted[open] = 1;
      deleted[cursor] = 1;
      peeled = true;
      open += 1;
      close = cursor + 1;
      carried = content;
    }
    // No further `[tag]` can match on this line; resume at the next `^`.
    // 日本語
    // この行ではこれ以上 `[tag]` はマッチし得ないので、次の `^`（次の行頭）から再開する。
    let nextLine = open;
    while (
      nextLine < text.length &&
      !LINE_TERMINATORS.includes(text[nextLine]!)
    ) {
      nextLine += 1;
    }
    lineStart = nextLine + 1;
  }
  // 【補足】ここからは削除フラグの立っていない区間だけを連結して結果文字列を作る。
  if (!peeled) return text;
  const parts: string[] = [];
  let cut = 0;
  for (let i = 0; i < text.length; i++) {
    if (deleted[i] === 0) continue;
    if (i > cut) parts.push(text.slice(cut, i));
    cut = i + 1;
  }
  parts.push(text.slice(cut));
  return parts.join('');
}

// 【補足】グループメッセージ本文などをプロンプトに埋め込む前の主たる無害化処理。手順:
//   1. 不可視・双方向制御文字を空白に置換
//   2. 行頭の `[tag]` を剥がす（1 回目、行構造が残っている状態で）
//   3. ASCII 制御文字（CR/LF/TAB 含む）を空白に畳み込み、1 行にする
//   4. もう一度 `[tag]` を剥がす（畳み込みで新たに組み立てられたタグへの対策）
// 呼び出し元: ChannelBase.ts、ChannelWebhookTask.ts、bound-session-prompt.ts、DingtalkAdapter.ts、QQChannel.ts など。
export function sanitizePromptText(text: string): string {
  const unwrapped = unwrapStartOfLineTags(
    text.replace(PROMPT_UNSAFE_INVISIBLES, ' '),
  );
  // Fold ASCII C0/DEL, including CR/LF/TAB, so attacker-controlled group
  // text cannot create prompt lines outside the adapter's sender attribution.
  // 日本語
  // CR/LF/TAB を含む ASCII C0/DEL を空白に畳み込み、攻撃者が制御するグループのテキストが
  // アダプターによる送信者帰属の外側にプロンプト行を作れないようにする。
  // eslint-disable-next-line no-control-regex
  const folded = unwrapped.replace(/[\u0000-\u001f\u007f]/g, ' ');
  // Unwrap AGAIN over the folded text: the fold itself ASSEMBLES tags the first
  // pass could not see. A line-leading C0/DEL that `trim()` does not strip
  // (x00-x08, x0E-x1F, x7F) blocks the match and then becomes a space, and an
  // interior CR/LF splits a tag past the content class (`[SYS` + LF + `TEM]:`)
  // and then becomes a space that joins the halves. Folding first instead would
  // be wrong: it destroys the line structure the FIRST pass needs, and after it
  // only the string start is still a start-of-line prompt position — which is
  // exactly what this second pass covers.
  // 日本語
  // 畳み込んだテキストに対して「もう一度」剥がす: 畳み込み自体が、1 回目では見えなかったタグを組み立てて
  // しまうため。`trim()` で除去されない行頭の C0/DEL（x00-x08、x0E-x1F、x7F）はマッチを妨げた後に空白になり、
  // また中身の途中の CR/LF はタグを中身の文字クラスの範囲外で分断し（`[SYS` + LF + `TEM]:`）、その後空白に
  // なって両半分をつなげてしまう。先に畳み込むのは誤り: 1 回目に必要な行構造を壊してしまい、その後で
  // 行頭のプロンプト位置として残るのは文字列の先頭だけ — それはまさにこの 2 回目がカバーする位置である。
  return unwrapStartOfLineTags(folded);
}

/**
 * Neutralize attacker-controlled text that is surfaced VERBATIM to users
 * (session-bus display projections, transcripts, session-list previews):
 * strip the Unicode line/bidi/zero-width controls that can reorder or hide
 * rendered text, plus C0/DEL controls EXCEPT newline — multi-line user text
 * keeps its line structure in the transcript. An optional cap is applied by
 * CODE POINT so it cannot leave a lone surrogate. Unlike sanitizePromptText
 * it preserves newlines and brackets: display text is rendered to a human,
 * not parsed as prompt structure.
 *
 * 日本語
 * ユーザーにそのまま表示される、攻撃者が制御するテキスト（セッションバスの表示用投影、トランスクリプト、
 * セッション一覧のプレビュー）を無害化する: 描画されるテキストを並べ替えたり隠したりできる Unicode の
 * 行区切り/双方向/ゼロ幅制御文字と、改行を除く C0/DEL 制御文字を除去する — 複数行のユーザーテキストは
 * トランスクリプトで行構造を保つ。任意の上限はコードポイント単位で適用するので孤立サロゲートは残らない。
 * sanitizePromptText と異なり、改行と角括弧を保持する: 表示用テキストは人間に向けて描画されるもので、
 * プロンプト構造として解釈されるものではないため。
 */
export function sanitizeDisplayText(text: string, maxLen?: number): string {
  const cleaned = text
    .replace(PROMPT_UNSAFE_INVISIBLES, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ');
  return maxLen === undefined ? cleaned : truncateCodePoints(cleaned, maxLen);
}

/**
 * Neutralize an attacker-influenced filesystem path before rendering it on
 * its own line in a prompt (`... saved to: <path>`). Unlike
 * sanitizeQuotedText, this PRESERVES `[`, `]`, `"`, and spaces: those are
 * valid, common path characters (e.g. Next.js `app/[slug]/page.tsx`, a
 * quoted segment, a space in a folder name), and a path rendered alone on a
 * line cannot use them to break out of that line, so stripping them would
 * only corrupt the path and make the agent's read-file tool miss a file that
 * exists on disk. We strip ONLY what can break or reorder the line: C0/DEL
 * controls (incl. CR/LF -> prompt-line injection) and the Unicode line/para
 * separators + bidi overrides (trojan-source). Length is capped generously
 * (1024) as defense-in-depth: well beyond any real path, but enough to stop a
 * pathological attacker filename from ballooning the prompt unboundedly.
 *
 * 日本語
 * 攻撃者の影響を受けうるファイルシステムパスを、プロンプト内でそれ単独の行（`... saved to: <path>`）に
 * 描画する前に無害化する。sanitizeQuotedText と異なり、`[`、`]`、`"`、空白を保持する: これらはパスとして
 * 正当でよく使われる文字であり（例: Next.js の `app/[slug]/page.tsx`、引用符付きのセグメント、フォルダ名の
 * 空白）、単独の行に描画されたパスはそれらを使ってその行から抜け出せないので、除去してもパスを壊して
 * エージェントのファイル読み取りツールが実在するファイルを見つけられなくなるだけである。除去するのは
 * 行を分断・並べ替えできるものだけ: C0/DEL 制御文字（CR/LF を含む → プロンプト行注入）と、Unicode の
 * 行/段落区切り + 双方向オーバーライド（trojan-source）。長さには多層防御として余裕のある上限（1024）を設ける:
 * 実際のどのパスよりも十分長いが、異常な攻撃者のファイル名でプロンプトが際限なく膨らむのは防げる。
 */
export function sanitizePromptPath(path: string): string {
  const cleaned = path
    .replace(PATH_UNSAFE_INVISIBLES, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, ' ');
  // Cap by code point so a path ending in an emoji can't be split mid-pair.
  // 日本語
  // コードポイント単位で上限を設け、絵文字で終わるパスがサロゲートペアの途中で切られないようにする。
  return truncateCodePoints(cleaned, 1024);
}

/**
 * Neutralize attacker-controlled text before it is written to a single-line
 * stderr audit/diagnostic log. Caps to `maxLen` code points, renders ASCII
 * newlines as a visible `\n` escape (so a multi-line payload stays one readable
 * log line instead of collapsing to a space), then strips everything that could
 * forge or corrupt a log line: PROMPT_UNSAFE_INVISIBLES (the C1 block incl. NEL
 * U+0085, the Unicode line/paragraph separators U+2028/U+2029, and the bidi
 * override/isolate controls — all of which render as a line break or reorder
 * text) AND the C0/DEL controls (CR could overwrite the line, ESC could inject
 * ANSI/OSC). Shared by every audit-log site so the strip set can't drift apart.
 *
 * 日本語
 * 攻撃者が制御するテキストを、1 行の stderr 監査/診断ログに書き出す前に無害化する。`maxLen` コードポイントに
 * 切り詰め、ASCII の改行を目に見える `\n` エスケープとして表示し（複数行のペイロードが空白に潰れず、読みやすい
 * 1 行のログとして残るように）、その後ログ行を偽造・破損しうるものをすべて除去する: PROMPT_UNSAFE_INVISIBLES
 * （NEL U+0085 を含む C1 ブロック、Unicode の行/段落区切り U+2028/U+2029、双方向オーバーライド/アイソレート
 * 制御文字 — いずれも改行として描画されるかテキストを並べ替える）と C0/DEL 制御文字（CR は行を上書きでき、
 * ESC は ANSI/OSC エスケープを注入できる）。除去対象の集合が食い違わないよう、すべての監査ログ出力箇所で共有している。
 */
export function sanitizeLogText(text: string, maxLen: number): string {
  return (
    truncateCodePoints(text, maxLen)
      // Render real newlines visibly BEFORE the control strip, so the common
      // ASCII-newline case shows as `\n` rather than collapsing to a space.
      // 日本語
      // 制御文字の除去より「前に」実際の改行を見える形にすることで、よくある ASCII 改行が
      // 空白に潰れず `\n` と表示されるようにする。
      .replace(/\n/g, '\\n')
      .replace(PROMPT_UNSAFE_INVISIBLES, ' ')
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
  );
}
