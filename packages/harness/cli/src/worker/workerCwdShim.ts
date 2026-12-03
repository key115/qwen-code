/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  runLogger,
  sanitizePath,
  setCwd,
  setOriginalCwd,
  setShellCwd,
  Storage,
} from '@qwen-code/core';

// 【補足】このファイルの役割: Worker（Node の worker_threads のスレッド、または SDK デーモンの子プロセス）として
// CLI を動かすときの「作業ディレクトリ（cwd）互換処理（shim）」を提供する。
// - worker_threads では process.chdir() が使えない（Node の制約で例外になる）ため、process.cwd/chdir を
//   差し替えて、Worker ごとの「論理 cwd」を JavaScript 側の変数で保持する。
// - 同時に Core 側の cwd 状態（setCwd / setOriginalCwd / setShellCwd）と環境変数 PWD も同期する。
// - 旧バージョンで実パス（realpath）側に保存されたトランスクリプト（会話履歴）を論理 cwd 側へ移す処理も行う。
// 主な呼び出し元: src/worker/workerRuntime.ts の run()（installWorkerCwdShim を起動直後に呼ぶ）。

// 【補足】Worker の cwd を環境変数で渡すときの変数名。workerData にも引数にも cwd が無い場合に参照される。
export const ENV_WORKER_CWD = 'WORKER_CWD';

/**
 * workerData 中携带启动信息的命名空间键；宿主入口负责把各自的 workerData
 * 翻译成这个形状。
 *
 * 日本語
 * workerData の中で起動情報を入れておく名前空間のキー。各ホスト（宿主）側のエントリーポイントが、
 * 自分の workerData をこの形（例: `{ workerRuntime: { cwd } }`）に変換して渡す責任を持つ。
 */
export const WORKER_DATA_KEY = 'workerRuntime';

// 【補足】Record<string, unknown> は Java の Map<String, Object> に近い「任意のキーを持つオブジェクト」の型。
type UnknownRecord = Record<string, unknown>;

// 【補足】installWorkerCwdShim / resolveWorkerRuntimeCwd の引数。
// cwd: 明示指定（最優先）、workerData: Worker 起動時に親から渡されたデータ、env/processRef: テストで差し替えるための注入口、
// configHomeDir: トランスクリプト保存先（通常は ~/.qwen）を差し替えるための指定。
export interface WorkerCwdShimOptions {
  cwd?: string;
  workerData?: unknown;
  env?: NodeJS.ProcessEnv;
  processRef?: NodeJS.Process;
  configHomeDir?: string;
}

// 【補足】installWorkerCwdShim の戻り値。restore() で process.cwd/chdir・PWD・Core の cwd 状態を元に戻せる（主にテスト用）。
export interface InstalledWorkerCwdShim {
  initialCwd: string;
  getCwd: () => string;
  restore: () => void;
}

interface WorkerTranscriptProjectBridgeResult {
  logicalProjectDir: string;
  realProjectDir: string;
  copied: boolean;
}

// 【補足】`value is UnknownRecord` は TypeScript の型ガード（type guard）。true を返した分岐では
// value が UnknownRecord 型として扱われる（Java の instanceof 後のキャストを関数化したようなもの）。
function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getWorkerDataCwd(workerData: unknown): string | undefined {
  if (!isRecord(workerData)) {
    return undefined;
  }
  const runtime = workerData[WORKER_DATA_KEY];
  if (!isRecord(runtime)) {
    return undefined;
  }
  const cwd = runtime['cwd'];
  return typeof cwd === 'string' && cwd.length > 0 ? cwd : undefined;
}

// 【補足】Worker の初期 cwd を決める。優先順位は次のとおり（`??` は左辺が null/undefined のときだけ右辺を使う演算子）:
//   1. options.cwd（明示指定）
//   2. workerData.workerRuntime.cwd（親スレッド/ホストから渡された値）
//   3. 環境変数 WORKER_CWD
//   4. 現在の process.cwd()
// 最後に path.resolve で絶対パスにする。
export function resolveWorkerRuntimeCwd(
  options: WorkerCwdShimOptions = {},
): string {
  const processRef = options.processRef ?? process;
  const env = options.env ?? processRef.env;
  const cwd =
    options.cwd ??
    getWorkerDataCwd(options.workerData) ??
    env[ENV_WORKER_CWD] ??
    processRef.cwd();

  return path.resolve(cwd);
}

// 【補足】指定パスが実在するディレクトリか確認し、絶対パス（Unicode NFC 正規化済み）を返す。
// 本物の process.chdir() と同様に、存在しなければ statSync が ENOENT を、ファイルなら ENOTDIR を投げる。
// realpath（シンボリックリンク解決）はあえて行わない点が重要（下の英語コメント参照）。
function resolveExistingDirectory(cwd: string): string {
  const resolved = path.resolve(cwd);
  const stat = fs.statSync(resolved);
  if (!stat.isDirectory()) {
    const error = new Error(`ENOTDIR: not a directory, chdir '${resolved}'`);
    (error as NodeJS.ErrnoException).code = 'ENOTDIR';
    throw error;
  }
  // Keep the caller-provided logical path because transcript project buckets are keyed by cwd.
  // トランスクリプトのプロジェクト別の保存場所は cwd をキーとするため、呼び出し元が指定した論理パスを維持する。
  return resolved.normalize('NFC');
}

// 【補足】2 つのパスが同じ場所を指すか比較する。Windows はファイルシステムが大文字小文字を区別しないため小文字化して比べる。
function isSamePathIdentity(left: string, right: string): boolean {
  const normalizedLeft = path.resolve(left).normalize('NFC');
  const normalizedRight = path.resolve(right).normalize('NFC');
  if (process.platform === 'win32') {
    return normalizedLeft.toLowerCase() === normalizedRight.toLowerCase();
  }
  return normalizedLeft === normalizedRight;
}

// 【補足】プロジェクトごとのトランスクリプト保存ディレクトリ `<configHome>/projects/<sanitize したプロジェクトパス>` を返す。
// パスが少しでも違えば別ディレクトリになるため、論理パスと実パスで保存先が分かれてしまう原因になる。
function getTranscriptProjectDir(
  projectRoot: string,
  configHomeDir: string,
): string {
  return path.join(configHomeDir, 'projects', sanitizePath(projectRoot));
}

// 【補足】source を target へ再帰的にコピーするが、target 側に既に存在するものは上書きしない（不足分だけ補う）。
// 戻り値は「1 つでもコピーしたか」。処理の流れ:
//   1. ディレクトリなら: target が同名の非ディレクトリなら諦め、そうでなければ作成して中身を再帰コピー。
//   2. ファイル/リンクで target が既に存在すれば何もしない。
//   3. シンボリックリンクはリンク先を辿らずリンクとして複製、通常ファイルは COPYFILE_EXCL（既存なら失敗）でコピー。
// lstatSync は stat と違いシンボリックリンク自体の情報を返す。
function copyMissingPath(source: string, target: string): boolean {
  const stat = fs.lstatSync(source);
  if (stat.isDirectory()) {
    if (fs.existsSync(target) && !fs.lstatSync(target).isDirectory()) {
      return false;
    }
    fs.mkdirSync(target, { recursive: true });
    let copied = false;
    for (const entry of fs.readdirSync(source)) {
      copied =
        copyMissingPath(path.join(source, entry), path.join(target, entry)) ||
        copied;
    }
    return copied;
  }

  if (fs.existsSync(target)) {
    // The logical cwd bucket is authoritative after the shim starts; keep files already written there.
    // 互換処理の開始後は論理 cwd の保存場所を正とし、そこに書き込み済みのファイルを維持する。
    return false;
  }

  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (stat.isSymbolicLink()) {
    fs.symlinkSync(fs.readlinkSync(source), target);
    return true;
  }

  fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
  return true;
}

function printWorkerRuntimeLog(message: string): void {
  runLogger.log(`[worker-runtime] ${message}`);
}

// 【補足】論理 cwd（例: シンボリックリンク経由の /tmp/link）と実パス（/private/tmp/real など）が異なる場合に、
// 実パス側のトランスクリプト保存ディレクトリから論理パス側へ不足ファイルをコピーする移行処理。
// 戻り値: 両パスが同じ・realpath 解決失敗のときは null、それ以外は両ディレクトリとコピー有無。
// コピー失敗は例外にせずログのみ（起動を止めないため）。
function bridgeWorkerTranscriptProject(
  logicalCwd: string,
  configHomeDir = Storage.getGlobalConfigDir(),
): WorkerTranscriptProjectBridgeResult | null {
  // SDK WorkerTransport sessions created before this shim preserved logical cwd could have
  // written transcript data under the realpath bucket. Copy missing files back into the logical
  // bucket so normal resume logic keeps using the logical cwd.
  // この互換処理で論理 cwd を保つようになる前に作られた SDK の WorkerTransport セッションは、実パス側にトランスクリプトを保存している可能性がある。
  // 論理 cwd を基準に通常どおり再開できるよう、不足ファイルを論理パス側にコピーする。
  let realCwd: string;
  try {
    realCwd = fs.realpathSync(logicalCwd).normalize('NFC');
  } catch (error) {
    printWorkerRuntimeLog(
      `failed to resolve worker cwd realpath logical_root=${logicalCwd}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return null;
  }

  if (isSamePathIdentity(logicalCwd, realCwd)) {
    return null;
  }

  const logicalProjectDir = getTranscriptProjectDir(logicalCwd, configHomeDir);
  const realProjectDir = getTranscriptProjectDir(realCwd, configHomeDir);
  printWorkerRuntimeLog(
    `detected worker cwd realpath mismatch logical_root=${logicalCwd} real_root=${realCwd} logical_project_dir=${logicalProjectDir} real_project_dir=${realProjectDir}`,
  );
  if (!fs.existsSync(realProjectDir)) {
    printWorkerRuntimeLog(
      `no realpath transcript project bucket found logical_root=${logicalCwd} real_root=${realCwd} real_project_dir=${realProjectDir}`,
    );
    return {
      logicalProjectDir,
      realProjectDir,
      copied: false,
    };
  }

  let copied = false;
  try {
    copied = copyMissingPath(realProjectDir, logicalProjectDir);
    if (copied) {
      printWorkerRuntimeLog(
        `copied missing transcript project data from real cwd bucket to logical cwd bucket logical_root=${logicalCwd} real_root=${realCwd} logical_project_dir=${logicalProjectDir} real_project_dir=${realProjectDir}`,
      );
    } else {
      printWorkerRuntimeLog(
        `realpath transcript project bucket already reconciled logical_root=${logicalCwd} real_root=${realCwd} logical_project_dir=${logicalProjectDir} real_project_dir=${realProjectDir}`,
      );
    }
  } catch (error) {
    printWorkerRuntimeLog(
      `failed to copy transcript project data from real cwd bucket to logical cwd bucket logical_root=${logicalCwd} real_root=${realCwd} logical_project_dir=${logicalProjectDir} real_project_dir=${realProjectDir}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  return {
    logicalProjectDir,
    realProjectDir,
    copied,
  };
}

// 【補足】process.cwd / process.chdir を差し替えるヘルパー。上 2 つはオーバーロード宣言（Java のオーバーロードと違い、
// 実装は最後の 1 つだけで、型チェック用のシグネチャを複数並べる TypeScript の書き方）。
// 単純な代入ではなく Object.defineProperty を使い、configurable/writable を true にして後で restore() で戻せるようにしている。
function defineProcessMethod(
  processRef: NodeJS.Process,
  name: 'cwd' | 'chdir',
  value: () => string,
): void;
function defineProcessMethod(
  processRef: NodeJS.Process,
  name: 'cwd' | 'chdir',
  value: (directory: string) => void,
): void;
function defineProcessMethod(
  processRef: NodeJS.Process,
  name: 'cwd' | 'chdir',
  value: (() => string) | ((directory: string) => void),
): void {
  const descriptor = Object.getOwnPropertyDescriptor(processRef, name);
  Object.defineProperty(processRef, name, {
    configurable: true,
    enumerable: descriptor?.enumerable ?? true,
    writable: true,
    value,
  });
}

// 【補足】Worker 用 cwd 互換処理を組み込むメイン関数。手順:
//   1. 元の process.cwd/chdir の定義・PWD・現在の cwd を退避（restore 用）。
//   2. 初期 cwd を決定・検証し、旧データの移行（bridgeWorkerTranscriptProject）を行う。
//   3. syncLogicalCwd で Core の cwd 状態と PWD を同期。
//   4. process.cwd() は論理 cwd を返し、process.chdir() は論理 cwd を更新するだけ（OS の cwd は変えない）ように差し替える。
// これにより、Core やツールが process.cwd() を呼ぶと Worker ごとのプロジェクトディレクトリが返る。
// workerRuntime.ts の run() から、Core のモジュールが cwd を読み取る前に呼ばれる必要がある。
export function installWorkerCwdShim(
  options: WorkerCwdShimOptions = {},
): InstalledWorkerCwdShim {
  const processRef = options.processRef ?? process;
  const originalCwdDescriptor = Object.getOwnPropertyDescriptor(
    processRef,
    'cwd',
  );
  const originalChdirDescriptor = Object.getOwnPropertyDescriptor(
    processRef,
    'chdir',
  );
  const originalPwd = processRef.env['PWD'];
  const restoreCwd = processRef.cwd();
  let currentCwd = resolveExistingDirectory(resolveWorkerRuntimeCwd(options));
  printWorkerRuntimeLog(
    `installed worker cwd shim initial_cwd=${currentCwd} restore_cwd=${restoreCwd}`,
  );
  bridgeWorkerTranscriptProject(currentCwd, options.configHomeDir);

  const syncLogicalCwd = (nextCwd: string) => {
    currentCwd = resolveExistingDirectory(nextCwd);
    setCwd(currentCwd);
    setOriginalCwd(currentCwd);
    setShellCwd(currentCwd);
    processRef.env['PWD'] = currentCwd;
  };

  syncLogicalCwd(currentCwd);

  defineProcessMethod(processRef, 'cwd', () => currentCwd);
  defineProcessMethod(processRef, 'chdir', (directory: string) => {
    if (typeof directory !== 'string') {
      throw new TypeError('The "directory" argument must be of type string.');
    }
    const nextCwd = path.isAbsolute(directory)
      ? directory
      : path.resolve(currentCwd, directory);
    syncLogicalCwd(nextCwd);
  });

  return {
    initialCwd: currentCwd,
    getCwd: () => currentCwd,
    restore: () => {
      if (originalCwdDescriptor) {
        Object.defineProperty(processRef, 'cwd', originalCwdDescriptor);
      }
      if (originalChdirDescriptor) {
        Object.defineProperty(processRef, 'chdir', originalChdirDescriptor);
      }
      if (originalPwd === undefined) {
        delete processRef.env['PWD'];
      } else {
        processRef.env['PWD'] = originalPwd;
      }
      setCwd(restoreCwd);
      setOriginalCwd(restoreCwd);
      setShellCwd(restoreCwd);
    },
  };
}
