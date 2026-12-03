/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { PipelineError } from './pipelineError.js';
import { ValveError } from './valve/valveError.js';

// 【補足】このファイルの役割: pipelineError.ts の PipelineError（パイプライン単位の失敗）と、
// valve/valveError.ts の ValveError（バルブ単位の失敗。どのバルブのどの段階か）の単体テスト。
// 独自エラークラスが Error として正しく振る舞うこと（instanceof、name、stack）、位置情報フィールドを持つこと、
// 原因（cause）を加工せずにそのまま保持することを確認する。テスト名は中国語なので各所に日本語で意味を補う。
//
// 【補足】errorTypes は 2 つのエラー型を同じテスト群で検証するための表。下の describe.each で 1 行ずつ回し、
// describe 名の `$name` には各行の name プロパティが埋め込まれる（JUnit のパラメーター化テストに相当）。
const errorTypes = [
  {
    name: 'PipelineError',
    ErrorType: PipelineError,
    context: { pipelineName: 'outbound' },
    createError: (message: string, options?: ErrorOptions) =>
      new PipelineError(message, { pipelineName: 'outbound', ...options }),
  },
  {
    name: 'ValveError',
    ErrorType: ValveError,
    context: { valveName: 'wasm', step: 'sign' },
    createError: (message: string, options?: ErrorOptions) =>
      new ValveError(message, { valveName: 'wasm', step: 'sign', ...options }),
  },
];

describe.each(errorTypes)('$name', ({ name, ErrorType, context, createError }) => {
  // 【補足】テスト名の意味:「例外の型・名前・メッセージ・スタックを保持する」。
  // TypeScript で Error を継承すると name が 'Error' のままになりがちなので、クラス名が name とスタック先頭に出ることを確認する。
  // （テストデータの '执行失败' は「実行に失敗」の意）
  it('保留异常类型、名称、消息和堆栈', () => {
    const error = createError('执行失败');

    expect(error).toBeInstanceOf(ErrorType);
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe(name);
    expect(error.message).toBe('执行失败');
    expect(error.stack).toContain(`${name}: 执行失败`);
    expect(error.cause).toBeUndefined();
  });

  // 【補足】テスト名の意味:「失敗位置のフィールドを保持する」（pipelineName、または valveName と step）。
  it('保留失败位置字段', () => {
    const error = createError('执行失败');

    expect(error).toMatchObject(context);
  });

  // 【補足】テスト名の意味:「元の cause をそのまま保持する」。JavaScript では Error 以外（文字列・null 等）も
  // cause になりうる（例: AbortController.abort(reason) の reason）ので、どんな値でも同一参照で保持することを確認する。
  // （'底层异常' は「下位層の例外」、'取消原因' は「キャンセル理由」の意）
  it.each([new Error('底层异常'), '取消原因', null, undefined])(
    '保留原始 cause：%s',
    (cause) => {
      const error = createError('执行失败', { cause });

      expect(error.cause).toBe(cause);
    },
  );
});

// 【補足】describe 名の意味:「例外の原因チェーン」。
// テスト名の意味:「各層の位置情報と元の例外を保持し、下位の例外をコピーしたり書き換えたりしない」。
// 元エラー（独自プロパティ code 付き）→ ValveError → PipelineError と 3 層に包み、各層の位置情報が残ること、
// 元エラーが同一オブジェクトのまま（code も stack も変わらない）であることを確認する。
// 包む際に元エラーを加工すると、上位でのエラー種別判定（code による分岐など）や調査用のスタックが失われるため。
describe('异常原因链', () => {
  it('保留各层位置和原始异常，不复制或改写底层异常', () => {
    const original = Object.assign(new Error('签名失败'), {
      code: 'SIGN_FAILED',
    });
    const originalStack = original.stack;
    const valve = new ValveError('签名失败', {
      valveName: 'wasm',
      step: 'sign',
      cause: original,
    });
    const pipeline = new PipelineError('出站管线失败', {
      pipelineName: 'outbound',
      cause: valve,
    });

    expect(pipeline.pipelineName).toBe('outbound');
    expect(pipeline.cause).toBe(valve);
    expect(valve.valveName).toBe('wasm');
    expect(valve.step).toBe('sign');
    expect(valve.cause).toBe(original);
    expect(original.code).toBe('SIGN_FAILED');
    expect(original.stack).toBe(originalStack);
  });
});
