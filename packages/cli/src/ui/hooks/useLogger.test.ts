/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { act, renderHook } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { useLogger } from './useLogger.js';

// 【補足】このファイルの役割: useLogger.ts（セッションごとにコアの Logger を作って非同期初期化し、
// 完了後に返すフック）のテスト。セッション ID や storage が切り替わったときに、
// 古いセッションのロガーを返したり、遅れて完了した古い初期化で新しいロガーが上書きされたりしないことを検証する。
// 古いロガーが返ると、別セッションの logs.json にプロンプトが記録されてしまう恐れがある。
//
// 【補足】pending には各 Logger の initialize() が返した Promise の resolve 関数（finish）を溜める。
// テスト側が好きな順番で finish() を呼ぶことで、非同期初期化の完了順を自由に制御できる。

const pending = vi.hoisted(
  () => [] as Array<{ sessionId: string; finish: () => void }>,
);
vi.mock('@qwen-code/qwen-code-core/core/logger.js', () => ({
  Logger: class {
    constructor(readonly sessionId: string) {}
    initialize() {
      return new Promise<void>((finish) =>
        pending.push({ sessionId: this.sessionId, finish }),
      );
    }
  },
}));

// 【補足】テスト間で pending 配列を空にする（配列の参照は vi.hoisted で固定なので length = 0 で中身だけ消す）。
beforeEach(() => {
  pending.length = 0;
});

// 【補足】手順: (1) 'old' で描画 → 初期化前なので null。(2) 初期化完了 → ロガーが返る。
// (3) 'new' に切り替え → 新しい初期化が終わるまで古いロガーではなく null。(4) 完了後は新しい別インスタンス。
it('never exposes the previous session logger during asynchronous initialization', async () => {
  const storage = {} as Storage;
  const { result, rerender } = renderHook(({ id }) => useLogger(storage, id), {
    initialProps: { id: 'old' },
  });
  expect(result.current).toBeNull();
  await act(async () => pending[0].finish());
  const oldLogger = result.current;
  expect(oldLogger).not.toBeNull();
  rerender({ id: 'new' });
  expect(result.current).toBeNull();
  await act(async () => pending[1].finish());
  expect(result.current).not.toBeNull();
  expect(result.current).not.toBe(oldLogger);
});

// 【補足】手順: (1) 'old' の初期化が終わる前に 'new' に切り替え、'new' を先に完了させる。
// (2) 遅れて 'old' が完了しても結果は 'new' のまま（cancelled フラグで無視される）。
// (3) 同じ ID でも storage が変わればロガーは null に戻る。(4) アンマウント後に初期化が完了しても null のまま。
it('ignores a late old initialization and invalidates a changed storage owner', async () => {
  const oldStorage = {} as Storage;
  const newStorage = {} as Storage;
  const { result, rerender, unmount } = renderHook(
    ({ id, storage }) => useLogger(storage, id),
    { initialProps: { id: 'old', storage: oldStorage } },
  );
  rerender({ id: 'new', storage: oldStorage });
  await act(async () => pending[1].finish());
  const newLogger = result.current;
  await act(async () => pending[0].finish());
  expect(result.current).toBe(newLogger);
  rerender({ id: 'new', storage: newStorage });
  expect(result.current).toBeNull();
  unmount();
  await act(async () => pending[2].finish());
  expect(result.current).toBeNull();
});
