/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 拡張機能（extension）ごとの「ユーザー設定」を 1 つの JSON ファイル
// （`<extensionsDir>/extension-preferences.json`）に永続化するストア ExtensionPreferencesStore を提供する。
// 保存する内容は (1) お気に入り（favorites）、(2) インストール時に選んだスコープ（user / project）、
// (3) 拡張機能内で個別に無効化された MCP サーバー一覧、の 3 種類。
// 有効/無効状態そのもの（enablement）は別ファイル `extension-enablement.json` で管理されており、
// こちらはそれと直交する（独立した）情報だけを持つ。
// 主な利用元: packages/core/src/extension/extensionManager.ts のコンストラクタで生成され、
// ExtensionManager の isFavorite()/toggleFavorite()/setExtensionScope()/setMcpServerDisabled() などから委譲される。
// 破損 JSON の退避は ./corruptFile.ts の quarantineCorruptFile()、書き込みは atomicWriteFileSync() を使う。

import * as fs from 'node:fs';
import * as path from 'node:path';
import { atomicWriteFileSync } from '../utils/atomicFileWrite.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { quarantineCorruptFile } from './corruptFile.js';

const debugLogger = createDebugLogger('EXT_PREFERENCES');

/**
 * Install/visibility scope intent recorded for an extension. The Installed
 * view uses it to group extensions the way the user installed them:
 * - `user`    -> Global (User Scope), available everywhere.
 * - `project` -> Project (Workspace), enabled for the current workspace only.
 *
 * Enable/disable state itself still lives in `extension-enablement.json`; this
 * value only records *where the user chose to install* an extension so the UI
 * can render the right grouping.
 *
 * 日本語
 * 拡張機能について記録される「インストール/表示スコープの意図」。Installed ビューは
 * これを使って、ユーザーがインストールしたときの形で拡張機能をグループ分けする:
 * - `user`    -> グローバル（ユーザースコープ）。どこでも利用可能。
 * - `project` -> プロジェクト（ワークスペース）。現在のワークスペースでのみ有効。
 *
 * 有効/無効の状態そのものは引き続き `extension-enablement.json` にある。この値は
 * 「ユーザーがどこにインストールすることを選んだか」だけを記録し、UI が正しい
 * グループ分けで描画できるようにする。
 * 【補足】文字列リテラルのユニオン型（union type）。Java の enum に近いが、実体はただの文字列で、
 * コンパイル時のみ 'user' | 'project' 以外の代入を禁止する。
 */
export type ExtensionScope = 'user' | 'project';

// 【補足】型ガード（type guard）。戻り値型 `value is ExtensionScope` により、true を返した分岐内では
// TypeScript が value を ExtensionScope 型として扱う。JSON から読んだ未検証の値を絞り込むのに使う。
function isExtensionScope(value: unknown): value is ExtensionScope {
  return value === 'user' || value === 'project';
}

// 【補足】extension-preferences.json の中身をそのまま表す型。read() が検証済みの値で組み立てて返す。
export interface ExtensionPreferences {
  /** Names of extensions/MCP servers the user has favorited. （ユーザーがお気に入りにした拡張機能/MCP サーバーの名前） */
  favorites: string[];
  /** Per-extension scope intent, keyed by extension name. （拡張機能名をキーとした、拡張機能ごとのスコープ意図） */
  scopes: Record<string, ExtensionScope>;
  /**
   * MCP servers the user disabled individually inside an extension, keyed by
   * extension name. Namespaced per extension (instead of the global
   * `mcp.excluded` list) so a disable can never affect a same-named server
   * from another source, and uninstalling the extension cleans it up.
   *
   * 日本語
   * ユーザーが拡張機能の中で個別に無効化した MCP サーバー。拡張機能名がキー。
   * （グローバルな `mcp.excluded` リストではなく）拡張機能ごとに名前空間を分けているので、
   * 無効化が別の提供元にある同名サーバーへ影響することはなく、拡張機能をアンインストールすれば
   * 一緒に片付く。
   */
  disabledMcpServers: Record<string, string[]>;
}

/** Always returns fresh containers so callers can safely mutate the result. （常に新しい配列/オブジェクトを返すので、呼び出し側は結果を安全に変更できる） */
function emptyPreferences(): ExtensionPreferences {
  return { favorites: [], scopes: {}, disabledMcpServers: {} };
}

/**
 * Persists user preferences for extensions (favorites, scope intent) that are
 * orthogonal to the enable/disable enablement config. Backed by a single JSON
 * file so it is cheap to read/write and easy to reason about.
 *
 * 日本語
 * 有効/無効の enablement 設定とは直交する、拡張機能のユーザー設定（お気に入り、スコープ意図）を
 * 永続化する。単一の JSON ファイルに保存するので、読み書きが安価で挙動も把握しやすい。
 * 【補足】すべて同期 I/O（fs.*Sync）で実装されている。ファイルが小さく、呼び出し元
 * （ExtensionManager の各メソッド）も同期 API なので async にしていない。
 */
export class ExtensionPreferencesStore {
  // Parsed-file cache keyed by mtime. `read()` sits on hot paths now
  // (Config.isMcpServerDisabled is consulted per server during discovery and
  // resource reads), so avoid re-reading/re-parsing when the file hasn't
  // changed; the mtime check keeps cross-process writes visible.
  //
  // 日本語
  // 更新時刻（mtime）をキーにした、パース済みファイルのキャッシュ。`read()` は今やホットパス上にある
  // （Config.isMcpServerDisabled が MCP サーバー検出やリソース読み込みの際にサーバーごとに参照される）ので、
  // ファイルが変わっていなければ再読み込み・再パースを避ける。mtime の比較により、
  // 別プロセスによる書き込みも見えるようにしている。
  private cache: { prefs: ExtensionPreferences; mtimeMs: number } | null = null;

  // 【補足】コンストラクタ引数に `private readonly` を付けると、同名のフィールド宣言と代入が自動で行われる
  // （TypeScript のパラメータプロパティ。Java ならフィールド宣言 + this.filePath = filePath に相当）。
  constructor(private readonly filePath: string) {}

  // 【補足】ファイルを読み、型を検証しながら ExtensionPreferences を組み立てて返す。処理の流れ:
  //  1. statSync で mtime を取得し、キャッシュと一致すればキャッシュのクローンを返す。
  //  2. 一致しなければ読み込んで JSON.parse。パース失敗なら破損とみなし退避（quarantine）して空設定を返す。
  //  3. scopes / disabledMcpServers / favorites を 1 項目ずつ検証し、不正な値は捨てる（手編集などへの防御）。
  //  4. 結果をキャッシュに保存して返す。
  // ファイルが無い（ENOENT）場合や一時的な読み込みエラーの場合は空設定を返す（例外は投げない）。
  read(): ExtensionPreferences {
    try {
      const { mtimeMs } = fs.statSync(this.filePath);
      if (this.cache?.mtimeMs === mtimeMs) {
        // Clone so callers can mutate the result without corrupting the cache.
        // 呼び出し側が結果を変更してもキャッシュが壊れないよう、複製して返す。
        // 【補足】structuredClone は Node.js 17+ の組み込みディープコピー関数。
        return structuredClone(this.cache.prefs);
      }
      const content = fs.readFileSync(this.filePath, 'utf-8');
      let parsed: Partial<ExtensionPreferences>;
      try {
        parsed = JSON.parse(content) as Partial<ExtensionPreferences>;
      } catch (parseError) {
        // Only a genuine parse failure means the content is corrupt — move it
        // aside so the next write can't clobber recoverable favorites/scopes.
        // Transient read errors (EACCES/EMFILE/EISDIR/…) fall through to the
        // outer catch, which must NOT quarantine an otherwise-valid file.
        //
        // 日本語
        // 内容が壊れていると判断するのは、本当にパースに失敗したときだけ。そのときはファイルを脇へ退避し、
        // 次の書き込みが復旧可能なお気に入り/スコープを上書きしてしまわないようにする。
        // 一時的な読み込みエラー（EACCES/EMFILE/EISDIR など）は外側の catch に落ちる。そちらでは
        // 本来は正しいファイルを退避してはならない。
        debugLogger.error('Corrupt extension preferences:', parseError);
        quarantineCorruptFile(this.filePath);
        return emptyPreferences();
      }
      // 【補足】ここから下は JSON の各項目を検証して正規化する。`Partial<T>` は T の全プロパティを
      // 省略可能にした型で、ファイルに一部の項目が欠けていても型上は許容される。
      const rawScopes =
        parsed.scopes && typeof parsed.scopes === 'object' ? parsed.scopes : {};
      const scopes: Record<string, ExtensionScope> = {};
      for (const [name, value] of Object.entries(rawScopes)) {
        if (isExtensionScope(value)) scopes[name] = value;
      }
      const rawDisabled =
        parsed.disabledMcpServers &&
        typeof parsed.disabledMcpServers === 'object'
          ? parsed.disabledMcpServers
          : {};
      const disabledMcpServers: Record<string, string[]> = {};
      for (const [name, value] of Object.entries(rawDisabled)) {
        if (Array.isArray(value)) {
          const servers = value.filter(
            (v): v is string => typeof v === 'string',
          );
          if (servers.length) disabledMcpServers[name] = servers;
        }
      }
      const prefs: ExtensionPreferences = {
        favorites: Array.isArray(parsed.favorites) ? parsed.favorites : [],
        scopes,
        disabledMcpServers,
      };
      this.cache = { prefs: structuredClone(prefs), mtimeMs };
      return prefs;
    } catch (error) {
      if (
        error instanceof Error &&
        'code' in error &&
        (error as NodeJS.ErrnoException).code === 'ENOENT'
      ) {
        // 【補足】ファイル未作成（初回起動など）は正常系。空の設定を返す。
        return emptyPreferences();
      }
      // A transient read error (permission/too-many-files/…) — the file may be
      // perfectly valid, so do NOT quarantine it here; only parse failures
      // above do that. Return the default for this read.
      //
      // `debugLogger.error` is gated behind QWEN_DEBUG_LOG_FILE (unset for
      // almost all users), so without an stderr line the user's
      // favorites/scopes would appear to vanish with no trail. Mirror the
      // `quarantineCorruptFile` pattern and surface it on stderr too.
      //
      // 日本語
      // 一時的な読み込みエラー（権限不足、ファイルを開きすぎ など）。ファイル自体は完全に正しい可能性が
      // あるので、ここでは退避しない（退避するのは上のパース失敗時だけ）。今回の読み込みはデフォルト値を返す。
      //
      // `debugLogger.error` は QWEN_DEBUG_LOG_FILE が設定されたときだけ出力される（ほとんどのユーザーは未設定）。
      // 標準エラー出力（stderr）に 1 行出さないと、ユーザーのお気に入り/スコープが何の痕跡もなく
      // 消えたように見えてしまう。`quarantineCorruptFile` と同じやり方で stderr にも出す。
      process.stderr.write(
        `[warn] Could not read extension preferences at ${this.filePath}: ${
          error instanceof Error ? error.message : String(error)
        }. Using defaults for this session.\n`,
      );
      debugLogger.error('Error reading extension preferences:', error);
      return emptyPreferences();
    }
  }

  // 【補足】設定全体を書き出す。親ディレクトリを作成してから atomicWriteFileSync（一時ファイルに書いて
  // rename する方式）で書き込むため、途中で落ちても中途半端な JSON が残りにくい。
  // 各変更メソッドは「read() → 変更 → write()」の read-modify-write で動く。
  private write(prefs: ExtensionPreferences): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    atomicWriteFileSync(this.filePath, JSON.stringify(prefs, null, 2));
    // Drop the cache; the next read re-stats and re-parses the new file.
    // キャッシュを破棄する。次の read で stat し直し、新しいファイルを再パースする。
    this.cache = null;
  }

  isFavorite(name: string): boolean {
    return this.read().favorites.includes(name);
  }

  getFavorites(): string[] {
    return this.read().favorites;
  }

  /**
   * Toggles the favorite state for an item and returns the new state.
   *
   * 日本語
   * 項目のお気に入り状態を反転し、反転後の状態（true = お気に入り）を返す。
   */
  toggleFavorite(name: string): boolean {
    const prefs = this.read();
    const index = prefs.favorites.indexOf(name);
    let nowFavorite: boolean;
    if (index >= 0) {
      prefs.favorites.splice(index, 1);
      nowFavorite = false;
    } else {
      prefs.favorites.push(name);
      nowFavorite = true;
    }
    this.write(prefs);
    return nowFavorite;
  }

  getScope(name: string): ExtensionScope | undefined {
    return this.read().scopes[name];
  }

  getScopes(): Record<string, ExtensionScope> {
    return this.read().scopes;
  }

  setScope(name: string, scope: ExtensionScope): void {
    const prefs = this.read();
    prefs.scopes[name] = scope;
    this.write(prefs);
  }

  /** MCP servers individually disabled inside the given extension. （指定した拡張機能の中で個別に無効化された MCP サーバー） */
  getDisabledMcpServers(extensionName: string): string[] {
    return this.read().disabledMcpServers[extensionName] ?? [];
  }

  // 【補足】拡張機能 extensionName 内の MCP サーバー serverName の無効化フラグを設定/解除する。
  // 状態が変わらない場合は早期 return して書き込みを省く。無効化リストが空になったら
  // 拡張機能のキーごと削除して JSON を小さく保つ。
  setMcpServerDisabled(
    extensionName: string,
    serverName: string,
    disabled: boolean,
  ): void {
    const prefs = this.read();
    const current = prefs.disabledMcpServers[extensionName] ?? [];
    if (disabled) {
      if (current.includes(serverName)) return;
      prefs.disabledMcpServers[extensionName] = [...current, serverName];
    } else {
      if (!current.includes(serverName)) return;
      const next = current.filter((n) => n !== serverName);
      if (next.length) {
        prefs.disabledMcpServers[extensionName] = next;
      } else {
        delete prefs.disabledMcpServers[extensionName];
      }
    }
    this.write(prefs);
  }

  /** Removes all preference state for an extension (used on uninstall). （拡張機能のユーザー設定をすべて削除する。アンインストール時に使用） */
  // 【補足】extensionManager.ts のアンインストール処理から preferencesStore.clear(identity.name) として呼ばれる。
  // 何も変わらなければ書き込みをしない。
  clear(name: string): void {
    const prefs = this.read();
    const favIndex = prefs.favorites.indexOf(name);
    let changed = false;
    if (favIndex >= 0) {
      prefs.favorites.splice(favIndex, 1);
      changed = true;
    }
    if (prefs.scopes[name]) {
      delete prefs.scopes[name];
      changed = true;
    }
    if (prefs.disabledMcpServers[name]) {
      delete prefs.disabledMcpServers[name];
      changed = true;
    }
    if (changed) {
      this.write(prefs);
    }
  }
}
