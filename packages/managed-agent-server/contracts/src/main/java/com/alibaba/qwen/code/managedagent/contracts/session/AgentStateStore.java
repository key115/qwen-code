package com.alibaba.qwen.code.managedagent.contracts.session;

/**
 * The full Managed Agent state surface, composed of the role interfaces.
 * Consumers inject the narrowest role they use; this composite remains for
 * implementations and tests that need the whole surface. Nested records and
 * constants resolve through inheritance from the role that owns them.
 *
 * 日本語
 * 各役割のインターフェースをまとめた Managed Agent 状態ストアの全操作。利用側には必要最小限の役割を注入し、
 * 操作全体を必要とする実装とテストではこの複合型を使う。ネストしたレコードと定数は、それらを所有する役割から継承する。
 */
public interface AgentStateStore extends
        SessionAdmissionStore,
        SessionLifecycleStore,
        SessionQueryStore,
        SessionPolicyStore,
        EventProjectionStore,
        TurnExecutionStore {
}
