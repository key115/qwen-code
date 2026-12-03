/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeAll, describe, expect, it } from 'vitest';
import {
  PermissionModes,
  rulesForToolName,
  type PermissionMode,
  type PermissionRules,
} from '../../permissions/manager/decision/index.js';
import { initializeShellParsers } from '../../utils/shell-utils.js';
import { checkShellPermission } from './shellPermissions.js';
import { withSessionModeForTest } from '../../test-utils/config.js';
import { withToolLevelRules } from '../tool-checkers/rule-precedence.js';
import { createShellToolChecker } from '../tool-checkers/checkers/bash-checker.js';
import { isDangerousShellCommand } from './dangerousCommandDetection.js';
import { checkDangerousRemoval } from './dangerousRemoval.js';
import { analyzeShellCommand } from './shellCommandAnalysis.js';

// 【補足】このファイルの役割: Bash ツールの権限判定全体（shellPermissions.ts + bash-checker.ts + モード適用）に対する
// 回帰テスト（regression test）集。実際に報告された誤判定パターンを固定化し、再発を防ぐ。
// 主なテーマ:
// 1. 実運用で見られた長い複数行の後片付けスクリプトの判定が、行継続（\ + 改行）の有無で変わらないこと
// 2. コマンド置換の「予算（budget）」（最大 64 個）: ヒアドキュメント（<<'EOF' ... EOF）の中のデータは
//    実行されないので数えないが、シェルに流し込まれる場合は実行されるので数える
// 3. ヒアドキュメントと権限モード（Default / Yolo / DontAsk）・allow / deny ルールの関係
// 4. 危険な操作（git reset --hard 等）の検出と、引数の中の文字列を誤検出しないこと
// 権限モード: Default = 必要に応じ確認、Yolo = ほぼ全自動許可（ただし bypassImmune な確認は残る）、
// DontAsk = 確認せず、許可されていないものは拒否。

// 【補足】以下 2 つは実際のエージェントセッションで生成された後片付けスクリプトの例（String.raw はエスケープを解釈しない生文字列）。
// `cd /tmp && rm -rf ...` や `rm -f /tmp/...` を含むので「危険なコマンド」として確認対象になる。
const benchmarkCleanup = String.raw`cd /tmp && rm -rf __pycache__ bench1.py bench2.py bench3.py bench4.py bench2.log bench3.log bench4.log \
  dbg1.py dbg2.py dbg3.py dbg4.py dbg5.py dbg6.py dbg7.py \
  diff_c.log diff_new.log e.cnf e.out exp1.py exp1.log \
  fm_a.py fm_c.py fm_g.py fm_i.py fm_j.py fm_k.py fm_l.py fm_n.py fm_nowit.py fm_p.py fm_r.py fm_s.py fm_t.py fm_w.py \
  fuzz_bitset.log fuzz_solver.log fuzz_sparse.py fuzz_units.py \
  gen3.py h10.json hang20.json hard.log inst3.py inst4.py inst5.py inst6.py \
  instr.py instr.log instr2.py instr2.log prof1.py prof1.log prof2.py prof2.log \
  r3_50_*.cnf r3_80_*.cnf r3_100_*.cnf r3_150_*.cnf r3_200_*.cnf \
  scan3.py scan3.log scale.log scale_c.log t.cnf t.out td.log \
  t3.py t3.log t4.py t4.log t5.py t6.py t7.py t8.py t8.log t9.py \
  t10.py t11.py t12.py t13.py t14.py t15.py t15.log t16.py t17.py t18.py t19.py \
  t20.py t20.log t21.py t21.log t22.py t22.log t23.py t24.py t24.log t25.py t25.log \
  t26.py t26.log t27.py t27.log t28.py t28.log t29.py t29.log t30.py t30.log t31.py t31.log t32.py
echo "remaining non-harness files in /tmp:"
ls /tmp | grep -v -E '^(perf-litellm|qoder|sandbox_monitor|qodercli-natives|tmp\.)' | tr '\n' ' '; echo
echo "harness files intact: $(ls /tmp | grep -cE '^(perf-litellm|qoder|sandbox_monitor|qodercli-natives|tmp\.)')"`;

const brokerCleanup = String.raw`rm -f /tmp/validate_all.sh /tmp/sub_plain.out /tmp/sub_plain.err /tmp/pub_plain.err \
      /tmp/sub_tls.out /tmp/sub_tls.err /tmp/pub_tls.err /tmp/f1.out /tmp/f2.out \
      /tmp/v1 /tmp/v2 /tmp/t1.conf /tmp/t2.conf /tmp/plain_vars.sh /tmp/tls_vars.sh \
      /tmp/retained_before.txt /tmp/retained_after.txt /tmp/retained_msg.txt /tmp/retained_topic.txt
echo "=== FINAL STATE ==="
PID=$(cat /run/mosquitto/mosquitto.pid)
echo "broker PID: $PID"
ps -o pid,user,etime,args -p "$PID" --no-headers
echo "enabled: $(systemctl is-enabled mosquitto.service 2>&1)"
ss -ltn | grep -E ':1883|:8883'
echo "--- persistence db ---"; ls -l /var/lib/mosquitto/mosquitto.db
echo "--- log errors from broker itself ---"; grep -icE "error|warning" /var/log/mosquitto/mosquitto.log
echo "--- /app files: $(ls -1 /app/*.txt | wc -l) ---"`;

// 【補足】Bash の構文木パーサー（tree-sitter）を全テストの前に一度だけ初期化する。
beforeAll(initializeShellParsers);
// 【補足】空の権限ルールと、実運用に近い判定チェーン（ツールレベルのルール適用 → セッションのモード適用）を組んだチェッカー。
const rules: PermissionRules = { allow: {}, deny: {}, ask: {} };
const checker = withSessionModeForTest(
  withToolLevelRules('Bash', createShellToolChecker('Bash')),
  'Bash',
);
// 【補足】指定した権限モードとルールで Bash コマンドを判定する共通ヘルパー（作業ディレクトリは /app 固定）。
function checkMode(
  command: string,
  mode: PermissionMode,
  selectedRules = rules,
) {
  return checker.check(
    { command },
    {
      mode,
      rules: selectedRules,
      cwd: '/app',
      additionalDirectories: [],
      rulesForTool: rulesForToolName(selectedRules, 'Bash'),
      toolUseId: 'shell-permission-regression',
    },
  );
}

describe('multiline cleanup permission decisions', () => {
  // 【補足】行継続ありの原文と、`\` + 改行を取り除いた版の両方で、同じ判定になることを確認する:
  // - 安全チェックは「危険なコマンド」（shell.dangerous_command.ask）であり、bypassImmune ではない
  // - Default では ask、Yolo では allow（通常の危険コマンドは Yolo で省略できる）、DontAsk では deny
  // - Yolo でも `Bash(rm:*)` の deny ルールがあれば deny
  it.each([
    ['benchmark cleanup', benchmarkCleanup],
    ['broker cleanup', brokerCleanup],
  ])(
    '%s has the same safety finding with and without continuations',
    async (_name, command) => {
      for (const text of [command, command.replace(/\\\n/g, '')]) {
        const decision = checkShellPermission(
          { command: text, cwd: '/app' },
          { rules, additionalDirectories: [] },
          'Bash',
        );
        expect(decision.kind).toBe('ask');
        if (decision.kind === 'ask') {
          expect(decision.reason.decisionPoint).toBe(
            'shell.dangerous_command.ask',
          );
          expect(decision.reason.attribution).not.toHaveProperty(
            'bypassImmune',
            true,
          );
        }
        expect((await checkMode(text, PermissionModes.Default)).kind).toBe(
          'ask',
        );
        expect((await checkMode(text, PermissionModes.Yolo)).kind).toBe(
          'allow',
        );
        expect((await checkMode(text, PermissionModes.DontAsk)).kind).toBe(
          'deny',
        );
        expect(
          (
            await checkMode(text, PermissionModes.Yolo, {
              ...rules,
              deny: { localSettings: ['Bash(rm:*)'] },
            })
          ).kind,
        ).toBe('deny');
      }
    },
  );

  // 【補足】一方、ルートやワークスペース（/app）の削除、空になりうる変数を使う削除などの壊滅的な削除は、
  // Yolo モードでも確認（ask）を残す（dangerousRemoval.ts の bypassImmune な確認）。
  it.each(['rm -rf /', 'rm -rf /app', 'rm -rf $UNSET/*', 'echo "$(rm -rf /)"'])(
    'keeps catastrophic deletion protected under Yolo: %s',
    async (command) => {
      expect((await checkMode(command, PermissionModes.Yolo)).kind).toBe('ask');
    },
  );
});

// 【補足】コマンド置換が多すぎると解析を諦めて、rm を含むなら確認を求める「予算ガード」がある（上限 64 個）。
// このテスト群は、ヒアドキュメントの中身が「ただのデータ」か「シェルとして実行される入力」かを区別して数えることを検証する。
describe('substitution safety budget respects heredoc syntax', () => {
  // 【補足】テストデータの組み立て:
  // - substitutions(n): `$(printf x)` を n 個並べた文字列
  // - quotedInput(consumer, body): `consumer <<'EOF'` で body を渡す引用符付きヒアドキュメント（中身は展開されない）
  // - notes: バッククォート付きの `rm` を 83 個並べた文字列（素朴に数えると予算 64 を超える）
  // - literalNotes: notes を Python スクリプトのデータとして渡すコマンド（実行されないので数えてはいけない）
  // - overBudget: 実際に 65 個の置換と rm を含むシェルスクリプト
  // - protectedAsk: 予算ガード（dangerousRemoval の bypassImmune な ask）が働いたときの期待値
  const substitutions = (count: number, token = '$(printf x)') =>
    Array.from({ length: count }, () => token).join(' ');
  const quotedInput = (consumer: string, body: string) =>
    `${consumer} <<'EOF'\n${body}\nEOF`;
  const notes = Array.from({ length: 83 }, () => '`rm`').join(' ');
  const literalNotes = quotedInput(
    'python3 -',
    `notes = """${notes}"""\nprint(notes)`,
  );
  // An ordinary removal cannot satisfy this assertion without the budget guard.
  // 普通の削除（rm -f ./build）は、予算ガードがなければこのアサーション（protectedAsk）を満たせない。
  const overBudget = `${substitutions(65)}\nrm -f ./build`;
  const protectedAsk = {
    kind: 'ask',
    reason: {
      attribution: { safetyCheckKind: 'dangerousRemoval', bypassImmune: true },
    },
  };

  // 【補足】ヒアドキュメントの中身を Python などシェル以外が消費する場合は、中のバッククォートを置換として数えず、Yolo で allow になる。
  it.each([
    'python3 -',
    'cd /tmp && python3 -',
    'false || python3 -',
    'cd /tmp && printf ready && python3 -',
    'printf ready; python3 -',
    'python3 - bash ssh',
    'cd /tmp && python3 - "$MODEL" bash',
  ])('does not count quoted data consumed by %s', async (consumer) => {
    expect(
      (
        await checkMode(
          literalNotes.replace('python3 -', consumer),
          PermissionModes.Yolo,
        )
      ).kind,
    ).toBe('allow');
  });

  // 【補足】`Bash`（全 Bash コマンド許可）の allow ルールはデータ部分には効くが、シェルに渡される予算超過は免除しない。
  it('lets explicit authorization cover data but never waive the budget guard', async () => {
    const selectedRules = { ...rules, allow: { localSettings: ['Bash'] } };
    expect(
      (
        await checkMode(
          `cd /tmp && ${literalNotes}`,
          PermissionModes.Default,
          selectedRules,
        )
      ).kind,
    ).toBe('allow');
    expect(
      await checkMode(
        quotedInput('bash', overBudget),
        PermissionModes.Default,
        selectedRules,
      ),
    ).toMatchObject(protectedAsk);
  });

  // 【補足】`cat > notes.md` へのヒアドキュメント入力では、データ部分を判定から除外するが、
  // ファイル書き込み権限まで与えるわけではない（Default では fs_write.default.ask で確認）。
  it('omits list input data without granting file write permission', async () => {
    const command = quotedInput('cd /tmp && cat > notes.md', notes);
    const selectedRules = { ...rules, allow: { localSettings: ['Bash'] } };
    expect(
      (await checkMode(command, PermissionModes.Yolo, selectedRules)).kind,
    ).toBe('allow');
    expect(
      await checkMode(command, PermissionModes.Default, selectedRules),
    ).toMatchObject({
      kind: 'ask',
      reason: { decisionPoint: 'fs_write.default.ask' },
    });
  });

  // 【補足】ヒアドキュメントがシェルとして実行されうる消費者（bash, sudo bash, ssh, docker exec, PowerShell, cmd,
  // プロセス置換 >(bash)、パイプで bash へ、eval / source など）の場合は、予算ガードを維持すること。
  // 表記ゆれ（bash.exe、大文字、引用符、バックスラッシュ入り、$SHELL、コマンド置換で名前を作る等）でもすり抜けないことを確認する。
  // `it.each<readonly [string, string]>` はジェネリクスで各テストケースの型（2 要素の読み取り専用タプル）を指定している。
  it.each<readonly [string, string]>([
    ...[
      'bash',
      'bash.exe',
      '/usr/bin/bash.exe',
      '"/usr/bin/BASH.EXE"',
      '"/bin/bash"',
      '/bin/ba\\sh',
      '"$SHELL"',
      '$(printf bash)',
      '`echo`',
      'fish',
      'ash',
      'mksh',
      'csh',
      'tcsh',
      'sudo bash',
      'env bash',
      'env.exe bash',
      'cat | bash -s',
      'ssh.exe example.invalid',
      'su -',
      'ssh example.invalid',
      'chroot /sandbox /bin/bash',
      'nsenter -t 123 -m /bin/bash',
      'docker exec -i container bash',
      'podman exec -i container bash',
      'kubectl exec -i pod -- bash',
      'wsl',
      'wsl.exe -e bash',
      'rsh example.invalid',
      'mosh example.invalid',
      'nerdctl exec -i container bash',
      'lxc exec container -- bash',
      'incus exec container -- bash',
      'powershell -Command -',
      'powershell.exe -Command -',
      'pwsh -Command -',
      'pwsh.exe -File -',
      'cmd /Q',
      'cmd.exe /Q',
      'tee >(bash)',
      'cat > >(bash)',
      'tee /dev/fd/3 3> >(bash)',
      'cd /tmp && tee >(bash)',
      'cd /tmp && cat > >(bash)',
      'bash && python3 -',
      'cd /tmp && bash',
      'cd /tmp && ssh example.invalid',
      'cd /tmp && cat | bash',
      'cd /tmp && $(printf bash)',
      '(cat) && python3 -',
    ].map((consumer) => [consumer, quotedInput(consumer, overBudget)] as const),
    ['redirect after heredoc', `cat <<'EOF' > >(bash)\n${overBudget}\nEOF`],
    ['downstream pipeline', `cat <<'EOF' | bash -s\n${overBudget}\nEOF`],
    ['process substitution', `bash <(${quotedInput('cat', overBudget)}\n)`],
    ['eval', `eval "$(${quotedInput('cat', overBudget)}\n)"`],
    ['source', `source <(${quotedInput('cat', overBudget)}\n)`],
    ['dot', `. <(${quotedInput('cat', overBudget)}\n)`],
  ])('retains the budget for %s', async (_name, command) => {
    expect(await checkMode(command, PermissionModes.Yolo)).toMatchObject(
      protectedAsk,
    );
  });

  // 【補足】データ部分の後ろにある本物の置換は数える。境界値テスト: 64 個なら allow、65 個なら予算ガードが働く。
  it.each(['$(printf x)', '`printf x`'])(
    'counts real %s substitutions after the quoted data at the 64/65 boundary',
    async (token) => {
      for (const count of [64, 65]) {
        const command = `${literalNotes}\nprintf '%s' ${substitutions(count, token)}\nrm -f ./build`;
        const result = await checkMode(command, PermissionModes.Yolo);
        if (count === 64) expect(result.kind).toBe('allow');
        else expect(result).toMatchObject(protectedAsk);
      }
    },
  );

  // 【補足】引用符なしのヒアドキュメント（<<EOF）では中の置換が実際に展開・実行されるので、予算に数える。
  it.each(['$(printf x)', '`printf x`'])(
    'retains the budget for %s in unquoted input',
    async (token) => {
      const command = `cat <<EOF\n${substitutions(65, token)}\nrm -f ./build\nEOF`;
      expect(await checkMode(command, PermissionModes.Yolo)).toMatchObject(
        protectedAsk,
      );
    },
  );

  // 【補足】データの後ろや、予算内のシェル入力の中にある壊滅的な削除（rm -rf /app）は、allow ルールがあっても確認を残す。
  it.each([
    ['after data', `${literalNotes}\nrm -rf /app`],
    ['in shell input below the budget', quotedInput('bash.exe', 'rm -rf /app')],
  ])('still protects catastrophic removal %s', async (_name, command) => {
    expect(
      await checkMode(command, PermissionModes.Yolo, {
        ...rules,
        allow: { localSettings: ['Bash'] },
      }),
    ).toMatchObject(protectedAsk);
  });

  // 【補足】ルールの照合で .exe を落とさないこと（`Bash(bash.exe:*)` の deny が bash.exe に効く）。
  it('keeps .exe in the authorization rule identity', async () => {
    expect(
      (
        await checkMode('bash.exe -c "printf x"', PermissionModes.Yolo, {
          ...rules,
          deny: { localSettings: ['Bash(bash.exe:*)'] },
        })
      ).kind,
    ).toBe('deny');
  });

  // 【補足】`Bash(bash.exe:*)` のプレフィックス allow ルールで、ヒアドキュメントで渡す任意のシェルスクリプトまで許可しないこと。
  it('does not allow a quoted shell script through an executable prefix rule', async () => {
    expect(
      (
        await checkMode(
          quotedInput('bash.exe', 'printf hello'),
          PermissionModes.Default,
          { ...rules, allow: { localSettings: ['Bash(bash.exe:*)'] } },
        )
      ).kind,
    ).toBe('ask');
  });

  // 【補足】構文解析結果（syntax）が無いときはヒアドキュメントをデータと判別できないので、保守的に全部数えて予算ガードを働かせる。
  it('retains the conservative budget when syntax analysis is unavailable', () => {
    expect(
      checkDangerousRemoval(
        literalNotes,
        { ...analyzeShellCommand(literalNotes), syntax: undefined },
        {
          executionCwd: '/app',
          permissionCwd: '/app',
          additionalDirectories: [],
        },
      ),
    ).toMatchObject(protectedAsk);
  });
});

// 【補足】ヒアドキュメントの扱いと、権限モード・ルールの関係を検証するテスト群。
describe('heredoc permissions respect authorization and mode', () => {
  // 【補足】引用符なしヒアドキュメント内の $(rm -rf /app) は実際に実行されるので、Yolo でも bypassImmune な確認を残す。
  // 紛らわしい文字列（printf の引数の 'rm -rf /app'）が前後にあっても正しく判定すること。
  it.each([
    "bash -c 'cat <<EOF\n$(rm -rf /app)\nEOF'",
    "printf '%s' 'rm -rf /app'; cat <<EOF\n$(rm -rf /app)\nEOF",
    "cat <<EOF\n$(rm -rf /app)\nEOF\nprintf '%s' 'rm -rf /app'",
    'bash -c \'printf "%s" "rm -rf /app"; cat <<EOF\n$(rm -rf /app)\nEOF\'',
  ])(
    'keeps executed heredoc substitutions protected under Yolo: %s',
    async (command) => {
      const result = await checkMode(command, PermissionModes.Yolo);
      expect(result.kind).toBe('ask');
      if (result.kind === 'ask') {
        expect(result.reason.attribution).toMatchObject({
          safetyCheckKind: 'dangerousRemoval',
          bypassImmune: true,
        });
      }
    },
  );

  // 【補足】引用符付きヒアドキュメント（<<'EOF'）やエスケープされた \$( ) は展開されないデータなので、危険とは見なさない。
  it.each([
    "printf '%s' 'rm -rf /app'; cat <<'EOF'\n$(rm -rf /app)\nEOF",
    'bash -c "cat <<\'EOF\'\n\\$(rm -rf /app)\nEOF"',
  ])(
    'does not treat quoted heredoc data as an executed substitution: %s',
    async (command) => {
      expect((await checkMode(command, PermissionModes.Yolo)).kind).toBe(
        'allow',
      );
      expect(isDangerousShellCommand({ command })).toBeNull();
    },
  );

  // 【補足】シェルへのヒアドキュメント入力の中身は静的に検証しきれない「入力データ」として扱われ、Yolo の自動許可がそのまま効く
  // （【推測】中身の rm を壊滅的な削除として拾わない既知の挙動を、意図的に固定化している）。
  it.each([
    'bash <<EOF\nrm -rf /app\nEOF',
    "bash -c 'cat <<EOF\n`rm -rf /app`\nEOF'",
  ])(
    'preserves bypass behavior for shell heredoc input: %s',
    async (command) => {
      expect((await checkMode(command, PermissionModes.Yolo)).kind).toBe(
        'allow',
      );
    },
  );

  // 【補足】mysql にヒアドキュメントで SQL を渡す場合、DROP TABLE が含まれていても危険コマンド検出の対象外で、
  // `Bash` のツールレベル allow があれば Default モードでも allow になる。
  it('honors tool-level allow for SQL heredoc input in Default mode', async () => {
    const command = "mysql <<'SQL'\nDROP TABLE examples;\nSQL";
    expect(isDangerousShellCommand({ command })).toBeNull();
    expect(
      (
        await checkMode(command, PermissionModes.Default, {
          ...rules,
          allow: { localSettings: ['Bash'] },
        })
      ).kind,
    ).toBe('allow');
  });

  // 【補足】各コマンドについて次を確認する:
  // 1. DontAsk モード（確認できないので許可されていなければ拒否）での判定。cat や sed へのデータ入力は読み取り専用なので allow、
  //    python3 / bash へのスクリプト入力や、ヒアドキュメントが 2 つある紛らわしいものは deny
  // 2. Yolo では allow
  // 3. `Bash` または全文一致の allow ルールがあれば DontAsk でも allow
  // 4. `Bash` の deny ルールがあれば Yolo でも deny（ルールはモードより優先）
  it.each([
    ["cat <<'EOF'\nhello\nEOF", 'allow'],
    ["python3 <<'EOF'\nprint('hello')\nEOF", 'deny'],
    ['bash <<EOF\nprintf hello\nEOF', 'deny'],
    ["cat <<'EOF' | bash\nprintf hello\nEOF", 'deny'],
    ["sed -n '1p' <<'EOF'\nhello\nEOF", 'allow'],
    ["cat <<'A' <<'B'\nhello\nA\nworld\nB", 'deny'],
  ])('%s', async (command, withoutAuthorization) => {
    expect((await checkMode(command, PermissionModes.DontAsk)).kind).toBe(
      withoutAuthorization,
    );
    expect((await checkMode(command, PermissionModes.Yolo)).kind).toBe('allow');
    for (const allow of ['Bash', `Bash(${command})`]) {
      expect(
        (
          await checkMode(command, PermissionModes.DontAsk, {
            ...rules,
            allow: { localSettings: [allow] },
          })
        ).kind,
      ).toBe('allow');
    }
    expect(
      (
        await checkMode(command, PermissionModes.Yolo, {
          ...rules,
          deny: { localSettings: ['Bash'] },
        })
      ).kind,
    ).toBe('deny');
  });
});

// 【補足】dangerousCommandDetection.ts の isDangerousShellCommand()（危険なコマンドの検出）の回帰テスト。
describe('dangerous operations retain their confirmation policy', () => {
  // 【補足】削除、git の履歴破壊系（reset --hard, push --force, clean, stash drop 等）、k8s / terraform の破棄、
  // SQL の DROP / DELETE、そして bash -c や $( ) の内側に隠れたものも検出すること。
  it.each([
    'rm -rf /tmp/scratch',
    'rm -r scratch',
    'rm -f scratch',
    'git reset --hard',
    'git push origin main --force',
    'git push --force-with-lease',
    'git clean -fd',
    'git checkout -- .',
    'git restore .',
    'git stash drop',
    'git stash clear',
    'git branch -D topic',
    'git commit --amend',
    'git commit --no-verify',
    'kubectl delete pod example',
    'terraform destroy',
    'mysql -e "DROP TABLE examples"',
    'psql -c "DELETE FROM examples;"',
    'python3 -c \'cursor.execute("DROP TABLE examples")\'',
    "bash -c 'git reset --hard'",
    'echo "$(git reset --hard)"',
  ])('detects %s', (command) => {
    expect(isDangerousShellCommand({ command })).not.toBeNull();
  });

  // 【補足】ドライラン（git clean -n）、引数や引用符内・コメント内に危険な文字列が出てくるだけのものは誤検出しないこと。
  it.each([
    'git clean -nfd',
    'git status',
    "printf '%s' 'git reset --hard'",
    "grep 'git reset --hard' README.md",
    "git commit -m 'git reset --hard'",
    "git commit -m '--amend'",
    "git 'reset --hard'",
    "'git reset --hard'",
    '# git reset --hard\npwd',
  ])('does not mistake ordinary arguments for commands: %s', (command) => {
    expect(isDangerousShellCommand({ command })).toBeNull();
  });
});
