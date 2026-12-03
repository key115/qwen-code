/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The host's permission vocabulary: why a call was judged the way it was, and
 * what change the prompt may offer to remember.
 *
 * The permission component (`permissions/manager/decision`) carries both verbatim
 * and reads neither — `reason` is its `TReason`, suggestions its `TSuggestion`.
 * Both shapes are therefore ours to define, and both are consumed by the ask
 * handler that renders the prompt.
 *
 * 日本語
 * ホスト（このハーネス）の権限まわりの語彙定義。「なぜその判定になったか（reason）」と
 * 「確認プロンプトが記憶用にどんな変更を提案できるか（suggestion）」の型をここで定める。
 *
 * 権限コンポーネント（`permissions/manager/decision`）はこの 2 つをそのまま運ぶだけで中身は
 * 読まない。`reason` はそのジェネリクス型引数 `TReason`、suggestion は `TSuggestion` に当たる。
 * したがって両者の形はホスト側で自由に決めてよく、どちらもプロンプトを描画する
 * ask handler（確認ダイアログの処理役）が利用する。
 */

import type {
  AskHandler,
  PermissionBehavior,
  PermissionMode,
  PermissionRule,
  PermissionRuleValue,
  ToolCheckContext,
} from '../../permissions/manager/decision/index.js';
import type { PermissionPolicySnapshot } from '../../permissions/manager/policy.js';
import type { ToolPermissionDenialKind } from '../../protocol/schemas/common.js';
import type { AutoModeClassifierDetails } from '../../permissions/permission-modes/auto/classifier.js';
import { READ_FILE_TOOL_NAME } from '../tool-names.js';
import {
  directoryPermissionPattern,
  toPosixPath,
} from '../filesystem-permissions/pathRules.js';

// 【補足】このファイルの役割: 各ツールチェッカー（checkers/*.ts）が返す判定結果に付ける
// 「理由」「付加情報」「記憶用の提案」の型と、その生成ヘルパーを集めた語彙ファイル。
// - ToolPermissionReason: ask/deny の理由（プロンプト文言・帰属 attribution・決定ポイント）
// - ToolPermissionExtra: 結果に添える付加情報（deny 理由、決定ポイント、Auto モード用情報など）
// - PermissionUpdate: 「常に許可」等、ユーザーが承認時に保存できるルール変更
// 権限マネージャー（permissions/manager/session-permission-manager.ts）や ask handler
// （permissions/ask-handler/ask-handler.ts）がこれらの型を読んで表示・保存を行う。
// Java で言えば、ジェネリクスの型引数に渡す DTO/値オブジェクト群の定義に近い。

/**
 * The decision point the auto-mode circuit breaker stamps on its ask.
 * Single source: the resolver stamps it, the channels render the dedicated
 * breaker dialog from it, and the gate recognises a breaker approval by it.
 *
 * 日本語
 * Auto モードのサーキットブレーカー（拒否が続いたときに自動判定を止める仕組み）が、自分の ask に
 * 刻む決定ポイント。定義はここ 1 か所だけ: リゾルバーがこれを刻み、各チャネルはこれを見て
 * ブレーカー専用ダイアログを描画し、ゲートはこれでブレーカーへの承認を見分ける。
 */
export const AUTO_MODE_BREAKER_DECISION_POINT =
  'mode.auto_denial_limit.keep_ask';

// ---------------------------------------------------------------------------
// Attribution
// （帰属: 判定を下したのは何か）
// ---------------------------------------------------------------------------

/**
 * What decided a permission check. Kept structured rather than folded into the
 * message so reports can group by cause and the prompt can cite the exact
 * rule.
 *
 * 日本語
 * 権限チェックの判定を下したのが何か。メッセージ文字列に埋め込まず構造化して持つのは、
 * レポートで原因別に集計でき、プロンプトで該当ルールを正確に引用できるようにするため。
 *
 * 【補足】TypeScript の判別可能ユニオン型（discriminated union）。`type` フィールドの値で
 * どの形かが決まり、`if (a.type === 'rule')` と書くとその分岐内では `a.rule` が使えるよう
 * 型が絞り込まれる。Java の sealed interface + record の組み合わせに近い。
 * 主な種類: rule=ユーザー設定のルール、managedRule=組織管理ポリシー、mode=権限モード、
 * classifier=Auto モードの分類器、hook=PreToolUse フック、interaction=プロンプト自体が目的、
 * safetyCheck=危険なパス等の安全チェック、other=その他（どのルールも該当しない等）。
 */
export type PermissionAttribution =
  | { type: 'rule'; rule: PermissionRule }
  | {
      /** Host-owned provenance; not a component rule source. （ホスト側が持つ出所情報。コンポーネントのルールソースではない） */
      type: 'managedRule';
    }
  | { type: 'mode'; mode: PermissionMode }
  | { type: 'classifier'; classifier: string; reason: string }
  | { type: 'hook'; hookName: string; hookSource?: string; reason?: string }
  | { type: 'workingDir'; reason: string }
  | {
      /**
       * The prompt is the tool's purpose — asking the user a question, reviewing
       * a plan. Neither a rule nor a mode may skip it, because what the dialog
       * collects has no other source.
       *
       * 日本語
       * プロンプトそのものがツールの目的（ユーザーへの質問、プランのレビューなど）。
       * ダイアログで集める情報は他から得られないため、ルールでもモードでもスキップできない。
       */
      type: 'interaction';
      reason: string;
    }
  | {
      type: 'safetyCheck';
      reason: string;
      /** Which safety rule tripped, e.g. a dangerous file or directory. （どの安全ルールに引っかかったか。例: 危険なファイルやディレクトリ） */
      safetyCheckKind?: string;
      /** Whether the auto-mode classifier is allowed to approve this. （Auto モードの分類器がこれを承認してよいか） */
      classifierApprovable?: boolean;
      /**
       * No permission mode, ask rule or hook ask may replace this ask. Yolo
       * keeps the prompt; a channel with nobody to ask denies. Set only by
       * checks whose finding is catastrophic — a removal that would take the
       * workspace, the home directory or a system root with it.
       *
       * 日本語
       * どの権限モード・ask ルール・フックの ask もこの ask を置き換えられない。Yolo モードでも
       * プロンプトは残り、確認できる人がいないチャネルでは拒否になる。致命的な発見をした
       * チェック（ワークスペース・ホームディレクトリ・システムルートごと消すような削除）だけが設定する。
       */
      bypassImmune?: boolean;
    }
  | { type: 'other'; reason: string };

/**
 * The host's `TReason`. Travels with `ask` results — where it is the prompt copy
 * — and with denials the host wants attributed.
 *
 * 日本語
 * ホストにおける `TReason` の実体。`ask` 結果に付いて回り（そこではプロンプト文言になる）、
 * ホストが理由を明示したい deny にも付く。
 */
export interface ToolPermissionReason {
  /** Prompt copy, or the denial text shown to the model. （プロンプトの文言、またはモデルに返す拒否メッセージ） */
  message: string;
  attribution: PermissionAttribution;
  /** Set on denials so summaries need not parse the message. （deny 時に設定。集計側がメッセージを解析しなくて済むように） */
  denialKind?: ToolPermissionDenialKind;
  /**
   * Which branch of which check produced this, e.g. `fs_write.rule.deny`. An
   * existing reason taxonomy — the counters group by it.
   *
   * 日本語
   * どのチェックのどの分岐がこの結果を出したか（例: `fs_write.rule.deny`）。既存の理由分類で、
   * 集計カウンターはこれでグループ化する。
   */
  decisionPoint?: string;
  /**
   * The path that fell outside the workspace. Present on asks raised purely by
   * the boundary, which is what lets a mode refuse them without prompting.
   *
   * 日本語
   * ワークスペース外だったパス。境界チェックだけが原因の ask に付き、これがあることで
   * モード側がプロンプトを出さずに拒否できる。
   */
  blockedPath?: string;
}

/**
 * The host's `TExtra`. A `deny` result has no `reason` slot — the component
 * refuses to carry copy it cannot be sure is host-authored — so a refusal that
 * wants to explain itself rides here instead. An `allow` uses it to report
 * which branch allowed the call.
 *
 * 日本語
 * ホストにおける `TExtra` の実体。`deny` 結果には `reason` 欄がない（コンポーネントは、
 * ホストが書いたと確信できない文言を運ぶことを拒む）ため、理由を説明したい拒否はここに載せる。
 * `allow` ではどの分岐が許可したかを報告するのに使う。
 */
export interface ToolPermissionExtra {
  /** False when approval may cover this call but must not create an allow rule. （false なら、承認はこの呼び出しには効くが allow ルールとして保存してはならない） */
  persistable?: boolean;
  /** Allowed by a user rule or a PreToolUse hook, not by the checker's own analysis. （チェッカー自身の分析ではなく、ユーザールールか PreToolUse フックで許可されたことを示す） */
  explicitAllow?: true;
  /** Execution directory supplied by the Shell checker, never by the model. （Shell チェッカーが決めた実行ディレクトリ。モデルが指定した値は入らない） */
  shellExecutionCwd?: string;
  // 【補足】Auto モードのレビュー情報。risk はモデル申告のリスク有無、reason はなぜレビュー対象に
  // なった/ならなかったかの分類（no_match=該当なし、dangerous_command=危険コマンド等）。
  autoReview?: {
    version: 'risk_blacklist_v1';
    risk?: 'true' | 'false' | 'missing';
    reason:
      | 'non_shell'
      | 'no_match'
      | 'explicit_allow'
      | 'rule_ask'
      | 'hook_ask'
      | 'safety_check'
      | 'model_risk'
      | 'dangerous_command'
      | 'dangerous_removal'
      | 'preset';
    ruleId?: string;
  };
  /** Per-check classifier route, carried with the result through rechecks. （チェックごとの分類器ルート。再チェックでも結果と一緒に引き継ぐ） */
  autoClassifier?: AutoModeClassifierDetails;
  /** Host analysis of this invocation only; never derived from model input. （この呼び出しに対するホスト自身の分析結果。モデル入力からは決して導かない） */
  acceptEditsEligible?: boolean;
  denialReason?: ToolPermissionReason;
  decisionPoint?: string;
  /**
   * The projection of the input the prompt should render, when showing the raw
   * input would be unsafe. The question tool sets it: a model that pre-fills the
   * answer fields must not have them displayed as though the user had chosen
   * them, and the handler cannot tell the difference by looking at the input.
   *
   * 日本語
   * 生の入力をそのまま見せると危険な場合に、プロンプトが代わりに描画する入力の射影（加工版）。
   * 質問ツールが設定する: モデルが回答欄を事前に埋めてきても、それをユーザーが選んだかのように
   * 表示してはならず、ハンドラーは入力を見ただけでは区別できないため。
   */
  promptInput?: Record<string, unknown>;
  /**
   * True for a gap-shaped ask: nobody objected, the prompt exists only
   * because nobody vouched. A recorded tool-level allow fills it; other
   * asks are findings an allow may not erase.
   *
   * 日本語
   * 「すき間型（gap-shaped）」の ask なら true。誰も反対していないが、誰も保証もしていないので
   * プロンプトが出ているだけの状態。記録済みのツールレベル allow ルールがあればこれを埋めて許可に
   * できる。それ以外の ask は「指摘（finding）」であり、allow で消してはならない。
   */
  fillableByAllow?: boolean;
}

// ---------------------------------------------------------------------------
// Suggestions
// （提案: プロンプトで「記憶する」選択肢として出せる変更）
// ---------------------------------------------------------------------------

/** Where a remembered permission change is written. （記憶された権限変更の書き込み先） */
// 【補足】userSettings=ユーザー全体の設定、projectSettings=プロジェクト共有設定、
// localSettings=そのプロジェクトのローカル設定（通常は VCS 管理外）、session=今のセッション限り。
export type PermissionUpdateDestination =
  | 'userSettings'
  | 'projectSettings'
  | 'localSettings'
  | 'session';

/** 宿主给会话权限的 ask handler：携带宿主的原因、草稿与规则更新词汇。 （ホストがセッション権限に渡す ask handler の型。ホストの理由・下書き・ルール更新の語彙を運ぶ） */
export type HostAskHandler = AskHandler<
  ToolPermissionReason,
  ToolPermissionExtra,
  PermissionUpdate
>;

/**
 * A permission change the prompt can offer — "always allow this command",
 * "trust this directory". The ask handler applies it by writing the host's own
 * settings and calling the module's setters; the module never applies one.
 *
 * 日本語
 * プロンプトが提案できる権限変更（「このコマンドを常に許可」「このディレクトリを信頼」など）。
 * 適用するのは ask handler で、ホスト自身の設定ファイルに書き込みモジュールの setter を呼ぶ。
 * 権限モジュール自身が適用することはない。
 *
 * 【補足】type ごとの意味: addRules/replaceRules/removeRules=ルールの追加・置換・削除、
 * setMode=権限モードの変更、addDirectories/removeDirectories=作業対象として信頼する
 * 追加ディレクトリの増減。
 */
export type PermissionUpdate =
  | {
      type: 'addRules';
      destination: PermissionUpdateDestination;
      rules: PermissionRuleValue[];
      behavior: PermissionBehavior;
    }
  | {
      type: 'replaceRules';
      destination: PermissionUpdateDestination;
      rules: PermissionRuleValue[];
      behavior: PermissionBehavior;
    }
  | {
      type: 'removeRules';
      destination: PermissionUpdateDestination;
      rules: PermissionRuleValue[];
      behavior: PermissionBehavior;
    }
  | {
      type: 'setMode';
      destination: PermissionUpdateDestination;
      mode: PermissionMode;
    }
  | {
      type: 'addDirectories';
      destination: PermissionUpdateDestination;
      directories: string[];
    }
  | {
      type: 'removeDirectories';
      destination: PermissionUpdateDestination;
      directories: string[];
    };

/** Offer to always allow one exact rule value, remembered for this project. （1 つのルール値を「常に許可」として提案する。このプロジェクトのローカル設定に記憶される） */
export function suggestAllow(rule: PermissionRuleValue): PermissionUpdate {
  return {
    type: 'addRules',
    destination: 'localSettings',
    rules: [rule],
    behavior: 'allow',
  };
}

/**
 * What path and shell judgements read: local rules, managed constraints, and
 * directories trusted beyond the cwd. A `Pick` of the component's context so
 * every real context satisfies it and no second vocabulary appears.
 *
 * 日本語
 * パスやシェルの判定が読むもの: ローカルルール、管理ポリシーの制約、cwd 以外に信頼された
 * ディレクトリ。コンポーネントのコンテキスト型から `Pick`（必要なプロパティだけ抜き出す
 * ユーティリティ型）で作るので、実際のコンテキストはすべてこの型を満たし、別の語彙が増えない。
 */
export type PathPermissionContext = Pick<
  ToolCheckContext<ToolPermissionReason>,
  'rules' | 'additionalDirectories' | 'internalPaths' | 'toolName'
> & { readonly globalRules?: PermissionPolicySnapshot['rules'] };

/**
 * Offer to always allow reads under `dirPath`. Returns undefined for the
 * filesystem root, which is too broad to be a meaningful grant.
 *
 * Absolute paths get the extra leading slash that marks an absolute pattern:
 * `/repo/docs` becomes `Read(//repo/docs/**)`.
 *
 * 日本語
 * `dirPath` 配下の読み取りを常に許可する提案を作る。ファイルシステムのルート（`/`）は
 * 範囲が広すぎて意味のある許可にならないため undefined を返す。
 *
 * 絶対パスには、絶対パスパターンを表す先頭スラッシュがもう 1 つ付く:
 * `/repo/docs` は `Read(//repo/docs/**)` になる。
 */
export function createReadRuleSuggestion(
  dirPath: string,
  destination: PermissionUpdateDestination = 'session',
): PermissionUpdate | undefined {
  if (toPosixPath(dirPath) === '/') {
    return undefined;
  }

  return {
    type: 'addRules',
    destination,
    rules: [
      {
        toolName: READ_FILE_TOOL_NAME,
        ruleContent: directoryPermissionPattern(dirPath),
      },
    ],
    behavior: 'allow',
  };
}
