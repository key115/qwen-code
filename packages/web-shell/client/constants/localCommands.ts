// 【補足】このファイルの役割: Web Shell のスラッシュコマンド補完メニューに出すローカル（組み込み）
// コマンド一覧と、デーモンが広告するコマンド/スキルの説明文を UI 言語に合わせて
// 再ローカライズするための対応表を定義する。主な呼び出し元は client/App.tsx と
// client/components/ChatPane.tsx（補完候補リストの構築時）。
import type { CommandInfo } from '../adapters/types';
import { WEB_SHELL_LANGUAGES, type useI18n } from '../i18n';

// 【補足】`ReturnType<typeof useI18n>['t']` は「useI18n フックの戻り値の t プロパティの型」を
// 型レベルで取り出す書き方。翻訳関数の型を重複定義せずに済む。
type Translate = ReturnType<typeof useI18n>['t'];

/**
 * Commands that should always appear in the slash-command completion menu,
 * regardless of what ACP sends (ACP filters most BUILT_IN commands to
 * 'interactive' mode only). These are merged with ACP-provided commands,
 * with ACP taking precedence on duplicates.
 *
 * 日本語
 * ACP が何を送ってきても、スラッシュコマンド補完メニューに常に表示すべきコマンド
 * （ACP は BUILT_IN コマンドの大半を 'interactive' モード専用として除外してしまう）。
 * これらは ACP 提供のコマンドとマージされ、重複時は ACP 側が優先される。
 *
 * 【補足】options の各フラグはデーモンの機能対応状況に応じて呼び出し元が渡す。false/未指定なら
 * 対応するコマンド（/logout, /upgrade, /send）をリストに含めない。戻り値の各要素には
 * source: 'builtin-command' が付与され、localizeBuiltinDescriptions() の判定に使われる。
 */
export function getLocalCommands(
  t: Translate,
  options: {
    sideTaskAvailable?: boolean;
    subscriptionAvailable?: boolean;
    /** The daemon accepts `/send` (`session_sub_session_send`). （デーモンが `/send`（`session_sub_session_send` 機能）を受け付けるか） */
    sendAvailable?: boolean;
  } = {},
): CommandInfo[] {
  const commands: CommandInfo[] = [
    { name: 'help', description: t('local.help') },
    {
      name: 'theme',
      description: t('local.theme'),
      argumentHint: 'light|dark',
      subcommands: ['light', 'dark'],
    },
    {
      name: 'language',
      description: t('local.language'),
      argumentHint: `ui [${WEB_SHELL_LANGUAGES.join('|')}] | output <language>`,
      subcommands: ['ui', 'output'],
    },
    {
      name: 'plan',
      description: t('local.plan'),
      argumentHint: '[on|off|exit|<prompt>]',
      subcommands: ['on', 'off', 'exit'],
    },
    {
      name: 'btw',
      description: t('local.btw'),
      argumentHint: options.sideTaskAvailable
        ? '[side] <your question>'
        : '<your question>',
    },
    {
      name: 'copy',
      description: t('local.copy'),
      argumentHint: '[code|<lang>|latex|inline-latex] [index]',
    },
    { name: 'delete', description: t('local.delete') },
    { name: 'release', description: t('local.release') },
    { name: 'auth', description: t('local.auth') },
    // 【補足】`...(cond ? [...] : [])` は条件付きで配列要素を展開する定番パターン。
    // 条件が偽なら空配列を展開するので何も追加されない。
    ...(options.subscriptionAvailable
      ? [
          { name: 'logout', description: t('subscription.signOutDescription') },
          {
            name: 'upgrade',
            description: t('subscription.upgradeDescription'),
          },
        ]
      : []),
    {
      name: 'approval-mode',
      description: t('local.approvalMode'),
      argumentHint: '<mode>',
    },
    {
      name: 'model',
      description: t('local.model'),
      argumentHint: '[--fast|--voice|--vision] [<model>]',
    },
    {
      name: 'mcp',
      description: t('local.mcp'),
      argumentHint: 'desc|nodesc|schema',
    },
    { name: 'skills', description: t('local.skills') },
    { name: 'status', description: t('local.status') },
    {
      name: 'stats',
      description: t('local.stats'),
      argumentHint: '[model|tools]',
      subcommands: ['model', 'tools'],
    },
    { name: 'tools', description: t('local.tools'), argumentHint: '[desc]' },
    {
      name: 'memory',
      description: t('local.memory'),
    },
    {
      name: 'context',
      description: t('local.context'),
      argumentHint: '[detail]',
    },
    {
      name: 'agents',
      description: t('local.agents'),
      argumentHint: 'manage|create',
    },
    {
      name: 'goal',
      description: t('local.goal'),
      argumentHint: '[<condition> | clear]',
    },
    ...(options.sendAvailable
      ? [
          {
            name: 'send',
            description: t('local.send'),
            argumentHint: '[--workspace <name>] [--session-id <id>] <message>',
          },
        ]
      : []),
    { name: 'tasks', description: t('local.tasks') },
    { name: 'recap', description: t('local.recap') },
    { name: 'rewind', description: t('local.rewind') },
    {
      name: 'branch',
      description: t('local.branch'),
      argumentHint: '[<name>]',
    },
    { name: 'diff', description: t('local.diff') },
    { name: 'log', description: t('local.log') },
    { name: 'prs', description: t('local.prs') },
    {
      name: 'fork',
      description: t('local.fork'),
      argumentHint: '<directive>',
    },
    { name: 'clear', description: t('local.clear') },
    { name: 'new', description: t('local.new') },
    { name: 'reset', description: t('local.reset') },
    {
      name: 'rename',
      description: t('local.rename'),
      argumentHint: '[--auto] [<name>]',
    },
    {
      name: 'resume',
      description: t('local.resume'),
      argumentHint: '<session-id>',
    },
    { name: 'settings', description: t('local.settings') },
    { name: 'schedule', description: t('local.schedule') },
    {
      name: 'extensions',
      description: t('local.extensions'),
      argumentHint: 'manage|install <source>',
      subcommands: ['manage', 'install'],
    },
  ];
  return commands.map((command) => ({
    ...command,
    source: 'builtin-command',
  }));
}

/**
 * Built-in commands the daemon advertises but that are NOT part of
 * getLocalCommands (they are feature/extension-gated, so we must not pin them
 * into the always-on fallback list). The daemon fills their descriptions in the
 * daemon *process* language, which is independent of the web-shell UI language,
 * so without this the slash menu ends up a mix of languages. We re-localize
 * these built-ins by name to the current UI language.
 *
 * Maps command name -> i18n key. Guarded by source === 'builtin-command', so a
 * user's custom command that happens to share a built-in name keeps its own
 * description.
 *
 * 日本語
 * デーモンは広告するが getLocalCommands には含まれない組み込みコマンド（機能/拡張機能の有無で
 * 出し分けられるため、常時表示のフォールバック一覧に固定してはならない）。デーモンはこれらの説明文を
 * デーモン「プロセス」の言語で埋めるが、それは web-shell の UI 言語とは独立しているため、
 * 何もしないとスラッシュメニューが複数言語の混在になってしまう。そこでこれらの組み込みコマンドを
 * 名前で引いて現在の UI 言語に再ローカライズする。
 *
 * コマンド名 -> i18n キーの対応表。source === 'builtin-command' で保護しているので、
 * たまたま組み込みと同名のユーザー独自コマンドは自身の説明文を保つ。
 */
const BUILTIN_COMMAND_DESCRIPTION_KEYS: Record<string, string> = {
  bug: 'local.bug',
  compress: 'local.compress',
  'compress-fast': 'local.compressFast',
  config: 'local.config',
  diff: 'local.diff',
  directory: 'local.directory',
  docs: 'local.docs',
  doctor: 'local.doctor',
  dream: 'local.dream',
  effort: 'local.effort',
  export: 'local.export',
  forget: 'local.forget',
  hooks: 'local.hooks',
  'import-config': 'local.importConfig',
  init: 'local.init',
  insight: 'local.insight',
  lsp: 'local.lsp',
  pr: 'local.pr',
  remember: 'local.remember',
  summary: 'local.summary',
  workflows: 'local.workflows',
};

/**
 * Skills whose author-written descriptions ship in English — the Qwen Code
 * bundled skills plus this repo's `.qwen/skills` project skills. We re-localize
 * their menu descriptions by name so a zh-CN slash menu isn't a mix of languages.
 * Keyed by skill name because a skill only carries a reliable `source` once a
 * session exists; the skill-tagging step keys off `connection.skills` instead, so
 * this works on the welcome screen too. Display-only — the model still receives
 * the daemon's canonical (English) description. Skills not listed here (a user's
 * own skills, newly added ones) fall back to their authored description.
 *
 * 日本語
 * 作者が書いた説明文が英語で提供されるスキル — Qwen Code 同梱スキルと、このリポジトリの
 * `.qwen/skills` プロジェクトスキル。zh-CN のスラッシュメニューが言語混在にならないよう、
 * 名前でメニュー説明文を再ローカライズする。スキルが信頼できる `source` を持つのはセッションが
 * 存在してからなので、名前をキーにしている。スキルのタグ付け処理は代わりに `connection.skills` を
 * 基準にするため、ウェルカム画面でも機能する。表示専用であり、モデルには引き続きデーモンの
 * 正規の（英語の）説明文が渡る。ここに無いスキル（ユーザー独自のスキルや新規追加分）は
 * 作者の説明文にフォールバックする。
 */
const SKILL_DESCRIPTION_KEYS: Record<string, string> = {
  // Bundled with Qwen Code (packages/core/src/skills/bundled).
  // Qwen Code 同梱スキル（packages/core/src/skills/bundled）。
  'autofix-pr': 'skilldesc.autofixPr',
  batch: 'skilldesc.batch',
  dataviz: 'skilldesc.dataviz',
  'extension-creator': 'skilldesc.extensionCreator',
  'goal-draft': 'skilldesc.goalDraft',
  loop: 'skilldesc.loop',
  'new-app': 'skilldesc.newApp',
  'qc-helper': 'skilldesc.qcHelper',
  review: 'skilldesc.review',
  simplify: 'skilldesc.simplify',
  stuck: 'skilldesc.stuck',
  // This repo's project skills (.qwen/skills).
  // このリポジトリのプロジェクトスキル（.qwen/skills）。
  'agent-reproduce-align': 'skilldesc.agentReproduceAlign',
  'agent-reproduce-feature': 'skilldesc.agentReproduceFeature',
  autofix: 'skilldesc.autofix',
  bugfix: 'skilldesc.bugfix',
  codegraph: 'skilldesc.codegraph',
  'create-issue': 'skilldesc.createIssue',
  'docs-audit-and-refresh': 'skilldesc.docsAuditAndRefresh',
  'docs-update-from-diff': 'skilldesc.docsUpdateFromDiff',
  'e2e-testing': 'skilldesc.e2eTesting',
  'feat-dev': 'skilldesc.featDev',
  'memory-leak-debug': 'skilldesc.memoryLeakDebug',
  'prepare-pr': 'skilldesc.preparePr',
  'qwen-code-claw': 'skilldesc.qwenCodeClaw',
  'structured-debugging': 'skilldesc.structuredDebugging',
  'terminal-capture': 'skilldesc.terminalCapture',
  'tmux-real-user-testing': 'skilldesc.tmuxRealUserTesting',
  triage: 'skilldesc.triage',
};

/**
 * i18n key for a known skill's localized menu description, or undefined for a
 * skill we don't ship a translation for (leave its authored description).
 *
 * 日本語
 * 既知スキルのローカライズ済みメニュー説明文の i18n キーを返す。翻訳を同梱していないスキルなら
 * undefined を返す（その場合は作者の説明文をそのまま使う）。
 */
export function skillDescriptionKey(name: string): string | undefined {
  return SKILL_DESCRIPTION_KEYS[name];
}

/**
 * Re-localize built-in command descriptions by name so the slash menu matches
 * the web-shell UI language even when the daemon advertises them in its own
 * process language. Translates when source is explicitly 'builtin-command' or
 * when no source is set (daemon may omit _meta.source in some event paths).
 * Commands with a non-builtin source (e.g. 'skill', 'custom') are left alone.
 * (Skills are localized separately in the skill-tagging step.)
 *
 * 日本語
 * デーモンが自プロセスの言語で広告してきても、スラッシュメニューが web-shell の UI 言語と
 * 一致するよう、組み込みコマンドの説明文を名前で再ローカライズする。source が明示的に
 * 'builtin-command' のとき、または source が未設定のとき（イベント経路によってはデーモンが
 * _meta.source を省略することがある）に翻訳する。組み込み以外の source（例: 'skill', 'custom'）
 * を持つコマンドはそのままにする。
 * （スキルはスキルのタグ付け処理で別途ローカライズされる。）
 */
export function localizeBuiltinDescriptions(
  commands: CommandInfo[],
  t: Translate,
): CommandInfo[] {
  return commands.map((command) => {
    const key = BUILTIN_COMMAND_DESCRIPTION_KEYS[command.name];
    if (!key) return command;
    if (command.source && command.source !== 'builtin-command') return command;
    return { ...command, description: t(key) };
  });
}
