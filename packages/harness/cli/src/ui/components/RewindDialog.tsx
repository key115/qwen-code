/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「巻き戻し（Rewind）」ダイアログ。会話の過去のユーザーメッセージを
// 一覧から選び、その時点まで会話とファイル変更を戻す UI。
// - 開き方: 入力欄が空のときの Esc 2 連打（Composer.tsx の onDoubleEscapeEmpty）や /rewind 系コマンド。
//   描画は AppContainer.tsx の <RewindDialog ...> で、実際の復元処理は onRestore* コールバックとして渡される。
// - 画面は 2 段階: (1) 一覧（RewindListView）で巻き戻し先を選ぶ → (2) 確認（RewindConfirmView）で
//   Enter=会話とファイル両方 / c=会話のみ / f=ファイルのみ を選んで実行する。
// - ファイルの復元可否・差分量は core の FileHistoryManager（ファイル変更履歴のバックアップ）に問い合わせる。
import path from 'node:path';
import { Box, Text } from 'ink';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  isFileDiff,
  type FileHistoryDiffStats,
  type FileHistoryManager,
  type Message,
  type RewindCandidate,
  type UserMessage,
} from '@qwen-code/core';
import { formatRelativeTime } from '../../utils/sessionUtils.js';
import {
  useRegisterActionHandlers,
  useRegisterFallbackHandler,
  type ActionHandler,
} from '../contexts/ActionHandlerRegistry.js';
import { theme } from '../semantic-colors.js';
import { BaseTabDialog } from './shared/BaseTabDialog.js';
import { CliSpinner } from './CliSpinner.js';
import { SHORTCUT_HINTS } from '../constants/shortcuts.js';
import { calculateCenteredWindow } from '../utils/calculateCenteredWindow.js';
import { figures } from '../utils/figures.js';

// 【補足】一覧に同時に表示する選択肢の最大数（超えた分はスクロールし「↑ N earlier messages」で示す）。
const MAX_VISIBLE_MESSAGES = 7;
// 【補足】一覧の末尾に置く「(current) = 巻き戻さず現在のまま」選択肢の特別なキー。
// 通常の選択肢はメッセージの uuid をキーにするので、それと衝突しない文字列にしている。
const CURRENT_OPTION_KEY = '__rewind-current__';
/** How long a restore may run before the busy line advertises the Esc exit. */
// 復元開始から、処理中の表示に Esc で閉じられることを案内するまでの時間。
const RESTORE_SLOW_HINT_MS = 5_000;

// 【補足】一覧の各行に表示する「そのメッセージ以降のファイル変更量」の集計。
interface RewindListDiffStats {
  filesChanged: string[];
  insertions: number;
  deletions: number;
}

// 【補足】一覧の 1 行分。isCurrent=true の行は「現在」を表し、candidate は null になる。
interface RewindOption {
  key: string;
  isCurrent: boolean;
  candidate: RewindCandidate | null;
}

// 【補足】props の意味:
// - messages: 巻き戻し先候補（ユーザーメッセージ）の配列。古い順。
// - allMessages: 会話の全メッセージ。候補間に挟まるツール結果からファイル変更量を集計するのに使う。
// - fileHistory: ファイル変更の履歴管理。未指定（ファイル復元不可）なら会話のみ巻き戻せる。
// - onRestoreConversation / onRestoreFiles / onRestoreBoth: 会話のみ・ファイルのみ・両方を復元する処理（非同期）。
export interface RewindDialogProps {
  messages: RewindCandidate[];
  allMessages: Message[];
  fileHistory?: FileHistoryManager;
  onClose: () => void;
  onRestoreConversation: (candidate: RewindCandidate) => Promise<void>;
  onRestoreFiles: (candidate: RewindCandidate) => Promise<void>;
  onRestoreBoth: (candidate: RewindCandidate) => Promise<void>;
  /**
   * Reports a restore failure that lands after the user dismissed the dialog,
   * which would otherwise be swallowed by the unmounted component.
   */
  // 画面を閉じた後で届いた復元エラーを通知する。
  // 画面が取り外されても失敗の報告が失われないようにする。
  onBackgroundError?: (message: string) => void;
}

export function RewindDialog({
  messages,
  allMessages,
  fileHistory,
  onClose,
  onRestoreConversation,
  onRestoreFiles,
  onRestoreBoth,
  onBackgroundError,
}: RewindDialogProps): React.JSX.Element {
  // 【補足】候補メッセージから一覧の選択肢を作り、末尾に「(current)」を追加する。候補が 0 件なら空。
  // useMemo は依存配列 [messages] が変わったときだけ再計算する React のフック（毎描画の再生成を避ける）。
  const options = useMemo<RewindOption[]>(
    () =>
      messages.length === 0
        ? []
        : [
            ...messages.map((candidate) => ({
              key: candidate.message.uuid,
              isCurrent: false,
              candidate,
            })),
            {
              key: CURRENT_OPTION_KEY,
              isCurrent: true,
              candidate: null,
            },
          ],
    [messages],
  );
  // 【補足】状態（state）の一覧:
  // - activeIndex: 一覧でカーソルがある位置。初期値は末尾（= current）なので、開いた直後は「何もしない」が選択されている。
  // - messageToRestore: 一覧で確定した巻き戻し先。null なら一覧画面、値があれば確認画面を表示する。
  // - isBusy / isRestoreSlow: 復元処理中か、および 5 秒以上かかっているか（Esc 案内を出す）。
  // - dismissedWhileBusyRef: 処理中に Esc で閉じたかどうか。useRef は再描画を起こさずに値を保持する入れ物で、
  //   非同期処理の完了時点で最新の値を読むために state ではなく ref を使っている。
  // - diffStatsForRestore: 確認画面に出す「復元されるファイル変更量」。非同期に取得する。
  const [activeIndex, setActiveIndex] = useState(
    Math.max(options.length - 1, 0),
  );
  const [messageToRestore, setMessageToRestore] =
    useState<RewindCandidate | null>(null);
  const [isBusy, setIsBusy] = useState(false);
  const [isRestoreSlow, setIsRestoreSlow] = useState(false);
  const dismissedWhileBusyRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [diffStatsForRestore, setDiffStatsForRestore] = useState<
    FileHistoryDiffStats | undefined
  >();

  const activeOption = options[activeIndex];
  const fileHistoryMetadata = useMemo(
    () => computeMetadataForMessages(allMessages, messages),
    [allMessages, messages],
  );

  // 【補足】カーソル位置がなるべく中央に来るよう、表示する窓（ウィンドウ）の開始位置を計算する。
  const visibleStart = useMemo(
    () =>
      calculateCenteredWindow(
        activeIndex,
        options.length,
        MAX_VISIBLE_MESSAGES,
      ),
    [activeIndex, options.length],
  );

  const visibleOptions = useMemo(
    () => options.slice(visibleStart, visibleStart + MAX_VISIBLE_MESSAGES),
    [options, visibleStart],
  );

  // 【補足】候補数が変わった（例: 会話が更新された）ときに、カーソル位置が範囲外にならないよう補正する。
  useEffect(() => {
    if (options.length === 0) {
      setActiveIndex(0);
      setMessageToRestore(null);
      return;
    }
    setActiveIndex((prev) => Math.min(prev, options.length - 1));
  }, [options.length]);

  // 【補足】確認画面に入ったら、その時点まで戻した場合のファイル差分量を非同期で取得する。
  // cancelled フラグは古いリクエストの結果を捨てるためのもの: 取得中に別の候補へ切り替わったり
  // ダイアログが閉じたりすると、useEffect のクリーンアップ関数（return () => ...）が cancelled=true にし、
  // 遅れて返ってきた結果で state を上書きしないようにする（Java でいう古いタスク結果の破棄に相当）。
  useEffect(() => {
    let cancelled = false;

    const loadDiffStats = async () => {
      setDiffStatsForRestore(undefined);
      if (
        !messageToRestore ||
        !fileHistory?.canRewind(messageToRestore.message.uuid)
      ) {
        return;
      }

      try {
        const nextStats = await fileHistory.getDiffStats(
          messageToRestore.message.uuid,
        );
        if (!cancelled) {
          setDiffStatsForRestore(nextStats);
        }
      } catch (nextError) {
        if (!cancelled) {
          setError(
            nextError instanceof Error ? nextError.message : String(nextError),
          );
        }
      }
    };

    void loadDiffStats();

    return () => {
      cancelled = true;
    };
  }, [fileHistory, messageToRestore]);

  // 【補足】復元処理が RESTORE_SLOW_HINT_MS（5 秒）以上続いたら isRestoreSlow を立て、
  // 「Esc で閉じても裏で完了する」という案内に表示を切り替える。処理が終わればタイマーを解除する。
  useEffect(() => {
    if (!isBusy) {
      setIsRestoreSlow(false);
      return undefined;
    }
    const timer = setTimeout(() => setIsRestoreSlow(true), RESTORE_SLOW_HINT_MS);
    return () => clearTimeout(timer);
  }, [isBusy]);

  // 【補足】復元処理（会話のみ / ファイルのみ / 両方）を共通の流れで実行するラッパー。
  // 1. 対象未選択または処理中なら何もしない（二重実行防止）。
  // 2. isBusy を立てて処理を await する。
  // 3. 成功したら、ユーザーが途中で閉じていない場合に限りダイアログを閉じる。
  // 4. 失敗したら、画面が開いていればエラーを画面に表示し、閉じていれば onBackgroundError で外へ通知する。
  const runAction = useCallback(
    async (action: (candidate: RewindCandidate) => Promise<void>) => {
      if (!messageToRestore || isBusy) {
        return;
      }

      dismissedWhileBusyRef.current = false;
      setIsBusy(true);
      setError(null);
      try {
        await action(messageToRestore);
        // The user may have dismissed the dialog while the action ran; closing
        // again would be a no-op at best and reopen races at worst.
        // 処理中にユーザーが画面を閉じている場合がある。
        // 完了時にもう一度閉じると、無駄になるだけでなく、新しく開いた画面と競合する可能性もある。
        if (!dismissedWhileBusyRef.current) {
          onClose();
        }
      } catch (nextError) {
        const message =
          nextError instanceof Error ? nextError.message : String(nextError);
        if (dismissedWhileBusyRef.current) {
          onBackgroundError?.(message);
        } else {
          setError(message);
        }
      } finally {
        setIsBusy(false);
      }
    },
    [messageToRestore, isBusy, onClose, onBackgroundError],
  );

  // 【補足】選択中の巻き戻し先についてファイル復元が可能か（ファイル履歴にバックアップがあるか）。
  // false の場合、確認画面では会話の復元だけを提示する。
  const canRestoreFiles = Boolean(
    messageToRestore &&
      fileHistory?.canRewind(messageToRestore.message.uuid),
  );

  // ─── Escape handler (overrides BaseTabDialog's default escape behavior) ───
  // BaseTabDialog の既定の Esc 操作を置き換える処理
  const handleEscape = useCallback(() => {
    if (isBusy) {
      // The action has no cancellation token, but the user must never be
      // trapped behind it. Let it finish in the background; a late failure is
      // reported through onBackgroundError.
      // 復元処理には取り消し用のトークンがないが、完了するまでユーザーを画面に拘束しない。
      // 処理はバックグラウンドで続け、遅れて届くエラーを onBackgroundError で通知する。
      dismissedWhileBusyRef.current = true;
      onClose();
      return;
    }
    // 【補足】確認画面での Esc は、ダイアログを閉じずに一覧画面へ戻る。
    if (messageToRestore) {
      setMessageToRestore(null);
      setError(null);
      return;
    }
    onClose();
  }, [isBusy, messageToRestore, onClose]);

  // ─── Action handlers for Dialog context ───
  // Dialog のコンテキストで扱う操作
  // 【補足】キー操作は ActionHandlerRegistry（キーバインドの集中管理）に「アクション名 → 処理」を登録して受け取る。
  // ハンドラーが true を返すと「処理済み（他へ伝えない）」、false は「未処理」を意味する。
  // 確認画面や処理中は上下移動を無効にし、Enter はファイル復元可能なら両方、不可なら会話のみを復元する。
  const actionHandlers = useMemo(
    (): Record<string, ActionHandler> => ({
      'dialog:navigate:up': () => {
        if (isBusy || messageToRestore) return false;
        setActiveIndex((prev) => Math.max(prev - 1, 0));
        return true;
      },
      'dialog:navigate:down': () => {
        if (isBusy || messageToRestore) return false;
        setActiveIndex((prev) => Math.min(prev + 1, options.length - 1));
        return true;
      },
      'dialog:confirm': () => {
        if (isBusy) return false;
        if (messageToRestore) {
          void runAction(
            canRestoreFiles ? onRestoreBoth : onRestoreConversation,
          );
          return true;
        }
        // List mode: select current option
        // 一覧表示中は現在の選択肢を選ぶ。
        if (activeOption?.isCurrent) {
          onClose();
          return true;
        }
        if (activeOption?.candidate) {
          setMessageToRestore(activeOption.candidate);
          setError(null);
        }
        return true;
      },
    }),
    [
      isBusy,
      messageToRestore,
      activeOption,
      options.length,
      onClose,
      canRestoreFiles,
      onRestoreConversation,
      onRestoreBoth,
      runAction,
    ],
  );

  useRegisterActionHandlers('Dialog', actionHandlers);

  // ─── Fallback handler for letter shortcuts ───
  // 文字キーのショートカットを扱うフォールバック
  // 【補足】登録済みアクションに当てはまらないキーはここに来る。
  // 処理中は全キーを飲み込む（true）ことで誤操作を防ぎ、確認画面では c / f を復元ショートカットとして扱う。
  const fallbackHandler = useCallback<ActionHandler>(
    (key) => {
      if (isBusy) return true;

      if (messageToRestore) {
        if (key.sequence === 'c') {
          void runAction(onRestoreConversation);
          return true;
        }
        if (key.sequence === 'f' && canRestoreFiles) {
          void runAction(onRestoreFiles);
          return true;
        }
        return false;
      }

      // List mode: Ctrl+P / Ctrl+N for navigation
      // 一覧表示中は Ctrl+P と Ctrl+N で上下に移動する。
      if (key.ctrl && key.name === 'p') {
        setActiveIndex((prev) => Math.max(prev - 1, 0));
        return true;
      }
      if (key.ctrl && key.name === 'n') {
        setActiveIndex((prev) => Math.min(prev + 1, options.length - 1));
        return true;
      }

      return false;
    },
    [
      isBusy,
      messageToRestore,
      options.length,
      onRestoreConversation,
      onRestoreFiles,
      canRestoreFiles,
      runAction,
    ],
  );

  useRegisterFallbackHandler('Dialog', fallbackHandler);

  // ─── Dynamic extra hints based on current phase ───
  // 現在の操作段階に応じて表示する追加ヒント
  // 【補足】ダイアログ下部のキー操作ヒント。order は表示順（小さいほど左）。
  const extraHints = useMemo(() => {
    if (messageToRestore) {
      return canRestoreFiles
        ? [
            { label: SHORTCUT_HINTS.NAVIGATE, order: 20 },
            { label: SHORTCUT_HINTS.ENTER_FILES_AND_CONVERSATION, order: 30 },
            { label: SHORTCUT_HINTS.C_CONVERSATION_ONLY, order: 40 },
            { label: SHORTCUT_HINTS.F_FILES_ONLY, order: 50 },
            { label: SHORTCUT_HINTS.GO_BACK, order: 100 },
          ]
        : [
            { label: 'Enter conversation', order: 30 },
            { label: SHORTCUT_HINTS.GO_BACK, order: 100 },
          ];
    }
    return [
      { label: SHORTCUT_HINTS.NAVIGATE, order: 20 },
      { label: SHORTCUT_HINTS.SELECT, order: 30 },
    ];
  }, [canRestoreFiles, messageToRestore]);

  // 【補足】BaseTabDialog（タブ付きダイアログの共通枠）をタブなしで使い、Esc は handleEscape に任せる。
  // 中身は 候補なし / 確認画面 / 一覧画面 のいずれかで、その下に処理中表示とエラーを出す。
  return (
    <BaseTabDialog
      title="Rewind"
      tabs={[]}
      activeKey=""
      onTabChange={() => {}}
      onClose={handleEscape}
      extraHints={extraHints}
    >
      {messages.length === 0 ? (
        <Box marginTop={1}>
          <Text dimColor>Nothing to rewind to yet.</Text>
        </Box>
      ) : messageToRestore ? (
        <RewindConfirmView
          candidate={messageToRestore}
          diffStats={diffStatsForRestore}
          fileHistory={fileHistory}
        />
      ) : (
        <RewindListView
          activeIndex={activeIndex}
          fileHistory={fileHistory}
          metadata={fileHistoryMetadata}
          options={options}
          visibleOptions={visibleOptions}
          visibleStart={visibleStart}
        />
      )}
      {isBusy ? (
        <Box marginTop={1}>
          <Text color={theme.text.secondary}>
            <CliSpinner type="dots" />{' '}
            {isRestoreSlow
              ? 'Still restoring… press Esc to dismiss; it will finish in the background.'
              : 'Restoring…'}
          </Text>
        </Box>
      ) : null}
      {error ? (
        <Box marginTop={1}>
          <Text color={theme.status.error}>{error}</Text>
        </Box>
      ) : null}
    </BaseTabDialog>
  );
}

// 【補足】一覧画面。表示窓（visibleOptions）だけを描画し、窓の上下に隠れている件数を ↑ / ↓ で示す。
// 各行の 2 行目には相対時刻と、そのメッセージ以降のファイル変更の要約を表示する。
function RewindListView({
  activeIndex,
  fileHistory,
  metadata,
  options,
  visibleOptions,
  visibleStart,
}: {
  activeIndex: number;
  fileHistory: FileHistoryManager | undefined;
  metadata: Record<string, RewindListDiffStats | undefined>;
  options: RewindOption[];
  visibleOptions: RewindOption[];
  visibleStart: number;
}): React.JSX.Element {
  const hiddenAboveCount = visibleStart;
  const hiddenBelowCount = Math.max(
    options.length - (visibleStart + visibleOptions.length),
    0,
  );

  return (
    <>
      <Box>
        <Text>Choose where to rewind.</Text>
      </Box>
      <Box>
        <Text color={theme.text.secondary} dimColor>
          Each entry shows changes made after that message.
        </Text>
      </Box>
      <Box flexDirection="column" marginTop={1}>
        {hiddenAboveCount > 0 ? (
          <Text dimColor>↑ {hiddenAboveCount} earlier messages</Text>
        ) : null}
        {visibleOptions.map((option, index) => {
          const absoluteIndex = visibleStart + index;
          const selected = absoluteIndex === activeIndex;
          const messageMetadata = option.candidate
            ? metadata[option.candidate.message.uuid]
            : undefined;
          return (
            <Box key={option.key} flexDirection="column" marginBottom={1}>
              <Text
                color={selected ? theme.ui.focus : undefined}
                italic={option.isCurrent}
              >
                {selected ? figures.pointer : ' '}{' '}
                {option.candidate
                  ? option.candidate.displayText
                  : '(current)'}
              </Text>
              {option.isCurrent ? null : (
                <Text
                  dimColor
                  color={selected ? undefined : theme.text.secondary}
                >
                  {'  '}
                  {option.candidate
                    ? formatListSecondaryText(
                        option.candidate,
                        messageMetadata,
                        fileHistory,
                      )
                    : null}
                </Text>
              )}
            </Box>
          );
        })}
        {hiddenBelowCount > 0 ? (
          <Text dimColor>↓ {hiddenBelowCount} later messages</Text>
        ) : null}
      </Box>
    </>
  );
}

// 【補足】確認画面。選んだメッセージ本文と、復元されるファイル変更の見込みを表示する。
// 手動編集やシェル経由の変更は履歴に残らないため戻せない場合がある、という注意も出す。
function RewindConfirmView({
  candidate,
  diffStats,
  fileHistory,
}: {
  candidate: RewindCandidate;
  diffStats: FileHistoryDiffStats | undefined;
  fileHistory: FileHistoryManager | undefined;
}): React.JSX.Element {
  return (
    <>
      <Box marginTop={1}>
        <Text>Confirm this rewind point:</Text>
      </Box>
      <Box
        flexDirection="column"
        marginTop={1}
        paddingLeft={1}
        borderStyle="single"
        borderTop={false}
        borderRight={false}
        borderBottom={false}
      >
        <Text>{candidate.displayText}</Text>
      </Box>
      <Box marginTop={1} flexDirection="column">
        <Text dimColor>
          {formatConfirmDiffStats(
            diffStats,
            candidate.message.uuid,
            fileHistory,
          )}
        </Text>
        <Text dimColor>Choose what to restore from this point.</Text>
        <Text dimColor>
          Files edited manually or via shell may not be restored by rewind.
        </Text>
      </Box>
    </>
  );
}

// 【補足】ツール実行結果（tool_result）を含む user メッセージかどうかを判定する型ガード。
// LLM の会話形式ではツールの結果は user ロールのメッセージとして返されるため、通常の入力と区別する必要がある。
// 戻り値型 `message is UserMessage` は TypeScript の型ガードで、true の場合に呼び出し側で型が絞り込まれる。
function isToolResultUserMessage(message: Message): message is UserMessage {
  if (message.type !== 'user' || !Array.isArray(message.message.content)) {
    return false;
  }
  return message.message.content.some((block) => block.type === 'tool_result');
}

// 【補足】ツール結果がファイル差分（FileDiff、編集ツールの結果）なら、変更ファイルと追加・削除行数に変換する。
// 行数はモデルによる変更とユーザーによる変更（確認時の修正）を合算する。差分でなければ undefined。
function toRewindListDiffStats(
  result: unknown,
): RewindListDiffStats | undefined {
  if (!isFileDiff(result)) {
    return undefined;
  }

  return {
    filesChanged: [result.filePath],
    insertions:
      (result.diffStat?.model_added_lines ?? 0) +
      (result.diffStat?.user_added_lines ?? 0),
    deletions:
      (result.diffStat?.model_removed_lines ?? 0) +
      (result.diffStat?.user_removed_lines ?? 0),
  };
}

// 【補足】複数のツール結果の差分集計を 1 つにまとめる（ファイルは重複排除、行数は合計）。
function mergeRewindListDiffStats(
  stats: RewindListDiffStats[],
): RewindListDiffStats | undefined {
  if (stats.length === 0) {
    return undefined;
  }

  const filesChanged: string[] = [];
  let insertions = 0;
  let deletions = 0;

  for (const stat of stats) {
    for (const filePath of stat.filesChanged) {
      if (!filesChanged.includes(filePath)) {
        filesChanged.push(filePath);
      }
    }
    insertions += stat.insertions;
    deletions += stat.deletions;
  }

  return {
    filesChanged,
    insertions,
    deletions,
  };
}

// 【補足】候補メッセージごとに「そのメッセージから次の候補メッセージまでの間」に行われたファイル変更を集計する。
// 手順:
// 1. 全メッセージ中での現在の候補の位置（startIndex）と、次の候補の位置（endIndex、無ければ末尾）を探す。
// 2. その範囲にあるツール結果メッセージから差分を取り出す。
// 3. 合算してメッセージ uuid をキーに格納する。見つからない候補は undefined。
// 例: [ユーザーA, ツール結果(a.ts 編集), ユーザーB] なら A の行に「a.ts · +3 -1」が表示される。
function computeMetadataForMessages(
  allMessages: Message[],
  messages: RewindCandidate[],
): Record<string, RewindListDiffStats | undefined> {
  const metadata: Record<string, RewindListDiffStats | undefined> = {};

  for (let i = 0; i < messages.length; i += 1) {
    const currentMessage = messages[i].message;
    const nextMessage = messages[i + 1]?.message;
    const startIndex = allMessages.findIndex(
      (candidate) => candidate.uuid === currentMessage.uuid,
    );

    if (startIndex === -1) {
      metadata[currentMessage.uuid] = undefined;
      continue;
    }

    let endIndex = nextMessage
      ? allMessages.findIndex(
          (candidate) => candidate.uuid === nextMessage.uuid,
        )
      : allMessages.length;
    if (endIndex === -1) {
      endIndex = allMessages.length;
    }

    const stats: RewindListDiffStats[] = [];
    for (
      let messageIndex = startIndex + 1;
      messageIndex < endIndex;
      messageIndex += 1
    ) {
      const message = allMessages[messageIndex];
      if (!message || !isToolResultUserMessage(message)) {
        continue;
      }

      const diffStats = toRewindListDiffStats(message.toolUseResult);
      if (diffStats) {
        stats.push(diffStats);
      }
    }

    metadata[currentMessage.uuid] = mergeRewindListDiffStats(stats);
  }

  return metadata;
}

// 【補足】一覧の 2 行目に出す変更の要約文。ファイル履歴が無効なら「会話のみ」と表示する。
function formatListMetadata(
  stats: RewindListDiffStats | undefined,
  fileHistory: FileHistoryManager | undefined,
): string {
  if (!fileHistory) {
    return 'Conversation only';
  }
  if (stats === undefined) {
    return 'No file changes in that step';
  }
  if (stats.filesChanged.length === 0) {
    return 'No file changes in that step';
  }

  const fileLabel =
    stats.filesChanged.length === 1
      ? path.basename(stats.filesChanged[0] ?? '')
      : `${stats.filesChanged.length} files changed`;

  return `${fileLabel} · +${stats.insertions} -${stats.deletions}`;
}

function formatListSecondaryText(
  candidate: RewindCandidate,
  stats: RewindListDiffStats | undefined,
  fileHistory: FileHistoryManager | undefined,
): string {
  return `${formatRelativeTime(
    candidate.message.timestamp,
    'short',
  )} · ${formatListMetadata(stats, fileHistory)}`;
}

// 【補足】確認画面の説明文を状況別に組み立てる:
// ファイル復元不可 → 会話のみ / 差分取得中 → 確認中 / バックアップ欠損あり → スキップされるファイルを列挙 /
// 変更なし → 会話のみ復元 / それ以外 → 復元されるファイルと行数。
function formatConfirmDiffStats(
  stats: FileHistoryDiffStats | undefined,
  messageId: string | undefined,
  fileHistory: FileHistoryManager | undefined,
): string {
  if (!messageId || !fileHistory?.canRewind(messageId)) {
    return 'Conversation will be restored. Files will stay as they are now.';
  }
  if (!stats) {
    return 'Checking what file changes would be restored...';
  }
  if (stats.failedFiles?.length) {
    return `${stats.filesChanged.length} file(s) can be restored; ${stats.failedFiles.length} file(s) have no usable backup and will be skipped: ${stats.failedFiles.map((file) => path.basename(file.path)).join(', ')}.`;
  }
  if (stats.filesChanged.length === 0) {
    return 'Conversation will be restored. No file changes would be restored.';
  }
  return `If you rewind now, ${formatConfirmFileLabel(stats.filesChanged)} would be restored (+${stats.insertions} -${stats.deletions}).`;
}

// 【補足】ファイル名の列挙を短くまとめる（1 件=名前、2 件=「A and B」、3 件以上=「A and N other files」）。
function formatConfirmFileLabel(filesChanged: string[]): string {
  if (filesChanged.length === 0) {
    return 'no files';
  }
  if (filesChanged.length === 1) {
    return path.basename(filesChanged[0] ?? '');
  }
  if (filesChanged.length === 2) {
    return `${path.basename(filesChanged[0] ?? '')} and ${path.basename(filesChanged[1] ?? '')}`;
  }
  return `${path.basename(filesChanged[0] ?? '')} and ${filesChanged.length - 1} other files`;
}
