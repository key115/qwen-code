/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: autonomous-loop.ts の AutonomousLoopTickResolver（引数なしの `/loop` で
// 起動する自律ループの各ティックを、モデルに送るテキストへ展開する軽量リゾルバー）のテスト。
// 長いプリアンブル（「# Autonomous loop check」以降の行動指針）は初回だけ送り、配信が確認された後は
// 短いティック本文だけにしてトークンとプロンプトキャッシュを節約する。その「いつ全文を送るか」を検証する。
import { describe, expect, it } from 'vitest';
import {
  AUTONOMOUS_SENTINEL_DYNAMIC,
  AutonomousLoopTickResolver,
} from './autonomous-loop.js';

describe('AutonomousLoopTickResolver', () => {
  // 【補足】resolveAutonomous() を呼んだだけでは「送った」ことにならず、markDelivered() が呼ばれるまでは
  // 毎回全文（full=true）を返し続けることを確認する。ティックが途中で中断されてモデルに届かなかった場合に、
  // プリアンブルを送ったと誤認して以後ずっと省略してしまう事故を防ぐための 2 段階コミット。
  it('delivers the full preamble only after a tick is marked delivered', () => {
    const resolver = new AutonomousLoopTickResolver();

    const first = resolver.resolveAutonomous('dynamic');
    expect(first.full).toBe(true);
    expect(first.modelText).toContain('# Autonomous loop check');
    expect(first.modelText).toContain(
      '# Autonomous loop tick (dynamic pacing)',
    );

    const undelivered = resolver.resolveAutonomous('dynamic');
    expect(undelivered.full).toBe(true);
    expect(undelivered.modelText).toContain('# Autonomous loop check');

    resolver.markDelivered();
    const delivered = resolver.resolveAutonomous('dynamic');
    expect(delivered.full).toBe(false);
    expect(delivered.modelText).not.toContain('# Autonomous loop check');
    expect(delivered.modelText).toContain(
      '# Autonomous loop tick (dynamic pacing)',
    );
  });

  // 【補足】会話の圧縮（compaction）などで過去のプリアンブルが文脈から消えたとき、resetCache() で再び全文を送れることを確認する。
  it('re-delivers the full preamble after resetCache', () => {
    const resolver = new AutonomousLoopTickResolver();

    resolver.resolveAutonomous('cron');
    resolver.markDelivered();
    expect(resolver.resolveAutonomous('cron').full).toBe(false);

    resolver.resetCache();
    const tick = resolver.resolveAutonomous('cron');

    expect(tick.full).toBe(true);
    expect(tick.modelText).toContain('# Autonomous loop check');
  });

  // 【補足】'dynamic'（自己ペース）モードのティックには、ターンの最後に LoopWakeup を再度呼んで次回を
  // 予約する（re-arm）指示と、センチネル文字列が含まれることを確認する。これが無いとループが 1 回で止まる。
  it('uses the autonomous re-arm text for dynamic ticks', () => {
    const resolver = new AutonomousLoopTickResolver();
    const tick = resolver.resolveAutonomous('dynamic');

    expect(tick.modelText).toContain(AUTONOMOUS_SENTINEL_DYNAMIC);
    expect(tick.modelText).toContain('call LoopWakeup again');
    expect(tick.modelText).toContain('at the end of this turn');
  });
});
