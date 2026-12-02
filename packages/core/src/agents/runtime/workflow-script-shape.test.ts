/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  describeWorkflowDeterminismViolations,
  scanWorkflowScriptShape,
} from './workflow-script-shape.js';

// 【補足】このファイルの役割: workflow-script-shape.ts（ワークフロースクリプトを実行せずに字句レベルで読む静的解析）の単体テスト。
// scanWorkflowScriptShape() の結果は次の 2 か所で使われる:
// - packages/core/src/tools/workflow/workflow.ts の buildConfirmationStructure()（承認ダイアログに
//   「どこでエージェントを呼ぶか」を step / parallel / loop の行として表示）
// - packages/core/src/agents/runtime/workflow-sandbox.ts の起動前チェック（Date.now() や Math.random() など
//   非決定的な呼び出しがあれば、トークンを使う前に拒否。再開時のジャーナル再生が決定的である必要があるため）
// テストは「行（rows）の分類」「決定性違反の検出」「違反メッセージ」「改行コードの扱い」
// 「入れ子 workflow() 呼び出し」「ホスト資源に依存する agent オプション」の各観点に分かれている。
// パーサーではなくトークナイザーなので、文字列・コメント内の偽の呼び出しを無視できるかも重点的に確かめる。

// 【補足】テスト用ヘルパー: 可変長引数（rest パラメータ。Java の String... に相当）で受けた行を改行で連結し、
// 複数行のスクリプト文字列を作る。行番号（line）の期待値は配列の 1 始まりの位置に対応する。
function script(...lines: string[]): string {
  return lines.join('\n');
}

// 【補足】承認ダイアログ用の行（rows）への分類を検証するグループ。
describe('scanWorkflowScriptShape — rows', () => {
  // 【補足】トップレベルの連続した agent() 呼び出しは 1 つの step 行にまとめられ、
  // prompts は最大 2 件までなので、3 件目（テンプレートリテラル）は含まれない。
  it('merges consecutive top-level calls into one step row', () => {
    const shape = scanWorkflowScriptShape(
      script(
        "const a = await agent('scan package.json')",
        'const b = await agent("scan the lockfile")',
        'await agent(`report ${a} and ${b}`)',
        'return b',
      ),
    );
    expect(shape.agentCalls).toBe(3);
    expect(shape.rows).toEqual([
      {
        kind: 'step',
        count: 3,
        prompts: ['scan package.json', 'scan the lockfile'],
        line: 1,
      },
    ]);
  });

  // 【補足】parallel() / pipeline() の中の呼び出しは並列処理（fan-out）の行に分類される。
  // phase() は行を作らない。テンプレートの ${f} 部分は「…」に要約されることも確認している。
  it('classifies calls inside parallel() and pipeline() as fan-outs', () => {
    const shape = scanWorkflowScriptShape(
      script(
        "phase('Review')",
        'const found = await parallel([',
        "  () => agent('review src/core'),",
        "  () => agent('review src/cli'),",
        '])',
        'const checked = await pipeline(found, (f) => agent(`verify ${f}`))',
      ),
    );
    expect(shape.rows.map((r) => [r.kind, r.count, r.prompts, r.line])).toEqual(
      [
        ['parallel', 2, ['review src/core', 'review src/cli'], 3],
        ['parallel', 1, ['verify …'], 6],
      ],
    );
  });

  // 【補足】ループ内の呼び出しは loop 行になり、ループの先頭部分（while (...)）が condition に入る。
  it('keeps the loop head on a loop row', () => {
    const shape = scanWorkflowScriptShape(
      script(
        "await agent('plan')",
        'while (budget.remaining() > 50_000) {',
        "  await agent('find more')",
        '}',
        "await agent('summarize')",
      ),
    );
    expect(shape.rows.map((r) => [r.kind, r.condition])).toEqual([
      ['step', undefined],
      ['loop', 'while (budget.remaining() > 50_000)'],
      ['step', undefined],
    ]);
  });

  // 【補足】長いループ先頭は括弧内を一定長（39 文字）で切り詰め「…」を付けることを正規表現で確かめる。
  it('shortens a long loop head', () => {
    const shape = scanWorkflowScriptShape(
      script(
        'for (let round = 0; round < args.maxRounds && budget.remaining() > 100_000; round++) {',
        "  await agent('find')",
        '}',
      ),
    );
    expect(shape.rows[0].condition).toMatch(/^for \(.{39}…\)$/);
  });

  // 【補足】波括弧なしのループ本体は 1 文で終わる（セミコロンの有無を問わない）ので、
  // 次の行の agent() がループに巻き込まれず step 行になることを確認する。
  it('ends a braceless loop body with its statement, semicolon or not', () => {
    const shape = scanWorkflowScriptShape(
      script(
        'for (const file of args.files) await agent(`read ${file}`)',
        "await agent('merge')",
        'for (const f of args.files) await agent(f);',
        "await agent('again')",
      ),
    );
    expect(shape.rows.map((r) => [r.kind, r.condition])).toEqual([
      ['loop', 'for (const file of args.files)'],
      ['step', undefined],
      ['loop', 'for (const f of args.files)'],
      ['step', undefined],
    ]);
  });

  // 【補足】for await の先頭は「for (...)」として読み、do { } while (...) の末尾の while を
  // 新しいループと誤認しない（後続の agent('done') が step 行のままになる）ことを確認する。
  it('reads a for-await head and a do…while without its tail becoming a loop', () => {
    const shape = scanWorkflowScriptShape(
      script(
        'for await (const x of args.stream) {',
        '  await agent(x)',
        '}',
        'do {',
        "  await agent('again')",
        '} while (budget.remaining() > 0)',
        "await agent('done')",
      ),
    );
    expect(shape.rows.map((r) => [r.kind, r.condition])).toEqual([
      ['loop', 'for (const x of args.stream)'],
      ['loop', 'do … while'],
      ['step', undefined],
    ]);
  });

  // 【補足】並列処理を挟むと、前後の step 行は 1 行にまとめず別々の行になる（実行順を正しく見せるため）。
  it('splits step rows around a fan-out', () => {
    const shape = scanWorkflowScriptShape(
      script(
        "await agent('a')",
        "await parallel([() => agent('b')])",
        "await agent('c')",
      ),
    );
    expect(shape.rows.map((r) => r.kind)).toEqual(['step', 'parallel', 'step']);
  });

  // No dataflow: the calls stay where they are written, but the fan-out that
  // runs them is still listed, so it is not presented as a sequential step.
  //
  // 日本語
  // データフローは追跡しないため、呼び出しは記述した位置に残ります。
  // 呼び出しを実行する並列処理も一覧に載せ、逐次処理だけに見えないようにします。
  // 【補足】期待値の parallel 行は count=0（呼び出し箇所を持たない）で、agent() 自体は
  // 書かれた位置の step / loop 行で数えられる。承認ダイアログでは count=0 の行を
  // 「runs functions built elsewhere in the script」と表示する（workflow.ts の buildConfirmationStructure()）。
  it('gives a fan-out over functions built elsewhere a row of its own', () => {
    const shape = scanWorkflowScriptShape(
      script(
        'const thunks = args.files.map((f) => () => agent(`read ${f}`))',
        'const read = await parallel(thunks)',
        'const tasks = []',
        'for (const r of read) tasks.push(() => agent(`check ${r}`))',
        'await pipeline(tasks)',
        "await agent('summarize')",
      ),
    );
    expect(shape.agentCalls).toBe(3);
    expect(shape.rows.map((r) => [r.kind, r.count, r.line])).toEqual([
      ['step', 1, 1],
      ['parallel', 0, 2],
      ['loop', 1, 4],
      ['parallel', 0, 5],
      ['step', 1, 6],
    ]);
  });

  // 【補足】parallel の中に pipeline / parallel が入れ子になっていても、並列処理の行は 1 行だけ出る
  // （内側ごとに重複した行を作らない）ことを確認する。
  it('lists nested fan-outs over functions built elsewhere once', () => {
    const shape = scanWorkflowScriptShape(
      script(
        'const stages = args.stages.map((s) => (x) => agent(`${s} ${x}`))',
        'await parallel(args.groups.map((g) => () => pipeline(g, stages)))',
        "await parallel([() => parallel([() => agent('inner')])])",
      ),
    );
    expect(shape.rows.map((r) => [r.kind, r.count, r.line])).toEqual([
      ['step', 1, 1],
      ['parallel', 0, 2],
      ['parallel', 1, 3],
    ]);
  });

  // 【補足】ループの中の parallel() 内の呼び出しは最も内側の parallel に、
  // ループ直下の呼び出しは loop に分類される（最も内側の文脈で分類する）。
  it('classifies a call by its innermost context', () => {
    const shape = scanWorkflowScriptShape(
      script(
        'for (const group of args.groups) {',
        '  await parallel(group.map((g) => () => agent(g)))',
        "  await agent('merge group')",
        '}',
      ),
    );
    expect(shape.rows.map((r) => [r.kind, r.count])).toEqual([
      ['parallel', 1],
      ['loop', 1],
    ]);
  });

  // 【補足】テンプレートリテラルの ${...} 内はコードなので数え、地の文の agent(no) は数えない。
  it('counts a call in a template expression but not one in template text', () => {
    const shape = scanWorkflowScriptShape(
      'const r = `agent(no) ${await agent("inner")}`\nreturn r',
    );
    expect(shape.agentCalls).toBe(1);
    expect(shape.rows[0].prompts).toEqual(['inner']);
  });

  // 【補足】引数が変数（args.prompt）の場合、静的には内容が分からないため prompts は空になる。
  it('leaves the prompt out when the argument is not a literal', () => {
    const shape = scanWorkflowScriptShape('await agent(args.prompt)');
    expect(shape.rows).toEqual([
      { kind: 'step', count: 1, prompts: [], line: 1 },
    ]);
  });
});

// 【補足】決定性違反（時刻・乱数の参照）の検出を検証するグループ。ワークフローは中断後に
// ジャーナルを再生して再開するため、実行ごとに値が変わる呼び出しがあると再生結果がずれる。
describe('scanWorkflowScriptShape — determinism', () => {
  // 【補足】Math.random() / Date.now() / new Date() / Date.parse() / Date.UTC() / Date() を、
  // 間に空白が入る書き方（Date . UTC、new  Date ()）も含めて行番号付きで報告することを確認する。
  it('reports each clock and random call with its line', () => {
    const shape = scanWorkflowScriptShape(
      script(
        "await agent('x')",
        'const id = Math.random()',
        'const at = Date.now()',
        'const d = new Date()',
        'const p = Date.parse("2026-01-01")',
        'const u = Date . UTC(2026, 0, 1)',
        'const s = Date().toString()',
        'const n = new  Date ()',
        'const b = Date ()',
      ),
    );
    expect(shape.determinismViolations).toEqual([
      { call: 'Math.random()', line: 2 },
      { call: 'Date.now()', line: 3 },
      { call: 'new Date()', line: 4 },
      { call: 'Date.parse()', line: 5 },
      { call: 'Date.UTC()', line: 6 },
      { call: 'Date()', line: 7 },
      { call: 'new Date()', line: 8 },
      { call: 'Date()', line: 9 },
    ]);
  });

  // 【補足】コメント・文字列・テンプレートの地の文はマスクされ、中の agent() や Date.now() は
  // 呼び出しとして数えない（誤検出で正しいスクリプトを拒否しないため）。
  it('ignores calls inside strings, templates and comments', () => {
    const shape = scanWorkflowScriptShape(
      script(
        "// agent('not a call') and Date.now()",
        '/* Math.random() */',
        "const note = 'call agent(x) at Date.now()'",
        'const t = `template agent(y) Math.random()`',
        'return note + t',
      ),
    );
    expect(shape.agentCalls).toBe(0);
    expect(shape.determinismViolations).toEqual([]);
  });

  // 【補足】myDate.now() のようなメンバー呼び出しや、MathX・renew のように名前の一部が一致するだけの
  // 識別子、tools.agent() はグローバルの Date / Math / agent と見なさないことを確認する。
  it('does not mistake members or longer names for the globals', () => {
    const shape = scanWorkflowScriptShape(
      script(
        'const myDate = { now: () => 1 }',
        'myDate.now()',
        'args.Date.now()',
        'const MathX = { random: () => 1 }',
        'MathX.random()',
        'const renew = () => 1',
        'myDate()',
        'args.Date()',
        'renew(Date)',
        "tools.agent('not the global')",
      ),
    );
    expect(shape.determinismViolations).toEqual([]);
    expect(shape.agentCalls).toBe(0);
  });
});

// 【補足】決定性違反を拒否理由の文章にする処理の検証。workflow-sandbox.ts の起動前チェックが
// この文をエラー詳細として返し、LLM がスクリプトを直せるよう「値は args で渡す」という対処法を含める。
describe('describeWorkflowDeterminismViolations', () => {
  it('names the calls and says how to get the value in', () => {
    const message = describeWorkflowDeterminismViolations([
      { call: 'Date.now()', line: 3 },
      { call: 'Math.random()', line: 7 },
    ]);
    expect(message).toContain(
      'this script calls Date.now() on line 3, Math.random() on line 7.',
    );
    expect(message).toContain('through `args`');
  });

  // 【補足】違反が多いときは先頭 5 件だけ列挙し、残りは「and 2 more」と件数で示す（メッセージ肥大化の防止）。
  // `'Date.now()' as const` は文字列をリテラル型に固定し、ユニオン型 WorkflowNonDeterministicCall に代入可能にするための指定。
  it('lists five and counts the rest', () => {
    const message = describeWorkflowDeterminismViolations(
      Array.from({ length: 7 }, (_, i) => ({
        call: 'Date.now()' as const,
        line: i + 1,
      })),
    );
    expect(message).toContain('Date.now() on line 5 and 2 more.');
    expect(message).not.toContain('line 6');
  });
});

// #12651 R1-1: maskNonCode must end a `//` comment at any of the four
// ECMAScript LineTerminators. A CR-only script (no `\n` anywhere) used to
// be blanked end-to-end, silencing the pre-launch determinism gate (clock
// calls invisible → run starts and burns tokens before the sandbox guard
// rejects it) and emptying the agent-row inventory the approval dialog
// renders.
//
// 日本語
// #12651 R1-1。maskNonCode は ECMAScript の四種類の LineTerminator 全てで一行コメントを終了します。
// 実行前の決定性検査に加え、承認ダイアログが表示するエージェント一覧でも、この区切りが必要です。
// 【補足】ECMAScript の LineTerminator は LF（\n）・CR（\r）・LS（U+2028）・PS（U+2029）の 4 種。
// 以前は CR だけで改行したスクリプト（\n を一切含まない）だと、先頭の // コメントが末尾まで続くと
// 見なされ全体が空白化されていた。その結果、時刻呼び出しが見えず起動前検査をすり抜けて実行が始まり、
// トークンを消費した後でサンドボックスのガードに拒否される、という不具合があった。
// 以下のテストは CR 区切りでも違反・agent 行が検出され、LF 区切りと同じ結果になることを確認する。
describe('scanWorkflowScriptShape — LineTerminator-terminated comments (#12651)', () => {
  it('still reports a clock call after a CR-only leading comment', () => {
    const shape = scanWorkflowScriptShape(
      "// header\rexport const meta = { name: 'x', description: 'd' }\rreturn Date.now();",
    );
    expect(shape.determinismViolations.map((v) => v.call)).toContain(
      'Date.now()',
    );
  });

  it('still produces a row for an agent() call after a CR-only leading comment', () => {
    const shape = scanWorkflowScriptShape(
      "// header\rexport const meta = { name: 'x', description: 'd' }\rawait agent('do the thing');\rreturn 1;",
    );
    expect(shape.agentCalls).toBe(1);
    expect(shape.rows.length).toBeGreaterThan(0);
  });

  it('is symmetric with LF on the same script', () => {
    const cr = scanWorkflowScriptShape(
      "// h\rexport const meta = { name: 'x', description: 'd' }\rawait agent('go');\rreturn 1;",
    );
    const lf = scanWorkflowScriptShape(
      "// h\nexport const meta = { name: 'x', description: 'd' }\nawait agent('go');\nreturn 1;",
    );
    expect(cr.agentCalls).toBe(lf.agentCalls);
    expect(cr.rows.length).toBe(lf.rows.length);
    expect(cr.determinismViolations.length).toBe(
      lf.determinismViolations.length,
    );
  });
});

// A nested workflow() resolves script bytes the parent's launch block
// never pinned (a saved workflow from any tier); the hosted profile
// refuses the script at admission on this signal (#13803 R1-1).
//
// 日本語
// 入れ子の workflow() は、親の起動設定で内容を固定していないスクリプトを読み込みます。
// 保存済みワークフローのスコープにかかわらず、
// ホスト型のプロファイルは、この呼び出しがあれば起動前に拒否します（#13803 R1-1）。
// 【補足】nestedWorkflowCalls は呼び出し行番号の配列。workflow はサンドボックスが注入するグローバル関数。
describe('scanWorkflowScriptShape — nested workflow calls', () => {
  // 【補足】文字列引数・オブジェクト引数の呼び出しはどちらも報告し、
  // 呼び出しでない参照（const noun = workflow）は数えないことを確認する。
  it('reports each call on the injected global with its line', () => {
    const shape = scanWorkflowScriptShape(
      script(
        "await workflow('audit')",
        "await workflow({ scriptPath: '.qwen/workflows/x.js' })",
        'const noun = workflow',
      ),
    );
    expect(shape.nestedWorkflowCalls).toEqual([1, 2]);
  });

  // 【補足】コメント・文字列・テンプレート内の workflow( は呼び出しとして扱わない。
  it('ignores the name inside strings, templates and comments', () => {
    const shape = scanWorkflowScriptShape(
      script(
        "// workflow('not a call')",
        '/* workflow(x) */',
        "const note = 'workflow(x)'",
        'const t = `template workflow(y)`',
        'return note + t',
      ),
    );
    expect(shape.nestedWorkflowCalls).toEqual([]);
  });

  // 【補足】host.workflow() や myworkflow / workflows のような別名は対象外であることを確認する。
  it('does not mistake members or longer names for the global', () => {
    const shape = scanWorkflowScriptShape(
      script(
        'host.workflow(x)',
        'const myworkflow = () => 1',
        'myworkflow(x)',
        'const workflows = () => 1',
        'workflows(x)',
      ),
    );
    expect(shape.nestedWorkflowCalls).toEqual([]);
  });
});

// The managed workflow child's agents carry no tools and use nothing on
// the Harness host; the hosted admission refuses a literal host-bound
// option early on this signal (#13858 R4-4), the runtime refuses the rest.
//
// 日本語
// マネージドワークフローの子プロセスのエージェントはツールを持たず、
// Harness のホスト上の資源を使いません。ホストの資源を指定するリテラルのオプションがあれば、
// この検査で早期に拒否し、それ以外の許可できない指定も実行時の検査で拒否します（#13858 R4-4）。
describe('scanWorkflowScriptShape — host-bound agent options', () => {
  // 【補足】agent() の第 2 引数のオブジェクトリテラルに書かれた tools / agentType / isolation / workingDir
  // （ホストのツール・サブエージェント定義・ワークツリー・作業ディレクトリに依存するキー）を行番号付きで報告する。
  // `{ workingDir }` のような省略記法（shorthand property。`{ workingDir: workingDir }` と同じ）も検出対象。
  // model のようにテキストだけで完結するオプションは報告しない。
  it('reports each literal host-bound option key with its line', () => {
    const shape = scanWorkflowScriptShape(
      script(
        "await agent('a', { tools: ['read_file'] })",
        "await agent('b', {",
        "  model: 'm',",
        "  agentType: 'Explore',",
        '})',
        "await agent('c', { isolation: 'worktree', workingDir })",
      ),
    );
    expect(shape.hostBoundAgentOptions).toEqual([
      { option: 'tools', line: 1 },
      { option: 'agentType', line: 4 },
      { option: 'isolation', line: 6 },
      { option: 'workingDir', line: 6 },
    ]);
  });

  // 【補足】入れ子のオブジェクト内のキー（schema.properties.tools）、値としての文字列 'tools'、
  // コメント・文字列内の記述、同名のローカル変数 tools は誤検出しないことを確認する。
  it('ignores nested keys, strings, comments and text-only options', () => {
    const shape = scanWorkflowScriptShape(
      script(
        "await agent('a', { schema: { properties: { tools: { type: 'string' } } } })",
        "await agent('b', { model: 'm', effort: 'high', label: 'tools' })",
        "// agent('c', { tools: [] })",
        "const note = \"agent('d', { agentType: 'x' })\"",
        "const tools = ['x']; return agent('e', { label: tools[0] })",
      ),
    );
    expect(shape.hostBoundAgentOptions).toEqual([]);
  });
});
