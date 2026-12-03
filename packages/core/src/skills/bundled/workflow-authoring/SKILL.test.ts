/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 同梱スキル workflow-authoring（Dynamic Workflow スクリプトの書き方の
// リファレンス。モデルが Workflow ツールでスクリプトを書く前に読み込む）の SKILL.md を検証するテスト。
// SKILL.md の文言とランタイムの実装がずれると、モデルが誤った前提でスクリプトを書いてしまうため:
// 1. ツール説明（tool description）から SKILL.md へ移した案内が、両方向で正しく移っていること
// 2. SKILL.md に書かれた上限値の文が、ランタイムの定数（workflow-orchestrator.ts 等）から組み立てた文と一致すること
// 3. SKILL.md 内の「実例（Worked example）」スクリプトを本物の WorkflowTool で実際に実行して期待どおり動くこと
// 4. バッチ処理のスニペットを WorkflowOrchestrator で実行して順序と件数が保たれること
// 関連: packages/core/src/agents/runtime/workflow-*.ts、packages/core/src/tools/workflow/workflow.ts。
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { Config } from '../../../config/config.js';
import { parseSkillContent } from '../../skill-load.js';
import {
  DEFAULT_MAX_AGENTS_PER_RUN,
  DEFAULT_WORKFLOW_SUBAGENT_MAX_TIME_MINUTES,
  DEFAULT_WORKFLOW_SUBAGENT_MAX_TURNS,
  HARD_MAX_AGENTS_PER_RUN_CEILING,
  HARD_MAX_CONCURRENCY_CEILING,
  HARD_WORKFLOW_SUBAGENT_MAX_MINUTES_CEILING,
  HARD_WORKFLOW_SUBAGENT_MAX_TURNS_CEILING,
  MAX_WORKFLOW_AGENTS_ENV,
  MAX_WORKFLOW_CONCURRENCY_ENV,
  WORKFLOW_SUBAGENT_MAX_MINUTES_ENV,
  WORKFLOW_SUBAGENT_DISALLOWED_TOOLS,
  WORKFLOW_SUBAGENT_MAX_TURNS_ENV,
} from '../../../agents/runtime/workflow-orchestrator.js';
import {
  WORKFLOW_BATCH_LIMIT,
  WORKFLOW_SYNC_EVALUATION_TIMEOUT_MS,
} from '../../../agents/runtime/workflow-sandbox.js';
import { ToolDisplayNames, ToolNames } from '../../../tools/tool-names.js';
import {
  DEFAULT_STALL_MS,
  MAX_STALL_ATTEMPTS,
  MAX_WORKFLOW_STALL_MS_ENV,
} from '../../../agents/runtime/workflow-stall.js';
import { WorkflowAgentFailedError } from '../../../agents/runtime/workflow-agent-failure.js';
import {
  DEFAULT_WORKFLOW_SIZE_GUIDELINE,
  DEFAULT_WORKFLOW_SIZE_WARNING_AGENTS,
  DEFAULT_WORKFLOW_SIZE_WARNING_TOKENS,
  WORKFLOW_SIZE_GUIDELINE_AGENTS,
  WORKFLOW_SIZE_GUIDELINE_SETTING_LABEL,
} from '../../../agents/runtime/workflow-size.js';
import {
  WorkflowOrchestrator,
  type WorkflowAgentDispatch,
} from '../../../agents/runtime/workflow-orchestrator.js';
import {
  buildWorkflowToolDescription,
  WorkflowTool,
} from '../../../tools/workflow/workflow.js';

// 【補足】同じディレクトリの SKILL.md を読み込み、parseSkillContent() で frontmatter と本文に分けて返す。
function loadSkill() {
  const skillPath = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    'SKILL.md',
  );
  return parseSkillContent(fs.readFileSync(skillPath, 'utf8'), skillPath);
}

/** Collapse runs of whitespace so a re-flowed paragraph does not break an anchor. （連続する空白をまとめ、段落の折り返し位置が変わっても照合用の文（アンカー）が壊れないようにする。） */
function collapse(text: string): string {
  return text.replace(/\s+/g, ' ');
}

/**
 * The body with runs of whitespace collapsed. The anchors below are
 * sentences, and a hard-wrapped markdown paragraph renders a line break as a
 * space — asserting on the raw text would make every anchor break the moment
 * someone re-flowed a paragraph, which is not the regression these guard.
 *
 * 日本語
 * 連続する空白をまとめた本文。下の照合用アンカーは文単位で、Markdown の段落を固定幅で折り返すと
 * 改行は空白として表示される。生のテキストに対して照合すると、誰かが段落を折り返し直した瞬間に
 * すべてのアンカーが壊れてしまうが、それはこのテストが防ぎたい退行ではない。
 */
function skillProse(): string {
  return collapse(loadSkill().body);
}

/** The description a normal session sends, which points at this skill. （通常のセッションが送るツール説明。このスキルを参照するよう案内している。） */
// 【補足】buildWorkflowToolDescription('pointer') は、詳細を SKILL.md に任せた短い形のツール説明を作る。
function pointerDescription(): string {
  return collapse(buildWorkflowToolDescription('pointer'));
}

describe('bundled workflow-authoring skill', () => {
  // 【補足】スキルの説明が「スクリプトを書く前に読み込む」ものであり、読み込んでも実行の許可には
  // ならないと明記していることを確認する。
  it('is the authoring reference, and says it does not authorize a run', () => {
    const skill = loadSkill();

    expect(skill.name).toBe('workflow-authoring');
    expect(skill.description).toContain('Load before authoring');
    // The reference is loadable on the model's own initiative, so it has to
    // repeat the boundary: reading how to write a script is not permission
    // to run one. The opt-in rule lives in the tool description.
    // 日本語: このリファレンスはモデルが自分の判断で読み込めるので、「スクリプトの書き方を読むことは
    // 実行の許可ではない」という境界を繰り返し書いておく必要がある。オプトインの規則自体はツール説明側にある。
    expect(skill.description).toContain('does not itself authorize');
    expect(skillProse()).toContain('does not authorize a run');
  });

  // Guidance that left the tool description for this skill. Each anchor is
  // asserted in BOTH directions here, in one table: present in the skill, and
  // absent from the description a normal session sends. Either half alone
  // would let the guidance vanish, or be pasted back, with every test green.
  //
  // 日本語
  // ツール説明からこのスキルへ移した案内。各アンカーを 1 つの表で両方向に検証する: スキルには「ある」、
  // 通常のセッションが送る説明には「ない」。片方だけだと、案内が消えても、あるいは説明へ貼り戻されても、
  // すべてのテストが緑のまま通ってしまう。
  // 【補足】describe.each は表の行ごとに describe ブロックを作る（%s にアンカー文字列が入る）。
  // ツール説明を短く保つのは、毎ターン送られるトークン量を抑えるため【推測】。
  describe.each([
    ['only before the orchestration step'],
    ['Common single-phase shapes'],
    ['Default to `pipeline()`'],
    ['A barrier is right only when'],
    [
      'spawn independent verifiers prompted to _refute_, and drop what a majority refutes',
    ],
    ['against everything already seen'],
    ['`log()` what was dropped'],
    ['workingDir'],
    ['no-progress stall watchdog'],
    ['Call-shape validation failures'],
    ["named, with its error, in the run's failures list"],
    ['is not an agent dispatch'],
    ['nests one level only'],
    ['read `budget.total`'],
    ['the third failed submission stops it'],
    ['makes agent() resolve to null without starting the agent'],
    ['Unresolved names make the admitted agent() resolve to null'],
  ])('moved out of the tool description: %s', (anchor) => {
    it('is in the skill', () => {
      expect(skillProse()).toContain(anchor);
    });
    it('is not in the description', () => {
      expect(pointerDescription()).not.toContain(anchor);
    });
  });

  // Kept in both on purpose: each is what a model needs to decide whether to
  // call the tool or how to read a result, which every turn that touches a
  // workflow needs. An edit to one copy must be checked against the other.
  //
  // 日本語
  // 意図的に両方に残しているもの: それぞれ、ツールを呼ぶかどうか、あるいは結果をどう読むかを
  // モデルが判断するのに必要で、ワークフローに触れるすべてのターンで要る。片方を編集したら、もう片方も確認すること。
  it.each([
    ['Parallelism on its own is not a reason'],
    ['un-level rejections no later call could survive'],
  ])('is stated in both the skill and the description: %s', (anchor) => {
    expect(skillProse()).toContain(anchor);
    expect(pointerDescription()).toContain(anchor);
  });

  // Every limit the reference states, anchored to the sentence that states it
  // and built from the constant the runtime enforces. A bare digit would be
  // satisfied by unrelated prose ("stage 3", "1000" inside "10000"); a
  // sentence is not. The wall clock and the concurrency formula have no
  // exported constant and stay literals.
  //
  // 日本語
  // リファレンスが述べるすべての上限を、それを述べる文に結び付け、ランタイムが強制する定数から組み立てる。
  // 数字単体だと無関係な文章（"stage 3" や "10000" に含まれる "1000"）でも一致してしまうが、文ならそうはならない。
  // 実時間の上限（wall clock）と並行数の計算式にはエクスポートされた定数が無いので、リテラルのまま。
  // 【補足】これにより、ランタイムの上限値を変えたのに SKILL.md を直し忘れると、このテストが失敗する。
  it.each([
    [`up to ${MAX_STALL_ATTEMPTS} attempts total`],
    [`Stall retries: ${MAX_STALL_ATTEMPTS} attempts per`],
    [`${DEFAULT_MAX_AGENTS_PER_RUN} \`agent()\` calls per run`],
    [`the ${DEFAULT_MAX_AGENTS_PER_RUN}-agent cap`],
    [
      `Default ${DEFAULT_STALL_MS} (override via \`${MAX_WORKFLOW_STALL_MS_ENV}\``,
    ],
    [
      `${DEFAULT_WORKFLOW_SUBAGENT_MAX_TURNS} turns (\`${WORKFLOW_SUBAGENT_MAX_TURNS_ENV}\`, clamped to ${HARD_WORKFLOW_SUBAGENT_MAX_TURNS_CEILING})`,
    ],
    [
      `${DEFAULT_WORKFLOW_SUBAGENT_MAX_TIME_MINUTES} minutes (\`${WORKFLOW_SUBAGENT_MAX_MINUTES_ENV}\`, clamped to ${HARD_WORKFLOW_SUBAGENT_MAX_MINUTES_CEILING})`,
    ],
    [
      `\`${MAX_WORKFLOW_AGENTS_ENV}\` (clamped to ${HARD_MAX_AGENTS_PER_RUN_CEILING})`,
    ],
    [
      `\`${MAX_WORKFLOW_CONCURRENCY_ENV}\` (clamped to ${HARD_MAX_CONCURRENCY_CEILING})`,
    ],
    ['`QWEN_CODE_MAX_WORKFLOW_SECONDS` (applied as given)'],
    ['30-minute wall-clock cap per run'],
    [
      `${WORKFLOW_SYNC_EVALUATION_TIMEOUT_MS / 1000} seconds for the script's synchronous code before its first \`await\`, with no override`,
    ],
    ['max(2, min(16, availableParallelism()-2))'],
    [
      `${WORKFLOW_BATCH_LIMIT} entries in each list of one \`parallel()\` or \`pipeline()\` call, with no override`,
    ],
    [`holds at most ${WORKFLOW_BATCH_LIMIT} entries`],
  ])('states the runtime limit: %s', (anchor) => {
    expect(skillProse()).toContain(anchor);
  });

  // 【補足】スクリプトの「契約」（サンドボックスの仕様、各 API の振る舞い、決定性、再開、予算など）を述べる
  // 文が SKILL.md に残っていることを確認する。各グループの直前のコメントが、そのアンカーで何を固定しているかの説明。
  it.each([
    // The sandbox itself. （サンドボックスそのもの。）
    ['async IIFE'],
    ['`node:vm` sandbox'],
    // meta: the full contract, including the field the approval dialog prints. （meta: 承認ダイアログが表示するフィールドを含む、完全な契約。）
    ['optionally `whenToUse` and `phases: [{ title, detail? }]`'],
    // whenToUse: what it does for a workflow an extension ships. （whenToUse: 拡張機能が同梱するワークフローに対して何をするか。）
    ['`whenToUse` also lists the workflow for the model to start'],
    // parallel(): the eager form is refused, after the dispatches were spent. （parallel(): 即時評価（関数で包まない）形は、ディスパッチを使い切った後で拒否される。）
    ['`parallel([() => agent(...)])`'],
    ['a non-function element rejects the whole batch'],
    ['`parallel()` itself rejects on invalid arguments'],
    // Determinism: all of Date, and the workaround. （決定性: Date 全体と、その回避策。）
    ['so does all of `Date`'],
    ['`new Date()`'],
    ['`Date()`, `new Date()`'],
    ['stamp the result after the workflow returns'],
    // pipeline(): null drops the item and skips its later stages. （pipeline(): null はその項目を捨て、後続のステージを飛ばす。）
    ['its remaining stages are skipped'],
    // The phase option is ambient, not per call. （phase オプションは呼び出し単位ではなく、以降に及ぶ（ambient）。）
    ['every dispatch issued after it'],
    ['It is not scoped to the one call'],
    // effort: the rule it shares with /effort, where it does not reach, and
    // what changes the key.
    // 日本語: effort: /effort と共有する規則、効かない範囲、何が再開キーを変えるか。
    ['model?, effort?, agentType?'],
    ["limited to the tiers `/effort` offers for the agent's model"],
    ["the tiers its provider's built-in table accepts"],
    ['becomes the next stronger tier it does offer'],
    ['leaves the agent with the effort it would have had without the option'],
    ["The session's own effort is never changed"],
    ['replaces any thinking budget the agent would otherwise inherit'],
    ['still takes precedence over the tier'],
    [
      "a `model` override that switches provider starts from that model's own reasoning settings",
    ],
    ['A different effort is a different resume cache key'],
    // disallowedTools only narrows, names what it accepts, and a schema agent
    // cannot deny its answer.
    // 日本語: disallowedTools は絞り込むだけで、受け付ける名前を示し、schema 付きエージェントは自分の回答（structured_output）を拒否できない。
    ['stallMs?, disallowedTools?, tools? })'],
    ['never re-enable one'],
    ['`mcp__<server>__*`'],
    ["such as `'Bash'`, resolves the call to null"],
    ['include `structured_output` resolves to null'],
    ['not on their order or duplicates'],
    ['named by its tool name or its display name'],
    // tools narrows to exact names, refuses patterns and exec, and fails the
    // call rather than dispatching an agent that could only spend its turn.
    // 日本語: tools は完全一致の名前に絞り込み、パターンと exec を拒否する。ターンを使うだけになるエージェントを
    // ディスパッチするのではなく、呼び出し自体を失敗させる。
    ['never brings back a tool the floor below or a deny takes away'],
    ['an MCP tool by the name the model sees'],
    [
      "Patterns (`'*'`, `mcp__<server>`, `mcp__<server>__*`), `exec` and an empty list reject the call",
    ],
    ['the agent keeps `exec`, which can call only the listed tools'],
    ["An entry that names no tool, such as `'Bash'`"],
    [
      "shares no tool with the `agentType`'s own allowlist or whose every tool is denied",
    ],
    ['also given `structured_output`'],
    ['is simply not given, as with an `agentType` allowlist'],
    ['or one no subagent may use (such as `todo_write`)'],
    [
      'Built-in spellings, order and duplicates do not change the resume key; other spellings do',
    ],
    ['whatever their `agentType` or their `tools`'],
    // What the disallowed-tool floor means for a script. The tools themselves
    // are checked against the orchestrator's own list below.
    // 日本語: 禁止ツールの下限（floor）がスクリプトにとって何を意味するか。ツール自体は下のテストで
    // オーケストレーター自身のリストと照合する。
    ['cannot fan out further'],
    // workflow(): both forms, that a bare string is a name, and that its
    // rejection is only loud at the top level.
    // 日本語: workflow(): 両方の形、裸の文字列は名前であること、その拒否が大きく表に出るのはトップレベルだけであること。
    ['`workflow({ scriptPath:'],
    ['A bare string is always a name'],
    [
      'inside `parallel()`/`pipeline()` it becomes a position-aligned `null` like any other thunk rejection',
    ],
    ['so null-check a `workflow()` result too'],
    // The name-only lock reaches nested calls too. （名前のみのロックは入れ子の呼び出しにも及ぶ。）
    ['`workflow({ scriptPath })` throws the same way; nest by name'],
    // isolation: every refusal, and the workaround for the nested one. （isolation: すべての拒否ケースと、入れ子の場合の回避策。）
    ['when the session is already inside a worktree'],
    ['pass it as `workingDir`'],
    ['git is not available or the directory is not a git repository'],
    // Concurrency follows the runtime's own source of parallelism. （並行数はランタイム自身の並列度の情報源に従う。）
    ['follows CPU affinity and container CPU limits'],
    // Labels: the failures list carries nothing else. （ラベル: 失敗一覧にはラベル以外の情報が載らない。）
    ['Make it unique per dispatch'],
    // The journal: every line type, and what a bare `started` means. （ジャーナル: すべての行の種類と、`started` だけの行が意味すること。）
    ['a `launched` line when the run starts'],
    ['a `started` line when an agent is dispatched'],
    // Resume: what is refused, and what to do instead. （再開（resume）: 何が拒否され、代わりに何をすべきか。）
    ['journal is no longer on disk has nothing to resume'],
    ['start it again without `resumeFromRunId`'],
    ['would run two copies of its agents against one journal'],
    ['listed as failed with an `interrupted` error'],
    ['Only `result` lines feed the resume cache'],
    ['means the run was interrupted'],
    // budget: where total comes from, what spent() counts, what the gate
    // does not stop, and the two ways to size work to it.
    // 日本語: budget: total の出どころ、spent() が数えるもの、ゲートが止めないもの、作業量を予算に合わせる 2 つの方法。
    ['a `+500k`-style directive'],
    ['`spent()` then counts every output token this turn'],
    ['agents already running are not stopped by it'],
    ['guard on `budget.total`'],
    ['budget.remaining() > 50_000'],
    ['Math.floor(budget.total / 100_000)'],
    // Saving is a different skill. （保存は別のスキルの役目。）
    ['`workflow-creator` skill'],
    ["interactive TUI's ink renderer"],
    ['OpenTUI renderer does not yet run client-scheduled tools'],
    ["Workflow({ name: '<name>' })"],
  ])('states the script contract: %s', (anchor) => {
    expect(skillProse()).toContain(anchor);
  });

  // Generated from the list the orchestrator enforces rather than copied from
  // it: a tool added there and not named here turns this red, and so does a
  // tool named here that the list no longer holds.
  //
  // 日本語
  // オーケストレーターが強制するリストからコピーするのではなく、そのリストから生成している。
  // そちらに追加されたのにここで名前が出ていないツールがあればこのテストは赤くなり、ここで名前を出しているのに
  // リストにもう無いツールがあっても赤くなる。
  // 【補足】手順: 1) SKILL.md から「Workflow subagents can never use 」〜「, whatever their `agentType`」の
  // 間の列挙を切り出す 2) WORKFLOW_SUBAGENT_DISALLOWED_TOOLS の内部名を ToolNames の逆引きでキーにし、
  // ToolDisplayNames で表示名へ変換する 3) 件数と各表示名の出現を照合する。
  it('names exactly the tools a workflow subagent can never use', () => {
    const prose = skillProse();
    const lead = 'Workflow subagents can never use ';
    const start = prose.indexOf(lead);
    const end = prose.indexOf(', whatever their `agentType`', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const named = prose.slice(start + lead.length, end).split(/,\s*(?:or\s+)?/);
    const displayNames = WORKFLOW_SUBAGENT_DISALLOWED_TOOLS.map((name) => {
      const key = Object.keys(ToolNames).find(
        (candidate) => ToolNames[candidate as keyof typeof ToolNames] === name,
      );
      return key
        ? (ToolDisplayNames as Record<string, string>)[key]
        : undefined;
    });

    expect(displayNames).not.toContain(undefined);
    expect(named).toHaveLength(displayNames.length);
    for (const displayName of displayNames) {
      expect(named.some((item) => item.includes(displayName!))).toBe(true);
    }
  });

  // Ultracode is an upstream concept qwen-code does not have. A stray
  // mention would send the model looking for a keyword nothing detects.
  // 日本語: Ultracode は上流（upstream）にある概念で、qwen-code には無い。迷い込んだ言及があると、
  // モデルが何も検出しないキーワードを探しに行ってしまう。
  it('does not mention concepts this build lacks', () => {
    expect(loadSkill().body.toLowerCase()).not.toContain('ultracode');
  });
});

// The worked example is the part a model copies, so it is run, not grepped.
// One reviewer and one verifier fail; the run must say so by name in its log,
// and the confirmed list must hold only what was actually verified.
//
// 日本語
// 実例はモデルがそのまま写す部分なので、grep で文字列を探すのではなく実際に実行する。
// レビュアー 1 つと検証者 1 つが失敗する。実行はログでそれを名前付きで伝えなければならず、
// confirmed（確認済み）リストには実際に検証されたものだけが入っていなければならない。
describe('the worked example', () => {
  // 【補足】SKILL.md の「## Worked example」節にある最初の ```js コードブロックを取り出す。
  function extractExample(): string {
    const body = loadSkill().body;
    const section = body.slice(body.indexOf('## Worked example'));
    const match = section.match(/```js\n([\s\S]*?)```/);
    if (!match) throw new Error('SKILL.md has no ```js worked example');
    return match[1];
  }

  // 【補足】ディスパッチしたステージ内で null チェックしていること（失敗したエージェントは null に解決される）、
  // 検証者ごとに一意のラベルを付けていること（失敗一覧はラベルでしか区別できない）を文字列で確認する。
  it('checks for null in the stage that dispatched, and gives verifiers distinct labels', () => {
    const example = extractExample();

    expect(example).toContain('if (review === null)');
    expect(example).toContain('if (verdict === null)');
    expect(example).toContain('`verify:${dimension.key}:${index + 1}`');
  });

  // 【補足】実例スクリプトを本物の WorkflowTool で実行する。dispatch（サブエージェントの起動処理）だけを
  // テスト用のスタブに差し替え、LLM を呼ばずにラベルに応じた結果を返す。
  function runExample(
    dispatch: (prompt: string, opts: { label?: string }) => Promise<unknown>,
    args?: unknown,
  ) {
    return new WorkflowTool({} as unknown as Config, {
      // The stub returns plain objects for `schema` dispatches, which the
      // production dispatch would have validated; the cast says so.
      // 日本語: スタブは `schema` 付きディスパッチに対してプレーンなオブジェクトを返す。本番のディスパッチなら
      // 検証していたはずのものなので、キャストでそのことを示している。
      dispatch: dispatch as unknown as WorkflowAgentDispatch,
    })
      .build({
        script: extractExample(),
        ...(args === undefined ? {} : { args }),
      })
      .execute(new AbortController().signal);
  }

  // 【補足】ツール結果の表示（returnDisplay）に埋め込まれた ```json ブロックを取り出して JSON として解析する。
  function payloadOf(result: { returnDisplay?: unknown }) {
    const display = String(result.returnDisplay);
    return JSON.parse(
      display.slice(
        display.indexOf('```json\n') + 8,
        display.lastIndexOf('\n```'),
      ),
    ) as {
      logs: string[];
      result: {
        confirmed: Array<{ file: string }>;
        refuted: Array<{ file: string; verdict: { why: string } }>;
      };
    };
  }

  // 【補足】サブエージェントが最大ターン数（MAX_TURNS）で終わった、という失敗を表すエラーを作る。
  const failed = () =>
    new WorkflowAgentFailedError(
      'did not complete (terminate mode: MAX_TURNS).',
      'max_turns',
      'MAX_TURNS',
    );

  // One reviewer fails, one verifier fails, and one finding is refuted. The
  // run must name both lost agents, and `confirmed` must hold only what a
  // verifier actually upheld — the refuted finding is the case that pins the
  // `verdict.isReal` filter.
  //
  // 日本語
  // レビュアー 1 つが失敗し、検証者 1 つが失敗し、指摘 1 件が反証される。実行は失った 2 つのエージェントを
  // 名前で示さなければならず、`confirmed` には検証者が実際に支持したものだけが入っていなければならない。
  // 反証される指摘は、`verdict.isReal` による絞り込みを固定するためのケース。
  it('logs every agent it loses by name, and confirms only upheld findings', async () => {
    const result = await runExample(
      async (_prompt, opts) => {
        const label = opts.label ?? '';
        if (label === 'review:security' || label === 'verify:performance:1') {
          throw failed();
        }
        if (label === 'review:correctness') {
          return {
            findings: [
              { file: 'correctness-a.ts', claim: 'upheld claim' },
              { file: 'correctness-b.ts', claim: 'refuted claim' },
            ],
          };
        }
        if (label.startsWith('review:')) {
          return { findings: [{ file: `${label}.ts`, claim: `of ${label}` }] };
        }
        if (label === 'verify:correctness:2') {
          return { isReal: false, why: 'refuted' };
        }
        return { isReal: true, why: 'reproduced' };
      },
      { target: 'HEAD' },
    );

    expect(result.error).toBeUndefined();
    const payload = payloadOf(result);
    expect(payload.logs).toEqual(
      expect.arrayContaining([
        expect.stringContaining('review:security came back empty'),
        expect.stringContaining('verify:performance:1 came back empty'),
        'confirmed 1 finding(s), refuted 1',
      ]),
    );
    expect(payload.result.confirmed.map((entry) => entry.file)).toEqual([
      'correctness-a.ts',
    ]);
    // A verifier can be wrong too, so what it refuted is returned with its
    // reason, not only counted.
    // 日本語: 検証者も間違えうるので、反証したものは件数だけでなく理由付きで返される。
    expect(
      payload.result.refuted.map((entry) => [entry.file, entry.verdict.why]),
    ).toEqual([['correctness-b.ts', 'refuted']]);
  });

  // A stage that throws drops its dimension to a null slot. Flattening would
  // hide that, so the example has to log it by name.
  // 日本語: 例外を投げたステージは、その観点（dimension）を null のスロットに落とす。flatten するとそれが
  // 隠れてしまうので、実例はそれを名前付きでログに出さなければならない。
  it('logs a dimension dropped by a stage that threw', async () => {
    const result = await runExample(
      async (_prompt, opts) => {
        const label = opts.label ?? '';
        // Not a list: the verify stage's `.map` throws for this dimension. （リストではない: このため verify ステージの `.map` がこの観点で例外を投げる。）
        if (label === 'review:performance') return { findings: 'not a list' };
        if (label.startsWith('review:')) return { findings: [] };
        return { isReal: true, why: 'reproduced' };
      },
      { target: 'HEAD' },
    );

    expect(result.error).toBeUndefined();
    expect(payloadOf(result).logs).toEqual(
      expect.arrayContaining([
        'performance was dropped before its findings were verified',
      ]),
    );
  });

  // Called without its input, the example must fail loudly rather than
  // report a clean, empty success built from reviewers told to review nothing.
  // 日本語: 入力なしで呼ばれたら、実例は「何もレビューしないよう指示されたレビュアー」から作った
  // きれいな空の成功を報告するのではなく、はっきりと失敗しなければならない。
  it('refuses to run without args.target', async () => {
    const dispatch = vi.fn(async () => ({ findings: [] }));
    const result = await runExample(dispatch);

    expect(result.error?.message).toContain('args.target is required');
    expect(dispatch).not.toHaveBeenCalled();
  });
});

// The size guideline and the large-run thresholds are stated in prose here and
// enforced in `workflow-size.ts`. Each sentence is built from the constant the
// runtime uses, so moving a threshold without the reference turns this red.
//
// 日本語
// 規模の目安（size guideline）と大規模実行のしきい値は、ここでは文章で述べられ、`workflow-size.ts` で
// 強制される。各文はランタイムが使う定数から組み立てるので、リファレンスを直さずにしきい値を動かすと赤くなる。
describe('bundled workflow-authoring skill — workflow size', () => {
  // 【補足】ツール説明が提示する規模の目安（small / medium（既定）/ large のエージェント数）が SKILL.md に書かれていることを確認する。
  it('states the guideline sizes the tool description offers', () => {
    expect(DEFAULT_WORKFLOW_SIZE_GUIDELINE).toBe('medium');
    expect(skillProse()).toContain(
      `small (${WORKFLOW_SIZE_GUIDELINE_AGENTS.small} agents), medium (${WORKFLOW_SIZE_GUIDELINE_AGENTS.medium}, the default) or large (${WORKFLOW_SIZE_GUIDELINE_AGENTS.large})`,
    );
  });

  // 【補足】大規模実行の警告しきい値（エージェント数・出力トークン見込み）と、警告しても止めないことが書かれていることを確認する。
  it('states the large-run thresholds the runner checks', () => {
    expect(skillProse()).toContain(
      `(${DEFAULT_WORKFLOW_SIZE_WARNING_AGENTS} when unrestricted) or projects past ~${DEFAULT_WORKFLOW_SIZE_WARNING_TOKENS / 1_000_000}M output tokens`,
    );
    expect(skillProse()).toContain('it is not stopped');
  });

  // 【補足】設定は画面上のラベル名で示し、セッション途中の変更はリマインダーで通知されると書かれていることを確認する。
  it('names the setting by its label and says a mid-session change is announced', () => {
    expect(skillProse()).toContain(
      `the ${WORKFLOW_SIZE_GUIDELINE_SETTING_LABEL} setting`,
    );
    expect(skillProse()).toContain(
      'arrives as a reminder that replaces the guideline in the description',
    );
  });

  // 【補足】動的 import() を含むスクリプトは、実行されない分岐にあっても開始前に拒否される、と書かれていることを確認する。
  it('says a dynamic import() is refused before the script starts', () => {
    expect(skillProse()).toContain(
      'even in a branch that never runs — is refused before it starts, so none of its agents runs first',
    );
  });

  // 【補足】上限（WORKFLOW_BATCH_LIMIT）を超えるリストは切り詰めずに呼び出し全体を拒否すること、
  // 入れ子なら外側のスロットの null になること、バッチ化してもエージェント上限やトークン予算は増えないことを確認する。
  it('says an oversized list rejects the whole call as an ordinary rejection', () => {
    expect(skillProse()).toContain(
      'A longer list rejects the whole call before any of its thunks or stages runs; it is never truncated.',
    );
    expect(skillProse()).toContain(
      "inside an outer `parallel()`/`pipeline()` it becomes that slot's `null`",
    );
    expect(skillProse()).toContain(
      'Batching does not lift the agent cap or the token budget.',
    );
  });

  // The batching snippet is copied for inputs past the limit, so it is run.
  // Its map must build thunks, not calls: an eager agent() there would start
  // every agent before the first batch is even formed.
  //
  // 日本語
  // バッチ処理のスニペットは上限を超える入力のために写されるので、実際に実行する。その map は呼び出しではなく
  // サンク（thunk: 引数なしの関数）を作らなければならない。そこで即座に agent() を呼ぶと、最初のバッチが
  // 作られる前にすべてのエージェントが起動してしまう。
  // 【補足】手順: 1) SKILL.md 最初の ```js ブロックを取り出す 2) 上限 + 3 件のファイルを用意し、
  // エージェント数の上限を環境変数で一時的に引き上げる 3) プロンプトをそのまま返すディスパッチで
  // WorkflowOrchestrator を実行し、全件がそろい順序が保たれていることを確認する 4) finally で環境変数を元に戻す。
  it('batches past the limit from thunks and keeps every result in order', async () => {
    const body = loadSkill().body;
    const snippet = body.match(/```js\n([\s\S]*?)```/)?.[1] ?? '';
    expect(snippet).toContain('files.map((file) => () => agent(');
    expect(snippet).toContain(`i += ${WORKFLOW_BATCH_LIMIT}`);
    const files = WORKFLOW_BATCH_LIMIT + 3;
    const prev = process.env[MAX_WORKFLOW_AGENTS_ENV];
    process.env[MAX_WORKFLOW_AGENTS_ENV] = String(files);
    try {
      const outcome = await new WorkflowOrchestrator(
        async (prompt) => prompt,
      ).run({
        script: `const files = Array.from({ length: ${files} }, (_, i) => 'f' + i);\n${snippet}\nreturn summaries;`,
        args: undefined,
      });
      const summaries = outcome.result as string[];
      expect(summaries).toHaveLength(files);
      expect(summaries[0]).toBe('Summarize f0');
      expect(summaries[files - 1]).toBe(`Summarize f${files - 1}`);
    } finally {
      if (prev === undefined) delete process.env[MAX_WORKFLOW_AGENTS_ENV];
      else process.env[MAX_WORKFLOW_AGENTS_ENV] = prev;
    }
  });

  // 【補足】非決定的なスクリプト（Date など）が開始前に拒否されると書かれていることを確認する。
  // 【注意: 実装との差異】照合する文字列は上の動的 import() のテストのアンカーと同じ語句で、SKILL.md 内の
  // 2 か所（動的 import() の説明と非決定性の説明）に現れる。「非決定的」に固有の文言は照合していないため、
  // 非決定性の側の記述だけが消えてもこのテストは通りうる。
  it('says a non-deterministic script is refused before it starts', () => {
    expect(skillProse()).toContain(
      'is refused before it starts, so none of its agents runs first',
    );
  });
});
