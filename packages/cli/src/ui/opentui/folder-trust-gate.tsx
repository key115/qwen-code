/* eslint-disable react/no-unknown-property */
/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Folder-trust startup gate (#56): OpenTUI port of the ink useFolderTrust
 * hook + FolderTrustDialog pair. The ink hook imports FolderTrustChoice from
 * the ink component file, so reusing it would drag ink into the opentui
 * graph — the logic is inlined here, keyed directly on TrustLevel.
 *
 * 日本語
 * 起動時のフォルダ信頼ゲート（#56）: ink の useFolderTrust フックと FolderTrustDialog の
 * 組を OpenTUI に移植したもの。ink のフックは ink コンポーネントのファイルから
 * FolderTrustChoice を import しているため、それを再利用すると opentui 側の依存グラフに
 * ink が引き込まれてしまう。そこでロジックをここにインライン化し、TrustLevel を直接キーにしている。
 */

// 【補足】このファイルの役割: 現在の作業ディレクトリ（cwd）を信頼するかを起動時に尋ねる
// ダイアログを描画し、選択結果を trustedFolders（packages/cli/src/config/trustedFolders.ts）に保存する。
// 信頼状態が変わった場合は relaunchApp() で CLI を再起動して新しい信頼レベルを適用する。
// フォルダを信頼しないと、モデルが提案するコマンドの実行など危険な操作が制限される（セキュリティ機能）。
// 【注意: 実装との差異】現時点のソースでは OpenTuiFolderTrustGate を参照しているのは
// folder-trust-gate.test.tsx のみで、OpenTUI 本体（start-opentui-ui.tsx 等）からの import は見当たらない。

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useRenderer } from '@opentui/react';
import * as process from 'node:process';
import * as path from 'node:path';
import type { LoadedSettings } from '../../config/settings.js';
import {
  loadTrustedFolders,
  TrustLevel,
  isWorkspaceTrusted,
} from '../../config/trustedFolders.js';
import { relaunchApp } from '../../utils/processUtils.js';
import { writeStderrLineSafe } from '../../utils/stdioHelpers.js';
import { C } from './theme.js';
import {
  DialogFrame,
  DialogSelect,
  useDialogSelect,
  type DialogListItem,
} from './dialogs-shared.js';

// 【補足】選択肢 1 件の型。DialogListItem<TrustLevel>（key/value を持つ）に表示用 label を
// 交差型（&）で足している。
type TrustOption = DialogListItem<TrustLevel> & { label: string };

// 【補足】状態:
//   isTrusted    … 現在の信頼状態（undefined = まだ決まっていない）
//   open         … ダイアログを表示中か
//   isRestarting … 信頼状態の変更により再起動待ちか
// 引数は分割代入（destructuring）で受け取り、型をインラインのオブジェクト型で宣言している。
export function OpenTuiFolderTrustGate({
  settings,
  onOpenChange,
}: {
  settings: LoadedSettings;
  /** Reports the gate state so the backend can suppress the composer. （ゲートの開閉状態を通知し、バックエンドが入力欄を抑止できるようにする） */
  onOpenChange?: (open: boolean) => void;
}) {
  const renderer = useRenderer();
  const [isTrusted, setIsTrusted] = useState<boolean | undefined>(undefined);
  const [open, setOpen] = useState(false);
  const [isRestarting, setIsRestarting] = useState(false);

  // useFolderTrust mount effect parity: with folder trust disabled,
  // isWorkspaceTrusted resolves to true, so the gate only opens for an
  // undecided (undefined) workspace.
  // useFolderTrust のマウント時 effect と同等: フォルダ信頼機能が無効なら
  // isWorkspaceTrusted は true になるので、ゲートが開くのは未決定（undefined）の
  // ワークスペースの場合だけである。
  useEffect(() => {
    const { isTrusted: trusted } = isWorkspaceTrusted(settings.merged);
    setIsTrusted(trusted);
    setOpen(trusted === undefined);
  }, [settings.merged]);

  // Change notifications only: the backend starts with the gate closed, so
  // the initial render (still undecided) reports nothing and the first
  // meaningful callback is the post-evaluation state.
  // 変化したときだけ通知する: バックエンドはゲートが閉じた状態から始めるので、
  // 最初の描画（まだ未決定）では何も通知せず、最初の意味のあるコールバックは
  // 判定後の状態になる。
  // 【補足】useRef は再描画をまたいで値を保持する入れ物（変更しても再描画は起きない）。
  // 前回通知した値を覚えておき、同じ値の重複通知を防ぐ。
  const lastReportedOpenRef = useRef(false);
  useEffect(() => {
    if (lastReportedOpenRef.current === open) return;
    lastReportedOpenRef.current = open;
    onOpenChange?.(open);
  }, [open, onOpenChange]);

  const items = useMemo<TrustOption[]>(() => {
    const dirName = path.basename(process.cwd());
    const parentFolder = path.basename(path.dirname(process.cwd()));
    return [
      {
        key: 'trust-folder',
        value: TrustLevel.TRUST_FOLDER,
        label: `Trust folder (${dirName})`,
      },
      {
        key: 'trust-parent',
        value: TrustLevel.TRUST_PARENT,
        label: `Trust parent folder (${parentFolder})`,
      },
      {
        key: 'do-not-trust',
        value: TrustLevel.DO_NOT_TRUST,
        label: "Don't trust (esc)",
      },
    ];
  }, []);

  // useFolderTrust.handleFolderTrustSelect parity (FolderTrustChoice maps 1:1
  // onto TrustLevel): persist the decision, then either close the gate or
  // flip into the restart flow. A first run treats the workspace as trusted
  // (isTrusted ?? true), so only a "don't trust" answer relaunches.
  // useFolderTrust.handleFolderTrustSelect と同等（FolderTrustChoice は TrustLevel と
  // 1 対 1 に対応する）: 決定を保存し、その後ゲートを閉じるか再起動の流れに切り替える。
  // 初回起動ではワークスペースを信頼済みとみなす（isTrusted ?? true）ので、
  // 再起動するのは「信頼しない」と答えた場合だけである。
  // 【補足】保存（trustedFolders.setValue）に失敗した場合は stderr にエラーを出して
  // 何もせず戻る（ダイアログは開いたまま）。useCallback は isTrusted が変わったときだけ
  // 関数を作り直し、下の effect の依存配列が無駄に変化しないようにする。
  const select = useCallback(
    (choice: TrustLevel) => {
      const trustedFolders = loadTrustedFolders();
      const cwd = process.cwd();
      const wasTrusted = isTrusted ?? true;
      try {
        trustedFolders.setValue(cwd, choice);
      } catch (error) {
        writeStderrLineSafe('Error saving trusted folders file.');
        writeStderrLineSafe(
          error instanceof Error ? error.message : String(error),
        );
        return;
      }
      const currentIsTrusted =
        choice === TrustLevel.TRUST_FOLDER ||
        choice === TrustLevel.TRUST_PARENT;
      setIsTrusted(currentIsTrusted);
      if (wasTrusted !== currentIsTrusted) {
        setIsRestarting(true);
      } else {
        setOpen(false);
      }
    },
    [isTrusted],
  );

  // FolderTrustDialog relaunch parity: 250ms grace, then exit with the
  // relaunch code so the parent respawns the CLI under the new trust level.
  // FolderTrustDialog の再起動処理と同等: 250ms の猶予の後、再起動用の終了コードで終了し、
  // 親プロセスが新しい信頼レベルで CLI を起動し直すようにする。
  useEffect(() => {
    if (!isRestarting) return;
    const timer = setTimeout(() => void relaunchApp(), 250);
    return () => clearTimeout(timer);
  }, [isRestarting]);

  // Esc selects DO_NOT_TRUST (ink useKeypress parity); the raw handler runs
  // before parsed-key dispatch so the list never sees the escape. Inactive
  // while restarting, like the ink dialog's isActive guard.
  // Esc で DO_NOT_TRUST を選ぶ（ink の useKeypress と同等）。生入力のハンドラーは
  // 解析済みキーの振り分けより前に実行されるので、一覧側がエスケープを受け取ることはない。
  // ink ダイアログの isActive ガードと同様に、再起動中は無効になる。
  // 【補足】useLayoutEffect は描画直後・画面反映前に同期的に実行されるため、ダイアログが
  // 開いた瞬間から Esc を確実に捕まえられる。ハンドラーが true を返すと入力は消費済み扱いになる。
  useLayoutEffect(() => {
    if (!open) return;
    const onRaw = (seq: string): boolean => {
      if (seq !== '\x1b' || isRestarting) return false;
      select(TrustLevel.DO_NOT_TRUST);
      return true;
    };
    renderer.addInputHandler(onRaw);
    return () => renderer.removeInputHandler(onRaw);
  }, [renderer, open, isRestarting, select]);

  const { activeIndex, scrollOffset, selectIndex } = useDialogSelect({
    items,
    focused: open && !isRestarting,
    onSelect: select,
  });

  if (!open) return null;

  // 【補足】描画内容: 黄色枠のダイアログに説明文 3 行 + 選択肢一覧。再起動中は
  // 選択を無効にし、下に「再起動中」のメッセージを出す。
  return (
    <box
      flexDirection="column"
      marginLeft={1}
      marginRight={1}
      marginTop={1}
      flexShrink={0}
    >
      <DialogFrame borderColor={C.yellow}>
        <box flexDirection="column" marginBottom={1}>
          <text fg={C.text} attributes={1}>
            {'Do you trust this folder?'}
          </text>
          <text fg={C.text}>
            {'Trusting a folder allows Qwen Code to execute commands it'}
          </text>
          <text fg={C.text}>
            {'suggests. This is a security feature to prevent accidental'}
          </text>
          <text fg={C.text}>{'execution in untrusted directories.'}</text>
        </box>
        <DialogSelect
          items={items}
          activeIndex={activeIndex}
          scrollOffset={scrollOffset}
          focused={!isRestarting}
          renderLabel={(item, { titleColor }) => (
            <text fg={titleColor}>{item.label}</text>
          )}
          onSelectIndex={(index) => {
            if (!isRestarting) selectIndex(index);
          }}
        />
      </DialogFrame>
      {isRestarting && (
        <box marginTop={1}>
          <text fg={C.yellow}>
            {'Qwen Code is restarting to apply the trust changes...'}
          </text>
        </box>
      )}
    </box>
  );
}
