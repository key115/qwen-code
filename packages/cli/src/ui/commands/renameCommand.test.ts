/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { renameCommand } from './renameCommand.js';
import { type CommandContext } from './types.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';

// 【補足】このファイルの役割: `/rename` スラッシュコマンド（renameCommand.ts）の単体テスト。
// 現在の会話セッションに名前（タイトル）を付けるコマンドで、
//   - `/rename <名前>`: ユーザー指定の名前を source: 'manual' で保存
//   - `/rename` または `/rename --auto`: 高速モデル（fast model: 小さく安いモデル）に会話内容から
//     タイトルを生成させ、source: 'auto' で保存（どちらも tryGenerateSessionTitle を共有）
// 保存は ChatRecordingService（会話記録サービス）を優先し、使えなければ SessionService に
// フォールバックする。入力補完（completion）、失敗理由ごとのメッセージ、永続化を待ってから
// UI を更新することなども検証する。

// 【補足】core パッケージの tryGenerateSessionTitle（LLM でタイトルを生成する関数）だけを
// モックに差し替える。実物は LLM API を呼ぶため、テストでは結果（ok/理由）を直接指定する。
// importOriginal() で本物のモジュールを読み、`...original` で他のエクスポートはそのまま残す。
// ラッパー関数経由で tryGenerateSessionTitleMock を呼ぶのは、vi.mock の巻き上げ時点では
// まだ変数が初期化されていないため、呼び出し時に遅延参照させる工夫。
const tryGenerateSessionTitleMock = vi.fn();

vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const original =
    (await importOriginal()) as typeof import('@qwen-code/qwen-code-core');
  return {
    ...original,
    tryGenerateSessionTitle: (...args: unknown[]) =>
      tryGenerateSessionTitleMock(...args),
  };
});

describe('renameCommand', () => {
  let mockContext: CommandContext;

  beforeEach(() => {
    mockContext = createMockCommandContext();
    tryGenerateSessionTitleMock.mockReset();
  });

  it('should have the correct name and description', () => {
    expect(renameCommand.name).toBe('rename');
    expect(renameCommand.description).toBe(
      'Rename the current conversation. --auto lets the fast model pick a title.',
    );
  });

  it('exposes an argumentHint covering --auto and <name>', () => {
    // The completion menu reads argumentHint when the user types
    // `/rename` and hovers — this is the primary discoverability
    // affordance, so pin its shape.
    // ユーザーが `/rename` と入力して候補にカーソルを合わせると、補完メニューは argumentHint を
    // 表示する。これが機能を知ってもらう主な手がかりなので、形を固定して検証する。
    expect(renameCommand.argumentHint).toBe('[--auto] [<name>]');
  });

  // 【補足】引数の入力補完（completion 関数）の検証。入力途中の文字列（partial）に対して
  // 補完候補の配列、または「メニューを出さない」を意味する null を返す。
  // `completion!` の `!` は「undefined ではない」と型チェッカーに断言する非 null アサーション。
  describe('completion', () => {
    const run = (partial: string) =>
      renameCommand.completion!(mockContext, partial);

    it('returns null when the partial argument is empty', async () => {
      // Match /model's contract: don't pop the menu for free-text titles.
      // The user opting into a name shouldn't be shadowed by the lone
      // --auto suggestion.
      // /model の仕様に合わせる: 自由入力のタイトルに対して補完メニューを出さない。
      // 名前を入力しようとしているユーザーの邪魔を、--auto だけの候補でしないため。
      expect(await run('')).toBeNull();
      expect(await run('   ')).toBeNull();
    });

    it('suggests --auto when the partial argument is a prefix of it', async () => {
      // Covers the discovery path: typing `--`, `--a`, `--au`, `--auto`
      // all match — same shape as /model's --fast handling.
      // 機能を発見する経路の確認: `--`、`--a`、`--au`、`--auto` のどれを入力しても候補に出る。
      // /model の --fast の扱いと同じ形。
      for (const partial of ['-', '--', '--a', '--au', '--auto']) {
        const result = await run(partial);
        expect(result).toEqual([
          {
            value: '--auto',
            description: expect.stringContaining('fast model'),
          },
        ]);
      }
    });

    it('returns null when the partial argument is a free-text name', async () => {
      // Anything that isn't a prefix of --auto is treated as the user
      // typing the title itself; we don't want to offer --auto in that
      // case (would feel like noise on `/rename my-feature`).
      // --auto の接頭辞でない入力は、ユーザーがタイトルそのものを入力していると見なす。
      // その場合に --auto を勧めると（`/rename my-feature` などで）邪魔なだけなので出さない。
      expect(await run('my-feature')).toBeNull();
      expect(await run('fix bug')).toBeNull();
      expect(await run('-x')).toBeNull(); // not a --auto prefix （--auto の接頭辞ではない）
    });
  });

  it('should return error when config is not available', async () => {
    mockContext.services.config = null;

    const result = await renameCommand.action!(mockContext, 'my-feature');

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: 'Config is not available.',
    });
  });

  it('should return error when no name is provided and auto-generate fails', async () => {
    // Bare `/rename` now shares the `tryGenerateSessionTitle` pipeline with
    // `--auto`, so an empty-history failure is surfaced via the same
    // discriminated outcome.
    // 引数なしの `/rename` は現在 `--auto` と同じ tryGenerateSessionTitle の処理経路を通るため、
    // 履歴が空での失敗も、同じ判別可能な結果（discriminated outcome: ok と reason で分岐する
    // ユニオン型の戻り値）として表面化する。
    tryGenerateSessionTitleMock.mockResolvedValue({
      ok: false,
      reason: 'empty_history',
    });
    const mockConfig = {
      getChatRecordingService: vi.fn().mockReturnValue(undefined),
      getSessionId: vi.fn().mockReturnValue('test-session-id'),
      getSessionService: vi.fn().mockReturnValue({
        renameSession: vi.fn().mockResolvedValue(true),
      }),
    };
    mockContext = createMockCommandContext({
      services: { config: mockConfig as never },
    });

    const result = await renameCommand.action!(mockContext, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content:
        'No conversation to title yet — send at least one message first.',
    });
    expect(tryGenerateSessionTitleMock).toHaveBeenCalledOnce();
  });

  // 【補足】タイトル生成の材料として、会話記録サービスが持つ「ユーザーに表示された入力文」
  // （channel display projections: チャネル経由の入力を表示用に変換したもの）を渡すことを確認する。
  // 末尾の '/rename   --auto' はこのコマンド自身の入力なので材料から除外され、'你好' だけが渡る。
  // modPromptKeys（Mod が送信したメッセージのキー。タイトル生成の材料から除外される）も
  // そのまま受け渡される。
  it('passes channel display projections to automatic title generation', async () => {
    tryGenerateSessionTitleMock.mockResolvedValue({
      ok: false,
      reason: 'empty_history',
    });
    const displayTexts = ['你好', '/rename   --auto'];
    const modPromptKeys = new Set(['framed']);
    const mockConfig = {
      getChatRecordingService: vi.fn().mockReturnValue({
        getUserDisplayTextsForTitle: vi.fn().mockReturnValue(displayTexts),
        getModPromptKeysForTitle: vi.fn().mockReturnValue(modPromptKeys),
      }),
    };
    mockContext = createMockCommandContext({
      services: { config: mockConfig as never },
    });

    await renameCommand.action!(mockContext, '--auto');

    expect(tryGenerateSessionTitleMock).toHaveBeenCalledWith(
      mockConfig,
      expect.any(AbortSignal),
      ['你好'],
      modPromptKeys,
    );
  });

  it('should return error when only whitespace is provided and auto-generate fails', async () => {
    tryGenerateSessionTitleMock.mockResolvedValue({
      ok: false,
      reason: 'empty_history',
    });
    const mockConfig = {
      getChatRecordingService: vi.fn().mockReturnValue(undefined),
      getSessionId: vi.fn().mockReturnValue('test-session-id'),
      getSessionService: vi.fn().mockReturnValue({
        renameSession: vi.fn().mockResolvedValue(true),
      }),
    };
    mockContext = createMockCommandContext({
      services: { config: mockConfig as never },
    });

    const result = await renameCommand.action!(mockContext, '   ');

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content:
        'No conversation to title yet — send at least one message first.',
    });
  });

  // 【補足】手動指定の名前は ChatRecordingService.recordCustomTitle(名前, 'manual') で
  // 会話記録に書き込む。'manual' はユーザーが付けた名前であることを示し、
  // セッション選択画面で自動生成タイトルと区別して表示するのに使われる。
  it('should rename via ChatRecordingService when available', async () => {
    const mockRecordCustomTitle = vi.fn().mockResolvedValue(true);
    const mockConfig = {
      getChatRecordingService: vi.fn().mockReturnValue({
        recordCustomTitle: mockRecordCustomTitle,
      }),
      getSessionId: vi.fn().mockReturnValue('test-session-id'),
      getSessionService: vi.fn().mockReturnValue({
        renameSession: vi.fn().mockResolvedValue(true),
      }),
    };

    mockContext = createMockCommandContext({
      services: { config: mockConfig as never },
    });

    const result = await renameCommand.action!(mockContext, 'my-feature');

    expect(mockRecordCustomTitle).toHaveBeenCalledWith('my-feature', 'manual');
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Session renamed to "my-feature"',
    });
  });

  // 【補足】保存（ディスクへの永続化）が終わるまで UI のセッション名を更新しないことを確認する。
  // 手順:
  //   1. recordCustomTitle を「外から resolveTitle を呼ぶまで終わらない Promise」にする
  //   2. action を await せずに開始し、vi.waitFor で recordCustomTitle が呼ばれるまで待つ
  //   3. この時点では setSessionName（画面上の名前更新）がまだ呼ばれていないこと
  //   4. resolveTitle(true) で保存完了 → 成功メッセージと名前更新が行われること
  // 先に UI を更新すると、保存失敗時に「画面上は改名済みなのに実際は未保存」という不整合が起きる。
  it('waits for durable title persistence before reporting success', async () => {
    let resolveTitle!: (value: boolean) => void;
    const recordCustomTitle = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveTitle = resolve;
        }),
    );
    const setSessionName = vi.fn();
    const mockConfig = {
      getChatRecordingService: vi.fn().mockReturnValue({ recordCustomTitle }),
    };
    mockContext = createMockCommandContext({
      services: { config: mockConfig as never },
      ui: { setSessionName },
    });

    const result = renameCommand.action!(mockContext, 'durable-title');
    await vi.waitFor(() => expect(recordCustomTitle).toHaveBeenCalledOnce());
    expect(setSessionName).not.toHaveBeenCalled();

    resolveTitle(true);
    await expect(result).resolves.toMatchObject({ messageType: 'info' });
    expect(setSessionName).toHaveBeenCalledWith('durable-title');
  });

  it('does not update the UI when durable title persistence fails', async () => {
    const setSessionName = vi.fn();
    const mockConfig = {
      getChatRecordingService: vi.fn().mockReturnValue({
        recordCustomTitle: vi.fn().mockResolvedValue(false),
      }),
    };
    mockContext = createMockCommandContext({
      services: { config: mockConfig as never },
      ui: { setSessionName },
    });

    await expect(
      renameCommand.action!(mockContext, 'failed-title'),
    ).resolves.toEqual({
      type: 'message',
      messageType: 'error',
      content: 'Failed to rename session.',
    });
    expect(setSessionName).not.toHaveBeenCalled();
  });

  // 【補足】会話記録サービスが無い場合（記録無効時など）は、SessionService.renameSession
  // （セッション ID を指定してファイル側のタイトルを更新する）にフォールバックする。
  it('should fall back to SessionService when ChatRecordingService is unavailable', async () => {
    const mockRenameSession = vi.fn().mockResolvedValue(true);
    const mockConfig = {
      getChatRecordingService: vi.fn().mockReturnValue(undefined),
      getSessionId: vi.fn().mockReturnValue('test-session-id'),
      getSessionService: vi.fn().mockReturnValue({
        renameSession: mockRenameSession,
      }),
    };

    mockContext = createMockCommandContext({
      services: { config: mockConfig as never },
    });

    const result = await renameCommand.action!(mockContext, 'my-feature');

    expect(mockRenameSession).toHaveBeenCalledWith(
      'test-session-id',
      'my-feature',
      'manual',
    );
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Session renamed to "my-feature"',
    });
  });

  it('should return error when SessionService fallback fails', async () => {
    const mockConfig = {
      getChatRecordingService: vi.fn().mockReturnValue(undefined),
      getSessionId: vi.fn().mockReturnValue('test-session-id'),
      getSessionService: vi.fn().mockReturnValue({
        renameSession: vi.fn().mockResolvedValue(false),
      }),
    };

    mockContext = createMockCommandContext({
      services: { config: mockConfig as never },
    });

    const result = await renameCommand.action!(mockContext, 'my-feature');

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: 'Failed to rename session.',
    });
  });

  describe('bare /rename pipeline', () => {
    // Pins the unified-pipeline contract: bare `/rename` (no args) goes
    // through the same fast-model `tryGenerateSessionTitle` pipeline as
    // `--auto`, with no semantic divergence. Source is always 'auto' when
    // the LLM produced it.
    // 統一された処理経路の仕様を固定する: 引数なしの `/rename` は `--auto` と同じく、
    // 高速モデルを使う `tryGenerateSessionTitle` を通り、意味的な違いは無い。
    // LLM が生成したタイトルの source は常に 'auto'。
    it('routes through tryGenerateSessionTitle on bare /rename', async () => {
      tryGenerateSessionTitleMock.mockResolvedValue({
        ok: true,
        title: 'Fix login bug',
        modelUsed: 'qwen-turbo',
      });
      const mockConfig = {
        getChatRecordingService: vi.fn().mockReturnValue({
          recordCustomTitle: vi.fn().mockResolvedValue(true),
        }),
      };
      mockContext = createMockCommandContext({
        services: { config: mockConfig as never },
      });

      await renameCommand.action!(mockContext, '');

      expect(tryGenerateSessionTitleMock).toHaveBeenCalledOnce();
    });

    it('records bare /rename success as auto-sourced', async () => {
      // The LLM produced the title, not the user — picker should be able
      // to dim it the same way it dims --auto results.
      // タイトルを作ったのはユーザーではなく LLM なので、セッション選択画面（picker）が
      // --auto の結果と同じように薄く表示できるようにする（source を 'auto' にする）。
      tryGenerateSessionTitleMock.mockResolvedValue({
        ok: true,
        title: 'Refactor auth middleware',
        modelUsed: 'qwen-turbo',
      });
      const mockRecordCustomTitle = vi.fn().mockResolvedValue(true);
      const mockConfig = {
        getChatRecordingService: vi.fn().mockReturnValue({
          recordCustomTitle: mockRecordCustomTitle,
        }),
      };
      mockContext = createMockCommandContext({
        services: { config: mockConfig as never },
      });

      await renameCommand.action!(mockContext, '');

      expect(mockRecordCustomTitle).toHaveBeenCalledWith(
        'Refactor auth middleware',
        'auto',
      );
    });

    it('surfaces no_fast_model on bare /rename when fast model is unset', async () => {
      // Both bare /rename and --auto now hard-require a fast model — the
      // failure reason flows out via the discriminated outcome rather
      // than a pre-flight check, so the user sees a single consistent
      // message regardless of which form they typed.
      // 引数なしの /rename も --auto も高速モデルの設定が必須になった。失敗理由は事前チェックではなく
      // 判別可能な結果（reason: 'no_fast_model'）として返るので、どちらの書き方でも
      // ユーザーには同じ一貫したメッセージが表示される。
      tryGenerateSessionTitleMock.mockResolvedValue({
        ok: false,
        reason: 'no_fast_model',
      });
      const mockConfig = {
        getChatRecordingService: vi.fn().mockReturnValue({
          recordCustomTitle: vi.fn(),
        }),
      };
      mockContext = createMockCommandContext({
        services: { config: mockConfig as never },
      });

      const result = await renameCommand.action!(mockContext, '');

      expect(result).toMatchObject({ messageType: 'error' });
      expect((result as { content: string }).content).toMatch(
        /requires a fast model/,
      );
    });
  });

  // 【補足】`--auto` フラグ指定時の振る舞い。失敗理由（no_fast_model / empty_history /
  // model_error / aborted）ごとに区別できるメッセージを返すこと、フラグと名前の併用や
  // 未知のフラグを拒否すること、成功時に source: 'auto' で保存することを検証する。
  describe('--auto flag', () => {
    it('surfaces no_fast_model on --auto via the shared pipeline', async () => {
      // Pre-flight `getFastModel()` check was removed in the unification —
      // both bare /rename and --auto now rely on tryGenerateSessionTitle
      // to return the `no_fast_model` reason, which keeps the failure
      // mode in one place.
      // 統一化の際、事前の `getFastModel()` チェックは削除された。引数なしの /rename も --auto も、
      // tryGenerateSessionTitle が返す `no_fast_model` 理由に頼るので、失敗の扱いが 1 か所にまとまる。
      tryGenerateSessionTitleMock.mockResolvedValue({
        ok: false,
        reason: 'no_fast_model',
      });
      const mockConfig = {
        getChatRecordingService: vi.fn().mockReturnValue({
          recordCustomTitle: vi.fn(),
        }),
      };
      mockContext = createMockCommandContext({
        services: { config: mockConfig as never },
      });

      const result = await renameCommand.action!(mockContext, '--auto');

      expect(result).toMatchObject({ messageType: 'error' });
      expect((result as { content: string }).content).toMatch(
        /requires a fast model/,
      );
    });

    it('refuses --auto combined with a positional name', async () => {
      const mockConfig = {
        getChatRecordingService: vi.fn().mockReturnValue({
          recordCustomTitle: vi.fn(),
        }),
        getFastModel: vi.fn().mockReturnValue('qwen-turbo'),
      };
      mockContext = createMockCommandContext({
        services: { config: mockConfig as never },
      });

      const result = await renameCommand.action!(mockContext, '--auto my-name');

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content:
          '/rename --auto does not take a name. Use `/rename <name>` to set a name yourself.',
      });
      expect(tryGenerateSessionTitleMock).not.toHaveBeenCalled();
    });

    it('writes an auto-sourced title on --auto success', async () => {
      tryGenerateSessionTitleMock.mockResolvedValue({
        ok: true,
        title: 'Fix login button on mobile',
        modelUsed: 'qwen-turbo',
      });
      const mockRecordCustomTitle = vi.fn().mockResolvedValue(true);
      const mockConfig = {
        getChatRecordingService: vi.fn().mockReturnValue({
          recordCustomTitle: mockRecordCustomTitle,
        }),
        getFastModel: vi.fn().mockReturnValue('qwen-turbo'),
      };
      mockContext = createMockCommandContext({
        services: { config: mockConfig as never },
      });

      const result = await renameCommand.action!(mockContext, '--auto');

      expect(tryGenerateSessionTitleMock).toHaveBeenCalledOnce();
      expect(mockRecordCustomTitle).toHaveBeenCalledWith(
        'Fix login button on mobile',
        'auto',
      );
      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: 'Session renamed to "Fix login button on mobile"',
      });
    });

    it('surfaces empty_history reason with actionable hint', async () => {
      tryGenerateSessionTitleMock.mockResolvedValue({
        ok: false,
        reason: 'empty_history',
      });
      const mockConfig = {
        getChatRecordingService: vi.fn().mockReturnValue({
          recordCustomTitle: vi.fn(),
        }),
        getFastModel: vi.fn().mockReturnValue('qwen-turbo'),
      };
      mockContext = createMockCommandContext({
        services: { config: mockConfig as never },
      });

      const result = await renameCommand.action!(mockContext, '--auto');

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content:
          'No conversation to title yet — send at least one message first.',
      });
    });

    it('surfaces model_error reason distinctly', async () => {
      tryGenerateSessionTitleMock.mockResolvedValue({
        ok: false,
        reason: 'model_error',
      });
      const mockConfig = {
        getChatRecordingService: vi.fn().mockReturnValue({
          recordCustomTitle: vi.fn(),
        }),
        getFastModel: vi.fn().mockReturnValue('qwen-turbo'),
      };
      mockContext = createMockCommandContext({
        services: { config: mockConfig as never },
      });

      const result = await renameCommand.action!(mockContext, '--auto');

      expect(result).toMatchObject({
        messageType: 'error',
      });
      expect((result as { content: string }).content).toMatch(
        /rate limit, auth, network error, or unexpected response format/,
      );
    });

    // 【補足】`--` で始まる未知のフラグはエラーにし、「本当にその文字列を名前にしたいなら
    // `/rename -- --my-label-with-dashes` と書く」というヒント（`--` はフラグ解釈を終える区切り記号）を示す。
    // タイパミスしたフラグがそのまま名前として保存されるのを防ぐため。
    it('rejects unknown flag with sentinel hint', async () => {
      const mockConfig = {
        getChatRecordingService: vi.fn().mockReturnValue({
          recordCustomTitle: vi.fn(),
        }),
        getFastModel: vi.fn().mockReturnValue('qwen-turbo'),
      };
      mockContext = createMockCommandContext({
        services: { config: mockConfig as never },
      });

      const result = await renameCommand.action!(
        mockContext,
        '--my-label-with-dashes',
      );

      expect(result).toMatchObject({ messageType: 'error' });
      const content = (result as { content: string }).content;
      expect(content).toMatch(/Unknown flag "--my-label-with-dashes"/);
      expect(content).toMatch(/\/rename -- --my-label-with-dashes/);
      expect(tryGenerateSessionTitleMock).not.toHaveBeenCalled();
    });

    it('surfaces aborted reason when user cancels', async () => {
      tryGenerateSessionTitleMock.mockResolvedValue({
        ok: false,
        reason: 'aborted',
      });
      const mockConfig = {
        getChatRecordingService: vi.fn().mockReturnValue({
          recordCustomTitle: vi.fn(),
        }),
        getFastModel: vi.fn().mockReturnValue('qwen-turbo'),
      };
      mockContext = createMockCommandContext({
        services: { config: mockConfig as never },
      });

      const result = await renameCommand.action!(mockContext, '--auto');

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: 'Title generation was cancelled.',
      });
    });

    it('falls back to SessionService.renameSession with auto source', async () => {
      tryGenerateSessionTitleMock.mockResolvedValue({
        ok: true,
        title: 'Audit auth middleware',
        modelUsed: 'qwen-turbo',
      });
      const mockRenameSession = vi.fn().mockResolvedValue(true);
      const mockConfig = {
        getChatRecordingService: vi.fn().mockReturnValue(undefined),
        getSessionId: vi.fn().mockReturnValue('test-session-id'),
        getSessionService: vi.fn().mockReturnValue({
          renameSession: mockRenameSession,
        }),
        getFastModel: vi.fn().mockReturnValue('qwen-turbo'),
      };
      mockContext = createMockCommandContext({
        services: { config: mockConfig as never },
      });

      const result = await renameCommand.action!(mockContext, '--auto');

      expect(mockRenameSession).toHaveBeenCalledWith(
        'test-session-id',
        'Audit auth middleware',
        'auto',
      );
      expect(result).toMatchObject({ messageType: 'info' });
    });
  });
});
