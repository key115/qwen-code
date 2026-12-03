/**
 * @license
 * Copyright 2026 Alibaba Group Holding Limited
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 * Adapted to TypeScript from qwen-omni-realtime-agent; modified for Qwen Live.
 */

import { DEFAULT_MEMORY_CONFIG, type MemoryConfig } from './config.js';

// 【補足】このファイルの役割: 会話の発話を「ターン」（ユーザー発話 1 つ + アシスタント応答 1 つ）に組み立て、
// 数ターンずつ「セグメント」（過去会話検索の単位）に区切る純粋なロジック（DB には触らない）。
// - 利用者: memory/session.ts の MemorySession。recordUser/recordAssistant から onUserText/onAssistantText を呼び、
//   戻り値の RecordResult（確定したターン・セグメント）を SQLite に書き込む。
// - セグメントの区切り条件は config の segment セクション（ターン数・文字数・沈黙時間）。
// 例（maxTurns=4）: ターン 0〜3 が溜まった状態でターン 4 が確定すると、0〜3 が 1 セグメントとして切り出され、
// 4 は次のセグメントの先頭になる。

// 【補足】1 ターン分のデータ。*Ts は表示用のローカル時刻文字列 'YYYY-MM-DD HH:MM:SS'、*Epoch は Unix 秒。
// provisionalAnswer=true は、asstText が本回答ではなく filler（つなぎ発話）で暫定的に埋まっていることを示す。
export interface DialogueTurn {
  turnIdx: number;
  userText: string;
  userTs: string;
  userEpoch: number;
  asstText: string;
  asstTs: string;
  asstEpoch: number;
  interrupted: boolean;
  provisionalAnswer: boolean;
}

export interface DialogueSegment {
  turns: DialogueTurn[];
  cutReason: string;
}

// 【補足】onUserText 等の戻り値。turn は今回確定したターン、segment は今回区切られたセグメント（どちらも無い場合あり）。
// 呼び出し側（session.ts の persist()）は segment → turn の順で DB に書く。
export interface RecordResult {
  turn?: DialogueTurn;
  segment?: DialogueSegment;
}

// 【補足】ローカルタイムゾーンでの 'YYYY-MM-DD HH:MM:SS' 文字列にする（toISOString() は UTC になるため使わない）。
// observer.ts / updater.ts も日付部分（slice(0, 10)）を取り出すのに使う。
export function formatTimestamp(moment: Date): string {
  const part = (value: number) => String(value).padStart(2, '0');
  return `${moment.getFullYear()}-${part(moment.getMonth() + 1)}-${part(moment.getDate())} ${part(moment.getHours())}:${part(moment.getMinutes())}:${part(moment.getSeconds())}`;
}

// 【補足】ターン組み立て・セグメント分割の状態機械。
// - pending: ユーザー発話は来たが、まだ本回答が来ていない（＝未確定の）ターン
// - tail: 確定済みだが、まだセグメントとして切り出されていないターン列（現在組み立て中のセグメント）
// - nextTurnIdx: 次に割り当てるターン番号。同じセッションに再接続したとき番号が重複しないよう、
//   session.ts が DB の MAX(turn_idx)+1 を firstTurnIdx として渡す。
export class DialogueRecorder {
  private nextTurnIdx: number;
  private pending?: DialogueTurn;
  private tail: DialogueTurn[] = [];

  constructor(
    private readonly config: MemoryConfig['segment'] = DEFAULT_MEMORY_CONFIG.segment,
    firstTurnIdx = 0,
  ) {
    this.nextTurnIdx = firstTurnIdx;
  }

  // 【補足】ゲッターはどちらもコピーを返す（呼び出し側が内部状態を書き換えられないように）。
  get pendingTurn(): DialogueTurn | undefined {
    return this.pending ? { ...this.pending } : undefined;
  }

  // 【補足】まだ DB のセグメントになっていない直近ターン。retrieval.ts の searchDialogue() が
  // 「今この会話で話したばかりの内容」も検索対象にするために使う（session.ts の performRetrieve() 経由）。
  get tailTurns(): DialogueTurn[] {
    return this.tail.map((turn) => ({ ...turn }));
  }

  // 【補足】ユーザー発話を受け取る。前のターンが未確定なら（本回答が来なかったとして）先に確定させ、
  // 新しいターンを pending として開く。戻り値は「前のターンの確定結果」。
  onUserText(text: unknown, moment = new Date()): RecordResult {
    if (typeof text !== 'string' || !text.trim()) return {};
    const result = this.closePending();
    this.pending = {
      turnIdx: this.nextTurnIdx++,
      userText: text.trim(),
      userTs: formatTimestamp(moment),
      userEpoch: Math.floor(moment.getTime() / 1000),
      asstText: '',
      asstTs: '',
      asstEpoch: 0,
      interrupted: false,
      provisionalAnswer: false,
    };
    return result;
  }

  // 【補足】アシスタント発話を受け取る。
  // - ユーザー発話の無い（pending が無い）応答や、未知の source は無視
  // - source='filler'（つなぎ発話）: 応答がまだ空のときだけ暫定的に入れる。ターンは確定させない
  // - source='normal'（本回答）: filler を上書きしてターンを確定する（closePending()）
  // Object.assign(target, {...}) は複数フィールドを一括で上書きする書き方。
  onAssistantText(
    text: unknown,
    options: { source?: string; interrupted?: boolean; moment?: Date } = {},
  ): RecordResult {
    const source = options.source ?? 'normal';
    if (
      typeof text !== 'string' ||
      !text.trim() ||
      !this.pending ||
      !['normal', 'filler'].includes(source)
    )
      return {};
    const authoritative = source === 'normal';
    if (!authoritative && this.pending.asstText) return {};
    const moment = options.moment ?? new Date();
    Object.assign(this.pending, {
      asstText: text.trim(),
      asstTs: formatTimestamp(moment),
      asstEpoch: Math.floor(moment.getTime() / 1000),
      interrupted: options.interrupted === true,
      provisionalAnswer: !authoritative,
    });
    return authoritative ? this.closePending() : {};
  }

  // 【補足】セッション終了時に未確定ターンを強制確定する（session.ts の flush() から）。
  flush(): RecordResult {
    return this.closePending();
  }

  // 【補足】溜まっている tail を理由付きでセグメントとして切り出し、tail を空にする。
  // 外部からはセッション終了時（reason='session_end'）に、内部からは区切り条件成立時に呼ばれる。
  cutTail(reason = 'session_end'): DialogueSegment | undefined {
    if (!this.tail.length) return undefined;
    const segment = { turns: this.tail, cutReason: reason };
    this.tail = [];
    return segment;
  }

  // 【補足】pending のターンを確定する。区切り条件が成立していれば「新しいターンを入れる前に」既存の tail を
  // セグメントとして切り出し、それから確定ターンを tail に追加する（確定ターンは次のセグメントの先頭になる）。
  private closePending(): RecordResult {
    const turn = this.pending;
    this.pending = undefined;
    if (!turn) return {};
    const reason = this.cutReasonFor(turn);
    const segment = reason ? this.cutTail(reason) : undefined;
    this.tail.push(turn);
    return { turn, ...(segment ? { segment } : {}) };
  }

  // 【補足】incoming（これから tail に入るターン）を迎える前に tail を区切るべきか判定し、理由を返す。
  // 1. max_turns: tail のターン数が maxTurns（既定 4）に達した
  // 2. max_chars: tail のユーザー + アシスタントの合計文字数が maxChars（既定 1000）以上
  // 3. silence_gap: tail が minTurnsBeforeGapCut（既定 2）ターン以上あり、直前ターンの終了から
  //    incoming のユーザー発話まで silenceGapSec（既定 60 秒）以上空いた（話題が変わった可能性が高い）
  // 区切らないなら undefined。
  private cutReasonFor(incoming: DialogueTurn): string | undefined {
    if (!this.tail.length) return undefined;
    if (this.tail.length >= this.config.maxTurns) return 'max_turns';
    if (
      this.tail.reduce(
        (total, turn) =>
          total + [...turn.userText].length + [...turn.asstText].length,
        0,
      ) >= this.config.maxChars
    )
      return 'max_chars';
    const previous = this.tail[this.tail.length - 1];
    if (
      this.config.silenceGapSec > 0 &&
      this.tail.length >= this.config.minTurnsBeforeGapCut &&
      previous &&
      incoming.userEpoch - (previous.asstEpoch || previous.userEpoch) >=
        this.config.silenceGapSec
    )
      return 'silence_gap';
    return undefined;
  }
}
