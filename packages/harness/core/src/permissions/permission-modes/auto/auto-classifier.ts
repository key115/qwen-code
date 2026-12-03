/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Auto mode's classifier, process-wide.
 *
 * The product owns one instance (commercial entries subclass it); every session
 * borrows it and owns its request judges. What differs per session — transcript,
 * user rules and judges — arrives with each `classify` call; what
 * differs per agent inside a session — the denial streak — lives on that
 * agent's view. Everything else the classifier caches (refusal list,
 * dangerous-rule stash, exit flag) is keyed by session id, so two sessions in
 * one process neither judge with the other's rules nor trip the other's
 * breaker.
 *
 * 日本語
 * auto モードの分類器（プロセス全体で 1 つ）。
 *
 * 製品側がインスタンスを 1 つ所有し（商用版はこれを継承したサブクラスを使う）、各セッションはそれを
 * 借りて使い、リクエストごとの判定器（judge）は自分で持つ。セッションごとに異なるもの
 * （トランスクリプト＝会話履歴、ユーザールール、判定器）は `classify` 呼び出しのたびに渡される。
 * セッション内のエージェントごとに異なるもの（連続拒否回数）は、そのエージェントのビューが持つ。
 * それ以外に分類器がキャッシュするもの（拒否リスト、危険ルールの退避場所、終了フラグ）は
 * セッション ID をキーにしているので、同じプロセス内の 2 つのセッションが互いのルールで判定したり、
 * 互いのブレーカーを作動させたりすることはない。
 *
 * 【補足】このファイルの役割: auto モード全体の中枢。主な機能は
 * - ビュー管理: (sessionId, agentId) ごとの AutoClassifierView（auto-classifier-view.ts）の生成・破棄
 * - 判定: classify() で JEV 判定器 → 失敗時 LLM へフォールバック、または LLM 判定器で判定
 * - 拒否ログ（denials.ts）と危険な allow ルールの一時退避（dangerous-rules.ts）のセッション別管理
 * - auto モード終了時の通知フラグ（attachments/generators/auto-mode-generators.ts が消費）
 * インスタンスは permissions/manager/permission-manager.ts で `new AutoClassifier()` として作られ、
 * session-permission-manager.ts から getView() などで使われる。
 */

import {
  buildClassifierSystemPrompt,
  createClassifierSnapshot,
  type AutoModeClassifierResult,
  type AutoModeClassifierDetails,
  type AutoModeUserConfig,
  type ClassifierMessage,
  type ClassifierRuntime,
  type ClassifierToolLookup,
} from './classifier.js';
import { ClassifierConversation } from './classifier-conversation.js';
import { AutoClassifierView } from './auto-classifier-view.js';
export { AutoClassifierView } from './auto-classifier-view.js';
import {
  createAutoModeDenialLog,
  type AutoModeDenial,
  type AutoModeDenialLog,
} from './denials.js';
import {
  createDangerousRuleStash,
  restoreDangerousAllowRules,
  stripDangerousAllowRules,
  type DangerousRuleStash,
} from './dangerous-rules.js';
import { runLogger } from '../../../utils/runLogger.js';

import {
  readAutoJudgmentSettings,
  type AutoJudgmentSettings,
} from './jev-settings.js';
import type { TypeSafeJudgmentSettings } from '../../../judgment/settings.js';
import type { Judge } from '../../../judgment/types.js';
import { TypeSafeJudge } from '../../../judgment/typesafe.js';
import { customProviderRequest } from '../../../provider/custom/request.js';
import { createClassifierInvoke } from './classifier-llm.js';
import {
  LlmAutoJudge,
  JevAutoJudge,
  type AutoSessionJudges,
} from './auto-judge.js';
import type { Config } from '../../../config/config.js';
import type { PermissionRules } from '../../manager/decision/index.js';
import type { Message } from '../../../protocol/transcript/message.js';

/** 主会话的 auto 视图 key；子 agent 用 agentId。 （メインセッションの auto ビューのキー。サブエージェントは agentId を使う） */
export const SESSION_AUTO_KEY = '';

/** 会话交给分类器的一切：调用入口、输入、规则来源与用户指令。 （セッションが分類器に渡すものすべて: 呼び出し口、入力、ルールの取得元、ユーザー指示） */
// 【補足】関数型のプロパティ（getMessages 等）で渡すのは、判定時点の最新値をその都度読ませるため。
export interface AutoClassifierSession {
  readonly getSessionId: () => string;
  readonly judges?: AutoSessionJudges;
  readonly getMessages: () => readonly Message[];
  readonly getToolLookup: () => ClassifierToolLookup;
  readonly getUserConfig?: () => AutoModeUserConfig | undefined;
  readonly getUserInstructions?: () => string | undefined;
}

/** 主会话对话和工具表，由宿主提供实时读取。 （メインセッションの会話とツール表。ホストがリアルタイムで読み取れるよう提供する） */
export interface SessionClassifierInputs {
  getMessages(): readonly Message[];
  getToolLookup(): ClassifierToolLookup;
}

export class AutoClassifier {
  // ── Per-session state ───────────────────────────────────────────────────
  // セッション単位の状態
  // 【補足】views のキーは `${sessionId}\u0000${agentId}`（NUL 文字区切り）。他はセッション ID がキー。
  // exitAttachments は「auto モードを抜けたことをモデルに通知する添付が必要」なセッションの集合。
  private readonly views = new Map<string, AutoClassifierView>();
  private readonly denialLogs = new Map<string, AutoModeDenialLog>();
  private readonly dangerousRules = new Map<string, DangerousRuleStash>();
  private readonly exitAttachments = new Set<string>();

  // ── Shared settings and shadow bookkeeping ─────────────────────────────
  // 共有設定と shadow（影実行）の記録
  // 【補足】jevSettings は初回読み込み時にキャッシュされ、以降はプロセス内で使い回される。
  private jevSettings?: AutoJudgmentSettings;

  // ── Product hooks ───────────────────────────────────────────────────────
  // 製品側（サブクラス）が上書きするためのフック
  // 【補足】protected メソッドは Java と同様、サブクラスでオーバーライドされる前提。

  /** 用户级 auto 判定设置；商业版提供默认 JEV 后端。 （ユーザーレベルの auto 判定設定。商用版は既定の JEV バックエンドを提供する） */
  protected readJevSettings(): AutoJudgmentSettings {
    return readAutoJudgmentSettings();
  }

  /** 商业版按发布开关启用 JEV；开源版始终使用配置文件。 （商用版はリリーススイッチで JEV を有効化する。OSS 版は常に設定ファイルに従う） */
  protected isJevEnabled(): boolean {
    return true;
  }

  // 【補足】セッションごとの判定器の組を作る。LLM 判定器は常に作り、JEV 判定器は設定に judgment が
  // あるときだけ実際の Judge（TypeSafeJudge）を遅延生成する（無ければ undefined → 判定不能扱い）。
  createSessionJudges(config: Config): AutoSessionJudges {
    return {
      llm: new LlmAutoJudge(createClassifierInvoke(config)),
      jev: new JevAutoJudge({
        createJudge: async () => {
          const settings = this.getJevSettings().judgment;
          return settings
            ? new TypeSafeJudge(
                settings as TypeSafeJudgmentSettings,
                customProviderRequest,
              )
            : undefined;
        },
        getSessionId: () => config.getSessionId(),
        getWorkspace: () => config.getTargetDir(),
        getQuestionMode: () => this.getJevSettings().jevQuestionMode,
      }),
    };
  }

  /** Shadow 对比的上报与开关；由产品覆写。 （Shadow 比較の報告とスイッチ。製品側が上書きする） */
  // 【補足】対応するメソッド本体はこのファイルには無い（コメントだけが残っている）。

  // ── Views ───────────────────────────────────────────────────────────────
  // ビュー
  // 【補足】getView はキーに対応するビューを取得し、無ければ作成して登録する（get-or-create）。
  // releaseView はサブエージェント終了時、disposeSession はセッション終了時に状態を片付ける。

  getView(sessionId: string, agentId: string): AutoClassifierView {
    const key = `${sessionId}\u0000${agentId}`;
    let view = this.views.get(key);
    if (!view) {
      view = new AutoClassifierView(this);
      this.views.set(key, view);
    }
    return view;
  }

  releaseView(sessionId: string, agentId: string): void {
    this.views.delete(`${sessionId}\u0000${agentId}`);
  }

  disposeSession(sessionId: string): void {
    const prefix = `${sessionId}\u0000`;
    for (const key of [...this.views.keys()]) {
      if (key.startsWith(prefix)) this.views.delete(key);
    }
    this.denialLogs.delete(sessionId);
    this.dangerousRules.delete(sessionId);
    this.exitAttachments.delete(sessionId);
  }

  // ── Settings and availability ──────────────────────────────────────────
  // 設定と利用可否

  getJevSettings(): AutoJudgmentSettings {
    // 【補足】`??=` は「左辺が null/undefined のときだけ代入する」演算子。遅延初期化のイディオム。
    return (this.jevSettings ??= this.readJevSettings());
  }

  isJevModeEnabled(): boolean {
    return this.isJevEnabled();
  }

  async getJudge(session: AutoClassifierSession): Promise<Judge | undefined> {
    return session.judges?.jev?.getJudge();
  }

  // 【補足】分類器で判定できるか。LLM 判定器があれば常に可能。無ければ JEV が選択・設定・有効化
  // されているときだけ可能。false なら auto-classifier-view.ts がユーザー確認に切り替える。
  isAvailable(session: AutoClassifierSession | undefined): boolean {
    if (!session) return false;
    if (session.judges?.llm) return true;
    const settings = this.getJevSettings();
    return (
      settings.classifier === 'jev' &&
      settings.judgment !== undefined &&
      Boolean(session.judges?.jev) &&
      this.isJevEnabled()
    );
  }

  /** The classifier's system prompt, with the user's rules folded in. （ユーザーのルールを組み込んだ分類器のシステムプロンプト） */
  buildSystemPrompt(userConfig?: AutoModeUserConfig): string {
    return buildClassifierSystemPrompt(userConfig);
  }

  // ── Classification ──────────────────────────────────────────────────────
  // 判定
  // 【補足】classify() の流れ:
  // 1. 判定に使う情報（会話・操作・ルール）のスナップショットを 1 回だけ作る。
  // 2. JEV が選択・有効・設定済みなら JEV で判定。判定不能でなければ（または中断・LLM 無しなら）その結果を返す。
  //    判定不能なら LLM 判定器にフォールバックし、route='jev_fallback_llm' として返す。
  // 3. JEV を使わない場合は LLM 判定器で判定（route='llm'）。LLM 判定器も無ければ判定不能＋ブロック。

  async classify(
    session: AutoClassifierSession,
    messages: ClassifierMessage[],
    toolName: string,
    input: unknown,
    toolLookup: ClassifierToolLookup,
    signal: AbortSignal,
    conversation = new ClassifierConversation(),
  ): Promise<AutoModeClassifierResult & AutoModeClassifierDetails> {
    // One snapshot per approval, taken before the first await: every route
    // below reads the same transcript, action and rules.
    // 承認 1 回につきスナップショットは 1 つで、最初の await より前に取る。以降のどの経路も
    // 同じトランスクリプト・操作・ルールを読む。
    // 【補足】await の間に会話が進んで内容が変わっても、判定の材料がぶれないようにするため。
    const snapshot = createClassifierSnapshot(
      this.runtime(session),
      messages,
      toolName,
      input,
      toolLookup,
    );
    const { llm, jev } = session.judges ?? {};
    const settings = this.getJevSettings();
    const judgeEnabled =
      settings.classifier === 'jev' ? this.isJevEnabled() : false;
    // Re-read host enablement so a cached Judge cannot outlive a runtime disable.
    // ホスト側の有効化状態を毎回読み直し、キャッシュ済みの Judge が実行時の無効化後も使われ続けないようにする。
    if (judgeEnabled && settings.judgment !== undefined && jev) {
      const started = Date.now();
      const verdict = await jev.judge(snapshot, signal);
      if (!verdict.unavailable || signal.aborted || !llm) {
        return { ...verdict, route: 'jev' };
      }
      const fallbackReason = verdict.transcriptTooLong
        ? ('jev-input-too-long' as const)
        : ('jev-unavailable' as const);
      runLogger.log('Auto classifier: Jev unavailable; falling back to LLM', {
        model: verdict.model,
        fallbackReason,
      });
      const fallback = await llm.judge(snapshot, signal, false, conversation);
      return {
        ...fallback,
        route: 'jev_fallback_llm',
        fallbackReason,
        durationMs: Date.now() - started,
      };
    }

    if (!llm) {
      return {
        shouldBlock: true,
        unavailable: true,
        reason: 'Classifier invoke function not configured',
        model: 'none',
        route: 'llm',
      };
    }

    return {
      ...(await llm.judge(snapshot, signal, false, conversation)),
      route: 'llm',
    };
  }

  // 【補足】判定時のランタイム情報。invokeFn は null にしておき、実際の LLM 呼び出し関数は
  // auto-judge.ts の LlmAutoJudge が差し込む。
  private runtime(session: AutoClassifierSession): ClassifierRuntime {
    return {
      invokeFn: null,
      userConfig: session.getUserConfig?.(),
      userInstructions: session.getUserInstructions?.(),
    };
  }

  async dispose(): Promise<void> {}

  // ── Mode transition ─────────────────────────────────────────────────────
  // モード遷移
  // 【補足】session-permission-manager.ts が auto モードを抜けるときにフラグを立て、
  // attachments/generators/auto-mode-generators.ts が次のターンで消費して「auto モード終了」の通知をモデルに添付する。

  setNeedsExitAttachment(sessionId: string, needed: boolean): void {
    if (needed) this.exitAttachments.add(sessionId);
    else this.exitAttachments.delete(sessionId);
  }

  /** One-shot: a second call returns false unless the session leaves Auto again. （1 回限り: セッションが再び Auto を抜けない限り、2 回目の呼び出しは false を返す） */
  // 【補足】Set.delete() は「要素があって削除できたら true」を返すので、読み取りとクリアを 1 行で兼ねている。
  consumeNeedsExitAttachment(sessionId: string): boolean {
    return this.exitAttachments.delete(sessionId);
  }

  // ── Denial counters and refusals ────────────────────────────────────────
  // 拒否カウンタと拒否ログ
  // 【補足】resetDenialTrackers はセッション内の全エージェントのカウンタをリセットする。
  // recordDenial / getDenials / clearDenials はセッション別の拒否ログ（/permissions の「最近拒否」タブ用）を操作する。

  resetDenialTrackers(sessionId: string): void {
    const prefix = `${sessionId}\u0000`;
    for (const [key, view] of this.views) {
      if (key.startsWith(prefix)) view.resetTracker();
    }
  }

  recordDenial(sessionId: string, denial: AutoModeDenial): void {
    let log = this.denialLogs.get(sessionId);
    if (!log) {
      log = createAutoModeDenialLog();
      this.denialLogs.set(sessionId, log);
    }
    log.record(denial);
  }

  getDenials(sessionId: string): readonly AutoModeDenial[] {
    return this.denialLogs.get(sessionId)?.getAll() ?? [];
  }

  clearDenials(sessionId: string): void {
    this.denialLogs.get(sessionId)?.clear();
  }

  // ── Dangerous allow rules ───────────────────────────────────────────────
  // 危険な allow ルール
  // 【補足】auto モードに入るとき、session-permission-manager.ts が stripDangerousAllowRules() で
  // 「分類器を素通りさせてしまう広すぎる allow ルール」（例: Bash(*)）を一時的に外して退避し、
  // auto モードを抜けるときに restoreDangerousAllowRules() で戻す。実処理は dangerous-rules.ts。

  stripDangerousAllowRules(
    sessionId: string,
    rules: PermissionRules,
  ): PermissionRules {
    return stripDangerousAllowRules(this.dangerousRuleStash(sessionId), rules);
  }

  restoreDangerousAllowRules(
    sessionId: string,
    rules: PermissionRules,
  ): PermissionRules {
    return restoreDangerousAllowRules(
      this.dangerousRuleStash(sessionId),
      rules,
    );
  }

  private dangerousRuleStash(sessionId: string): DangerousRuleStash {
    let stash = this.dangerousRules.get(sessionId);
    if (!stash) {
      stash = createDangerousRuleStash();
      this.dangerousRules.set(sessionId, stash);
    }
    return stash;
  }
}
