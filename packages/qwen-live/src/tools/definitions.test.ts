/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  buildLiveSessionTools,
  LIVE_SESSION_TOOLS,
  PROACTIVE_SESSION_TOOLS,
} from './definitions.js';

// 【補足】このファイルの役割: src/tools/definitions.ts で定義している Realtime 音声モデル向け
// ツール宣言（Tool Calling 用の JSON Schema）のうち、Proactive（能動タスク: 監視・実況・タイマー）
// ツール群の「契約」を固定するテスト。ツール名・必須引数・引数の形はモデルへのプロンプトの一部であり、
// 不用意に変わるとモデルの呼び出し方が崩れるため、テストで明示的に守っている。

// 【補足】テスト内で parameters（JSON Schema）を読むための最小限の型。本物の型は
// もっと広い（unknown 寄り）ので、as TestSchema でこの形に見なして参照する。
interface TestSchema {
  properties?: Record<string, { type?: unknown }>;
  required?: string[];
}

// 【補足】Proactive ツールの期待される名前と並び順（この順でモデルに提示される）。
const PROACTIVE_NAMES = [
  'create_proactive_monitor',
  'create_live_narration',
  'create_proactive_timer',
  'update_proactive_task',
  'cancel_proactive_task',
  'list_proactive_tasks',
];

describe('live session Proactive tools', () => {
  // 【補足】Proactive ツールはちょうど 6 個で順序も固定。どれも結果を受けてモデルに続けて喋らせる
  // （continuesResponse: true）。さらに引数は「フラット」であること、つまり op/operations のような
  // 1 ツールに複数操作を詰め込む引数や、ネストした object 型の引数を持たないことを確認する。
  // 【推測】音声モデルはネストした引数や多目的ツールの扱いが不安定なため、単純な形に揃えている。
  it('advertises exactly the six flat source tools in stable order', () => {
    expect(PROACTIVE_SESSION_TOOLS.map((tool) => tool.function.name)).toEqual(
      PROACTIVE_NAMES,
    );
    expect(PROACTIVE_SESSION_TOOLS).toHaveLength(6);

    for (const tool of PROACTIVE_SESSION_TOOLS) {
      const schema = tool.function.parameters as TestSchema;
      const properties = schema.properties ?? {};
      expect(tool.continuesResponse).toBe(true);
      expect(properties).not.toHaveProperty('op');
      expect(properties).not.toHaveProperty('operations');
      expect(schema.required ?? []).not.toContain('op');
      expect(schema.required ?? []).not.toContain('operations');
      expect(
        Object.values(properties).every(
          (property) => property.type !== 'object',
        ),
      ).toBe(true);
    }
  });

  // 【補足】作成・更新・取消ツールの責務が混ざらないことの確認:
  // - 各 create_* の必須引数リストが期待どおり
  // - 作成時には task_id を受け取らない（ID は daemon 側で採番）
  // - 実況（narration）には監視用の condition / repeat が無い
  // - sensitivity / window_size_sec のような内部チューニング値はモデルに触らせない
  // - 更新・取消は task_id ではなくタイトル（完全一致 / 部分一致）で対象を指定する（音声で ID は言いにくい）
  it('keeps creation, update, and cancellation contracts distinct', () => {
    const schemas = Object.fromEntries(
      PROACTIVE_SESSION_TOOLS.map((tool) => [
        tool.function.name,
        tool.function.parameters as TestSchema,
      ]),
    );

    expect(schemas['create_proactive_monitor'].required).toEqual([
      'title',
      'modalities',
      'condition',
      'trigger_response',
      'repeat',
    ]);
    expect(schemas['create_live_narration'].required).toEqual([
      'title',
      'modalities',
      'narration_focus',
      'narration_style',
    ]);
    expect(schemas['create_proactive_timer'].required).toEqual([
      'title',
      'duration_sec',
      'reminder_text',
    ]);

    expect(schemas['create_proactive_monitor'].properties).not.toHaveProperty(
      'task_id',
    );
    expect(schemas['create_live_narration'].properties).not.toHaveProperty(
      'condition',
    );
    expect(schemas['create_live_narration'].properties).not.toHaveProperty(
      'repeat',
    );
    for (const name of ['create_proactive_monitor', 'update_proactive_task']) {
      expect(schemas[name].properties).not.toHaveProperty('sensitivity');
      expect(schemas[name].properties).not.toHaveProperty('window_size_sec');
    }
    for (const name of ['update_proactive_task', 'cancel_proactive_task']) {
      expect(schemas[name].properties).toHaveProperty('target_title');
      expect(schemas[name].properties).toHaveProperty('target_title_contains');
      expect(schemas[name].properties).not.toHaveProperty('task_id');
    }
  });

  // 【補足】buildLiveSessionTools(enabled) の挙動: false なら従来の LIVE_SESSION_TOOLS をそのまま
  // （同一参照で）返し、true/省略時は従来ツールの後ろに Proactive ツールを連結して返す。
  // 既存の LIVE_SESSION_TOOLS を import している利用者に影響を出さない（互換性維持）ための確認。
  it('selects Proactive tools without changing the compatibility export', () => {
    const enabled = buildLiveSessionTools(true);

    expect(buildLiveSessionTools(false)).toBe(LIVE_SESSION_TOOLS);
    expect(buildLiveSessionTools()).toEqual(enabled);
    expect(enabled.slice(0, LIVE_SESSION_TOOLS.length)).toEqual(
      LIVE_SESSION_TOOLS,
    );
    expect(enabled.slice(LIVE_SESSION_TOOLS.length)).toEqual(
      PROACTIVE_SESSION_TOOLS,
    );
    expect(
      LIVE_SESSION_TOOLS.some((tool) =>
        PROACTIVE_NAMES.includes(tool.function.name),
      ),
    ).toBe(false);
  });
});
