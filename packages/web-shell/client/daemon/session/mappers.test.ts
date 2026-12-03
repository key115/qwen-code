/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type {
  DaemonEvent,
  DaemonWorkspaceProvidersStatus,
  DaemonWorkspaceSkillsStatus,
} from '@qwen-code/sdk/daemon';
import {
  applyConfigOptions,
  applySessionConfigContext,
  getConfigOptionsUpdate,
  mapWorkflowMode,
  getPlanExecutionMode,
  getReplayTokenCount,
  getReplayTokenUsage,
  mapProviderStatus,
  mapSessionContextModels,
  mapReasoningControls,
  mapWorkspaceSkills,
  selectGoalState,
  selectGoalStateFromRead,
  updateConnectionFromDaemonEvent,
} from './mappers.js';
import type { DaemonConnectionState } from './types.js';

// 【補足】このファイルの役割: mappers.ts（daemon から届くイベント・REST 応答を、Web Shell の UI 状態
// ＝ DaemonConnectionState などへ変換するマッパー群）のユニットテスト。
// 主な検証対象:
//   - モデル一覧・推論（reasoning）設定・スキル/スラッシュコマンドの変換
//   - トークン使用量（コンテキスト使用率表示）の replay からの復元
//   - updateConnectionFromDaemonEvent: daemon イベント 1 件で接続状態を更新する中心的なリデューサー。
//     セッション名、Goal（長時間タスクの目標）、git ブランチ/ステータス、Plan モード、バックグラウンド実行、
//     ワークフローモードなどの「古い/他ワークスペース由来/不正な」データで状態を巻き戻さないこと
// daemon 側のバージョン差（古い daemon が送る旧形式・欠落フィールド）にも耐えることを多く確認している。
// 純粋関数のテストなのでモックは使わず、イベントオブジェクトを手で組み立てて渡す。

// 【補足】セッションのモデルカタログ（availableModels の _meta）に載っている詳細情報（認証方式・
// ベースモデル・入力モダリティ・接続先 URL・API キーの環境変数名など）を UI のモデル情報へ漏れなく写す。
// daemon 側の contextLimit は UI 側では contextWindow という名前に変わる点も確認している。
it('preserves resolved model details from the session catalog', () => {
  const details = {
    authType: 'openai',
    baseModelId: 'qwen3.7-max',
    contextLimit: 1_000_000,
    modalities: { image: true, video: true, audio: false, pdf: false },
    baseUrl: 'https://models.example/v1',
    envKey: 'MODEL_API_KEY',
    isRuntime: true,
  };
  const result = mapSessionContextModels({
    v: 1,
    sessionId: 'session-models',
    workspaceCwd: '/workspace',
    state: {
      models: {
        currentModelId: 'qwen-route:v1:one',
        availableModels: [
          { modelId: 'qwen-route:v1:one', name: 'First route', _meta: details },
          {
            modelId: 'qwen-route:v1:two',
            name: 'Text route',
            _meta: { ...details, modalities: {}, isRuntime: false },
          },
        ],
      },
    },
  });
  const { contextLimit, ...expectedDetails } = details;
  expect(result?.models).toEqual([
    {
      id: 'qwen-route:v1:one',
      label: 'First route',
      ...expectedDetails,
      contextWindow: contextLimit,
    },
    {
      id: 'qwen-route:v1:two',
      label: 'Text route',
      ...expectedDetails,
      contextWindow: contextLimit,
      modalities: {},
      isRuntime: false,
    },
  ]);
});

// 【補足】applySessionConfigContext: セッション設定（context）の応答を接続状態へ反映する。
//   - availableModels: [] が明示されたら（catalog: true）モデル一覧を空にする（本当に空になったという情報）
//   - availableModels が無い部分的な応答（catalog: false）なら、既存の一覧を保持する（情報が無いだけ）
// どちらでも現在のモデルとコンテキストウィンドウは維持される。「空」と「欠落」を区別するのがポイント。
it.each([false, true])(
  'respects an explicit empty catalog while retaining a partial snapshot (catalog: %s)',
  (hasCatalog) => {
    const current: DaemonConnectionState = {
      status: 'connected',
      currentModel: 'qwen3.8-max',
      contextWindow: 1234,
      models: [{ id: 'qwen3.8-max' }],
    };
    const after = applySessionConfigContext(current, {
      v: 1,
      sessionId: 'observer',
      workspaceCwd: '/workspace',
      state: {
        models: {
          currentModelId: 'qwen3.8-max',
          ...(hasCatalog ? { availableModels: [] } : {}),
        },
      },
    });
    expect(after.models).toEqual(hasCatalog ? [] : current.models);
    expect(after.currentModel).toBe(current.currentModel);
    expect(after.contextWindow).toBe(current.contextWindow);
  },
);

// 【補足】サブスクリプションからログアウトしたことで、modelId が空の model_switched イベントが届いた場合、
// 現在のモデル選択とコンテキストウィンドウをクリアする（ログアウト後に古いモデルを表示し続けない）。
it('clears an observer selection on an empty model switch after logout', () => {
  const after = applyEvent(
    {
      status: 'connected',
      currentModel: 'qwen3.8-max',
      contextWindow: 1234,
    },
    {
      v: 1,
      id: 1,
      type: 'model_switched',
      data: { sessionId: 'observer', modelId: '', subscriptionSignedOut: true },
    } as DaemonEvent,
  );
  expect(after.currentModel).toBeUndefined();
  expect(after.contextWindow).toBeUndefined();
});

// 【補足】ヘルパー: スラッシュコマンド・スキル一覧の更新イベント（available_commands_update）を作る。
function availableCommandsEvent(
  availableCommands: Array<Record<string, unknown>>,
  availableSkills: string[],
): DaemonEvent {
  return {
    id: 1,
    v: 1,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'available_commands_update',
        availableCommands,
        availableSkills,
      },
    },
  } as DaemonEvent;
}

// 【補足】ヘルパー: updateConnectionFromDaemonEvent は React の setState 形式（値または
// 「前の値 → 次の値」の関数）で更新を通知するので、それを受け取って次の状態を計算し返す。
// React を使わずにリデューサーの結果だけを検証するための小さなアダプター。
function applyEvent(
  current: DaemonConnectionState,
  event: DaemonEvent,
): DaemonConnectionState {
  let next = current;
  updateConnectionFromDaemonEvent(event, (update) => {
    next = typeof update === 'function' ? update(next) : update;
  });
  return next;
}

// 【補足】ヘルパー: エージェント応答の断片（agent_message_chunk）に、トークン使用量 _meta.usage を付けたイベントを作る。
function usageEvent(
  id: number,
  usage: Record<string, unknown>,
  text = '',
): DaemonEvent {
  return {
    id,
    v: 1,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text },
        _meta: { usage },
      },
    },
  };
}

// 【補足】ターン完了イベント（使用量を持たないイベントの例として使う）。
const turnComplete: DaemonEvent = {
  id: 99,
  v: 1,
  type: 'turn_complete',
  data: { stopReason: 'end_turn' },
};

// 【補足】セッション名（displayName）と、その名前の由来 titleSource（'manual' = ユーザーが手動で付けた等）の扱い。
// 由来が手動なら自動タイトル生成で上書きしない、といった判断に使われるため、正しく保持・破棄されることを確認する。
describe('session title metadata', () => {
  // 【補足】手動リネームのイベントで、名前と由来 'manual' が両方記録される。
  it('keeps manual provenance with a renamed session', () => {
    expect(
      applyEvent(
        { status: 'connected' },
        {
          id: 1,
          v: 1,
          type: 'session_metadata_updated',
          data: {
            sessionId: 'session-1',
            displayName: 'Bug hunt',
            titleSource: 'manual',
          },
        },
      ),
    ).toMatchObject({
      displayName: 'Bug hunt',
      titleSource: 'manual',
    });
  });

  // 【補足】PR（プルリクエスト）の紐づけ時に、名前は同じで titleSource を含まないイベントが届いても、
  // 名前が変わっていないので 'manual' の由来を消さない。
  it('keeps manual provenance when a pr-only event echoes the same name', () => {
    const renamed = applyEvent(
      { status: 'connected' },
      {
        id: 1,
        v: 1,
        type: 'session_metadata_updated',
        data: {
          sessionId: 'session-1',
          displayName: 'Bug hunt',
          titleSource: 'manual',
        },
      },
    );
    expect(renamed).toMatchObject({
      displayName: 'Bug hunt',
      titleSource: 'manual',
    });
    expect(
      applyEvent(renamed, {
        id: 2,
        v: 1,
        type: 'session_metadata_updated',
        // The bridge's pr-binding publish echoes the name without a
        // provenance: binding a PR must not wipe the manual title.
        // ブリッジが PR 紐づけ時に送る通知は、由来（provenance）を付けずに名前だけを繰り返す。
        // PR を紐づけただけで手動タイトルの由来を消してはならない。
        data: {
          sessionId: 'session-1',
          displayName: 'Bug hunt',
          prs: [
            {
              number: 9260,
              url: 'https://github.com/QwenLM/qwen-code/pull/9260',
            },
          ],
        },
      }),
    ).toMatchObject({
      displayName: 'Bug hunt',
      titleSource: 'manual',
    });
  });

  // 【補足】逆に、由来を含まないイベントで名前自体が変わった場合は、手動の由来はもう当てはまらないので破棄する。
  it('drops provenance when an unstamped event changes the name', () => {
    const renamed = applyEvent(
      { status: 'connected' },
      {
        id: 1,
        v: 1,
        type: 'session_metadata_updated',
        data: {
          sessionId: 'session-1',
          displayName: 'Bug hunt',
          titleSource: 'manual',
        },
      },
    );
    const next = applyEvent(renamed, {
      id: 2,
      v: 1,
      type: 'session_metadata_updated',
      data: { sessionId: 'session-1', displayName: 'New name' },
    });
    expect(next.displayName).toBe('New name');
    expect(next.titleSource).toBeUndefined();
  });
});

// 【補足】mapReasoningControls: ACP の設定項目（configOptions）のうち 'reasoning_effort'（推論＝思考の強さ）を、
// UI の推論コントロール（ON/OFF と強さの選択肢）に変換する。'none' は推論 OFF、'default' はプロバイダー既定。
// _meta['qwenCode/reasoning'] には daemon からの追加情報（既定の強さ、有効化時に送る値、有効化可否など）が入る。
describe('mapReasoningControls', () => {
  // 【補足】enableValue（推論を ON にするとき送る値）は 'default' のときだけ採用し、それ以外（'max'・null・
  // false・undefined）は捨てる。未知の値をそのまま送り返して daemon 側で不正な設定にしないため。
  // 現在値 'none' なので enabled は false、表示上の強さは既定値 'medium'。
  it.each(['default', 'max', null, false, undefined])(
    'accepts only the explicit reset enable value %j',
    (enableValue) => {
      const result = mapReasoningControls([
        {
          id: 'reasoning_effort',
          currentValue: 'none',
          options: [{ value: 'none' }, { value: 'medium' }],
          _meta: {
            'qwenCode/reasoning': { defaultEffort: 'medium', enableValue },
          },
        },
      ]);
      expect(result).toEqual({
        enabled: false,
        effort: 'medium',
        efforts: ['medium'],
        defaultEffort: 'medium',
        ...(enableValue === 'default' ? { enableValue: 'default' } : {}),
      });
    },
  );

  // 【補足】canEnable は「明示的な false」のときだけ結果に残す（文字列 'false' や null は無視）。
  // 段階的な強さを選べるモデル（toggleOnly: false）でも ON/OFF だけのモデル（toggleOnly: true）でも同じ。
  it.each([false, true, 'false', null, undefined])(
    'preserves only an explicit cannot-enable capability %j for tiered and toggle-only controls',
    (canEnable) => {
      for (const toggleOnly of [false, true]) {
        const result = mapReasoningControls([
          {
            id: 'reasoning_effort',
            currentValue: 'none',
            options: [
              { value: 'none' },
              { value: 'default' },
              ...(toggleOnly ? [] : [{ value: 'low' }, { value: 'high' }]),
            ],
            _meta: { 'qwenCode/reasoning': { canEnable, toggleOnly } },
          },
        ]);
        expect(result?.enabled).toBe(false);
        if (canEnable === false)
          expect(result).toHaveProperty('canEnable', false);
        else expect(result).not.toHaveProperty('canEnable');
      }
    },
  );

  // 【補足】toggleOnly のモデルは強さを選べないので、efforts は空配列（UI は ON/OFF スイッチだけを出す）。
  it('maps toggle-only reasoning without exposing an effort list', () => {
    expect(
      mapReasoningControls([
        {
          id: 'reasoning_effort',
          currentValue: 'default',
          options: [{ value: 'none' }, { value: 'default' }],
          _meta: {
            'qwenCode/reasoning': { toggleOnly: true },
          },
        },
      ]),
    ).toEqual({
      enabled: true,
      effort: 'default',
      efforts: [],
    });
  });

  // 【補足】思考が必須（thinkingMandatory）のモデルは選択肢に 'none' が無い。そこへ勝手に
  // 「Thinking off」を作らず、canDisable: false（OFF にできない）として返す。
  it('maps mandatory reasoning without inventing Thinking off', () => {
    expect(
      mapReasoningControls([
        {
          id: 'reasoning_effort',
          currentValue: 'xhigh',
          options: [{ value: 'low' }, { value: 'medium' }, { value: 'xhigh' }],
          _meta: {
            'qwenCode/reasoning': {
              defaultEffort: 'xhigh',
              thinkingMandatory: true,
            },
          },
        },
      ]),
    ).toEqual({
      enabled: true,
      effort: 'xhigh',
      efforts: ['low', 'medium', 'xhigh'],
      defaultEffort: 'xhigh',
      canDisable: false,
    });
  });

  // 【補足】daemon が現在値 'default' を返したら、それをそのまま強さとして表示する。以前に選んでいた強さ
  // （休眠中の値）を UI 側で勝手に復元しない。efforts は 'none' と 'default' を除いた選択肢。
  it('does not restore a dormant effort when the daemon confirms default', () => {
    expect(
      mapReasoningControls([
        {
          id: 'reasoning_effort',
          currentValue: 'default',
          options: [
            { value: 'none', name: 'Thinking off' },
            { value: 'default', name: 'Provider default' },
            { value: 'low', name: 'Daemon Low' },
            { value: 'max', name: 'Daemon Max' },
          ],
        },
      ]),
    ).toEqual({
      enabled: true,
      effort: 'default',
      efforts: ['low', 'max'],
    });
  });
});

// 【補足】mapProviderStatus: ワークスペースのモデルプロバイダー状態（モデル選択メニューの元データ）の変換。
// 各モデルの configOptions から「そのモデルを選んだらどんな推論設定になるか」のプレビューを作る。
describe('mapProviderStatus reasoning preview', () => {
  it('maps a valid preview onto its model entry', () => {
    const result = mapProviderStatus(
      workspaceProvidersWithConfigOptions([
        {
          id: 'reasoning_effort',
          currentValue: 'xhigh',
          options: [
            { value: 'none' },
            { value: 'low' },
            { value: 'medium' },
            { value: 'xhigh' },
          ],
          _meta: {
            'qwenCode/reasoning': { defaultEffort: 'xhigh' },
          },
        },
      ]),
    );

    expect(result.models[0]?.reasoningPreview).toEqual({
      enabled: true,
      effort: 'xhigh',
      efforts: ['low', 'medium', 'xhigh'],
      defaultEffort: 'xhigh',
    });
  });

  it.each([
    { name: 'absent', configOptions: undefined },
    { name: 'empty', configOptions: [] },
    {
      name: 'missing Thinking off',
      configOptions: [
        {
          id: 'reasoning_effort',
          currentValue: 'xhigh',
          options: [{ value: 'default' }, { value: 'xhigh' }],
        },
      ],
    },
    {
      name: 'unknown current value',
      configOptions: [
        {
          id: 'reasoning_effort',
          currentValue: 'bogus',
          options: [{ value: 'none' }, { value: 'low' }],
        },
      ],
    },
  ])('ignores $name preview', ({ configOptions }) => {
    // 【補足】configOptions が無い・空・'none' を含まない・現在値が選択肢に無い、のいずれでもプレビューを付けない。
    // テスト名の $name は、each に渡したオブジェクトの name プロパティで置き換えられる。
    const result = mapProviderStatus(
      workspaceProvidersWithConfigOptions(configOptions),
    );
    expect(result.models[0]?.reasoningPreview).toBeUndefined();
  });
});

// 【補足】ヘルパー: プロバイダー 1 つ・モデル 1 つのワークスペース状態を作る。configOptions を渡したときだけ付与する。
function workspaceProvidersWithConfigOptions(
  configOptions: unknown[] | undefined,
): DaemonWorkspaceProvidersStatus {
  return {
    v: 1,
    workspaceCwd: '/workspace',
    initialized: true,
    current: { modelId: 'qwen3.8-max' },
    providers: [
      {
        kind: 'model_provider',
        status: 'ok',
        authType: 'qwen-oauth',
        current: true,
        models: [
          {
            modelId: 'qwen3.8-max',
            baseModelId: 'qwen3.8-max',
            name: 'Qwen 3.8 Max',
            isCurrent: true,
            isRuntime: false,
            ...(configOptions ? { configOptions } : {}),
          },
        ],
      },
    ],
  };
}

// 【補足】getReplayTokenCount / getReplayTokenUsage: セッションを開き直したとき、再生（replay）したイベント列から
// 直近のトークン使用量を復元する。UI のコンテキスト使用率（あと何トークン入るか）表示に使う。
// 使用量はエージェント応答イベントの _meta.usage に載っている。
describe('getReplayTokenCount', () => {
  it('returns undefined for an empty array', () => {
    expect(getReplayTokenCount([])).toBeUndefined();
  });

  // 【補足】使用量を持つイベントが 1 つも無ければ undefined（0 と区別して「不明」を表す）。
  it('returns undefined when no event carries usage', () => {
    const plainChunk: DaemonEvent = {
      id: 1,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'no usage here' },
        },
      },
    };
    expect(getReplayTokenCount([plainChunk, turnComplete])).toBeUndefined();
  });

  // 【補足】使用量はターンごとに増えていくので、最後に記録された値（23,000）を採用する。
  it('returns the latest usage, not the first', () => {
    expect(
      getReplayTokenCount([
        usageEvent(1, { inputTokens: 11_000 }),
        turnComplete,
        usageEvent(3, { inputTokens: 23_000 }),
        turnComplete,
      ]),
    ).toBe(23_000);
  });

  // 【補足】2 つの形式と、サブエージェントの扱いを確認する:
  //   - id 2: data.update で包まれていない「フラット」な旧形式で永続化された使用量も読める
  //   - id 3: parentToolCallId を持つ＝サブエージェント内部の応答。メインの会話のコンテキスト使用量とは
  //     無関係なので、より新しくても無視する
  it('restores flat persisted usage and ignores newer subagent usage', () => {
    const usage = { inputTokens: 23_000, totalTokens: 25_000 };
    const events: DaemonEvent[] = [
      usageEvent(1, { inputTokens: 11_000 }),
      {
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '' },
          _meta: { usage },
        },
      },
      {
        id: 3,
        v: 1,
        type: 'session_update',
        data: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '' },
          _meta: {
            parentToolCallId: 'agent-1',
            usage: { inputTokens: 1_000 },
          },
        },
      },
    ];

    expect(getReplayTokenUsage(events)).toEqual(usage);
    expect(getReplayTokenCount(events)).toBe(23_000);
  });

  // 【補足】getReplayTokenUsage は数値 1 つではなく、キャッシュ読み込み・入力・出力・思考・合計の内訳を返す。
  // 値 0 も「有効な最新値」として採用される（cachedReadTokens: 0 など）。
  it('returns the latest structured usage fields', () => {
    expect(
      getReplayTokenUsage([
        usageEvent(1, {
          cachedReadTokens: 10,
          inputTokens: 11_000,
          outputTokens: 100,
          thoughtTokens: 5,
          totalTokens: 11_105,
        }),
        turnComplete,
        usageEvent(3, {
          cachedReadTokens: 0,
          inputTokens: 23_279,
          outputTokens: 182,
          thoughtTokens: 0,
          totalTokens: 23_461,
        }),
      ]),
    ).toEqual({
      cachedReadTokens: 0,
      inputTokens: 23_279,
      outputTokens: 182,
      thoughtTokens: 0,
      totalTokens: 23_461,
    });
  });

  // 【補足】コンテキストの占有量としては入力トークン数が最も正確なので優先し、無ければ合計トークン数で代用する。
  it('prefers inputTokens over totalTokens and falls back to totalTokens', () => {
    expect(
      getReplayTokenCount([
        usageEvent(1, { inputTokens: 7_000, totalTokens: 7_500 }),
      ]),
    ).toBe(7_000);
    expect(getReplayTokenCount([usageEvent(1, { totalTokens: 7_500 })])).toBe(
      7_500,
    );
  });

  // 【補足】0 や数値でない値は壊れたデータとみなして無視し、それ以前の正しい値（5,000）を返す。
  it('ignores non-positive and non-numeric usage values', () => {
    expect(
      getReplayTokenCount([
        usageEvent(1, { inputTokens: 5_000 }),
        usageEvent(2, { inputTokens: 0 }),
        usageEvent(3, { inputTokens: 'NaN-ish' }),
      ]),
    ).toBe(5_000);
  });

  // 【補足】data が null の不正なイベントがあっても、例外にせず他のイベントの走査を続ける。
  it('skips events with non-record payloads and keeps scanning', () => {
    const nullData = {
      id: 2,
      v: 1,
      type: 'session_update',
      data: null,
    } as unknown as DaemonEvent;
    expect(
      getReplayTokenCount([usageEvent(1, { inputTokens: 500 }), nullData]),
    ).toBe(500);
  });

  // 【補足】data を読むと例外を投げる（Object.defineProperty で getter を仕込んだ）異常なイベントでも、
  // 1 件の不良データで使用量の復元全体が失敗しないことを確認する。
  it('skips events whose payload getter throws and keeps scanning', () => {
    const throwing = {
      id: 2,
      v: 1,
      type: 'session_update',
    } as DaemonEvent;
    Object.defineProperty(throwing, 'data', {
      get() {
        throw new Error('bad replay payload');
      },
    });
    expect(
      getReplayTokenCount([usageEvent(1, { inputTokens: 500 }), throwing]),
    ).toBe(500);
  });
});

// 【補足】mapWorkspaceSkills: ワークスペースのスキル（SKILL.md で定義される再利用可能な手順書）一覧を、
// 入力欄のスラッシュコマンド補完（/review など）用のコマンド情報に変換する。
describe('mapWorkspaceSkills', () => {
  it('returns empty commands and skills for undefined status', () => {
    expect(mapWorkspaceSkills(undefined)).toEqual({ commands: [], skills: [] });
  });

  // 【補足】status が 'disabled'（設定で無効化）のスキルは除外する。argumentHint（引数のヒント）は
  // ACP のコマンド形式 input.hint に写し、ヒントが無ければ input: null。_meta.source: 'skill' で
  // 通常のコマンドと区別できるようにする。
  it('maps workspace skills into skill slash commands', () => {
    const status: DaemonWorkspaceSkillsStatus = {
      v: 1,
      workspaceCwd: '/ws',
      initialized: true,
      skills: [
        {
          kind: 'skill',
          status: 'ok',
          name: 'review',
          description: 'Review a GitHub pull request',
          level: 'bundled',
          modelInvocable: true,
          argumentHint: '<pr-number>',
        },
        {
          kind: 'skill',
          status: 'ok',
          name: 'deep-research',
          description: '',
          level: 'bundled',
          modelInvocable: false,
        },
        {
          kind: 'skill',
          status: 'disabled',
          name: 'disabled-skill',
          description: 'Disabled in settings',
          level: 'project',
          modelInvocable: true,
        },
      ],
    };

    const result = mapWorkspaceSkills(status);

    expect(result.skills).toEqual(['review', 'deep-research']);
    expect(result.commands).toEqual([
      {
        name: 'review',
        description: 'Review a GitHub pull request',
        argumentHint: '<pr-number>',
        raw: {
          name: 'review',
          description: 'Review a GitHub pull request',
          input: { hint: '<pr-number>' },
          _meta: { source: 'skill' },
        },
      },
      {
        name: 'deep-research',
        description: '',
        raw: {
          name: 'deep-research',
          description: '',
          input: null,
          _meta: { source: 'skill' },
        },
      },
    ]);
  });
});

// 【補足】updateConnectionFromDaemonEvent: daemon イベント 1 件で接続状態（DaemonConnectionState）を更新する。
// 前半は Goal（/goal コマンドで設定する長期目標。エージェントが複数ターンにわたって追いかける）の状態管理。
// Goal のスナップショットはイベントや REST の読み込みで届くが、ネットワーク上で順序が入れ替わることがあるため、
// goalId（目標の識別子）・revision（改訂番号）・updatedAt（更新時刻）・clearedGoal（削除の記録＝tombstone）を
// 使って「古い情報で新しい状態を巻き戻さない」ことを細かく検証している。
describe('updateConnectionFromDaemonEvent', () => {
  // 【補足】応答イベントの _meta.goalState で Goal が設定され、goal: null のスナップショットで消えること。
  it('updates and clears the authoritative Goal snapshot', () => {
    const goal = {
      goalId: 'goal-1',
      revision: 2,
      objective: 'ship safely',
      status: 'active',
      evidenceCursor: { recordId: 'record-1' },
      turnCount: 3,
      activeTimeMs: 4_000,
      tokensUsed: 1_234,
      tokenBudget: 30_000_000,
      createdAt: 10,
      updatedAt: 20,
    };
    const active = applyEvent(
      { status: 'connected', workspaceCwd: '/workspace' },
      {
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            _meta: { goalState: { v: 2, goal, activity: 'running' } },
          },
        },
      } as DaemonEvent,
    );
    expect(active.goalState).toEqual({
      v: 2,
      goal,
      activity: 'running',
    });

    const cleared = applyEvent(active, {
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          _meta: { goalState: { v: 2, goal: null, activity: 'idle' } },
        },
      },
    } as DaemonEvent);
    expect(cleared.goalState).toEqual({
      v: 2,
      goal: null,
      activity: 'idle',
    });
  });

  // 【補足】同じ goalId で revision 7 を持っているところへ revision 6 のフレームが遅れて届いても無視する。
  // 結果が同じオブジェクト参照（toBe）であることで、状態が一切変わらない（React の再描画も起きない）ことを確認。
  it('does not regress the same Goal to an older revision', () => {
    const goal = {
      goalId: 'goal-1',
      revision: 7,
      objective: 'newer objective',
      status: 'paused' as const,
      evidenceCursor: { recordId: 'record-1' },
      turnCount: 3,
      activeTimeMs: 4_000,
      createdAt: 10,
      updatedAt: 30,
    };
    const current: DaemonConnectionState = {
      status: 'connected',
      workspaceCwd: '/workspace',
      goalState: { v: 2, goal, activity: 'idle' },
    };
    const next = applyEvent(current, {
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          _meta: {
            goalState: {
              v: 2,
              activity: 'running',
              goal: { ...goal, revision: 6, status: 'active', updatedAt: 20 },
            },
          },
        },
      },
    } as DaemonEvent);

    expect(next.goalState).toBe(current.goalState);
  });

  // 【補足】revision が同じなら updatedAt で新旧を判定する（20 < 30 なので新着は古い）。
  it('orders equal-revision Goal snapshots by updatedAt', () => {
    const current = {
      v: 2 as const,
      activity: 'idle' as const,
      goal: {
        goalId: 'goal-1',
        revision: 7,
        objective: 'ship safely',
        status: 'paused' as const,
        evidenceCursor: { recordId: 'record-1' },
        turnCount: 3,
        activeTimeMs: 4_000,
        createdAt: 10,
        updatedAt: 30,
      },
    };
    const stale = {
      ...current,
      activity: 'running' as const,
      goal: { ...current.goal, status: 'active' as const, updatedAt: 20 },
    };

    expect(selectGoalState(current, stale)).toBe(current);
  });

  // 【補足】「bare-null」= 削除記録（clearedGoal）を伴わない goal: null の読み込み結果。
  it('holds a bare-null Goal read back from the Goal it never observed', () => {
    // The stamp is what separates "the daemon cleared the goal I read" from
    // "the daemon answered before the goal I now hold existed".
    // 「daemon が、自分が読んだ Goal を消した」のか、「今持っている Goal ができる前に daemon が答えた」のかを
    // 区別するのが、読み込み開始時の記録（stamp）である。
    // 【補足】selectGoalStateFromRead の第 3 引数がその stamp で、「REST で読み込みを始めた時点で手元にあった goalId」。
    const created = {
      v: 2 as const,
      activity: 'running' as const,
      goal: {
        goalId: 'goal-new',
        revision: 1,
        objective: 'ship safely',
        status: 'active' as const,
        evidenceCursor: { recordId: 'record-1' },
        turnCount: 0,
        activeTimeMs: 0,
        createdAt: 10,
        updatedAt: 20,
      },
    };
    const bareNull = { v: 2 as const, goal: null, activity: 'idle' as const };

    // Issued while goal-less: cannot clear the goal that landed meanwhile...
    // Goal が無い時点で発行した読み込みは、その間に到着した Goal を消せない……
    expect(selectGoalStateFromRead(created, bareNull, undefined)).toBe(created);
    // ...and leaves no tombstone, so the goal's own later frames still apply.
    // ……そして削除の記録（tombstone）も残さないので、その Goal 自身の後続フレームは引き続き適用される。
    expect(selectGoalState(created, { ...created, activity: 'idle' })).toEqual({
      ...created,
      activity: 'idle',
    });
    // Issued while holding this goal: the clear is authoritative.
    // この Goal を持っている間に発行した読み込みなら、削除は正しい（信頼できる）。
    expect(
      selectGoalStateFromRead(created, bareNull, 'goal-new').goal,
    ).toBeNull();
    // A tombstoned clear is authoritative whatever the read observed.
    // 削除の記録（clearedGoal）付きの削除は、読み込み時に何を見ていたかに関係なく正しい。
    expect(
      selectGoalStateFromRead(
        created,
        {
          ...bareNull,
          clearedGoal: { goalId: 'goal-new', revision: 2, updatedAt: 30 },
        },
        undefined,
      ).goal,
    ).toBeNull();
  });

  // 【補足】Goal を削除した後に、削除前の古いスナップショットが届いても Goal を復活させない。
  it('does not resurrect a cleared Goal from a stale snapshot', () => {
    const active = {
      v: 2 as const,
      activity: 'running' as const,
      goal: {
        goalId: 'goal-1',
        revision: 7,
        objective: 'ship safely',
        status: 'active' as const,
        evidenceCursor: { recordId: 'record-1' },
        turnCount: 3,
        activeTimeMs: 4_000,
        createdAt: 10,
        updatedAt: 30,
      },
    };
    const cleared = selectGoalState(active, {
      v: 2,
      goal: null,
      activity: 'idle',
    });

    expect(selectGoalState(cleared, active)).toBe(cleared);
  });

  it('does not resurrect a replaced Goal from a stale snapshot', () => {
    // A replacement mints a new goalId and `goal-runtime` sends no
    // `clearedGoal` tombstone for it, so the replaced goal's ordering identity
    // is the only thing that can reject its late frames.
    // 置き換え（replacement）では新しい goalId が発行され、`goal-runtime` はそれに対して `clearedGoal` の
    // 削除記録を送らない。そのため、置き換えられた Goal の遅れて届くフレームを拒否できる手がかりは、
    // 置き換えられた Goal の順序情報（goalId・revision・updatedAt）しかない。
    const replaced = {
      v: 2 as const,
      activity: 'running' as const,
      goal: {
        goalId: 'goal-a',
        revision: 4,
        objective: 'first objective',
        status: 'active' as const,
        evidenceCursor: { recordId: 'record-a' },
        turnCount: 2,
        activeTimeMs: 2_000,
        createdAt: 10,
        updatedAt: 30,
      },
    };
    const replacement = {
      v: 2 as const,
      activity: 'running' as const,
      goal: {
        goalId: 'goal-b',
        revision: 1,
        objective: 'replacement objective',
        status: 'active' as const,
        evidenceCursor: { recordId: 'record-b' },
        turnCount: 0,
        activeTimeMs: 0,
        createdAt: 40,
        updatedAt: 50,
      },
    };

    const current = selectGoalState(replaced, replacement);
    expect(current).toBe(replacement);
    expect(selectGoalState(current, replaced)).toBe(current);
  });

  // 【補足】a → b → c と 2 回置き換えた後も、a・b どちらの古いフレームも拒否し続ける（台帳が引き継がれる）。
  it('keeps rejecting a replaced Goal across further replacements', () => {
    const first = {
      v: 2 as const,
      activity: 'running' as const,
      goal: {
        goalId: 'goal-a',
        revision: 4,
        objective: 'first objective',
        status: 'active' as const,
        evidenceCursor: { recordId: 'record-a' },
        turnCount: 2,
        activeTimeMs: 2_000,
        createdAt: 10,
        updatedAt: 30,
      },
    };
    const second = {
      ...first,
      goal: {
        ...first.goal,
        goalId: 'goal-b',
        revision: 1,
        objective: 'second objective',
        updatedAt: 50,
      },
    };
    const third = {
      ...first,
      goal: {
        ...first.goal,
        goalId: 'goal-c',
        revision: 1,
        objective: 'third objective',
        updatedAt: 70,
      },
    };

    const current = selectGoalState(selectGoalState(first, second), third);
    expect(current).toBe(third);
    expect(selectGoalState(current, first)).toBe(current);
    expect(selectGoalState(current, second)).toBe(current);
  });

  // 【補足】goal-1 を削除 → goal-2 が開始、の後に goal-1 の古いフレームが届いても復活させない。
  it('does not resurrect a cleared Goal after a new Goal starts', () => {
    const active = {
      v: 2 as const,
      activity: 'running' as const,
      goal: {
        goalId: 'goal-1',
        revision: 7,
        objective: 'ship safely',
        status: 'active' as const,
        evidenceCursor: { recordId: 'record-1' },
        turnCount: 3,
        activeTimeMs: 4_000,
        createdAt: 10,
        updatedAt: 30,
      },
    };
    const cleared = selectGoalState(active, {
      v: 2,
      goal: null,
      activity: 'idle',
    });
    const next = selectGoalState(cleared, {
      ...active,
      goal: {
        ...active.goal,
        goalId: 'goal-2',
        revision: 1,
        objective: 'next objective',
        updatedAt: 60,
      },
    });

    // The cleared goal's identity survives the new goal, so a frame the daemon
    // emitted before the clear cannot come back over it.
    // 削除された Goal の識別情報は新しい Goal が始まっても残るので、daemon が削除前に送ったフレームが
    // 後から届いても上書きできない。
    expect(selectGoalState(next, active)).toBe(next);
  });

  // 【補足】ただし置き換えられた Goal（goal-a）でも、daemon が revision を進めた（4 → 5）新しいフレームを
  // 送ってきたら、それは本当に再開されたものなので受け入れる（永久に拒否するわけではない）。
  it('accepts a superseded Goal again when the daemon advances its revision', () => {
    const first = {
      v: 2 as const,
      activity: 'running' as const,
      goal: {
        goalId: 'goal-a',
        revision: 4,
        objective: 'first objective',
        status: 'active' as const,
        evidenceCursor: { recordId: 'record-a' },
        turnCount: 2,
        activeTimeMs: 2_000,
        createdAt: 10,
        updatedAt: 30,
      },
    };
    const second = {
      ...first,
      goal: {
        ...first.goal,
        goalId: 'goal-b',
        revision: 1,
        objective: 'second objective',
        updatedAt: 50,
      },
    };
    const revived = {
      ...first,
      goal: { ...first.goal, revision: 5, updatedAt: 80 },
    };

    const current = selectGoalState(first, second);
    expect(selectGoalState(current, revived)).toBe(revived);
  });

  // 【補足】別の Goal（goal-g）を対象とした削除記録が遅れて届いても、現在の置き換え後の Goal（goal-h）は消さない。
  it('does not apply a delayed clear tombstone to a replacement Goal', () => {
    const replacement = {
      v: 2 as const,
      activity: 'running' as const,
      goal: {
        goalId: 'goal-h',
        revision: 1,
        objective: 'replacement',
        status: 'active' as const,
        evidenceCursor: { recordId: 'record-h' },
        turnCount: 0,
        activeTimeMs: 0,
        createdAt: 40,
        updatedAt: 50,
      },
    };
    const current: DaemonConnectionState = {
      status: 'connected',
      workspaceCwd: '/workspace',
      goalState: replacement,
    };
    const next = applyEvent(current, {
      id: 2,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          _meta: {
            goalState: {
              v: 2,
              goal: null,
              activity: 'idle',
              clearedGoal: {
                goalId: 'goal-g',
                revision: 4,
                updatedAt: 30,
              },
            },
          },
        },
      },
    } as DaemonEvent);

    expect(next.goalState).toBe(replacement);
  });

  it('carries limitKind through from the wire', () => {
    // The mapper rebuilds the Goal record field-by-field after validating it,
    // which is exactly how a newly added field gets dropped in silence. No
    // client logic keys off `limitKind` any more (resumability is decided by
    // status alone; the reducer resumes an evidence-limited Goal by restarting
    // its window), but the wire copy is the client's only copy of the record
    // -- the pin is that mapping does not quietly narrow it.
    // マッパーは Goal レコードを検証した後、フィールドを 1 つずつ組み立て直す。これはまさに、新しく
    // 追加されたフィールドが黙って落とされてしまう原因になる処理である。今やクライアント側のロジックで
    // `limitKind` を見る箇所は無い（再開できるかは status だけで決まり、リデューサーは証跡（evidence）上限で
    // 止まった Goal をそのウィンドウを再開することで再開させる）。しかし通信で届いた値がクライアントにとって
    // そのレコードの唯一のコピーなので、ここで固定（pin）しているのは「変換で情報を黙って削らない」ことである。
    // 【補足】limitKind は Goal が usage_limited（上限到達で停止）になった理由の種類。
    const next = applyEvent(
      { status: 'connected', workspaceCwd: '/workspace' },
      {
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            _meta: {
              goalState: {
                v: 2,
                activity: 'idle',
                goal: {
                  goalId: 'goal-1',
                  revision: 3,
                  objective: 'ship it',
                  status: 'usage_limited',
                  evidenceCursor: { recordId: 'record-1' },
                  turnCount: 2,
                  activeTimeMs: 10,
                  createdAt: 1,
                  updatedAt: 2,
                  lastReason: 'evidence catalog exhausted',
                  limitKind: 'evidence_catalog',
                },
              },
            },
          },
        },
      } as DaemonEvent,
    );

    expect(next.goalState?.goal).toMatchObject({
      status: 'usage_limited',
      limitKind: 'evidence_catalog',
    });
  });

  // 【補足】トークン予算（token_budget）超過で止まった場合の limitKind も保持される。
  it('carries a token_budget limitKind through from the wire', () => {
    const next = applyEvent(
      { status: 'connected', workspaceCwd: '/workspace' },
      {
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            _meta: {
              goalState: {
                v: 2,
                activity: 'idle',
                goal: {
                  goalId: 'goal-1',
                  revision: 3,
                  objective: 'ship it',
                  status: 'usage_limited',
                  evidenceCursor: { recordId: 'record-1' },
                  turnCount: 2,
                  activeTimeMs: 10,
                  createdAt: 1,
                  updatedAt: 2,
                  lastReason: 'The Goal spent its autonomous token budget.',
                  limitKind: 'token_budget',
                },
              },
            },
          },
        },
      } as DaemonEvent,
    );

    expect(next.goalState?.goal).toMatchObject({
      status: 'usage_limited',
      limitKind: 'token_budget',
    });
  });

  it.each(['turn_budget', 'time_budget'])(
    'carries a %s limitKind through from the wire',
    (limitKind) => {
      // The mapper enumerates the kinds by value, so a kind it does not name
      // is dropped on the live path even though the daemon sent it.
      // マッパーは種類を値で列挙して判定しているので、列挙に無い種類は daemon が送ってきても
      // ライブ経路（イベント経由の更新）で落とされてしまう。
      // 【補足】そのためターン数上限（turn_budget）・稼働時間上限（time_budget）も列挙に含まれていることを確認し、
      // あわせて上限値 turnBudget / activeTimeBudgetMs も引き継がれることを確かめる。
      const next = applyEvent(
        { status: 'connected', workspaceCwd: '/workspace' },
        {
          id: 1,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              _meta: {
                goalState: {
                  v: 2,
                  activity: 'idle',
                  goal: {
                    goalId: 'goal-1',
                    revision: 3,
                    objective: 'ship it',
                    status: 'usage_limited',
                    evidenceCursor: { recordId: 'record-1' },
                    turnCount: 20,
                    activeTimeMs: 1_800_000,
                    turnBudget: 20,
                    activeTimeBudgetMs: 1_800_000,
                    createdAt: 1,
                    updatedAt: 2,
                    limitKind,
                  },
                },
              },
            },
          },
        } as DaemonEvent,
      );

      expect(next.goalState?.goal).toMatchObject({
        limitKind,
        turnBudget: 20,
        activeTimeBudgetMs: 1_800_000,
      });
    },
  );

  it('leaves out the cadence ceilings when the daemon omits them', () => {
    // Spreading them in unconditionally would leave `turnBudget: undefined` on
    // the record, which renders the same but does not compare the same.
    // 無条件にスプレッドで展開すると、レコードに `turnBudget: undefined` が残ってしまう。描画結果は同じだが、
    // 比較（構造の等価判定）では同じにならない。
    // 【補足】cadence ceilings = ターン数・稼働時間の上限値。daemon が送らなければキー自体を作らない。
    const next = applyEvent(
      { status: 'connected', workspaceCwd: '/workspace' },
      {
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            _meta: {
              goalState: {
                v: 2,
                activity: 'running',
                goal: {
                  goalId: 'goal-1',
                  revision: 3,
                  objective: 'ship it',
                  status: 'active',
                  evidenceCursor: { recordId: 'record-1' },
                  turnCount: 2,
                  activeTimeMs: 10,
                  createdAt: 1,
                  updatedAt: 2,
                },
              },
            },
          },
        },
      } as DaemonEvent,
    );

    const goal = next.goalState?.goal;
    expect(goal).toBeDefined();
    expect(Object.keys(goal!)).not.toContain('turnBudget');
    expect(Object.keys(goal!)).not.toContain('activeTimeBudgetMs');
  });

  it('drops the checkpoint health an older daemon still sends', () => {
    // Goals no longer run evidence checkpoints and no surface draws these
    // two fields, so the field-by-field rebuild leaves them behind.
    // Goal はもう証跡チェックポイント（evidence checkpoint）を実行せず、この 2 フィールドを描画する画面も無い。
    // そのためフィールド単位の組み立て直しでは、これらを持ち越さない。
    // 【補足】古い daemon がまだ送ってくる不要フィールドを、UI 状態に紛れ込ませないことの確認。
    const next = applyEvent(
      { status: 'connected', workspaceCwd: '/workspace' },
      {
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            _meta: {
              goalState: {
                v: 2,
                activity: 'idle',
                goal: {
                  goalId: 'goal-1',
                  revision: 3,
                  objective: 'ship it',
                  status: 'active',
                  evidenceCursor: { recordId: 'record-1' },
                  turnCount: 2,
                  activeTimeMs: 10,
                  createdAt: 1,
                  updatedAt: 2,
                  checkpointStalls: 2,
                  lastCheckpointFailure: 'Error: provider failed',
                },
              },
            },
          },
        },
      } as DaemonEvent,
    );

    expect(next.goalState?.goal).toMatchObject({ status: 'active' });
    expect(next.goalState?.goal).not.toHaveProperty('checkpointStalls');
    expect(next.goalState?.goal).not.toHaveProperty('lastCheckpointFailure');
  });

  // 【補足】未知の limitKind（'not-a-kind'）はそのまま通さずに捨てる。UI が想定外の値で表示を誤らないため。
  it('drops an unknown limitKind rather than passing it through', () => {
    const next = applyEvent(
      { status: 'connected', workspaceCwd: '/workspace' },
      {
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            _meta: {
              goalState: {
                v: 2,
                activity: 'idle',
                goal: {
                  goalId: 'goal-1',
                  revision: 3,
                  objective: 'ship it',
                  status: 'paused',
                  evidenceCursor: { recordId: 'record-1' },
                  turnCount: 2,
                  activeTimeMs: 10,
                  createdAt: 1,
                  updatedAt: 2,
                  limitKind: 'not-a-kind',
                },
              },
            },
          },
        },
      } as DaemonEvent,
    );

    expect(next.goalState?.goal?.limitKind).toBeUndefined();
  });

  it('leaves out the spend keys when the daemon omits them', () => {
    // Older daemons send neither field. Spreading them in unconditionally
    // would leave `tokensUsed: undefined` on the record, which reads the same
    // to the renderer but not to the structural comparisons this state goes
    // through.
    // 古い daemon はこの 2 フィールド（消費トークン数とトークン予算）をどちらも送らない。無条件にスプレッドで
    // 展開すると、レコードに `tokensUsed: undefined` が残る。描画側から見れば同じだが、この状態が通る
    // 構造比較では同じにならない。
    const next = applyEvent(
      { status: 'connected', workspaceCwd: '/workspace' },
      {
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            _meta: {
              goalState: {
                v: 2,
                activity: 'running',
                goal: {
                  goalId: 'goal-1',
                  revision: 3,
                  objective: 'ship it',
                  status: 'active',
                  evidenceCursor: { recordId: 'record-1' },
                  turnCount: 2,
                  activeTimeMs: 10,
                  createdAt: 1,
                  updatedAt: 2,
                },
              },
            },
          },
        },
      } as DaemonEvent,
    );

    const goal = next.goalState?.goal;
    expect(goal).toBeDefined();
    expect(Object.keys(goal!)).not.toContain('tokensUsed');
    expect(Object.keys(goal!)).not.toContain('tokenBudget');
  });

  // 【補足】goal が空オブジェクト（必須フィールド欠落）のような不正なスナップショットは無視し、状態を変えない。
  it('ignores malformed Goal snapshots', () => {
    const current: DaemonConnectionState = {
      status: 'connected',
      workspaceCwd: '/workspace',
      goalState: { v: 2, goal: null, activity: 'idle' },
    };
    const next = applyEvent(current, {
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          _meta: { goalState: { v: 2, goal: {}, activity: 'running' } },
        },
      },
    } as DaemonEvent);

    expect(next.goalState).toBe(current.goalState);
  });

  // 【補足】ここから git 情報（入力欄付近に表示する現在のブランチ・変更状況）の更新。
  // git_branch_changed でブランチが変わり、branch: null（git 管理外になった等）で消える。
  it('updates and clears the current git branch', () => {
    const changed = applyEvent(
      { status: 'connected', workspaceCwd: '/workspace', gitBranch: 'main' },
      {
        v: 1,
        type: 'git_branch_changed',
        data: { workspaceCwd: '/workspace', branch: 'feature/web-shell' },
      },
    );
    expect(changed.gitBranch).toBe('feature/web-shell');

    const cleared = applyEvent(changed, {
      v: 1,
      type: 'git_branch_changed',
      data: { workspaceCwd: '/workspace', branch: null },
    });
    expect(cleared.gitBranch).toBeUndefined();
  });

  // 【補足】ワークスペースを切り替えた直後に、前のワークスペースのブランチ変更通知が遅れて届いても反映しない。
  it('ignores git branch changes from a previous workspace', () => {
    const current = {
      status: 'connected' as const,
      workspaceCwd: '/workspace/current',
      gitBranch: 'main',
    };

    const next = applyEvent(current, {
      v: 1,
      type: 'git_branch_changed',
      data: { workspaceCwd: '/workspace/previous', branch: 'stale-branch' },
    });

    expect(next).toBe(current);
  });

  // 【補足】standalone / Live セッションの作業ディレクトリは daemon 内部の実行環境なので、そのブランチは
  // ユーザーのプロジェクトとは無関係。表示すると誤解を招くため反映しない（以下 2 件）。
  it('ignores git branch changes for standalone sessions', () => {
    const current: DaemonConnectionState = {
      status: 'connected',
      sessionContext: { kind: 'standalone' },
    };

    const next = applyEvent(current, {
      v: 1,
      type: 'git_branch_changed',
      data: { branch: 'internal-runtime-branch' },
    });

    expect(next).toBe(current);
  });

  it('ignores git branch changes for Live sessions', () => {
    const current: DaemonConnectionState = {
      status: 'connected',
      sessionContext: { kind: 'live' },
    };

    const next = applyEvent(current, {
      v: 1,
      type: 'git_branch_changed',
      data: { branch: 'internal-runtime-branch' },
    });

    expect(next).toBe(current);
  });

  // 【補足】git_status_changed（v: 2 の詳細版。ステージ済みファイル数など）は現在のワークスペース宛てなら保存する。
  // 以下 3 件は、ブランチと同様に前のワークスペース・standalone・Live 宛てなら無視することの確認。
  it('stores the enriched git status pushed for the current workspace', () => {
    const next = applyEvent(
      { status: 'connected', workspaceCwd: '/workspace' },
      {
        v: 1,
        type: 'git_status_changed',
        data: {
          v: 2,
          workspaceCwd: '/workspace',
          branch: 'main',
          staged: 2,
          computedAt: 1_700_000_000_000,
        },
      },
    );

    expect(next.gitStatus).toMatchObject({
      workspaceCwd: '/workspace',
      branch: 'main',
      staged: 2,
    });
  });

  it('ignores git status pushes from a previous workspace', () => {
    const current = {
      status: 'connected' as const,
      workspaceCwd: '/workspace/current',
    };

    const next = applyEvent(current, {
      v: 1,
      type: 'git_status_changed',
      data: {
        v: 2,
        workspaceCwd: '/workspace/previous',
        branch: 'stale-branch',
        staged: 9,
      },
    });

    expect(next).toBe(current);
  });

  it('ignores git status pushes for standalone sessions', () => {
    const current: DaemonConnectionState = {
      status: 'connected',
      sessionContext: { kind: 'standalone' },
    };

    const next = applyEvent(current, {
      v: 1,
      type: 'git_status_changed',
      data: { v: 2, branch: 'main', staged: 3 },
    });

    expect(next).toBe(current);
  });

  it('ignores git status pushes for Live sessions', () => {
    const current: DaemonConnectionState = {
      status: 'connected',
      sessionContext: { kind: 'live' },
    };

    const next = applyEvent(current, {
      v: 1,
      type: 'git_status_changed',
      data: {
        v: 2,
        branch: 'internal-runtime-branch',
        staged: 1,
      },
    });

    expect(next).toBe(current);
  });

  // 【補足】ここからスラッシュコマンド・スキル一覧の更新（available_commands_update）。一覧は差分ではなく丸ごと置き換え。
  it('replaces commands and skills from an available_commands_update', () => {
    const next = applyEvent(
      { status: 'connected', workspaceCwd: '/workspace' },
      availableCommandsEvent(
        [{ name: 'review', description: 'Review a PR', input: null }],
        ['review'],
      ),
    );

    expect(next.commands?.map((command) => command.name)).toEqual(['review']);
    expect(next.skills).toEqual(['review']);
  });

  // 【補足】_meta の source（コマンドの出どころ）と altNames（別名。/summarize で /compress を呼べる等）を
  // コマンド情報に写す。補完候補に別名でもヒットさせるため。
  it('maps command aliases from available_commands_update metadata', () => {
    const next = applyEvent(
      { status: 'connected', workspaceCwd: '/workspace' },
      availableCommandsEvent(
        [
          {
            name: 'compress',
            description: 'Compress context',
            input: null,
            _meta: { source: 'builtin-command', altNames: ['summarize'] },
          },
        ],
        [],
      ),
    );

    expect(next.commands).toEqual([
      expect.objectContaining({
        name: 'compress',
        source: 'builtin-command',
        altNames: ['summarize'],
      }),
    ]);
  });

  // 【補足】daemon の実際の通信形式では、スキル一覧は _meta.availableSkills に入れ子で入っている。
  it('reads nested availableSkills from the daemon wire shape', () => {
    const next = applyEvent(
      { status: 'connected', workspaceCwd: '/workspace' },
      {
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: [
              { name: 'review', description: 'Review a PR', input: null },
            ],
            _meta: { availableSkills: ['review'] },
          },
        },
      } as DaemonEvent,
    );

    expect(next.skills).toEqual(['review']);
  });

  // 【補足】入れ子とフラット（update 直下）の両方がある場合はフラット側を優先する。
  it('prefers flat availableSkills when both wire shapes are present', () => {
    const next = applyEvent(
      { status: 'connected', workspaceCwd: '/workspace' },
      {
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: [],
            availableSkills: ['flat-skill'],
            _meta: { availableSkills: ['nested-skill'] },
          },
        },
      } as DaemonEvent,
    );

    expect(next.skills).toEqual(['flat-skill']);
  });

  it('clears stale commands when the update reports an empty list', () => {
    // The daemon snapshot is authoritative: a list that shrank to empty must
    // not leave the previous commands autocompleting. Keying on length would
    // preserve the stale entries.
    // daemon のスナップショットが正（authoritative）である。一覧が空に縮んだ場合、以前のコマンドが補完候補に
    // 残り続けてはならない。配列の長さで判定（空なら更新しない等）すると、古い項目が残ってしまう。
    const next = applyEvent(
      {
        status: 'connected',
        workspaceCwd: '/workspace',
        commands: [
          {
            name: 'review',
            description: '',
            raw: { name: 'review', description: '', input: null },
          },
        ],
        skills: ['review'],
      },
      availableCommandsEvent([], []),
    );

    expect(next.commands).toEqual([]);
    expect(next.skills).toEqual([]);
  });
});

// 【補足】Plan モード（エージェントがまず計画を立て、承認されるまで実行しないモード）の状態管理。
// planExecutionMode は「計画を承認した後、どの承認モード（yolo = 確認なしで実行、auto-edit = 編集は自動承認 等）で
// 実行するか」を表す。Plan モード中だけ意味を持つ値。
describe('Plan connection state', () => {
  // 【補足】承認モード変更イベント・セッションスナップショットのどちらでも、Plan に入ると currentMode と
  // planExecutionMode を一緒に設定し、Plan から抜ける（yolo へ）と planExecutionMode を消す。
  it.each(['approval_mode_changed', 'session_snapshot'])(
    'maps workflow and execution permission together from %s',
    (type) => {
      const planning = applyEvent(
        { status: 'connected' },
        {
          id: 1,
          v: 1,
          type,
          data: {
            next: 'plan',
            currentApprovalMode: 'plan',
            planExecutionMode: 'yolo',
          },
        },
      );
      expect(planning).toMatchObject({
        currentMode: 'plan',
        planExecutionMode: 'yolo',
      });
      const done = applyEvent(planning, {
        id: 2,
        v: 1,
        type,
        data: { next: 'yolo', currentApprovalMode: 'yolo' },
      });
      expect(done.currentMode).toBe('yolo');
      expect(done.planExecutionMode).toBeUndefined();
    },
  );

  // 【補足】getPlanExecutionMode: セッション設定から実行モードを読むのは、現在のモードが 'plan' のときだけ。
  // それ以外のモードでは _meta に値が残っていても undefined を返す。
  it('reads execution permission only while the context is in Plan', () => {
    const context = {
      v: 1 as const,
      sessionId: 's',
      workspaceCwd: '/workspace',
      state: {
        modes: {
          currentModeId: 'plan',
          _meta: { planExecutionMode: 'auto-edit' },
        },
      },
    };
    expect(getPlanExecutionMode(context)).toBe('auto-edit');
    context.state.modes.currentModeId = 'default';
    expect(getPlanExecutionMode(context)).toBeUndefined();
  });
});

// 【補足】バックグラウンド実行（バックグラウンドタスクの完了通知などをきっかけに、ユーザー操作なしで
// エージェントが自動的にターンを開始する仕組み）の状態。backgroundTurn がある間、UI は「実行中」を表示する。
describe('background execution state', () => {
  const backgroundTurn = {
    turnId: 'auto-1',
    taskId: 'task-1',
    kind: 'agent' as const,
    startedAt: 10,
  };
  // 【補足】_meta.source が 'background_notification_turn_started' のイベントでだけ開始状態になる。
  // 別のターン（promptId 'older-turn'）の完了イベントでは終了させず（状態は同一参照のまま）、
  // 同じ turnId 'auto-1' の完了イベントで初めて backgroundTurn を消す。
  it('starts explicitly and ignores another execution terminal', () => {
    const started = applyEvent(
      { status: 'connected' },
      {
        v: 1,
        id: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Continue' },
            _meta: {
              source: 'background_notification_turn_started',
              backgroundTurn,
            },
          },
        },
      },
    );
    expect(started.backgroundTurn).toEqual(backgroundTurn);
    const stale = applyEvent(started, {
      ...turnComplete,
      data: { promptId: 'older-turn' },
    });
    expect(stale).toBe(started);
    expect(
      applyEvent(stale, { ...turnComplete, data: { promptId: 'auto-1' } })
        .backgroundTurn,
    ).toBeUndefined();
  });
  // 【補足】source が 'background_notification_response'（永続化された応答メッセージ側のメタデータ）の場合は、
  // backgroundTurn 情報を含んでいても「実行中」とは推定しない。履歴の再生で実行中表示が誤って出るのを防ぐ。
  it('does not infer running state from arbitrary persisted reply metadata', () => {
    expect(
      applyEvent(
        { status: 'connected' },
        {
          v: 1,
          id: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              _meta: {
                source: 'background_notification_response',
                backgroundTurn,
              },
            },
          },
        },
      ).backgroundTurn,
    ).toBeUndefined();
  });
});

// 【補足】完了したバックグラウンドターンの開始イベントが、再生（replay）などで再び届いても実行中に戻さない。
it('does not revive a completed background turn from its repeated start', () => {
  const backgroundTurn = {
    turnId: 'auto-1',
    taskId: 'task-1',
    kind: 'agent' as const,
    startedAt: 100,
  };
  const finished = applyEvent(
    { status: 'connected', backgroundTurn },
    { ...turnComplete, data: { promptId: 'auto-1' } },
  );
  const replayed = applyEvent(finished, {
    v: 1,
    id: 100,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'agent_message_chunk',
        _meta: {
          source: 'background_notification_turn_started',
          backgroundTurn,
        },
      },
    },
  });
  expect(replayed.backgroundTurn).toBeUndefined();
});

// 【補足】ワークフローモード設定（configOptions の 'workflow_mode'）の解釈。
// requested = ユーザーが ON にしたか、available = その環境で利用可能か、effective = 実際に有効か（両方 true のとき）。
// workflowModeStatus: 'ready'（正しく読めた）/ 'unknown'（データが不正・不明）/ 'unsupported'（daemon が項目を持たない）。
// 不正なデータを「OFF」と表示すると、ユーザーは実際の状態を誤解するため、'unknown' として区別する。
describe('Workflow mode configuration', () => {
  // 【補足】ヘルパー: 正しい形のワークフローモード設定項目を作る。メタデータは 'qwen.workflowMode' キーに入る。
  const option = (requested: boolean, available = true) => ({
    id: 'workflow_mode',
    type: 'select',
    currentValue: requested ? 'on' : 'off',
    options: [{ value: 'off' }, { value: 'on' }],
    _meta: {
      'qwen.workflowMode': { available, effective: requested && available },
    },
  });

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])(
    // 【補足】4 通りの組み合わせすべてで、requested と available を独立に保持し、effective は両者の AND になる。
    'maps requested=%s independently of available=%s',
    (requested, available) => {
      expect(mapWorkflowMode([option(requested, available)])).toEqual({
        workflowModeStatus: 'ready',
        workflowMode: {
          requested,
          available,
          effective: requested && available,
        },
      });
    },
  );

  it.each([
    ['missing metadata', { ...option(true), _meta: undefined }],
    [
      'nonboolean availability',
      {
        ...option(true),
        _meta: { 'qwen.workflowMode': { available: 'true', effective: true } },
      },
    ],
    [
      'contradictory effectiveness',
      {
        ...option(true),
        _meta: { 'qwen.workflowMode': { available: false, effective: true } },
      },
    ],
    ['invalid requested value', { ...option(true), currentValue: true }],
    ['missing off choice', { ...option(true), options: [{ value: 'on' }] }],
    [
      'invalid reason',
      {
        ...option(true),
        _meta: {
          'qwen.workflowMode': { available: true, effective: true, reason: 7 },
        },
      },
    ],
  ])('does not advertise malformed %s as off', (_name, invalid) => {
    // 【補足】メタデータ欠落、available が文字列、available: false なのに effective: true（矛盾）、
    // currentValue が文字列でない、'off' の選択肢が無い、reason が文字列でない、のいずれも 'unknown' 扱い。
    expect(mapWorkflowMode([invalid])).toEqual({
      workflowModeStatus: 'unknown',
      workflowMode: undefined,
    });
  });

  // 【補足】「不明」と「本当に無い」の区別:
  //   - 項目が重複している、または configOptions 自体が undefined → 'unknown'（判断できない）
  //   - applyConfigOptions(current, undefined): 情報が無いだけなので既存の workflowMode と context は保持し、状態だけ unknown
  //   - applyConfigOptions(current, []): daemon が「設定項目は無い」と明示した（authoritative omission）ので
  //     workflowMode を消して 'unsupported' にする
  it('distinguishes duplicate/unknown data from authoritative omission', () => {
    expect(
      mapWorkflowMode([option(true), option(false)]).workflowModeStatus,
    ).toBe('unknown');
    expect(mapWorkflowMode(undefined).workflowModeStatus).toBe('unknown');
    const current: DaemonConnectionState = {
      status: 'connected',
      workflowMode: { requested: true, available: true, effective: true },
      workflowModeStatus: 'ready',
      context: {
        v: 1,
        sessionId: 's',
        workspaceCwd: '/workspace',
        state: { configOptions: [option(true)] },
      },
    };
    expect(applyConfigOptions(current, undefined)).toMatchObject({
      workflowMode: current.workflowMode,
      workflowModeStatus: 'unknown',
      context: current.context,
    });
    expect(applyConfigOptions(current, [])).toMatchObject({
      workflowMode: undefined,
      workflowModeStatus: 'unsupported',
      context: { state: { configOptions: [] } },
    });
  });

  // 【補足】getConfigOptionsUpdate: 設定変更通知（config_option_update）は data.update で包まれた形でも、
  // 包まれていない形でも読める。一方、session_snapshot のように configOptions を含まないイベントは
  // 「設定項目が無くなった」と誤解せず undefined（更新なし）を返す。
  it.each([false, true])(
    'reads wrapped=%s config notifications without treating a synthetic snapshot as omission',
    (wrapped) => {
      const update = {
        sessionUpdate: 'config_option_update',
        configOptions: [option(true)],
      };
      const event = {
        v: 1,
        type: 'session_update',
        data: wrapped ? { update } : update,
      } as DaemonEvent;
      expect(getConfigOptionsUpdate(event)).toEqual({
        configOptions: update.configOptions,
      });
      expect(
        getConfigOptionsUpdate({
          v: 1,
          type: 'session_snapshot',
          data: { sessionId: 's' },
        } as DaemonEvent),
      ).toBeUndefined();
    },
  );
});
