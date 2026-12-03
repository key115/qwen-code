/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * `initialize`：握手。它把一串有严格相对顺序的步骤串起来，顺序错了会出故障。
 *
 * 顺序：独立控制面 → `applyInitializeDeclarations`（必须 await）→ `ensureInferenceReady`
 * → 采集产品快照 → 发出 init 能力快照帧 → `setInitialized(true)` → 返回；`recoverHostArtifacts`
 * / `startSessionBroadcast` / `ensureSessionStartHooks` 必须等回包发出之后才执行。
 * 返回的是产品快照，wire 回包体（蛇形键、能力广告、pid 等）由宿主编解码器组装。
 *
 * 日本語
 * `initialize`: ハンドシェイク。相対順序が厳格に決まった一連のステップをつなぐもので、順序を誤ると障害になる。
 *
 * 順序: 独立制御方式の設定 → `applyInitializeDeclarations`（必ず await）→ `ensureInferenceReady`
 * → プロダクトスナップショットの収集 → init 機能スナップショットのフレームを送出 → `setInitialized(true)`
 * → 返す。`recoverHostArtifacts` / `startSessionBroadcast` / `ensureSessionStartHooks` は応答を
 * 送出した後でなければ実行してはならない。返すのはプロダクトスナップショットで、wire の応答本体
 * （スネークケースのキー、機能の広告、pid など）はホストの codec が組み立てる。
 *
 * 【補足】このファイルの役割: SDK が最初に送る `initialize` control_request の処理本体。
 * ThreadSession（threadSession.ts）から委譲される。戻り値の afterResponseSent をホストが応答送出後に
 * 呼ぶことで、「応答 → 後処理」の順序を保証する。
 */

import {
  ASK_USER_ASYNC_TOOL_NAME,
  SLEEP_TOOL_NAME,
  ensureConfigReadyForRequest,
  isAsyncUserInteractionFeatureGateEnabled,
  runLogger,
} from '@qwen-code/core';
import { applyIndependentSessionMode } from '../../../session/permissionMode.js';
import { buildSessionInitializeSnapshot } from '../initialize/sessionInitializeSnapshot.js';
import type { ThreadCallContext } from '../contract/hostContext.js';
import type {
  ThreadInitializeResult,
  ThreadInitializeSnapshot,
  ThreadSessionDeclarations,
} from '../contract/threadSessionTypes.js';
import {
  ThreadCapabilityError,
  type ThreadSessionInternals,
} from '../contract/handlerContract.js';

// 【補足】initialize 本体。二重初期化は 'Already initialized' で拒否する。
// `Object.prototype.hasOwnProperty.call(obj, key)` は「キーが存在するか（値が undefined でも）」の判定で、
// obj 自身の hasOwnProperty が上書きされていても安全に使える定石。
export async function initialize(
  session: ThreadSessionInternals,
  ctx: ThreadCallContext,
  declarations: ThreadSessionDeclarations,
): Promise<ThreadInitializeResult> {
  if (session.isInitialized()) {
    throw new ThreadCapabilityError('Already initialized');
  }

  const hasPermissionMode = Object.prototype.hasOwnProperty.call(
    declarations,
    'permissionMode',
  );
  const hasPlanMode = Object.prototype.hasOwnProperty.call(
    declarations,
    'planMode',
  );
  // 显式声明独立控制面，或带 permissionMode / planMode 任一个，都算独立控制面；
  // 它同时决定回包是否带 permissionMode，以及能力快照里取哪个视图。
  //
  // 日本語
  // 独立制御方式を明示的に宣言した場合、または permissionMode / planMode のいずれかを含む場合は
  // 独立制御方式とみなす。これは応答に permissionMode を含めるか、機能スナップショットでどちらの
  // ビューを使うかも同時に決める。
  // 【補足】permissionMode='auto' の適用だけは推論準備（ensureInferenceReady）の後まで遅延させる
  // （deferAutoMode）。【推測】auto モードはモデル/認証の準備を前提とするため。
  const usesIndependentPlanModeControls =
    declarations['independentPlanModeControls'] === true ||
    hasPermissionMode ||
    hasPlanMode;
  const sessionMode = {
    ...(hasPermissionMode
      ? { permissionMode: declarations['permissionMode'] }
      : {}),
    ...(hasPlanMode ? { planMode: declarations['planMode'] } : {}),
  };
  const deferAutoMode = sessionMode.permissionMode === 'auto';
  if ((hasPermissionMode || hasPlanMode) && !deferAutoMode) {
    applyIndependentSessionMode(session.requireConfig(), sessionMode);
  }
  if (usesIndependentPlanModeControls) {
    session.setIndependentPlanModeControls(true);
  }
  session.setPromptSuggestionsEnabled(
    declarations['promptSuggestions'] === true,
  );
  warnAboutUnsupportedInitializeFields(declarations, session.sessionId);

  // 所有会改变会话装配的声明（hooks / modelPolicyProvider / memory / skillEvolution /
  // systemPrompt / model / contextWindow / skills / mcpServers / agents 等）必须早于
  // ensureInferenceReady 与采集产品快照，相对顺序见 applyInitializeDeclarations 的说明。
  //
  // 日本語
  // セッションの組み立てを変える宣言（hooks / modelPolicyProvider / memory / skillEvolution /
  // systemPrompt / model / contextWindow / skills / mcpServers / agents など）はすべて、
  // ensureInferenceReady とプロダクトスナップショットの収集より前に適用しなければならない。
  // 相対順序は applyInitializeDeclarations の説明を参照。
  // 【補足】phaseLog.phase(名前, 説明, 処理) は処理の所要時間を計測・記録するラッパー。
  // 名前・説明の中国語文字列はログ出力用（例: '应用 initialize 声明' =「initialize 宣言の適用」、
  // '推理就绪' =「推論準備完了」、'采集产品快照' =「プロダクトスナップショットの収集」）。
  await session.phaseLog.phase(
    '应用 initialize 声明',
    '宿主声明落地：hooks / modelPolicy / 产物解析 / memory / skillEvolution / ' +
      'systemPrompt / model / contextWindow / skills / mcpServers / agents',
    () => session.applyInitializeDeclarations(declarations),
  );
  // 必须在采集产品快照之前：快照里的 models 来自目录，未经 reconcile 的会话模型会被推理守卫拒掉。
  // プロダクトスナップショットの収集より前でなければならない: スナップショットの models はカタログ由来で、
  // カタログと突き合わせ（reconcile）ていないセッションモデルは推論ガードに拒否される。
  await session.phaseLog.phase(
    '推理就绪',
    '会话推理身份绑定（refreshAuth 的 per-Config 部分）+ 模型目录等待（服务端）；' +
      '宿主声明了 catalogReadyInitialize 时还含端点选举等待与模型二次归一',
    () => session.ensureInferenceReady(),
  );
  if (deferAutoMode) {
    applyIndependentSessionMode(session.requireConfig(), sessionMode);
  }

  // 【補足】非同期ユーザー対話（asyncUserInteraction）が有効なら、機能ゲートの最終値を確定させ、
  // そのうえで必要なツール（非同期質問ツールと Sleep ツール）がモデルに公開されているかを検証する。
  // 無ければ宣言と矛盾するのでエラーにする。
  const config = session.requireConfig();
  if (config.isAsyncUserInteractionEnabled()) {
    // Freeze the rollout after authentication and before publishing session tools.
    // 認証の後、セッションのツールを公開する前に段階的リリースの設定を確定する。
    await ensureConfigReadyForRequest({ signal: ctx.signal });
    await config.setAsyncUserInteractionEnabled(
      isAsyncUserInteractionFeatureGateEnabled(),
    );
  }
  if (config.isAsyncUserInteractionEnabled()) {
    const toolNames = new Set(
      config
        .getToolRegistry()
        .getModelFunctionDeclarations(config.getModel())
        .map((tool) => tool.name),
    );
    for (const name of [ASK_USER_ASYNC_TOOL_NAME, SLEEP_TOOL_NAME]) {
      if (!toolNames.has(name)) {
        throw new ThreadCapabilityError(
          `asyncUserInteraction conflicts with unavailable tool ${name}`,
        );
      }
    }
  }

  const collected = await session.phaseLog.phase(
    '采集产品快照',
    '回包体：模型目录 / 命令 / 技能 / agents / MCP 状态 / 权限模式',
    () =>
      buildSessionInitializeSnapshot(
        session.requireConfig(),
        { includePermissionMode: usesIndependentPlanModeControls },
        ctx.signal,
      ),
  );
  // memory / evolution 声明的产物只合并进回包，不进能力快照；wire 键位由宿主的回包组装补。
  // memory / evolution 宣言の成果物は応答にだけマージし、機能スナップショットには入れない。wire のキー配置はホストの応答組み立てが補う。
  const snapshot: ThreadInitializeSnapshot = {
    ...collected,
    ...session.getInitializeDeclarationProducts(),
  };
  // 能力快照必须在回包之前发出：上游靠这一帧发现 msg_lifecycle_v1，晚了会在首个 result 到达时
  // 直接关会话。
  //
  // 日本語
  // 機能スナップショットは応答より前に送出しなければならない: 上流はこのフレームで msg_lifecycle_v1
  // （メッセージライフサイクル機能）を発見するので、遅れると最初の result が届いた時点でセッションを閉じてしまう。
  await session.phaseLog.phase('init 帧装配与发射', '能力快照帧出门，宿主据此发现会话已可用', async () => {
    await session.emitInitSnapshot();
    session.setInitialized(true);
  });
  // 两个时间界（拿到 sessionId / 会话真正可用）都打点，三段耗时才切得开。
  // 2 つの時点（sessionId の取得 / セッションが本当に使えるようになった時点）の両方に印を付けて、3 区間の所要時間を切り分けられるようにする。
  session.phaseLog.summary('init 帧出门（会话可用）');

  return {
    snapshot,
    afterResponseSent: async () => {
      // Host artifact 快照的启动期恢复是 best-effort：回包已出门，失败不影响它。
      // ホスト artifact スナップショットの起動時復元はベストエフォート: 応答は送出済みなので、失敗しても影響しない。
      session.recoverHostArtifacts();
      // 广播面在回包之后启动；命令目录初始指纹取自快照里的 commands，早一步会重复发变更通知。
      // ブロードキャストは応答の後に開始する。コマンド一覧の初期フィンガープリントはスナップショットの commands から取るので、早いと変更通知を重複して送ってしまう。
      session.startSessionBroadcast(declarations, snapshot.commands);
      // SessionStart hook 在回包与广播面之后触发；thread 侧 runner 懒建，
      // 早到的声明由 pendingRunnerDeclarations 暂存、buildRunner 时回放。
      //
      // 日本語
      // SessionStart hook は応答とブロードキャストの後に発火する。thread 側の runner は遅延生成なので、
      // 早く届いた宣言は pendingRunnerDeclarations に一時保存し、buildRunner のときに再適用する。
      await session.ensureSessionStartHooks();
    },
  };
}

/**
 * initialize 声明里「只记录、不消费」的字段：目前只有 `initializeTimeoutMs`
 * （共享实现用它给目录等待设超时，进程内会话走 `waitModels: true` 的既有路径）。
 *
 * 日本語
 * initialize 宣言のうち「記録するだけで消費しない」フィールド: 現時点では `initializeTimeoutMs` のみ
 * （共有実装はこれでカタログ待ちのタイムアウトを設定するが、プロセス内セッションは `waitModels: true`
 * の既存経路を通る）。該当フィールドがあれば警告ログを出すだけ。
 */
function warnAboutUnsupportedInitializeFields(
  declarations: ThreadSessionDeclarations,
  sessionId: string,
): void {
  const recordedOnly = ['initializeTimeoutMs'].filter((field) =>
    Object.prototype.hasOwnProperty.call(declarations, field),
  );
  if (recordedOnly.length === 0) return;
  runLogger.warn(
    '[thread-session] initialize fields recorded but not consumed in-process',
    { sessionId, fields: recordedOnly },
  );
}
