/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 把 `initialize` 声明的 SDK hook 注册为运行时 hook，回调经 `runHookCallback`
 * 反向请求到宿主执行。
 *
 * 只报「跑哪个 hook（具名参数）+ 带什么数据」，不构造帧：subtype、`callback_id`
 * 与 request_id 关联归宿主。这是反向 RPC，与出站 hook 生命周期帧（hook_started /
 * hook_progress / hook_response）是两条通道，不受 `allHookEventsEnabled` 闸门影响。
 *
 * 取消：`options.signal` 原样透传，缺省时由宿主回落到会话级信号。
 *
 * 日本語
 * `initialize` で宣言された SDK hook をランタイム hook として登録する。コールバックは `runHookCallback`
 * という逆方向リクエストでホストに送られ、ホスト側（SDK プロセス）で実行される。
 *
 * ここが報告するのは「どの hook を実行するか（名前付き引数）＋ どんなデータを渡すか」だけで、フレームは組み立てない:
 * subtype、`callback_id`、request_id の対応付けはホストの責務。これは逆方向 RPC であり、送信側の hook
 * ライフサイクルフレーム（hook_started / hook_progress / hook_response）とは別のチャネルなので、
 * `allHookEventsEnabled` のゲートの影響を受けない。
 *
 * キャンセル: `options.signal` はそのまま渡す。省略された場合、ホストはセッション単位のシグナルにフォールバックする。
 */

// 【補足】このファイルの役割:
// - SDK 利用者が TypeScript/Python のコードで書いた hook（PreToolUse 等）を、CLI 側の HookSystem に
//   「ランタイム hook」として登録し、発火時にはホストへ逆方向リクエストを送って SDK 側の関数を実行させる。
// - 呼び出し元: thread-session/threadSession.ts の applyInitializeDeclarations()（initialize 応答を作る前）。
// - 宣言の形（例）: hooks: { PreToolUse: [{ matcher: 'Bash', hookCallbackIds: ['cb1'], timeout: 30 }] }
// - SDK から戻った応答は core の validateHookOutput() で検証し、不正なら無視（undefined）する。

import {
  ConfigSource,
  HookEventName,
  HookType,
  runLogger,
  validateHookOutput,
  type Config,
  type HookInput,
  type HookOutput,
} from '@qwen-code/core';
import type { ThreadHostRequests } from '../contract/hostContext.js';
import type { ThreadSessionDeclarations } from '../contract/threadSessionTypes.js';

// 【補足】宣言 1 件を正規化した内部表現。1 つの定義に複数の callbackId が入りうる。
interface HostHookRegistration {
  eventName: HookEventName;
  matcher?: string;
  timeout?: number;
  callbackIds: string[];
}

// 【補足】型ガード（戻り値型 `value is ...`）: true を返したブロック内では value が Record 型として扱われる。
// Java の instanceof チェック後のキャストを関数として切り出したようなもの。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】文字列が既知の HookEventName（enum の値）かを確かめる。未知のイベント名は undefined を返して無視させる。
function toHookEventName(eventName: string): HookEventName | undefined {
  return Object.values(HookEventName).includes(eventName as HookEventName)
    ? (eventName as HookEventName)
    : undefined;
}

/** PreToolUse / PostToolUse 这类带工具调用的事件才有 tool_use_id，透传给 SDK 做关联。 （PreToolUse / PostToolUse のようなツール呼び出しを伴うイベントにだけ tool_use_id があり、SDK 側での関連付けのためにそのまま渡す） */
function getHookToolUseId(input: HookInput): string | undefined {
  const record = input as unknown as Record<string, unknown>;
  const toolUseId = record['tool_use_id'];
  return typeof toolUseId === 'string' && toolUseId.length > 0
    ? toolUseId
    : undefined;
}

// 【補足】ホストから返ってきた hook 出力（外部入力）を検証する。オブジェクトでない・スキーマ不一致なら
// undefined（= hook は何も指示しなかった扱い）にして、不正な値で実行判断が狂わないようにする。
function normalizeHostHookOutput(
  response: unknown,
  sessionId: string,
): HookOutput | undefined {
  if (!isRecord(response)) {
    return undefined;
  }
  const validation = validateHookOutput(response);
  if (!validation.success) {
    runLogger.warn(
      `[thread-session] Ignoring invalid SDK hook output (session ${sessionId}): ${validation.error}`,
    );
    return undefined;
  }
  return validation.output;
}

// 【補足】宣言 `hooks` を走査して登録リストを作る。不正な形（未知イベント名、配列でない、
// callbackId が空、timeout が負や非有限値など）の要素は黙ってスキップする寛容なパーサー。
function extractHostHookRegistrations(
  declarations: ThreadSessionDeclarations,
): HostHookRegistration[] {
  const rawHooks = declarations.hooks;
  if (!isRecord(rawHooks)) return [];

  const registrations: HostHookRegistration[] = [];
  for (const [rawEventName, rawDefinitions] of Object.entries(rawHooks)) {
    const eventName = toHookEventName(rawEventName);
    if (!eventName || !Array.isArray(rawDefinitions)) {
      continue;
    }

    for (const rawDefinition of rawDefinitions) {
      if (!isRecord(rawDefinition)) {
        continue;
      }

      const rawCallbackIds = rawDefinition['hookCallbackIds'];
      if (!Array.isArray(rawCallbackIds)) {
        continue;
      }

      const callbackIds = rawCallbackIds.filter(
        (id): id is string => typeof id === 'string' && id.length > 0,
      );
      if (callbackIds.length === 0) {
        continue;
      }

      const rawMatcher = rawDefinition['matcher'];
      const rawTimeout = rawDefinition['timeout'];
      registrations.push({
        eventName,
        callbackIds,
        ...(typeof rawMatcher === 'string' ? { matcher: rawMatcher } : {}),
        ...(typeof rawTimeout === 'number' &&
        Number.isFinite(rawTimeout) &&
        rawTimeout >= 0
          ? { timeout: rawTimeout }
          : {}),
      });
    }
  }

  return registrations;
}

export interface RegisterHostHooksParams {
  readonly config: Config;
  readonly sessionId: string;
  /** `initialize` 的中立声明袋；只读 `hooks` 一个字段。 （`initialize` の中立的な宣言の入れ物。ここでは `hooks` フィールドだけを読む） */
  readonly declarations: ThreadSessionDeclarations;
  /** 宿主反向请求通道；由会话提供，新会话直接转发 host.requests.runHookCallback。 （ホストへの逆方向リクエストの通り道。セッションが提供し、新しいセッションは host.requests.runHookCallback にそのまま転送する） */
  readonly runHookCallback: ThreadHostRequests['runHookCallback'];
}

/**
 * 把 SDK 在 `initialize` 里声明的 hook 注册进本会话的 hook 系统。必须在构造回包
 * 之前调用，本轮 SessionStart 之后的事件才能命中；没有 `hooks` 字段时为空操作。
 *
 * 日本語
 * SDK が `initialize` で宣言した hook を、このセッションの hook システムに登録する。必ず応答を組み立てる前に
 * 呼ぶこと。そうすれば今回の SessionStart 以降のイベントがこの hook にマッチする。`hooks` フィールドが無ければ何もしない。
 */
export function registerHostHooks(params: RegisterHostHooksParams): void {
  const { config, sessionId, declarations, runHookCallback } = params;
  const registrations = extractHostHookRegistrations(declarations);
  if (registrations.length === 0) return;

  const hookSystem = config.getHookSystem?.();
  if (!hookSystem) {
    runLogger.warn(
      '[thread-session] SDK hooks received but hookSystem is unavailable — skipping registration.',
      { sessionId },
    );
    return;
  }

  for (const registration of registrations) {
    for (const callbackId of registration.callbackIds) {
      hookSystem.registerHook(
        {
          type: HookType.Runtime,
          // 名字里带 callbackId：同一个事件挂多个 SDK hook 时不能互相覆盖。
          // 名前に callbackId を含める: 同じイベントに複数の SDK hook を付けても互いに上書きしないように。
          name: `sdk:${registration.eventName}:${callbackId}`,
          timeout: registration.timeout,
          source: ConfigSource.Runtime,
          statusMessage: `SDK ${registration.eventName} hook`,
          // 【補足】hook 発火時に HookSystem から呼ばれる非同期関数。ホストへ逆方向リクエストを送り、
          // SDK 側コールバックの戻り値（allow/deny などの指示）を await して返す。
          action: async (input, options) => {
            const toolUseId = getHookToolUseId(input);
            // hook 负载（input）刻意不打：里面是工具参数正文。
            // hook のペイロード（input）は意図的にログに出さない: ツール引数の本文が含まれるため。
            runLogger.log('[thread-session] SDK hook callback firing', {
              sessionId,
              eventName: registration.eventName,
              callbackId,
              ...(toolUseId ? { toolUseId } : {}),
            });
            // hook 的身份（callbackId）走具名参数，负载只带数据；subtype 与
            // callback_id 字段名由宿主补。
            // hook の識別子（callbackId）は名前付き引数で渡し、ペイロードにはデータだけを載せる。
            // subtype と callback_id というフィールド名はホストが補う。
            const response = await runHookCallback(
              callbackId,
              {
                input,
                ...(toolUseId ? { tool_use_id: toolUseId } : {}),
              },
              { signal: options?.signal },
            );
            return normalizeHostHookOutput(response, sessionId);
          },
        },
        registration.eventName,
        {
          matcher: registration.matcher,
          source: ConfigSource.Runtime,
        },
      );
    }
  }

  const registeredCount = registrations.reduce(
    (n, r) => n + r.callbackIds.length,
    0,
  );
  runLogger.log(
    `[thread-session] Registered ${registeredCount} SDK hook callback(s).`,
    { sessionId },
  );

  // 文件监听器初始化早于 SDK hook 注册，那时还没有 FileChanged matcher，可能没启动；
  // 注册完补一次刷新。
  // ファイル監視（file watcher）の初期化は SDK hook の登録より先に行われ、その時点では FileChanged の matcher が
  // まだ無いので起動していない可能性がある。登録が終わったら 1 回リフレッシュして補う。
  hookSystem.refreshFileWatcher?.();
}
