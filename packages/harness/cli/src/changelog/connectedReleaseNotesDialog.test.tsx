/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: changelog/releaseNotesDialog.tsx の ConnectedReleaseNotesDialog
// （useChangelog() のストアと連動するリリースノートダイアログ。/release-notes などのスラッシュコマンドから使う）
// を検証する。ストアから新しいスナップショット（例: 翻訳済みの本文）が届いて再描画されても、
// ユーザーが選んだタブが維持されることを確認する。
import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { renderWithProviders } from '../test-utils/render.js';
import { ConnectedReleaseNotesDialog } from './releaseNotesDialog.js';

// 【補足】useChangelog() が返すエントリー。テスト中に差し替えて「ストアの更新」を再現する。
const mocks = vi.hoisted(() => ({
  entries: [
    { version: '1.0.0', content: 'First notes' },
    { version: '0.9.0', content: 'Second notes' },
  ],
}));

// 【補足】ネットワークやキャッシュを使わず、常に準備完了（status: 'ready'）で mocks.entries を返すようにする。
vi.mock('./useChangelog.js', () => ({
  useChangelog: () => ({ entries: mocks.entries, status: 'ready' }),
}));

describe('ConnectedReleaseNotesDialog', () => {
  // 【補足】手順:
  //   1. 描画後に Tab キー（'\t'）で 2 番目のタブ（0.9.0）に切り替え、その本文が表示されることを確認。
  //   2. 本文だけ翻訳版に差し替えて再描画 → 選択中の 0.9.0 のまま翻訳後の本文が出る（先頭タブに戻らない）。
  //   3. 0.9.0 が一覧から消えた場合は、存在するタブ（1.0.0）に選択を修復する。
  // act() は React の状態更新を確実に反映させてから検証するためのラッパー。
  it('preserves the selected tab across a connected snapshot publish', async () => {
    const rendered = await renderWithProviders(<ConnectedReleaseNotesDialog />);
    await rendered.waitUntilReady();
    act(() => rendered.stdin.write('\t'));
    await rendered.waitUntilReady();
    expect(rendered.lastFrame()).toContain('Second notes');

    mocks.entries = [
      { version: '1.0.0', content: 'TRANSLATED_FIRST' },
      { version: '0.9.0', content: 'TRANSLATED_SECOND' },
    ];
    rendered.rerender(<ConnectedReleaseNotesDialog />);
    await rendered.waitUntilReady();
    expect(rendered.lastFrame()).toContain('TRANSLATED_SECOND');

    mocks.entries = [{ version: '1.0.0', content: 'TRANSLATED_FIRST' }];
    rendered.rerender(<ConnectedReleaseNotesDialog />);
    await rendered.waitUntilReady();
    expect(rendered.lastFrame()).toContain('TRANSLATED_FIRST');
    rendered.unmount();
  });
});
