/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * `can_use_tool` 出站通道：会话 → 宿主的权限询问。
 *
 * 只产产品级询问、只消费产品级判决：不构造帧，不认识 request_id；wire 字段投影、
 * control_request 信封与回执关联全归宿主。询问内容（title / description / details）
 * 是产品事实，算在同目录 `sessionPermissionPrompt.ts`。
 *
 * 询问的作废是本会话私有的：每个提示一只 AbortController，turn 中止与撤回都表达为
 * abort 它，宿主把中止翻成落定结果并负责把提示从上游撤下。
 *
 * 日本語
 * `can_use_tool` 送信チャネル: セッション → ホストへの権限確認（「このツールを実行してよいか？」）。
 *
 * ここではプロダクトレベルの問い合わせを作り、プロダクトレベルの判定だけを受け取る: フレームは組み立てず、
 * request_id も知らない。wire フィールドへの写像、control_request のエンベロープ、応答の関連付けはすべて
 * ホストの責務。問い合わせ内容（title / description / details）はプロダクト上の事実で、同じディレクトリの
 * `sessionPermissionPrompt.ts` で計算する。
 *
 * 問い合わせの無効化はこのセッション内部の事情: プロンプトごとに AbortController を 1 つ持ち、ターンの中断も
 * 取り下げ（withdraw）もそれを abort することで表現する。ホストは中断を確定結果に変換し、上流から
 * プロンプトを取り下げる責任を持つ。
 */

// 【補足】このファイルの役割:
// - core の権限システム（ask ハンドラー）が「ユーザーに確認が必要」と判断したとき、その確認をホスト
//   （SDK の canUseTool コールバックやデーモンの UI）へ送り、返ってきた allow/deny を core に返す。
// - 呼び出し元: thread-session/threadSession.ts の assembleQueryRunner() 内で installThreadPermissionHandling() を呼ぶ。
// - 同時に PermissionRequest hook とも競争（race）させ、先に判定を出した方が勝つ（withPermissionRequestHookHandler）。
// - doom-loop ガード（同一ツール呼び出しの繰り返し検出）の「続行してよいか」確認も同じチャネルを使う。
// - 確定のたびに sessionAskChannel.ts の recordSessionAsk() で「プロンプトが答えた」事実を記録してから settle する。

import { randomUUID } from 'node:crypto';
import {
  buildCanUseToolPromptDetails,
  getCanUseToolDescription,
  getCanUseToolTitle,
} from './sessionPermissionPrompt.js';
import { recordSessionAsk } from './sessionAskChannel.js';
import {
  REPEATED_TOOL_CALL_PERMISSION_KIND,
  createAskHandler,
  createPermissionRequestHookBridge,
  permissionPromptNotifier,
  runLogger,
  withPermissionRequestHookHandler,
  type AskPrompt,
  type AskSettlement,
  type Config,
  type ConfirmContinuation,
  type ContinuationRequest,
  type SerializableConfirmationDetails,
} from '@qwen-code/core';
import { getCanUseToolPresentation } from '../../../utils/canUseToolPresentation.js';
import type { ThreadCanUseToolHandler } from '../contract/hostContext.js';

// 【補足】チャネル本体（createThreadPermissionChannel）に渡す内部用パラメーター。canUseTool が必須になっている点が
// 下の ThreadPermissionHandlingParams との違い。
export interface ThreadPermissionChannelParams {
  readonly config: Config;
  /** 宿主的许可询问反向请求；wire 投影、关联与回执解析都归宿主。 （ホストへの権限確認の逆方向リクエスト。wire への写像、関連付け、応答の解析はすべてホストの責務） */
  readonly canUseTool: ThreadCanUseToolHandler;
  /** 取当前 turn 的 signal：询问随 turn 一起作废。 （現在のターンのシグナルを取得する。問い合わせはターンと一緒に無効になる） */
  readonly getSignal: () => AbortSignal | undefined;
  /** 绑本会话的 turn 中止——deny 带 interrupt 时要用。 （このセッションのターン中断にバインドされた関数。deny に interrupt が付いているときに使う） */
  readonly onInterrupt: () => void;
  /** ask 指标归因：询问由具名工具还是 stdio 控制通道承载。 （ask メトリクスの帰属: 問い合わせが名前付きツールで運ばれたか、stdio の制御チャネルで運ばれたか） */
  // 【補足】'stdio_control' | 'named_tool' は文字列リテラルのユニオン型（Java の enum に近い使い方）。
  readonly promptChannel: 'stdio_control' | 'named_tool';
}

export interface ThreadPermissionHandlingParams {
  readonly config: Config;
  /**
   * 宿主提供的许可询问回调。**是否提供由宿主决定**：缺席表示宿主没有人可以应答，
   * 会话不装 can_use_tool 控制通道，交给 PermissionRequest hook 串行裁决（无裁决
   * 即拒绝）。参数层判断都在宿主，会话不解析 argv。
   *
   * 日本語
   * ホストが提供する権限確認コールバック。**提供するかどうかはホストが決める**: 無い場合は「ホスト側に
   * 答えられる人がいない」ことを意味し、セッションは can_use_tool 制御チャネルを取り付けず、
   * PermissionRequest hook に順番に判定させる（判定が無ければ拒否）。引数レベルの判断はすべてホスト側で行い、
   * セッションは argv を解析しない。
   */
  readonly canUseTool?: ThreadCanUseToolHandler;
  /** ask 指标归因；仅在 canUseTool 存在时有意义，缺省按 stdio 控制通道记。 （ask メトリクスの帰属。canUseTool があるときだけ意味を持ち、省略時は stdio 制御チャネルとして記録する） */
  readonly permissionPromptChannel?: 'stdio_control' | 'named_tool';
  /** 取当前 turn 的 signal：询问随 turn 一起作废。 （現在のターンのシグナルを取得する。問い合わせはターンと一緒に無効になる） */
  readonly getSignal: () => AbortSignal | undefined;
  /** 绑本会话的 turn 中止——deny 带 interrupt 时要用。 （このセッションのターン中断にバインドされた関数。deny に interrupt が付いているときに使う） */
  readonly onInterrupt: () => void;
}

/**
 * 权限裁决的会话侧分流：宿主提供 canUseTool 时装 can_use_tool 控制通道，与
 * PermissionRequest hook 竞速；没提供则只留 hook-only handler。
 *
 * 后者串行裁决、无裁决 fail-closed 拒绝；装通道会让宿主的「未提供回调」错误回包
 * 抢先落定，把 hook 的 allow 裁决当迟到者丢弃。
 *
 * 日本語
 * 権限判定のセッション側の振り分け: ホストが canUseTool を提供していれば can_use_tool 制御チャネルを取り付け、
 * PermissionRequest hook と競争させる。提供されていなければ hook だけのハンドラーを残す。
 *
 * 後者は順番に判定し、判定が無ければフェイルクローズ（fail-closed＝安全側）で拒否する。もしここで
 * チャネルを取り付けてしまうと、ホストの「コールバック未提供」エラー応答が先に確定し、hook の allow 判定が
 * 遅れて来たものとして捨てられてしまう。
 */
export function installThreadPermissionHandling(
  params: ThreadPermissionHandlingParams,
): void {
  if (params.canUseTool) {
    const channelParams: ThreadPermissionChannelParams = {
      config: params.config,
      canUseTool: params.canUseTool,
      getSignal: params.getSignal,
      onInterrupt: params.onInterrupt,
      promptChannel: params.permissionPromptChannel ?? 'stdio_control',
    };
    createThreadPermissionChannel(channelParams);
    // 宿主有 can_use_tool 通道时，doom-loop 守卫的续跑确认也必须走它：漏接这条接线
    // 会让 confirmContinuation 恒为 undefined，第 5 次相同调用被直接拒绝、整轮终止。
    // ホストに can_use_tool チャネルがある場合、doom-loop ガード（同じ呼び出しの繰り返し検出）の続行確認も
    // このチャネルを通す必要がある。この配線を忘れると confirmContinuation が常に undefined になり、
    // 5 回目の同一呼び出しがそのまま拒否されてターン全体が終了してしまう。
    params.config.confirmContinuation = createThreadContinuation(channelParams);
    return;
  }

  // 有 hook 系统则装 hook-only handler（串行裁决），没有则装 undefined——
  // 「没人可问」的唯一安全解读是拒绝每一次 ask。
  // hook システムがあれば hook だけのハンドラー（順番に判定）を取り付け、無ければ undefined を設定する。
  // 「誰にも問い合わせられない」の唯一の安全な解釈は、すべての ask を拒否することである。
  const bridge = createPermissionRequestHookBridge(params.config);
  params.config.setPermissionAskHandler(
    bridge ? withPermissionRequestHookHandler(undefined, bridge) : undefined,
  );
  // doom-loop 守卫同理解读：没人可问，续跑必须被拒绝而不是被假定同意。
  // doom-loop ガードも同じ解釈: 誰にも問い合わせられないなら、続行は同意とみなさず拒否しなければならない。
  params.config.confirmContinuation = undefined;
  runLogger.log('[thread-session] hook-only permission handler installed', {
    sessionId: params.config.getSessionId(),
    hookBridge: bridge !== undefined,
  });
}

/** doom-loop 续跑确认的 details。 （doom-loop の続行確認用の details） */
function continuationConfirmationDetails(
  request: ContinuationRequest,
): SerializableConfirmationDetails {
  return {
    type: REPEATED_TOOL_CALL_PERMISSION_KIND,
    title: request.title,
    toolName: request.toolName,
    repeatCount: request.repeatCount,
    threshold: request.threshold,
    inputPreview: request.inputPreview ?? '',
  };
}

/**
 * 续跑确认复用宿主的 can_use_tool 通道，带 repeated_tool_call 专属 details /
 * permission_kind，宿主据此渲染确认卡片。只有 permissionScope 'session' 表示会话内
 * 始终允许，其余批准只放行一次；无应答（撤回 / 中止）按拒绝结算。
 *
 * 日本語
 * 続行確認はホストの can_use_tool チャネルを再利用し、repeated_tool_call 専用の details / permission_kind を
 * 付ける。ホストはこれを見て確認カードを描画する。permissionScope が 'session' のときだけ「このセッション中は
 * 常に許可」を意味し、それ以外の承認は 1 回だけ通す。応答が無い場合（取り下げ / 中断）は拒否として確定する。
 *
 * 【補足】戻り値は core の ConfirmContinuation 型の関数で、config.confirmContinuation に設定され、
 * core の doom-loop ガードから呼ばれる。toolUseId は実在のツール呼び出しではないので randomUUID() で生成している。
 */
function createThreadContinuation(
  params: ThreadPermissionChannelParams,
): ConfirmContinuation {
  return async (request) => {
    const details = continuationConfirmationDetails(request);
    try {
      const decision = await params.canUseTool(
        {
          toolName: request.toolName,
          input: {},
          suggestions: [],
          blockedPath: undefined,
          title: request.title,
          description: `Repeated ${request.toolName} call with identical input`,
          toolUseId: randomUUID(),
          displayName: request.toolName,
          details,
          permissionKind: REPEATED_TOOL_CALL_PERMISSION_KIND,
          options: getCanUseToolPresentation(details).options,
        },
        { signal: request.signal ?? params.getSignal() },
      );
      if (decision.behavior === 'deny') {
        return decision.message
          ? { outcome: 'deny', reason: decision.message }
          : { outcome: 'deny' };
      }
      return decision.permissionScope === 'session'
        ? { outcome: 'session' }
        : { outcome: 'once' };
    } catch {
      // 无人应答不等于批准：撤回、turn 中止与通道断开都结算成拒绝。
      // 誰も答えないことは承認ではない: 取り下げ、ターン中断、チャネル切断はすべて拒否として確定する。
      return { outcome: 'deny', reason: 'aborted' };
    }
  };
}

/**
 * 【補足】can_use_tool チャネル本体を作り、config.setPermissionAskHandler() で core に取り付ける。
 *
 * 処理の流れ（1 回の権限確認）:
 * 1. core が ask を必要と判断 → createAskHandler が present(prompt, settle) を呼ぶ。
 * 2. プロンプト専用の AbortController を作り、ターンのシグナルが abort されたら連動して abort するよう登録する。
 * 3. 非同期で details を構築し、ホストの canUseTool() に問い合わせて判定を await する。
 * 4. 判定（approved / rejected）または中断（aborted）を recordSessionAsk() で記録してから settle() する。
 * 5. present() が返す関数は「取り下げ（teardown）」用で、core が不要になった確認を引っ込めるときに呼ばれる。
 */
export function createThreadPermissionChannel(
  params: ThreadPermissionChannelParams,
): void {
  const sessionId = params.config.getSessionId();

  const handler = createAskHandler(
    {
      present(prompt: AskPrompt, settle: (result: AskSettlement) => void) {
        // 提示被呈现的这一刻起算等待跨度：每条 settle 前的 record 都拿它算
        // waitLatencyMs。
        // プロンプトが提示されたこの瞬間から待ち時間を計測する: settle 前の各 record がこれを使って
        // waitLatencyMs を計算する。
        const startedAt = Date.now();
        const toolDef = params.config.toolRegistry.getTool(prompt.toolName);

        // 每个提示一只中止控制器：撤回（teardown）与 turn 中止都汇聚到它，宿主把
        // 中止翻成落定结果——会话不再持有 pending 关联表。
        // プロンプトごとに中断コントローラーを 1 つ用意する: 取り下げ（teardown）もターン中断もここに集約し、
        // ホストが中断を確定結果に変換する。セッションは保留中リクエストの対応表を持たなくて済む。
        const promptAbort = new AbortController();
        const turnSignal = params.getSignal();
        const forwardTurnAbort = () => promptAbort.abort();
        if (turnSignal) {
          if (turnSignal.aborted) {
            promptAbort.abort();
          } else {
            turnSignal.addEventListener('abort', forwardTurnAbort, {
              once: true,
            });
          }
        }

        // 【補足】取り下げ済みフラグ。true になった後に届いた結果は settle も record もせずに捨てる。
        let tornDown = false;

        // details 要先算出来才能定 title / description，所以询问的发起是异步的；
        // 中止控制器在同步段就已经建好，撤回与 turn 中止的关联不依赖这一步。
        // title / description を決めるには先に details を計算する必要があるので、問い合わせの発行は非同期になる。
        // 中断コントローラーは同期部分で作成済みなので、取り下げやターン中断との連動はこの非同期処理に依存しない。
        // 【補足】`void (async () => { ... })()` は「非同期の即時実行関数を起動し、Promise を待たない」ことを
        // 明示する書き方（present() 自体は同期的に取り下げ関数を返す必要があるため）。
        void (async () => {
          try {
            const details = await buildCanUseToolPromptDetails(
              params.config,
              prompt,
              toolDef,
            );
            // 发起前就已作废（撤回或 turn 中止）：询问不该再出去。撤回由 teardown
            // 接管；被撤回时不 settle 也不 record——撤回不算一次提示应答。
            // 発行前に既に無効化されている（取り下げ、またはターン中断）: 問い合わせはもう送るべきでない。
            // 取り下げの場合は teardown が引き継ぐ。取り下げ時は settle も record もしない——取り下げは
            // プロンプトへの応答とはみなさないため。
            if (promptAbort.signal.aborted) {
              if (!tornDown) {
                runLogger.log(
                  '[thread-session] permission ask aborted before dispatch',
                  {
                    sessionId,
                    toolName: prompt.toolName,
                    toolUseId: prompt.toolUseId,
                  },
                );
                recordSessionAsk(
                  params.config.permissionAskChannel.askFacts,
                  prompt.toolUseId,
                );
                settle({ kind: 'aborted' });
              }
              return;
            }
            // 权限询问发出：只记工具名，不记 input / details / title / description
            // 等正文——那些可能含工具参数与路径。
            // 権限確認を送信: ログにはツール名だけを記録し、input / details / title / description などの本文は
            // 残さない——ツール引数やパスが含まれている可能性があるため。
            runLogger.log('[thread-session] permission ask dispatched', {
              sessionId,
              toolName: prompt.toolName,
              toolUseId: prompt.toolUseId,
            });
            const decision = await params.canUseTool(
              {
                toolName: prompt.toolName,
                // 投影后的 input，不是原始 input——见 core 的 promptForCheck。
                // 写像（projection）後の input であって、元の input ではない——core の promptForCheck を参照。
                input: prompt.input,
                // 为什么会被问：suggestions / blockedPath 让 SDK 消费方能程序化
                // 判断，而不是只看到一句提示语。wire 投影归宿主。
                // なぜ確認されたのか: suggestions / blockedPath があることで、SDK 利用側は 1 行の文言を見るだけでなく
                // プログラム的に判断できる。wire への写像はホストの責務。
                suggestions: prompt.suggestions ?? [],
                blockedPath: prompt.reason.blockedPath,
                title: getCanUseToolTitle(details) || undefined,
                description: getCanUseToolDescription(
                  details,
                  toolDef,
                  prompt.input,
                  prompt.toolName,
                ),
                // 这三个字段需要 prompt 与工具实例，二者都在本函数作用域内。
                // この 3 つのフィールドには prompt とツールインスタンスが必要で、どちらもこの関数のスコープ内にある。
                // 【補足】persistable === false（「常に許可」として保存できない確認）のときだけ、保存系の選択肢を
                // 除いた options を明示的に渡す。
                toolUseId: prompt.toolUseId,
                displayName: toolDef?.displayName ?? prompt.toolName,
                details,
                ...(prompt.persistable === false
                  ? { options: getCanUseToolPresentation(details, false).options }
                  : {}),
              },
              { signal: promptAbort.signal },
            );
            // 撤回后晚到的判决按孤儿丢弃。
            // 取り下げ後に遅れて届いた判定は孤児として捨てる。
            if (tornDown) return;
            if (promptAbort.signal.aborted) {
              // turn 中止与应答竞速：询问随 turn 一起作废，判决不再采用。record
              // 必须在 settle 前，执行门才读得到。
              // ターン中断と応答が競合した: 問い合わせはターンと一緒に無効になり、判定はもう採用しない。
              // record は settle より前でなければならない。そうでないと実行ゲートが読めない。
              runLogger.log('[thread-session] permission ask aborted', {
                sessionId,
                toolName: prompt.toolName,
                toolUseId: prompt.toolUseId,
                waitMs: Date.now() - startedAt,
              });
              recordSessionAsk(
                params.config.permissionAskChannel.askFacts,
                prompt.toolUseId,
              );
              settle({ kind: 'aborted' });
              return;
            }
            if (decision.behavior === 'deny') {
              if (decision.interrupt) params.onInterrupt();
              // 拒绝理由正文（decision.message）刻意不打：它可能回显工具参数内容。
              // 拒否理由の本文（decision.message）は意図的にログに出さない: ツール引数の内容を含み得るため。
              runLogger.log('[thread-session] permission denied', {
                sessionId,
                toolName: prompt.toolName,
                toolUseId: prompt.toolUseId,
                interrupt: decision.interrupt === true,
                hasMessage: Boolean(decision.message),
                waitMs: Date.now() - startedAt,
              });
              const settlement: AskSettlement = decision.message
                ? { kind: 'rejected', reason: decision.message }
                : { kind: 'rejected' };
              // 正是这条 record 让执行门把拒绝归成 winnerParty 'prompt'，从而落盘
              // toolDenialKind 'user-rejected' 与拒绝理由。
              // まさにこの record によって、実行ゲートは拒否を winnerParty 'prompt' に帰属させ、
              // toolDenialKind 'user-rejected' と拒否理由を記録（永続化）できる。
              recordSessionAsk(
                params.config.permissionAskChannel.askFacts,
                prompt.toolUseId,
              );
              settle(settlement);
              return;
            }
            // 判决契约（ThreadCanUseToolDecision）不携带 updatedPermissions——
            // 回执里权限更新的解析与应用属于 wire 层，随投影一起归宿主侧。
            // 判定の契約（ThreadCanUseToolDecision）は updatedPermissions を持たない——応答に含まれる権限更新の
            // 解析と適用は wire 層の仕事であり、写像と一緒にホスト側の責務。
            // 【補足】updatedInput があれば、ユーザー/SDK が編集したツール引数で実行させる（approved の input）。
            runLogger.log('[thread-session] permission approved', {
              sessionId,
              toolName: prompt.toolName,
              toolUseId: prompt.toolUseId,
              inputUpdated: isRecord(decision.updatedInput),
              waitMs: Date.now() - startedAt,
            });
            const settlement: AskSettlement = {
              kind: 'approved',
              ...(isRecord(decision.updatedInput)
                ? { input: decision.updatedInput }
                : {}),
            };
            recordSessionAsk(
              params.config.permissionAskChannel.askFacts,
              prompt.toolUseId,
            );
            settle(settlement);
          } catch (error) {
            // 没有应答不等于拒绝：turn 中止、撤回或会话 teardown 都会让宿主把在途
            // 询问落定成失败。撤回（tornDown）时不再 settle，也不 record。
            // 応答が無いことは拒否と同じではない: ターン中断、取り下げ、セッションの teardown はいずれも、ホストに
            // 送信中の問い合わせを失敗として確定させる。取り下げ（tornDown）時は settle も record もしない。
            // 【補足】ここでは aborted として確定する（rejected ではない）ので、「ユーザーが拒否した」扱いにはならない。
            if (!tornDown) {
              runLogger.log('[thread-session] permission ask failed', {
                sessionId,
                toolName: prompt.toolName,
                toolUseId: prompt.toolUseId,
                waitMs: Date.now() - startedAt,
                error,
              });
              recordSessionAsk(
                params.config.permissionAskChannel.askFacts,
                prompt.toolUseId,
              );
              settle({ kind: 'aborted' });
            }
          } finally {
            // 【補足】リスナーを外してリークを防ぐ（ターンのシグナルはプロンプトより長生きするため）。
            turnSignal?.removeEventListener('abort', forwardTurnAbort);
          }
        })();

        return () => {
          tornDown = true;
          runLogger.log('[thread-session] permission ask withdrawn', {
            sessionId,
            toolName: prompt.toolName,
            toolUseId: prompt.toolUseId,
          });
          // 撤回通过 abort 本提示的信号表达；把提示从上游真的撤下（cancel 帧）
          // 是宿主在信号上挂的等待里做的事。
          // 取り下げはこのプロンプトのシグナルを abort することで表現する。上流から実際にプロンプトを引っ込める
          // （cancel フレームを送る）のは、ホストがこのシグナルに付けた待機処理の仕事。
          promptAbort.abort();
        };
      },
    },
    {
      // 提示真正被呈现时发 Notification/permission_prompt hook 事件。通知器是
      // fire-and-forget：只发事件、不落定这次询问；没有 hook 系统时什么都不发。
      // プロンプトが実際に提示されたときに Notification/permission_prompt hook イベントを発行する。通知器は
      // fire-and-forget（投げっぱなし）: イベントを出すだけで、この問い合わせを確定させない。hook システムが無ければ何も出さない。
      onPromptShown: permissionPromptNotifier(params.config),
      getCurrentMode: () => params.config.getPermissionMode(),
      // recheck 落定的询问由 createAskHandler 自己记 winnerParty 'recheck'，走同一个
      // store；缺了它，执行门读到 undefined，拒绝归因失效。
      // recheck（再チェック）で確定した問い合わせは createAskHandler 自身が winnerParty 'recheck' を同じ store に
      // 記録する。これが無いと実行ゲートは undefined を読み、拒否の帰属判定が機能しなくなる。
      getAskFacts: () => params.config.permissionAskChannel.askFacts,
    },
  );

  // PermissionRequest hook 与通道竞速：谁先给出裁决谁赢。没有 hook 系统时
  // createPermissionRequestHookBridge 返回 undefined，装裸 handler。
  // PermissionRequest hook とチャネルを競争させる: 先に判定を出した方が勝つ。hook システムが無い場合は
  // createPermissionRequestHookBridge が undefined を返すので、素のハンドラーを取り付ける。
  const bridge = createPermissionRequestHookBridge(params.config);
  params.config.setPermissionAskHandler(
    bridge ? withPermissionRequestHookHandler(handler, bridge) : handler,
  );
  runLogger.log('[thread-session] permission channel installed', {
    sessionId: params.config.getSessionId(),
    hookBridge: bridge !== undefined,
  });
}

// 【補足】null でないオブジェクトかを判定する型ガード（配列も true になる点に注意）。
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}
