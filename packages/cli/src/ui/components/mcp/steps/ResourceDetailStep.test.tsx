/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP 管理ダイアログ内で、MCP サーバーが公開するリソース（resource）1 件の
// 詳細を表示するステップ（ResourceDetailStep.tsx）のテスト。
// - URI・説明・MIME タイプ・サイズの表示と、チャットに貼り付けて使う参照文字列 `@サーバー名:URI` の表示を検証。
// - Esc キーで一覧（ResourceListStep）へ戻る onBack が呼ばれることを検証。
// - キー入力は本物の端末を使わず、useKeypress フックをモックしてハンドラを直接呼び出す方式。
import { act } from '@testing-library/react';
import { render } from 'ink-testing-library';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  KeypressHandler,
  Key,
} from '../../../contexts/KeypressContext.js';
import { useKeypress } from '../../../hooks/useKeypress.js';
import { ResourceDetailStep } from './ResourceDetailStep.js';

// 【補足】useKeypress を自動モック化（中身が空の vi.fn() に差し替え）。beforeEach で実装を与え、
// コンポーネントが登録したキーハンドラを activeKeypressHandler に保存する。
vi.mock('../../../hooks/useKeypress.js');

let activeKeypressHandler: KeypressHandler | null = null;

// 【補足】Key オブジェクトの既定値（修飾キーなし）を作り、必要な項目だけ上書きするヘルパー。
const createKey = (overrides: Partial<Key>): Key => ({
  name: '',
  sequence: '',
  ctrl: false,
  meta: false,
  shift: false,
  paste: false,
  ...overrides,
});

// 【補足】保存しておいたハンドラにキーを渡して「キーが押された」状態を再現する。
// act() で囲むのは、ハンドラ内の state 更新を React に反映させてから検証するため。
const pressKey = (overrides: Partial<Key>) => {
  if (!activeKeypressHandler) {
    throw new Error('No active keypress handler');
  }
  const handler = activeKeypressHandler;
  act(() => {
    handler(createKey(overrides));
  });
};

describe('ResourceDetailStep', () => {
  beforeEach(() => {
    activeKeypressHandler = null;
    // 【補足】isActive が true のとき（そのステップがフォーカスを持つとき）だけハンドラを記録する。
    // 実装と同じく「非アクティブなステップはキー入力を受け取らない」挙動を再現している。
    vi.mocked(useKeypress).mockImplementation((handler, { isActive }) => {
      if (isActive) {
        activeKeypressHandler = handler;
      }
    });
  });

  it('renders metadata and the @server:uri reference hint', () => {
    const { lastFrame } = render(
      <ResourceDetailStep
        resource={{
          uri: 'file:///docs/spec.md',
          name: 'Spec',
          description: 'The project spec',
          mimeType: 'text/markdown',
          size: 1234,
          serverName: 'myserver',
        }}
        onBack={vi.fn()}
      />,
    );

    const frame = lastFrame();
    expect(frame).toContain('file:///docs/spec.md');
    expect(frame).toContain('The project spec');
    expect(frame).toContain('text/markdown');
    // The exact, copy-pasteable reference the user types in chat.
    // ユーザーがチャットにそのまま貼り付けられる、正確な参照文字列。
    // 【補足】`@サーバー名:URI` 形式でプロンプトに書くと、そのリソース内容が会話に添付される。
    expect(frame).toContain('@myserver:file:///docs/spec.md');
  });

  it('shows a placeholder when no resource is selected', () => {
    const { lastFrame } = render(
      <ResourceDetailStep resource={null} onBack={vi.fn()} />,
    );
    expect(lastFrame()).toContain('No resource selected');
  });

  it('calls onBack when Escape is pressed', () => {
    const onBack = vi.fn();
    render(
      <ResourceDetailStep
        resource={{ uri: 'file:///a.md', serverName: 'server' }}
        onBack={onBack}
      />,
    );

    pressKey({ name: 'escape' });
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  // 【補足】JavaScript では 0 が falsy（if (size) が false になる）なので、`if (size)` で判定すると
  // サイズ 0 のリソースでサイズ行が消えてしまう。`typeof size === 'number'` で判定していることを確認する。
  it('renders size 0 as "0 bytes" (typeof guard, not a falsy check)', () => {
    const { lastFrame } = render(
      <ResourceDetailStep
        resource={{ uri: 'file:///empty', serverName: 'srv', size: 0 }}
        onBack={vi.fn()}
      />,
    );
    expect(lastFrame()).toContain('0 bytes');
  });

  // 【補足】name が URI と同じなら同じ文字列が 2 回並ぶだけなので、Name 行を省略する仕様の確認。
  it('omits the Name line when the friendly name equals the URI', () => {
    const { lastFrame } = render(
      <ResourceDetailStep
        resource={{
          uri: 'file:///a.md',
          name: 'file:///a.md', // identical to the URI → redundant, suppressed （URI と同一なので冗長、表示しない）
          serverName: 'srv',
        }}
        onBack={vi.fn()}
      />,
    );
    const frame = lastFrame()!;
    expect(frame).toContain('file:///a.md');
    expect(frame).not.toContain('Name:');
  });

  it('shows the title under Name when it differs from the URI', () => {
    const { lastFrame } = render(
      <ResourceDetailStep
        resource={{
          uri: 'file:///a.md',
          name: 'a',
          title: 'Friendly Title',
          serverName: 'srv',
        }}
        onBack={vi.fn()}
      />,
    );
    const frame = lastFrame()!;
    expect(frame).toContain('Name:');
    // title is preferred over name for the display label
    // 表示ラベルには name より title を優先する
    expect(frame).toContain('Friendly Title');
  });
});
