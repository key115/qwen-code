/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

import { execFile as nodeExecFile } from 'child_process';

// 【補足】このファイルの役割: 子プロセスを起動し、失敗しても例外を投げず（reject せず）結果オブジェクトで返す
// execFile のラッパー（上流モジュールの代替実装）。
// 【補足】現時点でリポジトリ内に import している箇所は見当たらない。上流コードとの互換のために残されている【推測】。
//
// 【補足】ExecFileOptions は上流の呼び出しシグネチャに合わせたオプション型。
// この代替実装で実際に使うのは timeout / env / input / abortSignal のみで、
// preserveOutputOnError / useCwd / stdin は受け取るだけで無視される。
type ExecFileOptions = {
  abortSignal?: AbortSignal;
  timeout?: number;
  preserveOutputOnError?: boolean;
  useCwd?: boolean;
  env?: NodeJS.ProcessEnv;
  stdin?: 'ignore' | 'inherit' | 'pipe';
  input?: string;
};

// 【補足】実行結果。code は終了コード相当（成功 0、失敗 1）、error は失敗時のエラー文字列。
type ExecResult = {
  stdout: string;
  stderr: string;
  code: number;
  error?: string;
};

// 【補足】処理の流れ:
// 1. Node.js の child_process.execFile でコマンドを起動する（シェルを経由しないので引数のエスケープ不要）。
// 2. 終了時コールバックで、成功でも失敗でも resolve する（Promise を reject しない＝呼び出し側で try/catch 不要）。
// 3. input があれば標準入力に書き込んで閉じる。
// 4. abortSignal（中断シグナル、AbortSignal）が発火したら子プロセスを kill する。
// タイムアウトの既定値は 10 秒、出力バッファの上限は 10 MiB。windowsHide は Windows でコンソール窓を出さない指定。
export function execFileNoThrow(
  file: string,
  args: string[],
  options?: ExecFileOptions,
): Promise<ExecResult> {
  return new Promise((resolve) => {
    const child = nodeExecFile(
      file,
      args,
      {
        timeout: options?.timeout ?? 10000,
        env: options?.env ?? process.env,
        maxBuffer: 10 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        resolve({
          stdout: stdout ?? '',
          stderr: stderr ?? '',
          // 【補足】三項演算子の両分岐がどちらも 1 なので、エラー時は実際の終了コードに関係なく常に 1 になる。
          code: error ? ((error as NodeJS.ErrnoException).code ? 1 : 1) : 0,
          error: error ? String(error) : undefined,
        });
      },
    );

    if (options?.input && child.stdin) {
      child.stdin.write(options.input);
      child.stdin.end();
    }

    if (options?.abortSignal) {
      options.abortSignal.addEventListener('abort', () => {
        child.kill();
      });
    }
  });
}
