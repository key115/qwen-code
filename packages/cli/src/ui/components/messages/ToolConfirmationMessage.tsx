/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ツール実行前のユーザー承認（パーミッション確認）ダイアログ。
// core のツールスケジューラーが返す確認詳細（ToolCallConfirmationDetails）の type ごとに本文と選択肢を組み立てる:
//   - 'edit'             : ファイル編集。差分（DiffRenderer）と警告。外部エディタでの修正も選べる
//   - 'exec'             : シェルコマンド実行。コマンド本文と「このプロジェクト/このユーザーで常に許可」
//   - 'plan'             : プランモード終了（exit_plan_mode）。プラン本文（Markdown）と、o キーでエディタ表示
//   - 'info'             : Web 取得などの情報系。プロンプトと取得予定 URL
//   - 'ask_user_question': AskUserQuestionDialog に丸ごと委譲
//   - それ以外（'mcp'）  : MCP サーバーのツール実行
// 選択結果は ToolConfirmationOutcome（ProceedOnce / ProceedAlways* / Cancel など）として
// confirmationDetails.onConfirm に渡され、スケジューラーがツールを実行/拒否する。
// compactMode はサブエージェント実行中の承認バナー（インライン表示）用の縮小レイアウト。
// 主な呼び出し元: packages/cli/src/ui/components/messages/ToolGroupMessage.tsx、ToolMessage.tsx（compactMode）、
// packages/cli/src/ui/components/background-view/BackgroundTasksDialog.tsx。
import type React from 'react';
import { useEffect, useMemo, useState } from 'react';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Box, Text } from 'ink';
import wrapAnsi from 'wrap-ansi';
import { DiffRenderer } from './DiffRenderer.js';
import { RenderInline } from '../../utils/InlineMarkdownRenderer.js';
import { MarkdownDisplay } from '../../utils/MarkdownDisplay.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type {
  ToolCallConfirmationDetails,
  ToolExecuteConfirmationDetails,
  ToolMcpConfirmationDetails,
} from '@qwen-code/qwen-code-core/tools/tools.js';
import type { EditorType } from '@qwen-code/qwen-code-core/utils/editor.js';
import { IdeClient } from '@qwen-code/qwen-code-core/ide/ide-client.js';
import { buildHumanReadableRuleLabel } from '@qwen-code/qwen-code-core/permissions/rule-parser.js';
import { ToolConfirmationOutcome } from '@qwen-code/qwen-code-core/tools/tools.js';
import { isEditorAvailable } from '@qwen-code/qwen-code-core/utils/editor.js';
import type { RadioSelectItem } from '../shared/RadioButtonSelect.js';
import { RadioButtonSelect } from '../shared/RadioButtonSelect.js';
import { MaxSizedBox, MINIMUM_MAX_HEIGHT } from '../shared/MaxSizedBox.js';
import { useKeypress } from '../../hooks/useKeypress.js';
import { useContextMenu } from '../../context-menu/ContextMenuContext.js';
import { useLaunchEditor } from '../../hooks/useLaunchEditor.js';
import { useSettings } from '../../contexts/SettingsContext.js';
import { theme } from '../../semantic-colors.js';
import { t } from '../../../i18n/index.js';
import { AskUserQuestionDialog } from './AskUserQuestionDialog.js';

// Cap the body height of inline subagent approval banners so a
// multi-line command can't dominate the screen. MaxSizedBox renders
// a "... N more lines" footer past this cap.
// 複数行のコマンドが画面を占領しないよう、インラインのサブエージェント承認バナーの本文の高さに上限を設ける。
// この上限を超えると MaxSizedBox が「... N more lines」というフッターを表示する。
const COMPACT_BODY_MAX_LINES = 5;

export interface ToolConfirmationMessageProps {
  confirmationDetails: ToolCallConfirmationDetails;
  config: Config;
  isFocused?: boolean;
  availableTerminalHeight?: number;
  contentWidth: number;
  compactMode?: boolean;
}

export const ToolConfirmationMessage: React.FC<
  ToolConfirmationMessageProps
> = ({
  confirmationDetails,
  config,
  isFocused = true,
  availableTerminalHeight,
  contentWidth,
  compactMode = false,
}) => {
  // 【補足】autoModeFallback: AUTO 承認モード（分類器 classifier が自動で許可判断するモード）で判断できず、
  // 手動確認に回された理由。分類器が利用不能（classifier_unavailable / consecutive_unavailable）のときは、
  // 「Default モードへ切り替えて今回だけ許可」という選択肢を追加で提示する（offersSwitchToDefault）。
  // hidesAlwaysAllow: 「常に許可」系の選択肢を隠す指定。`'hideAlwaysAllow' in confirmationDetails` は
  // プロパティの存在で型を絞り込む書き方（ユニオン型のうち、そのプロパティを持つ型だけに絞れる）。
  const { onConfirm } = confirmationDetails;
  const autoModeFallback = confirmationDetails.autoModeFallback;
  const offersSwitchToDefault =
    autoModeFallback?.reason === 'classifier_unavailable' ||
    autoModeFallback?.reason === 'consecutive_unavailable';
  const hidesAlwaysAllow =
    'hideAlwaysAllow' in confirmationDetails &&
    confirmationDetails.hideAlwaysAllow === true;

  // An open right-click context menu owns the keyboard while it is up. The
  // dispatch in KeypressContext is a broadcast that discards return values,
  // so an overlay cannot consume a key for the dialog — the dialog has to go
  // quiet itself, or one Enter aimed at "Open Link" also approves the
  // pending tool call. Mirrors the main view's InputPrompt gate; the
  // teammate tab renders this same dialog (via HistoryItemDisplay).
  // 右クリックのコンテキストメニューが開いている間は、そのメニューがキーボードを占有する。
  // KeypressContext の配信は戻り値を捨てるブロードキャストなので、オーバーレイ側はダイアログ向けのキーを
  // 消費できない — ダイアログ自身が黙る必要がある。そうしないと「Open Link」を狙った 1 回の Enter が、
  // 保留中のツール呼び出しまで承認してしまう。メインビューの InputPrompt のゲートと同じ方式。
  // チームメイトのタブも（HistoryItemDisplay 経由で）この同じダイアログを描画する。
  const { menu: contextMenu } = useContextMenu();
  const inputActive = isFocused && contextMenu === null;

  const settings = useSettings();
  const preferredEditor = settings.merged.general?.preferredEditor as
    | EditorType
    | undefined;
  const hideModify =
    confirmationDetails.type === 'edit'
      ? confirmationDetails.hideModify
      : false;
  // Offering "Modify with external editor" for an editor that is not installed
  // only leads to a failed launch (#10745), so probe availability first.
  // `isEditorAvailable` shells out to look the binary up on PATH, hence the
  // memo and the guards that skip the probe when the option can't be offered
  // anyway (compact mode renders a fixed option list, non-edit confirmations
  // and `hideModify` never offer it).
  // インストールされていないエディタに対して「外部エディタで修正」を提示しても起動に失敗するだけなので
  // （#10745）、先に利用可能か調べる。`isEditorAvailable` は PATH 上のバイナリを探すためにシェルを呼び出すので、
  // useMemo でメモ化し、どのみち選択肢を提示できない場合はその調査を省くガードを入れている
  // （compact モードは固定の選択肢リストを描画し、edit 以外の確認や `hideModify` では提示しない）。
  const editorAvailable = useMemo(
    () =>
      !compactMode &&
      confirmationDetails.type === 'edit' &&
      !hideModify &&
      preferredEditor !== undefined &&
      isEditorAvailable(preferredEditor),
    [compactMode, confirmationDetails.type, hideModify, preferredEditor],
  );

  const [ideClient, setIdeClient] = useState<IdeClient | null>(null);
  const [isDiffingEnabled, setIsDiffingEnabled] = useState(false);

  // 【補足】IDE 連携モード（VS Code 拡張など）のときだけ IDE クライアントを非同期に取得し、IDE 側の差分表示が
  // 有効かを調べる。isMounted フラグは、非同期処理の完了前にアンマウントされた場合に setState しないためのもの
  // （React でよく使うパターン。クリーンアップ関数で false にする）。
  useEffect(() => {
    let isMounted = true;
    if (config.getIdeMode()) {
      const getIdeClient = async () => {
        const client = await IdeClient.getInstance();
        if (isMounted) {
          setIdeClient(client);
          setIsDiffingEnabled(client?.isDiffingEnabled() ?? false);
        }
      };
      getIdeClient();
    }
    return () => {
      isMounted = false;
    };
  }, [config]);

  const handleConfirm = async (outcome: ToolConfirmationOutcome) => {
    // Call onConfirm before resolving the IDE diff so that the CLI outcome
    // (e.g. ProceedAlways) is processed first.  resolveDiffFromCli would
    // otherwise trigger the scheduler's ideConfirmation .then() handler
    // with ProceedOnce, racing with the intended CLI outcome.
    //
    // Hold the rejection here: the scheduler re-throws after terminalizing a
    // call the trust gate refused, and an unhandled rejection trips the
    // process-level handler (llm.tsx), which shows a "file a bug report"
    // banner and opens the debug console over a correctly-refused action.
    //
    // 日本語
    // IDE の差分を解決する前に onConfirm を呼び、CLI 側の結果（例: ProceedAlways）が先に処理されるようにする。
    // そうしないと resolveDiffFromCli がスケジューラーの ideConfirmation の .then() ハンドラーを ProceedOnce で
    // 起動してしまい、意図した CLI の結果と競合（レース）する。
    //
    // ここで reject（拒否）を握りつぶす: スケジューラーは信頼ゲート（trust gate）が拒否した呼び出しを終了処理した後に
    // 例外を再送出する。未処理の reject はプロセスレベルのハンドラー（llm.tsx）を作動させ、正しく拒否された操作に対して
    // 「バグ報告をしてください」バナーを表示し、デバッグコンソールを開いてしまうため。
    // 【補足】`Promise.resolve(x)` で onConfirm の戻り値が Promise でなくても Promise として扱えるようにしている。
    void Promise.resolve(onConfirm(outcome)).catch(() => {});

    if (
      confirmationDetails.type === 'edit' &&
      !confirmationDetails.skipIdeDiff
    ) {
      if (config.getIdeMode() && isDiffingEnabled) {
        const cliOutcome =
          outcome === ToolConfirmationOutcome.Cancel ? 'rejected' : 'accepted';
        await ideClient?.resolveDiffFromCli(
          confirmationDetails.filePath,
          cliOutcome,
        );
      }
    }
  };

  // 【補足】信頼済みフォルダ（trusted folder）でなければ「常に許可」系の選択肢は出さない（権限の恒久的な付与を防ぐ）。
  const isTrustedFolder = config.isTrustedFolder();

  const launchEditor = useLaunchEditor();
  const [planViewError, setPlanViewError] = useState<string | null>(null);

  // #7001: a long plan can exceed the confirmation dialog's height budget and
  // get truncated (with a "... N more lines not shown ..." cue since #6882),
  // yet the user is asked to approve it. `o` writes the FULL plan to a temp
  // file and opens it in the configured editor so the decision is informed;
  // the dialog stays open (nothing is confirmed) while the user reads.
  // #7001: 長いプランは確認ダイアログの高さ予算を超えて切り詰められることがある（#6882 以降は
  // 「... N more lines not shown ...」の表示付き）が、それでもユーザーは承認を求められる。`o` キーでプランの
  // 全文を一時ファイルに書き出して設定済みのエディタで開き、十分な情報の上で判断できるようにする。
  // ユーザーが読んでいる間もダイアログは開いたまま（何も確定しない）。
  // 【補足】fs.mkdtemp で OS の一時ディレクトリに qwen-plan-XXXX を作り、その中の plan.md に書き出す。
  // 失敗時はエラーメッセージを planViewError に保存し、ヒント行の代わりに表示する。
  const openFullPlanInEditor = () => {
    if (confirmationDetails.type !== 'plan') return;
    setPlanViewError(null);
    const openPlan = async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-plan-'));
      const planPath = path.join(dir, 'plan.md');
      await fs.writeFile(planPath, confirmationDetails.plan);
      await launchEditor(planPath);
    };
    void openPlan().catch((err: unknown) => {
      setPlanViewError(err instanceof Error ? err.message : String(err));
    });
  };

  // 【補足】ダイアログ全体のキー処理: Esc / Ctrl+C でキャンセル、プラン確認中の `o`（修飾キーなし）でエディタ表示。
  // 選択肢の上下移動や決定は RadioButtonSelect 側が処理する。
  useKeypress(
    (key) => {
      if (!inputActive) return;
      if (key.name === 'escape' || (key.ctrl && key.name === 'c')) {
        handleConfirm(ToolConfirmationOutcome.Cancel);
        return;
      }
      if (
        key.name === 'o' &&
        !key.ctrl &&
        !key.meta &&
        confirmationDetails.type === 'plan'
      ) {
        openFullPlanInEditor();
      }
    },
    { isActive: inputActive },
  );

  const handleSelect = (item: ToolConfirmationOutcome) => handleConfirm(item);

  let bodyContent: React.ReactNode | null = null; // Removed contextDisplay here （ここにあった contextDisplay は削除済み）
  let question: string;

  const options: Array<RadioSelectItem<ToolConfirmationOutcome>> = new Array<
    RadioSelectItem<ToolConfirmationOutcome>
  >();

  // Body content is now the DiffRenderer, passing filename to it
  // The bordered box is removed from here and handled within DiffRenderer
  // 本文は DiffRenderer になり、ファイル名を渡している。
  // 枠付きのボックスはここから取り除かれ、DiffRenderer 内で扱われる。
  // 【補足】この 2 行は edit タイプについての過去の経緯メモ。現在は type ごとに下の分岐で bodyContent を作る。

  // 【補足】本文に使える高さ（行数）を計算する。全体の高さから、外側のパディング・質問行・選択肢の行数・
  // AUTO モードの警告などの「周囲の要素」の高さを引く。選択肢の数に依存するため、options を積んだ後に呼ぶ必要がある。
  // 内部で使う warningContentWidth は後方で const 宣言されているが、この関数が呼ばれるのは宣言後なので問題ない
  // （関数宣言は巻き上げ（hoisting）されるが、const は宣言行より前に参照すると TDZ エラーになる点に注意）。
  function availableBodyContentHeight() {
    if (options.length === 0) {
      // This should not happen in practice as options are always added before this is called.
      // この関数が呼ばれる前に必ず選択肢が追加されるので、実際にはここには来ないはず。
      throw new Error('Options not provided for confirmation message');
    }

    if (availableTerminalHeight === undefined) {
      return undefined;
    }

    // Calculate the vertical space (in lines) consumed by UI elements
    // surrounding the main body content. Compact mode drops outer padding
    // and inter-section margins, and renders a reduced option list rather
    // than the full options array.
    // 本文の周囲にある UI 要素が消費する縦方向のスペース（行数）を計算する。
    // compact モードでは外側のパディングとセクション間のマージンを省き、全選択肢の配列ではなく
    // 縮小した選択肢リストを描画する。
    const PADDING_OUTER_Y = compactMode ? 0 : 2;
    const MARGIN_BODY_BOTTOM = compactMode ? 0 : 1;
    const HEIGHT_QUESTION = 1;
    const MARGIN_QUESTION_BOTTOM = compactMode ? 0 : 1;
    const HEIGHT_OPTIONS = compactMode
      ? 2 + (offersSwitchToDefault ? 1 : 0) + (hidesAlwaysAllow ? 0 : 1)
      : options.length + (offersSwitchToDefault ? 1 : 0);
    const AUTO_MODE_FALLBACK_HEIGHT = autoModeFallback
      ? wrapAnsi(`⚠ ${autoModeFallback.message}`, warningContentWidth, {
          trim: false,
          hard: true,
        }).split('\n').length + 1
      : 0;

    const surroundingElementsHeight =
      PADDING_OUTER_Y +
      MARGIN_BODY_BOTTOM +
      HEIGHT_QUESTION +
      MARGIN_QUESTION_BOTTOM +
      HEIGHT_OPTIONS +
      AUTO_MODE_FALLBACK_HEIGHT;
    return Math.max(availableTerminalHeight - surroundingElementsHeight, 1);
  }

  // The warning box uses marginLeft={1} and paddingX={1}. Regular mode also
  // renders inside the outer box's padding={1}.
  // 警告のボックスは marginLeft={1} と paddingX={1} を使う。通常モードでは、さらに外側のボックスの padding={1} の内側に描画される。
  // 【補足】そのため本文幅 - 3（marginLeft 1 + paddingX 左右 2）- 通常モードなら外側パディング左右 2。
  const warningContentWidth = Math.max(
    contentWidth - 3 - (compactMode ? 0 : 2),
    1,
  );

  // 【補足】警告一覧の描画行数（折り返し込み）+ 下マージン 1 行を見積もる。wrapAnsi を Ink の Text と同じ設定で使う。
  function warningsHeight(warnings: string[]): number {
    if (warnings.length === 0) return 0;
    const wrappedRows = warnings.reduce(
      (sum, warning) =>
        sum +
        wrapAnsi(`⚠ ${warning}`, warningContentWidth, {
          trim: false,
          hard: true,
        }).split('\n').length,
      0,
    );
    return wrappedRows + 1;
  }

  // 【補足】ここから確認タイプごとの分岐。各分岐で question（質問文）、options（選択肢）、bodyContent（本文）を決める。
  // edit: 外部エディタで修正中（isModifying）なら「保存して閉じてください」とだけ表示して早期 return する。
  if (confirmationDetails.type === 'edit') {
    if (confirmationDetails.isModifying) {
      return (
        <Box
          minWidth="90%"
          borderStyle="round"
          borderColor={theme.border.default}
          justifyContent="space-around"
          padding={1}
          overflow="hidden"
        >
          <Text color={theme.text.primary}>{t('Modify in progress:')} </Text>
          <Text color={theme.status.success}>
            {t('Save and close external editor to continue')}
          </Text>
        </Box>
      );
    }

    question = t('Apply this change?');
    options.push({
      label: t('Yes, allow once'),
      value: ToolConfirmationOutcome.ProceedOnce,
      key: 'Yes, allow once',
    });
    if (isTrustedFolder && !confirmationDetails.hideAlwaysAllow) {
      options.push({
        label: t('Yes, allow always'),
        value: ToolConfirmationOutcome.ProceedAlways,
        key: 'Yes, allow always',
      });
    }
    if (
      !confirmationDetails.hideModify &&
      (!config.getIdeMode() || !isDiffingEnabled) &&
      editorAvailable
    ) {
      options.push({
        label: t('Modify with external editor'),
        value: ToolConfirmationOutcome.ModifyWithEditor,
        key: 'Modify with external editor',
      });
    }

    options.push({
      label: t('No, suggest changes (esc)'),
      value: ToolConfirmationOutcome.Cancel,
      key: 'No, suggest changes (esc)',
    });

    // 【補足】edit の本文の高さ配分:
    //   1) 本文の高さ（compact なら最大 COMPACT_BODY_MAX_LINES 行）を求める
    //   2) 警告 + 差分の最小高さ（MINIMUM_MAX_HEIGHT）が収まらない場合（constrainWarnings）は、警告側にも上限を設け、
    //      警告は 1 行ずつ truncate（改行は ↵ に置換）、上限 1 行なら最後の警告だけを表示する
    //   3) 残りを差分に割り当てる。差分の高さが最小値未満なら「... diff hidden ...」（1 行のとき）か非表示
    const warnings = confirmationDetails.warnings ?? [];
    let bodyHeight = availableBodyContentHeight();
    if (compactMode) {
      bodyHeight = Math.min(
        bodyHeight ?? COMPACT_BODY_MAX_LINES,
        COMPACT_BODY_MAX_LINES,
      );
    }

    const constrainWarnings =
      warnings.length > 0 &&
      bodyHeight !== undefined &&
      warningsHeight(warnings) + MINIMUM_MAX_HEIGHT > bodyHeight;
    let warningMaxHeight: number | undefined;
    let warningMarginBottom = warnings.length > 0 ? 1 : 0;
    let diffHeight = bodyHeight;
    if (constrainWarnings && bodyHeight !== undefined) {
      const desiredWarningHeight = Math.max(
        warnings.length,
        MINIMUM_MAX_HEIGHT,
      );
      warningMarginBottom =
        bodyHeight >= desiredWarningHeight + MINIMUM_MAX_HEIGHT + 1 ? 1 : 0;
      warningMaxHeight = Math.min(
        desiredWarningHeight,
        Math.max(
          bodyHeight - MINIMUM_MAX_HEIGHT - warningMarginBottom,
          MINIMUM_MAX_HEIGHT,
        ),
        bodyHeight,
      );
      diffHeight = bodyHeight - warningMaxHeight - warningMarginBottom;
    } else if (diffHeight !== undefined) {
      diffHeight = Math.max(diffHeight - warningsHeight(warnings), 1);
    }

    const renderedDiff =
      diffHeight === undefined || diffHeight >= MINIMUM_MAX_HEIGHT ? (
        <DiffRenderer
          diffContent={confirmationDetails.fileDiff}
          filename={confirmationDetails.fileName}
          availableTerminalHeight={diffHeight}
          contentWidth={contentWidth}
          settings={settings}
        />
      ) : diffHeight === 1 ? (
        <Text color={theme.text.secondary} wrap="truncate">
          ... diff hidden ...
        </Text>
      ) : null;

    bodyContent = (
      <Box flexDirection="column">
        {warnings.length > 0 ? (
          <Box
            flexDirection="column"
            paddingX={1}
            marginLeft={1}
            marginBottom={warningMarginBottom}
          >
            {constrainWarnings && warningMaxHeight === 1 ? (
              <Text color={theme.status.warning} wrap="truncate">
                ⚠ {warnings.at(-1)?.replace(/\r\n?|\n/g, ' ↵ ')}
              </Text>
            ) : constrainWarnings ? (
              <MaxSizedBox
                maxHeight={warningMaxHeight}
                maxWidth={warningContentWidth}
                overflowDirection="bottom"
              >
                {warnings.map((warning, idx) => (
                  <Box key={idx}>
                    <Text color={theme.status.warning} wrap="truncate">
                      ⚠ {warning.replace(/\r\n?|\n/g, ' ↵ ')}
                    </Text>
                  </Box>
                ))}
              </MaxSizedBox>
            ) : (
              warnings.map((warning, idx) => (
                <Text key={idx} color={theme.status.warning}>
                  ⚠ {warning}
                </Text>
              ))
            )}
          </Box>
        ) : null}
        {renderedDiff}
      </Box>
    );
  } else if (confirmationDetails.type === 'exec') {
    // 【補足】exec: シェルコマンドの実行確認。permissionRules があれば「git status を常に許可」のような
    // 人が読めるルール名（buildHumanReadableRuleLabel）を選択肢の文言に入れる。
    // ProceedAlwaysProject はプロジェクト設定、ProceedAlwaysUser はユーザー設定に許可ルールを保存する。
    const executionProps =
      confirmationDetails as ToolExecuteConfirmationDetails;

    question = t("Allow execution of: '{{command}}'?", {
      command: executionProps.rootCommand,
    });
    options.push({
      label: t('Yes, allow once'),
      value: ToolConfirmationOutcome.ProceedOnce,
      key: 'Yes, allow once',
    });
    if (isTrustedFolder && !confirmationDetails.hideAlwaysAllow) {
      const friendlyLabel = executionProps.permissionRules?.length
        ? ` ${buildHumanReadableRuleLabel(executionProps.permissionRules)}`
        : '';
      options.push({
        label: friendlyLabel
          ? t('Always allow {{action}} in this project', {
              action: friendlyLabel.trim(),
            })
          : t('Always allow in this project'),
        value: ToolConfirmationOutcome.ProceedAlwaysProject,
        key: 'Always allow in this project',
      });
      options.push({
        label: friendlyLabel
          ? t('Always allow {{action}} for this user', {
              action: friendlyLabel.trim(),
            })
          : t('Always allow for this user'),
        value: ToolConfirmationOutcome.ProceedAlwaysUser,
        key: 'Always allow for this user',
      });
    }
    options.push({
      label: t('No, suggest changes (esc)'),
      value: ToolConfirmationOutcome.Cancel,
      key: 'No, suggest changes (esc)',
    });

    // Warnings render as a sibling Box *below* the MaxSizedBox-capped
    // command body, with marginTop={1}. They sit outside the MaxSizedBox
    // cap, so we have to reserve their footprint up-front; otherwise the
    // overall exec block can exceed availableTerminalHeight /
    // COMPACT_BODY_MAX_LINES on small terminals and push the options
    // list off-screen.
    //
    // Each warning may wrap across multiple visual rows on a narrow
    // terminal. Account for the warning container's effective content width
    // and use the same wrapping semantics as Ink's Text renderer.
    //
    // 日本語
    // 警告は、MaxSizedBox で高さを制限したコマンド本文の *下* に、marginTop={1} の兄弟 Box として描画される。
    // 警告は MaxSizedBox の上限の外側にあるので、その占有分を事前に確保しておく必要がある。そうしないと、
    // 小さいターミナルでは exec ブロック全体が availableTerminalHeight / COMPACT_BODY_MAX_LINES を超え、
    // 選択肢の一覧が画面外に押し出されてしまう。
    //
    // 狭いターミナルでは、各警告が複数の表示行に折り返されることがある。警告コンテナの実効的な本文幅を考慮し、
    // Ink の Text レンダラーと同じ折り返しの規則を使う。
    const warnings = executionProps.warnings ?? [];
    const warningsCount = warnings.length;
    const reservedWarningsHeight = warningsHeight(warnings);

    let bodyContentHeight = availableBodyContentHeight();
    if (bodyContentHeight !== undefined) {
      bodyContentHeight -= 2; // Account for padding; （パディングの分を差し引く）
    }
    if (compactMode) {
      bodyContentHeight = Math.min(
        bodyContentHeight ?? COMPACT_BODY_MAX_LINES,
        COMPACT_BODY_MAX_LINES,
      );
    }
    // Subtract the warnings footprint last so it applies in both the
    // normal-height and compact-cap paths. Floor at 1 so a long warning
    // list never zeroes out the command body.
    // 警告の占有分は最後に差し引き、通常の高さと compact の上限の両方の経路に適用されるようにする。
    // 最小値を 1 にして、警告が長くてもコマンド本文が 0 行にならないようにする。
    if (bodyContentHeight !== undefined && reservedWarningsHeight > 0) {
      bodyContentHeight = Math.max(
        bodyContentHeight - reservedWarningsHeight,
        1,
      );
    }
    bodyContent = (
      <Box flexDirection="column">
        <Box paddingX={1} marginLeft={1}>
          <MaxSizedBox
            maxHeight={bodyContentHeight}
            maxWidth={warningContentWidth}
            overflowDirection="bottom"
          >
            <Box>
              <Text color={theme.text.link}>{executionProps.command}</Text>
            </Box>
          </MaxSizedBox>
        </Box>
        {warningsCount > 0 ? (
          <Box flexDirection="column" paddingX={1} marginLeft={1} marginTop={1}>
            {warnings.map((warning, idx) => (
              <Text key={idx} color={theme.status.warning}>
                ⚠ {warning}
              </Text>
            ))}
          </Box>
        ) : null}
      </Box>
    );
  } else if (confirmationDetails.type === 'plan') {
    // 【補足】plan: プランモードを抜けるときの確認。選択肢は
    //   「以前のモード（prePlanMode）に戻す」/「編集を自動承認（AUTO_EDIT）」（信頼済みフォルダのみ）/
    //   「編集を手動承認」/「キャンセルしてプランを続ける」。
    // ここでは型アサーション（as）不要: 上の if で type === 'plan' と判定した時点で、TypeScript が
    // ユニオン型を ToolPlanConfirmationDetails に絞り込んでいる（判別可能なユニオン discriminated union）。
    const planProps = confirmationDetails;

    question = planProps.title;
    options.push({
      key: 'restore-previous',
      label: t('Yes, restore previous mode ({{mode}})', {
        mode: planProps.prePlanMode ?? 'default',
      }),
      value: ToolConfirmationOutcome.RestorePrevious,
    });
    // "Auto-accept edits" is a privileged escalation (AUTO_EDIT): in an
    // untrusted folder the trust gate refuses it, so exit_plan_mode would only
    // ever answer "Failed to exit plan mode". The two remaining exits
    // (proceed once / restore previous) both stay available untrusted.
    // 「編集を自動承認」は特権の昇格（AUTO_EDIT）である: 信頼されていないフォルダでは信頼ゲートがこれを拒否するので、
    // exit_plan_mode は「Failed to exit plan mode」としか応答できなくなる。残りの 2 つの出口
    // （今回だけ続行 / 以前のモードに戻す）は、信頼されていなくてもどちらも利用できる。
    if (isTrustedFolder) {
      options.push({
        key: 'proceed-always',
        label: t('Yes, and auto-accept edits'),
        value: ToolConfirmationOutcome.ProceedAlways,
      });
    }
    options.push({
      key: 'proceed-once',
      label: t('Yes, and manually approve edits'),
      value: ToolConfirmationOutcome.ProceedOnce,
    });
    options.push({
      key: 'cancel',
      label: t('No, keep planning (esc)'),
      value: ToolConfirmationOutcome.Cancel,
    });

    // Reserve one row for the "o open full plan" hint below the plan body.
    // プラン本文の下にある「o open full plan」のヒント用に 1 行を確保する。
    const rawPlanHeight = compactMode
      ? Math.min(
          availableBodyContentHeight() ?? COMPACT_BODY_MAX_LINES,
          COMPACT_BODY_MAX_LINES,
        )
      : availableBodyContentHeight();
    const planHeight =
      rawPlanHeight === undefined ? undefined : Math.max(rawPlanHeight - 1, 1);
    // 【補足】下の JSX 内の英語コメント（See #7001）の訳: プランは上で高さにより切り詰められている可能性があり、
    // しかもユーザーはそれを承認しようとしている — だから常に全文を読む手段（o キー）を提示する。
    bodyContent = (
      <Box flexDirection="column" paddingX={1} marginLeft={1}>
        <MarkdownDisplay
          text={planProps.plan}
          isPending={false}
          availableTerminalHeight={planHeight}
          contentWidth={contentWidth}
          // Live pending items render inside MainContent's maxHeight +
          // overflow="hidden" wrapper, and Ink clips the BOTTOM. Without a
          // height-aware pre-slice, a long plan silently loses its tail
          // (including the option buttons below). Opt into the same pre-slice
          // the streaming path uses so the body respects the viewport budget.
          // See #6867.
          // 実行中（ペンディング）のアイテムは MainContent の maxHeight + overflow="hidden" のラッパー内に描画され、
          // Ink は下側を切り落とす。高さを考慮した事前の切り出しが無いと、長いプランは末尾（下の選択肢ボタンを含む）を
          // 黙って失う。ストリーミング経路と同じ事前の切り出しを有効にし、本文がビューポートの予算を守るようにする。
          // #6867 を参照。
          enforceHeightBudget
        />
        {/* The plan can be height-truncated above, and the user is about to
            approve it — always offer a way to read the WHOLE thing. See #7001. */}
        {planViewError ? (
          <Text color={theme.status.error} wrap="truncate">
            {planViewError}
          </Text>
        ) : (
          <Text color={theme.text.secondary} wrap="truncate">
            {t('o open full plan in editor')}
          </Text>
        )}
      </Box>
    );
  } else if (confirmationDetails.type === 'info') {
    // 【補足】info: Web 取得（web_fetch など）の確認。URL がプロンプトと同一の 1 件だけなら重複表示しない（displayUrls）。
    // renderPromptAsPlainText のときは Markdown 解釈せず、行ごとにそのまま表示する。
    const infoProps = confirmationDetails;
    const displayUrls =
      infoProps.urls &&
      !(infoProps.urls.length === 1 && infoProps.urls[0] === infoProps.prompt);

    question = t('Do you want to proceed?');
    options.push({
      label: t('Yes, allow once'),
      value: ToolConfirmationOutcome.ProceedOnce,
      key: 'Yes, allow once',
    });
    if (isTrustedFolder && !confirmationDetails.hideAlwaysAllow) {
      const friendlyLabel =
        'permissionRules' in infoProps &&
        (infoProps as { permissionRules?: string[] }).permissionRules?.length
          ? ` ${buildHumanReadableRuleLabel((infoProps as { permissionRules?: string[] }).permissionRules!)}`
          : '';
      options.push({
        label: friendlyLabel
          ? t('Always allow {{action}} in this project', {
              action: friendlyLabel.trim(),
            })
          : t('Always allow in this project'),
        value: ToolConfirmationOutcome.ProceedAlwaysProject,
        key: 'Always allow in this project',
      });
      options.push({
        label: friendlyLabel
          ? t('Always allow {{action}} for this user', {
              action: friendlyLabel.trim(),
            })
          : t('Always allow for this user'),
        value: ToolConfirmationOutcome.ProceedAlwaysUser,
        key: 'Always allow for this user',
      });
    }
    options.push({
      label: t('No, suggest changes (esc)'),
      value: ToolConfirmationOutcome.Cancel,
      key: 'No, suggest changes (esc)',
    });

    bodyContent = (
      <Box flexDirection="column" paddingX={1} marginLeft={1}>
        {infoProps.renderPromptAsPlainText ? (
          <MaxSizedBox
            maxHeight={availableBodyContentHeight()}
            maxWidth={warningContentWidth}
            overflowDirection="bottom"
          >
            {infoProps.prompt.split('\n').map((line, index) => (
              <Box key={index}>
                <Text color={theme.text.link} wrap="wrap">
                  {line}
                </Text>
              </Box>
            ))}
          </MaxSizedBox>
        ) : (
          <Text color={theme.text.link}>
            <RenderInline text={infoProps.prompt} textColor={theme.text.link} />
          </Text>
        )}
        {displayUrls && infoProps.urls && infoProps.urls.length > 0 && (
          <Box flexDirection="column" marginTop={1}>
            <Text color={theme.text.primary}>{t('URLs to fetch:')}</Text>
            {infoProps.urls.map((url) => (
              <Text key={url}>
                {' '}
                - <RenderInline text={url} />
              </Text>
            ))}
          </Box>
        )}
      </Box>
    );
  } else if (confirmationDetails.type === 'ask_user_question') {
    // Use dedicated dialog for ask_user_question type
    // ask_user_question タイプには専用のダイアログを使う
    return (
      <AskUserQuestionDialog
        confirmationDetails={confirmationDetails}
        isFocused={inputActive}
        availableWidth={contentWidth}
        onConfirm={onConfirm}
      />
    );
  } else {
    // mcp tool confirmation
    // MCP ツールの確認
    // 【補足】MCP（Model Context Protocol）サーバーが提供するツールの実行確認。サーバー名とツール名を表示する。
    const mcpProps = confirmationDetails as ToolMcpConfirmationDetails;

    bodyContent = (
      <Box flexDirection="column" paddingX={1} marginLeft={1}>
        <Text color={theme.text.link}>
          {t('MCP Server: {{server}}', { server: mcpProps.serverName })}
        </Text>
        <Text color={theme.text.link}>
          {t('Tool: {{tool}}', { tool: mcpProps.toolName })}
        </Text>
      </Box>
    );

    question = t(
      'Allow execution of MCP tool "{{tool}}" from server "{{server}}"?',
      {
        tool: mcpProps.toolName,
        server: mcpProps.serverName,
      },
    );
    options.push({
      label: t('Yes, allow once'),
      value: ToolConfirmationOutcome.ProceedOnce,
      key: 'Yes, allow once',
    });
    if (isTrustedFolder && !confirmationDetails.hideAlwaysAllow) {
      const friendlyLabel = mcpProps.permissionRules?.length
        ? ` ${buildHumanReadableRuleLabel(mcpProps.permissionRules)}`
        : '';
      options.push({
        label: friendlyLabel
          ? t('Always allow {{action}} in this project', {
              action: friendlyLabel.trim(),
            })
          : t('Always allow in this project'),
        value: ToolConfirmationOutcome.ProceedAlwaysProject,
        key: 'Always allow in this project',
      });
      options.push({
        label: friendlyLabel
          ? t('Always allow {{action}} for this user', {
              action: friendlyLabel.trim(),
            })
          : t('Always allow for this user'),
        value: ToolConfirmationOutcome.ProceedAlwaysUser,
        key: 'Always allow for this user',
      });
    }
    options.push({
      label: t('No, suggest changes (esc)'),
      value: ToolConfirmationOutcome.Cancel,
      key: 'No, suggest changes (esc)',
    });
  }

  // 【補足】分類器が利用不能な場合、「Default モードに切り替えて今回だけ許可（推奨）」を Cancel の直前に差し込む。
  // splice(index, 0, item) は配列の index 位置に要素を挿入する（Java の List.add(index, item) 相当）。
  if (offersSwitchToDefault) {
    const cancelIndex = options.findIndex(
      (option) => option.value === ToolConfirmationOutcome.Cancel,
    );
    const switchOption: RadioSelectItem<ToolConfirmationOutcome> = {
      key: 'switch-default-and-proceed-once',
      label: t('Switch to Default Mode and allow once (recommended)'),
      value: ToolConfirmationOutcome.ProceedOnceAndSwitchToDefault,
    };
    options.splice(
      cancelIndex === -1 ? options.length : cancelIndex,
      0,
      switchOption,
    );
  }

  // 【補足】AUTO モードからのフォールバックなら、その理由（⚠ メッセージ）を本文の先頭に付け足す。
  if (autoModeFallback) {
    bodyContent = (
      <Box flexDirection="column">
        <Box paddingX={1} marginLeft={1} marginBottom={1}>
          <Text color={theme.status.warning}>
            ⚠ {autoModeFallback.message}
          </Text>
        </Box>
        {bodyContent}
      </Box>
    );
  }

  // For exec/mcp confirmations the type-specific question text would
  // restate what the body already shows (the full command, or the labeled
  // server + tool). Use the generic prompt so the question line acts as a
  // body→options transition without duplicating information.
  // exec/mcp の確認では、タイプ固有の質問文は本文に既に表示されている内容（コマンド全体、またはラベル付きの
  // サーバー + ツール）を繰り返すことになる。汎用の問いかけを使い、情報を重複させずに質問行が
  // 本文→選択肢へのつなぎの役割を果たすようにする。
  // 【補足】これは compact モードのときだけ適用される。
  const renderedQuestion =
    compactMode &&
    (confirmationDetails.type === 'exec' || confirmationDetails.type === 'mcp')
      ? t('Do you want to proceed?')
      : question;

  // Compact mode trims the option list to a fixed 3-option set (the
  // project/user-scope "Always allow" variants would clutter the inline
  // subagent banner) but still shows the per-type body and question so the
  // parent knows what is being approved.
  // compact モードでは選択肢を固定の 3 つに減らす（プロジェクト/ユーザー単位の「常に許可」の各種は、
  // インラインのサブエージェントのバナーを散らかしてしまうため）。ただし、何を承認するのかが親に分かるよう、
  // タイプごとの本文と質問は引き続き表示する。
  // 【補足】分類器が利用不能なら Default モード切替の選択肢が加わり、最大 4 つになる。
  const renderedOptions: Array<RadioSelectItem<ToolConfirmationOutcome>> =
    compactMode
      ? [
          {
            key: 'proceed-once',
            label: t('Yes, allow once'),
            value: ToolConfirmationOutcome.ProceedOnce,
          },
          ...(offersSwitchToDefault
            ? [
                {
                  key: 'switch-default-and-proceed-once',
                  label: t(
                    'Switch to Default Mode and allow once (recommended)',
                  ),
                  value: ToolConfirmationOutcome.ProceedOnceAndSwitchToDefault,
                },
              ]
            : []),
          ...(isTrustedFolder && !confirmationDetails.hideAlwaysAllow
            ? [
                {
                  key: 'proceed-always',
                  label: t('Allow always'),
                  value: ToolConfirmationOutcome.ProceedAlways,
                },
              ]
            : []),
          {
            key: 'cancel',
            label: t('No'),
            value: ToolConfirmationOutcome.Cancel,
          },
        ]
      : options;

  // Compact mode strips outer padding, inter-section margins, and explicit
  // width — the parent (SubagentExecutionRenderer) already provides those.
  // compact モードでは外側のパディング、セクション間のマージン、明示的な幅を取り除く —
  // 親（SubagentExecutionRenderer）が既にそれらを提供しているため。
  const outerPadding = compactMode ? 0 : 1;
  const sectionMargin = compactMode ? 0 : 1;
  const outerWidth = compactMode ? undefined : contentWidth;

  return (
    <Box flexDirection="column" padding={outerPadding} width={outerWidth}>
      <Box
        flexGrow={1}
        flexShrink={1}
        overflow="hidden"
        marginBottom={sectionMargin}
      >
        {bodyContent}
      </Box>

      <Box marginBottom={sectionMargin} flexShrink={0}>
        <Text color={theme.text.primary} wrap="truncate">
          {renderedQuestion}
        </Text>
      </Box>

      <Box flexShrink={0}>
        <RadioButtonSelect
          items={renderedOptions}
          onSelect={handleSelect}
          isFocused={inputActive}
        />
      </Box>
    </Box>
  );
};
