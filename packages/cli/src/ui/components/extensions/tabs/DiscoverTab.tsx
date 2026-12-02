/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 拡張機能管理ダイアログの「Discover」タブ。登録済みマーケットプレイス（ソース）から
// インストール可能なプラグインを一覧表示し、検索・複数選択・詳細表示・インストールを行う。
// - 一覧取得: ExtensionManager.discoverPlugins()（packages/core/src/extension/extensionManager.ts）。結果はセッション中キャッシュされ、
//   Ctrl+R で refresh: true を付けて再取得する。
// - インストール: parseInstallSource() でインストール元を解析 → ExtensionManager.installExtension() →
//   setExtensionScope() でスコープ設定を記録する。
// - 画面は 'list'（一覧）/ 'detail'（詳細）/ 'scope-select'（一括インストール時のスコープ選択）の 3 状態。
//   一覧以外ではダイアログのタブ切替をロック（onLockChange(true)）する。
// - 呼び出し元: ExtensionsManagerDialog.tsx（activeTab が DISCOVER のとき描画）。
import { useState, useEffect, useCallback, useMemo } from 'react';
import { Box, Text } from 'ink';
import open from 'open';
import { theme } from '../../../semantic-colors.js';
import { useKeypress } from '../../../hooks/useKeypress.js';
import { useTerminalSize } from '../../../hooks/useTerminalSize.js';
import { RadioButtonSelect } from '../../shared/RadioButtonSelect.js';
import { t } from '../../../../i18n/index.js';
import {
  type Config,
  type DiscoveredPlugin,
  type ExtensionScope,
  parseInstallSource,
  redactUrlCredentials,
  createDebugLogger,
  isExtensionCommittedWithWarningsError,
} from '@qwen-code/qwen-code-core';
import { getErrorMessage } from '../../../../utils/errors.js';
import type { StatusMessage } from '../ExtensionsManagerDialog.js';

const debugLogger = createDebugLogger('DISCOVER_TAB');

// 【補足】タブ内の画面状態。文字列リテラルのユニオン型で、Java の enum の代わりに使われている。
type DiscoverView = 'list' | 'detail' | 'scope-select';

// 【補足】props はすべて ExtensionsManagerDialog.tsx から渡される。
// isActive: キー入力を受け付けるか / onLockChange: タブ切替のロック通知 / onStatus: ステータス行の更新 /
// onInstalled: インストール完了通知（ダイアログの reloadSignal を増やし Installed タブを再読み込みさせる）/
// reloadSignal: 値が変わったら一覧を再取得するためのカウンター。
interface DiscoverTabProps {
  config: Config;
  isActive: boolean;
  onLockChange: (locked: boolean) => void;
  onStatus: (status: StatusMessage | null) => void;
  onInstalled: () => void;
  /** When set, only plugins from this marketplace are shown. （設定されている場合、このマーケットプレイスのプラグインだけを表示する） */
  marketplaceFilter?: string;
  reloadSignal: number;
}

/** Formats a raw install count like 787100 -> "787.1K". （787100 のような生のインストール数を "787.1K" の形に整形する） */
// 【補足】数値でない/有限でない場合は null を返して表示を省く。`.replace(/\.0$/, '')` で "2.0K" を "2K" にする。
// `1_000_000` の `_` は数値リテラルの桁区切り（Java と同じ書き方）。
function formatInstalls(n?: number): string | null {
  if (typeof n !== 'number' || !Number.isFinite(n)) return null;
  if (n >= 1_000_000)
    return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}K`;
  return String(n);
}

// 【補足】max 文字を超える文字列を末尾「…」付きで切り詰める（max が 1 以下なら切り詰めない）。
function truncateText(text: string, max: number): string {
  if (max <= 1 || text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

// Built per-render so the literal t() labels stay extractable and localize.
// 描画のたびに組み立てることで、リテラルの t() ラベルが翻訳抽出の対象のまま、現在の言語で表示される。
// 【補足】モジュール定数にすると読み込み時の言語で固定されてしまうため、関数にしている。
function scopeItems(): Array<{
  key: string;
  label: string;
  value: ExtensionScope;
}> {
  return [
    { key: 'user', label: t('Global (User Scope)'), value: 'user' },
    {
      key: 'project',
      label: t('Project (Workspace)'),
      value: 'project',
    },
  ];
}

export const DiscoverTab = ({
  config,
  isActive,
  onLockChange,
  onStatus,
  onInstalled,
  marketplaceFilter,
  reloadSignal,
}: DiscoverTabProps) => {
  // 【補足】主な state:
  // plugins = 取得した全プラグイン / cursor = 絞り込み後一覧での選択位置 / scrollOffset = 表示窓の先頭位置 /
  // query = 検索文字列 / selectedKeys = Space で選んだ一括インストール対象（"マーケットプレイス名/プラグイン名" の集合）/
  // loading = 一覧取得中 / installing = インストール実行中。
  const [plugins, setPlugins] = useState<DiscoveredPlugin[]>([]);
  const [cursor, setCursor] = useState(0);
  const [scrollOffset, setScrollOffset] = useState(0);
  const [query, setQuery] = useState('');
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  const [view, setView] = useState<DiscoverView>('list');
  const [loading, setLoading] = useState(true);
  const [installing, setInstalling] = useState(false);

  const { columns, rows } = useTerminalSize();
  const availableWidth = Math.max(24, columns - 8);
  // Each item renders as 3 lines (title, description, gap). Reserve rows for
  // the tab bar, header, search box, scroll hints, status and footer.
  // 各項目は 3 行（タイトル、説明、空行）で描画される。タブバー・見出し・検索欄・スクロールの目印・
  // ステータス・フッターのための行を差し引いておく。
  // 【補足】(端末の行数 − 13) ÷ 3 を、最小 3・最大 6 件に収めた値が一度に表示する件数になる。
  const visibleCount = Math.max(
    3,
    Math.min(6, Math.floor(((rows || 24) - 13) / 3)),
  );

  const extensionManager = config.getExtensionManager();

  // 【補足】プラグインを一意に識別するキー。同名プラグインが別マーケットプレイスにあり得るため両者を連結する。
  const keyOf = (p: DiscoveredPlugin) => `${p.marketplaceName}/${p.name}`;

  // 【補足】表示対象の一覧。(1) マーケットプレイス絞り込み → (2) 検索文字列（大文字小文字を無視）で
  // 名前・マーケットプレイス名・説明を部分一致検索する。useMemo で依存値が変わったときだけ再計算する。
  const filtered = useMemo(() => {
    const byMarketplace = marketplaceFilter
      ? plugins.filter((p) => p.marketplaceName === marketplaceFilter)
      : plugins;
    const q = query.trim().toLowerCase();
    if (!q) return byMarketplace;
    return byMarketplace.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.marketplaceName.toLowerCase().includes(q) ||
        (p.description?.toLowerCase().includes(q) ?? false),
    );
  }, [plugins, query, marketplaceFilter]);

  // Reset the cursor to the top when the marketplace filter changes.
  // マーケットプレイス絞り込みが変わったら、カーソルを先頭に戻す。
  useEffect(() => {
    setCursor(0);
    setScrollOffset(0);
  }, [marketplaceFilter]);

  // 【補足】プラグイン一覧の取得。refresh: true のときはキャッシュを無視して再取得し、件数を成功ステータスで通知する。
  // 失敗時はデバッグログとエラーステータスを出す。finally で成否に関わらず loading を解除する。
  const load = useCallback(
    async (options?: { refresh?: boolean }) => {
      if (!extensionManager) {
        setLoading(false);
        return;
      }
      setLoading(true);
      try {
        const discovered = await extensionManager.discoverPlugins(options);
        setPlugins(discovered);
        setCursor((prev) => (prev < discovered.length ? prev : 0));
        if (options?.refresh) {
          onStatus({
            type: 'success',
            text: t('Refreshed {{count}} extension(s).', {
              count: String(discovered.length),
            }),
          });
        }
      } catch (error) {
        debugLogger.error('Failed to discover plugins:', error);
        onStatus({ type: 'error', text: getErrorMessage(error) });
      } finally {
        setLoading(false);
      }
    },
    [extensionManager, onStatus],
  );

  const handleReload = useCallback(() => {
    // Ignore repeat presses while a refresh is in flight so rapid Ctrl+R
    // doesn't stack concurrent network fetches across every marketplace.
    // 再取得の実行中は繰り返しの押下を無視し、Ctrl+R の連打で全マーケットプレイスへの
    // ネットワーク取得が同時に積み重ならないようにする。
    // 【補足】`void` は Promise を意図的に待たない（fire-and-forget）ことを示し、lint の警告を避ける書き方。
    if (loading) return;
    void load({ refresh: true });
  }, [load, loading]);

  // 【補足】初回表示時と、reloadSignal が変わったとき（他タブでの変更時）に一覧を取得する。
  useEffect(() => {
    load();
  }, [load, reloadSignal]);

  const goToList = useCallback(() => {
    setView('list');
    onLockChange(false);
  }, [onLockChange]);

  const selected = filtered[cursor] ?? null;

  // Keep the cursor in range as the filtered list changes (e.g. while typing).
  // 絞り込み後の一覧が変わっても（例: 入力中）、カーソルが範囲内に収まるようにする。
  useEffect(() => {
    if (cursor > filtered.length - 1) {
      setCursor(filtered.length > 0 ? filtered.length - 1 : 0);
    }
  }, [filtered.length, cursor]);

  // Keep the cursor inside the visible window (scrolling viewport).
  // カーソルが表示窓（スクロールするビューポート）の中に収まるようにする。
  // 【補足】カーソルが窓より上なら窓をカーソル位置へ、窓より下ならカーソルが最下段に来るよう窓をずらす。
  useEffect(() => {
    if (cursor < scrollOffset) {
      setScrollOffset(cursor);
    } else if (cursor >= scrollOffset + visibleCount) {
      setScrollOffset(cursor - visibleCount + 1);
    }
  }, [cursor, scrollOffset, visibleCount]);

  // Plugins queued for installation when the scope is chosen.
  // スコープが選ばれたときにインストールされる予定のプラグイン。
  // 【補足】Space で選んだ未インストールのものを優先し、選択が無ければカーソル位置の 1 件（未インストールなら）を対象にする。
  // 選択は絞り込み前の plugins 全体から拾うので、検索で見えなくなった選択済み項目も対象に含まれる。
  const pendingInstall = useCallback((): DiscoveredPlugin[] => {
    const chosen = plugins.filter(
      (p) => selectedKeys.has(keyOf(p)) && !p.installed,
    );
    if (chosen.length > 0) return chosen;
    if (selected && !selected.installed) return [selected];
    return [];
  }, [plugins, selectedKeys, selected]);

  // 【補足】一覧で Enter（選択あり）を押したときの処理。対象が無ければ info を出し、あればスコープ選択画面へ進む。
  const beginInstall = useCallback(() => {
    if (pendingInstall().length === 0) {
      onStatus({
        type: 'info',
        text: t('No installable extensions selected.'),
      });
      return;
    }
    setView('scope-select');
    onLockChange(true);
  }, [pendingInstall, onLockChange, onStatus]);

  // 【補足】インストールの本体。targets を 1 件ずつ順番に（await で直列に）インストールする。
  // 1. parseInstallSource() でインストール元（Git URL・ローカルパス等）をメタデータへ変換する。
  // 2. installExtension() を呼ぶ。第 6 引数は初期有効化の範囲で、user スコープ、または
  //    カレントディレクトリをワークスペースとする workspace スコープを指定する。
  //    同意や設定入力のコールバック（第 2・3 引数）は undefined で渡している。
  // 3. 「コミット済みだが警告あり」エラー（isExtensionCommittedWithWarningsError）は成功として数え、警告に回す。
  //    それ以外の例外は失敗として errors に積む。メッセージは redactUrlCredentials で URL 中の認証情報を伏せる。
  // 4. 結果をステータス行に表示 → 一覧を再取得 → onInstalled() で他タブへ通知 → 画面を戻す。
  // origin は呼び出し元（'detail' = 詳細画面からの単体インストール、'list' = 一覧からの一括インストール）。
  const runInstall = useCallback(
    async (
      targets: DiscoveredPlugin[],
      scope: ExtensionScope,
      origin: 'detail' | 'list',
    ) => {
      if (!extensionManager || targets.length === 0) return;
      setInstalling(true);
      let installed = 0;
      const errors: string[] = [];
      const warnings: string[] = [];
      for (const plugin of targets) {
        let ext;
        try {
          const metadata = await parseInstallSource(plugin.installSource);
          ext = await extensionManager.installExtension(
            metadata,
            undefined,
            undefined,
            process.cwd(),
            undefined,
            scope === 'user'
              ? { scope: 'user' }
              : { scope: 'workspace', workspacePath: process.cwd() },
          );
        } catch (error) {
          if (isExtensionCommittedWithWarningsError(error)) {
            installed++;
            warnings.push(
              `${plugin.name}: ${redactUrlCredentials(getErrorMessage(error))}`,
            );
            try {
              extensionManager.setExtensionScope(error.identity.name, scope);
            } catch (scopeError) {
              warnings.push(
                `${plugin.name}: ${redactUrlCredentials(getErrorMessage(scopeError))}`,
              );
              debugLogger.error(
                'Installed extension but failed to apply scope preference:',
                scopeError,
              );
            }
            continue;
          }
          errors.push(
            `${plugin.name}: ${redactUrlCredentials(getErrorMessage(error))}`,
          );
          continue;
        }
        // The extension is installed on disk now. Recording the scope/enablement
        // preference below is non-critical: a failure there must not flip a
        // successful install to "failed" (which would prompt a confusing retry).
        // この時点で拡張機能はディスクにインストール済みである。以下のスコープ/有効化の設定の記録は
        // 重要度が低い。そこで失敗しても、成功したインストールを「失敗」扱いにしてはならない
        // （そうすると利用者に紛らわしい再試行を促してしまう）。
        installed++;
        try {
          extensionManager.setExtensionScope(ext.name, scope);
        } catch (scopeError) {
          warnings.push(
            `${plugin.name}: ${redactUrlCredentials(getErrorMessage(scopeError))}`,
          );
          debugLogger.error(
            'Installed extension but failed to apply scope preference:',
            scopeError,
          );
        }
      }
      setInstalling(false);
      setSelectedKeys(new Set());
      if (errors.length === 0) {
        onStatus({
          type: warnings.length === 0 ? 'success' : 'warning',
          text:
            warnings.length === 0
              ? t('Installed {{count}} extension(s).', {
                  count: String(installed),
                })
              : t(
                  'Installed {{count}} extension(s) with warnings: {{detail}}',
                  {
                    count: String(installed),
                    detail: warnings.join('; '),
                  },
                ),
        });
      } else {
        onStatus({
          type: 'error',
          text: t('Installed {{ok}}, failed {{fail}}: {{detail}}', {
            ok: String(installed),
            fail: String(errors.length),
            detail: [...warnings, ...errors].join('; '),
          }),
        });
      }
      await load();
      onInstalled();
      if (errors.length === 0) {
        goToList();
      } else if (origin === 'detail') {
        // Single install from a plugin's detail: stay on detail so the error
        // remains visible over the right plugin and the user can retry.
        // プラグインの詳細画面からの単体インストール: 詳細画面に留まり、エラーが該当プラグインの上に
        // 表示されたままになるようにして、利用者が再試行できるようにする。
        setView('detail');
        onLockChange(true);
      } else {
        // Batch install started from the list: the detail view renders
        // filtered[cursor] — an arbitrary row unrelated to what failed — so
        // returning there would offer a misleading retry. Keep the error over
        // the list instead.
        // 一覧から開始した一括インストール: 詳細画面は filtered[cursor]（失敗したものとは無関係な任意の行）を
        // 描画するため、そこへ戻ると誤解を招く再試行を提示してしまう。代わりにエラーを一覧の上に表示したままにする。
        goToList();
      }
    },
    [extensionManager, onStatus, load, onInstalled, goToList, onLockChange],
  );

  const installWithScope = useCallback(
    (scope: ExtensionScope) => void runInstall(pendingInstall(), scope, 'list'),
    [runInstall, pendingInstall],
  );

  // 【補足】プラグインのホームページを OS の既定ブラウザで開く（npm パッケージ `open` を使用）。
  // テスト環境（NODE_ENV === 'test'）では実際には開かず、開く予定の URL をステータスに出すだけにする。
  const openHomepage = useCallback(
    async (plugin: DiscoveredPlugin) => {
      if (!plugin.homepage) {
        onStatus({ type: 'info', text: t('No homepage available.') });
        return;
      }
      if (process.env['NODE_ENV'] === 'test') {
        onStatus({
          type: 'info',
          text: t('Would open: {{url}}', { url: plugin.homepage }),
        });
        return;
      }
      // homepage comes from untrusted marketplace metadata; only follow web
      // links. `open()` would otherwise launch file:// / other schemes in the
      // OS default handler (e.g. file:///Users/victim/.ssh/id_rsa).
      // homepage は信頼できないマーケットプレイスのメタデータ由来なので、Web リンクだけを開く。
      // そうしないと `open()` は file:// などのスキームを OS の既定ハンドラーで起動してしまう
      // （例: file:///Users/victim/.ssh/id_rsa）。
      // 【補足】URL として解析できない場合も protocol を空文字にして、http/https 以外として拒否する。
      let protocol: string;
      try {
        protocol = new URL(plugin.homepage).protocol;
      } catch {
        protocol = '';
      }
      if (protocol !== 'http:' && protocol !== 'https:') {
        onStatus({
          type: 'error',
          text: t('Failed to open {{url}}', { url: plugin.homepage }),
        });
        return;
      }
      try {
        await open(plugin.homepage);
      } catch {
        onStatus({
          type: 'error',
          text: t('Failed to open {{url}}', { url: plugin.homepage }),
        });
      }
    },
    [onStatus],
  );

  // Inline action selector on the detail page (mirrors Claude Code).
  // 詳細画面に埋め込まれた操作選択（Claude Code と同じ構成）。
  // 【補足】DetailAction は「スコープ（'user' | 'project'）でインストール」「ホームページを開く」「一覧に戻る」のユニオン型。
  type DetailAction = ExtensionScope | 'homepage' | 'back';
  const handleDetailAction = useCallback(
    (action: DetailAction) => {
      if (action === 'back') {
        goToList();
      } else if (action === 'homepage') {
        if (selected) void openHomepage(selected);
      } else if (selected) {
        void runInstall([selected], action, 'detail');
      }
    },
    [selected, goToList, openHomepage, runInstall],
  );

  // 【補足】詳細画面の操作一覧を組み立てる。未インストールならインストール 2 種、ホームページがあれば「開く」、
  // 最後に必ず「一覧に戻る」を並べる。
  const detailActionItems = useCallback(() => {
    const items: Array<{ key: string; label: string; value: DetailAction }> =
      [];
    if (selected && !selected.installed) {
      items.push(
        {
          key: 'user',
          label: t('Install for you (user scope)'),
          value: 'user',
        },
        {
          key: 'project',
          label: t('Install for the current workspace (project scope)'),
          value: 'project',
        },
      );
    }
    if (selected?.homepage) {
      items.push({
        key: 'homepage',
        label: t('Open homepage'),
        value: 'homepage',
      });
    }
    items.push({
      key: 'back',
      label: t('Back to extension list'),
      value: 'back',
    });
    return items;
  }, [selected]);

  // List keyboard: navigate, type-to-search, Space to toggle, Enter to view
  // (or install the selected set), matching Claude Code's Discover list.
  // Note: navigation here intentionally bypasses the global SELECTION_UP/DOWN
  // matchers (which include bare j/k) so that j and k stay available as
  // printable characters for the type-to-search query.
  // 一覧のキー操作: 移動、入力による検索、Space で選択切替、Enter で詳細表示（または選択済みのものを
  // インストール）。Claude Code の Discover 一覧に合わせている。
  // 注: ここでの移動は、グローバルな SELECTION_UP/DOWN のキー判定（素の j/k を含む）を意図的に使っていない。
  // j と k を検索文字列に入力できる文字として残しておくためである。
  // 【補足】処理の優先順: ↑/Ctrl+P・↓/Ctrl+N（循環移動）→ Enter → Space（インストール済みは選択不可）→
  // Backspace/Delete（検索文字を 1 文字削除）→ Ctrl+R（再取得）→ それ以外の表示可能な 1 文字を検索文字列へ追加。
  useKeypress(
    (key) => {
      if (key.name === 'up' || (key.ctrl && key.name === 'p')) {
        if (filtered.length > 0)
          setCursor((prev) => (prev > 0 ? prev - 1 : filtered.length - 1));
        return;
      }
      if (key.name === 'down' || (key.ctrl && key.name === 'n')) {
        if (filtered.length > 0)
          setCursor((prev) => (prev < filtered.length - 1 ? prev + 1 : 0));
        return;
      }
      if (key.name === 'return') {
        if (selectedKeys.size > 0) {
          beginInstall();
        } else if (selected) {
          onStatus(null);
          setView('detail');
          onLockChange(true);
        }
        return;
      }
      if (key.name === 'space' || key.sequence === ' ') {
        if (!selected || selected.installed) return;
        setSelectedKeys((prev) => {
          const next = new Set(prev);
          const k = keyOf(selected);
          if (next.has(k)) next.delete(k);
          else next.add(k);
          return next;
        });
        return;
      }
      if (key.name === 'backspace' || key.name === 'delete') {
        setQuery((q) => q.slice(0, -1));
        return;
      }
      // Ctrl+R: refresh / re-discover all sources.
      // Ctrl+R: 全ソースを再取得（再探索）する。
      if (key.ctrl && key.name === 'r') {
        handleReload();
        return;
      }
      // Printable character -> append to the search query.
      // 表示可能な文字 → 検索文字列の末尾に追加する。
      // 【補足】`key.sequence >= ' '` は文字コードが空白以上（制御文字ではない）かの判定。
      if (
        !key.ctrl &&
        !key.meta &&
        key.sequence &&
        key.sequence.length === 1 &&
        key.sequence >= ' '
      ) {
        setQuery((q) => q + key.sequence);
      }
    },
    { isActive: isActive && view === 'list' },
  );

  // Detail: Escape goes back; the action selector (RadioButtonSelect) owns Enter.
  // 詳細画面: Esc で戻る。Enter は操作選択（RadioButtonSelect）側が処理する。
  // 【補足】3 つの useKeypress は isActive の条件で、現在の view に対応するものだけが有効になる。
  useKeypress(
    (key) => {
      if (key.name === 'escape') {
        goToList();
      }
    },
    { isActive: isActive && view === 'detail' },
  );

  // Scope-select (batch install from the list) escape returns to the list.
  // スコープ選択画面（一覧からの一括インストール）では、Esc で一覧に戻る。
  // 【補足】インストール実行中は Esc を無視する（途中で画面を離れないため）。
  useKeypress(
    (key) => {
      if (key.name === 'escape' && !installing) {
        goToList();
      }
    },
    { isActive: isActive && view === 'scope-select' },
  );

  if (loading) {
    return (
      <Text color={theme.text.secondary}>{t('Discovering extensions...')}</Text>
    );
  }

  if (view === 'scope-select') {
    const count = pendingInstall().length;
    return (
      <Box flexDirection="column" gap={1}>
        <Text color={theme.text.primary}>
          {t('Install {{count}} extension(s) to which scope?', {
            count: String(count),
          })}
        </Text>
        {installing ? (
          <Text color={theme.text.secondary}>{t('Installing...')}</Text>
        ) : (
          <RadioButtonSelect
            items={scopeItems()}
            isFocused={isActive}
            showNumbers={false}
            onSelect={(scope) => void installWithScope(scope)}
          />
        )}
      </Box>
    );
  }

  // 【補足】詳細画面: プラグインの名前・取得元・更新日（無ければバージョン）・説明・作者・同梱コンポーネント
  // （スキル・コマンド・エージェント・MCP サーバー）と、信頼に関する注意文、操作一覧を表示する。
  if (view === 'detail' && selected) {
    const comps = selected.components;
    const componentLines: Array<{ label: string; names: string[] }> = [];
    if (comps?.skills?.length)
      componentLines.push({ label: t('Skills'), names: comps.skills });
    if (comps?.commands?.length)
      componentLines.push({ label: t('Commands'), names: comps.commands });
    if (comps?.agents?.length)
      componentLines.push({ label: t('Agents'), names: comps.agents });
    if (comps?.mcpServers?.length)
      componentLines.push({
        label: t('MCP servers'),
        names: comps.mcpServers,
      });

    return (
      <Box flexDirection="column" gap={1}>
        <Text color={theme.text.primary} bold>
          {t('Extension details')}
        </Text>

        <Box flexDirection="column">
          <Text color={theme.text.primary} bold>
            {selected.name}
          </Text>
          <Text color={theme.text.secondary}>
            {t('from {{marketplace}}', {
              marketplace: selected.marketplaceName,
            })}
          </Text>
          {selected.lastUpdated ? (
            <Text color={theme.text.secondary}>
              {t('Last updated: {{date}}', { date: selected.lastUpdated })}
            </Text>
          ) : selected.version ? (
            <Text color={theme.text.secondary}>
              {t('Version: {{v}}', { v: selected.version })}
            </Text>
          ) : null}
        </Box>

        {selected.description ? <Text>{selected.description}</Text> : null}

        {selected.author ? (
          <Text color={theme.text.secondary}>
            {t('By: {{a}}', { a: selected.author })}
          </Text>
        ) : null}

        {componentLines.length > 0 ? (
          <Box flexDirection="column">
            <Text color={theme.text.primary} bold>
              {t('Will install:')}
            </Text>
            {componentLines.map((line) => (
              <Text key={line.label} color={theme.text.secondary}>
                {`· ${line.label}: ${line.names.join(', ')}`}
              </Text>
            ))}
          </Box>
        ) : null}

        <Text color={theme.text.secondary} italic>
          {t(
            '⚠ Make sure you trust an extension before installing, updating, or using it. We cannot verify what MCP servers, files, or other software an extension includes, or that it works as intended. See the extension homepage for more information.',
          )}
        </Text>

        {installing ? (
          <Text color={theme.text.secondary}>{t('Installing...')}</Text>
        ) : (
          <RadioButtonSelect
            items={detailActionItems()}
            isFocused={isActive}
            showNumbers={false}
            onSelect={handleDetailAction}
          />
        )}
      </Box>
    );
  }

  if (plugins.length === 0) {
    return (
      <Box flexDirection="column">
        <Text color={theme.text.secondary}>
          {t('No extensions discovered.')}
        </Text>
        <Text color={theme.text.secondary}>
          {t('Add a marketplace in the Sources tab to discover extensions.')}
        </Text>
      </Box>
    );
  }

  // 【補足】一覧画面: 表示窓に入る範囲だけを切り出して描画する（簡易的な仮想スクロール）。
  // チェック欄は ✓ = インストール済み、● = 選択中、○ = 未選択。
  const windowItems = filtered.slice(scrollOffset, scrollOffset + visibleCount);
  const hasAbove = scrollOffset > 0;
  const hasBelow = scrollOffset + visibleCount < filtered.length;

  return (
    <Box flexDirection="column">
      <Box>
        <Text color={theme.text.primary} bold>
          {t('Discover extensions')}
        </Text>
        <Text color={theme.text.secondary}>
          {` (${filtered.length ? cursor + 1 : 0}/${filtered.length})`}
        </Text>
        {marketplaceFilter ? (
          <Text color={theme.text.secondary}>
            {t(' · {{marketplace}} (Tab to clear)', {
              marketplace: marketplaceFilter,
            })}
          </Text>
        ) : null}
      </Box>

      <Box
        borderStyle="round"
        borderColor={theme.border.default}
        paddingX={1}
        width={availableWidth}
      >
        <Text color={theme.text.secondary}>{'⌕ '}</Text>
        {query ? (
          <Text color={theme.text.primary}>{query}</Text>
        ) : (
          <Text color={theme.text.secondary}>{t('Search…')}</Text>
        )}
      </Box>

      {filtered.length === 0 ? (
        <Box marginTop={1}>
          <Text color={theme.text.secondary}>
            {t('No extensions match your search.')}
          </Text>
        </Box>
      ) : (
        <Box flexDirection="column" marginTop={1}>
          {hasAbove ? (
            <Text color={theme.text.secondary}>{t('↑ more above')}</Text>
          ) : null}
          {windowItems.map((plugin, i) => {
            const absIndex = scrollOffset + i;
            const isCursor = absIndex === cursor;
            const isChecked = selectedKeys.has(keyOf(plugin));
            const installs = formatInstalls(plugin.installs);
            const checkbox = plugin.installed ? '✓' : isChecked ? '●' : '○';
            const titleColor = isCursor
              ? theme.text.accent
              : theme.text.primary;
            const meta =
              ` · ${plugin.marketplaceName}` +
              (installs ? ` · ${installs} installs` : '') +
              (plugin.installed ? ` · ${t('installed')}` : '');
            return (
              <Box key={keyOf(plugin)} flexDirection="column" marginBottom={1}>
                <Box>
                  <Box minWidth={2} flexShrink={0}>
                    <Text color={theme.text.accent}>
                      {isCursor ? '›' : ' '}
                    </Text>
                  </Box>
                  <Box minWidth={2} flexShrink={0}>
                    <Text
                      color={
                        plugin.installed
                          ? theme.status.success
                          : theme.text.primary
                      }
                    >
                      {checkbox}
                    </Text>
                  </Box>
                  <Text bold color={titleColor}>
                    {plugin.name}
                  </Text>
                  <Text color={theme.text.secondary}>{meta}</Text>
                </Box>
                {plugin.description ? (
                  <Box paddingLeft={4}>
                    <Text color={theme.text.secondary}>
                      {truncateText(plugin.description, availableWidth - 4)}
                    </Text>
                  </Box>
                ) : null}
              </Box>
            );
          })}
          {hasBelow ? (
            <Text color={theme.text.secondary}>{t('↓ more below')}</Text>
          ) : null}
        </Box>
      )}
    </Box>
  );
};
