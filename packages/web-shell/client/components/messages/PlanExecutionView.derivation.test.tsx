// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TodoItem } from '../../adapters/types';
import { I18nProvider } from '../../i18n';
import { TranscriptRenderModeProvider } from '../../transcriptRenderMode';

// Acceptance #10865, graph-side guarantees, pinned by counting rather than
// by inspection:
//  - hovering a node re-renders without re-running the topological layering
//    or the topology serialization;
//  - `measure` runs at most once per animation frame even when a resize
//    storm lands several schedule calls inside one frame.
// In its own file so the module mock cannot reach the behavioural suite
// next to it.
//
// 日本語
// 受け入れ条件 #10865 のうちグラフ側の保証を、目視ではなく回数を数えて固定する:
//  - ノードへのホバーで再描画されても、トポロジカルな層分け（layering）や
//    トポロジーのシリアライズ（JSON 化）が再実行されないこと。
//  - リサイズが連続して同じフレーム内に複数回スケジュールされても、
//    `measure`（レイアウト計測）は 1 アニメーションフレームにつき最大 1 回しか走らないこと。
// モジュールモックが隣の挙動テスト群に影響しないよう、独立したファイルにしている。
//
// 【補足】このファイルの役割: PlanExecutionView（プラン＝TODO 群を依存グラフ DAG として描く
// コンポーネント）の「派生データを無駄に再計算しない」性能面の規律を検証するテスト。
// useMemo 等によるメモ化が壊れると、ホバーのたびに重い再計算が走り UI がもたつく。
// vi.hoisted() は vi.mock() のファクトリより先に評価される変数を作る仕組み
// （vi.mock はファイル先頭に巻き上げられるため、通常の const は参照できない）。
// 【注意: 実装との差異】layerPlanTodos は PlanExecutionView.tsx 内部から同じモジュール内の
// 関数として直接呼ばれている。ESM のモジュールモックはエクスポートを差し替えるだけで
// モジュール内部の参照は差し替えないため、counts.layers は増えない可能性が高い【推測】。
// その場合「層分けが再実行されない」側の検証は常に成立し、実質的な検出力は
// JSON.stringify のスパイ側が担っている。
const counts = vi.hoisted(() => ({ layers: 0 }));

vi.mock('./PlanExecutionView', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./PlanExecutionView')>();
  return {
    ...actual,
    layerPlanTodos: (...args: Parameters<typeof actual.layerPlanTodos>) => {
      counts.layers += 1;
      return actual.layerPlanTodos(...args);
    },
  };
});

// 【補足】モック適用後のモジュールを動的 import で取得する（トップレベル await は ESM で使える）。
const { PlanExecutionView } = await import('./PlanExecutionView');

// 【補足】research → build → verify の直列依存（blockedBy）を持つ 3 件の TODO。3 層の DAG になる。
const todos: TodoItem[] = [
  { id: 'research', content: 'Research', status: 'completed' },
  {
    id: 'build',
    content: 'Build',
    status: 'in_progress',
    blockedBy: ['research'],
  },
  {
    id: 'verify',
    content: 'Verify',
    status: 'pending',
    blockedBy: ['build'],
  },
];

// Each test's tree is unmounted after the test: the graph binds a window
// resize listener, and a leaked listener would double-count the next test's
// resize storm.
// 各テストのツリーはテスト後にアンマウントする。グラフは window の resize リスナーを登録するため、
// リスナーが残ると次のテストのリサイズ連打を二重に数えてしまう。
const roots: Root[] = [];

// 【補足】I18nProvider（翻訳）と TranscriptRenderModeProvider（表示モード）は、
// PlanExecutionView が内部で参照する React Context の提供元。無いと描画時に失敗する。
// act() は React の state 更新・effect をすべて反映させてから戻るテスト用ラッパー。

function mount(): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => {
    root.render(
      <I18nProvider language="en">
        <TranscriptRenderModeProvider>
          <PlanExecutionView todos={todos} tools={[]} tasks={[]} />
        </TranscriptRenderModeProvider>
      </I18nProvider>,
    );
  });
  return container;
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    act(() => root.unmount());
  }
});

describe('PlanExecutionView derivation discipline', () => {
  // 【補足】マウント後の呼び出し回数を基準に記録し、ホバー開始・終了の両方で
  // 再描画は起きる（data-focused が切り替わる）が、回数が増えないことを確かめる。
  it('does not re-run the layering or the topology serialization on hover', () => {
    const container = mount();
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    const layersAfterMount = counts.layers;
    const stringifyAfterMount = stringifySpy.mock.calls.length;

    const buildNode = container
      .querySelector('[data-plan-node-id="build"]')
      ?.closest('article');
    expect(buildNode).toBeTruthy();

    const edges = container.querySelector('[data-plan-edge]')?.closest('svg');
    expect(edges?.getAttribute('data-focused')).toBeNull();

    // jsdom has no PointerEvent; React synthesizes onPointerEnter from a
    // bubbling pointerover, and onPointerLeave from pointerout.
    // jsdom には PointerEvent がない。React は onPointerEnter をバブリングする pointerover から、
    // onPointerLeave を pointerout から合成するので、MouseEvent で代用する。
    act(() => {
      buildNode?.dispatchEvent(
        new MouseEvent('pointerover', { bubbles: true }),
      );
    });

    // The hover did re-render (focus state flipped)...
    // ホバーで再描画は確かに起きた（フォーカス状態が切り替わった）…
    const focused = container.querySelector('[data-plan-edge]')?.closest('svg');
    expect(focused?.getAttribute('data-focused')).toBe('true');

    // ...but the derivation did not re-run: no extra topological layering,
    // no extra topology serialization.
    expect(counts.layers).toBe(layersAfterMount);
    expect(stringifySpy.mock.calls.length).toBe(stringifyAfterMount);

    act(() => {
      buildNode?.dispatchEvent(new MouseEvent('pointerout', { bubbles: true }));
    });
    const unfocused = container
      .querySelector('[data-plan-edge]')
      ?.closest('svg');
    expect(unfocused?.getAttribute('data-focused')).toBeNull();
    expect(counts.layers).toBe(layersAfterMount);
    expect(stringifySpy.mock.calls.length).toBe(stringifyAfterMount);

    stringifySpy.mockRestore();
  });

  it('coalesces a same-frame resize storm into one measure per animation frame', () => {
    const frames: FrameRequestCallback[] = [];
    const animationSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((callback) => {
        frames.push(callback);
        return frames.length;
      });
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockReturnValue({
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        width: 100,
        height: 80,
        right: 100,
        bottom: 80,
        toJSON: () => ({}),
      } as DOMRect);

    const container = mount();
    const nodes = container.querySelectorAll('[data-plan-node-id]').length;
    expect(nodes).toBe(todos.length);

    const framesAfterMount = frames.length;

    // One viewport change lands as several schedule calls in the same
    // frame (the window resize plus, in a real browser, the resize
    // observer's per-node batch). All of them must share a single
    // animation frame, and the frame must run `measure` exactly once.
    act(() => {
      window.dispatchEvent(new Event('resize'));
      window.dispatchEvent(new Event('resize'));
      window.dispatchEvent(new Event('resize'));
    });
    expect(frames.length - framesAfterMount).toBe(1);

    rectSpy.mockClear();
    act(() => {
      frames.at(-1)!(0);
    });
    // One measure pass reads the graph container's rect plus one rect per
    // node — not one batch per schedule call.
    expect(rectSpy.mock.calls.length).toBe(nodes + 1);

    // The next storm schedules one new frame again.
    act(() => {
      window.dispatchEvent(new Event('resize'));
      window.dispatchEvent(new Event('resize'));
    });
    expect(frames.length - framesAfterMount).toBe(2);

    animationSpy.mockRestore();
    rectSpy.mockRestore();
  });
});
