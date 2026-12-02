/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Marker-free authorship attribution for the bound PR comment watch
 * (docs/design/2026-11-08-bound-pr-comment-watch.md).
 *
 * A bound session must not receive a comment it posted itself, but GitHub
 * gives the channel one account identity for every local session, so the
 * comment's `user.login` cannot distinguish them. The only per-session,
 * marker-free evidence is the session transcript: a shell tool result that
 * CREATED a comment carries the command and the returned comment id/URL.
 *
 * This module extracts the set of comment identifiers a session posted from
 * its transcript `tool_result` entries. Only creations attribute; reads and
 * lists do not, so a session that merely inspected a comment still receives
 * the event. Identifiers are canonical: `ic:<id>` for conversation (issue)
 * comments, `rc:<id>` for inline pull-request review comments.
 *
 * 日本語
 * バインドされた PR コメント監視（docs/design/2026-11-08-bound-pr-comment-watch.md）のための、
 * マーカーを使わない投稿者帰属（authorship attribution）。
 *
 * バインドされたセッションは、自分自身が投稿したコメントを受け取ってはならない。しかし GitHub は
 * チャネルに対し、すべてのローカルセッションで同じ 1 つのアカウント ID を与えるので、コメントの
 * `user.login` では区別できない。セッション単位で、かつマーカー不要な唯一の証拠はセッションの
 * トランスクリプトである: コメントを「作成した」シェルツールの結果には、コマンドと、返された
 * コメントの id/URL が含まれる。
 *
 * このモジュールは、トランスクリプトの `tool_result` エントリから、そのセッションが投稿した
 * コメント識別子の集合を抽出する。帰属するのは作成だけで、読み取りや一覧は対象外。したがって
 * コメントを眺めただけのセッションは引き続きイベントを受け取る。識別子は正規形で、会話（issue）
 * コメントは `ic:<id>`、プルリクエストのインラインレビューコメントは `rc:<id>`。
 */

// 【補足】このファイルの役割: 上記のとおり、セッションのトランスクリプト（JSONL ファイル）を読み、
// エージェントがシェルツールで `gh pr comment` / `gh api .../comments` / `curl ... POST` 等を実行して
// 「作成した」コメントの ID を集める。PR コメント監視が、自分の投稿を自分に通知し返す
// （self-echo）のを防ぐために使う。
// 呼び出し元: packages/cli/src/serve/routes/session-posted-comments.ts の
// postedCommentIdsForTranscript()。
// 設計方針（全体を通じて重要）: シェルコマンドの静的解析は完全にはできないので、迷ったら
// 「帰属しない」（fail-open）。帰属しすぎると、読んだだけのコメントが届かなくなる（深刻）が、
// 帰属し損ねても自分のコメントが 1 回自分に届くだけ（軽微）だから。
// 処理の流れ: postedCommentIdsForTranscript() → 各行を JSON.parse → extractPostedCommentIds()
//   → stripHeredocBodies() → creationSegment()（作成コマンドの検出）→ creationOutputIsAmbiguous()
//   （出力がその作成のものと証明できるか）→ 出力から ID を抽出。

import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';

/** Canonical identifier for a conversation (issue) comment. （会話（issue）コメントの正規識別子） */
export function issueCommentKey(id: string | number): string {
  return `ic:${id}`;
}

/** Canonical identifier for an inline pull-request review comment. （PR のインラインレビューコメントの正規識別子） */
export function reviewCommentKey(id: string | number): string {
  return `rc:${id}`;
}

// 【補足】シェル実行ツールの名前（現行名と旧名）。この 2 つのツール結果だけを解析対象にする。
const SHELL_TOOL_NAMES = new Set(['run_shell_command', 'shell']);

/**
 * A comment subcommand must sit at the COMMAND position (optionally behind a
 * wrapper or environment assignment), not merely appear as a substring: a shell
 * comment `… # gh pr comment` or an unquoted `grep gh pr comment …` is a read.
 * Reads/lists never match, so inspecting a comment never suppresses its
 * delivery. Review bodies (`gh pr review`, `pulls/<n>/reviews`) are out of scope
 * — the watch does not deliver them — and a review-object id lives in a
 * different id table than inline review comments, so they are not recognized.
 *
 * 日本語
 * comment サブコマンドは、単に部分文字列として現れるのではなく「コマンドの位置」にいなければ
 * ならない（ラッパーや環境変数代入の後ろでもよい）: シェルのコメント `… # gh pr comment` や、
 * クォート無しの `grep gh pr comment …` は読み取りである。読み取り/一覧は決して一致しないので、
 * コメントを調べても配信が抑制されることはない。レビュー本体（`gh pr review`、
 * `pulls/<n>/reviews`）は対象外 — 監視はそれを配信しない — し、レビューオブジェクトの id は
 * インラインレビューコメントとは別の id 表にあるので、認識しない。
 * 【補足】正規表現の構造: 行頭の空白 → 0 個以上の前置き（env/time/nohup/command/sudo とその
 * オプション・代入、`x=$(` や `` x=` `` のキャプチャ、`FOO=1` のような環境変数代入）→
 * `gh pr comment` または `gh issue comment`。`(?!gh\b)` は否定先読みで、オプション値として
 * `gh` 自体を食べてしまわないようにする。
 */
const SUBCOMMAND_STAGE_START =
  /^\s*(?:(?:env|time|nohup|command|sudo)\s+(?:(?:-[A-Za-z][A-Za-z-]*(?:\s+(?!gh\b)[^\s]+)?|[A-Za-z_][A-Za-z0-9_]*=[^\s]*)\s+)*|[A-Za-z_][A-Za-z0-9_]*=(?:\$\(|`)\s*|[A-Za-z_][A-Za-z0-9_]*=[^\s]*\s+)*gh\s+(?:pr|issue)\s+comment\b/;

/**
 * Leads a `gh`/`curl` invocation (read or write), with the same wrapper /
 * assignment prefixes the creation recognition accepts (so `env -u VAR gh api`
 * counts too). Used to count the API commands in a chain: a second one means the
 * comment-shaped output cannot be proven to be the creation's.
 *
 * 日本語
 * `gh`/`curl` の起動（読み取りでも書き込みでも）の先頭を表す。作成の認識が受け付けるのと同じ
 * ラッパー/代入の前置きを許す（なので `env -u VAR gh api` も数える）。チェーン内の API コマンドの
 * 数を数えるのに使う: 2 つ目があると、コメントらしい出力が作成コマンドのものだと証明できない。
 */
const API_COMMAND_LEAD =
  /^\s*(?:(?:env|time|nohup|command|sudo)\s+(?:(?:-[A-Za-z][A-Za-z-]*(?:\s+(?!gh\b)[^\s]+)?|[A-Za-z_][A-Za-z0-9_]*=[^\s]*)\s+)*|[A-Za-z_][A-Za-z0-9_]*=(?:\$\(|`)\s*|[A-Za-z_][A-Za-z0-9_]*=[^\s]*\s+)*(?:gh|curl)\b/;

// 【補足】API パス指定での「作成」パターン。コメントのコレクション（issues/<n>/comments または
// pulls/<n>/comments）へのパスと、書き込みを示すフラグ（POST 指定、-f/-F/--input などのフィールド
// 送信、curl の -d/--data）が同じコマンド内にあることを要求する。フラグとパスの順序が両方ありうるので
// gh api と curl でそれぞれ 2 パターンずつ用意している。
const PATH_PATTERNS: readonly RegExp[] = [
  // gh api / curl writing to a comments collection.
  // コメントのコレクションに書き込む gh api / curl。
  /\bgh\s+api\b[\s\S]*?\b(?:issues|pulls)\/\d+\/comments\b[\s\S]*?(?:-X\s+POST|--method\s+POST|-f\s|--field\s|-F\s|--raw-field\s|--input\s)/,
  // gh api can put the write flags before the collection path too
  // (`gh api --method POST --input p.json repos/o/r/issues/5/comments`).
  // gh api は書き込みフラグをコレクションのパスより前に置くこともできる
  // （`gh api --method POST --input p.json repos/o/r/issues/5/comments`）。
  /\bgh\s+api\b[\s\S]*?(?:-X\s+POST|--method\s+POST|-f\s|--field\s|-F\s|--raw-field\s|--input\s)[\s\S]*?\b(?:issues|pulls)\/\d+\/comments\b/,
  /\bcurl\b[\s\S]*?\brepos\/[^/\s]+\/[^/\s]+\/(?:issues|pulls)\/\d+\/comments\b[\s\S]*?(?:-X\s+POST|--request\s+POST|-d\s|--data\b)/,
  // curl commonly puts the write flags before the URL.
  // curl は書き込みフラグを URL の前に置くことが多い。
  /\bcurl\b[\s\S]*?(?:-X\s+POST|--request\s+POST|-d\s|--data\b)[\s\S]*?\brepos\/[^/\s]+\/[^/\s]+\/(?:issues|pulls)\/\d+\/comments\b/,
];

/**
 * An explicit GET is a read even when field flags are present: `gh api` sends
 * `-f`/`-F` values as query parameters on a GET, so
 * `gh api …/comments --method GET --paginate -F per_page=100` lists comments
 * and must never attribute them. Without this veto the field-flag creation
 * pattern matches and a session that only read comments is recorded as their
 * author, permanently withholding events it should receive.
 *
 * 日本語
 * 明示的な GET は、フィールドフラグがあっても読み取りである: `gh api` は GET の場合 `-f`/`-F` の値を
 * クエリパラメータとして送るので、`gh api …/comments --method GET --paginate -F per_page=100` は
 * コメントの一覧であり、決して帰属させてはならない。この拒否（veto）が無いとフィールドフラグによる
 * 作成パターンに一致してしまい、コメントを読んだだけのセッションがその作者として記録され、
 * 受け取るべきイベントが永久に届かなくなる。
 */
const EXPLICIT_GET_PATTERN = /(?:--method[=\s]+|--request[=\s]+|-X\s*)GET\b/i;

/**
 * A quoted GET method value (`--method "GET"`, `-X 'GET'`, `--request "GET"`) is
 * a real GET flag; unwrap it so the veto still sees it after quote-stripping. GET
 * text inside a quoted body (`-f body='--method GET'`) is not a flag and must not
 * veto a POST.
 *
 * 日本語
 * クォートされた GET のメソッド値（`--method "GET"`、`-X 'GET'`、`--request "GET"`）は本物の GET
 * フラグである。クォート除去の後でも拒否判定が見えるよう、外側のクォートを外す。クォートされた
 * 本文内の GET の文字列（`-f body='--method GET'`）はフラグではないので、POST を拒否してはならない。
 */
const QUOTED_GET_VALUE_PATTERN =
  /(--method[=\s]+|--request[=\s]+|-X\s*)["']GET["']/gi;

/**
 * Drop quoted spans so a creation subcommand or write flag inside a quoted
 * argument is not mistaken for the real command: `grep 'gh pr comment' …` is a
 * read, and `--jq '.[] | .id'` must not fragment the pipeline split below.
 * Best-effort, consistent with attribution that fails open toward delivery.
 *
 * 日本語
 * クォートされた範囲を取り除き、クォートされた引数内の作成サブコマンドや書き込みフラグを
 * 本物のコマンドと取り違えないようにする: `grep 'gh pr comment' …` は読み取りであり、
 * `--jq '.[] | .id'` が下のパイプライン分割を断片化してはならない。
 * ベストエフォートで、配信側へフェイルオープンする帰属方針と整合している。
 * 【補足】正規表現は「バックスラッシュエスケープ」「ANSI-C クォート $'…'」「'…'」「"…"」の
 * いずれかに一致し、エスケープはそのまま残し、クォート範囲は空の `""` / `''` に置き換える
 * （単語の区切りの位置は保つ）。
 */
function stripQuotedSpans(command: string): string {
  return command.replace(
    /\\[\s\S]|\$'(?:\\[\s\S]|[^'\\])*'|'[^']*'|"(?:\\[\s\S]|[^"\\])*"/g,
    (span) => (span.startsWith('\\') ? span : span[0] === '"' ? '""' : "''"),
  );
}

// 【補足】シェルのクォート開始記号 3 種（文字列リテラル型のユニオン）。
type ShellQuote = "'" | '"' | "$'";

// 【補足】text の index 位置からクォートが始まっていればその種類、そうでなければ null。
// 閉じ記号は種類の最後の 1 文字（`quote.at(-1)`）で判定する（$' は ' で閉じる）。
function shellQuoteAt(text: string, index: number): ShellQuote | null {
  if (text.startsWith("$'", index)) return "$'";
  const char = text[index];
  return char === "'" || char === '"' ? char : null;
}

/**
 * Drop a trailing shell comment: an unquoted `#` at the start of a word begins
 * a comment, so `gh api …/comments --jq … # gh pr comment` is a read, not a
 * creation. A `#` inside quotes (a body) or inside a word (`foo#bar`, a URL
 * fragment) is not a comment. Best-effort, like the quote handling.
 *
 * 日本語
 * 末尾のシェルコメントを取り除く: 単語の先頭にあるクォートされていない `#` はコメントの開始なので、
 * `gh api …/comments --jq … # gh pr comment` は作成ではなく読み取りである。クォート内（本文）の
 * `#` や、単語の途中の `#`（`foo#bar`、URL のフラグメント）はコメントではない。
 * クォート処理と同様ベストエフォート。
 * 【補足】1 文字ずつ走査する小さな状態機械。シングルクォート内以外ではバックスラッシュの次の
 * 1 文字を読み飛ばす（エスケープ）。
 */
function stripShellComment(segment: string): string {
  let quote: ShellQuote | null = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (ch === '\\' && quote !== "'") {
      i++;
      continue;
    }
    if (quote !== null) {
      if (ch === quote.at(-1)) quote = null;
      continue;
    }
    quote = shellQuoteAt(segment, i);
    if (quote !== null) {
      i += quote.length - 1;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(segment[i - 1]!))) {
      return segment.slice(0, i);
    }
  }
  return segment;
}

/**
 * Whether position `i` sits at an unescaped shell word boundary, where a `#`
 * would begin a comment. The preceding character must be whitespace or a
 * separator, and must not itself be escaped: in `tee review\ #1.md` the space
 * is escaped (odd number of preceding backslashes), so `#1.md` stays part of
 * the filename word and is not a comment.
 *
 * 日本語
 * 位置 `i` がエスケープされていないシェルの単語境界（そこにある `#` がコメント開始になる位置）か。
 * 直前の文字が空白または区切り文字であり、かつそれ自体がエスケープされていないこと:
 * `tee review\ #1.md` では空白がエスケープされている（直前のバックスラッシュが奇数個）ので、
 * `#1.md` はファイル名の単語の一部であり、コメントではない。
 */
function isUnescapedWordBoundary(command: string, i: number): boolean {
  if (i === 0) return true;
  const prev = command[i - 1]!;
  if (!/[\s;|&]/.test(prev)) return false;
  let backslashes = 0;
  let k = i - 2;
  while (k >= 0 && command[k] === '\\') {
    backslashes++;
    k--;
  }
  return backslashes % 2 === 0;
}

// 【補足】ヒアドキュメント区切り語（delimiter）の終わりとみなす文字。
const HEREDOC_WORD_BOUNDARY = /[ \t\n;|&<>()]/;

/**
 * Remove heredoc bodies before segmentation. A heredoc body is data written to
 * a file/stdin, not shell structure: a quote character in the body (e.g. the
 * apostrophe in `it's quoted`) must not open a shell quote that swallows the
 * creation command following the heredoc, and creation-shaped text inside the
 * body must not be scanned as a creation. Consume each `<<DELIM` / `<<-DELIM` /
 * `<<'DELIM'` / `<<"DELIM"` body up to its delimiter line, keeping the command
 * line that carries the redirection and the line boundary after it, so the next
 * command is segmented normally. A herestring (`<<<`) is not a heredoc. The
 * body is stripped only when its delimiter line is actually present. An open
 * heredoc or quote means the caller has not found a complete command boundary.
 *
 * 日本語
 * 分割の前にヒアドキュメント（heredoc）の本文を取り除く。ヒアドキュメントの本文はファイル/標準入力に
 * 書かれるデータであり、シェルの構造ではない: 本文中のクォート文字（例: `it's quoted` の
 * アポストロフィ）が、ヒアドキュメントの後に続く作成コマンドを飲み込むシェルのクォートを開いては
 * ならず、本文内の作成コマンドらしいテキストを作成として走査してもならない。各 `<<DELIM` /
 * `<<-DELIM` / `<<'DELIM'` / `<<"DELIM"` の本文を区切り行まで読み捨て、リダイレクトを含む
 * コマンド行と、その後の行境界は残すので、次のコマンドは通常どおり分割される。ヒア文字列（`<<<`）は
 * ヒアドキュメントではない。本文は、区切り行が実際に存在する場合にのみ取り除く。開いたままの
 * ヒアドキュメントやクォートは、呼び出し側が完全なコマンド境界を見つけられていないことを意味する
 * （その場合は undefined を返し、呼び出し側は帰属をあきらめる）。
 * 【補足】状態: quote（開いているクォート）、arithmeticDepth（`((…))` 算術式の入れ子。中の `<<` は
 * ビットシフトでありヒアドキュメントではない）、pending（この行で開始され、改行後に本文を
 * 読み捨てるべきヒアドキュメントの待ち行列。1 行に複数書けるため配列）。
 */
function stripHeredocBodies(command: string): string | undefined {
  let result = '';
  let quote: ShellQuote | null = null;
  let arithmeticDepth = 0;
  const pending: Array<{
    delimiter: string;
    stripTabs: boolean;
    quoted: boolean;
  }> = [];
  let i = 0;
  while (i < command.length) {
    const ch = command[i]!;
    if (ch === '\\' && quote !== "'") {
      if (i + 1 === command.length) return undefined;
      if (command[i + 1] === '\n') {
        i += 2;
        continue;
      }
      result += command.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (quote !== null) {
      result += ch;
      if (ch === quote.at(-1)) quote = null;
      i++;
      continue;
    }
    quote = shellQuoteAt(command, i);
    if (quote !== null) {
      result += quote;
      i += quote.length;
      continue;
    }
    if (arithmeticDepth > 0 || command.startsWith('((', i)) {
      if (ch === '(') arithmeticDepth++;
      if (ch === ')') arithmeticDepth--;
      result += ch;
      i++;
      continue;
    }
    // A word-initial `#` begins a shell comment: copy it verbatim to the end of
    // the line WITHOUT interpreting a `<<` inside it as a heredoc. Otherwise a
    // comment such as `# Use <<'EOF' for the note` would start heredoc
    // consumption and, on finding a later real heredoc's delimiter line, delete
    // the commands in between (including a real read), corrupting the origin
    // check. Segmentation drops the comment itself later. The boundary must be
    // unescaped, so the `#` in `tee review\ #1.md` (part of the filename) does
    // not hide the real heredoc that follows it.
    // 単語先頭の `#` はシェルコメントの開始: その中の `<<` をヒアドキュメントと解釈せず、行末まで
    // そのままコピーする。さもないと `# Use <<'EOF' for the note` のようなコメントがヒアドキュメントの
    // 読み捨てを開始し、後に出てくる本物のヒアドキュメントの区切り行を見つけた時点で、その間の
    // コマンド（本物の読み取りを含む）を削除して、出所チェックを壊してしまう。コメント自体は後の
    // 分割で取り除かれる。境界はエスケープされていない必要があるので、`tee review\ #1.md` の `#`
    // （ファイル名の一部）が、その後に続く本物のヒアドキュメントを隠すことはない。
    if (ch === '#' && isUnescapedWordBoundary(result, result.length)) {
      while (i < command.length && command[i] !== '\n') {
        result += command[i];
        i++;
      }
      continue;
    }
    // 【補足】ヒアドキュメントを開始した行の改行に到達: 待ち行列の順に、各本文を区切り行まで読み捨てる。
    // `<<-` なら区切り行の先頭タブを無視する。クォートされていない区切りの本文では、行末の
    // バックスラッシュで行が継続する（継続行を連結してから区切りと比較する）。
    // 区切り行が見つからなければ undefined（不完全なコマンド）。
    if (pending.length > 0 && ch === '\n') {
      result += ch;
      i++;
      for (const { delimiter, stripTabs, quoted } of pending) {
        let closed = false;
        let continued = '';
        while (i < command.length) {
          const end = command.indexOf('\n', i);
          const line = command.slice(i, end === -1 ? undefined : end);
          i = end === -1 ? command.length : end + 1;
          const logicalLine = continued + line;
          if (!quoted && end !== -1 && /(?:^|[^\\])(?:\\\\)*\\$/.test(line)) {
            continued = logicalLine.slice(0, -1);
            continue;
          }
          continued = '';
          if (
            (stripTabs ? logicalLine.replace(/^\t+/, '') : logicalLine) ===
            delimiter
          ) {
            closed = true;
            break;
          }
        }
        if (!closed) return undefined;
      }
      pending.length = 0;
      continue;
    }
    // A herestring (<<<) is not a heredoc; consume all three so the trailing
    // two are not re-read as a `<<` heredoc on the next iteration.
    // ヒア文字列（<<<）はヒアドキュメントではない。3 文字まとめて消費し、後ろの 2 文字が次の反復で
    // `<<` のヒアドキュメントとして読み直されないようにする。
    if (ch === '<' && command[i + 1] === '<' && command[i + 2] === '<') {
      result += '<<<';
      i += 3;
      continue;
    }
    // 【補足】`<<` の検出: 区切り語を読み取り pending に積む。区切り語がクォート（' または "）または
    // バックスラッシュを含む場合は quoted（本文中の展開も行継続も無し）。クォート無しの区切り語の
    // 途中にクォートが出るなど、解釈が曖昧な形は undefined を返して諦める（安全側）。
    if (ch === '<' && command[i + 1] === '<' && command[i + 2] !== '<') {
      let j = i + 2;
      let stripTabs = false;
      if (command[j] === '-') {
        stripTabs = true;
        j++;
      }
      while (command[j] === ' ' || command[j] === '\t') j++;
      let delim = '';
      let quoted = false;
      const dq = command[j];
      if (dq === "'" || dq === '"') {
        quoted = true;
        j++;
        while (j < command.length && command[j] !== dq) {
          if (dq === '"' && command[j] === '\\') {
            const escaped = command[j + 1];
            if (escaped === '\n') {
              j += 2;
              continue;
            }
            if (
              escaped === '"' ||
              escaped === '\\' ||
              escaped === '$' ||
              escaped === '`'
            ) {
              delim += escaped;
              j += 2;
              continue;
            }
          }
          delim += command[j];
          j++;
        }
        if (j === command.length) return undefined;
        j++;
        if (j < command.length && !HEREDOC_WORD_BOUNDARY.test(command[j]!)) {
          return undefined;
        }
      } else {
        while (j < command.length && !HEREDOC_WORD_BOUNDARY.test(command[j]!)) {
          const char = command[j]!;
          if (char === "'" || char === '"') return undefined;
          if (char !== '\\') {
            delim += char;
            j++;
            continue;
          }

          const escaped = command[j + 1];
          if (escaped === undefined) return undefined;
          j += 2;
          if (escaped === '\n') continue;
          quoted = true;
          delim += escaped;
        }
      }
      if (delim === '' && dq !== "'" && dq !== '"') return undefined;
      pending.push({ delimiter: delim, stripTabs, quoted });
      result += command.slice(i, j);
      i = j;
      continue;
    }
    result += ch;
    i++;
  }
  return quote === null && arithmeticDepth === 0 && pending.length === 0
    ? result
    : undefined;
}

/**
 * Split a shell chain into pipeline stages on separators OUTSIDE quotes only.
 * A write flag must sit in the SAME stage as the collection path to count as a
 * creation: `gh api …/comments --jq … ; stat -f '%Sm' …` is a GET listing
 * followed by an unrelated `-f`, not a POST. Splitting inside quotes would also
 * tear a read-only search such as `rg 'gh api|gh pr comment' …` into unbalanced
 * fragments and mistake the quoted `gh pr comment` for a real creation, so a
 * separator only ends a stage when no quote is open. A newline is a boundary
 * too. Heredoc bodies have already been stripped by the caller.
 *
 * 日本語
 * シェルのチェーンを、クォートの「外側」にある区切り文字でのみパイプラインのステージに分割する。
 * 作成とみなすには、書き込みフラグがコレクションのパスと「同じ」ステージに無ければならない:
 * `gh api …/comments --jq … ; stat -f '%Sm' …` は GET の一覧の後に無関係な `-f` が続くだけで、
 * POST ではない。クォート内でも分割すると、`rg 'gh api|gh pr comment' …` のような読み取り専用の
 * 検索が釣り合わない断片に裂かれ、クォートされた `gh pr comment` を本物の作成と誤認してしまう。
 * そのため、区切り文字はクォートが開いていないときにだけステージを終わらせる。改行も境界になる。
 * ヒアドキュメントの本文は呼び出し側で既に取り除かれている。
 * 【補足】区切りは `;`、`|`（パイプと `||` の両方）、`&&`、単独の `&`、改行（\n / \r）。
 * クォートが閉じないまま終わった場合は空配列（何も作成とみなさない）。
 */
function commandSegments(command: string): string[] {
  const segments: string[] = [];
  let current = '';
  let quote: ShellQuote | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (ch === '\\' && quote !== "'" && i + 1 < command.length) {
      current += command.slice(i, i + 2);
      i++;
      continue;
    }
    if (quote !== null) {
      current += ch;
      if (ch === quote.at(-1)) quote = null;
      continue;
    }
    quote = shellQuoteAt(command, i);
    if (quote !== null) {
      current += quote;
      i += quote.length - 1;
      continue;
    }
    // An unquoted word-initial `#` begins a shell comment: ignore the rest of
    // the line INCLUDING any separators in it, so `cat urls.txt # inspect; gh
    // pr comment …` does not split the comment's `;` into a phantom creation.
    // クォートされていない単語先頭の `#` はシェルコメントの開始: 行の残り（その中の区切り文字を
    // 含む）を無視し、`cat urls.txt # inspect; gh pr comment …` でコメント内の `;` が分割されて
    // 幻の作成が生まれないようにする。
    if (
      ch === '#' &&
      (i === 0 || /\s/.test(command[i - 1]!) || current.trim() === '')
    ) {
      while (
        i + 1 < command.length &&
        command[i + 1] !== '\n' &&
        command[i + 1] !== '\r'
      ) {
        i++;
      }
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '\n' || ch === '\r') {
      segments.push(current);
      current = '';
      continue;
    }
    if (ch === '&') {
      // `&&` ends a stage; `&>` and `>&` are redirections, not boundaries; a
      // lone `&` backgrounds the command and ends the stage.
      // `&&` はステージを終わらせる。`&>` と `>&` はリダイレクトであり境界ではない。
      // 単独の `&` はコマンドをバックグラウンド実行し、ステージを終わらせる。
      if (command[i + 1] === '&') {
        segments.push(current);
        current = '';
        i++;
      } else if (command[i + 1] === '>' || current.endsWith('>')) {
        current += ch;
      } else {
        segments.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (quote !== null) return [];
  segments.push(current);
  return segments;
}

/**
 * A path-based creation must be led by `gh api` / `curl`, optionally behind a
 * wrapper command (env/time/nohup/command/sudo with its flags/assignments), an
 * assignment capture (`cid=$(…)` / backticks), or bare environment assignments
 * (`FOO=1 gh api …`). The lead-in is what rejects a read-only search that merely
 * quotes a creation (`rg 'gh api … -X POST'`): its stage starts with the search
 * tool, not a wrapper or the API command. A flag's optional value never consumes
 * the `gh` of `gh api`.
 *
 * 日本語
 * パス指定による作成は、`gh api` / `curl` が先頭に来なければならない。その前に、ラッパーコマンド
 * （env/time/nohup/command/sudo とそのフラグ/代入）、代入によるキャプチャ（`cid=$(…)` / バッククォート）、
 * または素の環境変数代入（`FOO=1 gh api …`）があってもよい。この先頭条件こそが、作成コマンドを
 * 引用しているだけの読み取り専用の検索（`rg 'gh api … -X POST'`）を退ける: そのステージは検索ツールで
 * 始まり、ラッパーや API コマンドでは始まらない。フラグの任意の値が `gh api` の `gh` を食べてしまう
 * ことはない。
 */
const API_STAGE_START =
  /^\s*(?:(?:env|time|nohup|command|sudo)\s+(?:(?:-[A-Za-z][A-Za-z-]*(?:\s+(?!gh\b)[^\s]+)?|[A-Za-z_][A-Za-z0-9_]*=[^\s]*)\s+)*|[A-Za-z_][A-Za-z0-9_]*=(?:\$\(|`)\s*|[A-Za-z_][A-Za-z0-9_]*=[^\s]*\s+)*(?:gh\s+api|curl)\b/;

// 【補足】1 つのステージ（パイプライン区切り後の断片）がコメント作成コマンドかを判定する。
// 判定順: コメント除去 → 明示的 GET なら否 → curl -G/--get なら否 →
// `gh pr|issue comment` がコマンド位置にあれば是 → gh api/curl で始まり作成パスパターンに一致すれば是。
function segmentIsCreation(rawSegment: string): boolean {
  // A trailing shell comment is not part of the command: `… # gh pr comment`
  // must not pass for a creation.
  // 末尾のシェルコメントはコマンドの一部ではない: `… # gh pr comment` を作成とみなしてはならない。
  const segment = stripShellComment(rawSegment);
  // An explicit GET is a read even with field flags (gh api sends them as query
  // parameters on a GET). Unwrap a quoted GET method value first so the veto
  // still sees it, then strip quoted spans so GET text inside a body does not
  // veto a genuine POST.
  // 明示的な GET は、フィールドフラグがあっても読み取り（gh api は GET ではそれらをクエリパラメータ
  // として送る）。まずクォートされた GET のメソッド値の外側を外して拒否判定が見えるようにし、
  // その後クォート範囲を取り除いて、本文内の GET の文字列が本物の POST を拒否しないようにする。
  const getProbe = stripQuotedSpans(
    segment.replace(QUOTED_GET_VALUE_PATTERN, '$1GET'),
  );
  if (EXPLICIT_GET_PATTERN.test(getProbe)) return false;
  const stripped = stripQuotedSpans(segment);
  // curl -G / --get sends a GET even when -d/--data is present (the data becomes
  // query parameters), so a -G listing is a read, not a creation.
  // curl -G / --get は -d/--data があっても GET を送る（データはクエリパラメータになる）ので、
  // -G 付きの一覧は作成ではなく読み取りである。
  if (
    /\bcurl\b/.test(stripped) &&
    /(?:^|\s)(?:--get|-[A-Za-z]*G[A-Za-z]*)(?:\s|$)/.test(stripped)
  ) {
    return false;
  }
  // The subcommand must be at the command position, not a substring of a comment
  // or a search argument.
  // サブコマンドはコマンドの位置になければならず、コメントや検索引数の部分文字列であってはならない。
  if (SUBCOMMAND_STAGE_START.test(stripped)) return true;
  // A quoted collection path still counts, so test the path patterns on a copy
  // with quote characters removed (content kept). Require the stage to be led by
  // gh api / curl (possibly behind a wrapper or capture) so a read-only search
  // quoting such a command is not mistaken for a creation.
  // クォートされたコレクションのパスも数えるので、クォート文字だけを除いた（中身は残した）コピーで
  // パスのパターンを判定する。ステージが gh api / curl で始まる（ラッパーやキャプチャの後ろでもよい）
  // ことを要求し、そうしたコマンドを引用しているだけの読み取り専用の検索を作成と誤認しないようにする。
  const unwrapped = segment.replace(/['"]/g, '');
  if (
    API_STAGE_START.test(unwrapped) &&
    PATH_PATTERNS.some((pattern) => pattern.test(unwrapped))
  ) {
    return true;
  }
  return false;
}

/** The first stage that is a creation, for both detection and target typing. （作成である最初のステージ。検出と対象種別の判定の両方に使う） */
function creationSegment(command: string): string | undefined {
  return commandSegments(command).find((segment) => segmentIsCreation(segment));
}

/**
 * Split a (heredoc-stripped) command into INDEPENDENT commands on `;`, `&&`,
 * `||`, a backgrounding `&`, and newlines — but NOT on a pipe `|`, which keeps a
 * pipeline together (a downstream filter such as `tee` passes the creation's
 * output through). Quote- and comment-aware, like segmentation.
 *
 * 日本語
 * （ヒアドキュメント除去済みの）コマンドを、`;`、`&&`、`||`、バックグラウンド化の `&`、改行で
 * 「独立した」コマンドに分割する — ただしパイプ `|` では分割しない。パイプはパイプラインを一体に保つ
 * （`tee` のような下流のフィルターは作成の出力をそのまま通す）。commandSegments() と同様に、
 * クォートとコメントを考慮する。
 */
function splitIndependentCommands(command: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quote: ShellQuote | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (ch === '\\' && quote !== "'" && i + 1 < command.length) {
      current += command.slice(i, i + 2);
      i++;
      continue;
    }
    if (quote !== null) {
      current += ch;
      if (ch === quote.at(-1)) quote = null;
      continue;
    }
    quote = shellQuoteAt(command, i);
    if (quote !== null) {
      current += quote;
      i += quote.length - 1;
      continue;
    }
    if (
      ch === '#' &&
      (i === 0 || /\s/.test(command[i - 1]!) || current.trim() === '')
    ) {
      while (
        i + 1 < command.length &&
        command[i + 1] !== '\n' &&
        command[i + 1] !== '\r'
      ) {
        i++;
      }
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '\r') {
      parts.push(current);
      current = '';
      continue;
    }
    if (ch === '|') {
      if (command[i + 1] === '|') {
        parts.push(current);
        current = '';
        i++;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '&') {
      if (command[i + 1] === '&') {
        parts.push(current);
        current = '';
        i++;
      } else if (command[i + 1] === '>' || current.endsWith('>')) {
        current += ch;
      } else {
        parts.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts;
}

/**
 * Whether the command redirects its STDOUT (so it contributes no visible
 * output). A `>`/`1>`/`>>`/`&>` redirect sends stdout away; a `2>` (or other
 * non-1 fd) redirect only touches stderr and leaves stdout visible. Operate on
 * a quote-stripped probe so a `>` inside a body does not count.
 *
 * 日本語
 * コマンドが標準出力（STDOUT）をリダイレクトしているか（＝目に見える出力に寄与しないか）。
 * `>`/`1>`/`>>`/`&>` のリダイレクトは stdout を他へ送る。`2>`（や 1 以外の fd）のリダイレクトは
 * stderr にしか触れず、stdout は見えたまま。本文内の `>` を数えないよう、クォート除去済みの
 * 判定用文字列に対して適用する。
 */
function hasStdoutRedirect(probe: string): boolean {
  return /(?:^|[^\d])(?:1?>|&>)/.test(probe);
}

/**
 * Whether the command writes nothing to stdout, so it cannot be the source of
 * the visible comment-shaped output. State-changing builtins (`cd`, `unset`,
 * `shift`, `wait`, `read`, …) produce no stdout, and a bare shell closer such as
 * `)` is not a command at all. Counting these as stdout writers would veto
 * legitimate `cd … && create` chains. A leading `(`/`)` and whitespace are
 * stripped first so a subshell's `(cd …` is recognised too.
 *
 * `export` and `set` are only silent for operand shapes that PROVABLY cannot
 * print (`export NAME=…`, `set -e`). Bare, they print the variables, and so do
 * `export -p`, `set -o` and `set +o`. The shell removes quotes, backslashes and
 * ANSI-C `$'…'` before the builtin sees its arguments, and an expansion can turn
 * into a printing flag (`export $FLAGS` with `FLAGS=-p`), so silence is granted
 * only to literal words of a known-silent shape — never to a word whose text we
 * cannot resolve. Over-counting a producer only costs an attribution; crediting
 * a reader as an author would withhold a comment it never wrote.
 *
 * 日本語
 * コマンドが stdout に何も書かず、目に見えるコメントらしい出力の出所になりえないか。状態を変える
 * 組み込みコマンド（`cd`、`unset`、`shift`、`wait`、`read` …）は stdout を出さず、素のシェルの閉じ記号
 * `)` はそもそもコマンドではない。これらを stdout の書き手として数えると、正当な `cd … && 作成` の
 * チェーンが拒否されてしまう。先頭の `(`/`)` と空白を先に除くので、サブシェルの `(cd …` も認識される。
 *
 * `export` と `set` が無音なのは、出力しえないと「証明できる」引数の形（`export NAME=…`、`set -e`）の
 * ときだけである。引数無しだと変数を出力し、`export -p`、`set -o`、`set +o` も同様。シェルは
 * 組み込みコマンドが引数を見る前にクォート、バックスラッシュ、ANSI-C の `$'…'` を取り除き、展開が
 * 出力用のフラグに化けることもある（`FLAGS=-p` のときの `export $FLAGS`）。そのため無音と認めるのは
 * 既知の無音な形のリテラルな単語に限り、内容を解決できない単語には決して認めない。出力元を
 * 多めに数えても帰属を 1 つ失うだけだが、読み手を作者と認めると、書いてもいないコメントを
 * 受け取れなくしてしまう。
 */
const NO_STDOUT_FIRST_WORDS = new Set([
  'cd',
  'unset',
  'shift',
  'wait',
  'read',
  'return',
  'exit',
  'break',
  'continue',
  'true',
  'false',
  ':',
]);

/**
 * Characters that cannot take part in ANY shell expansion when unquoted, so a
 * word built only from them is provably literal. This is a whitelist on
 * purpose: enumerating dangerous characters kept missing one (`*?[`, then
 * extglob `@(…)`, `+(…)`, `!(…)`), and each miss let `nullglob` delete the word
 * and turn `set <pattern>` into a bare, printing `set`. `@` and `+` are safe
 * alone — extglob needs the `(`, which is not in the set.
 *
 * 日本語
 * クォートされていない状態でいかなるシェル展開にも関与できない文字。これだけで構成される単語は
 * リテラルであると証明できる。意図的に許可リスト（ホワイトリスト）にしている: 危険な文字を列挙する
 * 方式では毎回どれかを見落とし（`*?[`、次に extglob の `@(…)`、`+(…)`、`!(…)`）、見落とすたびに
 * `nullglob` がその単語を削除して `set <パターン>` を素の（出力する）`set` に変えてしまった。
 * `@` と `+` は単独なら安全 — extglob には `(` が必要で、それはこの集合に含まれない。
 */
const LITERAL_WORD_CHAR = /[A-Za-z0-9_=./:@%+,-]/;

/**
 * An operand word after the shell's quote removal. `expandable` records that
 * the shell may still expand, split or delete the word. Only SINGLE quotes and
 * backslash escapes make text literal: double quotes suppress splitting and
 * globbing but NOT expansion, and `"$@"` / `"${a[@]}"` expand to ZERO words when
 * there are no positional parameters / the array is empty — leaving the bare,
 * printing `set`. A `$` or backtick inside double quotes therefore still flags
 * the word, which also refuses the harmless `set "$E"`; that is the fail-open
 * direction and cheaper than modelling which expansions preserve a word.
 *
 * 日本語
 * シェルのクォート除去を経た後の引数の単語。`expandable` は、その単語をシェルがまだ展開・分割・
 * 削除しうることを記録する。テキストをリテラルにするのはシングルクォートとバックスラッシュの
 * エスケープだけ: ダブルクォートは分割とグロブ展開は抑えるが、変数展開は抑えない。しかも `"$@"` /
 * `"${a[@]}"` は、位置パラメータが無い/配列が空のときに「0 個の単語」に展開され、素の（出力する）
 * `set` が残る。そのためダブルクォート内の `$` やバッククォートも単語にフラグを立て、無害な
 * `set "$E"` も拒否することになる。これはフェイルオープン側であり、どの展開が単語を保持するかを
 * モデル化するより安上がりである。
 */
interface ShellWord {
  text: string;
  expandable: boolean;
}

/**
 * Split operand text into words and remove the quoting the shell removes:
 * quote delimiters, `\x` escapes and the `$` of an ANSI-C `$'…'`. Expansions are
 * NOT performed; a word that could still be expanded is flagged so the caller
 * refuses to prove anything about it.
 *
 * 日本語
 * 引数のテキストを単語に分割し、シェルが取り除くクォート — クォートの区切り記号、`\x` エスケープ、
 * ANSI-C `$'…'` の `$` — を除去する。展開は「行わない」。まだ展開されうる単語にはフラグを立て、
 * 呼び出し側がそれについて何も証明しないようにする。
 */
function shellWords(text: string): ShellWord[] {
  const words: ShellWord[] = [];
  let current = '';
  let expandable = false;
  let started = false;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else if (ch === '\\' && quote === '"' && i + 1 < text.length) {
        current += text[++i];
      } else {
        // Double quotes do not stop parameter/command expansion.
        // ダブルクォートはパラメータ展開/コマンド置換を止めない。
        if (quote === '"' && (ch === '$' || ch === '`')) expandable = true;
        current += ch;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < text.length) {
      current += text[++i];
      started = true;
      continue;
    }
    if (ch === '$' && text[i + 1] === "'") {
      quote = "'";
      started = true;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started) {
        words.push({ text: current, expandable });
        current = '';
        expandable = false;
        started = false;
      }
      continue;
    }
    if (!LITERAL_WORD_CHAR.test(ch)) expandable = true;
    current += ch;
    started = true;
  }
  if (started) words.push({ text: current, expandable });
  return words;
}

/**
 * `set` prints with no operands and for a trailing `-o`/`+o` (which list the
 * options). Any other literal option cluster or positional word is silent; a
 * cluster containing `p` is refused outright, since `export`-style printing is
 * the failure this guards and `set -p` costs at most one attribution.
 *
 * 日本語
 * `set` は、引数が無いとき、および末尾が `-o`/`+o` のとき（オプション一覧を出す）に出力する。
 * それ以外のリテラルなオプション群や位置引数の単語は無音。`p` を含むオプション群は問答無用で拒否する。
 * `export` 型の出力こそがここで防ぐ失敗であり、`set -p` で失うのはせいぜい帰属 1 つだから。
 */
function setOperandsAreSilent(words: ShellWord[]): boolean {
  if (words.length === 0) return false;
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    // Past `--` nothing is an option, and `set` with positional parameters never
    // prints — even if a later word expands away or matches no file.
    // `--` 以降はオプションではなく、位置パラメータ付きの `set` は決して出力しない — 後続の単語が
    // 展開で消えたり、どのファイルにも一致しなかったりしても同様。
    if (word.text === '--') return true;
    if (/^[-+][A-Za-z]+$/.test(word.text)) {
      if (word.text.includes('p')) return false;
      if (word.text.endsWith('o') && i === words.length - 1) return false;
      continue;
    }
    if (word.expandable) return false;
  }
  return true;
}

// 【補足】独立コマンド 1 つが stdout に何も書かないと証明できるか。先頭語が NO_STDOUT_FIRST_WORDS
// にあれば是、`export` はリテラルな NAME / NAME=value だけなら是、`set` は setOperandsAreSilent()
// に従う。それ以外は否（出力しうるものとして扱う）。
function writesNoStdout(command: string): boolean {
  const words = shellWords(command.replace(/^[()\s]+/, ''));
  const first = words[0]?.text;
  if (first === undefined) return true;
  if (NO_STDOUT_FIRST_WORDS.has(first)) return true;
  const operands = words.slice(1);
  if (first === 'export') {
    // A literal `NAME` / `NAME=value` word can never be read as an option. It
    // must also survive the shell: any expandable operand could be deleted by
    // `nullglob`, leaving a bare `export`. That refuses `export PATH=$PATH:/x`,
    // which bash itself keeps, because the expanded word cannot be proven to
    // survive in every shell — a lost attribution, never a wrong one.
    // リテラルな `NAME` / `NAME=value` の単語は、決してオプションとして読まれない。さらにシェルを
    // 生き延びる必要もある: 展開されうる引数は `nullglob` で削除され、素の `export` が残りうる。
    // そのため bash 自体は保持する `export PATH=$PATH:/x` も拒否する。展開後の単語があらゆるシェルで
    // 残ると証明できないからで — 失うのは帰属であって、誤った帰属にはならない。
    return (
      operands.length > 0 &&
      operands.every(
        (word) =>
          !word.expandable &&
          /^[A-Za-z_][A-Za-z0-9_]*(?:=[\s\S]*)?$/.test(word.text),
      )
    );
  }
  if (first === 'set') return setOperandsAreSilent(operands);
  return false;
}

/**
 * Whether a pipeline's downstream stage provably passes the creation's stdout
 * through. `tee` copies stdin to stdout (its operands are output FILES) and a
 * bare `cat` reads stdin. Any other stage may ignore stdin and print its own
 * output — `create | cat url.txt` prints the FILE, not the creation's result —
 * so the origin is no longer provable and nothing is attributed. An input
 * redirect overrides the pipe as well: in `create | tee < url.txt` the `tee`
 * reads the FILE, so even a passthrough command no longer proves the source.
 *
 * 日本語
 * パイプラインの下流ステージが、作成コマンドの stdout をそのまま通すと証明できるか。`tee` は stdin を
 * stdout にコピーし（引数は出力先ファイル）、素の `cat` は stdin を読む。それ以外のステージは stdin を
 * 無視して自分の出力を出すかもしれない — `create | cat url.txt` は作成の結果ではなく「ファイル」を
 * 出力する — ので、出所が証明できなくなり、何も帰属させない。入力リダイレクトもパイプを上書きする:
 * `create | tee < url.txt` では `tee` は「ファイル」を読むので、素通しのコマンドであっても出所の
 * 証明にならない。
 */
function passesStdinThrough(rawStage: string): boolean {
  const stage = stripQuotedSpans(stripShellComment(rawStage)).trim();
  // `< file` and `<<< word` both replace the pipe as this stage's stdin.
  // `< file` も `<<< word` も、このステージの stdin としてパイプを置き換える。
  if (stage.includes('<')) return false;
  return /^tee(?:\s|$)/.test(stage) || stage === 'cat';
}

/**
 * Whether the creation's output cannot be proven to be the result we see. The
 * visible stdout must be provably the creation's: attribute only when exactly
 * ONE independent command writes to stdout and that command leads with the
 * creation. Any other stdout-producing command — before OR after the creation,
 * API or not (`cat url.txt` prints a comment URL just as a read does) — makes
 * the origin unprovable. A command whose stdout is redirected (`> file`,
 * `>/dev/null`, `&>`), a pure assignment, or a no-stdout builtin (`cd`, `unset`,
 * `shift`, `wait`, …; `export`/`set` only in provably silent operand forms) /
 * bare shell closer contributes no visible output and does not block: the heredoc that
 * writes the body to a file still lets the creation that follows it attribute,
 * and `cd … && create` is not vetoed. A stderr-only redirect (`2>`) does NOT
 * silence stdout. A pipe keeps a pipeline together only while every downstream
 * stage provably passes that stdout through (`create | tee`, `create | cat`);
 * `create | cat url.txt` prints a FILE, and an input redirect overrides the pipe
 * (`create | tee < url.txt`), so both attribute nothing. Silence is judged from
 * the argument TEXT with the shell's own quote removal, never from
 * quote-stripped spans — `export '-p'`, `export \-p` and `export $'-p'` all print
 * just like `export -p`, and only literal `NAME`/`NAME=value` operands (or a
 * provably silent `set` option list) are exempt, where "literal" is a whitelist
 * of characters that cannot expand (see LITERAL_WORD_CHAR) rather than a list
 * of dangerous ones: `nullglob` deletes `set *` and extglob `set @(zzz)` alike,
 * leaving a bare, printing `set`. Quoted characters are literal and stay exempt.
 * A shell conditional/loop is ambiguous (static analysis cannot prove which
 * branch executed). When the source cannot be proven, attribute nothing
 * (fail-open: the author may self-echo once, but a mere reader is never
 * credited with comments it only read).
 *
 * 日本語
 * 作成コマンドの出力が、いま見えている結果だと証明できないか（true = 曖昧で帰属不可）。見えている
 * stdout は作成のものだと証明できなければならない: stdout に書く独立コマンドがちょうど「1 つ」で、
 * そのコマンドが作成で始まる場合にのみ帰属させる。他に stdout を出すコマンドがあれば — 作成の前でも
 * 後でも、API でもそうでなくても（`cat url.txt` は読み取りと同じようにコメント URL を出力する） —
 * 出所は証明不能になる。stdout がリダイレクトされたコマンド（`> file`、`>/dev/null`、`&>`）、純粋な
 * 代入、stdout を出さない組み込みコマンド（`cd`、`unset`、`shift`、`wait` …。`export`/`set` は無音と
 * 証明できる引数形式のときだけ）/ 素のシェルの閉じ記号は、目に見える出力に寄与しないので妨げに
 * ならない: 本文をファイルに書くヒアドキュメントがあっても、その後に続く作成は帰属でき、
 * `cd … && create` も拒否されない。stderr だけのリダイレクト（`2>`）は stdout を黙らせ「ない」。
 * パイプがパイプラインを一体に保つのは、下流の全ステージがその stdout を素通しすると証明できる間だけ
 * （`create | tee`、`create | cat`）。`create | cat url.txt` は「ファイル」を出力し、入力リダイレクトは
 * パイプを上書きする（`create | tee < url.txt`）ので、どちらも何も帰属させない。無音かどうかは、
 * シェル自身のクォート除去を施した引数の「テキスト」から判断し、クォート範囲を除去したものからは
 * 決して判断しない — `export '-p'`、`export \-p`、`export $'-p'` はどれも `export -p` と同様に出力する。
 * 免除されるのはリテラルな `NAME`/`NAME=value` 引数（または無音と証明できる `set` のオプション列）
 * だけで、「リテラル」は危険な文字の列挙ではなく、展開されえない文字の許可リスト（LITERAL_WORD_CHAR
 * 参照）で定義する: `nullglob` は `set *` も extglob の `set @(zzz)` も同じように削除し、素の（出力
 * する）`set` を残す。クォートされた文字はリテラルなので免除のまま。シェルの条件分岐/ループは曖昧
 * （どの分岐が実行されたかを静的解析では証明できない）。出所が証明できないときは何も帰属させない
 * （フェイルオープン: 作者が自分の投稿を一度受け取ることはあっても、単なる読み手が、読んだだけの
 * コメントの作者と認定されることは決してない）。
 */
function creationOutputIsAmbiguous(stripped: string): boolean {
  const segments = commandSegments(stripped).map((segment) =>
    stripQuotedSpans(stripShellComment(segment)),
  );
  if (
    segments.some((segment) =>
      /^\s*(?:if|then|else|elif|fi|case|esac|while|until|for|do|done)\b/.test(
        segment,
      ),
    )
  ) {
    return true;
  }
  const apiCommands = segments.filter((segment) =>
    API_COMMAND_LEAD.test(segment),
  );
  if (apiCommands.length >= 2) return true;
  // Structural source proof over the WHOLE command: count the independent
  // commands that write to stdout; the creation must be the only one.
  // コマンド「全体」に対する構造的な出所の証明: stdout に書く独立コマンドを数える。作成がその
  // 唯一のものでなければならない。
  const producers: string[] = [];
  for (const independent of splitIndependentCommands(stripped)) {
    const probe = stripQuotedSpans(stripShellComment(independent)).trim();
    if (probe === '') continue;
    if (hasStdoutRedirect(probe)) continue;
    // Silence is decided on the argument TEXT, never on quote-stripped spans:
    // stripping turns `export '-p'` into `export ''`, an empty operand that
    // would look silent even though the shell prints the variables.
    // 無音かどうかは引数の「テキスト」で判断し、クォート範囲を除去したものでは決して判断しない:
    // 除去すると `export '-p'` が `export ''` になり、シェルは変数を出力するのに、空の引数のため
    // 無音に見えてしまう。
    if (writesNoStdout(stripShellComment(independent).trim())) continue;
    // A pure assignment produces no stdout; an env-prefixed creation does (and
    // is recognised as a creation, so it is not excluded here).
    // 純粋な代入は stdout を出さない。環境変数を前置きした作成は出す（そして作成として認識されるので、
    // ここでは除外されない）。
    if (
      !segmentIsCreation(independent) &&
      /^[A-Za-z_][A-Za-z0-9_]*=/.test(probe)
    ) {
      continue;
    }
    producers.push(independent);
  }
  if (producers.length !== 1) return true;
  const stages = commandSegments(producers[0]!).filter(
    (stage) => stage.trim() !== '',
  );
  if (stages.length === 0 || !segmentIsCreation(stages[0]!)) return true;
  // Leading the pipeline is not enough: every downstream stage must provably
  // pass that stdout through, or it may print its own output instead.
  // パイプラインの先頭であるだけでは不十分: 下流の全ステージがその stdout を素通しすると証明できなければ
  // ならない。さもないと代わりに自分の出力を出しているかもしれない。
  return stages.slice(1).some((stage) => !passesStdinThrough(stage));
}

/**
 * Which collection the creation stage targeted, for bare JSON `id`s. Inspect the
 * creation stage only, so a command that also reads another collection does not
 * key the created id to the wrong one.
 *
 * 日本語
 * 作成ステージがどのコレクションを対象にしたか（素の JSON `id` をどちらの種別の識別子にするか
 * 決めるため）。作成ステージだけを調べるので、別のコレクションも読むコマンドであっても、作成された
 * id を誤った種別に結び付けることはない。
 */
function creationTarget(
  segment: string,
): 'issue-comment' | 'review-comment' | undefined {
  const unwrapped = segment.replace(/['"]/g, '');
  if (/\bissues\/\d+\/comments\b/.test(unwrapped)) return 'issue-comment';
  if (/\bpulls\/\d+\/comments\b/.test(unwrapped)) return 'review-comment';
  return undefined;
}

/**
 * The leading balanced `{…}` object, tolerating a trailer: real creations often
 * print the JSON object and then a status line (`…}\nALL DONE`). Returns the
 * object's substring, or undefined when the braces never balance. Braces inside
 * JSON strings do not count. The caller still requires the output to start with
 * `{`, so this only relaxes the trailing edge, not the leading one.
 *
 * 日本語
 * 先頭にある、括弧の釣り合った `{…}` オブジェクト（後続のテキストは許容する）: 実際の作成コマンドは
 * JSON オブジェクトを出力した後にステータス行を出すことが多い（`…}\nALL DONE`）。オブジェクト部分の
 * 部分文字列を返し、括弧が最後まで釣り合わなければ undefined を返す。JSON 文字列内の括弧は数えない。
 * 呼び出し側は出力が `{` で始まることを引き続き要求するので、緩めるのは末尾側だけで、先頭側ではない。
 */
function leadingJsonObject(text: string): string | undefined {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return text.slice(0, i + 1);
    }
  }
  return undefined;
}

/**
 * Extract posted comment identifiers from one parsed transcript entry.
 * Returns an empty array for anything that is not a shell creation result.
 * Never throws on malformed input.
 *
 * 日本語
 * パース済みのトランスクリプトエントリ 1 件から、投稿されたコメント識別子を抽出する。
 * シェルでの作成結果でないものには空配列を返す。不正な入力に対して例外を投げることはない。
 * 【補足】期待する構造: `{ type: 'tool_result', message: { parts: [{ functionResponse:
 * { name: 'run_shell_command', response: { output: 'Command: …\nDirectory: …\nOutput: …' } } }] } }`。
 * output 文字列をヘッダー（Command / Directory / Output / Error / Exit Code …）で区切って
 * コマンド部と結果部を取り出し、結果部から ID を拾う。
 */
export function extractPostedCommentIds(entry: unknown): string[] {
  if (entry === null || typeof entry !== 'object') return [];
  const record = entry as Record<string, unknown>;
  if (record['type'] !== 'tool_result') return [];
  const message = record['message'];
  if (message === null || typeof message !== 'object') return [];
  const parts = (message as Record<string, unknown>)['parts'];
  if (!Array.isArray(parts)) return [];

  const ids = new Set<string>();
  for (const part of parts) {
    if (part === null || typeof part !== 'object') continue;
    const functionResponse = (part as Record<string, unknown>)[
      'functionResponse'
    ];
    if (functionResponse === null || typeof functionResponse !== 'object') {
      continue;
    }
    const fr = functionResponse as Record<string, unknown>;
    const name = fr['name'];
    if (typeof name !== 'string' || !SHELL_TOOL_NAMES.has(name)) continue;
    const response = fr['response'];
    if (response === null || typeof response !== 'object') continue;
    const output = (response as Record<string, unknown>)['output'];
    const commandPrefix = 'Command: ';
    if (typeof output !== 'string' || !output.startsWith(commandPrefix)) {
      continue;
    }

    // The shell tool echoes "Command: <cmd>\nDirectory: ...\nOutput (stdout
    // and stderr combined): <result>\nExecution Error: ...". Recorded
    // transcripts keep the earlier "Output:" / "Error:" labels.
    // シェルツールは "Command: <cmd>\nDirectory: ...\nOutput (stdout and stderr combined): <result>\n
    // Execution Error: ..." をそのまま出力する。記録済みのトランスクリプトには以前の "Output:" /
    // "Error:" ラベルが残っている（両形式に対応する必要がある）。
    // 【補足】以下では、結果部の終端（Error 行や Exit Code のフッター）を特定する。出力の中に
    // 別のヘッダーが紛れて二重になっているなど構造が曖昧なときは continue で諦める（偽装対策）。
    const headerPattern =
      /\nDirectory: [^\n]*(?:\n(?!Directory: |Output(?: \(stdout and stderr combined\))?: )[^\n]*)*\n(Output(?: \(stdout and stderr combined\))?): /g;
    const header = headerPattern.exec(output);
    const outputPattern = /\n(Output(?: \(stdout and stderr combined\))?): /g;
    const boundary = header ?? outputPattern.exec(output);
    if (!boundary) continue;

    const command = stripHeredocBodies(
      output.slice(commandPrefix.length, boundary.index),
    );
    if (command === undefined) continue;
    const segment = creationSegment(command);
    if (!segment) continue;
    const resultStart = boundary.index + boundary[0].length;
    const errorPrefix =
      boundary[1] === 'Output' ? '\nError:' : '\nExecution Error:';
    const firstError = output.indexOf(errorPrefix, resultStart);
    const footerPattern =
      /\nExit Code: (-?\d+|\(none\))(?:\nSignal: (?:-?\d+|\(none\))\nProcess Group PGID: (?:-?\d+|\(none\)))?(?=\n\n|\n?$)/g;
    footerPattern.lastIndex = firstError === -1 ? output.length : firstError;
    const footer = firstError === -1 ? null : footerPattern.exec(output);
    const metadataStart = footer?.index ?? output.length;
    const nextHeader = header ? headerPattern.exec(output) : null;
    if (nextHeader && nextHeader.index < metadataStart) continue;

    const successError = `${errorPrefix} (none)`;
    const successErrorStart = metadataStart - successError.length;
    const resultEnd =
      footer?.[1] === '0' &&
      successErrorStart >= resultStart &&
      output.startsWith(successError, successErrorStart)
        ? successErrorStart
        : firstError === -1
          ? metadataStart
          : firstError;
    outputPattern.lastIndex = header ? resultEnd : resultStart;
    const nextOutput = outputPattern.exec(output);
    if (nextOutput && nextOutput.index < metadataStart) continue;
    const result = output.slice(resultStart, resultEnd);

    // The output must be attributable to the creation. When another gh/curl
    // command runs AFTER the creation, it may have produced the output —
    // whatever its shape (URL, JSON object, or bare id) — so attribute nothing
    // (fail-open: the author may self-echo once, but a mere reader is never
    // credited with comments it only read). This gates every result shape below,
    // not just the bare-URL one.
    // 出力は作成コマンドに帰属できなければならない。作成の「後に」別の gh/curl コマンドが走ると、
    // その形（URL、JSON オブジェクト、素の id）に関係なく、そちらが出力を生んだかもしれないので、
    // 何も帰属させない（フェイルオープン: 作者が自分の投稿を一度受け取ることはあっても、単なる読み手が
    // 読んだだけのコメントの作者と認定されることは決してない）。これは素の URL の形だけでなく、
    // 以下のすべての結果の形に対する関門になる。
    if (creationOutputIsAmbiguous(command)) continue;

    // Harvest only a creation-shaped response, never a listing or free text.
    // Prefer the structured result: a single JSON object's top-level id is the
    // created comment, and a URL quoted inside its body is data, not another
    // posted comment — so do not URL-scan a structured result. A bare id is the
    // `--jq '.id'` shape; a single comment URL is the `gh pr comment` shape.
    // 作成らしい応答だけを収穫し、一覧や自由文からは決して拾わない。構造化された結果を優先する:
    // 単一の JSON オブジェクトのトップレベルの id が作成されたコメントであり、その本文に引用された URL は
    // データであって別の投稿コメントではない — したがって構造化された結果を URL 走査しない。素の id は
    // `--jq '.id'` の形、単一のコメント URL は `gh pr comment` の形である。
    // 【補足】URL 形式では `issuecomment-<id>`（issue コメント）と `discussion_r<id>`（レビューコメント）
    // を探し、ちょうど 1 件だけ見つかった場合にのみ採用する（複数なら一覧の可能性があるため）。
    const target = creationTarget(segment);
    const trimmed = result.trim();
    const keyFor = (id: string | number): string =>
      target === 'issue-comment' ? issueCommentKey(id) : reviewCommentKey(id);
    if (target && trimmed.startsWith('{')) {
      // A creation may print the JSON object plus a trailer line (`…}\nALL
      // DONE`); parse the leading balanced object rather than requiring the
      // whole output to be JSON.
      // 作成コマンドは JSON オブジェクトに続けて後続行（`…}\nALL DONE`）を出すことがあるので、
      // 出力全体が JSON であることを要求せず、先頭の釣り合ったオブジェクトをパースする。
      const objectText = leadingJsonObject(trimmed);
      try {
        const parsed: unknown =
          objectText === undefined ? undefined : JSON.parse(objectText);
        if (
          parsed !== null &&
          typeof parsed === 'object' &&
          !Array.isArray(parsed)
        ) {
          const id = (parsed as { id?: unknown }).id;
          if (typeof id === 'number' && Number.isSafeInteger(id)) {
            ids.add(keyFor(id));
            continue;
          }
        }
      } catch {
        // Not JSON; fall through to the bare shapes.
        // JSON ではない。素の形（id / URL）の判定にフォールスルーする。
      }
    }
    if (target && /^\d+$/.test(trimmed)) {
      ids.add(keyFor(trimmed));
      continue;
    }
    const urlMatches = [...result.matchAll(/issuecomment-(\d+)/g)].map((m) =>
      issueCommentKey(m[1]!),
    );
    urlMatches.push(
      ...[...result.matchAll(/discussion_r(\d+)/g)].map((m) =>
        reviewCommentKey(m[1]!),
      ),
    );
    if (urlMatches.length === 1) {
      ids.add(urlMatches[0]!);
    }
  }
  return [...ids];
}

// 【補足】トランスクリプトごとの増分走査キャッシュ。size/mtimeMs が変わっていなければ ids を再利用し、
// 増えていれば offset から追加分だけ読む。
interface TranscriptScanCache {
  size: number;
  mtimeMs: number;
  /** Bytes consumed up to (and including) the last complete newline. （最後の完全な改行まで（それを含む）消費したバイト数） */
  offset: number;
  ids: Set<string>;
}

const scanCache = new Map<string, TranscriptScanCache>();

/**
 * Bound the cache like the worker's wake-cwd cache: each entry retains a full
 * id set for the life of the process, so an unbounded map would grow with every
 * session ever looked up. Evict the oldest entry when full; an evicted session
 * simply rescans on its next lookup.
 *
 * 日本語
 * ワーカーの wake-cwd キャッシュと同様にキャッシュに上限を設ける: 各エントリはプロセスの生存期間中
 * 完全な id 集合を保持するので、上限が無いと、これまで参照されたすべてのセッションの分だけ Map が
 * 膨らみ続ける。満杯なら最も古いエントリを追い出す。追い出されたセッションは次回の参照で単に再走査
 * される。
 * 【補足】JS の Map は挿入順を保つので、`keys().next()` が最も古く挿入されたキーになる（FIFO）。
 */
const MAX_TRANSCRIPT_SCAN_CACHE = 256;

/** Test hook: drop cached scans (e.g. when a fixture rewrites a transcript). （テスト用フック: キャッシュ済みの走査結果を破棄する（例: フィクスチャがトランスクリプトを書き換えたとき）） */
export function clearPostedCommentScanCache(): void {
  scanCache.clear();
}

// 【補足】ファイルの [start, end) のバイト範囲を UTF-8 文字列として読む。createReadStream の end は
// 「含む」指定なので end - 1 を渡す。ストリームのイベント（data/error/end）を Promise に包んでいる。
async function readRange(
  path: string,
  start: number,
  end: number,
): Promise<string> {
  if (end <= start) return '';
  const chunks: Buffer[] = [];
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(path, { start, end: end - 1 });
    stream.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    stream.on('error', reject);
    stream.on('end', resolve);
  });
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Return the set of comment identifiers the session at `transcriptPath` has
 * posted, scanning incrementally: an unchanged file is answered from cache,
 * a grown file scans only the appended bytes, and a shrunk file rescans from
 * the start. Transcripts are append-only per session, so growth is treated as
 * an append; a file replaced in place by a larger one is not detected (the
 * per-session path makes this a non-goal). A missing or unreadable transcript
 * yields an empty set (fail-open for delivery) — the caller logs it; it is
 * never a reason to prune bindings.
 *
 * 日本語
 * `transcriptPath` のセッションが投稿したコメント識別子の集合を、増分走査で返す: 変化の無いファイルは
 * キャッシュから答え、伸びたファイルは追記されたバイトだけを走査し、縮んだファイルは最初から再走査する。
 * トランスクリプトはセッションごとに追記専用なので、伸びは追記とみなす。より大きなファイルで同じ場所が
 * 置き換えられた場合は検出しない（セッション単位のパスなので、これは目標外）。トランスクリプトが
 * 存在しない・読めない場合は空集合を返す（配信に対してフェイルオープン）— 呼び出し側がログに残す。
 * これがバインディングを刈り込む理由になることは決してない。
 */
export async function postedCommentIdsForTranscript(
  transcriptPath: string,
): Promise<ReadonlySet<string>> {
  let stats: Awaited<ReturnType<typeof stat>>;
  try {
    stats = await stat(transcriptPath);
  } catch {
    scanCache.delete(transcriptPath);
    return new Set();
  }
  if (!stats.isFile()) return new Set();

  const cached = scanCache.get(transcriptPath);
  if (
    cached &&
    cached.size === stats.size &&
    cached.mtimeMs === stats.mtimeMs
  ) {
    return cached.ids;
  }

  let offset = 0;
  let ids = new Set<string>();
  if (cached && stats.size > cached.size) {
    offset = cached.offset;
    ids = new Set(cached.ids);
  }

  let text: string;
  try {
    text = await readRange(transcriptPath, offset, stats.size);
  } catch {
    return cached?.ids ?? new Set();
  }

  // Consume only complete lines; leave a trailing partial line for the next
  // scan so a mid-write append is never parsed as a broken record.
  // 完全な行だけを消費する。末尾の不完全な行は次回の走査に残し、書き込み途中の追記が壊れたレコードとして
  // パースされることがないようにする。
  // 【補足】offset はバイト単位なので、文字数ではなく Buffer.byteLength で UTF-8 のバイト数を数える。
  // 1 行に 1 つの JSON（JSONL 形式）。パースできない行は読み飛ばす。
  const lastNewline = text.lastIndexOf('\n');
  const consumable = lastNewline === -1 ? '' : text.slice(0, lastNewline + 1);
  const consumedBytes = Buffer.byteLength(consumable, 'utf8');
  for (const line of consumable.split('\n')) {
    if (!line.trim()) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    for (const id of extractPostedCommentIds(entry)) ids.add(id);
  }

  if (
    scanCache.size >= MAX_TRANSCRIPT_SCAN_CACHE &&
    !scanCache.has(transcriptPath)
  ) {
    const oldest = scanCache.keys().next().value;
    if (oldest !== undefined) scanCache.delete(oldest);
  }
  scanCache.set(transcriptPath, {
    size: stats.size,
    mtimeMs: stats.mtimeMs,
    offset: offset + consumedBytes,
    ids,
  });
  return ids;
}
