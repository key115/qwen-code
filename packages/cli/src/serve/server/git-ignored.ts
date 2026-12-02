/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import { gitEnv } from '@qwen-code/qwen-code-core/utils/git-branches.js';
import { NO_EXEC_CONFIG } from '@qwen-code/qwen-code-core/utils/gitUtils.js';

// 【補足】このファイルの役割: クライアント（Web UI 等）から渡された相対パス群のうち、
// どれが .gitignore 等で無視対象かを `git check-ignore` で判定するユーティリティ。
//   - isGitIgnorePaths(): リクエストボディの入力検証（型ガード）
//   - getGitIgnoredPaths(): ローカルで git を子プロセス実行して判定
//   - collectGitIgnoredPaths(): バッチ分割・エラー時の二分探索を担う共通ロジック
//     （問い合わせ関数を引数で受けるので、SSH 先での実行にも再利用できる）
// 呼び出し元: packages/cli/src/serve/routes/workspace-git.ts（ローカルワークスペース）、
// packages/cli/src/serve/routes/ssh-workspace.ts（SSH ワークスペースの /git/check-ignore）。

// 【補足】`value is string[]` は TypeScript の「型ガード」。true を返した後の呼び出し側では
// value が string[] として扱われる（Java の instanceof 後のキャストを関数化したようなもの）。
// 検証内容（パストラバーサル等の防止）:
//   - 配列で最大 256 件、各要素は 1〜4096 文字の文字列
//   - 絶対パス（`/` 始まり・`C:` 等のドライブレター）を拒否
//   - バックスラッシュ・NUL 文字を拒否（NUL は check-ignore -z の区切りと衝突するため）
//   - `..` や `.` のパス要素を拒否（ワークスペース外への脱出や曖昧な表記を防ぐ）
export function isGitIgnorePaths(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= 256 &&
    value.every(
      (entry: unknown) =>
        typeof entry === 'string' &&
        entry.length > 0 &&
        entry.length <= 4096 &&
        !entry.startsWith('/') &&
        !/^[a-zA-Z]:/.test(entry) &&
        !entry.includes('\\') &&
        !entry.includes('\0') &&
        !entry.split('/').some((part) => part === '..' || part === '.'),
    )
  );
}

export async function getGitIgnoredPaths(
  cwd: string,
  paths: readonly string[],
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<string[]> {
  // 【補足】全体で 5 秒のタイムアウトと、呼び出し元の中断シグナル（クライアント切断など）を
  // AbortSignal.any() で合成する。どちらかが発火すると子プロセスが kill される。
  const requestSignal = AbortSignal.any([
    AbortSignal.timeout(5_000),
    ...(signal ? [signal] : []),
  ]);
  return collectGitIgnoredPaths(
    paths,
    (batch) =>
      // 【補足】1 バッチ分の問い合わせ。git の実行は次の安全策付き:
      //   - NO_EXEC_CONFIG（`-c core.fsmonitor=` 等）でリポジトリ設定経由の任意プログラム実行を防ぐ
      //   - gitEnv() で危険な GIT_* 環境変数を除去し、LC_ALL=C で出力を英語固定にする
      //     （下の collectGitIgnoredPaths が stderr の英語メッセージを文字列照合するため）
      //   - `--stdin -z`: パスを標準入力から NUL 区切りで渡す（引数長制限やオプション誤認を回避）
      //   - maxBuffer 2MB で出力量を制限
      // execFile のコールバック: 終了コード 0（無視あり）/1（無視なし）は error 付きでも正常扱い。
      // kill された・数値の終了コードが無い（起動失敗等）ときだけ reject する。
      new Promise((resolve, reject) => {
        const child = execFile(
          'git',
          [...NO_EXEC_CONFIG, 'check-ignore', '-z', '--stdin'],
          {
            cwd,
            env: { ...gitEnv(env), LC_ALL: 'C' },
            signal: requestSignal,
            timeout: 5_000,
            maxBuffer: 2 * 1024 * 1024,
          },
          (error, stdout, stderr) => {
            if (error && (error.killed || typeof error.code !== 'number'))
              reject(new Error('Git ignore status is unavailable'));
            else
              resolve({
                exitCode: (error?.code as number) ?? 0,
                stdout,
                stderr,
              });
          },
        );
        // 【補足】子プロセスが早期終了すると stdin 書き込みで EPIPE が発生しうるので、
        // 未処理エラーでプロセスが落ちないよう空ハンドラーで握りつぶす。
        // 各パスは `./` を付けて渡す（`-` 始まり等のパスを安全に扱うため【推測】）。
        child.stdin?.on('error', () => {});
        child.stdin?.end(batch.map((entry) => `./${entry}\0`).join(''));
      }),
    requestSignal,
  );
}

export async function collectGitIgnoredPaths(
  paths: readonly string[],
  query: (
    paths: readonly string[],
  ) => Promise<{ exitCode: number; stdout: string; stderr: string }>,
  signal: AbortSignal,
  batchSize = 256,
): Promise<string[]> {
  // 【補足】処理の流れ:
  //   1. paths を batchSize 件ずつに分けて probe() で問い合わせる
  //   2. stdout（NUL 区切り）に出たパスを無視対象として集める（先頭の `./` は除去）
  //   3. 終了コード 0/1 は正常。「not a git repository」は無視対象なしとして終了
  //   4. 「beyond a symbolic link」「is in submodule」は、バッチ内の 1 件が原因で git が
  //      全体をエラー終了したケース。未判定分を半分に割って再帰的に問い合わせ（二分探索）、
  //      問題のパスを 1 件まで絞り込んだらそのパスだけ諦める
  //   5. それ以外のエラーは例外にする
  // remaining は git 呼び出し回数の上限（32 回）。二分探索が爆発的に増えるのを防ぐ。
  // 中断（signal.aborted）された場合は例外にせず、それまでに集めた結果を返す。
  let remaining = 32;
  const ignored = new Set<string>();
  const probe = async (batch: readonly string[]): Promise<void> => {
    if (!batch.length || signal.aborted || remaining-- <= 0) return;
    let result: Awaited<ReturnType<typeof query>>;
    try {
      result = await query(batch);
    } catch (error) {
      if (signal.aborted) return;
      throw error;
    }
    for (const entry of result.stdout.split('\0').filter(Boolean)) {
      ignored.add(entry.replace(/^\.\//, ''));
    }
    if (result.exitCode === 0 || result.exitCode === 1) return;
    if (result.stderr.includes('not a git repository')) return;
    if (
      result.stderr.includes('beyond a symbolic link') ||
      result.stderr.includes('is in submodule')
    ) {
      if (batch.length === 1) return;
      const unknown = batch.filter((entry) => !ignored.has(entry));
      const middle = Math.ceil(unknown.length / 2);
      await probe(unknown.slice(0, middle));
      await probe(unknown.slice(middle));
      return;
    }
    throw new Error('Git ignore status is unavailable');
  };
  for (let index = 0; index < paths.length; index += batchSize) {
    await probe(paths.slice(index, index + batchSize));
  }
  return [...ignored];
}
