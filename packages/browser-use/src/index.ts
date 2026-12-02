/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: @qwen-code/browser-use パッケージの公開エントリポイント
// （package.json の main / exports が dist/index.js を指す）。Node REPL 上のモデルのコードから
// setupBrowserRuntime() でブラウザエージェント（BrowserAgent）を取得し、closeBrowserRuntime()
// で後片付けする。セッションはプロセス内で 1 つだけ共有するシングルトン。
// 関連: src/sdk/context.ts（createBrowserSdkContext）、src/sdk/browser.ts（AgentProxy）。
import { AgentProxy } from './sdk/browser.js';
import {
  createBrowserSdkContext,
  type BrowserSdkContext,
} from './sdk/context.js';
import type { BrowserAgent } from './sdk/types.js';

export type * from './sdk/types.js';

interface BrowserRuntimeSession {
  agent: BrowserAgent;
  context: BrowserSdkContext;
}

// 【補足】生成済み（または生成中）のセッションを Promise のまま保持する。完了値ではなく
// Promise を共有することで、同時に setupBrowserRuntime() が呼ばれても生成処理は 1 回で済む。
let singletonSession: Promise<BrowserRuntimeSession> | undefined;

// 【補足】ブラウザエージェントを取得する。`??=` は「左辺が null/undefined のときだけ代入」
// （Java にはない演算子）。生成に失敗した場合、別の呼び出しが既に差し替えていなければ
// キャッシュを捨てて次回再試行できるようにし、例外は呼び出し元へ再送出する。
export async function setupBrowserRuntime(): Promise<BrowserAgent> {
  const pending = (singletonSession ??= createBrowserRuntimeSession());
  try {
    return (await pending).agent;
  } catch (error) {
    if (singletonSession === pending) singletonSession = undefined;
    throw error;
  }
}

// 【補足】シングルトンを先にクリアしてから、生成済みならコンテキストを閉じる。
// 生成が失敗していた場合は閉じる対象がないため、catch で undefined にして何もしない。
export async function closeBrowserRuntime(): Promise<void> {
  const pending = singletonSession;
  singletonSession = undefined;
  if (pending === undefined) return;
  const session = await pending.catch(() => undefined);
  await session?.context.close();
}

async function createBrowserRuntimeSession(): Promise<BrowserRuntimeSession> {
  const context = await createBrowserSdkContext();
  return { context, agent: new AgentProxy(context) };
}
