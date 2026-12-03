/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: auto-mode-generators.ts のユニットテスト。
// - getAutoModeAttachments(): オートモード（権限確認なしで自動実行するモード）中のリマインダー
//   （初回は 'full'、以降は TURNS_BETWEEN_ATTACHMENTS 人間ターンごとに 'sparse'）を出すか。
// - getAutoModeExitAttachment(): オートモードを抜けたことを 1 回だけ通知するか（セッション単位の状態）。
// - getUltraEffortAttachments(): UltraCode（高負荷モード）の開始/維持/終了リマインダー。
// ジェネレーターは状態を持たず会話履歴（messages）を後ろから数える設計なので、
// テストでは下のヘルパーで「人間の発話」「ツール結果」「添付メッセージ」を並べて履歴を組み立てる。
//
import { AutoModeAttachment } from '../models/auto-mode-attachments.js';
import { AutoModeExitAttachment } from '../models/auto-mode-attachments.js';
import { UltraEffortEnterAttachment } from '../models/workflow-attachments.js';
import { UltraEffortExitAttachment } from '../models/workflow-attachments.js';
import { describe, it, expect, beforeEach } from 'vitest';
import {
  getAutoModeAttachments,
  getAutoModeExitAttachment,
  getUltraEffortAttachments,
  AUTO_MODE_ATTACHMENT_CONFIG,
  ULTRA_EFFORT_ATTACHMENT_CONFIG,
} from './auto-mode-generators.js';
import { AutoClassifier } from '../../permissions/permission-modes/auto/auto-classifier.js';
import type { Message } from '../../protocol/transcript/message.js';
import type { Attachment } from '../types.js';

// 【補足】人間が入力した通常のユーザーメッセージ（ターン数のカウント対象）を作る。
// `as unknown as Message` は必要なフィールドだけのオブジェクトを Message 型として扱わせる二段キャスト。
function humanTurn(): Message {
  return {
    type: 'user',
    message: { role: 'user', content: 'hi' },
  } as unknown as Message;
}

// 【補足】ツール実行結果を運ぶユーザーメッセージ（role は user だが人間の発話ではない）。
// sourceToolAssistantUUID は「どのアシスタント応答のツール呼び出しに対する結果か」の紐付け。
// これはターン数に数えてはいけない、という検証に使う。
function toolResultTurn(): Message {
  return {
    type: 'user',
    message: {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'tool-1',
          content: 'result',
        },
      ],
    },
    sourceToolAssistantUUID: 'assistant-1',
  } as unknown as Message;
}

// 【補足】紐付け（sourceToolAssistantUUID）が欠けたツール結果。紐付けが無くても
// content が tool_result ならツール結果として扱われ、人間のターンに数えられないことの検証用。
// `message.type === 'user'` の if は型ガード（ユニオン型を絞り込み、user 型のプロパティを delete 可能にする）。
function unlinkedToolResultTurn(): Message {
  const message = toolResultTurn();
  if (message.type === 'user') {
    delete message.sourceToolAssistantUUID;
  }
  return message;
}

// 【補足】添付（Attachment）を会話履歴上のメッセージとして包む。ジェネレーターは
// 履歴中の過去の添付を探して「前回いつ出したか」を判断するため、これで過去の注入を再現する。
function attachmentMsg(attachment: Attachment): Message {
  return { type: 'attachment', attachment } as unknown as Message;
}

const autoModeMsg = () =>
  attachmentMsg(
    new AutoModeAttachment({ type: 'auto_mode', reminderType: 'full' }),
  );
const autoModeExitMsg = () =>
  attachmentMsg(new AutoModeExitAttachment({ type: 'auto_mode_exit' }));

describe('getAutoModeAttachments', () => {
  // 【補足】'default'（通常モード）・'yolo'・未指定では auto_mode 添付を出さないこと。
  it('returns nothing outside auto mode', () => {
    expect(getAutoModeAttachments('default', [])).toEqual([]);
    expect(getAutoModeAttachments('yolo', [])).toEqual([]);
    expect(getAutoModeAttachments(undefined, [])).toEqual([]);
  });

  // 【補足】履歴に過去の auto_mode 添付が無い＝オートモード最初のターンなので、詳細版（full）を出す。
  it('attaches a full reminder on the first turn in auto mode', () => {
    expect(getAutoModeAttachments('auto', [])).toEqual([
      { type: 'auto_mode', reminderType: 'full' },
    ]);
  });

  // 【補足】前回の注入から人間のターンが 2 回しか経っていない（閾値 5 未満）ので何も出さない。
  // 毎ターン出すとトークンを浪費するための間引き（throttle）の確認。
  it('stays silent until the turn gap has passed', () => {
    const messages = [autoModeMsg(), humanTurn(), humanTurn()];
    expect(getAutoModeAttachments('auto', messages)).toEqual([]);
  });

  // 【補足】ツール結果が 10 件あっても人間のターンではないので閾値に達しない。
  // エージェントがツールを連続実行するだけでリマインダーが連発するのを防ぐ。
  it('does not count tool results as human turns', () => {
    const messages: Message[] = [autoModeMsg()];
    for (let i = 0; i < 10; i++) messages.push(toolResultTurn());
    expect(getAutoModeAttachments('auto', messages)).toEqual([]);
  });

  // 【補足】閾値ちょうどの人間ターンが経過したら 2 回目の注入となり、簡略版（sparse）が出る。
  it('attaches a sparse reminder once the turn gap has passed', () => {
    const messages: Message[] = [autoModeMsg()];
    for (
      let i = 0;
      i < AUTO_MODE_ATTACHMENT_CONFIG.TURNS_BETWEEN_ATTACHMENTS;
      i++
    ) {
      messages.push(humanTurn());
    }
    // Second attachment of this stint → sparse.
    // この区間（stint）で 2 回目の添付なので sparse になる。
    expect(getAutoModeAttachments('auto', messages)).toEqual([
      { type: 'auto_mode', reminderType: 'sparse' },
    ]);
  });

  // 【補足】一度オートモードを抜けて（auto_mode_exit）入り直すと full/sparse の回数カウントがリセットされる。
  it('restarts the full/sparse cycle after leaving and re-entering', () => {
    const messages: Message[] = [
      autoModeMsg(),
      autoModeMsg(),
      autoModeExitMsg(),
    ];
    for (
      let i = 0;
      i < AUTO_MODE_ATTACHMENT_CONFIG.TURNS_BETWEEN_ATTACHMENTS;
      i++
    ) {
      messages.push(humanTurn());
    }
    // The exit boundary hides the earlier attachments, so this is #1 again.
    // 終了の境界より前の添付は数えないので、これは再び 1 回目扱いになる。
    expect(getAutoModeAttachments('auto', messages)).toEqual([
      { type: 'auto_mode', reminderType: 'full' },
    ]);
  });
});

// 【補足】終了通知は「一度抜けた」というフラグを AutoClassifier（オートモードの分類器）が
// セッション ID ごとに保持し、それを読み出して 1 回だけ消費する仕組み。各テスト前に新しい分類器を作り状態を分離する。
describe('getAutoModeExitAttachment', () => {
  let classifier: AutoClassifier;

  beforeEach(() => {
    classifier = new AutoClassifier();
  });

  // 【補足】フラグが立っていなければ何も出さない。
  it('returns nothing when auto mode was never left', () => {
    expect(getAutoModeExitAttachment(classifier, 'session-1', 'default')).toEqual([]);
  });

  // 【補足】1 回目の呼び出しで通知を出し、フラグが消費されるので 2 回目は空になる（重複通知の防止）。
  it('emits once after auto mode was left', () => {
    classifier.setNeedsExitAttachment('session-1', true);
    expect(getAutoModeExitAttachment(classifier, 'session-1', 'default')).toEqual([
      { type: 'auto_mode_exit' },
    ]);
    expect(getAutoModeExitAttachment(classifier, 'session-1', 'default')).toEqual([]);
  });

  // 【補足】抜けた後、通知する前に再びオートモード（'auto'）に戻った場合は「抜けた」通知は不要なので破棄する。
  it('discards the notice when auto mode was re-entered first', () => {
    classifier.setNeedsExitAttachment('session-1', true);
    expect(getAutoModeExitAttachment(classifier, 'session-1', 'auto')).toEqual([]);
  });

  // The reason the flag hangs off the session rather than the module: in a
  // process running two sessions, one leaving Auto must not announce an exit
  // in the other's transcript.
  //
  // 日本語
  // フラグをモジュール全体ではなくセッションに持たせている理由: 2 つのセッションを動かすプロセスで、
  // 一方がオートモードを抜けたときに、もう一方のトランスクリプトへ終了を通知してはいけないため。
  it('keeps the notice inside the session that left auto mode', () => {
    const other = new AutoClassifier();
    classifier.setNeedsExitAttachment('session-1', true);
    expect(getAutoModeExitAttachment(other, 'session-2', 'default')).toEqual([]);
    expect(getAutoModeExitAttachment(classifier, 'session-1', 'default')).toEqual([
      { type: 'auto_mode_exit' },
    ]);
  });

  // 【補足】ホスト（呼び出し側）が分類器を渡していない（undefined）環境でも例外にならず空を返すこと。
  it('emits nothing when the host never threaded a config', () => {
    expect(getAutoModeExitAttachment(undefined, 'session-1', 'default')).toEqual([]);
  });
});

// 【補足】UltraCode の通知。引数 1 つ目は「現在 UltraCode が有効か」、2 つ目は会話履歴。
// 下の ultraEnter / ultraExit は過去の開始・終了添付を履歴上に再現するヘルパー。
describe('getUltraEffortAttachments', () => {
  const ultraEnter = (reminderType: 'full' | 'sparse' = 'full') =>
    attachmentMsg(
      new UltraEffortEnterAttachment({
        type: 'ultra_effort_enter',
        reminderType,
      }),
    );
  const ultraExit = () =>
    attachmentMsg(new UltraEffortExitAttachment({ type: 'ultra_effort_exit' }));

  // 【補足】有効になった最初のユーザーターンでは詳細版（full）の開始通知を出す。
  it('emits a full reminder on the first active user turn', () => {
    expect(getUltraEffortAttachments(true, [])).toEqual([
      { type: 'ultra_effort_enter', reminderType: 'full' },
    ]);
  });

  // 【補足】開始通知から通常ユーザーターンが TURNS_BETWEEN_MAINTENANCE（10）回経ったら維持用の sparse 通知を出す。
  it('emits a sparse reminder after ten ordinary user turns', () => {
    const messages: Message[] = [ultraEnter()];
    for (
      let i = 0;
      i < ULTRA_EFFORT_ATTACHMENT_CONFIG.TURNS_BETWEEN_MAINTENANCE;
      i++
    ) {
      messages.push(humanTurn());
    }
    expect(getUltraEffortAttachments(true, messages)).toEqual([
      { type: 'ultra_effort_enter', reminderType: 'sparse' },
    ]);
  });

  // 【補足】ツール結果（紐付けあり/なし）や isMeta（システムが差し込んだ内部メッセージ）は
  // 人間のターンとして数えないので、30 件あっても維持通知は出ない。
  it('does not count tool-result or meta user messages', () => {
    const meta = { ...humanTurn(), isMeta: true } as Message;
    const messages: Message[] = [ultraEnter()];
    for (let i = 0; i < 10; i++) {
      messages.push(toolResultTurn(), unlinkedToolResultTurn(), meta);
    }
    expect(getUltraEffortAttachments(true, messages)).toEqual([]);
  });

  // 【補足】3 段階の確認:
  // 1. 開始通知の後に無効になったら終了通知（ultra_effort_exit）を 1 回出す。
  // 2. 既に終了通知が履歴にあれば重ねて出さない。
  // 3. 終了後に再び有効になったら full の開始通知からやり直す。
  it('emits one exit after leaving and a full reminder after re-entering', () => {
    expect(getUltraEffortAttachments(false, [ultraEnter()])).toEqual([
      { type: 'ultra_effort_exit' },
    ]);
    expect(
      getUltraEffortAttachments(false, [ultraEnter(), ultraExit()]),
    ).toEqual([]);
    expect(
      getUltraEffortAttachments(true, [ultraEnter(), ultraExit()]),
    ).toEqual([{ type: 'ultra_effort_enter', reminderType: 'full' }]);
  });
});
