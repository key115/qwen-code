package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorktreeFiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.Admission;
import com.alibaba.qwen.code.managedagent.model.StoreModels.CommandRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionMutationCommand;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionMutationKind;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SyncRename;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.UUID;

final class AgentSessionCommands {
    private final AgentEventJournal eventJournal;
    private final AgentSessionPolicies sessionPolicies;
    private final AgentStoreRows storeRows;
    private final WorktreeFiles worktreeFiles;
    private final JdbcTemplate jdbc;
    private final Clock clock;
    private final JdbcManagedWorkspaceRegistry workspaces;
    private final boolean workspaceFilesEnabled;
    private final boolean workspaceShellEnabled;

    AgentSessionCommands(AgentEventJournal eventJournal,
            AgentSessionPolicies sessionPolicies,
            AgentStoreRows storeRows,
            WorktreeFiles worktreeFiles,
            JdbcTemplate jdbc,
            Clock clock,
            JdbcManagedWorkspaceRegistry workspaces,
            boolean workspaceFilesEnabled,
            boolean workspaceShellEnabled) {
        this.eventJournal = eventJournal;
        this.sessionPolicies = sessionPolicies;
        this.storeRows = storeRows;
        this.worktreeFiles = worktreeFiles;
        this.jdbc = jdbc;
        this.clock = clock;
        this.workspaces = workspaces;
        this.workspaceFilesEnabled = workspaceFilesEnabled;
        this.workspaceShellEnabled = workspaceShellEnabled;
    }

    // A bound Session may be renamed under the Workspace-files opt-in
    // (the service checks the caller's Workspace role and the Session's
    // creator-keyed execution facts); unarchive stays gated.
    // Workspace ファイル機能が有効ならバインド済み Session を改名できる。サービスが呼び出し元の
    // Workspace ロールと作成者単位の実行条件を検査する。アーカイブ解除には引き続きゲートを適用する。
    boolean boundRenameAllowed(SessionMutationKind kind) {
        return kind == SessionMutationKind.RENAME && workspaceFilesEnabled;
    }

    // Input admission records the supplied caller on the command
    // receipt, so the receipt's replay answers the actor who recorded it —
    // an OPERATOR's own retry of his own key — and not only the creator.
    // 入力の受理時に指定された呼び出し元をコマンドの受領記録に保存する。これにより作成者だけでなく、
    // 記録した操作主体である OPERATOR が自身のキーで再試行した場合にも結果を返せる。
    Admission insertTurnCommand(String tenantId, String operation,
            String idempotencyKey, String requestDigest, String sessionId,
            List<Map<String, Object>> input, String payloadDigest,
            String actorId) {
        // A per-turn admission takes no tenant guard. The Session row orders it
        // against lifecycle begin, requireOpen's locking reads of this storage's
        // alias (fence) and directory rows order it against migration fence
        // installation and physical fencing, and nothing later in this
        // transaction takes the guard. The Session lock comes first, so this
        // transaction's snapshot is taken after it.
        // Turn ごとの受け入れではテナントのガードを取らない。Session 行がライフサイクル開始との順序を
        // 定め、requireOpen によるこのストレージの別名（フェンス）とディレクトリ行のロック付き読み取り
        // が、移行フェンスの設定や実体のフェンシングとの順序を定める。この後もトランザクション内で
        // テナントのガードは取得しない。最初に Session をロックするため、スナップショットはその後に
        // 得る。
        SessionRecord session = storeRows.requireSessionForUpdate(tenantId, sessionId);
        sessionPolicies.requirePublicChildImmutable(session);
        // A bound Session's later Turn needs the same deployment opt-in as
        // its initial one; the service admits any caller holding OPERATOR
        // on the bound Workspace while the Session's creator-keyed
        // execution facts hold.
        // バインド済み Session の後続 Turn には初回と同じデプロイ側の明示的な有効化が必要である。
        // 作成者単位の実行条件が満たされる間は、バインドされた Workspace の OPERATOR 権限を持つ呼び出し
        // 元を受理する。
        if (session.workspace() != null && !workspaceFilesEnabled) {
            throw AgentSessionPolicies.workspaceExecutionUnavailable();
        }
        // The replay probe must not lock: a FOR UPDATE read that misses
        // next-key-locks a gap of the tenant-shared command index, and
        // concurrent admissions holding such gap locks deadlock when they
        // all try to insert into the same gap. The unique business key deduplicates
        // racing inserts instead, and the service replays on
        // DuplicateKeyException.
        // 再生の照会ではロックを取らない。テナント共有のコマンド索引で FOR UPDATE に該当行がない場合、
        // ネクストキーロックで空き範囲まで保持し、並行した挿入と競合する。競合する挿入の重複は業務上の
        // 一意キーで排除し、サービスが DuplicateKeyException 時に既存の結果を再生する。
        Optional<CommandRecord> existing = findCommand(tenantId, operation,
                idempotencyKey);
        if (existing.isPresent()) {
            requireReceiptVisibility(session, existing.get(), actorId);
            return replayCommand(tenantId, operation, idempotencyKey,
                    requestDigest);
        }
        if (WorkspaceToolProfiles.isPublicShell(session.toolProfile()) && !workspaceShellEnabled) {
            throw AgentSessionPolicies.workspaceExecutionUnavailable();
        }
        if (session.workspace() != null) {
            if (workspaces.isExternal(session.workspace()) || WorkspaceToolProfiles.isExternal(session.toolProfile())) {
                sessionPolicies.requireExternalTurnAllowed(tenantId, actorId, sessionId, session, input);
            }
            if (sessionPolicies.isSshWorkspace(session.workspace())) {
                AgentSessionPolicies.requireSshToolProfile(session.toolProfile());
                if (sessionPolicies.hasMcpServers(session)) {
                    throw AgentSessionPolicies.workspaceExecutionUnavailable();
                }
            }
            WorkspaceMigrationAdmission.requireOpenForAdmission(jdbc, tenantId, session.workspace().getStorageId());
        }
        if (!"ACTIVE".equals(session.status())) {
            throw new ManagedAgentException(409, "session_not_active",
                    "The Session does not accept new Turns.");
        }
        JdbcSessionWorktreeStore.requireReady(worktreeFiles, jdbc, tenantId, sessionId);
        ManagedConfigStore.requireOpen(jdbc, tenantId, sessionId);
        if (sessionPolicies.hasActiveTurn(tenantId, sessionId)) {
            throw new ManagedAgentException(409, "turn_active",
                    "The Session already has an active Turn.");
        }
        record QueuedInput(String messageId, String state, String turnId, String actorId, String inputJson) { }
        var queuedInputs = jdbc.query("SELECT message_id, state, turn_id, actor_id, input_json FROM ma_user_message"
                + " WHERE tenant_id = ? AND session_id = ? AND state IN ('queued', 'claimed', 'recovery_blocked')"
                + " ORDER BY sequence_number LIMIT 1",
                (row, index) -> new QueuedInput(row.getString(1), row.getString(2), row.getString(3), row.getString(4), row.getString(5)), tenantId, sessionId);
        if (!queuedInputs.isEmpty()) {
            var first = queuedInputs.getFirst();
            if (!"claimed".equals(first.state()) || first.turnId() != null
                    || !("user-queue:" + first.messageId()).equals(idempotencyKey) || !Objects.equals(actorId, first.actorId())
                    || !storeRows.readInput(first.inputJson()).equals(input)) {
                throw new ManagedAgentException(409, "user_message_queue_pending", "Send new input through the Session user message queue.");
            }
        }
        // The W2 handshake: an open execution operation on a bound Session
        // is the busy barrier the settlement re-verifies at commit; a
        // later Turn must not slide in underneath it. Narrower than
        // requireNoOpenOperation on purpose: a stuck mutation receipt
        // (a PENDING SESSION_COMMAND) or an in-flight ACTION_RESPONSE would
        // otherwise wedge every Turn admission without any recovery scan
        // reading those tables — while the operation-ledger barriers that
        // intentionally cover them stay untouched.
        // W2 のハンドシェイク。バインド済み Session の未完了の実行操作は、確定処理がコミット時に再検査
        // する使用中のバリアーであり、その途中に後続 Turn を割り込ませない。requireNoOpenOperation
        // より範囲を狭くするのは意図的である。停滞した変更の受領記録（PENDING の SESSION_COMMAND）や進行
        // 中の ACTION_RESPONSE のテーブルは復旧走査の対象外なので、それらまで含めるとすべての Turn
        // の受理が止まり得る。それらを対象とする操作台帳側のバリアーは従来どおり保つ。
        if (session.workspace() != null
                && sessionPolicies.hasOpenExecutionOperation(tenantId, sessionId)) {
            throw new ManagedAgentException(409,
                    "session_context_busy",
                    "The Session has an open operation.");
        }
        long now = clock.millis();
        String turnId = AgentStoreRows.publicId("turn");
        insertTurn(tenantId, sessionId, turnId,
                UUID.randomUUID().toString(), input, payloadDigest, now);
        if (queuedInputs.isEmpty()) {
            SideQueryConversation.mainInputAccepted(jdbc, tenantId, sessionId);
        }
        byte[] actorKey = commandActorKey(tenantId, actorId);
        insertCommand(tenantId, operation, idempotencyKey, requestDigest,
                sessionId, turnId, "COMPLETED", null, actorKey, now);
        String operationId = insertTurnCommandOperation(tenantId, sessionId,
                turnId, OperationKind.SUBMIT_INPUT, operation, idempotencyKey,
                requestDigest, actorKey, session.status(), now);
        eventJournal.appendEvent(tenantId, sessionId, turnId, "turn.accepted",
                AgentEventJournal.acceptedData(turnId, input), false, null, now);
        return new Admission(sessionId, turnId, false, true, operationId);
    }

    // Cancellation receipts preserve the caller just as input receipts do.
    // 入力の受領記録と同じく、取消の受領記録にも呼び出し元を保持する。
    Admission insertCancelCommand(String tenantId, String operation,
            String idempotencyKey, String requestDigest, String sessionId,
            String turnId, String actorId) {
        SessionRecord session = storeRows.requireSessionForUpdate(tenantId, sessionId);
        if (session.workspace() != null && !workspaceFilesEnabled) {
            throw AgentSessionPolicies.workspaceExecutionUnavailable();
        }
        TurnRecord turn = storeRows.requireTurn(tenantId, sessionId, turnId);
        long now = clock.millis();
        byte[] actorKey = commandActorKey(tenantId, actorId);
        insertCommand(tenantId, operation, idempotencyKey, requestDigest,
                sessionId, turnId, "COMPLETED", null, actorKey, now);
        String operationId = insertTurnCommandOperation(tenantId, sessionId,
                turnId, OperationKind.CANCEL, operation, idempotencyKey,
                requestDigest, actorKey, session.status(), now);
        boolean commandEffect = AgentStoreRows.ACTIVE_TURN_STATES.contains(turn.status())
                && !"CANCELLING".equals(turn.status());
        if (commandEffect) {
            // D7-2: a user cancel is due at once, never behind the Runtime
            // recovery park's recheck window.
            // D7-2。ユーザーの取消はただちに実行期限に達し、Runtime 復旧の保留状態の再検査間隔を待たない。
            int updated = jdbc.update("UPDATE ma_turn SET status ="
                            + " 'CANCELLING', retry_after = NULL,"
                            + " error_code = CASE WHEN error_code = ? THEN NULL ELSE error_code END,"
                            + " gmt_modified = ?, version = version + 1 WHERE tenant_id = ? AND"
                            + " session_id = ? AND turn_id = ? AND status IN"
                            + " ('ACCEPTED', 'RUNNING')",
                    AgentStateStore.HARNESS_ACTION_PARKED, now, tenantId, sessionId, turnId);
            commandEffect = updated == 1;
            if (commandEffect) {
                eventJournal.appendEvent(tenantId, sessionId, turnId,
                        "turn.cancel.requested", Map.of("turnId", turnId),
                        false, null, now);
            }
        }
        if (!commandEffect) {
            // The Turn read before insertCommand can be a stale snapshot
            // while another transaction already made it terminal. Re-read
            // it FOR UPDATE and settle this new cancel from the current
            // row; a CANCELLING Turn still carries it with the earlier one.
            // insertCommand 前に読んだ Turn は古いスナップショットで、別トランザクションによりすでに終了
            // した可能性がある。FOR UPDATE で読み直し、現在の行に基づき新しい取消を確定する。CANCELLING
            // の Turn は先行の取消と一緒にこの取消も保持する。
            TurnRecord current = storeRows.requireTurnForUpdate(tenantId, sessionId,
                    turnId);
            boolean cancelled = "CANCELLED".equals(current.status());
            if (cancelled || !AgentStoreRows.ACTIVE_TURN_STATES.contains(current.status())) {
                settleTurnCommand(tenantId, sessionId, turnId,
                        OperationKind.CANCEL,
                        cancelled ? "COMPLETED" : "FAILED",
                        cancelled && current.harnessEventEpoch() != null
                                ? "HARNESS_CONFIRMED" : "JAVA_DURABLE",
                        cancelled ? null : "turn_already_settled", now);
            }
        }
        return new Admission(sessionId, turnId, false, commandEffect,
                operationId);
    }

    // The discovery arm of the replay's recorder/creator rule: once this
    // method finds an existing RENAME command receipt under the Session
    // lock, the request may only reuse it when the caller is its recorder
    // (the receipt's actor) or the Session's creator. The alternatives —
    // replaying the recorder's receipt, or failing a digest comparison
    // against a different title — would hand the recorder's recorded
    // outcome to the racer or name the live key before authorization.
    // A legacy Session has no per-actor mutation gate at all; its key's
    // outcome stays answerable through the same contract as the pre-read
    // probe. A tombstoned Session answers the reads' 404 instead of the
    // live-Session refusal.
    // 再生時の「記録した主体または作成者」規則を、既存記録を見つけた時点でも適用する。Session
    // ロック下で既存の RENAME 受領記録が見つかったら、その記録の操作主体または Session の作成者にだけ
    // 再利用を許す。権限確認より前に別の呼び出し元へ記録済み結果を渡したり、別のタイトルに対する
    // ダイジェスト比較でキーの存在を明かしたりしない。旧形式の Session には操作主体別の変更制約がない
    // ので、先行の照会と同じ契約でキーの結果を返す。削除済みの Session では存続中の Session 用の拒否で
    // なく、読み取りと同じ 404 を返す。
    void requireRenameReplayOwner(SessionRecord session, CommandRecord previous, String actorId) {
        if (!previous.admitsReplayBy(actorId) && session.workspace() != null
                && !workspaces.createdSession(session.tenantId(), actorId,
                        session.sessionId())) {
            if ("DELETED".equals(session.status())) {
                throw new ManagedAgentException(404, "session_not_found",
                        "The Session was not found.");
            }
            throw new ManagedAgentException(409, "workspace_unavailable",
                    "Hosted Workspace execution is not available.");
        }
    }

    /**
     * Synchronous rename settlement. The SQL row is the public display
     * authority; this reuses the shared command receipt and mutation events
     * without a delivery row, claim or lease. The returned revision orders the
     * best-effort journal notification the caller sends after this transaction
     * commits. A replayed command returns its recorded outcome unchanged.
     *
     * 名前変更の同期的な確定。公開表示の正は SQL 行であり、既存のコマンド受領記録と変更イベントを
     * 共有する。配送行、処理権、リースは不要である。返したリビジョンは、このトランザクションの
     * コミット後に呼び出し元が可能な範囲で送るジャーナル通知の順序を定める。再生時は記録済みの結果を
     * そのまま返す。
     */
    SyncRename settleRenameSync(String tenantId, String key, String digest,
            String sessionId, String title, String actorId) {
        // No tenant guard, as in changeSessionModel: settlement writes no delivery row, so no
        // operation range is locked. The Session lock comes first, so the replay probe's snapshot
        // follows it; a racing Session reusing the key loses on the receipt's unique key.
        // changeSessionModel と同じくテナントのガードは使わない。確定で配送行を書かず、操作範囲をロック
        // しないためである。Session ロックを先に取り、続いて再生照会のスナップショットを得る。
        // 別の Session が同じキーを使って競合すれば受領記録の一意キーで排除する。
        SessionRecord session = storeRows.requireSessionForUpdate(tenantId, sessionId);
        Optional<CommandRecord> previous = findCommand(tenantId, "RENAME_SESSION", key, false);
        if (previous.isPresent() && sessionId.equals(previous.get().sessionId())) {
            requireRenameReplayOwner(session, previous.get(), actorId);
        }
        SessionMutationCommand command = beginSessionMutation(tenantId, "RENAME_SESSION",
                key, digest, sessionId, SessionMutationKind.RENAME, actorId);
        if ("COMPLETED".equals(command.status())) {
            // A replay sends no journal notification, so its revision is unused.
            // 再生時にジャーナル通知は送らないので、リビジョンは使わない。
            return new SyncRename(storeRows.requireSessionForUpdate(tenantId, sessionId),
                    0, true);
        }
        Long revision = jdbc.queryForObject(
                "SELECT title_revision FROM ma_session WHERE tenant_id = ?"
                        + " AND session_id = ? AND session_kind = 'PUBLIC'",
                Long.class, tenantId, sessionId);
        long next = Math.addExact(revision, 1);
        jdbc.update("UPDATE ma_session SET title_revision = ?, gmt_modified = "
                        + ManagedSchemaTime.SQL_NOW + " WHERE tenant_id = ? AND session_id = ?",
                next, tenantId, sessionId);
        SessionRecord settled = completeSessionMutation(tenantId, "RENAME_SESSION", key,
                sessionId, SessionMutationKind.RENAME, title, null);
        return new SyncRename(settled, next, command.replayed());
    }

    // Mutation receipts preserve the caller just as input receipts do.
    // 入力の受領記録と同じく、変更の受領記録にも呼び出し元を保持する。
    SessionMutationCommand beginSessionMutation(String tenantId,
            String operation, String idempotencyKey, String requestDigest,
            String sessionId, SessionMutationKind kind, String actorId) {
        // No tenant guard. The Session lock comes first, so this transaction's snapshot follows
        // it and serializes this Session's commands. The replay probe does not lock: a locking
        // read that misses gap-locks the tenant-shared receipt index, and concurrent admissions
        // of different keys would deadlock inserting into that gap. A racing Session reusing the
        // tenant-scoped key loses on the receipt's unique key instead (see insertCommand below).
        // テナントのガードを取らず、最初に Session をロックする。その後に取得するスナップショットにより
        // この Session のコマンドを直列化する。テナント共有の受領記録の索引で不要なギャップロックを取
        // って別キーの並行挿入と競合しないよう、再生の照会はロックなしで行う。別の Session
        // が同じテナント単位のキーを使って競合した場合は、受領記録の一意キーで排除する（後続の
        // insertCommand を参照）。
        SessionRecord session = storeRows.requireSessionForUpdate(tenantId, sessionId);
        if (session.workspace() != null && !boundRenameAllowed(kind)) {
            throw AgentSessionPolicies.workspaceExecutionUnavailable();
        }
        Optional<CommandRecord> existing = findCommand(tenantId, operation,
                idempotencyKey, false);
        if (existing.isPresent()) {
            CommandRecord command = existing.get();
            requireReceiptVisibility(session, command, actorId);
            requireSameMutation(command, requestDigest, sessionId);
            if ("FAILED".equals(command.status())) {
                if (session.workspace() != null) {
                    WorkspaceMigrationAdmission.requireOpenForAdmission(jdbc, tenantId, session.workspace().getStorageId());
                }
                sessionPolicies.requireNoOpenOperation(tenantId, sessionId);
                validateMutationStatus(session, kind);
                jdbc.update(
                        "UPDATE ma_request_receipt SET state = 'PENDING', mutation_attempt_sequence"
                            + " = ?, gmt_modified = ? WHERE receipt_key = ? AND namespace ="
                            + " 'SESSION_COMMAND'",
                        session.lastSequence(),
                        clock.millis(),
                        ManagedReceipts.commandKey(tenantId, operation, idempotencyKey));
                return new SessionMutationCommand(sessionId, "PENDING", true);
            }
            return new SessionMutationCommand(sessionId, command.status(),
                    true);
        }
        if (session.workspace() != null) {
            WorkspaceMigrationAdmission.requireOpenForAdmission(jdbc, tenantId, session.workspace().getStorageId());
        }
        sessionPolicies.requireNoOpenOperation(tenantId, sessionId);
        validateMutationStatus(session, kind);
        long now = clock.millis();
        try {
            insertCommand(tenantId, operation, idempotencyKey, requestDigest,
                    sessionId, null, "PENDING", session.status(),
                    commandActorKey(tenantId, actorId), now);
        } catch (DuplicateKeyException race) {
            // Every receipt unique key derives from this command key, so another request
            // committed it first. A locking read normally sees it past this transaction's
            // snapshot; if an engine still hides it, the key is taken all the same. Nothing has
            // been written here yet.
            // 受領記録の一意キーはすべてこのコマンドキーから導出するため、別要求が先にコミット済みである。
            // 通常はロック付きの読み取りでスナップショット以降のコミットも見えるが、エンジン側でまだ見え
            // ないとしてもキーは使用済みである。ここではまだ何も書いていない。
            CommandRecord winner = findCommand(tenantId, operation, idempotencyKey, true).orElse(null);
            if (winner == null) {
                throw new ManagedAgentException(409, "idempotency_conflict",
                        "The idempotency key was reused with different content.");
            }
            requireReceiptVisibility(session, winner, actorId);
            requireSameMutation(winner, requestDigest, sessionId);
            return new SessionMutationCommand(sessionId, winner.status(), true);
        }
        jdbc.update("UPDATE ma_request_receipt SET gmt_modified = " + ManagedSchemaTime.SQL_NOW
                        + ", mutation_attempt_sequence"
                        + " = ? WHERE receipt_key = ? AND namespace = 'SESSION_COMMAND'",
                session.lastSequence(), ManagedReceipts.commandKey(tenantId, operation, idempotencyKey));
        // Older retired commands may have left their requested event behind.
        // 過去に廃止されたコマンドでは、要求イベントが残っている場合がある。
        String requestedSource = SessionMutationEvents.mutationSource(operation, idempotencyKey, "requested");
        if (!eventJournal.hasSourceEvent(tenantId, sessionId, requestedSource)) {
            eventJournal.appendEvent(tenantId, sessionId, null,
                    SessionMutationEvents.mutationEvent(kind, "requested"),
                    Map.of("sessionId", sessionId), false,
                    requestedSource, now);
        }
        return new SessionMutationCommand(sessionId, "PENDING", false);
    }

    private static void requireSameMutation(CommandRecord command, String requestDigest, String sessionId) {
        if (!command.requestDigest().equals(requestDigest)
                || !command.sessionId().equals(sessionId)) {
            throw new ManagedAgentException(409,
                    "idempotency_conflict",
                    "The idempotency key was reused with different content.");
        }
    }

    SessionRecord completeSessionMutation(String tenantId,
            String operation, String idempotencyKey, String sessionId,
            SessionMutationKind kind, String title, String harnessBootId) {
        SessionRecord session = storeRows.requireSessionForUpdate(tenantId, sessionId);
        if (session.workspace() != null && !boundRenameAllowed(kind)) {
            throw AgentSessionPolicies.workspaceExecutionUnavailable();
        }
        CommandRecord command = findCommand(tenantId, operation,
                idempotencyKey, true).orElseThrow(() ->
                        new IllegalStateException(
                                "Session mutation command is unavailable"));
        if (!command.sessionId().equals(sessionId)) {
            throw new ManagedAgentException(409,
                    "idempotency_conflict",
                    "The idempotency key belongs to another Session.");
        }
        if ("COMPLETED".equals(command.status())) {
            return session;
        }
        if (!"PENDING".equals(command.status())
                && !"FAILED".equals(command.status())) {
            throw new IllegalStateException(
                    "Session mutation command has an unknown status");
        }
        // A retired receipt still completes for a sibling that entered the
        // Harness before the retirement, but never over a later mutation:
        // while it was FAILED another key could begin and complete, and
        // completing this one now would revert that newer outcome.
        // 廃止前に Harness に入った並行処理のため、廃止済みの受領記録でも完了させられる。
        // ただし後続の変更を上書きしない。FAILED の間に他のキーで開始・完了した変更がある場合、
        // 今これを完了すると新しい結果を元に戻してしまう。
        if ("FAILED".equals(command.status()) && supersededByLaterMutation(
                tenantId, sessionId, operation, idempotencyKey, kind)) {
            throw new ManagedAgentException(409,
                    "session_mutation_superseded",
                    "A later change to the Session completed after this"
                            + " request was retired.");
        }
        if (session.workspace() != null) {
            WorkspaceMigrationAdmission.requireOpenForAdmission(jdbc, tenantId, session.workspace().getStorageId());
        }
        validateMutationStatus(session, kind);
        long now = clock.millis();
        Map<String, Object> data = Map.of("sessionId", sessionId);
        switch (kind) {
            case RENAME -> {
                jdbc.update("UPDATE ma_session SET title = ?," + " harness_boot_id ="
                                + " COALESCE(harness_boot_id, ?),"
                                + " gmt_modified = ?, version = version + 1"
                                + " WHERE tenant_id = ? AND session_id = ?",
                        title, harnessBootId, now, tenantId, sessionId);
                data = Map.of("sessionId", sessionId,
                        "metadata", Map.of("title", title));
            }
            // An archived Session was closed first, so it stays closed.
            // アーカイブ済み Session は先に閉じているので、閉じた状態を維持する。
            case UNARCHIVE -> {
                jdbc.update("UPDATE ma_session SET"
                                + " status = 'CLOSED', gmt_modified = ?, version ="
                                + " version + 1 WHERE tenant_id = ? AND" + " session_id = ?",
                        now, tenantId, sessionId);
                JdbcManagedUserMessageStore.retireQueued(jdbc, tenantId, sessionId);
            }
        }
        jdbc.update(
                "UPDATE ma_request_receipt SET state = 'COMPLETED', gmt_modified = ? WHERE"
                    + " receipt_key = ? AND namespace = 'SESSION_COMMAND'",
                now,
                ManagedReceipts.commandKey(tenantId, operation, idempotencyKey));
        eventJournal.appendEvent(tenantId, sessionId, null,
                SessionMutationEvents.mutationEvent(kind, "completed"), data, false,
                SessionMutationEvents.mutationSource(operation, idempotencyKey, "completed"), now);
        return storeRows.requireSessionForUpdate(tenantId, sessionId);
    }

    void abandonSessionMutation(String tenantId, String operation,
            String idempotencyKey, String sessionId) {
        // Keep the digest and receipt for replay and concurrent completion.
        // A completed outcome must never be overwritten by a failing sibling.
        // 再生や並行する完了のためダイジェストと受領記録を保持する。一方が失敗しても他方が完了させた結果
        // を上書きしない。
        jdbc.update("UPDATE ma_request_receipt SET state = 'FAILED',"
                        + " gmt_modified = ? WHERE receipt_key = ? AND namespace = 'SESSION_COMMAND'"
                        + " AND session_id = ? AND state = 'PENDING'",
                clock.millis(), ManagedReceipts.commandKey(tenantId, operation, idempotencyKey), sessionId);
    }

    // A Turn CANCEL parked cancel_unconfirmed is in ACCEPTANCE_UNKNOWN_KINDS
    // (decision 11): the reconciler settles it from CancelEvidence, which
    // reads the original prompt's retained durable terminal event, and the
    // row is never claimed or delivered again.
    // cancel_unconfirmed で保留した Turn の CANCEL は ACCEPTANCE_UNKNOWN_KINDS に該当する（決定事項
    // 11）。照合処理は CancelEvidence が読み取る元のプロンプトの永続的な終端イベントに基づいて確定
    // する。この行を取得・再配送することはない。
    /** Turn input whose submission no Harness answered (D7-2). （Harness から送信への応答が得られなかった Turn 入力（D7-2）。） */
    static final String SUBMIT_INPUT_UNCONFIRMED = "submit_input_unconfirmed";

    /** A Turn cancel whose effect on an unobserved execution no Harness
     *
     * 観測できていない実行に対する取消の効果を、どの Harness も応答で示していない場合の Turn
     * 取消（D7-2）。
     * answered (D7-2). */
    static final String CANCEL_UNCONFIRMED = "cancel_unconfirmed";

    String insertTurnCommandOperation(String tenantId,
            String sessionId, String turnId, OperationKind kind,
            String command, String idempotencyKey, String requestDigest,
            byte[] actorKey, String sessionStatus, long now) {
        String operationId = AgentStoreRows.publicId("op");
        String operationRef = ManagedIdentityRefs.operationRef(
                kind.name(), tenantId, "SESSION", sessionId, turnOperationTarget(turnId), operationId);
        jdbc.update(
                "INSERT INTO ma_operation (operation_ref, scope_kind, scope_id,"
                    + " target_kind, target_id, phase, request_json,"
                    + " idempotency_digest, tenant_id, session_id, operation_id, operation_kind,"
                    + " actor_id, idempotency_key, request_digest, state, admission_stage,"
                    + " delivery_state, session_status_before, available_at, gmt_create,"
                    + " gmt_modified) VALUES (?, 'SESSION', ?, 'TURN', ?, 'PENDING', ?, ?, ?, ?, ?, ?,"
                    + " ?, ?, ?, 'PENDING', 'JAVA_DURABLE', 'PENDING', ?, ?, ?, ?)",
                ManagedSchemaKeys.identity(operationRef),
                ManagedSchemaKeys.identity(sessionId),
                ManagedSchemaKeys.identity(turnOperationTarget(turnId)),
                storeRows.writeJson(Map.of("schemaVersion", 1, "kind", kind.name(),
                        "sessionId", sessionId, "turnId", turnId)),
                ManagedSchemaKeys.key(
                        idempotencyKey),
                tenantId,
                sessionId,
                operationId,
                kind.name(),
                actorKey == null ? null : new String(actorKey, StandardCharsets.UTF_8),
                idempotencyKey,
                requestDigest,
                sessionStatus,
                now,
                now,
                now);
        ManagedReceipts.linkCommandOperation(jdbc, tenantId, command,
                idempotencyKey, operationRef);
        return operationId;
    }

    static String turnOperationTarget(String turnId) {
        return turnId;
    }

    /**
     * Settles the open input and cancel operations of a Turn from the Turn's
     * own committed facts, in the transaction that commits them. Input is
     * accepted once the Turn holds a Harness event epoch, the fact its
     * dispatcher records when a Harness admits the Turn; until then a
     * cancelled or failed Turn ends the input undelivered. A cancel
     * completes when the Turn is cancelled — by the Harness, or by Java
     * before any Harness admitted it — and fails turn_already_settled when
     * the Turn ended otherwise. One whose admitted Turn failed with
     * managed_runtime_recovery_blocked parks recovery_blocked with
     * cancel_unconfirmed: the cancel's effect on the unobserved execution
     * is itself unknown. A Turn that has not ended leaves its cancels
     * pending, so cancels of one Turn coalesce.
     *
     * Turn 自身のコミット済みの事実に基づき、その事実をコミットするトランザクション内で未完了の入力
     * と取消を確定する。入力は Turn が Harness のイベント epoch を持った時点で受理済みとなる。
     * Harness が Turn を受理するとディスパッチャーがこの値を記録する。それ以前に Turn が取り消される
     * か失敗すれば入力は未配送で終わる。Harness が取り消した場合も、Harness が受理する前に Java
     * が取り消した場合も、Turn の取消が成立すれば取消操作は完了する。別の結果で Turn が終了すれば
     * turn_already_settled で失敗となる。受理済み Turn が managed_runtime_recovery_blocked
     * で失敗した場合は、観測できない実行への取消の効果も不明なので cancel_unconfirmed を付けて
     * recovery_blocked で保留する。Turn がまだ終了していなければ取消は待機状態を維持し、同じ Turn
     * の複数の取消をまとめる。
     */
    void settleTurnCommands(String tenantId, String sessionId, String turnId, long now) {
        // Current reads only: every caller holds the Session row, but its
        // snapshot may predate that lock and miss a cancel committed since.
        // 必ず最新状態を読み取る。どの呼び出し元も Session 行を保持しているが、スナップショットはその
        // ロックより古く、後にコミットされた取消を含まないことがある。
        TurnRecord turn = storeRows.requireTurnForUpdate(tenantId, sessionId, turnId);
        boolean admitted = turn.harnessEventEpoch() != null;
        if (admitted) {
            settleTurnCommand(tenantId, sessionId, turnId,
                    OperationKind.SUBMIT_INPUT, "COMPLETED", "HARNESS_CONFIRMED",
                    null, now);
        } else if ("CANCELLED".equals(turn.status())) {
            settleTurnCommand(tenantId, sessionId, turnId,
                    OperationKind.SUBMIT_INPUT, "CANCELLED", "JAVA_DURABLE",
                    null, now);
        } else if ("FAILED".equals(turn.status())
                && turn.submissionAttempted()) {
            // A null epoch does not prove non-admission (R10-4): the submit
            // may have been admitted and its reply lost. The input parks
            // until the Session journal proves which (D7-2).
            // epoch が null でも未受理とは限らない（R10-4）。送信が受理された後、応答を失った可能性が
            // ある。どちらかを Session ジャーナルで確認できるまで入力を保留する（D7-2）。
            settleTurnCommand(tenantId, sessionId, turnId,
                    OperationKind.SUBMIT_INPUT, "RECOVERY_BLOCKED",
                    "JAVA_DURABLE", SUBMIT_INPUT_UNCONFIRMED, now);
        } else if ("FAILED".equals(turn.status())) {
            settleTurnCommand(tenantId, sessionId, turnId,
                    OperationKind.SUBMIT_INPUT, "FAILED", "JAVA_DURABLE",
                    turn.errorCode(), now);
        }
        if ("CANCELLED".equals(turn.status())) {
            settleTurnCommand(tenantId, sessionId, turnId,
                    OperationKind.CANCEL, "COMPLETED",
                    admitted ? "HARNESS_CONFIRMED" : "JAVA_DURABLE", null, now);
        } else if (!AgentStoreRows.ACTIVE_TURN_STATES.contains(turn.status())) {
            if ((admitted || turn.submissionAttempted())
                    && "managed_runtime_recovery_blocked".equals(
                            turn.errorCode())) {
                // Under the Session row lock, every cancel still pending
                // here predates the failure; a cancel admitted afterwards
                // settles itself in insertCancelCommand. A submission mark
                // is enough: a null epoch does not prove non-admission
                // (R10-4).
                // Session 行をロックしているため、ここでまだ保留中の取消はどれも失敗より前に受理されたもので
                // ある。後から受理される取消は insertCancelCommand で自身の結果を確定する。
                // 送信の印があれば十分で、epoch が null というだけでは未受理を証明できない（R10-4）。
                settleTurnCommand(tenantId, sessionId, turnId,
                        OperationKind.CANCEL, "RECOVERY_BLOCKED",
                        "JAVA_DURABLE", CANCEL_UNCONFIRMED, now);
            } else {
                settleTurnCommand(tenantId, sessionId, turnId,
                        OperationKind.CANCEL, "FAILED", "JAVA_DURABLE",
                        "turn_already_settled", now);
            }
        }
    }

    // Only a completed operation is delivered and carries a receipt; a
    // failed or cancelled one stays java_durable and blocked, so it is never
    // delivered again. A parked submit_input or Turn cancel is due for the
    // reconciler at once (decision 11).
    // 完了した操作だけが配送済みとなり受領記録を持つ。失敗または取消の場合は java_durable のまま保留を
    // 維持し、二度と配送しない。保留された submit_input または Turn の取消は、照合処理の対象にただちに
    // 入る（決定事項11）。
    void settleTurnCommand(String tenantId, String sessionId,
            String turnId, OperationKind kind, String state,
            String admissionStage, String failureCode, long now) {
        boolean completed = "COMPLETED".equals(state);
        boolean parked = "RECOVERY_BLOCKED".equals(state);
        // The identity index confines this locking scan to the Turn's own
        // operations. Left to the optimizer, a long settled history steers it
        // to a (kind, state) index whose range holds every Session's pending
        // rows, and two Sessions' settles then deadlock. H2 skips the hint.
        // 識別子の索引を使い、ロック付きの走査を当該 Turn 自身の操作に限定する。確定済み履歴が長くなる
        // と、オプティマイザーは全 Session の保留行を範囲に含む (kind, state) 索引を選びやすく、異なる
        // Session の確定がデッドロックし得る。H2 にはこのヒントを適用しない。
        for (String operationRef : jdbc.queryForList("SELECT operation_ref"
                        + " FROM ma_operation /*! FORCE INDEX (uk_ma_operation_request) */"
                        + " WHERE scope_kind = 'SESSION' AND scope_id = ? AND"
                        + " operation_kind = ? AND target_id = ? AND state ="
                        + " 'PENDING' FOR UPDATE",
                String.class,
                ManagedSchemaKeys.identity(sessionId),
                kind.name(),
                ManagedSchemaKeys.identity(turnOperationTarget(turnId)))) {
            jdbc.update("UPDATE ma_operation SET state = ?, phase = ?,"
                            + " admission_stage = ?, delivery_state = ?,"
                            + " receipt_id = ?, failure_code = ?,"
                            + " available_at = ?, gmt_modified = ?," + " completed_at = ? WHERE"
                            + " operation_ref = ? AND state = 'PENDING'",
                    state, state, admissionStage,
                    completed ? "CONFIRMED" : "BLOCKED",
                    completed ? AgentStoreRows.publicId("rcpt") : null, failureCode, now,
                    now, parked ? null : now,
                    ManagedSchemaKeys.identity(operationRef));
        }
    }

    private void requireReceiptVisibility(SessionRecord target, CommandRecord receipt, String actorId) {
        if (!target.sessionId().equals(receipt.sessionId())) {
            ManagedWorkspaceRegistry.requireSessionVisibility(
                    storeRows.requireSession(target.tenantId(), receipt.sessionId()), actorId, workspaces);
        }
    }

    Admission replayCommand(String tenantId, String operation,
            String idempotencyKey, String requestDigest) {
        return replayCommand(ManagedReceipts.command(jdbc, tenantId, operation, idempotencyKey, false),
                requestDigest);
    }

    Admission replayCommand(ManagedReceipts.Receipt command, String requestDigest) {
        if (command == null) {
            throw new ManagedAgentException(409,
                    "idempotency_conflict",
                    "The idempotency key is already in use.");
        }
        if (!command.requestDigest().equals(requestDigest)) {
            throw new ManagedAgentException(409,
                    "idempotency_conflict",
                    "The idempotency key was reused with different content.");
        }
        String operationId = command.resultOperationKey() == null ? null
                : jdbc.queryForObject("SELECT operation_id FROM ma_operation"
                                + " WHERE operation_ref = ?", String.class,
                        ManagedSchemaKeys.identity(command.resultOperationKey()));
        return new Admission(command.sessionId(), command.turnId(), true,
                false, operationId);
    }

    Optional<CommandRecord> findCommand(String tenantId, String operation, String idempotencyKey) {
        return findCommand(tenantId, operation, idempotencyKey, false);
    }

    Optional<CommandRecord> findCommand(String tenantId,
            String operation, String idempotencyKey, boolean forUpdate) {
        ManagedReceipts.Receipt row = ManagedReceipts.command(jdbc, tenantId, operation, idempotencyKey, forUpdate);
        if (row == null) {
            return Optional.empty();
        }
        return Optional.of(
                new CommandRecord(
                        tenantId,
                        operation,
                        idempotencyKey,
                        row.requestDigest(), row.sessionId(), row.turnId(), row.state(),
                        row.sessionStatusBefore(), row.actorKey(), row.createdAt(), row.updatedAt()));
    }

    void insertTurn(String tenantId, String sessionId,
            String turnId, String promptId, List<Map<String, Object>> input,
            String payloadDigest, long now) {
        jdbc.update("INSERT INTO ma_turn (tenant_id, session_id,"
                        + " turn_id, prompt_id, input_json, payload_digest,"
                        + " status, gmt_create, gmt_modified, model_id, model_revision, approval_mode, approval_revision, is_plan_enabled, permission_rules_json) SELECT"
                        + " ?, ?, ?, ?, ?, ?, 'ACCEPTED', ?, ?, model_id,"
                        + " CASE WHEN model_id IS NULL THEN NULL ELSE model_revision END,"
                        + AgentTurnProjectionGuard.SESSION_GUARD
                        + " THEN COALESCE(selected_approval_mode, approval_mode) ELSE NULL END,"
                        + AgentTurnProjectionGuard.SESSION_GUARD
                        + " THEN approval_revision ELSE NULL END,"
                        + AgentTurnProjectionGuard.SESSION_GUARD
                        + " THEN" + AgentTurnProjectionGuard.PLAN_ENABLED + " ELSE NULL END,"
                        + AgentTurnProjectionGuard.SESSION_GUARD
                        + " THEN permission_rules_json ELSE NULL END"
                        + " FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                tenantId, sessionId, turnId, promptId, storeRows.writeJson(input),
                payloadDigest, now, now, "qwen-code",
                "qwen-code", "qwen-code",
                "qwen-code", "qwen-code",
                "qwen-code", "qwen-code",
                "qwen-code", tenantId, sessionId);
    }

    void insertCommand(String tenantId, String operation,
            String idempotencyKey, String requestDigest, String sessionId,
            String turnId, long now) {
        insertCommand(tenantId, operation, idempotencyKey, requestDigest,
                sessionId, turnId, "COMPLETED", now);
    }

    void insertCommand(String tenantId, String operation,
            String idempotencyKey, String requestDigest, String sessionId,
            String turnId, String status, long now) {
        insertCommand(tenantId, operation, idempotencyKey, requestDigest,
                sessionId, turnId, status, null, null, now);
    }

    void insertCommand(String tenantId, String operation,
            String idempotencyKey, String requestDigest, String sessionId,
            String turnId, String status, String sessionStatusBefore,
            byte[] actorKey, long now) {
        ManagedReceipts.insertCommand(jdbc, tenantId, operation, idempotencyKey, requestDigest,
                sessionId, turnId, status, sessionStatusBefore, actorKey, now);
    }

    // null for an actor id the registry key cannot encode: ManagedReceipts
    // stamps the receipt UNATTRIBUTED, which answers to the creator gate
    // alone.
    // レジストリキーで表せない操作主体 ID には null を使う。ManagedReceipts は受領記録を UNATTRIBUTED
    // とし、作成者による権限検査だけを適用する。
    static byte[] commandActorKey(String tenantId, String actorId) {
        if (actorId == null) {
            return null;
        }
        try {
            return ManagedWorkspaceRegistry.actorKey(tenantId, actorId);
        } catch (IllegalArgumentException error) {
            return null;
        }
    }

    // A mutation leaves the status unchanged until it completes.
    // 変更操作が完了するまで状態は変えない。
    static void validateMutationStatus(SessionRecord session, SessionMutationKind kind) {
        AgentSessionPolicies.requireSessionStatus(session.status(),
                kind == SessionMutationKind.RENAME ? "ACTIVE" : "ARCHIVED");
    }

    // The Session lock orders each new attempt against committed events.
    // Legacy receipts fall back to their original requested event; a
    // re-drive refreshes the boundary without appending another event.
    // Session ロックにより新しい試行とコミット済みイベントの順序を確定する。旧形式の受領記録は元の要求
    // イベントを使う。再試行ではイベントを追加せず境界を更新する。
    boolean supersededByLaterMutation(String tenantId,
            String sessionId, String operation, String idempotencyKey,
            SessionMutationKind kind) {
        List<Long> attempts =
                jdbc.queryForList(
                        "SELECT COALESCE( c.mutation_attempt_sequence, e.sequence_id) FROM"
                            + " ma_request_receipt c LEFT JOIN ma_public_event e ON e.tenant_id ="
                            + " c.tenant_id AND e.session_id = c.session_id AND e.stream_kind ="
                            + " 'SESSION' AND e.stream_id = '' AND e.source_key = ? WHERE"
                            + " c.namespace = 'SESSION_COMMAND' AND c.receipt_key = ? AND"
                            + " c.session_id = ?",
                        Long.class,
                        SessionMutationEvents.mutationSource(operation, idempotencyKey, "requested"),
                        ManagedReceipts.commandKey(tenantId, operation, idempotencyKey),
                        sessionId);
        if (attempts.isEmpty() || attempts.getFirst() == null) {
            return false;
        }
        Integer later =
                jdbc.queryForObject(
                        "SELECT COUNT(*) FROM ma_public_event WHERE stream_kind = 'SESSION' AND"
                            + " stream_id = '' AND tenant_id = ? AND session_id = ? AND"
                            + " sequence_id > ? AND event_type = ? AND source_key LIKE 'control:%'",
                        Integer.class,
                        tenantId,
                        sessionId,
                        attempts.getFirst(), SessionMutationEvents.mutationEvent(kind, "completed"));
        return later != null && later > 0;
    }

    // Automation-verb session boot-id bind (#14548); fill only when still empty.
    // 自動処理コマンドの Session 起動 ID の結び付け（#14548）。まだ空の場合だけ設定する。
    void bindSessionHarness(String tenantId, String sessionId, String harnessBootId) {
        SessionRecord session = storeRows.requireSessionForUpdate(tenantId, sessionId);
        if (harnessBootId.equals(session.harnessBootId())) {
            return;
        }
        jdbc.update("UPDATE ma_session SET harness_boot_id = COALESCE(harness_boot_id, ?),"
                        + " gmt_modified = ?, version = version + 1 WHERE tenant_id = ? AND"
                        + " session_id = ?",
                harnessBootId, clock.millis(), tenantId, sessionId);
    }
}
