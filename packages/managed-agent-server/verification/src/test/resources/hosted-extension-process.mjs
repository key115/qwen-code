import { spawn } from 'node:child_process';
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  writeSync,
} from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

// 【補足】このファイルの役割: ホスト型拡張機能（hosted extension）の結合テスト
// （HostedExtensionsIT.java、HostedMcpStreamGapIT.java）で、拡張機能が提供する「フック（hook）」と
// 「MCP サーバー」の実体として Worker から起動されるプロセス。引数は [mode, evidence, revision]:
//   - mode: hook（PreToolUse フック 1 回分）/ mcp（stdio の MCP サーバー）/ child（フックが起こす子プロセス）
//   - evidence: 証拠を追記する JSONL ファイル。pid・親 pid・起動時刻・boot_id・cgroup・cwd を記録し、
//     テスト側が「どのプロセスがどの隔離環境で動き、キャンセル時に確実に終了したか」を検証する
//   - revision: 拡張パッケージのリビジョン（応答文字列や serverInfo に埋め込む）
// ツール入力の value（EXT_CANCEL / EXT_PARK / EXT_DENY / EXT_HOLD / EXT_UNKNOWN）で振る舞いを切り替える。

const [mode, evidence, revision] = process.argv.slice(2);
// The process identity is only meaningful on the Linux lane; reading it
// through a guard keeps the fixture runnable where /proc is absent.
// プロセスの識別情報が意味を持つのは Linux の実行環境だけである。ガード付きで読むことで、/proc が無い
// 環境でもフィクスチャを実行できるようにしている。
// 【補足】stat() は /proc/self/stat の 22 番目の項目（starttime: 起動時刻のティック数）を取り出す。
// 「) 」以降で分割するのは、2 番目の項目（コマンド名）に空白が含まれうるため。pid と組み合わせると
// pid 再利用があってもプロセスを一意に識別できる。
const readOrNull = (file) => {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
};
const stat = () =>
  readOrNull('/proc/self/stat')?.split(') ').at(-1).split(' ')[19] ?? null;
// A held call blocks its own stdin loop on purpose: the stream gates need a
// tool call that is still open while the client disconnects. The release
// marker keeps that wait test-controlled instead of a fixed sleep.
// 保留された呼び出しは、意図的に自分の stdin ループをブロックする。ストリームのゲート（stream gate）の
// テストには、クライアント切断時にまだ未完了のツール呼び出しが必要だからである。解放マーカーにより、
// 固定時間のスリープではなくテスト側で待機を制御できる。
// 【補足】Atomics.wait() は同期的に 50ms 眠る（Java の Thread.sleep に近い）。イベントループごと止まるので、
// この間は次の stdin 行も処理されない＝「呼び出しが開いたまま」の状態を作れる。
function waitForRelease(marker, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  while (Date.now() < deadline) {
    if (existsSync(marker)) {
      return true;
    }
    Atomics.wait(sleeper, 0, 0, 50);
  }
  return false;
}
// 【補足】1 行の JSON を追記し、fsync でディスクに確実に書き込む（プロセスが直後に kill されても証拠が残る）。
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
    bootId: readOrNull('/proc/sys/kernel/random/boot_id')?.trim() ?? null,
    cgroup: readOrNull('/proc/self/cgroup')?.trim() ?? null,
    cwd: process.cwd(),
    revision: Number(revision),
    ...fields,
  });
}

// 【補足】モード別の処理:
//   child: 証拠を記録して永久に生き続ける（キャンセル時にプロセスグループごと回収されるかの検証用）
//   hook: stdin のフック入力を読み、EXT_CANCEL なら子プロセスを起こして自分も終わらない、EXT_PARK なら
//         空の応答、EXT_DENY なら permissionDecision=deny、それ以外は allow を返す
//   mcp: JSON-RPC（1 行 1 メッセージ）で initialize / tools/list / tools/call / ping に応答する MCP サーバー
if (mode === 'child') {
  record('hook.child');
  setInterval(() => {}, 1000);
} else if (mode === 'hook') {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  const value = JSON.parse(input);
  record('hook.call', { input: value });
  if (value.tool_input?.value === 'EXT_CANCEL') {
    const child = spawn(
      process.execPath,
      [fileURLToPath(import.meta.url), 'child', evidence, revision],
      { stdio: 'ignore' },
    );
    record('hook.hold', { childPid: child.pid });
    setInterval(() => {}, 1000);
  } else if (value.tool_input?.value === 'EXT_PARK') {
    process.stdout.write('{}');
  } else {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision:
            value.tool_input?.value === 'EXT_DENY' ? 'deny' : 'allow',
          permissionDecisionReason: 'EXT_DENIED',
        },
      }),
    );
  }
} else if (mode === 'mcp') {
  record('mcp.start');
  const lines = createInterface({ input: process.stdin });
  lines.on('line', (line) => {
    const request = JSON.parse(line);
    record('mcp.request', { method: request.method, requestId: request.id });
    if (request.id === undefined) return;
    let result;
    switch (request.method) {
      case 'initialize':
        result = {
          protocolVersion: request.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'extension-proof', version: revision },
        };
        break;
      case 'tools/list':
        result = {
          tools: [
            {
              name: 'append',
              description: 'Append a durable process acceptance proof.',
              inputSchema: {
                type: 'object',
                properties: { value: { type: 'string' } },
                required: ['value'],
                additionalProperties: false,
              },
            },
          ],
        };
        break;
      // 【補足】append ツール: 値を mcp-proof.jsonl（cwd 相対）に追記し、副作用が起きた証拠を残す。
      // EXT_HOLD は解放マーカーが現れるまで待つ（タイムアウトで exit 24）。EXT_UNKNOWN は副作用の後に
      // 応答せず exit 23 し、「実行されたが結果が不明」な状況を作る。
      case 'tools/call': {
        const value = request.params.arguments.value;
        if (request.params.name !== 'append' || !/^EXT_[A-Z_]+$/.test(value))
          throw new Error('Unexpected MCP tool invocation');
        if (value === 'EXT_HOLD') {
          record('mcp.hold', { requestId: request.id, value });
          if (!waitForRelease('EXT_HOLD.release')) {
            record('mcp.hold.timeout', { requestId: request.id, value });
            process.exit(24);
          }
        }
        append('mcp-proof.jsonl', { requestId: request.id, value });
        record('mcp.effect', { requestId: request.id, value });
        if (value === 'EXT_UNKNOWN') process.exit(23);
        result = {
          content: [{ type: 'text', text: `EXT_MCP_${revision}_${value}` }],
        };
        break;
      }
      case 'ping':
        result = {};
        break;
      default:
        process.stdout.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id: request.id,
            error: { code: -32601, message: 'Method not found' },
          }) + '\n',
        );
        return;
    }
    process.stdout.write(
      JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n',
    );
  });
  lines.on('close', () => process.exit(0));
} else {
  throw new Error(`Unknown fixture mode: ${mode}`);
}
