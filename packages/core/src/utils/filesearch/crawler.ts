/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { fdir } from 'fdir';
import type { Ignore } from './ignore.js';
import * as cache from './crawlCache.js';

// 【補足】このファイルの役割: ワークスペース内のファイル/ディレクトリ一覧を列挙する「クローラー」。
// 公開関数 crawl() は、packages/core/src/utils/filesearch/fileSearch.ts の
// RecursiveFileSearch.initialize()（全体クロール）と DirectoryFileSearch.search()（1 階層のみ）から呼ばれる。
// 列挙は次の 3 段階のフォールバックで行う（速い順）:
//   1. git ls-files（追跡済み + 未追跡 − 削除済み）… crawlWithGitLsFiles()
//   2. ripgrep（`rg --files`）                     … crawlWithRipgrep()
//   3. fdir（純 JS のディレクトリ走査ライブラリ）    … crawlWithFdir()
// 出力形式: cwd（プロジェクトルート）からの POSIX 形式の相対パス配列で、
// 先頭が '.'、ディレクトリは末尾 `/` 付き、ファイルはそのまま（例: ['.', 'src/', 'src/a.ts']）。
// キャッシュは 2 層: (a) crawlCache.ts の TTL 付き結果キャッシュ（options.cache=true 時）、
// (b) このファイル内の changeStateMap（git index の mtime や未追跡ファイルの指紋で変更検知。cache=false 時）。
// ignore ルール（.gitignore/.qwenignore 等）は ignore.ts の Ignore インスタンスで判定する。

// 【補足】crawl() に渡すオプション。
export interface CrawlOptions {
  // The directory to start the crawl from.
  // クロールを開始するディレクトリ。
  crawlDirectory: string;
  // The project's root directory, for path relativity.
  // 相対パス計算の基準となるプロジェクトのルートディレクトリ。
  cwd: string;
  // The fdir maxDepth option.
  // fdir の maxDepth オプション（git/rg 経路でも同じ深さ制限を applyFilters で適用する）。
  maxDepth?: number;
  // Maximum number of file entries to return. Prevents OOM on very large trees.
  // 返すファイルエントリの最大数。非常に大きなツリーでの OOM（メモリ不足）を防ぐ。
  maxFiles?: number;
  // A pre-configured Ignore instance.
  // 設定済みの Ignore インスタンス。
  ignore: Ignore;
  // Whether gitignore filtering should be respected by git/rg paths.
  // git/rg 経路で gitignore による除外を尊重するかどうか。
  useGitignore?: boolean;
  // Caching options.
  // キャッシュ関連のオプション（cacheTtl は秒単位）。
  cache: boolean;
  cacheTtl: number;
}

// 【補足】OS 固有の区切り文字（Windows の `\`）を POSIX の `/` に揃える。結果はすべて `/` 区切りで扱う。
function toPosixPath(p: string): string {
  return p.split(path.sep).join(path.posix.sep);
}

// 【補足】git の出力パスを正規化する: POSIX 化し、先頭の `./` を取り除き、必要なら末尾の `/` も除く。
function normalizeGitPath(p: string, stripTrailingSlash = false): string {
  let s = toPosixPath(p);
  while (s.startsWith('./')) {
    s = s.slice(2);
  }
  return stripTrailingSlash ? s.replace(/\/+$/, '') : s;
}

// 【補足】ファイルシステムが通常大文字小文字を区別しない OS（Windows / macOS）かどうか。
// git が返すパスと実際のディレクトリ名で大文字小文字が食い違う場合に備えた比較に使う。
function repoRelativePathsCaseFold(): boolean {
  return process.platform === 'win32' || process.platform === 'darwin';
}

// 【補足】末尾の `/` を無視して 2 つのリポジトリ相対パスを比較する（Windows/macOS では大文字小文字も無視）。
function equalsRepoRelativeCaseAware(a: string, b: string): boolean {
  const x = a.replace(/\/+$/, '');
  const y = b.replace(/\/+$/, '');
  if (x === y) {
    return true;
  }
  if (repoRelativePathsCaseFold()) {
    return x.toLowerCase() === y.toLowerCase();
  }
  return false;
}

// 【補足】git ルート相対のパス nf が、ディレクトリ rg（git ルートからクロールディレクトリへの相対パス）
// 配下にあれば、その接頭辞 `rg/` を除いた残りを返す。配下でなければ（または残りが空なら）null。
// Windows/macOS では、完全一致しなければ大文字小文字を無視した比較も試す。
// 例: nf='packages/core/a.ts', rg='packages/core' → 'a.ts'
// 【補足】変数名 rg は ripgrep ではなく「relative git（root）」の意と思われる【推測】。
function sliceAfterGitPathspecPrefix(nf: string, rg: string): string | null {
  const prefix = `${rg}/`;
  if (nf.startsWith(prefix)) {
    const rest = nf.slice(prefix.length);
    if (rest === '') {
      return null;
    }
    return rest;
  }
  if (repoRelativePathsCaseFold()) {
    const lp = `${rg.toLowerCase()}/`;
    const ln = nf.toLowerCase();
    if (ln.startsWith(lp)) {
      const rest = nf.slice(lp.length);
      if (rest === '') {
        return null;
      }
      return rest;
    }
  }
  return null;
}

// 【補足】各種定数:
// - THROTTLE_MS: 同じ条件での再クロール（再構築）を抑制する最小間隔（cache=false 経路の変更検知用）
// - PATH_CACHE_TTL_MS / MAX_PATH_CACHE_ENTRIES: .git ディレクトリ探索結果のキャッシュの有効期間と最大件数
// - MAX_CHANGE_STATE_ENTRIES: changeStateMap（前回クロール結果のスナップショット）の最大件数
// - STDERR_LOG_MAX_CHARS: 子プロセスの stderr をログに残す際の最大文字数
const THROTTLE_MS = 5_000;
const PATH_CACHE_TTL_MS = 30_000;
const MAX_PATH_CACHE_ENTRIES = 200;
const MAX_CHANGE_STATE_ENTRIES = 50;
const STDERR_LOG_MAX_CHARS = 4_096;

// 【補足】stateKey ごとの最終再構築時刻（エポックミリ秒）。isThrottled() で参照する。
const lastRebuildTime = new Map<string, number>();

// 【補足】値とキャッシュ時刻の組。ジェネリクス `<T>` は Java のジェネリクスと同様の型パラメータ。
interface Timestamped<T> {
  value: T;
  cachedAt: number;
}

// 【補足】以下 3 関数は、Map の挿入順を使った簡易 TTL 付きキャッシュの操作（trim / get / set）。
// 上限超過時は最も古いキーから削除する。
function trimPathCache<T>(map: Map<string, Timestamped<T>>): void {
  while (map.size > MAX_PATH_CACHE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    map.delete(oldest);
  }
}

function pathCacheGet<T>(
  map: Map<string, Timestamped<T>>,
  key: string,
): T | undefined {
  const entry = map.get(key);
  if (!entry) {
    return undefined;
  }
  if (Date.now() - entry.cachedAt > PATH_CACHE_TTL_MS) {
    map.delete(key);
    return undefined;
  }
  return entry.value;
}

function pathCacheSet<T>(
  map: Map<string, Timestamped<T>>,
  key: string,
  value: T,
): void {
  map.set(key, { value, cachedAt: Date.now() });
  trimPathCache(map);
}

// 【補足】ログ出力用に stderr を STDERR_LOG_MAX_CHARS 文字で切り詰める（超過時は末尾に `…`）。
function truncateStderrSnippet(stderr: string): string {
  const t = stderr.trim();
  if (t.length <= STDERR_LOG_MAX_CHARS) {
    return t;
  }
  return `${t.slice(0, STDERR_LOG_MAX_CHARS)}…`;
}

// 【補足】ログにユーザー環境の絶対パス等が残らないよう、コマンド引数を伏せ字化する（プライバシー配慮）。
// 絶対パス（`C:\`・`/` 始まり）は `<abs-path>`、区切り文字を含む 32 文字超の引数は `<path>` に置換する。
function redactArgsForLog(args: string[]): string {
  return args
    .map((t) => {
      if (/^[A-Za-z]:[\\/]/.test(t) || (t.startsWith('/') && t.length > 1)) {
        return '<abs-path>';
      }
      if (t.includes(path.sep) && t.length > 32) {
        return '<path>';
      }
      return t;
    })
    .join(' ');
}

// 【補足】git / rg の起動失敗・タイムアウト・異常終了を console.warn で診断出力する。
function logCommandProblem(
  kind: string,
  command: string,
  args: string[],
  detail: { code?: number | null; stderr?: string },
): void {
  const parts = [`[crawler] ${kind}:`, command, redactArgsForLog(args)];
  if (detail.code !== undefined && detail.code !== null) {
    parts.push(`exit=${String(detail.code)}`);
  }
  if (detail.stderr && detail.stderr.length > 0) {
    parts.push(truncateStderrSnippet(detail.stderr));
  }
  // 【補足】直下の eslint-disable の理由（英語部分）: git/rg 失敗時の意図的な診断出力のため no-console を抑止。
  // eslint-disable-next-line no-console -- intentional diagnostics for git/rg failures
  console.warn(parts.join(' '));
}

// 【補足】git 実行時に `-c` で一時的な設定を前置する。
// - core.fsmonitor=false: ユーザー設定のファイル監視フック（fsmonitor）の起動を防ぐ（遅延・副作用・
//   リポジトリ設定経由の任意コマンド実行を避ける安全策）
// - core.untrackedCache=false: 未追跡キャッシュによる index 書き換えを避ける【推測】
// - core.quotePath=false: 非 ASCII ファイル名を "\343\201..." のような 8 進エスケープにせずそのまま出力させる
function withSafeGitConfig(args: string[]): string[] {
  return [
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.untrackedCache=false',
    '-c',
    'core.quotePath=false',
    ...args,
  ];
}

// 【補足】状態キー用に絶対パス化 + POSIX 化する（同じディレクトリを指す別表記を同一視するため）。
function canonicalStatePath(p: string): string {
  return toPosixPath(path.resolve(p));
}

// 【補足】changeStateMap / lastRebuildTime 用のキー。クロール結果に影響する条件
// （ディレクトリ・cwd・ignore 指紋・gitignore 使用有無・maxDepth・maxFiles）を `|` で連結する。
function getStateKey(options: CrawlOptions): string {
  return [
    canonicalStatePath(options.crawlDirectory),
    canonicalStatePath(options.cwd),
    options.ignore.getFingerprint(),
    options.useGitignore === false ? 'no-gitignore' : 'gitignore',
    options.maxDepth === undefined ? 'undefined' : String(options.maxDepth),
    options.maxFiles === undefined ? 'undefined' : String(options.maxFiles),
  ].join('|');
}

function isThrottled(stateKey: string): boolean {
  const last = lastRebuildTime.get(stateKey);
  if (last === undefined) return false;
  return Date.now() - last < THROTTLE_MS;
}

function recordRebuild(stateKey: string): void {
  lastRebuildTime.set(stateKey, Date.now());
}

// 【補足】前回クロール時の状態スナップショット（cache=false 経路での変更検知に使う）。
// - gitRootMtimeMs: .git/index の更新時刻（git 管理外なら null）
// - untrackedFingerprint / deletedFingerprint: 未追跡ファイル / 削除済み追跡ファイル一覧の指紋（取得しなかった場合 null）
// - fileList: 前回のクロール結果そのもの（変更なしと判定したらこれを返す）
interface ChangeState {
  gitRootMtimeMs: number | null;
  untrackedFingerprint: string | null;
  deletedFingerprint: string | null;
  fileList: string[];
}

// 【補足】stateKey → ChangeState。上限は MAX_CHANGE_STATE_ENTRIES 件。
const changeStateMap = new Map<string, ChangeState>();

// 【補足】クロールディレクトリ → 実際の .git ディレクトリ（または null）の TTL 付きキャッシュ。
const resolveGitDirCache = new Map<string, Timestamped<string | null>>();

// 【補足】changeStateMap が上限に達していれば古いものから削除する（対応する lastRebuildTime も削除）。
function evictChangeStateIfNeeded(): void {
  while (changeStateMap.size >= MAX_CHANGE_STATE_ENTRIES) {
    const oldest = changeStateMap.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    changeStateMap.delete(oldest);
    lastRebuildTime.delete(oldest);
  }
}

// 【補足】crawlDirectory から親方向へ遡って `.git` を探し、実際の git ディレクトリのパスを返す（無ければ null）。
// - `.git` がディレクトリなら通常のリポジトリ。
// - `.git` がファイルなら git worktree / submodule で、中身 `gitdir: <path>` が指す先を解決し、
//   HEAD か index の存在で妥当性を確認する。
// - ENOENT 以外のエラー（権限エラー等）は探索を打ち切り null。
// git コマンドを起動せずファイルシステムだけで判定するため、getGitRootMtime() から頻繁に呼ばれても軽い。
function resolveGitDir(crawlDirectory: string): string | null {
  const cacheKey = canonicalStatePath(crawlDirectory);
  const cached = pathCacheGet(resolveGitDirCache, cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  let current = crawlDirectory;

  while (current) {
    const gitPath = path.join(current, '.git');

    try {
      const stat = fs.statSync(gitPath);

      if (stat.isDirectory()) {
        pathCacheSet(resolveGitDirCache, cacheKey, gitPath);
        return gitPath;
      }

      if (stat.isFile()) {
        const contents = fs.readFileSync(gitPath, 'utf8').trim();
        const match = contents.match(/^gitdir:\s*(.+)$/i);
        if (!match) {
          pathCacheSet(resolveGitDirCache, cacheKey, null);
          return null;
        }

        const resolvedGitDir = match[1].trim();
        let resolvedAbs = path.isAbsolute(resolvedGitDir)
          ? path.resolve(resolvedGitDir)
          : path.resolve(current, resolvedGitDir);

        try {
          resolvedAbs = fs.realpathSync(resolvedAbs);
          try {
            fs.statSync(path.join(resolvedAbs, 'HEAD'));
          } catch {
            fs.statSync(path.join(resolvedAbs, 'index'));
          }
        } catch {
          pathCacheSet(resolveGitDirCache, cacheKey, null);
          return null;
        }

        pathCacheSet(resolveGitDirCache, cacheKey, resolvedAbs);
        return resolvedAbs;
      }
    } catch (error) {
      const errno = error as NodeJS.ErrnoException;
      if (errno.code !== 'ENOENT') {
        pathCacheSet(resolveGitDirCache, cacheKey, null);
        return null;
      }
    }

    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  pathCacheSet(resolveGitDirCache, cacheKey, null);
  return null;
}

// 【補足】.git/index の更新時刻（mtime）を返す。git add / commit / checkout 等で index が書き換わると変わるため、
// 「追跡ファイル一覧が変わったかもしれない」ことの安価なシグナルとして使う。
function getGitRootMtime(crawlDirectory: string): number | null {
  try {
    const gitDir = resolveGitDir(crawlDirectory);
    if (!gitDir) {
      return null;
    }

    const indexPath = path.join(gitDir, 'index');
    const indexStat = fs.statSync(indexPath);
    return indexStat.mtimeMs;
  } catch {
    // Ignore errors when .git metadata or index file doesn't exist.
    // .git のメタデータや index ファイルが存在しない場合のエラーは無視する。
  }
  return null;
}

// 【補足】前回スナップショットから「ファイル一覧が変わった可能性があるか」を判定する（true = 再クロールが必要）。
// - スナップショットが無ければ true。
// - git 管理下: index の mtime が巻き戻った、またはスロットル期間（5 秒）を過ぎていれば true。
// - git 管理外: スロットル期間を過ぎていれば true。
// - git 管理状態が前回と変わった（片方だけ null）なら true。
function hasFileListChanged(stateKey: string, crawlDirectory: string): boolean {
  const currentMtime = getGitRootMtime(crawlDirectory);
  const state = changeStateMap.get(stateKey);

  if (!state) return true;

  if (currentMtime !== null && state.gitRootMtimeMs !== null) {
    // `currentMtime > state.gitRootMtimeMs` is handled in `crawl()` via
    // `scanWorkingTreeForChange` so a mere index touch (e.g. `git status`)
    // does not always force a full `ls-files --cached` re-listing.
    //
    // 日本語
    // `currentMtime > state.gitRootMtimeMs`（index が新しくなった場合）は `crawl()` 内で
    // `scanWorkingTreeForChange` によって扱う。これにより、単なる index の更新（例: `git status`）で
    // 毎回 `ls-files --cached` による全件再列挙が強制されることはない。
    return currentMtime < state.gitRootMtimeMs || !isThrottled(stateKey);
  }

  // For non-git paths, we can only rely on time-based throttling.
  // git 管理外のパスでは、時間ベースのスロットリングにしか頼れない。
  if (currentMtime === null && state.gitRootMtimeMs === null) {
    return !isThrottled(stateKey);
  }

  return true;
}

// 【補足】ファイル一覧に変化が無かったと確認できた場合に、スナップショットの index mtime だけを最新化する
// （次回の「index が新しくなったか」判定の基準を更新するため）。
function refreshChangeStateGitMtime(
  stateKey: string,
  crawlDirectory: string,
): void {
  const state = changeStateMap.get(stateKey);
  if (!state) {
    return;
  }
  const mtime = getGitRootMtime(crawlDirectory);
  changeStateMap.set(stateKey, {
    ...state,
    gitRootMtimeMs: mtime,
  });
}

// 【補足】クロール完了時にスナップショットを保存する。untrackedFiles / deletedFiles が undefined
// （rg・fdir 経路など取得していない場合）は指紋を null にする。
function updateChangeState(
  stateKey: string,
  crawlDirectory: string,
  fileList: string[],
  untrackedFiles?: string[],
  deletedFiles?: string[],
): void {
  evictChangeStateIfNeeded();
  const mtime = getGitRootMtime(crawlDirectory);
  changeStateMap.set(stateKey, {
    gitRootMtimeMs: mtime,
    untrackedFingerprint:
      untrackedFiles === undefined
        ? null
        : computeLinesFingerprint(untrackedFiles),
    deletedFingerprint:
      deletedFiles === undefined ? null : computeLinesFingerprint(deletedFiles),
    fileList,
  });
}

// 【補足】行配列の軽量な指紋（件数 + djb2 ハッシュ）を計算する。暗号学的強度は不要で、
// 「前回と一覧が同じか」を高速に比較するためのもの。`>>> 0` で 32bit 符号なし整数に丸めている
// （JS の数値は倍精度浮動小数点のため、ビット演算で明示的に 32bit 化する定石）。各行の後に改行（10）も混ぜる。
function computeLinesFingerprint(lines: string[]): string {
  let hash = 5381;
  for (const line of lines) {
    for (let i = 0; i < line.length; i++) {
      hash = ((hash << 5) + hash + line.charCodeAt(i)) >>> 0;
    }
    hash = ((hash << 5) + hash + 10) >>> 0;
  }
  return `${lines.length}:${hash}`;
}

// 【補足】runCommand() の結果。success=false のとき lines は空配列。
interface CommandResult {
  success: boolean;
  lines: string[];
}

// 【補足】runCommand() のオプション。
// - collectLines: false なら出力行を配列に溜めない（onLine でストリーム処理する場合のメモリ節約）
// - onLine: 1 行ごとのコールバック。false を返すとそれ以上不要とみなして子プロセスを kill する（件数上限到達時など）
// - silentOnFailure: 失敗をログ出力しない（存在確認的な呼び出し用）
// - yieldEveryLines: N 行ごとに stdout を一時停止してイベントループへ制御を譲る
interface RunCommandOptions {
  collectLines?: boolean;
  onLine?: (line: string) => boolean;
  silentOnFailure?: boolean;
  yieldEveryLines?: number;
  /** Use NUL records (e.g. `git ls-files -z`) instead of newline-terminated lines. （改行区切りの行ではなく NUL 区切りのレコードを使う（例: `git ls-files -z`）。） */
  recordDelimiter?: '\n' | '\0';
}

// 【補足】外部コマンド（git / rg）を子プロセスとして起動し、stdout を行（レコード）単位で処理する。
// Promise は reject せず、失敗時も { success: false } で resolve する（呼び出し側でフォールバックしやすくするため）。
// 処理の流れ:
//   1. spawn（stdin は無視、stdout/stderr はパイプ）。git の場合は GIT_DIR 等の環境変数を消し、
//      親プロセス（例: git フック内から起動された場合）の設定が混入しないようにする。
//   2. stdout のチャンクを区切り文字で分割し processLine() へ。stderr は上限付きで蓄積（ログ用）。
//   3. timeoutMs 経過で kill。onLine が false を返した場合も kill（この場合は成功扱い）。
//   4. close イベントで終了コードを見て結果を確定する。finalize() は一度しか効かない（settled フラグ）。
function runCommand(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number = 20_000,
  options?: RunCommandOptions,
): Promise<CommandResult> {
  const collectLines = options?.collectLines !== false;

  return new Promise((resolve) => {
    const lines: string[] = [];
    let settled = false;
    let timedOut = false;
    let killedByLimit = false;
    let streamBuffer = '';
    let streamedLineCount = 0;

    const finalize = (success: boolean, resultLines: string[]): void => {
      if (settled) {
        return;
      }
      settled = true;
      resolve({ success, lines: resultLines });
    };

    let stderrBuf = '';
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        ...(command === 'git'
          ? {
              env: {
                ...process.env,
                GIT_DIR: undefined,
                GIT_WORK_TREE: undefined,
                GIT_INDEX_FILE: undefined,
              },
            }
          : {}),
      });
    } catch (err) {
      if (!options?.silentOnFailure) {
        logCommandProblem('command spawn threw', command, args, {
          stderr: err instanceof Error ? err.message : String(err),
        });
      }
      finalize(false, []);
      return;
    }

    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        // 【補足】stderr はログ用に先頭 STDERR_LOG_MAX_CHARS 文字までだけ保持する（巨大出力でのメモリ増加防止）。
        if (stderrBuf.length < STDERR_LOG_MAX_CHARS) {
          stderrBuf += chunk;
          if (stderrBuf.length > STDERR_LOG_MAX_CHARS) {
            stderrBuf = stderrBuf.slice(0, STDERR_LOG_MAX_CHARS);
          }
        }
      });
    }

    const stopProcess = (): void => {
      if (child.killed) {
        return;
      }
      try {
        child.kill();
      } catch {
        // Ignore kill failures.
        // kill の失敗は無視する。
      }
    };

    // 【補足】1 行（1 レコード）を処理する。末尾の `\r`（Windows の CRLF 改行）を除去し、空行は読み飛ばす。
    // 戻り値 false は「これ以上読まない」の意味で、onLine が false を返した場合に子プロセスを止める。
    // yieldEveryLines ごとに stdout を pause → setImmediate で resume し、大量出力でもイベントループ
    // （UI 描画など）を長時間ブロックしないようにする（簡易的なバックプレッシャー）。
    const processLine = (line: string): boolean => {
      const normalized = line.endsWith('\r') ? line.slice(0, -1) : line;
      if (normalized.length === 0) {
        return true;
      }

      if (options?.onLine && !options.onLine(normalized)) {
        killedByLimit = true;
        stopProcess();
        return false;
      }

      if (collectLines) {
        lines.push(normalized);
      }

      streamedLineCount++;
      const yieldEvery = options?.yieldEveryLines;
      if (
        yieldEvery !== undefined &&
        yieldEvery > 0 &&
        streamedLineCount % yieldEvery === 0 &&
        child.stdout &&
        typeof child.stdout.pause === 'function'
      ) {
        child.stdout.pause();
        setImmediate(() => {
          try {
            child.stdout?.resume();
          } catch {
            // Stream may already be closed.
            // ストリームは既に閉じられているかもしれない。
          }
        });
      }

      return true;
    };

    // 【補足】stdout のチャンク（行の途中で切れていることがある）をバッファに連結し、
    // 区切り文字（'\n' または NUL）ごとに切り出して processLine() に渡す。残りは次のチャンクを待つ。
    const processChunk = (chunk: string): void => {
      streamBuffer += chunk;
      const delim = options?.recordDelimiter ?? '\n';

      if (delim === '\0') {
        while (true) {
          const idx = streamBuffer.indexOf('\0');
          if (idx === -1) {
            break;
          }
          const record = streamBuffer.slice(0, idx);
          streamBuffer = streamBuffer.slice(idx + 1);
          if (!processLine(record)) {
            break;
          }
        }
        return;
      }

      while (true) {
        const newlineIndex = streamBuffer.indexOf('\n');
        if (newlineIndex === -1) {
          break;
        }

        const line = streamBuffer.slice(0, newlineIndex);
        streamBuffer = streamBuffer.slice(newlineIndex + 1);
        if (!processLine(line)) {
          break;
        }
      }
    };

    // 【補足】プロセス終了時に、区切り文字で終わっていない最後の行を処理する。
    const flushRemainder = (): void => {
      if (streamBuffer.length === 0) {
        return;
      }
      processLine(streamBuffer);
      streamBuffer = '';
    };

    let timeout: NodeJS.Timeout | undefined;
    if (timeoutMs > 0) {
      timeout = setTimeout(() => {
        timedOut = true;
        stopProcess();
      }, timeoutMs);
    }

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      processChunk(chunk);
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      if (timeout) {
        clearTimeout(timeout);
      }
      if (!options?.silentOnFailure) {
        logCommandProblem('command spawn failed', command, args, {
          stderr: `${String(err.code ?? '')} ${String(err)}`.trim(),
        });
      }
      finalize(false, []);
    });

    // 【補足】close はプロセス終了かつ stdio が閉じた後に発火する。判定の優先順位:
    // 上限到達で止めた → 成功（それまでの行を返す）/ タイムアウト → 失敗 / それ以外 → 終了コード 0 なら成功。
    child.on('close', (code) => {
      if (timeout) {
        clearTimeout(timeout);
      }

      if (killedByLimit) {
        finalize(true, lines);
        return;
      }

      if (timedOut) {
        if (!options?.silentOnFailure) {
          logCommandProblem('command timed out', command, args, {
            code,
            stderr: stderrBuf,
          });
        }
        finalize(false, []);
        return;
      }

      flushRemainder();

      const ok = code === 0;
      // `!settled` skips a failure the `error` handler already reported: when a
      // spawn fails, libuv surfaces UV_ENOENT as the close code (-2 on Linux),
      // so without this the same single failure is logged twice (#14537).
      //
      // 日本語
      // `!settled` は、`error` ハンドラが既に報告した失敗をスキップするためのもの。spawn が失敗すると
      // libuv は UV_ENOENT を close の終了コード（Linux では -2）として通知するため、これが無いと
      // 1 回の失敗が 2 回ログ出力されてしまう（#14537）。
      if (!ok && !options?.silentOnFailure && !settled) {
        logCommandProblem('command failed', command, args, {
          code,
          stderr: stderrBuf,
        });
      }
      finalize(ok, ok ? lines : []);
    });
  });
}

// 【補足】コマンド実行関数の差し替えポイント（テストで git/rg の出力を偽装するため）。
// `typeof runCommand` は「runCommand と同じシグネチャの関数型」を表す TS の型クエリ。
type CommandRunner = typeof runCommand;
let commandRunner: CommandRunner = runCommand;

// 【補足】テスト用: コマンド実行関数を差し替える。引数省略で本物の runCommand に戻す。
export function __setCommandRunnerForTests(runner?: CommandRunner): void {
  commandRunner = runner ?? runCommand;
}

// 【補足】テスト用: モジュール内の状態（スロットル・スナップショット・.git 探索キャッシュ）をすべて消す。
export function __resetCrawlerStateForTests(): void {
  lastRebuildTime.clear();
  changeStateMap.clear();
  resolveGitDirCache.clear();
}

function normalizePath(p: string): string {
  return toPosixPath(p);
}

// 【補足】from から to への POSIX 形式の相対パスを返す（同一なら '.'）。シンボリックリンクを realpath で
// 解決してから比較するため、/tmp と /private/tmp（macOS）のような別名でも正しい相対パスになる。
function getPosixRelative(from: string, to: string): string {
  const fromResolved = path.resolve(from);
  const toResolved = path.resolve(to);
  let fromAbs = fromResolved;
  let toAbs = toResolved;
  try {
    fromAbs = fs.realpathSync(fromResolved);
  } catch {
    // Path may not exist; keep resolved form for best-effort relativity.
    // パスが存在しないかもしれない。その場合はベストエフォートで resolve 済みの形を使う。
  }
  try {
    toAbs = fs.realpathSync(toResolved);
  } catch {
    // Path may not exist; keep resolved form for best-effort relativity.
    // パスが存在しないかもしれない。その場合はベストエフォートで resolve 済みの形を使う。
  }
  const relative = path.relative(fromAbs, toAbs);
  const posixRel = toPosixPath(relative);
  return posixRel === '' ? '.' : posixRel;
}

// 【補足】ignore 判定にかけてよい相対パスかを検証する。空・'.'・絶対パス・`..` で上位に抜けるパスは false。
// （ignore ライブラリはルート外のパスを渡すと例外を投げるため、その防御も兼ねる【推測】）
function isValidIgnorePath(relativePath: string): boolean {
  if (!relativePath || relativePath === '.') {
    return false;
  }

  if (path.posix.isAbsolute(relativePath)) {
    return false;
  }

  return (
    relativePath !== '..' &&
    !relativePath.startsWith('../') &&
    !relativePath.includes('/../')
  );
}

/** Relative path from crawl root for ignore checks; avoids symlink canonicalization (fdir hot path). （ignore 判定用の、クロールルートからの相対パス。fdir のホットパスなのでシンボリックリンクの正規化（realpath）は行わない。） */
function toFdirExcludeRelativePath(
  crawlDirectory: string,
  dirPath: string,
): string | null {
  const base = path.resolve(crawlDirectory);
  const absoluteCandidate = path.isAbsolute(dirPath)
    ? dirPath
    : path.join(base, dirPath);
  let rel = path.relative(base, absoluteCandidate);
  rel = toPosixPath(rel);
  if (!rel || rel.startsWith('..') || path.posix.isAbsolute(rel)) {
    return null;
  }
  return isValidIgnorePath(rel) ? rel : null;
}

// 【補足】エントリの深さ（'a' → 0、'a/b' → 1、'a/' → 0）。'.' は -1 とし、深さ制限の対象外にする。
function getEntryDepth(entry: string): number {
  if (entry === '.') {
    return -1;
  }

  const withoutTrailingSlash = entry.endsWith('/') ? entry.slice(0, -1) : entry;
  if (withoutTrailingSlash.length === 0) {
    return -1;
  }

  return withoutTrailingSlash.split('/').length - 1;
}

// 【補足】cwd 相対のエントリから、クロールディレクトリ部分の接頭辞を取り除いてクロールルート相対にする
// （深さ計算用）。例: entry='src/a/b.ts', relativeToCrawlDir='src' → 'a/b.ts'。
function stripCrawlDirectoryPrefix(
  entry: string,
  relativeToCrawlDir: string,
): string {
  if (
    entry === '.' ||
    relativeToCrawlDir === '' ||
    relativeToCrawlDir === '.'
  ) {
    return entry;
  }

  const prefix = relativeToCrawlDir.endsWith('/')
    ? relativeToCrawlDir
    : `${relativeToCrawlDir}/`;

  if (entry === relativeToCrawlDir) {
    return '.';
  }

  if (entry.startsWith(prefix)) {
    return entry.slice(prefix.length) || '.';
  }

  return entry;
}

/**
 * Applies depth limits and ignore rules. Git/rg streaming may add paths that are
 * dropped here by depth while still contributing parent directory rows via
 * `buildResultsFromFileSet`; optional `prevalidatedFiles` skips redundant ignore
 * checks for streamed paths already accepted into `fileSet`.
 *
 * 日本語
 * 深さ制限と ignore ルールを適用する。git/rg のストリーミングで追加されたパスは、ここで深さにより
 * 除外されても、`buildResultsFromFileSet` 経由で親ディレクトリの行としては結果に寄与しうる。
 * 任意引数 `prevalidatedFiles` を渡すと、既に `fileSet` に受理済みのストリーム由来パスについては
 * 冗長な ignore 判定を省略する。
 *
 * 【補足】判定順: (1) maxDepth を超える → 除外 (2) '.' → 常に残す (3) ディレクトリ（末尾 `/`）→
 * ディレクトリ用 ignore で判定 (4) 事前検証済みファイル → 残す (5) 不正パス・ignore 済みディレクトリ配下 → 除外
 * (6) ファイル用 ignore で判定。Ignore のフィルタは「除外すべきなら true」を返す点に注意。
 */
function applyFilters(
  results: string[],
  options: CrawlOptions,
  relativeToCrawlDir?: string,
  prevalidatedFiles?: Set<string>,
): string[] {
  const maxDepth = options.maxDepth;
  const dirFilter = options.ignore.getDirectoryFilter();
  const fileFilter = options.ignore.getFileFilter();

  return results.filter((p) => {
    if (maxDepth !== undefined && p !== '.') {
      const crawlRootRelativeEntry = relativeToCrawlDir
        ? stripCrawlDirectoryPrefix(p, relativeToCrawlDir)
        : p;
      if (getEntryDepth(crawlRootRelativeEntry) > maxDepth) {
        return false;
      }
    }

    if (p === '.') return true;

    if (p.endsWith('/')) {
      if (!isValidIgnorePath(p.slice(0, -1))) {
        return false;
      }
      return !dirFilter(p);
    }

    if (prevalidatedFiles?.has(p)) {
      return true;
    }

    if (!isValidIgnorePath(p)) {
      return false;
    }

    if (isUnderIgnoredDirectory(p, dirFilter)) {
      return false;
    }

    return !fileFilter(p);
  });
}

/**
 * Ancestor-directory ignore decisions, memoised per crawl.
 *
 * `isUnderIgnoredDirectory` runs once per listed file and re-tests every ancestor
 * prefix, so sibling files re-ask the same question about the same directories:
 * on this repository a single crawl asks it 39,139 times about 955 distinct
 * directories. Each call site builds its own `dirFilter` closure for one crawl,
 * so keying the memo on that closure scopes it to that crawl and lets it be
 * collected together with it — no cross-crawl staleness, no invalidation to get
 * wrong when ignore rules change.
 *
 * 日本語
 * 祖先ディレクトリが ignore 対象かどうかの判定結果を、クロールごとにメモ化（memoise）したもの。
 *
 * `isUnderIgnoredDirectory` は列挙されたファイルごとに 1 回呼ばれ、祖先の各接頭辞を毎回判定し直すため、
 * 兄弟ファイルは同じディレクトリについて同じ問いを繰り返すことになる。このリポジトリでは 1 回のクロールで
 * 955 個の異なるディレクトリについて 39,139 回も問い合わせていた。各呼び出し箇所は 1 回のクロールにつき
 * 独自の `dirFilter` クロージャを生成するので、メモのキーをそのクロージャにすればメモの有効範囲は
 * そのクロールに限定され、クロージャと一緒にガベージコレクトされる — クロールをまたいだ古いデータの問題も、
 * ignore ルール変更時に誤りやすい無効化処理も不要になる。
 *
 * 【補足】WeakMap はキーを弱参照で保持する Map（Java の WeakHashMap に相当）。キーの関数オブジェクトが
 * どこからも参照されなくなれば、エントリごと自動的に回収される。
 */
const ancestorIgnoreMemo = new WeakMap<
  (dirPath: string) => boolean,
  Map<string, boolean>
>();

// 【補足】dirPath 自身またはその祖先のいずれかが ignore 対象なら true。親から再帰的に判定し、
// 結果を memo に記録する（`a/b/c` を判定すると `a`、`a/b` の結果もメモされる）。
function isDirectoryTreeIgnored(
  dirPath: string,
  dirFilter: (dirPath: string) => boolean,
  memo: Map<string, boolean>,
): boolean {
  const cached = memo.get(dirPath);
  if (cached !== undefined) {
    return cached;
  }

  const separator = dirPath.lastIndexOf('/');
  const ignored =
    (separator > 0 &&
      isDirectoryTreeIgnored(dirPath.slice(0, separator), dirFilter, memo)) ||
    dirFilter(`${dirPath}/`);

  memo.set(dirPath, ignored);
  return ignored;
}

function isUnderIgnoredDirectory(
  filePath: string,
  dirFilter: (dirPath: string) => boolean,
): boolean {
  const separator = filePath.lastIndexOf('/');
  // Callers reject absolute and out-of-root paths via isValidIgnorePath().
  // 絶対パスやルート外のパスは、呼び出し側が isValidIgnorePath() で事前に弾いている。
  // 【補足】`/` を含まない（ルート直下の）ファイルには祖先ディレクトリが無いので false。
  if (separator <= 0) {
    return false;
  }

  let memo = ancestorIgnoreMemo.get(dirFilter);
  if (memo === undefined) {
    memo = new Map();
    ancestorIgnoreMemo.set(dirFilter, memo);
  }

  return isDirectoryTreeIgnored(filePath.slice(0, separator), dirFilter, memo);
}

// 【補足】長いループ中に YIELD_INTERVAL 件ごとに setImmediate で一度 await し、イベントループ
// （UI 描画・入力処理）を止めないようにする。
const YIELD_INTERVAL = 1000;

async function maybeYield(index: number): Promise<void> {
  if (index > 0 && index % YIELD_INTERVAL === 0) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

// 【補足】`git rev-parse --show-toplevel` でリポジトリのルート（作業ツリーの最上位）を取得する。
// git が無い・リポジトリ外なら null（タイムアウト 5 秒、失敗ログは出さない）。
async function findGitRoot(dir: string): Promise<string | null> {
  const result = await commandRunner(
    'git',
    withSafeGitConfig(['rev-parse', '--show-toplevel']),
    dir,
    5_000,
    { silentOnFailure: true },
  );
  if (!result.success || result.lines.length === 0) return null;
  return normalizePath(result.lines[0]);
}

// 【補足】git/rg が列挙したファイルを結果に含めるべきか（パスが妥当・ignore 済みディレクトリ配下でない・
// ファイル自身が ignore されていない）を判定する。
function shouldIncludeFile(
  filePath: string,
  dirFilter: (dirPath: string) => boolean,
  fileFilter: (filePath: string) => boolean,
): boolean {
  if (!isValidIgnorePath(filePath)) {
    return false;
  }

  if (isUnderIgnoredDirectory(filePath, dirFilter)) {
    return false;
  }

  if (fileFilter(filePath)) {
    return false;
  }

  return true;
}

// 【補足】ファイル数の上限（予算: budget）に達したか。maxFiles 未指定なら常に false。
function hasReachedFileBudget(fileCount: number, maxFiles?: number): boolean {
  return maxFiles !== undefined && fileCount >= maxFiles;
}

// 【補足】そのファイルを予算のカウント対象にするか。maxDepth より深いファイルは後で applyFilters で
// 除外されるため、カウントしない（深いファイルで予算を使い切って浅いファイルが列挙されない事態を防ぐ）。
function shouldCountTowardBudget(
  fullPath: string,
  relativeToCrawlDir: string,
  maxDepth?: number,
): boolean {
  if (maxDepth === undefined) {
    return true;
  }
  const crawlRootRelativeEntry = stripCrawlDirectoryPrefix(
    fullPath,
    relativeToCrawlDir,
  );
  return getEntryDepth(crawlRootRelativeEntry) <= maxDepth;
}

async function listUntrackedFiles(
  gitRoot: string,
  relativeToGitRoot: string,
  useGitignore: boolean,
): Promise<string[] | null> {
  // Global `--literal-pathspecs` (before `ls-files`) matches Git CLI expectations on Windows;
  // pathspec characters are then treated literally for optional trailing paths.
  //
  // 日本語
  // グローバルオプション `--literal-pathspecs`（`ls-files` より前に置く）は Windows での Git CLI の想定に合う。
  // これにより、末尾に付ける任意のパスに含まれる pathspec の特殊文字（`*` 等）は文字どおりに扱われる。
  // 【補足】この関数は未追跡ファイル（`--others`）を NUL 区切り（`-z`）で列挙する。useGitignore 時は
  // `--exclude-standard` で .gitignore 等による除外を適用する。失敗時は null を返す。
  const untrackedArgs = ['--literal-pathspecs', 'ls-files', '-z', '--others'];
  if (useGitignore) {
    untrackedArgs.push('--exclude-standard');
  }
  if (relativeToGitRoot && relativeToGitRoot !== '.') {
    untrackedArgs.push(relativeToGitRoot);
  }

  const untrackedResult = await commandRunner(
    'git',
    withSafeGitConfig(untrackedArgs),
    gitRoot,
    10_000,
    { silentOnFailure: true, recordDelimiter: '\0' },
  );
  if (!untrackedResult.success) {
    return null;
  }

  return untrackedResult.lines.map((file) => normalizePath(file));
}

// 【補足】index には載っているが作業ツリーから削除された追跡ファイル（`ls-files --deleted`）を列挙する。
// これらは `ls-files --cached` の出力からは消えないため、結果から除外するために使う。失敗時は null。
async function listDeletedTrackedFiles(
  gitRoot: string,
  relativeToGitRoot: string,
): Promise<string[] | null> {
  const deletedArgs = ['--literal-pathspecs', 'ls-files', '-z', '--deleted'];
  if (relativeToGitRoot && relativeToGitRoot !== '.') {
    deletedArgs.push(relativeToGitRoot);
  }

  const deletedResult = await commandRunner(
    'git',
    withSafeGitConfig(deletedArgs),
    gitRoot,
    10_000,
    { silentOnFailure: true, recordDelimiter: '\0' },
  );
  if (!deletedResult.success) {
    return null;
  }

  return deletedResult.lines.map((file) => normalizePath(file));
}

// 【補足】変更検知のために取得済みの git 情報。crawlWithGitLsFiles() に渡して git の再実行を省く。
interface GitWorkingTreePrefetch {
  gitRoot: string;
  untrackedFiles: string[];
  deletedFiles: string[];
}

interface WorkingTreeChangeScan {
  changed: boolean;
  /** Lists from this scan; pass into `crawlWithGitLsFiles` to avoid duplicate git calls. （このスキャンで得た一覧。`crawlWithGitLsFiles` に渡して git 呼び出しの重複を避ける。） */
  prefetch?: GitWorkingTreePrefetch;
}

// 【補足】作業ツリー（未追跡ファイル・削除済みファイル）が前回スナップショットから変わったかを調べる。
// 1. スナップショットに git 情報が全く無い（git 管理外で取得）→ 変更なし扱い。
// 2. 指紋が無い（rg/fdir 経路で取得）→ git ルートがあれば変更あり（git 経路で取り直す）、なければ変更なし。
// 3. git ルートが見つからなくなった → 変更あり。
// 4. 未追跡・削除済み一覧を並行（Promise.all）で取得し、指紋を比較。変化があれば一覧を prefetch として返す。
// 【補足】追跡ファイルの増減は index の mtime 側で検知するため、ここでは作業ツリー側の変化だけを見る。
async function scanWorkingTreeForChange(
  state: ChangeState,
  crawlDirectory: string,
  useGitignore: boolean,
): Promise<WorkingTreeChangeScan> {
  if (
    state.gitRootMtimeMs === null &&
    state.untrackedFingerprint === null &&
    state.deletedFingerprint === null
  ) {
    return { changed: false };
  }

  const gitRoot = await findGitRoot(crawlDirectory);

  if (
    state.untrackedFingerprint === null &&
    state.deletedFingerprint === null
  ) {
    return gitRoot ? { changed: true } : { changed: false };
  }

  if (!gitRoot) {
    return { changed: true };
  }

  const relativeToGitRoot = getPosixRelative(gitRoot, crawlDirectory);
  const [untrackedFiles, deletedFiles] = await Promise.all([
    listUntrackedFiles(gitRoot, relativeToGitRoot, useGitignore),
    listDeletedTrackedFiles(gitRoot, relativeToGitRoot),
  ]);
  if (untrackedFiles === null || deletedFiles === null) {
    return { changed: true };
  }

  const changed =
    computeLinesFingerprint(untrackedFiles) !== state.untrackedFingerprint ||
    computeLinesFingerprint(deletedFiles) !== state.deletedFingerprint;

  if (!changed) {
    return { changed: false };
  }

  return {
    changed: true,
    prefetch: { gitRoot, untrackedFiles, deletedFiles },
  };
}

// 【補足】git が出力した「git ルート相対」のパスを、結果用の「cwd 相対」のパスに変換する。
// - normGitRoot: git ルートからクロールディレクトリへの相対パス（git は pathspec で絞った場合もルート相対で出力する）
// - normCrawlDir: cwd からクロールディレクトリへの相対パス
// 例: git ルート=/repo, cwd=/repo/packages, crawlDirectory=/repo/packages/core のとき
//     'packages/core/src/a.ts' → 'core/src/a.ts'
// クロールディレクトリ自身と一致する場合はディレクトリ行（末尾 `/`）を返す。
function posixPathUnderGitRoot(
  normalizedFile: string,
  relativeToGitRoot: string,
  relativeToCrawlDir: string,
  normGitRoot: string,
  normCrawlDir: string,
): string {
  const nf = normalizeGitPath(normalizedFile, false);

  if (relativeToGitRoot && relativeToGitRoot !== '.') {
    const rest = sliceAfterGitPathspecPrefix(nf, normGitRoot);
    if (rest !== null) {
      return path.posix.join(normCrawlDir, rest);
    }
    if (equalsRepoRelativeCaseAware(nf, normGitRoot)) {
      const base = nf.replace(/\/+$/, '');
      return `${base}/`;
    }
    const nfFile = nf.replace(/\/+$/, '');
    return path.posix.join(normCrawlDir, nfFile);
  }
  return path.posix.join(normCrawlDir, nf.replace(/\/+$/, ''));
}

// 【補足】最優先のクロール方式: git の index と作業ツリーからファイル一覧を作る。
// 手順:
//   1. git ルートと、未追跡・削除済みファイル一覧を取得（prefetch があれば再利用）。
//   2. `git ls-files --cached --recurse-submodules -t` を 1 行ずつストリーム処理し、
//      skip-worktree（status 'S'、スパースチェックアウトで作業ツリーに無い）・削除済み・
//      ディレクトリ（サブモジュール等）・ignore 対象を除いて fileSet に追加する。
//   3. 未追跡ファイルを fileSet に追加する（重複は Set で排除）。
//   4. ファイルから親ディレクトリ行を合成し（buildResultsFromFileSet）、深さ/ignore を適用、件数上限で切る。
//   5. 変更検知用スナップショットとスロットル時刻を記録する。
// 戻り値の gitRepoListingFailed は「git リポジトリではあるが列挙に失敗した」ことを示し、
// crawl() 側で ripgrep へのフォールバック警告を出すかどうかの判断に使う。
async function crawlWithGitLsFiles(
  stateKey: string,
  crawlDirectory: string,
  cwd: string,
  options: CrawlOptions,
  workingTreePrefetch?: GitWorkingTreePrefetch,
): Promise<{
  success: boolean;
  files: string[];
  /** Set when `findGitRoot` succeeded but listing commands did not complete successfully. （`findGitRoot` は成功したが、一覧取得コマンドが正常に完了しなかった場合に設定される。） */
  gitRepoListingFailed?: boolean;
}> {
  let gitRoot: string | null;
  let untrackedFiles: string[] | null;
  let deletedFiles: string[] | null;

  if (workingTreePrefetch) {
    gitRoot = workingTreePrefetch.gitRoot;
    untrackedFiles = workingTreePrefetch.untrackedFiles;
    deletedFiles = workingTreePrefetch.deletedFiles;
  } else {
    gitRoot = await findGitRoot(crawlDirectory);
    if (!gitRoot) {
      return { success: false, files: [], gitRepoListingFailed: false };
    }

    const relativeToGitRootForLists = getPosixRelative(gitRoot, crawlDirectory);
    const lists = await Promise.all([
      listUntrackedFiles(
        gitRoot,
        relativeToGitRootForLists,
        options.useGitignore !== false,
      ),
      listDeletedTrackedFiles(gitRoot, relativeToGitRootForLists),
    ]);
    untrackedFiles = lists[0];
    deletedFiles = lists[1];
  }

  if (!gitRoot) {
    return { success: false, files: [], gitRepoListingFailed: false };
  }

  if (
    !workingTreePrefetch &&
    (untrackedFiles === null || deletedFiles === null)
  ) {
    return { success: false, files: [], gitRepoListingFailed: true };
  }

  const relativeToCrawlDir = getPosixRelative(cwd, crawlDirectory);
  const relativeToGitRoot = getPosixRelative(gitRoot, crawlDirectory);
  const normGitRoot = normalizeGitPath(relativeToGitRoot, true);
  const normCrawlDir = normalizeGitPath(relativeToCrawlDir, true);
  const dirFilter = options.ignore.getDirectoryFilter();
  const fileFilter = options.ignore.getFileFilter();

  // Avoid `-z` with `-t`: record shape for `ls-files -t` + `-z` is not stable across Git
  // versions; newline-delimited output is fine here (index paths cannot contain newlines).
  //
  // 日本語
  // `-t` と `-z` は併用しない: `ls-files -t` + `-z` のレコード形式は Git のバージョン間で安定しないため。
  // ここでは改行区切りの出力で問題ない（index 上のパスは改行を含められない）。
  // 【補足】`-t` は各行の先頭にステータス文字（H=通常の追跡、S=skip-worktree など）を付けるオプション。
  const trackedArgs = [
    '--literal-pathspecs',
    'ls-files',
    '--cached',
    '--recurse-submodules',
  ];
  trackedArgs.push('-t');
  if (relativeToGitRoot && relativeToGitRoot !== '.') {
    trackedArgs.push(relativeToGitRoot);
  }

  const deletedSet = new Set(deletedFiles);

  // 【補足】fileSet: 結果に含めるファイル（cwd 相対）。Set なので重複は自動的に排除される。
  // budgetedFileCount: maxFiles の予算に数えたファイル数（maxDepth 以内のもののみ）。
  const fileSet = new Set<string>();
  let budgetedFileCount = 0;
  const parseTrackedLine = (
    line: string,
  ): { status: string | null; filePath: string } | null => {
    if (line.length === 0) {
      return null;
    }
    // `git ls-files -t` emits "<status><one separator char><path>" (space or tab).
    // Do not trim further — the path may start with spaces.
    //
    // 日本語
    // `git ls-files -t` は "<ステータス><区切り文字 1 つ><パス>" を出力する（区切りは空白かタブ）。
    // それ以上 trim してはいけない — パスが空白で始まっている可能性がある。
    // 【補足】形式に合わない行（テストダブル等）はステータス無し（null）のパスとして扱う。
    if (line.length >= 3 && /\s/.test(line[1]) && /[A-Za-z]/.test(line[0])) {
      return { status: line[0].toUpperCase(), filePath: line.slice(2) };
    }
    return { status: null, filePath: line };
  };
  // 【補足】ls-files の 1 行を処理する onLine コールバック。戻り値 true = 続行、false = 予算到達で打ち切り。
  const processTrackedFile = (file: string): boolean => {
    if (hasReachedFileBudget(budgetedFileCount, options.maxFiles)) {
      return false;
    }

    const parsed = parseTrackedLine(file);
    if (!parsed) {
      return true;
    }
    // 【補足】'S' = skip-worktree（スパースチェックアウト等で作業ツリーに展開されていない）ので除外する。
    if (parsed.status === 'S') {
      return true;
    }

    const normalizedFile = normalizePath(parsed.filePath);
    if (deletedSet.has(normalizedFile)) {
      return true;
    }

    // 【補足】実在確認。lstat（シンボリックリンクを辿らない）で存在しないもの・ディレクトリ
    // （例: サブモジュールのエントリ）は除外する。ファイルごとの同期 I/O なので大規模リポジトリでは重い処理。
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(path.join(gitRoot, ...normalizedFile.split('/')));
    } catch {
      return true;
    }
    if (stat.isDirectory()) {
      return true;
    }

    if (
      relativeToGitRoot &&
      relativeToGitRoot !== '.' &&
      normalizedFile === relativeToGitRoot
    ) {
      return true;
    }

    const fullPath = posixPathUnderGitRoot(
      normalizedFile,
      relativeToGitRoot,
      relativeToCrawlDir,
      normGitRoot,
      normCrawlDir,
    );

    if (!shouldIncludeFile(fullPath, dirFilter, fileFilter)) {
      return true;
    }

    const before = fileSet.size;
    fileSet.add(fullPath);
    if (
      fileSet.size > before &&
      shouldCountTowardBudget(fullPath, relativeToCrawlDir, options.maxDepth)
    ) {
      budgetedFileCount++;
    }
    return !hasReachedFileBudget(budgetedFileCount, options.maxFiles);
  };

  const trackedResult = await commandRunner(
    'git',
    withSafeGitConfig(trackedArgs),
    gitRoot,
    20_000,
    {
      collectLines: false,
      onLine: processTrackedFile,
      yieldEveryLines: YIELD_INTERVAL,
    },
  );
  if (!trackedResult.success) {
    return { success: false, files: [], gitRepoListingFailed: true };
  }

  // Test doubles may return `lines` without streaming `onLine`; drain any leftovers.
  // テストダブルは `onLine` でストリーミングせずに `lines` を返すことがあるので、残りをここで処理し切る。
  // 【補足】本物の runCommand は collectLines: false なので lines は空であり、このループは何もしない。
  for (const file of trackedResult.lines) {
    if (!processTrackedFile(file)) {
      break;
    }
  }

  // 【補足】未追跡ファイル（新規作成でまだ git add していないもの）を追加する。
  let count = 0;

  if (untrackedFiles !== null) {
    for (const normalizedFile of untrackedFiles) {
      if (hasReachedFileBudget(budgetedFileCount, options.maxFiles)) {
        break;
      }

      await maybeYield(count++);
      const fullPath = posixPathUnderGitRoot(
        normalizedFile,
        relativeToGitRoot,
        relativeToCrawlDir,
        normGitRoot,
        normCrawlDir,
      );

      if (!shouldIncludeFile(fullPath, dirFilter, fileFilter)) {
        continue;
      }

      if (!fileSet.has(fullPath)) {
        fileSet.add(fullPath);
        if (
          shouldCountTowardBudget(
            fullPath,
            relativeToCrawlDir,
            options.maxDepth,
          )
        ) {
          budgetedFileCount++;
        }
      }
    }
  }

  const results = buildResultsFromFileSet(fileSet);
  const filteredResults = applyFilters(
    results,
    options,
    relativeToCrawlDir,
    fileSet,
  );
  const limitedResults = applyMaxFilesLimit(filteredResults, options.maxFiles);

  updateChangeState(
    stateKey,
    crawlDirectory,
    limitedResults,
    untrackedFiles === null ? undefined : untrackedFiles,
    deletedFiles === null ? undefined : deletedFiles,
  );
  recordRebuild(stateKey);

  return { success: true, files: limitedResults };
}

// 【補足】ディレクトリ行（末尾 `/`）を readdirSync で再帰的に収集する（ripgrep 経路専用）。
// rg はファイルしか出力しないため、空ディレクトリやファイルが全部 ignore されたディレクトリも
// 候補に含めるために使う。ignore 対象ディレクトリの配下には降りない。
// 【補足】visit の depth はクロールルート自身が 0、その直下が 1 で、getEntryDepth() の深さ（直下が 0）より
// 1 大きい。そのため「行を追加してから depth > maxDepth で降下を止める」順序で maxDepth までの行が揃う。
function collectDirectoryRows(options: CrawlOptions): string[] {
  const relativeToCrawlDir = getPosixRelative(
    options.cwd,
    options.crawlDirectory,
  );
  const dirFilter = options.ignore.getDirectoryFilter();
  const rows: string[] = [];

  const visit = (dir: string, relativePath: string, depth: number): void => {
    const cwdRelative =
      relativePath === ''
        ? relativeToCrawlDir
        : path.posix.join(relativeToCrawlDir, relativePath);

    if (cwdRelative !== '.') {
      const row = cwdRelative.endsWith('/') ? cwdRelative : `${cwdRelative}/`;
      if (!isValidIgnorePath(row.slice(0, -1)) || dirFilter(row)) {
        return;
      }
      rows.push(row);
    }

    if (options.maxDepth !== undefined && depth > options.maxDepth) {
      return;
    }

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const childRelative = relativePath
        ? path.posix.join(relativePath, entry.name)
        : entry.name;
      visit(path.join(dir, entry.name), childRelative, depth + 1);
    }
  };

  visit(options.crawlDirectory, '', 0);
  return rows;
}

// 【補足】ファイル集合から結果配列を組み立てる: ['.', ...ディレクトリ行, ...ファイル]。
// 各ファイルパスの親ディレクトリ（'a/', 'a/b/' …）を合成し、extraDirectories と合わせて重複排除する。
// git / rg はファイルしか出力しないため、ディレクトリ候補はこの関数で作る。
function buildResultsFromFileSet(
  files: Set<string>,
  extraDirectories: string[] = [],
): string[] {
  const dirSet = new Set<string>();
  for (const dir of extraDirectories) {
    dirSet.add(dir);
  }
  for (const file of files) {
    const parts = file.split('/');
    let current = '';
    for (let i = 0; i < parts.length - 1; i++) {
      current = current ? current + '/' + parts[i] : parts[i];
      dirSet.add(current + '/');
    }
  }
  return ['.', ...Array.from(dirSet), ...Array.from(files)];
}

// 【補足】第 2 のクロール方式: `rg --files` でファイルを列挙する（git が使えない/git 管理外の場合）。
// --no-require-git: git リポジトリ外でも .gitignore を尊重、--hidden: ドットファイルも含める、
// useGitignore=false なら --no-ignore で ignore ファイルを無視する。
// rg が未インストールなら spawn が失敗し success=false を返して fdir にフォールバックする。
async function crawlWithRipgrep(
  stateKey: string,
  crawlDirectory: string,
  cwd: string,
  options: CrawlOptions,
): Promise<{ success: boolean; files: string[] }> {
  const rgArgs = ['--files', '--no-require-git', '--hidden'];
  if (options.useGitignore === false) {
    rgArgs.push('--no-ignore');
  }

  const relativeToCrawlDir = getPosixRelative(cwd, crawlDirectory);
  const dirFilter = options.ignore.getDirectoryFilter();
  const fileFilter = options.ignore.getFileFilter();

  const fileSet = new Set<string>();
  let budgetedFileCount = 0;
  const processRgFile = (file: string): boolean => {
    if (hasReachedFileBudget(budgetedFileCount, options.maxFiles)) {
      return false;
    }

    const normalizedFile = normalizePath(file);
    const fullPath = path.posix.join(relativeToCrawlDir, normalizedFile);
    if (!shouldIncludeFile(fullPath, dirFilter, fileFilter)) {
      return true;
    }

    const before = fileSet.size;
    fileSet.add(fullPath);
    if (
      fileSet.size > before &&
      shouldCountTowardBudget(fullPath, relativeToCrawlDir, options.maxDepth)
    ) {
      budgetedFileCount++;
    }
    return !hasReachedFileBudget(budgetedFileCount, options.maxFiles);
  };

  const rgResult = await commandRunner('rg', rgArgs, crawlDirectory, 20_000, {
    collectLines: false,
    onLine: processRgFile,
    // An optional-capability probe: its failure is already narrated by the
    // "falling back to fdir (ripgrep unavailable)" warn below, so the raw
    // spawn diagnostics would only be noise (#14537).
    //
    // 日本語
    // オプション機能の存在確認的な呼び出し: 失敗は下の "falling back to fdir (ripgrep unavailable)"
    // という警告で既に説明されるため、生の spawn 診断ログはノイズにしかならない（#14537）。
    silentOnFailure: true,
  });

  if (!rgResult.success) {
    return { success: false, files: [] };
  }

  // 【補足】テストダブルが lines で返した分の処理（git 経路と同様）。
  for (const file of rgResult.lines) {
    if (!processRgFile(file)) {
      break;
    }
  }

  const results = buildResultsFromFileSet(
    fileSet,
    collectDirectoryRows(options),
  );
  const filteredResults = applyFilters(
    results,
    options,
    relativeToCrawlDir,
    fileSet,
  );
  const limitedResults = applyMaxFilesLimit(filteredResults, options.maxFiles);

  updateChangeState(stateKey, crawlDirectory, limitedResults);
  recordRebuild(stateKey);
  return { success: true, files: limitedResults };
}

// 【補足】最後のフォールバック: 純 JS のディレクトリ走査ライブラリ fdir でファイルとディレクトリを列挙する。
// 外部コマンド不要だが最も遅い。exclude() で ignore 対象ディレクトリへの降下を止め、
// filter() でファイルを ignore 判定する（ディレクトリは常に通す）。例外時は空配列を返す。
// fdir の API はメソッドチェーン（ビルダーパターン）で構成し、最後に crawl().withPromise() で実行する。
async function crawlWithFdir(options: CrawlOptions): Promise<string[]> {
  const relativeToCrawlDir = getPosixRelative(
    options.cwd,
    options.crawlDirectory,
  );

  let results: string[];
  try {
    const dirFilter = options.ignore.getDirectoryFilter();
    const fileFilter = options.ignore.getFileFilter();
    const api = new fdir()
      .withRelativePaths()
      .withDirs()
      .withPathSeparator('/')
      .exclude((_excludedName: string, dirPath: string) => {
        const relativePath = toFdirExcludeRelativePath(
          options.crawlDirectory,
          dirPath,
        );
        if (!relativePath) {
          return false;
        }
        return dirFilter(`${relativePath}/`);
      })
      .filter((filePath: string, isDirectory: boolean) => {
        if (isDirectory) return true;
        const cwdRelative = path.posix.join(relativeToCrawlDir, filePath);
        if (!isValidIgnorePath(cwdRelative)) {
          return false;
        }
        return !fileFilter(cwdRelative);
      });

    if (options.maxDepth !== undefined) {
      api.withMaxDepth(options.maxDepth);
    }

    // Do not pass `maxFiles` into fdir: it caps raw walk entries (often
    // directories first), which can yield no file paths. `crawl()` applies
    // `applyMaxFilesLimit` after this path, matching git/rg semantics.
    //
    // 日本語
    // fdir には `maxFiles` を渡さない: fdir の上限は走査した生エントリ数（多くはディレクトリが先）に
    // かかるため、ファイルパスが 1 件も得られないことがある。`crawl()` がこの経路の後で
    // `applyMaxFilesLimit` を適用し、git/rg と同じ意味論に揃える。

    results = await api.crawl(options.crawlDirectory).withPromise();
  } catch {
    return [];
  }

  // fdir `withDirs()` already emits directory rows with trailing slashes. Do not
  // run `buildResultsFromFileSet` here — it would duplicate every directory
  // (it also synthesizes parents from file paths). Git/rg only list files and
  // need that helper; fdir does not.
  //
  // 日本語
  // fdir の `withDirs()` は既に末尾スラッシュ付きのディレクトリ行を出力する。ここで
  // `buildResultsFromFileSet` を実行してはいけない — すべてのディレクトリが重複してしまう
  // （あの関数はファイルパスから親ディレクトリも合成するため）。git/rg はファイルしか列挙しないので
  // あの補助関数が必要だが、fdir には不要である。
  // 【補足】fdir の出力はクロールディレクトリ相対なので、cwd 相対に変換する。
  const mapped = results
    .filter((p) => p.length > 0 && p !== '.')
    .map((p) => path.posix.join(relativeToCrawlDir, p));

  // Align with git/rg: include the crawl root as a directory row when it is not
  // the project cwd (fdir walks inside `crawlDirectory` and never emits that row).
  //
  // 日本語
  // git/rg 経路に揃える: クロールルートがプロジェクトの cwd でない場合は、そのルートをディレクトリ行として含める
  // （fdir は `crawlDirectory` の内側を走査するので、その行を出力することはない）。
  if (relativeToCrawlDir !== '.') {
    const rootDir = relativeToCrawlDir.endsWith('/')
      ? relativeToCrawlDir
      : `${relativeToCrawlDir}/`;
    if (!mapped.includes(rootDir)) {
      return [rootDir, ...mapped];
    }
  }
  return mapped;
}

// 【補足】このモジュールの公開エントリポイント。ワークスペースのファイル一覧を返す。
// 処理の流れ:
//   1. options.cache=true なら crawlCache（TTL 付き）を確認し、ヒットすれば即返す。
//   2. options.cache=false なら changeStateMap のスナップショットと git index mtime・作業ツリー指紋から
//      「変更なし」と判断できれば前回結果を返す（不要な子プロセス起動を避ける）。
//   3. git ls-files → ripgrep → fdir の順に試し、最初に成功した結果を（必要なら）キャッシュに書いて返す。
// 呼び出し元: fileSearch.ts の RecursiveFileSearch.initialize() / DirectoryFileSearch.search()。
export async function crawl(options: CrawlOptions): Promise<string[]> {
  const stateKey = getStateKey(options);

  const cacheKey = options.cache
    ? cache.getCacheKey(
        canonicalStatePath(options.crawlDirectory),
        options.ignore.getFingerprint(),
        options.maxDepth,
        options.maxFiles,
        options.useGitignore !== false,
      )
    : undefined;

  if (options.cache) {
    const cachedResults = cache.read(cacheKey!);
    if (cachedResults) {
      return cachedResults;
    }
  }

  let workingTreePrefetch: GitWorkingTreePrefetch | undefined;

  // Typical callers (see `fileSearch.ts`) pass `cache: true` and rely on the TTL
  // crawlCache only. This branch is for tests and any caller that sets
  // `cache: false`: it keeps an in-memory snapshot plus git index / untracked
  // fingerprints to avoid redundant subprocess work within the throttle window.
  //
  // 日本語
  // 典型的な呼び出し元（`fileSearch.ts` 参照）は `cache: true` を渡し、TTL 付きの crawlCache だけに頼る。
  // この分岐はテストと `cache: false` を指定する呼び出し元のためのもので、メモリ上のスナップショットと
  // git index / 未追跡ファイルの指紋を保持し、スロットル期間内の冗長な子プロセス処理を避ける。
  if (!options.cache) {
    const state = changeStateMap.get(stateKey);
    if (state) {
      // 【補足】2 通りの判定:
      // (a) index が前回より新しい → 作業ツリーの指紋を比べ、変化が無ければ mtime だけ更新して前回結果を返す。
      // (b) それ以外で hasFileListChanged() が「変化なし」（スロットル期間内など）→ 同様に指紋を確認する。
      // どちらも変化ありなら、取得済みの一覧（prefetch）を持って下の再クロールへ進む。
      const currentMtime = getGitRootMtime(options.crawlDirectory);
      const indexNewerThanState =
        currentMtime !== null &&
        state.gitRootMtimeMs !== null &&
        currentMtime > state.gitRootMtimeMs;

      if (indexNewerThanState) {
        const scan = await scanWorkingTreeForChange(
          state,
          options.crawlDirectory,
          options.useGitignore !== false,
        );
        if (!scan.changed) {
          refreshChangeStateGitMtime(stateKey, options.crawlDirectory);
          return state.fileList;
        }
        workingTreePrefetch = scan.prefetch;
      } else if (!hasFileListChanged(stateKey, options.crawlDirectory)) {
        const scan = await scanWorkingTreeForChange(
          state,
          options.crawlDirectory,
          options.useGitignore !== false,
        );
        if (!scan.changed) {
          return state.fileList;
        }
        workingTreePrefetch = scan.prefetch;
      }
    }
  }

  const gitResult = await crawlWithGitLsFiles(
    stateKey,
    options.crawlDirectory,
    options.cwd,
    options,
    workingTreePrefetch,
  );
  if (gitResult.success) {
    const results = gitResult.files;

    if (options.cache) {
      cache.write(cacheKey!, results, options.cacheTtl * 1000);
    }

    return results;
  }

  // 【補足】git リポジトリ内なのに列挙に失敗した場合のみ警告する（git 管理外なら黙って rg へ進む）。
  // 分岐内の eslint-disable の理由（英語部分）: 運用者に見せるべきクロール方式の劣化通知のため。
  if (gitResult.gitRepoListingFailed) {
    // eslint-disable-next-line no-console -- operator-visible crawl strategy degradation
    console.warn(
      '[crawler] falling back to ripgrep (git ls-files unavailable)',
    );
  }

  const rgResult = await crawlWithRipgrep(
    stateKey,
    options.crawlDirectory,
    options.cwd,
    options,
  );
  if (rgResult.success) {
    const results = rgResult.files;

    if (options.cache) {
      cache.write(cacheKey!, results, options.cacheTtl * 1000);
    }

    return results;
  }

  // Ripgrep failed — fdir is the slowest crawl path (including non-git trees).
  // ripgrep が失敗した — fdir は最も遅いクロール経路である（git 管理外のツリーも含む）。
  // eslint-disable-next-line no-console -- operator-visible crawl strategy degradation
  console.warn('[crawler] falling back to fdir (ripgrep unavailable)');

  const relativeToCrawlDirForFdir = getPosixRelative(
    options.cwd,
    options.crawlDirectory,
  );
  let fdirResults = await crawlWithFdir(options);
  fdirResults = applyFilters(fdirResults, options, relativeToCrawlDirForFdir);
  // Match git/rg list shape (`'.'` first) so `maxFiles` caps the same row count
  // (including `.`) as the tracked-file paths.
  // git/rg のリスト形式（先頭が `'.'`）に合わせ、`maxFiles` が追跡ファイル経路と同じ行数
  // （`.` を含む）で上限をかけるようにする。
  if (fdirResults.length === 0) {
    fdirResults = ['.'];
  } else if (fdirResults[0] !== '.') {
    fdirResults = ['.', ...fdirResults];
  }
  const limitedResults = applyMaxFilesLimit(fdirResults, options.maxFiles);
  updateChangeState(stateKey, options.crawlDirectory, limitedResults);
  recordRebuild(stateKey);

  if (options.cache) {
    cache.write(cacheKey!, limitedResults, options.cacheTtl * 1000);
  }

  return limitedResults;
}

/**
 * Caps the number of listed entries. When the caller passes a small `maxFiles`,
 * the naive prefix slice can contain only `.` and synthetic directory rows
 * before the first file path; in that case we extend through the first file row
 * so the crawl does not return an empty-looking tree (see crawler tests).
 *
 * 日本語
 * 列挙するエントリ数に上限をかける。呼び出し側が小さな `maxFiles` を渡すと、単純な先頭スライスには
 * 最初のファイルパスより前の `.` と合成ディレクトリ行しか含まれないことがある。その場合は最初の
 * ファイル行まで延長し、クロール結果が空っぽに見えるツリーにならないようにする（crawler のテスト参照）。
 *
 * 【補足】git/rg 経路の結果は ['.', ディレクトリ..., ファイル...] の順で、fdir 経路もディレクトリ行を含むため、
 * ここでの maxFiles はディレクトリ行も含めた行数の上限として働く（純粋な「ファイル数」の上限ではない）。
 */
function applyMaxFilesLimit(results: string[], maxFiles?: number): string[] {
  if (maxFiles === undefined || results.length <= maxFiles) {
    return results;
  }

  const clipped = results.slice(0, maxFiles);
  const rowIsFile = (e: string): boolean => e !== '.' && !e.endsWith('/');
  if (clipped.some(rowIsFile)) {
    return clipped;
  }

  const firstFileIdx = results.findIndex(rowIsFile);
  if (firstFileIdx === -1) {
    return clipped;
  }

  return results.slice(0, firstFileIdx + 1);
}
