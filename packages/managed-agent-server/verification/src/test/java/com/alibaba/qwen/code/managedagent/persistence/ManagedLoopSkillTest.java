package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.catalog.AgentDefinitionExtensions;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.StandaloneSkill;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;

import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: ManagedLoopSkill（Managed セッション作成時に、繰り返し実行用の /loop スキルを
// スキルカタログへ組み込む／子セッション用に絞り込むクラス）の単体テスト。DB は使わない純粋なロジックのテスト。
// 背景:
//   - /loop スキルの本文は「定期実行を作るツール」（CronCreate や LoopWakeup）の使い方を説明する。セッションの
//     ツールプロファイルによって使えるツールが違うので、プロファイルごとに本文の違う版（sidecar JSON）を選ぶ。
//   - Web Shell は手元の同梱（bundled）版 loop を「呼び出し元スキル」として送ってくることがある。サーバーが
//     置き換えてよいのはこの同梱版だけで、ユーザーや定義（agent definition）が書いた loop は保持する。
// 主な API: forProfile(profile) / mergeInto(merged, callerSkills, definitionCount, profile, sessionSkillsSupported,
// packageSkills) / childCatalog(inherited, childProfile, definitionHasLoop, serverLoopInjected)。
// 「R3-1」「R7-1」等はレビューラウンドの指摘番号【推測】で、どの回帰を防ぐテストかを示している。
class ManagedLoopSkillTest {
    private static final ObjectMapper JSON = new ObjectMapper();

    // 【補足】sidecar(): クラスパス上の /contracts/<name> にある sidecar JSON（name/description/body）を読む。
    // asset(): その body だけを返す。skill(): 指定プロファイルで loop スキルが選ばれ、必須項目が空でないことを確認して返す。
    @SuppressWarnings("unchecked")
    private static Map<String, Object> sidecar(String name) throws Exception {
        try (InputStream stream =
                ManagedLoopSkillTest.class.getResourceAsStream("/contracts/" + name)) {
            assertThat(stream).as("classpath asset %s", name).isNotNull();
            return JSON.readValue(new String(stream.readAllBytes(), StandardCharsets.UTF_8), Map.class);
        }
    }

    private static String asset(String name) throws Exception {
        return (String) sidecar(name).get("body");
    }

    private static Map<String, Object> skill(String profile) {
        Map<String, Object> skill = ManagedLoopSkill.forProfile(profile);
        assertThat(skill).as("profile %s receives the loop skill", profile).isNotNull();
        assertThat(skill.get("name")).isEqualTo("loop");
        assertThat((String) skill.get("description")).isNotBlank();
        assertThat((String) skill.get("body")).isNotBlank();
        return skill;
    }

    // 【補足】以下 3 テストはプロファイル → 本文の選択を検証する。
    // SHELL_V4 は両方の作成ツールを持つので union 版（CronCreate と LoopWakeup の両方を説明、Managed 向けに
    // 「スケジュールは常に永続」「キャンセルまで続く」と書き、ローカル版の「セッション限り」「7 日で失効」は書かない）。
    @Test
    void unionProfileNamesBothCreatorsWithManagedWording() throws Exception {
        Map<String, Object> skill = skill(WorkspaceToolProfiles.SHELL_V4);
        String body = (String) skill.get("body");
        assertThat(body).isEqualTo(asset("managed-loop-skill-union.json"));
        assertThat(skill.get("description")).isEqualTo(sidecar("managed-loop-skill-union.json").get("description"));
        assertThat(body).contains("CronCreate").contains("LoopWakeup");
        assertThat(body).contains("a Managed schedule is always durable");
        assertThat(body).contains("runs until cancelled");
        assertThat(body).doesNotContain("defaults to session-only");
        assertThat(body).doesNotContain("7 days after creation");
    }

    // 【補足】Cron だけを持つプロファイルは cron 版（LoopWakeup に一切触れない）、次のテストの SHELL_V3 は
    // wakeup 版（CronCreate に触れない）。使えないツールを本文で案内すると、モデルが存在しないツールを呼ぼうとするため。
    @Test
    void cronOnlyProfilesNameTheCronCreatorsAndNeverTheWakeupCreator() throws Exception {
        for (String profile : new String[] {
                WorkspaceToolProfiles.FILES_V4, WorkspaceToolProfiles.INTERNAL_TEAM_LEAD_V2}) {
            Map<String, Object> skill = skill(profile);
            String body = (String) skill.get("body");
            assertThat(body).isEqualTo(asset("managed-loop-skill-cron.json"));
            assertThat(body).contains("CronCreate").contains("CronList").contains("CronDelete");
            assertThat(body).doesNotContain("LoopWakeup").doesNotContain("loop_wakeup");
        }
    }

    @Test
    void wakeupOnlyProfileNamesTheWakeupCreatorAndNeverCronCreate() throws Exception {
        Map<String, Object> skill = skill(WorkspaceToolProfiles.SHELL_V3);
        String body = (String) skill.get("body");
        assertThat(body).isEqualTo(asset("managed-loop-skill-wakeup.json"));
        assertThat(body).contains("LoopWakeup").contains("CronList").contains("CronDelete");
        assertThat(body).doesNotContain("CronCreate").doesNotContain("cron_create");
    }

    // 【補足】Web Shell が送ってくる同梱版 loop（参照用 sidecar の本文と完全一致するもの）を作る。
    private static Map<String, Object> bundledCallerLoop() throws Exception {
        return Map.of("name", "loop", "description", "bundled",
                "body", asset("managed-loop-skill-bundled-body.json"));
    }

    // 【補足】ここから childCatalog() のテスト。READ（読み取り専用、スナップショットから作る子）は作成ツールを持たないので、
    // サーバーが組み込んだ loop だけを外し、それ以外（定義やユーザーが書いた loop、他のスキル）は残すのが正しい挙動。
    @Test
    void childCatalogDropsTheServerLoopForAReadOnlyChildAndKeepsOtherSkills() {
        var serverLoop = ManagedLoopSkill.forProfile(WorkspaceToolProfiles.SHELL_V4);
        var other = Map.<String, Object>of("name", "review", "description", "d", "body", "b");
        var inherited = java.util.List.of(serverLoop, other);
        // No definition loop: the inherited loop is the server variant, dropped for READ.
        // 定義自体にループはない。継承したループはサーバー用なので、READ では取り除く。
        var readChild = ManagedLoopSkill.childCatalog(inherited, WorkspaceToolProfiles.READ, false, true);
        assertThat(readChild).extracting(s -> s.get("name")).containsExactly("review");
    }

    @Test
    void childCatalogPreservesADefinitionAuthoredLoopForAReadOnlyChild() {
        var defLoop = Map.<String, Object>of("name", "loop", "description", "def", "body", "DEFINITION_LOOP");
        var other = Map.<String, Object>of("name", "review", "description", "d", "body", "b");
        var inherited = java.util.List.of(defLoop, other);
        var readChild = ManagedLoopSkill.childCatalog(inherited, WorkspaceToolProfiles.READ, true, false);
        assertThat(readChild).extracting(s -> s.get("name")).containsExactly("loop", "review");
        assertThat((String) readChild.get(0).get("body")).isEqualTo("DEFINITION_LOOP");
    }

    @Test
    void childCatalogDropsByServerProvenanceMarkerNotBodyText() {
        // R3-1: a superseded sidecar body (written by an earlier build, matching no
        // current sidecar) is still dropped for a READ child when the snapshot's
        // server-loop marker says the server injected it. Provenance comes from the
        // marker, not body text, so regeneration cannot leak the variant to the child.
        // R3-1。サイドカー本文が古いビルドで書かれ、現行のどれとも一致しなくても、スナップショットの
        // サーバーループの印がサーバーによる挿入を示せば READ の子から取り除く。由来は本文の一致ではなく
        // 印から判断し、再生成時にもサーバー用の内容が子に漏れないようにする。
        var supersededLoop = Map.<String, Object>of("name", "loop", "description", "old", "body", "RELEASE_N_BODY");
        var other = Map.<String, Object>of("name", "review", "description", "d", "body", "b");
        var inherited = java.util.List.of(supersededLoop, other);
        assertThat(ManagedLoopSkill.childCatalog(inherited, WorkspaceToolProfiles.READ, false, true))
                .extracting(s -> s.get("name")).containsExactly("review");
        // R7-1: the same unidentifiable body WITHOUT the marker is a user-authored
        // loop and is preserved, not assumed to be the server's.
        // R7-1。同じく識別できない本文でも、印がなければユーザー作成のループとして保存し、サーバーが生成
        // したものと決め付けない。
        assertThat(ManagedLoopSkill.childCatalog(inherited, WorkspaceToolProfiles.READ, false, false))
                .extracting(s -> s.get("name")).containsExactly("loop", "review");
        // Definition-authored: preserved by the definition-provenance carve-out
        // regardless of the marker.
        // 定義が作成元の場合は、その由来に基づく例外により印の有無にかかわらず保存する。
        assertThat(ManagedLoopSkill.childCatalog(inherited, WorkspaceToolProfiles.READ, true, false))
                .extracting(s -> s.get("name")).containsExactly("loop", "review");
        // A current server sidecar body is recognized as a fallback even without the marker.
        // 現行のサーバー側サイドカー本文は、印がなくても代替の判定で認識する。
        var serverLoop = ManagedLoopSkill.forProfile(WorkspaceToolProfiles.SHELL_V4);
        assertThat(ManagedLoopSkill.childCatalog(java.util.List.of(serverLoop, other), WorkspaceToolProfiles.READ, false, false))
                .extracting(s -> s.get("name")).containsExactly("review");
    }

    @Test
    void childCatalogKeepsAUserAuthoredCallerLoopForAReadOnlyChild() {
        // R7-1: a user-authored caller loop saved on the parent (definition owns
        // no loop, no server injection) must survive into the READ snapshot child,
        // not be deleted by name. Reverting to removeIf(name==loop) reddens this case.
        // R7-1。親に保存された呼び出し元のユーザー作成ループは、定義自体がループを持たずサーバーも挿入し
        // ていない場合、名前だけで削除せず READ スナップショットの子に引き継ぐ。removeIf(name==loop)
        // に戻すとこのケースが失敗する。
        var userLoop = Map.<String, Object>of("name", "loop", "description", "mine", "body", "MY_CUSTOM_LOOP_BODY");
        var other = Map.<String, Object>of("name", "review", "description", "d", "body", "b");
        var readChild = ManagedLoopSkill.childCatalog(java.util.List.of(userLoop, other), WorkspaceToolProfiles.READ, false, false);
        assertThat(readChild).extracting(s -> s.get("name")).containsExactly("loop", "review");
        assertThat((String) readChild.get(0).get("body")).isEqualTo("MY_CUSTOM_LOOP_BODY");
    }

    // 【補足】継承カタログが null → null（保存しない）、子プロファイルが null → 親のカタログをそのまま（同一インスタンス）、
    // 絞り込んだ結果が空 → null（空の行を保存すると以後のスナップショット読み取りで拒否されるため）。
    @Test
    void childCatalogSavesNothingWhenAResolvedChildCatalogWouldBeEmpty() {
        var serverLoop = ManagedLoopSkill.forProfile(WorkspaceToolProfiles.SHELL_V4);
        assertThat(ManagedLoopSkill.childCatalog(null, WorkspaceToolProfiles.READ, false, true)).isNull();
        var inherited = java.util.List.of(serverLoop);
        assertThat(ManagedLoopSkill.childCatalog(inherited, null, false, true)).isSameAs(inherited);
        // A read-only child of a server-loop-only parent resolves to nothing: no empty row.
        // サーバー用ループだけを持つ親の読み取り専用の子には何も残らないので、空の行を作らない。
        assertThat(ManagedLoopSkill.childCatalog(inherited, WorkspaceToolProfiles.READ, false, true)).isNull();
    }

    // 【補足】ここから mergeInto() のテスト。merged の先頭 definitionCount 件が定義由来のスキル、その後ろに callerSkills が追加される。
    // 戻り値はサーバー版 loop を組み込んだときだけ検証済みカタログ、組み込まなければ null（呼び出し側が merged を検証する）。
    @Test
    void mergeIntoPreservesADefinitionAuthoredLoopAndOnlyReplacesTheBundledCallerLoop() throws Exception {
        var defLoop = Map.<String, Object>of("name", "loop", "description", "def", "body", "DEFINITION_LOOP");
        // Definition owns a loop: the bundled caller import is dropped, no rival variant.
        // 定義自身にループがある場合は呼び出し元がインポートした同梱版を取り除き、競合する別バージョンを
        // 加えない。
        var merged = new java.util.ArrayList<>(java.util.List.of(defLoop));
        var injected = ManagedLoopSkill.mergeInto(merged, java.util.List.of(bundledCallerLoop()),
                merged.size(), WorkspaceToolProfiles.FILES_V4, true, List.of());
        assertThat(injected).isNull();
        assertThat(merged).extracting(s -> s.get("name")).containsExactly("loop");
        assertThat((String) merged.get(0).get("body")).isEqualTo("DEFINITION_LOOP");
        // No definition loop: the bundled caller import is replaced by the server variant.
        // 定義にループがなければ、呼び出し元がインポートした同梱版をサーバー版で置き換える。
        var merged2 = new java.util.ArrayList<Map<String, Object>>();
        var injected2 = ManagedLoopSkill.mergeInto(merged2, java.util.List.of(bundledCallerLoop()),
                merged2.size(), WorkspaceToolProfiles.FILES_V4, true, List.of());
        assertThat(injected2).isNotNull();
        assertThat(merged2).hasSize(1);
        assertThat((String) merged2.get(0).get("body")).contains("CronCreate");
    }

    @Test
    void mergeIntoPreservesAUserAuthoredCallerLoop() {
        var userLoop = Map.<String, Object>of("name", "loop", "description", "mine", "body", "MY_CUSTOM_LOOP");
        // Creator-bearing: the user's loop is kept and no server variant is injected.
        // 作成機能がある場合はユーザーのループを保存し、サーバー版は挿入しない。
        var merged = new java.util.ArrayList<Map<String, Object>>();
        var injected = ManagedLoopSkill.mergeInto(merged, java.util.List.of(userLoop),
                merged.size(), WorkspaceToolProfiles.FILES_V4, true, List.of());
        assertThat(injected).isNull();
        assertThat(merged).extracting(s -> s.get("name")).containsExactly("loop");
        assertThat((String) merged.get(0).get("body")).isEqualTo("MY_CUSTOM_LOOP");
        // Creator-less: only the bundled import is dropped; a user-authored loop stays.
        // 作成機能がない場合も、取り除くのはインポートした同梱版だけ。ユーザー作成のループは残す。
        var merged2 = new java.util.ArrayList<Map<String, Object>>();
        var injected2 = ManagedLoopSkill.mergeInto(merged2, java.util.List.of(userLoop),
                merged2.size(), WorkspaceToolProfiles.FILES, true, List.of());
        assertThat(injected2).isNull();
        assertThat((String) merged2.get(0).get("body")).isEqualTo("MY_CUSTOM_LOOP");
    }

    @Test
    void mergeIntoReplacesTheTrimmedBundledImportTheDaemonPublishes() throws Exception {
        // The daemon publishes the bundled body trimmed (skill-manager / parseSkillContent
        // `body.trim()`); the reference sidecar must equal that wire value, so a caller
        // loop carrying the trimmed body is still recognized as the bundled import. An
        // untrimmed reference would fail this exact comparison and keep the local body.
        // デーモンは同梱の本文の前後の空白を取り除いて公開する（skill-manager の parseSkillContent の
        // body.trim()）。参照用サイドカーをその通信値と一致させ、トリム済みの本文を持つ呼び出し元の
        // ループも同梱版として識別する。参照の空白を残すと完全一致せず、ローカルの本文を誤って保持する。
        var trimmed = Map.<String, Object>of("name", "loop", "description", "bundled",
                "body", ((String) bundledCallerLoop().get("body")).trim());
        var merged = new java.util.ArrayList<Map<String, Object>>();
        var injected = ManagedLoopSkill.mergeInto(merged, java.util.List.of(trimmed),
                merged.size(), WorkspaceToolProfiles.FILES_V4, true, List.of());
        assertThat(injected).isNotNull();
        assertThat((String) merged.get(0).get("body")).contains("CronCreate");
    }

    @Test
    void mergeIntoPreservesAUserAuthoredLoopAlongsideTheBundledImport() throws Exception {
        // A bundled import plus a user-authored loop: provenance classifies the whole
        // caller set, so the user's loop is preserved (no silent delete-by-name) and no
        // rival variant is injected; caller validation reports the duplicate name.
        // インポートした同梱版とユーザー作成のループが共存する場合、由来の判定は呼び出し元の集合全体を
        // 対象とする。ユーザーのループは名前だけで削除せず、競合する版も挿入しない。名前の重複は呼び出し
        // 元の検証で報告する。
        var userLoop = Map.<String, Object>of("name", "loop", "description", "mine", "body", "MY_CUSTOM_LOOP");
        var merged = new java.util.ArrayList<Map<String, Object>>();
        var injected = ManagedLoopSkill.mergeInto(merged,
                java.util.List.of(bundledCallerLoop(), userLoop), merged.size(), WorkspaceToolProfiles.FILES_V4,
                true, List.of());
        assertThat(injected).isNull();
        assertThat(merged).extracting(s -> s.get("body")).contains("MY_CUSTOM_LOOP");
        // Order-independent: the user-authored loop survives regardless of position.
        // 順序に依存せず、ユーザー作成のループはどの位置にあっても保存する。
        var merged2 = new java.util.ArrayList<Map<String, Object>>();
        var injected2 = ManagedLoopSkill.mergeInto(merged2,
                java.util.List.of(userLoop, bundledCallerLoop()), merged2.size(), WorkspaceToolProfiles.FILES_V4,
                true, List.of());
        assertThat(injected2).isNull();
        assertThat(merged2).extracting(s -> s.get("body")).contains("MY_CUSTOM_LOOP");
    }

    // 【補足】このテストだけ対象が ExternalWorkspaceSessionPolicies.selectApprovalMode()。承認モード（auto-edit 等）を
    // 選び直して AgentPin（セッション作成時に固定する設定一式）を作り直しても、定義のスキルが引き継がれることを確認する。
    @Test
    void selectApprovalModeCarriesTheDefinitionSkillsThroughApprovalSelection() {
        // A requested approval mode rebuilds the pin; the definition's Skills must
        // survive that rebuild or a creator-bearing definition loses its catalog and
        // the server variant takes the definition loop's place. Dropping pin.skills()
        // here (List.of()) reddens this case.
        // 承認モードを指定すると固定した内容を再構築する。この際は定義のスキルを引き継がなければ、
        // 作成機能のある定義がカタログを失い、定義のループがサーバー版に置き換わる。ここで pin.skills()
        // を捨てて List.of() にすると検査が失敗する。
        var defSkill = Map.<String, Object>of("name", "default", "description", "d", "body", "DEFAULT");
        var pin = new AgentSessionPolicies.AgentPin("1", null, "default",
                WorkspaceToolProfiles.FILES, false, false, java.util.List.of(defSkill));
        var selected = ExternalWorkspaceSessionPolicies.selectApprovalMode(pin, "auto-edit", true);
        assertThat(selected.approvalMode()).isEqualTo("auto-edit");
        assertThat(selected.skills()).containsExactly(defSkill);
    }

    @Test
    void mergeIntoDoesNotDoubleAppendCallerSkillsAlreadyCarriedByTheExternalPin() {
        // External creationPin carries the caller skills into the pin, so merged
        // already holds them. Appending callerSkills again duplicates every name
        // and the catalog validation refuses the whole creation.
        // 外部の creationPin が呼び出し元のスキルを固定した内容に取り込むため、merged にすでに含まれて
        // いる。callerSkills をもう一度加えると全名称が重複し、カタログの検証が作成全体を拒否する。
        var callerSkill = Map.<String, Object>of("name", "review", "description", "d", "body", "b");
        var merged = new ArrayList<>(List.of(callerSkill));
        var injected = ManagedLoopSkill.mergeInto(merged, List.of(),
                0, WorkspaceToolProfiles.EXTERNAL_FILES, true, List.of());
        assertThat(injected).isNull();
        assertThat(merged).containsExactly(callerSkill);
        assertThat(AgentDefinitionExtensions.sessionSkills(merged)).hasSize(1);
    }

    // 【補足】同梱版をサーバー版で置き換えるとき、呼び出し元が指定した起動フラグ（model_invocable: モデルが自分で
    // 呼べるか、user_invocable: ユーザーが呼べるか）はサーバー版に引き継ぐことを確認する。
    @Test
    void mergeIntoCarriesTheBundledCallerLoopInvocationFlagsOntoTheVariant() throws Exception {
        var callerLoop = new java.util.LinkedHashMap<String, Object>(bundledCallerLoop());
        callerLoop.put("model_invocable", false);
        var merged = new java.util.ArrayList<Map<String, Object>>();
        var injected = ManagedLoopSkill.mergeInto(merged, java.util.List.of(callerLoop),
                merged.size(), WorkspaceToolProfiles.FILES_V4, true, List.of());
        assertThat(injected).isNotNull();
        assertThat(injected).hasSize(1);
        assertThat(injected.get(0).get("model_invocable")).isEqualTo(false);
        assertThat((String) injected.get(0).get("body")).contains("CronCreate");
    }

    // 【補足】以下 4 テストはカタログ容量（公開上限 256 件 / 2 MiB）との関係を検証する。
    // 上限ちょうど（256 件）の場合は loop を追加できないので組み込みを見送り、カタログはそのまま。
    @Test
    void injectionIsSkippedWhenTheCallerCatalogIsAlreadyAtTheEntryCap() {
        var caller = new java.util.ArrayList<Map<String, Object>>();
        for (int i = 0; i < 256; i++) {
            caller.add(Map.of("name", "s" + i, "description", "d", "body", "b"));
        }
        var merged = new java.util.ArrayList<Map<String, Object>>();
        var injected = ManagedLoopSkill.mergeInto(merged, caller, merged.size(), WorkspaceToolProfiles.FILES_V4, true, List.of());
        assertThat(injected).isNull();
        assertThat(merged).hasSize(256);
        assertThat(merged).extracting(s -> s.get("name")).doesNotContain("loop");
    }

    // 【補足】選択済みのスキルパッケージ（StandaloneSkill）も件数枠を 1 つ使う。255 件 + パッケージ 1 件で満杯なら見送り、
    // 呼び出し元を 1 件減らすと loop を組み込めることを確認する。
    @Test
    void injectionReservesTheSelectedPackageEntry() {
        var caller = new ArrayList<Map<String, Object>>();
        for (int i = 0; i < 255; i++) {
            caller.add(Map.of("name", "s" + i, "description", "d", "body", "b"));
        }
        var packages = List.of(new StandaloneSkill("pkg:review", "Review", true, 200));
        var merged = new ArrayList<Map<String, Object>>();
        assertThat(ManagedLoopSkill.mergeInto(merged, caller, merged.size(), WorkspaceToolProfiles.SHELL_V4, true, packages)).isNull();
        assertThat(AgentDefinitionExtensions.sessionSkills(merged, packages)).isEqualTo(caller);

        merged.clear();
        caller.removeLast();
        assertThat(ManagedLoopSkill.mergeInto(merged, caller, merged.size(), WorkspaceToolProfiles.SHELL_V4, true, packages))
                .extracting(skill -> skill.get("name")).contains("loop");
    }

    @Test
    void injectionReservesTheSelectedPackagesCombinedBytes() {
        // Four JSON entries, three commas and two brackets exactly fill the catalog.
        // JSON の4エントリ、3つのコンマ、2つの角括弧でカタログの容量をちょうど満たす。
        // 【補足】パッケージ 4 件でバイト数の上限をちょうど使い切るので、loop を足すと超過する → 組み込みを見送る。
        int available = ManagedSessionStoreModels.MAX_AGENT_SKILLS_BYTES - 5;
        var packages = new ArrayList<StandaloneSkill>();
        for (int i = 0; i < 4; i++) {
            packages.add(new StandaloneSkill("pkg:s" + i, "Skill", true, available / 4 + (i == 0 ? available % 4 : 0)));
        }
        var merged = new ArrayList<Map<String, Object>>();
        assertThat(ManagedLoopSkill.mergeInto(merged, List.of(), merged.size(), WorkspaceToolProfiles.SHELL_V4, true, packages)).isNull();
        assertThat(AgentDefinitionExtensions.sessionSkills(merged, packages)).isEmpty();
    }

    @Test
    void overCapacitySkipDropsTheBundledLoopSoTheCreationStillSucceeds() throws Exception {
        // A definition skill plus a full caller catalog puts the merged catalog over
        // the entry cap once the variant is added. The skip must leave the bundled
        // import dropped, not restore it: restoring would push merged back over the
        // cap and the admission validation below would refuse the creation.
        // 定義のスキル1件と上限いっぱいの呼び出し元カタログを結合し、さらに別バージョンを加えると件数の
        // 上限を超える。追加を見送っても取り除いた同梱版を戻さない。戻すと merged が再び上限を超え、
        // この後の受付検証が作成を拒否する。
        var defSkill = Map.<String, Object>of("name", "def", "description", "d", "body", "b");
        var caller = new java.util.ArrayList<Map<String, Object>>();
        for (int i = 0; i < 255; i++) {
            caller.add(Map.of("name", "s" + i, "description", "d", "body", "b"));
        }
        caller.add(bundledCallerLoop());
        var merged = new java.util.ArrayList<>(java.util.List.of(defSkill));
        var injected = ManagedLoopSkill.mergeInto(merged, caller, merged.size(), WorkspaceToolProfiles.FILES_V4, true, List.of());
        assertThat(injected).isNull();
        assertThat(merged).hasSize(256);
        assertThat(merged).extracting(s -> s.get("name")).doesNotContain("loop");
        // The admission validates the merged catalog when no variant was injected;
        // it must accept the within-cap catalog rather than refuse the creation.
        // 別バージョンが挿入されなかった場合、受付時に結合済みカタログを検証する。上限内なら拒否せず作成
        // を受け付ける必要がある。
        var validated = AgentDefinitionExtensions.sessionSkills(merged);
        assertThat(validated).hasSize(256);
    }

    // 【補足】ループ作成ツールを持たないプロファイル（旧版 FILES/SHELL、MCP、READ など）や null では loop スキルを出さない。
    @Test
    void profilesWithoutALoopCreatorReceiveNoSkill() {
        assertThat(ManagedLoopSkill.forProfile(WorkspaceToolProfiles.FILES)).isNull();
        assertThat(ManagedLoopSkill.forProfile(WorkspaceToolProfiles.FILES_V3)).isNull();
        assertThat(ManagedLoopSkill.forProfile(WorkspaceToolProfiles.SHELL)).isNull();
        assertThat(ManagedLoopSkill.forProfile(WorkspaceToolProfiles.MCP)).isNull();
        assertThat(ManagedLoopSkill.forProfile(WorkspaceToolProfiles.INTERNAL_TEAM_LEAD)).isNull();
        assertThat(ManagedLoopSkill.forProfile(WorkspaceToolProfiles.READ)).isNull();
        assertThat(ManagedLoopSkill.forProfile(null)).isNull();
    }

    // 【補足】外部ワークスペース（EXTERNAL_FILES プロファイル）でのセッション作成時の AgentPin を作る。
    // Mockito で「外部ファイルの利用を許可」するワークスペース登録をモックし、呼び出し元スキルを持つ作成コマンドを渡す。
    // この経路では creationPin() が呼び出し元スキルを pin に取り込むため、mergeInto の definitionCount は 0 で呼ぶ。
    private static AgentSessionPolicies.AgentPin externalCreationPin(
            List<Map<String, Object>> skills) {
        var workspaces = mock(JdbcManagedWorkspaceRegistry.class);
        var binding = mock(ContextBinding.class);
        when(workspaces.externalFilesAllowed(binding)).thenReturn(true);
        var command = SessionCreationCommand.builder()
                .agentId("qwen-code")
                .skills(skills)
                .build();
        return ExternalWorkspaceSessionPolicies.creationPin(true, workspaces, binding,
                new AgentSessionPolicies.AgentPin("1", null, "default",
                        WorkspaceToolProfiles.EXTERNAL_FILES, false, false, List.of()),
                command);
    }

    @Test
    void externalCreationPinCarriesTheCallerCatalogExactlyOnceThroughAdmission() {
        // The external creationPin is the only carrier of the caller catalog, so
        // the admission appends nothing and classifies the whole merged list as
        // caller content (count 0). Reverting the pin to List.of() reddens the
        // first assertion; appending the catalog again reddens the exact-once
        // assertion with a duplicate name.
        // 外部の creationPin だけが呼び出し元カタログを運ぶため、受付側は何も追加せず、結合済みの全
        // リストを呼び出し元の内容として分類する（件数0）。固定内容を List.of() に戻せば最初の検査が、
        // カタログを二重追加すれば名前の重複により各1回を確かめる検査が失敗する。
        var review = Map.<String, Object>of("name", "review", "description", "d", "body", "b");
        var docs = Map.<String, Object>of("name", "docs", "description", "d", "body", "b");
        var caller = List.of(review, docs);
        var pin = externalCreationPin(caller);
        assertThat(pin.skills()).containsExactly(review, docs);
        var merged = new ArrayList<>(pin.skills());
        var injected = ManagedLoopSkill.mergeInto(merged, List.of(), 0, pin.toolProfile(), true, List.of());
        assertThat(injected).isNull();
        assertThat(merged).containsExactly(review, docs);
        assertThat(AgentDefinitionExtensions.sessionSkills(merged)).hasSize(2);
    }

    @Test
    void externalCreationDropsTheBundledLoopImportInsteadOfPublishingCreatorlessLoop() throws Exception {
        // The files lane publishes no loop creator, so a bundled caller import that
        // reached the pin must be dropped rather than served with a body naming
        // creators the profile lacks. Classifying the pin slice as definition
        // content (count merged.size()) leaves it in the catalog.
        // ファイルのレーンはループ作成機能を公開しない。固定内容に届いた同梱ループは、プロファイルにない
        // 作成機能を本文で示したまま提供せず取り除く。この部分を定義の内容に分類すると（件数
        // merged.size()）、カタログに残ってしまう。
        var review = Map.<String, Object>of("name", "review", "description", "d", "body", "b");
        var caller = List.of(review, bundledCallerLoop());
        var pin = externalCreationPin(caller);
        var merged = new ArrayList<>(pin.skills());
        var injected = ManagedLoopSkill.mergeInto(merged, List.of(), 0, pin.toolProfile(), true, List.of());
        assertThat(injected).isNull();
        assertThat(merged).containsExactly(review);
    }
}
