// @vitest-environment jsdom
//
// Pins the wiring that carries the session's availableSkills membership
// into the argument hint: useComposerCore must feed its `skills` prop to
// the input highlight extension. Extension skills arrive with the shared
// 'plugin-command' source, so without this link they lose progressive
// hints the moment an argument is typed while the parser tests stay green.
//
// 日本語
// セッションの availableSkills（利用可能なスキル一覧）への所属情報が、引数ヒント
// （argument hint）まで届く配線を固定するテスト。useComposerCore は `skills` prop を
// 入力ハイライト拡張（input highlight extension）へ渡さなければならない。
// 拡張機能（extension）由来のスキルは共通の 'plugin-command' ソースとして届くため、
// この接続が無いと、引数を 1 文字入力した瞬間に段階的ヒント（progressive hint）が
// 消えてしまう。しかもパーサー単体のテストは成功したままなので気付けない。
//
// 【補足】このファイルの役割: useComposerCore.ts（Web Shell の入力欄 = CodeMirror
// エディタを管理する巨大フック）が、受け取った skills を skillsRef 経由で
// 引数ヒント表示に使っていることを、実際に DOM を描画して確認する結合テスト。
// - 1 行目の `@vitest-environment jsdom` は、このファイルだけブラウザ風 DOM（jsdom）
//   上で実行させる vitest の指定。
// - 検証の流れ: Harness コンポーネントでフックを動かす → エディタに
//   "/ext:probe 42" と入力 → `.cm-input-slash-argument-hint` 要素の文字列を読む。

import { afterEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../i18n';
import type { CommandInfo } from '../adapters/types';
import type { SkillInfo } from '../completions/slashCompletion';
import { useComposerCore, type UseComposerCoreReturn } from './useComposerCore';

// 【補足】React に「テスト環境で act() を使っている」と伝えるフラグ。これが無いと
// act() 使用時に警告が出る。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】テストごとに作り直す描画先・React ルート・最新のフック戻り値。
// latest はレンダーのたびに Harness が上書きするので、常に最新の戻り値を参照できる。
let container: HTMLDivElement | null = null;
let root: Root | null = null;
let latest: UseComposerCoreReturn | null = null;

// 【補足】拡張機能由来のスキルを模したコマンド。source が 'plugin-command' なので、
// コマンド情報だけではスキルかどうか区別できない（skills 一覧に載っているかで決まる）。
// argumentHint '<id> [--watch]' は、1 つ目の引数を入力すると残りの ' [--watch]' だけ
// が段階的ヒントとして表示される想定。
const EXTENSION_SKILL_COMMAND: CommandInfo = {
  name: 'ext:probe',
  description: '',
  source: 'plugin-command',
  argumentHint: '<id> [--watch]',
};

// 【補足】フックはコンポーネント内でしか呼べないため、テスト用の最小コンポーネント
// （ハーネス）でフックを呼び、戻り値を latest に保存する。containerRef を渡した div
// の中に CodeMirror エディタが生成される。
function Harness({
  commands,
  skills,
}: {
  commands: CommandInfo[];
  skills: SkillInfo[];
}) {
  const composer = useComposerCore({
    onSubmit: () => true,
    commands,
    skills,
    editorTheme: {},
  });
  latest = composer;
  return <div ref={composer.containerRef} />;
}

// 【補足】指定した skills で Harness を描画する。I18nProvider は翻訳文言の供給元で、
// フック内部が使うため必須。act() で包むことで effect（エディタ生成など）まで
// 完了してから次へ進む。
async function mount(skills: SkillInfo[]) {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <I18nProvider language="en">
        <Harness commands={[EXTENSION_SKILL_COMMAND]} skills={skills} />
      </I18nProvider>,
    );
  });
}

// 【補足】エディタの全文を text で置き換え（ユーザー入力の代わり）、view.measure()
// で装飾（decoration）の描画を確定させてから、ヒント要素の文字列を返す。
// ヒントが出ていなければ null。
function typeAndReadHint(text: string): string | null {
  const view = latest!.viewRef.current!;
  act(() => {
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: text },
    });
    view.measure();
  });
  return (
    container!.querySelector('.cm-input-slash-argument-hint')?.textContent ??
    null
  );
}

afterEach(async () => {
  if (root) {
    await act(async () => {
      root!.unmount();
    });
  }
  root = null;
  container?.remove();
  container = null;
  latest = null;
  document.body.innerHTML = '';
});

// 【補足】同じコマンドでも skills に載っているかどうかでヒント表示が変わることを、
// 正例・負例の 2 ケースで確認する。
describe('useComposerCore skill argument hint wiring', () => {
  // 【補足】skills に載っていれば、1 つ目の引数 "42" 入力後に残りの ' [--watch]' が出る。
  it('renders the progressive hint for an extension skill listed in skills', async () => {
    await mount([{ name: 'ext:probe', description: '' }]);
    expect(typeAndReadHint('/ext:probe 42')).toBe(' [--watch]');
  });

  // 【補足】skills が空なら同じ入力でもヒントは出ない。skills の受け渡しが実際に
  // 判定へ効いている（常にヒントを出しているわけではない）ことの確認。
  it('withholds the hint when the same command is not a session skill', async () => {
    await mount([]);
    expect(typeAndReadHint('/ext:probe 42')).toBeNull();
  });
});
