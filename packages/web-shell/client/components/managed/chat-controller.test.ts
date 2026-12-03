/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Message } from '../../adapters/types.js';
import type {
  ApprovalSelectionController,
  ChatCapabilities,
  ChatStatusFacts,
  ContextUsageController,
  ModelSelectionController,
  SessionOpsController,
} from '../../chat-core/contract.js';
import { regionsToCapabilities } from '../../chat-core/capabilities.js';
import type {
  ManagedAgentPendingAction,
  ManagedAgentPendingPermissionAction,
  ManagedAgentPendingQuestionAction,
  ManagedAgentSessionPhase,
} from './managed-agent-provider.js';
import {
  createManagedChatController,
  MANAGED_QUESTION_SUBMIT_OPTION_ID,
  MAX_MANAGED_QUESTION_TEXT_LENGTH,
  mapManagedOperationStatus,
  mapManagedPhase,
  normalizeManagedQuestionAnswers,
  toManagedQuestionPermissionRequest,
  type ManagedActionSettlement,
  type ManagedChatControllerDeps,
  type ManagedOperationSettlement,
  type ManagedTransportAdmission,
  type ManagedTurnSettlement,
} from './chat-controller.js';

// 【補足】このファイルの役割: chat-controller.ts の単体テスト。createManagedChatController() が作る
// Managed Agent 用チャットコントローラー（use-managed-chat-controller.ts から生成され、チャット UI が
// SessionChatController 契約〔chat-core/contract.ts〕越しに使う）の振る舞いを検証する。
// 検証の柱:
//   1. 変換関数: セッションフェーズ → ChatPhase、操作確定ステータス → 操作状態、
//      質問アクション → PermissionRequest、ユーザーの質問回答の正規化（不正入力はフェイルクローズドで null）。
//   2. 操作（operation）のライフサイクル: transport の「受理（admission）」と、サーバーからの
//      「確定（settlement）」イベントを分離し、確定イベントだけが established/failed を決めること。
//   3. 競合状態: transport 応答より先に届いた settlement のバッファリングと、再試行への漏れ防止。
//   4. 承認・質問の重複送信防止、期限切れアクションの除外、子セッションの分離、購読解除。
// テスト名やコメントの R1-3, C19 (M03), G1 / B1 などは【推測】過去のレビュー指摘の識別子で、
// どの指摘に対する回帰テストかを示すラベル。

// 【補足】外から resolve/reject できる Promise を作るヘルパー（Java の CompletableFuture に近い）。
// transport 応答のタイミングをテスト側で制御し、「応答待ちの間に settlement が届く」状況を再現するのに使う。
// `let resolve!:` の `!` は確定代入アサーション（definite assignment assertion）で、
// Promise コンストラクター内で必ず代入されることをコンパイラーに伝える。
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// 【補足】テスト用の権限承認アクション（ツール実行の許可待ち）を作るファクトリー。
// Partial<T> は全プロパティを省略可能にした型で、overrides で一部だけ上書きできる（Builder 的な使い方）。
function permissionAction(
  overrides: Partial<ManagedAgentPendingPermissionAction> = {},
): ManagedAgentPendingPermissionAction {
  return {
    actionId: 'act-1',
    sessionId: 's1',
    turnId: 't1',
    functionCallId: 'fc-1',
    toolName: 'run_shell_command',
    inputRevision: 1,
    policyRevision: 'pol-1',
    expiresAt: Date.now() + 60_000,
    options: [
      { id: 'allow', label: 'Allow' },
      { id: 'deny', label: 'Deny' },
    ],
    ...overrides,
  };
}

// 【補足】テスト用の質問アクション（ask_user_question ツールによるユーザーへの質問）を作るファクトリー。
// 既定では単一選択の env と複数選択の notes の 2 問を持つ。
function questionAction(
  overrides: Partial<ManagedAgentPendingQuestionAction> = {},
): ManagedAgentPendingQuestionAction {
  // Matches the server-emitted shape (required: true, allowText: true).
  // サーバーが送ってくる形（required: true, allowText: true）に合わせている。
  return {
    actionId: 'q-1',
    sessionId: 's1',
    turnId: 't1',
    functionCallId: 'fc-q1',
    toolName: 'ask_user_question',
    kind: 'question',
    inputRevision: 1,
    policyRevision: 'pol-1',
    expiresAt: Date.now() + 60_000,
    questions: [
      {
        id: 'env',
        prompt: 'Target environment?',
        required: true,
        multiple: false,
        allowText: true,
        options: [
          { id: 'dev', label: 'Dev', description: 'Development cluster' },
          { id: 'prod', label: 'Prod', description: 'Production cluster' },
        ],
      },
      {
        id: 'notes',
        prompt: 'Extra flags?',
        required: true,
        multiple: true,
        allowText: true,
        options: [
          { id: 'dry', label: 'Dry run' },
          { id: 'verbose', label: 'Verbose' },
        ],
      },
    ],
    ...overrides,
  };
}

// 【補足】テストハーネス。ManagedChatControllerDeps（コントローラーの依存）を可変のローカル変数と
// vi.fn() のモックで組み立て、コントローラーと操作用の関数（setPhase, emitTurn など）を返す。
// - deps のプロパティは getter で定義されており、setXxx() で値を変えるとコントローラーが次に読むときに反映される
//   （コントローラーが依存をスナップショットせず、都度読みに行く前提を再現）。
// - transport 系（submitPrompt 等）は既定で admission: 'accepted' を返すモック。
// - subscribeXxxSettlement は登録されたリスナーを保持し、emitOperation / emitTurn / emitAction で
//   サーバーからの確定イベントを任意のタイミングで発火できる（未購読・購読解除後は ?.() で何もしない）。
function createHarness(overrides: Partial<ManagedChatControllerDeps> = {}) {
  let sessionPhase: ManagedAgentSessionPhase = 'created';
  let activeTurnId: string | undefined;
  let pendingActions: readonly ManagedAgentPendingAction[] = [];
  let messages: readonly Message[] = [];
  let transcriptState: 'loading' | 'ready' | 'error' = 'ready';
  let statusFacts: ChatStatusFacts = { queueLength: 0, goalActive: false };
  const pagination = {
    hasOlderHistory: false,
    loadingOlderHistory: false,
    historyCapacityReached: false,
    historyPaginationError: false,
  };
  let opListener: ((e: ManagedOperationSettlement) => void) | undefined;
  let turnListener: ((e: ManagedTurnSettlement) => void) | undefined;
  let actionListener: ((e: ManagedActionSettlement) => void) | undefined;
  const unsubOp = vi.fn(() => {
    opListener = undefined;
  });
  const unsubTurn = vi.fn(() => {
    turnListener = undefined;
  });
  const unsubAction = vi.fn(() => {
    actionListener = undefined;
  });
  const submitPrompt = vi.fn(
    async (): Promise<ManagedTransportAdmission> => ({
      admission: 'accepted',
      operationId: 'op-sub-1',
      turnId: 't1',
    }),
  );
  const cancelTurn = vi.fn(
    async (): Promise<ManagedTransportAdmission> => ({
      admission: 'accepted',
      operationId: 'op-cancel-1',
    }),
  );
  const submitApproval = vi.fn(
    async (): Promise<ManagedTransportAdmission> => ({
      admission: 'accepted',
      operationId: 'op-app-1',
    }),
  );
  const submitQuestion = vi.fn(
    async (): Promise<ManagedTransportAdmission> => ({
      admission: 'accepted',
      operationId: 'op-q-1',
    }),
  );
  const loadOlder = vi.fn(async () => {});
  const capabilities: ChatCapabilities = regionsToCapabilities(['artifacts']);

  const deps: ManagedChatControllerDeps = {
    sessionId: 's1',
    storageKey: 'managed:srv:s1',
    get activeTurnId() {
      return activeTurnId;
    },
    get sessionPhase() {
      return sessionPhase;
    },
    get messages() {
      return messages;
    },
    get transcriptState() {
      return transcriptState;
    },
    get hasOlderHistory() {
      return pagination.hasOlderHistory;
    },
    get loadingOlderHistory() {
      return pagination.loadingOlderHistory;
    },
    get historyCapacityReached() {
      return pagination.historyCapacityReached;
    },
    get historyPaginationError() {
      return pagination.historyPaginationError;
    },
    loadOlder,
    get pendingActions() {
      return pendingActions;
    },
    get statusFacts() {
      return statusFacts;
    },
    capabilities,
    submitPrompt,
    cancelTurn,
    submitApproval,
    submitQuestion,
    subscribeOperationSettlement: (listener) => {
      opListener = listener;
      return unsubOp;
    },
    subscribeTurnSettlement: (listener) => {
      turnListener = listener;
      return unsubTurn;
    },
    subscribeActionSettlement: (listener) => {
      actionListener = listener;
      return unsubAction;
    },
    ...overrides,
  };

  const controller = createManagedChatController(deps);

  return {
    controller,
    submitPrompt,
    cancelTurn,
    submitApproval,
    submitQuestion,
    loadOlder,
    unsubOp,
    unsubTurn,
    unsubAction,
    pagination,
    setPhase: (next: ManagedAgentSessionPhase) => {
      sessionPhase = next;
    },
    setActiveTurnId: (next: string | undefined) => {
      activeTurnId = next;
    },
    setPendingActions: (next: readonly ManagedAgentPendingAction[]) => {
      pendingActions = next;
    },
    setMessages: (next: readonly Message[]) => {
      messages = next;
    },
    setTranscriptState: (next: 'loading' | 'ready' | 'error') => {
      transcriptState = next;
    },
    setStatusFacts: (next: ChatStatusFacts) => {
      statusFacts = next;
    },
    emitOperation: (event: ManagedOperationSettlement) => opListener?.(event),
    emitTurn: (event: ManagedTurnSettlement) => turnListener?.(event),
    emitAction: (event: ManagedActionSettlement) => actionListener?.(event),
  };
}

// 【補足】コントローラー本体ではなく、エクスポートされた純粋な変換関数群のテスト。
describe('managed chat-controller mappings', () => {
  // 【補足】サーバー側の細かいセッションフェーズが、UI 共通の ChatPhase（idle / running / cancelling / failed）に
  // 漏れなく写像されることを検証する。as const はリテラル型として扱わせ、ユニオン型の値として渡せるようにする指定。
  it('maps every ManagedAgentSessionPhase to a ChatPhase', () => {
    expect(mapManagedPhase('created')).toBe('idle');
    expect(mapManagedPhase('completed')).toBe('idle');
    expect(mapManagedPhase('cancelled')).toBe('idle');
    expect(mapManagedPhase('failed')).toBe('failed');
    expect(mapManagedPhase('cancelling')).toBe('cancelling');
    for (const running of [
      'admitted',
      'runtime_starting',
      'agent_running',
      'waiting_runtime',
      'tool_running',
    ] as const) {
      expect(mapManagedPhase(running)).toBe('running');
    }
  });

  // 【補足】操作の確定ステータスが、pending 以外の操作状態に写像されることを検証する。
  // cancelled も「意図した効果は出なかった」ので failed、recovery_blocked は結果不明なので unsettled。
  it('maps every ManagedOperationSettlement status to a non-pending IntentState', () => {
    expect(mapManagedOperationStatus('completed')).toBe('established');
    expect(mapManagedOperationStatus('failed')).toBe('failed');
    expect(mapManagedOperationStatus('cancelled')).toBe('failed');
    expect(mapManagedOperationStatus('recovery_blocked')).toBe('unsettled');
  });

  // 【補足】質問アクションを、既存の AskUserQuestion ダイアログが扱える PermissionRequest 形式に変換することを検証する。
  // 選択肢は「Submit」1 つだけ（拒否・却下ボタンは出さない）、toolCallId は `<turnId>:<functionCallId>`、
  // 質問ごとに文字数上限（MAX_MANAGED_QUESTION_TEXT_LENGTH）や複数行入力可否が付与される。
  // 後半では任意（required: false）の質問と、自由入力不可（allowText: false）の質問の変換も確認している。
  it('converts a ManagedAgentPendingQuestionAction into an AskUserQuestion PermissionRequest with submit option only (R1-3)', () => {
    const req = toManagedQuestionPermissionRequest(questionAction());
    expect(req.id).toBe('q-1');
    expect(req.sessionId).toBe('s1');
    expect(req.toolCallId).toBe('t1:fc-q1');
    expect(req.title).toBe('Target environment?');
    expect(req.options).toEqual([
      {
        id: MANAGED_QUESTION_SUBMIT_OPTION_ID,
        label: 'Submit',
        kind: 'allow_once',
      },
    ]);
    expect(req.rawInput?.questions).toEqual([
      {
        id: 'env',
        question: 'Target environment?',
        header: 'env',
        options: [
          { id: 'dev', label: 'Dev', description: 'Development cluster' },
          { id: 'prod', label: 'Prod', description: 'Production cluster' },
        ],
        multiSelect: false,
        required: true,
        allowText: true,
        maxTextLength: MAX_MANAGED_QUESTION_TEXT_LENGTH,
        multilineText: true,
      },
      {
        id: 'notes',
        question: 'Extra flags?',
        header: 'notes',
        options: [
          { id: 'dry', label: 'Dry run', description: '' },
          { id: 'verbose', label: 'Verbose', description: '' },
        ],
        multiSelect: true,
        required: true,
        allowText: true,
        maxTextLength: MAX_MANAGED_QUESTION_TEXT_LENGTH,
        multilineText: true,
      },
    ]);

    const optionalStrictReq = toManagedQuestionPermissionRequest(
      questionAction({
        questions: [
          {
            id: 'opt',
            prompt: 'Optional note?',
            required: false,
            multiple: false,
            allowText: true,
            options: [],
          },
          {
            id: 'strict',
            prompt: 'Pick strictly',
            required: true,
            multiple: false,
            allowText: false,
            options: [{ id: 'a', label: 'A' }],
          },
        ],
      }),
    );
    expect(optionalStrictReq.rawInput?.questions).toEqual([
      {
        id: 'opt',
        question: 'Optional note?',
        header: 'opt',
        options: [],
        multiSelect: false,
        required: false,
        allowText: true,
        maxTextLength: MAX_MANAGED_QUESTION_TEXT_LENGTH,
        multilineText: true,
      },
      {
        id: 'strict',
        question: 'Pick strictly',
        header: 'strict',
        options: [{ id: 'a', label: 'A', description: '' }],
        multiSelect: false,
        required: true,
        allowText: false,
        maxTextLength: MAX_MANAGED_QUESTION_TEXT_LENGTH,
        multilineText: true,
      },
    ]);
  });

  // 【補足】normalizeManagedQuestionAnswers() の検証。UI からの回答は questionId に「0, 1 …の添字」か
  // 「質問 ID」のどちらかを持ち、value は選択肢ラベル（カンマ区切りで複数）または自由テキスト。
  // これをサーバー送信用の { questionId, optionIds?, text? } に正規化する。
  // 必須質問の欠落、未知/範囲外/重複の質問、文字数超過など不正な入力はすべて null（フェイルクローズド＝送らない）。
  it('normalizes decimal-indexed and id-keyed question answers and fails closed on invalid or over-cap input', () => {
    const action = questionAction();
    expect(
      normalizeManagedQuestionAnswers(action, [
        { questionId: '0', value: 'Prod' },
        { questionId: '1', value: 'Verbose, Dry run' },
      ]),
    ).toEqual([
      { questionId: 'env', optionIds: ['prod'] },
      // Canonical option order from canonicalQuestionAnswers ('dry' before 'verbose').
      // canonicalQuestionAnswers による正規の選択肢順（'dry' が 'verbose' より前）。
      { questionId: 'notes', optionIds: ['dry', 'verbose'] },
    ]);
    // Direct questionId + optionId + free text also accepted.
    // questionId・選択肢 ID・自由テキストを直接指定する形も受け付ける。
    expect(
      normalizeManagedQuestionAnswers(action, [
        { questionId: 'env', value: 'dev' },
        { questionId: 'notes', value: 'custom free text' },
      ]),
    ).toEqual([
      { questionId: 'env', optionIds: ['dev'] },
      { questionId: 'notes', text: 'custom free text' },
    ]);
    // Missing required question -> null (fail closed).
    // 必須の質問が欠けている → null（フェイルクローズド）。
    expect(
      normalizeManagedQuestionAnswers(action, [
        { questionId: 'notes', value: 'Dry run' },
      ]),
    ).toBeNull();
    // Unknown question id, out-of-range index, or duplicate question -> null
    // even when every required question is answered (pins the lookup/dedupe guards).
    //
    // 日本語
    // 未知の質問 ID、範囲外の添字、質問の重複 → 必須の質問がすべて回答されていても null
    // （検索と重複排除のガードを固定するため）。
    expect(
      normalizeManagedQuestionAnswers(action, [
        { questionId: 'env', value: 'Prod' },
        { questionId: 'notes', value: 'Dry run' },
        { questionId: '99', value: 'extra' },
      ]),
    ).toBeNull();
    expect(
      normalizeManagedQuestionAnswers(action, [
        { questionId: 'env', value: 'Prod' },
        { questionId: 'notes', value: 'Dry run' },
        { questionId: 'unknown', value: 'extra' },
      ]),
    ).toBeNull();
    expect(
      normalizeManagedQuestionAnswers(action, [
        { questionId: '0', value: 'Dev' },
        { questionId: 'env', value: 'Prod' },
        { questionId: 'notes', value: 'Dry run' },
      ]),
    ).toBeNull();

    // R2-2: (a) optional blank answer skips cleanly, (b) single-select with
    // allowText: false rejects non-matching text, and (c) exactly 8192 chars is accepted.
    //
    // 日本語
    // R2-2: (a) 任意の質問への空白だけの回答はきれいにスキップされる、(b) allowText: false の単一選択は
    // 選択肢に一致しないテキストを拒否する、(c) ちょうど 8192 文字は受け付ける（境界値）。
    const optionalAndStrict = questionAction({
      questions: [
        {
          id: 'opt',
          prompt: 'Optional note?',
          required: false,
          multiple: false,
          allowText: true,
          options: [],
        },
        {
          id: 'strict',
          prompt: 'Pick strictly',
          required: true,
          multiple: false,
          allowText: false,
          options: [{ id: 'a', label: 'A' }],
        },
      ],
    });
    expect(
      normalizeManagedQuestionAnswers(optionalAndStrict, [
        { questionId: 'opt', value: '   ' },
        { questionId: 'strict', value: 'A' },
      ]),
    ).toEqual([
      { questionId: 'opt' },
      { questionId: 'strict', optionIds: ['a'] },
    ]);
    expect(
      normalizeManagedQuestionAnswers(optionalAndStrict, [
        { questionId: 'strict', value: 'custom words' },
      ]),
    ).toBeNull();
    const exactLimitText = 'z'.repeat(MAX_MANAGED_QUESTION_TEXT_LENGTH);
    expect(
      normalizeManagedQuestionAnswers(action, [
        { questionId: '0', value: exactLimitText },
        { questionId: '1', value: 'Dry run' },
      ]),
    ).toEqual([
      { questionId: 'env', text: exactLimitText },
      { questionId: 'notes', optionIds: ['dry'] },
    ]);

    // R1-5: single text over 8192 chars -> null (both single- and multi-select);
    // combined payload over 32 KiB -> null.
    //
    // 日本語
    // R1-5: 単一テキストが 8192 文字を超える → null（単一選択・複数選択とも）。
    // 合計ペイロードが 32 KiB を超える → null。
    // 【補足】最後の 5 問 × 7000 文字（計 35000 文字）は個々は上限内だが合計で 32 KiB を超えるケース。
    expect(
      normalizeManagedQuestionAnswers(action, [
        {
          questionId: '0',
          value: 'x'.repeat(MAX_MANAGED_QUESTION_TEXT_LENGTH + 1),
        },
        { questionId: '1', value: 'Dry run' },
      ]),
    ).toBeNull();
    expect(
      normalizeManagedQuestionAnswers(action, [
        { questionId: '0', value: 'Dev' },
        {
          questionId: '1',
          value: 'y'.repeat(MAX_MANAGED_QUESTION_TEXT_LENGTH + 1),
        },
      ]),
    ).toBeNull();
    const fiveQuestions = questionAction({
      questions: Array.from({ length: 5 }, (_, idx) => ({
        id: `q${idx}`,
        prompt: `Question ${idx}`,
        required: true,
        multiple: false,
        allowText: true,
        options: [],
      })),
    });
    expect(
      normalizeManagedQuestionAnswers(
        fiveQuestions,
        Array.from({ length: 5 }, (_, idx) => ({
          questionId: String(idx),
          value: 'a'.repeat(7000),
        })),
      ),
    ).toBeNull();
  });

  // 【補足】複数選択の回答は「ラベルをカンマ区切りで連結した文字列」で届くため、ラベル自体にカンマを含む場合の
  // 曖昧さが問題になる。カンマ入りラベルを正しく選択肢に戻せること、ラベルで始まるだけの自由テキストを
  // 勝手に選択肢扱いしないこと、解釈が一意に決まらない場合は推測せず null にすることを検証する。
  it('decodes multi-select comma labels intact and keeps free text beginning with a label verbatim (F1 / R1-2)', () => {
    const withText = questionAction({
      questions: [
        {
          id: 'q',
          prompt: 'Pick options',
          required: true,
          multiple: true,
          allowText: true,
          options: [
            { id: 'yes', label: 'Yes, please' },
            { id: 'n', label: 'No' },
            { id: 'ny', label: 'No, thanks' },
            { id: 'dry', label: 'Dry run' },
            { id: 'verbose', label: 'Verbose' },
          ],
        },
      ],
    });
    // Single comma-containing label matches its option id, not free text.
    // カンマを含むラベル 1 つは、自由テキストではなくその選択肢 ID に一致する。
    expect(
      normalizeManagedQuestionAnswers(withText, [
        { questionId: '0', value: 'Yes, please' },
      ]),
    ).toEqual([{ questionId: 'q', optionIds: ['yes'] }]);
    // Longer comma-containing label wins over shorter prefix option ("No").
    // カンマを含む長いラベルが、前方一致する短い選択肢（"No"）より優先される。
    expect(
      normalizeManagedQuestionAnswers(withText, [
        { questionId: '0', value: 'No, thanks' },
      ]),
    ).toEqual([{ questionId: 'q', optionIds: ['ny'] }]);
    // Mixed selections combining plain and comma-containing labels decode cleanly in canonical order.
    // 通常のラベルとカンマ入りラベルを組み合わせた選択も、正規の順序できれいにデコードされる。
    expect(
      normalizeManagedQuestionAnswers(withText, [
        { questionId: '0', value: 'No, No, thanks' },
      ]),
    ).toEqual([{ questionId: 'q', optionIds: ['n', 'ny'] }]);
    expect(
      normalizeManagedQuestionAnswers(withText, [
        { questionId: '0', value: 'No, thanks, No' },
      ]),
    ).toEqual([{ questionId: 'q', optionIds: ['n', 'ny'] }]);
    // R1-2a: free text beginning with an option label followed by a comma stays pure text
    // (never invents optionIds: ['verbose'] or truncates the leading half).
    //
    // 日本語
    // R1-2a: 選択肢ラベル + カンマで始まる自由テキストは、純粋なテキストのまま扱う
    // （optionIds: ['verbose'] をでっち上げたり、先頭部分を切り落としたりしない）。
    expect(
      normalizeManagedQuestionAnswers(withText, [
        { questionId: '0', value: 'Verbose, but only for the parser' },
      ]),
    ).toEqual([{ questionId: 'q', text: 'Verbose, but only for the parser' }]);
    // Non-boundary prefix ("No way"), space-joined option labels ("No Verbose"),
    // and mixed option + free text ("Dry run, --a, --b") stay verbatim text (G3).
    //
    // 日本語
    // 区切り位置でない前方一致（"No way"）、空白で連結したラベル（"No Verbose"）、
    // 選択肢と自由テキストの混在（"Dry run, --a, --b"）は、そのままのテキストとして扱う（G3）。
    expect(
      normalizeManagedQuestionAnswers(withText, [
        { questionId: '0', value: 'No way' },
      ]),
    ).toEqual([{ questionId: 'q', text: 'No way' }]);
    expect(
      normalizeManagedQuestionAnswers(withText, [
        { questionId: '0', value: 'No Verbose' },
      ]),
    ).toEqual([{ questionId: 'q', text: 'No Verbose' }]);
    expect(
      normalizeManagedQuestionAnswers(withText, [
        { questionId: '0', value: 'Dry run, --a, --b' },
      ]),
    ).toEqual([{ questionId: 'q', text: 'Dry run, --a, --b' }]);

    // R1-2: join collision ("Alpha" + "Beta" vs "Alpha, Beta") and duplicate
    // option labels ("Same, label" on two ids) must fail closed (never guess).
    //
    // 日本語
    // R1-2: 連結の衝突（"Alpha" + "Beta" と "Alpha, Beta"）や、ラベルの重複（2 つの ID に "Same, label"）は
    // フェイルクローズドでなければならない（決して推測しない）。
    const collidingMulti = questionAction({
      questions: [
        {
          id: 'q',
          prompt: 'Pick',
          required: true,
          multiple: true,
          allowText: true,
          options: [
            { id: 'a', label: 'Alpha' },
            { id: 'b', label: 'Beta' },
            { id: 'c', label: 'Alpha, Beta' },
          ],
        },
      ],
    });
    expect(
      normalizeManagedQuestionAnswers(collidingMulti, [
        { questionId: '0', value: 'Alpha, Beta' },
      ]),
    ).toBeNull();

    const dupLabelMulti = questionAction({
      questions: [
        {
          id: 'q',
          prompt: 'Pick',
          required: true,
          multiple: true,
          allowText: true,
          options: [
            { id: 'q1o1', label: 'Same, label' },
            { id: 'q1o2', label: 'Same, label' },
          ],
        },
      ],
    });
    expect(
      normalizeManagedQuestionAnswers(dupLabelMulti, [
        { questionId: '0', value: 'Same, label' },
      ]),
    ).toBeNull();

    const dupLabelSingle = questionAction({
      questions: [
        {
          id: 'q',
          prompt: 'Pick one',
          required: true,
          multiple: false,
          allowText: true,
          options: [
            { id: 'q1o1', label: 'Same, label' },
            { id: 'q1o2', label: 'Same, label' },
          ],
        },
      ],
    });
    expect(
      normalizeManagedQuestionAnswers(dupLabelSingle, [
        { questionId: '0', value: 'Same, label' },
      ]),
    ).toBeNull();
    // Explicit option id remains unambiguous even when labels collide.
    // ラベルが衝突していても、選択肢 ID を明示すれば曖昧さは無い。
    expect(
      normalizeManagedQuestionAnswers(dupLabelSingle, [
        { questionId: '0', value: 'q1o2' },
      ]),
    ).toEqual([{ questionId: 'q', optionIds: ['q1o2'] }]);

    // allowText: false still accepts comma-containing option labels and rejects non-option text.
    // allowText: false でもカンマ入りの選択肢ラベルは受け付け、選択肢以外のテキストは拒否する。
    const noText = questionAction({
      questions: [
        {
          id: 'q',
          prompt: 'Pick options',
          required: true,
          multiple: true,
          allowText: false,
          options: [
            { id: 'yes', label: 'Yes, please' },
            { id: 'n', label: 'No' },
          ],
        },
      ],
    });
    expect(
      normalizeManagedQuestionAnswers(noText, [
        { questionId: '0', value: 'Yes, please' },
      ]),
    ).toEqual([{ questionId: 'q', optionIds: ['yes'] }]);
    expect(
      normalizeManagedQuestionAnswers(noText, [
        { questionId: '0', value: 'Yes, please, rogue' },
      ]),
    ).toBeNull();
  });

  // 【補足】UI が value に加えて構造化された optionIds / text を渡した場合は、文字列解析より構造化データを優先し、
  // 両者を混ぜずに扱うことを検証する。末尾カンマ（"Other,"）や空白なしカンマ（"Tight,label"）のラベル、
  // 未知 ID・重複 ID・ID 自体の重複定義・文字数超過・単一選択への複数 ID・allowText: false へのテキストは null。
  it('keeps structured option ids separate from text and normalizes boundary commas (R1-2 / H2)', () => {
    const action = questionAction({
      questions: [
        {
          id: 'q',
          prompt: 'Pick options',
          required: true,
          multiple: true,
          allowText: true,
          options: [
            { id: 'dry', label: 'Dry run' },
            { id: 'verbose', label: 'Verbose' },
            { id: 'other', label: 'Other,' },
            { id: 'tight', label: 'Tight,label' },
          ],
        },
      ],
    });
    expect(
      normalizeManagedQuestionAnswers(action, [
        {
          questionId: 'q',
          value: 'Dry run, Verbose',
          optionIds: ['dry'],
          text: 'Verbose',
        },
      ]),
    ).toEqual([{ questionId: 'q', optionIds: ['dry'], text: 'Verbose' }]);
    expect(
      normalizeManagedQuestionAnswers(action, [
        { questionId: 'q', value: 'Other,' },
      ]),
    ).toEqual([{ questionId: 'q', optionIds: ['other'] }]);
    expect(
      normalizeManagedQuestionAnswers(action, [
        { questionId: 'q', value: 'Tight,label' },
      ]),
    ).toEqual([{ questionId: 'q', optionIds: ['tight'] }]);
    for (const optionIds of [['unknown'], ['dry', 'dry']]) {
      expect(
        normalizeManagedQuestionAnswers(action, [
          { questionId: 'q', value: 'Dry run', optionIds },
        ]),
      ).toBeNull();
    }
    expect(
      normalizeManagedQuestionAnswers(
        questionAction({
          questions: [
            {
              ...action.questions[0]!,
              options: [
                { id: 'same', label: 'One' },
                { id: 'same', label: 'Two' },
              ],
            },
          ],
        }),
        [{ questionId: 'q', value: 'One', optionIds: ['same'] }],
      ),
    ).toBeNull();
    expect(
      normalizeManagedQuestionAnswers(action, [
        {
          questionId: 'q',
          value: 'Dry run',
          optionIds: ['dry'],
          text: 'x'.repeat(MAX_MANAGED_QUESTION_TEXT_LENGTH + 1),
        },
      ]),
    ).toBeNull();

    const single = questionAction({
      questions: questionAction().questions.filter(
        (question) => !question.multiple,
      ),
    });
    expect(
      normalizeManagedQuestionAnswers(single, [
        {
          questionId: 'env',
          value: 'Dev, Prod',
          optionIds: ['dev', 'prod'],
        },
      ]),
    ).toBeNull();
    expect(
      normalizeManagedQuestionAnswers(single, [
        {
          questionId: 'env',
          value: 'Dev, custom',
          optionIds: ['dev'],
          text: 'custom',
        },
      ]),
    ).toBeNull();
    expect(
      normalizeManagedQuestionAnswers(
        questionAction({
          questions: [{ ...action.questions[0]!, allowText: false }],
        }),
        [
          {
            questionId: 'q',
            value: 'Dry run',
            optionIds: ['dry'],
            text: 'rejected',
          },
        ],
      ),
    ).toBeNull();

    const optionalAmbiguous = questionAction({
      questions: [
        {
          id: 'q',
          prompt: 'Optional pick',
          required: false,
          multiple: true,
          allowText: false,
          options: [
            { id: 'a', label: 'Same, label' },
            { id: 'b', label: 'Same, label' },
          ],
        },
      ],
    });
    expect(
      normalizeManagedQuestionAnswers(optionalAmbiguous, [
        { questionId: 'q', value: 'Same, label' },
      ]),
    ).toBeNull();
  });
});

// 【補足】ここからはコントローラー本体（状態を持つオブジェクト）の振る舞いのテスト。
describe('createManagedChatController', () => {
  // 【補足】コントローラーが deps の値（メッセージ、トランスクリプト状態、ステータス、サブコントローラー）を
  // コピーせず同一参照のまま「素通し」で公開すること、ページング用の 4 フラグがそれぞれ独立して反映されること
  // （1 つずつ true にする one-hot で取り違えを検出）、loadOlder の引数がそのまま転送されることを検証する。
  // `{ tag } as unknown as X` は型を無理やり合わせたダミー（同一性の比較だけに使う）。
  it('projects live pass-through facts, sub-controllers, one-hot pagination flags, and forwards loadOlder options', async () => {
    const modelSelection = {
      tag: 'model',
    } as unknown as ModelSelectionController;
    const approvalSelection = {
      tag: 'approval',
    } as unknown as ApprovalSelectionController;
    const contextUsage = {
      tag: 'context',
    } as unknown as ContextUsageController;
    const sessionOps = { tag: 'ops' } as unknown as SessionOpsController;
    const h = createHarness({
      modelSelection,
      approvalSelection,
      contextUsage,
      sessionOps,
    });
    expect(h.controller.kind).toBe('managed');
    expect(h.controller.sessionId).toBe('s1');
    expect(h.controller.storageKey).toBe('managed:srv:s1');
    expect(h.controller.capabilities.artifacts).toBe(true);
    expect(h.controller.capabilities.terminal).toBe(false);
    expect(h.controller.modelSelection).toBe(modelSelection);
    expect(h.controller.approvalSelection).toBe(approvalSelection);
    expect(h.controller.contextUsage).toBe(contextUsage);
    expect(h.controller.sessionOps).toBe(sessionOps);

    const sentinelMessages = [{ id: 'm1' }] as unknown as readonly Message[];
    h.setMessages(sentinelMessages);
    h.setTranscriptState('loading');
    const sentinelStatus: ChatStatusFacts = {
      queueLength: 2,
      goalActive: true,
    };
    h.setStatusFacts(sentinelStatus);
    expect(h.controller.messages).toBe(sentinelMessages);
    expect(h.controller.transcriptState).toBe('loading');
    expect(h.controller.statusFacts).toBe(sentinelStatus);

    const keys = [
      'hasOlderHistory',
      'loadingOlderHistory',
      'historyCapacityReached',
      'historyPaginationError',
    ] as const;
    for (let i = 0; i < keys.length; i++) {
      for (let j = 0; j < keys.length; j++) {
        h.pagination[keys[j]] = i === j;
      }
      expect([
        h.controller.hasOlderHistory,
        h.controller.loadingOlderHistory,
        h.controller.historyCapacityReached,
        h.controller.historyPaginationError,
      ]).toEqual(keys.map((_, j) => i === j));
    }

    await h.controller.loadOlder?.({ force: true });
    expect(h.loadOlder).toHaveBeenCalledWith({ force: true });
  });

  // 【補足】保留中アクションの混在リストが、権限承認（pendingApprovals）と質問（pendingQuestions）に振り分けられることを検証する。
  it('splits pendingActions into pendingApprovals and pendingQuestions', () => {
    const h = createHarness();
    h.setPendingActions([permissionAction(), questionAction()]);
    expect(h.controller.pendingApprovals).toHaveLength(1);
    expect(h.controller.pendingApprovals[0]?.id).toBe('act-1');
    expect(h.controller.pendingApprovals[0]?.request.toolName).toBe(
      'run_shell_command',
    );
    expect(h.controller.pendingQuestions).toHaveLength(1);
    expect(h.controller.pendingQuestions[0]?.id).toBe('q-1');
    expect(h.controller.pendingQuestions[0]?.request.title).toBe(
      'Target environment?',
    );
  });

  // 【補足】React の再描画を抑えるため、内容が同じなら射影結果の配列・要素の参照（identity）を再利用すること、
  // 一方で内容が変わった要素は新しくなり、変わらない要素の参照は保たれること、時刻が期限を過ぎたら
  // （注入した now() で制御）一覧から消えることを検証する。
  it('preserves pending projection identity without hiding content changes or time expiry', () => {
    let now = 10_000;
    const h = createHarness({ now: () => now });
    const liveActions = () => [
      permissionAction({ expiresAt: 100_001 }),
      questionAction({ expiresAt: 10_001 }),
    ];
    h.setPendingActions(liveActions());
    const initialApprovals = h.controller.pendingApprovals;
    const initialQuestions = h.controller.pendingQuestions;

    h.setPendingActions(liveActions());
    const refreshedApprovals = h.controller.pendingApprovals;
    const refreshedQuestions = h.controller.pendingQuestions;
    expect(refreshedApprovals).toBe(initialApprovals);
    expect(refreshedQuestions).toBe(initialQuestions);

    const changedQuestion = questionAction({
      expiresAt: 10_001,
      questions: questionAction().questions.map((question) => ({
        ...question,
        options: question.options.map((option) =>
          option.id === 'dev' ? { ...option, label: 'Staging' } : option,
        ),
      })),
    });
    h.setPendingActions([liveActions()[0]!, changedQuestion]);
    const changedApprovals = h.controller.pendingApprovals;
    const changedQuestions = h.controller.pendingQuestions;
    expect(changedApprovals).not.toBe(refreshedApprovals);
    expect(changedQuestions).not.toBe(refreshedQuestions);
    expect(changedApprovals[0]?.request).toBe(refreshedApprovals[0]?.request);
    expect(changedQuestions[0]?.request.rawInput).toEqual(
      toManagedQuestionPermissionRequest(changedQuestion).rawInput,
    );

    now = 10_001;
    expect(h.controller.pendingQuestions).toHaveLength(0);
    expect(h.controller.pendingApprovals).toHaveLength(1);
    expect(h.controller.pendingApprovals[0]?.request).toBe(
      changedApprovals[0]?.request,
    );
  });

  // 【補足】期限（expiresAt）だけが延長された更新では参照を維持して再描画を起こさないこと、
  // 一度消えて再出現したアクションは古い射影を使い回さないこと、新しい期限で正しく失効することを検証する。
  it('preserves rendering identity for expiry-only updates without reviving expired or reappeared actions', () => {
    let nowMs = 10_000;
    const h = createHarness({ now: () => nowMs });
    const initialActions: readonly ManagedAgentPendingAction[] = [
      permissionAction({ expiresAt: 20_000 }),
      questionAction({ expiresAt: 20_000 }),
    ];
    h.setPendingActions(initialActions);
    const approvals = h.controller.pendingApprovals;
    const questions = h.controller.pendingQuestions;
    const permission = approvals[0]!.request;
    const question = questions[0]!.request;
    const rawInput = question.rawInput;

    h.setPendingActions(
      initialActions.map((action) => ({ ...action, expiresAt: 30_000 })),
    );
    const extendedApprovals = h.controller.pendingApprovals;
    const extendedQuestions = h.controller.pendingQuestions;
    expect(extendedApprovals).toBe(approvals);
    expect(extendedQuestions).toBe(questions);
    expect(extendedApprovals[0]!.request).toBe(permission);
    expect(extendedQuestions[0]!.request).toBe(question);
    expect(extendedQuestions[0]!.request.rawInput).toBe(rawInput);

    h.setPendingActions([]);
    h.setPendingActions([questionAction({ expiresAt: 40_000 })]);
    expect(h.controller.pendingQuestions).not.toBe(extendedQuestions);

    nowMs = 40_000;
    expect(h.controller.pendingQuestions).toHaveLength(0);
  });

  // 【補足】中核となる設計の検証: プロンプト送信が transport に「受理」されても操作は running（結果 unsettled）に
  // なるだけで、確定するのはサーバーの権威ある証拠（ターン完了イベント）を受けたときだけ。
  // recovery_blocked は unsettled に留まる。後半は、応答より先に recovery_blocked が届いた場合も同様であることを確認する。
  it('separates submit admission from establishment and settles on authoritative evidence', async () => {
    const h = createHarness();
    const d = deferred<ManagedTransportAdmission>();
    h.submitPrompt.mockReturnValueOnce(d.promise);

    const submitPromise = h.controller.submit({ text: 'hello' });
    // In-flight submit lifts phase to 'submitting' before transport resolves.
    // 送信中は、transport の応答前にフェーズが 'submitting' に上がる。
    expect(h.controller.phase).toBe('submitting');
    expect(h.controller.operations).toHaveLength(1);
    expect(h.controller.operations[0]?.state).toBe('pending');
    // Snapshot identity is stable across repeated reads with no state change.
    // 状態変化が無ければ、繰り返し読んでもスナップショットの参照は同じ。
    const snap = h.controller.operations;
    expect(h.controller.operations).toBe(snap);

    d.resolve({ admission: 'accepted', operationId: 'op-1', turnId: 't1' });
    const res = await submitPromise;
    expect(res).toEqual({
      admission: 'accepted',
      outcome: 'unsettled',
      target: { sessionId: 's1' },
    });
    expect(h.controller.operations[0]?.state).toBe('running');
    expect(h.controller.phase).toBe('running');

    // recovery_blocked moves operation to 'unsettled', not 'established'.
    // recovery_blocked は操作を 'established' ではなく 'unsettled' にする。
    h.emitOperation({ operationId: 'op-1', status: 'recovery_blocked' });
    expect(h.controller.operations[0]?.state).toBe('unsettled');

    // Authoritative turn completion establishes the submit.
    // 権威あるターン完了が、送信操作を確定（established）させる。
    h.emitTurn({ turnId: 't1', outcome: 'completed' });
    expect(h.controller.operations[0]?.state).toBe('established');
    expect(h.controller.phase).toBe('idle');

    const recovery = createHarness();
    recovery.submitPrompt.mockImplementationOnce(async () => {
      recovery.emitOperation({
        operationId: 'op-recovery-early',
        status: 'recovery_blocked',
      });
      return {
        admission: 'accepted',
        operationId: 'op-recovery-early',
        turnId: 't-recovery-early',
      };
    });
    const recovered = await recovery.controller.submit({ text: 'recovering' });
    expect(recovered.outcome).toBe('unsettled');
    expect(recovery.controller.operations[0]?.state).toBe('unsettled');
  });

  // 【補足】サーバーが速く、transport の HTTP 応答より先に settlement イベントが届く競合状態の検証。
  // コントローラーはまだ操作 ID を知らないのでイベントを一時バッファし、応答で ID が判明した時点で適用する。
  // 操作・送信ターン・キャンセルターン・承認・質問の 5 経路それぞれで、早着イベントが失われないことを確認する。
  it('applies buffered early settlements for operation, submit turn, cancel turn, approval, and question (R1-6)', async () => {
    const h = createHarness();
    h.setPendingActions([permissionAction(), questionAction()]);

    // 1. Operation settlement arriving before submitPrompt resolves.
    // 1. submitPrompt の応答より先に操作の確定が届く。
    const dOp = deferred<ManagedTransportAdmission>();
    h.submitPrompt.mockReturnValueOnce(dOp.promise);
    const pOp = h.controller.submit({ text: 'fast op' });
    h.emitOperation({ operationId: 'op-fast', status: 'completed' });
    dOp.resolve({
      admission: 'accepted',
      operationId: 'op-fast',
      turnId: 't-op',
    });
    expect((await pOp).outcome).toBe('established');

    // 2. Turn settlement arriving before submitPrompt resolves.
    // 2. submitPrompt の応答より先にターンの確定が届く。
    const dSub = deferred<ManagedTransportAdmission>();
    h.submitPrompt.mockReturnValueOnce(dSub.promise);
    const pSub = h.controller.submit({ text: 'fast turn' });
    h.emitTurn({ turnId: 't-sub', outcome: 'failed' });
    dSub.resolve({
      admission: 'accepted',
      operationId: 'op-sub',
      turnId: 't-sub',
    });
    expect((await pSub).outcome).toBe('failed');

    // 3. Turn settlement arriving before cancelTurn resolves.
    // 3. cancelTurn の応答より先にターンの確定が届く。
    h.setActiveTurnId('t-can');
    const dCan = deferred<ManagedTransportAdmission>();
    h.cancelTurn.mockReturnValueOnce(dCan.promise);
    const pCan = h.controller.cancel();
    h.emitTurn({ turnId: 't-can', outcome: 'cancelled' });
    dCan.resolve({ admission: 'accepted', operationId: 'op-can' });
    expect((await pCan).outcome).toBe('established');

    // 4. Action settlement arriving before submitApproval resolves.
    // 4. submitApproval の応答より先にアクションの確定が届く。
    const dApp = deferred<ManagedTransportAdmission>();
    h.submitApproval.mockReturnValueOnce(dApp.promise);
    const pApp = h.controller.respondApproval('act-1', 'allow');
    h.emitAction({ actionId: 'act-1', outcome: 'resolved' });
    dApp.resolve({ admission: 'accepted', operationId: 'op-a-early' });
    expect((await pApp).outcome).toBe('established');

    // 5. Action settlement arriving before submitQuestion resolves.
    // 5. submitQuestion の応答より先にアクションの確定が届く。
    const dQ = deferred<ManagedTransportAdmission>();
    h.submitQuestion.mockReturnValueOnce(dQ.promise);
    const pQ = h.controller.respondQuestion('q-1', [
      { questionId: '0', value: 'Dev' },
      { questionId: '1', value: 'Verbose' },
    ]);
    h.emitAction({ actionId: 'q-1', outcome: 'resolved' });
    dQ.resolve({ admission: 'accepted', operationId: 'op-q-early' });
    expect((await pQ).outcome).toBe('established');
  });

  // 【補足】送信が拒否（rejected）された場合は outcome を付けず操作も残さないこと、受理されたか不明（unknown）の場合と
  // transport が例外を投げた場合は outcome: unsettled を返すが操作行を残さず、フェーズも idle に戻る
  // （submitting に張り付かない）ことを検証する。
  it('omits outcome on rejected submits and abandons resolved-unknown and thrown submits without latching phase (R1-4 / R1-6)', async () => {
    const h = createHarness();
    h.submitPrompt.mockResolvedValueOnce({ admission: 'rejected' });
    const rej = await h.controller.submit({ text: 'nope' });
    expect(rej).toEqual({
      admission: 'rejected',
      target: { sessionId: 's1' },
    });
    expect(rej.outcome).toBeUndefined();
    expect(h.controller.operations).toEqual([]);
    expect(h.controller.phase).toBe('idle');

    // Resolved { admission: 'unknown' } (distinct from thrown transport).
    // { admission: 'unknown' } で正常に解決した場合（transport の例外とは区別される）。
    h.submitPrompt.mockResolvedValueOnce({ admission: 'unknown' });
    const unkResolved = await h.controller.submit({ text: 'uncertain' });
    expect(unkResolved).toEqual({
      admission: 'unknown',
      outcome: 'unsettled',
      target: { sessionId: 's1' },
    });
    expect(h.controller.operations).toEqual([]);
    expect(h.controller.phase).toBe('idle');

    // Thrown transport.
    // transport が例外を投げた場合。
    h.submitPrompt.mockRejectedValueOnce(new Error('network lost'));
    const unkThrown = await h.controller.submit({ text: 'lost' });
    expect(unkThrown).toEqual({
      admission: 'unknown',
      outcome: 'unsettled',
      target: { sessionId: 's1' },
    });
    expect(h.controller.operations).toEqual([]);
    expect(h.controller.phase).toBe('idle');
  });

  // 【補足】ターンのキャンセル操作の検証。実行中ターンが無ければ transport を呼ばずに拒否、
  // キャンセル対象の turnId は送信時点の値で固定（応答待ち中に activeTurnId が進んでも変わらない）、
  // ターンが自然完了したらキャンセルは失敗扱い、cancelled で終わればキャンセル成立（established）となることを確認する。
  it('requires activeTurnId for cancel, keeps cancelling phase on recovery_blocked, stamps dispatch-time turnId, and projects turn outcomes (R1-7)', async () => {
    const h = createHarness();
    // Idle: no active turn -> fail closed without calling transport, outcome omitted.
    // アイドル: 実行中のターンが無い → transport を呼ばずにフェイルクローズド、outcome は省略。
    const idleRes = await h.controller.cancel();
    expect(idleRes).toEqual({
      admission: 'rejected',
      target: { sessionId: 's1' },
    });
    expect(idleRes.outcome).toBeUndefined();
    expect(h.cancelTurn).not.toHaveBeenCalled();

    // Active turn t1: cancel lifts phase to 'cancelling', stays 'cancelling' on
    // recovery_blocked (unsettled), stamps dispatch-time turnId even if
    // activeTurnId advances while cancel is in flight, and keeps retained target bare.
    //
    // 日本語
    // 実行中のターン t1: キャンセルはフェーズを 'cancelling' に上げ、recovery_blocked（unsettled）でも
    // 'cancelling' のまま。キャンセル送信中に activeTurnId が進んでも送信時点の turnId を記録し、
    // 保持される操作行の target は（turnId を含まない）素の形のままにする。
    h.setPhase('agent_running');
    h.setActiveTurnId('t1');
    const d = deferred<ManagedTransportAdmission>();
    h.cancelTurn.mockReturnValueOnce(d.promise);
    const cancelPromise = h.controller.cancel();
    expect(h.cancelTurn).toHaveBeenCalledWith('t1');
    expect(h.controller.phase).toBe('cancelling');

    h.setActiveTurnId('t2');
    d.resolve({ admission: 'accepted', operationId: 'op-c1' });
    const res = await cancelPromise;
    expect(res.admission).toBe('accepted');
    expect(res.target.turnId).toBe('t1');
    expect(h.controller.operations[0]?.target).toEqual({ sessionId: 's1' });

    // R1-7: recovery_blocked -> unsettled cancel must keep phase === 'cancelling'.
    // R1-7: recovery_blocked → unsettled になったキャンセルは、phase === 'cancelling' を保たなければならない。
    h.emitOperation({ operationId: 'op-c1', status: 'recovery_blocked' });
    expect(h.controller.operations[0]?.state).toBe('unsettled');
    expect(h.controller.phase).toBe('cancelling');

    // Turn completing on its own proves cancel did not take effect -> failed.
    // ターンが自力で完了したことは、キャンセルが効かなかった証拠 → failed。
    h.emitTurn({ turnId: 't1', outcome: 'completed' });
    expect(h.controller.operations[0]?.state).toBe('failed');
    expect(h.controller.phase).toBe('running');

    // Second cancel on t2 that reaches 'cancelled' establishes and supersedes
    // the previous terminal cancel row.
    //
    // 日本語
    // t2 への 2 回目のキャンセルが 'cancelled' に到達すると確定し、
    // 前回の終端済みキャンセル行を置き換える（操作行は 1 件のまま）。
    const cancel2 = await h.controller.cancel();
    expect(cancel2.target.turnId).toBe('t2');
    h.emitTurn({ turnId: 't2', outcome: 'cancelled' });
    expect(h.controller.operations).toHaveLength(1);
    expect(h.controller.operations[0]?.state).toBe('established');
  });

  // 【補足】すでに終端状態になった古い操作行が、後続の送信中キャンセルや承認の再試行に必要な settlement を
  // 横取り（吸収）してしまわないことを検証する。同じ turnId / actionId を共有する場合に起きやすいバグの回帰テスト。
  it('does not let terminal rows absorb settlements needed by a later in-flight cancel or approval retry (R1-1)', async () => {
    const h = createHarness();
    h.setPendingActions([permissionAction({ actionId: 'act-r1' })]);

    // Case 1: submit admitted with t1 and already terminal via operation settlement;
    // cancel(t1) is in flight while emitTurn(t1, 'cancelled') arrives.
    //
    // 日本語
    // ケース 1: t1 で受理された送信は、操作の確定によりすでに終端状態。
    // cancel(t1) の送信中に emitTurn(t1, 'cancelled') が届く。
    h.setPhase('agent_running');
    h.setActiveTurnId('t1');
    await h.controller.submit({ text: 'run' });
    h.emitOperation({ operationId: 'op-sub-1', status: 'completed' });
    expect(
      h.controller.operations.find((op) => op.kind === 'submit')?.state,
    ).toBe('established');

    const dCan = deferred<ManagedTransportAdmission>();
    h.cancelTurn.mockReturnValueOnce(dCan.promise);
    const cancelPromise = h.controller.cancel();
    expect(h.controller.phase).toBe('cancelling');
    h.emitTurn({ turnId: 't1', outcome: 'cancelled' });
    dCan.resolve({ admission: 'accepted', operationId: 'op-c-r1' });
    const cancelRes = await cancelPromise;
    expect(cancelRes.admission).toBe('accepted');
    expect(cancelRes.outcome).toBe('established');
    expect(
      h.controller.operations.find((op) => op.kind === 'cancel')?.state,
    ).toBe('established');
    expect(h.controller.phase).toBe('running');

    // Case 2: approval attempt 1 settles 'failed' (terminal row stays in tracked);
    // retry's 'resolved' settlement arrives mid-POST and must establish attempt 2.
    //
    // 日本語
    // ケース 2: 承認の 1 回目の試行が 'failed' で確定する（終端行は追跡対象に残る）。
    // 再試行の POST 中に届いた 'resolved' の確定は、2 回目の試行を確定させなければならない。
    await h.controller.respondApproval('act-r1', 'allow');
    h.emitAction({ actionId: 'act-r1', outcome: 'failed' });
    expect(
      h.controller.operations.find((op) => op.kind === 'approval')?.state,
    ).toBe('failed');

    const dRetry = deferred<ManagedTransportAdmission>();
    h.submitApproval.mockReturnValueOnce(dRetry.promise);
    const retryPromise = h.controller.respondApproval('act-r1', 'allow');
    h.emitAction({ actionId: 'act-r1', outcome: 'resolved' });
    dRetry.resolve({ admission: 'accepted', operationId: 'op-a-r2' });
    const retryRes = await retryPromise;
    expect(retryRes.admission).toBe('accepted');
    expect(retryRes.outcome).toBe('established');
    expect(
      h.controller.operations.find((op) => op.kind === 'approval')?.state,
    ).toBe('established');
  });

  // 【補足】承認・質問への応答の入力検証をまとめて確認する: 未知のアクション・不正な選択肢・質問アクションへの
  // 承認 API 経由の応答は transport を呼ばずに拒否、送信中の同一アクションへの重複応答は拒否、
  // 別の決定に置き換えられた（superseded）承認は確立せず failed、文字数超過の回答は送信前に拒否、
  // 期限切れ（expired）で確定した質問は failed になる。
  it('validates respondApproval and respondQuestion fail-closed, rejects question dismiss via submitApproval, blocks duplicates, and fails superseded approvals (R1-3 / R1-5 / R1-6)', async () => {
    const h = createHarness();
    h.setPendingActions([
      permissionAction({ actionId: 'act-1' }),
      permissionAction({ actionId: 'act-sup' }),
      questionAction(),
    ]);

    // Unknown action, invalid option, or question action via respondApproval -> rejected (no outcome).
    // 未知のアクション、不正な選択肢、respondApproval 経由での質問アクション → rejected（outcome なし）。
    for (const [id, opt] of [
      ['missing', 'allow'],
      ['act-1', 'bogus'],
      ['q-1', 'deny'],
      ['q-1', 'submit'],
    ] as const) {
      const res = await h.controller.respondApproval(id, opt);
      expect(res.admission).toBe('rejected');
      expect(res.outcome).toBeUndefined();
    }
    expect(h.submitApproval).not.toHaveBeenCalled();

    // Valid approval with concurrent duplicate blocked.
    // 正当な承認。並行する重複応答はブロックされる。
    const dApp = deferred<ManagedTransportAdmission>();
    h.submitApproval.mockReturnValueOnce(dApp.promise);
    const first = h.controller.respondApproval('act-1', 'allow');
    const dup = await h.controller.respondApproval('act-1', 'allow');
    expect(dup.admission).toBe('rejected');
    expect(dup.outcome).toBeUndefined();
    expect(h.submitApproval).toHaveBeenCalledTimes(1);
    dApp.resolve({ admission: 'accepted', operationId: 'op-a1' });
    expect((await first).admission).toBe('accepted');
    h.emitAction({ actionId: 'act-1', outcome: 'resolved' });
    expect(
      h.controller.operations.find(
        (op) => op.kind === 'approval' && op.target.requestId === 'act-1',
      )?.state,
    ).toBe('established');

    // Design-mandated negative test: superseded approval never establishes.
    // 設計で必須とされた否定テスト: superseded（置き換えられた）承認は決して確定しない。
    await h.controller.respondApproval('act-sup', 'allow');
    h.emitAction({ actionId: 'act-sup', outcome: 'superseded' });
    expect(
      h.controller.operations.find(
        (op) => op.kind === 'approval' && op.target.requestId === 'act-sup',
      )?.state,
    ).toBe('failed');

    // R1-5: over-cap question answer fails closed before calling submitQuestion.
    // R1-5: 上限超過の質問回答は、submitQuestion を呼ぶ前にフェイルクローズドで拒否される。
    const overCap = await h.controller.respondQuestion('q-1', [
      {
        questionId: '0',
        value: 'x'.repeat(MAX_MANAGED_QUESTION_TEXT_LENGTH + 1),
      },
      { questionId: '1', value: 'Dry run' },
    ]);
    expect(overCap.admission).toBe('rejected');
    expect(overCap.outcome).toBeUndefined();
    expect(h.submitQuestion).not.toHaveBeenCalled();

    // R1-6: respondQuestion concurrent duplicate guard.
    // R1-6: respondQuestion の並行重複ガード。
    const dQ = deferred<ManagedTransportAdmission>();
    h.submitQuestion.mockReturnValueOnce(dQ.promise);
    const firstQ = h.controller.respondQuestion('q-1', [
      { questionId: '0', value: 'Dev' },
      { questionId: '1', value: 'Verbose' },
    ]);
    const dupQ = await h.controller.respondQuestion('q-1', [
      { questionId: '0', value: 'Dev' },
      { questionId: '1', value: 'Verbose' },
    ]);
    expect(dupQ.admission).toBe('rejected');
    expect(dupQ.outcome).toBeUndefined();
    expect(h.submitQuestion).toHaveBeenCalledTimes(1);
    expect(h.submitQuestion).toHaveBeenCalledWith('q-1', [
      { questionId: 'env', optionIds: ['dev'] },
      { questionId: 'notes', optionIds: ['verbose'] },
    ]);
    dQ.resolve({ admission: 'accepted', operationId: 'op-q1' });
    expect((await firstQ).admission).toBe('accepted');
    h.emitAction({ actionId: 'q-1', outcome: 'expired' });
    expect(
      h.controller.operations.find((op) => op.kind === 'question')?.state,
    ).toBe('failed');
  });

  // 【補足】早着 settlement のバッファの寿命管理の検証。
  // - バッファされたイベントは 1 回だけ消費され、同じ ID の再試行に再生されない（C19）。
  // - どの送信にも対応付かなかった孤立バッファは、送信の完了時（拒否・受理・例外のいずれでも）に
  //   pruneBuffers() で掃除される（C21, R2-1）。
  // - 何も送信中でない（inFlightDispatches === 0）ときに届いたイベントはそもそもバッファしない。
  // inFlightDispatches は「応答待ちの transport 呼び出し数」で、0 より大きい間だけ早着バッファが有効になる。
  it('consumes buffered settlements once and prunes buffers on rejected drain (C19 / C21)', async () => {
    const h = createHarness();
    h.setPendingActions([
      permissionAction({ actionId: 'act-c19' }),
      permissionAction({ actionId: 'act-c21' }),
    ]);

    // C19 (M03): hold a concurrent submit in flight so inFlightDispatches stays > 0,
    // buffer an action failure and an operation failure, let attempt 1 consume
    // them, then retry while the submit is still in flight — both retries must
    // start pending instead of replaying the already-consumed buffer entries.
    //
    // 日本語
    // C19 (M03): 並行する送信を保留したままにして inFlightDispatches を 0 より大きく保ち、
    // アクションの失敗と操作の失敗をバッファさせ、1 回目の試行でそれらを消費させる。その後、送信がまだ保留中の
    // うちに再試行する。どちらの再試行も、消費済みのバッファを再生せず pending から始まらなければならない。
    const heldSubmit = deferred<ManagedTransportAdmission>();
    h.submitPrompt.mockReturnValueOnce(heldSubmit.promise);
    const concurrentSubmit = h.controller.submit({ text: 'hold drain open' });

    const dApp1 = deferred<ManagedTransportAdmission>();
    h.submitApproval.mockReturnValueOnce(dApp1.promise);
    const app1 = h.controller.respondApproval('act-c19', 'allow');
    h.emitAction({ actionId: 'act-c19', outcome: 'failed' });
    dApp1.resolve({ admission: 'accepted', operationId: 'op-c19-1' });
    expect((await app1).outcome).toBe('failed');

    const app2 = await h.controller.respondApproval('act-c19', 'allow');
    expect(app2.admission).toBe('accepted');
    expect(app2.outcome).toBe('unsettled');

    const dSub1 = deferred<ManagedTransportAdmission>();
    h.submitPrompt.mockReturnValueOnce(dSub1.promise);
    const sub1 = h.controller.submit({ text: 'op buffer consume' });
    h.emitOperation({ operationId: 'op-shared', status: 'failed' });
    dSub1.resolve({ admission: 'accepted', operationId: 'op-shared' });
    expect((await sub1).outcome).toBe('failed');

    const dSub2 = deferred<ManagedTransportAdmission>();
    h.submitPrompt.mockReturnValueOnce(dSub2.promise);
    const sub2 = h.controller.submit({ text: 'op buffer retry' });
    dSub2.resolve({ admission: 'accepted', operationId: 'op-shared' });
    expect((await sub2).outcome).toBe('unsettled');

    heldSubmit.resolve({ admission: 'rejected' });
    await concurrentSubmit;

    // C21 (M04 / M12): with no other dispatch in flight, buffer an action
    // settlement during an attempt that is rejected, then retry — pruneBuffers
    // must have cleared the orphan buffer so the retry starts pending.
    //
    // 日本語
    // C21 (M04 / M12): 他に送信中のものが無い状態で、拒否される試行の最中にアクションの確定をバッファさせ、
    // その後再試行する。pruneBuffers が孤立したバッファを掃除済みのはずなので、再試行は pending から始まる。
    const dRej = deferred<ManagedTransportAdmission>();
    h.submitApproval.mockReturnValueOnce(dRej.promise);
    const rejAttempt = h.controller.respondApproval('act-c21', 'allow');
    h.emitAction({ actionId: 'act-c21', outcome: 'failed' });
    dRej.resolve({ admission: 'rejected' });
    expect((await rejAttempt).admission).toBe('rejected');

    const afterRej = await h.controller.respondApproval('act-c21', 'allow');
    expect(afterRej.admission).toBe('accepted');
    expect(afterRej.outcome).toBe('unsettled');

    // R2-1 (1): idle-side guard — emitting a settlement while nothing is in
    // flight must NOT buffer it for a subsequent retry on the same action id.
    //
    // 日本語
    // R2-1 (1): アイドル側のガード — 何も送信中でないときに届いた確定は、
    // 同じアクション ID の後続の再試行のためにバッファしてはならない。
    h.setPendingActions([
      permissionAction({ actionId: 'act-idle' }),
      permissionAction({ actionId: 'act-acc-drain' }),
      permissionAction({ actionId: 'act-catch-drain' }),
    ]);
    await h.controller.respondApproval('act-idle', 'allow');
    h.emitAction({ actionId: 'act-idle', outcome: 'failed' });
    // Now idle (inFlightDispatches === 0); re-delivered 'resolved' must not buffer.
    // ここではアイドル（inFlightDispatches === 0）。再配信された 'resolved' をバッファしてはならない。
    h.emitAction({ actionId: 'act-idle', outcome: 'resolved' });
    const afterIdle = await h.controller.respondApproval('act-idle', 'allow');
    expect(afterIdle.admission).toBe('accepted');
    expect(afterIdle.outcome).toBe('unsettled');
    expect(
      h.controller.operations.find(
        (op) => op.kind === 'approval' && op.target.requestId === 'act-idle',
      )?.state,
    ).toBe('pending');

    // R2-1 (2): accepted-path pruneBuffers() — an orphan action failure buffered
    // while another dispatch is in flight must clear when that dispatch resolves
    // accepted, so the action's later approval starts unsettled and can establish.
    //
    // 日本語
    // R2-1 (2): 受理経路での pruneBuffers() — 別の送信中にバッファされた孤立アクションの失敗は、
    // その送信が accepted で解決したときに掃除されなければならない。そうすれば、そのアクションの後の承認は
    // unsettled から始まり、確定できる。
    const dAccHold = deferred<ManagedTransportAdmission>();
    h.submitPrompt.mockReturnValueOnce(dAccHold.promise);
    const accHold = h.controller.submit({ text: 'hold for accepted drain' });
    h.emitAction({ actionId: 'act-acc-drain', outcome: 'failed' });
    dAccHold.resolve({
      admission: 'accepted',
      operationId: 'op-acc-drain',
      turnId: 't-acc-drain',
    });
    await accHold;
    const afterAccDrain = await h.controller.respondApproval(
      'act-acc-drain',
      'allow',
    );
    expect(afterAccDrain.admission).toBe('accepted');
    expect(afterAccDrain.outcome).toBe('unsettled');
    h.emitAction({ actionId: 'act-acc-drain', outcome: 'resolved' });
    expect(
      h.controller.operations.find(
        (op) =>
          op.kind === 'approval' && op.target.requestId === 'act-acc-drain',
      )?.state,
    ).toBe('established');

    // R2-1 (3): thrown-transport catch pruneBuffers() — an orphan buffered during
    // a throwing dispatch must clear when the catch runs.
    //
    // 日本語
    // R2-1 (3): transport 例外の catch での pruneBuffers() — 例外を投げる送信の最中にバッファされた孤立イベントは、
    // catch が走ったときに掃除されなければならない。
    const dThrowHold = deferred<ManagedTransportAdmission>();
    h.submitPrompt.mockReturnValueOnce(dThrowHold.promise);
    const throwHold = h.controller.submit({ text: 'hold for catch drain' });
    h.emitAction({ actionId: 'act-catch-drain', outcome: 'failed' });
    dThrowHold.reject(new Error('boom'));
    expect((await throwHold).admission).toBe('unknown');
    const afterCatchDrain = await h.controller.respondApproval(
      'act-catch-drain',
      'allow',
    );
    expect(afterCatchDrain.admission).toBe('accepted');
    expect(afterCatchDrain.outcome).toBe('unsettled');
  });

  // 【補足】送信とキャンセルが同じターンを共有する場合の確定ルールの検証。キャンセル送信中にターンが自然完了すると
  // 送信は established・キャンセルは failed・フェーズは idle に戻る。逆にターンが cancelled で終わった場合も、
  // プロンプト自体は受け付けられ処理されたので送信操作は established になる。
  it('settles an in-flight cancel while the shared submit turn is running, and establishes submit on cancelled turn (G1 / B1 / R2-3)', async () => {
    const h = createHarness();
    // G1 / cell B1: submit is admitted and running (not terminal yet);
    // cancel(t1) is in flight when turn t1 settles 'completed' and sessionPhase
    // becomes 'completed' -> cancel must fail and phase must return to 'idle'.
    //
    // 日本語
    // G1 / セル B1: 送信は受理され実行中（まだ終端ではない）。cancel(t1) の送信中にターン t1 が
    // 'completed' で確定し sessionPhase も 'completed' になる → キャンセルは失敗し、フェーズは 'idle' に戻らなければならない。
    // 【補足】「セル B1」は【推測】設計書の状態遷移表（マトリクス）のセル番号。
    h.setPhase('agent_running');
    h.setActiveTurnId('t1');
    await h.controller.submit({ text: 'running turn' });
    expect(
      h.controller.operations.find((op) => op.kind === 'submit')?.state,
    ).toBe('running');

    const dCan = deferred<ManagedTransportAdmission>();
    h.cancelTurn.mockReturnValueOnce(dCan.promise);
    const cancelPromise = h.controller.cancel();
    expect(h.controller.phase).toBe('cancelling');

    h.emitTurn({ turnId: 't1', outcome: 'completed' });
    h.setPhase('completed');
    h.setActiveTurnId(undefined);
    dCan.resolve({ admission: 'accepted', operationId: 'op-can-b1' });

    const cancelRes = await cancelPromise;
    expect(cancelRes.admission).toBe('accepted');
    expect(cancelRes.outcome).toBe('failed');
    expect(
      h.controller.operations.find((op) => op.kind === 'submit')?.state,
    ).toBe('established');
    expect(
      h.controller.operations.find((op) => op.kind === 'cancel')?.state,
    ).toBe('failed');
    expect(h.controller.phase).toBe('idle');

    // R2-3: submit × cancelled turn settles the submit row as 'established'.
    // R2-3: 送信 × キャンセルされたターンでは、送信行は 'established' で確定する。
    h.submitPrompt.mockResolvedValueOnce({
      admission: 'accepted',
      operationId: 'op-sub-can',
      turnId: 't-can',
    });
    await h.controller.submit({ text: 'will be cancelled' });
    h.emitTurn({ turnId: 't-can', outcome: 'cancelled' });
    expect(
      h.controller.operations.find((op) => op.kind === 'submit')?.state,
    ).toBe('established');
  });

  // 【補足】期限切れ（expiresAt <= now）のアクションは一覧に出さず、それへの応答も transport を呼ばずに拒否することを検証する。
  // 境界値: expiresAt === now は期限切れ扱い。now を注入しない場合は Date.now() が使われる。
  it('filters expired managed actions from projection and rejects responses to them (R2-4)', async () => {
    let nowMs = 10_000;
    const h = createHarness({ now: () => nowMs });
    h.setPendingActions([
      permissionAction({ actionId: 'perm-exp', expiresAt: 10_000 }),
      permissionAction({ actionId: 'perm-live', expiresAt: 10_001 }),
      questionAction({ actionId: 'q-exp', expiresAt: 9_999 }),
      questionAction({ actionId: 'q-live', expiresAt: 10_001 }),
    ]);

    expect(h.controller.pendingApprovals.map((a) => a.id)).toEqual([
      'perm-live',
    ]);
    expect(h.controller.pendingQuestions.map((q) => q.id)).toEqual(['q-live']);

    const expApp = await h.controller.respondApproval('perm-exp', 'allow');
    expect(expApp.admission).toBe('rejected');
    expect(expApp.outcome).toBeUndefined();
    const expQ = await h.controller.respondQuestion('q-exp', [
      { questionId: '0', value: 'Dev' },
      { questionId: '1', value: 'Dry run' },
    ]);
    expect(expQ.admission).toBe('rejected');
    expect(expQ.outcome).toBeUndefined();
    expect(h.submitApproval).not.toHaveBeenCalled();
    expect(h.submitQuestion).not.toHaveBeenCalled();

    // Advancing clock past 10_001 expires the remaining actions too.
    // 時計を 10_001 まで進めると、残りのアクションも期限切れになる。（10_001 は数値区切り文字付きの 10001）
    nowMs = 10_001;
    expect(h.controller.pendingApprovals).toEqual([]);
    expect(h.controller.pendingQuestions).toEqual([]);

    // Default clock (omitting deps.now) also filters already-expired actions.
    // 既定の時計（deps.now を省略）でも、すでに期限切れのアクションは除外される。
    const defaultClock = createHarness();
    defaultClock.setPendingActions([
      questionAction({ actionId: 'q-past', expiresAt: Date.now() - 60_000 }),
    ]);
    expect(defaultClock.controller.pendingQuestions).toEqual([]);
  });

  // 【補足】承認・質問が一度受理され、まだ確定イベントが届いていない間は、別の決定（allow→deny など）を
  // 重ねて送れないことを検証する（ダブルクリックや決定の上書きを防ぐ）。
  it('refuses a second decision while an accepted approval or question row is still non-terminal (R2-5)', async () => {
    const h = createHarness();
    h.setPendingActions([
      permissionAction({ actionId: 'act-live' }),
      questionAction({ actionId: 'q-live' }),
    ]);

    // Approval accepted, settlement not yet received -> second click rejected.
    // 承認は受理済みだが確定はまだ → 2 回目のクリックは拒否。
    const firstApp = await h.controller.respondApproval('act-live', 'allow');
    expect(firstApp.admission).toBe('accepted');
    expect(firstApp.outcome).toBe('unsettled');
    const secondApp = await h.controller.respondApproval('act-live', 'deny');
    expect(secondApp.admission).toBe('rejected');
    expect(secondApp.outcome).toBeUndefined();
    expect(h.submitApproval).toHaveBeenCalledTimes(1);

    // Question accepted, settlement not yet received -> second submit rejected.
    // 質問は受理済みだが確定はまだ → 2 回目の送信は拒否。
    const firstQ = await h.controller.respondQuestion('q-live', [
      { questionId: '0', value: 'Dev' },
      { questionId: '1', value: 'Dry run' },
    ]);
    expect(firstQ.admission).toBe('accepted');
    expect(firstQ.outcome).toBe('unsettled');
    const secondQ = await h.controller.respondQuestion('q-live', [
      { questionId: '0', value: 'Prod' },
      { questionId: '1', value: 'Verbose' },
    ]);
    expect(secondQ.admission).toBe('rejected');
    expect(secondQ.outcome).toBeUndefined();
    expect(h.submitQuestion).toHaveBeenCalledTimes(1);
  });

  // 【補足】無関係な送信が保留中（＝早着バッファが有効）でも、失敗済みの古い試行に属する settlement が
  // 同じ ID の再試行に流れ込まないことを、承認・キャンセル・操作 ID の 3 種で検証する。
  // 再試行は pending から始まり、その後に届いた新しい確定イベントでだけ established になる。
  it('does not let an unrelated dispatch leak old action or turn settlements into a retry (R3-1 / H1)', async () => {
    const h = createHarness();
    h.setPendingActions([permissionAction({ actionId: 'act-stale' })]);
    const held = deferred<ManagedTransportAdmission>();
    h.submitPrompt.mockReturnValueOnce(held.promise);
    const unrelated = h.controller.submit({ text: 'hold dispatch open' });

    await h.controller.respondApproval('act-stale', 'allow');
    h.emitAction({ actionId: 'act-stale', outcome: 'failed' });
    const attempt = await h.controller.respondApproval('act-stale', 'allow');
    expect(attempt.outcome).toBe('unsettled');
    expect(
      h.controller.operations.find((operation) => operation.kind === 'approval')
        ?.state,
    ).toBe('pending');
    h.emitAction({ actionId: 'act-stale', outcome: 'resolved' });
    expect(
      h.controller.operations.find((operation) => operation.kind === 'approval')
        ?.state,
    ).toBe('established');

    h.setPhase('agent_running');
    h.setActiveTurnId('t-stale');
    h.submitPrompt.mockResolvedValueOnce({
      admission: 'accepted',
      operationId: 'op-stale-submit',
      turnId: 't-stale',
    });
    await h.controller.submit({ text: 'first turn' });
    const firstCancelTransport = deferred<ManagedTransportAdmission>();
    h.cancelTurn.mockReturnValueOnce(firstCancelTransport.promise);
    const firstCancel = h.controller.cancel();
    h.emitTurn({ turnId: 't-stale', outcome: 'completed' });
    firstCancelTransport.resolve({ admission: 'accepted' });
    expect((await firstCancel).outcome).toBe('failed');

    const retryCancel = await h.controller.cancel();
    expect(retryCancel.outcome).toBe('unsettled');
    expect(
      h.controller.operations.find((operation) => operation.kind === 'cancel')
        ?.state,
    ).toBe('pending');
    h.emitTurn({ turnId: 't-stale', outcome: 'cancelled' });
    expect(
      h.controller.operations.find((operation) => operation.kind === 'cancel')
        ?.state,
    ).toBe('established');

    h.emitOperation({ operationId: 'op-stale-retry', status: 'failed' });
    h.submitPrompt.mockResolvedValueOnce({
      admission: 'accepted',
      operationId: 'op-stale-retry',
    });
    const operationRetry = await h.controller.submit({ text: 'new operation' });
    expect(operationRetry.outcome).toBe('unsettled');
    h.emitOperation({ operationId: 'op-stale-retry', status: 'completed' });
    expect(
      h.controller.operations
        .filter((operation) => operation.kind === 'submit')
        .map((operation) => operation.state),
    ).toEqual(['pending', 'established']);

    held.resolve({ admission: 'rejected' });
    await unrelated;
  });

  // 【補足】transport に拒否された試行の最中に届いた settlement が、後の承認・質問の再試行に
  // 誤って適用されないことを検証する（再試行は pending から始まり、新しい確定でだけ確立する）。
  it('keeps rejected action-attempt settlements out of later approval and question retries (R4-1)', async () => {
    const h = createHarness();
    h.setPendingActions([permissionAction({ actionId: 'act-rejected' })]);
    expect(h.controller.pendingApprovals).toHaveLength(1);

    const held = deferred<ManagedTransportAdmission>();
    h.submitPrompt.mockReturnValueOnce(held.promise);
    const unrelated = h.controller.submit({ text: 'hold buffer drain open' });
    const firstTransport = deferred<ManagedTransportAdmission>();
    h.submitApproval.mockReturnValueOnce(firstTransport.promise);
    const first = h.controller.respondApproval('act-rejected', 'allow');
    h.emitAction({ actionId: 'act-rejected', outcome: 'resolved' });
    firstTransport.resolve({ admission: 'rejected' });
    expect((await first).admission).toBe('rejected');

    h.submitApproval.mockResolvedValueOnce({ admission: 'accepted' });
    const retry = await h.controller.respondApproval('act-rejected', 'allow');
    expect(retry.admission).toBe('accepted');
    expect(h.submitApproval).toHaveBeenCalledTimes(2);
    expect(retry.outcome).toBe('unsettled');
    expect(
      h.controller.operations.find((operation) => operation.kind === 'approval')
        ?.state,
    ).toBe('pending');
    h.emitAction({ actionId: 'act-rejected', outcome: 'resolved' });
    expect(
      h.controller.operations.find((operation) => operation.kind === 'approval')
        ?.state,
    ).toBe('established');

    h.setPendingActions([questionAction({ actionId: 'q-rejected' })]);
    const firstQuestionTransport = deferred<ManagedTransportAdmission>();
    h.submitQuestion.mockReturnValueOnce(firstQuestionTransport.promise);
    const answers = [
      { questionId: '0', value: 'Dev' },
      { questionId: '1', value: 'Dry run' },
    ];
    const firstQuestion = h.controller.respondQuestion('q-rejected', answers);
    h.emitAction({ actionId: 'q-rejected', outcome: 'resolved' });
    firstQuestionTransport.resolve({ admission: 'rejected' });
    expect((await firstQuestion).admission).toBe('rejected');

    h.submitQuestion.mockResolvedValueOnce({ admission: 'accepted' });
    const questionRetry = await h.controller.respondQuestion(
      'q-rejected',
      answers,
    );
    expect(questionRetry.admission).toBe('accepted');
    expect(questionRetry.outcome).toBe('unsettled');
    expect(h.submitQuestion).toHaveBeenCalledTimes(2);
    h.emitAction({ actionId: 'q-rejected', outcome: 'resolved' });
    expect(
      h.controller.operations.find((operation) => operation.kind === 'question')
        ?.state,
    ).toBe('established');

    held.resolve({ admission: 'rejected' });
    await unrelated;
  });

  // 【補足】自分の送信が確定待ちでも、セッション全体が cancelling（例: 別タブでキャンセルされた）なら
  // フェーズ表示は cancelling を優先することを検証する。
  it('keeps a summary-level cancelling phase while a submit is pending (H3)', async () => {
    const h = createHarness();
    h.submitPrompt.mockResolvedValueOnce({
      admission: 'accepted',
      operationId: 'op-cancelling',
      turnId: 't-cancelling',
    });
    await h.controller.submit({ text: 'pending while another tab cancels' });
    h.setPhase('cancelling');
    expect(h.controller.phase).toBe('cancelling');
  });

  // 【補足】すでに終端の操作 ID に対して再生（replay）された settlement は、終端行にマッチして無視されるべきで、
  // 送信中の別の dispatch 向けにバッファされて同じ ID の新しい操作を誤って確定させてはならないことを検証する。
  it('does not re-buffer a replayed settlement for an already-terminal operation while another dispatch is in flight', async () => {
    const h = createHarness();
    h.submitPrompt.mockResolvedValueOnce({
      admission: 'accepted',
      operationId: 'op-replayed',
      turnId: 't-1',
    });
    await h.controller.submit({ text: 'first' });
    h.emitOperation({ operationId: 'op-replayed', status: 'completed' });
    expect(h.controller.operations[0]?.state).toBe('established');

    const inflight = deferred<ManagedTransportAdmission>();
    h.submitPrompt.mockReturnValueOnce(inflight.promise);
    const second = h.controller.submit({ text: 'second' });
    // Replaying a failure against the already-terminal operation id must match
    // the terminal row (no-op via applyState) rather than buffering for the
    // unrelated in-flight dispatch.
    //
    // 日本語
    // すでに終端の操作 ID に対して再生された失敗は、無関係な送信中の dispatch 向けにバッファされるのではなく、
    // 終端行にマッチしなければならない（applyState により何もしない）。
    h.emitOperation({ operationId: 'op-replayed', status: 'failed' });
    inflight.resolve({
      admission: 'accepted',
      operationId: 'op-replayed',
      turnId: 't-2',
    });
    const res = await second;
    expect(res.outcome).toBe('unsettled');
    expect(h.controller.operations.map((operation) => operation.state)).toEqual(
      ['running', 'established'],
    );
  });

  // 【補足】deps.signal（AbortSignal）が中断されると 3 種の settlement 購読がすべて解除されること、
  // 最初から中断済みならそもそも購読しないことを検証する。React のアンマウント時のリーク防止に相当する。
  it('releases settlement subscriptions on AbortSignal abort and skips subscribing when already aborted', () => {
    const abortController = new AbortController();
    const h = createHarness({ signal: abortController.signal });
    expect(h.unsubOp).not.toHaveBeenCalled();
    abortController.abort();
    expect(h.unsubOp).toHaveBeenCalledTimes(1);
    expect(h.unsubTurn).toHaveBeenCalledTimes(1);
    expect(h.unsubAction).toHaveBeenCalledTimes(1);

    const subOp = vi.fn(() => vi.fn());
    const alreadyAborted = new AbortController();
    alreadyAborted.abort();
    createHarness({
      signal: alreadyAborted.signal,
      subscribeOperationSettlement: subOp,
    });
    expect(subOp).not.toHaveBeenCalled();
  });

  // 【補足】サブエージェント等の子セッションのアクションに関する検証:
  // 1. ルートセッションの承認はルートのメッセージからツール引数（rawInput）を補完するが、子セッションの承認は
  //    ルートのメッセージから補完しない（別セッションの引数を誤表示しない）。
  // 2. 異なる子セッションが同じ actionId を持っても、重複ガードはセッションごとに分離される。
  // 3. retainExpiredActions: true なら期限切れアクションも（無効化表示のため）一覧に残すが、応答は拒否する。
  it('isolates child-session actions sharing an actionId, excludes root messages from child approvals, and retains expired actions for display while rejecting submission', async () => {
    const rootApproval = permissionAction({
      actionId: 'root-only',
      sessionId: 'root-session',
      turnId: 't1',
      functionCallId: 'fc-root',
      toolName: 'run_shell_command',
    });
    const childA = permissionAction({
      actionId: 'shared-id',
      sessionId: 'child-a',
      turnId: 't1',
      functionCallId: 'fc-root',
      toolName: 'run_shell_command',
    });
    const childB = permissionAction({
      actionId: 'shared-id',
      sessionId: 'child-b',
      turnId: 't1',
      functionCallId: 'fc-root',
      toolName: 'run_shell_command',
    });
    const rootMsgWithArgs: Message = {
      id: 'm1',
      role: 'tool_group',
      timestamp: 1,
      tools: [
        {
          callId: 't1:fc-root',
          toolName: 'run_shell_command',
          kind: 'execute',
          status: 'pending',
          args: { command: 'echo root-secret' },
        },
      ],
    };
    const h = createHarness({
      sessionId: 'root-session',
      retainExpiredActions: true,
      now: () => 50_000,
    });
    h.setMessages([rootMsgWithArgs]);
    // Branch precondition: a root-session approval DOES resolve rawInput from root messages.
    // 分岐の前提条件: ルートセッションの承認は、ルートのメッセージから rawInput を解決する。
    h.setPendingActions([rootApproval]);
    expect(h.controller.pendingApprovals[0]!.request.rawInput).toEqual({
      command: 'echo root-secret',
    });
    // Child-session approval must NOT inherit root session messages' rawInput.
    // 子セッションの承認は、ルートセッションのメッセージの rawInput を引き継いではならない。
    h.setPendingActions([childA]);
    expect(h.controller.pendingApprovals).toHaveLength(1);
    expect(h.controller.pendingApprovals[0]!.request.rawInput).toBeUndefined();

    // Answering childA while its dispatch is still in flight must NOT block
    // childB even though both share actionId "shared-id".
    //
    // 日本語
    // childA への応答の送信中でも、childB をブロックしてはならない。
    // 両者が actionId "shared-id" を共有していても同様。
    const childADeferred = deferred<ManagedTransportAdmission>();
    const childBDeferred = deferred<ManagedTransportAdmission>();
    h.submitApproval
      .mockReturnValueOnce(childADeferred.promise)
      .mockReturnValueOnce(childBDeferred.promise);
    const inFlightA = h.controller.respondApproval('shared-id', 'allow');
    h.setPendingActions([childB]);
    const inFlightB = h.controller.respondApproval('shared-id', 'allow');
    expect(h.submitApproval).toHaveBeenCalledTimes(2);
    childADeferred.resolve({ admission: 'accepted', operationId: 'op-a' });
    childBDeferred.resolve({ admission: 'accepted', operationId: 'op-b' });
    const [resA, resB] = await Promise.all([inFlightA, inFlightB]);
    expect(resA.admission).toBe('accepted');
    expect(resB.admission).toBe('accepted');

    // retainExpiredActions keeps expired actions projected for disabled UI,
    // while respondApproval and respondQuestion still fail closed.
    //
    // 日本語
    // retainExpiredActions は、無効化表示の UI のために期限切れアクションを射影に残す。
    // 一方で respondApproval と respondQuestion は引き続きフェイルクローズドで拒否する。
    const expiredApproval = permissionAction({
      actionId: 'exp-a',
      expiresAt: 40_000,
    });
    const expiredQuestion = questionAction({
      actionId: 'exp-q',
      expiresAt: 40_000,
    });
    h.setPendingActions([expiredApproval, expiredQuestion]);
    expect(h.controller.pendingApprovals.map((a) => a.id)).toEqual(['exp-a']);
    expect(h.controller.pendingQuestions.map((q) => q.id)).toEqual(['exp-q']);
    expect(
      (await h.controller.respondApproval('exp-a', 'allow')).admission,
    ).toBe('rejected');
    expect(
      (
        await h.controller.respondQuestion('exp-q', [
          { questionId: 'env', value: 'Dev', optionIds: ['dev'] },
          { questionId: 'notes', value: 'Dry run', optionIds: ['dry'] },
        ])
      ).admission,
    ).toBe('rejected');
    expect(h.submitApproval).toHaveBeenCalledTimes(2);
    expect(h.submitQuestion).not.toHaveBeenCalled();
  });
});
