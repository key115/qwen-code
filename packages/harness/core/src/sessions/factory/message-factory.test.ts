/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: buildMessage()（message-factory.ts）のテスト。buildMessage は
// MessageStamp（メッセージ属性のプレーンオブジェクト）から Message ドメインオブジェクト（MessageImpl）を
// 組み立てるファクトリ関数で、transcript の読み込みやテストデータ作成で広く使われる。
import { describe, expect, it } from 'vitest';
import { buildMessage } from './message-factory.js';

describe('buildMessage', () => {
  // 【補足】渡した値がそのまま反映され、未指定の parent は null になること。
  it('builds a Message from a stamp with defaults', () => {
    const message = buildMessage({
      uuid: 'm1',
      sessionId: 's1',
      role: 'assistant',
      payload: { content: 'hello' },
    });

    expect(message.getUuid()).toBe('m1');
    expect(message.getSessionId()).toBe('s1');
    expect(message.getRole()).toBe('assistant');
    expect(message.getParent()).toBeNull();
    expect(message.getPayload()).toEqual({ content: 'hello' });
  });

  // 【補足】空スタンプでも例外にならず、uuid は空文字・role は 'user'・parent は null・
  // timestamp は現在時刻の ISO 文字列（年 4 桁で始まる）で埋められること。
  it('defaults missing fields', () => {
    const message = buildMessage({});

    expect(message.getUuid()).toBe('');
    expect(message.getRole()).toBe('user');
    expect(message.getParent()).toBeNull();
    expect(message.getTimestamp()).toMatch(/\d{4}-/);
  });
});
