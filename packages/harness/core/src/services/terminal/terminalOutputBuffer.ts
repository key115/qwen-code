/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: PTY 端末セッションの生の出力（ANSI エスケープを含む文字列）を、
// メモリ上限付きで保持するバッファ。長時間動くプロセスの出力を無制限に溜めるとメモリを圧迫するため、
// 「先頭（head）」と「末尾（tail）」だけを残し、中間は捨てて省略文字数だけ数える。
// 呼び出し元: packages/harness/core/src/services/pty/ptySessionService.ts
// （PTY からのデータを append()、状態取得時に raw_tail として tailText() を返す）。

// 【補足】先頭と末尾を残すリングバッファ風の出力バッファ。
// 例: maxChars=10 なら head に最初の 5 文字、tail に最新の 5 文字を保持し、
// 間の文字は omittedChars に数だけ記録して「[... N characters omitted ...]」と表示する。
export class TerminalOutputBuffer {
  private readonly headBudget: number;
  private readonly tailBudget: number;
  private head = '';
  // 【補足】末尾はチャンク（受信単位）の配列で持ち、毎回の文字列連結コストを避けている。
  private tailChunks: string[] = [];
  private tailLength = 0;
  private omittedChars = 0;

  // 【補足】既定の上限は 1M 文字。その半分を head、残りを tail の予算に割り当てる。
  constructor(private readonly maxChars = 1024 * 1024) {
    this.headBudget = Math.floor(maxChars / 2);
    this.tailBudget = maxChars - this.headBudget;
  }

  // 【補足】出力チャンクを追加する。
  //  1. head に空きがあれば、入る分だけ head に入れ、残りを tail 側へ回す
  //  2. tail にチャンクを積む
  //  3. tail が予算を超えたら、古いチャンクから捨てる（一部だけはみ出す場合は先頭を切り詰める）
  //     捨てた文字数は omittedChars に加算
  // maxChars <= 0 の場合は何も保持せず、全文字を省略扱いにする。
  append(chunk: string): void {
    if (!chunk) return;
    if (this.maxChars <= 0) {
      this.omittedChars += chunk.length;
      return;
    }

    if (this.head.length < this.headBudget) {
      const remainingHead = this.headBudget - this.head.length;
      if (chunk.length <= remainingHead) {
        this.head += chunk;
        return;
      }
      this.head += chunk.slice(0, remainingHead);
      chunk = chunk.slice(remainingHead);
    }

    this.tailChunks.push(chunk);
    this.tailLength += chunk.length;

    while (this.tailLength > this.tailBudget && this.tailChunks.length > 0) {
      const overflow = this.tailLength - this.tailBudget;
      const front = this.tailChunks[0];
      if (front.length <= overflow) {
        this.tailChunks.shift();
        this.tailLength -= front.length;
        this.omittedChars += front.length;
      } else {
        this.tailChunks[0] = front.slice(overflow);
        this.tailLength -= overflow;
        this.omittedChars += overflow;
        break;
      }
    }
  }

  // 【補足】出力の最後の部分を最大 maxChars 文字（既定 12000）で返す。モデルに返す raw_tail 用。
  // - tail だけで足りれば tail の末尾 maxChars 文字
  // - 足りなければ「head の末尾 + 省略マーカー + tail」で埋める（マーカーすら入らなければマーカーの末尾だけ）
  tailText(maxChars = 12000): string {
    if (this.tailLength >= maxChars) {
      return this.sliceTailFromEnd(maxChars);
    }
    const marker = this.omittedMarker();
    const tailStr = this.materializeTail();
    const need = maxChars - tailStr.length;
    if (need <= marker.length) {
      return marker.slice(marker.length - need) + tailStr;
    }
    const headNeed = need - marker.length;
    const headPart =
      this.head.length > headNeed
        ? this.head.slice(this.head.length - headNeed)
        : this.head;
    return headPart + marker + tailStr;
  }

  // 【補足】保持している全体（head + 省略マーカー + tail）を返す。省略が無ければマーカーは付けない。
  toString(): string {
    const tail = this.materializeTail();
    if (this.omittedChars <= 0) {
      return this.head + tail;
    }
    return this.head + this.omittedMarker() + tail;
  }

  // 【補足】tail のチャンク配列を 1 つの文字列に結合して返す。結合結果を配列に書き戻して
  // キャッシュし、次回以降の再結合を避ける（遅延結合）。
  private materializeTail(): string {
    if (this.tailChunks.length === 0) return '';
    if (this.tailChunks.length === 1) return this.tailChunks[0];
    const joined = this.tailChunks.join('');
    this.tailChunks = [joined];
    return joined;
  }

  private sliceTailFromEnd(maxChars: number): string {
    const tail = this.materializeTail();
    return tail.slice(tail.length - maxChars);
  }

  // 【補足】省略された文字数を示すマーカー文字列（省略が無ければ空文字）。
  private omittedMarker(): string {
    if (this.omittedChars <= 0) return '';
    return `\n[... ${this.omittedChars} characters omitted ...]\n`;
  }
}
