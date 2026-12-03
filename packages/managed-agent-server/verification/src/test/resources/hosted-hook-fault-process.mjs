// FG13c (issue #14449): the managed command-Hook fixture. A Hook is a
// decision gate with a process behind it, so the fault cells need a command
// that can hold while a descendant keeps its cgroup unit populated, and one
// that dies on SIGKILL while it runs.
//
// 日本語
// FG13c（issue #14449）: 管理対象のコマンド型フック（command Hook）用フィクスチャ。フックは裏にプロセスを
// 持つ判定ゲート（decision gate）なので、障害テストの各セルには、子孫プロセスが cgroup ユニットを使用中の
// まま保留し続けるコマンドと、実行中に SIGKILL で死ぬコマンドが必要になる。
//
// 【補足】このファイルの役割: HostedHookFaultGatesIT / HostedHookCancelFaultGatesIT /
// HostedHookStreamGapIT / HostedHookMessageDisplayReloadIT などの Java 結合テストから、Worker が
// フックとして起動するプロセス。引数は [mode, evidence, holdMs, signalMode]:
//   - mode: hook（フック本体）/ child（フックが起こす子孫プロセス）
//   - evidence: pid・起動時刻・boot_id・cgroup を追記する JSONL（テストが後で読み、プロセスの終了を検証）
//   - holdMs: 判定を返すまでの保留時間（ミリ秒）。数値でなければ無期限に保留
//   - signalMode: 障害パターン（hook-solo / hook-deny / hook-release / hook-suppress / hook-fail /
//     hook-ignore-term / default）
import { spawn } from 'node:child_process';
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  writeSync,
} from 'node:fs';
import { fileURLToPath } from 'node:url';

const [mode, evidence, holdMsRaw = '0', signalMode = 'default'] =
  process.argv.slice(2);
const holdMs = Number(holdMsRaw);
// 【補足】/proc/self/stat から starttime（22 番目の項目）を取り出す。pid と合わせてプロセスを一意に識別する。
const stat = () =>
  readFileSync('/proc/self/stat', 'utf8').split(') ').at(-1).split(' ')[19];

// 【補足】1 行の JSON を追記して fsync する（直後に SIGKILL されても証拠を残すため）。
function append(file, value) {
  const fd = openSync(file, 'a');
  try {
    writeSync(fd, JSON.stringify(value) + '\n');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function record(event, fields = {}) {
  append(evidence, {
    event,
    pid: process.pid,
    parentPid: process.ppid,
    startTicks: stat(),
    bootId: readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(),
    cgroup: readFileSync('/proc/self/cgroup', 'utf8').trim(),
    ...fields,
  });
}

// 【補足】solo=true のモードでは子孫プロセスを作らない（フック本体だけで完結するケース）。
const solo =
  signalMode === 'hook-solo' ||
  signalMode === 'hook-deny' ||
  signalMode === 'hook-release' ||
  signalMode === 'hook-suppress' ||
  signalMode === 'hook-fail';

if (mode === 'child') {
  // FG13d: the graceful pass signals every member; this descendant has to
  // survive it so only the unit-wide cgroup.kill can empty the unit.
  // FG13d: 穏当な停止処理（graceful pass）はすべてのメンバーにシグナルを送る。この子孫プロセスはそれを
  // 生き延びる必要があり、ユニットを空にできるのはユニット全体に対する cgroup.kill だけになる。
  if (signalMode === 'hook-ignore-term') process.on('SIGTERM', () => {});
  record('hook.child');
  setInterval(() => {}, 1000);
} else if (mode === 'hook') {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  const value = JSON.parse(input);
  // FG13d: lifecycle events (SessionEnd/SessionDelete) must not answer with a
  // PreToolUse decision, so the fixture only records their completion. Match
  // the two names positively: an absent or renamed event must not take this
  // path and silently exit without a decision.
  // FG13d: ライフサイクルイベント（SessionEnd/SessionDelete）は PreToolUse の判定で応答してはならないので、
  // フィクスチャは完了を記録するだけにする。2 つの名前は肯定的に一致させる。イベント名が無い、あるいは
  // 改名された場合にこの経路に入り、判定なしで黙って終了してはならないからである。
  const lifecycle = ['SessionEnd', 'SessionDelete'].includes(
    value.hook_event_name,
  );
  record('hook.call', { eventName: value.hook_event_name, input: value });
  // FG13f: a MessageDisplay answer. The reply is suppressed, but its input
  // still has to be observable so the cell can prove the Hook ran.
  // FG13f: MessageDisplay への応答。返答は抑制される（suppressOutput）が、フックが実行されたことを
  // テストセルが証明できるよう、入力は観測可能でなければならない。
  if (signalMode === 'hook-suppress') {
    record('hook.suppress', { eventName: value.hook_event_name });
    process.stdout.write(JSON.stringify({ suppressOutput: true }));
    process.exit(0);
  }
  let child;
  if (!solo && !lifecycle) {
    child = spawn(
      process.execPath,
      [
        fileURLToPath(import.meta.url),
        'child',
        evidence,
        holdMsRaw,
        signalMode,
      ],
      { stdio: 'ignore' },
    );
    record('hook.hold', { childPid: child.pid });
  }
  if (signalMode === 'hook-release') {
    // FG13e: the caller releases the Hook only after both clients are cut,
    // so the deny is guaranteed to land while neither is connected. A fixed
    // sleep cannot order the cut against the deny.
    // FG13e: 呼び出し元は両方のクライアントを切断した後でのみフックを解放する。これにより、deny は
    // どちらも接続していない間に必ず届く。固定時間のスリープでは、切断と deny の順序を保証できない。
    // 【補足】解放マーカーは「<evidence>.release」ファイル。テスト側が作成すると 50ms ポーリングで検知する。
    const release = `${evidence}.release`;
    while (!existsSync(release)) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  } else if (Number.isFinite(holdMs) && holdMs >= 0) {
    await new Promise((resolve) => setTimeout(resolve, holdMs));
  } else {
    // An indefinite hold must suspend this branch: setInterval alone keeps
    // the process alive but lets execution fall through to the allow.
    // 無期限の保留では、この分岐の実行を止めなければならない。setInterval だけではプロセスは生き続けるが、
    // 処理は下の allow まで進んでしまう。
    // 【補足】決して解決しない Promise を await することで、以降のコードに進ませない。
    await new Promise(() => setInterval(() => {}, 1000));
  }
  // The runner knows a finished command only when its unit is empty, so the
  // fixture's own descendant has to die before the allow is written.
  // 実行側（runner）がコマンドの終了を知るのはユニットが空になったときだけなので、allow を書く前に
  // フィクスチャ自身の子孫プロセスを終了させておく必要がある。
  if (child) {
    child.kill('SIGKILL');
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  const deny = signalMode === 'hook-deny' || signalMode === 'hook-release';
  // FG13f: a failed evaluation is what failClosed wraps. The process exits
  // without a decision so the receipt is a failure, not a deny.
  // FG13f: 評価の失敗は failClosed が包む対象である。プロセスは判定を出さずに終了するので、受領結果は
  // deny ではなく失敗（failure）になる。
  if (signalMode === 'hook-fail') {
    record('hook.fail', { eventName: value.hook_event_name });
    process.exit(1);
  }
  record(lifecycle ? 'hook.done' : deny ? 'hook.deny' : 'hook.allow', {
    eventName: value.hook_event_name,
  });
  if (lifecycle) process.exit(0);
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: deny ? 'deny' : 'allow',
        permissionDecisionReason: deny ? 'FG13_DENIED' : 'FG13_ALLOWED',
      },
    }),
  );
} else {
  throw new Error(`Unknown fixture mode: ${mode}`);
}
