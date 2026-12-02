/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useCallback, useRef } from 'react';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { OutputStyleDefinition } from '@qwen-code/qwen-code-core/core/output-styles.js';
import { BUILT_IN_OUTPUT_STYLES } from '@qwen-code/qwen-code-core/core/output-styles.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import type { LoadedSettings } from '../../config/settings.js';
import { t } from '../../i18n/index.js';
import { MessageType, type HistoryItemWithoutId } from '../types.js';
import {
  applyOutputStyleSelection,
  loadSessionOutputStyles,
  resolveOutputStyleChoice,
} from '../commands/output-style-utils.js';

// 【補足】このファイルの役割: /output-style コマンドで開く「出力スタイル選択ダイアログ」の
// 状態管理と、選択結果の適用を担う React フック。呼び出し元: packages/cli/src/ui/AppContainer.tsx。
// スタイル一覧の読み込み・名前解決・適用（設定 general.outputStyle への保存とシステム指示の再構築）は
// packages/cli/src/ui/commands/output-style-utils.ts の関数に委譲している。
// 出力スタイルは LLM の応答の書き方（説明重視・簡潔など）をシステムプロンプトで切り替える仕組み。

const debugLogger = createDebugLogger('OUTPUT_STYLE_COMMAND');

// 【補足】スタイル名の大文字小文字を無視して一覧に含まれるか判定する。
function containsStyle(
  styles: readonly OutputStyleDefinition[],
  name: string,
): boolean {
  const wanted = name.toLowerCase();
  return styles.some((style) => style.name.toLowerCase() === wanted);
}

interface UseOutputStyleCommandReturn {
  isOutputStyleDialogOpen: boolean;
  /** The styles the open dialog offers; loaded from disk when it opens. （開いたダイアログが提示するスタイル一覧。開くたびにディスクから読み込む） */
  outputStyleChoices: readonly OutputStyleDefinition[];
  openOutputStyleDialog: () => void;
  handleOutputStyleSelect: (styleName: string | undefined) => void;
}

export const useOutputStyleCommand = (
  loadedSettings: LoadedSettings,
  config: Config,
  addItem?: (item: HistoryItemWithoutId, baseTimestamp: number) => void,
): UseOutputStyleCommandReturn => {
  const [isOutputStyleDialogOpen, setIsOutputStyleDialogOpen] = useState(false);
  const [outputStyleChoices, setOutputStyleChoices] = useState<
    readonly OutputStyleDefinition[]
  >(BUILT_IN_OUTPUT_STYLES);
  // The select handler resolves against the list the dialog showed, without
  // waiting on React state.
  // 選択ハンドラは、React の state 更新を待たずに「ダイアログが表示した一覧」に対して名前を解決する。
  // 【補足】setState は非同期に反映されるため、同期的に最新値を読める useRef に同じ一覧を保持している。
  const choicesRef = useRef<readonly OutputStyleDefinition[]>(
    BUILT_IN_OUTPUT_STYLES,
  );
  // Counts opens so a load that resolves after the user moved on cannot act.
  // The open suspends on a disk read, so a dismissal can land in between; the
  // continuation would then re-open the dialog the user just closed, and the
  // next Enter would be captured by it and write `general.outputStyle`.
  //
  // 日本語
  // ダイアログを開いた回数（世代）を数え、ユーザーが別の操作に移った後に完了した読み込みが
  // 何もできないようにする。オープン処理はディスク読み込みで中断（await）するため、その間に
  // ダイアログが閉じられることがある。すると読み込みの続き（continuation）が、ユーザーが閉じたばかりの
  // ダイアログを再び開いてしまい、次の Enter がそれに捕まって `general.outputStyle` を書き込んでしまう。
  // 【補足】「世代番号（generation）」で古い非同期処理の結果を捨てる典型パターン（AbortController の代用）。
  const openGenerationRef = useRef(0);

  // 【補足】結果メッセージを履歴に追加し、チャット記録サービスにもスラッシュコマンドの結果として記録する。
  // addItem が渡されていない場合（テストなど）は何もしない。
  const report = useCallback(
    (type: MessageType.INFO | MessageType.ERROR, text: string) => {
      if (!addItem) {
        return;
      }
      const feedbackItem: HistoryItemWithoutId & Record<string, unknown> = {
        type,
        text,
      };
      addItem(feedbackItem, Date.now());
      config.getChatRecordingService?.()?.recordSlashCommand({
        phase: 'result',
        rawCommand: '/output-style',
        outputHistoryItems: [feedbackItem],
      });
    },
    [addItem, config],
  );

  const openOutputStyleDialog = useCallback(() => {
    const generation = ++openGenerationRef.current;
    choicesRef.current = [];
    setOutputStyleChoices([]);
    setIsOutputStyleDialogOpen(true);
    // Keep the selector non-interactive until the complete catalog is ready.
    // 完全な一覧の準備ができるまで、セレクターは操作不能（一覧を空）にしておく。
    // 【補足】`void (async () => { ... })()` は非同期即時関数を起動し、戻り値の Promise を意図的に
    // 待たない（floating promise を lint に咎められないよう void で明示）書き方。エラーは内部で処理する。
    void (async () => {
      let choices: readonly OutputStyleDefinition[];
      try {
        choices = await loadSessionOutputStyles(config);
      } catch (error) {
        if (openGenerationRef.current !== generation) {
          return;
        }
        debugLogger.warn('Failed to load custom output styles:', error);
        setIsOutputStyleDialogOpen(false);
        report(
          MessageType.ERROR,
          t('Failed to load output styles: {{error}}', {
            error: error instanceof Error ? error.message : String(error),
          }),
        );
        return;
      }
      if (openGenerationRef.current !== generation) {
        return;
      }
      // The catalog is re-read on every open and skips a file it cannot parse,
      // so the active style can be absent from it (renamed, edited into an
      // invalid state, grown past the size cap) while the session still runs
      // it. Offering the live definition keeps the pre-selection truthful and
      // keeps the row selectable; without it the dialog would highlight
      // `default` and one Enter would persist that over the user's setting.
      //
      // 日本語
      // 一覧はオープンのたびに読み直され、解析できないファイルはスキップされる。そのため、セッションが
      // 現在使っているスタイルが一覧に無いことがある（リネームされた、編集で不正な状態になった、
      // サイズ上限を超えた等）。使用中の定義を一覧に加えることで、初期選択位置を正しく保ち、
      // その行を選択可能なままにする。これが無いとダイアログは `default` を強調表示し、
      // Enter 一回でユーザーの設定をそれで上書き保存してしまう。
      const activeStyle = config.getOutputStyle();
      if (activeStyle && !containsStyle(choices, activeStyle.name)) {
        choices = [...choices, activeStyle];
      }
      choicesRef.current = choices;
      setOutputStyleChoices(choices);
    })();
  }, [config, report]);

  const handleOutputStyleSelect = useCallback(
    (styleName: string | undefined) => {
      // Close first: the apply below rebuilds the system instruction, and the
      // dialog should not sit open while that runs. Retiring the generation
      // is part of closing: an open still waiting on its disk read must not
      // re-open the dialog behind this selection.
      //
      // 日本語
      // まず閉じる: 下の適用処理はシステム指示（system instruction）を再構築するため、その間
      // ダイアログを開いたままにすべきではない。世代番号を進めることも「閉じる」処理の一部であり、
      // ディスク読み込みを待っているオープン処理が、この選択の裏でダイアログを再び開かないようにする。
      openGenerationRef.current += 1;
      setIsOutputStyleDialogOpen(false);
      if (styleName === undefined) {
        // User cancelled the dialog — leave the current style unchanged.
        // ユーザーがダイアログをキャンセルした — 現在のスタイルは変更しない。
        return;
      }
      const style = resolveOutputStyleChoice(styleName, choicesRef.current);
      if (style === null) {
        // The dialog only offers names from the list it was opened with.
        // ダイアログは開いた時点の一覧にある名前しか提示しないので、通常ここには来ない。
        report(
          MessageType.ERROR,
          t('Unknown output style "{{value}}".', { value: styleName }),
        );
        return;
      }
      // 【補足】applyOutputStyleSelection は設定の保存とシステム指示の再構築を行い、
      // 成功時は結果メッセージ（文字列）を返す。失敗時はエラーメッセージを履歴に出す。
      void (async () => {
        try {
          report(
            MessageType.INFO,
            await applyOutputStyleSelection(config, loadedSettings, style),
          );
        } catch (error) {
          debugLogger.warn('Failed to apply output style:', error);
          report(
            MessageType.ERROR,
            t('Failed to set "{{key}}": {{error}}', {
              key: 'general.outputStyle',
              error: error instanceof Error ? error.message : String(error),
            }),
          );
        }
      })();
    },
    [config, loadedSettings, report],
  );

  return {
    isOutputStyleDialogOpen,
    outputStyleChoices,
    openOutputStyleDialog,
    handleOutputStyleSelect,
  };
};
