package com.alibaba.qwen.code.managedagent.workspace.runtime;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerOperations;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;

/**
 * Resolves the Runtime a Managed Web Terminal relays to. The handshake
 * admission (readable, active, Shell, OPERATOR) is owned by
 * {@link ManagedAgentService#admitTerminalSession}; this service adds the
 * terminal deployment opt-in and requires the Session's own binding to be
 * READY, undrained and terminal-capable. Every ambiguous or non-terminal
 * state fails closed; the relay never falls back to another Runtime.
 *
 * Managed Web Terminal の中継先 Runtime を解決する。ハンドシェイクの受け入れ（読み取り可能、
 * アクティブ、Shell、OPERATOR）は ManagedAgentService.admitTerminalSession が担う。
 * このサービスはデプロイでのターミナルの明示的な有効化と、Session 自身のバインディングが READY
 * かつ未排出でターミナル対応であることを追加で要求する。曖昧または非対応の状態はすべて拒否し、
 * 別の Runtime に切り替えない。
 */
public final class WorkspaceTerminalRelayService {
    private final ManagedAgentService sessions;
    private final RuntimeBrokerOperations broker;
    private final ManagedAgentSettings settings;

    public WorkspaceTerminalRelayService(ManagedAgentService sessions,
            RuntimeBrokerOperations broker, ManagedAgentSettings settings) {
        this.sessions = sessions;
        this.broker = broker;
        this.settings = settings;
    }

    /** The admitted, terminal-capable binding the relay connects to. （中継が接続する、受理済みでターミナル対応のバインディング。） */
    public RuntimeBindingRecord admit(String tenantId, String actorId,
            String sessionId) {
        requireEnabled();
        sessions.admitTerminalSession(tenantId, actorId, sessionId);
        return terminalBinding(tenantId, sessionId);
    }

    /** The Session's current terminal-capable binding. The upgrade re-reads
     *
     * Session の現在のターミナル対応バインディング。チケットはバインディングを指定するがリースを保持
     * しないため、アップグレード時にここで再読込する。
     * it here because a ticket names the binding but never stores its lease. */
    public RuntimeBindingRecord terminalBinding(String tenantId, String sessionId) {
        requireEnabled();
        RuntimeBindingRecord binding =
                broker.findLatestBindingByHarnessSession(tenantId, sessionId);
        if (binding == null
                || binding.getState() != RuntimeBindingRecord.State.READY
                || binding.isDrainRequested()
                || binding.getLease() == null
                || binding.getRequest() == null
                || !WorkspaceExecutionProfile.TERMINAL_CAPABILITY_DIGEST.equals(
                        binding.getRequest().getScope().getCapabilityDigest())) {
            throw new ManagedAgentException(409, "workspace_unavailable",
                    "The Session runtime does not admit a terminal.");
        }
        return binding;
    }

    private void requireEnabled() {
        if (!settings.getRuntimeBroker().isWebTerminal()) {
            throw new ManagedAgentException(409, "workspace_unavailable",
                    "The Managed web terminal is not enabled.");
        }
    }
}
