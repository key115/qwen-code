/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type ReactNode,
  type Ref,
} from 'react';
import type { CommandInfo, TodoItem } from '../adapters/types.js';
import type { MessageListHandle } from '../components/MessageList.js';
import {
  TranscriptViewport,
  type TranscriptViewportProps,
} from '../components/TranscriptViewport.js';
import { ToolApproval } from '../components/messages/ToolApproval.js';
import type { SessionContentGenerator } from '../components/messages/AssistantMessage.js';
import {
  AskUserQuestion,
  type AskUserQuestionDraft,
} from '../components/messages/AskUserQuestion.js';
import {
  ChatEditor,
  type ComposerToolbarAction,
} from '../components/ChatEditor.js';
import type { EditorHandle } from '../hooks/useComposerCore.js';
import { useI18n } from '../i18n.js';
import type { QuestionAnswer, SessionChatController } from './contract.js';
import styles from './ChatSurface.module.css';

// 【補足】このファイルの役割:
// バックエンド非依存のチャット列（会話ログ＋承認／質問カード＋入力欄）を描画する共通コンポーネント。
// - 入力は chat-core/contract.ts の SessionChatController（daemon 版・managed 版のどちらでもよい）。
// - 利用箇所: App.tsx（メインのチャット）、components/ChatPane.tsx（分割表示のペイン）、
//   components/managed/ManagedSessionsPage.tsx（managed セッション）。
// - 送信・キャンセル・承認・質問回答は controller のメソッドを呼び、その IntentResult（受理結果）を見て
//   エラー表示や入力欄のロックを行う。
// - ヘッダーやパネルなどページ固有の UI は「スロット」（ReactNode の props）として外から差し込む。

// 【補足】既定値用の空配列を定数にしておくことで、レンダーごとに新しい [] が作られて
// 子コンポーネントの再レンダーやメモ化の無効化を招くのを防ぐ。
const EMPTY_TOOLBAR_ACTIONS: readonly ComposerToolbarAction[] = [];

// 【補足】TranscriptViewport の props のうち、ChatSurface 自身が controller から決めて渡すもの。
// `Omit<T, K>` で T から K を除いた型を作り、外から渡せる追加 props（ChatSurfaceTranscriptProps）にする。
// これにより呼び出し側が誤って同じ props を上書きすることを型レベルで防ぐ。

type SurfaceOwnedTranscriptKeys =
  | 'ref'
  | 'messages'
  | 'pendingApproval'
  | 'approvalOverlayActive'
  | 'sessionViewportEnabled'
  | 'loadingTranscript'
  | 'isResponding'
  | 'sessionKey'
  | 'hasOlderHistory'
  | 'onLoadOlderHistory'
  | 'historyPaginationError'
  | 'loadingOlderHistory'
  | 'historyCapacityReached';

export type ChatSurfaceTranscriptProps = Omit<
  TranscriptViewportProps,
  SurfaceOwnedTranscriptKeys
>;

type ChatEditorComponentProps = ComponentProps<typeof ChatEditor>;

// 【補足】ChatEditor（入力欄）についても同様に、ChatSurface が管理する props を除いた型を作る。
// `ComponentProps<typeof ChatEditor>` はコンポーネントの props の型を取り出すユーティリティ型。
type SurfaceOwnedComposerKeys =
  | 'ref'
  | 'commands'
  | 'atWorkspaceCwd'
  | 'composerScopeKey'
  | 'workspaceFeaturesEnabled'
  | 'visibleToolbarActions'
  | 'submitDisabled'
  | 'onCancel'
  | 'onSubmit';

export type ChatSurfaceComposerProps = Omit<
  ChatEditorComponentProps,
  SurfaceOwnedComposerKeys
>;

export interface ChatSurfaceProps {
  readonly controller: SessionChatController;
  readonly className?: string;
  // Shell chrome and backend-specific panels stay with the owning page; the
  // surface owns only the chat column. Slots keep the kernel backend-neutral.
  // 日本語: シェルの外枠（chrome）やバックエンド固有のパネルは、それを持つページ側に残す。この
  // サーフェスが担当するのはチャット列だけ。スロットにすることで中核部分をバックエンド非依存に保つ。
  readonly header?: ReactNode;
  readonly panels?: ReactNode;
  readonly footerRef?: Ref<HTMLDivElement>;
  readonly footerStyle?: CSSProperties;
  readonly footerClassName?: string;
  readonly footerHeader?: ReactNode;
  readonly footerTrailing?: ReactNode;
  // Optional host-rendered transcript subtree (e.g. App's memoized
  // streaming-tail LiveMessageList + ConversationSearch). When omitted,
  // ChatSurface renders TranscriptViewport directly.
  // 日本語: ホストが描画する会話ログ部分（任意）。例: App のメモ化されたストリーミング末尾用
  // LiveMessageList ＋ ConversationSearch。省略時は ChatSurface が TranscriptViewport を直接描画する。
  readonly transcriptContent?: ReactNode;
  readonly transcriptClassName?: string;
  readonly transcriptRef?: Ref<MessageListHandle>;
  readonly transcriptProps?: ChatSurfaceTranscriptProps;
  // The composer status stack / usage stats need richer facts than the current
  // conservative statusFacts; the owning page supplies them until parity lands.
  // 日本語: 入力欄のステータス表示や使用量統計には、現在の控えめな statusFacts より詳しい情報が要る。
  // 機能が揃うまでは、所有ページ側がそれらを渡す。
  readonly composerStatus?: ReactNode;
  readonly composerFooter?: ReactNode;
  // Localized transcript-unavailable UI (recovery actions are page-specific).
  // 日本語: 会話ログを表示できないときの（翻訳済みの）UI。復旧操作はページごとに異なるため外から渡す。
  readonly transcriptError?: ReactNode;
  readonly commands?: readonly CommandInfo[];
  readonly onError?: (error: unknown, fallback: string) => void;
  // History pagination: all five members default to the controller's bound
  // facts and loader capability, while optional props let an owning page
  // override them when needed.
  // 日本語: 履歴のページング。5 つのメンバーはすべて既定では controller が持つ事実と読み込み機能を使い、
  // 必要なら所有ページが任意の props で上書きできる。
  readonly hasOlderHistory?: boolean;
  readonly onLoadOlderHistory?: (options?: {
    force?: boolean;
  }) => Promise<void>;
  readonly historyPaginationError?: boolean;
  readonly loadingOlderHistory?: boolean;
  readonly historyCapacityReached?: boolean;
  // Approval facts and focus/notification gating are computed by the owning
  // page (plan state, pane focus, background-tab policy), not derivable here.
  // 日本語: 承認に関する事実や、フォーカス・通知の可否は所有ページが計算する（プランの状態、
  // ペインのフォーカス、バックグラウンドタブの方針など）。ここでは導出できない。
  readonly decisionClassName?: string;
  readonly decisionTestId?: string;
  readonly decisionRef?: Ref<HTMLDivElement>;
  readonly decisionHeader?: ReactNode;
  readonly decisionFooter?: ReactNode;
  readonly approvalKey?: string;
  readonly approvalExtraDescriptionId?: string;
  readonly planTodos?: readonly TodoItem[];
  readonly planExecutionMode?: string;
  readonly approvalDisabled?: boolean;
  readonly approvalKeyboardActive?: boolean;
  readonly questionKeyboardActive?: boolean;
  readonly showBrowserNotifications?: boolean;
  // Page-supplied generator for the exec-command explain action; the contract
  // has no generator field, so each column's page supplies it (as App/ChatPane
  // do today, gated on the session_generation feature).
  // 日本語: exec コマンドの「説明」機能に使う生成関数はページが渡す。契約（contract）に生成関数の
  // フィールドは無いので、各列のページが渡す（現在の App/ChatPane と同様、session_generation 機能で有効化）。
  readonly generateContent?: SessionContentGenerator;
  // Question-card host customisation: the free-text label, draft persistence,
  // submit-only blocking, and the details escape hatch.
  // 日本語: 質問カードのホスト側カスタマイズ: 自由記述欄のラベル、下書きの保存、送信だけのブロック、
  // 詳細表示への逃げ道。
  readonly questionKey?: string;
  readonly askUserFreeTextLabel?: string;
  readonly askUserDetails?: () => void;
  readonly askUserInitialDraft?: AskUserQuestionDraft;
  readonly askUserOnDraftChange?: (draft: AskUserQuestionDraft) => void;
  readonly askUserSubmitDisabled?: boolean;
  // Whether an open decision card hides the composer (default true). Hosts
  // that allow queueing or inspecting the composer alongside pending actions
  // pass false.
  // 日本語: 決定カード（承認・質問）が開いているときに入力欄を隠すか（既定 true）。保留中の操作と並べて
  // 入力欄でキューに積んだり内容を確認したりできるホストは false を渡す。
  readonly hideComposerWhenCardActive?: boolean;
  // Composer draft scope for a new chat (no session id yet): the workspace cwd
  // and/or an explicit scope key, so the draft persists before a session exists.
  // 日本語: 新規チャット（まだセッション ID が無い）用の下書きのスコープ。ワークスペースの cwd や
  // 明示的なスコープキーを使い、セッションができる前から下書きが保存されるようにする。
  readonly atWorkspaceCwd?: string;
  readonly composerScopeKey?: string;
  // Page-supplied write block (e.g. rewind sync) folded into submitDisabled,
  // alongside the transcript-loading and in-flight-submit guards.
  // 日本語: ページが指定する書き込みブロック（例: rewind の同期中）。会話ログ読み込み中・送信中の
  // ガードと合わせて submitDisabled に畳み込まれる。
  readonly composerSubmitBlocked?: boolean;
  readonly composerClassName?: string;
  readonly composerVisible?: boolean;
  readonly composerEditorVisible?: boolean;
  readonly composerKey?: string;
  readonly composerRef?: Ref<EditorHandle>;
  readonly composerContainerRef?: Ref<HTMLDivElement>;
  readonly composerCancelEnabled?: boolean;
  readonly onComposerCancel?: () => void;
  readonly onComposerSubmit?: ChatEditorComponentProps['onSubmit'];
  readonly composerProps?: ChatSurfaceComposerProps;
  // Opt-in flags for host-context integrations (historical turn-navigation /
  // message-deletion viewport — requires pairing with
  // `transcriptProps.sessionViewportComponent`, workspace-backed composer
  // features, and explicit composer toolbar actions). All default closed/empty
  // so a non-daemon surface never crashes outside daemon providers or leaks an
  // ancestor daemon provider's session, workspace, or voice state when
  // co-mounted.
  //
  // 日本語
  // ホスト固有の連携を有効にするオプトインのフラグ（過去ターンのナビゲーション／メッセージ削除用の
  // ビューポート（`transcriptProps.sessionViewportComponent` との組み合わせが必要）、ワークスペース前提の
  // 入力欄機能、明示的な入力欄ツールバー操作）。すべて既定は無効／空なので、daemon 以外のサーフェスが
  // daemon の Provider の外でクラッシュしたり、同時にマウントされたときに祖先の daemon Provider の
  // セッション・ワークスペース・音声状態を漏らしたりしない。
  readonly sessionViewportEnabled?: boolean;
  readonly workspaceFeaturesEnabled?: boolean;
  readonly visibleToolbarActions?: readonly ComposerToolbarAction[];
}

/**
 * The backend-neutral chat column (unified chat surface, slice 2). It renders
 * every chat column from a {@link SessionChatController} view model and never
 * branches on `controller.kind`: a region renders only when its facts are
 * present. Backend-specific panels and chrome arrive as slots. Admission is not
 * establishment — the composer defers its draft commit to admission, while turn
 * and decision outcomes are reflected through the controller's observable state.
 *
 * 日本語
 * バックエンド非依存のチャット列（統合チャットサーフェスの第 2 段階）。すべてのチャット列を
 * {@link SessionChatController} というビューモデルから描画し、`controller.kind` で分岐することは無い。
 * 各領域は、その事実が存在するときだけ描画される。バックエンド固有のパネルや外枠はスロットとして渡される。
 * 受理は成立ではない — 入力欄は下書きの確定（クリア）を受理まで遅らせ、ターンや決定の結果は
 * controller の観測可能な状態を通じて反映される。
 */
export function ChatSurface({
  controller,
  className,
  header,
  panels,
  footerRef,
  footerStyle,
  footerClassName,
  footerHeader,
  footerTrailing,
  transcriptContent,
  transcriptClassName,
  transcriptRef,
  transcriptProps,
  composerStatus,
  composerFooter,
  transcriptError,
  commands = [],
  onError,
  hasOlderHistory,
  onLoadOlderHistory,
  historyPaginationError,
  loadingOlderHistory,
  historyCapacityReached,
  decisionClassName,
  decisionTestId,
  decisionRef,
  decisionHeader,
  decisionFooter,
  approvalKey,
  approvalExtraDescriptionId,
  planTodos,
  planExecutionMode,
  approvalDisabled,
  approvalKeyboardActive,
  questionKeyboardActive,
  showBrowserNotifications,
  generateContent,
  questionKey,
  askUserFreeTextLabel,
  askUserDetails,
  askUserInitialDraft,
  askUserOnDraftChange,
  askUserSubmitDisabled,
  hideComposerWhenCardActive = true,
  atWorkspaceCwd,
  composerScopeKey,
  composerSubmitBlocked,
  composerClassName,
  composerVisible = true,
  composerEditorVisible = true,
  composerKey,
  composerRef,
  composerContainerRef,
  composerCancelEnabled = true,
  onComposerCancel,
  onComposerSubmit,
  composerProps,
  sessionViewportEnabled = false,
  workspaceFeaturesEnabled = false,
  visibleToolbarActions = EMPTY_TOOLBAR_ACTIONS,
}: ChatSurfaceProps) {
  const { t } = useI18n();
  const activeApproval = controller.pendingApprovals.find(
    (approval) => approval.status === 'pending',
  );
  const activeQuestion = controller.pendingQuestions[0];
  const cardActive = Boolean(activeApproval || activeQuestion);
  // The controller's phase is a getter over a snapshot with no reactive source
  // here, so an attachment-bearing submit (no optimistic user echo) would not
  // re-render this surface until admission. Hold the in-flight latch locally so
  // the repeat-send guard arms synchronously on the first submit.
  // 日本語: controller の phase はここでは再描画のきっかけを持たないスナップショットへのゲッターなので、
  // 添付付きの送信（楽観的なユーザー発言の表示が無い）は受理されるまでこのサーフェスを再描画しない。
  // そこで送信中フラグをローカルに持ち、最初の送信で二重送信ガードが同期的に効くようにする。
  // 【補足】ref（即時に読める値）と state（再描画用）の 2 つを持つのは、同じイベント内での二重送信判定には
  // ref を、ボタンの無効化表示には state を使うため。
  const submitInFlightRef = useRef(false);
  const [submitInFlight, setSubmitInFlight] = useState(false);
  // An `unknown` admission means delivery is uncertain — the daemon may already
  // be running the prompt. Lock the payload (keep the draft, reject every submit
  // path) until the user explicitly acknowledges, mirroring the sibling surfaces.
  // 日本語: 受理が `unknown` ということは配送が不確か（daemon が既にプロンプトを実行しているかもしれない）。
  // ユーザーが明示的に確認するまで内容をロックする（下書きは残し、すべての送信経路を拒否する）。
  // 他のサーフェスと同じ振る舞い。
  const admissionLockedRef = useRef(false);
  const [admissionLocked, setAdmissionLocked] = useState(false);
  // Both latches belong to the session that armed them: on a session switch,
  // park the outgoing session's latches under its durable sessionId and restore
  // the incoming session's parked latches (defaulting to fresh) so a stale lock
  // never blocks another session while a round-trip switch back (A -> B -> A)
  // preserves A's in-flight guard, owner token, and unknown-admission lock.
  // An unallocated '' new chat has no durable session to return to and abandons
  // its latches on a switch. Track the live refs' owner in a ref (refOwnerRef)
  // separate from the React state (lockOwner): if React discards an uncommitted
  // render after the ref park/restore has run, the retry re-enters with
  // lockOwner rolled back while refOwnerRef already matches controller.sessionId,
  // so gating the ref mutation on refOwnerRef makes the transition idempotent
  // instead of overwriting or deleting the entry it just parked.
  //
  // 日本語
  // 2 つのラッチ（送信中フラグと受理不明ロック）は、それを立てたセッションに属する。セッション切り替え時は、
  // 去るセッションのラッチをその永続的な sessionId の下に退避（park）し、来るセッションの退避済みラッチを
  // 復元する（無ければ新規）。これにより古いロックが別セッションを妨げることはなく、A → B → A と往復しても
  // A の送信中ガード・所有者トークン・受理不明ロックが保たれる。未割り当ての '' の新規チャットは戻る先の
  // 永続セッションが無いので、切り替え時にラッチを捨てる。生きている ref の所有者は React の state（lockOwner）
  // とは別の ref（refOwnerRef）で追跡する: ref の退避／復元が走った後に React が未コミットのレンダーを破棄すると、
  // 再試行では lockOwner が巻き戻る一方で refOwnerRef は既に controller.sessionId と一致している。そのため
  // ref の変更を refOwnerRef で判定すれば遷移は冪等になり、直前に退避したエントリを上書き・削除せずに済む。
  //
  // 【補足】ownerTokenRef は「どの送信がどのセッションのものか」を識別するためのトークン（中身の無い {}）。
  // オブジェクトの参照同一性で比較するので、セッション切り替えのたびに新しいトークンを作れば
  // 古い送信の非同期結果を新しいセッションに誤って反映しない。
  // 下の if はレンダー中に state を更新する React の「前回の props からの派生 state」パターン。
  const ownerTokenRef = useRef({});
  const parkedLatchesRef = useRef<
    Map<string, { token: object; inFlight: boolean; admissionLocked: boolean }>
  >(new Map());
  const refOwnerRef = useRef(controller.sessionId);
  const [lockOwner, setLockOwner] = useState(controller.sessionId);
  if (
    refOwnerRef.current !== controller.sessionId ||
    lockOwner !== controller.sessionId
  ) {
    if (refOwnerRef.current !== controller.sessionId) {
      const prevOwner = refOwnerRef.current;
      if (prevOwner !== '') {
        if (submitInFlightRef.current || admissionLockedRef.current) {
          parkedLatchesRef.current.set(prevOwner, {
            token: ownerTokenRef.current,
            inFlight: submitInFlightRef.current,
            admissionLocked: admissionLockedRef.current,
          });
        } else {
          parkedLatchesRef.current.delete(prevOwner);
        }
      }
      const restored = parkedLatchesRef.current.get(controller.sessionId);
      ownerTokenRef.current = restored?.token ?? {};
      submitInFlightRef.current = restored?.inFlight ?? false;
      admissionLockedRef.current = restored?.admissionLocked ?? false;
      refOwnerRef.current = controller.sessionId;
    }
    setLockOwner(controller.sessionId);
    setSubmitInFlight(submitInFlightRef.current);
    setAdmissionLocked(admissionLockedRef.current);
  }
  // Commit-time snapshot for async cancel settlement checks: refOwnerRef must
  // keep updating during render for latch idempotency across discarded renders,
  // whereas a cancel settling while an incoming switch render is suspended /
  // discarded must still evaluate against the committed, on-screen session and
  // controller (and stay silent once this surface has unmounted).
  // 日本語: 非同期のキャンセル確定チェック用の、コミット時点のスナップショット。refOwnerRef は破棄された
  // レンダーをまたいだラッチの冪等性のためにレンダー中も更新し続ける必要がある一方、切り替え先のレンダーが
  // サスペンド・破棄されている間に確定したキャンセルは、コミット済みで画面に出ているセッションと controller に
  // 対して評価しなければならない（このサーフェスがアンマウント済みなら何もしない）。
  // 【補足】useLayoutEffect は DOM 反映直後（描画前）に同期実行されるので、コミットされた値だけを記録できる。
  const committedSessionIdRef = useRef(controller.sessionId);
  const committedTokenRef = useRef(ownerTokenRef.current);
  const committedControllerRef = useRef(controller);
  const mountedRef = useRef(true);
  useLayoutEffect(() => {
    mountedRef.current = true;
    committedSessionIdRef.current = controller.sessionId;
    committedTokenRef.current = ownerTokenRef.current;
    committedControllerRef.current = controller;
  });
  useLayoutEffect(
    () => () => {
      mountedRef.current = false;
    },
    [],
  );
  // A cancel in flight keeps the turn live until settlement evidence arrives.
  // 日本語: キャンセル処理中は、確定の証拠が届くまでターンを実行中とみなす。
  const isRunning =
    controller.phase === 'running' ||
    controller.phase === 'submitting' ||
    controller.phase === 'cancelling';
  const reportError =
    onError ??
    ((error: unknown, fallback: string) => {
      console.error(fallback, error);
    });
  const loadOlder = onLoadOlderHistory ?? controller.loadOlder;

  // 【補足】決定カード（承認カード ToolApproval と質問カード AskUserQuestion）。
  // decision* の props が 1 つでも渡されたら、ページ指定のラッパー要素で包む（hasDecisionWrapper）。
  const hasDecisionWrapper =
    decisionClassName !== undefined ||
    decisionTestId !== undefined ||
    decisionRef !== undefined ||
    decisionHeader !== undefined ||
    decisionFooter !== undefined;
  const decisionCards = (
    <>
      {activeApproval && (
        <div
          className={hasDecisionWrapper ? undefined : styles.decisionCard}
          data-testid={
            decisionTestId === 'approval-overlay'
              ? undefined
              : 'approval-overlay'
          }
        >
          <ToolApproval
            key={approvalKey}
            request={activeApproval.request}
            variant="floating"
            disabled={approvalDisabled}
            keyboardActive={approvalKeyboardActive}
            showBrowserNotifications={showBrowserNotifications}
            planExecutionMode={planExecutionMode}
            planTodos={planTodos}
            generateContent={generateContent}
            extraDescriptionId={approvalExtraDescriptionId}
            onConfirm={async (id, optionId) => {
              const confirmSessionId = controller.sessionId;
              const token = committedTokenRef.current;
              const result = await controller.respondApproval(id, optionId);
              if (result.admission !== 'accepted') {
                // ToolApproval re-arms only through rejection; a non-accepted
                // admission must surface as an error, not a silent success.
                // Build the Error from the localized string: the host sink
                // displays error.message, so the fallback alone never shows.
                // 日本語: ToolApproval は拒否（例外）を受けたときだけ再操作可能に戻る。受理されなかった場合は
                // 黙って成功扱いにせずエラーとして表に出す必要がある。ホスト側の表示先は error.message を
                // 表示するので、Error は翻訳済み文字列から作る（fallback だけでは表示されない）。
                // 【補足】sameSession: 応答待ちの間にセッションが切り替わっていたらエラー表示しない
                // （新規チャットで sessionId が '' のときはトークンで同一性を判定）。throw は常に行う。
                const message = t('chat.approvalNotAccepted');
                const error = new Error(message);
                const sameSession =
                  confirmSessionId !== ''
                    ? committedSessionIdRef.current === confirmSessionId
                    : committedTokenRef.current === token;
                if (mountedRef.current && sameSession) {
                  reportError(error, message);
                }
                throw error;
              }
            }}
          />
        </div>
      )}
      {activeQuestion && (
        <div
          className={hasDecisionWrapper ? undefined : styles.decisionCard}
          data-testid="question-overlay"
        >
          <AskUserQuestion
            key={questionKey}
            request={activeQuestion.request}
            variant="floating"
            disabled={approvalDisabled}
            submitDisabled={askUserSubmitDisabled}
            keyboardActive={questionKeyboardActive ?? approvalKeyboardActive}
            customInputLabel={askUserFreeTextLabel}
            initialDraft={askUserInitialDraft}
            onDraftChange={askUserOnDraftChange}
            onAskDetails={askUserDetails}
            onError={reportError}
            onConfirm={async (id, optionId, answers, structuredAnswers) => {
              const option = activeQuestion.request.options.find(
                (candidate) => candidate.id === optionId,
              );
              // Only the submit (allow_once) option carries answers; the reject
              // option is a decision vote and must travel through respondApproval
              // (respondQuestion always votes the submit option).
              // 日本語: 回答を持つのは送信（allow_once）の選択肢だけ。拒否の選択肢は決定の投票なので
              // respondApproval を通す必要がある（respondQuestion は常に送信の選択肢として投票する）。
              // 【補足】structuredAnswers（選択肢 ID 付き）があればそれを、無ければ
              // { 質問ID: 値 } のマップを QuestionAnswer の配列に変換して送る。
              if (!option || option.kind !== 'allow_once') {
                const result = await controller.respondApproval(id, optionId);
                return result.admission === 'accepted';
              }
              const normalized: QuestionAnswer[] = structuredAnswers
                ? [...structuredAnswers]
                : Object.entries(answers ?? {}).map(([questionId, value]) => ({
                    questionId,
                    value,
                  }));
              const result = await controller.respondQuestion(id, normalized);
              return result.admission === 'accepted';
            }}
          />
        </div>
      )}
    </>
  );

  // 【補足】停止ボタンの処理。controller.cancel() の結果を待ち、受理されなかった・失敗した場合は
  // エラー表示する。ただし isOwnerActive() で「要求したセッション・ターンがまだ画面に出ているか」を確認し、
  // 切り替え後やアンマウント後には表示しない。
  const handleCancel = () => {
    const cancelSessionId = controller.sessionId;
    const cancelTurnId = controller.activeTurnId;
    const token = committedTokenRef.current;
    const isOwnerActive = (resultTurnId?: string) => {
      if (!mountedRef.current) return false;
      const sameSession =
        cancelSessionId !== ''
          ? committedSessionIdRef.current === cancelSessionId
          : committedTokenRef.current === token;
      if (!sameSession) return false;
      const targetTurnId = resultTurnId ?? cancelTurnId;
      return (
        targetTurnId === undefined ||
        committedControllerRef.current.activeTurnId === targetTurnId
      );
    };
    // A refused or unknown stop admission must not be silent on the
    // session and turn that requested it, while a late settlement after
    // a session switch, turn advance, or unmount must not misattribute
    // an older stop failure to another session or a newer turn.
    // 日本語: 拒否された／不明な停止の受理は、それを要求したセッションとターンに対しては黙っていてはならない。
    // 一方、セッション切り替え・ターンの進行・アンマウントの後に遅れて届いた確定によって、古い停止の失敗を
    // 別のセッションや新しいターンのものと誤認させてはならない。
    void controller
      .cancel()
      .then((result) => {
        if (!isOwnerActive(result.target?.turnId)) return;
        if (result.admission !== 'accepted') {
          const message = t('chat.stopNotConfirmed');
          reportError(new Error(message), message);
        }
      })
      .catch((cause: unknown) => {
        if (!isOwnerActive()) return;
        const message = t('chat.stopNotConfirmed');
        reportError(new Error(message, { cause }), message);
      });
  };

  // 【補足】入力欄の送信処理。手順:
  // 1. 送信中または受理不明ロック中なら false を返して拒否（下書きは消さない）。
  // 2. 送信中フラグを立て、controller.submit() を呼ぶ（結果は待たずに戻る）。
  // 3. 受理されたら commitAccepted() で下書きをクリアする。
  // 4. その間にセッションが切り替わっていたら、新セッションには影響させず、退避済みラッチ側に記録するだけ。
  // 5. 受理不明ならロックしてエラー表示、拒否ならエラー表示、例外なら送信失敗を表示。
  // 6. 最後に送信中フラグを解除する（退避済みのものも含む）。
  // 戻り値: commitAccepted がある経路では false（下書きの確定を受理まで遅らせる）、無い経路では undefined。
  const handleSurfaceSubmit: ChatEditorComponentProps['onSubmit'] = (
    text,
    images,
    files,
    commitAccepted,
    metadata,
  ) => {
    // Block a repeat dispatch while a submit is in flight or the payload
    // is admission-locked; keep the literal false so the still-unsent
    // draft is not wiped.
    // 日本語: 送信中または内容がロックされている間は再送信を防ぐ。まだ送っていない下書きが消えないよう、
    // リテラルの false を返す。
    if (submitInFlightRef.current || admissionLockedRef.current) {
      return false;
    }
    const token = ownerTokenRef.current;
    submitInFlightRef.current = true;
    setSubmitInFlight(true);
    void controller
      .submit({ text, images, files, metadata })
      .then((result) => {
        // Clear the submitting session's own draft on accepted admission
        // even if the user has since switched sessions: useComposerCore
        // scopes commitAccepted to the submitting draft key and history
        // key, so it never touches the new session's draft.
        // 日本語: 受理されたら、ユーザーがその後セッションを切り替えていても、送信したセッション自身の下書きを
        // クリアする。useComposerCore は commitAccepted を送信時の下書きキーと履歴キーに限定しているので、
        // 新しいセッションの下書きには触れない。
        if (result.admission === 'accepted') {
          commitAccepted?.();
        }
        // A submit whose session is no longer active must not lock the
        // new session's composer or report errors on it; if the owning
        // session was parked, record an unknown admission on its parked
        // entry so returning to that session restores the lock.
        // 日本語: 既にアクティブでないセッションの送信は、新しいセッションの入力欄をロックしたりエラーを
        // 表示したりしてはならない。送信元のセッションが退避されていれば、その退避エントリに受理不明を記録し、
        // そのセッションに戻ったときにロックが復元されるようにする。
        if (ownerTokenRef.current !== token) {
          if (result.admission === 'unknown') {
            for (const parked of parkedLatchesRef.current.values()) {
              if (parked.token === token) {
                parked.admissionLocked = true;
              }
            }
          }
          return;
        }
        if (result.admission === 'unknown') {
          // Delivery is uncertain: lock the payload until acknowledged so
          // a resend cannot duplicate a turn the daemon may be running.
          // 日本語: 配送が不確か。確認されるまで内容をロックし、daemon が実行中かもしれないターンを
          // 再送信で重複させないようにする。
          admissionLockedRef.current = true;
          setAdmissionLocked(true);
          const message = t('chat.promptNotConfirmed');
          reportError(new Error(message), message);
        } else if (result.admission !== 'accepted') {
          const message = t('chat.promptNotAdmitted');
          reportError(new Error(message), message);
        }
      })
      .catch((cause: unknown) => {
        if (ownerTokenRef.current !== token) return;
        // The host sink displays error.message, so the localized text
        // must be the Error's own message, not just the fallback.
        // 日本語: ホストの表示先は error.message を表示するので、翻訳済みテキストは fallback だけでなく
        // Error 自身のメッセージにしなければならない。
        const message = t('chat.failedToSend');
        reportError(new Error(message, { cause }), message);
      })
      .finally(() => {
        for (const [key, parked] of parkedLatchesRef.current) {
          if (parked.token === token) {
            parked.inFlight = false;
            if (!parked.admissionLocked) {
              parkedLatchesRef.current.delete(key);
            }
          }
        }
        if (ownerTokenRef.current !== token) return;
        submitInFlightRef.current = false;
        setSubmitInFlight(false);
      });
    // Defer only when there is a commit to defer: the commit-less
    // entrances (submitSearchMatch, retryLast) read the literal false
    // as "refused, keep the text", so they must get undefined to keep
    // their synchronous clear. Only submitComposerText passes a commit.
    // 日本語: 遅らせるのは確定処理があるときだけ。確定処理を持たない入口（submitSearchMatch、retryLast）は
    // リテラルの false を「拒否された、テキストを残す」と解釈するので、同期的にクリアさせるため undefined を
    // 返す必要がある。確定処理を渡すのは submitComposerText だけ。
    return commitAccepted ? false : undefined;
  };

  const editorCommands = useMemo(() => [...commands], [commands]);
  const hideComposer = hideComposerWhenCardActive && cardActive;

  // 【補足】画面下部の内容（入力欄の周辺）。下の JSX 内の英語コメント（In-flow bottom sheets ...）の訳:
  // 流れの中に置くボトムシート。決定カードは隠した入力欄の位置に置き換わるので、会話ログは浮いた
  // オーバーレイに覆われるのではなくその上で縮む。各カードは独自のコンテナを持つので、承認と質問が同時に
  // 保留中でも両方とも操作できる。
  // 【補足】admissionLocked のときは「受理不明」バナーと確認ボタンを出し、押すとロックを解除する。
  // ChatEditor へ渡す isRunning / dialogOpen / sessionId は、composerProps で明示指定があればそれを優先する。
  const bottomContent = (
    <>
      {footerHeader}
      {/* In-flow bottom sheets: a decision card replaces the hidden composer so
          the transcript shrinks above it instead of being covered by a floating
          overlay, and each card keeps its own container so an approval and a
          question pending together both stay operable. */}
      {cardActive &&
        (hasDecisionWrapper ? (
          <div
            ref={decisionRef}
            className={decisionClassName}
            data-testid={decisionTestId}
          >
            {decisionHeader}
            {decisionCards}
            {decisionFooter}
          </div>
        ) : (
          decisionCards
        ))}
      {panels}
      {admissionLocked && (
        <div
          className={styles.admissionBanner}
          role="alert"
          data-testid="admission-locked-banner"
        >
          <span>{t('queue.admissionUnknown')}</span>
          <button
            type="button"
            onClick={() => {
              admissionLockedRef.current = false;
              setAdmissionLocked(false);
              parkedLatchesRef.current.delete(controller.sessionId);
            }}
          >
            {t('chat.acknowledgeUnknown')}
          </button>
        </div>
      )}
      {composerVisible && (
        <div
          ref={composerContainerRef}
          className={
            hideComposer
              ? `${composerClassName ?? styles.composer} ${styles.composerHidden}`
              : (composerClassName ?? styles.composer)
          }
        >
          {composerStatus}
          {composerEditorVisible && (
            <>
              <ChatEditor
                {...composerProps}
                key={composerKey}
                ref={composerRef}
                commands={editorCommands}
                sessionId={
                  composerProps && 'sessionId' in composerProps
                    ? composerProps.sessionId
                    : controller.sessionId
                }
                atWorkspaceCwd={atWorkspaceCwd}
                composerScopeKey={composerScopeKey}
                workspaceFeaturesEnabled={workspaceFeaturesEnabled}
                visibleToolbarActions={visibleToolbarActions}
                isRunning={
                  composerCancelEnabled
                    ? composerProps && 'isRunning' in composerProps
                      ? Boolean(composerProps.isRunning)
                      : isRunning
                    : false
                }
                dialogOpen={
                  hideComposerWhenCardActive
                    ? cardActive || Boolean(composerProps?.dialogOpen)
                    : Boolean(composerProps?.dialogOpen)
                }
                // The deferred commit keeps the draft, so the send button would
                // stay enabled over it; reject every submit path while a submit
                // is in flight, while the transcript is still loading, or while
                // the page blocks writes (the editor stays editable).
                // 日本語: 確定を遅らせると下書きが残るので送信ボタンが有効のままになる。送信中・会話ログ
                // 読み込み中・ページが書き込みをブロック中は、すべての送信経路を拒否する（編集は可能なまま）。
                submitDisabled={
                  composerSubmitBlocked ||
                  controller.transcriptState === 'loading' ||
                  submitInFlight ||
                  admissionLocked ||
                  controller.phase === 'submitting'
                }
                onCancel={
                  composerCancelEnabled
                    ? (onComposerCancel ?? handleCancel)
                    : undefined
                }
                onSubmit={onComposerSubmit ?? handleSurfaceSubmit}
              />
              {composerFooter}
            </>
          )}
        </div>
      )}
      {footerTrailing}
    </>
  );

  // 【補足】全体のレイアウト: header → 会話ログ（transcriptContent か TranscriptViewport、エラー時は
  // transcriptError）→ 下部（footer 系の props があればラッパー div で包む）。
  const hasFooterWrapper =
    footerClassName !== undefined ||
    footerRef !== undefined ||
    footerStyle !== undefined;

  return (
    <div
      className={className ? `${styles.root} ${className}` : styles.root}
      data-testid="chat-surface"
    >
      {header}
      {transcriptContent !== undefined ? (
        transcriptContent
      ) : (
        <div
          className={
            transcriptClassName
              ? `${styles.transcript} ${transcriptClassName}`
              : styles.transcript
          }
        >
          {controller.transcriptState === 'error' ? (
            transcriptError
          ) : (
            <TranscriptViewport
              {...transcriptProps}
              ref={transcriptRef}
              messages={[...controller.messages]}
              pendingApproval={activeApproval?.request ?? null}
              approvalOverlayActive={cardActive}
              sessionViewportEnabled={sessionViewportEnabled}
              loadingTranscript={controller.transcriptState === 'loading'}
              isResponding={isRunning}
              sessionKey={controller.sessionId}
              hasOlderHistory={hasOlderHistory ?? controller.hasOlderHistory}
              onLoadOlderHistory={loadOlder}
              historyPaginationError={
                historyPaginationError ?? controller.historyPaginationError
              }
              loadingOlderHistory={
                loadingOlderHistory ?? controller.loadingOlderHistory
              }
              historyCapacityReached={
                historyCapacityReached ?? controller.historyCapacityReached
              }
            />
          )}
        </div>
      )}
      {hasFooterWrapper ? (
        <div ref={footerRef} style={footerStyle} className={footerClassName}>
          {bottomContent}
        </div>
      ) : (
        bottomContent
      )}
    </div>
  );
}
