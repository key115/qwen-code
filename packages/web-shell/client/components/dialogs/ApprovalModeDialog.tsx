// 【補足】このファイルの役割: 承認モード（approval mode: ツール実行前にユーザー確認を求めるかどうかの方針。
// 例: default / auto-edit / yolo）を選ぶリスト形式のダイアログ。App.tsx が showApprovalModeDialog のときに描画し、
// onSelect で選ばれたモード ID を受け取ってセッションへ反映する。
// キーボード操作（上下キー・Enter）は hooks/useListboxKeyboard.ts に任せ、
// ここでは「どの行をハイライトするか」の状態管理と描画を担当する。
// 'plan' モードは選択肢に含めない（utils/planMode.ts の EXECUTION_APPROVAL_MODES が除外済み）。
import { useEffect, useRef, useState } from 'react';
import {
  EXECUTION_APPROVAL_MODES,
  type WebShellApprovalMode,
} from '../../utils/planMode';
import { useI18n } from '../../i18n';
import { useListboxKeyboard } from '../../hooks/useListboxKeyboard';
import { dp } from './dialogStyles';
import { ModeIcon } from '../ModeIcon';
import styles from './ApprovalModeDialog.module.css';

// 【補足】availableModes を省略すると全実行モード（EXECUTION_APPROVAL_MODES）を表示する。
// 【注意: 実装との差異】sessionWorkflowEnabled はプロップ型に宣言されているが、下の関数では分割代入されず未使用。
interface ApprovalModeDialogProps {
  currentMode: string;
  availableModes?: readonly WebShellApprovalMode[];
  sessionWorkflowEnabled?: boolean;
  onSelect: (modeId: string) => void;
}

interface ModeItem {
  id: string;
  name: string;
  description: string;
}

export function ApprovalModeDialog({
  currentMode,
  availableModes = EXECUTION_APPROVAL_MODES,
  onSelect,
}: ApprovalModeDialogProps) {
  const { t } = useI18n();
  const listRef = useRef<HTMLDivElement>(null);
  const approvalModes: ModeItem[] = availableModes.map((id) => ({
    id,
    name: t(`mode.listLabel.${id}`),
    description: t(`mode.desc.${id}`),
  }));

  // 【補足】ハイライト（キーボード/マウスで指している行）の初期位置は現在のモード。見つからなければ先頭行。
  // 「ハイライト」と「現在のモード（aria-selected）」は別物として扱っている点に注意。
  const currentIdx = approvalModes.findIndex((m) => m.id === currentMode);
  const [activeIndex, setActiveIndex] = useState(
    currentIdx >= 0 ? currentIdx : 0,
  );

  // Follow the current mode until the user first navigates: it can change
  // while the dialog is open (e.g. another client sharing the session flips
  // approval mode). Once the user has moved the highlight, don't steal it.
  //
  // 日本語
  // ユーザーが初めて操作するまではハイライトを現在のモードに追従させる。ダイアログ表示中に
  // 現在のモードが変わることがあるため（例: 同じセッションを共有する別クライアントが承認モードを切り替える）。
  // ユーザーが一度ハイライトを動かしたら、それを奪わない。
  // 【補足】useRef は再レンダーを起こさない可変の入れ物。「ユーザーが操作したか」というフラグを
  // 描画に影響させずに保持するために使っている。
  const userNavigatedRef = useRef(false);
  useEffect(() => {
    if (userNavigatedRef.current || currentIdx < 0) return;
    setActiveIndex(currentIdx);
  }, [currentIdx]);

  const moveHighlight = (index: number) => {
    userNavigatedRef.current = true;
    setActiveIndex(index);
  };

  // 【補足】リストが短くなった直後でも範囲外を指さないよう、0〜(件数-1) に丸めたインデックスを描画に使う。
  const highlightedIndex = Math.min(
    activeIndex,
    Math.max(0, approvalModes.length - 1),
  );

  // Re-anchor the highlight by row identity, not position: a same-length
  // swap otherwise leaves the index pointing at a row the user never
  // highlighted, and Enter would commit that row. A highlighted row that
  // still exists keeps the highlight (following it if it moved); one that
  // disappeared re-derives from the current mode. Keyed on the ids alone so
  // a current-mode change does not steal a highlight the user moved.
  //
  // 日本語
  // ハイライトは位置ではなく行の同一性（ID）で付け直す。同じ件数のまま並びが入れ替わると、
  // インデックスはユーザーがハイライトしていない行を指したままになり、Enter でその行が確定されてしまう。
  // ハイライト中の行がまだ存在すればハイライトを維持し（移動していれば追従する）、
  // 消えていれば現在のモードから再計算する。ID の並びだけをキーにしているので、
  // 現在のモードが変わってもユーザーが動かしたハイライトは奪われない。
  // 【補足】approvalModesKey は ID を改行で連結した文字列。配列は毎レンダー新しい参照になるため、
  // 内容が変わったときだけ effect を走らせる目的で文字列化している。
  // approvalModesRef は最新のリストを effect 内から参照するための入れ物（毎レンダー後に更新）。
  const approvalModesKey = approvalModes.map((mode) => mode.id).join('\n');
  const approvalModesRef = useRef(approvalModes);
  const highlightedIdsRef = useRef(approvalModes.map((mode) => mode.id));
  useEffect(() => {
    approvalModesRef.current = approvalModes;
  });
  useEffect(() => {
    const previousIds = highlightedIdsRef.current;
    highlightedIdsRef.current = approvalModes.map((mode) => mode.id);
    setActiveIndex((prev) => {
      // The follow-current effect may have queued its own update in this
      // commit, leaving prev in new-list coordinates; until the user has
      // navigated, the current mode is the anchor and needs no lookup.
      //
      // 日本語
      // 「現在のモードに追従する」effect が同じコミット内で自身の更新をキューに積んでいる可能性があり、
      // その場合 prev はすでに新しいリスト上の座標になっている。ユーザーが操作するまでは
      // 現在のモードが基準なので、ID の照合は不要。
      if (!userNavigatedRef.current) return currentIdx >= 0 ? currentIdx : 0;
      const highlightedId = previousIds[prev];
      if (highlightedId === undefined) return 0;
      const index = approvalModesRef.current.findIndex(
        (mode) => mode.id === highlightedId,
      );
      if (index >= 0) return index;
      return currentIdx >= 0 ? currentIdx : 0;
    });
    // currentIdx is read fresh inside the update; keying on it would fire on
    // every mode change and steal a user-moved highlight.
    // （訳）currentIdx は更新関数の中で最新値を読む。依存配列に入れると
    // モードが変わるたびに発火し、ユーザーが動かしたハイライトを奪ってしまう。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [approvalModesKey]);

  // 【補足】Enter またはクリックで確定し、そのモード ID を親（App.tsx）へ通知する。
  const confirm = (index: number) => {
    const mode = approvalModes[index];
    if (mode) onSelect(mode.id);
  };

  const { keyboardMode } = useListboxKeyboard({
    itemCount: approvalModes.length,
    activeIndex: highlightedIndex,
    onActiveIndexChange: moveHighlight,
    onConfirm: confirm,
  });

  // 【補足】ハイライト行が見えるようにスクロールする（'nearest' なので既に見えていれば動かない）。
  useEffect(() => {
    const el = listRef.current?.children[highlightedIndex] as
      | HTMLElement
      | undefined;
    el?.scrollIntoView({ block: 'nearest' });
  }, [highlightedIndex]);

  return (
    <div
      className={`${styles.list} ${keyboardMode ? styles.keyboardOnly : ''}`}
      ref={listRef}
      role="listbox"
      tabIndex={0}
      aria-activedescendant={
        approvalModes.length > 0 ? `mode-opt-${highlightedIndex}` : undefined
      }
      aria-label={t('mode.select')}
      data-web-shell-approval-mode-dialog
    >
      {approvalModes.map((mode, index) => {
        const selected = index === highlightedIndex;
        const isCurrent = mode.id === currentMode;
        return (
          <div
            key={mode.id}
            id={`mode-opt-${index}`}
            role="option"
            // aria-selected marks the actual current mode; the roving keyboard
            // highlight is conveyed by aria-activedescendant + `.selected`.
            // （訳）aria-selected は実際の現在モードを示す。キーボードで動くハイライトは
            // aria-activedescendant と `.selected` クラスで伝える。
            aria-selected={isCurrent}
            className={`${styles.row} ${selected ? styles.selected : ''} ${
              isCurrent ? dp('dialog-current') : ''
            }`}
            data-web-shell-approval-mode-option
            data-mode-id={mode.id}
            onClick={() => confirm(index)}
            onMouseMove={() => moveHighlight(index)}
          >
            <span className={styles.modeIcon}>
              <ModeIcon mode={mode.id} />
            </span>
            <span className={styles.modeText}>
              <span className={styles.modeName}>{mode.name}</span>
              <span className={styles.modeDesc}>{mode.description}</span>
            </span>
          </div>
        );
      })}
    </div>
  );
}
