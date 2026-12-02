import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  DaemonRewindSnapshotInfo,
  DaemonTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import { findDaemonRewindUserBlock } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { useListboxKeyboard } from '../../hooks/useListboxKeyboard';
import { dp } from './dialogStyles';
import styles from './RewindDialog.module.css';

// 【補足】このファイルの役割: /rewind 相当の「巻き戻し」ダイアログの中身。
// デーモンが保持する巻き戻しスナップショット（各ユーザーターンの時点のチェックポイント）を一覧表示し、
// 選んだターンまで会話を巻き戻す。App.tsx で DialogShell の子として描画され、
// loadSnapshots には sessionActions.getRewindSnapshots()、rewind には rewindConversationOnly()
// （sessionActions.rewindSession(promptId, { rewindFiles: false })。会話のみ巻き戻し、ファイルは戻さない）
// が渡される。各行のプレビュー文は、トランスクリプト（blocks）から SDK の findDaemonRewindUserBlock()
// で対応するユーザー発言を探して得る（packages/sdk-typescript/src/daemon/ui/transcript.ts）。
// 【補足】操作は 2 段階: 行を Enter/クリックで「対象として確定」し、危険ボタンで実際に巻き戻す。

const LIST_ID = 'rewind-snapshot-list';
const optionId = (index: number) => `${LIST_ID}-opt-${index}`;

// 【補足】props: blocks = 現在のトランスクリプト（プレビュー文の取得元）、loadSnapshots = スナップショット
// 一覧を非同期取得する関数、rewind = 指定 promptId まで巻き戻す関数（Promise を返す）、
// onError = アプリ全体のエラー通知（トースト）、onClose = ダイアログを閉じる。
interface RewindDialogProps {
  blocks: readonly DaemonTranscriptBlock[];
  loadSnapshots: () => Promise<{ snapshots: DaemonRewindSnapshotInfo[] }>;
  rewind: (promptId: string) => Promise<void>;
  onError: (error: unknown) => void;
  onClose: () => void;
}

// 【補足】スナップショットの時刻（ISO 文字列など）をロケール形式で表示する。解析できない（Invalid Date）
// 場合は getTime() が NaN になるので、元の文字列をそのまま返す。
function formatSnapshotTime(timestamp: string): string {
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return timestamp;
  return date.toLocaleString();
}

export function RewindDialog({
  blocks,
  loadSnapshots,
  rewind,
  onError,
  onClose,
}: RewindDialogProps) {
  const { t } = useI18n();
  const [snapshots, setSnapshots] = useState<DaemonRewindSnapshotInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [rewindingPromptId, setRewindingPromptId] = useState<string | null>(
    null,
  );
  // `cursorIdx` is the roving keyboard/hover highlight; `selectedPromptId` is
  // the confirmed target the danger button acts on. They are separate so moving
  // the highlight with the arrow keys does not change what will be rewound until
  // the user commits with Enter or a click.
  // `cursorIdx` はキーボード/ホバーで動くローヴィングハイライト、`selectedPromptId` は危険ボタンが作用する
  // 確定済みの対象。両者を分けているのは、矢印キーでハイライトを動かしただけでは、ユーザーが Enter か
  // クリックで確定するまで巻き戻し対象が変わらないようにするため。
  const [cursorIdx, setCursorIdx] = useState(0);
  const [selectedPromptId, setSelectedPromptId] = useState<string | null>(null);
  // Inline failure text. The app-level onError toast deduplicates repeats, so
  // a second identical failure would otherwise be invisible in this dialog.
  // ダイアログ内に表示する失敗メッセージ。アプリ全体の onError トーストは同じ内容の重複を抑止するため、
  // これが無いと同一の失敗が 2 回目に起きたときダイアログ上で何も見えなくなってしまう。
  const [message, setMessage] = useState<string | null>(null);

  // 【補足】マウント時（および loadSnapshots/onError が変わったとき）にスナップショットを取得する。
  // alive フラグは、取得完了前にアンマウント/再実行された場合に古い結果で state を更新しないための
  // ガード（useEffect のクリーンアップ関数で false にする。AbortController を使わない簡易的な打ち切り方法）。
  useEffect(() => {
    let alive = true;
    setLoading(true);
    loadSnapshots()
      .then((result) => {
        if (alive) setSnapshots(result.snapshots);
      })
      .catch((error: unknown) => {
        if (alive) onError(error);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [loadSnapshots, onError]);

  const items = useMemo(() => {
    // Count identities once so duplicate detection is a lookup instead of a
    // nested filter.
    // 識別子（daemonPromptId）の出現数を先に 1 回だけ数えておき、重複判定を入れ子の filter ではなく
    // Map の参照で済ませる。
    const identityCounts = new Map<string, number>();
    for (const snapshot of snapshots) {
      const identity = snapshot.daemonPromptId;
      if (identity !== undefined) {
        identityCounts.set(identity, (identityCounts.get(identity) ?? 0) + 1);
      }
    }
    return snapshots
      .map((snapshot) => {
        const identity = snapshot.daemonPromptId;
        // A duplicated identity cannot be resolved to one turn, so both rows
        // refuse rather than pointing at the same checkpoint twice.
        // 重複した識別子は 1 つのターンに解決できないので、同じチェックポイントを 2 回指すのではなく、
        // 該当する行をどちらも選択不可にする。
        const usable =
          identity !== undefined && identityCounts.get(identity) === 1;
        const block = usable
          ? findDaemonRewindUserBlock(blocks, identity)
          : undefined;
        return {
          snapshot,
          promptText: block?.text.trim() ?? '',
          // The rewind itself carries only the prompt identity, so a turn
          // outside the loaded transcript window stays targetable: the block
          // lookup above supplies the preview text, not the permission. Only a
          // snapshot with no usable identity is unavailable, and it says why.
          // 巻き戻し操作自体はプロンプトの識別子だけを送るので、読み込み済みトランスクリプトの範囲外の
          // ターンでも対象にできる: 上のブロック検索はプレビュー文を供給するだけで、可否を決めるものではない。
          // 使える識別子を持たないスナップショットだけが選択不可となり、その理由を表示する。
          available: usable,
        };
      })
      .sort((a, b) => a.snapshot.turnIndex - b.snapshot.turnIndex);
  }, [blocks, snapshots]);

  // Keep the cursor in range as snapshots load / change.
  // スナップショットの読み込み・変化に合わせてカーソルを範囲内に保つ。
  useEffect(() => {
    if (cursorIdx >= items.length && items.length > 0) {
      setCursorIdx(items.length - 1);
    }
  }, [items.length, cursorIdx]);

  const listRef = useRef<HTMLDivElement>(null);
  const isRewinding = rewindingPromptId !== null;

  // 【補足】危険ボタンでの巻き戻し実行。対象が無い、または実行中なら何もしない。成功したらダイアログを
  // 閉じ、失敗したら onError（トースト）とダイアログ内メッセージの両方で知らせ、再試行できるよう
  // rewindingPromptId を戻す。
  const handleRewind = (promptId: string | null) => {
    if (!promptId || rewindingPromptId) return;
    setRewindingPromptId(promptId);
    setMessage(null);
    rewind(promptId)
      .then(() => {
        onClose();
      })
      .catch((error: unknown) => {
        onError(error);
        setMessage(
          t('rewind.failed', {
            reason: error instanceof Error ? error.message : String(error),
          }),
        );
        setRewindingPromptId(null);
      });
  };

  // Arrows move the cursor (highlight) only; Enter/click commits the cursor row
  // as the confirmed target. The irreversible rewind stays behind the danger
  // button, consistent with the other destructive dialogs (delete / release).
  // 矢印キーはカーソル（ハイライト）だけを動かし、Enter/クリックでカーソル行を確定対象にする。
  // 元に戻せない巻き戻しは、他の破壊的ダイアログ（削除/解放）と同様に危険ボタンの後ろに置く。
  // 【補足】enabled: !isRewinding により、巻き戻し実行中はキーボード操作を無効化する。
  const commitRow = (index: number) => {
    const item = items[index];
    if (item?.available) {
      setCursorIdx(index);
      setSelectedPromptId(item.snapshot.promptId);
    }
  };
  const { keyboardMode } = useListboxKeyboard({
    itemCount: items.length,
    activeIndex: cursorIdx,
    onActiveIndexChange: setCursorIdx,
    onConfirm: commitRow,
    enabled: !isRewinding,
  });

  // 【補足】カーソル行が見えるようスクロールする。
  useEffect(() => {
    const el = listRef.current?.children[cursorIdx] as HTMLElement | undefined;
    el?.scrollIntoView({ block: 'nearest' });
  }, [cursorIdx]);

  // Snapshots load asynchronously: while loading, nothing in this dialog is
  // focusable, so DialogShell parks focus on the dialog panel. Once the listbox
  // mounts, pull focus into it — but only if focus is still parked on the panel
  // — so screen readers announce the active option via aria-activedescendant
  // instead of staying silent until the user tabs into the list.
  // スナップショットは非同期で読み込まれる: 読み込み中はこのダイアログ内にフォーカス可能な要素がないので、
  // DialogShell はダイアログパネル自体にフォーカスを置く。listbox がマウントされたら、フォーカスがまだ
  // パネルに置かれている場合に限り listbox へ移す。こうするとスクリーンリーダーが
  // aria-activedescendant 経由でアクティブな選択肢を読み上げ、ユーザーが Tab で一覧に入るまで
  // 黙ったままになることを防げる。
  useEffect(() => {
    if (loading || items.length === 0) return;
    const active = document.activeElement;
    if (active?.getAttribute('role') === 'dialog') {
      listRef.current?.focus();
    }
  }, [loading, items.length]);

  // 【補足】読み込み中・スナップショットなしの場合は、一覧の代わりにメッセージだけを返す（早期 return）。
  if (loading) {
    return <div className={dp('picker-empty')}>{t('rewind.loading')}</div>;
  }

  if (items.length === 0) {
    return <div className={dp('picker-empty')}>{t('rewind.empty')}</div>;
  }

  // 【補足】描画内容: スナップショット一覧（turnIndex は 0 始まりなので表示は +1）、フッターにエラー
  // メッセージ・キャンセル・巻き戻しボタン。巻き戻しボタンは確定済みの行が選択可能なときだけ有効。
  return (
    <div className={styles.root}>
      <div
        className={`${styles.list} ${keyboardMode ? styles.keyboardOnly : ''}`}
        ref={listRef}
        role="listbox"
        aria-label={t('rewind.title')}
        tabIndex={0}
        aria-activedescendant={
          items.length > 0 ? optionId(cursorIdx) : undefined
        }
      >
        {items.map(({ snapshot, promptText, available }, index) => {
          const isCursor = index === cursorIdx;
          const isSelected = selectedPromptId === snapshot.promptId;
          // 【補足】行のラベル: プレビュー文 → （識別子はあるが文が見つからない場合）promptId 末尾 8 文字を
          // 使った代替表示 → 識別子が無い場合は「識別子が利用できない」旨、の優先順。
          const label =
            promptText ||
            (snapshot.daemonPromptId
              ? t('rewind.promptFallback', {
                  id: snapshot.promptId.slice(-8),
                })
              : t('rewind.identityUnavailable'));
          return (
            <div
              key={snapshot.promptId}
              id={optionId(index)}
              role="option"
              aria-selected={isSelected}
              aria-disabled={isRewinding || !available || undefined}
              className={`${styles.item} ${isCursor ? styles.itemCursor : ''} ${
                isSelected ? styles.itemSelected : ''
              } ${isRewinding || !available ? styles.itemDisabled : ''}`}
              onClick={() => {
                if (!isRewinding) commitRow(index);
              }}
              onMouseMove={() => setCursorIdx(index)}
            >
              <div className={styles.prompt} title={label}>
                <span className={styles.turn}>#{snapshot.turnIndex + 1}</span>{' '}
                {label}
              </div>
              <div className={styles.time}>
                {formatSnapshotTime(snapshot.timestamp)}
              </div>
            </div>
          );
        })}
      </div>
      <div className={styles.footer}>
        {message && (
          <span className={styles.footerMessage} role="alert">
            {message}
          </span>
        )}
        <button
          type="button"
          className={dp('dialog-inline-button')}
          onClick={onClose}
          disabled={rewindingPromptId !== null}
        >
          {t('common.cancel')}
        </button>
        <button
          type="button"
          className={`${dp('dialog-danger-button')} ${styles.dangerButton}`}
          onClick={() => handleRewind(selectedPromptId)}
          disabled={
            !items.some(
              (item) =>
                item.snapshot.promptId === selectedPromptId && item.available,
            ) || rewindingPromptId !== null
          }
        >
          {rewindingPromptId ? t('rewind.rewinding') : t('rewind.confirm')}
        </button>
      </div>
    </div>
  );
}
