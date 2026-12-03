// 【補足】このファイルの役割: ユーザーが入力欄にタイプ中のテキストを LLM で分類し、
// 「新しいセッションで始めた方がよい（new_session）」または「本筋と無関係な短い質問なので
// /btw（横道の質問）で聞くとよい（btw）」という提案バナーを出すかを決めるフック。
// - 呼び出し元: client/App.tsx（useNewSessionSuggestion）
// - LLM 呼び出し: daemon-react-sdk の generateSessionContent（ストリーミングで JSON を生成させる）
// 処理の流れ: 入力変化 → 事前条件（長さ・会話量・コンテキスト使用率など）で絞り込み →
// 700ms のデバウンス → LLM に分類させる → 信頼度 0.75 以上なら提案を表示。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Message } from '../adapters/types';
import type { DaemonSessionActions } from '@qwen-code/web-shell/daemon-react-sdk';

// 【補足】しきい値:
// MIN_PROMPT_LENGTH: 分類する入力の最小文字数 / MIN_BTW_MESSAGE_COUNT: btw を許可する最小メッセージ数
// MIN_MESSAGE_COUNT・MIN_CONTEXT_USAGE_RATIO: new_session を許可する会話量またはコンテキスト使用率
// MIN_EXPLICIT_CUE_*: 「新しいタスク」等の明示的な合図がある場合の緩い条件
// REQUEST_DEBOUNCE_MS: 入力が止まってから LLM を呼ぶまでの待ち時間
// SUPPRESS_MS: ユーザーが提案を抑止した後に再表示しない時間（10 分）
// MIN_CONFIDENCE: 提案を表示する最低の信頼度
// MAX_RECENT_MESSAGES・MAX_MESSAGE_TEXT_CHARS: プロンプトに含める直近メッセージ数と 1 件の最大文字数
const MIN_PROMPT_LENGTH = 12;
const MIN_BTW_MESSAGE_COUNT = 2;
const MIN_MESSAGE_COUNT = 8;
const MIN_CONTEXT_USAGE_RATIO = 0.35;
const MIN_EXPLICIT_CUE_MESSAGE_COUNT = 2;
const MIN_EXPLICIT_CUE_CONTEXT_USAGE_RATIO = 0.1;
const REQUEST_DEBOUNCE_MS = 700;
const SUPPRESS_MS = 10 * 60 * 1000;
const MIN_CONFIDENCE = 0.75;
const MAX_RECENT_MESSAGES = 8;
const MAX_MESSAGE_TEXT_CHARS = 280;

// 【補足】「続けて」「OK」「テストを走らせて」など、明らかに現在の作業の続きである入力のパターン
// （中国語・英語）。これらに一致したら new_session を提案しない。
const FOLLOWUP_LIKE_PATTERNS = [
  /^继续[吧呢]?$/,
  /^行[吧吗]?$/,
  /^好的?$/,
  /^再[看试说解释改跑补].*/,
  /^顺手.*/,
  /^上面.*/,
  /^刚才.*/,
  /^这个报错.*/,
  /^那你.*/,
  /^帮我修.*/,
  /^帮我看下.*/,
  /^跑(一下)?(测试|看看).*/,
  /^这个实现.*/,
  /^这个 PR.*/i,
  /^继续当前.*/,
  /^continue$/i,
  /^ok(?:ay)?$/i,
  /^retry$/i,
  /^fix (?:that|this|it)/i,
  /^run (?:the )?tests?/i,
];

// 【補足】「新しい機能/タスク」「設計文書を書いて」「ブレインストーム」など、新しい作業の明示的な合図。
// 一致した場合は new_session を許可する条件を緩める。
const EXPLICIT_NEW_TASK_PATTERNS = [
  /新的?(功能|任务|方向|话题)/,
  /写(一篇)?(设计文档|文档|spec|方案)/i,
  /产品方案/,
  /脑爆/,
  /另一个(功能|方向|任务|主题)/,
  /不继续当前/,
  /切到(一个)?新的?(任务|方向|话题)/,
  /start (a )?new/i,
  /new (feature|task|design|spec|doc|workflow)/i,
  /product (design|plan|spec)/i,
  /brainstorm/i,
];

type SuggestionKind = 'btw' | 'new_session' | 'none';

interface ComposerSuggestionDecision {
  suggestion: SuggestionKind;
  confidence: number;
}

// 【補足】表示中の提案。Exclude<T, 'none'> はユニオン型から 'none' を除いた型（'btw' | 'new_session'）。
// classifiedInput は分類対象になった入力、sourceSessionId は分類時のセッション ID。
export interface NewSessionSuggestionState {
  suggestion: Exclude<SuggestionKind, 'none'>;
  classifiedInput: string;
  sourceSessionId: string;
}

export interface UseNewSessionSuggestionOptions {
  enabled: boolean;
  messages: Message[];
  sessionId?: string;
  contextUsageRatio: number;
  isRunning: boolean;
  dialogOpen: boolean;
  hasAttachments: boolean | null;
  generateContent?: DaemonSessionActions['generateSessionContent'];
}

export interface UseNewSessionSuggestionReturn {
  suggestion: NewSessionSuggestionState | null;
  updateInput: (inputText: string) => void;
  dismiss: () => void;
  suppress: () => void;
}

function isFollowupLike(text: string): boolean {
  const trimmed = text.trim();
  return FOLLOWUP_LIKE_PATTERNS.some((pattern) => pattern.test(trimmed));
}

function hasExplicitNewTaskCue(text: string): boolean {
  const trimmed = text.trim();
  return EXPLICIT_NEW_TASK_PATTERNS.some((pattern) => pattern.test(trimmed));
}

type VisibleConversationMessage = Extract<
  Message,
  { role: 'user' | 'assistant' }
> & {
  content: string;
};

// 【補足】表示中の user/assistant メッセージのうち直近 MAX_RECENT_MESSAGES 件を、
// 1 件あたり MAX_MESSAGE_TEXT_CHARS 文字に切り詰めて返す（プロンプトのトークン量を抑えるため）。
// filter に型ガード（`message is VisibleConversationMessage`）を渡すことで、結果の配列の型も絞り込まれる。
function summarizeMessages(
  messages: Message[],
): Array<{ role: 'user' | 'assistant'; text: string }> {
  const visible = messages.filter(
    (message): message is VisibleConversationMessage =>
      (message.role === 'user' || message.role === 'assistant') &&
      typeof message.content === 'string' &&
      message.content.trim().length > 0,
  );
  return visible.slice(-MAX_RECENT_MESSAGES).map((message) => ({
    role: message.role,
    text: message.content.trim().slice(0, MAX_MESSAGE_TEXT_CHARS),
  }));
}

// 【補足】分類用の LLM プロンプトを組み立てる。保守的に判断し、迷ったら "none" を選ぶよう指示し、
// 許可されていない選択肢は選ばないよう明示する。出力は JSON のみを要求する。
function buildPrompt(params: {
  recentMessages: Array<{ role: 'user' | 'assistant'; text: string }>;
  currentInput: string;
  contextUsageRatio: number;
  messageCount: number;
  allowBtw: boolean;
  allowNewSession: boolean;
}): string {
  const recent = params.recentMessages
    .map((message, index) => `${index + 1}. ${message.role}: ${message.text}`)
    .join('\n');
  return [
    "You are deciding how a user's new message should be handled in the current coding session.",
    'Choose "new_session" only when the message is clearly a different task or topic and continuing here would add context noise.',
    'Choose "btw" only for a brief side question that can be answered without changing the main task or adding its answer to the main conversation context.',
    'Choose "none" for follow-ups, implementation continuations, debugging iterations, review follow-ups, and adjacent discussion about the same repo, PR, bug, or feature.',
    'Be conservative. When in doubt, choose "none".',
    `Allowed actions: btw=${params.allowBtw ? 'yes' : 'no'}, new_session=${params.allowNewSession ? 'yes' : 'no'}. Never choose an action marked no.`,
    'Return JSON only with keys: suggestion ("btw", "new_session", or "none") and confidence (0-1 number).',
    '',
    `Context usage ratio: ${params.contextUsageRatio.toFixed(2)}`,
    `Visible message count: ${params.messageCount}`,
    '',
    'Recent visible messages:',
    recent || '(none)',
    '',
    'Current user input:',
    params.currentInput,
  ].join('\n');
}

// 【補足】LLM の出力を JSON として解析し、suggestion と confidence（0〜1）を検証する。不正なら null。
function tryParseDecision(text: string): ComposerSuggestionDecision | null {
  try {
    const parsed = JSON.parse(text) as Partial<ComposerSuggestionDecision>;
    if (
      parsed.suggestion !== 'btw' &&
      parsed.suggestion !== 'new_session' &&
      parsed.suggestion !== 'none'
    ) {
      return null;
    }
    if (
      typeof parsed.confidence !== 'number' ||
      !Number.isFinite(parsed.confidence) ||
      parsed.confidence < 0 ||
      parsed.confidence > 1
    ) {
      return null;
    }
    return {
      suggestion: parsed.suggestion,
      confidence: parsed.confidence,
    };
  } catch {
    return null;
  }
}

function parseDecision(text: string): ComposerSuggestionDecision | null {
  const direct = tryParseDecision(text);
  if (direct) return direct;
  // Despite the JSON-only instruction, the model sometimes wraps a perfectly
  // valid decision in prose or a code fence (observed live: prose preamble +
  // bare JSON on ~1 of 3 runs). A bare JSON.parse throws and the warranted
  // suggestion is silently dropped — a pure recall loss. Recover by slicing
  // from the first '{' to the last '}' and re-parsing; anything still
  // unparseable or mis-shaped stays null, so the gate remains fail-closed
  // (the banner can only ever be under-shown, never mis-shown).
  // JSON のみという指示にもかかわらず、モデルは完全に有効な判定を文章やコードフェンスで
  // 包むことがある（実際に観測: 約 3 回に 1 回、前置きの文章 + むき出しの JSON）。素の JSON.parse は
  // 例外を投げ、出すべき提案が黙って捨てられる — 純粋な再現率（recall）の損失である。
  // 最初の '{' から最後の '}' までを切り出して再解析することで回復する。それでも解析できない、
  // あるいは形が不正なものは null のままなので、判定は安全側に倒れる（fail-closed）
  // （バナーは出なさすぎることはあっても、誤って出ることはない）。
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  const sliced = text.slice(start, end + 1);
  if (sliced === text) return null;
  return tryParseDecision(sliced);
}

export function useNewSessionSuggestion({
  enabled,
  messages,
  sessionId,
  contextUsageRatio,
  isRunning,
  dialogOpen,
  hasAttachments,
  generateContent,
}: UseNewSessionSuggestionOptions): UseNewSessionSuggestionReturn {
  const [suggestion, setSuggestion] =
    useState<NewSessionSuggestionState | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const suppressUntilRef = useRef(0);
  const currentInputRef = useRef('');
  const suggestionRef = useRef<NewSessionSuggestionState | null>(null);
  const latestSessionIdRef = useRef(sessionId);

  const recentMessages = useMemo(() => summarizeMessages(messages), [messages]);
  // 【補足】最新のオプションを ref に保持し、scheduleInput が依存配列なしで常に最新値を読めるようにする。
  const optionsRef = useRef({
    enabled,
    recentMessages,
    sessionId,
    contextUsageRatio,
    isRunning,
    dialogOpen,
    hasAttachments,
    generateContent,
  });
  optionsRef.current = {
    enabled,
    recentMessages,
    sessionId,
    contextUsageRatio,
    isRunning,
    dialogOpen,
    hasAttachments,
    generateContent,
  };

  const clearPending = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  const clearSuggestion = useCallback(() => {
    if (suggestionRef.current === null) return;
    suggestionRef.current = null;
    setSuggestion(null);
  }, []);

  const dismiss = useCallback(() => {
    clearSuggestion();
    clearPending();
  }, [clearPending, clearSuggestion]);

  // 【補足】提案を閉じ、さらに SUPPRESS_MS（10 分）の間は新しい提案を出さない。
  const suppress = useCallback(() => {
    suppressUntilRef.current = Date.now() + SUPPRESS_MS;
    clearSuggestion();
    clearPending();
  }, [clearPending, clearSuggestion]);

  // 【補足】入力ごとに呼ばれる。手順:
  // 1) 保留中のタイマー/LLM 要求を取り消す
  // 2) 無効・短すぎ・実行中・ダイアログ表示中・抑止期間中なら提案を消して終了
  // 3) btw（添付なし・会話が少しある）と new_session（続きの入力でない・会話量/使用率が十分）の可否を判定
  // 4) デバウンス後に LLM へストリーミング要求し、delta を連結して最後に判定を解析
  // 5) 許可された種類で信頼度が十分なら提案を設定、それ以外は消す
  // abortRef.current !== controller のチェックで、新しい入力に置き換えられた古い要求の結果を無視する。
  const scheduleInput = useCallback(
    (inputText: string) => {
      clearPending();
      const {
        enabled: currentEnabled,
        recentMessages: currentRecentMessages,
        sessionId: currentSessionId,
        contextUsageRatio: currentContextUsageRatio,
        isRunning: currentIsRunning,
        dialogOpen: currentDialogOpen,
        hasAttachments: currentHasAttachments,
        generateContent: currentGenerateContent,
      } = optionsRef.current;
      if (!currentEnabled || !currentGenerateContent || !currentSessionId) {
        clearSuggestion();
        return;
      }
      const trimmed = inputText.trim();
      if (trimmed.length < MIN_PROMPT_LENGTH) {
        clearSuggestion();
        return;
      }
      const explicitNewTaskCue = hasExplicitNewTaskCue(trimmed);
      if (currentIsRunning || currentDialogOpen) {
        clearSuggestion();
        return;
      }
      const allowBtw =
        currentHasAttachments === false &&
        currentRecentMessages.length >= MIN_BTW_MESSAGE_COUNT;
      const allowNewSession =
        !isFollowupLike(trimmed) &&
        (explicitNewTaskCue
          ? currentRecentMessages.length >= MIN_EXPLICIT_CUE_MESSAGE_COUNT ||
            currentContextUsageRatio >= MIN_EXPLICIT_CUE_CONTEXT_USAGE_RATIO
          : currentRecentMessages.length >= MIN_MESSAGE_COUNT ||
            currentContextUsageRatio >= MIN_CONTEXT_USAGE_RATIO);
      if (!allowBtw && !allowNewSession) {
        clearSuggestion();
        return;
      }
      if (Date.now() < suppressUntilRef.current) {
        clearSuggestion();
        return;
      }

      clearSuggestion();
      timerRef.current = setTimeout(() => {
        const controller = new AbortController();
        abortRef.current = controller;
        const prompt = buildPrompt({
          recentMessages: currentRecentMessages,
          currentInput: trimmed,
          contextUsageRatio: currentContextUsageRatio,
          messageCount: currentRecentMessages.length,
          allowBtw,
          allowNewSession,
        });
        void (async () => {
          let text = '';
          try {
            for await (const event of currentGenerateContent(prompt, {
              signal: controller.signal,
            })) {
              if (abortRef.current !== controller) return;
              if (event.type === 'delta') {
                text += event.text;
              } else if (event.type === 'error') {
                if (abortRef.current === controller) {
                  clearSuggestion();
                }
                return;
              }
            }
            if (abortRef.current !== controller) return;
            const decision = parseDecision(text.trim());
            if (
              decision &&
              decision.suggestion !== 'none' &&
              ((decision.suggestion === 'btw' && allowBtw) ||
                (decision.suggestion === 'new_session' && allowNewSession)) &&
              decision.confidence >= MIN_CONFIDENCE
            ) {
              const nextSuggestion = {
                suggestion: decision.suggestion,
                classifiedInput: trimmed,
                sourceSessionId: currentSessionId,
              } satisfies NewSessionSuggestionState;
              suggestionRef.current = nextSuggestion;
              setSuggestion(nextSuggestion);
              return;
            }
            clearSuggestion();
          } catch {
            if (!controller.signal.aborted) {
              clearSuggestion();
            }
          } finally {
            if (abortRef.current === controller) {
              abortRef.current = null;
            }
          }
        })();
      }, REQUEST_DEBOUNCE_MS);
    },
    [clearPending, clearSuggestion],
  );

  const updateInput = useCallback(
    (inputText: string) => {
      currentInputRef.current = inputText;
      scheduleInput(inputText);
    },
    [scheduleInput],
  );

  // 【補足】セッション切替時は提案を破棄する。条件（実行状態・会話内容など）が変わるたびに、
  // 現在の入力で判定をやり直す。
  useEffect(() => {
    if (latestSessionIdRef.current !== sessionId) {
      latestSessionIdRef.current = sessionId;
      clearPending();
      clearSuggestion();
    }
    scheduleInput(currentInputRef.current);
  }, [
    clearPending,
    clearSuggestion,
    dialogOpen,
    enabled,
    generateContent,
    hasAttachments,
    isRunning,
    recentMessages,
    scheduleInput,
    sessionId,
  ]);

  useEffect(
    () => () => {
      clearPending();
    },
    [clearPending],
  );

  return {
    suggestion,
    updateInput,
    dismiss,
    suppress,
  };
}
