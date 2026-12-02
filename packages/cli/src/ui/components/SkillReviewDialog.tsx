/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from 'react';
import { promises as fs, watch } from 'node:fs';
import type { FSWatcher } from 'node:fs';
import { Box, Text } from 'ink';
import { RadioButtonSelect } from './shared/RadioButtonSelect.js';
import type { RadioSelectItem } from './shared/RadioButtonSelect.js';
import { MaxSizedBox } from './shared/MaxSizedBox.js';
import { useKeypress } from '../hooks/useKeypress.js';
import { useTerminalSize } from '../hooks/useTerminalSize.js';
import { useLaunchEditor } from '../hooks/useLaunchEditor.js';
import { useSettings } from '../contexts/SettingsContext.js';
import { useConfig } from '../contexts/ConfigContext.js';
import { SettingScope } from '../../config/settings.js';
import {
  sanitizeFilenameForDisplay,
  sanitizeMultilineForDisplay,
} from '../utils/textUtils.js';
import { theme } from '../semantic-colors.js';
import { t } from '../../i18n/index.js';
import type { PendingSkillView } from '../contexts/UIStateContext.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';

// 【補足】このファイルの役割: 自動スキル生成（auto skill: 会話からモデルが再利用可能な手順を
// SKILL.md として書き起こす機能）で「仮置き（staged）」されたスキルを、1 件ずつユーザーに
// 見せて「残す / 捨てる」を決めてもらうレビューダイアログ。
// - 仮置きスキルの管理は packages/core/src/memory/pending-skills.ts（stagedManifestPath を持つ）
// - 表示は packages/cli/src/ui/components/DialogManager.tsx が uiState.skillReviewPending を見て行い、
//   onAccept / onReject / onClose / onDismiss は UIActions（acceptPendingSkill 等）につながる
// SKILL.md はモデル生成物（信頼できない入力）なので、表示前に制御文字を無害化し、
// 読み込みサイズと表示行数に上限を設けている。外部エディターで開いて編集することもでき、
// 編集後はファイル監視（fs.watch）またはエディター終了を契機に再読み込みする。

// 【補足】ユーザーの選択肢を表す文字列リテラルのユニオン型。Java の enum に近いが、
// 実体はただの文字列で、指定外の値はコンパイル時にエラーになる。
type Choice = 'keep' | 'discard' | 'keepAll' | 'discardAll' | 'turnOff';

const debugLogger = createDebugLogger('SKILL_REVIEW_DIALOG');

/** How many lines of the staged SKILL.md to show before truncating. （仮置きされた SKILL.md を切り詰めずに表示する最大行数） */
const PREVIEW_MAX_HEIGHT = 12;

/**
 * A single editor save fires several raw watch events (inotify reports
 * MODIFY/CLOSE_WRITE/ATTRIB separately; FSEvents can also fire more than once)
 * and each reload re-reads the file and re-attaches the watcher — coalesce
 * them so one save costs one reload. Same interval as SettingsWatcher.
 *
 * 日本語
 * エディターで 1 回保存するだけで、生の監視イベントが複数回発火する（inotify は
 * MODIFY/CLOSE_WRITE/ATTRIB を別々に通知し、FSEvents も複数回発火しうる）。再読み込みの
 * たびにファイルを読み直し監視も付け直すので、これらをまとめて（デバウンスして）
 * 1 回の保存につき 1 回の再読み込みで済ませる。間隔は SettingsWatcher と同じ。
 */
const WATCH_DEBOUNCE_MS = 300;

/**
 * Cap how much of the (model-generated, possibly huge) SKILL.md is read and
 * processed. Bounds the read + sanitize + split cost regardless of file size;
 * the rendered rows are separately capped to PREVIEW_MAX_HEIGHT. 64 KiB is far
 * more than the preview shows but cheap to scan.
 *
 * 日本語
 * （モデル生成で巨大になりうる）SKILL.md を読み込み・処理する量の上限。
 * ファイルサイズにかかわらず、読み込み + 無害化 + 行分割のコストを抑える。描画する行数は
 * 別途 PREVIEW_MAX_HEIGHT で制限される。64 KiB はプレビューに出す量よりはるかに多いが、
 * 走査するコストは小さい。
 */
const PREVIEW_MAX_BYTES = 64 * 1024;

/**
 * Read at most PREVIEW_MAX_BYTES from the head of the file so an enormous
 * SKILL.md can't stall the dialog. A trailing partial UTF-8 char or line is
 * harmless because the preview is line-capped anyway. `truncated` reports
 * whether the file extends past the cap (one extra byte is requested so this is
 * reliable even when the visible lines fit) so the caller can flag the omission
 * — a line-hidden marker alone can miss it (e.g. a few short lines then a large
 * trailing blob).
 *
 * 日本語
 * ファイル先頭から最大 PREVIEW_MAX_BYTES だけを読み、巨大な SKILL.md でダイアログが
 * 固まらないようにする。末尾で UTF-8 の文字や行が途中で切れても、プレビューはどのみち
 * 行数で切り詰めるので問題ない。`truncated` はファイルが上限を超えて続いているかを返す
 * （1 バイト余分に読むことで、表示行が収まる場合でも確実に判定できる）。呼び出し側は
 * これを使って省略を明示できる — 「N 行非表示」マーカーだけでは見逃すことがある
 * （例: 短い行が数行あり、その後に巨大な塊が続く場合）。
 * 【補足】try/finally でファイルハンドルを必ず閉じる（Java の try-with-resources に相当）。
 */
async function readPreviewChunk(
  filePath: string,
): Promise<{ text: string; truncated: boolean }> {
  const handle = await fs.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(PREVIEW_MAX_BYTES + 1);
    const { bytesRead } = await handle.read(buf, 0, PREVIEW_MAX_BYTES + 1, 0);
    const truncated = bytesRead > PREVIEW_MAX_BYTES;
    const end = Math.min(bytesRead, PREVIEW_MAX_BYTES);
    return { text: buf.toString('utf-8', 0, end), truncated };
  } finally {
    await handle.close();
  }
}

// 【補足】プレビューの状態を表す「判別可能なユニオン型（discriminated union）」。
// status の値で分岐すると、TS はそれぞれのブランチで使えるプロパティ（path, lines など）を
// 自動的に絞り込んでくれる。Java の sealed interface + record に近い発想。
type PreviewState =
  | { status: 'loading' }
  | {
      status: 'ready';
      /** The staged file this preview was read from — a ready preview is only
       * valid for that file; rendering guards on it so skill B never shows
       * skill A's body while B's read is still in flight.
       * （このプレビューの読み込み元である仮置きファイル。ready 状態のプレビューはそのファイルに
       * 対してのみ有効で、描画時にこれを確認することで、スキル B の読み込み中に
       * スキル A の本文が表示されることを防ぐ） */
      path: string;
      lines: string[];
      hiddenLines: number;
      truncated: boolean;
    }
  | { status: 'error' };

export interface SkillReviewDialogProps {
  skills: PendingSkillView[];
  onAccept: (skillName: string) => void;
  onReject: (skillName: string) => void;
  /** Worked through the batch (or nothing to show) — close without deferring. （一括分をすべて処理した（または表示対象が無い）— 保留扱いにせず閉じる） */
  onClose: () => void;
  /** Esc ("decide later") — defer the whole batch so it isn't auto-reopened. （Esc（「後で決める」）— 一括分全体を保留にし、自動で再表示されないようにする） */
  onDismiss: () => void;
}

export const SkillReviewDialog = ({
  skills,
  onAccept,
  onReject,
  onClose,
  onDismiss,
}: SkillReviewDialogProps) => {
  // Snapshot the skills on mount. `onAccept`/`onReject` trigger a
  // subscription refresh in the parent that shrinks the live `skills` prop;
  // advancing through a stable snapshot keeps the per-skill flow correct
  // (otherwise resolving the current item shifts indices and skips skills).
  // マウント時にスキル一覧のスナップショットを取る。`onAccept`/`onReject` は親側で購読の
  // 更新を引き起こし、ライブの `skills` prop が縮む。固定したスナップショット上で順に進めることで
  // スキルごとの流れを正しく保つ（そうしないと、現在の項目を処理した時点でインデックスがずれ、
  // スキルが飛ばされてしまう）。
  // 【補足】useState(() => skills) は初回レンダリング時だけ関数を評価する「遅延初期化」。
  const [snapshot] = useState(() => skills);
  const [index, setIndex] = useState(0);
  const [preview, setPreview] = useState<PreviewState>({ status: 'loading' });
  const [actionError, setActionError] = useState<string | null>(null);
  // Bumped after the editor closes to re-read the (possibly edited) staged file.
  // エディターを閉じた後にインクリメントし、（編集されたかもしれない）仮置きファイルを読み直させる。
  const [reloadCounter, setReloadCounter] = useState(0);

  const launchEditor = useLaunchEditor();
  const settings = useSettings();
  const config = useConfig();
  const { columns } = useTerminalSize();
  // The dialog does not span the full terminal: the layout caps the dialog
  // container at min(terminalWidth − 4, 100) (mainAreaWidth in AppContainer;
  // DiffDialog applies the same clamp). MaxSizedBox wraps the preview at this
  // width, and its height cap counts the WRAPPED rows — so this must never
  // exceed the dialog's actual inner text width (container − border 2 −
  // paddingX 2 = container − 4), or Ink would re-wrap at render time and
  // push rows past the cap. −6 keeps two columns of slack.
  //
  // 日本語
  // ダイアログは端末幅いっぱいには広がらない: レイアウトがダイアログのコンテナを
  // min(端末幅 − 4, 100) に制限している（AppContainer の mainAreaWidth。DiffDialog も同じ制限）。
  // MaxSizedBox はプレビューをこの幅で折り返し、高さ上限は「折り返し後の」行数で数える。
  // そのため、この値はダイアログの実際の内側テキスト幅（コンテナ − 枠線 2 − 左右パディング 2
  // = コンテナ − 4）を決して超えてはならない。超えると Ink が描画時に再度折り返し、
  // 行が上限を超えてしまう。−6 にして 2 列分の余裕を持たせている。
  const previewWidth = Math.max(20, Math.min(columns - 4, 100) - 6);

  const current = snapshot[index];
  const stagedPath = current?.stagedManifestPath;

  // Load a preview of the staged SKILL.md whenever the current skill changes.
  // A cancelled flag guards against a stale read landing after the user has
  // advanced (or the file was renamed away by resolving the previous skill).
  // 現在のスキルが変わるたびに、仮置き SKILL.md のプレビューを読み込む。
  // cancelled フラグは、ユーザーが次へ進んだ後（または前のスキルの処理でファイルが
  // 移動された後）に古い読み込み結果が届くのを防ぐ。
  // 【補足】この effect の流れ:
  // 1. プレビューを（必要なら）loading にして readPreviewChunk() で先頭を読む
  // 2. 改行コード正規化 → 制御文字の無害化 → 行分割 → 行数上限で切って ready にする
  // 3. fs.watch でファイル変更を監視し、デバウンス後に reloadCounter を増やして effect を再実行
  // 4. クリーンアップで cancelled=true、タイマー解除、監視停止
  useEffect(() => {
    // A stale editor-launch error belongs to the previous skill; clear it when
    // the current skill changes so it doesn't look like the new one failed.
    // 古いエディター起動エラーは前のスキルのもの。現在のスキルが変わったら消して、
    // 新しいスキルで失敗したように見えないようにする。
    setActionError(null);
    if (!stagedPath) return;
    let cancelled = false;
    let watcher: FSWatcher | undefined;
    let debounceTimer: ReturnType<typeof setTimeout> | undefined;
    // Keep an already-visible preview on screen during a reload — flashing
    // "Loading preview…" on every save would flicker.
    // 再読み込み中は、表示済みのプレビューをそのまま残す — 保存のたびに
    // 「Loading preview…」を出すとちらついてしまう。
    setPreview((prev) =>
      prev.status === 'ready' ? prev : { status: 'loading' },
    );
    readPreviewChunk(stagedPath)
      .then(({ text, truncated }) => {
        if (cancelled) return;
        // SKILL.md is model-generated; sanitize control characters before Ink
        // writes them. Sanitize before the split so a sequence can't hide across
        // a row boundary, then cap the rows we actually render: MaxSizedBox
        // truncates the DISPLAY only, so without this cap every line would still
        // be laid out and a giant file could freeze the dialog.
        // CRLF is an ordinary line ending (Windows-authored or editor-saved
        // files), not smuggled control bytes — normalize it before sanitizing
        // so lines don't end in a visible CR escape. A lone CR
        // (no LF) is still escaped: it can rewrite the current row.
        //
        // 日本語
        // SKILL.md はモデル生成物なので、Ink が書き出す前に制御文字を無害化する。
        // 行分割より前に無害化することで、エスケープシーケンスが行の境界をまたいで隠れるのを防ぐ。
        // その後、実際に描画する行数を制限する: MaxSizedBox は「表示」を切り詰めるだけなので、
        // この制限が無いと全行がレイアウト計算され、巨大なファイルでダイアログが固まりうる。
        // CRLF は普通の改行コード（Windows で作成された、あるいはエディターが保存したファイル）
        // であって紛れ込んだ制御バイトではない — 無害化の前に正規化し、行末に CR の
        // エスケープ表示が見えないようにする。単独の CR（LF なし）は引き続きエスケープする:
        // 現在の行を上書きできてしまうため。
        const allLines = sanitizeMultilineForDisplay(
          text.replace(/\r\n/g, '\n').replace(/\n+$/, ''),
        ).split('\n');
        const lines = allLines.slice(0, PREVIEW_MAX_HEIGHT);
        setPreview({
          status: 'ready',
          path: stagedPath,
          lines,
          hiddenLines: allLines.length - lines.length,
          truncated,
        });
        // GUI editors need not block: the macOS default is `open -t`, which
        // returns as soon as TextEdit is told to open the file, so the
        // editor-resolve reload below fires before the user has saved anything.
        // Watch the staged file and re-read on every change instead. An
        // atomic-save rename can kill this watcher, but the bump re-runs the
        // effect, which re-attaches a fresh one.
        //
        // 日本語
        // GUI エディターは呼び出し元をブロックするとは限らない: macOS の既定は `open -t` で、
        // TextEdit にファイルを開くよう指示した時点で戻ってくるため、下にあるエディター終了時の
        // 再読み込みはユーザーが何も保存しないうちに走ってしまう。そこで仮置きファイルを監視し、
        // 変更のたびに読み直す。アトミック保存（別名で書いてリネーム）によってこの監視が
        // 無効になることはあるが、カウンターの増加で effect が再実行され、新しい監視が付け直される。
        try {
          watcher = watch(stagedPath, () => {
            if (cancelled) return;
            clearTimeout(debounceTimer);
            debounceTimer = setTimeout(() => {
              if (!cancelled) setReloadCounter((c) => c + 1);
            }, WATCH_DEBOUNCE_MS);
          });
          // Post-attach failures surface as async 'error' events, which are
          // an uncaught exception (fatal via the global handler) unless
          // consumed here. Same best-effort stance as the catch below: drop
          // the watcher and rely on the blocking-editor reload.
          // 監視開始後の失敗は非同期の 'error' イベントとして届き、ここで受け取らないと
          // 未捕捉例外（グローバルハンドラーにより致命的）になる。下の catch と同じく
          // ベストエフォートの方針: 監視を閉じ、ブロッキング型エディターでの再読み込みに頼る。
          watcher.on('error', () => {
            watcher?.close();
          });
        } catch {
          // Best-effort: without a watcher, the reload after a blocking
          // editor exits (below) still works.
          // ベストエフォート: 監視が無くても、ブロッキング型エディター終了後の再読み込み（下記）は機能する。
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        // ENOENT / EACCES / EIO all render the same "Preview unavailable" —
        // keep the underlying cause reachable via the debug log.
        // ENOENT / EACCES / EIO はどれも同じ「Preview unavailable」として表示する —
        // 根本原因はデバッグログで追えるようにしておく。
        debugLogger.warn(`skill preview read failed for ${stagedPath}:`, err);
        setPreview({ status: 'error' });
      });
    return () => {
      cancelled = true;
      clearTimeout(debounceTimer);
      watcher?.close();
    };
    // reloadCounter re-runs this after the editor closes or the watcher fires;
    // the cancelled flag still guards against a stale read landing after the
    // skill changed/unmount.
    // reloadCounter により、エディターを閉じた後や監視が発火した後にこの effect が再実行される。
    // cancelled フラグは、スキル変更やアンマウント後に古い読み込み結果が届くのを引き続き防ぐ。
  }, [stagedPath, reloadCounter]);

  // 【補足】「自動生成スキルをオフにする」選択時の処理。設定ファイルへの永続化と、
  // 実行中セッションの Config への反映を両方行う。
  const turnOff = () => {
    // Persist for next launch...
    // 次回起動時のために永続化する…
    try {
      settings.setValue(
        SettingScope.Workspace,
        'memory.enableAutoSkill',
        false,
      );
    } catch (err) {
      // saveSettings re-throws write failures (read-only workspace, ENOSPC).
      // Surface the error and keep the dialog open with the feature untouched
      // so the choice can be retried — letting the throw escape the keypress
      // handler would take down the render tree.
      // saveSettings は書き込み失敗（読み取り専用のワークスペース、ENOSPC 等）を再送出する。
      // エラーを表示し、機能の設定はそのままでダイアログを開いたままにして、選択をやり直せる
      // ようにする — 例外をキー入力ハンドラーの外へ漏らすと描画ツリー全体が落ちてしまう。
      setActionError(
        `Failed to save setting: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }
    // ...and stop the scheduler for the rest of THIS session (Config copies the
    // setting at startup, so persisting alone wouldn't take effect until relaunch
    // and another review could still pop this dialog after the user asked to stop).
    // …そして「この」セッションの残りの間もスケジューラーを止める（Config は起動時に設定を
    // コピーするので、永続化だけでは再起動まで反映されず、ユーザーが停止を求めた後でも
    // 別のレビューがこのダイアログを出してしまいうる）。
    config.setAutoSkillEnabled(false);
    // Non-destructive: close WITHOUT marking the batch dismissed (onClose, not
    // onDismiss). The staged skills stay pending; the parent's auto-open is
    // gated on the live auto-skill flag, so the dialog stays away while the
    // feature is off but CAN reopen if the user re-enables it from /memory.
    // Esc's dismissed-set would suppress this batch for the whole session.
    // 非破壊的: 一括分を「却下済み」にせずに閉じる（onDismiss ではなく onClose）。
    // 仮置きスキルは保留のまま残る。親の自動表示はライブの自動スキルフラグで制御されているので、
    // 機能がオフの間はダイアログは出ないが、ユーザーが /memory から再度有効にすれば
    // 再表示されうる。Esc による却下セットだと、この一括分はセッション中ずっと抑止されてしまう。
    onClose();
  };

  const openInEditor = () => {
    if (!stagedPath) return;
    setActionError(null);
    void launchEditor(stagedPath)
      .then(() => {
        // Re-read after a blocking (terminal) editor exits so the keep/discard
        // decision reflects the saved contents. Non-blocking GUI editors (the
        // macOS default `open -t` returns immediately) are covered by the
        // file watcher in the preview effect instead.
        // ブロッキング型（端末内）エディターが終了した後に読み直し、残す/捨てるの判断が
        // 保存後の内容を反映するようにする。非ブロッキングの GUI エディター（macOS 既定の
        // `open -t` は即座に戻る）は、代わりにプレビュー effect 内のファイル監視でカバーする。
        // 【補足】`void` は Promise を意図的に待たないことを示す（未処理 Promise の lint 警告回避）。
        setReloadCounter((c) => c + 1);
      })
      .catch((err: unknown) => {
        setActionError(err instanceof Error ? err.message : String(err));
      });
  };

  useKeypress(
    (key) => {
      if (key.ctrl || key.meta) return;
      if (key.name === 'escape') {
        onDismiss();
        return;
      }
      // `o` opens the staged skill in the editor WITHOUT advancing, so the user
      // can inspect (or edit) it before deciding keep/discard on return.
      // `o` は仮置きスキルを次へ進めずにエディターで開く。ユーザーは中身を確認（または編集）
      // してから戻って残す/捨てるを決められる。
      if (key.name === 'o') {
        openInEditor();
        return;
      }
    },
    { isActive: true },
  );

  // Defensive: if mounted with nothing to review, close on the next tick
  // (cannot call a parent callback during render).
  // 防御的処理: レビュー対象が無い状態でマウントされたら、次のティックで閉じる
  // （描画中に親のコールバックを呼ぶことはできないため useEffect で行う）。
  useEffect(() => {
    if (snapshot.length === 0) onClose();
  }, [snapshot.length, onClose]);

  if (index >= snapshot.length || !current) {
    return null;
  }

  // Advance to the next snapshot entry; close once the last one is decided.
  // スナップショットの次の項目へ進む。最後の項目が決まったら閉じる。
  const advance = () => {
    if (index + 1 >= snapshot.length) {
      onClose();
    } else {
      setIndex(index + 1);
    }
  };

  const handleSelect = (choice: Choice) => {
    switch (choice) {
      case 'keep':
        onAccept(current.name);
        advance();
        break;
      case 'discard':
        onReject(current.name);
        advance();
        break;
      case 'keepAll':
        for (let i = index; i < snapshot.length; i++) {
          onAccept(snapshot[i]!.name);
        }
        onClose();
        break;
      case 'discardAll':
        for (let i = index; i < snapshot.length; i++) {
          onReject(snapshot[i]!.name);
        }
        onClose();
        break;
      case 'turnOff':
        turnOff();
        break;
      default:
        break;
    }
  };

  const options: Array<RadioSelectItem<Choice>> = [
    { label: t('Keep this skill'), value: 'keep', key: 'keep' },
    { label: t('Discard this skill'), value: 'discard', key: 'discard' },
  ];
  // With only one skill left, "…all remaining" would mean exactly the same as
  // the per-skill options above — offering both is just misleading (and a
  // single-skill batch is the common case). Only show the bulk options while
  // they actually differ.
  // スキルが残り 1 件だけなら「残りすべて…」は上のスキル単位の選択肢とまったく同じ意味になる —
  // 両方を出すと紛らわしいだけ（しかも 1 件だけの一括分がよくあるケース）。
  // 一括の選択肢は、実際に意味が異なるときだけ表示する。
  if (snapshot.length - index > 1) {
    options.push(
      { label: t('Keep all remaining'), value: 'keepAll', key: 'keepAll' },
      {
        label: t('Discard all remaining'),
        value: 'discardAll',
        key: 'discardAll',
      },
    );
  }
  // Feature-level policy option, deliberately LAST — the same shape permission
  // prompts use for "don't ask again". A visible option is how an annoyed user
  // actually finds the off switch; a footer hotkey hint is not. The label names
  // the feature ("auto-generated skills"), not this skill, so it can't be
  // misread as a per-skill action.
  // 機能レベルの方針を決める選択肢で、意図的に「最後」に置く — 権限確認プロンプトの
  // 「今後は確認しない」と同じ形。うんざりしたユーザーが実際にオフスイッチを見つけるのは
  // 目に見える選択肢であって、フッターのホットキー案内ではない。ラベルはこのスキルではなく
  // 機能（「自動生成スキル」）を名指しするので、スキル単位の操作と誤読されることはない。
  options.push({
    label: t('Turn off auto-generated skills'),
    value: 'turnOff',
    key: 'turnOff',
  });

  // The keep-ready-during-reload logic above avoids flicker for SAME-file
  // re-reads, but after advancing to the next skill the state still holds the
  // previous skill's body until the new read lands. Guard by path at render so
  // that window shows "Loading preview…" instead of the wrong skill's content.
  // 上の「再読み込み中は ready を維持する」処理は同じファイルの読み直しでのちらつきを防ぐが、
  // 次のスキルへ進んだ後も、新しい読み込みが届くまで state には前のスキルの本文が残っている。
  // 描画時にパスで確認し、その間は誤ったスキルの内容ではなく「Loading preview…」を表示する。
  const visiblePreview: PreviewState =
    preview.status === 'ready' && preview.path !== stagedPath
      ? { status: 'loading' }
      : preview;

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={theme.status.warning}
      paddingX={1}
      width="100%"
    >
      <Text bold color={theme.text.primary}>
        {t('Auto-generated skill — keep it?')} ({index + 1}/{snapshot.length})
      </Text>
      <Box marginTop={1} flexDirection="column">
        {/* Name and description are model-generated too — sanitize them just
            like the preview body, or an escape sequence in the frontmatter
            would reach the terminal through the header.
            （名前と説明もモデル生成物なので、プレビュー本文と同様に無害化する。そうしないと、
            フロントマターに含まれたエスケープシーケンスがヘッダー経由で端末に届いてしまう。） */}
        <Text color={theme.text.primary}>
          {sanitizeFilenameForDisplay(current.name)}
        </Text>
        {current.description ? (
          <Text color={theme.text.secondary}>
            {sanitizeMultilineForDisplay(current.description)}
          </Text>
        ) : null}
      </Box>

      <Box marginTop={1} flexDirection="column">
        {visiblePreview.status === 'loading' ? (
          <Text color={theme.text.secondary}>{t('Loading preview…')}</Text>
        ) : visiblePreview.status === 'error' ? (
          <Text color={theme.text.secondary}>{t('Preview unavailable')}</Text>
        ) : (
          <>
            <MaxSizedBox
              maxHeight={PREVIEW_MAX_HEIGHT}
              maxWidth={previewWidth}
              overflowDirection="bottom"
              additionalHiddenLinesCount={visiblePreview.hiddenLines}
            >
              {visiblePreview.lines.map((line, i) => (
                <Box key={i}>
                  {/* wrap MUST be explicit: MaxSizedBox's layout treats a Text
                      with props but no wrap="wrap" as non-wrapping, while Ink
                      wraps it at render — long lines would then render more
                      rows than the height cap accounts for.
                      （wrap は必ず明示すること: MaxSizedBox のレイアウト計算は、props を持つが
                      wrap="wrap" の無い Text を折り返さないものとして扱う一方、Ink は描画時に
                      折り返す — すると長い行が高さ上限の想定より多くの行を占めてしまう。） */}
                  <Text wrap="wrap" color={theme.text.secondary}>
                    {line === '' ? ' ' : line}
                  </Text>
                </Box>
              ))}
            </MaxSizedBox>
            {/* Byte-cap truncation is a distinct omission from the line-hidden
                marker above, and can happen with no lines hidden at all.
                （バイト上限による切り詰めは、上の「行非表示」マーカーとは別種の省略であり、
                非表示行が 1 行も無くても起こりうる。） */}
            {visiblePreview.truncated ? (
              <Text color={theme.text.secondary}>
                {t('… preview truncated (file too large) …')}
              </Text>
            ) : null}
          </>
        )}
      </Box>

      {actionError ? (
        <Box marginTop={1}>
          {/* Error messages can embed the staged path, whose basename derives
              from the model-generated skill name — sanitize like the rest.
              （エラーメッセージには仮置きパスが含まれうるが、そのファイル名はモデル生成の
              スキル名に由来する — 他と同様に無害化する。） */}
          <Text color={theme.status.error}>
            {sanitizeMultilineForDisplay(actionError)}
          </Text>
        </Box>
      ) : null}

      <Box marginTop={1}>
        <RadioButtonSelect items={options} onSelect={handleSelect} isFocused />
      </Box>
      <Box marginTop={1}>
        <Text color={theme.text.secondary}>
          {t('o open in editor · Esc decide later')}
        </Text>
      </Box>
    </Box>
  );
};
