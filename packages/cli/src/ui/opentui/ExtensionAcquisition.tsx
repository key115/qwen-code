/* eslint-disable react/no-unknown-property */
/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useLayoutEffect, useRef, useState } from 'react';
import { decodePasteBytes, type ScrollBoxRenderable } from '@opentui/core';
import { useKeyboard, usePaste } from '@opentui/react';
import type { ExtensionManager } from '@qwen-code/qwen-code-core/extension/extensionManager.js';
import { isExtensionCommittedWithWarningsError } from '@qwen-code/qwen-code-core/extension/extensionManager.js';
import type { ExtensionSetting } from '@qwen-code/qwen-code-core/extension/extensionSettings.js';
import type { ClaudeMarketplaceConfig } from '@qwen-code/qwen-code-core/extension/claude-converter.js';
import { redactUrlCredentials } from '@qwen-code/qwen-code-core/extension/redaction.js';
import { requestConsentOrFail } from '../../commands/extensions/consent.js';
import { t } from '../../i18n/index.js';
import { keyMatchers, Command } from '../keyMatchers.js';
import { getErrorMessage } from '../../utils/errors.js';
import {
  sanitizeTerminalLine,
  sanitizeTerminalText,
  truncateToWidth,
} from '../utils/textUtils.js';
import type { ExtensionsStatusMessage } from './dialogs-extensions.js';
import { OpenTuiActionConfirmation } from './dialogs-confirm.js';
import {
  DialogFrame,
  DialogSelect,
  FooterHint,
  useDialogSelect,
} from './dialogs-shared.js';
import {
  applyLineKey,
  windowLineAtCaret,
  endOfLine,
  insertAtCaret,
  type LineState,
} from './line-edit.js';
import { toOriginalKey } from './key-map.js';
import { isPrintableKeyInput } from './input-prompt-key.js';
import { C, SYNTAX } from './theme.js';
import { regionListWindow, wrappedRows } from './dialogs-core.js';

// 【補足】このファイルの役割: OpenTUI 版の拡張機能ダイアログで、拡張機能（またはマーケットプレイスの
// プラグイン）を対話的にインストールする処理と、その途中で必要になるユーザー入力 UI を提供する。
//   - useExtensionAcquisition(): インストール処理本体のフック。core の ExtensionManager に
//     「同意確認」「設定値入力」のコールバックを渡し、要求が来たら permission 状態を立てて UI を出す。
//   - OpenTuiExtensionPermission: permission の種類（consent / setting / choice）に応じた UI を描画する。
// 呼び出し元: packages/cli/src/ui/opentui/dialogs-extensions.tsx（useExtensionAcquisition(catalog) と
// <OpenTuiExtensionPermission>）。インストール開始は同ファイルの acquisition.install(source, scope, …)
// （Discover タブからは rememberScope=true、Sources タブからは false で呼ばれる）。
// 先頭の /** @jsxImportSource @opentui/react */ は JSX を React DOM ではなく OpenTUI の要素
// （<box>, <text>, <scrollbox> 等）に変換させるプラグマ。

// 【補足】インストール処理が使う依存（ExtensionManager と作業ディレクトリ cwd）と、
// ダイアログ側への通知コールバック（reload / onChanged / onStatus）の組。
// isCurrent はこのダイアログ（カタログ）がまだ有効かを返し、古い操作の結果を捨てるのに使われる。
export interface ExtensionCatalogContext {
  manager: ExtensionManager;
  cwd: string;
  isCurrent: () => boolean;
  reload: () => Promise<void>;
  onChanged: () => void;
  onStatus: (status: ExtensionsStatusMessage | null) => void;
}

// 【補足】インストール中にユーザーへ求める入力の種類（kind で判別する共用体）。
//   - consent: 拡張機能の内容（MCP サーバー等）を示して続行可否を尋ねる
//   - setting: 拡張機能が要求する設定値（API キー等。sensitive なら伏せ字）を入力させる
//   - choice : マーケットプレイスに複数プラグインがある場合にどれを入れるか選ばせる
// id は表示ごとに増える連番で、React の key に使い、別の要求に切り替わったとき UI 状態をリセットする。
type Permission =
  | {
      kind: 'consent';
      id: number;
      text: string;
      resolve: (yes: boolean) => void;
    }
  | {
      kind: 'setting';
      id: number;
      setting: ExtensionSetting;
      resolve: (value: string) => void;
      cancel: () => void;
    }
  | {
      kind: 'choice';
      id: number;
      marketplace: ClaudeMarketplaceConfig;
      resolve: (name: string) => void;
      cancel: () => void;
    };

const cancelled = () => new Error(t('Extension installation cancelled.'));

// 【補足】拡張機能インストールのフック。戻り値:
//   install(source, scope, rememberScope) — インストールを実行し、結果メッセージを返す（Promise）
//   permission — 現在ユーザーに表示すべき入力要求（無ければ null）
//   pending — インストール実行中か
// 同時に実行できるインストールは 1 つだけ（operation ref で排他）。
export function useExtensionAcquisition(context?: ExtensionCatalogContext) {
  // 【補足】latest は常に最新の context を指す ref。非同期処理の途中でも最新値を参照できる。
  const latest = useRef(context);
  latest.current = context;
  const mounted = useRef(false);
  const operation = useRef<{
    controller: AbortController;
    current: () => boolean;
  } | null>(null);
  const sequence = useRef(0);
  const [permission, setPermission] = useState<Permission | null>(null);
  const [pending, setPending] = useState(false);
  // 【補足】context（manager / cwd / isCurrent）が変わるかアンマウントされたら、実行中のインストールを
  // AbortController で中断し、表示中の入力要求も消す。
  useLayoutEffect(() => {
    mounted.current = true;
    setPermission(null);
    setPending(false);
    return () => {
      mounted.current = false;
      operation.current?.controller.abort();
      operation.current = null;
    };
  }, [context?.manager, context?.cwd, context?.isCurrent]);

  const install = async (
    source: string,
    scope: 'user' | 'project',
    rememberScope: boolean,
  ): Promise<ExtensionsStatusMessage> => {
    // 【補足】開始時点の context を捕捉する。既に別の操作が実行中なら即座にキャンセル扱い。
    const captured = latest.current;
    if (!captured || !captured.isCurrent() || operation.current)
      throw cancelled();
    const controller = new AbortController();
    // 【補足】owner.current() は「この操作がまだ有効か」を判定する: マウント中・自分が現在の操作・
    // 中断されていない・カタログがまだ有効・context の isCurrent 関数が差し替わっていない、のすべて。
    const owner = {
      controller,
      current: () =>
        mounted.current &&
        operation.current === owner &&
        !controller.signal.aborted &&
        captured.isCurrent() &&
        latest.current?.isCurrent === captured.isCurrent,
    };
    operation.current = owner;
    setPending(true);
    // 【補足】各 await の後で check() を呼び、無効になっていたら例外で処理を打ち切る。
    const check = () => {
      if (!owner.current()) throw cancelled();
    };
    // 【補足】ask は「UI に入力要求を出し、ユーザーの回答を Promise で待つ」汎用関数。
    // 1. create() で Permission を作り setPermission で表示する
    // 2. ユーザーの回答（resolve）・キャンセル（reject）・中断シグナル（abort）のいずれかで finish が 1 回だけ実行される
    // 3. finish は表示中の要求が自分なら消し、有効な回答なら値で resolve、それ以外はエラーで reject する
    // <T,> の末尾カンマは .tsx で JSX タグと誤認されないための書き方。
    const ask = <T,>(
      create: (
        id: number,
        resolve: (value: T) => void,
        reject: () => void,
      ) => Permission,
      cancellation = t('Extension installation cancelled.'),
    ): Promise<T> => {
      check();
      return new Promise<T>((resolve, reject) => {
        let settled = false;
        const finish = (accepted: boolean, value?: T) => {
          if (settled) return;
          settled = true;
          controller.signal.removeEventListener('abort', abort);
          if (mounted.current)
            setPermission((shown) => (shown === request ? null : shown));
          if (accepted && owner.current()) resolve(value as T);
          else reject(new Error(cancellation));
        };
        const abort = () => finish(false);
        const request = create(
          ++sequence.current,
          (value) => finish(true, value),
          abort,
        );
        controller.signal.addEventListener('abort', abort, { once: true });
        setPermission(request);
      });
    };
    try {
      const metadata = await captured.manager.parseInstallSource(
        source,
        captured.cwd,
      );
      check();
      // 【補足】マーケットプレイスが指定されプラグイン名が無い場合は、ユーザーに選ばせる。
      // 選択後、同名プラグインがちょうど 1 つであることを確認する（曖昧な選択を防ぐ）。
      if (metadata.marketplaceConfig && !metadata.pluginName) {
        const marketplace = metadata.marketplaceConfig;
        if (!marketplace.plugins.length)
          throw new Error(t('No plugins available in this marketplace.'));
        metadata.pluginName = await ask<string>(
          (id, resolve, cancel) => ({
            kind: 'choice',
            id,
            marketplace,
            resolve,
            cancel,
          }),
          t('Plugin selection cancelled.'),
        );
        check();
        if (
          marketplace.plugins.filter(
            (plugin) => plugin.name === metadata.pluginName,
          ).length !== 1
        )
          throw new Error(t('Select a unique plugin from the marketplace.'));
      }
      let name: string;
      const warnings: string[] = [];
      // 【補足】installExtension には同意確認コールバック（requestConsentOrFail で包み、拒否なら例外）と
      // 設定値入力コールバックを渡す。インストール先は user スコープかワークスペース（cwd）スコープ。
      // 中断シグナルも渡すので、ダイアログを閉じるとダウンロード等も中断される。
      try {
        const extension = await captured.manager.installExtension(
          metadata,
          (options) =>
            requestConsentOrFail(
              (text) =>
                ask<boolean>((id, resolve) => ({
                  kind: 'consent',
                  id,
                  text,
                  resolve,
                })),
              options,
            ),
          (setting) =>
            ask<string>(
              (id, resolve, cancel) => ({
                kind: 'setting',
                id,
                setting,
                resolve,
                cancel,
              }),
              t('Setting input cancelled'),
            ),
          captured.cwd,
          undefined,
          scope === 'user'
            ? { scope: 'user' }
            : { scope: 'workspace', workspacePath: captured.cwd },
          controller.signal,
        );
        name = extension.name;
      } catch (error) {
        // 【補足】インストール自体は確定したが警告付き、という特別なエラーは成功扱いにして警告を集める。
        if (!isExtensionCommittedWithWarningsError(error)) throw error;
        name = error.identity.name;
        warnings.push(getErrorMessage(error));
      }
      check();
      // 【補足】後処理（スコープ記録・再読み込み）の失敗はインストール失敗にせず、警告として結果に含める。
      if (rememberScope) {
        try {
          captured.manager.setExtensionScope(name, scope);
        } catch (error) {
          warnings.push(getErrorMessage(error));
        }
      }
      try {
        await captured.reload();
      } catch (error) {
        warnings.push(getErrorMessage(error));
      }
      check();
      // 【補足】警告文には URL の認証情報（user:pass@ など）が含まれうるので redactUrlCredentials で伏せる。
      return {
        type: warnings.length ? 'warning' : 'success',
        text: warnings.length
          ? `${t('Installed extension "{{name}}".', { name })} ${warnings.map((warning) => redactUrlCredentials(warning)).join('; ')}`
          : t('Installed extension "{{name}}".', { name }),
      };
    } finally {
      // 【補足】自分がまだ現在の操作なら後片付けする。abort() で未回答の ask を確実に reject させる。
      if (operation.current === owner) {
        operation.current = null;
        controller.abort();
        if (mounted.current) {
          setPending(false);
          setPermission(null);
        }
      }
    }
  };
  return { install, permission, pending };
}

// 【補足】入力要求の説明文を、指定行数の高さのスクロール領域に表示する。PageUp/PageDown でスクロール。
// markdown=true なら Markdown として描画する。sanitizeTerminalText で制御文字を除去し、
// 拡張機能由来の文字列が端末エスケープシーケンスを注入するのを防ぐ。
function PermissionText({
  text,
  width,
  rows,
  markdown = false,
}: {
  text: string;
  width: number;
  rows: number;
  markdown?: boolean;
}) {
  const scroll = useRef<ScrollBoxRenderable>(null);
  const count = Math.max(0, Math.min(rows, wrappedRows(text, width)));
  useKeyboard((event) => {
    if (event.eventType === 'release') return;
    const key = toOriginalKey(event);
    if (key.name === 'pageup') scroll.current?.scrollBy(-count);
    if (key.name === 'pagedown') scroll.current?.scrollBy(count);
  });
  return (
    <scrollbox ref={scroll} height={count} stickyScroll={false}>
      {markdown ? (
        <markdown
          content={sanitizeTerminalText(text)}
          syntaxStyle={SYNTAX}
          streaming={false}
        />
      ) : (
        <text fg={C.text}>{sanitizeTerminalText(text)}</text>
      )}
    </scrollbox>
  );
}

// 【補足】拡張機能の設定値を 1 行入力させる UI。
// - 行編集状態は ref に保持し、repaint で強制再描画する（キー入力ごとの state 更新の非同期性を避けるため【推測】）
// - sensitive な設定は伏せ字（*）表示し、貼り付け・入力は印字可能な ASCII（' '〜'~'）だけに制限する
// - settled ref で resolve/cancel の二重呼び出しを防ぐ
// - Enter は画面サイズが十分（高さ 10 以上・幅 8 以上）で空でないときだけ確定する
//   （内容が見えない状態で確定させないため【推測】）
export function ExtensionSettingInput({
  permission,
  width,
  height,
}: {
  permission: Extract<Permission, { kind: 'setting' }>;
  width: number;
  height: number;
}) {
  const state = useRef<LineState>(endOfLine(''));
  const [, repaint] = useState(0);
  const settled = useRef(false);
  const update = (next: LineState) => {
    state.current = next;
    repaint((n) => n + 1);
  };
  const insert = (text: string) =>
    update(
      insertAtCaret(
        state.current,
        permission.setting.sensitive
          ? [...text].filter((char) => char >= ' ' && char <= '~').join('')
          : text,
      ),
    );
  useKeyboard((event) => {
    if (settled.current || event.eventType === 'release') return;
    const key = toOriginalKey(event);
    if (key.name === 'escape') {
      settled.current = true;
      permission.cancel();
    } else if (key.name === 'return') {
      if (height >= 10 && width >= 8 && state.current.text.trim()) {
        settled.current = true;
        permission.resolve(state.current.text);
      }
    } else if (
      !permission.setting.sensitive &&
      keyMatchers[Command.CLEAR_INPUT](key)
    ) {
      update(endOfLine(''));
    } else if (key.ctrl && key.name === 'u') update(endOfLine(''));
    else {
      const next = applyLineKey(state.current, key);
      if (next) update(next);
      else if (isPrintableKeyInput(event)) insert(event.sequence);
    }
  });
  usePaste((event) => {
    if (settled.current) return;
    event.preventDefault();
    insert(decodePasteBytes(event.bytes));
  });
  // 【補足】id の 'screen-reader-protected-input' は screen-reader-presentation.ts で機密入力として扱われ、
  // 読み上げ時は内容の代わりに「Protected input」と伝える目印になる。
  const visible = permission.setting.sensitive
    ? {
        text: '*'.repeat([...state.current.text].length),
        cursor: state.current.cursor,
      }
    : state.current;
  const spans = windowLineAtCaret(visible, Math.max(0, width - 3));
  const before = sanitizeTerminalText(spans.before);
  const after = sanitizeTerminalText(spans.after);
  return (
    <DialogFrame>
      <text fg={C.accent}>
        {truncateToWidth(sanitizeTerminalLine(permission.setting.name), width)}
      </text>
      <PermissionText
        text={permission.setting.description}
        width={width}
        rows={
          height -
          8 -
          Math.max(
            0,
            wrappedRows(t('Press Enter to submit, Escape to cancel'), width) -
              1,
          )
        }
      />
      <box
        id={
          permission.setting.sensitive
            ? 'screen-reader-protected-input'
            : 'screen-reader-input-line'
        }
        flexDirection="row"
      >
        <text fg={C.accent}>{'> '}</text>
        {before ? <text fg={C.text}>{before}</text> : null}
        <text bg={C.accent}>{sanitizeTerminalText(spans.at) || ' '}</text>
        {after ? <text fg={C.text}>{after}</text> : null}
      </box>
      <FooterHint text={t('Press Enter to submit, Escape to cancel')} />
    </DialogFrame>
  );
}

// 【補足】マーケットプレイス内のプラグインを一覧から選ばせる UI。
// regionListWindow で画面高さから表示可能な行数を計算し、0 行なら選択を受け付けない。
// 数字キー 1〜9 で直接選択もできる。
export function ExtensionPluginChoice({
  permission,
  width,
  height,
}: {
  permission: Extract<Permission, { kind: 'choice' }>;
  width: number;
  height: number;
}) {
  const items = permission.marketplace.plugins.map((plugin) => ({
    key: plugin.name,
    value: plugin.name,
    label: plugin.name,
    description: plugin.description,
  }));
  const settled = useRef(false);
  const footer = t(
    'Use ↑↓ or j/k to navigate, Enter to select, Escape to cancel',
  );
  const window = regionListWindow(
    height,
    { fixed: 10, runs: [{ text: footer, width }] },
    items.length,
    10,
  );
  const select = useDialogSelect({
    items,
    numbers: false,
    maxItemsToShow: window.maxItemsToShow,
    onSelect: (name) => {
      if (window.maxItemsToShow > 0 && !settled.current) {
        settled.current = true;
        permission.resolve(name);
      }
    },
  });
  useKeyboard((event) => {
    if (settled.current || event.eventType === 'release') return;
    const key = toOriginalKey(event);
    if (key.name === 'escape') {
      settled.current = true;
      permission.cancel();
    } else if (window.maxItemsToShow > 0 && /^[1-9]$/.test(key.sequence)) {
      select.selectIndex(Number(key.sequence) - 1);
    }
  });
  return (
    <DialogFrame>
      <text fg={C.accent}>
        {t('Select a plugin from "{{name}}"', {
          name: truncateToWidth(
            sanitizeTerminalLine(permission.marketplace.name),
            Math.max(1, width - 24),
          ),
        })}
      </text>
      <DialogSelect
        items={items}
        activeIndex={select.activeIndex}
        scrollOffset={select.scrollOffset}
        maxItemsToShow={window.maxItemsToShow}
        showScrollArrows={window.showScrollArrows}
        showNumbers={false}
        onHover={select.highlightIndex}
        onSelectIndex={select.selectIndex}
        renderLabel={(item) => (
          <text fg={C.text}>
            {truncateToWidth(
              sanitizeTerminalLine(item.label),
              Math.max(1, width - 2),
            )}
          </text>
        )}
      />
      {items[select.activeIndex]?.description ? (
        <PermissionText
          text={items[select.activeIndex].description!}
          width={width}
          rows={3}
        />
      ) : null}
      <FooterHint text={footer} />
    </DialogFrame>
  );
}

// 【補足】permission.kind に応じて入力 UI を切り替える振り分けコンポーネント。
// consent の場合は「はい/いいえ」の確認 UI を出し、「はい」は画面が十分大きい（高さ 12 以上・幅 8 以上）
// ときだけ受け付ける。説明文が読めない状態での同意を防ぐため【推測】。
export function OpenTuiExtensionPermission({
  permission,
  width,
  availableTerminalHeight: height,
}: {
  permission: Permission;
  width: number;
  availableTerminalHeight: number;
}) {
  if (permission.kind === 'setting')
    return (
      <ExtensionSettingInput
        key={permission.id}
        permission={permission}
        width={width}
        height={height}
      />
    );
  if (permission.kind === 'choice')
    return (
      <ExtensionPluginChoice
        key={permission.id}
        permission={permission}
        width={width}
        height={height}
      />
    );
  return (
    <OpenTuiActionConfirmation
      key={permission.id}
      prompt={
        <PermissionText
          markdown
          text={permission.text + '\n\n' + t('Do you want to continue?')}
          width={width}
          rows={
            height -
            8 -
            wrappedRows(
              t('↑↓ to choose · Enter to confirm · Esc to cancel'),
              width,
            )
          }
        />
      }
      onResolve={(yes) => {
        if (!yes || (height >= 12 && width >= 8)) permission.resolve(yes);
      }}
    />
  );
}
