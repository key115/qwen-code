/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: エージェントが起動するシェルコマンド用に、ページャー（PAGER / GIT_PAGER）
// 環境変数を組み立てる小さなヘルパー。`git log` や `man` が less などの対話型ページャーを起動すると、
// 非対話の子プロセスでは入力待ちで止まってしまうため、既定では `cat`（そのまま出力）を使わせる。
// 呼び出し元: packages/core/src/services/shellExecutionService.ts（子プロセスの env 構築時）、
// packages/core/src/sandbox/runtime-shell.ts、packages/core/src/tools/monitor.ts。

// 【補足】プラットフォーム別の既定ページャー。Windows では undefined（→ PAGER を空文字にして
// ページャーを無効化）を返す（【推測】Windows には標準で `cat` が無いため）。引数の既定値は実行中の OS。
export function getDefaultShellPager(
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  return platform === 'win32' ? undefined : 'cat';
}

// 【補足】子プロセスの env にスプレッド（`...`）で混ぜ込む部分オブジェクトを返す。
// - pager: 設定で指定されたページャー（未指定なら OS 既定）。`??` は null/undefined のときだけ右辺を使う。
// - includeGitPager: true なら GIT_PAGER も同じ値にする（git は PAGER より GIT_PAGER を優先するため）。
// 有効なページャーが無いときは空文字を設定する（空の PAGER は多くのツールで「ページャー無し」を意味する）。
// `...(cond ? {...} : {})` は条件付きでプロパティを追加する TypeScript/JS の定番イディオム。
export function getShellPagerEnv(
  pager: string | undefined,
  options: {
    includeGitPager?: boolean;
    platform?: NodeJS.Platform;
  } = {},
): NodeJS.ProcessEnv {
  const effectivePager = pager ?? getDefaultShellPager(options.platform);
  if (!effectivePager) {
    return {
      PAGER: '',
      ...(options.includeGitPager ? { GIT_PAGER: '' } : {}),
    };
  }

  return {
    PAGER: effectivePager,
    ...(options.includeGitPager ? { GIT_PAGER: effectivePager } : {}),
  };
}
