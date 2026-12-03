// 【補足】このファイルの役割:
// 管理セッション（managed session）上で「テキストだけの会話ターン」を本番実装で実行し、そのときジャーナルに
// コミットされるバイト列や会話記録をフィクスチャとして集めるヘルパー。
// 呼び出し元: csi-native-activation-generator.mjs（input.conversation が true のとき動的 import）。
// さらにその生成スクリプトは Java の WorkspaceCsiNativeActivationGateTest から起動され、生成物は
// CsiNativeTextProofTest などで「Java 側が Node の出力を正しく扱えるか」の検証に使われる。
// LLM は本物ではなく、このファイル内の偽 OpenAI 互換サーバー（SSE 応答）で置き換える。
import http from 'node:http';
import { randomUUID, createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { URL, pathToFileURL } from 'node:url';
import { Buffer } from 'node:buffer';
import process from 'node:process';
/** Native text fixtures retain disclosed ChatRecord composition. （ネイティブなテキスト会話フィクスチャは、公開された ChatRecord の構成をそのまま保持する。） */
// 【補足】引数: stores=HTTP セッションストア（ジャーナル・リソース）、input=Java 側から渡された設定 JSON、
// contract=Hosted ハーネス契約（bootId をワーカー ID に使う）、evidence=出力ディレクトリの file URL、root=リポジトリルート。
// 戻り値: 各ターンの観測結果（結果・拒否理由・チェックポイント・会話記録の射影）の配列。
export async function generateNativeTextTurns(
  stores,
  input,
  contract,
  evidence,
  root,
) {
  // 【補足】packages/core/dist/src/managed-runtime/ 配下のビルド済みモジュールの URL を作る小さなヘルパー。
  const core = (name) =>
    pathToFileURL(`${root}/packages/core/dist/src/managed-runtime/${name}.js`)
      .href;
  const { openManagedSession } = await import(core('managed-session-assembly'));
  const { enableManagedSessionDiagnostics } = await import(
    core('managed-session-diagnostics')
  );
  const { createManagedHarnessHandle } = await import(
    core('managed-harness-factory')
  );
  const { ManagedHookActivationController } = await import(
    core('managed-hook-activation')
  );
  const { runHostedHarnessTextTurn } = await import(
    pathToFileURL(`${root}/packages/cli/dist/src/serve/hosted-harness-model.js`)
      .href
  );
  const { runHostedCsiTextTurn } = input.extractedProducer
    ? await import(
        pathToFileURL(
          `${root}/packages/cli/dist/src/serve/hosted-csi-text-turn.js`,
        ).href
      )
    : {};
  // 【補足】ターン番号ごとのプロンプト。5 ターン目だけ 65300 文字の長文で、大きな入力の扱いを確認する。
  // 偽 LLM はこの文字列で「何ターン目のリクエストか」を判定する。
  const promptFor = (turn) =>
    turn === 5 ? 'A'.repeat(65300) : `owned prompt ${turn} 汉字\nline`;
  // 【補足】偽 LLM サーバー。ターンごとの応答:
  //   - 全ターン: 推論テキスト（reasoning_content）を返す
  //   - 3 ターン目: ツール呼び出し（read_file）を返す → ツールなしターンなので拒否されることを確認する用
  //   - それ以外: 回答テキストを返して終了（stop）
  //   - 4 ターン目: usage に小数のトークン数を返し、非整数値の扱いを確認する
  // リクエストに tools が宣言されていたら異常（ツールなしの診断ターンのはず）として失敗させる。
  // 受け取ったリクエストと返した SSE は requests に残し、最後に provider-requests.json に書き出す。
  const requests = [];
  const provider = http.createServer(async (req, res) => {
    try {
      let wire = '';
      for await (const chunk of req) wire += chunk.toString('utf8');
      const body = JSON.parse(wire);
      const content = body.messages.findLast(
        (message) => message.role === 'user',
      )?.content;
      const texts =
        typeof content === 'string'
          ? [content]
          : content
              .filter((part) => part.type === 'text')
              .map((part) => part.text);
      const matches = [1, 2, 3, 4, 5].filter((turn) =>
        texts.includes(promptFor(turn)),
      );
      if (
        req.method !== 'POST' ||
        req.url !== '/v1/chat/completions' ||
        matches.length !== 1
      ) {
        res.writeHead(400);
        res.end('Unknown owned provider request');
        return;
      }
      const turn = matches[0];
      const base = {
        id: `owned-response-${turn}`,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: 'owned-model',
      };
      const chunks = [];
      const add = (delta, finish_reason = null) =>
        chunks.push({ ...base, choices: [{ index: 0, delta, finish_reason }] });
      add({
        role: 'assistant',
        reasoning_content: `owned reasoning ${turn} 汉字\n`,
      });
      if (turn === 3) {
        add({
          tool_calls: [
            {
              index: 0,
              id: 'owned-tool-call',
              type: 'function',
              function: {
                name: 'read_file',
                arguments: '{"file_path":"must-not-read"}',
              },
            },
          ],
        });
        add({}, 'tool_calls');
      } else {
        add({ content: `owned answer ${turn} ✓` });
        add({}, 'stop');
      }
      const usage =
        turn === 4
          ? {
              prompt_tokens: 15.5,
              completion_tokens: 11.25,
              total_tokens: 26.75,
              prompt_tokens_details: { cached_tokens: 1.25 },
              completion_tokens_details: { reasoning_tokens: 3.5 },
            }
          : {
              prompt_tokens: 11 + turn,
              completion_tokens: 7 + turn,
              total_tokens: 18 + 2 * turn,
              completion_tokens_details: { reasoning_tokens: 3 },
            };
      chunks.push({ ...base, choices: [], usage });
      const sse =
        chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') +
        'data: [DONE]\n\n';
      const observed = { turn, wire, chunks, sse };
      requests.push(observed);
      if (body.tools?.length)
        throw new Error('No-tool diagnostic declared tools');
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(sse);
    } catch (error) {
      if (!res.headersSent) res.writeHead(500);
      res.end(String(error));
    }
  });
  // 【補足】偽 LLM を起動し、CLI 側のモデル設定（環境変数と QWEN_HOME/settings.json）をそこへ向ける。
  // QWEN_HOME は Java 側（WorkspaceCsiNativeActivationGateTest）がテスト用の一時ディレクトリを指定している。
  await new Promise((resolve) => provider.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${provider.address().port}/v1`;
  process.env.OPENAI_BASE_URL = baseUrl;
  await mkdir(process.env.QWEN_HOME, { recursive: true });
  await writeFile(
    `${process.env.QWEN_HOME}/settings.json`,
    JSON.stringify({
      security: {
        auth: { selectedType: 'openai', apiKey: 'owned-dummy-key', baseUrl },
      },
      model: { name: 'owned-model', skipNextSpeakerCheck: true },
      telemetry: { enabled: false },
    }),
  );
  let managed;
  const observations = [];
  // 【補足】会話記録（ChatRecord）1 件を作るヘルパー。parentUuid で前の記録とつながる（ツリー状の会話履歴）。
  const record = (type, parentUuid, fields) => ({
    uuid: randomUUID(),
    parentUuid,
    sessionId: input.sessionKey.sessionId,
    timestamp: new Date().toISOString(),
    type,
    cwd: input.cwd,
    version: 'hosted-harness/1',
    ...fields,
  });
  try {
    const definitionRef = await stores.resourceStore.publish(
      'managed-definition',
      Buffer.from(
        JSON.stringify({
          engine: 'managed',
          sessionId: input.sessionKey.sessionId,
          toolProfile: input.toolProfile,
        }),
      ),
    );
    const rootSnapshotRef = await stores.resourceStore.publish(
      'managed-root',
      Buffer.from(JSON.stringify({ cwd: input.cwd })),
    );
    // 【補足】管理セッションを新規作成して開く（requireNew: true なので既存セッションの再利用はしない）。
    managed = await openManagedSession({
      runtimeBaseDir: process.env.QWEN_RUNTIME_DIR,
      transcriptPath: '',
      sessionId: input.sessionKey.sessionId,
      sessionKey: input.sessionKey,
      cwd: input.cwd,
      version: 'hosted-harness/1',
      workerId: contract.bootId,
      activationLeaseDurationMs: 300000,
      journalStore: stores.journalStore,
      resourceStore: stores.resourceStore,
      requireNew: true,
      create: { definitionRef, rootSnapshotRef, createdBy: 'hosted-harness' },
    });
    // 【補足】input のフラグに応じて診断機能を有効化し、診断リソースを含むフィクスチャも作れるようにする。
    if (input.diagnostics) await enableManagedSessionDiagnostics(managed);
    if (input.activityDiagnostics) {
      const { enableManagedExecutionDiagnostics } = await import(
        core('managed-execution-diagnostics')
      );
      await enableManagedExecutionDiagnostics(managed);
    }
    // 【補足】旧形式の終端レコードを再現するモード。turn_result レコードに daemonPromptId を足して書き込む
    // （sink.write を差し替えるモンキーパッチ）。Java 側が旧形式も受理できるかの検証用。
    if (input.legacyTerminalShape) {
      const write = managed.sink.write.bind(managed.sink);
      managed.sink.write = (entry, diagnostics) =>
        write(
          entry.subtype === 'turn_result'
            ? { ...entry, daemonPromptId: entry.systemPayload.promptId }
            : entry,
          diagnostics,
        );
    }
    // 【補足】ターンのループ。各ターンで:
    // 1. 入力本文と受付情報をリソースとして保存し、submitInput でジャーナルに入力をコミット
    // 2-a. extractedProducer モード: 本番の runHostedCsiTextTurn() に 1 ターン丸ごと任せる（2 ターンのみ）
    // 2-b. 通常モード: フックのアクティベーション制御 → ハーネス実行の中で、user 記録 → LLM 呼び出し →
    //      assistant 記録 → system(turn_result) 記録 を手順どおり書く（5 ターン）
    const turnCount = input.extractedProducer ? 2 : 5;
    for (let turn = 1; turn <= turnCount; turn++) {
      const promptId = randomUUID(),
        text = promptFor(turn);
      const bytes = Buffer.from(JSON.stringify([{ type: 'text', text }]));
      const digest = createHash('sha256').update(bytes).digest('hex');
      const contentRef = await managed.resources.publish(
        'managed-input',
        bytes,
      );
      const admissionRef = await managed.resources.publish(
        'managed-admission',
        Buffer.from(JSON.stringify({ promptId, digest: `sha256:${digest}` })),
      );
      await managed.authority.submitInput(
        {
          operation: 'submitInput',
          commandId: promptId,
          sessionKey: input.sessionKey,
          contentDigest: digest,
        },
        {
          inputId: promptId,
          turnId: promptId,
          source: 'hosted-harness',
          contentRef,
          admissionRef,
          deadline: null,
          wakeReason: 'input',
        },
      );
      if (input.extractedProducer) {
        const terminal = await runHostedCsiTextTurn(
          { managed, cwd: input.cwd },
          promptId,
          text,
          new globalThis.AbortController(),
        );
        observations.push({
          turn,
          promptId,
          terminal,
          projected: await managed.sink.project(),
        });
        continue;
      }
      const harness = createManagedHarnessHandle(managed);
      let result, refusal;
      await new ManagedHookActivationController(managed).runTurn(
        promptId,
        async (modelScope) =>
          harness.run(async () => {
            const history = await managed.sink.project();
            const user = record('user', history.at(-1)?.uuid ?? null, {
              daemonPromptId: promptId,
              message: { role: 'user', parts: [{ text }] },
            });
            await managed.sink.write(user);
            try {
              result = await runHostedHarnessTextTurn({
                sessionId: input.sessionKey.sessionId,
                cwd: input.cwd,
                history,
                prompt: text,
                promptId,
                signal: globalThis.AbortSignal.timeout(15000),
                modelScope,
              });
              await managed.sink.write(
                record('assistant', user.uuid, {
                  daemonPromptId: promptId,
                  model: result.model,
                  message: { role: 'model', parts: result.parts },
                }),
              );
            } catch (error) {
              // 【補足】LLM 呼び出しの失敗（3 ターン目のツール呼び出し拒否など）は refusal として記録し、
              // ターン結果を error で書く。ここで例外を握りつぶすのは、失敗ターンの記録形式も採取したいため。
              refusal = error.message;
            }
            await managed.sink.write(
              record('system', null, {
                subtype: 'turn_result',
                systemPayload: {
                  promptId,
                  state: refusal ? 'error' : 'completed',
                  stopReason: refusal ? 'error' : 'end_turn',
                  endedAt: Date.now(),
                },
              }),
            );
          }),
      );
      // 【補足】3 ターン目は「ツール呼び出しを拒否した」エラーであること、それ以外は成功していることを確認する。
      if (
        turn === 3
          ? refusal !== 'Hosted Harness no-tool turn refused a tool call.'
          : refusal || !result
      ) {
        throw new Error(`Unexpected original turn ${turn}: ${refusal}`);
      }
      observations.push({
        turn,
        promptId,
        result,
        refusal,
        checkpoint: managed.authority.latestCheckpoint,
        projected: await managed.sink.project(),
      });
    }
    if (requests.length !== turnCount)
      throw new Error('Owned provider request count differs');
    return observations;
  } finally {
    // 【補足】セッションを閉じた後、成否に関わらず偽 LLM を停止し、受信リクエストを証跡として書き出す。
    try {
      if (managed) await managed.close();
    } finally {
      provider.closeAllConnections();
      await new Promise((resolve) => provider.close(resolve));
      await writeFile(
        new URL('provider-requests.json', evidence),
        JSON.stringify(requests, null, 2) + '\n',
      );
    }
  }
}
