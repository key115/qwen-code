// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// chat-core/ChatSurface.tsx（チャット画面の中核コンポーネント。会話ログ・承認カード・質問カード・入力欄を
// 1 つの SessionChatController に結び付けて描画する）のテスト。
// 子コンポーネント（TranscriptViewport / ToolApproval / AskUserQuestion / ChatEditor）はモックに置き換え、
// ChatSurface が「どの props を渡したか」を captured に記録して検証する（描画結果ではなく配線を確認する方針）。
// 主な観点:
// - controller の状態（messages, phase, pendingApprovals/Questions, 履歴ページング）が正しく子へ渡ること
// - 送信・停止・承認・質問回答の結果（admission: accepted / rejected / unknown）に応じた下書きの扱いとエラー報告
// - 二重送信防止のラッチ（in-flight latch）と「受理不明」時の送信ロック（admission lock）
// - セッション切り替え時に、前のセッションの状態やエラーが新しいセッションへ漏れないこと
// 【補足】admission（受理）とは、daemon が送信や操作を受け付けたかの結果。unknown は「届いたか不明」で、
// 再送すると同じターンが二重に実行されうるため特別に扱う。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  forwardRef,
  startTransition,
  Suspense,
  useImperativeHandle,
  useState,
} from 'react';
import type {
  Message,
  PermissionRequest,
  TodoItem,
} from '../adapters/types.js';
import type { MessageListHandle } from '../components/MessageList.js';
import type { QuestionAnswer, SessionChatController } from './contract.js';
import { regionsToCapabilities } from './capabilities.js';

// 【補足】モックされた子コンポーネントが受け取った props を記録する入れ物。vi.hoisted で vi.mock より先に作る
// （vi.mock はファイル先頭へ巻き上げられるため、通常の const はまだ使えない）。
// transcriptScrollToBottom は TranscriptViewport の ref 経由で公開されるメソッドの偽物。
const captured = vi.hoisted(() => ({
  transcript: undefined as Record<string, unknown> | undefined,
  transcriptScrollToBottom: vi.fn(),
  approval: undefined as Record<string, unknown> | undefined,
  question: undefined as Record<string, unknown> | undefined,
  editor: undefined as Record<string, unknown> | undefined,
}));

// 【補足】以下の vi.mock で子コンポーネントを、props を captured に保存して目印の div だけ返す偽物に差し替える。
// TranscriptViewport は ref（scrollToBottom）を受けるので forwardRef + useImperativeHandle で再現している。
// i18n はキーに 'localized:' を付けて返すだけにし、「翻訳済み文字列を使っているか」を判別できるようにする。
vi.mock('../components/TranscriptViewport.js', () => ({
  TranscriptViewport: forwardRef(function MockTranscriptViewport(
    props: Record<string, unknown>,
    ref,
  ) {
    captured.transcript = props;
    useImperativeHandle(ref, () => ({
      scrollToBottom: captured.transcriptScrollToBottom,
    }));
    return <div data-testid="transcript-viewport" />;
  }),
}));
vi.mock('../components/messages/ToolApproval.js', () => ({
  ToolApproval: (props: Record<string, unknown>) => {
    captured.approval = props;
    return <div data-testid="tool-approval" />;
  },
}));
vi.mock('../components/messages/AskUserQuestion.js', () => ({
  AskUserQuestion: (props: Record<string, unknown>) => {
    captured.question = props;
    return <div data-testid="ask-user-question" />;
  },
}));
vi.mock('../components/ChatEditor.js', () => ({
  ChatEditor: (props: Record<string, unknown>) => {
    captured.editor = props;
    return <div data-testid="chat-editor" />;
  },
}));
vi.mock('../i18n.js', () => ({
  useI18n: () => ({ t: (key: string) => `localized:${key}` }),
}));

import { ChatSurface } from './ChatSurface.js';
import {
  cleanupReact,
  mountReact,
  rerenderReact,
} from '../test/reactHarness.js';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】テスト用の権限要求（承認カード／質問カードの元データ）。'submit'（許可）と 'cancel'（拒否）の 2 択を持つ。
function permissionRequest(id: string): PermissionRequest {
  return {
    id,
    content: [],
    options: [
      { id: 'submit', label: 'Submit', kind: 'allow_once' },
      { id: 'cancel', label: 'Cancel', kind: 'reject_once' },
    ],
    rawInput: {},
  } as PermissionRequest;
}

// 【補足】SessionChatController の偽物を作る。既定では全操作が 'accepted' を返す「正常系」で、
// overrides で個別のフィールドや操作だけ差し替える。Partial<T> は「T の全プロパティを省略可能にした型」。
// controller は ChatSurface と daemon/セッション層をつなぐ契約（chat-core/contract.ts）で、
// submit / cancel / respondApproval / respondQuestion が admission（受理結果）を返す。
function fakeController(
  overrides: Partial<SessionChatController> = {},
): SessionChatController {
  return {
    kind: 'daemon',
    sessionId: 's1',
    storageKey: 'draft:s1',
    operations: [],
    messages: [],
    transcriptState: 'ready',
    phase: 'idle',
    submit: vi.fn(async () => ({
      admission: 'accepted',
      target: { sessionId: 's1' },
    })),
    cancel: vi.fn(async () => ({
      admission: 'accepted',
      target: { sessionId: 's1' },
    })),
    pendingApprovals: [],
    pendingQuestions: [],
    respondApproval: vi.fn(async () => ({
      admission: 'accepted',
      target: { sessionId: 's1' },
    })),
    respondQuestion: vi.fn(async () => ({
      admission: 'accepted',
      target: { sessionId: 's1' },
    })),
    statusFacts: { queueLength: 0, goalActive: false },
    capabilities: regionsToCapabilities([]),
    ...overrides,
  } as SessionChatController;
}

// 【補足】モックが捕まえた props の関数を呼ぶときに使う型（captured は Record<string, unknown> なのでキャストが必要）。
// SubmitHandler の commitAccepted は「送信が受理されたら下書きを消す」コールバック。
type SubmitHandler = (
  text: string,
  images?: unknown,
  files?: unknown,
  commitAccepted?: () => void,
  metadata?: unknown,
) => boolean | undefined;
type QuestionConfirm = (
  id: string,
  optionId: string,
  answers?: Record<string, string>,
  structuredAnswers?: readonly QuestionAnswer[],
) => Promise<boolean>;
type ApprovalConfirm = (id: string, optionId: string) => Promise<void>;

beforeEach(() => {
  captured.transcript = undefined;
  captured.approval = undefined;
  captured.question = undefined;
  captured.editor = undefined;
});

afterEach(() => {
  cleanupReact();
});

// 【補足】ChatSurface の振る舞いをまとめて検証する。
describe('ChatSurface', () => {
  // 【補足】controller の messages と sessionId が会話ログ（TranscriptViewport）へそのまま渡ることを検証。
  it('renders the transcript from the controller messages and session', () => {
    const messages = [{ id: 'm1' }] as unknown as Message[];
    const controller = fakeController({ messages });
    mountReact(<ChatSurface controller={controller} />);
    expect(captured.transcript?.messages).toEqual(messages);
    expect(captured.transcript?.sessionKey).toBe('s1');
    expect(captured.transcript?.pendingApproval).toBeNull();
    expect(captured.transcript?.loadingTranscript).toBe(false);
  });

  // 【補足】会話ログの読み込みがエラーのときは、会話ログの代わりにホストが渡したエラー表示を出すことを検証。
  it('renders the transcript-error slot instead of the transcript when unavailable', () => {
    const controller = fakeController({ transcriptState: 'error' });
    const container = mountReact(
      <ChatSurface
        controller={controller}
        transcriptError={<div role="alert">gone</div>}
      />,
    );
    expect(captured.transcript).toBeUndefined();
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
  });

  // 【補足】承認待ちのうち superseded（別の要求に置き換えられた）ものは飛ばし、最初の pending を承認カードに出すことを検証。
  it('passes the first pending approval request, skipping superseded ones', () => {
    const superseded = {
      id: 'a0',
      status: 'superseded',
      request: permissionRequest('a0'),
    } as const;
    const pending = {
      id: 'a1',
      status: 'pending',
      request: permissionRequest('a1'),
    } as const;
    const controller = fakeController({
      pendingApprovals: [superseded, pending],
    });
    mountReact(<ChatSurface controller={controller} />);
    expect(captured.approval?.request).toBe(pending.request);
    expect(captured.transcript?.pendingApproval).toBe(pending.request);
  });

  // 【補足】承認カードでの選択が controller.respondApproval に渡ることを検証。
  it('routes ToolApproval confirmation to respondApproval', async () => {
    const request = permissionRequest('a1');
    const controller = fakeController({
      pendingApprovals: [{ id: 'a1', status: 'pending', request }],
    });
    mountReact(<ChatSurface controller={controller} />);
    const onConfirm = captured.approval?.onConfirm as ApprovalConfirm;
    await onConfirm('a1', 'submit');
    expect(controller.respondApproval).toHaveBeenCalledWith('a1', 'submit');
  });

  // 【補足】承認の送信が受理されなかったとき、onConfirm が reject（例外）になり、翻訳済みメッセージで onError に報告されることを検証。
  it('rejects the approval confirmation when the admission is not accepted', async () => {
    const request = permissionRequest('a1');
    const onError = vi.fn();
    const controller = fakeController({
      pendingApprovals: [{ id: 'a1', status: 'pending', request }],
      respondApproval: vi.fn(async () => ({
        admission: 'rejected',
        target: { sessionId: 's1' },
      })),
    });
    mountReact(<ChatSurface controller={controller} onError={onError} />);
    const onConfirm = captured.approval?.onConfirm as ApprovalConfirm;
    // ToolApproval re-arms only through rejection, so a non-accepted admission
    // must reject rather than resolve into a latched, inert card.
    // ToolApproval は reject によってのみ再操作可能な状態に戻る。よって受理されなかった場合は、
    // resolve して「押せないまま固まったカード」にするのではなく reject しなければならない。
    await expect(onConfirm('a1', 'submit')).rejects.toThrow();
    expect(onError).toHaveBeenCalled();
    // The host sink displays error.message, so the localized copy must be the
    // Error's own message, not an English literal.
    // ホスト側のエラー表示は error.message を表示するので、翻訳済みの文言が Error 自身の message で
    // なければならない（英語の固定文字列ではいけない）。
    expect((onError.mock.calls[0][0] as Error).message).toBe(
      'localized:chat.approvalNotAccepted',
    );
  });

  // 【補足】質問カードの回答（{ '0': 'Alice' } 形式）を { questionId, value } の配列に正規化して respondQuestion に渡し、
  // 受理されたかを true/false で返すことを検証。
  it('normalizes question answers and reports admission as the confirm boolean', async () => {
    const request = permissionRequest('q1');
    const controller = fakeController({
      pendingQuestions: [{ id: 'q1', request }],
    });
    mountReact(<ChatSurface controller={controller} />);
    const onConfirm = captured.question?.onConfirm as QuestionConfirm;
    const accepted = await onConfirm('q1', 'submit', { '0': 'Alice' });
    expect(controller.respondQuestion).toHaveBeenCalledWith('q1', [
      { questionId: '0', value: 'Alice' },
    ]);
    expect(controller.respondApproval).not.toHaveBeenCalled();
    expect(accepted).toBe(true);
  });

  // 【補足】選択肢 ID 付きの構造化回答（structuredAnswers）がある場合は、表示用ラベルから再解釈せずそのまま渡すことを検証。
  // 'Dry run, Verbose' のようにラベルにカンマが含まれると、文字列から分解し直すと誤るため。
  it('forwards structured question answers without re-decoding rendered labels', async () => {
    const request = permissionRequest('q1');
    const controller = fakeController({
      pendingQuestions: [{ id: 'q1', request }],
    });
    mountReact(<ChatSurface controller={controller} />);
    const onConfirm = captured.question?.onConfirm as QuestionConfirm;
    const structured = [
      {
        questionId: 'notes',
        value: 'Dry run, Verbose',
        optionIds: ['dry'],
        text: 'Verbose',
      },
    ] as const;
    expect(
      await onConfirm(
        'q1',
        'submit',
        {
          '0': 'Dry run, Verbose',
        },
        structured,
      ),
    ).toBe(true);
    expect(controller.respondQuestion).toHaveBeenCalledWith('q1', structured);
  });

  // 【補足】質問カードの拒否（cancel）は「回答」ではなく権限要求への拒否として respondApproval に流すことを検証。
  it('routes the question reject option through respondApproval, not respondQuestion', async () => {
    const request = permissionRequest('q1');
    const controller = fakeController({
      pendingQuestions: [{ id: 'q1', request }],
    });
    mountReact(<ChatSurface controller={controller} />);
    const onConfirm = captured.question?.onConfirm as QuestionConfirm;
    const accepted = await onConfirm('q1', 'cancel', undefined);
    expect(controller.respondApproval).toHaveBeenCalledWith('q1', 'cancel');
    expect(controller.respondQuestion).not.toHaveBeenCalled();
    expect(accepted).toBe(true);
  });

  // 【補足】質問回答が受理されなかったら false を返す（カードが再操作できるように）ことを検証。
  it('returns false from question confirm when the admission is rejected', async () => {
    const request = permissionRequest('q1');
    const controller = fakeController({
      pendingQuestions: [{ id: 'q1', request }],
      respondQuestion: vi.fn(async () => ({
        admission: 'rejected',
        target: { sessionId: 's1' },
      })),
    });
    mountReact(<ChatSurface controller={controller} />);
    const onConfirm = captured.question?.onConfirm as QuestionConfirm;
    expect(await onConfirm('q1', 'submit', {})).toBe(false);
  });

  // 【補足】送信時、onSubmit は false を返して入力欄の即時クリアを保留し、受理後に commitAccepted で下書きを消すことを検証。
  // 送信が失敗したときに入力内容を失わないための仕組み。
  it('defers the composer commit by returning false and clears the draft on admission', async () => {
    const controller = fakeController();
    mountReact(<ChatSurface controller={controller} />);
    const onSubmit = captured.editor?.onSubmit as SubmitHandler;
    const commitAccepted = vi.fn();
    let returned: boolean | undefined;
    await act(async () => {
      returned = onSubmit(
        'hello',
        undefined,
        undefined,
        commitAccepted,
        undefined,
      );
    });
    // Only the literal false defers useComposerCore's synchronous commit; the
    // draft is then cleared on admission (the fake transport resolves at once).
    // useComposerCore の同期的な確定（入力欄クリア）を保留させるのは、リテラルの false だけ。
    // 下書きはその後、受理時に消される（偽の通信層は即座に resolve する）。
    expect(returned).toBe(false);
    await vi.waitFor(() => expect(commitAccepted).toHaveBeenCalled());
    expect(controller.submit).toHaveBeenCalledWith({
      text: 'hello',
      images: undefined,
      files: undefined,
      metadata: undefined,
    });
  });

  // 【補足】画像・ファイル・メタデータが欠けずに controller.submit へ渡ることを検証。
  it('forwards the submit payload images, files, and metadata to the controller', async () => {
    const controller = fakeController();
    mountReact(<ChatSurface controller={controller} />);
    const onSubmit = captured.editor?.onSubmit as SubmitHandler;
    const images = [{ data: 'aW1n', media_type: 'image/png' }];
    const files = [{ name: 'a.ts', media_type: 'text/plain' }];
    const metadata = { inputAnnotations: [] };
    await act(async () => {
      onSubmit('hello', images, files, vi.fn(), metadata);
    });
    await vi.waitFor(() => expect(controller.submit).toHaveBeenCalled());
    // Dropping any of the three payload fields at the surface must turn this red.
    // 3 つのペイロード項目のどれかを ChatSurface で落とすと、このテストは失敗しなければならない。
    expect(controller.submit).toHaveBeenCalledWith({
      text: 'hello',
      images,
      files,
      metadata,
    });
  });

  // 【補足】送信が拒否（rejected）されたら commitAccepted を呼ばず、下書きを残すことを検証。
  it('does not clear the draft when the submit admission is rejected', async () => {
    const controller = fakeController({
      submit: vi.fn(async () => ({
        admission: 'rejected',
        target: { sessionId: 's1' },
      })),
    });
    mountReact(<ChatSurface controller={controller} />);
    const onSubmit = captured.editor?.onSubmit as SubmitHandler;
    const commitAccepted = vi.fn();
    let returned: boolean | undefined;
    await act(async () => {
      returned = onSubmit(
        'hello',
        undefined,
        undefined,
        commitAccepted,
        undefined,
      );
    });
    expect(returned).toBe(false);
    await vi.waitFor(() => expect(controller.submit).toHaveBeenCalled());
    expect(commitAccepted).not.toHaveBeenCalled();
  });

  // 【補足】入力欄の停止ボタン（onCancel）が controller.cancel に流れることを検証。
  it('routes the composer cancel to the controller', () => {
    const controller = fakeController();
    mountReact(<ChatSurface controller={controller} />);
    const onCancel = captured.editor?.onCancel as () => void;
    onCancel();
    expect(controller.cancel).toHaveBeenCalled();
  });

  // 【補足】停止要求が unknown（届いたか不明）のとき、黙って失敗せず翻訳済みメッセージで onError に報告することを検証。
  it('reports a non-accepted stop admission instead of failing silent', async () => {
    const onError = vi.fn();
    const controller = fakeController({
      cancel: vi.fn(async () => ({
        admission: 'unknown',
        target: { sessionId: 's1' },
      })),
    });
    mountReact(<ChatSurface controller={controller} onError={onError} />);
    const onCancel = captured.editor?.onCancel as () => void;
    await act(async () => {
      onCancel();
    });
    await vi.waitFor(() => expect(onError).toHaveBeenCalled());
    expect((onError.mock.calls[0][0] as Error).message).toBe(
      'localized:chat.stopNotConfirmed',
    );
  });

  // 【補足】停止要求が rejected のときも同じく報告することを検証（unknown だけを見る実装を防ぐ）。
  it('reports a rejected stop admission, not only an unknown one', async () => {
    const onError = vi.fn();
    const controller = fakeController({
      cancel: vi.fn(async () => ({
        admission: 'rejected',
        target: { sessionId: 's1' },
      })),
    });
    mountReact(<ChatSurface controller={controller} onError={onError} />);
    const onCancel = captured.editor?.onCancel as () => void;
    await act(async () => {
      onCancel();
    });
    await vi.waitFor(() => expect(onError).toHaveBeenCalled());
    expect((onError.mock.calls[0][0] as Error).message).toBe(
      'localized:chat.stopNotConfirmed',
    );
  });

  // 【補足】停止要求の通信自体が例外を投げたとき、報告する Error の cause に元の例外を保持することを検証（原因調査のため）。
  it('preserves the transport cause when a stop throws', async () => {
    const onError = vi.fn();
    const boom = new Error('cancel transport down');
    const controller = fakeController({
      cancel: vi.fn(async () => {
        throw boom;
      }),
    });
    mountReact(<ChatSurface controller={controller} onError={onError} />);
    const onCancel = captured.editor?.onCancel as () => void;
    await act(async () => {
      onCancel();
    });
    await vi.waitFor(() => expect(onError).toHaveBeenCalled());
    const reported = onError.mock.calls[0][0] as Error;
    expect(reported.message).toBe('localized:chat.stopNotConfirmed');
    expect(reported.cause).toBe(boom);
  });

  // 【補足】停止が受理されたらエラーを報告しないことを検証。
  it('does not report on an accepted stop', async () => {
    const onError = vi.fn();
    const controller = fakeController({
      cancel: vi.fn(async () => ({
        admission: 'accepted',
        target: { sessionId: 's1' },
      })),
    });
    mountReact(<ChatSurface controller={controller} onError={onError} />);
    const onCancel = captured.editor?.onCancel as () => void;
    await act(async () => {
      onCancel();
    });
    // Let any erroneous report settle before asserting silence, so a change that
    // reports on every cancel settlement turns this red.
    // 沈黙を確認する前に、誤った報告があればそれが確定するまで待つ。停止の決着のたびに報告してしまう
    // 変更が入った場合に、このテストが失敗するようにするため。
    await act(async () => {
      await Promise.resolve();
    });
    expect(onError).not.toHaveBeenCalled();
  });

  // 【補足】phase が submitting / running / cancelling の間は入力欄を「実行中」表示（停止ボタン等）にし、
  // 会話ログも応答中扱いにすること、idle では解除することを検証。
  it('keeps the running affordance while submitting, running, or cancelling', () => {
    for (const phase of ['submitting', 'running', 'cancelling'] as const) {
      const controller = fakeController({ phase });
      mountReact(<ChatSurface controller={controller} />);
      expect(captured.editor?.isRunning).toBe(true);
      expect(captured.transcript?.isResponding).toBe(true);
      cleanupReact();
    }
    const idle = fakeController({ phase: 'idle' });
    mountReact(<ChatSurface controller={idle} />);
    expect(captured.editor?.isRunning).toBe(false);
    expect(captured.transcript?.isResponding).toBe(false);
  });

  // 【補足】承認待ちと質問待ちが同時にあるとき、両方のカードを別々に表示し、入力欄を隠す（composerHidden）ことを検証。
  it('renders distinct in-flow cards and yields the composer when both decision kinds are pending', () => {
    const controller = fakeController({
      pendingApprovals: [
        { id: 'a1', status: 'pending', request: permissionRequest('a1') },
      ],
      pendingQuestions: [{ id: 'q1', request: permissionRequest('q1') }],
    });
    const container = mountReact(<ChatSurface controller={controller} />);
    expect(
      container.querySelectorAll('[data-testid="approval-overlay"]'),
    ).toHaveLength(1);
    expect(
      container.querySelectorAll('[data-testid="question-overlay"]'),
    ).toHaveLength(1);
    expect(captured.editor?.dialogOpen).toBe(true);
    expect(captured.transcript?.approvalOverlayActive).toBe(true);
    // Both decision cards render as floating variants; dropping either forward
    // must turn this red.
    // 両方の決定カードはフローティング表示で描画される。どちらかの受け渡しを落とすと、このテストは失敗しなければならない。
    expect(captured.approval?.variant).toBe('floating');
    expect(captured.question?.variant).toBe('floating');
    // Visibility comes solely from composerHidden (dialogOpen hides nothing),
    // so pin the positive class, not just dialogOpen.
    // 表示・非表示は composerHidden だけで決まる（dialogOpen は何も隠さない）ので、dialogOpen だけでなく
    // 肯定側のクラス（composerHidden）を直接確認する。
    const composerWrap = container.querySelector(
      '[data-testid="chat-editor"]',
    )?.parentElement;
    expect(composerWrap?.className).toContain('composerHidden');
  });

  // 【補足】計画（plan）の TODO・実行モード、無効化・キーボード操作可否・ブラウザ通知表示などの設定が承認カードへ渡ることを検証。
  it('threads the plan facts and focus/notification gating to the approval card', () => {
    const planTodos = [{ content: 'task' }] as unknown as TodoItem[];
    const controller = fakeController({
      pendingApprovals: [
        { id: 'a1', status: 'pending', request: permissionRequest('a1') },
      ],
    });
    const generateContent = vi.fn();
    mountReact(
      <ChatSurface
        controller={controller}
        planTodos={planTodos}
        planExecutionMode="default"
        approvalDisabled
        approvalKeyboardActive={false}
        showBrowserNotifications
        generateContent={generateContent}
      />,
    );
    expect(captured.approval?.planTodos).toBe(planTodos);
    expect(captured.approval?.planExecutionMode).toBe('default');
    expect(captured.approval?.disabled).toBe(true);
    expect(captured.approval?.keyboardActive).toBe(false);
    expect(captured.approval?.showBrowserNotifications).toBe(true);
    // The exec-command explain action is only reachable with a generator.
    // 実行コマンドの「説明」アクションは、生成関数（generateContent）がある場合にだけ使える。
    expect(captured.approval?.generateContent).toBe(generateContent);
    expect(captured.question).toBeUndefined();
  });

  // 【補足】過去履歴の追加読み込み（ページング）が会話ログへ渡り、controller.loadOlder が呼ばれることを検証。
  it('forwards history pagination to the transcript', async () => {
    const loadOlder = vi.fn(async () => {});
    const controller = fakeController({ loadOlder });
    mountReact(<ChatSurface controller={controller} hasOlderHistory />);
    expect(captured.transcript?.hasOlderHistory).toBe(true);
    const onLoadOlderHistory = captured.transcript
      ?.onLoadOlderHistory as (options?: { force?: boolean }) => Promise<void>;
    await onLoadOlderHistory();
    expect(loadOlder).toHaveBeenCalled();
  });

  // 【補足】onError が渡されない場合の既定動作として、console.error に出力して握りつぶさないことを検証。
  it('defaults the error sink to an observable report', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const controller = fakeController({
      pendingQuestions: [{ id: 'q1', request: permissionRequest('q1') }],
    });
    mountReact(<ChatSurface controller={controller} />);
    const onError = captured.question?.onError as (
      error: unknown,
      fallback: string,
    ) => void;
    onError(new Error('boom'), 'Question failed');
    expect(spy).toHaveBeenCalledWith('Question failed', expect.any(Error));
    spy.mockRestore();
  });

  // 【補足】ホストが渡すヘッダー・パネル・入力欄ステータスの差し込み枠（slot）が描画されることを検証。
  it('renders the header, panel, and composer-status slots', () => {
    const controller = fakeController();
    const container = mountReact(
      <ChatSurface
        controller={controller}
        header={<div data-testid="header-slot" />}
        panels={<div data-testid="panel-slot" />}
        composerStatus={<div data-testid="status-slot" />}
      />,
    );
    expect(
      container.querySelector('[data-testid="header-slot"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="panel-slot"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="status-slot"]'),
    ).not.toBeNull();
  });

  // 【補足】送信の受理が unknown のときの振る舞いを検証:
  // 1. エラー報告し、下書きは消さない
  // 2. 「受理不明ロック」で以後の送信をすべて拒否する（daemon が実は実行している可能性があり、再送で二重実行になるため）
  // 3. バナーのボタンでユーザーが明示的に確認したときだけロックを解除する
  it('reports an unknown submit admission and keeps the draft', async () => {
    const onError = vi.fn();
    const controller = fakeController({
      submit: vi.fn(async () => ({
        admission: 'unknown',
        target: { sessionId: 's1' },
      })),
    });
    const container = mountReact(
      <ChatSurface controller={controller} onError={onError} />,
    );
    const onSubmit = captured.editor?.onSubmit as SubmitHandler;
    const commitAccepted = vi.fn();
    await act(async () => {
      onSubmit('hello', undefined, undefined, commitAccepted, undefined);
    });
    await vi.waitFor(() => expect(onError).toHaveBeenCalled());
    expect(commitAccepted).not.toHaveBeenCalled();
    // The reported Error is built from the localized string, not an English
    // literal, because the host sink displays error.message.
    // 報告する Error は英語の固定文字列ではなく翻訳済み文字列から作る。ホスト側は error.message を表示するため。
    expect((onError.mock.calls[0][0] as Error).message).toBe(
      'localized:chat.promptNotConfirmed',
    );
    // Delivery is uncertain: the payload stays locked (draft kept, every submit
    // path rejected) so a resend cannot duplicate a turn the daemon may run.
    // 配送されたかは不確か: ペイロードはロックされたまま（下書き保持、送信経路はすべて拒否）になり、
    // daemon が実行しているかもしれないターンを再送で重複させないようにする。
    expect(captured.editor?.submitDisabled).toBe(true);
    await act(async () => {
      onSubmit('hello', undefined, undefined, vi.fn(), undefined);
    });
    expect(controller.submit).toHaveBeenCalledTimes(1);
    // Only an explicit acknowledgement unlocks the payload.
    // ペイロードのロックを解除できるのは、明示的な確認操作だけ。
    const banner = container.querySelector(
      '[data-testid="admission-locked-banner"]',
    );
    expect(banner).not.toBeNull();
    await act(async () => {
      banner?.querySelector('button')?.click();
    });
    expect(captured.editor?.submitDisabled).toBe(false);
    // The ref half of the lock must clear too: a following submit must reach the
    // controller. submitDisabled alone is state-driven and would stay green with
    // the ref-clear line deleted.
    // ロックの ref 側も解除されなければならない: 続く送信が controller に届くこと。
    // submitDisabled は state 由来なので、ref を解除する行を消してもそれだけでは緑のままになってしまう。
    // 【補足】ChatSurface はロックを state（再描画用）と ref（同期的な判定用）の 2 つで持っているため、両方を検証する。
    await act(async () => {
      onSubmit('hello', undefined, undefined, vi.fn(), undefined);
    });
    expect(controller.submit).toHaveBeenCalledTimes(2);
  });

  // 【補足】送信が rejected のときはエラー報告して下書きを残すが、受理不明ロックはかけない（編集して再試行できる）ことを検証。
  it('reports a rejected submit admission and keeps the draft', async () => {
    const onError = vi.fn();
    const controller = fakeController({
      submit: vi.fn(async () => ({
        admission: 'rejected',
        target: { sessionId: 's1' },
      })),
    });
    mountReact(<ChatSurface controller={controller} onError={onError} />);
    const onSubmit = captured.editor?.onSubmit as SubmitHandler;
    const commitAccepted = vi.fn();
    await act(async () => {
      onSubmit('hello', undefined, undefined, commitAccepted, undefined);
    });
    await vi.waitFor(() => expect(onError).toHaveBeenCalled());
    expect(commitAccepted).not.toHaveBeenCalled();
    expect((onError.mock.calls[0][0] as Error).message).toBe(
      'localized:chat.promptNotAdmitted',
    );
    // A rejected submit must not arm the admission lock: the composer stays
    // dispatchable so the user can edit and retry. Arming the lock on any
    // non-accepted result must turn this red.
    // rejected の送信で受理ロックをかけてはならない: 入力欄は送信可能なままにして、ユーザーが編集・再試行できるようにする。
    // 受理以外の結果すべてでロックをかける実装に変えると、このテストは失敗しなければならない。
    await act(async () => {
      await Promise.resolve();
    });
    expect(captured.editor?.submitDisabled).toBe(false);
  });

  // 【補足】送信の通信自体が失敗（例外）したとき、下書きを消さずに報告し、cause に元の例外を保持することを検証。
  it('reports a submit transport rejection without wiping the draft', async () => {
    const onError = vi.fn();
    const boom = new Error('network');
    const controller = fakeController({
      submit: vi.fn(async () => {
        throw boom;
      }),
    });
    mountReact(<ChatSurface controller={controller} onError={onError} />);
    const onSubmit = captured.editor?.onSubmit as SubmitHandler;
    const commitAccepted = vi.fn();
    await act(async () => {
      onSubmit('hello', undefined, undefined, commitAccepted, undefined);
    });
    await vi.waitFor(() => expect(onError).toHaveBeenCalled());
    expect(commitAccepted).not.toHaveBeenCalled();
    // The localized text must be the Error's own message (the host sink displays
    // error.message), with the raw transport error preserved as the cause.
    // 翻訳済みテキストが Error 自身の message でなければならず（ホストは error.message を表示する）、
    // 生の通信エラーは cause として保持されること。
    const reported = onError.mock.calls[0][0] as Error;
    expect(reported.message).toBe('localized:chat.failedToSend');
    expect(reported.cause).toBe(boom);
  });

  // 【補足】phase が submitting の間だけ送信を無効化し、それ以外（応答中を含む）は送信可能であることを検証。
  it('blocks a repeat send while a submit is in flight', () => {
    const submitting = fakeController({ phase: 'submitting' });
    mountReact(<ChatSurface controller={submitting} />);
    expect(captured.editor?.submitDisabled).toBe(true);
    cleanupReact();
    // Mid-turn sends must stay allowed (ChatPane does not disable send while
    // streaming), so only 'submitting' arms the phase guard.
    // ターン途中の送信は許可されたままでなければならない（ChatPane はストリーミング中も送信を無効化しない）。
    // そのため phase によるガードは 'submitting' のときだけ効く。
    for (const phase of ['idle', 'running', 'cancelling'] as const) {
      const controller = fakeController({ phase });
      mountReact(<ChatSurface controller={controller} />);
      expect(captured.editor?.submitDisabled).toBe(false);
      cleanupReact();
    }
  });

  // 【補足】phase が再描画されなくても、送信中は ref のラッチで 2 回目の送信を同期的に弾くことを検証。
  // 同じイベント内で 2 回 onSubmit が呼ばれても submit は 1 回だけになる。
  it('latches an in-flight submit even when the phase never re-renders', async () => {
    let resolveSubmit: ((value: { admission: string }) => void) | undefined;
    const submit = vi.fn(
      () =>
        new Promise<{ admission: string }>((resolve) => {
          resolveSubmit = resolve;
        }),
    );
    // phase stays 'idle': no optimistic echo, no reactive re-render.
    // phase は 'idle' のまま: 楽観的なエコーも、状態変化による再描画も起きない状況。
    const controller = fakeController({ phase: 'idle', submit });
    mountReact(<ChatSurface controller={controller} />);
    const onSubmit = captured.editor?.onSubmit as SubmitHandler;
    await act(async () => {
      onSubmit('hello', undefined, undefined, vi.fn(), undefined);
      onSubmit('hello', undefined, undefined, vi.fn(), undefined);
    });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(captured.editor?.submitDisabled).toBe(true);
    await act(async () => {
      resolveSubmit?.({ admission: 'accepted' });
    });
    expect(captured.editor?.submitDisabled).toBe(false);
    // The latch re-arms after settlement: a later submit must dispatch again.
    // submitDisabled is state-driven, so only the dispatch count observes the
    // ref reset in .finally.
    // 決着後にラッチは解除される: 後の送信は再び送られなければならない。
    // submitDisabled は state 由来なので、.finally での ref のリセットを観測できるのは送信回数だけ。
    await act(async () => {
      onSubmit('again', undefined, undefined, vi.fn(), undefined);
    });
    expect(submit).toHaveBeenCalledTimes(2);
  });

  // 【補足】commitAccepted を渡さない送信経路（例: スラッシュコマンド等【推測】）では undefined を返し、
  // 入力欄が同期的にクリアされることを検証（false は「確定を保留する」の意味になるため）。
  it('returns undefined for commit-less submit entrances so they clear synchronously', async () => {
    const controller = fakeController();
    mountReact(<ChatSurface controller={controller} />);
    const onSubmit = captured.editor?.onSubmit as SubmitHandler;
    let returned: boolean | undefined;
    await act(async () => {
      returned = onSubmit('hello', undefined, undefined);
    });
    expect(returned).not.toBe(false);
    expect(returned).toBeUndefined();
    await vi.waitFor(() => expect(controller.submit).toHaveBeenCalled());
  });

  // 【補足】会話ログの読み込み中、またはページが書き込みを禁止している（composerSubmitBlocked）間は送信できないことを検証。
  it('blocks submit while the transcript is loading or the page blocks writes', () => {
    const loading = fakeController({ transcriptState: 'loading' });
    mountReact(<ChatSurface controller={loading} />);
    expect(captured.editor?.submitDisabled).toBe(true);
    cleanupReact();
    const blocked = fakeController();
    mountReact(<ChatSurface controller={blocked} composerSubmitBlocked />);
    expect(captured.editor?.submitDisabled).toBe(true);
  });

  // 【補足】承認・質問が何も無いときは入力欄を表示し、ダイアログ扱いにもしないことを検証。
  it('leaves the composer visible and ungated when nothing is pending', () => {
    const controller = fakeController();
    const container = mountReact(<ChatSurface controller={controller} />);
    expect(captured.editor?.dialogOpen).toBe(false);
    expect(captured.transcript?.approvalOverlayActive).toBe(false);
    const composerWrap = container.querySelector(
      '[data-testid="chat-editor"]',
    )?.parentElement;
    expect(composerWrap?.className).not.toContain('composerHidden');
  });

  // 【補足】ページから onLoadOlderHistory が明示的に渡されたら、controller.loadOlder より優先することを検証。
  it('prefers an explicit onLoadOlderHistory override over the controller capability', async () => {
    const loadOlder = vi.fn(async () => {});
    const override = vi.fn(async () => {});
    const controller = fakeController({ loadOlder });
    mountReact(
      <ChatSurface controller={controller} onLoadOlderHistory={override} />,
    );
    const onLoadOlderHistory = captured.transcript
      ?.onLoadOlderHistory as (options?: { force?: boolean }) => Promise<void>;
    await onLoadOlderHistory();
    expect(override).toHaveBeenCalled();
    expect(loadOlder).not.toHaveBeenCalled();
  });

  // 【補足】質問カードの拒否が受理されなかったら false を返すことを検証。
  it('returns false when the question reject vote is not accepted', async () => {
    const request = permissionRequest('q1');
    const controller = fakeController({
      pendingQuestions: [{ id: 'q1', request }],
      respondApproval: vi.fn(async () => ({
        admission: 'rejected',
        target: { sessionId: 's1' },
      })),
    });
    mountReact(<ChatSurface controller={controller} />);
    const onConfirm = captured.question?.onConfirm as QuestionConfirm;
    expect(await onConfirm('q1', 'cancel', undefined)).toBe(false);
  });

  // 【補足】キーボード操作の有効/無効（approvalKeyboardActive）が質問カードにも渡ることを検証。
  it('threads keyboard focus gating to the question card', () => {
    const controller = fakeController({
      pendingQuestions: [{ id: 'q1', request: permissionRequest('q1') }],
    });
    mountReact(
      <ChatSurface controller={controller} approvalKeyboardActive={false} />,
    );
    expect(captured.question?.keyboardActive).toBe(false);
  });

  // 【補足】質問カードの自由入力欄ラベルと「詳細を尋ねる」コールバックが渡ることを検証。
  it('forwards the question free-text label and details escape hatch', () => {
    const askUserDetails = vi.fn();
    const controller = fakeController({
      pendingQuestions: [{ id: 'q1', request: permissionRequest('q1') }],
    });
    mountReact(
      <ChatSurface
        controller={controller}
        askUserFreeTextLabel="Custom other"
        askUserDetails={askUserDetails}
      />,
    );
    expect(captured.question?.customInputLabel).toBe('Custom other');
    expect(captured.question?.onAskDetails).toBe(askUserDetails);
  });

  // 【補足】以下 3 件は、履歴ページングの状態（エラー・読み込み中・容量上限）を会話ログへ渡すことの検証。
  it('forwards the history pagination error flag', () => {
    const controller = fakeController();
    mountReact(<ChatSurface controller={controller} historyPaginationError />);
    expect(captured.transcript?.historyPaginationError).toBe(true);
  });

  it('forwards the older-history spinner and capacity facts to the transcript', () => {
    const controller = fakeController();
    mountReact(
      <ChatSurface
        controller={controller}
        loadingOlderHistory
        historyCapacityReached
      />,
    );
    expect(captured.transcript?.loadingOlderHistory).toBe(true);
    expect(captured.transcript?.historyCapacityReached).toBe(true);
  });

  it('defaults history pagination facts to the controller while letting page props override them', () => {
    // Light one controller pagination fact at a time so every per-field
    // fallback is distinguished from its siblings (kills cross-wiring).
    // controller のページング状態を 1 つずつ true にして、各フィールドのフォールバックが他と取り違えられて
    // いないことを区別する（配線の入れ違いを検出する）。
    const keys = [
      'hasOlderHistory',
      'loadingOlderHistory',
      'historyCapacityReached',
      'historyPaginationError',
    ] as const;
    for (let i = 0; i < keys.length; i++) {
      const controller = fakeController({
        hasOlderHistory: i === 0,
        loadingOlderHistory: i === 1,
        historyCapacityReached: i === 2,
        historyPaginationError: i === 3,
      });
      mountReact(<ChatSurface controller={controller} />);
      expect([
        captured.transcript?.hasOlderHistory,
        captured.transcript?.loadingOlderHistory,
        captured.transcript?.historyCapacityReached,
        captured.transcript?.historyPaginationError,
      ]).toEqual(keys.map((_, j) => i === j));
      cleanupReact();
    }
    // Explicit false page props must override true controller facts (pins ??
    // against || on all four pagination flags).
    // ページから明示的に渡された false は、controller の true より優先されなければならない
    // （4 つのフラグすべてで `??` と `||` の違いを固定する）。
    // 【補足】`a ?? b` は a が null/undefined のときだけ b を使うが、`a || b` は false でも b を使ってしまう。
    const allTrue = fakeController({
      hasOlderHistory: true,
      loadingOlderHistory: true,
      historyCapacityReached: true,
      historyPaginationError: true,
    });
    const container = mountReact(<ChatSurface controller={allTrue} />);
    expect([
      captured.transcript?.hasOlderHistory,
      captured.transcript?.loadingOlderHistory,
      captured.transcript?.historyCapacityReached,
      captured.transcript?.historyPaginationError,
    ]).toEqual([true, true, true, true]);
    rerenderReact(
      container,
      <ChatSurface
        controller={allTrue}
        hasOlderHistory={false}
        loadingOlderHistory={false}
        historyCapacityReached={false}
        historyPaginationError={false}
      />,
    );
    expect([
      captured.transcript?.hasOlderHistory,
      captured.transcript?.loadingOlderHistory,
      captured.transcript?.historyCapacityReached,
      captured.transcript?.historyPaginationError,
    ]).toEqual([false, false, false, false]);
  });

  // 【補足】新規チャット（sessionId が空）でも、下書きの保存範囲（作業ディレクトリ・スコープキー）が入力欄へ渡ることを検証。
  it('forwards the composer draft scope for a new chat', () => {
    const controller = fakeController({ sessionId: '' });
    mountReact(
      <ChatSurface
        controller={controller}
        atWorkspaceCwd="/w"
        composerScopeKey="standalone"
      />,
    );
    expect(captured.editor?.atWorkspaceCwd).toBe('/w');
    expect(captured.editor?.composerScopeKey).toBe('standalone');
  });

  // 【補足】ここから下はセッション切り替えに関するテスト群。ChatSurface はセッションごとにロックや送信中状態を
  // 「駐車（park）」して保存し、戻ってきたら復元する。他セッションの状態・エラーを持ち込まないことが要点。
  // 【補足】このテスト: 未割り当ての新規チャット（''）で受理不明ロックがかかった後、既存セッションへ切り替えたら
  // ロックが解除され、戻った新規チャットも綺麗な状態で始まることを検証。
  it('clears the admission lock on a session switch, including out of a locked new chat', async () => {
    const onError = vi.fn();
    // Start in an unallocated new chat ('') whose submit settles unknown, then
    // sidebar-switch to an existing session ('s2') while no submit is in flight.
    // An unconditional '' -> id exception would wrongly carry the lock into s2.
    // 未割り当ての新規チャット（''）で送信が unknown で決着した状態から始め、送信中でないときに
    // サイドバーで既存セッション（'s2'）へ切り替える。'' -> id を無条件に例外扱いすると、ロックを誤って s2 へ持ち込んでしまう。
    // 【補足】'' -> id は通常「新規チャットに ID が割り当てられた」（同じ会話の継続）を意味するため、切り替えと区別が要る。
    const first = fakeController({
      sessionId: '',
      submit: vi.fn(async () => ({
        admission: 'unknown',
        target: { sessionId: '' },
      })),
    });
    const container = mountReact(
      <ChatSurface controller={first} onError={onError} />,
    );
    await act(async () => {
      (captured.editor?.onSubmit as SubmitHandler)(
        'hello',
        undefined,
        undefined,
        vi.fn(),
        undefined,
      );
    });
    await vi.waitFor(() => expect(captured.editor?.submitDisabled).toBe(true));
    expect(
      container.querySelector('[data-testid="admission-locked-banner"]'),
    ).not.toBeNull();
    const second = fakeController({ sessionId: 's2' });
    rerenderReact(
      container,
      <ChatSurface controller={second} onError={onError} />,
    );
    expect(captured.editor?.submitDisabled).toBe(false);
    expect(
      container.querySelector('[data-testid="admission-locked-banner"]'),
    ).toBeNull();
    // The ref half must clear too: a submit in the new session must dispatch.
    // ref 側も解除されなければならない: 新しいセッションでの送信が送られること。
    await act(async () => {
      (captured.editor?.onSubmit as SubmitHandler)(
        'hi',
        undefined,
        undefined,
        vi.fn(),
        undefined,
      );
    });
    expect(second.submit).toHaveBeenCalledTimes(1);
    // An unallocated '' new chat has no durable session id and must never be
    // parked: returning to a brand-new '' chat renders clean and unlocked
    // (parking '' on switch-out turns this red — M7 / cell P4).
    // 未割り当ての '' 新規チャットには永続的なセッション ID が無いので、決して駐車してはならない。
    // 新しい '' チャットに戻ったときは、ロックの無い綺麗な状態で描画される（切り替え時に '' を駐車すると失敗する — M7 / cell P4）。
    const freshNewChat = fakeController({ sessionId: '' });
    rerenderReact(
      container,
      <ChatSurface controller={freshNewChat} onError={onError} />,
    );
    expect(captured.editor?.submitDisabled).toBe(false);
    expect(
      container.querySelector('[data-testid="admission-locked-banner"]'),
    ).toBeNull();
  });

  // 【補足】新規チャットの初回送信中に既存セッションへ切り替えた場合、それを「ID 割り当て」と誤認せず、
  // ラッチ解除とオーナートークンの更新を行うことを検証。
  it('clears the in-flight latch when switching from an unallocated new chat to an existing session mid-submit', async () => {
    let resolveFirst: ((value: { admission: string }) => void) | undefined;
    const first = fakeController({
      sessionId: '',
      submit: vi.fn(
        () =>
          new Promise<{ admission: string }>((resolve) => {
            resolveFirst = resolve;
          }),
      ),
    });
    const onError = vi.fn();
    const container = mountReact(
      <ChatSurface controller={first} onError={onError} />,
    );
    const firstCommit = vi.fn();
    await act(async () => {
      (captured.editor?.onSubmit as SubmitHandler)(
        'hello',
        undefined,
        undefined,
        firstCommit,
        undefined,
      );
    });
    expect(captured.editor?.submitDisabled).toBe(true);
    // The user clicks an existing session ('s2') in the sidebar while the new
    // chat's first submit is still in flight: the latch must clear and the
    // owner token must rotate. Treating an in-flight '' -> id change as an
    // allocation turns this red (verify-pr F1 / cell C4).
    // 新規チャットの初回送信がまだ処理中のうちに、ユーザーがサイドバーで既存セッション（'s2'）をクリックする。
    // ラッチは解除され、オーナートークンは更新されなければならない。送信中の '' -> id の変化を
    // 「ID 割り当て」として扱うと、このテストは失敗する（verify-pr F1 / cell C4）。
    // 【補足】オーナートークン = どの送信がどのセッションのものかを識別する目印（ChatSurface.tsx の ownerTokenRef）。
    const existing = fakeController({ sessionId: 's2' });
    rerenderReact(
      container,
      <ChatSurface controller={existing} onError={onError} />,
    );
    expect(captured.editor?.submitDisabled).toBe(false);
    await act(async () => {
      resolveFirst?.({ admission: 'unknown' });
    });
    expect(captured.editor?.submitDisabled).toBe(false);
    expect(
      container.querySelector('[data-testid="admission-locked-banner"]'),
    ).toBeNull();
    expect(firstCommit).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  // 【補足】送信中に別セッションへ切り替えるとラッチが解除されて新セッションで送信でき、
  // 置き去りにされた古い送信の決着（unknown）が新セッションへ影響しないことを検証。
  it('clears the in-flight latch on a session switch and ignores the abandoned settlement', async () => {
    let resolveFirst: ((value: { admission: string }) => void) | undefined;
    const first = fakeController({
      sessionId: 's1',
      submit: vi.fn(
        () =>
          new Promise<{ admission: string }>((resolve) => {
            resolveFirst = resolve;
          }),
      ),
    });
    const onError = vi.fn();
    const container = mountReact(
      <ChatSurface controller={first} onError={onError} />,
    );
    const firstCommit = vi.fn();
    await act(async () => {
      (captured.editor?.onSubmit as SubmitHandler)(
        'hello',
        undefined,
        undefined,
        firstCommit,
        undefined,
      );
    });
    expect(captured.editor?.submitDisabled).toBe(true);
    // Switch to s2 while s1's submit is still in flight: the latch clears
    // immediately (both state and ref halves), so s2 can dispatch its own
    // in-flight submit.
    // s1 の送信がまだ処理中のうちに s2 へ切り替える: ラッチは即座に（state と ref の両方とも）解除されるので、
    // s2 は自分の送信を送れる。
    let resolveSecond: ((value: { admission: string }) => void) | undefined;
    const second = fakeController({
      sessionId: 's2',
      submit: vi.fn(
        () =>
          new Promise<{ admission: string }>((resolve) => {
            resolveSecond = resolve;
          }),
      ),
    });
    rerenderReact(
      container,
      <ChatSurface controller={second} onError={onError} />,
    );
    expect(captured.editor?.submitDisabled).toBe(false);
    await act(async () => {
      (captured.editor?.onSubmit as SubmitHandler)(
        's2 prompt',
        undefined,
        undefined,
        vi.fn(),
        undefined,
      );
    });
    // Deleting submitInFlightRef.current reset leaves s2's ref gate armed so
    // this call count would be 0 (R1-5).
    // submitInFlightRef.current のリセットを消すと、s2 の ref ゲートがかかったままになり、
    // この呼び出し回数は 0 になってしまう（R1-5）。
    expect(second.submit).toHaveBeenCalledTimes(1);
    expect(captured.editor?.submitDisabled).toBe(true);
    // s1's abandoned submit now settles as 'unknown': without the owner token
    // in .then and .finally, its callback would lock s2's composer, report an
    // error on s2, or clear s2's own in-flight latch so a second send in s2
    // would slip through (R1-5).
    // s1 の置き去りの送信がここで 'unknown' として決着する。.then と .finally にオーナートークンの確認が無いと、
    // そのコールバックが s2 の入力欄をロックしたり、s2 でエラーを報告したり、s2 自身の送信中ラッチを解除して
    // s2 での 2 回目の送信をすり抜けさせたりしてしまう（R1-5）。
    await act(async () => {
      resolveFirst?.({ admission: 'unknown' });
    });
    expect(captured.editor?.submitDisabled).toBe(true);
    await act(async () => {
      (captured.editor?.onSubmit as SubmitHandler)(
        's2 duplicate',
        undefined,
        undefined,
        vi.fn(),
        undefined,
      );
    });
    expect(second.submit).toHaveBeenCalledTimes(1);
    expect(
      container.querySelector('[data-testid="admission-locked-banner"]'),
    ).toBeNull();
    expect(firstCommit).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    await act(async () => {
      resolveSecond?.({ admission: 'accepted' });
    });
  });

  // 【補足】切り替え後に元セッションの送信が accepted で決着したら、元セッションの下書きだけを確定（commit）し、
  // 切り替え後に rejected（例外）で決着した送信のエラーは表示中の別セッションに出さないことを検証。
  it('commits the submitting session draft on accepted settlement after a switch and ignores a rejected settlement', async () => {
    let resolveFirst: ((value: { admission: string }) => void) | undefined;
    const first = fakeController({
      sessionId: 's1',
      submit: vi.fn(
        () =>
          new Promise<{ admission: string }>((resolve) => {
            resolveFirst = resolve;
          }),
      ),
    });
    const onError = vi.fn();
    const container = mountReact(
      <ChatSurface controller={first} onError={onError} />,
    );
    const firstCommit = vi.fn();
    await act(async () => {
      (captured.editor?.onSubmit as SubmitHandler)(
        'hello',
        undefined,
        undefined,
        firstCommit,
        undefined,
      );
    });
    let rejectSecond: ((reason: unknown) => void) | undefined;
    const second = fakeController({
      sessionId: 's2',
      submit: vi.fn(
        () =>
          new Promise<{ admission: string }>((_resolve, reject) => {
            rejectSecond = reject;
          }),
      ),
    });
    rerenderReact(
      container,
      <ChatSurface controller={second} onError={onError} />,
    );
    // R1-3: s1's accepted settlement must still invoke s1's identity-scoped
    // commitAccepted callback while leaving s2 untouched.
    // R1-3: s1 の accepted の決着は、s2 には触れずに、s1 に紐づいた commitAccepted コールバックを呼ばなければならない。
    await act(async () => {
      resolveFirst?.({ admission: 'accepted' });
    });
    expect(firstCommit).toHaveBeenCalledTimes(1);
    expect(captured.editor?.submitDisabled).toBe(false);
    expect(onError).not.toHaveBeenCalled();
    // Start a submit in s2, switch to s3, and reject s2's submit: the .catch
    // token guard must keep s3 silent (R1-5).
    // s2 で送信を開始し、s3 へ切り替えてから s2 の送信を reject させる: .catch のトークン確認で s3 は沈黙を保つこと（R1-5）。
    await act(async () => {
      (captured.editor?.onSubmit as SubmitHandler)(
        's2 will throw',
        undefined,
        undefined,
        vi.fn(),
        undefined,
      );
    });
    const third = fakeController({ sessionId: 's3' });
    rerenderReact(
      container,
      <ChatSurface controller={third} onError={onError} />,
    );
    await act(async () => {
      rejectSecond?.(new Error('network lost'));
    });
    expect(onError).not.toHaveBeenCalled();
  });

  // 【補足】セッションを行き来（s1 -> s2 -> s1 -> s2）しても、各セッションの受理不明ロックと送信中ラッチが
  // 「駐車」されて正しく復元されることを検証（R1-4）。表示していない間に決着した送信の結果も、戻ったときに反映される。
  it('parks and restores both the admission lock and an in-flight submit across a session round-trip (R1-4)', async () => {
    const onError = vi.fn();
    const s1Locked = fakeController({
      sessionId: 's1',
      submit: vi.fn(async () => ({
        admission: 'unknown',
        target: { sessionId: 's1' },
      })),
    });
    const container = mountReact(
      <ChatSurface controller={s1Locked} onError={onError} />,
    );
    await act(async () => {
      (captured.editor?.onSubmit as SubmitHandler)(
        'hello',
        undefined,
        undefined,
        vi.fn(),
        undefined,
      );
    });
    await vi.waitFor(() => expect(captured.editor?.submitDisabled).toBe(true));
    expect(
      container.querySelector('[data-testid="admission-locked-banner"]'),
    ).not.toBeNull();
    // Switch to s2: s2 is unlocked and shows no banner.
    // s2 へ切り替え: s2 はロックされておらず、バナーも出ない。
    let resolveS2: ((value: { admission: string }) => void) | undefined;
    const s2 = fakeController({
      sessionId: 's2',
      submit: vi.fn(
        () =>
          new Promise<{ admission: string }>((resolve) => {
            resolveS2 = resolve;
          }),
      ),
    });
    rerenderReact(container, <ChatSurface controller={s2} onError={onError} />);
    expect(captured.editor?.submitDisabled).toBe(false);
    expect(
      container.querySelector('[data-testid="admission-locked-banner"]'),
    ).toBeNull();
    // Start an in-flight submit in s2, then round-trip s2 -> s1 -> s2.
    // s2 で送信中にし、その後 s2 -> s1 -> s2 と行き来する。
    const s2Commit = vi.fn();
    await act(async () => {
      (captured.editor?.onSubmit as SubmitHandler)(
        'in s2',
        undefined,
        undefined,
        s2Commit,
        undefined,
      );
    });
    expect(captured.editor?.submitDisabled).toBe(true);
    // Back in s1: s1's parked unknown-admission lock and banner are restored.
    // s1 に戻る: 駐車していた s1 の受理不明ロックとバナーが復元される。
    rerenderReact(
      container,
      <ChatSurface controller={s1Locked} onError={onError} />,
    );
    expect(captured.editor?.submitDisabled).toBe(true);
    expect(
      container.querySelector('[data-testid="admission-locked-banner"]'),
    ).not.toBeNull();
    // Back in s2 while s2's submit is still pending: s2's in-flight latch and
    // owner token are restored, so a duplicate send in s2 is refused and the
    // pending settlement still commits.
    // s2 の送信がまだ保留中のまま s2 に戻る: s2 の送信中ラッチとオーナートークンが復元されるので、
    // s2 での重複送信は拒否され、保留中の決着は引き続き確定（commit）される。
    rerenderReact(container, <ChatSurface controller={s2} onError={onError} />);
    expect(captured.editor?.submitDisabled).toBe(true);
    await act(async () => {
      (captured.editor?.onSubmit as SubmitHandler)(
        'duplicate in s2',
        undefined,
        undefined,
        vi.fn(),
        undefined,
      );
    });
    expect(s2.submit).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveS2?.({ admission: 'accepted' });
    });
    expect(s2Commit).toHaveBeenCalledTimes(1);
    expect(captured.editor?.submitDisabled).toBe(false);
    // N3 / M6 / cell P2: start another in-flight submit in s2, switch to s3 so
    // s2 is parked, settle s2's submit as 'unknown' while s3 is visible, then
    // return to s2 — the parked entry must have recorded admissionLocked = true
    // so s2 restores the banner and lock (and acknowledging clears it durably).
    // N3 / M6 / cell P2: s2 でもう一度送信を開始し、s3 へ切り替えて s2 を駐車させる。s3 表示中に s2 の送信を
    // 'unknown' で決着させてから s2 に戻る — 駐車エントリは admissionLocked = true を記録していなければならず、
    // s2 ではバナーとロックが復元される（確認操作をすればロックは恒久的に解除される）。
    await act(async () => {
      (captured.editor?.onSubmit as SubmitHandler)(
        'second in s2',
        undefined,
        undefined,
        vi.fn(),
        undefined,
      );
    });
    expect(captured.editor?.submitDisabled).toBe(true);
    const s3 = fakeController({ sessionId: 's3' });
    rerenderReact(container, <ChatSurface controller={s3} onError={onError} />);
    expect(captured.editor?.submitDisabled).toBe(false);
    await act(async () => {
      resolveS2?.({ admission: 'unknown' });
    });
    expect(captured.editor?.submitDisabled).toBe(false);
    expect(
      container.querySelector('[data-testid="admission-locked-banner"]'),
    ).toBeNull();
    rerenderReact(container, <ChatSurface controller={s2} onError={onError} />);
    expect(captured.editor?.submitDisabled).toBe(true);
    const bannerButton = container.querySelector(
      '[data-testid="admission-locked-banner"] button',
    ) as HTMLButtonElement | null;
    expect(bannerButton).not.toBeNull();
    await act(async () => {
      bannerButton?.click();
    });
    expect(captured.editor?.submitDisabled).toBe(false);
    rerenderReact(container, <ChatSurface controller={s3} onError={onError} />);
    rerenderReact(container, <ChatSurface controller={s2} onError={onError} />);
    expect(captured.editor?.submitDisabled).toBe(false);
    expect(
      container.querySelector('[data-testid="admission-locked-banner"]'),
    ).toBeNull();
    // Settling a parked submit as 'rejected' while s3 is visible must NOT lock
    // s2 on return (pins result.admission === 'unknown' on the parked branch).
    // s3 表示中に駐車中の送信が 'rejected' で決着しても、s2 に戻ったときロックしてはならない
    // （駐車分岐での result.admission === 'unknown' の条件を固定する）。
    await act(async () => {
      (captured.editor?.onSubmit as SubmitHandler)(
        'third in s2',
        undefined,
        undefined,
        vi.fn(),
        undefined,
      );
    });
    rerenderReact(container, <ChatSurface controller={s3} onError={onError} />);
    await act(async () => {
      resolveS2?.({ admission: 'rejected' });
    });
    rerenderReact(container, <ChatSurface controller={s2} onError={onError} />);
    expect(captured.editor?.submitDisabled).toBe(false);
    expect(
      container.querySelector('[data-testid="admission-locked-banner"]'),
    ).toBeNull();
  });

  // 【補足】停止（cancel）の結果エラーは「停止を要求したセッション」が表示中のときだけ報告し、
  // 別セッションへ切り替えた後に古い停止が決着しても、表示中のセッションには報告しないことを検証。
  // 未割り当ての新規チャット（''）からの切り替えや、'' に ID が割り当てられる場合も切り替えとして扱う。
  it('scopes cancel settlement errors to the session that requested the stop', async () => {
    let resolveS1Cancel: ((value: { admission: string }) => void) | undefined;
    const s1 = fakeController({
      sessionId: 's1',
      cancel: vi.fn(
        () =>
          new Promise<{ admission: string }>((resolve) => {
            resolveS1Cancel = resolve;
          }),
      ),
    });
    let rejectS2Cancel: ((reason: unknown) => void) | undefined;
    const s2 = fakeController({
      sessionId: 's2',
      cancel: vi.fn(
        () =>
          new Promise<{ admission: string }>((_resolve, reject) => {
            rejectS2Cancel = reject;
          }),
      ),
    });
    let resolveS3Cancel: ((value: { admission: string }) => void) | undefined;
    const s3 = fakeController({
      sessionId: 's3',
      cancel: vi.fn(
        () =>
          new Promise<{ admission: string }>((resolve) => {
            resolveS3Cancel = resolve;
          }),
      ),
    });
    const onError = vi.fn();
    const container = mountReact(
      <ChatSurface controller={s1} onError={onError} />,
    );
    await act(async () => {
      (captured.editor?.onCancel as () => void)();
    });
    // Switch s1 -> s2 before s1's cancel settles: s1's unconfirmed cancel must
    // not report on s2.
    // s1 の停止が決着する前に s1 -> s2 へ切り替える: s1 の未確認の停止を s2 で報告してはならない。
    rerenderReact(container, <ChatSurface controller={s2} onError={onError} />);
    await act(async () => {
      resolveS1Cancel?.({ admission: 'unknown' });
    });
    expect(onError).not.toHaveBeenCalled();
    // Start a cancel in s2, switch to s3, and reject s2's cancel: s3 stays silent.
    // s2 で停止を開始し、s3 へ切り替えて s2 の停止を reject させる: s3 は沈黙を保つ。
    await act(async () => {
      (captured.editor?.onCancel as () => void)();
    });
    rerenderReact(container, <ChatSurface controller={s3} onError={onError} />);
    await act(async () => {
      rejectS2Cancel?.(new Error('transport failed'));
    });
    expect(onError).not.toHaveBeenCalled();
    // Start a cancel in s3, round-trip s3 -> s1 -> s3, then settle s3's cancel
    // as 'rejected' while back on s3: s3 is active again and receives the error.
    // s3 で停止を開始し、s3 -> s1 -> s3 と往復してから、s3 に戻った状態で s3 の停止を 'rejected' で決着させる:
    // s3 が再び表示中なので、s3 がエラーを受け取る。
    await act(async () => {
      (captured.editor?.onCancel as () => void)();
    });
    rerenderReact(container, <ChatSurface controller={s1} onError={onError} />);
    rerenderReact(container, <ChatSurface controller={s3} onError={onError} />);
    await act(async () => {
      resolveS3Cancel?.({ admission: 'rejected' });
    });
    expect(onError).toHaveBeenCalledTimes(1);
    onError.mockClear();
    // Start a cancel in an unallocated '' new chat, switch '' -> s1 -> '' (a
    // brand-new '' chat), then settle the abandoned '' cancel as 'unknown':
    // the rotated owner token keeps the brand-new '' chat silent.
    // 未割り当ての '' 新規チャットで停止を開始し、'' -> s1 -> ''（真新しい '' チャット）と切り替えてから、
    // 置き去りの '' の停止を 'unknown' で決着させる: 更新されたオーナートークンにより、真新しい '' チャットは沈黙を保つ。
    let resolveUnallocCancel:
      | ((value: { admission: string }) => void)
      | undefined;
    const unalloc1 = fakeController({
      sessionId: '',
      cancel: vi.fn(
        () =>
          new Promise<{ admission: string }>((resolve) => {
            resolveUnallocCancel = resolve;
          }),
      ),
    });
    rerenderReact(
      container,
      <ChatSurface controller={unalloc1} onError={onError} />,
    );
    await act(async () => {
      (captured.editor?.onCancel as () => void)();
    });
    rerenderReact(container, <ChatSurface controller={s1} onError={onError} />);
    const unalloc2 = fakeController({ sessionId: '' });
    rerenderReact(
      container,
      <ChatSurface controller={unalloc2} onError={onError} />,
    );
    await act(async () => {
      resolveUnallocCancel?.({ admission: 'unknown' });
    });
    expect(onError).not.toHaveBeenCalled();
    // An unallocated '' chat that stays active (no switch) must still report
    // both an unconfirmed cancel and a rejected cancel transport (R1-2).
    // 表示中のまま（切り替え無し）の未割り当て '' チャットでは、未確認の停止と、停止の通信失敗（reject）の
    // 両方を引き続き報告しなければならない（R1-2）。
    const activeUnallocUnknown = fakeController({
      sessionId: '',
      cancel: vi.fn(async () => ({
        admission: 'unknown',
        target: { sessionId: '' },
      })),
    });
    rerenderReact(
      container,
      <ChatSurface controller={activeUnallocUnknown} onError={onError} />,
    );
    await act(async () => {
      (captured.editor?.onCancel as () => void)();
    });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[1]).toBe('localized:chat.stopNotConfirmed');
    onError.mockClear();
    const activeUnallocThrow = fakeController({
      sessionId: '',
      cancel: vi.fn(async () => {
        throw new Error('stop transport error');
      }),
    });
    rerenderReact(
      container,
      <ChatSurface controller={activeUnallocThrow} onError={onError} />,
    );
    await act(async () => {
      (captured.editor?.onCancel as () => void)();
    });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[1]).toBe('localized:chat.stopNotConfirmed');
    onError.mockClear();
    // R2-4: any transition out of an unallocated '' chat ('' -> 'abc',
    // including a mid-flight session allocation) is treated as a session
    // switch, so an in-flight cancel started under '' stays silent.
    // R2-4: 未割り当ての '' チャットから出る遷移はすべて（'' -> 'abc' のように途中でセッション ID が割り当てられる場合も含め）
    // セッション切り替えとして扱う。よって '' のときに開始した処理中の停止は沈黙を保つ。
    let resolveAllocCancel:
      | ((value: { admission: string }) => void)
      | undefined;
    const unallocToAlloc = fakeController({
      sessionId: '',
      cancel: vi.fn(
        () =>
          new Promise<{ admission: string }>((resolve) => {
            resolveAllocCancel = resolve;
          }),
      ),
    });
    rerenderReact(
      container,
      <ChatSurface controller={unallocToAlloc} onError={onError} />,
    );
    await act(async () => {
      (captured.editor?.onCancel as () => void)();
    });
    const allocated = fakeController({ sessionId: 'abc' });
    rerenderReact(
      container,
      <ChatSurface controller={allocated} onError={onError} />,
    );
    await act(async () => {
      resolveAllocCancel?.({ admission: 'unknown' });
    });
    expect(onError).not.toHaveBeenCalled();
  });

  // 【補足】同じセッション内でも、停止の結果エラーは「停止を要求したターン（turnId）」がまだ有効なときだけ報告することを検証。
  // 停止の応答が遅れている間に次のターンへ進んだ場合、古い停止の失敗を新しいターンのエラーとして出さないため。
  // 否定ケース（報告しない）3 つと肯定ケース（報告する）、セッション往復、submitting 中の停止を順に確認する。
  it('scopes cancel settlement errors to the active turn within the same session', async () => {
    const onError = vi.fn();
    // Negative 1: same session S, T1 stop delayed, S advances to T2 -> no error against T2.
    // 否定ケース 1: 同じセッション S で、T1 の停止が遅れ、S が T2 へ進んだ -> T2 に対してエラーを出さない。
    let resolveT1Cancel:
      | ((value: {
          admission: string;
          target: { sessionId: string; turnId?: string };
        }) => void)
      | undefined;
    const s1T1 = fakeController({
      sessionId: 's1',
      activeTurnId: 't1',
      cancel: vi.fn(
        () =>
          new Promise<{
            admission: string;
            target: { sessionId: string; turnId?: string };
          }>((resolve) => {
            resolveT1Cancel = resolve;
          }),
      ),
    });
    const container = mountReact(
      <ChatSurface controller={s1T1} onError={onError} />,
    );
    await act(async () => {
      (captured.editor?.onCancel as () => void)();
    });
    // Swap to a second controller snapshot with the same sessionId but newer activeTurnId.
    // 同じ sessionId で、より新しい activeTurnId を持つ 2 つ目の controller スナップショットに差し替える。
    let rejectT2Cancel: ((reason: unknown) => void) | undefined;
    const s1T2 = fakeController({
      sessionId: 's1',
      activeTurnId: 't2',
      cancel: vi.fn(
        () =>
          new Promise<{ admission: string }>((_resolve, reject) => {
            rejectT2Cancel = reject;
          }),
      ),
    });
    rerenderReact(
      container,
      <ChatSurface controller={s1T2} onError={onError} />,
    );
    await act(async () => {
      resolveT1Cancel?.({
        admission: 'unknown',
        target: { sessionId: 's1', turnId: 't1' },
      });
    });
    expect(onError).not.toHaveBeenCalled();

    // Negative 2: same session S, T2 stop throws after S advances to idle (activeTurnId undefined).
    // 否定ケース 2: 同じセッション S で、S が idle（activeTurnId が undefined）に進んだ後に T2 の停止が例外を投げる。
    await act(async () => {
      (captured.editor?.onCancel as () => void)();
    });
    const s1Idle = fakeController({ sessionId: 's1', activeTurnId: undefined });
    rerenderReact(
      container,
      <ChatSurface controller={s1Idle} onError={onError} />,
    );
    await act(async () => {
      rejectT2Cancel?.(new Error('delayed stop throw'));
    });
    expect(onError).not.toHaveBeenCalled();

    // Negative 3: result.target.turnId identifies t1 when dispatch had no activeTurnId,
    // and S is now idle (activeTurnId undefined) -> silent (pins resultTurnId ?? cancelTurnId).
    // 否定ケース 3: 送信時に activeTurnId が無くても result.target.turnId が t1 を示し、S は今 idle（activeTurnId が undefined）
    // -> 沈黙する（`resultTurnId ?? cancelTurnId` の優先順位を固定する）。
    let resolveResultTagged:
      | ((value: {
          admission: string;
          target: { sessionId: string; turnId?: string };
        }) => void)
      | undefined;
    const s1UnknownDispatch = fakeController({
      sessionId: 's1',
      activeTurnId: undefined,
      cancel: vi.fn(
        () =>
          new Promise<{
            admission: string;
            target: { sessionId: string; turnId?: string };
          }>((resolve) => {
            resolveResultTagged = resolve;
          }),
      ),
    });
    rerenderReact(
      container,
      <ChatSurface controller={s1UnknownDispatch} onError={onError} />,
    );
    await act(async () => {
      (captured.editor?.onCancel as () => void)();
    });
    rerenderReact(
      container,
      <ChatSurface controller={s1Idle} onError={onError} />,
    );
    await act(async () => {
      resolveResultTagged?.({
        admission: 'rejected',
        target: { sessionId: 's1', turnId: 't1' },
      });
    });
    expect(onError).not.toHaveBeenCalled();

    // Positive: same session S and same turn T3 still active -> reports on both
    // unknown settlement and thrown transport.
    // 肯定ケース: 同じセッション S で同じターン T3 がまだ有効 -> unknown での決着と、通信の例外の両方を報告する。
    const s1T3Unknown = fakeController({
      sessionId: 's1',
      activeTurnId: 't3',
      cancel: vi.fn(async () => ({
        admission: 'unknown',
        target: { sessionId: 's1', turnId: 't3' },
      })),
    });
    rerenderReact(
      container,
      <ChatSurface controller={s1T3Unknown} onError={onError} />,
    );
    await act(async () => {
      (captured.editor?.onCancel as () => void)();
    });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[1]).toBe('localized:chat.stopNotConfirmed');
    onError.mockClear();

    const s1T3Throw = fakeController({
      sessionId: 's1',
      activeTurnId: 't3',
      cancel: vi.fn(async () => {
        throw new Error('stop transport error');
      }),
    });
    rerenderReact(
      container,
      <ChatSurface controller={s1T3Throw} onError={onError} />,
    );
    await act(async () => {
      (captured.editor?.onCancel as () => void)();
    });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[1]).toBe('localized:chat.stopNotConfirmed');
    onError.mockClear();

    // Round-trip S1(T4) -> S2 -> S1(T5): returning to S1 after T5 started stays silent;
    // returning to S1 while T4 is still active reports.
    // 往復 S1(T4) -> S2 -> S1(T5): T5 開始後に S1 へ戻った場合は沈黙し、T4 がまだ有効なまま S1 に戻った場合は報告する。
    let resolveT4Cancel:
      | ((value: {
          admission: string;
          target: { sessionId: string; turnId?: string };
        }) => void)
      | undefined;
    const s1T4 = fakeController({
      sessionId: 's1',
      activeTurnId: 't4',
      cancel: vi.fn(
        () =>
          new Promise<{
            admission: string;
            target: { sessionId: string; turnId?: string };
          }>((resolve) => {
            resolveT4Cancel = resolve;
          }),
      ),
    });
    const s2 = fakeController({ sessionId: 's2', activeTurnId: 'other' });
    const s1T5 = fakeController({ sessionId: 's1', activeTurnId: 't5' });
    rerenderReact(
      container,
      <ChatSurface controller={s1T4} onError={onError} />,
    );
    await act(async () => {
      (captured.editor?.onCancel as () => void)();
    });
    rerenderReact(container, <ChatSurface controller={s2} onError={onError} />);
    rerenderReact(
      container,
      <ChatSurface controller={s1T5} onError={onError} />,
    );
    await act(async () => {
      resolveT4Cancel?.({
        admission: 'unknown',
        target: { sessionId: 's1', turnId: 't4' },
      });
    });
    expect(onError).not.toHaveBeenCalled();

    let resolveT5Cancel:
      | ((value: {
          admission: string;
          target: { sessionId: string; turnId?: string };
        }) => void)
      | undefined;
    const s1T5Pending = fakeController({
      sessionId: 's1',
      activeTurnId: 't5',
      cancel: vi.fn(
        () =>
          new Promise<{
            admission: string;
            target: { sessionId: string; turnId?: string };
          }>((resolve) => {
            resolveT5Cancel = resolve;
          }),
      ),
    });
    rerenderReact(
      container,
      <ChatSurface controller={s1T5Pending} onError={onError} />,
    );
    await act(async () => {
      (captured.editor?.onCancel as () => void)();
    });
    rerenderReact(container, <ChatSurface controller={s2} onError={onError} />);
    // Return to s1 with a fresh controller instance carrying the preserved
    // activeTurnId ('t5'), matching useDaemonChatController's seeded rebuild.
    // 保持されていた activeTurnId（'t5'）を持つ新しい controller インスタンスで s1 に戻る。
    // useDaemonChatController が初期値を引き継いで作り直す動作に合わせている。
    const s1T5Returned = fakeController({
      sessionId: 's1',
      activeTurnId: 't5',
    });
    rerenderReact(
      container,
      <ChatSurface controller={s1T5Returned} onError={onError} />,
    );
    await act(async () => {
      resolveT5Cancel?.({
        admission: 'unknown',
        target: { sessionId: 's1', turnId: 't5' },
      });
    });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[1]).toBe('localized:chat.stopNotConfirmed');
    onError.mockClear();

    // R2-1: a stop pressed while submitting (no dispatch turnId, no stamped
    // result turnId) must still report if the turn is admitted before the stop
    // settles.
    // R2-1: 送信中（submitting）に押された停止（送信時の turnId も、結果に付与された turnId も無い）でも、
    // 停止が決着する前にそのターンが受理されたなら、報告しなければならない。
    let resolveSubmittingCancel:
      | ((value: { admission: string; target: { sessionId: string } }) => void)
      | undefined;
    const s1Submitting = fakeController({
      sessionId: 's1',
      activeTurnId: undefined,
      cancel: vi.fn(
        () =>
          new Promise<{ admission: string; target: { sessionId: string } }>(
            (resolve) => {
              resolveSubmittingCancel = resolve;
            },
          ),
      ),
    });
    rerenderReact(
      container,
      <ChatSurface controller={s1Submitting} onError={onError} />,
    );
    await act(async () => {
      (captured.editor?.onCancel as () => void)();
    });
    const s1AdmittedP6 = fakeController({
      sessionId: 's1',
      activeTurnId: 'p6',
    });
    rerenderReact(
      container,
      <ChatSurface controller={s1AdmittedP6} onError={onError} />,
    );
    await act(async () => {
      resolveSubmittingCancel?.({
        admission: 'unknown',
        target: { sessionId: 's1' },
      });
    });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[1]).toBe('localized:chat.stopNotConfirmed');
  });

  // 【補足】React の並行レンダリング（concurrent rendering）に関するテスト（R2-5 / P2）。
  // startTransition + Suspense で「s2 への切り替えの描画が実行されたが、画面には確定（commit）されずに破棄された」
  // 状態を作り、その間に s1 の停止が決着したら、画面上の s1 に対して報告されることを検証する。
  // 描画中に更新される値ではなく、commit 時に記録した値（useLayoutEffect）で判定していることを固定する。
  // 後半では、アンマウント後に決着した停止は報告しないことも確認する。
  it('reports a cancel error against the committed session when an incoming switch render is discarded before commit and stays silent after unmount (R2-5 / P2)', async () => {
    const onError = vi.fn();
    let resolveS1Cancel:
      | ((value: {
          admission: string;
          target: { sessionId: string; turnId?: string };
        }) => void)
      | undefined;
    const s1 = fakeController({
      sessionId: 's1',
      activeTurnId: 't1',
      cancel: vi.fn(
        () =>
          new Promise<{
            admission: string;
            target: { sessionId: string; turnId?: string };
          }>((resolve) => {
            resolveS1Cancel = resolve;
          }),
      ),
    });
    let resolveS2Cancel:
      | ((value: {
          admission: string;
          target: { sessionId: string; turnId?: string };
        }) => void)
      | undefined;
    const s2 = fakeController({
      sessionId: 's2',
      activeTurnId: 't2',
      cancel: vi.fn(
        () =>
          new Promise<{
            admission: string;
            target: { sessionId: string; turnId?: string };
          }>((resolve) => {
            resolveS2Cancel = resolve;
          }),
      ),
    });
    // 【補足】SuspendingSibling は pendingSuspense が設定されている間 Promise を throw して Suspense を発動させる
    // （React では Promise を throw すると「データ待ち」として描画を中断する）。
    // TransitionHost は startTransition で controller を切り替える。トランジション中の更新は中断・破棄されうる。
    let pendingSuspense: Promise<void> | null = null;
    function SuspendingSibling() {
      if (pendingSuspense) {
        throw pendingSuspense;
      }
      return null;
    }
    let switchTo: ((next: SessionChatController) => void) | undefined;
    function TransitionHost() {
      const [active, setActive] = useState<SessionChatController>(s1);
      switchTo = (next) => {
        startTransition(() => {
          setActive(next);
        });
      };
      return (
        <Suspense fallback={null}>
          <ChatSurface controller={active} onError={onError} />
          <SuspendingSibling />
        </Suspense>
      );
    }
    mountReact(<TransitionHost />);
    await act(async () => {
      (captured.editor?.onCancel as () => void)();
    });
    // Start a concurrent transition to s2 while a sibling suspends:
    // ChatSurface's render body runs with s2 (updating render-time refs),
    // React discards that render without committing the fallback, and s1
    // remains the committed tree on screen. Settling s1's cancel as 'unknown'
    // during this window must still report chat.stopNotConfirmed (pins
    // commit-time refs — R2-5).
    //
    // 日本語
    // 兄弟コンポーネントがサスペンドしている間に s2 への並行トランジションを開始する:
    // ChatSurface の描画本体は s2 で実行される（描画時に更新される ref も更新される）が、React はフォールバックを
    // commit せずにその描画を破棄し、画面上は s1 が確定済みのツリーとして残る。この間に s1 の停止を 'unknown' で
    // 決着させても、chat.stopNotConfirmed を報告しなければならない（commit 時の ref を使うことを固定する — R2-5）。
    let resolveSuspense!: () => void;
    pendingSuspense = new Promise<void>((resolve) => {
      resolveSuspense = resolve;
    });
    await act(async () => {
      switchTo?.(s2);
    });
    // Confirm the discarded render actually ran ChatSurface with s2 while s1
    // stayed committed on screen.
    // 破棄された描画が実際に s2 で ChatSurface を実行し、その間 s1 が画面上で確定状態のままだったことを確認する。
    expect(captured.editor?.sessionId).toBe('s2');
    await act(async () => {
      resolveS1Cancel?.({
        admission: 'unknown',
        target: { sessionId: 's1', turnId: 't1' },
      });
    });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[1]).toBe('localized:chat.stopNotConfirmed');
    onError.mockClear();
    // Commit s2, start a cancel on s2, then unmount before it settles: a
    // settlement after unmount must stay silent (P2).
    // s2 を確定させ、s2 で停止を開始してから、決着前にアンマウントする: アンマウント後の決着は沈黙しなければならない（P2）。
    pendingSuspense = null;
    await act(async () => {
      resolveSuspense();
    });
    expect(captured.editor?.sessionId).toBe('s2');
    await act(async () => {
      (captured.editor?.onCancel as () => void)();
    });
    cleanupReact();
    await act(async () => {
      resolveS2Cancel?.({
        admission: 'unknown',
        target: { sessionId: 's2', turnId: 't2' },
      });
    });
    expect(onError).not.toHaveBeenCalled();
  });

  // 【補足】切り替えの描画が commit 前に破棄されても、駐車済みの送信中ラッチが失われないことを検証（R1-4）。
  it('preserves a parked in-flight latch when the switch render is discarded before commit (R1-4)', async () => {
    let resolveS1: ((value: { admission: string }) => void) | undefined;
    const s1 = fakeController({
      sessionId: 's1',
      submit: vi.fn(
        () =>
          new Promise<{ admission: string }>((resolve) => {
            resolveS1 = resolve;
          }),
      ),
    });
    const s2 = fakeController({ sessionId: 's2' });
    let pendingSuspense: Promise<void> | null = null;
    function SuspendingSibling() {
      if (pendingSuspense) {
        throw pendingSuspense;
      }
      return null;
    }
    const container = mountReact(
      <Suspense fallback={null}>
        <ChatSurface controller={s1} />
        <SuspendingSibling />
      </Suspense>,
    );
    const s1Commit = vi.fn();
    await act(async () => {
      (captured.editor?.onSubmit as SubmitHandler)(
        'in s1',
        undefined,
        undefined,
        s1Commit,
        undefined,
      );
    });
    expect(captured.editor?.submitDisabled).toBe(true);
    // Switch to s2 on a render whose sibling suspends so React discards the
    // uncommitted state update after ChatSurface has run its render body, then
    // resolve the suspension so React retries the s1 -> s2 render. Without
    // gating the ref park/restore on refOwnerRef, the retry re-enters with
    // lockOwner === 's1' and submitInFlightRef.current === false and deletes
    // s1's parked entry.
    //
    // 日本語
    // 兄弟がサスペンドする描画で s2 へ切り替え、ChatSurface が描画本体を実行した後に React が未確定の状態更新を
    // 破棄するようにする。その後サスペンドを解消して、React に s1 -> s2 の描画を再試行させる。
    // ref の駐車・復元を refOwnerRef で制御していないと、再試行時に lockOwner === 's1' かつ
    // submitInFlightRef.current === false の状態で入り直し、s1 の駐車エントリを削除してしまう。
    let resolveSuspense!: () => void;
    pendingSuspense = new Promise<void>((resolve) => {
      resolveSuspense = resolve;
    });
    rerenderReact(
      container,
      <Suspense fallback={null}>
        <ChatSurface controller={s2} />
        <SuspendingSibling />
      </Suspense>,
    );
    pendingSuspense = null;
    await act(async () => {
      resolveSuspense();
    });
    expect(captured.editor?.sessionId).toBe('s2');
    expect(captured.editor?.submitDisabled).toBe(false);
    // Switch back to s1 while s1's submit is still in flight: s1's parked
    // in-flight latch must still be intact, blocking a duplicate send.
    // s1 の送信がまだ処理中のうちに s1 へ戻る: s1 の駐車された送信中ラッチは無傷のままで、重複送信を防がなければならない。
    rerenderReact(
      container,
      <Suspense fallback={null}>
        <ChatSurface controller={s1} />
        <SuspendingSibling />
      </Suspense>,
    );
    expect(captured.editor?.submitDisabled).toBe(true);
    await act(async () => {
      (captured.editor?.onSubmit as SubmitHandler)(
        'duplicate in s1',
        undefined,
        undefined,
        vi.fn(),
        undefined,
      );
    });
    expect(s1.submit).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveS1?.({ admission: 'accepted' });
    });
    expect(s1Commit).toHaveBeenCalledTimes(1);
    expect(captured.editor?.submitDisabled).toBe(false);
  });

  // 【補足】ホスト連携機能（セッションビューポート、ワークスペース機能、ツールバー操作）は既定で無効（閉じた状態）で、
  // 明示的に有効化したときだけ子へ渡ること、approvalDisabled が質問カードにも効くことを検証。
  it('defaults host-context integrations closed and forwards opt-in flags and approvalDisabled to AskUserQuestion', () => {
    const question = permissionRequest('q-disabled');
    const controller = fakeController({
      pendingQuestions: [{ id: 'q-disabled', request: question }],
    });
    const container = mountReact(
      <ChatSurface controller={controller} approvalDisabled />,
    );
    expect(captured.transcript?.sessionViewportEnabled).toBe(false);
    expect(captured.editor?.workspaceFeaturesEnabled).toBe(false);
    expect(captured.editor?.visibleToolbarActions).toEqual([]);
    expect(captured.question?.disabled).toBe(true);

    rerenderReact(
      container,
      <ChatSurface
        controller={controller}
        approvalDisabled={false}
        sessionViewportEnabled
        workspaceFeaturesEnabled
        visibleToolbarActions={['model', 'voice']}
      />,
    );
    expect(captured.transcript?.sessionViewportEnabled).toBe(true);
    expect(captured.editor?.workspaceFeaturesEnabled).toBe(true);
    expect(captured.editor?.visibleToolbarActions).toEqual(['model', 'voice']);
    expect(captured.question?.disabled).toBe(false);
  });

  // 【補足】Managed（管理型ホスト）向けの差し込み口（seam）がすべて配線されていることを検証:
  // 会話ログのクラス・props、決定カードのラッパー（testid・クラス・ヘッダー・フッター）、質問カードの下書き・送信無効化、
  // 入力欄の上書き（クラス、送信・停止、composerProps、フッター）、および入力欄の非表示。
  it('forwards Managed host seams for transcript, decision wrapper, AskUserQuestion draft/submitDisabled, and composer overrides', () => {
    const question = permissionRequest('q-managed');
    const onDraftChange = vi.fn();
    const onComposerSubmit = vi.fn(() => false as const);
    const controller = fakeController({
      sessionId: 'managed-s1',
      phase: 'failed',
      pendingQuestions: [{ id: 'q-managed', request: question }],
    });
    const container = mountReact(
      <ChatSurface
        controller={controller}
        transcriptClassName="custom-transcript"
        transcriptProps={{ hideSessionTimeline: true }}
        decisionTestId="managed-approval"
        decisionClassName="custom-decision"
        decisionHeader={<div data-testid="dec-hdr">Header</div>}
        decisionFooter={<div data-testid="dec-ftr">Footer</div>}
        askUserInitialDraft={{ q1: { optionIds: [], text: 'draft' } }}
        askUserOnDraftChange={onDraftChange}
        askUserSubmitDisabled
        hideComposerWhenCardActive={false}
        composerClassName="custom-composer"
        composerCancelEnabled
        onComposerSubmit={onComposerSubmit}
        composerProps={{
          sessionId: undefined,
          isRunning: true,
          dialogOpen: false,
          placeholderText: 'Custom placeholder',
        }}
        composerFooter={<div data-testid="cmp-ftr">Queue</div>}
      />,
    );
    expect(container.querySelector('.custom-transcript')).not.toBeNull();
    expect(captured.transcript?.hideSessionTimeline).toBe(true);
    expect(container.querySelector('.custom-decision')).not.toBeNull();
    expect(
      container.querySelector('[data-testid="managed-approval"]'),
    ).not.toBeNull();
    expect(container.querySelector('[data-testid="dec-hdr"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="dec-ftr"]')).not.toBeNull();
    expect(captured.question?.initialDraft).toEqual({
      q1: { optionIds: [], text: 'draft' },
    });
    expect(captured.question?.onDraftChange).toBe(onDraftChange);
    expect(captured.question?.submitDisabled).toBe(true);
    // hideComposerWhenCardActive=false keeps composer visible alongside card
    // without appending the hidden utility class to the custom wrapper class.
    // hideComposerWhenCardActive=false のときは、カードと並べて入力欄を表示したままにし、
    // カスタムのラッパークラスに非表示用ユーティリティクラスを追加しない。
    const composerWrapper = container.querySelector('.custom-composer');
    expect(composerWrapper).not.toBeNull();
    expect(composerWrapper?.className).toBe('custom-composer');
    expect(captured.editor?.dialogOpen).toBe(false);
    expect(captured.editor?.sessionId).toBeUndefined();
    expect(captured.editor?.isRunning).toBe(true);
    expect(captured.editor?.onCancel).toBeTypeOf('function');
    expect(captured.editor?.placeholderText).toBe('Custom placeholder');
    expect(container.querySelector('[data-testid="cmp-ftr"]')).not.toBeNull();
    const onSubmit = captured.editor?.onSubmit as SubmitHandler;
    expect(onSubmit('hi', undefined, undefined)).toBe(false);
    expect(onComposerSubmit).toHaveBeenCalledTimes(1);

    // composerCancelEnabled=false suppresses isRunning and onCancel;
    // composerVisible=false unmounts the composer region.
    // composerCancelEnabled=false は isRunning と onCancel を抑止する。
    // composerVisible=false は入力欄の領域ごとアンマウントする。
    rerenderReact(
      container,
      <ChatSurface
        controller={controller}
        composerCancelEnabled={false}
        composerProps={{ isRunning: true }}
      />,
    );
    expect(captured.editor?.isRunning).toBe(false);
    expect(captured.editor?.onCancel).toBeUndefined();

    rerenderReact(
      container,
      <ChatSurface controller={controller} composerVisible={false} />,
    );
    expect(container.querySelector('[data-testid="chat-editor"]')).toBeNull();
  });

  // 【補足】会話ログへの ref 転送、フッターのクラス、エディター非表示時の入力欄ステータスの扱い、
  // phase からの応答中判定、質問カードを pendingApproval（ツール承認）に含めないこと、onComposerCancel の上書きを検証。
  it('supports transcriptRef, footerClassName, composerEditorVisible, controller-derived isResponding, and excludes questions from TranscriptViewport.pendingApproval', () => {
    captured.transcriptScrollToBottom.mockClear();
    const transcriptRef = { current: null as MessageListHandle | null };
    const questionRequest = permissionRequest('q-only');
    const controller = fakeController({
      phase: 'running',
      pendingApprovals: [],
      pendingQuestions: [{ id: 'q-only', request: questionRequest }],
    });

    const container = mountReact(
      <ChatSurface
        controller={controller}
        transcriptRef={transcriptRef}
        footerClassName="custom-footer"
        composerEditorVisible={false}
        composerStatus={<div data-testid="ro-status">status</div>}
        composerFooter={<div data-testid="ro-footer">footer</div>}
      />,
    );

    // transcriptRef forwards to TranscriptViewport handle.
    // transcriptRef は TranscriptViewport のハンドル（scrollToBottom 等）へ転送される。
    transcriptRef.current?.scrollToBottom();
    expect(captured.transcriptScrollToBottom).toHaveBeenCalledTimes(1);

    // controller.phase drives TranscriptViewport.isResponding directly.
    // controller.phase がそのまま TranscriptViewport.isResponding を決める。
    expect(captured.transcript?.isResponding).toBe(true);

    // AskUserQuestion is not a tool approval: pendingApproval stays null while
    // approvalOverlayActive remains true.
    // AskUserQuestion はツールの承認ではない: approvalOverlayActive は true のままでも、pendingApproval は null のまま。
    expect(captured.transcript?.pendingApproval).toBeNull();
    expect(captured.transcript?.approvalOverlayActive).toBe(true);

    // footerClassName wraps the bottom stack (decision card + composer block).
    // footerClassName は画面下部のまとまり（決定カード＋入力欄ブロック）を包む要素に付く。
    const footerEl = container.querySelector('.custom-footer');
    expect(footerEl).not.toBeNull();
    expect(
      footerEl?.querySelector('[data-testid="question-overlay"]'),
    ).not.toBeNull();
    expect(footerEl?.querySelector('[data-testid="ro-status"]')).not.toBeNull();

    // composerEditorVisible=false keeps composerStatus mounted inside the
    // approval-hidden wrapper while hiding ChatEditor and composerFooter.
    // composerEditorVisible=false では、ChatEditor と composerFooter は隠すが、composerStatus は
    // 承認時に隠れるラッパーの中にマウントされたまま残る。
    expect(
      container.querySelector('[data-testid="ro-status"]')?.parentElement
        ?.className,
    ).toContain('composerHidden');
    expect(container.querySelector('[data-testid="chat-editor"]')).toBeNull();
    expect(container.querySelector('[data-testid="ro-footer"]')).toBeNull();

    // Clearing the question unhides composerStatus while keeping the editor absent.
    // 質問が無くなると composerStatus の非表示が解除されるが、エディターは無いまま。
    rerenderReact(
      container,
      <ChatSurface
        controller={fakeController({
          phase: 'idle',
          pendingApprovals: [],
          pendingQuestions: [],
        })}
        footerClassName="custom-footer"
        composerEditorVisible={false}
        composerStatus={<div data-testid="ro-status">status</div>}
        composerFooter={<div data-testid="ro-footer">footer</div>}
      />,
    );
    expect(
      container.querySelector('[data-testid="ro-status"]')?.parentElement
        ?.className,
    ).not.toContain('composerHidden');
    expect(container.querySelector('[data-testid="chat-editor"]')).toBeNull();

    // onComposerCancel overrides controller.cancel() when supplied and stays
    // suppressed when composerCancelEnabled=false.
    // onComposerCancel が渡されたら controller.cancel() の代わりに使われ、composerCancelEnabled=false のときは抑止されたままになる。
    const onComposerCancel = vi.fn();
    const cancelSpy = vi.fn(async () => ({
      admission: 'accepted' as const,
      outcome: 'unsettled' as const,
      target: { sessionId: 's1' },
    }));
    rerenderReact(
      container,
      <ChatSurface
        controller={fakeController({ phase: 'running', cancel: cancelSpy })}
        onComposerCancel={onComposerCancel}
      />,
    );
    (captured.editor?.onCancel as (() => void) | undefined)?.();
    expect(onComposerCancel).toHaveBeenCalledTimes(1);
    expect(cancelSpy).not.toHaveBeenCalled();

    rerenderReact(
      container,
      <ChatSurface
        controller={fakeController({ phase: 'running', cancel: cancelSpy })}
        composerCancelEnabled={false}
        onComposerCancel={onComposerCancel}
      />,
    );
    expect(captured.editor?.onCancel).toBeUndefined();
  });

  // 【補足】承認の送信結果（unknown）が、セッション切り替え後やアンマウント後に遅れて届いた場合、
  // onConfirm 自体は reject する（カードを再操作可能に戻す）が、onError で画面に報告はしないことを検証。
  it('does not report a late approval rejection after switching sessions or unmounting', async () => {
    let resolveApproval!: (result: {
      admission: 'unknown';
      target: { sessionId: string; requestId: string };
    }) => void;
    const onError = vi.fn();
    const s1 = fakeController({
      sessionId: 's1',
      pendingApprovals: [
        { id: 'a1', status: 'pending', request: permissionRequest('a1') },
      ],
      respondApproval: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveApproval = resolve;
          }),
      ),
    });
    const s2 = fakeController({ sessionId: 's2' });

    const container = mountReact(
      <ChatSurface controller={s1} onError={onError} />,
    );
    const confirm = captured.approval?.onConfirm as (
      id: string,
      optionId: string,
    ) => Promise<void>;
    const pending = confirm('a1', 'submit');

    rerenderReact(container, <ChatSurface controller={s2} onError={onError} />);

    resolveApproval({
      admission: 'unknown',
      target: { sessionId: 's1', requestId: 'a1' },
    });
    await expect(pending).rejects.toThrow('localized:chat.approvalNotAccepted');
    expect(onError).not.toHaveBeenCalled();

    // Unmount arm: same session, but surface unmounts before rejection arrives.
    // アンマウントのケース: 同じセッションだが、拒否（unknown）が届く前に画面がアンマウントされる。
    let resolveUnmounted!: (result: {
      admission: 'unknown';
      target: { sessionId: string; requestId: string };
    }) => void;
    const s3 = fakeController({
      sessionId: 's3',
      pendingApprovals: [
        { id: 'a3', status: 'pending', request: permissionRequest('a3') },
      ],
      respondApproval: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveUnmounted = resolve;
          }),
      ),
    });
    mountReact(<ChatSurface controller={s3} onError={onError} />);
    const confirmUnmounted = captured.approval?.onConfirm as (
      id: string,
      optionId: string,
    ) => Promise<void>;
    const pendingUnmounted = confirmUnmounted('a3', 'submit');
    cleanupReact();
    resolveUnmounted({
      admission: 'unknown',
      target: { sessionId: 's3', requestId: 'a3' },
    });
    await expect(pendingUnmounted).rejects.toThrow(
      'localized:chat.approvalNotAccepted',
    );
    expect(onError).not.toHaveBeenCalled();
  });

  // 【補足】残りの差し込み口と細かな仕様をまとめて検証:
  // - transcriptContent で既定の会話ログを置き換えられる
  // - フッターの ref・style・ヘッダー・末尾要素（末尾要素は非表示ラッパーの外）
  // - decisionRef と、testid が重複しない承認オーバーレイ
  // - questionKeyboardActive が approvalKeyboardActive と独立して効く
  // - composerProps.dialogOpen との OR 結合、commands の参照同一性（メモ化）が保たれること
  it('supports transcriptContent, footer slots/ref/style, decisionRef, deduplicated approval-overlay testid, questionKeyboardActive, dialogOpen OR-combination, and memoized editorCommands', () => {
    captured.transcript = undefined;
    const footerRef = { current: null as HTMLDivElement | null };
    const decisionRef = { current: null as HTMLDivElement | null };
    const stableCommands = [
      { name: 'help', description: 'Show help', category: 'builtin' as const },
    ];
    const approvalReq = permissionRequest('a-main');
    const approvalController = fakeController({
      pendingApprovals: [
        { id: 'a-main', status: 'pending', request: approvalReq },
      ],
    });

    const container = mountReact(
      <ChatSurface
        controller={approvalController}
        transcriptContent={
          <div data-testid="custom-transcript-host">custom</div>
        }
        footerRef={footerRef}
        footerStyle={{ maxWidth: '720px' }}
        footerClassName="app-footer"
        footerHeader={<div data-testid="footer-header">top</div>}
        footerTrailing={<div data-testid="footer-trailing">bottom</div>}
        decisionRef={decisionRef}
        decisionClassName="app-approval"
        decisionTestId="approval-overlay"
        approvalKeyboardActive={true}
        questionKeyboardActive={false}
        commands={stableCommands}
      />,
    );

    // transcriptContent replaces default TranscriptViewport.
    // transcriptContent は既定の TranscriptViewport を置き換える。
    expect(
      container.querySelector('[data-testid="custom-transcript-host"]'),
    ).not.toBeNull();
    expect(captured.transcript).toBeUndefined();

    // footerRef, footerStyle, footerHeader, and footerTrailing attach on the
    // footer wrapper, with footerTrailing outside the composerHidden wrapper.
    // footerRef・footerStyle・footerHeader・footerTrailing はフッターのラッパーに付き、
    // footerTrailing は composerHidden のラッパーの外に置かれる。
    expect(footerRef.current).toBe(container.querySelector('.app-footer'));
    expect(footerRef.current?.style.maxWidth).toBe('720px');
    expect(
      footerRef.current?.querySelector('[data-testid="footer-header"]'),
    ).not.toBeNull();
    const trailingEl = footerRef.current?.querySelector(
      '[data-testid="footer-trailing"]',
    );
    expect(trailingEl).not.toBeNull();
    expect(trailingEl?.parentElement?.className).not.toContain(
      'composerHidden',
    );

    // decisionRef attaches to the single deduplicated approval-overlay wrapper.
    // decisionRef は、重複排除された 1 つの approval-overlay ラッパーに付く。
    const approvalOverlays = container.querySelectorAll(
      '[data-testid="approval-overlay"]',
    );
    expect(approvalOverlays).toHaveLength(1);
    expect(decisionRef.current).toBe(approvalOverlays[0]);

    // editorCommands preserves referential identity when commands is unchanged.
    // commands が変わらなければ editorCommands は参照の同一性を保つ（useMemo により同じ配列オブジェクトが渡る）。
    const firstCommands = captured.editor?.commands;
    expect(firstCommands).toEqual(stableCommands);

    // Switch to a question card: questionKeyboardActive overrides
    // approvalKeyboardActive independently, while commands stays referentially identical.
    // 質問カードに切り替える: questionKeyboardActive は approvalKeyboardActive とは独立して上書きし、
    // commands は参照が同一のままである。
    const questionController = fakeController({
      pendingApprovals: [],
      pendingQuestions: [
        { id: 'q-main', request: permissionRequest('q-main') },
      ],
    });
    rerenderReact(
      container,
      <ChatSurface
        controller={questionController}
        transcriptContent={
          <div data-testid="custom-transcript-host">custom</div>
        }
        footerRef={footerRef}
        footerStyle={{ maxWidth: '720px' }}
        footerClassName="app-footer"
        decisionRef={decisionRef}
        decisionClassName="app-approval"
        decisionTestId="approval-overlay"
        approvalKeyboardActive={true}
        questionKeyboardActive={false}
        commands={stableCommands}
      />,
    );
    expect(captured.question?.keyboardActive).toBe(false);
    expect(captured.editor?.commands).toBe(firstCommands);
    expect(decisionRef.current).toBe(
      container.querySelector('[data-testid="approval-overlay"]'),
    );

    // Even with no active card, composerProps.dialogOpen=true keeps ChatEditor
    // dialogOpen=true under hideComposerWhenCardActive=true.
    // 表示中のカードが無くても、composerProps.dialogOpen=true なら、hideComposerWhenCardActive=true の下で
    // ChatEditor の dialogOpen は true のままになる。
    rerenderReact(
      container,
      <ChatSurface
        controller={fakeController({
          pendingApprovals: [],
          pendingQuestions: [],
        })}
        transcriptContent={
          <div data-testid="custom-transcript-host">custom</div>
        }
        commands={stableCommands}
        composerProps={{ dialogOpen: true }}
      />,
    );
    expect(captured.editor?.dialogOpen).toBe(true);
    expect(captured.editor?.commands).toBe(firstCommands);
  });
});
