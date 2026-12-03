// @vitest-environment jsdom

import { describe, expect, it } from 'vitest';

// 【補足】このファイルの役割: 全テストの前に読み込まれる共通セットアップ client/test/setup.ts
// （vitest.config.ts の setupFiles で指定）が、期待どおりのグローバル設定・スタブを入れているかを検証する。
// setup.ts の内容が消えても他のテストが「たまたま通る」ことがあるため、その退行をここで検出する。

describe('web-shell test setup', () => {
  // Pins the ownership the sidebar harness now relies on: setup.ts (which
  // runs before every test module) is the sole installer of the act
  // environment flag and the scrollIntoView shim. The sidebar suites no
  // longer set either themselves, so deleting these from setup.ts would
  // silently strip their "not wrapped in act" detector while staying
  // green — this case goes red instead. jsdom-docblock-only: setup.ts
  // guards the scroll shim with an Element-availability check.
  //
  // 日本語
  // サイドバー用ハーネスが現在前提としている「責任の所在」を固定するテスト。全テストモジュールより先に
  // 実行される setup.ts が、act 環境フラグ（IS_REACT_ACT_ENVIRONMENT）と scrollIntoView のシム（代替実装）を
  // 設定する唯一の場所である。サイドバーのテスト群はもう自分ではどちらも設定しないので、setup.ts から
  // これらを消すと「act で囲まれていない」検出が黙って無効になったままテストは緑のままになる。
  // このケースはその場合に赤くなる。jsdom の docblock 指定でのみ意味がある: setup.ts はスクロールの
  // シムを「Element が存在するか」のチェックで囲んでいるため。
  it('probes the act environment and the scroll shim', () => {
    expect(globalThis.IS_REACT_ACT_ENVIRONMENT).toBe(true);
    expect(typeof Element.prototype.scrollIntoView).toBe('function');
  });

  // 【補足】jsdom の Range に getClientRects / getBoundingClientRect が無いと CodeMirror が非同期で例外を投げ、
  // テスト実行全体が失敗する。setup.ts が空の矩形を返すスタブを入れていることを確認する。
  it('provides range layout methods used by CodeMirror', () => {
    const range = document.createRange();

    expect(typeof range.getClientRects).toBe('function');
    expect(typeof range.getBoundingClientRect).toBe('function');
    expect(range.getClientRects()).toHaveLength(0);
    expect(range.getBoundingClientRect()).toMatchObject({
      bottom: 0,
      height: 0,
      left: 0,
      right: 0,
      top: 0,
      width: 0,
      x: 0,
      y: 0,
    });
  });
});
