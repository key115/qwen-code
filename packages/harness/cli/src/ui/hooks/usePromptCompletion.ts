/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useCallback, useRef, useEffect, useMemo } from 'react';
import { mergeModelConfig, runLogger, type Config } from '@qwen-code/core';
import type { TextBuffer } from '../components/shared/text-buffer.js';
import { isSlashCommand } from '../utils/commandUtils.js';

// 【補足】このファイルの役割: 入力途中のプロンプトの続きを LLM に予測させ、入力欄に薄い文字
// （ゴーストテキスト / ghost text）で表示する「プロンプト補完」フック。
// - 呼び出し元: packages/harness/cli/src/ui/hooks/useCommandCompletion.tsx（スラッシュコマンド補完などと統合される）。
// - 【注意】下の isPromptCompletionEnabled が false 固定のため、現状この機能は実質無効で、LLM への要求は送られない。
// 定数: 最低 5 文字から補完、入力停止後 250ms 待って要求（デバウンス）、温度 0.3・最大 64 トークンで短く決定的に生成。
export const PROMPT_COMPLETION_MIN_LENGTH = 5;
export const PROMPT_COMPLETION_DEBOUNCE_MS = 250;
const PROMPT_COMPLETION_TEMPERATURE = 0.3;
const PROMPT_COMPLETION_MAX_OUTPUT_TOKENS = 64;

export interface PromptCompletion {
  text: string;
  isLoading: boolean;
  isActive: boolean;
  accept: () => void;
  clear: () => void;
  markSelected: (selectedText: string) => void;
}

export interface UsePromptCompletionOptions {
  buffer: TextBuffer;
  config?: Config;
}

export function usePromptCompletion({
  buffer,
  config,
}: UsePromptCompletionOptions): PromptCompletion {
  // 【補足】主な状態:
  //   - ghostText / isLoadingGhostText: 表示中の補完候補と、生成中かどうか。
  //   - abortControllerRef: 実行中の LLM 要求を中断するための AbortController（Java の Future.cancel に近い）。
  //   - justSelectedSuggestion / lastSelectedTextRef: 補完を確定した直後に、同じテキストで再度補完要求しないためのフラグ。
  //   - lastRequestedTextRef: 同じテキストに対する重複要求を防ぐ。
  const [ghostText, setGhostText] = useState<string>('');
  const [isLoadingGhostText, setIsLoadingGhostText] = useState<boolean>(false);
  const abortControllerRef = useRef<AbortController | null>(null);
  const [justSelectedSuggestion, setJustSelectedSuggestion] =
    useState<boolean>(false);
  const lastSelectedTextRef = useRef<string>('');
  const lastRequestedTextRef = useRef<string>('');

  const isPromptCompletionEnabled = false;

  const clearGhostText = useCallback(() => {
    setGhostText('');
    setIsLoadingGhostText(false);
  }, []);

  const acceptGhostText = useCallback(() => {
    if (ghostText && ghostText.length > buffer.text.length) {
      buffer.setText(ghostText);
      setGhostText('');
      setJustSelectedSuggestion(true);
      lastSelectedTextRef.current = ghostText;
    }
  }, [ghostText, buffer]);

  const markSuggestionSelected = useCallback((selectedText: string) => {
    setJustSelectedSuggestion(true);
    lastSelectedTextRef.current = selectedText;
  }, []);

  // 【補足】補完候補を生成する。手順:
  //   1. 前回と同じテキストなら何もしない。実行中の要求があれば中断する。
  //   2. 短すぎる・スラッシュコマンド・@ 参照を含む・無効設定の場合は候補を消して終わる。
  //   3. 用途 'suggestion' でモデルを選び、温度と最大出力トークンを上書きした設定で選び直す。
  //   4. 推論（inference）を実行し、応答のテキストブロックを連結する。
  //   5. 応答がユーザー入力で始まっていれば候補として表示し、そうでなければ消す。
  // 中断（AbortError）は正常系とみなしてログを出さない。
  const generatePromptSuggestions = useCallback(async () => {
    const trimmedText = buffer.text.trim();

    if (trimmedText === lastRequestedTextRef.current) {
      return;
    }

    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }

    if (
      trimmedText.length < PROMPT_COMPLETION_MIN_LENGTH ||
      !config ||
      isSlashCommand(trimmedText) ||
      trimmedText.includes('@') ||
      !isPromptCompletionEnabled
    ) {
      clearGhostText();
      lastRequestedTextRef.current = '';
      return;
    }

    lastRequestedTextRef.current = trimmedText;
    setIsLoadingGhostText(true);

    abortControllerRef.current = new AbortController();
    const signal = abortControllerRef.current.signal;

    try {
      const prompt = `You are a professional prompt engineering assistant. Complete the user's partial prompt with expert precision and clarity. User's input: "${trimmedText}" Continue this prompt by adding specific, actionable details that align with the user's intent. Focus on: clear, precise language; structured requirements; professional terminology; measurable outcomes. Length Guidelines: Keep suggestions concise (ideally 10-20 characters); prioritize brevity while maintaining clarity; use essential keywords only; avoid redundant phrases. Start your response with the exact user text ("${trimmedText}") followed by your completion. Provide practical, implementation-focused suggestions rather than creative interpretations. Format: Plain text only. Single completion. Match the user's language. Emphasize conciseness over elaboration.`;

      const manager = config.getModelProviderManager();
      const baseSelection = await manager.select({ purpose: 'suggestion' });
      const resolution = await manager.select({
        purpose: 'suggestion',
        overrideSelection: {
          model: baseSelection.model,
          config: mergeModelConfig(baseSelection.config, {
            sampling: { temperature: PROMPT_COMPLETION_TEMPERATURE },
            context: { maxOutputTokens: PROMPT_COMPLETION_MAX_OUTPUT_TOKENS },
          }),
        },
      });
      signal.throwIfAborted();
      const request = {
        resolution,
        prompt: { messages: [{ role: 'user' as const, content: prompt }] },
        control: { signal },
      };
      const message = await (await manager.inference(request)).completed;
      const response = message.blocks
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('');

      if (signal.aborted) {
        return;
      }

      if (response) {
        const responseText = response;

        if (responseText) {
          const suggestionText = responseText.trim();

          if (
            suggestionText.length > 0 &&
            suggestionText.startsWith(trimmedText)
          ) {
            setGhostText(suggestionText);
          } else {
            clearGhostText();
          }
        }
      }
    } catch (error) {
      if (
        !(
          signal.aborted ||
          (error instanceof Error && error.name === 'AbortError')
        )
      ) {
        runLogger.warn(
          `[WARN] prompt completion failed: : (${error instanceof Error ? error.message : String(error)})`,
        );
      }
      clearGhostText();
    } finally {
      if (!signal.aborted) {
        setIsLoadingGhostText(false);
      }
    }
  }, [buffer.text, config, clearGhostText, isPromptCompletionEnabled]);

  // 【補足】カーソルが入力全体の末尾（最終行の行末）にあるか。末尾以外で編集中は補完を出さない。
  const isCursorAtEnd = useCallback(() => {
    const [cursorRow, cursorCol] = buffer.cursor;
    const totalLines = buffer.lines.length;
    if (cursorRow !== totalLines - 1) {
      return false;
    }

    const lastLine = buffer.lines[cursorRow] || '';
    return cursorCol === lastLine.length;
  }, [buffer.cursor, buffer.lines]);

  // 【補足】デバウンス後に呼ばれる入口。確定直後で文面が変わっていなければ再要求しない。
  // 下の eslint-disable は「await しない Promise」を許可するための特殊コメント（ここでは結果を待たない）。
  const handlePromptCompletion = useCallback(() => {
    if (!isCursorAtEnd()) {
      clearGhostText();
      return;
    }

    const trimmedText = buffer.text.trim();

    if (justSelectedSuggestion && trimmedText === lastSelectedTextRef.current) {
      return;
    }

    if (trimmedText !== lastSelectedTextRef.current) {
      setJustSelectedSuggestion(false);
      lastSelectedTextRef.current = '';
    }

    // eslint-disable-next-line @typescript-eslint/no-floating-promises
    generatePromptSuggestions();
  }, [
    buffer.text,
    generatePromptSuggestions,
    justSelectedSuggestion,
    isCursorAtEnd,
    clearGhostText,
  ]);

  // Debounce prompt completion
  // プロンプト補完を、連続した入力が落ち着いてから実行する。
  useEffect(() => {
    const timeoutId = setTimeout(
      handlePromptCompletion,
      PROMPT_COMPLETION_DEBOUNCE_MS,
    );
    return () => clearTimeout(timeoutId);
  }, [buffer.text, buffer.cursor, handlePromptCompletion]);

  // Ghost text validation - clear if it doesn't match current text or cursor not at end
  // 補完候補の薄い表示が現在のテキストと一致しないか、カーソルが末尾になければ消去する。
  useEffect(() => {
    const currentText = buffer.text.trim();

    if (ghostText && !isCursorAtEnd()) {
      clearGhostText();
      return;
    }

    if (
      ghostText &&
      currentText.length > 0 &&
      !ghostText.startsWith(currentText)
    ) {
      clearGhostText();
    }
  }, [buffer.text, buffer.cursor, ghostText, clearGhostText, isCursorAtEnd]);

  // Cleanup on unmount
  // アンマウント時に後片付けを行う。
  useEffect(() => () => abortControllerRef.current?.abort(), []);

  // 【補足】補完機能が「今この入力に対して働きうるか」の判定。generatePromptSuggestions の早期 return 条件と同じ基準。
  const isActive = useMemo(() => {
    if (!isPromptCompletionEnabled) return false;

    if (!isCursorAtEnd()) return false;

    const trimmedText = buffer.text.trim();
    return (
      trimmedText.length >= PROMPT_COMPLETION_MIN_LENGTH &&
      !isSlashCommand(trimmedText) &&
      !trimmedText.includes('@')
    );
  }, [buffer.text, isPromptCompletionEnabled, isCursorAtEnd]);

  return {
    text: ghostText,
    isLoading: isLoadingGhostText,
    isActive,
    accept: acceptGhostText,
    clear: clearGhostText,
    markSelected: markSuggestionSelected,
  };
}
