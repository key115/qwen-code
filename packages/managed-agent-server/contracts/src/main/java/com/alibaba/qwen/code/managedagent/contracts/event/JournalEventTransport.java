package com.alibaba.qwen.code.managedagent.contracts.event;

import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;

/**
 * The authoritative-journal wire (design 2026-10-04-managed-agent-event-transport,
 * phase MQ2b). An after-commit publication point on {@link ManagedSessionStore#commit}
 * hands the committed journal record (the raw record bytes) to this port. It is
 * distinct from the {@link EventTransport} hub seam, which carries the public
 * event stream that MQ2c wires as the {@code public_event} envelope extension.
 *
 * <p>Implementer contract: invoked synchronously from the after-commit hook on
 * the committing thread, so an implementation must not block; and a publication
 * failure must be logged and swallowed, never propagated — it surfaces only as a
 * wake/materialization delay, because consumers reconcile against SQL and never
 * treat the broker as recovery evidence (the #12380 constraint).
 *
 * 日本語
 * 正本ジャーナルの配信経路（設計 2026-10-04-managed-agent-event-transport、
 * 段階 MQ2b）。{@link ManagedSessionStore#commit} のコミット後の
 * 公開処理が、コミット済みジャーナルレコードの生のバイト列をこのインターフェースに渡す。
 * 公開イベントストリームを運ぶ {@link EventTransport} ハブの接続点とは別であり、
 * 公開側は MQ2c で {@code public_event} エンベロープの拡張として接続する。
 *
 * <p>実装はコミット中のスレッドのコミット後フックから同期的に呼ばれるため、ブロックしてはならない。
 * 公開時の失敗はログに記録して処理を続け、伝播させない。利用側は SQL と照合し、
 * Broker を復旧の証拠とはみなさないので、影響は起動や具体化の遅延だけとなる（#12380 の制約）。
 */
public interface JournalEventTransport {
    public void publishCommitted(byte[] recordBytes);
}
