/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed Agent（Java 製 managed-agent-server 経由で動くエージェント）用の
// チャットコントローラー（SessionChatController）を生成する。UI からの「意図（intent）」
// ＝プロンプト送信・ターン取消・権限承認・質問回答を transport（HTTP 呼び出し）に流し、
// サーバーからの「確定（settlement）」イベントで操作（ChatOperation）の状態を
// pending → running → established/failed/unsettled と遷移させる。
// 主な呼び出し元: packages/web-shell/client/components/managed/use-managed-chat-controller.ts の
// useManagedChatController 内で createManagedChatController() が呼ばれる。
// 契約（型）は packages/web-shell/client/chat-core/contract.ts、フェーズ導出は chat-core/intent.ts。
// 重要な設計: transport の「受理（admission）」は効果が確定した証拠ではなく、確定は settlement イベントのみが決める。
import type { Message, PermissionRequest } from '../../adapters/types.js';
import type {
  Admission,
  ApprovalSelectionController,
  ChatCapabilities,
  ChatOperation,
  ChatPhase,
  ChatStatusFacts,
  ComposerSubmit,
  ContextUsageController,
  IntentKind,
  IntentResult,
  IntentTarget,
  ModelSelectionController,
  PendingApproval,
  PendingQuestion,
  QuestionAnswer,
  SessionChatController,
  SessionOpsController,
} from '../../chat-core/contract.js';
import {
  deriveChatPhase,
  isTerminalOperation,
  retainOperations,
} from '../../chat-core/intent.js';
import type {
  ManagedAgentPendingAction,
  ManagedAgentPendingQuestionAction,
  ManagedAgentQuestionAnswer,
  ManagedAgentSessionPhase,
} from './managed-agent-provider.js';
import { toManagedPermissionRequest } from './managed-approval.js';
import {
  canonicalQuestionAnswers,
  MAX_MANAGED_QUESTION_TEXT_LENGTH,
} from './managed-question-response.js';

export { MAX_MANAGED_QUESTION_TEXT_LENGTH };

// 【補足】インデックスアクセス型（indexed access type）。ChatOperation の state プロパティの型
// （'pending' | 'running' | 'established' | ... のユニオン型）を取り出して別名にしている。
type OperationState = ChatOperation['state'];

// 【補足】transport（HTTP 送信）の応答。admission は accepted/rejected/unknown のいずれかで、
// accepted の場合はサーバー側の operationId / turnId が付き、後で settlement イベントと照合する鍵になる。
export interface ManagedTransportAdmission {
  readonly admission: Admission;
  readonly operationId?: string;
  readonly turnId?: string;
}

// 【補足】以下 3 つはサーバーから届く「確定（settlement）」イベントの形。
// それぞれ operationId / turnId / actionId をキーに、追跡中の操作の最終状態を決める。
export interface ManagedOperationSettlement {
  readonly operationId: string;
  readonly status: 'completed' | 'failed' | 'cancelled' | 'recovery_blocked';
}

export interface ManagedTurnSettlement {
  readonly turnId: string;
  readonly outcome: 'completed' | 'cancelled' | 'failed';
}

export interface ManagedActionSettlement {
  readonly actionId: string;
  readonly outcome: 'resolved' | 'expired' | 'superseded' | 'failed';
}

// 【補足】コントローラーの依存（deps）。Java の DI でコンストラクタに渡す依存オブジェクトに相当する。
// フック側（use-managed-chat-controller.ts）が毎レンダーの最新値を詰めて渡し、
// コントローラーは getter 経由でそれをそのまま公開する（pass-through）。
export interface ManagedChatControllerDeps {
  readonly sessionId: string;
  readonly storageKey: string;
  readonly activeTurnId?: string;
  readonly sessionPhase: ManagedAgentSessionPhase;

  // Pass-through transcript facts.
  // トランスクリプト（会話履歴）に関する事実をそのまま受け渡す。
  readonly messages: readonly Message[];
  readonly transcriptState: 'loading' | 'ready' | 'error';
  readonly hasOlderHistory?: boolean;
  readonly loadingOlderHistory?: boolean;
  readonly historyCapacityReached?: boolean;
  readonly historyPaginationError?: boolean;
  loadOlder?(options?: { force?: boolean }): Promise<void>;

  // Live pending actions (permissions and questions) for this session.
  // このセッションで現在保留中のアクション（権限確認と質問）。
  readonly pendingActions: readonly ManagedAgentPendingAction[];

  // Optional clock used to filter expired actions (defaults to Date.now).
  // 期限切れアクションの除外に使う時計（省略時は Date.now）。テストで時刻を固定するために差し替え可能。
  readonly now?: () => number;

  // Keep expired actions visible in pendingApprovals / pendingQuestions so a
  // host can show a disabled expired state; respondApproval / respondQuestion
  // still reject expired submissions fail-closed.
  //
  // 日本語
  // 期限切れのアクションも pendingApprovals / pendingQuestions に残し、ホスト側で
  // 「期限切れ（無効化）」状態を表示できるようにする。ただし respondApproval / respondQuestion は
  // 期限切れの送信を引き続きフェイルクローズド（fail-closed、安全側に倒して拒否）で弾く。
  readonly retainExpiredActions?: boolean;

  // Pass-through status and capability facts.
  // ステータスと機能（capability）に関する事実をそのまま受け渡す。
  readonly statusFacts: ChatStatusFacts;
  readonly capabilities: ChatCapabilities;

  // Optional capability-gated sub-controllers.
  // 機能の有無によって提供される任意のサブコントローラー（モデル選択・承認モード選択など）。
  readonly modelSelection?: ModelSelectionController;
  readonly approvalSelection?: ApprovalSelectionController;
  readonly contextUsage?: ContextUsageController;
  readonly sessionOps?: SessionOpsController;

  // Intent transports. Each resolves to an admission only; admission is never
  // evidence that the effect is established.
  //
  // 日本語
  // 意図（intent）を送る transport 群。どれも「受理（admission）」だけを返し、
  // 受理されたことは効果が確定した証拠には決してならない。
  submitPrompt(input: ComposerSubmit): Promise<ManagedTransportAdmission>;
  cancelTurn(turnId: string): Promise<ManagedTransportAdmission>;
  submitApproval(
    actionId: string,
    optionId: string,
  ): Promise<ManagedTransportAdmission>;
  submitQuestion(
    actionId: string,
    answers: readonly ManagedAgentQuestionAnswer[],
  ): Promise<ManagedTransportAdmission>;

  // Authoritative settlement subscriptions.
  // 権威ある（正となる）確定イベントの購読。戻り値は購読解除関数。
  subscribeOperationSettlement?(
    listener: (event: ManagedOperationSettlement) => void,
  ): () => void;
  subscribeTurnSettlement?(
    listener: (event: ManagedTurnSettlement) => void,
  ): () => void;
  subscribeActionSettlement?(
    listener: (event: ManagedActionSettlement) => void,
  ): () => void;

  // When aborted, all settlement subscriptions are released.
  // 中断（abort）されると、すべての確定イベント購読が解除される。
  // 【補足】フック側でセッション切替・アンマウント時に AbortController.abort() を呼び、リスナーのリークを防ぐ。
  readonly signal?: AbortSignal;
}

// 【補足】質問アクションを PermissionRequest に見せかけて UI に出す際の、唯一の「送信」選択肢 ID。
export const MANAGED_QUESTION_SUBMIT_OPTION_ID = 'submit';

// 【補足】サーバー側の細かいセッションフェーズを、UI が扱う 4 状態（idle/running/cancelling/failed）に
// 畳み込む。switch がユニオン型を網羅しているため、TypeScript はフェーズ追加時に戻り値不足をコンパイルエラーにできる。
export function mapManagedPhase(
  phase: ManagedAgentSessionPhase,
): 'idle' | 'running' | 'cancelling' | 'failed' {
  switch (phase) {
    case 'created':
    case 'completed':
    case 'cancelled':
      return 'idle';
    case 'failed':
      return 'failed';
    case 'cancelling':
      return 'cancelling';
    case 'admitted':
    case 'runtime_starting':
    case 'agent_running':
    case 'waiting_runtime':
    case 'tool_running':
      return 'running';
  }
}

// 【補足】operation の確定ステータスを ChatOperation の状態に変換する。
// cancelled は「意図した効果が成立しなかった」ので failed 扱い、recovery_blocked は結果不明として unsettled。
// Exclude<OperationState, 'pending'> は「pending を除いたユニオン型」を表すユーティリティ型。
export function mapManagedOperationStatus(
  status: ManagedOperationSettlement['status'],
): Exclude<OperationState, 'pending'> {
  switch (status) {
    case 'completed':
      return 'established';
    case 'failed':
    case 'cancelled':
      return 'failed';
    case 'recovery_blocked':
      return 'unsettled';
  }
}

// 【補足】Managed の質問アクション（エージェントがユーザーに質問するツール呼び出し）を、
// 既存 UI が描画できる PermissionRequest 形式（rawInput.questions を持つ ask-user-question 互換）に変換する。
// toolCallId は「turnId:functionCallId」とし、別ターンで同じ functionCallId が再利用されても衝突しないようにしている。
export function toManagedQuestionPermissionRequest(
  action: ManagedAgentPendingQuestionAction,
): PermissionRequest {
  const toolCallId = action.turnId
    ? `${action.turnId}:${action.functionCallId}`
    : action.functionCallId;
  return {
    id: action.actionId,
    sessionId: action.sessionId,
    toolCallId,
    toolName: action.toolName,
    title: action.questions[0]?.prompt ?? action.toolName,
    content: [],
    rawInput: {
      questions: action.questions.map((question) => ({
        id: question.id,
        question: question.prompt,
        header: question.id,
        options: question.options.map((option) => ({
          id: option.id,
          label: option.label,
          description: option.description ?? '',
        })),
        multiSelect: question.multiple,
        required: question.required,
        allowText: question.allowText,
        maxTextLength: MAX_MANAGED_QUESTION_TEXT_LENGTH,
        multilineText: true,
      })),
    },
    // Managed question actions carry no dismiss wire variant (sending a string
    // option id to a question action is rejected by the provider), so project
    // only the allow_once submit option.
    //
    // 日本語
    // Managed の質問アクションには「却下（dismiss）」を表すワイヤー形式が無い（質問アクションに
    // 文字列の option id を送るとプロバイダーに拒否される）ため、allow_once の送信オプションだけを公開する。
    options: [
      {
        id: MANAGED_QUESTION_SUBMIT_OPTION_ID,
        label: 'Submit',
        kind: 'allow_once',
      },
    ],
  };
}

// 【補足】先頭ゼロ無しの 10 進整数（"0", "1", "12" など）。questionId が ID でなく配列添字で来た場合の判定に使う。
const DECIMAL_INDEX_RE = /^(0|[1-9]\d*)$/;

// 【補足】判別可能ユニオン（discriminated union）。kind フィールドで分岐すると、
// TypeScript が各分岐内で optionIds の有無を自動で絞り込む（Java の sealed interface + パターンマッチに近い）。
type MultiSelectMatch =
  | { readonly kind: 'unique'; readonly optionIds: string[] }
  | { readonly kind: 'ambiguous' }
  | { readonly kind: 'none' };

// 【補足】"A ,  B,,C" → "A, B, C" のように、カンマ区切りの各要素をトリムして空要素を除き ", " で連結し直す。
// UI が複数選択を「ラベルをカンマ連結した文字列」で返すため、比較前に表記ゆれを吸収する。
function normalizeRenderedOption(value: string): string {
  return value
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .join(', ');
}

function matchUniqueMultiSelectOptions(
  raw: string,
  options: readonly { id: string; label: string }[],
): MultiSelectMatch {
  // Bounded DP over comma-delimited segment boundaries (O(k * |options|)):
  // requires a unique full cover of the rendered value so duplicate labels
  // (e.g. two options labelled "Same, label") and join collisions (e.g.
  // "Alpha" + "Beta" vs "Alpha, Beta") fail closed instead of silently
  // recording a different option than the user clicked.
  //
  // 日本語
  // カンマ区切りセグメントの境界上で行う、計算量が有界な動的計画法（DP、O(k * |options|)）。
  // 描画値を「ちょうど一通り」で完全被覆できることを要求するので、ラベル重複
  // （例: 2 つの選択肢がどちらも "Same, label"）や連結の衝突（例: "Alpha" + "Beta" と "Alpha, Beta"）
  // があると、ユーザーがクリックしたのと別の選択肢を黙って記録するのではなく、フェイルクローズドで失敗する。
  //
  // 【補足】処理手順:
  //   1. raw をカンマで分割し、前後空白を除いた非空セグメントの開始/終了位置を segStarts/segEnds に集める（k 個）。
  //   2. 各選択肢の label と id を正規化したトークンを候補にし、トークンが何セグメント分か（spanLen）を数える。
  //   3. count[i]（先頭 i セグメントを被覆する方法の数、2 で頭打ち）を前から埋める。
  //   4. count[k] が 0 なら一致なし、2 なら曖昧、1 なら cover[k] が一意な選択肢 ID 列。
  const segStarts: number[] = [];
  const segEnds: number[] = [];
  let cursor = 0;
  while (cursor <= raw.length) {
    const comma = raw.indexOf(',', cursor);
    const sliceEnd = comma === -1 ? raw.length : comma;
    let s = cursor;
    let e = sliceEnd;
    while (s < e && /\s/.test(raw[s]!)) s++;
    while (e > s && /\s/.test(raw[e - 1]!)) e--;
    if (e > s) {
      segStarts.push(s);
      segEnds.push(e);
    }
    if (comma === -1) break;
    cursor = comma + 1;
  }
  const k = segStarts.length;
  if (k === 0) return { kind: 'none' };

  const candidates: Array<{ token: string; spanLen: number; id: string }> = [];
  for (const option of options) {
    const seenTokens = new Set<string>();
    for (const labelOrId of [option.label, option.id]) {
      const token = normalizeRenderedOption(labelOrId);
      if (token.length === 0 || seenTokens.has(token)) continue;
      seenTokens.add(token);
      const spanLen = token
        .split(',')
        .filter((part) => part.trim().length > 0).length;
      candidates.push({ token, spanLen, id: option.id });
    }
  }

  // count[i] is capped at 2: 0 = unreachable, 1 = unique cover, 2 = ambiguous.
  // count[i] は 2 で頭打ち: 0 = 到達不能、1 = 一意な被覆、2 = 曖昧（複数通りの被覆あり）。
  const count = new Uint8Array(k + 1);
  const cover: Array<string[] | undefined> = new Array(k + 1);
  count[0] = 1;
  cover[0] = [];

  for (let i = 0; i < k; i++) {
    const c = count[i]!;
    if (c === 0) continue;
    for (const candidate of candidates) {
      const j = i + candidate.spanLen;
      if (j > k) continue;
      if (
        normalizeRenderedOption(raw.slice(segStarts[i]!, segEnds[j - 1]!)) !==
        candidate.token
      ) {
        continue;
      }
      if (count[j] === 0) {
        count[j] = c;
        if (c === 1) {
          const prev = cover[i]!;
          cover[j] = prev.includes(candidate.id)
            ? prev
            : [...prev, candidate.id];
        }
      } else {
        count[j] = 2;
        cover[j] = undefined;
      }
    }
  }

  if (count[k] === 0) return { kind: 'none' };
  if (count[k] > 1) return { kind: 'ambiguous' };
  return { kind: 'unique', optionIds: cover[k]! };
}

// 【補足】UI から届いた回答（QuestionAnswer[]）を検証し、サーバーへ送るワイヤー形式
// （ManagedAgentQuestionAnswer[]）に正規化する。少しでも不正・曖昧なら null を返し、呼び出し元
// （respondQuestion）は送信せず rejected にする（フェイルクローズド）。
// 回答の形は 2 系統ある:
//   A. 構造化回答（optionIds / text を直接指定）→ 選択肢 ID の妥当性・単一選択制約・自由記述可否・文字数上限を検査。
//   B. 旧来の文字列回答（value）→ 空なら任意質問のみ許可、複数選択は DP マッチ、単一選択は ID/ラベル一致、
//      どれにも一致しなければ allowText の場合だけ自由記述として扱う。
// 最後に必須質問の未回答を検査し、canonicalQuestionAnswers（managed-question-response.ts）で正規順序に整える。
export function normalizeManagedQuestionAnswers(
  action: ManagedAgentPendingQuestionAction,
  answers: readonly QuestionAnswer[],
): ManagedAgentQuestionAnswer[] | null {
  const byQuestionId = new Map<string, ManagedAgentQuestionAnswer>();
  for (const entry of answers) {
    let question = action.questions.find(
      (candidate) => candidate.id === entry.questionId,
    );
    if (!question && DECIMAL_INDEX_RE.test(entry.questionId)) {
      const index = Number(entry.questionId);
      if (index >= 0 && index < action.questions.length) {
        question = action.questions[index];
      }
    }
    if (!question) return null;
    // 【補足】同じ質問への回答が 2 回（ID 指定と添字指定の混在など）来たら曖昧なので拒否する。
    if (byQuestionId.has(question.id)) return null;

    // 【補足】系統 A: 構造化回答。optionIdSet.size の比較は、選択肢 ID 自体に重複がある不正な質問定義も弾いている。
    if (entry.optionIds !== undefined || entry.text !== undefined) {
      const optionIds = entry.optionIds ?? [];
      const optionIdSet = new Set(question.options.map((option) => option.id));
      const text = entry.text?.trim() ? entry.text : undefined;
      if (
        optionIdSet.size !== question.options.length ||
        new Set(optionIds).size !== optionIds.length ||
        optionIds.some((id) => !optionIdSet.has(id)) ||
        (!question.multiple &&
          (optionIds.length > 1 ||
            (optionIds.length > 0 && text !== undefined))) ||
        (text !== undefined && !question.allowText) ||
        (text !== undefined && text.length > MAX_MANAGED_QUESTION_TEXT_LENGTH)
      ) {
        return null;
      }
      byQuestionId.set(question.id, {
        questionId: question.id,
        ...(optionIds.length > 0 ? { optionIds: [...optionIds] } : {}),
        ...(text !== undefined ? { text } : {}),
      });
      continue;
    }

    // 【補足】系統 B: 文字列 value による回答。
    const trimmed = entry.value.trim();
    if (trimmed === '') {
      if (question.required) return null;
      byQuestionId.set(question.id, { questionId: question.id });
      continue;
    }

    if (question.multiple) {
      const match = matchUniqueMultiSelectOptions(
        entry.value,
        question.options,
      );
      if (match.kind === 'ambiguous') return null;
      if (match.kind === 'unique') {
        byQuestionId.set(question.id, {
          questionId: question.id,
          optionIds: match.optionIds,
        });
      } else if (question.allowText) {
        byQuestionId.set(question.id, {
          questionId: question.id,
          text: entry.value,
        });
      } else {
        return null;
      }
    } else {
      // 【補足】単一選択: ID 一致とラベル一致の和集合が 1 件だけなら確定、2 件以上なら曖昧として拒否。
      const byId = question.options.filter(
        (option) => option.id === entry.value || option.id === trimmed,
      );
      const byLabel = question.options.filter(
        (option) => option.label === entry.value || option.label === trimmed,
      );
      const uniqueMatches = new Set([
        ...byId.map((option) => option.id),
        ...byLabel.map((option) => option.id),
      ]);
      if (uniqueMatches.size > 1) return null;
      if (uniqueMatches.size === 1) {
        const [onlyId] = uniqueMatches;
        byQuestionId.set(question.id, {
          questionId: question.id,
          optionIds: [onlyId!],
        });
      } else if (question.allowText) {
        byQuestionId.set(question.id, {
          questionId: question.id,
          text: entry.value,
        });
      } else {
        return null;
      }
    }
    const recorded = byQuestionId.get(question.id);
    if (
      recorded?.text !== undefined &&
      recorded.text.length > MAX_MANAGED_QUESTION_TEXT_LENGTH
    ) {
      return null;
    }
  }

  // 【補足】必須質問に、選択肢も非空テキストも無い回答しかない（または回答自体が無い）場合は拒否。
  for (const question of action.questions) {
    if (!question.required) continue;
    const answer = byQuestionId.get(question.id);
    if (
      !answer ||
      ((!answer.optionIds || answer.optionIds.length === 0) &&
        (!answer.text || answer.text.trim() === ''))
    ) {
      return null;
    }
  }

  const collected = action.questions
    .map((question) => byQuestionId.get(question.id))
    .filter(
      (answer): answer is ManagedAgentQuestionAnswer => answer !== undefined,
    );
  // 【補足】上の `answer is ...` は型ガード（type predicate）。filter 後の配列型から undefined を取り除く。
  // canonicalQuestionAnswers は不整合時に例外を投げるため、ここで捕まえて null（拒否）に変換する。
  try {
    return canonicalQuestionAnswers(action, collected);
  } catch {
    return null;
  }
}

// 【補足】コントローラー内部で追跡する 1 操作分の記録（UI に出す ChatOperation の可変な内部版）。
// sequence はディスパッチ順の連番で、settlement の先着バッファと照合するときに
// 「自分より前に発生したイベントだけを消費する」判定に使う。
interface TrackedOperation {
  readonly id: string;
  readonly sequence: number;
  readonly kind: IntentKind;
  readonly target: IntentTarget;
  state: OperationState;
  backendOperationId?: string;
  boundTurnId?: string;
  // Action settlement events carry bare `actionId`; `boundActionKey` adds
  // `sessionId` for live/in-flight isolation across child sessions.
  //
  // 日本語
  // アクションの確定イベントは素の `actionId` しか持たない。`boundActionKey` は `sessionId` を加えたキーで、
  // 子セッションをまたいで「処理中/送信中」かどうかを分離して判定するために使う。
  boundActionId?: string;
  boundActionKey?: string;
}

// 【補足】(sessionId, actionId) の組を JSON 配列文字列にして Map/Set のキーにする（区切り文字の衝突を避けられる）。
function pendingActionKey(action: ManagedAgentPendingAction): string {
  return JSON.stringify([action.sessionId, action.actionId]);
}

// 【補足】ターンの結果を操作種別ごとに解釈する。取消（cancel）操作は「ターンが cancelled で終わった」ときだけ成功、
// それ以外の操作（submit）は failed 以外（completed/cancelled）なら成立したとみなす。
function projectTurnOutcomeForKind(
  kind: IntentKind,
  outcome: ManagedTurnSettlement['outcome'],
): 'established' | 'failed' {
  if (kind === 'cancel') {
    return outcome === 'cancelled' ? 'established' : 'failed';
  }
  return outcome === 'failed' ? 'failed' : 'established';
}

function isActionExpired(
  action: ManagedAgentPendingAction,
  nowMs: number,
): boolean {
  return action.expiresAt <= nowMs;
}

// 【補足】保留アクションを UI 用（approvals/questions）に射影した結果のスナップショット。
// signature（内容の JSON 文字列）が前回と同じなら同じ配列インスタンスを返し、React の再描画や
// 入力途中の回答状態のリセットを防ぐ（メモ化）。
interface ManagedPendingProjectionSnapshot {
  readonly signature: string;
  readonly requests: ReadonlyMap<
    string,
    { readonly signature: string; readonly request: PermissionRequest }
  >;
  readonly approvals: readonly PendingApproval[];
  readonly questions: readonly PendingQuestion[];
}

// 【補足】Managed セッション用 SessionChatController を生成するファクトリ関数。
// クラスではなくクロージャ（関数内のローカル変数）で状態を保持し、返すオブジェクトの getter で公開する。
// 主な内部状態:
//   - tracked: 追跡中の操作一覧（pending → running → established/failed/unsettled）
//   - inFlightDispatches / inFlightActionIds / inFlightActionKeys: transport 応答待ちの数・アクション
//   - buffered*: transport 応答（operationId/turnId）が返る前に先に届いた settlement を一時保存するバッファ
//     （HTTP 応答より SSE のイベントが先に届く競合に対処するため）
export function createManagedChatController(
  deps: ManagedChatControllerDeps,
): SessionChatController {
  let seq = 0;
  let inFlightDispatches = 0;
  let tracked: TrackedOperation[] = [];
  const inFlightActionIds = new Map<string, number>();
  const inFlightActionKeys = new Set<string>();
  const bufferedOperationSettlement = new Map<
    string,
    {
      readonly state: Exclude<OperationState, 'pending'>;
      readonly dispatchSequence: number;
    }
  >();
  const bufferedTurnOutcome = new Map<
    string,
    {
      readonly outcome: ManagedTurnSettlement['outcome'];
      readonly dispatchSequence: number;
    }
  >();
  const bufferedActionOutcome = new Map<
    string,
    {
      readonly outcome: ManagedActionSettlement['outcome'];
      readonly dispatchSequence: number;
    }
  >();
  let cachedOperations: readonly ChatOperation[] = Object.freeze([]);
  let dirty = false;

  const getNow = (): number => (deps.now ? deps.now() : Date.now());

  // 【補足】送信中のディスパッチが 1 つも無くなったら、先着バッファはもう誰にも消費されないので破棄する。
  const pruneBuffers = (): void => {
    if (inFlightDispatches === 0) {
      bufferedOperationSettlement.clear();
      bufferedTurnOutcome.clear();
      bufferedActionOutcome.clear();
    }
  };

  // 【補足】同じアクションに対する未確定の承認/回答操作が既にあるか。あれば二重送信を拒否する。
  const hasLiveAction = (actionKey: string): boolean =>
    tracked.some(
      (entry) =>
        (entry.kind === 'approval' || entry.kind === 'question') &&
        entry.boundActionKey === actionKey &&
        !isTerminalOperation(entry.state),
    );

  const target = (extra?: Omit<IntentTarget, 'sessionId'>): IntentTarget =>
    Object.freeze({ sessionId: deps.sessionId, ...extra });

  // 【補足】dirty フラグが立っているときだけ ChatOperation 配列を作り直す（参照安定性のためのキャッシュ）。
  // Object.freeze で UI 側からの書き換えを防ぐ。
  const rebuildOperations = (): readonly ChatOperation[] => {
    if (!dirty) return cachedOperations;
    const projected: ChatOperation[] = tracked.map((entry) =>
      Object.freeze({
        id: entry.id,
        kind: entry.kind,
        target: entry.target,
        state: entry.state,
      }),
    );
    const retained = retainOperations(projected);
    // Keep the internal log under the same retention policy as the surface.
    // 内部ログも、UI に見せる一覧と同じ保持ポリシー（retainOperations）で間引く。
    const keptIds = new Set(retained.map((operation) => operation.id));
    tracked = tracked.filter((entry) => keptIds.has(entry.id));
    cachedOperations = Object.freeze(retained);
    dirty = false;
    return cachedOperations;
  };

  const removeTracked = (entry: TrackedOperation): void => {
    const index = tracked.indexOf(entry);
    if (index !== -1) {
      tracked.splice(index, 1);
      dirty = true;
    }
  };

  // 【補足】状態遷移。終端状態（established/failed 等）に入った操作は二度と変更しない（後着イベントで巻き戻らない）。
  const applyState = (
    entry: TrackedOperation,
    next: Exclude<OperationState, 'pending'>,
  ): void => {
    if (isTerminalOperation(entry.state)) return;
    if (entry.state !== next) {
      entry.state = next;
      dirty = true;
    }
  };

  // 【補足】operation 確定イベントの処理。対応する操作が未登録（transport 応答待ち）なら、
  // 「現時点の最新ディスパッチ番号 seq」と一緒にバッファへ保存し、応答到着時に dispatchIntent が照合する。
  const settleByOperationId = (event: ManagedOperationSettlement): void => {
    const next = mapManagedOperationStatus(event.status);
    let matched = false;
    for (const entry of tracked) {
      if (entry.backendOperationId !== event.operationId) continue;
      matched = true;
      applyState(entry, next);
    }
    if (!matched && inFlightDispatches > 0) {
      bufferedOperationSettlement.set(event.operationId, {
        state: next,
        dispatchSequence: seq,
      });
    }
  };

  const settleByTurnId = (event: ManagedTurnSettlement): void => {
    for (const entry of tracked) {
      if (entry.boundTurnId !== event.turnId) continue;
      applyState(entry, projectTurnOutcomeForKind(entry.kind, event.outcome));
    }
    // A turn id is unknown until submit's transport response arrives, so tag
    // the event with the newest dispatch already started. A later attempt
    // cannot consume settlement evidence that predates its own dispatch.
    //
    // 日本語
    // turn id は submit の transport 応答が届くまで分からないので、イベントには「既に開始済みの最新
    // ディスパッチ番号」を付けておく。後から始まった試行は、自分のディスパッチより前の確定証拠を消費できない。
    if (inFlightDispatches > 0) {
      bufferedTurnOutcome.set(event.turnId, {
        outcome: event.outcome,
        dispatchSequence: seq,
      });
    }
  };

  const settleByActionId = (event: ManagedActionSettlement): void => {
    const next: 'established' | 'failed' =
      event.outcome === 'resolved' ? 'established' : 'failed';
    for (const entry of tracked) {
      if (entry.boundActionId !== event.actionId) continue;
      applyState(entry, next);
    }
    // Only keep an early buffer entry while this action itself is in flight;
    // cross-attempt isolation is independently enforced by dispatchSequence.
    //
    // 日本語
    // 先着バッファへの保存は、このアクション自体が送信中の間だけ行う。試行をまたいだ分離は
    // dispatchSequence によって別途保証されている。
    // 【補足】resolved 以外（expired/superseded/failed）はすべて failed 扱い。
    if ((inFlightActionIds.get(event.actionId) ?? 0) > 0) {
      bufferedActionOutcome.set(event.actionId, {
        outcome: event.outcome,
        dispatchSequence: seq,
      });
    }
  };

  // 【補足】生成時に settlement イベントを購読し、signal の abort で一括解除する。
  // 既に abort 済みの signal が渡された場合は購読自体を行わない。
  const unsubscribers: Array<() => void> = [];
  if (!deps.signal?.aborted) {
    if (deps.subscribeOperationSettlement) {
      unsubscribers.push(
        deps.subscribeOperationSettlement(settleByOperationId),
      );
    }
    if (deps.subscribeTurnSettlement) {
      unsubscribers.push(deps.subscribeTurnSettlement(settleByTurnId));
    }
    if (deps.subscribeActionSettlement) {
      unsubscribers.push(deps.subscribeActionSettlement(settleByActionId));
    }
    deps.signal?.addEventListener(
      'abort',
      () => {
        while (unsubscribers.length > 0) {
          unsubscribers.pop()?.();
        }
      },
      { once: true },
    );
  }

  // 【補足】すべての意図（submit/cancel/approval/question）共通の送信処理。
  //   1. 連番 sequence を採番し、pending 状態の TrackedOperation を登録する。
  //   2. transport を await する（例外 → unknown/unsettled、rejected → rejected、unknown → unknown/unsettled。
  //      いずれも追跡から外す）。
  //   3. accepted なら operationId を記録し、先着バッファに該当があれば即座に状態を適用する。
  //   4. bindExtra で種別ごとの紐付け（turnId / actionId）と先着バッファ照合を行う。
  //   5. submit がまだ pending なら running に進める（確定はあくまで settlement で行う）。
  //   6. 現時点の状態を IntentResult として返す（未確定なら outcome: 'unsettled'）。
  const dispatchIntent = async (
    kind: IntentKind,
    opTarget: IntentTarget,
    transport: () => Promise<ManagedTransportAdmission>,
    bindExtra?: (
      entry: TrackedOperation,
      admitted: ManagedTransportAdmission,
    ) => void,
  ): Promise<IntentResult> => {
    const sequence = ++seq;
    const entry: TrackedOperation = {
      id: `managed-op-${sequence}`,
      sequence,
      kind,
      target: opTarget,
      state: 'pending',
    };
    tracked.push(entry);
    dirty = true;
    inFlightDispatches++;

    let response: ManagedTransportAdmission;
    try {
      response = await transport();
    } catch {
      inFlightDispatches--;
      removeTracked(entry);
      pruneBuffers();
      return {
        admission: 'unknown',
        outcome: 'unsettled',
        target: opTarget,
      };
    }

    inFlightDispatches--;

    if (response.admission === 'rejected') {
      removeTracked(entry);
      pruneBuffers();
      return {
        admission: 'rejected',
        target: opTarget,
      };
    }

    if (response.admission === 'unknown') {
      removeTracked(entry);
      pruneBuffers();
      return {
        admission: 'unknown',
        outcome: 'unsettled',
        target: opTarget,
      };
    }

    if (response.operationId) {
      entry.backendOperationId = response.operationId;
      const buffered = bufferedOperationSettlement.get(response.operationId);
      if (
        buffered !== undefined &&
        entry.sequence <= buffered.dispatchSequence
      ) {
        bufferedOperationSettlement.delete(response.operationId);
        applyState(entry, buffered.state);
      }
    }
    bindExtra?.(entry, response);
    // Transport admission starts a pending submit; settlement alone establishes
    // it, and recovery_blocked/unsettled must not be promoted back to running.
    //
    // 日本語
    // transport の受理は submit を「保留中」として始めるだけで、成立させるのは settlement のみ。
    // また recovery_blocked/unsettled になったものを running に戻してはならない（pending の時だけ昇格する）。
    if (kind === 'submit' && entry.state === 'pending') {
      applyState(entry, 'running');
    }
    pruneBuffers();

    return {
      admission: 'accepted',
      outcome:
        entry.state === 'established' || entry.state === 'failed'
          ? entry.state
          : 'unsettled',
      target: opTarget,
    };
  };

  // 【補足】保留アクションを PendingApproval / PendingQuestion に射影する。getter が呼ばれるたびに実行されるが、
  // アクション単位（requests）と全体（signature）の 2 段階で前回結果を再利用し、内容が同じなら同一参照を返す。
  // 権限アクションは同一セッションのメッセージだけを渡して、対応するツール呼び出し情報を補完させる。
  let pendingProjection: ManagedPendingProjectionSnapshot | undefined;
  const projectPendingRequests = (): ManagedPendingProjectionSnapshot => {
    const nowMs = getNow();
    const messages = deps.messages;
    const requests = new Map<
      string,
      { readonly signature: string; readonly request: PermissionRequest }
    >();
    const approvals: PendingApproval[] = [];
    const questions: PendingQuestion[] = [];
    const signatures: string[] = [];
    for (const action of deps.pendingActions) {
      if (!deps.retainExpiredActions && isActionExpired(action, nowMs))
        continue;
      const request =
        action.kind === 'question'
          ? toManagedQuestionPermissionRequest(action)
          : toManagedPermissionRequest(
              action,
              action.sessionId === deps.sessionId ? messages : [],
            );
      const cacheKey = pendingActionKey(action);
      const signature = JSON.stringify([
        action.sessionId,
        action.actionId,
        action.kind,
        action.inputRevision,
        action.policyRevision,
        request,
      ]);
      const previous = pendingProjection?.requests.get(cacheKey);
      const stableRequest =
        previous?.signature === signature ? previous.request : request;
      requests.set(
        cacheKey,
        previous?.signature === signature
          ? previous
          : { signature, request: stableRequest },
      );
      signatures.push(signature);
      if (action.kind === 'question') {
        questions.push({ id: action.actionId, request: stableRequest });
      } else {
        approvals.push({
          id: action.actionId,
          status: 'pending',
          request: stableRequest,
        });
      }
    }
    const signature = JSON.stringify(signatures);
    // Pending actions can be rebuilt around every session delta. Content-keyed
    // reuse keeps in-progress answers alive; expiry still filters every read.
    //
    // 日本語
    // 保留アクションはセッションの差分（delta）が届くたびに作り直され得る。内容をキーにした再利用で
    // 入力途中の回答を保持し続ける。一方、期限切れの除外は毎回の読み出しで必ず行う。
    if (pendingProjection?.signature === signature) {
      return { ...pendingProjection, requests };
    }
    pendingProjection = { signature, requests, approvals, questions };
    return pendingProjection;
  };

  // 【補足】返すオブジェクトはほとんどが getter。deps は呼び出し側で差し替わり得るため、
  // 値をコピーせず読み出し時点の deps を参照する（Java の「ライブビュー」に近い）。
  return {
    kind: 'managed',
    get sessionId() {
      return deps.sessionId;
    },
    get storageKey() {
      return deps.storageKey;
    },
    get activeTurnId() {
      return deps.activeTurnId;
    },
    get operations(): readonly ChatOperation[] {
      return rebuildOperations();
    },
    get messages() {
      return deps.messages;
    },
    get transcriptState() {
      return deps.transcriptState;
    },
    get hasOlderHistory() {
      return deps.hasOlderHistory;
    },
    get loadingOlderHistory() {
      return deps.loadingOlderHistory;
    },
    get historyCapacityReached() {
      return deps.historyCapacityReached;
    },
    get historyPaginationError() {
      return deps.historyPaginationError;
    },
    loadOlder: deps.loadOlder?.bind(deps),
    // 【補足】UI のフェーズ。サーバーのフェーズを優先し、running 中に未確定の cancel 操作があれば
    // 'cancelling' を先回りで表示する。idle/failed の場合は操作一覧から deriveChatPhase で導出する。
    get phase(): ChatPhase {
      const ops = rebuildOperations();
      const base = mapManagedPhase(deps.sessionPhase);
      if (base === 'cancelling') return 'cancelling';
      if (base === 'running') {
        const cancelling = ops.some(
          (op) => op.kind === 'cancel' && !isTerminalOperation(op.state),
        );
        return cancelling ? 'cancelling' : 'running';
      }
      return deriveChatPhase(ops, base);
    },
    submit(input: ComposerSubmit): Promise<IntentResult> {
      return dispatchIntent(
        'submit',
        target(),
        () => deps.submitPrompt(input),
        (entry, response) => {
          if (response.turnId) {
            entry.boundTurnId = response.turnId;
            const buffered = bufferedTurnOutcome.get(response.turnId);
            if (
              buffered !== undefined &&
              entry.sequence <= buffered.dispatchSequence
            ) {
              applyState(
                entry,
                projectTurnOutcomeForKind('submit', buffered.outcome),
              );
            }
          }
        },
      );
    },
    // 【補足】実行中ターン（activeTurnId）が無ければ取消対象が無いので即 rejected。
    async cancel(): Promise<IntentResult> {
      const cancelTarget = deps.activeTurnId;
      if (cancelTarget === undefined) {
        return {
          admission: 'rejected',
          target: target(),
        };
      }
      const out = await dispatchIntent(
        'cancel',
        target(),
        () => deps.cancelTurn(cancelTarget),
        (entry) => {
          entry.boundTurnId = cancelTarget;
          const buffered = bufferedTurnOutcome.get(cancelTarget);
          if (
            buffered !== undefined &&
            entry.sequence <= buffered.dispatchSequence
          ) {
            applyState(
              entry,
              projectTurnOutcomeForKind('cancel', buffered.outcome),
            );
          }
        },
      );
      return { ...out, target: { ...out.target, turnId: cancelTarget } };
    },
    get pendingApprovals(): readonly PendingApproval[] {
      return projectPendingRequests().approvals;
    },
    get pendingQuestions(): readonly PendingQuestion[] {
      return projectPendingRequests().questions;
    },
    async respondApproval(
      requestId: string,
      optionId: string,
    ): Promise<IntentResult> {
      const opTarget = target({ requestId });
      const action = deps.pendingActions.find(
        (candidate) => candidate.actionId === requestId,
      );
      const actionKey = action ? pendingActionKey(action) : undefined;
      // 【補足】送信前の検査（どれか 1 つでも当てはまれば rejected）: アクションが無い / 質問アクション /
      // 期限切れ / 同一アクションを送信中 / 未確定の操作が既にある / 提示されていない optionId。
      if (
        !action ||
        !actionKey ||
        action.kind === 'question' ||
        isActionExpired(action, getNow()) ||
        inFlightActionKeys.has(actionKey) ||
        hasLiveAction(actionKey) ||
        !action.options.some((option) => option.id === optionId)
      ) {
        return {
          admission: 'rejected',
          target: opTarget,
        };
      }
      // 【補足】送信中マークを付け、finally で必ず外す（例外時も含め二重送信ガードを解除するため）。
      inFlightActionKeys.add(actionKey);
      inFlightActionIds.set(
        requestId,
        (inFlightActionIds.get(requestId) ?? 0) + 1,
      );
      try {
        return await dispatchIntent(
          'approval',
          opTarget,
          () => deps.submitApproval(requestId, optionId),
          (entry) => {
            entry.boundActionId = requestId;
            entry.boundActionKey = actionKey;
            const buffered = bufferedActionOutcome.get(requestId);
            if (
              buffered !== undefined &&
              entry.sequence <= buffered.dispatchSequence
            ) {
              bufferedActionOutcome.delete(requestId);
              applyState(
                entry,
                buffered.outcome === 'resolved' ? 'established' : 'failed',
              );
            }
          },
        );
      } finally {
        inFlightActionKeys.delete(actionKey);
        const remaining = (inFlightActionIds.get(requestId) ?? 1) - 1;
        if (remaining <= 0) inFlightActionIds.delete(requestId);
        else inFlightActionIds.set(requestId, remaining);
      }
    },
    async respondQuestion(
      requestId: string,
      answers: readonly QuestionAnswer[],
    ): Promise<IntentResult> {
      const opTarget = target({ requestId });
      const action = deps.pendingActions.find(
        (candidate): candidate is ManagedAgentPendingQuestionAction =>
          candidate.actionId === requestId && candidate.kind === 'question',
      );
      const actionKey = action ? pendingActionKey(action) : undefined;
      if (
        !action ||
        !actionKey ||
        isActionExpired(action, getNow()) ||
        inFlightActionKeys.has(actionKey) ||
        hasLiveAction(actionKey)
      ) {
        return {
          admission: 'rejected',
          target: opTarget,
        };
      }
      // 【補足】回答の検証・正規化に失敗したら、サーバーへ送らずに rejected を返す。
      const normalized = normalizeManagedQuestionAnswers(action, answers);
      if (normalized === null) {
        return {
          admission: 'rejected',
          target: opTarget,
        };
      }
      inFlightActionKeys.add(actionKey);
      inFlightActionIds.set(
        requestId,
        (inFlightActionIds.get(requestId) ?? 0) + 1,
      );
      try {
        return await dispatchIntent(
          'question',
          opTarget,
          () => deps.submitQuestion(requestId, normalized),
          (entry) => {
            entry.boundActionId = requestId;
            entry.boundActionKey = actionKey;
            const buffered = bufferedActionOutcome.get(requestId);
            if (
              buffered !== undefined &&
              entry.sequence <= buffered.dispatchSequence
            ) {
              bufferedActionOutcome.delete(requestId);
              applyState(
                entry,
                buffered.outcome === 'resolved' ? 'established' : 'failed',
              );
            }
          },
        );
      } finally {
        inFlightActionKeys.delete(actionKey);
        const remaining = (inFlightActionIds.get(requestId) ?? 1) - 1;
        if (remaining <= 0) inFlightActionIds.delete(requestId);
        else inFlightActionIds.set(requestId, remaining);
      }
    },
    get statusFacts() {
      return deps.statusFacts;
    },
    get capabilities() {
      return deps.capabilities;
    },
    get modelSelection() {
      return deps.modelSelection;
    },
    get approvalSelection() {
      return deps.approvalSelection;
    },
    get contextUsage() {
      return deps.contextUsage;
    },
    get sessionOps() {
      return deps.sessionOps;
    },
  };
}
