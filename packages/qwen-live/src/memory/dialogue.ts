/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Realtime（音声対話）セッションから非同期・順不同で届く
// 「ユーザー発話の文字起こし」「アシスタント応答（つなぎの filler と本回答 normal）」を、
// 入力アイテム ID（inputItemId）単位で突き合わせ、正しい順序（ユーザー → filler → 本回答）で
// 記憶セッション（MemorySession.recordUser/recordAssistant）へ渡す整列バッファ。
// - 生成元: packages/qwen-live/src/orchestrator/live-session.ts の attachMemory 相当の処理で
//   new MemoryDialogueCollector({ recordUser, recordAssistant }) される。
// - 終了: 同ファイルの detachMemory() で close() される（残りを強制的に吐き出す）。
// なぜ必要か: 音声認識の文字起こしはアシスタント応答より後に届くことがあり、そのまま記録すると
// 「応答 → 質問」の逆順になって recorder.ts のターン組み立て（ユーザー発話起点）が壊れるため。

// 【補足】外部から accept() に渡すイベント 1 件。
// - inputItemId: Realtime API の会話アイテム ID（ユーザー入力 1 回ごとに 1 つ）
// - source: 'filler' は本回答前のつなぎ発話（「少々お待ちください」等）、'normal' は本回答
// - interrupted: ユーザーが割り込んで応答が途中で止まったか
export interface MemoryDialogueEvent {
  inputItemId: string;
  role: 'user' | 'assistant';
  text: string;
  source?: 'normal' | 'filler';
  interrupted?: boolean;
}

// 【補足】整列済みの発話を受け取る出力先。実体は MemorySession（session.ts）へ委譲するアダプター。
export interface MemoryDialogueSink {
  recordUser(text: string): void;
  recordAssistant(
    text: string,
    options: { source: 'normal' | 'filler'; interrupted: boolean },
  ): void;
}

interface Answer {
  text: string;
  interrupted: boolean;
}

// 【補足】入力アイテム 1 件分の途中状態。userRecorded / fillerRecorded は「もう sink に渡したか」の
// フラグで、同じ発話を二重に記録しないために使う（本回答 answer は渡した直後にエントリごと完了扱いにするのでフラグ不要）。
interface Input {
  user?: string;
  userRecorded: boolean;
  filler?: Answer;
  fillerRecorded: boolean;
  answer?: Answer;
}

// 【補足】同時に追跡する入力アイテム数の上限。超えたら最古のものを（分かっている範囲で）吐き出して捨てる。
const CAPACITY = 256;

export class MemoryDialogueCollector {
  // Null entries retain recently completed IDs without retaining their text.
  // null のエントリは「最近完了した ID」を、本文を保持せずに覚えておくためのもの。
  // 【補足】Map は挿入順を保つ（JavaScript の仕様）ので、Java の LinkedHashMap のように
  // 「入力が来た順」のキューとしても使っている。完了済み ID を null で残すことで、遅れて届いた
  // 同じ ID のイベントで新しいターンが再作成されるのを防ぐ（beginInput の has() 判定）。
  private readonly inputs = new Map<string, Input | null>();
  private closed = false;

  constructor(private readonly sink: MemoryDialogueSink) {}

  // 【補足】ユーザー入力が確定（input commit）したときに呼ばれ、その ID の受付枠を作る。
  // 枠が無い ID のイベントは accept() で無視されるので、これが「このアタッチメントに属するターン」の登録になる。
  // 不正な ID・既知の ID（完了済み null 含む）は無視。上限到達時は最古の枠を可能な範囲で記録してから捨てる。
  beginInput(inputItemId: string): void {
    if (
      this.closed ||
      typeof inputItemId !== 'string' ||
      !inputItemId.trim() ||
      this.inputs.has(inputItemId)
    ) {
      return;
    }
    if (this.inputs.size === CAPACITY) {
      const oldest = this.inputs.entries().next().value;
      if (oldest) {
        if (oldest[1]) this.emitKnown(oldest[1]);
        this.inputs.delete(oldest[0]);
      }
    }
    this.inputs.set(inputItemId, {
      userRecorded: false,
      fillerRecorded: false,
    });
    this.drain();
  }

  accept(event: MemoryDialogueEvent): void {
    if (this.closed || typeof event.text !== 'string') return;
    // Registration belongs to this attachment's input-commit callback. An
    // unmatched late response must never open a turn in a new attachment.
    // 枠の登録はこのアタッチメントの input-commit コールバック（beginInput）の役目。
    // 対応の取れない遅延応答が、新しいアタッチメントで勝手にターンを開いてはならない。
    // 【補足】処理の流れ:
    // 1. 枠が無い ID は無視（前のセッションの遅延イベントなど）
    // 2. ユーザー発話の文字起こしが空 → このターンは記録不要として完了扱い（null）にする
    // 3. ユーザー発話・filler・本回答をそれぞれ「最初に届いたもの」だけ保存（??= は未設定時のみ代入）
    // 4. drain() で順序が確定した分を sink に流す
    const input = this.inputs.get(event.inputItemId);
    const text = event.text.trim();
    if (!input) return;
    if (event.role === 'user' && !text) {
      this.inputs.set(event.inputItemId, null);
      this.drain();
      return;
    }
    if (!text) return;
    if (event.role === 'user') {
      input.user ??= text;
    } else if (event.role === 'assistant') {
      const answer = { text, interrupted: event.interrupted === true };
      if (event.source === 'filler') input.filler ??= answer;
      else if (event.source === undefined || event.source === 'normal') {
        input.answer ??= answer;
      } else {
        return;
      }
    } else {
      return;
    }
    this.drain();
  }

  // 【補足】未完了の枠も含めて、分かっている発話をすべて強制的に吐き出す（force=true）。
  flush(): void {
    if (!this.closed) this.drain(true);
  }

  // 【補足】セッション切り離し時（live-session.ts の detachMemory()）に呼ばれる。flush 後は以降のイベントを全て無視する。
  close(): void {
    if (this.closed) return;
    this.flush();
    this.closed = true;
    this.inputs.clear();
  }

  // 【補足】1 つの枠について、まだ渡していない発話を ユーザー → filler → 本回答 の順に sink へ渡す。
  // ユーザー発話が未着なら何もしない（アシスタント発話だけを先に記録すると recorder.ts 側で捨てられるため）。
  private emitKnown(input: Input): void {
    if (!input.user) return;
    if (!input.userRecorded) {
      input.userRecorded = true;
      this.sink.recordUser(input.user);
    }
    if (input.filler && !input.fillerRecorded) {
      input.fillerRecorded = true;
      this.sink.recordAssistant(input.filler.text, {
        source: 'filler',
        interrupted: input.filler.interrupted,
      });
    }
    if (input.answer) {
      this.sink.recordAssistant(input.answer.text, {
        source: 'normal',
        interrupted: input.answer.interrupted,
      });
    }
  }

  // 【補足】入力順に枠を見ていき、順序が確定した分だけ sink に流して完了（null）にする。
  // 1. 未完了（非 null）の枠を入力順に取り出す（型ガード `entry is [string, Input]` で null を除外した型にする）
  // 2. 先頭の枠のユーザー発話が未着なら止まる（後ろの枠を先に記録すると順序が崩れるため）。force 時は止まらない
  // 3. 分かっている発話を記録する
  // 4. 本回答が届いた／後ろの枠にユーザー発話が来た（＝このターンは終わった）／force のときは完了にして次へ。
  //    それ以外は本回答待ちなのでここで止まる
  // 例: 枠 A（ユーザー発話のみ）と枠 B（ユーザー発話あり）がある → A のユーザー発話を記録し、
  //     B にユーザー発話があるので A は回答なしで完了 → B のユーザー発話を記録して回答待ち。
  private drain(force = false): void {
    const pending = [...this.inputs].filter(
      (entry): entry is [string, Input] => entry[1] !== null,
    );
    for (const [index, [id, input]] of pending.entries()) {
      if (!input.user && !force) break;
      this.emitKnown(input);
      const followedByUser = pending
        .slice(index + 1)
        .some(([, next]) => next.user !== undefined);
      if (force || input.answer || followedByUser) {
        this.inputs.set(id, null);
      } else {
        break;
      }
    }
  }
}
