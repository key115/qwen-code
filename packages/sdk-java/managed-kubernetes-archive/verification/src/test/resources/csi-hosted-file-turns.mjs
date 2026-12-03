/** Controlled inference drives the actual Hosted producer; SQL/Broker/worker stay live. （制御された偽の推論サーバーで本物の Hosted プロデューサーを動かす。SQL・Broker・ワーカーは本物のまま。） */
// 【補足】このファイルの役割:
// Hosted CSI（Workspace CSI 上で動くホスト型セッション）の「ファイル操作ありの 1 ターン」を実行・検証するヘルパー。
// 1. 127.0.0.1 上に OpenAI 互換の偽 LLM サーバー（/v1/chat/completions、SSE ストリーミング）を立てる。
//    1 回目の推論ではツール呼び出し（read_file / write_file / edit）を返し、2 回目で最終回答テキストを返す。
// 2. packages/cli/dist の hosted-csi-text-turn.js（ビルド済み本番コード）の runHostedCsiTextTurn() を呼び、
//    ツール実行・ジャーナル記録（tool.intent / tool.receipt / message.committed など）が正しい順序で起きるか確認する。
// 3. recover が渡された場合は、途中で意図的に例外を投げて「クラッシュ」を再現し、復旧後に同じターンを再開できるか確認する。
// 呼び出し元: csi-sql-worker-acceptance.mjs（input.hostedProducer が true のとき動的 import される）。
// その Node スクリプトは Java の WorkspaceCsiSqlWorkerMySqlIT から起動される。
// 【補足】このディレクトリはビルド/CI 対象外の保管用ソース（managed-kubernetes-archive/README.md 参照）。
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

// 【補足】引数（分割代入で受け取るオブジェクト。Java でいう引数用 DTO に近い）:
//   root: リポジトリのルート（dist の JS を import するため） / output: 一時出力ディレクトリ
//   session: 管理セッション（authority=ジャーナル、sink=会話記録、resources=成果物ストア）
//   promptId / prompt: 今回のターンの ID と入力文 / index: 何ターン目か（0 始まり）
//   mutation: ファイルを変更するツール呼び出し（write_file か edit） / files: Broker・ランタイムの接続情報
//   recover: 指定時はクラッシュ→復旧のシナリオを実行するコールバック
//   recoveryCut: どこでクラッシュさせるか（receipt_complete / missing_receipt / final_output）
// 戻り値: 今回のターンのツール結果（最初の拒否されたツール結果を除く）の messageId と parts。
export async function runHostedFileTurn({
  root,
  output,
  session,
  promptId,
  prompt,
  index,
  mutation,
  files,
  recover,
  recoveryCut = 'receipt_complete',
}) {
  // 【補足】failures: 偽 LLM サーバー内の assert 失敗を溜める（サーバー内で投げても呼び出し側に届かないため、
  // 最後に空であることを確認する）。requests: 受け付けた推論リクエスト数。
  const failures = [];
  let requests = 0;
  // 【補足】偽 LLM が 1 回目の応答で返すツール呼び出しの一覧。
  // 1 ターン目だけ、先頭に不正な write_file（file_path が '.'）を入れ、CSI 側で拒否されることを確かめる。
  const functions = [
    ...(index === 0
      ? [{ name: 'write_file', args: { file_path: '.', content: 'refused' } }]
      : []),
    { name: 'read_file', args: { file_path: 'marker.txt' } },
    mutation,
  ];
  // 【補足】偽の OpenAI 互換推論サーバー。リクエスト内容を検証しつつ、決め打ちの SSE 応答を返す。
  // 検証内容: POST /v1/chat/completions であること、使えるツールが edit/read_file/write_file の 3 つであること、
  // プロンプトが含まれること、1 ターンあたり推論は 2 回まで（余計な「修復」用の再推論がないこと）、
  // 2 ターン目には 1 ターン目の回答が履歴に入っていること、ツール結果の tool_call_id が期待どおりの並びであること。
  const provider = createServer(async (request, response) => {
    try {
      let wire = '';
      for await (const chunk of request) wire += chunk.toString('utf8');
      const body = JSON.parse(wire);
      assert.equal(request.method, 'POST');
      assert.equal(request.url, '/v1/chat/completions');
      assert.deepEqual(body.tools.map((tool) => tool.function.name).sort(), [
        'edit',
        'read_file',
        'write_file',
      ]);
      assert.ok(wire.includes(prompt));
      const round = requests++;
      assert.ok(round < 2, 'No extra inference request may repair this turn');
      if (index === 1)
        assert.ok(
          body.messages.some(
            (message) =>
              message.role === 'assistant' &&
              JSON.stringify(message.content).includes('owned file answer 1 ✓'),
          ),
          'The second turn must include the first committed answer',
        );
      const results = body.messages.filter(
        (message) => message.role === 'tool',
      );
      // 【補足】履歴中のツール結果 ID が「過去の全ラウンド分」順番どおりに並ぶことを確認する。
      // 例: index=1, round=1 なら turn 0 の 3 件（owned-function-0-0〜2）と turn 1 の 2 件（owned-function-1-0〜1）。
      // （turn 0 だけ拒否用の write_file があるので 3 件）
      assert.deepEqual(
        results.map((message) => message.tool_call_id),
        Array.from({ length: index + round }, (_, turn) =>
          Array.from(
            { length: turn === 0 ? 3 : 2 },
            (_, ordinal) => `owned-function-${turn}-${ordinal}`,
          ),
        ).flat(),
      );
      // 【補足】2 回目の推論では、read_file の結果に実際のファイル内容（1 ターン目 'alpha'、2 ターン目 'beta'）が
      // 入っていることを確認する。＝ツールが本当にワークスペースのファイルを読んだ証拠。
      if (round === 1) {
        assert.ok(results.every((message) => message.content.length > 0));
        assert.ok(
          JSON.stringify(results[index === 0 ? 1 : 3]).includes(
            index === 0 ? 'alpha' : 'beta',
          ),
        );
      }
      const base = {
        id: `owned-files-${index}-${round}`,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: 'owned-model',
      };
      // 【補足】SSE で返す chat.completion.chunk を組み立てる。
      // 全ラウンド共通で推論テキスト（reasoning_content）を返し、
      // round 0 ではツール呼び出し（finish_reason: tool_calls）、round 1 では最終回答（finish_reason: stop）を返す。
      // 最後に usage（トークン数）だけのチャンクを付け、"data: [DONE]" でストリームを終える。
      const chunks = [];
      const add = (delta, finish_reason = null) =>
        chunks.push({ ...base, choices: [{ index: 0, delta, finish_reason }] });
      add({
        role: 'assistant',
        reasoning_content: `owned file reasoning ${index + 1}`,
      });
      if (round === 0) {
        add({
          tool_calls: functions.map((call, ordinal) => ({
            index: ordinal,
            id: `owned-function-${index}-${ordinal}`,
            type: 'function',
            function: { name: call.name, arguments: JSON.stringify(call.args) },
          })),
        });
        add({}, 'tool_calls');
      } else {
        add({ content: `owned file answer ${index + 1} ✓` });
        add({}, 'stop');
      }
      chunks.push({
        ...base,
        choices: [],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      });
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(
        chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') +
          'data: [DONE]\n\n',
      );
    } catch (cause) {
      failures.push(String(cause));
      response.writeHead(500);
      response.end('Owned inference contract failed');
    }
  });
  // 【補足】ポート 0 を指定して OS に空きポートを選ばせる。listen 完了まで await する。
  await new Promise((resolve) => provider.listen(0, '127.0.0.1', resolve));
  try {
    // 【補足】CLI 本体が偽 LLM サーバーを使うよう、ユーザー設定（QWEN_HOME/settings.json）、
    // システム設定ファイルのパス、OpenAI 互換の環境変数をすべてこのテスト用に差し替える。
    // これをしないと開発者のマシンの設定や本物の API キーが読まれてしまう。
    const baseUrl = `http://127.0.0.1:${provider.address().port}/v1`;
    await fs.mkdir(process.env.QWEN_HOME, { recursive: true });
    await fs.writeFile(
      path.join(process.env.QWEN_HOME, 'settings.json'),
      JSON.stringify({
        $version: 4,
        security: {
          auth: { selectedType: 'openai', apiKey: 'owned-dummy-key', baseUrl },
        },
        model: { name: 'owned-model', skipNextSpeakerCheck: true },
        telemetry: { enabled: false },
      }),
    );
    for (const name of ['system', 'defaults'])
      await fs.writeFile(path.join(output, `${name}.json`), '{"$version":4}');
    process.env.QWEN_CODE_SYSTEM_SETTINGS_PATH = path.join(
      output,
      'system.json',
    );
    process.env.QWEN_CODE_SYSTEM_DEFAULTS_PATH = path.join(
      output,
      'defaults.json',
    );
    process.env.OPENAI_API_KEY = 'owned-dummy-key';
    process.env.OPENAI_MODEL = 'owned-model';
    process.env.OPENAI_BASE_URL = baseUrl;
    const { runHostedCsiTextTurn } = await import(
      pathToFileURL(
        `${root}/packages/cli/dist/src/serve/hosted-csi-text-turn.js`,
      )
    );
    // 【補足】ターン開始前のジャーナル位置（コミット済みシーケンス番号）。後でこのターンのイベントだけを取り出すのに使う。
    const before = session.authority.committedSequence;
    let resume;
    let recoveredFinalOutput;
    // 【補足】クラッシュ復旧シナリオ。本物のメソッドを退避し、特定の条件で例外を投げる版に差し替える（モンキーパッチ）。
    // recoveryCut ごとの切断位置:
    //   - missing_receipt: 3 番目のツールの実行結果（managed-tool-outcome）を保存する直前で失敗
    //     （＝ツールは実行済みだがレシートが無い状態）
    //   - final_output: 全ツール結果を消費済みにするチェックポイントの直前で失敗
    //     （＝最終回答は会話に書かれたが、結果の消費が未コミットの状態。推論は 2 回とも済んでいる）
    //   - receipt_complete: 3 番目のツール結果メッセージを会話に書く直前で失敗
    // 失敗後は recover() で新しいセッションを作り直し、復旧されたツール結果（resume）を使ってターンを再開する。
    // こうしたクラッシュ箇所で「ツールを二重実行しない」「推論をやり直さない」ことを確かめるのが目的。
    if (recover) {
      const write = session.sink.write.bind(session.sink);
      const publish = session.resources.publish.bind(session.resources);
      const checkpoint = session.authority.commitCheckpoint.bind(
        session.authority,
      );
      if (recoveryCut === 'missing_receipt') {
        session.resources.publish = async (kind, bytes, ...options) => {
          if (
            kind === 'managed-tool-outcome' &&
            JSON.parse(bytes.toString()).history.parts[0].functionResponse
              .id === `owned-function-${index}-2`
          ) {
            interrupted = true;
            throw new Error(
              'Owned missing-receipt cut after original execution settlement',
            );
          }
          return publish(kind, bytes, ...options);
        };
      }
      if (recoveryCut === 'final_output') {
        session.authority.commitCheckpoint = async (
          command,
          request,
          actor,
        ) => {
          const state = request.state;
          if (
            state.continuation.phase === 'results_ready' &&
            state.tools?.items.length &&
            state.tools.items.every((item) => item.consumed)
          ) {
            const tail = await session.sink.project();
            assert.equal(tail.at(-1).type, 'assistant');
            assert.ok(
              tail
                .at(-1)
                .message.parts.some(
                  (part) => part.text === 'owned file answer 1 ✓',
                ),
            );
            interrupted = true;
            throw new Error(
              'Owned complete-output cut before result consumption',
            );
          }
          return checkpoint(command, request, actor);
        };
      }
      // 【補足】interrupted は上のクロージャ（publish / commitCheckpoint の差し替え版）からも参照される。
      // let は宣言前に参照すると TDZ エラーになるが、クロージャが実際に呼ばれるのはこの行の後なので問題ない。
      let interrupted = false;
      session.sink.write = async (record, diagnostics) => {
        if (
          recoveryCut === 'receipt_complete' &&
          record.type === 'tool_result' &&
          record.message.parts[0].functionResponse.id ===
            `owned-function-${index}-2`
        ) {
          interrupted = true;
          throw new Error(
            'Owned receipt-complete cut before the last result message',
          );
        }
        return write(record, diagnostics);
      };
      // 【補足】差し替えた箇所で意図どおり失敗したこと（interrupted が true）を確認し、
      // 失敗以外の想定外のエラーならそのまま投げ直す。finally で本物のメソッドに戻す。
      try {
        await assert.rejects(
          runHostedCsiTextTurn(
            { managed: session, cwd: '/workspace', files },
            promptId,
            prompt,
            new AbortController(),
          ),
          (error) => {
            if (!interrupted) throw error;
            return /recovery|receipt|complete-output/i.test(String(error));
          },
        );
      } finally {
        session.sink.write = write;
        session.resources.publish = publish;
        session.authority.commitCheckpoint = checkpoint;
      }
      assert.equal(interrupted, true);
      assert.equal(requests, recoveryCut === 'final_output' ? 2 : 1);
      const recovered = await recover();
      session = recovered.session;
      resume = recovered.parts;
      recoveredFinalOutput = recovered.finalOutput;
      assert.deepEqual(
        resume.map((part) => part.functionResponse.id),
        functions.map((_, ordinal) => `owned-function-${index}-${ordinal}`),
      );
    }
    // 【補足】ターンの実行（復旧シナリオでは再開）。resume / recoveredFinalOutput が undefined なら通常実行。
    const terminal = await runHostedCsiTextTurn(
      { managed: session, cwd: '/workspace', files },
      promptId,
      prompt,
      new AbortController(),
      resume,
      recoveredFinalOutput,
    );
    assert.deepEqual(failures, []);
    assert.equal(requests, 2);
    assert.equal(terminal.systemPayload.state, 'completed');
    // 【補足】ここからジャーナルのイベント列を検証する:
    // 1. 出力確定した model.attempt が 2 件（ツール呼び出し回と最終回答回）
    // 2. 最終回答の message.committed は 2 件目の model.attempt の直後のシーケンス
    // 3. tool.intent（実行予定）と tool.receipt（実行完了）が 2 件ずつ対応し、intent < receipt < 最終回答 の順
    // 4. receipt が指すツール実行結果（toolOutcomeRef）が正しい呼び出し ID を持つ
    // 拒否された write_file は実行されないので intent/receipt を持たない（そのため 3 件ではなく 2 件）。
    const events = session.authority.eventsInSequenceRange(
      before + 1,
      session.authority.committedSequence,
    );
    const attempts = events.filter(
      (event) =>
        event.kind === 'model.attempt' &&
        event.payload.state === 'output_committed',
    );
    assert.equal(attempts.length, 2);
    const final = events.find(
      (event) =>
        event.kind === 'message.committed' &&
        event.payload.modelAttemptId === attempts[1].payload.attemptId,
    );
    assert.equal(final.sequence, attempts[1].sequence + 1);
    const intents = events.filter((event) => event.kind === 'tool.intent');
    const receipts = events.filter((event) => event.kind === 'tool.receipt');
    assert.equal(intents.length, 2);
    assert.equal(receipts.length, 2);
    for (const [ordinal, intent] of intents.entries()) {
      const id = intent.payload.executionCallId;
      const originalOrdinal = ordinal + (index === 0 ? 1 : 0);
      assert.equal(intent.payload.ordinal, originalOrdinal);
      assert.equal(intent.eventId, `tool-intent:${id}`);
      const receipt = receipts.find(
        (event) => event.payload.executionCallId === id,
      );
      assert.ok(receipt, 'Every original tool intent must have its receipt');
      assert.equal(receipt.eventId, `tool-receipt:${id}`);
      assert.ok(
        intent.sequence < receipt.sequence && receipt.sequence < final.sequence,
      );
      const outcome = JSON.parse(
        (
          await session.resources.read(receipt.payload.toolOutcomeRef)
        ).toString(),
      );
      assert.equal(outcome.executionCallId, id);
      assert.equal(
        outcome.history.parts[0].functionResponse.id,
        `owned-function-${index}-${originalOrdinal}`,
      );
    }
    // 【補足】会話記録（sink の射影）側の検証: 最終回答に思考（thought）と回答テキストがあること、
    // セッションが次のターンを実行可能（runnable）であること、ツール結果がツール呼び出しと同じ順で揃っていること。
    const projected = await session.sink.project();
    const answer = projected.find(
      (entry) => entry.uuid === final.payload.messageId,
    );
    assert.ok(answer.message.parts.some((part) => part.thought === true));
    assert.ok(
      answer.message.parts.some(
        (part) => part.text === `owned file answer ${index + 1} ✓`,
      ),
    );
    const ready = await session.authority.harnessRunAuthorization();
    assert.equal(ready.status, 'runnable');
    const results = projected.filter(
      (entry) =>
        entry.type === 'tool_result' && entry.daemonPromptId === promptId,
    );
    assert.equal(results.length, functions.length);
    assert.deepEqual(
      results.map((entry) => entry.message.parts[0].functionResponse.name),
      functions.map((call) => call.name),
    );
    // 【補足】1 ターン目: 不正な write_file はエラー結果として記録され、その記録は最初の tool.intent より前
    // （＝実行前の入力検証で拒否された）であることを確認する。
    if (index === 0) {
      const refused = results[0];
      assert.deepEqual(refused.message.parts[0].functionResponse, {
        id: 'owned-function-0-0',
        name: 'write_file',
        response: { error: 'CSI file input is invalid.' },
      });
      const refusal = events.find(
        (event) =>
          event.kind === 'message.committed' &&
          event.payload.messageId === refused.uuid,
      );
      assert.ok(refusal.sequence < intents[0].sequence);
    }
    return results.slice(index === 0 ? 1 : 0).map((entry) => ({
      messageId: entry.uuid,
      parts: entry.message.parts,
    }));
  } finally {
    // 【補足】偽 LLM サーバーを停止。keep-alive 接続が残ると close が終わらないため全接続も強制的に閉じる。
    await new Promise((resolve) => {
      provider.close(resolve);
      provider.closeAllConnections();
    });
  }
}
