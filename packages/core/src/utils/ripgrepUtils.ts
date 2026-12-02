/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 高速な検索ツール ripgrep（rg コマンド）の検出・健全性確認・実行を担う。
// 1. どの rg を使うか決める（PATH 上のシステム rg を優先し、ダメならパッケージ同梱の vendor/ripgrep の rg）
// 2. 実際に検索できるかを小さな検索（プローブ）で確認し、結果をキャッシュする
// 3. 子プロセスとして rg を実行し、タイムアウト・出力上限・中断・スレッド生成失敗（EAGAIN）を分類する
//    EAGAIN の場合だけ、スレッド数 1 で 1 回だけ再試行する
// 主な呼び出し元: packages/core/src/tools/ripGrep.ts（GrepTool の runRipgrep）、
// packages/core/src/config/config.ts、packages/cli/src/ui/commands/doctorChecks.ts、
// packages/cli/src/utils/userStartupWarnings.ts（canUseRipgrep）。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fsPromises from 'node:fs/promises';
import { resolveBundleDir } from './bundlePaths.js';
import { fileExists } from './fileUtils.js';
import { execCommand, isCommandAvailable } from './shell-utils.js';
import { createDebugLogger } from './debugLogger.js';

const debugLogger = createDebugLogger('RIPGREP');

// 【補足】定数: 出力バッファ上限（約 20MB）、プローブのタイムアウト（5 秒）、通常実行のタイムアウト
// （10 秒、WSL では 60 秒）、プローブで検索させる固定文字列。
const RIPGREP_COMMAND = 'rg';
const RIPGREP_BUFFER_LIMIT = 20_000_000; // Keep buffers aligned with the original bundle. （バッファサイズは元のバンドルと揃えておく）
const RIPGREP_TEST_TIMEOUT_MS = 5_000;
const RIPGREP_PROBE_TEXT = 'qwen-ripgrep-probe';
// The options every GrepTool search uses, with only synthetic stdin as input.
// A wrapper can answer --version without accepting a search invocation.
// GrepTool の検索が必ず使うオプション一式で、入力は合成した標準入力だけにしたもの。
// ラッパーは --version には応答できても、検索の呼び出しは受け付けないことがあるため。
// 【補足】最後の '-' は「標準入力を検索対象にする」の意味。プローブ文字列を stdin に流し、一致が返るか確認する。
const RIPGREP_SEARCH_PROBE_ARGS = [
  '--json',
  '--no-messages',
  '--path-separator',
  '/',
  '--ignore-case',
  '--regexp',
  `^${RIPGREP_PROBE_TEXT}$`,
  '--threads',
  '4',
  '--',
  '-',
];
const RIPGREP_RUN_TIMEOUT_MS = 10_000;
const RIPGREP_WSL_TIMEOUT_MS = 60_000;

// 【補足】RipgrepMode: 'builtin'＝同梱バイナリ、'system'＝PATH 上の rg。
// RipgrepFailureKind: 失敗の種類（eagain＝スレッド生成失敗、timeout、max_buffer＝出力上限超過、
// exit＝非 0 終了、spawn＝起動失敗）。
export type RipgrepMode = 'builtin' | 'system';

export type RipgrepFailureKind =
  | 'eagain'
  | 'timeout'
  | 'max_buffer'
  | 'exit'
  | 'spawn';

// 【補足】実行結果に付ける復旧情報（どの rg を使ったか、再試行したか、その成否、失敗種別）。テレメトリー等で利用。
export interface RipgrepRecoveryMetadata {
  selectionMode: RipgrepMode;
  retryTriggered: boolean;
  retrySucceeded?: boolean;
  failureKind?: RipgrepFailureKind;
}

// 【補足】選択された rg（モードと、実行するコマンド名またはフルパス）。
interface RipgrepSelection {
  mode: RipgrepMode;
  command: string;
}

// 【補足】健全性確認の結果キャッシュ。
interface RipgrepHealth {
  working: boolean;
  lastTested: number;
  selection: RipgrepSelection;
}

export interface RipgrepRunResult {
  /**
   * The stdout output from ripgrep
   *
   * 日本語
   * ripgrep の標準出力
   */
  stdout: string;
  /**
   * Whether ripgrep produced only partial results because execution did not
   * complete.
   *
   * 日本語
   * 実行が完了しなかったために ripgrep が部分的な結果しか出していないかどうか。
   */
  incomplete: boolean;
  /**
   * Any error that occurred during execution (non-fatal errors like no matches won't populate this)
   *
   * 日本語
   * 実行中に発生したエラー（一致なしのような致命的でないエラーではここは設定されない）
   */
  error?: Error;
  recovery: RipgrepRecoveryMetadata;
}

// 【補足】1 回の実行（試行）の内部結果。canceled は中断されたかどうか。
interface RipgrepAttemptResult {
  stdout: string;
  incomplete: boolean;
  canceled: boolean;
  error?: Error;
  failureKind?: RipgrepFailureKind;
}

// 【補足】child_process のエラーは code（終了コードまたはエラーコード文字列）と signal を持つので、
// 交差型（&）で Error に付け足した型として扱う。
type RipgrepProcessError = Error & {
  code?: string | number | undefined | null;
  signal?: string | null;
};

// 【補足】モジュールレベルのキャッシュ（プロセス内で 1 回だけ検出するため）:
// - cachedSelections: useBuiltin の true/false ごとの選択結果
// - cachedHealth: 直近の健全性確認の結果
// - macSigningAttempted: macOS でのコード署名処理を 1 回だけ行うためのフラグ
const cachedSelections = new Map<boolean, RipgrepSelection>();
let cachedHealth: RipgrepHealth | null = null;
let macSigningAttempted = false;

// 【補足】テスト専用: キャッシュをリセットする（名前の先頭 _ はテスト用であることを示す慣習）。
export function _resetRipgrepUtilsCachesForTest(): void {
  cachedSelections.clear();
  cachedHealth = null;
  macSigningAttempted = false;
}

// 【補足】WSL（Windows Subsystem for Linux）上ではファイルアクセスが遅いため、タイムアウトを長くする。
// 環境変数 WSL_INTEROP の存在で WSL を判定している。
function wslTimeout(): number {
  return process.platform === 'linux' && process.env['WSL_INTEROP']
    ? RIPGREP_WSL_TIMEOUT_MS
    : RIPGREP_RUN_TIMEOUT_MS;
}

// Resolved at module load to the directory that should anchor sibling-asset
// lookups (here: the vendored ripgrep binary copied to `dist/vendor/`). See
// `resolveBundleDir` for the rationale behind stripping a trailing `chunks/`
// segment when this module is hoisted into a shared esbuild chunk.
//
// `__filename` is needed separately by `getBuiltinRipgrep` to decide whether
// it's running from source / transpiled / bundled output (each requires a
// different `..`-traversal count). It is NOT just `path.join(__dirname,
// basename)` because in bundled mode esbuild rewrites every bare `__filename`
// reference to `__qwen_filename` (the shim chunk's path), which would make
// the heuristic always pick `levelsUp = 0` by accident; the explicit local
// shadow keeps the lookup correct in source/transpiled/dev modes too, where
// node ESM leaves `__filename` undefined.
//
// 日本語
// モジュール読み込み時に、隣接するアセットを探す基準となるディレクトリ（ここでは `dist/vendor/` に
// コピーされた同梱の ripgrep バイナリ）へ解決する。このモジュールが esbuild の共有チャンクに
// 巻き上げられた場合に末尾の `chunks/` セグメントを取り除く理由は `resolveBundleDir` を参照。
//
// `__filename` は、ソース / トランスパイル済み / バンドル済みのどれで実行されているか（それぞれ
// 必要な `..` の遡り回数が異なる）を判断するために `getBuiltinRipgrep` が別途必要とする。これは単なる
// `path.join(__dirname, basename)` ではない。バンドルモードでは esbuild がすべての素の `__filename`
// 参照を `__qwen_filename`（shim チャンクのパス）に書き換えるので、ヒューリスティックが誤って常に
// `levelsUp = 0` を選んでしまうためである。明示的にローカル変数で覆い隠すことで、node の ESM が
// `__filename` を未定義のままにするソース/トランスパイル/開発モードでも正しく探索できる。
// 【補足】ESM（import/export 形式のモジュール）では CommonJS の __filename / __dirname が使えないため、
// import.meta.url（このファイルの file:// URL）から自前で作る。
const __filename = fileURLToPath(import.meta.url);
const __dirname = resolveBundleDir(import.meta.url);

type Platform = 'darwin' | 'linux' | 'win32';
type Architecture = 'x64' | 'arm64';

/**
 * Maps process.platform values to vendor directory names
 *
 * 日本語
 * process.platform の値を vendor ディレクトリ名に対応付ける（未対応のプラットフォームなら undefined）
 */
function getPlatformString(platform: string): Platform | undefined {
  switch (platform) {
    case 'darwin':
    case 'linux':
    case 'win32':
      return platform;
    default:
      return undefined;
  }
}

/**
 * Maps process.arch values to vendor directory names
 *
 * 日本語
 * process.arch の値を vendor ディレクトリ名に対応付ける（未対応のアーキテクチャなら undefined）
 */
function getArchitectureString(arch: string): Architecture | undefined {
  switch (arch) {
    case 'x64':
    case 'arm64':
      return arch;
    default:
      return undefined;
  }
}

/**
 * Returns the path to the bundled ripgrep binary for the current platform
 *
 * 日本語
 * 現在のプラットフォーム用の同梱 ripgrep バイナリのパスを返す。
 * 【補足】例: <パッケージルート>/vendor/ripgrep/x64-linux/rg。ファイルが実在するかはここでは確認しない。
 * @returns The path to the bundled ripgrep binary, or null if not available （同梱 ripgrep バイナリのパス。利用できなければ null）
 */
export function getBuiltinRipgrep(): string | null {
  const platform = getPlatformString(process.platform);
  const arch = getArchitectureString(process.arch);

  if (!platform || !arch) {
    return null;
  }

  const binaryName = platform === 'win32' ? 'rg.exe' : 'rg';

  // Determine levels to traverse up to reach package root where vendor/ lives:
  // - Bundle (dist/index.js): vendor copied into dist/, 0 levels
  // - Source (src/utils/*.ts): 2 levels up
  // - Transpiled (dist/src/utils/*.js): 3 levels up
  //
  // 日本語
  // vendor/ があるパッケージルートまで何階層遡るかを決める:
  // - バンドル（dist/index.js）: vendor は dist/ にコピーされるので 0 階層
  // - ソース（src/utils/*.ts）: 2 階層上
  // - トランスパイル済み（dist/src/utils/*.js）: 3 階層上
  const inSrcUtils = __filename.includes(path.join('src', 'utils'));
  const levelsUp = !inSrcUtils ? 0 : __filename.endsWith('.ts') ? 2 : 3;

  return path.join(
    __dirname,
    ...Array<string>(levelsUp).fill('..'),
    'vendor',
    'ripgrep',
    `${arch}-${platform}`,
    binaryName,
  );
}

/**
 * Restores the exec bit on the bundled ripgrep binary when it is missing.
 *
 * Packing preserves the exec bit only for `bin` entries, so every published
 * `vendor/ripgrep/*\/rg` ships as 0644 (#12679). The managed-update activation
 * path heals its own install (#12673), but a fresh `npm i -g` never runs it,
 * and an activation performed by a launcher that predates that fix heals
 * nothing either — the bundled binary then fails to spawn with EACCES and
 * search silently degrades to system rg or the JS grep tool.
 *
 * Best-effort and metadata-only: an install that cannot be chmod'ed (read-only
 * or permission-restricted) keeps the existing fallback behaviour. Callers go
 * through `resolveRipgrep`, which caches its selection, so this stats the
 * binary once per process and never on the search hot path.
 *
 * 日本語
 * 同梱の ripgrep バイナリに実行ビットが無い場合に復元する。
 *
 * パッケージングでは `bin` エントリにしか実行ビットが保持されないので、公開された
 * `vendor/ripgrep/*\/rg` はすべて 0644 で配布されてしまう（#12679）。マネージド更新の有効化処理は
 * 自身のインストールを修復する（#12673）が、新規の `npm i -g` ではその処理が走らず、その修正より古い
 * ランチャーが行った有効化も何も修復しない — その結果、同梱バイナリは EACCES で起動に失敗し、
 * 検索は黙ってシステムの rg か JS 実装の grep ツールに劣化する。
 *
 * ベストエフォートでメタデータのみを変更する: chmod できないインストール（読み取り専用や権限制限付き）は
 * 既存のフォールバック動作のまま。呼び出し元は選択結果をキャッシュする `resolveRipgrep` を経由するので、
 * バイナリの stat はプロセスごとに 1 回だけで、検索のホットパスでは決して行わない。
 */
async function ensureBundledRipgrepExecutable(
  binaryPath: string,
): Promise<void> {
  // Windows synthesizes mode bits and always reports the binary as executable.
  // Windows はモードビットを合成しており、バイナリを常に実行可能として報告する。
  if (process.platform === 'win32') return;

  try {
    // 【補足】0o111 は所有者・グループ・その他の実行ビット。どれか立っていれば何もしない。0o755 は rwxr-xr-x。
    const stats = await fsPromises.stat(binaryPath);
    if ((stats.mode & 0o111) !== 0) return;
    await fsPromises.chmod(binaryPath, 0o755);
    debugLogger.info(
      `Restored the missing exec bit on bundled ripgrep at ${binaryPath}.`,
    );
  } catch (error) {
    debugLogger.warn(
      `Could not restore the exec bit on bundled ripgrep at ${binaryPath}: ${error}`,
    );
  }
}

// 【補足】PATH 上に rg コマンドがあればシステム版として選択する。確認自体が失敗したら例外を投げる。
async function resolveSystemRipgrep(): Promise<RipgrepSelection | null> {
  const { available, error } = isCommandAvailable(RIPGREP_COMMAND);
  if (available) {
    return { mode: 'system', command: RIPGREP_COMMAND };
  }
  if (error) {
    throw error;
  }
  return null;
}

// 【補足】同梱バイナリが実在すれば（必要なら実行ビットを直して）同梱版として選択する。
async function resolveBuiltinRipgrep(): Promise<RipgrepSelection | null> {
  const rgPath = getBuiltinRipgrep();
  if (rgPath && (await fileExists(rgPath))) {
    await ensureBundledRipgrepExecutable(rgPath);
    return { mode: 'builtin', command: rgPath };
  }
  return null;
}

// 【補足】選択結果を useBuiltin ごとにキャッシュして、そのまま返す。
function cacheSelection(
  useBuiltin: boolean,
  selection: RipgrepSelection,
): RipgrepSelection {
  cachedSelections.set(useBuiltin, selection);
  return selection;
}

/**
 * Checks if ripgrep binary exists and returns its path
 *
 * 日本語
 * ripgrep バイナリが存在するか確認し、そのパスを返す。
 * 【注意: 実装との差異】@returns には「パス（文字列）を返す」とあるが、実際の戻り値は
 * RipgrepSelection オブジェクト（mode と command）または null である。
 * @param useBuiltin If true, prefers a PATH `rg` and uses the bundled binary
 *                   when system ripgrep cannot be located. If false, only checks
 *                   for system ripgrep. （true なら PATH の `rg` を優先し、システムの ripgrep が見つからなければ同梱バイナリを使う。false ならシステムの ripgrep だけを確認する）
 * @returns The path to ripgrep binary ('rg' or 'rg.exe' for system ripgrep, or full path for bundled), or null if not available （ripgrep バイナリのパス（システム版なら 'rg' または 'rg.exe'、同梱版ならフルパス）。利用できなければ null）
 * @throws {Error} If an error occurs while resolving the ripgrep binary. （ripgrep バイナリの解決中にエラーが起きた場合）
 */
export async function resolveRipgrep(
  useBuiltin: boolean = true,
): Promise<RipgrepSelection | null> {
  // 【補足】手順: 1. キャッシュがあれば返す 2. システム rg を探す 3. useBuiltin なら同梱 rg を探す
  // 4. どちらも無ければ、システム側の確認エラーがあればそれを投げ、無ければ null。
  const cachedSelection = cachedSelections.get(useBuiltin);
  if (cachedSelection) return cachedSelection;

  let systemError: unknown;
  try {
    const system = await resolveSystemRipgrep();
    if (system) return cacheSelection(useBuiltin, system);
  } catch (error) {
    if (!useBuiltin) throw error;
    systemError = error;
  }

  if (!useBuiltin) return null;

  const builtin = await resolveBuiltinRipgrep();
  if (builtin) {
    if (systemError) {
      debugLogger.warn(
        `Could not resolve PATH ripgrep (${systemError}); trying bundled rg.`,
      );
    }
    return cacheSelection(true, builtin);
  }
  if (systemError) throw systemError;
  return null;
}

// execFile's abort callback can run before the child has exited.
// execFile の中断コールバックは、子プロセスが終了する前に実行されることがある。
// 【補足】そのため、子プロセスの 'close' イベントを待ってから Promise を決着させる関数を用意している。
// プローブ（健全性確認）専用で、input があれば標準入力に書き込む。
function probeRipgrepUntilClosed(
  command: string,
  args: string[],
  signal?: AbortSignal,
  input?: string,
): Promise<{ stdout: string; code: number }> {
  return new Promise((resolve, reject) => {
    let output = '';
    let failure: Error | null = null;
    const child = execFile(
      command,
      args,
      {
        encoding: 'utf8',
        timeout: RIPGREP_TEST_TIMEOUT_MS,
        killSignal: 'SIGKILL',
      },
      (error, stdout) => {
        failure = error;
        output = stdout;
      },
    );
    const abort = () => child.kill('SIGKILL');
    child.once('close', (code) => {
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) reject(signal.reason);
      else if (failure) reject(failure);
      else resolve({ stdout: output, code: code ?? 1 });
    });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    if (input !== undefined && child.stdin) {
      // Option rejection can close stdin before the fixture is written.
      // execFile's callback still reports the actual process failure.
      // オプションが拒否されると、テスト入力を書き込む前に stdin が閉じられることがある。
      // 実際のプロセスの失敗は execFile のコールバックが報告するので、stdin のエラーは無視する。
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

// 【補足】rg の --json 出力（1 行 1 JSON イベント）の中に、プローブ文字列に一致した 'match' イベントがあるか判定する。
function hasProbeMatch(stdout: string): boolean {
  return stdout.split('\n').some((line) => {
    try {
      const event = JSON.parse(line) as {
        type?: string;
        data?: { lines?: { text?: string } };
      } | null;
      return (
        event?.type === 'match' &&
        event.data?.lines?.text === `${RIPGREP_PROBE_TEXT}\n`
      );
    } catch {
      return false;
    }
  });
}

/**
 * Ensures that PATH rg can search with the required flags, or that the
 * known bundled binary can execute.
 *
 * 日本語
 * PATH の rg が必要なフラグで検索できること、または既知の同梱バイナリが実行できることを確認する。
 * 【補足】システム版は実際の検索オプションでプローブ検索を行い、同梱版は --version の出力だけを確認する。
 * 成功した結果はキャッシュし、同じコマンドなら次回は確認を省略する。
 * @param selection The ripgrep selection to check. （確認する ripgrep の選択）
 * @throws {Error} If ripgrep is not found or is not healthy. （ripgrep が見つからない、または正常でない場合）
 */
export async function ensureRipgrepHealthy(
  selection: RipgrepSelection,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  if (
    cachedHealth &&
    cachedHealth.selection.command === selection.command &&
    cachedHealth.working
  )
    return;

  let working = false;
  let probeOutput = '';
  let probeCode = -1;
  try {
    const system = selection.mode === 'system';
    const { stdout, code } = system
      ? await probeRipgrepUntilClosed(
          selection.command,
          RIPGREP_SEARCH_PROBE_ARGS,
          signal,
          `${RIPGREP_PROBE_TEXT}\n`,
        )
      : signal
        ? await probeRipgrepUntilClosed(
            selection.command,
            ['--version'],
            signal,
          )
        : await execCommand(selection.command, ['--version'], {
            timeout: RIPGREP_TEST_TIMEOUT_MS,
          });
    probeOutput = stdout;
    probeCode = code;
    working =
      code === 0 &&
      (system ? hasProbeMatch(stdout) : stdout.startsWith('ripgrep'));
    cachedHealth = { working, lastTested: Date.now(), selection };
  } catch (error) {
    cachedHealth = { working: false, lastTested: Date.now(), selection };
    throw error;
  }

  // A clean exit without the expected probe output is not healthy.
  // Carry what it printed, so a wrapper or wrong tool is identifiable.
  // 正常終了しても期待したプローブ出力が無ければ健全ではない。
  // ラッパーや別のツールだと特定できるよう、出力された内容をエラーに含める。
  if (!working) {
    throw new Error(
      `${selection.command} is not a working ripgrep binary (exit ${probeCode}): ${probeOutput.trim() || '(no output)'}`,
    );
  }
}

// 【補足】macOS 専用: 同梱 rg が linker-signed（リンカーによる仮署名）の場合、アドホック署名を付け直し、
// ダウンロード由来の quarantine 属性を外す。Gatekeeper による実行拒否を避けるための処理【推測】。
// プロセス内で 1 回だけ試みる。
export async function ensureMacBinarySigned(
  selection: RipgrepSelection,
): Promise<void> {
  if (process.platform !== 'darwin') return;
  if (macSigningAttempted) return;
  macSigningAttempted = true;

  if (selection.mode !== 'builtin') return;
  const binaryPath = selection.command;

  const inspect = await execCommand('codesign', ['-vv', '-d', binaryPath], {
    preserveOutputOnError: false,
  });
  const alreadySigned =
    inspect.stdout
      ?.split('\n')
      .some((line) => line.includes('linker-signed')) ?? false;
  if (!alreadySigned) return;

  await execCommand('codesign', [
    '--sign',
    '-',
    '--force',
    '--preserve-metadata=entitlements,requirements,flags,runtime',
    binaryPath,
  ]);
  await execCommand('xattr', ['-d', 'com.apple.quarantine', binaryPath]);
}

/**
 * Resolves ripgrep and verifies it actually runs.
 *
 * Default selection prefers a PATH `rg`. The bundled binary is only a
 * fallback, so a system binary that cannot execute the JSON search has to
 * give way to the vendor copy — and a vendor copy that cannot execute (e.g.
 * arm64 kernels with 64K pages, #2676) still has to give way to PATH `rg`.
 *
 * 日本語
 * ripgrep を解決し、実際に動作することを確認する。
 *
 * 既定の選択は PATH の `rg` を優先する。同梱バイナリはフォールバックに過ぎないので、JSON 検索を
 * 実行できないシステムバイナリは vendor のコピーに道を譲る必要がある — 逆に、実行できない vendor の
 * コピー（例: 64K ページの arm64 カーネル、#2676）も PATH の `rg` に道を譲る必要がある。
 */
async function resolveHealthyRipgrep(
  useBuiltin: boolean,
  signal?: AbortSignal,
): Promise<RipgrepSelection | null> {
  signal?.throwIfAborted();
  const selection = await resolveRipgrep(useBuiltin);
  if (!selection) {
    return null;
  }

  try {
    await ensureRipgrepHealthy(selection, signal);
    return selection;
  } catch (error) {
    signal?.throwIfAborted();
    if (!useBuiltin) {
      throw error;
    }

    let fallback: RipgrepSelection | null;
    try {
      fallback =
        selection.mode === 'system'
          ? await resolveBuiltinRipgrep()
          : await resolveSystemRipgrep();
    } catch (fallbackError) {
      signal?.throwIfAborted();
      debugLogger.warn(
        `Could not resolve a fallback ripgrep: ${fallbackError}`,
      );
      throw error;
    }
    if (!fallback) {
      throw error;
    }

    debugLogger.warn(
      `${selection.mode} ripgrep at ${selection.command} is unusable (${error}); trying ${fallback.mode} rg.`,
    );

    try {
      await ensureRipgrepHealthy(fallback, signal);
    } catch (fallbackError) {
      signal?.throwIfAborted();
      // The preferred selection is the root cause, but keep the other
      // probe visible or it is lost entirely.
      // 根本原因は優先した方の選択だが、もう一方のプローブ結果も見えるようにしておかないと完全に失われてしまう。
      debugLogger.warn(
        `${fallback.mode} ripgrep is unusable as well: ${fallbackError}`,
      );
      throw error;
    }

    return cacheSelection(true, fallback);
  }
}

/**
 * Checks if ripgrep binary is available
 *
 * 日本語
 * ripgrep バイナリが利用可能かを確認する。
 * @param useBuiltin If true, prefers a healthy PATH `rg` and falls back to the
 *                   bundled binary. If false, only checks for system ripgrep. （true なら健全な PATH の `rg` を優先し、同梱バイナリにフォールバックする。false ならシステムの ripgrep だけを確認する）
 * @returns True if ripgrep is available, false otherwise. （ripgrep が利用可能なら true、そうでなければ false）
 * @throws {Error} If an error occurs while resolving the ripgrep binary. （ripgrep バイナリの解決中にエラーが起きた場合）
 */
export async function canUseRipgrep(
  useBuiltin: boolean = true,
  signal?: AbortSignal,
): Promise<boolean> {
  const selection = await resolveHealthyRipgrep(useBuiltin, signal);
  return selection !== null;
}

// 【補足】子プロセスのエラーから code を取り出す（数値の終了コードか、'ENOENT' のような文字列）。
function errorCodeOf(
  error: RipgrepProcessError,
): string | number | undefined | null {
  return error.code;
}

// 【補足】中断シグナルによって止められた実行かを判定する。
function isCanceledRipgrepExecution(
  error: RipgrepProcessError,
  signal?: AbortSignal,
): boolean {
  return (
    signal?.aborted === true ||
    error.name === 'AbortError' ||
    errorCodeOf(error) === 'ABORT_ERR'
  );
}

// 【補足】stderr の内容から「ワーカースレッドを作れなかった（EAGAIN）」失敗かを判定する。
// コンテナなどでスレッド数やプロセス数の制限が厳しい環境で起こる。
function isRipgrepThreadEagain(stderr: string): boolean {
  const lower = stderr.toLowerCase();
  // `os error 11` is the stable errno marker from ripgrep's worker creation
  // path; generic resource-unavailable text still needs thread context.
  // `os error 11` は ripgrep のワーカー生成経路が出す安定した errno の目印。一般的な
  // 「リソースが一時的に利用できない」という文言は、スレッドの文脈と合わせて判断する必要がある。
  if (lower.includes('os error 11')) {
    return true;
  }

  const mentionsThread = lower.includes('thread') || lower.includes('worker');
  const mentionsEagain =
    lower.includes('resource temporarily unavailable') ||
    lower.includes('eagain');
  return mentionsThread && mentionsEagain;
}

// 【補足】引数の `--threads 4` を `--threads 1` に置き換えたコピーを返す。該当が無ければ null。
function withSingleRipgrepThread(args: string[]): string[] | null {
  // Only rewrite the exact pair generated by RipGrepTool so retry stays local
  // to this narrow recovery path and never mutates the caller's argument list.
  // RipGrepTool が生成する正確な組み合わせだけを書き換え、再試行をこの狭い復旧経路の中に
  // 閉じ込めて、呼び出し元の引数リストを決して変更しないようにする。
  const threadsIndex = args.findIndex(
    (arg, index) => arg === '--threads' && args[index + 1] === '4',
  );
  if (threadsIndex === -1) {
    return null;
  }

  const retryArgs = [...args];
  retryArgs[threadsIndex + 1] = '1';
  return retryArgs;
}

// 【補足】出力の最後の行（書きかけかもしれない行）を捨てる。
function dropPossiblyIncompleteLastLine(stdout: string): string {
  // Timeout and maxBuffer termination can leave the final buffered line
  // incomplete; keep only lines ripgrep had fully written.
  // タイムアウトや maxBuffer による強制終了では、最後にバッファされた行が不完全なまま残ることがある。
  // ripgrep が完全に書き終えた行だけを残す。
  if (stdout.length === 0) return stdout;
  const lines = stdout.split('\n');
  lines.pop();
  return lines.join('\n');
}

// 【補足】rg の実行エラーを分類する。判定順: 中断 → EAGAIN（stderr で確認）→ 出力上限超過 →
// SIGTERM（execFile の timeout による強制終了）→ 文字列のエラーコード（起動失敗）→ それ以外は非 0 終了。
function classifyRipgrepError(
  error: RipgrepProcessError,
  stderr: string,
  signal?: AbortSignal,
): { failureKind?: RipgrepFailureKind; canceled: boolean } {
  const canceled = isCanceledRipgrepExecution(error, signal);
  if (canceled) {
    return { canceled };
  }

  const errorCode = errorCodeOf(error);
  // Stderr-confirmed worker failures are recoverable; plain numeric exits are
  // not, even if ripgrep uses the same non-zero exit code.
  // stderr で確認できたワーカーの失敗は回復可能だが、単なる数値の終了コードは、たとえ ripgrep が
  // 同じ非 0 の終了コードを使っていても回復可能とはみなさない。
  if (isRipgrepThreadEagain(stderr)) {
    return { failureKind: 'eagain', canceled: false };
  }
  if (errorCode === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
    return { failureKind: 'max_buffer', canceled: false };
  }
  if (error.signal === 'SIGTERM') {
    return { failureKind: 'timeout', canceled: false };
  }
  if (typeof errorCode === 'string') {
    return { failureKind: 'spawn', canceled: false };
  }

  return { failureKind: 'exit', canceled: false };
}

// 【補足】途中で強制終了された（中断・タイムアウト・出力上限）場合だけ、最後の行を捨てる必要がある。
function shouldDropLastLine(
  failureKind: RipgrepFailureKind | undefined,
  canceled: boolean,
): boolean {
  return canceled || failureKind === 'timeout' || failureKind === 'max_buffer';
}

// 【補足】復旧情報オブジェクトを組み立てる。undefined の項目はプロパティ自体を付けない
// （【推測】テストの toEqual 比較やテレメトリー出力で余計なキーを出さないため。
// packages/core の tsconfig では exactOptionalPropertyTypes は有効になっていない）。
function createRecoveryMetadata(
  selection: RipgrepSelection,
  options: {
    retryTriggered: boolean;
    retrySucceeded?: boolean;
    failureKind?: RipgrepFailureKind;
  },
): RipgrepRecoveryMetadata {
  const recovery: RipgrepRecoveryMetadata = {
    selectionMode: selection.mode,
    retryTriggered: options.retryTriggered,
  };
  if (options.retrySucceeded !== undefined) {
    recovery.retrySucceeded = options.retrySucceeded;
  }
  if (options.failureKind !== undefined) {
    recovery.failureKind = options.failureKind;
  }
  return recovery;
}

// 【補足】内部の試行結果を、公開用の RipgrepRunResult に変換する。
function toRunResult(
  attempt: RipgrepAttemptResult,
  recovery: RipgrepRecoveryMetadata,
): RipgrepRunResult {
  const result: RipgrepRunResult = {
    stdout: attempt.stdout,
    incomplete: attempt.incomplete,
    recovery,
  };
  if (attempt.error !== undefined) {
    result.error = attempt.error;
  }
  return result;
}

// 【補足】rg を子プロセスとして 1 回実行し、結果を必ず resolve（reject しない）で返す。
// execFile のコールバック・同期例外・'error' イベントのどれで失敗が報告されても、結果は 1 回だけ確定させる。
async function runRipgrepOnce(
  selection: RipgrepSelection,
  args: string[],
  signal?: AbortSignal,
): Promise<RipgrepAttemptResult> {
  return new Promise<RipgrepAttemptResult>((resolve) => {
    let settled = false;
    // execFile can report the same failure through both the callback and the
    // child "error" event; recovery decisions must see exactly one result.
    // execFile は同じ失敗をコールバックと子プロセスの "error" イベントの両方で報告することがある。
    // 復旧の判断には結果がちょうど 1 つだけ見えなければならない。
    const settle = (result: RipgrepAttemptResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    let child: ChildProcess;
    try {
      child = execFile(
        selection.command,
        args,
        {
          maxBuffer: RIPGREP_BUFFER_LIMIT,
          timeout: wslTimeout(),
          signal,
        },
        (error, stdout = '', stderr = '') => {
          const stdoutText = stdout.toString();
          const stderrText = stderr.toString();
          if (!error) {
            settle({
              stdout: stdoutText,
              incomplete: false,
              canceled: false,
            });
            return;
          }

          const errorCode = errorCodeOf(error);
          // ripgrep's contract: exit 1 means "no matches AND no error". It
          // never carries matches, but under --json it still emits a trailing
          // summary event on stdout, so stdout emptiness cannot gate this.
          // ripgrep の取り決め: 終了コード 1 は「一致なし かつ エラーなし」を意味する。一致を含むことは
          // 決してないが、--json では末尾に要約イベントを標準出力へ出すので、標準出力が空かどうかでは判定できない。
          if (errorCode === 1 && stderrText.trim() === '') {
            settle({
              stdout: stdoutText,
              incomplete: false,
              canceled: false,
            });
            return;
          }

          const { failureKind, canceled } = classifyRipgrepError(
            error,
            stderrText,
            signal,
          );
          // 【補足】途中まで出力がある失敗なら「不完全な結果」として扱い、強制終了系では最後の行を捨てる。
          const incomplete =
            (shouldDropLastLine(failureKind, canceled) ||
              failureKind === 'eagain' ||
              failureKind === 'exit') &&
            stdoutText.trim().length > 0;
          const partialOutput = shouldDropLastLine(failureKind, canceled)
            ? dropPossiblyIncompleteLastLine(stdoutText)
            : stdoutText;

          if (failureKind === 'timeout' || failureKind === 'max_buffer') {
            debugLogger.warn(
              `ripgrep exited abnormally (signal=${error.signal} code=${error.code}) with stderr:\n${stderrText.trim() || '(empty)'}`,
            );
          }

          settle({
            stdout: partialOutput,
            incomplete,
            canceled,
            error,
            ...(failureKind !== undefined ? { failureKind } : {}),
          });
        },
      );
    } catch (error) {
      const normalizedError =
        error instanceof Error ? error : new Error(String(error));
      settle({
        stdout: '',
        incomplete: false,
        canceled: false,
        error: normalizedError,
        failureKind: 'spawn',
      });
      return;
    }

    child.on('error', (error) => {
      const canceled = isCanceledRipgrepExecution(error, signal);
      const result: RipgrepAttemptResult = {
        stdout: '',
        incomplete: false,
        canceled,
        error,
      };
      if (!canceled) {
        result.failureKind = 'spawn';
      }
      settle(result);
    });
  });
}

/**
 * Runs ripgrep with the provided arguments
 *
 * 日本語
 * 指定の引数で ripgrep を実行する。
 * 【補足】処理の流れ: 健全な rg を選ぶ → 1 回実行 → EAGAIN（スレッド生成失敗）で中断でもなければ、
 * `--threads 1` に変えて 1 回だけ再試行 → 結果に復旧情報を付けて返す。
 * 呼び出し元: packages/core/src/tools/ripGrep.ts（GrepTool の検索実行）。
 * @param args The arguments to pass to ripgrep （ripgrep に渡す引数）
 * @param signal The signal to abort the ripgrep process （ripgrep プロセスを中断するためのシグナル）
 * @param useBuiltin Whether to allow the bundled ripgrep when PATH `rg` is missing or unusable （PATH の `rg` が無いか使えない場合に同梱の ripgrep を許可するか）
 * @returns The result of running ripgrep （ripgrep の実行結果）
 * @throws {Error} If an error occurs while running ripgrep. （ripgrep の実行中にエラーが起きた場合）
 */
export async function runRipgrep(
  args: string[],
  signal?: AbortSignal,
  useBuiltin: boolean = true,
): Promise<RipgrepRunResult> {
  const selection = await resolveHealthyRipgrep(useBuiltin);
  if (!selection) {
    throw new Error('ripgrep not found.');
  }

  const firstAttempt = await runRipgrepOnce(selection, args, signal);
  if (
    firstAttempt.failureKind === 'eagain' &&
    !firstAttempt.canceled &&
    signal?.aborted !== true
  ) {
    const retryArgs = withSingleRipgrepThread(args);
    if (retryArgs !== null) {
      // A thread creation failure is scoped to this invocation, so retry once
      // without lowering concurrency for later searches.
      // スレッド生成の失敗はこの呼び出しに限った問題なので、以降の検索の並列度は下げずに 1 回だけ再試行する。
      const retryAttempt = await runRipgrepOnce(selection, retryArgs, signal);
      const retryRecoveryOptions: {
        retryTriggered: boolean;
        retrySucceeded: boolean;
        failureKind?: RipgrepFailureKind;
      } = {
        retryTriggered: true,
        retrySucceeded: retryAttempt.error === undefined,
      };
      // 【補足】再試行が成功した場合も failureKind は 'eagain' として記録し、最初に EAGAIN が起きたことを残す。
      const retryFailureKind =
        retryAttempt.error === undefined ? 'eagain' : retryAttempt.failureKind;
      if (retryFailureKind !== undefined) {
        retryRecoveryOptions.failureKind = retryFailureKind;
      }
      return toRunResult(
        retryAttempt,
        createRecoveryMetadata(selection, retryRecoveryOptions),
      );
    }
  }

  const recoveryOptions: {
    retryTriggered: boolean;
    failureKind?: RipgrepFailureKind;
  } = {
    retryTriggered: false,
  };
  if (firstAttempt.failureKind !== undefined) {
    recoveryOptions.failureKind = firstAttempt.failureKind;
  }
  return toRunResult(
    firstAttempt,
    createRecoveryMetadata(selection, recoveryOptions),
  );
}
