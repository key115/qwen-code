/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { Config } from '../config/config.js';
import { getCurrentAgentId } from '../agents/runtime/agent-context.js';
import { getInvocationContext } from '../utils/invocation-context.js';

// 【補足】このファイルの役割: 「このフック実行は誰（どのランタイム・セッション・エージェント）のためのものか」という
// 所有者情報（HookExecutionOwner）を、AsyncLocalStorage で非同期処理の連鎖に沿って暗黙に受け渡す。
// AsyncLocalStorage は Java の ThreadLocal に相当するものを async/await の流れ単位で提供する Node.js の機能。
// 用途: サブエージェントや別セッションからのフック発火が、誤って別の所有者として扱われないようにする。
// 主な利用箇所: hookSystem.ts（ファイル監視からの発火時に runWithHookExecutionOwner）、hookEventHandler.ts と
// config/config.ts（assertHookExecutionOwner で検証）、cli の useReactToolScheduler.ts など（captureHookExecutionOwner）。

// 【補足】フック実行の所有者。runtimeId: フックシステム（ランタイム）の ID、sessionId: セッション ID、
// agentId: サブエージェントの ID（メインエージェントなら null）、historyPromptId: 履歴上のプロンプト ID（任意）。
export interface HookExecutionOwner {
  readonly runtimeId: string;
  readonly sessionId: string;
  readonly agentId: string | null;
  readonly historyPromptId?: string;
}

const storage = new AsyncLocalStorage<HookExecutionOwner | undefined>();

// 【補足】以下 4 関数は AsyncLocalStorage の薄いラッパー:
//   get…: 現在の所有者を取得 / runWith…: fn の実行中（その中の await 先も含む）だけ所有者を設定 /
//   enter…: 以降の現在の非同期コンテキスト全体に所有者を設定（run と違いスコープを閉じない）/
//   runOutside…: 所有者が無い状態で fn を実行する。
export function getHookExecutionOwner(): HookExecutionOwner | undefined {
  return storage.getStore();
}

export function runWithHookExecutionOwner<T>(
  owner: HookExecutionOwner | undefined,
  fn: () => T,
): T {
  return storage.run(owner, fn);
}

export function enterHookExecutionOwner(owner: HookExecutionOwner): void {
  storage.enterWith(owner);
}

export function runOutsideHookExecutionOwner<T>(fn: () => T): T {
  return storage.exit(fn);
}

// 【補足】所有者を決定する。agentId が省略され（undefined）、かつ既に所有者が設定されていれば、それを継承する。
// そうでなければ新しく作る: sessionId は呼び出しコンテキスト（invocation context）があればそれを優先、
// agentId は省略時に現在のエージェント ID（getCurrentAgentId）を使い、null が明示されればメインエージェント扱い。
export function resolveHookExecutionOwner(
  runtimeId: string,
  sessionId: string,
  agentId?: string | null,
): HookExecutionOwner {
  const inherited = storage.getStore();
  if (agentId === undefined && inherited) return inherited;
  return Object.freeze({
    runtimeId,
    sessionId: getInvocationContext()?.sessionId ?? sessionId,
    agentId: agentId === undefined ? getCurrentAgentId() : agentId,
  });
}

// 【補足】Config からフックシステムを取得し、現在の所有者を捕捉する（フックシステムが無ければ undefined）。
// 後で別の非同期処理からフックを発火するときに、捕捉した所有者を runWithHookExecutionOwner で復元して使う。
export function captureHookExecutionOwner(
  config: Config,
  agentId?: string | null,
): HookExecutionOwner | undefined {
  const hookSystem = config.getHookSystem?.();
  return hookSystem
    ? resolveHookExecutionOwner(
        hookSystem.runtimeId,
        config.getSessionId(),
        agentId,
      )
    : undefined;
}

// 【補足】所有者が存在し、形式が正しく、指定のランタイム/セッションと一致することを検証する。不一致なら例外。
// 戻り値型 `asserts owner is HookExecutionOwner` は TypeScript の「アサーション関数」で、
// この関数が正常に戻った後は owner が undefined でないと型が絞り込まれる。
export function assertHookExecutionOwner(
  owner: HookExecutionOwner | undefined,
  runtimeId: string,
  sessionId: string,
): asserts owner is HookExecutionOwner {
  if (
    !owner ||
    typeof owner.runtimeId !== 'string' ||
    owner.runtimeId.trim() === '' ||
    typeof owner.sessionId !== 'string' ||
    owner.sessionId.trim() === '' ||
    owner.runtimeId !== runtimeId ||
    owner.sessionId !== sessionId ||
    (owner.agentId !== null &&
      (typeof owner.agentId !== 'string' || owner.agentId.trim() === ''))
  ) {
    throw new Error('Hook execution owner does not match this runtime/session');
  }
}
