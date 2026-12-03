/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { runTranscriptSteps } from './cooperative.js';
import { beginResumeRead } from './resume-read-budget.js';
import { describe, expect, it, vi } from 'vitest';
import type { TranscriptMessage } from '../../protocol/transcript/entry.js';
import {
  computeLeafUuids,
  resolveTranscriptChain,
  resolveTranscriptChainSteps,
  type TranscriptGraphView,
} from './graph-resolver.js';

// 【補足】このファイルの役割: graph-resolver.ts（transcript のメッセージグラフから「現在の会話チェーン」を求める処理）の単体テスト。
// transcript の各メッセージは parentUuid で親を指すため、全体は木（分岐あり）になる。
// resolveTranscriptChain(graph, leafUuid?) は末端（leaf）から親をたどって根までのメッセージ列を返し、
// computeLeafUuids は会話の末端候補を求める。どちらも resume（セッション再開）や Rewind の土台になる。
// 検証している主なルール:
//   - leaf 未指定なら既定の末端（最新）、null 指定なら「空の会話」、存在しない uuid 指定はエラー
//   - system メッセージ（警告など）は会話の末端とみなさず、直近の user/assistant 祖先に正規化する
//   - 親が欠けた（壊れた）チェーンは、5 秒以内の直前メッセージで補う（sidechain は跨がない）
//   - 大きなグラフでも共有祖先を何度もたどらない（計算量）・途中で中断できる
//
// 【補足】ユーザーメッセージを作るヘルパー。timestamp 省略時は 'old-user' だけ 0 秒、それ以外は 1 秒にして新旧を区別する。
// isSidechain はサブエージェント等の脇道（本筋の会話ではない）メッセージを示すフラグ。
function user(
  uuid: string,
  parentUuid: string | null,
  timestamp = `2026-08-04T00:00:0${uuid === 'old-user' ? '0' : '1'}.000Z`,
  isSidechain = false,
): TranscriptMessage {
  return {
    type: 'user',
    uuid,
    parentUuid,
    isSidechain,
    timestamp,
    cwd: '/workspace',
    sessionId: 'session-1',
    userType: 'external',
    version: '1.0.0',
    message: { role: 'user', content: uuid },
  };
}

// 【補足】system メッセージ（警告や情報表示など、会話の本筋ではない記録）を作るヘルパー。
function system(
  uuid: string,
  parentUuid: string | null,
  timestamp: string,
): TranscriptMessage {
  return {
    type: 'system',
    subtype: 'informational',
    content: uuid,
    level: 'info',
    isMeta: false,
    uuid,
    parentUuid,
    isSidechain: false,
    timestamp,
    cwd: '/workspace',
    sessionId: 'session-1',
    userType: 'external',
    version: '1.0.0',
  };
}

// 【補足】stop_reason が null・内容が空の、応答途中（未完了）のアシスタントメッセージを作るヘルパー。
function incompleteAssistant(
  uuid: string,
  parentUuid: string | null,
  timestamp: string,
): TranscriptMessage {
  return {
    type: 'assistant',
    uuid,
    parentUuid,
    isSidechain: false,
    timestamp,
    cwd: '/workspace',
    sessionId: 'session-1',
    userType: 'external',
    version: '1.0.0',
    message: {
      type: 'message',
      role: 'assistant',
      stop_sequence: null,
      container: null,
      context_management: null,
      id: `${uuid}-message`,

      model: 'test-model',
      stop_reason: null,

      content: [],
    },
  };
}

// 【補足】メッセージ配列から TranscriptGraphView（uuid → メッセージ、uuid → ファイル内の順番 の 2 つの Map）を作る。
// ...messages は可変長引数（Java の String... と同じ）。
function graphOf(...messages: TranscriptMessage[]): TranscriptGraphView {
  return {
    messagesByUuid: new Map(messages.map((message) => [message.uuid, message])),
    orderByUuid: new Map(
      messages.map((message, order) => [message.uuid, order]),
    ),
  };
}

describe('resolveTranscriptChain', () => {
  // 【補足】leaf を指定しなければ最新のメッセージ、指定すれば（古いものでも）その uuid を末端として使うことを確認する。
  it('uses the default leaf only when no explicit leaf is provided', () => {
    const oldUser = user('old-user', null);
    const latestUser = user('latest-user', oldUser.uuid);
    const graph = graphOf(oldUser, latestUser);

    expect(resolveTranscriptChain(graph).leafUuid).toBe(latestUser.uuid);
    expect(resolveTranscriptChain(graph, oldUser.uuid).leafUuid).toBe(
      oldUser.uuid,
    );
  });

  // 【補足】null の明示は「会話を最初まで巻き戻した」状態を表し、メッセージが空の結果になる。
  it('treats an explicit null leaf as an empty active conversation', () => {
    const graph = graphOf(user('latest-user', null));

    expect(resolveTranscriptChain(graph, null)).toEqual({
      messages: [],
      diagnostics: [],
    });
  });

  // 【補足】記録された末端 uuid がグラフに無いのはデータ不整合なので、黙って別の末端を選ばずエラーにする。
  it('rejects an explicit leaf UUID that is absent from a non-empty graph', () => {
    const graph = graphOf(user('latest-user', null));

    expect(() => resolveTranscriptChain(graph, 'missing')).toThrowError(
      expect.objectContaining({
        code: 'TRANSCRIPT_ACTIVE_LEAF_INVALID',
        leafUuid: 'missing',
      }),
    );
  });

  // 【補足】空のグラフでも、存在しない uuid の指定はエラー、null の指定は空の会話として正常に扱う。
  it('rejects an explicit leaf UUID when the graph is empty', () => {
    const graph = graphOf();

    expect(() => resolveTranscriptChain(graph, 'missing')).toThrowError(
      expect.objectContaining({ code: 'TRANSCRIPT_ACTIVE_LEAF_INVALID' }),
    );
    expect(resolveTranscriptChain(graph, null)).toEqual({
      messages: [],
      diagnostics: [],
    });
  });

  // 【補足】root → warning → duration（system が 2 つ続く）の場合、会話の末端は root とみなされるが、
  // duration を末端に指定したときは root 以降の system メッセージも結果に含める（表示上失われないように）。
  it('normalizes a system leaf to its user ancestor and retains its system descendants', () => {
    const root = user('root-user', null, '2026-08-04T00:00:00.000Z');
    const warning = system('warning', root.uuid, '2026-08-04T00:00:01.000Z');
    const duration = system(
      'duration',
      warning.uuid,
      '2026-08-04T00:00:02.000Z',
    );
    const graph = graphOf(root, warning, duration);

    expect(computeLeafUuids(graph)).toEqual(new Set([root.uuid]));
    expect(resolveTranscriptChain(graph, duration.uuid)).toMatchObject({
      leafUuid: root.uuid,
      messages: [root, warning, duration],
      diagnostics: [],
    });
  });

  // 【補足】親が存在しない（宙に浮いた）system メッセージが末端に指定された場合は、正常な会話の末端（healthy）にフォールバックする。
  it('falls back to a healthy conversation leaf when a system leaf has no user or assistant ancestor', () => {
    const healthy = user('healthy-user', null, '2026-08-04T00:00:00.000Z');
    const warning = system(
      'dangling-warning',
      'missing-parent',
      '2026-08-04T00:00:10.000Z',
    );
    const graph = graphOf(healthy, warning);

    expect(resolveTranscriptChain(graph, warning.uuid)).toMatchObject({
      leafUuid: healthy.uuid,
      messages: [healthy],
      diagnostics: [],
    });
  });

  // 【補足】root の子に「未完了アシスタント」と「system 警告」の 2 分岐がある場合、system 分岐を経由して root を末端と
  // みなしてはいけない。末端は未完了アシスタントで、チェーンは root → incomplete になる。
  it('does not expose a conversation parent through a terminal system branch', () => {
    const root = user('root-user', null, '2026-08-04T00:00:00.000Z');
    const incomplete = incompleteAssistant(
      'incomplete-assistant',
      root.uuid,
      '2026-08-04T00:00:01.000Z',
    );
    const warning = system('warning', root.uuid, '2026-08-04T00:00:02.000Z');
    const graph = graphOf(root, incomplete, warning);

    expect(computeLeafUuids(graph)).toEqual(new Set([incomplete.uuid]));
    expect(resolveTranscriptChain(graph)).toMatchObject({
      leafUuid: incomplete.uuid,
      messages: [root, incomplete],
      diagnostics: [],
    });
  });

  // 【補足】親 uuid が見つからないメッセージ（書き込み失敗などで親行が欠落）は、4 秒前の直前メッセージを親とみなして繋ぎ直す。
  it('recovers a missing parent from the nearest earlier message within five seconds', () => {
    const root = user('root-user', null, '2026-08-04T00:00:00.000Z');
    const orphan = user(
      'orphan-user',
      'missing-parent',
      '2026-08-04T00:00:04.000Z',
    );
    const graph = graphOf(root, orphan);

    expect(resolveTranscriptChain(graph, orphan.uuid)).toMatchObject({
      leafUuid: orphan.uuid,
      messages: [root, orphan],
      diagnostics: [],
    });
  });

  // 【補足】6 秒離れていれば推測で繋がず、チェーンを途切れさせて diagnostics に 'broken-chain' を記録する。
  it('does not recover a missing parent outside the five-second window', () => {
    const root = user('root-user', null, '2026-08-04T00:00:00.000Z');
    const orphan = user(
      'orphan-user',
      'missing-parent',
      '2026-08-04T00:00:06.000Z',
    );
    const graph = graphOf(root, orphan);

    expect(resolveTranscriptChain(graph, orphan.uuid)).toMatchObject({
      leafUuid: orphan.uuid,
      messages: [orphan],
      diagnostics: [
        {
          kind: 'broken-chain',
          uuid: orphan.uuid,
          parentUuid: 'missing-parent',
        },
      ],
    });
  });

  // 【補足】時刻が近くても sidechain（脇道）のメッセージを本筋の親として繋ぎ直してはいけない。
  it('does not cross the sidechain boundary during timestamp recovery', () => {
    const sidechainMessage = user(
      'sidechain-user',
      null,
      '2026-08-04T00:00:03.000Z',
      true,
    );
    const orphan = user(
      'orphan-user',
      'missing-parent',
      '2026-08-04T00:00:04.000Z',
    );
    const graph = graphOf(sidechainMessage, orphan);

    expect(resolveTranscriptChain(graph, orphan.uuid)).toMatchObject({
      messages: [orphan],
      diagnostics: [expect.objectContaining({ kind: 'broken-chain' })],
    });
  });
});

describe('shared non-conversation ancestry', () => {
  // 【補足】root → chain-0 → … → chain-(size-1) という長い system の鎖と、その末尾にぶら下がる size 個の system 末端を作る。
  // 素朴に「各末端から根までたどる」と size × size 回の訪問になるグラフで、計算量の退化を検出するために使う。
  function sharedGraph(size: number) {
    const entries = [user('root', null)];
    for (let i = 0; i < size; i++)
      entries.push(
        system(
          `chain-${i}`,
          i ? `chain-${i - 1}` : 'root',
          '2026-08-04T00:00:01.000Z',
        ),
      );
    for (let i = 0; i < size; i++)
      entries.push(
        system(
          `terminal-${i}`,
          `chain-${size - 1}`,
          '2026-08-04T00:00:01.000Z',
        ),
      );
    return graphOf(...entries);
  }

  // 【補足】resolveTranscriptChainSteps はジェネレーター（function*）で処理を小さなステップに分け、
  // runTranscriptSteps（cooperative.ts）が 256 ステップごとにイベントループへ制御を返しつつ中断を確認する（協調的マルチタスク）。
  // 最初の Map.get 呼び出し時に setImmediate で abort を予約し、途中で reason: 'cancelled' として打ち切られることを確認する。
  // 最後に新しい読み取り許可を 100ms 以内に取得できることで、中断後に許可枠が解放されたことも確かめている。
  it('allows cancellation during graph derivation without publishing a chain', async () => {
    const graph = sharedGraph(1000);
    const controller = new AbortController();
    const get = graph.messagesByUuid.get.bind(graph.messagesByUuid);
    vi.spyOn(graph.messagesByUuid, 'get').mockImplementationOnce((uuid) => {
      setImmediate(() => controller.abort());
      return get(uuid);
    });
    const attempt = await beginResumeRead({ signal: controller.signal });
    try {
      await expect(
        runTranscriptSteps(resolveTranscriptChainSteps(graph), attempt),
      ).rejects.toMatchObject({ reason: 'cancelled' });
    } finally {
      attempt.finish();
      vi.restoreAllMocks();
    }
    const next = await beginResumeRead({ limits: { timeoutMs: 100 } });
    next.finish();
  });

  // 【補足】200 個の末端が同じ祖先の鎖を共有していても、祖先の訪問は 1 回ずつで済む（Map.get 呼び出しが 1000 回未満）ことを確認する。
  it('visits shared ancestors only once during leaf selection', () => {
    const graph = sharedGraph(200);
    const get = vi.spyOn(graph.messagesByUuid, 'get');
    expect([...computeLeafUuids(graph)]).toEqual(['root']);
    expect(get.mock.calls.length).toBeLessThan(1000);
  });
});
