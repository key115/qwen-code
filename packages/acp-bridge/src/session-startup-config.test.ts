/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  RequestError,
  type SessionConfigOption,
} from '@agentclientprotocol/sdk';
import { REASONING_EFFORT_TIERS } from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import { makeBridge, makeChannel, WS_A } from './internal/testUtils.js';
import {
  applySessionStartupConfig,
  parseSessionStartupConfig,
} from './session-startup-config.js';

// 【補足】このファイルの役割: packages/acp-bridge/src/session-startup-config.ts の単体テスト。
// 新規セッション作成時の「起動時設定（startupConfig: モデルサービス ID と推論強度 reasoningEffort）」について、
// - parseSessionStartupConfig(): HTTP 入力の検証（不正なら invalid_startup_config）
// - applySessionStartupConfig(): ACP の setSessionConfigOption で model → reasoning_effort の順に設定し、
//   子プロセスの応答（configOptions）で本当に反映されたかを確認する（確認できなければ startup_config_rejected）
// を検証する。後半はブリッジ全体（makeBridge）を使い、session-control-plane.ts の doSpawn() が
// 起動時設定付きの spawnOrAttach で新しいセッションを強制作成し、失敗時はそのセッションだけを
// ロールバックすることを確認する。

// 【補足】テスト共通の正しい起動時設定。`'high' as const` で reasoningEffort をリテラル型に固定している。
const startupConfig = {
  modelServiceId: 'gpt-5.4(openai)',
  reasoningEffort: 'high' as const,
};

// 【補足】子プロセスが setSessionConfigOption の応答として返す configOptions（現在の設定値一覧）を作るヘルパー。
// model と reasoning_effort の 2 項目で、それぞれの currentValue を引数で差し替えられる。
// 引数を変えることで「要求と違う値が返った」「項目が欠けている」などの異常応答を表現する。
function options(
  effort = 'high',
  model = startupConfig.modelServiceId,
): SessionConfigOption[] {
  return [
    {
      id: 'model',
      name: 'Model',
      type: 'select',
      currentValue: model,
      options: [{ value: model, name: model }],
    },
    {
      id: 'reasoning_effort',
      name: 'Reasoning',
      type: 'select',
      currentValue: effort,
      options: [{ value: effort, name: effort }],
    },
  ];
}

describe('session startup configuration', () => {
  // 【補足】不正な入力の一覧（null、配列、空オブジェクト、modelServiceId 欠落、257 文字、
  // reasoningEffort が null や未知の値、未知のフィールド）をすべて例外で拒否することを検証する。
  it.each([
    null,
    [],
    {},
    { reasoningEffort: 'high' },
    { modelServiceId: 'x'.repeat(257) },
    { modelServiceId: 'x', reasoningEffort: null },
    { ...startupConfig, reasoningEffort: 'invalid' },
    { ...startupConfig, extra: true },
  ])('rejects malformed configuration %j', (value) => {
    expect(() => parseSessionStartupConfig(value)).toThrow();
  });

  // 【補足】空白のみの modelServiceId は拒否し、前後に空白がある値は trim して受け入れる。
  it('rejects a whitespace-only modelServiceId and trims surrounding whitespace', () => {
    expect(() =>
      parseSessionStartupConfig({ modelServiceId: ' ' }),
    ).toThrowError(expect.objectContaining({ code: 'invalid_startup_config' }));
    expect(
      parseSessionStartupConfig({ modelServiceId: ' gpt-5.4(openai) ' }),
    ).toEqual({ modelServiceId: 'gpt-5.4(openai)' });
  });

  // 【補足】改行などの制御文字を含む modelServiceId は、core 側のエラーメッセージに紛れ込まないよう入口で拒否する。
  it('rejects a modelServiceId containing control characters', () => {
    expect(() =>
      parseSessionStartupConfig({ modelServiceId: 'qwen\nmax' }),
    ).toThrowError(expect.objectContaining({ code: 'invalid_startup_config' }));
  });

  // 【補足】startupConfig 未指定なら（旧形式のトップレベル modelServiceId があっても）undefined を返して
  // 従来どおりの経路に任せる。一方、startupConfig と旧形式 modelServiceId の併用や、
  // 既存セッションへの attach がありうる sessionScope 'single' との組み合わせは拒否する。
  it('preserves omission and rejects mixed selectors and attach scope', () => {
    expect(
      parseSessionStartupConfig(undefined, { modelServiceId: 'legacy' }),
    ).toBeUndefined();
    expect(() =>
      parseSessionStartupConfig(startupConfig, {
        modelServiceId: startupConfig.modelServiceId,
      }),
    ).toThrow();
    expect(() =>
      parseSessionStartupConfig(startupConfig, { sessionScope: 'single' }),
    ).toThrow();
  });

  // 【補足】core が定義する推論強度の全段階（REASONING_EFFORT_TIERS）と 'default'・'none' がすべて受け入れられる。
  // core 側に段階が追加されてもこのテストが自動で追従する。
  it.each([...REASONING_EFFORT_TIERS, 'default', 'none'] as const)(
    'accepts the reasoning selection %s',
    (reasoningEffort) => {
      expect(
        parseSessionStartupConfig({ modelServiceId: 'm', reasoningEffort }),
      ).toEqual({ modelServiceId: 'm', reasoningEffort });
    },
  );

  // 【補足】結果の modelServiceId は入力（'gpt-5.4'）をそのまま返すのではなく、子が応答で確認した
  // 正規の値（'gpt-5.4(openai)'）を使うことを検証する。setSessionConfigOption だけを持つモックを渡せるのは、
  // 引数型が Pick<AcpSessionBridge, 'setSessionConfigOption'>（構造的型付け）だから。
  it('uses the canonical confirmation for model-only selection instead of echoing input', async () => {
    const setSessionConfigOption = vi
      .fn()
      .mockResolvedValue({ configOptions: options() });
    expect(
      await applySessionStartupConfig({ setSessionConfigOption }, 'session', {
        modelServiceId: 'gpt-5.4',
      }),
    ).toEqual({ modelServiceId: startupConfig.modelServiceId });
  });

  // 【補足】モデルだけの指定で、応答にモデルの確認が無い（項目なし・model 項目なし・空の currentValue）場合は
  // startup_config_rejected で失敗し、設定呼び出しは 1 回だけ（推論強度の設定に進まない）ことを検証する。
  it.each(
    [
      [],
      options().filter((option) => option.id !== 'model'),
      options('high', ''),
    ].map((configOptions) => ({ configOptions })),
  )(
    'rejects a missing model confirmation for model-only startup',
    async ({ configOptions }) => {
      const setSessionConfigOption = vi
        .fn()
        .mockResolvedValue({ configOptions });
      await expect(
        applySessionStartupConfig({ setSessionConfigOption }, 'session', {
          modelServiceId: 'gpt-5.4',
        }),
      ).rejects.toMatchObject({ code: 'startup_config_rejected' });
      expect(setSessionConfigOption).toHaveBeenCalledTimes(1);
    },
  );

  // 【補足】推論がオン/オフしかできないモデル（_meta['qwenCode/reasoning'].toggleOnly）で 'default' を
  // 選んだ場合、effectiveReasoning は段階（effort）を捏造せず { state: 'enabled' } だけを返す。
  it('reports toggle-only reasoning as enabled without inventing an effort', async () => {
    const configOptions = options('default');
    configOptions[1]!._meta = { 'qwenCode/reasoning': { toggleOnly: true } };
    const setSessionConfigOption = vi.fn().mockResolvedValue({ configOptions });
    const result = await applySessionStartupConfig(
      { setSessionConfigOption },
      'session',
      { ...startupConfig, reasoningEffort: 'default' },
    );
    expect(result.effectiveReasoning).toEqual({ state: 'enabled' });
  });

  // 【補足】JSON-RPC の invalidParams（-32602）だけを確定的な拒否として startup_config_rejected に変換し、
  // 認証要求（authRequired）や通信切断などの不確実な失敗は元のエラーオブジェクトのまま（toBe で同一性を確認）
  // 再送出することを検証する。
  it('maps only deterministic parameter rejection to startup_config_rejected', async () => {
    const invalid = RequestError.invalidParams(undefined, 'unsupported effort');
    const setSessionConfigOption = vi.fn().mockRejectedValue(invalid);
    await expect(
      applySessionStartupConfig(
        { setSessionConfigOption },
        'session',
        startupConfig,
      ),
    ).rejects.toMatchObject({
      code: 'startup_config_rejected',
      message: invalid.message,
    });
    for (const error of [
      RequestError.authRequired(),
      new Error('transport closed'),
    ]) {
      setSessionConfigOption.mockRejectedValueOnce(error);
      await expect(
        applySessionStartupConfig(
          { setSessionConfigOption },
          'session',
          startupConfig,
        ),
      ).rejects.toBe(error);
    }
  });

  it('leaves the internal-error wire shape unmapped even with a details string', async () => {
    // -32603 is what every child-side internal fault produces — auth,
    // credential, timeout and transport failures included — so even a
    // refusal-shaped `data.details` is an uncertain outcome, not a definite
    // rejection. The child maps its caller-caused refusals to invalidParams
    // before they reach the wire.
    //
    // 日本語
    // -32603 は子プロセス側のあらゆる内部障害が生む値で、認証・資格情報・タイムアウト・通信の失敗も
    // 含まれる。そのため、拒否のように見える `data.details` が付いていても、それは確定的な拒否ではなく
    // 結果が不確実なものとして扱う。子プロセスは呼び出し側に原因がある拒否を、送信前に invalidParams に
    // マップしている。
    // 【補足】details の内容や型（文字列・数値・null・欠落）にかかわらず、すべて変換せず元のまま reject されることを確認する。
    const setSessionConfigOption = vi.fn();
    for (const shape of [
      {
        code: -32603,
        message: 'Internal error',
        data: { details: "Model 'qwen-typo' not found for authType 'openai'" },
      },
      {
        code: -32603,
        message: 'Internal error',
        data: { details: 'Missing API key for openai auth' },
      },
      { code: -32603, message: 'Internal error' },
      { code: -32603, message: 'Internal error', data: { details: 42 } },
      { code: -32603, message: 'Internal error', data: null },
    ]) {
      setSessionConfigOption.mockRejectedValueOnce(shape);
      await expect(
        applySessionStartupConfig(
          { setSessionConfigOption },
          'session',
          startupConfig,
        ),
      ).rejects.toBe(shape);
    }
  });

  // 【補足】reasoningEffort を省略した場合は model の設定 1 回だけを行い（推論オプションの無いモデルでも成功）、
  // reasoning_effort には触れないことを toHaveBeenCalledExactlyOnceWith で厳密に確認する。
  // parseSessionStartupConfig(...)! の `!` は非 null アサーション（undefined でないとコンパイラに伝える）。
  it('only selects the model when reasoning is omitted and no reasoning option exists', async () => {
    const modelServiceId = 'gpt-4.1(openai)';
    const setSessionConfigOption = vi.fn().mockResolvedValue({
      configOptions: options('high', modelServiceId).filter(
        (option) => option.id === 'model',
      ),
    });
    const config = parseSessionStartupConfig({ modelServiceId })!;
    expect(config).toEqual({ modelServiceId });
    expect(
      await applySessionStartupConfig(
        { setSessionConfigOption },
        'session',
        config,
      ),
    ).toEqual({ modelServiceId });
    expect(setSessionConfigOption).toHaveBeenCalledExactlyOnceWith('session', {
      sessionId: 'session',
      configId: 'model',
      value: modelServiceId,
    });
  });

  // 【補足】'default'（プロバイダー既定に任せる）を指定したときは、応答の現在値に応じて実際の状態を導く:
  // 'high' → enabled（effort 付き）、'none' → disabled、'default' → provider-default。
  // 'default' 指定時は応答値が要求と違っても失敗にしない（既定値が何に解決されたかを報告するだけ）。
  it.each(['high', 'none', 'default'])(
    'derives default acknowledgment from current reasoning %s',
    async (current) => {
      const setSessionConfigOption = vi
        .fn()
        .mockResolvedValue({ configOptions: options(current) });
      const result = await applySessionStartupConfig(
        { setSessionConfigOption },
        'session',
        { ...startupConfig, reasoningEffort: 'default' },
      );
      expect(result.reasoningEffort).toBe('default');
      expect(result.effectiveReasoning).toEqual(
        current === 'high'
          ? { state: 'enabled', effort: 'high' }
          : current === 'none'
            ? { state: 'disabled' }
            : { state: 'provider-default' },
      );
    },
  );

  // 【補足】'none' を明示した場合、2 回目の呼び出しで reasoning_effort に 'none' が送られ、
  // 結果が disabled として確認されることを検証する。mock.calls[1]?.[1] は「2 回目の呼び出しの第 2 引数」。
  it('applies explicit none and confirms disabled reasoning', async () => {
    const setSessionConfigOption = vi
      .fn()
      .mockResolvedValue({ configOptions: options('none') });
    const result = await applySessionStartupConfig(
      { setSessionConfigOption },
      'session',
      { ...startupConfig, reasoningEffort: 'none' },
    );
    expect(result).toEqual({
      ...startupConfig,
      reasoningEffort: 'none',
      effectiveReasoning: { state: 'disabled' },
    });
    expect(setSessionConfigOption.mock.calls[1]?.[1]).toMatchObject({
      configId: 'reasoning_effort',
      value: 'none',
    });
  });

  // 【補足】1 回目（model）の応答は正常で、2 回目（reasoning_effort）の応答が異常な 3 パターン
  // （要求 'high' に対し 'low' が返る / モデルが途中で別のものに変わる / 項目が空）で、
  // いずれも startup_config_rejected になることを検証する。設定が黙って違う状態で始まるのを防ぐため。
  it('fails when reasoning is not applied or model changes between responses', async () => {
    for (const configOptions of [
      options('low'),
      options('high', 'another(openai)'),
      [],
    ]) {
      const setSessionConfigOption = vi
        .fn()
        .mockResolvedValueOnce({ configOptions: options() })
        .mockResolvedValueOnce({ configOptions });
      await expect(
        applySessionStartupConfig(
          { setSessionConfigOption },
          'session',
          startupConfig,
        ),
      ).rejects.toMatchObject({ code: 'startup_config_rejected' });
    }
  });

  // 【補足】ブリッジ全体での統合的な検証。手順と確認点:
  // 1. sessionScope 'single'（通常は既存セッションに attach する）でも、startupConfig 付きの spawnOrAttach は
  //    既存の 'ordinary' に attach せず、新しいセッション 'configured' を作る（newSession 2 回、attached: false）。
  // 2. 設定は model → reasoning_effort の順に 'configured' だけへ送られ、適用結果が startupConfigApplied に載る。
  // 3. 子からのモデル更新通知（model-update）でデーモン状態の currentModelId も更新される。
  // 4. 既存セッション 'ordinary' のイベントを再生（lastEventId: 0）しても settings_changed が流れない
  //    （起動時設定は新セッション専用で、ワークスペース全体の設定変更として扱われない）。
  // イベント購読は AbortController で中断し、`for await` の非同期イテレーションで受け取ったイベント型を集めている。
  it('forces a fresh thread, applies model then effort without persistence or workspace events', async () => {
    const handle = makeChannel();
    const newSession = vi
      .spyOn(handle.agent, 'newSession')
      .mockResolvedValueOnce({ sessionId: 'ordinary' })
      .mockResolvedValueOnce({ sessionId: 'configured' });
    const setter = vi
      .spyOn(handle.agent, 'setSessionConfigOption')
      .mockImplementation(async (request) => {
        if (request.configId === 'model') {
          await handle.agentConnection.extNotification(
            'qwen/notify/session/model-update',
            {
              v: 1,
              sessionId: request.sessionId,
              currentModelId: startupConfig.modelServiceId,
            },
          );
        }
        return { configOptions: options() };
      });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionScope: 'single',
    });
    try {
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const session = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        startupConfig,
      });
      expect(newSession).toHaveBeenCalledTimes(2);
      expect(session).toMatchObject({
        sessionId: 'configured',
        attached: false,
        modelApplied: true,
        startupConfigApplied: {
          ...startupConfig,
          effectiveReasoning: { state: 'enabled', effort: 'high' },
        },
      });
      expect(setter.mock.calls.map(([request]) => request)).toEqual([
        {
          sessionId: 'configured',
          configId: 'model',
          value: startupConfig.modelServiceId,
        },
        {
          sessionId: 'configured',
          configId: 'reasoning_effort',
          value: 'high',
        },
      ]);
      expect(
        bridge
          .getDaemonStatusSnapshot()
          .sessions.find((entry) => entry.sessionId === 'configured')
          ?.currentModelId,
      ).toBe(startupConfig.modelServiceId);
      const abort = new AbortController();
      const events = bridge.subscribeEvents('ordinary', {
        signal: abort.signal,
        lastEventId: 0,
      });
      const replay: string[] = [];
      const reading = (async () => {
        for await (const event of events) replay.push(event.type);
      })();
      await new Promise((resolve) => setTimeout(resolve, 0));
      abort.abort();
      await reading;
      expect(replay).toContain('replay_complete');
      expect(replay).not.toContain('settings_changed');
      expect(bridge.getSessionSummary('ordinary')).toBeDefined();
    } finally {
      await bridge.shutdown();
    }
  });

  // 【補足】起動時設定の適用に失敗した場合、失敗した新セッション（'failed'）だけがロールバックで削除され、
  // 同じワークスペース・同じチャネル上の既存セッション（'sibling'）は影響を受けずにプロンプトを
  // 送れることを検証する。エラーには適用先の sessionId が載る。
  it('removes only the failed new session and leaves its sibling usable', async () => {
    const handle = makeChannel();
    vi.spyOn(handle.agent, 'newSession')
      .mockResolvedValueOnce({ sessionId: 'sibling' })
      .mockResolvedValueOnce({ sessionId: 'failed' });
    vi.spyOn(handle.agent, 'setSessionConfigOption')
      .mockResolvedValueOnce({ configOptions: options() })
      .mockRejectedValueOnce(
        RequestError.invalidParams(undefined, 'unsupported effort'),
      );
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    try {
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await expect(
        bridge.spawnOrAttach({ workspaceCwd: WS_A, startupConfig }),
      ).rejects.toMatchObject({
        code: 'startup_config_rejected',
        message: expect.stringContaining('unsupported effort'),
        // The rejection names the session it was applied to, so rollback
        // sites can name the orphaned recording even when the caller never
        // supplied an id.
        // 拒否エラーは適用先のセッションを名指しするので、呼び出し側が ID を指定していなくても、
        // ロールバック処理が取り残された記録（orphaned recording）を特定できる。
        sessionId: 'failed',
      });
      expect(() => bridge.getSessionSummary('failed')).toThrow();
      expect(bridge.getSessionSummary('sibling')).toBeDefined();
      await expect(
        bridge.sendPrompt('sibling', {
          sessionId: 'sibling',
          prompt: [{ type: 'text', text: 'still works' }],
        }),
      ).resolves.toBeDefined();
    } finally {
      await bridge.shutdown();
    }
  });
});
