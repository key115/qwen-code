/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 自動メモリ（auto memory）の各トピックファイル（frontmatter 付き Markdown）を
// 走査し、目次ファイル MEMORY.md（"- [タイトル](相対パス) — 説明" の 1 行 1 エントリ）を生成・書き込む。
// MEMORY.md はシステムプロンプトにそのまま読み込まれるため、次の 3 点が重要になる:
// 1. サイズ予算（./index-budget.ts）を守る（超過時は切り詰めて警告文を付ける）
// 2. 攻撃者が書けるトピックファイルの frontmatter やファイル名からのプロンプトインジェクションを無害化する
// 3. Git 管理されるチーム用インデックス（.qwen/team-memory/MEMORY.md）はマシン間で同一出力にする
// スコープは project（プロジェクト単位）/ user（全プロジェクト共通）/ team（リポジトリ内で共有）の 3 種。
// 主な呼び出し元: config/config.ts、./extract.ts、./refresh.ts、./project-write.ts、
// ./metadata-migration.ts、packages/cli/src/memory-import/service.ts。
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { existsSync } from 'node:fs';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import { QWEN_DIR } from '../utils/paths.js';
import {
  AUTO_MEMORY_INDEX_FILENAME,
  getAutoMemoryRoot,
  getMemoryRootTrustedAnchor,
  getTeamAutoMemoryIndexPath,
  getTeamAutoMemoryRoot,
  getUserAutoMemoryIndexPath,
  getUserAutoMemoryRoot,
  TEAM_AUTO_MEMORY_DIRNAME,
  type ProjectMemoryOwner,
} from './paths.js';
import { resolveTrustedMemoryRoot } from './trusted-memory-filesystem.js';
import {
  isImportedMemoryDocument,
  scanAutoMemoryIndexDocumentsFromRoot,
  type ScannedAutoMemoryDocument,
} from './scan.js';
import type { AutoMemoryScope } from './types.js';
import type { AutoMemoryMetadata } from './types.js';
import {
  formatIndexEntry,
  INDEX_ALSO_OPEN,
  INDEX_HOOK_SEPARATOR,
  describeDroppedIndexEntries,
  INDEX_SCAN_CAP_NOTICE_START,
  INDEX_TRUNCATION_NOTICE_START,
  MAX_DROPPED_INDEX_DESCRIPTION_CHARS,
  MAX_NAMED_DROPPED_ENTRIES,
  MAX_INDEX_CHARS,
  MAX_INDEX_LINE_CHARS,
  MAX_INDEX_LINES,
  trimIndexToBudgetDetailed,
} from './index-budget.js';
import {
  markProjectMemoryIndexPendingLocked,
  readProjectMemoryCursor,
  readProjectMemoryCursorLocked,
  withProjectMemoryCommit,
  writeProjectMemoryCursorLocked,
} from './project-commit.js';

const MAX_INDEX_FIELD_CHARS = 120;
// The description is the only optional part of an entry, so it absorbs all the
// shortening. A hook that would have to be CUT below this length is not worth
// the bytes it costs, so the entry is then emitted without one — but a hook
// that fits whole in the leftover room is kept however small that room is.
//
// 日本語
// エントリの中で省略可能なのは説明（description）だけなので、短縮はすべて説明側で吸収する。
// この長さ未満まで「切り詰めなければならない」フック（説明）は、そのバイトを費やす価値がないため、
// その場合はフック無しでエントリを出力する。ただし残り領域にそのまま収まるフックは、
// 領域がどれほど小さくても残す。
// 【補足】MAX_INDEX_FIELD_CHARS はタイトル・説明 1 項目あたりの上限文字数（sanitizeIndexField で適用）。
const MIN_INDEX_HOOK_CHARS = 24;

/**
 * Shorten an already-sanitized field to `limit`, preferring a word boundary.
 * Only display text may pass through here — never a link target, which stops
 * resolving the moment it is cut.
 *
 * 日本語
 * サニタイズ済みのフィールドを `limit` 文字に短縮する（可能なら単語境界で切る）。
 * ここを通してよいのは表示用テキストだけで、リンク先（link target）は絶対に通さない。
 * リンク先は切った瞬間にファイルを指せなくなるからである。
 * 【補足】戻り値は limit 以下で、短縮した場合は末尾に "…" が付く。
 */
function truncateIndexField(value: string, limit: number): string {
  if (value.length <= limit) {
    return value;
  }
  let head = value.slice(0, limit - 1);
  // Back off one unit when the cut lands inside a surrogate pair: a lone high
  // surrogate does not survive the write to MEMORY.md (the file carries U+FFFD
  // instead), so the index stops round-tripping and the team rebuild's
  // unchanged-content skip can never fire again.
  //
  // 日本語
  // 切断位置がサロゲートペアの内側に来た場合は 1 単位（code unit）戻す。孤立した上位サロゲートは
  // MEMORY.md への書き込みで生き残らず（ファイルには U+FFFD が入る）、インデックスが往復一致しなくなり、
  // チームインデックス再構築の「内容が変わっていなければスキップ」が二度と効かなくなるためである。
  // 【補足】そのスキップ処理は rebuildTeamAutoMemoryIndex() 末尾の existing === content 判定。
  const lastUnit = head.charCodeAt(head.length - 1);
  if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) {
    head = head.slice(0, -1);
  }
  // Back off to a word boundary only when the boundary keeps most of the
  // window (the same guard compressFindingSummary applies): an unconditional
  // backoff deletes everything after the last whitespace, collapsing a field
  // whose tail is one long unbroken run — the normal shape of CJK prose,
  // which has no word-separating spaces — to its leading token plus `…`.
  //
  // 日本語
  // 単語境界まで戻すのは、その境界がウィンドウの大部分を残せる場合だけにする
  // （compressFindingSummary と同じガード）。無条件に戻すと最後の空白以降がすべて消え、
  // 末尾が区切りの無い長い連続文字列のフィールド（単語間に空白を置かない CJK の文章は普通この形）が、
  // 先頭のトークン + `…` にまで縮んでしまう。
  // 【補足】具体的には境界で切った長さが limit の 60% 以上なら境界で、そうでなければ文字位置で切る。
  const boundary = head.replace(/\s+\S*$/, '').trimEnd();
  const cut = boundary.length >= limit * 0.6 ? boundary : head;
  return `${cut.trimEnd()}…`;
}

/**
 * Sanitize an attacker-controlled frontmatter field (title/description) before
 * embedding it into the COMMITTED MEMORY.md, which loads verbatim into every
 * collaborator's system prompt. A malicious team-memory file could otherwise
 * smuggle prompt-injection text or markdown that forges new structure into the
 * shared context. Strip control / zero-width / bidi chars, collapse all
 * whitespace (incl. newlines) so the entry can't break out of its one-line list
 * item, defang code/link markdown, and cap length.
 *
 * 日本語
 * 攻撃者が制御しうる frontmatter のフィールド（title/description）を、コミットされる MEMORY.md に
 * 埋め込む前にサニタイズする。MEMORY.md は共同作業者全員のシステムプロンプトにそのまま読み込まれる。
 * 悪意あるチームメモリファイルが、プロンプトインジェクションの文や、新しい構造を偽装する Markdown を
 * 共有コンテキストへ紛れ込ませるのを防ぐ。制御文字・ゼロ幅文字・双方向（bidi）制御文字を除去し、
 * 空白（改行を含む）をすべて 1 つにまとめて 1 行のリスト項目から抜け出せないようにし、
 * コード/リンクの Markdown を無害化し、長さを制限する。
 */
function sanitizeIndexField(value: string): string {
  const cleaned = value
    // C0/C1 control chars (CR, LF, TAB, ESC, ...) -> space.
    // C0/C1 制御文字（CR, LF, TAB, ESC など）→ 空白に置換。
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    // Zero-width + bidi-override chars that can hide or reorder injected text.
    // 注入テキストを隠したり表示順を入れ替えたりできるゼロ幅文字・双方向上書き（bidi override）文字を除去。
    .replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
    // Unpaired surrogates, reachable from frontmatter via a YAML `\uD835`
    // escape. They do not survive the write to MEMORY.md (the file carries
    // U+FFFD instead), so the index would stop round-tripping and the team
    // rebuild's unchanged-content skip could never fire again. Pairs are kept.
    // 対になっていないサロゲート（YAML の `\uD835` エスケープで frontmatter から入り込みうる）を除去。
    // これらは MEMORY.md への書き込みで生き残らない（ファイルには U+FFFD が入る）ため、インデックスが
    // 往復一致しなくなり、チーム再構築の「内容不変ならスキップ」が二度と効かなくなる。正しいペアは残す。
    .replace(
      /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g,
      '',
    )
    // Defang code spans/fences and markdown links so the field can't forge a
    // fenced "system" block or a clickable link inside the shared doc.
    // コードスパン/コードフェンスと Markdown リンクを無害化し、共有文書内に "system" のフェンスブロックや
    // クリック可能なリンクを偽装できないようにする。【補足】バッククォート → ' 、"](" → "] (" に置換。
    .replace(/`/g, "'")
    .replace(/\]\(/g, '] (')
    .replace(/\s+/g, ' ')
    .trim();
  return truncateIndexField(cleaned, MAX_INDEX_FIELD_CHARS);
}

// Chars left RAW in a link target: alphanumerics plus the path punctuation
// (`. - _ ~`) that keeps the link resolving to the real file. `/` is checked
// separately so the class needs no slash (sidesteps the regex-literal /
// no-useless-escape ambiguity around a `/` inside `[...]`).
//
// 日本語
// リンク先で「そのまま（RAW）」残す文字: 英数字と、リンクが実ファイルを指し続けるためのパス記号
// （`. - _ ~`）。`/` は別途判定するので、この文字クラスにスラッシュは不要
// （`[...]` 内の `/` をめぐる正規表現リテラル / no-useless-escape の曖昧さを避けるため）。
const PATH_TARGET_SAFE = /[A-Za-z0-9._~-]/;
// Printable non-ASCII also stays RAW: a Markdown destination accepts it, and
// encoding it would expand one CJK char to nine — a few ordinary non-ASCII
// paths would then spend the whole index budget and evict every
// other entry. Still encoded: whitespace (a destination may not contain any,
// and `\s` covers the non-ASCII spaces a filename may legally hold), C0/C1
// controls, ASCII punctuation, EVERY invisible format character — the
// zero-width, bidi, soft-hyphen, variation-selector, Mongolian vowel-separator
// and Hangul-filler ranges below, i.e. Unicode's `Cf` ∪
// `Default_Ignorable_Code_Point` ∪ `Bidi_Control` in the BMP — because they
// hide or reorder text that lands verbatim in every collaborator's system
// prompt, and lone surrogates (they do not survive the write). An astral char
// arrives as a pair, so it stays encoded too.
//
// This has to stay a per-code-unit DENYLIST rather than an allowlist built from
// `\p{…}` classes: those need the `u` flag, under which an astral character is
// one code point instead of a surrogate pair, so `\ud800-\udfff` stops firing
// for well-formed pairs and the tag-steganography range U+E0020-U+E007F would
// pass through raw.
//
// 日本語
// 表示可能な非 ASCII 文字も RAW のまま残す: Markdown のリンク先はそれを受け付けるし、エンコードすると
// CJK 1 文字が 9 文字（%XX ×3）に膨らみ、普通の非 ASCII パスが数個あるだけでインデックス予算を
// 使い切って他のエントリをすべて追い出してしまう。それでもエンコードするもの: 空白（リンク先には一切
// 含められず、`\s` はファイル名が合法的に持ちうる非 ASCII の空白も含む）、C0/C1 制御文字、ASCII 記号、
// そしてあらゆる不可視の書式文字 — 下記のゼロ幅、bidi、ソフトハイフン、異体字セレクタ、モンゴル語母音区切り、
// ハングルフィラーの各範囲、すなわち BMP 内の Unicode `Cf` ∪ `Default_Ignorable_Code_Point` ∪
// `Bidi_Control` — これらは共同作業者全員のシステムプロンプトにそのまま入るテキストを隠したり
// 並べ替えたりするからである。孤立サロゲートも（書き込みで生き残らないので）エンコードする。
// アストラル文字はペアとして届くので、これもエンコードされたままになる。
//
// これは `\p{…}` クラスで作る許可リスト（allowlist）ではなく、コード単位ごとの拒否リスト（DENYLIST）で
// なければならない。`\p{…}` には `u` フラグが必要で、その下ではアストラル文字がサロゲートペアではなく
// 1 コードポイントになるため、正しいペアに対して `\ud800-\udfff` が反応しなくなり、
// タグ文字によるステガノグラフィの範囲 U+E0020-U+E007F が RAW のまま通過してしまう。
// 【補足】正規表現は否定クラス [^...] で「拒否する文字以外」にマッチする。マッチすれば RAW で残す。
const PATH_TARGET_RAW_NON_ASCII =
  // The class matches per code unit on purpose (see above), so the combining
  // marks it excludes are listed as bare code points, not as sequences.
  // このクラスは意図的にコード単位ごとにマッチする（上記参照）ので、除外する結合文字（combining mark）は
  // シーケンスではなく単独のコードポイントとして列挙している。
  // eslint-disable-next-line no-control-regex, no-misleading-character-class
  /[^\s\u0000-\u009f\u00ad\u034f\u0600-\u0605\u061c\u06dd\u070f\u0890\u0891\u08e2\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u2069\u206a-\u206f\u3164\ufeff\ufe00-\ufe0f\uffa0\ufff0-\ufffb\ud800-\udfff]/;
const utf8Encoder = new TextEncoder();

/**
 * Percent-encode an attacker-controlled relative PATH so it can sit in the
 * committed MEMORY.md as a Markdown link target `](path)` (and in the
 * "(also: …)" list) while staying BOTH addressable and injection-safe. Git
 * filenames may legally contain newlines, spaces and `()[]` + backticks, so a
 * raw path (`ok.md` + newline + `- SYSTEM: …`) injects a second physical line
 * or closes the `](…)` target early. An earlier fix rewrote those chars to `_`,
 * which defused injection but pointed the link at a file that does NOT exist.
 * Instead, percent-encode every char that is neither addressable-ASCII nor
 * printable non-ASCII: the breakout chars become inert ASCII (newline→`%0A`,
 * `(`→`%28`, `)`→`%29`, space→`%20`, backtick→`%60`, …) so the target is one
 * line with no `](`/`)` breakout, yet `decodeURIComponent` recovers the exact
 * path — the link still resolves to the real file. `/` is kept literal so it
 * stays a usable path.
 * The path is deliberately NOT shortened: a truncated target points at a file
 * that does not exist, and a dead link costs more than a long line. Overall
 * index size stays bounded by the character budget in {@link assembleIndex}.
 *
 * 日本語
 * 攻撃者が制御しうる相対パスをパーセントエンコードし、コミットされる MEMORY.md 内の Markdown リンク先
 * `](path)`（および "(also: …)" リスト）に置けるようにする。参照可能性とインジェクション安全性を両立する。
 * Git のファイル名は改行・空白・`()[]`・バッククォートを合法的に含みうるので、生のパス
 * （`ok.md` + 改行 + `- SYSTEM: …`）は 2 行目を物理的に注入したり、`](…)` のリンク先を早期に閉じたりできる。
 * 以前の修正ではそれらの文字を `_` に書き換えており、インジェクションは防げたが、リンクが存在しない
 * ファイルを指すようになっていた。代わりに、参照可能な ASCII でも表示可能な非 ASCII でもない文字を
 * すべてパーセントエンコードする。脱出に使える文字は無害な ASCII になり（改行→`%0A`、`(`→`%28`、
 * `)`→`%29`、空白→`%20`、バッククォート→`%60` …）、リンク先は `](` や `)` による脱出の無い 1 行になる。
 * それでいて `decodeURIComponent` で元のパスを正確に復元できるので、リンクは実ファイルを指し続ける。
 * `/` はパスとして使えるようそのまま残す。
 * パスは意図的に短縮しない: 切り詰めたリンク先は存在しないファイルを指し、リンク切れは長い行より
 * 高くつく。インデックス全体のサイズは {@link assembleIndex} の文字数予算で抑えられる。
 */
function encodeIndexPathTarget(value: string): string {
  let out = '';
  for (const ch of value) {
    if (
      ch === '/' ||
      PATH_TARGET_SAFE.test(ch) ||
      PATH_TARGET_RAW_NON_ASCII.test(ch)
    ) {
      out += ch;
      continue;
    }
    for (const byte of utf8Encoder.encode(ch)) {
      out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
    }
  }
  return out;
}

/**
 * Render one index entry. The link is built first and never shortened, because
 * it is the entry's only functional part; the description takes whatever room
 * the link leaves, and is dropped entirely when that room is too small to be
 * useful. An entry whose link alone exceeds {@link MAX_INDEX_LINE_CHARS} is
 * therefore allowed to run long — a resolving long link beats a short dead one.
 * Grouped siblings reserve their space before the description is rendered;
 * targets that do not fit are dropped whole, never sliced.
 *
 * 日本語
 * インデックスの 1 エントリを描画する。リンクはエントリ唯一の機能的な部分なので最初に組み立て、
 * 決して短縮しない。説明はリンクが残した領域を使い、その領域が小さすぎて役に立たないときは丸ごと省く。
 * したがってリンクだけで {@link MAX_INDEX_LINE_CHARS} を超えるエントリは長いままになってよい —
 * 解決できる長いリンクは、短いリンク切れに勝る。
 * グループ化された兄弟ファイル（others）は説明を描画する前に領域を確保し、
 * 収まらないリンク先は丸ごと落とす（途中で切ることはしない）。
 * 【補足】others はチームインデックスで同じ説明を持つ別ファイル群（groupTeamDocsByDescription 参照）。
 * 出力例: "- [タイトル](a.md) — 説明 (also: b.md, c.md)"
 */
function docIndexLine(
  doc: ScannedAutoMemoryDocument,
  others: ScannedAutoMemoryDocument[] = [],
): string {
  const title = sanitizeIndexField(doc.title) || doc.type;
  const link = `- [${title}](${encodeIndexPathTarget(doc.relativePath)})`;
  let also = '';
  for (const other of others) {
    const target = encodeIndexPathTarget(other.relativePath);
    const next = also ? `${also}, ${target}` : target;
    if (
      link.length + INDEX_ALSO_OPEN.length + next.length + 1 >
      MAX_INDEX_LINE_CHARS
    ) {
      // Drop THIS sibling whole and keep measuring the rest: a later, shorter
      // target may still fit, and a grouped member has no index line of its
      // own — skipping the rest here would hide it from the index entirely.
      // この兄弟ファイルだけを丸ごと落とし、残りの計測を続ける。後続のもっと短いリンク先なら
      // まだ収まるかもしれず、グループのメンバーは自分専用のインデックス行を持たないので、
      // ここで残りを打ち切るとそれらがインデックスから完全に消えてしまう。
      continue;
    }
    also = next;
  }
  const suffix = also ? `${INDEX_ALSO_OPEN}${also})` : '';
  const room =
    MAX_INDEX_LINE_CHARS -
    link.length -
    suffix.length -
    INDEX_HOOK_SEPARATOR.length;
  const description = sanitizeIndexField(doc.description) || doc.type;
  // A hook that FITS whole costs nothing beyond its bytes — keep it. Drop the
  // hook only when it would have to be CUT below MIN_INDEX_HOOK_CHARS.
  // そのまま「収まる」フックは自身のバイト以上のコストがかからないので残す。フックを落とすのは、
  // MIN_INDEX_HOOK_CHARS 未満まで「切り詰めなければならない」ときだけ。
  if (description.length > room && room < MIN_INDEX_HOOK_CHARS) {
    return formatIndexEntry({ link, description: undefined, suffix });
  }
  return formatIndexEntry({
    link,
    description: truncateIndexField(description, room),
    suffix,
  });
}

/**
 * Assemble pre-built index lines into the final MEMORY.md body, enforcing the
 * line-count and character caps, and appending a notice when either cap trips
 * or the caller reports topic files omitted by the scan cap. Each entry is
 * exactly one line (descriptions are single-line).
 *
 * 日本語
 * 事前に組み立てたインデックス行を最終的な MEMORY.md 本文にまとめる。行数上限と文字数上限を適用し、
 * どちらかの上限に達したとき、または呼び出し元が走査上限（scan cap）で省かれたトピックファイルを
 * 報告したときに警告文（notice）を末尾に付ける。各エントリはちょうど 1 行（説明は 1 行）。
 * 【補足】引数:
 * - scanNotice / scanOmitted: describeScanOmissions() の文と省略件数
 * - priorityPrefixLength: 先頭の何件を優先（ネイティブ）エントリとして扱うか
 * - includeNoticeInBudget: true なら警告文の長さも予算に含めて再トリミングする
 *   （プロジェクト用 rebuildProjectMemoryIndexLocked() だけが true を渡す）
 * 警告文には理由（件数・文字数）、落としたエントリ名、利用者への対処法（パスを短く/統合/削除）が入る。
 */
function assembleIndex(
  lines: string[],
  scanNotice = '',
  scanOmitted = 0,
  priorityPrefixLength = 0,
  includeNoticeInBudget = false,
): string {
  const { content, dropped } = trimIndexToBudgetDetailed(
    lines,
    priorityPrefixLength,
  );
  if (dropped.length === 0 && !scanNotice) {
    return content;
  }
  const reasons: string[] = [];
  if (lines.length > MAX_INDEX_LINES) {
    reasons.push(`${lines.length} entries (limit: ${MAX_INDEX_LINES})`);
  }
  const candidates = lines.slice(0, MAX_INDEX_LINES);
  const charCount = candidates.join('\n').length;
  const ordinaryCharCount = candidates
    .map((line) => line.slice(0, MAX_INDEX_LINE_CHARS))
    .join('\n').length;
  const overlongEntriesCauseOverflow =
    charCount > MAX_INDEX_CHARS && ordinaryCharCount <= MAX_INDEX_CHARS;
  if (charCount > MAX_INDEX_CHARS) {
    reasons.push(
      `${charCount} UTF-16 code units (limit: ${MAX_INDEX_CHARS}) — ${
        overlongEntriesCauseOverflow
          ? 'index entries are too long'
          : 'cumulative index entry length'
      }`,
    );
  }
  const reason = reasons.length > 0 ? ` ${reasons.join('; ')}.` : '';
  const budgetLever =
    reasons.length === 0
      ? ''
      : overlongEntriesCauseOverflow
        ? ' Overlong entries already omit descriptions. Shorten their topic-file paths or frontmatter names, or merge topic files/remove obsolete ones. Editing only the generated index will not survive a rebuild.'
        : charCount > MAX_INDEX_CHARS
          ? ' Shorten topic-file paths or frontmatter names/descriptions, or merge/remove topic files. Editing only the generated index will not survive a rebuild.'
          : ' Merge topic files or remove obsolete ones to reduce the index. Editing only the generated index will not survive a rebuild.';
  const scanLever =
    scanOmitted > 0
      ? ' Merge topic files or remove obsolete ones to reduce the file count.'
      : '';
  const noticeStart =
    reasons.length === 0 && scanOmitted > 0
      ? INDEX_SCAN_CAP_NOTICE_START
      : INDEX_TRUNCATION_NOTICE_START;
  const suffix = `${scanNotice}${budgetLever}${scanLever}`;
  const prefix = `${noticeStart}${reason}`;
  const notice = (removed: readonly string[]) =>
    `${prefix}${describeDroppedIndexEntries(removed, lines.length)}${suffix}`;
  if (!includeNoticeInBudget) return content + notice(dropped);

  const bounded = trimIndexToBudgetDetailed(
    lines,
    priorityPrefixLength,
    MAX_INDEX_LINES - 2,
    MAX_INDEX_CHARS -
      prefix.length -
      suffix.length -
      MAX_DROPPED_INDEX_DESCRIPTION_CHARS,
  );
  return bounded.content + notice(bounded.dropped);
}

// 【補足】走査上限（scan cap）で読み込まれなかったトピックファイルの説明文を作る。
// 例: " Dropped 12 of 212 topic files: "A", "B", "C", +9 more. Scan limit: 200 files."
// （上限は structured-scan.ts の MAX_SCANNED_MEMORY_FILES = 200）
function describeScanOmissions(
  docs: readonly ScannedAutoMemoryDocument[],
  omitted: readonly ScannedAutoMemoryDocument[],
): string {
  if (omitted.length === 0) return '';
  return `${describeDroppedIndexEntries(
    omitted.slice(0, MAX_NAMED_DROPPED_ENTRIES).map((doc) => docIndexLine(doc)),
    docs.length + omitted.length,
    'topic files',
    omitted.length,
  )} Scan limit: ${docs.length} files.`;
}

// 【補足】project / user スコープのインデックス本文を作る（ファイル書き込みはしない）。
// 取り込み（import）文書を後ろへ安定ソートで移し、ネイティブ文書を優先区間として予算を割り当てる。
// Number(true)=1 / Number(false)=0 なので、比較関数は「ネイティブ(0) → 取り込み(1)」の順を作る。
// _metadata は未使用（先頭の _ は未使用引数の慣習。互換性のため残っていると【推測】）。
export function buildManagedAutoMemoryIndex(
  docs: ScannedAutoMemoryDocument[],
  _metadata?: Pick<
    AutoMemoryMetadata,
    'updatedAt' | 'lastDreamAt' | 'lastDreamSessionId'
  >,
  omitted: readonly ScannedAutoMemoryDocument[] = [],
  includeNoticeInBudget = false,
): string {
  const ordered = [...docs].sort(
    (a, b) =>
      Number(isImportedMemoryDocument(a)) - Number(isImportedMemoryDocument(b)),
  );
  const firstImported = ordered.findIndex(isImportedMemoryDocument);
  return assembleIndex(
    ordered.map((doc) => docIndexLine(doc)),
    describeScanOmissions(ordered, omitted),
    omitted.length,
    firstImported < 0 ? 0 : firstImported,
    includeNoticeInBudget,
  );
}

/**
 * Normalize a description for dedup grouping: lowercase, collapse whitespace,
 * strip trailing punctuation. Conservative (normalized-exact, not fuzzy) so two
 * genuinely different facts are never silently merged.
 *
 * 日本語
 * 重複グループ化のために説明を正規化する: 小文字化、空白の圧縮、末尾の句読点・閉じ括弧類の除去。
 * 保守的（あいまい一致ではなく、正規化後の完全一致）なので、本当に異なる 2 つの事実が
 * 黙って統合されることはない。
 */
function normalizeDescription(description: string): string {
  return description
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.,;:!?)\]}'"`]+$/g, '')
    .trim();
}

interface TeamIndexGroup {
  primary: ScannedAutoMemoryDocument;
  others: ScannedAutoMemoryDocument[];
}

/**
 * Group team docs that share a (normalized) description. When two people save
 * the same shared fact, collapsing them into one index line — listing the other
 * files via "(also: …)" — keeps the index readable. The topic files themselves
 * are never removed (they remain the source of truth); only the index display
 * collapses, and an "(also: …)" entry that does not fit is dropped whole.
 * Empty descriptions are never grouped. Input is assumed pre-sorted by
 * relativePath, so group order and each group's primary are deterministic.
 *
 * 日本語
 * （正規化後の）説明が同じチーム文書をグループ化する。2 人が同じ共有事実を保存したとき、それらを
 * 1 行のインデックスにまとめ、他のファイルを "(also: …)" で列挙するとインデックスが読みやすくなる。
 * トピックファイル自体は決して削除しない（それらが正（source of truth）のまま）。まとめるのは
 * インデックスの表示だけで、収まらない "(also: …)" の項目は丸ごと落とす。空の説明はグループ化しない。
 * 入力は relativePath でソート済みと仮定するので、グループの順序と各グループの代表（primary）は決定的になる。
 * 【補足】戻り値はグループごとに { 代表 primary, 残り others }。Map 自体も挿入順を保持するが、
 * 順序を明示するために order 配列を併用していると【推測】。
 */
function groupTeamDocsByDescription(
  docs: ScannedAutoMemoryDocument[],
): TeamIndexGroup[] {
  const groups = new Map<string, ScannedAutoMemoryDocument[]>();
  const order: string[] = [];
  for (const doc of docs) {
    const norm = normalizeDescription(doc.description);
    // Empty descriptions carry no dedup signal — key each uniquely by path.
    // 空の説明は重複判定の手がかりにならないので、パスで一意なキーにする。
    // 【補足】接頭辞 d:（説明）/ u:（一意）でキー空間を分け、説明とパスが偶然一致しても衝突しないようにしている。
    const key = norm.length > 0 ? `d:${norm}` : `u:${doc.relativePath}`;
    let members = groups.get(key);
    if (!members) {
      members = [];
      groups.set(key, members);
      order.push(key);
    }
    members.push(doc);
  }
  return order.map((key) => {
    const members = groups.get(key)!;
    return { primary: members[0], others: members.slice(1) };
  });
}

/**
 * Build the team index with cross-author dedup: entries sharing a description
 * collapse into one line. See {@link groupTeamDocsByDescription}.
 *
 * 日本語
 * 作成者をまたいだ重複除去付きでチームインデックスを組み立てる: 説明が同じエントリは 1 行にまとまる。
 * {@link groupTeamDocsByDescription} を参照。
 * 【補足】チーム用は priorityPrefixLength を渡さない（取り込み文書の優先度区別が無い）。
 */
export function buildTeamAutoMemoryIndex(
  docs: ScannedAutoMemoryDocument[],
  omitted: readonly ScannedAutoMemoryDocument[] = [],
): string {
  return assembleIndex(
    groupTeamDocsByDescription(docs).map(({ primary, others }) =>
      docIndexLine(primary, others),
    ),
    describeScanOmissions(docs, omitted),
    omitted.length,
  );
}

// 【補足】プロジェクトメモリの MEMORY.md を再構築する公開入口。プロジェクトのコミットロック
// （./project-commit.ts の withProjectMemoryCommit。複数プロセス/タスクの同時書き込みを直列化する）を
// 取得したうえで rebuildProjectMemoryIndexLocked() を実行する。
// 呼び出し元: ./extract.ts、./refresh.ts、config/config.ts など。
export async function rebuildManagedAutoMemoryIndex(
  projectRoot: string,
  owner?: ProjectMemoryOwner,
): Promise<string> {
  const root = getAutoMemoryRoot(projectRoot, owner);
  return withProjectMemoryCommit(
    root,
    () => rebuildProjectMemoryIndexLocked(root, owner),
    owner,
  );
}

/** Call inside the project commit lock, after publishing any topic changes. （プロジェクトのコミットロック内で、トピックの変更を公開した後に呼ぶこと。） */
// 【補足】処理の流れ:
// 1. カーソル（進捗状態ファイル）を読む
// 2. ルートを作成し、信頼できるアンカー配下にあるか検証（シンボリックリンク等での脱出を防ぐ）
// 3. 文書を走査して本文を作り、MEMORY.md をアトミックに書き込む（noFollow でリンク先へは書かない）
// 4. 失敗したら projectIndexRebuildPending フラグを立てて例外を再送出 → 後で recoverProjectMemoryIndex() が再試行
// 5. 成功し、以前にフラグが立っていたらフラグを除いたカーソルを書き戻す
//    （`{ projectIndexRebuildPending: _pending, ...repaired }` は分割代入で特定プロパティを除外する TS/JS の定型句）
export async function rebuildProjectMemoryIndexLocked(
  root: string,
  owner?: ProjectMemoryOwner,
): Promise<string> {
  const cursor = await readProjectMemoryCursorLocked(root, owner);
  let content: string;
  try {
    await fs.mkdir(root, { recursive: true });
    await resolveTrustedMemoryRoot(
      root,
      getMemoryRootTrustedAnchor(root, owner),
    );
    const { docs, omitted } = await scanAutoMemoryIndexDocumentsFromRoot(
      root,
      'project',
      false,
      owner,
    );
    content = buildManagedAutoMemoryIndex(docs, undefined, omitted, true);
    await atomicWriteFile(
      path.join(root, AUTO_MEMORY_INDEX_FILENAME),
      content,
      {
        encoding: 'utf-8',
        noFollow: true,
      },
    );
  } catch (error) {
    if (!cursor?.projectIndexRebuildPending)
      await markProjectMemoryIndexPendingLocked(root, owner);
    throw error;
  }
  if (cursor?.projectIndexRebuildPending) {
    const { projectIndexRebuildPending: _pending, ...repaired } = cursor;
    await writeProjectMemoryCursorLocked(root, repaired);
  }
  return content;
}

// 【補足】前回の再構築が失敗して projectIndexRebuildPending が残っている場合だけ再構築する。
// ロック外で一度確認（安価な早期 return）し、ロック取得後にもう一度確認する二重チェック
// （double-checked）方式で、別プロセスが既に修復済みなら何もしない。
// 呼び出し元: ./metadata-migration.ts。
export async function recoverProjectMemoryIndex(
  root: string,
  owner?: ProjectMemoryOwner,
): Promise<void> {
  if (!(await readProjectMemoryCursor(root, owner))?.projectIndexRebuildPending)
    return;
  await withProjectMemoryCommit(
    root,
    async () => {
      if (
        (await readProjectMemoryCursor(root, owner))?.projectIndexRebuildPending
      ) {
        await rebuildProjectMemoryIndexLocked(root, owner);
      }
    },
    owner,
  );
}

export async function rebuildAutoMemoryIndexAtRoot(
  root: string,
  scope: AutoMemoryScope,
  owner?: ProjectMemoryOwner,
): Promise<string> {
  if (!existsSync(root)) return '';
  await resolveTrustedMemoryRoot(root, getMemoryRootTrustedAnchor(root, owner));
  // Preserve this compatibility entry point's mtime order, even for team roots.
  // この互換用エントリポイントでは、チームのルートであっても mtime（更新日時）順を維持する。
  // 【補足】ロックを取らずに任意ルートの MEMORY.md を再構築する。ルートが無ければ '' を返す。
  // 呼び出し元: ./user-dream.ts、./metadata-migration.ts、packages/cli/src/memory-import/service.ts など。
  const { docs, omitted } = await scanAutoMemoryIndexDocumentsFromRoot(
    root,
    scope,
    false,
    owner,
  );
  const content = buildManagedAutoMemoryIndex(docs, undefined, omitted);
  await atomicWriteFile(path.join(root, AUTO_MEMORY_INDEX_FILENAME), content, {
    encoding: 'utf-8',
    noFollow: true,
  });
  return content;
}

/**
 * Rebuild the MEMORY.md index for the user-level (cross-project) memory dir.
 * Mirrors {@link rebuildManagedAutoMemoryIndex} but uses the global root
 * and skips metadata (user memory has no per-project state file).
 *
 * 日本語
 * ユーザーレベル（プロジェクト横断）のメモリディレクトリ用に MEMORY.md インデックスを再構築する。
 * {@link rebuildManagedAutoMemoryIndex} と同様だが、グローバルなルートを使い、メタデータを省く
 * （ユーザーメモリにはプロジェクトごとの状態ファイルが無い）。
 * 【補足】ロックは取らない。ディレクトリが未作成なら '' を返す。
 */
export async function rebuildUserAutoMemoryIndex(): Promise<string> {
  if (!existsSync(getUserAutoMemoryRoot())) return '';
  const { docs, omitted } = await scanAutoMemoryIndexDocumentsFromRoot(
    getUserAutoMemoryRoot(),
    'user',
  );
  const content = buildManagedAutoMemoryIndex(docs, undefined, omitted);
  await atomicWriteFile(getUserAutoMemoryIndexPath(), content, {
    encoding: 'utf-8',
    noFollow: true,
  });
  return content;
}

/**
 * Thrown by {@link rebuildTeamAutoMemoryIndex} when the team-memory root (or any
 * parent component) is a symlink that could redirect the committed index OUTSIDE
 * the repository. This is a SECURITY rejection, deliberately distinct from
 * operational IO failures (EACCES/ENOSPC/EPERM): the git-sync gate MUST block on
 * it — never add/commit/push a root that escapes the repo — whereas an
 * operational failure self-corrects on the next rebuild and must not permanently
 * gate legitimate sync.
 *
 * 日本語
 * チームメモリのルート（またはその親のどれか）が、コミットされるインデックスをリポジトリの「外」へ
 * 向けうるシンボリックリンクであるとき、{@link rebuildTeamAutoMemoryIndex} が投げる例外。
 * これはセキュリティ上の拒否であり、運用上の I/O 失敗（EACCES/ENOSPC/EPERM）とは意図的に区別している:
 * git 同期のゲートはこれで必ずブロックしなければならない（リポジトリ外へ出るルートを add/commit/push しない）。
 * 一方、運用上の失敗は次回の再構築で自然に直るので、正当な同期を恒久的に止めてはならない。
 * 【補足】config/config.ts で `instanceof TeamMemoryRootSecurityError` により判別される。
 * Java と同様に Error を継承した独自例外クラスで、name を設定してログ等で識別しやすくしている。
 */
export class TeamMemoryRootSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TeamMemoryRootSecurityError';
  }
}

/**
 * Rebuild the team (in-repo, git-tracked) MEMORY.md index from the saved memory
 * files. The team index is generated, never hand-edited — this removes the
 * git merge-conflict surface a hand-maintained shared index would have.
 *
 * Returns the index content, or null when the team dir does not exist yet (it
 * is created lazily on first write, not by a read). Unlike the private indexes,
 * docs are ordered by path (not mtime) so the committed file is deterministic
 * across machines and does not churn after a git checkout.
 *
 * 日本語
 * 保存済みのメモリファイルから、チーム用（リポジトリ内・Git 管理）の MEMORY.md インデックスを
 * 再構築する。チームインデックスは生成物で、手で編集しない — これにより、手で管理する共有インデックスに
 * つきものの Git マージ競合の余地をなくしている。
 *
 * インデックスの内容を返す。チームディレクトリがまだ無ければ null を返す（ディレクトリは読み取りではなく
 * 最初の書き込み時に遅延作成される）。プライベートなインデックスと違い、文書は mtime ではなくパス順に
 * 並べるので、コミットされるファイルはマシン間で決定的になり、git checkout 後に無駄な差分も生まれない。
 * 【補足】手順: ①ルートのシンボリックリンク検査 ②親を含む realpath 検査 ③走査 ④パス順ソート
 * ⑤既存と同一なら書き込みスキップ ⑥アトミック書き込み。
 */
export async function rebuildTeamAutoMemoryIndex(
  projectRoot: string,
): Promise<string | null> {
  const teamRoot = getTeamAutoMemoryRoot(projectRoot);
  if (!existsSync(teamRoot)) {
    return null;
  }
  // Refuse to write through a symlinked team root. A committed
  // `.qwen/team-memory -> /elsewhere` symlink would otherwise redirect the
  // generated index — and the scanned topic files — OUTSIDE the repo with no
  // tool approval. `noFollow` below only guards the MEMORY.md leaf; the
  // directory symlink it cannot catch is rejected here.
  // シンボリックリンクになっているチームルート経由では書き込まない。コミットされた
  // `.qwen/team-memory -> /elsewhere` というリンクがあると、生成インデックス（と走査対象のトピックファイル）が
  // ツールの承認なしにリポジトリ外へ向けられてしまう。下の `noFollow` が守るのは MEMORY.md という末端だけで、
  // それでは捕まえられないディレクトリのシンボリックリンクをここで拒否する。
  const rootStat = await fs.lstat(teamRoot);
  if (rootStat.isSymbolicLink()) {
    throw new TeamMemoryRootSecurityError(
      `Refusing to write team memory index: ${teamRoot} is a symlink, which ` +
        `could redirect the committed index outside the repository.`,
    );
  }
  // lstat only inspects the LEAF: a symlinked PARENT (e.g. `.qwen -> /tmp/out`)
  // makes lstat(teamRoot) report a normal dir while every scan/write lands
  // outside the repo. realpath-resolve the whole chain and require it to equal
  // the literal in-repo location (repoRoot/.qwen/team-memory), so a symlink in
  // ANY component is rejected, not just the final one.
  // lstat が調べるのは末端（LEAF）だけ: 親がシンボリックリンク（例 `.qwen -> /tmp/out`）だと
  // lstat(teamRoot) は普通のディレクトリと報告する一方、走査も書き込みもすべてリポジトリ外に着地する。
  // そこでパス全体を realpath で解決し、リポジトリ内の文字どおりの位置（repoRoot/.qwen/team-memory）と
  // 一致することを要求する。これで最後の要素だけでなく「どの」要素のシンボリックリンクも拒否できる。
  const repoRoot = path.dirname(path.dirname(teamRoot));
  const expectedRoot = path.join(
    await fs.realpath(repoRoot),
    QWEN_DIR,
    TEAM_AUTO_MEMORY_DIRNAME,
  );
  const resolvedRoot = await fs.realpath(teamRoot);
  if (resolvedRoot !== expectedRoot) {
    throw new TeamMemoryRootSecurityError(
      `Refusing to write team memory index: ${teamRoot} resolves to ` +
        `${resolvedRoot}, outside the repository — a parent-directory symlink ` +
        `may be redirecting it.`,
    );
  }
  const { docs, omitted } = await scanAutoMemoryIndexDocumentsFromRoot(
    teamRoot,
    'team',
  );
  // Code-unit comparison, NOT localeCompare: the index is committed and pushed,
  // so its ordering must be byte-identical across machines/locales — otherwise
  // two collaborators churn MEMORY.md back and forth and the ff-only sync wedges.
  // localeCompare ではなくコード単位（code unit）で比較する: インデックスはコミット・push されるので、
  // 並び順はマシンやロケールをまたいでバイト単位で同一でなければならない。そうでないと 2 人の共同作業者が
  // MEMORY.md を交互に書き換え合い、fast-forward 限定（ff-only）の同期が行き詰まる。
  const ordered = [...docs].sort((a, b) =>
    a.relativePath < b.relativePath
      ? -1
      : a.relativePath > b.relativePath
        ? 1
        : 0,
  );
  const content = buildTeamAutoMemoryIndex(ordered, omitted);
  const indexPath = getTeamAutoMemoryIndexPath(projectRoot);
  // Skip a byte-identical rewrite: regenerating MEMORY.md every run would churn
  // its mtime and produce no-op commits that ping-pong between collaborators.
  // バイト単位で同一なら書き直さない: 毎回 MEMORY.md を再生成すると mtime が変わり続け、
  // 共同作業者の間を行き来する無意味なコミットが生じる。
  // 【補足】ファイルが無い等で読めなければ .catch で null にし、必ず書き込みへ進む。
  const existing = await fs.readFile(indexPath, 'utf-8').catch(() => null);
  if (existing === content) {
    return content;
  }
  // noFollow: never follow a symlink at MEMORY.md itself — replace the link with
  // the regular index instead of writing through it to an attacker path.
  // noFollow: MEMORY.md 自体がシンボリックリンクでも決して辿らない — リンクを経由して攻撃者のパスへ
  // 書き込むのではなく、リンクを通常のインデックスファイルで置き換える。
  await atomicWriteFile(indexPath, content, {
    encoding: 'utf-8',
    noFollow: true,
  });
  return content;
}
