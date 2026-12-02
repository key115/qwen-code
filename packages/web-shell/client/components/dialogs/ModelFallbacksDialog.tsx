import { useMemo, useState } from 'react';
import { useI18n } from '../../i18n';
import styles from './ModelFallbacksDialog.module.css';

// 【補足】このファイルの役割: フォールバックモデル（主モデルが失敗・利用不可のときに順に試す代替モデル）を
// 優先順位付きで最大 max 個まで選ぶダイアログの中身。
// App.tsx で DialogShell の子として描画され（max={3}）、確定すると App.tsx の handleFallbacksConfirm() が
// 選択された baseId をカンマ区切りにして設定 `modelFallbacks` へ保存する（再起動が必要な設定）。
// 選んだ順番がそのまま優先順位になり、各行のバッジに 1, 2, 3… と表示される。

export interface FallbackModelOption {
  /** Base model id persisted in the modelFallbacks setting. （modelFallbacks 設定に保存されるベースモデル ID。） */
  baseId: string;
  label: string;
}

export interface ModelFallbacksDialogProps {
  models: FallbackModelOption[];
  /** Currently configured fallback base ids, in priority order. （現在設定済みのフォールバックのベース ID。優先順位順。） */
  current: string[];
  max: number;
  onConfirm: (baseIds: string[]) => void;
  onClose: () => void;
}

export function ModelFallbacksDialog({
  models,
  current,
  max,
  onConfirm,
  onClose,
}: ModelFallbacksDialogProps) {
  const { t } = useI18n();
  // Normalize the persisted value on open — trim, drop blanks/dupes, and apply
  // max — so a hand-edited or oversized setting doesn't open as N/max and get
  // written back verbatim.
  // 開いた時点で保存値を正規化する（トリム、空/重複の除去、max の適用）。手で編集された設定や
  // 上限を超えた設定が「N/max」の状態で開き、そのまま書き戻されてしまうのを防ぐ。
  // 【補足】useState に関数を渡すと（遅延初期化）、初回描画時に 1 度だけ実行される。
  const [selected, setSelected] = useState<string[]>(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of current) {
      const id = raw.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
      if (out.length >= max) break;
    }
    return out;
  });

  // Show the available models plus any already-configured fallback whose model
  // is no longer available, so the user can still see and remove it.
  // 利用可能なモデルに加え、設定済みだがモデルがもう利用できないフォールバックも表示する。
  // そうすればユーザーはそれを確認し、外すことができる。
  const rows = useMemo(() => {
    const known = new Set(models.map((m) => m.baseId));
    const extra = selected
      .filter((id) => !known.has(id))
      .map((id) => ({ baseId: id, label: id }));
    return [...models, ...extra];
  }, [models, selected]);

  // 【補足】行クリック時の選択切り替え。選択済みなら外し、未選択なら上限未満のときだけ末尾に追加する
  // （末尾追加なので、クリック順が優先順位になる）。上限到達時は何もしない。
  const toggle = (baseId: string) => {
    setSelected((prev) => {
      if (prev.includes(baseId)) return prev.filter((x) => x !== baseId);
      if (prev.length >= max) return prev;
      return [...prev, baseId];
    });
  };

  return (
    // No data-keyboard-scope here: the wrapping DialogShell already provides the
    // keyboard scope + role="dialog". A second scope on this inner div becomes
    // the last [data-keyboard-scope] match in DialogShell's close cleanup, whose
    // role="dialog" lookup then fails (it's the parent <section>), dropping focus
    // when this dialog closes while another DialogShell is stacked.
    // ここには data-keyboard-scope を付けない: 外側の DialogShell がすでにキーボードスコープと
    // role="dialog" を提供している。内側の div に 2 つ目のスコープを付けると、DialogShell の閉じる際の
    // 後処理で最後に一致する [data-keyboard-scope] がこの div になり、その role="dialog" 検索が失敗する
    // （role を持つのは親の <section>）。その結果、別の DialogShell が重なっている状態でこのダイアログを
    // 閉じるとフォーカスが失われてしまう。
    <div className={styles.body}>
      <div className={styles.hint}>
        {t('settings.models.fallbacks.hint', { max })}
      </div>
      <div
        className={styles.list}
        role="group"
        aria-label={t('settings.models.fallbacks.title')}
      >
        {rows.length === 0 && (
          <div className={styles.empty}>
            {t('settings.models.fallbacks.empty')}
          </div>
        )}
        {rows.map((model) => {
          // 【補足】order は選択配列内の位置（-1 = 未選択）。atLimit は「上限に達していて、かつこの行は
          // 未選択」= これ以上追加できない行を表す。
          const order = selected.indexOf(model.baseId);
          const isSelected = order >= 0;
          const atLimit = selected.length >= max && !isSelected;
          return (
            <button
              key={model.baseId}
              type="button"
              aria-pressed={isSelected}
              className={`${styles.row} ${isSelected ? styles.rowSelected : ''}`}
              // aria-disabled (not the native `disabled`) so the button still
              // receives hover/focus and can surface the "limit reached" title —
              // disabled buttons fire no events, so the tooltip never shows. The
              // toggle() handler already no-ops when at the max.
              // ネイティブの `disabled` ではなく aria-disabled を使う。こうするとボタンはホバー/フォーカスを
              // 受け取れるので「上限に達しました」の title を表示できる（disabled のボタンはイベントを
              // 発火しないのでツールチップが出ない）。上限時は toggle() 側がすでに何もしない。
              aria-disabled={atLimit || undefined}
              title={
                atLimit
                  ? t('settings.models.fallbacks.limitReached', { max })
                  : undefined
              }
              onClick={() => toggle(model.baseId)}
            >
              <span className={styles.badge}>
                {isSelected ? order + 1 : ''}
              </span>
              <span className={styles.label}>{model.label}</span>
            </button>
          );
        })}
      </div>
      <div className={styles.footer}>
        <span className={styles.count}>
          {selected.length}/{max}
        </span>
        <div className={styles.actions}>
          <button type="button" className={styles.cancel} onClick={onClose}>
            {t('settings.models.cancel')}
          </button>
          <button
            type="button"
            className={styles.confirm}
            onClick={() => onConfirm(selected)}
          >
            {t('settings.models.fallbacks.confirm')}
          </button>
        </div>
      </div>
    </div>
  );
}
