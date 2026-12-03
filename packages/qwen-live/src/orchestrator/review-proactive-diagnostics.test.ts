/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { BackendRegistry } from '../adaptor/registry.js';
import type { BackendAdaptor } from '../adaptor/types.js';
import { DEFAULT_PROACTIVE_CONFIG } from '../config.js';
import { displayLiveMessage } from '../i18n/messages.js';
import type { SessionLog } from '../log/session-log.js';
import { ProactiveScheduler } from '../proactive/scheduler.js';
import {
  openQwenRealtimeSession,
  type QwenRealtimeCallbacks,
  type QwenRealtimeSession,
  type RealtimeCloseInfo,
  type RealtimeFunctionCallRef,
} from '../realtime/realtime-session.js';
import { PROACTIVE_SESSION_TOOLS } from '../tools/definitions.js';
import { LiveSession, type LiveHostControl } from './live-session.js';
// 【補足】このファイルの役割: PR #11369 レビューで指摘された Proactive（能動通知）ツールの診断まわりの再現テスト。
// LiveSession（live-session.ts、音声通話 1 本分の司令塔）を実物のまま使い、Realtime 接続と Host（クライアント）だけを
// モックに差し替えて、「モデルのツール呼び出し → ディスパッチャー → ツール結果（受領 receipt）」の経路を通す。
// 検証の観点:
// - 引数エラー時に、汎用メッセージではなくモデルが自己修正できる具体的なヒントがツール結果に入るか（R2-5, R1-29）
// - 指示文が大きすぎる設定エラーを「設定（configuration）エラー」として正しく分類・表示するか（R1-22）
// - ツール定義のスキーマのキーと、ディスパッチャーが受け付ける引数キーが一致しているか（R1-23）
// 【補足】テスト中に作った LiveSession を記録し、afterEach で必ず dispose（タイマー・接続の後始末）する。

const active: LiveSession[] = [];

afterEach(() => {
  for (const session of active.splice(0)) session.dispose();
});

// 【補足】テスト用の組み立てヘルパー（harness）。openOverride を渡すと Realtime 接続の開設処理を差し替えられる。
// 戻り値は、セッション本体・モック・観測用配列と、Realtime からのイベントを擬似的に起こす関数群
// （begin = 応答開始、done = 応答完了、call = モデルのツール呼び出し）。
function harness(openOverride?: typeof openQwenRealtimeSession) {
  // 【補足】Host 側（音声の再生や字幕表示を担うクライアント）のモック。`satisfies LiveHostControl` は
  // 「型に適合するかだけ検査し、変数の型自体は推論結果（vi.fn のモック型）のまま残す」TypeScript の構文。
  // これにより mock.lastCall などモック固有の API をそのまま使える。実画面キャプチャは禁止して例外にしている。
  const host = {
    setCallState: vi.fn(() => true),
    setCoordinator: vi.fn(() => true),
    sendOutputAudio: vi.fn(() => true),
    finishOutputAudio: vi.fn(),
    clearOutput: vi.fn(),
    setCaption: vi.fn(() => true),
    setStatusText: vi.fn(() => true),
    failCall: vi.fn((_epoch: number, _message?: string) => true),
    setProviderReachability: vi.fn(),
    captureVisualContext: vi.fn(async () => {
      throw new Error('No real capture is allowed in review reproduction.');
    }),
  } satisfies LiveHostControl;
  // 【補足】モデルへ返したツール結果（submitFunctionOutput の output）を時系列で溜める。検証の主対象。
  const outputs: string[] = [];
  // 【補足】Realtime セッション（音声 LLM への WebSocket 接続）のモック。closed は決して解決しない Promise で
  // 「接続が切れない」状態を表す。
  const realtime = {
    callEpoch: 1,
    closed: new Promise<RealtimeCloseInfo>(() => {}),
    flushDialogue: vi.fn(),
    configure: vi.fn(() => true),
    pushAudio: vi.fn(() => true),
    pushImage: vi.fn(() => true),
    commitInputAudio: vi.fn(() => true),
    clearInputAudio: vi.fn(() => true),
    cancelResponse: vi.fn(() => true),
    submitFunctionOutput: vi.fn(
      (_ref: RealtimeFunctionCallRef, output: string) => {
        outputs.push(output);
        return true;
      },
    ),
    sendBackendContext: vi.fn(() => true),
    speakToUser: vi.fn(() => true),
    respondToProactiveEvent: vi.fn(() => true),
    requestProactiveRepair: vi.fn(() => true),
    takeTranscriptTail: vi.fn(() => []),
    close: vi.fn(),
  } satisfies QwenRealtimeSession;
  // 【補足】openRealtime に渡されたイベントコールバックを捕まえておき、begin/done/call から呼んでモデル側の動きを再現する。
  let callbacks: QwenRealtimeCallbacks = {};
  let scheduler: ProactiveScheduler | undefined;
  let nextCallId = 0;
  const log = { write: vi.fn() };
  // Only registry names are used: no backend session or external process runs.
  // レジストリ上の名前だけを使う。バックエンドのセッションや外部プロセスは一切起動しない。
  const adaptor = { name: 'synthetic-review-backend' } as BackendAdaptor;
  // 【補足】ここで生成される LiveSession が検証対象の実物。createProactiveScheduler で本物の ProactiveScheduler を作り、
  // 監視モデル（createMonitor）と映像取得（captureVision）だけをスタブにする。
  const session = new LiveSession({
    host,
    registry: new BackendRegistry([{ adaptor, isDefault: true }]),
    log: log as unknown as SessionLog,
    realtime: { endpoint: 'https://review.example.test', model: 'test' },
    proactive: structuredClone(DEFAULT_PROACTIVE_CONFIG),
    openRealtime: (config, events = {}) => {
      callbacks = events;
      return openOverride
        ? openOverride(config, events)
        : Promise.resolve(realtime);
    },
    createProactiveScheduler: (options) => {
      scheduler = new ProactiveScheduler({
        ...options,
        captureVision: async () => undefined,
        createMonitor: (config, events) => ({
          start: async () => events.onReady?.(config.taskGeneration),
          feedAudio: () => true,
          feedImage: () => true,
          requestEvaluation: () => true,
          resetPendingCapture: () => {},
          close: () => {},
        }),
      });
      return scheduler;
    },
  });
  active.push(session);
  return {
    session,
    host,
    log,
    outputs,
    get scheduler() {
      if (!scheduler) throw new Error('Expected the scheduler to start.');
      return scheduler;
    },
    // 【補足】通話開始（画面共有を on-demand、1fps で使う設定）。
    start: () =>
      session.start({
        epoch: 1,
        callId: 'review-call',
        mode: 'new',
        visualInput: {
          source: 'screen',
          mode: 'on-demand',
          fps: 1,
          liveWidth: 1280,
          liveHeight: 720,
        },
      }),
    begin: (responseId: string) =>
      callbacks.onResponseCreated?.({
        callEpoch: 1,
        responseId,
        authority: 'direct',
        inputItemId: `input-${responseId}`,
      }),
    done: (responseId: string) =>
      callbacks.onResponseDone?.({
        callEpoch: 1,
        responseId,
        authority: 'direct',
        status: 'completed',
      }),
    // 【補足】モデルのツール呼び出し（function call）を擬似的に発生させる。args が文字列ならそのまま渡すので、
    // 壊れた JSON を送るケースも作れる。callId は呼び出しごとに一意に採番する。
    call: (
      responseId: string,
      name: string,
      args: Record<string, unknown> | string,
    ) =>
      callbacks.onFunctionCall?.({
        callEpoch: 1,
        responseId,
        callId: `review-call-${++nextCallId}`,
        name,
        arguments: typeof args === 'string' ? args : JSON.stringify(args),
        activeTranscript: [],
      }),
  };
}

describe('PR #11369 proactive diagnostics review reproduction', () => {
  // 【補足】R2-5: 引数が不正なとき、ツール結果に「どう直せばよいか」のヒントが残ること。
  // 各行は [ラベル, ツール名, 引数, 期待するヒント（中国語、実行時のメッセージ）]:
  // - 不正な JSON / JSON がオブジェクトでない → 「有効な JSON」「JSON オブジェクト」を求めるヒント
  // - 対象指定なし（selector-less）の update で repeat 以外を変えようとした → 「直前に作ったタスクに repeat=true を設定する場合のみ省略可」
  // - 直前に作ったタスクがないのに対象指定なしで update/cancel → 「target_title か target_title_contains を指定せよ（全停止は all=true）」
  // - 対象指定なし cancel に余計な引数 → 「対象なしの取消は空の引数オブジェクトを使え」
  // 汎用の「入力が検証を通らなかった」だけではモデルが自己修正できないため、具体的ヒントを残すことが重要。
  // どのケースでもタスクは作られない（listTasks() が空）ことも確認する。
  // 【補足】`as const` で配列をリテラル型の読み取り専用タプルとして固定し、各要素の型を正確に推論させている。
  it.each([
    ['invalid JSON', 'update_proactive_task', '{oops', '有效的 JSON'],
    ['non-object JSON', 'update_proactive_task', '[]', 'JSON 对象'],
    [
      'selector-less update arguments',
      'update_proactive_task',
      { title: 'Changed task' },
      '仅对紧邻刚创建的任务设置 repeat=true 时可省略目标',
    ],
    [
      'selector-less update without adjacency',
      'update_proactive_task',
      { repeat: true },
      '没有紧邻刚创建的活动任务；请提供 target_title 或 target_title_contains',
    ],
    [
      'selector-less cancel arguments',
      'cancel_proactive_task',
      { all: false },
      '无目标取消必须使用空参数对象',
    ],
    [
      'selector-less cancel without adjacency',
      'cancel_proactive_task',
      {},
      '没有紧邻刚创建的活动任务；请提供 target_title 或 target_title_contains，停止全部任务请使用 all=true',
    ],
  ] as const)(
    'R2-5 keeps the repair hint for %s through the real dispatcher',
    async (_label, toolName, args, hint) => {
      const observed = harness();
      await observed.start();
      observed.begin('invalid');
      observed.call('invalid', toolName, args);
      expect(observed.outputs).toHaveLength(1);
      expect(observed.outputs[0]).toContain(hint);
      expect(observed.outputs[0]).not.toContain('提交的信息未通过校验');
      expect(observed.scheduler.listTasks()).toEqual([]);
    },
  );

  // 【補足】R1-22: 指示文（instructions）が 100,000 文字を超える場合、WebSocket を作る前にガードで止まり、
  // そのエラーが kind='configuration'（設定エラー）に分類されること。さらにユーザー向けメッセージが
  // 「Realtime configuration failed:」となり、到達性（reachability）が blocker='provider_config' で unavailable になること。
  // ネットワーク障害と誤分類すると、ユーザーに的外れな対処（再接続など）を促してしまうため。
  it('R1-22: classifies the actual oversized-instruction guard as configuration', async () => {
    const createWebSocket = vi.fn(() => {
      throw new Error('Oversized instructions must not create a socket.');
    });
    const observed = harness((config, callbacks) =>
      openQwenRealtimeSession(
        { ...config, instructions: 'x'.repeat(100_001) },
        callbacks,
        { createWebSocket },
      ),
    );
    const error: unknown = await observed
      .start()
      .catch((error: unknown) => error);
    expect(createWebSocket).not.toHaveBeenCalled();
    expect(error).toBeInstanceOf(Error);
    const userMessage = observed.host.failCall.mock.lastCall?.[1] ?? '';
    expect(error).toMatchObject({ kind: 'configuration' });
    expect(displayLiveMessage('en', userMessage)).toContain(
      'Realtime configuration failed:',
    );
    expect(observed.host.setProviderReachability).toHaveBeenCalledWith(
      expect.objectContaining({
        state: 'unavailable',
        blocker: 'provider_config',
      }),
    );
  });

  // 【補足】R1-29: 作成直後のタスクに対し、対象指定なしで title を変えようとすると失敗し、
  // その失敗の受領（ツール結果）に「repeat=true のみ可」というルールが書かれていること。ログにも理由が残り、
  // タスク名は変わらない。続けて target_title を指定すれば改名に成功する（モデルが正しく自己修正できる道筋の確認）。
  it('R1-29: exposes the selector-less-update rule in its failure receipt', async () => {
    const observed = harness();
    await observed.start();
    observed.begin('create');
    observed.call('create', 'create_proactive_timer', {
      title: 'Tea timer',
      duration_sec: 300,
      reminder_text: 'Tea is ready.',
    });
    expect(observed.scheduler.listTasks()).toHaveLength(1);
    observed.done('create');
    observed.begin('rename');
    observed.call('rename', 'update_proactive_task', {
      title: 'Kitchen timer',
    });
    const failureReceipt = observed.outputs.at(-1)!;
    const failureLog = observed.log.write.mock.calls.find(
      ([, details]) =>
        details?.message ===
        'An adjacent selector-less update may only set repeat=true.',
    );
    expect(failureLog).toBeDefined();
    expect(observed.scheduler.listTasks()[0]?.title).toBe('Tea timer');
    observed.call('rename', 'update_proactive_task', {
      target_title: 'Tea timer',
      title: 'Kitchen timer',
    });
    expect(observed.scheduler.listTasks()[0]?.title).toBe('Kitchen timer');
    expect(failureReceipt).toContain('repeat=true');
  });

  // 【補足】R1-23: モデルに公開しているツール定義（PROACTIVE_SESSION_TOOLS）の全スキーマキー（合計 26 個）を
  // 値 null で送っても「未知の引数」とされず、逆にスキーマにないキー（extra_review_key）は「未知の引数」として拒否されること。
  // スキーマとディスパッチャーの許可リストがずれると、正しい呼び出しが拒否されたり不正なキーが素通りしたりする。
  it('R1-23 location 2: accepts all 26 current schema keys and rejects extra keys', async () => {
    const observed = harness();
    await observed.start();
    let properties = 0;
    for (const tool of PROACTIVE_SESSION_TOOLS) {
      // 【補足】parameters['properties'] は unknown 扱いのため、Record<string, unknown>（Java の Map<String, Object> 相当）へ型アサーションしている。
      const schema = tool.function.parameters['properties'] as Record<
        string,
        unknown
      >;
      const args = Object.fromEntries(
        Object.keys(schema).map((key) => [key, null]),
      );
      properties += Object.keys(args).length;
      observed.log.write.mockClear();
      observed.call('schema-sweep', tool.function.name, args);
      const logs = JSON.stringify(observed.log.write.mock.calls);
      expect(logs).not.toContain('Unknown Proactive argument');
      observed.log.write.mockClear();
      observed.call('schema-sweep', tool.function.name, {
        extra_review_key: true,
      });
      expect(JSON.stringify(observed.log.write.mock.calls)).toContain(
        'Unknown Proactive argument: extra_review_key.',
      );
    }
    expect(properties).toBe(26);
  });
});
