// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { getTranslator } from '../i18n';
import { WorkspaceIndicator } from './WorkspaceIndicator';
import styles from './ChatEditor.module.css';
import accentStyles from './WorkspaceAccent.module.css';

// 【補足】このファイルの役割: 入力欄ツールバーのワークスペース表示チップ WorkspaceIndicator
// （client/components/WorkspaceIndicator.tsx、ChatEditor.tsx から使われる）の単体テスト。
// - フルパス（cwd）はネイティブの title 属性ではなく Radix のホバーツールチップで見せること
// - コンパクト表示（名前を隠してアイコンのみ）でもツールチップと色分け（アクセント）が効くこと
// - アクセシブルなラベルのローカライズ
// CSS Modules のクラス名は import したオブジェクト（styles / accentStyles）経由で照合する。

// Radix Tooltip only mounts its content while open, and opens on a mouse
// `pointermove` over the trigger after `delayDuration`. jsdom has no
// `PointerEvent`, so a plain bubbling `pointermove` Event stands in (Radix reads
// `event.pointerType`, which is `undefined` here → treated as non-touch).
//
// 日本語
// Radix の Tooltip は開いている間だけ中身をマウントし、トリガー上でマウスの `pointermove` が起きてから
// `delayDuration` 経過後に開く。jsdom には `PointerEvent` が無いので、バブリングする普通の `pointermove`
// Event で代用する（Radix は `event.pointerType` を読むが、ここでは `undefined` になり、タッチ以外として扱われる）。
// 【補足】300ms 進めるのは遅延時間を確実に超えるため（偽タイマー前提。呼ぶ側で vi.useFakeTimers() する）。
function openTooltip(chip: HTMLElement) {
  act(() => {
    chip.dispatchEvent(new Event('pointermove', { bubbles: true }));
    vi.advanceTimersByTime(300);
  });
}

describe('WorkspaceIndicator', () => {
  // 【補足】チップは操作できない output 要素で、短い名前を表示し、フルパスは title 属性ではなく
  // ホバー時の Radix ツールチップで表示されることを検証（git ブランチのチップと見た目・挙動を揃えるため）。
  it('reveals the full cwd via a hover tooltip, not a native title', () => {
    vi.useFakeTimers();
    const name = 'api';
    const title = '/work/services/a-very-long-web-shell-workspace-path/api';
    const ariaLabel = `Workspace: ${name}`;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <WorkspaceIndicator name={name} title={title} ariaLabel={ariaLabel} />,
      );
    });

    const chip = container.querySelector<HTMLElement>(
      `[aria-label="${ariaLabel}"]`,
    );
    if (!chip) throw new Error('workspace chip was not rendered');
    expect(chip.tagName).toBe('OUTPUT');
    expect(chip.textContent).toContain(name);
    // Non-interactive chip: no button, and no native `title` — the full cwd
    // rides in the Radix hover tooltip, matching the git branch chip.
    // 操作対象ではないチップ: ボタンは無く、ネイティブの `title` も無い。フルパスは
    // git ブランチのチップと同じく Radix のホバーツールチップで表示する。
    expect(container.querySelector('button')).toBeNull();
    expect(chip.getAttribute('title')).toBeNull();
    expect(chip.getAttribute('data-web-shell-workspace-title')).toBe(title);

    // The headline behaviour: hovering renders the Radix tooltip with the full
    // cwd (guards against it rendering the short `name` or nothing at all).
    // この機能の中心となる振る舞い: ホバーするとフルパスを含む Radix ツールチップが描画される
    // （短い `name` を出してしまう、あるいは何も出ないという退行を防ぐ）。
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    openTooltip(chip);
    const tooltip = document.querySelector('[role="tooltip"]');
    expect(tooltip?.textContent).toBe(title);
    expect(tooltip?.textContent).not.toBe(name);

    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  // 【補足】compact 指定時に名前を隠すクラスが付き、それでもツールチップでフルパスを確認できることを検証。
  it('keeps the full cwd discoverable when the name collapses in compact mode', () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <WorkspaceIndicator
          name="api"
          title="/work/api"
          ariaLabel="Workspace: api"
          compact
        />,
      );
    });

    const chip = container.querySelector<HTMLElement>(
      '[data-web-shell-workspace]',
    );
    if (!chip) throw new Error('workspace chip was not rendered');
    // Compact must actually apply the icon-only class...
    // compact では実際にアイコンのみ表示用のクラスが付くこと…
    expect(chip.className).toContain('workspaceChipCompact');
    expect(chip.getAttribute('data-web-shell-workspace-title')).toBe(
      '/work/api',
    );

    // ...and the tooltip must still reveal the cwd once the name is hidden, so a
    // narrow / mobile composer can tell which workspace the pane targets.
    // …そして名前が隠れた後もツールチップでフルパスが分かること。これにより、幅の狭い入力欄や
    // モバイルでも、そのペインがどのワークスペース宛てかを判別できる。
    openTooltip(chip);
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
      '/work/api',
    );

    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  // 【補足】color 指定があれば、compact でも色名クラスとアクセント修飾クラスが付くことを検証。
  it('tints the chip with the workspace accent so it stays distinct when compact', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <WorkspaceIndicator
          name="api"
          title="/work/api"
          ariaLabel="Workspace: api"
          color="blue"
          compact
        />,
      );
    });

    const chip = container.querySelector<HTMLElement>(
      '[data-web-shell-workspace]',
    );
    if (!chip) throw new Error('workspace chip was not rendered');
    // The accent (color-name class + the accented modifier) rides on the chip
    // even in compact mode, where the name is hidden — so the icon-only chip is
    // still distinguishable per workspace instead of a generic folder. Assert on
    // the imported class names (not string literals) so a CSS-module naming
    // change can't silently make these substring checks meaningless.
    //
    // 日本語
    // アクセント（色名のクラス＋アクセント付きの修飾クラス）は、名前が隠れる compact 表示でもチップに付く。
    // そのためアイコンだけのチップでも、汎用のフォルダアイコンではなくワークスペースごとに区別できる。
    // 文字列リテラルではなく import したクラス名で照合しているのは、CSS Modules の命名規則が変わったときに
    // 部分一致チェックが気付かないうちに無意味になるのを防ぐため。
    expect(chip.className).toContain(styles.workspaceChipCompact);
    expect(chip.className).toContain(accentStyles.blue);
    expect(chip.className).toContain(styles.workspaceChipAccented);

    act(() => root.unmount());
    container.remove();
  });

  // 【補足】通常（展開）表示でもアクセントが付き、compact 用クラスは付かないことを検証。
  it('applies the accent in expanded mode too, not only when compact', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <WorkspaceIndicator
          name="infra"
          title="/work/infra"
          ariaLabel="Workspace: infra"
          color="purple"
        />,
      );
    });

    const chip = container.querySelector<HTMLElement>(
      '[data-web-shell-workspace]',
    );
    if (!chip) throw new Error('workspace chip was not rendered');
    // Guards against a refactor that accidentally gates the accent on `compact`:
    // the accent classes must be present, and the compact class absent.
    // リファクタリングで誤ってアクセントを `compact` のときだけに限定してしまうのを防ぐ:
    // アクセントのクラスは存在し、compact のクラスは存在しないこと。
    expect(chip.className).toContain(accentStyles.purple);
    expect(chip.className).toContain(styles.workspaceChipAccented);
    expect(chip.className).not.toContain(styles.workspaceChipCompact);

    act(() => root.unmount());
    container.remove();
  });

  // 【補足】color 未指定ならアクセント用クラスを付けない（既定の見た目のまま）ことを検証。
  it('adds no accent classes when no color is given', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <WorkspaceIndicator name="api" title="/work/api" ariaLabel="ws" />,
      );
    });

    const chip = container.querySelector<HTMLElement>(
      '[data-web-shell-workspace]',
    );
    expect(chip?.className).not.toContain(styles.workspaceChipAccented);

    act(() => root.unmount());
    container.remove();
  });

  // 【補足】aria-label に使う翻訳キー workspace.paneLabel が英語・簡体字中国語で正しく展開されることを検証。
  it('localizes the accessible workspace label', () => {
    expect(getTranslator('en')('workspace.paneLabel', { name: 'api' })).toBe(
      'Workspace: api',
    );
    expect(getTranslator('zh-CN')('workspace.paneLabel', { name: 'api' })).toBe(
      '工作区：api',
    );
  });
});
