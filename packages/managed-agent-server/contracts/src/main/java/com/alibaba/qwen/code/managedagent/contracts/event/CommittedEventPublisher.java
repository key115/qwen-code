package com.alibaba.qwen.code.managedagent.contracts.event;

import com.alibaba.qwen.code.managedagent.model.StoreModels.EventRecord;

import java.util.List;

/**
 * After-commit publication port of the store; the sole bean is
 * CompositeCommittedEventPublisher in the service package. EventTransport
 * deliberately mirrors this signature for the distribution-adapter role — a
 * change to the publication contract must be made in both files.
 *
 * 日本語
 * ストアがコミット後にイベントを公開するためのインターフェース。唯一の Bean はサービスパッケージの
 * CompositeCommittedEventPublisher である。配信用アダプターを担う
 * EventTransport は意図的に同じシグネチャにしており、公開契約を変える場合は両ファイルに反映する。
 */
public interface CommittedEventPublisher {
    public void publish(List<EventRecord> events);
}
