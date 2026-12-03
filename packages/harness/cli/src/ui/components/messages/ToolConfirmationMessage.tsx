/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ツール実行の「承認ダイアログ」本体のコンポーネント。
// AI エージェントがシェル実行・ファイル編集・MCP ツール呼び出しなどをする前に、
// ユーザーへ「許可する／今回だけ／常に許可／拒否」などの選択肢を見せ、結果をコアへ返す。
// 主な呼び出し元: ui/permissions/PermissionQueue.tsx（BaseTabDialog の中に埋め込む）と
// ui/components/PendingToolConfirmationQueue.tsx。
// 本文の描画は confirmation-bodies.tsx、選択肢の生成は confirmationOptions.ts に委譲し、
// ここはキー操作・状態管理・高さ計算・結果送信（useToolActions().confirm）をまとめて担う。
// 【補足】Ink は React でターミナル UI を描くライブラリ。<Box> は div 相当、<Text> は文字列表示。
import type React from 'react';
import { useThemeRevision } from '../../hooks/useThemeRevision.js';
import { useEffect, useMemo, useCallback, useRef, useState } from 'react';
import { Box, Text, useStdin, type DOMElement } from 'ink';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  type SerializableConfirmationDetails,
  type Config,
  type ToolConfirmationPayload,
  ToolConfirmationOutcome,
  type EditorType,
  runLogger,
  ASK_USER_TOOL_NAME,
  BRAND_CLI_SLUG,
  EXIT_PLAN_MODE_TOOL_NAME,
} from '@qwen-code/core';
import { isOwnUITool } from '../../utils/toolConfirmationUtils.js';
import { useToolActions } from '../../contexts/ToolActionsContext.js';
import {
  RadioButtonSelect,
  type RadioSelectItem,
} from '../shared/RadioButtonSelect.js';
import { stripUnsafeCharacters } from '../../utils/textUtils.js';
import { theme } from '../../semantic-colors.js';
import { themeManager } from '../../themes/theme-manager.js';
import { useSettings } from '../../contexts/SettingsContext.js';
import {
  useRegisterActionHandlers,
  useRegisterFallbackHandler,
  type ActionHandler,
} from '../../contexts/ActionHandlerRegistry.js';
import { Command } from '../../key/keyMatchers.js';
import { formatCommand } from '../../key/keybindingUtils.js';
import { AskUserDialog } from '../AskUserDialog.js';
import { ExitPlanModeDialog } from '../ExitPlanModeDialog.js';
import { WarningMessage } from './WarningMessage.js';
import {
  getDeceptiveUrlDetails,
  type DeceptiveUrlDetails,
} from '../../utils/urlSecurityUtils.js';
import { getBorderStyle } from '../../utils/borderStyles.js';
import {
  InputField,
  INLINE_SELECTION_INPUT_WITH_DESCRIPTION_HEIGHT,
  resolveInlineSelectionInputLayout,
} from '../shared/InputField.js';
import {
  useTextBuffer,
  expandPastePlaceholders,
} from '../shared/text-buffer.js';
import {
  getConfirmationOptions,
  TYPE_SOMETHING_VALUE,
  VIEW_WORKFLOW_SCRIPT_VALUE,
} from './confirmationOptions.js';
import { openFileInEditor } from '../../utils/editorUtils.js';
import { formatOutcomeScopeTag } from '../../utils/scopeTag.js';
import {
  renderEditBody,
  renderExecBody,
  renderInfoBody,
  renderFileReadBody,
  renderMcpBody,
  renderWorkflowBody,
  renderRepeatedToolCallBody,
  renderVideoBody,
  getExtraInfoLines,
} from './confirmation-bodies.js';

// 【補足】props の主な意味: callId はコア側で保留中のツール呼び出しを識別する ID、
// confirmationDetails は種別（edit/exec/mcp/info/workflow など）ごとの確認内容。
// type フィールドで分岐するユニオン型（discriminated union）なので、switch で type を見ると
// TypeScript がそのケースで使えるフィールドを自動で絞り込む（Java の sealed interface + instanceof に近い）。
export interface ToolConfirmationMessageProps {
  callId: string;
  confirmationDetails: SerializableConfirmationDetails;
  config: Config;
  getPreferredEditor: () => EditorType | undefined;
  isFocused?: boolean;
  availableTerminalHeight?: number;
  terminalWidth: number;
  toolName: string;
  /**
   * Called immediately when the user cancels, so the parent can hide
   * the entire dialog without waiting for the core round-trip.
   */
  // ユーザーのキャンセルに即座に応じて呼び、コアからの応答を待たずに親がダイアログ全体を隠せるようにする。
  onDismiss?: () => void;
}

export const ToolConfirmationMessage: React.FC<
  ToolConfirmationMessageProps
> = ({
  callId,
  confirmationDetails,
  config,
  getPreferredEditor,
  isFocused = true,
  availableTerminalHeight,
  terminalWidth,
  toolName,
  onDismiss,
}) => {
  // 【補足】以下の useState はこのダイアログ内だけの UI 状態。
  // - mcpDetailsExpansionState: MCP ツール詳細（引数・説明・スキーマ）の展開状態。callId と組で持つので、
  //   次のツール確認に切り替わったとき前の展開状態が持ち越されない。
  // - isCancelling: キャンセル操作を次の描画周期まで遅らせるためのフラグ（下の useEffect 参照）。
  // - typeSomethingActive: 「Type Something」（モデルへ理由を書いて拒否する）入力欄が選択中か。
  // - showRawWorkflowScript / editedWorkflowScript: ワークフロー確認時のスクリプト表示と、外部エディターで編集した結果。
  const themeRevision = useThemeRevision();
  const { confirm } = useToolActions();
  const { stdin, setRawMode } = useStdin();
  const [mcpDetailsExpansionState, setMcpDetailsExpansionState] = useState<{
    callId: string;
    expanded: boolean;
  }>({
    callId,
    expanded: false,
  });
  const [isCancelling, setIsCancelling] = useState(false);
  const [typeSomethingActive, setTypeSomethingActive] = useState(false);
  const [showRawWorkflowScript, setShowRawWorkflowScript] = useState(false);
  const [editedWorkflowScript, setEditedWorkflowScript] = useState<
    string | undefined
  >(undefined);
  const isMcpToolDetailsExpanded =
    mcpDetailsExpansionState.callId === callId
      ? mcpDetailsExpansionState.expanded
      : false;

  // Static estimate for security warning height (avoids ResizeObserver feedback loop).
  // ResizeObserver の循環的な更新を避けるための、セキュリティ警告の高さの静的な見積もり。
  const SECURITY_WARNING_ESTIMATED_HEIGHT = 4;

  // 【補足】偽装 URL（deceptive URL）の検出。info 種別なら渡された URL 一覧、exec 種別ならコマンド文字列から
  // 正規表現で http(s) URL を抜き出し、getDeceptiveUrlDetails で国際化ドメイン（Punycode）による
  // 見た目のなりすまし（例: ラテン文字に似たキリル文字を使ったホスト名）がないか調べる。
  // 見つかればダイアログ内に警告を表示し、ユーザーが誤って危険な宛先を許可するのを防ぐ。
  // useMemo は依存配列の値が変わったときだけ再計算する React のメモ化フック。
  const deceptiveUrlWarnings = useMemo(() => {
    const urls: string[] = [];
    if (confirmationDetails.type === 'info' && confirmationDetails.urls) {
      urls.push(...confirmationDetails.urls);
    } else if (confirmationDetails.type === 'exec') {
      const commands =
        confirmationDetails.commands && confirmationDetails.commands.length > 0
          ? confirmationDetails.commands
          : [confirmationDetails.command];
      for (const cmd of commands) {
        const matches = cmd.match(/https?:\/\/[^\s"'`<>;&|()]+/g);
        if (matches) urls.push(...matches);
      }
    }

    const uniqueUrls = Array.from(new Set(urls));
    return uniqueUrls
      .map(getDeceptiveUrlDetails)
      .filter((d): d is DeceptiveUrlDetails => d !== null);
  }, [confirmationDetails]);

  const deceptiveUrlWarningText = useMemo(() => {
    if (deceptiveUrlWarnings.length === 0) return null;
    return `**Warning:** Deceptive URL(s) detected:\n\n${deceptiveUrlWarnings
      .map(
        (w) =>
          `   **Original:** ${w.originalUrl}\n   **Actual Host (Punycode):** ${w.punycodeUrl}`,
      )
      .join('\n\n')}`;
  }, [deceptiveUrlWarnings]);

  // No-op ref callback — security warnings height is now statically estimated.
  // 何もしない参照コールバック。
  // セキュリティ警告の高さは現在は静的に見積もる。
  const onSecurityWarningsRefChange = useCallback(
    (_node: DOMElement | null) => {},
    [],
  );

  const settings = useSettings();
  const activeTheme = themeManager.getActiveTheme();

  // 【補足】ask_user（ユーザーへの質問）や exit_plan_mode（計画承認）のように、独自のダイアログで
  // 選択肢やキー操作を自前で処理するツールなら true。true のときはこのコンポーネントの
  // ラジオボタンや Escape ハンドラーを使わず、子ダイアログに任せる。
  const handlesOwnUI = isOwnUITool(confirmationDetails.type);

  // Text buffer for "Type Something" text input
  // 「Type Something」の入力に使うテキストバッファー。
  const inputLayout = resolveInlineSelectionInputLayout(terminalWidth - 4);
  const buffer = useTextBuffer({
    initialText: '',
    viewport: inputLayout.viewport,
    singleLine: true,
  });
  // 【補足】useRef に最新の入力状態を毎回書き込んでおき、useCallback 内（clearInlineInputIfPresent）から
  // 古いクロージャーの値ではなく最新値を読めるようにしている。
  // 入力欄に文字があるときの Escape / Ctrl+C は「入力を消す」だけにし、ダイアログを閉じないための仕組み。
  const inlineInputRef = useRef({ isActive: false, text: '' });
  inlineInputRef.current = {
    isActive: typeSomethingActive,
    text: buffer.text,
  };
  const { setText: setBufferText } = buffer;

  const clearInlineInputIfPresent = useCallback((): boolean => {
    if (inlineInputRef.current.isActive && inlineInputRef.current.text !== '') {
      setBufferText('');
      return true;
    }
    return false;
  }, [setBufferText]);

  // 【補足】ユーザーの選択結果（outcome）と付加情報（payload: 拒否理由、編集済みスクリプトなど）を
  // useToolActions().confirm() でコアへ送る。confirm は Promise を返すが、ここでは待たずに（void）
  // 失敗時だけログに記録する。送信先は ui/contexts/ToolActionsContext.tsx の Provider が決める。
  const handleConfirm = useCallback(
    (outcome: ToolConfirmationOutcome, payload?: ToolConfirmationPayload) => {
      void confirm(callId, outcome, payload).catch((error: unknown) => {
        runLogger.error(
          `Failed to handle tool confirmation for ${callId}:`,
          error,
        );
      });
    },
    [confirm, callId],
  );

  useEffect(() => {
    setShowRawWorkflowScript(false);
    setEditedWorkflowScript(undefined);
  }, [callId]);

  // 【補足】ワークフローのスクリプトを外部エディター（vim 等）で編集する処理。
  // 1. OS の一時ディレクトリに専用ディレクトリを作る（mkdtemp）。
  // 2. スクリプトを本人だけ読める権限（0o600）で書き出す。ファイル名の / や \ は - に置換しパス操作を防ぐ。
  // 3. エディターを開き、閉じられたら内容を読み戻して editedWorkflowScript に保存し、生スクリプト表示に切り替える。
  // 4. 成否にかかわらず finally で一時ディレクトリを削除する。
  // 編集済みスクリプトは「今回だけ許可」選択時に payload として送られる（handleSelect 参照）。
  const handleOpenWorkflowScriptEditor = useCallback(async () => {
    if (confirmationDetails.type !== 'workflow') return;
    const script = editedWorkflowScript ?? confirmationDetails.script;
    if (!script) return;

    const dir = await fsp.mkdtemp(
      path.join(os.tmpdir(), `${BRAND_CLI_SLUG}-workflow-edit-`),
    );
    const fileName = `${confirmationDetails.workflowName ?? 'workflow'}.js`;
    const filePath = path.join(dir, fileName.replace(/[/\\]/g, '-'));
    try {
      await fsp.writeFile(filePath, script, { encoding: 'utf8', mode: 0o600 });
      await openFileInEditor(filePath, stdin, setRawMode, getPreferredEditor());
      const updated = await fsp.readFile(filePath, 'utf8');
      setEditedWorkflowScript(updated);
      setShowRawWorkflowScript(true);
    } catch (error) {
      runLogger.error('Failed to edit workflow script:', error);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }, [
    confirmationDetails,
    editedWorkflowScript,
    stdin,
    setRawMode,
    getPreferredEditor,
  ]);

  // 【補足】MCP（Model Context Protocol）ツールの詳細テキストを組み立てる。
  // 呼び出し引数・ツール説明・入力スキーマを JSON 整形して連結する。外部 MCP サーバー由来の文字列は
  // 信頼できないので stripUnsafeCharacters で制御文字などを除き、ターミナル表示の乗っ取りを防ぐ。
  // Ctrl+O（app:showMoreLines）で展開・折りたたみされる。
  const mcpToolDetailsText = useMemo(() => {
    if (confirmationDetails.type !== 'mcp') {
      return null;
    }

    const detailsLines: string[] = [];
    const hasNonEmptyToolArgs =
      confirmationDetails.toolArgs !== undefined &&
      !(
        typeof confirmationDetails.toolArgs === 'object' &&
        confirmationDetails.toolArgs !== null &&
        Object.keys(confirmationDetails.toolArgs).length === 0
      );
    if (hasNonEmptyToolArgs) {
      let argsText: string;
      try {
        argsText = stripUnsafeCharacters(
          JSON.stringify(confirmationDetails.toolArgs, null, 2),
        );
      } catch {
        argsText = '[unserializable arguments]';
      }
      detailsLines.push('Invocation Arguments:');
      detailsLines.push(argsText);
    }

    const description = confirmationDetails.toolDescription?.trim();
    if (description) {
      if (detailsLines.length > 0) {
        detailsLines.push('');
      }
      detailsLines.push('Description:');
      detailsLines.push(stripUnsafeCharacters(description));
    }

    if (confirmationDetails.toolParameterSchema !== undefined) {
      let schemaText: string;
      try {
        schemaText = stripUnsafeCharacters(
          JSON.stringify(confirmationDetails.toolParameterSchema, null, 2),
        );
      } catch {
        schemaText = '[unserializable schema]';
      }
      if (detailsLines.length > 0) {
        detailsLines.push('');
      }
      detailsLines.push('Input Schema:');
      detailsLines.push(schemaText);
    }

    if (detailsLines.length === 0) {
      return null;
    }

    return detailsLines.join('\n');
  }, [confirmationDetails]);

  const hasMcpToolDetails = !!mcpToolDetailsText;
  const expandDetailsHintKey = formatCommand(Command.SHOW_MORE_LINES);

  // TODO(#23009): Remove this hack once we migrate to the new renderer.
  // Why useEffect is used here instead of calling handleConfirm directly:
  // There is a race condition where calling handleConfirm immediately upon
  // keypress removes the tool UI component while the UI is in an expanded state.
  // This simultaneously triggers setConstrainHeight, causing render two footers.
  // By bridging the cancel action through state (isCancelling) and this useEffect,
  // we delay handleConfirm until the next render cycle, ensuring setConstrainHeight
  // resolves properly first.
  // 課題 23009。
  // 新しい描画方式への移行後はこの回避策を取り除く。
  // キー入力時に直接 handleConfirm を呼ぶと、表示が展開中のままツールの UI が外され、setConstrainHeight が同時に発火してフッターが二つ描かれる競合がある。
  // キャンセルをいったん isCancelling に記録し、useEffect から次の描画周期に handleConfirm を呼ぶことで、高さ制限の更新を先に完了させる。
  useEffect(() => {
    if (isCancelling) {
      onDismiss?.();
      handleConfirm(ToolConfirmationOutcome.Cancel);
    }
  }, [isCancelling, handleConfirm, onDismiss]);

  const handleHighlight = useCallback((item: ToolConfirmationOutcome) => {
    const isTypeSomething = item === TYPE_SOMETHING_VALUE;
    setTypeSomethingActive(isTypeSomething);
  }, []);

  // 【補足】ラジオボタンで選択肢が確定（Enter / 数字キー）したときの分岐:
  // - Type Something: 入力テキストを拒否理由（cancelFeedback）としてモデルへ返す。空なら何もしない。
  // - View raw script: ワークフローの生スクリプト表示を切り替えるだけ（承認はしない）。
  // - Cancel: isCancelling 経由で遅延キャンセル。
  // - それ以外（ProceedOnce / ProceedAlways… など）: そのまま confirm。ワークフローを編集済みなら
  //   編集後のスクリプトを payload に載せ、元のパスや名前は使わない（undefined）。
  const handleSelect = useCallback(
    (item: ToolConfirmationOutcome) => {
      if (item === TYPE_SOMETHING_VALUE) {
        // When "Type Something" is highlighted and Enter is pressed, submit the buffer text
        // 「Type Something」にフォーカスした状態で Enter が押されたら、バッファーのテキストを送信する。
        const trimmed = expandPastePlaceholders(
          buffer.text,
          buffer.pastedContent,
        ).trim();
        if (trimmed) {
          handleConfirm(ToolConfirmationOutcome.Cancel, {
            cancelFeedback: trimmed,
          });
        }
      } else if (item === VIEW_WORKFLOW_SCRIPT_VALUE) {
        setShowRawWorkflowScript((current) => !current);
      } else if (item === ToolConfirmationOutcome.Cancel) {
        // Route through isCancelling for immediate UI dismissal
        // UI を即座に閉じるため、isCancelling を経由する。
        setIsCancelling(true);
      } else {
        if (
          item === ToolConfirmationOutcome.ProceedOnce &&
          confirmationDetails.type === 'workflow' &&
          editedWorkflowScript !== undefined
        ) {
          handleConfirm(item, {
            script: editedWorkflowScript,
            scriptPath: undefined,
            name: undefined,
          });
          return;
        }
        handleConfirm(item);
      }
    },
    [
      handleConfirm,
      buffer.text,
      buffer.pastedContent,
      confirmationDetails,
      editedWorkflowScript,
    ],
  );

  const handleTextSubmit = useCallback(
    (val: string) => {
      const trimmed = expandPastePlaceholders(val, buffer.pastedContent).trim();
      if (trimmed) {
        handleConfirm(ToolConfirmationOutcome.Cancel, {
          cancelFeedback: trimmed,
        });
      }
    },
    [handleConfirm, buffer.pastedContent],
  );

  // 【補足】表示する選択肢一覧。getConfirmationOptions（confirmationOptions.ts）が種別に応じた基本の選択肢を作り、
  // ワークフローの場合だけ「View raw script」のラベルを表示状態に合わせて書き換える。
  const memoizedOptions = useMemo(() => {
    const baseOptions = getConfirmationOptions(confirmationDetails);
    if (confirmationDetails.type !== 'workflow') {
      return baseOptions;
    }
    return baseOptions.map((option) =>
      option.value === VIEW_WORKFLOW_SCRIPT_VALUE
        ? {
            ...option,
            label: showRawWorkflowScript
              ? 'Close raw script'
              : 'View raw script',
            sublabel: showRawWorkflowScript
              ? 'Hide the full workflow script.'
              : 'Show the full workflow script before deciding.',
          }
        : option,
    );
  }, [confirmationDetails, showRawWorkflowScript]);

  // ─── Dialog action handlers (context routing) ───
  // In Dialog context, escape → 'dialog:escape'.
  // When handlesOwnUI is true (e.g. AskUserDialog), the child component manages
  // its own escape handling via BaseTabDialog's onClose — don't register here
  // to avoid conflicting handlers that cause premature dialog dismissal.
  // ダイアログコンテキストでは Escape を dialog:escape に対応させる。
  // AskUserDialog など handlesOwnUI が true の子は BaseTabDialog の onClose で自分の Escape を処理するので、ここでは登録しない。
  // ハンドラーの競合でダイアログが早く閉じるのを防ぐ。
  useRegisterActionHandlers(
    'Dialog',
    useMemo(
      () => ({
        'dialog:escape': (() => {
          if (clearInlineInputIfPresent()) {
            return true;
          }
          setIsCancelling(true);
          return true;
        }) as ActionHandler,
        'input:openExternalEditor': (() => {
          if (
            confirmationDetails.type === 'workflow' &&
            showRawWorkflowScript
          ) {
            void handleOpenWorkflowScriptEditor();
            return true;
          }
          return false;
        }) as ActionHandler,
      }),
      [
        setIsCancelling,
        clearInlineInputIfPresent,
        confirmationDetails.type,
        showRawWorkflowScript,
        handleOpenWorkflowScriptEditor,
      ],
    ),
    isFocused && !handlesOwnUI,
  );

  // ─── Global action handlers (context routing) ───
  // - ctrl+o is a Global penetrating binding → 'app:showMoreLines'
  // - ctrl+c resolves to Global non-penetrating → 'app:interrupt'
  //   (child handlers run before AppContainer's handler due to React
  //   effect ordering; returning true prevents the global abort handler)
  // グローバルな操作の割り当て。
  // Ctrl+O は他のコンテキストを通り抜けて app:showMoreLines に届く。
  // Ctrl+C は通り抜けない app:interrupt として解決する。
  // React のエフェクト順により子のハンドラーが AppContainer より先に動き、true を返すと全体の中止処理が抑えられる。
  useRegisterActionHandlers(
    'Global',
    useMemo(
      () => ({
        'app:showMoreLines': (() => {
          if (confirmationDetails.type === 'mcp' && hasMcpToolDetails) {
            setMcpDetailsExpansionState({
              callId,
              expanded: !isMcpToolDetailsExpanded,
            });
            return true;
          }
          return false;
        }) as ActionHandler,
        'app:interrupt': (() => clearInlineInputIfPresent()) as ActionHandler,
      }),
      [
        confirmationDetails.type,
        hasMcpToolDetails,
        callId,
        isMcpToolDetailsExpanded,
        clearInlineInputIfPresent,
      ],
    ),
    isFocused,
  );

  // Tool confirmations render their choices through RadioButtonSelect, so the
  // active keyboard context is usually Select rather than Dialog.
  // ツール確認の選択肢には RadioButtonSelect を使うため、有効なキーボードコンテキストは通常 Dialog ではなく Select。
  useRegisterFallbackHandler(
    'Select',
    useCallback(
      ((key) => {
        if (
          confirmationDetails.type === 'workflow' &&
          showRawWorkflowScript &&
          key.ctrl &&
          (key.name === 'x' || key.sequence === '\x18')
        ) {
          void handleOpenWorkflowScriptEditor();
          return true;
        }
        return false;
      }) as ActionHandler,
      [
        confirmationDetails.type,
        showRawWorkflowScript,
        handleOpenWorkflowScriptEditor,
      ],
    ),
    isFocused &&
      !handlesOwnUI &&
      confirmationDetails.type === 'workflow' &&
      showRawWorkflowScript,
  );

  // ─── Dialog fallback handler (context routing) ───
  // When a key doesn't match any Dialog binding, the fallback checks for
  // 1-9 digit presses to select the corresponding option.
  // ダイアログのどのキー割り当てにも一致しなかった場合、予備ハンドラーが 1～9 の数字を調べ、対応する選択肢を選ぶ。
  useRegisterFallbackHandler(
    'Dialog',
    useCallback(
      ((key) => {
        if (!isFocused || handlesOwnUI || typeSomethingActive) {
          return false;
        }

        const numericIndex =
          key.sequence.length === 1 && /^[1-9]$/.test(key.sequence)
            ? Number.parseInt(key.sequence, 10) - 1
            : -1;

        if (numericIndex >= 0) {
          const option = memoizedOptions[numericIndex];
          if (option) {
            handleSelect(option.value);
            return true;
          }
        }

        return false;
      }) as ActionHandler,
      [
        isFocused,
        handlesOwnUI,
        typeSomethingActive,
        memoizedOptions,
        handleSelect,
      ],
    ),
    isFocused,
  );

  // 【補足】本文（差分やコマンドなど）に使える高さを計算する。ターミナルの残り行数から、質問文・選択肢数・
  // 入力欄・警告などが占める行数を引く。最低 2 行は確保する。
  // これがないと長い差分で選択肢が画面外に押し出され、ユーザーが選べなくなる。
  const availableBodyContentHeight = useCallback(() => {
    if (availableTerminalHeight === undefined) {
      return undefined;
    }

    if (handlesOwnUI) {
      return availableTerminalHeight;
    }

    // Calculate the vertical space (in lines) consumed by UI chrome
    // surrounding the main body content.
    // 本文を囲むボタンや枠などの UI が占める縦幅を行数で計算する。
    const PADDING_OUTER_Y = 0;
    const HEIGHT_QUESTION = 1;
    const MARGIN_QUESTION_TOP = 0;
    const MARGIN_QUESTION_BOTTOM = 1;
    const SECURITY_WARNING_BOTTOM_MARGIN = 1;
    const SHOW_MORE_LINES_HEIGHT = 1;

    const optionsCount = memoizedOptions.length;

    const securityWarningsHeight = deceptiveUrlWarningText
      ? SECURITY_WARNING_ESTIMATED_HEIGHT + SECURITY_WARNING_BOTTOM_MARGIN
      : 0;

    const extraInfoLines = getExtraInfoLines(confirmationDetails, config);

    const surroundingElementsHeight =
      PADDING_OUTER_Y +
      HEIGHT_QUESTION +
      MARGIN_QUESTION_TOP +
      MARGIN_QUESTION_BOTTOM +
      SHOW_MORE_LINES_HEIGHT +
      optionsCount +
      (typeSomethingActive
        ? INLINE_SELECTION_INPUT_WITH_DESCRIPTION_HEIGHT
        : 0) +
      securityWarningsHeight +
      extraInfoLines;

    return Math.max(availableTerminalHeight - surroundingElementsHeight, 2);
  }, [
    availableTerminalHeight,
    handlesOwnUI,
    memoizedOptions,
    typeSomethingActive,
    deceptiveUrlWarningText,
    confirmationDetails,
    config,
  ]);

  // 【補足】確認種別ごとに「質問文」と「本文」を作る中心部分。
  // ask_user / exit_plan_mode は専用ダイアログ全体を本文として返し、選択肢は空（子が自前で持つ）。
  // その他は confirmation-bodies.tsx の render*Body 関数に委譲する。
  // void themeRevision は依存配列にテーマ変更を含め、テーマ切り替え時に再描画させるための記述。
  const { question, bodyContent, options, securityWarnings, initialIndex } =
    useMemo<{
      question: React.ReactNode;
      bodyContent: React.ReactNode;
      options: Array<RadioSelectItem<ToolConfirmationOutcome>>;
      securityWarnings: React.ReactNode;
      initialIndex: number;
    }>(() => {
      void themeRevision;
      const securityWarnings = deceptiveUrlWarningText ? (
        <WarningMessage text={deceptiveUrlWarningText} />
      ) : null;

      const bodyHeight = availableBodyContentHeight();

      // ── Special dialogs (handle their own UI) ──
      // 独自の UI を処理する専用ダイアログ。
      if (confirmationDetails.type === ASK_USER_TOOL_NAME) {
        return {
          question: '',
          bodyContent: (
            <AskUserDialog
              key={callId}
              questions={confirmationDetails.questions}
              onSubmit={(answers, annotations) => {
                handleConfirm(ToolConfirmationOutcome.ProceedOnce, {
                  answers,
                  ...(annotations ? { annotations } : {}),
                });
              }}
              onCancel={(cancelFeedback) => {
                handleConfirm(
                  ToolConfirmationOutcome.Cancel,
                  cancelFeedback ? { cancelFeedback } : undefined,
                );
              }}
              getPreferredEditor={getPreferredEditor}
              width={terminalWidth}
              availableHeight={bodyHeight}
            />
          ),
          options: [],
          securityWarnings: null,
          initialIndex: 0,
        };
      }

      if (confirmationDetails.type === EXIT_PLAN_MODE_TOOL_NAME) {
        return {
          question: '',
          bodyContent: (
            <ExitPlanModeDialog
              planPath={confirmationDetails.planPath}
              planContent={confirmationDetails.planContent}
              getPreferredEditor={getPreferredEditor}
              onApprove={(options) => {
                handleConfirm(ToolConfirmationOutcome.ProceedOnce, {
                  approved: true,
                  startGoal: options?.startGoal,
                });
              }}
              onFeedback={(feedback) => {
                handleConfirm(ToolConfirmationOutcome.ProceedOnce, {
                  approved: false,
                  feedback,
                });
              }}
              onCancel={() => {
                handleConfirm(ToolConfirmationOutcome.Cancel);
              }}
              width={terminalWidth}
              availableHeight={bodyHeight}
            />
          ),
          options: [],
          securityWarnings: null,
          initialIndex: 0,
        };
      }
      let question: React.ReactNode = '';
      let bodyContent: React.ReactNode = null;

      switch (confirmationDetails.type) {
        case 'edit': {
          if (!confirmationDetails.isModifying) {
            const result = renderEditBody(confirmationDetails, terminalWidth);
            question = result.question;
            bodyContent = result.body;
          }
          break;
        }
        case 'exec': {
          const result = renderExecBody(confirmationDetails, toolName, config);
          question = result.question;
          bodyContent = result.body;
          break;
        }
        case 'info': {
          const result = renderInfoBody(confirmationDetails);
          question = result.question;
          bodyContent = result.body;
          break;
        }
        case 'mcp': {
          const result = renderMcpBody(
            confirmationDetails,
            terminalWidth,
            bodyHeight,
            isMcpToolDetailsExpanded,
            mcpToolDetailsText,
            expandDetailsHintKey,
            settings,
            activeTheme,
          );
          question = result.question;
          bodyContent = result.body;
          break;
        }
        case 'file_read': {
          const result = renderFileReadBody(confirmationDetails);
          question = result.question;
          bodyContent = result.body;
          break;
        }
        case 'video': {
          const result = renderVideoBody(confirmationDetails);
          question = result.question;
          bodyContent = result.body;
          break;
        }
        case 'workflow': {
          const result = renderWorkflowBody(
            confirmationDetails,
            terminalWidth,
            bodyHeight,
            settings,
            activeTheme,
            showRawWorkflowScript,
            editedWorkflowScript,
          );
          question = result.question;
          bodyContent = result.body;
          break;
        }
        case 'repeated_tool_call': {
          const result = renderRepeatedToolCallBody(confirmationDetails);
          question = result.question;
          bodyContent = result.body;
          break;
        }
        default:
          break;
      }

      return {
        question,
        bodyContent,
        options: memoizedOptions,
        securityWarnings,
        initialIndex: 0,
      };
    }, [
      themeRevision,
      confirmationDetails,
      callId,
      memoizedOptions,
      availableBodyContentHeight,
      terminalWidth,
      handleConfirm,
      deceptiveUrlWarningText,
      isMcpToolDetailsExpanded,
      mcpToolDetailsText,
      expandDetailsHintKey,
      getPreferredEditor,
      settings,
      activeTheme,
      config,
      toolName,
      showRawWorkflowScript,
      editedWorkflowScript,
    ]);

  // 【補足】選択肢 1 行分の描画。ラベルに加え、スコープタグ（例: [project] / [user] など許可ルールの保存先）を付け、
  // Type Something が選ばれている間はその下にフィードバック入力欄を表示する。
  const renderRadioItem = useCallback(
    (
      item: RadioSelectItem<ToolConfirmationOutcome>,
      { titleColor }: { titleColor: string },
    ) => {
      const isTypeSomething = item.value === TYPE_SOMETHING_VALUE;
      const scopeTag = formatOutcomeScopeTag(item.value);
      return (
        <Box flexDirection="column">
          <Box>
            <Text color={titleColor} wrap="wrap">
              {item.label}
            </Text>
            {scopeTag && (
              <Text color={scopeTag.color} bold>
                {' '}
                [{scopeTag.label}]
              </Text>
            )}
          </Box>
          {isTypeSomething && typeSomethingActive && (
            <Box flexDirection="column">
              <Text color={theme.text.secondary}>
                Write the exact feedback to send to the model.
              </Text>
              <InputField
                variant="inline"
                buffer={buffer}
                placeholder="e.g. Use a different approach."
                onSubmit={handleTextSubmit}
                focus={isFocused}
                width={inputLayout.fieldWidth}
              />
            </Box>
          )}
        </Box>
      );
    },
    [
      typeSomethingActive,
      buffer,
      handleTextSubmit,
      isFocused,
      inputLayout.fieldWidth,
    ],
  );

  // 【補足】生スクリプト表示中だけ「Ctrl+X で実行前に編集」のヒントを出す。
  const workflowSelectionHint = useMemo(() => {
    if (confirmationDetails.type !== 'workflow') {
      return null;
    }
    const script = editedWorkflowScript ?? confirmationDetails.script;
    if (showRawWorkflowScript) {
      return script ? 'Press Ctrl+X to edit script before running.' : null;
    }
    return null;
  }, [confirmationDetails, editedWorkflowScript, showRawWorkflowScript]);

  // Immediately hide the dialog when cancelling — don't wait for the core
  // round-trip to update the tool status.
  // キャンセル時はコアがツールの状態を更新するまで待たず、その場でダイアログを隠す。
  if (isCancelling) {
    return null;
  }

  if (confirmationDetails.type === 'edit') {
    // 【補足】ユーザーが「外部エディターで修正」を選び、エディター起動中の状態。
    // 選択肢は出さず、エディターを保存して閉じるよう促す表示だけにする。
    if (confirmationDetails.isModifying) {
      return (
        <Box
          width={terminalWidth}
          borderStyle={getBorderStyle('dialog')}
          borderColor={theme.border.default}
          justifyContent="space-around"
          paddingTop={1}
          paddingBottom={1}
          overflow="hidden"
        >
          <Text color={theme.text.primary}>Modify in progress: </Text>
          <Text color={theme.status.success}>
            Save and close external editor to continue
          </Text>
        </Box>
      );
    }
  }

  return (
    <Box flexDirection="column" paddingTop={0} paddingBottom={0}>
      {!!confirmationDetails.systemMessage && (
        <Box marginBottom={1}>
          <Text color={theme.status.warning}>
            {confirmationDetails.systemMessage}
          </Text>
        </Box>
      )}

      {handlesOwnUI ? (
        bodyContent
      ) : (
        <>
          <Box
            flexShrink={0}
            marginBottom={!question && !securityWarnings ? 1 : 0}
            width={terminalWidth}
          >
            {bodyContent}
          </Box>

          {securityWarnings && (
            <Box
              flexShrink={0}
              marginBottom={1}
              ref={onSecurityWarningsRefChange}
            >
              {securityWarnings}
            </Box>
          )}

          {!!question && (
            <Box marginBottom={1} flexShrink={0}>
              {typeof question === 'string' ? (
                <Text color={theme.text.primary}>{question}</Text>
              ) : (
                question
              )}
            </Box>
          )}

          <Box flexShrink={0}>
            <RadioButtonSelect
              items={options}
              onSelect={handleSelect}
              onHighlight={handleHighlight}
              isFocused={isFocused}
              initialIndex={initialIndex}
              suppressAccept={typeSomethingActive}
              enableNumericSelection={!typeSomethingActive}
              renderItem={renderRadioItem}
            />
          </Box>
          {workflowSelectionHint ? (
            <Box marginTop={1} flexShrink={0}>
              <Text color={theme.text.secondary} dimColor>
                {workflowSelectionHint}
              </Text>
            </Box>
          ) : null}
        </>
      )}
    </Box>
  );
};
