import { closeSync, existsSync, fsyncSync, openSync, writeSync } from 'node:fs';
import { createInterface } from 'node:readline';

// 【補足】このファイルの役割: ホスト型 MCP の障害系結合テスト（HostedMcpReplyLossIT、
// HostedMcpRestartFaultGatesIT、HostedMcpStoreFaultGatesIT、HostedMcpResultDeliveryIT など）で、
// 拡張機能の MCP サーバーとして Worker から stdio で起動されるプロセス。引数は [mode(=mcp), evidence, revision]。
// JSON-RPC 2.0 を 1 行 1 メッセージで読み書きし、tools / resources / prompts の各メソッドに応答する。
// 副作用（mcp.effect）や受信（mcp.request）を evidence の JSONL に記録し、テスト側が
// 「何回実行されたか（二重実行が無いか）」「応答が失われても結果が正しく届くか」を検証する。
// 特別なリソース URI で障害を再現する:
//   ext://big（61KiB の大きな応答）/ ext://late（壊れた応答の後に正しい応答を同じ id で再送）/
//   ext://notify（読み取り中に tools/list_changed 通知を送る）/ ext://hold（解放マーカーまで保留）

const [mode, evidence, revision] = process.argv.slice(2);

// 【補足】1 行の JSON を追記して fsync する（プロセスが kill されても記録を失わないため）。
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
    revision: Number(revision),
    ...fields,
  });
}

// 【補足】JSON-RPC の成功応答を stdout に 1 行で書く。
function respond(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}

// Only a promise that never settles suspends the branch. A bare keep-alive
// timer would let the handler fall through and answer the held request.
// 分岐の実行を止められるのは、解決しない（ここではマーカーが現れるまで解決しない）Promise だけである。
// keep-alive 用のタイマーだけでは、ハンドラーの処理が先へ進み、保留中の要求に応答してしまう。
async function waitForRelease(file) {
  for (;;) {
    if (existsSync(file)) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

if (mode !== 'mcp') throw new Error(`Unknown fixture mode: ${mode}`);

record('mcp.start');
const lines = createInterface({ input: process.stdin });
// 【補足】stdin の各行を JSON-RPC 要求として処理する。id の無いもの（通知）には応答しない。
// ハンドラーは async なので、ext://hold の待機中でも別の行（別の要求）は並行して処理される。
lines.on('line', async (line) => {
  const request = JSON.parse(line);
  record('mcp.request', { method: request.method, requestId: request.id });
  if (request.id === undefined) return;
  let result;
  switch (request.method) {
    case 'initialize':
      result = {
        protocolVersion: request.params.protocolVersion,
        capabilities: { tools: {}, resources: {}, prompts: {} },
        serverInfo: { name: 'release-proof', version: revision },
      };
      break;
    case 'tools/list':
      result = {
        tools: [
          {
            name: 'append',
            description: 'Append a durable release proof.',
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
    case 'resources/list':
      result = {
        resources: [
          { uri: 'ext://proof', name: 'proof' },
          { uri: 'ext://hold', name: 'hold' },
          { uri: 'ext://big', name: 'big' },
          { uri: 'ext://notify', name: 'notify' },
          { uri: 'ext://late', name: 'late' },
        ],
      };
      break;
    case 'resources/read': {
      const uri = request.params.uri;
      if (uri === 'ext://big') {
        record('mcp.effect', { kind: 'resource_read', value: uri });
        result = {
          contents: [
            {
              uri,
              mimeType: 'text/plain',
              text: 'x'.repeat(61 * 1024),
            },
          ],
        };
        break;
      }
      if (uri === 'ext://late') {
        // The first answer is deliberately unparseable: the Runtime records
        // outcome_unknown while the request stays in its pending map. The
        // second answer, same id, then settles the original exactly once.
        // 最初の応答は意図的に解析できない形にする。Runtime は outcome_unknown（結果不明）を記録するが、
        // 要求は保留中マップに残る。その後、同じ id の 2 回目の応答が元の要求をちょうど 1 回だけ確定させる。
        record('mcp.effect', { kind: 'resource_read', value: uri });
        respond(request.id, { contents: 'not-an-array' });
        await new Promise((resolve) => setTimeout(resolve, 1500));
        respond(request.id, {
          contents: [
            { uri, mimeType: 'text/plain', text: `EXT_RESOURCE_${revision}` },
          ],
        });
        return;
      }
      if (uri === 'ext://notify') {
        // The catalog change is announced while the read is still open: the
        // delivery gate needs the notification and the in-flight call in the
        // same connection window.
        // カタログ変更の通知は、読み取りがまだ開いている間に送る。配送ゲートの検証には、通知と処理中の
        // 呼び出しが同じ接続ウィンドウ内にある必要があるため。
        record('mcp.effect', { kind: 'resource_read', value: uri });
        process.stdout.write(
          JSON.stringify({
            jsonrpc: '2.0',
            method: 'notifications/tools/list_changed',
          }) + '\n',
        );
        result = {
          contents: [
            {
              uri,
              mimeType: 'text/plain',
              text: `EXT_RESOURCE_${revision}`,
            },
          ],
        };
        break;
      }
      if (uri === 'ext://hold') {
        record('mcp.hold', { value: uri });
        await waitForRelease(`${evidence}.release`);
        record('mcp.effect', { kind: 'resource_read', value: uri });
        result = {
          contents: [{ uri, mimeType: 'text/plain', text: 'EXT_HELD' }],
        };
        break;
      }
      record('mcp.effect', { kind: 'resource_read', value: uri });
      result = {
        contents: [
          {
            uri,
            mimeType: 'text/plain',
            text: `EXT_RESOURCE_${revision}`,
          },
        ],
      };
      break;
    }
    case 'prompts/list':
      result = {
        prompts: [{ name: 'proof', description: 'Release proof prompt.' }],
      };
      break;
    case 'prompts/get':
      record('mcp.effect', { kind: 'prompt_get', value: request.params.name });
      result = {
        description: 'Release proof prompt.',
        messages: [
          {
            role: 'user',
            content: { type: 'text', text: `EXT_PROMPT_${revision}` },
          },
        ],
      };
      break;
    case 'tools/call': {
      const value = request.params.arguments.value;
      append('mcp-proof.jsonl', { requestId: request.id, value });
      record('mcp.effect', { kind: 'tool_call', value });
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
  respond(request.id, result);
});
// 【補足】stdin が閉じられた（Worker が MCP サーバーを停止した）ら終了を記録して正常終了する。
lines.on('close', () => {
  record('mcp.exit');
  process.exit(0);
});
