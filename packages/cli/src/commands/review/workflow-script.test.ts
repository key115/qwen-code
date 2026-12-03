/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import * as vm from 'node:vm';
import { REVIEW_BUILTIN_SUBAGENT_TYPE } from '@qwen-code/qwen-code-core';
import {
  buildReviewWorkflowScript,
  FAN_OUT_BODY,
  type WorkflowAgentSpec,
} from './workflow-script.js';

// 【補足】このファイルの役割: packages/cli/src/commands/review/workflow-script.ts の
// buildReviewWorkflowScript()（レビュー担当サブエージェントを並列起動するワークフロースクリプトを生成する関数）
// の単体テスト。生成スクリプトは packages/cli/src/commands/review/emit-workflow.ts から一時ファイルに保存され、
// Workflow ツールの vm サンドボックスで実行される。
// テストの方針は「生成された文字列を実際に動かす」こと。Node.js の vm モジュール（別のグローバル環境で
// JavaScript を実行する仕組み。Java でいえば別クラスローダーでスクリプトを評価するイメージ）を使い、
// agent / parallel / phase / log を偽物に差し替えて、どのプロンプトがどのオプションで起動されたかを記録する。
// 検証の柱は次のとおり:
// 1. サンドボックスの制約（meta が純粋リテラル、Date/Math.random 不使用）を満たすこと
// 2. 全担当者を並列に、正しいサブエージェント型・作業ディレクトリで起動すること
// 3. 一部でも担当者が結果を返さなければ、失敗として明示的に例外にすること（不完全なレビューを完了扱いしない）

// The generated script is executed here, not merely parsed — which is the
// reason the logic is a fixed constant and only the roster is spliced in.
// Every case below runs the REAL output of `buildReviewWorkflowScript`, so a
// roster that serialized wrong would fail these as surely as a broken loop.
//
// The harness mirrors the runtime's execution shape (workflow-sandbox.ts)
// rather than importing it — `createWorkflowSandbox` is not exported from
// the core package, and exporting it for this test would be a cross-package
// change for no gain in what is being checked:
//   - the meta block is STRIPPED, never executed: the sandbox parses it as
//     a pure literal, so no live `meta` binding may reach the body;
//   - the body runs inside the runtime's strict-mode async IIFE wrapper, so
//     an undeclared assignment throws here like it throws at dispatch;
//   - the body runs in a vm context binding only the globals this harness
//     stands in for — a host-only global like `setTimeout` fails here like
//     it fails in the sandbox;
//   - the `agent` stub applies the runtime's option gates.
// What it does not mirror: the sandbox's throwing Date/Math replacements
// (a fresh vm context has a real Date, so the determinism case asserts on
// the source instead) and the meta literal parser (not exported from the
// core package; the meta block's purity is asserted on the source below).
//
// The runtime's option allowlist (workflow-sandbox.ts): a key outside it is
// a typo the sandbox refuses at dispatch, so it must be refused here.
// 生成スクリプトを解析するだけでなく実際に動かすため、ロジックを定数として固定し、担当者一覧だけを差し込む。
// 各テストは buildReviewWorkflowScript の実出力を使い、ループの異常も一覧のシリアライズの誤りも検出する。
// core が公開していない createWorkflowSandbox をテストのためだけにパッケージ越しに公開せず、workflow-sandbox.ts の実行形式を再現する。
// meta ブロックは純粋なリテラルとして解析後に取り除き、本文に実行可能な meta を渡さない。
// 本文は厳格モードの非同期即時実行関数で動かし、未宣言変数への代入は実際と同じく例外にする。
// vm コンテキストにはテストで代用したグローバルだけを与え、ホスト専用の setTimeout などは実環境と同じく使えない。
// agent スタブも実際のオプション検査を使う。
// 新しい vm には本物の Date があるため、日付・乱数の禁止はソースを検査する。
// また非公開の meta パーサーは再現せず、リテラルの純粋性を下でソースに対して確認する。
// オプションは実環境の許可リストに合わせ、未知のキーをここでも拒否する。
const KNOWN_AGENT_OPTS = [
  'label',
  'phase',
  'schema',
  'model',
  'effort',
  'isolation',
  'agentType',
  'stallMs',
  'workingDir',
  'disallowedTools',
  'tools',
];

// 【補足】生成スクリプトを実行環境に近い形で動かすテスト用ハーネス。
// 戻り値: result（スクリプトの return 値）/ dispatched（agent() に渡されたプロンプトとオプションの記録）/
// logs（log() の出力）/ phases（phase() で宣言された工程名）。
// dispatch 引数でサブエージェントの応答（成功・失敗・遅延）をテストごとに自由に決められる。
async function runScript(
  script: string,
  dispatch: (prompt: string, opts: unknown) => Promise<unknown>,
): Promise<{
  result: unknown;
  dispatched: Array<{ prompt: string; opts: unknown }>;
  logs: string[];
  phases: string[];
}> {
  const dispatched: Array<{ prompt: string; opts: unknown }> = [];
  const logs: string[] = [];
  const phases: string[] = [];

  // The runtime's gates: an unknown option is refused, an empty workingDir
  // is not "no pin", and workingDir together with isolation is a
  // contradiction about who owns the directory's lifetime.
  // 実環境と同様、未知のオプションを拒否し、空の workingDir は作業先の指定なしと見なさない。
  // workingDir と isolation の併用はディレクトリの寿命をどちらが管理するか矛盾する。
  const agent = async (prompt: string, opts: Record<string, unknown>) => {
    const options = opts ?? {};
    for (const key of Object.keys(options)) {
      if (!KNOWN_AGENT_OPTS.includes(key)) {
        throw new Error(`agent({${key}}): unknown option.`);
      }
    }
    if (options['workingDir'] !== undefined) {
      if (
        typeof options['workingDir'] !== 'string' ||
        options['workingDir'].trim().length === 0
      ) {
        throw new Error('agent({workingDir}): must be a non-empty string.');
      }
      if (options['isolation'] !== undefined) {
        throw new Error(
          'agent({workingDir, isolation}): incompatible options.',
        );
      }
    }
    dispatched.push({ prompt, opts: options });
    return dispatch(prompt, options);
  };
  // Mirrors the runtime's errors-as-data contract: a thunk that rejects
  // becomes a `null` element, and the call itself never rejects.
  // 実環境と同じくエラーをデータとして扱う。
  // 遅延実行する関数が失敗するとその要素を null にし、全体の呼び出しは reject しない。
  const parallel = async (thunks: Array<() => Promise<unknown>>) =>
    Promise.all(thunks.map((t) => t().catch(() => null)));
  const phase = (title: string): void => {
    phases.push(title);
  };
  const log = (message: string): void => {
    logs.push(message);
  };

  // Strip the meta block exactly like the runtime does — it is parsed as a
  // pure literal there, never executed, so the body must run with no `meta`
  // binding either.
  // 実環境と同じく meta ブロックを取り除く。
  // そこで純粋なリテラルとして解析し実行はしないので、本文でも meta という束縛を参照できないようにする。
  const body = script.slice(script.indexOf('\n};') + '\n};'.length);
  // The runtime's wrapper: an async IIFE under 'use strict'.
  // 実環境のラッパーは 'use strict' で動作する非同期の即時実行関数。
  const wrapped = `(async () => {'use strict';\n${body}\n})()`;
  const context = vm.createContext({ agent, parallel, phase, log });
  const result: unknown = await new vm.Script(wrapped).runInContext(context);
  return { result, dispatched, logs, phases };
}

// 【補足】テストで使う 3 人の担当者。key は役割の識別子、prompt は CLI が事前に組み立てたプロンプト文字列の代わり。
const AGENTS: WorkflowAgentSpec[] = [
  { key: '1a', prompt: 'PROMPT-1a' },
  { key: '2', prompt: 'PROMPT-2' },
  { key: '7', prompt: 'PROMPT-7' },
];

describe('the generated review batch script', () => {
  // 【補足】スクリプト先頭が `export const meta = {` で始まり、meta ブロック内に `${`・function・`...` が無いこと。
  // サンドボックスは meta を実行せずリテラルとして解析するため、式が混ざると起動時に拒否される。
  it('opens with a meta block the sandbox will accept as a pure literal', () => {
    const script = buildReviewWorkflowScript(AGENTS);
    expect(script.startsWith('export const meta = {')).toBe(true);
    const metaBlock = script.slice(0, script.indexOf('\n};') + 3);
    // `meta` is read before anything executes, so it may hold no variable,
    // call, spread or interpolation.
    // meta は何も実行する前に読むため、変数、関数呼び出し、スプレッド、文字列補間を含められない。
    expect(metaBlock).not.toMatch(/\$\{|\bfunction\b|\.\.\./);
  });

  // 【補足】ワークフローは中断後の再開（resume）で同じ処理を再生できるよう決定的である必要があり、
  // サンドボックスは日付・乱数の API を呼ぶと例外にする。vm ハーネスでは再現できないのでソース文字列を検査する。
  it('uses no non-deterministic builtin — the sandbox throws on them', () => {
    const script = buildReviewWorkflowScript(AGENTS);
    expect(script).not.toContain('Date.now');
    expect(script).not.toContain('Math.random');
    expect(script).not.toContain('new Date');
    // The sandbox's safeDate throws on these forms too, and the vm harness
    // cannot stand in for it — a fresh context carries a working Date.
    // サンドボックスの safeDate はこれらの形式でも例外を送出するが、新しい vm コンテキストでは Date が動作するため、このテスト用の仕組みで代用できない。
    expect(script).not.toContain('Date.parse');
    expect(script).not.toContain('Date.UTC');
    expect(script).not.toMatch(/\bDate\s*\(/);
  });

  // 【補足】担当者 3 人がそれぞれ 1 回ずつ、'Review' という 1 つの工程（phase）の中で起動され、
  // 結果に担当者数（rosterSize）と欠けた役割（missingRoles: 空）が入ることを確認する。
  it('dispatches every agent in the roster, once each, in one phase', async () => {
    const { result, dispatched, phases } = await runScript(
      buildReviewWorkflowScript(AGENTS),
      async (prompt) => `said:${prompt}`,
    );
    expect(dispatched).toHaveLength(3);
    expect(phases).toEqual(['Review']);
    expect((result as { rosterSize: number }).rosterSize).toBe(3);
    expect((result as { missingRoles: string[] }).missingRoles).toEqual([]);
  });

  // 【補足】並列起動の確認。dispatch は barrier（テストが release() するまで解決しない Promise）を待つので、
  // 直列（for ループで 1 件ずつ await）実装なら 1 人目で止まり、started が 1 件にしかならない。
  // `let release!: ...` の `!` は「後で必ず代入される」と TypeScript に伝える確定代入アサーション。
  it('starts both agents before either one can finish', async () => {
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started: string[] = [];
    const completed: string[] = [];
    const run = runScript(
      buildReviewWorkflowScript(AGENTS.slice(0, 2)),
      async (prompt) => {
        started.push(prompt);
        await barrier;
        completed.push(prompt);
        return `said:${prompt}`;
      },
    );
    try {
      // Neither dispatch can finish until the test releases the barrier.
      // A serial await loop reaches this assertion with only its first agent.
      // テスト側が待機を解除するまでどちらの起動も終了できない。
      // 直列に await するループなら、ここに到達した時点では最初の担当者しか起動していない。
      expect(started).toEqual(['PROMPT-1a', 'PROMPT-2']);
      expect(completed).toEqual([]);
    } finally {
      release();
      await run;
    }
    expect(completed).toHaveLength(2);
  });

  it('passes each prompt through untouched, having survived serialization', async () => {
    // The prompts are values the CLI computed and this file carries. The
    // script's contract is that it does not read, trim, wrap or annotate
    // them — the property the whole change exists to make structural. The
    // awkward characters are here because the roster reaches the script
    // through JSON embedded in JavaScript source, where a stray backtick,
    // backslash or `${` would previously have ended the literal.
    // プロンプトは CLI が算出した値としてファイルに格納する。
    // スクリプトはその内容を読み直したり、前後の空白を取り除いたり、囲んだり注釈を加えたりしない。
    // JavaScript ソース中に JSON として埋め込む際、バッククォート、バックスラッシュ、補間の開始記号などがリテラルを途中で終わらせていたため、そのような文字を含めて確認する。
    const tricky: WorkflowAgentSpec[] = [
      {
        key: 'x',
        prompt: 'back`tick ${notInterpolated} \\ "quote" \n newline',
      },
      { key: 'y', prompt: "</script> and 'single' quotes" },
    ];
    const { dispatched } = await runScript(
      buildReviewWorkflowScript(tricky),
      async (prompt) => `said:${prompt}`,
    );
    expect(dispatched.map((d) => d.prompt)).toEqual([
      'back`tick ${notInterpolated} \\ "quote" \n newline',
      "</script> and 'single' quotes",
    ]);
  });

  it('asks for the same subagent type the hand-launched path requires', async () => {
    // The hand-launched path is mandated to set `subagent_type:
    // "review-agent"` (SKILL.md, TYPE_NOTE, and the registry's explicit tool
    // list). Dispatching any other type — including the inherit-everything
    // `general-purpose` default — runs a different agent over identical
    // prompts and makes the A/B between the two paths unreadable. Both
    // dispatch branches are exercised: the worktree-pinned shape and the
    // shape a review without a worktree takes.
    // 手動起動では SKILL.md、TYPE_NOTE、レジストリの明示的ツール一覧に従い、subagent_type に review-agent を指定する。
    // 全能力を引き継ぐ既定の general-purpose など別の型では、同じプロンプトでも違うエージェントが走り、両方式を比較できない。
    // 専用ワークツリーに固定する場合と、ワークツリーがない場合の両方で確かめる。
    for (const script of [
      buildReviewWorkflowScript(AGENTS),
      buildReviewWorkflowScript(AGENTS, '/tmp/review-pr-42'),
    ]) {
      const { dispatched } = await runScript(
        script,
        async (prompt) => `said:${prompt}`,
      );
      for (const d of dispatched) {
        expect((d.opts as { agentType: string }).agentType).toBe(
          REVIEW_BUILTIN_SUBAGENT_TYPE,
        );
      }
      expect(
        dispatched.map((d) => (d.opts as { label: string }).label),
      ).toEqual(['1a', '2', '7']);
    }
  });

  // The pin is the whole reason a worktree review may take this path at all.
  // Without it every dispatched agent reads the user's main checkout and
  // reports findings that describe the wrong tree — plausibly, and at length.
  // 作業先を固定できるからこそ、ワークツリーを使うレビューもこの経路を選べる。
  // 指定がなければ各担当者が利用者のメインのチェックアウトを読み、もっともらしく詳しくても違うツリーに対する指摘を返してしまう。
  it('pins every agent to the review worktree when the plan has one', async () => {
    const { dispatched } = await runScript(
      buildReviewWorkflowScript(AGENTS, '/tmp/review-pr-42'),
      async (prompt) => `said:${prompt}`,
    );
    expect(dispatched).toHaveLength(3);
    for (const d of dispatched) {
      expect((d.opts as { workingDir?: string }).workingDir).toBe(
        '/tmp/review-pr-42',
      );
      // Mutually exclusive with the pin; passing both fails every dispatch.
      // 作業先の固定とは相互に排他的で、両方を渡すとすべての起動が失敗する。
      expect((d.opts as { isolation?: unknown }).isolation).toBeUndefined();
    }
  });

  // `agent({workingDir})` refuses an empty string rather than reading it as
  // "no pin", so a review with no worktree must omit the key entirely — not
  // pass null, '' or undefined under it.
  // agent({workingDir}) は空文字列を作業先の指定なしと扱わずに拒否する。
  // ワークツリーがない場合は null、空文字列、undefined を渡すのでなく、キー自体を省く。
  it('omits the pin entirely for a review with no worktree', async () => {
    for (const absent of [undefined, '']) {
      const { dispatched } = await runScript(
        buildReviewWorkflowScript(AGENTS, absent),
        async (prompt) => `said:${prompt}`,
      );
      for (const d of dispatched) {
        expect('workingDir' in (d.opts as object)).toBe(false);
      }
    }
  });

  // A required agent that died must fail the step, not shrink it: the roster
  // is the set of dimensions the plan says this review needs, and a result
  // missing one reads downstream as a complete review that lacks a
  // dimension. The coverage gate cannot see this class — it asserts
  // launches, and a dead agent WAS launched — so the script itself is the
  // consumer, and names the missing role.
  // 必須の担当者が停止したら、その人の分だけ結果を減らすのではなく工程全体を失敗にする。
  // 計画の担当者一覧は必要な観点を表すので、一つ抜けたまま返せば、その観点を欠くレビューが完了したように見える。
  // 確認処理が検査するのは起動の有無であり、停止した担当者も起動はしている。
  // このためスクリプト自身が検出し、欠けた役割名を知らせる。
  it('rejects, naming the agent, when a dispatched agent returned nothing', async () => {
    // parallel() reports a dead dispatch as a null element rather than
    // throwing. A script that ignored that would return a short findings list
    // with no sign a dimension went unreviewed.
    // parallel() は起動した処理の停止を例外でなく null 要素で表す。
    // 見逃すと、未確認の観点があったことを示さずに短い指摘一覧を返す。
    await expect(
      runScript(buildReviewWorkflowScript(AGENTS), async (prompt) => {
        if (prompt === 'PROMPT-2') throw new Error('agent died');
        return `said:${prompt}`;
      }),
    ).rejects.toThrow(
      /required agents failed to deliver \(2\).*Recover completed results.*retry the missing agents/s,
    );
  });

  // 【補足】担当者が例外ではなく undefined を返した場合も「結果なし」として失敗扱いにし、
  // エラーメッセージに欠けた役割（7）を含めることを確認する。
  it('rejects on an undefined return, not a shorter finding set', async () => {
    await expect(
      runScript(buildReviewWorkflowScript(AGENTS), async (prompt) =>
        prompt === 'PROMPT-7' ? undefined : `said:${prompt}`,
      ),
    ).rejects.toThrow(/required agents failed to deliver \(7\)/);
  });

  it('rejects when a result strips to empty, not as delivered', async () => {
    // A GOAL-mode dispatch can finish with visible text that strips to
    // nothing — a scratchpad-only final message, or a cutoff mid-analysis.
    // It fulfilled, so the null check passes it; counting it delivered would
    // assert a complete fan-out while one dimension contributed nothing, and
    // Step 3D cannot catch it — the agent was launched, so a transcript
    // exists.
    // GOAL モードでは、作業メモだけの最終メッセージや分析途中の打ち切りなど、内部用の文面を取り除くと何も残らない状態で正常終了しうる。
    // null 判定では通ってしまうが、配布完了と数えれば成果のない観点を含む分担を完了扱いにする。
    // 起動自体はされて記録があるため、ステップ 3D では検出できない。
    for (const empty of ['', '   ']) {
      await expect(
        runScript(buildReviewWorkflowScript(AGENTS), async (prompt) =>
          prompt === 'PROMPT-2' ? empty : `said:${prompt}`,
        ),
      ).rejects.toThrow(/required agents failed to deliver \(2\)/);
    }
  });

  // 【補足】各担当者の戻り値が、起動順ではなく担当者一覧の key と対応付けて delivered に入ること。
  // 呼び出し側（レビューの集約処理）は key で「どの観点の結果か」を判断するため。
  it('carries each agent return back under its roster key', async () => {
    const { result } = await runScript(
      buildReviewWorkflowScript(AGENTS),
      async (prompt) => `said:${prompt}`,
    );
    expect(
      (result as { delivered: Array<{ key: string; text: string }> }).delivered,
    ).toEqual([
      { key: '1a', text: 'said:PROMPT-1a' },
      { key: '2', text: 'said:PROMPT-2' },
      { key: '7', text: 'said:PROMPT-7' },
    ]);
  });

  // 【補足】全員が失敗した場合は専用のメッセージで失敗し、復旧の手掛かりとしてワークフローのジャーナルと
  // エージェントの記録（transcript）を示すこと、「クリーンなレビューとして扱うな」と明記すること、
  // スクリプトの再生成（emit-workflow）を勧めないことを確認する。
  it('reports an all-missing batch as incomplete and directs recovery to evidence', async () => {
    const run = runScript(buildReviewWorkflowScript(AGENTS), async () => {
      throw new Error('all dead');
    });
    await expect(run).rejects.toThrow(
      /every agent failed to deliver \(1a, 2, 7\)/,
    );
    const message = await run.catch((err: Error) => err.message);
    expect(message).toContain('workflow journal and agent transcripts');
    expect(message).toContain('Do not treat this batch as a clean review');
    expect(message).not.toContain('emit-workflow');
  });

  it('throws on an empty roster rather than reporting a clean review', async () => {
    // `buildReviewWorkflowScript([])` is not reachable from the command
    // today, but the guard is what makes "nobody ran" impossible to read as
    // "nothing to report" if it ever becomes reachable.
    // 現時点でコマンドから buildReviewWorkflowScript([]) を呼ぶ経路はないが、将来呼ばれても「誰も実行されていない」を「報告事項なし」と誤読させないための検査である。
    await expect(
      runScript(buildReviewWorkflowScript([]), async () => 'unused'),
    ).rejects.toThrow(/roster is empty/);
  });

  it('splices the subagent type as a literal rather than spelling it', () => {
    // The literal comes from the same constant the hand-launched path's
    // TYPE_NOTE reads, so a rename of the builtin agent moves both.
    // 手動起動時の TYPE_NOTE と同じ定数からリテラルを得るため、組み込みエージェントを改名すると両方に反映される。
    const script = buildReviewWorkflowScript(AGENTS);
    expect(script).toContain(
      `const AGENT_TYPE = ${JSON.stringify(REVIEW_BUILTIN_SUBAGENT_TYPE)};`,
    );
  });

  it('keeps the dispatch logic out of the generated half', () => {
    // Only the roster literal varies between reviews. If generation ever
    // starts emitting logic, this fails — and the executable guarantee above
    // stops covering what actually ships.
    // レビューごとに変わるのは担当者一覧のリテラルだけ。
    // 生成側がロジックを書き出すようになればここで失敗する。
    // 上のテストで実行したロジックが、実際に配布するものを保証できなくなるためである。
    const script = buildReviewWorkflowScript(AGENTS);
    expect(script.endsWith(FAN_OUT_BODY)).toBe(true);
    const generated = script.slice(0, script.length - FAN_OUT_BODY.length);
    expect(generated).not.toContain('parallel(');
    expect(generated).not.toContain('agent(');
  });
});

// The harness mirrors the runtime allowlist, so it has to accept what the
// runtime accepts: otherwise the first generated script to use one of these
// options fails here while production runs it.
// テスト用の実行環境は実環境の許可リストを再現するので、実環境が認める値を受理する必要がある。
// そうでなければ本番で使えるオプションを生成スクリプトが初めて使ったところで、テストだけが失敗する。
// 【補足】このテストは生成スクリプトではなくハーネス自身（runScript の agent スタブ）の検査。
// 手書きの小さなスクリプトで effort / disallowedTools を渡し、拒否されずにそのまま記録されることを確認する。
describe('the review harness option mirror', () => {
  it('accepts the effort and disallowedTools options the runtime accepts', async () => {
    const script = [
      'export const meta = {',
      "  name: 'probe',",
      '};',
      "await agent('p', { effort: 'low', disallowedTools: ['write_file'] });",
      "return 'ok';",
    ].join('\n');
    const { result, dispatched } = await runScript(script, async () => 'done');
    expect(result).toBe('ok');
    expect(dispatched).toEqual([
      { prompt: 'p', opts: { effort: 'low', disallowedTools: ['write_file'] } },
    ]);
  });
});
