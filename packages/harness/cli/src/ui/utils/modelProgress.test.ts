/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: modelProgress.ts のテスト。モデルの応答待ちの間、読み込み表示
// （components/LoadingIndicator.tsx や StatusRow.tsx）に出す固定の文言 "Generating..." / "Thinking..." を決める処理を検証する。
// 思考（reasoning）の中身そのものは表示せず、「思考中かどうか」だけで文言を切り替えるのがポイント。
import { createTestI18nService } from '../../test-utils/i18n.js';

import { describe, expect, it } from 'vitest';
import {
  getModelProgressLabel,
  isModelProgressLabel,
  MODEL_PROGRESS_LABEL,
} from './modelProgress.js';

describe('modelProgress', () => {
  // 【補足】思考の要約がない（null）、または件名・説明が空白だけなら「生成中（Generating）」。
  it('uses Generating while waiting for reasoning or text', () => {
    expect(getModelProgressLabel(null, createTestI18nService().get)).toBe(
      MODEL_PROGRESS_LABEL.generating,
    );
    expect(
      getModelProgressLabel(
        { subject: '', description: '  ' },
        createTestI18nService().get,
      ),
    ).toBe(MODEL_PROGRESS_LABEL.generating);
  });

  // 【補足】件名か説明のどちらかに内容があれば「思考中（Thinking）」。ただし内容は表示しない。
  it('uses Thinking for non-empty reasoning without displaying its contents', () => {
    expect(
      getModelProgressLabel(
        { subject: '', description: 'Inspecting files' },
        createTestI18nService().get,
      ),
    ).toBe(MODEL_PROGRESS_LABEL.thinking);
    expect(
      getModelProgressLabel(
        { subject: 'Inspecting files', description: '' },
        createTestI18nService().get,
      ),
    ).toBe(MODEL_PROGRESS_LABEL.thinking);
  });

  // 【補足】isModelProgressLabel は、表示中の文言がこの 2 つの固定文言のどちらかかを判定する。
  // 他の読み込み表示（"Loading commands..." など）と区別するために使う。
  it('recognizes both fixed model progress labels', () => {
    expect(
      isModelProgressLabel(
        MODEL_PROGRESS_LABEL.generating,
        createTestI18nService().get,
      ),
    ).toBe(true);
    expect(
      isModelProgressLabel(
        MODEL_PROGRESS_LABEL.thinking,
        createTestI18nService().get,
      ),
    ).toBe(true);
    expect(
      isModelProgressLabel('Loading commands...', createTestI18nService().get),
    ).toBe(false);
  });

  // 【補足】中国語（zh-CN）では "正在生成..."（生成中）/ "正在思考..."（思考中）になり、判定も翻訳後の文言で行えることを確認する。
  // 内部の件名・説明の文字列が表示に漏れないことも確認している。
  it('localizes fixed model progress labels without exposing thought text', () => {
    expect(
      getModelProgressLabel(null, createTestI18nService('zh-CN').get),
    ).toBe('正在生成...');
    expect(
      getModelProgressLabel(
        { subject: 'Internal subject', description: 'Internal detail' },
        createTestI18nService('zh-CN').get,
      ),
    ).toBe('正在思考...');
    expect(
      isModelProgressLabel('正在生成...', createTestI18nService('zh-CN').get),
    ).toBe(true);
    expect(
      isModelProgressLabel('正在思考...', createTestI18nService('zh-CN').get),
    ).toBe(true);
  });
});
