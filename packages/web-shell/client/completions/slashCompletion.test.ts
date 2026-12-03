// 【補足】このファイルの役割: completions/slashCompletion.ts（入力欄でのスラッシュコマンド補完）の単体テスト。
// 検証対象の 4 関数:
//   - getSlashCommandArgumentHint(): 入力中コマンドの引数ヒント（例: `/stats` → `[model|tools]`）を返す。
//     入力欄に薄く表示されるヒント（extensions/inputHighlight.ts）で使われる。
//   - getSlashCommandCompletionResult(): React 製スラッシュメニュー（SlashCommandPanel）用の候補一覧を返す。
//   - getImplicitTabCompletion(): Tab キーでの暗黙補完。
//   - slashCompletionSource(): CodeMirror（エディタライブラリ）の補完ソース形式のアダプター。
// CompletionContext / EditorState は CodeMirror の実クラスで、モックではなく本物のエディタ状態を作って
// slashCompletionSource に渡している（DOM 不要で動く）。getTranslator は i18n の翻訳関数で、
// セクション名（'Custom commands' など）の多言語表示を確認するために使う。
import { describe, expect, it } from 'vitest';
import { CompletionContext } from '@codemirror/autocomplete';
import { EditorState } from '@codemirror/state';
import type { CommandInfo } from '../adapters/types';
import { getTranslator } from '../i18n';
import {
  getSlashCommandCompletionResult,
  getSlashCommandArgumentHint,
  getImplicitTabCompletion,
  slashCompletionSource,
} from './slashCompletion';

// 【補足】引数ヒントの基本動作: コマンド名だけ入力した時点でヒントを出し、引数を打ち始めたら消す。
describe('getSlashCommandArgumentHint', () => {
  // 【補足】CommandInfo.argumentHint が、`/stats` でも `/stats `（末尾空白）でもそのまま返ること。
  it('returns a command argument hint for a bare slash command', () => {
    const commands: CommandInfo[] = [
      {
        name: 'stats',
        description: 'Show usage stats',
        argumentHint: '[model|tools]',
      },
    ];

    expect(getSlashCommandArgumentHint('/stats', commands, 'en')).toBe(
      '[model|tools]',
    );
    expect(getSlashCommandArgumentHint('/stats ', commands, 'en')).toBe(
      '[model|tools]',
    );
  });

  // 【補足】argumentHint が無い組み込みコマンドでも、slashCompletion.ts 内の静的サブコマンドツリー
  // （/context → detail など）からヒント `[detail]` を組み立てること。
  it('falls back to implicit subcommands when no argument hint is provided', () => {
    const commands: CommandInfo[] = [
      {
        name: 'context',
        description: 'Show context usage',
      },
    ];

    expect(getSlashCommandArgumentHint('/context', commands, 'en')).toBe(
      '[detail]',
    );
  });

  // 【補足】通常コマンド（スキル以外）は、引数を 1 文字でも打ち始めたらヒントを消す（null）こと。
  it('does not return a hint once arguments are being typed', () => {
    const commands: CommandInfo[] = [
      {
        name: 'stats',
        description: 'Show usage stats',
        argumentHint: '[model|tools]',
      },
    ];

    expect(getSlashCommandArgumentHint('/stats m', commands, 'en')).toBeNull();
  });

  // 【補足】ASCII 以外（中国語）のコマンド名でも一致判定とヒント表示ができること。
  it('returns argument hints for Chinese command names', () => {
    const commands: CommandInfo[] = [
      {
        name: '学生信息',
        description: '收集学生信息',
        argumentHint: '<姓名>',
      },
    ];

    expect(getSlashCommandArgumentHint('/学生信息', commands, 'zh-CN')).toBe(
      '<姓名>',
    );
  });
});

// 【補足】スキル由来のコマンドだけに適用される「段階的ヒント（progressive hint）」の検証。
// argumentHint の書式（`<必須>`、`[--任意フラグ]`、`[--flag <値>]`、`a|b` の選択肢）を解析し、
// 入力済みの引数を消費（consume）して「残りの引数」だけをヒントとして表示し続ける。
// 例: hint が `<pr-number> [--publish] [--watch]` で `/verify-pr 15871` と入力済みなら、
// 残りの `[--publish] [--watch]` を表示する。解釈できない入力があれば誤誘導を避けるためヒントを消す（null）。
describe('getSlashCommandArgumentHint progressive skill hints', () => {
  // 【補足】このグループで共通に使うスキルコマンド。必須引数 1 つ＋フラグ 2 つ＋値付きフラグ 1 つ。
  const verifyPr: CommandInfo[] = [
    {
      name: 'verify-pr',
      description: 'Verify a PR',
      source: 'skill',
      argumentHint: '<pr-number> [--publish] [--watch] [--repo <owner>/<repo>]',
    },
  ];

  // 【補足】必須引数を入力したら残りのフラグを表示し、フラグを入力したらそれも消費されること。
  it('shows remaining flags after the required argument is typed', () => {
    expect(
      getSlashCommandArgumentHint('/verify-pr 15871', verifyPr, 'en'),
    ).toBe('[--publish] [--watch] [--repo <owner>/<repo>]');
    expect(
      getSlashCommandArgumentHint('/verify-pr 15871 --publish', verifyPr, 'en'),
    ).toBe('[--watch] [--repo <owner>/<repo>]');
  });

  // 【補足】値付きフラグ `--repo` は値まで入力されると消費される。値が未入力の間は、値のヒント
  // `<owner>/<repo>` を先頭に出して「次は値を入力」と促すこと。
  it('consumes a flag value and keeps the value hint while it is missing', () => {
    expect(
      getSlashCommandArgumentHint(
        '/verify-pr 15871 --repo alice/repo',
        verifyPr,
        'en',
      ),
    ).toBe('[--publish] [--watch]');
    expect(
      getSlashCommandArgumentHint('/verify-pr 15871 --repo', verifyPr, 'en'),
    ).toBe('<owner>/<repo> [--publish] [--watch]');
  });

  // 【補足】フラグを必須引数より先に書いても、値待ちの `<owner>/<repo>` を最優先で表示し、
  // その後に未入力の必須引数 `<pr-number>` を並べること。順不同の入力にも対応している確認。
  it('puts a pending flag value before the remaining arguments', () => {
    expect(
      getSlashCommandArgumentHint('/verify-pr --repo', verifyPr, 'en'),
    ).toBe('<owner>/<repo> <pr-number> [--publish] [--watch]');
    expect(
      getSlashCommandArgumentHint(
        '/verify-pr --repo alice/repo 15871',
        verifyPr,
        'en',
      ),
    ).toBe('[--publish] [--watch]');
  });

  // 【補足】入力途中の接頭辞（`--pub`）は最後のトークンなら補完中とみなせるが、その後ろに別の引数が
  // 続く場合は確定済みの不正フラグなのでヒントを消すこと。
  it('rejects a flag prefix that is followed by more arguments', () => {
    expect(
      getSlashCommandArgumentHint(
        '/verify-pr 15871 --pub --watch',
        verifyPr,
        'en',
      ),
    ).toBeNull();
    expect(
      getSlashCommandArgumentHint(
        '/verify-pr 15871 --pub --bogus',
        verifyPr,
        'en',
      ),
    ).toBeNull();
  });

  // 【補足】`it.each` は同じテストを引数を変えて繰り返す（JUnit の @ParameterizedTest 相当）。`%s` に値が入る。
  // source が 'skill' 以外でも、ライブセッションでスキル由来とされる値なら段階的ヒントが有効になること。
  it.each(['skill-dir-command', 'bundled-skill'] as const)(
    'recognizes live-session source %s as skill-backed',
    (source) => {
      const commands: CommandInfo[] = [
        {
          name: 'verify-pr',
          description: 'Verify a PR',
          source,
          argumentHint: '<pr-number> [--publish]',
        },
      ];
      expect(getSlashCommandArgumentHint('/verify-pr', commands, 'en')).toBe(
        '<pr-number> [--publish]',
      );
      expect(
        getSlashCommandArgumentHint('/verify-pr 15871', commands, 'en'),
      ).toBe('[--publish]');
    },
  );

  // 【補足】拡張機能（extension）のスキルと通常のプラグインコマンドは同じ source 'plugin-command' を持つため、
  // source では区別できない。第 4 引数の skillNames（セッションが持つスキル名の集合）に含まれるかで判定し、
  // スキルだけが段階的ヒントになり、通常コマンドは引数入力後にヒントが消えることを確認する。
  it('recognizes extension skills by session membership, not by the shared plugin source', () => {
    const commands: CommandInfo[] = [
      {
        name: 'ext:probe',
        description: 'Extension skill',
        source: 'plugin-command',
        argumentHint: '<id> [--watch]',
      },
      {
        name: 'plugin-tool',
        description: 'Ordinary plugin command',
        source: 'plugin-command',
        argumentHint: '<target>',
      },
    ];
    const skillNames = new Set(['ext:probe']);
    expect(
      getSlashCommandArgumentHint('/ext:probe 42', commands, 'en', skillNames),
    ).toBe('[--watch]');
    expect(
      getSlashCommandArgumentHint(
        '/plugin-tool 42',
        commands,
        'en',
        skillNames,
      ),
    ).toBeNull();
    expect(
      getSlashCommandArgumentHint('/plugin-tool', commands, 'en', skillNames),
    ).toBe('<target>');
  });

  // 【補足】skillNames との照合は大文字小文字を区別せず、source を持たないエントリでも有効であること。
  it('matches skill membership case-insensitively and covers source-less entries', () => {
    const commands: CommandInfo[] = [
      {
        name: 'Ext:Probe',
        description: 'Synthesized skill entry without a top-level source',
        argumentHint: '<id> [--watch]',
      },
    ];
    expect(
      getSlashCommandArgumentHint(
        '/Ext:Probe 42',
        commands,
        'en',
        new Set(['ext:probe']),
      ),
    ).toBe('[--watch]');
  });

  // 【補足】フラグを打っている途中（`--pub`）は、まだ何も消費せず全フラグ群をヒントに残すこと。
  it('keeps the matching flag group visible while the flag is being typed', () => {
    expect(
      getSlashCommandArgumentHint('/verify-pr 15871 --pub', verifyPr, 'en'),
    ).toBe('[--publish] [--watch] [--repo <owner>/<repo>]');
  });

  // 【補足】ヒントの要素をすべて入力し終えたら、表示するものが無いので null になること。
  it('hides the hint once every hint token is consumed', () => {
    const commands: CommandInfo[] = [
      {
        name: 'demo',
        description: 'Demo',
        source: 'skill',
        argumentHint: '<id> [--yes]',
      },
    ];
    expect(
      getSlashCommandArgumentHint('/demo 1 --yes', commands, 'en'),
    ).toBeNull();
  });

  // 【補足】未知のフラグや余分な位置引数など、ヒントで説明できない入力があれば null になること。
  it('hides the hint for arguments the hint cannot describe', () => {
    expect(
      getSlashCommandArgumentHint('/verify-pr 15871 --bogus', verifyPr, 'en'),
    ).toBeNull();
    expect(
      getSlashCommandArgumentHint('/verify-pr 15871 extra', verifyPr, 'en'),
    ).toBeNull();
  });

  // 【補足】必須引数より先にフラグを入力した場合、未入力の必須引数 `<pr-number>` をヒントに残すこと。
  it('keeps a required placeholder in the hint when a flag is typed first', () => {
    expect(
      getSlashCommandArgumentHint('/verify-pr --publish', verifyPr, 'en'),
    ).toBe('<pr-number> [--watch] [--repo <owner>/<repo>]');
  });

  // 【補足】空白を含む説明的なプレースホルダー（`<feature idea or bug description>`）は自由文とみなし、
  // 複数語の入力をまとめて消費すること。
  it('consumes free-text placeholders entirely', () => {
    const commands: CommandInfo[] = [
      {
        name: 'create-issue',
        description: 'Create an issue',
        source: 'skill',
        argumentHint: '<feature idea or bug description>',
      },
    ];
    expect(
      getSlashCommandArgumentHint(
        '/create-issue add dark mode',
        commands,
        'en',
      ),
    ).toBeNull();
  });

  // 【補足】`a | status [<pr>] | stop [<pr>]` のような `|` 区切りの分岐（モード）がある場合、
  // 入力がリテラル（`status` や `stop`）に一致すればその分岐を優先し、そうでなければ既定の分岐で解釈すること。
  it('prefers the literal mode branch over optional placeholders', () => {
    const commands: CommandInfo[] = [
      {
        name: 'autofix-pr',
        description: 'Autofix a PR',
        source: 'skill',
        argumentHint: '[<pr>] [--once] | status [<pr>] | stop [<pr>]',
      },
    ];
    expect(
      getSlashCommandArgumentHint('/autofix-pr status', commands, 'en'),
    ).toBe('[<pr>]');
    expect(
      getSlashCommandArgumentHint('/autofix-pr 15871', commands, 'en'),
    ).toBe('[--once]');
    expect(
      getSlashCommandArgumentHint('/autofix-pr stop 15871', commands, 'en'),
    ).toBeNull();
  });

  // 【補足】`--effort low|medium|high` のようにフラグ値が選択肢になっている場合、値待ちのときに選択肢を表示すること。
  // また任意の位置引数（`[pr-number|file-path]`）は、フラグが先に来ても残りヒントとして表示すること。
  it('supports flag value alternatives and optional placeholders before flags', () => {
    const commands: CommandInfo[] = [
      {
        name: 'review',
        description: 'Review',
        source: 'skill',
        argumentHint:
          '[pr-number|file-path] [--effort low|medium|high] [--fix]',
      },
    ];
    expect(
      getSlashCommandArgumentHint('/review 15871 --effort', commands, 'en'),
    ).toBe('low|medium|high [--fix]');
    expect(
      getSlashCommandArgumentHint(
        '/review 15871 --effort high',
        commands,
        'en',
      ),
    ).toBe('[--fix]');
    expect(getSlashCommandArgumentHint('/review --fix', commands, 'en')).toBe(
      '[pr-number|file-path] [--effort low|medium|high]',
    );
  });

  // 【補足】同じフラグを 2 回書くなど、ヒントの定義を超えた繰り返しは null になること。
  it('hides the hint when a flag is repeated beyond its hint group', () => {
    const commands: CommandInfo[] = [
      {
        name: 'demo',
        description: 'Demo',
        source: 'skill',
        argumentHint: '<id> [--yes] [--no]',
      },
    ];
    expect(
      getSlashCommandArgumentHint('/demo 1 --yes --yes', commands, 'en'),
    ).toBeNull();
  });

  // 【補足】値付きフラグ `--repo` の直後に別のフラグ `--watch` が来ても、`--watch` を値として誤って消費せず、
  // 値 `<owner>/<repo>` が未入力のままだと示すこと。
  it('does not swallow a following flag as a missing flag value', () => {
    const commands: CommandInfo[] = [
      {
        name: 'demo',
        description: 'Demo',
        source: 'skill',
        argumentHint: '<id> [--repo <owner>/<repo>] [--watch]',
      },
    ];
    expect(
      getSlashCommandArgumentHint('/demo 1 --repo --watch', commands, 'en'),
    ).toBe('<owner>/<repo>');
  });

  // 【補足】壊れた argumentHint（閉じ括弧なし・空グループ等）でも例外を投げず、null を返して安全に劣化（degrade）すること。
  // argumentHint はスキル作成者が自由に書くため、不正な書式でも UI を落とさないことが重要。
  it('degrades gracefully on malformed hints', () => {
    for (const hint of [
      '[',
      '<',
      '[--x',
      '|',
      '||',
      '[[]]',
      '[]',
      '<>',
      '[] []',
    ]) {
      const commands: CommandInfo[] = [
        {
          name: 'demo',
          description: 'Demo',
          source: 'skill',
          argumentHint: hint,
        },
      ];
      expect(
        getSlashCommandArgumentHint('/demo 1 --yes', commands, 'en'),
      ).toBeNull();
    }
  });

  // 【補足】空グループ `[] []` のヒントで、残りのトークンをそのまま表示してしまわないこと。
  it('hides the original empty-group witness instead of echoing a leftover token', () => {
    const commands: CommandInfo[] = [
      {
        name: 'demo',
        description: 'Demo',
        source: 'skill',
        argumentHint: '[] []',
      },
    ];
    expect(getSlashCommandArgumentHint('/demo x', commands, 'en')).toBeNull();
  });

  // 【補足】空白（スペース・タブ）だけのグループも空グループとして扱い、ヒントに出さないこと。
  it('hides whitespace-only empty groups instead of echoing them', () => {
    for (const hint of ['[ ] [ ]', '< > < >', '[\t] [\t]']) {
      const commands: CommandInfo[] = [
        {
          name: 'demo',
          description: 'Demo',
          source: 'skill',
          argumentHint: hint,
        },
      ];
      expect(getSlashCommandArgumentHint('/demo x', commands, 'en')).toBeNull();
    }
  });

  // 【補足】自由文プレースホルダーの後（または前）に書いたフラグも正しく消費されること。
  // 入力途中の `--dry` は前方一致でフラグ群を残し、未知の `--bogus` は null になる。
  it('consumes flags typed after a free-text placeholder', () => {
    const commands: CommandInfo[] = [
      {
        name: 'demo',
        description: 'Demo',
        source: 'skill',
        argumentHint: '<task description> [--dry-run] [--verbose]',
      },
    ];
    expect(
      getSlashCommandArgumentHint(
        '/demo update deps --dry-run',
        commands,
        'en',
      ),
    ).toBe('[--verbose]');
    expect(
      getSlashCommandArgumentHint(
        '/demo --dry-run update deps',
        commands,
        'en',
      ),
    ).toBe('[--verbose]');
    expect(
      getSlashCommandArgumentHint(
        '/demo update deps --dry-run --verbose',
        commands,
        'en',
      ),
    ).toBeNull();
    expect(
      getSlashCommandArgumentHint('/demo update deps --dry', commands, 'en'),
    ).toBe('[--dry-run] [--verbose]');
    expect(
      getSlashCommandArgumentHint('/demo update deps --bogus', commands, 'en'),
    ).toBeNull();
  });

  // 【補足】`<PR number>` のように空白を含むが単一値のプレースホルダーでも、後続のフラグ（--publish）を
  // 正しく消費し、再度ヒントに出さないこと。
  it('does not re-ask for a flag after a spaced single-value placeholder', () => {
    const commands: CommandInfo[] = [
      {
        name: 'verify-pr',
        description: 'Verify a PR',
        source: 'skill',
        argumentHint: '<PR number> [--publish] [--watch]',
      },
    ];
    expect(
      getSlashCommandArgumentHint('/verify-pr 15871 --publish', commands, 'en'),
    ).toBe('[--watch]');
  });

  // 【補足】自由文の後にフラグが無い間は、複数語をすべて自由文として吸収し続け、残りのフラグ `[--draft]` を示すこと。
  it('keeps absorbing multi-word prose when no flag follows', () => {
    const commands: CommandInfo[] = [
      {
        name: 'demo',
        description: 'Demo',
        source: 'skill',
        argumentHint: '<feature idea or bug description> [--draft]',
      },
    ];
    expect(
      getSlashCommandArgumentHint(
        '/demo add dark mode --draft',
        commands,
        'en',
      ),
    ).toBeNull();
    expect(
      getSlashCommandArgumentHint('/demo add dark mode', commands, 'en'),
    ).toBe('[--draft]');
  });
});

// 【補足】React のスラッシュメニュー用の補完結果（kind / from / to / items）を検証する。
describe('getSlashCommandCompletionResult', () => {
  // 【補足】スキルが組み込みコマンドと同じ名前（agents, context, mcp など）で公開されている場合、
  // 組み込みのサブコマンド補完・Tab 補完・引数ヒント・CodeMirror 補完のどれも出さないこと（すべて null）。
  // スキルの引数は組み込みの構文とは無関係なので、組み込みの候補を出すと誤った入力を誘導してしまう。
  it.each(['en', 'zh-CN'] as const)(
    'keeps Skill names separate from built-in syntax in %s',
    (language) => {
      for (const [name, argument] of [
        ['agents', ''],
        ['theme', ''],
        ['export', ''],
        ['language', ''],
        ['extensions', ''],
        ['context', 'd'],
        ['copy', 'c'],
        ['tools', 'd'],
        ['stats', 'm'],
        ['mcp', 'd'],
        ['memory', 's'],
        ['skills', ''],
      ]) {
        const commands: CommandInfo[] = [
          { name: name!, description: 'Published Skill', source: 'skill' },
        ];
        const skills = [{ name: 'review', description: 'Review' }];
        const text = `/${name} ${argument}`;
        expect(
          getSlashCommandCompletionResult(
            text,
            text.length,
            commands,
            skills,
            language,
          ),
        ).toBeNull();
        expect(
          getImplicitTabCompletion(`/${name} `, commands, language),
        ).toBeNull();
        expect(
          getSlashCommandArgumentHint(`/${name}`, commands, language),
        ).toBeNull();
        const source = slashCompletionSource(
          () => commands,
          () => skills,
          () => language,
        );
        const state = EditorState.create({ doc: text });
        expect(
          source(new CompletionContext(state, text.length, true)),
        ).toBeNull();
      }
    },
  );

  // 【補足】組み込みと同名のスキルでも、スキル自身の argumentHint（`<topic>`）は表示されること。
  // 引数 `detail` は組み込みの /context detail と解釈せず、通常の引数入力としてヒントを消す。
  it('retains a Skill own argument hint without interpreting its arguments as built-ins', () => {
    const commands: CommandInfo[] = [
      {
        name: 'context',
        description: 'Skill',
        source: 'skill',
        argumentHint: '<topic>',
      },
    ];
    expect(getSlashCommandArgumentHint('/context', commands, 'en')).toBe(
      '<topic>',
    );
    expect(
      getSlashCommandArgumentHint('/context detail', commands, 'en'),
    ).toBeNull();
  });

  // 【補足】`/` だけ入力したとき、全コマンドがカテゴリ順（カスタム → システム）にセクション名付きで並ぶこと。
  // from/to は置換範囲（0〜1 文字目、つまり `/` を置き換える）。
  it('returns top-level command items for the custom slash panel', () => {
    const commands: CommandInfo[] = [
      {
        name: 'clear',
        description: 'Clear the screen',
        source: 'builtin-command',
      },
      {
        name: 'demo:ping',
        description: 'Project command',
        source: 'skill-dir-command',
      },
    ];

    const result = getSlashCommandCompletionResult(
      '/',
      1,
      commands,
      [],
      'en',
      getTranslator('en'),
    );

    expect(result?.kind).toBe('command');
    expect(result?.from).toBe(0);
    expect(result?.to).toBe(1);
    expect(result?.items.map((item) => item.label)).toEqual([
      '/demo:ping',
      '/clear',
    ]);
    expect(result?.items.map((item) => item.section)).toEqual([
      'Custom commands',
      'System commands',
    ]);
  });

  // 【補足】`/agents ` のように親コマンド確定後は、argumentHint の `manage|create` からサブコマンド候補を作ること。
  // apply は「選択時に入力欄へ入る文字列」で、続けて入力できるよう末尾に空白が付く。
  it('returns explicit subcommands after accepting a parent command', () => {
    const commands: CommandInfo[] = [
      {
        name: 'agents',
        description: 'Manage agents',
        argumentHint: 'manage|create',
      },
    ];

    const result = getSlashCommandCompletionResult(
      '/agents ',
      8,
      commands,
      [],
      'en',
      getTranslator('en'),
    );

    expect(result?.kind).toBe('subcommand');
    expect(result?.from).toBe(0);
    expect(result?.to).toBe(8);
    expect(result?.items.map((item) => item.apply)).toEqual([
      '/agents manage ',
      '/agents create ',
    ]);
  });

  // 【補足】繁体字中国語（zh-TW）では、サブコマンドの説明文（detail）が繁体字版ツリーから出ること。
  // React パネル用と CodeMirror 用の両方で同じ結果になることを確認する。
  it('serves the Traditional subcommand trees for zh-TW', () => {
    const commands: CommandInfo[] = [
      {
        name: 'agents',
        description: 'Manage agents',
        argumentHint: 'manage|create',
      },
      { name: 'mcp', description: 'Manage MCP servers' },
    ];
    const tw = getTranslator('zh-TW');
    expect(
      getSlashCommandCompletionResult(
        '/agents ',
        8,
        commands,
        [],
        'zh-TW',
        tw,
      )?.items.map((item) => item.detail),
    ).toEqual(['管理現有 subagents', '建立新的 subagent']);
    expect(
      getSlashCommandCompletionResult(
        '/mcp d',
        6,
        commands,
        [],
        'zh-TW',
        tw,
      )?.items.map((item) => item.detail),
    ).toEqual(['顯示 MCP server 和工具描述', '隱藏 MCP server 和工具描述']);
    const source = slashCompletionSource(
      () => commands,
      () => [],
      () => 'zh-TW',
    );
    const state = EditorState.create({ doc: '/agents ' });
    expect(
      source(new CompletionContext(state, 8, true))?.options.map(
        (option) => option.detail,
      ),
    ).toEqual(['管理現有 subagents', '建立新的 subagent']);
  });

  // 【補足】組み込みツリーに無いコマンドでも、サーバーが CommandInfo.subcommands で渡した候補を使い、
  // 入力中の語（`t`）で絞り込むこと。
  it('returns command-provided subcommands when no built-in tree exists', () => {
    const commands: CommandInfo[] = [
      {
        name: 'custom',
        description: 'Custom command',
        subcommands: ['one', 'two'],
      },
    ];

    const result = getSlashCommandCompletionResult(
      '/custom t',
      9,
      commands,
      [],
      'en',
      getTranslator('en'),
    );

    expect(result?.items.map((item) => item.label)).toEqual(['two']);
    expect(result?.items[0]?.apply).toBe('/custom two ');
  });

  // 【補足】`/skills ` の後には、セッションで利用可能なスキル一覧（第 4 引数）を候補として出すこと。
  // type: 'skill' と autoSubmit: true（選んだら即送信）が付くことも確認する。
  it('returns dynamic skills for /skills', () => {
    const commands: CommandInfo[] = [
      { name: 'skills', description: 'Run a skill' },
    ];

    const result = getSlashCommandCompletionResult(
      '/skills re',
      10,
      commands,
      [{ name: 'review', description: 'Review current code' }],
      'en',
      getTranslator('en'),
    );

    expect(result?.items).toEqual([
      {
        id: '/skills review',
        label: 'review',
        detail: 'Review current code',
        apply: '/skills review ',
        type: 'skill',
        autoSubmit: true,
      },
    ]);
  });

  // 【補足】あいまい検索（fuzzy search、fzf ライブラリ）により、略語 `/mdl` で `/model` が先頭、
  // 頭文字 `/arf` で `/agent-reproduce-feature` がヒットすること。
  it('fuzzy-ranks top-level commands for an abbreviated query', () => {
    const commands: CommandInfo[] = [
      { name: 'model', description: 'Switch model', source: 'builtin-command' },
      {
        name: 'memory',
        description: 'Manage memory',
        source: 'builtin-command',
      },
      {
        name: 'agent-reproduce-feature',
        description: 'Reproduce a feature',
        source: 'skill-dir-command',
      },
    ];

    const mdl = getSlashCommandCompletionResult(
      '/mdl',
      4,
      commands,
      [],
      'en',
      getTranslator('en'),
    );
    expect(mdl?.items[0]?.label).toBe('/model');

    const arf = getSlashCommandCompletionResult(
      '/arf',
      4,
      commands,
      [],
      'en',
      getTranslator('en'),
    );
    expect(arf?.items.map((item) => item.label)).toContain(
      '/agent-reproduce-feature',
    );
  });

  // 【補足】`/` だけの一覧表示（browsing）ではカテゴリ見出し（section）を付け、文字を入力して検索中は
  // 関連度順に並ぶので見出しを外すこと。
  it('drops section headers while searching but keeps them while browsing', () => {
    const commands: CommandInfo[] = [
      {
        name: 'clear',
        description: 'Clear the screen',
        source: 'builtin-command',
      },
      {
        name: 'demo:ping',
        description: 'Project command',
        source: 'skill-dir-command',
      },
    ];

    const browsing = getSlashCommandCompletionResult(
      '/',
      1,
      commands,
      [],
      'en',
      getTranslator('en'),
    );
    expect(browsing?.items.every((item) => Boolean(item.section))).toBe(true);

    const searching = getSlashCommandCompletionResult(
      '/c',
      2,
      commands,
      [],
      'en',
      getTranslator('en'),
    );
    expect(searching?.items.map((item) => item.label)).toEqual(['/clear']);
    expect(searching?.items.every((item) => item.section === undefined)).toBe(
      true,
    );
  });

  // 【補足】何も一致しなければ空のメニューではなく null（メニュー非表示）を返すこと。
  it('returns null when fuzzy search matches nothing', () => {
    const commands: CommandInfo[] = [
      { name: 'clear', description: 'Clear', source: 'builtin-command' },
    ];
    const result = getSlashCommandCompletionResult(
      '/zzzzzzz',
      8,
      commands,
      [],
      'en',
      getTranslator('en'),
    );
    expect(result).toBeNull();
  });

  // 【補足】第 7 引数のカテゴリ順（system → custom → skill）が反映され、呼び出し側で除外した
  // コマンド（hidden）は当然出ないこと。
  it('honors panel category order and filtered commands', () => {
    const commands: CommandInfo[] = [
      {
        name: 'clear',
        description: 'Clear the screen',
        source: 'builtin-command',
      },
      {
        name: 'hidden',
        description: 'Hidden command',
        source: 'skill-dir-command',
      },
      {
        name: 'demo:ping',
        description: 'Project command',
        source: 'skill-dir-command',
      },
    ].filter((command) => command.name !== 'hidden');

    const result = getSlashCommandCompletionResult(
      '/',
      1,
      commands,
      [],
      'en',
      getTranslator('en'),
      ['system', 'custom', 'skill'],
    );

    expect(result?.items.map((item) => item.label)).toEqual([
      '/clear',
      '/demo:ping',
    ]);
  });

  // 【補足】コマンドが 1000 個あっても、一覧表示は先頭 50 件（COMPLETION_ITEM_LIMIT）に制限して描画負荷を抑えること。
  // 一方で検索すれば 51 件目以降（command-999）も見つかることを確認する。
  it('limits the rendered command menu while keeping search available', () => {
    const commands = Array.from({ length: 1_000 }, (_, index) => ({
      name: `command-${index}`,
      description: `Command ${index}`,
      source: 'builtin-command' as const,
    }));

    const browsing = getSlashCommandCompletionResult('/', 1, commands);
    const searching = getSlashCommandCompletionResult(
      '/command-999',
      12,
      commands,
    );

    expect(browsing?.items).toHaveLength(50);
    expect(searching?.items[0]?.label).toBe('/command-999');
  });
});

// 【補足】CodeMirror 形式の補完ソース（slashCompletionSource）を検証する。引数は関数（ゲッター）で渡すため、
// 最新のコマンド一覧・言語を毎回取り直せる。CompletionContext の第 3 引数 true は「明示的な補完要求」の意味。
describe('slashCompletionSource', () => {
  // 【補足】カーソルがコマンド名の途中（0, 2, 4 文字目）のどこにあっても、置換範囲はコマンド全体（0〜4）になること。
  it('completes a top-level slash command from any cursor position in the command', () => {
    const commands: CommandInfo[] = [
      { name: 'context', description: 'Show context usage' },
      { name: 'clear', description: 'Clear the screen' },
    ];
    const source = slashCompletionSource(
      () => commands,
      () => [],
      () => 'en',
      getTranslator('en'),
    );

    for (const pos of [0, 2, 4]) {
      const state = EditorState.create({ doc: '/con' });
      const result = source(new CompletionContext(state, pos, true));

      expect(result?.from).toBe(0);
      expect(result?.to).toBe(4);
      expect(result?.options.map((option) => option.label)).toEqual([
        '/context',
      ]);
    }
  });

  // 【補足】ユーザー定義（カスタム）コマンドが組み込みコマンドより先に並ぶこと。
  it('shows custom slash commands before built-in commands', () => {
    const commands: CommandInfo[] = [
      {
        name: 'clear',
        description: 'Clear the screen',
        source: 'builtin-command',
      },
      {
        name: 'demo:ping',
        description: 'Project command',
        source: 'skill-dir-command',
      },
      {
        name: 'context',
        description: 'Show context usage',
        source: 'builtin-command',
      },
    ];
    const source = slashCompletionSource(
      () => commands,
      () => [],
      () => 'en',
      getTranslator('en'),
    );
    const state = EditorState.create({ doc: '/' });
    const result = source(new CompletionContext(state, 1, true));

    expect(result?.options.map((option) => option.label)).toEqual([
      '/demo:ping',
      '/clear',
      '/context',
    ]);
  });

  // 【補足】`/m` で絞り込んだ場合でも、カスタムコマンドが先頭に来ること。
  it('keeps custom commands first when filtering slash commands', () => {
    const commands: CommandInfo[] = [
      {
        name: 'model',
        description: 'Switch model',
        source: 'builtin-command',
      },
      {
        name: 'memory',
        description: 'Manage memory',
        source: 'builtin-command',
      },
      {
        name: 'my-command',
        description: 'Project command',
        source: 'skill-dir-command',
      },
    ];
    const source = slashCompletionSource(() => commands);
    const state = EditorState.create({ doc: '/m' });
    const result = source(new CompletionContext(state, 2, true));

    expect(result?.options.map((option) => option.label)).toEqual([
      '/my-command',
      '/memory',
      '/model',
    ]);
  });

  // 【補足】既定のカテゴリ順はカスタム → スキル → システム。各候補の section（見出し名と並び順 rank）も確認する。
  // displayCategory を明示したコマンド（batch）はその値でカテゴリが決まる。
  // option.section は文字列またはオブジェクトのユニオン型なので、typeof で絞り込んでから参照している。
  it('orders slash commands by custom, skill, then system categories', () => {
    const commands: CommandInfo[] = [
      {
        name: 'clear',
        description: 'Clear the screen',
        source: 'builtin-command',
      },
      {
        name: 'batch',
        description: 'Execute batch operations',
        displayCategory: 'skill',
      },
      {
        name: 'demo:ping',
        description: 'Project command',
        source: 'skill-dir-command',
      },
    ];
    const source = slashCompletionSource(
      () => commands,
      () => [],
      () => 'en',
      getTranslator('en'),
    );
    const state = EditorState.create({ doc: '/' });
    const result = source(new CompletionContext(state, 1, true));

    expect(result?.options.map((option) => option.label)).toEqual([
      '/demo:ping',
      '/batch',
      '/clear',
    ]);
    expect(
      result?.options.map((option) => {
        const section =
          typeof option.section === 'string' ? undefined : option.section;
        return section ? { name: section.name, rank: section.rank } : undefined;
      }),
    ).toEqual([
      { name: 'Custom commands', rank: 0 },
      { name: 'Skill commands', rank: 1 },
      { name: 'System commands', rank: 2 },
    ]);
  });

  // 【補足】セクション見出しが言語設定（zh-CN）に応じて翻訳されること。
  it('localizes slash command category section titles', () => {
    const commands: CommandInfo[] = [
      {
        name: 'clear',
        description: 'Clear the screen',
        source: 'builtin-command',
      },
      {
        name: 'batch',
        description: 'Execute batch operations',
        displayCategory: 'skill',
      },
      {
        name: 'demo:ping',
        description: 'Project command',
        source: 'skill-dir-command',
      },
    ];
    const source = slashCompletionSource(
      () => commands,
      () => [],
      () => 'zh-CN',
      getTranslator('zh-CN'),
    );
    const state = EditorState.create({ doc: '/' });
    const result = source(new CompletionContext(state, 1, true));

    expect(
      result?.options.map((option) => {
        const section =
          typeof option.section === 'string' ? undefined : option.section;
        return section?.name;
      }),
    ).toEqual(['自定义', 'Skill', '系统']);
  });

  // 【補足】絞り込み後に候補が残ったカテゴリの見出しだけが現れること（空の見出しを出さない）。
  it('only includes sections for categories with matching commands', () => {
    const commands: CommandInfo[] = [
      {
        name: 'clear',
        description: 'Clear the screen',
        source: 'builtin-command',
      },
      {
        name: 'batch',
        description: 'Execute batch operations',
        displayCategory: 'skill',
      },
      {
        name: 'demo:ping',
        description: 'Project command',
        source: 'skill-dir-command',
      },
    ];
    const source = slashCompletionSource(
      () => commands,
      () => [],
      () => 'en',
      getTranslator('en'),
    );
    const state = EditorState.create({ doc: '/cle' });
    const result = source(new CompletionContext(state, 4, true));

    expect(result?.options.map((option) => option.label)).toEqual(['/clear']);
    expect(
      result?.options.map((option) => {
        const section =
          typeof option.section === 'string' ? undefined : option.section;
        return section?.name;
      }),
    ).toEqual(['System commands']);
  });

  // 【補足】第 5 引数でカテゴリ順を変えると、並び順と rank がその順になること。
  it('supports custom slash command category order', () => {
    const commands: CommandInfo[] = [
      {
        name: 'clear',
        description: 'Clear the screen',
        source: 'builtin-command',
      },
      {
        name: 'batch',
        description: 'Execute batch operations',
        displayCategory: 'skill',
      },
      {
        name: 'demo:ping',
        description: 'Project command',
        source: 'skill-dir-command',
      },
    ];
    const source = slashCompletionSource(
      () => commands,
      () => [],
      () => 'en',
      getTranslator('en'),
      () => ['system', 'custom', 'skill'],
    );
    const state = EditorState.create({ doc: '/' });
    const result = source(new CompletionContext(state, 1, true));

    expect(result?.options.map((option) => option.label)).toEqual([
      '/clear',
      '/demo:ping',
      '/batch',
    ]);
    expect(
      result?.options.map((option) => {
        const section =
          typeof option.section === 'string' ? undefined : option.section;
        return section ? { name: section.name, rank: section.rank } : undefined;
      }),
    ).toEqual([
      { name: 'System commands', rank: 0 },
      { name: 'Custom commands', rank: 1 },
      { name: 'Skill commands', rank: 2 },
    ]);
  });

  // 【補足】中国語のコマンド名の前方一致で候補が出て、置換範囲が正しいこと。
  it('completes Chinese custom slash command names', () => {
    const commands: CommandInfo[] = [
      {
        name: '学生信息',
        description: '收集学生信息',
        source: 'skill-dir-command',
      },
      {
        name: 'clear',
        description: 'Clear the screen',
        source: 'builtin-command',
      },
    ];
    const source = slashCompletionSource(
      () => commands,
      () => [],
      () => 'zh-CN',
      getTranslator('zh-CN'),
    );
    const state = EditorState.create({ doc: '/学' });
    const result = source(new CompletionContext(state, 2, true));

    expect(result?.from).toBe(0);
    expect(result?.to).toBe(2);
    expect(result?.options.map((option) => option.label)).toEqual([
      '/学生信息',
    ]);
  });

  // 【補足】`/mcp d` で mcp のサブコマンドのうち 'd' を含む desc / nodesc が候補になり、apply が完全な行になること。
  it('completes implicit /mcp subcommands', () => {
    const commands: CommandInfo[] = [
      {
        name: 'mcp',
        description: 'Manage MCP servers',
        argumentHint: 'desc|nodesc|schema',
      },
    ];
    const source = slashCompletionSource(() => commands);
    const state = EditorState.create({ doc: '/mcp d' });
    const result = source(new CompletionContext(state, 6, true));

    expect(result?.options.map((option) => option.label)).toEqual([
      'desc',
      'nodesc',
    ]);
    expect(result?.options[0]?.apply).toBe('/mcp desc ');
  });

  // 【補足】補完はサブコマンド（2 階層目）まで。`/agents create ` の後（3 階層目）は候補を出さないこと。
  it('does not expose third-level /agents create completions', () => {
    const commands: CommandInfo[] = [
      {
        name: 'agents',
        description: 'Manage subagents',
        argumentHint: 'manage|create',
      },
    ];
    const source = slashCompletionSource(() => commands);
    const state = EditorState.create({ doc: '/agents create ' });
    const result = source(new CompletionContext(state, 15, true));

    expect(result).toBeNull();
  });
});
