/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Regex constants shared with banner customization (`packages/cli/src/ui/
 * utils/customBanner.ts`) so the OSC / CSI / SS2 / SS3 patterns are
 * authored once and stay aligned across call sites. Exported via
 * `@qwen-code/qwen-code-core` so the CLI sanitizer can re-use them when
 * it has to preserve `\n` (which `stripTerminalControlSequences` strips).
 *
 * 日本語
 * バナーのカスタマイズ（`packages/cli/src/ui/utils/customBanner.ts`）と共有する正規表現定数。
 * OSC / CSI / SS2 / SS3 のパターンを 1 か所で定義し、各呼び出し箇所で食い違わないようにする。
 * `@qwen-code/qwen-code-core` からエクスポートされており、CLI のサニタイザーが `\n` を残す必要がある場合
 * （`stripTerminalControlSequences` は `\n` も除去してしまう）にこれらを再利用できる。
 *
 * 【補足】このファイルの役割: LLM の応答やシェル出力など信頼できない文字列を端末/UI に表示する前に、
 * 端末制御シーケンス（ANSI エスケープ）や制御文字、双方向（bidi）制御文字を除去するサニタイズ関数群。
 * 悪意ある文字列が端末のカーソル移動・画面消去・偽のハイパーリンク埋め込み・表示順の偽装を行うのを防ぐ（セキュリティ対策）。
 * 主な呼び出し元: packages/core/src/services/sessionTitle.ts（セッションタイトル）、
 * packages/core/src/agents/workflow-result-format.ts、packages/cli/src/commands/batch-task.ts など。
 * 【補足】下の eslint-disable は、正規表現に制御文字（\x1b 等）を書くことへの lint 警告を抑止している。
 */
/* eslint-disable no-control-regex */
/** OSC: `ESC ]` followed by any non-BEL/non-ESC bytes terminated by BEL or `ESC \`. （OSC: `ESC ]` の後に BEL/ESC 以外のバイトが続き、BEL か `ESC \` で終わるもの。ウィンドウタイトル変更やハイパーリンク等に使われる） */
export const TERMINAL_OSC_REGEX = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
/** CSI: `ESC [` parameters then a final letter (cursor / color / erase family). （CSI: `ESC [` + パラメータ + 終端の英字。カーソル移動・色・消去の系統） */
export const TERMINAL_CSI_REGEX = /\x1b\[[\d;?]*[a-zA-Z]/g;
/** SS2 / SS3 / DCS leader bytes after ESC. （ESC の後に続く SS2 / SS3 / DCS の先頭バイト） */
export const TERMINAL_SHIFT_DCS_REGEX = /\x1b[NOP]/g;
/* eslint-enable no-control-regex */

/**
 * Strip the terminal control sequences from arbitrary text so the result can
 * safely render in a TTY without painting cursor moves, clearing the screen,
 * or injecting OSC-8 hyperlinks.
 *
 * Covers:
 * - OSC sequences (`\x1b]...\x07` or `\x1b]...\x1b\\`) — handled as whole
 *   units so the ST/BEL terminator is also stripped.
 * - CSI sequences (`\x1b[...<letter>`) — the common "cursor/color/erase"
 *   family.
 * - SS2/SS3 / DCS leaders (`\x1b[NOP]`).
 * - Any remaining C0 controls + DEL + C1 controls (`0x80-0x9F`, e.g.
 *   single-byte CSI `0x9B`, DCS `0x90`, ST `0x9C`), flattened to a space.
 *   This backstop means a bare `\x1b` that wasn't part of a recognized
 *   sequence still can't execute — and 8-bit terminals can't interpret
 *   the C1 codes that some legacy shells still honor.
 *
 * Used for LLM-returned text that ends up in the session picker (titles);
 * without this, a compromised or prompt-injected fast model could paint on
 * the user's terminal on every render.
 *
 * 日本語
 * 任意のテキストから端末制御シーケンスを取り除き、カーソル移動・画面消去・OSC-8 ハイパーリンクの
 * 埋め込みなどを起こさずに TTY で安全に表示できるようにする。
 *
 * 対象:
 * - OSC シーケンス（`\x1b]...\x07` または `\x1b]...\x1b\\`）。終端の ST/BEL ごと除去できるよう、全体を 1 単位で扱う。
 * - CSI シーケンス（`\x1b[...<英字>`）。よくある「カーソル/色/消去」系。
 * - SS2/SS3 / DCS の先頭（`\x1b[NOP]`）。
 * - 残った C0 制御文字 + DEL + C1 制御文字（`0x80-0x9F`。例: 1 バイト CSI `0x9B`、DCS `0x90`、ST `0x9C`）を
 *   空白に置き換える。この最終防御により、既知のシーケンスに属さない単独の `\x1b` も実行されず、
 *   一部のレガシーなシェルがまだ解釈する C1 コードを 8 ビット端末が解釈することもできない。
 *
 * LLM が返したテキストのうちセッション選択画面（タイトル）に表示されるものに使われる。これが無いと、
 * 乗っ取られたりプロンプトインジェクションを受けたりした高速モデルが、描画のたびにユーザーの端末に
 * 好き勝手に描画できてしまう。
 *
 * 【補足】除去ではなく空白に置き換えるのは、前後の単語がくっついて意味が変わるのを避けるため【推測】。
 * 下の eslint-disable-next-line は直後の正規表現行にのみ作用するため、その間には何も挟まないこと。
 */
export function stripTerminalControlSequences(s: string): string {
  return (
    s
      .replace(TERMINAL_OSC_REGEX, ' ')
      .replace(TERMINAL_CSI_REGEX, ' ')
      .replace(TERMINAL_SHIFT_DCS_REGEX, ' ')
      // eslint-disable-next-line no-control-regex
      .replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
  );
}

/**
 * Whether a UTF-16 code unit is a Unicode bidirectional override /
 * isolate codepoint: `\u202a-\u202e` (LRE / RLE / PDF / LRO / RLO) or
 * `\u2066-\u2069` (LRI / RLI / FSI / PDI). These reorder how adjacent
 * text renders without changing a byte — the "Trojan Source" class
 * (CVE-2021-42574). The range set lives here so every display sanitizer
 * strips from one home.
 *
 * 日本語
 * UTF-16 のコード単位が Unicode の双方向（bidi）オーバーライド/アイソレート文字かどうか:
 * `\u202a-\u202e`（LRE / RLE / PDF / LRO / RLO）または `\u2066-\u2069`（LRI / RLI / FSI / PDI）。
 * これらはバイトを変えずに隣接テキストの表示順序を入れ替えてしまう（"Trojan Source" 型の攻撃、CVE-2021-42574）。
 * すべての表示用サニタイザーが同じ場所の定義を使って除去できるよう、範囲の集合をここに置いている。
 */
export function isBidiControlChar(code: number): boolean {
  return (
    (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)
  );
}

/**
 * Strip C0 control characters (except TAB), C1 control characters, and
 * Unicode bidirectional override / isolate characters from a string
 * destined for terminal/UI display.
 *
 * Unlike {@link stripTerminalControlSequences}, this preserves TAB and
 * deletes (rather than substitutes with a space) the stripped bytes —
 * it is intended for compact, single-line notification surfaces (shell
 * status lines, monitor event lines) where the original whitespace
 * shape matters and substitutions would clutter the display.
 *
 * Stripped ranges:
 * - `\u0000-\u001f` C0 controls except `\u0009` TAB (NUL, BEL, BS, ESC,
 *   `\n`, `\r`, …).
 * - `\u007f` DEL is *kept* (it is not a control here).
 * - `\u0080-\u009f` C1 controls (single-byte CSI `0x9B`, DCS `0x90`,
 *   ST `0x9C`, NEL `0x85`, …).
 * - `\u202a-\u202e` LRE / RLE / PDF / LRO / RLO — embedding & override.
 * - `\u2066-\u2069` LRI / RLI / FSI / PDI — isolates.
 *
 * The bidi stripping defends against "Trojan Source"-style attacks
 * (CVE-2021-42574) where shell or monitor output containing bidi
 * controls reorders adjacent text in renderers that honor them — even
 * after C0/C1 escape codes have already been removed. Both background
 * notification surfaces (BackgroundShellRegistry and MonitorRegistry)
 * feed the same Session notification queue, so they must apply the
 * same defense.
 *
 * 日本語
 * 端末/UI に表示する文字列から、C0 制御文字（TAB を除く）、C1 制御文字、Unicode の双方向
 * オーバーライド/アイソレート文字を取り除く。
 *
 * {@link stripTerminalControlSequences} と異なり、TAB を残し、除去対象は（空白に置き換えず）削除する。
 * 元の空白の形が重要で、置き換えると表示が乱雑になるような、コンパクトな 1 行の通知表示
 * （シェルのステータス行、モニターのイベント行）向けである。
 *
 * 除去する範囲:
 * - `\u0000-\u001f` の C0 制御文字（`\u0009` TAB を除く。NUL、BEL、BS、ESC、`\n`、`\r` など）。
 * - `\u007f` DEL は *残す*（ここでは制御文字として扱わない）。
 * - `\u0080-\u009f` の C1 制御文字（1 バイト CSI `0x9B`、DCS `0x90`、ST `0x9C`、NEL `0x85` など）。
 * - `\u202a-\u202e` LRE / RLE / PDF / LRO / RLO（埋め込みとオーバーライド）。
 * - `\u2066-\u2069` LRI / RLI / FSI / PDI（アイソレート）。
 *
 * bidi 文字の除去は "Trojan Source" 型の攻撃（CVE-2021-42574）への防御である。bidi 制御を含むシェルや
 * モニターの出力は、それを解釈する描画系では、C0/C1 のエスケープコードを除去した後でも隣接テキストの
 * 順序を入れ替えてしまう。バックグラウンド通知の 2 つの表示元（BackgroundShellRegistry と MonitorRegistry）は
 * 同じ Session の通知キューに流し込むため、同じ防御を適用しなければならない。
 *
 * 【補足】ESC（0x1b）だけを削除するので、`\x1b[31m` は `[31m` という文字として残る（無害化はされる）。
 */
export function stripDisplayControlChars(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x09) {
      out += text[i];
      continue;
    }
    if (code < 0x20) continue;
    if (code >= 0x80 && code <= 0x9f) continue;
    if (isBidiControlChar(code)) continue;
    out += text[i];
  }
  return out;
}

/** Max length for a background-notification label shown in the UI. （UI に表示するバックグラウンド通知ラベルの最大長） */
export const NOTIFICATION_LABEL_MAX_LENGTH = 80;

/**
 * Normalize an arbitrary label (shell command, monitor description,
 * background-agent label) for compact single-line display surfaces.
 *
 * Strips display control characters ({@link stripDisplayControlChars}),
 * collapses whitespace runs to single spaces, trims, and caps the result
 * at {@link NOTIFICATION_LABEL_MAX_LENGTH} **code points**, appending
 * `'...'` when truncating. The gate and the slice both measure code
 * points, so a truncation can never split a surrogate pair (a code-unit
 * slice could emit an unpaired surrogate), and an astral-heavy label
 * within the cap is never falsely "truncated" into a longer string.
 *
 * Shared by every background-notification label surface — the registries'
 * legacy displayText and the ACP session's structured i18n fields — so
 * the surfaces cannot drift.
 *
 * 日本語
 * 任意のラベル（シェルコマンド、モニターの説明、バックグラウンドエージェントのラベル）を、
 * コンパクトな 1 行表示向けに正規化する。
 *
 * 表示用の制御文字を除去し（{@link stripDisplayControlChars}）、連続する空白を 1 つの空白にまとめ、
 * 前後を trim し、結果を {@link NOTIFICATION_LABEL_MAX_LENGTH} **コードポイント**で切り詰める
 * （切り詰めた場合は `'...'` を付ける）。判定も切り出しもコードポイント単位なので、サロゲートペアを
 * 途中で分断することがなく（コード単位で slice すると対になっていないサロゲートが出得る）、
 * 上限内に収まる絵文字などの多いラベルが誤って「切り詰め」られてかえって長くなることもない。
 *
 * すべてのバックグラウンド通知ラベルの表示箇所（各レジストリの旧来の displayText と、ACP セッションの
 * 構造化された i18n フィールド）で共有しているので、表示箇所ごとに挙動がずれることはない。
 *
 * 【補足】`[...normalized]` は文字列をスプレッドして配列化する構文で、コードポイント（絵文字 1 文字 = 1 要素）
 * 単位に分割される。Java の String.length() と同様に JS の length は UTF-16 コード単位数なので、その違いに注意。
 */
export function truncateNotificationLabel(label: string): string {
  const normalized = stripDisplayControlChars(label)
    .replace(/\s+/g, ' ')
    .trim();
  const codePoints = [...normalized];
  if (codePoints.length <= NOTIFICATION_LABEL_MAX_LENGTH) {
    return normalized;
  }
  return (
    codePoints.slice(0, NOTIFICATION_LABEL_MAX_LENGTH - 3).join('') + '...'
  );
}
