/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Web Shell のチャット入力欄から送られるプロンプトの「キュー」を管理する
// React フック useQueuedPrompts() を提供する（ファイルの大半はこの 1 つのフック本体）。
// - エージェントが応答中（ストリーミング中）に入力されたプロンプトを一時保持し、ターン終了後に順に送る。
// - デーモン（daemon）側のネイティブなプロンプトキュー（pending prompts）と、ローカルの行を ID で照合
//   （reconcile）し、リロード・再接続・他クライアントからの操作があっても表示を一致させる。
// - 実行中のターンへの「途中挿入」（mid-turn message）、その削除・編集、「今すぐ送る」を扱う。
// - 送信失敗時やキュー消去時には、プロンプトの本文を入力欄（エディタ）へ戻す（mergeRestoredPromptText）。
// 呼び出し元: components/ChatPane.tsx（useQueuedPrompts({...}) で利用し、結果を QueuedPromptDisplay に渡す）。
// 関連: components/QueuedPromptDisplay.tsx（QueuedPrompt 型と表示）、midTurnDedup.ts、
// @qwen-code/web-shell/daemon-react-sdk（デーモン接続・保留プロンプトイベントの購読 API）。
// テスト: useQueuedPrompts.midTurnReconcile.test.tsx ほか useQueuedPrompts.*.test.tsx。
import { randomUUID } from '../utils/random-uuid.js';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  consumePendingPromptEvents,
  getPendingPromptEvents,
  getPendingPromptVersion,
  subscribePendingPromptEvents,
  subscribePendingPromptVersion,
  useDaemonMidTurnInjected,
  useDaemonSessionOwnerGuard,
  type DaemonSessionActions,
  type DaemonStreamingState,
  type DaemonWorkspaceActions,
} from '@qwen-code/web-shell/daemon-react-sdk';
import type {
  DaemonInputAnnotation,
  DaemonMidTurnMessagesResult,
  DaemonPendingPromptSummary,
  DaemonSessionAttachmentReference,
  DaemonTranscriptStore,
  PromptContentBlock,
} from '@qwen-code/sdk/daemon';
import {
  DaemonHttpError,
  DaemonPendingPromptLimitError,
} from '@qwen-code/sdk/daemon';
import { IMAGE_ONLY_PROMPT_TEXT } from '@qwen-code/acp-bridge/bridgeTypes';
import type { PromptFile, PromptImage } from '../adapters/promptTypes';
import type { EditorHandle } from './useComposerCore';
import { removeInjectedFromQueue } from '../midTurnDedup';
import { isCommandPrompt } from '../utils/localCommandQueue';
import type { getTranslator } from '../i18n';
import type { QueuedPrompt } from '../components/QueuedPromptDisplay';
import { readWorkspaceFileAsBlob } from '../components/artifacts/artifactUtils';
import {
  MAX_FILE_ATTACHMENT_DATA_BYTES,
  normalizeImageMediaType,
  normalizeTextMediaType,
  sanitizeAttachmentName,
} from '../utils/imageIngestion';

// 【補足】React の RefObject と同じ形（current プロパティを持つ箱）の最小限の型。
// useRef() の戻り値をそのまま渡せる。
interface RefBox<T> {
  current: T;
}

// 【補足】useQueuedPrompts() の引数。ChatPane.tsx が接続状態・デーモンの機能フラグ（capabilities）・
// アクション群を渡す。can* 系はデーモンが対応する API を広告（advertise）しているかどうかで、
// 古いデーモンとの互換のために機能ごとに分岐する。
interface UseQueuedPromptsArgs {
  /** Synchronous caller policy, checked again immediately before SDK dispatch.
   * Return a message to reject locally; undefined permits dispatch.
   * （呼び出し側の同期的な送信可否ポリシー。SDK へ送り出す直前にも再確認される。
   * 文字列を返すとローカルで拒否し、undefined なら送信を許可する） */
  getPromptDispatchError?: (text: string) => string | undefined;
  connected: boolean;
  writeBlocked?: boolean;
  runtimeStopped?: boolean;
  sessionId?: string;
  workspaceCwd?: string;
  clientId?: string;
  /**
   * Whether the daemon advertises `session_mid_turn_message_mutation`. Gates the
   * mid-turn delete/edit mutations — including the keyboard path, which the view
   * layer's hidden buttons can't reach — so an older daemon that mints message
   * ids without the route isn't sent a DELETE it answers with a 404.
   *
   * 日本語
   * デーモンが `session_mid_turn_message_mutation` を広告しているか。ターン途中メッセージの
   * 削除・編集操作をこのフラグで制限する（ビュー層の非表示ボタンでは防げないキーボード操作も含む）。
   * これにより、メッセージ ID は発行するがこのルートを持たない古いデーモンに、404 が返る DELETE を送らない。
   */
  canMutateMidTurn: boolean;
  /**
   * Whether the daemon advertises `session_mid_turn_message_query`. Gates the
   * daemon-owned queue lifecycle. With it, accepted messages are restored and
   * reconciled by id across drain or idle promotion; without it the hook keeps
   * the legacy local fallback used by older daemons.
   *
   * 日本語
   * デーモンが `session_mid_turn_message_query` を広告しているか。デーモン主導のキューのライフサイクルを
   * このフラグで切り替える。対応していれば、受理されたメッセージは排出（drain）やアイドル時の昇格
   * （promotion）をまたいで ID により復元・照合される。非対応なら古いデーモン向けのローカルな代替処理を使う。
   */
  canQueryMidTurn: boolean;
  /** Whether `session_prompt` advertises the native prompt queue routes.
   * OpenAPI hosts can send prompts without exposing the daemon queue.
   * （`session_prompt` がネイティブなプロンプトキューのルートを広告しているか。
   * OpenAPI ホストはデーモンのキューを公開せずにプロンプトを送れる） */
  canQueryPendingPrompts: boolean;
  /**
   * Whether the daemon advertises `session_attachments`. With it,
   * attachments travel with a mid-turn message and are injected into the
   * running turn; without it they stay queued for the next turn.
   *
   * 日本語
   * デーモンが `session_attachments` を広告しているか。対応していれば添付ファイルは途中挿入メッセージと
   * 一緒に送られ、実行中のターンへ注入される。非対応なら次のターンまでキューに残る。
   */
  canInjectMidTurnMedia: boolean;
  workspaceFileActions?: Pick<DaemonWorkspaceActions, 'readFileBytes' | 'stat'>;
  streamingState: DaemonStreamingState;
  sessionHasActivePrompt?: boolean;
  /** Keep ordinary submissions local until the Goal is paused, cleared, or the
   * user explicitly inserts one into the current turn.
   * （Goal（目標モード）が一時停止・解除されるか、ユーザーが明示的に現在のターンへ挿入するまで、
   * 通常の送信をローカルに保持する） */
  holdQueuedPromptsLocally?: boolean;
  sessionActions: DaemonSessionActions;
  store: DaemonTranscriptStore;
  editorRef: RefBox<EditorHandle | null>;
  reportError: (error: unknown, fallback: string) => void;
  t: ReturnType<typeof getTranslator>;
}

// 【補足】getPromptDispatchError() により送信が拒否されたことを示す専用の例外クラス。
// instanceof で通常の通信エラーと区別し、エラー報告の仕方を変えるために使う。
class PromptDispatchBlockedError extends Error {}

// 【補足】完了済みとして記憶しておくプロンプト ID の上限（古いものから捨てる）。
// 遅れて届いたイベントで完了済みの行を再表示しないための記録が無制限に増えるのを防ぐ。
const MAX_COMPLETED_PROMPT_IDS = 100;

// 【補足】キューの所有者キー。「ワークスペースのパス + NUL 文字 + セッション ID」を連結した文字列で、
// セッションごとのキューを Map に退避（stash）する際のキーになる。NUL（\u0000）は通常のパスや ID に
// 現れないので区切り文字として安全。セッション ID が無ければ undefined。
function queueOwnerKey(
  workspaceCwd: string | undefined,
  sessionId: string | undefined,
): string | undefined {
  return sessionId ? `${workspaceCwd ?? ''}\u0000${sessionId}` : undefined;
}

/**
 * Resolve the stash key holding `sessionId`'s prompts as of NOW.
 *
 * The workspace half of an owner key can resolve — or change — at any time, and
 * the owner-change effect relocates the whole stash onto the new key and
 * deletes the old one. A key captured when an insert started can therefore be
 * gone by the time that insert settles; writing through it would silently drop
 * the update. Session ids are unique (the same invariant the relocation itself
 * relies on), so any stash whose session half matches belongs to this session.
 *
 * 日本語
 * `sessionId` のプロンプトを保持している退避（stash）キーを「今の時点」で解決する。
 *
 * 所有者キーのワークスペース部分はいつでも確定したり変わったりしうる。所有者変更の副作用（effect）は
 * 退避データ全体を新しいキーへ移し、古いキーを削除する。そのため挿入処理の開始時に取得したキーは、
 * その処理が完了する頃には消えている可能性があり、そのキー経由で書き込むと更新が黙って失われる。
 * セッション ID は一意（移し替え処理自体が前提にしているのと同じ不変条件）なので、
 * セッション部分が一致する退避データはこのセッションのものとみなせる。
 */
function resolveStashKey(
  stash: ReadonlyMap<string, QueuedPrompt[]>,
  capturedKey: string | undefined,
  sessionId: string | undefined,
): string | undefined {
  if (capturedKey !== undefined && stash.has(capturedKey)) return capturedKey;
  if (!sessionId) return capturedKey;
  const suffix = `\u0000${sessionId}`;
  for (const key of stash.keys()) {
    if (key.endsWith(suffix)) return key;
  }
  return capturedKey;
}

// 【補足】デーモンにまだ一度も送っていない（サーバー側 ID・状態・途中挿入状態がどれも無い）、
// 純粋にローカルで保持しているだけの行かどうかを判定する。
function isLocallyHeldPrompt(prompt: QueuedPrompt): boolean {
  return (
    prompt.serverPromptId === undefined &&
    prompt.serverState === undefined &&
    prompt.midTurnState === undefined
  );
}

/**
 * Drop a finished release chain from `ref` so later sends stop queueing behind
 * it. A prompt typed while the chain is draining appends itself to the tail,
 * so "the tail I awaited" and "the tail the chain has now" can differ: when
 * they do, re-arm on the newer tail instead of retiring a chain that still has
 * links to run.
 *
 * 日本語
 * 完了した解放チェーン（release chain）を `ref` から外し、以降の送信がその後ろに並ばないようにする。
 * チェーンの排出中に入力されたプロンプトは自分を末尾（tail）に追加するので、「待っていた末尾」と
 * 「チェーンの現在の末尾」が異なることがある。異なる場合は、まだ実行すべきリンクが残っている
 * チェーンを廃棄せず、新しい末尾に対して改めて待ち受ける。
 *
 * 【補足】Promise の連鎖（tail）で送信を直列化している。tail.then(settle, settle) は成功・失敗の
 * どちらでも settle を呼ぶ（Java の CompletableFuture.whenComplete に近い）。
 */
function retireChainWhenDrained<T extends { tail: Promise<void> }>(
  ref: { current: T | null },
  chain: T,
): void {
  const tail = chain.tail;
  const settle = () => {
    if (ref.current !== chain) return;
    if (chain.tail !== tail) {
      retireChainWhenDrained(ref, chain);
      return;
    }
    ref.current = null;
  };
  void tail.then(settle, settle);
}

// 【補足】入力注釈（ファイル参照チップ）を取り除いた表示用テキストと、参照されたファイルパスの一覧。
interface AnnotatedFiles {
  displayText: string;
  paths: string[];
}

// 【補足】入力テキスト中のファイル参照注釈（@file のようなチップ）を検証して取り出す。
// 処理: 1. 前後の空白を除いたテキスト基準に注釈の位置を補正し、2. 各注釈がファイル参照で、
// 位置が昇順・範囲内・テキストが一致しているかを確認し、3. 注釈部分を後ろから削って表示用テキストを作る。
// どれか 1 つでも不整合があれば undefined を返し、呼び出し側は注釈を信用しない扱いにする。
function annotatedFiles(
  text: string,
  inputAnnotations: readonly DaemonInputAnnotation[] | undefined,
): AnnotatedFiles | undefined {
  if (!inputAnnotations || inputAnnotations.length === 0) {
    return { displayText: text.trim(), paths: [] };
  }
  const leadingWhitespace = text.length - text.trimStart().length;
  const trimmed = text.trim();
  const ranges: Array<{ start: number; end: number }> = [];
  const paths: string[] = [];
  let previousEnd = 0;
  for (const annotation of inputAnnotations) {
    const start = annotation.start - leadingWhitespace;
    const end = annotation.end - leadingWhitespace;
    const metadata = annotation.reference.metadata;
    const fileKind =
      metadata && typeof metadata === 'object' && 'fileKind' in metadata
        ? metadata.fileKind
        : undefined;
    if (
      annotation.reference.kind !== 'file' ||
      (fileKind !== undefined && fileKind !== 'file') ||
      !annotation.reference.value ||
      start < previousEnd ||
      start < 0 ||
      end > trimmed.length ||
      trimmed.slice(start, end) !== annotation.text
    ) {
      return undefined;
    }
    ranges.push({ start, end });
    paths.push(annotation.reference.value);
    previousEnd = end;
  }
  let displayText = trimmed;
  for (const range of ranges.reverse()) {
    displayText = `${displayText.slice(0, range.start)}${displayText.slice(range.end)}`;
  }
  return {
    displayText: displayText.trim(),
    paths,
  };
}

// 【補足】ファイルパスから添付ファイル（PromptFile）の表示情報を作る。MIME タイプは拡張子から
// 画像→テキストの順に推定し、どちらでもなければ application/octet-stream とする。
function annotatedFile(filePath: string): PromptFile {
  const name = sanitizeAttachmentName(filePath);
  return {
    name,
    media_type:
      normalizeImageMediaType('', name) ??
      normalizeTextMediaType('', name) ??
      'application/octet-stream',
  };
}

/**
 * Merge a restored prompt's text into the editor content. Restoration paths
 * (failed submits, failed mid-turn inserts, queue clears) prepend the prompt
 * above whatever the user is currently typing — but several of them can fire
 * for the same prompt across reconnects/refreshes, and a user retrying an
 * identical message produces the same text twice. Stacking those copies is
 * what #7128 reports as "inputs concatenated after refresh", so restoring
 * text that is already present at the top of the editor is a no-op.
 *
 * 日本語
 * 復元されたプロンプトの本文をエディタの内容へマージする。復元経路（送信失敗、途中挿入の失敗、
 * キュー消去）は、ユーザーが現在入力中の内容の上にプロンプトを差し込む。しかし同じプロンプトに対して
 * 再接続やリフレッシュをまたいで複数の経路が発火することがあり、同一メッセージを再送したユーザーでは
 * 同じテキストが 2 回現れる。それらを積み重ねてしまうのが #7128 で報告された「リフレッシュ後に入力が
 * 連結される」問題なので、エディタの先頭に既に同じテキストがあれば何もしない。
 */
export function mergeRestoredPromptText(current: string, text: string): string {
  if (!current.trim()) return text;
  if (current === text || current.startsWith(`${text}\n`)) return current;
  return `${text}\n${current}`;
}

// 【補足】保留プロンプト一覧の再取得結果。判別共用体（discriminated union）で、status が
// 'refreshed' のときだけ pendingPrompts を持つ。'skipped'=条件を満たさず実行せず、
// 'superseded'=より新しい再取得に追い越された、'failed'=取得失敗。
// Java の sealed interface + record に近く、status で分岐するとその型に絞り込まれる。
type RefreshPendingPromptsResult =
  | {
      status: 'refreshed';
      pendingPrompts: readonly DaemonPendingPromptSummary[];
    }
  | { status: 'skipped' | 'superseded' | 'failed' };

// 【補足】2 つのキュー配列が表示上同じかを比較する（浅い比較）。同じなら setState を省略して
// 無駄な再描画を避けるために使う。添付類は件数だけを比較している。
function areQueuedPromptsEqual(
  left: readonly QueuedPrompt[],
  right: readonly QueuedPrompt[],
): boolean {
  if (left.length !== right.length) return false;
  return left.every((prompt, index) => {
    const other = right[index];
    return (
      other !== undefined &&
      prompt.id === other.id &&
      prompt.sessionId === other.sessionId &&
      prompt.text === other.text &&
      prompt.serverPromptId === other.serverPromptId &&
      prompt.serverState === other.serverState &&
      prompt.midTurnState === other.midTurnState &&
      prompt.midTurnMessageId === other.midTurnMessageId &&
      prompt.midTurnFailedAction === other.midTurnFailedAction &&
      prompt.isInserting === other.isInserting &&
      prompt.isEditing === other.isEditing &&
      prompt.isRemoving === other.isRemoving &&
      prompt.payloadCompleteness === other.payloadCompleteness &&
      prompt.submittedPrompt === other.submittedPrompt &&
      (prompt.images?.length ?? 0) === (other.images?.length ?? 0) &&
      (prompt.files?.length ?? 0) === (other.files?.length ?? 0) &&
      (prompt.inputAnnotations?.length ?? 0) ===
        (other.inputAnnotations?.length ?? 0)
    );
  });
}

// 【補足】キューの画像をトランスクリプトストア（DaemonTranscriptStore）に書き込む形式へ変換する。
function toStoreImages(
  images: readonly PromptImage[] | undefined,
): Array<{ data: string; mimeType: string }> | undefined {
  if (!images || images.length === 0) return undefined;
  return images.map((image) => ({
    data: image.data,
    mimeType: image.media_type || 'image/*',
  }));
}

/**
 * Recover queued-row images from a reconciliation snapshot's media blocks.
 * After a page refresh the in-memory pending admission is gone, so the daemon
 * snapshot is the only source left for the attachments.
 *
 * 日本語
 * 照合用スナップショットのメディアブロックから、キュー行の画像を復元する。
 * ページをリフレッシュした後はメモリ上の保留中の受理情報が失われているため、
 * 添付を取り戻せる情報源はデーモンのスナップショットしか残っていない。
 */
function contentToImages(
  content: readonly PromptContentBlock[] | undefined,
): PromptImage[] | undefined {
  if (!content || content.length === 0) return undefined;
  const images: PromptImage[] = [];
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue;
    const record = block as Record<string, unknown>;
    if (record['type'] !== 'image') continue;
    const data = record['data'];
    const mimeType = record['mimeType'];
    if (typeof data === 'string') {
      images.push({
        data,
        media_type: typeof mimeType === 'string' ? mimeType : 'image/*',
      });
    }
  }
  return images.length > 0 ? images : undefined;
}

// 【補足】contentToImages() のファイル版。attachmentId を持つ resource ブロックを PromptFile に戻す。
// 名前の情報は無いので attachmentId を名前として使う。
function contentToFiles(
  content: readonly PromptContentBlock[] | undefined,
): PromptFile[] | undefined {
  if (!content || content.length === 0) return undefined;
  const files: PromptFile[] = [];
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue;
    const record = block as Record<string, unknown>;
    if (
      record['type'] !== 'resource' ||
      typeof record['attachmentId'] !== 'string'
    ) {
      continue;
    }
    files.push({
      name: record['attachmentId'],
      attachmentId: record['attachmentId'],
      media_type:
        typeof record['mimeType'] === 'string'
          ? record['mimeType']
          : 'application/octet-stream',
      ...(typeof record['size'] === 'number' ? { size: record['size'] } : {}),
    });
  }
  return files.length > 0 ? files : undefined;
}

// The SDK substitutes this text block for a attachment reference it could not
// hydrate (DaemonSessionClient.hydrateBlock); keep in sync with the SDK.
// SDK は、実体を取得（hydrate）できなかった添付参照の代わりにこのテキストブロックを置く
// （DaemonSessionClient.hydrateBlock）。SDK 側と文字列を一致させておくこと。
const MEDIA_UNAVAILABLE_PLACEHOLDER = '[Attachment is no longer available]';

// 【補足】スナップショットに「添付が既に利用できない」プレースホルダーが含まれるか。
// 含まれる場合、その行は元の添付を完全には再現できない（劣化した）状態とみなす。
function contentHasDegradedMedia(
  content: readonly PromptContentBlock[] | undefined,
): boolean {
  if (!content || content.length === 0) return false;
  return content.some((block) => {
    if (typeof block !== 'object' || block === null) return false;
    const record = block as Record<string, unknown>;
    return (
      record['type'] === 'text' &&
      record['text'] === MEDIA_UNAVAILABLE_PLACEHOLDER
    );
  });
}

// A transient hydration failure (anything but 404/410) returns the raw
// reference block — an image-shaped block without string `data` — instead of
// the placeholder (DaemonSessionClient.hydrateBlock). Treat it as provisional
// degradation: the daemon still holds the blob, so a later hydrated snapshot
// upgrades the row back, while editing it must stay blocked.
// 一時的な取得失敗（404/410 以外）の場合は、プレースホルダーではなく生の参照ブロック
// （文字列の `data` を持たない画像型のブロック）が返される（DaemonSessionClient.hydrateBlock）。
// これを暫定的な劣化として扱う: デーモンはまだ実体（blob）を保持しているので、後で取得済みの
// スナップショットが来れば行は元に戻るが、それまで編集は禁止のままにしておく必要がある。
function contentHasUnhydratedMedia(
  content: readonly PromptContentBlock[] | undefined,
): boolean {
  if (!content || content.length === 0) return false;
  return content.some((block) => {
    if (typeof block !== 'object' || block === null) return false;
    const record = block as Record<string, unknown>;
    return (
      (record['type'] === 'image' && typeof record['data'] !== 'string') ||
      (record['type'] === 'resource' &&
        typeof record['attachmentId'] === 'string')
    );
  });
}

// 【補足】キューの添付ファイルをトランスクリプトストアに書き込む形式（名前と MIME タイプ）へ変換する。
function toStoreFiles(
  files: readonly PromptFile[] | undefined,
): Array<{ name: string; mimeType: string }> | undefined {
  if (!files || files.length === 0) return undefined;
  return files.map((file) => ({
    name: file.name,
    mimeType: file.media_type || 'text/plain',
  }));
}

// The daemon renders a text-less prompt with an image block as this
// placeholder (`extractPromptText` in packages/acp-bridge/src/bridge.ts); a
// text-less prompt without one renders as ''.
// デーモンは、本文が無く画像ブロックだけのプロンプトをこのプレースホルダーとして描画する
// （packages/acp-bridge/src/bridge.ts の `extractPromptText`）。画像ブロックも無い場合は '' になる。
// 【補足】そのためローカルの本文が空でサーバー側が IMAGE_ONLY_PROMPT_TEXT なら一致とみなす。
function pendingPromptTextsMatch(localText: string, serverText: string) {
  return (
    localText === serverText ||
    (localText.trim().length === 0 && serverText === IMAGE_ONLY_PROMPT_TEXT)
  );
}

/**
 * Whether a payload carries more than its rendered text: attachments, or the
 * reference chips a rendering drops. A started event cannot reproduce such a
 * payload, so every route that owes it a transcript copy keeps it under the
 * daemon's id — and the mid-turn insert route, which sends text only, refuses
 * such a row rather than drop what it cannot carry.
 *
 * 日本語
 * ペイロードが描画テキスト以上のもの（添付、または描画時に落ちる参照チップ）を含むかどうか。
 * 開始イベント（started event）ではそのようなペイロードを再現できないため、トランスクリプトへの
 * 写しが必要な経路はすべてデーモンの ID のもとでそれを保持する。また、テキストしか送れない
 * 途中挿入ルートは、運べないものを捨てるよりも、そのような行を拒否する。
 */
function eventCannotReproducePayload(prompt: QueuedPrompt): boolean {
  return (
    (prompt.images?.length ?? 0) > 0 ||
    (prompt.files?.length ?? 0) > 0 ||
    (prompt.inputAnnotations?.length ?? 0) > 0
  );
}

/**
 * Whether a local row still in flight is the same message as a server-side
 * prompt. A rendered text is not an identity: the daemon renders every
 * text-less prompt with an image block as the same '[image]' placeholder,
 * and one without an image block as ''. A row without attachments binds by
 * exact text; the daemon omits the originator when the submitter had no
 * client id, which is still possibly ours, so that route fails open. A row
 * carrying attachments may claim a server prompt only through the guarded
 * placeholder route: stamped with this client's id, rendered text-less, and
 * carrying fully hydrated media identical to the row's — anything that
 * cannot be compared is refused.
 *
 * 日本語
 * まだ処理中のローカル行が、サーバー側のプロンプトと同じメッセージかどうか。描画テキストは同一性の
 * 根拠にならない: デーモンは本文が無く画像ブロックを持つプロンプトをすべて同じ '[image]'
 * プレースホルダーで描画し、画像ブロックも無ければ '' で描画する。添付の無い行は本文の完全一致で
 * 紐づける。送信者にクライアント ID が無かった場合デーモンは送信元（originator）を省略するが、
 * それでも自分の送信である可能性があるので、この経路は「許可側に倒す（fail open）」。添付を持つ行が
 * サーバー側プロンプトを自分のものとできるのは、ガード付きのプレースホルダー経路だけ: このクライアントの
 * ID が付与され、本文無しで描画され、行と同一の完全に取得済みのメディアを持つこと。
 * 比較できないものはすべて拒否する。
 */
function matchesUnboundSubmittingRow(
  item: QueuedPrompt,
  server: {
    text: string;
    originatorClientId?: string | undefined;
    content?: readonly PromptContentBlock[] | undefined;
  },
  clientId: string | undefined,
): boolean {
  if (item.serverPromptId || item.serverState !== 'submitting') return false;
  const hasAttachments =
    (item.images?.length ?? 0) > 0 || (item.files?.length ?? 0) > 0;
  if (!hasAttachments) {
    return (
      item.text === server.text &&
      (server.originatorClientId === undefined ||
        server.originatorClientId === clientId)
    );
  }
  if (
    server.originatorClientId === undefined ||
    server.originatorClientId !== clientId
  ) {
    return false;
  }
  // A prompt with text renders that text, so only a text-less row can own a
  // placeholder rendering.
  // 本文を持つプロンプトはその本文で描画されるので、プレースホルダー表示を自分のものとできるのは
  // 本文の無い行だけである。
  if (item.text.trim().length > 0) return false;
  if (server.text !== IMAGE_ONLY_PROMPT_TEXT && server.text !== '') {
    return false;
  }
  if (server.content === undefined) {
    // The started event carries no content to compare media with, so no
    // attachment row can prove ownership here. An ordinary submission's echo
    // waits for its own admission id, and a resubmitted row binds in the
    // submit body's id arm.
    // 開始イベントにはメディアを比較するための内容（content）が無いので、ここでは添付付きの行は
    // 所有を証明できない。通常の送信のエコーは自身の受理 ID を待ち、再送信された行は
    // 送信処理本体の「ID による紐づけ」の分岐で紐づけられる。
    return false;
  }
  if ((item.files?.length ?? 0) > 0) return false;
  // A partially hydrated payload may be silently shortened — a lost image
  // degrades to a text placeholder and a transient failure stays a raw
  // reference, and contentToImages collects neither — so only fully hydrated
  // images can prove ownership.
  // 部分的にしか取得できていないペイロードは黙って短くなっている可能性がある（失われた画像は
  // テキストのプレースホルダーに劣化し、一時的な失敗は生の参照のまま残り、contentToImages は
  // どちらも拾わない）。そのため、完全に取得済みの画像だけが所有を証明できる。
  if (
    contentHasDegradedMedia(server.content) ||
    contentHasUnhydratedMedia(server.content)
  ) {
    return false;
  }
  const serverImages = contentToImages(server.content);
  if (!serverImages) return false;
  const itemImages = item.images ?? [];
  if (itemImages.length !== serverImages.length) return false;
  return itemImages.every(
    (image, index) => image.data === serverImages[index]?.data,
  );
}

// 【補足】useQueuedPrompts() の戻り値。ChatPane.tsx が受け取り、QueuedPromptDisplay や入力欄に渡す。
// - queuedPrompts / queuedTexts: 表示用のキュー行とその本文一覧
// - enqueuePrompt: 新しいプロンプトをキューに積む（または即送信する）。受け付けたら true
// - removeQueuedPrompt / insertQueuedPrompt / editQueuedPrompt: 行 ID 指定の削除・途中挿入・編集
// - editLastQueuedPrompt / clearQueuedPrompts: キーボード操作（↑ キーや Esc 等）向けの一括操作
export interface UseQueuedPromptsResult {
  queuedPrompts: QueuedPrompt[];
  queuedTexts: string[];
  enqueuePrompt: (
    text: string,
    images?: PromptImage[],
    files?: PromptFile[],
    onComplete?: () => void,
    inputAnnotations?: DaemonInputAnnotation[],
    onAdmitted?: () => void,
    submittedPrompt?: string,
  ) => boolean;
  removeQueuedPrompt: (id: number) => void;
  insertQueuedPrompt: (id: number) => Promise<void>;
  /** Ask the daemon to deliver the queued mid-turn messages now. （キュー済みの途中挿入メッセージを今すぐ配送するようデーモンに依頼する） */
  sendQueuedPromptNow: (id: number) => Promise<void>;
  editQueuedPrompt: (id: number) => Promise<void>;
  editLastQueuedPrompt: () => boolean;
  clearQueuedPrompts: () => boolean;
}

// 【補足】プロンプトキュー管理フック本体。大まかな構成:
// 1. 多数の useRef で「描画をまたいで保持する可変状態」を持つ（非同期処理の途中でも最新値を読むため）。
//    useState の queuedPrompts は表示用で、queuedPromptsRef と常に同期させる。
// 2. 所有者トークン（ownerToken）でセッション/ワークスペース/ランタイム停止の切り替えを検出し、
//    古いセッション向けの非同期処理の結果を捨てる。
// 3. デーモンの保留プロンプト一覧（pending prompts）や途中挿入メッセージ一覧を取得し、
//    syncServerQueuedPrompts() などでローカル行と照合（reconcile）する。
// 4. 送信・途中挿入・削除・編集・消去の各操作を useCallback で公開する。
// 引数の分割代入（{ a, b = false, sessionActions: unguardedSessionActions }）は、
// 既定値の指定と別名へのリネームを同時に行う TypeScript/JavaScript の構文。
export function useQueuedPrompts({
  getPromptDispatchError,
  connected,
  writeBlocked = false,
  runtimeStopped = false,
  sessionId,
  workspaceCwd,
  clientId,
  canMutateMidTurn,
  canQueryMidTurn,
  canQueryPendingPrompts,
  canInjectMidTurnMedia,
  workspaceFileActions,
  streamingState,
  sessionHasActivePrompt = false,
  holdQueuedPromptsLocally = false,
  sessionActions: unguardedSessionActions,
  store,
  editorRef,
  reportError,
  t,
}: UseQueuedPromptsArgs): UseQueuedPromptsResult {
  // 【補足】「最新の props を ref に毎描画で書き写す」パターン。useCallback で固定した関数の中から
  // 古いクロージャ（stale closure）に捕まらず、常に最新値を参照するために使う。
  const canQueryPendingPromptsRef = useRef(canQueryPendingPrompts);
  canQueryPendingPromptsRef.current = canQueryPendingPrompts;
  const dispatchPolicyRef = useRef(getPromptDispatchError);
  dispatchPolicyRef.current = getPromptDispatchError;
  // 【補足】submitPrompt / enqueueMidTurnMessage を、送信直前に dispatchPolicyRef（呼び出し側の
  // 送信可否ポリシー）を再確認するラッパーに差し替えたアクション群。拒否時は
  // PromptDispatchBlockedError で reject する。スプレッド構文 `...` で他のアクションはそのまま引き継ぐ。
  const sessionActions = useMemo<DaemonSessionActions>(
    () => ({
      ...unguardedSessionActions,
      submitPrompt: (text, options) => {
        const error = dispatchPolicyRef.current?.(text);
        if (error !== undefined) {
          return Promise.reject(new PromptDispatchBlockedError(error));
        }
        return unguardedSessionActions.submitPrompt(text, options);
      },
      enqueueMidTurnMessage: (text, options) => {
        const error = dispatchPolicyRef.current?.(text);
        if (error !== undefined) {
          return Promise.reject(new PromptDispatchBlockedError(error));
        }
        return unguardedSessionActions.enqueueMidTurnMessage(text, options);
      },
    }),
    [unguardedSessionActions],
  );
  const writeBlockedRef = useRef(writeBlocked);
  writeBlockedRef.current = writeBlocked;
  const sessionOwnerGuard = useDaemonSessionOwnerGuard();
  const [queuedPrompts, setQueuedPrompts] = useState<QueuedPrompt[]>([]);
  const queuedPromptsRef = useRef<QueuedPrompt[]>([]);
  // 【補足】所有者トークン。セッション ID・ワークスペース・ランタイム停止状態・セッション所有者ガードの
  // スナップショットのいずれかが変わったら新しいオブジェクトに差し替える。非同期処理は開始時の
  // トークンを保持し、完了時に isCurrentOwnerTokenRef で「まだ同じ所有者か」を参照の同一性で確認する。
  const ownerTokenRef = useRef({
    sessionId,
    workspaceCwd,
    runtimeStopped,
    snapshot: sessionOwnerGuard.capture(),
  });
  if (
    ownerTokenRef.current.runtimeStopped !== runtimeStopped ||
    ownerTokenRef.current.sessionId !== sessionId ||
    ownerTokenRef.current.workspaceCwd !== workspaceCwd ||
    !ownerTokenRef.current.snapshot.isCurrent()
  ) {
    ownerTokenRef.current = {
      sessionId,
      workspaceCwd,
      runtimeStopped,
      snapshot: sessionOwnerGuard.capture(),
    };
  }
  const ownerToken = ownerTokenRef.current;
  const isCurrentOwnerTokenRef = useRef(
    (token: typeof ownerToken) =>
      ownerTokenRef.current === token && token.snapshot.isCurrent(),
  );
  // 【補足】queuedPrompts（state）がどの所有者のものか。所有者が変わった直後の描画では、
  // 前のセッションの行を見せないよう visibleQueuedPrompts を空にする判定に使う。
  const queuedPromptsOwnerRef = useRef(ownerToken);
  /**
   * Prompts the serial release chain has stamped `submitting` but not yet
   * handed to `submitPendingPrompt`. Each link drops its own id as it fires,
   * and the owner-change effect empties the set after reading it, so at any
   * owner change it holds exactly the rows the chain never got to POST.
   *
   * 日本語
   * 直列の解放チェーンが `submitting` を付けたが、まだ `submitPendingPrompt` に渡していないプロンプト。
   * 各リンクは発火時に自分の ID を取り除き、所有者変更の副作用はこの集合を読んだ後に空にする。
   * そのため所有者変更の時点では、チェーンが POST できなかった行だけがちょうど入っている。
   */
  const unreleasedPromptIdsRef = useRef<Set<number>>(new Set());
  /**
   * The live serial release chain, if a drain is in flight. Published so that
   * `enqueuePrompt` can append to its tail: the chain exists to keep a prompt
   * carrying media from being overtaken, and a prompt typed inside that window
   * was typed AFTER the rows still waiting on it, so POSTing it immediately
   * would land it ahead of them.
   *
   * 日本語
   * 排出（drain）処理中であれば、現在動いている直列の解放チェーン。`enqueuePrompt` がその末尾に
   * 追加できるように公開している。チェーンの目的はメディア付きのプロンプトが追い越されないように
   * することであり、その間に入力されたプロンプトは、まだ待っている行より「後に」入力されたものなので、
   * すぐ POST すると先行する行より前に届いてしまう。
   */
  const releaseChainRef = useRef<{
    owner: typeof ownerToken;
    tail: Promise<void>;
  } | null>(null);
  // 【補足】以下はフック全体で共有する可変状態（ref）。主なもの:
  // - heldPromptsByOwnerRef: 所有者キー（queueOwnerKey）ごとに退避したローカル保持中のキュー。
  //   セッションを切り替えて戻ってきたときに復元する。
  // - stoppedHeldOwnersRef: ランタイム停止中に退避した所有者キー。
  // - nextQueuedPromptIdRef: ローカル行 ID の採番カウンタ。
  // - midTurnEnqueueAbortRef / submitAbortControllersRef: 送信中リクエストの中断用 AbortController。
  // - removingServerPromptIdsRef: 削除リクエスト送信中のサーバー側プロンプト ID。
  // - displayedServerPromptIdsRef: 既にトランスクリプトに表示（エコー）済みの ID。
  // - settledServerPromptIdsRef: 完了・取消などで決着済みの ID（以後キューに戻さない）。
  // - completionCallbacksRef / completedPromptIds*: 完了コールバックの登録と、先に完了した ID の記録。
  // - pendingMidTurnAdmissionsRef: 途中挿入として受理待ちのメッセージ。
  const heldPromptsByOwnerRef = useRef<Map<string, QueuedPrompt[]>>(new Map());
  const stoppedHeldOwnersRef = useRef(new Set<string>());
  const nextQueuedPromptIdRef = useRef(1);
  const latestSessionIdRef = useRef(sessionId);
  const latestWorkspaceCwdRef = useRef(workspaceCwd);
  const latestConnectedRef = useRef(connected);
  const midTurnEnqueueAbortRef = useRef<AbortController | null>(null);
  const explicitInsertGenerationsRef = useRef<Map<number, number>>(new Map());
  const submitAbortControllersRef = useRef<Map<number, AbortController>>(
    new Map(),
  );
  const removingServerPromptIdsRef = useRef<Set<string>>(new Set());
  const displayedServerPromptIdsRef = useRef<Set<string>>(new Set());
  const settledServerPromptIdsRef = useRef<Set<string>>(new Set());
  const completionCallbacksRef = useRef<Map<string, () => void>>(new Map());
  const completedPromptIdsRef = useRef<Set<string>>(new Set());
  const completedPromptIdOrderRef = useRef<string[]>([]);
  const pendingMidTurnAdmissionsRef = useRef<
    Map<string, { prompt: QueuedPrompt; workspaceCwd?: string }>
  >(new Map());
  const appendedBeforeResponsePromptIdsRef = useRef<Set<string>>(new Set());
  const removedBeforeResponsePromptIdsRef = useRef<Set<string>>(new Set());
  const latestRawStreamingStateRef = useRef(streamingState);
  const latestSessionActiveRef = useRef(
    streamingState !== 'idle' || sessionHasActivePrompt,
  );
  const holdQueuedPromptsLocallyRef = useRef(holdQueuedPromptsLocally);
  const hostHoldQueuedPromptsRef = useRef(holdQueuedPromptsLocally);
  hostHoldQueuedPromptsRef.current = holdQueuedPromptsLocally;
  // 【補足】保留プロンプト一覧の取得リクエストの通番。古い応答で新しい状態を上書きしない
  // （stale-response fence）ための単調増加カウンタ。
  const refreshRequestSeqRef = useRef(0);
  /**
   * The tracked in-flight pending-prompts GET, if any. A caller that finds its
   * own session's flight under a current owner token waits it out rather than
   * dispatching beside it, then takes exactly one fresh snapshot — or joins a
   * flight dispatched after its own `notBefore` anchor, which is what keeps
   * two re-awaiting submit bodies from invalidating each other forever. One
   * slot means a dispatch for another session, or one after an owner-token
   * invalidation, leaves the previous flight untracked while a second GET for
   * the same session runs beside it; the dispatch-sequence fence, not this
   * ref, is what stops that older flight from syncing a stale snapshot. `seq`
   * is the dispatch sequence: the wait path joins only a newer flight, and the
   * `finally` clears this ref only while it still holds that dispatch.
   *
   * 日本語
   * 追跡中の、処理中（in-flight）の保留プロンプト GET があればそれを保持する。自分のセッションの
   * リクエストが現在の所有者トークンのもとで処理中だと分かった呼び出し元は、並行して送るのではなく
   * それが終わるのを待ち、その後ちょうど 1 回だけ新しいスナップショットを取る。あるいは自分の
   * `notBefore` 基準点より後に送られたリクエストに相乗りする。これにより、待ち直しを行う 2 つの
   * 送信処理本体が互いを永遠に無効化し合うことを防ぐ。枠は 1 つなので、別セッション向けの送信や
   * 所有者トークン無効化後の送信では、以前のリクエストは追跡されないまま同じセッションへの 2 本目の
   * GET が並行して走る。その古いリクエストが古いスナップショットで同期してしまうのを止めるのは、
   * この ref ではなく送信通番による柵（fence）である。`seq` は送信通番で、待機経路はより新しい
   * リクエストにのみ相乗りし、`finally` はこの ref がまだその送信を保持しているときだけクリアする。
   */
  const inflightRefreshRef = useRef<{
    sessionId: string;
    ownerToken: typeof ownerToken;
    seq: number;
    promise: Promise<RefreshPendingPromptsResult>;
  } | null>(null);
  /** Stale-response fence for `getMidTurnMessages` reconciliation calls. （`getMidTurnMessages` による照合呼び出しで古い応答を無視するための柵） */
  const midTurnReconcileSeqRef = useRef(0);
  const restoredPromptIdsRef = useRef<Set<number>>(new Set());
  // 【補足】開始イベント（prompt started）を受け取ったが、まだ対応するローカル行を確定できていない
  // プロンプト ID ごとの情報。rowIdFrontier はその時点の行 ID 採番値で、それ以降に作られた行を候補から外す。
  const pendingStartedByPromptIdRef = useRef<
    Map<
      string,
      {
        text: string;
        rowIdFrontier: number;
        /**
         * The one local row that could own this event, when exactly one
         * could and nothing was echoed. A submit body whose admission fails
         * after the daemon started the prompt is the only holder of that
         * row's payload; this is what lets it hand the payload to the right
         * park rather than guess between two that render alike.
         *
         * 日本語
         * 候補になりうるローカル行がちょうど 1 つだけで、何もエコーされていないときの、その行。
         * デーモンがプロンプトを開始した後に受理処理が失敗した送信処理本体は、その行のペイロードを
         * 持つ唯一の存在である。これがあることで、同じように描画される 2 つの行のどちらかを推測せず、
         * 正しい退避先へペイロードを渡せる。
         */
        soleCandidateRowId?: number;
      }
    >
  >(new Map());
  /**
   * Unbound `submitting` rows the confirming sync spliced out because an
   * already-displayed server prompt matched their rendered text. A submit
   * body that finds its row gone after the confirmation refresh reads this
   * to tell "the sync claimed the row" apart from "the user cleared it" —
   * only the latter licenses a DELETE.
   *
   * 日本語
   * 既に表示済みのサーバー側プロンプトが描画テキストで一致したため、確認用の同期処理が取り除いた
   * 未紐づけの `submitting` 行。確認用リフレッシュの後で自分の行が消えていることに気づいた送信処理本体は、
   * これを読んで「同期処理が行を引き取った」のか「ユーザーが消した」のかを区別する。
   * DELETE を送ってよいのは後者の場合だけである。
   */
  const syncClaimedSubmittingRowIdsRef = useRef<Set<number>>(new Set());
  /**
   * Payloads a started event cannot reproduce — attachments, or the
   * reference chips its rendered text drops — keyed by the id the daemon
   * returned. Written by a resubmission's confirmation head, by both claim
   * arms whose row the sync spliced, by the ordinary discard arm before it
   * issues a removal, and by the duplicate-drop arm whose row a materialized
   * copy replaced — so when no payload-complete local row remains, the echo
   * comes from here instead of the event's rendering.
   *
   * 日本語
   * 開始イベントでは再現できないペイロード（添付、または描画テキストでは落ちる参照チップ）を、
   * デーモンが返した ID をキーにして保持する。書き込むのは、再送信の確認処理の冒頭、同期処理が行を
   * 取り除いた両方の引き取り分岐、削除要求を出す前の通常の破棄分岐、そして実体化されたコピーに
   * 行が置き換えられた重複除去分岐。こうしておくことで、ペイロードが完全なローカル行が残っていない場合でも、
   * イベントの描画ではなくここからエコーを作れる。
   */
  const pendingEchoByPromptIdRef = useRef<Map<string, QueuedPrompt>>(new Map());
  /**
   * Prompts the user cleared while nothing on hand said what the daemon was
   * doing with them — no snapshot had arrived, or the one that had no longer
   * listed the prompt. Removing needs positive evidence that the prompt is
   * still queued, so the clear is applied by the next snapshot that carries it
   * instead of being dropped on the floor.
   *
   * 日本語
   * デーモンがそれをどう扱っているかを示す情報が手元に無い状態で、ユーザーが消去したプロンプト
   * （スナップショットがまだ届いていない、または届いたスナップショットにそのプロンプトが無かった）。
   * 削除にはプロンプトがまだキューにあるという積極的な証拠が必要なので、消去要求は捨てずに、
   * そのプロンプトを含む次のスナップショットが来たときに適用する。
   */
  const clearedUnconfirmedPromptIdsRef = useRef<Map<string, number>>(new Map());
  /**
   * Started events that arrived while the prompt's removal was in flight.
   * The event cannot be honoured yet: a removal that succeeds means the
   * daemon either never dispatched the prompt or aborted the turn the user
   * asked to cancel. The removal can still come back not-removed (the id
   * absent, or already removed by another client while the doomed prompt
   * runs on to settle), so every removal failure arm — submit-body,
   * discard, deferred-clear and both user-action paths — replays from here
   * instead of dropping the message from the transcript.
   *
   * 日本語
   * プロンプトの削除リクエストが処理中の間に届いた開始イベント。このイベントはまだ反映できない:
   * 削除が成功したなら、デーモンはそのプロンプトをそもそも送り出していないか、ユーザーが取消を
   * 求めたターンを中断したかのどちらかだからである。一方で削除が「削除されなかった」として返ってくる
   * こともある（ID が存在しない、または消される予定のプロンプトが実行を続ける間に別クライアントが
   * 既に削除した）。そのため削除失敗のすべての分岐（送信処理本体、破棄、遅延消去、2 つのユーザー操作経路）は、
   * メッセージをトランスクリプトから落とすのではなく、ここから再生する。
   */
  const startedDuringRemovalRef = useRef<Map<string, string>>(new Map());
  /**
   * Prompts whose submit body returned with the row still unbound because no
   * confirmation snapshot ever landed, mapped to that row's id. From that
   * return on, no in-flight admission will echo the message, so the
   * settle-time last-chance echo must not defer to a row that merely renders
   * the same text; the id also lets the settle drop a still-unbound row.
   * It is also that row's remaining identity: a row carrying images or files
   * renders as a placeholder no content comparison can own, so a later
   * snapshot listing this id rebinds this exact row instead of leaving it a
   * phantom. The association is therefore dropped only once it is spent — by
   * that rebind, by the settle, or by an owner or session change — and never
   * by a size bound, which could delete the only holder of the id while the
   * row it names is still alive.
   *
   * 日本語
   * 確認用スナップショットが一度も届かなかったため、行が未紐づけのまま送信処理本体が返ってきた
   * プロンプトと、その行の ID の対応。その時点以降、処理中の受理処理がそのメッセージをエコーすることは
   * ないので、決着時の「最後の機会」のエコーは、単に同じテキストを描画するだけの行に譲ってはならない。
   * この ID により、決着時にまだ未紐づけの行を取り除くこともできる。
   * これはその行に残された唯一の同一性でもある: 画像やファイルを持つ行はプレースホルダーとして描画され、
   * 内容比較で所有を判定できないため、後でこの ID を含むスナップショットが来たら、幽霊行（phantom）として
   * 残さずこの行そのものに再び紐づける。したがってこの対応は使い切ったとき（その再紐づけ、決着、
   * 所有者またはセッションの変更）にだけ削除し、サイズ上限では決して削除しない。上限で削除すると、
   * それが指す行がまだ生きているのに ID の唯一の保持者を消してしまいかねないからである。
   */
  const returnedUnboundPromptIdsRef = useRef<Map<string, number>>(new Map());

  // 【補足】完了済みのプロンプト ID を記録する（Set で存在判定、配列で挿入順を管理する簡易 LRU）。
  // 上限 MAX_COMPLETED_PROMPT_IDS を超えたら古いものから削除する。
  // useCallback(fn, []) は依存が無いので、関数の参照が描画をまたいで不変になる。
  const rememberCompletedPromptId = useCallback((promptId: string) => {
    if (completedPromptIdsRef.current.has(promptId)) return;
    completedPromptIdsRef.current.add(promptId);
    completedPromptIdOrderRef.current.push(promptId);
    while (
      completedPromptIdOrderRef.current.length > MAX_COMPLETED_PROMPT_IDS
    ) {
      const expiredPromptId = completedPromptIdOrderRef.current.shift();
      if (expiredPromptId)
        completedPromptIdsRef.current.delete(expiredPromptId);
    }
  }, []);

  // 【補足】デーモン側 ID（serverPromptId または midTurnMessageId）が一致する行をキューから除く。
  // 編集中・削除中の行はユーザー操作が進行中なので残す。変化が無ければ setState しない。
  const removeDaemonOwnedPrompt = useCallback((promptId: string) => {
    const next = queuedPromptsRef.current.filter(
      (prompt) =>
        prompt.isEditing ||
        prompt.isRemoving ||
        (prompt.serverPromptId !== promptId &&
          prompt.midTurnMessageId !== promptId),
    );
    if (next.length === queuedPromptsRef.current.length) return;
    queuedPromptsRef.current = next;
    setQueuedPrompts(next);
  }, []);

  latestSessionIdRef.current = sessionId;
  latestWorkspaceCwdRef.current = workspaceCwd;
  latestConnectedRef.current = connected;
  // 【補足】sessionActive: ストリーミング中、またはデーモン側で実行中のプロンプトがある状態。
  // holdForLocalQueue: キューをローカルに保持すべきか。Goal による保持指定があるか、
  // デーモンのネイティブキューが使えず（canQueryPendingPrompts=false）セッションが実行中の場合。
  const sessionActive = streamingState !== 'idle' || sessionHasActivePrompt;
  const holdForLocalQueue =
    holdQueuedPromptsLocally || (!canQueryPendingPrompts && sessionActive);
  holdQueuedPromptsLocallyRef.current = holdForLocalQueue;
  // 【補足】実行状態が切り替わったら途中挿入照合の通番を進め、切り替え前に発行した照合結果を無効にする。
  // useLayoutEffect は描画の確定直後・ブラウザ描画前に同期実行されるため、通常の useEffect より早く反映される。
  useLayoutEffect(() => {
    midTurnReconcileSeqRef.current += 1;
  }, [sessionActive]);
  latestRawStreamingStateRef.current = streamingState;
  latestSessionActiveRef.current = sessionActive;

  // 【補足】所有者が切り替わった直後は state に前セッションの行が残っている可能性があるため、
  // 所有者が一致するときだけ表示する。
  const visibleQueuedPrompts =
    queuedPromptsOwnerRef.current === ownerToken ? queuedPrompts : [];
  const queuedTexts = visibleQueuedPrompts.map((prompt) => prompt.text);

  useEffect(() => {
    queuedPromptsRef.current = queuedPrompts;
  }, [queuedPrompts]);

  // 【補足】プロンプト完了時のコールバック（onComplete）を登録する。既に完了済みとして記録されていれば
  // 即座に呼び、まだなら completionCallbacksRef に登録して終端イベントの到着時に呼ぶ。
  const settleCompletionCallback = useCallback(
    (promptId: string, onComplete: () => void) => {
      if (completedPromptIdsRef.current.delete(promptId)) {
        completedPromptIdOrderRef.current =
          completedPromptIdOrderRef.current.filter((id) => id !== promptId);
        onComplete();
        return;
      }
      // A settle whose terminal event fired a registered callback is
      // deliberately not remembered as completed: a registration arriving
      // after that settle could only ever fire again on a duplicate
      // terminal event.
      // 登録済みのコールバックを終端イベントが発火させた決着は、意図的に「完了済み」として記憶しない。
      // その決着より後に届いた登録が再び発火するのは、重複した終端イベントのときだけになるからである。
      if (settledServerPromptIdsRef.current.has(promptId)) return;
      completionCallbacksRef.current.set(promptId, onComplete);
    },
    [],
  );

  // 【補足】デーモンの保留プロンプト一覧（serverQueued）をローカルのキュー行と照合する中核処理。
  // 処理の流れ:
  // 1. サーバー側 ID を持つが一覧に無くなった行（実行開始・削除済み）を除外する。ただし編集中/削除中の行や、
  //    この取得より後に紐づけた行（boundAtSeq）は残す。
  // 2. サーバー側の各プロンプトについて、既に紐づいた行・送信処理本体が返した未紐づけ行・
  //    本文などで一致する送信中の行を探し、見つかれば紐づけ、見つからなければ他クライアントの
  //    プロンプトとして新しい行を実体化（materialize）する。
  // 3. 結果が変わっていれば state を更新する。
  const syncServerQueuedPrompts = useCallback(
    (
      serverQueued: DaemonPendingPromptSummary[],
      targetSessionId: string,
      clientId: string | undefined,
    ) => {
      const next = queuedPromptsRef.current.filter((p) => {
        if (
          (p.isEditing || p.isRemoving) &&
          (!p.serverPromptId ||
            removingServerPromptIdsRef.current.has(p.serverPromptId))
        ) {
          return true;
        }
        const promptId = p.serverPromptId ?? p.midTurnMessageId;
        if (promptId && settledServerPromptIdsRef.current.has(promptId)) {
          return false;
        }
        if (!p.serverPromptId) return true;
        // A flight dispatched before a submit body bound this row may have
        // been served before the daemon admitted the prompt — the client's
        // dispatch order is not the daemon's processing order — so the
        // snapshot's silence proves nothing: keep a row whose bind is not
        // older than the dispatch that produced this snapshot. Reading the
        // counter live is safe here and equals the pass's own dispatch
        // sequence: nothing awaits between that sequence's fence and this
        // filter, so no dispatch can land in between.
        // 送信処理本体がこの行を紐づける前に送り出された取得リクエストは、デーモンがプロンプトを受理する前に
        // 処理された可能性がある（クライアントの送信順はデーモンの処理順ではない）。そのため
        // スナップショットに無いことは何の証明にもならない: 紐づけ時点がこのスナップショットを生んだ送信より
        // 古くない行は残す。ここでカウンタを直接読むのは安全で、その値はこの処理自体の送信通番と等しい:
        // その通番の柵からこのフィルタまでの間に await が無く、別の送信が割り込む余地が無いからである。
        if ((p.boundAtSeq ?? 0) >= refreshRequestSeqRef.current) return true;
        return serverQueued.some(
          (server) => server.promptId === p.serverPromptId,
        );
      });
      // A row whose submit body already returned this id is the prompt the id
      // names, whatever that row renders as: an attachment row renders as a
      // placeholder no content comparison can own. The daemon-issued id is the
      // stronger identity, so a still-unbound row it points at is bound here
      // rather than left a phantom.
      // 送信処理本体が既にこの ID を返した行は、その行がどう描画されていようと、この ID が指すプロンプトである:
      // 添付付きの行はプレースホルダーとして描画され、内容比較では所有を判定できない。デーモンが発行した ID の方が
      // 強い同一性なので、それが指す未紐づけの行は幽霊行として残さず、ここで紐づける。
      const returnedUnboundRowId = (serverPromptId: string) => {
        const rowId = returnedUnboundPromptIdsRef.current.get(serverPromptId);
        if (rowId === undefined) return undefined;
        const row = next.find((item) => item.id === rowId);
        if (
          !row ||
          row.serverState !== 'submitting' ||
          row.serverPromptId ||
          row.midTurnMessageId
        ) {
          return undefined;
        }
        return rowId;
      };
      // Entries that can still rebind are visited first: until their row
      // binds it counts as an in-flight attachment submission, and that count
      // suppresses every other possibly-ours prompt in the same snapshot from
      // materializing.
      // 再紐づけの可能性がある項目を先に処理する: その行が紐づくまでは、それは処理中の添付付き送信として
      // 数えられ、その件数によって同じスナップショット内の「自分のものかもしれない」他のプロンプトが
      // 実体化されるのを抑止するからである。
      const reboundable: DaemonPendingPromptSummary[] = [];
      const rest: DaemonPendingPromptSummary[] = [];
      for (const serverPrompt of serverQueued) {
        if (returnedUnboundRowId(serverPrompt.promptId) === undefined) {
          rest.push(serverPrompt);
        } else {
          reboundable.push(serverPrompt);
        }
      }
      for (const serverPrompt of [...reboundable, ...rest]) {
        if (
          removingServerPromptIdsRef.current.has(serverPrompt.promptId) ||
          settledServerPromptIdsRef.current.has(serverPrompt.promptId)
        ) {
          continue;
        }
        const returnedRowId = returnedUnboundRowId(serverPrompt.promptId);
        const boundIndex = next.findIndex(
          (p) =>
            p.serverPromptId === serverPrompt.promptId ||
            p.midTurnMessageId === serverPrompt.promptId,
        );
        const returnedIndex =
          returnedRowId === undefined
            ? -1
            : next.findIndex((p) => p.id === returnedRowId);
        // A row already bound to the id keeps it: the recovered row is a
        // different message whose body is still in flight.
        // 既にこの ID に紐づいた行がそれを保持し続ける: 復元された行は、本体がまだ処理中の別メッセージである。
        const existingIndex = boundIndex !== -1 ? boundIndex : returnedIndex;
        const hasDisplayedPrompt = displayedServerPromptIdsRef.current.has(
          serverPrompt.promptId,
        );
        // Extract attachment summaries from the server prompt's content field.
        // サーバー側プロンプトの content フィールドから添付の概要を取り出す。
        const serverImages = contentToImages(serverPrompt.content);
        const serverFiles = contentToFiles(serverPrompt.content);
        // A partially hydrated payload (a loss placeholder or a raw,
        // unhydrated reference) must not upgrade a row: editing it would
        // silently discard the attachments the daemon still holds. Only
        // fully hydrated content restores images and clears summary-only.
        // 部分的にしか取得できていないペイロード（消失プレースホルダー、または未取得の生参照）で行を
        // 格上げしてはならない: 編集するとデーモンがまだ保持している添付を黙って捨ててしまう。
        // 完全に取得済みの content だけが画像を復元し、summary-only を解除できる。
        const contentFullyHydrated =
          !contentHasDegradedMedia(serverPrompt.content) &&
          !contentHasUnhydratedMedia(serverPrompt.content);
        if (existingIndex !== -1) {
          if (
            next[existingIndex]!.isEditing ||
            next[existingIndex]!.isRemoving
          ) {
            continue;
          }
          if (hasDisplayedPrompt) {
            next.splice(existingIndex, 1);
            continue;
          }
          if (existingIndex === returnedIndex) {
            // Spent: the row now carries the id itself, so neither the
            // settle's still-unbound drop nor a later pass can claim it.
            // 使用済み: 行自身が ID を持つようになったので、決着時の未紐づけ行除去も、後続の処理も
            // これを引き取れない。
            returnedUnboundPromptIdsRef.current.delete(serverPrompt.promptId);
          }
          next[existingIndex] = {
            ...next[existingIndex]!,
            ...(next[existingIndex]!.payloadCompleteness === 'summary-only'
              ? { text: serverPrompt.text, submittedPrompt: undefined }
              : {}),
            // Restore images from server content if local row doesn't have
            // them; clearing summary-only makes the restored row editable.
            // ローカル行に画像が無ければサーバーの content から復元する。summary-only を解除すると、
            // 復元された行が編集可能になる。
            ...(serverImages && !next[existingIndex]!.images
              ? { images: serverImages }
              : {}),
            ...(serverImages && contentFullyHydrated && !serverFiles
              ? { payloadCompleteness: undefined }
              : {}),
            ...(serverFiles && !next[existingIndex]!.files
              ? { files: serverFiles, payloadCompleteness: 'summary-only' }
              : {}),
            midTurnState: undefined,
            midTurnMessageId: undefined,
            midTurnFailedAction: undefined,
            serverPromptId: serverPrompt.promptId,
            serverState: serverPrompt.state,
          };
          continue;
        }
        const couldBeOurs =
          serverPrompt.originatorClientId === undefined ||
          serverPrompt.originatorClientId === clientId;
        // A row the drain has stamped `submitting` but not yet handed to a
        // body has never been POSTed, so it cannot be the prompt this
        // snapshot lists. Matching it here would either splice it — which
        // `releaseChainedPrompt` reads as a user cancellation, bailing
        // without POSTing, reporting or restoring anything — or bind it to an
        // id it cannot own, which every later drop-by-id then treats as that
        // prompt's row. Out of the count, no arm below can consume a row that
        // has not been sent.
        // 排出処理が `submitting` を付けたがまだ送信処理本体に渡していない行は一度も POST されていないので、
        // このスナップショットに載っているプロンプトではありえない。ここで一致させると、行を取り除く
        // （`releaseChainedPrompt` はそれをユーザーの取消と解釈し、POST・報告・復元のいずれも行わずに抜ける）か、
        // 所有できない ID に紐づける（以後の ID による除去はすべてその行をそのプロンプトの行として扱う）
        // ことになる。件数から外しておけば、以下のどの分岐も未送信の行を消費できない。
        const submittingMatches = next.filter(
          (p) =>
            !unreleasedPromptIdsRef.current.has(p.id) &&
            matchesUnboundSubmittingRow(p, serverPrompt, clientId),
        );
        if (submittingMatches.length === 1) {
          const submittingRow = submittingMatches[0]!;
          // An attachment row claims through a placeholder rendering, so the
          // match must be unique on the server side too: with two prompts it
          // could own, it claims neither and waits for its body to bind by
          // id.
          // 添付付きの行はプレースホルダー表示を通じて引き取るので、サーバー側でも一致が一意でなければならない:
          // 所有しうるプロンプトが 2 つあればどちらも引き取らず、送信処理本体が ID で紐づけるのを待つ。
          const rowHasAttachments =
            (submittingRow.images?.length ?? 0) > 0 ||
            (submittingRow.files?.length ?? 0) > 0;
          const serverSideUnique =
            !rowHasAttachments ||
            serverQueued.filter((candidate) =>
              matchesUnboundSubmittingRow(submittingRow, candidate, clientId),
            ).length === 1;
          if (serverSideUnique) {
            const submittingIndex = next.indexOf(submittingRow);
            // A payload-bearing row matched to a prompt already displayed is
            // left unbound: claiming or content-binding it would
            // misattribute a deliberate re-send of identical bytes — and the
            // payload (attachments, or the reference chips the rendered text
            // drops) would be unrecoverable. Its own body binds it to the id
            // the daemon returned for it.
            // 既に表示済みのプロンプトに一致した、ペイロードを持つ行は未紐づけのままにする: 引き取ったり内容で
            // 紐づけたりすると、同一バイト列を意図的に再送したものを誤って帰属させてしまい、ペイロード
            // （添付、または描画テキストでは落ちる参照チップ）は復元不能になる。その行自身の送信処理本体が、
            // デーモンが返した ID で紐づける。
            if (
              hasDisplayedPrompt &&
              (rowHasAttachments ||
                (submittingRow.inputAnnotations?.length ?? 0) > 0)
            )
              continue;
            if (hasDisplayedPrompt) {
              // Remember the claim: a submit body that later finds this row
              // gone must not read the splice as a user cancellation. Both
              // the resubmission branch and the ordinary tail read it.
              // 引き取ったことを記録する: 後でこの行が消えていることに気づいた送信処理本体が、取り除かれたことを
              // ユーザーの取消と読み違えてはならない。再送信の分岐と通常の末尾処理の両方がこれを読む。
              // 【補足】Set は挿入順を保つので、values().next() で最も古い要素を取り出して上限 200 件に保っている。
              syncClaimedSubmittingRowIdsRef.current.add(submittingRow.id);
              while (syncClaimedSubmittingRowIdsRef.current.size > 200) {
                const oldestClaim = syncClaimedSubmittingRowIdsRef.current
                  .values()
                  .next().value;
                if (typeof oldestClaim !== 'number') break;
                syncClaimedSubmittingRowIdsRef.current.delete(oldestClaim);
              }
              next.splice(submittingIndex, 1);
              continue;
            }
            next[submittingIndex] = {
              ...submittingRow,
              serverPromptId: serverPrompt.promptId,
              serverState: serverPrompt.state,
            };
            continue;
          }
        }
        if (serverPrompt.state === 'running' || hasDisplayedPrompt) {
          continue;
        }
        const hasUnboundAttachmentSubmission = next.some(
          (prompt) =>
            !prompt.serverPromptId &&
            prompt.serverState === 'submitting' &&
            ((prompt.images?.length ?? 0) > 0 ||
              (prompt.files?.length ?? 0) > 0),
        );
        // The suppression guards against duplicating an in-flight attachment
        // submission of THIS client; a prompt the originator already proved
        // foreign cannot be its duplicate and must materialize.
        // この抑止は「このクライアント」の処理中の添付付き送信の重複を防ぐためのもの。送信元が他クライアント
        // だと既に判明しているプロンプトはその重複ではありえないので、実体化しなければならない。
        if (couldBeOurs && hasUnboundAttachmentSubmission) continue;
        next.push({
          id: nextQueuedPromptIdRef.current++,
          sessionId: targetSessionId,
          text: serverPrompt.text,
          ...(serverImages ? { images: serverImages } : {}),
          ...(serverFiles ? { files: serverFiles } : {}),
          serverPromptId: serverPrompt.promptId,
          serverState: serverPrompt.state,
          // A row rebuilt with fully hydrated images is payload-complete;
          // pinning it to summary-only would disable editing until the user
          // deletes (and loses) the attachments. A partially hydrated
          // payload stays summary-only so editing cannot silently discard
          // the attachments the daemon still holds — a later fully hydrated
          // refresh upgrades the row.
          // 完全に取得済みの画像で再構築した行はペイロードが完全である。summary-only に固定すると、
          // ユーザーが添付を削除する（失う）まで編集できなくなってしまう。部分的にしか取得できていない
          // ペイロードは summary-only のままにして、デーモンがまだ保持している添付を編集で黙って捨てないようにする。
          // 後で完全に取得済みのリフレッシュが来れば行は格上げされる。
          payloadCompleteness:
            serverImages && contentFullyHydrated && !serverFiles
              ? undefined
              : 'summary-only',
        });
      }
      if (areQueuedPromptsEqual(queuedPromptsRef.current, next)) return;
      queuedPromptsRef.current = next;
      setQueuedPrompts(next);
    },
    [],
  );

  // 【補足】キュー行の内容を、ユーザーメッセージとしてトランスクリプトストアへ追加（エコー）する。
  // 既に表示済みの ID、summary-only（内容が不完全）、本文も添付も無い行はエコーしない。
  // 追加した ID は displayedServerPromptIdsRef に記録し、重複表示を防ぐ。
  const appendLocalQueuedPrompt = useCallback(
    (prompt: QueuedPrompt, promptId: string) => {
      // A row rebuilt from a snapshot carries the daemon's rendering of an
      // attachment-only message as its text. That placeholder is not user
      // content, so it never becomes a caption: the attachments it stands for
      // speak for it, and with none of them left there is nothing to echo.
      // Only a row that actually carries an image can have got that text from
      // the daemon, which renders an image-only message this way and nothing
      // else — for any other row it is what the user typed.
      // スナップショットから再構築した行は、添付だけのメッセージに対するデーモンの描画結果を本文として持つ。
      // そのプレースホルダーはユーザーの入力内容ではないので、キャプションにはしない: それが表す添付が
      // 内容を物語るし、添付が 1 つも残っていなければエコーするものは何も無い。デーモンは画像だけの
      // メッセージをこの形で描画し、それ以外には使わないので、この本文をデーモンから得た可能性があるのは
      // 実際に画像を持つ行だけである。それ以外の行にとっては、それはユーザーが入力した内容そのものである。
      const caption =
        (prompt.images?.length ?? 0) > 0 &&
        prompt.text === IMAGE_ONLY_PROMPT_TEXT
          ? ''
          : prompt.text;
      if (
        displayedServerPromptIdsRef.current.has(promptId) ||
        prompt.payloadCompleteness === 'summary-only' ||
        (!caption &&
          (prompt.images?.length ?? 0) === 0 &&
          (prompt.files?.length ?? 0) === 0)
      ) {
        return;
      }
      displayedServerPromptIdsRef.current.add(promptId);
      pendingEchoByPromptIdRef.current.delete(promptId);
      store.appendLocalUserMessage(
        caption,
        toStoreImages(prompt.images),
        {
          promptId,
          ...(prompt.inputAnnotations?.length
            ? { inputAnnotations: prompt.inputAnnotations }
            : {}),
        },
        toStoreFiles(prompt.files),
      );
    },
    [store],
  );

  // The removal failed, so a started event parked on the removing-set guard
  // was real after all: echo what it carried. The stash holds the payload for
  // attachments the event cannot reproduce, and so does a payload-complete row
  // still bound to the id — the removal arms that run while the row is still
  // queued have no stash to read. A text-only message is reproduced faithfully
  // by the event's own text; a rendering that is only the daemon's attachment
  // placeholder carries no message to show, and nothing guarantees any removal
  // arm held the payload behind it.
  // 削除が失敗したので、削除中集合のガードで保留されていた開始イベントは結局本物だった: その内容を
  // エコーする。イベントが再現できない添付のペイロードは退避領域（stash）が保持しており、ID にまだ
  // 紐づいたペイロード完全な行も同様である（行がまだキューにある間に走る削除分岐には読める退避領域が無い）。
  // テキストだけのメッセージはイベント自身の本文で忠実に再現できる。一方、デーモンの添付プレースホルダー
  // でしかない描画には表示すべきメッセージが無く、その背後のペイロードをどの削除分岐が保持していたかの保証も無い。
  const replayStartedDuringRemoval = useCallback(
    (promptId: string) => {
      const startedText = startedDuringRemovalRef.current.get(promptId);
      if (startedText === undefined) return;
      startedDuringRemovalRef.current.delete(promptId);
      if (displayedServerPromptIdsRef.current.has(promptId)) return;
      const full =
        pendingEchoByPromptIdRef.current.get(promptId) ??
        queuedPromptsRef.current.find(
          (item) =>
            item.serverPromptId === promptId &&
            item.payloadCompleteness !== 'summary-only' &&
            eventCannotReproducePayload(item),
        );
      if (full) {
        appendLocalQueuedPrompt(full, promptId);
      } else if (startedText && startedText !== IMAGE_ONLY_PROMPT_TEXT) {
        displayedServerPromptIdsRef.current.add(promptId);
        store.appendLocalUserMessage(startedText, undefined, { promptId });
      }
    },
    [appendLocalQueuedPrompt, store],
  );

  // 【補足】サーバー側のプロンプトが決着（完了・取消・失敗）したときに呼ばれ、キュー行を消す。
  // あわせて、保留していた開始イベントの「最後の機会」のエコー、各種追跡用 Set/Map の掃除、
  // 決着済み ID の記録（上限付き）を行う。プロンプト終了イベントの購読処理などから呼ばれる。
  const hideSettledServerPrompt = useCallback(
    (promptId: string) => {
      // A start whose raw-text echo was suppressed (an unrelated unbound
      // submission was in flight) outlives its submit body's own consume;
      // settling is the last chance to show the message at all. Only an
      // unechoed park is consumed: an echoed one is dropped together with
      // the displayed marker below, because the settled set then carries
      // the same "already started" fact for every reader that dedupes
      // against the park; a second terminal event for the same prompt must
      // not re-append it, and a matching unbound submission means this
      // prompt's own admission is still in flight — its body will echo the
      // full payload when it lands, unless that body already returned
      // without binding.
      // 本文そのままのエコーが抑止された開始（無関係な未紐づけ送信が処理中だった）は、自身の送信処理本体による
      // 消費より長く残る。決着は、そのメッセージを表示する最後の機会である。消費するのはエコーしていない保留
      // だけ: エコー済みの保留は下の表示済みマーカーと一緒に削除する。決着済み集合が、保留と照合して重複を除く
      // すべての読み手に対して同じ「開始済み」という事実を担うからである。同じプロンプトの 2 回目の終端
      // イベントで再追加してはならない。また、一致する未紐づけの送信があるなら、このプロンプト自身の受理処理が
      // まだ処理中ということであり、その送信処理本体が完了時に完全なペイロードをエコーする（その本体が
      // 紐づけずに既に返っていた場合を除く）。
      const parked = pendingStartedByPromptIdRef.current.get(promptId);
      const parkedText = parked?.text;
      // A row already bound to this id proves the park is not the in-flight
      // own-admission case below, even when a foreign unbound submission
      // happens to render the same text. A matching row younger than the park
      // is a different message, not this prompt's own admission in flight.
      // この ID に既に紐づいた行があれば、たとえ他クライアントの未紐づけ送信がたまたま同じ本文を描画していても、
      // この保留は下の「自身の受理処理が処理中」のケースではないと証明できる。保留より新しい一致行は
      // 別のメッセージであり、このプロンプト自身の処理中の受理ではない。
      const boundRowExists = queuedPromptsRef.current.some(
        (item) => item.serverPromptId === promptId,
      );
      const pendingOwnSubmission =
        parked !== undefined &&
        !returnedUnboundPromptIdsRef.current.has(promptId) &&
        queuedPromptsRef.current.some(
          (item) =>
            !item.serverPromptId &&
            // A row the drain has stamped but not handed to a body has never
            // been POSTed, so it cannot be this prompt's own admission still
            // in flight: deferring the last-chance echo to it strands the
            // message, which is what the two event-side matchers and the
            // sync's own match count already exclude those rows to avoid.
            // 排出処理が印を付けたが送信処理本体に渡していない行は一度も POST されていないので、このプロンプト
            // 自身の処理中の受理ではありえない: そこへ最後の機会のエコーを譲るとメッセージが宙に浮く。
            // 2 つのイベント側の照合処理と同期処理の一致件数も、それを避けるためにこれらの行を除外している。
            !unreleasedPromptIdsRef.current.has(item.id) &&
            item.serverState === 'submitting' &&
            item.id < parked.rowIdFrontier &&
            pendingPromptTextsMatch(item.text, parked.text),
        );
      // The parked text is the daemon's rendering: for a payload the event
      // cannot reproduce, echo the stashed or row-held full payload instead
      // of the placeholder.
      // 保留された本文はデーモンによる描画結果である: イベントで再現できないペイロードについては、
      // プレースホルダーではなく、退避領域または行が保持する完全なペイロードをエコーする。
      const full =
        parkedText !== undefined
          ? (pendingEchoByPromptIdRef.current.get(promptId) ??
            queuedPromptsRef.current.find(
              (item) =>
                item.serverPromptId === promptId &&
                item.payloadCompleteness !== 'summary-only',
            ))
          : undefined;
      if (
        parkedText !== undefined &&
        // A rendering with no payload source carries no message to show:
        // leave the park rather than echo a blank bubble, or the daemon's
        // placeholder for an attachment this client no longer holds. A
        // surviving park is not dead — a submit body still in flight reads
        // it and echoes from the payload that body holds — but both
        // consumers refuse the placeholder itself, since no removal arm is
        // guaranteed to have stashed the payload behind it.
        // ペイロードの情報源が無い描画には表示すべきメッセージが無い: 空の吹き出しや、このクライアントが
        // もう保持していない添付のデーモン側プレースホルダーをエコーするより、保留をそのまま残す。
        // 残った保留は無駄ではない: まだ処理中の送信処理本体がそれを読み、自分が持つペイロードからエコーする。
        // ただし両方の消費者ともプレースホルダーそのものは拒否する。どの削除分岐もその背後のペイロードを
        // 退避した保証が無いからである。
        (full !== undefined ||
          (parkedText !== '' && parkedText !== IMAGE_ONLY_PROMPT_TEXT)) &&
        !settledServerPromptIdsRef.current.has(promptId) &&
        !displayedServerPromptIdsRef.current.has(promptId) &&
        (boundRowExists || !pendingOwnSubmission)
      ) {
        pendingStartedByPromptIdRef.current.delete(promptId);
        // The settle clears the displayed marker below; this marker is what
        // the prompt's own submit body re-reads to know the echo happened,
        // so a still-pending body must not echo it again. A body that
        // already returned unbound has no remaining read of it — skip the
        // write rather than leave an entry nothing will ever prune.
        // 決着処理は下で表示済みマーカーを消す。このマーカーは、プロンプト自身の送信処理本体がエコー済みかを
        // 知るために読み直すものなので、まだ保留中の本体が再度エコーしてはならない。既に未紐づけで返った本体は
        // もうこれを読まないので、誰も掃除しない項目を残すよりも書き込みを省く。
        if (!returnedUnboundPromptIdsRef.current.has(promptId)) {
          appendedBeforeResponsePromptIdsRef.current.add(promptId);
        }
        if (full) {
          appendLocalQueuedPrompt(full, promptId);
        } else {
          store.appendLocalUserMessage(parkedText, undefined, { promptId });
        }
      }
      // A marker this settle found already set means either the message
      // reached the transcript or the start was another client's and was
      // never ours to echo. Either way the park beside it is a bare "already
      // started" record: drop it with the marker, or a submit body still in
      // flight reads that park as an echo it owes and appends the message a
      // second time. For the same reason the echo has to leave a record that
      // outlives this marker: an echo sourced from a bound row writes neither
      // a park nor the flag below, so a body whose admission resolves after
      // this settle would read the completion as a licence to echo again.
      // この決着の時点で既に設定済みだったマーカーは、メッセージがトランスクリプトに届いたか、開始が
      // 他クライアントのもので最初からエコーすべきものではなかったかのどちらかを意味する。いずれにせよ
      // その横の保留は単なる「開始済み」の記録にすぎない: マーカーと一緒に削除する。さもないと、まだ処理中の
      // 送信処理本体がその保留を「自分が負っているエコー」と読み、メッセージを 2 回追加してしまう。
      // 同じ理由で、エコーはこのマーカーより長く残る記録を残す必要がある: 紐づいた行から作ったエコーは
      // 保留も下のフラグも書かないので、この決着より後に受理が解決した本体は、完了を再エコーの許可と読んでしまう。
      if (displayedServerPromptIdsRef.current.delete(promptId)) {
        pendingStartedByPromptIdRef.current.delete(promptId);
        if (!returnedUnboundPromptIdsRef.current.has(promptId)) {
          appendedBeforeResponsePromptIdsRef.current.add(promptId);
          // A body that returned bound never re-reads this, so the entry
          // would otherwise outlive the session's prompts one string at a
          // time: bound it like every sibling collection here.
          // 紐づいた状態で返った本体はこれを読み直さないので、放っておくとセッションのプロンプトごとに
          // 1 文字列ずつ溜まり続ける: ここにある他のコレクションと同様に上限を設ける。
          while (appendedBeforeResponsePromptIdsRef.current.size > 200) {
            const oldestAppended = appendedBeforeResponsePromptIdsRef.current
              .values()
              .next().value;
            if (typeof oldestAppended !== 'string') break;
            appendedBeforeResponsePromptIdsRef.current.delete(oldestAppended);
          }
        }
      }
      // A settled prompt will never start, so no echo is owed for it and its
      // stashed attachments must not stay reachable — unless a start is
      // parked behind an in-flight removal, whose failure arm replays from
      // that stash.
      // 決着したプロンプトが開始されることはもう無いので、エコーの義務は無く、退避した添付を参照可能なまま
      // 残してはならない。ただし処理中の削除の背後に開始イベントが保留されている場合は別で、その削除の
      // 失敗分岐がこの退避領域から再生する。
      if (!startedDuringRemovalRef.current.has(promptId)) {
        pendingEchoByPromptIdRef.current.delete(promptId);
      }
      const returnedRowId = returnedUnboundPromptIdsRef.current.get(promptId);
      returnedUnboundPromptIdsRef.current.delete(promptId);
      // A settled prompt can never bind its row anymore: for a body that
      // returned unbound the row has no remaining recovery route, so drop a
      // still-unbound copy rather than leave a phantom submitting row
      // suppressing materialization.
      // 決着したプロンプトはもう行に紐づくことができない: 未紐づけで返った本体については、行に回復手段が
      // 残っていないので、実体化を抑止し続ける幽霊の送信中行として残すより、未紐づけのコピーを削除する。
      if (returnedRowId !== undefined) {
        const returnedRow = queuedPromptsRef.current.find(
          (item) => item.id === returnedRowId,
        );
        if (returnedRow && returnedRow.serverPromptId === undefined) {
          const next = queuedPromptsRef.current.filter(
            (item) => item.id !== returnedRowId,
          );
          queuedPromptsRef.current = next;
          setQueuedPrompts(next);
        }
      }
      settledServerPromptIdsRef.current.add(promptId);
      while (
        settledServerPromptIdsRef.current.size > MAX_COMPLETED_PROMPT_IDS
      ) {
        const oldestPromptId = settledServerPromptIdsRef.current
          .values()
          .next().value;
        if (typeof oldestPromptId !== 'string') break;
        settledServerPromptIdsRef.current.delete(oldestPromptId);
      }
      removeDaemonOwnedPrompt(promptId);
    },
    [appendLocalQueuedPrompt, removeDaemonOwnedPrompt, store],
  );

  // 【補足】デーモンから保留プロンプト一覧を取得（GET）し、syncServerQueuedPrompts() でローカルと照合する。
  // 戻り値は RefreshPendingPromptsResult（Promise）。主な制御:
  // - 機能非対応・未接続・セッション不一致なら 'skipped' を即返す。
  // - 同じセッションの取得が処理中なら、notBefore 以降に送られたものに相乗りするか、終わるのを待って再送する。
  // - 応答が返った時点で通番・所有者トークン・セッションが変わっていれば結果を捨てる（'superseded'/'skipped'）。
  const refreshPendingPrompts = useCallback(
    (
      targetSessionId = sessionId,
      // Fence anchor: a refresh that follows a local state change must not
      // sync from a flight dispatched before that change — it waits the
      // stale flight out and re-dispatches, joining only a flight dispatched
      // after this anchor.
      // 柵の基準点: ローカル状態の変更に続くリフレッシュは、その変更より前に送られた取得結果で同期しては
      // ならない。古いリクエストが終わるのを待って再送し、この基準点より後に送られたリクエストにだけ相乗りする。
      notBefore = refreshRequestSeqRef.current,
    ): Promise<RefreshPendingPromptsResult> => {
      if (
        !canQueryPendingPromptsRef.current ||
        !latestConnectedRef.current ||
        !targetSessionId
      )
        return Promise.resolve({ status: 'skipped' });
      if (latestSessionIdRef.current !== targetSessionId)
        return Promise.resolve({ status: 'skipped' });
      const dispatchRefresh = (): Promise<RefreshPendingPromptsResult> => {
        const ownerToken = ownerTokenRef.current;
        const requestSeq = ++refreshRequestSeqRef.current;
        // The finally clears the ref by dispatch sequence, not by promise
        // identity: a synchronous throw inside the try would reach the
        // finally before `promise` below is assigned.
        // finally は promise の同一性ではなく送信通番で ref をクリアする: try 内で同期的に例外が投げられると、
        // 下の `promise` が代入される前に finally に到達しうるからである。
        const runRefresh = async (): Promise<RefreshPendingPromptsResult> => {
          try {
            const result = await sessionActions.getPendingPrompts({
              sessionId: targetSessionId,
            });
            if (requestSeq !== refreshRequestSeqRef.current)
              return { status: 'superseded' };
            if (
              !isCurrentOwnerTokenRef.current(ownerToken) ||
              latestSessionIdRef.current !== targetSessionId
            ) {
              return { status: 'skipped' };
            }
            // Apply a clear the user made while the daemon's state was
            // unknown: this snapshot is the positive evidence that removal
            // was waiting for. Anything it does not list as still queued has
            // either started or gone, and removing that would abort a live
            // turn, so the entry is dropped.
            // デーモンの状態が不明な間にユーザーが行った消去を適用する: このスナップショットこそ、削除が待っていた
            // 積極的な証拠である。まだキュー済みとして載っていないものは開始済みか消滅済みであり、それを削除すると
            // 実行中のターンを中断してしまうので、その項目は破棄する。
            const overruledClearedIds = new Set<string>();
            for (const [clearedPromptId, anchorSeq] of [
              ...clearedUnconfirmedPromptIdsRef.current,
            ]) {
              // A flight dispatched before this clear was recorded cannot be
              // the evidence the clear is waiting for: its snapshot predates
              // the cancellation, so its silence proves nothing — the same
              // staleness the boundAtSeq fence rejects. Leave the entry for a
              // pass that can prove something rather than consuming it here,
              // and keep it out of this pass's sync, which would otherwise
              // materialize the row the user just cleared.
              // この消去が記録される前に送られたリクエストは、消去が待っている証拠にはなりえない: そのスナップショットは
              // 取消より前のものなので、載っていないことは何も証明しない（boundAtSeq の柵が退けるのと同じ古さの問題）。
              // ここで消費せず、何かを証明できる後の処理のために項目を残す。また、この処理の同期からも外す。
              // さもないと、ユーザーが消したばかりの行を実体化してしまう。
              if (requestSeq <= anchorSeq) {
                overruledClearedIds.add(clearedPromptId);
                continue;
              }
              clearedUnconfirmedPromptIdsRef.current.delete(clearedPromptId);
              if (
                !result.pendingPrompts.some(
                  (p) => p.promptId === clearedPromptId && p.state === 'queued',
                )
              ) {
                continue;
              }
              // Client-side evidence wins over a snapshot the daemon answered
              // before the start it shows: removing a prompt that already
              // started would abort a live turn. The same stale snapshot
              // must not re-materialize the cancelled message either, so the
              // id is kept out of this pass's sync.
              // デーモンが「開始」を反映する前に返したスナップショットより、クライアント側の証拠を優先する:
              // 既に開始したプロンプトを削除すると実行中のターンを中断してしまう。同じ古いスナップショットで
              // 取り消したメッセージを再実体化してもいけないので、この ID はこの処理の同期から外す。
              if (
                displayedServerPromptIdsRef.current.has(clearedPromptId) ||
                pendingStartedByPromptIdRef.current.has(clearedPromptId) ||
                startedDuringRemovalRef.current.has(clearedPromptId) ||
                completedPromptIdsRef.current.has(clearedPromptId) ||
                settledServerPromptIdsRef.current.has(clearedPromptId) ||
                // A removal this client already owns decides the prompt's
                // fate: a second DELETE would answer not-removed and its
                // `.finally` would clear the flag the owning flight still
                // needs to park a start behind.
                // このクライアントが既に行っている削除がプロンプトの運命を決める: 2 回目の DELETE は「削除されなかった」と
                // 返り、その `.finally` が、所有している側のリクエストが開始イベントを保留するのにまだ必要なフラグを消してしまう。
                removingServerPromptIdsRef.current.has(clearedPromptId)
              ) {
                overruledClearedIds.add(clearedPromptId);
                continue;
              }
              removingServerPromptIdsRef.current.add(clearedPromptId);
              // The daemon publishes pending_prompt_completed
              // {state:'removed'} inside bridgeApi.removePendingPrompt,
              // before the DELETE resolves, and an event-first ordering
              // fires any callback still registered — for a prompt the user
              // cancelled. Capture and unregister it now; a failed removal
              // re-settles it, because the prompt may already be running.
              // デーモンは bridgeApi.removePendingPrompt の中、DELETE が解決する前に pending_prompt_completed
              // {state:'removed'} を発行する。イベントが先に届く順序では、まだ登録されているコールバックが発火してしまう
              // （ユーザーが取り消したプロンプトなのに）。そこで今ここで取り出して登録を解除する。削除が失敗したら
              // プロンプトは既に実行中かもしれないので、改めて決着処理に登録する。
              const clearedCallback =
                completionCallbacksRef.current.get(clearedPromptId);
              completionCallbacksRef.current.delete(clearedPromptId);
              sessionActions
                .removePendingPrompt(clearedPromptId, {
                  sessionId: targetSessionId,
                })
                .then(
                  (removeResult) => removeResult.removed,
                  () => false,
                )
                // Clearing the flag before the re-sync matters: a sync that
                // runs while the id is still marked as being removed skips
                // the very prompt the failed removal left behind.
                // 再同期の前にフラグを消すことが重要: ID がまだ削除中と印付けられている間に走る同期は、
                // 失敗した削除が残したまさにそのプロンプトを飛ばしてしまう。
                .finally(() => {
                  removingServerPromptIdsRef.current.delete(clearedPromptId);
                })
                .then((removed) => {
                  if (removed) {
                    // The daemon confirmed the removal: the prompt either
                    // never dispatched or was aborted by it, so a start parked
                    // inside the flight and the stashed payload are both dead
                    // weight — the cancellation took effect either way.
                    // デーモンが削除を確認した: プロンプトは送り出されなかったか、削除によって中断された。
                    // どちらにせよ取消は効いたので、リクエスト中に保留した開始イベントも退避したペイロードも不要になる。
                    startedDuringRemovalRef.current.delete(clearedPromptId);
                    pendingEchoByPromptIdRef.current.delete(clearedPromptId);
                  } else {
                    if (clearedCallback) {
                      settleCompletionCallback(
                        clearedPromptId,
                        clearedCallback,
                      );
                    }
                    replayStartedDuringRemoval(clearedPromptId);
                    void refreshPendingPrompts(targetSessionId);
                  }
                });
            }
            // 【補足】キュー待ち（queued）と実行中（running）のものだけを、取消で却下された ID を除いて照合に渡す。
            syncServerQueuedPrompts(
              result.pendingPrompts.filter(
                (p) =>
                  (p.state === 'queued' || p.state === 'running') &&
                  !overruledClearedIds.has(p.promptId),
              ),
              targetSessionId,
              clientId,
            );
            return {
              status: 'refreshed',
              pendingPrompts: result.pendingPrompts,
            };
          } catch (error) {
            console.warn('Failed to refresh pending prompts', error);
            return { status: 'failed' };
          } finally {
            if (inflightRefreshRef.current?.seq === requestSeq) {
              inflightRefreshRef.current = null;
            }
          }
        };
        const promise = runRefresh();
        inflightRefreshRef.current = {
          sessionId: targetSessionId,
          ownerToken,
          seq: requestSeq,
          promise,
        };
        return promise;
      };
      const inflight = inflightRefreshRef.current;
      if (
        inflight &&
        inflight.sessionId === targetSessionId &&
        isCurrentOwnerTokenRef.current(inflight.ownerToken)
      ) {
        // The in-flight snapshot was dispatched before the state change the
        // caller is confirming, so it can prove nothing about it. Wait the
        // stale flight out rather than storm the daemon, then take exactly
        // one fresh snapshot — or join one dispatched meanwhile.
        // 処理中のスナップショット取得は、呼び出し元が確認しようとしている状態変化より前に送られたものなので、
        // それについて何も証明できない。デーモンに大量のリクエストを浴びせる代わりに古いリクエストが終わるのを待ち、
        // その後ちょうど 1 回だけ新しいスナップショットを取る。あるいはその間に送られたものに相乗りする。
        return inflight.promise.then(() => {
          // The wait can outlive the session or the connection: re-apply
          // the entry guards before dispatching against them.
          // 待っている間にセッションや接続が変わっている可能性がある: 送信する前に入口のガード条件を再確認する。
          // 【補足】`as const` はリテラル型 'skipped' として扱わせ、戻り値の判別共用体に適合させるための指定。
          if (
            !canQueryPendingPromptsRef.current ||
            !latestConnectedRef.current ||
            latestSessionIdRef.current !== targetSessionId
          ) {
            return { status: 'skipped' } as const;
          }
          const latest = inflightRefreshRef.current;
          if (
            latest &&
            latest.sessionId === targetSessionId &&
            isCurrentOwnerTokenRef.current(latest.ownerToken) &&
            latest.seq > notBefore
          ) {
            return latest.promise;
          }
          return dispatchRefresh();
        });
      }
      return dispatchRefresh();
    },
    [
      clientId,
      replayStartedDuringRemoval,
      sessionActions,
      sessionId,
      settleCompletionCallback,
      syncServerQueuedPrompts,
    ],
  );

  // 【補足】デーモンから取得した途中挿入メッセージのスナップショット（待機中・決着済み・昇格済みの ID 群）を
  // ローカルのキュー行に反映する。
  // - settled（実行に取り込まれた/取り消された）: 行を除去し完了コールバックを呼ぶ。
  // - promoted（ターン終了で通常の保留プロンプトへ昇格した）: applyPromoted=true のときだけ行を除去する。
  // - 待機中でローカルに無いもの: リロード後などのため行を復元する。
  // 戻り値は「まだ待機中」とみなす ID 集合で、pruneMissingMidTurnRows() に渡される。
  const applyMidTurnSnapshot = useCallback(
    (
      snapshot: DaemonMidTurnMessagesResult,
      targetSessionId: string,
      applyPromoted: boolean,
    ): Set<string> => {
      const settledIds = new Set(snapshot.settledMessageIds);
      const promotedIds = new Set(snapshot.promotedMessageIds);
      // The daemon snapshot is text-only; salvage the images still held by the
      // pending admissions before deleting them, so the restored rows stay
      // payload-complete (an edited or displayed row must not lose them).
      // デーモンのスナップショットはテキストのみなので、保留中の受理情報を削除する前に、それがまだ保持している
      // 画像を救出しておく。これで復元された行のペイロードが完全なまま保たれる（編集や表示する行が画像を失ってはならない）。
      const salvagedImages = new Map<string, PromptImage[]>();
      for (const message of snapshot.messages) {
        const pending = pendingMidTurnAdmissionsRef.current.get(
          message.messageId,
        );
        const images = pending?.prompt.images;
        if (images && images.length > 0) {
          salvagedImages.set(message.messageId, images);
        }
        pendingMidTurnAdmissionsRef.current.delete(message.messageId);
      }
      for (const messageId of settledIds) {
        pendingMidTurnAdmissionsRef.current.delete(messageId);
        const callback = completionCallbacksRef.current.get(messageId);
        completionCallbacksRef.current.delete(messageId);
        callback?.();
      }
      // A promoted message surfaces as a pending-prompt (server) row built from
      // the text-only `getPendingPrompts` summary, so salvage its images here
      // too — otherwise the promoted row displays nothing and editing it can't
      // restore the attachments.
      // 昇格したメッセージは、テキストのみの `getPendingPrompts` の概要から作られる保留プロンプト（サーバー側）の
      // 行として現れるので、ここでもその画像を救出する。さもないと昇格した行は何も表示せず、
      // 編集しても添付を復元できない。
      const promotedImages = new Map<string, PromptImage[]>();
      for (const messageId of promotedIds) {
        const pending = pendingMidTurnAdmissionsRef.current.get(messageId);
        const images = pending?.prompt.images;
        if (images && images.length > 0) {
          promotedImages.set(messageId, images);
        }
        // A failed pending-prompt refresh leaves no row for a later start
        // event to recover media from, so retain the hidden payload until the
        // server row is available.
        // 保留プロンプトのリフレッシュが失敗すると、後の開始イベントがメディアを回復するための行が残らないので、
        // サーバー側の行が得られるまで非表示のペイロードを保持しておく。
        if (applyPromoted) {
          pendingMidTurnAdmissionsRef.current.delete(messageId);
        }
      }
      const waitingIds = new Set(
        snapshot.messages.map((message) => message.messageId),
      );
      const current = queuedPromptsRef.current;
      let next = current.filter(
        (prompt) =>
          !(
            prompt.midTurnState !== undefined &&
            prompt.midTurnMessageId !== undefined &&
            !prompt.isEditing &&
            !prompt.isRemoving &&
            (displayedServerPromptIdsRef.current.has(prompt.midTurnMessageId) ||
              settledServerPromptIdsRef.current.has(prompt.midTurnMessageId) ||
              settledIds.has(prompt.midTurnMessageId) ||
              (applyPromoted && promotedIds.has(prompt.midTurnMessageId)))
          ),
      );
      next = next.map((prompt) =>
        prompt.midTurnState === 'submitting' &&
        prompt.midTurnMessageId !== undefined &&
        waitingIds.has(prompt.midTurnMessageId)
          ? {
              ...prompt,
              midTurnState: 'queued',
            }
          : prompt,
      );
      // A degraded (summary-only) row is provisional: the daemon still holds
      // the media, so a later snapshot that hydrates it restores the payload.
      // 劣化した（summary-only の）行は暫定的なもの: デーモンはまだメディアを保持しているので、
      // 後でそれを取得済みのスナップショットが来ればペイロードが復元される。
      next = next.map((prompt) => {
        if (
          prompt.payloadCompleteness !== 'summary-only' ||
          prompt.midTurnMessageId === undefined
        ) {
          return prompt;
        }
        const message = snapshot.messages.find(
          (item) => item.messageId === prompt.midTurnMessageId,
        );
        if (
          !message ||
          contentHasDegradedMedia(message.content) ||
          contentHasUnhydratedMedia(message.content)
        ) {
          return prompt;
        }
        const hydrated = contentToImages(message.content);
        if (!hydrated || contentToFiles(message.content)) return prompt;
        return { ...prompt, images: hydrated, payloadCompleteness: undefined };
      });
      if (next.length !== current.length) {
        const retainedIds = new Set(next.map((prompt) => prompt.id));
        for (const prompt of current) {
          if (retainedIds.has(prompt.id) || !prompt.onComplete) continue;
          if (
            applyPromoted &&
            prompt.midTurnMessageId &&
            promotedIds.has(prompt.midTurnMessageId)
          ) {
            settleCompletionCallback(
              prompt.midTurnMessageId,
              prompt.onComplete,
            );
          } else {
            prompt.onComplete();
          }
        }
      }
      const localIds = new Set(
        next
          .map((prompt) => prompt.midTurnMessageId ?? prompt.serverPromptId)
          .filter((id): id is string => id !== undefined),
      );
      const restoredRows: QueuedPrompt[] = [];
      for (const message of snapshot.messages) {
        if (
          localIds.has(message.messageId) ||
          displayedServerPromptIdsRef.current.has(message.messageId) ||
          settledServerPromptIdsRef.current.has(message.messageId)
        ) {
          continue;
        }
        // Prefer the in-memory admission's images; after a refresh only the
        // snapshot's media blocks remain.
        // メモリ上の受理情報の画像を優先する。リフレッシュ後はスナップショットのメディアブロックしか残っていない。
        const salvaged = salvagedImages.get(message.messageId);
        const images = salvaged ?? contentToImages(message.content);
        const files = contentToFiles(message.content);
        restoredRows.push({
          id: nextQueuedPromptIdRef.current++,
          sessionId: targetSessionId,
          text: message.text,
          ...(images ? { images } : {}),
          ...(files ? { files } : {}),
          // A hydration-failure placeholder in the snapshot means the row's
          // attachments are gone from the client; an unhydrated reference
          // means they are transiently unreachable. Degrade both like a
          // summary-only row so editing cannot silently discard them — a
          // later hydrated snapshot upgrades the provisional case back.
          // スナップショット中の取得失敗プレースホルダーは、行の添付がクライアントから失われたことを意味し、
          // 未取得の参照は一時的に到達できないことを意味する。どちらも summary-only の行と同様に劣化扱いにして、
          // 編集で黙って捨てられないようにする。暫定的なケースは、後で取得済みのスナップショットが来れば元に戻る。
          ...(salvaged === undefined &&
          (contentHasDegradedMedia(message.content) ||
            contentHasUnhydratedMedia(message.content))
            ? { payloadCompleteness: 'summary-only' as const }
            : {}),
          midTurnState: 'queued',
          midTurnMessageId: message.messageId,
        });
      }
      if (restoredRows.length > 0) next = [...next, ...restoredRows];
      if (promotedImages.size > 0) {
        next = next.map((prompt) => {
          if ((prompt.images?.length ?? 0) > 0) return prompt;
          const key = prompt.serverPromptId ?? prompt.midTurnMessageId;
          const images = key ? promotedImages.get(key) : undefined;
          return images ? { ...prompt, images } : prompt;
        });
      }
      if (!areQueuedPromptsEqual(current, next)) {
        queuedPromptsRef.current = next;
        setQueuedPrompts(next);
      }
      if (!applyPromoted) {
        for (const messageId of promotedIds) waitingIds.add(messageId);
      }
      return waitingIds;
    },
    [settleCompletionCallback],
  );

  // 【補足】対象セッションのキュー済み（midTurnState='queued'）の途中挿入行のうち、デーモンの
  // 待機中 ID 集合（waitingIds）に無くなったものを除去し、その完了コールバックを呼ぶ。
  // 編集中・削除中の行は残す。
  const pruneMissingMidTurnRows = useCallback(
    (waitingIds: ReadonlySet<string>, targetSessionId: string) => {
      const current = queuedPromptsRef.current;
      const next = current.filter(
        (prompt) =>
          prompt.sessionId !== targetSessionId ||
          prompt.midTurnState !== 'queued' ||
          prompt.midTurnMessageId === undefined ||
          prompt.isEditing ||
          prompt.isRemoving ||
          waitingIds.has(prompt.midTurnMessageId),
      );
      if (next.length === current.length) return;
      const retainedIds = new Set(next.map((prompt) => prompt.id));
      for (const prompt of current) {
        if (!retainedIds.has(prompt.id)) prompt.onComplete?.();
      }
      queuedPromptsRef.current = next;
      setQueuedPrompts(next);
    },
    [],
  );

  // 【補足】途中挿入メッセージの照合処理。手順:
  // 1. getMidTurnMessages() でデーモンの途中挿入メッセージ一覧を取得する（中断シグナル AbortSignal 対応）。
  // 2. 続けて refreshPendingPrompts() で保留プロンプト一覧も新しく取得する（順序が重要）。
  // 3. applyMidTurnSnapshot() で反映し、必要なら pruneMissingMidTurnRows() で消えた行を除く。
  // 各 await の後に isCurrent() で「中断・書き込み禁止・所有者変更・セッション変更・通番更新」が
  // 起きていないかを確認し、起きていれば結果を捨てて undefined を返す。
  const reconcileMidTurnMessages = useCallback(
    async (
      targetSessionId: string,
      opts?: { signal?: AbortSignal; seq?: number },
    ): Promise<DaemonMidTurnMessagesResult | undefined> => {
      const expectedSeq = opts?.seq ?? ++midTurnReconcileSeqRef.current;
      const expectedOwnerToken = ownerTokenRef.current;
      const isCurrent = () =>
        !opts?.signal?.aborted &&
        !writeBlockedRef.current &&
        isCurrentOwnerTokenRef.current(expectedOwnerToken) &&
        latestSessionIdRef.current === targetSessionId &&
        expectedSeq === midTurnReconcileSeqRef.current;
      if (!isCurrent()) return undefined;
      let snapshot: DaemonMidTurnMessagesResult | undefined;
      try {
        snapshot = await sessionActions.getMidTurnMessages({
          signal: opts?.signal,
        });
      } catch (error) {
        console.warn('Failed to refresh mid-turn messages', error);
      }
      if (!snapshot || !isCurrent()) {
        if (isCurrent()) await refreshPendingPrompts(targetSessionId);
        return undefined;
      }
      // The pending snapshot must post-date the mid-turn snapshot above: the
      // fence default refuses to join a GET dispatched before this call,
      // which would read a queue that cannot list the promoted message and
      // drop its row.
      // 保留プロンプトのスナップショットは、上の途中挿入スナップショットより後のものでなければならない:
      // 柵の既定値により、この呼び出しより前に送られた GET には相乗りしない。そうした GET は昇格した
      // メッセージを載せられないキューを読み、その行を落としてしまうからである。
      const pendingResult = await refreshPendingPrompts(targetSessionId);
      if (!isCurrent()) return undefined;
      const waitingIds = applyMidTurnSnapshot(
        snapshot,
        targetSessionId,
        pendingResult.status === 'refreshed',
      );
      pruneMissingMidTurnRows(waitingIds, targetSessionId);
      return snapshot;
    },
    [
      applyMidTurnSnapshot,
      pruneMissingMidTurnRows,
      refreshPendingPrompts,
      sessionActions,
    ],
  );

  // 【補足】一度キューから外した行（送信失敗時など）を、現在のセッションのものに限って ID 順でキューへ戻す。
  // 既に同じ ID の行があれば重複させない。
  const restoreQueuedPrompts = useCallback((prompts: QueuedPrompt[]) => {
    const currentSessionId = latestSessionIdRef.current;
    const sameSessionPrompts = prompts.filter(
      (prompt) =>
        prompt.sessionId === undefined || prompt.sessionId === currentSessionId,
    );
    if (sameSessionPrompts.length === 0) return;
    const existingIds = new Set(queuedPromptsRef.current.map((p) => p.id));
    const restored = sameSessionPrompts.filter(
      (prompt) => !existingIds.has(prompt.id),
    );
    if (restored.length === 0) return;
    const next = [...queuedPromptsRef.current, ...restored].sort(
      (a, b) => a.id - b.id,
    );
    queuedPromptsRef.current = next;
    setQueuedPrompts(next);
  }, []);

  // 【補足】キュー行の本文・画像・ファイル・入力注釈をエディタ（入力欄）へ戻す。所有者やセッションが
  // 変わっていたり、エディタが無かったりすれば false。summary-only（内容不完全）の行や、既に戻した行は除外する。
  // 本文は mergeRestoredPromptText() で現在の入力の上に重複なく差し込み、入力注釈の位置は連結後の
  // オフセットに合わせてずらす。戻した行 ID は restoredPromptIdsRef に記録して二重復元を防ぐ。
  const restoreQueuedPromptsToEditor = useCallback(
    (
      prompts: readonly QueuedPrompt[],
      targetSessionId?: string,
      expectedOwnerToken = ownerTokenRef.current,
    ): boolean => {
      if (
        !isCurrentOwnerTokenRef.current(expectedOwnerToken) ||
        (targetSessionId !== undefined &&
          latestSessionIdRef.current !== targetSessionId)
      ) {
        return false;
      }
      const editor = editorRef.current;
      if (!editor) return false;
      const restorable = prompts.filter(
        (prompt) =>
          prompt.payloadCompleteness !== 'summary-only' &&
          !restoredPromptIdsRef.current.has(prompt.id),
      );
      if (restorable.length === 0) return false;
      const currentText = editor.getText();
      const restoredText = restorable
        .map((prompt) => prompt.text)
        .filter(Boolean)
        .join('\n');
      let textWasRestored = false;
      if (restoredText) {
        const nextText = mergeRestoredPromptText(currentText, restoredText);
        if (nextText !== currentText) {
          editor.setText(nextText);
          textWasRestored = true;
        }
      }
      const attachmentPrompts = restorable.filter(
        (prompt) => !prompt.text || textWasRestored,
      );
      const images = attachmentPrompts.flatMap((prompt) => prompt.images ?? []);
      if (images.length > 0) editor.restoreImages(images);
      const files = attachmentPrompts.flatMap((prompt) => prompt.files ?? []);
      if (files.length > 0) editor.restoreFiles(files);
      let annotationOffset = 0;
      const inputAnnotations: DaemonInputAnnotation[] = [];
      for (const prompt of attachmentPrompts) {
        if (!prompt.text) continue;
        for (const annotation of prompt.inputAnnotations ?? []) {
          inputAnnotations.push({
            ...annotation,
            start: annotation.start + annotationOffset,
            end: annotation.end + annotationOffset,
          });
        }
        annotationOffset += prompt.text.length + 1;
      }
      if (inputAnnotations.length > 0) {
        editor.restoreInputAnnotations?.(inputAnnotations);
      }
      for (const prompt of restorable) {
        restoredPromptIdsRef.current.add(prompt.id);
      }
      editor.focus();
      return true;
    },
    [editorRef],
  );
  const restoreQueuedPromptsToEditorRef = useRef(restoreQueuedPromptsToEditor);
  restoreQueuedPromptsToEditorRef.current = restoreQueuedPromptsToEditor;
  // The owner-change effect below must not gain `sessionActions` as a
  // dependency: it wipes every marker the hook keeps, so an identity change
  // in the actions object would reset live state.
  // 下の所有者変更の副作用は `sessionActions` を依存に加えてはならない: その副作用はフックが保持する
  // すべてのマーカーを消去するので、アクションオブジェクトの同一性が変わるだけで実行中の状態がリセットされてしまう。
  const sessionActionsRef = useRef(sessionActions);
  sessionActionsRef.current = sessionActions;

  // 【補足】所有者変更（セッション/ワークスペース切替、ランタイム停止）時の副作用。手順:
  // 1. ランタイム停止なら、停止したワークスペースの退避キューに印を付け、現在のローカル保持行を
  //    エディタへ戻してキューを空にする（停止前のキューが再開時に勝手に実行されないように）。
  // 2. 前の所有者のローカル保持行を heldPromptsByOwnerRef に退避する。
  // 3. 送信途中で中断された途中挿入行などをエディタへ戻す。
  // 4. 新しい所有者の退避キューを（キーの移し替えも含めて）復元する。
  // 5. 各種追跡用の Set/Map をリセットし、処理中のリクエストを中断（abort）する。
  useEffect(() => {
    restoredPromptIdsRef.current = new Set();
    const previousOwner = queuedPromptsOwnerRef.current;
    const previousOwnerKey = queueOwnerKey(
      previousOwner.workspaceCwd,
      previousOwner.sessionId,
    );
    if (runtimeStopped) {
      for (const key of heldPromptsByOwnerRef.current.keys()) {
        // Compare the workspace half of the key, not a prefix: a stash
        // written while its cwd was still unresolved keys as
        // `\u0000<sessionId>` and can belong to the stopped workspace.
        // Fencing an empty half degrades to handing those prompts back to
        // the editor; missing them would re-queue them to auto-run on
        // resume, which is what this fence exists to prevent.
        // 接頭辞ではなく、キューのワークスペース部分を比較する: cwd がまだ確定していない間に書かれた退避データは
        // `\u0000<sessionId>` というキーになり、停止したワークスペースに属している可能性がある。空のワークスペース部分に
        // 柵を立てた場合、最悪でもそれらのプロンプトがエディタに戻されるだけで済む。見落とすと再開時に自動実行される
        // よう再キューされてしまい、それこそがこの柵が防ごうとしているものである。
        const workspaceHalf = key.slice(0, key.indexOf('\u0000'));
        if (
          workspaceHalf === '' ||
          (workspaceCwd !== undefined && workspaceHalf === workspaceCwd)
        )
          stoppedHeldOwnersRef.current.add(key);
      }
      if (
        previousOwner.workspaceCwd === workspaceCwd &&
        previousOwner.sessionId === sessionId
      ) {
        restoreQueuedPromptsToEditorRef.current(
          queuedPromptsRef.current.filter(
            (prompt) =>
              isLocallyHeldPrompt(prompt) ||
              unreleasedPromptIdsRef.current.has(prompt.id) ||
              (prompt.midTurnState === 'submitting' &&
                prompt.midTurnMessageId === undefined) ||
              prompt.midTurnFailedAction === 'edit',
          ),
        );
        if (previousOwnerKey) {
          heldPromptsByOwnerRef.current.delete(previousOwnerKey);
          stoppedHeldOwnersRef.current.delete(previousOwnerKey);
        }
        // Nothing queued before an explicit runtime stop may auto-run on resume.
        // 明示的なランタイム停止の前にキューに入っていたものは、再開時に自動実行されてはならない。
        queuedPromptsRef.current = [];
        pendingMidTurnAdmissionsRef.current.clear();
        clearedUnconfirmedPromptIdsRef.current.clear();
      }
    }
    if (previousOwnerKey) {
      const heldPrompts = queuedPromptsRef.current
        .filter(
          (prompt) =>
            (isLocallyHeldPrompt(prompt) ||
              // Rows the drain stamped `submitting` up front but never got to
              // POST. Nothing exists for them on the daemon, so unlike a real
              // in-flight admission (deliberately fenced and dropped here)
              // they can be stashed with no risk of a duplicate — and they
              // must be, or a mid-drain session switch loses the text.
              // 排出処理が先に `submitting` を付けたが POST まで到達しなかった行。デーモン側にはこれらに対応するものが
              // 存在しないので、本物の処理中の受理（ここでは意図的に柵を立てて捨てる）と違い、重複の危険なく退避できる。
              // そして退避しなければならない。さもないと排出中のセッション切替で本文が失われる。
              unreleasedPromptIdsRef.current.has(prompt.id)) &&
            (!prompt.midTurnMessageId ||
              !pendingMidTurnAdmissionsRef.current.has(
                prompt.midTurnMessageId,
              )),
        )
        // Drop the optimistic stamp on the way in: the row has to come back as
        // a plain held prompt, because `isLocallyHeldPrompt` is what both the
        // next drain and the next owner change look for.
        // 退避する際に楽観的に付けた印を外す: 行は単なる保持中プロンプトとして戻ってこなければならない。
        // 次の排出処理も次の所有者変更も `isLocallyHeldPrompt` で探すからである。
        .map((prompt) =>
          prompt.serverState === undefined
            ? prompt
            : { ...prompt, serverState: undefined },
        );
      if (heldPrompts.length > 0) {
        heldPromptsByOwnerRef.current.set(previousOwnerKey, heldPrompts);
        // An unresolved previous-owner cwd can still belong to the stopped
        // workspace; fence conservatively (see the stash scan above).
        // 前の所有者の cwd が未確定でも、停止したワークスペースに属している可能性がある。保守的に柵を立てる
        // （上の退避データ走査を参照）。
        if (
          runtimeStopped &&
          (previousOwner.workspaceCwd === undefined ||
            previousOwner.workspaceCwd === workspaceCwd)
        )
          stoppedHeldOwnersRef.current.add(previousOwnerKey);
      } else {
        heldPromptsByOwnerRef.current.delete(previousOwnerKey);
      }
    }
    const retainedAdmissions = [
      ...pendingMidTurnAdmissionsRef.current.entries(),
    ].filter(
      ([, entry]) =>
        entry.prompt.sessionId === sessionId &&
        entry.workspaceCwd === workspaceCwd,
    );
    const retainedAdmissionIds = new Set(
      retainedAdmissions.map(([messageId]) => messageId),
    );
    const retainedCompletionCallbacks = new Map(
      [...completionCallbacksRef.current.entries()].filter(([promptId]) =>
        retainedAdmissionIds.has(promptId),
      ),
    );
    const interruptedPrompts = queuedPromptsRef.current.filter(
      (prompt) =>
        (prompt.midTurnState === 'submitting' &&
          prompt.midTurnMessageId === undefined) ||
        prompt.midTurnFailedAction === 'edit',
    );
    if (interruptedPrompts.length > 0) {
      restoreQueuedPromptsToEditorRef.current(interruptedPrompts);
    }
    queuedPromptsOwnerRef.current = ownerToken;
    const nextOwnerKey = queueOwnerKey(workspaceCwd, sessionId);
    let heldPrompts = nextOwnerKey
      ? (heldPromptsByOwnerRef.current.get(nextOwnerKey) ?? [])
      : [];
    if (nextOwnerKey && sessionId) {
      // The workspace half of the key can resolve at any time — including
      // while the user is on a different session — so a stash written under an
      // unresolved (or since-changed) cwd would be orphaned under a key nobody
      // looks up again, silently losing the text. Session ids are unique, so
      // any stash whose session half matches belongs to this owner: relocate
      // them all and restore in queue order.
      // キーのワークスペース部分はいつでも確定しうる（ユーザーが別のセッションにいる間も含む）。そのため、
      // 未確定の（またはその後変わった）cwd で書かれた退避データは、誰も再び参照しないキーの下に取り残され、
      // 本文が黙って失われてしまう。セッション ID は一意なので、セッション部分が一致する退避データはすべて
      // この所有者のもの: すべて移し替えてキューの順序で復元する。
      const suffix = `\u0000${sessionId}`;
      const relocated: QueuedPrompt[] = [];
      for (const [key, prompts] of [...heldPromptsByOwnerRef.current]) {
        if (key === nextOwnerKey || !key.endsWith(suffix)) continue;
        heldPromptsByOwnerRef.current.delete(key);
        if (stoppedHeldOwnersRef.current.delete(key))
          stoppedHeldOwnersRef.current.add(nextOwnerKey);
        relocated.push(...prompts);
      }
      if (relocated.length > 0) {
        const seen = new Set(heldPrompts.map((prompt) => prompt.id));
        heldPrompts = [
          ...heldPrompts,
          ...relocated.filter((prompt) => !seen.has(prompt.id)),
        ].sort((a, b) => a.id - b.id);
        heldPromptsByOwnerRef.current.set(nextOwnerKey, heldPrompts);
      }
    }
    if (nextOwnerKey && stoppedHeldOwnersRef.current.delete(nextOwnerKey)) {
      restoreQueuedPromptsToEditorRef.current(heldPrompts);
      heldPromptsByOwnerRef.current.delete(nextOwnerKey);
      heldPrompts = [];
    }
    // Daemon-owned rows are re-rendered from the next queue snapshot; only the
    // locally held Goal queue survives an owner change.
    // デーモン所有の行は次のキュースナップショットから再描画される。所有者変更をまたいで残るのは、
    // ローカルに保持している Goal のキューだけである。
    queuedPromptsRef.current = heldPrompts;
    setQueuedPrompts(heldPrompts);
    completionCallbacksRef.current = retainedCompletionCallbacks;
    completedPromptIdsRef.current = new Set();
    completedPromptIdOrderRef.current = [];
    appendedBeforeResponsePromptIdsRef.current = new Set();
    removedBeforeResponsePromptIdsRef.current = new Set();
    for (const controller of submitAbortControllersRef.current.values()) {
      controller.abort();
    }
    submitAbortControllersRef.current.clear();
    unreleasedPromptIdsRef.current = new Set();
    releaseChainRef.current = null;
    removingServerPromptIdsRef.current = new Set();
    displayedServerPromptIdsRef.current = new Set();
    settledServerPromptIdsRef.current = new Set();
    pendingStartedByPromptIdRef.current = new Map();
    syncClaimedSubmittingRowIdsRef.current = new Set();
    pendingEchoByPromptIdRef.current = new Map();
    // A cancellation recorded for a later snapshot is the only record that
    // the user cleared that prompt, and this reset would drop it: the next
    // snapshot would re-materialize the row and the daemon would run a
    // message the user cancelled. Issue the removals the entries stand for
    // against the session they were recorded in. A prompt already gone
    // answers not-removed and nothing happens.
    // 後のスナップショットのために記録した取消は、ユーザーがそのプロンプトを消したことを示す唯一の記録であり、
    // このリセットはそれを捨ててしまう: すると次のスナップショットで行が再実体化され、デーモンはユーザーが
    // 取り消したメッセージを実行してしまう。そこで、各項目が表す削除を、記録したときのセッションに対して発行する。
    // 既に無くなっているプロンプトは「削除されなかった」と返るだけで何も起きない。
    for (const clearedPromptId of [
      ...clearedUnconfirmedPromptIdsRef.current.keys(),
    ]) {
      void sessionActionsRef.current
        .removePendingPrompt(clearedPromptId, {
          sessionId: previousOwner.sessionId,
        })
        .catch(() => undefined);
    }
    clearedUnconfirmedPromptIdsRef.current = new Map();
    startedDuringRemovalRef.current = new Map();
    returnedUnboundPromptIdsRef.current = new Map();
    initialRefreshSessionIdRef.current = undefined;
    midTurnEnqueueAbortRef.current?.abort();
    midTurnEnqueueAbortRef.current = null;
  }, [ownerToken, sessionId, workspaceCwd, runtimeStopped]);

  // 【補足】デーモン SDK が保持する「保留プロンプト一覧のバージョン番号」を購読する。
  // useSyncExternalStore は React 外部のストアを購読する標準フックで、値が変わると再描画される。
  // バージョンが変わった（デーモンからキュー変更が通知された）ら、下の副作用で一覧を取り直す。
  const pendingPromptVersion = useSyncExternalStore(
    subscribePendingPromptVersion,
    getPendingPromptVersion,
  );
  const prevPendingVersionRef = useRef(pendingPromptVersion);
  const initialRefreshSessionIdRef = useRef<string | undefined>(undefined);
  // 【補足】接続中かつセッションがあるとき、次のいずれかで照合処理を起動する:
  // - バージョンが変わった（デーモンからの変更通知）。
  // - セッションごとの初回（initialRefreshSessionIdRef で一度だけ）。ただし途中挿入の照合 API が無い
  //   古いデーモンでは、ローカル行がある場合や非実行中の場合は省く。
  // 途中挿入の照合 API があれば reconcileMidTurnMessages()、無ければ refreshPendingPrompts() を使う。
  useEffect(() => {
    if (!connected) {
      initialRefreshSessionIdRef.current = undefined;
      return;
    }
    if (!sessionId) return;

    const versionChanged =
      prevPendingVersionRef.current !== pendingPromptVersion;
    prevPendingVersionRef.current = pendingPromptVersion;
    if (!versionChanged) {
      if (!canQueryMidTurn && queuedPromptsRef.current.length > 0) return;
      if (!sessionActive && !canQueryMidTurn) return;
      if (initialRefreshSessionIdRef.current === sessionId) return;
      initialRefreshSessionIdRef.current = sessionId;
    }

    if (canQueryMidTurn) {
      void reconcileMidTurnMessages(sessionId);
    } else {
      void refreshPendingPrompts();
    }
  }, [
    pendingPromptVersion,
    connected,
    sessionId,
    sessionActive,
    canQueryMidTurn,
    ownerToken,
    refreshPendingPrompts,
    reconcileMidTurnMessages,
  ]);

  // 【補足】デーモンから届いた保留プロンプトのイベント（pending_prompt_started=実行開始、
  // pending_prompt_completed=決着 など）の未処理キューを購読し、下の副作用で 1 件ずつ処理する。
  // 処理済みのイベントは最後に consumePendingPromptEvents() で消費済みにする。
  const pendingPromptEvents = useSyncExternalStore(
    subscribePendingPromptEvents,
    getPendingPromptEvents,
    getPendingPromptEvents,
  );
  useEffect(() => {
    if (!sessionId || pendingPromptEvents.length === 0) return;
    const handled: Array<(typeof pendingPromptEvents)[number]> = [];
    for (const event of pendingPromptEvents) {
      if (event.data.sessionId !== sessionId) continue;
      handled.push(event);
      const promptId = event.data.promptId;
      if (!promptId) continue;
      const pendingMidTurnPrompt =
        pendingMidTurnAdmissionsRef.current.get(promptId)?.prompt;
      pendingMidTurnAdmissionsRef.current.delete(promptId);
      if (event.type === 'pending_prompt_started') {
        const shouldAppendLocalUserMessage =
          event.originatorClientId === undefined ||
          event.originatorClientId === clientId;
        if (removingServerPromptIdsRef.current.has(promptId)) {
          // Park rather than drop: the removal may still come back
          // not-removed (the id can be absent, or already removed by another
          // client while the doomed prompt runs on to settle). Every removal
          // failure arm — submit-body, discard, deferred-clear and both
          // user-action paths — replays from here, so only this
          // client's own message may park: a co-client's prompt reaches this
          // transcript through the daemon's stream, and replaying its
          // rendering here would show it a second time.
          // 捨てずに保留する: 削除がまだ「削除されなかった」として返ってくる可能性がある（ID が存在しない、または
          // 消される予定のプロンプトが決着まで実行を続ける間に別クライアントが既に削除した）。削除失敗のすべての分岐
          // （送信処理本体、破棄、遅延消去、2 つのユーザー操作経路）はここから再生するので、保留してよいのは
          // このクライアント自身のメッセージだけ: 共同クライアントのプロンプトはデーモンのストリーム経由で
          // このトランスクリプトに届くので、ここでその描画を再生すると 2 回表示されてしまう。
          if (shouldAppendLocalUserMessage) {
            startedDuringRemovalRef.current.set(
              promptId,
              typeof event.data.text === 'string' ? event.data.text : '',
            );
            while (startedDuringRemovalRef.current.size > 200) {
              const oldest = startedDuringRemovalRef.current
                .keys()
                .next().value;
              if (typeof oldest !== 'string') break;
              startedDuringRemovalRef.current.delete(oldest);
            }
          }
          continue;
        }
        if (
          shouldAppendLocalUserMessage &&
          !displayedServerPromptIdsRef.current.has(promptId)
        ) {
          const eventText =
            typeof event.data.text === 'string' ? event.data.text : '';
          // A rendered text is not an identity, so ambiguity degrades to no
          // echo: each submit body echoes its own row once its admission
          // resolves, and a body that already returned without binding
          // leaves the echo to this park's settle-time consume.
          // A row the drain has stamped but not handed to a body has never
          // been POSTed, so it cannot own this event: counting it would
          // manufacture an ambiguity and lose an echo. The sync's match count
          // and the settle's own-submission check exclude them for the same
          // reason.
          // 描画テキストは同一性にならないので、曖昧なときはエコーしない方に倒す: 各送信処理本体は受理が解決した時点で
          // 自分の行をエコーし、紐づけずに既に返った本体は、エコーをこの保留の決着時の消費に任せる。
          // 排出処理が印を付けたが本体に渡していない行は一度も POST されていないので、このイベントを所有できない:
          // 数に入れると曖昧さを作り出してエコーを失ってしまう。同期処理の一致件数と決着時の自己送信チェックも、
          // 同じ理由でそれらを除外している。
          const unboundMatches = queuedPromptsRef.current.filter(
            (item) =>
              !unreleasedPromptIdsRef.current.has(item.id) &&
              matchesUnboundSubmittingRow(
                item,
                {
                  text: eventText,
                  originatorClientId: event.originatorClientId,
                },
                clientId,
              ),
          );
          // An in-flight attachment row is invisible to that count: the event
          // carries no content, so the matcher refuses it outright. Since the
          // daemon renders an attachment message as its caption, such a row
          // can render exactly like a text row — and then a count of one is
          // not evidence of uniqueness, so the echo degrades to nothing. Rows
          // that render differently cannot own this event, and stay out of
          // the way.
          // 処理中の添付付き行は、その件数からは見えない: イベントには content が無いので、照合関数はそれを
          // 即座に拒否する。デーモンは添付付きメッセージをそのキャプションとして描画するので、そのような行は
          // テキストだけの行とまったく同じに描画されうる。その場合「1 件」という件数は一意性の証拠にならず、
          // エコーしない方に倒す。描画が異なる行はこのイベントを所有できないので、邪魔にはならない。
          const attachmentMatches = queuedPromptsRef.current.filter(
            (item) =>
              !item.serverPromptId &&
              !unreleasedPromptIdsRef.current.has(item.id) &&
              item.serverState === 'submitting' &&
              ((item.images?.length ?? 0) > 0 ||
                (item.files?.length ?? 0) > 0) &&
              pendingPromptTextsMatch(item.text, eventText),
          );
          const uncountableAttachmentRow = attachmentMatches.length > 0;
          // 【補足】エコーする内容の候補を優先順に探す（`??` で最初に見つかったものを採用）:
          // 1. この ID に紐づいたペイロード完全な行 2. この ID の途中挿入行 3. 途中挿入の受理待ち情報
          // 4. 退避したペイロード 5. summary-only の紐づいた行（エコーはされないが下位の照合を遮る）
          // 6. 本文で一意に一致した未紐づけの送信中行（添付付き行の曖昧さが無い場合のみ）。
          const prompt =
            queuedPromptsRef.current.find(
              (item) =>
                item.serverPromptId === promptId &&
                item.payloadCompleteness !== 'summary-only',
            ) ??
            queuedPromptsRef.current.find(
              (item) => item.midTurnMessageId === promptId,
            ) ??
            pendingMidTurnPrompt ??
            // Keyed by the daemon's own id, so this outranks the rendered-text
            // match below: a text row that happens to render the same must not
            // steal another message's echo.
            // デーモン自身の ID をキーにしているので、下の描画テキストによる一致より優先される:
            // たまたま同じように描画されるテキスト行が、別のメッセージのエコーを奪ってはならない。
            pendingEchoByPromptIdRef.current.get(promptId) ??
            // A summary-only bound row still shadows the text matcher and the
            // raw-text branch: appendLocalQueuedPrompt refuses to echo it, and
            // silence beats a placeholder or a wrong-row echo. Only the stash
            // above outranks it, because the stash is the same prompt's full
            // payload under the same authoritative id.
            // summary-only の紐づいた行も、テキスト照合と本文そのままの分岐を遮る: appendLocalQueuedPrompt は
            // それをエコーしないが、プレースホルダーや誤った行のエコーより、何も出さない方がよい。これより優先されるのは
            // 上の退避データだけで、それは同じ権威ある ID の下にある同じプロンプトの完全なペイロードだからである。
            queuedPromptsRef.current.find(
              (item) => item.serverPromptId === promptId,
            ) ??
            (uncountableAttachmentRow || unboundMatches.length !== 1
              ? undefined
              : unboundMatches[0]);
          if (prompt) {
            if (prompt.onComplete) {
              settleCompletionCallback(promptId, prompt.onComplete);
            }
            appendLocalQueuedPrompt(prompt, promptId);
            if (!prompt.serverPromptId) {
              appendedBeforeResponsePromptIdsRef.current.add(promptId);
            }
          } else if (
            eventText &&
            !queuedPromptsRef.current.some(
              (item) =>
                !item.serverPromptId && item.serverState === 'submitting',
            )
          ) {
            displayedServerPromptIdsRef.current.add(promptId);
            store.appendLocalUserMessage(eventText, undefined, { promptId });
          }
          // A summary-only bound row shadows the text matcher and refuses to
          // echo, so it leaves nothing behind either: park on it as well, or
          // the body that resolves afterwards has no record that its own
          // prompt started, and the message the daemon ran reaches no
          // transcript.
          // summary-only の紐づいた行はテキスト照合を遮りエコーも拒否するので、何も痕跡を残さない:
          // それに対しても保留しておく。さもないと後で解決する送信処理本体には自分のプロンプトが開始したという
          // 記録が無く、デーモンが実行したメッセージがどのトランスクリプトにも届かない。
          if (
            !prompt?.serverPromptId ||
            prompt.payloadCompleteness === 'summary-only'
          ) {
            // Positive attribution, not a silence vote. `attachmentMatches`
            // deliberately applies no originator condition, because for
            // `uncountableAttachmentRow` an over-broad set only degrades an
            // echo to silence. A single match here does the opposite: it
            // stamps that row as this event's owner, and the identity matcher
            // above refuses an attachment row unless the originator is
            // stamped with this client's id. An event with no originator fails
            // open for echoing; it cannot be used to hand this row's payload
            // to a prompt id this client never received.
            // 沈黙への一票ではなく、積極的な帰属である。`attachmentMatches` は意図的に送信元の条件を課していない:
            // `uncountableAttachmentRow` にとっては、集合が広すぎてもエコーが沈黙に落ちるだけだからである。ここでの
            // 単一一致はその逆で、その行をこのイベントの所有者として刻印する。上の同一性照合は、送信元にこの
            // クライアントの ID が刻まれていない限り添付付きの行を拒否する。送信元の無いイベントはエコーについては
            // 許可側に倒すが、このクライアントが受け取ってもいないプロンプト ID にこの行のペイロードを渡すためには使えない。
            const attributable = event.originatorClientId === clientId;
            const candidates =
              prompt || !attributable
                ? []
                : [...unboundMatches, ...attachmentMatches];
            pendingStartedByPromptIdRef.current.set(promptId, {
              text: eventText,
              // Only a row that existed when the event was parked can be its
              // own in-flight admission: a younger row that renders the same
              // text is a different message and must not suppress the echo.
              // イベントが保留された時点で存在していた行だけが、それ自身の処理中の受理でありうる: 同じ本文を描画する
              // それより新しい行は別のメッセージであり、エコーを抑止してはならない。
              rowIdFrontier: nextQueuedPromptIdRef.current,
              ...(candidates.length === 1
                ? { soleCandidateRowId: candidates[0]!.id }
                : {}),
            });
            while (pendingStartedByPromptIdRef.current.size > 200) {
              const oldest = pendingStartedByPromptIdRef.current
                .keys()
                .next().value;
              if (typeof oldest !== 'string') break;
              pendingStartedByPromptIdRef.current.delete(oldest);
              appendedBeforeResponsePromptIdsRef.current.delete(oldest);
            }
          }
        }
        if (!shouldAppendLocalUserMessage) {
          displayedServerPromptIdsRef.current.add(promptId);
        }
        if (displayedServerPromptIdsRef.current.has(promptId)) {
          removeDaemonOwnedPrompt(promptId);
        }
        void refreshPendingPrompts();
      } else if (event.type === 'turn_complete') {
        // The settle path consumes the suppression park, so read both
        // started markers first: a cancelled turn for a started prompt
        // still counts as completed for a callback registered later.
        // 決着処理は抑止用の保留を消費するので、先に両方の開始マーカーを読んでおく: 開始済みプロンプトの
        // ターンが取り消された場合も、後で登録されるコールバックにとっては「完了」として数える。
        const startedBeforeSettle =
          pendingStartedByPromptIdRef.current.has(promptId) ||
          startedDuringRemovalRef.current.has(promptId);
        hideSettledServerPrompt(promptId);
        const callback = completionCallbacksRef.current.get(promptId);
        completionCallbacksRef.current.delete(promptId);
        if (callback) {
          callback();
        } else if (
          event.data.stopReason !== 'cancelled' ||
          startedBeforeSettle
        ) {
          rememberCompletedPromptId(promptId);
        }
      } else if (event.type === 'turn_error') {
        hideSettledServerPrompt(promptId);
        const callback = completionCallbacksRef.current.get(promptId);
        completionCallbacksRef.current.delete(promptId);
        if (callback) callback();
        else rememberCompletedPromptId(promptId);
      } else if (
        event.type === 'pending_prompt_completed' &&
        event.data.state === 'removed'
      ) {
        hideSettledServerPrompt(promptId);
        const callback = completionCallbacksRef.current.get(promptId);
        completionCallbacksRef.current.delete(promptId);
        if (callback) callback();
        else {
          removedBeforeResponsePromptIdsRef.current.add(promptId);
          while (removedBeforeResponsePromptIdsRef.current.size > 200) {
            const oldest = removedBeforeResponsePromptIdsRef.current
              .values()
              .next().value;
            if (typeof oldest !== 'string') break;
            removedBeforeResponsePromptIdsRef.current.delete(oldest);
          }
        }
      }
    }
    consumePendingPromptEvents(handled);
  }, [
    appendLocalQueuedPrompt,
    pendingPromptEvents,
    sessionId,
    clientId,
    store,
    refreshPendingPrompts,
    settleCompletionCallback,
    rememberCompletedPromptId,
    hideSettledServerPrompt,
    removeDaemonOwnedPrompt,
  ]);

  /**
   * Submit one pending prompt. Returns the admission promise (already
   * error-handled) so callers releasing several prompts can chain them and
   * keep the daemon's queue in the order the user typed them. A link settles
   * at its admission, with one exception: a row the daemon refused at idle
   * keeps that provenance through the hold and the drain, so its link also
   * spans the confirming snapshot the body awaits — one extra queue round
   * trip before the next link can POST.
   *
   * 日本語
   * 保留プロンプトを 1 件送信する。受理を表す Promise（エラー処理済み）を返すので、複数のプロンプトを
   * 放出する呼び出し側はそれらを連鎖させ、デーモンのキューをユーザーが入力した順に保てる。リンクは受理の
   * 時点で決着するが、例外が 1 つある: デーモンがアイドル時に拒否した行は、保持と排出をまたいでその由来を
   * 持ち続けるので、そのリンクは本体が待つ確認用スナップショットまで含む。つまり次のリンクが POST できるまでに
   * キューの往復が 1 回余分にかかる。
   *
   * 【補足】ネイティブなキュー API が無いホストでは sendPrompt()（通常の送信）で完了まで待つ。
   * ある場合は submitPrompt() でデーモンのキューへ登録し、返ってきた promptId をローカル行に紐づけ、
   * 開始・完了・削除イベントとの前後関係（どちらが先に届いたか）に応じてエコーや行の除去を行う。
   */
  const submitPendingPrompt = useCallback(
    (prompt: QueuedPrompt): Promise<void> => {
      const { id: localId, sessionId: targetSessionId } = prompt;
      const ownerToken = ownerTokenRef.current;
      const submitAbort = new AbortController();
      submitAbortControllersRef.current.set(localId, submitAbort);
      let admissionStarted = false;
      let refreshedInBody = false;

      if (!canQueryPendingPromptsRef.current) {
        // Hosts without native queue routes use the same streaming send as
        // the composer. The release chain waits for completion, not an
        // invented daemon admission, before dispatching the next local row.
        // ネイティブなキュールートを持たないホストは、入力欄と同じストリーミング送信を使う。解放チェーンは、
        // でっち上げたデーモンの受理ではなく完了を待ってから、次のローカル行を送り出す。
        const removeLocalRow = () => {
          const next = queuedPromptsRef.current.filter(
            (row) => row.id !== localId,
          );
          queuedPromptsRef.current = next;
          setQueuedPrompts(next);
        };
        return sessionActions
          .sendPrompt(prompt.text, {
            submittedPrompt: prompt.submittedPrompt,
            images: prompt.images,
            files: prompt.files,
            inputAnnotations: prompt.inputAnnotations,
            beforeDispatch: () => {
              submitAbort.signal.throwIfAborted();
              if (
                !isCurrentOwnerTokenRef.current(ownerToken) ||
                latestSessionIdRef.current !== targetSessionId ||
                !queuedPromptsRef.current.some((row) => row.id === localId)
              ) {
                throw new PromptDispatchBlockedError(
                  'Queued prompt owner changed',
                );
              }
              const error = dispatchPolicyRef.current?.(prompt.text);
              if (error !== undefined)
                throw new PromptDispatchBlockedError(error);
            },
            onAdmissionStarted: () => {
              admissionStarted = true;
            },
            onAdmitted: () => {
              if (!isCurrentOwnerTokenRef.current(ownerToken)) return;
              removeLocalRow();
              prompt.onAdmitted?.();
            },
          })
          .then(() => {
            if (!isCurrentOwnerTokenRef.current(ownerToken)) return;
            removeLocalRow();
            prompt.onComplete?.();
          })
          .catch((error: unknown) => {
            if (!isCurrentOwnerTokenRef.current(ownerToken)) return;
            removeLocalRow();
            if (submitAbort.signal.aborted) return;
            if (
              !admissionStarted &&
              !(error instanceof PromptDispatchBlockedError)
            ) {
              restoreQueuedPromptsToEditor([prompt], targetSessionId);
            }
            reportError(error, t('queue.queueFailed'));
          })
          .finally(() => {
            if (
              submitAbortControllersRef.current.get(localId) === submitAbort
            ) {
              submitAbortControllersRef.current.delete(localId);
            }
          });
      }

      return sessionActions
        .submitPrompt(prompt.text, {
          ...(prompt.submittedPrompt !== undefined
            ? { submittedPrompt: prompt.submittedPrompt }
            : {}),
          images: prompt.images,
          files: prompt.files,
          inputAnnotations: prompt.inputAnnotations,
          optimisticUserMessage: false,
          sessionId: targetSessionId,
          signal: submitAbort.signal,
          onAdmissionStarted: () => {
            admissionStarted = true;
          },
        })
        .then(async (result) => {
          if (submitAbortControllersRef.current.get(localId) === submitAbort) {
            submitAbortControllersRef.current.delete(localId);
          }
          if (
            !isCurrentOwnerTokenRef.current(ownerToken) ||
            latestSessionIdRef.current !== targetSessionId
          ) {
            return;
          }
          if (result.removedAfterAbort) {
            pendingStartedByPromptIdRef.current.delete(result.promptId);
            appendedBeforeResponsePromptIdsRef.current.delete(result.promptId);
            removedBeforeResponsePromptIdsRef.current.delete(result.promptId);
            completedPromptIdsRef.current.delete(result.promptId);
            completedPromptIdOrderRef.current =
              completedPromptIdOrderRef.current.filter(
                (promptId) => promptId !== result.promptId,
              );
            const next = queuedPromptsRef.current.filter(
              (item) => item.id !== localId,
            );
            queuedPromptsRef.current = next;
            setQueuedPrompts(next);
            return;
          }
          // 【補足】submitPrompt() の応答より先に届いていたイベントの記録を取り出す（delete は削除できたら true）。
          // 応答前に開始済み/エコー済み/削除済み/決着済みのどれだったかで、以下の処理を分岐する。
          const startedBeforeResponse =
            pendingStartedByPromptIdRef.current.delete(result.promptId);
          const appendedBeforeResponse =
            appendedBeforeResponsePromptIdsRef.current.delete(result.promptId);
          const removedBeforeResponse =
            removedBeforeResponsePromptIdsRef.current.delete(result.promptId);
          const settledBeforeResponse = completedPromptIdsRef.current.delete(
            result.promptId,
          );
          if (settledBeforeResponse) {
            completedPromptIdOrderRef.current =
              completedPromptIdOrderRef.current.filter(
                (promptId) => promptId !== result.promptId,
              );
          }
          if (removedBeforeResponse && !startedBeforeResponse) {
            const next = queuedPromptsRef.current.filter(
              (item) => item.id !== localId,
            );
            queuedPromptsRef.current = next;
            setQueuedPrompts(next);
            return;
          }
          let localMessageAppended = appendedBeforeResponse;
          if (
            !localMessageAppended &&
            (startedBeforeResponse || settledBeforeResponse)
          ) {
            appendLocalQueuedPrompt(prompt, result.promptId);
            localMessageAppended = true;
          }
          prompt.onAdmitted?.();
          if (settledBeforeResponse) {
            const next = queuedPromptsRef.current.filter(
              (item) => item.id !== localId,
            );
            queuedPromptsRef.current = next;
            setQueuedPrompts(next);
            prompt.onComplete?.();
            displayedServerPromptIdsRef.current.delete(result.promptId);
            return;
          }
          // Not gated on the client's activity mirror: it lags the daemon
          // state this confirmation exists to correct.
          // クライアント側のアクティビティのミラーには依存しない: ミラーは、この確認が正そうとしている
          // デーモンの状態より遅れているからである。
          if (prompt.resubmittedAfterIdleRejection && !localMessageAppended) {
            // The row can be cleared while this await is open, and a started
            // event carries only rendered text — no attachments and no
            // annotation chips — so keep the payload under the id the daemon
            // returned until something echoes it.
            // この await の間に行が消去されうるし、開始イベントは描画テキストしか運ばない（添付も注釈チップも無い）。
            // そのため、何かがエコーするまでデーモンが返した ID の下にペイロードを保持しておく。
            if (eventCannotReproducePayload(prompt)) {
              pendingEchoByPromptIdRef.current.set(result.promptId, prompt);
              while (pendingEchoByPromptIdRef.current.size > 200) {
                const oldest = pendingEchoByPromptIdRef.current
                  .keys()
                  .next().value;
                if (typeof oldest !== 'string') break;
                pendingEchoByPromptIdRef.current.delete(oldest);
              }
            }
            // A refresh waits out an older same-session flight rather than
            // racing it, but the single tracked slot cannot guarantee that:
            // a dispatch for another session leaves the older flight
            // untracked. The fence is therefore what matters here — its
            // default anchor refuses to join a GET dispatched before this
            // call, which would read a queue that cannot list the prompt and
            // confirm a wrong verdict.
            // The UI-side writes stay behind the sequence fence inside
            // `refreshPendingPrompts`.
            // リフレッシュは同じセッションの古いリクエストと競合せずにそれが終わるのを待つが、追跡用の枠が 1 つしか
            // 無いのでそれは保証されない: 別セッション向けの送信があると古いリクエストは追跡されなくなる。したがって
            // ここで重要なのは柵の方である。その既定の基準点は、この呼び出しより前に送られた GET への相乗りを拒否する。
            // そうした GET はこのプロンプトを載せられないキューを読み、誤った判定を確定させてしまうからである。
            // UI 側への書き込みは `refreshPendingPrompts` 内の通番の柵の内側にとどまる。
            const refresh = await refreshPendingPrompts(targetSessionId);
            // The started handler may have echoed this message while the
            // snapshot was in flight, and a terminal event in the same window
            // clears the displayed-id dedupe, so re-read its flag instead of
            // trusting the one consumed before the await.
            // スナップショットの取得中に開始ハンドラーがこのメッセージをエコーした可能性があり、同じ間に届いた終端
            // イベントは表示済み ID による重複除去をクリアする。そのため await の前に消費したフラグを信用せず、読み直す。
            if (
              appendedBeforeResponsePromptIdsRef.current.delete(result.promptId)
            ) {
              localMessageAppended = true;
            }
            // A row with attachments is still unbound while this snapshot is
            // applied, and that state suppresses materializing every other
            // queued prompt in it, so this is not the body's sync: let the
            // `.finally` refresh re-apply the snapshot once the row stops
            // being an unbound attachment submission — whether it bound,
            // echoed and dropped, or was removed.
            // このスナップショットを適用する時点では添付付きの行はまだ未紐づけであり、その状態は中の他のキュー済み
            // プロンプトの実体化をすべて抑止する。したがってこれは本体の同期にはならない: 行が未紐づけの添付付き送信で
            // なくなった後（紐づいた、エコーされて除去された、削除された のいずれでも）に、`.finally` のリフレッシュで
            // スナップショットを再適用させる。
            refreshedInBody =
              refresh.status === 'refreshed' &&
              (prompt.images?.length ?? 0) === 0 &&
              (prompt.files?.length ?? 0) === 0;
            if (
              !isCurrentOwnerTokenRef.current(ownerToken) ||
              latestSessionIdRef.current !== targetSessionId
            ) {
              return;
            }
            const localRowExists = queuedPromptsRef.current.some(
              (item) => item.id === localId,
            );
            // A start or completion that beat the snapshot wins over it:
            // stamping the id here would mark a running prompt queued, and
            // its Remove would abort the turn.
            // スナップショットより先に届いた開始や完了の方を優先する: ここで ID を刻むと実行中のプロンプトを
            // キュー済みと印付けてしまい、その「削除」がターンを中断してしまう。
            const startedSinceSnapshot =
              displayedServerPromptIdsRef.current.has(result.promptId) ||
              pendingStartedByPromptIdRef.current.has(result.promptId) ||
              completedPromptIdsRef.current.has(result.promptId);
            if (!localRowExists) {
              if (syncClaimedSubmittingRowIdsRef.current.delete(localId)) {
                // The confirming sync attributed this row to an
                // already-displayed prompt with the same rendered text and
                // dropped it — nothing was cleared, so the admitted prompt
                // stays. The row a later snapshot materializes for it is
                // summary-only and cannot echo, so the started event's
                // source is the payload this body still holds: stash it
                // under the daemon's id.
                // 確認用の同期処理が、この行を同じ描画テキストを持つ表示済みのプロンプトに帰属させて取り除いた。
                // 何も消去されていないので、受理されたプロンプトは残る。後のスナップショットがこれに対して実体化する行は
                // summary-only でエコーできないので、開始イベントの情報源はこの本体がまだ持つペイロードになる:
                // それをデーモンの ID の下に退避する。
                pendingEchoByPromptIdRef.current.set(result.promptId, prompt);
                while (pendingEchoByPromptIdRef.current.size > 200) {
                  const oldestClaimEcho = pendingEchoByPromptIdRef.current
                    .keys()
                    .next().value;
                  if (typeof oldestClaimEcho !== 'string') break;
                  pendingEchoByPromptIdRef.current.delete(oldestClaimEcho);
                }
                if (prompt.onComplete) {
                  settleCompletionCallback(result.promptId, prompt.onComplete);
                }
                return;
              }
              // removePendingPrompt aborts a prompt the daemon already runs,
              // and a snapshot that never arrived proves nothing, so only a
              // snapshot listing the prompt as still queued licenses removing
              // it; the started event echoes it in every other case.
              // removePendingPrompt はデーモンが既に実行しているプロンプトを中断してしまい、届かなかったスナップショットは
              // 何も証明しない。そのため、プロンプトがまだキュー済みだと載せているスナップショットがある場合にだけ削除してよい。
              // それ以外のすべての場合は、開始イベントがそれをエコーする。
              const snapshotState =
                refresh.status === 'refreshed'
                  ? refresh.pendingPrompts.find(
                      (p) => p.promptId === result.promptId,
                    )?.state
                  : undefined;
              if (
                snapshotState !== 'queued' ||
                settledServerPromptIdsRef.current.has(result.promptId) ||
                startedSinceSnapshot
              ) {
                // The started event's own echo is suppressed whenever an
                // unrelated unbound submission is in flight, and the park
                // that records the suppression has no other consumer on this
                // path — echo from the copy this body still holds.
                // 無関係な未紐づけ送信が処理中のときは開始イベント自身のエコーが抑止され、その抑止を記録した保留には
                // この経路で他に消費者がいない: この本体がまだ持っているコピーからエコーする。
                if (
                  !localMessageAppended &&
                  !displayedServerPromptIdsRef.current.has(result.promptId) &&
                  pendingStartedByPromptIdRef.current.delete(result.promptId)
                ) {
                  appendLocalQueuedPrompt(prompt, result.promptId);
                  localMessageAppended = true;
                }
                // A started event carries only rendered text, which loses
                // attachments and annotation chips, so echo from the copy this
                // body still holds when the snapshot says the daemon is
                // already running it. A settle inside this window clears the
                // displayed marker the echo would otherwise be idempotent
                // against, and an echo sourced from a bound row writes no
                // re-read marker for this body — so the settled set is the
                // only term that can still see it.
                // 開始イベントは描画テキストしか運ばず、添付と注釈チップが失われる。そのため、スナップショットが
                // デーモンは既にそれを実行中だと示している場合は、この本体がまだ持つコピーからエコーする。この間に起きた
                // 決着は、エコーの冪等性の根拠となる表示済みマーカーを消してしまい、紐づいた行から作ったエコーは
                // この本体向けの読み直し用マーカーを書かない。そのため、それをまだ検出できるのは決着済み集合だけである。
                if (
                  snapshotState === 'running' &&
                  !localMessageAppended &&
                  !settledServerPromptIdsRef.current.has(result.promptId) &&
                  eventCannotReproducePayload(prompt)
                ) {
                  appendLocalQueuedPrompt(prompt, result.promptId);
                }
                if (
                  snapshotState === undefined &&
                  !displayedServerPromptIdsRef.current.has(result.promptId)
                ) {
                  // The user cleared this row and nothing on hand says what
                  // the daemon is doing with it — either no snapshot arrived,
                  // or the one that did no longer lists the prompt — so hand
                  // the clear to the next snapshot instead of dropping it:
                  // otherwise the message the user cancelled reappears in the
                  // queue and still runs. A snapshot that already dropped the
                  // prompt resolves the entry on its next pass.
                  // ユーザーがこの行を消去したが、デーモンがそれをどう扱っているかを示す情報が手元に無い（スナップショットが
                  // 届かなかった、または届いたものにもうプロンプトが無かった）。そこで消去を捨てずに次のスナップショットへ託す:
                  // さもないと、ユーザーが取り消したメッセージがキューに再び現れ、実行されてしまう。既にプロンプトを
                  // 落としたスナップショットであれば、次の処理でその項目は解決される。
                  clearedUnconfirmedPromptIdsRef.current.set(
                    result.promptId,
                    refreshRequestSeqRef.current,
                  );
                  // Guarantee a later pass exists to apply it: the anchor
                  // above makes any flight already in flight skip this entry,
                  // and the `.finally` refresh is what dispatches a newer one.
                  // それを適用する後続の処理が必ず存在するようにする: 上の基準点により既に処理中のリクエストはこの項目を
                  // 飛ばすので、より新しいリクエストを送り出すのは `.finally` のリフレッシュである。
                  refreshedInBody = false;
                }
                // The confirming sync may already have materialized a row for
                // the prompt the user cleared — drop it rather than resurrect
                // the cleared draft, unless an action is pending on that row.
                // 確認用の同期処理が、ユーザーが消去したプロンプトの行を既に実体化しているかもしれない。消去した下書きを
                // 復活させるのではなく、その行を削除する（その行に保留中の操作がある場合を除く）。
                const remaining = queuedPromptsRef.current.filter(
                  (item) =>
                    item.isEditing ||
                    item.isRemoving ||
                    item.serverPromptId !== result.promptId,
                );
                if (remaining.length !== queuedPromptsRef.current.length) {
                  queuedPromptsRef.current = remaining;
                  setQueuedPrompts(remaining);
                }
                if (prompt.onComplete) {
                  settleCompletionCallback(result.promptId, prompt.onComplete);
                }
                return;
              }
              if (removingServerPromptIdsRef.current.has(result.promptId)) {
                // A delete or edit action already owns this removal; its own
                // refresh settles the rows.
                // 削除または編集の操作が既にこの削除を担っている。その操作自身のリフレッシュが行を整理する。
                if (prompt.onComplete) {
                  settleCompletionCallback(result.promptId, prompt.onComplete);
                }
                return;
              }
              removingServerPromptIdsRef.current.add(result.promptId);
              // The echo stash survives the DELETE: if the removal fails and
              // the daemon goes on to start the prompt, the started event can
              // only render '[image]' — the stash is the payload's last copy.
              // It is deleted below once the removal is confirmed.
              // The confirming sync above may have materialized a row for the
              // prompt the user already cleared; drop it before the DELETE,
              // unless an action is already pending on that row.
              // エコー用の退避データは DELETE の後も残す: 削除が失敗してデーモンがプロンプトを開始した場合、開始イベントは
              // '[image]' としか描画できず、退避データがペイロードの最後のコピーになるからである。削除が確認されたら
              // 下で削除する。上の確認用同期処理が、ユーザーが既に消去したプロンプトの行を実体化しているかもしれない。
              // DELETE の前にそれを削除する（その行に既に保留中の操作がある場合を除く）。
              const next = queuedPromptsRef.current.filter(
                (item) =>
                  item.isEditing ||
                  item.isRemoving ||
                  item.serverPromptId !== result.promptId,
              );
              queuedPromptsRef.current = next;
              setQueuedPrompts(next);
              sessionActions
                .removePendingPrompt(result.promptId, {
                  sessionId: targetSessionId,
                })
                .then(
                  (removeResult) => removeResult.removed,
                  () => false,
                )
                // Clearing the flag before acting on the outcome matters: a
                // re-sync that runs while the id is still marked as being
                // removed skips the very prompt a failed removal left behind.
                // 結果に応じて処理する前にフラグを消すことが重要: ID がまだ削除中と印付けられている間に走る再同期は、
                // 失敗した削除が残したまさにそのプロンプトを飛ばしてしまう。
                .finally(() => {
                  removingServerPromptIdsRef.current.delete(result.promptId);
                })
                .then((removed) => {
                  if (removed) {
                    startedDuringRemovalRef.current.delete(result.promptId);
                    pendingEchoByPromptIdRef.current.delete(result.promptId);
                    const next = queuedPromptsRef.current.filter(
                      (item) => item.serverPromptId !== result.promptId,
                    );
                    queuedPromptsRef.current = next;
                    setQueuedPrompts(next);
                  } else {
                    // The removal came back not-removed — the id is absent,
                    // or another client already removed it while the doomed
                    // prompt runs on to settle — so a start may have parked
                    // for a prompt that really did run: the replay echoes
                    // it, and the callback must still be registered or no
                    // terminal event will ever fire it.
                    // 削除が「削除されなかった」として返ってきた（ID が存在しない、または消される予定のプロンプトが決着まで
                    // 実行を続ける間に別クライアントが既に削除した）。したがって本当に実行されたプロンプトの開始イベントが
                    // 保留されているかもしれない: 再生でそれをエコーし、コールバックも登録しておく必要がある。
                    // さもないと、どの終端イベントもそれを発火させない。
                    if (prompt.onComplete) {
                      settleCompletionCallback(
                        result.promptId,
                        prompt.onComplete,
                      );
                    }
                    replayStartedDuringRemoval(result.promptId);
                    void refreshPendingPrompts(targetSessionId);
                  }
                });
              return;
            }
            const bound = queuedPromptsRef.current.find(
              (item) => item.serverPromptId === result.promptId,
            );
            if (bound?.serverState === 'queued') {
              if (bound.id !== localId) {
                // The sync materialized its own row for this prompt, so this
                // body's duplicate has to go. That row is summary-only and
                // cannot echo, so the started event's source is the payload
                // this body still holds: stash it under the daemon's id.
                // 同期処理がこのプロンプトに対して独自の行を実体化したので、この本体の重複行は消さなければならない。
                // その行は summary-only でエコーできないので、開始イベントの情報源はこの本体がまだ持つペイロードになる:
                // それをデーモンの ID の下に退避する。
                pendingEchoByPromptIdRef.current.set(result.promptId, prompt);
                while (pendingEchoByPromptIdRef.current.size > 200) {
                  const oldestDuplicateEcho = pendingEchoByPromptIdRef.current
                    .keys()
                    .next().value;
                  if (typeof oldestDuplicateEcho !== 'string') break;
                  pendingEchoByPromptIdRef.current.delete(oldestDuplicateEcho);
                }
                const next = queuedPromptsRef.current.filter(
                  (item) => item.id !== localId,
                );
                queuedPromptsRef.current = next;
                setQueuedPrompts(next);
              }
              if (prompt.onComplete) {
                settleCompletionCallback(result.promptId, prompt.onComplete);
              }
              return;
            }
            // The daemon returned this prompt id for this very row, so binding
            // to it is not a guess: the started event corrects the state label
            // when it lands, while an unbound row can be neither echoed, nor
            // cleared against the daemon, nor deleted by the user.
            // デーモンはまさにこの行に対してこのプロンプト ID を返したので、それに紐づけるのは推測ではない: 状態ラベルは
            // 開始イベントが届いたときに修正される。一方、未紐づけの行はエコーも、デーモンに対する消去も、
            // ユーザーによる削除もできない。
            const bindRowToPrompt = () => {
              const next = queuedPromptsRef.current.map((item) =>
                item.id === localId
                  ? {
                      ...item,
                      serverPromptId: result.promptId,
                      serverState: 'queued' as const,
                      boundAtSeq: refreshRequestSeqRef.current,
                    }
                  : item,
              );
              queuedPromptsRef.current = next;
              setQueuedPrompts(next);
              if (prompt.onComplete) {
                settleCompletionCallback(result.promptId, prompt.onComplete);
              }
            };
            // A start whose raw-text echo was suppressed (an identical
            // unbound submission was in flight) parked the message, and the
            // settle's own consume defers to this body while it is in
            // flight — so this body is the last echo path. Consume the park
            // here, before the settled arms below drop the row in silence.
            // 本文そのままのエコーが抑止された開始（同一の未紐づけ送信が処理中だった）はメッセージを保留しており、
            // 決着時の消費はこの本体が処理中の間はこれに譲る。つまりこの本体が最後のエコー経路である。
            // 下の決着済み分岐が黙って行を削除する前に、ここで保留を消費する。
            if (
              !localMessageAppended &&
              !displayedServerPromptIdsRef.current.has(result.promptId) &&
              pendingStartedByPromptIdRef.current.delete(result.promptId)
            ) {
              appendLocalQueuedPrompt(prompt, result.promptId);
              localMessageAppended = true;
            }
            if (refresh.status !== 'refreshed') {
              // A settle that beat the snapshot wins over it: the message
              // already ran (and the settle cleared the echo guard), so the
              // row drops without a second echo.
              // スナップショットより先に届いた決着の方を優先する: メッセージは既に実行され（決着がエコーのガードを
              // 消している）ので、行は 2 回目のエコー無しで削除する。
              const settled =
                settledServerPromptIdsRef.current.has(result.promptId) ||
                completedPromptIdsRef.current.has(result.promptId);
              const startedOrCompleted =
                settled ||
                displayedServerPromptIdsRef.current.has(result.promptId) ||
                pendingStartedByPromptIdRef.current.has(result.promptId);
              if (startedOrCompleted) {
                // No echo here: a settle means the message already ran and
                // the settle cleared the displayed guard, and a start is
                // either already echoed (displayed) or was consumed by the
                // park consume above — this arm only drops the row.
                // ここではエコーしない: 決着はメッセージが既に実行され、決着が表示済みガードを消したことを意味し、
                // 開始は既にエコー済み（表示済み）か、上の保留の消費で消費されている。この分岐は行を削除するだけである。
                const next = queuedPromptsRef.current.filter(
                  (item) => item.id !== localId,
                );
                queuedPromptsRef.current = next;
                setQueuedPrompts(next);
                if (prompt.onComplete) {
                  settleCompletionCallback(result.promptId, prompt.onComplete);
                }
              } else {
                returnedUnboundPromptIdsRef.current.set(
                  result.promptId,
                  localId,
                );
                if (prompt.onComplete) {
                  // The daemon already holds the prompt, so its callback
                  // must be registered now or no terminal event will ever
                  // fire it.
                  // デーモンは既にプロンプトを保持しているので、今ここでコールバックを登録しなければ、
                  // どの終端イベントもそれを発火させない。
                  settleCompletionCallback(result.promptId, prompt.onComplete);
                }
              }
              return;
            }
            // A settle or removal that beat the confirmation snapshot wins
            // over it: the sync treats both markers as authoritative, and
            // stamping the id here would leave a sticky row the next sync
            // destroys — and the fall-through below would re-echo a message
            // that never ran.
            // 確認用スナップショットより先に届いた決着や削除の方を優先する: 同期処理は両方のマーカーを権威あるものとして
            // 扱うので、ここで ID を刻むと次の同期が壊す粘着行が残り、さらに下のフォールスルーが一度も実行されていない
            // メッセージを再エコーしてしまう。
            const settledOrRemoving =
              settledServerPromptIdsRef.current.has(result.promptId) ||
              removingServerPromptIdsRef.current.has(result.promptId);
            if (bound === undefined && settledOrRemoving) {
              const next = queuedPromptsRef.current.filter(
                (item) => item.id !== localId,
              );
              queuedPromptsRef.current = next;
              setQueuedPrompts(next);
              if (prompt.onComplete) {
                settleCompletionCallback(result.promptId, prompt.onComplete);
              }
              return;
            }
            // Bind by the id the daemon returned, not by rendered text:
            // identical resubmissions carrying attachments suppress both the
            // text binding and the materialization, and the fall-through
            // below echoes a message the daemon still holds queued. The
            // settled-or-removing case already returned above.
            // 描画テキストではなく、デーモンが返した ID で紐づける: 添付付きの同一の再送信は、テキストによる紐づけと
            // 実体化の両方を抑止し、下のフォールスルーはデーモンがまだキュー済みとして保持しているメッセージを
            // エコーしてしまう。決着済みまたは削除中のケースは既に上で return している。
            const queuedInSnapshot =
              !startedSinceSnapshot &&
              refresh.pendingPrompts.some(
                (p) => p.promptId === result.promptId && p.state === 'queued',
              );
            if (bound === undefined && queuedInSnapshot) {
              bindRowToPrompt();
              return;
            }
          }
          // 【補足】セッションがアイドル（すぐ実行される）か、アイドル拒否後の再送信なら、エコーしてキュー行を消す。
          // 実行中のセッションでは、以下で行をサーバー側 ID に紐づけてキュー待ちとして表示し続ける。
          if (
            !latestSessionActiveRef.current ||
            prompt.resubmittedAfterIdleRejection
          ) {
            if (!localMessageAppended) {
              appendLocalQueuedPrompt(prompt, result.promptId);
            }
            const next = queuedPromptsRef.current.filter(
              (prompt) => prompt.id !== localId,
            );
            queuedPromptsRef.current = next;
            setQueuedPrompts(next);
            if (prompt.onComplete) {
              settleCompletionCallback(result.promptId, prompt.onComplete);
            }
            return;
          }
          const current = queuedPromptsRef.current;
          const idx = current.findIndex((p) => p.id === localId);
          if (idx === -1) {
            if (syncClaimedSubmittingRowIdsRef.current.delete(localId)) {
              // The confirming sync attributed this row to an
              // already-displayed prompt with the same rendered text and
              // dropped it — nothing was cleared, so the admitted prompt
              // stays. The row the next snapshot materializes for it is
              // summary-only and cannot echo, so the started event's source
              // is the payload this body still holds: stash it under the
              // daemon's id. The `.finally` below issues this path's only
              // refresh.
              // 確認用の同期処理が、この行を同じ描画テキストを持つ表示済みのプロンプトに帰属させて取り除いた。
              // 何も消去されていないので、受理されたプロンプトは残る。次のスナップショットがこれに対して実体化する行は
              // summary-only でエコーできないので、開始イベントの情報源はこの本体がまだ持つペイロードになる:
              // それをデーモンの ID の下に退避する。この経路で唯一のリフレッシュは下の `.finally` が発行する。
              pendingEchoByPromptIdRef.current.set(result.promptId, prompt);
              while (pendingEchoByPromptIdRef.current.size > 200) {
                const oldestClaimEcho = pendingEchoByPromptIdRef.current
                  .keys()
                  .next().value;
                if (typeof oldestClaimEcho !== 'string') break;
                pendingEchoByPromptIdRef.current.delete(oldestClaimEcho);
              }
              if (prompt.onComplete) {
                settleCompletionCallback(result.promptId, prompt.onComplete);
              }
              return;
            }
            // The row can also be gone because the prompt already ran: a
            // sync bound it and the started event's echo dropped the bound
            // row, leaving no marker this body consumes. Client-side
            // evidence of a start or settle licenses no cancellation — the
            // DELETE would abort a live turn.
            // プロンプトが既に実行されたために行が消えていることもある: 同期処理がそれを紐づけ、開始イベントのエコーが
            // 紐づいた行を削除し、この本体が消費するマーカーが残らなかった場合である。開始や決着のクライアント側の証拠が
            // あれば取消は許されない: DELETE は実行中のターンを中断してしまう。
            if (
              displayedServerPromptIdsRef.current.has(result.promptId) ||
              settledServerPromptIdsRef.current.has(result.promptId) ||
              pendingStartedByPromptIdRef.current.has(result.promptId) ||
              completedPromptIdsRef.current.has(result.promptId)
            ) {
              if (prompt.onComplete) {
                settleCompletionCallback(result.promptId, prompt.onComplete);
              }
              return;
            }
            // The removal can still come back not-removed — the id may be
            // absent, or already removed by another client while the doomed
            // prompt runs on to settle — and the started event carries only
            // rendered text, so keep the payload under the daemon's id until
            // the outcome: a failed removal replays the echo from here
            // instead of dropping to the placeholder.
            // 削除はまだ「削除されなかった」として返ってくる可能性があり（ID が存在しない、または消される予定の
            // プロンプトが決着まで実行を続ける間に別クライアントが既に削除した）、開始イベントは描画テキストしか運ばない。
            // そこで結果が出るまでデーモンの ID の下にペイロードを保持しておく: 削除が失敗したら、プレースホルダーに
            // 落とさずここからエコーを再生する。
            if (eventCannotReproducePayload(prompt)) {
              pendingEchoByPromptIdRef.current.set(result.promptId, prompt);
              while (pendingEchoByPromptIdRef.current.size > 200) {
                const oldestEcho = pendingEchoByPromptIdRef.current
                  .keys()
                  .next().value;
                if (typeof oldestEcho !== 'string') break;
                pendingEchoByPromptIdRef.current.delete(oldestEcho);
              }
            }
            // The removal owns the prompt from here: a start landing inside
            // the DELETE flight must park like every sibling removal path,
            // so the outcome — not the event — decides whether it echoes.
            // ここからは削除処理がプロンプトを担う: DELETE の処理中に届いた開始イベントは、他の削除経路と同様に
            // 保留されなければならない。エコーするかどうかを決めるのはイベントではなく削除の結果である。
            removingServerPromptIdsRef.current.add(result.promptId);
            sessionActions
              .removePendingPrompt(result.promptId, {
                sessionId: targetSessionId,
              })
              .then(
                (removeResult) => removeResult.removed,
                () => false,
              )
              // Clearing the flag before acting on the outcome matters: a
              // re-sync that runs while the id is still marked as being
              // removed skips the very prompt a failed removal left behind.
              // 結果に応じて処理する前にフラグを消すことが重要: ID がまだ削除中と印付けられている間に走る再同期は、
              // 失敗した削除が残したまさにそのプロンプトを飛ばしてしまう。
              .finally(() => {
                removingServerPromptIdsRef.current.delete(result.promptId);
              })
              .then((removed) => {
                if (removed) {
                  // The daemon confirmed the removal: the prompt never ran
                  // to completion, so the parked start and the stashed
                  // payload are both dead weight.
                  // デーモンが削除を確認した: プロンプトは完了まで実行されなかったので、保留した開始イベントも
                  // 退避したペイロードも不要になる。
                  startedDuringRemovalRef.current.delete(result.promptId);
                  pendingEchoByPromptIdRef.current.delete(result.promptId);
                } else {
                  // The removal came back not-removed — the id is absent, or
                  // already removed by another client while the doomed
                  // prompt runs on to settle — so a start may have parked
                  // for a prompt that really did run: replay it, and
                  // register the callback either way, since no terminal
                  // event fires a callback that was never registered. The
                  // success arm stays silent — a removed prompt is a
                  // cancellation.
                  // 削除が「削除されなかった」として返ってきた（ID が存在しない、または消される予定のプロンプトが決着まで
                  // 実行を続ける間に別クライアントが既に削除した）。したがって本当に実行されたプロンプトの開始イベントが
                  // 保留されているかもしれない: それを再生し、どちらにせよコールバックを登録する。登録されていない
                  // コールバックはどの終端イベントも発火させないからである。成功の分岐は何もしない: 削除されたプロンプトは取消である。
                  if (prompt.onComplete) {
                    settleCompletionCallback(
                      result.promptId,
                      prompt.onComplete,
                    );
                  }
                  replayStartedDuringRemoval(result.promptId);
                  void refreshPendingPrompts(targetSessionId);
                }
              });
            return;
          }
          // 【補足】実行中のセッションで受理された通常のケース: ローカル行をサーバー側 ID に紐づけ、
          // キュー待ち（queued）として表示を続ける。boundAtSeq には紐づけ時点の取得通番を記録する。
          const updated = [...current];
          const localPrompt = updated[idx]!;
          updated[idx] = {
            ...localPrompt,
            serverPromptId: result.promptId,
            serverState: 'queued',
            boundAtSeq: refreshRequestSeqRef.current,
          };
          queuedPromptsRef.current = updated;
          setQueuedPrompts(updated);
          if (prompt.onComplete) {
            settleCompletionCallback(result.promptId, prompt.onComplete);
          }
        })
        .catch((error: unknown) => {
          // 【補足】送信失敗時の処理: 必要なら保留された開始イベントからエコーし、行を除去し、
          // 受理が始まっていなければエディタへ本文を戻し、エラーを報告する。
          if (submitAbortControllersRef.current.get(localId) === submitAbort) {
            submitAbortControllersRef.current.delete(localId);
          }
          if (
            !isCurrentOwnerTokenRef.current(ownerToken) ||
            latestSessionIdRef.current !== targetSessionId
          ) {
            return;
          }
          // A row the confirming sync claimed for an already-displayed
          // prompt is gone without any user cancellation; the failure path
          // still owns it when nothing reached the daemon, or the draft
          // would vanish with no error. Once admission started the daemon
          // may already hold and echo the prompt, so a transport failure
          // past that point must not report a false queue failure.
          // 確認用の同期処理が表示済みのプロンプトのために引き取った行は、ユーザーの取消無しに消えている。
          // デーモンに何も届いていなければ失敗経路がまだそれを担う。さもないと下書きがエラーも出さずに消えてしまう。
          // 受理が始まった後はデーモンが既にプロンプトを保持してエコーしているかもしれないので、それ以降の
          // 通信失敗で誤ったキュー失敗を報告してはならない。
          const syncClaimed =
            syncClaimedSubmittingRowIdsRef.current.delete(localId);
          if (
            !(syncClaimed && !admissionStarted) &&
            !queuedPromptsRef.current.some((p) => p.id === localId)
          ) {
            return;
          }
          // A start that arrived while this row was in flight parked its
          // rendering and echoed nothing: an attachment row is invisible to
          // the text matcher, so ambiguity degraded the echo to silence.
          // This body is the only holder of that payload, so echo from here
          // before the row goes — the settle's last chance refuses the
          // placeholder such a payload renders as. Admission must have
          // started, or the daemon never received this message and the park
          // belongs to some other prompt that merely renders alike. Only a
          // park that named this row as the single
          // candidate may be consumed: two messages that render alike stay
          // silent rather than guess. A row the user already cleared took
          // the early return above, so this never echoes a cancellation.
          // `onAdmissionStarted` fires just before the POST is dispatched, so
          // it says the request left, not that the daemon took it. A definite
          // rejection is the daemon's own answer — it never accepted this
          // prompt — so any park in flight belongs to some other prompt, and
          // echoing under its id would show a message nobody ran while the
          // real failure went unreported.
          // この行が処理中の間に届いた開始イベントは、その描画を保留して何もエコーしなかった: 添付付きの行はテキスト
          // 照合からは見えないので、曖昧さによりエコーが沈黙に落ちたのである。この本体がそのペイロードの唯一の
          // 保持者なので、行が消える前にここからエコーする（決着時の最後の機会は、そのようなペイロードが描画される
          // プレースホルダーを拒否する）。受理が始まっていなければならない。さもないとデーモンはこのメッセージを
          // 受け取っておらず、保留は単に同じように描画される別のプロンプトのものである。消費してよいのは、この行を
          // 唯一の候補として名指しした保留だけ: 同じように描画される 2 つのメッセージは推測せず沈黙を保つ。ユーザーが
          // 既に消去した行は上の早期 return を通るので、ここで取消がエコーされることはない。
          // `onAdmissionStarted` は POST を送り出す直前に発火するので、それが示すのはリクエストが出発したことであって、
          // デーモンが受け取ったことではない。明確な拒否はデーモン自身の回答であり（このプロンプトを受理していない）、
          // 処理中の保留はすべて別のプロンプトのものである。その ID でエコーすると、誰も実行していないメッセージを
          // 表示しつつ、本当の失敗は報告されないことになる。
          const definitelyRejected =
            error instanceof DaemonHttpError ||
            error instanceof DaemonPendingPromptLimitError;
          let echoedParkId: string | undefined;
          if (admissionStarted && !definitelyRejected) {
            // A text-only payload needs no sole-candidate proof: the parked
            // rendering *is* the message, so a park that renders exactly like
            // this row carries the same text whichever of two identical
            // submissions the daemon started. Without this a text row's park
            // could never be consumed at all — `soleCandidateRowId` is only
            // ever stamped for an attachment row, since a text row that
            // matches uniquely becomes `prompt` and is echoed at event time.
            // テキストだけのペイロードには唯一候補の証明は不要: 保留された描画がメッセージそのものなので、この行と
            // まったく同じに描画される保留は、デーモンが 2 つの同一送信のどちらを開始したにせよ同じ本文を持つ。
            // これが無いとテキスト行の保留は一切消費できない: `soleCandidateRowId` が刻まれるのは添付付きの行だけで、
            // 一意に一致したテキスト行は `prompt` になってイベント時にエコーされるからである。
            const textOnly = !eventCannotReproducePayload(prompt);
            const ownedParks: string[] = [];
            pendingStartedByPromptIdRef.current.forEach((park, parkedId) => {
              if (
                park.soleCandidateRowId === localId ||
                (textOnly &&
                  park.soleCandidateRowId === undefined &&
                  pendingPromptTextsMatch(prompt.text, park.text))
              )
                ownedParks.push(parkedId);
            });
            if (ownedParks.length === 1) {
              echoedParkId = ownedParks[0];
              pendingStartedByPromptIdRef.current.delete(echoedParkId);
              appendLocalQueuedPrompt(prompt, echoedParkId);
            }
          }
          const next = queuedPromptsRef.current.filter(
            (prompt) => prompt.id !== localId,
          );
          queuedPromptsRef.current = next;
          setQueuedPrompts(next);
          if (
            !admissionStarted &&
            !(error instanceof PromptDispatchBlockedError)
          ) {
            restoreQueuedPromptsToEditor([prompt], targetSessionId);
          }
          // A message now visible in the transcript was admitted and started,
          // so a queue-failure toast beside it would be false — the reason
          // admission-started is distinguished at all.
          // トランスクリプトに今表示されているメッセージは受理され開始されたものなので、その横にキュー失敗の
          // トーストを出すのは誤りになる。受理開始をわざわざ区別しているのはこのためである。
          if (
            echoedParkId === undefined ||
            !displayedServerPromptIdsRef.current.has(echoedParkId)
          ) {
            reportError(error, t('queue.queueFailed'));
          }
        })
        .finally(() => {
          if (
            !refreshedInBody &&
            isCurrentOwnerTokenRef.current(ownerToken) &&
            latestSessionIdRef.current === targetSessionId
          ) {
            void refreshPendingPrompts(targetSessionId);
          }
        });
    },
    [
      appendLocalQueuedPrompt,
      refreshPendingPrompts,
      replayStartedDuringRemoval,
      reportError,
      restoreQueuedPromptsToEditor,
      sessionActions,
      settleCompletionCallback,
      t,
    ],
  );

  /**
   * One link of the serial release chain: hand the daemon a prompt the drain
   * has already stamped `submitting`, but only while it is still ours to send.
   * Shared with `enqueuePrompt`, which appends to a live chain rather than
   * POSTing past it, so both paths carry the same guards.
   *
   * 日本語
   * 直列の解放チェーンの 1 リンク: 排出処理が既に `submitting` を付けたプロンプトを、まだ自分が送るべき
   * ものである間に限りデーモンへ渡す。`enqueuePrompt` と共有しており、そちらは動作中のチェーンを
   * 追い越して POST するのではなく末尾に追加するので、どちらの経路も同じガードを持つ。
   */
  const releaseChainedPrompt = useCallback(
    (prompt: QueuedPrompt, chainOwner: typeof ownerToken): Promise<void> => {
      // Owner changed mid-drain: `submitPrompt` would throw on the session
      // mismatch before POSTing and the `.catch` below would swallow it,
      // dropping the prompt silently. Bail and leave the rows alone — the
      // owner-change effect has already stashed them for the session they
      // were typed in, and touching state here would fight it.
      //
      // The id must stay in `unreleasedPromptIdsRef` on this path. The
      // token is replaced in the render body while the stash is a passive
      // effect flushed after commit, so a link firing in that window would
      // otherwise leave a row that is neither locally held (it is stamped
      // `submitting`) nor unreleased — and the stash drops exactly those.
      // 排出中に所有者が変わった: `submitPrompt` は POST する前にセッション不一致で例外を投げ、下の `.catch` が
      // それを握りつぶすので、プロンプトが黙って失われる。何もせず抜けて行には触らない: 所有者変更の副作用が
      // 既に入力されたセッション用にそれらを退避しており、ここで状態を触るとそれと衝突する。
      //
      // この経路では ID を `unreleasedPromptIdsRef` に残しておかなければならない。トークンは描画本体で
      // 置き換えられる一方、退避はコミット後に実行される受動的な副作用（passive effect）なので、その間に発火した
      // リンクは、ローカル保持でもなく（`submitting` が付いている）未解放でもない行を残してしまい、
      // 退避処理はまさにそうした行を捨ててしまう。
      if (!isCurrentOwnerTokenRef.current(chainOwner)) {
        return Promise.resolve();
      }
      unreleasedPromptIdsRef.current.delete(prompt.id);
      // Every path that removes a stamped row means cancellation: a queue
      // clear mid-drain aborts the in-flight link's controller, but the
      // links still pending have no controller yet, so only the row's
      // absence tells them the user cleared what they were about to POST.
      // 印の付いた行を取り除く経路はすべて取消を意味する: 排出中のキュー消去は処理中のリンクのコントローラーを
      // 中断するが、まだ保留中のリンクにはコントローラーが無いので、行が無いことだけが、POST しようとしていたものを
      // ユーザーが消したことを伝える。
      if (!queuedPromptsRef.current.some((item) => item.id === prompt.id)) {
        return Promise.resolve();
      }
      // Re-check the hold per link, not once for the whole batch: the chain
      // is built synchronously when the hold lifts, but each link runs only
      // after the previous link settles — its admission, plus the confirming
      // snapshot of a row the daemon once refused at idle. A Goal resumed
      // inside that window (or a write block) must stop the remaining links
      // instead of POSTing them against an active Goal — they return to held,
      // and the next inactive transition re-drains them in order.
      // 保持状態はバッチ全体で 1 回ではなく、リンクごとに再確認する: チェーンは保持が解除されたときに同期的に
      // 組み立てられるが、各リンクは前のリンクが決着した後（その受理、さらにデーモンが一度アイドル時に拒否した
      // 行では確認用スナップショットまで）に初めて実行される。その間に Goal が再開された（または書き込みが
      // 禁止された）場合は、残りのリンクを有効な Goal に対して POST せずに止めなければならない。それらは
      // 保持状態に戻り、次に非実行状態へ遷移したときに順番どおり再排出される。
      if (holdQueuedPromptsLocallyRef.current || writeBlockedRef.current) {
        // Inline rather than `setQueuedPromptFlags`: that callback is
        // declared below, so naming it here would read it before its
        // initializer.
        // `setQueuedPromptFlags` を使わずインラインで書いている: そのコールバックは下で宣言されているので、
        // ここで参照すると初期化前に読むことになる（const の一時的デッドゾーン（TDZ））。
        const reverted = queuedPromptsRef.current.map((item) =>
          item.id === prompt.id ? { ...item, serverState: undefined } : item,
        );
        queuedPromptsRef.current = reverted;
        setQueuedPrompts(reverted);
        return Promise.resolve();
      }
      return submitPendingPrompt(prompt).catch(() => undefined);
    },
    [submitPendingPrompt],
  );

  // 【補足】途中挿入として扱っていた行を、通常の保留プロンプト（次のターンで実行）へ切り替える代替処理。
  // 途中挿入の受付が拒否された（例: ターンが既に終わっていた）ときなどに使う。保持中・書き込み禁止なら
  // ローカル保持行に戻し、そうでなければ submitting を付けて submitPendingPrompt() で送信する。
  const fallbackToPendingPrompt = useCallback(
    (id: number) => {
      const deferSubmission =
        writeBlockedRef.current || holdQueuedPromptsLocallyRef.current;
      const current = queuedPromptsRef.current;
      const index = current.findIndex(
        (prompt) => prompt.id === id && prompt.midTurnState !== undefined,
      );
      if (index === -1) return;
      const prompt: QueuedPrompt = {
        ...current[index]!,
        midTurnState: undefined,
        midTurnMessageId: undefined,
        midTurnFailedAction: undefined,
        ...(deferSubmission ? {} : { serverState: 'submitting' as const }),
        isEditing: false,
        isRemoving: false,
      };
      const next = [...current];
      next[index] = prompt;
      queuedPromptsRef.current = next;
      setQueuedPrompts(next);
      if (!deferSubmission) submitPendingPrompt(prompt);
    },
    [submitPendingPrompt],
  );

  // 【補足】入力欄からの送信を受け付ける公開関数（ChatPane.tsx から呼ばれる）。大まかな分岐:
  // A. セッションが実行中で途中挿入が可能なら、添付をアップロードしたうえで enqueueMidTurnMessage() で
  //    実行中のターンへ途中挿入する（失敗時は fallbackToPendingPrompt() で通常キューへ）。
  // B. それ以外で保持すべき（Goal 保持・ネイティブキュー無しで実行中・書き込み禁止）ならローカルに積む。
  // C. そうでなければ submitPendingPrompt() でデーモンのキューへ送る（解放チェーンが動作中なら末尾に連結）。
  // 戻り値 true は「受け付けた」（入力欄をクリアしてよい）ことを示す。
  const enqueuePrompt = useCallback(
    (
      text: string,
      images?: PromptImage[],
      files?: PromptFile[],
      onComplete?: () => void,
      inputAnnotations?: DaemonInputAnnotation[],
      onAdmitted?: () => void,
      submittedPrompt?: string,
    ) => {
      const trimmed = text.trim();
      if (!trimmed && (images?.length ?? 0) === 0 && (files?.length ?? 0) === 0)
        return true;
      const targetSessionId = latestSessionIdRef.current;
      const targetWorkspaceCwd = latestWorkspaceCwdRef.current;
      const ownerToken = ownerTokenRef.current;
      const imageList = images ?? [];
      const fileList = files ?? [];
      const annotated = annotatedFiles(text, inputAnnotations);
      const annotatedFileList = annotated?.paths.map(annotatedFile) ?? [];
      // Mid-turn media needs the daemon-owned id surface AND the daemon's media
      // capability; an image we can't type also keeps the whole message on the
      // next-turn path so the daemon never drops part of the payload.
      // 途中挿入でメディアを送るには、デーモン所有の ID 機能とデーモンのメディア対応の両方が必要。MIME タイプを
      // 特定できない画像がある場合もメッセージ全体を次ターンの経路に残し、デーモンがペイロードの一部を落とさないようにする。
      const canSendMidTurnMedia =
        imageList.length > 0 &&
        canQueryMidTurn &&
        canInjectMidTurnMedia &&
        imageList.every(
          (image) =>
            image.data.length > 0 &&
            image.media_type.startsWith('image/') &&
            image.media_type !== 'image/*',
        );
      const canSendMidTurnFiles =
        fileList.length > 0 && canQueryMidTurn && canInjectMidTurnMedia;
      const canSendMidTurnAnnotatedFiles =
        annotatedFileList.length > 0 &&
        canQueryMidTurn &&
        canInjectMidTurnMedia &&
        workspaceFileActions !== undefined;
      const shouldInsertMidTurn =
        !hostHoldQueuedPromptsRef.current &&
        latestSessionActiveRef.current &&
        (imageList.length === 0 || canSendMidTurnMedia) &&
        (fileList.length === 0 || canSendMidTurnFiles) &&
        annotated !== undefined &&
        (annotatedFileList.length === 0 || canSendMidTurnAnnotatedFiles) &&
        !isCommandPrompt(trimmed);
      // 【補足】途中挿入メッセージの ID はクライアント側で生成する（webui_ + UUID）。デーモンはこの ID で
      // メッセージを識別し、照合・削除・編集に使う。
      const midTurnMessageId =
        shouldInsertMidTurn && canQueryMidTurn
          ? `webui_${randomUUID()}`
          : undefined;

      if (
        shouldInsertMidTurn &&
        canQueryMidTurn &&
        midTurnMessageId &&
        targetSessionId
      ) {
        const targetIsCurrent = () =>
          isCurrentOwnerTokenRef.current(ownerToken) &&
          latestSessionIdRef.current === targetSessionId &&
          latestWorkspaceCwdRef.current === targetWorkspaceCwd;
        // 【補足】pendingAdmission: 受理待ちの途中挿入メッセージ（表示用。注釈ファイルがあれば本文から注釈を除いた形）。
        // restoreAdmission: 失敗時にエディタへ戻すための元の入力（本文・ファイル・注釈をそのまま保持）。
        const pendingAdmission: QueuedPrompt = {
          id: nextQueuedPromptIdRef.current++,
          sessionId: targetSessionId,
          text: annotated?.displayText ?? trimmed,
          ...(imageList.length > 0 ? { images: [...imageList] } : {}),
          ...(fileList.length > 0 || annotatedFileList.length > 0
            ? { files: [...fileList, ...annotatedFileList] }
            : {}),
          midTurnMessageId,
          midTurnState: 'submitting',
          payloadCompleteness:
            annotatedFileList.length > 0 ? 'summary-only' : 'complete',
        };
        pendingMidTurnAdmissionsRef.current.set(midTurnMessageId, {
          prompt: pendingAdmission,
          workspaceCwd: targetWorkspaceCwd,
        });
        const restoreAdmission: QueuedPrompt = {
          ...pendingAdmission,
          text: trimmed,
          files: fileList.length > 0 ? [...fileList] : undefined,
          ...(submittedPrompt !== undefined ? { submittedPrompt } : {}),
          inputAnnotations: inputAnnotations
            ? [...inputAnnotations]
            : undefined,
          payloadCompleteness: 'complete',
        };
        if (
          imageList.length > 0 ||
          fileList.length > 0 ||
          annotatedFileList.length > 0
        ) {
          queuedPromptsRef.current = [
            ...queuedPromptsRef.current,
            pendingAdmission,
          ];
          setQueuedPrompts(queuedPromptsRef.current);
        }
        if (onComplete) {
          settleCompletionCallback(midTurnMessageId, onComplete);
        }
        const abort = midTurnEnqueueAbortRef.current ?? new AbortController();
        midTurnEnqueueAbortRef.current = abort;
        let enqueueStarted = false;
        let enqueueDispatched = false;
        let uploadedAttachmentReferences: DaemonSessionAttachmentReference[] =
          [];
        const removeUploadedAttachments = async () => {
          const removals = await Promise.allSettled(
            uploadedAttachmentReferences.map((reference) =>
              sessionActions.removeAttachment(reference.attachmentId, {
                sessionId: targetSessionId,
              }),
            ),
          );
          uploadedAttachmentReferences = [];
          // A failed compensating delete leaves the refused prompt's bytes
          // in the session attachment store; surface it instead of dropping.
          // A fulfilled `false` — the daemon refused the unlink — counts too,
          // even though it can also mean both copies were already gone.
          // 補償のための削除が失敗すると、拒否されたプロンプトのバイト列がセッションの添付ストアに残ってしまう:
          // 黙って捨てずに表に出す。成功した `false`（デーモンがリンク解除を拒否した）も失敗として数える。
          // それが両方のコピーが既に無かったことを意味する場合もあるにせよ。
          const failedRemoval = removals.find(
            (result) => result.status === 'rejected' || result.value === false,
          );
          // Every sibling report in this chain is gated on still owning the
          // work; a toast about a session the user already left is noise.
          // このチェーン内の他の報告はすべて、まだその作業を所有していることを条件にしている: ユーザーが既に
          // 離れたセッションについてのトーストは雑音にすぎない。
          if (failedRemoval && targetIsCurrent()) {
            const message = t('queue.attachmentCleanupFailed');
            reportError(
              new Error(message, {
                cause:
                  failedRemoval.status === 'rejected'
                    ? failedRemoval.reason
                    : 'removeAttachment returned false',
              }),
              message,
            );
          }
        };
        // Check the caller policy before paying for reads and uploads; the
        // SDK wrapper still re-checks the latest policy at dispatch time.
        // 読み込みやアップロードのコストを払う前に呼び出し側のポリシーを確認する。SDK のラッパーは送り出す時点で
        // 最新のポリシーを改めて確認する。
        // 【補足】Promise.allSettled で画像・ファイル・注釈付きワークスペースファイルを並行アップロードし、
        // 1 つでも失敗したら次の then で例外にする（成功分は uploadedAttachmentReferences に記録して後で削除できるようにする）。
        void Promise.resolve()
          .then(() => {
            const blocked = dispatchPolicyRef.current?.(
              annotated?.displayText ?? trimmed,
            );
            if (blocked !== undefined)
              throw new PromptDispatchBlockedError(blocked);
            return Promise.allSettled([
              ...imageList.map(
                async (image) =>
                  await sessionActions.uploadAttachment(
                    {
                      data: image.data,
                      mimeType: image.media_type,
                    },
                    { signal: abort.signal, sessionId: targetSessionId },
                  ),
              ),
              ...fileList.map(
                async (file) =>
                  await sessionActions.uploadAttachment(
                    {
                      name: file.name,
                      data: file.data,
                      text: file.text,
                      mimeType: file.media_type,
                    },
                    { signal: abort.signal, sessionId: targetSessionId },
                  ),
              ),
              ...annotatedFileList.map(async (file, index) => {
                const filePath = annotated!.paths[index]!;
                const data = await readWorkspaceFileAsBlob(
                  (path, options) =>
                    workspaceFileActions!.readFileBytes(path, options),
                  filePath,
                  file.media_type,
                  {
                    statFile: (path) => workspaceFileActions!.stat(path),
                    isCancelled: () => abort.signal.aborted,
                    maxBytes: MAX_FILE_ATTACHMENT_DATA_BYTES,
                  },
                );
                return await sessionActions.uploadAttachment(
                  {
                    name: file.name,
                    data,
                    mimeType: file.media_type,
                  },
                  { signal: abort.signal, sessionId: targetSessionId },
                );
              }),
            ]);
          })
          .then(async (results) => {
            uploadedAttachmentReferences = results.flatMap((result) =>
              result.status === 'fulfilled' ? [result.value] : [],
            );
            const failure = results.find(
              (result): result is PromiseRejectedResult =>
                result.status === 'rejected',
            );
            if (failure) {
              throw failure.reason;
            }
            if (
              abort.signal.aborted ||
              latestSessionIdRef.current !== targetSessionId ||
              latestWorkspaceCwdRef.current !== targetWorkspaceCwd
            ) {
              throw new DOMException('Session changed', 'AbortError');
            }
            // 【補足】アップロード結果（添付 ID・確定した MIME タイプ・サイズ）をファイル行に反映する。
            // 結果配列は画像→ファイル→注釈ファイルの順なので、先頭の画像件数分を slice で飛ばして対応づける。
            if (fileList.length > 0 || annotatedFileList.length > 0) {
              const sourceFiles = [...fileList, ...annotatedFileList];
              const attachedFiles = uploadedAttachmentReferences
                .slice(imageList.length)
                .map((reference, index) => ({
                  ...sourceFiles[index]!,
                  media_type: reference.mimeType,
                  size: reference.size,
                  attachmentId: reference.attachmentId,
                }));
              const admittedPrompt = {
                ...pendingAdmission,
                ...(attachedFiles.length > 0 ? { files: attachedFiles } : {}),
              };
              pendingMidTurnAdmissionsRef.current.set(midTurnMessageId, {
                prompt: admittedPrompt,
                workspaceCwd: targetWorkspaceCwd,
              });
              queuedPromptsRef.current = queuedPromptsRef.current.map(
                (prompt) =>
                  prompt.midTurnMessageId === midTurnMessageId
                    ? admittedPrompt
                    : prompt,
              );
              setQueuedPrompts(queuedPromptsRef.current);
            }
            // 【補足】ここから途中挿入メッセージの送信開始。enqueueStarted はデーモンに届いた可能性があるかどうかの
            // 目安で、失敗時に添付を削除してよいか・エディタへ戻してよいかの判断に使う。
            enqueueStarted = true;
            return await sessionActions.enqueueMidTurnMessage(
              annotated?.displayText ?? trimmed,
              {
                signal: abort.signal,
                messageId: midTurnMessageId,
                onAdmissionStarted: () => {
                  enqueueDispatched = true;
                },
                ...(uploadedAttachmentReferences.length > 0
                  ? { content: uploadedAttachmentReferences }
                  : {}),
              },
            );
          })
          .then(async (result) => {
            if (!result.accepted) {
              if (!enqueueDispatched) {
                enqueueStarted = false;
                throw new Error('Mid-turn message was not dispatched');
              }
              await removeUploadedAttachments();
              completionCallbacksRef.current.delete(midTurnMessageId);
              pendingMidTurnAdmissionsRef.current.delete(midTurnMessageId);
              const next = queuedPromptsRef.current.filter(
                (prompt) =>
                  prompt.midTurnMessageId !== midTurnMessageId &&
                  prompt.id !== restoreAdmission.id,
              );
              // The daemon rejected the insert outright, so nothing of it is
              // queued server-side. Its idle verdict can precede the UI update;
              // use the ordinary path (or hold it while a Goal runs) in either
              // case instead of dropping it. Keep the UI-idle term beside
              // `reason`: daemons older than that field omit it, and a
              // rejection with another cause can still land after the turn
              // ends.
              // デーモンが挿入をはっきり拒否したので、サーバー側には何もキューされていない。そのアイドル判定は UI の
              // 更新より先に来ることがある。どちらの場合も捨てずに通常の経路を使う（Goal の実行中は保持する）。
              // `reason` と並べて UI 側のアイドル条件も残しておく: そのフィールドより古いデーモンは `reason` を省略するし、
              // 別の理由による拒否がターン終了後に届くこともあるからである。
              if (
                targetIsCurrent() &&
                (result.reason === 'session_idle' ||
                  latestRawStreamingStateRef.current === 'idle')
              ) {
                const shouldHold =
                  holdQueuedPromptsLocallyRef.current ||
                  writeBlockedRef.current;
                const prompt: QueuedPrompt = {
                  ...restoreAdmission,
                  midTurnState: undefined,
                  midTurnMessageId: undefined,
                  ...(shouldHold ? {} : { serverState: 'submitting' as const }),
                  // Provenance rather than state: the daemon has already
                  // refused this message once at idle, so whenever it is
                  // eventually submitted — now, or later when a hold lifts —
                  // its body must confirm against a snapshot instead of
                  // trusting the activity mirror, which another client's
                  // prompt occupying the FIFO can lag.
                  // 状態ではなく由来: デーモンはこのメッセージをアイドル時に一度拒否しているので、最終的に送信されるとき
                  // （今、あるいは保持が解除された後）には、その送信処理本体はアクティビティのミラーを信用せず、
                  // スナップショットと照合して確認しなければならない。ミラーは、FIFO を占有する他クライアントの
                  // プロンプトによって遅れることがあるからである。
                  ...(result.reason === 'session_idle'
                    ? { resubmittedAfterIdleRejection: true }
                    : {}),
                  onComplete,
                  onAdmitted,
                };
                const requeued = [...next, prompt];
                queuedPromptsRef.current = requeued;
                setQueuedPrompts(requeued);
                if (shouldHold) return;
                submitPendingPrompt(prompt);
                return;
              }
              queuedPromptsRef.current = next;
              setQueuedPrompts(next);
              if (!targetIsCurrent()) return;
              await reconcileMidTurnMessages(targetSessionId);
              if (!targetIsCurrent()) return;
              reportError(
                new Error('Daemon rejected mid-turn message'),
                t('queue.queueFailed'),
              );
              return;
            }
            if (targetIsCurrent()) onAdmitted?.();
            const next = queuedPromptsRef.current.filter(
              (prompt) => prompt.midTurnMessageId !== midTurnMessageId,
            );
            queuedPromptsRef.current = next;
            setQueuedPrompts(next);
            if (targetIsCurrent()) {
              await reconcileMidTurnMessages(targetSessionId);
            } else {
              pendingMidTurnAdmissionsRef.current.delete(midTurnMessageId);
              completionCallbacksRef.current.delete(midTurnMessageId);
            }
          })
          .catch(async (error: unknown) => {
            if (error instanceof PromptDispatchBlockedError)
              enqueueStarted = false;
            if (!enqueueStarted) await removeUploadedAttachments();
            if (!targetIsCurrent()) {
              completionCallbacksRef.current.delete(midTurnMessageId);
              const pendingAdmissionStillOwned =
                pendingMidTurnAdmissionsRef.current.delete(midTurnMessageId);
              if (!enqueueStarted) {
                // Nothing reached the daemon, so the draft is still ours to
                // return: restore it to the current editor instead of
                // leaking it across the session switch.
                // デーモンには何も届いていないので、下書きはまだこちらが返すべきもの: セッション切替をまたいで
                // 漏らすのではなく、現在のエディタに戻す。
                if (pendingAdmissionStillOwned) {
                  if (!(error instanceof PromptDispatchBlockedError)) {
                    restoreQueuedPromptsToEditor([restoreAdmission], undefined);
                  }
                  reportError(error, t('queue.queueFailed'));
                }
              }
              // An enqueue already dispatched when the session changed may
              // have reached the daemon: keep the uploaded media (a queued
              // message may reference it) and drop only the admission, so
              // its base64 payload is not pinned until reload and no stale
              // row materializes when returning to the old session.
              // セッションが変わった時点で既に送り出されていた途中挿入はデーモンに届いた可能性がある: アップロード済みの
              // メディアは残し（キュー済みメッセージが参照しているかもしれない）、受理情報だけを捨てる。こうすれば base64 の
              // ペイロードがリロードまでメモリに固定されず、古いセッションに戻ったときに古い行が実体化されることもない。
              return;
            }
            if (!enqueueStarted) {
              completionCallbacksRef.current.delete(midTurnMessageId);
              const pendingAdmissionStillOwned =
                pendingMidTurnAdmissionsRef.current.delete(midTurnMessageId);
              if (!pendingAdmissionStillOwned) return;
              const next = queuedPromptsRef.current.filter(
                (prompt) => prompt.midTurnMessageId !== midTurnMessageId,
              );
              queuedPromptsRef.current = next;
              setQueuedPrompts(next);
              if (!(error instanceof PromptDispatchBlockedError)) {
                restoreQueuedPromptsToEditor(
                  [restoreAdmission],
                  targetSessionId,
                );
              }
              reportError(error, t('queue.queueFailed'));
              return;
            }
            // 【補足】送信は始まったが結果が不明（通信エラー等）: デーモンの状態を照合し、メッセージが
            // 既知（待機中・決着済み・昇格済み）なら成功扱いにし、そうでなければ行を消してエラーを報告する。
            const snapshot = await reconcileMidTurnMessages(targetSessionId);
            if (!targetIsCurrent()) {
              completionCallbacksRef.current.delete(midTurnMessageId);
              pendingMidTurnAdmissionsRef.current.delete(midTurnMessageId);
              return;
            }
            const known =
              snapshot?.messages.some(
                (message) => message.messageId === midTurnMessageId,
              ) === true ||
              snapshot?.settledMessageIds.includes(midTurnMessageId) === true ||
              snapshot?.promotedMessageIds.includes(midTurnMessageId) === true;
            if (known) return;
            if (
              snapshot === undefined &&
              queuedPromptsRef.current.some(
                (prompt) =>
                  (prompt.midTurnMessageId === midTurnMessageId &&
                    prompt.midTurnState === 'queued') ||
                  prompt.serverPromptId === midTurnMessageId,
              )
            ) {
              return;
            }
            completionCallbacksRef.current.delete(midTurnMessageId);
            pendingMidTurnAdmissionsRef.current.delete(midTurnMessageId);
            const next = queuedPromptsRef.current.filter(
              (prompt) => prompt.midTurnMessageId !== midTurnMessageId,
            );
            queuedPromptsRef.current = next;
            setQueuedPrompts(next);
            reportError(error, t('queue.queueFailed'));
          });
        return true;
      }

      // 【補足】ここからは添付の無い（またはクライアント生成 ID を使わない）経路。キュー行を作成し、
      // 保持中ならローカルに積むだけ、途中挿入でなければデーモンのキューへ、途中挿入なら旧方式の
      // enqueueMidTurnMessage()（ID はデーモンが発行）で送る。
      // ネストした三項演算子（a ? b : c ? d : e）で、保持中/途中挿入/通常送信の状態フラグを付け分けている。
      const prompt: QueuedPrompt = {
        ...(submittedPrompt !== undefined ? { submittedPrompt } : {}),
        id: nextQueuedPromptIdRef.current++,
        sessionId: targetSessionId,
        text: trimmed,
        images: images ? [...images] : undefined,
        files: files ? [...files] : undefined,
        inputAnnotations: inputAnnotations ? [...inputAnnotations] : undefined,
        onComplete,
        onAdmitted,
        payloadCompleteness: 'complete',
        ...(holdQueuedPromptsLocallyRef.current
          ? {}
          : shouldInsertMidTurn
            ? {
                midTurnState: 'submitting',
              }
            : { serverState: 'submitting' }),
      };
      queuedPromptsRef.current = [...queuedPromptsRef.current, prompt];
      setQueuedPrompts(queuedPromptsRef.current);

      if (holdQueuedPromptsLocallyRef.current) return true;

      if (!shouldInsertMidTurn) {
        // A drain is still releasing older held prompts: append to its tail
        // rather than POSTing past it. The chain exists because the prompt at
        // its head may await media uploads for seconds; this prompt was typed
        // inside that window — i.e. AFTER the rows still waiting — so sending
        // it now would admit it ahead of them.
        // 排出処理がまだ古い保持プロンプトを放出している: それを追い越して POST するのではなく末尾に連結する。
        // チェーンが存在するのは、先頭のプロンプトがメディアのアップロードで数秒待つことがあるからで、
        // このプロンプトはその間に（つまりまだ待っている行より「後に」）入力されたので、今送るとそれらより先に受理されてしまう。
        const chain = releaseChainRef.current;
        if (chain && isCurrentOwnerTokenRef.current(chain.owner)) {
          // Stamped `submitting` above but not yet POSTed: the same state the
          // chain's own undrained rows are in, so record it as unreleased and
          // an owner change stashes the text instead of losing it.
          // 上で `submitting` を付けたがまだ POST していない: チェーン自身の未排出の行と同じ状態なので、
          // 未解放として記録しておく。そうすれば所有者変更時に本文が失われず退避される。
          unreleasedPromptIdsRef.current.add(prompt.id);
          chain.tail = chain.tail.then(() =>
            releaseChainedPrompt(prompt, chain.owner),
          );
          return true;
        }
        submitPendingPrompt(prompt);
        return true;
      }

      const abort = midTurnEnqueueAbortRef.current ?? new AbortController();
      midTurnEnqueueAbortRef.current = abort;
      void sessionActions
        .enqueueMidTurnMessage(trimmed, {
          signal: abort.signal,
        })
        .then((result) => {
          if (!isCurrentOwnerTokenRef.current(ownerToken)) return;
          const current = queuedPromptsRef.current;
          const index = current.findIndex((item) => item.id === prompt.id);
          if (index === -1) return;
          if (current[index]?.midTurnState === undefined) return;
          if (latestSessionIdRef.current !== targetSessionId) return;
          if (!result.accepted) {
            fallbackToPendingPrompt(prompt.id);
            return;
          }
          if (!latestSessionActiveRef.current) {
            const next = current.filter((item) => item.id !== prompt.id);
            queuedPromptsRef.current = next;
            setQueuedPrompts(next);
            prompt.onAdmitted?.();
            if (prompt.onComplete && result.messageId) {
              settleCompletionCallback(result.messageId, prompt.onComplete);
            }
            return;
          }
          prompt.onAdmitted?.();
          if (prompt.onComplete && result.messageId) {
            settleCompletionCallback(result.messageId, prompt.onComplete);
          }
          const next = [...current];
          next[index] = {
            ...current[index]!,
            midTurnState: 'queued',
            midTurnMessageId: result.messageId,
          };
          queuedPromptsRef.current = next;
          setQueuedPrompts(next);
        })
        .catch(() => {
          if (!isCurrentOwnerTokenRef.current(ownerToken)) return;
          if (latestSessionIdRef.current !== targetSessionId) return;
          fallbackToPendingPrompt(prompt.id);
        });
      return true;
    },
    [
      canInjectMidTurnMedia,
      canQueryMidTurn,
      fallbackToPendingPrompt,
      reconcileMidTurnMessages,
      releaseChainedPrompt,
      reportError,
      restoreQueuedPromptsToEditor,
      sessionActions,
      settleCompletionCallback,
      submitPendingPrompt,
      t,
      workspaceFileActions,
    ],
  );

  // 【補足】デーモンが「途中挿入メッセージを実行中のターンへ注入した」ことを通知するバッチを購読する。
  // 注入されたメッセージの完了コールバックを呼び、removeInjectedFromQueue()（midTurnDedup.ts）で
  // 対応するキュー行を除去し、バッチを消費済みにしてから、デーモンの状態と照合し直す。
  const { batches: midTurnInjectedBatches, consume: consumeMidTurnInjected } =
    useDaemonMidTurnInjected();
  useEffect(() => {
    if (!sessionId || midTurnInjectedBatches.length === 0) return;
    const sessionBatches = midTurnInjectedBatches.filter(
      (batch) => batch.sessionId === sessionId,
    );
    if (sessionBatches.length === 0) return;
    for (const batch of sessionBatches) {
      for (const messageId of batch.messageIds ?? []) {
        pendingMidTurnAdmissionsRef.current.delete(messageId);
        const callback = completionCallbacksRef.current.get(messageId);
        completionCallbacksRef.current.delete(messageId);
        callback?.();
      }
    }
    const current = queuedPromptsRef.current;
    const next = removeInjectedFromQueue(
      current,
      sessionBatches,
      sessionId,
      clientId,
      canQueryMidTurn,
    );
    if (next) {
      const retainedIds = new Set(next.map((prompt) => prompt.id));
      for (const prompt of current) {
        if (!retainedIds.has(prompt.id)) prompt.onComplete?.();
      }
      queuedPromptsRef.current = next;
      setQueuedPrompts(next);
    }
    consumeMidTurnInjected(sessionBatches);
    // Fence an enqueue-time snapshot that may have captured the message before
    // this injection, then confirm the local removal against daemon state.
    // この注入より前にメッセージを捉えた可能性のある、途中挿入時点のスナップショットを柵で無効化し、
    // そのうえでローカルでの除去をデーモンの状態と照合して確認する。
    if (canQueryMidTurn) void reconcileMidTurnMessages(sessionId);
  }, [
    midTurnInjectedBatches,
    sessionId,
    clientId,
    canQueryMidTurn,
    consumeMidTurnInjected,
    reconcileMidTurnMessages,
  ]);

  // 【補足】セッションがアイドルになったとき（かつ書き込み可能なとき）の排出（drain）処理:
  // 1. 途中挿入の照合 API が無い古いデーモンでは、受理済み途中挿入行を（実行に取り込まれたとみなして）消す。
  // 2. 保持すべき状態でなければ、途中挿入の削除/編集に失敗した行を片付ける（編集ならエディタへ戻す）。
  // 3. ローカル保持行を順に submitting にし、解放チェーン（Promise の連鎖）で 1 件ずつ送信する。
  useEffect(() => {
    if (sessionActive || writeBlocked) return;
    if (!canQueryMidTurn) {
      const acceptedIds = new Set(
        queuedPromptsRef.current
          .filter(
            (prompt) =>
              prompt.midTurnState === 'queued' &&
              !prompt.midTurnFailedAction &&
              !prompt.isEditing &&
              !prompt.isRemoving,
          )
          .map((prompt) => prompt.id),
      );
      if (acceptedIds.size > 0) {
        const next = queuedPromptsRef.current.filter(
          (prompt) => !acceptedIds.has(prompt.id),
        );
        queuedPromptsRef.current = next;
        setQueuedPrompts(next);
      }
    }
    if (holdForLocalQueue) return;
    for (const prompt of queuedPromptsRef.current) {
      if (!prompt.midTurnFailedAction) continue;
      const next = queuedPromptsRef.current.filter(
        (item) => item.id !== prompt.id,
      );
      queuedPromptsRef.current = next;
      setQueuedPrompts(next);
      if (prompt.midTurnFailedAction === 'edit') {
        restoreQueuedPromptsToEditor([prompt], prompt.sessionId);
      }
    }
    const localPrompts = queuedPromptsRef.current.filter(
      (prompt) =>
        isLocallyHeldPrompt(prompt) &&
        !prompt.isEditing &&
        !prompt.isRemoving &&
        !prompt.isInserting,
    );
    if (localPrompts.length > 0) {
      const localIds = new Set(localPrompts.map((prompt) => prompt.id));
      const next = queuedPromptsRef.current.map((prompt) =>
        localIds.has(prompt.id)
          ? { ...prompt, serverState: 'submitting' as const }
          : prompt,
      );
      queuedPromptsRef.current = next;
      setQueuedPrompts(next);
      // Release serially: a prompt carrying media awaits its uploads before its
      // admission POST, so firing the whole batch at once lets a later plain
      // prompt overtake it and reach the daemon's queue out of order.
      //
      // The chain is built synchronously, but each link runs only after the
      // previous link settles (its admission, plus the confirming snapshot
      // of a row the daemon once refused at idle), so the session can change
      // mid-drain.
      // Pinned here rather than read per link: the guard has to ask "is this
      // still the owner the chain was built for", not "is there an owner".
      //
      // 日本語
      // 1 件ずつ直列に解放する: メディア付きのプロンプトは受付（admission）の POST の前に
      // アップロード完了を待つため、まとめて一斉に送ると後ろの文字だけのプロンプトが追い越し、
      // デーモンのキューに順不同で届いてしまう。
      //
      // チェーン（Promise の連鎖）自体は同期的に組み立てるが、各リンクは前のリンクが
      // 決着（受付の完了と、アイドル時に一度拒否された行なら確認用スナップショットの取得）
      // してから実行される。そのため排出の途中でセッションが変わりうる。
      // オーナーはリンクごとに読むのではなくここで固定する: ガードが問うべきは
      // 「オーナーがいるか」ではなく「このチェーンを組んだ時点のオーナーのままか」だから。
      // 【補足】ownerTokenRef はワークスペース/セッションの切り替えごとに更新されるトークン。
      // releaseChainedPrompt() 側で isCurrentOwnerTokenRef と比較し、別セッションへ誤送信するのを防ぐ。
      const chainOwner = ownerTokenRef.current;
      // A chain for this owner may still be draining (a hold that flipped on
      // and back off re-drains the rows its links reverted). Extend it instead
      // of racing it, so every release for one owner stays on one chain.
      // 同じオーナーのチェーンがまだ排出中の場合がある（保持（hold）が一度オンになって
      // 再びオフになると、リンクが差し戻した行をもう一度排出する）。競合させずにその
      // チェーンの末尾へつなげ、1 オーナーの解放はすべて 1 本のチェーンに載せる。
      const liveChain = releaseChainRef.current;
      const liveTail =
        liveChain && isCurrentOwnerTokenRef.current(liveChain.owner)
          ? liveChain.tail
          : undefined;
      let release: Promise<void> | undefined = liveTail;
      for (const id of localIds) unreleasedPromptIdsRef.current.add(id);
      for (const prompt of next) {
        if (!localIds.has(prompt.id)) continue;
        const submit = () => releaseChainedPrompt(prompt, chainOwner);
        // With no chain already draining, the first release stays synchronous,
        // so a single held prompt reaches the daemon exactly as it did before.
        // 排出中のチェーンが無ければ最初の解放は同期的に行うので、保持中のプロンプトが
        // 1 件だけなら従来どおりの動き（即座に送信）でデーモンへ届く。
        // 【補足】2 件目以降は release.then(submit) で前の送信完了を待ってから送る。
        release = release ? release.then(submit) : submit();
      }
      // Publish the tail so a prompt typed during the drain queues behind the
      // rows it was typed after instead of POSTing past them.
      // チェーン末尾を公開（releaseChainRef に保存）しておく。排出中に入力されたプロンプトが
      // 先に入力された行を追い越して POST せず、その後ろに並ぶようにするため。
      // 【補足】retireChainWhenDrained() は末尾が決着した時点でチェーンを片付ける
      // （末尾が差し替わっていれば新しい末尾を待ち直す）ヘルパー。
      if (release) {
        if (liveChain && liveTail !== undefined) {
          liveChain.tail = release;
        } else {
          const chain = { owner: chainOwner, tail: release };
          releaseChainRef.current = chain;
          retireChainWhenDrained(releaseChainRef, chain);
        }
      }
    }
    if (!canQueryMidTurn) return;
    // Query-capable daemons own accepted rows. Never POST them again at idle;
    // only project the authoritative mid-turn and pending snapshots.
    // 照合（query）API を持つデーモンでは、受理済みの行はデーモンが所有する。アイドル時に
    // それらを再 POST してはならず、デーモン側の正となる途中挿入/保留スナップショットを
    // 画面へ反映するだけにする。
    // 【補足】AbortController はこの effect の後片付け（依存値が変わった/アンマウント）で
    // 照合リクエストを中断するためのもの。seq は古い照合結果で新しい状態を上書きしない番号。
    const reconcileCtrl = new AbortController();
    const targetSessionId = latestSessionIdRef.current;
    if (!targetSessionId) return;
    const seq = ++midTurnReconcileSeqRef.current;
    void reconcileMidTurnMessages(targetSessionId, {
      signal: reconcileCtrl.signal,
      seq,
    });
    return () => {
      reconcileCtrl.abort();
    };
  }, [
    sessionActive,
    writeBlocked,
    holdForLocalQueue,
    canQueryMidTurn,
    releaseChainedPrompt,
    submitPendingPrompt,
    restoreQueuedPromptsToEditor,
    reconcileMidTurnMessages,
  ]);

  // 【補足】ローカルのキューから行を 1 件取り出して返す（id 省略時は末尾）。デーモンには何も送らない。
  // 編集のためにエディタへ戻す前段で、editQueuedPrompt()/editLastQueuedPrompt() から呼ばれる。
  const popQueuedPromptForEdit = useCallback(
    (id?: number): QueuedPrompt | null => {
      const current = queuedPromptsRef.current;
      if (current.length === 0) return null;
      const index =
        id === undefined
          ? current.length - 1
          : current.findIndex((prompt) => prompt.id === id);
      if (index < 0) return null;
      const prompt = current[index];
      if (!prompt) return null;
      const next = current.filter((_, i) => i !== index);
      queuedPromptsRef.current = next;
      setQueuedPrompts(next);
      return prompt;
    },
    [],
  );

  // 【補足】指定 id の行の状態フラグ（編集中/削除中/挿入中、途中挿入状態など）だけを部分更新する。
  // Partial<Pick<QueuedPrompt, ...>> は「QueuedPrompt のうち列挙したプロパティだけを、すべて省略可能にした型」。
  // 変化が無ければ setState を呼ばず、不要な再レンダリングを避ける。
  const setQueuedPromptFlags = useCallback(
    (
      id: number,
      flags: Partial<
        Pick<
          QueuedPrompt,
          | 'isEditing'
          | 'isRemoving'
          | 'isInserting'
          | 'midTurnFailedAction'
          | 'midTurnState'
          | 'midTurnMessageId'
          | 'serverState'
        >
      >,
    ) => {
      const next = queuedPromptsRef.current.map((prompt) =>
        prompt.id === id ? { ...prompt, ...flags } : prompt,
      );
      if (areQueuedPromptsEqual(next, queuedPromptsRef.current)) return;
      queuedPromptsRef.current = next;
      setQueuedPrompts(next);
    },
    [],
  );

  // 【補足】デーモンの保留キュー（pending prompts）に入っている行を削除/編集のために取り消す。
  // 手順:
  // 1. serverPromptId が無ければ（ローカルのみの行）何もせず true。queued 以外や削除中なら false。
  // 2. 削除中 ID 集合に登録してフラグを立て、sessionActions.removePendingPrompt() で DELETE を送る。
  // 3. 取り消せなかった（既に実行済み等）なら、削除中に「開始」を受けて保留していたエコー（echo）を再生し、
  //    保留一覧を取り直してエラー表示し false。
  // 4. 取り消せたらコールバック類を片付け、DELETE 後のスナップショットで一覧を確認して true。
  // 5. 通信エラーなら、取り直しに失敗した場合に行を復元して false。
  // 戻り値 true のときだけ呼び出し側（editQueuedPrompt 等）がエディタへ戻す。
  // 各 await の後の isCurrentOwnerTokenRef チェックは、途中でセッションが切り替わったら
  // 古いセッション向けの UI 更新をしないためのもの。
  const removeServerPromptForAction = useCallback(
    async (
      target: QueuedPrompt,
      flags: Partial<Pick<QueuedPrompt, 'isEditing' | 'isRemoving'>>,
      fallback: string,
    ): Promise<boolean> => {
      const ownerToken = ownerTokenRef.current;
      const removingPromptIds = removingServerPromptIdsRef.current;
      if (!target.serverPromptId) return true;
      if (target.serverState !== 'queued') return false;
      if (removingPromptIds.has(target.serverPromptId)) {
        return false;
      }
      const targetSessionId = target.sessionId;
      removingPromptIds.add(target.serverPromptId);
      setQueuedPromptFlags(target.id, flags);
      try {
        const result = await sessionActions.removePendingPrompt(
          target.serverPromptId,
          {
            sessionId: targetSessionId,
          },
        );
        removingPromptIds.delete(target.serverPromptId);
        if (!isCurrentOwnerTokenRef.current(ownerToken)) return result.removed;
        if (!result.removed) {
          setQueuedPromptFlags(target.id, {
            isEditing: false,
            isRemoving: false,
          });
          // The id is absent or already removed, so this action cancelled
          // nothing: a start that parked inside the flight is owed its echo,
          // and with no park this is a no-op. The success arm below drops the
          // park instead — a removed prompt is a cancellation.
          // ID が存在しないか既に削除済みなので、この操作は何も取り消していない: DELETE 実行中に
          // 届いた「開始」で保留（park）されていたプロンプトにはエコーを返す必要があり、保留が無ければ
          // 何もしない。下の成功側では逆に保留を捨てる（削除できた＝キャンセルされたので）。
          // 【補足】エコー＝送信したユーザー発言をトランスクリプトに表示すること。
          replayStartedDuringRemoval(target.serverPromptId);
          await refreshPendingPrompts(targetSessionId);
          if (!isCurrentOwnerTokenRef.current(ownerToken)) return false;
          reportError(
            new Error('Prompt could not be removed from queue'),
            fallback,
          );
          return false;
        }
        completionCallbacksRef.current.delete(target.serverPromptId);
        pendingEchoByPromptIdRef.current.delete(target.serverPromptId);
        startedDuringRemovalRef.current.delete(target.serverPromptId);
        // The confirming snapshot must post-date the DELETE: the fence
        // default refuses to join a GET dispatched before it, which would
        // re-list the prompt and keep the row its own removal deleted.
        // 確認用スナップショットは DELETE より後に取得したものでなければならない: 柵（fence）の
        // 既定動作では DELETE 前に送られた GET には相乗りしない。相乗りすると、その GET が
        // プロンプトをまだ一覧に含めて返し、自分で削除した行が残ってしまうため。
        const refreshResult = await refreshPendingPrompts(targetSessionId);
        if (!isCurrentOwnerTokenRef.current(ownerToken)) return true;
        if (refreshResult.status === 'failed') {
          setQueuedPromptFlags(target.id, {
            isEditing: false,
            isRemoving: false,
          });
          reportError(
            new Error('Queue changed but pending prompts could not refresh'),
            fallback,
          );
        }
        return true;
      } catch (error) {
        if (!isCurrentOwnerTokenRef.current(ownerToken)) return false;
        removingPromptIds.delete(target.serverPromptId);
        setQueuedPromptFlags(target.id, {
          isEditing: false,
          isRemoving: false,
        });
        // The DELETE never reported a verdict, so the prompt a parked start
        // says the daemon ran is still owed its echo — the sibling removal
        // arms read a lost DELETE the same way.
        // DELETE の結果（判定）が返ってこなかったので、保留された「開始」がデーモンで実行済みと
        // 伝えているプロンプトには、まだエコーを返す必要がある。他の削除経路も、結果不明の
        // DELETE を同じように扱う。
        replayStartedDuringRemoval(target.serverPromptId);
        const refreshResult = await refreshPendingPrompts(targetSessionId);
        if (!isCurrentOwnerTokenRef.current(ownerToken)) return false;
        if (refreshResult.status !== 'refreshed') {
          restoreQueuedPrompts([target]);
        }
        reportError(error, fallback);
        return false;
      }
    },
    [
      refreshPendingPrompts,
      replayStartedDuringRemoval,
      reportError,
      restoreQueuedPrompts,
      sessionActions,
      setQueuedPromptFlags,
    ],
  );

  // 【補足】途中挿入（mid-turn: 実行中のターンへ割り込ませる）キューにある行を、削除/編集のために取り消す。
  // - 取り消せたら添付ファイル（attachment）も削除し、行をローカルから消して true。
  // - 取り消せなかった場合、照合 API があるデーモンなら照合して実状態に合わせ false。
  //   無い古いデーモンでは、アイドルなら（既に処理されたとみなし）行を消して true、
  //   実行中なら midTurnFailedAction を記録し、アイドル時の排出 effect で片付けさせる。
  // midTurnReconcileSeqRef を進めるのは、この操作より前に始まった照合結果を無効にするため。
  // 呼び出し元: removeQueuedPrompt()（削除）と editQueuedPrompt()（編集）。
  const removeMidTurnPromptForAction = useCallback(
    async (
      target: QueuedPrompt,
      flags: Partial<Pick<QueuedPrompt, 'isEditing' | 'isRemoving'>>,
      fallback: string,
    ): Promise<boolean> => {
      const ownerToken = ownerTokenRef.current;
      if (
        target.midTurnState !== 'queued' ||
        !target.midTurnMessageId ||
        !canMutateMidTurn ||
        target.isEditing ||
        target.isRemoving
      ) {
        return false;
      }
      midTurnReconcileSeqRef.current += 1;
      const failedAction = flags.isEditing ? 'edit' : 'delete';
      setQueuedPromptFlags(target.id, {
        ...flags,
        midTurnFailedAction: undefined,
      });
      try {
        const result = await sessionActions.removeMidTurnMessage(
          target.midTurnMessageId,
          { sessionId: target.sessionId },
        );
        if (result.removed) {
          await Promise.allSettled(
            (target.files ?? []).flatMap((file) =>
              file.attachmentId
                ? [
                    sessionActions.removeAttachment(file.attachmentId, {
                      sessionId: target.sessionId,
                    }),
                  ]
                : [],
            ),
          );
        }
        if (!isCurrentOwnerTokenRef.current(ownerToken)) return result.removed;
        const current = queuedPromptsRef.current;
        const latest = current.find((prompt) => prompt.id === target.id);
        if (!latest) return result.removed;
        if (
          latest.midTurnState !== 'queued' ||
          latest.midTurnMessageId !== target.midTurnMessageId
        ) {
          return false;
        }
        if (!result.removed) {
          if (canQueryMidTurn) {
            setQueuedPromptFlags(target.id, {
              isEditing: false,
              isRemoving: false,
            });
            if (target.sessionId) {
              await reconcileMidTurnMessages(target.sessionId);
            }
            reportError(
              new Error('Message was already delivered or completed'),
              fallback,
            );
            return false;
          }
          const settledAtIdle = !latestSessionActiveRef.current;
          if (settledAtIdle) {
            const next = current.filter((prompt) => prompt.id !== target.id);
            queuedPromptsRef.current = next;
            setQueuedPrompts(next);
          } else {
            setQueuedPromptFlags(target.id, {
              isEditing: false,
              isRemoving: false,
              midTurnFailedAction: failedAction,
            });
          }
          reportError(
            new Error('Message is no longer in the mid-turn queue'),
            fallback,
          );
          return settledAtIdle;
        }
        const next = queuedPromptsRef.current.filter(
          (prompt) => prompt.id !== target.id,
        );
        queuedPromptsRef.current = next;
        setQueuedPrompts(next);
        return true;
      } catch (error) {
        if (!isCurrentOwnerTokenRef.current(ownerToken)) return false;
        const latest = queuedPromptsRef.current.find(
          (prompt) => prompt.id === target.id,
        );
        if (latest?.midTurnMessageId === target.midTurnMessageId) {
          if (canQueryMidTurn) {
            setQueuedPromptFlags(target.id, {
              isEditing: false,
              isRemoving: false,
            });
            if (target.sessionId) {
              await reconcileMidTurnMessages(target.sessionId);
            }
            reportError(error, fallback);
            return false;
          }
          const settledAtIdle = !latestSessionActiveRef.current;
          if (settledAtIdle) {
            const next = queuedPromptsRef.current.filter(
              (prompt) => prompt.id !== target.id,
            );
            queuedPromptsRef.current = next;
            setQueuedPrompts(next);
          } else {
            setQueuedPromptFlags(target.id, {
              isEditing: false,
              isRemoving: false,
              midTurnFailedAction: failedAction,
            });
          }
          reportError(error, fallback);
          return settledAtIdle;
        }
        return false;
      }
    },
    [
      canMutateMidTurn,
      canQueryMidTurn,
      reconcileMidTurnMessages,
      reportError,
      sessionActions,
      setQueuedPromptFlags,
    ],
  );

  // 【補足】キュー行の「削除」ボタンの処理（App.tsx / ChatPane.tsx から onDelete として QueuedPromptDisplay へ渡る）。
  // 行の状態に応じて分岐する:
  // 1. 送信中（submitting）: ローカルから消し、送信の AbortController を中断。送信結果が
  //    ID 未確定のまま返っていた場合は「後でキャンセルすべき ID」として登録し、一覧を取り直す。
  // 2. 途中挿入済み: removeMidTurnPromptForAction() でデーモンから取り消す。
  // 3. ローカルのみ（serverPromptId なし）: その場で消す。
  // 4. デーモンの保留キューにある: removeServerPromptForAction() で DELETE。
  const removeQueuedPrompt = useCallback(
    (id: number) => {
      const target = queuedPromptsRef.current.find((p) => p.id === id);
      if (!target) return;
      if (target.isInserting || target.isRemoving || target.isEditing) return;
      if (target.midTurnState === 'submitting') return;
      if (target.serverState === 'submitting') {
        let handedOffRemoval = false;
        for (const [promptId, rowId] of returnedUnboundPromptIdsRef.current) {
          if (rowId === id) {
            clearedUnconfirmedPromptIdsRef.current.set(
              promptId,
              refreshRequestSeqRef.current,
            );
            handedOffRemoval = true;
            break;
          }
        }
        const next = queuedPromptsRef.current.filter(
          (prompt) => prompt.id !== id,
        );
        queuedPromptsRef.current = next;
        setQueuedPrompts(next);
        submitAbortControllersRef.current.get(id)?.abort();
        if (handedOffRemoval) void refreshPendingPrompts(target.sessionId);
        return;
      }
      if (target.midTurnState) {
        void removeMidTurnPromptForAction(
          target,
          { isRemoving: true },
          t('queue.deleteFailed'),
        );
        return;
      }
      if (!target.serverPromptId) {
        const next = queuedPromptsRef.current.filter(
          (prompt) => prompt.id !== id,
        );
        queuedPromptsRef.current = next;
        setQueuedPrompts(next);
        return;
      }
      void removeServerPromptForAction(
        target,
        { isRemoving: true },
        t('queue.deleteFailed'),
      );
    },
    [
      refreshPendingPrompts,
      removeMidTurnPromptForAction,
      removeServerPromptForAction,
      t,
    ],
  );

  // 【補足】キュー行の「挿入」ボタンの処理（onInsert）。ローカル保持中の行を、実行中のターンへ
  // 途中挿入（mid-turn message）としてデーモンへ送る。通常のキューは「今のターンが終わってから次の
  // ターンとして送る」のに対し、途中挿入は「今のターンの途中でモデルに追加入力として渡す」。
  // 大まかな流れ:
  // 1. 挿入できる状態か（実行中・ローカル行・編集/削除中でない・コマンドでない等）を確認。
  // 2. 照合 API があればクライアント側で messageId（webui_<UUID>）を採番し、送信後に照合で追跡できるようにする。
  // 3. enqueueMidTurnMessage() を送信。結果に応じて:
  //    - 例外: messageId があればデーモンのスナップショットで実際の状態を確かめ、queued 行化/除去/ローカルへ戻す。
  //    - 不受理: ローカルへ戻す。理由が session_idle（ターンが既に終わっていた）なら通常送信に切り替える。
  //    - 受理: 行を midTurnState='queued' にする（古いデーモンでアイドル受理なら行を消す）。
  // insertionGeneration は同じ行への挿入が重なったとき、古い挿入の結果を捨てるための世代番号。
  // 行が別オーナーの退避領域（heldPromptsByOwnerRef の stash）へ移っている場合も、そちらを更新する。
  const insertQueuedPrompt = useCallback(
    async (id: number) => {
      const prompt = queuedPromptsRef.current.find((item) => item.id === id);
      if (
        !canMutateMidTurn ||
        !latestSessionActiveRef.current ||
        !prompt ||
        prompt.serverState !== undefined ||
        prompt.serverPromptId !== undefined ||
        prompt.midTurnState !== undefined ||
        prompt.isEditing ||
        prompt.isRemoving ||
        prompt.isInserting ||
        eventCannotReproducePayload(prompt) ||
        isCommandPrompt(prompt.text)
      ) {
        return;
      }

      const messageId = canQueryMidTurn ? `webui_${randomUUID()}` : undefined;
      const targetSessionId = prompt.sessionId ?? latestSessionIdRef.current;
      const promptOwnerKey = queueOwnerKey(
        latestWorkspaceCwdRef.current,
        targetSessionId,
      );
      // Both resolved at USE time, not capture time: an owner change while the
      // insert is in flight relocates the stash onto a new key without the row
      // ever leaving the session it was started from.
      // どちらも捕捉時ではなく使用時に解決する: 挿入の通信中にオーナーが変わると退避領域（stash）は
      // 新しいキーへ移るが、行そのものは挿入を始めたセッションから離れないため。
      const currentStashKey = () =>
        resolveStashKey(
          heldPromptsByOwnerRef.current,
          promptOwnerKey,
          targetSessionId,
        );
      // Compare the session half only — the workspace half resolving is not an
      // owner change for a row already pinned to `targetSessionId`.
      // 比較するのはセッション部分だけ。既に `targetSessionId` に固定された行にとって、
      // ワークスペース部分が確定したことはオーナー変更にあたらない。
      const insertOwnerMatches = () =>
        targetSessionId === undefined
          ? latestSessionIdRef.current === undefined
          : latestSessionIdRef.current === targetSessionId;
      const insertionOwnerToken = ownerTokenRef.current;
      const insertionGeneration =
        (explicitInsertGenerationsRef.current.get(prompt.id) ?? 0) + 1;
      explicitInsertGenerationsRef.current.set(prompt.id, insertionGeneration);
      const isCurrentInsertion = () =>
        explicitInsertGenerationsRef.current.get(prompt.id) ===
        insertionGeneration;
      const finishInsertion = () => {
        if (isCurrentInsertion()) {
          explicitInsertGenerationsRef.current.delete(prompt.id);
        }
      };
      const clearInsertionFlag = (
        flags: Partial<
          Pick<
            QueuedPrompt,
            'isInserting' | 'midTurnState' | 'midTurnMessageId' | 'serverState'
          >
        > = { isInserting: false },
      ) => {
        setQueuedPromptFlags(prompt.id, flags);
        const stashKey = currentStashKey();
        if (!stashKey) return;
        const stashed = heldPromptsByOwnerRef.current.get(stashKey);
        if (!stashed) return;
        heldPromptsByOwnerRef.current.set(
          stashKey,
          stashed.map((item) =>
            item.id === prompt.id ? { ...item, ...flags } : item,
          ),
        );
      };
      const dropInsertedPrompt = () => {
        const next = queuedPromptsRef.current.filter(
          (item) => item.id !== prompt.id,
        );
        if (next.length !== queuedPromptsRef.current.length) {
          queuedPromptsRef.current = next;
          setQueuedPrompts(next);
        }
        const stashKey = currentStashKey();
        if (!stashKey) return;
        const stashed = heldPromptsByOwnerRef.current.get(stashKey);
        if (!stashed) return;
        heldPromptsByOwnerRef.current.set(
          stashKey,
          stashed.filter((item) => item.id !== prompt.id),
        );
      };
      // 【補足】挿入が受理されなかった/失敗したときの後始末。挿入フラグを外し、条件がそろえば
      // （同じオーナー・アイドル・書き込み可・ローカル保持指定なし）通常のプロンプトとして即送信する。
      // serverSaidIdle は「デーモンが session_idle を理由に拒否した」こと。戻り値は送信に切り替えたか。
      const recoverAfterSettledInsert = (
        flags: Partial<
          Pick<
            QueuedPrompt,
            'isInserting' | 'midTurnState' | 'midTurnMessageId' | 'serverState'
          >
        >,
        serverSaidIdle = false,
      ): boolean => {
        const submitAtIdle =
          isCurrentOwnerTokenRef.current(insertionOwnerToken) &&
          insertOwnerMatches() &&
          (serverSaidIdle || !latestSessionActiveRef.current) &&
          !writeBlockedRef.current &&
          !holdQueuedPromptsLocallyRef.current;
        const nextFlags = {
          ...flags,
          ...(submitAtIdle ? { serverState: 'submitting' as const } : {}),
          // Persist the provenance on a row that goes back to the hold, the
          // way the mid-turn requeue does: the drain releases that row later,
          // and its submission has to confirm against a snapshot instead of
          // echoing on the activity mirror's say-so.
          // 保持へ戻る行には由来（アイドル時に拒否されて再送されたこと）を記録しておく。途中挿入の
          // 再キュー時と同じ扱い: 後で排出がこの行を解放するとき、その送信はアクティビティの
          // ミラー（activity mirror）の言い分だけでエコーせず、スナップショットで確認する必要がある。
          ...(serverSaidIdle ? { resubmittedAfterIdleRejection: true } : {}),
        };
        clearInsertionFlag(nextFlags);
        finishInsertion();
        if (submitAtIdle) {
          const pendingPrompt = queuedPromptsRef.current.find(
            (item) => item.id === prompt.id,
          );
          if (pendingPrompt) submitPendingPrompt(pendingPrompt);
        }
        return submitAtIdle;
      };
      setQueuedPromptFlags(prompt.id, {
        isInserting: true,
        isRemoving: false,
        ...(messageId ? { midTurnMessageId: messageId } : {}),
      });
      // Deliberately uncancellable: an explicit insert the user asked for
      // outlives an owner rotation and settles into the queue of the session it
      // was started from (pinned by the source-session stash tests), so it gets
      // no abort signal.
      // あえて中断不可にしている: ユーザーが明示的に頼んだ挿入はオーナーの切り替えより長生きし、
      // 開始元セッションのキューに収まる（source-session stash のテストで固定されている）。
      // そのため中断シグナル（AbortSignal）は渡さない。
      // 【補足】Awaited<ReturnType<typeof fn>> は「fn が返す Promise の中身の型」を取り出す型演算。
      let result: Awaited<
        ReturnType<typeof sessionActions.enqueueMidTurnMessage>
      >;
      try {
        result = await sessionActions.enqueueMidTurnMessage(prompt.text, {
          ...(messageId ? { messageId } : {}),
        });
      } catch (error) {
        if (!isCurrentInsertion()) return;
        if (messageId) {
          // The request was dispatched, so the daemon may already own this
          // message: its queue snapshot decides. A message the daemon reports
          // as waiting becomes a daemon-owned mid-turn row, one it reports as
          // settled or promoted has left the local queue, and anything it does
          // not know (or that it cannot be asked about) returns to the local
          // hold rather than being dropped.
          // リクエストは送出済みなので、デーモンがこのメッセージを既に持っているかもしれない:
          // 判断はデーモンのキュースナップショットに委ねる。待機中と報告されればデーモン所有の
          // 途中挿入行にし、決着済み（settled）または昇格済み（promoted）と報告されればローカルキュー
          // から外す。デーモンが知らない（または問い合わせできない）ものは捨てずにローカル保持へ戻す。
          finishInsertion();
          const stillOwned =
            targetSessionId !== undefined && insertOwnerMatches();
          const snapshot = stillOwned
            ? await reconcileMidTurnMessages(targetSessionId).catch(
                () => undefined,
              )
            : undefined;
          if (
            snapshot?.messages.some(
              (message) => message.messageId === messageId,
            )
          ) {
            clearInsertionFlag({
              isInserting: false,
              midTurnState: 'queued',
              midTurnMessageId: messageId,
            });
            prompt.onAdmitted?.();
            return;
          }
          if (
            snapshot?.settledMessageIds.includes(messageId) ||
            snapshot?.promotedMessageIds.includes(messageId)
          ) {
            dropInsertedPrompt();
            prompt.onAdmitted?.();
            return;
          }
          clearInsertionFlag({
            isInserting: false,
            midTurnMessageId: undefined,
          });
          if (stillOwned) reportError(error, t('queue.insertFailed'));
          return;
        }
        recoverAfterSettledInsert({
          isInserting: false,
          midTurnMessageId: undefined,
        });
        if (insertOwnerMatches()) {
          reportError(error, t('queue.insertFailed'));
        }
        return;
      }
      if (!isCurrentInsertion()) return;
      if (!result.accepted) {
        const submitted = recoverAfterSettledInsert(
          {
            isInserting: false,
            midTurnMessageId: undefined,
          },
          result.reason === 'session_idle',
        );
        if (!submitted && insertOwnerMatches()) {
          reportError(
            new Error('Queued message was not accepted for insertion'),
            t('queue.insertFailed'),
          );
        }
        return;
      }

      const current = queuedPromptsRef.current;
      const index = current.findIndex((item) => item.id === prompt.id);
      const acceptedAtLegacyIdle =
        insertOwnerMatches() &&
        !latestSessionActiveRef.current &&
        !canQueryMidTurn;
      if (index === -1) {
        const stashKey = currentStashKey();
        if (stashKey) {
          const stashed = heldPromptsByOwnerRef.current.get(stashKey);
          if (stashed) {
            heldPromptsByOwnerRef.current.set(
              stashKey,
              acceptedAtLegacyIdle
                ? stashed.filter((item) => item.id !== prompt.id)
                : stashed.map((item) =>
                    item.id === prompt.id
                      ? {
                          ...item,
                          midTurnState: 'queued' as const,
                          midTurnMessageId: result.messageId ?? messageId,
                          isInserting: false,
                        }
                      : item,
                  ),
            );
          }
        }
        finishInsertion();
        prompt.onAdmitted?.();
        if (canQueryMidTurn && targetSessionId) {
          await reconcileMidTurnMessages(targetSessionId).catch((error) => {
            reportError(error, t('queue.insertFailed'));
          });
        }
        return;
      }
      if (acceptedAtLegacyIdle) {
        const next = current.filter((item) => item.id !== prompt.id);
        queuedPromptsRef.current = next;
        setQueuedPrompts(next);
        finishInsertion();
        prompt.onAdmitted?.();
        return;
      }
      if (!current[index]!.isInserting) {
        finishInsertion();
        return;
      }
      const next = [...current];
      next[index] = {
        ...current[index]!,
        serverPromptId: undefined,
        serverState: undefined,
        midTurnState: 'queued',
        midTurnMessageId: result.messageId ?? messageId,
        isInserting: false,
      };
      queuedPromptsRef.current = next;
      setQueuedPrompts(next);
      finishInsertion();
      prompt.onAdmitted?.();

      if (canQueryMidTurn && targetSessionId) {
        await reconcileMidTurnMessages(targetSessionId).catch((error) => {
          reportError(error, t('queue.insertFailed'));
        });
      }
    },
    [
      canMutateMidTurn,
      canQueryMidTurn,
      reconcileMidTurnMessages,
      reportError,
      sessionActions,
      setQueuedPromptFlags,
      submitPendingPrompt,
      t,
    ],
  );

  // 【補足】キュー行の「編集」ボタンの処理（onEdit）。行をキューから取り下げて、入力エディタへ戻す。
  // 途中挿入済みならデーモンから取り消し、保留キューにあれば DELETE し、どちらも成功したときだけ
  // エディタへ戻す（取り消しに失敗した行を戻すと、送信済みのメッセージを二重に送ってしまうため）。
  // 本文が要約しか無い行（payloadCompleteness が 'summary-only'）は元の内容を復元できないので編集不可。
  const editQueuedPrompt = useCallback(
    async (id: number) => {
      const target = queuedPromptsRef.current.find((p) => p.id === id);
      if (!target || target.serverState === 'submitting') return;
      if (target.payloadCompleteness === 'summary-only') {
        return;
      }
      if (target.isEditing || target.isRemoving || target.isInserting) return;
      if (target.midTurnState) {
        const removed = await removeMidTurnPromptForAction(
          target,
          { isEditing: true },
          t('queue.editFailed'),
        );
        if (removed) {
          restoreQueuedPromptsToEditor([target]);
        }
        return;
      }
      if (target.serverPromptId) {
        const removed = await removeServerPromptForAction(
          target,
          { isEditing: true },
          t('queue.editFailed'),
        );
        if (!removed) return;
        restoreQueuedPromptsToEditor([target]);
        return;
      }
      const popped = popQueuedPromptForEdit(id);
      if (!popped) return;
      restoreQueuedPromptsToEditor([target], target.sessionId);
    },
    [
      popQueuedPromptForEdit,
      removeMidTurnPromptForAction,
      removeServerPromptForAction,
      restoreQueuedPromptsToEditor,
      t,
    ],
  );

  // 【補足】キュー末尾の行をエディタへ戻す（onPopQueuedMessages。入力欄でのキー操作から呼ばれる【推測】）。
  // 戻り値 true は「キー操作をここで処理した（既定動作をさせない）」の意味。操作中・送信中の行が末尾に
  // あるときも true を返し、何もしない。false は処理対象が無かったことを表す。
  const editLastQueuedPrompt = useCallback((): boolean => {
    const current = queuedPromptsRef.current;
    if (current.length === 0) return false;
    const target = current[current.length - 1];
    if (!target) return false;
    if (
      target.serverState === 'submitting' ||
      target.midTurnState === 'submitting' ||
      (target.midTurnState === 'queued' && !target.midTurnMessageId) ||
      target.isEditing ||
      target.isRemoving ||
      target.isInserting ||
      target.payloadCompleteness === 'summary-only'
    ) {
      return true;
    }
    if (target.midTurnState === 'queued') {
      void editQueuedPrompt(target.id);
      return true;
    }
    if (!target.serverPromptId) {
      const popped = popQueuedPromptForEdit(target.id);
      if (!popped) return false;
      restoreQueuedPromptsToEditor([target], target.sessionId);
      return true;
    }
    if (target.serverState !== 'queued') return false;
    void (async () => {
      const removed = await removeServerPromptForAction(
        target,
        { isEditing: true },
        t('queue.editFailed'),
      );
      if (removed) {
        restoreQueuedPromptsToEditor([target]);
      }
    })().catch((error: unknown) => {
      reportError(error, t('queue.editFailed'));
    });
    return true;
  }, [
    popQueuedPromptForEdit,
    editQueuedPrompt,
    removeServerPromptForAction,
    reportError,
    restoreQueuedPromptsToEditor,
    t,
  ]);

  // 【補足】キューを一括クリアする（onClearQueuedMessages）。行を 3 種類に分けて扱う:
  // - 途中挿入済みの行（midTurnPrompts）: デーモンのターンに渡っているので残す。
  // - 送信中の行（submittingPrompts）: ローカルから消し、送信を中断する。
  // - それ以外（clearablePrompts）: ローカルのみなら即削除、保留キューにあるものは並列に DELETE する。
  // DELETE に失敗した行はキューへ戻してエラー表示する。ただし DELETE 中にデーモンで実行が始まって
  // いた行は、戻さずにエコー（トランスクリプト表示）だけ行う。
  // 戻り値はクリア対象があったかどうか。
  const clearQueuedPrompts = useCallback((): boolean => {
    if (queuedPromptsRef.current.length === 0) return false;
    const clearOwnerToken = ownerTokenRef.current;
    const clearSessionId = latestSessionIdRef.current;
    const removingPromptIds = removingServerPromptIdsRef.current;
    const midTurnPrompts = queuedPromptsRef.current.filter(
      (prompt) => prompt.midTurnState !== undefined,
    );
    const submittingPrompts = queuedPromptsRef.current.filter(
      (prompt) =>
        prompt.midTurnState === undefined &&
        prompt.serverState === 'submitting',
    );
    const clearablePrompts = queuedPromptsRef.current.filter(
      (prompt) =>
        prompt.midTurnState === undefined &&
        prompt.serverState !== 'submitting' &&
        !prompt.isInserting,
    );
    if (submittingPrompts.length > 0) {
      const submittingIds = new Set(
        submittingPrompts.map((prompt) => prompt.id),
      );
      let handedOffClear = false;
      // A row whose submit body already returned unbound carries a daemon
      // id this clear path would otherwise lose — the row has no
      // serverPromptId to DELETE. Hand the id to the deferred clear so the
      // next snapshot that still lists it queued cancels the message the
      // user just cleared. The returned-unbound record itself must survive:
      // the settle-time echo exemption still needs it, and its own cleanup
      // (the rebind, the settle, or an owner or session change) owns the
      // delete.
      // 送信のレスポンス本体が「未結び付け（unbound）」で返ってきた行は、デーモン側の ID を持っているが、
      // DELETE に使う serverPromptId が無いため、このクリア経路ではその ID を失ってしまう。そこで
      // ID を遅延クリア（deferred clear）に引き渡し、次のスナップショットでまだ queued と載っていれば、
      // ユーザーがたった今クリアしたメッセージをキャンセルさせる。returned-unbound の記録自体は残す:
      // 決着時のエコー免除判定がまだ使うからで、その削除は記録側の後始末（再結び付け、決着、
      // オーナー/セッション変更）が担当する。
      for (const prompt of submittingPrompts) {
        for (const [promptId, rowId] of returnedUnboundPromptIdsRef.current) {
          if (rowId === prompt.id) {
            clearedUnconfirmedPromptIdsRef.current.set(
              promptId,
              refreshRequestSeqRef.current,
            );
            handedOffClear = true;
            break;
          }
        }
      }
      const remaining = queuedPromptsRef.current.filter(
        (prompt) => !submittingIds.has(prompt.id),
      );
      queuedPromptsRef.current = remaining;
      setQueuedPrompts(remaining);
      // The deferred clear only runs inside a snapshot pass, and nothing else
      // on this path requests one — a quiet session would leave the recorded
      // cancellation unattempted until the daemon promotes the very message
      // the user cleared. Ask for the evidence the handoff depends on. The
      // pass cannot resurrect the row: the loop marks the id as being removed
      // before it DELETEs, and the sync skips every marked id.
      // 遅延クリアはスナップショット処理の中でしか動かず、この経路では他に誰もスナップショットを
      // 要求しない。静かなセッションだと、デーモンがまさにユーザーのクリアしたメッセージを昇格
      // （実行開始）させるまで、記録したキャンセルが試みられないままになる。そこで引き渡しが
      // 依存する証拠（スナップショット）をここで要求する。この取得で行が復活することはない:
      // ループは DELETE の前に ID を削除中として印を付け、同期処理は印付きの ID をすべて飛ばすため。
      if (handedOffClear) void refreshPendingPrompts(clearSessionId);
    }
    for (const controller of submitAbortControllersRef.current.values()) {
      controller.abort();
    }
    const serverPrompts = clearablePrompts.filter(
      (prompt) => prompt.serverPromptId,
    );
    if (serverPrompts.length === 0) {
      const retainedIds = new Set(midTurnPrompts.map((prompt) => prompt.id));
      const retained = queuedPromptsRef.current.filter(
        (prompt) => retainedIds.has(prompt.id) || prompt.isInserting,
      );
      queuedPromptsRef.current = retained;
      setQueuedPrompts(retained);
      if (clearablePrompts.length > 0) {
        store.dispatch([{ type: 'status', text: t('queue.cleared') }]);
      }
      return submittingPrompts.length > 0 || clearablePrompts.length > 0;
    }

    const clearIds = new Set(clearablePrompts.map((prompt) => prompt.id));
    const serverPromptIds = new Set(
      serverPrompts
        .map((prompt) => prompt.serverPromptId)
        .filter((id): id is string => Boolean(id)),
    );
    for (const promptId of serverPromptIds) {
      removingPromptIds.add(promptId);
    }

    const removingQueue = queuedPromptsRef.current
      .filter((prompt) => !clearIds.has(prompt.id))
      .concat(serverPrompts.map((prompt) => ({ ...prompt, isRemoving: true })));
    queuedPromptsRef.current = removingQueue;
    setQueuedPrompts(removingQueue);

    void (async () => {
      const failedPrompts: QueuedPrompt[] = [];
      await Promise.all(
        serverPrompts.map(async (prompt) => {
          const promptId = prompt.serverPromptId!;
          try {
            const result = await sessionActions.removePendingPrompt(promptId, {
              sessionId: prompt.sessionId,
            });
            if (result.removed) {
              completionCallbacksRef.current.delete(promptId);
              pendingEchoByPromptIdRef.current.delete(promptId);
              startedDuringRemovalRef.current.delete(promptId);
              return;
            }
            failedPrompts.push(prompt);
          } catch {
            failedPrompts.push(prompt);
          } finally {
            removingPromptIds.delete(promptId);
          }
        }),
      );

      if (
        !isCurrentOwnerTokenRef.current(clearOwnerToken) ||
        latestSessionIdRef.current !== clearSessionId
      ) {
        return;
      }
      // A start that parked inside one of these flights was real: that
      // prompt ran, so its echo is owed even though the clear did not take.
      // It must not then go back into the visible queue as well, or the user
      // is offered a cancel and an edit for a message the transcript already
      // shows as delivered.
      // これらの DELETE 実行中に保留された「開始」は本物だった: そのプロンプトは実行されたので、
      // クリアが効かなくてもエコーを返す必要がある。さらに、それを見えるキューにも戻してはならない。
      // 戻すと、トランスクリプト上は配信済みのメッセージに対して取消・編集の操作を出してしまう。
      const ranPromptIds = new Set(
        failedPrompts
          .map((prompt) => prompt.serverPromptId!)
          .filter((promptId) => startedDuringRemovalRef.current.has(promptId)),
      );
      for (const promptId of ranPromptIds) {
        replayStartedDuringRemoval(promptId);
      }
      const restoredPrompts = failedPrompts
        .filter((prompt) => !ranPromptIds.has(prompt.serverPromptId!))
        .map((prompt) => ({
          ...prompt,
          isRemoving: false,
        }));
      const next = queuedPromptsRef.current
        .filter((prompt) => {
          if (prompt.serverPromptId) {
            return !serverPromptIds.has(prompt.serverPromptId);
          }
          return !clearIds.has(prompt.id);
        })
        .concat(restoredPrompts);
      queuedPromptsRef.current = next;
      setQueuedPrompts(next);

      if (failedPrompts.length > 0) {
        reportError(
          new Error('Some prompts could not be removed from queue'),
          t('queue.deleteFailed'),
        );
        void refreshPendingPrompts(failedPrompts[0]?.sessionId);
        return;
      }
      store.dispatch([{ type: 'status', text: t('queue.cleared') }]);
    })();
    return true;
  }, [
    refreshPendingPrompts,
    replayStartedDuringRemoval,
    reportError,
    store,
    t,
    sessionActions,
  ]);

  // 【補足】途中挿入済みの行の「今すぐ送る」ボタン（onSendNow）。デーモンに、待機中の途中挿入メッセージを
  // 次の区切りを待たずにモデルへ渡すよう依頼する。sendingNowIdsRef は連打による二重リクエスト防止用。
  const sendingNowIdsRef = useRef(new Set<number>());
  const sendQueuedPromptNow = useCallback(
    async (id: number) => {
      const target = queuedPromptsRef.current.find(
        (prompt) => prompt.id === id,
      );
      // The daemon delivers every user message waiting in its queue, not
      // only this row.
      // デーモンは、この行だけでなくキューで待機中のユーザーメッセージをすべて配信する。
      if (
        target?.midTurnState !== 'queued' ||
        !target.midTurnMessageId ||
        sendingNowIdsRef.current.has(id)
      ) {
        return;
      }
      sendingNowIdsRef.current.add(id);
      try {
        const result = await sessionActions.sendMidTurnMessagesNow({
          sessionId: target.sessionId,
        });
        // None of the user's messages was waiting, so this row has already
        // left the daemon's queue: refresh it instead of leaving it queued.
        // 待機中のユーザーメッセージが 1 件も無かった＝この行は既にデーモンのキューを出ている。
        // queued のまま放置せず、照合して表示を更新する。
        if (!result.requested && canQueryMidTurn && target.sessionId) {
          await reconcileMidTurnMessages(target.sessionId);
        }
      } catch (error) {
        reportError(error, t('queue.sendNowFailed'));
      } finally {
        sendingNowIdsRef.current.delete(id);
      }
    },
    [canQueryMidTurn, reconcileMidTurnMessages, reportError, sessionActions, t],
  );

  // 【補足】フックの公開 API。App.tsx と components/ChatPane.tsx が分割代入で受け取り、
  // 表示用の queuedPrompts と各操作関数を QueuedPromptDisplay などへ渡す。
  return {
    queuedPrompts: visibleQueuedPrompts,
    queuedTexts,
    enqueuePrompt,
    removeQueuedPrompt,
    insertQueuedPrompt,
    sendQueuedPromptNow,
    editQueuedPrompt,
    editLastQueuedPrompt,
    clearQueuedPrompts,
  };
}
