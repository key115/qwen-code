/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ヘッドレス実行時に、ローカルの保存済みワークフロー（.qwen/workflows/<名前>.js）を
// どのディレクトリから探すか（祖先ディレクトリの探索: ancestor discovery）を、フォルダ信頼（folder trust）設定と
// 組み合わせて検証する統合テスト。作業ディレクトリは <root>/packages/a で、候補は
//   - root:     <root>/.qwen/workflows/shared.js（リポジトリ直下の祖先）
//   - packages: <root>/packages/.qwen/workflows/shared.js（より近い祖先）
//   - user:     <QWEN_HOME>/workflows/shared.js（ユーザー全体の定義）
// の 3 つ。祖先が信頼されていればより近い祖先の定義が選ばれ、信頼されていなければユーザー定義にフォールバックする。
// 偽 OpenAI サーバーで workflow ツール呼び出しを強制し、ツール結果に含まれるマーカーと「script: <パス>」行で
// どの定義が実行されたかを判定する。保存済みワークフローの解決は packages/core/src/agents/runtime/workflow-saved.ts 周辺【推測】。
import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  fakeToolCall,
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';
import {
  applyContainerSandboxNoProxy,
  fakeServerHostOptions,
  IS_CONTAINER_SANDBOX,
  TestRig,
} from '../test-helper.js';

// 【補足】各スコープのワークフローが返す一意なマーカー文字列。結果にどれが含まれるかで選ばれた定義を判別する。
const CALL_ID = 'call-ancestor-workflow';
const MARKERS = {
  root: 'DW01_ROOT_4C8D',
  packages: 'DW01_PACKAGES_6B2E',
  user: 'DW01_USER_9A1F',
};

// 【補足】OpenAI 互換の messages 要素。content は文字列または「text を持つパーツの配列」のどちらか（ユニオン型）。
type Message = {
  role?: string;
  tool_call_id?: string;
  content?: string | Array<{ text?: string }>;
};

// 【補足】メッセージ本文をプレーンテキストとして取り出す。content が配列ならパーツの text を連結し、
// 文字列なら JSON 配列としての解釈を試み、解析できなければ文字列のまま返す。
function messageText(message: Message): string {
  if (typeof message.content !== 'string') {
    return message.content?.map((part) => part.text ?? '').join('\n') ?? '';
  }
  try {
    const parts = JSON.parse(message.content) as Array<{ text?: string }>;
    if (Array.isArray(parts))
      return parts.map((part) => part.text ?? '').join('\n');
  } catch {
    return message.content;
  }
  return message.content;
}

describe('headless local workflow ancestor discovery', () => {
  let rig: TestRig;
  let fixtureRoot: string | undefined;
  let server: FakeOpenAIServer | undefined;
  let restoreNoProxy: (() => void) | undefined;

  // 【補足】後片付け。テスト中に rig.testDir を作業ディレクトリ（packages/a）に差し替えているので、
  // cleanup 前にフィクスチャのルートへ戻し、ディレクトリ全体が削除されるようにしている。
  afterEach(async () => {
    await server?.close();
    if (rig && fixtureRoot) rig.testDir = fixtureRoot;
    await rig?.cleanup();
    restoreNoProxy?.();
    vi.unstubAllEnvs();
    server = undefined;
    fixtureRoot = undefined;
    restoreNoProxy = undefined;
  });

  // 【補足】it.each でテーブル駆動テスト（JUnit の @ParameterizedTest に相当）を行う。各ケースの意味:
  // 1. 祖先（root）を信頼 → root の定義を読む。
  // 2. 作業ディレクトリ（target）だけを信頼 → 祖先の信頼は導出されず、user にフォールバック。
  // 3. フォルダ信頼機能が無効 → 明示的なローカルポリシーにより root を読む。
  // 4. 祖先を信頼し、より近い packages にも定義がある → 最も近い packages を選ぶ。
  // 5. ワークスペース設定で信頼機能を無効化しようとしても、オペレーター（ユーザー）側の祖先不信任
  //    （DO_NOT_TRUST）は覆せず user にフォールバック。
  // `'root' as const` はリテラル型として固定する指定で、MARKERS のキーとして型安全に使えるようにする。
  // タイトルの `$title` は各ケースの title プロパティで置換される。
  it.each([
    {
      title: 'reads a trusted repository ancestor',
      folderTrust: true,
      trustAncestors: true,
      nearerDefinition: false,
      expected: 'root' as const,
    },
    {
      title: 'does not derive ancestor permission from target trust',
      folderTrust: true,
      trustAncestors: false,
      nearerDefinition: false,
      expected: 'user' as const,
    },
    {
      title: 'uses the explicit local policy when folder trust is disabled',
      folderTrust: false,
      trustAncestors: false,
      nearerDefinition: false,
      expected: 'root' as const,
    },
    {
      title: 'selects the nearest trusted definition',
      folderTrust: true,
      trustAncestors: true,
      nearerDefinition: true,
      expected: 'packages' as const,
    },
    {
      title: 'does not let workspace settings disable operator ancestor trust',
      folderTrust: true,
      trustAncestors: false,
      nearerDefinition: false,
      workspaceDisablesTrust: true,
      expected: 'user' as const,
    },
  ])('$title', async (testCase) => {
    rig = new TestRig();
    restoreNoProxy = applyContainerSandboxNoProxy();
    await rig.setup(`workflow-ancestors-${testCase.expected}`, {
      settings: { telemetry: { enabled: false } },
    });
    fixtureRoot = rig.testDir!;
    const target = join(fixtureRoot, 'packages', 'a');
    const home = join(fixtureRoot, '.test-home');
    mkdirSync(target, { recursive: true });
    mkdirSync(home, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: fixtureRoot });
    writeFileSync(
      join(home, 'settings.json'),
      JSON.stringify({
        general: { enableAutoUpdate: false },
        tools: { workflowsEnabled: true },
        model: { skipWorkflowUsageWarning: true },
        memory: {
          enableManagedAutoMemory: false,
          enableManagedAutoDream: false,
        },
        security: { folderTrust: { enabled: testCase.folderTrust } },
      }),
    );
    const trustPath = join(home, 'trustedFolders.json');
    if ('workspaceDisablesTrust' in testCase) {
      mkdirSync(join(target, '.qwen'), { recursive: true });
      writeFileSync(
        join(target, '.qwen', 'settings.json'),
        JSON.stringify({ security: { folderTrust: { enabled: false } } }),
      );
    }
    writeFileSync(
      trustPath,
      JSON.stringify({
        ...('workspaceDisablesTrust' in testCase
          ? { [fixtureRoot]: 'DO_NOT_TRUST' }
          : {}),
        [testCase.trustAncestors ? fixtureRoot : target]: 'TRUST_FOLDER',
      }),
    );
    // 【補足】指定ディレクトリに shared.js ワークフローを書き出す。実行されるとマーカーと受け取った args を JSON で返す。
    const writeWorkflow = (dir: string, marker: string) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, 'shared.js'),
        `return JSON.stringify({ marker: ${JSON.stringify(marker)}, args });`,
      );
    };
    writeWorkflow(join(fixtureRoot, '.qwen', 'workflows'), MARKERS.root);
    writeWorkflow(join(home, 'workflows'), MARKERS.user);
    if (testCase.nearerDefinition) {
      writeWorkflow(
        join(fixtureRoot, 'packages', '.qwen', 'workflows'),
        MARKERS.packages,
      );
    }

    // 【補足】偽サーバーは最初のストリーミング要求で workflow ツール（name: 'shared', args: { probe: 41 }）を呼ばせ、
    // 2 回目以降は終了メッセージを返す。
    let sentWorkflow = false;
    server = await startFakeOpenAIServer(({ body }) => {
      if (body['stream'] !== true) return { content: '{}' };
      if (!sentWorkflow) {
        sentWorkflow = true;
        return {
          toolCalls: [
            fakeToolCall(
              'workflow',
              { name: 'shared', args: { probe: 41 } },
              CALL_ID,
            ),
          ],
        };
      }
      return { content: 'ANCESTOR_PROBE_FINISHED' };
    }, fakeServerHostOptions());
    vi.stubEnv('QWEN_HOME', home);
    vi.stubEnv('QWEN_RUNTIME_DIR', join(fixtureRoot, '.runtime'));
    vi.stubEnv('QWEN_CODE_TRUSTED_FOLDERS_PATH', trustPath);
    vi.stubEnv('QWEN_CODE_DISABLE_WORKFLOWS', '0');
    if (IS_CONTAINER_SANDBOX) {
      // The container bind-mounts only the workdir (packages/a); the trusted
      // ancestors under test sit above it, so mount the fixture root too.
      // 日本語
      // コンテナは作業ディレクトリ（packages/a）しかバインドマウントしない。テスト対象の信頼された祖先は
      // その上にあるので、フィクスチャのルートもマウントする。
      vi.stubEnv('SANDBOX_MOUNTS', fixtureRoot);
    }
    // 【補足】CLI の作業ディレクトリを packages/a にするため、TestRig の testDir を一時的に差し替えてから実行する。
    rig.testDir = target;
    await rig.run(
      'Run the shared workflow with the probe argument.',
      '--auth-type',
      'openai',
      '--openai-base-url',
      server.baseUrl,
      '--openai-api-key',
      'fake-key',
      '--model',
      'fake-model',
      '--max-session-turns',
      '3',
    );
    // 【補足】ツール結果を取り出し、期待するスコープのマーカーと引数（probe: 41）が含まれること、
    // 「script: <パス>」行が期待ディレクトリの shared.js を指すこと（realpathSync でシンボリックリンクを解決して比較）、
    // 他スコープのマーカーが含まれないことを検証する。
    const toolResult = server.requests
      .filter(({ body }) => body['stream'] === true)
      .flatMap(({ body }) => body['messages'] as Message[])
      .find(
        (message) =>
          message.role === 'tool' && message.tool_call_id === CALL_ID,
      );
    expect(toolResult).toBeDefined();
    const result = messageText(toolResult!);
    expect(result).toContain(MARKERS[testCase.expected]);
    expect(result).toContain('"probe":41');
    const selectedPath = /^script: (.+)$/m.exec(result)?.[1]?.trim();
    expect(selectedPath).toBeDefined();
    const expectedDir = {
      root: join(fixtureRoot, '.qwen', 'workflows'),
      packages: join(fixtureRoot, 'packages', '.qwen', 'workflows'),
      user: join(home, 'workflows'),
    }[testCase.expected];
    expect(realpathSync(selectedPath!)).toBe(
      realpathSync(join(expectedDir, 'shared.js')),
    );
    for (const [scope, marker] of Object.entries(MARKERS)) {
      if (scope !== testCase.expected) expect(result).not.toContain(marker);
    }
  });
});
