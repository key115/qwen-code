// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: GitModePopover.tsx（新規セッションの Git 作業モード current / branch / worktree を選ぶ
// ポップオーバー）と、ブランチ名検証関数 validateBranchName のテスト。
// 前半: worktree を選ぶ操作、worktree 作成コマンドのプレビュー表示（シェルのクォート処理を含む）、
//       再オープン時の選択状態の復元、compact 表示での状態バッジ点の CSS 表示を検証する。
// 後半: validateBranchName が不正なブランチ名を拒否し、サーバー側（POST /session）の検証と一致することを検証する。
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonWorkspaceGitStatus } from '@qwen-code/sdk/daemon';
import postcss from 'postcss';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import chatStyles from './ChatEditor.module.css';
import {
  GitModePopover,
  type SessionGitIntent,
  validateBranchName,
} from './GitModePopover';
import popoverStyles from './GitModePopover.module.css';

// 【補足】CSS Modules のクラス名を、ビルド時に変換された実際の名前へ置き換えて 1 つの CSS 文字列にまとめるヘルパー。
// ChatEditor.module.css と GitModePopover.module.css の両方を対象にする。手順:
// 1. postcss でファイルを解析 2. @media などの at-rule を除去 3. セレクタの `.名前` を styles[名前] に置換
// こうして <style> に入れると jsdom の getComputedStyle() で display の値を検証できる。
function compileComponentStyles(): string {
  const sources: Array<{ file: string; styles: Record<string, string> }> = [
    { file: './ChatEditor.module.css', styles: chatStyles },
    { file: './GitModePopover.module.css', styles: popoverStyles },
  ];
  return sources
    .map(({ file, styles }) => {
      const root = postcss.parse(
        readFileSync(resolve(__dirname, file), 'utf8'),
      );
      root.walkAtRules((atRule) => {
        atRule.remove();
      });
      root.walkRules((rule) => {
        rule.selector = rule.selector.replace(
          /\.([A-Za-z_][A-Za-z0-9_-]*)/g,
          (_, name: string) => `.${styles[name] ?? name}`,
        );
      });
      return root.toString();
    })
    .join('\n');
}

// 【補足】onIntentChange は vi.fn() で作ったモック関数。ユーザーの選択結果（SessionGitIntent）が
// 親コンポーネントへ正しく通知されたかを、呼び出し回数と引数で検証するために使う。
describe('GitModePopover worktree selection', () => {
  let container: HTMLDivElement;
  let root: Root;
  const onIntentChange = vi.fn();

  beforeEach(() => {
    onIntentChange.mockClear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  // 【補足】GitModePopover を英語 UI で描画するヘルパー。引数は位置引数で、
  // intent（現在の選択）、status（Git 状態）、compact（アイコンのみ表示）、showDetails（詳細インジケーター表示）、
  // worktreeRoot（worktree を作る親ディレクトリの設定値）。await act(async ...) で非同期の更新まで完了させる。
  async function render(
    intent: SessionGitIntent,
    status?: DaemonWorkspaceGitStatus,
    compact = false,
    showDetails = true,
    worktreeRoot?: string,
  ) {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <GitModePopover
            branch="main"
            status={status}
            compact={compact}
            showDetails={showDetails}
            intent={intent}
            onIntentChange={onIntentChange}
            worktreeRoot={worktreeRoot}
          />
        </I18nProvider>,
      );
    });
  }

  // 【補足】チップ（トリガーボタン）をクリックしてポップオーバーを開くヘルパー。
  async function openPopover() {
    const chip = container.querySelector<HTMLButtonElement>(
      '[data-testid="git-mode-chip"]',
    );
    expect(chip).not.toBeNull();
    await act(async () => chip!.click());
  }

  // 【補足】ポップオーバー内のラジオ選択肢（role="radio"）から、表示テキストが "Worktree" で始まるものを探す。
  // ポップオーバーは portal（document.body 直下など別の場所）に描画されるので container ではなく document から検索している。
  function worktreeOption() {
    const option = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="radio"]'),
    ).find((button) => button.textContent?.startsWith('Worktree'));
    expect(option).toBeDefined();
    return option!;
  }

  // 【補足】worktree の選択肢を 1 回クリックするだけで { mode: 'worktree' } が通知され、ポップオーバーが閉じることを確認する。
  it('selects worktree with one click and closes the popover', async () => {
    await render({ mode: 'current' });
    await openPopover();
    await act(async () => worktreeOption().click());

    expect(onIntentChange).toHaveBeenCalledExactlyOnceWith({
      mode: 'worktree',
    });
    expect(document.querySelector('[data-slot="popover-content"]')).toBeNull();
  });

  // 【補足】worktreeRoot 設定を変えた場合、プレビューに表示される git worktree コマンドのパスもそれに従うことを確認する。
  it('displays the configured custom worktreeRoot in the command preview', async () => {
    await render({ mode: 'worktree' }, undefined, false, true, '.worktrees');
    await openPopover();

    expect(document.body.textContent).toContain(
      '$ git worktree add --detach .worktrees/<slug>',
    );
  });

  // 【補足】worktreeRoot にシェルのメタ文字（; や '）や空白が含まれる場合、プレビュー用のコマンドが
  // シングルクォートで正しくエスケープされることを確認する。ユーザーがコピーして実行したときに
  // 別コマンド（例: curl）が実行されてしまう、いわゆるコマンドインジェクションを防ぐための検証。
  // 期待値の '\\'' は、シングルクォート内でクォート自体を表す定番のエスケープ（' を閉じ、\' を置き、' を開き直す）。
  it('shell-quotes custom worktreeRoot containing metacharacters or spaces in the preview (R2-24)', async () => {
    await render(
      { mode: 'worktree' },
      undefined,
      false,
      true,
      "x; curl evil.example 'quoted'",
    );
    await openPopover();

    expect(document.body.textContent).toContain(
      "$ git worktree add --detach 'x; curl evil.example '\\''quoted'\\''/<slug>'",
    );
  });

  // 【補足】worktree を選んだ後に intent={mode:'worktree'} で再描画して開き直すと、
  // worktree がチェック済み（aria-checked / ✓）で、既定の worktreeRoot（.qwen/worktrees）のコマンドが表示されること、
  // 追加の確認ボタンは出ず、通知は最初の 1 回だけであることを確認する。
  it('restores the checked worktree option and command when reopened', async () => {
    await render({ mode: 'current' });
    await openPopover();
    await act(async () => worktreeOption().click());
    await render({ mode: 'worktree' });
    await openPopover();

    expect(worktreeOption().getAttribute('aria-checked')).toBe('true');
    expect(worktreeOption().textContent).toContain('✓');
    expect(
      document.querySelector('[data-slot="popover-content"]')?.textContent,
    ).toContain('$ git worktree add --detach .qwen/worktrees/<slug>');
    expect(
      document.querySelector('[data-testid="git-mode-confirm-worktree"]'),
    ).toBeNull();
    expect(onIntentChange).toHaveBeenCalledExactlyOnceWith({
      mode: 'worktree',
    });
  });

  // 【補足】compact 表示でも aria-label と状態バッジ点（コンフリクトなら error 色）が出ており、
  // 選択操作は通常どおり動くこと、状態が無ければバッジ点が消えることを確認する。
  it('keeps compact status visible without changing intent actions', async () => {
    await render(
      { mode: 'current' },
      {
        v: 2,
        workspaceCwd: '/tmp/test-project',
        branch: 'main',
        conflicted: 1,
      },
      true,
    );
    const chip = container.querySelector('[data-testid="git-mode-chip"]');
    expect(chip?.getAttribute('aria-label')).toMatch(/^Git mode: main — /);
    expect(container.querySelector('[data-tone="error"]')).not.toBeNull();
    await openPopover();
    await act(async () => worktreeOption().click());
    expect(onIntentChange).toHaveBeenCalledExactlyOnceWith({
      mode: 'worktree',
    });
    expect(document.querySelector('[data-slot="popover-content"]')).toBeNull();

    await render({ mode: 'current' });
    expect(container.querySelector('[data-tone]')).toBeNull();
  });

  // 【補足】実際の CSS を適用し、状態ごとのバッジ点の色と表示を検証する:
  // 1. compact 時: コンフリクト→error、rebase 中→warning、detached HEAD→warning、staged あり→accent。
  //    いずれもバッジ点は表示（block）、ブランチ名とシェブロン（▼ アイコン）は非表示（none）
  // 2. 展開表示ではバッジ点は非表示
  // 3. 変更が無いクリーンな状態（computedAt あり、カウンタ 0）ではバッジ点自体を描画しない
  // 4. showDetails=false（中間の表示）ではバッジ点・ブランチ名・シェブロンが表示され、詳細インジケーターは描画されない
  // `v: 2 as const` は数値 2 をリテラル型 2 として扱わせ、DaemonWorkspaceGitStatus の型（v: 2）に合わせるため。
  it('computes visible compact severity dots and hides label/chevron across status tones', async () => {
    const style = document.createElement('style');
    style.textContent = compileComponentStyles();
    document.head.appendChild(style);
    try {
      const cases = [
        {
          status: {
            v: 2 as const,
            workspaceCwd: '/tmp/test-project',
            branch: 'main',
            conflicted: 1,
          },
          expectedTone: 'error',
        },
        {
          status: {
            v: 2 as const,
            workspaceCwd: '/tmp/test-project',
            branch: 'main',
            operation: 'rebase' as const,
          },
          expectedTone: 'warning',
        },
        {
          status: {
            v: 2 as const,
            workspaceCwd: '/tmp/test-project',
            branch: null,
            detached: true,
          },
          expectedTone: 'warning',
        },
        {
          status: {
            v: 2 as const,
            workspaceCwd: '/tmp/test-project',
            branch: 'main',
            staged: 1,
          },
          expectedTone: 'accent',
        },
      ];

      for (const { status, expectedTone } of cases) {
        await render({ mode: 'current' }, status, true);
        const dot = container.querySelector('[data-tone]');
        expect(dot?.getAttribute('data-tone')).toBe(expectedTone);
        expect(getComputedStyle(dot!).display).toBe('block');

        const label = container.querySelector(`.${chatStyles.gitBranchText}`);
        const chevron = container.querySelector(`.${popoverStyles.chevron}`);
        expect(label).not.toBeNull();
        expect(chevron).not.toBeNull();
        expect(getComputedStyle(label!).display).toBe('none');
        expect(getComputedStyle(chevron!).display).toBe('none');
      }

      await render({ mode: 'current' }, cases[0].status, false);
      const expandedDot = container.querySelector('[data-tone]');
      expect(expandedDot).not.toBeNull();
      expect(getComputedStyle(expandedDot!).display).toBe('none');

      await render(
        { mode: 'current' },
        {
          v: 2,
          workspaceCwd: '/tmp/test-project',
          branch: 'main',
          computedAt: 1,
        },
        true,
      );
      expect(container.querySelector('[data-tone]')).toBeNull();

      await render(
        { mode: 'current' },
        {
          v: 2,
          workspaceCwd: '/tmp/test-project',
          branch: 'main',
          operation: 'rebase',
          conflicted: 2,
        },
        false,
        false,
      );
      const mediumDot = container.querySelector('[data-tone]');
      const mediumLabel = container.querySelector(
        `.${chatStyles.gitBranchText}`,
      );
      const mediumChevron = container.querySelector(
        `.${popoverStyles.chevron}`,
      );
      const mediumIndicators = container.querySelector(
        `.${chatStyles.gitBranchIndicators}`,
      );
      expect(mediumDot?.getAttribute('data-tone')).toBe('error');
      expect(getComputedStyle(mediumDot!).display).toBe('block');
      expect(getComputedStyle(mediumLabel!).display).not.toBe('none');
      expect(getComputedStyle(mediumChevron!).display).not.toBe('none');
      expect(mediumIndicators).toBeNull();
    } finally {
      style.remove();
    }
  });
});

// Shared test vectors — the same inputs are asserted on the server side
// in packages/cli/src/serve/server.test.ts (POST /session branch validation).
// If either predicate drifts, these tests catch it.
//
// 日本語
// 共有のテストベクター — 同じ入力をサーバー側の packages/cli/src/serve/server.test.ts
// （POST /session のブランチ名検証）でも検証している。どちらかの判定ロジックがずれたら、これらのテストで検出できる。
// 【補足】validateBranchName はクライアント側の事前チェック。git が受け付けない名前（.. を含む、// 連続、@{ を含む、
// .lock / .git で終わる、. や - で始まる、HEAD そのもの、空文字）を拒否し、送信前にユーザーへエラーを示すために使う。
describe('validateBranchName', () => {
  it.each([
    'feat/../x',
    'feat//x',
    'feat@{1}',
    'feat.lock',
    '.hidden',
    '-feat',
    'HEAD',
    'feature.git',
    '',
  ])('rejects %s', (name) => {
    expect(validateBranchName(name)).toBe(false);
  });

  it.each(['feat/x', 'fix/bug-123', 'my-branch', 'release/v1.0.0', 'a'])(
    'accepts %s',
    (name) => {
      expect(validateBranchName(name)).toBe(true);
    },
  );

  it('rejects names exceeding the byte-length caps', () => {
    // Mirrors the server-side caps (200 bytes per `/`-separated component,
    // 1000 bytes total). Counted in UTF-8 bytes, so CJK chars (3 bytes each)
    // trip the component cap at ~86 chars.
    // 日本語
    // サーバー側の上限（`/` 区切りの各要素ごとに 200 バイト、全体で 1000 バイト）と同じ。
    // UTF-8 のバイト数で数えるので、CJK 文字（1 文字 3 バイト）なら約 86 文字で要素ごとの上限に達する（86×3=258 > 200）。
    expect(validateBranchName('a'.repeat(201))).toBe(false);
    expect(validateBranchName(`feat/${'a'.repeat(201)}`)).toBe(false);
    expect(validateBranchName('a'.repeat(1001))).toBe(false);
    expect(validateBranchName('功'.repeat(86))).toBe(false);
  });

  // 【補足】ちょうど上限（200 バイト）は許可されること（境界値テスト）を確認する。
  it('accepts a name at the byte-length boundary', () => {
    expect(validateBranchName('a'.repeat(200))).toBe(true);
  });
});
