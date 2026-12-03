/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Pure headless 的 stream-json 输出投影。
 *
 * 转发会话能力快照、会话消息、hook_diagnostics / hook 事件、artifacts 与 replay；
 * 不实现 SDK 控制面。
 *
 * 日本語
 * Pure headless（純粋な非対話モード）における stream-json 出力への投影（projection）。
 *
 * セッションの機能スナップショット（init フレーム）、会話メッセージ、hook_diagnostics / フックイベント、
 * artifacts（成果物）とリプレイを転送する。SDK の制御面（control plane）は実装しない。
 */

// 【補足】このファイルの役割: `--output-format stream-json` 指定時に、セッション内部のイベント（ThreadEvent）を
// SDK 互換の JSON フレームへ変換して 1 行ずつ（NDJSON）stdout に書き出す。
// 生成元は headlessSession.ts の HeadlessSession コンストラクター。createThreadHost() の events.emit から
// handle(event) が呼ばれ、失敗時の result フレームは writeMessage() で直接書かれる。
// 出力の主な種類:
//   - system/init: セッション開始時の能力スナップショット（モデル名・ツール一覧等）
//   - assistant / user(tool_result) / result: 会話の進行と最終結果
//   - system/hook_*・artifacts_update・task_notification: フックやバックグラウンドタスクの通知
// フレームの順序（旧実装との互換）を保つための状態フラグを持つ点が要注意。

import type { SDKSystemMessage } from '@qwen-code/core';
import { randomUUID } from 'node:crypto';
import {
  ndjsonSafeStringify,
  type InboundUserMessage,
  type SDKMessage,
} from '@qwen-code/core';
import type {
  ThreadEvent,
  ThreadNotice,
} from '../thread-manager/thread-session/contract/hostContext.js';
import {
  renderStreamJsonInitMessage,
  type SessionInitSnapshot,
} from '../thread-manager/thread-session/initialize/sessionInitFrame.js';

// 【補足】user 型メッセージのうち、content にツール実行結果（tool_result ブロック）を含むものかを判定する。
// 普通のユーザー入力は出力しないが、ツール結果は進捗情報として出力したいので区別に使う。
function isToolResultUserMessage(message: SDKMessage): boolean {
  if (message.type !== 'user') return false;
  const content = (message as { message?: { content?: unknown } }).message
    ?.content;
  return (
    Array.isArray(content) &&
    content.some(
      (block) =>
        typeof block === 'object' &&
        block !== null &&
        (block as { type?: unknown }).type === 'tool_result',
    )
  );
}

// 【補足】StreamJsonOutput の動作オプション。getSessionId は関数で渡す（生成時点ではまだ ID が確定していないため）。
// decorateInitMessage は製品層が init フレームに独自メタデータを足すためのフック。
export interface StreamJsonOutputOptions {
  readonly getSessionId: () => string;
  readonly decorateInitMessage?: (
    message: SDKSystemMessage,
    version: string,
  ) => void;
  /** `--include-hook-events`：hook 生命周期三帧。 （`--include-hook-events`: フックのライフサイクル 3 種のフレーム〔started / progress / response〕を出力する） */
  readonly includeHookEvents?: boolean;
  /** `--replay-user-messages`：把入站用户消息以 isReplay 帧回显。 （`--replay-user-messages`: 受信したユーザーメッセージを isReplay 付きフレームとしてエコーする） */
  readonly replayUserMessages?: boolean;
}

export class StreamJsonOutput {
  /** 首轮只保留一帧 init；出现会话消息后，下一轮的 init 照常发。 （最初のターンでは init フレームを 1 つだけ出す。会話メッセージが出た後なら、次のターンの init は通常どおり出す） */
  private initWritten = false;
  private turnFrameSeen = false;
  /** 首个 hook_diagnostics 压到回放帧之后、首条会话消息之前。 （最初の hook_diagnostics は保留し、リプレイフレームの後・最初の会話メッセージの前に出す） */
  private pendingHookDiagnostics: SDKMessage | undefined;
  private hookDiagnosticsSeen = false;
  /**
   * 模型 key → 展示名。展示名是产品数据且只能异步查到，宿主在装配期预备好写进来；
   * 未命中的 key（自定义 provider 模型）在 init 帧原样回退内部 key。
   *
   * 日本語
   * モデルの内部キー → 表示名の対応表。表示名は製品側のデータで非同期にしか取得できないため、
   * ホストが組み立て段階で用意して書き込む。見つからないキー（独自プロバイダーのモデル）は、
   * init フレームでは内部キーをそのまま使う。
   */
  private readonly modelDisplayNames = new Map<string, string>();

  constructor(
    private readonly writeLine: (line: string) => void,
    private readonly options: StreamJsonOutputOptions,
  ) {}

  /** 宿主装配期登记模型展示名，供 init 帧把内部 key 投影成展示名。 （ホストが組み立て時にモデル表示名を登録し、init フレームで内部キーを表示名に置き換えられるようにする。呼び出し元は HeadlessSession.recordModelDisplayName()） */
  recordModelDisplayName(modelKey: string, displayName: string): void {
    this.modelDisplayNames.set(modelKey, displayName);
  }

  // 【補足】セッションイベントの振り分け。event.kind による switch は判別可能なユニオン型の絞り込みになり、
  // 各 case 内で event.snapshot / event.message 等の型が確定する。
  handle(event: ThreadEvent): void {
    switch (event.kind) {
      case 'sessionSnapshot': {
        // 【補足】init 済みでまだ会話フレームが出ていなければ、重複する init は出さない。
        if (this.initWritten && !this.turnFrameSeen) return;
        const frame = renderStreamJsonInitMessage(
          event.snapshot as unknown as SessionInitSnapshot,
        ) as SDKMessage & { capabilities?: string[] };
        // 纯 headless 不再实现 SDK 控制面，不能宣告这些能力位。
        // pure headless は SDK の制御面を実装しないので、これらの能力フラグ（capabilities）を宣言してはならない。
        this.options.decorateInitMessage?.(
          frame as SDKSystemMessage,
          event.snapshot.version,
        );
        frame.capabilities = [];
        // 与 daemon 宿主一致：快照带内部 model key，init 帧回显目录展示名。
        // daemon ホストと同じ扱い: スナップショットは内部のモデルキーを持ち、init フレームにはカタログ上の表示名を出す。
        const displayName = this.modelDisplayNames.get(event.snapshot.model);
        if (displayName !== undefined) {
          (frame as { model: string }).model = displayName;
        }
        this.writeLine(`${ndjsonSafeStringify(frame)}\n`);
        this.initWritten = true;
        this.turnFrameSeen = false;
        return;
      }
      case 'threadMessage': {
        // 普通用户输入默认不回显；只有工具结果这类 user 帧属于进度信息。
        // 通常のユーザー入力は既定ではエコーしない。ツール結果のような user フレームだけが進捗情報として出力対象になる。
        if (
          event.message.type === 'user' &&
          !isToolResultUserMessage(event.message)
        ) {
          return;
        }
        this.writeMessage(event.message);
        return;
      }
      case 'notice': {
        this.writeNotice(event.notice);
        return;
      }
      case 'messageReplay': {
        this.writeReplay(event.message, event.commandUuid);
        return;
      }
      default:
        return;
    }
  }

  writeMessage(message: SDKMessage): void {
    // init / artifacts 之外的帧都先放行待发的 hook_diagnostics，保持旧帧序。
    // init / artifacts 以外のフレームを書く前に、保留中の hook_diagnostics を先に出して旧来のフレーム順を保つ。
    // 【補足】type === 'system' のフレーム（init 等）は「会話フレーム」とみなさず turnFrameSeen を立てない。
    if (message.type !== 'system') {
      this.flushHookDiagnostics();
    }
    this.writeLine(`${ndjsonSafeStringify(message)}\n`);
    if (message.type !== 'system') {
      this.turnFrameSeen = true;
    }
  }

  // 【補足】保留中の hook_diagnostics を出さずにフレームだけ書く版。replay や artifacts 通知のように
  // hook_diagnostics より前に出すべきフレームに使う。
  private writeFrameWithoutHookFlush(message: SDKMessage): void {
    this.writeLine(`${ndjsonSafeStringify(message)}\n`);
    if (message.type !== 'system') {
      this.turnFrameSeen = true;
    }
  }

  private flushHookDiagnostics(): void {
    const pending = this.pendingHookDiagnostics;
    if (pending === undefined) return;
    this.pendingHookDiagnostics = undefined;
    this.writeFrameWithoutHookFlush(pending);
  }

  // 【補足】--replay-user-messages 有効時、受信したユーザーメッセージを isReplay: true のフレームで返す。
  // SDK 利用側が「自分の送った入力が受理された」ことを確認できるようにするため【推測】。
  private writeReplay(message: unknown, commandUuid: string): void {
    if (this.options.replayUserMessages !== true) return;
    const inbound = message as InboundUserMessage;
    this.writeFrameWithoutHookFlush({
      type: 'user',
      message: inbound.message,
      session_id: this.options.getSessionId(),
      parent_tool_use_id: null,
      uuid: commandUuid,
      ...(inbound.timestamp !== undefined
        ? { timestamp: inbound.timestamp }
        : {}),
      isReplay: true,
      ...(inbound.isSynthetic === true ? { isSynthetic: true } : {}),
      ...(inbound.selected_skills && inbound.selected_skills.length > 0
        ? { selected_skills: inbound.selected_skills }
        : {}),
    } as unknown as SDKMessage);
    // replay 回显之后再 flush hook_diagnostics。
    // リプレイのエコーを出してから、保留中の hook_diagnostics を出す。
    this.flushHookDiagnostics();
  }

  // 【補足】セッションからの通知（notice）を system フレームに変換する。
  //   - artifactsChanged → artifacts_update
  //   - taskNotification → task_notification（バックグラウンドタスクの停止通知）
  //   - hookDiagnostics → hook_diagnostics（初回は保留、2 回目以降は即出力）
  //   - hookStarted / hookProgress / hookResponse → --include-hook-events 指定時のみ出力
  // envelope() は各フレーム共通の uuid と session_id を毎回新しく作る関数。
  private writeNotice(notice: ThreadNotice): void {
    const envelope = () => ({
      uuid: randomUUID(),
      session_id: this.options.getSessionId(),
    });
    switch (notice.kind) {
      case 'artifactsChanged':
        this.writeFrameWithoutHookFlush({
          type: 'system',
          subtype: 'artifacts_update',
          artifacts: notice.artifacts,
          ...envelope(),
        } as unknown as SDKMessage);
        return;
      case 'taskNotification': {
        const notification = notice.notification as {
          taskId: string;
          summary: string;
        };
        this.writeFrameWithoutHookFlush({
          type: 'system',
          subtype: 'task_notification',
          task_id: notification.taskId,
          status: 'stopped',
          output_file: '',
          summary: notification.summary,
          ...envelope(),
        } as unknown as SDKMessage);
        return;
      }
      case 'hookDiagnostics': {
        const frame = {
          type: 'system',
          subtype: 'hook_diagnostics',
          read_status: notice.snapshot.readStatus,
          checked_at: notice.snapshot.checkedAt,
          diagnostics: notice.snapshot.diagnostics,
          ...envelope(),
        } as unknown as SDKMessage;
        if (!this.hookDiagnosticsSeen) {
          this.hookDiagnosticsSeen = true;
          this.pendingHookDiagnostics = frame;
          return;
        }
        this.writeMessage(frame);
        return;
      }
      case 'hookStarted': {
        if (this.options.includeHookEvents !== true) return;
        const p = notice.payload as Record<string, unknown>;
        this.writeMessage({
          type: 'system',
          subtype: 'hook_started',
          hook_id: p['hook_id'],
          hook_name: p['hook_name'],
          hook_event: p['hook_event'],
          ...envelope(),
        } as unknown as SDKMessage);
        return;
      }
      case 'hookProgress': {
        if (this.options.includeHookEvents !== true) return;
        const p = notice.payload as Record<string, unknown>;
        this.writeMessage({
          type: 'system',
          subtype: 'hook_progress',
          hook_id: p['hook_id'],
          hook_name: p['hook_name'],
          hook_event: p['hook_event'],
          stdout: p['stdout'],
          stderr: p['stderr'],
          output: p['output'],
          ...envelope(),
        } as unknown as SDKMessage);
        return;
      }
      case 'hookResponse': {
        if (this.options.includeHookEvents !== true) return;
        const p = notice.payload as Record<string, unknown>;
        this.writeMessage({
          type: 'system',
          subtype: 'hook_response',
          hook_id: p['hook_id'],
          hook_name: p['hook_name'],
          hook_event: p['hook_event'],
          output: p['output'],
          stdout: p['stdout'],
          stderr: p['stderr'],
          exit_code: p['exit_code'],
          duration_ms: p['duration_ms'],
          outcome: p['outcome'],
          ...envelope(),
        } as unknown as SDKMessage);
        return;
      }
      default:
        return;
    }
  }
}
