// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed 用チャットコントローラー（chat-controller.ts の
// createManagedChatController）を、モックではない本物の共通チャット UI（chat-core/ChatSurface）に
// 接続して動かす結合テスト（local integration test）。
// - DaemonSessionProvider（daemon 用の React Context）が無い状態でも、トランスクリプト表示と
//   質問オーバーレイ（ask_user_question ツールの回答 UI）が動くことを確認する。
// - 回答 UI で選んだ選択肢 ID・入力テキストが、そのまま Managed の submitQuestion に渡る（ワイヤー形式の一致）ことを検証する。
// - 本番では use-managed-chat-controller.ts が createManagedChatController を呼んで ChatSurface に渡す。
// - 先頭の `@vitest-environment jsdom` 指定により、このファイルはブラウザ相当の DOM 環境（jsdom）で実行される。
import { afterEach, expect, it, vi } from 'vitest';
import { act, useState } from 'react';
import { I18nProvider } from '../../i18n';
import { regionsToCapabilities } from '../../chat-core/capabilities';
import { ChatSurface } from '../../chat-core/ChatSurface';
import { cleanupReact, flushReact, mountReact } from '../../test/reactHarness';
import { createManagedChatController } from './chat-controller';
import type {
  ManagedAgentPendingAction,
  ManagedAgentQuestionAnswer,
} from './managed-agent-provider';

// 【補足】各テスト後にマウントした React ルートをすべてアンマウントし、DOM から取り除く（テスト間の干渉防止）。
afterEach(cleanupReact);

// 【補足】テスト 1: 本物の ChatSurface 経由で、
// 1. DaemonSessionProvider 無しでもライブ表示のメッセージ一覧が描画されること、
// 2. Managed の質問には「無視（Ignore）」相当のワイヤー形式が無いので Ignore ボタンが出ないこと、
// 3. 親コンポーネントが再描画されても（expiresAt が更新されても）回答の下書き（選択状態・入力テキスト）が保持されること、
// 4. 送信時に Managed のオプション ID とテキストが正確に submitQuestion へ渡り、操作が pending として追跡されること
// を検証する。

it('renders real messages without DaemonSessionProvider and submits exact managed option ids and text through the real surface', async () => {
  // 【補足】submitQuestion のモック: 渡された回答を submitted に記録し、サーバーが受理（accepted）したことにする。
  // `'accepted' as const` はリテラル型として固定するための指定（string に広がらないようにする）。
  let submitted: readonly ManagedAgentQuestionAnswer[] | undefined;
  const submitQuestion = vi.fn(
    async (_id: string, answers: readonly ManagedAgentQuestionAnswer[]) => {
      submitted = answers;
      return { admission: 'accepted' as const };
    },
  );
  const onError = vi.fn();
  // 【補足】サーバーから届いた「保留中のアクション」（ここでは質問）のフィクスチャ。
  // 単一選択＋自由入力可の質問 env と、複数選択＋自由入力可の質問 notes の 2 問構成。
  const pendingAction: ManagedAgentPendingAction = {
    actionId: 'question-real-surface',
    sessionId: 'managed-live-fixture',
    turnId: 'turn-1',
    functionCallId: 'call-1',
    toolName: 'ask_user_question',
    kind: 'question',
    inputRevision: 1,
    policyRevision: 'policy-1',
    expiresAt: Date.now() + 60_000,
    questions: [
      {
        id: 'env',
        prompt: 'Target environment?',
        required: true,
        multiple: false,
        allowText: true,
        options: [
          { id: 'dev', label: 'Dev' },
          { id: 'prod', label: 'Prod' },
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
  };
  // 【補足】テスト対象のコントローラー。質問以外の送信系（submitPrompt など）は使わないので rejected を返すモック。
  // capabilities は regionsToCapabilities([]) で全領域 OFF。
  const controller = createManagedChatController({
    sessionId: 'managed-live-fixture',
    storageKey: 'managed-live-fixture',
    sessionPhase: 'created',
    messages: [
      {
        id: 'msg-1',
        role: 'assistant',
        content: 'Real Managed transcript line',
        timestamp: 1,
      },
    ],
    transcriptState: 'ready',
    pendingActions: [pendingAction],
    statusFacts: { queueLength: 0, goalActive: false },
    capabilities: regionsToCapabilities([]),
    submitPrompt: vi.fn(async () => ({ admission: 'rejected' as const })),
    cancelTurn: vi.fn(async () => ({ admission: 'rejected' as const })),
    submitApproval: vi.fn(async () => ({ admission: 'rejected' as const })),
    submitQuestion,
  });
  // 【補足】親コンポーネント Host の描画回数と、外から再描画を起こす関数。
  // `let x!: T` は「後で必ず代入される」と TypeScript に伝える明確な代入アサーション（definite assignment）。
  let parentRenders = 0;
  let rerenderParent!: () => void;
  function Host() {
    parentRenders += 1;
    const [, setGeneration] = useState(0);
    rerenderParent = () => setGeneration((generation) => generation + 1);
    return (
      <I18nProvider language="en">
        <ChatSurface controller={controller} onError={onError} />
      </I18nProvider>
    );
  }
  const container = mountReact(<Host />);
  // Real TranscriptViewport renders live MessageList with no DaemonSessionProvider.
  // 本物の TranscriptViewport が、DaemonSessionProvider 無しでもライブの MessageList を描画する。
  expect(
    container.querySelector('[data-history-viewport="live"]'),
  ).not.toBeNull();
  expect(
    container.querySelector('[data-web-shell-message-list]'),
  ).not.toBeNull();
  const question = container.querySelector('[data-testid="question-overlay"]');
  expect(question).not.toBeNull();
  // Managed questions carry no dismiss wire variant, so no dead Ignore button.
  // Managed の質問には「却下（dismiss）」のワイヤー形式が無いので、押しても意味のない Ignore ボタンは出さない。
  expect(
    Array.from(question!.querySelectorAll('button')).find(
      (button) => button.textContent === 'Ignore',
    ),
  ).toBeUndefined();
  // 【補足】ボタン列の末尾から 2 番目（at(-2)）は「次へ（next）」ボタン（末尾は送信ボタン）。
  // これで 2 問目（notes・複数選択）へ進む。1 問目 env は必須の単一選択なので先頭の dev が事前選択されたまま
  // 送信される（【推測】下の送信結果 env=dev からの推定。テスト 2 の「任意の質問は事前選択されない」と対になる）。
  // `!` は非 null アサーション（null でないと TypeScript に伝える）。
  const next = Array.from(question!.querySelectorAll('button')).at(-2)!;
  act(() => next.click());
  const options = question!.querySelectorAll<HTMLButtonElement>(
    '[data-web-shell-ask-option]',
  );
  // 【補足】2 問目の選択肢 dry（options[0]、複数選択なので aria-pressed で状態を表す）を選ぶ →
  // 親を再描画しても選択状態が残ることを確認する。
  act(() => options[0]!.click());
  expect(options[0]!.getAttribute('aria-pressed')).toBe('true');
  const previousRenderCount = parentRenders;
  act(() => rerenderParent());
  expect(parentRenders).toBeGreaterThan(previousRenderCount);
  expect(options[0]!.getAttribute('aria-pressed')).toBe('true');
  // 【補足】options[2] は 2 問目の自由入力（Other）トリガー（dry・verbose の後ろ）。押すと textarea が現れ、
  // そこへ複数行テキストを入力する。React は value の setter を差し替えて変更を追跡するため、
  // プロトタイプ側の本来の setter を直接呼び、input イベントを発火して React の onChange を確実に動かしている。
  act(() => options[2]!.click());
  const input = question!.querySelector<HTMLTextAreaElement>('textarea')!;
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'value',
    )?.set?.call(input, 'Verbose\nline 2');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  // 【補足】保留アクションの有効期限を延長して親を再描画する。アクションの内容が更新されても
  // 同じ質問であれば下書き（選択・入力）がリセットされないことを確認する。
  act(() => {
    pendingAction.expiresAt += 60_000;
    rerenderParent();
  });
  expect(parentRenders).toBeGreaterThan(previousRenderCount);
  expect(options[0]!.getAttribute('aria-pressed')).toBe('true');
  expect(input.value).toBe('Verbose\nline 2');
  const submit = question!.querySelector<HTMLButtonElement>(
    '[aria-keyshortcuts="Control+Enter Meta+Enter"]',
  )!;
  expect(submit.disabled).toBe(false);
  // 【補足】送信ボタン（Ctrl/Cmd+Enter のショートカットを持つボタン）を押し、非同期処理を flushReact で消化する。
  // submitQuestion は 1 回だけ呼ばれ、コントローラー上の質問操作は pending（サーバーの確定待ち）のまま。
  act(() => submit.click());
  await flushReact();
  expect(submitQuestion).toHaveBeenCalledTimes(1);
  expect(
    controller.operations.find((operation) => operation.kind === 'question')
      ?.state,
  ).toBe('pending');
  // 【補足】回答はラベル（Dev）ではなくオプション ID（dev）で送られ、テキストは改行を含めてそのまま送られる。
  expect(submitted).toEqual([
    { questionId: 'env', optionIds: ['dev'] },
    { questionId: 'notes', optionIds: ['dry'], text: 'Verbose\nline 2' },
  ]);
  expect(onError).not.toHaveBeenCalled();
});

// 【補足】テスト 2: 質問の形のバリエーションを本物の ChatSurface 経由で検証する。
// - allowText: false の質問は選択肢ボタンだけで自由入力行が無い（ラベルが重複していても ID で区別される）。
// - required: false（任意）の質問は事前選択されず、触らずに飛ばせる。飛ばした質問は送信内容に含まれない。
// - 選択肢が空（テキストのみ）の質問は自由入力トリガーが 1 つだけで、入力上限 maxLength は 8192。
it('handles optional, allowText: false, and text-only managed questions end-to-end through real ChatSurface', async () => {
  let submitted: readonly ManagedAgentQuestionAnswer[] | undefined;
  const submitQuestion = vi.fn(
    async (_id: string, answers: readonly ManagedAgentQuestionAnswer[]) => {
      submitted = answers;
      return { admission: 'accepted' as const };
    },
  );
  const onError = vi.fn();
  const pendingAction: ManagedAgentPendingAction = {
    actionId: 'question-managed-parity',
    sessionId: 'managed-parity',
    turnId: 'turn-1',
    functionCallId: 'call-1',
    toolName: 'ask_user_question',
    kind: 'question',
    inputRevision: 1,
    policyRevision: 'policy-1',
    expiresAt: Date.now() + 60_000,
    questions: [
      {
        id: 'strict',
        prompt: 'Strict duplicate labels?',
        required: true,
        multiple: false,
        allowText: false,
        options: [
          { id: 'opt-1', label: 'Dry run' },
          { id: 'opt-2', label: 'Dry run' },
        ],
      },
      {
        id: 'optional',
        prompt: 'Optional preference?',
        required: false,
        multiple: false,
        allowText: true,
        options: [{ id: 'fast', label: 'Fast' }],
      },
      {
        id: 'note',
        prompt: 'Required note?',
        required: true,
        multiple: false,
        allowText: true,
        options: [],
      },
    ],
  };
  const controller = createManagedChatController({
    sessionId: 'managed-parity',
    storageKey: 'managed-parity',
    sessionPhase: 'created',
    messages: [],
    transcriptState: 'ready',
    pendingActions: [pendingAction],
    statusFacts: { queueLength: 0, goalActive: false },
    capabilities: regionsToCapabilities([]),
    submitPrompt: vi.fn(async () => ({ admission: 'rejected' as const })),
    cancelTurn: vi.fn(async () => ({ admission: 'rejected' as const })),
    submitApproval: vi.fn(async () => ({ admission: 'rejected' as const })),
    submitQuestion,
  });
  const container = mountReact(
    <I18nProvider language="en">
      <ChatSurface controller={controller} onError={onError} />
    </I18nProvider>,
  );
  const question = container.querySelector('[data-testid="question-overlay"]')!;
  // Q1: allowText: false -> exactly 2 option buttons, no custom row.
  // Q1: allowText: false → 選択肢ボタンはちょうど 2 つで、自由入力（custom）行は無い。
  const q1Options = question.querySelectorAll<HTMLButtonElement>(
    '[data-web-shell-ask-option]',
  );
  expect(q1Options).toHaveLength(2);
  act(() => q1Options[1]!.click());

  const nextButton = () =>
    Array.from(question.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent === 'next',
    )!;
  // Q2: optional -> NOT pre-selected, skip it untouched.
  // Q2: 任意の質問 → 事前選択されていないので、触らずに飛ばす。
  act(() => nextButton().click());
  const q2Options = question.querySelectorAll<HTMLButtonElement>(
    '[data-web-shell-ask-option]',
  );
  expect(q2Options[0]!.getAttribute('aria-checked')).toBe('false');

  // Q3: text-only -> single custom trigger, maxLength=8192.
  // Q3: テキストのみ → 自由入力のトリガーが 1 つだけで、maxLength=8192。
  act(() => nextButton().click());
  const q3Options = question.querySelectorAll<HTMLButtonElement>(
    '[data-web-shell-ask-option]',
  );
  expect(q3Options).toHaveLength(1);
  act(() => q3Options[0]!.click());
  const input = question.querySelector<HTMLTextAreaElement>('textarea')!;
  expect(input.maxLength).toBe(8192);
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'value',
    )?.set?.call(input, 'Required explanation');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const submit = question.querySelector<HTMLButtonElement>(
    '[aria-keyshortcuts="Control+Enter Meta+Enter"]',
  )!;
  expect(submit.disabled).toBe(false);
  act(() => submit.click());
  await flushReact();
  expect(submitQuestion).toHaveBeenCalledTimes(1);
  // 【補足】同じラベル「Dry run」でも 2 つ目を選んだので opt-2 が送られる。任意の Q2 は回答に含まれない。
  // テキストのみの Q3 は optionIds を持たず text だけになる。
  expect(submitted).toEqual([
    { questionId: 'strict', optionIds: ['opt-2'] },
    { questionId: 'note', text: 'Required explanation' },
  ]);
  expect(onError).not.toHaveBeenCalled();
});

// 【補足】テスト 3: sessionViewportEnabled（daemon 用のセッションビューポート表示の有効化フラグ）を
// 指定しても、DaemonSessionProvider の外（Managed 単独利用）ではライブのトランスクリプト表示に
// 縮退（フォールバック）することを検証する。無いと Managed 画面でビューポートが描画できず空になる恐れがある。
// 縮退処理は ../TranscriptViewport.tsx にある。
it('degrades to the live transcript even when sessionViewportEnabled is set outside DaemonSessionProvider', () => {
  const controller = createManagedChatController({
    sessionId: 'managed-standalone-opt-in',
    storageKey: 'managed-standalone-opt-in',
    sessionPhase: 'created',
    messages: [
      {
        id: 'msg-standalone',
        role: 'assistant',
        content: 'Standalone transcript line',
        timestamp: 1,
      },
    ],
    transcriptState: 'ready',
    pendingActions: [],
    statusFacts: { queueLength: 0, goalActive: false },
    capabilities: regionsToCapabilities([]),
    submitPrompt: vi.fn(async () => ({ admission: 'rejected' as const })),
    cancelTurn: vi.fn(async () => ({ admission: 'rejected' as const })),
    submitApproval: vi.fn(async () => ({ admission: 'rejected' as const })),
    submitQuestion: vi.fn(async () => ({ admission: 'rejected' as const })),
  });
  const container = mountReact(
    <I18nProvider language="en">
      <ChatSurface controller={controller} sessionViewportEnabled />
    </I18nProvider>,
  );
  expect(
    container.querySelector('[data-history-viewport="live"]'),
  ).not.toBeNull();
  expect(
    container.querySelector('[data-web-shell-message-list]'),
  ).not.toBeNull();
});
