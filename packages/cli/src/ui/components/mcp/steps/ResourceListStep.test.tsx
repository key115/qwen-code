/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP 管理ダイアログで、選択したサーバーが公開するリソース一覧を表示する
// ステップ（ResourceListStep.tsx）のテスト。
// - 一覧表示、Ctrl+N/P や矢印キーでのカーソル移動、Enter での選択（onSelect）、Esc で戻る（onBack）、
//   0 件時のメッセージ、10 件を超える長い一覧のスクロール表示（ウィンドウ化）を検証する。
// - 選択されたリソースは親の MCPManagementDialog.tsx 経由で ResourceDetailStep に渡される。
// - キー入力は useKeypress をモックし、登録されたハンドラを直接呼んで再現する。
import { act } from '@testing-library/react';
import { render } from 'ink-testing-library';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  KeypressHandler,
  Key,
} from '../../../contexts/KeypressContext.js';
import { useKeypress } from '../../../hooks/useKeypress.js';
import { ResourceListStep } from './ResourceListStep.js';
import type { MCPResourceDisplayInfo } from '../types.js';

// 【補足】useKeypress を自動モック化し、beforeEach でアクティブなハンドラを捕まえる実装を与える。
vi.mock('../../../hooks/useKeypress.js');

let activeKeypressHandler: KeypressHandler | null = null;

const createKey = (overrides: Partial<Key>): Key => ({
  name: '',
  sequence: '',
  ctrl: false,
  meta: false,
  shift: false,
  paste: false,
  ...overrides,
});

// 【補足】捕まえたハンドラにキーを渡す。act() で囲み、state 更新後の描画を lastFrame() で読めるようにする。
const pressKey = (overrides: Partial<Key>) => {
  if (!activeKeypressHandler) {
    throw new Error('No active keypress handler');
  }
  const handler = activeKeypressHandler;
  act(() => {
    handler(createKey(overrides));
  });
};

// 【補足】URI だけ指定すればよいリソース表示情報のファクトリ。serverName は 'server' 固定。
const resource = (
  uri: string,
  extra: Partial<MCPResourceDisplayInfo> = {},
): MCPResourceDisplayInfo => ({
  uri,
  serverName: 'server',
  ...extra,
});

describe('ResourceListStep', () => {
  beforeEach(() => {
    activeKeypressHandler = null;
    vi.mocked(useKeypress).mockImplementation((handler, { isActive }) => {
      if (isActive) {
        activeKeypressHandler = handler;
      }
    });
  });

  it('lists resource URIs and a friendly name when it differs from the URI', () => {
    const { lastFrame } = render(
      <ResourceListStep
        resources={[
          resource('file:///a.md', { title: 'Spec A' }),
          resource('file:///b.md'),
        ]}
        serverName="server"
        onSelect={vi.fn()}
        onBack={vi.fn()}
      />,
    );

    const frame = lastFrame();
    expect(frame).toContain('file:///a.md');
    expect(frame).toContain('Spec A');
    expect(frame).toContain('file:///b.md');
  });

  // 【補足】'❯' は現在選択中の行のマーカー。Ctrl+N（next）で 2 行目へ移り、Enter（return）で
  // その行のリソースが onSelect に渡ることを確認する（Emacs 風キーバインドのサポート確認）。
  it('navigates with Ctrl+N/P and selects the highlighted resource', () => {
    const onSelect = vi.fn();
    const { lastFrame } = render(
      <ResourceListStep
        resources={[
          resource('file:///first.md'),
          resource('file:///second.md'),
        ]}
        serverName="server"
        onSelect={onSelect}
        onBack={vi.fn()}
      />,
    );

    expect(lastFrame()).toContain('❯ file:///first.md');

    pressKey({ name: 'n', sequence: '', ctrl: true });
    expect(lastFrame()).toContain('❯ file:///second.md');

    pressKey({ name: 'return' });
    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({ uri: 'file:///second.md' }),
    );
  });

  it('calls onBack when Escape is pressed', () => {
    const onBack = vi.fn();
    render(
      <ResourceListStep
        resources={[resource('file:///a.md')]}
        serverName="server"
        onSelect={vi.fn()}
        onBack={onBack}
      />,
    );

    pressKey({ name: 'escape' });
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('shows an empty-state message when there are no resources', () => {
    const { lastFrame } = render(
      <ResourceListStep
        resources={[]}
        serverName="server"
        onSelect={vi.fn()}
        onBack={vi.fn()}
      />,
    );

    expect(lastFrame()).toContain('No resources available for this server.');
  });

  // Exercises the scroll-window path that only runs for >VISIBLE_RESOURCES_COUNT
  // (10) items — the most non-trivial logic in the component, otherwise untested.
  // 項目が VISIBLE_RESOURCES_COUNT（10）を超えるときだけ通るスクロールウィンドウ処理を検証する。
  // コンポーネント内で最も込み入ったロジックで、このテストがなければ未検証のままになる。
  // 【補足】一度に 10 行だけ描画し、選択位置に合わせて表示範囲をずらす。「現在位置/総数」と、
  // 上下に隠れた項目があることを示す ↑ ↓ の表示も合わせて確認する。
  it('windows a long list with correct count + arrow indicators', () => {
    const resources = Array.from({ length: 15 }, (_, i) =>
      resource(`file:///r${String(i).padStart(2, '0')}.md`),
    );
    const { lastFrame } = render(
      <ResourceListStep
        resources={resources}
        serverName="server"
        onSelect={vi.fn()}
        onBack={vi.fn()}
      />,
    );

    // Top of the list: first 10 rows visible (r00–r09), the rest hidden;
    // indicator "1/15" with a trailing ↓ and no leading ↑.
    // 一覧の先頭: 最初の 10 行（r00〜r09）が見え、残りは隠れる。
    // インジケーターは "1/15" で、末尾に ↓ があり先頭の ↑ はない。
    let frame = lastFrame()!;
    expect(frame).toContain('file:///r00.md');
    expect(frame).toContain('file:///r09.md');
    expect(frame).not.toContain('file:///r10.md');
    expect(frame).not.toContain('file:///r14.md');
    expect(frame).toContain('1/15');
    expect(frame).toContain('↓');
    expect(frame).not.toContain('↑');

    // Page to the bottom (14 downs → last item selected): window shifts so the
    // tail is visible, the head scrolls off, indicator reads "15/15" with a
    // leading ↑ and no trailing ↓.
    // 末尾まで移動する（↓ を 14 回押して最後の項目を選択）。表示範囲がずれて末尾が見え、
    // 先頭はスクロールアウトする。インジケーターは "15/15" で、先頭に ↑ があり末尾の ↓ はない。
    for (let i = 0; i < 14; i++) {
      pressKey({ name: 'down', shift: false });
    }
    frame = lastFrame()!;
    expect(frame).toContain('file:///r14.md');
    expect(frame).not.toContain('file:///r00.md');
    expect(frame).toContain('15/15');
    expect(frame).toContain('↑');
    expect(frame).not.toContain('↓');
  });
});
