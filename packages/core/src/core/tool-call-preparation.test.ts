/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { GenerateContentResponse } from '@google/genai';
import { describe, expect, it } from 'vitest';
import {
  getToolCallPreparations,
  setToolCallPreparations,
} from './tool-call-preparation.js';

// 【補足】このファイルの役割: tool-call-preparation.ts の「ツール呼び出し準備中」メタデータ
// （setToolCallPreparations / getToolCallPreparations）を検証するユニットテスト。
// 実装は WeakMap で応答チャンク（GenerateContentResponse）に情報を関連付けており、
// 応答オブジェクト自体にフィールドを追加しない。turn.ts・llm-chat.ts がこの情報を読み取って UI 向けイベントにする。

describe('tool-call preparation metadata', () => {
  // 【補足】付与した情報が取得でき、かつ JSON.stringify(response) に現れない（列挙可能なフィールドとして
  // 応答に混入しない）ことを確認する。混入するとログ記録や履歴保存の際に余計なデータが出てしまう。
  it('attaches metadata without adding enumerable response fields', () => {
    const response = new GenerateContentResponse();
    const preparations = [{ callId: 'call-1', toolName: 'read_file' }];

    setToolCallPreparations(response, preparations);

    expect(getToolCallPreparations(response)).toEqual(preparations);
    expect(JSON.stringify(response)).not.toContain('toolCallPreparations');
  });

  // 【補足】何も付与していない応答では undefined ではなく空配列を返すこと（呼び出し側が null チェック不要）。
  it('returns an empty list when no metadata is attached', () => {
    expect(getToolCallPreparations(new GenerateContentResponse())).toEqual([]);
  });

  // 【補足】空配列で上書きすると、以前付与した情報が消えることを確認する。
  it('clears attached metadata when set to an empty list', () => {
    const response = new GenerateContentResponse();
    setToolCallPreparations(response, [
      { callId: 'call-1', toolName: 'read_file' },
    ]);

    setToolCallPreparations(response, []);

    expect(getToolCallPreparations(response)).toEqual([]);
  });
});
