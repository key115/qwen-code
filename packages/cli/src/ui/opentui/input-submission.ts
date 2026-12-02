/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { HumanPromptInput } from '@qwen-code/qwen-code-core/core/workflow-intent.js';
import {
  CLIPBOARD_PASTE_FRAMING,
  framePasteExpansion,
  restorePasteDraft,
} from '../utils/paste-placeholders.js';

// 【補足】このファイルの役割: OpenTUI の入力欄（composer）から送信されたプロンプトの「送信単位」の型定義と、
// キャンセル・キュー解除などで送信済み／キュー中のプロンプトを入力欄へ「戻す」ための合成処理を提供する。
// 主な利用箇所:
// - input-prompt.tsx: 送信時に OpenTuiInputSubmission を組み立て、キャンセル時に restoreInputSubmissions で下書きへ戻す。
// - live-turn.ts: キュー中のメッセージを結合したり、中断時（interrupt）に OpenTuiCancelSettled で結果を通知する。
// - start-opentui-ui.tsx: returnToComposer で、ダイアログ表示中（入力欄がアンマウント中）でもプロンプトを保持する。
// 関連: packages/cli/src/ui/utils/paste-placeholders.ts（大きなペーストのプレースホルダー化と展開）。

// 【補足】入力欄に復元するための「下書き」スナップショット。表示用テキスト（displayText、ペーストは
// プレースホルダーのまま）と、モデルに送るテキスト（modelText、ペースト展開済み）を別々に保持する。
// readonly はプロパティの再代入をコンパイル時に禁止する修飾子（Java の final フィールドに近い）。

export interface OpenTuiRestoredDraft {
  readonly modelText: string;
  readonly displayText: string;
  readonly submittedPrompt: string;
  readonly humanInput?: HumanPromptInput;
  readonly hasUnknownInput: boolean;
  readonly pasteExpansions?: ReadonlyMap<string, string>;
}

// 【補足】入力欄からの 1 回分の送信内容。text はモデル送信用、displayText は画面表示用、
// submittedPrompt は履歴などに記録されるプロンプト。deferUntilIdle が true のエントリーは、
// live-turn.ts の drainQueue() でターン途中の差し込み（steering）対象から外され、ターン終了まで待つ。
// pasteExpansions はプレースホルダー → ペースト本文の対応表。
// `?:` はオプショナルプロパティ（undefined を許す）。
export interface OpenTuiInputSubmission {
  text: string;
  imagePaths?: readonly string[];
  submittedPrompt?: string;
  deferUntilIdle?: boolean;
  displayText?: string;
  humanInput?: HumanPromptInput;
  hasUnknownInput?: boolean;
  pasteExpansions?: ReadonlyMap<string, string>;
  restoredDraft?: OpenTuiRestoredDraft;
}

/** Restore queue entries and a successor draft without losing their source. （キュー中のエントリーと後続の下書きを、元の情報を失わずに復元する） */
// 【補足】複数の送信（キュー中のメッセージなど）を 1 つの OpenTuiInputSubmission に結合して入力欄へ戻す。
// 手順:
// 1. 各エントリーについて、表示テキストが変わっていなければ保存済みの restoredDraft を使い、
//    そうでなければエントリーの各フィールドから下書きを組み立てる。
// 2. 表示テキストは restorePasteDraft でペーストのプレースホルダー名の衝突を解消しつつ separator で連結する
//    （pasteExpansions は前の下書きの結果を引き継いで累積する）。
// 3. モデル用テキストは、末尾にクリップボード貼り付けの説明文（CLIPBOARD_PASTE_FRAMING）が付いていれば
//    いったん外して連結し、最後に 1 回だけ付け直す（説明文が重複しないようにするため）。
// 4. deferUntilIdle は全エントリーが true のときだけ true、画像パスは全エントリー分を連結する。
// 呼び出し元: live-turn.ts（キューの復元）、input-prompt.tsx（キャンセル時の下書き復元）、下の returnToComposer。
export function restoreInputSubmissions(
  entries: readonly OpenTuiInputSubmission[],
  separator = '\n\n',
  pendingPastes: ReadonlyMap<string, string> = new Map(),
): OpenTuiInputSubmission {
  let pasteExpansions = new Map(pendingPastes);
  const drafts = entries.map((entry) =>
    entry.restoredDraft &&
    (entry.displayText ?? entry.text) === entry.restoredDraft.displayText
      ? entry.restoredDraft
      : {
          modelText: entry.text,
          displayText: entry.displayText ?? entry.text,
          submittedPrompt: entry.submittedPrompt ?? entry.text,
          humanInput: entry.humanInput,
          hasUnknownInput: entry.hasUnknownInput ?? !entry.humanInput,
          pasteExpansions: entry.pasteExpansions,
        },
  );
  const displayText = drafts
    .map((draft) => {
      const restored = restorePasteDraft(
        draft.displayText,
        draft.pasteExpansions ?? new Map(),
        pasteExpansions,
      );
      pasteExpansions = restored.pasteExpansions;
      return restored.text;
    })
    .join(separator);
  const humanTexts = drafts.flatMap((draft) =>
    draft.humanInput ? [draft.humanInput.text] : [],
  );
  const submittedPrompt = drafts
    .map((draft) => draft.submittedPrompt)
    .join(separator);
  // 【補足】framePasteExpansion で再生成した結果と一致する場合だけ「説明文付きの展開済みテキスト」と判定する。
  // ユーザーが偶然同じ文字列で終わる文章を入力した場合に誤って末尾を削らないための確認。
  let hasFramedPaste = false;
  const framingSuffix = `\n${CLIPBOARD_PASTE_FRAMING}`;
  const modelText = drafts
    .map((draft) => {
      const text = draft.modelText;
      if (
        draft.pasteExpansions?.size &&
        text.endsWith(framingSuffix) &&
        framePasteExpansion(draft.displayText, draft.pasteExpansions) === text
      ) {
        hasFramedPaste = true;
        return text.slice(0, -framingSuffix.length);
      }
      return text;
    })
    .join(separator);
  return {
    text: displayText,
    imagePaths: entries.flatMap((entry) => entry.imagePaths ?? []),
    submittedPrompt,
    deferUntilIdle: entries.every((entry) => entry.deferUntilIdle),
    restoredDraft: {
      displayText,
      modelText: hasFramedPaste ? modelText + framingSuffix : modelText,
      submittedPrompt,
      hasUnknownInput: drafts.some((draft) => draft.hasUnknownInput),
      // 【補足】`...(cond ? {...} : {})` は条件付きでプロパティを追加するイディオム（スプレッド構文）。
      // 値が無いときにキー自体を作らないので、`undefined` のプロパティが残らない。
      ...(humanTexts.length
        ? { humanInput: { text: humanTexts.join(separator) } }
        : {}),
      ...(pasteExpansions.size ? { pasteExpansions } : {}),
    },
  };
}

// 【補足】ターン中断（キャンセル）が確定したときに呼ばれるコールバックの型。引数は判別可能なユニオン型
// （discriminated union）で、kind が 'cancelled' なら戻すべきキュー中のメッセージと送信中のプロンプトを、
// 'reset' ならトランスクリプトのリセットを表す。Java の sealed interface + record に近い。
// 戻り値: input-prompt.tsx の cancelTurn() が中断したプロンプトを入力欄へ戻したとき true を返し、
// live-turn.ts はそれを見て（ツール未実行などの条件下で）トランスクリプトから該当ユーザー行を取り消す。
// input-prompt.tsx の cancelTurn() が onInterrupt 経由で live-turn.ts の interrupt() に渡す。
export type OpenTuiCancelSettled = (
  input:
    | {
        kind: 'cancelled';
        queued: OpenTuiInputSubmission | null;
        prompt: OpenTuiInputSubmission | null;
      }
    | { kind: 'reset' },
) => boolean | void;

// 【補足】入力欄（composer）コンポーネントが外部へ公開する操作ハンドル。input-prompt.tsx が自身をここに登録し、
// start-opentui-ui.tsx などアプリ側がテキストの取得・設定やプロンプトの差し戻しに使う。
export interface OpenTuiComposerHandle {
  getText(): string;
  setText(text: string): void;
  cancelTurn?(): void;
  submitDraft?(text: string): Promise<void>;
  /** Puts a prompt back ahead of whatever the composer holds. （入力欄の現在の内容より前にプロンプトを戻す） */
  restoreSubmission?(submission: OpenTuiInputSubmission): void;
  invalidateImportedInput?(): void;
}

/**
 * The entry's hold on the composer. A dialog unmounts the composer, so a
 * prompt handed back meanwhile waits in `returned` for the next one to mount.
 *
 * 日本語
 * エントリー（アプリ側）が保持する入力欄への参照。ダイアログが表示されると入力欄はアンマウントされるので、
 * その間に戻されたプロンプトは `returned` に保持され、次に入力欄がマウントされるのを待つ。
 */
// 【補足】React の useRef で作られる { current } オブジェクトと同じ形にしてあり、
// start-opentui-ui.tsx では useRef の戻り値をそのままこの型として使っている。
export interface OpenTuiComposerSlot {
  current: OpenTuiComposerHandle | null;
  returned?: OpenTuiInputSubmission;
}

/** Puts a prompt back in the composer, or keeps it until one mounts. （プロンプトを入力欄に戻す。入力欄が無ければマウントされるまで保持する） */
// 【補足】start-opentui-ui.tsx の useOpenTuiLiveTurn の onPromptReturned から呼ばれるほか、
// opentui-app-shell.tsx でも実行を拒否されたキュー中のコマンドを入力欄へ戻すのに使われる。
export function returnToComposer(
  slot: OpenTuiComposerSlot,
  submission: OpenTuiInputSubmission,
  options?: { unmounting?: boolean },
): void {
  // A composer about to unmount would lose what it was handed, so the text
  // waits for the next mount instead.
  // アンマウント直前の入力欄に渡すと内容が失われるので、代わりに次のマウントまでテキストを待たせる。
  const restore = options?.unmounting
    ? undefined
    : slot.current?.restoreSubmission;
  if (restore) {
    restore(submission);
    return;
  }
  // Each prompt goes back ahead of what came back before it, as it does in a
  // mounted composer.
  // マウント済みの入力欄と同じく、各プロンプトはそれ以前に戻されたものより前に置かれる。
  slot.returned = slot.returned
    ? restoreInputSubmissions([submission, slot.returned], '\n')
    : submission;
}
