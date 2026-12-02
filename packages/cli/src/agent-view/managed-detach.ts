/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 現在ターミナルで動いている対話セッションを Agent View の
// 監視デーモン（supervisor）に「引き渡す（デタッチする）」処理。
// supervisor を必要なら起動し（ensureAgentViewSupervisor）、'adopt' RPC で
// セッション ID・作業ディレクトリ・承認モード・サンドボックス設定・端末サイズを渡して、
// 以後そのセッションをバックグラウンドで継続できるようにする。
// supervisor 側の受け口は supervisor-process.ts の adopt()。
// 【推測】現時点ではテスト（managed-detach.test.ts）以外からの呼び出しは見当たらず、
// UI からのデタッチ操作用の入口として用意されている。
import * as path from 'node:path';
import { ensureAgentViewSupervisor } from './supervisor-runner.js';
import type { AgentViewSupervisorClientHandle } from './supervisor-runner.js';

// 【補足】Config クラス全体ではなく、必要なメソッドだけを持つ構造的な型を定義している。
// TypeScript は構造的型付け（structural typing）なので、Java と違い implements 宣言なしで
// 同じ形のメソッドを持つ Config オブジェクトをそのまま渡せ、テストでは簡単な偽物も渡せる。
interface DetachableConfig {
  getSessionId(): string;
  getProjectRoot(): string;
  getTargetDir(): string;
  getApprovalMode(): unknown;
  getSandbox(): unknown;
}

interface DetachTerminalSize {
  columns: number;
  rows: number;
}

// 【補足】ensureSupervisor はテスト用の差し替え口。Pick<T, 'adopt'> は
// クライアントハンドルから adopt メソッドだけを取り出した型。
interface DetachOptions {
  globalDir?: string;
  terminal?: Partial<DetachTerminalSize>;
  ensureSupervisor?: (options: {
    globalDir?: string;
  }) => Promise<Pick<AgentViewSupervisorClientHandle, 'adopt'>>;
}

export async function detachCurrentSessionToAgentView(
  config: DetachableConfig,
  options: DetachOptions = {},
): Promise<{ sessionId: string }> {
  const sessionId = config.getSessionId();
  const projectCwd = path.resolve(config.getProjectRoot());
  const activeCwd = path.resolve(config.getTargetDir());
  // 【補足】`(a ?? b)(args)` は「差し替え関数があればそれを、無ければ既定の
  // ensureAgentViewSupervisor を呼ぶ」という書き方。supervisor が未起動なら起動まで待つ。
  const supervisor = await (
    options.ensureSupervisor ?? ensureAgentViewSupervisor
  )(storeOptions(options));

  await supervisor.adopt({
    sessionId,
    projectCwd,
    activeCwd,
    approvalMode: stringifyOptional(config.getApprovalMode()),
    sandbox: stringifySandbox(config.getSandbox()),
    // 【補足】端末サイズは オプション → 現在の stdout → 既定値(80x24) の順に採用する。
    // supervisor 側で新しい PTY（擬似端末）を同じサイズで作るために必要。
    terminal: {
      columns: options.terminal?.columns ?? process.stdout.columns ?? 80,
      rows: options.terminal?.rows ?? process.stdout.rows ?? 24,
    },
  });
  return { sessionId };
}

function stringifyOptional(value: unknown): string | undefined {
  return value === undefined || value === null ? undefined : String(value);
}

// 【補足】サンドボックス設定は文字列・真偽値・オブジェクトのいずれもあり得るため、
// RPC で送れるよう文字列化する（オブジェクトは JSON 文字列にする）。
function stringifySandbox(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}

function storeOptions(options: DetachOptions): { globalDir?: string } {
  return options.globalDir ? { globalDir: options.globalDir } : {};
}
