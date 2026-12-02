/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { FunctionDeclaration } from '@google/genai';
import { sanitizeName } from '@qwen-code/qwen-code-core/agents/team/teamHelpers.js';
import {
  isChildSessionRun,
  parseChildRun,
  type ChildSessionRun,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-child-run-record.js';
import { isTerminalRunState } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-record.js';
import { managedChildTaskId } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-projection.js';
import {
  memberPlanModeRequired,
  hostedOpenTeamChainMember,
  teamMemberPreamble,
} from './hosted-member-chain.js';
import type { HostedChildAgentSession } from './hosted-child-agent-session.js';
import {
  decodeChildLaunchEnvelope,
  encodeChildLaunchEnvelope,
  MANAGED_CHILD_LIMITS,
  type ChildLaunchEnvelope,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-child-operations.js';
import { escapeXml } from '@qwen-code/qwen-code-core/utils/xml.js';
import {
  assertManagedSessionDomainEnabled,
  ManagedSessionRecordError,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { ManagedSessionConflictError } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import type {
  CommittedExtensionOperation,
  ManagedSessionActor,
  ManagedSessionCommand,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import type {
  ManagedSessionDomain,
  ManagedSessionDurableRef,
  ManagedSessionKey,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import {
  MANAGED_TEAM_LEADER,
  MANAGED_TEAM_LIMITS,
  parseTeamState,
  parseTeamTask,
  parseTeamPlan,
  type TeamPlan,
  type TeamPlanDecision,
  type TeamState,
  type TeamTask,
  type TeamTaskStatus,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-team-record.js';
import {
  teamJoinBody,
  teamLifecycleBody,
  teamOpenBody,
  teamPlanOpenBody,
  teamPlanDecisionBody,
  teamPlanWithdrawBody,
  teamTaskOpenBlockers,
  teamTaskOpenBody,
  teamTaskRevisionBody,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-team-operations.js';
import { stripAnsiAndControl } from '@qwen-code/qwen-code-core/utils/textUtils.js';
import {
  HostedChildChains,
  givenWorkThisTurn,
  hasCompletedRun,
  hostedMemberView,
  hostedNeverStarted,
  isEndedMember,
  isRunningMember,
  neverStartedAction,
  neverStartedClause,
  outboundChildMessages,
  type HostedMemberView,
} from './hosted-member-chain.js';

// H4e-b1 of #12827: the lead Session's team funnel. The lead alone writes
// its team: the roster and lifecycle (team_state) and the board
// (team_task), each verb validating against the committed records and
// committing through one serial chain under command ids derived from the
// tool call, so a replayed call finds what it committed and adds nothing
// twice. Members are H4b child agents; this funnel only names them. See
// docs/design/2026-10-10-managed-agent-team-lead-runtime.md. H4e-b2 reads
// each member through its continuation chain: the roster names the
// chain's first run, and the member is the chain's head (see
// docs/design/2026-10-11-managed-agent-team-mailbox.md).
//
// 日本語
// #12827 の H4e-b1: リード（lead、チームを率いる親）セッションのチーム用ファネル（funnel、書き込みの
// 単一窓口）。チームに書き込むのはリードだけ: 名簿とライフサイクル（team_state）、タスクボード
// （team_task）。各操作（verb）はコミット済みレコードに対して検証し、ツール呼び出しから導出した
// コマンド ID で 1 本の直列チェーンを通してコミットする。そのため再生（replay）された呼び出しは
// 自分がコミットしたものを見つけ、何も二重に追加しない。メンバーは H4b の子エージェントで、
// このファネルはメンバーに名前を付けるだけ。docs/design/2026-10-10-managed-agent-team-lead-runtime.md
// を参照。H4e-b2 では各メンバーを継続チェーン（continuation chain）経由で読む: 名簿はチェーンの
// 最初の実行（run）を指し、メンバーの実体はチェーンの先頭（head、最新の継続）である
// （docs/design/2026-10-11-managed-agent-team-mailbox.md を参照）。

// 【補足】このファイルの役割: Hosted リードセッションのチーム機能（team_create / team_delete /
// request_shutdown / task_create / task_update / task_list / team_plan_approval ツール）の
// ツール定義・引数検証・実行・耐久コミットを担う HostedTeamSession クラスと関連ヘルパー。
// 主な呼び出し元:
//   - hosted-harness-session/session-open.ts: セッションごとに new HostedTeamSession(...) を作成
//   - hosted-workspace-tool-turn.ts: ツール一覧への広告（HOSTED_TEAM_TOOLS）、引数検証
//     （hostedTeamArgumentError）、ツール実行の振り分け
//   - hosted-child-agent-session.ts: 子エージェントのチーム所属判定（hostedTeamMembership）
// 関連: hosted-member-chain.ts（メンバーの継続チェーンの読み取り）、core の managed-team-record.ts /
// managed-team-operations.ts（レコード形式と、コミット本文の生成・検証）。

/** The narrow authority/resource pair a HostedTeamSession commits through. （HostedTeamSession がコミットに使う、権威（authority）とリソースの最小限の組。） */
// 【補足】ManagedSession 全体ではなく必要なメソッドだけをインターフェースにしている（テストで差し替えやすい）。
// Java のインターフェース分離原則と同じ発想。TypeScript は構造的型付けなので、同じ形を持つ
// オブジェクトなら明示的に implements しなくても代入できる。
export interface HostedTeamStore {
  readonly authority: {
    extensionRecord(
      domain: ManagedSessionDomain,
      recordId: string,
    ): { readonly record: unknown; readonly revision: number } | undefined;
    extensionRecordsInDomain(
      domain: ManagedSessionDomain,
    ): ReadonlyArray<{ readonly record: unknown }>;
    committedExtensionOperation(
      operation: string,
      commandId: string,
    ): CommittedExtensionOperation | undefined;
    commitExtensionRecord(
      command: ManagedSessionCommand,
      request: {
        readonly domain: ManagedSessionDomain;
        readonly record: unknown;
      },
      actor: ManagedSessionActor,
    ): Promise<unknown>;
  };
  readonly resources: {
    publish(kind: string, bytes: Buffer): Promise<ManagedSessionDurableRef>;
    read(ref: ManagedSessionDurableRef): Promise<Buffer>;
  };
}

/** A model-facing refusal: the call answers with it and commits nothing. （モデル向けの拒否: 呼び出しはこのメッセージで応答し、何もコミットしない。） */
// 【補足】ツール実行側（hosted-workspace-tool-turn.ts）は instanceof で判別し、メッセージを
// ツールエラーとしてモデルに返す。それ以外の例外は内部エラー扱いになる。
export class HostedTeamRefusal extends Error {}

/**
 * The stop a lead tool requests of a member's head. A user's H4f cancel
 * commits the same revision (H4e-b3 decision 10), so the lead's request
 * goes through the child funnel, never through this funnel's store: the
 * two funnels each own their writes chain. A lane whose Shell profile
 * suppresses child agents attaches no such funnel; the team surface
 * there is read-only, and a member it may carry refuses shutdowns. The
 * command id a `request_shutdown` stop commits under names the call that
 * asked, so an interrupted turn's recovery tells it apart from someone
 * else's stop.
 *
 * 日本語
 * リード用ツールがメンバーの先頭（head）に要求する停止。ユーザーによる H4f の取り消しも同じ
 * リビジョンをコミットする（H4e-b3 の決定 10）ので、リードの要求はこのファネルのストアではなく
 * 子エージェント用ファネルを通る: 2 つのファネルはそれぞれ自分の書き込みチェーンを所有する。
 * Shell プロファイルが子エージェントを抑止するレーン（lane）では、そのようなファネルは接続されない。
 * そこではチーム機能は読み取り専用で、持っているかもしれないメンバーへの停止要求は拒否される。
 * `request_shutdown` による停止がコミットされるコマンド ID は要求した呼び出しを指すので、
 * 中断された Turn の回復処理は、それを他者による停止と区別できる。
 *
 * 【補足】sendToChild はメンバーへのメッセージ送信（継続の起動）、requestStop は子実行の停止要求。
 * どちらも hosted-child-agent-session.ts の HostedChildAgentSession が実装を提供する。
 */
export interface HostedTeamStops {
  sendToChild?: HostedChildAgentSession['sendToChild'];
  requestStop(
    childRunId: string,
    evidence?: { readonly operation: string; readonly commandId: string },
  ): Promise<void>;
}

/** The Legacy board tools' schema bounds, in characters. （旧来（Legacy）のボード系ツールのスキーマ上限。単位は文字数。） */
export const SUBJECT_CHARS = 200;
export const DESCRIPTION_CHARS = 10_000;
export const ACTIVE_FORM_CHARS = 200;
export const TASK_STATUSES = ['pending', 'in_progress', 'completed', 'deleted'];
// 【補足】metadata のキーとして拒否する名前。プロトタイプ汚染（prototype pollution、
// オブジェクトの共通プロトタイプを書き換える攻撃）を防ぐため。
const UNSAFE_METADATA_KEYS = ['__proto__', 'constructor', 'prototype'];
// 【補足】チームのコミットはすべて信頼された入口（trusted_entry）としてセッション権威に記録する。
const TRUSTED: ManagedSessionActor = { class: 'trusted_entry' };

// 【補足】メンバーが提出した計画（plan）を表示・承認・却下するツールの宣言。
// プラン承認機能が有効なときだけ広告される（hosted-workspace-tool-turn.ts の teamPlanAdmissionsEnabled）。
export const HOSTED_TEAM_PLAN_TOOL: FunctionDeclaration = {
  name: 'team_plan_approval',
  description:
    'Show a member plan, or approve or reject it after its run settles. Decisions continue the member with the quoted plan.',
  parametersJsonSchema: {
    type: 'object',
    properties: {
      request_id: { type: 'string' },
      action: { type: 'string', enum: ['approve', 'reject', 'show'] },
      message: {
        type: 'string',
        description: 'Feedback, at most 4096 UTF-8 bytes.',
      },
    },
    required: ['request_id', 'action'],
    additionalProperties: false,
  },
};

// 【補足】メンバーへのメッセージ配信時の文脈。closing はチームが閉鎖中か、childWorkspaces は
// 子エージェントが独自ワークスペースを持つか。【推測】配信可否や文面の分岐に使われる。
export interface HostedTeamDeliveryContext {
  readonly closing: boolean;
  readonly childWorkspaces?: boolean;
}

// 【補足】計画の承認/却下をメンバーに伝える継続プロンプトを作る。計画とフィードバックは
// XML エスケープして <plan>/<feedback> タグに入れ、メンバー側で指示と混同されないようにする。
export function teamPlanInstruction(
  plan: string,
  decision: TeamPlanDecision,
  feedback: string,
): string {
  return `Your plan was ${decision}. ${decision === 'approved' ? 'Carry out the plan.' : 'Revise the plan and call exit_plan_mode again.'}\n<plan>\n${escapeXml(plan)}\n</plan>\n<feedback>${escapeXml(feedback)}</feedback>`;
}

/** The largest feedback a decision may carry, escaped at its worst. （決定が持てる最大のフィードバックを、エスケープ後に最も大きくなる形で表したもの。） */
// 【補足】`"` は XML エスケープで 1 バイトから 6 バイトの `&quot;` に膨らむ（膨張率が最大の文字の一つ）。
// それを上限 4096 バイト分並べ、却下時フィードバックの最悪ケースのサイズ見積もりに使う。
const PLAN_FEEDBACK_RESERVE = '"'.repeat(4096);

/**
 * A plan over its continuation bound is refused with its size and the
 * room left, both in envelope bytes: the plan as XML-escaped and then
 * JSON-encoded inside the prompt, and the bound less the envelope with an
 * empty plan. Both escapes map code point by code point and the plan sits
 * between newlines, so its bytes add exactly to the empty-plan envelope:
 * the plan fits exactly when the first figure is at most the second.
 *
 * 日本語
 * 継続（continuation）の上限を超える計画は、そのサイズと残り容量を添えて拒否される。どちらも
 * エンベロープ（envelope、子エージェント起動データ）のバイト数で表す: 前者はプロンプト内で
 * XML エスケープ後に JSON エンコードされた計画のサイズ、後者は上限から空の計画でのエンベロープを
 * 引いたもの。どちらのエスケープもコードポイント単位で写像され、計画は改行の間に置かれるので、
 * 計画のバイト数は空計画エンベロープにちょうど加算される: 前者が後者以下のときに限り計画は収まる。
 *
 * 【補足】戻り値はモデルに返す拒否メッセージ（「必要バイト数」と「収まるバイト数」を含む）。
 * JSON.stringify の結果から両端の引用符 2 バイトを引いて、計画本体のバイト数を求めている。
 */
function planBoundRefusal(
  launch: ChildLaunchEnvelope,
  preamble: string,
  plan: string,
): string {
  const refusal =
    'Plan exceeds its continuation envelope including escaped feedback reserve (byte_limit)';
  let fixed: number;
  try {
    fixed = encodeChildLaunchEnvelope({
      ...launch,
      prompt:
        preamble + teamPlanInstruction('', 'rejected', PLAN_FEEDBACK_RESERVE),
    }).byteLength;
  } catch (cause) {
    if (!(cause instanceof ManagedSessionRecordError)) throw cause;
    // No plan fits: there is no room to name, so no size to shorten to.
    // どんな計画も収まらない: 示せる残り容量が無いので、短縮目標のサイズも示さない。
    return `${refusal}.`;
  }
  const needed = Buffer.byteLength(JSON.stringify(escapeXml(plan)), 'utf8') - 2;
  return `${refusal}: it needs ${needed} bytes after XML and JSON escaping and ${MANAGED_CHILD_LIMITS.maxEnvelopeBytes - fixed} fit. Shorten it and call exit_plan_mode again.`;
}

// 【補足】リードセッションのモデルに提示するチーム系ツールの宣言（Function Calling 用 JSON Schema）。
// description はモデルへの指示文そのものなので変更しないこと。ツールの意味:
//   - team_create: チーム作成（1 セッションにつき同時に 1 チーム）
//   - team_delete: チーム削除（実行中メンバーがいれば拒否）
//   - request_shutdown: メンバーの停止
//   - task_create / task_update / task_list: 共有タスクボードの操作と一覧（メンバー状態も表示）
export const HOSTED_TEAM_TOOLS: readonly FunctionDeclaration[] = [
  {
    name: 'team_create',
    description:
      "Create this Session's team: named child agents (members) and a shared task board. A Session leads one team at a time. Spawn members with the agent tool's name parameter, keep the work on the board with task_create, task_update and task_list, and delete the team with team_delete once its members have finished.",
    parametersJsonSchema: {
      type: 'object',
      properties: {
        team_name: {
          type: 'string',
          description:
            'The team name; it is lowercased, and runs of other characters become single hyphens.',
        },
      },
      required: ['team_name'],
      additionalProperties: false,
    },
  },
  {
    name: 'team_delete',
    description:
      "Delete this Session's team. Refused while a member is still running: stop it first with request_shutdown and wait until task_list shows it ended.",
    parametersJsonSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'request_shutdown',
    description:
      'Stop a team member: its current run settles as if its task were cancelled, and it is not asked. A member that already finished is not touched: it takes no work unless you send it some. Delete the team with team_delete once task_list shows every member ended.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        to: {
          type: 'string',
          description: 'The name of the team member to stop.',
        },
      },
      required: ['to'],
      additionalProperties: false,
    },
  },
  {
    name: 'task_create',
    description:
      'Create a pending task on the team board. Members are not told about board changes: give a member its work in its launch prompt or with send_message to its name, which continues a member that has finished.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        subject: {
          type: 'string',
          maxLength: SUBJECT_CHARS,
          description: 'Short title for the task.',
        },
        description: {
          type: 'string',
          maxLength: DESCRIPTION_CHARS,
          description: 'Detailed description of the task.',
        },
        activeForm: {
          type: 'string',
          maxLength: ACTIVE_FORM_CHARS,
          description: 'Present tense label for UI (e.g., "Running tests").',
        },
        metadata: {
          type: 'object',
          description: 'Optional arbitrary metadata.',
        },
      },
      required: ['subject', 'description'],
      additionalProperties: false,
    },
  },
  {
    name: 'task_update',
    description:
      'Update a board task: status, owner, subject, description, active form, metadata and dependencies. Set status to "deleted" to remove it. A task in progress needs an owner: "leader", a member that is still running and not being stopped, or a member you gave work with send_message earlier in this turn. A member that completed work can otherwise be the owner only of a completed task, so a task whose owner has finished moves to another open status only with a new owner or new work sent first. Dependencies only grow, and a completed or deleted blocker stops blocking. Members are not told about the update: to give a member new work, send_message it the work by name first, then update the task in the same turn.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        taskId: {
          type: 'string',
          description: 'Number of the task to update, as "3" or "#3".',
        },
        status: {
          type: 'string',
          enum: TASK_STATUSES,
          description: 'New task status.',
        },
        owner: {
          type: 'string',
          description:
            'New owner: "leader" or a member name. Set to an empty string to unassign.',
        },
        subject: {
          type: 'string',
          maxLength: SUBJECT_CHARS,
          description: 'Updated task title.',
        },
        description: {
          type: 'string',
          maxLength: DESCRIPTION_CHARS,
          description: 'Updated task description.',
        },
        activeForm: {
          type: 'string',
          maxLength: ACTIVE_FORM_CHARS,
          description: 'Present tense label for UI.',
        },
        metadata: {
          type: 'object',
          description: 'Metadata to merge. Set a key to null to delete it.',
        },
        addBlocks: {
          type: 'array',
          items: { type: 'string' },
          description: 'Numbers of the tasks this task blocks.',
        },
        addBlockedBy: {
          type: 'array',
          items: { type: 'string' },
          description: 'Numbers of the tasks that block this task.',
        },
      },
      required: ['taskId'],
      additionalProperties: false,
    },
  },
  {
    name: 'task_list',
    description:
      'List the team board, optionally filtered, followed by each member with the state of its current run, which is its newest one that did not fail to start (and why a failed or cancelled run ended), its task id while it can still take work, and a newer continuation that never started, with the messages that did not reach it. Address a member with send_message to its name.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['pending', 'in_progress', 'completed'],
          description: 'Filter by task status.',
        },
        owner: {
          type: 'string',
          description: 'Filter by owner name.',
        },
        blockedBy: {
          type: 'string',
          description: 'Filter for tasks still blocked by this task number.',
        },
      },
      additionalProperties: false,
    },
  },
];

export const HOSTED_TEAM_TOOL_NAMES: readonly string[] = HOSTED_TEAM_TOOLS.map(
  (tool) => tool.name!,
);

// 【補足】ツールごとに許可される引数キー。これ以外のキーは hostedTeamArgumentError で拒否される。
const ALLOWED_KEYS: Readonly<Record<string, readonly string[]>> = {
  team_create: ['team_name'],
  team_delete: [],
  task_create: ['subject', 'description', 'activeForm', 'metadata'],
  task_update: [
    'taskId',
    'status',
    'owner',
    'subject',
    'description',
    'activeForm',
    'metadata',
    'addBlocks',
    'addBlockedBy',
  ],
  task_list: ['status', 'owner', 'blockedBy'],
  request_shutdown: ['to'],
  team_plan_approval: ['request_id', 'action', 'message'],
};

// 【補足】1 行テキストの検証: 空白のみでない、最大文字数以内、ANSI エスケープや制御文字（改行含む）を
// 含まない。問題があればエラーメッセージ、なければ undefined を返す。
function lineError(
  value: unknown,
  label: string,
  maxChars: number,
): string | undefined {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > maxChars ||
    stripAnsiAndControl(value) !== value
  )
    return `${label} must be one line of at most ${maxChars} characters.`;
  return undefined;
}

// 【補足】プレーンオブジェクト（{} リテラル相当で、プロトタイプが Object.prototype）かを判定する型ガード。
// 戻り値型 `value is ...` により、true のとき呼び出し側で value の型が絞り込まれる。
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

/**
 * The argument shape of one team tool call, checked before the batch runs:
 * a malformed call refuses the batch, while what the committed team and
 * board decide answers the call alone when it runs.
 *
 * 日本語
 * チーム系ツール呼び出し 1 件の引数の形を、バッチ実行前に検査する: 形の崩れた呼び出しはバッチ全体を
 * 拒否させる。一方、コミット済みのチームやボードの状態による判断は、実行時にその呼び出しだけに応答する。
 *
 * 【補足】呼び出し元: hosted-workspace-tool-turn.ts のツール呼び出し検証。戻り値はエラー文字列か undefined。
 * `ALLOWED_KEYS[toolName]!` の `!` は非 null アサーション（呼び出し側がチーム系ツール名だけを渡す前提）。
 */
export function hostedTeamArgumentError(
  toolName: string,
  args: Record<string, unknown>,
): string | undefined {
  const unsupported = Object.keys(args).find(
    (key) => !ALLOWED_KEYS[toolName]!.includes(key),
  );
  if (unsupported !== undefined)
    return `Hosted ${toolName} received unsupported argument ${JSON.stringify(unsupported)}.`;
  if (toolName === 'team_plan_approval') {
    if (typeof args['request_id'] !== 'string' || !args['request_id'])
      return 'request_id must be a nonempty string.';
    if (!['approve', 'reject', 'show'].includes(args['action'] as string))
      return 'action must be approve, reject or show.';
    if (
      args['message'] !== undefined &&
      (typeof args['message'] !== 'string' ||
        Buffer.byteLength(args['message'], 'utf8') > 4096)
    )
      return 'message must be at most 4096 UTF-8 bytes.';
  }
  if (toolName === 'team_create') {
    if (typeof args['team_name'] !== 'string')
      return 'team_name must be a string.';
    return undefined;
  }
  if (toolName === 'task_create' || toolName === 'task_update') {
    if (toolName === 'task_create' || args['subject'] !== undefined) {
      const error = lineError(args['subject'], 'subject', SUBJECT_CHARS);
      if (error) return error;
    }
    if (
      (toolName === 'task_create' || args['description'] !== undefined) &&
      (typeof args['description'] !== 'string' ||
        args['description'].length > DESCRIPTION_CHARS)
    )
      return `description must be a string of at most ${DESCRIPTION_CHARS} characters.`;
    if (args['activeForm'] !== undefined) {
      const error = lineError(
        args['activeForm'],
        'activeForm',
        ACTIVE_FORM_CHARS,
      );
      if (error) return error;
    }
    if (args['metadata'] !== undefined && !isPlainObject(args['metadata']))
      return 'metadata must be an object.';
  }
  if (toolName === 'task_update') {
    if (typeof args['taskId'] !== 'string') return 'taskId must be a string.';
    if (
      args['status'] !== undefined &&
      !TASK_STATUSES.includes(args['status'] as string)
    )
      return `status must be one of ${TASK_STATUSES.join(', ')}.`;
    if (args['owner'] !== undefined && typeof args['owner'] !== 'string')
      return 'owner must be a string.';
    for (const key of ['addBlocks', 'addBlockedBy']) {
      const value = args[key];
      if (
        value !== undefined &&
        (!Array.isArray(value) ||
          value.length > MANAGED_TEAM_LIMITS.maxBlockers ||
          value.some((each) => typeof each !== 'string'))
      )
        return `${key} must be an array of at most ${MANAGED_TEAM_LIMITS.maxBlockers} task numbers.`;
    }
  }
  if (toolName === 'task_list') {
    if (
      args['status'] !== undefined &&
      !['pending', 'in_progress', 'completed'].includes(
        args['status'] as string,
      )
    )
      return 'status must be pending, in_progress or completed.';
    for (const key of ['owner', 'blockedBy'])
      if (args[key] !== undefined && typeof args[key] !== 'string')
        return `${key} must be a string.`;
  }
  if (toolName === 'request_shutdown' && typeof args['to'] !== 'string')
    return 'to must be a string.';
  return undefined;
}

// 【補足】レコードの JSON の SHA-256。コミットコマンドの contentDigest に使う。
function digest(record: unknown): string {
  return createHash('sha256').update(JSON.stringify(record)).digest('hex');
}

/** A Legacy task number, as "3" or "#3". （旧来形式のタスク番号。"3" または "#3" の形。） */
// 【補足】正の整数（先頭 0 なし、安全な整数範囲）でなければ HostedTeamRefusal でモデルに拒否を返す。
function taskNumber(raw: string): number {
  const id = raw.trim().replace(/^#/, '');
  if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id)))
    throw new HostedTeamRefusal(
      `Invalid task ID "${raw}". Task IDs must be positive integers.`,
    );
  return Number(id);
}

// 【補足】子実行（child run）がどのチームのどのメンバー名で所属しているか。
export interface HostedTeamMembership {
  readonly teamId: string;
  readonly teamName: string;
  readonly name: string;
}

/** A team is open while active, or closing until it is deleted. （チームは active の間、または削除されるまでの closing の間は「開いている」。） */
function isOpenTeam(team: TeamState): boolean {
  return team.lifecycle !== 'deleted';
}

/** The roster entry naming one child run, among a Session's team records. （セッションのチームレコードの中から、ある子実行を指す名簿エントリを探す。） */
// 【補足】削除済みチームも含めて探す（admits が常に true）。呼び出し元: hosted-child-agent-session.ts、
// hosted-workspace-tool-turn.ts、および本クラスの membership()。
export function hostedTeamMembership(
  teams: ReadonlyArray<{ readonly record: unknown }>,
  childRunId: string,
): HostedTeamMembership | undefined {
  return membershipAmong(teams, childRunId, () => true);
}

// 【補足】admits を満たすチームの中から、名簿の childRunId（チェーンの最初の実行）が一致するメンバーを探す。
function membershipAmong(
  teams: ReadonlyArray<{ readonly record: unknown }>,
  childRunId: string,
  admits: (team: TeamState) => boolean,
): HostedTeamMembership | undefined {
  for (const entry of teams) {
    const team = parseTeamState(entry.record);
    if (!admits(team)) continue;
    const member = team.members.find((each) => each.childRunId === childRunId);
    if (member !== undefined)
      return { teamId: team.teamId, teamName: team.name, name: member.name };
  }
  return undefined;
}

// 【補足】リードセッション 1 つにつき 1 インスタンス（session-open.ts で生成し session.teams に保持）。
// 責務: チーム系ツールの実行、team_state / team_task レコードの読み取りと耐久コミット、
// メンバー（子エージェント）の状態表示、計画（plan）の承認フロー。
// writes は書き込みを直列化するための Promise チェーン。新しい書き込みは前の書き込みの完了後に
// 実行される（Java の単一スレッド Executor に相当する仕組みを Promise で実現）。
export class HostedTeamSession {
  private writes: Promise<void> = Promise.resolve();

  constructor(
    private readonly store: HostedTeamStore,
    private readonly key: ManagedSessionKey,
    private readonly stops?: HostedTeamStops,
  ) {}

  // 【補足】teamId のチームレコードを読み、解析して返す（無ければ undefined）。
  team(teamId: string): TeamState | undefined {
    const existing = this.store.authority.extensionRecord('team_state', teamId);
    return existing === undefined ? undefined : parseTeamState(existing.record);
  }

  /** The lead's one open team: active, or closing until it is deleted. （リードが持つ唯一の開いたチーム: active、または削除されるまでの closing。） */
  openTeam(): TeamState | undefined {
    return this.store.authority
      .extensionRecordsInDomain('team_state')
      .map((entry) => parseTeamState(entry.record))
      .find(isOpenTeam);
  }

  /** The member a child run joined as, in any team of this Session. （このセッションのいずれかのチームで、子実行が参加しているメンバー。） */
  membership(childRunId: string): HostedTeamMembership | undefined {
    return hostedTeamMembership(
      this.store.authority.extensionRecordsInDomain('team_state'),
      childRunId,
    );
  }

  /**
   * H4e-b2 decision 2: a member read through its continuation chain. The
   * roster entry names the chain's first run; the member is the chain's
   * head, the newest continuation that did not prove it never started.
   * A caller reading several members passes one index for all of them.
   *
   * 日本語
   * H4e-b2 の決定 2: メンバーは継続チェーン経由で読む。名簿エントリはチェーンの最初の実行を指し、
   * メンバーの実体はチェーンの先頭（「一度も開始しなかった」と証明されていない最新の継続）である。
   * 複数メンバーを読む呼び出し側は、全員に対して 1 つの索引（chains）を渡す（毎回作り直さないため）。
   */
  memberView(
    rootChildRunId: string,
    chains: HostedChildChains = this.chains(),
  ): HostedMemberView {
    return hostedMemberView(chains, rootChildRunId);
  }

  /**
   * Whether a call committed any part of its team write before its Turn
   * died: the interrupted Turn's settlement must not answer such a call
   * as one that never ran. H4e-b3 decision 14's stop evidence is keyed to
   * the call that requested it — `shutdown:${callKey}` — never to the
   * member-head bit, so a stop someone else requested is not credited to
   * a call that never ran, and the keyed evidence survives a continuation
   * that later never started.
   *
   * 日本語
   * ある呼び出しが、Turn が死ぬ前にチームへの書き込みの一部でもコミットしたかどうか: 中断された Turn の
   * 確定処理は、そのような呼び出しを「一度も実行されなかった」として応答してはならない。H4e-b3 の決定 14
   * の停止の証拠は、それを要求した呼び出し — `shutdown:${callKey}` — をキーにしており、メンバー先頭の
   * フラグには紐づけない。そのため他者が要求した停止が、実行されなかった呼び出しの手柄にされることはなく、
   * キー付きの証拠は、後で一度も開始しなかった継続があっても残る。
   *
   * 【補足】ツールごとに、その呼び出しのコマンド ID（callKey から導出）で記録されたコミットが
   * あるかを committed() で調べる。呼び出し元は中断 Turn の回復処理（hosted-runtime-recovery.ts）。
   */
  committedBy(toolName: string, callKey: string): boolean {
    if (toolName === 'team_plan_approval')
      return (
        this.committed('decideTeamPlan', callKey) !== undefined ||
        this.plans().some(
          (plan) =>
            this.committed(
              'withdrawTeamPlan',
              `decision:${callKey}:${plan.requestId}`,
            ) !== undefined,
        )
      );
    if (toolName === 'request_shutdown') {
      return (
        this.committed('commitChildRunRecord', `shutdown:${callKey}`) !==
          undefined ||
        this.plans().some(
          (plan) =>
            this.committed(
              'withdrawTeamPlan',
              `shutdown:${callKey}:${plan.requestId}`,
            ) !== undefined,
        )
      );
    }
    // 【補足】その他のツールは、(操作名, コマンド ID) の候補一覧のいずれかがコミット済みかで判定する。
    // task_update は依存関係の追加で最大 maxBlockers+1 回コミットしうるので、連番付きの候補を並べる。
    // `readonly [string, string]` はタプル型（要素数と各位置の型が固定された配列）。
    const commands: ReadonlyArray<readonly [string, string]> =
      toolName === 'team_create'
        ? [['createTeam', callKey]]
        : toolName === 'task_create'
          ? [['createTeamTask', callKey]]
          : toolName === 'team_delete'
            ? [
                ['deleteTeam', `${callKey}:closing`],
                ['deleteTeam', `${callKey}:deleted`],
                ...this.plans().map(
                  (plan) =>
                    [
                      'withdrawTeamPlan',
                      `delete:${callKey}:${plan.requestId}`,
                    ] as const,
                ),
              ]
            : toolName === 'task_update'
              ? Array.from(
                  { length: MANAGED_TEAM_LIMITS.maxBlockers + 1 },
                  (_, place) =>
                    ['updateTeamTask', `${callKey}:${place + 1}`] as const,
                )
              : [];
    return commands.some(
      ([operation, commandId]) =>
        this.committed(operation, commandId) !== undefined,
    );
  }

  /**
   * Runs one team tool call against the committed team and board and
   * answers its text; a refusal throws HostedTeamRefusal and commits
   * nothing. `callKey` is the call's replay-stable key.
   *
   * 日本語
   * チーム系ツール呼び出し 1 件を、コミット済みのチームとボードに対して実行し、その応答テキストを返す。
   * 拒否の場合は HostedTeamRefusal を投げ、何もコミットしない。`callKey` は再生しても変わらない
   * 呼び出しのキー。
   *
   * 【補足】すべて serial() で直列化され、ツール名ごとに private メソッドへ振り分ける。
   * 呼び出し元: hosted-workspace-tool-turn.ts のチーム系ツール実行部。
   */
  run(
    toolName: string,
    args: Record<string, unknown>,
    callKey: string,
    /**
     * H4e-b2 decision 7: the current Turn's call-key prefix,
     * `${promptKey}:`. The tool turn, the one production caller, always
     * passes it; a caller outside a model Turn has no work given in one.
     *
     * 日本語
     * H4e-b2 の決定 7: 現在の Turn の呼び出しキー接頭辞 `${promptKey}:`。唯一の本番の呼び出し元である
     * ツール Turn は必ずこれを渡す。モデル Turn の外の呼び出し元は、Turn 内で仕事を与えることがない。
     * 【補足】task_update で「この Turn 内で send_message により仕事を与えたメンバー」を判定するのに使う。
     */
    turnPrefix?: string,
    delivery: HostedTeamDeliveryContext = { closing: false },
  ): Promise<string> {
    return this.serial(() => {
      switch (toolName) {
        case 'team_plan_approval':
          return this.decidePlan(callKey, args, delivery);
        case 'team_create':
          return this.createTeam(callKey, args['team_name'] as string);
        case 'team_delete':
          return this.deleteTeam(callKey);
        case 'task_create':
          return this.createTask(callKey, args);
        case 'task_update':
          return this.updateTask(callKey, args, turnPrefix);
        case 'task_list':
          return Promise.resolve(this.listTasks(args));
        case 'request_shutdown':
          return this.requestShutdown(callKey, args['to'] as string);
        default:
          throw new Error(`${toolName} is not a team tool.`);
      }
    });
  }

  /**
   * The team checks of a new member, before its launch commits anything:
   * the open team must be active, and the sanitized name new to its
   * roster, which must still have room. Returns the member it would be.
   *
   * 日本語
   * 新メンバーの起動が何かをコミットする前に行うチーム側の検査: 開いたチームが active であること、
   * サニタイズ後の名前が名簿で未使用であること、名簿にまだ空きがあること。なるはずのメンバーを返す。
   *
   * 【補足】呼び出し元: hosted-workspace-tool-turn.ts（agent ツールに name 引数が付いたとき）。
   * 予約名 'leader'（MANAGED_TEAM_LEADER）と 'parent' は使えない。
   */
  admitMember(rawName: string): HostedTeamMembership {
    const team = this.openTeam();
    if (team === undefined)
      throw new HostedTeamRefusal(
        'Hosted child agent name joins the team, and this Session has none. Create one with team_create first, or omit name to launch an unnamed child agent.',
      );
    if (team.lifecycle !== 'active')
      throw new HostedTeamRefusal(
        `Team "${team.name}" is closing and takes no new members. Finish it with team_delete.`,
      );
    const name = sanitizeName(rawName);
    if (!name)
      throw new HostedTeamRefusal(
        `Teammate name "${rawName}" sanitizes to an empty string. Choose a name with at least one alphanumeric character.`,
      );
    if (name === MANAGED_TEAM_LEADER)
      throw new HostedTeamRefusal(
        `"${MANAGED_TEAM_LEADER}" is reserved for the team leader. Choose a different teammate name.`,
      );
    // H4e-b3 decision 7: `parent` is how a member addresses its leader, so
    // no member may take the word other members address their leader with.
    // H4e-b3 の決定 7: `parent` はメンバーがリーダーを宛先にするときの名前なので、他のメンバーが
    // リーダーを呼ぶのに使う語をメンバー名にすることはできない。
    if (name === 'parent')
      throw new HostedTeamRefusal(
        `"parent" is reserved for the Session that accepts the members' messages. Choose a different teammate name.`,
      );
    if (name.length > MANAGED_TEAM_LIMITS.maxNameLength)
      throw new HostedTeamRefusal(
        `Teammate name "${name}" is longer than ${MANAGED_TEAM_LIMITS.maxNameLength} characters.`,
      );
    if (team.members.some((member) => member.name === name))
      throw new HostedTeamRefusal(
        `A teammate named "${name}" already exists in this team (existing: ${team.members.map((member) => member.name).join(', ')}). Choose a different name.`,
      );
    if (team.members.length >= MANAGED_TEAM_LIMITS.maxMembers)
      throw new HostedTeamRefusal(
        `Team "${team.name}" already has ${MANAGED_TEAM_LIMITS.maxMembers} members. A member keeps its place after it ends, so no more can join.`,
      );
    return { teamId: team.teamId, teamName: team.name, name };
  }

  /**
   * The roster join that follows a member's launch. A committed join is
   * the replay; a run that ended first never joins, and the ended run is
   * returned for the call to answer with.
   *
   * 日本語
   * メンバー起動の後に続く、名簿への参加（join）。コミット済みの参加があれば再生とみなす。先に終了した
   * 実行は参加しないので、その終了済み実行を返し、呼び出しはそれをもとに応答する。
   *
   * 【補足】戻り値はユニオン型 `{ joined: true } | { ended: ChildSessionRun }`。呼び出し側は
   * `'ended' in result` のように判別する。
   */
  join(params: {
    readonly teamId: string;
    readonly name: string;
    readonly childRunId: string;
    readonly planModeRequired?: boolean;
  }): Promise<{ readonly joined: true } | { readonly ended: ChildSessionRun }> {
    return this.serial(async () => {
      const commandId = `${params.childRunId}:join`;
      if (this.committed('joinTeam', commandId) !== undefined)
        return { joined: true };
      try {
        await this.commit(
          'team_state',
          teamJoinBody(this.team(params.teamId)!, {
            name: params.name,
            childRunId: params.childRunId,
            planModeRequired: params.planModeRequired ?? false,
          }),
          'joinTeam',
          commandId,
        );
      } catch (cause) {
        // The relay runs on its own, so the run can end at any moment
        // before the join; the authority then refuses it, as it admits
        // only a live run to the roster.
        // 中継（relay）は独立して動くので、実行は参加の前のどの時点でも終了しうる。その場合、権威は
        // 生きている実行しか名簿に入れないため参加を拒否する。
        const child = this.childRun(params.childRunId);
        if (child !== undefined && isTerminalRunState(child.run.state))
          return { ended: child };
        throw cause;
      }
      return { joined: true };
    });
  }

  // 【補足】ここから計画（plan）承認フロー。plan モード必須のメンバーは exit_plan_mode で計画を提出し、
  // リードが team_plan_approval で承認/却下する。計画は 'team_plan' ドメインのレコードで、
  // requestId（提出呼び出しのコマンド ID）で識別される。

  // 【補足】requestId の計画レコードを読む（無ければ undefined）。
  plan(requestId: string): TeamPlan | undefined {
    const record = this.store.authority.extensionRecord('team_plan', requestId);
    return record === undefined ? undefined : parseTeamPlan(record.record);
  }

  // 【補足】全計画（teamId 指定時はそのチームの計画だけ）を返す。
  plans(teamId?: string): TeamPlan[] {
    return this.store.authority
      .extensionRecordsInDomain('team_plan')
      .map((entry) => parseTeamPlan(entry.record))
      .filter((plan) => teamId === undefined || plan.teamId === teamId);
  }

  // 【補足】team_plan_approval の action='show' 用。計画本文とフィードバックを耐久ストアから読み、
  // メンバー名・リビジョン・状態とともに整形して返す。
  async showPlan(requestId: string): Promise<string> {
    const plan = this.plan(requestId);
    if (plan === undefined)
      throw new HostedTeamRefusal(`No plan ${requestId}.`);
    const feedback =
      plan.feedbackRef === null
        ? ''
        : (await this.store.resources.read(plan.feedbackRef)).toString('utf8');
    return `Plan ${requestId}, member ${plan.member}, revision ${plan.planRevision}: ${plan.decision ?? plan.run.state}\n${(await this.store.resources.read(plan.planRef)).toString('utf8')}${feedback ? `\nFeedback: ${feedback}` : ''}`;
  }

  // 【補足】メンバー（子エージェント）からの計画提出を受け付ける。
  // 呼び出し元: hosted-session-command-session.ts（子の exit_plan_mode をリードに中継する処理）。
  // 手順:
  //   1. 同じ commandId の計画が既にあれば、その応答を返す（再生）。置き換え（supersede）途中の
  //      証拠があれば finishSupersede で完了させる。
  //   2. 提出者が active チームの、実行中・未停止のメンバー先頭であり、plan モード必須であることを確認。
  //   3. 計画を却下した場合の継続プロンプト（最大フィードバック込み）が起動エンベロープの上限に
  //      収まるか事前に確認し、収まらなければサイズを添えて拒否する。
  //   4. 計画本文を公開し、同じメンバーの待機中の古い計画を取り下げ（withdraw）てから、
  //      リビジョンを 1 つ進めた新しい計画をコミットする。
  submitPlan(
    commandId: string,
    childRunId: string,
    text: string,
  ): Promise<string> {
    return this.serial(async () => {
      const prior = this.plan(commandId);
      if (prior !== undefined) return this.submissionAnswer(prior);
      const superseded = this.supersededPlan(commandId);
      if (superseded !== undefined)
        return this.finishSupersede(commandId, superseded, text);
      assertManagedSessionDomainEnabled('team_plan');
      const chains = this.chains();
      const member = hostedOpenTeamChainMember(
        this.store.authority.extensionRecordsInDomain('team_state'),
        chains,
        childRunId,
      );
      if (member === undefined || member.team.lifecycle !== 'active')
        throw new HostedTeamRefusal(
          'Plan submission requires an active team membership.',
        );
      const view = hostedMemberView(chains, member.rootChildRunId);
      if (
        !isRunningMember(view) ||
        view.stopping ||
        view.head?.childRunId !== childRunId
      )
        throw new HostedTeamRefusal(
          'Only the running, unstopped member head may submit a plan.',
        );
      if (
        !member.team.members.find((entry) => entry.name === member.name)!
          .planModeRequired
      )
        throw new HostedTeamRefusal(
          'This member does not require plan approval.',
        );
      if (!text.trim())
        throw new HostedTeamRefusal('A plan must not be empty.');
      const launch = decodeChildLaunchEnvelope(
        await this.store.resources.read(view.head.inputRef),
      );
      const preamble = teamMemberPreamble(
        { name: member.name, teamName: member.team.name },
        true,
      );
      try {
        encodeChildLaunchEnvelope({
          ...launch,
          prompt:
            preamble +
            teamPlanInstruction(text, 'rejected', PLAN_FEEDBACK_RESERVE),
        });
      } catch (cause) {
        if (!(cause instanceof ManagedSessionRecordError)) throw cause;
        throw new HostedTeamRefusal(planBoundRefusal(launch, preamble, text));
      }
      const planRef = await this.store.resources.publish(
        'managed-team-content',
        Buffer.from(text, 'utf8'),
      );
      // 【補足】await（公開）の間に状態が変わりうるので、提出者がまだ実行中の先頭かを再確認する関数。
      const checkHead = () => {
        const current = this.memberView(member.rootChildRunId);
        if (
          current.head?.childRunId !== childRunId ||
          !isRunningMember(current) ||
          current.stopping ||
          this.team(member.team.teamId)?.lifecycle !== 'active'
        )
          throw new HostedTeamRefusal(
            'The submitting member is no longer the running, unstopped head.',
          );
      };
      checkHead();
      const plans = this.plans(member.team.teamId).filter(
        (plan) => plan.member === member.name,
      );
      await this.withdrawPlans(
        member.team.teamId,
        member.name,
        `supersede:${commandId}`,
      );
      // A committed cancellation owes its successor even if the run settled.
      // Without that evidence this is still a fresh admission.
      // コミット済みの取り消し（取り下げ）は、実行が確定していても後継の計画を受け付ける義務を負う。
      // その証拠が無ければ、これはまだ新規の受付なので、もう一度先頭かを確認する。
      if (this.supersededPlan(commandId) === undefined) checkHead();
      const plan = teamPlanOpenBody({
        teamId: member.team.teamId,
        requestId: commandId,
        member: member.name,
        planRevision:
          Math.max(0, ...plans.map((entry) => entry.planRevision)) + 1,
        planRef,
      });
      await this.commit('team_plan', plan, 'submitTeamPlan', commandId);
      return this.submissionAnswer(plan);
    });
  }

  // 【補足】この commandId の提出によって取り下げられた（置き換えられた）計画のうち、
  // 最新リビジョンのものを返す。提出が途中で中断した場合の再開に使う。
  supersededPlan(commandId: string): TeamPlan | undefined {
    return this.plans()
      .filter(
        (plan) =>
          this.committed(
            'withdrawTeamPlan',
            `supersede:${commandId}:${plan.requestId}`,
          ) !== undefined,
      )
      .sort((a, b) => b.planRevision - a.planRevision)[0];
  }

  // 【補足】取り下げ済みの古い計画の次のリビジョンとして、新しい計画をコミットして置き換えを完了させる。
  // 既に同じかより新しいリビジョンがあれば、この提出は置き換えられたと応答する。
  private async finishSupersede(
    commandId: string,
    previous: TeamPlan,
    text: string,
  ): Promise<string> {
    const revision = previous.planRevision + 1;
    const newer = this.plans(previous.teamId).find(
      (plan) =>
        plan.member === previous.member && plan.planRevision >= revision,
    );
    if (newer !== undefined)
      return `This submission was superseded by plan ${newer.requestId} revision ${newer.planRevision}; it is not pending approval. End your turn.`;
    const planRef = await this.store.resources.publish(
      'managed-team-content',
      Buffer.from(text, 'utf8'),
    );
    const plan = teamPlanOpenBody({
      teamId: previous.teamId,
      member: previous.member,
      requestId: commandId,
      planRevision: revision,
      planRef,
    });
    await this.commit('team_plan', plan, 'submitTeamPlan', commandId);
    return this.submissionAnswer(plan);
  }

  private submissionAnswer(plan: TeamPlan): string {
    return `Your plan was submitted as revision ${plan.planRevision}. End your turn now; the leader's decision arrives as your next instruction.`;
  }

  // 【補足】チーム（member 指定時はそのメンバー）の待機中（waiting）の計画をすべて取り下げる。
  // team_plan ドメインが無効な環境では何もしない。コマンド ID は `${callKey}:${requestId}`。
  private async withdrawPlans(
    teamId: string,
    member: string | undefined,
    callKey: string,
  ): Promise<void> {
    try {
      assertManagedSessionDomainEnabled('team_plan');
    } catch (cause) {
      if (!(cause instanceof ManagedSessionRecordError)) throw cause;
      return;
    }
    for (const plan of this.plans(teamId)) {
      if (
        plan.run.state !== 'waiting' ||
        (member !== undefined && plan.member !== member)
      )
        continue;
      await this.commit(
        'team_plan',
        teamPlanWithdrawBody(plan),
        'withdrawTeamPlan',
        `${callKey}:${plan.requestId}`,
      );
    }
  }

  /** Recovery reads only this call's settlement and continuation, never another decision. （回復処理は、この呼び出し自身の確定と継続だけを読み、他の決定は決して読まない。） */
  // 【補足】呼び出し元: hosted-runtime-recovery.ts（中断した team_plan_approval 呼び出しの回復）。
  // この呼び出しがコミットした決定、または取り下げの証拠から、回復時の応答テキストを作る。
  async planDecisionEvidence(callKey: string): Promise<string | undefined> {
    const requestId = this.committed('decideTeamPlan', callKey);
    if (requestId === undefined) {
      const withdrawn = this.plans().filter(
        (plan) =>
          this.committed(
            'withdrawTeamPlan',
            `decision:${callKey}:${plan.requestId}`,
          ) !== undefined,
      );
      if (withdrawn.length === 0) return undefined;
      return withdrawn
        .map(
          (plan) =>
            `Plan ${plan.requestId} was withdrawn because ${plan.member} ended or was stopped.`,
        )
        .join('\n');
    }
    const plan = this.plan(requestId)!;
    const continued = this.committed('continueChildRun', callKey);
    if (continued !== undefined) {
      const run = this.childRun(continued)!;
      if (run.run.execution === 'not_started_proven')
        return `The decision on ${plan.member}'s plan ${requestId} revision ${plan.planRevision} was recorded (${plan.decision}), but its continuation never started. Send the decision again with send_message, quoting the plan (team_plan_approval action "show", request_id "${requestId}").`;
      return `The decision on ${plan.member}'s plan ${requestId} revision ${plan.planRevision} was recorded (${plan.decision}) and the member was continued.`;
    }
    return `The decision on ${plan.member}'s plan ${requestId} revision ${plan.planRevision} was recorded (${plan.decision}). The call stopped before ${plan.member} was continued; send the decision with send_message, quoting the plan (team_plan_approval with action "show", request_id "${requestId}" returns it).`;
  }

  // 【補足】team_plan_approval の実行。手順:
  //   1. この呼び出しの証拠（再生）があればそれを返す。引数を再検証し、'show' なら表示だけ。
  //   2. 計画が waiting でなければ現状を返す。メンバーが終了/停止中なら計画を取り下げて応答。
  //   3. チームが active、最新リビジョンの計画、メンバーの実行が確定済み（continuable）であることを確認。
  //   4. 決定を伝える継続プロンプトを作り、sendToChild を preflight（事前確認のみ）で呼んで送れるか確かめる。
  //   5. 先頭が変わっていないか再確認し、決定（decideTeamPlan）をコミットしてから、本番の sendToChild で
  //      メンバーを継続させる。結果は planDecisionEvidence で組み立てる。
  private async decidePlan(
    callKey: string,
    args: Record<string, unknown>,
    delivery: HostedTeamDeliveryContext,
  ): Promise<string> {
    const evidence = await this.planDecisionEvidence(callKey);
    if (evidence !== undefined) return evidence;
    const error = hostedTeamArgumentError('team_plan_approval', args);
    if (error !== undefined) throw new HostedTeamRefusal(error);
    const requestId = args['request_id'] as string;
    if (args['action'] === 'show') return this.showPlan(requestId);
    assertManagedSessionDomainEnabled('team_plan');
    const plan = this.plan(requestId);
    if (plan === undefined)
      throw new HostedTeamRefusal(`No plan ${requestId}.`);
    if (plan.run.state !== 'waiting')
      return `Plan ${requestId} is ${plan.decision ?? plan.run.state}.`;
    const team = this.team(plan.teamId)!;
    const member = team.members.find((entry) => entry.name === plan.member)!;
    const view = this.memberView(member.childRunId);
    if (isEndedMember(view) || view.stopping) {
      await this.withdrawPlans(team.teamId, member.name, `decision:${callKey}`);
      return `Plan ${requestId} was withdrawn because ${member.name} ended or was stopped.`;
    }
    if (team.lifecycle !== 'active')
      throw new HostedTeamRefusal('The team is not active.');
    if (
      this.plans(team.teamId).some(
        (entry) =>
          entry.member === member.name &&
          entry.planRevision > plan.planRevision,
      )
    )
      throw new HostedTeamRefusal(
        'Only the newest waiting plan may be decided.',
      );
    if (!view.continuable || view.head === undefined)
      throw new HostedTeamRefusal(`Decide after ${member.name}'s run settles.`);
    if (this.stops?.sendToChild === undefined)
      throw new HostedTeamRefusal(
        'This Session cannot continue a plan member.',
      );
    const feedback = (args['message'] as string | undefined) ?? '';
    const decision: TeamPlanDecision =
      args['action'] === 'approve' ? 'approved' : 'rejected';
    const text = teamPlanInstruction(
      (await this.store.resources.read(plan.planRef)).toString('utf8'),
      decision,
      feedback,
    );
    const route = {
      taskId: managedChildTaskId(this.key.sessionId, view.head.childRunId),
      text,
      messageId: `plan:${callKey}`,
      continuationRunId: callKey,
      executionCallId: callKey,
      ...delivery,
      continuationOnly: true,
      planDecision: { requestId, decision, childRunId: view.head.childRunId },
    };
    const feedbackRef = feedback
      ? await this.store.resources.publish(
          'managed-team-content',
          Buffer.from(feedback, 'utf8'),
        )
      : null;
    const preflight = await this.stops.sendToChild({
      ...route,
      preflight: true,
    });
    if (preflight.kind === 'refused')
      throw new HostedTeamRefusal(preflight.reason);
    const current = this.memberView(member.childRunId);
    if (
      !current.continuable ||
      current.head?.childRunId !== view.head.childRunId
    )
      throw new HostedTeamRefusal(`Decide after ${member.name}'s run settles.`);
    await this.commit(
      'team_plan',
      teamPlanDecisionBody(plan, decision, feedbackRef),
      'decideTeamPlan',
      callKey,
    );
    // The child chain rechecks after settlement; races return the split answer.
    // 子チェーン側は確定後に再確認する。競合した場合は「決定は記録したが継続は未実行」という分割された応答になる。
    await this.stops.sendToChild(route);
    return (await this.planDecisionEvidence(callKey))!;
  }

  // 【補足】team_create の実行。callKey をそのまま teamId に使うので、再生時は既存チームを返す。
  // 名前のサニタイズ・長さ確認、開いたチームが既に無いことを確認してから team_state をコミットする。
  private async createTeam(teamId: string, rawName: string): Promise<string> {
    if (this.committed('createTeam', teamId) !== undefined)
      return `Team "${this.team(teamId)!.name}" created.`;
    const name = sanitizeName(rawName);
    if (!name) throw new HostedTeamRefusal('Team name is required.');
    if (name.length > MANAGED_TEAM_LIMITS.maxNameLength)
      throw new HostedTeamRefusal(
        `Team name "${name}" is longer than ${MANAGED_TEAM_LIMITS.maxNameLength} characters.`,
      );
    if (this.openTeam() !== undefined)
      throw new HostedTeamRefusal(
        'A team is already active. Delete it before creating a new one.',
      );
    await this.commit(
      'team_state',
      teamOpenBody({ teamId, name, leadSessionId: this.key.sessionId }),
      'createTeam',
      teamId,
    );
    return `Team "${name}" created.`;
  }

  // 【補足】team_delete の実行。2 段階でコミットする:
  //   1. active → closing（実行中メンバーがいれば拒否）。コマンド ID は `${callKey}:closing`。
  //   2. 待機中の計画をすべて取り下げてから closing → deleted。コマンド ID は `${callKey}:deleted`。
  // 途中で中断しても、再生時にコミット済みの段階を飛ばして続きから実行できる。
  private async deleteTeam(callKey: string): Promise<string> {
    const deleted = this.committed('deleteTeam', `${callKey}:deleted`);
    if (deleted !== undefined)
      return `Team "${this.team(deleted)!.name}" deleted.`;
    // A call that already closed its team checked the members then.
    // 既にチームを閉鎖した呼び出しは、その時点でメンバーを確認済み。
    const closed = this.committed('deleteTeam', `${callKey}:closing`);
    const team = closed === undefined ? this.openTeam() : this.team(closed);
    if (team === undefined)
      throw new HostedTeamRefusal('No active team to delete.');
    let closing = team;
    if (closed === undefined) {
      // H4e-b2: a continued member runs in its chain's head.
      // H4e-b2: 継続されたメンバーは、そのチェーンの先頭（head）で実行されている。
      const chains = this.chains();
      const running = team.members
        .filter((member) =>
          isRunningMember(hostedMemberView(chains, member.childRunId)),
        )
        .map((member) => member.name);
      if (running.length > 0)
        throw new HostedTeamRefusal(
          `Team "${team.name}" still has running members: ${running.join(', ')}. Stop them with request_shutdown and wait until task_list shows them ended, then delete the team.`,
        );
      if (team.lifecycle === 'active') {
        closing = teamLifecycleBody(team, 'closing');
        await this.commit(
          'team_state',
          closing,
          'deleteTeam',
          `${callKey}:closing`,
        );
      }
    }
    await this.withdrawPlans(team.teamId, undefined, `delete:${callKey}`);
    await this.commit(
      'team_state',
      teamLifecycleBody(closing, 'deleted'),
      'deleteTeam',
      `${callKey}:deleted`,
    );
    return `Team "${team.name}" deleted.`;
  }

  /**
   * H4e-b3 decision 10: the lead stops a member. A running head takes the
   * same stop a user's H4f cancel commits — the member is never asked —
   * and the child result relay's stop arm settles it. Every answer reads
   * the head's state, so a re-driven call answers its committed stop
   * instead of committing a second one. A finished head is not touched:
   * it takes no work unless the lead sends it some.
   *
   * 日本語
   * H4e-b3 の決定 10: リードがメンバーを停止する。実行中の先頭には、ユーザーによる H4f の取り消しが
   * コミットするのと同じ停止が適用され（メンバーには尋ねない）、子の結果中継（child result relay）の
   * 停止処理がそれを確定させる。すべての応答は先頭の状態を読むので、再実行された呼び出しは 2 回目の
   * 停止をコミットせず、コミット済みの停止に基づいて応答する。完了済みの先頭には触れない:
   * リードが仕事を送らない限り、何も作業しないため。
   *
   * 【補足】checkWithdrawal は、実行中でも終了済みでもない（継続待ちの）メンバーに待機中の計画が
   * ある場合、team_plan ドメインが無効なら取り下げできないので拒否する事前確認。
   */
  private async requestShutdown(
    callKey: string,
    rawName: string,
  ): Promise<string> {
    const team = this.openTeam();
    if (team === undefined)
      throw new HostedTeamRefusal('No active team. Create a team first.');
    const name = sanitizeName(rawName);
    if (!name)
      throw new HostedTeamRefusal(
        `Teammate name "${rawName}" sanitizes to an empty string. Choose a name with at least one alphanumeric character.`,
      );
    const member = team.members.find((each) => each.name === name);
    if (member === undefined)
      throw new HostedTeamRefusal(
        `"${name}" is not a member of team "${team.name}".`,
      );
    let view = hostedMemberView(this.chains(), member.childRunId);
    const checkWithdrawal = () => {
      if (
        !isRunningMember(view) &&
        !isEndedMember(view) &&
        this.plans(team.teamId).some(
          (plan) => plan.member === name && plan.run.state === 'waiting',
        )
      ) {
        try {
          assertManagedSessionDomainEnabled('team_plan');
        } catch (cause) {
          if (!(cause instanceof ManagedSessionRecordError)) throw cause;
          throw new HostedTeamRefusal(
            `${name}'s waiting plan cannot be withdrawn while team_plan is disabled. No shutdown barrier was recorded; the plan can still be decided after reenablement.`,
          );
        }
      }
    };
    checkWithdrawal();
    await this.withdrawPlans(team.teamId, name, `shutdown:${callKey}`);
    if (isRunningMember(view) && !view.stopping && view.head !== undefined) {
      // A lane without the child funnel has nothing to stop through, and
      // can only carry members read-only; refusing here costs the merge
      // shape that attaches the surface without the funnel.
      // 子ファネルを持たないレーンには停止を通す手段が無く、メンバーは読み取り専用でしか扱えない。
      // ここで拒否する代償は、ファネル無しでチーム機能を接続する統合形（merge shape）に限られる。
      if (this.stops === undefined)
        throw new HostedTeamRefusal(
          `${name} cannot be stopped from this Session.`,
        );
      try {
        // The stop commits on the child funnel's chain, so a settlement
        // can beat the view it just read: the run ends without a stop
        // landing, and the winner's answer reads from the new state
        // rather than crashing as a conflict.
        // 停止は子ファネルのチェーン上でコミットされるので、直前に読んだ状態より先に確定（settle）が
        // 起こりうる: 停止が記録される前に実行が終わる。その場合は競合エラーで落とさず、
        // 新しい状態を読み直して応答する。
        await this.stops.requestStop(view.head.childRunId, {
          operation: 'commitChildRunRecord',
          commandId: `shutdown:${callKey}`,
        });
        return `${name} is being stopped. Delete the team once task_list shows it ended.`;
      } catch (cause) {
        if (!(cause instanceof ManagedSessionConflictError)) throw cause;
        view = hostedMemberView(this.chains(), member.childRunId);
        if (view.state === 'running' && !view.stopping) throw cause;
        checkWithdrawal();
      }
    }
    if (view.stoppingBeforeStart)
      return `${name} is already being stopped, before its latest continuation started: it may end without starting, and ${name} then goes back to its predecessor run. Check task_list once it settles; do not read the member as ended on this stop alone.`;
    if (view.stopping)
      return `${name} is already being stopped. Delete the team once task_list shows it ended.`;
    if (view.state === 'completed' && !view.stopRequestedCompletion)
      return `${name} has finished: it takes no work unless you send it some, so nothing needed stopping. Its run was not touched.`;
    const ended = view.stopRequestedCompletion
      ? 'completed after a stop was requested'
      : view.state === 'cancelled'
        ? 'was cancelled'
        : `has ${view.state}`;
    return `${name} ${ended}; there is nothing left to stop.`;
  }

  /**
   * H4e-b3 decision 9's composition rule, read through the open team:
   * whether a continuation of this member composes in plan mode.
   *
   * 日本語
   * 開いたチームを通して読む、H4e-b3 の決定 9 の構成規則: このメンバーの継続を plan モードで
   * 組み立てるかどうか。
   * 【補足】呼び出し元: hosted-workspace-tool-turn.ts（名前付き agent 起動が既に名簿に載っている
   * メンバーの再実行・リプレイのとき、起動プロンプトの前文に plan モードを反映するため）。
   */
  memberPlanMode(member: HostedTeamMembership): boolean {
    const team = this.team(member.teamId);
    if (team === undefined) return false;
    return memberPlanModeRequired(
      team,
      this.store.authority.extensionRecordsInDomain('team_plan'),
      member.name,
    );
  }

  private async createTask(
    callKey: string,
    args: Record<string, unknown>,
  ): Promise<string> {
    // The number is allocated only for a call that has not committed its
    // task, so a replay answers with the number it already took.
    // 番号はまだタスクをコミットしていない呼び出しにだけ割り当てるので、再生時は既に取った番号で応答する。
    // 【補足】新規番号はボード上の最大番号 + 1。taskId は `${teamId}#${number}`。説明と metadata は
    // 別リソースとして公開し、レコードからは参照（Ref）で指す。
    const created = this.committed('createTeamTask', callKey);
    if (created !== undefined) {
      const task = this.task(created);
      return `Task #${task.number} created: "${task.subject}"`;
    }
    const team = this.activeTeam();
    const number =
      Math.max(0, ...this.tasksOf(team.teamId).map((task) => task.number)) + 1;
    const metadata = metadataBytes(mergeMetadata({}, args['metadata']));
    const task = teamTaskOpenBody({
      teamId: team.teamId,
      taskId: `${team.teamId}#${number}`,
      number,
      subject: args['subject'] as string,
      descriptionRef: await this.publishText(args['description'] as string),
      activeForm: (args['activeForm'] as string | undefined) ?? null,
      metadataRef: await this.publishMetadata(metadata),
    });
    await this.commit('team_task', task, 'createTeamTask', callKey);
    return `Task #${number} created: "${task.subject}"`;
  }

  /**
   * One call commits the updated task, then one revision of each task it
   * now blocks, at fixed places in its plan. A replay skips the places
   * that committed and computes only the rest from the current records;
   * the call was validated before its first commit.
   *
   * 日本語
   * 1 回の呼び出しは、更新したタスクをコミットし、続いてこのタスクが新たにブロックする各タスクの
   * リビジョンを 1 つずつ、計画内の固定された位置（place）でコミットする。再生時はコミット済みの位置を
   * 飛ばし、残りだけを現在のレコードから計算する。呼び出しの検証は最初のコミットの前に済んでいる。
   *
   * 【補足】place 0 = 対象タスク自身、place 1.. = addBlocks の各タスク（addBlockedBy を追加）。
   * コマンド ID は `${callKey}:${place + 1}`。1 件でもコミット済みなら replaying とみなし、検証を省略する
   * （既に一部コミットした呼び出しを、後から変わった状態で拒否しないため）。
   */
  private async updateTask(
    callKey: string,
    args: Record<string, unknown>,
    turnPrefix: string | undefined,
  ): Promise<string> {
    const team = this.openTeam();
    if (team === undefined)
      throw new HostedTeamRefusal('No active team. Create a team first.');
    const board = new Map(
      this.tasksOf(team.teamId).map((task) => [task.number, task]),
    );
    const number = taskNumber(args['taskId'] as string);
    const deleting = args['status'] === 'deleted';
    const blocks = deleting
      ? []
      : ((args['addBlocks'] as string[] | undefined) ?? []).map(taskNumber);
    const blockedBy = deleting
      ? []
      : ((args['addBlockedBy'] as string[] | undefined) ?? []).map(taskNumber);
    const commandId = (place: number) => `${callKey}:${place + 1}`;
    const pending = [number, ...blocks]
      .map((_, place) => place)
      .filter(
        (place) =>
          this.committed('updateTeamTask', commandId(place)) === undefined,
      );
    const replaying = pending.length < blocks.length + 1;
    const owner =
      args['owner'] === undefined
        ? undefined
        : args['owner'] === ''
          ? null
          : sanitizeName(args['owner'] as string);
    if (!replaying)
      this.validateUpdate(
        team,
        board,
        number,
        args,
        owner,
        blocks,
        blockedBy,
        turnPrefix,
      );
    for (const place of pending) {
      const target = board.get(place === 0 ? number : blocks[place - 1]!)!;
      // Re-read: an earlier place of this call may have revised it.
      // 読み直す: この呼び出しの前の位置で、既にリビジョンが更新されている可能性があるため。
      const current = this.task(target.taskId);
      const revision =
        place > 0
          ? teamTaskRevisionBody(current, {
              addBlockedBy: [board.get(number)!.taskId],
            })
          : deleting
            ? teamTaskRevisionBody(current, { status: 'deleted' })
            : await this.updatedTask(current, args, owner, blockedBy, board);
      await this.commit(
        'team_task',
        revision,
        'updateTeamTask',
        commandId(place),
      );
    }
    const task = this.task(board.get(number)!.taskId);
    if (deleting) return `Task #${number} deleted.`;
    // H4e-b2 decision 7: the board is a record, never a delivery. The
    // answer never asks for a send outright: the launch prompt or a send
    // earlier in the Turn may already have given this work, and when such
    // a send exists it says so. A call that restates its task's owner and
    // status is not checked again, so the answer reads the member itself:
    // work that never arrived is asked for again, and a member that has
    // ended is never pointed to a send.
    //
    // 日本語
    // H4e-b2 の決定 7: ボードは記録であり、配信（delivery）ではない。応答は送信を直接求めることはしない:
    // 起動プロンプトや、この Turn の前のほうの送信が既にこの仕事を与えているかもしれず、そのような
    // 送信があればその旨を伝える。タスクの所有者と状態を言い直すだけの呼び出しは再検査されないので、
    // 応答はメンバー自身の状態を読む: 届かなかった仕事は再送を求め、終了したメンバーには送信を案内しない。
    // 【補足】`owner != null` は null と undefined の両方を除外する（!= は緩い比較）。
    let notice = '';
    const member =
      owner != null && owner !== MANAGED_TEAM_LEADER
        ? team.members.find((each) => each.name === owner)
        : undefined;
    if (member !== undefined && task.status !== 'completed') {
      const chains = this.chains();
      const view = hostedMemberView(chains, member.childRunId);
      const recorded = ` "${owner}" was not notified: task_update records the board only.`;
      if (view.stoppingBeforeStart) {
        notice = `${recorded} ${owner}'s latest continuation is being stopped before it started; if it ends without starting, ${owner} can take work again. Check task_list once it settles.`;
      } else if (isEndedMember(view)) {
        notice = `${recorded} ${owner} cannot take more work: it ${view.stopping ? 'is being stopped' : view.stopRequestedCompletion ? 'completed after a stop was requested' : `has ${view.state}`}.`;
      } else if (view.neverStarted !== undefined) {
        const neverStarted = hostedNeverStarted(
          view.neverStarted,
          this.messagesTo(view.neverStarted.childRunId),
        );
        notice = `${recorded} Its latest continuation ${neverStartedClause(neverStarted)}. ${neverStartedAction(neverStarted, member.name)}.`;
      } else if (
        turnPrefix !== undefined &&
        givenWorkThisTurn(
          chains,
          member.childRunId,
          outboundChildMessages(
            this.store.authority.extensionRecordsInDomain('session_message'),
          ),
          turnPrefix,
        )
      ) {
        notice = `${recorded} A send_message earlier in this turn gave ${owner} work; if it did not carry this task, give it with send_message to "${owner}".`;
      } else {
        notice = `${recorded} If ${owner} does not already have this work, give it with send_message to "${owner}".`;
      }
    }
    return (
      `Task #${number} updated (status: ${task.status}` +
      (task.owner ? `, owner: ${task.owner}` : '') +
      `).${notice}`
    );
  }

  /** Every refusal of a task_update, before its first commit. （task_update のすべての拒否判定。最初のコミットの前に行う。） */
  // 【補足】検査内容: 対象タスクの存在、自己参照の禁止、参照先タスクの存在、ブロッカー数の上限、
  // 依存関係の循環（dependencyCycle）、所有者名の妥当性、所有者の割り当て可否（assertOwner）、
  // in_progress には所有者が必須。削除（status='deleted'）なら存在確認だけで通す。
  private validateUpdate(
    team: TeamState,
    board: ReadonlyMap<number, TeamTask>,
    number: number,
    args: Record<string, unknown>,
    owner: string | null | undefined,
    blocks: readonly number[],
    blockedBy: readonly number[],
    turnPrefix: string | undefined,
  ): void {
    const live = (each: number) => {
      const task = board.get(each);
      return task !== undefined && task.status !== 'deleted';
    };
    if (!live(number))
      throw new HostedTeamRefusal(`Task #${number} not found.`);
    if (args['status'] === 'deleted') return;
    const task = board.get(number)!;
    if (blocks.includes(number) || blockedBy.includes(number))
      throw new HostedTeamRefusal(
        `Cannot update task #${number}: a task cannot block or be blocked by itself.`,
      );
    const missing = [...new Set([...blocks, ...blockedBy])]
      .filter((each) => !live(each))
      .sort((left, right) => left - right);
    if (missing.length > 0)
      throw new HostedTeamRefusal(
        `Cannot update task #${number}: referenced task${missing.length === 1 ? '' : 's'} ${missing.map((each) => `#${each}`).join(', ')} not found.`,
      );
    // The record bounds every task's stored blockers, deleted ones
    // included, so a call that would grow one past the bound is refused
    // here rather than by the commit.
    // レコードは各タスクが保存するブロッカー数（削除済みのものも含む）に上限を設けているので、
    // 上限を超えて増やす呼び出しは、コミット時ではなくここで拒否する。
    const crowded = [
      [number, blockedBy] as const,
      ...blocks.map((each) => [each, [number]] as const),
    ].find(
      ([each, added]) =>
        new Set([
          ...board.get(each)!.blockedBy,
          ...added.map((other) => board.get(other)!.taskId),
        ]).size > MANAGED_TEAM_LIMITS.maxBlockers,
    );
    if (crowded)
      throw new HostedTeamRefusal(
        `Cannot update task #${number}: task #${crowded[0]} would have more than ${MANAGED_TEAM_LIMITS.maxBlockers} blockers.`,
      );
    const cycle = dependencyCycle(board, number, blocks, blockedBy);
    if (cycle)
      throw new HostedTeamRefusal(
        `Cannot update task #${number}: this would create a dependency cycle (${cycle.map((each) => `#${each}`).join(' → ')}).`,
      );
    if (owner === '')
      throw new HostedTeamRefusal(
        `Cannot assign task #${number}: owner must include at least one letter, number, or hyphen.`,
      );
    const status =
      (args['status'] as TeamTaskStatus | undefined) ?? task.status;
    // A task keeps an owner whose run ended, so the lead can complete, edit
    // or delete it; a new owner is checked, and so is a kept owner when the
    // call moves the task to another open status, so a member that ended
    // never lands on open work.
    // タスクは実行が終了した所有者をそのまま保持するので、リードはそのタスクを完了・編集・削除できる。
    // 新しい所有者は検査し、保持された所有者も呼び出しがタスクを別の未完了状態に移すときは検査する。
    // これにより、終了したメンバーが未完了の仕事に割り当てられることはない。
    if (owner != null && owner !== task.owner) {
      this.assertOwner(team, owner, status === 'completed', turnPrefix);
    } else if (
      (owner === undefined || owner === task.owner) &&
      task.owner !== null &&
      status !== task.status &&
      status !== 'completed'
    ) {
      this.assertOwner(team, task.owner, false, turnPrefix, number);
    }
    if (
      status === 'in_progress' &&
      (owner === undefined ? task.owner : owner) === null
    )
      throw new HostedTeamRefusal(
        `Cannot move task #${number} to in_progress without an owner. Specify the "owner" parameter.`,
      );
  }

  /** The updated task's own revision; its metadata is merged first. （更新対象タスク自身の新リビジョン。metadata は先にマージする。） */
  // 【補足】引数で指定されたフィールドだけを更新する（undefined のフィールドは teamTaskRevisionBody が
  // 現状維持として扱う）。説明・metadata は新しいリソースとして公開し直す。
  private async updatedTask(
    task: TeamTask,
    args: Record<string, unknown>,
    owner: string | null | undefined,
    blockedBy: readonly number[],
    board: ReadonlyMap<number, TeamTask>,
  ): Promise<TeamTask> {
    const metadata =
      args['metadata'] === undefined
        ? undefined
        : metadataBytes(
            mergeMetadata(
              task.metadataRef === null
                ? {}
                : (JSON.parse(
                    (
                      await this.store.resources.read(task.metadataRef)
                    ).toString('utf8'),
                  ) as Record<string, unknown>),
              args['metadata'],
            ),
          );
    return teamTaskRevisionBody(task, {
      subject: args['subject'] as string | undefined,
      descriptionRef:
        args['description'] === undefined
          ? undefined
          : await this.publishText(args['description'] as string),
      activeForm: args['activeForm'] as string | undefined,
      metadataRef:
        metadata === undefined
          ? undefined
          : await this.publishMetadata(metadata),
      owner,
      status: args['status'] as TeamTaskStatus | undefined,
      addBlockedBy: blockedBy.map((each) => board.get(each)!.taskId),
    });
  }

  // 【補足】task_list の実行（書き込みなし）。出力は 3 部構成のテキスト:
  //   1. フィルタ（status / owner / blockedBy）を適用したタスク行「#番号 [状態] @所有者 — 件名 (blocked by ...)」
  //   2. メンバーごとの状態行（rosterLine）
  //   3. 待機中の計画（Pending plan）の一覧
  private listTasks(args: Record<string, unknown>): string {
    const team = this.openTeam();
    if (team === undefined)
      throw new HostedTeamRefusal('No active team. Create a team first.');
    let owner: string | undefined;
    if (typeof args['owner'] === 'string' && args['owner'].trim()) {
      owner = sanitizeName(args['owner']);
      if (!owner)
        throw new HostedTeamRefusal(
          'Cannot filter by owner: owner must include at least one letter, number, or hyphen.',
        );
    }
    const tasks = this.tasksOf(team.teamId);
    const byId = new Map(tasks.map((task) => [task.taskId, task]));
    const blocker =
      typeof args['blockedBy'] === 'string' && args['blockedBy'].trim()
        ? `${team.teamId}#${taskNumber(args['blockedBy'])}`
        : undefined;
    const lines = tasks
      .filter(
        (task) =>
          task.status !== 'deleted' &&
          (args['status'] === undefined || task.status === args['status']) &&
          (owner === undefined || task.owner === owner) &&
          (blocker === undefined ||
            teamTaskOpenBlockers(task, byId).includes(blocker)),
      )
      .map((task) => {
        const open = teamTaskOpenBlockers(task, byId).map(
          (each) => `#${byId.get(each)!.number}`,
        );
        return (
          `#${task.number} [${task.status}]` +
          (task.owner ? ` @${task.owner}` : '') +
          ` — ${task.subject}` +
          (open.length > 0 ? ` (blocked by ${open.join(', ')})` : '')
        );
      });
    const chains = this.chains();
    return [
      ...(lines.length > 0 ? lines : ['No tasks found.']),
      '',
      `--- Team "${team.name}" members ---`,
      ...(team.members.length > 0
        ? team.members.map((member) => this.rosterLine(member, chains))
        : ['No members yet.']),
      ...this.plans(team.teamId)
        .filter((plan) => plan.run.state === 'waiting')
        .map((plan) => {
          const member = team.members.find(
            (entry) => entry.name === plan.member,
          )!;
          const view = this.memberView(member.childRunId, chains);
          return `Pending plan: ${plan.member}, request ${plan.requestId}, revision ${plan.planRevision}, ${plan.planRef.byteLength} bytes${isEndedMember(view) || view.stopping ? ' (member ended/stopped)' : ''}`;
        }),
    ].join('\n');
  }

  /**
   * One member's roster line, read from its chain head (H4e-b2 decision 2).
   * A failed or cancelled head says why, so the lead can tell a member the
   * host never started (an isolated member whose Workspace was not
   * prepared) from one that failed its work. The head's task id shows only
   * while the member can still take work. A continuation that never started
   * says so, with how many messages to it never arrived — a failed child
   * sends no notification, so this line is how the lead learns of it — but
   * not its own task id, which names no live run: the head's reaches the
   * member.
   *
   * 日本語
   * メンバー 1 人分の名簿行。チェーンの先頭から読む（H4e-b2 の決定 2）。先頭が failed / cancelled なら
   * 理由を表示するので、リードは「ホストが一度も開始しなかったメンバー（ワークスペースが準備されなかった
   * 隔離メンバー）」と「作業に失敗したメンバー」を区別できる。先頭のタスク ID は、メンバーがまだ仕事を
   * 受け取れる間だけ表示する。一度も開始しなかった継続はその旨と、それ宛てで届かなかったメッセージ数を
   * 表示する — 失敗した子は通知を送らないので、リードがそれを知る手段はこの行になる — ただし、その継続自身の
   * タスク ID は生きた実行を指さないので表示しない: メンバーに届くのは先頭のタスク ID である。
   */
  private rosterLine(
    member: { readonly name: string; readonly childRunId: string },
    chains: HostedChildChains,
  ): string {
    const view = this.memberView(member.childRunId, chains);
    const head = view.head;
    const label = view.stopping
      ? 'running (stopping)'
      : view.stopRequestedCompletion
        ? 'completed (stop requested)'
        : view.state;
    const reason =
      (view.state === 'failed' || view.state === 'cancelled') && head
        ? head.stopReason
        : null;
    const reachable =
      head !== undefined &&
      ((view.state === 'running' && !view.stopping) || view.continuable);
    const note =
      view.neverStarted === undefined
        ? ''
        : ` (its latest continuation ${neverStartedClause(
            hostedNeverStarted(
              view.neverStarted,
              this.messagesTo(view.neverStarted.childRunId),
            ),
          )})`;
    return (
      `${member.name}: ${label}` +
      (reason ? ` (${reason})` : '') +
      (reachable
        ? ` — ${managedChildTaskId(this.key.sessionId, head.childRunId)}`
        : '') +
      note +
      (view.neverStarted !== undefined &&
      this.committed('decideTeamPlan', view.neverStarted.childRunId) !==
        undefined
        ? ` Send the decision again with send_message, quoting the plan (team_plan_approval action "show", request_id "${this.committed('decideTeamPlan', view.neverStarted.childRunId)}").`
        : '')
    );
  }

  // 【補足】開いていて、かつ active（closing でない）チームを返す。無ければモデル向けの拒否。
  private activeTeam(): TeamState {
    const team = this.openTeam();
    if (team === undefined)
      throw new HostedTeamRefusal('No active team. Create a team first.');
    if (team.lifecycle !== 'active')
      throw new HostedTeamRefusal(
        `Team "${team.name}" is closing and takes no new tasks. Finish it with team_delete.`,
      );
    return team;
  }

  /**
   * An owner is the leader or a member that can hold the work. H4e-b2 reads
   * the member's chain head (decision 2) and decision 7's notion of work
   * given in this Turn:
   * - a running member may own any task, and so may a member that an
   *   earlier call of this Turn gave work — a continuation of its chain that
   *   did not prove it never started, or a message to it that was not
   *   cancelled or rejected — even when it has completed since: the relay
   *   settles a child while the lead's Turn runs, so one batch cannot keep
   *   it running until task_update lands;
   * - a completed member may otherwise own only a task the call leaves
   *   completed, so the board records who did the work (#13846), and so
   *   may an ended member any run of whose chain completed;
   * - a member that failed, was cancelled, is stopping, or completed after
   *   a stop request has ended: it never lands on open work.
   * No refusal claims which task a past send carried, since no record ties
   * a send to a task, and none offers to skip a send for work that never
   * arrived.
   *
   * 日本語
   * 所有者はリーダー、または仕事を保持できるメンバーである。H4e-b2 はメンバーのチェーン先頭（決定 2）と、
   * 決定 7 の「この Turn で与えた仕事」の概念を読む:
   * - 実行中のメンバーはどのタスクでも所有できる。この Turn の前の呼び出しが仕事を与えたメンバー
   *   （一度も開始しなかったと証明されていないチェーンの継続、または取り消し・拒否されていない
   *   メッセージ）も、その後に完了していても所有できる: リードの Turn の実行中に中継が子を確定させる
   *   ので、1 つのバッチで task_update が届くまで実行中のままにしておくことはできないため。
   * - それ以外の完了済みメンバーは、呼び出しが完了状態にするタスクだけを所有でき、ボードに誰が作業したかを
   *   記録できる（#13846）。チェーンのいずれかの実行が完了した終了済みメンバーも同様。
   * - 失敗した、取り消された、停止中、または停止要求後に完了したメンバーは終了しており、
   *   未完了の仕事に割り当てられることはない。
   * 過去の送信がどのタスクを運んだかを主張する拒否はしない（送信とタスクを結びつける記録が無いため）。
   * また、届かなかった仕事の送信を省略してよいと案内する拒否もしない。
   *
   * 【補足】引数: completing = この呼び出しでタスクを completed にするか、keptOn = 保持された所有者の
   * 再検査時の対象タスク番号（エラーメッセージの文面を変える）。
   */
  private assertOwner(
    team: TeamState,
    owner: string,
    completing: boolean,
    turnPrefix: string | undefined,
    keptOn?: number,
  ): void {
    if (owner === MANAGED_TEAM_LEADER) return;
    const member = team.members.find((each) => each.name === owner);
    if (member === undefined)
      throw new HostedTeamRefusal(
        `"${owner}" is not a member of team "${team.name}". An owner is "leader" or a member name.`,
      );
    const chains = this.chains();
    const view = hostedMemberView(chains, member.childRunId);
    const kept = keptOn !== undefined;
    // "Member X has finished", or for a kept owner "Member X cannot keep
    // task #N open: it has finished".
    // 「Member X has finished」、または保持された所有者なら
    // 「Member X cannot keep task #N open: it has finished」という文面を作る。
    const who = (state: string) =>
      kept
        ? `Member "${owner}" cannot keep task #${keptOn} open: it ${state}`
        : `Member "${owner}" ${state}`;
    const unassign = kept ? ', or set owner "" to unassign it' : '';
    if (isEndedMember(view)) {
      // A run of the chain that completed may have done this task's work,
      // so the member may still be recorded on the task the call completes,
      // whatever a later run did — a head that settled after a stop request
      // among them.
      // チェーンの中で完了した実行がこのタスクの仕事をした可能性があるので、後の実行がどうであれ
      // （停止要求後に確定した先頭を含む）、呼び出しが完了させるタスクにはそのメンバーを記録してよい。
      if (completing && hasCompletedRun(chains, member.childRunId)) return;
      if (view.stopRequestedCompletion)
        throw new HostedTeamRefusal(
          `${who('completed after a stop was requested, so it cannot be continued')}. If it did this task's work, set status "completed" with this owner; otherwise launch a new member for it${unassign}.`,
        );
      // A continuation stopped before it attached may end without
      // starting, which hands the member back to its predecessor.
      // 接続（attach）前に停止された継続は開始せずに終わることがあり、その場合メンバーは前の実行に戻る。
      if (view.stoppingBeforeStart)
        throw new HostedTeamRefusal(
          `${who('is being stopped before its latest continuation started')}. If that continuation ends without starting, the member can take work again: check task_list once it settles${kept ? ', set owner "" to unassign the task, or assign "leader"' : ''}.`,
        );
      const ended = view.stopping
        ? 'is being stopped'
        : view.state === 'cancelled'
          ? 'was cancelled'
          : `has ${view.state}`;
      if (completing && view.stopping)
        throw new HostedTeamRefusal(
          `Member "${owner}" is being stopped and has not completed a run yet. Complete the task with this owner only after task_list shows its run completed; otherwise record the member that did it, or "leader".`,
        );
      // No settled run of an ended member could have done the task's work.
      // 終了したメンバーの確定済み実行のどれも、このタスクの仕事をしたはずがない（完了した実行が無いため）。
      if (completing)
        throw new HostedTeamRefusal(
          `Member "${owner}" ${ended} without completing a run, so it did not do this task's work. Record the member that did it, or "leader".`,
        );
      throw new HostedTeamRefusal(
        kept
          ? `${who(ended)}. Launch a new member for this work, set owner "" to unassign it, or assign "leader".`
          : `Member "${owner}" ${ended} and cannot own a task. Launch a new member for this work.`,
      );
    }
    if (view.state === 'running' || completing) return;
    // The head's newest continuation never started, so the newest work
    // sent to the member did not arrive, whatever an earlier send of this
    // Turn gave: no later started run exists, or it would be the head.
    // One cancelled at a user's request is resent only if still wanted.
    // 先頭の最新の継続は一度も開始しなかったので、この Turn の前の送信が何を与えていたとしても、
    // メンバーに送った最新の仕事は届いていない: 後に開始した実行は存在しない（あればそれが先頭になる）。
    // ユーザーの要求で取り消されたものは、まだ必要な場合にだけ再送する。
    if (view.neverStarted !== undefined) {
      const neverStarted = hostedNeverStarted(
        view.neverStarted,
        this.messagesTo(view.neverStarted.childRunId),
      );
      throw new HostedTeamRefusal(
        `${who(`has finished, and its latest continuation ${neverStartedClause(neverStarted)}`)}. ${neverStartedAction(neverStarted, owner)}. Then update the task in the same turn${unassign}.`,
      );
    }
    if (
      turnPrefix !== undefined &&
      givenWorkThisTurn(
        chains,
        member.childRunId,
        outboundChildMessages(
          this.store.authority.extensionRecordsInDomain('session_message'),
        ),
        turnPrefix,
      )
    )
      return;
    throw new HostedTeamRefusal(
      `${who('has finished')}. If it already did this task's work, from its launch prompt or a message you sent it, set status "completed" with this owner once its report is in. Otherwise give it the work with send_message to "${owner}" first, which continues it, and then update the task in the same turn${unassign}.`,
    );
  }

  /**
   * H4e-b3: the member's view of the board for `task_list`. The board
   * carries everything the lead's view does, minus the child task ids
   * behind each roster name — a member reads names, states and task
   * numbers, never the run another member is attached to.
   *
   * 日本語
   * H4e-b3: `task_list` でメンバーから見えるボード。リードの表示と同じ内容から、名簿の各名前の背後にある
   * 子タスク ID だけを除いたもの — メンバーが読むのは名前・状態・タスク番号であり、他のメンバーが
   * 接続している実行は決して見えない。
   *
   * 【補足】ここからメンバー（子エージェント）側の操作。呼び出し元は hosted-session-command-session.ts
   * （子エージェントの task_list / task_create / task_update を、リードの HostedTeamSession に中継する）。
   * _memberName は現在未使用（先頭の _ は意図的な未使用引数の慣習）。
   */
  async memberBoardList(
    _memberName: string,
    args: Record<string, unknown>,
  ): Promise<string> {
    return this.serial(async () => this.memberListIn(args));
  }

  // 【補足】listTasks とほぼ同じだが、名簿行に memberRosterLine を使い、待機中の計画は表示しない。
  private memberListIn(args: Record<string, unknown>): string {
    const team = this.openTeam();
    if (team === undefined)
      throw new HostedTeamRefusal(
        'You are not a member of an open team. Ask the leader how the team ended.',
      );
    let owner: string | undefined;
    if (typeof args['owner'] === 'string' && args['owner'].trim()) {
      owner = sanitizeName(args['owner']);
      if (!owner)
        throw new HostedTeamRefusal(
          'Cannot filter by owner: owner must include at least one letter, number, or hyphen.',
        );
    }
    const tasks = this.tasksOf(team.teamId);
    const byId = new Map(tasks.map((task) => [task.taskId, task]));
    const blocker =
      typeof args['blockedBy'] === 'string' && args['blockedBy'].trim()
        ? `${team.teamId}#${taskNumber(args['blockedBy'])}`
        : undefined;
    const lines = tasks
      .filter(
        (task) =>
          task.status !== 'deleted' &&
          (args['status'] === undefined || task.status === args['status']) &&
          (owner === undefined || task.owner === owner) &&
          (blocker === undefined ||
            teamTaskOpenBlockers(task, byId).includes(blocker)),
      )
      .map((task) => {
        const open = teamTaskOpenBlockers(task, byId).map(
          (each) => `#${byId.get(each)!.number}`,
        );
        return (
          `#${task.number} [${task.status}]` +
          (task.owner ? ` @${task.owner}` : '') +
          ` — ${task.subject}` +
          (open.length > 0 ? ` (blocked by ${open.join(', ')})` : '')
        );
      });
    const chains = this.chains();
    return [
      ...(lines.length > 0 ? lines : ['No tasks found.']),
      '',
      `--- Team "${team.name}" members ---`,
      ...(team.members.length > 0
        ? team.members.map((member) => this.memberRosterLine(member, chains))
        : ['No members yet.']),
    ].join('\n');
  }

  /** The roster line a member sees: state only, never the child task id. （メンバーが見る名簿行: 状態だけで、子タスク ID は決して含めない。） */
  private memberRosterLine(
    member: { readonly name: string; readonly childRunId: string },
    chains: HostedChildChains,
  ): string {
    const view = this.memberView(member.childRunId, chains);
    const head = view.head;
    const label = view.stopping
      ? 'running (stopping)'
      : view.stopRequestedCompletion
        ? 'completed (stop requested)'
        : view.state;
    const reason =
      (view.state === 'failed' || view.state === 'cancelled') && head
        ? head.stopReason
        : null;
    const note =
      view.neverStarted === undefined ? '' : ` (its latest task did not start)`;
    return `${member.name}: ${label}` + (reason ? ` (${reason})` : '') + note;
  }

  /**
   * H4e-b3 decision 6: a member's `task_create`. One write, replay-stable
   * under `${commandId}:create` so a TaskCreateCommand re-run of
   * `execute` finds it and takes no second task. Refuses on a closing
   * team or any rule violation, with the member-facing texts.
   *
   * 日本語
   * H4e-b3 の決定 6: メンバーによる `task_create`。書き込みは 1 回で、`${commandId}:create` の下で
   * 再生しても変わらないので、TaskCreateCommand の `execute` が再実行されてもそれを見つけ、
   * 2 つ目のタスクは作らない。チームが閉鎖中、または規則違反の場合はメンバー向けの文面で拒否する。
   */
  async memberTaskCreate(
    commandId: string,
    args: Record<string, unknown>,
  ): Promise<string> {
    return this.serial(async () => {
      const created = this.committed('createTeamTask', `${commandId}:create`);
      if (created !== undefined) {
        const task = this.task(created);
        return `Task #${task.number} created: "${task.subject}"`;
      }
      const team = this.openTeam();
      if (team === undefined)
        throw new HostedTeamRefusal(
          'You are not a member of an open team. Ask the leader how the team ended.',
        );
      if (team.lifecycle !== 'active')
        throw new HostedTeamRefusal(
          `Team "${team.name}" is closing and takes no new tasks.`,
        );
      const number =
        Math.max(0, ...this.tasksOf(team.teamId).map((task) => task.number)) +
        1;
      const metadata = metadataBytes(mergeMetadata({}, args['metadata']));
      const task = teamTaskOpenBody({
        teamId: team.teamId,
        taskId: `${team.teamId}#${number}`,
        number,
        subject: args['subject'] as string,
        descriptionRef: await this.publishText(args['description'] as string),
        activeForm: (args['activeForm'] as string | undefined) ?? null,
        metadataRef: await this.publishMetadata(metadata),
      });
      await this.commit(
        'team_task',
        task,
        'createTeamTask',
        `${commandId}:create`,
      );
      return `Task #${number} created: "${task.subject}"`;
    });
  }

  /**
   * H4e-b3 decision 6: a member's `task_update`, the Legacy teammate
   * rules. Status/owner/subject/description, addBlockedBy, addBlocks and
   * delete are writes the member may do only on its own or unowned tasks;
   * activeForm and metadata are free for any task; owner resolves to the
   * member's own name or `""`. An unowned task moved to `in_progress`
   * takes the member as its owner. Deleting freezes tasks just like the
   * lead's flow. Each write place is replay-stable under
   * `${commandId}:${place + 1}`.
   *
   * 日本語
   * H4e-b3 の決定 6: メンバーによる `task_update`（旧来のチームメイト規則）。status / owner / subject /
   * description、addBlockedBy、addBlocks、削除は、メンバーが自分の所有するタスクか所有者なしのタスクに
   * 対してのみ行える書き込み。activeForm と metadata はどのタスクにも自由に書ける。owner はメンバー自身の
   * 名前か `""` にしか解決されない。所有者なしのタスクを `in_progress` にすると、そのメンバーが所有者になる。
   * 削除はリードのフローと同様にタスクを凍結する。各書き込み位置は `${commandId}:${place + 1}` の下で
   * 再生しても変わらない。
   *
   * 【補足】リード版 updateTask との違い: 残りの各位置を現在のボードで再検証し、決定的な拒否は
   * 例外にせず notCommitted に集めて「Not committed: ...」として応答に含める（部分的成功を許す）。
   */
  async memberTaskUpdate(
    memberName: string,
    commandId: string,
    args: Record<string, unknown>,
  ): Promise<string> {
    return this.serial(async () => {
      const team = this.openTeam();
      if (team === undefined)
        throw new HostedTeamRefusal(
          'You are not a member of an open team. Ask the leader how the team ended.',
        );
      const number = taskNumber(args['taskId'] as string);
      const deleting = args['status'] === 'deleted';
      const blocks = deleting
        ? []
        : ((args['addBlocks'] as string[] | undefined) ?? []).map(taskNumber);
      const blockedBy = deleting
        ? []
        : ((args['addBlockedBy'] as string[] | undefined) ?? []).map(
            taskNumber,
          );
      const board = new Map(
        this.tasksOf(team.teamId).map((task) => [task.number, task]),
      );
      const commandId_ = (place: number) => `${commandId}:${place + 1}`;
      const pending = [number, ...blocks]
        .map((_, place) => place)
        .filter(
          (place) =>
            this.committed('updateTeamTask', commandId_(place)) === undefined,
        );
      const replaying = pending.length < blocks.length + 1;
      if (!replaying)
        this.validateMemberUpdate(
          team,
          board,
          memberName,
          number,
          args,
          blocks,
          blockedBy,
        );
      const notCommitted: string[] = [];
      for (const place of pending) {
        // Each remaining place is re-validated against the board as it
        // stands now — the board may have moved since the place before
        // it committed: a target can be gone, and an edge the original
        // validation allowed can now close a cycle. Deterministic
        // refusals ride the receipt; they never escape as faults.
        // 残りの各位置は、現時点のボードに対して再検証する — 前の位置がコミットされてからボードが
        // 変わっている可能性がある: 対象が消えていたり、元の検証で許された辺（依存関係）が今は循環を
        // 作ったりしうる。決定的な拒否は応答（receipt）に載せ、障害（fault）として外に漏らさない。
        const liveBoard = this.memberBoardOf(team.teamId);
        if (place > 0) {
          const targetNumber = blocks[place - 1]!;
          const target = liveBoard.get(targetNumber);
          if (target === undefined) {
            notCommitted.push(`#${targetNumber} not found`);
            continue;
          }
          if (!this.memberMayWrite(target, memberName)) {
            notCommitted.push(
              `#${target.number} is owned by ${target.owner ?? 'someone'} (not unowned for you)`,
            );
            continue;
          }
          const selfTask = liveBoard.get(number);
          if (selfTask === undefined) {
            notCommitted.push(`#${number} not found`);
            continue;
          }
          const cycle = dependencyCycle(liveBoard, number, [targetNumber], []);
          if (cycle !== null) {
            notCommitted.push(
              `#${targetNumber} would create a dependency cycle (${cycle
                .map((each) => `#${each}`)
                .join(' → ')})`,
            );
            continue;
          }
          const current = this.task(target.taskId);
          const nextBlocks = new Set([...current.blockedBy, selfTask.taskId]);
          if (nextBlocks.size > MANAGED_TEAM_LIMITS.maxBlockers) {
            notCommitted.push(
              `#${targetNumber} would exceed ${MANAGED_TEAM_LIMITS.maxBlockers} blockers`,
            );
            continue;
          }
          try {
            await this.commit(
              'team_task',
              teamTaskRevisionBody(current, {
                addBlockedBy: [selfTask.taskId],
              }),
              'updateTeamTask',
              commandId_(place),
            );
          } catch (cause) {
            // Inside this serial scope the authority's conflict is the
            // board's own verdict for this shape: fold it like the
            // checks above, never a rotate-and-fault.
            // この直列スコープ内では、権威の競合エラーはこの形に対するボード自身の判定である:
            // 上の検査と同様に応答へ畳み込み、ローテートして障害扱いにはしない。
            if (cause instanceof ManagedSessionConflictError) {
              notCommitted.push(cause.message);
              continue;
            }
            throw cause;
          }
          continue;
        }
        try {
          this.validateMemberUpdate(
            team,
            liveBoard,
            memberName,
            number,
            args,
            blocks,
            blockedBy,
            true,
          );
        } catch (cause) {
          if (!(cause instanceof HostedTeamRefusal)) throw cause;
          notCommitted.push(cause.message);
          continue;
        }
        const current = this.task(board.get(number)!.taskId);
        const revision = deleting
          ? teamTaskRevisionBody(current, { status: 'deleted' })
          : await this.memberUpdatedTask(
              current,
              memberName,
              args,
              blockedBy,
              board,
            );
        await this.commit(
          'team_task',
          revision,
          'updateTeamTask',
          commandId_(place),
        );
      }
      const task = this.task(board.get(number)!.taskId);
      if (deleting) return `Task #${number} deleted.`;
      const done = `Task #${number} updated (status: ${task.status}${task.owner ? `, owner: ${task.owner}` : ''}).`;
      if (notCommitted.length === 0) return done;
      return `${done} Not committed: ${notCommitted.join('; ')}.`;
    });
  }

  // 【補足】チームのタスクを「番号 → タスク」の Map にした最新のボード。
  private memberBoardOf(teamId: string): ReadonlyMap<number, TeamTask> {
    return new Map(
      this.tasksOf(teamId).map((each) => [each.number, each] as const),
    );
  }

  // 【補足】メンバーが書き込めるタスクか（所有者なし、または自分が所有者）。
  private memberMayWrite(task: TeamTask, memberName: string): boolean {
    return task.owner === null || task.owner === memberName;
  }

  /**
   * The member rules of decision 6 for one board write: status, owner,
   * subject, description, addBlockedBy and delete all require the task to
   * be the member's own or unowned; addBlocks also requires every named
   * task to be the member's own or unowned; activeForm and metadata are
   * unrestricted.
   *
   * 日本語
   * ボードへの 1 回の書き込みに対する決定 6 のメンバー規則: status、owner、subject、description、
   * addBlockedBy、削除はいずれも、タスクがメンバー自身のものか所有者なしであることを要する。
   * addBlocks はさらに、指定したすべてのタスクがメンバー自身のものか所有者なしであることを要する。
   * activeForm と metadata には制限が無い。
   *
   * 【補足】_revisited は現在未使用の引数（memberTaskUpdate の再検証時に true が渡される）。
   * addBlockedBy は空配列でも「指定あり」とみなされ、所有権の確認対象になる。
   */
  private validateMemberUpdate(
    team: TeamState,
    board: ReadonlyMap<number, TeamTask>,
    memberName: string,
    number: number,
    args: Record<string, unknown>,
    blocks: readonly number[],
    blockedBy: readonly number[],
    _revisited = false,
  ): void {
    const task = board.get(number);
    if (task === undefined || task.status === 'deleted') {
      throw new HostedTeamRefusal(`Task #${number} not found.`);
    }
    const deleting = args['status'] === 'deleted';
    const touchesOwnerTaskRules =
      args['status'] !== undefined ||
      args['owner'] !== undefined ||
      args['subject'] !== undefined ||
      args['description'] !== undefined ||
      (args['addBlockedBy'] as unknown[] | undefined)?.length !== undefined;
    if (touchesOwnerTaskRules && !this.memberMayWrite(task, memberName)) {
      throw new HostedTeamRefusal(
        `Task #${number} is owned by ${task.owner}; you can change only tasks you own or that are unowned.`,
      );
    }
    // Existence comes before ownership: the probe below reads the tasks
    // this gate proves present, and an absent number is a refusal,
    // never an undefined read.
    // 存在確認を所有権確認より先に行う: 下の確認はこのゲートが存在を証明したタスクを読むので、
    // 存在しない番号は拒否になり、undefined を読むことにはならない。
    const live = (eachNumber: number) => {
      const each = board.get(eachNumber);
      return each !== undefined && each.status !== 'deleted';
    };
    const missing = [...new Set([...blocks, ...blockedBy])]
      .filter((each) => !live(each))
      .sort((left, right) => left - right);
    if (missing.length > 0)
      throw new HostedTeamRefusal(
        `Cannot update task #${number}: referenced task${missing.length === 1 ? '' : 's'} ${missing.map((each) => `#${each}`).join(', ')} not found.`,
      );
    if (blocks.length > 0) {
      const held = blocks
        .map((each) => board.get(each)!)
        .find((each) => !this.memberMayWrite(each, memberName));
      if (held)
        throw new HostedTeamRefusal(
          `Task #${held.number} is owned by ${held.owner}; you can block only tasks you own or that are unowned.`,
        );
    }
    if (
      args['owner'] !== undefined &&
      args['owner'] !== '' &&
      sanitizeName(args['owner'] as string) !== memberName
    ) {
      throw new HostedTeamRefusal(
        'Task owner must be your own name or "". Assign work to another member instead with send_message.',
      );
    }
    if (deleting) return;
    if (blocks.includes(number) || blockedBy.includes(number))
      throw new HostedTeamRefusal(
        `Cannot update task #${number}: a task cannot block or be blocked by itself.`,
      );
    const crowded = [
      [number, blockedBy] as const,
      ...blocks.map((each) => [each, [number]] as const),
    ].find(
      ([each, added]) =>
        new Set([
          ...board.get(each)!.blockedBy,
          ...added.map((other) => board.get(other)!.taskId),
        ]).size > MANAGED_TEAM_LIMITS.maxBlockers,
    );
    if (crowded)
      throw new HostedTeamRefusal(
        `Cannot update task #${number}: task #${crowded[0]} would have more than ${MANAGED_TEAM_LIMITS.maxBlockers} blockers.`,
      );
    const cycle = dependencyCycle(board, number, blocks, blockedBy);
    if (cycle)
      throw new HostedTeamRefusal(
        `Cannot update task #${number}: this would create a dependency cycle (${cycle.map((each) => `#${each}`).join(' → ')}).`,
      );
    const status =
      (args['status'] as TeamTaskStatus | undefined) ?? task.status;
    const resultingOwner =
      args['owner'] === undefined
        ? status === 'in_progress' && task.owner === null
          ? memberName
          : task.owner
        : args['owner'] === ''
          ? null
          : memberName;
    if (status === 'in_progress' && resultingOwner === null)
      throw new HostedTeamRefusal(
        'Cannot move a task to in_progress without an owner. Set owner to your own name, or leave the task pending.',
      );
    // The lead's owner rule still applies wherever the final owner is named.
    // 最終的な所有者が名前で指定される場合は、リードの所有者規則が引き続き適用される。
    // 【補足】ここで実際に検査しているのは「自分が名簿に載っていなければ所有者になれない」ことだけ。
    if (resultingOwner !== null && resultingOwner !== MANAGED_TEAM_LEADER) {
      const member = team.members.find((each) => each.name === resultingOwner);
      if (member === undefined && resultingOwner === memberName)
        throw new HostedTeamRefusal(
          "You are not on this team's roster, so you cannot own a task here.",
        );
    }
  }

  // 【補足】メンバー版の更新後リビジョンを作る。owner を指定した場合は自分の名前か null（"" 指定時）
  // にしかならず、未指定なら現状維持。所有者なしのタスクを in_progress にした場合は自動的に自分が所有者になる。
  private async memberUpdatedTask(
    task: TeamTask,
    memberName: string,
    args: Record<string, unknown>,
    blockedBy: readonly number[],
    board: ReadonlyMap<number, TeamTask>,
  ): Promise<TeamTask> {
    const status =
      (args['status'] as TeamTaskStatus | undefined) ?? task.status;
    const owner =
      args['owner'] === undefined
        ? status === 'in_progress' && task.owner === null
          ? memberName
          : undefined
        : args['owner'] === ''
          ? null
          : memberName;
    return teamTaskRevisionBody(task, {
      subject: args['subject'] as string | undefined,
      descriptionRef:
        args['description'] === undefined
          ? undefined
          : await this.publishText(args['description'] as string),
      activeForm: args['activeForm'] as string | undefined,
      metadataRef:
        args['metadata'] === undefined
          ? undefined
          : await this.publishMetadata(
              metadataBytes(
                mergeMetadata(
                  task.metadataRef === null
                    ? {}
                    : (JSON.parse(
                        (
                          await this.store.resources.read(task.metadataRef)
                        ).toString('utf8'),
                      ) as Record<string, unknown>),
                  args['metadata'],
                ),
              ),
            ),
      owner,
      status: args['status'] as TeamTaskStatus | undefined,
      addBlockedBy: blockedBy.map((each) => board.get(each)!.taskId),
    });
  }

  /** The lead's child Session runs, indexed for one call. （リードの子セッション実行を、1 回の呼び出し用に索引化したもの。） */
  private chains(): HostedChildChains {
    return new HostedChildChains(
      this.store.authority.extensionRecordsInDomain('child_run'),
    );
  }

  /** The lead's messages to one child run. （リードから特定の子実行宛てに送ったメッセージ。） */
  private messagesTo(childRunId: string) {
    return outboundChildMessages(
      this.store.authority.extensionRecordsInDomain('session_message'),
    ).filter((message) => message.childRunId === childRunId);
  }

  // 【補足】チームのタスク一覧を番号順で返す（削除済みも含む）。
  private tasksOf(teamId: string): TeamTask[] {
    return this.store.authority
      .extensionRecordsInDomain('team_task')
      .map((entry) => parseTeamTask(entry.record))
      .filter((task) => task.teamId === teamId)
      .sort((left, right) => left.number - right.number);
  }

  // 【補足】child_run レコードを読み、子セッション実行（ChildSessionRun）であれば返す。
  private childRun(childRunId: string): ChildSessionRun | undefined {
    const existing = this.store.authority.extensionRecord(
      'child_run',
      childRunId,
    );
    if (existing === undefined) return undefined;
    const child = parseChildRun(existing.record);
    return isChildSessionRun(child) ? child : undefined;
  }

  // 【補足】タスク説明などのテキストを {text} の JSON として耐久ストアに公開し、参照を返す。
  private publishText(text: string): Promise<ManagedSessionDurableRef> {
    return this.store.resources.publish(
      'managed-team-content',
      Buffer.from(JSON.stringify({ text }), 'utf8'),
    );
  }

  private async publishMetadata(
    bytes: Buffer | null,
  ): Promise<ManagedSessionDurableRef | null> {
    return bytes === null
      ? null
      : this.store.resources.publish('managed-team-metadata', bytes);
  }

  /**
   * The command funnel's `execute` half-applied-write probe (decision 3):
   * whether one board write this command derived is already committed —
   * a create's `:create` or one update place. When any is, `execute`
   * answers from what is committed and re-validates what remains instead
   * of running the fresh admission gates again.
   *
   * 日本語
   * コマンドファネルの `execute` が使う「書き込みが途中まで適用されたか」の確認（決定 3）: このコマンドから
   * 導出したボード書き込みのいずれか — create の `:create` か、update の 1 位置 — が既にコミット済みか。
   * どれかがコミット済みなら、`execute` は新規受付のゲートを再実行せず、コミット済みの内容から応答し、
   * 残りを再検証する。呼び出し元: hosted-session-command-session.ts。
   */
  commandWriteCommitted(recordId: string): boolean {
    return (
      this.committed('createTeamTask', recordId) !== undefined ||
      this.committed('updateTeamTask', recordId) !== undefined
    );
  }

  /**
   * The record a call's command already committed (decision 11): such a
   * command is done, and a write is computed only for one that is not.
   *
   * 日本語
   * 呼び出しのコマンドが既にコミットしたレコード（決定 11）: そのようなコマンドは完了済みであり、
   * 書き込みを計算するのは完了していないコマンドだけ。
   * 【補足】戻り値はコミットされたレコード ID（未コミットなら undefined）。権威は (操作名, コマンド ID)
   * ごとのコミット結果を保持しており、これが本ファイル全体の冪等性（再生安全性）の土台になっている。
   */
  private committed(operation: string, commandId: string): string | undefined {
    const prior = this.store.authority.committedExtensionOperation(
      operation,
      commandId,
    );
    if (prior === undefined) return undefined;
    return prior.kind === 'record' ? prior.result.recordId : prior.recordId;
  }

  // 【補足】taskId のタスクレコードを読む（存在が前提。無ければ ! により実行時エラー）。
  private task(taskId: string): TeamTask {
    return parseTeamTask(
      this.store.authority.extensionRecord('team_task', taskId)!.record,
    );
  }

  /** Commits one revision unless the record already holds it (the replay). （レコードが既にその内容を保持していない限り、リビジョンを 1 つコミットする（保持していれば再生とみなす）。） */
  // 【補足】レコード ID はドメインごとに異なる（team_state=teamId、team_plan=requestId、team_task=taskId）。
  // 既存レコードと深い等価（isDeepStrictEqual）なら何もしない。
  private async commit(
    domain: 'team_state' | 'team_task' | 'team_plan',
    record: TeamState | TeamTask | TeamPlan,
    operation: string,
    commandId: string,
  ): Promise<void> {
    const existing = this.store.authority.extensionRecord(
      domain,
      domain === 'team_state'
        ? (record as TeamState).teamId
        : domain === 'team_plan'
          ? (record as TeamPlan).requestId
          : (record as TeamTask).taskId,
    );
    if (existing !== undefined && isDeepStrictEqual(existing.record, record))
      return;
    await this.store.authority.commitExtensionRecord(
      {
        operation,
        commandId,
        sessionKey: this.key,
        contentDigest: digest(record),
      },
      { domain, record },
      TRUSTED,
    );
  }

  // 【補足】work を前の書き込みの完了後に実行し、その結果を返す（直列化キュー）。
  // writes には成功/失敗を問わず undefined に解決する Promise を入れ直すので、
  // 1 件の失敗が後続の書き込みを止めることはない（失敗は呼び出し元にだけ伝わる）。
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.writes.then(work);
    this.writes = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

/** The bytes of merged metadata, null when empty, refused past its cap. （マージ済み metadata のバイト列。空なら null、上限超過なら拒否。） */
function metadataBytes(metadata: Record<string, unknown>): Buffer | null {
  if (Object.keys(metadata).length === 0) return null;
  const bytes = Buffer.from(JSON.stringify(metadata), 'utf8');
  if (bytes.byteLength > MANAGED_TEAM_LIMITS.maxMetadataBytes)
    throw new HostedTeamRefusal(
      `Task metadata is too large (${bytes.byteLength} bytes; max ${MANAGED_TEAM_LIMITS.maxMetadataBytes}).`,
    );
  return bytes;
}

/** Legacy metadata merge: a null value deletes its key. （旧来の metadata マージ: 値が null のキーは削除する。） */
// 【補足】`__proto__` などの危険なキーは無視する（プロトタイプ汚染対策）。
function mergeMetadata(
  base: Record<string, unknown>,
  changes: unknown,
): Record<string, unknown> {
  const merged = { ...base };
  for (const [key, value] of Object.entries(
    (changes as Record<string, unknown> | undefined) ?? {},
  )) {
    if (UNSAFE_METADATA_KEYS.includes(key)) continue;
    if (value === null) delete merged[key];
    else merged[key] = value;
  }
  return merged;
}

/**
 * The cycle the new edges would close, as task numbers from `number` back
 * to itself, or null. The board is acyclic, so only a path through a new
 * edge can return to `number`.
 *
 * 日本語
 * 新しい辺（依存関係）が閉じてしまう循環を、`number` から自分自身へ戻るタスク番号の列として返す。
 * 循環が無ければ null。ボードは非巡回（DAG）なので、`number` に戻れるのは新しい辺を通る経路だけ。
 *
 * 【補足】アルゴリズム: 「ブロッカー → ブロックされるタスク」の隣接リストを作り、新しい辺を追加して、
 * `number` から深さ優先探索（DFS）で `number` に戻る経路を探す。visited で同じノードの再訪を防ぐ。
 * 例: #1 が #2 をブロックしている状態で、#2 に addBlocks: [1] を指定すると [2, 1, 2] が返る。
 */
function dependencyCycle(
  board: ReadonlyMap<number, TeamTask>,
  number: number,
  blocks: readonly number[],
  blockedBy: readonly number[],
): number[] | null {
  const numberOf = new Map(
    [...board.values()].map((task) => [task.taskId, task.number]),
  );
  // Edges run from a blocker to the task it blocks.
  // 辺はブロッカーから、それがブロックするタスクへ向かう。
  const next = new Map<number, Set<number>>();
  const edge = (from: number, to: number) => {
    const set = next.get(from) ?? new Set<number>();
    set.add(to);
    next.set(from, set);
  };
  for (const task of board.values())
    for (const blocker of task.blockedBy)
      edge(numberOf.get(blocker)!, task.number);
  for (const each of blocks) edge(number, each);
  for (const each of blockedBy) edge(each, number);
  const path: number[] = [];
  const visited = new Set<number>([number]);
  const walk = (node: number): number[] | null => {
    path.push(node);
    for (const following of next.get(node) ?? []) {
      if (following === number) return [...path, number];
      if (visited.has(following)) continue;
      visited.add(following);
      const found = walk(following);
      if (found) return found;
    }
    path.pop();
    return null;
  };
  return walk(number);
}
