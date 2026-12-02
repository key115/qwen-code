/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Grep ツール（ToolNames.GREP）の ripgrep（rg コマンド）版実装。
// - packages/core/src/config/config.ts の createToolRegistry() が起動時に ripgrep の利用可否を調べ、
//   使えるときだけこの RipGrepTool を登録する（使えなければ packages/core/src/tools/grep.ts の実装に退避）。
// - 実際の rg プロセス起動・再試行は packages/core/src/utils/ripgrepUtils.ts の runRipgrep() が担う。
// - 処理の流れ: パス決定 → rg を --json で実行 → 出力行をパース → .qwenignore で除外 → 重複除去 →
//   行数・文字数の上限で切り詰め → モデル向けテキストを組み立て → 結果ファイルを「読み取り済み」として記録。
// - 検索が途中で失敗した場合（incomplete）は「一致なし」と誤解させないよう明示的なメッセージを返す。
import fs from 'node:fs';
import path from 'node:path';
import type { ToolInvocation, ToolResult } from './tools.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import { ToolNames } from './tool-names.js';
import { ToolErrorType } from './tool-error.js';
import {
  resolveAndValidatePath,
  formatDisplayPath,
  resolvePath,
  unescapePath,
} from '../utils/paths.js';
import { getErrorMessage } from '../utils/errors.js';
import type { Config } from '../config/config.js';
import { runRipgrep, type RipgrepRunResult } from '../utils/ripgrepUtils.js';
import { SchemaValidator } from '../utils/schemaValidator.js';
import type { FileFilteringOptions } from '../utils/file-filtering-options.js';
import { DEFAULT_FILE_FILTERING_OPTIONS } from '../utils/file-filtering-options.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import type { PermissionDecision } from '../permissions/types.js';
import {
  getQwenIgnoreFileNames,
  QwenIgnoreParser,
} from '../utils/qwenIgnoreParser.js';
import { recordGrepResultFileReads } from './grepReadTracking.js';
import { logRipgrepRuntimeRecovery } from '../telemetry/loggers.js';
import { RipgrepRuntimeRecoveryEvent } from '../telemetry/types.js';

const debugLogger = createDebugLogger('RIPGREP');
// 【補足】RIPGREP_FIELD_SEPARATOR は制御文字 U+001F（Unit Separator）1 文字。
// --json 以外の形式（`パス<US>行番号<US>内容`）で出力された行を分割するために使う【推測】。
const RIPGREP_FIELD_SEPARATOR = '';
const RIPGREP_INCOMPLETE_NOTICE =
  'Search did not complete: the results above may not include all matches.';

// 【補足】rg --json が 1 行ずつ出力する JSON イベントのうち、"match"（一致）イベントの形。
// ファイル名が UTF-8 として不正な場合、path は text ではなく base64 の bytes で届く。
interface RipgrepJsonMatch {
  type: 'match';
  data: {
    path: { text?: string; bytes?: string };
    lines?: { text?: string };
    line_number: number;
  };
}

// 【補足】パース後の 1 一致行。rawLine はモデルに見せる `パス:行番号:内容` 形式、
// key は重複除去用の `パス:行番号`。
interface RipgrepMatchLine {
  rawLine: string;
  filePath: string;
  key: string;
}

// 【補足】JSON.parse の結果（unknown 型）が RipgrepJsonMatch の形をしているかを確認する型ガード。
// unknown は Java の Object に近いが、型を確認するまでプロパティにアクセスできない点が異なる。
function isRipgrepJsonMatch(value: unknown): value is RipgrepJsonMatch {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as {
    type?: unknown;
    data?: {
      path?: { text?: unknown; bytes?: unknown };
      lines?: { text?: unknown };
      line_number?: unknown;
    };
  };
  return (
    candidate.type === 'match' &&
    (typeof candidate.data?.path?.text === 'string' ||
      typeof candidate.data?.path?.bytes === 'string') &&
    typeof candidate.data?.line_number === 'number'
  );
}

// 【補足】一致イベントからファイルパスを取り出す。text が無ければ base64 の bytes を UTF-8 として復号する。
function getRipgrepJsonPath(match: RipgrepJsonMatch): string | undefined {
  if (match.data.path.text !== undefined) {
    return match.data.path.text;
  }
  if (match.data.path.bytes !== undefined) {
    return Buffer.from(match.data.path.bytes, 'base64').toString('utf8');
  }
  return undefined;
}

/**
 * Per-process cache for AI ignore-file discovery. The same directories show
 * up across many Grep invocations in a typical session — without caching,
 * each invocation pays 2-3 sync syscalls per searchPath. Bounded so a
 * pathologically long session can't grow without limit.
 *
 * `qwenIgnore`: dir → string[] (cached supported ignore-file paths)
 *
 * **Known staleness window:** an ignore file created mid-session will not be
 * picked up until the entry rotates out of the FIFO (256 entries).
 *
 * 日本語
 * AI 用 ignore ファイルの探索結果を保持する、プロセス単位のキャッシュ。典型的なセッションでは同じ
 * ディレクトリが多くの Grep 呼び出しで繰り返し現れる — キャッシュが無いと、呼び出しのたびに検索パスごとに
 * 2〜3 回の同期システムコールが発生する。異常に長いセッションでも無制限に増えないよう、上限を設けている。
 *
 * `qwenIgnore`: ディレクトリ → string[]（見つかった、サポート対象の ignore ファイルのパスをキャッシュ）
 *
 * **既知の古さ（staleness）の期間:** セッション途中で作られた ignore ファイルは、該当エントリが
 * FIFO（256 エントリ）から押し出されるまで反映されない。
 * 【補足】このコメントは直下の interface ではなく、その下の qwenIgnoreCache について説明している。
 * 実際のキーは「ignore ルート + ignore ファイル名一覧」を NUL 文字で連結した文字列で、値は
 * { ignoreFileName, ignoreFilePath } の配列（存在するファイルだけ）。
 */
interface QwenIgnoreFileForRipgrep {
  ignoreFileName: string;
  ignoreFilePath: string;
}

const qwenIgnoreCache = new Map<string, readonly QwenIgnoreFileForRipgrep[]>();
const RIPGREP_CACHE_MAX = 256;
// 【補足】Map は挿入順を保持するので、最初のキーが最も古いエントリになる。上限を超えたら 1 件削除する
// （単純な FIFO。アクセスで順序が変わる LRU ではない）。
function trimCache<K, V>(m: Map<K, V>): void {
  if (m.size <= RIPGREP_CACHE_MAX) return;
  const oldest = m.keys().next().value;
  if (oldest !== undefined) m.delete(oldest as K);
}

// 【補足】rg が出力したパス（相対パスのこともある）を絶対パスに変換する。複数の検索パスがあるときは、
// 実在するファイルが見つかった最初の検索パスを基準にする（見つからなければ先頭の検索パス基準）。
// 同じパスを何度も解決しないよう、呼び出しごとの cache（Map）にメモ化する。
function toAbsoluteResultPath(
  filePath: string,
  searchPaths: string[],
  cache?: Map<string, string>,
): string {
  const cachedPath = cache?.get(filePath);
  if (cachedPath !== undefined) {
    return cachedPath;
  }

  let absolutePath: string;
  if (path.isAbsolute(filePath) || path.win32.isAbsolute(filePath)) {
    absolutePath = filePath;
  } else {
    absolutePath = path.resolve(searchPaths[0], filePath);
    for (const searchPath of searchPaths) {
      const candidate = path.resolve(searchPath, filePath);
      if (fs.existsSync(candidate)) {
        absolutePath = candidate;
        break;
      }
    }
  }

  cache?.set(filePath, absolutePath);
  return absolutePath;
}

function isQwenIgnoreFileName(ignoreFileName: string): boolean {
  return ignoreFileName === '.qwenignore';
}

/**
 * Test-only: clear ripGrep's module-level discovery caches between cases.
 * （テスト専用: テストケース間で ripGrep のモジュールレベルの探索キャッシュをクリアする）
 */
export function _resetRipGrepCachesForTest(): void {
  qwenIgnoreCache.clear();
}

/**
 * Parameters for the GrepTool (Simplified)
 * （GrepTool のパラメータ（簡略版））
 */
export interface RipGrepToolParams {
  /**
   * The regular expression pattern to search for in file contents
   * （ファイル内容から検索する正規表現パターン）
   */
  pattern: string;

  /**
   * The directory to search in (optional, defaults to current directory relative to root)
   * （検索するディレクトリ。省略可で、省略時はルート基準の現在ディレクトリ）
   * 【注意: 実装との差異】実装では省略時はワークスペースの全ディレクトリを検索する。また、
   * ディレクトリだけでなくファイルも指定できる（allowFiles: true）。
   */
  path?: string;

  /**
   * Glob pattern to filter files (e.g. "*.js", "*.{ts,tsx}")
   * （対象ファイルを絞り込む glob パターン（例: "*.js"、"*.{ts,tsx}"））
   */
  glob?: string;

  /**
   * Maximum number of matching lines to return (optional, shows all if not specified)
   * （返す一致行の最大数。省略可で、省略時はすべて表示する）
   * 【補足】実際には設定の getTruncateToolOutputLines() と文字数上限によっても切り詰められる。
   */
  limit?: number;
}

class GrepToolInvocation extends BaseToolInvocation<
  RipGrepToolParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    params: RipGrepToolParams,
  ) {
    super(params);
  }

  /**
   * Returns 'ask' for paths outside the workspace, so that external grep
   * searches require user confirmation.
   *
   * 日本語
   * ワークスペース外のパスに対しては 'ask' を返し、外部への grep 検索にはユーザーの確認を必要とする。
   * 【補足】path 省略時（ワークスペース全体）とワークスペース内のパスは 'allow'（確認なしで実行可）。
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
    if (workspaceContext.isPathWithinWorkspace(resolvedPath)) {
      return 'allow';
    }
    return 'ask';
  }

  // 【補足】signal（AbortSignal）は runRipgrep() に渡され、ユーザーがキャンセルすると rg プロセスが中断される。
  // 例外はすべて catch し、GREP_EXECUTION_ERROR のエラー結果として返す。
  async execute(signal: AbortSignal): Promise<ToolResult> {
    try {
      // Determine which paths to search
      // 検索対象のパスを決める
      const searchPaths: string[] = [];
      let searchDirDisplay: string;

      if (this.params.path) {
        // User specified a path — search only that path
        // パスが指定された — そのパスだけを検索する
        // 【補足】allowExternalPaths: true なのでワークスペース外も許可（権限は getDefaultPermission で 'ask'）。
        const searchDirAbs = resolveAndValidatePath(
          this.config,
          this.params.path,
          { allowFiles: true, allowExternalPaths: true },
        );
        searchPaths.push(searchDirAbs);
        searchDirDisplay = this.params.path;
      } else {
        // No path specified — search all workspace directories
        // パスの指定なし — ワークスペースのすべてのディレクトリを検索する
        const workspaceDirs = this.config
          .getWorkspaceContext()
          .getDirectories();
        searchPaths.push(...workspaceDirs);
        searchDirDisplay = '.';
      }

      // Get raw ripgrep output
      // ripgrep の生の出力を取得する
      const searchResult = await this.performRipgrepSearch({
        pattern: this.params.pattern,
        paths: searchPaths,
        glob: this.params.glob,
        signal,
      });
      const rawOutput = searchResult.stdout;

      // Build search description
      // 検索範囲の説明文を組み立てる
      const searchLocationDescription = this.params.path
        ? `in path "${searchDirDisplay}"`
        : searchPaths.length > 1
          ? `across ${searchPaths.length} workspace directories`
          : `in the workspace directory`;

      const filterDescription = this.params.glob
        ? ` (filter: "${this.params.glob}")`
        : '';

      // Check if we have any matches
      // 一致があるかを確認する
      // 【補足】出力が空でも incomplete（rg が途中で失敗）なら「一致なし」とは言わず、未完了メッセージを返す。
      if (!rawOutput.trim()) {
        if (searchResult.incomplete) {
          const incompleteMsg = this.buildIncompleteSearchMessage(
            searchLocationDescription,
            filterDescription,
            searchResult.error,
          );
          return {
            llmContent: incompleteMsg,
            returnDisplay: 'Error: Search incomplete',
          };
        }
        const noMatchMsg = `No matches found for pattern "${this.params.pattern}" ${searchLocationDescription}${filterDescription}.`;
        return { llmContent: noMatchMsg, returnDisplay: `No matches found` };
      }

      // 【補足】rg の出力を 1 行ずつ RipgrepMatchLine に変換する。flatMap で「不要な行は空配列」を返して捨てる。
      // - `{` で始まる行: --json の出力。"match" イベント以外（begin/end/summary 等）は捨てる。
      // - 区切り文字を含まない行: `パス:行番号:内容` 形式とみなし、最初の 2 つのコロンで分割する。
      // - 区切り文字で 3 分割できる行: `パス<US>行番号<US>内容` 形式。
      const resolvedPathCache = new Map<string, string>();
      let allLines = rawOutput
        .split('\n')
        .filter((line) => line.trim())
        .flatMap((line): RipgrepMatchLine[] => {
          if (line.startsWith('{')) {
            if (!line.startsWith('{"type":"match"')) return [];
            try {
              const parsed = JSON.parse(line) as unknown;
              if (!isRipgrepJsonMatch(parsed)) return [];
              const filePath = getRipgrepJsonPath(parsed);
              if (filePath === undefined) return [];
              const lineNumber = String(parsed.data.line_number);
              const content = parsed.data.lines?.text ?? '';
              return [
                {
                  rawLine: `${filePath}:${lineNumber}:${content.replace(/\r?\n$/, '')}`,
                  filePath,
                  key: `${filePath}:${lineNumber}`,
                },
              ];
            } catch {
              return [];
            }
          }

          const fields = line.split(RIPGREP_FIELD_SEPARATOR);
          if (fields.length === 1) {
            const firstColon = line.indexOf(':');
            const secondColon =
              firstColon === -1 ? -1 : line.indexOf(':', firstColon + 1);
            if (firstColon === -1 || secondColon === -1) return [];
            const filePath = line.substring(0, firstColon);
            const lineNumber = line.substring(firstColon + 1, secondColon);
            if (!/^[0-9]+$/.test(lineNumber)) return [];
            return [
              {
                rawLine: line,
                filePath,
                key: `${filePath}:${lineNumber}`,
              },
            ];
          }
          if (fields.length !== 3) return [];
          const [filePath, lineNumber, content] = fields;
          return [
            {
              rawLine: `${filePath}:${lineNumber}:${content}`,
              filePath,
              key: `${filePath}:${lineNumber}`,
            },
          ];
        });

      // 【補足】rg には --ignore-file で .qwenignore 等を渡しているが、ignore ファイルのパターンの基準が
      // ignore ファイルの場所と一致しない場合があるため、ここで QwenIgnoreParser による後段フィルターも行う【推測】。
      const filteringOptions = this.getFileFilteringOptions();
      if (filteringOptions.respectQwenIgnore) {
        allLines = this.filterQwenIgnoredMatches(
          allLines,
          searchPaths,
          resolvedPathCache,
          filteringOptions.customIgnoreFiles,
        );
      }

      // Deduplicate lines from potentially overlapping workspace directories.
      // ripgrep reports the same file twice when given paths like /a and /a/sub.
      // 重なり合う可能性のあるワークスペースディレクトリからの重複行を取り除く。
      // ripgrep は /a と /a/sub のようなパスを渡されると、同じファイルを 2 回報告する。
      if (searchPaths.length > 1) {
        const seen = new Set<string>();
        allLines = allLines.filter((line) => {
          if (seen.has(line.key)) return false;
          seen.add(line.key);
          return true;
        });
      }

      const totalMatches = allLines.length;
      if (totalMatches === 0) {
        if (searchResult.incomplete) {
          const incompleteMsg = this.buildIncompleteSearchMessage(
            searchLocationDescription,
            filterDescription,
            searchResult.error,
          );
          return {
            llmContent: incompleteMsg,
            returnDisplay: 'Error: Search incomplete',
          };
        }
        const noMatchMsg = `No matches found for pattern "${this.params.pattern}" ${searchLocationDescription}${filterDescription}.`;
        return { llmContent: noMatchMsg, returnDisplay: `No matches found` };
      }
      const matchTerm = totalMatches === 1 ? 'match' : 'matches';

      // Build header early to calculate available space
      // 使える文字数を計算するため、先にヘッダーを組み立てる
      // 【注意: 実装との差異】実際には下の文字数計算にヘッダーの長さは含まれていない。
      const header = `Found ${totalMatches} ${matchTerm} for pattern "${this.params.pattern}" ${searchLocationDescription}${filterDescription}:\n---\n`;

      const charLimit = this.config.getTruncateToolOutputThreshold();
      const lineLimit = Math.min(
        this.config.getTruncateToolOutputLines(),
        this.params.limit ?? Number.POSITIVE_INFINITY,
      );

      // Apply line limit first (if specified)
      // まず行数の上限を適用する（指定されていれば）
      // 【補足】lineLimit は設定の行数上限と params.limit の小さい方。
      let truncatedByLineLimit = false;
      let linesToInclude = allLines;
      if (allLines.length > lineLimit) {
        linesToInclude = allLines.slice(0, lineLimit);
        truncatedByLineLimit = true;
      }

      // Build output and track how many lines we include, respecting character limit
      // 文字数の上限を守りながら出力を組み立て、含めた行数を記録する
      // 【補足】上限を超える行は残り文字数（最低 10 文字）で途中まで切って `...` を付け、そこで打ち切る。
      // charLimit が無限大（上限なし）なら全行をそのまま連結する。
      let grepOutput = '';
      let truncatedByCharLimit = false;
      let includedLines = 0;
      const visibleLines: RipgrepMatchLine[] = [];
      if (Number.isFinite(charLimit)) {
        const parts: string[] = [];
        let currentLength = 0;

        for (const line of linesToInclude) {
          const sep = includedLines > 0 ? 1 : 0;
          const projectedLength = currentLength + line.rawLine.length + sep;
          if (projectedLength <= charLimit) {
            parts.push(line.rawLine);
            visibleLines.push(line);
            includedLines++;
            currentLength = projectedLength;
          } else {
            const remaining = Math.max(charLimit - currentLength - sep, 10);
            const partialLine = line.rawLine.slice(0, remaining);
            parts.push(partialLine + '...');
            visibleLines.push(line);
            truncatedByCharLimit = true;
            break;
          }
        }

        grepOutput = parts.join('\n');
      } else {
        grepOutput = linesToInclude.map((line) => line.rawLine).join('\n');
        visibleLines.push(...linesToInclude);
        includedLines = linesToInclude.length;
      }

      // Build result
      // 結果を組み立てる
      let llmContent = header + grepOutput;

      // Add truncation notice if needed
      // 必要なら切り詰めの通知を追加する
      if (truncatedByLineLimit || truncatedByCharLimit) {
        const omittedMatches = totalMatches - includedLines;
        llmContent += `\n---\n[${omittedMatches} ${omittedMatches === 1 ? 'line' : 'lines'} truncated] ...`;
      }

      if (searchResult.incomplete) {
        llmContent += `\n---\n[${RIPGREP_INCOMPLETE_NOTICE}]`;
      }

      // Build display message (show real count, not truncated)
      // UI 表示用のメッセージを組み立てる（切り詰め後ではなく実際の件数を表示する）
      let displayMessage = `Found ${totalMatches} ${matchTerm}`;
      const displayTags: string[] = [];
      if (truncatedByLineLimit || truncatedByCharLimit) {
        displayTags.push('truncated');
      }
      if (searchResult.incomplete) {
        displayTags.push('incomplete');
      }
      if (displayTags.length > 0) {
        displayMessage += ` (${displayTags.join(', ')})`;
      }

      const resultFilePaths = Array.from(
        new Set(
          visibleLines.map((line) =>
            toAbsoluteResultPath(line.filePath, searchPaths, resolvedPathCache),
          ),
        ),
      );
      // 【補足】モデルに見せた一致行のファイルを、ファイル読み取りキャッシュに「部分読み取り」として記録する
      // （packages/core/src/tools/grepReadTracking.ts）。後続の read_file/edit の判定に使われる【推測】。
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
        // この出力は既に上限内に収められているので、スケジューラーが自分で本文を測って生のサイズとして
        // 報告してはならない。削減前のサイズは、それを読み飛ばした追加ループの中にしか存在せず、数えるために
        // 全体を描画し直すのは、まさに上限が避けようとしている割り当て（メモリ確保）である。
        // 代わりに「不明」と宣言する（#13652 R2-5）。
        ...(truncatedByLineLimit || truncatedByCharLimit
          ? { rawOutputSize: null, truncatedByProducer: true }
          : {}),
      };
    } catch (error) {
      debugLogger.error('Error during ripgrep search operation:', error);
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

  // 【補足】各一致行のファイルについて、それが属するワークスペースディレクトリを ignore ルートとして
  // QwenIgnoreParser を作り（ルートごとに 1 回だけ）、無視対象のファイルの行を除外する。
  // どのワークスペースにも属さない（外部パスの）ファイルは除外しない。
  private filterQwenIgnoredMatches(
    lines: RipgrepMatchLine[],
    searchPaths: string[],
    resolvedPathCache: Map<string, string>,
    customIgnoreFiles?: string[],
  ): RipgrepMatchLine[] {
    const parsers = new Map<string, QwenIgnoreParser>();

    return lines.filter((line) => {
      const absolutePath = toAbsoluteResultPath(
        line.filePath,
        searchPaths,
        resolvedPathCache,
      );
      const ignoreRoot = this.getIgnoreRootForSearchPath(absolutePath);
      if (ignoreRoot === undefined) {
        return true;
      }
      let parser = parsers.get(ignoreRoot);
      if (parser === undefined) {
        parser = new QwenIgnoreParser(ignoreRoot, customIgnoreFiles);
        parsers.set(ignoreRoot, parser);
      }

      return !parser.isIgnored(absolutePath);
    });
  }

  private async performRipgrepSearch(options: {
    pattern: string;
    paths: string[]; // Can be files or directories （ファイルでもディレクトリでもよい）
    glob?: string;
    signal: AbortSignal;
  }): Promise<RipgrepRunResult> {
    const { pattern, paths, glob } = options;
    // 【補足】rg の引数: JSON 出力、エラーメッセージ抑制、パス区切りを `/` に統一、大文字小文字を区別しない、
    // --regexp でパターンを渡す（パターンが `-` で始まってもオプションと誤解されないようにするため）。

    const rgArgs: string[] = [
      '--json',
      '--no-messages',
      '--path-separator',
      '/',
      '--ignore-case',
      '--regexp',
      pattern,
    ];

    // Add file exclusions from .gitignore and AI-specific ignore files
    // .gitignore と AI 用の ignore ファイルによるファイル除外を追加する
    // 【補足】rg は既定で .gitignore を尊重するので、尊重しない設定のときだけ --no-ignore-vcs を付ける。
    const filteringOptions = this.getFileFilteringOptions();
    if (!filteringOptions.respectGitIgnore) {
      rgArgs.push('--no-ignore-vcs');
    }

    if (filteringOptions.respectQwenIgnore) {
      // Load ignore files from each workspace directory, not just the primary one.
      // 主ディレクトリだけでなく、各ワークスペースディレクトリから ignore ファイルを読み込む。
      const seenIgnoreFiles = new Set<string>();
      // Pass .qwenignore last so custom ignore negations cannot override it.
      // .qwenignore は最後に渡し、カスタム ignore ファイルの否定パターン（`!pattern`）で上書きされないようにする。
      // 【補足】rg では後に指定した ignore ファイルのルールが優先されるため。
      const nonQwenIgnorePaths: string[] = [];
      const qwenIgnorePathsForRipgrep: string[] = [];
      const ignoreFileNames = getQwenIgnoreFileNames(
        filteringOptions.customIgnoreFiles,
      );
      for (const searchPath of paths) {
        const ignoreRoot = this.getIgnoreRootForSearchPath(searchPath);
        if (ignoreRoot === undefined) {
          continue;
        }
        const cacheKey = [ignoreRoot, ...ignoreFileNames].join('\0');
        let qwenIgnoreFiles = qwenIgnoreCache.get(cacheKey);
        if (qwenIgnoreFiles === undefined) {
          qwenIgnoreFiles = ignoreFileNames
            .map((ignoreFileName) => ({
              ignoreFileName,
              ignoreFilePath: path.join(ignoreRoot, ignoreFileName),
            }))
            .filter(({ ignoreFilePath }) => fs.existsSync(ignoreFilePath));
          qwenIgnoreCache.set(cacheKey, qwenIgnoreFiles);
          trimCache(qwenIgnoreCache);
        }
        for (const { ignoreFileName, ignoreFilePath } of qwenIgnoreFiles) {
          if (!seenIgnoreFiles.has(ignoreFilePath)) {
            if (isQwenIgnoreFileName(ignoreFileName)) {
              qwenIgnorePathsForRipgrep.push(ignoreFilePath);
            } else {
              nonQwenIgnorePaths.push(ignoreFilePath);
            }
            seenIgnoreFiles.add(ignoreFilePath);
          }
        }
      }
      for (const qwenIgnorePath of [
        ...nonQwenIgnorePaths,
        ...qwenIgnorePathsForRipgrep,
      ]) {
        rgArgs.push('--ignore-file', qwenIgnorePath);
      }
    }

    // Add glob pattern if provided
    // glob パターンが指定されていれば追加する
    if (glob) {
      rgArgs.push('--glob', glob);
    }

    rgArgs.push('--threads', '4');
    // Pass all search paths to ripgrep (it supports multiple paths natively)
    // すべての検索パスを ripgrep に渡す（ripgrep は複数パスをネイティブにサポートしている）
    rgArgs.push(...paths);

    const result = await runRipgrep(
      rgArgs,
      options.signal,
      this.config.getUseBuiltinRipgrep(),
    );
    this.logRipgrepRuntimeRecovery(result);
    // 【補足】エラーがあっても一部の出力が得られていれば例外にせず結果を返す（incomplete として扱われる）。
    if (result.error && !result.stdout.trim()) {
      throw result.error;
    }

    return result;
  }

  private buildIncompleteSearchMessage(
    searchLocationDescription: string,
    filterDescription: string,
    error?: Error,
  ): string {
    // Keep the instruction explicit: an incomplete scan with zero valid matches
    // is unknown coverage, not negative proof that no matches exist.
    // 指示は明示的にしておく: 有効な一致が 0 件の未完了の走査は「範囲が不明」なのであって、
    // 一致が存在しないことの証明ではない。
    const errorDetail = error ? ` Error: ${getErrorMessage(error)}` : '';
    return `Search did not complete for pattern "${this.params.pattern}" ${searchLocationDescription}${filterDescription}. No valid matches were returned; do not treat this as no matches.${errorDetail}`;
  }

  // 【補足】ripgrep 実行時の障害と復旧（再試行）が起きた場合だけ、テレメトリにイベントを送る。
  private logRipgrepRuntimeRecovery(result: RipgrepRunResult): void {
    const { recovery } = result;
    if (recovery === undefined) {
      return;
    }
    if (recovery.failureKind === undefined) {
      return;
    }
    if (!recovery.retryTriggered && !result.incomplete && !result.error) {
      return;
    }

    // Only bounded recovery metadata is emitted here; pattern, paths, stdout,
    // stderr, and raw error text stay out of telemetry.
    // ここで送るのは範囲の限られた復旧メタデータだけで、パターン、パス、stdout、stderr、
    // 生のエラーテキストはテレメトリに含めない。
    // 【補足】`ConstructorParameters<typeof X>[0]` はクラス X のコンストラクタ第 1 引数の型を取り出すユーティリティ型。
    const eventParams: ConstructorParameters<
      typeof RipgrepRuntimeRecoveryEvent
    >[0] = {
      selection_mode: recovery.selectionMode,
      retry_triggered: recovery.retryTriggered,
      failure_kind: recovery.failureKind,
    };
    if (recovery.retrySucceeded !== undefined) {
      eventParams.retry_succeeded = recovery.retrySucceeded;
    }

    logRipgrepRuntimeRecovery(
      this.config,
      new RipgrepRuntimeRecoveryEvent(eventParams),
    );
  }

  // 【補足】searchPath を含むワークスペースディレクトリ（最初に見つかったもの）を返す。
  // path.relative の結果が `..` で始まらず絶対パスでもなければ「内側」と判定する。どれにも属さなければ undefined。
  private getIgnoreRootForSearchPath(searchPath: string): string | undefined {
    const resolvedSearchPath = path.resolve(searchPath);
    for (const workspaceDir of this.config
      .getWorkspaceContext()
      .getDirectories()) {
      const resolvedWorkspaceDir = path.resolve(workspaceDir);
      const relative = path.relative(resolvedWorkspaceDir, resolvedSearchPath);
      if (
        relative === '' ||
        (relative !== '..' &&
          !relative.startsWith(`..${path.sep}`) &&
          !path.isAbsolute(relative))
      ) {
        return resolvedWorkspaceDir;
      }
    }
    return undefined;
  }

  // 【補足】設定のファイルフィルタリングオプションを取得し、未設定の項目は既定値で補う（`??` は null/undefined のときだけ右辺）。
  private getFileFilteringOptions(): FileFilteringOptions {
    const options = this.config.getFileFilteringOptions?.();
    return {
      respectGitIgnore:
        options?.respectGitIgnore ??
        DEFAULT_FILE_FILTERING_OPTIONS.respectGitIgnore,
      respectQwenIgnore:
        options?.respectQwenIgnore ??
        DEFAULT_FILE_FILTERING_OPTIONS.respectQwenIgnore,
      customIgnoreFiles:
        options?.customIgnoreFiles ??
        DEFAULT_FILE_FILTERING_OPTIONS.customIgnoreFiles,
    };
  }

  /**
   * Gets a description of the grep operation
   * （grep 操作の説明文を返す。UI のツール呼び出し表示などに使われる）
   * @returns A string describing the grep （grep の内容を表す文字列）
   */
  getDescription(): string {
    let description = `'${this.params.pattern}'`;
    if (this.params.path) {
      const displayPath = formatDisplayPath(
        this.params.path,
        this.config.getTargetDir(),
      );
      description += ` in ${displayPath}`;
    }
    if (this.params.glob) {
      description += ` (filter: '${this.params.glob}')`;
    }

    return description;
  }
}

/**
 * Implementation of the Grep tool logic
 * （Grep ツールのロジックの実装）
 */
export class RipGrepTool extends BaseDeclarativeTool<
  RipGrepToolParams,
  ToolResult
> {
  static readonly Name = ToolNames.GREP;

  // 【補足】このツールの出力の最大文字数（getter のオーバーライド）。スケジューラー側の出力制限に使われる【推測】。
  override get maxOutputChars(): number {
    return 20_000;
  }

  constructor(private readonly config: Config) {
    super(
      RipGrepTool.Name,
      'Grep',
      'A powerful search tool built on ripgrep\n\n  Usage:\n  - ALWAYS use Grep for search tasks. NEVER invoke `grep` or `rg` as a Bash command. The Grep tool has been optimized for correct permissions and access.\n  - Supports full regex syntax (e.g., "log.*Error", "function\\s+\\w+")\n  - Filter files with glob parameter (e.g., "*.js", "**/*.tsx")\n  - Pattern syntax: Uses ripgrep (not grep) - special regex characters need escaping (use `interface\\{\\}` to find `interface{}` in Go code)\n',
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
              'Glob pattern to filter files (e.g. "*.js", "*.{ts,tsx}") - maps to rg --glob',
          },
          path: {
            type: 'string',
            description:
              'File or directory to search in (rg PATH). Defaults to current working directory.',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            description:
              'Limit output to first N lines/entries. Must be a positive integer. Optional - shows all matches if not specified.',
          },
        },
        required: ['pattern'],
        type: 'object',
      },
    );
  }

  /**
   * Validates the parameters for the tool
   * （ツールのパラメータを検証する）
   * @param params Parameters to validate （検証するパラメータ）
   * @returns An error message string if invalid, null otherwise （不正ならエラーメッセージ、正しければ null）
   * 【補足】注意: params.path をエスケープ解除・trim した値で書き換える副作用がある。
   */
  protected override validateToolParamValues(
    params: RipGrepToolParams,
  ): string | null {
    const errors = SchemaValidator.validate(
      this.schema.parametersJsonSchema,
      params,
    );
    if (errors) {
      return errors;
    }

    if (
      params.limit !== undefined &&
      (!Number.isInteger(params.limit) || params.limit <= 0)
    ) {
      return 'limit must be a positive integer';
    }

    // Only validate path if one is provided
    // パスが指定されたときだけ検証する
    if (params.path) {
      params.path = unescapePath(params.path.trim());
      try {
        resolveAndValidatePath(this.config, params.path, {
          allowFiles: true,
          allowExternalPaths: true,
        });
      } catch (error) {
        return getErrorMessage(error);
      }
    }

    return null; // Parameters are valid （パラメータは正しい）
  }

  protected createInvocation(
    params: RipGrepToolParams,
  ): ToolInvocation<RipGrepToolParams, ToolResult> {
    return new GrepToolInvocation(this.config, params);
  }
}
