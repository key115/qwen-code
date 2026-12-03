/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { resumeCommand } from './resumeCommand.js';
import { type CommandContext } from './types.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';

// 【補足】このファイルの役割: `/resume`（別名 `/continue`）スラッシュコマンド（resumeCommand.ts）の単体テスト。
// 過去の会話セッションを再開するコマンドで、引数によって次のように分岐する:
//   1. 引数なし → セッション選択ダイアログを開く
//   2. 引数が UUID 形式 → そのセッション ID が存在すれば直接再開、無ければエラー
//   3. それ以外の文字列 → セッションのカスタムタイトルとして検索し、
//      1 件ならそのまま再開／複数件なら候補を絞った選択ダイアログ／0 件ならエラー
// 再開自体はダイアログ側（type: 'dialog', dialog: 'resume'）で行われ、コマンドは
// sessionId や matchedSessions を添えて UI に依頼するだけ。

// 【補足】isValidSessionId を UUID v1〜v5 の正規表現による簡易実装に差し替える。
// config.ts 全体を読み込むと依存が多いため、テストに必要な判定だけを持つモックにしている。
vi.mock('../../config/config.js', () => ({
  isValidSessionId: vi.fn((value: string) =>
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      value,
    ),
  ),
}));

describe('resumeCommand', () => {
  let mockContext: CommandContext;

  beforeEach(() => {
    vi.clearAllMocks();
    mockContext = createMockCommandContext();
  });

  it('should have the correct name and description', () => {
    expect(resumeCommand.name).toBe('resume');
    expect(resumeCommand.description).toBe('Resume a previous session');
  });

  it('should have "continue" as an alias', () => {
    expect(resumeCommand.altNames).toContain('continue');
  });

  it('should return dialog action when no args provided', async () => {
    const result = await resumeCommand.action!(mockContext, '');

    expect(result).toEqual({
      type: 'dialog',
      dialog: 'resume',
    });
  });

  it('should return error when config is not available and args given', async () => {
    mockContext.services.config = null;

    const result = await resumeCommand.action!(mockContext, 'some-arg');

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: 'Config is not available.',
    });
  });

  // 【補足】以下のテストでは config を「getSessionService() が sessionExists /
  // findSessionsByTitle を持つオブジェクトを返す」最小限のモックにして、セッション保存領域
  // （ディスク上のセッションファイル）を触らずに分岐を切り替える。`as never` は型チェックを
  // 通すための便宜的なキャスト。
  it('should resume directly when valid UUID is provided and session exists', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440000';
    const mockConfig = {
      getSessionService: vi.fn().mockReturnValue({
        sessionExists: vi.fn().mockResolvedValue(true),
      }),
      getTargetDir: vi.fn().mockReturnValue('/test'),
    };

    mockContext = createMockCommandContext({
      services: { config: mockConfig as never },
    });

    const result = await resumeCommand.action!(mockContext, sessionId);

    expect(result).toEqual({
      type: 'dialog',
      dialog: 'resume',
      sessionId,
    });
  });

  it('should return error when valid UUID is provided but session does not exist', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440000';
    const mockConfig = {
      getSessionService: vi.fn().mockReturnValue({
        sessionExists: vi.fn().mockResolvedValue(false),
      }),
      getTargetDir: vi.fn().mockReturnValue('/test'),
    };

    mockContext = createMockCommandContext({
      services: { config: mockConfig as never },
    });

    const result = await resumeCommand.action!(mockContext, sessionId);

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: `No session found with ID "${sessionId}".`,
    });
  });

  // 【補足】UUID 形式でない引数はタイトル検索に回る。sessionExists が false でも
  // findSessionsByTitle の結果が 1 件ならそのセッションを直接再開する。
  it('should resume directly when custom title has single match', async () => {
    const matchedSessionId = '550e8400-e29b-41d4-a716-446655440000';

    const mockConfig = {
      getSessionService: vi.fn().mockReturnValue({
        sessionExists: vi.fn().mockResolvedValue(false),
        findSessionsByTitle: vi
          .fn()
          .mockResolvedValue([{ sessionId: matchedSessionId }]),
      }),
    };

    mockContext = createMockCommandContext({
      services: { config: mockConfig as never },
    });

    const result = await resumeCommand.action!(mockContext, 'my-feature');

    expect(result).toEqual({
      type: 'dialog',
      dialog: 'resume',
      sessionId: matchedSessionId,
    });
  });

  // 【補足】同名タイトルが複数ある場合は勝手に 1 つを選ばず、候補（matchedSessions）だけに
  // 絞った選択ダイアログを表示させる。
  it('should show picker when custom title has multiple matches', async () => {
    const mockConfig = {
      getSessionService: vi.fn().mockReturnValue({
        sessionExists: vi.fn().mockResolvedValue(false),
        findSessionsByTitle: vi
          .fn()
          .mockResolvedValue([{ sessionId: 'id-1' }, { sessionId: 'id-2' }]),
      }),
    };

    mockContext = createMockCommandContext({
      services: { config: mockConfig as never },
    });

    const result = await resumeCommand.action!(mockContext, 'shared-name');

    expect(result).toEqual({
      type: 'dialog',
      dialog: 'resume',
      matchedSessions: [{ sessionId: 'id-1' }, { sessionId: 'id-2' }],
    });
  });

  it('should return error when custom title has no matches', async () => {
    const mockConfig = {
      getSessionService: vi.fn().mockReturnValue({
        sessionExists: vi.fn().mockResolvedValue(false),
        findSessionsByTitle: vi.fn().mockResolvedValue([]),
      }),
    };

    mockContext = createMockCommandContext({
      services: { config: mockConfig as never },
    });

    const result = await resumeCommand.action!(mockContext, 'nonexistent');

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: 'No session found with title "nonexistent".',
    });
  });
});
