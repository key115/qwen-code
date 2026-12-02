/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ToolConfig } from '../runtime/agent-types.js';
import { resolvePath } from '../../utils/paths.js';
import {
  evaluateToolInvocationGuard,
  type ToolInvocationGuard,
} from '../../core/tool-invocation-guard.js';
import { ToolNames } from '../../tools/tool-names.js';
import { matchesToolPattern } from '../../permissions/rule-parser.js';

// 【補足】このファイルの役割: ワークスペース／セッション用エージェントが「どのツールを呼べるか」を
// 決める能力境界（capability boundary）を定義する。ツール呼び出しの直前に実行されるガード関数
// （ToolInvocationGuard）を生成する 3 種類のファクトリを提供する:
//   1. createAgentToolInvocationGuard       … 読み取り専用の上限（AGENT_TOOL_CLASSIFICATION）を適用
//   2. createSessionAgentToolInvocationGuard … session-agents 用。読み取り専用制限はなく、許可/拒否リストのみ
//   3. createAgentHostToolInvocationGuard   … Agent Host 用。読み取り専用 + 読み取り先をワークスペース内に限定
// 主な呼び出し元: packages/core/src/config/config.ts（ガードの組み立て）、
// packages/cli/src/acp-integration/session/Session.ts、workspace-agents/persona.ts（buildSessionAgentToolConfig）。

export type AgentToolClassification = 'allow' | 'deny';

// 【補足】ToolNames オブジェクトの「値」をすべて集めたユニオン型。
// `typeof ToolNames` で定数オブジェクトの型を取り、`[keyof ...]` でその全プロパティ値の型を取り出す
// （Java には直接対応する構文がない、TypeScript の型レベル演算）。
type CoreToolName = (typeof ToolNames)[keyof typeof ToolNames];

/**
 * The read-only ceiling. Only the persisted Agent Host session
 * (`sourceType: 'agent-host'`) and an `agent` session that no session-agents
 * binding claims still run under it; session-agents sessions do not (plan
 * §8-1). Exhaustive over core tool names so a new tool must be classified.
 *
 * 日本語
 * 読み取り専用の上限です。現在これを適用するのは、永続化した Agent Host セッション（`sourceType: '`agent`-host'`）と、session-agents に紐付いていない `agent` セッションだけです。session-agents のセッションには適用しません（計画 §8-1）。コアのツール名すべてを分類するため、新しいツールを追加した際にも分類が必要です。
 */
export const AGENT_TOOL_CLASSIFICATION = {
  [ToolNames.EDIT]: 'deny',
  [ToolNames.WRITE_FILE]: 'deny',
  [ToolNames.READ_FILE]: 'allow',
  [ToolNames.ZOOM_IMAGE]: 'allow',
  [ToolNames.GREP]: 'allow',
  [ToolNames.GLOB]: 'allow',
  [ToolNames.SHELL]: 'deny',
  // `exec` is the code-mode entry point: every ordinary tool is reached from
  // inside an exec program as `tools.<name>(args)`. Allowing it would let an
  // Agent call `tools.run_shell_command(...)` and any other denied tool through
  // the wrapper, which is the whole classification table undone in one line.
  //
  // 日本語
  // `exec` はコード実行モードの入口で、読み取り専用として許可するツールには含めません。
  // 【補足】exec プログラム内からは `tools.<name>(args)` で通常のツールすべてに到達できるため、
  // exec を許可すると `tools.run_shell_command(...)` など拒否済みツールもラッパー経由で呼べてしまい、
  // この分類表全体が 1 行で無効化される。
  [ToolNames.EXEC]: 'deny',
  [ToolNames.TODO_WRITE]: 'deny',
  [ToolNames.MEMORY]: 'deny',
  [ToolNames.MANAGE_MEMORY]: 'deny',
  [ToolNames.SEARCH_MEMORY]: 'deny',
  [ToolNames.AGENT]: 'deny',
  [ToolNames.ADVISOR]: 'deny',
  [ToolNames.SKILL]: 'deny',
  [ToolNames.EXIT_PLAN_MODE]: 'deny',
  [ToolNames.ENTER_PLAN_MODE]: 'deny',
  [ToolNames.WEB_FETCH]: 'deny',
  [ToolNames.WEB_SEARCH]: 'deny',
  [ToolNames.IMAGE_GEN]: 'deny',
  [ToolNames.LS]: 'allow',
  [ToolNames.LSP]: 'deny',
  [ToolNames.ASK_USER_QUESTION]: 'deny',
  [ToolNames.CRON_CREATE]: 'deny',
  [ToolNames.CRON_LIST]: 'deny',
  [ToolNames.CRON_DELETE]: 'deny',
  [ToolNames.AUTOFIX_PR]: 'deny',
  [ToolNames.LOOP_WAKEUP]: 'deny',
  [ToolNames.CREATE_SUB_SESSION]: 'deny',
  [ToolNames.LIST_AGENTS]: 'deny',
  [ToolNames.TASK_STOP]: 'deny',
  [ToolNames.TASK_CREATE]: 'deny',
  [ToolNames.TASK_UPDATE]: 'deny',
  [ToolNames.TASK_LIST]: 'deny',
  [ToolNames.TEAM_CREATE]: 'deny',
  [ToolNames.TEAM_DELETE]: 'deny',
  [ToolNames.TEAM_PLAN_APPROVAL]: 'deny',
  [ToolNames.REQUEST_SHUTDOWN]: 'deny',
  [ToolNames.SEND_MESSAGE]: 'deny',
  [ToolNames.STRUCTURED_OUTPUT]: 'allow',
  [ToolNames.MONITOR]: 'deny',
  [ToolNames.NOTEBOOK_EDIT]: 'deny',
  [ToolNames.TOOL_SEARCH]: 'allow',
  [ToolNames.READ_MCP_RESOURCE]: 'deny',
  [ToolNames.ENTER_WORKTREE]: 'deny',
  [ToolNames.EXIT_WORKTREE]: 'deny',
  [ToolNames.WORKFLOW]: 'deny',
  [ToolNames.ARTIFACT]: 'deny',
  [ToolNames.RECORD_ARTIFACT]: 'deny',
  [ToolNames.RECORD_SOURCE]: 'deny',
  [ToolNames.REPORT_FINDINGS]: 'deny',
  [ToolNames.GET_GOAL]: 'allow',
  [ToolNames.UPDATE_GOAL]: 'deny',
  [ToolNames.PROPOSE_GOAL]: 'deny',
  [ToolNames.DISPLAY_IMAGE]: 'allow',
  // The omni media family is absent from `SAFE_TOOL_ALLOWLIST`, which is where
  // the read-only file and search tools are declared, so an Agent keeps
  // reaching media through `read_file` / `zoom_image` / `display_image` and
  // these stay denied — the same verdict `classifyAgentTool` gives any name it
  // does not know.
  //
  // 日本語
  // omni のメディア系ツールは、読み取り専用のファイル操作・検索ツールを定義する
  // SAFE_TOOL_ALLOWLIST に含まれません。Agent のメディア利用には
  // `read_file`、`zoom_image`、`display_image` を使い、omni 系のツールは
  // 引き続き拒否します。これは `classifyAgentTool` が未知の名前に
  // 適用する判定と同じです。
  [ToolNames.OMNI_DOWNSAMPLE_IMAGE]: 'deny',
  [ToolNames.OMNI_DOWNSCALE_VIDEO]: 'deny',
  [ToolNames.OMNI_DOWNSAMPLE_AUDIO]: 'deny',
  [ToolNames.OMNI_EXTRACT_KEYFRAMES]: 'deny',
  [ToolNames.OMNI_EXTRACT_AUDIO]: 'deny',
  [ToolNames.OMNI_CLIP_VIDEO]: 'deny',
  [ToolNames.OMNI_CONVERT_IMAGE]: 'deny',
  [ToolNames.OMNI_TRANSCRIBE_AUDIO]: 'deny',
  [ToolNames.OMNI_CLIP_IMAGE]: 'deny',
  [ToolNames.OMNI_CLIP_AUDIO]: 'deny',
  [ToolNames.OMNI_CAPTION_IMAGE]: 'deny',
  [ToolNames.OMNI_CAPTION_AUDIO]: 'deny',
  [ToolNames.OMNI_OCR_IMAGE]: 'deny',
  [ToolNames.OMNI_UNDERSTAND_VIDEO_SEGMENTS]: 'deny',
  [ToolNames.OMNI_RECALL_MEDIA_MEMORY]: 'deny',
  // The deferred-tool bridge can invoke any registered tool, so it is denied
  // for the same reason as exec.
  //
  // 日本語
  // 遅延読み込みツールのブリッジには呼び出し対象を限定できないため、
  // exec と同じ理由で読み取り専用の対象から除きます。
  [ToolNames.TOOL_CALL]: 'deny',
  // 【補足】`as const` で各値をリテラル型（'allow' / 'deny'）のまま固定し、
  // `satisfies Record<CoreToolName, ...>` で「全コアツール名がキーとして揃っているか」を型検査する。
  // satisfies は型注釈と違い、推論された具体的な型を保ったまま適合性だけを確認する（TS 4.9+）。
  // これにより新しいツールを ToolNames に追加したのにここへ分類を足し忘れるとコンパイルエラーになる。
} as const satisfies Record<CoreToolName, AgentToolClassification>;

// 【補足】ツール名を 'allow' / 'deny' に分類する。表に無い名前（MCP ツールなど）は既定で 'deny'。
// Object.hasOwn で判定するのは、'toString' などプロトタイプ上の名前を誤って拾わないため。
export function classifyAgentTool(name: string): AgentToolClassification {
  if (!Object.hasOwn(AGENT_TOOL_CLASSIFICATION, name)) return 'deny';
  return AGENT_TOOL_CLASSIFICATION[
    name as keyof typeof AGENT_TOOL_CLASSIFICATION
  ];
}

// 【補足】読み取り専用上限を適用するガードを生成する（高階関数: ガード関数を返す関数）。
// 判定順序:
//   1. upstream（既存の上流ガード）があれば先に評価し、拒否ならその結果をそのまま返す
//   2. AGENT_TOOL_CLASSIFICATION で 'deny' のツールは拒否
//   3. executionAllowedTools（定義側の実行許可リスト）が指定されていれば、そこに無いツールも拒否
// 返り値の async 関数はツール実行直前に毎回呼ばれ、{ allowed, reason } を返す。
export function createAgentToolInvocationGuard(
  upstream?: ToolInvocationGuard,
  executionAllowedTools?: ReadonlySet<string>,
): ToolInvocationGuard {
  return async (context) => {
    if (upstream) {
      const upstreamDecision = await evaluateToolInvocationGuard(
        upstream,
        context,
      );
      if (!upstreamDecision.allowed) return upstreamDecision;
    }

    const classification = classifyAgentTool(context.toolName);
    if (
      classification === 'deny' ||
      (executionAllowedTools !== undefined &&
        !executionAllowedTools.has(context.toolName))
    ) {
      return {
        allowed: false,
        reason: `Tool "${context.toolName}" is outside this subsystem read-only capability boundary.`,
      };
    }
    return { allowed: true };
  };
}

/**
 * Tool configuration for an agent session started by the session-agents
 * orchestrator (`agents/session-agents`).
 *
 * Product decision 2026-10-05 (session-multi-agent design §8-1): such an agent may use every tool
 * the session offers; writes and command execution are not removed but go
 * through the session's ordinary approval flow, which the orchestrator relays
 * to the chat session. So there is no read-only ceiling here. A linked
 * definition may still narrow the surface; that narrowing is kept.
 *
 * 日本語
 * session-agents オーケストレーター（`agents/session-agents`）が起動するエージェントセッションのツール設定です。
 * 2026-10-05 の製品方針（セッションのマルチエージェント設計 §8-1）により、セッションが提供するすべてのツールを利用対象にできます。書き込みやコマンド実行も一律には取り除かず、セッションの通常の承認手順を経て、その要求をオーケストレーターがチャットセッションに伝えます。そのためここには読み取り専用の上限はありません。紐付けた定義がツールをさらに限定している場合は、その制限を維持します。
 */
// 【補足】処理の流れ:
//   1. 定義の tools（文字列またはオブジェクト）から名前一覧を作る
//   2. '*'（全ツール）を含まなければ、その名前一覧を実行許可リストの初期値にする
//   3. 定義に executionAllowedTools があれば、その集合との積集合（両方に含まれるもの）に絞る
//   4. tools 未指定なら ['*']。disallowedTools は重複を Set で除いて引き継ぐ
// `...(cond ? { x } : {})` は条件付きでプロパティを追加するスプレッド構文の定番パターン。
export function buildSessionAgentToolConfig(
  definition?: ToolConfig,
): ToolConfig {
  const definitionNames = definition?.tools.map((tool) =>
    typeof tool === 'string' ? tool : tool.name,
  );
  let executionAllowedTools: string[] | undefined;
  if (definitionNames !== undefined && !definitionNames.includes('*')) {
    executionAllowedTools = definitionNames.filter(
      (name): name is string => typeof name === 'string',
    );
  }
  if (definition?.executionAllowedTools !== undefined) {
    const executable = new Set(definition.executionAllowedTools);
    executionAllowedTools = (
      executionAllowedTools ?? definition.executionAllowedTools
    ).filter((name) => executable.has(name));
  }
  return {
    tools: definition?.tools ?? ['*'],
    ...(executionAllowedTools !== undefined ? { executionAllowedTools } : {}),
    ...(definition?.disallowedTools?.length
      ? { disallowedTools: [...new Set(definition.disallowedTools)] }
      : {}),
  };
}

/**
 * The guard for a session-agents agent session: the upstream guard, the
 * definition's execution allowlist when it has one, and its
 * `disallowedTools`.
 * Unlike {@link createAgentToolInvocationGuard} there is no read-only
 * classification; writes go through the session's approval flow, which
 * always asks: `Config.markSessionAgentSession` pins such a session to
 * `default` approval and refuses YOLO / auto-edit / auto for it later.
 *
 * `disallowedTools` is matched like AgentCore's blocklist
 * ({@link matchesToolPattern}: exact names, and `mcp__server` patterns), but
 * without the registry's alias / MCP-identity channel, which the guard
 * context does not carry: an MCP tool denied only by an alias is not caught.
 *
 * 日本語
 * session-agents のエージェントセッションの実行可否は、上流の判定、定義が持つ実行許可リスト、`disallowedTools` を組み合わせて判断します。{@link createAgentToolInvocationGuard} のような読み取り専用の分類はありません。書き込みにはセッション側で毎回承認を求めます。`Config.markSessionAgentSession` は承認モードを `default` に固定し、後からの YOLO、auto-edit、auto への切り替えを拒否します。
 * `disallowedTools` は AgentCore の拒否リストと同じ {@link matchesToolPattern} を使い、正確なツール名と `mcp__server` のパターンを照合します。
 * ただしレジストリが持つ別名（alias）や MCP の識別情報はガードのコンテキストに含まれないため、別名だけで拒否指定された MCP ツールは検出できません。
 */
export function createSessionAgentToolInvocationGuard(
  upstream?: ToolInvocationGuard,
  executionAllowedTools?: ReadonlySet<string>,
  disallowedTools?: readonly string[],
): ToolInvocationGuard {
  return async (context) => {
    if (upstream) {
      const upstreamDecision = await evaluateToolInvocationGuard(
        upstream,
        context,
      );
      if (!upstreamDecision.allowed) return upstreamDecision;
    }
    if (
      (executionAllowedTools !== undefined &&
        !executionAllowedTools.has(context.toolName)) ||
      (disallowedTools?.some((pattern) =>
        matchesToolPattern(pattern, context.toolName),
      ) ??
        false)
    ) {
      return {
        allowed: false,
        reason: `Tool "${context.toolName}" is not available to this agent.`,
      };
    }
    return { allowed: true };
  };
}

// 【補足】Agent Host（永続化されたホストセッション）用のガード。読み取り専用ガードを通過した後、
// さらに次の制限をかける:
//   - zoom_image / display_image（メディア読み取り）は拒否
//   - glob は拒否（展開がガード後に行われ、シンボリックリンクやブレース展開で範囲外に出られるため）
//   - grep の glob フィルター指定は拒否
//   - read_file / grep / ls は対象パスを解決し、isPathWithinWorkspace でワークスペース内か確認
// その他の許可済みツールは読み取り専用ガードの判定（decision）をそのまま返す。
// 呼び出し元: packages/core/src/config/config.ts、packages/cli/src/acp-integration/session/Session.ts。
export function createAgentHostToolInvocationGuard(
  upstream: ToolInvocationGuard | undefined,
  workspaceCwd: string,
  isPathWithinWorkspace: (candidate: string) => boolean,
): ToolInvocationGuard {
  const readOnlyGuard = createAgentToolInvocationGuard(upstream);
  return async (context) => {
    const decision = await readOnlyGuard(context);
    if (!decision.allowed) return decision;

    if (
      context.toolName === ToolNames.ZOOM_IMAGE ||
      context.toolName === ToolNames.DISPLAY_IMAGE
    ) {
      return {
        allowed: false,
        reason: 'Agent Host media reads are outside its workspace capability.',
      };
    }

    // Glob expansion happens after this guard and can traverse a symlink or a
    // brace branch outside the checked base directory.
    // glob の展開はこのガードの後で行われるため、チェックしたベースディレクトリの外へ
    // シンボリックリンクやブレース展開（{a,b} 形式）の分岐でたどり着けてしまう。
    if (context.toolName === ToolNames.GLOB) {
      return {
        allowed: false,
        reason: 'Agent Host glob reads are outside its workspace capability.',
      };
    }

    if (
      context.toolName === ToolNames.GREP &&
      context.args['glob'] !== undefined
    ) {
      return {
        allowed: false,
        reason: 'Agent Host grep does not accept glob filters.',
      };
    }

    // 【補足】ツールごとにパス引数の名前が異なるため、ここで取り出し先を切り替える。
    // grep はパス省略時にカレントディレクトリ（'.'）を対象とするので、それも検査対象にする。
    let requestedPath: unknown;
    switch (context.toolName) {
      case ToolNames.READ_FILE:
        requestedPath = context.args['file_path'];
        break;
      case ToolNames.GREP:
        requestedPath = context.args['path'] ?? '.';
        break;
      case ToolNames.LS:
        requestedPath = context.args['path'];
        break;
      default:
        return decision;
    }

    if (typeof requestedPath !== 'string' || requestedPath.trim() === '') {
      return {
        allowed: false,
        reason: 'Agent Host read path is missing.',
      };
    }
    const candidate = resolvePath(context.cwd ?? workspaceCwd, requestedPath);
    if (!isPathWithinWorkspace(candidate)) {
      return {
        allowed: false,
        reason: 'Agent Host reads are limited to the assigned workspace.',
      };
    }
    return decision;
  };
}
