/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ManageMemoryTool（manage-memory.ts、LLM がユーザーの依頼で長期メモリを
// 「記憶（remember）」「忘却（forget）」させるツール）の単体テスト。
// 実際のメモリ更新処理（memory/remember.ts の runManagedRememberByAgent = 記憶用サブエージェント、
// MemoryManager.forget）とシステムプロンプト内のメモリ指示の再読み込み（memory/refresh.ts）はモックし、
// ツールが正しい引数で委譲するか・変更があったときだけ再読み込みするかを検証する。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { refreshMemoryInstruction } from '../memory/refresh.js';
import { runManagedRememberByAgent } from '../memory/remember.js';
import { ManageMemoryTool } from './manage-memory.js';

// 【補足】vi.mock はファイル先頭へ巻き上げ（hoist）られ、import より先にモジュールを差し替える。
// ここではメモリ再読み込みと記憶エージェントを空のモック関数に置き換え、実ファイル操作や LLM 呼び出しを防ぐ。
vi.mock('../memory/refresh.js', () => ({
  refreshMemoryInstruction: vi.fn(),
}));

vi.mock('../memory/remember.js', () => ({
  runManagedRememberByAgent: vi.fn(),
}));

// 【補足】構造化メモリモード（'structured'）・プロジェクトルート・forget を持つ MemoryManager を返す最小 Config モック。
// forget はテストごとに戻り値を設定できるよう別途返す。
function createConfig() {
  const forget = vi.fn();
  const config = {
    getMemoryRecallMode: vi.fn().mockReturnValue('structured'),
    getProjectRoot: vi.fn().mockReturnValue('/tmp/project'),
    getMemoryManager: vi.fn().mockReturnValue({ forget }),
  } as unknown as Config;
  return { config, forget };
}

describe('ManageMemoryTool', () => {
  // 【補足】vi.clearAllMocks で呼び出し履歴をリセットし、テスト間の干渉を防ぐ。
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】ツール定義（スキーマ）の「契約」を確認する: 遅延ロード対象でない（shouldDefer=false）、
  // 説明文に「ユーザーが頼んだとき」「勝手に保存しない」旨が含まれる、スキーマ全体が 900 文字以内
  // （毎回 LLM に送るのでトークンを節約するため）、空白だけの content は検証エラーになる。
  it('keeps a compact explicit maintenance contract', () => {
    const { config } = createConfig();
    const tool = new ManageMemoryTool(config);

    expect(tool.shouldDefer).toBe(false);
    expect(tool.schema.description).toContain('when the user asks');
    expect(tool.schema.description).toContain('Never save information merely');
    expect(JSON.stringify(tool.schema).length).toBeLessThanOrEqual(900);
    expect(tool.validateToolParams({ action: 'remember', content: '  ' })).toBe(
      'content must not be empty.',
    );
  });

  // 【補足】旧来のメモリ方式（legacy）が有効なときは、古い会話履歴から来た呼び出しでも実行を拒否し（execution_denied）、
  // remember / forget のどちらの実処理も呼ばないことを確認する。
  it('rejects stale calls while the legacy protocol is active', async () => {
    const { config, forget } = createConfig();
    vi.mocked(config.getMemoryRecallMode).mockReturnValue('legacy');

    const result = await new ManageMemoryTool(config)
      .build({ action: 'forget', content: 'old fact' })
      .execute(new AbortController().signal);

    expect(result.error?.type).toBe('execution_denied');
    expect(runManagedRememberByAgent).not.toHaveBeenCalled();
    expect(forget).not.toHaveBeenCalled();
  });

  // 【補足】remember は前後の空白を除いた content を、クリーンなコンテキスト（contextMode: 'clean'）の
  // 記憶エージェントへ委譲する。ファイルが更新されたらメモリ指示を再読み込みし、
  // LLM には JSON（更新件数と対象スコープ）を返す。
  it('delegates creates and updates to the full-protocol remember agent', async () => {
    const { config } = createConfig();
    vi.mocked(runManagedRememberByAgent).mockResolvedValue({
      summary: 'Memory update completed.',
      filesTouched: ['/tmp/memory/user/preference.md'],
      touchedScopes: ['user'],
    });

    const result = await new ManageMemoryTool(config)
      .build({ action: 'remember', content: '  Prefer branch explanations.  ' })
      .execute(new AbortController().signal);

    expect(runManagedRememberByAgent).toHaveBeenCalledWith({
      config,
      projectRoot: '/tmp/project',
      content: 'Prefer branch explanations.',
      contextMode: 'clean',
      abortSignal: expect.any(AbortSignal),
    });
    expect(refreshMemoryInstruction).toHaveBeenCalledWith(config, {
      logContext: 'manage_memory remember',
    });
    expect(JSON.parse(String(result.llmContent))).toEqual({
      action: 'remember',
      updated: 1,
      touchedScopes: ['user'],
    });
  });

  // 【補足】記憶エージェントがファイルを何も変更しなかったら、無駄な再読み込みはしない。
  it('does not refresh the tree when remember changes no files', async () => {
    const { config } = createConfig();
    vi.mocked(runManagedRememberByAgent).mockResolvedValue({
      summary: 'No memory files updated.',
      filesTouched: [],
      touchedScopes: [],
    });

    await new ManageMemoryTool(config)
      .build({ action: 'remember', content: 'Already stored.' })
      .execute(new AbortController().signal);

    expect(refreshMemoryInstruction).not.toHaveBeenCalled();
  });

  // 【補足】forget は MemoryManager.forget に委譲し、エントリが削除されたら再読み込みして削除件数を JSON で返す。
  it('delegates forget to MemoryManager and refreshes changed memory', async () => {
    const { config, forget } = createConfig();
    forget.mockResolvedValue({
      removedEntries: [{ summary: 'old fact' }],
      touchedScopes: ['project'],
    });

    const result = await new ManageMemoryTool(config)
      .build({ action: 'forget', content: 'old fact' })
      .execute(new AbortController().signal);

    expect(forget).toHaveBeenCalledWith('/tmp/project', 'old fact', {
      config,
      abortSignal: expect.any(AbortSignal),
    });
    expect(refreshMemoryInstruction).toHaveBeenCalledWith(config, {
      logContext: 'manage_memory forget',
    });
    expect(JSON.parse(String(result.llmContent))).toEqual({
      action: 'forget',
      removed: 1,
      touchedScopes: ['project'],
    });
  });

  // 【補足】削除対象が無かった（no-op）場合は再読み込みしない。
  it('does not refresh the tree for a no-op', async () => {
    const { config, forget } = createConfig();
    forget.mockResolvedValue({ removedEntries: [], touchedScopes: [] });

    await new ManageMemoryTool(config)
      .build({ action: 'forget', content: 'missing fact' })
      .execute(new AbortController().signal);

    expect(refreshMemoryInstruction).not.toHaveBeenCalled();
  });
});
