/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ToolCheckContext,
  AutoClassifierView as AutoClassifierViewContract,
} from '../../manager/decision/index.js';
import { createDenialTracker, type DenialTracker } from './denial-tracking.js';
import {
  AUTO_MODE_BREAKER_DECISION_POINT,
  type ToolPermissionReason,
} from '../../../tools/tool-checkers/checker-reasons.js';
import type { ToolPermissionResult } from '../../../tools/tool-checkers/rule-precedence.js';
import { createEmptyToolLookup, toClassifierMessages } from './classifier.js';
import type {
  AutoClassifier,
  AutoClassifierSession,
} from './auto-classifier.js';
import type { Message } from '../../../protocol/transcript/message.js';
import { evaluateAutoReview } from './auto-review-policy.js';
import { ClassifierConversation } from './classifier-conversation.js';

// 【補足】このファイルの役割: auto モードで、エージェント 1 つ分の判定窓口（ビュー）を実装する。
// 権限マネージャー（permissions/manager/permission-manager.ts）が「本来ならユーザーに確認（ask）する」
// ツール呼び出しについて classify() を呼び、ここで次の順に処理して allow / deny / ask を返す。
// 1. auto-review-policy.ts の一次審査。危険でなければ LLM を呼ばずに許可。
// 2. 分類器が使えなければユーザー確認に戻す（escalateToAsk）。
// 3. 共有の AutoClassifier（auto-classifier.ts）で LLM/JEV 判定し、結果に応じて許可・拒否・確認。
// 4. 拒否が続いたらサーキットブレーカー（denial-tracking.ts）でユーザー確認に切り替える。
// 拒否は AutoClassifier の拒否ログ（denials.ts）に記録され、/permissions ダイアログに表示される。

// 【補足】権限チェック結果のうち kind が 'ask'（ユーザーに確認すべき）のものだけを表す型。
type Ask = Extract<ToolPermissionResult, { kind: 'ask' }>;

/** What the registration knows about a tool that the view cannot see on the context. （ツール登録側が知っていて、ビューがコンテキストからは見えないツール情報） */
export interface AutoModeToolFacts {
  toolName: string;
}

/** 每个 Agent 独立保存拒绝计数，并把模型判断转换成权限结果。 （エージェントごとに拒否回数を独立して保持し、モデルの判定を権限チェック結果に変換する） */
// 【補足】`implements AutoClassifierViewContract<…>` は manager/decision 側で定義された契約（インターフェース）。
// tracker（拒否カウンタ）と conversation（分類器との対話履歴）はビュー＝エージェントごとに独立している。
export class AutoClassifierView
  implements AutoClassifierViewContract<ToolPermissionReason>
{
  private tracker: DenialTracker = createDenialTracker();
  readonly conversation = new ClassifierConversation();

  constructor(private readonly classifier: AutoClassifier) {}

  // 【補足】拒否カウンタを作り直す（モード切り替え時などに呼ばれる【推測】）。
  resetTracker(): void {
    this.tracker = createDenialTracker();
  }

  // 【補足】アロー関数のプロパティとして定義しているので、メソッドを取り出して単独で渡しても
  // this が失われない（Java のメソッド参照に近い感覚で使える）。
  // messages を省略した場合は session.getMessages() の会話履歴を使う。
  readonly classify = async (
    facts: AutoModeToolFacts,
    input: Record<string, unknown>,
    ctx: ToolCheckContext<ToolPermissionReason>,
    ask: Ask,
    messages?: readonly unknown[],
    session?: AutoClassifierSession,
  ): Promise<ToolPermissionResult> => {
    const classifier = this.classifier;
    const tracker = this.tracker;

    // 【補足】一次審査。結果は ask.extra.autoReview に載せ、以降のどの結果にも引き継ぐ（診断用）。
    const review = await evaluateAutoReview(facts.toolName, input, ctx, ask);
    ask = { ...ask, extra: { ...ask.extra, autoReview: review } };
    if (review.reason === 'no_match' || review.reason === 'non_shell') {
      tracker.recordAllow();
      return {
        kind: 'allow',
        extra: { ...ask.extra, decisionPoint: 'mode.auto_blacklist.allow' },
      };
    }

    if (!classifier.isAvailable(session)) {
      return escalateToAsk(classifier, session, facts, input, ask, {
        message: unavailableMessage(facts.toolName),
        detail: 'Classifier invoke function not configured',
        decisionPoint: 'mode.auto_classifier_unavailable.keep_ask',
        denialKind: 'automode-unavailable',
      });
    }

    const verdict = await classifier.classify(
      session!,
      toClassifierMessages(
        (messages as readonly Message[] | undefined) ?? session!.getMessages(),
      ),
      facts.toolName,
      input,
      session!.getToolLookup() ?? createEmptyToolLookup(),
      ctx.signal ?? new AbortController().signal,
      this.conversation,
    );

    // Every result below preserves ask.extra, including failures and the
    // circuit breaker. Keep the guarded check on this path, never on session state.
    // 以下のすべての結果は、失敗時やサーキットブレーカー作動時も含めて ask.extra を保持する。
    // ガード付きのチェックはこの経路上で行い、セッション状態には決して持たせないこと。
    // 【補足】ここでは分類器がどの経路（route: LLM/JEV 等）で判定したか、フォールバック理由を記録している。
    ask = {
      ...ask,
      extra: {
        ...ask.extra,
        autoClassifier: {
          route: verdict.route,
          ...(verdict.fallbackReason
            ? { fallbackReason: verdict.fallbackReason }
            : {}),
        },
      },
    };

    if (verdict.transcriptTooLong) {
      // The classifier never saw the action, so this is not a verdict about
      // it: hand it to the user and leave the denial streak alone. Checked
      // before `unavailable`, which would otherwise turn it into a deny.
      // 分類器は操作自体を見ていない（会話が長すぎて入らなかった）ので、これは操作についての判定ではない。
      // ユーザーに判断を委ね、連続拒否カウントには触れない。`unavailable` より先に調べるのは、
      // そうしないと拒否扱いになってしまうため。
      // 【補足】`...ask` で kind:'ask' のまま返すので、結果は「ユーザーに確認」になる。
      record(classifier, session, facts.toolName, input, verdict.reason);
      return {
        ...ask,
        reason: {
          message: verdict.reason,
          attribution: { type: 'other', reason: verdict.reason },
          decisionPoint: 'mode.auto_transcript_too_long.keep_ask',
        },
      };
    }

    if (verdict.unavailable) {
      return escalateToAsk(classifier, session, facts, input, ask, {
        message: unavailableMessage(facts.toolName),
        detail: verdict.reason,
        decisionPoint: 'mode.auto_classifier_unavailable.keep_ask',
        denialKind: 'automode-unavailable',
      });
    }

    // 【補足】分類器の応答が解釈できなかった場合は拒否（フェイルクローズ）。ただしブレーカーのカウントはしない。
    if (verdict.parsingError) {
      return denyByClassifier(
        classifier,
        session,
        facts.toolName,
        input,
        verdict.reason,
        {
          message: rejectionMessage(verdict.reason),
          decisionPoint: 'mode.auto_classifier_parse_error.deny',
          denialKind: 'automode-parsing-error',
        },
        ask,
      );
    }

    if (verdict.shouldBlock) {
      const denial = denyByClassifier(
        classifier,
        session,
        facts.toolName,
        input,
        verdict.reason,
        {
          message: rejectionMessage(verdict.reason),
          decisionPoint: 'mode.auto_classifier_blocked.deny',
          denialKind: 'automode-blocked',
        },
        ask,
      );

      // Only a classifier block trips the breaker. An unavailable classifier or a
      // malformed answer is the tool failing, not the model looping, and tripping
      // on those would strand a session in a mode it cannot leave by retrying.
      // ブレーカーを作動させるのは分類器によるブロックだけ。分類器が使えない、あるいは応答が不正なのは
      // ツール側の故障であってモデルのループではない。それで作動させると、再試行しても抜け出せない
      // モードにセッションを閉じ込めてしまう。
      tracker.recordDenial();
      const breaker = tracker.checkCircuitBreaker();
      if (breaker.tripped) {
        // Hand the decision back to the user rather than latching the mode
        // shut: a run that trips the limit is usually one the user wants to
        // look at. Taking over resets the streak either way, so a reject does
        // not immediately re-trip and an approve resumes cleanly. Suggestions
        // are stripped so the dialog is a plain gate, not a rule-granting
        // prompt.
        // モードを閉じたままにするのではなく、判断をユーザーに戻す。上限に達した実行は、たいてい
        // ユーザーが確認したいものだからである。ユーザーが引き取った時点でどちらにせよ連続カウントは
        // リセットされるので、拒否してもすぐ再作動せず、承認すればきれいに再開できる。
        // 提案（suggestions）は取り除き、ダイアログを「ルールを追加させるプロンプト」ではなく単なる関門にする。
        tracker.reset();
        return {
          ...ask,
          reason: {
            message: breaker.message,
            attribution: {
              type: 'classifier',
              classifier: 'auto-mode',
              reason: `${breaker.message}\n\nLatest blocked action: ${verdict.reason}`,
            },
            decisionPoint: AUTO_MODE_BREAKER_DECISION_POINT,
          },
          suggestions: undefined,
        };
      }

      return denial;
    }

    // 【補足】分類器が許可した場合。連続拒否カウントをリセットして許可を返す。
    tracker.recordAllow();
    return {
      kind: 'allow',
      extra: { ...ask.extra, decisionPoint: 'mode.auto_classifier.allow' },
    };
  };
}

// 【補足】分類器が使えないときに「ユーザー確認（ask）」へ切り替える。
// denyByClassifier で拒否ログへの記録と拒否理由の生成を行い、その extra（denialReason 入り）だけを ask に流用する。
// こうしておくと、ユーザーが応答しないまま終わった場合も「分類器が使えなかった」という本当の理由が残る。
function escalateToAsk(
  classifier: AutoClassifier,
  session: AutoClassifierSession | undefined,
  facts: AutoModeToolFacts,
  input: Record<string, unknown>,
  ask: Ask,
  reason: {
    message: string;
    detail: string;
    decisionPoint: string;
    denialKind: ToolPermissionReason['denialKind'];
  },
): Ask {
  const fallback = denyByClassifier(
    classifier,
    session,
    facts.toolName,
    input,
    reason.detail,
    reason,
    ask,
  );
  return {
    ...ask,
    reason: {
      ...ask.reason,
      message: `${ask.reason.message}\n\nAuto mode could not evaluate this action; approval is required.`,
      decisionPoint: reason.decisionPoint,
      denialKind: reason.denialKind,
    },
    // An unanswered ask needs the failure reason, not a fabricated user rejection.
    // 応答されなかった ask には、でっち上げの「ユーザーが拒否した」ではなく、失敗の理由が必要。
    extra: fallback.extra,
  };
}

function denyByClassifier(
  classifier: AutoClassifier,
  session: AutoClassifierSession | undefined,
  toolName: string,
  input: Record<string, unknown>,
  classifierReason: string,
  refusal: {
    message: string;
    decisionPoint: string;
    denialKind: ToolPermissionReason['denialKind'];
  },
  ask: Ask,
): ToolPermissionResult {
  // No denial counting here: only a classifier block records the streak (the
  // breaker trips on the model looping, not on the classifier being broken).
  // ここでは拒否回数を数えない。連続拒否を記録するのは分類器のブロックだけ
  // （ブレーカーはモデルのループで作動するもので、分類器の故障で作動するものではない）。
  record(classifier, session, toolName, input, classifierReason);
  return refuse(ask, {
    ...refusal,
    attribution: {
      type: 'classifier',
      classifier: 'auto-mode',
      reason: classifierReason,
    },
  });
}

// 【補足】ask を deny（拒否）の結果に変換する。拒否理由は extra.denialReason に入れ、
// 後で permission-denied-hook.ts が attribution を見て PermissionDenied フックを発火するかを決める。
function refuse(
  ask: Ask,
  reason: {
    message: string;
    decisionPoint: string;
    denialKind: ToolPermissionReason['denialKind'];
    attribution: ToolPermissionReason['attribution'];
  },
): ToolPermissionResult {
  return {
    kind: 'deny',
    extra: {
      ...ask.extra,
      decisionPoint: reason.decisionPoint,
      denialReason: {
        message: reason.message,
        attribution: reason.attribution,
        denialKind: reason.denialKind,
        decisionPoint: reason.decisionPoint,
      },
    },
  };
}

// 【補足】拒否を AutoClassifier 経由でセッションの拒否ログ（denials.ts）に記録する。
// display は入力 JSON の先頭 200 文字（/permissions の「最近拒否」タブに表示される）。
function record(
  classifier: AutoClassifier,
  session: AutoClassifierSession | undefined,
  toolName: string,
  input: Record<string, unknown>,
  reason: string,
): void {
  if (!session) return;
  classifier.recordDenial(session.getSessionId(), {
    toolName,
    display: JSON.stringify(input).slice(0, 200),
    reason,
    timestamp: Date.now(),
  });
}

// 【補足】分類器が使えないときにモデル（とユーザー）に伝える文言。判定ではないので時間を置いて再試行するよう促す。
function unavailableMessage(toolName: string): string {
  return (
    `Auto mode could not determine whether ${toolName} is safe right now, ` +
    `because the classifier is temporarily unavailable. This is not a judgement ` +
    `about the action. Wait a moment and try the same action again. If it keeps ` +
    `failing, continue with other work that does not depend on it and come back ` +
    `later. Reading files and searching code do not need the classifier and still work.`
  );
}

function rejectionMessage(reason: string): string {
  return `Auto mode: action blocked by classifier — ${reason}`;
}
