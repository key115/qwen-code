// 【補足】このファイルの役割: エージェントがユーザーに質問する ask_user_question ツールの回答 UI。
// LLM が「どれにしますか？」と選択肢付きの質問（複数可）を出したとき、これを権限リクエスト（PermissionRequest）
// として受け取り、選択肢ボタン・自由入力欄（「その他」）・前へ/次へ・送信/無視ボタンを表示する。
// - 質問の中身は request.rawInput.questions（ツール呼び出しの引数）から読む。
// - 送信は request.options の 'allow_once' 選択肢、無視（キャンセル）は 'reject_once' / 'reject_always' を選んだ扱いで
//   onConfirm に渡す。回答は「質問番号 → 表示文字列」の answers と、ID ベースの structuredAnswers の 2 形式。
// - キーボード操作（数字キー/矢印/j,k/Home/End/Enter/Ctrl+Enter/Esc）とスクリーンリーダー対応（ARIA）に力を入れている。
// - 呼び出し元: packages/web-shell/client/chat-core/ChatSurface.tsx（質問オーバーレイ）など。
import {
  useState,
  useEffect,
  useCallback,
  useMemo,
  useRef,
  useId,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import type { PermissionRequest } from '../../adapters/types';
import type { QuestionAnswer } from '../../chat-core/contract';
import { useI18n } from '../../i18n';
import { isEditableTarget } from '../../utils/dom';
import { Spinner } from '../ui/spinner';
import { localizeToolDisplayName } from './toolFormatting';
import styles from './AskUserQuestion.module.css';
import { BrowserNotificationControl } from './BrowserNotificationControl';

// 【補足】1 つの質問の形。required（既定 true）、allowText（自由入力を許すか、既定 true）、
// multiSelect（複数選択）、maxTextLength / multilineText（自由入力欄の制約・複数行入力）。
interface Question {
  id?: string;
  question: string;
  header: string;
  options: { id?: string; label: string; description: string }[];
  multiSelect?: boolean;
  required?: boolean;
  allowText?: boolean;
  maxTextLength?: number;
  multilineText?: boolean;
}

// 【補足】以下は小さな判定ヘルパー。選択肢の「値」は選択肢の添字を文字列化したもの（'0', '1', ...）。
// questionRowCount は、自由入力可なら「その他」行を 1 行足した行数を返す（キーボード移動の範囲に使う）。
function optionValue(index: number): string {
  return String(index);
}

function isQuestionRequired(question: Question): boolean {
  return question.required !== false;
}

function isQuestionTextAllowed(question: Question): boolean {
  return question.allowText !== false;
}

function questionRowCount(question: Question): number {
  return isQuestionTextAllowed(question)
    ? question.options.length + 1
    : question.options.length;
}

// 【補足】下書き（回答途中の状態）の保存形式。キーは質問 ID（無ければ添字）、値は選んだ選択肢 ID と自由入力テキスト。
// ホストはこれを保持しておき、別の画面/セッションへ切り替えて戻ったときに initialDraft として復元できる。
export type AskUserQuestionDraft = Record<
  string,
  { optionIds: string[]; text: string }
>;

interface AskUserQuestionProps {
  request: PermissionRequest;
  onConfirm: (
    id: string,
    selectedOption: string,
    answers?: Record<string, string>,
    structuredAnswers?: readonly QuestionAnswer[],
  ) => Promise<boolean>;
  onError: (error: unknown, fallback: string) => void;
  variant?: 'inline' | 'floating';
  /** Disables answering and submitting while keeping questions inspectable. （質問は閲覧できるまま、回答と送信を無効にする。） */
  disabled?: boolean;
  /** Blocks only submission (Submit button and submit shortcuts) while keeping inputs editable. （入力は編集可能なまま、送信（送信ボタンと送信ショートカット）だけを止める。） */
  submitDisabled?: boolean;
  /** Optional initial draft hydrated when a request mounts or changes identity. （リクエストのマウント時や別リクエストへの切替時に復元する、任意の初期下書き。） */
  initialDraft?: AskUserQuestionDraft;
  /** Emitted after user-driven answer edits so a host can preserve drafts across switches. （ユーザー操作で回答が変わった後に呼ばれ、ホストが切替をまたいで下書きを保持できるようにする。） */
  onDraftChange?: (draft: AskUserQuestionDraft) => void;
  customInputLabel?: string;
  /**
   * Opens a side task that explains the pending question before the user
   * answers. Omitted when the host has no side-task surface, which hides the
   * action entirely.
   *
   * 日本語
   * ユーザーが回答する前に、保留中の質問を説明するサイドタスクを開く。
   * ホストにサイドタスク表示の仕組みが無い場合は省略され、その操作（ボタン）自体が非表示になる。
   */
  onAskDetails?: () => void;
  /**
   * Whether this question should pull keyboard focus to its first option when it
   * becomes the topmost one. Defaults to true. Split-view panes pass false so an
   * question in one pane doesn't steal focus from the pane the user is in; like
   * ToolApproval, keyboard handling is focus-scoped, so it stays operable once
   * the user tabs/clicks into it.
   *
   * 日本語
   * この質問が最前面になったとき、最初の選択肢へキーボードフォーカスを引き寄せるか。既定は true。
   * 分割表示のペインでは false を渡し、あるペインの質問がユーザーの作業中のペインからフォーカスを奪わないようにする。
   * ToolApproval と同様にキーボード操作はフォーカス範囲内に限定されるので、ユーザーが Tab やクリックで
   * 入ってくれば操作可能なままになる。
   */
  keyboardActive?: boolean;
}

// 【補足】`value is string` は型ガード（type predicate）。true を返したとき、呼び出し側で value が string 型に絞り込まれる
// （Java の instanceof 後のキャスト不要化に近い）。空白だけの入力は「回答なし」とみなす。
function hasCustomAnswer(value: string | undefined): value is string {
  return Boolean(value?.trim());
}

// 【補足】その質問に回答済みか: 自由入力があれば回答済み。複数選択なら 1 つ以上選択、単一選択なら有効な選択肢を選択していること。
function isQuestionAnswered(
  question: Question,
  index: number,
  multiSelections: Record<number, string[]>,
  answerMap: Record<number, string>,
  customMap: Record<number, string>,
): boolean {
  const custom = isQuestionTextAllowed(question) ? customMap[index] : undefined;
  if (hasCustomAnswer(custom)) return true;
  if (question.multiSelect) {
    return (multiSelections[index]?.length ?? 0) > 0;
  }
  const answer = answerMap[index];
  return (
    answer !== undefined &&
    question.options.some((_, optionIdx) => optionValue(optionIdx) === answer)
  );
}

// 【補足】下書き（AskUserQuestionDraft）から画面の内部状態を復元する（hydrate = 保存データから状態を組み立てる）。
// 1. 各質問について、下書きの選択肢 ID を現在の選択肢の添字に対応付ける（存在しない ID や重複は無視）。
// 2. 複数選択なら選択集合と自由入力の両方、単一選択なら選択肢を優先し、無ければ自由入力を復元。
// 3. 最初の質問が必須・単一選択で未回答なら、先頭の選択肢を既定で選んでおく。
// 4. 最初にフォーカス（選択ハイライト）する行の添字 firstSelectedIdx を決める。
// 内部状態のキーは質問の添字（number）、下書きのキーは質問 ID である点に注意。
function hydrateQuestionDraft(
  questions: readonly Question[],
  draft: AskUserQuestionDraft | undefined,
): {
  answers: Record<number, string>;
  selectedMulti: Record<number, string[]>;
  customInputs: Record<number, string>;
  firstSelectedIdx: number | null;
} {
  const answers: Record<number, string> = {};
  const selectedMulti: Record<number, string[]> = {};
  const customInputs: Record<number, string> = {};
  if (draft) {
    for (let i = 0; i < questions.length; i++) {
      const question = questions[i];
      if (!question) continue;
      const entry = draft[question.id ?? String(i)];
      if (!entry) continue;
      const allowText = isQuestionTextAllowed(question);
      const text = allowText ? entry.text : '';
      const matchedIndices: number[] = [];
      for (const optionId of entry.optionIds) {
        const idx = question.options.findIndex(
          (option) => option.id === optionId,
        );
        if (idx >= 0 && !matchedIndices.includes(idx)) {
          matchedIndices.push(idx);
        }
      }
      if (question.multiSelect) {
        if (matchedIndices.length > 0) {
          selectedMulti[i] = matchedIndices.map(optionValue);
        }
        if (text.length > 0) {
          customInputs[i] = text;
        }
      } else if (matchedIndices.length > 0) {
        answers[i] = optionValue(matchedIndices[0]!);
      } else if (text.length > 0) {
        customInputs[i] = text;
      }
    }
  }
  const firstQuestion = questions[0];
  if (
    firstQuestion &&
    isQuestionRequired(firstQuestion) &&
    !firstQuestion.multiSelect &&
    firstQuestion.options[0] &&
    answers[0] === undefined &&
    !(customInputs[0]?.length ?? 0)
  ) {
    answers[0] = optionValue(0);
  }
  let firstSelectedIdx: number | null = null;
  if (firstQuestion && questionRowCount(firstQuestion) > 0) {
    if (
      isQuestionTextAllowed(firstQuestion) &&
      (customInputs[0]?.length ?? 0) > 0
    ) {
      firstSelectedIdx = firstQuestion.options.length;
    } else if (!firstQuestion.multiSelect && answers[0] !== undefined) {
      firstSelectedIdx = Number(answers[0]);
    } else {
      firstSelectedIdx = 0;
    }
  }
  return { answers, selectedMulti, customInputs, firstSelectedIdx };
}

// 【補足】hydrateQuestionDraft の逆変換。内部状態から下書きを作る（何も回答していない質問は含めない）。
function buildQuestionDraft(
  questions: readonly Question[],
  multiSelections: Record<number, string[]>,
  answerMap: Record<number, string>,
  customMap: Record<number, string>,
): AskUserQuestionDraft {
  const draft: AskUserQuestionDraft = {};
  for (let i = 0; i < questions.length; i++) {
    const question = questions[i];
    if (!question) continue;
    const text = isQuestionTextAllowed(question) ? (customMap[i] ?? '') : '';
    const selectedSet = question.multiSelect
      ? new Set(multiSelections[i] ?? [])
      : answerMap[i] !== undefined
        ? new Set([answerMap[i]])
        : new Set<string>();
    const optionIds = question.options
      .filter((_, index) => selectedSet.has(optionValue(index)))
      .map((option) => option.id)
      .filter((id): id is string => id !== undefined);
    if (optionIds.length > 0 || text.length > 0) {
      draft[question.id ?? String(i)] = { optionIds, text };
    }
  }
  return draft;
}

// 【補足】コンポーネント本体。状態の主なもの:
// - currentIdx: 表示中の質問番号。selectedIdx: その質問内でハイライト（フォーカス）中の行。
// - answers（単一選択の回答）/ selectedMulti（複数選択の回答）/ customInputs（自由入力）: いずれも質問番号がキー。
// - customFocused: 自由入力欄を編集中か。collapsed: パネルを折りたたみ中か。submitting: 送信中か。
// 多数の useRef は「再描画を待たずに最新値を読みたい」値や、一度きりのフォーカス移動フラグを保持するために使っている。
export function AskUserQuestion({
  request,
  onConfirm,
  onError,
  variant = 'inline',
  disabled = false,
  submitDisabled = false,
  initialDraft,
  onDraftChange,
  keyboardActive = true,
  customInputLabel,
  onAskDetails,
}: AskUserQuestionProps) {
  // 【補足】送信ショートカットの表示を Mac なら ⌘↵、それ以外は Ctrl↵ にする（SSR 等で navigator が無い場合も考慮）。
  const submitShortcutLabel =
    typeof navigator !== 'undefined' &&
    /Mac|iPhone|iPad|iPod/i.test(navigator.platform ?? '')
      ? '⌘↵'
      : 'Ctrl↵';
  const { t } = useI18n();
  const questions = useMemo(
    () =>
      Array.isArray(request.rawInput?.questions)
        ? (request.rawInput.questions as Question[])
        : [],
    [request.rawInput],
  );
  const [initialState] = useState(() =>
    hydrateQuestionDraft(questions, initialDraft),
  );
  const [currentIdx, setCurrentIdx] = useState(0);
  const [selectedIdx, setSelectedIdx] = useState<number | null>(
    initialState.firstSelectedIdx,
  );
  const [answers, setAnswers] = useState<Record<number, string>>(
    initialState.answers,
  );
  const [customInputs, setCustomInputs] = useState<Record<number, string>>(
    initialState.customInputs,
  );
  const [selectedMulti, setSelectedMulti] = useState<Record<number, string[]>>(
    initialState.selectedMulti,
  );
  const [customFocused, setCustomFocused] = useState(false);
  const [multilineSession, setMultilineSession] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const submittedRef = useRef(false);
  const submissionAttemptRef = useRef(0);
  // Roving-tabindex refs: option buttons (one per question option) plus the
  // "Other" trigger that reveals the custom input.
  // 日本語
  // ローヴィング・タブインデックス（roving tabindex: グループ内で Tab 到達可能な要素を 1 つだけにし、
  // 矢印キーで移動させる手法）用の参照。選択肢ボタン（選択肢ごとに 1 つ）と、自由入力欄を開く「その他」ボタン。
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const customRef = useRef<HTMLButtonElement | null>(null);
  const selectedIdxRef = useRef<number | null>(selectedIdx);
  const selectedIdxByQuestionRef = useRef<Record<number, number | null>>({
    0: initialState.firstSelectedIdx,
  });
  const hydratedSourceRef = useRef({ questions, requestId: request.id });
  const focusAfterQuestionChangeRef = useRef(false);
  const focusCustomTriggerAfterEditRef = useRef(false);
  const focusCustomTriggerAfterSubmitFailureRef = useRef(false);
  // 【補足】props のコールバック/初期値を ref に毎回代入しておくと、effect の依存配列に入れずに最新値を参照できる
  // （コールバックが変わるたびに effect が再実行されるのを避ける定型パターン）。
  const initialDraftRef = useRef(initialDraft);
  initialDraftRef.current = initialDraft;
  const onDraftChangeRef = useRef(onDraftChange);
  onDraftChangeRef.current = onDraftChange;
  const draftDirtyRef = useRef(false);
  selectedIdxRef.current = selectedIdx;
  const questionTextId = useId();
  const headingId = useId();

  // 【補足】別の質問リクエストに切り替わったら（questions または request.id が変化）、下書きから状態を全部作り直す。
  // submissionAttemptRef を進めることで、前のリクエストの送信結果（遅れて返る Promise）を無視させる。
  useEffect(() => {
    if (
      hydratedSourceRef.current.questions === questions &&
      hydratedSourceRef.current.requestId === request.id
    ) {
      return;
    }
    hydratedSourceRef.current = { questions, requestId: request.id };
    const hydrated = hydrateQuestionDraft(questions, initialDraftRef.current);
    submittedRef.current = false;
    submissionAttemptRef.current++;
    draftDirtyRef.current = false;
    setSubmitting(false);
    setCollapsed(false);
    setCurrentIdx(0);
    // Sync the ref too so the focus effect (which runs in this same commit on a
    // new request) reads the fresh index, not the previous request's selection.
    // 日本語
    // ref も同期しておく。新しいリクエストでは同じコミット内でフォーカス用 effect が走るため、
    // 前のリクエストの選択ではなく新しい添字を読ませる必要がある。
    selectedIdxByQuestionRef.current = { 0: hydrated.firstSelectedIdx };
    selectedIdxRef.current = hydrated.firstSelectedIdx;
    setSelectedIdx(hydrated.firstSelectedIdx);
    setAnswers(hydrated.answers);
    setCustomInputs(hydrated.customInputs);
    setSelectedMulti(hydrated.selectedMulti);
    setCustomFocused(false);
    focusCustomTriggerAfterSubmitFailureRef.current = false;
  }, [questions, request.id]);

  // 【補足】ユーザー操作で回答が変わったとき（draftDirtyRef が true）だけ、ホストへ下書きを通知する。
  // 初期復元や切替時の状態リセットでは通知しない。
  useEffect(() => {
    if (!draftDirtyRef.current || !onDraftChangeRef.current) return;
    onDraftChangeRef.current(
      buildQuestionDraft(questions, selectedMulti, answers, customInputs),
    );
  }, [answers, customInputs, questions, selectedMulti]);

  // 【補足】表示中の質問に関する派生値。cancelOption は「無視」ボタンに使う拒否系の選択肢。
  const current = questions[currentIdx];
  const isMulti = current?.multiSelect ?? false;
  const currentRequired = current ? isQuestionRequired(current) : true;
  const currentAllowText = current ? isQuestionTextAllowed(current) : true;
  const controlsDisabled = submitting || disabled;
  const submitBlocked = controlsDisabled || submitDisabled;
  const cancelOption = request.options.find(
    (o) => o.kind === 'reject_once' || o.kind === 'reject_always',
  );

  const rememberSelectedIndex = useCallback(
    (idx: number | null) => {
      selectedIdxByQuestionRef.current[currentIdx] = idx;
      selectedIdxRef.current = idx;
      setSelectedIdx(idx);
    },
    [currentIdx],
  );

  // 【補足】従来形式の回答 { "0": "ラベル", "1": "A, B, 自由入力" } を作る。
  // 複数選択は選択ラベル（+自由入力）をカンマ区切り、単一選択は選択ラベル、無ければ自由入力。
  // 引数の既定値に現在の state を使い、キー操作直後の「まだ state に反映されていない最新値」も渡せるようにしている。
  const buildResult = useCallback(
    (
      multiSelections: Record<number, string[]> = selectedMulti,
      answerMap: Record<number, string> = answers,
      customMap: Record<number, string> = customInputs,
    ): Record<string, string> => {
      const result: Record<string, string> = {};
      for (let i = 0; i < questions.length; i++) {
        const q = questions[i];
        if (!q) continue;
        const custom = isQuestionTextAllowed(q) ? customMap[i] : undefined;
        if (q.multiSelect) {
          const multi = multiSelections[i] || [];
          const labels = multi.map(
            (selected) =>
              q.options.find((_, index) => optionValue(index) === selected)
                ?.label ?? selected,
          );
          const all = hasCustomAnswer(custom) ? [...labels, custom] : labels;
          result[String(i)] = all.join(', ');
        } else {
          const selected = q.options.find(
            (_, index) => optionValue(index) === answerMap[i],
          );
          result[String(i)] =
            selected?.label || (hasCustomAnswer(custom) ? custom : '');
        }
      }
      return result;
    },
    [questions, selectedMulti, customInputs, answers],
  );

  // 【補足】ID ベースの構造化回答（QuestionAnswer[]: chat-core/contract.ts）を作る。
  // value は従来形式の表示文字列、optionIds は全選択肢に ID がある場合のみ、text は自由入力がある場合のみ付ける。
  const buildStructuredAnswers = useCallback(
    (
      multiSelections: Record<number, string[]> = selectedMulti,
      answerMap: Record<number, string> = answers,
      customMap: Record<number, string> = customInputs,
    ): readonly QuestionAnswer[] => {
      const rendered = buildResult(multiSelections, answerMap, customMap);
      const entries: QuestionAnswer[] = [];
      for (let i = 0; i < questions.length; i++) {
        const question = questions[i];
        if (!question) continue;
        const custom = isQuestionTextAllowed(question)
          ? customMap[i]
          : undefined;
        const selected = question.multiSelect
          ? (multiSelections[i] || [])
              .map((selection) => question.options[Number(selection)])
              .filter(
                (option): option is Question['options'][number] =>
                  option !== undefined,
              )
          : question.options.filter(
              (_, index) => optionValue(index) === answerMap[i],
            );
        // Unanswered optional questions are omitted from structured answers
        // (Managed backends reject answer objects with neither optionIds nor text).
        // 日本語
        // 未回答の任意質問は構造化回答から除外する
        // （マネージド環境のバックエンドは optionIds も text も無い回答オブジェクトを拒否するため）。
        if (
          !isQuestionRequired(question) &&
          selected.length === 0 &&
          !hasCustomAnswer(custom)
        ) {
          continue;
        }
        const optionIds =
          selected.length > 0 &&
          question.options.every((option) => option.id !== undefined)
            ? selected.map((option) => option.id ?? '')
            : undefined;
        entries.push({
          questionId: question.id ?? String(i),
          value: rendered[String(i)] ?? '',
          ...(optionIds === undefined ? {} : { optionIds }),
          ...(hasCustomAnswer(custom) ? { text: custom } : {}),
        });
      }
      return entries;
    },
    [answers, buildResult, customInputs, questions, selectedMulti],
  );

  // 【補足】選んだ選択肢（送信 or 無視）をホストへ通知する。
  // - submittedRef で二重送信を防止。onConfirm が false を返すか例外なら失敗扱い。
  // - attempt 番号で「この送信がまだ最新か」を確認し、リクエストが切り替わった後の失敗は無視する。
  // - 失敗時は送信可能な状態へ戻し、onError でエラー表示を依頼する。
  const submitDecision = useCallback(
    async (
      optionId: string,
      submittedAnswers?: Record<string, string>,
      structuredAnswers?: readonly QuestionAnswer[],
    ): Promise<void> => {
      if (submittedRef.current || disabled) return;
      submittedRef.current = true;
      const attempt = ++submissionAttemptRef.current;
      setSubmitting(true);
      try {
        const accepted =
          structuredAnswers === undefined
            ? await onConfirm(request.id, optionId, submittedAnswers)
            : await onConfirm(
                request.id,
                optionId,
                submittedAnswers,
                structuredAnswers,
              );
        if (!accepted) throw new Error(t('askUser.submitFailed'));
      } catch (error) {
        if (submissionAttemptRef.current !== attempt) return;
        submittedRef.current = false;
        setSubmitting(false);
        onError(error, t('askUser.submitFailed'));
      }
    },
    [disabled, onConfirm, onError, request.id, t],
  );

  // 【補足】送信処理: 必須質問がすべて回答済みか確認 → 'allow_once' の選択肢を探す → 全質問・全選択肢に ID があれば
  // 構造化回答も付けて submitDecision。ID が欠けている（古い形式の）質問では従来形式の回答のみを送る。
  const handleSubmit = useCallback(
    (
      submittedAnswers?: Record<string, string>,
      multiSelections?: Record<number, string[]>,
      answerMap?: Record<number, string>,
      customMap?: Record<number, string>,
    ) => {
      if (submittedRef.current || disabled || submitDisabled) return;
      const resolvedMulti = multiSelections ?? selectedMulti;
      const resolvedAnswers = answerMap ?? answers;
      const resolvedCustom = customMap ?? customInputs;
      const result =
        submittedAnswers ??
        buildResult(resolvedMulti, resolvedAnswers, resolvedCustom);
      if (
        !questions.every(
          (q, idx) =>
            !isQuestionRequired(q) ||
            isQuestionAnswered(
              q,
              idx,
              resolvedMulti,
              resolvedAnswers,
              resolvedCustom,
            ),
        )
      ) {
        return;
      }
      const submitOption = request.options.find((o) => o.kind === 'allow_once');
      if (!submitOption) {
        const message = t('askUser.submitOptionUnavailable');
        onError(new Error(message), message);
        return;
      }
      const carriesStructuredAnswers = questions.every(
        (question) =>
          question.id !== undefined &&
          question.options.every((option) => option.id !== undefined),
      );
      void submitDecision(
        submitOption.id,
        result,
        carriesStructuredAnswers
          ? buildStructuredAnswers(
              resolvedMulti,
              resolvedAnswers,
              resolvedCustom,
            )
          : undefined,
      );
    },
    [
      answers,
      buildResult,
      buildStructuredAnswers,
      customInputs,
      disabled,
      onError,
      questions,
      request.options,
      selectedMulti,
      submitDecision,
      submitDisabled,
      t,
    ],
  );

  const allQuestionsAnswered = questions.every(
    (q, idx) =>
      !isQuestionRequired(q) ||
      isQuestionAnswered(q, idx, selectedMulti, answers, customInputs),
  );

  const handleCancel = useCallback(() => {
    if (submittedRef.current || disabled || !cancelOption) return;
    void submitDecision(cancelOption.id);
  }, [cancelOption, disabled, submitDecision]);

  // 【補足】「その他」の自由入力欄を開いてフォーカスする。単一選択では自由入力と選択肢は排他なので、選択肢の回答を外す。
  // 既存の入力に改行があるか multilineText 指定なら textarea（複数行）、そうでなければ input を使う。
  const focusCustomInput = useCallback(
    (initialValue?: string) => {
      if (!currentAllowText || controlsDisabled) return;
      if (initialValue !== undefined) {
        draftDirtyRef.current = true;
        setCustomInputs((prev) => ({ ...prev, [currentIdx]: initialValue }));
      }
      if (!isMulti) {
        if (currentIdx in answers) {
          draftDirtyRef.current = true;
        }
        setAnswers((prev) => {
          if (!(currentIdx in prev)) return prev;
          const next = { ...prev };
          delete next[currentIdx];
          return next;
        });
      }
      setMultilineSession(
        Boolean(current?.multilineText) ||
          Boolean((initialValue ?? customInputs[currentIdx])?.includes('\n')),
      );
      setCustomFocused(true);
    },
    [
      answers,
      controlsDisabled,
      current,
      currentAllowText,
      currentIdx,
      customInputs,
      isMulti,
    ],
  );

  // 【補足】選択肢を選ぶ。複数選択ならトグル、単一選択なら選択（任意質問で同じものを再度選ぶと解除）し、自由入力を消す。
  const handleSelectOption = useCallback(
    (idx: number) => {
      if (!current || controlsDisabled) return;
      const isOther = currentAllowText && idx === current.options.length;
      if (isOther) {
        focusCustomInput();
        return;
      }
      if (idx < 0 || idx >= current.options.length) return;
      const value = optionValue(idx);
      draftDirtyRef.current = true;
      if (isMulti) {
        setSelectedMulti((prev) => {
          const selected = prev[currentIdx] || [];
          const next = selected.includes(value)
            ? selected.filter((selectedValue) => selectedValue !== value)
            : [...selected, value];
          return { ...prev, [currentIdx]: next };
        });
      } else {
        if (!currentRequired && answers[currentIdx] === value) {
          setAnswers((prev) => {
            const next = { ...prev };
            delete next[currentIdx];
            return next;
          });
          return;
        }
        const nextAnswers = { ...answers, [currentIdx]: value };
        setAnswers(nextAnswers);
        setCustomInputs((prev) => {
          if (!(currentIdx in prev)) return prev;
          const next = { ...prev };
          delete next[currentIdx];
          return next;
        });
      }
    },
    [
      answers,
      controlsDisabled,
      current,
      currentAllowText,
      currentIdx,
      currentRequired,
      focusCustomInput,
      isMulti,
    ],
  );

  // 【補足】複数選択の質問で選択肢のオン/オフを切り替える。
  const handleToggle = useCallback(
    (idx: number) => {
      if (!current || !isMulti || controlsDisabled) return;
      if (currentAllowText && idx === current.options.length) {
        focusCustomInput();
        return;
      }
      if (idx < 0 || idx >= current.options.length) return;
      const value = optionValue(idx);
      draftDirtyRef.current = true;
      setSelectedMulti((prev) => {
        const selected = prev[currentIdx] || [];
        const next = selected.includes(value)
          ? selected.filter((selectedValue) => selectedValue !== value)
          : [...selected, value];
        return { ...prev, [currentIdx]: next };
      });
    },
    [
      controlsDisabled,
      current,
      currentAllowText,
      currentIdx,
      focusCustomInput,
      isMulti,
    ],
  );

  // Unified option activation for click, native Enter/Space, and digit
  // shortcuts: the "Other" row reveals/focuses the custom input; otherwise
  // toggle (multi) or pick (single).
  // 日本語
  // クリック、ネイティブの Enter/Space、数字キーショートカットに共通の選択肢決定処理:
  // 「その他」行なら自由入力欄を表示/フォーカスし、それ以外は複数選択ならトグル、単一選択なら選択する。
  const chooseOption = useCallback(
    (idx: number) => {
      if (!current || controlsDisabled) return;
      const total = questionRowCount(current);
      if (idx < 0 || idx >= total) return;
      rememberSelectedIndex(idx);
      if (currentAllowText && idx === current.options.length) {
        focusCustomInput();
        return;
      }
      if (isMulti) handleToggle(idx);
      else handleSelectOption(idx);
    },
    [
      controlsDisabled,
      current,
      currentAllowText,
      isMulti,
      focusCustomInput,
      handleToggle,
      handleSelectOption,
      rememberSelectedIndex,
    ],
  );

  // Move the selection to a specific option index, keeping focus, the roving
  // tabindex, and — for required single-select — the committed answer in sync,
  // so aria-checked follows focus per the radiogroup contract. Optional
  // single-select moves focus only so navigating never fabricates an answer.
  // 日本語
  // 選択位置を指定した添字へ動かし、フォーカス・ローヴィング tabindex・（必須の単一選択なら）確定済み回答を同期させる。
  // こうすることで radiogroup の仕様どおり aria-checked がフォーカスに追従する。任意の単一選択ではフォーカスだけを動かし、
  // 移動しただけで勝手に回答が作られないようにする。
  const selectIndex = useCallback(
    (idx: number) => {
      if (!current) return;
      const total = questionRowCount(current);
      if (total === 0 || idx < 0 || idx >= total) return;
      rememberSelectedIndex(idx);
      if (currentAllowText && idx === current.options.length) {
        customRef.current?.focus();
        if (!isMulti && currentRequired && !controlsDisabled) {
          if (currentIdx in answers) {
            draftDirtyRef.current = true;
          }
          setAnswers((prev) => {
            if (!(currentIdx in prev)) return prev;
            const cleared = { ...prev };
            delete cleared[currentIdx];
            return cleared;
          });
        }
      } else {
        optionRefs.current[idx]?.focus();
        if (!isMulti && currentRequired && !controlsDisabled) {
          handleSelectOption(idx);
        }
      }
    },
    [
      answers,
      controlsDisabled,
      current,
      currentAllowText,
      currentIdx,
      currentRequired,
      isMulti,
      handleSelectOption,
      rememberSelectedIndex,
    ],
  );

  // 【補足】選択位置を delta（+1 / -1）だけ動かす。末尾の次は先頭へ戻る（循環）。
  const moveSelection = useCallback(
    (delta: number) => {
      if (!current) return;
      const total = questionRowCount(current);
      if (total === 0) return;
      // Compute from the ref (kept in sync) so rapid key repeats advance
      // correctly before re-render.
      // ref（常に同期済み）から計算するので、キーを押しっぱなしにした連続入力でも再描画を待たずに正しく進む。
      const base = selectedIdxRef.current ?? 0;
      selectIndex((base + delta + total) % total);
    },
    [current, selectIndex],
  );

  // 【補足】質問を切り替えたときに、どの行をハイライトするか決める:
  // 以前その質問で覚えていた位置 → 自由入力があれば「その他」行 → 単一選択なら回答済みの選択肢 → 先頭。
  const getSelectedIndexForQuestion = useCallback(
    (questionIdx: number): number | null => {
      const question = questions[questionIdx];
      if (!question) return null;
      const total = questionRowCount(question);
      if (total === 0) return null;
      if (Object.hasOwn(selectedIdxByQuestionRef.current, questionIdx)) {
        const stored = selectedIdxByQuestionRef.current[questionIdx];
        if (stored !== null && stored !== undefined && stored < total) {
          return stored;
        }
      }
      if (
        isQuestionTextAllowed(question) &&
        hasCustomAnswer(customInputs[questionIdx])
      ) {
        return question.options.length;
      }
      if (!question.multiSelect) {
        const answer = answers[questionIdx];
        const answerIdx = question.options.findIndex(
          (_, index) => optionValue(index) === answer,
        );
        if (answerIdx >= 0) return answerIdx;
      }
      return 0;
    },
    [answers, customInputs, questions],
  );

  // 【補足】表示する質問を切り替える。必須の単一選択で未回答なら、先頭の選択肢を既定回答として入れる。
  const selectQuestion = useCallback(
    (nextIdx: number) => {
      const question = questions[nextIdx];
      if (!question) return;
      const nextSelectedIdx = getSelectedIndexForQuestion(nextIdx);
      selectedIdxByQuestionRef.current[nextIdx] = nextSelectedIdx;
      selectedIdxRef.current = nextSelectedIdx;
      setSelectedIdx(nextSelectedIdx);
      setCustomFocused(false);
      focusAfterQuestionChangeRef.current = true;
      setCurrentIdx(nextIdx);

      if (question.multiSelect || !isQuestionRequired(question)) return;
      const allowText = isQuestionTextAllowed(question);
      setAnswers((prev) =>
        prev[nextIdx] ||
        (allowText && (customInputs[nextIdx]?.length ?? 0) > 0) ||
        (allowText && nextSelectedIdx === question.options.length) ||
        !question.options[0]
          ? prev
          : { ...prev, [nextIdx]: optionValue(0) },
      );
    },
    [customInputs, getSelectedIndexForQuestion, questions],
  );

  const handlePrevious = useCallback(() => {
    if (currentIdx <= 0) return;
    selectQuestion(currentIdx - 1);
  }, [currentIdx, selectQuestion]);

  const handleNext = useCallback(() => {
    if (currentIdx >= questions.length - 1) return;
    selectQuestion(currentIdx + 1);
  }, [currentIdx, questions.length, selectQuestion]);

  // 【補足】Enter 等で「次へ進む」: 最後の質問でなければ次の質問へ、最後なら送信する。
  // 送信に失敗したときに備え、自由入力中だったら「その他」ボタンへフォーカスを戻すフラグを立てる。
  const advanceQuestion = useCallback(
    (
      submittedAnswers?: Record<string, string>,
      multiSelections?: Record<number, string[]>,
      answerMap?: Record<number, string>,
      customMap?: Record<number, string>,
    ) => {
      setCustomFocused(false);
      if (currentIdx < questions.length - 1) {
        selectQuestion(currentIdx + 1);
        return;
      }
      if (customFocused) {
        focusCustomTriggerAfterSubmitFailureRef.current = true;
      }
      if (!submitBlocked) {
        handleSubmit(submittedAnswers, multiSelections, answerMap, customMap);
      }
    },
    [
      currentIdx,
      customFocused,
      handleSubmit,
      questions.length,
      selectQuestion,
      submitBlocked,
    ],
  );

  // 【補足】以下 3 つの effect はフォーカス制御:
  // (1) 質問切替後にハイライト行へフォーカス、(2) Esc で自由入力を抜けたら「その他」ボタンへ、
  // (3) 送信失敗後にフォーカスが失われていたら（body にあるなら）「その他」ボタンへ戻す。
  useEffect(() => {
    if (!focusAfterQuestionChangeRef.current || !current) return;
    focusAfterQuestionChangeRef.current = false;
    const idx = selectedIdxRef.current;
    if (idx === null) return;
    if (currentAllowText && idx === current.options.length) {
      customRef.current?.focus();
    } else {
      optionRefs.current[idx]?.focus();
    }
  }, [current, currentAllowText, currentIdx]);

  useEffect(() => {
    if (customFocused || !focusCustomTriggerAfterEditRef.current) return;
    focusCustomTriggerAfterEditRef.current = false;
    customRef.current?.focus();
  }, [customFocused]);

  useEffect(() => {
    if (
      customFocused ||
      submitting ||
      !focusCustomTriggerAfterSubmitFailureRef.current
    ) {
      return;
    }
    focusCustomTriggerAfterSubmitFailureRef.current = false;
    if (
      document.activeElement === document.body ||
      document.activeElement === document.documentElement
    ) {
      customRef.current?.focus();
    }
  }, [customFocused, submitting]);

  // 【補足】自由入力欄のキー処理。IME 変換中（isComposing / keyCode 229）は無視（日本語入力の確定 Enter で送信しないため）。
  // Esc で入力欄を閉じる、Enter（textarea で Shift+Enter は改行）で次の質問へ進む/送信。
  const handleCustomInputKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
      if (e.ctrlKey || e.metaKey) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        focusCustomTriggerAfterEditRef.current = true;
        setCustomFocused(false);
      } else if (
        e.key === 'Enter' &&
        !(e.currentTarget.tagName === 'TEXTAREA' && e.shiftKey) &&
        !controlsDisabled &&
        hasCustomAnswer(customInputs[currentIdx])
      ) {
        e.preventDefault();
        e.stopPropagation();
        advanceQuestion();
      }
    },
    [advanceQuestion, controlsDisabled, currentIdx, customInputs],
  );

  // Panel-wide action shortcuts stay consistent across controls;
  // option navigation remains scoped to the roving-tabindex option group.
  // 日本語
  // パネル全体の操作ショートカット（送信・無視など）はどのコントロール上でも同じに動かし、
  // 選択肢の移動はローヴィング tabindex の選択肢グループ内にフォーカスがあるときだけ効くようにする。
  // 【補足】処理の順序:
  // 1. ブラウザ通知の設定ポップオーバーが開いている間は、送信/選択系のキーを握りつぶす（誤送信防止）。
  // 2. IME 変換中は無視。折りたたみ中は Esc / Ctrl+Enter を無効化するだけ。
  // 3. Ctrl/Cmd+Enter で送信。入力欄上ならそれ以外は入力欄に任せる。Esc で無視（キャンセル）。
  // 4. 選択肢以外にフォーカスがあるとき: ←/→ で質問移動、↑/↓ で選択肢グループへフォーカスを入れる。
  // 5. 選択肢上: ←/→ 質問移動、↓/j・↑/k 行移動、Home/End 先頭/末尾、Enter 決定して次へ、1〜9 で直接選択。
  //    Enter では、まだ選んでいない選択肢を「選んでから進む」ために、更新後の値を直接 advanceQuestion に渡している
  //    （setState は非同期なので、state 経由だと古い値で送信されてしまう）。
  const handleKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>) => {
      if (
        e.currentTarget.querySelector('[data-web-shell-notification-open]') &&
        ((e.key === 'Enter' && (e.ctrlKey || e.metaKey)) ||
          (!isEditableTarget(e.target) &&
            e.target instanceof Element &&
            e.target.closest('[data-web-shell-ask-option]') &&
            ((e.key >= '1' && e.key <= '9') ||
              e.key === 'Enter' ||
              e.key === ' ')))
      ) {
        e.preventDefault();
        return;
      }

      if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
      if (collapsed) {
        if (
          e.key === 'Escape' ||
          (e.key === 'Enter' && (e.ctrlKey || e.metaKey))
        ) {
          e.preventDefault();
        }
        return;
      }
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        if (!submitBlocked) handleSubmit();
        return;
      }
      if (isEditableTarget(e.target)) return;
      if (e.key === 'Escape') {
        if (cancelOption) {
          e.preventDefault();
          if (!controlsDisabled) handleCancel();
        }
        return;
      }
      const isOptionTarget = (e.target as HTMLElement).closest(
        '[data-web-shell-ask-option]',
      );
      if (!isOptionTarget) {
        if (!current) return;
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          handlePrevious();
        } else if (e.key === 'ArrowRight') {
          e.preventDefault();
          handleNext();
        } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          selectIndex(selectedIdxRef.current ?? 0);
        }
        return;
      }
      if (!current) return;
      const total = questionRowCount(current);
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        handlePrevious();
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        handleNext();
      } else if (e.key === 'ArrowDown' || e.key === 'j') {
        e.preventDefault();
        moveSelection(1);
      } else if (e.key === 'ArrowUp' || e.key === 'k') {
        e.preventDefault();
        moveSelection(-1);
      } else if (e.key === 'Home') {
        e.preventDefault();
        if (total > 0) selectIndex(0);
      } else if (e.key === 'End') {
        e.preventDefault();
        if (total > 0) selectIndex(total - 1);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        if (controlsDisabled || total === 0) return;
        const idx = selectedIdxRef.current ?? 0;
        if (
          currentAllowText &&
          idx === current.options.length &&
          !hasCustomAnswer(customInputs[currentIdx])
        ) {
          chooseOption(idx);
        } else {
          if (isMulti && idx < current.options.length) {
            const value = optionValue(idx);
            const selected = selectedMulti[currentIdx] || [];
            if (!selected.includes(value)) {
              const nextSelectedMulti = {
                ...selectedMulti,
                [currentIdx]: [...selected, value],
              };
              draftDirtyRef.current = true;
              setSelectedMulti(nextSelectedMulti);
              advanceQuestion(
                buildResult(nextSelectedMulti),
                nextSelectedMulti,
              );
              return;
            }
          } else if (
            !isMulti &&
            !currentRequired &&
            idx < current.options.length
          ) {
            const value = optionValue(idx);
            if (answers[currentIdx] !== value) {
              const nextAnswers = { ...answers, [currentIdx]: value };
              const nextCustomInputs = { ...customInputs };
              delete nextCustomInputs[currentIdx];
              draftDirtyRef.current = true;
              setAnswers(nextAnswers);
              setCustomInputs(nextCustomInputs);
              advanceQuestion(
                buildResult(selectedMulti, nextAnswers, nextCustomInputs),
                selectedMulti,
                nextAnswers,
                nextCustomInputs,
              );
              return;
            }
          }
          advanceQuestion();
        }
      } else if (e.key >= '1' && e.key <= '9') {
        const idx = parseInt(e.key, 10) - 1;
        if (idx < total) {
          e.preventDefault();
          if (!controlsDisabled) chooseOption(idx);
        }
      }
    },
    [
      advanceQuestion,
      answers,
      buildResult,
      cancelOption,
      chooseOption,
      collapsed,
      controlsDisabled,
      current,
      currentAllowText,
      currentIdx,
      currentRequired,
      customInputs,
      handleCancel,
      handleNext,
      handlePrevious,
      handleSubmit,
      isMulti,
      moveSelection,
      selectedMulti,
      selectIndex,
      submitBlocked,
    ],
  );

  // Pull focus to the current option (or the custom input while editing) when
  // this question becomes the topmost one or a new request arrives. See
  // ToolApproval's matching effect for the prev-flag reasoning.
  // 日本語
  // この質問が最前面になったとき、または新しいリクエストが届いたときに、現在の選択肢（編集中なら自由入力欄）へ
  // フォーカスを引き寄せる。直前値フラグ（prev-flag）を使う理由は ToolApproval の対応する effect を参照。
  // 【補足】keyboardActive が false → true に変わった瞬間か、リクエストが変わった瞬間だけフォーカスし、
  // 毎回の再描画でフォーカスを奪い続けないようにしている。
  const prevKeyboardActiveRef = useRef(false);
  const prevRequestIdRef = useRef(request.id);
  useEffect(() => {
    const wasActive = prevKeyboardActiveRef.current;
    const prevRequestId = prevRequestIdRef.current;
    prevKeyboardActiveRef.current = keyboardActive;
    if (!keyboardActive || !current) return;
    const requestChanged = request.id !== prevRequestId;
    if (requestChanged && currentIdx !== 0) return;
    if (wasActive && !requestChanged) return;
    prevRequestIdRef.current = request.id;
    const idx = selectedIdxRef.current;
    if (idx === null) return;
    if (currentAllowText && idx === current.options.length) {
      customRef.current?.focus();
    } else {
      optionRefs.current[idx]?.focus();
    }
  }, [current, currentAllowText, currentIdx, keyboardActive, request.id]);

  // 【補足】質問が無ければ何も描画しない（フックの呼び出し順を保つため、早期 return はすべての Hook 呼び出しの後に置く）。
  if (questions.length === 0) return null;

  const displayIdx = Math.min(currentIdx, questions.length - 1);
  const isLastQuestion = currentIdx === questions.length - 1;
  const isSingleQuestion = questions.length === 1;
  const hasCurrentCustomAnswer =
    currentAllowText && hasCustomAnswer(customInputs[currentIdx]);
  const isEmptyCustomTrigger =
    currentAllowText &&
    current !== undefined &&
    !customFocused &&
    selectedIdx === current.options.length &&
    !hasCurrentCustomAnswer;
  // 【補足】画面下部に出すショートカットの案内文を、状態（自由入力中か・複数選択か・最後の質問か・質問が 1 問だけか）
  // に応じて切り替える。2 問目以降なら「← 前へ」の案内を前に付ける。
  const contextualShortcutHint =
    customFocused && !hasCurrentCustomAnswer
      ? t('askUser.shortcuts.inputEmpty')
      : isEmptyCustomTrigger
        ? t(
            isMulti
              ? 'askUser.shortcuts.customTriggerMulti'
              : 'askUser.shortcuts.customTrigger',
          )
        : customFocused
          ? t(
              isSingleQuestion
                ? 'askUser.shortcuts.inputSingle'
                : isLastQuestion
                  ? 'askUser.shortcuts.inputFinal'
                  : 'askUser.shortcuts.inputNext',
            )
          : isMulti
            ? t(
                isSingleQuestion
                  ? 'askUser.shortcuts.multiSingle'
                  : isLastQuestion
                    ? 'askUser.shortcuts.multiFinal'
                    : 'askUser.shortcuts.multiNext',
              )
            : t(
                isSingleQuestion
                  ? 'askUser.shortcuts.optionsSingle'
                  : isLastQuestion
                    ? 'askUser.shortcuts.optionsFinal'
                    : 'askUser.shortcuts.optionsNext',
              );
  const shortcutHint =
    currentIdx > 0 && !customFocused
      ? `${t('askUser.shortcuts.previous')} · ${contextualShortcutHint}`
      : contextualShortcutHint;

  // 【補足】JSX 内の既存コメント（{/* ... */}）の訳:
  // - "Header line like CLI": CLI と同様の見出し行。
  // - "Progress indicator + collapse toggle": 進捗表示（質問数のタブ）と折りたたみボタン。
  // - "Question text": 質問文。
  // - "Options list — roving tabindex. ...": 選択肢リスト（ローヴィング tabindex）。単一選択は radio の意味付け
  //   （radiogroup/radio + aria-checked）でスクリーンリーダーに排他性を伝え、複数選択はトグルボタン（aria-pressed）を使う。
  //   「その他」行は入力欄を表示するトリガー（ボタンの中に対話的要素を入れ子にしないため、入力欄はボタンの外に置く）。
  // - "Other / custom input option": 「その他」/ 自由入力の選択肢。
  // 【補足】onMouseDown: 入力欄やボタン以外をクリックしたらパネル自体にフォーカスし、キーボードショートカットを受けられるようにする。
  return (
    <div
      className={`${styles.question} ${
        variant === 'floating' ? styles.floating : ''
      } ${collapsed ? styles.collapsed : ''}`}
      data-web-shell-ask-panel
      role="dialog"
      tabIndex={-1}
      aria-label={localizeToolDisplayName('ask_user_question', t)}
      // aria-labelledby wins over aria-label, so when expanded name the dialog
      // with BOTH the tool name and the question (otherwise the tool-name
      // context is dropped). The tool-name span is display:none but accname
      // still uses a directly-referenced hidden element's text.
      // 日本語
      // aria-labelledby は aria-label より優先されるので、展開時はツール名と質問文の「両方」で
      // ダイアログを命名する（そうしないとツール名の文脈が失われる）。ツール名の span は display:none だが、
      // アクセシブルネーム計算（accname）は直接参照された非表示要素のテキストも使う。
      aria-labelledby={collapsed ? undefined : `${headingId} ${questionTextId}`}
      onMouseDown={(e) => {
        const target = e.target as HTMLElement;
        if (isEditableTarget(target) || target.closest('button, a[href]')) {
          return;
        }
        e.currentTarget.focus();
      }}
      onKeyDown={handleKeyDown}
    >
      {/* Header line like CLI */}
      <div className={styles.titleLine}>
        <span className={styles.icon} aria-hidden="true">
          ?
        </span>
        <span className={styles.toolName} id={headingId}>
          {localizeToolDisplayName('ask_user_question', t)}
        </span>
        <span className={styles.toolDesc}>
          {t('askUser.progress', {
            current: displayIdx + 1,
            total: questions.length,
          })}
        </span>

        {/* Progress indicator + collapse toggle */}
        <div className={styles.topRight}>
          <div className={styles.tabs}>
            {questions.map((_, i) => (
              <span
                key={i}
                className={`${styles.tab} ${
                  i === currentIdx ? styles.tabActive : ''
                }`}
                aria-hidden="true"
              />
            ))}
          </div>
          <button
            type="button"
            className={styles.collapseButton}
            onClick={() => setCollapsed((c) => !c)}
            aria-expanded={!collapsed}
            aria-label={collapsed ? t('common.expand') : t('common.collapse')}
            title={collapsed ? t('common.expand') : t('common.collapse')}
          >
            {collapsed ? t('common.expand') : t('common.collapse')}
            <svg
              aria-hidden="true"
              viewBox="0 0 16 16"
              className={`${styles.collapseIcon} ${
                collapsed ? styles.collapseIconCollapsed : ''
              }`}
            >
              <path
                d="M4 10l4-4 4 4"
                fill="none"
                stroke="currentColor"
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth="1.5"
              />
            </svg>
          </button>
          <BrowserNotificationControl />
        </div>
      </div>

      {!collapsed && (
        <>
          {current ? (
            /* Question content （質問の内容） */
            <>
              {/* Question text */}
              <p className={styles.text} id={questionTextId}>
                {current.question}
                {isMulti && (
                  <span className={styles.multiHint}>
                    {' '}
                    ({t('askUser.multiHint')})
                  </span>
                )}
              </p>
              <p className={styles.description}>{t('askUser.selectAnswer')}</p>

              {/* Options list — roving tabindex. Single-select uses radio
                  semantics (radiogroup/radio + aria-checked) so screen readers
                  convey mutual exclusivity; multi-select uses toggle buttons
                  (aria-pressed). The "Other" row is a trigger that reveals a
                  text input (kept out of the button so interactive content isn't
                  nested in a button). */}
              <div
                className={styles.options}
                role={isMulti ? 'group' : 'radiogroup'}
                aria-labelledby={questionTextId}
              >
                {current.options.map((opt, i) => {
                  const isActive = i === selectedIdx;
                  const isSelected = isMulti
                    ? (selectedMulti[currentIdx] || []).includes(optionValue(i))
                    : answers[currentIdx] === optionValue(i);

                  return (
                    <button
                      key={optionValue(i)}
                      type="button"
                      ref={(el) => {
                        optionRefs.current[i] = el;
                      }}
                      className={`${styles.option} ${
                        isSelected ? styles.optionSelected : ''
                      }`}
                      data-web-shell-ask-option
                      tabIndex={isActive ? 0 : -1}
                      role={isMulti ? undefined : 'radio'}
                      aria-checked={isMulti ? undefined : isSelected}
                      aria-pressed={isMulti ? isSelected : undefined}
                      aria-keyshortcuts={i < 9 ? String(i + 1) : undefined}
                      disabled={controlsDisabled}
                      onClick={() => chooseOption(i)}
                      onFocus={() => rememberSelectedIndex(i)}
                    >
                      <span className={styles.pointer} aria-hidden="true">
                        {isActive ? '›' : ' '}
                      </span>
                      <span className={styles.optionNum} aria-hidden="true">
                        {i + 1}
                      </span>
                      <span className={styles.optionContent}>
                        <span className={styles.optionLabel}>{opt.label}</span>
                        {opt.description && (
                          <span className={styles.optionDesc}>
                            {opt.description}
                          </span>
                        )}
                      </span>
                    </button>
                  );
                })}

                {/* Other / custom input option */}
                {currentAllowText &&
                  (() => {
                    const isCustomActive =
                      selectedIdx === current.options.length;
                    const hasCustomValue = hasCustomAnswer(
                      customInputs[currentIdx],
                    );
                    return (
                      <div
                        className={`${styles.option} ${
                          hasCustomValue ? styles.optionSelected : ''
                        }`}
                        // The whole row is clickable (it carries cursor:pointer via
                        // styles.option), so clicks on the padding — not just the
                        // inner trigger/input — activate the "Other" option. The
                        // trigger button has no onClick of its own; its click (and
                        // native Enter/Space activation) bubbles up to here.
                        // 日本語
                        // 行全体がクリック可能（styles.option で cursor:pointer が付く）なので、内側のトリガーや入力欄だけでなく
                        // 余白部分のクリックでも「その他」が有効になる。トリガーボタン自体は onClick を持たず、そのクリック
                        // （およびネイティブの Enter/Space による起動）はここまでバブリング（伝播）してくる。
                        onClick={() => {
                          if (!controlsDisabled) {
                            chooseOption(current.options.length);
                          }
                        }}
                        onMouseDown={(e) => {
                          if (!customFocused || isEditableTarget(e.target)) {
                            return;
                          }
                          e.preventDefault();
                          e.stopPropagation();
                        }}
                      >
                        <span className={styles.pointer} aria-hidden="true">
                          {isCustomActive ? '›' : ' '}
                        </span>
                        <span className={styles.editIcon} aria-hidden="true">
                          <svg viewBox="0 0 16 16">
                            <path
                              d="M3.2 10.9 4 7.8 10.8 1l3.2 3.2-6.8 6.8-3 .8zM10 1.8l3.2 3.2M3 14h10"
                              fill="none"
                              stroke="currentColor"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            />
                          </svg>
                        </span>
                        {customFocused ? (
                          multilineSession ? (
                            <textarea
                              rows={Math.min(
                                6,
                                Math.max(
                                  1,
                                  (customInputs[currentIdx] || '').split('\n')
                                    .length,
                                ),
                              )}
                              className={`${styles.customInput} ${styles.customTextarea}`}
                              placeholder={
                                customInputLabel ?? t('askUser.typePlaceholder')
                              }
                              value={customInputs[currentIdx] || ''}
                              aria-label={
                                customInputLabel ?? t('askUser.typePlaceholder')
                              }
                              maxLength={current.maxTextLength}
                              disabled={controlsDisabled}
                              onChange={(e) => {
                                draftDirtyRef.current = true;
                                setCustomInputs({
                                  ...customInputs,
                                  [currentIdx]: e.target.value,
                                });
                              }}
                              // Clicking inside the textarea positions the caret;
                              // don't let it bubble to the row's onClick and
                              // re-trigger the option choice.
                              // textarea 内のクリックはキャレット位置の指定なので、行の onClick へ伝播させて選択処理を再実行させない。
                              onClick={(e) => e.stopPropagation()}
                              onFocus={() =>
                                rememberSelectedIndex(current.options.length)
                              }
                              onBlur={() => setCustomFocused(false)}
                              onKeyDown={handleCustomInputKeyDown}
                              autoFocus
                            />
                          ) : (
                            <input
                              type="text"
                              className={styles.customInput}
                              placeholder={
                                customInputLabel ?? t('askUser.typePlaceholder')
                              }
                              value={customInputs[currentIdx] || ''}
                              aria-label={
                                customInputLabel ?? t('askUser.typePlaceholder')
                              }
                              maxLength={current.maxTextLength}
                              disabled={controlsDisabled}
                              onChange={(e) => {
                                draftDirtyRef.current = true;
                                setCustomInputs({
                                  ...customInputs,
                                  [currentIdx]: e.target.value,
                                });
                              }}
                              // Clicking inside the input positions the caret; don't
                              // let it bubble to the row's onClick and re-trigger the
                              // option choice.
                              // input 内のクリックはキャレット位置の指定なので、行の onClick へ伝播させて選択処理を再実行させない。
                              onClick={(e) => e.stopPropagation()}
                              onFocus={() =>
                                rememberSelectedIndex(current.options.length)
                              }
                              onBlur={() => setCustomFocused(false)}
                              onKeyDown={handleCustomInputKeyDown}
                              autoFocus
                            />
                          )
                        ) : (
                          <button
                            type="button"
                            ref={customRef}
                            className={`${styles.customTrigger} ${
                              hasCustomValue ? '' : styles.optionPlaceholder
                            } ${
                              hasCustomValue &&
                              (customInputs[currentIdx]?.includes('\n') ??
                                false)
                                ? styles.customTriggerMultiline
                                : ''
                            }`}
                            data-web-shell-ask-option
                            tabIndex={isCustomActive ? 0 : -1}
                            role={isMulti ? undefined : 'radio'}
                            aria-checked={isMulti ? undefined : hasCustomValue}
                            aria-pressed={isMulti ? hasCustomValue : undefined}
                            aria-keyshortcuts={
                              current.options.length < 9
                                ? String(current.options.length + 1)
                                : undefined
                            }
                            disabled={controlsDisabled}
                            onFocus={() =>
                              rememberSelectedIndex(current.options.length)
                            }
                          >
                            {hasCustomValue
                              ? customInputs[currentIdx]
                              : (customInputLabel ??
                                t('askUser.typePlaceholder'))}
                          </button>
                        )}
                      </div>
                    );
                  })()}
              </div>
            </>
          ) : null}
          <div className={styles.actions}>
            <p className={styles.shortcuts} title={shortcutHint}>
              {shortcutHint}
            </p>
            {onAskDetails && (
              <button
                type="button"
                className={styles.detailsButton}
                disabled={controlsDisabled}
                title={t('askUser.askDetailsHint')}
                onClick={onAskDetails}
              >
                {t('askUser.askDetails')}
              </button>
            )}
            {cancelOption && (
              <button
                type="button"
                className={styles.ignoreButton}
                disabled={controlsDisabled}
                aria-keyshortcuts="Escape"
                data-shortcut="Esc"
                onClick={handleCancel}
              >
                {t('askUser.ignore')}
              </button>
            )}
            {questions.length > 1 && (
              <>
                <button
                  type="button"
                  className={styles.button}
                  disabled={submitting || currentIdx <= 0}
                  onClick={handlePrevious}
                >
                  {t('common.previous')}
                </button>
                <button
                  type="button"
                  className={styles.button}
                  disabled={submitting || currentIdx >= questions.length - 1}
                  onClick={handleNext}
                >
                  {t('common.next')}
                </button>
              </>
            )}
            <button
              type="button"
              className={`${styles.button} ${styles.submitButton}`}
              disabled={submitBlocked || !allQuestionsAnswered}
              aria-busy={submitting}
              aria-keyshortcuts="Control+Enter Meta+Enter"
              data-shortcut={submitShortcutLabel}
              onClick={() => handleSubmit()}
            >
              {submitting ? (
                <>
                  <Spinner
                    className={styles.submitSpinner}
                    aria-hidden="true"
                  />
                  {t('askUser.submitting')}
                </>
              ) : (
                t('askUser.submit')
              )}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
