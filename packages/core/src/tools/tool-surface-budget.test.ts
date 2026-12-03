/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 組み込みツールの「宣言サイズ予算」を固定（pin）するテスト。
// LLM API ではツールの名前・説明文・引数スキーマ（= ツール宣言）を毎リクエスト送るため、
// 説明文が少しずつ膨らむとコンテキストウィンドウ（トークン）とコストを毎ターン消費する。
// そこで各ツールの JSON.stringify(tool.schema).length に上限を設け、増やすときはレビューで
// 意識的に判断されるようにしている。また、「遅延読み込み（deferred）」のツール一覧も固定し、
// 新しいツールの追加時にどちらかへ分類し忘れると失敗する網羅性チェックも持つ。
// 説明文を削りすぎて重要な指示が消えないよう、残すべき文言の存在も最後に確認する。
import { describe, expect, it } from 'vitest';
import type { Config } from '../config/config.js';
import type { AnyDeclarativeTool } from './tools.js';
import { ToolNames } from './tool-names.js';
import { AdvisorTool } from './advisor.js';
import { ArtifactTool } from './artifact/artifact-tool.js';
import type { ArtifactPublisher } from './artifact/publisher.js';
import { AskUserQuestionTool } from './askUserQuestion.js';
import { AutofixPrTool } from './autofix-pr.js';
import { CreateSubSessionTool } from './create-sub-session.js';
import { CronCreateTool } from './cron-create.js';
import { CronDeleteTool } from './cron-delete.js';
import { CronListTool } from './cron-list.js';
import { DisplayImageTool } from './display-image.js';
import { EditTool } from './edit.js';
import { EnterPlanModeTool } from './enterPlanMode.js';
import { EnterWorktreeTool } from './enter-worktree.js';
import { ExitPlanModeTool } from './exitPlanMode.js';
import { ExitWorktreeTool } from './exit-worktree.js';
import { GlobTool } from './glob.js';
import { GrepTool } from './grep.js';
import { ImageGenTool } from './image-gen.js';
import { ListAgentsTool } from './list-agents.js';
import { LoopWakeupTool } from './loop-wakeup.js';
import { LSTool } from './ls.js';
import { LspTool } from './lsp.js';
import { ManageMemoryTool } from './manage-memory.js';
import { MonitorTool } from './monitor.js';
import { NotebookEditTool } from './notebook-edit.js';
import { ReadFileTool } from './read-file.js';
import { ReadMcpResourceTool } from './read-mcp-resource.js';
import { RecordArtifactTool } from './record-artifact.js';
import { RecordSourceTool } from './record-source.js';
import { ReportFindingsTool } from './report-findings.js';
import { RequestShutdownTool } from './request-shutdown.js';
import { RipGrepTool } from './ripGrep.js';
import { SearchMemoryTool } from './search-memory.js';
import { SendMessageTool } from './send-message.js';
import { SkillTool } from './skill.js';
import { TaskCreateTool } from './task-create.js';
import { TaskListTool } from './task-list.js';
import { TaskStopTool } from './task-stop.js';
import { TaskUpdateTool } from './task-update.js';
import { TeamCreateTool } from './team-create.js';
import { TeamDeleteTool } from './team-delete.js';
import { TeamPlanApprovalTool } from './team-plan-approval.js';
import { TodoWriteTool } from './todoWrite.js';
import { ToolCallTool } from './tool-call.js';
import { ToolSearchTool } from './tool-search.js';
import { WebFetchTool } from './web-fetch.js';
import { WebSearchTool } from './web-search.js';
import { WriteFileTool } from './write-file.js';
import { ZoomImageTool } from './zoom-image.js';
import {
  GetGoalTool,
  ProposeGoalTool,
  UpdateGoalTool,
} from '../goals/goal-tools.js';
import { OmniRecallMediaMemoryTool } from '../omni/recall-media-memory-tool.js';

/**
 * Per-turn size budgets for the rest of the built-in tool surface (#12054).
 *
 * A resident tool's description and parameter schema are sent on every
 * request, so each carries a budget — the discipline `workflow.test.ts`,
 * `agent-description-budget.test.ts` and `shell.test.ts` already apply to the
 * three largest tools. Those keep their own budgets and are not repeated
 * here; this file covers every other built-in tool, and the completeness
 * check at the bottom fails when a tool is added without being placed here.
 *
 * The figure is `JSON.stringify(tool.schema).length` — the declaration as it
 * is serialized into a request — for a tool built against the minimal config
 * below. Budgets are measurement plus about 2%, rounded up to 50: a clause
 * fits, a pasted paragraph does not. Raising one is a normal part of a
 * change that adds guidance; moving it without noticing is what this pins.
 * A description that depends on configuration is budgeted in the shape this
 * config produces: `read_file` here is its text-only form, and a multimodal
 * model gets a longer one.
 *
 * The deferred half pins which tools stay out of the first request. A tool
 * flipping from deferred to resident is the largest per-turn cost change a
 * one-line diff can make, and it should be a visible decision in review.
 *
 * 日本語
 * 残りの組み込みツール群について、1 ターンあたりのサイズ予算を定める（#12054）。
 *
 * 常駐（resident）ツールの説明文と引数スキーマは毎リクエスト送られるので、それぞれに予算を持たせる。
 * これは最大の 3 ツールに対して `workflow.test.ts`・`agent-description-budget.test.ts`・
 * `shell.test.ts` が既に課している規律と同じである。それらは各自の予算を持つのでここでは繰り返さない。
 * このファイルはそれ以外の全組み込みツールを対象とし、末尾の網羅性チェックは、ここに分類されないまま
 * ツールが追加されると失敗する。
 *
 * 計測値は `JSON.stringify(tool.schema).length` — リクエストにシリアライズされるときの宣言 — で、
 * 下の最小構成の config で生成したツールについて測る。予算は計測値に約 2% を足して 50 単位に切り上げたもの:
 * 一節を足す程度なら収まるが、段落を貼り付けると収まらない。ガイダンスを追加する変更で予算を上げるのは
 * 普通のことで、気付かないうちに増えることこそがこのテストで固定したいものである。
 * 設定によって変わる説明文は、この config で生成される形で予算を決める: ここでの `read_file` は
 * テキスト専用の形であり、マルチモーダルなモデルにはより長い説明文が渡る。
 *
 * 後半の deferred（遅延）一覧は、最初のリクエストに含めないツールを固定する。ツールが deferred から
 * resident に変わるのは、1 行の差分で起こしうる 1 ターンあたりのコスト変化として最大のものであり、
 * レビューで目に見える判断であるべきだ。
 */

/**
 * The fewest config answers that let every tool below build its declaration.
 * Anything not listed returns `undefined`, which each constructor treats as
 * "feature unconfigured" — the shape a default install presents.
 *
 * 日本語
 * 下のすべてのツールが宣言を生成できるのに必要な、最小限の config の応答。
 * ここに無いものは `undefined` を返し、各コンストラクタはそれを「機能が未設定」として扱う —
 * デフォルトのインストール状態と同じ形である。
 */
function minimalConfig(): Config {
  const answers: Record<string, unknown> = {
    getTargetDir: '/project',
    getProjectRoot: '/project',
    getCwd: '/project',
    getWorkingDir: '/project',
    getDebugMode: false,
    getModel: 'qwen3-coder-plus',
    getContentGeneratorConfig: { model: 'qwen3-coder-plus' },
    getApprovalMode: 'default',
    getUseRipgrep: true,
    isTrustedFolder: true,
    getWorkspaceContext: {
      getDirectories: () => ['/project'],
      isPathWithinWorkspace: () => true,
    },
    getSkillManager: {
      addChangeListener: () => () => {},
      listSkills: async () => [],
      isSkillActive: () => false,
    },
    getAgentsSettings: {},
  };
  // 【補足】Proxy（Java の動的プロキシ java.lang.reflect.Proxy に相当）で、任意のメソッド名の呼び出しに対し
  // answers の値を返す関数を返す。Config の全メソッドをモックしなくて済む。
  // 'then' だけ undefined にするのは、then メソッドを持つオブジェクトは Promise とみなされ（thenable）、
  // await や Promise.resolve に渡したときに誤って呼ばれてしまうのを防ぐため。
  return new Proxy(
    {},
    {
      get: (_target, property: string) => {
        if (property === 'then') return undefined;
        return () => answers[property];
      },
    },
  ) as Config;
}

// 【補足】宣言サイズ = スキーマ（名前・説明・引数定義）を JSON 化した文字数。実際の送信形に近い指標。
function declarationSize(tool: AnyDeclarativeTool): number {
  return JSON.stringify(tool.schema).length;
}

type Build = (config: Config) => AnyDeclarativeTool;

/**
 * Tools whose schema is sent on every request whenever they are registered:
 * not deferred, or deferred but `alwaysLoad` (`exit_plan_mode` must stay
 * declared so plan mode can call it directly, #5210).
 *
 * 日本語
 * 登録されている限り、毎リクエストでスキーマが送られるツール: deferred でないもの、または
 * deferred だが `alwaysLoad` のもの（`exit_plan_mode` は plan モードから直接呼べるよう、
 * 常に宣言されていなければならない。#5210）。
 * 【補足】要素は [名前, 生成関数, 予算（文字数）] のタプル。`[name: string, ...]` はラベル付きタプル型で、
 * ラベルは可読性のためだけのもの。
 */
const RESIDENT: ReadonlyArray<[name: string, build: Build, budget: number]> = [
  ['team_create', (c) => new TeamCreateTool(c), 7_800],
  ['ask_user_question', (c) => new AskUserQuestionTool(c), 3_100],
  ['read_file', (c) => new ReadFileTool(c), 2_650],
  ['search_memory', (c) => new SearchMemoryTool(c), 2_600],
  ['exit_plan_mode', (c) => new ExitPlanModeTool(c), 2_450],
  ['skill', (c) => new SkillTool(c), 2_400],
  ['edit', (c) => new EditTool(c), 2_400],
  ['todo_write', (c) => new TodoWriteTool(c), 1_950],
  ['write_file', (c) => new WriteFileTool(c), 1_850],
  [
    'artifact',
    (c) => new ArtifactTool(c, {} as unknown as ArtifactPublisher),
    1_800,
  ],
  ['tool_search', (c) => new ToolSearchTool(c), 1_600],
  ['enter_plan_mode', (c) => new EnterPlanModeTool(c), 1_400],
  ['task_update', (c) => new TaskUpdateTool(c), 1_250],
  ['notebook_edit', (c) => new NotebookEditTool(c), 1_200],
  ['grep_search (ripgrep)', (c) => new RipGrepTool(c), 1_200],
  ['list_directory', (c) => new LSTool(c), 1_100],
  ['grep_search (fallback)', (c) => new GrepTool(c), 1_050],
  ['glob', (c) => new GlobTool(c), 800],
  ['task_create', (c) => new TaskCreateTool(c), 650],
  ['tool_call', () => new ToolCallTool(), 650],
  ['team_plan_approval', (c) => new TeamPlanApprovalTool(c), 600],
  ['image_gen', (c) => new ImageGenTool(c), 600],
  ['manage_memory', (c) => new ManageMemoryTool(c), 600],
  ['display_image', (c) => new DisplayImageTool(c), 550],
  ['task_list', (c) => new TaskListTool(c), 500],
  ['team_delete', (c) => new TeamDeleteTool(c), 300],
];

/** Tools that stay out of the first request until `tool_search` loads them. （`tool_search` で読み込まれるまで最初のリクエストに含めないツール。） */
const DEFERRED: ReadonlyArray<[name: string, build: Build]> = [
  ['get_goal', (c) => new GetGoalTool(c)],
  ['list_agents', (c) => new ListAgentsTool(c)],
  ['propose_goal', (c) => new ProposeGoalTool(c)],
  ['update_goal', (c) => new UpdateGoalTool(c)],
  ['advisor', (c) => new AdvisorTool(c)],
  ['create_sub_session', (c) => new CreateSubSessionTool(c)],
  ['autofix_pr', (c) => new AutofixPrTool(c)],
  ['cron_create', (c) => new CronCreateTool(c)],
  ['cron_delete', (c) => new CronDeleteTool(c)],
  ['cron_list', (c) => new CronListTool(c)],
  ['enter_worktree', (c) => new EnterWorktreeTool(c)],
  ['exit_worktree', (c) => new ExitWorktreeTool(c)],
  ['loop_wakeup', (c) => new LoopWakeupTool(c)],
  ['lsp', (c) => new LspTool(c)],
  ['monitor', (c) => new MonitorTool(c)],
  ['omni_recall_media_memory', (c) => new OmniRecallMediaMemoryTool(c)],
  ['read_mcp_resource', (c) => new ReadMcpResourceTool(c)],
  ['record_artifact', (c) => new RecordArtifactTool(c)],
  ['record_source', (c) => new RecordSourceTool(c)],
  ['report_findings', () => new ReportFindingsTool()],
  ['request_shutdown', (c) => new RequestShutdownTool(c)],
  ['send_message', (c) => new SendMessageTool(c)],
  ['task_stop', (c) => new TaskStopTool(c)],
  ['web_fetch', (c) => new WebFetchTool(c)],
  ['web_search', (c) => new WebSearchTool(c)],
  ['zoom_image', (c) => new ZoomImageTool(c)],
];

/** Built-in tool names that are measured elsewhere, or not measurable here. （別のテストで計測している、またはここでは計測できない組み込みツール名。値はその理由・計測場所。） */
const NOT_BUDGETED_HERE: Readonly<Record<string, string>> = {
  [ToolNames.AGENT]: 'agent-description-budget.test.ts',
  [ToolNames.SHELL]: 'shell.test.ts, per shell shape',
  [ToolNames.WORKFLOW]: 'workflow.test.ts',
  [ToolNames.EXEC]:
    'code mode declares exec with every bound tool folded into its description (tool-registry.ts), not this class schema',
  [ToolNames.STRUCTURED_OUTPUT]: 'its schema is the user-supplied JSON Schema',
  [ToolNames.MEMORY]: 'legacy name, no longer registered as a tool',
};

/** Media-policy tools are generated from settings, so their size is not fixed. （メディアポリシー系ツールは設定から生成されるのでサイズが固定でない。） */
function isMediaPolicyTool(name: string): boolean {
  return (
    name.startsWith('omni_') && name !== ToolNames.OMNI_RECALL_MEDIA_MEMORY
  );
}

// 【補足】describe.each で RESIDENT の各ツールごとに describe ブロックを作り、
// 「常駐していること（deferred でない、または alwaysLoad）」と「宣言サイズが予算以内」を検証する。
describe('built-in tool surface budget (#12054)', () => {
  describe.each(RESIDENT)('%s', (_name, build, budget) => {
    it('is sent with every request', () => {
      const tool = build(minimalConfig());
      expect(tool.shouldDefer && !tool.alwaysLoad).toBe(false);
    });

    it(`declaration stays within ${budget} characters`, () => {
      expect(declarationSize(build(minimalConfig()))).toBeLessThanOrEqual(
        budget,
      );
    });
  });

  // 【補足】DEFERRED のツールは shouldDefer が true かつ alwaysLoad が false（最初のリクエストに含まれない）ことを確認する。
  // deferred ツールは、モデルが tool_search ツールで検索して初めてスキーマが読み込まれる。
  it.each(DEFERRED)('%s stays deferred', (_name, build) => {
    const tool = build(minimalConfig());
    expect(tool.shouldDefer).toBe(true);
    expect(tool.alwaysLoad).toBe(false);
  });

  // 【補足】網羅性チェック: ToolNames の全ツール名が RESIDENT・DEFERRED・NOT_BUDGETED_HERE のどれかに
  // 分類されていることを確認する（設定から生成される omni_ 系メディアポリシーツールは除く）。
  // 新しいツールを追加したのに予算を付け忘れると、ここで失敗して気付ける。
  it('places every built-in tool name', () => {
    const placed = new Set<string>([
      ...[...RESIDENT, ...DEFERRED].map(
        ([, build]) => build(minimalConfig()).name,
      ),
      ...Object.keys(NOT_BUDGETED_HERE),
    ]);
    const unplaced = Object.values(ToolNames).filter(
      (name) => !placed.has(name) && !isMediaPolicyTool(name),
    );

    expect(unplaced).toEqual([]);
  });
});

/**
 * The other half of a budget: clauses a trim to meet one must not remove.
 * #12054 removed restatements from these descriptions; what remains is the
 * contract the model calls against, and a smaller declaration would pass
 * every ceiling above.
 *
 * 日本語
 * 予算のもう半分: 予算を満たすために説明文を削るとき、削ってはいけない一節。
 * #12054 でこれらの説明文から言い換え・重複が取り除かれた。残っているのはモデルが呼び出しの拠り所に
 * する契約であり、宣言を小さくするだけなら上のすべての上限をすり抜けてしまう（ので内容でも確認する）。
 */
describe('trimmed descriptions keep their load-bearing clauses (#12054)', () => {
  it.each([
    [
      'edit',
      (c: Config) => new EditTool(c),
      [
        'tool to examine the file',
        'MUST be the exact literal text to replace',
        'Include enough context to uniquely identify the target',
        'NEVER escape `old_string` or `new_string`',
        'The user has the ability to modify the `new_string` content',
      ],
    ],
    [
      'glob',
      (c: Config) => new GlobTool(c),
      ['Supports glob patterns', 'sorted by modification time'],
    ],
    [
      'grep_search (ripgrep)',
      (c: Config) => new RipGrepTool(c),
      [
        'NEVER invoke `grep` or `rg` as a Bash command',
        'special regex characters need escaping',
      ],
    ],
    [
      'grep_search (fallback)',
      (c: Config) => new GrepTool(c),
      [
        'NEVER invoke `grep` or `rg` as a Bash command',
        'Case-insensitive by default',
      ],
    ],
    [
      'read_file',
      (c: Config) => new ReadFileTool(c),
      [
        'MUST be an absolute path',
        "use the 'pages' parameter",
        'Jupyter notebooks return structured cell content with outputs',
        'this transcription is lossy and marked as untrusted',
      ],
    ],
  ] as const)('%s', (_name, build, clauses) => {
    const description = build(minimalConfig()).schema.description ?? '';
    for (const clause of clauses) {
      expect(description).toContain(clause);
    }
  });
});
