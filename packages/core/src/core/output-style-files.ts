/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { Storage } from '../config/storage.js';
import { QWEN_DIR } from '../utils/paths.js';
import { parse as parseYaml } from '../utils/yaml-parser.js';
import {
  isBinary,
  normalizeContent,
  stripAnsiAndControl,
  stripHtmlComments,
} from '../utils/textUtils.js';
import { isWithinRoot } from '../utils/fileUtils.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  BUILT_IN_OUTPUT_STYLES,
  getBuiltInOutputStyle,
  type OutputStyleDefinition,
  type OutputStyleSource,
} from './output-styles.js';

// 【補足】このファイルの役割: 「出力スタイル（output style）」をユーザー/プロジェクトの Markdown ファイル
// （`~/.qwen/output-styles/*.md`、`<project>/.qwen/output-styles/*.md`）から読み込み、組み込みスタイル
// （output-styles.ts の BUILT_IN_OUTPUT_STYLES）と合わせたカタログを作る。スタイル本文はシステム
// プロンプトにそのまま注入されるため、シンボリックリンク/ハードリンク経由の情報持ち出し防止、
// サイズ上限、バイナリ判定、制御文字の除去などセキュリティ上の防御を多く含む。
// 主な呼び出し元: packages/cli/src/config/config.ts、packages/cli/src/ui/commands/output-style-utils.ts
// （/output-style コマンドのピッカー）。
const debugLogger = createDebugLogger('OUTPUT_STYLE_FILES');

/** Directory name, under `~/.qwen` and a project's `.qwen`, that holds style files. （`~/.qwen` とプロジェクトの `.qwen` の下で、スタイルファイルを置くディレクトリ名） */
export const OUTPUT_STYLES_DIR_NAME = 'output-styles';

/**
 * A style file larger than this is skipped: it is a prompt, not a document.
 * The bound matches `LOOP_TASK_FILE_MAX_BYTES`, the house bound for file text
 * injected into the system prompt — a style file this size already costs
 * roughly 6k tokens on every request in the session.
 *
 * 日本語
 * これより大きいスタイルファイルはスキップする（スタイルはプロンプトであって文書ではない）。
 * この上限は、システムプロンプトに注入されるファイルテキストに対するこのコードベース共通の上限である
 * `LOOP_TASK_FILE_MAX_BYTES` と同じ。このサイズのスタイルファイルでも、セッション中の毎リクエストで
 * 約 6k トークンを消費する。
 */
const MAX_OUTPUT_STYLE_FILE_BYTES = 25_000;
const MAX_OUTPUT_STYLE_NAME_LENGTH = 64;
const MAX_DERIVED_DESCRIPTION_LENGTH = 120;

/** Frontmatter keys a style file may carry; anything else is reported and ignored. （スタイルファイルが持てるフロントマター（先頭の YAML ブロック）のキー。それ以外は警告して無視する） */
const KNOWN_FRONTMATTER_KEYS = new Set([
  'name',
  'description',
  'keep-coding-instructions',
]);

/**
 * The frontmatter fence, tolerant of the variants a hand-written Markdown file
 * carries: trailing whitespace on either fence, and an empty block.
 *
 * 日本語
 * フロントマターを囲む `---` 区切り（フェンス）の正規表現。手書きの Markdown にありがちな揺れ
 * （どちらかのフェンスの末尾空白、空のブロック）を許容する。
 * 【補足】キャプチャ 1 がフロントマター本文、キャプチャ 2 がその後ろの本文（プロンプト）。
 */
const FRONTMATTER_FENCE =
  /^---[ \t]*\n([\s\S]*?)\n?---[ \t]*(?:\n|$)([\s\S]*)$/;

/**
 * Whether a fenced block is frontmatter at all, rather than a decorative `---`
 * rule around prose. Frontmatter is a mapping of the keys this loader knows;
 * anything else keeps its text in the prompt instead of silently losing it.
 *
 * 日本語
 * フェンスで囲まれたブロックが本当にフロントマターなのか、それとも本文を飾る `---` 罫線なのかを
 * 判定する。フロントマターとは、このローダーが知っているキーのマッピングである。それ以外の場合は、
 * テキストを黙って失わないよう、プロンプト本文に残す。
 */
function isFrontmatterBlock(block: string): boolean {
  let sawKey = false;
  for (const line of block.split('\n')) {
    const trimmed = line.trimStart();
    // A blank line, or a YAML comment -- which a Markdown heading also looks
    // like, so a block of nothing else is prose rather than frontmatter.
    // （空行、または YAML コメント行。Markdown の見出しも同じ見た目なので、それしか無いブロックは
    // フロントマターではなく本文として扱う（最後の sawKey 判定で false になる））
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    // An indented line continues the value of the key above it.
    // （インデントされた行は、上のキーの値の続き）
    if (/^\s/.test(line)) {
      if (!sawKey) {
        return false;
      }
      continue;
    }
    const key = /^([A-Za-z0-9_-]+):(?:\s|$)/.exec(line)?.[1];
    if (!key || !KNOWN_FRONTMATTER_KEYS.has(key)) {
      return false;
    }
    sawKey = true;
  }
  return sawKey || !block.trim();
}

/**
 * Parses one `*.md` style file.
 *
 * The file is the style's prompt with an optional YAML frontmatter:
 * `name` (defaults to the file name), `description` (defaults to the first
 * line of the body) and `keep-coding-instructions` (defaults to what the
 * built-in style of the same name declares, and to `false` otherwise, so a
 * custom style is assumed not to be about coding unless it says so).
 *
 * Throws on a file that cannot be a style: an empty body, or a name that is
 * empty, too long, reserved (`default`) or carries control characters.
 *
 * 日本語
 * `*.md` のスタイルファイルを 1 つ解析する。
 *
 * ファイルはスタイルのプロンプト本体で、任意で YAML フロントマターを持てる:
 * `name`（既定はファイル名）、`description`（既定は本文の最初の行）、`keep-coding-instructions`
 * （既定は同名の組み込みスタイルの宣言値、それが無ければ `false`。つまりカスタムスタイルは、
 * 明示しない限りコーディング用ではないとみなす）。
 *
 * スタイルになり得ないファイルでは例外を投げる: 本文が空、または名前が空・長すぎる・予約語
 * （`default`）・制御文字を含む場合。
 * 【補足】`Exclude<OutputStyleSource, 'built-in'>` はユニオン型から 'built-in' を除いた型
 * （つまり 'user' | 'project'）を表すユーティリティ型。
 */
export function parseOutputStyleFile(
  content: string,
  filePath: string,
  source: Exclude<OutputStyleSource, 'built-in'>,
): OutputStyleDefinition {
  const normalized = normalizeContent(content);
  const fence = FRONTMATTER_FENCE.exec(normalized);
  const match = fence && isFrontmatterBlock(fence[1]) ? fence : null;
  const frontmatter: Record<string, unknown> = match ? parseYaml(match[1]) : {};
  // HTML comments are a note to the reader, not an instruction to the model,
  // and the sibling `.qwen/rules/` loader already drops them from the same
  // sink. Stripping where the body is cut covers the prompt, the derived
  // description and the empty-body rejection at once.
  // （HTML コメントは読み手向けのメモであってモデルへの指示ではない。同じ注入先を持つ兄弟の
  // `.qwen/rules/` ローダーもすでにそれを除去している。本文を切り出す地点で除去すれば、プロンプト・
  // 導出される説明文・空本文の拒否判定のすべてを一度にカバーできる）
  const body = stripHtmlComments(match ? match[2] : normalized).trim();

  const fallbackName = path.basename(filePath).replace(/\.md$/i, '').trim();
  const name = validateOutputStyleName(
    typeof frontmatter['name'] === 'string'
      ? frontmatter['name'].trim()
      : fallbackName,
  );

  if (!body) {
    throw new Error('the file has no prompt body');
  }

  // Both description sources come from an untrusted file and are rendered
  // straight into a picker row, so they get the same treatment the sibling
  // `name` field already gets -- and the same cap, whether declared or
  // derived. `stripAnsiAndControl` covers C0/C1; `\p{Cf}` covers the format
  // characters that reorder a row (U+202E) or hide text, which it does not.
  //
  // 日本語
  // 説明文のどちらの出所（宣言値・導出値）も信頼できないファイル由来で、ピッカーの行にそのまま
  // 描画される。そのため兄弟の `name` フィールドと同じ処理を施し、宣言・導出を問わず同じ長さ上限を
  // 適用する。`stripAnsiAndControl` は C0/C1 制御文字を除去し、`\p{Cf}` は行の表示順を入れ替える
  // 書式文字（U+202E 等）や文字を隠す書式文字を除去する（前者ではカバーされない）。
  const declaredDescription = sanitizeDescription(
    typeof frontmatter['description'] === 'string'
      ? frontmatter['description']
      : '',
  );
  const description =
    declaredDescription ||
    sanitizeDescription(deriveDescription(body)) ||
    `Custom ${name} output style`;

  const keepCodingInstructions = resolveKeepCodingInstructions(
    frontmatter,
    name,
    filePath,
  );

  const unknownKeys = Object.keys(frontmatter).filter(
    (key) => !KNOWN_FRONTMATTER_KEYS.has(key),
  );
  if (unknownKeys.length > 0) {
    debugLogger.warn(
      `Output style ${filePath}: ignoring unknown frontmatter keys ${unknownKeys.join(', ')}`,
    );
  }

  return { name, source, description, keepCodingInstructions, prompt: body };
}

/**
 * Whether the style keeps the software-engineering section of the base prompt.
 *
 * A file that declares nothing inherits the built-in style it shadows, so
 * rewriting `concise.md` changes the wording without silently deleting the
 * verification and faithful-reporting guidance; a file with no built-in
 * counterpart is assumed not to be about coding. A declared value is read in
 * the parser's own terms -- the YAML fallback parser yields strings, so
 * `True` arrives as `'True'` -- and anything else is reported and kept `false`.
 *
 * 日本語
 * このスタイルが、ベースプロンプトのソフトウェアエンジニアリング節を残すかどうかを決める。
 *
 * 何も宣言しないファイルは、自身が上書き（shadow）する組み込みスタイルの値を継承する。そのため
 * `concise.md` を書き換えても、言い回しが変わるだけで検証や忠実な報告に関する指針が黙って消える
 * ことはない。対応する組み込みスタイルが無いファイルはコーディング用ではないとみなす。宣言値は
 * パーサー自身の流儀で読む（YAML のフォールバックパーサーは文字列を返すので `True` は `'True'` に
 * なる）。true/false 以外の値は警告を出して `false` 扱いとする。
 */
function resolveKeepCodingInstructions(
  frontmatter: Record<string, unknown>,
  name: string,
  filePath: string,
): boolean {
  if (!('keep-coding-instructions' in frontmatter)) {
    return getBuiltInOutputStyle(name)?.keepCodingInstructions ?? false;
  }
  const raw = frontmatter['keep-coding-instructions'];
  const spelling = typeof raw === 'string' ? raw.trim().toLowerCase() : raw;
  if (spelling === true || spelling === 'true') {
    return true;
  }
  if (spelling !== false && spelling !== 'false') {
    debugLogger.warn(
      `Output style ${filePath}: keep-coding-instructions value ${JSON.stringify(raw)} is not true or false; treating it as false`,
    );
  }
  return false;
}

/**
 * Makes a description safe to render in a terminal row: no escape sequences,
 * no control or format characters, one line, and never longer than the cap
 * the derived description already used.
 *
 * 日本語
 * 説明文をターミナルの 1 行として安全に描画できる形にする: エスケープシーケンス無し、制御文字・
 * 書式文字無し、1 行、そして導出された説明文と同じ長さ上限を超えない。
 */
function sanitizeDescription(description: string): string {
  const flattened = stripAnsiAndControl(description)
    .replace(/\p{Cf}/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
  return flattened.length > MAX_DERIVED_DESCRIPTION_LENGTH
    ? flattened.slice(0, MAX_DERIVED_DESCRIPTION_LENGTH)
    : flattened;
}

function validateOutputStyleName(name: string): string {
  if (!name) {
    throw new Error('the style name is empty');
  }
  if (name.length > MAX_OUTPUT_STYLE_NAME_LENGTH) {
    throw new Error(
      `the style name is longer than ${MAX_OUTPUT_STYLE_NAME_LENGTH} characters`,
    );
  }
  // The name is echoed into the system prompt heading and the picker, so
  // control and format characters (which can hide or reorder text) are refused.
  // （名前はシステムプロンプトの見出しとピッカーに表示されるため、文字を隠したり並べ替えたり
  // できる制御文字・書式文字は拒否する）
  if (/[\p{Cc}\p{Cf}]/u.test(name)) {
    throw new Error('the style name contains control characters');
  }
  if (name.toLowerCase() === 'default') {
    throw new Error('"default" is reserved for the built-in default style');
  }
  return name;
}

/** First line of prose in the body, with markdown markers stripped. （本文中の最初の文章行を、Markdown の記号（見出し #、箇条書き、引用 >、番号、強調）を除いて返す。コードフェンス内は飛ばす） */
function deriveDescription(body: string): string {
  let inFence = false;
  for (const rawLine of body.split('\n')) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      continue;
    }
    const line = trimmed
      .replace(/^(?:#{1,6}\s+|[-*+]\s+|>\s*|\d+[.)]\s+)/, '')
      .replace(/[*_`]/g, '')
      .trim();
    if (!line) {
      continue;
    }
    return line.length > MAX_DERIVED_DESCRIPTION_LENGTH
      ? `${line.slice(0, MAX_DERIVED_DESCRIPTION_LENGTH - 1)}…`
      : line;
  }
  return '';
}

/**
 * Decides whether one directory entry may be read as a style file, and
 * returns the path to read it from.
 *
 * A style file's body goes into the system prompt verbatim, so a link is an
 * exfiltration vector: `.qwen/output-styles/notes.md -> ~/.aws/credentials`
 * is committable, survives `git clone`, and needs no user action beyond
 * starting the CLI. This mirrors `readLoopTaskFile`, which guards the
 * identical sink.
 *
 * A project file must not be a link at all -- the repo author does not own
 * the machine's files, and a link naming one is never something they need.
 * A user file may be a link, because `~/.qwen/output-styles/x.md ->
 * ~/dotfiles/x.md` is an ordinary setup, but its target has to stay inside
 * the user's own root. Both refuse `nlink > 1`, which is how a hard link to
 * a sensitive file looks like an ordinary regular file, and both confine the
 * canonical path so a symlinked *ancestor* (a checked-in `.qwen -> /outside`,
 * which a final-component `lstat` cannot see) is caught too.
 *
 * 日本語
 * ディレクトリ内の 1 エントリをスタイルファイルとして読んでよいかを判定し、読むべきパスを返す
 * （読んではいけなければ null）。
 *
 * スタイルファイルの本文はシステムプロンプトにそのまま入るため、リンクは情報持ち出し
 * （exfiltration）の経路になる: `.qwen/output-styles/notes.md -> ~/.aws/credentials` はコミット可能で、
 * `git clone` 後も残り、ユーザーは CLI を起動するだけで被害を受ける。これは同じ注入先を守る
 * `readLoopTaskFile` と同じ方針である。
 *
 * プロジェクトのファイルはリンクであってはならない。リポジトリ作者はそのマシンのファイルの
 * 所有者ではなく、それを指すリンクが必要になることはない。ユーザーのファイルはリンクでもよい
 * （`~/.qwen/output-styles/x.md -> ~/dotfiles/x.md` はよくある構成）が、リンク先はユーザー自身の
 * ルート内に留まる必要がある。どちらも `nlink > 1` を拒否する（機密ファイルへのハードリンクは
 * 普通の通常ファイルに見えるため）。また、どちらも正規化パス（realpath）をルート内に閉じ込めるので、
 * シンボリックリンクになった「祖先」ディレクトリ（チェックインされた `.qwen -> /outside` など。最終要素
 * への `lstat` では検出できない）も捕捉できる。
 */
async function resolveStyleFileToRead(
  filePath: string,
  source: Exclude<OutputStyleSource, 'built-in'>,
  confineTo: string,
): Promise<string | null> {
  // `lstat` is the guard for a project file: it does not follow the final
  // component, so a symlink is not a regular file and never reaches the read.
  // The explicit branch below changes no outcome -- it exists so a refused
  // symlink says why instead of disappearing silently.
  //
  // 日本語
  // プロジェクトのファイルに対するガードは `lstat`。これは最終要素のリンクを辿らないので、
  // シンボリックリンクは通常ファイルと判定されず、読み込みに到達しない。下の明示的な分岐は結果を
  // 変えない。拒否されたシンボリックリンクが黙って消えるのではなく、理由をログに残すためにある。
  const stat =
    source === 'project' ? await fs.lstat(filePath) : await fs.stat(filePath);
  if (source === 'project' && stat.isSymbolicLink()) {
    debugLogger.warn(`Skipping output style ${filePath}: it is a symlink`);
    return null;
  }
  if (!stat.isFile()) {
    return null;
  }
  if (stat.nlink > 1) {
    debugLogger.warn(`Skipping output style ${filePath}: it is a hard link`);
    return null;
  }
  const realPath = await fs.realpath(filePath);
  const realRoot = await fs.realpath(confineTo);
  if (realPath !== realRoot && !isWithinRoot(realPath, realRoot)) {
    debugLogger.warn(
      `Skipping output style ${filePath}: it resolves outside ${realRoot}`,
    );
    return null;
  }
  return realPath;
}

/**
 * Reads at most `MAX_OUTPUT_STYLE_FILE_BYTES + 1` bytes: the extra byte is the
 * over-size signal and the only thing needed past the cap, so the bound holds
 * on the bytes actually read rather than on a `stat` the file can outgrow.
 *
 * 日本語
 * 最大 `MAX_OUTPUT_STYLE_FILE_BYTES + 1` バイトだけ読む。余分な 1 バイトはサイズ超過の合図で、
 * 上限を超えて必要なのはそれだけ。これにより、`stat` 後にファイルが大きくなり得る（TOCTOU）場合でも、
 * 実際に読んだバイト数に対して上限が保証される。
 * 【補足】try/finally でファイルハンドルを必ず close する（Java の try-with-resources 相当）。
 */
async function readBoundedStyleFile(readPath: string): Promise<Buffer> {
  const handle = await fs.open(readPath, 'r');
  try {
    const cap = MAX_OUTPUT_STYLE_FILE_BYTES + 1;
    const buffer = Buffer.alloc(cap);
    let total = 0;
    // A single read() can come back short before EOF; loop until full or EOF.
    // （1 回の read() は EOF 前でも要求より少ないバイト数で戻り得るので、満杯か EOF まで繰り返す）
    while (total < cap) {
      const { bytesRead } = await handle.read(
        buffer,
        total,
        cap - total,
        total,
      );
      if (bytesRead === 0) {
        break;
      }
      total += bytesRead;
    }
    return buffer.subarray(0, total);
  } finally {
    await handle.close();
  }
}

/**
 * Loads every `*.md` file directly inside `dir` as a style. A missing
 * directory yields no styles; an unreadable or invalid file is reported and
 * skipped so one bad file never hides the others. Files are read in name
 * order, and a later file that repeats an earlier file's name is skipped.
 *
 * `confineTo` is the root a style file must resolve inside: the project root
 * for project styles, the user's `~/.qwen` root for user styles.
 *
 * 日本語
 * `dir` 直下のすべての `*.md` ファイルをスタイルとして読み込む。ディレクトリが無ければスタイルは
 * 0 件。読めない・不正なファイルは警告してスキップし、1 つの不良ファイルが他を隠さないようにする。
 * ファイルは名前順に読み、先に読んだファイルと同じ名前を持つ後のファイルはスキップする。
 *
 * `confineTo` はスタイルファイルが解決先として収まるべきルート: プロジェクトスタイルなら
 * プロジェクトルート、ユーザースタイルならユーザーのルート。
 * 【補足】【注意: 実装との差異】コメントではユーザー側を「`~/.qwen` root」としているが、実際の呼び出し
 * （loadOutputStyleCatalog）では getUserOutputStylesRoot() の値、すなわち通常はホームディレクトリ（QWEN_HOME
 * 指定時は Storage.getGlobalQwenDir() が返すディレクトリ）が渡される。
 */
export async function loadOutputStylesFromDir(
  dir: string,
  source: Exclude<OutputStyleSource, 'built-in'>,
  confineTo: string,
): Promise<OutputStyleDefinition[]> {
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      debugLogger.warn(`Cannot read output styles directory ${dir}:`, error);
    }
    return [];
  }

  const styles: OutputStyleDefinition[] = [];
  const seen = new Set<string>();
  for (const entry of entries.filter((e) => /\.md$/i.test(e)).sort()) {
    const filePath = path.join(dir, entry);
    try {
      const readPath = await resolveStyleFileToRead(
        filePath,
        source,
        confineTo,
      );
      if (!readPath) {
        continue;
      }
      const buffer = await readBoundedStyleFile(readPath);
      if (buffer.byteLength > MAX_OUTPUT_STYLE_FILE_BYTES) {
        debugLogger.warn(
          `Skipping output style ${filePath}: larger than ${MAX_OUTPUT_STYLE_FILE_BYTES} bytes`,
        );
        continue;
      }
      // A UTF-16 file -- what PowerShell's `>` and Notepad write -- decodes as
      // NUL-riddled mojibake that still parses as a style and reaches the
      // system prompt, so the bytes are sniffed before they are decoded.
      // （UTF-16 のファイル（PowerShell の `>` やメモ帳が書き出す形式）は、NUL だらけの文字化けとして
      // デコードされるが、それでもスタイルとして解析できてしまいシステムプロンプトに到達する。
      // そのため、デコード前にバイト列を検査する）
      if (isBinary(buffer)) {
        debugLogger.warn(
          `Skipping output style ${filePath}: it is not UTF-8 text`,
        );
        continue;
      }
      const style = parseOutputStyleFile(
        buffer.toString('utf8'),
        filePath,
        source,
      );
      const key = style.name.toLowerCase();
      if (seen.has(key)) {
        debugLogger.warn(
          `Skipping output style ${filePath}: another file in ${dir} already defines "${style.name}"`,
        );
        continue;
      }
      seen.add(key);
      styles.push(style);
    } catch (error) {
      debugLogger.warn(
        `Skipping output style ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return styles;
}

export function getUserOutputStylesDir(): string {
  return path.join(Storage.getGlobalQwenDir(), OUTPUT_STYLES_DIR_NAME);
}

/**
 * The root a user style file must resolve inside. It is the home directory
 * rather than `~/.qwen`, because `~/.qwen/output-styles/x.md ->
 * ~/dotfiles/x.md` is an ordinary dotfiles setup and has to keep working;
 * an explicit `QWEN_HOME` relocates the root with it.
 *
 * 日本語
 * ユーザースタイルファイルの解決先が収まるべきルート。`~/.qwen` ではなくホームディレクトリに
 * している。`~/.qwen/output-styles/x.md -> ~/dotfiles/x.md` はよくある dotfiles 構成で、動作し続ける
 * 必要があるため。`QWEN_HOME` を明示した場合はルートもそこへ移る。
 */
export function getUserOutputStylesRoot(): string {
  const envDir = process.env['QWEN_HOME'];
  if (envDir) {
    return Storage.getGlobalQwenDir();
  }
  return os.homedir() || path.dirname(Storage.getGlobalQwenDir());
}

export function getProjectOutputStylesDir(projectRoot: string): string {
  return path.join(projectRoot, QWEN_DIR, OUTPUT_STYLES_DIR_NAME);
}

export interface OutputStyleCatalogOptions {
  /**
   * Project whose `.qwen/output-styles` is included. Leave unset for an
   * untrusted workspace: a checked-in style file is a prompt, so it is only
   * read from a project the user has trusted. A project whose style directory
   * is the user's own is skipped, since it would only repeat the user level.
   *
   * 日本語
   * `.qwen/output-styles` を読み込む対象のプロジェクト。信頼されていないワークスペースでは未設定に
   * すること。チェックインされたスタイルファイルはプロンプトなので、ユーザーが信頼したプロジェクト
   * からしか読まない。スタイルディレクトリがユーザー自身のものと同じプロジェクト（例: ホームで起動）は、
   * ユーザーレベルの重複になるだけなのでスキップする。
   */
  projectRoot?: string;
}

/**
 * The selectable styles: built-ins plus the user's and the project's files.
 *
 * Names are unique, case-insensitively, with project > user > built-in
 * precedence, so a project can override a user style or a built-in name.
 * The returned order is built-in, user, project — the order the picker shows.
 *
 * 日本語
 * 選択可能なスタイルの一覧: 組み込みスタイルに、ユーザーとプロジェクトのファイルを加えたもの。
 *
 * 名前は大文字小文字を区別せず一意で、優先順位は プロジェクト > ユーザー > 組み込み。つまり
 * プロジェクトはユーザースタイルや組み込みの名前を上書きできる。返す順序は 組み込み・ユーザー・
 * プロジェクト（ピッカーの表示順）。
 * 【補足】Promise.all で 2 つのディレクトリ読み込みを並行実行する。winners マップは優先度順に
 * 最初に現れたものを勝者とし、最後の filter で勝者だけを表示順に並べ直す。
 */
export async function loadOutputStyleCatalog(
  options: OutputStyleCatalogOptions = {},
): Promise<readonly OutputStyleDefinition[]> {
  const projectRoot = options.projectRoot;
  // Compare the directories that would actually be read: the user level
  // resolves through `QWEN_HOME`, so `projectRoot` vs `os.homedir()` both
  // drops a legitimate project level and lets a relocated `QWEN_HOME` load
  // the user's own files a second time, labelled `(project)`.
  //
  // 日本語
  // 実際に読むことになるディレクトリ同士を比較する。ユーザーレベルは `QWEN_HOME` を通して解決される
  // ため、`projectRoot` と `os.homedir()` を比較すると、正当なプロジェクトレベルを落としてしまい、かつ
  // 移設された `QWEN_HOME` ではユーザー自身のファイルを `(project)` ラベルで二重に読み込んでしまう。
  const includeProject =
    projectRoot !== undefined &&
    path.resolve(getProjectOutputStylesDir(projectRoot)) !==
      path.resolve(getUserOutputStylesDir());
  const [projectStyles, userStyles] = await Promise.all([
    includeProject
      ? loadOutputStylesFromDir(
          getProjectOutputStylesDir(projectRoot),
          'project',
          projectRoot,
        )
      : Promise.resolve([]),
    loadOutputStylesFromDir(
      getUserOutputStylesDir(),
      'user',
      getUserOutputStylesRoot(),
    ),
  ]);

  const winners = new Map<string, OutputStyleDefinition>();
  for (const style of [
    ...projectStyles,
    ...userStyles,
    ...BUILT_IN_OUTPUT_STYLES,
  ]) {
    const key = style.name.toLowerCase();
    const winner = winners.get(key);
    if (winner) {
      debugLogger.debug(
        `Output style "${style.name}" (${style.source}) is shadowed by the ${winner.source} style of the same name`,
      );
      continue;
    }
    winners.set(key, style);
  }
  return [...BUILT_IN_OUTPUT_STYLES, ...userStyles, ...projectStyles].filter(
    (style) => winners.get(style.name.toLowerCase()) === style,
  );
}

/** Finds a style by name, case-insensitively, in a catalog. （カタログから名前でスタイルを探す。大文字小文字は区別しない） */
export function findOutputStyle(
  styles: readonly OutputStyleDefinition[],
  name: string,
): OutputStyleDefinition | undefined {
  const wanted = name.trim().toLowerCase();
  return styles.find((style) => style.name.toLowerCase() === wanted);
}
