// @vitest-environment jsdom
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { describe, expect, it } from 'vitest';
import type { DaemonSessionSupportedCommandsStatus } from '@qwen-code/sdk/daemon';
import type { CommandInfo } from '../adapters/types';
import { mapSupportedCommands } from '../daemon/session/mappers';
import { inputHighlight } from './inputHighlight';

// 【補足】このファイルの役割: デーモン（qwen serve）から届くライブセッションのコマンド一覧
// （/supported-commands のステータス）を mapSupportedCommands（../daemon/session/mappers.ts）で
// 変換し、入力欄の inputHighlight 拡張が「スキル」コマンドに対して引数ヒント
// （例: "/verify-pr" の後ろに薄く出る " <pr-number> [--publish] [--watch]"）を正しく表示するかを検証する。
// 先頭の @vitest-environment jsdom は、このテストを DOM（jsdom）環境で実行させる指定。

// Mirrors the live /supported-commands metadata: project skills arrive as
// 'skill-dir-command', bundled skills as 'bundled-skill', and extension
// skills as 'plugin-command' (a label they share with ordinary plugin
// commands) while all of them are listed in availableSkills. The
// availableSkills merge synthesizes raw._meta.source 'skill' without
// replacing the top-level loader source.
//
// 日本語
// 実際の /supported-commands のメタデータを模したもの。プロジェクトのスキルは 'skill-dir-command'、
// 同梱（bundled）スキルは 'bundled-skill'、拡張機能のスキルは 'plugin-command'
// （通常のプラグインコマンドと同じラベル）として届き、スキルはすべて availableSkills にも列挙される。
// availableSkills とのマージでは raw._meta.source に 'skill' を合成するが、
// トップレベルのローダー由来 source（どこから読み込まれたか）は置き換えない。
// 【補足】最後の 'plugin-tool' は availableSkills に含まれない「スキルではない」プラグインコマンドの対照例。
const SESSION_STATUS: DaemonSessionSupportedCommandsStatus = {
  v: 1,
  sessionId: 'test-session',
  availableCommands: [
    {
      name: 'verify-pr',
      description: 'Verify a PR',
      input: { hint: '<pr-number> [--publish] [--watch]' },
      _meta: { source: 'skill-dir-command' },
    },
    {
      name: 'review',
      description: 'Review code',
      input: { hint: '[pr-number] [--fix]' },
      _meta: { source: 'bundled-skill' },
    },
    {
      name: 'review-hint-fixture:hint-probe',
      description: 'Extension skill',
      input: { hint: '<id> [--watch]' },
      _meta: { source: 'plugin-command' },
    },
    {
      name: 'plugin-tool',
      description: 'Ordinary plugin command, not a skill',
      input: { hint: '<target>' },
      _meta: { source: 'plugin-command' },
    },
  ],
  availableSkills: ['verify-pr', 'review', 'review-hint-fixture:hint-probe'],
};

// 【補足】テスト用ヘルパー。jsdom 上に実際の CodeMirror EditorView を作り、doc を入力した状態で
// inputHighlight 拡張を動かして、引数ヒント要素（.cm-input-slash-argument-hint）のテキストを返す。
// ヒントが表示されなければ null。view.measure() で描画を確定させ、最後に DOM を片付ける。
// inputHighlight の第 3 引数はセッションのスキル一覧を返す関数で、スキル判定に使われる。
function renderHint(
  doc: string,
  commands: CommandInfo[],
  skillNames: string[],
): string | null {
  const parent = document.createElement('div');
  document.body.appendChild(parent);
  const skills = skillNames.map((name) => ({ name, description: '' }));
  const view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [
        inputHighlight(
          () => commands,
          () => 'en',
          () => skills,
        ),
      ],
    }),
    parent,
  });
  view.measure();
  const text =
    parent.querySelector('.cm-input-slash-argument-hint')?.textContent ?? null;
  view.destroy();
  parent.remove();
  return text;
}

describe('inputHighlight with live-session skill commands', () => {
  // 【補足】マッパーがスキルを合成しても、各コマンドの source（skill-dir-command 等）が
  // 'skill' に上書きされずに保たれることを確認する。source は UI 側の分類表示などに使われるため。
  it('keeps the loader source through the availableSkills merge', () => {
    const { commands } = mapSupportedCommands(SESSION_STATUS);
    expect(commands.find((c) => c.name === 'verify-pr')?.source).toBe(
      'skill-dir-command',
    );
    expect(commands.find((c) => c.name === 'review')?.source).toBe(
      'bundled-skill',
    );
    expect(
      commands.find((c) => c.name === 'review-hint-fixture:hint-probe')?.source,
    ).toBe('plugin-command');
  });

  // 【補足】「段階的ヒント」の確認: 引数を 1 つ入力すると、入力済みの位置引数ぶんを除いた残り
  // （" [--publish] [--watch]"）だけが表示される。プロジェクト／同梱スキルの両方で検証する。
  it('renders progressive hints for project and bundled skills after session attach', () => {
    const { commands, skills } = mapSupportedCommands(SESSION_STATUS);
    expect(renderHint('/verify-pr', commands, skills)).toBe(
      ' <pr-number> [--publish] [--watch]',
    );
    expect(renderHint('/verify-pr 15871', commands, skills)).toBe(
      ' [--publish] [--watch]',
    );
    expect(renderHint('/review 15871', commands, skills)).toBe(' [--fix]');
  });

  // 【補足】拡張機能のスキルは source が 'plugin-command' で通常プラグインと見分けがつかないため、
  // 「availableSkills に名前が含まれるか（skill membership）」でスキルと判定できていることを確認する。
  it('renders progressive hints for extension skills via session skill membership', () => {
    const { commands, skills } = mapSupportedCommands(SESSION_STATUS);
    expect(
      renderHint('/review-hint-fixture:hint-probe 42', commands, skills),
    ).toBe(' [--watch]');
  });

  // 【補足】対照テスト: スキルでない通常のプラグインコマンドは、コマンド名だけの時はヒントを出すが、
  // 引数入力後は段階的ヒントの対象外（null）であることを確認する。
  it('leaves ordinary plugin commands outside the skill hint path', () => {
    const { commands, skills } = mapSupportedCommands(SESSION_STATUS);
    expect(renderHint('/plugin-tool', commands, skills)).toBe(' <target>');
    expect(renderHint('/plugin-tool 42', commands, skills)).toBeNull();
  });
});
