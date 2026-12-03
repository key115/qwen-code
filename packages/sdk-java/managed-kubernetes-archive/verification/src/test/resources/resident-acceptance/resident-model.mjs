// 【補足】このファイルの役割:
// Resident 受け入れ試験用の偽 LLM サーバー（OpenAI 互換 /v1/chat/completions、SSE 応答）を作る。
// hosted-and-model.mjs から createResidentModel() が呼ばれ、127.0.0.1:4191 で待ち受ける。
// ユーザー入力に含まれるマーカー（K2_RESIDENT_ACK_FIRST / SECOND）で 1 回目・2 回目のセッションを見分け、
// 決め打ちのツール呼び出しを 1 つずつ返す:
//   1 回目: write_file（before:<run> を書く）→ edit（first:<run> に置換）→ read_file → 完了メッセージ
//   2 回目: read_file（1 回目の内容が残っているか確認）→ edit（second:<run> に置換）→ read_file → 完了メッセージ
// ＝「常駐ワークスペースのファイルがセッションをまたいで保持されること」を確かめるシナリオ。
// 最後に resident-tool-evidence.mjs でツール呼び出しと結果のペアを証跡として保存する。
import { Buffer } from 'node:buffer';
import process from 'node:process';
import { saveResidentToolEvidence } from './resident-tool-evidence.mjs';
import http from 'node:http';
export const MODEL_PORT = 4191;
export const MODEL_BASE_URL = 'http://127.0.0.1:' + MODEL_PORT + '/v1';
// 【補足】引数: run=実行 ID（マーカーと証跡に埋め込む）、evidenceDirectory=証跡の保存先。
// 戻り値: まだ listen していない http.Server（起動は呼び出し側が行う）。
export function createResidentModel(run, evidenceDirectory) {
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(run))
    throw new Error('Invalid model run ID');
  let requests = 0;
  const model = http.createServer(async (req, res) => {
    try {
      if (
        req.method !== 'POST' ||
        req.url !== '/v1/chat/completions' ||
        ++requests > 24
      )
        throw new Error('Unexpected model route/count');
      // 【補足】リクエスト検証: ルート・回数上限（24 回）、本文サイズ上限（2 MiB）、モデル名とストリーミング指定、
      // 宣言ツールが edit / read_file / write_file の 3 つちょうどであること。
      let size = 0;
      const chunks = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 2097152) throw new Error('Model request too large');
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (body.model !== 'resident-ack-local' || body.stream !== true)
        throw new Error('Unexpected model parameters');
      const names = body.tools?.map((tool) => tool.function?.name).sort();
      if (
        JSON.stringify(names) !==
        JSON.stringify(['edit', 'read_file', 'write_file'])
      )
        throw new Error('Unexpected tool profile');
      // 【補足】会話履歴を走査し、最後に現れたマーカー付きユーザー入力でどちらのセッションかを決め、
      // それ以降のツール結果（role: tool）の数を数える。step はツール結果の数＝次に返すべき手順の番号。
      let which = '';
      let results = [];
      for (const message of body.messages ?? []) {
        const content = JSON.stringify(message.content);
        if (message.role === 'user' && content.includes('K2_RESIDENT_ACK_')) {
          if (content.includes('K2_RESIDENT_ACK_FIRST:' + run)) which = 'first';
          else if (content.includes('K2_RESIDENT_ACK_SECOND:' + run))
            which = 'second';
          else throw new Error('Unknown run marker');
          results = [];
        } else if (message.role === 'tool') results.push(message);
      }
      const step = results.length;
      if (!which || step > 3) throw new Error('Unexpected model progression');
      // 【補足】進行の整合性チェック: 2 回目の最初の read_file に 1 回目の内容（first:<run>）が見えること、
      // 最後の read_file に今回の編集結果が見えること。見えなければ「ファイルが保持・更新されていない」として失敗。
      const first = 'first:' + run;
      const second = 'second:' + run;
      if (
        which === 'second' &&
        step >= 1 &&
        !JSON.stringify(results[0]).includes(first)
      )
        throw new Error('Retained file not observed');
      if (
        step === 3 &&
        !JSON.stringify(results[2]).includes(which === 'first' ? first : second)
      )
        throw new Error('Real final read not observed');
      // 【補足】step 0〜2 はツール呼び出しを返し、step 3 で証跡を保存して完了メッセージを返す。
      const tool = step < 3;
      let delta;
      if (tool) {
        const name = (
          which === 'first'
            ? ['write_file', 'edit', 'read_file']
            : ['read_file', 'edit', 'read_file']
        )[step];
        const args =
          name === 'write_file'
            ? { file_path: 'proof.txt', content: 'before:' + run }
            : name === 'edit'
              ? {
                  file_path: 'proof.txt',
                  old_string: which === 'first' ? 'before:' + run : first,
                  new_string: which === 'first' ? first : second,
                }
              : { file_path: 'proof.txt' };
        delta = {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: `ack-${which}-${step}`,
              type: 'function',
              function: { name, arguments: JSON.stringify(args) },
            },
          ],
        };
      } else {
        saveResidentToolEvidence(evidenceDirectory, run, which, body.messages);
        delta = {
          role: 'assistant',
          content: `K2_RESIDENT_ACK_DONE:${which}:${run}`,
        };
      }
      const chunk = (delta, finish_reason) =>
        JSON.stringify({
          id: `ack-${which}-${step}`,
          object: 'chat.completion.chunk',
          created: 0,
          model: 'resident-ack-local',
          choices: [{ index: 0, delta, finish_reason }],
        });
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-store',
      });
      res.end(
        `data: ${chunk(delta, null)}\n\ndata: ${chunk({}, tool ? 'tool_calls' : 'stop')}\n\ndata: [DONE]\n\n`,
      );
    } catch {
      // No request payloads, tool results, tokens or file contents enter logs.
      // リクエスト本文・ツール結果・トークン・ファイル内容はログに出さない。
      // 【補足】失敗時は 422 を返し、プロセスの終了コードを 1 にして試験全体を失敗扱いにする。
      res.writeHead(422, { 'content-type': 'application/json' });
      res.end('{"error":"resident model contract rejected"}');
      process.exitCode = 1;
    }
  });
  // 【補足】タイムアウトとヘッダー数の上限。想定外に遅い・大きいリクエストで試験が止まらないようにする。
  model.requestTimeout = 15000;
  model.headersTimeout = 10000;
  model.maxHeadersCount = 32;
  return model;
}
