/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The status derivation is tested through the hook rather than through
 * `AppContainer`: the write-per-transition property is the whole point of
 * extracting it, and asserting a call count through a component of several
 * thousand lines would measure the harness rather than the rule.
 */
// 状態の判定は AppContainer を通さず、フックを直接使って検証します。
// 状態が遷移するたびに1回だけ書き込む性質がフックを切り出した理由です。
// 数千行あるコンポーネント経由で呼び出し回数を確認すると、規則自体より周辺の挙動を測ることになります。

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '../../test-utils/render.js';
import { StreamingState } from '../types.js';
import {
  deriveSessionStatus,
  useSessionRegistryStatus,
} from './useSessionRegistryStatus.js';

// 【補足】このファイルの役割: useSessionRegistryStatus.ts（AppContainer.tsx から呼ばれる）の単体テスト。
// このフックは、同じマシン上の他の Qwen Code セッション（ピア）が参照する「セッションレジストリ」
// （共有ディレクトリ内のファイル）に、このセッションの状態 'idle' / 'busy' / 'waiting' / 'shell' を書き込む。
// deriveSessionStatus は StreamingState（応答中・確認待ち・待機中）とシェルモードから状態を決める純粋関数。
// 書き込み関数 refreshSessionRegistryEntry をモックにし、実際のファイル書き込みをせずに呼び出し回数を検証する。
const refreshSessionRegistryEntry = vi.hoisted(() => vi.fn());

vi.mock('@qwen-code/core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/core')>();
  return { ...actual, refreshSessionRegistryEntry };
});

// 【補足】renderHook に渡す props の型。state はモデルの応答状態、shell は入力欄がシェルモード（! で始まるコマンド入力）か。
interface Props {
  state: StreamingState;
  shell: boolean;
}

// 【補足】props を変えて rerender できる形でフックを描画するヘルパー。renderHook<void, Props> は
// 「戻り値なし・props 型は Props」というジェネリクス指定（Java のジェネリクスと同様の型引数）。
const renderStatus = (initialProps: Props) =>
  renderHook<void, Props>(
    ({ state, shell }) => useSessionRegistryStatus(state, shell),
    { initialProps },
  );

// 【補足】状態判定の規則: 応答中→busy、確認待ち→waiting、待機中かつシェルモード→shell、それ以外の待機中→idle。
describe('deriveSessionStatus', () => {
  it('reports an idle session', () => {
    expect(deriveSessionStatus(StreamingState.Idle, false)).toBe('idle');
  });

  it('reports a responding session as busy', () => {
    expect(deriveSessionStatus(StreamingState.Responding, false)).toBe('busy');
  });

  it('reports a confirmation prompt as waiting', () => {
    expect(
      deriveSessionStatus(StreamingState.WaitingForConfirmation, false),
    ).toBe('waiting');
  });

  it('reports shell mode on an otherwise idle session', () => {
    expect(deriveSessionStatus(StreamingState.Idle, true)).toBe('shell');
  });

  it('lets model activity outrank shell mode', () => {
    // A peer asking "can this session take work now?" is answered by the agent
    // being mid-turn, whatever the prompt happens to be doing.
    // ピアがこのセッションで今作業を受け付けられるか尋ねたときは、エージェントがターンの実行中かどうかで応答します。
    // 入力欄の状態には依存しません。
    expect(deriveSessionStatus(StreamingState.Responding, true)).toBe('busy');
    expect(
      deriveSessionStatus(StreamingState.WaitingForConfirmation, true),
    ).toBe('waiting');
  });
});

// 【補足】フックの「状態が変わったときだけ書き込む」性質を検証する。[AC5][AC6] は設計上の受け入れ条件の番号と思われる【推測】。
describe('useSessionRegistryStatus', () => {
  beforeEach(() => {
    refreshSessionRegistryEntry.mockReset();
  });

  it('[AC5] publishes the initial status once', async () => {
    await renderStatus({ state: StreamingState.Idle, shell: false });

    expect(refreshSessionRegistryEntry).toHaveBeenCalledTimes(1);
    expect(refreshSessionRegistryEntry).toHaveBeenCalledWith({ status: 'idle' });
  });

  it('[AC6] does not publish again when the status is unchanged', async () => {
    const { rerender } = await renderStatus({
      state: StreamingState.Idle,
      shell: false,
    });

    // The host component re-renders about once a second; a write per render
    // would touch a directory every peer on the machine scans.
    // 親コンポーネントはおよそ毎秒再描画されます。
    // 描画のたびに書き込むと、同じマシンの全ピアが監視するディレクトリがそのたびに更新されます。
    for (let i = 0; i < 20; i++) {
      rerender({ state: StreamingState.Idle, shell: false });
    }

    expect(refreshSessionRegistryEntry).toHaveBeenCalledTimes(1);
  });

  it('[AC5] publishes each transition exactly once', async () => {
    const { rerender } = await renderStatus({
      state: StreamingState.Idle,
      shell: false,
    });

    rerender({ state: StreamingState.Responding, shell: false });
    rerender({ state: StreamingState.Responding, shell: false });
    rerender({ state: StreamingState.WaitingForConfirmation, shell: false });
    rerender({ state: StreamingState.Idle, shell: true });

    expect(refreshSessionRegistryEntry.mock.calls.map(([arg]) => arg)).toEqual([
      { status: 'idle' },
      { status: 'busy' },
      { status: 'waiting' },
      { status: 'shell' },
    ]);
  });

  it('[AC6] ignores an input change that does not move the status', async () => {
    const { rerender } = await renderStatus({
      state: StreamingState.Responding,
      shell: false,
    });

    // Shell mode toggling under an active turn changes an input but not the
    // answer, so it must not reach the registry.
    // ターン実行中にシェルモードを切り替えると判定の入力は変わりますが、結果は同じです。
    // この場合はレジストリに書き込まないことを確認します。
    rerender({ state: StreamingState.Responding, shell: true });
    rerender({ state: StreamingState.Responding, shell: false });

    expect(refreshSessionRegistryEntry).toHaveBeenCalledTimes(1);
    expect(refreshSessionRegistryEntry).toHaveBeenCalledWith({ status: 'busy' });
  });
});
