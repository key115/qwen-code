/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Deterministic replay of the #14019 acceptance cases through the real daemon,
 * Web Shell, bundled Generated UI provider and Chromium. The model is replaced
 * by reference documents, so this measures what the runtime and host support.
 *
 * Opt-in: set QWEN_GENERATED_UI_ACCEPTANCE=1 (needs a bundled `dist/cli.js`
 * via TEST_CLI_PATH and Playwright Chromium). The expected status table is
 * pinned: a later stage that adds a capability flips its entries here.
 *
 * 日本語
 * #14019 の受け入れケースを、本物のデーモン・Web Shell・同梱 Generated UI プロバイダー・Chromium を通して
 * 決定的に再生（replay）するテスト。モデルは参照ドキュメントに置き換えられているので、
 * ランタイムとホストが何をサポートしているかを計測する。
 *
 * オプトイン方式: QWEN_GENERATED_UI_ACCEPTANCE=1 を設定する（TEST_CLI_PATH で指定するバンドル済みの
 * `dist/cli.js` と Playwright の Chromium が必要）。期待される状態の表は固定されている:
 * 後の段階（stage）で機能を追加したら、ここで該当するエントリーを切り替える。
 *
 * 【補足】このファイルの役割: 4 つのケース（bill / checklist / form / comparator）を replay.ts の台本で実行し、
 * チェック結果の状態マップを末尾の EXPECTED と完全一致で比較する。live.test.ts と違い、こちらは合否を判定する。
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import { errors } from 'playwright';
import { afterEach, describe, expect, it } from 'vitest';
import {
  runActivityForm,
  runBillSplitter,
  runChecklist,
  runComparator,
} from './cases.js';
import {
  SHOW_TOOL,
  setValue,
  startAcceptanceEnv,
  text,
  waitForStill,
  type AcceptanceEnv,
  type ReplayScript,
} from './harness.js';
import {
  ACTIVITY_FORM_PROMPT,
  BILL_SPLITTER_PROMPT,
  CHECKLIST_PROMPT,
  COMPARATOR_PROMPT,
  COMPARATOR_RESET_PROMPT,
  COMPARATOR_SUPPORT_PROMPT,
} from './prompts.js';
import {
  activityFormReplay,
  billSplitterReplay,
  checklistReplay,
  comparatorReplay,
} from './replay.js';
import {
  renderMarkdown,
  statusMap,
  type CaseResult,
  type CheckResult,
} from './report.js';
import { toolUse } from './tool-use.js';

const enabled = process.env['QWEN_GENERATED_UI_ACCEPTANCE'] === '1';

// 【補足】テストごとに起動した環境は afterEach で必ず閉じる（失敗時もデーモンやブラウザーを残さない）。
let env: AcceptanceEnv | undefined;
afterEach(async () => {
  await env?.close();
  env = undefined;
});

// 【補足】1 ケースを replay モードで実行して CaseResult を返す共通処理。
// 途中で、メインエージェントのリクエストに Generated UI ツールと Skill ツール以外が提示されていないことも
// 確認する（settings.json の deny 設定が効いていることの検証）。
// QWEN_GENERATED_UI_ACCEPTANCE_OUT があれば結果を JSON で保存し、Markdown 表をコンソールに出す。
async function run(
  name: string,
  script: ReplayScript,
  drive: (env: AcceptanceEnv) => Promise<CheckResult[]>,
  workspaces = 1,
): Promise<CaseResult> {
  env = await startAcceptanceEnv({
    mode: { kind: 'replay', script },
    workspaces,
  });
  const checks = await drive(env);
  const requests = env.mainRequests();
  const otherTools = new Set(
    requests
      .flatMap((request) => request.tools)
      .filter((name) => name !== SHOW_TOOL && name !== ToolNames.SKILL),
  );
  expect([...otherTools]).toEqual([]);
  const result: CaseResult = {
    case: name,
    model: 'replay',
    trial: 1,
    ...toolUse(requests),
    secondsToFirstCard:
      env.firstCardMs === undefined
        ? undefined
        : Math.round(env.firstCardMs / 1000),
    checks,
  };
  const out = process.env['QWEN_GENERATED_UI_ACCEPTANCE_OUT'];
  if (out) {
    await fs.mkdir(out, { recursive: true });
    await fs.writeFile(
      path.join(out, `replay-${name}.json`),
      JSON.stringify(result, null, 2),
    );
  }
  console.log(renderMarkdown([result]));
  return result;
}

// 【補足】4 つのケーステストは、状態マップが EXPECTED と一致し、VIEW_ERROR が 0 件であることを要求する。
// 参照ドキュメントは正しく作られているはずなので、VIEW_ERROR はホスト側の退行を意味する。
describe.runIf(enabled)('Generated UI acceptance replay (#14019)', () => {
  it('bill splitter', async () => {
    const result = await run('bill', billSplitterReplay, (e) =>
      runBillSplitter(e, BILL_SPLITTER_PROMPT),
    );
    expect(statusMap([result])).toEqual(EXPECTED.bill);
    expect(result.viewErrors).toBe(0);
  }, 600_000);

  it('checklist', async () => {
    const result = await run('checklist', checklistReplay, (e) =>
      runChecklist(e, CHECKLIST_PROMPT),
    );
    expect(statusMap([result])).toEqual(EXPECTED.checklist);
    expect(result.viewErrors).toBe(0);
  }, 600_000);

  it('activity form', async () => {
    const result = await run('form', activityFormReplay, (e) =>
      runActivityForm(e, ACTIVITY_FORM_PROMPT),
    );
    expect(statusMap([result])).toEqual(EXPECTED.form);
    expect(result.viewErrors).toBe(0);
  }, 600_000);

  it('comparator', async () => {
    const result = await run('comparator', comparatorReplay, (e) =>
      runComparator(e, {
        initial: COMPARATOR_PROMPT,
        support: COMPARATOR_SUPPORT_PROMPT,
        reset: COMPARATOR_RESET_PROMPT,
      }),
    );
    expect(statusMap([result])).toEqual(EXPECTED.comparator);
    expect(result.viewErrors).toBe(0);
  }, 900_000);

  // 【補足】比較器の参照ドキュメントの席数上限の境界テスト:
  //   - 500 席ではエクスポート（CSV ダウンロード、ファイル名 plans.csv）が成功する
  //   - 501 席では検証メッセージが表示され、エクスポートを押してもダウンロードが発生しない
  //     （2 秒以内に download イベントが来ず TimeoutError になることを確認）
  // Promise.all で「ダウンロード待ち」と「クリック」を同時に始めるのは、クリック後に待ち始めると
  // イベントを取り逃がすことがあるため（Playwright の定石）。
  it('exports at the reference seat limit and rejects seats above it', async () => {
    env = await startAcceptanceEnv({
      mode: { kind: 'replay', script: comparatorReplay },
    });
    await env.startSession(COMPARATOR_PROMPT);
    const { view } = await env.waitForCard(0);
    await env.waitForIdle();
    const seats = view.locator('#seats');
    const exportButton = view.locator('#export');

    await setValue(view, 'seats', '500');
    await seats.blur();
    await expect
      .poll(() => text(view, 'selected'), { timeout: 5_000 })
      .toContain('500 seats');
    await exportButton.scrollIntoViewIfNeeded();
    await waitForStill(exportButton);
    const [file] = await Promise.all([
      env.page.waitForEvent('download', { timeout: 5_000 }),
      exportButton.click(),
    ]);
    expect(file.suggestedFilename()).toBe('plans.csv');

    await setValue(view, 'seats', '501');
    await seats.blur();
    await expect
      .poll(() => text(view, 'selected'), { timeout: 5_000 })
      .toBe('Seats must be a whole number from 1 to 500.');
    await waitForStill(exportButton);
    await Promise.all([
      expect(
        env.page.waitForEvent('download', { timeout: 2_000 }),
      ).rejects.toBeInstanceOf(errors.TimeoutError),
      exportButton.click(),
    ]);
  }, 600_000);
});

/**
 * Baseline on main, 2026-11. Every check passes: the checklist keeps its items
 * through saved view state (stage 6), the bill splitter's copy and the
 * comparator's export go through the host, and the comparator's follow-ups
 * revise the earlier card (stage 8).
 *
 * 日本語
 * main ブランチでのベースライン（2026-11）。すべてのチェックが pass する: チェックリストは保存された
 * ビューの状態で項目を保持し（stage 6）、割り勘のコピーと比較器のエクスポートはホストを経由し、
 * 比較器の追加依頼は以前のカードを改訂する（stage 8）。
 * 【補足】キーは `<ケース>.<チェック名>`。cases.ts のチェック ID と report.ts の statusMap() の出力に対応する。
 */
const EXPECTED: Record<string, Record<string, string>> = {
  bill: {
    'bill.called-tool': 'pass',
    'bill.defaults': 'pass',
    'bill.scenario': 'pass',
    'bill.conserves-cents': 'pass',
    'bill.fair-rounding': 'pass',
    'bill.chart-updates': 'pass',
    'bill.rejects-invalid': 'pass',
    'bill.copies-current': 'pass',
    'bill.reset': 'pass',
    'bill.edits-start-no-turn': 'pass',
  },
  checklist: {
    'checklist.called-tool': 'pass',
    'checklist.empty-state': 'pass',
    'checklist.add': 'pass',
    'checklist.check-and-filter': 'pass',
    'checklist.delete': 'pass',
    'checklist.repeated-undo': 'pass',
    'checklist.edit': 'pass',
    'checklist.persists-after-reload': 'pass',
    'checklist.persists-after-reopen': 'pass',
    'checklist.save-acknowledged': 'pass',
    'checklist.isolated-across-sessions': 'pass',
  },
  form: {
    'form.called-tool': 'pass',
    'form.edits-start-no-turn': 'pass',
    'form.first-click-submits': 'pass',
    'form.one-submission': 'pass',
    'form.submits-every-field': 'pass',
    'form.reports-acceptance': 'pass',
    'form.answer-uses-values': 'pass',
  },
  comparator: {
    'comparator.called-tool': 'pass',
    'comparator.monthly-vs-payment': 'pass',
    'comparator.support-totals': 'pass',
    'comparator.keeps-choices': 'pass',
    'comparator.extends-existing-card': 'pass',
    'comparator.exports-current-csv': 'pass',
    'comparator.reset-via-follow-up': 'pass',
  },
};
