/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_WORKFLOW_SIZE_GUIDELINE,
  resolveWorkflowSizeGuidelineSetting,
  WORKFLOW_SIZE_GUIDELINE_SETTING_LABEL,
  WORKFLOW_SIZE_GUIDELINES,
} from '@qwen-code/qwen-code-core/agents/runtime/workflow-size.js';
import { getSettingsSchema } from '../../config/settingsSchema.js';
import { buildWorkflowSizeGuidelineChangePrefix } from './workflow-size-notice.js';

// 【補足】このファイルの役割: workflow-size-notice.ts の buildWorkflowSizeGuidelineChangePrefix() と、
// 設定スキーマ上の tools.workflowSizeGuideline 項目を検証するテスト。
// buildWorkflowSizeGuidelineChangePrefix() は AppContainer.tsx から呼ばれ、セッション途中で
// 「ワークフローの規模ガイドライン（small / medium / unrestricted 等）」が変わったときに、
// 次のユーザー送信の先頭に付ける <system-reminder> 文字列を作る。これによりモデルが変更を知る。
// 変更が無ければ null を返し、余計なプロンプトを送らない。

describe('buildWorkflowSizeGuidelineChangePrefix', () => {
  // 【補足】未設定（undefined）から解決した値＝起動時のデフォルト状態を基準として使う。
  const startup = resolveWorkflowSizeGuidelineSetting(undefined);

  it('says nothing while the size is unchanged', () => {
    expect(buildWorkflowSizeGuidelineChangePrefix(startup, startup)).toBeNull();
    // Picking the default explicitly changes nothing the model acts on.
    // デフォルト値（medium）を明示的に選んでも、モデルの振る舞いに影響する変化は無いので通知しない。
    expect(
      buildWorkflowSizeGuidelineChangePrefix(
        startup,
        resolveWorkflowSizeGuidelineSetting('medium'),
      ),
    ).toBeNull();
  });

  // 【補足】変更時は <system-reminder>…</system-reminder> で囲まれ、末尾に空行が付くこと
  // （ユーザー本文の前に連結される前提の形式）と、新しいサイズ名が含まれることを確認する。
  it('wraps the change notice in a one-shot system reminder', () => {
    const prefix = buildWorkflowSizeGuidelineChangePrefix(
      startup,
      resolveWorkflowSizeGuidelineSetting('small'),
    );
    expect(prefix).toMatch(/^<system-reminder>\n/);
    expect(prefix).toMatch(/\n<\/system-reminder>\n\n$/);
    expect(prefix).toContain(
      'The workflow size guideline for this session changed: small',
    );
  });

  it('announces a move to unrestricted', () => {
    expect(
      buildWorkflowSizeGuidelineChangePrefix(
        startup,
        resolveWorkflowSizeGuidelineSetting('unrestricted'),
      ),
    ).toContain('Workflow size is now unrestricted');
  });
});

// The guideline text tells the model where the user changes it, by label. The
// setting and that text live in different packages; this keeps them agreeing.
//
// 日本語
// ガイドライン文は、ユーザーがどこで設定を変えるかをラベル名でモデルに伝えている。
// 設定定義（cli パッケージ）とその文（core パッケージ）は別パッケージにあるため、
// このテストで両者の整合を保つ。
describe('tools.workflowSizeGuideline setting', () => {
  const definition = getSettingsSchema().tools.properties.workflowSizeGuideline;

  it('carries the label the guideline text names', () => {
    expect(definition.label).toBe(WORKFLOW_SIZE_GUIDELINE_SETTING_LABEL);
  });

  // 【補足】設定画面の選択肢が core の WORKFLOW_SIZE_GUIDELINES と過不足なく一致し、
  // デフォルトも core の定義と同じであることを確認する（順序は問わないので sort して比較）。
  it('offers exactly the guideline sizes core understands, defaulting to core', () => {
    expect(definition.options.map((option) => option.value).sort()).toEqual(
      [...WORKFLOW_SIZE_GUIDELINES].sort(),
    );
    expect(definition.default).toBe(DEFAULT_WORKFLOW_SIZE_GUIDELINE);
  });
});
