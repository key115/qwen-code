// @vitest-environment jsdom

// 【補足】このファイルの役割: GitBranchIndicator.tsx（入力欄付近に表示される「現在の Git ブランチ」チップ）のテスト。
// ブランチ名の表示、クリック時の差分表示コールバック、未コミット変更（dirty）・ahead/behind・stash・
// rebase などの進行中操作・コンフリクト・detached HEAD の表示、コンパクト表示時のバッジ点（severity dot）、
// アクセシビリティ用ラベル（aria-label）と中国語ローカライズを検証する。
// 主な利用箇所: ChatEditor.tsx、WorkspaceIndicator.tsx、GitModePopover.tsx など。
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import postcss from 'postcss';
import { afterEach, describe, expect, it } from 'vitest';
import type { DaemonWorkspaceGitStatus } from '@qwen-code/sdk/daemon';
import { getTranslator, I18nProvider } from '../i18n';
import chatStyles from './ChatEditor.module.css';
import { GitBranchIndicator } from './GitBranchIndicator';

// 【補足】CSS Modules（ChatEditor.module.css）を jsdom 上で実際に効かせるためのヘルパー。
// CSS Modules はビルド時にクラス名をハッシュ付きの名前（例: .gitBranchText → ._gitBranchText_abc12）に変換する。
// テストではそのまま <style> に入れてもクラス名が一致しないため、次の手順で変換する:
// 1. postcss で CSS ファイルを構文解析する
// 2. @media などの at-rule を削除する（jsdom の getComputedStyle が扱えない・条件判定できないため【推測】）
// 3. 各セレクタ内の `.クラス名` を、import した chatStyles に入っている変換後の名前に置き換える
// これにより getComputedStyle() で display の値を検証できるようになる。
function compileChatEditorStyles(): string {
  const root = postcss.parse(
    readFileSync(resolve(__dirname, './ChatEditor.module.css'), 'utf8'),
  );
  root.walkAtRules((atRule) => {
    atRule.remove();
  });
  root.walkRules((rule) => {
    rule.selector = rule.selector.replace(
      /\.([A-Za-z_][A-Za-z0-9_-]*)/g,
      (_, name: string) => `.${chatStyles[name] ?? name}`,
    );
  });
  return root.toString();
}

// 【補足】描画先 DOM と React ルート。afterEach で片付けるためモジュールスコープに置いている。
let container: HTMLDivElement | undefined;
let root: Root | undefined;

// 【補足】I18nProvider（翻訳コンテキスト）で包んで GitBranchIndicator を描画するヘルパー。
// language の既定値は 'en'。`'en' | 'zh-CN'` は文字列リテラルのユニオン型で、この 2 値以外を渡すとコンパイルエラーになる。
function render(
  props: {
    branch: string;
    status?: DaemonWorkspaceGitStatus;
    compact?: boolean;
    onOpenDiff?: () => void;
  },
  language: 'en' | 'zh-CN' = 'en',
) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider language={language}>
        <GitBranchIndicator {...props} />
      </I18nProvider>,
    );
  });
}

afterEach(() => {
  // The localization tests below assert on getTranslator() without render(),
  // so `root` may already be unmounted by a preceding test's afterEach — guard
  // instead of unconditionally double-unmounting (a TypeError under React 19).
  // 日本語
  // 下のローカライズのテストは render() を呼ばずに getTranslator() だけを検査するので、
  // 直前のテストの afterEach で `root` が既にアンマウント済みのことがある。無条件に二重アンマウントする
  // （React 19 では TypeError になる）のではなく、存在チェックで守っている。
  if (root) {
    act(() => root.unmount());
    root = undefined;
  }
  // container is undefined when a non-render test (e.g. a localization test)
  // runs in isolation; guard so remove() doesn't throw a TypeError.
  // 日本語
  // render しないテスト（例: ローカライズのテスト）を単独で実行すると container は undefined なので、
  // remove() が TypeError を投げないようオプショナルチェーン（?.）で守る。
  container?.remove();
});

// 【補足】描画されたブランチチップ要素（data-web-shell-git-branch 属性を持つ要素）を取得する。見つからなければテスト失敗にする。
function chip(): HTMLElement {
  const el = container?.querySelector('[data-web-shell-git-branch]');
  if (!el) throw new Error('branch indicator was not rendered');
  return el as HTMLElement;
}

describe('GitBranchIndicator', () => {
  // 【補足】onOpenDiff を渡さない場合は読み取り専用の <output> 要素として、省略なしのブランチ名を表示することを確認する。
  it('renders a read-only branch indicator with the complete name', () => {
    const branch = 'feature/a-very-long-web-shell-branch-name';
    render({ branch });

    const el = chip();
    expect(el.tagName).toBe('OUTPUT');
    expect(el.textContent).toContain(branch);
    // No interactive control — it is a status chip, not a button. （操作可能な要素は無い — ボタンではなく状態表示のチップである。）
    expect(container?.querySelector('button')).toBeNull();
    // A clean repo carries no dirty / operation markers. （変更の無いリポジトリでは dirty / 進行中操作のマーカーは付かない。）
    expect(el.getAttribute('data-dirty')).toBeNull();
    expect(el.getAttribute('data-operation')).toBeNull();
  });

  // 【補足】onOpenDiff を渡すと <button> として描画され、クリックでコールバックが呼ばれることを確認する。
  it('renders a clickable button that fires onOpenDiff when provided', () => {
    let opened = 0;
    render({ branch: 'main', onOpenDiff: () => (opened += 1) });

    const button = container?.querySelector('button');
    expect(button).not.toBeNull();
    expect(button?.getAttribute('data-clickable')).toBe('true');
    expect(button?.tagName).toBe('BUTTON');
    act(() => button?.click());
    expect(opened).toBe(1);
  });

  // 【補足】status（デーモンから取得した Git 状態のスナップショット）に staged などの変更数があれば dirty 扱いになり、
  // ahead（↑）/ behind（↓）/ stash 数がチップに表示され、aria-label にも要約されることを確認する。
  it('marks a dirty working tree and shows ahead/behind + stash', () => {
    render({
      branch: 'main',
      status: {
        v: 2,
        workspaceCwd: '/repo',
        branch: 'main',
        hasUpstream: true,
        ahead: 2,
        behind: 1,
        staged: 3,
        unstaged: 0,
        untracked: 0,
        stashCount: 4,
      },
    });

    const el = chip();
    expect(el.getAttribute('data-dirty')).toBe('true');
    expect(el.textContent).toContain('↑2');
    expect(el.textContent).toContain('↓1');
    expect(el.textContent).toContain('4');
    // Accessible label summarizes the enriched state. （アクセシビリティ用ラベルが拡張された状態をまとめて表す。）
    const label = el.getAttribute('aria-label') ?? '';
    expect(label).toContain('Current Git branch: main');
    expect(label).toContain('3 staged');
    expect(label).toContain('2 ahead');
    expect(label).toContain('1 behind');
    expect(label).toContain('4 stashed');
  });

  // 【補足】rebase 中などの進行中操作と、コンフリクトファイル数が表示されることを確認する。
  it('surfaces an in-progress operation and conflict count', () => {
    render({
      branch: 'main',
      status: {
        v: 2,
        workspaceCwd: '/repo',
        branch: 'main',
        conflicted: 7,
        operation: 'rebase',
      },
    });

    const el = chip();
    expect(el.getAttribute('data-operation')).toBe('rebase');
    expect(el.textContent).toContain('Rebasing');
    expect(el.textContent).toContain('7');
    expect(el.getAttribute('aria-label')).toContain('7 conflicted');
  });

  it('treats a conflicted-only working tree as dirty', () => {
    // A merge where every changed file is conflicted has staged=unstaged=
    // untracked=0 but conflicted>0 — still uncommitted changes, so still dirty.
    // 日本語
    // 変更ファイルがすべてコンフリクトしているマージでは staged=unstaged=untracked=0 だが conflicted>0 になる。
    // これも未コミットの変更なので dirty とみなす。
    render({
      branch: 'main',
      status: {
        v: 2,
        workspaceCwd: '/repo',
        branch: 'main',
        conflicted: 3,
      },
    });

    expect(chip().getAttribute('data-dirty')).toBe('true');
  });

  // 【補足】ブランチではなく特定コミットをチェックアウトしている状態（detached HEAD）が属性とラベルで示されることを確認する。
  it('flags a detached HEAD', () => {
    render({
      branch: 'a1b2c3d',
      status: { v: 2, workspaceCwd: '/repo', branch: null, detached: true },
    });

    const el = chip();
    expect(el.getAttribute('data-detached')).toBe('true');
    expect(el.getAttribute('aria-label')).toContain('Detached HEAD');
  });

  // 【補足】compact モードでは各種インジケーターを出さず、最も重大な状態を色で示す点（バッジ）1 つにまとめることを確認する。
  it('collapses to a single severity dot in compact mode', () => {
    render({
      branch: 'main',
      compact: true,
      status: {
        v: 2,
        workspaceCwd: '/repo',
        branch: 'main',
        conflicted: 2,
        staged: 1,
        // ahead would render ↑3 in the expanded chip; compact must suppress it
        // (without ahead this assertion would be vacuously true).
        // 日本語
        // 展開表示なら ahead は ↑3 と表示される。compact ではそれを抑止しなければならない
        // （ahead を指定しないと、下の「↑ を含まない」というアサーションが無条件に成り立ってしまい意味がなくなる）。
        hasUpstream: true,
        ahead: 3,
      },
    });

    const el = chip();
    // Conflict outranks dirty, so the badge takes the error tone. （コンフリクトは dirty より優先度が高いので、バッジは error の色になる。）
    const dot = el.querySelector('[data-tone]');
    expect(dot?.getAttribute('data-tone')).toBe('error');
    // Inline indicators are suppressed in the icon-only chip. （アイコンのみのチップでは行内インジケーターは表示されない。）
    expect(el.textContent).not.toContain('↑');
  });

  // 【補足】変更が無い（status 未取得）compact チップではバッジ点そのものを描画しないことを確認する。
  it('omits the badge dot for a clean compact chip', () => {
    render({ branch: 'main', compact: true, status: undefined });
    expect(chip().querySelector('[data-tone]')).toBeNull();
  });

  // 【補足】以下 3 テストは実際の CSS を適用して getComputedStyle で見た目（display）を検証する。
  // compact 時: バッジ点は表示（block）、ブランチ名テキストは非表示（none）になること。
  // try/finally で、テストが失敗しても追加した <style> を必ず取り除き、他のテストへ影響させない。
  it('computes visible badge dot and hidden label when compact', () => {
    const style = document.createElement('style');
    style.textContent = compileChatEditorStyles();
    document.head.appendChild(style);
    try {
      render({
        branch: 'main',
        compact: true,
        status: {
          v: 2,
          workspaceCwd: '/repo',
          branch: 'main',
          conflicted: 2,
        },
      });
      const el = chip();
      const dot = el.querySelector('[data-tone]');
      const label = el.querySelector(`.${chatStyles.gitBranchText}`);
      expect(dot).not.toBeNull();
      expect(label).not.toBeNull();
      expect(getComputedStyle(dot!).display).toBe('block');
      expect(getComputedStyle(label!).display).toBe('none');
    } finally {
      style.remove();
    }
  });

  // 【補足】展開表示（compact=false）では、バッジ点は CSS で非表示（none）になることを確認する（詳細インジケーターで状態が見えるため）。
  it('computes hidden badge dot when expanded', () => {
    const style = document.createElement('style');
    style.textContent = compileChatEditorStyles();
    document.head.appendChild(style);
    try {
      render({
        branch: 'main',
        compact: false,
        status: {
          v: 2,
          workspaceCwd: '/repo',
          branch: 'main',
          conflicted: 2,
        },
      });
      const dot = chip().querySelector('[data-tone]');
      expect(dot).not.toBeNull();
      expect(getComputedStyle(dot!).display).toBe('none');
    } finally {
      style.remove();
    }
  });

  // 【補足】showDetails=false（詳細を畳む表示）では、ブランチ名は表示されたまま、詳細インジケーターは描画されず、
  // 代わりにバッジ点が表示されることを確認する。
  // 【補足】render() の props 型には showDetails が宣言されていないが、そのまま GitBranchIndicator にスプレッドされて渡る。
  it('keeps branch label visible and computes visible badge dot when details collapse', () => {
    const style = document.createElement('style');
    style.textContent = compileChatEditorStyles();
    document.head.appendChild(style);
    try {
      render({
        branch: 'main',
        compact: false,
        showDetails: false,
        status: {
          v: 2,
          workspaceCwd: '/repo',
          branch: 'main',
          operation: 'rebase',
          conflicted: 2,
        },
      });
      const el = chip();
      const dot = el.querySelector('[data-tone]');
      const label = el.querySelector(`.${chatStyles.gitBranchText}`);
      const indicators = el.querySelector(`.${chatStyles.gitBranchIndicators}`);
      expect(dot).not.toBeNull();
      expect(label).not.toBeNull();
      expect(indicators).toBeNull();
      expect(getComputedStyle(dot!).display).toBe('block');
      expect(getComputedStyle(label!).display).not.toBe('none');
    } finally {
      style.remove();
    }
  });

  it('labels a known-clean working tree in the accessible label', () => {
    // The clean aria-label branch fires only when a real status snapshot exists
    // (computedAt defined) and every change counter is zero — distinguishing
    // "known clean" from "no status yet" (which omits the clean phrase).
    // 日本語
    // 「クリーン」を示す aria-label は、実際の状態スナップショットがあり（computedAt が定義済み）
    // すべての変更カウンタが 0 のときだけ付く。これで「クリーンだと分かっている」と
    // 「まだ状態が無い」（この場合はクリーンの文言を出さない）を区別する。
    render({
      branch: 'main',
      status: { v: 2, workspaceCwd: '/repo', branch: 'main', computedAt: 1 },
    });

    const label = chip().getAttribute('aria-label') ?? '';
    expect(label).toContain('Current Git branch: main');
    expect(label).toContain('Working tree clean');
  });

  // 【補足】以下 2 テストは翻訳辞書（../i18n）のキーが英語・簡体字中国語で期待どおりの文言を返すことを確認する（描画はしない）。
  it('localizes the accessible branch label', () => {
    expect(getTranslator('en')('git.currentBranch', { branch: 'main' })).toBe(
      'Current Git branch: main',
    );
    expect(
      getTranslator('zh-CN')('git.currentBranch', { branch: 'main' }),
    ).toBe('当前 Git 分支：main');
  });

  it('localizes the enriched state phrases', () => {
    expect(getTranslator('en')('git.operation.rebase')).toBe('Rebasing');
    expect(getTranslator('zh-CN')('git.operation.rebase')).toBe('变基中');
    expect(getTranslator('zh-CN')('git.staged', { count: 3 })).toBe('3 已暂存');
    expect(getTranslator('zh-CN')('git.ahead', { count: 2 })).toBe('领先 2');
  });
});
