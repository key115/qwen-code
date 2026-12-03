/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - シェルコマンド実行結果のデータ型（完了 / キャンセル / バックグラウンド化）と、それを
//   モデル（LLM）向けテキストや UI 表示向けテキストに整形する関数群をまとめたもの。
// - 出力が大きすぎる場合に、出力ファイルをセッション管理下のディレクトリへ移して
//   「保存先パス + 先頭/末尾のプレビュー」だけをモデルに渡す処理（persistShellOutput）も持つ。
//   これが無いと巨大な出力がそのままコンテキストウィンドウを圧迫してしまう。
// - 主な利用元: ./shell.ts（Shell ツール）、./user-shell-command-runner.ts（ユーザーが ! で
//   直接実行するシェルコマンド）、パッケージの公開入口 ../index.ts。

import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { MAX_TASK_OUTPUT_BYTES_DISPLAY } from '../utils/task/diskOutput.js';
import type { BackgroundReason } from '../services/executionLifecycleService.js';
import {
  prependShellExitStatus,
  type ShellExitStatusFields,
} from './shell-exit-status.js';
import {
  TOOL_OUTPUTS_DIR,
  formatFileSize,
  sanitizeFilenamePart,
} from '../utils/fileUtils.js';
import {
  SHELL_OUTPUT_PREVIEW_MAX_BYTES,
  SHELL_INLINE_OUTPUT_MAX_BYTES,
  SHELL_PERSISTED_OUTPUT_MAX_BYTES,
  SHELL_PERSISTED_PREVIEW_CHARS,
} from '../utils/shellOutputPolicy.js';

// 【補足】出力サイズの閾値定数を、このモジュール経由でも参照できるよう再エクスポートしている
// （利用側が shellOutputPolicy.js を直接 import しなくて済むように）。
export {
  SHELL_INLINE_OUTPUT_MAX_BYTES,
  SHELL_OUTPUT_PREVIEW_MAX_BYTES,
  SHELL_PERSISTED_OUTPUT_MAX_BYTES,
  SHELL_PERSISTED_PREVIEW_CHARS,
  SHELL_PROGRESS_THRESHOLD_MS,
} from '../utils/shellOutputPolicy.js';

// 【補足】実行途中・完了時点での出力量（行数・バイト数）。UI の進捗表示に使う。
export interface ShellProgressSnapshot {
  totalLines?: number;
  totalBytes?: number;
}

// 【補足】大きすぎてディスクに退避した出力の情報。
// path=保存先、originalSizeBytes=元の出力サイズ、savedSizeBytes=実際に保存したサイズ、
// truncated=保存上限を超えて途中で切ったか、preview=モデルに見せる先頭+末尾の抜粋。
// `extends Record<string, unknown>` は任意のキーも許す指定で、JSON として汎用的に扱えるようにしている。
export interface PersistedShellOutput extends Record<string, unknown> {
  path: string;
  originalSizeBytes: number;
  savedSizeBytes: number;
  truncated: boolean;
  preview: string;
  /** Independent desktop tail preview; the model preview retains both ends. （デスクトップ UI 用の独立した末尾プレビュー。モデル向け preview は先頭と末尾の両方を保持する） */
  tailPreview?: string;
}

interface ShellToolExecutionBase
  extends ShellProgressSnapshot,
    Record<string, unknown> {
  persistedOutput?: PersistedShellOutput;
}

// 【補足】コマンドが最後まで実行されて終了した場合のデータ（kind: 'completed'）。
// exitCode/signal は、シグナルで殺された場合は exitCode が null になる等の理由で null 許容。
export interface CompletedShellToolExecutionData
  extends ShellToolExecutionBase,
    ShellExitStatusFields {
  kind: 'completed';
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: number | null;
  errorMessage?: string;
  /** Files changed by this command that should be re-read before editing. （このコマンドで変更されたため、編集前に読み直すべきファイルの案内） */
  staleReadFileStateHint?: string;
  /** Compatibility fields consumed by existing transcript renderers. （既存の会話履歴レンダラーが参照する互換用フィールド） */
  interrupted?: false;
  isImage?: false;
  noOutputExpected?: false;
}

// 【補足】ユーザーの中断・タイムアウト・出力上限超過で打ち切られた場合のデータ（kind: 'cancelled'）。
export interface CancelledShellToolExecutionData
  extends ShellToolExecutionBase {
  kind: 'cancelled';
  stdout: string;
  stderr: string;
  timedOut: boolean;
  timeoutMs?: number;
  outputLimitExceeded?: boolean;
  isError?: true;
}

/** Deterministic failure reason shared by model content and shell displays. （モデル向け内容とシェル表示の両方で共有する、決定的な（毎回同じ文言の）失敗理由） */
// 【補足】出力上限超過 → 「出力ファイルが上限を超えたので kill」、タイムアウト → 「N 秒/ms で
// タイムアウトして終了」、どちらでもなければ空文字を返す。出力上限超過の判定を優先する。
export function formatShellTerminationReason(data: {
  timedOut?: boolean;
  timeoutMs?: number;
  outputLimitExceeded?: boolean;
}): string {
  if (data.outputLimitExceeded) {
    return `Command killed: output file exceeded ${MAX_TASK_OUTPUT_BYTES_DISPLAY}.`;
  }
  if (data.timedOut) {
    const duration =
      data.timeoutMs === undefined
        ? ''
        : data.timeoutMs < 1000
          ? ` after ${data.timeoutMs}ms`
          : ` after ${data.timeoutMs / 1000}s`;
    return `Command timed out${duration} and was terminated.`;
  }
  return '';
}

// 【補足】コマンドがバックグラウンドタスクに移された場合のデータ（kind: 'backgrounded'）。
// 最初から is_background で起動した場合のほか、長時間実行で途中から自動的に移された場合もある
// （backgroundReason にその理由が入る）。taskId で後から出力取得・停止（TaskStop）ができる。
export interface BackgroundedShellToolExecutionData
  extends ShellToolExecutionBase {
  kind: 'backgrounded';
  pid: number;
  taskId: string;
  outputFile?: string;
  command: string;
  /** Compatibility summary used by existing structured renderers. （既存の構造化レンダラーが使う互換用の要約） */
  stdout?: string;
  initialOutput: string;
  backgroundReason?: BackgroundReason;
}

// 【補足】判別可能なユニオン型（discriminated union）。kind の値で 3 種類のどれかを判別でき、
// `if (data.kind === 'backgrounded')` の後では TypeScript が自動的に型を絞り込む。
// Java の sealed interface + パターンマッチに近い使い方。
export type ShellToolExecutionData =
  | CompletedShellToolExecutionData
  | CancelledShellToolExecutionData
  | BackgroundedShellToolExecutionData;

// 【補足】以下はユーザーが直接実行するシェルコマンド（user-shell-command-runner.ts）用の型。
// displayOutput は画面表示用、modelOutput は後でモデルに渡す内容。
export interface UserShellProgress extends ShellProgressSnapshot {
  output: string;
}

interface UserShellCommandOutcomeBase {
  command: string;
  displayOutput: string;
  modelOutput: {
    stdout: string;
    stderr: string;
  };
  progress?: ShellProgressSnapshot;
}

export type UserShellCommandOutcome =
  | (UserShellCommandOutcomeBase & {
      kind: 'completed';
      exitCode: number | null;
      signal: number | null;
      errorMessage?: string;
    })
  | (UserShellCommandOutcomeBase & {
      kind: 'cancelled';
      timedOut: boolean;
    })
  | (UserShellCommandOutcomeBase & {
      kind: 'backgrounded';
      pid: number;
    });

// 【補足】型ガード（type guard）関数群。戻り値型 `value is string` により、true を返した分岐では
// 呼び出し側で value が string 型として扱われる（Java の instanceof 後のキャストを自動化したもの）。
export function isString(value: unknown): value is string {
  return typeof value === 'string';
}

export function isNumber(value: unknown): value is number {
  return typeof value === 'number';
}

export function isBoolean(value: unknown): value is boolean {
  return typeof value === 'boolean';
}

function isNullableNumber(value: unknown): value is number | null {
  return value === null || isNumber(value);
}

// 【補足】unknown な値（例: 保存された会話履歴から復元した JSON）が ShellToolExecutionData の
// 形をしているかを実行時に検証する。kind ごとに必須フィールドの型をチェックし、
// 形が合わなければ false を返す（壊れたデータでレンダラーが落ちるのを防ぐ）。
export function isShellToolExecutionData(
  value: unknown,
): value is ShellToolExecutionData {
  if (!value || typeof value !== 'object' || !('kind' in value)) {
    return false;
  }

  const data = value as Record<string, unknown>;
  switch (data['kind']) {
    case 'completed':
      return (
        isString(data['stdout']) &&
        isString(data['stderr']) &&
        isNullableNumber(data['exitCode']) &&
        isNullableNumber(data['signal'])
      );
    case 'cancelled':
      return (
        isString(data['stdout']) &&
        isString(data['stderr']) &&
        isBoolean(data['timedOut'])
      );
    case 'backgrounded':
      return (
        isNumber(data['pid']) &&
        isString(data['taskId']) &&
        isString(data['command']) &&
        (data['stdout'] === undefined || isString(data['stdout'])) &&
        isString(data['initialOutput'])
      );
    default:
      return false;
  }
}

function normalizeInlineShellOutput(output: string): string {
  return output.trim() || '(Command produced no output)';
}

// 【補足】ディスクに退避した出力を、モデル向けの案内文に整形する。例:
//   Output too large (1.2 MB). Full output saved to:
//   /tmp/.../tool-outputs/session-xxx/shell-123.output
//
//   Preview (head and tail, up to N characters):
//   <先頭>… middle omitted …<末尾>
// モデルは必要なら保存先パスを Read ツール等で読みに行ける。
export function formatPersistedShellOutput(
  output: PersistedShellOutput,
): string {
  const originalSize = formatFileSize(output.originalSizeBytes);
  const savedDescription = output.truncated
    ? `Output exceeded the ${formatFileSize(SHELL_PERSISTED_OUTPUT_MAX_BYTES)} persist limit; only the first ${formatFileSize(output.savedSizeBytes)} were saved to:`
    : `Output too large (${originalSize}). Full output saved to:`;
  return (
    `${savedDescription}\n${output.path}\n\n` +
    `Preview (head and tail, up to ${SHELL_PERSISTED_PREVIEW_CHARS} characters):\n` +
    (output.preview || '(Command produced no text preview)')
  );
}

/**
 * The command's own output, spill-file rendering included, with empty output
 * left falsy so callers can choose their own placeholder.
 *
 * 日本語
 * コマンド自身の出力本体を返す（ディスク退避された場合はその案内文を含む）。出力が空のときは
 * 空文字（falsy）のまま返し、プレースホルダー文言は呼び出し側が選べるようにしている。
 * 【補足】`Exclude<..., { kind: 'backgrounded' }>` はユニオン型から backgrounded を除いた型。
 */
export function shellOutputBody(
  data: Exclude<ShellToolExecutionData, { kind: 'backgrounded' }>,
): string {
  return data.persistedOutput
    ? formatPersistedShellOutput(data.persistedOutput)
    : data.stdout;
}

// 【補足】表示用の出力テキスト。バックグラウンド化した場合は起動直後の出力、
// それ以外は本体（空なら "(Command produced no output)"）を返す。
export function formatShellExecutionOutput(
  data: ShellToolExecutionData,
): string {
  if (data.kind === 'backgrounded') {
    return data.initialOutput.trim();
  }
  const body = shellOutputBody(data);
  return data.persistedOutput ? body : normalizeInlineShellOutput(body);
}

/**
 * Prepends the deterministic process status to model-facing content. Also used
 * to restore it after lossy output summarization, hence the `startsWith` guard
 * inside `prependShellExitStatus`.
 *
 * 日本語
 * モデル向け内容の先頭に、決定的なプロセス状態（終了コードやシグナル）を付け加える。
 * 情報が欠落しうる出力要約（summarization）の後で状態を復元する用途にも使うため、
 * `prependShellExitStatus` 内部に `startsWith` による二重付与防止のガードがある。
 * 【補足】失敗（isError）でなければ何もしない。
 */
export function prependCompletedShellFailureStatus(
  content: string,
  data: CompletedShellToolExecutionData,
): string {
  if (!data.isError) return content;
  return prependShellExitStatus(content, data.exitCode, data.signal);
}

export function formatCompletedShellModelContent(
  data: CompletedShellToolExecutionData,
): string {
  // Preserve the shell's merged output verbatim. Process status is a prefix;
  // display labels and process IDs belong to UI/structured metadata, not the
  // model-facing command output. With no output at all, the interpretation is
  // the only thing left to say.
  //
  // 日本語
  // シェルの（stdout/stderr が混ざった）出力はそのまま保持する。プロセス状態は先頭に付ける。
  // 表示用ラベルやプロセス ID は UI/構造化メタデータに属するもので、モデル向けのコマンド出力には含めない。
  // 出力がまったく無い場合は、終了コードの解釈（returnCodeInterpretation）だけが伝えるべき内容になる。
  // 【補足】出力があれば「本体 → stderr → 解釈」、無ければ「解釈 → stderr」の順に、空要素を除いて改行連結する。
  const body = shellOutputBody(data);
  const parts = body
    ? [body, data.stderr, data.returnCodeInterpretation]
    : [data.returnCodeInterpretation, data.stderr];

  return prependCompletedShellFailureStatus(
    parts.filter(Boolean).join('\n'),
    data,
  );
}

/** 读取原始日志最后 4 KiB，边界处不拆开 UTF-8 字符。 （元のログの末尾 4 KiB を読む。境界で UTF-8 文字を分断しない） */
// 【補足】ファイル末尾から最大 SHELL_OUTPUT_PREVIEW_MAX_BYTES バイトを読む。読み始め位置が
// マルチバイト文字の途中だった場合、UTF-8 の継続バイト（ビットパターン 10xxxxxx、つまり
// `(byte & 0xc0) === 0x80`）を読み飛ばして、文字の先頭から decode する（文字化け防止）。
async function readUtf8TailPreview(sourcePath: string): Promise<string> {
  const handle = await fsPromises.open(sourcePath, 'r');
  try {
    const { size } = await handle.stat();
    const buffer = Buffer.alloc(Math.min(size, SHELL_OUTPUT_PREVIEW_MAX_BYTES));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, Math.max(0, size - buffer.length));
    let start = 0;
    while (start < bytesRead && (buffer[start] & 0xc0) === 0x80) start++;
    return buffer.subarray(start, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
}

// 【補足】Node.js のファイル系エラーが持つ code（'EXDEV' など）を安全に取り出す。
function errorCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error
    ? String(error.code)
    : undefined;
}

// 【補足】sourcePath の先頭 maxBytes バイトを destinationPath にアトミック（途中状態が見えない形）に
// コピーし、成功したら元ファイルを削除する。手順:
//   1. 一意な一時ファイル（.tmp-<pid>-<uuid>）を 'wx'（既存なら失敗）・権限 0600 で作る。
//   2. 64 KiB ずつ読み書きし、maxBytes に達するか EOF で止める。
//   3. sync() でディスクへ確実に書き出し、両ファイルを閉じる。
//   4. link() で一時ファイルを本来の名前に「公開」し、一時ファイルと元ファイルを削除する。
// 失敗時は一時ファイルを掃除してからエラーを再送出する。
async function copyFilePrefixAtomically(
  sourcePath: string,
  destinationPath: string,
  maxBytes: number,
): Promise<void> {
  const temporaryPath = `${destinationPath}.tmp-${process.pid}-${randomUUID()}`;
  const source = await fsPromises.open(sourcePath, 'r');
  let destination: fsPromises.FileHandle | undefined;
  let sourceClosed = false;

  try {
    destination = await fsPromises.open(temporaryPath, 'wx', 0o600);
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let offset = 0;
    while (offset < maxBytes) {
      const length = Math.min(buffer.length, maxBytes - offset);
      const { bytesRead } = await source.read(buffer, 0, length, offset);
      if (bytesRead === 0) break;
      await destination.writeFile(buffer.subarray(0, bytesRead));
      offset += bytesRead;
    }
    await destination.sync();
    await destination.close();
    destination = undefined;
    // Windows cannot unlink an open source file. Close it before publishing
    // the destination and performing best-effort source cleanup.
    // Windows では開いたままのファイルを削除（unlink）できない。そのため、出力先を公開して
    // 元ファイルをベストエフォートで掃除する前に、元ファイルを閉じておく。
    await source.close();
    sourceClosed = true;

    // link() is an exclusive, atomic publication step and fails if a target
    // unexpectedly already exists.
    // link() は排他的かつアトミックな公開手段で、出力先が予期せず既に存在する場合は失敗する
    // （rename と違って既存ファイルを上書きしない）。
    await fsPromises.link(temporaryPath, destinationPath);
    await fsPromises.unlink(temporaryPath).catch(() => undefined);
    await fsPromises.unlink(sourcePath).catch(() => undefined);
  } catch (error) {
    await destination?.close().catch(() => undefined);
    await fsPromises.unlink(temporaryPath).catch(() => undefined);
    throw error;
  } finally {
    if (!sourceClosed) await source.close();
  }
}

export interface PersistShellOutputOptions {
  sourcePath: string;
  originalSizeBytes: number;
  projectTempDir: string;
  sessionId: string;
  /** Initial bounded, decoded Bash output, used for the preview's head. （サイズ上限付きで読み込み・デコード済みの Bash 出力の冒頭。プレビューの先頭部分に使う） */
  output: string;
}

/**
 * Promote a foreground task output file into session-managed tool output.
 * Persistence errors are deliberately left to the caller: command execution
 * has already completed and must not be converted into an execution failure.
 *
 * 日本語
 * フォアグラウンド実行で作られたタスク出力ファイルを、セッション管理下のツール出力へ昇格（移動）させる。
 * 保存処理のエラーはあえて呼び出し側に任せている: コマンド実行自体は既に完了しており、
 * 保存失敗を「コマンド実行の失敗」に変えてはいけないため。
 *
 * 【補足】処理の流れ:
 *   1. <projectTempDir>/<TOOL_OUTPUTS_DIR>/session-<sessionId> を権限 0700 で作成する
 *      （他ユーザーから読めないようにするため。既存ディレクトリにも chmod し直す）。
 *   2. 元ファイル名から安全なファイル名を作る（記号を除去、拡張子が無ければ .output）。
 *   3. プレビュー作成: 出力が大きければ「先頭（output から）+ 省略マーカー + 末尾（ファイル末尾から）」
 *      を SHELL_PERSISTED_PREVIEW_CHARS 文字以内で組み立てる。
 *   4. 保存: 上限以内ならハードリンクで移動（コピー不要で高速）。別ファイルシステム（EXDEV）や
 *      リンク非対応（EPERM/ENOTSUP 等）ならコピーにフォールバック。上限超過なら先頭だけコピーして truncated=true。
 *   5. 保存ファイルを 0600 にして、情報を返す。
 * 呼び出し元は ./shell.ts（フォアグラウンド実行の出力が大きすぎた場合）。
 */
export async function persistShellOutput(
  options: PersistShellOutputOptions,
): Promise<PersistedShellOutput> {
  const { sourcePath, originalSizeBytes, projectTempDir, sessionId, output } = options;
  const safeSession = sanitizeFilenamePart(sessionId);
  const toolOutputDir = path.join(
    projectTempDir,
    TOOL_OUTPUTS_DIR,
    `session-${safeSession}`,
  );
  await fsPromises.mkdir(toolOutputDir, { recursive: true, mode: 0o700 });
  await fsPromises.chmod(toolOutputDir, 0o700);

  const sourceBaseName = path.basename(sourcePath);
  const sourceExtension = path
    .extname(sourceBaseName)
    .replace(/[^a-zA-Z0-9.]/g, '');
  const sourceStem = sanitizeFilenamePart(
    path.basename(sourceBaseName, path.extname(sourceBaseName)),
  );
  const baseName = `${sourceStem || 'shell-output'}${sourceExtension || '.output'}`;
  const destinationPath = path.join(toolOutputDir, baseName);
  let preview = output;
  const tailPreview = await readUtf8TailPreview(sourcePath);
  // The foreground read is bounded in bytes. Trimming can leave a short or
  // empty head even when the unread portion contains useful trailing output.
  // フォアグラウンドでの読み取りはバイト数で上限がある。前後の空白除去（trim）の結果、先頭部分が
  // 短く（あるいは空に）なっても、未読部分の末尾に有用な出力が含まれている場合がある。
  // 【補足】そのため先頭と末尾を半分ずつの予算で切り出して連結する。切れ目が UTF-16 の
  // サロゲートペア（絵文字など 2 コード単位の文字）の途中にならないよう、headEnd/tailStart を 1 つずらす。
  if (originalSizeBytes > SHELL_INLINE_OUTPUT_MAX_BYTES ||
      output.length > SHELL_PERSISTED_PREVIEW_CHARS) {
    const marker = '\n… middle omitted …\n';
    const headBudget = Math.floor(
      (SHELL_PERSISTED_PREVIEW_CHARS - marker.length) / 2,
    );
    const tailBudget = SHELL_PERSISTED_PREVIEW_CHARS - marker.length - headBudget;
    let headEnd = headBudget;
    const headLast = output.charCodeAt(headEnd - 1);
    if (headLast >= 0xd800 && headLast <= 0xdbff) headEnd--;
    let tailStart = Math.max(0, tailPreview.length - tailBudget);
    const tailFirst = tailPreview.charCodeAt(tailStart);
    if (tailFirst >= 0xdc00 && tailFirst <= 0xdfff) tailStart++;
    preview = output.slice(0, headEnd) + marker + tailPreview.slice(tailStart);
  }
  const savedSizeBytes = Math.min(
    originalSizeBytes,
    SHELL_PERSISTED_OUTPUT_MAX_BYTES,
  );
  const truncated = originalSizeBytes > SHELL_PERSISTED_OUTPUT_MAX_BYTES;

  if (!truncated) {
    try {
      // Hard-link publication is atomic, does not overwrite, and avoids a
      // second full-size disk copy on the common same-filesystem path.
      // ハードリンクによる公開はアトミックで、上書きもせず、よくある「同一ファイルシステム」の
      // ケースでは 2 つ目のフルサイズのディスクコピーを作らずに済む。
      // 【補足】下の catch では、リンクできない環境のエラーコードのときだけコピーにフォールバックし、
      // それ以外（例: 出力先が既に存在 EEXIST）は呼び出し側へ再送出する。
      await fsPromises.link(sourcePath, destinationPath);
      await fsPromises.unlink(sourcePath).catch(() => undefined);
    } catch (error) {
      if (
        !new Set(['EXDEV', 'EPERM', 'ENOTSUP', 'EOPNOTSUPP']).has(
          errorCode(error) ?? '',
        )
      ) {
        throw error;
      }
      await copyFilePrefixAtomically(
        sourcePath,
        destinationPath,
        savedSizeBytes,
      );
    }
  } else {
    await copyFilePrefixAtomically(
      sourcePath,
      destinationPath,
      SHELL_PERSISTED_OUTPUT_MAX_BYTES,
    );
  }

  await fsPromises.chmod(destinationPath, 0o600);
  return {
    path: destinationPath,
    originalSizeBytes,
    savedSizeBytes,
    truncated,
    preview,
    tailPreview,
  };
}
