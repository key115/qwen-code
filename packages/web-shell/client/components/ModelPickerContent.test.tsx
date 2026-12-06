// @vitest-environment jsdom

import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  WebShellModelPickerContext,
  WebShellModelPickerMount,
} from '../model-picker';
import { WebShellPortalRootContext } from '../portalRoot';
import {
  isModelPickerOverlayEvent,
  ModelPickerContent,
  useModelPickerOverlays,
} from './ModelPickerContent';

// 【補足】このファイルの役割: ModelPickerContent.tsx のテスト。Web Shell を埋め込むホストアプリが
// モデル選択ポップオーバーに独自 UI を差し込む「マウント関数」（mount → { update, dispose }）の
// ライフサイクルを検証する。主な観点:
// - 同じ mount 関数なら再マウントせず update だけを呼ぶ / 閉じたら dispose する
// - mount 関数が null を返す・例外を投げる・update が失敗する場合は、途中まで書かれた DOM を消して
//   既定表示（fallback = "Native model"）に戻す
// - StrictMode（開発時にエフェクトを 2 回実行する React のモード）でも mount と dispose が必ず対になる
// - Shadow DOM 越しのイベントでもオーバーレイ内の操作だと判定できる
// mount は vi.fn<Mount>(...) で型付きモックとして作り、呼び出し回数と引数を検査している。

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】マウント関数に渡す context の初期値。overlayContainer はコンポーネント側が生成して
// 付与するので、Omit<型, 'キー'>（指定プロパティを除いた型を作る TypeScript のユーティリティ型）で除いている。
const initialContext: Omit<WebShellModelPickerContext, 'overlayContainer'> = {
  composerId: 'composer-a',
  sessionId: 'session-a',
  currentModelId: 'model-a',
  language: 'en',
  theme: 'light',
};

type Mount = WebShellModelPickerMount<WebShellModelPickerContext>;
type HarnessProps = {
  open?: boolean;
  mount?: Mount;
  context?: typeof initialContext;
  revision?: object;
};

let root: Root | undefined;
let container: HTMLElement | undefined;
let portal: HTMLElement | undefined;

// 【補足】テスト用の親コンポーネント。実際の呼び出し元（ChatEditor.tsx のモデル選択メニュー）と同様に
// useModelPickerOverlays(open) でオーバーレイ要素を作り、open の間だけ ModelPickerContent を描画する。
function Harness({
  open = true,
  mount,
  context = initialContext,
  revision,
}: HarnessProps) {
  const overlays = useModelPickerOverlays(open);
  return open ? (
    <ModelPickerContent
      mount={mount}
      context={context}
      revision={revision}
      overlayRoot={overlays}
      fallback={<span data-testid="native">Native model</span>}
    />
  ) : null;
}

// 【補足】初回だけ container（本体）と portal（オーバーレイの置き場）を作り、以後は同じ root に
// 再描画する（同一インスタンス上で props を変えて update / dispose の挙動を観測するため）。
// WebShellPortalRootContext で portal を渡すと、オーバーレイ要素はその下に作られる。
function render(props: HarnessProps, strict = false) {
  if (!root) {
    container = document.createElement('div');
    portal = document.createElement('div');
    document.body.append(container, portal);
    root = createRoot(container);
  }
  const content = (
    <WebShellPortalRootContext.Provider value={portal!}>
      <Harness {...props} />
    </WebShellPortalRootContext.Provider>
  );
  act(() =>
    root!.render(strict ? <StrictMode>{content}</StrictMode> : content),
  );
}

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  container?.remove();
  portal?.remove();
  container = undefined;
  portal = undefined;
  vi.restoreAllMocks();
});

describe('ModelPickerContent', () => {
  // 【補足】オーバーレイを Shadow DOM 内へ移し、イベント配信後には composedPath() が空になり
  // target も shadow host（portal）にリターゲットされる状況を作る。それでもキャプチャ段階で記録された
  // イベントとして「このピッカーのオーバーレイ内の操作」と判定でき、別要素や外側のイベントは
  // 誤判定しないことを確認する（外側クリックでポップオーバーを閉じる処理の誤作動防止）。
  it('recognizes delayed shadow events only for their owning picker', () => {
    render({});
    const overlays = portal!.querySelector<HTMLElement>(
      '[data-web-shell-model-picker-overlays]',
    )!;
    const shadow = portal!.attachShadow({ mode: 'open' });
    shadow.append(overlays);
    const button = document.createElement('button');
    overlays.append(button);
    const event = new Event('pointerdown', { bubbles: true, composed: true });
    button.dispatchEvent(event);
    expect(event.composedPath()).toHaveLength(0);
    expect(event.target).toBe(portal);
    expect(isModelPickerOverlayEvent(overlays, event)).toBe(true);
    expect(
      isModelPickerOverlayEvent(document.createElement('div'), event),
    ).toBe(false);
    const outside = new Event('pointerdown', { bubbles: true, composed: true });
    document.body.dispatchEvent(outside);
    expect(isModelPickerOverlayEvent(overlays, outside)).toBe(false);
  });

  // 【補足】context が変わっても mount は 1 回だけで update が新しい context で呼ばれ、DOM ノードも同一のまま。
  // 閉じたら dispose され、オーバーレイ要素も DOM から外れること。
  it('updates one mounted view and its own overlay without remounting', () => {
    const update = vi.fn();
    const dispose = vi.fn();
    const mount = vi.fn<Mount>((target, context) => {
      target.textContent = 'Custom model';
      context.overlayContainer.textContent = 'Custom explanation';
      return { update, dispose };
    });
    render({ mount });
    const node = container!.querySelector(
      '[data-web-shell-model-picker-content]',
    );
    const firstContext = mount.mock.calls[0]![1];
    expect(container!.textContent).toBe('Custom model');
    expect(portal!.contains(firstContext.overlayContainer)).toBe(true);
    expect(portal!.textContent).toBe('Custom explanation');

    const context = { ...initialContext, currentModelId: 'model-b' };
    render({ mount, context });
    expect(mount).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenLastCalledWith({
      ...context,
      overlayContainer: firstContext.overlayContainer,
    });
    expect(
      container!.querySelector('[data-web-shell-model-picker-content]'),
    ).toBe(node);

    render({ mount, context, open: false });
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(firstContext.overlayContainer.isConnected).toBe(false);
    expect(portal!.childElementCount).toBe(0);
  });

  // 【補足】mount 関数が同じでも revision（表示用データの版を表すオブジェクト）の参照が変われば update すること。
  // 同じ参照なら update しない（参照比較で無駄な更新を避ける）。
  it('updates a stable factory when its display map changes', () => {
    const update = vi.fn();
    const mount = vi.fn<Mount>((target) => {
      target.textContent = 'Custom model';
      return { update, dispose() {} };
    });
    const first = {};
    render({ mount, revision: first });
    render({ mount, revision: first });
    expect(update).not.toHaveBeenCalled();

    render({ mount, revision: {} });
    expect(update).toHaveBeenCalledTimes(1);
    expect(mount).toHaveBeenCalledTimes(1);
  });

  // 【補足】mount 関数自体が別物になったら古いビューを dispose して新しく mount し、
  // mount が無くなったら既定表示に戻ってオーバーレイも空になること。
  it('replaces the view when its factory changes and restores native content on removal', () => {
    const dispose = vi.fn();
    const first = vi.fn<Mount>((target) => {
      target.textContent = 'First';
      return { update() {}, dispose };
    });
    const second = vi.fn<Mount>((target) => {
      target.textContent = 'Second';
      return { update() {}, dispose };
    });
    render({ mount: first });
    render({ mount: second });
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(container!.textContent).toBe('Second');

    render({});
    expect(dispose).toHaveBeenCalledTimes(2);
    expect(container!.textContent).toBe('Native model');
    expect(portal!.textContent).toBe('');
  });

  // 【補足】mount が null を返す（＝カスタム表示を辞退）場合も、例外を投げる場合も、
  // 途中で書き込まれた内容を消して既定表示に戻ること。console.error はノイズ抑制のためモックしている。
  it.each(['decline', 'throw'] as const)(
    'clears partial content and overlays when a factory %s',
    (result) => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const mount = vi.fn<Mount>((target, context) => {
        target.textContent = 'Partial content';
        context.overlayContainer.textContent = 'Partial explanation';
        if (result === 'throw') throw new Error('Mount failed');
        return null;
      });
      render({ mount });
      expect(container!.textContent).toBe('Native model');
      expect(portal!.textContent).toBe('');
      expect(
        portal!.querySelector('[data-web-shell-model-picker-overlays]')
          ?.childElementCount,
      ).toBe(0);
      expect(mount).toHaveBeenCalledTimes(1);
    },
  );

  // 【補足】update が失敗したらそのビューを dispose して既定表示に戻す。dispose 自体が例外を投げても
  // フォールバック処理が中断されないこと（ホスト側コードの不具合で Web Shell の UI が壊れないようにする）。
  it('disposes a failed update and falls back even if cleanup throws', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const dispose = vi.fn(() => {
      throw new Error('Cleanup failed');
    });
    const mount = vi.fn<Mount>((target, context) => {
      target.textContent = 'Custom model';
      context.overlayContainer.textContent = 'Explanation';
      return {
        update() {
          throw new Error('Update failed');
        },
        dispose,
      };
    });
    render({ mount });
    render({ mount, context: { ...initialContext, language: 'zh-CN' } });
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(container!.textContent).toBe('Native model');
    expect(portal!.textContent).toBe('');
  });

  // 【補足】閉じて開き直したら、前回のビューを使い回さず新しいオーバーレイ要素で mount し直すこと。
  it('creates a fresh view after the list closes and reopens', () => {
    const dispose = vi.fn();
    const mount = vi.fn<Mount>(() => ({ update() {}, dispose }));
    render({ mount });
    const firstOverlay = mount.mock.calls[0]![1].overlayContainer;
    render({ mount, open: false });
    render({ mount });
    expect(mount).toHaveBeenCalledTimes(2);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(mount.mock.calls[1]![1].overlayContainer).not.toBe(firstOverlay);
  });

  // 【補足】StrictMode ではエフェクトが「実行 → クリーンアップ → 再実行」されるため mount が複数回呼ばれうる。
  // 成功した mount のハンドルそれぞれがちょうど 1 回だけ dispose されること（リークも二重解放も無いこと）。
  it('pairs every successful StrictMode mount with exactly one disposal', () => {
    const handles: Array<ReturnType<typeof vi.fn>> = [];
    const mount = vi.fn<Mount>((target) => {
      target.textContent = 'Custom model';
      const dispose = vi.fn();
      handles.push(dispose);
      return { update() {}, dispose };
    });
    render({ mount }, true);
    expect(handles.length).toBeGreaterThan(0);
    render({ mount, open: false }, true);
    for (const dispose of handles) expect(dispose).toHaveBeenCalledTimes(1);
    expect(portal!.childElementCount).toBe(0);
  });
});
