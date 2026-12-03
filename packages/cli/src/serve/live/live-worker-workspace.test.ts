/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { realpathSync } from 'node:fs';
import { lstat, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { AcpSessionBridge } from '@qwen-code/acp-bridge/bridgeTypes';
import { SessionService } from '@qwen-code/qwen-code-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSubSessionLauncher } from '../create-sub-session.js';
import { ConversationWorkspace } from '../conversations/conversation-workspace.js';

// 【補足】このファイルの役割: Live（音声会話）モードで、コーディネーターがワーカー（サブセッション）を
// 起動するときの「ワークスペース隔離」を検証するテスト。
// - 対象は ../create-sub-session.ts の createSubSessionLauncher()。run-qwen-serve.ts から
//   isolatedWorkspace オプション付きで組み立てられる（Live の会話ワークスペース用）。
// - isolatedWorkspace があると、ワーカーごとに会話ワークスペース配下の専用ディレクトリを作り、
//   最初のプロンプト送信「前」に cwd をそこへ移す（changeSessionCwd）。
// - cwd 移動に失敗した場合のロールバック（kill/detach、ディレクトリ破棄、トランスクリプト削除）が
//   「kill を確認できたときだけ」行われることも検証する。
// - ACP ブリッジ（AcpSessionBridge）は本物を使わず、呼び出し順を記録するフェイクで置き換える。

// 【補足】テストごとに作った一時ディレクトリ。afterEach でまとめて削除する。

const temporaryDirectories: string[] = [];

// 【補足】各テスト後に spy（SessionService.prototype.removeSession など）を元に戻し、
// 一時ディレクトリを並列に削除する。splice(0) で配列を空にしつつ中身を取り出している。
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

// 【補足】一時 HOME 配下に本物の ConversationWorkspace（Live 会話用ワークスペース）を作る。
// realpathSync.native(tmpdir()) で macOS の /var → /private/var のようなシンボリックリンクを解決し、
// テスト内のパス比較（dirname(...) === root）が食い違わないようにしている。
// 戻り値の root は正規化済み（canonical）のワークスペースルート。
async function createConversationWorkspace(): Promise<{
  workspace: ConversationWorkspace;
  root: string;
}> {
  const home = await mkdtemp(
    join(realpathSync.native(tmpdir()), 'qwen-live-worker-'),
  );
  temporaryDirectories.push(home);
  const workspace = new ConversationWorkspace({ homeDir: home });
  const root = (await workspace.getRoot()).canonicalRoot;
  return { workspace, root };
}

// 【補足】AcpSessionBridge のフェイクを作るヘルパー。各メソッドは呼ばれた順に operations へ
// "spawn:worker-1" "cwd:worker-1" "prompt:worker-1" のような文字列を記録する。
// オプション:
// - boundWorkspace: spawnOrAttach が返す元のワークスペース（cwd 移動前の場所）
// - failCwdChange: true なら changeSessionCwd が例外を投げ、ロールバック経路を通す
// - attached: true なら「既存セッションへの接続（attach）」扱いになり、後始末は kill ではなく detach になる
// - killSessionResult: killSession の戻り値（false = kill を確認できなかった）
// sendPrompt は永遠に解決しない Promise を返し、代わりに subscribeEvents が turn_complete を
// 1 件流すことで「最初のターン完了（completion: 'first-turn'）」を擬似的に満たす。
// `as unknown as AcpSessionBridge` は必要なメソッドだけ実装したオブジェクトを型上ブリッジとみなすためのキャスト
// （Java でいう部分的なスタブ実装に相当）。
function createBridge(options: {
  boundWorkspace: string;
  failCwdChange?: boolean;
  attached?: boolean;
  killSessionResult?: boolean;
}) {
  const operations: string[] = [];
  const cwdChanges: Array<{
    sessionId: string;
    path: string;
    allowedRoots: string[];
    managedRelocation?: 'live-conversation';
  }> = [];
  const prompts: string[] = [];
  const killed: string[] = [];
  const detached: Array<{ sessionId: string; clientId?: string }> = [];
  const promptIds = new Map<string, string>();
  let sequence = 0;

  const bridge = {
    getSessionSummary: (sessionId: string) => ({ sessionId }),
    spawnOrAttach: async () => {
      const sessionId = `worker-${++sequence}`;
      operations.push(`spawn:${sessionId}`);
      return {
        sessionId,
        workspaceCwd: options.boundWorkspace,
        attached: options.attached === true,
        ...(options.attached ? { clientId: `client-${sessionId}` } : {}),
      };
    },
    changeSessionCwd: async (
      sessionId: string,
      request: {
        path: string;
        allowedRoots: string[];
        managedRelocation?: 'live-conversation';
      },
    ) => {
      operations.push(`cwd:${sessionId}`);
      cwdChanges.push({ sessionId, ...request });
      if (options.failCwdChange) throw new Error('cwd relocation failed');
      return {
        sessionId,
        previousCwd: options.boundWorkspace,
        newCwd: request.path,
        warnings: [],
      };
    },
    updateSessionMetadata: () => undefined,
    getSessionLastEventId: () => 0,
    sendPrompt: (
      sessionId: string,
      _request: unknown,
      _signal: unknown,
      context: { promptId: string },
    ) => {
      operations.push(`prompt:${sessionId}`);
      prompts.push(sessionId);
      promptIds.set(sessionId, context.promptId);
      return new Promise<never>(() => {});
    },
    async *subscribeEvents(sessionId: string) {
      yield {
        type: 'turn_complete',
        data: {
          sessionId,
          promptId: promptIds.get(sessionId),
          stopReason: 'end_turn',
        },
      };
    },
    killSession: async (sessionId: string) => {
      operations.push(`kill:${sessionId}`);
      killed.push(sessionId);
      return options.killSessionResult ?? true;
    },
    detachClient: async (sessionId: string, clientId?: string) => {
      operations.push(`detach:${sessionId}`);
      detached.push({ sessionId, clientId });
    },
    closeSession: async () => undefined,
  } as unknown as AcpSessionBridge;

  return { bridge, operations, cwdChanges, prompts, killed, detached };
}

describe('Live worker workspace isolation', () => {
  // 【補足】隔離ワークスペースありの正常系。
  // 1. ワーカーごとに spawn → cwd 移動 → prompt の順で呼ばれること（移動前にプロンプトが走ると
  //    元のワークスペースでファイル操作されてしまうため、順序が重要）
  // 2. 移動先は root 直下の別々のディレクトリで、allowedRoots は root のみ、
  //    managedRelocation は 'live-conversation'（ブリッジ側が Live 管理下の移動と判別する印）
  // 3. 作られたディレクトリが実在し、ワーカー起動後も残っている（削除で失われず回復可能）
  it('relocates each worker before its first prompt and keeps deletion recoverable', async () => {
    const { workspace, root } = await createConversationWorkspace();
    const fake = createBridge({ boundWorkspace: root });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: root,
      isolatedWorkspace: {
        materializeDirectory: (sessionId) =>
          workspace.materializeConversationDirectory(sessionId),
        discardEmptyDirectory: (sessionId) =>
          workspace.discardEmptyConversationDirectory(sessionId),
      },
    });

    const first = await launcher.launch({
      prompt: 'first task',
      completion: 'first-turn',
      callerSessionId: 'coordinator-1',
    });
    const second = await launcher.launch({
      prompt: 'second task',
      completion: 'first-turn',
      callerSessionId: 'coordinator-1',
    });

    expect(fake.operations).toEqual([
      `spawn:${first.sessionId}`,
      `cwd:${first.sessionId}`,
      `prompt:${first.sessionId}`,
      `spawn:${second.sessionId}`,
      `cwd:${second.sessionId}`,
      `prompt:${second.sessionId}`,
    ]);
    expect(fake.cwdChanges).toHaveLength(2);
    expect(fake.cwdChanges[0]!.allowedRoots).toEqual([root]);
    expect(fake.cwdChanges[1]!.allowedRoots).toEqual([root]);
    expect(fake.cwdChanges[0]!.managedRelocation).toBe('live-conversation');
    expect(fake.cwdChanges[1]!.managedRelocation).toBe('live-conversation');
    expect(fake.cwdChanges[0]!.path).not.toBe(fake.cwdChanges[1]!.path);
    expect(dirname(fake.cwdChanges[0]!.path)).toBe(root);
    expect(dirname(fake.cwdChanges[1]!.path)).toBe(root);

    expect((await lstat(fake.cwdChanges[1]!.path)).isDirectory()).toBe(true);
  });

  // 【補足】isolatedWorkspace を渡さない通常ランタイムでは cwd 移動が一切起きないこと。
  // Live 用の隔離処理が通常の serve に漏れて既存動作を変えないことの回帰テスト。
  it('does not relocate workers for an ordinary runtime', async () => {
    const fake = createBridge({ boundWorkspace: '/ordinary/workspace' });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: '/ordinary/workspace',
    });

    await launcher.launch({
      prompt: 'ordinary task',
      completion: 'first-turn',
      callerSessionId: 'ordinary-parent',
    });

    expect(fake.cwdChanges).toEqual([]);
    expect(fake.operations).toEqual(['spawn:worker-1', 'prompt:worker-1']);
  });

  // 【補足】cwd 移動が失敗したときの後始末を 3 パターンで検証する（it.each のテーブル駆動テスト）。
  // - 新規起動 + kill 成功: kill し、トランスクリプト削除（removeSession）とディレクトリ破棄を行う
  // - 既存セッションへの attach: 他クライアントも使っているので kill せず detach のみ。ディレクトリは残す
  // - 新規起動 + kill 失敗: プロセスがまだ動いている可能性があるので、ディレクトリもトランスクリプトも残す
  // 「kill を確認できたときだけ消す」ことで、生きているワーカーの作業場所を誤って消す事故を防ぐ。
  // テスト名の $attached / $killSessionResult は各行の値で置き換えられる。
  it.each([
    {
      attached: false,
      killSessionResult: true,
      expectedOperation: 'kill:worker-1',
      directoryRetained: false,
    },
    {
      attached: true,
      killSessionResult: true,
      expectedOperation: 'detach:worker-1',
      directoryRetained: true,
    },
    {
      attached: false,
      killSessionResult: false,
      expectedOperation: 'kill:worker-1',
      directoryRetained: true,
    },
  ])(
    'only discards a failed worker directory after a confirmed kill (attached=$attached, killed=$killSessionResult)',
    async ({
      attached,
      killSessionResult,
      expectedOperation,
      directoryRetained,
    }) => {
      const { workspace, root } = await createConversationWorkspace();
      // 【補足】SessionService.removeSession（ワーカーのトランスクリプト削除）を spy に差し替え、
      // 実ファイルに触れずに「呼ばれたか」だけを確認する。
      const removeSession = vi
        .spyOn(SessionService.prototype, 'removeSession')
        .mockResolvedValue(true);
      const fake = createBridge({
        boundWorkspace: root,
        failCwdChange: true,
        attached,
        killSessionResult,
      });
      const launcher = createSubSessionLauncher({
        getBridge: () => fake.bridge,
        boundWorkspace: root,
        isolatedWorkspace: {
          materializeDirectory: (sessionId) =>
            workspace.materializeConversationDirectory(sessionId),
          discardEmptyDirectory: (sessionId) =>
            workspace.discardEmptyConversationDirectory(sessionId),
        },
      });

      await expect(
        launcher.launch({
          prompt: 'failing task',
          completion: 'first-turn',
          callerSessionId: 'coordinator-1',
        }),
      ).rejects.toThrow('cwd relocation failed');

      expect(fake.operations).toEqual([
        'spawn:worker-1',
        'cwd:worker-1',
        expectedOperation,
      ]);
      // 【補足】失敗時はプロンプトが一度も送られていないこと（移動前の場所で作業させない）。
      expect(fake.prompts).toEqual([]);
      if (attached) {
        expect(fake.detached).toEqual([
          { sessionId: 'worker-1', clientId: 'client-worker-1' },
        ]);
        expect(fake.killed).toEqual([]);
      } else {
        expect(fake.killed).toEqual(['worker-1']);
        expect(fake.detached).toEqual([]);
      }
      if (!attached && killSessionResult) {
        expect(removeSession).toHaveBeenCalledWith('worker-1');
      } else {
        expect(removeSession).not.toHaveBeenCalled();
      }
      // 【補足】ディレクトリが残っているか、ENOENT（存在しない）で消えているかを実ファイルシステムで確認する。
      if (directoryRetained) {
        expect((await lstat(fake.cwdChanges[0]!.path)).isDirectory()).toBe(
          true,
        );
      } else {
        await expect(lstat(fake.cwdChanges[0]!.path)).rejects.toMatchObject({
          code: 'ENOENT',
        });
      }
    },
  );
});
