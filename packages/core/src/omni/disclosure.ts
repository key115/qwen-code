/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Disclosure text delivery (decision D8): a lossy policy derivative must
 * reach the model with its disclosure IMMEDIATELY adjacent to the media
 * Part, so provider converters that relocate media (splitToolMedia) can
 * move the pair together and the model can attribute the disclosure to
 * the right resource.
 *
 * Deliberately a leaf module — imported by both the omni pipeline and the
 * OpenAI converter, so it must not pull in either side.
 *
 * 日本語
 * 開示（disclosure）テキストの配信（決定 D8）: 情報が失われるポリシー派生物（縮小・切り出し等）は、
 * 開示テキストをメディア Part の「すぐ隣」に置いてモデルに届けなければならない。こうすることで、
 * メディアを移動させるプロバイダー変換器（splitToolMedia）がペアごと一緒に動かせ、モデルも開示を
 * 正しいリソースに結び付けられる。
 *
 * 意図的に末端（leaf）モジュールにしている。omni パイプラインと OpenAI 変換器の両方から import
 * されるので、どちらの側も引き込んではならない。
 */

// 【補足】このファイルの役割: モデルに見せる「注釈テキスト」の書式と解析を一手に担う。
// 注釈は「【マーカー】<表示名>：<本文>」形式（区切りは全角コロン `：`）。マーカー（中国語）の意味:
//   【媒体降质】= メディア劣化の開示、【媒体省略】= メディア省略の通知、【媒体转写】= 書き起こし、
//   【媒体资源】= セッションハンドル形式の参照、【媒体路径】= 絶対パス形式の参照。
// 主な利用元: packages/core/src/omni/index.ts（書き手）、export.ts / memory-side-query.ts（読み手）、
// packages/core/src/core/openaiContentGenerator/converter.ts（開示とメディアをペアで移動）。
// これらの文字列はモデルが読むプロトコルの一部なので、値を変えると互換性が壊れる。

/** Marks a text Part as a media-degradation disclosure. Converters key on
 * this prefix to keep the disclosure adjacent to its media part. */
// テキスト Part がメディア劣化の開示であることを示す。変換器はこの接頭辞をキーにして、
// 開示をそのメディア Part の隣に保つ。
export const OMNI_DISCLOSURE_TEXT_PREFIX = '【媒体降质】';

/**
 * The annotation grammar separates the display name from the payload with
 * a full-width colon — but a display name (a basename) may itself contain
 * one. Writers escape the name so a reader can split at the first
 * UNESCAPED separator instead of guessing; names without the separator
 * pass through unchanged, so the model-visible text is identical in the
 * common case.
 *
 * 日本語
 * 注釈の文法では、表示名とペイロードを全角コロンで区切る。しかし表示名（ベース名）自体に
 * 全角コロンが含まれることがある。書き手が名前をエスケープしておくことで、読み手は推測せずに
 * 最初の「エスケープされていない」区切りで分割できる。区切り文字を含まない名前はそのまま通るので、
 * よくあるケースではモデルに見えるテキストは変わらない。
 * 【補足】例: `a：b.png` → `a\：b.png`。先にバックスラッシュ自体を `\\` に二重化してから
 * コロンをエスケープしている（順序が逆だとエスケープ用の `\` まで二重化されてしまう）。
 */
export function escapeAnnotationName(name: string): string {
  return name.replaceAll('\\', '\\\\').replaceAll('：', '\\：');
}

/** Inverse of {@link escapeAnnotationName}. （{@link escapeAnnotationName} の逆変換） */
export function unescapeAnnotationName(escaped: string): string {
  return escaped.replace(/\\([\s\S])/g, '$1');
}

/**
 * Split an annotation body `<escaped-name>：<payload>` at the first
 * unescaped separator. Returns undefined when no unescaped separator
 * exists (not an annotation body).
 *
 * 日本語
 * 注釈本文 `<エスケープ済み名前>：<ペイロード>` を、最初のエスケープされていない区切りで分割する。
 * エスケープされていない区切りが無ければ（注釈本文ではない）undefined を返す。
 * 【補足】1 文字ずつ走査し、`\` の直後の 1 文字はスキップする（escaped フラグ）単純な状態機械。
 */
export function splitAnnotationBody(
  body: string,
): { name: string; payload: string } | undefined {
  let escaped = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '：') {
      return {
        name: unescapeAnnotationName(body.slice(0, i)),
        payload: body.slice(i + 1),
      };
    }
  }
  return undefined;
}

/**
 * A bare keyframe timestamp label like `<00:11>` or `<1:02:03>` — the
 * adjacent text for one sampled frame (mirrors read_video's per-frame
 * `<timestamp>`). It deliberately carries NO 【媒体降质】<name>： prefix: the
 * shared degradation notice is stated once on the first frame's header, and
 * repeating the prefix on every one of N frames is pure noise. Anchored so
 * only a lone marker matches — the first frame's header (which begins with
 * 原视频…) does not.
 *
 * 日本語
 * `<00:11>` や `<1:02:03>` のような裸のキーフレームのタイムスタンプラベル。サンプリングした
 * 1 フレームの隣に置くテキスト（read_video のフレームごとの `<timestamp>` に倣ったもの）。
 * 意図的に 【媒体降质】<name>： 接頭辞を付けない: 共通の劣化通知は最初のフレームのヘッダーで
 * 1 回だけ述べられ、N フレームそれぞれに接頭辞を繰り返すのは単なるノイズだからだ。
 * 正規表現は先頭・末尾でアンカーしているので、単独のマーカーだけがマッチし、
 * 最初のフレームのヘッダー（原视频… =「元の動画…」で始まる）はマッチしない。
 */
export function isKeyframeTimestampLabel(text: string): boolean {
  return /^<\d{1,2}:\d{2}(?::\d{2})?>$/.test(text);
}

/** Model-facing disclosure text for one degraded resource. （劣化したリソース 1 つ分の、モデル向け開示テキスト） */
export function formatDisclosureText(
  displayName: string,
  disclosure: string,
): string {
  // Bare per-frame timestamp markers are delivered clean — the one-time
  // degradation notice already rode on the first keyframe's header.
  // フレームごとの裸のタイムスタンプマーカーはそのまま配信する。1 回限りの劣化通知は
  // すでに最初のキーフレームのヘッダーに載っている。
  if (isKeyframeTimestampLabel(disclosure)) {
    return disclosure;
  }
  return `${OMNI_DISCLOSURE_TEXT_PREFIX}${escapeAnnotationName(displayName)}：${disclosure}`;
}

/** Whether a text is a disclosure emitted by {@link formatDisclosureText}. （テキストが {@link formatDisclosureText} の出力した開示かどうか） */
export function isDisclosureText(text: string): boolean {
  // Bare timestamp markers carry no prefix, but must still travel WITH their
  // image when splitToolMedia relocates media out of a tool message.
  // 裸のタイムスタンプマーカーは接頭辞を持たないが、splitToolMedia がツールメッセージから
  // メディアを移動させる際には、やはりその画像と一緒に移動しなければならない。
  return (
    text.startsWith(OMNI_DISCLOSURE_TEXT_PREFIX) ||
    isKeyframeTimestampLabel(text)
  );
}

/** Marks a text Part as an explicit-omission notice: the transport guard
 * could not bring a resource within limits, so the media was withheld and
 * this text stands in its place (policy design §10.2). */
// テキスト Part が明示的な省略通知であることを示す: 転送ガードがリソースを上限内に収められず、
// メディアは送られず、このテキストがその代わりになる（ポリシー設計 §10.2）。
export const OMNI_OMISSION_TEXT_PREFIX = '【媒体省略】';

/** Model-facing omission notice for one withheld resource. （送信を見送ったリソース 1 つ分の、モデル向け省略通知） */
export function formatOmissionText(
  displayName: string,
  reason: string,
): string {
  return `${OMNI_OMISSION_TEXT_PREFIX}${escapeAnnotationName(displayName)}：${reason}`;
}

/** Marks a text Part as a media transcript: a text derivative (upstream P
 * §6.2 transcript protocol, `metadata.omniRole: 'transcript'`) produced by
 * a fixed policy and delivered as text instead of (or alongside) the media
 * Part. */
// テキスト Part がメディアの書き起こしであることを示す: 固定ポリシーが生成したテキスト派生物
// （上流 P §6.2 の書き起こしプロトコル、`metadata.omniRole: 'transcript'`）で、メディア Part の
// 代わりに（または並べて）テキストとして配信される。
export const OMNI_TRANSCRIPT_TEXT_PREFIX = '【媒体转写】';

/** Model-facing transcript text for one media resource. （メディアリソース 1 つ分の、モデル向け書き起こしテキスト） */
export function formatTranscriptText(
  displayName: string,
  transcript: string,
): string {
  return `${OMNI_TRANSCRIPT_TEXT_PREFIX}${escapeAnnotationName(displayName)}：${transcript}`;
}

/** Marks a text Part as a session resource annotation in the HANDLE form
 * ({@link formatResourceHandleText}): the opaque `resourceId` minted for
 * the resource (memory design M §5.2), used for path-less sources
 * (tool/URL/recall media) whose real locator is an internal object-store
 * path the model must never see. The path form uses a SEPARATE marker
 * ({@link OMNI_RESOURCE_PATH_TEXT_PREFIX}) so a verbatim absolute path —
 * which may legally contain the `：` separator and backslashes — can never
 * be misread as `<name>：<handle>`. The model references whichever value it
 * is shown in `omni_recall_media_memory` (and other omni tools that accept
 * a resourceId / inputPath); recall resolves the path form back to the
 * session handle. */
// テキスト Part が「ハンドル形式」のセッションリソース注釈（{@link formatResourceHandleText}）で
// あることを示す: リソースに対して発行された不透明な `resourceId`（メモリ設計 M §5.2）で、
// パスを持たないソース（ツール／URL／想起のメディア）に使う。それらの実際の場所はモデルに決して
// 見せてはならない内部オブジェクトストアのパスだからだ。パス形式は別のマーカー
// （{@link OMNI_RESOURCE_PATH_TEXT_PREFIX}）を使うので、`：` 区切りやバックスラッシュを正当に含みうる
// 生の絶対パスが `<name>：<handle>` と誤読されることはない。モデルは提示された方の値を
// `omni_recall_media_memory`（や resourceId / inputPath を受け取る他の omni ツール）で参照し、
// 想起はパス形式をセッションハンドルに解決し直す。
export const OMNI_RESOURCE_HANDLE_TEXT_PREFIX = '【媒体资源】';

/** Marks a text Part as a session resource annotation in the PATH form
 * ({@link formatResourcePathText}): the ABSOLUTE PATH of a model-visible
 * local file, shown in place of the handle because the model already holds
 * that path and can re-read it or point tools at it directly. Its own
 * marker (distinct from {@link OMNI_RESOURCE_HANDLE_TEXT_PREFIX}) lets the
 * path ride VERBATIM — never escaped — so the displayed reference is
 * byte-for-byte the real on-disk path on every OS. */
// テキスト Part が「パス形式」のセッションリソース注釈（{@link formatResourcePathText}）であることを示す:
// モデルから見えるローカルファイルの絶対パスで、ハンドルの代わりに表示する。モデルはすでにそのパスを
// 知っており、再読み込みやツールへの指定を直接できるからだ。専用のマーカー
// （{@link OMNI_RESOURCE_HANDLE_TEXT_PREFIX} とは別）があるので、パスを一切エスケープせずそのまま載せられ、
// 表示される参照はどの OS でも実際のディスク上のパスとバイト単位で一致する。
export const OMNI_RESOURCE_PATH_TEXT_PREFIX = '【媒体路径】';

/** Model-facing resource-handle annotation for one delivered resource. （配信したリソース 1 つ分の、モデル向けリソースハンドル注釈） */
export function formatResourceHandleText(
  displayName: string,
  resourceId: string,
): string {
  return `${OMNI_RESOURCE_HANDLE_TEXT_PREFIX}${escapeAnnotationName(displayName)}：${resourceId}`;
}

/** Extract the resourceId from a handle annotation emitted by
 * {@link formatResourceHandleText}, or undefined for any other text
 * (including the path form). The handle grammar is harness-minted
 * (`media-<n>-<hex>`), so parsing keys on it rather than on the displayName
 * (which may itself contain the separator).
 *
 * The split is located at the FIRST UNESCAPED separator via
 * {@link splitAnnotationBody}: a displayName may itself contain a `：`, which
 * the writer escapes, so an escape-blind split would cut at the wrong
 * separator and lose the handle. (The path form is turned away by the marker
 * check above — it rides its own {@link OMNI_RESOURCE_PATH_TEXT_PREFIX}.) And
 * only a payload matching the exact handle grammar is accepted, so neither a
 * genuine path nor a displayName ending in a handle-shaped suffix can
 * masquerade as a real handle. */
// {@link formatResourceHandleText} が出力したハンドル注釈から resourceId を取り出す。それ以外の
// テキスト（パス形式を含む）なら undefined。ハンドルの文法はハーネスが発行するもの
// （`media-<n>-<hex>`）なので、表示名（区切りを含みうる）ではなくそれをキーに解析する。
//
// 分割位置は {@link splitAnnotationBody} で求める「最初のエスケープされていない区切り」。表示名自体が
// `：` を含むことがあり書き手はそれをエスケープするので、エスケープを無視した分割では誤った区切りで
// 切ってハンドルを失ってしまう。（パス形式は上のマーカーチェックで弾かれる — 専用の
// {@link OMNI_RESOURCE_PATH_TEXT_PREFIX} を使うため。）さらに、ハンドル文法に完全一致するペイロードだけを
// 受け付けるので、本物のパスも、ハンドル風の接尾辞で終わる表示名も、本物のハンドルを装えない。
// 【補足】呼び出し元: packages/core/src/omni/export.ts、memory-side-query.ts。
export function parseResourceHandleText(text: string): string | undefined {
  if (!text.startsWith(OMNI_RESOURCE_HANDLE_TEXT_PREFIX)) return undefined;
  const split = splitAnnotationBody(
    text.slice(OMNI_RESOURCE_HANDLE_TEXT_PREFIX.length),
  );
  if (!split) return undefined;
  return /^media-\d+-[0-9a-f]+$/.test(split.payload)
    ? split.payload
    : undefined;
}

/**
 * Model-facing resource annotation for media the model can re-read from a
 * real local path: the ABSOLUTE PATH stands in for the opaque handle. Used
 * when the source is a model-visible local file (the model already holds
 * the path and can read_file it or point tools at it directly), so an
 * opaque `media-<n>-<hex>` handle would be redundant noise. Recall (both
 * the active tool and the passive selector) recovers the session handle
 * from the path via `MediaResourceRegistry.resolveByFileRef` — the binding
 * is registered regardless of which form is shown. Path-less sources
 * (tool/URL media, whose real locator is an internal object-store path)
 * keep the handle form ({@link formatResourceHandleText}): no usable path
 * exists to show.
 *
 * The path rides VERBATIM under its own marker
 * ({@link OMNI_RESOURCE_PATH_TEXT_PREFIX}) — never escaped — so the
 * displayed reference is byte-for-byte the on-disk path (re-readable on
 * every OS), and the marker alone tells {@link parseResourcePathText} it
 * apart from the handle form.
 *
 * 日本語
 * 実際のローカルパスから再読み込みできるメディア向けの、モデル向けリソース注釈: 不透明なハンドルの
 * 代わりに絶対パスを使う。ソースがモデルから見えるローカルファイルの場合に使う（モデルはすでに
 * パスを持っていて read_file したりツールに指定したりできる）ので、不透明な `media-<n>-<hex>`
 * ハンドルは冗長なノイズになる。想起（能動ツールと受動セレクターの両方）は
 * `MediaResourceRegistry.resolveByFileRef` でパスからセッションハンドルを復元する — どちらの形式で
 * 表示してもバインディングは登録される。パスを持たないソース（ツール／URL メディア。実際の場所は
 * 内部オブジェクトストアのパス）はハンドル形式（{@link formatResourceHandleText}）のまま: 見せられる
 * 有用なパスが存在しないため。
 *
 * パスは専用のマーカー（{@link OMNI_RESOURCE_PATH_TEXT_PREFIX}）の下にそのまま（エスケープせず）載る。
 * そのため表示される参照はディスク上のパスとバイト単位で一致し（どの OS でも再読み込み可能）、
 * マーカーだけで {@link parseResourcePathText} がハンドル形式と区別できる。
 */
export function formatResourcePathText(absolutePath: string): string {
  return `${OMNI_RESOURCE_PATH_TEXT_PREFIX}${absolutePath}`;
}

/**
 * True when `p` has the shape of an absolute filesystem path on any OS —
 * POSIX (`/…`), a Windows drive (`C:\…` / `C:/…`), or a Windows UNC
 * (`\\host\share`). Deliberately platform-INDEPENDENT: a trajectory captured
 * on one OS is parsed on another, so `node:path.isAbsolute` (which only
 * recognizes the host's grammar) is the wrong test. Used to keep
 * {@link parseResourcePathText} from consuming ordinary prose that merely
 * starts with the resource prefix — `formatResourcePathText` is only ever
 * handed an absolute path.
 *
 * 日本語
 * `p` がいずれかの OS の絶対ファイルシステムパスの形をしていれば true — POSIX（`/…`）、
 * Windows のドライブ（`C:\…` / `C:/…`）、Windows の UNC（`\\host\share`）。意図的にプラットフォーム
 * 非依存にしている: ある OS で記録された軌跡（trajectory）を別の OS で解析するので、ホストの文法しか
 * 認識しない `node:path.isAbsolute` は判定として不適切。{@link parseResourcePathText} が、たまたま
 * リソース接頭辞で始まるだけの普通の文章を取り込まないようにするために使う —
 * `formatResourcePathText` には常に絶対パスしか渡されない。
 */
export function isAbsolutePathLike(p: string): boolean {
  return (
    p.startsWith('/') || // POSIX （POSIX の絶対パス）
    /^[A-Za-z]:[\\/]/.test(p) || // Windows drive （Windows のドライブ指定）
    p.startsWith('\\\\') // Windows UNC (unescaped) （Windows の UNC パス。実際の値はバックスラッシュ 2 個）
  );
}

/**
 * Extract the absolute path from a path-form resource annotation emitted by
 * {@link formatResourcePathText}, or undefined for any other text. Keys on
 * the path form's OWN marker ({@link OMNI_RESOURCE_PATH_TEXT_PREFIX}), so
 * the handle form (`【媒体资源】`) is never a candidate and the path rides
 * verbatim — no unescaping.
 *
 * The payload must ALSO look like an absolute path ({@link isAbsolutePathLike}):
 * `formatResourcePathText` only ever emits one, and the guard stops ordinary
 * prose that merely opens with the marker (a pasted `【媒体路径】清单` line,
 * an `@`-mentioned document whose first line starts with it) from being
 * mistaken for an annotation. This textual guard is necessary but NOT
 * sufficient — a pasted absolute-path line is byte-identical to a genuine
 * annotation, so consumers that must never fabricate media (the exporter)
 * additionally gate on {@link isHarnessAnnotationPart} provenance.
 *
 * 日本語
 * {@link formatResourcePathText} が出力したパス形式のリソース注釈から絶対パスを取り出す。それ以外の
 * テキストなら undefined。パス形式専用のマーカー（{@link OMNI_RESOURCE_PATH_TEXT_PREFIX}）をキーにするので、
 * ハンドル形式（`【媒体资源】`）は候補にならず、パスはそのまま（アンエスケープなし）で取り出される。
 *
 * ペイロードは絶対パスにも見えなければならない（{@link isAbsolutePathLike}）。
 * `formatResourcePathText` は常に絶対パスしか出力せず、このガードによって、たまたまマーカーで始まる
 * 普通の文章（貼り付けられた `【媒体路径】清单`（=「メディアパス一覧」）の行や、1 行目がそれで始まる
 * `@` 参照ドキュメント）が注釈と誤認されるのを防ぐ。このテキスト上のガードは必要条件だが十分条件では
 * ない — 貼り付けられた絶対パスの行は本物の注釈とバイト単位で同一なので、メディアを捏造しては
 * ならない利用側（エクスポーター）は、加えて {@link isHarnessAnnotationPart} による出自（provenance）でも判定する。
 */
export function parseResourcePathText(text: string): string | undefined {
  if (!text.startsWith(OMNI_RESOURCE_PATH_TEXT_PREFIX)) return undefined;
  const path = text.slice(OMNI_RESOURCE_PATH_TEXT_PREFIX.length);
  return isAbsolutePathLike(path) ? path : undefined;
}

/** A harness-written path-form annotation Part: the text of
 * {@link formatResourcePathText} plus a provenance tag. The path form's TEXT
 * is byte-identical whether the harness emitted it or a user pasted /
 * `@`-mentioned it, so text alone cannot tell a genuine annotation from
 * prose. The writer tags its Parts; the exporter consumes a path-form Part
 * only when this tag survived the transcript. The field rides the recorded
 * Content (createUserContent preserves unknown Part fields, like `thought`)
 * but the OpenAI converter rebuilds wire Parts by picking known fields, so
 * the tag never reaches the model API. Structural (not genai `Part`) so the
 * cycle-avoiding omni writer can return it as a plain `{ text }` shape. */
// ハーネスが書いたパス形式の注釈 Part: {@link formatResourcePathText} のテキストに出自タグを加えたもの。
// パス形式のテキストは、ハーネスが出力したものでもユーザーが貼り付け／`@` 参照したものでも
// バイト単位で同一なので、テキストだけでは本物の注釈と文章を区別できない。書き手は自分の Part に
// タグを付け、エクスポーターはこのタグが会話記録（transcript）に残っている場合だけパス形式の Part を
// 消費する。このフィールドは記録される Content に載る（createUserContent は `thought` のように
// 未知の Part フィールドを保持する）が、OpenAI 変換器は既知のフィールドだけを拾って送信用 Part を
// 作り直すので、タグがモデル API に届くことはない。genai の `Part` 型ではなく構造的な型にしているのは、
// 循環 import を避ける omni の書き手が素の `{ text }` 形状として返せるようにするため。
// 【補足】`omniHarnessAnnotation: true` はリテラル型 true。TS は構造的型付けなので、同じ形を持つ
// オブジェクトなら明示的な implements なしにこの型として扱える（Java の名前的型付けとの違い）。
export interface HarnessPathAnnotationPart {
  text: string;
  omniHarnessAnnotation: true;
}

/** Build the path-form annotation Part the writer emits, tagged with
 * {@link HarnessPathAnnotationPart} provenance. Shared by the writer and
 * tests so a test models the real emitted shape. */
// 書き手が出力する、{@link HarnessPathAnnotationPart} の出自タグ付きのパス形式注釈 Part を作る。
// テストが実際に出力される形をなぞれるよう、書き手とテストで共有している。
// 【補足】呼び出し元: packages/core/src/omni/index.ts（ローカルファイル配信時の注釈）。
export function harnessPathAnnotationPart(
  absolutePath: string,
): HarnessPathAnnotationPart {
  return {
    text: formatResourcePathText(absolutePath),
    omniHarnessAnnotation: true,
  };
}

/** True when `part` carries the {@link HarnessPathAnnotationPart} provenance
 * tag (mirrors the exporter's `isThoughtPart` field read). */
// `part` が {@link HarnessPathAnnotationPart} の出自タグを持っていれば true
// （エクスポーターの `isThoughtPart` のフィールド読み取りに倣う）。
// 【補足】引数が unknown なので、object かつ非 null を確認してから型アサーション（as）で
// フィールドを読む。`Partial<T>` は T の全プロパティを省略可能にした型。
export function isHarnessAnnotationPart(part: unknown): boolean {
  return (
    typeof part === 'object' &&
    part !== null &&
    (part as Partial<HarnessPathAnnotationPart>).omniHarnessAnnotation === true
  );
}
