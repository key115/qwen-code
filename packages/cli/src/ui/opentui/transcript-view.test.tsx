/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

/**
 * Mount coverage for the transcript view's review-round behaviors: an
 * awaiting-approval card keeps its (capped) description — the confirmation
 * dialog does not carry the payload for every type, so an MCP call stays
 * approvable with its arguments on screen — the `!` shell row carries ink's
 * `$ ` prefix, and `ui.showToolCallArgs` adds ink's inline arguments row
 * under the card header.
 *
 * 日本語
 * トランスクリプト表示（transcript view）のレビュー指摘対応の挙動を、実際にマウントして確認するテスト:
 * 承認待ちのカードは（上限付きで）説明文（description）を表示し続ける — 確認ダイアログは
 * ツール種別によってはペイロードを表示しないため、MCP 呼び出しを引数が見える状態で承認できるようにする —
 * また `!` のシェル行は Ink と同じ `$ ` 接頭辞を持ち、`ui.showToolCallArgs` を有効にすると
 * カード見出しの下に Ink と同じインラインの引数行が追加される。
 */

// 【補足】このファイルの役割: ./transcript-view.tsx の OpenTuiTranscriptView（OpenTUI 版 UI の
// 会話履歴表示）を jsdom 上でマウントして検証する大規模テスト。主な検証グループ:
//   - OpenTuiTranscriptView: ツールカード・リトライ表示・承認待ち表示・思考（thought）・
//     タイムスタンプ・Mod による書き換えなど、各種履歴項目の描画が Ink 版と同等であること。
//   - windowing / scroll host: 長いセッションでも見える範囲だけをマウントする仮想スクロール
//     （./transcript-window.ts）と、フレームごとの高さ計測・スクロール位置の保持。
//   - Ink compact read-summary parity / canonical compact group boundaries:
//     連続したファイル読み取りを 1 行の要約にまとめる表示とその境界条件。
//   - スクリーンリーダー（screen reader）向けの範囲表示・読み上げ。
// OpenTUI のネイティブ描画は jsdom では動かないため、@opentui/core と JSX ランタイムをモックし、
// opentui の要素（box/text/span）を DOM の div/span に写像して @testing-library/react で検証する。

import { describe, it, expect, vi } from 'vitest';
import { render, act } from '@testing-library/react';
import { AgentStatus } from '@qwen-code/qwen-code-core';

// theme.ts builds a SyntaxStyle at module scope, which needs the OpenTUI
// native FFI — unavailable in the test runtime. Stub the graphics surface.
// theme.ts はモジュール読み込み時に SyntaxStyle を生成し、それには OpenTUI のネイティブ FFI
// （他言語ライブラリ呼び出し）が必要だが、テスト環境では使えない。そのため描画まわりをスタブにする。
// 【補足】Renderable 系のクラスは、ビュー側が instanceof 判定や子要素探索（findDescendantById）に
// 使う最小限のプロパティ・メソッドだけを持つ偽物。
vi.mock('@opentui/core', () => {
  class Renderable {
    id = '';
    visible = true;
    isDestroyed = false;
    children: Renderable[] = [];
    getChildren() {
      return this.children;
    }
    findDescendantById(id: string): Renderable | undefined {
      for (const child of this.children) {
        if (child.id === id) return child;
        const found = child.findDescendantById(id);
        if (found) return found;
      }
      return undefined;
    }
  }
  class TextBufferRenderable extends Renderable {
    plainText = '';
  }
  class MarkdownRenderable extends Renderable {
    content = '';
  }
  class EditBufferRenderable extends TextBufferRenderable {}
  class TextareaRenderable extends EditBufferRenderable {}
  class SelectRenderable extends Renderable {}
  class TextTableRenderable extends Renderable {}
  return {
    SyntaxStyle: { fromStyles: () => ({}) },
    MouseButton: { LEFT: 0 },
    Renderable,
    TextBufferRenderable,
    MarkdownRenderable,
    EditBufferRenderable,
    TextareaRenderable,
    SelectRenderable,
    TextTableRenderable,
  };
});

const mocks = vi.hoisted(() => {
  /** How many opentui elements the JSX runtime has been asked for. A frame that
   *  measures nothing new must leave this alone — a re-render is the observable
   *  cost of a spurious one.
   *
   *  日本語
   *  JSX ランタイムが生成を求められた opentui 要素の数。新しく何も計測しないフレームでは
   *  この値が変わってはならない — 不要な再描画が起きたかどうかを観測する手段になる。 */
  let rendered = 0;
  // The components carry the @opentui/react JSX import source; map its
  // primitive elements to DOM nodes so @testing-library/react can mount them.
  // コンポーネントは @opentui/react を JSX のインポート元としているので、その基本要素を
  // DOM ノードに写像し、@testing-library/react でマウントできるようにする。
  // 【補足】box → div、text/span → span。色やサイズなどの opentui 固有属性は
  // data-fg / data-width などの data-* 属性に移し、テストから検証できるようにしている。
  async function buildJsxRuntime() {
    const React = await import('react');
    const jsx = (
      type: unknown,
      props: { children?: unknown; key?: React.Key } | null,
      key?: React.Key,
    ) => {
      rendered++;
      const config = key === undefined ? props : { ...props, key };
      const children = (config?.children ?? null) as React.ReactNode;
      if (type === 'box' || type === 'text' || type === 'span') {
        // jsdom drops unknown props, so the colour-bearing opentui attributes
        // are surfaced as data-* for assertions to pin.
        // jsdom は未知の属性を捨てるので、色を表す opentui 属性は data-* として出し、
        // アサーションで固定できるようにする。
        const dom: Record<string, unknown> = key === undefined ? {} : { key };
        const source = (config ?? {}) as Record<string, unknown>;
        for (const name of ['fg', 'bg', 'borderColor', 'attributes']) {
          if (source[name] !== undefined) dom[`data-${name}`] = source[name];
        }
        if (
          typeof source['id'] === 'string' &&
          source['id'].startsWith('screen-reader-')
        )
          dom['data-id'] = source['id'];
        if (source['flexDirection'] !== undefined) {
          dom['data-direction'] = source['flexDirection'];
        }
        for (const name of ['width', 'height']) {
          if (source[name] !== undefined) {
            dom[`data-${name}`] = String(source[name]);
          }
        }
        if (source['ref'] !== undefined) {
          // The transcript's windowing hangs off the root element it is handed
          // here, so the ref has to survive the mapping to a DOM node.
          // トランスクリプトのウィンドウ化はここで渡されるルート要素を起点にするので、
          // ref は DOM ノードへの写像後も保持しなければならない。
          dom['ref'] = source['ref'];
        }
        return React.createElement(
          type === 'box' ? 'div' : 'span',
          dom,
          children,
        );
      }
      return React.createElement(
        type as React.ElementType,
        config as Record<string, unknown>,
        children,
      );
    };
    return { jsx, jsxs: jsx, jsxDEV: jsx, Fragment: React.Fragment };
  }

  /** Stand-in for the OpenTUI renderer: a bare event target, so a test can fire
   *  the `frame` event the windowing measures and samples on.
   *
   *  日本語
   *  OpenTUI レンダラーの代用品: 単なるイベントの発行元で、ウィンドウ化が高さ計測と
   *  サンプリングに使う `frame` イベントをテストから発火できるようにする。 */
  function createFakeRenderer() {
    const handlers = new Map<string, Set<() => void>>();
    const listeners = (event: string): Set<() => void> => {
      let set = handlers.get(event);
      if (!set) {
        set = new Set();
        handlers.set(event, set);
      }
      return set;
    };
    return {
      on: (event: string, fn: () => void) => void listeners(event).add(fn),
      off: (event: string, fn: () => void) => void listeners(event).delete(fn),
      requestRender: vi.fn(),
      emit: (event: string) => {
        for (const fn of [...listeners(event)]) fn();
      },
      count: (event: string) => listeners(event).size,
    };
  }

  const renderer = createFakeRenderer();
  return {
    buildJsxRuntime,
    renderer,
    renders: () => rendered,
    countRender: () => void rendered++,
    resetRenders: () => void (rendered = 0),
  };
});

vi.mock('@opentui/react/jsx-runtime', () => mocks.buildJsxRuntime());
vi.mock('@opentui/react/jsx-dev-runtime', () => mocks.buildJsxRuntime());
// Without a scroll host the transcript falls back to a bottom-anchored window
// sized from `availableTerminalHeight`, which is what the mount tests assert on.
// `OpenTuiTranscriptView scroll host` below installs one.
// スクロールホスト（scrollbox）がない場合、トランスクリプトは `availableTerminalHeight` から
// 大きさを決めた「末尾基準」のウィンドウにフォールバックし、マウント系のテストはそれを前提に検証する。
// 下の `OpenTuiTranscriptView scroll host` の describe ではスクロールホストを用意する。
vi.mock('@opentui/react', () => ({ useRenderer: () => mocks.renderer }));

import {
  OpenTuiTranscriptView,
  type TranscriptViewProps,
} from './transcript-view.js';
import * as modRowHooks from '../hooks/use-mod-row.js';
import * as interactiveModSession from '../../services/interactive-mod-session.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { ModAssistantMessageProps } from '@qwen-code/qwen-code-core/mods/render-tree.js';
import type { OpenTuiStreamEvent } from './event-adapter.js';
import { C } from './theme.js';
import {
  foldLiveEvent,
  snapshotCanonicalHistory,
} from './live-session-model.js';
import {
  projectHistoryToStreamEvents,
  projectItemToStreamEvent,
} from './item-projection.js';
import { ToolCallStatus, type HistoryItem } from '../types.js';
import { MAX_MOUNTED_ITEMS } from './transcript-window.js';
import { wrappedRows } from './dialogs-core.js';
import { EventEmitter } from 'node:events';
import {
  Renderable,
  TextBufferRenderable,
  MarkdownRenderable,
} from '@opentui/core';
import { ScreenReaderPresentation } from './screen-reader-presentation.js';
import { ScreenReaderOutputWriter } from './a11y-screen-reader.js';
import type {
  LiveAssistantItem,
  LiveHistoryItem,
  LiveThinkingItem,
  LiveToolItem,
} from './live-session-model.js';

// 【補足】テスト用のツール呼び出しカード（LiveToolItem）を作るファクトリ。既定は実行中のシェルコマンドで、
// overrides で一部のプロパティだけ上書きする（Partial<T> は「T の全プロパティを省略可能にした型」）。
const toolItem = (overrides: Partial<LiveToolItem> = {}): LiveToolItem => ({
  kind: 'tool',
  id: 't1',
  tool: 'run_shell_command',
  title: 'run_shell_command',
  output: '',
  done: false,
  ...overrides,
});

describe('OpenTuiTranscriptView', () => {
  // 【補足】実行中のシェルカードには「(ctrl+f to focus)」、フォーカス中は「(Focused)」を表示し、
  // 完了したカードや別の呼び出し ID のカードには出さないこと。
  it('shows the exact executing shell focus hint and removes it from completed or unrelated cards', () => {
    const view = render(
      <OpenTuiTranscriptView items={[toolItem()]} activeShellCallId="t1" />,
    );
    expect(view.container.textContent).toContain('(ctrl+f to focus)');
    expect(view.container.textContent).not.toContain('(Focused)');
    view.rerender(
      <OpenTuiTranscriptView
        items={[toolItem()]}
        activeShellCallId="t1"
        focusedShellCallId="t1"
      />,
    );
    expect(view.container.textContent).toContain('(Focused)');
    expect(view.container.textContent).not.toContain('(ctrl+f to focus)');
    view.rerender(
      <OpenTuiTranscriptView
        items={[toolItem({ done: true })]}
        activeShellCallId="t1"
        focusedShellCallId="t1"
      />,
    );
    expect(view.container.textContent).not.toContain('(Focused)');
    view.rerender(
      <OpenTuiTranscriptView
        items={[toolItem()]}
        activeShellCallId="other"
        focusedShellCallId="other"
      />,
    );
    expect(view.container.textContent).not.toContain('(Focused)');
    expect(view.container.textContent).not.toContain('(ctrl+f to focus)');
    view.unmount();
  });

  // 【補足】履歴の再生（resume）で、別バッチなのに同じ通信上の呼び出し ID（wire call ID）を持つ
  // ツールカードが 2 つある場合でも、renderId が別々になり、React の key 重複警告（same key）が出ず、
  // 両方の結果が表示されること。key が重複すると片方が描画されない・高さ記録が混ざる不具合になる。
  it('keeps replayed batches with the same wire call ID in distinct height slots', () => {
    const group = (id: number, result: string): HistoryItem => ({
      id,
      type: 'tool_group',
      batchId: `batch-${id}`,
      tools: [
        {
          callId: 'same-wire',
          name: 'run_shell_command',
          description: 'owned command',
          status: ToolCallStatus.Success,
          resultDisplay: result,
          confirmationDetails: undefined,
        },
      ],
    });
    const history = [
      group(1, 'first replay result'),
      group(2, 'second replay result'),
    ];
    const items = projectHistoryToStreamEvents(history, {}).reduce<
      readonly LiveHistoryItem[]
    >(foldLiveEvent, []);
    const cards = items.filter((item) => item.kind === 'tool');
    expect(cards).toHaveLength(2);
    expect(new Set(cards.map((item) => item.renderId)).size).toBe(2);
    expect(cards.every((item) => item.renderId !== undefined)).toBe(true);
    expect(snapshotCanonicalHistory(items)).toEqual(history);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const view = render(<OpenTuiTranscriptView items={items} />);
      expect(view.container.textContent).toContain('first replay result');
      expect(view.container.textContent).toContain('second replay result');
      expect(
        errors.mock.calls.filter((args) =>
          args.some(
            (value) => typeof value === 'string' && /same key/i.test(value),
          ),
        ),
      ).toEqual([]);
      view.unmount();
    } finally {
      errors.mockRestore();
    }
  });
  // 【補足】プロバイダー（LLM API）がバッチをまたいで同じ呼び出し ID を再利用しても、
  // renderId で区別して別カードとしてマウントすること。
  it('keeps separate mounted tool cards when batches reuse a provider call ID', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const view = render(
        <OpenTuiTranscriptView
          items={[
            toolItem({ done: true, success: true, output: 'earlier result' }),
            toolItem({
              renderId: 'next-batch',
              confirm: 'pending',
              description: 'next approval',
            }),
          ]}
          awaitingCallId="t1"
        />,
      );
      expect(view.container.textContent).toContain('earlier result');
      expect(view.container.textContent).toContain('next approval');
      expect(
        errors.mock.calls.filter((args) =>
          args.some(
            (value) => typeof value === 'string' && /same key/i.test(value),
          ),
        ),
      ).toEqual([]);
      view.unmount();
    } finally {
      errors.mockRestore();
    }
  });
  // 【補足】API リトライ待ちの表示文言が Ink 版と一致し、偽タイマー（fake timers）で時間を進めると
  // 残り秒数のカウントダウンが更新されること。理由メッセージがあれば既定文言の代わりに表示する。
  it('matches Ink retry wording while the countdown advances', () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    let view: ReturnType<typeof render> | undefined;
    try {
      const retry: LiveHistoryItem = {
        kind: 'retry',
        id: 'retry-wording',
        attempt: 1,
        maxRetries: 10,
        delayMs: 5_000,
        startedAt: Date.now(),
      };
      view = render(<OpenTuiTranscriptView items={[retry]} />);
      expect(view.container.textContent).toContain(
        'Rate limit exceeded. Please wait and try again.',
      );
      expect(view.container.textContent).toContain(
        '↻ Retrying in 5 seconds… (attempt 1/10)',
      );
      act(() => vi.advanceTimersByTime(1_000));
      expect(view.container.textContent).toContain(
        '↻ Retrying in 4 seconds… (attempt 1/10)',
      );
      expect(view.container.textContent).not.toContain('Retrying in 5');
      view.rerender(
        <OpenTuiTranscriptView
          items={[
            {
              ...retry,
              attempt: 2,
              maxRetries: 3,
              message: 'PROVIDER RETRY REASON',
            },
          ]}
        />,
      );
      expect(view.container.textContent).toContain('PROVIDER RETRY REASON');
      expect(view.container.textContent).not.toContain(
        'Rate limit exceeded. Please wait and try again.',
      );
      expect(view.container.textContent).toContain(
        '↻ Retrying in 4 seconds… (attempt 2/3)',
      );
    } finally {
      view?.unmount();
      vi.useRealTimers();
    }
  });

  // 【補足】再開時に非表示とする印（suppressOnRestore）の付いた項目は表示時にだけ除外され
  // （詳細表示モードでも同様）、印がなければ表示されること。
  it('filters restored suppression only at display time, including full-detail mode', () => {
    const hidden: LiveHistoryItem = {
      kind: 'user',
      id: 'hidden',
      text: 'HIDDEN TURN',
      display: { suppressOnRestore: true },
    };
    const summary: LiveHistoryItem = {
      kind: 'info',
      id: 'summary',
      text: 'COLLAPSED SUMMARY',
      display: { kind: 'collapse-summary' },
    };
    const view = render(<OpenTuiTranscriptView items={[hidden, summary]} />);
    expect(view.container.textContent).not.toContain('HIDDEN TURN');
    expect(view.container.textContent).toContain('COLLAPSED SUMMARY');
    view.rerender(
      <OpenTuiTranscriptView items={[hidden, summary]} thoughtsExpanded />,
    );
    expect(view.container.textContent).not.toContain('HIDDEN TURN');
    view.rerender(
      <OpenTuiTranscriptView items={[{ ...hidden, display: undefined }]} />,
    );
    expect(view.container.textContent).toContain('HIDDEN TURN');
    expect(view.container.textContent).not.toContain('COLLAPSED SUMMARY');
  });

  // 【補足】再開したファイル読み取りカードは、通常は要約を、詳細表示モード（thoughtsExpanded）では
  // 全文（detailedDisplay）を表示する。全文中の制御文字（ESC や BEL）は無害化してエスケープ表記にし、
  // 端末に生で出さない（端末の表示を乗っ取られる危険を防ぐ）。
  it('uses resumed read detail only in full-detail mode and sanitizes raw controls', () => {
    const item = toolItem({
      tool: 'read_file',
      done: true,
      output: 'summary only',
      detailedDisplay: 'FULL\u001b[31m CONTENT\u0007',
    });
    const view = render(
      <OpenTuiTranscriptView items={[item]} thoughtsExpanded={false} />,
    );
    expect(view.container.textContent).toContain('summary only');
    expect(view.container.textContent).not.toContain('FULL');
    view.rerender(<OpenTuiTranscriptView items={[item]} thoughtsExpanded />);
    expect(view.container.textContent).toContain('FULL\\u001b[31m CONTENT');
    expect(view.container.textContent).not.toContain('summary only');
    expect(view.container.textContent).not.toContain('\u001b');
    expect(view.container.textContent).not.toContain('\u0007');
  });

  // 【補足】承認待ちの MCP ツールカードは引数（説明文）を表示し続け、承認待ち矢印「←」を付けること。
  it('keeps a pending MCP-shaped card description visible (R1-10)', () => {
    // An MCP confirmation dialog shows only the server and tool names — no
    // args — so the card is the only surface that carries the arguments.
    // MCP の確認ダイアログはサーバー名とツール名しか表示しない（引数なし）ので、
    // 引数を表示できるのはカードだけである。
    const { container } = render(
      <OpenTuiTranscriptView
        awaitingCallId="t1"
        items={[
          toolItem({
            tool: 'mcp__fs__write_file',
            description: '{"path":"/x","content":"SECRET_PAYLOAD"}',
            confirm: 'pending',
          }),
        ]}
      />,
    );
    expect(container.textContent).toContain('SECRET_PAYLOAD');
    expect(container.textContent).toContain('←');
  });

  it('keeps a long pending payload approvable and caps it once settled (R5-9)', () => {
    // The settled 5-row cap would hide exactly the tail of the payload the
    // user is being asked to approve, so a pending card budgets its own
    // (bounded) rows; the cap applies again once the call settles. Two
    // separate renders: siblings in one render would share the container and
    // defeat the absent assertion. Rendered at an 80-row viewport — the
    // pending budget shrinks with the terminal, and at the 24-row default it
    // degenerates to the settled cap.
    //
    // 日本語
    // 完了後に適用する 5 行の上限では、ユーザーが承認を求められているペイロードの末尾がちょうど
    // 隠れてしまうため、承認待ちカードは独自の（上限付きの）行数予算を持つ。呼び出しが確定すれば
    // 再び 5 行上限が適用される。描画は 2 回に分ける: 1 回の描画で兄弟要素として並べると同じ
    // コンテナを共有し、「含まれない」ことの検証が成り立たなくなるため。80 行のビューポートで描画する —
    // 承認待ちの予算は端末の高さに応じて縮み、既定の 24 行では完了後の上限と同じになってしまうため。
    const description =
      '{"path":"/x","content":"' + 'x'.repeat(600) + 'TAIL_MARKER"}';
    const pending = render(
      <OpenTuiTranscriptView
        availableTerminalHeight={80}
        awaitingCallId="t1"
        items={[
          toolItem({
            tool: 'mcp__fs__write_file',
            description,
            confirm: 'pending',
          }),
        ]}
      />,
    );
    expect(pending.container.textContent).toContain('TAIL_MARKER');
    expect(pending.container.textContent).toContain('←');
    pending.unmount();

    const settled = render(
      <OpenTuiTranscriptView
        availableTerminalHeight={80}
        awaitingCallId="t1"
        items={[
          toolItem({
            tool: 'mcp__fs__write_file',
            description,
            confirm: 'approved',
          }),
        ]}
      />,
    );
    expect(settled.container.textContent).not.toContain('TAIL_MARKER');
    expect(settled.container.textContent).not.toContain('←');
    expect(settled.container.textContent).toContain('... last');
  });

  it('caps a huge pending payload so the dialog below fits the viewport', () => {
    // The confirmation dialog renders in flow beneath the transcript on a
    // fixed alt-screen viewport: a pending card left at the ink-parity
    // history cap (320 rows at h=80) pushed the dialog's hidden-lines label
    // and ctrl-s hint off screen (mem0 e2e regression). The pending budget
    // must engage and summarize the payload's tail.
    //
    // 日本語
    // 確認ダイアログは固定サイズの代替画面（alt-screen）上で、トランスクリプトの下に続けて描かれる。
    // 承認待ちカードを Ink 同等の履歴上限（h=80 で 320 行）のままにしたところ、ダイアログの
    // 「隠れた行数」ラベルと ctrl-s のヒントが画面外に押し出された（mem0 の E2E で見つかった退行）。
    // 承認待ちの予算を効かせ、ペイロードの末尾を「... last」形式で要約しなければならない。
    const description =
      '{"path":"/x","content":"' + 'y'.repeat(4000) + 'PAYLOAD_TAIL"}';
    const { container } = render(
      <OpenTuiTranscriptView
        availableTerminalHeight={80}
        awaitingCallId="t1"
        items={[
          toolItem({
            tool: 'mcp__fs__write_file',
            description,
            confirm: 'pending',
          }),
        ]}
      />,
    );
    const text = container.textContent ?? '';
    expect(text).toContain('... last');
    expect(text).not.toContain('PAYLOAD_TAIL');
    expect(text).toContain('←');
  });

  it('yields pending rows a hook-confirmation dialog needs when expanded (mem0 e2e)', () => {
    // The mem0 confirmation duplicates the card's description inside its own
    // body: once ctrl-s expands it, the whole payload plus the confirmation's
    // chrome must fit the viewport, so a ~4k-char payload must shrink the card
    // BELOW the collapsed bound (37 rows at h=80). A marker placed past the
    // yielded budget pins the shrink — that bound alone would still show it
    // and the e2e expansion stage would stay red.
    //
    // 日本語
    // mem0 の確認ダイアログは本文の中にカードの説明文を複製して表示する。ctrl-s で展開すると
    // ペイロード全体と確認ダイアログの枠や操作部分（chrome）がビューポートに収まる必要があるので、
    // 約 4000 文字のペイロードではカードを折りたたみ時の上限（h=80 で 37 行）より「さらに」縮めなければならない。
    // 譲った予算の外側に置いたマーカー（MID_MARKER）でその縮小を固定する — 上限だけならマーカーは
    // まだ表示されてしまい、E2E の展開段階は失敗したままになる。
    const description =
      '{"content":"' +
      'a'.repeat(2500) +
      'MID_MARKER' +
      'b'.repeat(1500) +
      '"}';
    const { container } = render(
      <OpenTuiTranscriptView
        availableWidth={110}
        availableTerminalHeight={80}
        awaitingCallId="t1"
        items={[
          toolItem({
            tool: 'mcp__fs__write_file',
            description,
            confirm: 'pending',
          }),
        ]}
      />,
    );
    const text = container.textContent ?? '';
    expect(text).toContain('←');
    expect(text).toContain('... last');
    expect(text).not.toContain('MID_MARKER');
  });

  it('folds newlines in a live description before the cap measures it (R6-2)', () => {
    // A live shell command can carry embedded newlines: each renders a
    // physical row while costing zero columns in capToolCardDescription's
    // math, so a many-line command slipped under the 5-row budget and the
    // card flooded the column. The cap must measure the same folded text
    // the render prints.
    //
    // 日本語
    // 実行中のシェルコマンドには改行が含まれることがある。改行は 1 つごとに画面上で 1 行を使うのに、
    // capToolCardDescription の計算では 0 桁として扱われていたため、複数行のコマンドが 5 行の予算を
    // すり抜けてカードが列を埋め尽くしていた。上限の計算は、描画で実際に表示する「改行を畳んだ後の」
    // テキストを測らなければならない。
    const multiLine = Array.from(
      { length: 10 },
      (_, i) => `cmd-${i}-aaaaaaaaaaaaaaaa`,
    ).join('\n');
    const { container } = render(
      <OpenTuiTranscriptView
        items={[toolItem({ description: multiLine, confirm: 'approved' })]}
      />,
    );
    expect(container.textContent).not.toContain('\n');
    expect(container.textContent).toContain('cmd-0-aaaaaaaaaaaaaaaa');
  });

  // 【補足】承認済み、または完了済みのカードでは説明文を表示すること。
  it('shows the description once approval resolves or the call is done', () => {
    const { container } = render(
      <OpenTuiTranscriptView
        items={[
          toolItem({ description: 'echo visible now', confirm: 'approved' }),
          toolItem({
            description: 'done shows too',
            confirm: 'pending',
            done: true,
          }),
        ]}
      />,
    );
    expect(container.textContent).toContain('echo visible now');
    expect(container.textContent).toContain('done shows too');
  });

  // 【補足】設定 ui.showToolCallArgs を有効にしたとき、カード見出しの下にツール引数の生 JSON を
  // 1 行で表示する機能（Ink 版と同等）のテスト群。
  describe("ink's inline arguments row (ui.showToolCallArgs)", () => {
    const argsItem = (overrides: Partial<LiveToolItem> = {}) =>
      toolItem({
        tool: 'write_file',
        title: 'write_file',
        args: '{"file_path":"/x","content":"ARGS_ROW_MARKER"}',
        confirm: 'approved',
        done: true,
        ...overrides,
      });

    it('stays off unless the setting is enabled', () => {
      const { container } = render(
        <OpenTuiTranscriptView items={[argsItem()]} />,
      );
      // ink reads the same setting; off is the schema default, so the header
      // alone carries the call (the file path is ink's description).
      // Ink も同じ設定を読む。スキーマの既定値は off なので、見出しだけで呼び出しを表す
      // （ファイルパスは Ink では説明文として表示される）。
      expect(container.textContent).not.toContain('ARGS_ROW_MARKER');
    });

    it('draws the raw JSON on its own line under the header', () => {
      const { container } = render(
        <OpenTuiTranscriptView
          items={[argsItem({ description: 'HEADER_ROW_MARKER' })]}
          showToolCallArgs
        />,
      );
      const text = container.textContent ?? '';
      expect(text).toContain('{"file_path":"/x","content":"ARGS_ROW_MARKER"}');
      // The row follows the header it belongs to, not the card body. The header
      // is named by its own marker: the tool name this fixture passes is mapped
      // to a display name before it is drawn, so ordering against it would
      // compare two absent strings.
      // 引数行はカード本文ではなく、所属する見出しの直後に来る。見出しは専用のマーカーで特定する:
      // このフィクスチャが渡すツール名は描画前に表示名へ変換されるため、ツール名で順序を比べると
      // どちらも存在しない文字列同士の比較になってしまう。
      expect(text.indexOf('ARGS_ROW_MARKER')).toBeGreaterThan(
        text.indexOf('HEADER_ROW_MARKER'),
      );
    });

    it('skips the row when the header already prints the args (MCP dedup)', () => {
      const json = '{"path":"/x","content":"SECRET_PAYLOAD"}';
      const payloadRows = (text: string) =>
        text.match(/SECRET_PAYLOAD/g)?.length ?? 0;
      const deduped = render(
        <OpenTuiTranscriptView
          items={[
            argsItem({
              tool: 'mcp__fs__write_file',
              description: json,
              args: json,
            }),
          ]}
          showToolCallArgs
        />,
      );
      // MCP tools describe themselves as their own arguments, so both surfaces
      // would print the same payload.
      // MCP ツールは引数そのものを説明文とするので、両方に出すと同じペイロードが 2 回表示される。
      expect(payloadRows(deduped.container.textContent ?? '')).toBe(1);
      deduped.unmount();

      // Positive control: a header that carries the payload without *being* it
      // keeps both lines, so the one above is the dedup dropping the row — not
      // the row failing to render at all.
      // 陽性対照（positive control）: ペイロードを「含む」が「そのもの」ではない見出しなら両方の行が残る。
      // これにより、上のケースで 1 回だったのは重複除去が行を落としたためで、
      // 行がそもそも描画されていないためではないことが分かる。
      const other = render(
        <OpenTuiTranscriptView
          items={[
            argsItem({
              tool: 'mcp__fs__write_file',
              description: `write_file ${json}`,
              args: json,
            }),
          ]}
          showToolCallArgs
        />,
      );
      expect(payloadRows(other.container.textContent ?? '')).toBe(2);
    });

    it('caps the row at two wrapped rows and names ctrl+o as the valve', () => {
      // ink bounds the row against the header's inner width (80 columns minus
      // the status glyph), so a WriteFile `content` arg cannot bury the
      // conversation; the marker advertises what ctrl+O reveals.
      // Ink はこの行を見出しの内側の幅（80 桁からステータス記号分を引いたもの）で制限するので、
      // WriteFile の `content` 引数で会話が埋もれることはない。末尾のマーカーは ctrl+O で全文を見られることを示す。
      const json = '{"file_path":"/x","content":"' + 'z'.repeat(400) + 'TAIL"}';
      const { container } = render(
        <OpenTuiTranscriptView
          items={[argsItem({ args: json })]}
          showToolCallArgs
        />,
      );
      const text = container.textContent ?? '';
      expect(text).toContain('… +');
      expect(text).toContain('chars (ctrl+o)');
      expect(text).not.toContain('TAIL');
    });

    // 【補足】ctrl+O の全詳細表示（thoughtsExpanded）では引数行の上限を外し、全文を表示する。
    it("uncaps the row on ink's ctrl+O full-detail flag", () => {
      const json = '{"file_path":"/x","content":"' + 'z'.repeat(400) + 'TAIL"}';
      const { container } = render(
        <OpenTuiTranscriptView
          items={[argsItem({ args: json })]}
          showToolCallArgs
          thoughtsExpanded
        />,
      );
      const text = container.textContent ?? '';
      expect(text).toContain('TAIL');
      expect(text).not.toContain('ctrl+o)');
    });
  });

  it("marks only the first awaiting call with ink's ← indicator", () => {
    // ink's TrailingIndicator sits on `toolAwaitingApproval`, the first call in
    // confirming status — opentui renders only that card's dialog, so arrows on
    // every pending row would point at calls with nothing on screen to answer.
    // Ink の TrailingIndicator は `toolAwaitingApproval`（確認待ち状態の最初の呼び出し）にだけ付く。
    // opentui もそのカードのダイアログだけを描くので、承認待ちの全行に矢印を付けると、
    // 画面上に応答手段のない呼び出しまで指してしまう。
    const { container } = render(
      <OpenTuiTranscriptView
        awaitingCallId="t1"
        items={[
          toolItem({ description: 'echo one', confirm: 'pending' }),
          toolItem({
            id: 't2',
            description: 'echo two',
            confirm: 'pending',
          }),
        ]}
      />,
    );
    const text = container.textContent ?? '';
    expect(text.split('←')).toHaveLength(2);
    expect(text.indexOf('←')).toBeLessThan(text.indexOf('echo two'));
  });

  it('marks the awaiting call the queue names, not the first pending row', () => {
    // A PreToolUse `ask` hook re-arms a call that already left the queue: it is
    // appended behind the call still waiting, while its own card goes back to
    // pending where it sits in the transcript. The dialog on screen is the
    // queue's head, so that is the card carrying the arrow.
    //
    // 日本語
    // PreToolUse フックが `ask`（ユーザーに確認）を返すと、既にキューを抜けた呼び出しが再び確認待ちに戻る:
    // それはまだ待っている呼び出しの後ろに追加される一方、そのカード自体はトランスクリプト上の元の位置で
    // pending に戻る。画面上のダイアログはキューの先頭のものなので、矢印を付けるのはそのカードである。
    // 【補足】つまり「最初の pending 行」ではなく awaitingCallId が指すカードに矢印を付けること。
    const { container } = render(
      <OpenTuiTranscriptView
        awaitingCallId="t2"
        items={[
          toolItem({ description: 'echo one', confirm: 'pending' }),
          toolItem({
            id: 't2',
            description: 'echo two',
            confirm: 'pending',
          }),
        ]}
      />,
    );
    const text = container.textContent ?? '';
    expect(text.split('←')).toHaveLength(2);
    expect(text.indexOf('←')).toBeGreaterThan(text.indexOf('echo two'));
  });

  it('draws no arrow on a card whose call has finished', () => {
    // The marker needs the card to be a pending, unfinished tool row, not only
    // the one the queue names: a call that has already run draws no arrow even
    // while its card still reads pending. Every other case here leaves `done`
    // at the helper's false, so this is that term's only witness.
    //
    // 日本語
    // 矢印を付けるには、キューが指す呼び出しであるだけでなく、カードが「承認待ちかつ未完了の
    // ツール行」である必要がある: 既に実行済みの呼び出しには、カードが pending と表示していても矢印を付けない。
    // 他のケースはすべて `done` をヘルパーの既定値 false のままにしているので、この条件を検証するのはここだけ。
    const { container } = render(
      <OpenTuiTranscriptView
        awaitingCallId="t1"
        items={[
          toolItem({
            description: 'echo done',
            confirm: 'pending',
            done: true,
          }),
        ]}
      />,
    );
    expect(container.textContent).not.toContain('←');
    expect(container.textContent).toContain('echo done');
  });

  // 【補足】カード見出しではツール名だけを太字（data-attributes='1'）にし、ステータス記号は
  // Ink と同じ通常の太さ（'0'）のままにすること。
  it('bolds only the tool name, leaving the status glyph at ink’s weight', () => {
    const { container } = render(
      <OpenTuiTranscriptView items={[toolItem({ tool: 'custom-tool' })]} />,
    );
    const name = [...container.querySelectorAll('span')]
      .filter((row) => (row.textContent ?? '').includes('custom-tool'))
      .pop();
    expect(name).toBeDefined();
    const glyph = name
      ?.closest('div[data-direction="row"]')
      ?.querySelector('div > span');
    expect(glyph?.textContent?.trim()).not.toBe('');
    expect(glyph?.getAttribute('data-attributes')).toBe('0');
    expect(name?.getAttribute('data-attributes')).toBe('1');
  });

  // 【補足】サブエージェントの要約行を Ink と同じ 3 つの部分（緑の記号・太字の接頭辞・薄い色の残り）で描くこと。
  it('paints the subagent summary as ink’s three runs', () => {
    const { container } = render(
      <OpenTuiTranscriptView
        items={[
          toolItem({
            output: '',
            subagentSummary: {
              glyph: '✔',
              tone: 'success',
              prefix: 'reviewer: ',
              rest: 'check imports · 5 tools',
            },
          }),
        ]}
      />,
    );
    const spans = [...container.querySelectorAll('span')];
    const glyph = spans.find((row) => (row.textContent ?? '').trim() === '✔');
    expect(glyph?.getAttribute('data-fg')).toBe(C.green);
    expect(glyph?.getAttribute('data-attributes')).toBeNull();
    const prefix = spans.find((row) =>
      (row.textContent ?? '').includes('reviewer:'),
    );
    expect(prefix?.getAttribute('data-fg')).toBe(C.text);
    expect(prefix?.getAttribute('data-attributes')).toBe('1');
    const rest = spans.find((row) =>
      (row.textContent ?? '').includes('check imports'),
    );
    expect(rest?.getAttribute('data-fg')).toBe(C.dim);
  });

  // 【補足】ユーザーが `!` で実行したシェルコマンド行は Ink と同じく `$ ` を前に付ける。
  it('renders the ! shell row with the ink $ prefix', () => {
    const { container } = render(
      <OpenTuiTranscriptView
        items={[{ kind: 'user-shell', id: 's1', text: 'git status' }]}
      />,
    );
    expect(container.textContent).toContain('$ git status');
  });

  // 【補足】エラーは「✕ メッセージ (ヒント)」の 1 行で表示する（Ink と同じ）。
  it('renders an error on one row with ink’s inline parenthesised hint', () => {
    const { container } = render(
      <OpenTuiTranscriptView
        items={[
          {
            kind: 'error',
            id: 'e1',
            text: 'Model not found',
            hint: 'try /model',
          },
        ]}
      />,
    );
    expect(container.textContent).toContain('✕ Model not found (try /model)');
  });

  // 【補足】UI 言語が中国語でも、成功したツールの出力に偶然クォータ超過メッセージと同じ英文が含まれていたら、
  // それを翻訳（置き換え）せずにそのまま表示すること。ツール出力はユーザーのデータであり、
  // エラーメッセージの翻訳処理を誤って適用してはならない。
  it.each([
    ['run_shell_command', 'zh'],
    ['read_file', 'zh'],
    ['run_shell_command', 'zh-TW'],
    ['read_file', 'zh-TW'],
  ])(
    'preserves literal successful %s output under %s',
    async (tool, language) => {
      const { setLanguageAsync } = await import('../../i18n/index.js');
      await setLanguageAsync(language);
      const literal =
        "You've used up your weekly credits. Please try again after the reset.";
      const view = render(
        <OpenTuiTranscriptView
          thoughtsExpanded
          items={[
            toolItem({
              tool,
              done: true,
              success: true,
              output: literal,
              detailedDisplay: tool === 'read_file' ? literal : undefined,
            }),
          ]}
        />,
      );
      try {
        expect(view.container.textContent).toContain(literal);
        expect(view.container.textContent).not.toContain('周额度已用完');
        expect(view.container.textContent).not.toContain('週額度已用完');
      } finally {
        view.unmount();
        await setLanguageAsync('en');
      }
    },
  );

  // 【補足】本物のクォータ超過（402）エラーは、共通の parseAndFormatApiError() を通して
  // 中国語に翻訳された文言で表示されること。finally で言語を英語に戻し、他のテストに影響させない。
  it('renders the shared quota message in Chinese in OpenTUI', async () => {
    const { parseAndFormatApiError } = await import(
      '@qwen-code/qwen-code-core/utils/errorParsing.js'
    );
    const { initializeI18n, setLanguageAsync, t } = await import(
      '../../i18n/index.js'
    );
    await initializeI18n('zh');
    try {
      const { container } = render(
        <OpenTuiTranscriptView
          items={[
            {
              kind: 'error',
              id: 'quota',
              text: parseAndFormatApiError(
                {
                  message: 'quota fallback',
                  status: 402,
                  subscriptionQuota: {
                    type: 'subscription_quota',
                    memberType: 'pro',
                    resetAt: Math.floor(Date.now() / 1000) + 3 * 3600,
                  },
                },
                undefined,
                t,
              ),
            },
          ]}
        />,
      );
      expect(container.textContent).toContain(
        '周额度已用完，预计将于3小时后恢复，请在额度恢复后重试。',
      );
    } finally {
      await setLanguageAsync('en');
    }
  });

  // 【補足】Arena（複数エージェント比較）の結果表示で、ファイル名やラベルに含まれる双方向テキスト制御文字
  // （bidi override, U+202E）を除去すること。これを残すと表示順が反転し、ファイル名を偽装できてしまう。
  it('strips bidi overrides from arena file lists and group labels (R1-26)', () => {
    const { container } = render(
      <OpenTuiTranscriptView
        items={[
          {
            kind: 'arena-session',
            id: 'a1',
            sessionStatus: 'completed',
            task: 'do it',
            totalDurationMs: 2000,
            agents: [
              {
                label: 'a\u202eX',
                status: AgentStatus.COMPLETED,
                durationMs: 1200,
                totalTokens: 10,
                inputTokens: 4,
                outputTokens: 6,
                toolCalls: 2,
                successfulToolCalls: 2,
                failedToolCalls: 0,
                rounds: 1,
                modifiedFiles: ['a\u202eb.ts'],
              },
            ],
          },
        ]}
      />,
    );
    const text = container.textContent ?? '';
    expect(text).not.toContain('\u202e');
    expect(text).toContain('b.ts');
  });

  // 【補足】完了した思考（thought）は折りたたみ時に「Thought for 12s」と所要時間を表示し、
  // 全体の展開トグル（ctrl+o, thoughtsExpanded）で本文を Markdown として表示すること。
  it('names a committed thought’s duration and opens it on the global toggle', () => {
    const items: LiveThinkingItem[] = [
      {
        kind: 'thinking',
        id: 'th1',
        text: 'INSPECTING_THE_REPOSITORY',
        done: true,
        durationMs: 12_000,
      },
    ];
    const collapsed = render(<OpenTuiTranscriptView items={items} />);
    expect(collapsed.container.textContent).toContain('Thought for 12s');
    expect(collapsed.container.querySelector('markdown')).toBeNull();
    collapsed.unmount();

    const expanded = render(
      <OpenTuiTranscriptView items={items} thoughtsExpanded />,
    );
    expect(
      expanded.container.querySelector('markdown')?.getAttribute('content'),
    ).toContain('INSPECTING_THE_REPOSITORY');
    expect(expanded.container.textContent).toContain('ctrl+o to collapse');
  });

  // 【補足】マウス追跡が無効（ui.mouseTracking=false）のときは、思考とツールカードの両方のヒントから
  // 「click」を消し、ctrl+o だけを案内すること。
  it('drops the click affordance from both hints when ui.mouseTracking is off (#172)', () => {
    const thought: LiveThinkingItem[] = [
      {
        kind: 'thinking',
        id: 'th1',
        text: 'BODY',
        done: true,
        durationMs: 12_000,
      },
    ];
    const tool = [toolItem({ description: 'echo HI', done: true })];

    const clickable = render(<OpenTuiTranscriptView items={thought} />);
    expect(clickable.container.textContent).toContain('click or ctrl+o');
    clickable.unmount();
    const toolClickable = render(
      <OpenTuiTranscriptView items={tool} showToolCallDetails={false} />,
    );
    expect(toolClickable.container.textContent).toContain('click to expand');
    toolClickable.unmount();

    // The renderer takes no pointer events in this configuration, so a hint
    // offering a click would advertise a dead affordance.
    // この構成ではレンダラーがマウスイベントを受け取らないので、クリックを促すヒントは
    // 機能しない操作を案内することになる。
    const noMouse = render(
      <OpenTuiTranscriptView items={thought} mouseTracking={false} />,
    );
    expect(noMouse.container.textContent).toContain('(ctrl+o to expand)');
    expect(noMouse.container.textContent).not.toContain('click');
    noMouse.unmount();
    const toolNoMouse = render(
      <OpenTuiTranscriptView
        items={tool}
        showToolCallDetails={false}
        mouseTracking={false}
      />,
    );
    expect(toolNoMouse.container.textContent).toContain('ctrl+o to expand');
    expect(toolNoMouse.container.textContent).not.toContain('click');
  });

  // 【補足】output.showTimestamps が有効なときだけ、アシスタントの応答行に [HH:MM:SS] の時刻を付ける。
  it('stamps the assistant row only when output.showTimestamps is on (#76)', () => {
    const items: LiveAssistantItem[] = [
      {
        kind: 'assistant',
        id: 'a1',
        text: 'ANSWER_BODY',
        streaming: false,
        timestamp: Date.UTC(2026, 8, 18, 7, 5, 9),
      },
    ];
    const stamped = render(
      <OpenTuiTranscriptView items={items} showTimestamps />,
    );
    expect(stamped.container.textContent).toMatch(/\[\d{2}:\d{2}:\d{2}\]/);
    stamped.unmount();

    const plain = render(<OpenTuiTranscriptView items={items} />);
    expect(plain.container.textContent).not.toMatch(/\[\d{2}:\d{2}:\d{2}\]/);
  });

  // 【補足】Mod（ユーザー拡張による表示の書き換え）: 完了した応答ブロックについては useModRow() に
  // 書き換えを依頼し、返ってきたテキスト（REWRITTEN_BODY）を表示すること。
  // useModRow は vi.spyOn でモックし、どの引数で呼ばれたかも検証する。
  it('draws the text the Mods rewrote for a complete reply block in the main transcript', () => {
    const modRow = vi
      .spyOn(modRowHooks, 'useModRow')
      .mockImplementation((_config, _sessionId, input) =>
        input
          ? {
              ...(input.props as ModAssistantMessageProps),
              text: 'REWRITTEN_BODY',
            }
          : undefined,
      );
    try {
      const config = {} as Config;
      const item = (streaming: boolean): LiveAssistantItem => ({
        kind: 'assistant',
        id: 'a1',
        text: 'ANSWER_BODY',
        streaming,
      });
      const content = (container: HTMLElement) =>
        container.querySelector('markdown')?.getAttribute('content');

      const done = render(
        <OpenTuiTranscriptView
          items={[item(false)]}
          modRows={{ config, sessionId: 'session-1' }}
        />,
      );
      expect(content(done.container)).toContain('REWRITTEN_BODY');
      expect(modRow).toHaveBeenLastCalledWith(config, 'session-1', {
        surface: 'terminal',
        component: 'AssistantMessage',
        requestId: 'a1',
        props: { text: 'ANSWER_BODY', isFirstOfReply: true },
      });
      done.unmount();

      // A streaming block and a view without Mod rows are not offered.
      // ストリーミング中のブロックや、Mod 行の設定（modRows）がないビューでは書き換えを依頼しない
      // （input が undefined で呼ばれる）。
      const live = render(
        <OpenTuiTranscriptView
          items={[item(true)]}
          modRows={{ config, sessionId: 'session-1' }}
        />,
      );
      expect(content(live.container)).toContain('ANSWER_BODY');
      expect(modRow).toHaveBeenLastCalledWith(config, 'session-1', undefined);
      live.unmount();
      const preview = render(<OpenTuiTranscriptView items={[item(false)]} />);
      expect(content(preview.container)).toContain('ANSWER_BODY');
      expect(modRow).toHaveBeenLastCalledWith(undefined, undefined, undefined);
    } finally {
      modRow.mockRestore();
    }
  });

  // 【補足】思考（thought）も、完了済みかつ展開表示されている場合にだけ Mod の書き換えを依頼すること。
  // 依頼時は末尾の改行を除いた本文（'THOUGHT_BODY'）を渡す。
  it('draws the text the Mods rewrote for a complete thought once it is expanded', () => {
    const modRow = vi
      .spyOn(modRowHooks, 'useModRow')
      .mockImplementation((_config, _sessionId, input) =>
        input ? { text: 'REWRITTEN_THOUGHT' } : undefined,
      );
    try {
      const config = {} as Config;
      const modRows = { config, sessionId: 'session-1' };
      const item = (done: boolean): LiveThinkingItem => ({
        kind: 'thinking',
        id: 'th1',
        text: 'THOUGHT_BODY\n',
        done,
        durationMs: 12_000,
      });
      const content = (container: HTMLElement) =>
        container.querySelector('markdown')?.getAttribute('content');

      const expanded = render(
        <OpenTuiTranscriptView
          items={[item(true)]}
          modRows={modRows}
          thoughtsExpanded
        />,
      );
      expect(content(expanded.container)).toContain('REWRITTEN_THOUGHT');
      expect(modRow).toHaveBeenLastCalledWith(
        config,
        'session-1',
        {
          surface: 'terminal',
          component: 'Thinking',
          requestId: 'th1',
          props: { text: 'THOUGHT_BODY' },
        },
        false,
      );
      expanded.unmount();

      // A collapsed or streaming thought is not offered.
      // 折りたたまれた思考や、ストリーミング中の思考には書き換えを依頼しない。
      const collapsed = render(
        <OpenTuiTranscriptView items={[item(true)]} modRows={modRows} />,
      );
      expect(collapsed.container.textContent).toContain('Thought for 12s');
      expect(modRow).toHaveBeenLastCalledWith(
        config,
        'session-1',
        undefined,
        false,
      );
      collapsed.unmount();
      const live = render(
        <OpenTuiTranscriptView
          items={[item(false)]}
          modRows={modRows}
          thoughtsExpanded
        />,
      );
      expect(content(live.container)).toContain('THOUGHT_BODY');
      expect(modRow).toHaveBeenLastCalledWith(
        config,
        'session-1',
        undefined,
        false,
      );
    } finally {
      modRow.mockRestore();
    }
  });

  // 【補足】1 つの応答が思考を挟んで複数ブロックに分かれる場合、Mod に渡す isFirstOfReply は
  // 最初のブロックだけ true になること。ライブ（ストリーム中のイベント）と再生（履歴の投影）の
  // 両方の経路で同じ結果になることを it.each で確認する。
  it.each<[string, OpenTuiStreamEvent[]]>([
    [
      'live',
      [
        { type: 'user', text: 'Prompt' },
        { type: 'text', delta: 'Opening block' },
        { type: 'thinking', delta: 'Thought' },
        { type: 'thinking-end' },
        { type: 'text', delta: 'Continuation block' },
        { type: 'done' },
      ],
    ],
    [
      'replayed',
      projectHistoryToStreamEvents(
        [
          { id: 1, type: 'gemini', text: 'Opening block' },
          { id: 2, type: 'gemini_content', text: 'Continuation block' },
        ],
        {},
      ),
    ],
  ])('marks only the first block of a %s reply', (_mode, events) => {
    const items = events.reduce<readonly LiveHistoryItem[]>(foldLiveEvent, []);
    const modRow = vi
      .spyOn(modRowHooks, 'useModRow')
      .mockReturnValue(undefined);
    try {
      render(
        <OpenTuiTranscriptView
          items={items}
          modRows={{ config: {} as Config, sessionId: 'session-1' }}
        />,
      );
      // The collapsed thought between the blocks is not offered.
      // ブロック間の折りたたまれた思考は書き換え対象にしない。
      const replyRows = modRow.mock.calls.filter(
        ([, , input]) => input !== undefined,
      );
      expect(replyRows.map(([, , input]) => input?.props)).toEqual([
        { text: 'Opening block', isFirstOfReply: true },
        { text: 'Continuation block', isFirstOfReply: false },
      ]);
    } finally {
      modRow.mockRestore();
    }
  });

  // 【補足】画像を含む応答で、画像の区切りとして入る空白だけのテキストブロック（'\n'）は
  // Mod の書き換え対象にせず、意味のあるキャプションだけを渡すこと（ライブ/再生の両経路）。
  const inlineImage = { mimeType: 'image/png', data: 'aGVsbG8=' };
  const caption = '  Image caption\n';

  it.each<[string, OpenTuiStreamEvent[]]>([
    [
      'live',
      [
        { type: 'image', ...inlineImage },
        { type: 'text', delta: '\n' },
        { type: 'image', ...inlineImage },
        { type: 'text', delta: caption },
        { type: 'done' },
      ],
    ],
    [
      'replayed',
      projectHistoryToStreamEvents(
        [
          { id: 1, type: 'gemini', text: '', images: [inlineImage] },
          { id: 2, type: 'gemini_content', text: '\n' },
          { id: 3, type: 'gemini_content', text: '', images: [inlineImage] },
          { id: 4, type: 'gemini_content', text: caption },
        ],
        {},
      ),
    ],
  ])('skips blank image separators in %s replies', (_mode, events) => {
    const items = events.reduce<readonly LiveHistoryItem[]>(foldLiveEvent, []);
    const modRow = vi
      .spyOn(modRowHooks, 'useModRow')
      .mockReturnValue(undefined);
    try {
      render(
        <OpenTuiTranscriptView
          items={items}
          modRows={{ config: {} as Config, sessionId: 'session-1' }}
        />,
      );
      const inputs = modRow.mock.calls
        .map(([, , input]) => input)
        .filter((input) => input !== undefined);
      expect(inputs.map((input) => input.props)).toEqual([
        { text: caption, isFirstOfReply: false },
      ]);
    } finally {
      modRow.mockRestore();
    }
  });

  it('remounts the assistant row when the stamp setting flips (#170)', () => {
    // `output.showTimestamps` is dialog-settable and needs no restart, so an
    // already-mounted row switches shape mid-session. The two shapes differ,
    // and this renderer never clears a prop a re-render drops, so they have to
    // remount rather than reuse: the stamped branch's second child would
    // otherwise keep the flexGrow the unstamped one gave it.
    //
    // 日本語
    // `output.showTimestamps` は設定ダイアログから変更でき再起動も不要なので、既にマウント済みの行が
    // セッション途中で形を変える。2 つの形は異なり、このレンダラーは再描画で消えた prop をクリアしないため、
    // 再利用ではなく再マウントしなければならない: さもないと時刻付きの分岐の 2 番目の子要素が、
    // 時刻なしの分岐で与えられた flexGrow を持ち続けてしまう。
    // 【補足】そのため、切り替え後は元の DOM 要素が切り離されている（isConnected=false）ことを確認する。
    const items: LiveAssistantItem[] = [
      {
        kind: 'assistant',
        id: 'a1',
        text: 'ANSWER_BODY',
        streaming: false,
        timestamp: Date.UTC(2026, 8, 18, 7, 5, 9),
      },
    ];
    const { container, rerender } = render(
      <OpenTuiTranscriptView items={items} />,
    );
    const bare = container.querySelector('[data-direction="row"]');
    expect(bare?.querySelector('markdown')?.getAttribute('content')).toContain(
      'ANSWER_BODY',
    );

    rerender(<OpenTuiTranscriptView items={items} showTimestamps />);
    expect(bare?.isConnected).toBe(false);
    expect(container.textContent).toMatch(/\[\d{2}:\d{2}:\d{2}\]/);
    expect(
      container.querySelector('markdown')?.getAttribute('content'),
    ).toContain('ANSWER_BODY');
  });

  it('gives the row glyph a structural gap, not a trailing space (#188)', () => {
    // A space inside the glyph's own text node is squeezed out as soon as the
    // sibling needs the full width, so a long wrapped answer printed as
    // `◆︎Answer`. Only a fixed-width box keeps the column.
    // 記号自身のテキストノードに含めた空白は、隣の要素が全幅を必要とした途端に詰められてしまい、
    // 折り返される長い回答が `◆︎Answer` のように表示された。列を確保できるのは固定幅（width=2）の box だけ。
    const rows = render(
      <OpenTuiTranscriptView
        items={[
          { kind: 'user', id: 'u1', text: 'QUESTION_BODY' },
          {
            kind: 'assistant',
            id: 'a1',
            text: 'ANSWER_BODY',
            streaming: false,
          },
        ]}
      />,
    );
    const glyphBoxes = rows.container.querySelectorAll('[data-width="2"]');
    expect(glyphBoxes).toHaveLength(2);
    for (const box of glyphBoxes) {
      const glyph = box.firstElementChild;
      expect(glyph?.textContent).toMatch(/^\S{1,2}$/u);
      expect(glyph?.parentElement).toBe(box);
    }
    expect(rows.container.textContent).toContain('QUESTION_BODY');
    expect(
      rows.container.querySelector('markdown')?.getAttribute('content'),
    ).toContain('ANSWER_BODY');
  });

  // 【補足】ui.showToolCallDetails=false なら完了したツールカードを折りたたみ（説明文を隠し
  // 「click to expand」を表示）、既定ではそのまま詳細を表示すること。
  it('collapses a settled tool card when ui.showToolCallDetails is false (#85)', () => {
    const items = [
      toolItem({
        tool: 'mcp__fs__write_file',
        description: '{"path":"/x","content":"SECRET_PAYLOAD"}',
        done: true,
      }),
    ];
    const collapsed = render(
      <OpenTuiTranscriptView items={items} showToolCallDetails={false} />,
    );
    expect(collapsed.container.textContent).not.toContain('SECRET_PAYLOAD');
    expect(collapsed.container.textContent).toContain('click to expand');
    collapsed.unmount();

    const detailed = render(<OpenTuiTranscriptView items={items} />);
    expect(detailed.container.textContent).toContain('SECRET_PAYLOAD');
    expect(detailed.container.textContent).not.toContain('click to expand');
  });

  it('keeps the header row element when ctrl+O opens a collapsed card (#167)', () => {
    // @opentui/react never clears a prop a re-render drops, so a collapsed
    // branch of its own shape reconciled its glyph box onto the expanded
    // header row and left width=2 stuck on it: the terminal drew `✓ S` and
    // lost the description. One tree shape for both states is the fix, and
    // element identity across the toggle is what pins it.
    //
    // 日本語
    // @opentui/react は再描画で消えた prop をクリアしないため、折りたたみ時に独自の形を持つ分岐が
    // 記号用 box を展開時の見出し行に照合（reconcile）してしまい、width=2 がそこに残った:
    // 端末には `✓ S` とだけ描かれ説明文が失われた。修正は両状態で同じツリー形状を使うことで、
    // トグル前後で要素が同一であること（element identity）を検証してそれを固定する。
    const items = [toolItem({ description: 'echo ACCEPT_MARKER', done: true })];
    const { container, rerender } = render(
      <OpenTuiTranscriptView
        items={items}
        showToolCallDetails={false}
        thoughtsExpanded={false}
      />,
    );
    const headerOf = (label: string) => {
      const span = [...container.querySelectorAll('span')].find((el) =>
        (el.textContent ?? '').includes(label),
      );
      let node = span?.parentElement ?? null;
      while (node && node.dataset['direction'] !== 'row') {
        node = node.parentElement;
      }
      return node;
    };
    const collapsedHeader = headerOf('Shell');
    expect(collapsedHeader?.dataset['direction']).toBe('row');
    expect(collapsedHeader?.dataset['width']).toBeUndefined();
    expect(collapsedHeader?.textContent).toContain('click to expand');

    rerender(
      <OpenTuiTranscriptView
        items={items}
        showToolCallDetails={false}
        thoughtsExpanded
      />,
    );
    const expandedHeader = headerOf('Shell');
    expect(expandedHeader).toBe(collapsedHeader);
    expect(expandedHeader?.dataset['width']).toBeUndefined();
    expect(expandedHeader?.textContent).toContain('echo ACCEPT_MARKER');
    expect(expandedHeader?.textContent).not.toContain('click to expand');
    // The glyph box is the only child that ever carries a width.
    // width を持つ子要素は記号用の box だけである。
    expect(expandedHeader?.querySelectorAll('[data-width]')).toHaveLength(1);
  });

  it('keeps a card that still needs an answer open with details off (#85)', () => {
    // ink's CollapsibleToolGroupMessage never collapses a call while it is
    // waiting: the card is the only surface carrying the payload being approved.
    // Ink の CollapsibleToolGroupMessage は承認待ちの呼び出しを決して折りたたまない:
    // 承認対象のペイロードを表示しているのはカードだけだからである。
    const { container } = render(
      <OpenTuiTranscriptView
        awaitingCallId="t1"
        showToolCallDetails={false}
        items={[
          toolItem({
            tool: 'mcp__fs__write_file',
            description: '{"path":"/x","content":"SECRET_PAYLOAD"}',
            confirm: 'pending',
          }),
        ]}
      />,
    );
    expect(container.textContent).toContain('SECRET_PAYLOAD');
    expect(container.textContent).not.toContain('click to expand');
  });
});

/**
 * Windowing regression guard for the blank-screen bug: a session long enough to
 * exhaust the process's native TextBuffer allocations must not mount every item.
 * Without a scroll host (jsdom has none) the window is bottom-anchored and sized
 * from `availableTerminalHeight`, so the tail is what shows.
 *
 * 日本語
 * 画面が真っ白になる不具合に対するウィンドウ化の回帰防止テスト: プロセスのネイティブ TextBuffer の
 * 確保数を使い果たすほど長いセッションでも、全項目をマウントしてはならない。スクロールホストがない場合
 * （jsdom にはない）、ウィンドウは末尾基準で `availableTerminalHeight` から大きさが決まるので、末尾が表示される。
 */
describe('OpenTuiTranscriptView windowing', () => {
  const longSession = Array.from({ length: 2000 }, (_, index) => ({
    kind: 'user' as const,
    id: `u${index}`,
    text: `TURN_${String(index).padStart(4, '0')}`,
  }));

  // 【補足】2000 ターンのセッションでも末尾だけをマウントし、DOM 要素数が上限（400）未満に収まること。
  it('mounts only the tail of a long session', () => {
    const { container } = render(
      <OpenTuiTranscriptView
        items={longSession}
        availableTerminalHeight={24}
      />,
    );
    expect(container.textContent).toContain('TURN_1999');
    expect(container.textContent).not.toContain('TURN_0000');
    expect(container.querySelectorAll('div').length).toBeLessThan(400);
  });

  // 【補足】initialAnchor="top"（先頭基準。セッションのプレビューなど）なら先頭側をマウントする。
  it('mounts the head of a top-anchored pane', () => {
    const { container } = render(
      <OpenTuiTranscriptView
        items={longSession}
        availableTerminalHeight={24}
        initialAnchor="top"
      />,
    );
    expect(container.textContent).toContain('TURN_0000');
    expect(container.textContent).not.toContain('TURN_1999');
    expect(container.querySelectorAll('div').length).toBeLessThan(400);
  });

  it('re-seeds a host-less pane when the terminal height changes', () => {
    // The session preview has no scroll host to report a viewport, so the height
    // prop is the only source — and seeding it once at mount left the window
    // sized for the old terminal after a resize.
    // セッションのプレビューにはビューポートを報告するスクロールホストがないので、高さの prop が唯一の
    // 情報源になる — マウント時に一度だけ初期化していたため、リサイズ後もウィンドウが古い端末の大きさのままだった。
    const mountedCount = (container: HTMLElement) =>
      [...(container.textContent ?? '').matchAll(/TURN_\d+/g)].length;
    const view = render(
      <OpenTuiTranscriptView
        items={longSession}
        availableTerminalHeight={24}
        initialAnchor="top"
      />,
    );
    const at24 = mountedCount(view.container);
    view.rerender(
      <OpenTuiTranscriptView
        items={longSession}
        availableTerminalHeight={60}
        initialAnchor="top"
      />,
    );
    expect(mountedCount(view.container)).toBeGreaterThan(at24);
  });

  it('measures real heights in a host-less pane', () => {
    // The session preview mounts outside the shell's scrollbox, so there is no
    // host to sync a window from — but the turns it does mount are laid out,
    // and a frame that skipped measuring them would leave the pane sized from
    // estimates for its whole life.
    // セッションのプレビューはシェルの scrollbox の外にマウントされるため、ウィンドウを同期する元の
    // ホストがない — それでもマウントしたターンはレイアウトされるので、フレームでそれらの高さ計測を
    // 省くと、ペインはずっと見積もり値で大きさを決めたままになってしまう。
    // 【補足】ここでは全ターンを実際は 1 行と見せかけ、計測後により多くのターンがマウントされることを確認する。
    const view = render(
      <OpenTuiTranscriptView
        items={longSession}
        availableTerminalHeight={24}
        initialAnchor="top"
      />,
    );
    const mountedCount = () =>
      [...(view.container.textContent ?? '').matchAll(/TURN_\d+/g)].length;
    const atEstimate = mountedCount();
    act(() => {
      const root = view.container.firstElementChild as Element;
      for (const el of root.children) {
        // A one-row turn: Yoga computes the margin row alone, and the reported
        // height is clamped to 1 whether or not anything was laid out.
        // 1 行のターン: Yoga（レイアウトエンジン）はマージンの行だけを計算し、報告される height は
        // 何かがレイアウトされたかどうかに関係なく最低 1 に切り上げられる。
        Object.defineProperty(el, 'height', { value: 1, configurable: true });
        Object.defineProperty(el, 'yogaNode', {
          value: { getComputedHeight: () => 0 },
          configurable: true,
        });
      }
      mocks.renderer.emit('frame');
    });
    expect(mountedCount()).toBeGreaterThan(atEstimate);
  });
});

/**
 * The frame-driven half of the windowing, against a stand-in scroll host.
 *
 * jsdom has no renderables, so the host the view walks up to (`scrollTop`,
 * `content`, `viewport`, `verticalScrollBar`) and the laid-out tree it reads
 * back (`parent`, `getChildren()`, `height`) are installed on the DOM nodes the
 * JSX mock produces. A re-render replaces the item nodes, so the tree is
 * re-installed before every frame — which is also what makes the heights below
 * live: `rows[index]` is read at measure time, not at mount time.
 *
 * 日本語
 * ウィンドウ化のうちフレーム駆動の部分を、代用のスクロールホストに対して検証する。
 *
 * jsdom には Renderable が存在しないので、ビューが親方向にたどって見つけるホスト（`scrollTop`、
 * `content`、`viewport`、`verticalScrollBar`）と、ビューが読み返すレイアウト済みツリー
 * （`parent`、`getChildren()`、`height`）を、JSX モックが生成した DOM ノードに取り付ける。
 * 再描画で項目ノードは置き換わるので、ツリーはフレームのたびに取り付け直す — これにより下の高さも
 * 「生きた値」になる: `rows[index]` はマウント時ではなく計測時に読まれる。
 * 【補足】ヘルパー mountHosted()（この describe の後半で定義）がその仕組みをまとめている。
 */
describe('OpenTuiTranscriptView scroll host', () => {
  const session = Array.from({ length: 2000 }, (_, index) => ({
    kind: 'user' as const,
    id: `u${index}`,
    text: `TURN_${String(index).padStart(4, '0')}`,
  }));

  // 【補足】スクリーンリーダーモードでも、先頭・中間・最新のどの位置へジャンプしても該当ターンが
  // マウントされ、かつマウント数は常に MAX_MOUNTED_ITEMS 以下に保たれること。
  it('keeps screen-reader first, middle and latest windows reachable without mounting the full model', () => {
    const view = mountHosted({
      rows: Array.from({ length: session.length }, () => 2),
      screenReader: true,
    });
    const mounted = () =>
      view.container.querySelectorAll('[data-id^="screen-reader-item-"]')
        .length;
    try {
      expect(mounted()).toBeLessThanOrEqual(MAX_MOUNTED_ITEMS);
      expect(view.container.textContent).toContain('TURN_1999');
      view.host.scrollTop = Math.max(
        0,
        view.host.scrollHeight - view.host.viewport.height,
      );
      view.frame();
      expect(view.scrollListeners()).toBe(1);
      expect(view.container.textContent).toContain('TURN_1999');
      view.jump(0);
      expect(mounted()).toBeLessThanOrEqual(MAX_MOUNTED_ITEMS);
      expect(view.container.textContent).toContain('TURN_0000');
      view.jump(3000);
      expect(mounted()).toBeLessThanOrEqual(MAX_MOUNTED_ITEMS);
      expect(view.container.textContent).toContain('TURN_1000');
      expect(view.container.textContent).toContain('History items');
      view.jump(Number.MAX_SAFE_INTEGER);
      expect(mounted()).toBeLessThanOrEqual(MAX_MOUNTED_ITEMS);
      expect(view.container.textContent).toContain('TURN_1999');
      expect(session).toHaveLength(2000);
    } finally {
      view.unmount();
    }
  });

  // 【補足】スクリーンリーダーに読み上げる範囲は、オーバースキャンを含むマウント範囲ではなく、
  // 実際に画面に見えている範囲であること。
  it('announces the visible span rather than the mounted overscan window', () => {
    const view = mountHosted({
      rows: Array.from({ length: session.length }, () => 2),
      screenReader: true,
    });
    try {
      view.frame();
      view.jump(3000);
      view.frame();
      const visible = view
        .visibleLines()
        .map((line) => /TURN_(\d+)/.exec(line))
        .filter((match): match is RegExpExecArray => match !== null)
        .map((match) => Number(match[1]));
      expect(visible.length).toBeGreaterThan(0);
      expect(view.container.textContent).toContain('History items');
      expect(
        view.container.querySelector('[data-id="screen-reader-history-window"]')
          ?.textContent,
      ).toBe(
        `History items ${visible[0] + 1}-${visible.at(-1)! + 1} of ${session.length}`,
      );
      expect(visible.length).toBeLessThan(
        view.container.querySelectorAll('[data-id^="screen-reader-item-"]')
          .length,
      );
    } finally {
      view.unmount();
    }
  });

  // 【補足】スクリーンリーダー用の範囲表示（History items X-Y of N）が、ヘルプ文の折り返し行数
  // （幅 76 なら 2 行、80 なら 1 行）を考慮した上で、実際にビューポートに収まる範囲を示すこと。
  it.each([76, 80])(
    'announces the range that fits the viewport at a %i-column content budget',
    (width) => {
      // A zero-margin kind: the row model charges the laid-out box plus its
      // margin, so one row is what the model and the paint agree on.
      // マージンのない種類（info）を使う: 行モデルはレイアウト済みの box にマージンを加えて数えるので、
      // 1 行ならモデルと実際の描画が一致する。
      const items = Array.from({ length: 40 }, (_, index) => ({
        kind: 'info' as const,
        id: `u${index}`,
        text: `TURN_${String(index).padStart(4, '0')}`,
      }));
      // The shell hands the view its content budget: the terminal width less
      // the root's own two-column margins. The 77-character help sentence
      // paints two rows at 76 columns and one at 80.
      // シェルはビューにコンテンツ幅の予算（端末幅からルート自身の左右 2 桁のマージンを引いたもの）を渡す。
      // 77 文字のヘルプ文は 76 桁では 2 行、80 桁では 1 行で描かれる。
      const help =
        'Shift+Up/Down or PageUp/Down to read history; Ctrl+Home/End for first/latest.';
      const view = mountHosted({
        items,
        rows: Array.from({ length: items.length }, () => 1),
        screenReader: true,
        viewportRows: 10,
        width,
        itemRows: (text) =>
          /TURN_\d+/.test(text)
            ? 1
            : text.startsWith('History items')
              ? 1
              : text === help
                ? wrappedRows(help, width)
                : undefined,
      });
      try {
        // Measure every turn so the row table is uniform, as a settled
        // session's is, then rest on the shell's bottom pin.
        // 全ターンを計測して行数表を（落ち着いたセッションと同じく）均一にし、その後シェルの末尾追従位置に置く。
        view.jump(0);
        view.frame();
        view.jump(Number.MAX_SAFE_INTEGER);
        view.frame();
        expect(
          view.container.querySelector('[data-id="screen-reader-history-help"]')
            ?.textContent,
        ).toBe(help);
        // Where the pin actually rests: the scroll content carries the trailing
        // rows below the last item, so the viewport starts that many rows down.
        // 末尾追従が実際に止まる位置: スクロール内容には最後の項目の下に続く行（trailing rows）が含まれるので、
        // ビューポートはその行数分だけ下から始まる。
        view.host.scrollTop =
          view.host.scrollHeight - view.host.viewport.height;
        const visible = view
          .visibleLines()
          .map((line) => /TURN_(\d+)/.exec(line))
          .filter((match): match is RegExpExecArray => match !== null)
          .map((match) => Number(match[1]));
        expect(visible.length).toBeGreaterThan(0);
        expect(
          view.container.querySelector(
            '[data-id="screen-reader-history-window"]',
          )?.textContent,
        ).toBe(
          `History items ${visible[0] + 1}-${visible.at(-1)! + 1} of ${items.length}`,
        );
      } finally {
        view.unmount();
      }
    },
  );

  // 【補足】通常（グラフィカル）モードでは、スクロールで「見える範囲」だけが変わりマウント範囲や
  // スペーサーが変わらない場合、再描画を一切起こさないこと（mocks.renders() が 0）。
  // 見える範囲はスクリーンリーダーモードでしか使わないので、そのための再描画は無駄なコストになる。
  it('does not re-render the mounted slice for a span-only scroll step outside screen-reader mode', () => {
    const items = Array.from({ length: 40 }, (_, index) => ({
      kind: 'user' as const,
      id: `u${index}`,
      text: `TURN_${String(index).padStart(4, '0')}`,
    }));
    const rows = Array.from({ length: 40 }, () => 4);
    const view = mountHosted({ items, rows });
    try {
      view.frame();
      // Walk the whole transcript so every turn is measured and the row table
      // is uniform, as a settled session's is.
      // トランスクリプト全体を走査して全ターンを計測し、落ち着いたセッションと同じく行数表を均一にする。
      for (let top = 0; top <= 176; top += 4) {
        view.jump(top);
        view.frame();
      }
      // Five rows a turn does not divide the 24-row overscan, so some one-row
      // steps move the visible span while the mounted slice stays put. Each of
      // those steps must cost nothing: graphical mode never reads the span.
      // 1 ターン 5 行（4 行 + マージン 1 行）は 24 行のオーバースキャンを割り切れないので、1 行ずつの
      // スクロールの一部は、マウント範囲を変えずに見える範囲だけを動かす。そうしたステップのコストは
      // ゼロでなければならない: グラフィカルモードは見える範囲を一切読まないからである。
      let spanOnlySteps = 0;
      for (let top = 60; top < 150; top++) {
        view.jump(top);
        view.frame();
        const mounted = view.mounted().join();
        const spacers = JSON.stringify(view.spacers());
        mocks.resetRenders();
        view.jump(top + 1);
        if (
          view.mounted().join() !== mounted ||
          JSON.stringify(view.spacers()) !== spacers
        )
          continue;
        spanOnlySteps++;
        expect(mocks.renders()).toBe(0);
      }
      expect(spanOnlySteps).toBeGreaterThan(0);
    } finally {
      view.unmount();
    }
  });

  // 【補足】代用スクロールホスト付きで OpenTuiTranscriptView をマウントするテスト用ヘルパー。
  // 仕組み:
  //   1. 通常どおり render() し、DOM ノードに Renderable 相当のプロパティ（parent, y, height, yogaNode）を
  //      Object.defineProperty で後付けする（install）。ビューはそれを使って高さ計測やホスト探索を行う。
  //   2. host オブジェクトが scrollbox の代役（scrollTop, content, viewport, verticalScrollBar）を務める。
  //   3. frame() はレンダラーの 'frame' イベント（レイアウト完了）を、jump() はスクロールバーの
  //      'change' イベント（トラッククリックやつまみのドラッグ）を発火する。
  //   4. mounted()/spacers()/visibleLines() で、どのターンがマウントされ・どれだけ余白があり・
  //      何が見えているかを観察する。
  function mountHosted(opts: {
    /** Rows each turn's box is laid out at. `0` means laid out empty: Yoga
     *  computes 0 while the reported height is clamped to 1.
     *  （各ターンの box がレイアウトされる行数。`0` は空でレイアウトされたことを表す:
     *  Yoga の計算値は 0 だが、報告される height は 1 に切り上げられる） */
    rows: number[];
    items?: readonly LiveHistoryItem[];
    viewportRows?: number;
    /** The height prop, deliberately separate from the host's own viewport. （高さの prop。ホスト自身のビューポートとは意図的に別の値にしている） */
    propRows?: number;
    width?: number;
    screenReader?: boolean;
    thoughtsExpanded?: boolean;
    modRows?: TranscriptViewProps['modRows'];
    itemRows?: (text: string) => number | undefined;
  }) {
    let width = opts.width ?? 100;
    let thoughtsExpanded = opts.thoughtsExpanded ?? false;
    const rows = opts.rows;
    let items = opts.items ?? session;
    let viewportRows = opts.viewportRows ?? 24;
    const propRows = opts.propRows ?? viewportRows;
    const view = render(
      <OpenTuiTranscriptView
        items={items}
        screenReader={opts.screenReader}
        availableWidth={width}
        availableTerminalHeight={propRows}
        thoughtsExpanded={thoughtsExpanded}
        modRows={opts.modRows}
      />,
    );

    const changed = new Set<() => void>();
    /** The transcript sits two rows into a scroll content whose absolute `y`
     *  carries the scroll translation, so neither operand of the offset the
     *  view subtracts is zero and neither is the other.
     *  （トランスクリプトは、絶対座標 `y` にスクロールの移動量を含むスクロール内容の 2 行下に置かれる。
     *  そのため、ビューが引き算するオフセットの両項はどちらも 0 ではなく、互いに等しくもない
     *  — 引き算の取り違えをテストで検出できるようにするため） */
    const CONTENT_BASE = 5;
    const TRANSCRIPT_OFFSET = 2;
    /** The rows a direct child of the transcript root paints: a spacer reports
     *  its `height` prop, an item box reports what Yoga laid out plus a margin
     *  row. The margin is modelled as one row for every turn; a `tool` or
     *  `task` card carries none, so `scrollHeight` over-counts those by one.
     *  Only the sticky guard reads it, and only against the tail.
     *  （トランスクリプトのルート直下の子要素が描く行数: スペーサーは `height` prop を報告し、項目の box は
     *  Yoga がレイアウトした行数にマージン 1 行を加えたものを報告する。マージンは全ターン 1 行としてモデル化するが、
     *  `tool`/`task` カードには実際はマージンがないので、`scrollHeight` はそれらを 1 行多く数える。
     *  これを読むのは末尾追従の判定（sticky guard）だけで、それも末尾に対してだけである） */
    const paintedRows = (el: Element) => {
      if (el.hasAttribute('data-height')) {
        return Number(el.getAttribute('data-height'));
      }
      const controlled = opts.itemRows?.(el.textContent ?? '');
      if (controlled !== undefined) return controlled;
      const turn = /TURN_(\d+)/.exec(el.textContent ?? '');
      return turn ? (rows[Number(turn[1])] ?? 0) + 1 : 0;
    };
    const host = {
      scrollTop: 0,
      get content() {
        return { y: CONTENT_BASE - host.scrollTop };
      },
      get scrollHeight() {
        const root = view.container.firstElementChild as Element;
        if (!root) return 0;
        let total = TRANSCRIPT_OFFSET;
        for (const el of root.children) total += paintedRows(el);
        return total;
      },
      viewport: {
        y: CONTENT_BASE,
        get height() {
          return Math.max(1, viewportRows);
        },
        yogaNode: { getComputedHeight: () => viewportRows },
      },
      verticalScrollBar: {
        on: (_event: string, fn: () => void) => void changed.add(fn),
        off: (_event: string, fn: () => void) => void changed.delete(fn),
      },
    };

    const install = () => {
      const root = view.container.firstElementChild as Element;
      /** The turn an item box stands for, or -1 for chrome the view does not
       *  measure: the root carries every turn, a spacer carries none.
       *  （項目の box が表すターン番号。ビューが計測しない枠部分なら -1:
       *  ルートは全ターンを含み、スペーサーはどのターンも含まない） */
      const turnOf = (el: Element) => {
        if (el === root || el.parentElement !== root) return -1;
        const turn = /TURN_(\d+)/.exec(el.textContent ?? '');
        return turn ? Number(turn[1]) : -1;
      };
      const walk = (el: Element, parent: unknown, offset = 0) => {
        Object.defineProperty(el, 'parent', {
          value: parent,
          configurable: true,
        });
        Object.defineProperty(el, 'y', {
          get: () => CONTENT_BASE - host.scrollTop + TRANSCRIPT_OFFSET + offset,
          configurable: true,
        });
        const turn = turnOf(el);
        const controlled =
          el.parentElement === root
            ? opts.itemRows?.(el.textContent ?? '')
            : undefined;
        const laidOut = controlled ?? (turn < 0 ? 0 : (rows[turn] ?? 0));
        // `Renderable.height` is clamped to at least one row, so a box laid out
        // empty still reports 1 while Yoga's own computed height stays 0.
        // `Renderable.height` は最低 1 行に切り上げられるので、空でレイアウトされた box も 1 を報告する一方、
        // Yoga 自身の計算高さは 0 のままになる（本物の OpenTUI の挙動を再現している）。
        Object.defineProperty(el, 'height', {
          get: () =>
            controlled === undefined && turn < 0 ? 0 : Math.max(laidOut, 1),
          configurable: true,
        });
        Object.defineProperty(el, 'yogaNode', {
          value: { getComputedHeight: () => laidOut },
          configurable: true,
        });
        let row = offset;
        for (const child of el.children) {
          walk(child, el, row + (child.hasAttribute('data-height') ? 0 : 1));
          if (el === root) row += paintedRows(child);
        }
      };
      walk(root, host);
    };
    install();

    const paint = () =>
      act(() => {
        view.rerender(
          <OpenTuiTranscriptView
            items={items}
            screenReader={opts.screenReader}
            availableWidth={width}
            availableTerminalHeight={propRows}
            thoughtsExpanded={thoughtsExpanded}
            modRows={opts.modRows}
          />,
        );
        install();
      });

    /** The ids the view has mounted, in transcript order. （ビューがマウントしたターン番号を、トランスクリプト順で返す） */
    const mounted = () =>
      [...(view.container.textContent ?? '').matchAll(/TURN_(\d+)/g)].map(
        (match) => match[1],
      );

    return {
      container: view.container,
      host,
      /** How many scroll-bar `change` subscriptions the view has installed. （ビューが登録したスクロールバー `change` 購読の数） */
      scrollListeners: () => changed.size,
      /** One renderer frame: layout is done, so heights can be measured. （レンダラーの 1 フレーム: レイアウト完了済みなので高さを計測できる） */
      frame: () =>
        act(() => {
          install();
          mocks.renderer.emit('frame');
        }),
      /** An absolute jump — a track click or a thumb drag. Fires the scroll bar
       *  without a frame, which is the only way to tell a pre-paint window
       *  update from one that waits to be sampled.
       *  （絶対位置へのジャンプ — トラックのクリックやつまみのドラッグ。フレームなしでスクロールバーを発火する。
       *  描画前のウィンドウ更新と、サンプリングを待つ更新を区別する唯一の方法である） */
      jump: (top: number) =>
        act(() => {
          host.scrollTop = top;
          for (const fn of [...changed]) fn();
        }),
      setWidth: (next: number) => {
        width = next;
        paint();
      },
      setViewportRows: (next: number) => {
        viewportRows = next;
      },
      setThoughtsExpanded: (next: boolean) => {
        thoughtsExpanded = next;
        paint();
      },
      visibleLines: () => {
        const root = view.container.firstElementChild as Element;
        let top = TRANSCRIPT_OFFSET;
        const lines: string[] = [];
        for (const element of root.children) {
          const height = paintedRows(element);
          const text = element.textContent ?? '';
          if (
            text &&
            top + height > host.scrollTop &&
            top < host.scrollTop + viewportRows
          ) {
            lines.push(text);
          }
          top += height;
        }
        return lines;
      },
      /** A new item list — what a `task-end` splice does to the transcript. （新しい項目リスト — `task-end` の削除（splice）がトランスクリプトに起こすこと） */
      setItems: (next: readonly LiveHistoryItem[]) => {
        items = next;
        paint();
      },
      mounted,
      /** The top and bottom spacer heights the window is padding with. （ウィンドウが詰め物として使う上下スペーサーの高さ） */
      spacers: () => {
        const root = view.container.firstElementChild as Element;
        const kids = [...root.children];
        const at = (el: Element | undefined) =>
          el ? Number(el.getAttribute('data-height') ?? -1) : -1;
        return { top: at(kids[0]), bottom: at(kids.at(-1)) };
      },
      unmount: () => act(() => view.unmount()),
    };
  }

  // 【補足】展開された思考（thought）の Mod 書き換え購読（watchRow）は、レイアウトの結果として
  // 実際にビューポート内に入ったときに初めて開始し、外に出たら解除（release）すること。
  // スクロールイベントだけ（レイアウト前）や、ビューポートが 0 行のときには購読しない。
  // getInteractiveModSession は vi.spyOn でモックし、watchRow が呼ばれたかで判定する。
  it('watches an expanded thought only after layout puts it in the viewport', async () => {
    const rewrite = { text: 'REWRITTEN_THOUGHT' };
    let answered = false;
    const release = vi.fn();
    const watchRow = vi.fn(() => {
      answered = true;
      return release;
    });
    const sessionMock = vi
      .spyOn(interactiveModSession, 'getInteractiveModSession')
      .mockReturnValue({
        starting: false,
        ready: Promise.resolve(),
        rowSession: 'session-1',
        subscribeSession: () => () => {},
        watchRow,
        rowProps: () => (answered ? rewrite : undefined),
      } as unknown as interactiveModSession.InteractiveModSession);
    const thought: LiveThinkingItem = {
      kind: 'thinking',
      id: 'th1',
      text: 'THOUGHT_BODY',
      done: true,
      durationMs: 12_000,
    };
    const items = [session[0], session[1], thought, session[3]];
    const rows = [3, 3, 3, 3];
    const view = mountHosted({
      items,
      rows,
      viewportRows: 5,
      modRows: { config: {} as Config, sessionId: 'session-1' },
      itemRows: (text) => (text.includes('Thought for 12s') ? 3 : undefined),
    });
    const markdown = () => view.container.querySelector('markdown');

    try {
      view.frame();
      view.jump(9);
      view.frame();
      expect(view.visibleLines().join('\n')).toContain('Thought for 12s');
      await act(async () => view.setThoughtsExpanded(true));
      expect(watchRow).not.toHaveBeenCalled();

      // A scroll event can arrive while Yoga still has the collapsed layout.
      // Yoga がまだ折りたたみ時のレイアウトのままの間にスクロールイベントが届くことがある。
      view.jump(10);
      expect(watchRow).not.toHaveBeenCalled();

      // The same expansion grows a preceding row and pushes the thought out.
      // 同じ展開操作で前の行が大きくなり、思考がビューポートの外へ押し出される。
      rows[0] += 10;
      view.frame();
      const mounted = markdown();
      expect(mounted?.getAttribute('content')).toBe('THOUGHT_BODY');
      expect(view.visibleLines().join('\n')).not.toContain('Thought for 12s');
      expect(watchRow).not.toHaveBeenCalled();

      // The composer can leave Yoga with no transcript rows even when the
      // renderable reports a one-row viewport over the thought.
      // 入力欄（composer）のせいで、Renderable が思考の上に 1 行のビューポートを報告していても、
      // Yoga 上はトランスクリプトに 1 行も割り当てられていないことがある。
      view.setViewportRows(0);
      view.jump(21);
      view.frame();
      expect(markdown()).toBe(mounted);
      expect(watchRow).not.toHaveBeenCalled();

      view.jump(0);
      view.setViewportRows(5);
      view.frame();
      view.jump(19);
      expect(watchRow).not.toHaveBeenCalled();
      view.frame();
      expect(markdown()).toBe(mounted);
      expect(view.visibleLines().join('\n')).toContain('Thought for 12s');
      expect(watchRow).toHaveBeenCalledExactlyOnceWith(
        'session-1',
        {
          surface: 'terminal',
          component: 'Thinking',
          requestId: 'th1',
          props: { text: 'THOUGHT_BODY' },
        },
        expect.any(Function),
      );
      expect(markdown()?.getAttribute('content')).toBe(rewrite.text);

      view.jump(0);
      expect(release).toHaveBeenCalledTimes(1);
      expect(markdown()?.getAttribute('content')).toBe(rewrite.text);
    } finally {
      view.unmount();
      sessionMock.mockRestore();
    }
  });

  // 【補足】連続した ReadFile 2 件は、通常は 1 行の要約（compact: "Read A, B"）、全詳細表示では
  // 個別カード 2 枚（各 4 行）で表示される。読者の位置より上（ウィンドウ外）でこの切り替えが起きても、
  // 展開時の高さ（4+4）と要約時の高さ（1）が別々の高さスロットに記録され、互いに上書きしないこと。
  // また元の履歴データ（canonical history）が一切変更されないこと（sourceUnchanged）も確認する。
  it('preserves expanded height ownership across compact frames above the reader', () => {
    const history: HistoryItem[] = Array.from({ length: 200 }, (_, index) => ({
      id: 49000 + index,
      type: 'user' as const,
      text: `TURN_${String(index).padStart(4, '0')}`,
    }));
    history.splice(80, 2, {
      id: 60000,
      type: 'tool_group',
      tools: [80, 81].map((index) => ({
        callId: `transition-read-${index}`,
        name: 'ReadFile',
        description: `TURN_${String(index).padStart(4, '0')}.txt`,
        status: ToolCallStatus.Success,
        resultDisplay: '',
        confirmationDetails: undefined,
      })),
    });
    const items = projectHistoryToStreamEvents(history, {}).reduce<
      readonly LiveHistoryItem[]
    >(foldLiveEvent, []);
    const originalRows = [...items];
    const originalSources = items.map((item) => item.canonicalHistoryItem);
    const originalHistory = structuredClone(history);
    const summary = 'Read TURN_0080.txt, TURN_0081.txt';
    const view = mountHosted({
      rows: Array.from({ length: 200 }, () => 3),
      items,
      viewportRows: 12,
      thoughtsExpanded: true,
      itemRows: (text) => {
        if (/ReadFile TURN_008[01]\.txt/.test(text)) return 4;
        if (text.includes(summary)) return 1;
        return undefined;
      },
    });
    const sourceUnchanged = () => {
      expect(snapshotCanonicalHistory(items)).toEqual(originalHistory);
      expect(items.every((item, index) => item === originalRows[index])).toBe(
        true,
      );
      expect(
        items.every(
          (item, index) => item.canonicalHistoryItem === originalSources[index],
        ),
      ).toBe(true);
    };
    const frames = () => {
      view.frame();
      view.frame();
    };
    try {
      frames();
      // Find the actual rendered group without computing the private window offsets.
      // 内部のウィンドウオフセットを計算せず、実際に描画されたグループをスクロールして探す。
      let found = false;
      for (let top = 0; top <= 1200; top += 12) {
        view.jump(top);
        frames();
        const text = view.container.textContent ?? '';
        if (
          text.includes('ReadFile TURN_0080.txt') &&
          text.includes('ReadFile TURN_0081.txt')
        ) {
          found = true;
          break;
        }
      }
      expect(found).toBe(true);
      const expanded = [...view.container.firstElementChild!.children].filter(
        (element) =>
          /ReadFile TURN_008[01]\.txt/.test(element.textContent ?? ''),
      );
      expect(expanded).toHaveLength(2);
      expect(
        expanded.map(
          (element) => (element as unknown as { height: number }).height,
        ),
      ).toEqual([4, 4]);
      sourceUnchanged();

      view.setThoughtsExpanded(false);
      frames();
      expect(view.container.textContent?.split(summary)).toHaveLength(2);
      const compact = [...view.container.firstElementChild!.children].find(
        (element) => element.textContent?.includes(summary),
      );
      expect((compact as unknown as { height: number }).height).toBe(1);
      sourceUnchanged();

      view.jump(0);
      frames();
      expect(view.container.textContent).not.toContain(summary);
      expect(view.visibleLines()[0]).toContain('TURN_0000');
      const anchor = view.visibleLines();
      const compactBottom = view.spacers().bottom;
      expect(view.spacers().top).toBe(0);
      expect(view.host.scrollTop).toBe(0);
      sourceUnchanged();

      // The off-window group has measured expanded4+4 and compact1 rows.
      // Reusing its first card's renderId for compact would overwrite4 with1.
      // ウィンドウ外のグループは、展開時 4+4 行・要約時 1 行と計測済み。
      // 要約に最初のカードの renderId を使い回すと、4 が 1 で上書きされてしまう。
      // 【補足】そのため展開に戻すと下スペーサーがちょうど 7 行（8 - 1）増えることを検証している。
      view.setThoughtsExpanded(true);
      expect(view.spacers().bottom).toBe(compactBottom + 7);
      expect(view.visibleLines()).toEqual(anchor);
      frames();
      expect(view.host.scrollTop).toBe(0);
      expect(view.visibleLines()).toEqual(anchor);
      sourceUnchanged();

      view.setThoughtsExpanded(false);
      expect(view.spacers().bottom).toBe(compactBottom);
      view.setThoughtsExpanded(true);
      expect(view.spacers().bottom).toBe(compactBottom + 7);
      sourceUnchanged();

      for (let settle = 0; settle < 3; settle++) {
        view.jump(Math.max(0, view.host.scrollHeight - 12));
        frames();
      }
      expect(view.visibleLines().at(-1)).toContain('TURN_0199');
      expect(view.host.scrollTop).toBeGreaterThan(0);
      expect(view.host.scrollTop).toBeLessThanOrEqual(
        Math.max(0, view.host.scrollHeight - 12),
      );
      expect(view.spacers().bottom).toBe(0);
      sourceUnchanged();

      view.jump(0);
      frames();
      expect(view.host.scrollTop).toBe(0);
      expect(view.spacers().top).toBe(0);
      expect(view.visibleLines()[0]).toContain('TURN_0000');
      expect(
        view.visibleLines().every((line) => !line.includes('TURN_0199')),
      ).toBe(true);
      sourceUnchanged();
    } finally {
      view.unmount();
    }
  });

  // 【補足】マウント中のターンの実測高さが記録と違っても、スクロール位置（scrollTop）は動かさないこと。
  // ウィンドウ内の変化は既に実際の高さで描かれており、上下スペーサーにも影響しないため補正は不要。
  it('records real heights without moving the scroll position', () => {
    const rows = Array.from({ length: 2000 }, () => 3);
    const view = mountHosted({ rows });
    view.host.scrollTop = 3000;
    // Two frames: the first mounts the window the new position asks for, the
    // second measures it. Without the second there is no recorded height for
    // the turns below to contradict, and the frame under test measures them for
    // the first time instead of revising them.
    // 2 フレーム必要: 1 フレーム目で新しい位置が求めるウィンドウをマウントし、2 フレーム目でそれを計測する。
    // 2 フレーム目がないと、下のターンの記録済み高さが存在せず、検証対象のフレームが高さを「修正」するのではなく
    // 「初めて計測する」ことになってしまう。
    view.frame();
    view.frame();
    const settled = view.host.scrollTop;
    expect(settled).toBe(3000);

    // Every mounted turn turns out taller than measured. The correction this
    // used to write through the sticky-aware `scrollTop` setter is not owed:
    // the items are already painted at these heights, and both spacers are
    // derived from offsets a change inside the window leaves alone. Writing it
    // moved the reading position and, at the tail, latched the shell's bottom
    // pin off for the rest of the session.
    //
    // 日本語
    // マウント中のターンがすべて計測値より高かったと判明する。以前は末尾追従を考慮する `scrollTop` の
    // セッター経由で補正を書き込んでいたが、その補正は不要である: 項目は既にこの高さで描かれており、
    // 上下のスペーサーはウィンドウ内の変化が影響しないオフセットから求まる。補正を書き込むと読んでいる位置が
    // ずれ、末尾ではシェルの末尾追従がセッションの残りずっと外れたままになっていた。
    rows.fill(10);
    view.frame();
    expect(view.host.scrollTop).toBe(3000);
  });

  // 【補足】スクロールバーによる大きなジャンプには、次のフレームを待たずに 'change' イベントの時点で
  // ウィンドウを再計算すること（待つと、そのフレームで空白が描かれてしまう）。
  it('answers a scrollbar jump without waiting for a frame', () => {
    const rows = Array.from({ length: 2000 }, () => 3);
    const view = mountHosted({ rows });
    view.frame();

    // An absolute jump the fixed overscan cannot cover: the window has to be
    // recomputed from the scroll bar's own `change` event, because the frame
    // that would sample it is the frame that paints the gap.
    // 固定のオーバースキャンでは賄えない絶対位置へのジャンプ: ウィンドウはスクロールバー自身の `change`
    // イベントから再計算しなければならない。それをサンプリングするはずのフレームこそが空白を描くフレームだからだ。
    view.jump(4000);
    expect(view.container.textContent).not.toContain('TURN_0000');
    expect(view.mounted().length).toBeGreaterThan(0);

    view.jump(0);
    expect(view.mounted()[0]).toBe('0000');
    expect(view.scrollListeners()).toBe(1);
  });

  // 【補足】端末幅が変わって折り返しが変わっても、読んでいる位置（マウント中のターン）がずれないこと。
  it('keeps the reading position across a resize', () => {
    const rows = Array.from({ length: 2000 }, () => 8);
    const view = mountHosted({ rows, width: 100 });
    // Read 120 rows down and let the turns there be measured, so the height
    // table disagrees with the estimates for rows above the reading position —
    // the state a real resize finds the transcript in.
    // 120 行下まで読み、そこのターンを計測させる。これで読んでいる位置より上の行について、
    // 高さ表と見積もり値が食い違う状態になる — 実際のリサイズ時にトランスクリプトが置かれている状態である。
    view.frame();
    view.jump(120);
    view.frame();
    const before = view.mounted();
    expect(before[0]).not.toBe('0000');

    // Wrapping changes, so the mounted items are re-measured — but the height
    // table is not thrown away. Clearing it renumbered every offset underneath
    // a scroll position counted in rows and moved the visible turn by more than
    // a hundred.
    // 折り返しが変わるのでマウント中の項目は再計測されるが、高さ表は捨てない。表を消去していた頃は、
    // 行数で数えたスクロール位置の下ですべてのオフセットが振り直され、見えているターンが 100 以上ずれていた。
    view.setWidth(60);
    expect(view.mounted()).toEqual(before);
  });

  // 【補足】見積もりより低いターンの上をスクロールしても、指示された距離をきちんと移動すること。
  // 【補足】ここでの「charge（請求）」とは: ビューポートの上に新しく引き込まれたターンの記録高さと実測高さの差を、
  // スクロール位置に精算（settle）すべきものとして記録すること。以下のいくつかのテストはこの仕組みを検証する。
  it('travels the whole distance over turns shorter than the estimate', () => {
    const rows = Array.from({ length: 2000 }, () => 1);
    const view = mountHosted({ rows });
    view.frame();
    view.jump(3000);
    view.frame();
    view.frame();
    const before = Number(view.mounted()[0]);

    // Six rows up over turns that cost two rows each, so three more come into
    // view. The turns the move pulls in above the viewport were sized from the
    // estimate, so the frame that measures them shrinks the table under the
    // reader; without settling that into the scroll position the window lands
    // back down and the tick travels less than it was told to.
    // 1 ターン 2 行（1 行 + マージン）の上を 6 行上へ移動するので、さらに 3 ターンが見えるようになるはず。
    // 移動でビューポートの上に引き込まれたターンは見積もり値で大きさが決められていたため、それらを計測する
    // フレームで読者の上の表が縮む。その差をスクロール位置に反映しないと、ウィンドウが下に戻ってしまい、
    // 1 回のスクロールが指示より短い距離しか進まない。
    view.jump(view.host.scrollTop - 6);
    view.frame();
    view.frame();
    expect(before - Number(view.mounted()[0])).toBe(3);
  });

  // 【補足】ウィンドウ外にいる間に記録高さが古くなった（実際は変わった）ターンを、再び引き込んだときに
  // 差分をスクロール位置へ精算すること。
  it('settles a turn whose recorded height went stale while it was off-window', () => {
    const rows = Array.from({ length: 2000 }, () => 8);
    const view = mountHosted({ rows });
    view.frame();
    view.jump(900);
    view.frame();
    const read = Number(view.mounted()[0]);

    // A screen down evicts the top of that band, and the height table keeps the
    // nine rows it recorded rather than dropping them.
    // 1 画面下へ移動するとその帯の上部がウィンドウから外れるが、高さ表は記録した 9 行を捨てずに保持する。
    view.jump(view.host.scrollTop + 24);
    view.frame();
    expect(Number(view.mounted()[0])).toBeGreaterThan(read);

    // ctrl+O collapses every card at once, so what the evicted turn paints
    // changes with nothing mounted to re-measure it — the disagreement a resize
    // leaves behind in exactly the same way.
    // ctrl+O は全カードを一度に折りたたむので、ウィンドウから外れたターンの描画行数は、再計測する
    // マウント済み要素がないまま変わる — リサイズ後に残る食い違いとまったく同じ状態である。
    rows[read] = 2;

    // Wheeling back up pulls it in above the viewport, where the render body
    // charges it the nine rows the table still records while it paints three.
    // The table under the reader shrinks by the difference, so the reading
    // position has to move with it or the tick travels less than it was told.
    // ホイールで戻るとそのターンがビューポートの上に引き込まれ、描画本体は表に残る 9 行で計上するが、
    // 実際の描画は 3 行である。読者の上の表がその差（6 行）だけ縮むので、読む位置も一緒に動かさないと
    // 1 回のスクロールが指示より短くなる。
    const before = view.host.scrollTop - 24;
    view.jump(before);
    expect(view.mounted()[0]).toBe(String(read).padStart(4, '0'));
    view.frame();
    expect(view.host.scrollTop).toBe(before - 6);
  });

  // 【補足】請求（charge）はそれに答える最初の計測で消費し、後の計測まで持ち越さないこと。
  it('spends a charge on the measurement that answers it, not on a later one', () => {
    const rows = Array.from({ length: 2000 }, () => 8);
    const view = mountHosted({ rows });
    view.frame();
    view.jump(900);
    view.frame();
    const read = Number(view.mounted()[0]);
    view.jump(view.host.scrollTop + 24);
    view.frame();
    view.jump(view.host.scrollTop - 24);
    view.frame();
    const settled = view.host.scrollTop;
    expect(view.mounted()[0]).toBe(String(read).padStart(4, '0'));

    // The turn came back at exactly the height the table recorded, so its
    // charge is spent and nothing is owed. Growing it now that it is mounted
    // owes nothing either: a charge kept past the measurement that answered it
    // would settle here from a provenance that was never a pull-in, walking the
    // reader twelve rows downhill with no scroll input at all.
    // ターンは表に記録された高さちょうどで戻ってきたので、請求は消費され精算すべきものはない。
    // マウント中にそれが大きくなっても精算は不要: 答えた計測の後まで請求を残しておくと、引き込みに由来しない
    // 変化をここで精算してしまい、スクロール操作が一切ないのに読者を 12 行下へずらしてしまう。
    rows[read] = 20;
    view.frame();
    expect(view.host.scrollTop).toBe(settled);
  });

  // 【補足】直前の描画（commit）で既にマウントされていたターンには決して請求しないこと。
  it('never charges a turn the previous commit already had mounted', () => {
    const rows = Array.from({ length: 2000 }, () => 8);
    const view = mountHosted({ rows });
    view.frame();
    view.jump(900);
    view.frame();
    view.jump(view.host.scrollTop + 24);
    view.frame();
    const painted = view.mounted();
    const before = view.host.scrollTop;

    // `task-end` splices a card out by index, so the render body walks the new
    // index space against the previous window's bound and the range it charges
    // can name a turn that never left the screen. Which turn that is depends on
    // how far the splice shifts the offsets, so it is read off the mount rather
    // than assumed — and asserted to have been painted beforehand, which is the
    // whole condition under test.
    // `task-end` はカードをインデックス指定で削除（splice）するので、描画本体は新しいインデックス空間を
    // 前回ウィンドウの境界と照らし合わせることになり、請求する範囲に画面から一度も外れていないターンが
    // 含まれうる。それがどのターンかは削除でオフセットがどれだけずれるかに依存するので、決め打ちせず
    // マウント結果から読み取る — そして事前に描画済みであったことを検証する。それがこのテストの前提条件のすべてである。
    view.setItems(
      session.filter((_item, index) => index !== 10 && index !== 11),
    );
    const still = Number(view.mounted()[0]);
    expect(painted).toContain(String(still).padStart(4, '0'));

    // Growing it owes nothing: it is painted at the height the frame reads, and
    // charging it would settle twelve rows onto a reader who never scrolled.
    // それが大きくなっても精算は不要: フレームが読む高さで既に描かれており、請求すると
    // スクロールしていない読者に 12 行分のずれを押し付けることになる。
    rows[still] = 20;
    view.frame();
    expect(view.host.scrollTop).toBe(before);
  });

  it('keeps a separate height slot for two live items sharing one id', () => {
    // One subagent call mints a tool card and a task card from the same call
    // id, and the model tells them apart only by kind.
    // 1 回のサブエージェント呼び出しは、同じ呼び出し ID からツールカードとタスクカードを生成し、
    // モデルはそれらを種類（kind）でしか区別しない。
    const shared = 'call1';
    const items: LiveHistoryItem[] = [
      toolItem({ id: shared, tool: 'task', description: 'TURN_0000' }),
      {
        kind: 'task',
        id: shared,
        name: 'TURN_0001',
        description: '',
        progress: [],
      },
      ...Array.from({ length: 1998 }, (_, index) => ({
        kind: 'user' as const,
        id: `u${index + 2}`,
        text: `TURN_${String(index + 2).padStart(4, '0')}`,
      })),
    ];
    const rows = Array.from({ length: 2000 }, () => 3);
    rows[0] = 2;
    rows[1] = 4;
    const view = mountHosted({ items, rows });
    view.frame();
    view.frame();

    // One shared slot would see the other card's height every frame, so the
    // table would never settle and every frame would re-render the transcript.
    // 高さスロットを共有すると、毎フレームもう一方のカードの高さが見えるため表が落ち着かず、
    // フレームのたびにトランスクリプトを再描画してしまう。
    mocks.resetRenders();
    view.frame();
    expect(mocks.renders()).toBe(0);

    // Scrolled just past both, the spacer above the window is their two heights
    // and nothing else: 2 + 4, not the task card's 4 charged twice.
    // 両方を少し過ぎた位置までスクロールすると、ウィンドウ上のスペーサーはちょうど 2 枚の高さの和
    // 2 + 4 = 6 になる（タスクカードの 4 を 2 回数えた 8 ではない）。
    view.jump(32);
    view.frame();
    expect(view.mounted()[0]).toBe('0002');
    expect(view.spacers().top).toBe(6);
  });

  // 【補足】自身は 1 行も描かないターン（高さ 0）が末尾に並んでいても、末尾までスクロールできること。
  it('reaches the tail past turns that paint no rows of their own', () => {
    const rows = Array.from({ length: 2000 }, () => 3);
    // `renderNothing` and a hidden goal card both leave a childless box: Yoga
    // computes 0 rows while `Renderable.height` reports a clamped 1.
    // `renderNothing` や非表示のゴールカードはどちらも子のない box を残す: Yoga は 0 行と計算するが、
    // `Renderable.height` は 1 に切り上げた値を報告する。
    for (let index = 1970; index < 2000; index++) rows[index] = 0;
    const view = mountHosted({ rows });
    view.frame();
    for (let pass = 0; pass < 6; pass++) {
      view.jump(view.host.scrollHeight - 24);
      view.frame();
    }
    expect(view.mounted().at(-1)).toBe('1999');
    expect(view.spacers().bottom).toBe(0);
  });

  // 【補足】ウィンドウの大きさは高さ prop（24）ではなく、ホストの実際のビューポート（12 行）から決めること。
  it('sizes the window from the host viewport, not the height prop', () => {
    const rows = Array.from({ length: 2000 }, () => 3);
    const view = mountHosted({ rows, viewportRows: 12, propRows: 24 });
    view.frame();
    view.jump(4000);
    view.frame();
    // Twelve rows of viewport plus the overscan on each side, at four rows a
    // turn — not the twenty-four the prop would have bought, which reaches
    // three turns further.
    // ビューポート 12 行に上下のオーバースキャンを加えた範囲を、1 ターン 4 行（3 行 + マージン）で割った分 —
    // prop の 24 行なら 3 ターン先まで届いてしまう。
    expect(view.mounted()[0]).toBe('1322');
    expect(view.mounted().at(-1)).toBe('1337');
  });

  // 【補足】上スペーサーの高さは、ウィンドウより前の各ターンの実測高さ（+ マージン 1 行）の合計であること。
  // 1 つだけ高いターン（50 行）を混ぜて、平均値などで近似していないことを確認する。
  it("sizes the top spacer from each turn's own height", () => {
    const items = Array.from({ length: 40 }, (_, index) => ({
      kind: 'user' as const,
      id: `u${index}`,
      text: `TURN_${String(index).padStart(4, '0')}`,
    }));
    const rows = Array.from({ length: 40 }, (_, index) =>
      index === 20 ? 50 : 5,
    );
    const view = mountHosted({ items, rows });
    view.frame();

    // Walk down in steps short enough that every turn is measured on the way,
    // then hold the spacer to the sum of the turns' own heights.
    // 全ターンが途中で計測されるよう短い刻みで下へ進み、その後スペーサーが各ターン自身の高さの合計に一致するか確認する。
    for (let top = 0; top <= 240; top += 12) {
      view.jump(top);
      view.frame();
    }
    const start = Number(view.mounted()[0]);
    expect(start).toBeGreaterThan(20);
    const expected = rows
      .slice(0, start)
      .reduce((sum, laidOut) => sum + laidOut + 1, 0);
    expect(view.spacers().top).toBe(expected);
  });

  // 【補足】描画中に例外を投げるターン（progress が不正なタスクカード）は何も描かず（renderNothing）、
  // 他のターンは表示し続けること。1 項目の不具合でトランスクリプト全体が消えるのを防ぐ。
  it('paints nothing for a turn that throws and keeps the rest', () => {
    const items: LiveHistoryItem[] = Array.from({ length: 40 }, (_, index) =>
      index === 7
        ? ({
            kind: 'task',
            id: 'boom',
            name: 'TURN_0007',
            description: '',
            progress: undefined,
          } as unknown as LiveHistoryItem)
        : {
            kind: 'user' as const,
            id: `u${index}`,
            text: `TURN_${String(index).padStart(4, '0')}`,
          },
    );
    const rows = Array.from({ length: 40 }, () => 5);
    rows[7] = 0;
    const view = mountHosted({ items, rows });
    view.frame();
    expect(view.mounted()).toContain('0006');
    expect(view.mounted()).toContain('0008');
    expect(view.mounted()).not.toContain('0007');
    // The boundary's own fallback draws two `text` elements, which is two more
    // native buffers in the transcript that ran out of them. `renderNothing`
    // is what keeps a failed turn at zero.
    // エラーバウンダリ（error boundary）自身のフォールバックは `text` 要素を 2 つ描くので、ネイティブバッファを
    // 使い果たしたトランスクリプトでさらに 2 つバッファを使うことになる。失敗したターンを 0 に保つのが `renderNothing`。
    expect(view.container.textContent).not.toContain(
      'Something went wrong while rendering',
    );
  });

  // 【補足】アンマウント時に 'frame' イベントとスクロールバー 'change' の購読を解除すること（リーク防止）。
  it('drops the frame and scroll-bar subscriptions on unmount', () => {
    const rows = Array.from({ length: 2000 }, () => 3);
    const view = mountHosted({ rows });
    view.frame();
    expect(view.scrollListeners()).toBe(1);
    expect(mocks.renderer.count('frame')).toBe(1);
    view.unmount();
    expect(mocks.renderer.count('frame')).toBe(0);
    expect(view.scrollListeners()).toBe(0);
  });
});

// 【補足】サブスクリプション（Qwen のサインイン成功）表示は、履歴 → ストリームイベントへの投影
// （projectItemToStreamEvent）と畳み込み（foldLiveEvent）を経ても、行ごとの色分け
// （✓ は緑、本文は通常色、補足行は薄い色）が保たれること。
it('preserves subscription success styles through history projection and folding', () => {
  const event = projectItemToStreamEvent(
    {
      type: 'info',
      presentation: 'subscription-success',
      text: '✓ Signed in successfully · builder@example.com\n✓ Current plan: Qwen Pro. Qwen Code is ready.\n  Model: qwen3.8-max. Run /upgrade to upgrade your plan, /usage to view usage, or /model to switch models.\n  Common commands: /usage   /upgrade   /model   /status   /logout',
    },
    {},
  );
  expect(event).not.toBeNull();
  const { container, getByText } = render(
    <OpenTuiTranscriptView items={foldLiveEvent([], event!)} />,
  );
  expect(container.textContent).not.toContain('●');
  expect(container.querySelectorAll(`[data-fg="${C.green}"]`)).toHaveLength(2);
  expect(
    getByText('Signed in successfully · builder@example.com').getAttribute(
      'data-fg',
    ),
  ).toBe(C.text);
  expect(
    getByText('Current plan: Qwen Pro. Qwen Code is ready.').getAttribute(
      'data-fg',
    ),
  ).toBe(C.text);
  expect(
    getByText(
      'Model: qwen3.8-max. Run /upgrade to upgrade your plan, /usage to view usage, or /model to switch models.',
    ).getAttribute('data-fg'),
  ).toBe(C.dim);
  expect(
    getByText(
      'Common commands: /usage   /upgrade   /model   /status   /logout',
      {
        normalizer: (text) => text.trim(),
      },
    ).getAttribute('data-fg'),
  ).toBe(C.dim);
});

// 【補足】Ink 版と同じ「ファイル読み取りの簡潔な要約表示」のテスト群。成功した ReadFile は通常
// 「Read ファイル名」の 1 行にまとめるが、全詳細表示・エラー・承認待ち・ユーザー起動の場合は
// 個別の「ReadFile」ラベルのまま表示する。
describe('Ink compact read-summary parity', () => {
  // 【補足】ReadFile を含むツールグループ（履歴項目）を作って描画するヘルパー。
  // approval=true のときはライブのイベント列（tool-start → tool-description → tool-history → confirm）を
  // 畳み込んで承認待ち状態を再現し、それ以外は履歴からの投影で作る。どちらの場合も
  // 元の履歴（canonical history）が変わらないことを検証してから返す。
  const mountReadGroup = (
    status = ToolCallStatus.Success,
    options: {
      fullDetail?: boolean;
      approval?: boolean;
      userInitiated?: boolean;
      secondRead?: boolean;
    } = {},
  ) => {
    const group: HistoryItem = {
      id: 47001,
      type: 'tool_group',
      isUserInitiated: options.userInitiated,
      tools: [
        {
          callId: 'summary-read-a',
          name: 'ReadFile',
          description: 'owned-checkpoint.txt',
          status: options.approval ? ToolCallStatus.Confirming : status,
          resultDisplay: '',
          confirmationDetails: undefined,
        },
        ...(options.secondRead
          ? [
              {
                callId: 'summary-read-b',
                name: 'ReadFile',
                description: 'second.txt',
                status: ToolCallStatus.Success,
                resultDisplay: '',
                confirmationDetails: undefined,
              },
            ]
          : []),
      ],
    };
    let items: readonly LiveHistoryItem[];
    if (options.approval) {
      items = foldLiveEvent([], {
        type: 'tool-start',
        id: 'summary-read-a',
        tool: 'read_file',
        title: 'ReadFile',
      });
      items = foldLiveEvent(items, {
        type: 'tool-description',
        id: 'summary-read-a',
        description: 'owned-checkpoint.txt',
      });
      items = foldLiveEvent(items, {
        type: 'tool-history',
        item: group,
        pending: true,
      });
      items = foldLiveEvent(items, {
        type: 'confirm',
        id: 'summary-read-a',
        tool: 'read_file',
        title: 'Read owned-checkpoint.txt',
      });
      const awaiting = items.find((item) => item.kind === 'tool');
      expect(awaiting?.kind).toBe('tool');
      if (awaiting?.kind !== 'tool') throw new Error('Missing live read');
      expect(awaiting.done).toBe(false);
      expect(awaiting.confirm).toBe('pending');
      expect(awaiting.canonicalPending).toBe(true);
      expect(awaiting.canonicalHistoryItem).toBe(group);
      expect(group.tools[0].status).toBe(ToolCallStatus.Confirming);
    } else {
      items = projectHistoryToStreamEvents([group], {}).reduce<
        readonly LiveHistoryItem[]
      >(foldLiveEvent, []);
    }
    expect(snapshotCanonicalHistory(items)).toEqual([group]);
    const view = render(
      <OpenTuiTranscriptView
        items={items}
        thoughtsExpanded={options.fullDetail}
        awaitingCallId={options.approval ? 'summary-read-a' : undefined}
      />,
    );
    expect(items.every((item) => item.canonicalHistoryItem === group)).toBe(
      true,
    );
    expect(snapshotCanonicalHistory(items)).toEqual([group]);
    return view;
  };

  // 【補足】既定では成功した単一の読み取りを Ink と全く同じ「Read owned-checkpoint.txt」で表示する。
  it('uses exactly the Ink successful single-read summary by default', () => {
    const view = mountReadGroup();
    try {
      expect(view.container.textContent).toContain('Read owned-checkpoint.txt');
      expect(view.container.textContent).not.toContain('ReadFile');
    } finally {
      view.unmount();
    }
  });

  // 【補足】全詳細表示・エラー・承認待ち・ユーザー起動の各ケースでは要約せず、個別の ReadFile ラベルを残す。
  it.each(['expanded', 'error', 'approval', 'user-initiated'] as const)(
    'retains the individual ReadFile label for canonical %s control',
    (mode) => {
      const view = mountReadGroup(
        mode === 'error' ? ToolCallStatus.Error : ToolCallStatus.Success,
        {
          fullDetail: mode === 'expanded',
          approval: mode === 'approval',
          userInitiated: mode === 'user-initiated',
        },
      );
      try {
        expect(view.container.textContent).toContain('ReadFile');
        expect(view.container.textContent).toContain('owned-checkpoint.txt');
      } finally {
        view.unmount();
      }
    },
  );

  // 【補足】同じグループ内の成功した 2 件の読み取りは「Read A, B」の 1 行に 1 回だけまとめる。
  it('summarizes two successful reads once in the same canonical group', () => {
    const view = mountReadGroup(ToolCallStatus.Success, { secondRead: true });
    try {
      const summary = 'Read owned-checkpoint.txt, second.txt';
      expect(view.container.textContent?.split(summary)).toHaveLength(2);
      expect(view.container.textContent).not.toContain('ReadFile');
    } finally {
      view.unmount();
    }
  });
});

// 【補足】要約（compact）表示をどこまでまとめてよいかの境界条件のテスト群。
// 「canonical group」は元の履歴上のツールグループ（1 回の応答で出たツール呼び出しのまとまり）を指す。
describe('canonical compact group boundaries', () => {
  const read = (
    callId: string,
    description: string,
    status = ToolCallStatus.Success,
  ) => ({
    callId,
    name: 'ReadFile',
    description,
    args: { file_path: description },
    status,
    resultDisplay: '',
    confirmationDetails: undefined,
  });
  const foldGroups = (history: HistoryItem[]) =>
    projectHistoryToStreamEvents(history, {}).reduce<
      readonly LiveHistoryItem[]
    >(foldLiveEvent, []);

  // 【補足】グループ内に 1 つでもエラーがあれば、兄弟の呼び出しも含めすべて個別表示にする。
  it('keeps all sibling calls individual when one tool errors', () => {
    const history: HistoryItem[] = [
      {
        id: 48001,
        type: 'tool_group',
        tools: [
          read('ok', 'a.txt'),
          read('failed', 'b.txt', ToolCallStatus.Error),
        ],
      },
    ];
    const items = foldGroups(history);
    const view = render(<OpenTuiTranscriptView items={items} />);
    try {
      expect(view.container.textContent?.match(/ReadFile/g)).toHaveLength(2);
      expect(snapshotCanonicalHistory(items)).toEqual(history);
    } finally {
      view.unmount();
    }
  });

  // 【補足】キャンセルされた呼び出しは要約せず、個別ラベルと取り消し線などのスタイル（data-attributes="128"）を保つ。
  it('retains the individual canceled label and status styling', () => {
    const items = foldGroups([
      {
        id: 48002,
        type: 'tool_group',
        tools: [read('cancelled', 'a.txt', ToolCallStatus.Canceled)],
      },
    ]);
    const view = render(<OpenTuiTranscriptView items={items} />);
    try {
      expect(view.container.textContent).toContain('ReadFile');
      expect(
        view.container.querySelector('[data-attributes="128"]'),
      ).not.toBeNull();
    } finally {
      view.unmount();
    }
  });

  // 【補足】引数表示（showToolCallArgs）が有効で実際に引数がある場合は、個別表示にして引数行を出す。
  it('retains individual argument rows when real arguments are requested', () => {
    const items = foldGroups([
      {
        id: 48003,
        type: 'tool_group',
        tools: [read('args', 'a.txt')],
      },
    ]);
    const view = render(
      <OpenTuiTranscriptView items={items} showToolCallArgs />,
    );
    try {
      expect(view.container.textContent).toContain('ReadFile');
      expect(view.container.textContent).toContain('file_path');
    } finally {
      view.unmount();
    }
  });

  // 【補足】別々のグループが同じ通信上の ID を再利用していても、1 つの要約に結合しない。
  it('does not join different canonical groups that reuse one wire ID', () => {
    const history: HistoryItem[] = [
      { id: 48004, type: 'tool_group', tools: [read('same-wire', 'a.txt')] },
      { id: 48005, type: 'tool_group', tools: [read('same-wire', 'b.txt')] },
    ];
    const items = foldGroups(history);
    const sourceRows = [...items];
    const view = render(<OpenTuiTranscriptView items={items} />);
    try {
      expect(view.container.textContent).toContain('Read a.txt');
      expect(view.container.textContent).toContain('Read b.txt');
      expect(view.container.textContent).not.toContain('Read a.txt, b.txt');
      expect(snapshotCanonicalHistory(items)).toEqual(history);
      expect(items.every((item, index) => item === sourceRows[index])).toBe(
        true,
      );
    } finally {
      view.unmount();
    }
  });

  // 【補足】要約はウィンドウ化で表示範囲を切り出す「前」にグループ全体から作ること。
  // 200 件の読み取りでも、5 行の端末で「Read file-0.txt, file-1.txt, ... and 198 more」と正しく数える。
  it('builds the complete group summary before viewport slicing', () => {
    const history: HistoryItem[] = [
      {
        id: 48006,
        type: 'tool_group',
        tools: Array.from({ length: 200 }, (_, index) =>
          read(`read-${index}`, `file-${index}.txt`),
        ),
      },
    ];
    const items = foldGroups(history);
    const view = render(
      <OpenTuiTranscriptView items={items} availableTerminalHeight={5} />,
    );
    try {
      expect(view.container.textContent).toContain(
        'Read file-0.txt, file-1.txt, ... and 198 more',
      );
      expect(snapshotCanonicalHistory(items)).toEqual(history);
      expect(items.filter((item) => item.kind === 'tool')).toHaveLength(200);
    } finally {
      view.unmount();
    }
  });

  // 【補足】同じグループにサブエージェント（Agent ツール）の呼び出しがあれば、その状態に関係なく
  // 兄弟の読み取りも要約せず個別表示にする。
  it.each([
    'completed',
    'failed',
    'cancelled',
    'running',
    'background',
  ] as const)(
    'keeps the read sibling individual for a %s subagent group',
    (status) => {
      const history: HistoryItem[] = [
        {
          id: 48007,
          type: 'tool_group',
          tools: [
            read('read-sibling', 'a.txt'),
            {
              callId: 'agent-sibling',
              name: 'Agent',
              description: 'inspect imports',
              status: ToolCallStatus.Success,
              resultDisplay: {
                type: 'task_execution',
                subagentName: 'reviewer',
                taskDescription: 'inspect imports',
                taskPrompt: 'check imports',
                status,
                terminateReason: 'finished',
              },
              confirmationDetails: undefined,
            },
          ],
        },
      ];
      const items = foldGroups(history);
      const view = render(<OpenTuiTranscriptView items={items} />);
      try {
        expect(view.container.textContent).toContain('ReadFile');
        expect(view.container.textContent).toContain('a.txt');
        expect(snapshotCanonicalHistory(items)).toEqual(history);
      } finally {
        view.unmount();
      }
    },
  );

  // 【補足】サブエージェント内部に承認待ち（pendingConfirmation）がある場合も、兄弟の読み取りを個別表示にする。
  it('keeps the read sibling individual for a nested subagent confirmation', () => {
    const history: HistoryItem[] = [
      {
        id: 48008,
        type: 'tool_group',
        tools: [
          read('read-sibling', 'a.txt'),
          {
            callId: 'agent-sibling',
            name: 'Agent',
            description: 'inspect imports',
            status: ToolCallStatus.Success,
            resultDisplay: {
              type: 'task_execution',
              subagentName: 'reviewer',
              taskDescription: 'inspect imports',
              taskPrompt: 'check imports',
              status: 'running',
              pendingConfirmation: {
                type: 'info',
                title: 'Approve?',
                prompt: 'Allow this read?',
                onConfirm: async () => {},
              },
            },
            confirmationDetails: undefined,
          },
        ],
      },
    ];
    const view = render(<OpenTuiTranscriptView items={foldGroups(history)} />);
    try {
      expect(view.container.textContent).toContain('ReadFile');
      expect(view.container.textContent).toContain('a.txt');
    } finally {
      view.unmount();
    }
  });

  // 【補足】疑似端末（PTY: ptyId を持つシェル）を使うツールと同じグループなら、実行中・成功のどちらでも
  // 兄弟の読み取りを個別表示にする。
  it.each([ToolCallStatus.Executing, ToolCallStatus.Success])(
    'keeps the read sibling individual when a PTY-bearing tool is %s',
    (status) => {
      const items = foldGroups([
        {
          id: 48009,
          type: 'tool_group',
          tools: [
            read('read-sibling', 'a.txt'),
            {
              callId: 'pty-sibling',
              name: 'Shell',
              description: 'owned shell',
              status,
              ptyId: 42,
              resultDisplay: '',
              confirmationDetails: undefined,
            },
          ],
        },
      ]);
      const view = render(<OpenTuiTranscriptView items={items} />);
      try {
        expect(view.container.textContent).toContain('ReadFile');
        expect(view.container.textContent).toContain('owned shell');
      } finally {
        view.unmount();
      }
    },
  );

  // 【補足】引数表示が有効でも、表示すべき引数が空（{}）なら要約表示のままにする。
  it('still summarizes when the arguments toggle has no arguments to render', () => {
    const tool = { ...read('empty-args', 'a.txt'), args: {} };
    const items = foldGroups([
      { id: 48010, type: 'tool_group', tools: [tool] },
    ]);
    const view = render(
      <OpenTuiTranscriptView items={items} showToolCallArgs />,
    );
    try {
      expect(view.container.textContent).toContain('Read a.txt');
      expect(view.container.textContent).not.toContain('ReadFile');
    } finally {
      view.unmount();
    }
  });

  // 【補足】画像を含む読み取りは個別表示のままにし、元の履歴の画像データも変更しないこと。
  it('preserves the individual image-bearing read and canonical image bytes', () => {
    const history: HistoryItem[] = [
      {
        id: 48011,
        type: 'tool_group',
        tools: [
          {
            ...read('image-read', 'image.png'),
            images: [{ mimeType: 'image/png', data: 'owned-image-data' }],
          },
        ],
      },
    ];
    const items = foldGroups(history);
    const view = render(<OpenTuiTranscriptView items={items} />);
    try {
      expect(view.container.textContent).toContain('ReadFile');
      expect(snapshotCanonicalHistory(items)).toEqual(history);
    } finally {
      view.unmount();
    }
  });
});

// 【補足】以下はスクリーンリーダー（screen reader）モード関連のテスト。スクリーンリーダーモードでは
// 画面の内容を視覚障害者向けの読み上げソフトに渡すため、履歴項目ごとに data-id="screen-reader-item-…" を付けて描く。

// 【補足】2500 項目でもスクリーンリーダー用のマウント数は MAX_MOUNTED_ITEMS 以下で、最新項目は必ず含むこと。
it('bounds screen-reader native history mounts while retaining the latest item', () => {
  const items: LiveHistoryItem[] = Array.from({ length: 2500 }, (_, index) => ({
    kind: 'user',
    id: `reader-${index}`,
    text: `Readable item ${index}`,
  }));
  const view = render(
    <OpenTuiTranscriptView
      screenReader
      items={items}
      availableTerminalHeight={18}
    />,
  );
  try {
    expect(
      view.container.querySelectorAll('[data-id^="screen-reader-item-"]')
        .length,
    ).toBeLessThanOrEqual(MAX_MOUNTED_ITEMS);
    expect(view.container.textContent).toContain('Readable item 2499');
  } finally {
    view.unmount();
  }
});

// 【補足】範囲表示（History items …）と操作ヘルプは UI 言語（ここでは中国語）に翻訳するが、
// ユーザーが入力した本文は翻訳しないこと。
it('localizes the screen-reader history range without translating user content', async () => {
  const { setLanguageAsync } = await import('../../i18n/index.js');
  await setLanguageAsync('zh');
  const items: LiveHistoryItem[] = [
    {
      kind: 'user',
      id: 'localized-range',
      text: 'Untranslated user body',
    },
  ];
  const view = render(
    <OpenTuiTranscriptView
      screenReader
      items={items}
      availableTerminalHeight={18}
    />,
  );
  try {
    expect(view.container.textContent).toContain('历史记录 1-1，共 1 条。');
    expect(view.container.textContent).toContain('Untranslated user body');
    expect(view.container.textContent).toContain(
      '按 Shift+上/下或 PageUp/PageDown 阅读历史；按 Ctrl+Home/End 跳到最早/最新。',
    );
  } finally {
    view.unmount();
    await setLanguageAsync('en');
  }
});

// 【補足】変化しない操作ヘルプは、スクロールで変わる範囲表示とは別のノードに置くこと。
// 同じノードにすると、範囲が変わるたびにヘルプも毎回読み上げられてしまう。
it('keeps the invariant navigation help out of the changing range node', () => {
  const items: LiveHistoryItem[] = [
    { kind: 'user', id: 'range-help', text: 'Untranslated user body' },
  ];
  const view = render(
    <OpenTuiTranscriptView
      screenReader
      items={items}
      availableTerminalHeight={18}
    />,
  );
  try {
    const range = view.container.querySelector(
      '[data-id="screen-reader-history-window"]',
    );
    const help = view.container.querySelector(
      '[data-id="screen-reader-history-help"]',
    );
    expect(range?.textContent).toBe('History items 1-1 of 1');
    expect(help?.textContent).toContain('Shift+Up/Down');
  } finally {
    view.unmount();
  }
});

it('publishes actual Mod markdown and distinct replay tool producers through presentation', () => {
  // Read the actual host output, including IDs and Markdown content, rather
  // than constructing the producer/consumer key convention again in the test.
  // テスト内で生成側/消費側のキーの規約を作り直すのではなく、ID や Markdown の内容を含む
  // 実際のホスト出力を読み取る。
  // 【補足】このテストの目的: Mod で書き換えた Markdown（太字記法を除いた本文）と、同じ通信 ID を持つ
  // 2 つの再生ツール結果が、ScreenReaderPresentation（読み上げ用出力）を通して別々に・1 回ずつ
  // 出力されること。publicNode() は DOM 要素を Renderable 相当のオブジェクトに変換し、
  // 本物のレンダラーのツリーとしてプレゼンテーション層に渡すための変換関数。
  const publicNode = (element: Element): Renderable => {
    const prototype =
      element.tagName === 'MARKDOWN'
        ? MarkdownRenderable.prototype
        : element.tagName === 'SPAN'
          ? TextBufferRenderable.prototype
          : Renderable.prototype;
    return Object.assign(Object.create(prototype), {
      id: element.getAttribute('data-id') ?? '',
      visible: true,
      isDestroyed: false,
      content: element.getAttribute('content') ?? '',
      plainText: element.textContent ?? '',
      children:
        element.tagName === 'MARKDOWN' || element.tagName === 'SPAN'
          ? []
          : [...element.children].map(publicNode),
    }) as Renderable;
  };
  const group = (id: number, result: string): HistoryItem => ({
    id,
    type: 'tool_group',
    batchId: `batch-${id}`,
    tools: [
      {
        callId: 'same-wire',
        name: 'run_shell_command',
        description: 'owned command',
        status: ToolCallStatus.Success,
        resultDisplay: result,
        confirmationDetails: undefined,
      },
    ],
  });
  const tools = projectHistoryToStreamEvents(
    [
      group(9101, 'FIRST_DISTINCT_TOOL_RESULT'),
      group(9102, 'SECOND_DISTINCT_TOOL_RESULT'),
    ],
    {},
  ).reduce<readonly LiveHistoryItem[]>(foldLiveEvent, []);
  const items: readonly LiveHistoryItem[] = [
    {
      kind: 'assistant',
      id: 'actual-mod-reply',
      text: 'ORIGINAL_BODY',
      streaming: false,
    },
    ...tools,
  ];
  const mod = vi
    .spyOn(modRowHooks, 'useModRow')
    .mockImplementation((_config, _sessionId, input) =>
      input
        ? {
            ...(input.props as ModAssistantMessageProps),
            text: '**MOD_OWNED_BODY**',
          }
        : undefined,
    );
  const view = render(
    <OpenTuiTranscriptView
      screenReader
      items={items}
      availableTerminalHeight={60}
      modRows={{ config: {} as Config, sessionId: 'owned-session' }}
    />,
  );
  const events = new EventEmitter();
  let output = '';
  const presentation = new ScreenReaderPresentation(
    new ScreenReaderOutputWriter((chunk) => {
      output += chunk;
    }),
  );
  const history = Object.assign(Object.create(Renderable.prototype), {
    id: 'screen-reader-history',
    visible: true,
    isDestroyed: false,
    children: [] as Renderable[],
  }) as Renderable & { children: Renderable[] };
  // Entry's container is outside this transcript producer.
  // 入力欄（Entry）のコンテナはこのトランスクリプトの生成範囲の外にある。
  const root = Object.assign(Object.create(Renderable.prototype), {
    id: '',
    visible: true,
    isDestroyed: false,
    children: [history],
  }) as Renderable;
  const stop = presentation.observeFrames(events, () => root);
  try {
    presentation.setHistory({}, items);
    history.children = [...view.container.children].map(publicNode);
    events.emit('frame');
    expect(output).toContain('MOD_OWNED_BODY');
    expect(output).not.toContain('**MOD_OWNED_BODY**');
    expect(output).not.toContain('ORIGINAL_BODY');
    expect(output.split('FIRST_DISTINCT_TOOL_RESULT')).toHaveLength(2);
    expect(output.split('SECOND_DISTINCT_TOOL_RESULT')).toHaveLength(2);
    const first = output;
    events.emit('frame');
    expect(output).toBe(first);
  } finally {
    stop();
    view.unmount();
    mod.mockRestore();
  }
});

it('announces the navigation help once across item arrivals and window slides', () => {
  // The renderable a row is spoken from lives as long as its host node, so the
  // bridge caches by element: a re-mounted row would arrive as a new instance
  // and append again. The keyed item array is a nested array child, which owns
  // its own fragment slot, so the trailing rows keep their position.
  //
  // 日本語
  // 行の読み上げ元となる Renderable は、そのホストノードが生きている間だけ存在するので、
  // ブリッジは要素ごとにキャッシュする: 再マウントされた行は新しいインスタンスとして届き、再び読み上げに
  // 追加されてしまう。キー付きの項目配列はネストした配列の子で、自分専用のフラグメント（fragment）の位置を
  // 持つので、後に続く行（ヘルプなど）は位置を保つ。
  // 【補足】つまり、項目が追加されたりウィンドウがずれたりしても、操作ヘルプは再マウントされず
  // 読み上げは 1 回だけになることを検証する。cache（WeakMap）で同じ DOM 要素には同じ Renderable を返す。
  const cache = new WeakMap<Element, Renderable>();
  const publicNode = (element: Element): Renderable => {
    const leaf = element.tagName === 'MARKDOWN' || element.tagName === 'SPAN';
    const prototype =
      element.tagName === 'MARKDOWN'
        ? MarkdownRenderable.prototype
        : element.tagName === 'SPAN'
          ? TextBufferRenderable.prototype
          : Renderable.prototype;
    let node = cache.get(element);
    if (!node) {
      node = Object.assign(Object.create(prototype), {
        id: element.getAttribute('data-id') ?? '',
        visible: true,
        isDestroyed: false,
        children: [] as Renderable[],
      }) as Renderable & { children: Renderable[] };
      cache.set(element, node);
    }
    Object.assign(node, {
      content: element.getAttribute('content') ?? '',
      plainText: element.textContent ?? '',
      children: leaf ? [] : [...element.children].map(publicNode),
    });
    return node;
  };
  const events = new EventEmitter();
  let output = '';
  const presentation = new ScreenReaderPresentation(
    new ScreenReaderOutputWriter((chunk) => {
      output += chunk;
    }),
  );
  const history = Object.assign(Object.create(Renderable.prototype), {
    id: 'screen-reader-history',
    visible: true,
    isDestroyed: false,
    children: [] as Renderable[],
  }) as Renderable & { children: Renderable[] };
  const root = Object.assign(Object.create(Renderable.prototype), {
    id: '',
    visible: true,
    isDestroyed: false,
    children: [history],
  }) as Renderable;
  const owner = {};
  const stop = presentation.observeFrames(events, () => root);
  const helpCount = () =>
    (output.match(/Shift\+Up\/Down or PageUp\/Down to read history/g) ?? [])
      .length;
  const user = (id: string): LiveHistoryItem => ({
    kind: 'user',
    id,
    text: `Body ${id}`,
  });
  let items: LiveHistoryItem[] = [user('h1')];
  const view = render(
    <OpenTuiTranscriptView
      screenReader
      items={items}
      availableTerminalHeight={40}
    />,
  );
  const frame = (height: number) => {
    view.rerender(
      <OpenTuiTranscriptView
        screenReader
        items={items}
        availableTerminalHeight={height}
      />,
    );
    history.children = [...view.container.children].map(publicNode);
    presentation.setHistory(owner, items);
    events.emit('frame');
  };
  try {
    frame(40);
    expect(helpCount()).toBe(1);
    for (const id of ['h2', 'h3', 'h4']) {
      items = [...items, user(id)];
      frame(40);
    }
    expect(helpCount()).toBe(1);
    // A long transcript whose bottom-anchored window slides on every arrival.
    // 末尾基準のウィンドウが、項目が届くたびにずれていく長いトランスクリプト。
    items = Array.from({ length: 40 }, (_, i) => user(`long-${i}`));
    frame(12);
    expect(helpCount()).toBe(1);
    for (let i = 40; i < 46; i++) {
      items = [...items, user(`long-${i}`)];
      frame(12);
    }
    expect(helpCount()).toBe(1);
  } finally {
    stop();
    view.unmount();
  }
});
