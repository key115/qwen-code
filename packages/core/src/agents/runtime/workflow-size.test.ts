/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  buildWorkflowSizeGuidelineChangeNotice,
  buildWorkflowSizeGuidelineParagraph,
  DEFAULT_WORKFLOW_SIZE_WARNING_AGENTS,
  DEFAULT_WORKFLOW_SIZE_WARNING_TOKENS,
  evaluateWorkflowSize,
  formatWorkflowSizeWarningLog,
  isWorkflowSizeWarning,
  resolveWorkflowSizeCaps,
  resolveWorkflowSizeGuidelineSetting,
  WORKFLOW_SIZE_GUIDELINE_AGENTS,
  WORKFLOW_SIZE_TOKENS_PER_AGENT_ASSUMPTION,
  WORKFLOW_SIZE_WARNING_AGENTS_ENV,
  WORKFLOW_SIZE_WARNING_TOKENS_ENV,
  type WorkflowSizeCaps,
} from './workflow-size.js';

// 【補足】このファイルの役割: workflow-size.ts（ワークフロー規模の目安と警告）の単体テスト。
// 検証対象は次の 3 系統:
// 1. 設定値（small / medium / large / unrestricted）の解決と、LLM に渡す目安文・変更通知の文面
//    （packages/core/src/tools/workflow/workflow.ts のツール説明に埋め込まれる）。
// 2. 警告閾値の決定（resolveWorkflowSizeCaps。環境変数 > 目安 > 既定値の優先順）。
// 3. 実行中の規模判定（evaluateWorkflowSize。workflow-runner.ts の maybeWarnSize() から呼ばれる）と、
//    その警告のログ文字列化・型ガード（ジャーナル等から読み戻した値の検証）。
// 文面テストは LLM・ユーザーに見える文字列を固定するためのもので、意図しない文言変更を検出する。

// 【補足】設定未指定時の解決結果（medium・isDefault=true）。複数のテストで「既定の目安」として使い回す。
const DEFAULT = resolveWorkflowSizeGuidelineSetting(undefined);

// 【補足】settings の値を { size, isDefault } に解決する処理の検証。
// isDefault は「ユーザーが明示的に選んだか」を表し、目安文に /settings の案内を付けるかの判断に使われる。
describe('resolveWorkflowSizeGuidelineSetting', () => {
  // 【補足】未設定・未知の値はどちらも既定の medium に落ち、isDefault=true になることを確認する。
  it('treats an unset or unrecognised value as the default medium guideline', () => {
    expect(resolveWorkflowSizeGuidelineSetting(undefined)).toEqual({
      size: 'medium',
      isDefault: true,
    });
    // A typo in a settings file must not silently drop the guideline.
    //
    // 日本語
    // 設定ファイルの入力ミスで、知らないうちに目安が適用されなくなることを防ぎます。
    expect(resolveWorkflowSizeGuidelineSetting('huge')).toEqual({
      size: 'medium',
      isDefault: true,
    });
  });

  // 【補足】明示指定は既定値と同じ medium であっても isDefault=false として区別されることを確認する。
  it('keeps an explicit value, an explicit medium included', () => {
    expect(resolveWorkflowSizeGuidelineSetting('small')).toEqual({
      size: 'small',
      isDefault: false,
    });
    expect(resolveWorkflowSizeGuidelineSetting('medium')).toEqual({
      size: 'medium',
      isDefault: false,
    });
  });
});

// 【補足】LLM 向けツール説明に入る「規模の目安」段落の文面を検証する。
// 既定値のときだけ「/settings で変更できる」案内を付け、unrestricted なら段落自体を出さない（null）。
describe('buildWorkflowSizeGuidelineParagraph', () => {
  it('states the default and where the user can change it', () => {
    expect(buildWorkflowSizeGuidelineParagraph(DEFAULT)).toBe(
      `This session has the default workflow size guideline: medium — keep workflows under ${WORKFLOW_SIZE_GUIDELINE_AGENTS.medium} agents. ` +
        "This is a guideline, not a hard limit — follow it unless the user's prompt calls for a different scale. " +
        'The user can raise or remove it with "Dynamic Workflow Size" in /settings.',
    );
  });

  it('states a configured guideline without the settings pointer', () => {
    expect(
      buildWorkflowSizeGuidelineParagraph({ size: 'small', isDefault: false }),
    ).toBe(
      `A workflow size guideline is configured for this session: small — keep workflows under ${WORKFLOW_SIZE_GUIDELINE_AGENTS.small} agents. ` +
        "This is a guideline, not a hard limit — follow it unless the user's prompt calls for a different scale.",
    );
  });

  it('sends nothing for unrestricted', () => {
    expect(
      buildWorkflowSizeGuidelineParagraph({
        size: 'unrestricted',
        isDefault: false,
      }),
    ).toBeNull();
  });
});

// 【補足】セッション途中で設定が変わったときに LLM へ送る通知文（リマインダー）の検証。
describe('buildWorkflowSizeGuidelineChangeNotice', () => {
  // The description was built at startup and still carries the old value, so
  // the reminder has to say which one wins.
  //
  // 日本語
  // 説明は起動時に組み立てており古い値のままなので、
  // 通知ではどちらの値を優先するか明示する必要があります。
  it('says the new guideline replaces the one in the description', () => {
    const notice = buildWorkflowSizeGuidelineChangeNotice({
      size: 'large',
      isDefault: false,
    });
    expect(notice).toContain(
      `changed: large — keep workflows under ${WORKFLOW_SIZE_GUIDELINE_AGENTS.large} agents`,
    );
    expect(notice).toContain('replaces the guideline stated');
  });

  it('says no guideline applies once unrestricted', () => {
    expect(
      buildWorkflowSizeGuidelineChangeNotice({
        size: 'unrestricted',
        isDefault: false,
      }),
    ).toContain(
      'Workflow size is now unrestricted — no size guideline applies',
    );
  });
});

// 【補足】警告閾値（agentCap / tokenCap）の決定ロジックの検証。
// 第 2 引数は process.env の代わりに渡すオブジェクトで、テストでは環境変数を汚さずに差し替えている。
// capFromGuideline は「エージェント閾値が目安由来か」を示し、警告ログの文言に影響する。
describe('resolveWorkflowSizeCaps', () => {
  it('takes the agent threshold from the guideline', () => {
    expect(resolveWorkflowSizeCaps(DEFAULT, {})).toEqual({
      agentCap: WORKFLOW_SIZE_GUIDELINE_AGENTS.medium,
      tokenCap: DEFAULT_WORKFLOW_SIZE_WARNING_TOKENS,
      capFromGuideline: true,
    });
  });

  it('falls back to the fixed threshold when unrestricted', () => {
    expect(
      resolveWorkflowSizeCaps({ size: 'unrestricted', isDefault: false }, {}),
    ).toEqual({
      agentCap: DEFAULT_WORKFLOW_SIZE_WARNING_AGENTS,
      tokenCap: DEFAULT_WORKFLOW_SIZE_WARNING_TOKENS,
      capFromGuideline: false,
    });
  });

  it('lets the env override the guideline and the token default', () => {
    expect(
      resolveWorkflowSizeCaps(DEFAULT, {
        [WORKFLOW_SIZE_WARNING_AGENTS_ENV]: '100',
        [WORKFLOW_SIZE_WARNING_TOKENS_ENV]: '5000000',
      }),
    ).toEqual({ agentCap: 100, tokenCap: 5_000_000, capFromGuideline: false });
  });

  // 【補足】it.each は値ごとに同じテストを繰り返す（%j は値の JSON 表記でテスト名に埋め込まれる）。
  // 正の整数でない環境変数は無視され、目安・既定値に戻ることを確認する。
  it.each(['abc', '0', '-3', '1.5', ''])(
    'ignores a malformed env value %j',
    (raw) => {
      expect(
        resolveWorkflowSizeCaps(DEFAULT, {
          [WORKFLOW_SIZE_WARNING_AGENTS_ENV]: raw,
          [WORKFLOW_SIZE_WARNING_TOKENS_ENV]: raw,
        }),
      ).toEqual({
        agentCap: WORKFLOW_SIZE_GUIDELINE_AGENTS.medium,
        tokenCap: DEFAULT_WORKFLOW_SIZE_WARNING_TOKENS,
        capFromGuideline: true,
      });
    },
  );
});

// 【補足】実行中の標本（予定数・終了数・消費トークン）から警告を出すかの判定を検証する。
// 閾値はエージェント 25・トークン 150 万に固定し、境界値・予測の切り替え・軸の選択を確認する。
describe('evaluateWorkflowSize', () => {
  const caps: WorkflowSizeCaps = {
    agentCap: 25,
    tokenCap: 1_500_000,
    capFromGuideline: false,
  };

  it('stays quiet within bounds, the cap itself included', () => {
    expect(
      evaluateWorkflowSize(
        { scheduledAgents: 20, settledAgents: 20, tokensSpent: 40_000 },
        caps,
      ),
    ).toBeNull();
  });

  it('flags the agent axis past the agent threshold', () => {
    expect(
      evaluateWorkflowSize(
        { scheduledAgents: 26, settledAgents: 26, tokensSpent: 26_000 },
        caps,
        42,
      ),
    ).toEqual({
      axis: 'agents',
      scheduledAgents: 26,
      totalTokens: 26_000,
      projectedTokens: 26_000,
      agentCap: 25,
      tokenCap: 1_500_000,
      capFromGuideline: false,
      at: 42,
    });
  });

  // A fan-out queues everything before anything settles; the assumption is
  // what lets it be flagged before it has spent the tokens it will spend.
  //
  // 日本語
  // 並列処理では、一件も完了していない時点で全ての実行をキューに入れます。
  // この前提で、実際に消費するトークンを使い切る前に規模の警告を出せます。
  it('projects with the per-agent assumption before any agent settles', () => {
    const warning = evaluateWorkflowSize(
      { scheduledAgents: 22, settledAgents: 0, tokensSpent: 0 },
      caps,
    );
    expect(warning?.axis).toBe('tokens');
    expect(warning?.projectedTokens).toBe(
      22 * WORKFLOW_SIZE_TOKENS_PER_AGENT_ASSUMPTION,
    );
  });

  // 【補足】終了済みが 2 件・計 2 万トークンなら平均 1 万 × 22 = 22 万で閾値未満となり、
  // 仮定値（7 万/件）ではなく実測平均に切り替わっていることを null で確かめる。
  it("projects with the run's own average once agents have settled", () => {
    expect(
      evaluateWorkflowSize(
        { scheduledAgents: 22, settledAgents: 2, tokensSpent: 20_000 },
        caps,
      ),
    ).toBeNull();
  });

  it('flags spend that is already past the token threshold', () => {
    const warning = evaluateWorkflowSize(
      { scheduledAgents: 3, settledAgents: 3, tokensSpent: 1_600_000 },
      caps,
    );
    expect(warning?.axis).toBe('tokens');
    expect(warning?.projectedTokens).toBe(1_600_000);
  });
});

// 【補足】警告を実行ログ 1 行に整形する処理の検証（軸ごとの文面と、閾値の出所の表記）。
describe('formatWorkflowSizeWarningLog', () => {
  it('names the agent count and where the threshold came from', () => {
    expect(
      formatWorkflowSizeWarningLog({
        axis: 'agents',
        scheduledAgents: 16,
        totalTokens: 0,
        projectedTokens: 1_120_000,
        agentCap: 15,
        tokenCap: 1_500_000,
        capFromGuideline: true,
        at: 0,
      }),
    ).toBe(
      '[size] Large workflow: 16 agents scheduled (warning threshold 15, from the size guideline) — /workflows to stop.',
    );
  });

  it('names the projection on the token axis', () => {
    expect(
      formatWorkflowSizeWarningLog({
        axis: 'tokens',
        scheduledAgents: 22,
        totalTokens: 0,
        projectedTokens: 1_540_000,
        agentCap: 25,
        tokenCap: 1_500_000,
        capFromGuideline: false,
        at: 0,
      }),
    ).toBe(
      '[size] Large workflow: ~1,540,000 output tokens projected (warning threshold 1,500,000) — /workflows to stop.',
    );
  });
});

// 【補足】unknown を WorkflowSizeWarning と見なせるかの型ガード（`value is T` を返す関数）の検証。
// 永続化された値など外部由来のデータを安全に扱うため、形が崩れた値を確実に弾くことを確認する。
describe('isWorkflowSizeWarning', () => {
  const valid = {
    axis: 'agents',
    scheduledAgents: 16,
    totalTokens: 0,
    projectedTokens: 0,
    agentCap: 15,
    tokenCap: 1_500_000,
    capFromGuideline: true,
    at: 1,
  };

  it('accepts a well-formed warning', () => {
    expect(isWorkflowSizeWarning(valid)).toBe(true);
  });

  it.each([
    ['an unknown axis', { ...valid, axis: 'time' }],
    ['a missing count', { ...valid, scheduledAgents: undefined }],
    ['a non-finite number', { ...valid, tokenCap: Number.NaN }],
    ['a non-boolean source flag', { ...valid, capFromGuideline: 'yes' }],
    ['null', null],
  ])('rejects %s', (_name, value) => {
    expect(isWorkflowSizeWarning(value)).toBe(false);
  });
});
