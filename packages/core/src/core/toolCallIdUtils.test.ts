/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Content, FunctionCall, Part } from '@google/genai';
import {
  collectToolCallIdsFromHistory,
  dedupeToolCallsById,
  getCachedToolCallFingerprint,
  getFunctionCallFingerprint,
  getProviderToolCallId,
  getToolCallFingerprint,
  isReplayOfHandledToolCall,
  normalizeModelToolCallIds,
  PROVIDER_TOOL_CALL_ID_METADATA,
  recordHandledToolCall,
  reserveModelToolCallId,
} from './toolCallIdUtils.js';
import {
  markToolCallArgumentsIncomplete,
  toolCallArgumentsWereIncomplete,
} from './incomplete-tool-call-args.js';

// 【補足】このファイルの役割: toolCallIdUtils.ts のユニットテスト。
// LLM が返すツール呼び出し ID（functionCall.id）の正規化（衝突時の `__qwen_dup_N` 付与・ID 欠落時の
// `call_qwen_N` 生成・同一ターン内の重複除去）と、処理済み呼び出しの「再送（replay）」検出用フィンガープリントを検証する。
// 本体は主に llm-chat.ts（ストリーム受信時の ID 正規化）と agents/runtime/agent-core.ts・
// packages/cli/src/nonInteractiveCli.ts（再送検出）から使われる。ID が衝突すると tool_use と tool_result の
// 対応が壊れてプロバイダーが API エラーを返すため、ここの規則は会話継続の正しさに直結する。

describe('toolCallIdUtils', () => {
  // 【補足】ID 正規化の中心ケース。前ターンの履歴で 'dup_id_0001' が使用済みの状態で、
  // 同じ ID の呼び出しが同一応答内に 2 回来た場合に:
  // 1. 1 件目は別ターンとの衝突なので 'dup_id_0001__qwen_dup_2' に改名され、元 ID が partMetadata に残る
  // 2. 2 件目は同一ターン内の重複（再送）として捨てられる
  // 3. getProviderToolCallId() で元のプロバイダー ID が取れる
  // 4. 正規化後の履歴だけ（圧縮で元の呼び出しが消えた状態）から ID を集めても、partMetadata の元 ID が
  //    使用済み扱いになるので、次の予約は '_3' になる（'dup_id_0001' がそのまま再利用されない）
  it('suffixes cross-turn duplicate ids and drops same-turn replays', () => {
    const history: Content[] = [
      {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: 'dup_id_0001',
              name: 'read_file',
              args: { file_path: 'a.ts' },
            },
          },
        ],
      },
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'dup_id_0001',
              name: 'read_file',
              response: { output: 'A' },
            },
          },
        ],
      },
    ];
    const seenIds = collectToolCallIdsFromHistory(history);
    const turnRawIds = new Set<string>();
    const parts: Part[] = [
      {
        functionCall: {
          id: 'dup_id_0001',
          name: 'read_file',
          args: { file_path: 'b.ts' },
        },
      },
      {
        functionCall: {
          id: 'dup_id_0001',
          name: 'read_file',
          args: { file_path: 'b.ts' },
        },
      },
      { text: 'done' },
    ];

    const normalized = normalizeModelToolCallIds(parts, seenIds, turnRawIds);

    expect(normalized).toEqual([
      {
        functionCall: {
          id: 'dup_id_0001__qwen_dup_2',
          name: 'read_file',
          args: { file_path: 'b.ts' },
        },
        partMetadata: { [PROVIDER_TOOL_CALL_ID_METADATA]: 'dup_id_0001' },
      },
      { text: 'done' },
    ]);
    expect(getProviderToolCallId(normalized[0]!.functionCall!)).toBe(
      'dup_id_0001',
    );
    expect(seenIds.has('dup_id_0001__qwen_dup_2')).toBe(true);
    const compactedIds = collectToolCallIdsFromHistory([
      { role: 'model', parts: normalized },
    ]);
    expect(reserveModelToolCallId('dup_id_0001', compactedIds, new Map())).toBe(
      'dup_id_0001__qwen_dup_3',
    );
  });

  // 【補足】ID を返さないプロバイダー向けに、未使用の 'call_qwen_N' を順に生成すること
  // （'call_qwen_1' は使用済みなので 2, 3 から）。生成 ID の場合は元のプロバイダー ID は undefined。
  it('generates stable non-empty ids for missing functionCall ids', () => {
    const seenIds = new Set<string>(['call_qwen_1']);

    const normalized = normalizeModelToolCallIds(
      [
        { functionCall: { name: 'first', args: {} } },
        { functionCall: { name: 'second', args: {} } },
      ],
      seenIds,
      new Set<string>(),
    );

    expect(normalized.map((part) => part.functionCall?.id)).toEqual([
      'call_qwen_2',
      'call_qwen_3',
    ]);
    expect(
      normalized.map((part) => getProviderToolCallId(part.functionCall!)),
    ).toEqual([undefined, undefined]);
  });

  // 【補足】ストリームが途中で切れて引数が不完全だったことを示す隠しマーカー（incomplete-tool-call-args.ts）が、
  // ID 正規化で functionCall を作り直した後も引き継がれること、かつ列挙可能なキーには現れないことを確認する。
  it('carries the incomplete-arguments marker across normalization', () => {
    const parts: Part[] = [
      { functionCall: { id: 'call-1', name: 'write_file', args: {} } },
      { functionCall: { name: 'read_file', args: {} } },
    ];
    markToolCallArgumentsIncomplete([parts[0]!]);

    const normalized = normalizeModelToolCallIds(
      parts,
      new Set<string>(),
      new Set<string>(),
    );

    // The marker is non-enumerable, so the `{ ...functionCall, id }` rebuild
    // drops it unless it is re-attached — and without it both scheduler
    // consumers of `hadIncompleteArguments` are unreachable (#12970).
    //
    // 日本語
    // マーカーは列挙不可（non-enumerable）なので、`{ ...functionCall, id }` で作り直すと
    // 付け直さない限り消えてしまう。消えると、スケジューラーで `hadIncompleteArguments` を
    // 参照する 2 か所の処理に到達できなくなる（#12970）。
    expect(toolCallArgumentsWereIncomplete(normalized[0]!.functionCall!)).toBe(
      true,
    );
    expect(toolCallArgumentsWereIncomplete(normalized[1]!.functionCall!)).toBe(
      false,
    );
    // Still invisible to enumeration, so it cannot leak into history or a log.
    // 引き継いだ後も列挙では見えないので、履歴やログに漏れ出すことはない。
    expect(Object.keys(normalized[0]!.functionCall!)).toEqual([
      'id',
      'name',
      'args',
    ]);
  });

  // 【補足】reserveModelToolCallId() は、ツール呼び出しの受信完了前（準備中通知の段階）に正規化 ID を先に確保する。
  // 未使用の ID ならそのまま予約され、予約表（reservedIds）と使用済み集合（usedIds）の両方に記録されること。
  it('reserves a fresh model tool call id', () => {
    const usedIds = new Set<string>();
    const reservedIds = new Map<string, string>();

    expect(reserveModelToolCallId('call-1', usedIds, reservedIds)).toBe(
      'call-1',
    );
    expect(reservedIds.get('call-1')).toBe('call-1');
    expect(usedIds.has('call-1')).toBe(true);
  });

  // 【補足】同じ生 ID を何度予約しても同じ正規化 ID が返り、使用済み ID が余分に増えないこと
  // （ストリームの各チャンクで繰り返し予約されても安定している必要がある）。
  it('returns the same id when reserving a raw id repeatedly', () => {
    const usedIds = new Set<string>(['call-1']);
    const reservedIds = new Map<string, string>();

    const first = reserveModelToolCallId('call-1', usedIds, reservedIds);
    const second = reserveModelToolCallId('call-1', usedIds, reservedIds);

    expect(first).toBe('call-1__qwen_dup_2');
    expect(second).toBe(first);
    expect([...usedIds]).toEqual(['call-1', 'call-1__qwen_dup_2']);
  });

  // 【補足】事前予約した正規化 ID が、後で normalizeModelToolCallIds() に reservedIds を渡したときに
  // そのまま使われること（準備中通知で UI に出した ID と最終的な ID が一致することを保証する）。
  it('normalizes a colliding raw id to its reserved suffixed id', () => {
    const usedIds = new Set<string>(['call-1']);
    const reservedIds = new Map<string, string>();
    const reservedId = reserveModelToolCallId('call-1', usedIds, reservedIds);

    const normalized = normalizeModelToolCallIds(
      [
        {
          functionCall: { id: 'call-1', name: 'read_file', args: {} },
        },
      ],
      usedIds,
      new Set<string>(),
      reservedIds,
    );

    expect(reservedId).toBe('call-1__qwen_dup_2');
    expect(normalized[0]?.functionCall?.id).toBe(reservedId);
    expect(getProviderToolCallId(normalized[0]!.functionCall!)).toBe('call-1');
  });

  // 【補足】dedupeToolCallsById(): 同じ ID の 2 件目以降を除き、ID の無い呼び出しはすべて残すこと。
  it('deduplicates direct function call batches by id', () => {
    const calls = [
      { id: 'call_1', name: 'read_file', args: { file_path: 'a.ts' } },
      { id: 'call_1', name: 'read_file', args: { file_path: 'a.ts' } },
      { id: 'call_2', name: 'read_file', args: { file_path: 'b.ts' } },
      { name: 'missing_id', args: {} },
      { name: 'missing_id_again', args: {} },
    ];

    expect(dedupeToolCallsById(calls)).toEqual([
      calls[0],
      calls[2],
      calls[3],
      calls[4],
    ]);
  });

  // 【補足】再送検出: 「同じプロバイダー ID」かつ「（ツール名, 引数）のフィンガープリントが一致」の場合だけ
  // 処理済み呼び出しの再送とみなす。ID が 1 応答内でしか一意でないプロバイダーは別の呼び出しに ID を使い回すため、
  // ID だけで判定すると正当な呼び出しを誤ってスキップしてしまう。
  describe('replay detection fingerprints', () => {
    // 【補足】ID・名前・引数がすべて一致した場合のみ true。引数違い・ツール名違い・ID 違いはいずれも false。
    it('treats a handled id as a replay only when name and args match', () => {
      const handled = new Map<string, string>();
      recordHandledToolCall(
        handled,
        'shell_0',
        getToolCallFingerprint('run_shell_command', { command: 'ls -la' }),
      );

      expect(
        isReplayOfHandledToolCall(
          handled,
          'shell_0',
          getToolCallFingerprint('run_shell_command', { command: 'ls -la' }),
        ),
      ).toBe(true);
      expect(
        isReplayOfHandledToolCall(
          handled,
          'shell_0',
          getToolCallFingerprint('run_shell_command', {
            command: 'git status',
          }),
        ),
      ).toBe(false);
      expect(
        isReplayOfHandledToolCall(
          handled,
          'shell_0',
          getToolCallFingerprint('read_file', { command: 'ls -la' }),
        ),
      ).toBe(false);
      expect(
        isReplayOfHandledToolCall(
          handled,
          'shell_1',
          getToolCallFingerprint('run_shell_command', { command: 'ls -la' }),
        ),
      ).toBe(false);
    });

    // 【補足】フィンガープリントは引数オブジェクトのキー順に依存せず、値が違えば異なること。
    it('ignores argument key order in fingerprints', () => {
      expect(getToolCallFingerprint('edit', { a: 1, b: [2, 3] })).toBe(
        getToolCallFingerprint('edit', { b: [2, 3], a: 1 }),
      );
      expect(getToolCallFingerprint('edit', { a: 1 })).not.toBe(
        getToolCallFingerprint('edit', { a: 2 }),
      );
    });

    // 【補足】getCachedToolCallFingerprint() は保持オブジェクト（carrier）ごとに WeakMap でキャッシュし、
    // 2 回目以降は再計算しないこと。後から引数を書き換えてもキャッシュ値が返ることで「再計算していない」ことを確かめる。
    it('caches the fingerprint per carrier object, hashing args once', () => {
      const request = {
        name: 'run_shell_command',
        args: { command: 'echo once' },
      };
      const first = getCachedToolCallFingerprint(
        request,
        request.name,
        request.args,
      );
      expect(first).toBe(
        getToolCallFingerprint('run_shell_command', { command: 'echo once' }),
      );

      // Mutating the args afterwards must not change the cached identity:
      // the cache assumes a carrier's call identity never changes, so the
      // second lookup is a pure cache hit with no re-hash.
      //
      // 日本語
      // 後から引数を書き換えても、キャッシュされた同一性は変わってはならない。
      // キャッシュは保持オブジェクトの呼び出し内容が変わらないことを前提としているので、
      // 2 回目の参照は再ハッシュなしの純粋なキャッシュヒットになる。
      request.args.command = 'echo mutated';
      expect(
        getCachedToolCallFingerprint(request, request.name, request.args),
      ).toBe(first);
    });

    // 【補足】FunctionCall 自身をキーにする簡易版 getFunctionCallFingerprint() も同様にキャッシュが効くこと。
    it('serves getFunctionCallFingerprint cache hits without rehashing', () => {
      const functionCall: FunctionCall = {
        id: 'call_cache',
        name: 'write_file',
        args: { file_path: 'a.ts', content: 'original' },
      };

      const first = getFunctionCallFingerprint(functionCall);
      (functionCall.args as Record<string, unknown>)['content'] = 'mutated';

      expect(getFunctionCallFingerprint(functionCall)).toBe(first);
    });

    // 【補足】recordHandledToolCall() は「最初に記録したものを優先」: 同じ ID で後から別の呼び出しを記録しても
    // 上書きされず、再送とみなされるのは最初の呼び出し（'first'）と一致する場合だけであること。
    it('keeps the first occurrence when recording a colliding id', () => {
      const handled = new Map<string, string>();
      recordHandledToolCall(
        handled,
        'shell_0',
        getToolCallFingerprint('run_shell_command', { command: 'first' }),
      );
      recordHandledToolCall(
        handled,
        'shell_0',
        getToolCallFingerprint('run_shell_command', { command: 'second' }),
      );

      expect(
        isReplayOfHandledToolCall(
          handled,
          'shell_0',
          getToolCallFingerprint('run_shell_command', { command: 'first' }),
        ),
      ).toBe(true);
      expect(
        isReplayOfHandledToolCall(
          handled,
          'shell_0',
          getToolCallFingerprint('run_shell_command', { command: 'second' }),
        ),
      ).toBe(false);
    });
  });
});
