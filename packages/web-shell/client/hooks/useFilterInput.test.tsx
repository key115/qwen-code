// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { useFilterInput, type UseFilterInputResult } from './useFilterInput';

// 【補足】このファイルの役割: useFilterInput.ts（一覧ダイアログの検索欄フック）の単体テスト。
// IME（日本語/中国語入力）の変換中は絞り込み値（filterValue）を更新せず、確定時（compositionend）に
// 1 回だけ反映すること、キャンセルされた変換では onFilterChange を呼ばないことを検証する。
// テスト方式: jsdom 上で react-dom/client の createRoot により小さな Harness コンポーネントを描画し、
// 本物の input / composition の DOM イベントを dispatch して挙動を観察する（Testing Library は使わない）。

// 【補足】React に「テスト環境なので更新は act() で包まれる」と知らせるグローバルフラグ。
// これが無いと act() 使用時に警告が出る。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】フックの最新の戻り値を毎レンダーで保存し、テスト側から filterValue を読むための変数。
let latest: UseFilterInputResult | null = null;

// 【補足】フックを呼ぶだけのテスト用コンポーネント（harness）。React のフックはコンポーネント内でしか
// 呼べないため必要。inputProps を <input> に展開し、実際の DOM イベント経由でフックを動かす。
function Harness({
  onFilterChange,
}: {
  onFilterChange?: (value: string) => void;
}) {
  const result = useFilterInput(onFilterChange);
  latest = result;
  return <input {...result.inputProps} />;
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(onFilterChange?: (value: string) => void) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<Harness onFilterChange={onFilterChange} />);
  });
}

function input(): HTMLInputElement {
  return container!.querySelector('input')!;
}

// React installs a value tracker on the input element, so assigning `.value`
// directly is ignored by its onChange. Use the prototype's native setter so the
// tracker observes the change and React fires onChange.
//
// 日本語
// React は input 要素に値の追跡器（value tracker）を仕込んでいるため、`.value` に直接代入しても
// onChange は発火しない。プロトタイプ（HTMLInputElement.prototype）が持つ本来の setter を使えば、
// 追跡器が変更を検知して React が onChange を発火する。
const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
  window.HTMLInputElement.prototype,
  'value',
)!.set!;

// 【補足】ユーザーのキー入力を模擬するヘルパー。値をネイティブ setter で設定し、bubbles 付きの
// input イベントを投げる（React はルート要素でイベントをまとめて受け取る委譲方式なので bubbles が必要）。
function type(value: string) {
  act(() => {
    const el = input();
    nativeInputValueSetter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

// 【補足】各テスト後に React ツリーをアンマウントし、DOM とグローバル変数を片付けてテスト間の干渉を防ぐ。
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  latest = null;
});

describe('useFilterInput', () => {
  // 【補足】IME を使わない通常入力では、入力のたびに即座に filterValue と onFilterChange が更新されることを確認。
  it('commits the filter value on plain (non-composition) input', () => {
    const onFilterChange = vi.fn();
    mount(onFilterChange);

    type('abc');
    expect(input().value).toBe('abc');
    expect(latest!.filterValue).toBe('abc');
    expect(onFilterChange).toHaveBeenLastCalledWith('abc');
  });

  // 【補足】IME 変換中（compositionstart〜compositionend）は表示値だけが変わり filterValue は据え置き、
  // 確定時に最終値が 1 回だけ反映されることを確認。変換途中の文字ごとに一覧が再絞り込みされるのを防ぐ仕様の検証。
  it('holds the filter value steady during IME composition, committing on end', () => {
    const onFilterChange = vi.fn();
    mount(onFilterChange);

    act(() => {
      input().dispatchEvent(
        new CompositionEvent('compositionstart', { bubbles: true }),
      );
    });

    // Intermediate pinyin keystrokes update the visible value but not the filter.
    // 変換途中のピンイン入力は、表示値は更新するが絞り込み値は更新しない。
    type('ni');
    type('nih');
    expect(input().value).toBe('nih');
    expect(latest!.filterValue).toBe('');
    expect(onFilterChange).not.toHaveBeenCalled();

    // Committing the composition applies the final value once.
    // 変換を確定すると、最終値が 1 回だけ反映される。
    act(() => {
      const el = input();
      nativeInputValueSetter.call(el, '你好');
      el.dispatchEvent(
        new CompositionEvent('compositionend', { bubbles: true, data: '你好' }),
      );
    });
    expect(latest!.filterValue).toBe('你好');
    expect(onFilterChange).toHaveBeenLastCalledWith('你好');
    // No `input` event followed the compositionend here, so this proves the
    // controlled value is synced by compositionend itself — the field must
    // never display a stale preedit while the list filters by the new value.
    // ここでは compositionend の後に `input` イベントが来ていないので、制御された値（controlled value）が
    // compositionend 自体で同期されることの証明になる。一覧は新しい値で絞り込んでいるのに、
    // 入力欄には古い変換途中の文字（preedit）が残っている、という状態になってはならない。
    expect(input().value).toBe('你好');
  });

  // 【補足】Esc などで変換をキャンセルし値が元に戻った場合、onFilterChange を呼ばないことを確認。
  // 呼んでしまうと、ダイアログ側の選択状態（削除ダイアログのチェック等）がリセットされてしまう。
  it('ignores a cancelled composition that leaves the value unchanged', () => {
    const onFilterChange = vi.fn();
    mount(onFilterChange);

    type('abc');
    expect(onFilterChange).toHaveBeenCalledTimes(1);

    // Start a composition, type an intermediate pinyin char, then cancel it
    // (e.g. Esc): the visible value returns to 'abc' and compositionend fires.
    // 変換を開始し、途中のピンイン文字を 1 つ入力してからキャンセルする（例: Esc）。
    // 表示値は 'abc' に戻り、compositionend が発火する。
    act(() => {
      input().dispatchEvent(
        new CompositionEvent('compositionstart', { bubbles: true }),
      );
    });
    type('abcn');
    act(() => {
      const el = input();
      nativeInputValueSetter.call(el, 'abc');
      el.dispatchEvent(
        new CompositionEvent('compositionend', { bubbles: true, data: '' }),
      );
    });

    // The committed filter never changed, so consumers must not be notified —
    // a notification would reset dialog selection state (e.g. delete checks).
    // 確定済みの絞り込み値は一度も変わっていないので、利用側に通知してはならない。
    // 通知するとダイアログの選択状態（例: 削除対象のチェック）がリセットされてしまう。
    expect(latest!.filterValue).toBe('abc');
    expect(onFilterChange).toHaveBeenCalledTimes(1);

    // A real edit afterwards still commits normally.
    // その後の実際の編集は通常どおり確定される。
    type('abcd');
    expect(latest!.filterValue).toBe('abcd');
    expect(onFilterChange).toHaveBeenLastCalledWith('abcd');
  });
});
