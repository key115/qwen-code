/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: externalImportApproval.ts のテスト。AGENTS.md の `@import` がプロジェクト外の
// ファイルを参照するときの「常に許可」をユーザー設定へ保存する 2 つの関数を検証する:
//   - approveExternalImportsForProject(): security.approvedExternalImportProjects にプロジェクトを追加
//   - enableAllExternalImports(): security.enableAllExternalImports を true にする
// LoadedSettings はモック（updateValue / setValue だけを持つ偽物）にして、どんな引数で書き込むかを確認する。
import { coreEvents } from '@qwen-code/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】vi.hoisted は、囲んだ処理を import より前（ファイル先頭）に巻き上げて実行させる vitest の仕組み。
// ここでは vi.mock で使わないが、モック関数を 1 か所にまとめて定義する目的で使っている。
const mocks = vi.hoisted(() => ({
  updateValue: vi.fn(),
  setValue: vi.fn(),
}));

import {
  approveExternalImportsForProject,
  enableAllExternalImports,
} from './externalImportApproval.js';
import { SettingScope, type LoadedSettings } from './settings.js';

describe('externalImportApproval', () => {
  // 【補足】呼び出し履歴を消し、書き込みが成功（true）する状態を既定にする。
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.updateValue.mockReturnValue(true);
    mocks.setValue.mockReturnValue(true);
  });

  // 【補足】テスト用の偽の LoadedSettings。`as unknown as LoadedSettings` は型チェックを迂回する二段キャスト
  // （Java の強制キャストに近いが、実行時の検査は一切ない）。
  const settings = {
    user: { path: '/user/settings.json', readOnly: false },
    updateValue: mocks.updateValue,
    setValue: mocks.setValue,
  } as unknown as LoadedSettings;

  // 【補足】updateValue に「現在値を受け取り新しい配列を返す関数（updater）」を渡す形式であることを確認し、
  // その updater を取り出して直接呼ぶことで、既存リストへの追加と重複排除を検証する。
  // 書き込み直前に読んだ最新値を元に更新するので、他プロセスの変更を上書きしにくい設計。
  it('appends and deduplicates projects from the value read inside the mutation', () => {
    expect(approveExternalImportsForProject('/project/new', settings)).toBe(
      true,
    );

    expect(mocks.updateValue).toHaveBeenCalledWith(
      SettingScope.User,
      'security.approvedExternalImportProjects',
      expect.any(Function),
    );
    const updater = mocks.updateValue.mock.calls[0][2] as (
      current: unknown,
    ) => unknown;
    expect(updater(['/project/existing'])).toEqual([
      '/project/existing',
      '/project/new',
    ]);
    expect(updater(['/project/new'])).toEqual(['/project/new']);
  });

  // 【補足】User 設定が読み取り専用、またはパスが空（保存先なし）の場合は、書き込みを行わず false を返し、
  // 「Cannot save permanent approval」というエラー通知（coreEvents.emitFeedback）を出すこと。
  // 黙って失敗すると、利用者は許可したつもりなのに次回また確認される、という混乱が生じるため。
  it.each([
    { path: '/user/settings.json', readOnly: true },
    { path: '', readOnly: false },
  ])(
    'rejects permanent approvals for a non-persistable User layer: %j',
    (user) => {
      const feedback = vi
        .spyOn(coreEvents, 'emitFeedback')
        .mockImplementation(() => {});
      const readonly = { ...settings, user } as LoadedSettings;
      try {
        expect(approveExternalImportsForProject('/project/new', readonly)).toBe(
          false,
        );
        expect(enableAllExternalImports(readonly)).toBe(false);
        expect(mocks.updateValue).not.toHaveBeenCalled();
        expect(mocks.setValue).not.toHaveBeenCalled();
        expect(feedback).toHaveBeenCalledWith(
          'error',
          expect.stringContaining('Cannot save permanent approval'),
        );
      } finally {
        feedback.mockRestore();
      }
    },
  );

  // 【補足】全体許可フラグは配列ではないので、updateValue ではなく単純な setValue で true を書き込む。
  it('uses a scalar field mutation for the global approval flag', () => {
    expect(enableAllExternalImports(settings)).toBe(true);

    expect(mocks.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'security.enableAllExternalImports',
      true,
    );
  });
});
