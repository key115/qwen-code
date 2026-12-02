// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { ArtifactsListPanel } from './ArtifactsListPanel';

// 【補足】このファイルの役割: ArtifactsListPanel.tsx（右パネルの「成果物（artifacts）」タブ）の
// 単体テスト。jsdom 上で React 19 の createRoot に直接マウントし、DOM を querySelector で検証する
// （Testing Library は使わない素朴な構成）。
// 検証内容: 成果物ごとの行表示、クリック時のコールバック、空状態、読み込み中スケルトンの優先表示。
// 被テストコンポーネントの呼び出し元は components/artifacts/ArtifactPanel.tsx。

// 【補足】IS_REACT_ACT_ENVIRONMENT を true にすると、act() の外で状態更新が起きたときに
// React が警告を出すようになる（テスト環境であることを React に知らせるフラグ）。

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

// 【補足】各テスト後にアンマウントして DOM から外し、テスト間で状態が漏れないようにする。
// `root?.unmount()` の `?.` はオプショナルチェーン（root が null なら何もしない）。
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  container = null;
  root = null;
});

// 【補足】テスト用の成果物（DaemonSessionArtifact）を作るファクトリ。既定値に overrides を
// スプレッド構文で上書きする。`Partial<T> & { id: string }` は「T の全プロパティを省略可能にし、
// id だけは必須」という型の合成（交差型）。最後の `as` は型アサーション（Java のキャストに近いが
// 実行時チェックはない）で、kind ごとに異なるユニオン型を満たすために使っている。
function artifact(
  overrides: Partial<DaemonSessionArtifact> & { id: string },
): DaemonSessionArtifact {
  return {
    kind: 'document',
    storage: 'workspace',
    source: 'tool',
    status: 'available',
    title: 'Quarterly report',
    workspacePath: 'reports/report.md',
    retention: 'restorable',
    clientRetained: false,
    createdAt: '2026-08-26T00:00:00.000Z',
    updatedAt: '2026-08-26T00:00:00.000Z',
    ...overrides,
  } as DaemonSessionArtifact;
}

// 【補足】I18nProvider（英語固定）で包んでパネルを描画し、コンテナ要素を返す。
// `Parameters<typeof ArtifactsListPanel>[0]` は関数コンポーネントの第 1 引数（props）の型を取り出す
// ユーティリティ型。既定で artifacts=[] を渡し、テストごとに props を上書きする。
function mount(
  props: Partial<Parameters<typeof ArtifactsListPanel>[0]> = {},
): HTMLDivElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language="en">
        <ArtifactsListPanel artifacts={[]} {...props} />
      </I18nProvider>,
    );
  });
  return container;
}

describe('ArtifactsListPanel', () => {
  // 【補足】ワークスペース上のファイル（ファイル名 report.md を表示）と外部 URL リンク
  // （title を表示）の 2 件が、それぞれ 1 行（li）として表示名つきで並ぶことを確認する。
  it('lists one row per artifact by display name', () => {
    const view = mount({
      artifacts: [
        artifact({ id: 'a1', workspacePath: 'reports/report.md' }),
        artifact({
          id: 'a2',
          kind: 'link',
          storage: 'external_url',
          title: 'Table details',
          url: 'https://example.com/orders',
          workspacePath: undefined,
        }),
      ],
    });

    const list = view.querySelector('[data-testid="artifacts-list"]');
    expect(list?.querySelectorAll('li')).toHaveLength(2);
    expect(view.textContent).toContain('report.md');
    expect(view.textContent).toContain('Table details');
  });

  // 【補足】行ボタンの title 属性（ホバー時のツールチップ）が表示名であり、クリックすると
  // onOpenArtifact に成果物 ID が渡されることを確認する（ArtifactPanel が個別タブを開く入口）。
  it('opens the clicked artifact', () => {
    const onOpenArtifact = vi.fn();
    const view = mount({
      artifacts: [artifact({ id: 'a1' })],
      onOpenArtifact,
    });

    const row = view.querySelector<HTMLButtonElement>(
      '[data-testid="artifacts-list"] button',
    );
    expect(row?.getAttribute('title')).toBe('report.md');
    act(() => row?.click());
    expect(onOpenArtifact).toHaveBeenCalledWith('a1');
  });

  // 【補足】0 件のときに案内文（空状態メッセージ）が出ることを確認する。
  it('describes the empty state', () => {
    const view = mount({ artifacts: [] });
    expect(
      view.querySelector('[data-testid="artifacts-list-empty"]')?.textContent,
    ).toContain('Artifacts generated in this session will appear here.');
  });

  // 【補足】loading=true なら成果物があっても一覧ではなくスケルトン（読み込み中の仮表示）を出す。
  it('shows a skeleton while loading', () => {
    const view = mount({ artifacts: [artifact({ id: 'a1' })], loading: true });
    expect(
      view.querySelector('[data-testid="artifacts-list-skeleton"]'),
    ).not.toBeNull();
    expect(view.querySelector('[data-testid="artifacts-list"]')).toBeNull();
  });

  // 【補足】読み込み中かつ 0 件の場合、「まだ無い」という誤解を招く空メッセージより
  // スケルトンを優先することを確認する（読み込み完了前に空状態がチラつくのを防ぐ）。
  it('shows the skeleton over the empty state while loading with no artifacts', () => {
    const view = mount({ artifacts: [], loading: true });
    expect(
      view.querySelector('[data-testid="artifacts-list-skeleton"]'),
    ).not.toBeNull();
    expect(
      view.querySelector('[data-testid="artifacts-list-empty"]'),
    ).toBeNull();
  });
});
