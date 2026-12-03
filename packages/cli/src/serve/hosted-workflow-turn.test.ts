/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { AuthType } from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DefinitionPin } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-record.js';
import { loadCliConfig } from '../config/config.js';
import { loadSettings } from '../config/settings.js';
import {
  HostedWorkflowTurnError,
  parseHostedWorkflowLaunchBlock,
  runHostedWorkflowTurn,
  workflowLaunchSummaryText,
} from './hosted-workflow-turn.js';
import { HostedModelUnavailableError } from './hosted-agent-definition.js';

// The runner is the ordinary headless engine; the suite pins the turn's
// own behavior — pin re-verification, outcome rendering, failure and abort
// discipline — against an injected run, not a model call.
//
// 日本語
// ランナー（WorkflowRunner）は通常のヘッドレス実行エンジンなので、このスイートはモデル呼び出しでなく
// 注入した偽の実行に対して、ターン自身の振る舞い（ピンの再検証、結果の整形、失敗と中断の扱い）を固定する。
//
// 【補足】このファイルの役割: hosted-workflow-turn.ts の単体テスト。
//   - parseHostedWorkflowLaunchBlock: プロンプト内の workflow_launch ブロックの厳格な検証
//   - workflowLaunchSummaryText: 起動ブロックの 1 行要約
//   - runHostedWorkflowTurn: スクリプトとピン（SHA-256）の照合、ターンごとの Config の作り方と
//     ライフサイクル（initialize → refreshAuth → 実行 → shutdown）、結果テキストの 32 KiB 制限、
//     失敗・認証欠如・モデルピン・中断の扱い
// WorkflowRunner.start、loadCliConfig、loadSettings をモックし、実際のモデル通信は一切行わない。
// 実際のサブエージェントでの検証は hosted-workflow-turn.integration.test.ts が担当する。
// 【補足】vi.hoisted は vi.mock のファクトリ（ファイル先頭へ巻き上げられて import より先に動く）から
// 参照できる変数を作るための仕組み。普通の const では初期化前参照になってしまう。
const start = vi.hoisted(() => vi.fn());
vi.mock('@qwen-code/qwen-code-core/agents/runtime/workflow-runner.js', () => ({
  WorkflowRunner: { start },
}));

// The per-turn Config must come up initialized and authenticated before
// the runner spends anything, and shut down on every exit arm — the
// sibling text turn's own lifecycle, pinned here by the doubles the mock
// hands out.
//
// 日本語
// ターンごとの Config は、ランナーが何かを消費する前に初期化・認証済みになり、どの終了経路でも
// shutdown されなければならない（兄弟のテキストターンと同じライフサイクル）。ここではモックが
// 払い出すダブル（テスト用の代役）でそれを固定する。
// 【補足】configDouble.current は最後に作られた偽 Config の状態。forcedAuthType='missing' で
// 認証方式が無い状況を、models で getAllConfiguredModels() が返すモデル一覧を差し替えられる。
const configDouble = vi.hoisted(() => {
  type State = {
    initialized: boolean;
    refreshed: boolean;
    shut: boolean;
    authType: string | undefined;
    initialize: ReturnType<typeof vi.fn>;
    refreshAuth: ReturnType<typeof vi.fn>;
    shutdownImpl: ReturnType<typeof vi.fn>;
    switchModel: ReturnType<typeof vi.fn>;
  };
  return {
    current: undefined as State | undefined,
    forcedAuthType: undefined as string | undefined,
    models: [] as Array<{
      id: string;
      authType: string;
      isRuntimeModel?: boolean;
      registryBaseUrl?: string;
    }>,
  };
});
vi.mock('../config/config.js', () => ({
  loadCliConfig: vi.fn(async () => {
    const state = {
      initialized: false,
      refreshed: false,
      shut: false,
      authType: (configDouble.forcedAuthType === 'missing'
        ? undefined
        : (configDouble.forcedAuthType ?? 'openai')) as string | undefined,
      initialize: vi.fn(async () => {
        state.initialized = true;
      }),
      refreshAuth: vi.fn(async () => {
        state.refreshed = true;
      }),
      shutdownImpl: vi.fn(async () => {
        state.shut = true;
      }),
      switchModel: vi.fn(async () => undefined),
    };
    configDouble.current = state;
    return {
      initialize: state.initialize,
      refreshAuth: state.refreshAuth,
      shutdown: state.shutdownImpl,
      switchModel: state.switchModel,
      getAllConfiguredModels: () => configDouble.models,
      getModelsConfig: () => ({
        getCurrentAuthType: () => state.authType,
      }),
    };
  }),
}));
// 【補足】設定読み込みもモックし、空の設定とフック無しを返す（ユーザー環境の settings.json に依存しない）。
vi.mock('../config/settings.js', () => ({
  loadSettings: vi.fn(() => ({
    merged: {},
    getSystemHooks: () => undefined,
    getUserHooks: () => undefined,
    getProjectHooks: () => undefined,
  })),
}));

const SCRIPT =
  'export const meta = { name: "audit", description: "d" };\nreturn 1;';

// 【補足】スクリプトの SHA-256 を含む定義ピンを作る。別のスクリプトで作れば「ピン不一致」を再現できる。
function pin(script: string): DefinitionPin {
  return {
    definitionId: 'workflow/audit',
    definitionRevision: 1,
    definitionDigest: createHash('sha256').update(script, 'utf8').digest('hex'),
  };
}

// 【補足】WorkflowRunner.start() が返す実行ハンドルの偽物。completion が指定の結果（settlement）で解決する。
function handleWith(settlement: unknown) {
  return {
    completion: Promise.resolve(settlement),
    abort: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  configDouble.current = undefined;
  configDouble.forcedAuthType = undefined;
  configDouble.models = [];
});

describe('parseHostedWorkflowLaunchBlock', () => {
  // 【補足】正しい起動ブロックを解析でき、args は省略可能（省略時は undefined）であることを確認する。
  it('parses a well-formed launch block, args optional', () => {
    const pinValue = pin(SCRIPT);
    expect(
      parseHostedWorkflowLaunchBlock({
        type: 'workflow_launch',
        definition: pinValue,
        script: SCRIPT,
        args: { x: 1 },
      }),
    ).toEqual({ definition: pinValue, script: SCRIPT, args: { x: 1 } });
    expect(
      parseHostedWorkflowLaunchBlock({
        type: 'workflow_launch',
        definition: pinValue,
        script: SCRIPT,
      }),
    ).toEqual({ definition: pinValue, script: SCRIPT, args: undefined });
  });

  // 【補足】不正なブロックはすべて例外でなく undefined を返す（=起動ブロックとして扱わない）ことを確認する。
  // 型違い、余分なキー、空スクリプト、ピン欠落、digest が 16 進でない、版数 0、ID が空・長すぎ・制御文字入り等。
  it('refuses malformed blocks', () => {
    const pinValue = pin(SCRIPT);
    const refusals: unknown[] = [
      undefined,
      null,
      'x',
      { type: 'text', text: 'x' },
      // A stray key changes the closed set.
      // 余計なキーが 1 つでもあれば、許可されたキーの閉じた集合から外れる（拒否）。
      {
        type: 'workflow_launch',
        definition: pinValue,
        script: SCRIPT,
        extra: 1,
      },
      { type: 'workflow_launch', definition: pinValue, script: '' },
      { type: 'workflow_launch', script: SCRIPT },
      {
        type: 'workflow_launch',
        definition: { ...pinValue, definitionDigest: 'not-hex' },
        script: SCRIPT,
      },
      {
        type: 'workflow_launch',
        definition: { ...pinValue, definitionRevision: 0 },
        script: SCRIPT,
      },
      {
        type: 'workflow_launch',
        definition: { ...pinValue, definitionId: '' },
        script: SCRIPT,
      },
      {
        type: 'workflow_launch',
        definition: { definitionDigest: pinValue.definitionDigest },
        script: SCRIPT,
      },
      // R1-11(1): the route delegates the pin to `parseDefinitionPin`,
      // which enforces the id layer's own bounds — a definitionId past
      // 512 UTF-8 bytes and one carrying a control character are both
      // refused, exactly as the envelope decoder beside it refuses them.
      // R1-11(1): このルートはピンの検証を `parseDefinitionPin` に委ねており、そこで ID 層自身の上限が
      // 強制される。UTF-8 で 512 バイトを超える definitionId と、制御文字を含むものはどちらも拒否される。
      // これは隣にあるエンベロープのデコーダーが拒否するのとまったく同じ。
      {
        type: 'workflow_launch',
        definition: { ...pinValue, definitionId: 'a'.repeat(513) },
        script: SCRIPT,
      },
      {
        type: 'workflow_launch',
        definition: { ...pinValue, definitionId: 'wf\x00' },
        script: SCRIPT,
      },
    ];
    for (const block of refusals) {
      expect(parseHostedWorkflowLaunchBlock(block)).toBeUndefined();
    }
  });
});

describe('workflowLaunchSummaryText', () => {
  // 【補足】要約は `<workflow ID@版数 sha256:先頭16桁>` の 1 行。履歴やログにスクリプト全文を載せないための表記。
  it('names the workflow, revision and short digest on one line', () => {
    const pinned = pin(SCRIPT);
    expect(
      workflowLaunchSummaryText({
        definition: pinned,
        script: SCRIPT,
        args: null,
      }),
    ).toBe(
      `<workflow workflow/audit@1 sha256:${pinned.definitionDigest.slice(0, 16)}>`,
    );
  });
});

describe('runHostedWorkflowTurn', () => {
  // 【補足】全テスト共通の入力（セッション ID と cwd）。各テストでスプレッド構文 `...base` で展開して使う。
  const base = {
    sessionId: '550e8400-e29b-41d4-a716-446655440000',
    cwd: '/tmp/work',
  };

  // 【補足】ピンと異なるスクリプトは HostedWorkflowTurnError で拒否され、ランナーの起動はもちろん、
  // 設定の読み込み（loadSettings / loadCliConfig）すら行われないことを確認する（コストゼロで拒否）。
  it('refuses a script whose bytes do not match the pin, spending nothing', async () => {
    const launch = {
      definition: pin('return 2;'),
      script: SCRIPT,
      args: null,
    };
    await expect(
      runHostedWorkflowTurn({
        ...base,
        launch,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(HostedWorkflowTurnError);
    await expect(
      runHostedWorkflowTurn({
        ...base,
        launch,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('does not match its script');
    expect(start).not.toHaveBeenCalled();
    // R1-14: the refusal answers from the pin itself — it never reaches
    // the per-turn config bring-up, so the model corrections cost no spend.
    // R1-14: 拒否はピンそのものから判断され、ターンごとの Config 立ち上げには到達しない。
    // そのためモデルが修正をやり直しても費用はかからない。
    expect(vi.mocked(loadCliConfig)).not.toHaveBeenCalled();
    expect(vi.mocked(loadSettings)).not.toHaveBeenCalled();
  });

  // 【補足】セッションのモデル設定（modelConfig）が渡された場合、それが loadCliConfig の 10 番目の引数
  // （index 9）の modelConfiguration にそのまま渡り、ホスト側のモデルピン解決（switchModel）は行われないことを確認する。
  it('passes the Session connection to workflow agents without resolving a host model pin', async () => {
    start.mockResolvedValue(
      handleWith({
        ok: true,
        outcome: {
          runId: 'wf_0123456789abcdef',
          result: 'ok',
          phases: [],
          logs: [],
          meta: {},
        },
      }),
    );
    const modelConfiguration = {
      authType: AuthType.USE_OPENAI,
      model: 'session-model',
      apiKey: 'session-key',
      baseUrl: 'https://session.example/v1',
    };
    await runHostedWorkflowTurn({
      ...base,
      launch: { definition: pin(SCRIPT), script: SCRIPT, args: null },
      signal: new AbortController().signal,
      modelConfig: async () => modelConfiguration,
    });
    expect(
      vi.mocked(loadCliConfig).mock.calls[0]?.[9]?.modelConfiguration,
    ).toEqual(modelConfiguration);
    expect(configDouble.current?.switchModel).not.toHaveBeenCalled();
  });

  // 【補足】正常終了時の総合確認:
  //   1. WorkflowRunner.start に script・args・signal・入れ子制限・初期化済み Config が渡る。
  //   2. initialize → refreshAuth → start の呼び出し順（invocationCallOrder で比較）。
  //   3. loadCliConfig の引数: safeMode、acp: true、channel 無し、skipStartupContext、
  //      9 番目の引数 true、10 番目は { lspDisabled: true } のみ。設定は信頼しないワークスペースとして読む。
  //   4. 結果テキストに runId・結果 JSON・フェーズ・ログが入り、parts も同じテキスト。
  it('renders a completed run as the turn content, bounded and readable', async () => {
    start.mockResolvedValue(
      handleWith({
        ok: true,
        outcome: {
          runId: 'wf_0123456789abcdef',
          result: { answer: 2 },
          phases: ['collect', 'review'],
          logs: ['collected 3 files'],
          meta: { name: 'audit', description: 'd' },
        },
      }),
    );
    const launch = { definition: pin(SCRIPT), script: SCRIPT, args: { x: 1 } };
    const signal = new AbortController().signal;
    const result = await runHostedWorkflowTurn({
      ...base,
      launch,
      signal,
    });
    expect(start).toHaveBeenCalledWith(
      expect.objectContaining({
        script: SCRIPT,
        args: { x: 1 },
        signal,
        // The runtime second line under the admission gate: a nested
        // scriptPath reference throws instead of resolving.
        // 受理ゲートの下にある実行時の第 2 防衛線: 入れ子の scriptPath 参照は解決されず例外になる。
        restrictNestedScriptPaths: true,
        config: expect.objectContaining({
          initialize: expect.any(Function),
          refreshAuth: expect.any(Function),
          shutdown: expect.any(Function),
        }),
      }),
    );
    // The sibling text turn's lifecycle: the config comes up before the
    // runner spends, and shuts down with the turn.
    // 兄弟のテキストターンと同じライフサイクル: Config はランナーが消費する前に立ち上がり、ターンと共に終了する。
    expect(configDouble.current?.initialize).toHaveBeenCalledTimes(1);
    expect(configDouble.current?.refreshAuth).toHaveBeenCalledTimes(1);
    expect(configDouble.current?.shutdownImpl).toHaveBeenCalledTimes(1);
    // R1-14: the ordering is load-bearing, pinned by invocation order —
    // initialize() then refreshAuth() and only then any runner spend.
    // R1-14: この順序は重要なので、呼び出し順で固定する。initialize()、次に refreshAuth()、
    // その後でのみランナーが消費を始める。
    const initOrder =
      configDouble.current!.initialize.mock.invocationCallOrder[0]!;
    const authOrder =
      configDouble.current!.refreshAuth.mock.invocationCallOrder[0]!;
    const runOrder = start.mock.invocationCallOrder[0]!;
    expect(initOrder).toBeLessThan(authOrder);
    expect(authOrder).toBeLessThan(runOrder);
    // R1-14: the per-turn config posture itself: safe-mode argv, a
    // throw-on-conflict ninth argument and a host policy that refuses only
    // LSP — never a tool-invocation guard refit — plus the pinned session
    // model configuration when the host supplies one; and the settings load
    // is pinned untrusted.
    // R1-14: ターンごとの Config の構え自体を固定する。safe-mode の argv、衝突時に例外を投げる 9 番目の引数、
    // LSP だけを拒否するホストポリシー（ツール呼び出しガードの後付けは決してしない）、さらにホストが
    // 与えた場合はセッションに固定されたモデル設定。そして設定の読み込みは信頼しない扱いに固定する。
    const loadCalls = vi.mocked(loadCliConfig).mock.calls;
    expect(loadCalls).toHaveLength(1);
    expect(loadCalls[0]![1]).toMatchObject({
      sessionId: base.sessionId,
      sessionIdGenerated: true,
      chatRecording: false,
      // The managed attribution fallback only fires for ACP-shaped argv
      // without an explicit channel; a builder adding one would silently
      // drop every Hosted turn out of the managed bucket.
      // マネージド向けの帰属（attribution）フォールバックは、明示的な channel を持たない ACP 形の argv の
      // ときだけ働く。誰かが channel を追加すると、すべての Hosted ターンが黙ってマネージドの集計区分から外れてしまう。
      acp: true,
    });
    expect(loadCalls[0]![1]).not.toHaveProperty('channel');
    expect(loadCalls[0]).toHaveLength(10);
    expect((loadCalls[0]![1] as { safeMode?: boolean }).safeMode).toBe(true);
    // #13858: the agents' chats open without this Harness's cwd listing.
    // #13858: エージェントのチャットは、この Harness の cwd の一覧なしで始まる（ホスト情報を漏らさない）。
    expect(
      (loadCalls[0]![0] as { model?: { skipStartupContext?: boolean } }).model
        ?.skipStartupContext,
    ).toBe(true);
    expect(loadCalls[0]![8]).toBe(true);
    expect(loadCalls[0]![9]).toEqual({ lspDisabled: true });
    expect(vi.mocked(loadSettings).mock.calls[0]![1]).toMatchObject({
      workspaceTrusted: false,
    });
    expect(result.model).toBe('workflow');
    expect(result.text).toContain(
      'Workflow run wf_0123456789abcdef completed.',
    );
    expect(result.text).toContain('{"answer":2}');
    expect(result.text).toContain('- collect');
    expect(result.text).toContain('collected 3 files');
    expect(result.parts).toEqual([{ text: result.text }]);
  });

  // 【補足】128 KiB の巨大な結果が 32 KiB 以内に切り詰められ、切り詰めマーカーが付くことを確認する。
  // 先頭の「completed」行と十分な本文が残ることも確かめ、「全部捨てて短くする」誤実装を検出する。
  it('bounds an oversized outcome under the turn content limit', async () => {
    start.mockResolvedValue(
      handleWith({
        ok: true,
        outcome: {
          runId: 'wf_0123456789abcdef',
          result: 'r'.repeat(128 * 1024),
          phases: [],
          logs: [],
          meta: null,
        },
      }),
    );
    const result = await runHostedWorkflowTurn({
      ...base,
      launch: { definition: pin(SCRIPT), script: SCRIPT, args: null },
      signal: new AbortController().signal,
    });
    expect(Buffer.byteLength(result.text, 'utf8')).toBeLessThanOrEqual(
      32 * 1024,
    );
    expect(result.text).toContain(
      `truncated: the outcome exceeded ${32 * 1024} bytes; have the script return a smaller result`,
    );
    // R1-32: never a pointer to a snapshot this Session cannot read.
    // R1-32: このセッションが読めないスナップショットへの参照は決して載せない。
    expect(result.text).not.toContain('snapshot');
    // The cut keeps the outcome's body: a bounded() that discarded it
    // would match the length bound too.
    // 切り詰めても結果の本文は残す。本文を捨ててしまう bounded() でも長さ上限は満たしてしまうので、それを区別する。
    expect(result.text).toContain(
      'Workflow run wf_0123456789abcdef completed.',
    );
    expect(result.text.length).toBeGreaterThan(1024);
  });

  // 【補足】絵文字（4 バイトの UTF-8、JS 文字列ではサロゲートペア 2 文字）だけの結果を切り詰めても、
  // 文字の途中で切れないことを確認する。途中で切ると置換文字（U+FFFD）や単独サロゲートが残る。
  it('truncates an astral outcome at a code point boundary', async () => {
    start.mockResolvedValue(
      handleWith({
        ok: true,
        outcome: {
          runId: 'wf_0123456789abcdef',
          result: '🙂'.repeat(40_000),
          phases: [],
          logs: [],
          meta: null,
        },
      }),
    );
    const result = await runHostedWorkflowTurn({
      ...base,
      launch: { definition: pin(SCRIPT), script: SCRIPT, args: null },
      signal: new AbortController().signal,
    });
    expect(Buffer.byteLength(result.text, 'utf8')).toBeLessThanOrEqual(
      32 * 1024,
    );
    // The walk-back ends at a code point boundary: no replacement
    // character and no lone surrogate survives a sloppy cut.
    // 後退処理はコードポイントの境界で終わる。雑な切り方をすると残る置換文字や単独サロゲートが無いこと。
    expect(result.text).not.toContain('�');
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(result.text)).toBe(false);
    expect(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(result.text)).toBe(false);
  });

  // 【補足】後始末（config.shutdown）が失敗しても、確定済みの成功結果はそのまま返ることを確認する。
  // completion を手動で解決できる Promise にし、その前に shutdown が 1 回だけ失敗するよう仕込む。
  // `let settle!:` の `!` は「後で必ず代入される」と TypeScript に伝える明確な代入アサーション。
  it('keeps the settled outcome when the config cleanup throws', async () => {
    let settle!: (value: unknown) => void;
    const completion = new Promise((resolve) => {
      settle = resolve;
    });
    start.mockResolvedValue(handleWith(completion));
    const running = runHostedWorkflowTurn({
      ...base,
      launch: { definition: pin(SCRIPT), script: SCRIPT, args: null },
      signal: new AbortController().signal,
    });
    // The double exists as soon as the config comes up — before the
    // settled outcome reaches the finally arm of the turn.
    // ダブルは Config が立ち上がった時点で存在する（確定した結果がターンの finally 節に届くより前）。
    // 【補足】setTimeout(0) で一度イベントループを回し、非同期の Config 作成まで進ませている。
    await new Promise((resolve) => setTimeout(resolve, 0));
    configDouble.current!.shutdownImpl.mockRejectedValueOnce(
      new Error('cleanup went wrong'),
    );
    settle({
      ok: true,
      outcome: {
        runId: 'wf_0123456789abcdef',
        result: { answer: 2 },
        phases: [],
        logs: [],
        meta: null,
      },
    });
    const result = await running;
    expect(result.text).toContain(
      'Workflow run wf_0123456789abcdef completed.',
    );
    expect(configDouble.current!.shutdownImpl).toHaveBeenCalledTimes(1);
  });

  // 【補足】実行が失敗（ok: false）したら 'Workflow run failed: ...' の例外となり、呼び出し側のターン分類へ
  // 渡されること、その場合も shutdown が呼ばれることを確認する。
  it('throws a failed settlement toward the turn classifications', async () => {
    start.mockResolvedValue(
      handleWith({ ok: false, message: 'script threw: boom' }),
    );
    await expect(
      runHostedWorkflowTurn({
        ...base,
        launch: { definition: pin(SCRIPT), script: SCRIPT, args: null },
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('Workflow run failed: script threw: boom');
    expect(configDouble.current?.shutdownImpl).toHaveBeenCalledTimes(1);
  });

  // 【補足】失敗の details が JSON でメッセージに含まれること、そして巨大な details は 2048 文字で
  // 打ち切られてメッセージが際限なく伸びないことを確認する。
  it('names its failure evidence, details and its disconnection cap', async () => {
    start.mockResolvedValue(
      handleWith({
        ok: false,
        message: 'script threw',
        details: { code: 'boom' },
      }),
    );
    await expect(
      runHostedWorkflowTurn({
        ...base,
        launch: { definition: pin(SCRIPT), script: SCRIPT, args: null },
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('{"code":"boom"}');
    const huge = 'x'.repeat(4096);
    start.mockResolvedValue(
      handleWith({ ok: false, message: 'script threw', details: huge }),
    );
    try {
      await runHostedWorkflowTurn({
        ...base,
        launch: { definition: pin(SCRIPT), script: SCRIPT, args: null },
        signal: new AbortController().signal,
      });
      expect.unreachable('must throw');
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      expect(message).toContain('Workflow run failed: script threw');
      expect(message.length).toBeLessThanOrEqual(
        'Workflow run failed: script threw ("")'.length + 2048 + 100,
      );
    }
  });

  // 【補足】認証方式が取得できない場合はランナーを起動せずに失敗し、それでも shutdown は呼ばれることを確認する。
  it('refuses to start without model authentication and still cleans up', async () => {
    configDouble.forcedAuthType = 'missing';
    const launch = { definition: pin(SCRIPT), script: SCRIPT, args: null };
    await expect(
      runHostedWorkflowTurn({
        ...base,
        launch,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('Hosted Harness model authentication is unavailable.');
    expect(start).not.toHaveBeenCalled();
    expect(configDouble.current?.shutdownImpl).toHaveBeenCalledTimes(1);
  });

  // #13858 R3-4: the workflow lane runs every agent() dispatch on the
  // Session's pinned model, exactly as the sibling text Turn does.
  // #13858 R3-4: ワークフローのレーンは、兄弟のテキスト Turn とまったく同じく、すべての agent()
  // ディスパッチをセッションに固定されたモデルで実行する。
  // 【補足】同じ ID のモデルが 2 件（レジストリ由来と実行時モデル）ある場合に、レジストリ側の baseUrl で
  // switchModel され、それが start より前であることを確認する。`as never` は型検査を通すための強制キャスト。
  it("switches to the Session's pinned model before the run starts", async () => {
    configDouble.models = [
      { id: 'pinned', authType: 'openai', registryBaseUrl: 'https://m' },
      { id: 'pinned', authType: 'openai', isRuntimeModel: true },
    ];
    start.mockResolvedValue(
      handleWith({
        ok: true,
        outcome: { runId: 'r', result: 1, phases: [], logs: [] },
      }),
    );
    const launch = { definition: pin(SCRIPT), script: SCRIPT, args: null };
    await runHostedWorkflowTurn({
      ...base,
      launch,
      signal: new AbortController().signal,
      agentDefinition: { model: { id: 'pinned' } } as never,
    });
    expect(configDouble.current?.switchModel).toHaveBeenCalledWith(
      'openai',
      'pinned',
      { requireCachedCredentials: true, baseUrl: 'https://m' },
    );
    expect(
      configDouble.current!.switchModel.mock.invocationCallOrder[0],
    ).toBeLessThan(start.mock.invocationCallOrder[0]!);
  });

  // 【補足】ピンされたモデルが設定に存在しない場合、既定モデルへ黙ってフォールバックせず
  // HostedModelUnavailableError で失敗し、ランナーも switchModel も呼ばれず、shutdown は呼ばれることを確認する。
  it('fails the Turn on a pin that does not resolve instead of falling back', async () => {
    configDouble.models = [{ id: 'other', authType: 'openai' }];
    const launch = { definition: pin(SCRIPT), script: SCRIPT, args: null };
    await expect(
      runHostedWorkflowTurn({
        ...base,
        launch,
        signal: new AbortController().signal,
        agentDefinition: { model: { id: 'pinned' } } as never,
      }),
    ).rejects.toThrow(HostedModelUnavailableError);
    expect(start).not.toHaveBeenCalled();
    expect(configDouble.current?.switchModel).not.toHaveBeenCalled();
    expect(configDouble.current?.shutdownImpl).toHaveBeenCalledTimes(1);
  });

  // 【補足】ターンの AbortSignal を中断すると、ランナーのハンドルの abort() が 1 回呼ばれることを確認する。
  // completion は永遠に解決しない Promise にしており、中断の配線だけを見ている。
  it('wires the turn abort signal to the runner abort', async () => {
    const handle = handleWith(
      new Promise(() => {
        // never settles
        // 決して確定しない
      }),
    );
    start.mockResolvedValue(handle);
    const controller = new AbortController();
    const running = runHostedWorkflowTurn({
      ...base,
      launch: { definition: pin(SCRIPT), script: SCRIPT, args: null },
      signal: controller.signal,
    });
    // Let the executor reach the listener registration past its two
    // async boundaries (config load, runner start).
    // 実行側が 2 つの非同期境界（Config 読み込み、ランナー起動）を越えてリスナー登録まで進むのを待つ。
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();
    expect(handle.abort).toHaveBeenCalledTimes(1);
    // Keep the unbounded completion promise from failing the process; the
    // turn's own wait is the caller's to classify.
    // 終わらない completion の Promise でプロセスを失敗させないようにする。ターン自身の待機をどう分類するかは呼び出し側の責任。
    // 【補足】Promise.race で最大 10ms だけ待ち、結果は問わずにテストを終える。
    await Promise.race([
      running.catch(() => 'settled-by-abort'),
      new Promise((resolve) => setTimeout(resolve, 10)),
    ]);
  });
});
