/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 拡張機能（プラグイン）の詳細情報と操作一覧を描画する表示専用コンポーネント。
// - 呼び出し元: views/ExtensionActionsView.tsx（操作の実行やサブビュー切替はそちらが担当）。
// - 上段に名前・バージョン・スコープ・状態・インストール元・構成要素（コマンド/スキル/MCP 等）を表示し、
//   下段に RadioButtonSelect で操作一覧（有効化切替、お気に入り、スコープ変更、更新チェック、更新、
//   アンインストール）を出す。選ばれた操作は onAction で親へ渡すだけで、自身は副作用を持たない。
import { useMemo, useState } from 'react';
import { Box, Text } from 'ink';
import { theme } from '../../../semantic-colors.js';
import { RadioButtonSelect } from '../../shared/RadioButtonSelect.js';
import {
  redactUrlCredentials,
  type Extension,
} from '@qwen-code/qwen-code-core';
import { t } from '../../../../i18n/index.js';
import { extensionComponentsSummary } from '../../../../services/extension-components-summary.js';
import { stripUnsafeCharacters } from '../../../utils/textUtils.js';

// 【補足】操作一覧で選べる操作の種類。ExtensionActionsView.tsx の handleAction() の switch で処理される。
export type PluginDetailAction =
  | 'toggle'
  | 'favorite'
  | 'change-scope'
  | 'mark-update'
  | 'update'
  | 'uninstall';

interface PluginDetailViewProps {
  extension: Extension;
  scope: string;
  isFavorite: boolean;
  hasUpdateAvailable: boolean;
  isFocused: boolean;
  /** Whether to offer the favorite toggle (hidden in the Sources tab). （お気に入り切替を表示するか。Sources タブでは非表示） */
  showFavorite?: boolean;
  /**
   * Action the cursor starts on. A busy action replaces this view with a
   * loading line, so it is remounted once the action settles and would
   * otherwise re-seed the cursor to the first row — keep it on the action the
   * user activated instead. Missing (or no longer offered) falls back to the
   * first row.
   *
   * 日本語
   * カーソルの初期位置となる操作。処理中の操作はこのビューを読み込み中の行に置き換えるため、
   * 操作完了後に再マウントされ、そのままだとカーソルが先頭行に戻ってしまう。代わりにユーザーが
   * 実行した操作の位置に保つ。未指定（または既に提示されていない操作）の場合は先頭行になる。
   */
  initialAction?: PluginDetailAction;
  onAction: (action: PluginDetailAction) => void;
}

// 【補足】情報行のラベル列の幅（文字数）。値の列を左揃えでそろえるために固定幅にしている。
const LABEL_WIDTH = 14;

// 【補足】「ラベル: 値」形式の 1 行を描画する小さな部品。children は JSX の子要素（Java でいえば内包する部品）。

const InfoRow = ({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) => (
  <Box>
    <Box width={LABEL_WIDTH} flexShrink={0}>
      <Text color={theme.text.primary}>{label}</Text>
    </Box>
    <Box flexGrow={1}>
      <Text>{children}</Text>
    </Box>
  </Box>
);

export const PluginDetailView = ({
  extension,
  scope,
  isFavorite,
  hasUpdateAvailable,
  isFocused,
  showFavorite = true,
  initialAction,
  onAction,
}: PluginDetailViewProps) => {
  const ext = extension;
  const isActive = ext.isActive;

  // 【補足】操作一覧を組み立てる。お気に入りは showFavorite のときだけ、「Update Now」は更新ありのときだけ
  // 条件付きスプレッド（`...(cond ? [x] : [])`）で差し込む。useMemo で依存値が変わったときだけ再計算する。
  // `'favorite' as const` はリテラル型を保つための指定（無いと string 型に広がって PluginDetailAction と合わない）。
  const actions = useMemo(() => {
    const items: Array<{
      key: string;
      label: string;
      value: PluginDetailAction;
    }> = [
      {
        key: 'toggle',
        label: isActive ? t('Disable') : t('Enable'),
        value: 'toggle',
      },
      ...(showFavorite
        ? [
            {
              key: 'favorite',
              label: isFavorite
                ? t('Remove from Favorites')
                : t('Add to Favorites'),
              value: 'favorite' as const,
            },
          ]
        : []),
      {
        key: 'change-scope',
        label: t('Change scope'),
        value: 'change-scope',
      },
      {
        key: 'mark-update',
        label: t('Mark for Update'),
        value: 'mark-update',
      },
      ...(hasUpdateAvailable
        ? [{ key: 'update', label: t('Update Now'), value: 'update' as const }]
        : []),
      {
        key: 'uninstall',
        label: t('Uninstall'),
        value: 'uninstall',
      },
    ];
    return items;
  }, [isActive, isFavorite, hasUpdateAvailable, showFavorite]);

  // Cursor seed, resolved ONCE per mount against the rows offered at that
  // moment: the index of `initialAction`, or the first row when it is absent
  // (no request, or the action is already gone — e.g. "Update Now" after a
  // successful update).
  //
  // Deliberately not re-derived from the rows as they are now: a *changed*
  // `initialIndex` is how the list is told to move the cursor (the INITIALIZE
  // branch in useSelectionList treats it as an override of the user's cursor).
  // So re-deriving it when a row disappears mid-mount — e.g. a background
  // check landing and taking "Update Now" away — would drag the highlight off
  // the row the user is on and onto the first one ("Disable"), and the next
  // Enter would run that instead.
  //
  // 日本語
  // カーソルの初期位置。マウント時点で提示されている行に対して一度だけ決める。`initialAction` の
  // インデックス、それが無い場合（指定なし、または既に消えた操作 — 例: 更新成功後の「Update Now」）は先頭行。
  //
  // 現在の行から再計算しないのは意図的である。`initialIndex` が「変化する」ことが、一覧にカーソル移動を
  // 指示する手段になっている（useSelectionList の INITIALIZE 分岐はこれをユーザーのカーソルの上書きとして扱う）。
  // そのため、マウント中に行が消えたとき（例: バックグラウンドチェックの結果が届き「Update Now」が消える）に
  // 再計算すると、ユーザーが乗っている行からハイライトが先頭行（「Disable」）へ移り、次の Enter で
  // そちらが実行されてしまう。
  // 【補足】useState の初期化関数は初回だけ評価され、setter を受け取らないので以後は変化しない定数になる。
  const [initialIndex] = useState(() => {
    const index = actions.findIndex((item) => item.value === initialAction);
    return index < 0 ? 0 : index;
  });

  // 【補足】バージョンは外部由来の文字列なので stripUnsafeCharacters で制御文字を除去し、
  // インストール元 URL は redactUrlCredentials で埋め込まれた認証情報（user:pass@）を伏せてから表示する。
  return (
    <Box flexDirection="column" gap={1}>
      <Box flexDirection="column">
        <InfoRow label={t('Name:')}>{ext.name}</InfoRow>
        <InfoRow label={t('Version:')}>
          {stripUnsafeCharacters(ext.version ?? '')}
        </InfoRow>
        <InfoRow label={t('Scope:')}>{scope}</InfoRow>
        <InfoRow label={t('Status:')}>
          <Text color={isActive ? theme.status.success : theme.text.secondary}>
            {isActive ? t('active') : t('disabled')}
          </Text>
          {isFavorite ? <Text color={theme.status.warning}> ★</Text> : null}
        </InfoRow>
        {ext.installMetadata && (
          <InfoRow label={t('Source:')}>
            {redactUrlCredentials(ext.installMetadata.source)}
          </InfoRow>
        )}
        {ext.installMetadata?.originSource && (
          <InfoRow label={t('Origin:')}>
            {ext.installMetadata.originSource}
          </InfoRow>
        )}
        <InfoRow label={t('Components:')}>
          {extensionComponentsSummary(ext)}
        </InfoRow>
      </Box>

      <Box flexDirection="column">
        <Text color={theme.text.secondary}>{t('Actions')}</Text>
        <RadioButtonSelect
          items={actions}
          initialIndex={initialIndex}
          isFocused={isFocused}
          showNumbers={false}
          onSelect={onAction}
        />
      </Box>
    </Box>
  );
};
