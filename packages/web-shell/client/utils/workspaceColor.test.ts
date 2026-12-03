/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonCapabilities } from '@qwen-code/sdk/daemon';
import { workspaceAccentColor } from './workspaceColor';

// 【補足】このファイルの役割: workspaceAccentColor()（utils/workspaceColor.ts）の単体テスト。
// Web Shell は 1 つのデーモンで複数のワークスペース（作業ディレクトリ）を扱えるため、
// components/ChatPane.tsx がペインごとにワークスペースを色分けするアクセント色をこの関数で決める。
// 色はデーモンが公開する capabilities.workspaces の並び順で決まり、6 色のパレットを循環する。

// 【補足】テスト用に、与えた cwd 一覧を持つデーモン機能情報（DaemonCapabilities）を組み立てるヘルパー。
// 先頭を primary（主ワークスペース）とする。`as DaemonCapabilities` は型アサーション（キャスト）で、
// テストに不要な他のプロパティを省略するために使っている。
function capabilities(cwds: string[]): DaemonCapabilities {
  return {
    v: 1,
    workspaceCwd: cwds[0],
    workspaces: cwds.map((cwd, index) => ({
      id: `w${index}`,
      cwd,
      primary: index === 0,
      trusted: true,
    })),
  } as DaemonCapabilities;
}

describe('workspaceAccentColor', () => {
  // 【補足】色はワークスペースの並び順で決まり、primary（先頭）は常に最初の色（blue）になる。
  it('keys the color off the workspace position so the primary is always first', () => {
    const caps = capabilities(['/work/api', '/work/web', '/work/infra']);
    expect(workspaceAccentColor('/work/api', caps)).toBe('blue');
    expect(workspaceAccentColor('/work/web', caps)).toBe('green');
    expect(workspaceAccentColor('/work/infra', caps)).toBe('purple');
  });

  // 【補足】同じ cwd なら何度呼んでも同じ色、異なるワークスペースなら異なる色になる。
  it('returns a stable color per cwd and distinct colors for different workspaces', () => {
    const caps = capabilities(['/work/api', '/work/web']);
    expect(workspaceAccentColor('/work/web', caps)).toBe(
      workspaceAccentColor('/work/web', caps),
    );
    expect(workspaceAccentColor('/work/web', caps)).not.toBe(
      workspaceAccentColor('/work/api', caps),
    );
  });

  it('cycles the six-color palette once there are more workspaces', () => {
    const caps = capabilities([
      '/w0',
      '/w1',
      '/w2',
      '/w3',
      '/w4',
      '/w5',
      '/w6',
    ]);
    // The seventh workspace wraps back to the first color.
    // 7 番目のワークスペースは最初の色に戻る（6 色を循環する）。
    expect(workspaceAccentColor('/w6', caps)).toBe(
      workspaceAccentColor('/w0', caps),
    );
  });

  it('falls back to a stable hashed color when the cwd is not advertised', () => {
    const caps = capabilities(['/work/api']);
    const first = workspaceAccentColor('/not/listed/yet', caps);
    expect(first).toBeDefined();
    // Deterministic: the same unlisted cwd always resolves to the same color,
    // so a pane whose runtime resolves after mount doesn't flicker.
    // 決定的（deterministic）: 一覧にない同じ cwd は常に同じ色になる。
    // そのため、マウント後にランタイムが解決されるペインでも色がちらつかない。
    // 【補足】一覧にない cwd は文字列のハッシュ値からパレットの色を選ぶ。
    expect(workspaceAccentColor('/not/listed/yet', caps)).toBe(first);
  });

  // 【補足】cwd が undefined や空文字なら undefined を返し、呼び出し側（ChatPane）がアクセント色を付けない。
  it('returns undefined for a missing cwd so callers can skip the accent', () => {
    expect(
      workspaceAccentColor(undefined, capabilities(['/w0'])),
    ).toBeUndefined();
    expect(workspaceAccentColor('', capabilities(['/w0']))).toBeUndefined();
  });
});
