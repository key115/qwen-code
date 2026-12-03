/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { CustomRequest } from '../request/customRequest.js';
import { CustomResponse } from '../response/customResponse.js';
import { CustomOutboundPipeline } from './customOutboundPipeline.js';
import { BaseValve } from './valve/valve.js';

// 【補足】このファイルの役割: customOutboundPipeline.ts の CustomOutboundPipeline（バルブ（Valve）を連結リストで
// つなぎ先頭から順に実行する「責務の連鎖」パターンの出站パイプライン）の単体テスト。
// 実行順序・append/insert による並び替え・初期出力（CustomResponse）の生成を検証する。
// 本番では pipeline/outboundPipelineFactory.ts が認証・リトライ・送信などのバルブを append() で組み立てる。
//
// 【補足】RecordingValve は、呼ばれた順に自分の名前を calls 配列へ記録し、次のバルブ（getNext()）へ処理を渡すだけの
// テスト用バルブ。calls の中身を見れば実行順序が分かる。
class RecordingValve extends BaseValve {
  constructor(
    private readonly name: string,
    private readonly calls: string[],
  ) {
    super();
  }

  async invoke(input: CustomRequest, output: CustomResponse): Promise<void> {
    this.calls.push(this.name);
    const next = this.getNext();
    if (next) await next.invoke(input, output);
  }
}

function makeRequest(): CustomRequest {
  return new CustomRequest({
    url: 'https://example.com/v1/chat',
    method: 'POST',
    headers: {},
    streamResponse: false,
  });
}

describe('CustomOutboundPipeline', () => {
  // 【補足】execute() はコンストラクタで渡した工場関数で初期出力（CustomResponse）を作り、全バルブを append 順に
  // 通した後にその出力を返す。
  it('creates and returns output when executing the chain', async () => {
    const pipeline = new CustomOutboundPipeline(() => CustomResponse.initial());
    const calls: string[] = [];
    pipeline.append('first', new RecordingValve('first', calls));
    pipeline.append('second', new RecordingValve('second', calls));

    await expect(pipeline.execute(makeRequest())).resolves.toBeInstanceOf(
      CustomResponse,
    );

    expect(calls).toEqual(['first', 'second']);
  });

  // 【補足】初期出力の工場関数を渡していないパイプラインでは execute() できない（出力の入れ物が無いため）。
  // その場合は invoke(input, output) で呼び出し側が出力を渡す使い方になる。
  it('rejects execute when no initial output is configured', async () => {
    const pipeline = new CustomOutboundPipeline();

    await expect(pipeline.execute(makeRequest())).rejects.toThrow(
      'pipeline has no initial output',
    );
  });

  // 【補足】insert(名前, バルブ, 基準名) は基準のバルブの直後に差し込む。製品ビルドなどが既存の連鎖の途中に
  // 独自処理（署名など）を追加するための API。
  it('inserts a valve after the named valve', async () => {
    const pipeline = new CustomOutboundPipeline(() => CustomResponse.initial());
    const calls: string[] = [];
    pipeline.append('first', new RecordingValve('first', calls));
    pipeline.append('last', new RecordingValve('last', calls));
    pipeline.insert('middle', new RecordingValve('middle', calls), 'first');

    await pipeline.invoke(makeRequest(), CustomResponse.initial());

    expect(calls).toEqual(['first', 'middle', 'last']);
  });

  // 【補足】基準名を省略した insert() は連鎖の先頭に差し込む。
  it('inserts without an anchor at the head', async () => {
    const pipeline = new CustomOutboundPipeline(() => CustomResponse.initial());
    const calls: string[] = [];
    pipeline.append('last', new RecordingValve('last', calls));
    pipeline.insert('first', new RecordingValve('first', calls));

    await pipeline.invoke(makeRequest(), CustomResponse.initial());

    expect(calls).toEqual(['first', 'last']);
  });
});
