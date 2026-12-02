/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: src/agents/runtime/workflow-runner.ts の hostSupportsBackgroundWorkflows() の単体テスト。
// ACP（Agent Client Protocol: Zed などのエディターが Qwen Code を子プロセスとして操作するプロトコル）モードで、
// ワークフローをバックグラウンド実行してよいかを判定する関数を、モックではなく本物の Config で検証する。
// 本体の利用元: src/tools/workflow/workflow.ts（バックグラウンド実行要求の可否判定）、workflow-runner.ts 内。
// 判定条件（ACP 時）: Session Agent でない・ワークフロー機能が有効・bare モードでない・フォルダーが信頼済み。
// ACP 以外（通常の CLI）では常に true。
import { realpathSync } from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Config, type ConfigParameters } from '../../config/config.js';
import { ideContextStore } from '../../ide/ideContext.js';
import { WorkflowTool } from '../../tools/workflow/workflow.js';
import { hostSupportsBackgroundWorkflows } from './workflow-runner.js';

// A real `Config`, parameterised the way the CLI builds an `--acp` child:
// `folderTrust` carries the folder-trust feature toggle and `trustedFolder`
// the resolved workspace decision.
//
// 日本語
// CLI が --acp の子プロセスを作る場合と同じ引数で、実際の Config を作ります。
// folderTrust はフォルダーの信頼機能を有効にするか、
// trustedFolder はワークスペースに対する最終的な信頼判定を表します。
function acpConfig(params: Partial<ConfigParameters> = {}): Config {
  return new Config({
    cwd: '/tmp',
    targetDir: '/tmp',
    model: 'test-model',
    embeddingModel: 'test-embedding-model',
    sandbox: undefined,
    debugMode: false,
    interactive: false,
    experimentalZedIntegration: true,
    workflowsEnabled: true,
    ...params,
  });
}

// 【補足】ideContextStore はモジュール全体で共有される IDE 情報のストア（グローバル状態）なので、各テスト後に clear() する。
// 最初の it.each: フォルダー信頼機能が無効なら許可、有効なら信頼済みのときだけ許可、bare モード（最小構成での起動）では不許可。
describe('hostSupportsBackgroundWorkflows on a real ACP Config', () => {
  afterEach(() => ideContextStore.clear());

  it.each([
    ['folder trust off', {}, true],
    ['trusted workspace', { folderTrust: true, trustedFolder: true }, true],
    ['untrusted workspace', { folderTrust: true, trustedFolder: false }, false],
    ['bare mode', { bareMode: true }, false],
  ] as const)('%s', (_label, params, expected) => {
    expect(hostSupportsBackgroundWorkflows(acpConfig(params))).toBe(expected);
  });

  it.each([
    ['refuses', false, false],
    ['allows', true, true],
  ] as const)(
    // 【補足】IDE のルートより下の階層に信頼ルール（信頼設定ファイル上の判定）がある場合、IDE が報告する信頼状態
    // （ここでは意図的に逆の値 !fileTrust を設定）ではなく、そのルールの判定が優先されることを確認する。
    '%s a workspace a trust rule below the IDE root decides as trusted=%s',
    (_label, fileTrust, expected) => {
      const ideRoot = path.dirname(realpathSync('/tmp'));
      const config = acpConfig({
        folderTrust: true,
        trustedFolder: fileTrust,
        trustFileDecisionBelowIdeRoot: (dir, root) =>
          dir === '/tmp' && root === ideRoot ? fileTrust : undefined,
      });
      ideContextStore.set({ workspaceState: { isTrusted: !fileTrust } }, [
        ideRoot,
      ]);

      expect(hostSupportsBackgroundWorkflows(config)).toBe(expected);
    },
  );

  // 【補足】判定は呼び出しのたびに最新の設定を見るため、セッション途中で設定再読み込みによりワークフローが
  // 無効化されたら、以後は不許可になる（起動時の値をキャッシュしていないことの確認）。
  it('refuses once a settings reload turns workflows off mid-session', () => {
    const config = acpConfig();
    expect(hostSupportsBackgroundWorkflows(config)).toBe(true);
    config.setWorkflowsEnabled(false);
    expect(hostSupportsBackgroundWorkflows(config)).toBe(false);
  });

  // 【補足】Session Agent として動くセッションでは、ワークフローはフォアグラウンド実行のみ許可される。
  // WorkflowTool.build() の時点で run_in_background: true の要求がエラーになることを確認する。
  it('requires a foreground run in a Qwen Session Agent', () => {
    const config = acpConfig();
    config.setSessionSource('agent');
    config.markSessionAgentSession();
    config.getWorkflowRunRegistry().setCompletionCallback(() => {});
    const tool = new WorkflowTool(config);

    expect(() => tool.build({ script: 'return 1' })).not.toThrow();
    expect(() =>
      tool.build({ script: 'return 1', run_in_background: true }),
    ).toThrow(/Qwen Session Agents must run workflows in the foreground/);
  });
});
