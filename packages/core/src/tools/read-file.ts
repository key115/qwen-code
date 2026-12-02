/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import fs from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { makeRelative, shortenPath, unescapePath } from '../utils/paths.js';
import type {
  ToolInvocation,
  ToolLocation,
  ToolResult,
  ToolResultDisplay,
} from './tools.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import { ToolNames, ToolDisplayNames } from './tool-names.js';
import { getCurrentToolCallSource } from '../code-mode/tool-call-runtime.js';
import type { ReadFileMediaLimits } from '../utils/inline-media.js';
import { ToolErrorType } from './tool-error.js';

import type { PartListUnion, FunctionDeclaration } from '@google/genai';
import type { PermissionDecision } from '../permissions/types.js';
import {
  processSingleFileContent,
  getFileReadErrorResult,
  getSpecificMimeType,
  isCacheableReadResult,
  type PDFVisionBridgeCandidate,
  type ProcessedFileReadResult,
} from '../utils/fileUtils.js';
import {
  FileReadOpenError,
  type FileReadSource,
} from '../utils/file-read-source.js';
import { parsePDFPageRange, PDF_MAX_PAGES_PER_READ } from '../utils/pdf.js';
import type { Config } from '../config/config.js';
import type { InputModalities } from '../core/contentGenerator.js';
import { FileOperation } from '../telemetry/metrics.js';
import { getProgrammingLanguage } from '../telemetry/telemetry-utils.js';
import { logFileOperation } from '../telemetry/loggers.js';
import { FileOperationEvent } from '../telemetry/types.js';
import { isAnyAutoMemPath } from '../memory/paths.js';
import { memoryFreshnessNote } from '../memory/memoryAge.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { getFileReadDefaultPermission } from './file-read-permission.js';
import {
  formatVisionBridgeNotice,
  runVisionBridge,
  shouldRunVisionBridge,
  type VisionBridgeNoticeDisplay,
  type VisionBridgePdfSourceContext,
} from '../services/visionBridge/vision-bridge-service.js';
import {
  hasImageParts,
  normalizeParts,
  splitImageParts,
} from '../services/visionBridge/image-part-utils.js';

// 【補足】このファイルの役割:
// - LLM 向けの「read_file」ツール（ReadFileTool / ReadFileToolInvocation）を定義する。
//   テキスト（行範囲指定）、画像、音声/動画、PDF（ページ範囲指定）、Jupyter ノートブックを読み込める。
// - 実際の読み込み・形式判定は packages/core/src/utils/fileUtils.ts の processSingleFileContent() が行う。
// - 読み取り結果をセッションの FileReadCache（services/fileReadCache.ts）に記録する。これは
//   (1) 同じ内容の再読み込みに「変化なし」のプレースホルダーを返す高速経路（トークン節約）と、
//   (2) Edit/WriteFile の事前読み取り強制（priorReadEnforcement.ts）の両方に使われる。
// - 画像を扱えないモデル向けに、PDF ページ画像を別のビジョンモデルで文字起こしする
//   「vision bridge」（services/visionBridge/）との連携も持つ。
// - ReadFileTool は packages/core/src/config/config.ts のツール登録で生成される。
const debugLogger = createDebugLogger('READ_FILE_CACHE');

/**
 * Parameters for the ReadFile tool
 * （ReadFile ツールのパラメータ）
 * 【補足】`number | null` としているのは、モデルが「未指定」の意味で null を送ってくることがあるため。
 * validateToolParamValues() で null は undefined に正規化される。
 */
export interface ReadFileToolParams {
  /**
   * The absolute path to the file to read
   * （読み込むファイルの絶対パス）
   */
  file_path: string;

  /**
   * The line number to start reading from (optional)
   * （読み込みを開始する行番号。省略可。【補足】0 始まり）
   */
  offset?: number | null;

  /**
   * The number of lines to read (optional)
   * （読み込む行数。省略可）
   */
  limit?: number | null;

  /**
   * For PDF files, the page range to extract as text (e.g. "1-5", "3", "10-20").
   * Pages are 1-indexed. Open-ended ranges like "3-" are not supported.
   *
   * 日本語
   * PDF ファイルの場合、テキストとして抽出するページ範囲（例: "1-5", "3", "10-20"）。
   * ページは 1 始まり。"3-" のような終端の無い範囲はサポートしない。
   */
  pages?: string | null;
}

class ReadFileToolInvocation extends BaseToolInvocation<
  ReadFileToolParams,
  ToolResult
> {
  // 【補足】今回の読み取りでキャッシュに記録した stat。後でエラーになった場合にそのエントリを無効化するために保持する。
  private recordedStats: Stats | undefined;

  constructor(
    private config: Config,
    params: ReadFileToolParams,
    private readonly mediaLimits?: ReadFileMediaLimits,
  ) {
    super(params);
  }

  getDescription(): string {
    const relativePath = makeRelative(
      this.params.file_path,
      this.config.getTargetDir(),
    );
    const shortPath = shortenPath(relativePath);

    if (this.params.pages) {
      return `${shortPath} (pages ${this.params.pages})`;
    }

    const offset = this.params.offset ?? undefined;
    const limit = this.params.limit ?? undefined;
    if (offset !== undefined && limit !== undefined) {
      return `${shortPath} (lines ${offset + 1}-${offset + limit})`;
    } else if (offset !== undefined) {
      return `${shortPath} (from line ${offset + 1})`;
    } else if (limit !== undefined) {
      return `${shortPath} (first ${limit} lines)`;
    }

    return shortPath;
  }

  override toolLocations(): ToolLocation[] {
    return [
      { path: this.params.file_path, line: this.params.offset ?? undefined },
    ];
  }

  /**
   * Returns 'ask' for paths outside the workspace/temp/userSkills directories,
   * so that external file reads require user confirmation.
   *
   * 日本語
   * ワークスペース / 一時ディレクトリ / ユーザースキルディレクトリの外のパスには 'ask' を返し、
   * 外部ファイルの読み取りにユーザー確認を求める。
   * 【補足】textFileIo（ファイル I/O を外部クライアントへ委譲する構成【推測】）が有効な場合は常に 'ask'。
   */
  override getDefaultPermission(): Promise<PermissionDecision> {
    if (this.config.getFileSystemService().textFileIo)
      return Promise.resolve('ask');
    return Promise.resolve(
      getFileReadDefaultPermission(this.config, this.params.file_path),
    );
  }

  // 【補足】実行の入口。
  // - cacheGeneration: キャッシュが全消去（clear）されるたびに増える世代番号。読み取り中に clear された場合、
  //   古い世代の結果をキャッシュに記録しないために開始時点の値を控えておく。
  // - fileSystem.withReadFile がある構成では、ファイル記述子などの読み取り元（source）を確保したうえで
  //   executeContent() を実行する。開けなかった場合は FileReadOpenError を通常のエラー結果に変換する。
  async execute(signal: AbortSignal): Promise<ToolResult> {
    signal.throwIfAborted();
    this.recordedStats = undefined;
    const cacheGeneration = this.config.getFileReadCache().getClearGeneration();
    const fileSystem = this.config.getFileSystemService();
    if (!fileSystem.withReadFile)
      return this.executeContent(signal, cacheGeneration);
    try {
      const result = await fileSystem.withReadFile(
        {
          path: path.resolve(this.params.file_path),
          mediaDelivery: this.config.isOmniEnabled?.() ? 'omni' : 'inline',
          signal,
        },
        (source) => this.executeContent(signal, cacheGeneration, source),
      );
      signal.throwIfAborted();
      return result;
    } catch (error) {
      if (
        !this.config.getFileReadCacheDisabled() &&
        this.recordedStats &&
        this.config.getFileReadCache().getClearGeneration() === cacheGeneration
      ) {
        this.config.getFileReadCache().invalidate(this.recordedStats);
      }
      signal.throwIfAborted();
      if (!(error instanceof FileReadOpenError)) throw error;
      const result = getFileReadErrorResult(
        error.cause,
        this.params.file_path,
        this.config.getTargetDir(),
      );
      return {
        llmContent: result.llmContent,
        returnDisplay: this.toToolResultDisplay(result, 'Error reading file'),
        error: { message: result.error, type: result.errorType },
      };
    }
  }

  private async executeContent(
    signal: AbortSignal,
    cacheGeneration: number,
    source?: FileReadSource,
  ): Promise<ToolResult> {
    signal.throwIfAborted();
    const absPath = path.resolve(this.params.file_path);
    const contentPath = source?.kind === 'path' ? source.path : absPath;
    const projectRoot = this.config.getTargetDir();
    // Auto-memory files (AGENTS.md and friends under the auto-memory
    // root) get a per-read freshness `<system-reminder>` prepended in
    // the slow path — the signal that tells the model to treat the
    // contents as a point-in-time snapshot. Returning the
    // file_unchanged placeholder would skip that prepend, silently
    // dropping the staleness warning for the rest of the session.
    // These files are small; re-emit them on every read.
    //
    // 日本語
    // 自動メモリファイル（自動メモリのルート配下の AGENTS.md など）は、低速経路で読み取りごとに鮮度を示す
    // `<system-reminder>` が先頭に付く — これはモデルに内容をある時点のスナップショットとして扱わせる合図である。
    // file_unchanged プレースホルダーを返すとこの付加が飛ばされ、セッションの残りで古さの警告が黙って
    // 失われる。これらのファイルは小さいので、毎回の読み取りで出し直す。
    const isAutoMem =
      !this.config.getFileSystemService().textFileIo &&
      isAnyAutoMemPath(
        absPath,
        projectRoot,
        this.config.getProjectMemoryOwner?.(),
      );
    // The cache can be disabled at the Config level (escape hatch for
    // sessions where the "model has already seen the prior tool result"
    // assumption breaks down — e.g. after context compaction or
    // transcript transformation). When disabled we bypass both the
    // fast-path lookup and the post-read record so behaviour matches
    // the pre-cache implementation byte-for-byte.
    //
    // Auto-memory files are *recorded* in the cache (so prior-read
    // enforcement on Edit / WriteFile recognises them as read) but
    // never serve the file_unchanged placeholder — those files own a
    // per-read freshness `<system-reminder>` that must be re-emitted
    // on every read.
    //
    // 日本語
    // キャッシュは Config レベルで無効化できる（「モデルは以前のツール結果を既に見ている」という前提が
    // 崩れるセッション — 例えばコンテキスト圧縮やトランスクリプト変換の後 — のための避難口）。無効時は
    // 高速経路の参照と読み取り後の記録の両方をバイパスし、キャッシュ導入前の実装とバイト単位で同じ挙動にする。
    //
    // 自動メモリファイルはキャッシュに「記録」される（Edit / WriteFile の事前読み取り強制が読んだと
    // 認識できるように）が、file_unchanged プレースホルダーは決して返さない — これらのファイルは
    // 読み取りごとに出し直すべき鮮度の `<system-reminder>` を持つからである。
    // 【補足】nestedRead: code mode（プログラムからツールを呼ぶ実行形態）経由の読み取り。結果がモデルの
    // 履歴に全文残るとは限らないため高速経路を使わない。
    const cacheEnabled = !this.config.getFileReadCacheDisabled();
    const nestedRead = getCurrentToolCallSource()?.kind === 'code_mode';
    const useFastPath = cacheEnabled && !isAutoMem && !nestedRead;
    const cache = this.config.getFileReadCache();
    // A request-level "full" Read asks for the whole file: no offset,
    // no limit, no PDF page range. The cache entry is only marked as
    // full later if the produced content was not truncated.
    // リクエストレベルの「全文」Read はファイル全体を求めるもの（offset・limit・PDF ページ範囲なし）。
    // キャッシュエントリが全文として印付けされるのは、生成された内容が切り詰められなかった場合だけ（後段）。
    const isFullRead =
      this.params.offset === undefined &&
      this.params.limit === undefined &&
      this.params.pages === undefined;

    // Descriptor reads reuse admission metadata. Pathname reads stat here
    // for the cache; a failure falls through to the content pipeline.
    // 記述子（descriptor）経由の読み取りは、受け入れ時に取得したメタデータを再利用する。パス名経由の
    // 読み取りはキャッシュ用にここで stat する。失敗しても内容処理パイプラインへそのまま進む。
    let stats: Stats | undefined =
      source?.kind === 'descriptor' ? source.stats : undefined;
    try {
      stats ??= await fs.stat(contentPath);
    } catch (err) {
      debugLogger.debug('stat-failed', {
        path: absPath,
        code: (err as NodeJS.ErrnoException).code,
      });
    }
    signal.throwIfAborted();

    // 【補足】高速経路（file_unchanged）の判定。条件:
    //   キャッシュが fresh（指紋一致）・前回の読み取りがテキスト・前回の読み取りが最後の書き込みより後、
    //   かつ今回と同じ形の読み取り（全文同士、または同じ offset/limit）で、その結果がまだ履歴に残っていること。
    //   PDF ページ指定（pages）がある読み取りと、実行開始後にキャッシュが clear された場合は対象外。
    // 一致すれば内容を返さず「前回の内容を参照せよ」というプレースホルダーを返してトークンを節約する。
    if (
      useFastPath &&
      stats &&
      this.params.pages === undefined &&
      cache.getClearGeneration() === cacheGeneration
    ) {
      const status = cache.check(stats);
      if (
        status.state === 'fresh' &&
        status.entry.lastReadAt !== undefined &&
        status.entry.lastReadCacheable &&
        (status.entry.lastWriteAt === undefined ||
          status.entry.lastReadAt > status.entry.lastWriteAt)
      ) {
        const entry = status.entry;
        // Full reads quote the sticky whole-file view; ranged reads quote
        // only the exact offset/limit the last read produced. Both halves
        // require that view still in history (issue #4239: idle
        // microcompaction disarms the resident flags when it blanks the
        // result).
        // 全文読み取りは、保持されている（sticky な）ファイル全体のビューを参照させる。範囲指定の読み取りは、
        // 前回の読み取りが生成したのとまったく同じ offset/limit のビューだけを参照させる。どちらも、
        // そのビューがまだ履歴に残っていることが必要（issue #4239: アイドル時のマイクロ圧縮が結果を
        // 空にすると、常駐フラグが解除される）。
        const hit = isFullRead
          ? entry.lastReadWasFull && entry.readResidentInHistory
          : entry.lastReadRangeResident &&
            entry.lastReadRange !== undefined &&
            entry.lastReadRange.offset === (this.params.offset ?? 0) &&
            entry.lastReadRange.limit === (this.params.limit ?? undefined);
        if (hit) {
          debugLogger.debug('hit', { path: absPath });
          return this.unchangedResult(absPath);
        }
      }
      debugLogger.debug('miss', { path: absPath, state: status.state });
    }

    // 【補足】低速経路: 実際にファイルを読み込んで形式に応じた内容（テキスト / inlineData など）を作る。
    // vision bridge を使う設定なら、未対応画像を保持し、PDF をページ画像化した候補も用意させる。
    const prepareForVisionBridge = shouldRunVisionBridge(this.config);
    let result = await processSingleFileContent(
      this.params.file_path,
      this.config,
      {
        offset: this.params.offset ?? undefined,
        limit: this.params.limit ?? undefined,
        pages: this.params.pages ?? undefined,
        preserveUnsupportedImage: prepareForVisionBridge,
        preparePdfForVisionBridge: prepareForVisionBridge,
        signal,
        mediaLimits: this.mediaLimits,
        readSource: source,
      },
    );
    signal.throwIfAborted();

    if (result.pdfVisionBridgeCandidate) {
      result = await this.transcribePdfCandidate(result, signal);
    }

    if (result.error) {
      return {
        llmContent: result.llmContent,
        returnDisplay: this.toToolResultDisplay(result, 'Error reading file'),
        error: {
          message: result.error,
          type: result.errorType,
        },
      };
    }

    // Record a cache entry so that subsequent identical Reads can hit
    // the file_unchanged fast-path, and so prior-read enforcement on
    // Edit / WriteFile can recognise the read.
    //
    // Two independent flags are recorded:
    //
    //  - `cacheable` — whether the content is plain text (not binary /
    //    image / audio / video / PDF / notebook). This is the flag
    //    `priorReadEnforcement.ts` consults to decide whether the
    //    model has seen a payload that Edit / WriteFile can mutate as
    //    text. It must NOT include "was the read truncated", because
    //    a truncated text read still produced text — bundling those
    //    two concerns is what produced the issue #3964 regression
    //    where a partial Read of a regular `.kt` / `.cpp` / `.py`
    //    file caused the next Edit to be rejected with the
    //    misleading "binary / image / audio / video / PDF / notebook
    //    payload" error.
    //
    //  - `full` — whether the model has seen every byte of the
    //    current file. This now gates ONLY the file_unchanged
    //    fast-path; PR #4002 removed WriteFile's `requireFullRead`
    //    (the truncate-tool-output limit made "fully read" an
    //    impossible precondition on files past the limit, deadlocking
    //    issue #3945). A "full" Read at the request level (no
    //    offset / limit / pages) only counts as full at the cache
    //    level if the produced content was not truncated, otherwise
    //    the model only saw the head and a follow-up `file_unchanged`
    //    placeholder would falsely imply "you've already seen
    //    everything". NotebookEdit also requires this flag so a
    //    truncated notebook render does not authorize structured writes
    //    against unseen cells.
    //
    // Descriptor reads record the metadata captured on admission; pathname
    // reads use the stat inside `processSingleFileContent`. Both are surfaced
    // via `result.stats` and refer to the content source used for the read.
    // Falling back to a post-read re-stat would describe a possibly-
    // mutated file rather than the file the read returned: a write
    // landing between the read and the post-stat would let the cache
    // record fingerprint Y for content the model only saw at X, and
    // a follow-up Edit would pass enforcement (`fresh + full +
    // cacheable @ Y`) against bytes the model never legitimately saw.
    //
    // Race residue: the internal-stat-to-actual-read window is still
    // a few microseconds wide. Closing it completely needs a content
    // hash on the read pipeline (deferred follow-up — see Risk
    // section in the PR description).
    //
    // 日本語
    // キャッシュエントリを記録する。これにより後続の同一の Read が file_unchanged 高速経路に当たるように
    // なり、また Edit / WriteFile の事前読み取り強制がこの読み取りを認識できる。
    //
    // 独立した 2 つのフラグを記録する:
    //
    //  - `cacheable` — 内容がプレーンテキストか（バイナリ / 画像 / 音声 / 動画 / PDF / ノートブックでないか）。
    //    `priorReadEnforcement.ts` は、モデルが Edit / WriteFile でテキストとして変更できるデータを
    //    見たかどうかの判断にこのフラグを使う。ここに「読み取りが切り詰められたか」を含めてはならない。
    //    切り詰められたテキスト読み取りもテキストを生成しているからである — この 2 つの関心事を束ねたことが
    //    issue #3964 の退行を生んだ。通常の `.kt` / `.cpp` / `.py` ファイルを部分的に Read したところ、
    //    次の Edit が「binary / image / audio / video / PDF / notebook payload」という誤解を招くエラーで
    //    拒否された。
    //
    //  - `full` — モデルが現在のファイルの全バイトを見たか。現在これが制御するのは file_unchanged
    //    高速経路「だけ」である。PR #4002 で WriteFile の `requireFullRead` は削除された（ツール出力の
    //    切り詰め上限により、上限を超えるファイルでは「全文を読んだ」が満たせない前提条件となり、
    //    issue #3945 のデッドロックを起こした）。リクエストレベルの「全文」Read（offset / limit / pages なし）は、
    //    生成内容が切り詰められなかった場合にのみキャッシュ上も全文とみなされる。そうでなければモデルは
    //    先頭しか見ておらず、続く `file_unchanged` プレースホルダーが「すべて見た」と誤って示唆してしまう。
    //    NotebookEdit もこのフラグを要求するので、切り詰められたノートブック表示によって未見のセルへの
    //    構造化書き込みが認可されることはない。
    //
    // 記述子経由の読み取りは受け入れ時に取得したメタデータを、パス名経由の読み取りは
    // `processSingleFileContent` 内部の stat を記録する。どちらも `result.stats` で渡され、読み取りに
    // 使った内容の取得元を指す。読み取り後に stat し直す方式にフォールバックすると、読み取りが返した
    // ファイルではなく、変更された可能性のあるファイルを記述することになる: 読み取りと事後 stat の間に
    // 書き込みが入ると、モデルが X の時点でしか見ていない内容に対してキャッシュが指紋 Y を記録し、
    // 続く Edit がモデルが正当に見ていないバイトに対して強制チェック（`fresh + full + cacheable @ Y`）を
    // 通過してしまう。
    //
    // 競合の残り: 内部 stat から実際の読み取りまでの窓はまだ数マイクロ秒ある。これを完全に閉じるには
    // 読み取りパイプラインに内容ハッシュが必要（後続対応として保留 — PR 説明の Risk 節を参照）。
    if (
      cacheEnabled &&
      (result.stats ?? stats) &&
      cache.getClearGeneration() === cacheGeneration
    ) {
      const cacheable = isCacheableReadResult(result);
      const recordStats: Stats = result.stats ?? stats!;
      cache.recordRead(absPath, recordStats, {
        full: isFullRead && !result.isTruncated,
        cacheable,
        // An empty body (offset past EOF) carries only a diagnostic the
        // model should get again, so it is never a quotable view.
        // 空の本文（EOF を超えた offset）は、モデルが再度受け取るべき診断メッセージしか持たないので、
        // 参照可能なビューとして記録しない。
        range:
          isFullRead ||
          this.params.pages !== undefined ||
          result.llmContent === ''
            ? undefined
            : {
                offset: this.params.offset ?? 0,
                limit: this.params.limit ?? undefined,
              },
      });
      this.recordedStats = recordStats;
      // Reading into a program does not prove the full text reached history.
      // プログラム（code mode）に読み込んだだけでは、全文が会話履歴に届いたことの証明にならない。
      if (nestedRead) cache.markReadEvictedFromHistory(recordStats);
    }

    // 【補足】切り詰められた場合は「全 N 行中 a〜b 行を表示」という見出しを付け、モデルが offset/limit で
    // 続きを読めるようにする。行数が概算の場合は "at least N" と表示する。
    let llmContent: PartListUnion;
    if (
      result.isTruncated &&
      result.linesShown &&
      result.originalLineCount !== undefined
    ) {
      const [start, end] = result.linesShown!;
      const total = result.originalLineCount!;
      const totalLabel =
        result.originalLineCountExact === false ? `at least ${total}` : total;
      llmContent = `Showing lines ${start}-${end} of ${totalLabel} total lines.\n\n---\n\n${result.llmContent}`;
    } else {
      llmContent = result.llmContent || '';
    }

    // For memory files, prepend a per-file staleness caveat so the model knows
    // the content is a point-in-time snapshot and may be stale.
    // メモリファイルには、ファイルごとの古さに関する注意書きを先頭に付け、内容がある時点の
    // スナップショットであり古い可能性があることをモデルに知らせる。
    if (typeof llmContent === 'string' && isAutoMem) {
      // Reuse the stat from above when we have it; only re-stat as a
      // fallback so memory-file behavior survives a stat failure earlier
      // (which would leave `stats` undefined).
      // 上で取得した stat があれば再利用し、フォールバックとしてのみ stat し直す。こうすれば前段の stat が
      // 失敗して `stats` が undefined のままでも、メモリファイル向けの挙動が保たれる。
      try {
        const memStat = stats ?? (await fs.stat(contentPath));
        const note = memoryFreshnessNote(memStat.mtimeMs);
        if (note) {
          llmContent = note + llmContent;
        }
      } catch {
        // Best-effort — if stat fails, omit the note silently.
        // best-effort — stat が失敗したら注意書きは黙って省略する。
      }
    }

    // 【補足】テレメトリ（利用統計）としてファイル読み取り操作を記録する。
    const lines =
      typeof result.llmContent === 'string'
        ? result.llmContent.split('\n').length
        : undefined;
    const mimetype = getSpecificMimeType(this.params.file_path);
    const programming_language = getProgrammingLanguage({
      file_path: this.params.file_path,
    });
    logFileOperation(
      this.config,
      new FileOperationEvent(
        ReadFileTool.Name,
        FileOperation.READ,
        lines,
        mimetype,
        path.extname(this.params.file_path),
        programming_language,
      ),
    );

    const toolResult: ToolResult = {
      llmContent,
      // Self-managed paging may have capped this body under a threshold the
      // scheduler never sees; re-reading just to count the dropped part is
      // the allocation the paging avoids, so declare the raw size unknown
      // instead of letting the scheduler measure the capped body (#13652 R5-1).
      // 自前のページングにより、スケジューラーが知らない閾値の下にこの本文が抑えられている可能性がある。
      // 落とした部分を数えるためだけに読み直すのは、まさにページングが避けている確保処理なので、
      // スケジューラーに上限付きの本文を測らせるのではなく、元のサイズは不明だと宣言する（#13652 R5-1）。
      ...(result.isTruncated
        ? { rawOutputSize: null, truncatedByProducer: true }
        : {}),
      returnDisplay: this.toToolResultDisplay(result),
    };
    if (this.mediaLimits) {
      // Reading caps media bytes; the transport budget also includes metadata.
      // 読み取り時にメディアのバイト数は制限済みだが、転送の予算にはメタデータも含まれる。
      // 【補足】そこで base64 データの合計と、結果全体を JSON 化したサイズの両方を上限と比較し、超えたらエラーにする。
      const media = normalizeParts(llmContent).filter(
        (part) => part.inlineData !== undefined,
      );
      if (
        media.length > 0 &&
        (media.reduce(
          (sum, part) => sum + (part.inlineData?.data?.length ?? 0),
          0,
        ) > this.mediaLimits.maxInlineMediaBase64Bytes ||
          Buffer.byteLength(JSON.stringify(toolResult), 'utf8') >
            this.mediaLimits.maxMediaResultBytes)
      ) {
        const message =
          "File exceeds the inline media result byte limit. For PDFs, use 'pages' with a narrower range; otherwise use a smaller file.";
        return {
          llmContent: message,
          returnDisplay: message,
          error: { message, type: ToolErrorType.FILE_TOO_LARGE },
        };
      }
    }
    return toolResult;
  }

  // 【補足】PDF をページ画像化した候補を vision bridge（別のビジョン対応モデル）で文字起こしする。
  // 安全のため、以下の場合は文字起こしを破棄して元のフォールバック結果（restorePdfFallback）に戻す:
  //   - 画像が含まれていない / bridge が実行できない・失敗した
  //   - 全ページを文字起こしできなかった（一部省略）
  //   - bridge の返り値にメディアデータ（inlineData/fileData）が混じっていた
  // 成功時は llmContent を文字起こしテキストに置き換え、表示に処理したページ範囲を付記する。
  private async transcribePdfCandidate(
    result: ProcessedFileReadResult,
    signal: AbortSignal,
  ): Promise<ProcessedFileReadResult> {
    const candidate = result.pdfVisionBridgeCandidate;
    if (!candidate) return result;

    const { imageParts } = splitImageParts(result.llmContent);
    if (imageParts.length === 0 || !hasImageParts(imageParts)) {
      debugLogger.debug('pdf vision bridge candidate contained no images');
      return this.restorePdfFallback(result, 'Vision bridge could not run.');
    }

    const sourceContext: VisionBridgePdfSourceContext = {
      displayName: candidate.displayName,
      renderedRange: candidate.renderedRange,
      ...(candidate.continuation && {
        continuation: candidate.continuation,
      }),
    };

    try {
      const bridgeResult = await runVisionBridge({
        config: this.config,
        parts: imageParts,
        signal,
        sourceContext,
      });
      signal.throwIfAborted();
      const notice = formatVisionBridgeNotice(bridgeResult);
      if (
        bridgeResult.status === 'ok' &&
        bridgeResult.applied &&
        bridgeResult.parts != null
      ) {
        if (
          bridgeResult.convertedCount !== imageParts.length ||
          bridgeResult.omittedCount !== 0
        ) {
          debugLogger.debug('pdf vision bridge omitted candidate pages');
          return this.restorePdfFallback(
            result,
            `${notice} The transcription was discarded because the bridge did not transcribe every rendered PDF page.`,
          );
        }
        const bridgedParts = normalizeParts(bridgeResult.parts);
        if (
          bridgedParts.some(
            (part) => part.inlineData != null || part.fileData != null,
          )
        ) {
          debugLogger.debug('pdf vision bridge returned media data');
          return this.restorePdfFallback(
            result,
            `${notice} The transcription was discarded because the bridge returned an unsafe media payload.`,
          );
        }
        return {
          ...result,
          llmContent: bridgedParts,
          returnDisplay: `${result.returnDisplay} (${this.formatPdfBridgeRange(candidate, 'transcribed')})`,
          pdfVisionBridgeNotice: notice,
          pdfVisionBridgeCandidate: undefined,
        };
      }
      return this.restorePdfFallback(
        result,
        bridgeResult.status === 'ok'
          ? formatVisionBridgeNotice({
              applied: false,
              status: 'failed',
              convertedCount: 0,
              omittedCount: 0,
              ...(bridgeResult.modelId !== undefined && {
                modelId: bridgeResult.modelId,
              }),
              ...(bridgeResult.modelEndpoint !== undefined && {
                modelEndpoint: bridgeResult.modelEndpoint,
              }),
              ...(bridgeResult.egressOccurred !== undefined && {
                egressOccurred: bridgeResult.egressOccurred,
              }),
            })
          : notice,
      );
    } catch (error) {
      signal.throwIfAborted();
      debugLogger.debug(
        `pdf vision bridge failed before replacement: ${String(error instanceof Error ? error.message : error)}`,
      );
      return this.restorePdfFallback(
        result,
        'Vision bridge failed before producing a transcription.',
      );
    }
  }

  // 【補足】vision bridge を使わなかった場合の結果（候補に同梱されたフォールバック）に差し戻し、通知文を添える。
  private restorePdfFallback(
    result: ProcessedFileReadResult,
    notice: string,
  ): ProcessedFileReadResult {
    const candidate = result.pdfVisionBridgeCandidate;
    if (!candidate) return result;
    const fallback = candidate.fallback;
    return {
      ...result,
      llmContent: fallback.llmContent,
      returnDisplay: `${fallback.returnDisplay} (${this.formatPdfBridgeRange(candidate, 'rendered')})`,
      error: fallback.error,
      errorType: fallback.errorType,
      pdfVisionBridgeNotice: notice,
      pdfVisionBridgeCandidate: undefined,
    };
  }

  private formatPdfBridgeRange(
    candidate: PDFVisionBridgeCandidate,
    action: 'rendered' | 'transcribed',
  ): string {
    const processed = `${action} PDF pages ${candidate.renderedRange.firstPage}-${candidate.renderedRange.lastPage}`;
    if (!candidate.continuation) return processed;
    if (candidate.continuation.certainty === 'known') {
      return `${processed}; remaining pages ${candidate.continuation.firstPage}-${candidate.continuation.lastPage}`;
    }
    const requestedEnd = candidate.continuation.requestedLastPage
      ? ` through page ${candidate.continuation.requestedLastPage}`
      : '';
    return `${processed}; additional pages may exist from page ${candidate.continuation.firstPage}${requestedEnd}`;
  }

  // 【補足】UI 表示用の値を作る。vision bridge の通知がある場合は文字列ではなく専用の表示オブジェクトを返す。
  private toToolResultDisplay(
    result: ProcessedFileReadResult,
    fallback = '',
  ): ToolResultDisplay {
    const summary = result.returnDisplay || fallback;
    if (!result.pdfVisionBridgeNotice) return summary;
    const display: VisionBridgeNoticeDisplay = {
      type: 'vision_bridge_notice',
      summary,
      notice: result.pdfVisionBridgeNotice,
    };
    return display;
  }

  /**
   * Build the placeholder ToolResult returned when the cache indicates
   * the file has not changed since the model last read the requested view
   * (the whole file, or the exact offset/limit). The placeholder is
   * intentionally explicit about its assumptions so the model can decide
   * whether to trust it:
   *
   *  1. The content reached the conversation *earlier* — as a Read result,
   *     but also possibly via an `@` attachment or a write_file call, so
   *     the wording must not claim a specific tool_result. If the
   *     conversation has been compacted, summarised, or the model is a
   *     subagent receiving a transformed transcript, that content may no
   *     longer be retrievable — the model should re-read with a
   *     different offset/limit in that case.
   *  2. External mutations the cache cannot observe (shell writes via
   *     run_shell_command, MCP tool writes, other processes touching
   *     the file) will not appear here as `stale`. If the model
   *     suspects drift, it should re-read with a different offset/limit.
   *
   * "Different" is load-bearing: a no-args Read and a repeat of the same
   * offset/limit both satisfy the fast-path again, so only a request
   * shape that differs from the last one escapes it.
   *
   * No `logFileOperation` is emitted on this path: the file_unchanged
   * fast-path bypasses the read pipeline entirely, and the existing
   * `FileOperationEvent` schema has no representation for "served from
   * cache". A dedicated cache-hit metric can be added when telemetry
   * needs visibility into the fast-path's effectiveness.
   *
   * 日本語
   * モデルが要求したビュー（ファイル全体、またはまったく同じ offset/limit）を前回読んでから
   * ファイルが変わっていないとキャッシュが示したときに返すプレースホルダーの ToolResult を作る。
   * このプレースホルダーは、モデルが信頼してよいか判断できるよう、前提を意図的に明示している:
   *
   *  1. 内容は「以前に」会話に届いている — Read の結果としてだけでなく、`@` 添付や write_file 呼び出し
   *     経由の可能性もあるので、文言は特定の tool_result を名指ししてはならない。会話が圧縮・要約された
   *     場合や、モデルが変換済みトランスクリプトを受け取るサブエージェントの場合、その内容はもう取り出せない
   *     かもしれない — その場合モデルは異なる offset/limit で読み直すべきである。
   *  2. キャッシュが観測できない外部からの変更（run_shell_command によるシェル書き込み、MCP ツールの
   *     書き込み、ファイルに触れる他プロセス）は、ここでは `stale` として現れない。ずれが疑われる場合、
   *     モデルは異なる offset/limit で読み直すべきである。
   *
   * 「異なる」が肝心である: 引数なしの Read も、同じ offset/limit の繰り返しも、再び高速経路の条件を
   * 満たすので、前回と異なる形のリクエストだけがそこから抜け出せる。
   *
   * この経路では `logFileOperation` を出さない: file_unchanged 高速経路は読み取りパイプラインを完全に
   * バイパスし、既存の `FileOperationEvent` スキーマには「キャッシュから提供した」を表す方法が無いからである。
   * テレメトリで高速経路の効果を見たくなったら、専用のキャッシュヒット指標を追加できる。
   */
  private unchangedResult(absPath: string): ToolResult {
    const relativePath = shortenPath(
      makeRelative(absPath, this.config.getTargetDir()),
    );
    const llmContent =
      `Wasted call — file ${relativePath} unchanged since it was last read ` +
      `in this conversation. Refer to that earlier content instead. If you ` +
      `cannot retrieve it (e.g. after context compaction) or suspect the ` +
      `file was modified outside the read/edit tools, re-read with a ` +
      `different offset/limit.`;
    return {
      llmContent,
      returnDisplay: `Unchanged: ${relativePath}`,
    };
  }
}

/**
 * Build the model-facing read_file description, tailored to the model's actual
 * input modalities. Audio/video are advertised — and the "read the clip you
 * just produced" contract stated — ONLY when the selected model can perceive
 * them. A text-only model must not be told it can "watch a video", or it will
 * call read_file expecting to see a clip it cannot ingest (the exact failure
 * behind fine-detail video QA where the model clips but never re-reads). The
 * PDF/text/image handling and the vision-bridge fallback are model-agnostic and
 * always stated. Recomputed live in {@link ReadFileTool.schema} so it tracks a
 * mid-session `/model` switch, not just the modalities at construction time.
 *
 * 日本語
 * モデル向けの read_file 説明文を、モデルの実際の入力モダリティ（入力形式）に合わせて作る。
 * 音声/動画の対応と「作ったばかりのクリップを読め」という約束は、選択中のモデルがそれらを知覚できる
 * 場合「だけ」記述する。テキスト専用モデルに「動画を見られる」と伝えてはならない。さもないと、取り込めない
 * クリップを見るつもりで read_file を呼んでしまう（細部の動画 QA で、モデルがクリップを切り出しても
 * 読み直さないという失敗の原因そのもの）。PDF/テキスト/画像の扱いと vision bridge のフォールバックは
 * モデルに依存しないので常に記述する。{@link ReadFileTool.schema} で毎回再計算するので、構築時の
 * モダリティだけでなく、セッション途中の `/model` 切り替えにも追随する。
 * 【補足】説明文はプロンプトの一部としてモデルに渡るため、文言（文字列リテラル）は変更しないこと。
 */
export function buildReadFileDescription(modalities: InputModalities): string {
  const preamble = `Reads and returns the content of a specified file. The file_path argument MUST be an absolute path. Always construct it by combining the project root with the file's relative path (e.g. project root '/path/to/project/' + relative 'foo/bar.txt' = '/path/to/project/foo/bar.txt'). If the user provides a relative path, resolve it against the project root first. If the file is large, the content will be truncated. For text files, the tool's response will clearly indicate if truncation has occurred and will provide details on how to read more of the file using the 'offset' and 'limit' parameters. `;
  const trailer = ` For text files, it can read specific line ranges. For PDF files, use the 'pages' parameter to extract specific page ranges as text (e.g. '1-5'). Large PDFs cannot be read all at once when the model does not support native PDF input; retry with narrower page ranges if the tool reports a PDF is too large. With a configured vision bridge, failed PDF text extraction or an irreducibly large single page may be transcribed automatically, at most four pages per call; this transcription is lossy and marked as untrusted. Jupyter notebooks return structured cell content with outputs.`;

  const nouns: string[] = [];
  const formats: string[] = [];
  if (modalities.audio) {
    nouns.push('audio');
    formats.push('audio (MP3, M4A, WAV, FLAC, OGG, AAC)');
  }
  if (modalities.video) {
    nouns.push('video');
    formats.push('video (MP4, MOV, MKV, WEBM, AVI)');
  }

  if (nouns.length === 0) {
    // Text-only (or image/PDF-only) model: never advertise audio/video.
    // テキスト専用（または画像/PDF のみ対応）のモデル: 音声/動画は決して記述しない。
    return `${preamble}Handles text, images (PNG, JPG, GIF, WEBP, SVG, BMP), PDF files, and Jupyter notebooks (.ipynb).${trailer}`;
  }

  const perceive =
    modalities.video && modalities.audio
      ? 'watch a video (frames + audio) or listen to an audio file'
      : modalities.video
        ? 'watch a video (frames + audio)'
        : 'listen to an audio file';
  const viewHear = modalities.video ? 'view/hear' : 'hear';

  return `${preamble}Handles text, images (PNG, JPG, GIF, WEBP, SVG, BMP), ${nouns.join(', ')}, PDF files, and Jupyter notebooks (.ipynb); ${formats.join(' and ')} require the selected model to support the corresponding modality. When multimodal support is enabled, ${nouns.join(' and ')} files are delivered to you for DIRECT perception — you can actually ${perceive} by reading it. In particular, after you cut or downscale a media segment with a clip/extract tool, call read_file on the resulting clip to actually ${viewHear} that segment yourself before answering — do not assume its contents.${trailer}`;
}

/**
 * Implementation of the ReadFile tool logic
 * （ReadFile ツールのロジックの実装）
 */
export class ReadFileTool extends BaseDeclarativeTool<
  ReadFileToolParams,
  ToolResult
> {
  static readonly Name: string = ToolNames.READ_FILE;

  // Self-managed: ReadFile controls its own size via line-based paging
  // (offset/limit, default truncateToolOutputLines setting), so it is exempt from the scheduler's
  // char-based truncation. Oversized reads are bounded by the per-message
  // batch budget instead.
  // 自己管理: ReadFile は行ベースのページング（offset/limit、既定は truncateToolOutputLines 設定）で
  // 自身のサイズを制御するので、スケジューラーの文字数ベースの切り詰めの対象外とする。
  // 大きすぎる読み取りは、代わりにメッセージ単位のバッチ予算で制限される。
  override get maxOutputChars(): number {
    return Number.POSITIVE_INFINITY;
  }

  constructor(
    private config: Config,
    private readonly mediaLimits?: ReadFileMediaLimits,
  ) {
    super(
      ReadFileTool.Name,
      ToolDisplayNames.READ_FILE,
      buildReadFileDescription(config.getEffectiveInputModalities?.() ?? {}),
      Kind.Read,
      {
        properties: {
          file_path: {
            description:
              "The absolute path to the file to read (e.g., '/home/user/project/file.txt'). Relative paths are not supported. You must provide an absolute path.",
            type: 'string',
          },
          offset: {
            description:
              "Optional: For text files, the 0-based line number to start reading from. Requires 'limit' to be set. Use for paginating through large files. Omit or set to null for Jupyter notebooks (.ipynb); null is treated as omitted.",
            type: ['integer', 'null'],
          },
          limit: {
            description:
              "Optional: For text files, maximum number of lines to read. Use with 'offset' to paginate through large files. If omitted, reads the entire file (if feasible, up to a default limit). Omit or set to null for Jupyter notebooks (.ipynb); null is treated as omitted.",
            type: ['integer', 'null'],
          },
          pages: {
            description: `Optional: For PDF files, the page range to extract as text (e.g., '1-5', '3', '10-20'). Pages are 1-indexed. Max ${PDF_MAX_PAGES_PER_READ} pages per request. Open-ended ranges like '3-' are not supported. Use this for large PDFs or when the model does not support native PDF input. Omit or set to null for Jupyter notebooks (.ipynb); null is treated as omitted.`,
            type: ['string', 'null'],
          },
        },
        required: ['file_path'],
        type: 'object',
      },
    );
  }

  // Recompute the model-facing description from the model's CURRENT input
  // modalities each time the declaration is assembled, so a mid-session
  // `/model` switch (e.g. to a text-only model) is reflected — the constructor
  // value only captures the modalities at build time. See
  // {@link buildReadFileDescription}.
  // 宣言が組み立てられるたびに、モデルの「現在の」入力モダリティから説明文を再計算する。こうすることで
  // セッション途中の `/model` 切り替え（例: テキスト専用モデルへ）が反映される — コンストラクタでの値は
  // 構築時のモダリティしか捉えていない。{@link buildReadFileDescription} を参照。
  // 【補足】`get schema()` はゲッター（プロパティとしてアクセスされるメソッド）。
  override get schema(): FunctionDeclaration {
    return {
      name: this.name,
      description: buildReadFileDescription(
        this.config.getEffectiveInputModalities?.() ?? {},
      ),
      parametersJsonSchema: this.parameterSchema,
    };
  }

  protected override validateToolParamValues(
    params: ReadFileToolParams,
  ): string | null {
    // Normalize shell-escaped paths (e.g. "my\ file.txt" → "my file.txt")
    // that may reach the LLM via at-completion or manual typing.
    // @ 補完や手入力で LLM に届くことがある、シェル風にエスケープされたパス
    // （例: "my\ file.txt" → "my file.txt"）を正規化する。
    // 【補足】検証メソッドだが params を書き換えて正規化している（null → undefined、pages の空白除去も同様）。
    const filePath = unescapePath(params.file_path.trim());
    params.file_path = filePath;

    if (!filePath) {
      return "The 'file_path' parameter must be non-empty.";
    }

    if (!path.isAbsolute(filePath)) {
      return `File path must be absolute, but was relative: ${filePath}. You must provide an absolute path.`;
    }

    params.offset ??= undefined;
    params.limit ??= undefined;
    params.pages ??= undefined;

    if (params.pages !== undefined) {
      const pages = params.pages.trim();
      params.pages = pages.length > 0 ? pages : undefined;
    }

    if (
      path.extname(filePath).toLowerCase() === '.ipynb' &&
      (params.offset !== undefined ||
        params.limit !== undefined ||
        params.pages !== undefined)
    ) {
      return `For Jupyter notebooks (.ipynb), omit 'offset', 'limit', and 'pages' or set them to null. Retry with: ${JSON.stringify({ file_path: filePath, offset: null, limit: null, pages: null })}`;
    }

    if (
      params.offset !== undefined &&
      (!Number.isInteger(params.offset) || params.offset < 0)
    ) {
      return 'Offset must be a non-negative integer';
    }
    if (
      params.limit !== undefined &&
      (!Number.isInteger(params.limit) || params.limit <= 0)
    ) {
      return 'Limit must be a positive integer';
    }

    if (params.pages) {
      const parsed = parsePDFPageRange(params.pages);
      if (!parsed) {
        return `Invalid pages parameter: '${params.pages}'. Use formats like '5' or '1-10'.`;
      }
      if (parsed.lastPage === Infinity) {
        return `Open-ended page ranges (e.g. '3-') are not supported; specify an explicit end page within the ${PDF_MAX_PAGES_PER_READ}-page limit (e.g. '3-22').`;
      }
      const maxPages = PDF_MAX_PAGES_PER_READ;
      if (parsed.lastPage - parsed.firstPage + 1 > maxPages) {
        return `Pages range exceeds maximum of ${maxPages} pages per request.`;
      }
    }

    if (this.config.getFileSystemService().textFileIo) return null;

    const fileService = this.config.getFileService();
    if (fileService.shouldQwenIgnoreFile(params.file_path)) {
      return `File path '${filePath}' is ignored by ${fileService.getQwenIgnoreFileDisplayForPath(params.file_path)} pattern(s).`;
    }

    return null;
  }

  protected createInvocation(
    params: ReadFileToolParams,
  ): ToolInvocation<ReadFileToolParams, ToolResult> {
    return new ReadFileToolInvocation(this.config, params, this.mediaLimits);
  }
}
