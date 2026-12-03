/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: SDK（packages/sdk-typescript）が受け取るデーモンの SSE イベントを
// 検証・集約する関数群（src/daemon/events.ts）の単体テスト。主な検証対象は次の 3 系統。
// 1. asKnownDaemonEvent(): 生のイベント（DaemonEvent）を、type ごとの型ガードで検証して
//    「既知イベント（KnownDaemonEvent）」に絞り込む入口。形が不正なら undefined を返す。
// 2. reduceDaemonSessionEvent(s)(): セッション単位の表示状態（DaemonSessionViewState）を
//    イベントから組み立てるリデューサー（Redux の reducer と同じく「旧状態 + イベント → 新状態」の純関数）。
// 3. reduceDaemonAuthEvent(s)(): ワークスペース単位の認証デバイスフロー状態を組み立てるリデューサー。
// デーモン側（packages/acp-bridge 等）が送るワイヤー形式と SDK 側の検証がずれる（drift）と、
// Web UI などの利用者がイベントを黙って取りこぼすため、ここで「受け付ける形・拒否する形」を固定している。
// 【補足】フィクスチャ（テスト用データ）の `v: 1` はプロトコルのバージョン、`id` は SSE のイベント id
// （再接続時の Last-Event-ID に使う単調増加の番号）。id の無いイベントはデーモンが合成した一時フレーム。
import { describe, expect, it } from 'vitest';
import {
  asKnownDaemonEvent,
  createDaemonAuthState,
  createDaemonSessionViewState,
  DAEMON_KNOWN_EVENT_TYPE_VALUES,
  isDaemonEventType,
  MID_TURN_MESSAGE_INJECTED_EVENT,
  PENDING_PROMPT_ADDED_EVENT,
  PENDING_PROMPT_STARTED_EVENT,
  PENDING_PROMPT_COMPLETED_EVENT,
  reduceDaemonAuthEvent,
  reduceDaemonAuthEvents,
  reduceDaemonSessionEvent,
  reduceDaemonSessionEvents,
} from '../../src/daemon/events.js';
import type {
  DaemonGithubSetupCompletedData,
  DaemonMidTurnMessageInjectedEvent,
} from '../../src/daemon/events.js';
import type { DaemonEvent } from '../../src/daemon/types.js';

// 【補足】サブスクリプション（契約）からログアウトしたとき、デーモンは modelId: '' と
// subscriptionSignedOut: true を送ってモデル選択を明示的に解除する。このときだけ空文字の modelId を
// 正当とみなし、currentModelId を undefined に戻すことを検証する。フラグなしの空文字は不正として拒否する。
it('accepts an explicitly cleared model after subscription logout', () => {
  const event: DaemonEvent = {
    v: 1,
    type: 'model_switched',
    data: { sessionId: 'session', modelId: '', subscriptionSignedOut: true },
  };
  expect(asKnownDaemonEvent(event)).toBe(event);
  expect(
    reduceDaemonSessionEvent(
      createDaemonSessionViewState({ currentModelId: 'old' }),
      event,
    ).currentModelId,
  ).toBeUndefined();
  expect(
    asKnownDaemonEvent({
      ...event,
      data: { sessionId: 'session', modelId: '' },
    }),
  ).toBeUndefined();
});

// 【補足】会話メッセージ削除イベント。削除されたグループ id / プロンプト id の配列が文字列配列で
// あることを検証する（数値 42 が混ざれば拒否）。
describe('session_messages_deleted', () => {
  it('validates the identities published on the wire', () => {
    const event: DaemonEvent = {
      v: 1,
      type: 'session_messages_deleted',
      data: {
        sessionId: 'session',
        deletedGroupIds: ['g'],
        deletedPromptIds: ['p'],
      },
    };
    expect(asKnownDaemonEvent(event)).toBe(event);
    expect(
      asKnownDaemonEvent({
        ...event,
        data: { ...(event.data as object), deletedPromptIds: [42] },
      }),
    ).toBeUndefined();
  });
});

// 【補足】ターン途中でユーザーメッセージが注入された（mid-turn injection）ことを知らせるイベント名の
// 共有定数が、ワイヤー上の文字列と一致し、既知イベント一覧にも登録されていることを確認する。
describe('MID_TURN_MESSAGE_INJECTED_EVENT (shared wire constant)', () => {
  it('is the wire literal and a registered known event type', () => {
    // The same const is imported by the daemon publisher (acp-bridge) and the
    // browser consumer (webui), so this also pins THEIR matching. Changing the
    // wire string is a deliberate protocol change and must update this literal.
    // 日本語
    // この定数はデーモン側の送信元（acp-bridge）とブラウザ側の受信者（webui）の両方が import しているので、
    // このテストは両者の一致も間接的に固定している。ワイヤー上の文字列を変えるのは意図的なプロトコル変更であり、
    // その場合はこのリテラルも更新しなければならない。
    expect(MID_TURN_MESSAGE_INJECTED_EVENT).toBe('mid_turn_message_injected');
    expect(DAEMON_KNOWN_EVENT_TYPE_VALUES).toContain(
      MID_TURN_MESSAGE_INJECTED_EVENT,
    );
  });
});

// 【補足】イベントのスキーマ検証（asKnownDaemonEvent）とセッションリデューサーの基本動作をまとめた describe。
describe('daemon event schema', () => {
  // 【補足】チャネル配信結果（channel_delivery_result）: チャネル（外部メッセージング連携）への配信が
  // delivered / failed / skipped のどれになったかを知らせるイベント。prompt 起点と scheduled（定期タスク）起点の
  // 両方の正しい形が既知イベントとして受け付けられることを確認する。
  it('recognizes sanitized channel delivery result events', () => {
    const delivered: DaemonEvent = {
      id: 1,
      v: 1,
      type: 'channel_delivery_result',
      promptId: 'prompt-1',
      data: {
        sessionId: 'session-1',
        deliveryId: 'prompt-1',
        source: 'prompt',
        status: 'delivered',
        promptId: 'prompt-1',
      },
    };
    const failed: DaemonEvent = {
      id: 2,
      v: 1,
      type: 'channel_delivery_result',
      data: {
        sessionId: 'session-1',
        deliveryId: 'task-1:123',
        source: 'scheduled',
        status: 'failed',
        taskId: 'task-1',
        firedAt: 123,
        code: 'channel_delivery_rejected',
        error: 'Recipient rejected.',
      },
    };
    const skipped: DaemonEvent = {
      id: 3,
      v: 1,
      type: 'channel_delivery_result',
      data: {
        sessionId: 'session-1',
        deliveryId: 'task-1:456',
        source: 'scheduled',
        status: 'skipped',
        taskId: 'task-1',
        firedAt: 456,
      },
    };

    expect(asKnownDaemonEvent(delivered)).toBe(delivered);
    expect(asKnownDaemonEvent(failed)).toBe(failed);
    expect(asKnownDaemonEvent(skipped)).toBe(skipped);
    expect(DAEMON_KNOWN_EVENT_TYPE_VALUES).toContain('channel_delivery_result');
  });

  // 【補足】「サニタイズ（機密除去）済み」でない配信結果を拒否することの検証。宛先情報（target）や
  // 応答本文（text）のような機密になり得る項目が混入していたら既知イベントとして扱わない。
  // また status と source の組み合わせが矛盾する（delivered なのに failed 用の項目が無い、
  // prompt 用の項目なのに source が scheduled 等）場合も拒否する。
  it('rejects malformed or unsanitized channel delivery results', () => {
    const base = {
      id: 1,
      v: 1 as const,
      type: 'channel_delivery_result',
      data: {
        sessionId: 'session-1',
        deliveryId: 'prompt-1',
        source: 'prompt',
        status: 'delivered',
        promptId: 'prompt-1',
      },
    };

    expect(
      asKnownDaemonEvent({
        ...base,
        data: { ...base.data, target: { id: 'secret' } },
      }),
    ).toBeUndefined();
    expect(
      asKnownDaemonEvent({
        ...base,
        data: { ...base.data, text: 'secret final answer' },
      }),
    ).toBeUndefined();
    expect(
      asKnownDaemonEvent({
        ...base,
        data: { ...base.data, status: 'failed' },
      }),
    ).toBeUndefined();
    expect(
      asKnownDaemonEvent({
        ...base,
        data: { ...base.data, source: 'scheduled' },
      }),
    ).toBeUndefined();
  });

  it('accepts every canonical channel delivery error code', () => {
    // Canonical set from acp-bridge bridgeOptions.ts — the SDK carries an
    // independent copy, so this test catches drift.
    // 日本語
    // 正規のコード一覧は acp-bridge の bridgeOptions.ts にある。SDK は独立したコピーを持っているので、
    // このテストで両者のずれ（drift）を検出する。
    const canonicalCodes = [
      'channel_worker_unavailable',
      'channel_delivery_timeout',
      'channel_delivery_invalid',
      'channel_delivery_rejected',
      'channel_delivery_queue_full',
      'channel_delivery_failed',
    ];
    for (const code of canonicalCodes) {
      const event: DaemonEvent = {
        id: 1,
        v: 1,
        type: 'channel_delivery_result',
        data: {
          sessionId: 'session-1',
          deliveryId: 'task-1:123',
          source: 'scheduled',
          status: 'failed',
          taskId: 'task-1',
          firedAt: 123,
          code,
          error: 'Something went wrong.',
        },
      };
      expect(asKnownDaemonEvent(event), `code ${code} rejected`).toBe(event);
    }
    // A code outside the canonical set is rejected.
    // 正規の一覧にないコードは拒否される。
    const unknown: DaemonEvent = {
      id: 2,
      v: 1,
      type: 'channel_delivery_result',
      data: {
        sessionId: 'session-1',
        deliveryId: 'task-1:123',
        source: 'scheduled',
        status: 'failed',
        taskId: 'task-1',
        firedAt: 123,
        code: 'channel_delivery_exploded',
        error: 'Not a real code.',
      },
    };
    expect(asKnownDaemonEvent(unknown)).toBeUndefined();
  });

  // 【補足】保留プロンプトキュー（pending prompt queue）のイベント。エージェントが応答中に送られた
  // プロンプトをキューに積み（added）、実行開始（started）、完了/削除（completed）を通知する。
  // 3 種とも正しい形なら受け付けられ、既知イベント一覧に登録されていることを確認する。
  it('recognizes pending prompt queue events', () => {
    const added: DaemonEvent = {
      id: 10,
      v: 1,
      type: PENDING_PROMPT_ADDED_EVENT,
      data: {
        sessionId: 's-1',
        promptId: 'p-1',
        text: 'queued',
        queuedAt: 1_700_000_000_000,
      },
    };
    const started: DaemonEvent = {
      id: 11,
      v: 1,
      type: PENDING_PROMPT_STARTED_EVENT,
      data: { sessionId: 's-1', promptId: 'p-1', text: 'queued' },
    };
    const completed: DaemonEvent = {
      id: 12,
      v: 1,
      type: PENDING_PROMPT_COMPLETED_EVENT,
      data: { sessionId: 's-1', promptId: 'p-1', state: 'removed' },
    };

    expect(asKnownDaemonEvent(added)).toBe(added);
    expect(asKnownDaemonEvent(started)).toBe(started);
    expect(asKnownDaemonEvent(completed)).toBe(completed);
    expect(DAEMON_KNOWN_EVENT_TYPE_VALUES).toContain(
      PENDING_PROMPT_ADDED_EVENT,
    );
    expect(DAEMON_KNOWN_EVENT_TYPE_VALUES).toContain(
      PENDING_PROMPT_STARTED_EVENT,
    );
    expect(DAEMON_KNOWN_EVENT_TYPE_VALUES).toContain(
      PENDING_PROMPT_COMPLETED_EVENT,
    );
  });

  // 【補足】必須項目の欠落（queuedAt / promptId）や、state に未定義の値（'done'）がある場合は拒否する。
  it('rejects malformed pending prompt queue events', () => {
    expect(
      asKnownDaemonEvent({
        id: 10,
        v: 1,
        type: PENDING_PROMPT_ADDED_EVENT,
        data: { sessionId: 's-1', promptId: 'p-1', text: 'queued' },
      }),
    ).toBeUndefined();
    expect(
      asKnownDaemonEvent({
        id: 11,
        v: 1,
        type: PENDING_PROMPT_STARTED_EVENT,
        data: { sessionId: 's-1', text: 'queued' },
      }),
    ).toBeUndefined();
    expect(
      asKnownDaemonEvent({
        id: 12,
        v: 1,
        type: PENDING_PROMPT_COMPLETED_EVENT,
        data: { sessionId: 's-1', promptId: 'p-1', state: 'done' },
      }),
    ).toBeUndefined();
  });

  // 【補足】キューイベントはセッション表示状態の項目を変えない（キューの表示は別の仕組みが担う）。
  // 変化するのは lastEventId だけであることを toEqual で厳密に確認している。
  it('reduces pending prompt queue events without changing session view state', () => {
    const state = createDaemonSessionViewState();
    const next = reduceDaemonSessionEvent(state, {
      id: 10,
      v: 1,
      type: PENDING_PROMPT_COMPLETED_EVENT,
      data: { sessionId: 's-1', promptId: 'p-1', state: 'completed' },
    });

    expect(next).toEqual({ ...state, lastEventId: 10 });
  });

  // 【補足】判別子（discriminator）＝ type 項目による型の絞り込み（narrowing）を確認する。
  // TypeScript では `known?.type === 'model_switched'` の if 内で known.data が自動的に
  // その種別の data 型になる（Java の sealed interface + パターンマッチに近い）。
  // isDaemonEventType() は同じ判定を型述語（type predicate）として提供するヘルパー。
  it('narrows known daemon events by discriminator', () => {
    const event: DaemonEvent = {
      id: 1,
      v: 1,
      type: 'model_switched',
      data: { sessionId: 's-1', modelId: 'qwen3-coder' },
      originatorClientId: 'client-1',
    };

    const known = asKnownDaemonEvent(event);

    expect(known).toBe(event);
    expect(known?.type).toBe('model_switched');
    if (known?.type === 'model_switched') {
      expect(known.data.modelId).toBe('qwen3-coder');
      expect(known.originatorClientId).toBe('client-1');
    }
    expect(isDaemonEventType(event, 'model_switched')).toBe(true);
    expect(isDaemonEventType(event, 'permission_request')).toBe(false);
  });

  // 【補足】ワークスペースの信頼（trust）状態の変更要求イベントが既知イベントとして認識されることを確認する。
  it('recognizes trust_change_requested as known daemon event', () => {
    const event: DaemonEvent = {
      id: 2,
      v: 1,
      type: 'trust_change_requested',
      data: {
        workspaceCwd: '/work',
        desiredState: 'untrusted',
        reason: 'remote user request',
      },
      originatorClientId: 'client-1',
    };

    const known = asKnownDaemonEvent(event);

    expect(known).toBe(event);
    expect(known?.type).toBe('trust_change_requested');
    expect(isDaemonEventType(event, 'trust_change_requested')).toBe(true);
  });

  // 【補足】サブセッションのタスク変化イベントは、呼び出し元セッションの id（空でない文字列）が
  // 無ければ拒否される。
  it('recognizes sub_session_task_changed only with the caller id', () => {
    const event: DaemonEvent = {
      id: 4,
      v: 1,
      type: 'sub_session_task_changed',
      data: { sessionId: 'caller-1' },
    };
    expect(asKnownDaemonEvent(event)).toBe(event);
    expect(
      asKnownDaemonEvent({ ...event, data: { sessionId: '' } }),
    ).toBeUndefined();
  });

  // 【補足】成果物（artifact）の作成・更新を知らせる artifact_changed の基本形が認識されることを確認する。
  it('recognizes artifact_changed as a known daemon event', () => {
    const event: DaemonEvent = {
      id: 3,
      v: 1,
      type: 'artifact_changed',
      data: {
        sessionId: 's-1',
        change: {
          action: 'created',
          artifactId: 'art-1',
          artifact: {
            id: 'art-1',
            kind: 'link',
            storage: 'external_url',
            source: 'client',
            status: 'available',
            title: 'Lineage',
            url: 'https://example.com/lineage',
            clientRetained: true,
            createdAt: '2026-06-30T00:00:00.000Z',
            updatedAt: '2026-06-30T00:00:00.000Z',
          },
        },
      },
    };

    const known = asKnownDaemonEvent(event);

    expect(known).toBe(event);
    expect(known?.type).toBe('artifact_changed');
    expect(isDaemonEventType(event, 'artifact_changed')).toBe(true);
  });

  // 【補足】前方互換（forward compatibility）の検証。kind / storage / source / status に、
  // この SDK が知らない将来の値（'diagram'、'remote_preview' など）が来てもイベントを捨てない。
  // 新しいデーモンと古い SDK の組み合わせで成果物の通知が消えるのを防ぐため。
  it('keeps artifact_changed events with future artifact literals', () => {
    const event: DaemonEvent = {
      id: 4,
      v: 1,
      type: 'artifact_changed',
      data: {
        sessionId: 's-1',
        change: {
          action: 'created',
          artifactId: 'art-2',
          artifact: {
            id: 'art-2',
            kind: 'diagram',
            storage: 'remote_preview',
            source: 'extension',
            status: 'warming',
            title: 'Future artifact',
            url: 'https://example.com/future',
            clientRetained: false,
            createdAt: '2026-06-30T00:00:00.000Z',
            updatedAt: '2026-06-30T00:00:00.000Z',
          },
        },
      },
    };

    expect(asKnownDaemonEvent(event)).toBe(event);
  });

  // 【補足】同じく前方互換: change.action に未知の値（'renamed'）が来ても受け付ける。
  it('keeps artifact_changed events with future change literals', () => {
    const event: DaemonEvent = {
      id: 5,
      v: 1,
      type: 'artifact_changed',
      data: {
        sessionId: 's-1',
        change: {
          action: 'renamed',
          artifactId: 'art-3',
          reason: 'lifecycle_policy',
        },
      },
    };

    expect(asKnownDaemonEvent(event)).toBe(event);
  });

  // 【補足】形が不正なイベントや未知の type は asKnownDaemonEvent() が undefined を返し、
  // 呼び出し側は生の DaemonEvent のまま扱う（型付きの経路に乗せない）ことを確認する。
  // 例: modelId 欠落、未知の type 'future_event'、toolCall 欠落/null、error が数値、
  // exitCode が文字列、signalCode が数値、droppedAfter が文字列、optionId が空文字、
  // already_resolved なのに sessionId 欠落、など。
  it('leaves malformed or unknown events on the raw DaemonEvent path', () => {
    expect(
      asKnownDaemonEvent({
        id: 1,
        v: 1,
        type: 'model_switched',
        data: { sessionId: 's-1' },
      }),
    ).toBeUndefined();

    expect(
      asKnownDaemonEvent({
        id: 2,
        v: 1,
        type: 'future_event',
        data: { opaque: true },
      }),
    ).toBeUndefined();

    expect(
      asKnownDaemonEvent({
        id: 2,
        v: 1,
        type: 'permission_request',
        data: {
          requestId: 'req-1',
          sessionId: 's-1',
          options: [{ optionId: 'allow' }],
        },
      }),
    ).toBeUndefined();

    expect(
      asKnownDaemonEvent({
        id: 3,
        v: 1,
        type: 'permission_request',
        data: {
          requestId: 'req-1',
          sessionId: 's-1',
          toolCall: null,
          options: [{ optionId: 'allow' }],
        },
      }),
    ).toBeUndefined();

    expect(
      asKnownDaemonEvent({
        id: 5,
        v: 1,
        type: 'stream_error',
        data: { error: 500 },
      }),
    ).toBeUndefined();

    expect(
      asKnownDaemonEvent({
        id: 6,
        v: 1,
        type: 'session_died',
        data: { sessionId: 's-1', reason: 'killed', exitCode: '1' },
      }),
    ).toBeUndefined();

    expect(
      asKnownDaemonEvent({
        id: 7,
        v: 1,
        type: 'session_died',
        data: { sessionId: 's-1', reason: 'killed', signalCode: 9 },
      }),
    ).toBeUndefined();

    expect(
      asKnownDaemonEvent({
        id: 8,
        v: 1,
        type: 'client_evicted',
        data: { reason: 'queue_overflow', droppedAfter: '3' },
      }),
    ).toBeUndefined();

    expect(
      asKnownDaemonEvent({
        id: 9,
        v: 1,
        type: 'permission_resolved',
        data: {
          requestId: 'req-1',
          outcome: { outcome: 'selected', optionId: '' },
        },
      }),
    ).toBeUndefined();

    expect(
      asKnownDaemonEvent({
        id: 10,
        v: 1,
        type: 'permission_already_resolved',
        data: {
          requestId: 'req-1',
          outcome: { outcome: 'cancelled' },
        },
      }),
    ).toBeUndefined();
  });

  // 【補足】settings_changed は key が必須で、scope と mutation は任意項目。任意項目があるときは
  // その中身の形も検証する（scope が数値、mutation に skills 配列が無い等は拒否）。
  it('validates settings_changed optional fields', () => {
    expect(
      asKnownDaemonEvent({
        id: 1,
        v: 1,
        type: 'settings_changed',
        data: { key: 'skills.disabled' },
      }),
    ).toBeDefined();
    expect(
      asKnownDaemonEvent({
        id: 1,
        v: 1,
        type: 'settings_changed',
        data: {
          key: 'skills.disabled',
          scope: 'workspace',
          mutation: {
            id: 'mutation-1',
            kind: 'skill_toggle',
            skills: [{ name: 'review', enabled: false }],
            activation: 'reconciling',
            sessionsRefreshed: 1,
            sessionsFailed: 0,
          },
        },
      }),
    ).toBeDefined();
    expect(
      asKnownDaemonEvent({
        id: 1,
        v: 1,
        type: 'settings_changed',
        data: {},
      }),
    ).toBeUndefined();
    expect(
      asKnownDaemonEvent({
        id: 1,
        v: 1,
        type: 'settings_changed',
        data: { key: 'skills.disabled', scope: 1 },
      }),
    ).toBeUndefined();
    expect(
      asKnownDaemonEvent({
        id: 1,
        v: 1,
        type: 'settings_changed',
        data: {
          key: 'skills.disabled',
          mutation: {
            id: 'mutation-1',
            kind: 'skill_toggle',
            activation: 'applied',
            sessionsRefreshed: 1,
            sessionsFailed: 0,
          },
        },
      }),
    ).toBeUndefined();
  });

  // 【補足】一連のイベント列を reduceDaemonSessionEvents() で畳み込み、最終状態を確認する統合的なテスト。
  // 1. session_update で sessionId と最新の更新内容を記録
  // 2. permission_request で保留中の権限要求を追加 → 3. permission_resolved で削除
  // 4. model_switched で currentModelId を更新 → 5. model_switch_failed で失敗内容を記録
  // 6. session_died で alive=false、terminalEvent（終端イベント）を記録
  it('reduces permission, model, and terminal events into a session view', () => {
    const state = reduceDaemonSessionEvents([
      {
        id: 1,
        v: 1,
        type: 'session_update',
        data: { sessionId: 's-1', phase: 'prompting' },
      },
      {
        id: 2,
        v: 1,
        type: 'permission_request',
        data: {
          requestId: 'req-1',
          sessionId: 's-1',
          toolCall: { name: 'write_file' },
          options: [{ optionId: 'allow' }, { optionId: 'deny' }],
        },
      },
      {
        id: 3,
        v: 1,
        type: 'permission_resolved',
        data: {
          requestId: 'req-1',
          outcome: { outcome: 'selected', optionId: 'allow' },
        },
      },
      {
        id: 4,
        v: 1,
        type: 'model_switched',
        data: { sessionId: 's-1', modelId: 'qwen3-coder' },
      },
      {
        id: 5,
        v: 1,
        type: 'model_switch_failed',
        data: {
          sessionId: 's-1',
          requestedModelId: 'missing-model',
          error: 'not configured',
        },
      },
      {
        id: 6,
        v: 1,
        type: 'session_died',
        data: { sessionId: 's-1', reason: 'killed' },
      },
    ]);

    expect(state).toMatchObject({
      lastEventId: 6,
      sessionId: 's-1',
      alive: false,
      currentModelId: 'qwen3-coder',
      pendingPermissions: {},
      lastSessionUpdate: { sessionId: 's-1', phase: 'prompting' },
      lastModelSwitchFailure: {
        requestedModelId: 'missing-model',
        error: 'not configured',
      },
    });
    expect(state.terminalEvent?.type).toBe('session_died');
  });

  // 【補足】再生（replay）カーソル lastEventId は単調増加でなければならない。初期値 10 の状態に id=5 の
  // 古いイベントが来ても 5 には戻らず、その後の id=11 で 11 に進むことを確認する
  // （戻ってしまうと再接続時に既に受け取ったイベントを再要求してしまう）。
  it('keeps replay cursors monotonic across out-of-order ids', () => {
    const state = reduceDaemonSessionEvents(
      [
        {
          id: 5,
          v: 1,
          type: 'model_switched',
          data: { sessionId: 's-1', modelId: 'qwen3-coder' },
        },
        {
          id: 11,
          v: 1,
          type: 'model_switched',
          data: { sessionId: 's-1', modelId: 'qwen3-next' },
        },
      ],
      createDaemonSessionViewState({ lastEventId: 10 }),
    );

    expect(state.lastEventId).toBe(11);
    expect(state.currentModelId).toBe('qwen3-next');
  });

  // 【補足】createDaemonSessionViewState() に渡した初期値（seed）の displayName が保持されることを確認する。
  it('preserves seeded displayName when creating session view state', () => {
    const state = createDaemonSessionViewState({
      displayName: 'Investigation',
    });

    expect(state.displayName).toBe('Investigation');
  });

  // 【補足】session_update の sessionId が数値（ごみ値）でも、既知の sessionId 's-1' を上書きしない。
  // 一方で更新内容（lastSessionUpdate）自体は記録する。
  it('records session updates without replacing a known session id with junk', () => {
    const event: DaemonEvent = {
      id: 10,
      v: 1,
      type: 'session_update',
      data: { sessionId: 123, phase: 'streaming' },
    };

    const state = reduceDaemonSessionEvent(
      createDaemonSessionViewState({ sessionId: 's-1' }),
      event,
    );

    expect(state.lastEventId).toBe(10);
    expect(state.sessionId).toBe('s-1');
    expect(state.lastSessionUpdate).toBe(event.data);
  });

  // 【補足】id の無い合成イベント（デーモンが送る一時フレーム）では lastEventId を進めない。
  // ただし stream_error 自体は終端として反映され、alive=false になる。
  it('does not advance replay state for synthetic events without ids', () => {
    const initial = createDaemonSessionViewState({ lastEventId: 7 });

    const state = reduceDaemonSessionEvent(initial, {
      v: 1,
      type: 'stream_error',
      data: { error: 'subscriber limit reached' },
    });

    expect(state.lastEventId).toBe(7);
    expect(state.alive).toBe(false);
    expect(state.terminalEvent?.type).toBe('stream_error');
    expect(state.streamError).toEqual({ error: 'subscriber limit reached' });
  });

  // 【補足】既知の type なのに data の形が不正（error 欠落）なイベントは、黙って捨てずに
  // unrecognizedKnownEventCount を数え、生のイベントを lastUnrecognizedKnownEvent に残す。
  // これにより SDK とデーモンのスキーマ不一致を利用者が検知できる。
  it('tracks malformed known event payloads without hiding raw events', () => {
    const rawEvent: DaemonEvent = {
      id: 8,
      v: 1,
      type: 'model_switch_failed',
      data: { sessionId: 's-1', requestedModelId: 'missing-model' },
    };

    const state = reduceDaemonSessionEvent(
      createDaemonSessionViewState({ lastEventId: 7 }),
      rawEvent,
    );

    expect(state.lastEventId).toBe(8);
    expect(state.unrecognizedKnownEventCount).toBe(1);
    expect(state.lastUnrecognizedKnownEvent).toBe(rawEvent);
  });

  // 【補足】モデル切り替えの失敗後に成功イベントが来たら、失敗記録（lastModelSwitchFailure）を消す。
  it('clears model switch failures when a later switch succeeds', () => {
    const state = reduceDaemonSessionEvents([
      {
        id: 1,
        v: 1,
        type: 'model_switch_failed',
        data: {
          sessionId: 's-1',
          requestedModelId: 'missing-model',
          error: 'not configured',
        },
      },
      {
        id: 2,
        v: 1,
        type: 'model_switched',
        data: { sessionId: 's-1', modelId: 'qwen3-coder' },
      },
    ]);

    expect(state.currentModelId).toBe('qwen3-coder');
    expect(state.lastModelSwitchFailure).toBeUndefined();
  });

  // 【補足】権限要求の解決（permission_resolved）について 2 パターンを確認する。
  // - cancelled で解決: 保留中から削除される。
  // - 対応する要求が無い（unmatched）解決: 状態は壊さず、件数と最後の requestId を診断用に記録する。
  it('tracks unmatched and cancelled permission resolutions', () => {
    const cancelled = reduceDaemonSessionEvents([
      {
        id: 1,
        v: 1,
        type: 'permission_request',
        data: {
          requestId: 'req-1',
          sessionId: 's-1',
          toolCall: { name: 'write_file' },
          options: [{ optionId: 'allow' }],
        },
      },
      {
        id: 2,
        v: 1,
        type: 'permission_resolved',
        data: {
          requestId: 'req-1',
          outcome: { outcome: 'cancelled' },
        },
      },
    ]);

    expect(cancelled.pendingPermissions).toEqual({});
    expect(cancelled.lastEventId).toBe(2);

    const unmatched = reduceDaemonSessionEvent(cancelled, {
      id: 3,
      v: 1,
      type: 'permission_resolved',
      data: {
        requestId: 'missing-req',
        outcome: { outcome: 'cancelled' },
      },
    });

    expect(unmatched.lastEventId).toBe(3);
    expect(unmatched.pendingPermissions).toEqual({});
    expect(unmatched.unmatchedPermissionResolutionCount).toBe(1);
    expect(unmatched.lastUnmatchedPermissionResolutionId).toBe('missing-req');
  });

  // 【補足】permission_already_resolved（別クライアントが既に回答済み）は冪等（idempotent）な後片付けとして
  // 扱い、保留中から削除するだけで unmatched としては数えない。
  it('treats permission_already_resolved as an idempotent pending cleanup', () => {
    const state = reduceDaemonSessionEvents([
      {
        id: 1,
        v: 1,
        type: 'permission_request',
        data: {
          requestId: 'req-1',
          sessionId: 's-1',
          toolCall: { name: 'write_file' },
          options: [{ optionId: 'allow' }],
        },
      },
      {
        id: 2,
        v: 1,
        type: 'permission_already_resolved',
        data: {
          requestId: 'req-1',
          sessionId: 's-1',
          outcome: { outcome: 'selected', optionId: 'allow' },
        },
      },
    ]);

    expect(state.sessionId).toBe('s-1');
    expect(state.pendingPermissions).toEqual({});
    expect(state.unmatchedPermissionResolutionCount).toBe(0);
  });

  // 【補足】対応する保留要求の無い already_resolved は unmatched として数えるが、イベント中の
  // 別セッションの sessionId（'s-other'）で現在の sessionId を書き換えてはいけない。
  it('tracks unmatched permission_already_resolved without rewriting session identity', () => {
    const state = reduceDaemonSessionEvent(
      createDaemonSessionViewState({ sessionId: 's-current' }),
      {
        id: 1,
        v: 1,
        type: 'permission_already_resolved',
        data: {
          requestId: 'missing-req',
          sessionId: 's-other',
          outcome: { outcome: 'cancelled' },
        },
      },
    );

    expect(state.sessionId).toBe('s-current');
    expect(state.pendingPermissions).toEqual({});
    expect(state.unmatchedPermissionResolutionCount).toBe(1);
    expect(state.lastUnmatchedPermissionResolutionId).toBe('missing-req');
  });

  // 【補足】保留中の権限要求の上限はデーモンのセッション上限と同じ 64 件。65 件目は保存せず、
  // droppedPermissionRequestCount と最後に捨てた requestId を記録する（メモリの無制限な増加を防ぐ）。
  // `Array.from({ length: 65 }, (_, index) => ...)` は長さ 65 の配列を生成する定番の書き方。
  it('caps tracked pending permissions at the daemon session limit', () => {
    const requests: DaemonEvent[] = Array.from({ length: 65 }, (_, index) => ({
      id: index + 1,
      v: 1,
      type: 'permission_request',
      data: {
        requestId: `req-${index}`,
        sessionId: 's-1',
        toolCall: { name: 'write_file' },
        options: [{ optionId: 'allow' }],
      },
    }));

    const state = reduceDaemonSessionEvents(requests);

    expect(Object.keys(state.pendingPermissions)).toHaveLength(64);
    expect(state.pendingPermissions['req-64']).toBeUndefined();
    expect(state.droppedPermissionRequestCount).toBe(1);
    expect(state.lastDroppedPermissionRequestId).toBe('req-64');
    expect(state.lastEventId).toBe(65);
  });

  // 【補足】session_died などのストリームのライフサイクルイベントは終端（terminal）として扱い、
  // 保留中の権限を消す。後から client_evicted が来ても、先に記録した死因（session_died）を保持する。
  // client_evicted には id が無いので lastEventId は 3 のまま。
  it('treats stream lifecycle events as terminal and preserves death reason', () => {
    const state = reduceDaemonSessionEvents(
      [
        {
          id: 2,
          v: 1,
          type: 'permission_request',
          data: {
            requestId: 'req-1',
            sessionId: 's-1',
            toolCall: { name: 'write_file' },
            options: [{ optionId: 'allow' }],
          },
        },
        {
          id: 3,
          v: 1,
          type: 'session_died',
          data: { sessionId: 's-1', reason: 'killed' },
        },
        {
          v: 1,
          type: 'client_evicted',
          data: { reason: 'queue_overflow', droppedAfter: 3 },
        },
      ],
      createDaemonSessionViewState({ lastEventId: 1 }),
    );

    expect(state.alive).toBe(false);
    expect(state.pendingPermissions).toEqual({});
    expect(state.lastEventId).toBe(3);
    expect(state.terminalEvent?.type).toBe('session_died');
  });

  // 【補足】終端イベントの優先順位の検証:
  // - ストリーム系の終端（client_evicted / stream_error）同士では最初に来たものを保持する。
  // - その後に session_died が来たら「セッション自体の死亡」に格上げ（upgrade）して上書きする。
  //   セッションの死亡の方が利用者にとってより重要な情報だから。
  it('keeps first stream terminal event and upgrades to session death', () => {
    const clientThenStream = reduceDaemonSessionEvents([
      {
        id: 1,
        v: 1,
        type: 'client_evicted',
        data: { reason: 'queue_overflow' },
      },
      {
        id: 2,
        v: 1,
        type: 'stream_error',
        data: { error: 'subscriber limit reached' },
      },
    ]);

    expect(clientThenStream.terminalEvent?.type).toBe('client_evicted');

    const streamThenClient = reduceDaemonSessionEvents([
      {
        id: 1,
        v: 1,
        type: 'stream_error',
        data: { error: 'subscriber limit reached' },
      },
      {
        id: 2,
        v: 1,
        type: 'client_evicted',
        data: { reason: 'queue_overflow' },
      },
    ]);

    expect(streamThenClient.terminalEvent?.type).toBe('stream_error');

    const upgradedToDeath = reduceDaemonSessionEvents([
      {
        id: 1,
        v: 1,
        type: 'stream_error',
        data: { error: 'subscriber limit reached' },
      },
      {
        id: 2,
        v: 1,
        type: 'session_died',
        data: { sessionId: 's-1', reason: 'killed' },
      },
      {
        id: 3,
        v: 1,
        type: 'client_evicted',
        data: { reason: 'queue_overflow' },
      },
    ]);

    expect(upgradedToDeath.terminalEvent?.type).toBe('session_died');
    expect(upgradedToDeath.lastEventId).toBe(3);
  });

  // 【補足】session_closed の検証: sessionId と reason は必須。cause と persistenceUnconfirmed は任意だが、
  // persistenceUnconfirmed は boolean でなければならない（文字列 'true' は拒否）。
  it('validates session_closed events', () => {
    expect(
      asKnownDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_closed',
        data: {
          sessionId: 's-1',
          reason: 'client_close',
          cause: 'workspace_runtime_stop',
          persistenceUnconfirmed: true,
        },
      }),
    ).toBeDefined();
    expect(
      asKnownDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_closed',
        data: {
          sessionId: 's-1',
          reason: 'client_close',
          cause: 'workspace_runtime_stop',
          persistenceUnconfirmed: 'true',
        },
      }),
    ).toBeUndefined();

    expect(
      asKnownDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_closed',
        data: { sessionId: 's-1', reason: 'client_close' },
      }),
    ).toBeDefined();

    expect(
      asKnownDaemonEvent({
        id: 3,
        v: 1,
        type: 'session_closed',
        data: { sessionId: 's-1' },
      }),
    ).toBeUndefined();

    expect(
      asKnownDaemonEvent({
        id: 4,
        v: 1,
        type: 'session_closed',
        data: { reason: 'client_close' },
      }),
    ).toBeUndefined();
  });

  // 【補足】session_metadata_updated の検証: sessionId のみ必須。titleSource（タイトルの由来）は
  // 決められた値（'manual' など）以外なら拒否する。
  it('validates session_metadata_updated events', () => {
    expect(
      asKnownDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_metadata_updated',
        data: {
          sessionId: 's-1',
          displayName: 'My Session',
          titleSource: 'manual',
        },
      }),
    ).toBeDefined();

    expect(
      asKnownDaemonEvent({
        id: 2,
        v: 1,
        type: 'session_metadata_updated',
        data: { sessionId: 's-1' },
      }),
    ).toBeDefined();

    expect(
      asKnownDaemonEvent({
        id: 3,
        v: 1,
        type: 'session_metadata_updated',
        data: {},
      }),
    ).toBeUndefined();

    expect(
      asKnownDaemonEvent({
        id: 4,
        v: 1,
        type: 'session_metadata_updated',
        data: { sessionId: 's-1', titleSource: 'unknown' },
      }),
    ).toBeUndefined();
  });

  // 【補足】ターン途中のメッセージ注入イベントの検証。messages（文字列配列）と sessionId が必須で、
  // messageIds は任意の付加情報（enrichment）。messages と同じ長さで空文字を含まないときだけ残す。
  it('validates mid_turn_message_injected events', () => {
    expect(
      asKnownDaemonEvent({
        id: 1,
        v: 1,
        type: 'mid_turn_message_injected',
        data: { sessionId: 's-1', messages: ['check the tests too'] },
      }),
    ).toBeDefined();

    const aligned = asKnownDaemonEvent({
      id: 2,
      v: 1,
      type: 'mid_turn_message_injected',
      data: {
        sessionId: 's-1',
        messages: ['a', 'b'],
        messageIds: ['mid-a', 'mid-b'],
      },
    }) as DaemonMidTurnMessageInjectedEvent | undefined;
    expect(aligned).toBeDefined();
    expect(aligned?.data.messages).toEqual(['a', 'b']);
    expect(aligned?.data.messageIds).toEqual(['mid-a', 'mid-b']);

    // Empty array is structurally valid (the guard only requires a string[]).
    // 空配列も構造的には正しい（型ガードは string[] であることしか要求しない）。
    expect(
      asKnownDaemonEvent({
        id: 2,
        v: 1,
        type: 'mid_turn_message_injected',
        data: { sessionId: 's-1', messages: [] },
      }),
    ).toBeDefined();

    // Missing messages, non-string entries, and missing sessionId are rejected.
    // messages の欠落、文字列以外の要素、sessionId の欠落は拒否される。
    expect(
      asKnownDaemonEvent({
        id: 3,
        v: 1,
        type: 'mid_turn_message_injected',
        data: { sessionId: 's-1' },
      }),
    ).toBeUndefined();
    expect(
      asKnownDaemonEvent({
        id: 5,
        v: 1,
        type: 'mid_turn_message_injected',
        data: { sessionId: 's-1', messages: ['ok', 42] },
      }),
    ).toBeUndefined();
    expect(
      asKnownDaemonEvent({
        id: 6,
        v: 1,
        type: 'mid_turn_message_injected',
        data: { messages: ['x'] },
      }),
    ).toBeUndefined();
    // A misaligned or malformed `messageIds` is an optional enrichment: it is
    // stripped rather than rejecting the whole event (mirroring the sidechannel
    // parser), so a buggy daemon can't silently lose the injection signal.
    // 日本語
    // `messageIds` が messages とずれている・形が不正な場合、それは任意の付加情報にすぎないので、
    // イベント全体を拒否するのではなくその項目だけを取り除く（サイドチャネル側のパーサーと同じ方針）。
    // こうすることで、デーモンにバグがあっても「メッセージが注入された」という合図そのものは失われない。
    const misaligned = asKnownDaemonEvent({
      id: 7,
      v: 1,
      type: 'mid_turn_message_injected',
      data: {
        sessionId: 's-1',
        messages: ['a', 'b'],
        messageIds: ['mid-a'],
      },
    }) as DaemonMidTurnMessageInjectedEvent | undefined;
    expect(misaligned).toBeDefined();
    expect(misaligned?.data.messages).toEqual(['a', 'b']);
    expect(misaligned?.data.messageIds).toBeUndefined();
    // The malformed enrichment is OMITTED, not left as a present `undefined`.
    // 不正な付加情報はキーごと省かれる（値が undefined のキーとして残るのではない）。
    // 【補足】toHaveProperty は「キーが存在するか」を見るので、`{ messageIds: undefined }` だと失敗する。
    expect(misaligned?.data).not.toHaveProperty('messageIds');

    const emptyId = asKnownDaemonEvent({
      id: 8,
      v: 1,
      type: 'mid_turn_message_injected',
      data: {
        sessionId: 's-1',
        messages: ['a'],
        messageIds: [''],
      },
    }) as DaemonMidTurnMessageInjectedEvent | undefined;
    expect(emptyId).toBeDefined();
    expect(emptyId?.data.messageIds).toBeUndefined();
    expect(emptyId?.data).not.toHaveProperty('messageIds');
  });

  // 【補足】session_closed も session_died と同様に終端イベントとして扱い、保留中の権限要求を消す。
  it('reduces session_closed as terminal and clears pending permissions', () => {
    const state = reduceDaemonSessionEvents([
      {
        id: 1,
        v: 1,
        type: 'permission_request',
        data: {
          requestId: 'req-1',
          sessionId: 's-1',
          toolCall: { toolCallId: 'tc-1', title: 'test' },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        },
      },
      {
        id: 2,
        v: 1,
        type: 'session_closed',
        data: { sessionId: 's-1', reason: 'client_close' },
      },
    ]);
    expect(state.alive).toBe(false);
    expect(state.terminalEvent?.type).toBe('session_closed');
    expect(Object.keys(state.pendingPermissions)).toHaveLength(0);
  });

  // 【補足】stream_error の後に session_closed が来たら、session_died と同じく終端イベントを格上げする。
  it('session_closed upgrades stream terminal events like session_died', () => {
    const state = reduceDaemonSessionEvents([
      {
        id: 1,
        v: 1,
        type: 'stream_error',
        data: { error: 'subscriber limit reached' },
      },
      {
        id: 2,
        v: 1,
        type: 'session_closed',
        data: { sessionId: 's-1', reason: 'client_close' },
      },
    ]);
    expect(state.terminalEvent?.type).toBe('session_closed');
  });

  // 【補足】session_metadata_updated の displayName は「最新のイベントが正」。displayName を持たない
  // イベントは「名前が消去された」と解釈して undefined に戻す。
  it('reduces session_metadata_updated to set displayName', () => {
    const state = reduceDaemonSessionEvents([
      {
        id: 1,
        v: 1,
        type: 'session_metadata_updated',
        data: { sessionId: 's-1', displayName: 'My Session' },
      },
    ]);
    expect(state.displayName).toBe('My Session');
    expect(state.alive).toBe(true);

    const cleared = reduceDaemonSessionEvents([
      {
        id: 1,
        v: 1,
        type: 'session_metadata_updated',
        data: { sessionId: 's-1', displayName: 'My Session' },
      },
      {
        id: 2,
        v: 1,
        type: 'session_metadata_updated',
        data: { sessionId: 's-1' },
      },
    ]);
    expect(cleared.displayName).toBeUndefined();
  });

  it('keeps displayName on a pr-binding metadata event that echoes the name', () => {
    // The bridge echoes the current displayName on pr-binding events because
    // the fold treats an absent name as "cleared" — a pr event without the
    // echo would blank the title until the next rename.
    // 日本語
    // ブリッジ（acp-bridge）は PR 紐付け（pr-binding）イベントにも現在の displayName をそのまま付けて送る。
    // 状態の畳み込み（fold）は名前が無いことを「消去された」と扱うので、名前を付けずに PR イベントを
    // 送ると、次に名前を変更するまでタイトルが空になってしまうからだ。
    const state = reduceDaemonSessionEvents([
      {
        id: 1,
        v: 1,
        type: 'session_metadata_updated',
        data: {
          sessionId: 's-1',
          displayName: 'My Session',
          prs: [{ number: 9517, url: 'https://github.com/o/r/pull/9517' }],
        },
      },
    ]);
    expect(state.displayName).toBe('My Session');
  });

  // 【補足】slow_client_warning: クライアントの受信が遅く、デーモン側の送信キュー（件数またはバイト数）が
  // 上限に近づいていることを知らせる警告。放置すると client_evicted（強制切断）に至る。
  it('recognizes slow_client_warning frames as known events', () => {
    // PR 14b fix (codex round 8 — sibling consistency): `satisfies
    // DaemonEvent` keeps `v: 1` / `type: 'slow_client_warning'`
    // narrow rather than widening to `number` / `string`. The same
    // pattern was applied to PR 14b's own fixtures in round 3
    // (`mcp_budget_warning` + `mcp_child_refused_batch`); this is the
    // closest sibling fixture in the same describe block, so
    // matching it here keeps the sdk-test typing style coherent.
    //
    // Note: a tsconfig audit found ~17 OTHER fixtures in this file
    // with the same widening shape (PR 4 / PR 10 / PR 11 era). They
    // remain unfixed because (a) they're outside PR 14b's scope, and
    // (b) the sdk package's `tsconfig.json` excludes the test
    // directory from `tsc --noEmit`, so none of them block CI today.
    // A future PR that opts tests into the typecheck scope can fix
    // all of them at once. Round 3 only signed up for PR 14b's own
    // fixtures.
    // 日本語
    // PR 14b の修正（codex レビュー 8 回目 — 兄弟テストとの一貫性）: `satisfies DaemonEvent` を使うと
    // `v: 1` / `type: 'slow_client_warning'` がリテラル型のまま保たれ、`number` / `string` に
    // 広がらない（widening しない）。同じ書き方は 3 回目のレビューで PR 14b 自身のフィクスチャ
    // （`mcp_budget_warning` と `mcp_child_refused_batch`）にも適用した。これは同じ describe 内で
    // 最も近い兄弟フィクスチャなので、ここでも揃えて SDK テストの型付けスタイルを統一している。
    //
    // 注: tsconfig を監査したところ、このファイルには同じ widening を起こす他のフィクスチャが約 17 個ある
    // （PR 4 / PR 10 / PR 11 の頃のもの）。(a) PR 14b の範囲外であること、(b) SDK パッケージの
    // `tsconfig.json` はテストディレクトリを `tsc --noEmit` の対象から外しているので今は CI を止めないこと、
    // の理由で未修正のまま。将来テストを型チェック対象に入れる PR でまとめて直せばよい。
    // 3 回目のレビューで引き受けたのは PR 14b 自身のフィクスチャだけだった。
    // 【補足】`satisfies` は「型に適合するか検査するが、変数の型は推論されたまま（より狭い型）にする」演算子。
    // `const x: DaemonEvent = ...` と型注釈すると type が string に広がり、判別子による絞り込みが効かなくなる。
    const warning = {
      // No `id` on synthetic frames (matches the daemon's emit shape).
      // 合成フレームには `id` が無い（デーモンが送る形に合わせている）。
      v: 1,
      type: 'slow_client_warning',
      data: {
        queueSize: 192,
        maxQueued: 256,
        lastEventId: 42,
        queuedBytes: 1_800_000,
        maxQueuedBytes: 2_097_152,
        threshold: 'bytes',
      },
    } satisfies DaemonEvent;
    const known = asKnownDaemonEvent(warning);
    expect(known?.type).toBe('slow_client_warning');
    expect(
      asKnownDaemonEvent({
        v: 1,
        type: 'slow_client_warning',
        data: {
          queueSize: 192,
          maxQueued: 256,
          lastEventId: 42,
          threshold: 'frames',
        },
      }),
    ).toBeDefined();

    // Schema validation: required numeric fields. Missing or wrongly
    // typed payloads must NOT be recognized as known events.
    // スキーマ検証: 数値の必須項目。項目の欠落や型違いのペイロードは既知イベントとして認識してはならない。
    expect(
      asKnownDaemonEvent({
        v: 1,
        type: 'slow_client_warning',
        data: { queueSize: 'lots', maxQueued: 256, lastEventId: 42 },
      }),
    ).toBeUndefined();
    expect(
      asKnownDaemonEvent({
        v: 1,
        type: 'slow_client_warning',
        data: { queueSize: 192, lastEventId: 42 },
      }),
    ).toBeUndefined();

    // NaN / Infinity pass a bare `typeof === 'number'` check but are
    // schema garbage for a queue-size measurement — finite-number
    // validation must reject them (sibling predicates do the same).
    // NaN / Infinity は単純な `typeof === 'number'` の判定は通ってしまうが、キューの長さという計測値としては
    // 意味のないごみ値なので、有限数（finite number）の検証で拒否しなければならない（兄弟の判定関数も同様）。
    // 【補足】後半は任意項目 queuedBytes の NaN や、threshold（どの上限に達したか）の未知の値 'bogus' も拒否されることを確認する。
    expect(
      asKnownDaemonEvent({
        v: 1,
        type: 'slow_client_warning',
        data: { queueSize: Number.NaN, maxQueued: 256, lastEventId: 42 },
      }),
    ).toBeUndefined();
    expect(
      asKnownDaemonEvent({
        v: 1,
        type: 'slow_client_warning',
        data: {
          queueSize: 192,
          maxQueued: Number.POSITIVE_INFINITY,
          lastEventId: 42,
        },
      }),
    ).toBeUndefined();
    expect(
      asKnownDaemonEvent({
        v: 1,
        type: 'slow_client_warning',
        data: {
          queueSize: 192,
          maxQueued: 256,
          lastEventId: 42,
          queuedBytes: Number.NaN,
          maxQueuedBytes: 2_097_152,
          threshold: 'bytes',
        },
      }),
    ).toBeUndefined();
    expect(
      asKnownDaemonEvent({
        v: 1,
        type: 'slow_client_warning',
        data: {
          queueSize: 192,
          maxQueued: 256,
          lastEventId: 42,
          queuedBytes: 1_800_000,
          maxQueuedBytes: 2_097_152,
          threshold: 'bogus',
        },
      }),
    ).toBeUndefined();
  });

  // 【補足】slow_client_warning は状態に件数と最新の内容を記録するだけで、ストリームは終了させない
  // （警告であって切断ではない）ことを確認する。
  it('reduces slow_client_warning into the view state without ending the stream', () => {
    const state = reduceDaemonSessionEvents([
      {
        id: 1,
        v: 1,
        type: 'session_update',
        data: { sessionId: 's-1', phase: 'prompting' },
      },
      // Warning #1.
      // 警告 1 件目。
      {
        v: 1,
        type: 'slow_client_warning',
        data: {
          queueSize: 200,
          maxQueued: 256,
          lastEventId: 1,
          threshold: 'frames',
        },
      },
      // Warning #2 (e.g. after a drain + refill on the daemon side).
      // 警告 2 件目（例: デーモン側でキューが一度はけた後、再び溜まった場合）。
      {
        v: 1,
        type: 'slow_client_warning',
        data: {
          queueSize: 220,
          maxQueued: 256,
          lastEventId: 5,
          queuedBytes: 1_900_000,
          maxQueuedBytes: 2_097_152,
          threshold: 'frames_and_bytes',
        },
      },
    ]);

    // Counter increments + most recent snapshot wins.
    // 件数は増え、内容は最新のものが勝つ。
    expect(state.slowClientWarningCount).toBe(2);
    expect(state.lastSlowClientWarning).toEqual({
      queueSize: 220,
      maxQueued: 256,
      lastEventId: 5,
      queuedBytes: 1_900_000,
      maxQueuedBytes: 2_097_152,
      threshold: 'frames_and_bytes',
    });
    // Warning is non-terminal — stream is still alive, no
    // terminalEvent recorded.
    // 警告は終端ではない — ストリームはまだ生きており、terminalEvent も記録されない。
    expect(state.alive).toBe(true);
    expect(state.terminalEvent).toBeUndefined();
    // Warnings carry no `id`, so `lastEventId` stays at the highest
    // id observed (the original session_update at id=1).
    // 警告には `id` が無いので、`lastEventId` は観測した最大の id（最初の session_update の id=1）のまま。
    expect(state.lastEventId).toBe(1);
  });

  // 【補足】バイト数の上限超過（queue_bytes_overflow）による強制切断（client_evicted）の検証。
  // バイト系の数値項目も有限数でなければ拒否し、正しい形なら終端イベントとして alive=false にする。
  it('treats byte-overflow client_evicted as terminal', () => {
    const evicted = {
      id: 1,
      v: 1,
      type: 'client_evicted',
      data: {
        reason: 'queue_bytes_overflow',
        droppedAfter: 8,
        queueSize: 1,
        maxQueued: 256,
        queuedBytes: 1_900_000,
        maxQueuedBytes: 2_097_152,
        eventBytes: 300_000,
      },
    } satisfies DaemonEvent;
    const known = asKnownDaemonEvent(evicted);
    expect(known?.type).toBe('client_evicted');
    if (known?.type !== 'client_evicted') {
      throw new Error('expected client_evicted event');
    }
    expect(known.data.queuedBytes).toBe(1_900_000);

    expect(
      asKnownDaemonEvent({
        v: 1,
        type: 'client_evicted',
        data: {
          reason: 'queue_bytes_overflow',
          droppedAfter: 8,
          queueSize: 1,
          maxQueued: 256,
          queuedBytes: Number.NaN,
          maxQueuedBytes: 2_097_152,
          eventBytes: 300_000,
        },
      }),
    ).toBeUndefined();
    expect(
      asKnownDaemonEvent({
        v: 1,
        type: 'client_evicted',
        data: {
          reason: 'queue_bytes_overflow',
          droppedAfter: 8,
          queueSize: 1,
          maxQueued: 256,
          queuedBytes: 1_900_000,
          maxQueuedBytes: 2_097_152,
          eventBytes: Number.NaN,
        },
      }),
    ).toBeUndefined();

    const state = reduceDaemonSessionEvents([evicted]);

    expect(state.alive).toBe(false);
    expect(state.terminalEvent?.type).toBe('client_evicted');
    expect(state.terminalEvent?.data).toMatchObject({
      reason: 'queue_bytes_overflow',
      queuedBytes: 1_900_000,
      maxQueuedBytes: 2_097_152,
      eventBytes: 300_000,
    });
  });

  // PR 14b: MCP guardrail push events. Mirrors the slow_client_warning
  // test patterns (predicate validation + reducer state) — the two
  // event types are siblings on the per-session SSE bus and use the
  // same KnownDaemonEvent narrowing.
  // 日本語
  // PR 14b: MCP ガードレール（MCP サーバー子プロセス数の予算制御）のプッシュイベント。
  // slow_client_warning と同じテストの型（判定関数の検証 + リデューサー状態の検証）にならっている —
  // 2 つのイベント種別はセッション単位の SSE バス上の兄弟で、同じ KnownDaemonEvent の絞り込みを使う。
  // 【補足】mcp_budget_warning は「起動中・予約済みの MCP 子プロセス数が予算（budget）の閾値に達した」警告、
  // mcp_child_refused_batch は「予算超過のため起動を拒否した MCP サーバーの一覧」。mode は
  // 'warn'（警告のみ）/ 'enforce'（実際に拒否する）。
  it('recognizes mcp_budget_warning frames as known events', () => {
    // PR 14b fix (codex round 3): `satisfies DaemonEvent` keeps the
    // discriminator literals (`v: 1`, `type: 'mcp_budget_warning'`)
    // narrow without widening to `number`/`string`. Required so the
    // fixture passes through `asKnownDaemonEvent`'s `event.type`
    // switch under strict typecheck. The sdk package's tsconfig
    // currently scopes `tsc --noEmit` to `src/**/*.ts` only — tests
    // aren't gated yet — but the fixture stays type-safe for when
    // they are.
    // 日本語
    // PR 14b の修正（codex レビュー 3 回目）: `satisfies DaemonEvent` で判別子のリテラル
    // （`v: 1`、`type: 'mcp_budget_warning'`）を `number`/`string` に広げずに保つ。厳格な型チェック下で
    // このフィクスチャが `asKnownDaemonEvent` の `event.type` による switch を通るために必要。
    // SDK パッケージの tsconfig は現在 `tsc --noEmit` の対象を `src/**/*.ts` に限っており、テストはまだ
    // 検査対象ではないが、将来対象になったときのためにフィクスチャを型安全にしておく。
    const warning = {
      id: 7,
      v: 1,
      type: 'mcp_budget_warning',
      data: {
        liveCount: 4,
        reservedCount: 4,
        budget: 4,
        thresholdRatio: 0.75,
        mode: 'warn',
      },
    } satisfies DaemonEvent;
    const known = asKnownDaemonEvent(warning);
    expect(known?.type).toBe('mcp_budget_warning');

    // Schema: required numeric fields, exact-literal `thresholdRatio`,
    // and `mode` constrained to `'warn' | 'enforce'`. Bad shapes are
    // rejected so the reducer routes them through the
    // `unrecognizedKnownEventCount` branch.
    // 日本語
    // スキーマ: 数値の必須項目、厳密なリテラル値の `thresholdRatio`、そして `'warn' | 'enforce'` に限定された `mode`。
    // 不正な形は拒否され、リデューサーはそれを `unrecognizedKnownEventCount` の分岐に回す。
    // 【注意: 実装との差異】このコメントは `thresholdRatio` を「厳密なリテラル」と書いているが、
    // 直後のコメント（codex レビュー 6 回目）のとおり現在の実装は有限数かどうかだけを検証する。
    // 【補足】直下の例は必須項目 liveCount の欠落で拒否されるケース。
    expect(
      asKnownDaemonEvent({
        v: 1,
        type: 'mcp_budget_warning',
        data: {
          reservedCount: 4,
          budget: 4,
          thresholdRatio: 0.75,
          mode: 'warn',
        },
      }),
    ).toBeUndefined();
    // PR 14b fix (codex round 6): `thresholdRatio` is validated as a
    // finite number rather than the literal 0.75 — the SDK's role is
    // wire-shape validation, not threshold-value enforcement. Pinning
    // the literal would mean a daemon-side bump to e.g. 0.80 silently
    // routes every warning through `unrecognizedKnownEventCount` (a
    // cross-package coordination hazard). Forward-compat for a future
    // 0.5 critical threshold falls out for free; the daemon constant
    // and protocol docs are the source of truth for threshold values.
    // 日本語
    // PR 14b の修正（codex レビュー 6 回目）: `thresholdRatio` はリテラル 0.75 ではなく有限数として検証する —
    // SDK の役割はワイヤー上の形の検証であって、閾値の値を強制することではない。リテラルを固定すると、
    // デーモン側で例えば 0.80 に変えただけで、全警告が黙って `unrecognizedKnownEventCount` 行きになる
    // （パッケージをまたいだ調整の落とし穴）。将来 0.5 の「危険」閾値が増えても自然に前方互換になる。
    // 閾値の正しい値はデーモン側の定数とプロトコル文書が決める。
    expect(
      asKnownDaemonEvent({
        v: 1,
        type: 'mcp_budget_warning',
        data: {
          liveCount: 4,
          reservedCount: 4,
          budget: 4,
          thresholdRatio: 0.5, // forward-compat threshold value （前方互換: 将来の閾値）
          mode: 'warn',
        },
      }),
    ).toBeDefined();
    // Non-finite values (NaN / Infinity) are still rejected — the
    // predicate uses `isFiniteNumber`, not bare `typeof === 'number'`.
    // 有限でない値（NaN / Infinity）は引き続き拒否される — 判定関数は単純な `typeof === 'number'` ではなく
    // `isFiniteNumber` を使っている。
    expect(
      asKnownDaemonEvent({
        v: 1,
        type: 'mcp_budget_warning',
        data: {
          liveCount: 4,
          reservedCount: 4,
          budget: 4,
          thresholdRatio: Number.NaN,
          mode: 'warn',
        },
      }),
    ).toBeUndefined();
    expect(
      asKnownDaemonEvent({
        v: 1,
        type: 'mcp_budget_warning',
        data: {
          liveCount: 4,
          reservedCount: 4,
          budget: 4,
          thresholdRatio: 0.75,
          mode: 'off', // off-mode never fires the warning — bad payload. （off モードでは警告は出ないので不正なペイロード）
        },
      }),
    ).toBeUndefined();
  });

  // 【補足】mcp_budget_warning を 2 件適用し、件数と最新の内容が記録され、ストリームは終了しないことを確認する。
  it('reduces mcp_budget_warning into the view state without ending the stream', () => {
    const state = reduceDaemonSessionEvents([
      {
        id: 1,
        v: 1,
        type: 'session_update',
        data: { sessionId: 's-1', phase: 'prompting' },
      },
      {
        id: 2,
        v: 1,
        type: 'mcp_budget_warning',
        data: {
          liveCount: 3,
          reservedCount: 3,
          budget: 4,
          thresholdRatio: 0.75,
          mode: 'warn',
        },
      },
      {
        id: 3,
        v: 1,
        type: 'mcp_budget_warning',
        data: {
          liveCount: 4,
          reservedCount: 4,
          budget: 4,
          thresholdRatio: 0.75,
          mode: 'enforce',
        },
      },
    ]);

    expect(state.mcpBudgetWarningCount).toBe(2);
    expect(state.lastMcpBudgetWarning).toEqual({
      liveCount: 4,
      reservedCount: 4,
      budget: 4,
      thresholdRatio: 0.75,
      mode: 'enforce',
    });
    // Non-terminal — stream stays alive.
    // 終端ではない — ストリームは生き続ける。
    expect(state.alive).toBe(true);
    expect(state.terminalEvent).toBeUndefined();
    expect(state.lastEventId).toBe(3);
  });

  // 【補足】予算超過で起動を拒否された MCP サーバー一覧（mcp_child_refused_batch）の検証。
  it('recognizes mcp_child_refused_batch frames as known events', () => {
    // PR 14b fix (codex round 3): `satisfies DaemonEvent` preserves
    // the literal discriminator (`v: 1`, `type:
    // 'mcp_child_refused_batch'`) — see sibling fixture above for
    // the full rationale.
    // 日本語
    // PR 14b の修正（codex レビュー 3 回目）: `satisfies DaemonEvent` でリテラルの判別子
    // （`v: 1`、`type: 'mcp_child_refused_batch'`）を保つ — 詳しい理由は上の兄弟フィクスチャを参照。
    const batch = {
      id: 9,
      v: 1,
      type: 'mcp_child_refused_batch',
      data: {
        refusedServers: [
          { name: 'b', transport: 'stdio', reason: 'budget_exhausted' },
          { name: 'c', transport: 'http', reason: 'budget_exhausted' },
        ],
        budget: 1,
        liveCount: 1,
        reservedCount: 1,
        mode: 'enforce',
      },
    } satisfies DaemonEvent;
    const known = asKnownDaemonEvent(batch);
    expect(known?.type).toBe('mcp_child_refused_batch');

    // `mode: 'warn'` must be rejected — warn mode never refuses, so a
    // refused-batch tagged with warn is protocol garbage. The
    // reducer's safety net (`unrecognizedKnownEventCount`) catches it
    // instead of letting the `last*` field hold a malformed shape.
    // 日本語
    // `mode: 'warn'` は拒否されなければならない — warn モードは決して拒否しないので、warn と付いた
    // 拒否バッチはプロトコル上のごみ。`last*` 項目に不正な形を保持させず、リデューサーの安全網
    // （`unrecognizedKnownEventCount`）で受け止める。
    expect(
      asKnownDaemonEvent({
        v: 1,
        type: 'mcp_child_refused_batch',
        data: {
          refusedServers: [
            { name: 'b', transport: 'stdio', reason: 'budget_exhausted' },
          ],
          budget: 1,
          liveCount: 1,
          reservedCount: 1,
          mode: 'warn',
        },
      }),
    ).toBeUndefined();

    // Unknown transport family rejected (forward-compat: a future
    // daemon emitting a new transport speaks a newer wire than this
    // SDK release).
    // 未知のトランスポート種別は拒否される（前方互換の観点: 新しいトランスポートを送ってくる将来のデーモンは、
    // この SDK リリースより新しいワイヤー形式を話していることになる）。
    // 【補足】artifact_changed とは逆に、ここでは未知の値を「拒否」する方針である点に注意。
    expect(
      asKnownDaemonEvent({
        v: 1,
        type: 'mcp_child_refused_batch',
        data: {
          refusedServers: [
            { name: 'b', transport: 'quic', reason: 'budget_exhausted' },
          ],
          budget: 1,
          liveCount: 1,
          reservedCount: 1,
          mode: 'enforce',
        },
      }),
    ).toBeUndefined();

    // Bad reason rejected — only `'budget_exhausted'` is valid in
    // PR 14b. Future causes extend the literal set.
    // 不正な reason は拒否 — PR 14b で有効なのは `'budget_exhausted'` だけ。将来の原因はリテラル集合を拡張して追加する。
    expect(
      asKnownDaemonEvent({
        v: 1,
        type: 'mcp_child_refused_batch',
        data: {
          refusedServers: [
            { name: 'b', transport: 'stdio', reason: 'something_else' },
          ],
          budget: 1,
          liveCount: 1,
          reservedCount: 1,
          mode: 'enforce',
        },
      }),
    ).toBeUndefined();

    // Empty `refusedServers` is structurally valid (the daemon would
    // never emit an empty batch — `emitRefusedBatchIfAny` is gated on
    // `lastRefusedServerNames.length > 0` — but the SDK predicate
    // doesn't enforce that invariant; it's a daemon-side correctness
    // property, not a wire-format requirement). Verify the predicate
    // accepts it so a future daemon contract change doesn't break
    // adapters.
    // 日本語
    // 空の `refusedServers` も構造的には正しい（デーモンは空のバッチを送らない —
    // `emitRefusedBatchIfAny` は `lastRefusedServerNames.length > 0` を条件にしている — が、SDK の判定関数は
    // その不変条件を強制しない。それはデーモン側の正しさの性質であって、ワイヤー形式の要件ではない）。
    // 将来デーモンの契約が変わってもアダプターが壊れないよう、判定関数が受け付けることを確認する。
    expect(
      asKnownDaemonEvent({
        v: 1,
        type: 'mcp_child_refused_batch',
        data: {
          refusedServers: [],
          budget: 1,
          liveCount: 1,
          reservedCount: 1,
          mode: 'enforce',
        },
      }),
    ).toBeDefined();
  });

  // 【補足】拒否バッチを 2 件適用し、件数と最新の内容を記録してもストリームは終了しないことを確認する。
  it('reduces mcp_child_refused_batch into the view state without ending the stream', () => {
    const state = reduceDaemonSessionEvents([
      {
        id: 1,
        v: 1,
        type: 'session_update',
        data: { sessionId: 's-1', phase: 'prompting' },
      },
      {
        id: 2,
        v: 1,
        type: 'mcp_child_refused_batch',
        data: {
          refusedServers: [
            { name: 'b', transport: 'stdio', reason: 'budget_exhausted' },
          ],
          budget: 1,
          liveCount: 1,
          reservedCount: 1,
          mode: 'enforce',
        },
      },
      // Length-1 batch from `readResource` lazy-spawn refusal
      // arrives next.
      // 次に、`readResource` の遅延起動（lazy-spawn）が拒否されたことによる長さ 1 のバッチが届く。
      {
        id: 3,
        v: 1,
        type: 'mcp_child_refused_batch',
        data: {
          refusedServers: [
            { name: 'c', transport: 'http', reason: 'budget_exhausted' },
          ],
          budget: 1,
          liveCount: 1,
          reservedCount: 1,
          mode: 'enforce',
        },
      },
    ]);

    expect(state.mcpChildRefusedBatchCount).toBe(2);
    expect(state.lastMcpChildRefusedBatch).toEqual({
      refusedServers: [
        { name: 'c', transport: 'http', reason: 'budget_exhausted' },
      ],
      budget: 1,
      liveCount: 1,
      reservedCount: 1,
      mode: 'enforce',
    });
    expect(state.alive).toBe(true);
    expect(state.terminalEvent).toBeUndefined();
    expect(state.lastEventId).toBe(3);
  });

  it('rejected MCP guardrail payloads route through unrecognizedKnownEventCount', () => {
    // The reducer's safety net for "type matches a known type but
    // schema fails": increments `unrecognizedKnownEventCount` and
    // captures the raw event in `lastUnrecognizedKnownEvent`. Mirrors
    // the slow_client_warning sibling pattern.
    // 日本語
    // 「type は既知だがスキーマ検証に失敗した」ときのリデューサーの安全網: `unrecognizedKnownEventCount` を
    // 増やし、生のイベントを `lastUnrecognizedKnownEvent` に保存する。slow_client_warning の兄弟パターンと同じ。
    // 【補足】`reduceDaemonSessionEvents([])` は空のイベント列を畳み込むので、初期状態を作るのと同じ。
    const state = reduceDaemonSessionEvent(reduceDaemonSessionEvents([]), {
      id: 1,
      v: 1,
      type: 'mcp_child_refused_batch',
      data: {
        // `mode: 'warn'` is invalid (warn never refuses) — predicate
        // rejects, reducer routes through the unrecognized branch.
        // `mode: 'warn'` は不正（warn は拒否しない）— 判定関数が拒否し、リデューサーは未認識の分岐に回す。
        refusedServers: [
          { name: 'b', transport: 'stdio', reason: 'budget_exhausted' },
        ],
        budget: 1,
        liveCount: 1,
        reservedCount: 1,
        mode: 'warn',
      },
    });
    expect(state.unrecognizedKnownEventCount).toBe(1);
    expect(state.lastUnrecognizedKnownEvent?.type).toBe(
      'mcp_child_refused_batch',
    );
    // Refused-batch counter NOT incremented — the malformed payload
    // didn't reach the typed reducer arm.
    // 拒否バッチの件数は増えない — 不正なペイロードは型付きのリデューサー分岐まで到達していない。
    expect(state.mcpChildRefusedBatchCount).toBe(0);
    expect(state.lastMcpChildRefusedBatch).toBeUndefined();
  });
  // 【補足】memory_changed: メモリファイル（QWEN.md など）への書き込みを知らせるイベント。
  // scope は決まった値のユニオン（'workspace' / 'global' など）で、それ以外や必須項目の欠落は拒否する。
  it('narrows memory_changed events and rejects malformed payloads', () => {
    const valid: DaemonEvent = {
      id: 7,
      v: 1,
      type: 'memory_changed',
      data: {
        scope: 'workspace',
        filePath: '/work/QWEN.md',
        mode: 'append',
        bytesWritten: 42,
      },
      originatorClientId: 'client-mem',
    };
    const known = asKnownDaemonEvent(valid);
    expect(known?.type).toBe('memory_changed');
    expect(isDaemonEventType(valid, 'memory_changed')).toBe(true);

    // Malformed: scope outside the union → not narrowable.
    // 不正: scope がユニオン型の範囲外 → 絞り込めない。
    const bad: DaemonEvent = {
      id: 8,
      v: 1,
      type: 'memory_changed',
      data: {
        scope: 'remote',
        filePath: '/work/QWEN.md',
        mode: 'append',
        bytesWritten: 1,
      },
    };
    expect(asKnownDaemonEvent(bad)).toBeUndefined();

    // Missing required field (bytesWritten).
    // 必須項目（bytesWritten）の欠落。
    const missing: DaemonEvent = {
      id: 9,
      v: 1,
      type: 'memory_changed',
      data: {
        scope: 'workspace',
        filePath: '/work/QWEN.md',
        mode: 'append',
      },
    };
    expect(asKnownDaemonEvent(missing)).toBeUndefined();
  });

  // 【補足】scope: 'managed' 形式の memory_changed。裏で動く「覚えておく（remember）」タスクが
  // メモリを更新したことを知らせる。この形では taskId と touchedScopes（変更された範囲の配列）が必須。
  it('narrows managed memory_changed events from hidden remember tasks', () => {
    const valid: DaemonEvent = {
      id: 10,
      v: 1,
      type: 'memory_changed',
      data: {
        scope: 'managed',
        source: 'workspace_memory_remember',
        taskId: 'remember-123',
        touchedScopes: ['project', 'user'],
      },
    };

    const known = asKnownDaemonEvent(valid);
    expect(known?.type).toBe('memory_changed');
    expect(isDaemonEventType(valid, 'memory_changed')).toBe(true);

    const missingTask: DaemonEvent = {
      id: 11,
      v: 1,
      type: 'memory_changed',
      data: {
        scope: 'managed',
        source: 'workspace_memory_remember',
        touchedScopes: ['project'],
      },
    };
    expect(asKnownDaemonEvent(missingTask)).toBeUndefined();

    const badTouchedScope: DaemonEvent = {
      id: 12,
      v: 1,
      type: 'memory_changed',
      data: {
        scope: 'managed',
        source: 'workspace_memory_remember',
        taskId: 'remember-123',
        touchedScopes: ['bad'],
      },
    };
    expect(asKnownDaemonEvent(badTouchedScope)).toBeUndefined();
  });

  // 【補足】agent_changed: サブエージェント定義の作成・更新などを知らせるイベント。
  // change と level がユニオン型の範囲外なら拒否する。
  it('narrows agent_changed events and rejects malformed payloads', () => {
    const valid: DaemonEvent = {
      id: 10,
      v: 1,
      type: 'agent_changed',
      data: { change: 'created', name: 'reviewer', level: 'project' },
    };
    expect(asKnownDaemonEvent(valid)?.type).toBe('agent_changed');

    // change outside union.
    // change がユニオン型の範囲外。
    const bad: DaemonEvent = {
      id: 11,
      v: 1,
      type: 'agent_changed',
      data: { change: 'mutated', name: 'x', level: 'project' },
    };
    expect(asKnownDaemonEvent(bad)).toBeUndefined();

    // level outside union.
    // level がユニオン型の範囲外。
    const badLevel: DaemonEvent = {
      id: 12,
      v: 1,
      type: 'agent_changed',
      data: { change: 'created', name: 'x', level: 'builtin' },
    };
    expect(asKnownDaemonEvent(badLevel)).toBeUndefined();
  });

  // 【補足】memory_changed と agent_changed は同じ lastWorkspaceMutation 項目に記録され、
  // lastWorkspaceMutationType でどちらの種類かを見分ける。
  it('reduces memory_changed and agent_changed into lastWorkspaceMutation', () => {
    const state = reduceDaemonSessionEvents([
      {
        id: 1,
        v: 1,
        type: 'memory_changed',
        data: {
          scope: 'workspace',
          filePath: '/work/QWEN.md',
          mode: 'append',
          bytesWritten: 12,
        },
      },
      {
        id: 2,
        v: 1,
        type: 'agent_changed',
        data: { change: 'updated', name: 'reviewer', level: 'project' },
      },
    ]);
    // Latest event wins; type discriminator follows.
    // 最新のイベントが勝ち、種別を表す判別子もそれに従う。
    expect(state.lastWorkspaceMutationType).toBe('agent_changed');
    expect(state.lastWorkspaceMutation).toEqual({
      change: 'updated',
      name: 'reviewer',
      level: 'project',
    });
    // Both events are non-terminal.
    // どちらのイベントも終端ではない。
    expect(state.alive).toBe(true);
    expect(state.terminalEvent).toBeUndefined();
    expect(state.lastEventId).toBe(2);
  });

  // 【補足】agent_changed が続かなければ memory_changed の内容がそのまま残ることを確認する。
  it('preserves memory_changed snapshot when no agent_changed follows', () => {
    const state = reduceDaemonSessionEvent(createDaemonSessionViewState(), {
      id: 5,
      v: 1,
      type: 'memory_changed',
      data: {
        scope: 'global',
        filePath: '/home/.qwen/QWEN.md',
        mode: 'replace',
        bytesWritten: 100,
      },
    });
    expect(state.lastWorkspaceMutationType).toBe('memory_changed');
    expect(state.lastWorkspaceMutation).toEqual({
      scope: 'global',
      filePath: '/home/.qwen/QWEN.md',
      mode: 'replace',
      bytesWritten: 100,
    });
  });
});

// 【補足】認証デバイスフロー（OAuth Device Authorization Grant: 別端末のブラウザでコードを入力して
// ログインする方式）のイベント群のテスト。started → throttled（ポーリング間隔の延長）→
// authorized / failed / cancelled と遷移し、reduceDaemonAuthEvent() がプロバイダーごとの状態に投影する。
// 【補足】閉じ括弧の位置から分かるとおり、後続の 'PR 17 mutation events' 以降の describe も
// すべてこの describe の内側にネストしている（テストの実行・結果には影響しない）。
describe('PR 21 — auth device-flow events', () => {
  // 【補足】5 種類のデバイスフローイベントが、正しい data なら既知イベントとして絞り込めることを確認する。
  // `as const` は配列をリテラル型の読み取り専用タプルにする指定で、`(typeof types)[number]` は
  // その要素のユニオン型（'auth_device_flow_started' | ...）を取り出す書き方。
  it('narrows the 5 device-flow event types', () => {
    const types = [
      'auth_device_flow_started',
      'auth_device_flow_throttled',
      'auth_device_flow_authorized',
      'auth_device_flow_failed',
      'auth_device_flow_cancelled',
    ] as const;
    const datas: Record<(typeof types)[number], unknown> = {
      auth_device_flow_started: {
        deviceFlowId: 'flow-1',
        providerId: 'qwen-oauth',
        expiresAt: 1_700_000_000_000,
      },
      auth_device_flow_throttled: {
        deviceFlowId: 'flow-1',
        intervalMs: 10_000,
      },
      auth_device_flow_authorized: {
        deviceFlowId: 'flow-1',
        providerId: 'qwen-oauth',
        expiresAt: 1_700_000_900_000,
        accountAlias: 'user-A',
      },
      auth_device_flow_failed: {
        deviceFlowId: 'flow-1',
        errorKind: 'access_denied',
      },
      auth_device_flow_cancelled: {
        deviceFlowId: 'flow-1',
      },
    };
    for (const [i, type] of types.entries()) {
      const event: DaemonEvent = {
        id: i + 1,
        v: 1,
        type,
        data: datas[type],
      };
      expect(isDaemonEventType(event, type)).toBe(true);
      expect(asKnownDaemonEvent(event)?.type).toBe(type);
    }
  });

  // 【補足】型ガードによる不正データの拒否と、errorKind の前方互換（未知の値は受け付ける）を確認する。
  it('rejects malformed device-flow data via type guards', () => {
    expect(
      asKnownDaemonEvent({
        id: 1,
        v: 1,
        type: 'auth_device_flow_started',
        data: {
          deviceFlowId: 'x',
          providerId: 'qwen-oauth' /* missing expiresAt（欠落） */,
        },
      }),
    ).toBeUndefined();
    // PR #4255 fold-in 2 (C2): unknown errorKind is no longer a
    // narrowing failure — the open `(string & {})` arm of the
    // DaemonAuthDeviceFlowErrorKind union accepts ANY non-empty
    // string so a daemon adding a new kind isn't silently dropped.
    // The data IS valid; consumers branching on the known literals
    // still narrow exhaustively, with unknown kinds falling into the
    // string fallback arm.
    // 日本語
    // PR #4255 の取り込み 2（C2）: 未知の errorKind はもはや絞り込みの失敗にはならない —
    // DaemonAuthDeviceFlowErrorKind ユニオンの開いた `(string & {})` の枝が空でない任意の文字列を受け付けるので、
    // デーモンが新しい種類を追加しても黙って捨てられない。data 自体は正しい。既知のリテラルで分岐する
    // 利用者は引き続き網羅的に絞り込め、未知の種類は文字列のフォールバックの枝に入る。
    // 【補足】`'a' | 'b' | (string & {})` は「既知の候補を IDE で補完させつつ、任意の文字列も許す」TypeScript の定番の書き方。
    const futureKind = asKnownDaemonEvent({
      id: 2,
      v: 1,
      type: 'auth_device_flow_failed',
      data: { deviceFlowId: 'x', errorKind: 'rate_limited' },
    });
    expect(futureKind).toBeDefined();
    expect(futureKind?.type).toBe('auth_device_flow_failed');
    // Empty string still rejected (truly malformed).
    // 空文字は引き続き拒否される（本当に不正な値なので）。
    expect(
      asKnownDaemonEvent({
        id: 3,
        v: 1,
        type: 'auth_device_flow_failed',
        data: { deviceFlowId: 'x', errorKind: '' },
      }),
    ).toBeUndefined();
  });

  // 【補足】started → throttled → authorized を順に適用すると、プロバイダー 'qwen-oauth' の状態に
  // 最終ステータス、ポーリング間隔、有効期限、アカウント表示名がまとめて記録されることを確認する。
  it('reduceDaemonAuthEvent: started → throttled → authorized projects per-provider state', () => {
    const events: DaemonEvent[] = [
      {
        id: 1,
        v: 1,
        type: 'auth_device_flow_started',
        data: {
          deviceFlowId: 'flow-A',
          providerId: 'qwen-oauth',
          expiresAt: 1_700_000_900_000,
        },
      },
      {
        id: 2,
        v: 1,
        type: 'auth_device_flow_throttled',
        data: { deviceFlowId: 'flow-A', intervalMs: 10_000 },
      },
      {
        id: 3,
        v: 1,
        type: 'auth_device_flow_authorized',
        data: {
          deviceFlowId: 'flow-A',
          providerId: 'qwen-oauth',
          expiresAt: 1_700_000_999_000,
          accountAlias: 'user-A',
        },
      },
    ];
    const state = reduceDaemonAuthEvents(events);
    const flow = state.flows['qwen-oauth'];
    expect(flow).toBeDefined();
    expect(flow?.status).toBe('authorized');
    expect(flow?.intervalMs).toBe(10_000);
    expect(flow?.authorizedExpiresAt).toBe(1_700_000_999_000);
    expect(flow?.accountAlias).toBe('user-A');
  });

  it('reduceDaemonAuthEvent: failed event always projects status:error + errorKind (aligned with daemon)', () => {
    // Issue #4175 PR 21 fold-in 0 P1-10: SDK reducer now mirrors the
    // daemon's status machine — every `failed` event resolves to
    // `status: 'error'`, regardless of `errorKind`. The error nature
    // (expired vs denied vs persist failure) lives in `errorKind`,
    // not `status`. Earlier drafts collapsed `expired_token` to
    // `status: 'expired'`, diverging from the daemon's GET response.
    // 日本語
    // Issue #4175 PR 21 の取り込み 0 P1-10: SDK のリデューサーは今ではデーモンの状態機械と同じ動きをする —
    // `failed` イベントは `errorKind` に関係なくすべて `status: 'error'` になる。エラーの性質
    // （期限切れ・拒否・保存失敗）は `status` ではなく `errorKind` で表す。以前の草案は `expired_token` を
    // `status: 'expired'` にまとめており、デーモンの GET 応答と食い違っていた。
    const expired = reduceDaemonAuthEvent(
      reduceDaemonAuthEvent(createDaemonAuthState(), {
        id: 1,
        v: 1,
        type: 'auth_device_flow_started',
        data: {
          deviceFlowId: 'flow-X',
          providerId: 'qwen-oauth',
          expiresAt: 0,
        },
      }),
      {
        id: 2,
        v: 1,
        type: 'auth_device_flow_failed',
        data: { deviceFlowId: 'flow-X', errorKind: 'expired_token' },
      },
    );
    expect(expired.flows['qwen-oauth']?.status).toBe('error');
    expect(expired.flows['qwen-oauth']?.errorKind).toBe('expired_token');

    const denied = reduceDaemonAuthEvent(
      reduceDaemonAuthEvent(createDaemonAuthState(), {
        id: 3,
        v: 1,
        type: 'auth_device_flow_started',
        data: {
          deviceFlowId: 'flow-Y',
          providerId: 'qwen-oauth',
          expiresAt: 0,
        },
      }),
      {
        id: 4,
        v: 1,
        type: 'auth_device_flow_failed',
        data: { deviceFlowId: 'flow-Y', errorKind: 'access_denied' },
      },
    );
    expect(denied.flows['qwen-oauth']?.status).toBe('error');
    expect(denied.flows['qwen-oauth']?.errorKind).toBe('access_denied');

    // P1-10 cousin: new `persist_failed` errorKind also lands as
    // `status: 'error'`, with the kind preserved.
    // P1-10 の類似ケース: 新しい `persist_failed` の errorKind も `status: 'error'` になり、種類は保持される。
    const persistFailed = reduceDaemonAuthEvent(
      reduceDaemonAuthEvent(createDaemonAuthState(), {
        id: 5,
        v: 1,
        type: 'auth_device_flow_started',
        data: {
          deviceFlowId: 'flow-Z',
          providerId: 'qwen-oauth',
          expiresAt: 0,
        },
      }),
      {
        id: 6,
        v: 1,
        type: 'auth_device_flow_failed',
        data: { deviceFlowId: 'flow-Z', errorKind: 'persist_failed' },
      },
    );
    expect(persistFailed.flows['qwen-oauth']?.status).toBe('error');
    expect(persistFailed.flows['qwen-oauth']?.errorKind).toBe('persist_failed');
  });

  // 【補足】現在のフロー（flow-A）と deviceFlowId が一致しないイベントは古いものとして無視し、
  // 状態は 'pending'（started 直後）のまま変わらないことを確認する。
  it('reduceDaemonAuthEvent ignores stale events that do not match the current flow', () => {
    const seeded = reduceDaemonAuthEvent(createDaemonAuthState(), {
      id: 1,
      v: 1,
      type: 'auth_device_flow_started',
      data: {
        deviceFlowId: 'flow-A',
        providerId: 'qwen-oauth',
        expiresAt: 100,
      },
    });
    const stale = reduceDaemonAuthEvent(seeded, {
      id: 2,
      v: 1,
      type: 'auth_device_flow_authorized',
      data: {
        deviceFlowId: 'flow-OTHER',
        providerId: 'qwen-oauth',
        expiresAt: 200,
      },
    });
    expect(stale.flows['qwen-oauth']?.status).toBe('pending');
  });

  it('reduceDaemonAuthEvent rejects out-of-order frames (fold-in 8 #2 monotonicity)', () => {
    // Live: started(id=5) → authorized(id=10). Replay then injects a
    // stale `failed` (id=7) for the same flow — without monotonicity
    // it would overwrite `authorized` back to `error`/`upstream_error`.
    // 日本語
    // 実際の流れ: started(id=5) → authorized(id=10)。その後、再生（replay）で同じフローの古い `failed`(id=7)
    // が差し込まれる — 単調性の判定が無いと `authorized` が `error`/`upstream_error` に上書きされてしまう。
    // 【補足】SSE の再接続時は Last-Event-ID 以降のイベントが再送されるため、順序の入れ替わりが実際に起こり得る。
    let state = reduceDaemonAuthEvent(createDaemonAuthState(), {
      id: 5,
      v: 1,
      type: 'auth_device_flow_started',
      data: {
        deviceFlowId: 'flow-A',
        providerId: 'qwen-oauth',
        expiresAt: 1_700_000_900_000,
      },
    });
    state = reduceDaemonAuthEvent(state, {
      id: 10,
      v: 1,
      type: 'auth_device_flow_authorized',
      data: {
        deviceFlowId: 'flow-A',
        providerId: 'qwen-oauth',
        expiresAt: 1_700_001_000_000,
      },
    });
    expect(state.flows['qwen-oauth']?.status).toBe('authorized');
    expect(state.flows['qwen-oauth']?.lastSeenEventId).toBe(10);

    const replayedStale = reduceDaemonAuthEvent(state, {
      id: 7, // stale: less than the current lastSeenEventId (10) （古い: 現在の lastSeenEventId より小さい）
      v: 1,
      type: 'auth_device_flow_failed',
      data: {
        deviceFlowId: 'flow-A',
        errorKind: 'upstream_error',
      },
    });
    // Stale frame must NOT overwrite the authorized terminal.
    // 古いフレームは認証済みの終端状態を上書きしてはならない。
    expect(replayedStale.flows['qwen-oauth']?.status).toBe('authorized');
    expect(replayedStale.flows['qwen-oauth']?.lastSeenEventId).toBe(10);
    expect(replayedStale.flows['qwen-oauth']?.errorKind).toBeUndefined();

    // A fresh `started` (id=4 < 10) for a NEW flow under the same
    // providerId is also rejected as stale — the SDK has already
    // observed the newer flow's authorized state and the lower-id
    // started must be a replay of an old flow that gave way.
    // 日本語
    // 同じ providerId の新しいフローに対する `started`（id=4 < 10）も古いものとして拒否される —
    // SDK は既により新しいフローの authorized 状態を観測しているので、より小さい id の started は、
    // 置き換えられた古いフローの再生に違いない。
    const replayedStartedStale = reduceDaemonAuthEvent(state, {
      id: 4,
      v: 1,
      type: 'auth_device_flow_started',
      data: {
        deviceFlowId: 'flow-OLD',
        providerId: 'qwen-oauth',
        expiresAt: 1_700_000_500_000,
      },
    });
    expect(replayedStartedStale.flows['qwen-oauth']?.deviceFlowId).toBe(
      'flow-A',
    );
    expect(replayedStartedStale.flows['qwen-oauth']?.status).toBe('authorized');
  });

  // 【補足】id の無い合成フレームは単調性の判定（ゲート）の対象外として通すことを確認する。
  it('reduceDaemonAuthEvent passes synthetic frames (no envelope id) through the gate', () => {
    // Synthetic frames originate inside SDK reducer machinery and
    // aren't subject to replay ordering — gate must let them
    // through even when state's lastSeenEventId is set.
    // 日本語
    // 合成フレームは SDK のリデューサー内部の仕組みから生まれ、再生の順序の影響を受けない —
    // 状態に lastSeenEventId が設定済みでも、ゲートはそれを通さなければならない。
    let state = reduceDaemonAuthEvent(createDaemonAuthState(), {
      id: 5,
      v: 1,
      type: 'auth_device_flow_started',
      data: {
        deviceFlowId: 'flow-A',
        providerId: 'qwen-oauth',
        expiresAt: 1_700_000_900_000,
      },
    });
    state = reduceDaemonAuthEvent(state, {
      // No `id`: synthetic / fallback path.
      // `id` なし: 合成 / フォールバックの経路。
      v: 1,
      type: 'auth_device_flow_cancelled',
      data: { deviceFlowId: 'flow-A' },
    });
    expect(state.flows['qwen-oauth']?.status).toBe('cancelled');
  });

  // 【補足】認証イベントはワークスペース単位なので、セッション用リデューサーでは何もしない（no-op）。
  // アダプターは 1 本のイベントストリームを両方のリデューサーに流す前提なので、互いに干渉しないことが重要。
  it('reduceDaemonSessionEvent no-ops on auth events (workspace-scoped)', () => {
    const initial = createDaemonSessionViewState();
    const next = reduceDaemonSessionEvent(initial, {
      id: 1,
      v: 1,
      type: 'auth_device_flow_started',
      data: {
        deviceFlowId: 'flow-A',
        providerId: 'qwen-oauth',
        expiresAt: 1_700_000_900_000,
      },
    });
    // Only `lastEventId` advanced; everything else is the seeded zero state.
    // 進むのは `lastEventId` だけで、それ以外は初期のゼロ状態のまま。
    expect(next.lastEventId).toBe(1);
    expect(next.alive).toBe(true);
    expect(next.terminalEvent).toBeUndefined();
    expect(next.unrecognizedKnownEventCount).toBe(0);
  });

  // #4282 fold-in 3 (gpt-5.5 C8): reducer + parser coverage for the 5
  // PR 17 mutation events. Covers happy-path counter + last-snapshot
  // accumulation, malformed-payload rejection (must round-trip through
  // `asKnownDaemonEvent → undefined` and increment
  // `unrecognizedKnownEventCount` rather than the event-specific
  // counter), and the envelope-level `originatorClientId` merge.
  // 日本語
  // #4282 の取り込み 3（gpt-5.5 C8）: PR 17 で追加された 5 つの変更系イベントについて、リデューサーと
  // パーサーのテストを網羅する。対象は、正常系での件数 + 最新スナップショットの蓄積、不正ペイロードの拒否
  // （`asKnownDaemonEvent → undefined` を経由し、イベント固有の件数ではなく `unrecognizedKnownEventCount` を
  // 増やすこと）、そしてエンベロープ（イベント外枠）の `originatorClientId` の合成（merge）。
  // 【補足】originatorClientId は「どのクライアントの操作で起きた変更か」を示す。自分の操作の反映を
  // UI で二重に表示しないなどの判断に使う。
  describe('PR 17 mutation events', () => {
    // 【補足】Plan モード中の「計画実行時の権限モード」（planExecutionMode）の保持と解除を検証する。
    // 1. approval_mode_changed（plan → plan、planExecutionMode 付き）で値が記録される
    // 2. 再接続を想定した session_snapshot で値が上書きされる
    // 3. plan 以外（default）へ切り替わると planExecutionMode は undefined に消える
    // `[...].entries()` は [インデックス, 値] の組を返すので、id とモードを同時に取り出している。
    it('keeps Plan execution permission through events and reconnect, then clears it on exit', () => {
      let state = createDaemonSessionViewState();
      for (const [id, mode] of ['yolo', 'auto-edit'].entries()) {
        state = reduceDaemonSessionEvent(state, {
          id: id + 1,
          v: 1,
          type: 'approval_mode_changed',
          data: {
            sessionId: 'sess-1',
            previous: 'plan',
            next: 'plan',
            planExecutionMode: mode,
            persisted: false,
          },
        });
        expect(state.approvalMode).toBe('plan');
        expect(state.planExecutionMode).toBe(mode);
      }
      state = reduceDaemonSessionEvent(state, {
        id: 3,
        v: 1,
        type: 'session_snapshot',
        data: {
          sessionId: 'sess-1',
          currentModelId: null,
          currentApprovalMode: 'plan',
          planExecutionMode: 'default',
        },
      });
      expect(state.planExecutionMode).toBe('default');
      state = reduceDaemonSessionEvent(state, {
        id: 4,
        v: 1,
        type: 'approval_mode_changed',
        data: {
          sessionId: 'sess-1',
          previous: 'plan',
          next: 'default',
          persisted: false,
        },
      });
      expect(state.approvalMode).toBe('default');
      expect(state.planExecutionMode).toBeUndefined();
    });

    // 【補足】`it.each([...])` は同じテストを引数を変えて繰り返すパラメータ化テスト（JUnit の @ParameterizedTest 相当）。
    // %s にはテスト名として各要素が埋め込まれる。planExecutionMode が文字列でない（true）なら両イベントとも拒否する。
    it.each(['approval_mode_changed', 'session_snapshot'])(
      'rejects malformed Plan execution permission in %s',
      (type) => {
        expect(
          asKnownDaemonEvent({
            id: 1,
            v: 1,
            type,
            data: {
              sessionId: 'sess-1',
              previous: 'default',
              next: 'plan',
              persisted: false,
              currentModelId: null,
              currentApprovalMode: 'plan',
              planExecutionMode: true,
            },
          }),
        ).toBeUndefined();
      },
    );

    // 【補足】承認モード変更イベントで件数・現在のモード・最新の変更内容が記録され、エンベロープの
    // originatorClientId が変更内容に合成されることを確認する。
    it('approval_mode_changed: increments counter, copies envelope originator', () => {
      const next = reduceDaemonSessionEvent(createDaemonSessionViewState(), {
        id: 5,
        v: 1,
        type: 'approval_mode_changed',
        originatorClientId: 'client-A',
        data: {
          sessionId: 'sess-1',
          previous: 'default',
          next: 'yolo',
          persisted: true,
        },
      });
      expect(next.approvalModeChangedCount).toBe(1);
      expect(next.approvalMode).toBe('yolo');
      expect(next.lastApprovalModeChange?.next).toBe('yolo');
      expect(next.lastApprovalModeChange?.persisted).toBe(true);
      // Envelope `originatorClientId` was merged onto the snapshot.
      // エンベロープの `originatorClientId` がスナップショットに合成された。
      expect(next.lastApprovalModeChange?.originatorClientId).toBe('client-A');
    });

    // 【補足】不正なペイロードはイベント固有の件数ではなく unrecognizedKnownEventCount に数えられる。
    it('approval_mode_changed: malformed payload routes to unrecognized counter', () => {
      const malformed: DaemonEvent = {
        id: 6,
        v: 1,
        type: 'approval_mode_changed',
        // Missing `next`, `persisted` — fails `isApprovalModeChangedData`.
        // `next` と `persisted` が欠落 — `isApprovalModeChangedData` の検証に失敗する。
        data: { sessionId: 'sess-1', previous: 'default' },
      };
      expect(asKnownDaemonEvent(malformed)).toBeUndefined();
      const next = reduceDaemonSessionEvent(
        createDaemonSessionViewState(),
        malformed,
      );
      expect(next.unrecognizedKnownEventCount).toBe(1);
      expect(next.approvalModeChangedCount).toBe(0);
      expect(next.approvalMode).toBeUndefined();
    });

    // 【補足】ツールの有効/無効切り替え（tool_toggled）で件数と最新の内容、操作元クライアントが記録される。
    it('tool_toggled: increments counter, stores last snapshot with envelope originator', () => {
      const next = reduceDaemonSessionEvent(createDaemonSessionViewState(), {
        id: 7,
        v: 1,
        type: 'tool_toggled',
        originatorClientId: 'client-B',
        data: { toolName: 'run_shell_command', enabled: false },
      });
      expect(next.toolToggleCount).toBe(1);
      expect(next.lastToolToggle?.toolName).toBe('run_shell_command');
      expect(next.lastToolToggle?.enabled).toBe(false);
      expect(next.lastToolToggle?.originatorClientId).toBe('client-B');
    });

    // 【補足】ワークスペース初期化（QWEN.md の作成など）の action は 'noop' / 'created' / 'overwrote' のいずれか。
    // 受け付けるたびに件数が増え、未知の action は拒否される。
    it('workspace_initialized: accepts noop / created / overwrote actions', () => {
      const initial = createDaemonSessionViewState();
      const afterCreate = reduceDaemonSessionEvent(initial, {
        id: 8,
        v: 1,
        type: 'workspace_initialized',
        data: { path: '/work/QWEN.md', action: 'created' },
      });
      expect(afterCreate.workspaceInitCount).toBe(1);
      expect(afterCreate.lastWorkspaceInit?.action).toBe('created');
      const afterNoop = reduceDaemonSessionEvent(afterCreate, {
        id: 9,
        v: 1,
        type: 'workspace_initialized',
        data: { path: '/work/QWEN.md', action: 'noop' },
      });
      expect(afterNoop.workspaceInitCount).toBe(2);
      expect(afterNoop.lastWorkspaceInit?.action).toBe('noop');
      // Bogus action literal is rejected by the parser.
      // でたらめな action のリテラルはパーサーが拒否する。
      const malformed: DaemonEvent = {
        id: 10,
        v: 1,
        type: 'workspace_initialized',
        data: { path: '/work/QWEN.md', action: 'replaced' },
      };
      expect(asKnownDaemonEvent(malformed)).toBeUndefined();
    });

    // 【補足】GitHub 連携セットアップ完了イベント。ワークフローファイルの書き込み結果と、
    // .gitignore 更新失敗の警告を含む形を受け付け、必須項目が欠けた形は拒否する。
    it('github_setup_completed: accepts workflow summary and gitignore warning', () => {
      const known = asKnownDaemonEvent({
        id: 11,
        v: 1,
        type: 'github_setup_completed',
        data: {
          releaseTag: 'v1.2.3',
          readmeUrl:
            'https://github.com/QwenLM/qwen-code-action/blob/v1.2.3/README.md#quick-start',
          workflows: [
            {
              path: '.github/workflows/qwen-dispatch.yml',
              status: 'written',
              sizeBytes: 12,
            },
          ],
          gitignore: { path: '.gitignore', status: 'failed' },
          warnings: ['Could not update .gitignore'],
        },
      });

      expect(known?.type).toBe('github_setup_completed');
      expect(
        (known?.data as DaemonGithubSetupCompletedData).gitignore.status,
      ).toBe('failed');
      expect(
        asKnownDaemonEvent({
          id: 12,
          v: 1,
          type: 'github_setup_completed',
          data: { releaseTag: 'v1.2.3' },
        }),
      ).toBeUndefined();
    });

    // 【補足】MCP サーバー再起動の成功イベントで、成功件数だけが増え（拒否件数は 0 のまま）、
    // 最新の内容に操作元クライアントが合成されることを確認する。
    it('mcp_server_restarted: counter + last snapshot + envelope originator merge', () => {
      const next = reduceDaemonSessionEvent(createDaemonSessionViewState(), {
        id: 11,
        v: 1,
        type: 'mcp_server_restarted',
        originatorClientId: 'client-C',
        data: { serverName: 'docs', durationMs: 1234 },
      });
      expect(next.mcpRestartCount).toBe(1);
      expect(next.mcpRestartRefusedCount).toBe(0);
      expect(next.lastMcpRestart?.serverName).toBe('docs');
      expect(next.lastMcpRestart?.durationMs).toBe(1234);
      expect(next.lastMcpRestart?.originatorClientId).toBe('client-C');
    });

    // 【補足】MCP サーバー再起動が拒否された理由（実行中、無効化、予算超過、要認証、再起動失敗）を
    // すべて受け付け、拒否件数だけに数えることを確認する。未知の reason は拒否する。
    it('mcp_server_restart_refused: routes to refused counter only, all reasons accepted', () => {
      const initial = createDaemonSessionViewState();
      const reasons: Array<
        | 'in_flight'
        | 'disabled'
        | 'budget_would_exceed'
        | 'authentication_required'
        // F2 (#4175 commit 5): pool-mode hard restart failure carried
        // alongside the soft-skip reasons. The reducer treats it like
        // any other refusal — count + remember last — without a
        // dedicated counter, since the bridge fan-out emits one event
        // per failed pool entry and aggregating into the refused
        // counter is the operator-meaningful signal ("this many
        // restart attempts didn't take effect").
        // 日本語
        // F2（#4175 コミット 5）: プールモード（MCP サーバーを共有プールで動かす方式）での強制再起動の失敗も、
        // ソフトなスキップ理由と並べて扱う。リデューサーは他の拒否と同じく「件数を数え、最新を覚える」だけで
        // 専用の件数は持たない。ブリッジは失敗したプールのエントリごとに 1 件イベントを送るので、拒否件数に
        // 集約するのが運用者にとって意味のある指標（「これだけの再起動が効かなかった」）になるからだ。
        | 'restart_failed'
      > = [
        'in_flight',
        'disabled',
        'budget_would_exceed',
        'authentication_required',
        'restart_failed',
      ];
      let state = initial;
      for (const [i, reason] of reasons.entries()) {
        state = reduceDaemonSessionEvent(state, {
          id: 12 + i,
          v: 1,
          type: 'mcp_server_restart_refused',
          data: { serverName: 'docs', reason },
        });
      }
      expect(state.mcpRestartRefusedCount).toBe(5);
      expect(state.mcpRestartCount).toBe(0);
      expect(state.lastMcpRestartRefused?.reason).toBe('restart_failed');
      // Bogus reason literal is rejected by the parser.
      // でたらめな reason のリテラルはパーサーが拒否する。
      const malformed: DaemonEvent = {
        id: 99,
        v: 1,
        type: 'mcp_server_restart_refused',
        data: { serverName: 'docs', reason: 'made_up_reason' },
      };
      expect(asKnownDaemonEvent(malformed)).toBeUndefined();
    });

    // 【補足】mergeOriginator（originatorClientId の合成処理）の優先順位: data 側に値があればそれを優先し、
    // エンベロープ側の値で上書きしない。
    it('mergeOriginator: prefers data-level originator over envelope when both present', () => {
      // The daemon does not currently populate `data.originatorClientId`,
      // but the field is declared on the Data interfaces. If a future
      // daemon version sets it directly, we must not clobber it with
      // the envelope value.
      // 日本語
      // デーモンは今のところ `data.originatorClientId` を設定しないが、この項目は Data インターフェースに宣言されている。
      // 将来のデーモンが直接設定するようになったら、エンベロープの値でそれを潰してはならない。
      const next = reduceDaemonSessionEvent(createDaemonSessionViewState(), {
        id: 50,
        v: 1,
        type: 'tool_toggled',
        originatorClientId: 'envelope-client',
        data: {
          toolName: 'Bash',
          enabled: true,
          originatorClientId: 'data-client',
        },
      });
      expect(next.lastToolToggle?.originatorClientId).toBe('data-client');
    });
  });

  // F3 Commit 7 — multi-client permission coordination event reducer
  // tests. Covers permission_partial_vote / permission_forbidden plus
  // the side-effect that resolved/already_resolved events clear
  // `permissionVoteProgress` for the matching requestId.
  // 日本語
  // F3 コミット 7 — 複数クライアントでの権限調整イベントのリデューサーのテスト。permission_partial_vote /
  // permission_forbidden と、resolved / already_resolved イベントが対応する requestId の
  // `permissionVoteProgress` を消すという副作用を対象とする。
  // 【補足】複数のクライアントが同じセッションに接続しているとき、権限要求（ツール実行の許可など）は
  // 定足数（quorum）の投票で決まる。partial_vote は途中経過、forbidden は投票権のないクライアントからの
  // 投票が拒否されたことを表す。
  describe('F3 permission coordination events', () => {
    // 【補足】部分投票（partial_vote: 定足数に達するまでの途中経過）と投票拒否（forbidden）の正しい形が
    // 既知イベントとして絞り込めることを確認する。
    it('narrows permission_partial_vote and permission_forbidden via asKnownDaemonEvent', () => {
      const partial = asKnownDaemonEvent({
        id: 1,
        v: 1,
        type: 'permission_partial_vote',
        data: {
          requestId: 'req-1',
          sessionId: 'sess-1',
          votesReceived: 1,
          votesNeeded: 1,
          quorum: 2,
          optionTallies: { proceed_once: 1 },
        },
      });
      expect(partial?.type).toBe('permission_partial_vote');

      const forbidden = asKnownDaemonEvent({
        id: 2,
        v: 1,
        type: 'permission_forbidden',
        data: {
          requestId: 'req-1',
          sessionId: 'sess-1',
          clientId: 'client_B',
          reason: 'designated_mismatch',
        },
        originatorClientId: 'client_A',
      });
      expect(forbidden?.type).toBe('permission_forbidden');
    });

    // 【補足】選択肢ごとの得票数（optionTallies）が負の値なら不正として拒否する。
    it('rejects malformed permission_partial_vote (negative tally)', () => {
      expect(
        asKnownDaemonEvent({
          id: 3,
          v: 1,
          type: 'permission_partial_vote',
          data: {
            requestId: 'req-1',
            sessionId: 'sess-1',
            votesReceived: 1,
            votesNeeded: 1,
            quorum: 2,
            optionTallies: { proceed_once: -1 },
          },
        }),
      ).toBeUndefined();
    });

    // 【補足】投票拒否の理由（reason）が未定義の値（'unauthorized'）なら拒否する。
    it('rejects malformed permission_forbidden (unknown reason)', () => {
      expect(
        asKnownDaemonEvent({
          id: 4,
          v: 1,
          type: 'permission_forbidden',
          data: {
            requestId: 'req-1',
            sessionId: 'sess-1',
            reason: 'unauthorized',
          },
        }),
      ).toBeUndefined();
    });

    // 【補足】部分投票の途中経過は requestId をキーに permissionVoteProgress へ蓄積され、
    // 権限要求自体はまだ保留中（pendingPermissions に残る）であることを確認する。
    it('reducer accumulates permission_partial_vote into permissionVoteProgress', () => {
      const state = reduceDaemonSessionEvents([
        {
          id: 1,
          v: 1,
          type: 'permission_request',
          data: {
            requestId: 'req-1',
            sessionId: 'sess-1',
            toolCall: {},
            options: [{ optionId: 'proceed_once' }],
          },
        },
        {
          id: 2,
          v: 1,
          type: 'permission_partial_vote',
          data: {
            requestId: 'req-1',
            sessionId: 'sess-1',
            votesReceived: 1,
            votesNeeded: 1,
            quorum: 2,
            optionTallies: { proceed_once: 1 },
          },
        },
      ]);
      expect(state.permissionVoteProgress['req-1']).toMatchObject({
        votesReceived: 1,
        votesNeeded: 1,
        quorum: 2,
        optionTallies: { proceed_once: 1 },
      });
      expect(Object.keys(state.pendingPermissions)).toEqual(['req-1']);
    });

    // 【補足】permission_resolved（決着）で、保留中の要求と投票の途中経過の両方が消えることを確認する。
    it('reducer clears permissionVoteProgress on permission_resolved', () => {
      const state = reduceDaemonSessionEvents([
        {
          id: 1,
          v: 1,
          type: 'permission_request',
          data: {
            requestId: 'req-1',
            sessionId: 'sess-1',
            toolCall: {},
            options: [{ optionId: 'proceed_once' }],
          },
        },
        {
          id: 2,
          v: 1,
          type: 'permission_partial_vote',
          data: {
            requestId: 'req-1',
            sessionId: 'sess-1',
            votesReceived: 1,
            votesNeeded: 1,
            quorum: 2,
            optionTallies: { proceed_once: 1 },
          },
        },
        {
          id: 3,
          v: 1,
          type: 'permission_resolved',
          data: {
            requestId: 'req-1',
            outcome: { outcome: 'selected', optionId: 'proceed_once' },
          },
        },
      ]);
      expect(state.permissionVoteProgress).toEqual({});
      expect(state.pendingPermissions).toEqual({});
    });

    // 【補足】permission_already_resolved（他で既に決着済み）でも投票の途中経過が消えることを確認する。
    it('reducer clears permissionVoteProgress on permission_already_resolved', () => {
      const state = reduceDaemonSessionEvents([
        {
          id: 1,
          v: 1,
          type: 'permission_request',
          data: {
            requestId: 'req-1',
            sessionId: 'sess-1',
            toolCall: {},
            options: [{ optionId: 'proceed_once' }],
          },
        },
        {
          id: 2,
          v: 1,
          type: 'permission_partial_vote',
          data: {
            requestId: 'req-1',
            sessionId: 'sess-1',
            votesReceived: 1,
            votesNeeded: 1,
            quorum: 2,
            optionTallies: { proceed_once: 1 },
          },
        },
        {
          id: 3,
          v: 1,
          type: 'permission_already_resolved',
          data: {
            requestId: 'req-1',
            sessionId: 'sess-1',
            outcome: { outcome: 'selected', optionId: 'proceed_once' },
          },
        },
      ]);
      expect(state.permissionVoteProgress).toEqual({});
    });

    // Wenshao review #4335 / 3271041465 — SDK reconnects mid-permission
    // and misses `permission_request`, then sees `permission_partial_vote`
    // (stored in permissionVoteProgress). When the matching
    // `permission_resolved` arrives, the early-return path on
    // unmatched requestId must STILL clear the orphan progress
    // entry; otherwise it persists for the lifetime of the session.
    // 日本語
    // Wenshao さんのレビュー #4335 / 3271041465 — SDK が権限要求の途中で再接続して `permission_request` を
    // 取りこぼし、その後 `permission_partial_vote` を受け取る（permissionVoteProgress に保存される）。
    // 対応する `permission_resolved` が届いたとき、requestId が一致しない場合の早期リターン経路でも
    // 孤立した途中経過のエントリを必ず消さなければならない。さもないとセッションが終わるまで残り続ける。
    it('reducer clears orphan permissionVoteProgress on unmatched permission_resolved (reconnect race)', () => {
      const state = reduceDaemonSessionEvents([
        // No permission_request — simulates a client that reconnected
        // after the original prompt was dispatched.
        // permission_request が無い — 元のプロンプトが送られた後に再接続したクライアントを模している。
        {
          id: 1,
          v: 1,
          type: 'permission_partial_vote',
          data: {
            requestId: 'orphan-req',
            sessionId: 'sess-1',
            votesReceived: 1,
            votesNeeded: 1,
            quorum: 2,
            optionTallies: { proceed_once: 1 },
          },
        },
        {
          id: 2,
          v: 1,
          type: 'permission_resolved',
          data: {
            requestId: 'orphan-req',
            outcome: { outcome: 'selected', optionId: 'proceed_once' },
          },
        },
      ]);
      // Pre-fix: permissionVoteProgress['orphan-req'] would still be
      // populated because the resolved-handler early-returned without
      // touching permissionVoteProgress. Post-fix: cleared.
      // 修正前: resolved の処理が permissionVoteProgress に触れずに早期リターンしていたため、
      // permissionVoteProgress['orphan-req'] が残っていた。修正後: 消える。
      expect(state.permissionVoteProgress).toEqual({});
      // The unmatched-resolution counter still bumps; that signal
      // remains valuable for diagnostics.
      // 一致しない解決の件数は引き続き増える。この合図は診断にとって有用なまま。
      expect(state.unmatchedPermissionResolutionCount).toBe(1);
      expect(state.lastUnmatchedPermissionResolutionId).toBe('orphan-req');
    });

    // 【補足】上と同じ再接続の競合（race）を permission_already_resolved で確認する。
    it('reducer clears orphan permissionVoteProgress on unmatched permission_already_resolved (reconnect race)', () => {
      const state = reduceDaemonSessionEvents([
        {
          id: 1,
          v: 1,
          type: 'permission_partial_vote',
          data: {
            requestId: 'orphan-req',
            sessionId: 'sess-1',
            votesReceived: 1,
            votesNeeded: 1,
            quorum: 2,
            optionTallies: { proceed_once: 1 },
          },
        },
        {
          id: 2,
          v: 1,
          type: 'permission_already_resolved',
          data: {
            requestId: 'orphan-req',
            sessionId: 'sess-1',
            outcome: { outcome: 'selected', optionId: 'proceed_once' },
          },
        },
      ]);
      expect(state.permissionVoteProgress).toEqual({});
      expect(state.unmatchedPermissionResolutionCount).toBe(1);
    });

    // 【補足】投票拒否の履歴 forbiddenVotes は最大 32 件のリングバッファ（古いものから捨てる固定長の領域）。
    // 35 件送ると最初の 3 件が押し出され、総数 forbiddenVoteCount は 35 のままであることを確認する。
    it('reducer appends permission_forbidden to bounded forbiddenVotes', () => {
      const events: DaemonEvent[] = [];
      for (let i = 0; i < 35; i++) {
        events.push({
          id: 100 + i,
          v: 1,
          type: 'permission_forbidden',
          data: {
            requestId: `req-${i}`,
            sessionId: 'sess-1',
            clientId: `client_${i}`,
            reason: 'designated_mismatch',
          },
          originatorClientId: 'prompt-originator',
        });
      }
      const state = reduceDaemonSessionEvents(events);
      // Ring is bounded at 32; total count tracks all events.
      // リングの上限は 32 件。総数はすべてのイベントを数える。
      expect(state.forbiddenVotes.length).toBe(32);
      expect(state.forbiddenVoteCount).toBe(35);
      // FIFO eviction — the first 3 entries should have been evicted.
      // FIFO（先入れ先出し）で追い出される — 最初の 3 件が消えているはず。
      // 【補足】`!` は非 null アサーション（「ここは null/undefined ではない」とコンパイラに伝えるだけの記法）。
      expect(state.forbiddenVotes[0]!.requestId).toBe('req-3');
      expect(state.forbiddenVotes[31]!.requestId).toBe('req-34');
    });

    // Wenshao review #4335 / 3272576003 — terminal events
    // (session_died / session_closed / client_evicted / stream_error)
    // must drop forbiddenVotes + forbiddenVoteCount alongside the
    // existing pendingPermissions / permissionVoteProgress reset.
    // Pre-fix the rejection history would persist on a dead session
    // and adapters reading view state would render stale data.
    // 日本語
    // Wenshao さんのレビュー #4335 / 3272576003 — 終端イベント（session_died / session_closed /
    // client_evicted / stream_error）では、既存の pendingPermissions / permissionVoteProgress のリセットと
    // 一緒に forbiddenVotes と forbiddenVoteCount も捨てなければならない。修正前は拒否の履歴が死んだ
    // セッションに残り、表示状態を読むアダプターが古いデータを描画していた。
    // 【補足】it.each に [type, data] の組を 4 つ渡し、各終端イベントで同じ検証を繰り返す。
    // 下の `as any` は type を文字列のまま渡すための型チェック回避（直前の eslint-disable はそのための指定）。
    it.each([
      ['session_died', { sessionId: 'sess-1', reason: 'dead' }],
      [
        'session_closed',
        { sessionId: 'sess-1', reason: 'client_close' as const },
      ],
      [
        'client_evicted',
        { sessionId: 'sess-1', clientId: 'c', reason: 'too-slow' },
      ],
      ['stream_error', { sessionId: 'sess-1', error: 'broken' }],
    ])(
      'reducer clears forbiddenVotes + forbiddenVoteCount on %s (#4335 / 3272576003)',
      (terminalType, terminalData) => {
        const state = reduceDaemonSessionEvents([
          {
            id: 1,
            v: 1,
            type: 'permission_forbidden',
            data: {
              requestId: 'req-1',
              sessionId: 'sess-1',
              clientId: 'rejected',
              reason: 'designated_mismatch',
            },
          },
          {
            id: 2,
            v: 1,
            type: terminalType,
            data: terminalData,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
          } as any,
        ]);
        expect(state.forbiddenVotes).toEqual([]);
        expect(state.forbiddenVoteCount).toBe(0);
        expect(state.alive).toBe(false);
      },
    );

    // Wenshao review #4335 / 3270622311 — the SSE envelope's
    // `originatorClientId` (= prompt originator per F3 N3) must reach
    // view state. Pre-fix, the reducer copied only `event.data` and
    // dropped the prompt-originator attribution, leaving SDK consumers
    // unable to tell which client's prompt was targeted by the
    // partial-vote progress / forbidden vote.
    // 日本語
    // Wenshao さんのレビュー #4335 / 3270622311 — SSE エンベロープの `originatorClientId`
    // （F3 N3 によれば＝プロンプトを送ったクライアント）は表示状態まで届かなければならない。修正前の
    // リデューサーは `event.data` だけをコピーしてプロンプト送信元の情報を落としていたため、SDK 利用者は
    // 部分投票の途中経過や投票拒否が、どのクライアントのプロンプトに対するものかを判別できなかった。
    it('reducer stamps prompt-originator on permission_partial_vote view state (mergeOriginator)', () => {
      const state = reduceDaemonSessionEvents([
        {
          id: 1,
          v: 1,
          type: 'permission_request',
          data: {
            requestId: 'req-1',
            sessionId: 'sess-1',
            toolCall: {},
            options: [{ optionId: 'proceed_once' }],
          },
        },
        {
          id: 2,
          v: 1,
          type: 'permission_partial_vote',
          data: {
            requestId: 'req-1',
            sessionId: 'sess-1',
            votesReceived: 1,
            votesNeeded: 1,
            quorum: 2,
            optionTallies: { proceed_once: 1 },
          },
          originatorClientId: 'prompt-originator-id',
        },
      ]);
      expect(state.permissionVoteProgress['req-1']).toMatchObject({
        requestId: 'req-1',
        votesReceived: 1,
        originatorClientId: 'prompt-originator-id',
      });
    });

    // 【補足】投票拒否の記録にもプロンプト送信元（originatorClientId）が付くことを確認する。
    // clientId は「拒否された投票者」、originatorClientId は「プロンプトの送信元」で意味が異なる点に注意。
    it('reducer stamps prompt-originator on permission_forbidden view state (mergeOriginator)', () => {
      const state = reduceDaemonSessionEvents([
        {
          id: 1,
          v: 1,
          type: 'permission_forbidden',
          data: {
            requestId: 'req-1',
            sessionId: 'sess-1',
            clientId: 'rejected-voter-id',
            reason: 'designated_mismatch',
          },
          originatorClientId: 'prompt-originator-id',
        },
      ]);
      expect(state.forbiddenVotes).toHaveLength(1);
      expect(state.forbiddenVotes[0]).toMatchObject({
        requestId: 'req-1',
        clientId: 'rejected-voter-id',
        originatorClientId: 'prompt-originator-id',
      });
    });

    it('reducer preserves data.originatorClientId over envelope when both present (mergeOriginator)', () => {
      // Defensive: mergeOriginator's contract is to PRESERVE any pre-
      // existing data.originatorClientId. The daemon does not currently
      // populate it, but if a future producer does, the reducer must
      // not overwrite it with the envelope value.
      // 日本語
      // 防御的な検証: mergeOriginator の約束は、既に data にある originatorClientId を *保持する* こと。
      // デーモンは今のところ設定しないが、将来の送信元が設定したら、リデューサーはエンベロープの値で上書きしてはならない。
      const state = reduceDaemonSessionEvents([
        {
          id: 1,
          v: 1,
          type: 'permission_forbidden',
          data: {
            requestId: 'req-1',
            sessionId: 'sess-1',
            clientId: 'rejected',
            reason: 'designated_mismatch',
            originatorClientId: 'data-side-originator',
          },
          originatorClientId: 'envelope-side-originator',
        },
      ]);
      expect(state.forbiddenVotes[0]?.originatorClientId).toBe(
        'data-side-originator',
      );
    });

    it('partial_vote → resolved ordering (M=2 N=2 quorum scenario)', () => {
      // F3 N3 ordering invariant — partial_vote frames precede the
      // resolved frame for the same requestId.
      // 日本語
      // F3 N3 の順序の不変条件 — 同じ requestId について、partial_vote のフレームは resolved のフレームより先に届く。
      // 【補足】M=2 N=2 は「2 クライアント中 2 票で決着する」定足数の想定。
      const state = reduceDaemonSessionEvents([
        {
          id: 1,
          v: 1,
          type: 'permission_request',
          data: {
            requestId: 'req-1',
            sessionId: 'sess-1',
            toolCall: {},
            options: [{ optionId: 'proceed_once' }],
          },
        },
        {
          id: 2,
          v: 1,
          type: 'permission_partial_vote',
          data: {
            requestId: 'req-1',
            sessionId: 'sess-1',
            votesReceived: 1,
            votesNeeded: 1,
            quorum: 2,
            optionTallies: { proceed_once: 1 },
          },
        },
        {
          id: 3,
          v: 1,
          type: 'permission_resolved',
          data: {
            requestId: 'req-1',
            outcome: { outcome: 'selected', optionId: 'proceed_once' },
          },
        },
      ]);
      // Reducer end-state: pending cleared, vote progress cleared.
      // リデューサーの最終状態: 保留中の要求も投票の途中経過も消えている。
      expect(state.permissionVoteProgress).toEqual({});
      expect(state.pendingPermissions).toEqual({});
    });

    it('rejects malformed permission_partial_vote payload via unrecognizedKnownEventCount counter', () => {
      // The reducer's `narrow then no-op` path: when the event type IS
      // in `KNOWN_EVENT_TYPES` but its data fails the type-guard
      // (e.g. missing required fields, negative tally), the reducer
      // bumps `unrecognizedKnownEventCount` rather than crashing.
      // 日本語
      // リデューサーの「絞り込んでから何もしない」経路: イベントの type が `KNOWN_EVENT_TYPES` に含まれるのに
      // data が型ガードに失敗する（必須項目の欠落、負の得票数など）とき、リデューサーはクラッシュせずに
      // `unrecognizedKnownEventCount` を増やす。
      const state = reduceDaemonSessionEvent(createDaemonSessionViewState(), {
        id: 9,
        v: 1,
        type: 'permission_partial_vote',
        data: { malformed: true },
      });
      expect(state.unrecognizedKnownEventCount).toBe(1);
      expect(state.permissionVoteProgress).toEqual({});
    });

    it('forward-compat: emits unknown event types fall through silently (no counter bump)', () => {
      // R3-11 (final review fold-in) — true forward-compat path. The
      // reducer's `unrecognizedKnownEventCount` only fires for types
      // that ARE in `KNOWN_EVENT_TYPES` (i.e. the daemon and SDK
      // agree on the type but disagree on the shape). For unknown
      // types — e.g. a future daemon emitting `permission_unknown_v2`
      // before the SDK ships support — the reducer must silently
      // ignore (track only `lastEventId`) so the SDK can keep
      // streaming through unknown events without piling up false
      // unrecognized-known counts.
      // 日本語
      // R3-11（最終レビューでの取り込み）— 本当の意味での前方互換の経路。リデューサーの
      // `unrecognizedKnownEventCount` が増えるのは `KNOWN_EVENT_TYPES` に含まれる type だけ
      // （つまりデーモンと SDK が type には合意しているが形が食い違う場合）。未知の type — 例えば SDK が
      // 対応する前に将来のデーモンが `permission_unknown_v2` を送ってきた場合 — は黙って無視し
      // （`lastEventId` だけ記録する）、誤った「未認識の既知イベント」件数を積み上げずに未知のイベントを
      // 読み流し続けられるようにしなければならない。
      const state = reduceDaemonSessionEvent(createDaemonSessionViewState(), {
        id: 99,
        v: 1,
        type: 'permission_unknown_v2_future',
        data: { whatever: 'shape' },
      });
      expect(state.unrecognizedKnownEventCount).toBe(0);
      expect(state.lastEventId).toBe(99);
    });
  });

  // 【補足】状態再同期（state resync）のテスト。デーモンは送信済みイベントをリングバッファに一定数だけ保持し、
  // 再接続したクライアントの Last-Event-ID がリングから既に追い出されていると、差分では追いつけないため
  // state_resync_required を送る。SDK は awaitingResync を立て、利用者が loadSession で状態を作り直すまで
  // 差分イベントを読み飛ばす（終端イベントなど RESYNC_PASSTHROUGH_TYPES に含まれるものだけ適用する）。
  describe('state_resync_required (#4175 F4 prereq, Ilya0527 issue #15)', () => {
    // 【補足】history_truncated（再生用の履歴が上限を超えて切り詰められた通知）は既知イベントとして認識され、
    // 件数と内容を記録するが、awaitingResync は立てない（切り詰めは知らせるだけで、状態の作り直しは不要）。
    it('recognizes history_truncated and records it without entering resync', () => {
      const event = {
        v: 1,
        type: 'history_truncated',
        data: {
          reason: 'replay_window_exceeded',
          truncatedEvents: 4,
          retainedEvents: 2,
          maxBytes: 512,
          scope: 'live_journal',
          maxEvents: 10_000,
          truncatedTurns: 2,
          fullTranscriptAvailable: true,
        },
      } satisfies DaemonEvent;

      const known = asKnownDaemonEvent(event);
      expect(known?.type).toBe('history_truncated');
      expect(
        asKnownDaemonEvent({
          ...event,
          data: {
            ...event.data,
            fullTranscriptAvailable: false,
          },
        })?.type,
      ).toBe('history_truncated');

      const state = reduceDaemonSessionEvent(
        createDaemonSessionViewState(),
        event,
      );
      expect(state.awaitingResync).toBe(false);
      expect(state.historyTruncatedCount).toBe(1);
      expect(state.lastHistoryTruncated).toEqual(event.data);
    });

    // 【補足】history_truncated の不正な形を拒否する: 必須の truncatedEvents の欠落、空・数値の scope、
    // 負や小数の maxEvents / truncatedEvents / retainedEvents / truncatedTurns、未知の reason、
    // boolean でない fullTranscriptAvailable。件数は 0 以上の整数でなければならない。
    it('rejects malformed history_truncated payloads', () => {
      expect(
        asKnownDaemonEvent({
          v: 1,
          type: 'history_truncated',
          data: {
            reason: 'replay_window_exceeded',
            retainedEvents: 2,
            maxBytes: 512,
            fullTranscriptAvailable: true,
          },
        }),
      ).toBeUndefined();
      for (const extra of [
        { scope: '' },
        { scope: 42 },
        { maxEvents: -1 },
        { maxEvents: 1.5 },
      ]) {
        expect(
          asKnownDaemonEvent({
            v: 1,
            type: 'history_truncated',
            data: {
              reason: 'replay_window_exceeded',
              truncatedEvents: 4,
              retainedEvents: 2,
              maxBytes: 512,
              fullTranscriptAvailable: true,
              ...extra,
            },
          }),
        ).toBeUndefined();
      }
      expect(
        asKnownDaemonEvent({
          v: 1,
          type: 'history_truncated',
          data: {
            reason: 'replay_window_exceeded',
            truncatedEvents: -1,
            retainedEvents: 2,
            maxBytes: 512,
            fullTranscriptAvailable: true,
          },
        }),
      ).toBeUndefined();
      expect(
        asKnownDaemonEvent({
          v: 1,
          type: 'history_truncated',
          data: {
            reason: 'replay_window_exceeded',
            truncatedEvents: 4,
            retainedEvents: 2.5,
            maxBytes: 512,
            fullTranscriptAvailable: true,
          },
        }),
      ).toBeUndefined();
      expect(
        asKnownDaemonEvent({
          v: 1,
          type: 'history_truncated',
          data: {
            reason: 'replay_window_exceeded',
            truncatedEvents: 4,
            retainedEvents: 2,
            maxBytes: 512,
            truncatedTurns: -1,
            fullTranscriptAvailable: true,
          },
        }),
      ).toBeUndefined();
      expect(
        asKnownDaemonEvent({
          v: 1,
          type: 'history_truncated',
          data: {
            reason: 'wrong_reason',
            truncatedEvents: 4,
            retainedEvents: 2,
            maxBytes: 512,
            fullTranscriptAvailable: true,
          },
        }),
      ).toBeUndefined();
      expect(
        asKnownDaemonEvent({
          v: 1,
          type: 'history_truncated',
          data: {
            reason: 'replay_window_exceeded',
            truncatedEvents: 4,
            retainedEvents: 2,
            maxBytes: 512,
            fullTranscriptAvailable: 'yes',
          },
        }),
      ).toBeUndefined();
    });

    // 【補足】state_resync_required を受け取ると awaitingResync が true になり、件数と内容
    // （最後に配信した id と、リングに残っている最古の id）が記録されることを確認する。
    it('sets awaitingResync + records the resync data when daemon emits state_resync_required', () => {
      const state = reduceDaemonSessionEvent(createDaemonSessionViewState(), {
        v: 1,
        type: 'state_resync_required',
        data: {
          reason: 'ring_evicted',
          lastDeliveredId: 5,
          earliestAvailableId: 12,
        },
      });
      expect(state.awaitingResync).toBe(true);
      expect(state.resyncRequiredCount).toBe(1);
      expect(state.lastResyncRequired).toEqual({
        reason: 'ring_evicted',
        lastDeliveredId: 5,
        earliestAvailableId: 12,
      });
    });

    // 【補足】再同期待ちの間は差分イベント（session_update）を読み飛ばす。ただし lastEventId は進める。
    it('auto-skips delta events (session_update) while awaitingResync is true', () => {
      // Step 1: daemon emits resync → flag set.
      // 手順 1: デーモンが再同期を要求 → フラグが立つ。
      const afterResync = reduceDaemonSessionEvent(
        createDaemonSessionViewState(),
        {
          v: 1,
          type: 'state_resync_required',
          data: {
            reason: 'ring_evicted',
            lastDeliveredId: 5,
            earliestAvailableId: 12,
          },
        },
      );
      // Step 2: subsequent session_update would normally set
      // `lastSessionUpdate` — but awaitingResync auto-skips it.
      // 手順 2: 続く session_update は本来 `lastSessionUpdate` を設定するが、awaitingResync により自動的に読み飛ばされる。
      const skipped = reduceDaemonSessionEvent(afterResync, {
        id: 13,
        v: 1,
        type: 'session_update',
        data: { sessionId: 's-X', phase: 'prompting' },
      });
      // lastSessionUpdate unchanged (skipped), lastEventId DID advance.
      // lastSessionUpdate は変わらない（読み飛ばされた）が、lastEventId は進んだ。
      expect(skipped.lastSessionUpdate).toBeUndefined();
      expect(skipped.lastEventId).toBe(13);
      expect(skipped.awaitingResync).toBe(true);
    });

    // 【補足】再同期待ちの間は権限要求も読み飛ばし、pendingPermissions を変更しない。
    it('auto-skips permission_request while awaitingResync (no pendingPermissions mutation)', () => {
      const afterResync = reduceDaemonSessionEvent(
        createDaemonSessionViewState(),
        {
          v: 1,
          type: 'state_resync_required',
          data: {
            reason: 'ring_evicted',
            lastDeliveredId: 5,
            earliestAvailableId: 12,
          },
        },
      );
      const skipped = reduceDaemonSessionEvent(afterResync, {
        id: 13,
        v: 1,
        type: 'permission_request',
        data: {
          requestId: 'req-stale',
          sessionId: 's-1',
          toolCall: {
            toolCallId: 'tc-1',
            status: 'pending',
            title: 'Read /etc/passwd',
          },
          options: [
            {
              optionId: 'allow_once',
              name: 'Allow once',
              kind: 'allow_once',
            },
          ],
        },
      });
      // pendingPermissions stays empty — the permission_request was
      // applied to stale state and we can't trust which permissions
      // are still pending until loadSession recovery.
      // pendingPermissions は空のまま — この permission_request は古い状態の上に適用されることになり、
      // loadSession で復旧するまで、どの権限がまだ保留中かを信頼できないため。
      expect(skipped.pendingPermissions).toEqual({});
    });

    // 【補足】再同期待ちでも終端イベント（session_died）は適用されることを確認する。
    it('still applies terminal events (session_died) while awaitingResync', () => {
      // Critical: a session that DIES while in resync limbo must still
      // be observable as dead. Otherwise UIs would render "loading
      // resync state…" indefinitely while the underlying session is
      // gone.
      // 日本語
      // 重要: 再同期の宙ぶらりん状態（limbo）の間にセッションが *死んだ* ら、それでも死んだと観測できなければならない。
      // さもないと、実際のセッションは消えているのに UI が「再同期の状態を読み込み中…」をいつまでも表示してしまう。
      const afterResync = reduceDaemonSessionEvent(
        createDaemonSessionViewState(),
        {
          v: 1,
          type: 'state_resync_required',
          data: {
            reason: 'ring_evicted',
            lastDeliveredId: 5,
            earliestAvailableId: 12,
          },
        },
      );
      const dead = reduceDaemonSessionEvent(afterResync, {
        id: 14,
        v: 1,
        type: 'session_died',
        data: { sessionId: 's-1', reason: 'channel_closed' },
      });
      expect(dead.alive).toBe(false);
      expect(dead.terminalEvent?.type).toBe('session_died');
      // awaitingResync stays set (the consumer never recovered from
      // resync — the session just died first). The terminal event
      // takes precedence for UI rendering.
      // awaitingResync は立ったまま（利用者は再同期から復旧しておらず、その前にセッションが死んだ）。
      // UI の描画では終端イベントが優先される。
      expect(dead.awaitingResync).toBe(true);
    });

    // 【補足】再同期待ちでも stream_error は適用され、alive=false とエラー内容が記録されることを確認する。
    it('still applies stream_error while awaitingResync', () => {
      const afterResync = reduceDaemonSessionEvent(
        createDaemonSessionViewState(),
        {
          v: 1,
          type: 'state_resync_required',
          data: {
            reason: 'ring_evicted',
            lastDeliveredId: 5,
            earliestAvailableId: 12,
          },
        },
      );
      const errored = reduceDaemonSessionEvent(afterResync, {
        v: 1,
        type: 'stream_error',
        data: { error: 'transport gone' },
      });
      expect(errored.alive).toBe(false);
      expect(errored.streamError).toEqual({ error: 'transport gone' });
    });

    // 【補足】stream_error の任意項目 errorKind（エラーの分類）が表示状態までそのまま届くことを確認する。
    it('captures errorKind on stream_error in view state (wenshao #4360 review)', () => {
      // The daemon stamps `errorKind` on `stream_error` payloads when
      // classifiable (commit `14637cd79`, via `mapDomainErrorToErrorKind`).
      // SDK consumers receiving these frames need `state.streamError.
      // errorKind` to render typed retry/remediation UI (e.g. retry on
      // init_timeout, install on missing_binary) without regex-matching
      // the `error` message string.
      //
      // This test pins the flowthrough: the reducer's `stream_error`
      // case must assign `event.data` as-is to `state.streamError`,
      // preserving all fields including the optional `errorKind`. If
      // a future refactor strips `errorKind` (e.g. by spreading only
      // `{error}` instead of the full data object), this fails.
      // 日本語
      // デーモンは分類できる場合、`stream_error` のペイロードに `errorKind` を付ける（コミット `14637cd79`、
      // `mapDomainErrorToErrorKind` 経由）。これらのフレームを受け取る SDK 利用者は、`error` メッセージの文字列を
      // 正規表現で調べることなく、型付きの再試行・対処 UI（例: init_timeout なら再試行、missing_binary なら
      // インストール案内）を描くために `state.streamError.errorKind` を必要とする。
      //
      // このテストはその受け渡しを固定する: リデューサーの `stream_error` の分岐は `event.data` をそのまま
      // `state.streamError` に代入し、任意の `errorKind` を含むすべての項目を保たなければならない。将来の
      // リファクタリングで `errorKind` が落とされたら（例: data 全体ではなく `{error}` だけを展開するなど）失敗する。
      const state = reduceDaemonSessionEvent(createDaemonSessionViewState(), {
        v: 1,
        type: 'stream_error',
        data: {
          error: 'initialize timed out after 5000ms',
          errorKind: 'init_timeout',
        },
      });
      expect(state.alive).toBe(false);
      expect(state.streamError?.errorKind).toBe('init_timeout');
      expect(state.streamError?.error).toContain('timed out');
    });

    // 【補足】再同期待ちでも session_closed は適用されることを確認する。
    it('still applies session_closed while awaitingResync (wenshao #4360 review)', () => {
      // session_closed is in RESYNC_PASSTHROUGH_TYPES alongside
      // session_died — terminal session lifecycle signals must still
      // surface even when the consumer is in resync limbo. Otherwise
      // a session that closes during resync would silently keep
      // `alive: true` in view state and the UI would render "loading
      // resync state…" indefinitely.
      // 日本語
      // session_closed は session_died と並んで RESYNC_PASSTHROUGH_TYPES に含まれる — セッションの終了を表す
      // ライフサイクルの合図は、利用者が再同期の宙ぶらりん状態にあっても表に出なければならない。さもないと、
      // 再同期中に閉じたセッションが表示状態で黙って `alive: true` のままになり、UI が
      // 「再同期の状態を読み込み中…」をいつまでも表示してしまう。
      const afterResync = reduceDaemonSessionEvent(
        createDaemonSessionViewState(),
        {
          v: 1,
          type: 'state_resync_required',
          data: {
            reason: 'ring_evicted',
            lastDeliveredId: 5,
            earliestAvailableId: 12,
          },
        },
      );
      const closed = reduceDaemonSessionEvent(afterResync, {
        id: 15,
        v: 1,
        type: 'session_closed',
        data: { sessionId: 's-1', reason: 'client_initiated' },
      });
      expect(closed.alive).toBe(false);
      expect(closed.terminalEvent?.type).toBe('session_closed');
      // awaitingResync stays set (consumer never recovered) — the
      // terminal event takes precedence for UI rendering but the
      // resync flag remains as observability state.
      // awaitingResync は立ったまま（利用者は復旧していない）— UI の描画では終端イベントが優先されるが、
      // 再同期フラグは観測用の状態として残る。
      expect(closed.awaitingResync).toBe(true);
    });

    // 【補足】再同期待ちでも client_evicted（強制切断）は適用されることを確認する。
    it('still applies client_evicted while awaitingResync (wenshao #4360 review)', () => {
      // client_evicted is the 5th member of RESYNC_PASSTHROUGH_TYPES.
      // It happens when the subscriber's queue overflows (the daemon
      // closes the stream after force-pushing the synthetic frame).
      // Even in resync limbo, the SDK must see the eviction so the
      // adapter can stop pretending the stream is alive.
      // 日本語
      // client_evicted は RESYNC_PASSTHROUGH_TYPES の 5 番目のメンバー。購読者のキューがあふれたとき
      // （デーモンは合成フレームを強制的に送った後でストリームを閉じる）に起きる。再同期の宙ぶらりん状態でも、
      // アダプターがストリームが生きているふりをやめられるよう、SDK は切断を観測できなければならない。
      // 【注意: 実装との差異】現在の RESYNC_PASSTHROUGH_TYPES（src/daemon/events.ts）は 8 種類を含み、
      // client_evicted は 5 番目ではない（並び順では state_resync_required, history_truncated, session_died,
      // session_closed の次）。メンバーであること自体は正しい。
      const afterResync = reduceDaemonSessionEvent(
        createDaemonSessionViewState(),
        {
          v: 1,
          type: 'state_resync_required',
          data: {
            reason: 'ring_evicted',
            lastDeliveredId: 5,
            earliestAvailableId: 12,
          },
        },
      );
      const evicted = reduceDaemonSessionEvent(afterResync, {
        v: 1,
        type: 'client_evicted',
        data: { reason: 'queue_overflow', droppedAfter: 17 },
      });
      expect(evicted.alive).toBe(false);
      expect(evicted.terminalEvent?.type).toBe('client_evicted');
    });

    // 【補足】利用者の復旧手順: createDaemonSessionViewState() で状態を作り直すと awaitingResync が解除される。
    it('reseeding view state via createDaemonSessionViewState clears awaitingResync (consumer recovery)', () => {
      // Consumer recovery path: after observing awaitingResync, call
      // loadSession (out of band) and reconstruct view state. The
      // fresh state has the flag back to false.
      // 日本語
      // 利用者の復旧経路: awaitingResync を観測したら、（イベントストリームとは別に）loadSession を呼び、
      // 表示状態を作り直す。新しい状態ではフラグが false に戻っている。
      const stale = reduceDaemonSessionEvent(createDaemonSessionViewState(), {
        v: 1,
        type: 'state_resync_required',
        data: {
          reason: 'ring_evicted',
          lastDeliveredId: 5,
          earliestAvailableId: 12,
        },
      });
      expect(stale.awaitingResync).toBe(true);
      // Consumer calls loadSession + builds fresh state from result.
      // 利用者が loadSession を呼び、その結果から新しい状態を作る。
      const recovered = createDaemonSessionViewState({
        sessionId: 's-1',
        lastEventId: 20,
      });
      expect(recovered.awaitingResync).toBe(false);
      expect(recovered.resyncRequiredCount).toBe(0);
    });

    // 【補足】2 回目の再同期要求で件数が 2 に増え、内容は最新のものになることを確認する。
    it('a second state_resync_required increments resyncRequiredCount', () => {
      // Repeated reconnect past the ring boundary — counter accumulates.
      // リング境界を越えた再接続が繰り返される — 件数が積み上がる。
      let state = createDaemonSessionViewState();
      state = reduceDaemonSessionEvent(state, {
        v: 1,
        type: 'state_resync_required',
        data: {
          reason: 'ring_evicted',
          lastDeliveredId: 5,
          earliestAvailableId: 12,
        },
      });
      state = reduceDaemonSessionEvent(state, {
        v: 1,
        type: 'state_resync_required',
        data: {
          reason: 'ring_evicted',
          lastDeliveredId: 20,
          earliestAvailableId: 100,
        },
      });
      expect(state.resyncRequiredCount).toBe(2);
      expect(state.lastResyncRequired?.lastDeliveredId).toBe(20);
    });

    // 【補足】必須項目が欠けた再同期要求は既知イベントとして扱わず、awaitingResync も立てない
    // （不正なイベントでストリームが止まったままになるのを防ぐ）。
    it('rejects malformed state_resync_required payload via unrecognizedKnownEventCount', () => {
      const state = reduceDaemonSessionEvent(createDaemonSessionViewState(), {
        v: 1,
        type: 'state_resync_required',
        data: { reason: 'ring_evicted' }, // missing lastDeliveredId/earliestAvailableId （必須項目の欠落）
      });
      expect(state.unrecognizedKnownEventCount).toBe(1);
      expect(state.awaitingResync).toBe(false);
    });

    // 【補足】再同期待ちでも session_snapshot は適用されることを確認する。
    it('still applies session_snapshot while awaitingResync (RESYNC_PASSTHROUGH_TYPES)', () => {
      // session_snapshot is in RESYNC_PASSTHROUGH_TYPES — a reconnecting
      // client that missed ring events still needs to seed its side-channel
      // model/mode state. Without passthrough, the auto-skip gate would
      // drop the snapshot and the client would remain on stale null/null.
      // 日本語
      // session_snapshot は RESYNC_PASSTHROUGH_TYPES に含まれる — リングのイベントを取りこぼして再接続した
      // クライアントも、サイドチャネルのモデル/モード状態を初期化する必要がある。素通し（passthrough）が無いと
      // 自動スキップのゲートがスナップショットを捨て、クライアントは古い null/null のままになってしまう。
      const afterResync = reduceDaemonSessionEvent(
        createDaemonSessionViewState(),
        {
          v: 1,
          type: 'state_resync_required',
          data: {
            reason: 'ring_evicted',
            lastDeliveredId: 5,
            earliestAvailableId: 12,
          },
        },
      );
      expect(afterResync.awaitingResync).toBe(true);

      const afterSnapshot = reduceDaemonSessionEvent(afterResync, {
        id: 13,
        v: 1,
        type: 'session_snapshot',
        data: {
          sessionId: 's-1',
          currentModelId: 'qwen-max',
          currentApprovalMode: 'auto-edit',
        },
      });
      // The snapshot must have applied — model/mode state is populated.
      // スナップショットが適用されているはず — モデル/モードの状態が埋まっている。
      expect(afterSnapshot.currentModelId).toBe('qwen-max');
      expect(afterSnapshot.approvalMode).toBe('auto-edit');
      // awaitingResync stays true (consumer hasn't explicitly recovered).
      // awaitingResync は true のまま（利用者はまだ明示的に復旧していない）。
      expect(afterSnapshot.awaitingResync).toBe(true);
    });
  });

  // 【補足】mod_log: セッションの Mod ホストが報告した、Mod（plugin 項目で名前を示す拡張）のログ 1 行を知らせるイベント。
  describe('mod_log', () => {
    // 【補足】plugin（どの Mod のログか）が無ければ拒否する。
    it("recognizes a Mod's log line and rejects one without its plugin", () => {
      const event = {
        id: 4,
        v: 1,
        type: 'mod_log',
        data: { sessionId: 's-1', plugin: 'zh-display', text: 'translated' },
      } satisfies DaemonEvent;
      expect(asKnownDaemonEvent(event)).toBe(event);
      expect(
        asKnownDaemonEvent({
          v: 1,
          type: 'mod_log',
          data: { sessionId: 's-1', text: 'translated' },
        }),
      ).toBeUndefined();
    });
  });

  // 【補足】followup_suggestion: 応答の後に「次はこれをしますか？」という追従提案をデーモンが
  // 生成してプッシュするイベント。UI は入力欄の候補などとして表示する。
  describe('followup_suggestion (daemon assist push)', () => {
    // 【補足】正しい形が既知イベントとして認識され、判別子で絞り込んだ後に data の各項目へ型安全に触れることを確認する。
    it('recognizes followup_suggestion frames as known events', () => {
      const event = {
        id: 3,
        v: 1,
        type: 'followup_suggestion',
        data: {
          sessionId: 's-1',
          suggestion: 'Run the build?',
          promptId: 's-1########3',
        },
      } satisfies DaemonEvent;
      const known = asKnownDaemonEvent(event);
      expect(known?.type).toBe('followup_suggestion');
      if (known?.type === 'followup_suggestion') {
        expect(known.data.sessionId).toBe('s-1');
        expect(known.data.suggestion).toBe('Run the build?');
        expect(known.data.promptId).toBe('s-1########3');
      }
    });

    // 【補足】必須項目の欠落、空の提案文、型違いはすべて拒否されることを確認する。
    it('rejects malformed followup_suggestion payloads', () => {
      // Missing fields → predicate rejects → asKnownDaemonEvent
      // returns undefined → reducer counts via unrecognizedKnownEventCount.
      // 項目の欠落 → 判定関数が拒否 → asKnownDaemonEvent は undefined を返す → リデューサーは unrecognizedKnownEventCount で数える。
      expect(
        asKnownDaemonEvent({
          v: 1,
          type: 'followup_suggestion',
          data: { suggestion: 'x', promptId: 'p' },
        }),
      ).toBeUndefined();
      expect(
        asKnownDaemonEvent({
          v: 1,
          type: 'followup_suggestion',
          data: { sessionId: 's', promptId: 'p' },
        }),
      ).toBeUndefined();
      expect(
        asKnownDaemonEvent({
          v: 1,
          type: 'followup_suggestion',
          data: { sessionId: 's', suggestion: 'x' },
        }),
      ).toBeUndefined();
      // Empty suggestion is protocol garbage — the daemon filters
      // rejected suggestions server-side and only emits when accepted.
      // 空の提案文はプロトコル上のごみ — デーモンは却下した提案をサーバー側で除外し、採用したときだけ送る。
      expect(
        asKnownDaemonEvent({
          v: 1,
          type: 'followup_suggestion',
          data: { sessionId: 's', suggestion: '', promptId: 'p' },
        }),
      ).toBeUndefined();
      // Wrong types.
      // 型違い。
      expect(
        asKnownDaemonEvent({
          v: 1,
          type: 'followup_suggestion',
          data: { sessionId: 's', suggestion: 42, promptId: 'p' },
        }),
      ).toBeUndefined();
    });

    // 【補足】最新の追従提案だけを lastFollowupSuggestion に保持し、新しいイベントで上書きすることを確認する。
    it('reducer stores lastFollowupSuggestion and overwrites on a fresh event', () => {
      const state = reduceDaemonSessionEvents([
        {
          id: 1,
          v: 1,
          type: 'session_update',
          data: { sessionId: 's-1', phase: 'prompting' },
        },
        {
          id: 2,
          v: 1,
          type: 'followup_suggestion',
          data: {
            sessionId: 's-1',
            suggestion: 'First',
            promptId: 's-1########1',
          },
        },
        {
          id: 3,
          v: 1,
          type: 'followup_suggestion',
          data: {
            sessionId: 's-1',
            suggestion: 'Second',
            promptId: 's-1########2',
          },
        },
      ]);
      expect(state.lastFollowupSuggestion).toEqual({
        sessionId: 's-1',
        suggestion: 'Second',
        promptId: 's-1########2',
      });
      // Non-terminal — does not touch alive / pendingPermissions.
      // 終端ではない — alive や pendingPermissions には触れない。
      expect(state.alive).toBe(true);
      expect(state.terminalEvent).toBeUndefined();
      expect(state.lastEventId).toBe(3);
    });

    // 【補足】必須項目（promptId）が欠けた提案は保存せず、unrecognizedKnownEventCount に数える。
    it('malformed payload routes to unrecognizedKnownEventCount', () => {
      const state = reduceDaemonSessionEvent(createDaemonSessionViewState(), {
        v: 1,
        type: 'followup_suggestion',
        data: { sessionId: 's-1', suggestion: 'incomplete' }, // missing promptId （promptId の欠落）
      });
      expect(state.unrecognizedKnownEventCount).toBe(1);
      expect(state.lastFollowupSuggestion).toBeUndefined();
    });
  });

  // 【補足】session_snapshot（A5 #4511）: 再接続時などにデーモンが送る、セッションの現在状態
  // （モデル、承認モード、記録の劣化状態など）の全量スナップショット。差分ではないので再同期中でも適用できる。
  // 同じ describe で、関連する session_recording_degraded（セッション記録の書き込みに失敗した通知）も検証する。
  describe('session_snapshot (A5 #4511)', () => {
    // 【補足】記録の劣化イベントを受け付け、recordingDegraded を true にし、sessionId も記録することを確認する。
    it('validates and reduces recording degradation events', () => {
      const event = {
        id: 44,
        v: 1,
        type: 'session_recording_degraded',
        data: { sessionId: 's-1', reason: 'write_failed' },
      } satisfies DaemonEvent;

      expect(asKnownDaemonEvent(event)).toBe(event);
      const state = reduceDaemonSessionEvent(
        createDaemonSessionViewState(),
        event,
      );
      expect(state.sessionId).toBe('s-1');
      expect(state.recordingDegraded).toBe(true);
    });

    // 【補足】記録の劣化は RESYNC_PASSTHROUGH_TYPES に含まれるので、再同期待ちでも適用される。
    // ここでは awaitingResync: true の状態をスプレッド構文で直接作っている。
    it('applies recording degradation while awaiting resync', () => {
      const state = reduceDaemonSessionEvent(
        {
          ...createDaemonSessionViewState(),
          awaitingResync: true,
        },
        {
          v: 1,
          type: 'session_recording_degraded',
          data: { sessionId: 's-1', reason: 'write_failed' },
        },
      );

      expect(state.recordingDegraded).toBe(true);
      expect(state.awaitingResync).toBe(true);
    });

    // 【補足】空の sessionId や未知の reason（'disk_full'）を持つ記録劣化イベントは拒否する。
    it('rejects malformed recording degradation events', () => {
      expect(
        asKnownDaemonEvent({
          v: 1,
          type: 'session_recording_degraded',
          data: { sessionId: '', reason: 'write_failed' },
        }),
      ).toBeUndefined();
      expect(
        asKnownDaemonEvent({
          v: 1,
          type: 'session_recording_degraded',
          data: { sessionId: 's-1', reason: 'disk_full' },
        }),
      ).toBeUndefined();
    });

    // 【補足】session_snapshot が既知イベントとして絞り込めることを確認する。
    it('asKnownDaemonEvent narrows session_snapshot', () => {
      const event: DaemonEvent = {
        v: 1,
        type: 'session_snapshot',
        data: {
          sessionId: 's-1',
          currentModelId: 'qwen-turbo',
          currentApprovalMode: 'auto',
        },
      };
      const known = asKnownDaemonEvent(event);
      expect(known).toBeDefined();
      expect(known!.type).toBe('session_snapshot');
    });

    // 【補足】スナップショットから sessionId、currentModelId、approvalMode が初期化されることを確認する。
    it('reducer seeds currentModelId and approvalMode from snapshot', () => {
      const state = reduceDaemonSessionEvent(createDaemonSessionViewState(), {
        v: 1,
        type: 'session_snapshot',
        data: {
          sessionId: 's-1',
          currentModelId: 'qwen-turbo',
          currentApprovalMode: 'yolo',
        },
      });
      expect(state.sessionId).toBe('s-1');
      expect(state.currentModelId).toBe('qwen-turbo');
      expect(state.approvalMode).toBe('yolo');
    });

    // 【補足】recordingDegraded の扱い:
    // 1. スナップショットに recordingDegraded: true があれば反映する
    // 2. 項目が無い（古いデーモンのスナップショット）なら既存の値を保つ
    // 3. 明示的に false が来れば解除する
    it('uses snapshot recording state when present and preserves it for old daemons', () => {
      const degraded = reduceDaemonSessionEvent(
        createDaemonSessionViewState(),
        {
          v: 1,
          type: 'session_snapshot',
          data: {
            sessionId: 's-1',
            currentModelId: null,
            currentApprovalMode: null,
            recordingDegraded: true,
          },
        },
      );
      expect(degraded.recordingDegraded).toBe(true);

      const legacySnapshot = reduceDaemonSessionEvent(degraded, {
        v: 1,
        type: 'session_snapshot',
        data: {
          sessionId: 's-1',
          currentModelId: null,
          currentApprovalMode: null,
        },
      });
      expect(legacySnapshot.recordingDegraded).toBe(true);

      const recovered = reduceDaemonSessionEvent(legacySnapshot, {
        v: 1,
        type: 'session_snapshot',
        data: {
          sessionId: 's-1',
          currentModelId: null,
          currentApprovalMode: null,
          recordingDegraded: false,
        },
      });
      expect(recovered.recordingDegraded).toBe(false);
    });

    // 【補足】スナップショットの値が null（デーモン側でまだ不明）のときは、既に知っているモデル/モードを
    // null で上書きしない。
    it('reducer does not overwrite model/mode with null snapshot values', () => {
      const initial = {
        ...createDaemonSessionViewState(),
        currentModelId: 'existing-model',
        approvalMode: 'default',
      };
      const state = reduceDaemonSessionEvent(initial, {
        v: 1,
        type: 'session_snapshot',
        data: {
          sessionId: 's-1',
          currentModelId: null,
          currentApprovalMode: null,
        },
      });
      expect(state.currentModelId).toBe('existing-model');
      expect(state.approvalMode).toBe('default');
    });

    // 【補足】sessionId の無いスナップショットは不正として捨て、unrecognizedKnownEventCount に数える。
    it('drops malformed session_snapshot (missing sessionId)', () => {
      const state = reduceDaemonSessionEvent(createDaemonSessionViewState(), {
        v: 1,
        type: 'session_snapshot',
        data: { currentModelId: 'qwen-turbo' },
      });
      expect(state.unrecognizedKnownEventCount).toBe(1);
    });

    // 【補足】currentModelId が文字列でも null でもない（数値）スナップショットは捨てる。
    // `42 as unknown as string` は、わざと不正な値を型チェックをすり抜けて渡すためのテスト用の二段キャスト。
    it('drops session_snapshot with a non-string currentModelId', () => {
      // Guards the reducer's `!= null` propagation: an unchecked non-string
      // would land in `state.currentModelId` and crash downstream string ops.
      // リデューサーの `!= null` による値の伝播を守るためのもの: 検査されない文字列以外の値が
      // `state.currentModelId` に入ると、後続の文字列操作がクラッシュする。
      const state = reduceDaemonSessionEvent(createDaemonSessionViewState(), {
        v: 1,
        type: 'session_snapshot',
        data: {
          sessionId: 's1',
          currentModelId: 42 as unknown as string,
          currentApprovalMode: null,
        },
      });
      expect(state.unrecognizedKnownEventCount).toBe(1);
      expect(state.currentModelId).toBeUndefined();
    });

    // 【補足】currentApprovalMode が文字列でない（オブジェクト）スナップショットも捨てる。
    it('drops session_snapshot with a non-string currentApprovalMode', () => {
      const state = reduceDaemonSessionEvent(createDaemonSessionViewState(), {
        v: 1,
        type: 'session_snapshot',
        data: {
          sessionId: 's1',
          currentModelId: null,
          currentApprovalMode: {} as unknown as string,
        },
      });
      expect(state.unrecognizedKnownEventCount).toBe(1);
      expect(state.approvalMode).toBeUndefined();
    });

    // 【補足】recordingDegraded が boolean でない（文字列 'yes'）スナップショットも捨て、既定値 false のままにする。
    it('drops session_snapshot with a non-boolean recordingDegraded', () => {
      const state = reduceDaemonSessionEvent(createDaemonSessionViewState(), {
        v: 1,
        type: 'session_snapshot',
        data: {
          sessionId: 's1',
          currentModelId: null,
          currentApprovalMode: null,
          recordingDegraded: 'yes' as unknown as boolean,
        },
      });
      expect(state.unrecognizedKnownEventCount).toBe(1);
      expect(state.recordingDegraded).toBe(false);
    });
  });
});
