package com.alibaba.qwen.code.managedagent.persistence;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.core.annotation.AnnotationUtils;
import org.springframework.stereotype.Component;
import org.springframework.stereotype.Repository;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.lang.reflect.Modifier;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: 巨大なファサード（facade、窓口クラス）ManagedAgentStore / JdbcManagedSessionStore を
// 内部の小さな協調クラス（COMPONENTS）に分割した構造が崩れないよう、リフレクションとソース文字列で「設計ルール」を固定する
// アーキテクチャテスト。主なルール:
// - 協調クラスは final・非 public・インターフェース無し・Spring コンポーネントではない普通のオブジェクト
// - フィールドはすべて final（不変）で、ファサード自身を参照しない（循環参照の禁止）
// - @Transactional はファサードだけに付ける（協調クラスには付けない）
// - ファサードの公開メソッド一覧とトランザクション属性を文字列で固定（意図しない追加・変更を検知）
// - ファサードのソースに業務 SQL を書かない（SQL は協調クラス側に置く）
class ManagedStoreDecompositionTest {
    // 【補足】分割後の協調クラスの一覧。ManagedAgentStore の親クラス群もここに含まれている必要がある。
    private static final Set<Class<?>> COMPONENTS = Set.of(
            AgentStoreRows.class,
            AgentEventJournal.class,
            AgentSessionQueries.class,
            AgentMessageProjection.class,
            AgentSessionPolicies.class,
            AgentSessionCommands.class,
            AgentLifecycleOperations.class,
            AgentSessionAdmissions.class,
            ChildSessionAdmissions.class,
            AgentActionParking.class,
            AgentTurnExecution.class,
            AgentTurnHandOff.class,
            AgentExecutionOperations.class,
            JournalStoreRows.class,
            JournalFencing.class,
            JournalHistoryQueries.class,
            JournalLifecycleAuthorization.class,
            JournalResourceReads.class,
            JournalResourceWrites.class,
            JournalWriterLifecycle.class,
            JournalCommit.class,
            ManagedAgentReadEntries.class,
            ManagedStoreAssembly.class);

    // 【補足】各協調クラスについて上記ルールを確認し、requireAcyclic で依存関係に循環が無いことを深さ優先探索で検査する。
    // ManagedAgentReadEntries だけは final 制約の例外（ManagedAgentStore の親クラスとして継承されるため【推測】）。
    // 最後に、ManagedAgentStore の継承階層の祖先クラスがすべて COMPONENTS に登録されていることを確認する。
    @Test
    void collaboratorsAreImmutableOrdinaryObjectsWithAcyclicDependencies() {
        for (Class<?> component : COMPONENTS) {
            if (component != ManagedAgentReadEntries.class) {
                assertThat(Modifier.isFinal(component.getModifiers())).as(component.getSimpleName()).isTrue();
            }
            assertThat(Modifier.isPublic(component.getModifiers())).isFalse();
            assertThat(component.getInterfaces()).isEmpty();
            assertNoSpringComponent(component);
            for (var field : component.getDeclaredFields()) {
                assertThat(Modifier.isFinal(field.getModifiers())).as(field.toString()).isTrue();
                assertThat(field.getType()).isNotIn(ManagedAgentStore.class, JdbcManagedSessionStore.class);
            }
            assertThat(Arrays.stream(component.getDeclaredMethods()))
                    .noneMatch(method -> method.isAnnotationPresent(Transactional.class));
            requireAcyclic(component, new HashSet<>());
        }
        for (Class<?> ancestor = ManagedAgentStore.class.getSuperclass();
                ancestor != Object.class; ancestor = ancestor.getSuperclass()) {
            assertThat(COMPONENTS).as(ancestor.getSimpleName()).contains(ancestor);
        }
    }

    // 【補足】ガード関数 assertNoSpringComponent 自体のテスト。@Component だけでなく、@Component を内包する
    // @Service / @Repository（合成アノテーション）も検出できることを確認する（ガードが常に素通りしないことの保証）。
    @Test
    void componentGuardRejectsDirectAndComposedStereotypes() {
        @Component
        final class DirectComponent {}
        @Service
        final class ServiceComponent {}
        @Repository
        final class RepositoryComponent {}

        for (Class<?> component : List.of(DirectComponent.class, ServiceComponent.class, RepositoryComponent.class)) {
            assertThatThrownBy(() -> assertNoSpringComponent(component))
                    .isInstanceOf(AssertionError.class).hasMessageContaining("Spring component");
        }
    }

    // 【補足】AnnotationUtils.findAnnotation はメタアノテーション（アノテーションに付いたアノテーション）も辿って探す。
    private static void assertNoSpringComponent(Class<?> component) {
        assertThat(AnnotationUtils.findAnnotation(component, Component.class))
                .as("%s must not be a Spring component", component.getSimpleName()).isNull();
    }

    // 【補足】visiting は現在たどっている経路上のクラス集合。同じクラスに再び到達したら循環とみなして失敗させる。
    private static void requireAcyclic(Class<?> component, Set<Class<?>> visiting) {
        assertThat(visiting.add(component)).as("dependency cycle at %s", component.getSimpleName()).isTrue();
        for (var field : component.getDeclaredFields()) {
            if (!Modifier.isStatic(field.getModifiers()) && COMPONENTS.contains(field.getType())) {
                requireAcyclic(field.getType(), visiting);
            }
        }
        visiting.remove(component);
    }

    // 【補足】ファサードの非 private メソッドを「名前/引数個数:トランザクションマネージャー名:伝播:分離レベル:readOnly」
    // （@Transactional が無ければ "-"）の形式で列挙し、期待値と完全一致することを確認する。
    // 例: "findMessagePage/5:managedAgentTransactionManager:REQUIRED:REPEATABLE_READ:true"。
    // メソッドの追加・削除やトランザクション属性の変更をしたら、ここの期待値も意図的に更新する必要がある。
    // （テキストブロック """ ... """ は Java 15+ の複数行文字列リテラル。）
    @Test
    void facadesKeepTheExistingEntryAndTransactionPopulation() {
        assertEntries(ManagedAgentStore.class, """
                findSessionWorktree/2:- findSessionWorktrees/2:- insertSessionCommand/10::REQUIRED:DEFAULT:false
                insertSessionCommand/11::REQUIRED:DEFAULT:false
                insertSessionCommand/12::REQUIRED:DEFAULT:false
                insertWorkspaceSessionCommand/1::REQUIRED:DEFAULT:false insertInternalTeamLeadSessionCommand/6::REQUIRED:DEFAULT:false findWorkspaceCreateReplay/4:-
                replayWorkspaceSessionCommand/4::REQUIRED:DEFAULT:false
                insertChildSessionCommand/8::REQUIRED:DEFAULT:false insertChildSessionCommand/9::REQUIRED:DEFAULT:false findChildWorkspaceCwd/3:-
                insertPublicChildSessionCommand/9::REQUIRED:DEFAULT:false replayChildSessionCommand/4::REQUIRED:DEFAULT:false findChildLineage/2:-
                workspaceSessionOptions/2::REQUIRED:DEFAULT:false supportsPlanMode/1:- hasMcpServers/1:-
                requireMcpManagement/4::REQUIRED:DEFAULT:false requireMcpSettingsCommit/3::MANDATORY:DEFAULT:false requireExtensionManagement/5::REQUIRED:DEFAULT:false canApplyExtensions/1:-
                requireConfigurationCommit/4::MANDATORY:DEFAULT:false insertTurnCommand/7::REQUIRED:DEFAULT:false insertTurnCommand/8::REQUIRED:DEFAULT:false
                insertCancelCommand/6::REQUIRED:DEFAULT:false insertCancelCommand/7::REQUIRED:DEFAULT:false settleRenameSync/6::REQUIRED:DEFAULT:false
                beginSessionMutation/6::REQUIRED:DEFAULT:false
                beginSessionMutation/7::REQUIRED:DEFAULT:false completeSessionMutation/7::REQUIRED:DEFAULT:false abandonSessionMutation/4::REQUIRED:DEFAULT:false
                beginOperation/6::REQUIRED:DEFAULT:false workspaceFilesEnabled/0:- workspaceShellEnabled/0:-
                creationToolProfile/5::REQUIRED:DEFAULT:false
                beginWorkspaceClose/7::REQUIRED:DEFAULT:false beginWorkspaceLifecycle/8::REQUIRED:DEFAULT:false beginWorkspaceLifecycle/9::REQUIRED:DEFAULT:false
                hasCompletedWorkspaceClose/2:- completedWorkspaceCloses/2:- unarchiveWorkspaceSession/5::REQUIRED:DEFAULT:false
                beginChildClose/8::REQUIRED:DEFAULT:false beginContextCompression/8::REQUIRED:DEFAULT:false contextCompressionState/2:-
                contextCompressionStates/2:- contextCompressionRequest/3:- findContextCompressions/1:-
                claimContextCompression/5::REQUIRED:DEFAULT:false requireContextCompressionCommit/3:- markContextCompressionSubmitted/2::REQUIRED:DEFAULT:false
                settleContextCompression/5::REQUIRED:DEFAULT:false retryContextCompressionPreparation/3::REQUIRED:DEFAULT:false awaitContextCompression/5::REQUIRED:DEFAULT:false
                completeCwdChangeOperation/5::REQUIRED:DEFAULT:false failCwdChangeOperation/6::REQUIRED:DEFAULT:false beginTaskCancelOperation/6::REQUIRED:DEFAULT:false
                findDeliverableTaskCancels/1:- findParkedOperations/1:- settleParkedOperation/3::REQUIRED:DEFAULT:false
                turnInputAcceptance/3:-
                settleTaskCancel/7::REQUIRED:DEFAULT:false hasExecutionRegistryFacts/2:- sessionsWithExecutionRegistryFacts/2:-
                findOperation/3:- findDeliverableOperations/2:- claimOperation/5::REQUIRED:DEFAULT:false
                completeOperation/6::REQUIRED:DEFAULT:false failOperation/6::REQUIRED:DEFAULT:false renewLifecycleOperation/6::REQUIRED:DEFAULT:false
                blockLifecycleOperation/7::REQUIRED:DEFAULT:false blockLifecycleOperation/8::REQUIRED:DEFAULT:false retryOperation/6::REQUIRED:DEFAULT:false
                retryOperation/7::REQUIRED:DEFAULT:false markOperationAnswered/5::REQUIRED:DEFAULT:false replayCommand/4:-
                findCommand/3:- findSession/2:- findSessionById/1:-
                listSessions/5:- listSessions/6:- listSessions/7:-
                findLatestLifecycleOperations/2:- findTurn/3:- findActiveTurns/2:-
                findLatestTurns/2:- findModelContexts/2:- modelOptions/0:-
                findModelSelections/2:- findTurnModelSelection/3:- changeSessionModel/8::REQUIRED:DEFAULT:false
                findApprovalSelections/2:- findApprovalOwners/3:- findTurnApprovalSelection/3:-
                changeSessionApproval/9::REQUIRED:DEFAULT:false changeSessionApproval/11::REQUIRED:DEFAULT:false changeSessionApproval/12::REQUIRED:DEFAULT:false
                changeSessionApproval/15::REQUIRED:DEFAULT:false listTurns/5:- findTurnSummary/3:-
                findEvents/4:- findEventTails/1:- findLatestEnvironmentEvents/2:- findControlEvents/3:-
                findTranscriptEvents/4:- findMessagePage/5:managedAgentTransactionManager:REQUIRED:REPEATABLE_READ:true findMessagePage/6:managedAgentTransactionManager:REQUIRED:REPEATABLE_READ:true
                findMessageCoveredSequences/2:- findReplayWindow/2:- findReplayFloorTargets/1:-
                advanceReplayFloor/3::REQUIRED:DEFAULT:false findMaterializationTargets/1:- materializeNextBatch/3::REQUIRED:DEFAULT:false
                deferMaterializationTarget/2::REQUIRED:DEFAULT:false findDispatchable/2:- findRuntimeRecoveryParked/2:-
                claimTurn/5::REQUIRED:DEFAULT:false renewTurn/5::REQUIRED:DEFAULT:false releaseTurnLease/4::REQUIRED:DEFAULT:false
                markTurnRecoveryBlocked/6::REQUIRED:DEFAULT:false markTurnFailureRecovery/5::REQUIRED:DEFAULT:false requestRecoveryRecheck/3::REQUIRED:DEFAULT:false
                parkTurnForRuntimeRecovery/6::REQUIRED:DEFAULT:false parkTurnForAction/4::REQUIRED:DEFAULT:false deferTurnRetry/5::REQUIRED:DEFAULT:false scheduleTurnRetry/6::REQUIRED:DEFAULT:false
                bindHarness/5::REQUIRED:DEFAULT:false bindSessionHarness/3::REQUIRED:DEFAULT:false bindRecoveredHarness/6::REQUIRED:DEFAULT:false markSubmissionAttempted/4::REQUIRED:DEFAULT:false
                withdrawSubmissionAttempted/4::REQUIRED:DEFAULT:false recordAdmission/6::REQUIRED:DEFAULT:false recordAdmissionHandOff/8::REQUIRED:DEFAULT:false recordStreamHandOff/7::REQUIRED:DEFAULT:false findPullHeldCancels/2:- paceHeldCancel/4::REQUIRED:DEFAULT:false recordRecoveryAdmission/8::REQUIRED:DEFAULT:false
                retractContinuationOutput/6::REQUIRED:DEFAULT:false retractHarnessTurnOutput/7::REQUIRED:DEFAULT:false retractHarnessTurnOutput/10::REQUIRED:DEFAULT:false
                recordHarnessEvents/6::REQUIRED:DEFAULT:false cancelUnadmittedTurn/4::REQUIRED:DEFAULT:false cancelBeforeAdmission/4::REQUIRED:DEFAULT:false
                failTurn/6::REQUIRED:DEFAULT:false failWorktreeInitialTurns/3::REQUIRED:DEFAULT:false failRecoveryBlockedTurn/5::REQUIRED:DEFAULT:false
                appendPublicEventIfAbsent/7::REQUIRED:DEFAULT:false appendLiveSessionEventIfAbsent/5::REQUIRED:DEFAULT:false findLastVisibleStatusBeforeDelete/2:-
                requireSession/2:- readBinding/1:- insertSessionCommand/9::REQUIRED:DEFAULT:false
                """);
        assertEntries(JdbcManagedSessionStore.class, """
                authorizeLifecycle/5::REQUIRED:DEFAULT:false skipContended/2:- lockBounded/1:-
                lockBoundedResult/1:- namedRootDeadlock/1:- authorizeOrdinary/4::REQUIRED:DEFAULT:false
                creatorActor/2:-
                approvalSelection/4::REQUIRED:DEFAULT:false usesDataSource/1:- lockSnapshotWriter/4:-
                lockPublicationWriter/6:- lockPublicationWriter/8:- acquireWriter/4::NOT_SUPPORTED:DEFAULT:false acquireWriter/5::NOT_SUPPORTED:DEFAULT:false
                renewWriter/4::REQUIRED:DEFAULT:false renewWriter/5::REQUIRED:DEFAULT:false sealWriter/4::REQUIRED:DEFAULT:false
                sealWriter/5::REQUIRED:DEFAULT:false quiesceOwnership/4::REQUIRED:DEFAULT:false releaseOwnership/4::REQUIRED:DEFAULT:false
                blockRecovery/4::REQUIRED:DEFAULT:false commit/4::REQUIRED:DEFAULT:false commit/5::REQUIRED:DEFAULT:false
                restore/4::REQUIRED:DEFAULT:true transactions/6::REQUIRED:DEFAULT:true recentTransactions/7::REQUIRED:READ_COMMITTED:true
                commandTransaction/7::REQUIRED:READ_COMMITTED:true hasPristineInitialJournal/3::NOT_SUPPORTED:DEFAULT:true readResource/5:-
                readSnapshotResource/5:- readOwnerResource/5:- publishAgentInstructions/4::REQUIRED:DEFAULT:false
                publishAgentSkills/4::REQUIRED:DEFAULT:false publishInheritedExtensionResource/4::REQUIRED:DEFAULT:false publishToolResult/4::REQUIRED:DEFAULT:false
                publishToolResult/5::REQUIRED:DEFAULT:false toolResultLimit/1:-
                hasLiveWriter/2::REQUIRED:DEFAULT:false authenticateEventIngest/7::REQUIRED:DEFAULT:false
                commandKeyHash/2:- journalCorrupt/0:- journalPacks/0:-
                """);
    }

    // 【補足】ファサードに @Qualifier("managedAgentTransactionManager") が付いていることも併せて確認する。
    private static void assertEntries(Class<?> facade, String expected) {
        assertThat(facade.getAnnotation(Qualifier.class).value()).isEqualTo("managedAgentTransactionManager");
        // The facade may inherit an entry arm from a package-private
        // superclass; the population pin covers the whole hierarchy, so a
        // move between facade and superclass keeps the same contract.
        // ファサードは入口となる分岐をパッケージプライベートな親クラスから継承できる。
        // 構成の検証は階層全体を対象とするため、ファサードと親の間で移動しても契約は変わらない。
        List<String> actual = new java.util.ArrayList<>();
        for (Class<?> type = facade; type != null && type != Object.class; type = type.getSuperclass()) {
            Arrays.stream(type.getDeclaredMethods())
                    .filter(method -> !Modifier.isPrivate(method.getModifiers()) && !method.isSynthetic())
                    .map(method -> {
                        var tx = method.getAnnotation(Transactional.class);
                        String attributes = tx == null ? "-" : tx.transactionManager() + ":" + tx.propagation()
                                + ":" + tx.isolation() + ":" + tx.readOnly();
                        return method.getName() + "/" + method.getParameterCount() + ":" + attributes;
                    }).forEach(actual::add);
        }
        assertThat(actual).containsExactlyInAnyOrderElementsOf(List.of(expected.trim().split("\\s+")));
    }

    // 【補足】ファサードの .java ソースファイルを直接読み、SELECT / INSERT INTO / UPDATE MA_ / DELETE FROM が含まれないことを確認する。
    // パスは verification モジュールから見た相対パス（../persistence/src/main/java/...）なので、Maven がモジュールディレクトリで
    // テストを実行する前提。
    @Test
    void facadeSourcesContainNoBusinessSql() throws Exception {
        Path sources = Path.of("..", "persistence", "src", "main", "java")
                .resolve(ManagedAgentStore.class.getPackageName().replace('.', '/'));
        for (Class<?> facade : List.of(ManagedAgentStore.class, JdbcManagedSessionStore.class)) {
            assertNoBusinessSql(Files.readString(sources.resolve(facade.getSimpleName() + ".java")));
        }
    }

    // 【補足】SQL 検出ガードが小文字・大小混在の SQL も（大文字化して）検出できることを確認する。
    @Test
    void sqlGuardRejectsLowerAndMixedCaseStatements() {
        for (String sql : List.of("select * from ma_session", "iNsErT iNtO ma_session values (?)",
                "Update ma_session set title = ?", "delete from ma_session")) {
            assertThatThrownBy(() -> assertNoBusinessSql(sql)).isInstanceOf(AssertionError.class);
        }
    }

    private static void assertNoBusinessSql(String source) {
        assertThat(source.toUpperCase(Locale.ROOT))
                .doesNotContain("SELECT ", "INSERT INTO ", "UPDATE MA_", "DELETE FROM ");
    }
}
