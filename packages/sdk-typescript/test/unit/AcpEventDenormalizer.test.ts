/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach } from 'vitest';
import {
  denormalizeAcpNotification,
  filterEventsBySession,
  _resetSyntheticIdCounter,
  type JsonRpcNotification,
} from '../../src/daemon/AcpEventDenormalizer.js';
import type { DaemonEvent } from '../../src/daemon/types.js';

// 【補足】このファイルの役割: src/daemon/AcpEventDenormalizer.ts のユニットテスト。
// ACP（JSON-RPC 2.0）で届く通知を SDK 共通の DaemonEvent 形式に変換する
// denormalizeAcpNotification() と、イベント列をセッション単位で絞り込む
// filterEventsBySession() を検証する。変換処理は AcpWsTransport.ts / AcpHttpTransport.ts が
// 受信通知ごとに使うため、ここが壊れると ACP 経由のイベントが UI に届かなくなる。

// 【補足】ACP 通知には連番 ID が無いので、変換時に合成 ID（synthetic id）を 1 から採番している。
// テストごとに ID が 1 から始まるよう、毎回カウンタをリセットする。
beforeEach(() => {
  _resetSyntheticIdCounter();
});

// ---------------------------------------------------------------------------
// denormalizeAcpNotification
// denormalizeAcpNotification（ACP 通知 → DaemonEvent 変換）のテスト
// ---------------------------------------------------------------------------

describe('denormalizeAcpNotification', () => {
  // 【補足】旧形式（params に type と data を直接持つ）の session/update を変換できること。
  // 合成 ID は 1、プロトコルバージョン v は 1 になる。
  it('converts session/update with type and data', () => {
    const notification: JsonRpcNotification = {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        type: 'session_update',
        data: { sessionId: 's1', content: 'hello' },
      },
    };
    const event = denormalizeAcpNotification(notification);
    expect(event).toBeDefined();
    expect(event!.type).toBe('session_update');
    expect(event!.data).toEqual({ sessionId: 's1', content: 'hello' });
    expect(event!.id).toBe(1);
    expect(event!.v).toBe(1);
  });

  it('converts session/update using params as data when data is missing', () => {
    const notification: JsonRpcNotification = {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        type: 'session_update',
        sessionId: 's2',
      },
    };
    const event = denormalizeAcpNotification(notification);
    expect(event).toBeDefined();
    expect(event!.type).toBe('session_update');
    // data falls back to the full params object.
    // data が無い場合は params オブジェクト全体が data として使われる。
    expect(event!.data).toEqual({
      type: 'session_update',
      sessionId: 's2',
    });
  });

  it('converts session/update with nested update.sessionUpdate (current daemon format)', () => {
    // This is the shape the daemon actually sends:
    //   { method: "session/update", params: { sessionId, update: { sessionUpdate: "<type>", ...data } } }
    // デーモンが実際に送ってくる形は上記のとおり。
    // 【補足】イベント種別は params.update.sessionUpdate に入っている（現行の ACP 形式）。
    const notification: JsonRpcNotification = {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 's1',
        update: {
          sessionUpdate: 'assistant.text.delta',
          content: { text: 'Hello' },
          _meta: { serverTimestamp: 12345 },
        },
      },
    };
    const event = denormalizeAcpNotification(notification);
    expect(event).toBeDefined();
    expect(event!.type).toBe('assistant.text.delta');
    // data is the update object with sessionId merged in.
    // data は update オブジェクトに sessionId を合成（マージ）したもの。
    expect(event!.data).toEqual({
      sessionUpdate: 'assistant.text.delta',
      content: { text: 'Hello' },
      _meta: { serverTimestamp: 12345 },
      sessionId: 's1',
    });
    // _meta is extracted from the update object.
    // _meta は update オブジェクトから取り出される。
    expect(event!._meta).toEqual({ serverTimestamp: 12345 });
  });

  // 【補足】種別（type）が判別できない通知は、不正なイベントとして捨てる（undefined）。
  it('returns undefined for session/update without a type field', () => {
    const notification: JsonRpcNotification = {
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 's1' },
    };
    expect(denormalizeAcpNotification(notification)).toBeUndefined();
  });

  it('returns undefined for session/update with empty type', () => {
    const notification: JsonRpcNotification = {
      jsonrpc: '2.0',
      method: 'session/update',
      params: { type: '' },
    };
    expect(denormalizeAcpNotification(notification)).toBeUndefined();
  });

  // 【補足】_qwen/notify は Qwen 独自拡張の通知（ワークスペース初期化など）。
  // 先頭が `_` のメソッドは ACP の拡張用名前空間の慣習。
  it('converts _qwen/notify', () => {
    const notification: JsonRpcNotification = {
      jsonrpc: '2.0',
      method: '_qwen/notify',
      params: {
        type: 'workspace_initialized',
        data: { cwd: '/tmp' },
      },
    };
    const event = denormalizeAcpNotification(notification);
    expect(event).toBeDefined();
    expect(event!.type).toBe('workspace_initialized');
    expect(event!.data).toEqual({ cwd: '/tmp' });
  });

  // 【補足】デーモンは種別を `type` ではなく `kind` に入れて送ることがあるので、それも拾えること。
  it('converts a _qwen/notify tagged with `kind` (as the daemon sends it)', () => {
    const notification: JsonRpcNotification = {
      jsonrpc: '2.0',
      method: '_qwen/notify',
      params: {
        kind: 'state_resync_required',
        data: { reason: 'ring_evicted' },
      },
    };
    const event = denormalizeAcpNotification(notification);
    expect(event?.type).toBe('state_resync_required');
  });

  // 【補足】type が空文字のとき、イベントを捨てずに kind へフォールバックすることの回帰テスト。
  // （M3w6i はレビュー指摘の識別子と思われる【推測】）
  it('falls back to `kind` when `type` is an empty string, not dropping the event (M3w6i)', () => {
    const notification: JsonRpcNotification = {
      jsonrpc: '2.0',
      method: '_qwen/notify',
      params: { type: '', kind: 'replay_complete', data: {} },
    };
    const event = denormalizeAcpNotification(notification);
    expect(event?.type).toBe('replay_complete');
  });

  // 【補足】memory_changed のような snake_case のメソッド名は、ワークスペース単位の通知として
  // メソッド名そのものを type にし、params を data にする。
  it('converts workspace-scoped snake_case methods', () => {
    const notification: JsonRpcNotification = {
      jsonrpc: '2.0',
      method: 'memory_changed',
      params: { file: 'CLAUDE.md' },
    };
    const event = denormalizeAcpNotification(notification);
    expect(event).toBeDefined();
    expect(event!.type).toBe('memory_changed');
    expect(event!.data).toEqual({ file: 'CLAUDE.md' });
  });

  // 【補足】「名前空間/イベント名」形式のメソッドは、`/` の後ろ（イベント名）を type に使う。
  it('converts namespace/event methods, using the event part as type', () => {
    const notification: JsonRpcNotification = {
      jsonrpc: '2.0',
      method: 'workspace/agent_changed',
      params: { agentId: 'a1' },
    };
    const event = denormalizeAcpNotification(notification);
    expect(event).toBeDefined();
    expect(event!.type).toBe('agent_changed');
  });

  // 【補足】`_` も `/` も含まない（ping など）メソッドはイベントとして扱わない。
  it('returns undefined for unrecognized methods without _ or /', () => {
    const notification: JsonRpcNotification = {
      jsonrpc: '2.0',
      method: 'ping',
      params: {},
    };
    expect(denormalizeAcpNotification(notification)).toBeUndefined();
  });

  // 【補足】合成 ID が単調増加（1, 2, ...）すること。UI 側は ID で順序や重複を判断するため重要。
  it('produces monotonically increasing synthetic ids', () => {
    const n1: JsonRpcNotification = {
      jsonrpc: '2.0',
      method: 'session/update',
      params: { type: 'a', data: {} },
    };
    const n2: JsonRpcNotification = {
      jsonrpc: '2.0',
      method: 'session/update',
      params: { type: 'b', data: {} },
    };
    const e1 = denormalizeAcpNotification(n1);
    const e2 = denormalizeAcpNotification(n2);
    expect(e1!.id).toBe(1);
    expect(e2!.id).toBe(2);
  });

  it('preserves _meta when present as a plain object', () => {
    const notification: JsonRpcNotification = {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        type: 'test',
        data: {},
        _meta: { custom: 'value' },
      },
    };
    const event = denormalizeAcpNotification(notification);
    expect(event!._meta).toEqual({ custom: 'value' });
  });

  // 【補足】originatorClientId は「その変更を起こしたクライアント」の ID。
  // 自分が起こした変更のエコーを UI 側で区別するのに使われる。
  it('preserves originatorClientId when present', () => {
    const notification: JsonRpcNotification = {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        type: 'test',
        data: {},
        originatorClientId: 'client-42',
      },
    };
    const event = denormalizeAcpNotification(notification);
    expect(event!.originatorClientId).toBe('client-42');
  });

  // 【補足】params が無くても例外にならず、data は空オブジェクトになること。
  it('handles missing params gracefully', () => {
    const notification: JsonRpcNotification = {
      jsonrpc: '2.0',
      method: 'memory_changed',
    };
    const event = denormalizeAcpNotification(notification);
    expect(event).toBeDefined();
    expect(event!.type).toBe('memory_changed');
    expect(event!.data).toEqual({});
  });
});

// ---------------------------------------------------------------------------
// filterEventsBySession
// filterEventsBySession（セッションによる絞り込み）のテスト
// ---------------------------------------------------------------------------
// 【補足】規則: data.sessionId が指定セッションと一致するものと、sessionId を持たない
// （ワークスペース全体向け、または data がオブジェクトでない）イベントを通す。
// 他セッションのイベントだけを除外する。戻り値はジェネレーターなので [...] で配列化している。

describe('filterEventsBySession', () => {
  const events: DaemonEvent[] = [
    { id: 1, v: 1, type: 'a', data: { sessionId: 'sess-1' } },
    { id: 2, v: 1, type: 'b', data: { sessionId: 'sess-2' } },
    { id: 3, v: 1, type: 'c', data: {} }, // workspace-scoped （ワークスペース単位のイベント）
    { id: 4, v: 1, type: 'd', data: { sessionId: 'sess-1' } },
    { id: 5, v: 1, type: 'e', data: 'string-data' }, // non-record data （data がオブジェクトでない）
  ];

  it('yields events matching the specified session', () => {
    const filtered = [...filterEventsBySession(events, 'sess-1')];
    expect(filtered.map((e) => e.type)).toEqual(['a', 'c', 'd', 'e']);
  });

  it('filters out events from other sessions', () => {
    const filtered = [...filterEventsBySession(events, 'sess-1')];
    expect(filtered.find((e) => e.type === 'b')).toBeUndefined();
  });

  it('passes through workspace-scoped events (no sessionId)', () => {
    const filtered = [...filterEventsBySession(events, 'sess-2')];
    expect(filtered.map((e) => e.type)).toEqual(['b', 'c', 'e']);
  });

  it('passes through events with non-record data', () => {
    const filtered = [...filterEventsBySession(events, 'sess-1')];
    expect(filtered.find((e) => e.type === 'e')).toBeDefined();
  });

  it('handles empty input', () => {
    const filtered = [...filterEventsBySession([], 'sess-1')];
    expect(filtered).toEqual([]);
  });
});
