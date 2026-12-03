/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Workflow ツール（packages/core/src/tools/workflow/workflow.ts の WorkflowTool）の単体テスト。
// Workflow ツールは、LLM が書いた（または保存済みの）JavaScript スクリプトを node:vm サンドボックスで実行し、
// スクリプト内の agent() / parallel() / pipeline() 呼び出しでサブエージェントを決定的にオーケストレーションする機能。
// このテストでは主に次を検証する:
// 1. ツール説明文（モデルに提示される文言）: 「明示的に頼まれたときだけ使う」ゲート、実行時の上限値などが正しく載っているか
// 2. 承認ダイアログ: スクリプトの構造（どこで agent() を呼ぶか）・meta・権限ルール（「常に許可」）の表示と安全性
// 3. execute(): dispatch（サブエージェント起動関数）を差し替えて、結果・run trailer（runId・パス・再開方法）・
//    エラー分類・中断・ジャーナル（再開用の記録）・実行レジストリ・予算（トークン・ターン）などを確認する
// 4. 保存済みワークフロー（scriptPath / workflow('<name>')）・拡張機能のワークフロー・ACP セッション固有の振る舞い
// 本物の LLM は呼ばず、WorkflowToolOptions.dispatch に偽の関数（固定文字列を返す等）を渡して実行している。
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildWorkflowToolDescription,
  WORKFLOW_NAME_ONLY_SECTION,
  WorkflowTool,
  type WorkflowToolOptions,
} from './workflow.js';
import {
  buildWorkflowSizeGuidelineParagraph,
  resolveWorkflowSizeGuidelineSetting,
} from '../../agents/runtime/workflow-size.js';
import type { Config } from '../../config/config.js';
import { ToolNames, ToolDisplayNames } from '../tool-names.js';
import { WorkflowRunRegistry } from '../../agents/workflow-run-registry.js';
import { WorkflowJournal } from '../../agents/runtime/workflow-journal.js';
import {
  DEFAULT_MAX_AGENTS_PER_RUN,
  MAX_WORKFLOW_AGENTS_ENV,
  MAX_WORKFLOW_CONCURRENCY_ENV,
  WORKFLOW_SUBAGENT_MAX_MINUTES_ENV,
  WORKFLOW_SUBAGENT_MAX_TURNS_ENV,
} from '../../agents/runtime/workflow-orchestrator.js';
import { Storage } from '../../config/storage.js';
import { ToolErrorType } from '../tool-error.js';
import { MAX_TOKENS_PER_WORKFLOW_ENV } from '../../agents/runtime/workflow-budget.js';
import { NO_JOURNAL_NO_RESUME_NOTE } from '../../agents/workflow-resume-call.js';
import { TurnBudget } from '../../core/turn-budget.js';
import { uiTelemetryService } from '../../telemetry/uiTelemetry.js';
import { EVENT_API_RESPONSE } from '../../telemetry/constants.js';
import { randomUUID } from 'node:crypto';
import { matchesRule, parseRule } from '../../permissions/rule-parser.js';
import { computeWorkflowScriptDigest } from '../../agents/runtime/workflow-saved.js';
import { convertToFunctionResponse } from '../../core/coreToolScheduler.js';
import { WorkflowAgentFailedError } from '../../agents/runtime/workflow-agent-failure.js';
import { WORKFLOW_AUTHORING_SKILL_NAME } from '../../skills/workflow-authoring-skill.js';
import { runWithInvocationContext } from '../../utils/invocation-context.js';

/**
 * The description, fixed at construction, points at the `workflow-authoring`
 * skill when the model can load it and inlines the reference when it cannot.
 * A bare `{}` takes the inline branch, so this models the ordinary session:
 * skills on, Skill tool registered (`workflow-description.test.ts` covers the
 * other shape).
 *
 * 日本語
 * 構築時に固定される説明文は、モデルが `workflow-authoring` スキルを読み込めるならそのスキルを指し示し、
 * 読み込めないなら参照内容をインラインで埋め込む。素の `{}` だとインライン側の分岐になるので、
 * このヘルパーは通常のセッション（スキル有効・Skill ツール登録済み）を模している
 * （もう一方の形は `workflow-description.test.ts` がカバーする）。
 * 【補足】fakeConfig() はこのファイルの多くのテストで使う最小限の Config。ワークフロー実行レジストリなどは持たない。
 */
function fakeConfig(): Config {
  return {
    getSkillManager: () => ({ getCachedSkills: () => null }),
    getToolRegistry: () => ({
      getAllToolNames: () => [ToolNames.SKILL, ToolNames.WORKFLOW],
      getTool: () => undefined,
    }),
    isSkillEnabled: () => true,
  } as unknown as Config;
}

// 【補足】以下はテスト全体で使う定数・小さなヘルパー:
// - Dispatch: サブエージェントを起動する関数の型（WorkflowToolOptions['dispatch'] でインターフェースのプロパティ型を取り出す）
// - unused / replyOk / tagged: 偽の dispatch。それぞれ固定文字列 'unused'、'ok'、`T:<prompt>` を返す
// - live(): 中断されないシグナル。CANCELLED_BEFORE_START: 開始前に中断されたときの期待結果
// - runIdOf(): インラインスクリプトの保存パス（.../wf_<16進>.js）から runId を取り出す
// - SURFACES: 作成ガイド（authoring reference）をモデルに見せる方式の一覧（`as const` で文字列リテラル型の配列にする）
type Dispatch = WorkflowToolOptions['dispatch'];
/** Config fields that silence the one-time usage banner. */
// （日本語）一度きりの利用バナー（使用上の注意）を出さないようにする Config フィールド。
const QUIET = { getSkipWorkflowUsageWarning: () => true };
/** An ACP session (`--acp`) with its workflow controls on. */
// （日本語）ワークフロー関連の制御が有効になった ACP セッション（`--acp`、エディタ連携モード）。
const ACP = {
  isInteractive: () => false,
  getExperimentalZedIntegration: () => true,
  isWorkflowsEnabled: () => true,
  getBareMode: () => false,
  isTrustedFolder: () => true,
};
const unused = async () => 'unused';
const replyOk = async () => 'ok';
const tagged = async (prompt: string) => `T:${prompt}`;
const live = () => new AbortController().signal;
const CANCELLED_BEFORE_START = {
  llmContent: 'Workflow was cancelled before it could start.',
  returnDisplay: 'Workflow cancelled.',
  interruptedBeforeCompletion: true,
};
const runIdOf = (scriptPath: string) =>
  scriptPath.match(/(wf_[0-9a-f]+)\.js$/)![1];
const LOAD_SKILL_HINT = `hint: Load the \`${WORKFLOW_AUTHORING_SKILL_NAME}\` skill`;
const SURFACES = [
  'pointer',
  'pointer-via-tool-search',
  'withheld',
  'inline',
] as const;

/** Active extensions: `gcp`, with one workflow `gcp:audit` at `scriptPath`. */
// （日本語）有効な拡張機能: `gcp`。`scriptPath` にワークフロー `gcp:audit` を 1 つ持つ。
function gcpExtensions(scriptPath: string) {
  const workflow = {
    name: 'gcp:audit',
    extensionName: 'gcp',
    scriptPath,
    description: 'Audits the project',
  };
  return [{ name: 'gcp', workflows: [workflow] }];
}

/**
 * One assertion per needle: `toContain` for a string, `toMatch` for a
 * RegExp; each of `lacks` takes the `.not` form.
 *
 * 日本語
 * 検査対象（needle）ごとに 1 つのアサーションを行う: 文字列なら `toContain`、正規表現（RegExp）なら `toMatch`。
 * `lacks` の各要素には `.not` 付きの形を使う（含まれていないことを確認する）。
 */
function expectText(
  text: string,
  has: Array<string | RegExp>,
  lacks: Array<string | RegExp> = [],
) {
  for (const n of has) {
    if (typeof n === 'string') expect(text).toContain(n);
    else expect(text).toMatch(n);
  }
  for (const n of lacks) {
    if (typeof n === 'string') expect(text).not.toContain(n);
    else expect(text).not.toMatch(n);
  }
}

/**
 * Whether an "always allow" rule the tool emitted would let a later call
 * through, checked the way the permission flow checks it: after the default
 * permission (which loads the script) and against the derived match params.
 *
 * 日本語
 * ツールが出力した「常に許可（always allow）」ルールが、後の呼び出しを通すかどうか。権限フローと同じ方法で確認する:
 * まず既定の権限判定（スクリプトを読み込む）を行い、その後に導出された照合用パラメータと照合する。
 * 【補足】「常に許可」ルールが広すぎると、別内容のスクリプトまで無確認で実行されてしまう。その安全性を検証するために使う。
 */
async function grantMatches(
  rule: string,
  config: Config,
  params: Record<string, unknown>,
): Promise<boolean> {
  const invocation = new WorkflowTool(config).build(params as never);
  await invocation.getDefaultPermission();
  return matchesRule(
    parseRule(rule),
    ToolNames.WORKFLOW,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    invocation.getPermissionMatchParams!(),
  );
}

// 【補足】ツールの JSON スキーマ（モデルに提示するパラメータ定義）の properties を取り出すヘルパー。
function props(tool: WorkflowTool) {
  return (
    tool.schema.parametersJsonSchema as {
      properties: Record<string, { default?: boolean; description: string }>;
    }
  ).properties;
}

function paramDescription(tool: WorkflowTool, name: string): string {
  return props(tool)[name].description;
}

/**
 * P4b Round 5 (wenshao): `fakeConfig()` never reaches the registry path in
 * `execute()` (register → emitter → complete/fail/cancel): optional chaining
 * short-circuits the missing `getWorkflowRunRegistry()`. This config has a
 * real registry, returned for inspecting post-run state; `extra` adds fields.
 *
 * 日本語
 * P4b Round 5（レビュアー wenshao の指摘）: `fakeConfig()` では `execute()` 内のレジストリ経路
 * （登録 → イベント発行 → complete/fail/cancel）に到達しない。`getWorkflowRunRegistry()` が無いので、
 * オプショナルチェーン（`?.`）で処理が打ち切られるため。この Config は本物のレジストリを持ち、
 * 実行後の状態を調べられるようにレジストリも返す。`extra` でフィールドを追加できる。
 * 【補足】WorkflowRunRegistry は実行中・完了済みのワークフロー実行を管理する（/workflows 画面などが参照する）。
 */
function configWithRegistry(extra: Record<string, unknown> = {}) {
  const registry = new WorkflowRunRegistry();
  const config = {
    getWorkflowRunRegistry: () => registry,
    ...extra,
  } as unknown as Config;
  return { config, registry };
}

/**
 * The scriptPath approval/description surface classifies the path against
 * the generated-scripts root, so it needs a config with a real `storage`,
 * returned too: the label tests derive their expected roots from it.
 *
 * 日本語
 * scriptPath の承認・説明の表示は、パスを「生成スクリプトのルート」と照らして分類するため、本物の `storage` を
 * 持つ Config が必要になる。storage も返す: ラベルのテストは期待するルートをそこから導出する。
 */
function configWithStorage(): { config: Config; storage: Storage } {
  const storage = new Storage(path.join(os.tmpdir(), 'workflow-label-test'));
  return { config: { storage } as unknown as Config, storage };
}

/** One call through the tool: build `params`, execute on `signal`. */
// （日本語）ツールを 1 回呼び出す: `params` で build し、`signal` で execute する。
// 【補足】`params as never` は、任意のオブジェクトを型チェックを通して渡すためのキャスト（不正な入力のテストにも使う）。
function runTool(
  params: Record<string, unknown>,
  dispatch?: Dispatch,
  config: Config = fakeConfig(),
  signal = live(),
) {
  return new WorkflowTool(config, { dispatch })
    .build(params as never)
    .execute(signal);
}

/** The text of every part of a result's `llmContent`. */
// （日本語）結果の `llmContent` に含まれる各 Part のテキスト。
function texts(result: { llmContent: unknown }): string[] {
  return (result.llmContent as Array<{ text: string }>).map((p) => p.text);
}

type Details = {
  type: string;
  title: string;
  prompt: string;
  hideAlwaysAllow?: boolean;
  permissionRules?: string[];
};

/** The approval dialog a built call shows. */
// （日本語）build した呼び出しが表示する承認ダイアログ。
async function confirmOf(
  invocation: ReturnType<WorkflowTool['build']>,
): Promise<Details> {
  return (await invocation.getConfirmationDetails(live())) as Details;
}

function detailsFor(
  params: Record<string, unknown>,
  config: Config = fakeConfig(),
): Promise<Details> {
  return confirmOf(new WorkflowTool(config).build(params as never));
}

/**
 * What a `scriptPath` call is labeled: its transcript title, a line the
 * approval dialog shows and, when given, one it must not show. Returns the
 * dialog.
 *
 * 日本語
 * `scriptPath` 呼び出しにどんなラベルが付くか: トランスクリプトのタイトル、承認ダイアログが表示する 1 行、
 * そして（指定された場合は）表示してはならない 1 行を確認する。ダイアログを返す。
 */
async function expectLabel(
  config: Config,
  scriptPath: string,
  title: string,
  shown: string,
  hidden?: string,
) {
  const invocation = new WorkflowTool(config).build({ scriptPath });
  expect(invocation.getDescription()).toBe(title);
  const details = await confirmOf(invocation);
  expect(details.prompt).toContain(shown);
  if (hidden !== undefined) expect(details.prompt).not.toContain(hidden);
  return details;
}

/** Runs `fn` over fresh temp dirs, one per prefix, removed afterwards. */
// （日本語）プレフィックスごとに新しい一時ディレクトリを作って `fn` を実行し、終了後に削除する。
async function withTempDirs(
  prefixes: string[],
  fn: (dirs: string[]) => Promise<void>,
): Promise<void> {
  const dirs: string[] = [];
  try {
    for (const prefix of prefixes) {
      dirs.push(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
    }
    await fn(dirs);
  } finally {
    for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true });
  }
}

/** Writes `script` at `file` under the saved-workflows dir; returns its path. */
// （日本語）保存済みワークフロー用ディレクトリの下の `file` に `script` を書き込み、そのパスを返す。
// 【補足】保存先は storage.getProjectWorkflowsDir()（プロジェクトの .qwen/workflows）。
async function writeSaved(
  storage: Storage,
  file: string,
  script: string,
): Promise<string> {
  const scriptPath = path.join(storage.getProjectWorkflowsDir(), file);
  await fs.mkdir(path.dirname(scriptPath), { recursive: true });
  await fs.writeFile(scriptPath, script, 'utf8');
  return scriptPath;
}

describe('WorkflowTool', () => {
  // 【補足】登録名・表示名と、run_in_background パラメータ（バックグラウンド実行）の既定値・説明を確認する。
  it('has the registered name and display name', () => {
    const tool = new WorkflowTool(fakeConfig());
    expect(tool.name).toBe(ToolNames.WORKFLOW);
    expect(tool.displayName).toBe(ToolDisplayNames.WORKFLOW);
    expect(props(tool)['run_in_background'].default).toBe(false);
    expect(props(tool)['run_in_background'].description).toContain(
      'cooperatively pause/resume',
    );
  });

  // The description makes the model call this tool for the right request and
  // plan around the right limits. The authoring contract moved to the
  // `workflow-authoring` skill: SKILL.test.ts anchors what lives there, and
  // the `lacks` list here is what must NOT come back.
  //
  // 日本語
  // 説明文は、モデルが正しい依頼に対してこのツールを呼び、正しい上限を前提に計画を立てるためのもの。
  // スクリプトの書き方（authoring contract）は `workflow-authoring` スキルへ移った: そこに何があるかは SKILL.test.ts が固定し、
  // ここでの `lacks` の一覧は「説明文に戻ってきてはいけないもの」である。
  it('description carries the opt-in rule and the runtime facts', () => {
    expectText(
      new WorkflowTool(fakeConfig()).description,
      [
        // Env knobs the orchestrator exports are anchored *through the
        // constant*, so a runtime-side rename fails here too (a literal only
        // catches a description-side typo while the model goes on naming a
        // variable nothing reads). `QWEN_CODE_MAX_WORKFLOW_SECONDS` has no
        // exported constant (`workflow-sandbox.ts` reads it inline).
        //
        // 日本語
        // オーケストレータが export している環境変数の調整値（env knobs）は「定数を経由して」固定するので、
        // 実行時側で名前が変わってもここで失敗する（リテラルだと説明文側の誤字しか捕まえられず、モデルは誰も読まない
        // 変数名を言い続けてしまう）。`QWEN_CODE_MAX_WORKFLOW_SECONDS` には export された定数が無い
        // （`workflow-sandbox.ts` がインラインで読んでいる）。
        'min(16, availableParallelism()-2)',
        MAX_WORKFLOW_AGENTS_ENV,
        MAX_WORKFLOW_CONCURRENCY_ENV,
        WORKFLOW_SUBAGENT_MAX_TURNS_ENV,
        WORKFLOW_SUBAGENT_MAX_MINUTES_ENV,
        'QWEN_CODE_MAX_WORKFLOW_SECONDS',
        'resumeFromRunId',
        '/workflows',
        'node:vm sandbox',
        // The one line of policy that stays: it stops orchestration by reflex.
        // （日本語）残る唯一の方針文: 反射的にオーケストレーションしてしまうのを止める。
        /Parallelism on its own is not a reason/,
        // Limits to plan around rather than discover mid-run, as numbers.
        // Interpolated, so a raised cap is tracked and a number pasted back
        // as prose goes red the next time the constant moves.
        //
        // 日本語
        // 実行途中で気づくのではなく事前に計画すべき上限を、数値で示す。
        // 埋め込み（interpolate）なので、上限を上げても追従し、文章として数値を貼り戻した場合は次に定数が変わったときに失敗する。
        `up to ${DEFAULT_MAX_AGENTS_PER_RUN} agents total`,
        // `DEFAULT_MAX_WALL_CLOCK_MS` is private to `workflow-sandbox.ts`, so
        // this one is still a hand-synced literal on both sides.
        //
        // 日本語
        // `DEFAULT_MAX_WALL_CLOCK_MS` は `workflow-sandbox.ts` 内部の非公開定数なので、これはまだ両側で手作業で揃えるリテラル。
        /30-minute wall-clock cap/,
        // The `/workflows` control list trails the runtime: #8320 added
        // cooperative pause/resume while this text moved into a constant,
        // and the merge conflicted exactly here. Nothing else pins it.
        //
        // 日本語
        // `/workflows` の操作一覧は実行時の機能より遅れがち: #8320 で協調的な一時停止／再開が追加されたのと同時に
        // この文が定数へ移動し、ちょうどここでマージが衝突した。これを固定するものは他に無い。
        /cooperative pause\/resume/,
        // #8690: speak this project's vocabulary. Without a location the
        // model cannot reach a saved workflow: `workflow('<name>')` is a
        // blind guess and `scriptPath` wants a path it cannot construct.
        //
        // 日本語
        // #8690: このプロジェクトの用語で話す。場所が分からないと、モデルは保存済みワークフローに到達できない:
        // `workflow('<name>')` は当てずっぽうになり、`scriptPath` は組み立てられないパスを要求する。
        '.qwen/workflows',
        // The result surface: without these the model expects no script
        // path back, and resumes by re-sending the whole source.
        //
        // 日本語
        // 結果の表示面: これが無いとモデルはスクリプトのパスが返ってくると思わず、再開時にソース全体を送り直してしまう。
        /Every run hands back its runId/,
        /read it before diagnosing/,
        // The null/throw split stays here, not in the skill: it governs how
        // the model READS a result, which every turn touching one needs.
        //
        // 日本語
        // null と throw の使い分けはスキルではなくここに残す: これはモデルが結果を「読む」方法を左右し、
        // 結果に触れるすべてのターンで必要になるため。
        // 【補足】agent() は、受け付けられたエージェント単体が失敗したときは null を返し、実行全体を続けられない
        // 失敗（予算超過・ユーザー停止など）のときは例外を投げる、という規約。
        /`agent\(\)` resolves to `null` when that admitted agent fails on its own/,
        /exhausted stall retries/,
        /run-level rejections no later call could survive/i,
      ],
      [
        // The journal writes `started` per dispatch, then `result` or
        // `failed`, so any per-agent count is wrong (the skill has the lines).
        //
        // 日本語
        // ジャーナルはディスパッチごとに `started` を書き、その後 `result` か `failed` を書くので、
        // エージェントあたりの件数を言う記述はどれも誤り（正しい行はスキルにある）。
        /journal holds one/,
        // Part of the null/throw split above.
        // （日本語）上の null/throw の使い分けの一部。
        /user stopped it/,
      ],
    );
  });

  // Which guidance moved to the `workflow-authoring` skill is pinned in one
  // two-way table in `skills/bundled/workflow-authoring/SKILL.test.ts`: each
  // anchor present in the skill and absent here, whitespace collapsed.
  //
  // 日本語
  // どのガイダンスが `workflow-authoring` スキルへ移ったかは、`skills/bundled/workflow-authoring/SKILL.test.ts` の
  // 双方向の表 1 つで固定している: 各アンカーがスキルにあり、ここには無いこと（空白は詰めて比較）。

  // A resume with no journal used to run every agent again under the old id,
  // and the schema promised exactly that.
  //
  // 日本語
  // ジャーナルの無い再開は、以前は古い ID のまま全エージェントを再実行しており、スキーマもまさにそう約束していた。
  // 【補足】ジャーナル（journal）: 各 agent() 呼び出しの開始・結果を記録したファイル。再開時はここから結果を再生する。
  it('says a resume needs its journal, and promises no live re-run without one', () => {
    expectText(
      paramDescription(new WorkflowTool(fakeConfig()), 'resumeFromRunId'),
      [
        'A run whose journal is not on disk has nothing to resume and is refused',
        'call again without `resumeFromRunId`',
      ],
      ['without one, every agent() call runs live'],
    );
  });

  // Both parameters describe the persisted file `resumeFromRunId` says to
  // edit; one side left on the old contract (re-send the script) fails here.
  //
  // 日本語
  // 両パラメータとも、`resumeFromRunId` が「編集せよ」と言う永続化されたファイルを説明している。
  // 片方だけ古い約束（スクリプトを再送する）のままだと、ここで失敗する。
  it('scriptPath and resumeFromRunId describe the persisted inline script', () => {
    const { scriptPath, resumeFromRunId } = props(
      new WorkflowTool(fakeConfig()),
    );
    expect(scriptPath.description).toContain('inline/<runId>.js');
    expectText(resumeFromRunId.description, [
      /Pass the `scriptPath` the original run returned/,
      /not the script text/,
    ]);
  });

  // The policy prose alone reads as encouragement, and the model fans out on
  // tasks nobody asked to spend a fleet on. This gate says when not to.
  //
  // 日本語
  // 方針の文章だけだと奨励のように読め、誰も頼んでいないタスクでモデルが大量のエージェントを使ってファンアウトしてしまう。
  // このゲートは「使うべきでないとき」を示す。
  it('description gates the tool on an explicit user request', () => {
    const { description } = new WorkflowTool(fakeConfig());
    // Ordering is the point: after the "what a workflow is for" pitch the
    // gate reads as a footnote. First, it frames everything below.
    //
    // 日本語
    // 順序が肝心: 「ワークフローは何のためか」という売り文句の後に置くと、ゲートが脚注のように読まれてしまう。
    // そのため先頭に置き、以下すべての前提とする。
    const gate = description.indexOf('**Only on an explicit request**');
    expect(gate).toBeGreaterThanOrEqual(0);
    expect(gate).toBeLessThan(
      description.indexOf('**What a workflow is for**'),
    );
    expectText(
      description,
      [
        // Each form is a real qwen trigger; without the list the model cannot
        // tell whether the request in front of it qualifies.
        //
        // 日本語
        // どの形も qwen における実際のトリガー。この一覧が無いと、モデルは目の前の依頼が該当するか判断できない。
        'It counts as requested when any of these holds:',
        /contains the word `workflow`/,
        /in their own words/,
        /skill or slash command/,
        /named a saved workflow/,
        /resume or continue an earlier run/,
        // The load-bearing half: without an offer-and-ask path the model
        // reads "do not call it" as "refuse", and a user who would say yes is
        // never asked. Over-blocking is this change's one real failure mode.
        //
        // 日本語
        // 要となる半分: 「提案して尋ねる」経路が無いと、モデルは「呼ぶな」を「断れ」と読み、
        // 「はい」と言うはずのユーザーが一度も尋ねられない。過剰なブロックは、この変更の唯一の現実的な失敗パターン。
        'Do not call this tool unless the user has asked for multi-agent orchestration.',
        'Otherwise do not call it, however well the task would parallelize.',
        /let the user decide/,
        /skips the ask/,
        // Interpolated: a raised cap has to move this sentence too.
        // （日本語）埋め込みなので、上限を上げたらこの文も一緒に変わる必要がある。
        `dispatch up to ${DEFAULT_MAX_AGENTS_PER_RUN} subagents`,
      ],
      // Upstream's marker `ultracode` does not exist here: naming it lists a
      // trigger no qwen user can pull, and refuses work a real one allows.
      //
      // 日本語
      // 上流（upstream）のマーカー `ultracode` はここには存在しない: それを書くと qwen ユーザーには使えないトリガーを
      // 挙げることになり、本当のトリガーなら許される作業まで断ってしまう。
      [/ultracode/i],
    );
  });

  // ── Approval dialog ────────────────────────────────────────────────────
  //
  // The user approves model-authored JavaScript that can fan out to the
  // per-run agent cap, provision git worktrees and spend an uncapped token
  // budget. The disclosure used to be `Run a workflow script (N chars)`, and
  // one "always allow" persisted a rule matching every future invocation.
  //
  // 日本語
  // ── 承認ダイアログ ──
  // ユーザーが承認するのは、モデルが書いた JavaScript であり、それは実行あたりのエージェント上限までファンアウトし、
  // git ワークツリーを用意し、上限の無いトークン予算を消費しうる。以前の表示は `Run a workflow script (N chars)` だけで、
  // 一度「常に許可」すると、以後のあらゆる呼び出しに一致するルールが永続化されていた。
  describe('approval dialog', () => {
    const SCRIPT_WITH_META = `export const meta = {
  name: 'audit-deps',
  description: 'Audit dependencies for CVEs',
  phases: [
    { title: 'Scan', detail: 'one agent per manifest' },
    { title: 'Verify' },
  ],
}
phase('Scan')
await agent('scan package.json')
`;
    // 【補足】SCRIPT_WITH_META は `export const meta = {...}`（名前・説明・フェーズ）を宣言したサンプルスクリプト。
    // promptFor() はスクリプトを渡して承認ダイアログの本文（prompt）だけを取り出すヘルパー。
    const promptFor = async (script: string) =>
      (await detailsFor({ script })).prompt;

    // Declared phases say what the author meant; the structure says where the
    // agents actually are. A reader approving a fan-out needs both.
    //
    // 日本語
    // 宣言されたフェーズは作者の意図を示し、構造（structure）は実際にエージェントがどこにいるかを示す。
    // ファンアウトを承認する人には両方が必要。
    // 【補足】スクリプトを静的に解析し、agent() の呼び出し箇所を「step / parallel / loop」として一覧表示することを確認する。
    it('shows where the agents are, read from the script', async () => {
      const prompt = await promptFor(
        [
          "const plan = await agent('plan the audit')",
          'const found = await parallel([',
          "  () => agent('scan src/core'),",
          "  () => agent('scan src/cli'),",
          '])',
          'while (budget.remaining() > 50_000) {',
          "  await agent('look again')",
          '}',
          'return found',
        ].join('\n'),
      );
      expect(prompt).toContain(
        [
          'Structure (where the script calls agent(); a loop or a fan-out runs each call many times):',
          '  step — "plan the audit"',
          '  parallel, 2 agent() call sites — "scan src/core", "scan src/cli"',
          '  loop while (budget.remaining() > 50_000) — "look again"',
        ].join('\n'),
      );
    });

    // 【補足】構造の行数には上限（12 行）があり、超えた分は「… and N more」とまとめて表示されること。
    it('caps the structure rows and names the rest', async () => {
      const prompt = await promptFor(
        Array.from(
          { length: 14 },
          (_, i) => `await parallel([() => agent('batch ${i}')])`,
        ).join('\n'),
      );
      expect(prompt).toContain('  parallel — "batch 11"');
      expect(prompt).not.toContain('"batch 12"');
      expect(prompt).toContain('  … and 2 more');
    });

    // 【補足】agent() を呼ばないスクリプトでは Structure 欄自体を出さないこと。
    it('leaves the structure out when the script dispatches no agent', async () => {
      expect(await promptFor('return 1')).not.toContain('Structure');
    });

    // A fan-out's width is data, so no row prints a number an approver could
    // take for its agent count, and one over functions built earlier is still
    // listed as a fan-out rather than left looking like a single step.
    //
    // 日本語
    // ファンアウトの幅はデータ（実行時に決まる）なので、承認者がエージェント数と誤解しうる数値はどの行にも表示しない。
    // また、先に作った関数群に対するファンアウトも、単一のステップに見えるのではなく、ファンアウトとして一覧に載せる。
    it('shows no agent count for a fan-out, however it is written', async () => {
      const prompt = await promptFor(
        [
          'const thunks = args.files.map((f) => () => agent(`read ${f}`))',
          'const read = await parallel(thunks)',
          'await parallel(read.map((r) => () => agent(`check ${r}`)))',
        ].join('\n'),
      );
      expect(prompt).toContain(
        [
          '  step — "read …"',
          '  parallel — runs functions built elsewhere in the script',
          '  parallel — "check …"',
        ].join('\n'),
      );
      expect(prompt).not.toContain('×');
    });

    // 【補足】meta の name・description・phases（番号付き）がダイアログに表示されること。type は 'info'（情報確認ダイアログ）。
    it('names the workflow, its purpose and its phases', async () => {
      const info = await detailsFor({ script: SCRIPT_WITH_META });
      expect(info.type).toBe('info');
      expect(info.title).toBe('Run a dynamic workflow?');
      expect(info.prompt).toContain('audit-deps');
      expect(info.prompt).toContain('Audit dependencies for CVEs');
      expect(info.prompt).toContain('1. Scan');
      expect(info.prompt).toContain('one agent per manifest');
      expect(info.prompt).toContain('2. Verify');
    });

    // The load-bearing failure mode: meta is read on the approval path, and
    // `extractAndStripMeta` throws on a malformed literal. If the dialog
    // throws, the user cannot even say no.
    //
    // 日本語
    // 要となる失敗パターン: meta は承認経路で読まれ、`extractAndStripMeta` は不正なリテラルに対して throw する。
    // ダイアログが throw すると、ユーザーは「いいえ」と言うことすらできない。
    // 【補足】そのため meta が不正でも「meta 宣言なし」として表示を劣化させ、スクリプト本文はそのまま見せる。
    it('degrades instead of throwing when meta is malformed', async () => {
      const prompt = await promptFor(
        'export const meta = { name: someIdentifier }\nawait agent("x")',
      );
      expect(prompt).toContain('declares no meta block');
      expect(prompt).toContain('await agent("x")');
    });

    it('renders a script that has no meta block at all', async () => {
      expect(await promptFor('await agent("hello")')).toContain(
        'await agent("hello")',
      );
    });

    // Nothing was displayed before, so nothing could be spoofed; a preview
    // without the screen would open the hole: the text is model-authored and
    // reaches a terminal.
    //
    // 日本語
    // 以前は何も表示していなかったので偽装の余地も無かった。しかし（エスケープを）除去せずにプレビューを出すと穴が開く:
    // 表示するテキストはモデルが書いたもので、それがそのまま端末に届くからだ。
    // 【補足】ANSI エスケープシーケンス（\u001b[...）で端末の色を変えたり画面を消したりして、承認者を欺くのを防ぐ。
    it('strips escape sequences from everything it displays', async () => {
      const prompt = await promptFor(
        [
          'export const meta = {',
          "  name: 'a\\u001b[31mred\\u001b[0m',",
          "  description: 'plain',",
          '}',
          "await agent('x\\u001b[2Jclear')",
        ].join('\n'),
      );
      expect(prompt).not.toContain('');
      expect(prompt).toContain('ared');
    });

    // `stripAnsiAndControl` removes C0 controls, `\n` among them: the naive
    // call collapses the excerpt into one unreadable line. Sanitizing per
    // line keeps the script legible.
    //
    // 日本語
    // `stripAnsiAndControl` は C0 制御文字を除去し、その中には `\n` も含まれる: 素朴に呼ぶと抜粋が読めない 1 行に潰れてしまう。
    // 行ごとに無害化（sanitize）することでスクリプトを読みやすく保つ。あわせて抜粋の長さに上限があることも確認する。
    it('keeps the script excerpt on multiple lines, and bounds it', async () => {
      const long = Array.from(
        { length: 400 },
        (_, i) => `await agent('step ${i}')`,
      ).join('\n');
      const prompt = await promptFor(long);
      expect(prompt.split('\n').length).toBeGreaterThan(10);
      expect(prompt).toContain('more characters)');
      expect(prompt.length).toBeLessThan(long.length);
    });

    // 【補足】args（スクリプトに渡す引数）がダイアログに表示されること。循環参照で JSON 化できない args でも
    // 例外にならず「not JSON-serializable」と表示されること。
    it('shows args, and survives args that cannot be serialized', async () => {
      const ok = await detailsFor({
        script: 'await agent("x")',
        args: { target: 'packages/core' },
      });
      expect(ok.prompt).toContain('packages/core');

      const circular: Record<string, unknown> = {};
      circular['self'] = circular;
      const bad = await detailsFor({
        script: 'await agent("x")',
        args: circular,
      });
      expect(bad.prompt).toContain('not JSON-serializable');
    });

    // An inline script is fresh model-authored source every time. A blanket
    // grant would transfer the consent the user gave to the script they read
    // onto every script the model writes afterwards.
    //
    // 日本語
    // インラインスクリプトは毎回モデルが新たに書いたソース。包括的な許可を与えると、ユーザーが読んだスクリプトに
    // 対して与えた同意が、その後モデルが書くあらゆるスクリプトに転用されてしまう。
    it('never lets an inline script be pre-approved', async () => {
      const details = await detailsFor({ script: SCRIPT_WITH_META });
      expect(details.hideAlwaysAllow).toBe(true);
      // Empty, not absent: `injectPermissionRulesIfMissing` fills in the
      // bare-tool-name rule only when the tool supplies none, and that rule
      // is documented as matching every invocation of the tool.
      //
      // 日本語
      // 「無し（absent）」ではなく「空配列」にする: `injectPermissionRulesIfMissing` はツールが何も提供しないときだけ
      // ツール名だけのルールを補い、そのルールはツールのあらゆる呼び出しに一致すると定義されているため。
      expect(details.permissionRules).toEqual([]);
    });

    // 【補足】inline/<runId>.js として永続化されたインラインスクリプトのパスも、中身はモデルが書いたものなので事前承認させない。
    it('never pre-approves a persisted inline script path', async () => {
      const { config, storage } = configWithStorage();
      const details = await detailsFor(
        {
          scriptPath: storage.getInlineWorkflowScriptPath('wf_1234abcd'),
          resumeFromRunId: 'wf_1234abcd',
        },
        config,
      );
      expect(details.hideAlwaysAllow).toBe(true);
      expect(details.permissionRules).toEqual([]);
    });

    // 【補足】保存済みワークフローに対する「常に許可」ルールは、承認したパスと内容（SHA-256 ダイジェスト）に限定されること。
    // 別ファイル・インライン同内容・内容変更後・古いダイジェストを指定した呼び出しには一致しないことを確認する。
    it('scopes a saved-workflow grant to the path and content that were approved', async () => {
      await withTempDirs(['wf-grant-', 'wf-grant-rt-'], async ([proj, rt]) => {
        const storage = new Storage(proj, rt);
        const config = { storage } as unknown as Config;
        const scriptPath = await writeSaved(storage, 'audit.js', 'return 1;');
        const otherPath = await writeSaved(storage, 'other.js', 'return 1;');

        const details = await detailsFor({ scriptPath }, config);
        expect(details.hideAlwaysAllow).toBeFalsy();
        expect(details.permissionRules).toHaveLength(1);

        // Behavioural, not textual: a plausible rule that never matches makes
        // "always allow" silently do nothing, worse than not offering it.
        //
        // 日本語
        // 文字列ではなく振る舞いで確認する: もっともらしいが決して一致しないルールだと、「常に許可」が黙って何もしない
        // 状態になり、そもそも提示しないより悪い。
        const rule = details.permissionRules![0];
        const matches = (params: Record<string, unknown>) =>
          grantMatches(rule, config, params);
        expect(await matches({ scriptPath })).toBe(true);
        expect(await matches({ scriptPath: otherPath })).toBe(false);
        expect(await matches({ script: 'return 1;' })).toBe(false);
        // The model cannot restore a stale grant by supplying the digest.
        // （日本語）モデルがダイジェストを指定して古い許可を復活させることはできない。
        const digest = computeWorkflowScriptDigest('return 1;');
        await fs.writeFile(scriptPath, 'return 2;');
        expect(await matches({ scriptPath })).toBe(false);
        expect(await matches({ scriptPath, sha256: digest })).toBe(false);
      });
    });

    // With nothing loaded there is no content to pin a grant to, and a bare
    // path rule would approve whatever the file later holds.
    //
    // 日本語
    // 何も読み込めないときは許可を結び付ける内容が無く、パスだけのルールだとファイルに後から入る何でも承認してしまう。
    it('offers no grant for a scriptPath that cannot be loaded', async () => {
      const details = await detailsFor(
        { scriptPath: '/home/u/.qwen/workflows/audit.js' },
        configWithStorage().config,
      );
      expect(details.hideAlwaysAllow).toBe(true);
      expect(details.permissionRules).toEqual([]);
      expect(details.prompt).toContain('Cannot load the script:');
    });

    // - generated root: a throwaway a tool emitted for this run; labeled
    //   saved, the user would approve (maybe pre-approve the path rule) under
    //   a wrong identity.
    // - `..`-laced: the loader canonicalizes with realpath, so the raw string
    //   (in the generated root, `..` climbing out) loads far from its
    //   spelling; classified raw it shows the opposite identity.
    // - nested: the loader trusts the whole generated subtree (writers nest
    //   per session), so the label must follow nested scripts.
    //
    // 日本語
    // - 生成ルート（generated root）: ツールがこの実行のために出力した使い捨てスクリプト。「保存済み」と表示すると、
    //   ユーザーは誤った身元のもとで承認（場合によってはパスのルールを事前承認）してしまう。
    // - `..` を含むパス: ローダーは realpath で正規化するので、生の文字列（生成ルート内から `..` で外へ上る）は
    //   見た目とはかけ離れた場所から読み込まれる。生のまま分類すると逆の身元が表示される。
    // - ネスト: ローダーは生成ルート配下のサブツリー全体を信頼する（書き手はセッションごとに入れ子にする）ので、
    //   ラベルもネストしたスクリプトに追従しなければならない。
    // 【補足】it.each の各行は [テスト名, パス生成関数, 期待タイトル, 期待ラベル, 表示されてはいけない文字列]。
    it.each([
      [
        'labels a generated-root scriptPath as a generated script, not a saved workflow',
        (s: Storage) =>
          path.join(s.getGeneratedWorkflowsDir(), 'fanout-1a2b3c.js'),
        'Run generated workflow script (fanout-1a2b3c.js)',
        'Generated workflow script',
        'Saved workflow',
      ],
      [
        'keeps the saved-workflow label for a saved-root scriptPath',
        (s: Storage) =>
          path.join(s.getProjectWorkflowsDir(), 'deep-research.js'),
        'Run saved workflow (deep-research.js)',
        'Saved workflow',
        undefined,
      ],
      [
        'classifies a ..-laced scriptPath by its normalized location',
        (s: Storage) =>
          [
            s.getGeneratedWorkflowsDir(),
            '..',
            '..',
            '..',
            '..',
            'workflows',
            'audit.js',
          ].join(path.sep),
        'Run saved workflow (audit.js)',
        'Saved workflow',
        undefined,
      ],
      [
        'labels a nested generated-root scriptPath as a generated script',
        (s: Storage) =>
          path.join(s.getGeneratedWorkflowsDir(), 's-abc', 'fanout.js'),
        'Run generated workflow script (fanout.js)',
        'Generated workflow script',
        'Saved workflow',
      ],
    ])('%s', async (_title, pathIn, title, label, hidden) => {
      const { config, storage } = configWithStorage();
      const scriptPath = pathIn(storage);
      await expectLabel(
        config,
        scriptPath,
        title,
        `${label}: ${scriptPath}`,
        hidden,
      );
    });

    // The loader decides loadability with `fs.realpath`, so a scriptPath
    // whose spelling diverges from its realpath (a symlink crossing roots)
    // must be labeled by the content that actually loads.
    //
    // 日本語
    // ローダーは `fs.realpath` で読み込み可否を決めるので、表記と realpath が食い違う scriptPath
    // （ルートをまたぐシンボリックリンク）は、実際に読み込まれる内容に基づいてラベル付けしなければならない。
    it('labels a symlinked scriptPath by the content that loads', async () => {
      await withTempDirs(['wf-lbl-', 'wf-lbl-rt-'], async ([proj, rt]) => {
        const storage = new Storage(proj, rt);
        const config = { storage } as unknown as Config;
        const generatedDir = storage.getGeneratedWorkflowsDir();
        await fs.mkdir(generatedDir, { recursive: true });

        // A generated-spelled link whose realpath is a saved workflow.
        // （日本語）生成ルート側の表記を持つリンクで、realpath は保存済みワークフロー。
        const deploy = await writeSaved(storage, 'deploy.js', 'return 1;');
        const generatedSpelling = path.join(generatedDir, 'run.js');
        await fs.symlink(deploy, generatedSpelling);

        // A saved-spelled link whose realpath is a generated script.
        // （日本語）保存済み側の表記を持つリンクで、realpath は生成スクリプト。
        const nested = path.join(generatedDir, 's-abc');
        await fs.mkdir(nested, { recursive: true });
        await fs.writeFile(path.join(nested, 'throwaway.js'), 'return 1;');
        const savedSpelling = path.join(
          storage.getProjectWorkflowsDir(),
          'toolgen.js',
        );
        await fs.symlink(path.join(nested, 'throwaway.js'), savedSpelling);

        const savedLoaded = (
          await detailsFor({ scriptPath: generatedSpelling }, config)
        ).prompt;
        expect(savedLoaded).toContain(`Saved workflow: ${generatedSpelling}`);
        expect(savedLoaded).not.toContain('Generated workflow script');

        const generatedLoaded = (
          await detailsFor({ scriptPath: savedSpelling }, config)
        ).prompt;
        expect(generatedLoaded).toContain(
          `Generated workflow script: ${savedSpelling}`,
        );
        expect(generatedLoaded).not.toContain('Saved workflow');
      });
    });

    // The loader refuses a symlinked generated-scripts root outright, so the
    // dialog must not claim a generated identity for a path under one.
    //
    // 日本語
    // ローダーはシンボリックリンクになった生成スクリプトのルートを丸ごと拒否するので、その下のパスに対して
    // ダイアログが「生成スクリプト」という身元を主張してはならない。
    it('labels nothing generated through a symlinked generated root', async () => {
      await withTempDirs(
        ['wf-lbl-', 'wf-lbl-rt-', 'wf-lbl-ext-'],
        async ([proj, rt, external]) => {
          const storage = new Storage(proj, rt);
          const generatedDir = storage.getGeneratedWorkflowsDir();
          await fs.mkdir(path.dirname(generatedDir), { recursive: true });
          await fs.writeFile(path.join(external, 'leak.js'), 'return 1;');
          await fs.symlink(external, generatedDir, 'dir');
          const scriptPath = path.join(generatedDir, 'leak.js');

          const { prompt } = await detailsFor({ scriptPath }, {
            storage,
          } as unknown as Config);
          expect(prompt).toContain(`Saved workflow: ${scriptPath}`);
          expect(prompt).not.toContain('Generated workflow script');
        },
      );
    });

    // The cost warning used to arrive only after a successful run — after
    // the spend it warns about, and never at all on the failure path.
    //
    // 日本語
    // コスト警告は以前、実行が成功した後にしか出なかった — 警告対象の支出の後であり、失敗経路では一度も出なかった。
    // 【補足】MAX_TOKENS_PER_WORKFLOW_ENV（トークン上限を設定する環境変数名）を案内する警告が、
    // 最初の承認ダイアログに 1 回だけ出ることを確認する。
    it('warns about token cost before the spend, exactly once', async () => {
      const { config } = configWithRegistry();
      const first = await detailsFor({ script: 'await agent("x")' }, config);
      expect(first.prompt).toContain(MAX_TOKENS_PER_WORKFLOW_ENV);

      // The registry latch flips on read, so the second dialog is quiet and
      // the post-hoc copy on the result path suppresses itself too.
      //
      // 日本語
      // レジストリのラッチ（一度だけ立つフラグ）は読まれた時点で切り替わるので、2 回目のダイアログは静かで、
      // 結果経路で事後に出す警告も自ら抑制される。
      const second = await detailsFor({ script: 'await agent("y")' }, config);
      expect(second.prompt).not.toContain(MAX_TOKENS_PER_WORKFLOW_ENV);
    });

    // 【補足】トランスクリプト（会話履歴）の行タイトルに meta の name が使われること。
    it('titles the transcript row with the workflow name', () => {
      const tool = new WorkflowTool(fakeConfig());
      expect(tool.build({ script: SCRIPT_WITH_META }).getDescription()).toBe(
        'Run workflow: audit-deps',
      );
      // Falls back to the character count only when there is no meta to read.
      // （日本語）読み取れる meta が無いときだけ、文字数表示にフォールバックする。
      expect(
        tool.build({ script: 'await agent("x")' }).getDescription(),
      ).toContain('chars)');
    });
  });

  // A script that never compiled has no run behind it. Reported as a failed
  // workflow, the model goes looking for a runId never minted, and it reads
  // as "the orchestration broke" when the real problem is a typo it can fix
  // and re-send.
  //
  // 日本語
  // コンパイルできなかったスクリプトには実行（run）が存在しない。失敗したワークフローとして報告すると、
  // モデルは発行されてもいない runId を探しに行き、本当の問題は自分で直して再送できる誤字なのに
  // 「オーケストレーションが壊れた」と読んでしまう。
  // 【補足】例は TypeScript の型注釈（`: string`）を含むスクリプト。サンドボックスは素の JavaScript しか受け付けない。
  it('reports an uncompilable script as not launched, not as a failure', async () => {
    const result = await runTool(
      { script: "const x: string = 'a';\nawait agent(x);" },
      undefined,
      configWithRegistry().config,
    );

    expect(result.error?.type).toBe(ToolErrorType.INVALID_TOOL_PARAMS);
    const text = JSON.stringify(result.llmContent);
    expect(text).toContain('was not launched');
    expect(text).toContain('plain JavaScript');
    // No run happened, so there is no run id to hand back.
    // （日本語）実行は起きていないので、返すべき run ID も無い。
    expect(result.workflowRunId).toBeUndefined();
    expect(text).not.toContain('Workflow failed');
  });

  // The caps used to be stated in the description and again in `script`, and
  // raising one could leave the other advertising the old number. The tool
  // surface now has one model-visible copy (the detail lives in the skill):
  // the second must not grow back, and the one left must be the constant.
  //
  // 日本語
  // 上限値は以前、説明文と `script` パラメータの両方に書かれており、片方を上げるともう片方が古い数値を
  // 宣伝し続けることがあった。現在はツールの表示面でモデルに見える写しは 1 つだけ（詳細はスキルにある）:
  // 2 つ目が復活してはならず、残る 1 つは定数でなければならない。
  it('states each cap once, in the tool description only', () => {
    const tool = new WorkflowTool(fakeConfig());
    expect(tool.description).toContain(
      `up to ${DEFAULT_MAX_AGENTS_PER_RUN} agents total`,
    );
    expectText(
      paramDescription(tool, 'script'),
      // What `script` still owns: the source's shape, and where to go next.
      // （日本語）`script` がまだ受け持つもの: ソースの形と、次にどこを見るべきか。
      [
        'async IIFE',
        'Pass THUNKS to parallel(), not eager calls',
        'all of `Date`',
        WORKFLOW_AUTHORING_SKILL_NAME,
      ],
      [
        String(DEFAULT_MAX_AGENTS_PER_RUN),
        MAX_WORKFLOW_AGENTS_ENV,
        MAX_WORKFLOW_CONCURRENCY_ENV,
        // The per-option error strings a script checks for moved with the
        // options; the skill's test asserts they are there.
        //
        // 日本語
        // スクリプトが確認するオプションごとのエラー文字列はオプションと一緒に移動した。スキルのテストがそれらの存在を確認している。
        'subagent completed without calling StructuredOutput',
        'agent type',
        // Throw-to-null settlement (#11196): a resurrected "throws" claim
        // would contradict the description beside it.
        //
        // 日本語
        // throw から null への決着（#11196）: 「throw する」という記述が復活すると、隣の説明文と矛盾してしまう。
        'Unresolved names throw',
        "'remote' throws",
      ],
    );
  });

  // Every model-visible string is paid for on every turn, so each has a
  // budget. The headroom is a paragraph: one legitimate clause fits, pasted
  // option prose does not. The description's was raised from 4,500 when it
  // gained the size guideline paragraph (~290 chars), putting it at 4,502.
  //
  // 日本語
  // モデルに見える文字列はすべて毎ターン料金（トークン）がかかるので、それぞれに予算（文字数上限）がある。
  // 余裕は 1 段落分: 正当な一節なら収まるが、オプションの説明を貼り付けると収まらない。説明文の予算は、
  // サイズのガイドライン段落（約 290 文字）が加わったときに 4,500 から引き上げられ、そのとき 4,502 になった。
  it.each([
    ['the description', 4_800],
    ['script', 900],
    ['scriptPath', 950],
    ['name', 400],
    ['args', 250],
    ['resumeFromRunId', 850],
    ['run_in_background', 450],
  ])('keeps %s within its per-turn budget', (name, budget) => {
    const tool = new WorkflowTool(fakeConfig());
    const text =
      name === 'the description'
        ? tool.description
        : paramDescription(tool, name);
    expect(text.length).toBeLessThanOrEqual(budget);
  });

  // A name-only session swaps the authoring pointer for the lock section and
  // rewrites two parameter descriptions; it is paid for on every turn too.
  //
  // 日本語
  // 名前のみ（name-only）セッションでは、作成ガイドへのポインタがロック節に置き換わり、2 つのパラメータ説明が書き換わる。
  // これも毎ターン料金がかかる。
  // 【補足】name-only セッション: 保存済みワークフローを名前で呼ぶことだけを許し、任意スクリプトを禁止するモード。
  it('keeps the name-only surface within the same budgets', () => {
    const tool = new WorkflowTool({
      ...fakeConfig(),
      isWorkflowNameOnly: () => true,
    } as unknown as Config);
    expect(tool.description.length).toBeLessThanOrEqual(4_800);
    expect(paramDescription(tool, 'name').length).toBeLessThanOrEqual(400);
    expect(
      paramDescription(tool, 'resumeFromRunId').length,
    ).toBeLessThanOrEqual(850);
  });

  // The inline fallback carries the whole reference and grows with it, but
  // still needs a ceiling. Raised from 24,000 when the reference gained the
  // turn token budget (it stood at 23,973); then from 25,000 for the size
  // limits and guideline paragraph (25,759); from 26,500 for
  // `agent({tools})`, what the allowlist refuses and cannot promise (26,900);
  // from 27,500, reached exactly by the resume refusals, for how a run
  // interrupted by its process exiting is listed; from 28,000, nearly
  // reached, when the `schema` entry gained what is refused before dispatch
  // and what a failed structured result reports; from 28,500 for the dynamic
  // import() refusal and the per-call batch limit with its batching example
  // (29,211).
  //
  // 日本語
  // インラインのフォールバック（Skill ツールが無い場合に参照内容を説明文へ埋め込む形）は参照全体を含みその分大きくなるが、
  // それでも上限は必要。経緯: 参照にターンのトークン予算が加わったとき 24,000 から引き上げ（当時 23,973）、
  // サイズ上限とガイドライン段落で 25,000 から（25,759）、`agent({tools})` と許可リストが拒否するもの・約束できないもので
  // 26,500 から（26,900）、再開の拒否でちょうど到達した 27,500 から（プロセス終了で中断した実行の一覧表示のため）、
  // `schema` 項目にディスパッチ前に拒否されるものと構造化結果の失敗時の報告内容が加わってほぼ到達した 28,000 から、
  // 動的 import() の拒否と呼び出しごとのバッチ上限（バッチ例付き）で 28,500 から（29,211）引き上げられた。
  it('keeps the inline fallback description within its budget', () => {
    const tool = new WorkflowTool({
      ...fakeConfig(),
      getToolRegistry: () => ({
        getAllToolNames: () => [ToolNames.WORKFLOW],
        getTool: () => undefined,
      }),
    } as unknown as Config);

    expect(tool.authoringSurface).toBe('inline');
    expect(tool.description.length).toBeLessThanOrEqual(29_500);
  });

  // 【補足】build() 時点で弾く不正なパラメータ: script が無い・空、script と scriptPath の同時指定。
  it.each([
    ['rejects build() when script is missing', {}, /script/],
    ['rejects build() when script is empty string', { script: '' }, /script/],
    // ── P7b-A1: saved-workflow scriptPath path ──────────────────────────
    // （日本語）── P7b-A1: 保存済みワークフローの scriptPath 経路 ──
    [
      'rejects build() when both script and scriptPath are given',
      { script: 'return 1', scriptPath: '/x/y.js' },
      /exactly one/,
    ],
  ])('%s', (_title, params, error) => {
    const tool = new WorkflowTool(fakeConfig());
    expect(() => tool.build(params as never)).toThrow(error);
  });

  // 【補足】resumeFromRunId は wf_<16進> 形式のみ受け付ける。ファイルパスの組み立てに使われるため、
  // `../../etc/evil` のようなパストラバーサル（ディレクトリ外への脱出）を防ぐ。
  it('rejects build() when resumeFromRunId is not a wf_<hex> id (path-traversal guard)', () => {
    const tool = new WorkflowTool(fakeConfig());
    expect(() =>
      tool.build({ script: 'return 1', resumeFromRunId: '../../etc/evil' }),
    ).toThrow(/resumeFromRunId/);
    expect(() =>
      tool.build({
        script: 'return 1',
        resumeFromRunId: 'wf_1a2b3c4d5e6f7081',
      }),
    ).not.toThrow();
  });

  it('build() accepts a scriptPath without inline script', () => {
    const tool = new WorkflowTool(configWithStorage().config);
    const invocation = tool.build({ scriptPath: '/abs/deep-research.js' });
    expect(invocation.params.scriptPath).toBe('/abs/deep-research.js');
    // Description reflects the saved-workflow filename, not a char count.
    // （日本語）説明は文字数ではなく、保存済みワークフローのファイル名を反映する。
    expect(invocation.getDescription()).toContain('deep-research.js');
  });

  // 【補足】バックグラウンド実行（run_in_background: true）は、完了を通知する経路（completion channel = レジストリの
  // 完了コールバック）があるホストでのみ受け付ける。ヘッドレス・対話・ACP のいずれでも、コールバック未設定なら拒否し、
  // 設定後は受け付けることを確認する。通知先が無いと、バックグラウンドの結果が誰にも届かないため。
  it('takes background runs in any host with a completion channel', () => {
    const background = { script: 'return 1', run_in_background: true };
    const headless = configWithRegistry({ isInteractive: () => false });
    expect(() => new WorkflowTool(headless.config).build(background)).toThrow(
      /completion channel/i,
    );
    headless.registry.setCompletionCallback(vi.fn());
    expect(
      new WorkflowTool(headless.config).build(background).params,
    ).toMatchObject({ run_in_background: true });

    const { config, registry } = configWithRegistry({
      isInteractive: () => true,
    });
    expect(() => new WorkflowTool(config).build(background)).toThrow(
      /completion channel/i,
    );
    expect(() =>
      new WorkflowTool(config).buildSessionOwnedBackground({
        script: 'return 1',
      }),
    ).toThrow(/completion channel/i);

    const acpWithoutChannel = configWithRegistry(ACP);
    expect(() =>
      new WorkflowTool(acpWithoutChannel.config).build(background),
    ).toThrow(/completion channel/i);

    registry.setCompletionCallback(vi.fn());
    expect(new WorkflowTool(config).build(background).params).toMatchObject({
      run_in_background: true,
    });
  });

  // An ACP session turns its workflow controls off when workflows are
  // disabled (also by a settings reload mid-session), in bare mode, and in an
  // untrusted workspace; a background run there could not be seen or
  // stopped. Trust is the resolved decision, not the folder-trust feature
  // toggle, and a host that cannot answer one of these counts as off.
  //
  // 日本語
  // ACP セッションは、ワークフローが無効なとき（セッション途中の設定再読み込みによるものも含む）、bare モード、
  // 信頼されていないワークスペースでワークフローの操作を無効にする。そこでのバックグラウンド実行は見ることも止めることもできない。
  // 信頼は「フォルダ信頼機能のトグル」ではなく解決済みの判定結果で決まり、これらのいずれかに答えられないホストは「無効」とみなす。
  // 【補足】`it.each<[...]>` はジェネリクスで各行の型（タプル型）を明示している。
  it.each<[string, Record<string, unknown>, boolean]>([
    ['controls on', {}, true],
    ['workflows disabled', { isWorkflowsEnabled: () => false }, false],
    ['bare mode', { getBareMode: () => true }, false],
    ['untrusted workspace', { isTrustedFolder: () => false }, false],
    [
      'untrusted workspace, folder-trust toggle on',
      { getFolderTrust: () => true, isTrustedFolder: () => false },
      false,
    ],
    ['no workflows answer', { isWorkflowsEnabled: undefined }, false],
    ['no trust answer', { isTrustedFolder: undefined }, false],
  ])(
    'gates ACP background runs on the workflow controls: %s',
    (_label, extra, allowed) => {
      const { config, registry } = configWithRegistry({ ...ACP, ...extra });
      registry.setCompletionCallback(vi.fn());
      const build = () =>
        new WorkflowTool(config).build({
          script: 'return 1',
          run_in_background: true,
        });
      if (allowed) {
        expect(build().params.run_in_background).toBe(true);
      } else {
        expect(build).toThrow(/workflow controls are off/);
      }
    },
  );

  // 【補足】チャネル（QQ などのチャット連携）経由の呼び出しで、送信先がバックグラウンド結果を受け取れない場合
  // （backgroundWorkflowBlocked: true）は、フォアグラウンド実行のみ許可すること。
  // runWithInvocationContext() はコールバック実行中だけ「呼び出し元の文脈」を設定する（AsyncLocalStorage 相当）。
  // 文脈の外では同じツールでもバックグラウンド実行が受け付けられることも確認している。
  it('keeps workflows in the foreground when the Channel target cannot receive a background result', () => {
    const { config, registry } = configWithRegistry(ACP);
    registry.setCompletionCallback(vi.fn());
    const tool = new WorkflowTool(config);
    const origin = {
      channelName: 'qq',
      chatId: 'group',
      senderId: 'member',
      backgroundWorkflowBlocked: true as const,
    };
    runWithInvocationContext(
      undefined,
      () => {
        expect(() => tool.build({ script: 'return 1' })).not.toThrow();
        expect(() =>
          tool.build({ script: 'return 1', run_in_background: true }),
        ).toThrow(/channel target cannot receive background results/i);
      },
      origin,
    );
    expect(
      tool.build({ script: 'return 1', run_in_background: true }).params,
    ).toMatchObject({ run_in_background: true });
  });

  // A cron, notification or runtime goal turn of a Channel session has no
  // launch origin; a background result there would reach no chat.
  //
  // 日本語
  // チャネルセッションの cron・通知・実行時ゴールのターンには起動元（launch origin）が無く、
  // そこでのバックグラウンド結果はどのチャットにも届かない。
  it('keeps workflows in the foreground in a Channel turn with no launch origin', async () => {
    const { config, registry } = configWithRegistry({ ...ACP, ...QUIET });
    registry.setCompletionCallback(vi.fn());
    const tool = new WorkflowTool(config);
    const detached = tool.build({
      script: 'return 1',
      run_in_background: true,
    });
    runWithInvocationContext(
      undefined,
      () => {
        expect(() => tool.build({ script: 'return 1' })).not.toThrow();
        expect(() =>
          tool.build({ script: 'return 1', run_in_background: true }),
        ).toThrow(/no channel chat to report a background result to/i);
      },
      undefined,
      true,
    );
    await expect(
      runWithInvocationContext(
        undefined,
        () => detached.execute(live()),
        undefined,
        true,
      ),
    ).resolves.toMatchObject({
      error: {
        message: expect.stringContaining('no channel chat'),
        type: ToolErrorType.EXECUTION_DENIED,
      },
    });
    expect(registry.list()).toHaveLength(0);
  });

  // The tool runs inside the turn's invocation context, so the Channel
  // target is read again when the invocation executes, not only at build.
  //
  // 日本語
  // ツールはターンの呼び出し文脈（invocation context）の中で実行されるので、チャネルの送信先は build 時だけでなく
  // 呼び出しが execute されるときにも改めて読まれる。
  it('refuses at execute time a detached invocation for a Channel target that cannot receive it', async () => {
    const { config, registry } = configWithRegistry({ ...ACP, ...QUIET });
    registry.setCompletionCallback(vi.fn());
    const invocation = new WorkflowTool(config).build({
      script: 'return 1',
      run_in_background: true,
    });
    const blocked = {
      channelName: 'qq',
      chatId: 'group',
      senderId: 'member',
      backgroundWorkflowBlocked: true as const,
    };

    await expect(
      runWithInvocationContext(
        undefined,
        () => invocation.execute(live()),
        blocked,
      ),
    ).resolves.toMatchObject({
      error: {
        message: expect.stringContaining(
          'channel target cannot receive background results',
        ),
        type: ToolErrorType.EXECUTION_DENIED,
      },
    });
    expect(registry.list()).toHaveLength(0);
  });

  // 【補足】build 後・execute 前にワークフロー機能が無効化された場合（設定の再読み込みなど）、
  // execute 時に再チェックして EXECUTION_DENIED で拒否し、レジストリにも登録しないこと。
  it('rechecks the workflow controls before executing a detached invocation', async () => {
    let enabled = true;
    const { config, registry } = configWithRegistry({
      ...ACP,
      ...QUIET,
      isWorkflowsEnabled: () => enabled,
    });
    registry.setCompletionCallback(vi.fn());
    const invocation = new WorkflowTool(config).build({
      script: 'return 1',
      run_in_background: true,
    });

    enabled = false;
    await expect(invocation.execute(live())).resolves.toMatchObject({
      error: {
        message: expect.stringContaining('workflow controls are off'),
        type: ToolErrorType.EXECUTION_DENIED,
      },
    });
    expect(registry.list()).toHaveLength(0);
  });

  // An ACP session (Web Shell, IDE clients) is spawned on pipes, so it reads
  // as non-interactive; its session registers the completion channel that
  // turns a settled run into a notification turn.
  //
  // 日本語
  // ACP セッション（Web Shell、IDE クライアント）はパイプ上で起動されるため非対話（non-interactive）に見える。
  // そのセッションが完了チャネルを登録し、決着した実行を通知ターンに変換する。
  // 【補足】テストの流れ:
  // 1. dispatch を「解決されない Promise」にしてエージェントを実行中のまま止める
  // 2. execute は即座に「バックグラウンドで開始した」結果を返し、レジストリに running で登録される
  // 3. 起動したターンを abort しても実行は止まらない（バックグラウンド実行はターンから独立）
  // 4. dispatch を解決すると completed になり、完了コールバックがちょうど 1 回呼ばれる
  it('runs a model-requested background workflow in an ACP session and reports it once', async () => {
    const { config, registry } = configWithRegistry({ ...ACP, ...QUIET });
    const completion = vi.fn();
    registry.setCompletionCallback(completion);
    let resolveDispatch: ((value: string) => void) | undefined;
    const tool = new WorkflowTool(config, {
      dispatch: () =>
        new Promise<string>((resolve) => {
          resolveDispatch = resolve;
        }),
    });
    const turn = new AbortController();
    const invocation = tool.build({
      script: `phase('slow'); return { marker: 'ACP_BG', answer: await agent('work') };`,
      run_in_background: true,
    });
    // 【補足】setCallId は公開型には無いので、`as unknown as {...}` で一時的に型を付けて呼ぶ（ツール呼び出し ID の紐付け）。
    (
      invocation as unknown as { setCallId: (callId: string) => void }
    ).setCallId('acp-workflow-call');
    const execution = invocation.execute(turn.signal);

    await vi.waitFor(() => expect(resolveDispatch).toBeDefined());
    const result = await execution;
    const entry = registry.list()[0]!;
    expect(entry).toMatchObject({
      status: 'running',
      isBackgrounded: true,
      resumeInBackground: true,
      toolUseId: 'acp-workflow-call',
    });
    expect(result.workflowRunId).toBe(entry.runId);
    expect(texts(result).join('\n')).toContain(
      `Workflow started in background.\nRun ID: ${entry.runId}`,
    );

    // The turn that started it ends (or is stopped) without touching the run.
    // （日本語）実行を開始したターンが終了（または停止）しても、実行には手を触れない。
    turn.abort();
    await Promise.resolve();
    expect(registry.get(entry.runId)?.status).toBe('running');
    expect(completion).not.toHaveBeenCalled();

    resolveDispatch?.('done');
    await registry.getHandle(entry.runId)!.completion;
    expect(registry.get(entry.runId)?.status).toBe('completed');
    expect(completion).toHaveBeenCalledTimes(1);
    expect(completion.mock.calls[0][1]).toContain('<kind>workflow</kind>');
    expect(completion.mock.calls[0][1]).toContain('ACP_BG');
    expect(completion.mock.calls[0][2]).toMatchObject({
      runId: entry.runId,
      status: 'completed',
    });
  });

  // A retry of a saved workflow whose file is no longer readable falls back to
  // the run's inline source and passes no name (the ACP retry path). The
  // runner still resolves the name from the resumed run, so the notice says
  // to copy the saved workflow and must not also say "fix the script". A
  // foreground resume's trailer carries the same advice.
  //
  // 日本語
  // ファイルがもう読めなくなった保存済みワークフローを再試行すると、実行のインラインソースにフォールバックし、
  // 名前は渡さない（ACP の再試行経路）。それでもランナーは再開した実行から名前を解決するので、通知は
  // 「保存済みワークフローを写せ」と言い、同時に「スクリプトを直せ」とは言ってはならない。
  // フォアグラウンドでの再開の trailer も同じ助言を載せる。
  // 【補足】'hint:'（作成スキルを読めという案内）が出ないことを確認する。保存済みワークフローの利用者にスクリプト修正を促すのは不適切なため。
  it('keeps the authoring hint off a saved workflow resumed from its inline source', async () => {
    await withTempDirs(['workflow-session-hint-'], async ([runtimeDir]) => {
      const { config, registry } = configWithRegistry({
        ...fakeConfig(),
        storage: new Storage(path.join(runtimeDir, 'project'), runtimeDir),
        isInteractive: () => false,
        ...QUIET,
      });
      const completion = vi.fn();
      registry.setCompletionCallback(completion);
      const script = 'throw new Error("boom");';
      const tool = new WorkflowTool(config, { dispatch: unused });
      expect(tool.authoringSurface).toBe('pointer');
      const first = await tool
        .buildSessionOwnedBackground({ script }, 'review-and-fix')
        .execute(live());
      await vi.waitFor(() => expect(completion).toHaveBeenCalledTimes(1));
      const runId = first.workflowRunId;
      expect(runId).toMatch(/^wf_/);
      // The completion callback fires from fail()/complete() while the
      // runner's finally block still holds the run's handle; a resume that
      // lands before releaseHandle is refused with "has not exited yet".
      //
      // 日本語
      // 完了コールバックは fail()/complete() から発火するが、その時点ではまだランナーの finally ブロックが
      // 実行のハンドルを保持している。releaseHandle より前に届いた再開は「has not exited yet」で拒否される。
      // 【補足】そのため completion の Promise を待ってから再開している。
      await registry.getHandle(runId!)?.completion;

      await tool
        .buildSessionOwnedBackground({ script, resumeFromRunId: runId })
        .execute(live());
      await vi.waitFor(() => expect(completion).toHaveBeenCalledTimes(2));
      await registry.getHandle(runId!)?.completion;
      const retryText = completion.mock.calls[1][1] as string;
      expect(retryText).toContain(
        'This reads the saved /review-and-fix workflow',
      );
      expect(retryText).not.toContain('hint:');

      const foreground = await tool
        .build({ script, resumeFromRunId: runId })
        .execute(live());
      const trailer = texts(foreground).join('\n');
      expect(trailer).toContain('this reads the saved workflow');
      expect(trailer).not.toContain('hint:');
    });
  });

  // 【補足】buildSessionOwnedBackground()（ACP 側から呼ばれる、セッション所有のバックグラウンド実行）は、
  // 対話 TUI 以外でも開始でき、workflowName が記録され、最終的に completed になることを確認する。
  it('starts a session-owned background run outside the interactive TUI', async () => {
    await withTempDirs(['workflow-session-owned-'], async ([runtimeDir]) => {
      const { config, registry } = configWithRegistry({
        storage: new Storage(path.join(runtimeDir, 'project'), runtimeDir),
        isInteractive: () => false,
        ...QUIET,
      });
      registry.setCompletionCallback(vi.fn());
      const result = await new WorkflowTool(config, { dispatch: unused })
        .buildSessionOwnedBackground(
          { script: `phase('Inspect'); return { status: 'ready' };` },
          'review-and-fix',
        )
        .execute(live());

      expect(result.workflowRunId).toMatch(/^wf_[0-9a-f]+$/);
      const run = registry.get(result.workflowRunId!);
      expect(run?.isBackgrounded).toBe(true);
      expect(run?.workflowName).toBe('review-and-fix');
      await vi.waitFor(() =>
        expect(registry.get(result.workflowRunId!)?.status).toBe('completed'),
      );
      await registry.getHandle(result.workflowRunId!)?.completion;
    });
  });

  // 【補足】呼び出し元がすでに中断済みなら、バックグラウンド実行をレジストリに登録せず、dispatch も呼ばず、
  // 「開始前にキャンセルされた」結果を返すこと。
  it('does not register a background run when the caller is already aborted', async () => {
    const { config, registry } = configWithRegistry({
      isInteractive: () => true,
    });
    registry.setCompletionCallback(vi.fn());
    const dispatch = vi.fn(unused);
    const caller = new AbortController();
    caller.abort();

    const result = await runTool(
      { script: 'return 1', run_in_background: true },
      dispatch,
      config,
      caller.signal,
    );

    expect(result).toEqual(CANCELLED_BEFORE_START);
    expect(registry.list()).toHaveLength(0);
    expect(dispatch).not.toHaveBeenCalled();
  });

  /**
   * Resumes `wf_1234abcd` with the journal load stubbed to run `during` (a
   * cancel from one side or the other) mid-preflight.
   *
   * 日本語
   * `wf_1234abcd` を再開する。ジャーナルの読み込みをスタブ化し、事前準備（preflight）の途中で `during`
   * （どちらか一方の側からのキャンセル）を実行させる。
   * 【補足】WorkflowJournal.prototype.load を spyOn で差し替え、「ジャーナルを読み込んでいる最中にキャンセルが来た」
   * という競合状態を再現するヘルパー。最後に mockRestore() で元に戻す。
   */
  async function cancelDuringPreflight(
    during: (registry: WorkflowRunRegistry, caller: AbortController) => void,
    background: boolean,
  ) {
    const { config, registry } = configWithRegistry({
      storage: new Storage(path.join(os.tmpdir(), 'workflow-preflight-test')),
      isInteractive: () => true,
    });
    registry.setCompletionCallback(vi.fn());
    const caller = new AbortController();
    const dispatch = vi.fn(unused);
    const load = vi
      .spyOn(WorkflowJournal.prototype, 'load')
      .mockImplementation(async () => {
        during(registry, caller);
        return {
          kind: 'loaded' as const,
          replay: { results: new Map(), started: new Map(), failed: new Set() },
        };
      });
    try {
      const result = await runTool(
        {
          script: 'return 1',
          resumeFromRunId: 'wf_1234abcd',
          ...(background ? { run_in_background: true } : {}),
        },
        dispatch,
        config,
        caller.signal,
      );
      return { result, registry, caller, dispatch };
    } finally {
      load.mockRestore();
    }
  }

  // `sessionTaskCancel` on a run that is still loading aborts the run's own
  // controller via `cancelStarting`; the caller's signal stays live, so the
  // catch cannot recognise the outcome from `signal.aborted`.
  //
  // 日本語
  // 読み込み中の実行に対する `sessionTaskCancel` は、`cancelStarting` を通じて実行自身のコントローラを中断する。
  // 呼び出し元のシグナルは生きたままなので、catch 節は `signal.aborted` から結果を判別できない。
  it('reports a registry-side cancel during background preflight as cancelled, not failed', async () => {
    const { result, registry, caller, dispatch } = await cancelDuringPreflight(
      (r) => expect(r.cancelStarting('wf_1234abcd')).toBe(true),
      true,
    );
    expect(caller.signal.aborted).toBe(false);
    expect(result).toEqual(CANCELLED_BEFORE_START);
    expect(registry.list()).toHaveLength(0);
    expect(registry.isStarting('wf_1234abcd')).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();
  });

  // The foreground path is the default mode, and the same registry-side
  // sources reach it: `sessionTaskCancel` fires `cancelStarting` on a resume
  // whose terminal entry was evicted, and `abortAll` on session dispose.
  // Registering anyway let the settlement classifier (blind to the run's own
  // controller) settle this dispatch-free run `completed`.
  //
  // 日本語
  // フォアグラウンド経路は既定のモードであり、同じレジストリ側の発生源がここにも届く: 終端エントリが追い出された
  // 再開に対して `sessionTaskCancel` が `cancelStarting` を発火させ、セッション破棄時には `abortAll` が発火する。
  // それでも登録してしまうと、決着の分類器（実行自身のコントローラを見ていない）が、ディスパッチの無いこの実行を
  // `completed` として決着させていた。
  it('reports a registry-side cancel during foreground preflight as cancelled, not failed', async () => {
    const { result, registry, caller, dispatch } = await cancelDuringPreflight(
      (r) => expect(r.cancelStarting('wf_1234abcd')).toBe(true),
      false,
    );
    expect(caller.signal.aborted).toBe(false);
    expect(result).toEqual(CANCELLED_BEFORE_START);
    expect(registry.list()).toHaveLength(0);
    expect(registry.isStarting('wf_1234abcd')).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();
  });

  // 【補足】呼び出し元（caller）側のキャンセルが preflight 中に来た場合も、登録せず開始前キャンセルとして返すこと。
  it('does not register when cancellation arrives during background preflight', async () => {
    const { result, registry, dispatch } = await cancelDuringPreflight(
      (_registry, caller) => caller.abort(),
      true,
    );
    expect(result).toEqual(CANCELLED_BEFORE_START);
    expect(registry.list()).toHaveLength(0);
    expect(dispatch).not.toHaveBeenCalled();
  });

  // 【補足】バックグラウンド実行は「実行中のハンドル（runId・状態）」を即座に返し、その後の進捗で
  // updateOutput（ツールカードの途中経過更新）を呼ばないこと。ツール呼び出しは既に完了扱いなので、
  // 後から更新すると UI の表示が乱れるため。
  it('run_in_background=true returns a live handle without late tool updates', async () => {
    const { config, registry } = configWithRegistry({
      isInteractive: () => true,
      ...QUIET,
    });
    registry.setCompletionCallback(vi.fn());
    let resolveDispatch: ((value: string) => void) | undefined;
    const tool = new WorkflowTool(config, {
      dispatch: () =>
        new Promise<string>((resolve) => {
          resolveDispatch = resolve;
        }),
    });
    const updateOutput = vi.fn();
    const invocation = tool.build({
      script: `phase('slow'); return await agent('work');`,
      run_in_background: true,
    });
    (
      invocation as unknown as { setCallId: (callId: string) => void }
    ).setCallId('workflow-tool-call');
    const execution = invocation.execute(live(), updateOutput);

    await vi.waitFor(() => expect(resolveDispatch).toBeDefined());
    const result = await execution;
    const entry = registry.list()[0]!;
    expect(entry.status).toBe('running');
    expect(entry.isBackgrounded).toBe(true);
    expect(entry.toolUseId).toBe('workflow-tool-call');
    expect(result.workflowRunId).toBe(entry.runId);
    expect(result.llmContent).toEqual([
      {
        text:
          `Workflow started in background.\nRun ID: ${entry.runId}\n` +
          `Status: running\nYou will be notified when it settles. ` +
          `Use /workflows ${entry.runId} for the live phase tree.`,
      },
    ]);
    expect(result.returnDisplay).toBe(
      `Workflow ${entry.runId} started in the background (status: running). Use Background Tasks to observe, cooperatively pause/resume, or stop it.`,
    );
    expect(updateOutput).not.toHaveBeenCalled();

    resolveDispatch?.('done');
    await registry.getHandle(entry.runId)!.completion;
    expect(registry.get(entry.runId)?.status).toBe('completed');
    expect(updateOutput).not.toHaveBeenCalled();
  });

  // 【補足】クライアント（UI）から開始されたワークフロー（setCompletionNotificationEnabled(true)）は、
  // フォアグラウンドのまま実行され、ツールカードで進捗を見せ、完了時に完了コールバックで 1 回通知されること。
  it('keeps a client-started workflow in the foreground and reports its completion', async () => {
    const registry = new WorkflowRunRegistry();
    const completion = vi.fn();
    registry.setCompletionCallback(completion);
    const config = {
      isInteractive: () => true,
      getWorkflowRunRegistry: () => registry,
      getSkipWorkflowUsageWarning: () => true,
    } as unknown as Config;
    let resolveDispatch: ((value: string) => void) | undefined;
    const tool = new WorkflowTool(config, {
      dispatch: () =>
        new Promise<string>((resolve) => {
          resolveDispatch = resolve;
        }),
    });
    const invocation = tool.build({
      script: `phase('audit'); return { result: await agent('check fr') };`,
    });
    (
      invocation as unknown as {
        setCompletionNotificationEnabled: (enabled: boolean) => void;
      }
    ).setCompletionNotificationEnabled(true);
    const updateOutput = vi.fn();
    let settled = false;
    const execution = invocation
      .execute(new AbortController().signal, updateOutput)
      .then((value) => {
        settled = true;
        return value;
      });
    await vi.waitFor(() => expect(resolveDispatch).toBeDefined());
    expect(settled).toBe(false);
    expect(registry.list()[0].isBackgrounded).toBe(false);
    expect(
      updateOutput.mock.calls.some(([text]) =>
        text.includes('watch progress in this tool card.'),
      ),
    ).toBe(true);
    expect(completion).not.toHaveBeenCalled();
    resolveDispatch?.('French checked');
    const result = await execution;
    expect(JSON.stringify(result.llmContent)).toContain('French checked');
    expect(completion).toHaveBeenCalledOnce();
    expect(completion.mock.calls[0][0]).toContain('French checked');
    expect(completion.mock.calls[0][1]).toContain('French checked');
  });

  // 【補足】フォアグラウンド実行中に、呼び出し元の中断（caller）または /workflows ダイアログからのキャンセル（dialog）が
  // 起きた場合、最後の進捗表示が "running" のまま残らず "cancelled" に置き換わること、完了通知は出ないことを確認する。
  it.each(['caller', 'dialog'])(
    'replaces running progress with cancelled state after %s cancellation',
    async (source) => {
      const { config, registry } = configWithRegistry();
      config.isInteractive = () => true;
      const completion = vi.fn();
      registry.setCompletionCallback(completion);
      let rejectDispatch: ((error: Error) => void) | undefined;
      const invocation = new WorkflowTool(config, {
        dispatch: () =>
          new Promise<string>((_resolve, reject) => {
            rejectDispatch = reject;
          }),
      }).build({ script: "phase('audit'); return await agent('held agent');" });
      (
        invocation as unknown as {
          setCompletionNotificationEnabled: (enabled: boolean) => void;
        }
      ).setCompletionNotificationEnabled(true);
      const caller = new AbortController();
      const updateOutput = vi.fn();
      const execution = invocation.execute(caller.signal, updateOutput);
      await vi.waitFor(() => expect(rejectDispatch).toBeDefined());
      const runId = registry.list()[0].runId;
      expect(updateOutput.mock.lastCall?.[0]).toContain('"status": "running"');
      expect(updateOutput.mock.lastCall?.[0]).toContain(
        `Workflow ${runId}: watch progress in this tool card.`,
      );

      if (source === 'caller') caller.abort();
      else registry.cancel(runId, Date.now());
      rejectDispatch?.(new Error('Request was aborted'));
      await execution;

      const lastDisplay = updateOutput.mock.lastCall?.[0];
      expect(lastDisplay).toContain(runId);
      expect(lastDisplay).toContain('"status": "cancelled"');
      expect(lastDisplay).not.toContain('"status": "running"');
      expect(lastDisplay).not.toContain('watch progress');
      expect(registry.get(runId)?.dispatches[0].status).toBe('cancelled');
      expect(completion).not.toHaveBeenCalled();
    },
  );

  // 【補足】TUI 以外（ヘッドレス、または ACP）では、完了通知を有効にしても完了コールバックの経路は変えない
  // （結果はツール結果として返るだけ）ことを確認する。`%j` はパラメータを JSON で表示する書式。
  it.each([
    { interactive: false, acp: false },
    { interactive: true, acp: true },
  ])(
    'keeps completion routing unchanged outside the TUI: %j',
    async ({ interactive, acp }) => {
      const registry = new WorkflowRunRegistry();
      const completion = vi.fn();
      registry.setCompletionCallback(completion);
      const config = {
        isInteractive: () => interactive,
        getExperimentalZedIntegration: () => acp,
        getWorkflowRunRegistry: () => registry,
        getSkipWorkflowUsageWarning: () => true,
      } as unknown as Config;
      const invocation = new WorkflowTool(config).build({
        script: 'return 42;',
      });
      (
        invocation as unknown as {
          setCompletionNotificationEnabled: (enabled: boolean) => void;
        }
      ).setCompletionNotificationEnabled(true);
      const result = await invocation.execute(new AbortController().signal);
      expect(JSON.stringify(result.llmContent)).toContain('42');
      expect(completion).not.toHaveBeenCalled();
    },
  );

  // 【補足】run_in_background: false を明示した場合と未指定の場合で、ツール結果がバイト単位で同一であること（後方互換）。
  it('run_in_background=false preserves the foreground ToolResult byte-for-byte', async () => {
    const run = (runInBackground: false | undefined) =>
      runTool(
        {
          script: `phase('one'); return { answer: 42 };`,
          resumeFromRunId: 'wf_1234abcd',
          ...(runInBackground === undefined
            ? {}
            : { run_in_background: runInBackground }),
        },
        unused,
        configWithRegistry(QUIET).config,
      );

    await expect(run(false)).resolves.toEqual(await run(undefined));
  });

  // A headless run (`qwen --prompt`, CI, cron) has no TUI, no approval bridge
  // and a closed stdin. `getDefaultPermission()` is 'ask', which the
  // scheduler resolves against the approval mode, but nothing INSIDE the tool
  // or runner may reach for interactivity, or the foreground call hangs on a
  // prompt no one can answer. The background half is refused explicitly (see
  // the interactive-TUI guard above).
  //
  // 日本語
  // ヘッドレス実行（`qwen --prompt`、CI、cron）には TUI も承認ブリッジも無く、stdin も閉じている。
  // `getDefaultPermission()` は 'ask' で、スケジューラは承認モードに照らしてそれを解決するが、ツールやランナーの
  // 「内部」は対話機能に頼ってはならない。さもないと、誰も答えられないプロンプトでフォアグラウンド呼び出しが固まる。
  // バックグラウンド側は明示的に拒否される（上の対話 TUI ガードを参照）。
  it('foreground execute() completes with no interactive session or completion channel', async () => {
    const { config, registry } = configWithRegistry({
      isInteractive: () => false,
      ...QUIET,
    });
    expect(registry.hasCompletionCallback()).toBe(false);

    const result = await runTool(
      { script: `return await agent('what is it');` },
      async (prompt) => `answered:${prompt}`,
      config,
    );

    expect(result.error).toBeUndefined();
    expect(JSON.stringify(result.llmContent)).toContain('answered:what is it');
  });

  it('execute() loads a saved-workflow scriptPath and records its provenance', async () => {
    await withTempDirs(['wf-tool-', 'wf-tool-rt-'], async ([proj, rt]) => {
      const storage = new Storage(proj, rt);
      const { config, registry } = configWithRegistry({ storage });
      // The scriptPath MUST live under a saved-workflow dir (the resolver
      // refuses paths outside it — the #2 path-traversal / symlink guard).
      //
      // 日本語
      // scriptPath は保存済みワークフローのディレクトリ配下になければならない（リゾルバはその外のパスを拒否する —
      // #2 のパストラバーサル／シンボリックリンク対策）。
      const scriptPath = await writeSaved(
        storage,
        'greet.js',
        'return await agent("hi");',
      );
      const result = await runTool({ scriptPath }, tagged, config);
      expect(result.error).toBeUndefined();
      expect(JSON.stringify(result.llmContent)).toContain('T:hi');
      // The registry entry carries the resolved absolute path (run provenance
      // for the snapshot writer).
      //
      // 日本語
      // レジストリのエントリは解決済みの絶対パスを持つ（スナップショット書き込み側のための実行の出所情報）。
      const entries = registry.list();
      expect(entries).toHaveLength(1);
      expect(entries[0].scriptPath).toBe(scriptPath);
      expect(entries[0].workflowName).toBe('greet');
    });
  });

  // 【補足】build() の戻り値（Invocation）がスクリプトを保持し、説明（getDescription）に workflow を含むこと。
  it('build() returns an invocation that exposes the script as description', () => {
    const invocation = new WorkflowTool(fakeConfig()).build({
      script: 'return 1',
    });
    expect(invocation.params.script).toBe('return 1');
    expect(invocation.getDescription()).toContain('workflow');
  });

  // 【補足】Workflow ツールの既定権限は常に 'ask'（任意コードとサブエージェントを動かすため、必ずユーザー確認）。
  it('getDefaultPermission returns "ask"', async () => {
    const tool = new WorkflowTool(fakeConfig());
    const invocation = tool.build({ script: 'return 1' });
    expect(await invocation.getDefaultPermission()).toBe('ask');
  });

  // 【補足】execute() の基本経路: スクリプトを WorkflowOrchestrator で実行し、注入した dispatch（tagged）の結果が
  // ツール結果に入ること。phase() はフェーズ（進捗表示の区切り）を宣言する組み込み関数。
  it('execute() runs the script via WorkflowOrchestrator with injected dispatch and returns a ToolResult', async () => {
    const result = await runTool(
      {
        script: `phase("plan");
               const r = await agent("write hello", { label: "h1" });
               return r;`,
      },
      tagged,
    );
    expect(result.error).toBeUndefined();
    expect(JSON.stringify(result.llmContent)).toContain('T:write hello');
    // FIX-7: llmContent holds just the result, not the full JSON wrapper, so
    // a plain-string result carries no runId there; returnDisplay does.
    //
    // 日本語
    // FIX-7: llmContent は JSON のラッパー全体ではなく結果だけを持つので、文字列の結果ではそこに runId は含まれない。
    // runId は returnDisplay（UI 表示）側にある。
    expect(JSON.stringify(result.returnDisplay)).toMatch(/wf_[0-9a-f]{16}/);
  });

  // End to end, checking the unwrapped return value (first llmContent part):
  // - parallel() (P2, PR #4732): WorkflowTool → orchestrator counter +
  //   limiter + parallelImpl → sandbox in-realm revival → safeStringifyResult.
  // - agent({schema}) (P3): dispatch's structured payload is revived per call
  //   into the vm realm, read there, and stringified for the LLM; a
  //   regression in any layer of that chain surfaces here.
  // - pipeline() (PR #4947 R2 T8, qwen-code-ci-bot): its vm wrapper spreads
  //   the variadic stages (`callPipeline.apply(null, arguments)`,
  //   `[items].concat(stages)` in workflow-sandbox.ts), a vm-to-host
  //   forwarding path parallel's single-argument call never takes.
  //
  // 日本語
  // 端から端まで（end to end）、ラップを外した戻り値（llmContent の最初の Part）を確認する:
  // - parallel()（P2, PR #4732）: WorkflowTool → オーケストレータのカウンタ＋リミッタ＋parallelImpl →
  //   サンドボックス内での realm 内復元（revival）→ safeStringifyResult。
  // - agent({schema})（P3）: dispatch の構造化ペイロードは呼び出しごとに vm の realm へ復元され、そこで読まれ、
  //   LLM 向けに文字列化される。その連鎖のどの層の退行もここで表面化する。
  // - pipeline()（PR #4947 R2 T8、qwen-code-ci-bot）: その vm ラッパーは可変長のステージを展開する
  //   （workflow-sandbox.ts の `callPipeline.apply(null, arguments)`、`[items].concat(stages)`）。
  //   これは parallel の単一引数呼び出しでは通らない、vm からホストへの転送経路。
  // 【補足】realm: vm サンドボックス内とホスト側では Object や Array のコンストラクタが別物になる。
  // ホストで作った値をサンドボックス内で普通に扱えるよう「復元（revive）」する必要がある。
  it.each([
    [
      'execute() runs parallel() end-to-end and returns the revived array',
      `return await parallel([() => agent("a"), () => agent("b")]);`,
      tagged,
      ['T:a', 'T:b'],
    ],
    [
      'execute() runs agent({schema}) end-to-end and returns the revived object',
      'const r = await agent("hello", { schema: { type: "object", properties: { extracted: { type: "string" } } } }); return r;',
      (async (prompt, opts) =>
        opts.schema !== undefined
          ? { extracted: prompt.toUpperCase(), confidence: 0.9 }
          : prompt) as Dispatch,
      { extracted: 'HELLO', confidence: 0.9 },
    ],
    [
      'execute() runs pipeline() end-to-end and returns the revived array',
      `return await pipeline([1, 2], (x) => x * 10, (x) => x + 1);`,
      unused,
      [11, 21],
    ],
  ])('%s', async (_title, script, dispatch, expected) => {
    const result = await runTool({ script }, dispatch);
    expect(result.error).toBeUndefined();
    expect(JSON.parse(texts(result)[0])).toEqual(expected);
  });

  // 【補足】スクリプトが返した Error / Map / Set（vm 内の値）が、UI カード（returnDisplay の JSON）と
  // モデル向け結果の両方で、文字列や配列に変換されて失われずに残ることを確認する（素の JSON.stringify だと {} になる）。
  it('execute() preserves returned VM Errors and collections in the card and model result', async () => {
    const tool = new WorkflowTool(fakeConfig());
    const invocation = tool.build({
      script: `return {
        error: new Error('disk full'),
        failed: new Map([['agent-1', new Error('rate limited')]]),
        errors: new Set(['agent-2: timeout'])
      };`,
    });
    const result = await invocation.execute(new AbortController().signal);
    expect(result.error).toBeUndefined();
    const expected = {
      error: 'Error: disk full',
      failed: [['agent-1', 'Error: rate limited']],
      errors: ['agent-2: timeout'],
    };
    const llmText = (result.llmContent as Array<{ text: string }>)[0].text;
    expect(JSON.parse(llmText)).toEqual(expected);
    const displayJson = String(result.returnDisplay).match(
      /```json\n([\s\S]*?)\n```/,
    )![1];
    expect(JSON.parse(displayJson).result).toEqual(expected);
  });

  // TST-C3: execute() should return an error result (not throw) when the script throws.
  // （日本語）TST-C3: スクリプトが throw したとき、execute() は（例外を投げずに）エラー結果を返すべき。
  it('execute() returns an error result when the script throws', async () => {
    const result = await runTool(
      { script: 'throw new Error("scripted failure")' },
      unused,
    );
    expect(result.error).toBeDefined();
    expect(result.error!.message).toContain('scripted failure');
    expect(JSON.stringify(result.llmContent)).toContain('Workflow failed');
    expect(String(result.returnDisplay)).toMatch(
      /"runId"\s*:\s*"wf_[0-9a-f]+"/,
    );
    // T4 (PR #4732 R1): the machine-readable type, so dropping it is caught.
    // （日本語）T4（PR #4732 R1）: 機械可読な種別。これを落としたら検出できるように確認する。
    expect(result.error!.type).toBe('execution_failed');
  });

  // One script each, read through returnDisplay:
  // - T19 (PR #4732 R1): phases / logs from before a failure must be shown,
  //   or the failure cannot be debugged.
  // - T30 (PR #4732 R3), drift of the R1 T12/T18 fix: the display payload
  //   (runId + phases + logs + result) was one JSON.stringify, so one bad
  //   `result` collapsed it all to "(display payload not
  //   JSON-serializable)". safeStringifyDisplayPayload now degrades per field.
  // - P4: declared meta is shown (for the user and a future /workflows
  //   listing), also when the body throws after meta parsed
  //   (WorkflowExecutionError.meta, surfaced by the catch).
  //
  // 日本語
  // スクリプトを 1 つずつ、returnDisplay を通して確認する:
  // - T19（PR #4732 R1）: 失敗前のフェーズ／ログは表示しなければならない。さもないと失敗をデバッグできない。
  // - T30（PR #4732 R3）、R1 の T12/T18 修正の後退: 表示ペイロード（runId + phases + logs + result）は 1 回の
  //   JSON.stringify だったので、`result` が 1 つ不正なだけで全体が「(display payload not JSON-serializable)」に潰れていた。
  //   現在の safeStringifyDisplayPayload はフィールド単位で劣化させる。
  // - P4: 宣言された meta を（ユーザーと将来の /workflows 一覧のために）表示する。meta の解析後に本体が throw した
  //   場合も同様（WorkflowExecutionError.meta を catch で取り出して表示）。
  // 【補足】各行は [テスト名, スクリプト, 失敗するか(true/false/undefined=問わない), 含むべき文字列, 含まないべき文字列]。
  it.each([
    [
      'execute() includes phases + logs in returnDisplay when script fails',
      `
        phase("plan");
        log("computing");
        phase("execute");
        log("about to fail");
        throw new Error("boom");
      `,
      true,
      [
        'Workflow failed: boom',
        'plan',
        'execute',
        'computing',
        'about to fail',
      ],
      [],
    ],
    [
      'execute() preserves runId/phases/logs in returnDisplay when result is non-JSON-serializable',
      'phase("compute"); const a = {}; a.self = a; return a;',
      false,
      [/wf_[0-9a-f]{16}/, 'compute', 'non-JSON-serializable'],
      ['display payload not JSON-serializable'],
    ],
    [
      'execute() surfaces meta in returnDisplay when the script declares it',
      `export const meta = { name: 'demo', description: 'demo workflow', phases: [{ title: 'plan' }] }
               return 1;`,
      false,
      ['"meta"', 'demo workflow', '"phases"'],
      [],
    ],
    [
      'execute() omits meta key from returnDisplay when the script has no declaration',
      'return 1;',
      undefined,
      [],
      ['"meta"'],
    ],
    [
      'execute() includes meta in failure returnDisplay when body throws',
      `export const meta = { name: 'fails', description: 'will throw' }
               throw new Error("body boom")`,
      true,
      ['Workflow failed', '"fails"', 'will throw'],
      [],
    ],
  ])('%s', async (_title, script, failed, has, lacks) => {
    const result = await runTool({ script }, unused);
    if (failed === true) expect(result.error).toBeDefined();
    if (failed === false) expect(result.error).toBeUndefined();
    expectText(String(result.returnDisplay), has, lacks);
  });

  // T12 / T18 (PR #4732 R1): a script that returns a BigInt or a circular
  // value must not be reported as a workflow failure — the script ran fine,
  // only the post-processing JSON.stringify hit a limitation.
  // FIX-C9 (TST-M2): a script without an explicit `return` resolves to
  // undefined, surfaced as a clear placeholder, not the string "undefined".
  // FIX-G (Round 4 test Minor): args thread through WorkflowTool.build() →
  // orchestrator.run() → sandbox; dropping them (e.g. forgetting
  // `args: this.params.args` in orchestrator.run) would go uncaught.
  //
  // 日本語
  // T12 / T18（PR #4732 R1）: BigInt や循環参照の値を返すスクリプトをワークフローの失敗として報告してはならない —
  // スクリプトは正常に動いており、後処理の JSON.stringify が制約に当たっただけ。
  // FIX-C9（TST-M2）: 明示的な `return` の無いスクリプトは undefined に解決され、文字列 "undefined" ではなく
  // 分かりやすいプレースホルダとして表示される。
  // FIX-G（Round 4 テストの Minor 指摘）: args は WorkflowTool.build() → orchestrator.run() → サンドボックスへ通される。
  // それを落としても（例: orchestrator.run で `args: this.params.args` を書き忘れる）検出できないままになっていた。
  it.each([
    [
      'execute() degrades gracefully on BigInt return values (success, not failure)',
      { script: 'return 1n + 2n;' },
      /non-JSON-serializable value of type bigint/,
    ],
    [
      'execute() degrades gracefully on circular return values',
      { script: 'const a = {}; a.self = a; return a;' },
      /non-JSON-serializable value of type object/,
    ],
    [
      'execute() threads params.args through to the sandbox args global',
      { script: 'return args.who', args: { who: 'world' } },
      'world',
    ],
    [
      'execute() handles scripts that return undefined (no explicit return)',
      { script: 'phase("noop"); /* no return */' },
      '(workflow returned no value)',
    ],
  ])('%s', async (_title, params, expected) => {
    const result = await runTool(params, unused);
    expect(result.error).toBeUndefined();
    const llmText = texts(result)[0];
    if (typeof expected === 'string') expect(llmText).toBe(expected);
    else expect(llmText).toMatch(expected);
  });

  // 【補足】結果をシリアライズできない各種スクリプト（循環参照、Error と BigInt の混在、BigInt 入りの Map）でも、
  // 表示に runId・フェーズ・ログ・結果のプレースホルダが残ること。
  it.each([
    'const a = {}; a.self = a; return a;',
    'return { error: new Error("disk full"), count: 1n };',
    'return new Map([["agent-1", 1n]]);',
  ])(
    'execute() preserves runId/phases/logs when result cannot be serialized: %s',
    async (script) => {
      const tool = new WorkflowTool(fakeConfig(), {
        dispatch: async () => 'unused',
      });
      const invocation = tool.build({
        script: `phase("compute"); log("before result"); ${script}`,
      });
      const result = await invocation.execute(new AbortController().signal);
      expect(result.error).toBeUndefined();
      const display = String(result.returnDisplay);
      // runId, the phase, and a result placeholder must all survive.
      // （日本語）runId、フェーズ、結果のプレースホルダがすべて残らなければならない。
      expect(display).toMatch(/wf_[0-9a-f]{16}/);
      expect(display).toContain('compute');
      expect(display).toContain('before result');
      expect(display).toContain('non-JSON-serializable');
      // The atomic-failure fallback must NOT appear — that would mean the
      // whole display payload had thrown.
      //
      // 日本語
      // 全体失敗時のフォールバック表示が出てはならない — それが出るということは、表示ペイロード全体が throw したことを意味する。
      expect(display).not.toContain('display payload not JSON-serializable');
    },
  );

  // TST-C3: llmContent must be the unwrapped script return value (FIX-7).
  // （日本語）TST-C3: llmContent はラップを外したスクリプトの戻り値でなければならない（FIX-7）。
  it('execute() strips the JSON wrapper from llmContent (script return is verbatim)', async () => {
    const result = await runTool(
      { script: 'return { kind: "report", body: "hello" };' },
      unused,
    );
    const parts = texts(result);
    // The first part is the JSON of the script's return value alone, NOT a
    // wrapper with {runId, result, phases, logs}.
    //
    // 日本語
    // 最初の Part はスクリプトの戻り値だけの JSON であり、{runId, result, phases, logs} を持つラッパーではない。
    expect(JSON.parse(parts[0])).toEqual({ kind: 'report', body: 'hello' });
    // The run handle is a SECOND part, so the first still parses as what the
    // script returned. (The scheduler joins the two with a newline; see the
    // convertToFunctionResponse tests below.)
    //
    // 日本語
    // 実行ハンドルは「2 番目の」Part なので、1 番目は引き続きスクリプトの戻り値としてパースできる。
    // （スケジューラは 2 つを改行で連結する。下の convertToFunctionResponse のテストを参照。）
    expect(parts).toHaveLength(2);
    expect(parts[1]).toMatch(
      /^--- workflow run ---\nrunId: wf_[0-9a-f]+\ntokens: 0 spent \(no cap\)$/,
    );
  });

  // P4a adversarial review (MEDIUM): a return value shaped like a
  // WorkflowMeta declaration (`{ name, description, phases }`) must not
  // clobber the top-level `meta` key in the safeStringifyDisplayPayload
  // spread; both appear distinctly so the declared meta stays visible.
  //
  // 日本語
  // P4a の敵対的レビュー（MEDIUM）: WorkflowMeta 宣言のような形（`{ name, description, phases }`）の戻り値が、
  // safeStringifyDisplayPayload のスプレッドでトップレベルの `meta` キーを上書きしてはならない。
  // 両方を別々に表示し、宣言された meta が見えるままにする。
  it('execute() display surfaces meta + meta-shaped result distinctly', async () => {
    const result = await runTool(
      {
        script: `
        export const meta = { name: 'declared', description: 'the declared meta' }
        return { name: 'returned', description: 'looks like meta but is the script result', phases: [{ title: 'X' }] }
      `,
      },
      unused,
    );
    expect(result.error).toBeUndefined();
    const display = result.returnDisplay as string;
    const jsonText = display.replace(/^```json\n/, '').replace(/\n```$/, '');
    const parsed = JSON.parse(jsonText) as {
      meta: { name: string; description: string };
      result: { name: string; description: string; phases: object[] };
    };
    expect(parsed.meta).toEqual({
      name: 'declared',
      description: 'the declared meta',
    });
    expect(parsed.result).toEqual({
      name: 'returned',
      description: 'looks like meta but is the script result',
      phases: [{ title: 'X' }],
    });
    // Defensive: a merge could still satisfy a single-side toEqual on a
    // shared object, so both literals must render at separate offsets.
    //
    // 日本語
    // 防御的な確認: 共有オブジェクトにマージされた場合でも片側だけの toEqual は通りうるので、
    // 両方のリテラルが別々の位置に描画されていることを確認する。
    expect(display.indexOf('"declared"')).toBeGreaterThan(-1);
    expect(display.indexOf('"returned"')).toBeGreaterThan(-1);
    expect(display.indexOf('"declared"')).not.toBe(
      display.indexOf('"returned"'),
    );
  });

  // P4b Round 5 (wenshao): the registry seam (register on execute() start,
  // emitter wires live state, complete on success, fail on a caught
  // exception, cancel on signal.aborted) was unexercised with fakeConfig():
  // optional chaining resolved every call site to undefined. These three pin
  // the contract against a real WorkflowRunRegistry.
  //
  // 日本語
  // P4b Round 5（wenshao）: レジストリとの接合部（execute() 開始時に登録、エミッタが実行中の状態を配線、成功で complete、
  // 捕捉した例外で fail、signal.aborted で cancel）は fakeConfig() では実行されていなかった:
  // オプショナルチェーンがすべての呼び出し箇所を undefined にしていたため。以下の 3 つは本物の WorkflowRunRegistry に対して契約を固定する。

  it('execute() success path registers the run + mirrors meta/phases/result + transitions to completed', async () => {
    const { config, registry } = configWithRegistry();
    const result = await runTool(
      {
        script: `
        export const meta = { name: 'demo', description: 'desc' }
        phase('Plan')
        phase('Build')
        const a = await agent('q1')
        return { a }
      `,
      },
      async () => 'mock-answer',
      config,
    );
    expect(result.error).toBeUndefined();

    const entries = registry.list();
    expect(entries).toHaveLength(1);
    const entry = entries[0]!;
    expect(entry.status).toBe('completed');
    expect(entry.runId).toMatch(/^wf_[a-f0-9]{16}$/);
    // The tool fast-tracks meta.name → entry.description when the
    // synthesized default (runId) was used at register time.
    //
    // 日本語
    // 登録時に合成された既定値（runId）が説明に使われていた場合、ツールは meta.name を entry.description に先回りで反映する。
    expect(entry.description).toBe('demo');
    expect(entry.meta).toEqual({ name: 'demo', description: 'desc' });
    expect(entry.phases).toEqual(['Plan', 'Build']);
    expect(entry.currentPhase).toBe('Build');
    expect(entry.agentsDispatched).toBe(1);
    expect(entry.agentsCompleted).toBe(1);
    expect(entry.result).toEqual({ a: 'mock-answer' });
    expect(entry.error).toBeUndefined();
    expect(entry.endTime).toBeDefined();
  });

  // 【補足】失敗経路: レジストリのエントリが failed になり、エラーメッセージとそれまでのフェーズが記録されること。
  it('execute() failure path records the error message + transitions to failed', async () => {
    const { config, registry } = configWithRegistry();
    const result = await runTool(
      {
        script: `
        phase('Plan')
        throw new Error('intentional script body failure')
      `,
      },
      unused,
      config,
    );
    expect(result.error).toBeDefined();

    const entries = registry.list();
    expect(entries).toHaveLength(1);
    const entry = entries[0]!;
    expect(entry.status).toBe('failed');
    expect(entry.error).toMatch(/intentional script body failure/);
    expect(entry.phases).toEqual(['Plan']);
    expect(entry.endTime).toBeDefined();
  });

  it('execute() pre-aborted signal transitions the entry to cancelled (not failed)', async () => {
    const { config, registry } = configWithRegistry();
    // Pre-abort so dispatch sees the cancellation immediately. The catch
    // arm distinguishes user-intent (signal.aborted) from script bugs.
    //
    // 日本語
    // 事前に中断しておき、dispatch がすぐにキャンセルを見るようにする。catch 節はユーザーの意図（signal.aborted）と
    // スクリプトのバグを区別する。
    const aborter = new AbortController();
    aborter.abort();
    const result = await runTool(
      {
        script: `
        phase('Plan')
        await agent('q1')
        return 1
      `,
      },
      async () => {
        throw new Error('aborted-by-signal');
      },
      config,
      aborter.signal,
    );
    expect(result.error).toBeDefined();

    const entries = registry.list();
    expect(entries).toHaveLength(1);
    const entry = entries[0]!;
    // The fail-vs-cancel branch in the workflow.ts catch arm: signal.aborted
    // at catch time records 'cancelled', so the dialog tells user-initiated
    // stops from script bugs.
    //
    // 日本語
    // workflow.ts の catch 節にある fail と cancel の分岐: catch 時点で signal.aborted なら 'cancelled' を記録するので、
    // ダイアログはユーザーが止めたものとスクリプトのバグを見分けられる。
    expect(entry.status).toBe('cancelled');
    expect(entry.endTime).toBeDefined();
  });

  // P4 Round 7 (wenshao): the dialog-cancel race, end to end.
  // `cancelSelected` → `registry.cancel()` flips status to 'cancelled' and
  // aborts the entry's controller (the tool's `dispatchController`); the
  // in-flight dispatch rejects and the catch arm calls `setRecentLogs`, which
  // a `status === 'running'` guard used to drop, leaving a cancelled row's
  // Logs empty. This is the EXACT production flow (real tool, registry,
  // sandbox, emitter); the dialog itself is unreachable in the current TUI
  // build (a pill-focus gap wenshao R7 put out of P4 scope), so this stands in
  // for a tmux dialog-cancel check.
  //
  // 日本語
  // P4 Round 7（wenshao）: ダイアログからのキャンセルの競合を端から端まで確認する。
  // `cancelSelected` → `registry.cancel()` が状態を 'cancelled' に切り替え、エントリのコントローラ（ツールの
  // `dispatchController`）を中断する。実行中の dispatch は reject され、catch 節が `setRecentLogs` を呼ぶが、以前は
  // `status === 'running'` のガードがそれを捨てていたため、キャンセルされた行の Logs が空になっていた。
  // これは本番と「全く同じ」流れ（本物のツール、レジストリ、サンドボックス、エミッタ）である。ダイアログ自体は現在の
  // TUI ビルドでは到達できない（wenshao が R7 で P4 の範囲外とした、ピルのフォーカスの欠落）ので、
  // このテストが tmux でのダイアログキャンセル確認の代わりとなる。
  it('R7: dialog-cancel race during run — logs accumulated before cancel survive', async () => {
    const { config, registry } = configWithRegistry();
    // Hangs until the in-flight reject is triggered externally (the dialog
    // cancel's abort cascading through dispatchController).
    //
    // 日本語
    // 実行中の reject が外部から引き起こされるまで止まり続ける（dispatchController を通じて伝わるダイアログキャンセルの中断）。
    let dispatchInflight:
      | { reject: (err: Error) => void; prompt: string }
      | undefined;
    const dispatch = async (prompt: string): Promise<string> =>
      new Promise<string>((_resolve, reject) => {
        dispatchInflight = { reject, prompt };
      });

    const executePromise = runTool(
      {
        script: `
        phase('Plan');
        log('before agent dispatch');
        const a = await agent('q1');
        log('after agent: ' + a);
        return { a };
      `,
      },
      dispatch,
      config,
    );

    // Wait for execute() to register the run and queue the dispatch.
    // （日本語）execute() が実行を登録し、dispatch をキューに入れるまで待つ（10ms 間隔で最大 200 回ポーリング）。
    for (let i = 0; i < 200; i++) {
      if (registry.list().length > 0 && dispatchInflight) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(registry.list()).toHaveLength(1);
    const runId = registry.list()[0]!.runId;

    // The dialog cancel: flip status and abort the entry's controller, which
    // IS the dispatchController, so the dispatch is cascaded.
    //
    // 日本語
    // ダイアログのキャンセル: 状態を切り替え、エントリのコントローラを中断する。それが「まさに」dispatchController
    // なので、dispatch にも中断が伝わる。
    registry.cancel(runId, Date.now());
    expect(registry.get(runId)!.status).toBe('cancelled');

    // The production path: the abort propagates through the orchestrator's
    // limiter / countedDispatch and the in-flight dispatch rejects.
    //
    // 日本語
    // 本番経路: 中断はオーケストレータのリミッタ／countedDispatch を通って伝わり、実行中の dispatch が reject される。
    dispatchInflight!.reject(new Error('aborted by dialog cancel'));

    // The catch arm runs; with the R7 fix its setRecentLogs call lands
    // instead of being dropped by a guard that rejected 'cancelled'.
    //
    // 日本語
    // catch 節が走る。R7 の修正により、setRecentLogs の呼び出しは 'cancelled' を拒否するガードに捨てられずに反映される。
    const result = await executePromise;
    expect(result.error).toBeDefined();

    const final = registry.get(runId)!;
    expect(final.status).toBe('cancelled');
    // R7 fix: logs from BEFORE the cancel stay on the entry, so the
    // dialog's Logs section is non-empty.
    //
    // 日本語
    // R7 の修正: キャンセル「前」のログがエントリに残るので、ダイアログの Logs 欄は空にならない。
    expect(final.recentLogs.length).toBeGreaterThan(0);
    expect(
      final.recentLogs.some((l) => l.includes('before agent dispatch')),
    ).toBe(true);
  });

  // ── P5 T7: one-time usage warning banner ──────────────────────────────
  // （日本語）── P5 T7: 一度だけ表示する利用上の警告バナー ──
  // 【補足】ワークフローはトークンを大量に消費しうるため、初回だけ「トークン上限が無い（または上限値）」と
  // 設定 skipWorkflowUsageWarning で非表示にできる旨を表示する。表示済みかどうかはレジストリのラッチ（一度きりのフラグ）で管理する。

  /** The returnDisplay of one run of `script` against `config`. */
  // （日本語）`config` に対して `script` を 1 回実行したときの returnDisplay。
  const displayOf = async (script: string, config: Config) =>
    (await runTool({ script }, replyOk, config)).returnDisplay as string;

  it('P5 T7: prepends the usage banner on the first run only', async () => {
    const { config, registry } = configWithRegistry();

    const first = await displayOf('return 1', config);
    expect(typeof first).toBe('string');
    expect(first).toMatch(
      /Workflows have no per-run token cap|Workflow token cap is/,
    );
    expect(first).toMatch(/skipWorkflowUsageWarning/);
    // Second invocation: latch already flipped on the registry.
    // （日本語）2 回目の呼び出し: レジストリのラッチはすでに切り替わっている。
    const second = await displayOf('return 2', config);
    expect(second).not.toMatch(/skipWorkflowUsageWarning/);

    expect(registry.list().length).toBe(2);
  });

  it('P5 T7: suppressed by skipWorkflowUsageWarning setting', async () => {
    const { config, registry } = configWithRegistry(QUIET);
    const display = await displayOf('return 1', config);
    expect(display).not.toMatch(/skipWorkflowUsageWarning/);
    // The latch stays unflipped: the setting bypasses the call, so a later
    // session that re-enables it still gets its banner.
    //
    // 日本語
    // ラッチは切り替わらないまま: 設定によって呼び出し自体が飛ばされるので、後で設定を戻したセッションではバナーが出る。
    expect(registry.shouldShowUsageWarning()).toBe(true);
  });

  // ── P5 T7 R1: failure-path latch + status='failed' contract ─────────
  // （日本語）── P5 T7 R1: 失敗経路でのラッチ ＋ status='failed' の契約 ──

  // coreToolScheduler overrides `returnDisplay` with `error.message` when
  // `result.error` is set, so a banner on the failure path would be invisible
  // AND silently flip the latch, and the next successful run would miss it.
  // The latch flips only when the banner is actually rendered (success path).
  //
  // 日本語
  // coreToolScheduler は `result.error` があると `returnDisplay` を `error.message` で上書きするので、失敗経路で
  // バナーを出しても見えないうえに、黙ってラッチを切り替えてしまい、次の成功した実行でバナーが出なくなる。
  // ラッチはバナーが実際に描画されたとき（成功経路）にだけ切り替わる。
  it('P5 T7 R1: failure path does NOT emit banner or consume the latch', async () => {
    const { config, registry } = configWithRegistry();
    const failed = await displayOf('throw new Error("script-boom");', config);
    expect(failed).not.toMatch(/skipWorkflowUsageWarning/);
    expect(failed).toMatch(/Workflow failed: /);
    // Latch unconsumed: a later successful run still gets the banner.
    // （日本語）ラッチは消費されていない: 後で成功した実行でもバナーが出る。
    expect(registry.shouldShowUsageWarning()).toBe(true);
    // Registry status contract: failed → 'failed', error preserved.
    // （日本語）レジストリの状態の契約: 失敗 → 'failed'、エラーは保持される。
    expect(registry.list()).toHaveLength(1);
    expect(registry.list()[0]!.status).toBe('failed');
    expect(registry.list()[0]!.error).toMatch(/script-boom/);
  });

  // 【補足】失敗 → 成功の順で実行すると、バナーは「成功した方」の実行に出ること。
  it('P5 T7 R1: failed-then-succeeded → banner appears on the SUCCESS run', async () => {
    const { config, registry } = configWithRegistry();
    await displayOf('throw new Error("first-fail");', config);
    const success = await displayOf('return 1', config);
    expect(success).toMatch(/skipWorkflowUsageWarning/);
    expect(registry.list()).toHaveLength(2);
    expect(registry.list()[0]!.status).toBe('failed');
    expect(registry.list()[1]!.status).toBe('completed');
  });

  // 【補足】ユーザーがメッセージに `+500k` のようなターン予算（TurnBudget: このターンの出力トークン目標）を書いた場合、
  // バナーは実行ごとの上限ではなく、そのターン目標を案内すること。
  it('names the turn target, not a per-run cap, when the message set one', async () => {
    const turns = new TurnBudget();
    turns.beginTurn({
      promptId: 'turn',
      sessionId: 'banner-turn',
      budget: 500_000,
      directiveText: '+500k',
      outputTokensAtTurnStart: 0,
    });
    const { config } = configWithRegistry({
      getSessionId: () => 'banner-turn',
      getTurnBudget: () => turns,
    });

    const display = await displayOf('return 1', config);

    expect(display).toContain(
      "This turn's output-token target is 500000 (set by `+500k` in your message)",
    );
    expect(display).not.toMatch(
      /Workflows have no per-run token cap|Workflow token cap is/,
    );
  });

  // 【補足】環境変数 QWEN_CODE_MAX_TOKENS_PER_WORKFLOW で上限を設定した場合のバナー（「Workflow token cap is 50000」）を確認する。
  // vi.stubEnv で一時的に環境変数を設定し、finally で vi.unstubAllEnvs() により元に戻す。
  it('P5 R1 #10: capped banner shape (`total !== null`) — was untested', async () => {
    const { config } = configWithRegistry();
    vi.stubEnv('QWEN_CODE_MAX_TOKENS_PER_WORKFLOW', '50000');
    try {
      const display = await displayOf('return 1', config);
      expect(display).toMatch(/Workflow token cap is 50000/);
      expect(display).toMatch(/skipWorkflowUsageWarning/);
      expect(display).not.toMatch(/Workflows have no per-run token cap/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // ── The run handle the model gets back ──────────────────────────────
  //
  // A result used to be the script's return value alone: no run id for
  // `/workflows`, no journal of per-agent results, no resume short of
  // re-sending the source. The trailer carries all three, and is safe to add
  // because it never touches the first part.
  //
  // 日本語
  // ── モデルが受け取る実行ハンドル ──
  // 以前の結果はスクリプトの戻り値だけだった: `/workflows` 用の run id も、エージェントごとの結果を記録したジャーナルも、
  // ソースを丸ごと再送する以外の再開手段も無かった。trailer（末尾に付く情報）はこの 3 つをすべて運び、
  // 1 番目の Part には決して触れないので、追加しても安全である。
  describe('run handle trailer', () => {
    // 【補足】各テストで一時ディレクトリ（実行時ディレクトリとプロジェクトルート）を作り、QWEN_RUNTIME_DIR を差し替える。
    // インラインスクリプトやジャーナルが実ファイルとして書かれることを確認するため。
    let runtimeDir: string;
    let projectRoot: string;

    beforeEach(async () => {
      runtimeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wf-tool-rt-'));
      projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'wf-tool-proj-'));
      vi.stubEnv('QWEN_RUNTIME_DIR', runtimeDir);
    });

    // Also restores the token cap a test may have stubbed.
    // （日本語）テストがスタブ化したトークン上限も元に戻す。
    afterEach(async () => {
      vi.unstubAllEnvs();
      await fs.rm(runtimeDir, { recursive: true, force: true });
      await fs.rm(projectRoot, { recursive: true, force: true });
    });

    /**
     * Real storage and registry over the ordinary session `fakeConfig()`
     * models: the authoring reference is a skill the model can load, which is
     * what the failure hint tells it to do.
     *
     * 日本語
     * `fakeConfig()` が模す通常のセッションに、本物の storage とレジストリを加えたもの: 作成ガイドはモデルが
     * 読み込めるスキルとして提供され、失敗時のヒントもそれを読めと案内する。
     */
    function storedConfig(): { config: Config; storage: Storage } {
      const storage = new Storage(projectRoot);
      const { config } = configWithRegistry({
        ...fakeConfig(),
        storage,
        ...QUIET,
      });
      return { config, storage };
    }

    /** One call through a fresh {@link storedConfig}, with its text parts. */
    // （日本語）新しい {@link storedConfig} で 1 回呼び出し、テキスト Part も返す（trailer は 2 番目の Part）。
    async function runStored(
      params: Record<string, unknown>,
      dispatch?: Dispatch,
    ) {
      const { config, storage } = storedConfig();
      const result = await runTool(params, dispatch, config);
      const parts = texts(result);
      return { config, storage, result, parts, trailer: parts[1] };
    }

    // 【補足】trailer に runId、永続化したスクリプトのパス、ジャーナルのパス、エージェント数の内訳、トークン消費、
    // 再開用の呼び出し（resume: Workflow({...})）がすべて載ることを確認する。
    it('names the persisted script, the journal and the resume call', async () => {
      const { storage, result, parts, trailer } = await runStored(
        { script: 'await agent("one"); return "done";' },
        async () => 'answer',
      );
      expect(parts[0]).toBe('done');
      const runId = runIdOf(result.scriptPath!);
      expectText(trailer, [
        `runId: ${runId}`,
        `script: ${storage.getInlineWorkflowScriptPath(runId)}`,
        `journal: ${storage.getWorkflowRunJournalPath(runId)}`,
        'agents: 1 dispatched · 1 completed · 0 cached · 0 failed · 0 cancelled',
        'tokens: 0 spent (no cap)',
        `resume: Workflow({ scriptPath: ${JSON.stringify(result.scriptPath)}, resumeFromRunId: "${runId}" })`,
      ]);
      // Named paths are real files, not a format the runtime never wrote.
      // （日本語）記載されたパスは実在するファイルであり、ランタイムが書いてもいない形式ではない。
      await expect(fs.readFile(result.scriptPath!, 'utf8')).resolves.toBe(
        'await agent("one"); return "done";',
      );
      await expect(fs.stat(result.journalPath!)).resolves.toBeDefined();
      expect(trailer).toContain('longest unchanged prefix');
    });

    // 【補足】agent() を一度も呼ばない実行でも、結果がジャーナルのパスを示す前にファイルが作られていること。
    it('creates the journal before a dispatch-free result names it', async () => {
      const { result } = await runStored({ script: 'return "done";' });
      await expect(fs.stat(result.journalPath!)).resolves.toBeDefined();
    });

    // 【補足】最初の実行で失敗したエージェントを再開時に再実行した場合、dispatched の数に
    // 「(1 re-ran from a prior run)」という注記が付くこと。
    it('annotates the dispatched count when a resume re-runs an agent', async () => {
      const { config } = storedConfig();
      const first = await runTool(
        { script: `return await agent('one');` },
        async () => {
          throw new WorkflowAgentFailedError('first attempt failed', 'error');
        },
        config,
      );
      const resumed = await runTool(
        {
          scriptPath: first.scriptPath,
          resumeFromRunId: runIdOf(first.scriptPath!),
        },
        async () => 'recovered',
        config,
      );

      const trailer = texts(resumed)[1];
      expect(trailer).toContain(
        'agents: 1 dispatched (1 re-ran from a prior run) · 1 completed',
      );
      expect(trailer).not.toContain('· 1 respawned');
    });

    // 【補足】Config に storage が無い場合は、ファイルが無いので script / journal / resume の行を出さないこと。
    it('omits the file lines when the config has no storage', async () => {
      const result = await runTool(
        { script: 'return "done";' },
        async () => 'answer',
        configWithRegistry(QUIET).config,
      );

      const [value, trailer] = texts(result);
      expect(value).toBe('done');
      expectText(trailer, ['runId: '], ['script: ', 'journal: ', 'resume: ']);
      expect(result.scriptPath).toBeUndefined();
      expect(result.journalPath).toBeUndefined();
    });

    // A well-formed result may use only the agents that DID come back, so
    // "completed" proves no whole fan-out; the failures section shows the gap.
    //
    // 日本語
    // 正しい形の結果でも、戻ってきたエージェントだけを使っている可能性があるので、「completed」だけではファンアウト全体が
    // 成功した証明にならない。failures 欄がその欠けを示す。
    it('names the failed agents in the trailer of a successful run', async () => {
      const { result, parts, trailer } = await runStored(
        {
          script:
            'const out = await parallel([' +
            "() => agent('good', { label: 'good' }), " +
            "() => agent('bad', { label: 'flaky' })]); " +
            'return out;',
        },
        async (prompt: string) => {
          if (prompt === 'bad') {
            throw new WorkflowAgentFailedError(
              'Workflow subagent did not complete (terminate mode: MAX_TURNS).',
              'max_turns',
              'MAX_TURNS',
            );
          }
          return `r:${prompt}`;
        },
      );

      // The script's own value is untouched: the failed slot is `null`.
      // （日本語）スクリプト自身の値には手を加えない: 失敗した枠は `null` になる。
      expect(JSON.parse(parts[0])).toEqual(['r:good', null]);
      expect(trailer).toContain('1 failed');
      expect(trailer).toContain('failures (1):');
      expect(trailer).toContain('[flaky] Workflow subagent did not complete');
      expect(result.error).toBeUndefined();
    });

    it('omits the failures section when every agent came back', async () => {
      const { trailer } = await runStored(
        { script: "return await agent('x');" },
        async () => 'fine',
      );
      expect(trailer).not.toContain('failures (');
      // `respawned` is a resume-only fact; a fresh run must not report a
      // fifth outcome that is always zero.
      //
      // 日本語
      // `respawned` は再開時にだけ意味を持つ事実。新規の実行で、常に 0 の 5 番目の結果を報告してはならない。
      expect(trailer).not.toContain('respawned');
    });

    // The contract the description states, end to end through the real
    // sandbox: a sequential `await agent()` reads `null` for an agent that
    // failed on its own, and the run still succeeds.
    //
    // 日本語
    // 説明文が述べる契約を、本物のサンドボックスを通して端から端まで確認する: 逐次の `await agent()` は、
    // 単独で失敗したエージェントについて `null` を受け取り、実行全体は成功のまま続く。
    it('hands a sequential await agent() null instead of ending the run', async () => {
      const { result, parts } = await runStored(
        {
          script:
            "const a = await agent('x'); " +
            "return a === null ? 'agent failed' : 'agent said ' + a;",
        },
        async () => {
          throw new WorkflowAgentFailedError('model errored', 'error', 'ERROR');
        },
      );
      expect(parts[0]).toBe('agent failed');
      expect(result.error).toBeUndefined();
      expect(parts[1]).toContain('failures (1):');

      // The record reaches the file a resume reads. The orchestrator tests
      // pin WHEN it is written (in-memory journal) and the journal tests the
      // append; this is the one place both run together for real.
      //
      // 日本語
      // その記録は再開時に読まれるファイルに届く。オーケストレータのテストは「いつ」書かれるか（メモリ上のジャーナル）を、
      // ジャーナルのテストは追記を固定している。ここは両方が実際に一緒に動く唯一の場所。
      // 【補足】ジャーナルは JSON Lines 形式（1 行 1 JSON）。launched → started → failed の順に記録され、
      // failed は対応する started と同じ key・agentId を持つ。
      const lines = (await fs.readFile(result.journalPath!, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(lines.map((line) => line['type'])).toEqual([
        'launched',
        'started',
        'failed',
      ]);
      expect(lines[2]['key']).toBe(lines[1]['key']);
      expect(lines[2]['agentId']).toBe(lines[1]['agentId']);
    });

    // The failure path is where the logs matter: `returnDisplay` carries them
    // for the user, but the scheduler replaces it with `error.message` for the
    // model, so without this part the model sees the message alone.
    //
    // 日本語
    // ログが重要なのは失敗経路: `returnDisplay` はユーザー向けにログを運ぶが、スケジューラはモデル向けにはそれを
    // `error.message` に置き換えるので、この Part が無いとモデルにはメッセージしか見えない。
    it('carries the trailer and the last log lines on the failure path', async () => {
      const { result, parts } = await runStored(
        { script: 'log("about to fail"); throw new Error("boom");' },
        unused,
      );
      expect(result.error?.type).toBe(ToolErrorType.EXECUTION_FAILED);
      expect(parts[0]).toBe('Workflow failed: boom');
      expect(parts[1]).toContain('--- workflow run ---');
      expect(parts[1]).toContain('script: ');
      expect(parts[1]).toContain('logs (last ');
      expect(parts[1]).toContain('about to fail');
      expect(result.error?.message).toContain('--- workflow run ---');
      // A script that threw is a script to rewrite, and the description only
      // points at the reference — the model may never have read it.
      //
      // 日本語
      // throw したスクリプトは書き直すべきスクリプトであり、説明文は参照先を指しているだけ — モデルはそれを一度も
      // 読んでいないかもしれない（だからスキルを読めというヒントを付ける）。
      expect(parts[1]).toContain(LOAD_SKILL_HINT);
    });

    // Pointing at a skill the model cannot reach is worse than silence: the
    // reference is inlined in the description it read. Both halves are read
    // from one tool, so the hint and the description cannot drift apart.
    //
    // 日本語
    // モデルが到達できないスキルを指すのは黙っているより悪い: 参照内容は、モデルが読んだ説明文にインラインで入っている。
    // 両方を 1 つのツールから読むので、ヒントと説明文がずれることはない。
    it('points at the inlined reference when the skill is unreachable', async () => {
      const { config } = storedConfig();
      Object.assign(config, {
        getToolRegistry: () => ({
          getAllToolNames: () => [ToolNames.WORKFLOW],
          getTool: () => undefined,
        }),
      });
      const tool = new WorkflowTool(config, { dispatch: unused });
      const result = await tool
        .build({ script: 'throw new Error("boom");' })
        .execute(live());

      expect(tool.description).toContain('# Workflow authoring reference');
      const trailer = texts(result)[1];
      expect(trailer).toContain(
        "hint: See the authoring reference in this tool's description",
      );
      expect(trailer).not.toContain('hint: Load the');
    });

    // The description is fixed when the tool is built. A `/skills` toggle
    // after that must not flip the hint into describing a different
    // description than the one the model is holding.
    //
    // 日本語
    // 説明文はツールが構築されたときに固定される。その後に `/skills` でトグルしても、ヒントが、モデルが手元に
    // 持っている説明文とは別の説明文を語るように切り替わってはならない。
    it('keeps the hint consistent with the description after a mid-session toggle', async () => {
      const { config } = storedConfig();
      const tool = new WorkflowTool(config, { dispatch: unused });
      Object.assign(config, { isSkillEnabled: () => false });

      const result = await tool
        .build({ script: 'throw new Error("boom");' })
        .execute(live());

      expect(tool.description).toContain(
        `load the \`${WORKFLOW_AUTHORING_SKILL_NAME}\` skill`,
      );
      expect(texts(result)[1]).toContain(LOAD_SKILL_HINT);
    });

    // The earliest, most common first-attempt failure returns no trailer, so
    // the hint has to ride on the message itself.
    //
    // 日本語
    // 最も早く、最も多い初回の失敗（コンパイルエラー）は trailer を返さないので、ヒントはメッセージ自体に載せる必要がある。
    it('carries the hint on a script that fails to compile', async () => {
      const result = await runTool({
        script: "const target: string = 'x';\nawait agent(target);",
      });

      const text = texts(result).join('\n');
      expect(text).toContain('was not launched');
      expect(text).toContain(LOAD_SKILL_HINT);
      expect(result.error?.message).toContain('hint:');
    });

    // The hint belongs to a failure: on a success, telling the model to read
    // the reference is noise on the path that needs it least.
    //
    // 日本語
    // ヒントは失敗に属するもの: 成功時に参照を読めと言うのは、最もそれを必要としない経路での雑音にすぎない。
    it('adds no authoring hint to a successful run', async () => {
      const { trailer } = await runStored(
        { script: "return await agent('x');" },
        async () => 'fine',
      );
      expect(trailer).not.toContain('hint:');
    });

    // 【補足】ユーザーがキャンセルしたフォアグラウンド実行には、再開の呼び出し（resume: Workflow(...)）もヒントも出さないこと。
    // ユーザーが止めたものをモデルが勝手に再開しないようにするため。
    it('does not offer to restart a user-cancelled foreground run', async () => {
      const { config } = storedConfig();
      const registry = config.getWorkflowRunRegistry()!;
      let finishDispatch: ((value: string) => void) | undefined;
      const execution = runTool(
        { script: 'return await agent("slow");' },
        () =>
          new Promise<string>((resolve) => {
            finishDispatch = resolve;
          }),
        config,
      );
      await vi.waitFor(() => expect(registry.list()).toHaveLength(1));
      const runId = registry.list()[0]!.runId;
      await vi.waitFor(() =>
        expect(registry.get(runId)?.dispatches).toHaveLength(1),
      );
      registry.cancel(runId, Date.now());
      finishDispatch?.('late');

      const result = await execution;
      const text = texts(result).join('\n');
      expect(text).toContain('Workflow cancelled');
      expect(text).toContain('1 cancelled');
      expect(text).not.toContain('resume: Workflow(');
      expect(text).not.toContain('hint:');
      expect(result.error).toBeDefined();
    });

    // 【補足】拡張機能（extension）が提供するワークフローのファイルは直接編集せず、.qwen/workflows にコピーしてから
    // 変更するよう助言すること。
    it("advises copying an extension's workflow file before changing it", async () => {
      const { config, storage } = storedConfig();
      const realScriptPath = await fs.realpath(
        await writeSaved(
          storage,
          path.join('..', 'extensions', 'gcp', 'workflows', 'audit.js'),
          'throw new Error("boom")',
        ),
      );
      Object.assign(config, {
        getActiveExtensions: () => gcpExtensions(realScriptPath),
      });

      const text = texts(
        await runTool({ scriptPath: realScriptPath }, undefined, config),
      ).join('\n');

      expect(text).toContain(
        "this reads an extension's workflow file; copy it into .qwen/workflows",
      );
      expect(text).not.toContain('this reads the saved workflow');
    });

    // 【補足】保存済みワークフローの 1 回の実行を再開するために、そのファイルを編集せよとは助言しないこと
    // （保存済みワークフローは他の実行でも使う共有資産のため）。
    it('does not advise editing a saved workflow to resume one run', async () => {
      const { config, storage } = storedConfig();
      const scriptPath = await writeSaved(
        storage,
        'deploy.js',
        'throw new Error("boom")',
      );

      const trailer = texts(
        await runTool({ scriptPath }, undefined, config),
      )[1];

      expect(trailer).toContain('this reads the saved workflow');
      expect(trailer).not.toContain('edit that file first');
      // "Fix the script, and retry" would contradict the resume advice to
      // copy the saved workflow before changing it.
      //
      // 日本語
      // 「スクリプトを直して再試行せよ」は、「変更する前に保存済みワークフローをコピーせよ」という再開の助言と矛盾する。
      expect(trailer).not.toContain('hint:');
    });

    // 【補足】ジャーナルを作れなかった場合（ensureExists が false）、再開できないので再開の呼び出しを約束せず、
    // NO_JOURNAL_NO_RESUME_NOTE を表示すること。
    it('does not promise replay when the journal path is unavailable', async () => {
      const { config, storage } = storedConfig();
      const scriptPath = await writeSaved(
        storage,
        'deploy.js',
        'throw new Error("boom")',
      );
      vi.spyOn(WorkflowJournal.prototype, 'ensureExists').mockResolvedValueOnce(
        false,
      );

      const result = await runTool({ scriptPath }, undefined, config);
      const trailer = texts(result)[1];

      // A resume replays the journal, so with none written the trailer says
      // so instead of handing back a call that would be refused.
      //
      // 日本語
      // 再開はジャーナルを再生するので、それが書かれていない場合、trailer は拒否されるはずの呼び出しを返す代わりにその旨を述べる。
      expect(trailer).toContain(NO_JOURNAL_NO_RESUME_NOTE);
      expect(trailer).not.toContain('resumeFromRunId:');
      expect(trailer).not.toContain('longest unchanged prefix');
      expect(result.journalPath).toBeUndefined();
    });

    // 【補足】失敗時のログは末尾 20 行だけを残すこと（25 行出力して 6〜25 行目が残り、5 行目以前は消える）。
    it('keeps only the bounded tail of failure logs', async () => {
      const logs = Array.from(
        { length: 25 },
        (_, index) => `log("progress ${index + 1}");`,
      ).join('');
      const { trailer } = await runStored({
        script: `${logs}throw new Error("boom");`,
      });

      expect(trailer).toContain('logs (last 20):');
      expect(trailer).toContain('progress 25');
      expect(trailer).toContain('progress 6');
      expect(trailer).not.toContain('progress 5\n');
    });

    // 【補足】エージェント数の内訳（completed / cached / failed / cancelled）が重複なく数えられること。
    it('reports disjoint failed dispatch counts', async () => {
      const { trailer } = await runStored(
        {
          script:
            'return await parallel([() => agent("good"), () => agent("bad")]);',
        },
        async (prompt) => {
          if (prompt === 'bad') throw new Error('failed');
          return 'fine';
        },
      );

      expect(trailer).toContain(
        'agents: 2 dispatched · 1 completed · 0 cached · 1 failed · 0 cancelled',
      );
    });

    // 【補足】トークン上限を設定した場合、trailer に「消費 / 上限」の順で表示されること。
    it('reports the configured token cap in spent-over-total order', async () => {
      vi.stubEnv(MAX_TOKENS_PER_WORKFLOW_ENV, '1000');
      const { trailer } = await runStored({ script: 'return "done";' });

      expect(trailer).toContain('tokens: 0 / 1000 spent');
    });

    // A `+500k` turn in a session charged 400k before it began: the script
    // reads the turn's figures, not the run's; the trailer keeps the run's
    // spend apart from the turn's; the registry records no per-run cap; and
    // once the turn spent its target, the next agent() is refused undispatched.
    //
    // 日本語
    // 開始前にすでに 400k を消費したセッションでの `+500k` ターン: スクリプトは実行のではなくターンの数値を読み、
    // trailer は実行の消費とターンの消費を分けて示し、レジストリには実行ごとの上限を記録せず、
    // ターンが目標を使い切った後の agent() は dispatch されずに拒否される。
    // 【補足】charge() は uiTelemetryService に API 応答イベントを追加して、セッションの出力トークン消費を模擬するヘルパー。
    it('measures a +500k directive against the whole turn', async () => {
      const { config } = storedConfig();
      const sessionId = `turn-budget-${randomUUID()}`;
      const turns = new TurnBudget();
      Object.assign(config, {
        getSessionId: () => sessionId,
        getTurnBudget: () => turns,
      });
      const charge = (outputTokens: number) =>
        uiTelemetryService.addEvent(
          {
            'event.name': EVENT_API_RESPONSE,
            model: 'qwen-main',
            prompt_id: 'main',
            duration_ms: 1,
            input_token_count: 1,
            output_token_count: outputTokens,
            total_token_count: outputTokens + 1,
            cached_content_token_count: 0,
            thoughts_token_count: 0,
          } as unknown as Parameters<typeof uiTelemetryService.addEvent>[0],
          sessionId,
        );
      charge(400_000);
      turns.beginTurn({
        promptId: 'main',
        sessionId,
        budget: 500_000,
        directiveText: '+500k',
        outputTokensAtTurnStart:
          uiTelemetryService.getTotalOutputTokens(sessionId),
      });
      charge(150_000);

      const dispatch = vi.fn(unused);
      const measured = texts(
        await runTool(
          {
            script:
              'return [budget.total, budget.spent(), budget.remaining()];',
          },
          dispatch,
          config,
        ),
      );

      expect(JSON.parse(measured[0])).toEqual([500_000, 150_000, 350_000]);
      expect(measured[1]).toContain(
        'tokens: 0 spent by this run · 150000 / 500000 this turn (+500k directive)',
      );
      expect(
        config.getWorkflowRunRegistry().list()[0]!.tokenBudgetTotal,
      ).toBeNull();

      charge(350_000);
      const refused = await runTool(
        { script: 'await agent("one"); return "done";' },
        dispatch,
        config,
      );

      expect(texts(refused)[0]).toContain(
        'token budget exceeded (500000 / 500000 output tokens)',
      );
      expect(dispatch).not.toHaveBeenCalled();
    });

    // 【補足】バックグラウンド起動時の結果にも、スクリプトファイルとジャーナルのパス、/workflows の案内が載ること。
    it('names the script and journal on a background launch', async () => {
      const { config, storage } = storedConfig();
      Object.assign(config, { isInteractive: () => true });
      config.getWorkflowRunRegistry()!.setCompletionCallback(vi.fn());
      let resolveDispatch: ((value: string) => void) | undefined;
      const result = await runTool(
        { script: 'return await agent("slow");', run_in_background: true },
        () =>
          new Promise<string>((resolve) => {
            resolveDispatch = resolve;
          }),
        config,
      );

      const runId = result.workflowRunId!;
      const text = texts(result)[0];
      expectText(text, [
        `Script file: ${storage.getInlineWorkflowScriptPath(runId)}`,
        `Journal: ${storage.getWorkflowRunJournalPath(runId)}`,
        `Use /workflows ${runId}`,
      ]);
      await expect(fs.stat(result.journalPath!)).resolves.toBeDefined();

      resolveDispatch?.('done');
      await config.getWorkflowRunRegistry!()!.getHandle(runId)!.completion;
    });

    // The whole point of persisting the script: a resume can edit the file
    // and re-run without re-sending the source, and the journal still serves
    // every agent() call whose prompt and opts did not change.
    //
    // 日本語
    // スクリプトを永続化する最大の目的: 再開時にソースを再送せずにファイルを編集して再実行でき、しかもプロンプトと
    // オプションが変わっていないすべての agent() 呼び出しにはジャーナルが結果を返す（cached になる）。
    it('resumes from the persisted script after the file is edited', async () => {
      const { config } = storedConfig();
      const dispatch = vi.fn(async () => 'from the agent');
      const first = await runTool(
        { script: 'const a = await agent("one"); return a;' },
        dispatch,
        config,
      );

      const scriptPath = first.scriptPath!;
      expect(dispatch).toHaveBeenCalledTimes(1);

      // Only the post-processing changes; the agent() call is byte-identical,
      // so the journal keys still match.
      //
      // 日本語
      // 変えるのは後処理だけ。agent() 呼び出しはバイト単位で同一なので、ジャーナルのキーは一致したまま。
      await fs.writeFile(
        scriptPath,
        'const a = await agent("one"); return a.toUpperCase();',
        'utf8',
      );
      dispatch.mockClear();

      const second = texts(
        await runTool(
          { scriptPath, resumeFromRunId: runIdOf(scriptPath) },
          dispatch,
          config,
        ),
      );

      expect(dispatch).not.toHaveBeenCalled();
      expect(second[0]).toBe('FROM THE AGENT');
      expect(second[1]).toContain('1 cached');
    });

    // The trailer tells the model to resume by passing the generated copy
    // back as `scriptPath`. That copy is still the model's script, so a
    // failure there keeps the hint the first run had.
    //
    // 日本語
    // trailer はモデルに、生成されたコピーを `scriptPath` として渡し直して再開するよう伝える。そのコピーはまだ
    // モデルのスクリプトなので、そこで失敗した場合も初回と同じヒントを残す。
    it('keeps the hint when a generated script is re-run by path and fails', async () => {
      const { config } = storedConfig();
      const first = await runTool(
        { script: 'throw new Error("first");' },
        unused,
        config,
      );
      expect(first.scriptPath).toBeDefined();

      const second = await runTool(
        { scriptPath: first.scriptPath! },
        unused,
        config,
      );

      const trailer = texts(second)[1];
      expect(trailer).toContain('edit that generated copy first');
      expect(trailer).toContain(LOAD_SKILL_HINT);
    });

    // 【補足】元の実行で渡した args が再開の呼び出しにも含まれること。
    it('carries the original args in the resume call', async () => {
      const { result, trailer } = await runStored(
        {
          script: 'return await agent(`one ${args.who}`);',
          args: { who: 'world' },
        },
        async () => 'answer',
      );

      // A resume without the original args still runs — it just misses every
      // journal key, because the script bakes args into the agent prompts.
      //
      // 日本語
      // 元の args なしの再開でも実行はされる — ただしスクリプトが args をエージェントのプロンプトに埋め込むので、
      // ジャーナルのキーにすべて一致しなくなる（全エージェントが再実行されてしまう）。
      expect(trailer).toContain(
        `resume: Workflow({ scriptPath: ${JSON.stringify(result.scriptPath)}, resumeFromRunId: "`,
      );
      expect(trailer).toContain('args: {"who":"world"}');
      expect(trailer).not.toContain('too large to inline');
    });

    // 【補足】args が大きすぎる場合は、呼び出しを途中で切り詰めず、「インラインにするには大きすぎる」と明示すること。
    it('names args it cannot inline instead of truncating the call', async () => {
      const { trailer } = await runStored(
        { script: 'return "done";', args: { blob: 'x'.repeat(400) } },
        async () => 'answer',
      );

      expect(trailer).toContain('resume: Workflow({');
      expect(trailer).not.toContain('args:');
      expect(trailer).toContain('too large to inline here');
    });

    // What the model reads: `convertToFunctionResponse` joins every text part
    // into one `functionResponse.output` with newlines (#1520), so the trailer
    // arrives appended to the value: not a part to ignore, and not altering
    // the value's own bytes.
    //
    // 日本語
    // モデルが実際に読むもの: `convertToFunctionResponse` はすべてのテキスト Part を改行で連結して 1 つの
    // `functionResponse.output` にする（#1520）。そのため trailer は値の後ろに付いて届く: 無視される Part ではなく、
    // 値自体のバイト列を変えるものでもない。
    it('reaches the model as the return value with the trailer appended', async () => {
      const { result, parts } = await runStored(
        { script: 'return { kind: "report" };' },
        async () => 'answer',
      );

      const [response] = convertToFunctionResponse(
        'Workflow',
        'call-1',
        result.llmContent,
      );
      const output = response.functionResponse?.response?.['output'];
      expect(output).toBe(`${parts[0]}\n${parts[1]}`);
      expect(String(output)).toContain('"kind": "report"');
      expect(String(output)).toContain('}\n--- workflow run ---\n');
    });

    // 【補足】失敗時は error.message が「失敗メッセージ＋改行＋trailer」となり、モデルに届くことを確認する。
    it('reaches the model with the failure message followed by the trailer', async () => {
      const { result, parts } = await runStored(
        { script: 'log("about to fail"); throw new Error("boom");' },
        unused,
      );

      expect(result.error?.message).toBe(`${parts[0]}\n${parts[1]}`);
      expect(result.error?.message).toMatch(
        /^Workflow failed: boom\n--- workflow run ---/,
      );
    });
  });
});

// 【補足】拡張機能（extension）が提供するワークフローのラベル付けに関するテスト群。
// 有効な拡張のワークフローは「Extension workflow: <拡張名>:<名前>」と表示され、保存済みワークフローとは区別される。
// 拡張が無効なら通常の保存済みワークフローとして扱われる。
describe('WorkflowTool — extension workflow labels', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'workflow-ext-label-')),
    );
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  async function extensionScript(): Promise<string> {
    const scriptPath = path.join(dir, 'gcp', 'workflows', 'audit.js');
    await fs.mkdir(path.dirname(scriptPath), { recursive: true });
    await fs.writeFile(scriptPath, 'return 1;\n', 'utf8');
    return scriptPath;
  }

  function configWithExtensionWorkflow(scriptPath: string, active: boolean) {
    const { config } = configWithStorage();
    Object.assign(config, {
      getActiveExtensions: () => (active ? gcpExtensions(scriptPath) : []),
    });
    return config;
  }

  it('names an active extension workflow instead of calling it saved', async () => {
    const scriptPath = await extensionScript();
    const details = await expectLabel(
      configWithExtensionWorkflow(scriptPath, true),
      scriptPath,
      'Run extension workflow (gcp:audit)',
      'Extension workflow: gcp:audit',
      'Saved workflow',
    );
    expect(details.prompt).toContain('Audits the project');
    expect(details.prompt).toContain(`Loaded from: ${scriptPath}`);
    // Same path-scoped pre-approval as any other saved script.
    // （日本語）他の保存済みスクリプトと同じく、パスに限定した事前承認になる。
    expect(details.permissionRules).toHaveLength(1);
  });

  it('runs an active extension workflow by its qualified name', async () => {
    const scriptPath = await extensionScript();
    const config = configWithExtensionWorkflow(scriptPath, true);
    const invocation = new WorkflowTool(config).build({ name: 'gcp:audit' });

    expect(invocation.getDescription()).toBe(
      'Run extension workflow (gcp:audit)',
    );
    expect(await invocation.getDefaultPermission()).toBe('ask');
    const details = await confirmOf(invocation);
    const digest = computeWorkflowScriptDigest('return 1;\n');
    expect(details.prompt).toContain('Extension workflow: gcp:audit');
    expect(details.prompt).toContain('Audits the project');
    expect(details.prompt).toContain(`Loaded from: ${scriptPath}`);
    expect(details.prompt).toContain(`Script (sha256 ${digest}):`);
    expect(details.prompt).toContain('return 1;');
    expect(details.permissionRules).toHaveLength(1);
    const rule = details.permissionRules![0];
    // The colon inside the qualified name stays part of the value.
    // （日本語）修飾名（qualified name）の中のコロンは値の一部として残る。
    expect(rule).toMatch(new RegExp(`\\(name:gcp:audit,sha256:${digest}\\)$`));
    expect(await grantMatches(rule, config, { name: 'gcp:audit' })).toBe(true);
    // Once the extension is disabled the name no longer loads, so the grant
    // has no content to match.
    //
    // 日本語
    // 拡張が無効になると名前で読み込めなくなるので、許可ルールが照合する内容も無くなる。
    expect(
      await grantMatches(rule, configWithExtensionWorkflow(scriptPath, false), {
        name: 'gcp:audit',
      }),
    ).toBe(false);
  });

  it.skipIf(process.platform === 'win32')(
    'names an extension workflow reached through a symlinked ancestor',
    async () => {
      const scriptPath = await extensionScript();
      // Discovery records real paths; the call spells the path through a
      // symlink, the way macOS `/var` resolves to `/private/var`.
      //
      // 日本語
      // 探索（discovery）は実パスを記録するが、呼び出しはシンボリックリンク経由でパスを表記する
      // （macOS で `/var` が `/private/var` に解決されるのと同じ状況）。
      const alias = path.join(dir, 'alias');
      await fs.symlink(path.join(dir, 'gcp'), alias);
      // The approval dialog labels the same call the same way.
      // （日本語）承認ダイアログも同じ呼び出しに同じラベルを付ける。
      await expectLabel(
        configWithExtensionWorkflow(scriptPath, true),
        path.join(alias, 'workflows', 'audit.js'),
        'Run extension workflow (gcp:audit)',
        'Extension workflow: gcp:audit',
        'Saved workflow',
      );
    },
  );

  it("keeps the saved-workflow label for the user's own script while an extension is active", async () => {
    const scriptPath = await extensionScript();
    const ownScript = path.join(dir, 'project/.qwen/workflows/deploy.js');
    await fs.mkdir(path.dirname(ownScript), { recursive: true });
    await fs.writeFile(ownScript, 'return 1;\n', 'utf8');
    await expectLabel(
      configWithExtensionWorkflow(scriptPath, true),
      ownScript,
      'Run saved workflow (deploy.js)',
      `Saved workflow: ${ownScript}`,
      'Extension workflow',
    );
  });

  it('falls back to the saved-workflow label once the extension is inactive', async () => {
    const scriptPath = await extensionScript();
    await expectLabel(
      configWithExtensionWorkflow(scriptPath, false),
      scriptPath,
      'Run saved workflow (audit.js)',
      `Saved workflow: ${scriptPath}`,
    );
  });
});

// `tools.workflowNameOnly`: the model may run named workflows only. The lock
// sits on `build`, the entry every model and client call takes, and not on
// the parameter validation the host's own runs share.
//
// 日本語
// `tools.workflowNameOnly`: モデルは名前付きワークフローしか実行できない。このロックは `build` にかかる。
// `build` はモデルとクライアントのすべての呼び出しが通る入口であり、ホスト自身の実行も共有するパラメータ検証の方には置かない。
describe('WorkflowTool — name-only sessions', () => {
  function lockedConfig(extra: Record<string, unknown> = {}): Config {
    return {
      ...fakeConfig(),
      isWorkflowNameOnly: () => true,
      ...extra,
    } as unknown as Config;
  }

  // 【補足】ロック下では script / scriptPath を含む呼び出しを拒否し、どのフィールドが不可かをメッセージで示すこと。
  it.each([
    [{ script: 'return 1' }, 'script'],
    [{ scriptPath: '/proj/.qwen/workflows/audit.js' }, 'scriptPath'],
    [{ script: 'return 1', resumeFromRunId: 'wf_0123' }, 'script'],
    [{ name: 'audit', scriptPath: '/w/a.js' }, 'scriptPath'],
  ])('refuses %j, naming %s', (params, field) => {
    const tool = new WorkflowTool(lockedConfig());
    // An Error expected value compares the whole message, not a substring.
    // （日本語）期待値に Error を渡すと、部分一致ではなくメッセージ全体を比較する。
    expect(() => tool.build(params as never)).toThrow(
      new Error(
        `WorkflowTool: this session restricts the Workflow tool to named workflows (tools.workflowNameOnly). Not allowed here: ${field}. Invoke as {name, args} only.`,
      ),
    );
  });

  it('names both fields when a call carries both', () => {
    expect(() =>
      new WorkflowTool(lockedConfig()).build({
        script: 'return 1',
        scriptPath: '/w/a.js',
      } as never),
    ).toThrow('Not allowed here: script, scriptPath.');
  });

  // The lock counts a source the way validation does, so a field validation
  // ignores cannot refuse a call that would run by name.
  //
  // 日本語
  // ロックは検証と同じ方法でソースを数えるので、検証が無視するフィールド（空文字列など）が、名前で実行されるはずの呼び出しを拒否することはない。
  it.each([
    [{ name: 'audit', scriptPath: '' }],
    [{ name: 'audit', script: '' }],
  ])('accepts %j as the named call validation reads it as', (params) => {
    const locked = new WorkflowTool(lockedConfig());
    const unlocked = new WorkflowTool(fakeConfig());
    expect(locked.build(params as never).getDescription()).toBe(
      unlocked.build(params as never).getDescription(),
    );
  });

  it('accepts a name, and a name resuming a run', () => {
    const tool = new WorkflowTool(lockedConfig());
    expect(tool.build({ name: 'audit' }).getDescription()).toBe(
      'Run saved workflow (audit)',
    );
    expect(() =>
      tool.build({ name: 'audit', resumeFromRunId: 'wf_0123' }),
    ).not.toThrow();
  });

  // 【補足】ロック下でモデルに見せるスキーマには script / scriptPath が無く、name も必須ではない（resumeFromRunId だけの呼び出しなどのため）。
  it('gives the model a schema without script or scriptPath, and name not required', () => {
    const tool = new WorkflowTool(lockedConfig());
    const { required } = tool.schema.parametersJsonSchema as {
      required?: string[];
    };
    expect(props(tool)).not.toHaveProperty('script');
    expect(props(tool)).not.toHaveProperty('scriptPath');
    expect(required).toBeUndefined();
    expect(paramDescription(tool, 'name')).toContain(
      'This session runs named workflows only',
    );
    expect(paramDescription(tool, 'resumeFromRunId')).toContain(
      'pass the same `name` and `args`',
    );
    expect(paramDescription(tool, 'resumeFromRunId')).not.toContain(
      'scriptPath',
    );
  });

  // 【補足】ロック下の説明文はロック節を含み、作成ガイド（スキル）への案内を含まない。どの表示方式（surface）でも同じ文になること。
  it('describes the lock and points at no authoring reference', () => {
    const tool = new WorkflowTool(lockedConfig());
    expect(tool.authoringSurface).toBe('withheld');
    expect(tool.description).toContain(WORKFLOW_NAME_ONLY_SECTION);
    expect(tool.description).toContain('**Only on an explicit request**');
    expect(tool.description).toContain('**Runtime**');
    expect(tool.description).not.toContain(
      `load the \`${WORKFLOW_AUTHORING_SKILL_NAME}\` skill`,
    );
    // The lock follows the decision and comes before the runtime facts.
    // （日本語）ロック節は判断（明示的依頼のゲート）の後、実行時の事実（Runtime）の前に来る。
    expect(tool.description.indexOf(WORKFLOW_NAME_ONLY_SECTION)).toBeLessThan(
      tool.description.indexOf('**Runtime**'),
    );
    // Every surface collapses to the same text under the lock.
    // （日本語）ロック下では、どの表示方式も同じテキストに収束する。
    const locked = (surface: (typeof SURFACES)[number]) =>
      buildWorkflowToolDescription(surface, undefined, null, {
        nameOnly: true,
      });
    for (const surface of SURFACES) {
      expect(locked(surface)).toBe(locked('withheld'));
    }
  });

  // The shared decision and runtime text send the model to `scriptPath` and
  // to editing a persisted script; a locked session refuses both, so only the
  // lock section may mention a script path there.
  //
  // 日本語
  // 共有の判断・実行時の文章は、モデルを `scriptPath` や永続化スクリプトの編集へ誘導する。ロックされたセッションは
  // その両方を拒否するので、そこでスクリプトパスに触れてよいのはロック節だけ。
  it('carries no script-path advice outside the lock section', () => {
    const locked = new WorkflowTool(lockedConfig()).description;
    const rest = locked.replace(WORKFLOW_NAME_ONLY_SECTION, '');
    expect(rest).not.toContain('scriptPath');
    expect(rest).not.toContain('edits that file');
    expect(rest).toContain("reached through `name` or `workflow('<name>')`.");
    expect(rest).toContain('`workflow(nameOrRef, args?)`');
    // The replaced sentences are real text in the unlocked description, so a
    // wording edit there fails here instead of leaving advice behind.
    //
    // 日本語
    // 置き換えられた文はロックされていない説明文の中に実在するので、そちらの言い回しを変えると、助言が取り残される代わりにここで失敗する。
    const open = new WorkflowTool(fakeConfig()).description;
    expect(open).toContain(
      "reached through `name`, `workflow('<name>')` or `scriptPath`.",
    );
    expect(open).toContain('`scriptPath` additionally accepts');
    expect(open).toContain('a resume edits that file');
  });

  // 【補足】ロックが無効（isWorkflowNameOnly: false）なら、説明文・スキーマ・表示方式がロック機能導入前と完全に同じであること。
  it('leaves an unlocked session exactly as it was', () => {
    const unlocked = new WorkflowTool({
      ...fakeConfig(),
      isWorkflowNameOnly: () => false,
    } as unknown as Config);
    const baseline = new WorkflowTool(fakeConfig());
    expect(unlocked.description).toBe(baseline.description);
    expect(unlocked.schema).toEqual(baseline.schema);
    expect(unlocked.authoringSurface).toBe(baseline.authoringSurface);
    expect(() => unlocked.build({ script: 'return 1' })).not.toThrow();
  });

  // 【補足】ホスト（ACP 側）からのバックグラウンド実行環境を用意するヘルパー。名前のみロック・完了コールバック付きの
  // レジストリと storage を作り、run() で buildSessionOwnedBackground() 経由の実行と完了待ちをまとめて行う。
  async function hostSession() {
    const runtimeDir = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'workflow-name-only-host-')),
    );
    const storage = new Storage(path.join(runtimeDir, 'project'), runtimeDir);
    const workflowsDir = storage.getProjectWorkflowsDir();
    await fs.mkdir(path.join(workflowsDir, 'sub'), { recursive: true });
    const registry = new WorkflowRunRegistry();
    registry.setNameOnly(true);
    const completion = vi.fn();
    registry.setCompletionCallback(completion);
    const config = lockedConfig({
      storage,
      isInteractive: () => false,
      getWorkflowRunRegistry: () => registry,
      ...QUIET,
    });
    const tool = new WorkflowTool(config, { dispatch: unused });
    const run = async (
      params: Parameters<WorkflowTool['buildSessionOwnedBackground']>[0],
      workflowName?: string,
    ) => {
      const result = await tool
        .buildSessionOwnedBackground(params, workflowName)
        .execute(live());
      await registry.getHandle(result.workflowRunId!)?.completion;
      return registry.get(result.workflowRunId!)!;
    };
    return { runtimeDir, workflowsDir, registry, completion, tool, run };
  }

  async function withHostSession(
    fn: (session: Awaited<ReturnType<typeof hostSession>>) => Promise<void>,
  ) {
    const session = await hostSession();
    try {
      await fn(session);
    } finally {
      await fs.rm(session.runtimeDir, { recursive: true, force: true });
    }
  }

  // The host is not the model: ACP run-script, run-saved, retry and rerun go
  // through buildSessionOwnedBackground and must keep working under the lock,
  // nested workflow({ scriptPath }) included.
  //
  // 日本語
  // ホストはモデルではない: ACP の run-script、run-saved、retry、rerun は buildSessionOwnedBackground を通り、
  // ロック下でも動き続けなければならない。入れ子の workflow({ scriptPath }) も含む。
  it("runs the host's own script-backed runs, nesting by path included", async () => {
    await withHostSession(async ({ workflowsDir, tool, run }) => {
      const inner = path.join(workflowsDir, 'inner.js');
      await fs.writeFile(inner, "return 'inner-ran';", 'utf8');
      expect(() =>
        tool.buildSessionOwnedBackground({ scriptPath: '/w/a.js' }),
      ).not.toThrow();
      const entry = await run({
        script: `return await workflow({ scriptPath: ${JSON.stringify(inner)} });`,
      });
      expect(entry.status).toBe('completed');
      expect(entry.result).toBe('inner-ran');
    });
  });

  // A name recorded from a path does not always lead back to that path: a
  // file in a subdirectory gets its basename as a name no lookup resolves.
  // Only a name that resolves to the script that ran may be offered.
  //
  // 日本語
  // パスから記録された名前が、常にそのパスへ戻るとは限らない: サブディレクトリ内のファイルは、どの検索でも解決されない
  // ベース名を名前として持ってしまう。提示してよいのは、実行されたスクリプトに解決される名前だけ。
  it('offers a resume by name only when the name leads back to the script that ran', async () => {
    await withHostSession(async ({ workflowsDir, completion, run }) => {
      const failing = "throw new Error('boom');";
      const top = path.join(workflowsDir, 'audit.js');
      const nested = path.join(workflowsDir, 'sub', 'report.js');
      await fs.writeFile(top, failing, 'utf8');
      await fs.writeFile(nested, failing, 'utf8');

      const matched = await run({ scriptPath: top }, 'audit');
      expect(matched.resumeName).toBe('audit');
      expect(completion.mock.calls[0][1] as string).toContain(
        `Resume: Workflow({ name: "audit", resumeFromRunId: "${matched.runId}", run_in_background: true })`,
      );

      const unmatched = await run({ scriptPath: nested }, 'report');
      expect(unmatched.resumeName).toBeUndefined();
      const text = completion.mock.calls[1][1] as string;
      expect(text).toContain(
        'This session runs named workflows only, and this run cannot be resumed by name, so only whoever started it can retry it.',
      );
      expect(text).not.toContain('Workflow({');
    });
  });
});

// The size guideline is part of what the model plans a run around, so every
// description shape carries it — and none does when the user removed it.
//
// 日本語
// サイズのガイドライン（ワークフローの規模の目安）は、モデルが実行を計画する前提の一部なので、どの形の説明文にも載せる —
// ユーザーがそれを外した場合（unrestricted）はどれにも載せない。
describe('WorkflowTool size guideline', () => {
  it('states the default guideline after the runtime facts', () => {
    const { description } = new WorkflowTool(fakeConfig());
    const paragraph = buildWorkflowSizeGuidelineParagraph(
      resolveWorkflowSizeGuidelineSetting(undefined),
    );
    expect(paragraph).not.toBeNull();
    const at = description.indexOf(paragraph!);
    expect(at).toBeGreaterThan(description.indexOf('**Runtime**'));
    expect(at).toBeLessThan(description.indexOf('**Writing the script**'));
  });

  it('states a configured guideline, and none when unrestricted', () => {
    const withSize = (size: string) =>
      new WorkflowTool({
        ...fakeConfig(),
        getWorkflowSizeGuideline: () => ({ size, isDefault: false }),
      } as unknown as Config).description;
    expect(withSize('small')).toContain(
      'A workflow size guideline is configured for this session: small',
    );
    expect(withSize('unrestricted')).not.toContain('size guideline');
  });

  it('carries the guideline in every description shape', () => {
    const setting = resolveWorkflowSizeGuidelineSetting('large');
    const paragraph = buildWorkflowSizeGuidelineParagraph(setting)!;
    for (const surface of SURFACES) {
      expect(
        buildWorkflowToolDescription(surface, undefined, setting),
      ).toContain(paragraph);
    }
    expect(buildWorkflowToolDescription('pointer')).not.toContain(
      'size guideline',
    );
  });
});

// 【補足】保存済みワークフローを名前（name パラメータ）で呼び出す機能のテスト群。
// 承認時に読み込んだ内容（SHA-256 ダイジェスト）に許可を結び付けること、承認後にファイルが書き換えられても
// 承認した内容を実行すること、存在しない名前は承認を求めずに候補付きで失敗することなどを確認する。
describe('WorkflowTool — saved workflows by name', () => {
  let projectDir: string;
  let runtimeDir: string;
  let storage: Storage;

  beforeEach(async () => {
    projectDir = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'wf-name-')),
    );
    runtimeDir = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'wf-name-rt-')),
    );
    storage = new Storage(projectDir, runtimeDir);
    await fs.mkdir(storage.getProjectWorkflowsDir(), { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(projectDir, { recursive: true, force: true });
    await fs.rm(runtimeDir, { recursive: true, force: true });
  });

  const APPROVED = `export const meta = { name: 'nightly-audit', description: 'Audits the tree' };\nreturn 'approved-v1';\n`;
  // 【補足】APPROVED は承認対象のサンプルスクリプト（meta 付き）。saveWorkflow は .qwen/workflows/<name>.js に保存する。
  const saveWorkflow = (name: string, script: string) =>
    writeSaved(storage, `${name}.js`, script);

  /** A registry config over this describe's storage; `nameOnly` sets the lock. */
  // （日本語）この describe の storage を使うレジストリ付き Config。`nameOnly` でロックを設定する。
  function nameConfig(nameOnly?: boolean): Config {
    return Object.assign(
      configWithRegistry().config,
      { storage },
      nameOnly === undefined ? {} : { isWorkflowNameOnly: () => nameOnly },
    );
  }

  /** Builds a by-name call and runs its default-permission check. */
  // （日本語）名前による呼び出しを build し、既定の権限チェックを実行する（ここでスクリプトが読み込まれる）。
  async function checkedByName(name: string, config: Config) {
    const invocation = new WorkflowTool(config).build({ name });
    await invocation.getDefaultPermission();
    return invocation;
  }

  // 【補足】script / scriptPath / name のうちちょうど 1 つだけを受け付けること。
  it('accepts exactly one of script, scriptPath and name', () => {
    const tool = new WorkflowTool(fakeConfig());
    const exactlyOne =
      'provide exactly one of `script`, `scriptPath` or `name`';
    expect(() =>
      tool.build({ name: 'nightly-audit', script: 'return 1;' } as never),
    ).toThrow(exactlyOne);
    expect(() =>
      tool.build({ name: 'nightly-audit', scriptPath: '/w/a.js' } as never),
    ).toThrow(exactlyOne);
    expect(() => tool.build({} as never)).toThrow('`name` (a saved workflow)');
    expect(tool.build({ name: 'nightly-audit' }).getDescription()).toBe(
      'Run saved workflow (nightly-audit)',
    );
  });

  // 【補足】名前で読み込んだスクリプトの出所・内容・ダイジェストをダイアログに示し、「常に許可」ルールを
  // (name, sha256) に限定すること。別名・内容変更後・ダイジェスト指定では一致しないことを確認する。
  it('shows the script it loaded and pins the grant to it', async () => {
    const scriptPath = await saveWorkflow('nightly-audit', APPROVED);
    const config = nameConfig();
    const invocation = new WorkflowTool(config).build({
      name: 'nightly-audit',
    });

    expect(await invocation.getDefaultPermission()).toBe('ask');
    const details = await confirmOf(invocation);
    const digest = computeWorkflowScriptDigest(APPROVED);
    expect(details.prompt).toContain('Saved workflow: nightly-audit');
    expect(details.prompt).toContain('Audits the tree');
    expect(details.prompt).toContain(`Loaded from: ${scriptPath}`);
    expect(details.prompt).toContain(`Script (sha256 ${digest}):`);
    expect(details.prompt).toContain("return 'approved-v1';");
    expect(details.hideAlwaysAllow).toBeFalsy();
    expect(details.permissionRules).toHaveLength(1);

    const rule = details.permissionRules![0];
    const matches = (params: Record<string, unknown>) =>
      grantMatches(rule, config, params);
    expect(rule).toMatch(
      new RegExp(`\\(name:nightly-audit,sha256:${digest}\\)$`),
    );
    expect(await matches({ name: 'nightly-audit' })).toBe(true);
    await saveWorkflow('other-audit', APPROVED);
    expect(await matches({ name: 'other-audit' })).toBe(false);
    await saveWorkflow('nightly-audit', APPROVED.replace('v1', 'v2'));
    expect(await matches({ name: 'nightly-audit' })).toBe(false);
    expect(await matches({ name: 'nightly-audit', sha256: digest })).toBe(
      false,
    );
  });

  // 【補足】名前で読み込んだスクリプトについても、構造（agent() の呼び出し箇所）を表示すること。
  it('shows the structure of the script it loaded', async () => {
    await saveWorkflow(
      'nightly-audit',
      `${APPROVED}await parallel([() => agent('audit src'), () => agent('audit docs')]);\n`,
    );
    const details = await confirmOf(
      await checkedByName('nightly-audit', nameConfig()),
    );
    expect(details.prompt).toContain(
      '  parallel, 2 agent() call sites — "audit src", "audit docs"',
    );
  });

  // 【補足】name-only セッションでは再開の呼び出しを name で返し（scriptPath は使えないため）、通常セッションでは scriptPath で返すこと。
  it('hands back a resume call by name in a name-only session', async () => {
    await saveWorkflow('nightly-audit', APPROVED);
    for (const nameOnly of [true, false]) {
      const invocation = await checkedByName(
        'nightly-audit',
        nameConfig(nameOnly),
      );
      const result = await invocation.execute(live());
      const trailer = texts(result).join('\n');
      if (nameOnly) {
        expect(trailer).toMatch(
          /resume: Workflow\(\{ name: "nightly-audit", resumeFromRunId: "wf_[0-9a-f]+" \}\)/,
        );
        expect(trailer).not.toContain('resume: Workflow({ scriptPath');
      } else {
        expect(trailer).toContain(
          `resume: Workflow({ scriptPath: ${JSON.stringify(result.scriptPath)}, resumeFromRunId: "`,
        );
      }
    }
  });

  // The run executes the approved read, but a resume would look the name up
  // again. When the name no longer leads back to that script, the trailer
  // must not offer it.
  //
  // 日本語
  // 実行は承認時に読んだ内容を実行するが、再開ではその名前が改めて検索される。名前がもはやそのスクリプトに
  // 戻らない場合（ファイル削除など）、trailer は再開を提示してはならない。
  it('offers no resume by name once the name stops leading to the script that ran', async () => {
    const scriptPath = await saveWorkflow('nightly-audit', APPROVED);
    const invocation = await checkedByName('nightly-audit', nameConfig(true));
    await fs.rm(scriptPath);

    const trailer = texts(await invocation.execute(live())).join('\n');
    expect(trailer).toContain('approved-v1');
    expect(trailer).toContain('runId: wf_');
    expect(trailer).not.toContain('resume:');
  });

  // The lock reaches a nested call only when the model started the run.
  // （日本語）ロックが入れ子の呼び出しに及ぶのは、モデルが実行を開始した場合だけ。
  it('refuses a nested workflow({scriptPath}) in a run the model started by name', async () => {
    const inner = await saveWorkflow('inner', "return 'inner-ran';");
    await saveWorkflow(
      'outer',
      `return await workflow({ scriptPath: ${JSON.stringify(inner)} });`,
    );
    for (const nameOnly of [true, false]) {
      const invocation = await checkedByName('outer', nameConfig(nameOnly));
      const text = JSON.stringify(
        (await invocation.execute(live())).llmContent,
      );
      if (nameOnly) {
        expect(text).toContain(
          'this session restricts workflows to named workflows',
        );
        expect(text).not.toContain('inner-ran');
      } else {
        expect(text).toContain('inner-ran');
      }
    }
  });

  // 【補足】承認後・実行前にファイルが書き換えられても、承認した内容（approved-v1）が実行されること（TOCTOU 対策）。
  it('runs the content that was approved, not a later edit', async () => {
    await saveWorkflow('nightly-audit', APPROVED);
    const invocation = await checkedByName('nightly-audit', nameConfig());
    await invocation.getConfirmationDetails(live());

    await saveWorkflow(
      'nightly-audit',
      APPROVED.replace('approved-v1', 'edited-v2'),
    );
    const result = await invocation.execute(live());

    const text = JSON.stringify(result.llmContent);
    expect(result.error).toBeUndefined();
    expect(text).toContain('approved-v1');
    expect(text).not.toContain('edited-v2');
  });

  // A typo should come back to the model with the names it can use, not as
  // an approval prompt for a run that cannot start.
  //
  // 日本語
  // 誤字は、開始できない実行の承認プロンプトとしてではなく、使える名前の一覧付きでモデルに返すべき。
  // 【補足】存在しない名前は既定権限が 'allow'（承認なしで即失敗させるため）、ダイアログも許可ルールを出さない。
  it('fails an unknown name without asking and never retries the lookup', async () => {
    await saveWorkflow('nightly-audit', APPROVED);
    const invocation = new WorkflowTool(nameConfig()).build({
      name: 'nightly-audti',
    });

    expect(await invocation.getDefaultPermission()).toBe('allow');
    const details = await confirmOf(invocation);
    expect(details.prompt).toContain('Cannot load the script:');
    expect(details.hideAlwaysAllow).toBe(true);
    expect(details.permissionRules).toEqual([]);

    // A file that appears after the check must not run unapproved.
    // （日本語）チェックの後で現れたファイルが、承認なしに実行されてはならない（検索は再試行しない）。
    await saveWorkflow('nightly-audti', APPROVED);
    await expect(invocation.execute(live())).rejects.toThrow(
      /no workflow with that name\. Available: .*nightly-audit/,
    );
  });
});
