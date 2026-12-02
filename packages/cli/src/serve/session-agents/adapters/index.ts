/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Program → adapter registry for session agents.
 *
 * Every adapter implements the contract's `AgentAdapter`; the orchestrator
 * (and, for remote turns, the Host) picks one by program. Construction takes
 * an {@link AgentAdapterContext} because the `qwen` adapter drives this
 * daemon's own bridge and must know which agent's hidden session it owns.
 *
 * 日本語
 * セッションエージェント用の「プログラム → アダプター」対応表（レジストリ）。
 *
 * どのアダプターも契約（contract）の `AgentAdapter` を実装する。オーケストレーター
 * （リモートターンの場合は Host）がプログラム名で 1 つを選ぶ。生成時に
 * {@link AgentAdapterContext} を受け取るのは、`qwen` アダプターがこのデーモン自身の
 * ブリッジを操作し、どのエージェントの隠しセッションを所有するかを知る必要があるため。
 */

// 【補足】このファイルの役割: セッションエージェントの実行プログラム
// （'qwen' / 'claude' / 'codex'）ごとに、対応するアダプター実装を生成して返す工場関数
// （ファクトリ）を提供する。
// - 主な呼び出し元: packages/cli/src/serve/session-agents/orchestrator.ts
//   （defaultGetAdapter としてインポートし、ローカル実行で使う）と
//   packages/cli/src/serve/agent-host-client.ts（リモート Host がターンを実行する際）。
// - 関連ファイル: ./qwen-acp.ts（自デーモンの ACP ブリッジ経由）、./claude-cli.ts
//   （claude CLI を子プロセス起動）、./codex-app-server.ts（codex app-server を JSON-RPC で駆動）、
//   ../program-probe.ts（実行ファイルのパス解決）。
// - 契約（AgentAdapter / AgentAdapterTurnInput / AgentAdapterTurnResult）は
//   packages/core/src/agents/session-agents/contract.ts に定義されている。

import type {
  AgentAdapter,
  AgentAdapterTurnResult,
  SessionAgentProgram,
} from '@qwen-code/qwen-code-core/agents/session-agents/contract.js';
import type { BridgeClientRequestContext } from '../../acp-session-bridge.js';
import { agentProgramExecutable } from '../program-probe.js';
import { createClaudeCliAdapter } from './claude-cli.js';
import { createCodexAppServerAdapter } from './codex-app-server.js';
import {
  createQwenAcpAdapter,
  type QwenAcpAdapterBridge,
  type QwenSessionSendBinding,
} from './qwen-acp.js';

// 【補足】`export type { ... } from` は型だけを再エクスポートする ESM 構文。
// 実行時には消える（verbatimModuleSyntax 下で値として扱われない）ため、Java の
// import と違いランタイムの依存を増やさない。
export type { QwenSessionSendBinding } from './qwen-acp.js';

// 【補足】アダプター生成時に渡す文脈情報。workspaceCwd / bridge / agentId は
// 'qwen' アダプターだけが実際に使う（claude / codex は外部プログラムを起動するだけなので不要）。
// `?:` 付きのプロパティは省略可能（Java でいう null 許容フィールドに近いが、
// 「キー自体が存在しない」状態を表す点が異なる）。

export interface AgentAdapterContext {
  workspaceCwd: string;
  bridge: QwenAcpAdapterBridge;
  agentId: string;
  /** See `QwenAcpAdapterOptions.permissionVoteContext`. （`QwenAcpAdapterOptions.permissionVoteContext` を参照。） */
  permissionVoteContext?: (
    requestId: string,
  ) => BridgeClientRequestContext | undefined;
  /** See `QwenAcpAdapterOptions.sessionSend` (used by the `qwen` adapter). （`QwenAcpAdapterOptions.sessionSend` を参照。`qwen` アダプターが使う。） */
  sessionSend?: QwenSessionSendBinding;
  /** See `QwenAcpAdapterOptions.getWorktreeRoot`. （`QwenAcpAdapterOptions.getWorktreeRoot` を参照。） */
  getWorktreeRoot?: () => string | undefined;
}

/** Fallback for a program this build does not know. （このビルドが知らないプログラム用の代替アダプター。） */
// 【補足】runTurn() は例外を投げず、status: 'failed' の結果を返す。呼び出し側
// （オーケストレーター）は失敗結果としてそのまま記録できる。
function unavailableAdapter(program: SessionAgentProgram): AgentAdapter {
  return {
    program,
    async runTurn(): Promise<AgentAdapterTurnResult> {
      return {
        status: 'failed',
        outputText: '',
        error: `The ${program} agent program is not yet available.`,
      };
    },
  };
}

// 【補足】program に対応するアダプターを生成する。呼ばれるたびに新しいインスタンスを返す。
// - 'qwen': 自デーモンの ACP ブリッジ上で隠しセッションを使って実行する。
//   オプションは「値があるときだけ」スプレッド構文 `...(cond ? {...} : {})` で追加している。
//   【推測】`key: undefined` を明示的に入れず、キーそのものを省くための書き方
//   （下流で `'key' in options` やキーの有無を見ても誤判定しないようにする意図）。
// - 'claude' / 'codex': 外部 CLI を子プロセスとして起動するアダプター。
export function getAdapter(
  program: SessionAgentProgram,
  context: AgentAdapterContext,
): AgentAdapter {
  switch (program) {
    case 'qwen':
      return createQwenAcpAdapter({
        bridge: context.bridge,
        workspaceCwd: context.workspaceCwd,
        agentId: context.agentId,
        ...(context.permissionVoteContext
          ? { permissionVoteContext: context.permissionVoteContext }
          : {}),
        ...(context.sessionSend ? { sessionSend: context.sessionSend } : {}),
        ...(context.getWorktreeRoot
          ? { getWorktreeRoot: context.getWorktreeRoot }
          : {}),
      });
    // The executable is the env override (QWEN_AGENT_CLAUDE_PATH /
    // QWEN_AGENT_CODEX_PATH), else the name resolved on PATH.
    // 実行ファイルは環境変数による上書き（QWEN_AGENT_CLAUDE_PATH /
    // QWEN_AGENT_CODEX_PATH）、なければ PATH 上で解決した名前を使う。
    case 'claude': {
      const executable = agentProgramExecutable('claude');
      return createClaudeCliAdapter(executable ? { executable } : {});
    }
    case 'codex': {
      const executable = agentProgramExecutable('codex');
      return createCodexAppServerAdapter(executable ? { executable } : {});
    }
    // 【補足】網羅性チェック（exhaustiveness check）。program の全ケースを case で
    // 処理していれば、ここでの型は never になる。新しいプログラムがユニオン型に追加され
    // case が漏れるとコンパイルエラーになる（Java の sealed + switch パターンに近い）。
    default: {
      const exhaustive: never = program;
      return unavailableAdapter(exhaustive);
    }
  }
}
