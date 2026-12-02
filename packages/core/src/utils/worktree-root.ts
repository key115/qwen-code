/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

// 【補足】このファイルの役割: 設定 `worktree.root`（git worktree を作成するリポジトリ内の相対ディレクトリ。
// 既定は `.qwen/worktrees`）の検証・正規化と、パスが worktree 配下かどうかの判定、
// そしてファイルシステム上の封じ込め（containment）検査を担う。
// 主な利用箇所:
//   - packages/cli/src/config/settingsSchema.ts（validateWorktreeRoot で設定値を検証）
//   - packages/core/src/services/gitWorktreeService.ts（worktree 作成時に assertWorktreeRootContainment）
//   - packages/core/src/services/sessionService.ts（extractWorktreeFromPath でセッションの worktree を特定）
//   - packages/core/src/tools/enter-worktree.ts / ./workspace-artifact-path.ts 等
// 【補足】セキュリティ上の意図: 設定値が絶対パス・`..`・`.git`・シンボリックリンク経由などで
// リポジトリ外や .git 内を指すと、意図しない場所にファイルが作られたり削除されたりし得るため、厳格に拒否する。
// 【補足】`import * as fsSync` は同期 API、`node:fs/promises` は Promise ベースの非同期 API。
// 同じ検査に sync/async の 2 版がある。同期版 assertWorktreeRootContainmentSync() は
// packages/cli/src/serve/server/worktree-root.ts や packages/core/src/services/worktreeSessionService.ts などの
// 同期コードパスから使われる（同期版が必要な理由は【推測】で、呼び出し側が同期関数であるため）。

// 【補足】既定の worktree ルート。文字列版とセグメント配列版の両方を公開している。
export const DEFAULT_WORKTREE_ROOT = '.qwen/worktrees';
export const DEFAULT_WORKTREE_ROOT_SEGMENTS: readonly string[] = [
  '.qwen',
  'worktrees',
];
// 【補足】設定値の最大文字数。Windows の MAX_PATH（260）に近い制限で、長すぎるパスによる失敗を事前に防ぐ【推測】。
export const WORKTREE_ROOT_MAX_LENGTH = 240;

// 【補足】worktree.root が不正な場合に投げる専用エラー。`code` プロパティで呼び出し側
// （例: HTTP エラー応答の生成）が種別を判別できる。`readonly code = ...` はクラスフィールド宣言で、
// リテラル型 'invalid_worktree_root' として推論される（Java の final フィールド＋定数に近い）。

export class InvalidWorktreeRootError extends Error {
  readonly code = 'invalid_worktree_root';

  constructor(message: string) {
    super(message);
    this.name = 'InvalidWorktreeRootError';
  }
}

// 【補足】parseWorktreeRoot() の戻り値。normalized は `/` 区切りの正規化済み文字列、
// segments はディレクトリ名の配列、isDefault は既定値（.qwen/worktrees）かどうか。
// 既定値かどうかで、シンボリックリンク禁止などの追加検査を行うかが変わる。
export interface ParsedWorktreeRoot {
  readonly normalized: string;
  readonly segments: readonly string[];
  readonly isDefault: boolean;
}

// 【補足】既定値のパース結果を Object.freeze で不変化して使い回す（呼び出し側による書き換えを防ぐ）。
const DEFAULT_PARSED_WORKTREE_ROOT: ParsedWorktreeRoot = Object.freeze({
  normalized: DEFAULT_WORKTREE_ROOT,
  segments: DEFAULT_WORKTREE_ROOT_SEGMENTS,
  isDefault: true,
});

// 【補足】Windows 由来の危険な入力を弾くための正規表現群:
//   - WINDOWS_DRIVE_RE: `C:` のようなドライブ指定（絶対パス扱い）
//   - NTFS_FORBIDDEN_CHAR_RE: NTFS でファイル名に使えない文字
//   - WINDOWS_RESERVED_DEVICE_RE: CON/NUL/COM1 などの予約デバイス名（拡張子付きでも不可）
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;
const NTFS_FORBIDDEN_CHAR_RE = /[<>:"|?*]/;
const WINDOWS_RESERVED_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

// 【補足】制御文字（0x00〜0x1F と DEL=0x7F）を含むか判定する。改行やヌル文字によるパス偽装を防ぐ。
function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

// 【補足】Windows / macOS はファイル名の大文字小文字を区別しないのが既定なので、比較前に小文字化する。
function foldsPathCase(): boolean {
  return process.platform === 'win32' || process.platform === 'darwin';
}

function normalizeForComparison(value: string): string {
  return foldsPathCase() ? value.toLowerCase() : value;
}

// 【補足】candidate が root と同一、または root 配下にあるかを判定する（同一も true）。
// path.relative の結果が `..` で始まる／絶対パス（Windows の別ドライブ）なら外側と判断する。
function isWithinDirectory(candidate: string, root: string): boolean {
  const rel = path.relative(
    normalizeForComparison(root),
    normalizeForComparison(candidate),
  );
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

// 【補足】isWithinDirectory の厳密版。root 自身（rel が空文字）は含めず、真に配下の場合のみ true。
function isStrictlyWithinDirectory(candidate: string, root: string): boolean {
  const rel = path.relative(
    normalizeForComparison(root),
    normalizeForComparison(candidate),
  );
  return (
    rel.length > 0 &&
    rel !== '..' &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}

// 【補足】targetPath を realpath（シンボリックリンク解決済みの実パス）に変換する。
// まだ存在しないパス（ENOENT）の場合は、存在する最も近い祖先を realpath し、残りのセグメントを
// 後ろに付け直す。例: `/tmp/link/a/b` で `/tmp/link` のみ存在 → `<realpath(/tmp/link)>/a/b`。
// これにより「これから作るディレクトリ」がシンボリックリンク経由でリポジトリ外を指さないかを事前検査できる。
// ENOENT 以外のエラー（権限不足など）はそのまま投げる。
function resolveExistingOrAncestorSync(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return fsSync.realpathSync(resolved);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
  const trailing: string[] = [];
  let cursor = resolved;
  for (;;) {
    const parent = path.dirname(cursor);
    if (parent === cursor) return resolved;
    trailing.push(path.basename(cursor));
    cursor = parent;
    try {
      const realAncestor = fsSync.realpathSync(cursor);
      return path.join(realAncestor, ...trailing.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
  }
}

// 【補足】resolveExistingOrAncestorSync の非同期（Promise）版。処理内容は同じ。
async function resolveExistingOrAncestorAsync(
  targetPath: string,
): Promise<string> {
  const resolved = path.resolve(targetPath);
  try {
    return await fs.realpath(resolved);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
  const trailing: string[] = [];
  let cursor = resolved;
  for (;;) {
    const parent = path.dirname(cursor);
    if (parent === cursor) return resolved;
    trailing.push(path.basename(cursor));
    cursor = parent;
    try {
      const realAncestor = await fs.realpath(cursor);
      return path.join(realAncestor, ...trailing.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
  }
}

// 【補足】worktree.root の生文字列を検証し、有効ならセグメント配列、無効なら `{ error }` を返す。
// 戻り値型 `string[] | { error: string }` はユニオン型で、呼び出し側は Array.isArray() で
// どちらかを判別する（例外を使わず結果を値で返す設計。Java なら Result/Either 型に相当）。
// 検査順: 空文字 → 前後空白 → 長さ → 制御文字 → 絶対パス/ホーム(~) → 各セグメント（`..`、禁止文字、
// 空白、末尾ドット、予約デバイス名）→ 空/`.` セグメント除去後の空判定 → `.git` を含む → `.qwen` 単体。
function extractSegments(raw: string): string[] | { error: string } {
  if (raw.length === 0 || raw.trim().length === 0) {
    return { error: 'worktree.root must be a non-empty relative path' };
  }
  if (raw !== raw.trim()) {
    return {
      error: 'worktree.root must not have leading or trailing whitespace',
    };
  }
  if (raw.length > WORKTREE_ROOT_MAX_LENGTH) {
    return {
      error: `worktree.root must be at most ${WORKTREE_ROOT_MAX_LENGTH} characters`,
    };
  }
  if (hasControlChar(raw)) {
    return { error: 'worktree.root must not contain control characters' };
  }
  if (
    raw.startsWith('/') ||
    raw.startsWith('\\') ||
    WINDOWS_DRIVE_RE.test(raw) ||
    raw === '~' ||
    raw.startsWith('~/') ||
    raw.startsWith('~\\')
  ) {
    return {
      error: 'worktree.root must be a relative path inside the repository',
    };
  }
  const rawSegments = raw.split(/[/\\]/);
  for (const segment of rawSegments) {
    if (segment === '..') {
      return { error: 'worktree.root must not contain ".." segments' };
    }
    if (NTFS_FORBIDDEN_CHAR_RE.test(segment)) {
      return {
        error:
          'worktree.root must not contain forbidden path characters (< > : " | ? *)',
      };
    }
    if (segment.length > 0 && segment !== segment.trim()) {
      return {
        error:
          'worktree.root path segments must not have leading or trailing whitespace',
      };
    }
    if (segment.length > 1 && segment.endsWith('.')) {
      return {
        error: 'worktree.root path segments must not end with "."',
      };
    }
    if (segment.length > 0) {
      // 【補足】`NUL.txt` のように拡張子付きでも予約名として扱われるため、最初の `.` より前で判定する。
      const baseName = segment.split('.')[0] ?? segment;
      if (WINDOWS_RESERVED_DEVICE_RE.test(baseName)) {
        return {
          error: `worktree.root must not use reserved device name "${segment}"`,
        };
      }
    }
  }
  const segments = rawSegments.filter(
    (segment) => segment.length > 0 && segment !== '.',
  );
  if (segments.length === 0) {
    return { error: 'worktree.root must not resolve to the repository root' };
  }
  if (segments.some((segment) => segment.toLowerCase() === '.git')) {
    return { error: 'worktree.root must not contain a .git segment' };
  }
  // 【補足】`.qwen` 直下を worktree ルートにすると、設定・セッションデータなど他の .qwen 内容と
  // 衝突するため禁止する【推測】。`!` は非 null アサーション（TypeScript に「undefined ではない」と伝える）。
  if (segments.length === 1 && segments[0]!.toLowerCase() === '.qwen') {
    return {
      error:
        'worktree.root must not be ".qwen" directly; use a subdirectory such as ".qwen/worktrees"',
    };
  }
  return segments;
}

/**
 * Validates a candidate `worktree.root` setting value. Returns `undefined` when
 * valid (including `undefined`, which uses the default `.qwen/worktrees`), or
 * a human-readable error message when invalid.
 *
 * 日本語
 * `worktree.root` 設定値の候補を検証する。有効なら `undefined`（`undefined` 自体も有効で、その場合は
 * 既定の `.qwen/worktrees` を使う）、無効なら人が読めるエラーメッセージを返す。
 * 【補足】packages/cli/src/config/settingsSchema.ts の設定スキーマで `validate` として使われる。
 * 引数が `unknown` なのは、設定ファイル（JSON）から任意の型の値が来るため。
 */
export function validateWorktreeRoot(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    return 'worktree.root must be a string';
  }
  const parsed = extractSegments(value);
  return Array.isArray(parsed) ? undefined : parsed.error;
}

/**
 * Parses and normalizes a `worktree.root` setting value into its canonical
 * POSIX path and segments. Throws {@link InvalidWorktreeRootError} on invalid
 * input rather than falling back to the default.
 *
 * 日本語
 * `worktree.root` 設定値をパースし、正規化された POSIX パスとセグメント列にする。不正な入力の場合は
 * 既定値にフォールバックせず {@link InvalidWorktreeRootError} を投げる。
 * 【補足】正規化後が既定値と同じなら（例: `./.qwen/worktrees/`）、isDefault=true の共有オブジェクトを返す。
 */
export function parseWorktreeRoot(value?: unknown): ParsedWorktreeRoot {
  if (value === undefined) {
    return DEFAULT_PARSED_WORKTREE_ROOT;
  }
  if (typeof value !== 'string') {
    throw new InvalidWorktreeRootError('worktree.root must be a string');
  }
  const segments = extractSegments(value);
  if (!Array.isArray(segments)) {
    throw new InvalidWorktreeRootError(segments.error);
  }
  const normalized = segments.join('/');
  if (normalized === DEFAULT_WORKTREE_ROOT) {
    return DEFAULT_PARSED_WORKTREE_ROOT;
  }
  return Object.freeze({
    normalized,
    segments: Object.freeze(segments),
    isDefault: false,
  });
}

// 【補足】baseDir（リポジトリルート）と worktree.root から worktree を置く絶対ディレクトリを組み立てる。
// 不正な worktreeRoot の場合は parseWorktreeRoot が例外を投げる。
export function resolveWorktreeRootPath(
  baseDir: string,
  worktreeRoot?: string,
): string {
  const parsed = parseWorktreeRoot(worktreeRoot);
  return path.join(baseDir, ...parsed.segments);
}

/**
 * Returns each cumulative directory prefix from `baseDir` down to the resolved
 * worktree root (e.g. `['<base>/.qwen', '<base>/.qwen/worktrees']`).
 *
 * 日本語
 * `baseDir` から解決済みの worktree ルートまでの、累積的なディレクトリ接頭辞をそれぞれ返す
 * （例: `['<base>/.qwen', '<base>/.qwen/worktrees']`）。
 * 【補足】assertWorktreeRootContainment() / assertWorktreeRootContainmentSync() が、途中の各ディレクトリが
 * シンボリックリンクでないかを 1 段ずつ検査するために使う。packages/cli/src/serve/branch-worktree-preparation.ts
 * からも使われる。
 */
export function getWorktreeRootPrefixes(
  baseDir: string,
  worktreeRoot?: string,
): string[] {
  const parsed = parseWorktreeRoot(worktreeRoot);
  const prefixes: string[] = [];
  let cursor = baseDir;
  for (const segment of parsed.segments) {
    cursor = path.join(cursor, segment);
    prefixes.push(cursor);
  }
  return prefixes;
}

/**
 * Returns true when `candidatePath` sits inside a worktree directory under the
 * configured `worktreeRoot` (i.e. `<repoRoot>/<...segments>/<slug>`).
 *
 * When `repoRoot` is supplied, the match is anchored strictly at `repoRoot` so
 * an ancestor directory that happens to share the root's name (such as
 * `/tmp/qwen-code` with `worktree.root: "tmp"`) never false-positives. When
 * `repoRoot` is omitted, at least one parent directory segment must precede the
 * root segments (ruling out filesystem-top matches like `/tmp/qwen-code`).
 *
 * 日本語
 * `candidatePath` が、設定された `worktreeRoot` 配下の worktree ディレクトリ
 * （つまり `<repoRoot>/<...segments>/<slug>`）の中にあれば true を返す。
 *
 * `repoRoot` が与えられた場合、照合は `repoRoot` に厳密に固定されるので、たまたまルートと同じ名前を持つ
 * 祖先ディレクトリ（例: `worktree.root: "tmp"` のときの `/tmp/qwen-code`）で誤検出することはない。
 * `repoRoot` が省略された場合は、ルートのセグメントより前に少なくとも 1 つの親ディレクトリセグメントが
 * 必要になる（`/tmp/qwen-code` のようなファイルシステム最上位での一致を除外する）。
 * 【補足】`<slug>` 自体も含めて「segments の後に少なくとも 1 セグメントある」ことが条件
 * （worktree ルートディレクトリそのものは false）。packages/core/src/tools/enter-worktree.ts などから使われる。
 */
export function isPathInsideWorktreeRoot(
  candidatePath: string,
  worktreeRoot?: string,
  repoRoot?: string,
): boolean {
  const parsed = parseWorktreeRoot(worktreeRoot);
  const targetSegments = parsed.segments.map(normalizeForComparison);
  const targetLen = targetSegments.length;

  // 【補足】repoRoot あり: repoRoot からの相対パスの先頭 N セグメントが worktree.root と一致し、
  // さらに slug 分のセグメントが残っているかを確認する。
  if (repoRoot !== undefined) {
    const resolvedRepo = path.resolve(repoRoot);
    const resolvedCandidate = path.resolve(candidatePath);
    const rel = path.relative(resolvedRepo, resolvedCandidate);
    if (
      rel.length === 0 ||
      rel === '..' ||
      rel.startsWith(`..${path.sep}`) ||
      path.isAbsolute(rel)
    ) {
      return false;
    }
    const relSegments = rel
      .split(/[/\\]/)
      .filter((segment) => segment.length > 0)
      .map(normalizeForComparison);
    if (relSegments.length <= targetLen) return false;
    for (let j = 0; j < targetLen; j += 1) {
      if (relSegments[j] !== targetSegments[j]) return false;
    }
    return true;
  }

  const pathSegments = candidatePath
    .split(/[/\\]/)
    .filter((segment) => segment.length > 0)
    .map(normalizeForComparison);
  // Start at index 1 so a directory directly at filesystem root (e.g. `/tmp/repo`
  // with `worktree.root: "tmp"`) has no repository directory above it.
  // インデックス 1 から開始するので、ファイルシステムのルート直下にあるディレクトリ
  // （例: `worktree.root: "tmp"` のときの `/tmp/repo`）は、その上にリポジトリディレクトリが無いとみなされる。
  // 【補足】repoRoot なし: パス中のどこかに worktree.root のセグメント列が連続して現れ、
  // その後ろに slug が続けば true（ループ条件 `i + targetLen < length` が slug の存在を保証する）。
  for (let i = 1; i + targetLen < pathSegments.length; i += 1) {
    let matched = true;
    for (let j = 0; j < targetLen; j += 1) {
      if (pathSegments[i + j] !== targetSegments[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

/**
 * Extracts the `{ repoRoot, slug, worktreePath }` when `candidatePath` is at
 * or inside `<repoRoot>/<worktreeRoot>/<slug>`.
 *
 * When `repoRoot` is supplied, matches only under that anchored repository
 * root. When omitted, walks up from `candidatePath` and requires a non-root
 * repository directory above `<worktreeRoot>`.
 *
 * 日本語
 * `candidatePath` が `<repoRoot>/<worktreeRoot>/<slug>` 自体かその中にある場合に、
 * `{ repoRoot, slug, worktreePath }` を取り出す。
 *
 * `repoRoot` が与えられた場合は、その固定されたリポジトリルート配下でのみ一致とする。
 * 省略された場合は `candidatePath` から親方向へたどり、`<worktreeRoot>` の上に
 * （ファイルシステムのルートではない）リポジトリディレクトリがあることを要求する。
 * 【補足】該当しなければ null。packages/core/src/services/sessionService.ts でセッションの cwd から
 * 所属 worktree を特定する際に使われる。slug は元の大文字小文字を保持して返す。
 */
export function extractWorktreeFromPath(
  candidatePath: string,
  worktreeRoot?: string,
  repoRoot?: string,
): { repoRoot: string; slug: string; worktreePath: string } | null {
  const parsed = parseWorktreeRoot(worktreeRoot);
  const targetSegments = parsed.segments.map(normalizeForComparison);

  if (repoRoot !== undefined) {
    const resolvedRepo = path.resolve(repoRoot);
    const resolvedCandidate = path.resolve(candidatePath);
    const rel = path.relative(resolvedRepo, resolvedCandidate);
    if (
      rel.length === 0 ||
      rel === '..' ||
      rel.startsWith(`..${path.sep}`) ||
      path.isAbsolute(rel)
    ) {
      return null;
    }
    const rawRelSegments = rel
      .split(/[/\\]/)
      .filter((segment) => segment.length > 0);
    if (rawRelSegments.length <= targetSegments.length) {
      return null;
    }
    for (let i = 0; i < targetSegments.length; i += 1) {
      if (normalizeForComparison(rawRelSegments[i]!) !== targetSegments[i]) {
        return null;
      }
    }
    const slug = rawRelSegments[targetSegments.length]!;
    return {
      repoRoot: resolvedRepo,
      slug,
      worktreePath: path.join(resolvedRepo, ...parsed.segments, slug),
    };
  }

  // 【補足】repoRoot なし: cursor を 1 段ずつ親へ移動しながら、「cursor を slug、その親側が
  // worktree.root のセグメント列（末尾から照合）」となる位置を探す。ルートに達したら null。
  let cursor = path.resolve(candidatePath);
  for (;;) {
    const slug = path.basename(cursor);
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return null;
    }
    if (slug.length > 0) {
      let dir = parent;
      let matched = true;
      for (let i = targetSegments.length - 1; i >= 0; i -= 1) {
        const dirParent = path.dirname(dir);
        if (
          dirParent === dir ||
          normalizeForComparison(path.basename(dir)) !== targetSegments[i]
        ) {
          matched = false;
          break;
        }
        dir = dirParent;
      }
      // Require `dir` to be an actual directory below filesystem root so
      // `/tmp/qwen-code` with `worktree.root: "tmp"` is not mistaken for a
      // worktree of `/`.
      // `dir` がファイルシステムのルートより下の実ディレクトリであることを要求する。これにより
      // `worktree.root: "tmp"` のときの `/tmp/qwen-code` が `/` の worktree と誤認されない。
      if (matched && path.dirname(dir) !== dir) {
        return { repoRoot: dir, slug, worktreePath: cursor };
      }
    }
    cursor = parent;
  }
}

// 【補足】realpath 済みのパスで最終的な配置先を検査する（違反時は InvalidWorktreeRootError を投げる）:
//   1. worktree ルートがリポジトリルートそのものになっていないか
//   2. .git ディレクトリの中を指していないか
//   3. カスタム設定の場合、リポジトリルートの厳密に内側にあるか（既定値はリポジトリ外も許容）
function assertResolvedTargetsAllowed(
  realRepoTop: string,
  realWorktreesDir: string,
  parsedRoot: ParsedWorktreeRoot,
  realGitDir?: string,
): void {
  if (
    normalizeForComparison(realWorktreesDir) ===
    normalizeForComparison(realRepoTop)
  ) {
    throw new InvalidWorktreeRootError(
      'worktree.root must not resolve to the repository root',
    );
  }
  if (realGitDir && isWithinDirectory(realWorktreesDir, realGitDir)) {
    throw new InvalidWorktreeRootError(
      'worktree.root must not resolve inside .git',
    );
  }
  if (
    !parsedRoot.isDefault &&
    !isStrictlyWithinDirectory(realWorktreesDir, realRepoTop)
  ) {
    throw new InvalidWorktreeRootError(
      `Custom worktree.root "${parsedRoot.normalized}" resolves outside the repository root`,
    );
  }
}

// 【補足】worktree ルートまでの途中ディレクトリ（prefix）1 つ分の検査。
// カスタム設定ではシンボリックリンク／ジャンクションの通過を禁止し（リンクで外部へ逃げるのを防ぐ）、
// ディレクトリ以外（通常ファイル等）があれば拒否し、realpath がリポジトリ内かつ .git 外であることを確認する。
// 既定値ではシンボリックリンクを許容する（既存ユーザー環境との互換のため【推測】）。
function assertPrefixStatAndRealpath(
  prefix: string,
  stat: fsSync.Stats,
  parsedRoot: ParsedWorktreeRoot,
  realPrefix: string | undefined,
  realRepoTop: string,
  realGitDir?: string,
): void {
  if (!parsedRoot.isDefault && stat.isSymbolicLink()) {
    throw new InvalidWorktreeRootError(
      `Custom worktree.root "${parsedRoot.normalized}" must not traverse a symbolic link or junction: ${prefix}`,
    );
  }
  if (!stat.isDirectory() && !stat.isSymbolicLink()) {
    throw new InvalidWorktreeRootError(
      `worktree.root path component is not a directory: ${prefix}`,
    );
  }
  if (!parsedRoot.isDefault && realPrefix !== undefined) {
    if (!isStrictlyWithinDirectory(realPrefix, realRepoTop)) {
      throw new InvalidWorktreeRootError(
        `Custom worktree.root "${parsedRoot.normalized}" resolves outside the repository root`,
      );
    }
    if (realGitDir && isWithinDirectory(realPrefix, realGitDir)) {
      throw new InvalidWorktreeRootError(
        `Custom worktree.root "${parsedRoot.normalized}" resolves inside .git`,
      );
    }
  }
}

/**
 * Verifies runtime filesystem containment for a resolved worktree root.
 *
 * - For all roots, rejects targets resolving to the repository root itself or
 *   inside `.git`, and rejects existing non-directory prefix components.
 * - For custom roots (`!parsedRoot.isDefault`), additionally requires every
 *   existing prefix component inside the repository to be a real directory (not
 *   a symlink or junction) and enforces that the target root resolves strictly
 *   inside the canonical repository root. This keeps creation, relocation
 *   containment, branch-capability probing, and ignore rules consistent.
 *
 * 日本語
 * 解決済み worktree ルートについて、実行時のファイルシステム上の封じ込め（containment）を検証する。
 *
 * - すべてのルートについて、リポジトリルートそのものや `.git` 内に解決される配置先を拒否し、
 *   既存の接頭辞コンポーネントがディレクトリでない場合も拒否する。
 * - カスタムルート（`!parsedRoot.isDefault`）では追加で、リポジトリ内の既存の接頭辞コンポーネントが
 *   すべて実ディレクトリ（シンボリックリンクやジャンクションではない）であることを要求し、配置先ルートが
 *   正規化されたリポジトリルートの厳密に内側に解決されることを強制する。これにより、作成、
 *   再配置時の封じ込め、ブランチ機能の探査、ignore ルールの扱いが一貫する。
 *
 * 【補足】packages/core/src/services/gitWorktreeService.ts で worktree 作成前に呼ばれる。
 * 処理の流れ:
 *   1. repoTop / worktreesDir / gitDir を realpath（未作成部分は祖先基準）に解決
 *   2. assertResolvedTargetsAllowed() で最終配置先を検査
 *   3. 接頭辞を上から順に lstat し、存在しない段に達したら終了（ENOENT で break）
 *   4. 各段を assertPrefixStatAndRealpath() で検査
 * 検証自体ができない（I/O エラー）場合も、安全側に倒して InvalidWorktreeRootError を投げる。
 */
export async function assertWorktreeRootContainment(
  repoTop: string,
  worktreesDir: string,
  parsedRoot: ParsedWorktreeRoot,
  gitDir?: string,
): Promise<void> {
  let realRepoTop: string;
  let realWorktreesDir: string;
  try {
    realRepoTop = await resolveExistingOrAncestorAsync(repoTop);
    realWorktreesDir = await resolveExistingOrAncestorAsync(worktreesDir);
  } catch (error) {
    throw new InvalidWorktreeRootError(
      `Cannot verify worktree.root containment: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  // 【補足】gitDir の解決に失敗しても検査全体は止めず、未解決の絶対パスで代用する。
  const realGitDir = gitDir
    ? await resolveExistingOrAncestorAsync(gitDir).catch(() =>
        path.resolve(gitDir),
      )
    : undefined;

  assertResolvedTargetsAllowed(
    realRepoTop,
    realWorktreesDir,
    parsedRoot,
    realGitDir,
  );

  for (const prefix of getWorktreeRootPrefixes(
    repoTop,
    parsedRoot.normalized,
  )) {
    // 【補足】lstat はシンボリックリンク自体の情報を返す（stat はリンク先を返す）。リンク検出のため lstat を使う。
    let stat: fsSync.Stats;
    try {
      stat = await fs.lstat(prefix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        break;
      }
      throw new InvalidWorktreeRootError(
        `Cannot inspect worktree.root component ${prefix}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    let realPrefix: string | undefined;
    if (!parsedRoot.isDefault && !stat.isSymbolicLink() && stat.isDirectory()) {
      try {
        realPrefix = await fs.realpath(prefix);
      } catch (error) {
        throw new InvalidWorktreeRootError(
          `Cannot resolve worktree.root component ${prefix}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
    assertPrefixStatAndRealpath(
      prefix,
      stat,
      parsedRoot,
      realPrefix,
      realRepoTop,
      realGitDir,
    );
  }
}

/** Synchronous counterpart of {@link assertWorktreeRootContainment}. （{@link assertWorktreeRootContainment} の同期版。処理内容は同一） */
export function assertWorktreeRootContainmentSync(
  repoTop: string,
  worktreesDir: string,
  parsedRoot: ParsedWorktreeRoot,
  gitDir?: string,
): void {
  let realRepoTop: string;
  let realWorktreesDir: string;
  try {
    realRepoTop = resolveExistingOrAncestorSync(repoTop);
    realWorktreesDir = resolveExistingOrAncestorSync(worktreesDir);
  } catch (error) {
    throw new InvalidWorktreeRootError(
      `Cannot verify worktree.root containment: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  let realGitDir: string | undefined;
  if (gitDir) {
    try {
      realGitDir = resolveExistingOrAncestorSync(gitDir);
    } catch {
      realGitDir = path.resolve(gitDir);
    }
  }

  assertResolvedTargetsAllowed(
    realRepoTop,
    realWorktreesDir,
    parsedRoot,
    realGitDir,
  );

  for (const prefix of getWorktreeRootPrefixes(
    repoTop,
    parsedRoot.normalized,
  )) {
    let stat: fsSync.Stats;
    try {
      stat = fsSync.lstatSync(prefix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        break;
      }
      throw new InvalidWorktreeRootError(
        `Cannot inspect worktree.root component ${prefix}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    let realPrefix: string | undefined;
    if (!parsedRoot.isDefault && !stat.isSymbolicLink() && stat.isDirectory()) {
      try {
        realPrefix = fsSync.realpathSync(prefix);
      } catch (error) {
        throw new InvalidWorktreeRootError(
          `Cannot resolve worktree.root component ${prefix}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
    assertPrefixStatAndRealpath(
      prefix,
      stat,
      parsedRoot,
      realPrefix,
      realRepoTop,
      realGitDir,
    );
  }
}
