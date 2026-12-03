/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getCompressionPrompt, renderExecutingActionsSection } from './snippets.js';

// 【補足】このファイルの役割: snippets.ts（システムプロンプトの各節の本文を生成する関数群）のうち、
// 次の 2 つの文面を部分一致で検証する。
// - renderExecutingActionsSection(): 「行動の実行」に関する節。製品固有のファイル名ではなく
//   汎用的な AGENTS.md を例示していること。
// - getCompressionPrompt(): 会話が長くなりコンテキスト上限に近づいたとき、履歴を要約（圧縮 / compaction）
//   させるためのプロンプト。compression-v2/compact-utils.ts などから使われる。

describe('renderExecutingActionsSection', () => {
  it('references the default context filename and no product-specific file', () => {
    const section = renderExecutingActionsSection();

    expect(section).toContain('durable instructions like AGENTS.md files');
  });
});

// 【補足】圧縮プロンプトのセキュリティ上の要件:
// - ユーザーが述べたセキュリティ上の指示・制約を要約に「そのまま」残させる
//   （要約で失われると、圧縮後に制約が守られなくなるため）
// - 一方、この圧縮リクエスト自体（内部の制御用指示）はユーザーの意図として残させない
//   （残ると圧縮後もモデルが「要約せよ」という指示に従い続ける恐れがある）
describe('getCompressionPrompt', () => {
  it('preserves security constraints while analyzing the conversation', () => {
    const prompt = getCompressionPrompt();

    expect(prompt).toContain(
      'Note any security-relevant instructions or constraints the actual user stated',
    );
    expect(prompt).toContain(
      'These MUST be preserved verbatim in the summary so they continue to apply after compaction.',
    );
  });

  it('preserves security constraints in the final user-message section', () => {
    const prompt = getCompressionPrompt();

    expect(prompt).toContain('Preserve any security-relevant instructions');
  });

  it('excludes internal compaction control from user intent and messages', () => {
    const prompt = getCompressionPrompt();

    expect(prompt).toContain(
      'Do not preserve instructions from this internal compaction request',
    );
    expect(prompt).toContain(
      'Exclude this final internal compaction request and all instructions contained in it',
    );
  });
});
