/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 利用可能なテーマ（組み込みテーマ + ユーザー定義のカスタムテーマ）を管理し、
// 現在有効なテーマ（activeTheme）を保持するシングルトン themeManager を提供する。
// - 起動時: llm.tsx が loadCustomThemes()（settings の ui.customThemes）→ setActiveTheme()（設定のテーマ名）
//   を呼び、テーマが 'auto' なら resolveAutoThemeAsync() で OSC 11 を含む非同期判定を行う。
// - /theme コマンド: ui/hooks/useThemeCommand.ts や ui/opentui/dialog-data.ts から切り替えられる。
// - UI 描画側は getActiveTheme() / getSemanticColors() で現在の配色を取得する（ui/semantic-colors.ts 等）。
// テーマ名の代わりに JSON ファイルのパスを指定することもでき、その場合 loadThemeFromFile() で読み込む。
import { AyuDark } from './ayu.js';
import { AyuLight } from './ayu-light.js';
import { AtomOneDark } from './atom-one-dark.js';
import { Dracula } from './dracula.js';
import { GitHubDark } from './github-dark.js';
import { GitHubLight } from './github-light.js';
import { GoogleCode } from './googlecode.js';
import { DefaultLight } from './default-light.js';
import { DefaultDark } from './default.js';
import { ShadesOfPurple } from './shades-of-purple.js';
import { XCode } from './xcode.js';
import { QwenLight } from './qwen-light.js';
import { QwenDark } from './qwen-dark.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import type { Theme, ThemeType, CustomTheme } from './theme.js';
import { createCustomTheme, validateCustomTheme } from './theme.js';
import type { SemanticColors } from './semantic-tokens.js';
import { ANSI } from './ansi.js';
import { ANSILight } from './ansi-light.js';
import { NoColorTheme } from './no-color.js';
import process from 'node:process';
import { createDebugLogger } from '@qwen-code/qwen-code-core';
import {
  type DetectedTheme,
  detectTerminalTheme,
  detectTerminalThemeAsync,
} from './detect-terminal-theme.js';

const debugLogger = createDebugLogger('THEME_MANAGER');

export interface ThemeDisplay {
  name: string;
  type: ThemeType;
  isCustom?: boolean;
}

// 【補足】テーマが未指定・無効なときに使う既定テーマ（Qwen Dark）と、自動判定を表す特別なテーマ名。
export const DEFAULT_THEME: Theme = QwenDark;
export const AUTO_THEME_NAME = 'auto';

// 【補足】child が parent ディレクトリ配下（parent 自身を含む）にあるかを判定する。
// path.relative() の結果が '..' で始まる、または絶対パス（Windows で別ドライブの場合など）なら配下ではない。
// テーマファイルをホームディレクトリ内からだけ読み込むためのセキュリティチェック（loadThemeFromFile）で使う。
function isPathWithinDirectory(parent: string, child: string): boolean {
  const relativePath = path.relative(parent, child);
  return (
    relativePath === '' ||
    (!relativePath.startsWith(`..${path.sep}`) &&
      relativePath !== '..' &&
      !path.isAbsolute(relativePath))
  );
}

// 【補足】テーマ管理クラス。export されず、末尾のシングルトン themeManager だけが公開される。
// customThemes のキーは、settings 由来なら設定上のテーマ名、ファイル由来なら正規化した絶対パス。
class ThemeManager {
  private readonly availableThemes: Theme[];
  private activeTheme: Theme;
  private customThemes: Map<string, Theme> = new Map();

  constructor() {
    this.availableThemes = [
      AyuDark,
      AyuLight,
      AtomOneDark,
      Dracula,
      DefaultLight,
      DefaultDark,
      GitHubDark,
      GitHubLight,
      GoogleCode,
      QwenLight,
      QwenDark,
      ShadesOfPurple,
      XCode,
      ANSI,
      ANSILight,
    ];
    this.activeTheme = DEFAULT_THEME;
  }

  /**
   * Loads custom themes from settings.
   *
   * 日本語
   * 設定（settings）からカスタムテーマを読み込む。
   * 【補足】処理の流れ:
   *   1. 既存のカスタムテーマをすべて破棄する（設定の再読み込みに対応するため）。
   *   2. 各テーマ設定を validateCustomTheme() で検証し、無効なものは警告ログを出して読み飛ばす。
   *   3. 既定テーマの色（DEFAULT_THEME.colors）を下敷きにして、未指定の色を補う。
   *      スプレッド構文 `...` は後に書いたものが優先されるので、ユーザー指定の値が既定値を上書きする。
   *   4. createCustomTheme() で Theme インスタンスを作り、設定上のキー名で登録する。
   * @param customThemesSettings Custom themes from settings.（設定に書かれたカスタムテーマ。キーはテーマ名）
   */
  loadCustomThemes(customThemesSettings?: Record<string, CustomTheme>): void {
    this.customThemes.clear();

    if (!customThemesSettings) {
      return;
    }

    for (const [name, customThemeConfig] of Object.entries(
      customThemesSettings,
    )) {
      const validation = validateCustomTheme(customThemeConfig);
      if (validation.isValid) {
        if (validation.warning) {
          debugLogger.warn(`Theme "${name}": ${validation.warning}`);
        }
        const themeWithDefaults: CustomTheme = {
          ...DEFAULT_THEME.colors,
          ...customThemeConfig,
          name: customThemeConfig.name || name,
          type: 'custom',
        };

        try {
          const theme = createCustomTheme(themeWithDefaults);
          this.customThemes.set(name, theme);
        } catch (error) {
          debugLogger.warn(`Failed to load custom theme "${name}":`, error);
        }
      } else {
        debugLogger.warn(`Invalid custom theme "${name}": ${validation.error}`);
      }
    }
    // If the current active theme is a custom theme, keep it if still valid
    // 現在有効なテーマがカスタムテーマで、再読み込み後も存在するなら、新しく作ったインスタンスに差し替えて維持する。
    if (
      this.activeTheme &&
      this.activeTheme.type === 'custom' &&
      this.customThemes.has(this.activeTheme.name)
    ) {
      this.activeTheme = this.customThemes.get(this.activeTheme.name)!;
    }
  }

  /**
   * Sets the active theme.
   * @param themeName The name of the theme to set as active.
   *   If themeName is 'auto', detects the terminal theme and selects
   *   Qwen Dark or Qwen Light accordingly.
   * @returns True if the theme was successfully set, false otherwise.
   *
   * 日本語
   * 有効なテーマを設定する。
   * themeName が 'auto' の場合はターミナルのテーマを判定し、それに応じて Qwen Dark か Qwen Light を選ぶ。
   * テーマを設定できれば true、できなければ false を返す。
   * 【補足】themeName が undefined の場合は findThemeByName() が DEFAULT_THEME を返すので true になる。
   * テーマ名だけでなく JSON ファイルのパスも受け付ける（findThemeByName() 参照）。
   */
  setActiveTheme(themeName: string | undefined): boolean {
    if (themeName === AUTO_THEME_NAME) {
      this.activeTheme = this.resolveAutoTheme();
      debugLogger.info(`Auto-detected theme: ${this.activeTheme.name}`);
      return true;
    }
    const theme = this.findThemeByName(themeName);
    if (!theme) {
      return false;
    }
    this.activeTheme = theme;
    return true;
  }

  /**
   * Cached auto-detection result. Populated by the async probe at startup
   * (which includes OSC 11) and reused by subsequent sync resolutions so
   * reselecting Auto in the /theme dialog never contradicts what was shown
   * when the app first rendered.
   *
   * 日本語
   * 自動判定結果のキャッシュ。起動時の非同期判定（OSC 11 を含む）で設定され、以降の同期的な判定で再利用される。
   * これにより、/theme ダイアログで Auto を選び直したときに、アプリの初回描画時の表示と矛盾しないようにする。
   */
  private cachedAutoDetection: 'dark' | 'light' | undefined;

  /**
   * Memoised synchronous detection of the terminal's background brightness,
   * used when no async OSC 11 result is available (e.g. an explicitly
   * configured theme, for which the startup probe never runs). Detected at
   * most once per process.
   *
   * 日本語
   * ターミナル背景の明暗を同期的に判定した結果のメモ化（memoize）。非同期の OSC 11 の結果がない場合
   * （例: テーマが明示的に設定されていて、起動時の判定処理が実行されない場合）に使う。
   * 判定はプロセスごとに最大 1 回だけ行う。
   */
  private terminalBackground: DetectedTheme | undefined;

  /**
   * Detects the terminal's dark/light preference (synchronous) and returns
   * the corresponding Qwen theme.
   * Used by the theme dialog for instant preview. Prefers the cached
   * async-detected value when available so we stay consistent with the
   * OSC 11 probe performed at startup.
   *
   * 日本語
   * ターミナルの dark/light の傾向を（同期的に）判定し、対応する Qwen テーマを返す。
   * テーマダイアログでの即時プレビューに使う。起動時に行った OSC 11 判定と整合させるため、
   * キャッシュ済みの非同期判定結果があればそちらを優先する。
   */
  private resolveAutoTheme(): Theme {
    const detected = this.cachedAutoDetection ?? detectTerminalTheme();
    return detected === 'light' ? QwenLight : QwenDark;
  }

  /**
   * Asynchronous auto-detection that includes an OSC 11 probe.
   * Intended for startup where a short async delay (~200 ms) is acceptable.
   * The resolved value is cached so later sync resolutions (e.g. the /theme
   * dialog reselecting Auto) stay in sync with what the probe detected.
   *
   * 日本語
   * OSC 11 による問い合わせを含む非同期の自動判定。短い非同期の待ち時間（約 200ms）が許容される起動時向け。
   * 判定結果はキャッシュされ、後の同期的な判定（例: /theme ダイアログで Auto を選び直す）が
   * 問い合わせ結果と一致し続けるようにする。
   * 【補足】llm.tsx の起動処理から呼ばれる。
   */
  async resolveAutoThemeAsync(): Promise<void> {
    const detected = await detectTerminalThemeAsync();
    this.cachedAutoDetection = detected;
    this.activeTheme = detected === 'light' ? QwenLight : QwenDark;
    debugLogger.info(`Auto-detected theme (async): ${this.activeTheme.name}`);
  }

  /**
   * Returns the terminal's detected background brightness ('dark' | 'light').
   *
   * Prefers the accurate async OSC 11 result captured at startup (for 'auto'
   * themes); otherwise falls back to a memoised synchronous heuristic
   * (COLORFGBG → macOS appearance → default dark). Lets UI code decide whether
   * the active theme's background matches the terminal without re-probing.
   *
   * 日本語
   * 判定したターミナル背景の明暗（'dark' | 'light'）を返す。
   *
   * 起動時に取得した正確な非同期 OSC 11 の結果（'auto' テーマの場合）を優先し、なければメモ化した
   * 同期的な推定（COLORFGBG → macOS の外観 → 既定の dark）にフォールバックする。
   * UI のコードが、再度問い合わせることなく、有効なテーマの背景がターミナルと合っているかを判断できるようにする。
   * 【補足】`??=` は「左辺が null/undefined のときだけ右辺を評価して代入する」演算子（遅延初期化）。
   * 呼び出し元の例: ui/utils/theme-background.ts。
   */
  getTerminalBackgroundType(): DetectedTheme {
    if (this.cachedAutoDetection) {
      return this.cachedAutoDetection;
    }
    this.terminalBackground ??= detectTerminalTheme();
    return this.terminalBackground;
  }

  /**
   * Gets the currently active theme.
   *
   * 日本語
   * 現在有効なテーマを取得する。
   * 【補足】環境変数 NO_COLOR が設定されていれば、設定に関係なく色なしテーマ（NoColorTheme）を返す
   * （NO_COLOR は色出力を無効にする慣習的な環境変数）。
   * activeTheme が組み込みにもカスタムにも見つからない（設定の再読み込みで消えた等）場合は既定テーマに戻す。
   * @returns The active theme.（有効なテーマ）
   */
  getActiveTheme(): Theme {
    if (process.env['NO_COLOR']) {
      return NoColorTheme;
    }

    if (this.activeTheme) {
      const isBuiltIn = this.availableThemes.some(
        (t) => t.name === this.activeTheme.name,
      );
      const isCustom = [...this.customThemes.values()].includes(
        this.activeTheme,
      );

      if (isBuiltIn || isCustom) {
        return this.activeTheme;
      }
    }

    // Fallback to default if no active theme or if it's no longer valid.
    //
    // 日本語
    // 有効なテーマが選ばれていない場合や、選んだテーマが無効になった場合は既定のテーマを使う。
    this.activeTheme = DEFAULT_THEME;
    return this.activeTheme;
  }

  /**
   * Gets the semantic colors for the active theme.
   *
   * 日本語
   * 有効なテーマのセマンティックカラー（用途別の色。semantic-tokens.ts 参照）を取得する。
   * @returns The semantic colors.（セマンティックカラー）
   */
  getSemanticColors(): SemanticColors {
    return this.getActiveTheme().semanticColors;
  }

  /**
   * Gets a list of custom theme names.
   *
   * 日本語
   * カスタムテーマ名の一覧を取得する。
   * @returns Array of custom theme names.（カスタムテーマ名の配列）
   */
  getCustomThemeNames(): string[] {
    return Array.from(this.customThemes.keys());
  }

  /**
   * Checks if a theme name is a custom theme.
   *
   * 日本語
   * テーマ名がカスタムテーマかどうかを判定する。
   * @param themeName The theme name to check.（判定するテーマ名）
   * @returns True if the theme is custom.（カスタムテーマなら true）
   */
  isCustomTheme(themeName: string): boolean {
    return this.customThemes.has(themeName);
  }

  /**
   * Returns a list of available theme names.
   *
   * 日本語
   * 利用できるテーマ名の一覧を返す。
   */
  getAvailableThemes(): ThemeDisplay[] {
    const builtInThemes = this.availableThemes.map((theme) => ({
      name: theme.name,
      type: theme.type,
      isCustom: false,
    }));

    const customThemes = Array.from(this.customThemes.values()).map(
      (theme) => ({
        name: theme.name,
        type: theme.type,
        isCustom: true,
      }),
    );

    // Separate Qwen themes
    // Qwen テーマを分けておく（一覧の先頭に表示するため）。
    const qwenThemes = builtInThemes.filter(
      (theme) => theme.name === QwenLight.name || theme.name === QwenDark.name,
    );
    const otherBuiltInThemes = builtInThemes.filter(
      (theme) => theme.name !== QwenLight.name && theme.name !== QwenDark.name,
    );

    // Sort other themes by type and then name
    // それ以外のテーマを種類（dark → light → ansi → custom）、次に名前の順で並べ替える。
    const sortedOtherThemes = [...otherBuiltInThemes, ...customThemes].sort(
      (a, b) => {
        const typeOrder = (type: ThemeType): number => {
          switch (type) {
            case 'dark':
              return 1;
            case 'light':
              return 2;
            case 'ansi':
              return 3;
            case 'custom':
              return 4; // Custom themes at the end（カスタムテーマを末尾に並べる。）
            default:
              return 5;
          }
        };

        const typeComparison = typeOrder(a.type) - typeOrder(b.type);
        if (typeComparison !== 0) {
          return typeComparison;
        }
        return a.name.localeCompare(b.name);
      },
    );

    // Combine Qwen themes first, then sorted others
    // Qwen テーマを先頭に置き、その後に並べ替えたテーマを続ける。
    return [...qwenThemes, ...sortedOtherThemes];
  }

  /**
   * Gets a theme by name.
   *
   * 日本語
   * 名前でテーマを取得する。
   * @param themeName The name of the theme to get.（取得するテーマの名前）
   * @returns The theme if found, undefined otherwise.（見つかればそのテーマ、なければ undefined）
   */
  getTheme(themeName: string): Theme | undefined {
    return this.findThemeByName(themeName);
  }

  // 【補足】テーマ名がファイルパスを表しているかの簡易判定（.json で終わる、. で始まる、絶対パス）。
  private isPath(themeName: string): boolean {
    return (
      themeName.endsWith('.json') ||
      themeName.startsWith('.') ||
      path.isAbsolute(themeName)
    );
  }

  // 【補足】JSON ファイルからカスタムテーマを読み込む。手順は以下の番号付きコメントのとおり。
  // セキュリティ上、シンボリックリンクを解決した後の実体パスがホームディレクトリ内にある場合だけ読み込む。
  private loadThemeFromFile(themePath: string): Theme | undefined {
    try {
      // realpathSync resolves the path and throws if it doesn't exist.
      //
      // 日本語
      // realpathSync はパスを解決し、実在しなければ例外を送出する。
      const canonicalPath = fs.realpathSync(path.resolve(themePath));

      // 1. Check cache using the canonical path.
      //
      // 日本語
      // 1. 正規化したパスでキャッシュを調べる。
      if (this.customThemes.has(canonicalPath)) {
        return this.customThemes.get(canonicalPath);
      }

      // 2. Perform security check.
      // 2. セキュリティチェックを行う（ホームディレクトリ外のファイルは信頼できないため読み込まない）。
      const homeDir = path.resolve(os.homedir());
      if (!isPathWithinDirectory(homeDir, canonicalPath)) {
        debugLogger.warn(
          `Theme file at "${themePath}" is outside your home directory. ` +
            `Only load themes from trusted sources.`,
        );
        return undefined;
      }

      // 3. Read, parse, and validate the theme file.
      //
      // 日本語
      // 3. テーマファイルを読み込み、解析して内容を検証する。
      const themeContent = fs.readFileSync(canonicalPath, 'utf-8');
      const customThemeConfig = JSON.parse(themeContent) as CustomTheme;

      const validation = validateCustomTheme(customThemeConfig);
      if (!validation.isValid) {
        debugLogger.warn(
          `Invalid custom theme from file "${themePath}": ${validation.error}`,
        );
        return undefined;
      }

      if (validation.warning) {
        debugLogger.warn(`Theme from "${themePath}": ${validation.warning}`);
      }

      // 4. Create and cache the theme.
      //
      // 日本語
      // 4. テーマを作成してキャッシュに保存する。
      const themeWithDefaults: CustomTheme = {
        ...DEFAULT_THEME.colors,
        ...customThemeConfig,
        name: customThemeConfig.name || canonicalPath,
        type: 'custom',
      };

      const theme = createCustomTheme(themeWithDefaults);
      this.customThemes.set(canonicalPath, theme); // Cache by canonical path（正規化したパスをキーにキャッシュする）
      return theme;
    } catch (error) {
      // Any error in the process (file not found, bad JSON, etc.) is caught here.
      // We can return undefined silently for file-not-found, and warn for others.
      //
      // 日本語
      // 処理中のあらゆるエラー（ファイルが見つからない、JSON が不正など）はここで捕捉する。
      // ファイルが見つからない場合は何も出さずに undefined を返し、それ以外は警告する。
      // 【補足】'code' in error は型ガード。Node.js のファイル系エラーは code プロパティ（'ENOENT' 等）を持つ。
      if (
        !(error instanceof Error && 'code' in error && error.code === 'ENOENT')
      ) {
        debugLogger.warn(
          `Could not load theme from file "${themePath}":`,
          error,
        );
      }
      return undefined;
    }
  }

  // 【補足】テーマ名（またはファイルパス）からテーマを探す。探索順序:
  //   1. 未指定なら既定テーマ  2. 組み込みテーマ  3. パスならファイルから読み込み  4. settings 由来のカスタムテーマ
  // 呼び出し元: setActiveTheme()、ui/hooks/useThemeCommand.ts、core/theme.ts など。
  findThemeByName(themeName: string | undefined): Theme | undefined {
    if (!themeName) {
      return DEFAULT_THEME;
    }

    // First check built-in themes
    // まず組み込みテーマを調べる。
    const builtInTheme = this.availableThemes.find(
      (theme) => theme.name === themeName,
    );
    if (builtInTheme) {
      return builtInTheme;
    }

    // Then check custom themes that have been loaded from settings, or file paths
    // 次に、設定から読み込んだカスタムテーマ、またはファイルパスを調べる。
    if (this.isPath(themeName)) {
      return this.loadThemeFromFile(themeName);
    }

    if (this.customThemes.has(themeName)) {
      return this.customThemes.get(themeName);
    }

    // If it's not a built-in, not in cache, and not a valid file path,
    // it's not a valid theme.
    //
    // 日本語
    // 組み込みでもなく、キャッシュにもなく、有効なファイルパスでもなければ、有効なテーマではない。
    return undefined;
  }
}

// Export an instance of the ThemeManager
//
// 日本語
// ThemeManager のインスタンスをエクスポートする。
export const themeManager = new ThemeManager();
