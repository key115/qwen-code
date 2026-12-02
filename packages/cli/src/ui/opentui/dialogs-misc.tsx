/* eslint-disable react/no-unknown-property */
/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Compact native OpenTUI dialogs for the remaining long-tail commands
 * (M3, #8677): editor/auth/trust/delete/resume/branch/rewind/diff/
 * arena/subagent_create/subagent_list. Each mounts a real panel (info or
 * confirm) instead of "unsupported". Heavy ones (diff/resume/arena/subagents/
 * editor) are compact here and get fidelity passes in M4.
 *
 * 日本語
 * 残りの細かなコマンド群（M3, #8677）向けの、コンパクトな OpenTUI ネイティブのダイアログ:
 * editor/auth/trust/delete/resume/branch/rewind/diff/arena/subagent_create/subagent_list。
 * それぞれ「未対応（unsupported）」と出す代わりに、実際のパネル（情報表示または確認）をマウントする。
 * 重いもの（diff/resume/arena/subagents/editor）はここでは簡易版で、M4 で忠実度を高める予定。
 */

// 【補足】このファイルの役割:
//  - OpenTUI 版の「その他」ダイアログ群（エディター設定 / フォルダー信頼 / セッション削除・再開 /
//    ブランチ / 巻き戻し / git diff / サブエージェント作成・一覧）を提供する。
//  - 共通の枠コンポーネント Shell と、その枠が消費する行数を返す shellBodyChromeRows も export しており、
//    dialogs-auth.tsx からも使われる。readHooksEnabled は dialogs-hooks.tsx から使われる。
//  - 主な利用元: opentui-dialog-mount.tsx（ダイアログ種別ごとに各コンポーネントをマウント）。
//  - 【注意: 実装との差異】冒頭説明は auth/arena も挙げているが、このファイルに auth/arena の
//    ダイアログ実装は無い（auth は dialogs-auth.tsx、arena は dialogs-arena.tsx にある）。
//    また Branch / Rewind ダイアログは現在 opentui-dialog-mount.tsx からは参照されていない。

import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import wrapAnsi from 'wrap-ansi';
import { useRenderer, useTerminalDimensions } from '@opentui/react';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { Logger } from '@qwen-code/qwen-code-core/core/logger.js';
import type { SessionListItem } from '@qwen-code/qwen-code-core/services/sessionService.js';
import type { EditorType } from '@qwen-code/qwen-code-core/utils/editor.js';
import {
  allowEditorTypeInSandbox,
  checkHasEditorType,
  isEditorAvailable,
} from '@qwen-code/qwen-code-core/utils/editor.js';
import { NO_EXEC_CONFIG } from '@qwen-code/qwen-code-core/utils/gitUtils.js';
import { SettingScope, type LoadedSettings } from '../../config/settings.js';
import {
  EDITOR_DISPLAY_NAMES,
  editorSettingsManager,
} from '../editors/editorSettingsManager.js';
import { getScopeItems } from '../../config/dialogScopeUtils.js';
import { t } from '../../i18n/index.js';
import {
  scrollDialogLayout,
  wrappedRows,
  type DialogListItem,
} from './dialogs-core.js';
import {
  DialogFrame,
  DialogSelect,
  dialogContentWidth,
  useDialogFrameKeys,
  useDialogSelect,
} from './dialogs-shared.js';
import { truncateToWidth } from '../utils/textUtils.js';
import { clampDialogHeight } from '../utils/layoutUtils.js';
import { C } from './theme.js';
import { useGitBranchName } from '../hooks/useGitBranchName.js';
import { useDeleteCommand } from '../hooks/useDeleteCommand.js';
import { OpenTuiSessionPicker } from './session-picker.js';

// 【補足】Esc キー（生の入力シーケンス '\x1b'）でダイアログを閉じるフック。
// useKeyboard ではなくレンダラーの生入力ハンドラーに登録し、true を返すと「処理済み」として
// 他のハンドラーへ伝播させない。useLayoutEffect の戻り値（クリーンアップ関数）でアンマウント時に解除する。
function useEsc(onClose: () => void) {
  const renderer = useRenderer();
  useLayoutEffect(() => {
    const onRaw = (seq: string): boolean => {
      if (seq !== '\x1b') return false;
      onClose();
      return true;
    };
    renderer.addInputHandler(onRaw);
    return () => renderer.removeInputHandler(onRaw);
  }, [renderer, onClose]);
}

// 【補足】ダイアログ共通の外枠（タイトル + 本文）。bodyLayout が compact（端末が低い）なら
// タイトルと上下パディングを省き、border=false なら枠線自体も消して行数を節約する。
// key を compact/border の状態で切り替えているのは、レイアウトが変わったときに box を作り直させるため【推測】。
// onClose は型には含まれるが、この関数内では使われていない（呼び出し側との互換のため受け取るだけ【推測】）。
export function Shell({
  title,
  children,
  borderStyle = 'rounded',
  shrinkable = false,
  bodyLayout,
}: {
  title: string;
  onClose?: () => void;
  children?: ReactNode;
  /** ink's AuthDialog frames itself with `borderStyle="single"`; the rest round. （ink の AuthDialog は `borderStyle="single"` の枠を使い、他は角丸） */
  borderStyle?: 'rounded' | 'single';
  /**
   * Static bodies (auth, trust, the placeholder pickers) set this: with no
   * windowed list to protect, a short region sheds their blank rows the way
   * ink's dialogs shed them, instead of clipping the border and footer off a
   * body that would fit one row later.
   *
   * 日本語
   * 静的な本文（auth、trust、仮のピッカー類）はこれを指定する。守るべきウィンドウ付き一覧が無いので、
   * 領域が低いときは ink のダイアログと同様に空白行を削って縮める。こうしないと、あと 1 行あれば
   * 収まる本文でも枠線やフッターが切り落とされてしまう。
   */
  shrinkable?: boolean;
  bodyLayout?: ReturnType<typeof scrollDialogLayout>;
}) {
  return (
    // The rule measured for the list-carrying dialog frames in the fixed
    // region: stay unshrinkable. A shrinkable frame lets a short region take
    // the deficit out of the body's only unsized child, dropping text rows
    // from the middle of a list while the keys keep committing them; an
    // unshrinkable frame keeps its rows contiguous and lets the region's clip
    // cut the tail, the way ink clips /stats. The clip cuts child text but
    // not the frame's own border strokes, so a body with an explicit height
    // (/diff's and /subagents' scrollboxes) must window that height from the
    // region budget rather than rely on the clip alone.
    //
    // 日本語
    // 固定領域内の、一覧を持つダイアログ枠のために測定したルール: 縮まない（unshrinkable）ままにする。
    // 縮む枠だと、低い領域では本文中の唯一サイズ未指定の子から不足分が差し引かれ、一覧の途中の
    // テキスト行が消える（なのにキー操作ではその行が選択されてしまう）。縮まない枠なら行は連続したまま、
    // 領域のクリップが末尾を切り落とす（ink が /stats を切るのと同じ）。ただしクリップは子のテキストは
    // 切るが枠自身の罫線は切らないため、高さを明示した本文（/diff や /subagents のスクロールボックス）は
    // クリップ任せにせず、その高さを領域の行予算からウィンドウ化して求める必要がある。
    <box
      key={bodyLayout?.compact ? `compact-${bodyLayout.border}` : 'normal'}
      flexDirection="column"
      borderStyle={borderStyle}
      border={bodyLayout?.border === false ? [] : true}
      borderColor={C.borderDefault}
      paddingLeft={1}
      paddingRight={1}
      paddingTop={bodyLayout?.compact ? 0 : 1}
      paddingBottom={bodyLayout?.compact ? 0 : 1}
      flexShrink={shrinkable ? 1 : 0}
    >
      {!bodyLayout?.compact ? (
        <text fg={C.text} attributes={1}>
          {title}
        </text>
      ) : null}
      {children}
    </box>
  );
}

/** The Shell frame's rows above a sized body: border and padding (4), the
 * title measured at the shell's content width — a long localized title wraps
 * to rows a flat count never pays, and the unshrinkable frame grows past the
 * region by the difference — and the body's marginTop (1).
 *
 * 日本語
 * サイズ指定された本文の上にある Shell 枠の行数: 枠線とパディング (4)、Shell の内容幅で測った
 * タイトルの行数（ローカライズされた長いタイトルは折り返して複数行になる。固定値で数えると
 * その差の分だけ縮まない枠が領域からはみ出す）、そして本文の marginTop (1)。
 * 【補足】OpenTuiDiffDialog / OpenTuiSubagentListDialog や dialogs-auth.tsx が、
 * scrollDialogLayout（dialogs-core.ts）に渡す「本文以外の行数」として使う。 */
export function shellBodyChromeRows(
  title: string,
  contentWidth: number,
): number {
  return 5 + wrappedRows(title, contentWidth);
}
// 【補足】/diff と /subagents のスクロール本文の最大行数（端末が低ければさらに小さくなる）。
const DIFF_BODY_ROWS = 14;
const SUBAGENTS_BODY_ROWS = 12;

// 【補足】「ラベル（幅 22 固定）: 値」の 1 行を描く小さな表示用コンポーネント。
const Row = ({ label, value }: { label: string; value: string }) => (
  <box flexDirection="row">
    <box width={22}>
      <text fg={C.dim}>{label}</text>
    </box>
    <box flexGrow={1}>
      <text fg={C.text}>{value}</text>
    </box>
  </box>
);

// 【補足】このファイルのダイアログが共通で受け取る props の型。`type P = {...}` は型エイリアスで、
// Java のインターフェースのように「形」だけを定義する（実行時には存在しない）。
type P = {
  config?: Config;
  settings: LoadedSettings;
  onClose: () => void;
  /** The popup region's row budget, for bodies that window themselves. （ポップアップ領域の行予算。自前で表示範囲を決める本文用） */
  availableTerminalHeight?: number;
  /** Delete/Resume report their outcome as a command-style message. （Delete/Resume は結果をコマンド出力風のメッセージで報告する） */
  notify?: (text: string, level?: 'info' | 'error') => void;
  /** Resume: sessions pre-filtered by the command (multiple title matches). （Resume 用: コマンド側で絞り込み済みのセッション一覧。タイトルが複数一致した場合） */
  matchedSessions?: SessionListItem[];
  /** Resume: selection runs the real session switch (host.handleResume). （Resume 用: 選択すると実際のセッション切り替え（host.handleResume）を実行する） */
  onSelect?: (sessionId: string) => void;
};

/**
 * ink EditorSettingsDialog parity: two-pane dialog — left a radio list of
 * available editors (unavailable ones disabled, like RadioButtonSelect over
 * editorSettingsManager displays), Tab switches to the User/Workspace scope
 * list and back; right pane shows the merged preference. Enter persists via
 * settings.setValue (useEditorSettings.handleEditorSelect guard included).
 *
 * 日本語
 * ink の EditorSettingsDialog と同等の 2 ペイン構成のダイアログ。左は利用可能なエディターの
 * ラジオリスト（editorSettingsManager の表示用データを RadioButtonSelect で出すのと同様に、
 * 使えないものは無効化表示）。Tab で User/Workspace のスコープ一覧へ切り替え、もう一度 Tab で戻る。
 * 右ペインはマージ後（全スコープ統合後）の設定値を表示する。Enter で settings.setValue により保存する
 * （useEditorSettings.handleEditorSelect と同じガードも含む）。
 */
export function OpenTuiEditorDialog({ settings, onClose, notify }: P) {
  const { width } = useTerminalDimensions();
  // 【補足】useMemo の依存配列が [] なので、エディター一覧はマウント時に 1 回だけ取得する。
  const editors = useMemo(
    () => editorSettingsManager.getAvailableEditorDisplays(),
    [],
  );
  // 【補足】mode: 左ペインでどちらの一覧を操作中か / scope: 保存先スコープ / error: 保存失敗時の表示文。
  const [mode, setMode] = useState<'editor' | 'scope'>('editor');
  const [scope, setScope] = useState<SettingScope>(SettingScope.User);
  const [error, setError] = useState<string | null>(null);
  // 【補足】指定スコープに保存済みの preferredEditor が一覧の何番目かを返す（無ければ 0）。
  const scopeIndexOf = (s: SettingScope) => {
    const pref = settings.forScope(s).settings.general?.preferredEditor;
    const idx = pref ? editors.findIndex((e) => e.type === pref) : 0;
    return idx >= 0 ? idx : 0;
  };

  const editorItems: Array<
    DialogListItem<EditorType | 'not_set'> & {
      label: string;
    }
  > = editors.map((e) => ({
    key: e.type,
    value: e.type,
    label: e.name,
    disabled: e.disabled,
  }));
  const editorList = useDialogSelect({
    items: editorItems,
    initialIndex: scopeIndexOf(scope),
    focused: mode === 'editor',
    numbers: mode === 'editor',
    // ink keys its editor list by the selected scope, so coming back from the
    // scope step re-seats the cursor on that scope's stored preference.
    // ink はエディター一覧を選択中スコープでキー付けしているため、スコープ選択から戻ると
    // カーソルがそのスコープに保存済みの設定位置に置き直される。
    resyncKey: scope,
    onSelect: (picked) => {
      // 【補足】'not_set' は「未設定に戻す」選択肢。undefined を保存すると、そのスコープの
      // preferredEditor は値の無い（未設定）扱いになる。
      const editorType = picked === 'not_set' ? undefined : picked;
      // useEditorSettings.handleEditorSelect's guard: an editor that is not
      // installed, or not allowed in a sandbox, is not persisted.
      // useEditorSettings.handleEditorSelect と同じガード: インストールされていない、
      // またはサンドボックス内で許可されていないエディターは保存しない。
      if (
        editorType &&
        (!checkHasEditorType(editorType) ||
          !allowEditorTypeInSandbox(editorType))
      ) {
        return;
      }
      // 【補足】保存に成功したら notify で結果を通知して閉じる。失敗時はダイアログを開いたまま
      // エラーを上部に表示する（`notify?.(...)` は notify が未指定なら何もしないオプショナル呼び出し）。
      try {
        settings.setValue(scope, 'general.preferredEditor', editorType);
        notify?.(
          `Editor preference ${editorType ? `set to "${editorType}"` : 'cleared'} in ${scope} settings.`,
        );
      } catch (err) {
        setError(`Failed to set editor preference: ${err}`);
        return;
      }
      onClose();
    },
  });

  const scopeItems = useMemo(
    () =>
      getScopeItems().map((item) => ({
        key: item.value,
        value: item.value,
        label: t(item.label),
      })),
    [],
  );
  const initialScopeIndex = scopeItems.findIndex(
    (item) => item.value === scope,
  );
  const scopeList = useDialogSelect({
    items: scopeItems,
    initialIndex: initialScopeIndex >= 0 ? initialScopeIndex : 0,
    focused: mode === 'scope',
    numbers: mode === 'scope',
    // ink's handleScopeSelect only records the scope and steps back; the
    // editor row's Enter is what persists.
    // ink の handleScopeSelect はスコープを記録して一つ前の段階に戻るだけ。
    // 実際に保存するのはエディター行での Enter。
    onSelect: (next) => {
      setScope(next);
      setMode('editor');
    },
    // ink: highlighting a scope previews that scope's current preference.
    // ink と同じ: スコープをハイライトすると、そのスコープの現在の設定をプレビューする。
    onHighlight: (next) => setScope(next),
  });

  useDialogFrameKeys({
    onTab: () => setMode((m) => (m === 'editor' ? 'scope' : 'editor')),
    onEscape: onClose,
  });

  // 【補足】もう一方のスコープにも設定があるかを調べ、「(Also modified in …)」/「(Modified in …)」の
  // 注記を作る。どちらのスコープの値が実際に効くか（上書き関係）をユーザーに気付かせるため。
  const otherScope =
    scope === SettingScope.User ? SettingScope.Workspace : SettingScope.User;
  const otherModified =
    settings.forScope(otherScope).settings.general?.preferredEditor !==
    undefined;
  const scopeMessage = otherModified
    ? settings.forScope(scope).settings.general?.preferredEditor !== undefined
      ? `(Also modified in ${otherScope})`
      : `(Modified in ${otherScope})`
    : '';

  const merged = settings.merged.general?.preferredEditor;
  const mergedName =
    merged && isEditorAvailable(merged as EditorType)
      ? EDITOR_DISPLAY_NAMES[merged as EditorType]
      : 'None';

  // ink's left column is 45% of the dialog's content width and pads two more
  // columns, and its hint is `wrap="truncate"` inside that box, so the budget
  // is the column's own rather than the dialog's.
  // ink の左列はダイアログ内容幅の 45% で、さらに 2 桁のパディングがあり、ヒントはその箱の中で
  // `wrap="truncate"`（はみ出しは切り詰め）なので、幅の予算はダイアログ全体ではなく左列自身の幅になる。
  const hintWidth = Math.floor(dialogContentWidth(width) * 0.45) - 2;

  return (
    <box flexDirection="column">
      {error && (
        <box marginBottom={1}>
          <text fg={C.red}>{error}</text>
        </box>
      )}
      <DialogFrame>
        <box flexDirection="row">
          <box flexDirection="column" width="45%" paddingRight={2}>
            {mode === 'editor' ? (
              <box flexDirection="column">
                <box flexDirection="row">
                  <text fg={C.text} attributes={1}>
                    {'> '}
                    {t('Select Editor')}{' '}
                  </text>
                  <text fg={C.dim}>{scopeMessage}</text>
                </box>
                <box flexDirection="column" marginTop={1}>
                  <DialogSelect
                    items={editorList.items}
                    activeIndex={editorList.activeIndex}
                    scrollOffset={editorList.scrollOffset}
                    showNumbers={mode === 'editor'}
                    focused={mode === 'editor'}
                    onHover={editorList.setActiveIndex}
                    onSelectIndex={editorList.selectIndex}
                    onWheel={(direction) =>
                      editorList.setActiveIndex(
                        editorList.activeIndexRef.current +
                          (direction === 'down' ? 1 : -1),
                      )
                    }
                    renderLabel={(item, { titleColor }) => (
                      <text fg={titleColor}>{item.label}</text>
                    )}
                  />
                </box>
              </box>
            ) : (
              <box flexDirection="column">
                <text fg={C.text} attributes={1}>
                  {'> '}
                  {t('Apply To')}
                </text>
                <box flexDirection="column" marginTop={1}>
                  <DialogSelect
                    items={scopeList.items}
                    activeIndex={scopeList.activeIndex}
                    scrollOffset={scopeList.scrollOffset}
                    showNumbers={mode === 'scope'}
                    focused={mode === 'scope'}
                    onHover={scopeList.setActiveIndex}
                    onSelectIndex={scopeList.selectIndex}
                    onWheel={(direction) =>
                      scopeList.setActiveIndex(
                        scopeList.activeIndexRef.current +
                          (direction === 'down' ? 1 : -1),
                      )
                    }
                    renderLabel={(item, { titleColor }) => (
                      <text fg={titleColor}>{item.label}</text>
                    )}
                  />
                </box>
              </box>
            )}
            <box marginTop={1}>
              <text fg={C.dim}>
                {truncateToWidth(
                  mode === 'editor'
                    ? t('(Use Enter to select, Tab to configure scope)')
                    : t('(Use Enter to apply scope, Tab to go back)'),
                  hintWidth,
                )}
              </text>
            </box>
          </box>
          <box flexDirection="column" width="55%" paddingLeft={2}>
            <text fg={C.text} attributes={1}>
              {t('Editor Preference')}
            </text>
            <box marginTop={1} flexDirection="column">
              <text fg={C.dim}>
                {t(
                  'These editors are currently supported. Please note that some editors cannot be used in sandbox mode.',
                )}
              </text>
              <box flexDirection="row" marginTop={1}>
                <text fg={C.dim}>{`${t('Your preferred editor is:')} `}</text>
                <text
                  fg={mergedName === 'None' ? C.red : C.purple}
                  attributes={1}
                >
                  {mergedName}
                </text>
                <text fg={C.dim}>{'.'}</text>
              </box>
            </box>
          </box>
        </box>
      </DialogFrame>
    </box>
  );
}

// 【補足】/trust: 現在のフォルダーが「信頼済み」かを表示するだけの情報パネル。
// 未信頼フォルダーでは特権的な承認モード（自動承認など）が使えないことを案内する。
export function OpenTuiTrustDialog({ config, onClose }: P) {
  useEsc(onClose);
  const trusted = config?.isTrustedFolder?.() ?? false;
  return (
    <Shell title="Trust" onClose={onClose} shrinkable>
      <box flexDirection="column" marginTop={1}>
        <Row label="Folder trusted:" value={trusted ? 'yes' : 'no'} />
        <text fg={C.dim}>
          {'Untrusted folders block privileged approval modes.'}
        </text>
      </box>
    </Shell>
  );
}

/**
 * Session deletion: the same picker ink's `/delete` mounts, driven by ink's own
 * `useDeleteCommand` so the single-delete guard, the batch-delete mutex and
 * every outcome message are shared rather than re-worded. The live session is
 * disabled in place instead of filtered out, matching ink.
 *
 * 日本語
 * セッション削除: ink の `/delete` がマウントするのと同じピッカーを、ink 自身の `useDeleteCommand` で
 * 動かす。これにより、単一削除のガード、一括削除の排他制御（mutex）、すべての結果メッセージを
 * 書き直さずに共有できる。現在使用中のセッションは一覧から除外せず、その場で無効化表示する（ink と同じ）。
 * 【補足】useDeleteCommand は本来 ink の履歴へ addItem で結果を追加するが、ここでは addItem を
 * notify に差し替えて OpenTUI 側のメッセージとして表示している（戻り値 0 はダミーの項目 ID）。
 */
export function OpenTuiDeleteDialog({
  config,
  onClose,
  notify,
  availableTerminalHeight,
  logger,
}: P & { logger?: Logger | null }) {
  const currentBranch = useGitBranchName(config?.getTargetDir() ?? '');
  const currentSessionId = config?.getSessionId() ?? '';
  const { handleDelete, handleDeleteMany } = useDeleteCommand({
    config: config ?? null,
    logger,
    addItem: (item) => {
      if ('text' in item) {
        notify?.(String(item.text), item.type === 'error' ? 'error' : 'info');
      }
      return 0;
    },
  });
  const disabledIds = useMemo(
    () => (currentSessionId ? [currentSessionId] : undefined),
    [currentSessionId],
  );
  return (
    <OpenTuiSessionPicker
      sessionService={config?.getSessionService() ?? null}
      currentBranch={currentBranch}
      title={t('Delete Session')}
      availableTerminalHeight={availableTerminalHeight}
      onSelect={(sessionId) => {
        onClose();
        handleDelete(sessionId);
      }}
      onCancel={onClose}
      enableMultiSelect
      onConfirmMulti={(sessionIds) => {
        onClose();
        handleDeleteMany(sessionIds);
      }}
      disabledIds={disabledIds}
    />
  );
}

/**
 * Interactive resume picker: ink mounts the same `SessionPicker` here, with the
 * command's pre-filtered list when `/resume <fuzzy-title>` matched more than one
 * session and the paginated listing otherwise.
 *
 * 日本語
 * 対話的な再開（resume）ピッカー: ink もここで同じ `SessionPicker` をマウントする。
 * `/resume <曖昧なタイトル>` が複数セッションに一致した場合はコマンド側で絞り込んだ一覧を、
 * それ以外はページング付きの全一覧を表示する。
 * 【補足】選択時は先にダイアログを閉じてから onSelect（host.handleResume）でセッションを切り替える。
 */
export function OpenTuiResumeDialog({
  config,
  onClose,
  matchedSessions,
  onSelect,
  availableTerminalHeight,
}: P) {
  const currentBranch = useGitBranchName(config?.getTargetDir() ?? '');
  return (
    <OpenTuiSessionPicker
      sessionService={config?.getSessionService() ?? null}
      currentBranch={currentBranch}
      initialSessions={matchedSessions}
      availableTerminalHeight={availableTerminalHeight}
      enablePreview
      onSelect={(sessionId) => {
        onClose();
        onSelect?.(sessionId);
      }}
      onCancel={onClose}
    />
  );
}

// 【補足】/branch の説明だけを出す仮パネル（会話を分岐させる実処理はここには無い）。
export function OpenTuiBranchDialog({ onClose }: P) {
  useEsc(onClose);
  return (
    <Shell title="Branch" onClose={onClose} shrinkable>
      <box flexDirection="column" marginTop={1}>
        <text fg={C.dim}>
          {'Creates a fork of the current session to explore a new path.'}
        </text>
      </box>
    </Shell>
  );
}

/**
 * The real hooks switch is the top-level `disableAllHooks` setting (default
 * false = enabled); `hooks` is an event-name → hook-arrays map with no
 * `enabled` field. Runtime additionally disables hooks in bare/safe mode
 * (config.getDisableAllHooks).
 *
 * 日本語
 * フックの実際のオン/オフは最上位の `disableAllHooks` 設定（既定 false = 有効）で決まる。
 * `hooks` はイベント名 → フック配列のマップで、`enabled` フィールドは持たない。
 * 実行時は、bare/safe モードでもフックが追加で無効化される（config.getDisableAllHooks）。
 * 【補足】config があれば実行時の判定（getDisableAllHooks）を優先し、無ければ設定ファイルの
 * マージ結果から読む。dialogs-hooks.tsx は config を渡さず（undefined）設定値だけで判定している。
 * `Pick<Config, 'getDisableAllHooks'>` は Config 型からそのメソッドだけを取り出した型で、
 * テストで小さなスタブを渡しやすくする。
 */
export function readHooksEnabled(
  config: Pick<Config, 'getDisableAllHooks'> | undefined,
  settings: LoadedSettings,
): boolean {
  return config?.getDisableAllHooks
    ? !config.getDisableAllHooks()
    : !(
        (settings.merged as { disableAllHooks?: boolean }).disableAllHooks ??
        false
      );
}

// 【補足】/rewind の説明だけを出す仮パネル（チェックポイントへの巻き戻し本体は session-rewind.tsx 側）。
export function OpenTuiRewindDialog({ onClose }: P) {
  useEsc(onClose);
  return (
    <Shell title="Rewind" onClose={onClose} shrinkable>
      <box flexDirection="column" marginTop={1}>
        <text fg={C.dim}>
          {'Checkpoints let you rewind the conversation to an earlier turn.'}
        </text>
      </box>
    </Shell>
  );
}

// 【補足】/diff: 作業ツリーの `git diff` 結果をスクロール表示するダイアログ。
// 処理の流れ:
//  1. シェル実行サンドボックスが有効なら git を実行せず、Shell ツール経由で実行するよう案内文を出す。
//  2. そうでなければ node:child_process を動的 import し、execFile で git diff を非同期実行する。
//  3. 結果を最大 200 行に切り詰めて state に入れ、+ 行は緑、- 行は赤で表示する。
export function OpenTuiDiffDialog({
  config,
  onClose,
  availableTerminalHeight,
}: P) {
  useEsc(onClose);
  const sandboxed = Boolean(config?.getShellExecutionSandbox?.());
  // The Shell frame's chrome (border and padding 4, title 1, the scrollbox's
  // margin 1) leaves the body region - 6 rows: the unshrinkable frame's
  // natural height then never exceeds the region, so the bottom border stays
  // inside it instead of painting past it.
  //
  // 日本語
  // Shell 枠の固定部分（枠線とパディング 4、タイトル 1、スクロールボックスの余白 1）を除くと、
  // 本文に使えるのは領域の高さ − 6 行。こうすれば縮まない枠の自然な高さが領域を超えないので、
  // 下の枠線が領域の外にはみ出して描画されることがない。
  // 【補足】実際にはタイトルの折り返し行数も shellBodyChromeRows で考慮している。
  const regionHeight = clampDialogHeight(availableTerminalHeight);
  const { width } = useTerminalDimensions();
  const bodyLayout = scrollDialogLayout(
    regionHeight,
    shellBodyChromeRows('Diff', dialogContentWidth(width)),
    DIFF_BODY_ROWS,
  );
  const [lines, setLines] = useState<string[]>([]);
  // 【補足】alive フラグは、非同期処理の完了前にダイアログが閉じられた（アンマウントされた）場合に
  // setState を呼ばないためのもの。useEffect の戻り値（クリーンアップ）で false にする。
  // NO_EXEC_CONFIG は「git が外部プログラムを実行し得る設定」を無効化する `-c` 引数
  // （`-c core.fsmonitor= -c log.showSignature=false`。packages/core/src/utils/gitUtils.ts）。--no-ext-diff / --no-textconv も外部プログラムを
  // 起動させないためのもので、リポジトリ内の悪意ある git 設定による任意コード実行を防ぐ。
  // エラーは無視し（_err）、取得できた stdout だけを表示する。
  useEffect(() => {
    if (sandboxed) return;
    let alive = true;
    import('node:child_process')
      .then(({ execFile }) => {
        if (!alive) return;
        execFile(
          'git',
          [
            ...NO_EXEC_CONFIG,
            'diff',
            '--no-ext-diff',
            '--no-textconv',
            '--color=never',
          ],
          { maxBuffer: 1024 * 1024 * 8 },
          (_err, stdout) => {
            if (alive)
              setLines(
                (stdout ?? '').split('\n').filter(Boolean).slice(0, 200),
              );
          },
        );
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [sandboxed]);
  return (
    <Shell title="Diff" onClose={onClose} bodyLayout={bodyLayout}>
      <scrollbox
        key={`body-${width}-${bodyLayout.bodyRows}-${bodyLayout.compact}`}
        height={bodyLayout.bodyRows}
        marginTop={bodyLayout.compact ? 0 : 1}
        flexShrink={1}
        stickyScroll={false}
        focused
      >
        {sandboxed ? (
          wrapAnsi(
            'Diff preview unavailable in tool sandbox. Run git diff through the Shell tool.',
            Math.max(1, dialogContentWidth(width) - 1),
            { hard: true, trim: false },
          )
            .split('\n')
            .map((line, index) => (
              <text key={index} height={1} flexShrink={0} fg={C.dim}>
                {line}
              </text>
            ))
        ) : lines.length === 0 ? (
          <text fg={C.dim}>{'no working-tree changes'}</text>
        ) : (
          lines.map((l, i) => (
            <text
              key={i}
              fg={
                l.startsWith('+') ? C.green : l.startsWith('-') ? C.red : C.dim
              }
            >
              {l}
            </text>
          ))
        )}
      </scrollbox>
    </Shell>
  );
}

// 【補足】サブエージェント作成の説明だけを出す仮パネル（作成ウィザードは未実装の簡易版）。
export function OpenTuiSubagentCreateDialog({ onClose }: P) {
  useEsc(onClose);
  return (
    <Shell title="Subagent Create" onClose={onClose} shrinkable>
      <box flexDirection="column" marginTop={1}>
        <text fg={C.dim}>{'Define a new subagent (name, tools, prompt).'}</text>
      </box>
    </Shell>
  );
}

// 【補足】サブエージェント一覧（ダイアログ種別 'subagent_list'）: 設定済みサブエージェントの名前と説明をスクロール表示する。
// config.getSubagentManager().listSubagents() を非同期に呼び、読み込み中 / 0 件 / 一覧の 3 状態を描き分ける。
export function OpenTuiSubagentListDialog({
  config,
  onClose,
  availableTerminalHeight,
}: P) {
  useEsc(onClose);
  const regionHeight = clampDialogHeight(availableTerminalHeight);
  const { width } = useTerminalDimensions();
  const bodyLayout = scrollDialogLayout(
    regionHeight,
    shellBodyChromeRows('Subagents', dialogContentWidth(width)),
    SUBAGENTS_BODY_ROWS,
  );
  const [rows, setRows] = useState<Array<{ name: string; desc: string }>>([]);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let alive = true;
    // 【補足】`as unknown as {...}` は型を強制的に読み替える二段キャスト。Config の型定義に
    // 依存せず「getSubagentManager があれば使う」というダックタイピング的なアクセスにしている。
    // マネージャーが無い（テストや古い構成）場合は読み込み完了扱いにして「no subagents」を表示する。
    const mgr = (
      config as unknown as {
        getSubagentManager?: () => {
          listSubagents: () => Promise<Array<Record<string, unknown>>>;
        };
      }
    )?.getSubagentManager?.();
    if (!mgr) {
      setLoading(false);
      return;
    }
    mgr
      .listSubagents()
      .then((list) => {
        if (!alive) return;
        setRows(
          (list ?? []).map((s) => ({
            name: String(s['name'] ?? '(unnamed)'),
            desc: String(s['description'] ?? ''),
          })),
        );
        setLoading(false);
      })
      .catch(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [config]);
  return (
    <Shell title="Subagents" onClose={onClose} bodyLayout={bodyLayout}>
      <scrollbox
        key={`body-${width}-${bodyLayout.bodyRows}-${bodyLayout.compact}`}
        height={bodyLayout.bodyRows}
        marginTop={bodyLayout.compact ? 0 : 1}
        flexShrink={1}
        stickyScroll={false}
      >
        {loading ? (
          <text fg={C.dim}>{'loading subagents…'}</text>
        ) : rows.length === 0 ? (
          <text fg={C.dim}>{'no subagents configured'}</text>
        ) : (
          rows.map((r) => (
            <box key={r.name} flexDirection="row">
              <text fg={C.green}>{'• '}</text>
              <text fg={C.text}>{r.name}</text>
              <text fg={C.dim}>{`  ${r.desc}`}</text>
            </box>
          ))
        )}
      </scrollbox>
    </Shell>
  );
}
