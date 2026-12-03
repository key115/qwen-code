import { describe, expect, it } from 'vitest';
import type { CommandInfo } from '../adapters/types';
import { getTranslator } from '../i18n';
import { mergeCommands } from '../hooks/daemonSessionMappers';
import {
  getLocalCommands,
  localizeBuiltinDescriptions,
  skillDescriptionKey,
} from './localCommands';

// 【補足】このファイルの役割: ./localCommands.ts のスラッシュコマンド（/help, /plan など）一覧と
// その説明文の多言語化（i18n）を検証する。
// - getLocalCommands(): daemon がコマンド一覧を返す前でも表示できる、Web Shell 内蔵の代替一覧を作る
// - localizeBuiltinDescriptions(): daemon が広告した組み込みコマンドの説明を UI の言語へ置き換える
// - skillDescriptionKey(): 既知のスキル名を i18n キー（skilldesc.*）に対応付ける
// 末尾の 'App command pipeline' は App.tsx での組み合わせ方（マージ → 多言語化 → スキル付与）を再現する。
// 期待値に中国語が含まれるのは、zh-CN の翻訳表を実際に引いて結果を確認しているため。

// 【補足】getTranslator(lang) はキーを受け取り翻訳文字列を返す関数を返す。テストでは中国語（zh）と
// 英語（en）の 2 言語を使い分ける。
const zh = getTranslator('zh-CN');
const en = getTranslator('en');

describe('getLocalCommands', () => {
  // 【補足】/upgrade と /logout は Qwen サブスクリプションが利用可能なとき（subscriptionAvailable）
  // だけ一覧に出ることを確認。使えない機能のコマンドを見せないため。
  it('adds subscription account commands only when available', () => {
    expect(
      getLocalCommands(en).some((command) => command.name === 'upgrade'),
    ).toBe(false);
    expect(
      getLocalCommands(zh, { subscriptionAvailable: true }),
    ).toContainEqual({
      name: 'upgrade',
      description: '打开 Qwen 订阅套餐页面',
      source: 'builtin-command',
    });
    expect(
      getLocalCommands(en).some((command) => command.name === 'logout'),
    ).toBe(false);
    expect(
      getLocalCommands(zh, { subscriptionAvailable: true }),
    ).toContainEqual({
      name: 'logout',
      description: '断开此设备与你的 Qwen 账号的连接',
      source: 'builtin-command',
    });
  });
  // 【補足】代替一覧の説明が現在の言語に翻訳されること、source が 'builtin-command' であること、
  // サブコマンドや引数ヒント（argumentHint）が付くことを確認。/btw は side task 機能が使えるときだけ
  // `[side]` 付きのヒントになる。
  it('translates fallback command descriptions to the active language', () => {
    const byName = new Map(getLocalCommands(zh).map((c) => [c.name, c]));
    expect(byName.get('status')?.description).toBe('查看版本信息');
    expect(byName.get('help')?.description).toBe('查看帮助和可用命令');
    expect(
      getLocalCommands(en).every((c) => c.source === 'builtin-command'),
    ).toBe(true);
    expect(byName.get('plan')?.subcommands).toEqual(['on', 'off', 'exit']);
    expect(byName.get('fork')?.argumentHint).toBe('<directive>');
    expect(byName.get('btw')?.argumentHint).toBe('<your question>');
    expect(
      getLocalCommands(en, { sideTaskAvailable: true }).find(
        (command) => command.name === 'btw',
      )?.argumentHint,
    ).toBe('[side] <your question>');
  });
});

describe('localizeBuiltinDescriptions (commands)', () => {
  // 【補足】daemon が別言語（ここでは英語小文字）で広告した組み込みコマンドの説明でも、
  // コマンド名から引き直して UI の言語の説明に置き換えることを確認。
  it('re-localizes a built-in the daemon advertised in another language', () => {
    const commands: CommandInfo[] = [
      {
        name: 'bug',
        description: 'submit a bug report',
        source: 'builtin-command',
      },
    ];
    expect(localizeBuiltinDescriptions(commands, zh)[0].description).toBe(
      '提交错误报告',
    );
    expect(localizeBuiltinDescriptions(commands, en)[0].description).toBe(
      'Submit a bug report',
    );
  });

  it('re-localizes /pr so the slash menu matches the UI language', () => {
    const commands: CommandInfo[] = [
      {
        name: 'pr',
        description: 'Bind a GitHub pull request to this session',
        source: 'builtin-command',
      },
    ];
    expect(localizeBuiltinDescriptions(commands, zh)[0].description).toBe(
      '将 GitHub 拉取请求绑定到本会话',
    );
    expect(localizeBuiltinDescriptions(commands, en)[0].description).toBe(
      'Bind a GitHub pull request to this session',
    );
  });

  // 【補足】組み込みと同名でも source が 'custom' のユーザー定義コマンドは、作者の説明を尊重して変えない。
  it('leaves a custom command that shadows a built-in name untouched', () => {
    const commands: CommandInfo[] = [
      { name: 'export', description: 'my project exporter', source: 'custom' },
    ];
    expect(localizeBuiltinDescriptions(commands, zh)[0].description).toBe(
      'my project exporter',
    );
  });

  // 【補足】source が無い（古い daemon 等）場合は組み込みとみなして翻訳する。
  it('translates a built-in name even when source is missing', () => {
    const commands: CommandInfo[] = [
      { name: 'export', description: 'Export conversation to a file' },
    ];
    expect(localizeBuiltinDescriptions(commands, zh)[0].description).toBe(
      '将当前会话历史导出到文件',
    );
  });

  // 【補足】翻訳表に無い組み込みコマンドは daemon の説明をそのまま使う（空にしない）。
  it('does not touch built-ins that are not in the map', () => {
    const commands: CommandInfo[] = [
      {
        name: 'clear',
        description: 'Clear the screen',
        source: 'builtin-command',
      },
    ];
    expect(localizeBuiltinDescriptions(commands, zh)[0].description).toBe(
      'Clear the screen',
    );
  });

  // 【補足】スキル（source: 'bundled-skill'）はこの関数では触らない。スキルの翻訳は後段の
  // スキル付与ステップ（skillDescriptionKey を使う処理）の責務であり、二重処理を避けるため。
  it('does not localize skills (that happens in the skill-tagging step)', () => {
    const commands: CommandInfo[] = [
      {
        name: 'dataviz',
        description: 'Design guidance for charts…',
        source: 'bundled-skill',
      },
    ];
    expect(localizeBuiltinDescriptions(commands, zh)[0].description).toBe(
      'Design guidance for charts…',
    );
  });

  // 【補足】説明だけを置き換え、name や argumentHint など他のフィールドは保持することを確認。
  it('preserves the other command fields while replacing the description', () => {
    const commands: CommandInfo[] = [
      {
        name: 'lsp',
        description: 'Show LSP server status. Usage: /lsp [status]',
        source: 'builtin-command',
        argumentHint: '[status]',
      },
    ];
    const [out] = localizeBuiltinDescriptions(commands, zh);
    expect(out.description).toBe('显示 LSP 服务器状态');
    expect(out.argumentHint).toBe('[status]');
    expect(out.name).toBe('lsp');
  });
});

describe('skillDescriptionKey', () => {
  // 【補足】ハイフン区切りのスキル名（goal-draft）はキャメルケースのキー（goalDraft）に変換される。
  // `!` は非 null アサーション（undefined でないと型に伝える）で、Java には無い TypeScript の構文。
  it('maps bundled and project skills to i18n keys', () => {
    expect(skillDescriptionKey('dataviz')).toBe('skilldesc.dataviz');
    expect(skillDescriptionKey('bugfix')).toBe('skilldesc.bugfix');
    expect(zh(skillDescriptionKey('dataviz')!)).toBe(
      '图表与数据可视化设计指南',
    );
    expect(zh(skillDescriptionKey('bugfix')!)).toBe(
      '按先复现流程修复 GitHub issue 中的 bug',
    );
    expect(skillDescriptionKey('goal-draft')).toBe('skilldesc.goalDraft');
    expect(en(skillDescriptionKey('goal-draft')!)).toBe(
      'Turn a fuzzy intention into a verifiable /goal objective',
    );
    expect(zh(skillDescriptionKey('goal-draft')!)).toBe(
      '将模糊意图改写为可验证的 /goal 目标',
    );
    expect(skillDescriptionKey('autofix-pr')).toBe('skilldesc.autofixPr');
    expect(zh(skillDescriptionKey('autofix-pr')!)).toBe(
      '盯住一个 PR，修复其 CI、评审意见和冲突',
    );
  });

  it('returns undefined for an unknown (user) skill', () => {
    expect(skillDescriptionKey('my-personal-skill')).toBeUndefined();
  });
});

describe('settings message catalog', () => {
  // 【補足】削除済みの設定項目の翻訳キーが翻訳表に残っていないことを確認する。
  // 翻訳が見つからないとき翻訳関数はキー文字列そのものを返すので、`zh(key) === key` で「無い」と判定できる。
  it('does not retain translations for the removed dynamic command setting', () => {
    const removedKeys = [
      'settings.label.general.dynamicCommandTranslation',
      'settings.description.general.dynamicCommandTranslation',
    ];

    for (const key of removedKeys) {
      expect(zh(key)).toBe(key);
      expect(en(key)).toBe(key);
    }
  });
});

describe('App command pipeline', () => {
  // Mirrors App.tsx: merge -> localize commands -> tag skills (which localizes
  // known skills by name, session-independently).
  // App.tsx の処理を再現する: マージ → コマンドの多言語化 → スキルの付与
  // （既知のスキルは名前で多言語化され、セッションには依存しない）。
  function pipeline(daemon: CommandInfo[], skills: string[]) {
    const skillNames = new Set(skills);
    return localizeBuiltinDescriptions(
      mergeCommands(daemon, getLocalCommands(zh)),
      zh,
    ).map((command) => {
      if (!skillNames.has(command.name)) return command;
      const key = skillDescriptionKey(command.name);
      return {
        ...command,
        description: key ? zh(key) : command.description || 'run',
      };
    });
  }

  // 【補足】セッション開始前（ウェルカム画面）でも、組み込みコマンド・同梱スキル・プロジェクトスキルが
  // 翻訳され、未知のスキルとカスタムコマンドは元の説明のまま残ることを一括で確認する。
  it('localizes commands and both bundled + project skills, no session needed', () => {
    const daemon: CommandInfo[] = [
      {
        name: 'bug',
        description: 'submit a bug report',
        source: 'builtin-command',
      },
      {
        name: 'status',
        description: 'show version info',
        source: 'builtin-command',
      },
      // Skills advertised with NO source (welcome screen, pre-session).
      // source 無しで広告されたスキル（ウェルカム画面、セッション開始前）。
      { name: 'dataviz', description: 'Design guidance for charts…' },
      { name: 'bugfix', description: 'Fix a bug from a GitHub issue…' },
      // An unknown user skill keeps its authored description.
      // 未知のユーザースキルは作者が書いた説明のまま。
      { name: 'my-skill', description: 'my custom skill' },
      // A plain custom command.
      // 通常のカスタムコマンド。
      { name: 'deploy', description: 'ship it', source: 'project-command' },
    ];
    const byName = new Map(
      pipeline(daemon, ['dataviz', 'bugfix', 'my-skill']).map((c) => [
        c.name,
        c.description,
      ]),
    );
    expect(byName.get('bug')).toBe('提交错误报告');
    expect(byName.get('status')).toBe('查看版本信息');
    expect(byName.get('dataviz')).toBe('图表与数据可视化设计指南'); // bundled skill （同梱スキル）
    expect(byName.get('bugfix')).toBe('按先复现流程修复 GitHub issue 中的 bug'); // project skill （プロジェクトスキル）
    expect(byName.get('my-skill')).toBe('my custom skill'); // unknown skill untouched （未知のスキルは変更なし）
    expect(byName.get('deploy')).toBe('ship it'); // custom command untouched （カスタムコマンドは変更なし）
  });
});
