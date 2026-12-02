import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { dp } from './dialogStyles';
import {
  useTools,
  type DaemonWorkspaceToolStatus,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { useListboxKeyboard } from '../../hooks/useListboxKeyboard';

// 【補足】このファイルの役割: ワークスペースで利用可能なツール（Tool Calling で LLM が呼べるツール）
// の一覧と有効/無効状態を表示する、閲覧専用のリスト型ダイアログの中身。
// 呼び出し元は packages/web-shell/client/App.tsx。`/tools desc`（または `/tools descriptions`）
// コマンドで showToolsDialog が true になり、DialogShell の中に配置される。
// データは daemon-react-sdk の useTools（実体は daemon/ の useDaemonTools）でデーモンから取得する。
// 行を選択（クリック/Enter）すると、説明文があるツールだけ詳細をアコーディオン式に展開する。

// 【補足】表示名（displayName）が空ならツールの内部名（name）を使う。

function toolLabel(tool: DaemonWorkspaceToolStatus): string {
  return tool.displayName || tool.name;
}

// 【補足】listbox 要素の id と、各 option の id を生成する関数。aria-activedescendant で
// ハイライト中の行を支援技術に伝えるために、行ごとに安定した id が必要になる。
const LIST_ID = 'tools-list';
const optionId = (index: number) => `${LIST_ID}-opt-${index}`;

export function ToolsDialog() {
  const { t } = useI18n();
  // 【補足】autoLoad: true でマウント時に自動でツール状態を取得する。
  // status はワークスペース全体のツール状態（エラー一覧を含む）、tools はツール配列、
  // loading は取得中フラグ、error は取得自体の失敗。
  const { status, tools, loading, error } = useTools({
    autoLoad: true,
  });
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [message, setMessage] = useState<string | null>(null);
  // 【補足】展開中のツール名の集合。ReadonlySet で不変として扱い、更新時は新しい Set を作る
  // （React は参照が変わったときに再描画するため、既存 Set の破壊的変更では再描画されない）。
  const [expandedTools, setExpandedTools] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const listRef = useRef<HTMLDivElement>(null);

  // 【補足】表示メッセージの優先順位: 取得自体のエラー > status 内の最初のエラー >（正常なら）消去。
  // status も error も無い（まだ未取得）間は何もしない。
  useEffect(() => {
    if (error) setMessage(error.message);
    else if (status?.errors?.[0]?.error) setMessage(status.errors[0].error);
    else if (status) setMessage(null);
  }, [status, error]);

  // 【補足】詳細の開閉。同時に展開できるのは 1 件だけで、同じツールなら閉じ、別のツールなら
  // それだけを開く。useCallback で関数の参照を固定し、不要な再生成を避ける。
  const toggleDetails = useCallback((tool: DaemonWorkspaceToolStatus) => {
    setExpandedTools((current) => {
      return current.has(tool.name) ? new Set() : new Set([tool.name]);
    });
  }, []);

  // 【補足】ツール一覧が再取得などで短くなった場合に、ハイライト位置を範囲内へ戻す。
  useEffect(() => {
    if (selectedIdx >= tools.length && tools.length > 0) {
      setSelectedIdx(tools.length - 1);
    }
  }, [selectedIdx, tools.length]);

  // 【補足】ハイライト中の行が見えるようにリスト内をスクロールする。
  useEffect(() => {
    const el = listRef.current?.children[selectedIdx] as
      | HTMLElement
      | undefined;
    el?.scrollIntoView({ block: 'nearest' });
  }, [selectedIdx]);

  // 【補足】矢印キーでハイライト移動、Enter/Space で説明文のあるツールの詳細を開閉する。
  const { keyboardMode } = useListboxKeyboard({
    itemCount: tools.length,
    activeIndex: selectedIdx,
    onActiveIndexChange: setSelectedIdx,
    onConfirm: (index) => {
      const tool = tools[index];
      if (tool?.description) toggleDetails(tool);
    },
  });

  // 【補足】「有効 N / 全 M 件」のような概要文。status 取得前は空文字にして非表示にする。
  const summary = useMemo(() => {
    if (!status) return '';
    const enabled = tools.filter((tool) => tool.enabled).length;
    return t('tools.summary', { enabled, total: tools.length });
  }, [status, tools, t]);

  return (
    <div className={dp('picker', 'picker-in-shell')}>
      {summary && (
        <div className={dp('picker-search')}>
          <span className={dp('picker-search-hint')}>{summary}</span>
        </div>
      )}
      {(message || loading) && (
        <div className={dp('picker-search')}>
          <span className={dp('picker-search-hint')}>
            {message || t('tools.loading')}
          </span>
        </div>
      )}

      <div className={dp('picker-sep')} />

      <div
        id={LIST_ID}
        role="listbox"
        aria-label={t('tools.title')}
        tabIndex={0}
        aria-activedescendant={
          tools.length > 0 ? optionId(selectedIdx) : undefined
        }
        className={dp(
          'picker-list',
          keyboardMode ? 'picker-keyboard-only' : undefined,
        )}
        ref={listRef}
      >
        {!loading && tools.length === 0 && (
          <div className={dp('picker-empty')}>{t('tools.empty')}</div>
        )}
        {tools.map((tool, i) => {
          const expanded = expandedTools.has(tool.name);
          const desc = tool.description ?? '';
          return (
            <div
              key={tool.name}
              id={optionId(i)}
              role="option"
              // Informational list — rows are expanded, never "chosen", so no
              // row is ever aria-selected; the roving highlight is conveyed by
              // aria-activedescendant on the listbox.
              // 情報表示用のリストであり、行は「展開」されるだけで「選択」されることはないため、
              // aria-selected になる行は存在しない。移動するハイライトは listbox 側の
              // aria-activedescendant で伝える。
              aria-selected={false}
              aria-expanded={desc ? expanded : undefined}
              className={dp(
                'picker-item',
                'picker-session-item',
                'tools-picker-item',
                i === selectedIdx ? 'selected' : undefined,
                expanded ? 'tools-picker-item-expanded' : undefined,
              )}
              onClick={() => {
                setSelectedIdx(i);
                if (tool.description) toggleDetails(tool);
              }}
              onMouseMove={() => setSelectedIdx(i)}
            >
              <div className={dp('picker-item-row')}>
                <span className={dp('tools-item-icon')} aria-hidden="true" />
                <span className={dp('picker-item-title')}>
                  {toolLabel(tool)}
                </span>
                <span
                  className={dp(
                    'tools-status-badge',
                    tool.enabled
                      ? 'tools-status-badge-enabled'
                      : 'tools-status-badge-disabled',
                  )}
                >
                  {tool.enabled
                    ? t('tools.status.enabled')
                    : t('tools.status.disabled')}
                </span>
                {desc ? (
                  <svg
                    className={dp(
                      'tools-item-chevron',
                      expanded ? 'tools-item-chevron-expanded' : undefined,
                    )}
                    viewBox="0 0 16 16"
                    aria-hidden="true"
                  >
                    <path
                      d="M6 4.5 9.5 8 6 11.5"
                      fill="none"
                      stroke="currentColor"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                ) : null}
              </div>
              {expanded && desc && (
                <div className={dp('tools-desc-expanded')}>
                  <div className={dp('tools-desc-body')}>{desc}</div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
