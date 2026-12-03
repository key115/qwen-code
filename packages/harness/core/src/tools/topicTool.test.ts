/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { UpdateTopicTool } from './topicTool.js';
import { TopicState } from '../config/topicState.js';
import {
  UPDATE_TOPIC_TOOL_NAME,
  TOPIC_PARAM_TITLE,
  TOPIC_PARAM_SUMMARY,
  TOPIC_PARAM_STRATEGIC_INTENT,
} from './definitions/base-declarations.js';
import type { Config } from '../config/config.js';

// 【補足】このファイルの役割: 会話の「トピック（話題・作業テーマ）」を管理する仕組みのテスト。
//   - TopicState（config/topicState.ts）: 現在のトピック名と戦略的意図（strategic intent）を保持する状態クラス。
//     config/config.ts で Config.topicState としてセッションごとに 1 つ生成される。
//   - UpdateTopicTool（tools/topicTool.ts）: LLM が呼び出すツール。トピックや意図を更新し、
//     ユーザー向け表示（returnDisplay, Markdown）と LLM 向けテキスト（llmContent）を返す。
//     config/config.ts でツールレジストリに登録される。
// LLM が長い作業の中で「いま何をしているか」を宣言・記録するためのもの【推測】。

// 【補足】TopicState 単体の入力サニタイズ（改行除去・trim・空文字拒否）とリセットを確認する。
describe('TopicState', () => {
  let state: TopicState;

  // 【補足】各テスト前に新しい状態を作り、テスト間で状態が漏れないようにする。
  // コンストラクタ引数はセッション ID を返す関数（本番では Config.getSessionId()）。
  beforeEach(() => {
    state = new TopicState(() => 'test-session');
  });

  it('should store and retrieve topic title and intent', () => {
    expect(state.getTopic()).toBeUndefined();
    expect(state.getIntent()).toBeUndefined();
    const success = state.setTopic('Test Topic', 'Test Intent');
    expect(success).toBe(true);
    expect(state.getTopic()).toBe('Test Topic');
    expect(state.getIntent()).toBe('Test Intent');
  });

  // 【補足】改行（\n, \r\n）は空白 1 つに置き換えられる。トピックは 1 行表示やプロンプトへの埋め込みに
  // 使われるため、改行が混じると表示崩れやプロンプト構造の破壊につながる【推測】。
  it('should sanitize newlines and carriage returns', () => {
    state.setTopic('Topic\nWith\r\nLines', 'Intent\nWith\r\nLines');
    expect(state.getTopic()).toBe('Topic With Lines');
    expect(state.getIntent()).toBe('Intent With Lines');
  });

  it('should trim whitespace', () => {
    state.setTopic('  Spaced Topic   ', '  Spaced Intent   ');
    expect(state.getTopic()).toBe('Spaced Topic');
    expect(state.getIntent()).toBe('Spaced Intent');
  });

  // 【補足】空文字の場合は setTopic が false を返し、更新しないこと。
  it('should reject empty or whitespace-only inputs', () => {
    expect(state.setTopic('', '')).toBe(false);
  });

  it('should reset topic and intent', () => {
    state.setTopic('Test Topic', 'Test Intent');
    state.reset();
    expect(state.getTopic()).toBeUndefined();
    expect(state.getIntent()).toBeUndefined();
  });
});

// 【補足】UpdateTopicTool の build（引数検証）→ execute の結果と、TopicState への反映を確認する。
describe('UpdateTopicTool', () => {
  let tool: UpdateTopicTool;
  let mockConfig: Config;

  beforeEach(() => {
    // Mock enough of Config to satisfy the tool
    // （ツールが動くのに必要な分だけ Config をモックする）
    // 【補足】本物の Config は巨大なので、topicState だけ持つオブジェクトを `as unknown as Config` で
    // Config 型として扱わせている（TS の構造的型付けを二段キャストで回避するテスト定番の書き方）。
    mockConfig = {
      topicState: new TopicState(() => 'test-session'),
    } as unknown as Config;
    tool = new UpdateTopicTool(mockConfig);
  });

  it('should have correct name and display name', () => {
    expect(tool.name).toBe(UPDATE_TOPIC_TOOL_NAME);
    expect(tool.displayName).toBe('UpdateTopic');
  });

  // 【補足】新しいトピックを設定する場合: TopicState が更新され、llmContent にトピック・要約・意図が、
  // returnDisplay には見出し（## 📂 Topic）・要約・意図ブロック（> [!STRATEGY]）の Markdown が入ること。
  // `[TOPIC_PARAM_TITLE]: ...` は計算プロパティ名。定数の値（例: 'title'）をキー名として使う書き方。
  it('should update TopicState and include strategic intent on execute', async () => {
    const invocation = tool.build({
      [TOPIC_PARAM_TITLE]: 'New Chapter',
      [TOPIC_PARAM_SUMMARY]: 'The goal is to implement X. Previously we did Y.',
      [TOPIC_PARAM_STRATEGIC_INTENT]: 'Initial Move',
    });
    const result = await invocation.execute(new AbortController().signal);

    expect(result.llmContent).toContain('Current topic: "New Chapter"');
    expect(result.llmContent).toContain(
      'Topic summary: The goal is to implement X. Previously we did Y.',
    );
    expect(result.llmContent).toContain('Strategic Intent: Initial Move');
    expect(mockConfig.topicState.getTopic()).toBe('New Chapter');
    expect(mockConfig.topicState.getIntent()).toBe('Initial Move');
    expect(result.returnDisplay).toContain('## 📂 Topic: **New Chapter**');
    expect(result.returnDisplay).toContain('**Summary:**');
    expect(result.returnDisplay).toContain(
      '> [!STRATEGY]\n> **Intent:** Initial Move',
    );
  });

  // 【補足】トピックが変わらない「戦術的な更新」では、見出しを出さず意図だけを表示・返却すること。
  // 同じトピックで何度も呼ばれたときに UI が見出しで埋まらないようにするため。
  it('should render only intent for tactical updates (same topic)', async () => {
    mockConfig.topicState.setTopic('New Chapter');

    const invocation = tool.build({
      [TOPIC_PARAM_TITLE]: 'New Chapter',
      [TOPIC_PARAM_STRATEGIC_INTENT]: 'Subsequent Move',
    });
    const result = await invocation.execute(new AbortController().signal);

    expect(result.returnDisplay).not.toContain('## 📂 Topic:');
    expect(result.returnDisplay).toBe(
      '> [!STRATEGY]\n> **Intent:** Subsequent Move',
    );
    expect(result.llmContent).toBe('Strategic Intent: Subsequent Move');
  });

  // 【補足】巨大な要約（6 万文字）の場合: LLM 向け llmContent は全文を含むが、構造化結果
  // （toolUseResult.payload。UI 表示や記録用）は切り詰められ 'output truncated' が付くこと。
  // payload が無制限に大きくなるとメモリやセッション記録を圧迫するため上限を設けている。
  it('should bound structured payload for large topic text', async () => {
    const largeSummary = 'x'.repeat(60_000);
    const invocation = tool.build({
      [TOPIC_PARAM_TITLE]: 'Large Topic',
      [TOPIC_PARAM_SUMMARY]: largeSummary,
      [TOPIC_PARAM_STRATEGIC_INTENT]: 'Initial Move',
    });
    const result = await invocation.execute(new AbortController().signal);
    const toolUseResult = result.toolUseResult as {
      summary: string;
      payload: string;
    };

    expect(result.llmContent).toContain(largeSummary);
    expect(toolUseResult.payload.length).toBeLessThan(largeSummary.length);
    expect(toolUseResult.payload).toContain('output truncated');
    expect(toolUseResult.payload).not.toContain('x'.repeat(55_000));
  });

  // 【補足】必須パラメータ strategic_intent が無いと build() がスキーマ検証エラーを投げ、
  // TopicState は一切更新されないこと。expect.fail は「ここに到達したらテスト失敗」を意味する。
  it('should return error if strategic_intent is missing', async () => {
    try {
      tool.build({
        [TOPIC_PARAM_TITLE]: 'Title',
      });
      expect.fail('Should have thrown validation error');
    } catch (e: unknown) {
      if (e instanceof Error) {
        expect(e.message).toContain(
          "must have required property 'strategic_intent'",
        );
      } else {
        expect.fail('Expected Error instance');
      }
    }
    expect(mockConfig.topicState.getTopic()).toBeUndefined();
  });
});
