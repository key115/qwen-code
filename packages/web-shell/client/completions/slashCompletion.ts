import type {
  Completion,
  CompletionContext,
  CompletionResult,
  CompletionSection,
} from '@codemirror/autocomplete';
import { Fzf } from 'fzf';
import type { CommandInfo } from '../adapters/types';
import { WEB_SHELL_LANGUAGES, languageLabel } from '../i18n';
import type { WebShellLanguage } from '../i18n';
import {
  compareCommandsByCategory,
  DEFAULT_COMMAND_CATEGORY_ORDER,
  getCategoryRank,
  getCommandDisplayCategory,
  type CommandDisplayCategory,
  type CommandDisplayCategoryOrder,
} from '../utils/commandDisplay';

// 【補足】このファイルの役割:
// 入力欄でのスラッシュコマンド（`/model` や `/export md` など）の補完ロジック一式。
// - getSlashCommandCompletionResult(): 表示中のスラッシュメニュー（React の SlashCommandPanel）用の候補を作る。
//   呼び出し元: hooks/useComposerCore.ts、components/composer/AddMenu.tsx。
// - getSlashCommandArgumentHint(): 入力中コマンドの引数ヒント（例: `<language>`）を出す。
//   呼び出し元: extensions/inputHighlight.ts（入力欄に薄く表示するヒント）。
// - getImplicitTabCompletion() / getMissingSlashPrefixCompletion(): Tab キーでの補完（useComposerCore.ts）。
// - slashCompletionSource(): CodeMirror の補完ソース形式（現在はライブのエディタには接続されていない）。
// サブコマンドの候補は、下の静的なツリー（言語別）と、サーバーから届くコマンド情報（CommandInfo.subcommands）、
// スキル一覧から組み立てる。

// 【補足】スキル（skill）の情報。`/skills` のサブコマンド候補として使う。
export interface SkillInfo {
  name: string;
  description: string;
  argumentHint?: string;
  extensionName?: string;
}

// 【補足】'command' はトップレベルのコマンド名の補完、'subcommand' はコマンドの後ろの引数の補完。
export type SlashCommandCompletionKind = 'command' | 'subcommand';

// 【補足】補完メニューの 1 行分。
// - apply: 選択したときに入力欄の [from, to) 範囲を置き換える文字列。
// - argumentHint: 選択後に表示する引数ヒント。
// - category / section: 「カスタム／スキル／システム」の分類と見出し。
// - type: 'command-info' は説明を詳しく出す行、'skill' はスキル一覧の行。
// - autoSubmit: 選択したら引数入力を待たずに即送信してよいコマンドか。
export interface SlashCommandCompletionItem {
  id: string;
  label: string;
  apply: string;
  detail?: string;
  argumentHint?: string;
  category?: CommandDisplayCategory;
  section?: string;
  type?: 'command-info' | 'skill';
  autoSubmit?: boolean;
}

// 【補足】補完結果。from/to は置き換える範囲（文書内の文字オフセット）、query は絞り込みに使った入力文字列。
export interface SlashCommandCompletionResult {
  kind: SlashCommandCompletionKind;
  from: number;
  to: number;
  query: string;
  items: SlashCommandCompletionItem[];
}

type Translate = (key: string) => string;

/**
 * Completes one command's arguments from data the static trees cannot hold
 * (workspaces, sessions). Gets the line up to the cursor; returns `undefined`
 * when the line is not its command, `null` for no menu. `from`/`to` are
 * offsets within the line.
 *
 * 日本語
 * 静的なツリーでは持てないデータ（ワークスペース、セッション）から、1 つのコマンドの引数を補完する。
 * カーソルまでの行テキストを受け取り、その行が自分のコマンドでなければ `undefined`、メニュー無しなら
 * `null` を返す。`from`/`to` は行内のオフセット。
 * 【補足】実装例は completions/sendCompletion.ts の createSendArgumentCompleter()（`/send` 用）。
 */
export type SlashArgumentCompleter = (
  lineTextBeforeCursor: string,
) => SlashCommandCompletionResult | null | undefined;

// 【補足】コマンド名にマッチする正規表現の断片（空白とスラッシュ以外の 1 文字以上）。
// String.raw はバックスラッシュをエスケープせずにそのまま文字列にするタグ付きテンプレート。
const COMMAND_NAME_PATTERN = String.raw`([^\s/]+)`;

// 【補足】サブコマンドのツリーの節点。children があればさらに下の階層を持つ（例: /language ui <言語>）。
interface SubcommandNode {
  name: string;
  description: string;
  argumentHint?: string;
  children?: SubcommandNode[];
}

const LANGUAGE_OPTIONS: SubcommandNode[] = WEB_SHELL_LANGUAGES.map((l) => ({
  name: l,
  description: languageLabel(l),
}));

// 【補足】以下は言語別（簡体字中国語・繁体字中国語・英語）の静的なサブコマンドツリー。
// キーはコマンド名。SUBCOMMAND_TREE_* は「コマンド名の後に空白を打った時点で候補を出す」明示的なツリー。
// 日本語など他の言語では英語版が使われる（commandTree() 参照）。
const SUBCOMMAND_TREE_ZH: Record<string, SubcommandNode[]> = {
  agents: [
    { name: 'manage', description: '管理现有 subagents' },
    { name: 'create', description: '创建新的 subagent' },
  ],
  theme: [
    { name: 'light', description: '切换到浅色主题' },
    { name: 'dark', description: '切换到深色主题' },
  ],
  export: [
    { name: 'md', description: '将会话导出为 Markdown 文件' },
    { name: 'html', description: '将会话导出为 HTML 文件' },
    { name: 'json', description: '将会话导出为 JSON 文件' },
    { name: 'jsonl', description: '将会话导出为 JSONL 文件（每行一条消息）' },
  ],
  language: [
    {
      name: 'ui',
      description: '设置 UI 语言',
      children: LANGUAGE_OPTIONS,
    },
    {
      name: 'output',
      description: '设置 LLM 输出语言',
      argumentHint: '<语言>',
    },
  ],
  extensions: [
    { name: 'manage', description: '管理扩展' },
    {
      name: 'install',
      description: '安装扩展',
      argumentHint: '<来源>',
    },
  ],
};

const SUBCOMMAND_TREE_ZH_TW: Record<string, SubcommandNode[]> = {
  agents: [
    { name: 'manage', description: '管理現有 subagents' },
    { name: 'create', description: '建立新的 subagent' },
  ],
  theme: [
    { name: 'light', description: '切換到淺色主題' },
    { name: 'dark', description: '切換到深色主題' },
  ],
  export: [
    { name: 'md', description: '將會話匯出為 Markdown 檔案' },
    { name: 'html', description: '將會話匯出為 HTML 檔案' },
    { name: 'json', description: '將會話匯出為 JSON 檔案' },
    { name: 'jsonl', description: '將會話匯出為 JSONL 檔案（每行一條訊息）' },
  ],
  language: [
    {
      name: 'ui',
      description: '設定 UI 語言',
      children: LANGUAGE_OPTIONS,
    },
    {
      name: 'output',
      description: '設定 LLM 輸出語言',
      argumentHint: '<語言>',
    },
  ],
  extensions: [
    { name: 'manage', description: '管理擴充' },
    {
      name: 'install',
      description: '安裝擴充',
      argumentHint: '<來源>',
    },
  ],
};

const SUBCOMMAND_TREE_EN: Record<string, SubcommandNode[]> = {
  agents: [
    { name: 'manage', description: 'Manage existing subagents' },
    { name: 'create', description: 'Create a new subagent' },
  ],
  theme: [
    { name: 'light', description: 'Switch to light theme' },
    { name: 'dark', description: 'Switch to dark theme' },
  ],
  export: [
    { name: 'md', description: 'Export as Markdown' },
    { name: 'html', description: 'Export as HTML' },
    { name: 'json', description: 'Export as JSON' },
    { name: 'jsonl', description: 'Export as JSONL' },
  ],
  language: [
    {
      name: 'ui',
      description: 'Set UI language',
      children: LANGUAGE_OPTIONS,
    },
    {
      name: 'output',
      description: 'Set LLM output language',
      argumentHint: '<language>',
    },
  ],
  extensions: [
    { name: 'manage', description: 'Manage installed extensions' },
    {
      name: 'install',
      description: 'Install an extension from a source',
      argumentHint: '<source>',
    },
  ],
};

// 【補足】IMPLICIT_SUBCOMMAND_TREE_* は「暗黙の」サブコマンド。引数無しでも動くコマンドに付く任意の
// サブコマンドで、空白を打っただけでは候補を出さず、文字を入力し始めたときだけ候補を出す。
// また Tab キー補完（getImplicitTabCompletion）や引数ヒント `[a|b]` の表示にも使う。
const IMPLICIT_SUBCOMMAND_TREE_ZH: Record<string, SubcommandNode[]> = {
  context: [{ name: 'detail', description: '显示详细上下文信息' }],
  copy: [
    { name: 'code', description: '复制代码块' },
    { name: 'latex', description: '复制 LaTeX 公式' },
    { name: 'inline-latex', description: '复制行内 LaTeX 公式' },
  ],
  tools: [{ name: 'desc', description: '显示工具详细描述' }],
  stats: [
    { name: 'model', description: '显示各模型使用统计' },
    { name: 'tools', description: '显示工具使用统计' },
  ],
  mcp: [
    { name: 'desc', description: '显示 MCP server 和工具描述' },
    { name: 'nodesc', description: '隐藏 MCP server 和工具描述' },
    { name: 'schema', description: '显示工具参数 schema' },
  ],
  memory: [
    { name: 'show', description: '查看 memory 文件' },
    { name: 'add', description: '新增 memory' },
    { name: 'refresh', description: '刷新 memory 文件列表' },
  ],
};

const IMPLICIT_SUBCOMMAND_TREE_ZH_TW: Record<string, SubcommandNode[]> = {
  context: [{ name: 'detail', description: '顯示詳細上下文資訊' }],
  copy: [
    { name: 'code', description: '複製程式碼塊' },
    { name: 'latex', description: '複製 LaTeX 公式' },
    { name: 'inline-latex', description: '複製行內 LaTeX 公式' },
  ],
  tools: [{ name: 'desc', description: '顯示工具詳細描述' }],
  stats: [
    { name: 'model', description: '顯示各模型使用統計' },
    { name: 'tools', description: '顯示工具使用統計' },
  ],
  mcp: [
    { name: 'desc', description: '顯示 MCP server 和工具描述' },
    { name: 'nodesc', description: '隱藏 MCP server 和工具描述' },
    { name: 'schema', description: '顯示工具參數 schema' },
  ],
  memory: [
    { name: 'show', description: '檢視 memory 檔案' },
    { name: 'add', description: '新增 memory' },
    { name: 'refresh', description: '重新整理 memory 檔案列表' },
  ],
};

const IMPLICIT_SUBCOMMAND_TREE_EN: Record<string, SubcommandNode[]> = {
  context: [{ name: 'detail', description: 'Show detailed context info' }],
  copy: [
    { name: 'code', description: 'Copy code blocks' },
    { name: 'latex', description: 'Copy LaTeX formula' },
    { name: 'inline-latex', description: 'Copy inline LaTeX formula' },
  ],
  tools: [{ name: 'desc', description: 'Show tool descriptions' }],
  stats: [
    { name: 'model', description: 'Show per-model usage statistics' },
    { name: 'tools', description: 'Show tool usage statistics' },
  ],
  mcp: [
    { name: 'desc', description: 'Show MCP server and tool descriptions' },
    { name: 'nodesc', description: 'Hide MCP server and tool descriptions' },
    { name: 'schema', description: 'Show tool parameter schemas' },
  ],
  memory: [
    { name: 'show', description: 'Show memory files' },
    { name: 'add', description: 'Add memory' },
    { name: 'refresh', description: 'Refresh memory files' },
  ],
};

function commandTree(language: WebShellLanguage) {
  if (language === 'zh-TW') return SUBCOMMAND_TREE_ZH_TW;
  if (language === 'zh-CN') return SUBCOMMAND_TREE_ZH;
  return SUBCOMMAND_TREE_EN;
}

function implicitCommandTree(language: WebShellLanguage) {
  if (language === 'zh-TW') return IMPLICIT_SUBCOMMAND_TREE_ZH_TW;
  if (language === 'zh-CN') return IMPLICIT_SUBCOMMAND_TREE_ZH;
  return IMPLICIT_SUBCOMMAND_TREE_EN;
}

// 【補足】コマンド名と入力済みの引数（parts）から、次に候補として出すサブコマンド一覧を求める。
// 優先順位:
// 1. `/skills` の最初の引数ならスキル一覧
// 2. 静的ツリー → 暗黙ツリー
// 3. どちらにも無く最初の引数なら、サーバーが送ってきた commandSubcommands（引数ヒントから補足情報を抽出）
// その後 parts を 1 つずつたどって children に降りる。途中で見つからなければ null（候補無し）。
function resolveSubcommands(
  cmdName: string,
  parts: string[],
  dynamicSkills: SkillInfo[] | undefined,
  language: WebShellLanguage,
  commandSubcommands?: string[],
  commandArgumentHint?: string,
): SubcommandNode[] | null {
  if (cmdName === 'skills' && parts.length === 0) {
    if (!dynamicSkills || dynamicSkills.length === 0) return null;
    return dynamicSkills.map((s) => ({
      name: s.name,
      description: s.description,
      ...(s.argumentHint ? { argumentHint: s.argumentHint } : {}),
    }));
  }

  const tree = commandTree(language);
  let nodes = tree[cmdName];

  if (!nodes) {
    const implicitTree = implicitCommandTree(language);
    nodes = implicitTree[cmdName];
  }

  if (!nodes && parts.length === 0 && commandSubcommands?.length) {
    nodes = commandSubcommands.map((name) => {
      const argumentHint = getSubcommandArgumentHint(commandArgumentHint, name);
      return {
        name,
        description: '',
        ...(argumentHint ? { argumentHint } : {}),
      };
    });
  }

  if (!nodes) return null;

  for (const part of parts) {
    const match = nodes.find((n) => n.name === part);
    if (!match?.children) return null;
    nodes = match.children;
  }
  return nodes;
}

// 【補足】文字列を正規表現内でリテラルとして使えるよう、特殊文字をエスケープする。
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Preserve an argument-bearing suffix from a server command's hint. （サーバーのコマンドのヒントから、そのサブコマンドが取る引数部分を取り出して保持する） */
// 【補足】例: argumentHint が `add <name> | remove <name>` で name が 'add' なら `<name>` を返す。
// 区切り（先頭・`|`・`[`）の直後にサブコマンド名があり、その後ろの `|` か `]` までが引数部分。
function getSubcommandArgumentHint(
  argumentHint: string | undefined,
  name: string,
): string | undefined {
  if (!argumentHint) return undefined;
  const match = argumentHint.match(
    new RegExp(`(?:^|\\||\\[)\\s*${escapeRegExp(name)}(?:\\s+([^|\\]]+))?`),
  );
  const suffix = match?.[1]?.trim();
  return suffix || undefined;
}

// 【補足】並べ替え用の比較関数（Java の Comparator 相当）。query で始まるものを先に、その後は辞書順。
function comparePrefixFirst(a: string, b: string, query: string): number {
  const aLower = a.toLowerCase();
  const bLower = b.toLowerCase();
  const aStarts = aLower.startsWith(query);
  const bStarts = bLower.startsWith(query);
  if (aStarts !== bStarts) return aStarts ? -1 : 1;
  return a.localeCompare(b);
}

// 【補足】トップレベルのコマンドの並び順: completionPriority（小さいほど前）→ カテゴリ順 → 前方一致優先。
function compareSlashCommands(
  a: CommandInfo,
  b: CommandInfo,
  query: string,
  categoryOrder: CommandDisplayCategoryOrder,
): number {
  const priority = (a.completionPriority ?? 0) - (b.completionPriority ?? 0);
  if (priority !== 0) return priority;
  const order = compareCommandsByCategory(a, b, categoryOrder);
  if (order !== 0) return order;
  return query ? comparePrefixFirst(a.name, b.name, query) : 0;
}

// 【補足】そのコマンドが（選択後に）サブコマンド選択メニューを持つか。持つなら autoSubmit しない。
function hasSubcommandPicker(
  command: CommandInfo,
  language: WebShellLanguage,
): boolean {
  const tree = commandTree(language);
  return (
    command.name === 'skills' ||
    Boolean(command.subcommands?.length) ||
    Boolean(tree[command.name])
  );
}

// 【補足】カテゴリ → 見出しの翻訳キー。COMPLETION_ITEM_LIMIT はメニューに出す最大件数。
const COMMAND_SECTION_KEYS: Record<CommandDisplayCategory, string> = {
  custom: 'slash.category.custom',
  skill: 'slash.category.skill',
  system: 'slash.category.system',
};
const COMPLETION_ITEM_LIMIT = 50;

// 【補足】CodeMirror の補完メニュー用の見出し要素を DOM で作る（slashCompletionSource 用）。
function renderCommandSectionHeader(section: CompletionSection): HTMLElement {
  const header = document.createElement('completion-section');
  header.className = 'cm-command-section-header';
  header.setAttribute('aria-label', section.name);
  return header;
}

function getCommandSection(
  command: CommandInfo,
  translate: Translate,
  categoryOrder: CommandDisplayCategoryOrder,
): CompletionSection {
  const category = getCommandDisplayCategory(command);
  return {
    name: translate(COMMAND_SECTION_KEYS[category]),
    rank: getCategoryRank(category, categoryOrder),
    header: renderCommandSectionHeader,
  };
}

// 【補足】先頭の `/` を付け忘れた入力（例: `mod`）に対して、前方一致するコマンドがあれば `/model ` を返す。
// 空白を含む・既に `/` `@` `!` `?` で始まる入力は対象外。Tab キー補完で使う（hooks/useComposerCore.ts）。
export function getMissingSlashPrefixCompletion(
  text: string,
  commands: CommandInfo[],
): string | null {
  if (!text || text.includes(' ') || /^[/@!?]/.test(text)) return null;

  const lp = text.toLowerCase();
  const match = commands.find((c) => c.name.toLowerCase().startsWith(lp));
  if (!match) return null;

  return `/${match.name} `;
}

// 【補足】`/stats ` のように「コマンド名＋空白」だけの入力で Tab を押したとき、暗黙サブコマンドの
// 先頭候補を補う（例: `/stats model `）。明示的なサブコマンドを持つコマンドやスキルは対象外（null）。
export function getImplicitTabCompletion(
  text: string,
  commands: CommandInfo[],
  language: WebShellLanguage,
): string | null {
  const match = text.match(new RegExp(`^/${COMMAND_NAME_PATTERN}\\s+$`));
  if (!match) return null;

  const cmdName = match[1];
  const cmd = commands.find((c) => c.name === cmdName);
  if (cmd?.source === 'skill') return null;
  const tree = commandTree(language);
  if (cmd?.subcommands?.length || tree[cmdName] || cmdName === 'skills') {
    return null;
  }

  const implicitTree = implicitCommandTree(language);
  const nodes = implicitTree[cmdName];
  if (!nodes || nodes.length === 0) return null;

  return `/${cmdName} ${nodes[0].name} `;
}

// 【補足】入力中のスラッシュコマンドに対して、次に入力すべき引数のヒント文字列を返す（無ければ null）。
// 判定の流れ:
// 1. スキル由来のコマンド: 引数ヒントのテンプレートと入力済み語を照合し、残りの部分だけを返す。
// 2. サブコマンドが入力済み: ツリーをたどり、選ばれたサブコマンドの argumentHint を返す。
// 3. コマンド名だけ: コマンド自身の argumentHint。無ければ暗黙ツリーから `[a|b|c]` 形式を作る。
export function getSlashCommandArgumentHint(
  text: string,
  commands: CommandInfo[],
  language: WebShellLanguage,
  skillNames?: ReadonlySet<string>,
): string | null {
  const match = text.match(
    new RegExp(`^/${COMMAND_NAME_PATTERN}(?:\\s+(.*?))?\\s*$`),
  );
  if (!match) return null;

  const cmdName = match[1];
  const cmd = commands.find((c) => c.name === cmdName);
  if (!cmd) return null;

  const subcommandPath = match[2]?.trim();
  // Session skill membership is authoritative: extension skills arrive with
  // the shared 'plugin-command' label (and synthesized entries with no
  // source at all), so only availableSkills tells them apart from ordinary
  // plugin commands.
  // 日本語: セッションのスキル一覧が正（authoritative）。拡張機能のスキルは共通の 'plugin-command'
  // ラベルで届き（合成されたエントリは source 自体が無い）、通常のプラグインコマンドと区別できるのは
  // availableSkills（ここでは skillNames）だけだから。
  const isSkillBacked =
    skillNames?.has(cmdName.toLowerCase()) === true ||
    (cmd.source !== undefined && SKILL_BACKED_SOURCES.has(cmd.source));
  if (isSkillBacked) {
    const hint = cmd.argumentHint?.trim();
    if (!hint) return null;
    return subcommandPath
      ? getRemainingSkillArgumentHint(hint, subcommandPath)
      : hint;
  }
  if (subcommandPath) {
    const parts = subcommandPath.split(/\s+/);
    if (cmdName === 'skills' && parts.length === 1) {
      return (
        commands.find((command) => command.name === parts[0])?.argumentHint ??
        null
      );
    }

    let nodes = resolveSubcommands(
      cmdName,
      [],
      [],
      language,
      cmd.subcommands,
      cmd.argumentHint,
    );
    let selected: SubcommandNode | undefined;
    for (const part of parts) {
      selected = nodes?.find((node) => node.name === part);
      if (!selected) return null;
      nodes = selected.children ?? null;
    }
    return selected?.argumentHint?.trim() || null;
  }

  const argumentHint = cmd.argumentHint?.trim();
  if (argumentHint) return argumentHint;

  const tree = commandTree(language);
  if (cmd.subcommands?.length || tree[cmdName] || cmdName === 'skills') {
    return null;
  }

  const implicitTree = implicitCommandTree(language);
  const nodes = implicitTree[cmdName];
  if (!nodes || nodes.length === 0) return null;

  return `[${nodes.map((node) => node.name).join('|')}]`;
}

// 【補足】スキルの引数ヒントを分解したトークン（判別可能なユニオン型。kind で種類を見分ける）:
// - placeholder: `<name>` や `[name]`。中に空白があれば自由記述（freeText）とみなす。
// - flag: `[--force]` や `[--mode|-m <value>]` のようなフラグ。値が必要なら valueHint を持つ。
// - literal: 固定の語。`status|stop` のように `|` で代替語を持てる。
type SkillHintToken =
  | { kind: 'placeholder'; text: string; freeText: boolean }
  | { kind: 'flag'; text: string; flags: string[]; valueHint: string | null }
  | { kind: 'literal'; text: string; alternatives: string[] };

// Source labels whose commands always take the free-form argument hint
// path: 'skill-dir-command' (project/user skills and custom markdown
// commands alike), 'bundled-skill', and the 'skill' label synthesized by
// the pre-session workspace bootstrap. Extension skills share
// 'plugin-command' with ordinary plugin commands and are recognized via
// skillNames instead.
//
// 日本語
// これらの source ラベルのコマンドは、常に自由形式の引数ヒントの処理経路を通る: 'skill-dir-command'
// （プロジェクト／ユーザーのスキルと、カスタム Markdown コマンドの両方）、'bundled-skill'、そして
// セッション開始前のワークスペース初期化で合成される 'skill' ラベル。拡張機能のスキルは通常の
// プラグインコマンドと 'plugin-command' を共有しているので、代わりに skillNames で識別する。
const SKILL_BACKED_SOURCES = new Set([
  'skill',
  'skill-dir-command',
  'bundled-skill',
]);

// 【補足】`<...>` や `[...]` の括弧の中は無視しつつ、トップレベルの区切り文字（isSeparator）で分割する。
// 例: `foo [--a <x y>] | bar` を `|` で分ける → ['foo [--a <x y>] ', ' bar']（括弧内の空白は分割しない）。
function splitHintParts(
  text: string,
  isSeparator: (ch: string) => boolean,
): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of text) {
    if (ch === '<' || ch === '[') depth++;
    else if (ch === '>' || ch === ']') depth = Math.max(0, depth - 1);
    if (depth === 0 && isSeparator(ch)) {
      if (current) parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  if (current) parts.push(current);
  return parts;
}

// 【補足】1 つのトークン文字列を SkillHintToken に変換する（括弧の種類と `--` の有無で判定）。
function parseSkillHintToken(text: string): SkillHintToken {
  if (text.startsWith('<') && text.endsWith('>')) {
    return {
      kind: 'placeholder',
      text,
      freeText: /\s/.test(text.slice(1, -1)),
    };
  }
  if (text.startsWith('[') && text.endsWith(']')) {
    const inner = text.slice(1, -1).trim();
    if (inner.startsWith('--')) {
      const spaceIdx = inner.search(/\s/);
      const flagPart = spaceIdx === -1 ? inner : inner.slice(0, spaceIdx);
      return {
        kind: 'flag',
        text,
        flags: flagPart.split('|'),
        valueHint: spaceIdx === -1 ? null : inner.slice(spaceIdx).trim(),
      };
    }
    return { kind: 'placeholder', text, freeText: /\s/.test(inner) };
  }
  return { kind: 'literal', text, alternatives: text.split('|') };
}

// 【補足】ヒントのトークン列（1 つの分岐）と、ユーザーが入力済みの語（typed）を照合する。
// 戻り値: まだ入力されていない残りのヒント（remaining）と、固定語・フラグの一致数（literals）。
// 照合できない入力があれば null。手順:
// 1. `--` で始まる語はフラグとして未使用のフラグトークンに対応付ける。値が必要なら次の語を値として消費する
//    （次の語が無ければ「値待ち」として記録）。
// 2. フラグの途中入力（前方一致）が最後の語なら入力中とみなして終了、それ以外は照合失敗。
// 3. それ以外の語は、未使用の非フラグトークンに順に対応付ける。literal なら代替語に含まれる必要がある。
// 4. 自由記述プレースホルダーは、次のフラグまでの語をまとめて吸収する。
// 5. 残り = 値待ちのフラグの valueHint（先頭）＋未消費トークン。
function matchSkillHintBranch(
  tokens: SkillHintToken[],
  typed: string[],
): { remaining: string[]; literals: number } | null {
  const consumed = new Array<boolean>(tokens.length).fill(false);
  const pendingValue = new Array<boolean>(tokens.length).fill(false);
  let literals = 0;
  let ti = 0;
  while (ti < typed.length) {
    const word = typed[ti];
    if (word.startsWith('--')) {
      const idx = tokens.findIndex(
        (t, i) => !consumed[i] && t.kind === 'flag' && t.flags.includes(word),
      );
      if (idx !== -1) {
        consumed[idx] = true;
        literals++;
        ti++;
        const token = tokens[idx];
        if (token.kind === 'flag' && token.valueHint) {
          if (ti < typed.length && !typed[ti].startsWith('--')) ti++;
          else pendingValue[idx] = true;
        }
        continue;
      }
      const prefixIdx = tokens.findIndex(
        (t, i) =>
          !consumed[i] &&
          t.kind === 'flag' &&
          t.flags.some((flag) => flag.startsWith(word)),
      );
      // Only a trailing prefix is still being typed; a prefix followed by
      // more words is a completed, unmatchable argument.
      // 日本語: まだ入力中なのは末尾の前方一致だけ。前方一致の後にさらに語が続くなら、
      // それは入力完了済みで照合できない引数である。
      if (prefixIdx !== -1 && ti === typed.length - 1) break;
      return null;
    }
    const idx = tokens.findIndex((t, i) => !consumed[i] && t.kind !== 'flag');
    if (idx === -1) return null;
    const token = tokens[idx];
    if (token.kind === 'literal') {
      if (!token.alternatives.includes(word)) return null;
      literals++;
    }
    consumed[idx] = true;
    ti++;
    if (token.kind === 'placeholder' && token.freeText) {
      // Free text absorbs prose, but a flag typed after it goes back through
      // the normal flag path instead of being advertised as still missing.
      // 日本語: 自由記述は文章を吸収するが、その後に入力されたフラグは通常のフラグ処理に戻し、
      // 「まだ未入力」として表示されないようにする。
      while (ti < typed.length && !typed[ti].startsWith('--')) ti++;
    }
  }
  // The value a just-typed flag still needs comes first: it is what the
  // matcher consumes next, regardless of its position in the template.
  // 日本語: 直前に入力したフラグがまだ必要としている値を先頭に置く。テンプレート上の位置に関係なく、
  // 照合処理が次に消費するのはそれだから。
  const pending: string[] = [];
  const rest: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (pendingValue[i] && token.kind === 'flag' && token.valueHint) {
      pending.push(token.valueHint);
    } else if (!consumed[i]) {
      rest.push(token.text);
    }
  }
  return { remaining: [...pending, ...rest], literals };
}

// 【補足】スキルの引数ヒント全体と入力済みの引数文字列から、残りのヒントを求める。
// 例: ヒント `<pr> [--force]`、入力 `123` → `[--force]`。
function getRemainingSkillArgumentHint(
  argumentHint: string,
  argsText: string,
): string | null {
  const typed = argsText.split(/\s+/).filter(Boolean);
  // Hints may describe alternative modes separated by top-level '|' (e.g.
  // autofix-pr's "... | status [<pr>] | stop [<pr>]"). Prefer the branch with
  // the most literal matches so a mode word like "status" is not swallowed by
  // an earlier branch's optional placeholder.
  // 日本語: ヒントはトップレベルの '|' で区切られた代替モードを記述していることがある（例: autofix-pr の
  // "... | status [<pr>] | stop [<pr>]"）。固定語の一致数が最も多い分岐を優先し、"status" のような
  // モード名が前の分岐の任意プレースホルダーに飲み込まれないようにする。
  let best: { remaining: string[]; literals: number } | null = null;
  for (const branch of splitHintParts(argumentHint, (ch) => ch === '|')) {
    const tokens = splitHintParts(branch.trim(), (ch) => /\s/.test(ch))
      .map(parseSkillHintToken)
      // Empty groups — including whitespace-only ones like '[ ]' — are
      // malformed metadata and must not survive as renderable leftovers.
      // 日本語: 空のグループ（'[ ]' のような空白だけのものを含む）は不正なメタデータなので、
      // 表示用の残りヒントとして残してはならない。
      .filter(
        (token) =>
          !(
            token.kind === 'placeholder' &&
            token.text.slice(1, -1).trim() === ''
          ),
      );
    const result = matchSkillHintBranch(tokens, typed);
    if (result && (!best || result.literals > best.literals)) best = result;
  }
  if (!best || !best.remaining.length) return null;
  return best.remaining.join(' ');
}

// 【補足】入力欄は複数行になり得るため、カーソルのある「行」の範囲を求める。
// lineStart/lineEnd は文書内オフセット、textBefore は行頭〜カーソルまでの文字列。cursor は範囲内に丸める。
function getLineBounds(text: string, cursor: number) {
  const safeCursor = Math.max(0, Math.min(cursor, text.length));
  const lineStart = text.lastIndexOf('\n', Math.max(0, safeCursor - 1)) + 1;
  const nextNewline = text.indexOf('\n', safeCursor);
  const lineEnd = nextNewline === -1 ? text.length : nextNewline;
  return {
    lineStart,
    lineEnd,
    lineText: text.slice(lineStart, lineEnd),
    textBefore: text.slice(lineStart, safeCursor),
    cursor: safeCursor,
  };
}

// The visible slash menu (React SlashCommandPanel) drives its top-level command
// list through getSlashCommandCompletionResult. For a non-empty query we rank
// with fzf — the same fuzzy engine the TUI uses — so abbreviated input like
// "mdl" surfaces "model" and "arf" surfaces "agent-reproduce-feature". Building
// the index is keyed on the commands array identity, so it happens once per
// command set rather than on every keystroke. (slashCompletionSource, the
// CodeMirror source below, is not wired into the live editor and still does
// substring filtering.)
//
// 日本語
// 表示中のスラッシュメニュー（React の SlashCommandPanel）は、トップレベルのコマンド一覧を
// getSlashCommandCompletionResult で作る。クエリが空でなければ fzf（TUI と同じあいまい検索エンジン）で
// 順位付けするので、"mdl" で "model"、"arf" で "agent-reproduce-feature" のような省略入力でも見つかる。
// インデックスの構築は commands 配列の同一性（参照）をキーにしているので、キー入力のたびではなく
// コマンドセットごとに 1 回で済む。（下にある CodeMirror 用の slashCompletionSource はライブのエディタには
// 接続されておらず、今も部分文字列でのフィルタリングを行う。）
// 【補足】WeakMap はキー（配列）が他から参照されなくなれば GC で自動的にエントリも消えるので、
// コマンド一覧が更新されても古いインデックスがメモリに残り続けない。
const commandFzfCache = new WeakMap<
  readonly CommandInfo[],
  { fzf: Fzf<readonly string[]>; byName: Map<string, CommandInfo> }
>();

function getCommandFzf(commands: CommandInfo[]) {
  let entry = commandFzfCache.get(commands);
  if (!entry) {
    const names: string[] = [];
    const byName = new Map<string, CommandInfo>();
    for (const command of commands) {
      if (byName.has(command.name)) continue;
      names.push(command.name);
      byName.set(command.name, command);
    }
    entry = {
      fzf: new Fzf(names, { fuzzy: 'v2', casing: 'case-insensitive' }),
      byName,
    };
    commandFzfCache.set(commands, entry);
  }
  return entry;
}

// 【補足】fzf であいまい検索し、関連度の高い順にコマンドを返す。fzf が例外を投げた場合は
// 部分一致フィルターに縮退する（補完が完全に使えなくなるのを防ぐ）。
function fuzzyRankCommands(
  commands: CommandInfo[],
  query: string,
): CommandInfo[] {
  try {
    const { fzf, byName } = getCommandFzf(commands);
    const matches: CommandInfo[] = [];
    for (const result of fzf.find(query)) {
      const command = byName.get(result.item);
      if (command) matches.push(command);
    }
    return matches;
  } catch (error) {
    console.warn(
      '[web-shell] slash fuzzy search failed, falling back to substring match:',
      error,
    );
    const lp = query.toLowerCase();
    return commands.filter((command) =>
      command.name.toLowerCase().includes(lp),
    );
  }
}

// 【補足】スラッシュメニューの補完結果を作るメイン関数。処理の流れ:
// 1. カーソル行を取り出し、argumentCompleter（例: `/send` 用）があれば最優先で使う。
//    undefined なら担当外として次へ、null ならメニュー無し、結果なら行内オフセットを文書オフセットに直して返す。
// 2. `/コマンド 引数...` の形ならサブコマンド補完。サブコマンドを持たないコマンドやスキルは null。
//    暗黙ツリーしか無いコマンドは、文字を打ち始めるまで候補を出さない。
// 3. `/xxx`（空白なし）ならトップレベルのコマンド補完。空なら全件をカテゴリ順に見出し付きで、
//    文字があれば fzf で関連度順に並べる。
// includeEmpty が true のときは候補 0 件でも結果を返す（メニューに「該当なし」を出すため【推測】）。
export function getSlashCommandCompletionResult(
  text: string,
  cursor: number,
  commands: CommandInfo[],
  skills: SkillInfo[] = [],
  language: WebShellLanguage = 'en',
  translate: Translate = (key) => key,
  categoryOrder: CommandDisplayCategoryOrder = DEFAULT_COMMAND_CATEGORY_ORDER,
  includeEmpty = false,
  argumentCompleter?: SlashArgumentCompleter,
): SlashCommandCompletionResult | null {
  const {
    lineStart,
    lineEnd,
    lineText,
    textBefore,
    cursor: safeCursor,
  } = getLineBounds(text, cursor);

  const custom = argumentCompleter?.(textBefore);
  if (custom !== undefined) {
    return custom
      ? {
          ...custom,
          from: lineStart + custom.from,
          to: lineStart + custom.to,
        }
      : null;
  }

  const subMatch = textBefore.match(
    new RegExp(`^/${COMMAND_NAME_PATTERN}\\s+(.*)$`),
  );
  if (subMatch) {
    const [, cmdName, rest] = subMatch;
    const cmd = commands.find((c) => c.name === cmdName);
    if (cmd?.source === 'skill') return null;
    const tree = commandTree(language);
    const implicitTree = implicitCommandTree(language);
    const hasTree = !!tree[cmdName] || cmdName === 'skills';
    const hasImplicitTree = !!implicitTree[cmdName];
    if (!cmd?.subcommands?.length && !hasTree && !hasImplicitTree) {
      return null;
    }

    const tokens = rest.split(/\s+/);
    const currentTyping = tokens.pop() || '';
    const completedParts = tokens;

    if (
      !cmd?.subcommands?.length &&
      !hasTree &&
      hasImplicitTree &&
      !currentTyping
    ) {
      return null;
    }

    const isSkillList = cmdName === 'skills' && completedParts.length === 0;
    const nodes = resolveSubcommands(
      cmdName,
      completedParts,
      skills,
      language,
      cmd?.subcommands,
      cmd?.argumentHint,
    );
    if (!nodes && !(includeEmpty && isSkillList)) return null;

    const lp = currentTyping.toLowerCase();
    const prefix = `/${cmdName} ${
      completedParts.length > 0 ? completedParts.join(' ') + ' ' : ''
    }`;
    const filteredNodes = (nodes ?? [])
      .filter((n) => !currentTyping || n.name.toLowerCase().includes(lp))
      .sort((a, b) =>
        currentTyping ? comparePrefixFirst(a.name, b.name, lp) : 0,
      );
    const items = filteredNodes
      .slice(0, COMPLETION_ITEM_LIMIT)
      .map((node): SlashCommandCompletionItem => {
        const command = `${prefix}${node.name}`;
        return {
          id: command,
          label: node.name,
          detail: node.description || undefined,
          ...(node.argumentHint ? { argumentHint: node.argumentHint } : {}),
          apply: `${command} `,
          ...(isSkillList ? { type: 'skill' as const } : {}),
          ...(!node.children?.length && !node.argumentHint
            ? { autoSubmit: true }
            : {}),
        };
      });

    if (items.length === 0 && !(includeEmpty && isSkillList)) return null;
    return {
      kind: 'subcommand',
      from: lineStart,
      to: safeCursor,
      query: currentTyping,
      items,
    };
  }

  const match = lineText.match(/^\/([^\s/]*)$/);
  if (!match) return null;

  const prefix = match[1];
  // Empty query: browse the full list grouped and ordered by category.
  // Non-empty query: fuzzy-rank by relevance (best match first), matching the
  // TUI, so partial or abbreviated input surfaces the command the user means.
  // 日本語: クエリが空なら、カテゴリでまとめて並べた全件を一覧表示する。空でなければ TUI と同様に
  // 関連度（最良一致が先頭）で並べ、部分的・省略的な入力でもユーザーが意図したコマンドが出るようにする。
  const isBrowsing = prefix.length === 0;
  const filteredCommands = isBrowsing
    ? [...commands].sort((a, b) =>
        compareSlashCommands(a, b, '', categoryOrder),
      )
    : fuzzyRankCommands(commands, prefix);

  const items = filteredCommands
    .slice(0, COMPLETION_ITEM_LIMIT)
    .map((command): SlashCommandCompletionItem => {
      const apply = `/${command.name} `;
      const category = getCommandDisplayCategory(command);
      const showCommandInfo = category === 'custom' || category === 'skill';
      return {
        id: command.name,
        label: command.completionLabel || `/${command.name}`,
        detail: command.description || undefined,
        ...(!command.autoSubmit && command.argumentHint
          ? { argumentHint: command.argumentHint }
          : {}),
        apply,
        category,
        // Section headers only make sense while browsing the category-ordered
        // list; a relevance-ranked result set interleaves categories, so headers
        // would appear before nearly every row. Drop them during search.
        // 日本語: セクション見出しは、カテゴリ順に並べた一覧を眺めるときにしか意味が無い。関連度順の
        // 結果ではカテゴリが入り混じり、ほぼ全行の前に見出しが出てしまうので、検索中は付けない。
        ...(isBrowsing
          ? {
              section:
                command.completionSection ||
                translate(COMMAND_SECTION_KEYS[category]),
            }
          : {}),
        ...(showCommandInfo && command.description
          ? { type: 'command-info' as const }
          : {}),
        ...(command.autoSubmit && !hasSubcommandPicker(command, language)
          ? { autoSubmit: true }
          : {}),
      };
    });

  if (items.length === 0 && !includeEmpty) return null;
  return {
    kind: 'command',
    from: lineStart,
    to: lineEnd,
    query: prefix,
    items,
  };
}

// 【補足】CodeMirror の補完ソース（CompletionContext を受けて CompletionResult を返す関数）を作る。
// getSlashCommandCompletionResult とほぼ同じ判定だが、上のコメントのとおり現在ライブのエディタには
// 接続されておらず、トップレベルは部分一致フィルターのまま。引数は最新値を得るためのゲッター関数で渡す。
export function slashCompletionSource(
  getCommands: () => CommandInfo[],
  getSkills: () => SkillInfo[] = () => [],
  getLanguage: () => WebShellLanguage = () => 'en',
  translate: Translate = (key) => key,
  getCategoryOrder: () => CommandDisplayCategoryOrder | undefined = () =>
    DEFAULT_COMMAND_CATEGORY_ORDER,
) {
  return (context: CompletionContext): CompletionResult | null => {
    const line = context.state.doc.lineAt(context.pos);
    const textBefore = line.text.slice(0, context.pos - line.from);

    // Sub-command completion: "/command arg1 arg2..."
    // 日本語: サブコマンドの補完（"/command arg1 arg2..." の形）。
    const subMatch = textBefore.match(
      new RegExp(`^/${COMMAND_NAME_PATTERN}\\s+(.*)$`),
    );
    if (subMatch) {
      const [, cmdName, rest] = subMatch;
      const commands = getCommands();
      const cmd = commands.find((c) => c.name === cmdName);
      if (cmd?.source === 'skill') return null;
      const language = getLanguage();
      const tree = commandTree(language);
      const implicitTree = implicitCommandTree(language);
      const hasTree = !!tree[cmdName] || cmdName === 'skills';
      const hasImplicitTree = !!implicitTree[cmdName];
      if (!cmd?.subcommands?.length && !hasTree && !hasImplicitTree)
        return null;

      // Split rest into completed parts and current typing
      // 日本語: 残りを「入力済みの部分」と「入力中の語」に分ける。
      const tokens = rest.split(/\s+/);
      const currentTyping = tokens.pop() || '';
      const completedParts = tokens;

      // Implicit sub-commands: only show when user starts typing (not on space alone)
      // 日本語: 暗黙のサブコマンドは、ユーザーが文字を打ち始めたときだけ表示する（空白だけでは出さない）。
      if (
        !cmd?.subcommands?.length &&
        !hasTree &&
        hasImplicitTree &&
        !currentTyping
      ) {
        return null;
      }

      const nodes = resolveSubcommands(
        cmdName,
        completedParts,
        getSkills(),
        language,
        cmd?.subcommands,
        cmd?.argumentHint,
      );
      if (!nodes) return null;

      const lp = currentTyping.toLowerCase();
      const prefix = `/${cmdName} ${completedParts.length > 0 ? completedParts.join(' ') + ' ' : ''}`;
      const filteredNodes = nodes
        .filter((n) => !currentTyping || n.name.toLowerCase().includes(lp))
        .sort((a, b) =>
          currentTyping ? comparePrefixFirst(a.name, b.name, lp) : 0,
        );
      const isSkillList = cmdName === 'skills' && completedParts.length === 0;
      const maxNameLength = isSkillList
        ? Math.max(...filteredNodes.map((n) => n.name.length), 0)
        : 0;
      const options = filteredNodes.map((n): Completion => {
        const command = `${prefix}${n.name}`;
        const padLength = Math.max(maxNameLength - n.name.length, 0);
        return {
          label: n.name,
          ...(isSkillList
            ? {
                displayLabel: `${n.name}${'\u00a0'.repeat(padLength)}`,
                type: 'skill',
              }
            : {}),
          detail: n.description || undefined,
          ...(n.argumentHint ? { argumentHint: n.argumentHint } : {}),
          apply: `${command} `,
          ...(n.children?.length || n.argumentHint ? {} : { autoSubmit: true }),
        };
      });

      if (options.length === 0) return null;

      return {
        from: line.from,
        options,
        filter: false,
      };
    }

    // Top-level command completion: "/" or "/ex".
    // Use the whole line so moving the cursor before or inside the command
    // still offers the same completions and replaces the full command token.
    // 日本語: トップレベルのコマンド補完（"/" や "/ex"）。行全体を使うので、カーソルをコマンドの前や途中に
    // 動かしても同じ候補が出て、コマンドのトークン全体が置き換えられる。
    const match = line.text.match(/^\/([^\s/]*)$/);
    if (!match) return null;

    const prefix = match[1];
    const commands = getCommands();
    const categoryOrder = getCategoryOrder() ?? DEFAULT_COMMAND_CATEGORY_ORDER;
    const lp = prefix.toLowerCase();
    const filteredCommands = commands
      .filter((c) => {
        if (!prefix) return true;
        return c.name.toLowerCase().includes(lp);
      })
      .sort((a, b) => compareSlashCommands(a, b, lp, categoryOrder));
    const options = filteredCommands.map((c): Completion => {
      const command = `/${c.name}`;
      const category = getCommandDisplayCategory(c);
      const showCommandInfo = category === 'custom' || category === 'skill';
      return {
        label: command,
        detail: c.description || undefined,
        ...(showCommandInfo && c.description ? { type: 'command-info' } : {}),
        apply: `${command} `,
        section: getCommandSection(c, translate, categoryOrder),
      };
    });

    if (options.length === 0) return null;

    return {
      from: line.from,
      to: line.to,
      options,
      filter: false,
    };
  };
}
