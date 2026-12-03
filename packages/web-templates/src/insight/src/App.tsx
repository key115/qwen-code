import { useState, useEffect, useRef } from 'react';
import ReactDOM from 'react-dom/client';
import { StatsRow } from './Header';
import {
  AtAGlance,
  NavToc,
  type NavTocSection,
  ProjectAreas,
  InteractionStyle,
  ImpressiveWorkflows,
  FrictionPoints,
  Improvements,
  FutureOpportunities,
  MemorableMoment,
} from './Qualitative';
import { ShareCard, type Theme } from './ShareCard';
import './styles.css';
import type { InsightData } from './types';
import { dayKey, parseDayKey } from './dates';
// eslint-disable-next-line @typescript-eslint/no-unused-vars
import React from 'react';

// 【補足】このファイルの役割: インサイト（Qwen Code の利用状況レポート）画面の React アプリ本体とエントリポイント。
// - CLI の packages/cli/src/services/insight/generators/TemplateRenderer.ts が、このアプリをビルドした JS
//   （INSIGHT_JS）と集計データ（window.INSIGHT_DATA に JSON で埋め込み）を 1 つの HTML にまとめる。
// - ブラウザでその HTML を開くと、末尾のコードが #react-root に InsightApp をマウントする。
// - 画面構成: 見出し + 共有カード書き出しボタン → 概要（AtAGlance）→ 目次 → 数値サマリー →
//   各セクション（作業内容、使い方、うまくいった点、つまずき、改善提案、今後、印象的な瞬間）→ 共有カード。
// - LLM による定性分析（data.qualitative）や集計値が空のセクションは表示しない。

// Keep in sync with packages/cli/src/services/insight/generators/DataProcessor.ts.
// packages/cli/src/services/insight/generators/DataProcessor.ts と同期させておくこと。
// 【補足】「意味のある値か」を再帰的に判定する。空白だけの文字列、0、false、空配列・空オブジェクト、
// およびそれらしか含まない入れ子は「意味なし」とみなす。セクションを出すかどうかの判断に使う。
function hasMeaningfulValue(value: unknown): boolean {
  if (typeof value === 'string') {
    return value.trim().length > 0;
  }

  if (typeof value === 'number') {
    return Number.isFinite(value) && value !== 0;
  }

  if (typeof value === 'boolean') {
    return value;
  }

  if (Array.isArray(value)) {
    return value.some((item) => hasMeaningfulValue(item));
  }

  if (value && typeof value === 'object') {
    return Object.values(value).some((item) => hasMeaningfulValue(item));
  }

  return false;
}

// 【補足】件数の集計（{ 名前: 件数 } のオブジェクト、または [名前, 件数] の配列）に 0 以外の有限な件数が
// 1 つでもあるかを判定する。グラフを描く価値があるかの判断に使う。
function hasRecordEntries(
  value?: Record<string, number> | Array<[string, number]>,
): boolean {
  if (Array.isArray(value)) {
    return value.some(([, count]) => Number.isFinite(count) && count !== 0);
  }

  return (
    !!value &&
    Object.values(value).some((count) => Number.isFinite(count) && count !== 0)
  );
}

function hasMeaningfulArray(value: unknown): boolean {
  return Array.isArray(value) && value.some((item) => hasMeaningfulValue(item));
}

// Main App Component
// メインのアプリコンポーネント
function InsightApp({ data }: { data: InsightData }) {
  // 【補足】共有カード（ShareCard）のテーマ。カードを画像として書き出すときに選ばれたテーマへ切り替える。
  const [cardTheme, setCardTheme] = useState<Theme>('dark');
  // 【補足】「テーマ切り替え後の再描画が終わったら書き出す」予約フラグ。値を変えても再描画を起こさない ref を使う。
  const pendingExport = useRef(false);

  // 【補足】共有カードを PNG 画像としてダウンロードする。手順:
  // 1. 画面上の #share-card を複製し、画面外（left: -9999px）に固定配置して DOM に追加する
  //    （元の表示を崩さず、幅 1200px で撮影するため）。
  // 2. CDN から読み込まれた html2canvas（DOM を canvas に描き写すライブラリ、window.html2canvas）で 2 倍解像度で描画する。
  // 3. 複製を取り除き、canvas を data URL にして <a download> をクリックさせ、ファイルとして保存させる。
  const performExport = async () => {
    const card = document.getElementById('share-card');
    if (!card || !window.html2canvas) {
      alert('Export functionality is not available.');
      return;
    }

    try {
      const clone = card.cloneNode(true) as HTMLElement;
      clone.style.position = 'fixed';
      clone.style.left = '-9999px';
      clone.style.top = '0';
      clone.style.pointerEvents = 'none';
      document.body.appendChild(clone);

      const canvas = await window.html2canvas(clone, {
        scale: 2,
        useCORS: true,
        logging: false,
        width: 1200,
        height: clone.scrollHeight,
      });

      document.body.removeChild(clone);

      const imgData = canvas.toDataURL('image/png');
      const link = document.createElement('a');
      link.href = imgData;
      link.download = `qwen-insights-card-${dayKey(new Date())}.png`;
      link.click();
    } catch (error) {
      console.error('Export card error:', error);
      alert('Failed to export card. Please try again.');
    }
  };

  // Export after React re-renders the card with the new theme
  // React が新しいテーマでカードを再描画した後に書き出す
  // 【補足】setCardTheme は非同期に反映されるため、直後に performExport を呼ぶと古いテーマで撮影してしまう。
  // そこで予約フラグを立てておき、cardTheme が変わった後に実行される useEffect の中で書き出す。
  useEffect(() => {
    if (pendingExport.current) {
      pendingExport.current = false;
      performExport();
    }
  }, [cardTheme]);

  const handleExportWithTheme = (theme: Theme) => {
    if (theme === cardTheme) {
      performExport();
    } else {
      pendingExport.current = true;
      setCardTheme(theme);
    }
  };

  if (!data) {
    return (
      <div className="text-center text-slate-600">
        No insight data available
      </div>
    );
  }

  // Calculate date range
  // 対象期間（日付範囲）を計算する
  // 【補足】heatmap のキー（日付文字列）の最小・最大から「YYYY-MM-DD to YYYY-MM-DD」形式の文字列を作る（書式は dates.ts の dayKey。ローカル時刻基準）。
  const heatmapKeys = Object.keys(data.heatmap || {});
  let dateRangeStr = '';
  if (heatmapKeys.length > 0) {
    const dates = heatmapKeys.map((d) => parseDayKey(d));
    const timestamps = dates.map((d) => d.getTime());
    const minDate = new Date(Math.min(...timestamps));
    const maxDate = new Date(Math.max(...timestamps));
    const formatDate = (d: Date) => dayKey(d);
    dateRangeStr = `${formatDate(minDate)} to ${formatDate(maxDate)}`;
  }

  // 【補足】各セクションを表示するかの判定。LLM の定性分析（qualitative）に中身があるか、
  // または関連する集計値（グラフ用の件数）があれば表示する。`?.` はオプショナルチェーンで、
  // 左辺が null/undefined ならエラーにせず undefined を返す（Java の null チェックを短く書ける）。
  const showAtAGlance = hasMeaningfulValue(data.qualitative?.atAGlance);
  const showProjectAreas =
    !!data.qualitative &&
    (hasMeaningfulValue(data.qualitative.projectAreas) ||
      hasRecordEntries(data.topGoals) ||
      hasRecordEntries(data.topTools));
  const showInteractionStyle = hasMeaningfulValue(
    data.qualitative?.interactionStyle,
  );
  const showImpressiveWorkflows =
    !!data.qualitative &&
    (hasMeaningfulValue(data.qualitative.impressiveWorkflows) ||
      hasRecordEntries(data.primarySuccess) ||
      hasRecordEntries(data.outcomes));
  const showFrictionPoints =
    !!data.qualitative &&
    (hasMeaningfulValue(data.qualitative.frictionPoints) ||
      hasRecordEntries(data.satisfaction) ||
      hasRecordEntries(data.friction));
  const showFeatures =
    !!data.qualitative &&
    (hasMeaningfulArray(data.qualitative.improvements?.Qwen_md_additions) ||
      hasMeaningfulArray(data.qualitative.improvements?.features_to_try));
  const showPatterns =
    !!data.qualitative &&
    hasMeaningfulArray(data.qualitative.improvements?.usage_patterns);
  const showFutureOpportunities = hasMeaningfulValue(
    data.qualitative?.futureOpportunities,
  );
  const showMemorableMoment = hasMeaningfulValue(
    data.qualitative?.memorableMoment,
  );

  // 【補足】ページ内目次（NavToc）の項目。表示されるセクションだけを並べ、href は各セクションの id へのアンカー。
  const navSections: NavTocSection[] = [];
  if (showProjectAreas) {
    navSections.push({ href: '#section-work', label: 'What You Work On' });
  }
  if (showInteractionStyle) {
    navSections.push({
      href: '#section-usage',
      label: 'How You Use Qwen Code',
    });
  }
  if (showImpressiveWorkflows) {
    navSections.push({ href: '#section-wins', label: 'Impressive Things' });
  }
  if (showFrictionPoints) {
    navSections.push({
      href: '#section-friction',
      label: 'Where Things Go Wrong',
    });
  }
  if (showFeatures) {
    navSections.push({ href: '#section-features', label: 'Features to Try' });
  }
  if (showPatterns) {
    navSections.push({
      href: '#section-patterns',
      label: 'New Usage Patterns',
    });
  }
  if (showFutureOpportunities) {
    navSections.push({ href: '#section-horizon', label: 'On the Horizon' });
  }

  // 【補足】概要（AtAGlance）内の「詳しくは〇〇へ」リンクを、リンク先セクションが表示される場合だけ出すための情報。
  const atAGlanceTargetSections = {
    wins: showImpressiveWorkflows,
    friction: showFrictionPoints,
    features: showFeatures,
    horizon: showFutureOpportunities,
  };

  // 【補足】以下の JSX 内コメントの訳:
  // - 「Elegant Header」: 洗練された見出し部分。
  // - 「The share card remains available ...」: 定性分析のセクションが無くても共有カードは常に利用できる。
  // `条件 && <要素>` は条件が真のときだけ要素を描画する React の定番の書き方。
  return (
    <div>
      {/* Elegant Header */}
      <header className="insights-header">
        <div className="header-content">
          <div className="header-title-section">
            <h1 className="header-title">Qwen Code Insights</h1>
            <p className="header-subtitle">
              {data.totalMessages
                ? `${data.totalMessages.toLocaleString()} messages across ${data.totalSessions?.toLocaleString()} sessions`
                : 'Your personalized coding journey and patterns'}
              {dateRangeStr && ` · ${dateRangeStr}`}
            </p>
          </div>

          <ExportCardButton onExport={handleExportWithTheme} />
        </div>
      </header>

      {showAtAGlance && data.qualitative && (
        <AtAGlance
          qualitative={data.qualitative}
          targetSections={atAGlanceTargetSections}
        />
      )}

      {navSections.length > 0 && <NavToc sections={navSections} />}

      <StatsRow data={data} />

      {showProjectAreas && data.qualitative && (
        <ProjectAreas
          qualitative={data.qualitative}
          topGoals={data.topGoals}
          topTools={data.topTools}
        />
      )}

      {showInteractionStyle && data.qualitative && (
        <InteractionStyle qualitative={data.qualitative} insights={data} />
      )}

      {showImpressiveWorkflows && (
        <ImpressiveWorkflows
          qualitative={data.qualitative}
          primarySuccess={data.primarySuccess ?? {}}
          outcomes={data.outcomes ?? {}}
        />
      )}

      {showFrictionPoints && (
        <FrictionPoints
          qualitative={data.qualitative}
          satisfaction={data.satisfaction ?? {}}
          friction={data.friction ?? {}}
        />
      )}

      {(showFeatures || showPatterns) && data.qualitative && (
        <Improvements qualitative={data.qualitative} />
      )}

      {showFutureOpportunities && data.qualitative && (
        <FutureOpportunities qualitative={data.qualitative} />
      )}

      {showMemorableMoment && data.qualitative && (
        <MemorableMoment qualitative={data.qualitative} />
      )}

      {/*
        The share card remains available even if qualitative sections are absent.
      */}
      <ShareCard data={data} theme={cardTheme} />
    </div>
  );
}

// Export Card Button with theme dropdown
// テーマ選択のドロップダウン付き「カード書き出し」ボタン
function ExportCardButton({ onExport }: { onExport: (theme: Theme) => void }) {
  const [isOpen, setIsOpen] = useState(false);
  const wrapperRef = useRef<HTMLDivElement>(null);

  // Close dropdown on outside click
  // ドロップダウンの外側をクリックしたら閉じる
  // 【補足】開いている間だけ document に mousedown リスナーを登録し、useEffect の戻り値（クリーンアップ関数）で解除する。
  useEffect(() => {
    if (!isOpen) return;
    const handleClick = (e: MouseEvent) => {
      if (
        wrapperRef.current &&
        !wrapperRef.current.contains(e.target as Node)
      ) {
        setIsOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [isOpen]);

  const handleSelect = (theme: Theme) => {
    setIsOpen(false);
    onExport(theme);
  };

  return (
    <div className="export-dropdown-wrapper" ref={wrapperRef}>
      <button className="export-card-btn" onClick={() => setIsOpen(!isOpen)}>
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8" />
          <polyline points="16 6 12 2 8 6" />
          <line x1="12" y1="2" x2="12" y2="15" />
        </svg>
        <span>Export Card</span>
        <svg
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          className={`export-chevron ${isOpen ? 'open' : ''}`}
        >
          <polyline points="6 9 12 15 18 9" />
        </svg>
      </button>

      {isOpen && (
        <div className="export-dropdown">
          <button
            className="export-dropdown-item"
            onClick={() => handleSelect('light')}
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <circle cx="12" cy="12" r="5" />
              <line x1="12" y1="1" x2="12" y2="3" />
              <line x1="12" y1="21" x2="12" y2="23" />
              <line x1="4.22" y1="4.22" x2="5.64" y2="5.64" />
              <line x1="18.36" y1="18.36" x2="19.78" y2="19.78" />
              <line x1="1" y1="12" x2="3" y2="12" />
              <line x1="21" y1="12" x2="23" y2="12" />
              <line x1="4.22" y1="19.78" x2="5.64" y2="18.36" />
              <line x1="18.36" y1="5.64" x2="19.78" y2="4.22" />
            </svg>
            <span>Light Theme</span>
          </button>
          <button
            className="export-dropdown-item"
            onClick={() => handleSelect('dark')}
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
            </svg>
            <span>Dark Theme</span>
          </button>
        </div>
      )}
    </div>
  );
}

// App Initialization - Mount React app when DOM is ready
// アプリの初期化: DOM の準備ができたら React アプリをマウントする
// 【補足】window.INSIGHT_DATA は TemplateRenderer.ts が HTML 内の <script> で事前に代入しておく集計データ。
// このスクリプトはその後に読み込まれるので、ここでは既に値が入っている前提。無ければコンソールにエラーを出すだけ。
const container = document.getElementById('react-root');
if (container && window.INSIGHT_DATA && ReactDOM) {
  const root = ReactDOM.createRoot(container);
  root.render(<InsightApp data={window.INSIGHT_DATA} />);
} else {
  console.error('Failed to mount React app:', {
    container: !!container,
    data: !!window.INSIGHT_DATA,
    ReactDOM: !!ReactDOM,
  });
}
