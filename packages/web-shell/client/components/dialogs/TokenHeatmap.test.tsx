// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { TokenHeatmap } from './TokenHeatmap';

// 【補足】このファイルの役割: 使用量ダッシュボードで日別トークン使用量を GitHub の草グラフ風に表示する
// TokenHeatmap.tsx のコンポーネントテスト。セル数（約 12 か月分）、ホバー時のツールチップ内容、
// 月ラベルのローカライズ（zh-CN）を検証する。呼び出し元は UsageDashboardTab.tsx。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

// 【補足】ローカル時刻の今日を `YYYY-MM-DD` 形式のキーにする。ヒートマップのデータは日付文字列キーの辞書。
function todayKey(): string {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;

// 【補足】言語を切り替えてレンダリングできるヘルパー。`'en' | 'zh-CN'` は文字列リテラルのユニオン型
// （Java の enum に近いが、実体はただの文字列）。
function render(node: ReactNode, language: 'en' | 'zh-CN' = 'en') {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<I18nProvider language={language}>{node}</I18nProvider>);
  });
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe('TokenHeatmap', () => {
  // 【補足】days=365 で週単位にそろえた日セル（data-date 属性付き）が 300 個超描かれることを検証。
  it('renders a ~12-month grid of day cells', () => {
    render(
      <TokenHeatmap
        heatmap={{ [todayKey()]: { tokens: 1_000, cacheReadRate: 0 } }}
        days={365}
      />,
    );
    const cells = container!.querySelectorAll('[data-date]');
    // 365 days aligned to whole weeks ≈ 53 columns × 7 rows.
    // 365 日を週単位にそろえると約 53 列 × 7 行になる。
    expect(cells.length).toBeGreaterThan(300);
  });

  // 【補足】セルにマウスオーバーすると「日付 · トークン数（M 単位）· キャッシュ読み取り率」の独自ツールチップが出ることを検証。
  it('shows a custom tooltip (ISO date + tokens + cache) on hover', () => {
    const key = todayKey();
    render(
      <TokenHeatmap
        heatmap={{ [key]: { tokens: 1_395_800_000, cacheReadRate: 0.96 } }}
        days={365}
      />,
    );

    // No tooltip until hover.
    // ホバーするまではツールチップは出ない。
    expect(container!.textContent).not.toContain('Tokens:');

    const cell = container!.querySelector(`[data-date="${key}"]`)!;
    act(() => {
      cell.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });

    const text = container!.textContent ?? '';
    expect(text).toContain(`${key} · Tokens: 1395.8M · Cache: 96%`);
  });

  // 【補足】アプリの言語が zh-CN なら月ラベルが中国語表記になることを検証（ブラウザのロケールではなくアプリ設定に従う）。
  it('localizes the month labels to the app language (zh-CN)', () => {
    render(
      <TokenHeatmap
        heatmap={{ [todayKey()]: { tokens: 1_000, cacheReadRate: 0 } }}
        days={365}
      />,
      'zh-CN',
    );
    // Chinese short months render as "N月" rather than English abbreviations.
    // 中国語の短い月名は英語の略称ではなく "N月" と表示される。
    expect(container!.textContent ?? '').toContain('月');
    expect(container!.textContent ?? '').not.toContain('Jan');
  });
});
