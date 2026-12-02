/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「どのセッション・どのプロンプトのための処理か」という呼び出しコンテキスト
// （invocation context）を、非同期処理の連鎖全体に暗黙的に引き回す仕組み。
// - Node.js の AsyncLocalStorage を使う。Java の ThreadLocal に近いが、スレッドではなく
//   「async/await や Promise のコールバックの連鎖」単位で値が受け継がれる。
// - ACP（Agent Client Protocol）のリクエストの `_meta` に載せて受け渡す際のキー定数も定義する。
//   受信側の packages/cli/src/acp-integration/acpAgent.ts が parseInvocationContext() で検証し、
//   packages/cli/src/acp-integration/session/Session.ts が runWithInvocationContext() でターン全体を包む。
// - 読み出し側: packages/core/src/tools/mcp-tool.ts（MCP 呼び出しの _meta に付与）、
//   packages/core/src/agents/workflow-run-registry.ts、packages/core/src/tools/workflow/workflow.ts など。
import { AsyncLocalStorage } from 'node:async_hooks';

// 【補足】ACP の `_meta` に呼び出しコンテキストを載せる際のキー。
export const INVOCATION_CONTEXT_META_KEY = 'qwen-code/invocation';
// 【補足】以下 2 つは、親プロセス（daemon / acp-bridge）が子の ACP エージェントに「信頼された親」であることを
// 証明するための能力（capability）トークンの受け渡しに使うキーと環境変数名。環境変数で秘密を渡し
// （例: packages/acp-bridge/src/channel-startup.ts）、子は起動時にそれを読み取って process.env から削除する
// （packages/cli/src/acp-integration/acpAgent.ts）。秘密を含むため ./sanitize-child-env.ts で
// 孫プロセスへの環境変数から除去される。
export const PRIVATE_PARENT_CAPABILITY_META_KEY =
  'qwen-code/private-parent-capability';
export const PRIVATE_ACP_CAPABILITY_ENV = 'QWEN_CODE_PRIVATE_ACP_CAPABILITY';

// 【補足】呼び出しコンテキストのバージョン 1 の形。readonly で不変（下の parseInvocationContext は
// Object.freeze も行う）。originatorClientId は要求を出したクライアントの ID、
// workflowModeWriteAllowed はワークフローモードでの書き込み許可フラグ。
export interface InvocationContextV1 {
  readonly version: 1;
  readonly sessionId: string;
  readonly promptId: string;
  readonly originatorClientId?: string;
  readonly workflowModeWriteAllowed?: boolean;
}

// 【補足】チャンネル（packages/channels/* の Telegram・DingTalk・Feishu 等の外部チャット連携）から起動されたワークフローの起点情報。
// バックグラウンドで動くワークフローの結果をどのチャット／スレッドに返すか（配送先）を表す。
export interface ChannelWorkflowOrigin {
  readonly channelName: string;
  readonly chatId: string;
  readonly senderId: string;
  readonly threadId?: string;
  readonly isGroup?: boolean;
  readonly messageRoute?: string;
  readonly userInitiated?: true;
  readonly backgroundWorkflowBlocked?: true;
}

// 【補足】InvocationContextV1 に許されるキーの一覧。未知のキーを含む入力は丸ごと拒否する（厳格な検証）。
const invocationContextKeys = new Set([
  'version',
  'sessionId',
  'promptId',
  'originatorClientId',
  'workflowModeWriteAllowed',
]);

// 【補足】コンテキストの保管場所。run() のコールバック内（そこから始まる非同期処理すべて）でだけ
// getStore() が値を返す。外側では undefined。
const invocationContextStorage = new AsyncLocalStorage<{
  invocation?: InvocationContextV1;
  channelWorkflowOrigin?: ChannelWorkflowOrigin;
  backgroundWorkflowBlocked?: true;
}>();

function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

// 【補足】外部（ACP の `_meta`）から来た未検証の値を InvocationContextV1 として検証・変換する。
// 1) プレーンオブジェクトか 2) 未知のキーが無いか 3) version===1 で sessionId / promptId が空でない文字列か
// 4) 任意フィールドの型が正しいか、を確認し、1 つでも外れたら undefined。成功時は凍結（freeze）した新しい
// オブジェクトを返す（入力オブジェクトの余計な参照を持ち込まない）。
// 呼び出し元: packages/cli/src/acp-integration/acpAgent.ts。
export function parseInvocationContext(
  value: unknown,
): InvocationContextV1 | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }

  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => !invocationContextKeys.has(key))) {
    return undefined;
  }
  if (
    record['version'] !== 1 ||
    !isNonBlankString(record['sessionId']) ||
    !isNonBlankString(record['promptId'])
  ) {
    return undefined;
  }

  let originatorClientId: string | undefined;
  if (Object.hasOwn(record, 'originatorClientId')) {
    if (!isNonBlankString(record['originatorClientId'])) {
      return undefined;
    }
    originatorClientId = record['originatorClientId'];
  }
  if (
    Object.hasOwn(record, 'workflowModeWriteAllowed') &&
    typeof record['workflowModeWriteAllowed'] !== 'boolean'
  ) {
    return undefined;
  }

  return Object.freeze({
    version: 1,
    sessionId: record['sessionId'],
    promptId: record['promptId'],
    ...(originatorClientId ? { originatorClientId } : {}),
    ...(typeof record['workflowModeWriteAllowed'] === 'boolean'
      ? { workflowModeWriteAllowed: record['workflowModeWriteAllowed'] }
      : {}),
  });
}

/**
 * `backgroundWorkflowBlocked` marks a Channel session turn that has no
 * launch origin (an origin-less channel prompt, or a cron, notification or
 * runtime goal turn of a session a channel drives). Its background workflow
 * would have no chat to report to or ask approvals in, so it must run in
 * the foreground. It is kept apart from the origin on purpose: the workflow
 * registry records the origin as a run's delivery target.
 *
 * 日本語
 * `backgroundWorkflowBlocked` は、起動元（origin）の無いチャンネルセッションのターン（起点の無い
 * チャンネルのプロンプト、またはチャンネルが駆動するセッションの cron・通知・ランタイムのゴールのターン）を
 * 示す。そのバックグラウンドワークフローには報告先や承認を求めるチャットが無いので、フォアグラウンドで
 * 実行しなければならない。これは意図的に origin とは分けて保持している。ワークフローのレジストリは
 * origin を実行結果の配送先として記録するため。
 * 【補足】runWithInvocationContext(): 与えたコンテキストを保管場所にセットした状態で callback を実行し、
 * その戻り値（Promise なら Promise）をそのまま返す。callback 内から呼ばれた非同期処理はすべて、
 * get*() で同じコンテキストを参照できる。
 */
export function runWithInvocationContext<T>(
  context: InvocationContextV1 | undefined,
  callback: () => T,
  channelWorkflowOrigin?: ChannelWorkflowOrigin,
  backgroundWorkflowBlocked = false,
): T {
  return invocationContextStorage.run(
    {
      invocation: context,
      channelWorkflowOrigin,
      ...(backgroundWorkflowBlocked
        ? { backgroundWorkflowBlocked: true as const }
        : {}),
    },
    callback,
  );
}

// 【補足】現在の非同期コンテキストの呼び出しコンテキストを取得する（runWithInvocationContext の外なら undefined）。
export function getInvocationContext(): InvocationContextV1 | undefined {
  return invocationContextStorage.getStore()?.invocation;
}

// 【補足】現在の非同期コンテキストのチャンネル起点情報を取得する。
export function getChannelWorkflowOrigin(): ChannelWorkflowOrigin | undefined {
  return invocationContextStorage.getStore()?.channelWorkflowOrigin;
}

/**
 * Whether this turn must keep workflows in the foreground: its Channel
 * origin cannot receive a background result, or it is a Channel session
 * turn with no origin at all.
 *
 * 日本語
 * このターンでワークフローをフォアグラウンドのまま実行しなければならないか: チャンネルの起点が
 * バックグラウンドの結果を受け取れない、または起点がまったく無いチャンネルセッションのターンである場合。
 * 【補足】呼び出し元: packages/core/src/tools/workflow/workflow.ts、packages/core/src/core/coreToolScheduler.ts など。
 */
export function isBackgroundWorkflowBlocked(): boolean {
  const store = invocationContextStorage.getStore();
  return (
    store?.backgroundWorkflowBlocked === true ||
    store?.channelWorkflowOrigin?.backgroundWorkflowBlocked === true
  );
}
