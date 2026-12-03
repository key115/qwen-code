/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Renderer matrix for interactive E2E tests.
 *
 * `QWEN_E2E_RENDERER` selects which renderer the interactive suite drives:
 *   - 'ink' (default): node runs dist/cli.js with QWEN_TUI_RENDERER=ink.
 *   - 'opentui': bun runs dist/cli.js with QWEN_TUI_RENDERER=opentui.
 * `QWEN_E2E_RUNTIME=bun` also runs the Ink leg on Bun, separating runtime
 * regressions (Node+Ink vs Bun+Ink) from renderer regressions (Bun+Ink vs
 * Bun+OpenTUI). Missing runtimes and invalid selections fail the run.
 *
 * The overlay pins the renderer for the spawned CLI, and the opentui leg
 * also sets QWEN_TUI_RENDERER_STRICT: the product gate (selectTuiRenderer)
 * silently falls back to ink on a runtime that cannot load the native
 * renderer, and strict mode turns that fallback into a loud startup failure
 * — so a green opentui run really exercised the OpenTUI renderer, and a
 * green ink run cannot have been served by a fallback.
 *
 * The default stays 'ink' until the ink removal lands: every existing
 * runner (node-only CI legs, developer machines without bun) keeps its
 * current behavior, and the opentui leg is opted into via env or the
 * `test:integration:interactive:opentui:*` scripts.
 *
 * 日本語
 * 対話型 E2E テスト用のレンダラー（TUI の描画エンジン）の組み合わせ（マトリクス）。
 *
 * 環境変数 `QWEN_E2E_RENDERER` で対話型スイートがどのレンダラーを使うかを選ぶ:
 *   - 'ink'（既定）: node で dist/cli.js を QWEN_TUI_RENDERER=ink として実行する。
 *   - 'opentui': bun で dist/cli.js を QWEN_TUI_RENDERER=opentui として実行する。
 * `QWEN_E2E_RUNTIME=bun` を指定すると Ink 側も Bun で実行され、ランタイム起因の退行
 * （Node+Ink 対 Bun+Ink）とレンダラー起因の退行（Bun+Ink 対 Bun+OpenTUI）を切り分けられる。
 * ランタイムが無い場合や不正な指定は、テスト実行自体を失敗させる。
 *
 * 環境変数の上書き（overlay）で起動する CLI のレンダラーを固定し、opentui 側では
 * QWEN_TUI_RENDERER_STRICT も設定する。製品側の判定（selectTuiRenderer）は、ネイティブ
 * レンダラーを読み込めないランタイムでは黙って ink にフォールバックするが、strict モードでは
 * そのフォールバックを起動時の明確なエラーに変える。これにより「opentui が成功した」なら
 * 本当に OpenTUI レンダラーが動いたことになり、「ink が成功した」ならフォールバックで
 * 代わりに動いたものではないと保証できる。
 *
 * ink の削除が完了するまでは既定値を 'ink' のままにする。既存のすべての実行環境
 * （node のみの CI ジョブ、bun の無い開発者マシン）は従来どおり動き、opentui 側は
 * 環境変数か `test:integration:interactive:opentui:*` スクリプトで明示的に選ぶ。
 *
 * 【補足】このファイルの役割: 上記の選択ロジックを 3 つの関数で提供する。
 * pickE2eRenderer（どちらのレンダラーか）→ resolveE2eCliCommand（node/bun どちらで起動するか）
 * → e2eRendererEnv（子プロセスに渡す環境変数）の順に使われる。
 * 主な利用元は integration-tests/interactive/interactive-session.ts と integration-tests/test-helper.ts。
 */

import { spawnSync } from 'node:child_process';

// 【補足】文字列リテラルのユニオン型。Java の enum に近いが、実体はただの文字列で、
// この 2 値以外を代入するとコンパイルエラーになる。
export type E2eRenderer = 'ink' | 'opentui';

export const E2E_RENDERER_ENV_VAR = 'QWEN_E2E_RENDERER';
export const E2E_RUNTIME_ENV_VAR = 'QWEN_E2E_RUNTIME';

// 【補足】QWEN_E2E_RENDERER を読み、未指定・'ink' なら 'ink'、'opentui' ならそれを返す。
// それ以外の値はタイプミスを見逃さないよう例外にする（黙って ink にすると誤った成功になる）。
// `?.` は値が undefined のとき以降の呼び出しをスキップして undefined を返す（null 安全な呼び出し）。
export function pickE2eRenderer(
  env: NodeJS.ProcessEnv = process.env,
): E2eRenderer {
  const requested = env[E2E_RENDERER_ENV_VAR]?.trim().toLowerCase();
  if (!requested || requested === 'ink') return 'ink';
  if (requested === 'opentui') return requested;
  throw new Error(
    `${E2E_RENDERER_ENV_VAR} must be ink or opentui; received ${requested}.`,
  );
}

/**
 * Command that launches the CLI bundle under the selected renderer: node for
 * ink, bun for opentui (the locked @opentui/core needs bun:ffi — CI node
 * builds cannot load node:ffi).
 *
 * 日本語
 * 選ばれたレンダラーで CLI バンドルを起動するコマンドを返す。ink なら node、
 * opentui なら bun（固定バージョンの @opentui/core は bun:ffi を必要とし、
 * CI の node ビルドでは node:ffi を読み込めないため）。
 * 【補足】判定の流れ:
 *   1. QWEN_E2E_RUNTIME が指定されていればそれを、無ければレンダラーから既定ランタイムを決める。
 *   2. node/bun 以外、または opentui なのに node の場合はエラー。
 *   3. bun を使う場合は `bun --version` を同期実行（spawnSync）して、bun が実際に
 *      インストールされているか事前確認する。無ければ分かりやすいエラーで止める。
 */
export function resolveE2eCliCommand(
  renderer: E2eRenderer,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const requested = env[E2E_RUNTIME_ENV_VAR]?.trim().toLowerCase();
  const runtime = requested || (renderer === 'opentui' ? 'bun' : 'node');
  if (runtime !== 'node' && runtime !== 'bun') {
    throw new Error(
      `${E2E_RUNTIME_ENV_VAR} must be node or bun; received ${runtime}.`,
    );
  }
  if (renderer === 'opentui' && runtime !== 'bun') {
    throw new Error(
      `${E2E_RENDERER_ENV_VAR}=opentui requires bun in the E2E matrix; ` +
        `set ${E2E_RUNTIME_ENV_VAR}=bun.`,
    );
  }
  if (runtime === 'node') return runtime;
  const probe = spawnSync('bun', ['--version'], { encoding: 'utf-8' });
  if (probe.error || probe.status !== 0) {
    throw new Error(
      `The ${runtime}+${renderer} E2E leg requires bun, but \`bun --version\` ` +
        `failed. Install bun (https://bun.sh) and rerun the same leg.`,
    );
  }
  return 'bun';
}

/**
 * Env overlay pinning the renderer for a spawned CLI process. The opentui
 * leg carries QWEN_TUI_RENDERER_STRICT so a boot-time ink fallback fails the
 * run instead of passing as a false green (see the module docs).
 *
 * 日本語
 * 起動する CLI プロセスのレンダラーを固定するための環境変数の上書き分を返す。
 * opentui 側は QWEN_TUI_RENDERER_STRICT を含めるので、起動時に ink へ
 * フォールバックした場合は「偽の成功」にならず実行が失敗する（モジュール冒頭の説明を参照）。
 */
export function e2eRendererEnv(renderer: E2eRenderer): Record<string, string> {
  if (renderer === 'opentui') {
    return { QWEN_TUI_RENDERER: renderer, QWEN_TUI_RENDERER_STRICT: '1' };
  }
  return { QWEN_TUI_RENDERER: renderer };
}
