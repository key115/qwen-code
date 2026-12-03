/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 課金・利用状況の追跡用に LLM リクエストへ付ける「業務情報（BusinessInfo）」の
// sub_task（どの種類の処理によるリクエストか）を決める関数（./business-info.ts）のテスト。
// 本番では event-bus/llm/inference-round.ts（推論 1 往復の処理）や hooks/hookRunner.ts から
// applyBusinessSubTask が呼ばれ、リクエストの business フィールドが組み立てられる。
// sub_task の決定の優先順位（resolveBusinessSubTask）:
//   1. 内部処理の種類（querySource。例: セッションタイトル生成）に対応する固定値
//   2. SDK などから明示的に渡された上書き値（override）
//   3. 環境変数 ENV_BUSINESS_SUB_TASK
//   4. どれも無ければ undefined
// 環境変数は vi.stubEnv で一時的に差し替え、afterEach の vi.unstubAllEnvs で元に戻す。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  applyBusinessSubTask,
  resolveBusinessSubTask,
  type BusinessInfo,
} from './business-info.js';
import { ENV_BUSINESS_SUB_TASK } from '../config/brand.js';

const baseBusiness: BusinessInfo = { version: 'test', id: 'b1' };

describe('resolveBusinessSubTask', () => {
  beforeEach(() => {
    vi.stubEnv(ENV_BUSINESS_SUB_TASK, '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // 【補足】優先順位 1: 内部処理（タイトル生成・プロンプト候補・awareness 通知）は override があっても固定値になる。
  // ユーザーの本来の対話と区別して集計できるようにするため。
  it('maps internal query sources regardless of override', () => {
    expect(resolveBusinessSubTask('generate_session_title', 'sdk_tag')).toBe(
      'title_generation',
    );
    expect(resolveBusinessSubTask('prompt_suggestion', 'sdk_tag')).toBe(
      'prompt_suggestion',
    );
    expect(resolveBusinessSubTask('awareness', 'sdk_tag')).toBe(
      'awareness_nudge',
    );
  });

  it('uses the override when no internal query source matches', () => {
    expect(resolveBusinessSubTask(undefined, 'sdk_tag')).toBe('sdk_tag');
  });

  it('prefers the override over the environment variable', () => {
    vi.stubEnv(ENV_BUSINESS_SUB_TASK, 'env_tag');
    expect(resolveBusinessSubTask(undefined, 'sdk_tag')).toBe('sdk_tag');
  });

  // 【補足】空白だけの override は「指定なし」とみなして環境変数にフォールバックする。
  it('falls back to the environment variable when the override is blank', () => {
    vi.stubEnv(ENV_BUSINESS_SUB_TASK, 'env_tag');
    expect(resolveBusinessSubTask(undefined, '   ')).toBe('env_tag');
    expect(resolveBusinessSubTask(undefined)).toBe('env_tag');
  });

  it('returns undefined when no source provides a value', () => {
    expect(resolveBusinessSubTask(undefined, undefined)).toBeUndefined();
  });
});

describe('applyBusinessSubTask', () => {
  beforeEach(() => {
    vi.stubEnv(ENV_BUSINESS_SUB_TASK, '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('applies the override as sub_task', () => {
    const result = applyBusinessSubTask(baseBusiness, undefined, 'sdk_tag');
    expect(result.sub_task).toBe('sdk_tag');
  });

  // 【補足】何も決まらない場合は、入力に残っていた古い sub_task（'stale'）を削除して返す。
  // 前のリクエストの値が引き継がれて誤集計されるのを防ぐ。
  it('strips sub_task when nothing resolves', () => {
    const result = applyBusinessSubTask(
      { ...baseBusiness, sub_task: 'stale' },
      undefined,
    );
    expect(result).not.toHaveProperty('sub_task');
  });
});
