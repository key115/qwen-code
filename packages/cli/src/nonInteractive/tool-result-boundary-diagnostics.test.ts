/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: tool-result-boundary-diagnostics.ts（ツール結果の境界診断フック）のユニットテスト。
// ツール結果は「投影（projection: 送信用に変換・切り詰め）」→「ワイヤー（wire: 実際に stdout へ書き出し）」の
// 2 段階を通る。各段階で core の observeToolResultBoundary() が正しい情報（stage・sessionId・toolCallId・
// 送信バイト数・artifact 情報・値）で呼ばれるか、また同じオブジェクトを投影とワイヤーで正しく対応付けられるかを検証する。
// 経路は 2 種類: ACP（IDE 連携の JSON-RPC）と Headless（qwen -p の json / stream-json 出力）。
// 'call-secret' / 'session-secret' という名前は、実運用では ID や内容がログにそのまま出ないことを意識したテストデータ【推測】。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import { LOAD_REPLAY_META_KEY } from '@qwen-code/acp-bridge/bridgeTypes';
import type { ToolResultBoundaryObservation } from '@qwen-code/qwen-code-core';
import type { CLIUserMessage } from './types.js';

// 【補足】vi.hoisted() は vi.mock() と同じくファイル先頭に巻き上げられるため、
// モックファクトリ内から参照する変数はここで作る必要がある（通常の const だと未初期化エラーになる）。
// mockObserveBoundary は既定で true（＝記録対象）を返し、テストごとに false や例外に切り替える。
const { mockObserveBoundary } = vi.hoisted(() => ({
  mockObserveBoundary: vi.fn(
    (_observation: ToolResultBoundaryObservation) => true,
  ),
}));

// 【補足】core パッケージは本物を読み込みつつ（importOriginal）、observeToolResultBoundary だけをモックに差し替える。
// これでテスト対象から core へ渡された引数を検証できる。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@qwen-code/qwen-code-core')>()),
  observeToolResultBoundary: mockObserveBoundary,
}));

// 【補足】テスト対象は vi.mock の後に import する（巻き上げにより実際にはモック適用後に評価される）。
import {
  associateAcpToolResultArtifact,
  observeAcpToolResultProjection,
  observeAcpToolResultWire,
  observeHeadlessJsonToolResultWire,
  observeHeadlessToolResultProjection,
  observeHeadlessToolResultWire,
} from './tool-result-boundary-diagnostics.js';

// 【補足】ACP のツール結果更新（tool_call_update）を作るヘルパー。content 内テキストと rawOutput に同じ text を入れる。
function acpUpdate(text: string, toolCallId = 'call-secret'): SessionUpdate {
  return {
    sessionUpdate: 'tool_call_update',
    toolCallId,
    content: [
      {
        type: 'content',
        content: { type: 'text', text },
      },
    ],
    rawOutput: text,
  };
}

// 【補足】Headless 出力のツール結果メッセージ（role: user の tool_result ブロック 1 つ）を作るヘルパー。
function headlessMessage(
  content: string,
  toolCallId = 'call-secret',
): CLIUserMessage {
  return {
    type: 'user',
    session_id: 'session-secret',
    parent_tool_use_id: null,
    message: {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: toolCallId,
          content,
        },
      ],
    },
  };
}

describe('CLI tool-result boundary diagnostics', () => {
  // 【補足】WeakMap などモジュール内状態はテスト間で共有されるが、モックの呼び出し履歴と戻り値は毎回リセットする。
  beforeEach(() => {
    mockObserveBoundary.mockReset().mockReturnValue(true);
  });

  // 【補足】ACP の基本経路: artifact 関連付け → 投影（input/output の 2 回記録）→ session/update 通知の書き出し（wire）。
  // 確認ポイント:
  // 1. 投影の input / output がそれぞれ記録され、input≠output なので mutated: true
  // 2. associateAcpToolResultArtifact で付けた artifact 情報が全段階に引き継がれる
  // 3. values は遅延評価の関数で渡され、呼ぶと input 側は 'original'、wire 側は 'projected' の値になる
  // 4. wireUtf8Bytes は渡したバイト数 + 1（NDJSON の行末改行分）
  it('correlates ACP projection with the exact direct NDJSON writer frame', () => {
    const input = acpUpdate('original');
    const output = acpUpdate('projected');
    associateAcpToolResultArtifact(input, {
      state: 'reusable',
      kinds: ['file', 'image'],
    });

    observeAcpToolResultProjection(input, output, 'session-secret');
    observeAcpToolResultWire(
      {
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: 'session-secret', update: output },
      },
      1_234,
    );

    expect(mockObserveBoundary).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        stage: 'acp_projection_input',
        mutated: true,
        sessionId: 'session-secret',
        toolCallId: 'call-secret',
        artifacts: [{ state: 'reusable', kinds: ['file', 'image'] }],
        values: expect.any(Function),
      }),
    );
    expect(mockObserveBoundary).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        stage: 'acp_projection_output',
        mutated: true,
        sessionId: 'session-secret',
        toolCallId: 'call-secret',
        artifacts: [{ state: 'reusable', kinds: ['file', 'image'] }],
      }),
    );
    const projectionValues = mockObserveBoundary.mock.calls[0]?.[0].values;
    expect(
      typeof projectionValues === 'function'
        ? projectionValues()
        : projectionValues,
    ).toEqual([
      { representation: 'acp_content', value: 'original' },
      { representation: 'acp_raw_output', value: 'original' },
    ]);
    expect(mockObserveBoundary).toHaveBeenLastCalledWith(
      expect.objectContaining({
        stage: 'acp_wire',
        sessionId: 'session-secret',
        toolCallId: 'call-secret',
        mutated: true,
        wireUtf8Bytes: 1_235,
        artifacts: [{ state: 'reusable', kinds: ['file', 'image'] }],
        values: expect.any(Function),
      }),
    );
    const wireValues = mockObserveBoundary.mock.calls.at(-1)?.[0]?.values;
    expect(
      typeof wireValues === 'function' ? wireValues() : wireValues,
    ).toEqual([
      { representation: 'acp_content', value: 'projected' },
      { representation: 'acp_raw_output', value: 'projected' },
    ]);
  });

  // 【補足】履歴リプレイでは、投影後のオブジェクトに _meta を足した別オブジェクト（delivered）が実際に送られる。
  // observeAcpToolResultProjection の第 4 引数で delivered を渡しておけば、レスポンスの
  // result._meta[LOAD_REPLAY_META_KEY].updates 内に含まれる delivered と対応付けられることを確認する。
  it('correlates the delivered replay clone inside a bulk response', () => {
    const input = acpUpdate('original');
    const projected = acpUpdate('projected');
    const delivered = {
      ...projected,
      _meta: { 'qwen.session.recordId': 'record-secret' },
    } as SessionUpdate;
    associateAcpToolResultArtifact(input, {
      state: 'none',
      kinds: ['link'],
    });
    observeAcpToolResultProjection(
      input,
      projected,
      'session-secret',
      delivered,
    );

    observeAcpToolResultWire(
      {
        jsonrpc: '2.0',
        id: 1,
        result: {
          _meta: {
            [LOAD_REPLAY_META_KEY]: { v: 1, updates: [delivered] },
          },
        },
      },
      2_000,
    );

    expect(mockObserveBoundary).toHaveBeenLastCalledWith(
      expect.objectContaining({
        stage: 'acp_wire',
        wireUtf8Bytes: 2_001,
        artifacts: [{ state: 'none', kinds: ['link'] }],
      }),
    );
  });

  // 【補足】ページング形式のリプレイ応答（result.events[].data）に含まれる更新も対応付けられることを確認する。
  it('correlates paged replay events with the ACP writer frame', () => {
    const input = acpUpdate('original');
    const projected = acpUpdate('projected');
    const delivered = { ...projected, timestamp: 123 };
    observeAcpToolResultProjection(
      input,
      projected,
      'session-secret',
      delivered,
    );

    observeAcpToolResultWire(
      {
        jsonrpc: '2.0',
        id: 1,
        result: {
          events: [{ v: 1, type: 'session_update', data: delivered }],
        },
      },
      2_500,
    );

    expect(mockObserveBoundary).toHaveBeenLastCalledWith(
      expect.objectContaining({
        stage: 'acp_wire',
        sessionId: 'session-secret',
        wireUtf8Bytes: 2_501,
      }),
    );
  });

  // 【補足】1 つのレスポンスに複数のツール結果が含まれる場合、wire の記録は 1 件にまとめられ、
  // toolCallId は undefined、代わりに toolCallIds 配列と、呼び出しごとの artifact 情報が順番どおり並ぶことを確認する。
  // 'plan' のような投影対象外の更新は無視される。
  it('preserves per-call artifact summaries in bulk ACP responses', () => {
    const firstInput = acpUpdate('first-original', 'first-call');
    const firstProjected = acpUpdate('first-projected', 'first-call');
    const firstDelivered = { ...firstProjected };
    const secondInput = acpUpdate('second-original', 'second-call');
    const secondProjected = acpUpdate('second-projected', 'second-call');
    const secondDelivered = { ...secondProjected };

    associateAcpToolResultArtifact(firstInput, {
      state: 'reusable',
      kinds: ['file'],
    });
    observeAcpToolResultProjection(
      firstInput,
      firstProjected,
      'session-secret',
      firstDelivered,
    );
    associateAcpToolResultArtifact(secondInput, {
      state: 'none',
      kinds: ['image'],
    });
    observeAcpToolResultProjection(
      secondInput,
      secondProjected,
      'session-secret',
      secondDelivered,
    );

    observeAcpToolResultWire(
      {
        jsonrpc: '2.0',
        id: 1,
        result: {
          _meta: {
            [LOAD_REPLAY_META_KEY]: {
              v: 1,
              updates: [
                { sessionUpdate: 'plan', entries: [] },
                firstDelivered,
                secondDelivered,
              ],
            },
          },
        },
      },
      3_000,
    );

    expect(mockObserveBoundary).toHaveBeenLastCalledWith(
      expect.objectContaining({
        stage: 'acp_wire',
        sessionId: 'session-secret',
        toolCallId: undefined,
        toolCallIds: ['first-call', 'second-call'],
        wireUtf8Bytes: 3_001,
        artifacts: [
          { state: 'reusable', kinds: ['file'] },
          { state: 'none', kinds: ['image'] },
        ],
      }),
    );
  });

  // 【補足】Headless（stream-json）の基本経路。wireUtf8Bytes は文字数ではなく UTF-8 のバイト数
  // （漢字は 3 バイト、絵文字は 4 バイト）で計算されることを、マルチバイト文字のフレームで確認する。
  it('correlates Headless projection with its writer frame', () => {
    const message = headlessMessage('projected');
    observeHeadlessToolResultProjection(
      message,
      'original',
      'projected',
      'call-secret',
      { state: 'reusable', kinds: ['file'] },
    );
    const frame = '汉😀';
    observeHeadlessToolResultWire(message, frame);

    expect(mockObserveBoundary).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        stage: 'headless_projection_input',
        mutated: true,
        artifacts: [{ state: 'reusable', kinds: ['file'] }],
        values: [{ representation: 'headless_content', value: 'original' }],
      }),
    );
    expect(mockObserveBoundary).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        stage: 'headless_projection_output',
        mutated: true,
        artifacts: [{ state: 'reusable', kinds: ['file'] }],
        values: [{ representation: 'headless_content', value: 'projected' }],
      }),
    );
    expect(mockObserveBoundary).toHaveBeenLastCalledWith(
      expect.objectContaining({
        stage: 'headless_wire',
        sessionId: 'session-secret',
        toolCallId: 'call-secret',
        mutated: true,
        wireUtf8Bytes: Buffer.byteLength(frame, 'utf8'),
        artifacts: [{ state: 'reusable', kinds: ['file'] }],
        values: [{ representation: 'headless_content', value: 'projected' }],
      }),
    );
  });

  // 【補足】json 出力形式では全メッセージを 1 フレームで書き出すため、投影済みのメッセージだけ
  // （'uncorrelated' は投影されていないので除外）をまとめて 1 件の wire 記録にすることを確認する。
  it('logs one exact wire event for a batch JSON frame', () => {
    const first = headlessMessage('first-projected', 'first-call');
    const second = headlessMessage('second-projected', 'second-call');
    observeHeadlessToolResultProjection(
      first,
      'first-original',
      'first-projected',
      'first-call',
      { state: 'reusable', kinds: ['file'] },
    );
    observeHeadlessToolResultProjection(
      second,
      'second-original',
      'second-projected',
      'second-call',
      { state: 'none', kinds: ['image'] },
    );

    observeHeadlessJsonToolResultWire(
      [headlessMessage('uncorrelated'), first, second],
      'x'.repeat(999),
    );

    expect(mockObserveBoundary).toHaveBeenLastCalledWith(
      expect.objectContaining({
        stage: 'headless_wire',
        toolCallId: undefined,
        toolCallIds: ['first-call', 'second-call'],
        wireUtf8Bytes: 999,
        artifacts: [
          { state: 'reusable', kinds: ['file'] },
          { state: 'none', kinds: ['image'] },
        ],
        values: [
          {
            representation: 'headless_content',
            value: 'first-projected',
          },
          {
            representation: 'headless_content',
            value: 'second-projected',
          },
        ],
      }),
    );
  });

  // 【補足】observeToolResultBoundary が false（記録対象外: 変形なし・小さい）を返した場合、
  // オブジェクトを WeakMap に保持しないので、後の wire 段階では何も記録されないことを確認する。
  it('does not retain objects when neither projection event is eligible', () => {
    mockObserveBoundary.mockReturnValue(false);
    const output = acpUpdate('small');
    observeAcpToolResultProjection(output, output, 'session-secret');
    expect(mockObserveBoundary).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ mutated: false }),
    );
    expect(mockObserveBoundary).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ mutated: false }),
    );
    mockObserveBoundary.mockClear();

    observeAcpToolResultWire(
      {
        method: 'session/update',
        params: { update: output },
      },
      10,
    );

    expect(mockObserveBoundary).not.toHaveBeenCalled();
  });

  // 【補足】変形が無くても（input === output）サイズ等で記録対象と判定されれば、wire 段階でも記録されることを確認する。
  it('correlates eligible unmutated ACP updates with the writer', () => {
    mockObserveBoundary.mockReturnValue(true);
    const update = acpUpdate('large');
    observeAcpToolResultProjection(update, update, 'session-secret');
    mockObserveBoundary.mockClear();

    observeAcpToolResultWire(
      { method: 'session/update', params: { update } },
      20,
    );

    expect(mockObserveBoundary).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: 'acp_wire',
        sessionId: 'session-secret',
        mutated: false,
        wireUtf8Bytes: 21,
      }),
    );
  });

  // 【補足】同じ更新オブジェクトが 2 回投影されても（リプレイで再配信されるケース）二重記録しないことを確認する。
  // 投影で 2 回（input/output）、2 回目の投影は 0 回、wire で 1 回、の合計 3 回になる。
  it('does not observe the same replay-delivered ACP update twice', () => {
    mockObserveBoundary.mockReturnValue(true);
    const update = acpUpdate('large');

    observeAcpToolResultProjection(update, update, 'session-secret');
    expect(mockObserveBoundary).toHaveBeenCalledTimes(2);

    observeAcpToolResultProjection(update, update, 'session-secret');
    expect(mockObserveBoundary).toHaveBeenCalledTimes(2);

    observeAcpToolResultWire(
      { method: 'session/update', params: { update } },
      20,
    );
    expect(mockObserveBoundary).toHaveBeenCalledTimes(3);
  });

  // 【補足】診断処理が例外を投げても、投影処理（＝本来のツール結果送信）を巻き込んで失敗させないことを確認する。
  it('swallows observer failures at projection boundaries', () => {
    mockObserveBoundary.mockImplementation(() => {
      throw new Error('diagnostic failure');
    });
    const message = headlessMessage('projected');

    expect(() =>
      observeHeadlessToolResultProjection(
        message,
        'original',
        'projected',
        'call-secret',
        { state: 'undecided', kinds: [] },
      ),
    ).not.toThrow();
    expect(() =>
      observeAcpToolResultProjection(
        acpUpdate('original'),
        acpUpdate('projected'),
        'session-secret',
      ),
    ).not.toThrow();
  });

  // 【補足】書き出し（wire）段階の 3 関数でも同様に、診断の例外が stdout への書き込みを妨げないことを確認する。
  // 投影時は正常に記録させてから、wire 段階の前にモックを例外を投げる実装へ切り替えている。
  it('swallows observer failures at writer boundaries', () => {
    const acpInput = acpUpdate('original');
    const acpOutput = acpUpdate('projected');
    const headless = headlessMessage('projected');
    observeAcpToolResultProjection(acpInput, acpOutput, 'session-secret');
    observeHeadlessToolResultProjection(
      headless,
      'original',
      'projected',
      'call-secret',
      { state: 'undecided', kinds: [] },
    );
    mockObserveBoundary.mockImplementation(() => {
      throw new Error('diagnostic failure');
    });

    expect(() =>
      observeAcpToolResultWire(
        {
          method: 'session/update',
          params: { sessionId: 'session-secret', update: acpOutput },
        },
        10,
      ),
    ).not.toThrow();
    expect(() =>
      observeHeadlessToolResultWire(headless, 'frame'),
    ).not.toThrow();
    expect(() =>
      observeHeadlessJsonToolResultWire([headless], 'frame'),
    ).not.toThrow();
  });
});
