import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// 【補足】このファイルの役割: ダイアログ部品（./dialog.tsx, ./alert-dialog.tsx）と、それを使う各画面の
// Tailwind クラス文字列を「ソースコードを文字列として読み込んで」検査する静的なガードテスト。
// 描画はせず、モバイルでソフトウェアキーボードが出たときにダイアログが画面外へはみ出さないための
// CSS 式（--web-shell-visual-viewport-inset-bottom を差し引く計算）が全箇所で揃っているかを確認する。
// 誰かが一箇所だけ古い書き方に戻す（回帰させる）とこのテストが落ちる仕組み。

// Both dialog primitives must center within the visible region above the
// software keyboard using the same inset expression: iOS overlays the
// keyboard without resizing the layout viewport, and the app root syncs
// --web-shell-visual-viewport-inset-bottom to the portal root. The
// real-browser geometry proof lives in the mobile composer e2e (expanded
// editor); this guard keeps the independently written class strings from
// drifting apart.
//
// 日本語
// 2 つのダイアログ部品は、どちらも同じ inset（はみ出し量）の式を使って、ソフトウェアキーボードより
// 上の「見えている領域」の中央に配置しなければならない。iOS はレイアウトビューポート（layout viewport）の
// サイズを変えずにキーボードを重ねて表示するため、アプリのルートが
// --web-shell-visual-viewport-inset-bottom（キーボードに隠れる下端の高さ）をポータルのルートへ同期している。
// 実ブラウザでの位置関係の証明はモバイル入力欄の e2e テスト（展開エディタ）にある。
// このガードは、別々に書かれたクラス文字列同士が食い違っていかないようにするためのもの。
// 【補足】CENTERING は「top: calc(50% - inset/2)」を表す Tailwind 任意値クラスの正規表現。
// 見えている領域の中央 = 画面中央からキーボード高さの半分だけ上、という計算になる。
const CENTERING =
  /top-\[calc\(50%_-_var\(--web-shell-visual-viewport-inset-bottom,0px\)\/2\)\]/;
const INSET = 'var(--web-shell-visual-viewport-inset-bottom,0px)';

// 【補足】source は ui/ ディレクトリ内、clientSource は client/ 配下（2 階層上）からの相対パスで
// ソースファイルを読み込む。__dirname はこのテストファイルのあるディレクトリ。
function source(name: string): string {
  return readFileSync(resolve(__dirname, name), 'utf8');
}

function clientSource(relative: string): string {
  return readFileSync(resolve(__dirname, '../..', relative), 'utf8');
}

describe('dialog keyboard-aware centering', () => {
  // 【補足】dialog と alert-dialog が「完全に同一の」中央寄せ式を持つことを確認する。
  it('uses the identical inset-aware top expression in both primitives', () => {
    const dialog = source('dialog.tsx').match(CENTERING)?.[0];
    const alertDialog = source('alert-dialog.tsx').match(CENTERING)?.[0];

    expect(dialog).toBeDefined();
    expect(alertDialog).toBe(dialog);
  });

  // 【補足】キーボードを考慮しない従来の中央寄せ（top-1/2 left-1/2）が残っていないこと。
  it('leaves no plain viewport centering behind', () => {
    for (const name of ['dialog.tsx', 'alert-dialog.tsx']) {
      expect(source(name)).not.toMatch(/fixed top-1\/2 left-1\/2/);
    }
  });

  // 【補足】alert-dialog の最大高さも inset 分だけ差し引かれていること（中央寄せだけだと背の高い
  // ダイアログの上端が画面外に出るため）。
  it('caps the alert dialog height by the same inset', () => {
    expect(source('alert-dialog.tsx')).toMatch(
      /max-h-\[calc\(100vh_-_2rem_-_var\(--web-shell-visual-viewport-inset-bottom,0px\)\)\]/,
    );
  });

  // 【補足】dialog 部品自体にも高さ上限とスクロール（overflow-y-auto）があり、上限を指定しない
  // 利用側でも見えている帯の中に収まること。100dvh は動的ビューポート高さ（モバイルのアドレスバー考慮）。
  it('caps the dialog primitive itself so uncapped consumers fit the band', () => {
    const dialog = source('dialog.tsx');

    expect(dialog).toContain(
      'max-h-[calc(100dvh_-_var(--web-shell-visual-viewport-inset-bottom,0px)_-_16px)]',
    );
    expect(dialog).toContain('overflow-y-auto');
  });
});

// Centering alone regresses any dialog taller than the visible band: its
// header would sit above the top of the screen. Every consumer that
// overrides the primitive's max-h via className (twMerge keeps the
// consumer's cap) must therefore subtract the inset as well. This closure
// pin kills reverting any single site; new max-h overrides must be added
// here deliberately.
//
// 日本語
// 中央寄せだけでは、見えている帯より背の高いダイアログが回帰する（ヘッダーが画面上端より上に出てしまう）。
// className で部品の max-h を上書きしている利用側（twMerge は利用側の上限を優先して残す）は、
// すべて同様に inset を差し引かなければならない。この網羅的な固定（closure pin）により、
// どれか 1 箇所を元に戻すとテストが落ちる。新たに max-h を上書きする箇所は、意図して
// ここに追加すること。
// 【補足】consumers の各要素は「ファイル・修正前の上限クラス（oldCap）・修正後の上限クラス（newCap）」。
// newCap が含まれ、oldCap が含まれないことを 1 ファイルずつ it として検証する。
describe('dialog max-h override closure', () => {
  const consumers: Array<{ file: string; oldCap: string; newCap: string }> = [
    {
      file: 'components/extensions/ExtensionsManagerPage.tsx',
      oldCap: 'max-h-[calc(100vh-2rem)]',
      newCap: `max-h-[calc(100vh_-_2rem_-_var(--web-shell-visual-viewport-inset-bottom,0px))]`,
    },
    {
      file: 'components/managed/ManagedPermissionRulesDialog.tsx',
      oldCap: 'max-h-[90vh]',
      newCap: `max-h-[calc(90vh_-_${INSET})]`,
    },
    {
      file: 'components/managed/ManagedExtensionsManagerPage.tsx',
      oldCap: 'max-h-[80vh]',
      newCap: `max-h-[calc(80vh_-_${INSET})]`,
    },
    {
      file: 'components/agents/AgentCreatePage.tsx',
      oldCap: 'max-h-[calc(100vh-2rem)]',
      newCap: `max-h-[calc(100vh_-_2rem_-_var(--web-shell-visual-viewport-inset-bottom,0px))]`,
    },
    {
      file: 'components/managed/ManagedSessionWorktrees.tsx',
      oldCap: 'max-h-[80vh]',
      newCap: `max-h-[calc(80vh_-_${INSET})]`,
    },
    {
      file: 'components/managed/ManagedSurfaceDecisionsDialog.tsx',
      oldCap: 'max-h-[85vh]',
      newCap: `max-h-[calc(85vh_-_${INSET})]`,
    },
    {
      file: 'components/managed/ManagedArtifactLibraryPage.tsx',
      oldCap: 'max-h-[90vh]',
      newCap: `max-h-[calc(90vh_-_${INSET})]`,
    },
    {
      file: 'components/managed/ManagedToolResultPanel.tsx',
      oldCap: 'max-h-[90vh]',
      newCap: `max-h-[calc(90vh_-_${INSET})]`,
    },
    {
      file: 'components/managed/ManagedSideQueryPanel.tsx',
      oldCap: 'max-h-[85vh]',
      newCap: `max-h-[calc(85vh_-_${INSET})]`,
    },
    {
      file: 'components/skills/SkillInstallDialog.tsx',
      oldCap: 'max-h-[calc(100dvh-2rem)]',
      newCap: `max-h-[calc(100dvh_-_2rem_-_var(--web-shell-visual-viewport-inset-bottom,0px))]`,
    },
  ];

  for (const { file, oldCap, newCap } of consumers) {
    it(`keeps ${file} inset-aware`, () => {
      const text = clientSource(file);

      expect(text).toContain(newCap);
      expect(text).not.toContain(oldCap);
    });
  }

  // Unlayered CSS-module max-height beats the primitive's layered utility
  // cap, so module caps on dialog content must subtract the inset too.
  // CSS レイヤー（@layer）に属さない CSS Modules の max-height は、部品側のレイヤー付きユーティリティ
  // クラスの上限より優先される。そのためダイアログ内容に CSS Modules で上限を付けている場合も
  // inset を差し引く必要がある。
  // 【補足】CSS の空白・括弧前後の空白を正規化してから正規表現で照合し、整形の違いで誤検知しないようにしている。
  it('keeps the LiveVoiceButton module cap inset-aware', () => {
    const css = clientSource('live/LiveVoiceButton.module.css')
      .replace(/\s+/g, ' ')
      .replace(/\( /g, '(')
      .replace(/ \)/g, ')');

    expect(css).toMatch(
      /\.dialog \{[^}]*max-height: calc\(100dvh - 32px - var\(--web-shell-visual-viewport-inset-bottom, 0px\)\)/,
    );
  });
});
