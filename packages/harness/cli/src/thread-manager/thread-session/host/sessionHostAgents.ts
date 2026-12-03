/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 注册 `initialize` 声明的 SDK agent，落在本会话 Config 的 AgentRegistry 上。
 *
 * 注册成功后要再调一次幂等的 `config.applySessionAgent()`：`Config.initialize()`
 * 早于 SDK agent 注册，用户传的 `--agent` 那时还匹配不到。
 *
 * 解析失败与单个 agent 注册失败只 warn，不让整个 initialize 失败；显式会话 agent
 * 应用失败必须向上抛，避免回包声称成功而主会话仍用旧配置。
 *
 * 日本語
 * `initialize` で宣言された SDK エージェントを、このセッションの Config が持つ AgentRegistry に登録する。
 *
 * 登録に成功したら、冪等な `config.applySessionAgent()` をもう一度呼ぶ必要がある:
 * `Config.initialize()` は SDK エージェントの登録より先に走るため、ユーザーが渡した `--agent` が
 * その時点ではまだ見つからない（マッチしない）からである。
 *
 * 解析の失敗や個々のエージェント登録の失敗は warn ログに留め、initialize 全体は失敗させない。
 * 一方、明示的に指定されたセッションエージェントの適用失敗は上位へ投げなければならない。そうしないと、
 * 応答では成功と言いながらメインセッションは古い設定のまま、という食い違いが起きる。
 */

// 【補足】このファイルの役割:
// - SDK クライアントが initialize 要求に同梱した `agents`（サブエージェント定義）を core の AgentRegistry に登録する。
// - 呼び出し元: thread-session/threadSession.ts の applyInitializeDeclarations()。
// - 戻り値の registered / failed は initialize 応答に含められ、SDK 側へどのエージェントが使えるかを返す。
// - 定義の解析は core の parseAgentsFromSdkInitialize()、登録は AgentRegistry.registerSdkAgents() が担う。

import {
  parseAgentsFromSdkInitialize,
  runLogger,
  type Config,
} from '@qwen-code/core';
import type {
  ThreadAgentRegistrationFailure,
  ThreadSessionDeclarations,
} from '../contract/threadSessionTypes.js';

export interface HostAgentsParams {
  readonly config: Config;
  /** `initialize` 的中立声明袋；只读 `agents` 一个字段。 （`initialize` の中立的な宣言の入れ物。ここでは `agents` フィールドだけを読む） */
  readonly declarations: ThreadSessionDeclarations;
}

export interface HostAgentsResult {
  readonly registered: readonly string[];
  readonly failed: readonly ThreadAgentRegistrationFailure[];
}

// 【補足】「何もしなかった」ことを表す共有の定数結果。早期 return で何度も使い回す。
const NO_FAILURES: HostAgentsResult = { registered: [], failed: [] };

/** 注册 SDK 声明的 agents；`agents` 非对象或是数组时为空操作。 （SDK が宣言したエージェントを登録する。`agents` がオブジェクトでない、または配列の場合は何もしない） */
export async function registerHostAgents(
  params: HostAgentsParams,
): Promise<HostAgentsResult> {
  const { config, declarations } = params;

  const raw = declarations.agents;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return NO_FAILURES;

  // 【補足】`?.()` はオプショナルコール: メソッドが存在しなければ呼ばずに undefined を返す
  // （テスト用の部分的な Config モックでも落ちないようにしている【推測】）。
  const agentRegistry = config.getAgentRegistry?.();
  if (!agentRegistry) {
    runLogger.warn(
      '[thread-session] agents received but AgentRegistry unavailable — skipping.',
    );
    return NO_FAILURES;
  }

  let defs: ReturnType<typeof parseAgentsFromSdkInitialize>;
  try {
    defs = parseAgentsFromSdkInitialize(raw as Record<string, unknown>);
  } catch (error) {
    runLogger.warn(
      `[thread-session] Invalid agents payload: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return NO_FAILURES;
  }

  if (defs.length === 0) return NO_FAILURES;

  runLogger.log('[thread-session] registering SDK agents', {
    sessionId: config.getSessionId?.(),
    declared: defs.length,
  });

  const { registered, failed } = await agentRegistry.registerSdkAgents(defs);

  if (registered.length > 0) {
    runLogger.log(
      `[thread-session] SDK agents registered: [${registered.join(', ')}]`,
    );
    // 补偿 Config.initialize() 早于注册的那一次 applySessionAgent，幂等。
    // Config.initialize() が登録より先に実行した applySessionAgent を補うための再呼び出し。冪等である。
    // 【補足】ここは try/catch で囲っていない: 適用失敗は initialize 全体のエラーとして上へ伝播させる（冒頭の説明どおり）。
    await config.applySessionAgent();
  }
  if (failed.length > 0) {
    runLogger.warn(
      `[thread-session] SDK agents failed: [${failed.map((f) => `${f.name ?? '?'}: ${f.error}`).join('; ')}]`,
    );
  }
  return { registered, failed };
}
