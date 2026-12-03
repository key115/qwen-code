/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 出站リクエスト用パイプラインの具象実装 CustomOutboundPipeline。
// バルブ（Valve）を単方向リンクリスト（各バルブが next を持つ）としてつなぎ、先頭から順に invoke する
// 「責務の連鎖（Chain of Responsibility）」パターン。Java の Servlet Filter や Tomcat の Valve と同じ発想。
// 組み立ては pipeline/outboundPipelineFactory.ts の buildCustomOutboundPipeline() が append() で行う。
import type { CustomRequest } from '../request/customRequest.js';
import type { CustomResponse } from '../response/customResponse.js';
import type { Pipeline } from './pipeline.js';
import type { Valve } from './valve/valve.js';

/**
 * Ordered valve-chain implementation.
 *
 * The assembly API is intentionally kept on the concrete implementation while
 * consumers can depend on the narrower {@link Pipeline} execution contract.
 *
 * 日本語
 * 順序付きのバルブ連鎖の実装。
 *
 * 組み立て用 API は意図的に具象実装側に置き、利用者はより狭い {@link Pipeline} の実行契約にだけ依存できるようにしている。
 * 【注意: 実装との差異】実際には pipeline.ts の Pipeline インターフェースにも insert()/append() が宣言されており、
 * 「狭い契約」にはなっていない。
 */
export class CustomOutboundPipeline implements Pipeline {
  // 【補足】valves は名前 → バルブの索引（重複登録の検出と insert() の位置指定用）。実行順は head からの next 連鎖で決まる。
  private readonly valves: Map<string, Valve> = new Map();
  private head: Valve | null = null;

  // 【補足】initialOutput は空の CustomResponse を作るファクトリー（通常 CustomResponse.initial）。
  // execute() のたびに新しい出力オブジェクトを用意し、各バルブがそこへ結果を書き込む。
  constructor(private readonly initialOutput?: () => CustomResponse) {}

  // 【補足】リクエストを流し、バルブ群が書き込んだ CustomResponse を返す。終端の TransportValve が output.raw に
  // fetch の Response を設定する。呼び出し元: impl/inference/inferenceSse.ts、provider/custom/request.ts。

  async execute(input: CustomRequest): Promise<CustomResponse> {
    if (!this.initialOutput) {
      throw new Error('pipeline has no initial output');
    }
    const output = this.initialOutput();
    await this.invoke(input, output);
    return output;
  }

  // 【補足】呼び出し側が用意した output を使って先頭バルブから実行する（execute() の内部でも使う）。
  async invoke(input: CustomRequest, output: CustomResponse): Promise<void> {
    if (this.head === null) {
      throw new Error('pipeline is empty');
    }
    await this.head.invoke(input, output);
  }

  /** Insert a valve after `prev`, or at the head when it is omitted. （`prev` の直後にバルブを挿入する。省略時（または prev が未登録の名前の場合）は先頭に挿入する。） */
  insert(name: string, valve: Valve, prev?: string): void {
    this.register(name, valve);

    const previous = prev === undefined ? undefined : this.valves.get(prev);
    if (!previous) {
      valve.setNext(this.head);
      this.head = valve;
      return;
    }

    valve.setNext(previous.getNext());
    previous.setNext(valve);
  }

  /** Append a valve at the tail, where it executes last. （末尾にバルブを追加する。最後に実行される。） */
  append(name: string, valve: Valve): void {
    this.register(name, valve);
    if (!this.head) {
      this.head = valve;
      return;
    }

    // 【補足】末尾まで next をたどる O(n) 走査。`!` は非 null 表明（non-null assertion）で、直前の while 条件で
    // null でないことが分かっているためコンパイラーに伝えている。
    let tail = this.head;
    while (tail.getNext()) {
      tail = tail.getNext()!;
    }
    tail.setNext(valve);
  }

  // 【補足】同名バルブの二重登録はエラーにする。
  private register(name: string, valve: Valve): void {
    if (this.valves.has(name)) {
      throw new Error(`valve ${name} already exists`);
    }
    this.valves.set(name, valve);
  }
}
