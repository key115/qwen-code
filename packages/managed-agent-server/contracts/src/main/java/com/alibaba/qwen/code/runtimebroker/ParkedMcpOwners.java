package com.alibaba.qwen.code.runtimebroker;

import java.time.Duration;
import java.util.List;
import java.util.Optional;

/** Finds MCP owners left holding their mount by a Session whose journal is sealed. （Session のジャーナルが封印された後もマウントを保持する MCP 所有者を探す。） */
public interface ParkedMcpOwners {
    public record Owner(long id, String tenantId, String harnessSessionId, String bindingId,
            long generation, String runtimeSessionId, String storageKey) {
    }

    /** The next owners holding a mount, in id order after {@code afterId}. （{@code afterId} より後でマウントを保持している所有者を ID 順で取得する。） */
    public List<Owner> candidates(long afterId, int limit);

    /** The owners holding a mount on this storage. （このストレージのマウントを保持している所有者。） */
    public List<Owner> onStorage(String storageKey, int limit);

    /**
     * How long the owner's Session journal has been sealed; empty while it is not sealed, and while its
     * seal parks a Turn waiting for an Action, which resumes on this owner.
     *
     * 日本語
     * 所有者の Session ジャーナルの封印からの経過時間。未封印の場合や、封印時に Action
     * 待ちの Turn を待機させている場合は空。その Turn はこの所有者上で再開する。
     */
    public Optional<Duration> sealedFor(Owner owner);
}
