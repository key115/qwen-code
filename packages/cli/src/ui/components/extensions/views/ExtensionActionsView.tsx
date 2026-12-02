/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 拡張機能管理ダイアログの Installed タブで、プラグイン（拡張機能）行を
// Enter で開いたときの「詳細 + 操作」ビュー。
// - 呼び出し元: tabs/InstalledTab.tsx（view === 'plugin-detail' のとき）。
// - 表示自体は PluginDetailView.tsx に委譲し、本ファイルは操作の実行（有効/無効切替、お気に入り、
//   スコープ変更、更新チェック、更新、アンインストール）と、サブビュー（スコープ選択・アンインストール確認）
//   の切り替え、処理中表示、Esc キー処理を担当する。
// - 実処理はコアの ExtensionManager（config.getExtensionManager()）と checkForExtensionUpdate() に委ねる。
// - 結果はすべて onStatus（ダイアログ下部のステータス行）と onReload（一覧の再読み込み）で親へ通知する。
import { useState, useCallback, useRef } from 'react';
import { Box, Text } from 'ink';
import { theme } from '../../../semantic-colors.js';
import { useKeypress } from '../../../hooks/useKeypress.js';
import { RadioButtonSelect } from '../../shared/RadioButtonSelect.js';
import { t } from '../../../../i18n/index.js';
import {
  type Config,
  type Extension,
  type ExtensionScope,
  SettingScope,
  checkForExtensionUpdate,
} from '@qwen-code/qwen-code-core';
import { getErrorMessage } from '../../../../utils/errors.js';
import { ExtensionUpdateState } from '../../../state/extensions.js';
import {
  PluginDetailView,
  type PluginDetailAction,
} from './PluginDetailView.js';
import { UninstallConfirmStep } from '../steps/UninstallConfirmStep.js';
import type { StatusMessage } from '../ExtensionsManagerDialog.js';

// 【補足】このビュー内の画面状態。detail=詳細と操作一覧、scope-select=スコープ選択、
// uninstall-confirm=アンインストール確認。
type SubView = 'detail' | 'scope-select' | 'uninstall-confirm';

interface ExtensionActionsViewProps {
  config: Config;
  /** The extension to manage. A fresh mount is expected per detail open. （管理対象の拡張機能。詳細を開くたびに新しくマウントされる前提） */
  // 【補足】「毎回新規マウント」前提のため、下の useState 初期値は props からマウント時に一度だけ取り込まれる。
  extension: Extension;
  isActive: boolean;
  /** Current update state for this extension, if known. （判明していれば、この拡張機能の現在の更新状態） */
  updateState?: string;
  /** Whether to offer the favorite toggle (hidden in the Sources tab). （お気に入り切替を表示するか。Sources タブでは非表示） */
  // 【注意: 実装との差異】現在このビューを使うのは tabs/InstalledTab.tsx だけで、showFavorite は
  // どこからも渡されていない（常に既定値 true）。Sources タブからは使われていない。
  showFavorite?: boolean;
  onStatus: (status: StatusMessage | null) => void;
  /** Ask the parent list to reload (state changed). （状態が変わったので親の一覧に再読み込みを依頼する） */
  onReload: () => void;
  /** Leave the detail and return to the list. （詳細を離れて一覧に戻る） */
  onExit: () => void;
  /**
   * Report the state an update settled on, so the parent's update-state map
   * stops re-supplying the superseded "update available" value to a later
   * mount of this view (leaving the detail and coming back remounts it).
   *
   * 日本語
   * 更新が最終的に落ち着いた状態を親へ報告する。これにより、親が持つ更新状態マップが、
   * このビューを次にマウントしたとき（詳細を離れて戻ると再マウントされる）に、既に古くなった
   * 「更新あり」の値を再び渡し続けることがなくなる。
   * 【補足】親側は ExtensionsManagerDialog.tsx で、InstalledTab 経由で渡される。
   */
  onUpdateStateChange?: (name: string, state: ExtensionUpdateState) => void;
}

// 【補足】スコープの表示名（英語キー）。表示時に t() で翻訳する。
// Record<K, V> は「キー K から値 V への辞書」型で、Java の Map<K,V> に似るが実体はただのオブジェクト。
const SCOPE_LABEL: Record<ExtensionScope, string> = {
  user: 'User',
  project: 'Project',
};

// 【補足】スコープ選択（RadioButtonSelect）の選択肢を作る。t() を毎回呼ぶため、言語切替後も最新の訳になる。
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

// 【補足】ビュー本体の関数コンポーネント。showFavorite = true は分割代入時の既定値指定。
export const ExtensionActionsView = ({
  config,
  extension,
  isActive,
  updateState,
  showFavorite = true,
  onStatus,
  onReload,
  onExit,
  onUpdateStateChange,
}: ExtensionActionsViewProps) => {
  // 【補足】getExtensionManager() の戻り値型は ExtensionManager だが、Config 側のフィールドは `!`（確定代入アサーション）付きで
  // 初期化前は実際には undefined になり得る。そのため以降は `manager?.` や `if (!manager) return` で防御している。
  const manager = config.getExtensionManager();
  const [sub, setSub] = useState<SubView>('detail');
  // Authoritative local state. Initialised once on mount and updated
  // optimistically after each action — we do NOT read enablement back through
  // the manager's cache, which is briefly empty during refreshCache().
  // 日本語: 信頼できる（authoritative）ローカル状態。マウント時に一度だけ初期化し、各操作の後に
  // 楽観的（optimistic）に更新する。有効状態をマネージャーのキャッシュから読み戻すことはしない。
  // そのキャッシュは refreshCache() の実行中、一時的に空になるためである。
  // 【補足】次の isFavorite のように useState に関数を渡す形（遅延初期化）は、初回レンダー時だけその関数を評価する。
  const [enabled, setEnabled] = useState(extension.isActive);
  const [isFavorite, setIsFavorite] = useState(
    () => manager?.isFavorite(extension.name) ?? false,
  );
  const [scope, setScope] = useState<ExtensionScope>(
    () => manager?.getExtensionScope(extension.name) ?? 'user',
  );
  // Changing scope re-writes enablement settings and can take a moment;
  // surfaced as a loading line so the selection doesn't look ignored.
  // 日本語: スコープ変更は有効化設定を書き直すため少し時間がかかることがある。
  // 選択が無視されたように見えないよう、読み込み中の行として表示する。
  const [scopeBusy, setScopeBusy] = useState(false);
  // Uninstall removes files (and can take a moment); surfaced as a loading
  // line so the confirm prompt doesn't appear frozen after pressing Enter.
  // 日本語: アンインストールはファイルを削除する（少し時間がかかることがある）。Enter を押した後に
  // 確認プロンプトが固まって見えないよう、読み込み中の行として表示する。
  const [uninstallBusy, setUninstallBusy] = useState(false);
  // An update re-fetches the source, converts, stages, swaps the artifact and
  // reloads tools; surfaced as a loading line so the action doesn't look
  // ignored — the action list is also replaced while it runs, so a second
  // Enter cannot start a concurrent update, and Escape cancels the run instead
  // of leaving (see the keypress guard below); leaving would unmount this view
  // mid-update and let the user start a second one from a fresh mount.
  // 日本語: 更新ではソースの再取得、変換、ステージング、成果物の差し替え、ツールの再読み込みを行う。
  // 操作が無視されたように見えないよう読み込み中の行として表示する。実行中は操作一覧も置き換えられるため、
  // 2 回目の Enter で同時に別の更新を始めることはできない。また Escape は画面を離れるのではなく
  // 実行中の更新をキャンセルする（下のキー入力ガード参照）。離れてしまうと更新途中でこのビューが
  // アンマウントされ、新しくマウントされたビューから 2 回目の更新を始められてしまうためである。
  const [updateBusy, setUpdateBusy] = useState(false);
  // Cancellation handle for the update in flight, so the wait below has a
  // release valve: `updateExtension` takes an optional AbortSignal that reaches
  // the git fetch underneath, and without one a fetch that stalls rather than
  // fails would leave this view (and the dialog's keys) inert with no deadline
  // to break out of. Held in a ref because it must survive the re-render the
  // busy branch causes, and cleared in the same `finally` that clears the flag.
  // 日本語: 実行中の更新を取り消すためのハンドル。下の待機に「逃げ道」を用意する目的で持つ。
  // `updateExtension` は省略可能な中断シグナル（AbortSignal）を受け取り、それが内部の git fetch まで届く。
  // シグナルが無いと、失敗せずに停止（stall）した fetch によって、このビュー（とダイアログのキー操作）が
  // 抜け出す期限もないまま無反応になってしまう。処理中分岐が起こす再レンダーをまたいで保持する必要が
  // あるため ref で持ち、フラグを戻すのと同じ `finally` でクリアする。
  // 【補足】useRef は再レンダーでも値が保持され、変更しても再レンダーを起こさない入れ物（Java のフィールドに近い）。
  const updateAbortRef = useRef<AbortController | null>(null);
  // The action the user last activated from the detail list. The busy branches
  // unmount that list, so it is remounted when the action settles; without this
  // the cursor would re-seed to the first row — and on a failed update, where
  // the list comes back unchanged, the row under it would then be "Disable"
  // rather than the "Update Now" the user just pressed.
  // 日本語: ユーザーが詳細の操作一覧から最後に実行した操作。処理中分岐ではその一覧がアンマウントされ、
  // 操作完了時に再マウントされる。これが無いとカーソルが先頭行に戻ってしまい、一覧が変わらないまま戻る
  // 更新失敗時には、カーソル位置の行が今押した「Update Now」ではなく「Disable」になってしまう。
  const [lastActivatedAction, setLastActivatedAction] = useState<
    PluginDetailAction | undefined
  >(undefined);

  // Result of an in-view "check for updates" (Mark for Update), which takes
  // precedence over the background-checked state passed in via props so the
  // "Update Now" action appears immediately after a positive check.
  // 日本語: ビュー内で実行した「更新チェック」（Mark for Update）の結果。props で渡される
  // バックグラウンドでのチェック結果より優先され、更新ありと判定された直後に「Update Now」操作が現れる。
  // 【補足】`a ?? b` は a が null/undefined のときだけ b を使う演算子（Null 合体演算子）。
  const [checkedUpdateState, setCheckedUpdateState] = useState<
    string | undefined
  >(undefined);
  const hasUpdate =
    (checkedUpdateState ?? updateState) ===
    ExtensionUpdateState.UPDATE_AVAILABLE;

  // 【補足】拡張機能側のスコープ（user/project）を、設定ファイルのスコープ（User/Workspace）に変換する。
  const settingScopeFor = (s: ExtensionScope) =>
    s === 'user' ? SettingScope.User : SettingScope.Workspace;

  // 【補足】PluginDetailView で選ばれた操作を実行するハンドラー。
  // useCallback は依存配列の値が変わらない限り同じ関数インスタンスを返し、子の不要な再レンダーを防ぐ。
  // 例外はすべて末尾の catch で受けてステータス行にエラー表示する（更新の中断もここで報告される）。
  const handleAction = useCallback(
    async (action: PluginDetailAction) => {
      if (!manager) return;
      const name = extension.name;
      try {
        switch (action) {
          // 【補足】有効/無効の切替。現在のスコープに対応する設定スコープへ書き込み、警告があれば warning 表示。
          case 'toggle': {
            let activationResult;
            if (enabled) {
              activationResult = await manager.disableExtension(
                name,
                settingScopeFor(scope),
              );
            } else {
              activationResult = await manager.enableExtension(
                name,
                settingScopeFor(scope),
              );
            }
            setEnabled(!enabled);
            const warnings = activationResult.warnings ?? [];
            onStatus({
              type: warnings.length > 0 ? 'warning' : 'success',
              text:
                warnings.length > 0
                  ? t('"{{name}}" changed with warnings: {{detail}}', {
                      name,
                      detail: warnings
                        .map((warning) => warning.error)
                        .join('; '),
                    })
                  : t('"{{name}}" {{state}}.', {
                      name,
                      state: enabled ? t('disabled') : t('enabled'),
                    }),
            });
            onReload();
            break;
          }
          // 【補足】お気に入りの切替。toggleFavorite() は切替後の状態（true=お気に入り）を返す。
          case 'favorite': {
            const now = manager.toggleFavorite(name);
            setIsFavorite(now);
            onStatus({
              type: 'info',
              text: now
                ? t('Added "{{name}}" to favorites.', { name })
                : t('Removed "{{name}}" from favorites.', { name }),
            });
            onReload();
            break;
          }
          // 【補足】スコープ選択サブビューへ遷移するだけで、実際の変更は handleScope() で行う。
          case 'change-scope':
            setSub('scope-select');
            break;
          case 'mark-update': {
            // Check only the selected extension (not every installed one), and
            // surface the result so "Update Now" can appear right away. Git /
            // GitHub-release / npm checks hit the network, so show a pending
            // line first; other types resolve instantly.
            // 日本語: 選択中の拡張機能だけを（インストール済みの全件ではなく）チェックし、結果を表示して
            // 「Update Now」がすぐ現れるようにする。Git / GitHub リリース / npm のチェックはネットワークに
            // アクセスするため先に「確認中」の行を出す。それ以外の種類は即座に結果が出る。
            onStatus({
              type: 'info',
              text: t('Checking "{{name}}" for updates...', { name }),
            });
            const checked = (await checkForExtensionUpdate(
              extension,
              manager,
            )) as string;
            setCheckedUpdateState(checked);
            if (checked === ExtensionUpdateState.UPDATE_AVAILABLE) {
              onStatus({
                type: 'info',
                text: t('Update available for "{{name}}".', { name }),
              });
            } else if (checked === ExtensionUpdateState.ERROR) {
              onStatus({
                type: 'error',
                text: t('Failed to check "{{name}}" for updates.', { name }),
              });
            } else if (checked === ExtensionUpdateState.NOT_UPDATABLE) {
              onStatus({
                type: 'info',
                // Claude marketplace plugins are install-time conversions with
                // no git remote, so there's nothing to diff against — spell out
                // the reason and the workaround.
                // 日本語: Claude マーケットプレイスのプラグインはインストール時に変換されたもので git リモートを
                // 持たず、比較対象が無い。そのため理由と回避策（再インストール）を明示する。
                text:
                  extension.installMetadata?.originSource === 'Claude'
                    ? t(
                        '"{{name}}" cannot be update-checked (Claude marketplace plugins update by reinstalling).',
                        { name },
                      )
                    : t('"{{name}}" does not support update checks.', { name }),
              });
            } else {
              onStatus({
                type: 'info',
                text: t('"{{name}}" is already up to date.', { name }),
              });
            }
            break;
          }
          // 【補足】更新の実行。AbortController を作って ref に保持し、Esc で中断できるようにする。
          // 内側の try/finally で、成功・失敗・中断のいずれでも処理中フラグと ref を必ず元に戻す。
          case 'update': {
            setLastActivatedAction(action);
            setUpdateBusy(true);
            const controller = new AbortController();
            updateAbortRef.current = controller;
            try {
              // The manager's callback is a state transition, not a progress
              // string: it emits UPDATING and then the state the update
              // settled on. Adopting the last emission is what stops the menu
              // offering "Update Now" for an extension that is current again.
              // An aborted run rejects instead of emitting a terminal state, so
              // nothing is adopted and the "Update Now" row stays.
              // 日本語: マネージャーのコールバックは進捗文字列ではなく状態遷移である。UPDATING を通知し、
              // その後に更新が落ち着いた状態を通知する。最後の通知を採用することで、最新状態に戻った
              // 拡張機能に対してメニューが「Update Now」を出し続けることを防ぐ。中断された実行は終端状態を
              // 通知せずに reject するので、何も採用されず「Update Now」の行はそのまま残る。
              let settledState: ExtensionUpdateState | undefined;
              const result = await manager.updateExtension(
                extension,
                ExtensionUpdateState.UPDATE_AVAILABLE,
                (_extensionName, state) => {
                  settledState = state;
                },
                // Passed explicitly: the fifth argument is the signal, and the
                // reload behaviour this parameter drives is load-bearing (it
                // decides whether the settled state is UPDATED or
                // UPDATED_NEEDS_RESTART).
                // 日本語: 明示的に渡している。5 番目の引数が中断シグナルであり、この引数（第 4 引数）が制御する
                // 再読み込み動作は重要な意味を持つ（落ち着いた状態が UPDATED になるか UPDATED_NEEDS_RESTART に
                // なるかを決める）。
                // 【補足】第 4 引数 enableExtensionReloading の既定値も true だが、後ろの signal を渡すために明示している。
                true,
                controller.signal,
              );
              if (settledState) {
                setCheckedUpdateState(settledState);
                onUpdateStateChange?.(name, settledState);
              }
              if (result?.warnings?.length) {
                onStatus({
                  type: 'warning',
                  text: t('Updated "{{name}}" with warnings: {{warnings}}.', {
                    name,
                    warnings: result.warnings
                      .map((warning) => `${warning.code}: ${warning.error}`)
                      .join('; '),
                  }),
                });
              } else {
                onStatus({
                  type: 'success',
                  text: t('Updated "{{name}}".', { name }),
                });
              }
              onReload();
            } finally {
              updateAbortRef.current = null;
              setUpdateBusy(false);
            }
            break;
          }
          // 【補足】アンインストール確認サブビューへ遷移する。実処理は handleUninstall()。
          case 'uninstall':
            setSub('uninstall-confirm');
            break;
          default:
            break;
        }
      } catch (error) {
        onStatus({ type: 'error', text: getErrorMessage(error) });
      }
    },
    [
      manager,
      extension,
      enabled,
      scope,
      onStatus,
      onReload,
      onUpdateStateChange,
    ],
  );

  // 【補足】スコープ変更の実処理。手順:
  // 1. setExtensionActivationScope() で有効化スコープを書き換える（project の場合は現在の作業ディレクトリを対象）
  // 2. setExtensionScope() でスコープの設定値（表示用の好み）を保存。失敗しても致命的ではないので警告に回す
  // 3. ローカル状態を更新し（新スコープで有効扱い）、警告の有無に応じてステータス表示 → 一覧を再読み込み
  // 最後に処理中フラグを戻して詳細ビューへ戻る。
  const handleScope = useCallback(
    async (newScope: ExtensionScope) => {
      if (!manager) return;
      const name = extension.name;
      setScopeBusy(true);
      try {
        const result = await manager.setExtensionActivationScope(
          extension.id,
          newScope === 'user'
            ? { scope: 'user' }
            : { scope: 'workspace', workspacePath: process.cwd() },
        );
        let preferenceWarning: string | undefined;
        try {
          manager.setExtensionScope(name, newScope);
        } catch (error) {
          preferenceWarning = getErrorMessage(error);
        }
        setScope(newScope);
        setEnabled(true);
        const warnings = [
          ...(result.warnings ?? []).map((warning) => warning.error),
          ...(preferenceWarning ? [preferenceWarning] : []),
        ];
        onStatus({
          type: warnings.length > 0 ? 'warning' : 'success',
          text:
            warnings.length > 0
              ? t('Set "{{name}}" scope with warnings: {{detail}}', {
                  name,
                  detail: warnings.join('; '),
                })
              : t('Set "{{name}}" scope to {{scope}}.', {
                  name,
                  scope: t(SCOPE_LABEL[newScope]),
                }),
        });
        onReload();
      } catch (error) {
        onStatus({ type: 'error', text: getErrorMessage(error) });
      }
      setScopeBusy(false);
      setSub('detail');
    },
    [manager, extension, onStatus, onReload],
  );

  // 【補足】アンインストールの実処理。UninstallConfirmStep で確定されたときに呼ばれる。
  // 成功・失敗どちらでも最後に onExit() で一覧へ戻る（拡張機能が消えている可能性があるため）。
  const handleUninstall = useCallback(
    async (ext: Extension) => {
      if (!manager) return;
      setUninstallBusy(true);
      try {
        const result = await manager.uninstallExtension(ext.name, false);
        const warnings = result.warnings ?? [];
        onStatus({
          type: warnings.length > 0 ? 'warning' : 'success',
          text:
            warnings.length > 0
              ? t('Uninstalled "{{name}}" with warnings: {{detail}}', {
                  name: ext.name,
                  detail: warnings.map((warning) => warning.error).join('; '),
                })
              : t('Uninstalled "{{name}}".', { name: ext.name }),
        });
        onReload();
      } catch (error) {
        onStatus({ type: 'error', text: getErrorMessage(error) });
      } finally {
        setUninstallBusy(false);
      }
      onExit();
    },
    [manager, onStatus, onReload, onExit],
  );

  // Escape: from the detail leaves; from a sub-view returns to the detail.
  // While an update is in flight Escape cancels the run rather than leaving —
  // leaving would unmount this view while the operation keeps running and let
  // the user start a second one from a fresh mount. Cancelling (rather than
  // ignoring the key) matters because the update can sit in a fetch with no
  // deadline of its own, and this view can neither bound nor see it: ignoring
  // Escape would leave every key in the dialog inert while the footer still
  // promises "Esc to go back". The abort rejects the awaited call, so the catch
  // below reports it and the `finally` clears the guard.
  // A scope change is ignored while it runs: it has no cancellation of its own
  // and is short-lived.
  // 日本語: Escape キー: 詳細画面からなら一覧へ戻り、サブビューからなら詳細へ戻る。
  // 更新の実行中は、Escape は画面を離れるのではなく実行をキャンセルする。離れると操作が続いたまま
  // このビューがアンマウントされ、新しくマウントされたビューから 2 回目を始められてしまうためである。
  // （キーを無視するのではなく）キャンセルすることが重要なのは、更新が自前の期限を持たない fetch で
  // 止まり得て、このビューはそれを制限することも観測することもできないからである。Escape を無視すると、
  // フッターが「Esc to go back」と表示しているのに、ダイアログのすべてのキーが無反応になってしまう。
  // 中断（abort）は待機中の呼び出しを reject させるので、下の catch がそれを報告し、`finally` がガードを解除する。
  // スコープ変更は実行中は無視する。キャンセル手段を持たず、短時間で終わるためである。
  // 【補足】アンインストール確認中は UninstallConfirmStep 側が Esc を処理するため、isActive で無効化している。
  useKeypress(
    (key) => {
      if (key.name !== 'escape') return;
      if (updateBusy) {
        updateAbortRef.current?.abort();
        return;
      }
      if (scopeBusy) return;
      if (sub === 'detail') onExit();
      else setSub('detail');
    },
    { isActive: isActive && sub !== 'uninstall-confirm' },
  );

  if (sub === 'scope-select') {
    const items = scopeItems();
    // Default the cursor to the extension's current scope so the user can see
    // what is in effect (and that a prior change took hold).
    // 日本語: カーソルの初期位置を拡張機能の現在のスコープに合わせ、何が有効になっているか
    // （そして直前の変更が反映されたこと）をユーザーが確認できるようにする。
    const currentIndex = Math.max(
      0,
      items.findIndex((item) => item.value === scope),
    );
    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column">
          <Text color={theme.text.primary}>
            {t('Change scope for "{{name}}":', { name: extension.name })}
          </Text>
          <Text color={theme.text.secondary}>
            {t('Current: {{scope}}', { scope: items[currentIndex].label })}
          </Text>
        </Box>
        {scopeBusy ? (
          <Text color={theme.text.secondary}>{t('Changing scope...')}</Text>
        ) : (
          <RadioButtonSelect
            items={items}
            initialIndex={currentIndex}
            isFocused={isActive}
            showNumbers={false}
            onSelect={(value) => void handleScope(value)}
          />
        )}
      </Box>
    );
  }

  // 【補足】アンインストール確認サブビュー。処理中は確認 UI の代わりに「アンインストール中」を表示する。
  if (sub === 'uninstall-confirm') {
    if (uninstallBusy) {
      return (
        <Text color={theme.text.secondary}>
          {t('Uninstalling "{{name}}"...', { name: extension.name })}
        </Text>
      );
    }
    return (
      <UninstallConfirmStep
        selectedExtension={extension}
        isActive={isActive}
        onConfirm={handleUninstall}
        onNavigateBack={() => setSub('detail')}
      />
    );
  }

  // 【補足】更新中は操作一覧ごと置き換えて「更新中」だけを表示し、二重実行を防ぐ。
  if (updateBusy) {
    return (
      <Text color={theme.text.secondary}>
        {t('Updating {{name}}...', { name: extension.name })}
      </Text>
    );
  }

  // 【補足】通常時は詳細ビューを表示。extension はスプレッド構文でコピーし、isActive だけローカル状態で上書きして渡す。
  return (
    <PluginDetailView
      extension={{ ...extension, isActive: enabled }}
      scope={t(SCOPE_LABEL[scope])}
      isFavorite={isFavorite}
      showFavorite={showFavorite}
      hasUpdateAvailable={hasUpdate}
      isFocused={isActive && sub === 'detail'}
      initialAction={lastActivatedAction}
      onAction={handleAction}
    />
  );
};
