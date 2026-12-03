// 【補足】このファイルの役割: workflow-session-gate.ts（未信頼ワークスペースで、セッション状態や
// イベントから workflows 関連要素を取り除く redact 関数群）の単体テスト。
// - 取り除く対象: 設定オプション workflow_mode、利用可能コマンド一覧の /workflows。
// - 共通の検証観点: (1) 対象だけを除き無関係な要素は同じ参照のまま残す、(2) 入力を書き換えない
//   （共有イベントを破壊しない）、(3) 除去対象が無ければ入力と同じ参照（toBe）を返す。
// - 本体の呼び出し元: serve/routes/session.ts、serve/routes/sse-events.ts など。
import { describe, expect, it } from 'vitest';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import {
  redactWorkflowModeFromConfigOptions,
  redactWorkflowModeFromSessionState,
  redactWorkflowsFromAvailableCommandsEvent,
  redactWorkflowsFromReplayArrays,
} from './workflow-session-gate.js';

// 【補足】3 つの設定オプションのうち、真ん中の workflow_mode だけが除去対象。
const configOptions = [
  { id: 'model', currentValue: 'qwen' },
  {
    id: 'workflow_mode',
    currentValue: 'off',
    _meta: {
      'qwen.workflowMode': { available: false, effective: false },
    },
  },
  { id: 'reasoning_effort', currentValue: 'high' },
];

// 【補足】セッション状態（state.configOptions）からの workflow_mode 除去。
describe('Workflow mode state redaction', () => {
  // 【補足】除去後も残った要素・_meta は元と同一オブジェクト（toBe）で、元の state は変更されない。
  it('removes only mode and preserves unrelated state and option identities', () => {
    const state = { configOptions, _meta: { marker: 'preserved' } };
    const session = { sessionId: 's', state };
    const shaped = redactWorkflowModeFromSessionState(session);

    expect(shaped).toEqual({
      sessionId: 's',
      state: {
        configOptions: [configOptions[0], configOptions[2]],
        _meta: state._meta,
      },
    });
    expect(shaped.state.configOptions[0]).toBe(configOptions[0]);
    expect(shaped.state._meta).toBe(state._meta);
    expect(session.state).toBe(state);
    expect(state.configOptions).toHaveLength(3);
  });

  // 【補足】configOptions が無い / null / すでに除去済み、なら入力をそのまま返す。
  it('keeps absent, null and already-redacted option sets unchanged', () => {
    for (const state of [
      {},
      { configOptions: null },
      { configOptions: [configOptions[0]] },
    ]) {
      expect(redactWorkflowModeFromConfigOptions(state)).toBe(state);
    }
  });
});

// 【補足】available_commands_update イベントの型。ライブの SSE イベントは
// data.update にラップされた形（WrappedEvent）、永続化されたトランスクリプトでは
// data 直下に置かれた平坦な形（FlatEvent）で現れるため、両方を用意している。
interface CommandsData {
  sessionUpdate: string;
  availableCommands: Array<{ name: string; description: string }>;
}

interface WrappedEvent extends BridgeEvent {
  data: { sessionId: string; update: CommandsData };
}

interface FlatEvent extends BridgeEvent {
  data: CommandsData;
}

function wrappedCommandsEvent(): WrappedEvent {
  return {
    id: 1,
    v: 1,
    type: 'session_update',
    data: {
      sessionId: 'sess-1',
      update: {
        sessionUpdate: 'available_commands_update',
        availableCommands: [
          { name: 'workflows', description: 'Run workflows' },
          { name: 'init', description: 'Initialize' },
        ],
      },
    },
  };
}

function flatCommandsEvent(): FlatEvent {
  return {
    id: 2,
    v: 1,
    type: 'session_update',
    data: {
      sessionUpdate: 'available_commands_update',
      availableCommands: [
        { name: 'workflows', description: 'Run workflows' },
        { name: 'init', description: 'Initialize' },
      ],
    },
  };
}

// 【補足】単一のブリッジイベントに対する redact。コマンド一覧更新と設定オプション更新の両方を扱う。
describe('redactWorkflowsFromAvailableCommandsEvent', () => {
  // 【補足】config_option_update イベントでも、ラップ形・平坦形の両方で workflow_mode を除去し、
  // 元の update オブジェクトは変更しない（複数クライアントに共有されるイベントのため）。
  it.each([false, true])(
    'redacts mode updates (wrapped: %s) without changing shared events',
    (wrapped) => {
      const update = {
        sessionUpdate: 'config_option_update',
        configOptions,
        _meta: { marker: 'keep' },
      };
      const event = {
        v: 1,
        type: 'session_update',
        data: wrapped ? { sessionId: 's', update } : update,
      };
      const shaped = redactWorkflowsFromAvailableCommandsEvent(event);
      const expectedUpdate = {
        ...update,
        configOptions: [configOptions[0], configOptions[2]],
      };
      expect(shaped.data).toEqual(
        wrapped ? { sessionId: 's', update: expectedUpdate } : expectedUpdate,
      );
      expect(update.configOptions).toHaveLength(3);
    },
  );

  // 【補足】ラップ形のコマンド一覧から workflows を除去し、元イベントは 2 件のまま。
  it('removes workflows from wrapped frames without mutating the source', () => {
    const event = wrappedCommandsEvent();
    const shaped = redactWorkflowsFromAvailableCommandsEvent(event);

    expect(shaped.data.update.availableCommands).toEqual([
      { name: 'init', description: 'Initialize' },
    ]);
    expect(event.data.update.availableCommands).toHaveLength(2);
  });

  // 【補足】永続化トランスクリプト由来の平坦形でも除去できる。
  it('removes workflows from flat persisted-transcript frames', () => {
    const shaped =
      redactWorkflowsFromAvailableCommandsEvent(flatCommandsEvent());

    expect(shaped.data.availableCommands).toEqual([
      { name: 'init', description: 'Initialize' },
    ]);
  });

  // 【補足】無関係なイベント（メッセージ片など）は同じ参照のまま素通しする（余計なコピーをしない）。
  it('passes through unrelated frames unchanged', () => {
    const event: BridgeEvent = {
      id: 3,
      v: 1,
      type: 'session_update',
      data: {
        sessionId: 'sess-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'hi' },
        },
      },
    };

    expect(redactWorkflowsFromAvailableCommandsEvent(event)).toBe(event);
  });

  // 【補足】workflows を含まないコマンド一覧イベントも同じ参照のまま返す。
  it('passes through command frames without workflows unchanged', () => {
    const event = wrappedCommandsEvent();
    event.data.update.availableCommands = [
      { name: 'init', description: 'Initialize' },
    ];

    expect(redactWorkflowsFromAvailableCommandsEvent(event)).toBe(event);
  });
});

// 【補足】セッション再接続時に送る再生用配列（compactedReplay / liveJournal / lifecycleReplay）と
// state をまとめて redact する関数のテスト。
describe('redactWorkflowsFromReplayArrays', () => {
  // 【補足】state と 3 種類の再生配列のすべてで workflow_mode が除去される。再生配列を持たず
  // state だけのオブジェクトでも state は redact される。
  it('redacts state and every replay lane, including state without replay arrays', () => {
    const update: BridgeEvent = {
      v: 1,
      type: 'session_update',
      data: { sessionUpdate: 'config_option_update', configOptions },
    };
    const session = {
      state: { configOptions },
      compactedReplay: [update],
      liveJournal: [update],
      lifecycleReplay: [update],
    };
    const expected = [configOptions[0], configOptions[2]];
    const shaped = redactWorkflowsFromReplayArrays(session);
    expect(shaped.state.configOptions).toEqual(expected);
    for (const lane of [
      shaped.compactedReplay,
      shaped.liveJournal,
      shaped.lifecycleReplay,
    ]) {
      expect(lane[0].data).toEqual({
        sessionUpdate: 'config_option_update',
        configOptions: expected,
      });
    }
    expect(
      redactWorkflowsFromReplayArrays({ state: session.state }).state
        .configOptions,
    ).toEqual(expected);
    expect(session.state.configOptions).toHaveLength(3);
  });

  // 【補足】ラップ形・平坦形が混在した再生配列でも除去でき、元のイベントは変更されない。
  it('redacts both replay arrays without mutating them', () => {
    const compactedEvent = wrappedCommandsEvent();
    const journalEvent = flatCommandsEvent();
    const session = {
      sessionId: 'sess-1',
      compactedReplay: [compactedEvent],
      liveJournal: [journalEvent],
    };
    const shaped = redactWorkflowsFromReplayArrays(session);

    expect(
      (shaped.compactedReplay[0] as WrappedEvent).data.update.availableCommands,
    ).toEqual([{ name: 'init', description: 'Initialize' }]);
    expect((shaped.liveJournal[0] as FlatEvent).data.availableCommands).toEqual(
      [{ name: 'init', description: 'Initialize' }],
    );
    expect(compactedEvent.data.update.availableCommands).toHaveLength(2);
    expect(journalEvent.data.availableCommands).toHaveLength(2);
  });

  // 【補足】再生配列も state も無ければ入力と同じ参照を返す。
  it('returns its input unchanged when no replay arrays are present', () => {
    const session = { sessionId: 'sess-1', compactedReplay: undefined };
    expect(redactWorkflowsFromReplayArrays(session)).toBe(session);
  });
});
