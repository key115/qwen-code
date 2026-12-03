/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Live evaluation of the #14019 acceptance cases with a real model. Not a
 * pass/fail gate: it writes a per-check report so stages can be compared.
 *
 * Opt-in. Set QWEN_GENERATED_UI_LIVE=1 and, for the gating model,
 *   QWEN_GENERATED_UI_LIVE_BASE_URL  OpenAI-compatible base URL
 *   QWEN_GENERATED_UI_LIVE_API_KEY   API key (never written to the report)
 *   QWEN_GENERATED_UI_LIVE_MODEL     model ID, e.g. a Qwen flagship model
 * Optionally a non-gating comparison model with the same three variables
 * under the QWEN_GENERATED_UI_COMPARE_ prefix, QWEN_GENERATED_UI_LIVE_TRIALS
 * (default 1), QWEN_GENERATED_UI_LIVE_CASES (comma-separated subset) and
 * QWEN_GENERATED_UI_ACCEPTANCE_OUT for the report directory.
 *
 * 日本語
 * #14019 の受け入れケースを実モデルで評価する live テスト。合否のゲートではない:
 * 段階（stage）間で比較できるよう、チェックごとのレポートを書き出す。
 *
 * オプトイン方式。QWEN_GENERATED_UI_LIVE=1 を設定し、判定対象（gating）モデルとして次を設定する:
 *   QWEN_GENERATED_UI_LIVE_BASE_URL  OpenAI 互換のベース URL
 *   QWEN_GENERATED_UI_LIVE_API_KEY   API キー（レポートには決して書かれない）
 *   QWEN_GENERATED_UI_LIVE_MODEL     モデル ID（例: Qwen のフラッグシップモデル）
 * 任意で、QWEN_GENERATED_UI_COMPARE_ プレフィックスの同じ 3 変数による判定対象外の比較用モデル、
 * QWEN_GENERATED_UI_LIVE_TRIALS（既定 1）、QWEN_GENERATED_UI_LIVE_CASES（カンマ区切りの部分集合）、
 * レポート出力先ディレクトリの QWEN_GENERATED_UI_ACCEPTANCE_OUT を指定できる。
 *
 * 【補足】このファイルの役割: live 評価のエントリーポイント。モデル × ケース × トライアルの全組み合わせを
 * 順番に live-case.ts の runLiveCase() で実行し、report.ts の renderMarkdown() で表にしてコンソールと
 * 出力ディレクトリ（JSON と Markdown）へ書く。ケース本体は cases.ts、プロンプトは prompts.ts。
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  runActivityForm,
  runBillSplitter,
  runChecklist,
  runComparator,
} from './cases.js';
import type { AcceptanceEnv } from './harness.js';
import { runLiveCase } from './live-case.js';
import { liveModels, selectCases } from './live-config.js';
import {
  ACTIVITY_FORM_PROMPT,
  BILL_SPLITTER_PROMPT,
  CHECKLIST_PROMPT,
  COMPARATOR_PROMPT,
  COMPARATOR_RESET_PROMPT,
  COMPARATOR_SUPPORT_PROMPT,
} from './prompts.js';
import { renderMarkdown, type CaseResult, type CheckResult } from './report.js';

const enabled = process.env['QWEN_GENERATED_UI_LIVE'] === '1';
// Validated only when enabled, so collecting this file stays harmless.
// 有効時にだけ検証するので、vitest がこのファイルを収集するだけなら害はない。
// 【補足】TRIALS が数値でない・0 以下などの場合は 1 にする（NaN は `|| 1` で 1 になる）。
const models = enabled ? liveModels(process.env) : [];
const trials = Math.max(
  1,
  Number(process.env['QWEN_GENERATED_UI_LIVE_TRIALS'] ?? '1') || 1,
);

// 【補足】ケース名 → ケース本体の対応表。QWEN_GENERATED_UI_LIVE_CASES で指定する名前はこのキー。
// comparator は初回・サポート追加・リセットの 3 つのプロンプトで会話を続けるケース。
const CASES: Record<string, (env: AcceptanceEnv) => Promise<CheckResult[]>> = {
  bill: (env) => runBillSplitter(env, BILL_SPLITTER_PROMPT),
  checklist: (env) => runChecklist(env, CHECKLIST_PROMPT),
  form: (env) => runActivityForm(env, ACTIVITY_FORM_PROMPT),
  comparator: (env) =>
    runComparator(env, {
      initial: COMPARATOR_PROMPT,
      support: COMPARATOR_SUPPORT_PROMPT,
      reset: COMPARATOR_RESET_PROMPT,
    }),
};
const caseNames = enabled
  ? selectCases(Object.keys(CASES), process.env['QWEN_GENERATED_UI_LIVE_CASES'])
  : [];

// 【補足】describe.runIf(enabled) で、環境変数が無いときはスイート全体をスキップする。
// 唯一の期待値は「全組み合わせ分の結果が揃ったこと」だけで、個々のチェックの fail ではテストを落とさない
// （評価であってゲートではないため）。タイムアウトは 4 時間。
describe.runIf(enabled)('Generated UI acceptance, live models (#14019)', () => {
  it(
    'runs every selected case for every configured model',
    async () => {
      const results: CaseResult[] = [];
      for (const model of models) {
        for (const name of caseNames) {
          for (let trial = 1; trial <= trials; trial++) {
            results.push(await runLiveCase(model, name, trial, CASES[name]));
          }
        }
      }
      const report = renderMarkdown(results);
      console.log(report);
      const out = process.env['QWEN_GENERATED_UI_ACCEPTANCE_OUT'];
      if (out) {
        await fs.mkdir(out, { recursive: true });
        // 【補足】ファイル名に使えるよう、ISO 時刻の ':' と '.' を '-' に置き換えたタイムスタンプ。
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        await fs.writeFile(
          path.join(out, `live-${stamp}.json`),
          JSON.stringify(results, null, 2),
        );
        await fs.writeFile(path.join(out, `live-${stamp}.md`), report);
      }
      expect(results.length).toBe(models.length * caseNames.length * trials);
    },
    4 * 60 * 60 * 1000,
  );
});
