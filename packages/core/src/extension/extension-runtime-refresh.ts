/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { createDebugLogger } from '../utils/debugLogger.js';
import type { Config } from '../config/config.js';

// 【補足】このファイルの役割: 拡張機能の有効化/無効化・インストール/アンインストール後に、
// 実行中のセッションへ変更を反映する（MCP サーバー、LSP、スキル、サブエージェント、フック、
// 階層メモリ（QWEN.md などのコンテキストファイル）の再読み込み）。
// 呼び出し元: packages/core/src/extension/extensionManager.ts の refreshTools()。

const debugLogger = createDebugLogger('EXTENSION_RUNTIME_REFRESH');

// 【補足】Config 全体ではなく、再読み込みに必要なメソッドだけを Pick で抜き出した型。
// テストで小さなモックを渡しやすくし、依存範囲を明示する意図【推測】。
// `& { ... }` は交差型（intersection type）で、reinitializeLsp を任意（optional）メソッドとして追加している。
export type ExtensionRuntimeRefreshConfig = Pick<
  Config,
  | 'getSettingsMcpServers'
  | 'reinitializeMcpServers'
  | 'getSkillManager'
  | 'getSubagentManager'
  | 'getHookSystem'
  | 'refreshHierarchicalMemory'
> & {
  reinitializeLsp?: Config['reinitializeLsp'];
};

// 【補足】処理の順序とエラー方針:
//   1. MCP サーバー再初期化（失敗はそのまま例外として呼び出し元へ）。
//   2. LSP 再初期化（任意）。失敗や一部サーバーの失敗はエラーを記録しておき最後に投げる。
//   3. スキル・サブエージェント・フックを並列に再読み込み（Promise.allSettled）。
//      失敗したものがあれば onIncomplete を呼ぶ。フックの失敗だけは最後に投げる。
//   4. 階層メモリを再読み込み。失敗は onIncomplete を呼ぶだけで投げない。
//   5. 記録したフック/LSP のエラーが 1 件ならそのまま、複数なら AggregateError で投げる。
// onIncomplete は「反映が不完全だった」ことを呼び出し側に伝えるコールバックで、
// extensionManager.ts の refreshTools() はこれが呼ばれると runtimeGeneration を確定させない。
// config が undefined（Config 未設定の環境）の場合は何もしない。
export async function refreshExtensionRuntime(
  config: ExtensionRuntimeRefreshConfig | undefined,
  onIncomplete?: () => void,
): Promise<void> {
  if (!config) return;

  // MCP servers must settle first — skills and subagents may depend on the
  // updated MCP tool list for their own refresh (e.g. SkillTool.refreshSkills()
  // rebuilds the model-facing tool description and updates llmClient's tool
  // list). A failure here is user-visible because extension MCP tools will be
  // unavailable, so let callers surface it.
  // MCP サーバーを最初に確定させなければならない — スキルやサブエージェントは、自身の再読み込みで
  // 更新後の MCP ツール一覧に依存することがある（例: SkillTool.refreshSkills() はモデル向けのツール説明を
  // 作り直し、llmClient のツール一覧を更新する）。ここでの失敗は拡張機能の MCP ツールが使えなくなるため
  // ユーザーに見える問題であり、呼び出し側に表面化させる。
  await config.reinitializeMcpServers(config.getSettingsMcpServers());
  let lspReloadError: unknown;
  try {
    const lspResult = await config.reinitializeLsp?.();
    const failedLspServers = lspResult?.reconcile.failed ?? [];
    if (failedLspServers.length > 0) {
      lspReloadError = new Error(
        `LSP reload partially failed: ${failedLspServers.join(', ')}`,
      );
    }
  } catch (err) {
    debugLogger.warn('refreshExtensionRuntime: reinitializeLsp failed:', err);
    lspReloadError = err;
  }

  // Skills, subagents, and hooks refresh in parallel. Use allSettled (rather
  // than Promise.all) so a rejection from one leg does not prevent the other
  // legs from applying or skip refreshHierarchicalMemory below. Hook reload
  // failures are surfaced after these best-effort legs settle.
  // スキル・サブエージェント・フックは並列に再読み込みする。Promise.all ではなく allSettled を使い、
  // 1 つの処理（leg）の reject が他の処理の適用を妨げたり、下の refreshHierarchicalMemory を
  // 飛ばしたりしないようにする。フック再読み込みの失敗は、これらベストエフォートの処理が
  // すべて完了した後で表面化させる。
  // 【補足】`skillManager?.refreshCache()` などは対象が無ければ undefined になる。
  // Promise.allSettled は Promise でない値も「成功（fulfilled）」として扱うので問題ない。
  const skillManager = config.getSkillManager();
  const refreshLegs = [
    { name: 'skills', promise: skillManager?.refreshCache() },
    { name: 'subagents', promise: config.getSubagentManager().refreshCache() },
    { name: 'hooks', promise: config.getHookSystem()?.reload() },
  ] as const;
  const settled = await Promise.allSettled(
    refreshLegs.map((leg) => leg.promise),
  );
  let hookReloadError: unknown;

  settled.forEach((result, index) => {
    if (result.status === 'rejected') {
      onIncomplete?.();
      debugLogger.warn(
        `refreshExtensionRuntime: ${refreshLegs[index].name} failed:`,
        result.reason,
      );
      if (refreshLegs[index].name === 'hooks') {
        hookReloadError = result.reason;
      }
    }
  });

  // Await hierarchical memory refresh so callers only continue after the
  // extension refresh has settled. Wrap in try/catch so a transient failure
  // doesn't propagate up to `enableExtension` / `installExtension` callers,
  // which have already mutated their `isActive`/`installed` flags by the time
  // this function is invoked — a failed memory refresh leaves stale memory
  // but should not back out the surrounding extension transition. At this
  // point enable/disable and install/uninstall callers may already have
  // updated isActive state, extension cache entries, or on-disk enablement
  // metadata.
  // 階層メモリの再読み込みを await し、呼び出し側が拡張機能の再読み込みの完了後にだけ処理を続けるようにする。
  // try/catch で包むのは、一時的な失敗を `enableExtension` / `installExtension` の呼び出し側へ伝播させないため。
  // これらの呼び出し側は、この関数が呼ばれる時点で既に `isActive`/`installed` フラグを変更済みであり、
  // メモリ再読み込みの失敗は古いメモリを残すだけで、周囲の拡張機能の状態遷移を巻き戻すべきではない。
  // この時点で、有効化/無効化やインストール/アンインストールの呼び出し側は、isActive の状態、
  // 拡張機能のキャッシュエントリ、ディスク上の有効化メタデータを既に更新している可能性がある。
  try {
    await config.refreshHierarchicalMemory();
  } catch (err) {
    onIncomplete?.();
    debugLogger.warn(
      'refreshExtensionRuntime: refreshHierarchicalMemory failed:',
      err,
    );
  }

  const surfacedErrors = [hookReloadError, lspReloadError].filter(
    (error): error is unknown => error !== undefined,
  );
  if (surfacedErrors.length === 1) {
    throw surfacedErrors[0];
  }
  if (surfacedErrors.length > 1) {
    throw new AggregateError(
      surfacedErrors,
      'Extension runtime refresh had multiple failures',
    );
  }
}
