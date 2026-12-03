// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import postcss, { type Rule } from 'postcss';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GoalSnapshotV2 } from '@qwen-code/sdk/daemon';
import { WebShellCustomizationProvider } from '../customization';
import { I18nProvider, getTranslator } from '../i18n';
import { ComposerStatusStack } from './ComposerStatusStack';
import type { QueuedPrompt } from './QueuedPromptDisplay';
import styles from './ComposerStatusStack.module.css';

// 【補足】このファイルの役割: ComposerStatusStack（入力欄の上に「キュー済みプロンプト一覧」と
// 「ゴール表示ストリップ」を縦に積む枠コンポーネント）の単体テスト。
// 検証対象は次の 2 点:
//   1. DOM 構造: 共通の枠（.root）の直下に、キュー → ゴールの順で子が並ぶこと、ゴールが無い時は省くこと。
//   2. CSS: ComposerStatusStack.module.css に .root ルールと、子要素を結び付けるセレクタが残っていること。
// 本体は ComposerStatusStack.tsx。ChatPane.tsx / App.tsx から使われる。
// 先頭の `// @vitest-environment jsdom` は、このテストをブラウザ風の DOM（jsdom）上で動かす指定。

// Stub the goal strip with an unconditional element so the no-goal cases
// observe this component's own gate, not GoalStatusStrip's internal `!goal`
// guard (which would otherwise mask a widened gate). The strip's own rendering
// and complete-goal guard stay pinned by GoalStatusStrip.test.tsx.
//
// 日本語
// ゴール表示（GoalStatusStrip）を「常に要素を 1 つ描画するだけ」のスタブに差し替える。こうすると
// ゴール無しのケースで観測されるのは、このコンポーネント自身の判定（gate）になり、GoalStatusStrip 内部の
// `!goal` ガードに隠されない（内部ガードがあると、こちらの判定が緩んでもテストが通ってしまう）。
// ストリップ自体の描画や「完了済みゴール」のガードは GoalStatusStrip.test.tsx 側で固定している。
// 【補足】vi.mock はモジュール読み込み前に巻き上げ（hoist）られ、import された GoalStatusStrip が
// このファクトリの戻り値に置き換わる（Java の Mockito でクラスごと差し替えるイメージ）。
vi.mock('./GoalStatusStrip', () => ({
  GoalStatusStrip: () => <div data-web-shell-goal-status="" />,
}));

// 【補足】QueuedPromptDisplay に渡す翻訳関数。中国語ロケールを使うのは、表示テキストが
// 英語 UI と混ざらず判別しやすいため【推測】。
const t = getTranslator('zh-CN');

// 【補足】進行中（status: 'active'）のゴールを 1 件持つスナップショット（GoalSnapshotV2）を作る
// テスト用ファクトリ。値自体は検証対象ではなく、「ゴールあり」の状態を作るためだけのもの。

function activeGoal(): GoalSnapshotV2 {
  return {
    v: 2,
    activity: 'running',
    goal: {
      goalId: 'goal-1',
      revision: 2,
      objective: 'ship every surface',
      status: 'active',
      evidenceCursor: { recordId: null },
      turnCount: 3,
      activeTimeMs: 4000,
      createdAt: 1000,
      updatedAt: 5000,
    },
  };
}

// 【補足】キュー表示（QueuedPromptDisplay）とゴール表示に渡す props の雛形。コールバックは
// vi.fn()（呼び出し記録付きのダミー関数）で、ここではクリック等は検証しない。
const queuedProps = {
  prompts: [{ id: 1, text: '排队消息一' }] as QueuedPrompt[],
  t,
  onDelete: vi.fn(),
  onInsert: vi.fn(),
  onEdit: vi.fn(),
};

const goalProps = {
  snapshot: activeGoal(),
  onEdit: vi.fn(),
  onPause: vi.fn(),
  onResume: vi.fn(),
  onClear: vi.fn(),
};

describe('ComposerStatusStack', () => {
  let container: HTMLDivElement;
  let root: Root;

  // 【補足】各テストごとに新しい div を body に追加し、React 18+ の createRoot で描画先を作る。
  // afterEach で unmount と DOM 除去を行い、テスト間で状態が漏れないようにする。

  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  // 【補足】テスト対象を I18nProvider（翻訳）と WebShellCustomizationProvider（見た目の
  // カスタマイズ設定）で包んで描画するヘルパー。act() で囲むことで、描画と副作用（useEffect 等）が
  // 完了してから assertion に進む。
  function render(
    props: React.ComponentProps<typeof ComposerStatusStack>,
  ): void {
    act(() => {
      root.render(
        <I18nProvider language="en">
          <WebShellCustomizationProvider value={{}}>
            <ComposerStatusStack {...props} />
          </WebShellCustomizationProvider>
        </I18nProvider>,
      );
    });
  }

  // 【補足】data-testid でスタックの枠要素を取得する。見つからなければ例外で即失敗させる。
  function stack(): HTMLElement {
    const node = container.querySelector<HTMLElement>(
      '[data-testid="composer-status-stack"]',
    );
    if (!node) throw new Error('composer status stack was not rendered');
    return node;
  }

  // 【補足】キューとゴールの両方がある通常ケース。枠クラス・子の数・子の順序を確認する。
  it('wraps the queue and the goal strip in the shared status root', () => {
    render({ queued: queuedProps, goal: goalProps });
    const node = stack();
    // The component must apply the module's root class (the only source of the
    // border/width/radius). This pins the component's usage of it; that the
    // stylesheet actually defines `.root` is pinned by reading the file below,
    // because this package's vitest config emulates CSS modules (no test.css).
    //
    // 日本語
    // コンポーネントは CSS モジュールの root クラス（枠線・幅・角丸の唯一の定義元）を付けなければならない。
    // ここで固定するのは「コンポーネントがそのクラスを使っていること」まで。スタイルシートに `.root` が
    // 実際に定義されているかは、下のテストでファイルを読んで確認する。このパッケージの vitest 設定は
    // CSS モジュールをエミュレートする（test.css 無効）ため、styles.root はファイル内容に関係なく値が返るから。
    expect(node.className).toContain(styles.root);
    expect(container.textContent).toContain('排队消息一');
    // Both children stay direct and in this order: the stylesheet selects
    // `.root > [queued] + [goal]`, so a wrapper or a swap must fail here.
    // 両方の子は「直下」かつ「この順序」でなければならない。スタイルシートが
    // `.root > [queued] + [goal]` で選択しているため、間にラッパー要素を挟んだり順序を入れ替えたりしたら
    // ここで失敗させる（そうしないと区切り線などのスタイルが黙って効かなくなる）。
    expect(node.children).toHaveLength(2);
    expect(node.children[0].hasAttribute('data-web-shell-queued-prompts')).toBe(
      true,
    );
    expect(node.children[1].hasAttribute('data-web-shell-goal-status')).toBe(
      true,
    );
  });

  // 【補足】goal props 自体を渡さない場合、ゴール表示は描画されずキューだけが残ることを確認。
  it('omits the goal strip when no goal controller is supplied', () => {
    render({ queued: queuedProps });
    const node = stack();
    expect(node.children).toHaveLength(1);
    expect(node.children[0].hasAttribute('data-web-shell-queued-prompts')).toBe(
      true,
    );
    expect(node.querySelector('[data-web-shell-goal-status]')).toBeNull();
  });

  // 【補足】goal props はあるがスナップショットの goal が null（ゴール未設定/消去済み）の場合も
  // ゴール表示を省くことを確認。上の vi.mock でストリップ内部のガードを外しているので、
  // ComposerStatusStack 自身の `goal?.snapshot.goal &&` 判定がここで検証される。
  it('omits the goal strip when the snapshot carries no goal', () => {
    render({
      queued: queuedProps,
      goal: { ...goalProps, snapshot: { v: 2, activity: 'idle', goal: null } },
    });
    const node = stack();
    expect(node.querySelector('[data-web-shell-goal-status]')).toBeNull();
    expect(
      node.querySelector('[data-web-shell-queued-prompts]'),
    ).not.toBeNull();
  });

  // 【補足】キューが空でゴールだけある場合も枠（.root）は描画され、子はゴール表示 1 つだけになる
  // （QueuedPromptDisplay は空なら何も描画しない前提）。
  it('still renders the root for a goal-only stack with an empty queue', () => {
    render({ queued: { ...queuedProps, prompts: [] }, goal: goalProps });
    const node = stack();
    expect(node.className).toContain(styles.root);
    expect(node.children).toHaveLength(1);
    expect(node.children[0].hasAttribute('data-web-shell-goal-status')).toBe(
      true,
    );
    expect(node.querySelector('[data-web-shell-queued-prompts]')).toBeNull();
  });

  it('defines a live root rule and the child-coupling selectors in the stylesheet', () => {
    // Without test.css, vitest resolves `styles.<key>` from an emulated map
    // regardless of the file's contents, so the className assertion above
    // cannot see the stylesheet. Parse it (as ChatEditor.css.test.ts does) to
    // pin a live `.root` rule and both child-coupling rules with their full
    // selector chains and declarations: emptying or commenting out a rule,
    // renaming either coupling attribute, or re-pointing the divider's parent
    // or preceding sibling must fail here.
    //
    // 日本語
    // test.css が無効なので、vitest は `styles.<key>` をファイル内容と無関係なエミュレート値から返す。
    // そのため上の className の assertion ではスタイルシート自体を確認できない。そこで
    // （ChatEditor.css.test.ts と同様に）CSS ファイルを postcss でパースし、
    //   - 宣言を持つ有効な `.root` ルール
    //   - 子要素を結び付ける 2 種類のルール（セレクタ全体と宣言）
    // を固定する。ルールを空にする・コメントアウトする、結合用の data 属性名を変える、
    // 区切り線ルールの親や直前の兄弟セレクタを付け替える、といった変更はここで失敗する。
    const css = readFileSync(
      resolve(__dirname, 'ComposerStatusStack.module.css'),
      'utf8',
    );
    const sheet = postcss.parse(css);
    const root = sheet.nodes?.find(
      (node): node is Rule =>
        node.type === 'rule' && node.selector.trim() === '.root',
    );
    expect(root).toBeDefined();
    expect(
      (root?.nodes ?? []).filter((node) => node.type === 'decl').length,
    ).toBeGreaterThan(0);
    // 【補足】全ルールを走査し、セレクタを空白正規化して selectors に集める。さらにキュー/ゴールの
    // data 属性を含むルール（子要素との結合ルール）を coupling に分けて保持する。
    const selectors: string[] = [];
    const coupling: Rule[] = [];
    sheet.walkRules((rule) => {
      const tidy = rule.selectors.map((selector) =>
        selector.replace(/\s+/g, ' ').trim(),
      );
      selectors.push(...tidy);
      if (
        tidy.some(
          (selector) =>
            selector.includes('[data-web-shell-queued-prompts]') ||
            selector.includes('[data-web-shell-goal-status]'),
        )
      ) {
        coupling.push(rule);
      }
    });
    // Both halves of the child reset, and the full divider chain (parent and
    // preceding sibling included), must survive verbatim.
    // 子要素リセットの両側（キュー側・ゴール側）と、区切り線のセレクタ全体（親と直前の兄弟を含む）が
    // 一字一句そのまま残っていなければならない。
    // 【補足】:global(...) は CSS モジュールでスコープ変換を受けない部分を示す記法。
    // 【推測】キュー側だけ :global で包んでいるのは CSS 側の書き方の都合で、ここではその表記まで固定している。
    expect(selectors).toContain(
      '.root > :global([data-web-shell-queued-prompts])',
    );
    expect(selectors).toContain('.root > [data-web-shell-goal-status]');
    expect(selectors).toContain(
      '.root > :global([data-web-shell-queued-prompts]) + [data-web-shell-goal-status]',
    );
    // The reset and divider rules must still carry their declarations.
    // リセット用・区切り線用のルールは、宣言（プロパティ）を保持したままでなければならない。
    expect(coupling.length).toBeGreaterThan(0);
    for (const rule of coupling) {
      expect(
        (rule.nodes ?? []).filter((node) => node.type === 'decl').length,
      ).toBeGreaterThan(0);
    }
  });
});
