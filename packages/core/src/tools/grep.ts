/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { globStream } from 'glob';
import type { ToolInvocation, ToolResult } from './tools.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import { ToolNames, ToolDisplayNames } from './tool-names.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  resolveAndValidatePath,
  formatDisplayPath,
  resolvePath,
  isSubpath,
  unescapePath,
} from '../utils/paths.js';

import { getMemoryBaseDir } from '../memory/paths.js';
import { getErrorMessage, isNodeError } from '../utils/errors.js';
import { isGitRepository, NO_EXEC_CONFIG } from '../utils/gitUtils.js';
import type { Config } from '../config/config.js';
import type { PermissionDecision } from '../permissions/types.js';
import type { FileExclusions } from '../utils/ignorePatterns.js';
import { ToolErrorType } from './tool-error.js';
import { isCommandAvailable } from '../utils/shell-utils.js';
import { recordGrepResultFileReads } from './grepReadTracking.js';

// 【補足】このファイルの役割: LLM が呼び出す「Grep」ツール（正規表現によるファイル内容検索）の
// ripgrep を使わない版の実装。packages/core/src/config/config.ts のツール登録処理で、
// ripgrep が使えない（または無効化されている）ときに registerLazy(ToolNames.GREP, …) 経由で
// 遅延 import され、new GrepTool(config) として登録される（ripgrep が使える場合は ./ripGrep.ts の
// RipGrepTool が同じツール名で使われる）。packages/core/src/services/local-execution-environment.ts
// でも生成される。
// 検索は 3 段階のフォールバック戦略で行う:
//   1. git grep（git リポジトリ内で git が使える場合）
//   2. システムの grep コマンド（git が列挙したファイル一覧に対して、または再帰検索）
//   3. 純粋な JavaScript 実装（glob でファイルを列挙して 1 行ずつ RegExp 判定）
// 結果は行数・文字数の上限で切り詰めて LLM 向けテキストに整形し、ヒットしたファイルを
// ./grepReadTracking.ts でファイル読み取りキャッシュに「読んだ」と記録する。

const debugLogger = createDebugLogger('GREP');

// --- Interfaces ---
// （インターフェース定義）

/**
 * Parameters for the GrepTool
 *
 * 日本語
 * GrepTool のパラメータ（LLM がツール呼び出し時に渡す JSON 引数に対応する）。
 */
export interface GrepToolParams {
  /**
   * The regular expression pattern to search for in file contents
   *
   * 日本語
   * ファイル内容から検索する正規表現パターン。
   */
  pattern: string;

  /**
   * The directory to search in (optional, defaults to current directory relative to root)
   *
   * 日本語
   * 検索対象のディレクトリ（省略可。省略時はルートからの現在ディレクトリ）。
   * 【補足】実際には省略時、execute() でワークスペースの全ディレクトリを検索する。
   * `?` はオプショナルプロパティ（Java でいえば null 許容フィールド）で、型は `string | undefined`。
   */
  path?: string;

  /**
   * Glob pattern to filter files (e.g. "*.js", "*.{ts,tsx}")
   *
   * 日本語
   * 対象ファイルを絞り込む glob パターン（例: "*.js", "*.{ts,tsx}"）。
   */
  glob?: string;

  /**
   * Maximum number of matching lines to return (optional, shows all if not specified)
   *
   * 日本語
   * 返すマッチ行数の上限（省略可。指定しなければ全件。ただし設定上の出力行数上限は別途適用される）。
   */
  limit?: number;
}

/**
 * Result object for a single grep match
 *
 * 日本語
 * grep の 1 件のマッチ結果を表すオブジェクト。
 * 【補足】filePath は表示用（検索ディレクトリからの相対パス、複数ディレクトリ検索時は絶対パスに
 * 書き換えられる）、absoluteFilePath は読み取りキャッシュ記録用の絶対パス。
 */
interface GrepMatch {
  filePath: string;
  absoluteFilePath: string;
  lineNumber: number;
  line: string;
}

/**
 * Ignore-aware tracked + untracked candidates for the fallback strategies.
 * A plain recursive walk also scans ignored build output (dist/). If the
 * listing is unavailable, null preserves the legacy unscoped fallback.
 *
 * 日本語
 * フォールバック戦略（システム grep / JavaScript）用に、ignore 設定を考慮した
 * 追跡済み（tracked）＋未追跡（untracked）ファイルの候補一覧を返す。
 * 単純な再帰走査だと ignore 対象のビルド出力（dist/）まで検索してしまうため。
 * 一覧が取得できない場合は null を返し、従来どおりの範囲限定なしのフォールバックを維持する。
 *
 * 【補足】処理の流れ:
 *   1. 中断済みなら即座に例外を投げる。git リポジトリでない / git コマンドが無い場合は null。
 *   2. `git ls-files -z --cached --others --exclude-standard` を子プロセスで実行し、
 *      NUL 区切りのパス一覧を得る（.gitignore で除外されたものは含まれない）。
 *   3. lstat で「通常ファイル」だけに絞る（シンボリックリンク等を除外）。
 * 戻り値の `Promise<string[] | null>` はユニオン型で、「一覧」または「使えない」を null で表す。
 * 呼び出し元: 同ファイルの GrepToolInvocation.performGrepSearch()（戦略 2 と 3）。
 */
async function gitAwareFileList(
  cwd: string,
  signal: AbortSignal,
): Promise<string[] | null> {
  // An abort must not be mistaken for "no git here": null sends the search to
  // the recursive branch below, which has no abort handling at all.
  // 日本語
  // 中断（abort）を「ここには git が無い」と取り違えてはならない。null を返すと検索は
  // 後段の再帰 grep 分岐に進むが、そちらには中断処理がまったく無いため。
  signal.throwIfAborted();
  if (!isGitRepository(cwd) || !isCommandAvailable('git').available) {
    return null;
  }
  try {
    const output = await new Promise<string>((resolve, reject) => {
      const child = spawn(
        'git',
        [
          ...NO_EXEC_CONFIG,
          'ls-files',
          '-z',
          '--cached',
          '--others',
          '--exclude-standard',
        ],
        { cwd, windowsHide: true },
      );
      // 【補足】AbortSignal が発火したら子プロセスを SIGKILL で強制終了する。
      // `{ once: true }` で一度だけ呼ばれるリスナーにし、close 時に removeEventListener で外す。
      const onAbort = () => child.kill('SIGKILL');
      signal.addEventListener('abort', onAbort, { once: true });
      const chunks: Buffer[] = [];
      child.stdout.on('data', (c) => chunks.push(c));
      // drained and discarded: the failure below is swallowed by the catch, and
      // an unread pipe would block the child the same way grep's does
      // 日本語
      // 読み捨てる（drain）。下の失敗は catch で握りつぶされるので内容は不要だが、
      // パイプを読まずに放置すると grep の場合と同様に子プロセスが書き込みでブロックしてしまう。
      child.stderr.on('data', () => {});
      child.on('error', reject);
      child.on('close', (code) => {
        signal.removeEventListener('abort', onAbort);
        if (code === 0) resolve(Buffer.concat(chunks).toString('utf8'));
        else reject(new Error(`git ls-files exited with code ${code}`));
      });
    });
    const entries = output.split('\0').filter(Boolean);
    // git also lists symlinks, submodule gitlinks and index entries whose file
    // is gone. grep dereferences a symlink passed as an explicit operand, which
    // would read targets outside the search root — something neither `git grep`
    // nor a recursive walk does — so keep only operands grep can search.
    // Chunked: one lstat promise per entry over a large corpus costs more memory
    // and time than the same work in bounded batches.
    //
    // 日本語
    // git は シンボリックリンク、サブモジュールの gitlink、ファイル自体が消えたインデックスエントリも
    // 列挙する。grep は明示的なオペランドとして渡されたシンボリックリンクを辿って（dereference）
    // しまい、検索ルート外のリンク先を読むことになる（`git grep` も再帰走査もそうはしない）。
    // そのため grep が検索できるオペランド（通常ファイル）だけを残す。
    // 分割処理: 大きなファイル群に対してエントリごとに lstat の Promise を一度に作ると、
    // 上限付きのバッチで同じ処理をするよりメモリと時間がかかる。
    const LSTAT_BATCH = 1024;
    const searchable: string[] = [];
    for (let i = 0; i < entries.length; i += LSTAT_BATCH) {
      const stats = await Promise.all(
        entries.slice(i, i + LSTAT_BATCH).map(async (entry) => {
          try {
            return (await fsPromises.lstat(path.resolve(cwd, entry))).isFile()
              ? entry
              : null;
          } catch {
            return null;
          }
        }),
      );
      for (const entry of stats) {
        if (entry !== null) searchable.push(entry);
      }
    }
    return searchable;
  } catch (error) {
    // 【補足】中断による失敗だけは呼び出し元へ伝える。それ以外の git 失敗は null（＝一覧なし）扱い。
    if (signal.aborted) throw error;
    return null;
  }
}

/**
 * System grep over an explicit file list, batched to stay under ARG_MAX.
 * --include still applies to explicit operands, so the glob filter holds.
 *
 * 日本語
 * 明示的なファイル一覧に対してシステムの grep を実行する。コマンドライン引数長の上限
 * （ARG_MAX）を超えないようバッチに分割する。
 * --include は明示的なオペランドにも適用されるので、glob による絞り込みはそのまま効く。
 *
 * 【補足】
 * - files: gitAwareFileList() で得たファイル一覧（cwd からの相対パス）。
 * - parse: 出力パーサ。呼び出し元（performGrepSearch）が this.parseGrepOutput を渡す
 *   （関数を引数で受け取るのは Java の関数型インターフェースを渡すのと同じ発想）。
 * - 引数の合計バイト数が ARGV_BUDGET_BYTES（128KiB）を超えそうになるたびに flush() で
 *   grep を 1 回起動し、結果を matches に蓄積する。
 * - 想定外の stderr 出力があればそのバッチは失敗（reject）とし、呼び出し元で JavaScript
 *   フォールバックに切り替えられる。
 */
async function grepOverFileList(
  files: string[],
  cwd: string,
  pattern: string,
  glob: string | undefined,
  signal: AbortSignal,
  parse: (output: string, basePath: string) => GrepMatch[],
): Promise<GrepMatch[]> {
  const ARGV_BUDGET_BYTES = 128 * 1024;
  const STDERR_SUMMARY_BYTES = 4096;
  const matches: GrepMatch[] = [];
  let batch: string[] = [];
  let bytes = 0;
  const flush = async () => {
    if (batch.length === 0) return;
    // A listener added after the abort already fired never runs, so without
    // this every batch past a cancellation would spawn unkillable.
    // 日本語
    // abort が既に発火した後に追加したリスナーは決して呼ばれない。この確認が無いと、
    // キャンセル後のバッチがすべて「kill できない」子プロセスとして起動されてしまう。
    signal.throwIfAborted();
    // 【補足】-n 行番号、-H ファイル名を常に出力、-E 拡張正規表現、--null ファイル名の後に NUL、
    // --ignore-case 大文字小文字を区別しない。`-e pattern` と `--` で、ハイフン始まりの
    // パターンやファイル名がオプションと解釈されるのを防ぐ。
    const args = ['-n', '-H', '-E', '--null', '--ignore-case'];
    if (glob) args.push(`--include=${glob}`);
    args.push('-e', pattern, '--', ...batch);
    batch = [];
    bytes = 0;
    const output = await new Promise<string>((resolve, reject) => {
      const child = spawn('grep', args, { cwd, windowsHide: true });
      const onAbort = () => child.kill('SIGKILL');
      signal.addEventListener('abort', onAbort, { once: true });
      const chunks: Buffer[] = [];
      // Drained in full: grep writes one diagnostic per operand it cannot open,
      // and an unread pipe fills and blocks the child forever. Only what the
      // recursive branch would not tolerate is retained, bounded.
      // 日本語
      // stderr はすべて読み切る。grep は開けないオペランドごとに 1 件の診断メッセージを書くため、
      // パイプを読まないとバッファが満杯になり子プロセスが永久にブロックする。
      // 保持するのは、再帰 grep 分岐なら許容しない（＝想定外の）メッセージだけで、量にも上限を設ける。
      const unexpected: Buffer[] = [];
      let unexpectedBytes = 0;
      child.stdout.on('data', (c) => chunks.push(c));
      child.stderr.on('data', (c: Buffer) => {
        const text = c.toString('utf8');
        if (
          text.includes('Permission denied') ||
          /grep:.*: Is a directory/i.test(text)
        ) {
          return;
        }
        const room = STDERR_SUMMARY_BYTES - unexpectedBytes;
        if (room <= 0) return;
        const kept = c.length > room ? c.subarray(0, room) : c;
        unexpected.push(kept);
        unexpectedBytes += kept.length;
      });
      child.on('error', reject);
      child.on('close', (code) => {
        signal.removeEventListener('abort', onAbort);
        if (signal.aborted) {
          reject(new Error('system grep was aborted'));
          return;
        }
        // GNU grep can warn about an unsupported pattern and still exit 0/1.
        // Only trust output without unexpected diagnostics, regardless of code.
        // 日本語
        // GNU grep はサポート外のパターンに警告を出しつつ終了コード 0/1 で終わることがある。
        // そのため終了コードに関係なく、想定外の診断が無い場合の出力だけを信頼する。
        if (unexpectedBytes === 0) {
          resolve(Buffer.concat(chunks).toString('utf8'));
        } else {
          const summary = Buffer.concat(unexpected).toString('utf8').trim();
          reject(
            new Error(
              `system grep exited with code ${code}${
                summary ? `: ${summary}` : ''
              }`,
            ),
          );
        }
      });
    });
    // loop instead of spread: a single batch can exceed the argument limit
    // 日本語
    // スプレッド構文（push(...arr)）ではなくループで追加する。1 バッチの結果が関数引数の上限を超えうるため。
    for (const match of parse(output, cwd)) matches.push(match);
  };
  // 【補足】ファイル名 "-" は grep に標準入力と解釈されるため "./-" に置き換える。
  // +1 は引数区切り（NUL 終端）分のバイト。
  for (const file of files) {
    const operand = file === '-' ? './-' : file;
    const size = Buffer.byteLength(operand) + 1;
    if (bytes + size > ARGV_BUDGET_BYTES && batch.length > 0) await flush();
    batch.push(operand);
    bytes += size;
  }
  await flush();
  return matches;
}

// 【補足】GrepToolInvocation: 1 回のツール呼び出し（検証済みパラメータを持つ実行単位）。
// BaseToolInvocation（./tools.ts）を継承し、権限判定 getDefaultPermission()、
// 説明文 getDescription()、本体 execute() を実装する。GrepTool.createInvocation() で生成される。
// `BaseToolInvocation<GrepToolParams, ToolResult>` はジェネリクスで、引数型と結果型を指定している。
class GrepToolInvocation extends BaseToolInvocation<
  GrepToolParams,
  ToolResult
> {
  private readonly fileExclusions: FileExclusions;

  constructor(
    private readonly config: Config,
    params: GrepToolParams,
  ) {
    super(params);
    this.fileExclusions = config.getFileExclusions();
  }

  /**
   * Returns 'ask' for paths outside the workspace, so that external grep
   * searches require user confirmation.
   *
   * 日本語
   * ワークスペース外のパスなら 'ask' を返し、外部への grep 検索にはユーザー確認を必須にする。
   * 【補足】ワークスペース内、またはメモリ保存ディレクトリ（getMemoryBaseDir()）配下なら 'allow'。
   * この値は権限システム（packages/core/src/permissions/）の既定判定として使われる。
   */
  override async getDefaultPermission(): Promise<PermissionDecision> {
    if (!this.params.path) {
      return 'allow'; // Default workspace directory （既定のワークスペースディレクトリ）
    }
    const workspaceContext = this.config.getWorkspaceContext();
    const resolvedPath = resolvePath(
      this.config.getTargetDir(),
      this.params.path,
    );
    if (
      workspaceContext.isPathWithinWorkspace(resolvedPath) ||
      isSubpath(getMemoryBaseDir(), resolvedPath)
    ) {
      return 'allow';
    }
    return 'ask';
  }

  // 【補足】ツール本体。signal はユーザーのキャンセル（Ctrl+C 等）を伝える中断シグナル（AbortSignal）。
  // 処理: 検索ディレクトリ決定 → 各ディレクトリで performGrepSearch → 重複除去 →
  // 行数/文字数上限で切り詰め → ファイルごとにまとめて LLM 向けテキスト化 → 読み取りキャッシュ記録。
  // 例外は catch して error 付きの ToolResult として返す（例外を投げずに LLM へエラーを伝える）。
  async execute(signal: AbortSignal): Promise<ToolResult> {
    try {
      // Determine which directories to search
      // 検索するディレクトリを決める
      const searchDirs: string[] = [];
      let searchLocationDescription: string;

      if (this.params.path) {
        // User specified a path — search only that directory
        // ユーザーがパスを指定した場合 — そのディレクトリだけを検索する
        const searchDirAbs = resolveAndValidatePath(
          this.config,
          this.params.path,
          { allowExternalPaths: true },
        );
        searchDirs.push(searchDirAbs);
        searchLocationDescription = `in path "${this.params.path}"`;
      } else {
        // No path specified — search all workspace directories
        // パス未指定 — ワークスペースの全ディレクトリを検索する
        const workspaceDirs = this.config
          .getWorkspaceContext()
          .getDirectories();
        searchDirs.push(...workspaceDirs);
        searchLocationDescription =
          workspaceDirs.length > 1
            ? `across ${workspaceDirs.length} workspace directories`
            : `in the workspace directory`;
      }

      // Perform grep search across all directories
      // 全ディレクトリに対して grep 検索を実行する（ディレクトリごとに逐次 await）
      let rawMatches: GrepMatch[] = [];
      for (const searchDir of searchDirs) {
        const matches = await this.performGrepSearch({
          pattern: this.params.pattern,
          path: searchDir,
          glob: this.params.glob,
          signal,
        });
        // When searching multiple directories, convert relative file paths
        // to absolute paths so results from different directories are
        // unambiguous.
        // 日本語
        // 複数ディレクトリを検索する場合は、相対ファイルパスを絶対パスに変換し、
        // 異なるディレクトリの結果が区別できるようにする。
        if (searchDirs.length > 1) {
          for (const match of matches) {
            if (!path.isAbsolute(match.filePath)) {
              match.filePath = path.resolve(searchDir, match.filePath);
            }
          }
        }
        rawMatches.push(...matches);
      }

      // Deduplicate matches that might appear from overlapping workspace
      // directories (e.g. parent + child both in workspace dirs).
      // 日本語
      // ワークスペースディレクトリが重なっている（例: 親と子の両方が登録されている）場合に
      // 同じマッチが二重に出るので、「ファイルパス:行番号」をキーに重複を除く。
      if (searchDirs.length > 1) {
        const seen = new Set<string>();
        rawMatches = rawMatches.filter((match) => {
          const key = `${match.filePath}:${match.lineNumber}`;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
      }

      const filterDescription = this.params.glob
        ? ` (filter: "${this.params.glob}")`
        : '';

      // Check if we have any matches
      // マッチが 1 件でもあるか確認する
      if (rawMatches.length === 0) {
        const noMatchMsg = `No matches found for pattern "${this.params.pattern}" ${searchLocationDescription}${filterDescription}.`;
        return { llmContent: noMatchMsg, returnDisplay: `No matches found` };
      }

      // 【補足】出力上限: charLimit は設定上のツール出力文字数しきい値、lineLimit は設定上の行数上限と
      // パラメータ limit の小さい方。`??` は左辺が null/undefined のときだけ右辺を使う演算子
      // （limit 未指定なら無限大＝制限なし扱い）。LLM のコンテキストウィンドウを圧迫しないための制限。
      const charLimit = this.config.getTruncateToolOutputThreshold();
      const lineLimit = Math.min(
        this.config.getTruncateToolOutputLines(),
        this.params.limit ?? Number.POSITIVE_INFINITY,
      );

      // Apply line limit if specified
      // 行数上限を適用する
      let truncatedByLineLimit = false;
      let matchesToInclude = rawMatches;
      if (rawMatches.length > lineLimit) {
        matchesToInclude = rawMatches.slice(0, lineLimit);
        truncatedByLineLimit = true;
      }

      const totalMatches = rawMatches.length;
      const matchTerm = totalMatches === 1 ? 'match' : 'matches';

      // Build header
      // ヘッダー（件数・パターン・検索場所）を組み立てる
      const header = `Found ${totalMatches} ${matchTerm} for pattern "${this.params.pattern}" ${searchLocationDescription}${filterDescription}:\n---\n`;

      // Group matches by file
      // マッチをファイルごとにまとめる（各ファイル内は行番号順にソート）
      const matchesByFile = matchesToInclude.reduce(
        (acc, match) => {
          const fileKey = match.filePath;
          if (!acc[fileKey]) {
            acc[fileKey] = [];
          }
          acc[fileKey].push(match);
          acc[fileKey].sort((a, b) => a.lineNumber - b.lineNumber);
          return acc;
        },
        {} as Record<string, GrepMatch[]>,
      );

      // Build grep output
      // grep 出力本文を組み立てる
      // 【補足】appendChunk は文字数上限を超える直前で切って '...' を付け、false を返して
      // ループを止めさせる。visibleMatches には実際に（一部でも）表示されたマッチだけが入り、
      // 後で読み取りキャッシュへの記録対象になる。
      let grepOutput = '';
      const visibleMatches: GrepMatch[] = [];
      let truncatedByCharLimit = false;
      const appendChunk = (chunk: string, match?: GrepMatch): boolean => {
        if (
          Number.isFinite(charLimit) &&
          grepOutput.length + chunk.length > charLimit
        ) {
          grepOutput += chunk.slice(
            0,
            Math.max(charLimit - grepOutput.length, 0),
          );
          grepOutput += '...';
          if (match) visibleMatches.push(match);
          truncatedByCharLimit = true;
          return false;
        }
        grepOutput += chunk;
        if (match) visibleMatches.push(match);
        return true;
      };

      for (const filePath in matchesByFile) {
        if (!appendChunk(`File: ${filePath}\n`)) break;
        let stopRendering = false;
        for (const match of matchesByFile[filePath]) {
          const trimmedLine = match.line.trim();
          if (!appendChunk(`L${match.lineNumber}: ${trimmedLine}\n`, match)) {
            stopRendering = true;
            break;
          }
        }
        if (stopRendering || !appendChunk('---\n')) break;
      }

      // Count how many lines we actually included after character truncation
      // 文字数による切り詰め後に実際に含まれたマッチ行数を数える
      const finalLines = grepOutput
        .split('\n')
        .filter(
          (line) =>
            line.trim() && !line.startsWith('File:') && !line.startsWith('---'),
        );
      const includedLines = finalLines.length;

      // Build result
      // 結果（LLM に渡す本文）を組み立てる
      let llmContent = header + grepOutput;

      // Add truncation notice if needed
      // 必要なら切り詰めの注記（省略した行数）を付ける
      if (truncatedByLineLimit || truncatedByCharLimit) {
        const omittedMatches = totalMatches - includedLines;
        llmContent += ` [${omittedMatches} ${omittedMatches === 1 ? 'line' : 'lines'} truncated] ...`;
      }

      // Build display message
      // UI 表示用の短いメッセージ（returnDisplay）を組み立てる
      let displayMessage = `Found ${totalMatches} ${matchTerm}`;
      if (truncatedByLineLimit || truncatedByCharLimit) {
        displayMessage += ` (truncated)`;
      }

      const resultFilePaths = Array.from(
        new Set(
          visibleMatches
            .map((match) => match.absoluteFilePath)
            .filter((filePath) => filePath !== ''),
        ),
      );
      // 【補足】表示されたマッチを含むファイルを「部分的に読んだ」とファイル読み取りキャッシュに記録する
      // （./grepReadTracking.ts）。後続の編集ツールが「読まずに編集」と判定するのを避ける目的。
      await recordGrepResultFileReads(this.config, resultFilePaths);

      return {
        llmContent: llmContent.trim(),
        returnDisplay: displayMessage,
        resultFilePaths,
        // This render is already bounded, so the scheduler must not measure
        // its own body and report it as the raw size. The pre-reduction size
        // existed only inside the append loop that skipped it, and rebuilding
        // the full render to count it is the allocation the limit avoids;
        // declare it unknown instead (#13652 R2-5).
        // 日本語
        // この出力はすでに上限内に収められているので、スケジューラが本文を測って「生の出力サイズ」と
        // 報告してはならない。削減前のサイズは、それを読み飛ばした追記ループの中にしか存在せず、
        // 数えるために全文を組み立て直すのは、上限が避けようとしているメモリ確保そのものになる。
        // 代わりに「不明（null）」と宣言する（#13652 R2-5）。
        // 【補足】`...(cond ? {...} : {})` は条件付きでプロパティを追加するスプレッド構文の定番パターン。
        ...(truncatedByLineLimit || truncatedByCharLimit
          ? { rawOutputSize: null, truncatedByProducer: true }
          : {}),
      };
    } catch (error) {
      debugLogger.error(`Error during GrepLogic execution: ${error}`);
      const errorMessage = getErrorMessage(error);
      return {
        llmContent: `Error during grep search operation: ${errorMessage}`,
        returnDisplay: `Error: ${errorMessage}`,
        error: {
          message: errorMessage,
          type: ToolErrorType.GREP_EXECUTION_ERROR,
        },
      };
    }
  }

  /**
   * Parses the standard output of grep-like commands (git grep, system grep).
   * Primary formats are null-delimited:
   * - git grep -z -n: filePath\0lineNumber\0lineContent\n
   * - grep --null -n: filePath\0lineNumber:lineContent\n
   * Also accepts legacy colon-delimited output as a fallback.
   * Handles colons within file paths and line content correctly for null-delimited output.
   *
   * 日本語
   * grep 系コマンド（git grep、システム grep）の標準出力を解析する。
   * 主な形式は NUL 区切り:
   * - git grep -z -n: ファイルパス\0行番号\0行内容\n
   * - grep --null -n: ファイルパス\0行番号:行内容\n
   * フォールバックとして旧来のコロン区切り出力も受け付ける。
   * NUL 区切り出力では、ファイルパスや行内容に含まれるコロンも正しく扱える。
   * 【補足】NUL（\0）はファイル名に使えない文字なので、区切りとして曖昧さが無い。
   * @param {string} output The raw stdout string. （生の標準出力文字列）
   * @param {string} basePath The absolute directory the search was run from, for relative paths. （検索を実行した絶対ディレクトリ。相対パス算出に使う）
   * @returns {GrepMatch[]} Array of match objects. （マッチオブジェクトの配列）
   */
  private parseGrepOutput(output: string, basePath: string): GrepMatch[] {
    const results: GrepMatch[] = [];
    if (!output) return results;

    const pushMatch = (
      filePathRaw: string,
      lineNumberStr: string,
      lineContent: string,
    ) => {
      const lineNumber = parseInt(lineNumberStr, 10);

      if (!isNaN(lineNumber)) {
        const absoluteFilePath = path.resolve(basePath, filePathRaw);
        const relativeFilePath = path.relative(basePath, absoluteFilePath);

        results.push({
          filePath: relativeFilePath || path.basename(absoluteFilePath),
          absoluteFilePath,
          lineNumber,
          line: lineContent.replace(/\r$/, ''),
        });
      }
    };

    if (output.includes('\0')) {
      let index = 0;
      while (index < output.length) {
        const pathEnd = output.indexOf('\0', index);
        if (pathEnd === -1) break;

        const nextNewline = output.indexOf('\n', index);
        if (nextNewline !== -1 && nextNewline < pathEnd) {
          debugLogger.debug(
            `Skipping unframed grep output line: ${output.substring(
              index,
              nextNewline,
            )}`,
          );
          index = nextNewline + 1;
          continue;
        }

        const filePathRaw = output.substring(index, pathEnd);
        const afterPath = pathEnd + 1;
        const nextNull = output.indexOf('\0', afterPath);
        let lineEnd = output.indexOf('\n', afterPath);
        if (lineEnd === -1) lineEnd = output.length;

        // 【補足】パスの後、改行より前に 2 つ目の NUL があれば git grep 形式、無ければ grep --null 形式。
        if (nextNull !== -1 && nextNull < lineEnd) {
          // git grep -z -n emits: path\0lineNumber\0lineContent\n
          // git grep -z -n の出力形式: パス\0行番号\0行内容\n
          const lineNumberStr = output.substring(afterPath, nextNull);
          let contentEnd = output.indexOf('\n', nextNull + 1);
          if (contentEnd === -1) contentEnd = output.length;
          const lineContent = output.substring(nextNull + 1, contentEnd);
          pushMatch(filePathRaw, lineNumberStr, lineContent);
          index = contentEnd + 1;
          continue;
        }

        // grep --null -n emits: path\0lineNumber:lineContent\n
        // grep --null -n の出力形式: パス\0行番号:行内容\n
        const rest = output.substring(afterPath, lineEnd);
        const separator = rest.indexOf(':');
        if (separator !== -1) {
          pushMatch(
            filePathRaw,
            rest.substring(0, separator),
            rest.substring(separator + 1),
          );
        } else {
          debugLogger.debug(
            `Skipping malformed grep --null record for ${filePathRaw}`,
          );
        }
        index = lineEnd + 1;
      }
      return results;
    }

    // Legacy/non-current callers may still pass colon-delimited grep output.
    // 旧来の（現在は使われていない）呼び出し元はコロン区切りの grep 出力を渡すことがある。
    const lines = output.split('\n');

    for (const line of lines) {
      if (!line.trim()) continue;

      const normalizedLine = line.replace(/\r$/, '');
      const match = normalizedLine.match(/^(.+?):(\d+):(.*)$/);
      if (!match) continue; // Malformed （形式不正の行は読み飛ばす）

      const [, filePathRaw, lineNumberStr, lineContent] = match;
      pushMatch(filePathRaw, lineNumberStr, lineContent);
    }
    return results;
  }

  /**
   * Gets a description of the grep operation
   *
   * 日本語
   * grep 操作の説明文を返す（UI の確認表示やログに使われる）。
   * @returns A string describing the grep （grep 内容を表す文字列）
   */
  getDescription(): string {
    const displayPath = formatDisplayPath(
      this.params.path || '.',
      this.config.getTargetDir(),
    );
    let description = `'${this.params.pattern}' in ${displayPath}`;
    if (this.params.glob) {
      description += ` (filter: '${this.params.glob}')`;
    }

    return description;
  }

  /**
   * Performs the actual search using the prioritized strategies.
   *
   * 日本語
   * 優先順位付きの戦略で実際の検索を行う。
   * 【補足】戦略 1: git grep → 失敗したら戦略 2: システム grep（git のファイル一覧があれば
   * それに限定、無ければ再帰 grep）→ 失敗/不可なら戦略 3: JavaScript 実装。
   * いずれも大文字小文字を区別しない（ツール説明文の「Case-insensitive by default」に対応）。
   * @param options Search options including pattern, absolute path, and glob filter. （パターン・絶対パス・glob フィルタを含む検索オプション）
   * @returns A promise resolving to an array of match objects. （マッチオブジェクト配列で解決される Promise）
   */
  private async performGrepSearch(options: {
    pattern: string;
    path: string; // Expects absolute path （絶対パスを想定）
    glob?: string;
    signal: AbortSignal;
  }): Promise<GrepMatch[]> {
    const { pattern, path: absolutePath, glob } = options;
    let strategyUsed = 'none';

    try {
      // --- Strategy 1: git grep ---
      // （戦略 1: git grep を使う）
      const isGit = isGitRepository(absolutePath);
      const gitAvailable = isGit && isCommandAvailable('git').available;

      if (gitAvailable) {
        strategyUsed = 'git grep';
        // The pattern goes behind `-e` so that one beginning with a dash is
        // read as the pattern instead of as an option. Passed positionally,
        // `git grep -E '-n'` consumes the `-n` as an option and then fails with
        // `fatal: no pattern given` -- and that failure is swallowed by the
        // fallback below, which has the same flaw with a quieter symptom.
        // 日本語
        // パターンは `-e` の後ろに置く。こうするとハイフンで始まるパターンもオプションではなく
        // パターンとして読まれる。位置引数で渡すと `git grep -E '-n'` は `-n` をオプションとして
        // 消費し、`fatal: no pattern given` で失敗する。しかもその失敗は後段のフォールバックに
        // 握りつぶされ、そのフォールバックにも同じ欠陥があって症状がより目立たない形で出る。
        const gitArgs = [
          // `git grep` refreshes the index, which is what runs a
          // repository-planted `core.fsmonitor` helper; only the `--untracked`
          // below keeps this particular argv from doing so.
          // 日本語
          // `git grep` はインデックスを更新（refresh）し、それがリポジトリに仕込まれた
          // `core.fsmonitor` ヘルパーを起動するきっかけになる。この引数列でそれを防いでいるのは
          // 下の `--untracked` だけである（NO_EXEC_CONFIG は ../utils/gitUtils.ts の防御用 `-c` 設定）。
          ...NO_EXEC_CONFIG,
          'grep',
          '--untracked',
          '-n',
          '-z',
          '-E',
          '--ignore-case',
          '-e',
          pattern,
        ];
        if (glob) {
          gitArgs.push('--', glob);
        }

        try {
          const output = await new Promise<string>((resolve, reject) => {
            const child = spawn('git', gitArgs, {
              cwd: absolutePath,
              windowsHide: true,
            });
            const stdoutChunks: Buffer[] = [];
            const stderrChunks: Buffer[] = [];

            child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
            child.stderr.on('data', (chunk) => stderrChunks.push(chunk));
            child.on('error', (err) =>
              reject(new Error(`Failed to start git grep: ${err.message}`)),
            );
            child.on('close', (code) => {
              const stdoutData = Buffer.concat(stdoutChunks).toString('utf8');
              const stderrData = Buffer.concat(stderrChunks).toString('utf8');
              if (code === 0) resolve(stdoutData);
              else if (code === 1)
                resolve(''); // No matches （終了コード 1 はマッチなし）
              else
                reject(
                  new Error(`git grep exited with code ${code}: ${stderrData}`),
                );
            });
          });
          return this.parseGrepOutput(output, absolutePath);
        } catch (gitError: unknown) {
          debugLogger.debug(
            `GrepLogic: git grep failed: ${getErrorMessage(
              gitError,
            )}. Falling back...`,
          );
        }
      }

      // --- Strategy 2: System grep ---
      // （戦略 2: システムの grep コマンド）
      const { available: grepAvailable } = isCommandAvailable('grep');
      // Extract directory names from exclusion patterns. Both system-grep
      // branches need them: the recursive one as --exclude-dir, the corpus one
      // as a filter, because --exclude-dir is inert against explicit operands.
      // 日本語
      // 除外パターンからディレクトリ名を取り出す。システム grep の両分岐で必要になる:
      // 再帰版では --exclude-dir として、ファイル一覧（corpus）版ではフィルタとして使う。
      // --exclude-dir は明示的なオペランドには効かないため。
      // 【補足】例: "**/node_modules/**" → "node_modules"。"/" や "*" を含むものは
      // ファイルパターンとみなして捨てる。
      const globExcludes = this.fileExclusions.getGlobExcludes();
      const commonExcludes = globExcludes
        .map((pattern) => {
          let dir = pattern;
          if (dir.startsWith('**/')) {
            dir = dir.substring(3);
          }
          if (dir.endsWith('/**')) {
            dir = dir.slice(0, -3);
          } else if (dir.endsWith('/')) {
            dir = dir.slice(0, -1);
          }

          // Only consider patterns that are likely directories. This filters out file patterns.
          // ディレクトリらしいパターンだけを対象にする（ファイルパターンはここで除外される）。
          if (dir && !dir.includes('/') && !dir.includes('*')) {
            return dir;
          }
          return null;
        })
        .filter((dir): dir is string => !!dir);
      // 【補足】上の `(dir): dir is string =>` は型ガード（type predicate）。filter 後の配列型を
      // `(string | null)[]` から `string[]` に絞り込むための TypeScript 固有の書き方。
      const corpus = grepAvailable
        ? await gitAwareFileList(absolutePath, options.signal)
        : null;
      if (corpus) {
        strategyUsed = 'system grep';
        const excludedDirs = new Set(commonExcludes);
        // Strategy 3 hands the same list to globStream as `ignore:`, so drop the
        // same directories here and keep the two fallbacks on one file set. Only
        // path segments count: the last one is the file name.
        // 日本語
        // 戦略 3 は同じ除外リストを globStream の `ignore:` に渡すので、ここでも同じディレクトリを
        // 落とし、2 つのフォールバックの対象ファイル集合を揃える。判定対象はディレクトリ部分の
        // パス要素だけ（最後の要素はファイル名なので除く）。
        const scopedCorpus = corpus.filter(
          (entry) =>
            !entry
              .split('/')
              .slice(0, -1)
              .some((segment) => excludedDirs.has(segment)),
        );
        try {
          return await grepOverFileList(
            scopedCorpus,
            absolutePath,
            pattern,
            glob,
            options.signal,
            (output, basePath) => this.parseGrepOutput(output, basePath),
          );
        } catch (scopedGrepError: unknown) {
          // Recover into the JavaScript strategy, not into the recursive grep
          // below: that one searches the whole tree, which is the scope this
          // corpus exists to keep the fallbacks out of. A cancellation is not a
          // grep failure, so it must not start another search.
          // 日本語
          // 失敗時は下の再帰 grep ではなく JavaScript 戦略へ回復する。再帰 grep はツリー全体を
          // 検索するが、それこそがこのファイル一覧でフォールバックを締め出したい範囲だから。
          // キャンセルは grep の失敗ではないので、別の検索を始めてはならない（例外を再送出する）。
          if (options.signal.aborted) throw scopedGrepError;
          debugLogger.debug(
            `GrepLogic: scoped system grep failed: ${getErrorMessage(
              scopedGrepError,
            )}. Falling back...`,
          );
        }
      } else if (grepAvailable) {
        strategyUsed = 'system grep';
        const grepArgs = ['-r', '-n', '-H', '-E', '--null'];
        commonExcludes.forEach((dir) => grepArgs.push(`--exclude-dir=${dir}`));
        if (glob) {
          grepArgs.push(`--include=${glob}`);
        }
        // Same reason as the `-e` above, but this strategy fails silently
        // rather than loudly: with the pattern passed positionally, grep
        // consumes a leading-dash pattern as an option and promotes the `.`
        // search path to be the pattern, which matches every line of every
        // file. The model is handed the whole tree as if it were the result.
        // 日本語
        // 上の `-e` と同じ理由だが、こちらの戦略は派手に失敗せず静かに誤動作する。パターンを
        // 位置引数で渡すと、grep はハイフン始まりのパターンをオプションとして消費し、検索パス `.`
        // をパターンに格上げしてしまう。`.` は全ファイルの全行にマッチするので、モデル（LLM）には
        // ツリー全体がまるで検索結果であるかのように渡されてしまう。
        grepArgs.push('-e', pattern);
        grepArgs.push('.');

        try {
          const output = await new Promise<string>((resolve, reject) => {
            const child = spawn('grep', grepArgs, {
              cwd: absolutePath,
              windowsHide: true,
            });
            const stdoutChunks: Buffer[] = [];
            const stderrChunks: Buffer[] = [];

            const onData = (chunk: Buffer) => stdoutChunks.push(chunk);
            const onStderr = (chunk: Buffer) => {
              const stderrStr = chunk.toString();
              // Suppress common harmless stderr messages
              // よくある無害な stderr メッセージ（権限なし・ディレクトリ）は捨てる
              if (
                !stderrStr.includes('Permission denied') &&
                !/grep:.*: Is a directory/i.test(stderrStr)
              ) {
                stderrChunks.push(chunk);
              }
            };
            const onError = (err: Error) => {
              cleanup();
              reject(new Error(`Failed to start system grep: ${err.message}`));
            };
            const onClose = (code: number | null) => {
              const stdoutData = Buffer.concat(stdoutChunks).toString('utf8');
              const stderrData = Buffer.concat(stderrChunks)
                .toString('utf8')
                .trim();
              cleanup();
              if (code === 0) resolve(stdoutData);
              else if (code === 1)
                resolve(''); // No matches （マッチなし）
              else {
                if (stderrData)
                  reject(
                    new Error(
                      `System grep exited with code ${code}: ${stderrData}`,
                    ),
                  );
                else resolve(''); // Exit code > 1 but no stderr, likely just suppressed errors （終了コード > 1 だが stderr が空。おそらく抑止した無害なエラーだけ）
              }
            };

            const cleanup = () => {
              child.stdout.removeListener('data', onData);
              child.stderr.removeListener('data', onStderr);
              child.removeListener('error', onError);
              child.removeListener('close', onClose);
              if (child.connected) {
                child.disconnect();
              }
            };

            child.stdout.on('data', onData);
            child.stderr.on('data', onStderr);
            child.on('error', onError);
            child.on('close', onClose);
          });
          return this.parseGrepOutput(output, absolutePath);
        } catch (grepError: unknown) {
          debugLogger.debug(
            `GrepLogic: System grep failed: ${getErrorMessage(
              grepError,
            )}. Falling back...`,
          );
        }
      }

      // --- Strategy 3: Pure JavaScript Fallback ---
      // （戦略 3: 純粋な JavaScript 実装によるフォールバック）
      // 【補足】外部コマンドに頼らないので最も遅いが、どの環境でも動く。git の一覧が取れれば
      // allowedFiles で ignore 設定を考慮した候補ファイルだけに限定する。
      debugLogger.debug(
        'GrepLogic: Falling back to JavaScript grep implementation.',
      );
      strategyUsed = 'javascript fallback';
      const globPattern = glob ? glob : '**/*';
      const ignorePatterns = this.fileExclusions.getGlobExcludes();

      const jsCorpus = await gitAwareFileList(absolutePath, options.signal);
      // Where the filesystem folds case, git reports the index spelling while
      // the walk below reports the on-disk one, and `--others` lists only the
      // first because git treats them as one file — so a case-only rename git
      // missed would drop every match. Where it does not fold, the two are
      // distinct paths and `--others` lists both, so exact comparison is right.
      // 日本語
      // 大文字小文字を区別しないファイルシステム（macOS/Windows）では、git はインデックス上の綴りを、
      // 下の走査はディスク上の綴りを返す。git はそれらを同一ファイルとみなすので `--others` は
      // 片方しか列挙せず、git が気付かなかった大文字小文字だけのリネームがあると全マッチが落ちてしまう。
      // 区別するファイルシステムでは両者は別パスで `--others` も両方列挙するので、完全一致比較が正しい。
      const foldsCase =
        process.platform === 'darwin' || process.platform === 'win32';
      const corpusIdentity = (file: string) => {
        const resolved = path.resolve(absolutePath, file);
        return foldsCase ? resolved.toLowerCase() : resolved;
      };
      const allowedFiles = jsCorpus
        ? new Set(jsCorpus.map(corpusIdentity))
        : null;

      const filesIterator = globStream(globPattern, {
        cwd: absolutePath,
        dot: true,
        ignore: ignorePatterns,
        absolute: true,
        nodir: true,
        signal: options.signal,
      });

      // 【補足】'i' フラグで大文字小文字を区別しない。`for await` は非同期イテレータ（ストリーム）
      // から 1 件ずつ await しながら取り出す構文。
      const regex = new RegExp(pattern, 'i');
      const allMatches: GrepMatch[] = [];

      for await (const filePath of filesIterator) {
        if (allowedFiles && !allowedFiles.has(corpusIdentity(filePath))) {
          continue;
        }
        const fileAbsolutePath = filePath as string;
        try {
          const content = await fsPromises.readFile(fileAbsolutePath, 'utf8');
          const lines = content.split(/\r?\n/);
          lines.forEach((line, index) => {
            if (regex.test(line)) {
              allMatches.push({
                filePath:
                  path.relative(absolutePath, fileAbsolutePath) ||
                  path.basename(fileAbsolutePath),
                absoluteFilePath: fileAbsolutePath,
                lineNumber: index + 1,
                line,
              });
            }
          });
        } catch (readError: unknown) {
          // Ignore errors like permission denied or file gone during read
          // 権限なしや読み取り中のファイル消失などのエラーは無視する（ENOENT 以外はデバッグログのみ）
          if (!isNodeError(readError) || readError.code !== 'ENOENT') {
            debugLogger.debug(
              `GrepLogic: Could not read/process ${fileAbsolutePath}: ${getErrorMessage(
                readError,
              )}`,
            );
          }
        }
      }

      return allMatches;
    } catch (error: unknown) {
      debugLogger.error(
        `GrepLogic: Error in performGrepSearch (Strategy: ${strategyUsed}): ${getErrorMessage(
          error,
        )}`,
      );
      throw error; // Re-throw （再送出し、execute() の catch でエラー結果に変換される）
    }
  }
}

// --- GrepLogic Class ---
// （GrepLogic クラス）

/**
 * Implementation of the Grep tool logic (moved from CLI)
 *
 * 日本語
 * Grep ツールのロジック実装（CLI パッケージから移設されたもの）。
 * 【補足】BaseDeclarativeTool（./tools.ts）を継承した「宣言的ツール」。コンストラクタで
 * ツール名・表示名・LLM 向け説明文・Kind・パラメータの JSON Schema を宣言し、
 * validateToolParamValues() で引数を検証、createInvocation() で実行単位を生成する。
 * 説明文と JSON Schema はそのまま LLM の Tool Calling 定義（function declaration）として送られる。
 */
export class GrepTool extends BaseDeclarativeTool<GrepToolParams, ToolResult> {
  static readonly Name = ToolNames.GREP;

  // 【補足】このツールの出力の最大文字数（20,000 文字）。上位のツール実行基盤が参照する。
  override get maxOutputChars(): number {
    return 20_000;
  }

  constructor(private readonly config: Config) {
    super(
      GrepTool.Name,
      ToolDisplayNames.GREP,
      'A powerful search tool for finding patterns in files\n\n  Usage:\n  - ALWAYS use Grep for search tasks. NEVER invoke `grep` or `rg` as a Bash command. The Grep tool has been optimized for correct permissions and access.\n  - Supports full regex syntax (e.g., "log.*Error", "function\\s+\\w+")\n  - Filter files with glob parameter (e.g., "*.js", "**/*.tsx")\n  - Case-insensitive by default\n',
      Kind.Search,
      {
        properties: {
          pattern: {
            type: 'string',
            description:
              'The regular expression pattern to search for in file contents',
          },
          glob: {
            type: 'string',
            description:
              'Glob pattern to filter files (e.g. "*.js", "*.{ts,tsx}")',
          },
          path: {
            type: 'string',
            description:
              'File or directory to search in. Defaults to current working directory.',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            description:
              'Limit output to first N matching lines. Must be a positive integer. Optional - shows all matches if not specified.',
          },
        },
        required: ['pattern'],
        type: 'object',
      },
    );
  }

  /**
   * Validates the parameters for the tool
   *
   * 日本語
   * ツールのパラメータを検証する。
   * 【補足】limit が正の整数か、pattern が正しい正規表現か、path が解決可能かを確認する。
   * 副作用として params.path をトリム・アンエスケープした値に書き換える点に注意。
   * @param params Parameters to validate （検証するパラメータ）
   * @returns An error message string if invalid, null otherwise （不正ならエラーメッセージ文字列、正しければ null）
   */
  protected override validateToolParamValues(
    params: GrepToolParams,
  ): string | null {
    if (
      params.limit !== undefined &&
      (!Number.isInteger(params.limit) || params.limit <= 0)
    ) {
      return 'limit must be a positive integer';
    }

    // Validate pattern is a valid regex
    // pattern が正しい正規表現か検証する
    try {
      new RegExp(params.pattern);
    } catch (error) {
      return `Invalid regular expression pattern: ${params.pattern}. Error: ${getErrorMessage(error)}`;
    }

    // Only validate path if one is provided
    // path が指定されたときだけ検証する
    if (params.path) {
      params.path = unescapePath(params.path.trim());
      try {
        resolveAndValidatePath(this.config, params.path, {
          allowExternalPaths: true,
        });
      } catch (error) {
        return getErrorMessage(error);
      }
    }

    return null; // Parameters are valid （パラメータは正しい）
  }

  protected createInvocation(
    params: GrepToolParams,
  ): ToolInvocation<GrepToolParams, ToolResult> {
    return new GrepToolInvocation(this.config, params);
  }
}
