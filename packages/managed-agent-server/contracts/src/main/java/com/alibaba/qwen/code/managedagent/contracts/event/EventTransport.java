package com.alibaba.qwen.code.managedagent.contracts.event;

import com.alibaba.qwen.code.managedagent.model.StoreModels.EventRecord;

import java.util.List;

/**
 * Distribution adapter behind the after-commit seam (design
 * 2026-10-04-managed-agent-event-transport, phase MQ1). Implementations carry
 * copies of committed facts to other nodes; the local SessionEventHub fan-out
 * does not depend on them. MQ1 shipped no implementation; MQ2c adds
 * LiteTopicPublicEventTransport, present only when the event transport is
 * enabled.
 *
 * <p>Implementer contract, as pinned by CompositeCommittedEventPublisher:
 * publish is invoked synchronously from the after-commit hook on the
 * committing thread — do not block. A thrown RuntimeException is logged and
 * swallowed, never retried or propagated, so delivery is best-effort; an
 * Error is not isolated and propagates. The same list instance is handed to
 * the hub and then to every transport: it is borrowed for the duration of the
 * call, so copy anything that must outlive it.
 *
 * <p>This signature deliberately mirrors CommittedEventPublisher. The two
 * ports stay separate types — an EventTransport bean must not also be a
 * CommittedEventPublisher candidate, or the store's single-publisher
 * injection would become ambiguous once an implementation exists — so a
 * change to the publication contract must be made in both files.
 *
 * 日本語
 * コミット後の接続点に配置する配信アダプター（設計 2026-10-04-managed-agent-event-transport、
 * 段階 MQ1）。実装はコミット済みの記録のコピーをほかのノードに届ける。ローカルの
 * SessionEventHub による配信はこれに依存しない。MQ1 の時点では実装を同梱せず、
 * MQ2c でイベント転送を有効にした場合だけ LiteTopicPublicEventTransport を追加する。
 *
 * <p>実装側の契約は CompositeCommittedEventPublisher に従う。publish は
 * コミット中のスレッドのコミット後フックから同期的に呼ばれるためブロックしてはならない。RuntimeException は
 * ログに残して処理を続け、再試行も伝播もせず、配信は可能な範囲で行う。Error は隔離せず呼び出し元に伝播する。
 * ハブと各トランスポートには同じリストインスタンスが順に渡る。借用期間は呼び出し中だけなので、それ以降も必要なデータはコピーする。
 *
 * <p>シグネチャは意図的に CommittedEventPublisher とそろえている。EventTransport の
 * Bean が CommittedEventPublisher の候補にもなると、実装の追加時にストアへ注入する唯一の
 * パブリッシャーを決定できなくなる。2 つのインターフェースは独立した型を維持し、公開契約を変更する場合は両ファイルを変更する。
 */
public interface EventTransport {
    public void publish(List<EventRecord> events);
}
