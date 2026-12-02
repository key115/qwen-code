/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: workflow-resume-call.ts（中断・失敗したワークフロー実行を再開するための
// `Workflow({...})` ツール呼び出し文字列を組み立てる処理）の単体テスト。
// この文字列はモデルにそのまま見せられ、次のツール呼び出しにコピーされるので、
// 1. JSON として正しく往復できる（パスのエスケープ）
// 2. 1 行で制御文字を含まない（モデルの出力や端末を乱さない）
// 3. args が長すぎれば途中で切らずに省く（壊れた JSON を貼らせない）
// ことが重要。元の args が欠けても再開は動いてしまい、ジャーナル（完了済み dispatch の記録）のキーが
// 一致せず全部やり直しになるため、誤りに気付きにくい。
// 呼び出し元: packages/core/src/tools/workflow/workflow.ts、workflow-run-registry.ts、
// packages/cli/src/utils/interrupted-workflow-runs.ts。
import { describe, expect, it } from 'vitest';
import {
  buildResumeCall,
  RESUME_ARGS_CHARS,
  serializeResumeArgs,
} from './workflow-resume-call.js';

describe('workflow resume call', () => {
  // 【補足】検証内容: バックスラッシュを含む Windows パスが JSON 文字列リテラルとして出力され、
  // JSON.parse で元のパスに戻ること。`!`（非 null アサーション）は「ここでは undefined でない」と
  // コンパイラに伝える TypeScript の記法（直前の toBeDefined で保証済み）。
  it('quotes Windows paths as a round-trippable string literal', () => {
    const scriptPath = 'C:\\Users\\nina\\tasks\\wf_0123.js';
    const call = buildResumeCall({ runId: 'wf_0123', scriptPath });
    const literal = call?.match(/scriptPath: (.*), resumeFromRunId:/)?.[1];

    expect(literal).toBeDefined();
    expect(JSON.parse(literal!)).toBe(scriptPath);
  });

  // 【補足】検証内容: パスに改行・CR・ANSI エスケープが含まれても、呼び出し文字列に現れないこと。
  it('keeps model-visible calls on one sanitized line', () => {
    const call = buildResumeCall({
      runId: 'wf_0123',
      scriptPath: '/tmp/evil\n\r\u001b[31m.js',
    });

    expect(call).not.toContain('\n');
    expect(call).not.toContain('\r');
    expect(call).not.toContain('\u001b');
  });

  // 【補足】検証内容: args の JSON 文字列（引用符 2 文字込み）がちょうど上限なら埋め込み、1 文字でも超えたら
  // null（埋め込まない）を返すこと。undefined の args も null。境界値テスト。
  it('bounds serialized args without emitting partial JSON', () => {
    expect(serializeResumeArgs('x'.repeat(RESUME_ARGS_CHARS - 2))).toHaveLength(
      RESUME_ARGS_CHARS,
    );
    expect(serializeResumeArgs('x'.repeat(RESUME_ARGS_CHARS - 1))).toBeNull();
    expect(serializeResumeArgs(undefined)).toBeNull();
  });

  // 【補足】検証内容: 名前指定のみ許可 (nameOnly) のセッションでは name で再開呼び出しを作り、
  // 名前の無い実行は null（案内しない）になること。制限が無いときは名前があっても scriptPath を使うこと。
  // A name-only session refuses `scriptPath`, so the call the model is handed
  // has to name the workflow — and a run with no name has no call to hand it.
  //
  // 日本語
  // 名前だけを許可するセッションは scriptPath を拒否するので、モデルに渡す呼び出しは
  // ワークフロー名を指定します。名前がない実行には、案内できる呼び出しもありません。
  it('names the workflow in a name-only session, and offers nothing without a name', () => {
    const target = {
      runId: 'wf_0123',
      scriptPath: '/proj/.qwen/workflows/audit.js',
      resumeName: 'gcp:audit',
      args: { scope: 'src' },
    };

    expect(buildResumeCall({ ...target, nameOnly: true })).toBe(
      'Workflow({ name: "gcp:audit", resumeFromRunId: "wf_0123", args: {"scope":"src"} })',
    );
    expect(
      buildResumeCall({ ...target, resumeName: undefined, nameOnly: true }),
    ).toBeNull();
    // Outside the lock the name is not used, even when the run has one: a
    // grant written for the path keeps matching the resume.
    //
    // 日本語
    // パスの利用制限がない場合は、名前があってもパスを使います。
    // こうすることで、パスに対して記録した許可が再開にも引き続き一致します。
    expect(buildResumeCall(target)).toBe(
      'Workflow({ scriptPath: "/proj/.qwen/workflows/audit.js", resumeFromRunId: "wf_0123", args: {"scope":"src"} })',
    );
  });

  // 【補足】検証内容: 名前に含まれる改行・ANSI エスケープも除去され、1 行の呼び出しになること。
  it('keeps a name-only resume call on one sanitized line', () => {
    const call = buildResumeCall({
      runId: 'wf_0123',
      resumeName: 'audit\n\u001b[31m',
      nameOnly: true,
    });

    expect(call).toBe(
      'Workflow({ name: "audit", resumeFromRunId: "wf_0123" })',
    );
  });

  // 【補足】検証内容: 呼び出し側 (surface) が resumeInBackground を指定したときだけ
  // run_in_background: true を付けること。
  it('preserves background mode only when requested by the surface', () => {
    const call = buildResumeCall({
      runId: 'wf_0123',
      scriptPath: '/tmp/wf.js',
      resumeInBackground: true,
    });

    expect(call).toContain('run_in_background: true');
  });
});
