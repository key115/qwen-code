/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Aggregates built-in, plugin-contributed, and file-based output
 * styles into a single merged set.
 *
 * Precedence (lowest → highest):
 *   public built-in + visible product styles → plugin → user settings dir
 *   → project settings dir → hidden built-in + hidden product styles.
 *
 * This matches how `SkillManager` merges plugin-provided skills
 * before user/workspace skills
 * (`packages/core/src/skills/skillManager.ts:127-155`). Plugin
 * agents in `AgentRegistry` use the opposite order (user → project →
 * plugin). We pick the skills order here because user- and
 * project-level styles are closer to the user and should be the last
 * word on a name collision.
 *
 * 日本語
 * 組み込み・プラグイン提供・ファイルベースの出力スタイルを 1 つの集合にマージする。
 *
 * 優先順位（低 → 高）:
 *   公開の組み込み＋表示される製品スタイル → プラグイン → ユーザー設定ディレクトリ
 *   → プロジェクト設定ディレクトリ → 隠し組み込み＋隠し製品スタイル。
 *
 * これは `SkillManager` が、プラグイン提供のスキルをユーザー/ワークスペースのスキルより先に
 * マージするのと同じ順序（`packages/core/src/skills/skillManager.ts:127-155`）。`AgentRegistry` の
 * プラグインエージェントは逆の順序（ユーザー → プロジェクト → プラグイン）を使う。ここでスキルの順序を
 * 採用したのは、ユーザー・プロジェクトレベルのスタイルの方がユーザーに近く、名前が衝突したときに
 * 最終決定権を持つべきだから。
 *
 * 【補足】このファイルの役割: 上記の優先順位に従って出力スタイルを名前で引けるようにし、
 * outputStyleManager.ts から呼ばれる。マージは「後から書いた方が勝つ」オブジェクト代入で実現している。
 * ユーザー → プロジェクトの順序は、Config が渡す resourceOutputStyles 配列の並び順に依存する【推測】。
 */

import { BUILTIN_OUTPUT_STYLES, DEFAULT_OUTPUT_STYLE_NAME } from './builtin.js';
import { loadOutputStylesFromPath } from './loader.js';
import type { OutputStyleConfig } from './types.js';
import type { LoadedPlugin } from '../../plugins/types.js';
import { runLogger } from '../../utils/runLogger.js';

export { DEFAULT_OUTPUT_STYLE_NAME } from './builtin.js';

/** Options passed to the output-style resolvers. （出力スタイル解決関数に渡すオプション） */
export interface GetOutputStylesOptions {
  /** Loaded plugins whose output-style directories should be scanned. （出力スタイルのディレクトリを走査すべき、読み込み済みプラグイン） */
  readonly plugins?: readonly LoadedPlugin[];
  /** File-backed candidates from the Config-owned scoped resources. （Config が所有するスコープ付きリソース由来の、ファイルベースの候補（ユーザー・プロジェクト）） */
  readonly resourceOutputStyles?: readonly OutputStyleConfig[];
  /** Product-contributed styles from builtin plugins. （組み込みプラグインから製品が提供するスタイル） */
  readonly productOutputStyles?: readonly OutputStyleConfig[];
}

// 【補足】組み込み以外（外部）のスタイル定義を、優先度の低い順に配列で返す:
// 有効なプラグインのスタイル → resourceOutputStyles（ユーザー/プロジェクト）。
async function loadExternalOutputStyleDefinitions(
  options?: GetOutputStylesOptions,
): Promise<OutputStyleConfig[]> {
  const definitions: OutputStyleConfig[] = [];

  // Plugin-provided styles — loaded from plugin output-styles directories
  // and/or single-file `.md` paths declared in plugin manifests.
  // 日本語
  // プラグイン提供のスタイル。プラグインの output-styles ディレクトリや、マニフェストで宣言された
  // 単一の `.md` ファイルから読み込む。
  if (options?.plugins) {
    for (const plugin of options.plugins) {
      if (plugin.enabled === false) continue;
      const stylePaths: string[] = [];
      if (plugin.outputStylesPath) stylePaths.push(plugin.outputStylesPath);
      if (plugin.outputStylesPaths)
        stylePaths.push(...plugin.outputStylesPaths);

      for (const entry of stylePaths) {
        try {
          definitions.push(
            ...(await loadOutputStylesFromPath(entry, 'plugin', plugin.name)),
          );
        } catch {
          // Silently skip inaccessible output-style paths
          // アクセスできない出力スタイルのパスは黙ってスキップする
        }
      }
    }
  }

  definitions.push(...(options?.resourceOutputStyles ?? []));
  return definitions;
}

/**
 * Returns every known output style keyed by name. `default` maps to
 * `null` — i.e. no extra system-prompt content is emitted.
 *
 * Style precedence (lowest → highest): public built-in + visible product
 * style → plugin → user → project → hidden built-in + hidden product style.
 * Hidden styles are reserved for host integrations and cannot be replaced by
 * external sources.
 *
 * 日本語
 * 既知のすべての出力スタイルを名前をキーにして返す。`default` は `null` に対応し、
 * 追加のシステムプロンプト内容は出力しない。
 *
 * スタイルの優先順位（低 → 高）: 公開の組み込み＋表示される製品スタイル → プラグイン → ユーザー
 * → プロジェクト → 隠し組み込み＋隠し製品スタイル。
 * 隠しスタイルはホスト連携のために予約されており、外部のソースから置き換えることはできない。
 * 【補足】isUserVisible === false のものが「隠し（hidden）」スタイル。最後に上書きすることで
 * 外部の同名スタイルに乗っ取られないようにしている。
 */
export async function getAllOutputStyles(
  options?: GetOutputStylesOptions,
): Promise<Record<string, OutputStyleConfig | null>> {
  const definitions = await loadExternalOutputStyleDefinitions(options);
  const productStyles = options?.productOutputStyles ?? [];

  const merged: Record<string, OutputStyleConfig | null> = {
    ...BUILTIN_OUTPUT_STYLES,
  };

  // 产品可见样式与公开内置样式同属 built-in 层，允许被外部同名样式覆盖。
  // 表示される製品スタイルは公開の組み込みスタイルと同じ built-in 層に属し、外部の同名スタイルで上書きできる。
  for (const style of productStyles) {
    if (style.isUserVisible !== false) merged[style.name] = style;
  }
  for (const definition of definitions) {
    merged[definition.name] = definition;
  }

  // 内置与产品的隐藏样式是宿主协议的一部分，不能被用户、项目或插件同名覆盖。
  // 組み込みと製品の隠しスタイルはホストとの取り決め（プロトコル）の一部で、ユーザー・プロジェクト・プラグインの同名スタイルでは上書きできない。
  for (const [name, style] of Object.entries(BUILTIN_OUTPUT_STYLES)) {
    if (style?.isUserVisible === false) merged[name] = style;
  }
  for (const style of productStyles) {
    if (style.isUserVisible === false) merged[style.name] = style;
  }

  return merged;
}

/**
 * Returns every user-visible output-style definition before name-based
 * precedence is applied. Unlike `getAvailableOutputStyles`, this preserves
 * shadowed definitions so callers can explain collisions without changing
 * the name-only `outputStyle` setting contract.
 *
 * The synthetic `default` option is omitted because it has no
 * `OutputStyleConfig`; callers that present it should add it separately.
 *
 * 日本語
 * 名前による優先順位を適用する前の、ユーザーに表示可能なすべての出力スタイル定義を返す。
 * `getAvailableOutputStyles` と違い、同名で隠された（shadowed）定義も残すので、呼び出し側は
 * 名前だけを保存する `outputStyle` 設定の取り決めを変えずに、衝突を説明できる。
 *
 * 合成的な `default` の選択肢は `OutputStyleConfig` を持たないので含めない。表示する呼び出し側が
 * 別途追加すること。
 * 【補足】隠し組み込みと同名の外部スタイルも除外する（どうせ選んでも隠しスタイルに負けるため）。
 */
export async function getAvailableOutputStyleDefinitions(
  options?: GetOutputStylesOptions,
): Promise<OutputStyleConfig[]> {
  const productStyles = options?.productOutputStyles ?? [];
  const hiddenBuiltinNames = new Set([
    ...Object.entries(BUILTIN_OUTPUT_STYLES)
      .filter(([, style]) => style?.isUserVisible === false)
      .map(([name]) => name),
    ...productStyles
      .filter((style) => style.isUserVisible === false)
      .map((style) => style.name),
  ]);
  const builtinDefinitions = [
    ...Object.values(BUILTIN_OUTPUT_STYLES),
    ...productStyles,
  ].filter(
    (style): style is OutputStyleConfig =>
      style !== null && style.isUserVisible !== false,
  );
  const externalDefinitions = await loadExternalOutputStyleDefinitions(options);

  return [...builtinDefinitions, ...externalDefinitions].filter(
    (style) =>
      style.isUserVisible !== false && !hiddenBuiltinNames.has(style.name),
  );
}

/**
 * Returns only styles that may be advertised to users or SDK clients.
 * Hidden built-ins remain available to exact-name resolution for hosts.
 *
 * 日本語
 * ユーザーや SDK クライアントに提示してよいスタイルだけを返す。
 * 隠し組み込みスタイルも、ホストが正確な名前で指定すれば解決できる（一覧に出ないだけ）。
 */
export async function getAvailableOutputStyles(
  options?: GetOutputStylesOptions,
): Promise<Record<string, OutputStyleConfig | null>> {
  const all = await getAllOutputStyles(options);
  return Object.fromEntries(
    Object.entries(all).filter(([, style]) => style?.isUserVisible !== false),
  );
}

/**
 * Resolves the effective style, checking for plugin styles that
 * have `forceForPlugin: true`. A forced plugin style takes priority
 * over the user-configured `name`.
 *
 * When multiple plugins declare forced styles, the first one encountered
 * wins and a warning is logged.
 *
 * 日本語
 * 有効なスタイルを解決する。その際 `forceForPlugin: true` を持つプラグインのスタイルを確認し、
 * 強制スタイルがあればユーザーが設定した `name` より優先する。
 *
 * 複数のプラグインが強制スタイルを宣言している場合は最初に見つかったものが勝ち、警告ログを出す。
 * 【補足】戻り値 null は「追加プロンプトなし（default）」。未知の名前も null になり、
 * outputStyleManager.ts がフォールバックのログを出す。
 */
export async function resolveOutputStyleWithForce(
  name: string | undefined,
  options?: GetOutputStylesOptions,
): Promise<OutputStyleConfig | null> {
  const all = await getAllOutputStyles(options);

  const forcedStyles = Object.values(all).filter(
    (s): s is OutputStyleConfig =>
      s !== null && s.source === 'plugin' && s.forceForPlugin === true,
  );

  if (forcedStyles.length > 0) {
    if (forcedStyles.length > 1) {
      runLogger.log(
        `[output-style] Multiple plugins have forced output styles: ${forcedStyles.map((s) => s.name).join(', ')}. Using: ${forcedStyles[0].name}`,
      );
    }
    return forcedStyles[0];
  }

  if (!name || name === DEFAULT_OUTPUT_STYLE_NAME) return null;
  return all[name] ?? null;
}
