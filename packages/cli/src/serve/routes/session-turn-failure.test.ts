/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: routes/session-prompt-admission.ts の
// describePromptTurnFailure() の単体テスト。この関数はプロンプトターン（1 回の
// ユーザー入力に対するエージェント処理）が reject されたときの理由を、デーモンログや
// ターン失敗イベントの error 文字列に整形する（同ファイル内のプロンプト受付処理から呼ばれる）。
// JS では Error 以外の値（ブリッジが転送する素の JSON-RPC エラーオブジェクト等）も
// reject され得るため、どんな入力でも `[object Object]` や空文字に劣化せず、
// 原因が読める文字列になることを網羅的に確認する（#10710 の再発防止）。
import { describe, expect, it } from 'vitest';
import { describePromptTurnFailure } from './session-prompt-admission.js';

describe('describePromptTurnFailure', () => {
  // 【補足】Error インスタンスは `[name] message` 形式になり、独自の name が保持されること。
  it('keeps Error name and message', () => {
    const err = new Error('agent channel closed mid-request');
    err.name = 'BridgeChannelClosedError';
    expect(describePromptTurnFailure(err)).toBe(
      '[BridgeChannelClosedError] agent channel closed mid-request',
    );
  });

  // 【補足】JSON-RPC の data.details を持つ Error では、汎用の 'Internal error' より
  // 具体的な details（'session not found'）が本文として優先されること。
  it('extracts data details from Error rejections carrying JSON-RPC data', () => {
    const err = Object.assign(new Error('Internal error'), {
      name: 'RequestError',
      data: { details: 'session not found' },
    });
    expect(describePromptTurnFailure(err)).toBe(
      '[RequestError] session not found',
    );
  });

  // 【補足】Node のシステムエラーのように code（'EPIPE'）を持つ Error でも、接頭辞は
  // `[code ...]` ではなく Error の name（`[Error]`）になること。
  it('keeps the Error name prefix over a code prefix', () => {
    const err = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    expect(describePromptTurnFailure(err)).toBe('[Error] write EPIPE');
  });

  // 【補足】Error ではない素の JSON-RPC エラーオブジェクト {code, message} は
  // `[code <番号>] <message>` 形式になること（#10710 で `[object Object]` になっていたケース）。
  it('extracts message and code from a bare JSON-RPC error object', () => {
    expect(
      describePromptTurnFailure({ code: -32603, message: 'Internal error' }),
    ).toBe('[code -32603] Internal error');
  });

  // 【補足】素のオブジェクトでも data.details があれば汎用 message より優先されること。
  it('prefers JSON-RPC data details over the generic message', () => {
    expect(
      describePromptTurnFailure({
        code: -32603,
        message: 'Internal error',
        data: { details: 'model provider rejected the request' },
      }),
    ).toBe('[code -32603] model provider rejected the request');
  });

  // 【補足】LLM プロバイダーのエラー本文がパース済みの data.error.message として
  // 入れ子で届いた場合も、その本文（例: 429 レート制限）が採用されること。
  it('prefers nested provider error text shipped as parsed data', () => {
    expect(
      describePromptTurnFailure({
        code: -32603,
        message: 'Internal error',
        data: { error: { message: 'upstream 429 rate limited' } },
      }),
    ).toBe('[code -32603] upstream 429 rate limited');
  });

  // 【補足】code の無いプレーンオブジェクトは接頭辞なしで message だけになること。
  it('reads a plain object message property without a code', () => {
    expect(describePromptTurnFailure({ message: 'something broke' })).toBe(
      'something broke',
    );
  });

  // 【補足】message 欠落・空文字・code が文字列・data が文字列・空オブジェクトなど
  // 様々な形の入力について、結果が空でなく `[object Object]` も含まないことを一括確認する
  // （該当時は util.inspect へのフォールバックで中身を表示する実装）。
  it('never degrades structured rejections to [object Object]', () => {
    const candidates: unknown[] = [
      { code: -32000, message: 'boom' },
      { code: 'EPIPE', message: 'write failed' },
      { data: 'provider closed the stream' },
      { message: 'partial' },
      { code: -32603 },
      {},
      { message: '' },
    ];
    for (const candidate of candidates) {
      const rendered = describePromptTurnFailure(candidate);
      expect(rendered).not.toBe('');
      expect(rendered).not.toContain('[object Object]');
    }
  });

  // 【補足】自己参照（循環参照）を含むオブジェクトでも例外を投げずに描画できること。
  // JSON.stringify なら TypeError になるが、inspect は循環を `[Circular *1]` として扱える。
  it('renders circular rejections without degrading', () => {
    const err: Record<string, unknown> = { code: -32603 };
    err['self'] = err;
    const rendered = describePromptTurnFailure(err);
    expect(rendered).toContain('[code -32603]');
    expect(rendered).not.toContain('[object Object]');
  });

  // 【補足】文字列などのプリミティブ値で reject された場合はそのまま文字列化されること。
  it('stringifies primitive rejections', () => {
    expect(describePromptTurnFailure('socket hang up')).toBe('socket hang up');
  });
});
