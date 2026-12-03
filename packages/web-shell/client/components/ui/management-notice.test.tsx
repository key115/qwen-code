// @vitest-environment jsdom
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ManagementNotice } from './management-notice';

// 【補足】このファイルの役割: 管理画面（SkillsManagerPage / ExtensionsManagerPage）で使う
// 通知バナー部品 ./management-notice.tsx の表示・自動消去の挙動を検証する。
// tone（種類）ごとの仕様:
// - success / info: 3 秒後に自動で onDismiss が呼ばれて消える
// - error: 自動では消えない（ユーザーに確実に見せるため）が、閉じるボタンで消せる
// - progress: 処理中表示なので自動でも手動でも消せない（閉じるボタン自体が無い）

// 【補足】React に「act() を使うテスト環境」であることを伝え、act 警告を出さないようにする。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】描画したルートを記録し、afterEach でまとめてアンマウントするためのリスト。
const mounted: Array<{ container: HTMLElement; root: Root }> = [];

// 【補足】指定 tone で通知を描画するヘルパー。onDismiss はモック関数（vi.fn()）で、
// 「消去コールバックが呼ばれたか」を後から検証できる。noticeKey に tone を渡しているのは、
// コンポーネントが noticeKey/tone の変化でタイマーをリセットする仕組みのため（ここでは固定値で十分）。
function renderNotice(
  tone: ComponentProps<typeof ManagementNotice>['tone'],
  onDismiss = vi.fn(),
) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ container, root });
  act(() =>
    root.render(
      <ManagementNotice
        tone={tone}
        noticeKey={tone}
        closeLabel="Close"
        onDismiss={onDismiss}
      >
        Notice
      </ManagementNotice>,
    ),
  );
  return { container, onDismiss };
}

describe('ManagementNotice', () => {
  // 【補足】各テスト後に描画物を片付け、偽タイマー（fake timers）を本物に戻す。
  // mounted.splice(0) は配列を空にしつつ中身を取り出すイディオム。
  afterEach(() => {
    for (const { container, root } of mounted.splice(0)) {
      act(() => root.unmount());
      container.remove();
    }
    vi.useRealTimers();
  });

  // 【補足】it.each で success と info の 2 ケースを同じ手順で検証（%s に tone が入る）。
  // 偽タイマーで時間を 3 秒進め、実時間を待たずに自動消去を確認する。
  it.each(['success', 'info'] as const)('auto-dismisses %s notices', (tone) => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();
    renderNotice(tone, onDismiss);
    act(() => vi.advanceTimersByTime(3_000));
    expect(onDismiss).toHaveBeenCalledOnce();
  });

  // 【補足】エラーは 10 秒経っても自動で消えず、閉じるボタン（aria-label="Close"）のクリックで
  // 初めて onDismiss が 1 回呼ばれることを確認する。
  it('keeps errors visible and allows manual dismissal', () => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();
    const view = renderNotice('error', onDismiss);
    act(() => vi.advanceTimersByTime(10_000));
    expect(onDismiss).not.toHaveBeenCalled();
    const button = view.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Close"]',
    );
    expect(button).not.toBeNull();
    act(() => button?.click());
    expect(onDismiss).toHaveBeenCalledOnce();
  });

  // 【補足】処理中（progress）は閉じるボタンが描画されず、時間経過でも消えないことを確認する。
  // 処理完了前に通知が消えて進捗が分からなくなるのを防ぐ仕様。
  it('keeps progress visible and cannot be dismissed', () => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();
    const view = renderNotice('progress', onDismiss);
    expect(
      view.container.querySelector('button[aria-label="Close"]'),
    ).toBeNull();
    act(() => vi.advanceTimersByTime(10_000));
    expect(onDismiss).not.toHaveBeenCalled();
  });
});
