package com.alibaba.qwen.code.managedagent.contracts.event;

/**
 * The managed-event-envelope/1 contract mirrored to Java: the distribution
 * notice an EventTransport publishes after a commit — an
 * {@code authoritative_journal} fact for cross-node wake, or a
 * {@code public_event} row for materialization. The ten fields are frozen by
 * packages/core/src/managed-runtime/contracts/managed-event-envelope-v1.schema.json;
 * see {@link ManagedEventEnvelopes} for the derivation, validation and digest
 * semantics.
 *
 * 日本語
 * Java に移した managed-event-envelope/1 契約。EventTransport が
 * コミット後に公開する配信通知で、ノードをまたぐ起動要求用の {@code authoritative_journal} の記録、
 * または具体化用の {@code public_event} レコードを通知する。10 フィールドは
 * packages/core/src/managed-runtime/contracts/managed-event-envelope-v1.schema.json で
 * 固定している。生成、検証、ダイジェストの規則は
 * {@link ManagedEventEnvelopes} を参照。
 */
public record ManagedEventEnvelope(int v, String sessionId, String tenantId,
        String workspaceId, String stream, long sequence, String eventId,
        String kind, long occurredAt, PayloadRef payloadRef) {
    /** The body this envelope binds, by digest only — the body never travels. （このエンベロープがダイジェストによって結び付ける本文。本文自体は転送しない。） */
    public record PayloadRef(String digest) {
    }
}
