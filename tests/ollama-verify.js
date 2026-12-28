const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {
  OllamaClient,
  convertSchema,
  convertToolDeclarations,
  convertContentsToMessages,
  normalizeOllamaResponse
} = require('../src/ollamaClient');
const { GeminiClient } = require('../src/geminiClient');
const { TOOL_DECLARATIONS } = require('../src/agentSchemas');
const {
  getAIProvider,
  getClient,
  startAgentTask,
  confirmAgentContext,
  confirmAgentActionPlan
} = require('../src/agent');
const { getTask } = require('../src/agentMemory');
const { getAgentTasks, saveAgentTasks } = require('../src/storage');
const { SANDBOX_ROOT } = require('../src/sandboxGuard');

function mockResponse({ ok = true, status = 200, json, text = '' }) {
  return {
    ok,
    status,
    json: async () => {
      if (json instanceof Error) throw json;
      return json;
    },
    text: async () => text
  };
}

async function testConfiguration() {
  const missingUrl = new OllamaClient({ baseUrl: '', model: 'qwen3:8b' });
  assert.throws(() => missingUrl.assertConfigured(), /OLLAMA_URL/);

  const badUrl = new OllamaClient({ baseUrl: 'not-a-url', model: 'qwen3:8b' });
  assert.throws(() => badUrl.assertConfigured(), /Invalid OLLAMA_URL/);

  const badProto = new OllamaClient({ baseUrl: 'ftp://localhost:11434', model: 'qwen3:8b' });
  assert.throws(() => badProto.assertConfigured(), /Unsupported OLLAMA_URL protocol/);

  const missingModel = new OllamaClient({ baseUrl: 'http://localhost:11434', model: '' });
  assert.throws(() => missingModel.assertConfigured(), /OLLAMA_MODEL/);

  const valid = new OllamaClient({ baseUrl: 'http://localhost:11434///', model: 'qwen3:8b', fetch: async () => ({}) });
  assert.strictEqual(valid.baseUrl, 'http://localhost:11434');
  assert.strictEqual(valid.model, 'qwen3:8b');
  valid.assertConfigured();
}

function testToolDeclarationConversion() {
  const converted = convertToolDeclarations(TOOL_DECLARATIONS);
  assert.strictEqual(converted.length, TOOL_DECLARATIONS.length);
  for (let i = 0; i < converted.length; i += 1) {
    const item = converted[i];
    assert.strictEqual(item.type, 'function');
    assert.strictEqual(item.function.name, TOOL_DECLARATIONS[i].name);
    assert.strictEqual(typeof item.function.description, 'string');
    assert.strictEqual(item.function.parameters.type, 'object');
  }

  // Verify nested arrays and objects are recursively lowercased
  const spreadsheet = converted.find((item) => item.function.name === 'create_spreadsheet');
  assert.ok(spreadsheet);
  const sheetsSchema = spreadsheet.function.parameters.properties.sheets;
  assert.strictEqual(sheetsSchema.type, 'array');
  assert.strictEqual(sheetsSchema.items.type, 'object');
  assert.strictEqual(sheetsSchema.items.properties.columns.type, 'array');
  assert.strictEqual(sheetsSchema.items.properties.columns.items.properties.width.type, 'integer');
  assert.deepStrictEqual(spreadsheet.function.parameters.required, ['path', 'sheets']);

  // Verify schema helper handles nullable and enums
  const custom = convertSchema({ type: 'STRING', enum: ['a', 'b'], nullable: true, description: 'choice' });
  assert.deepStrictEqual(custom, { type: ['string', 'null'], enum: ['a', 'b'], description: 'choice' });

  // Verify invalid declaration fails loudly
  assert.throws(() => convertToolDeclarations([{ description: 'no name' }]), /non-empty name/);
}

function testMessageHistoryConversion() {
  const contents = [
    { role: 'system', parts: [{ text: 'System instruction' }] },
    { role: 'user', parts: [{ text: 'Inspect files' }] },
    {
      role: 'model',
      parts: [
        { thought: true, text: 'Internal thought should be ignored' },
        { text: 'Checking now.' },
        { functionCall: { name: 'list_files', args: { path: 'demo' } } },
        { functionCall: { name: 'get_file_metadata', args: { path: 'demo/a.txt' } } }
      ]
    },
    {
      role: 'user',
      parts: [
        { functionResponse: { name: 'list_files', response: { success: true, data: { count: 1 } } } },
        { functionResponse: { name: 'get_file_metadata', response: { success: true, data: { size: 42 } } } },
        { text: 'Follow-up note' }
      ]
    },
    {
      role: 'model',
      parts: [{ text: 'Done.' }]
    }
  ];

  const messages = convertContentsToMessages(contents);
  assert.deepStrictEqual(messages, [
    { role: 'system', content: 'System instruction' },
    { role: 'user', content: 'Inspect files' },
    {
      role: 'assistant',
      content: 'Checking now.',
      tool_calls: [
        { function: { name: 'list_files', arguments: { path: 'demo' } } },
        { function: { name: 'get_file_metadata', arguments: { path: 'demo/a.txt' } } }
      ]
    },
    {
      role: 'tool',
      tool_name: 'list_files',
      content: JSON.stringify({ success: true, data: { count: 1 } })
    },
    {
      role: 'tool',
      tool_name: 'get_file_metadata',
      content: JSON.stringify({ success: true, data: { size: 42 } })
    },
    { role: 'user', content: 'Follow-up note' },
    { role: 'assistant', content: 'Done.' }
  ]);
}

function testResponseNormalization() {
  // Final response ignores separate thinking field
  const finalResp = normalizeOllamaResponse({
    message: {
      role: 'assistant',
      content: 'All files inspected.',
      thinking: 'Hidden chain of thought'
    }
  });
  assert.strictEqual(finalResp.text, 'All files inspected.');
  assert.deepStrictEqual(finalResp.functionCalls, []);
  assert.deepStrictEqual(finalResp.content, { role: 'model', parts: [{ text: 'All files inspected.' }] });

  // Multiple tool calls with mixed object and stringified JSON arguments
  const multiTool = normalizeOllamaResponse({
    message: {
      role: 'assistant',
      content: '',
      tool_calls: [
        { function: { name: 'list_files', arguments: { path: 'a', recursive: true } } },
        { function: { name: 'read_text_file', arguments: '{"path":"a/note.txt"}' } }
      ]
    }
  });
  assert.strictEqual(multiTool.text, '');
  assert.deepStrictEqual(multiTool.functionCalls, [
    { name: 'list_files', args: { path: 'a', recursive: true } },
    { name: 'read_text_file', args: { path: 'a/note.txt' } }
  ]);
  assert.deepStrictEqual(multiTool.content, {
    role: 'model',
    parts: [
      { functionCall: { name: 'list_files', args: { path: 'a', recursive: true } } },
      { functionCall: { name: 'read_text_file', args: { path: 'a/note.txt' } } }
    ]
  });

  // Error cases
  assert.throws(() => normalizeOllamaResponse({ error: 'model not found' }), /model not found/);
  assert.throws(() => normalizeOllamaResponse({}), /empty or invalid/);
  assert.throws(() => normalizeOllamaResponse({ message: { tool_calls: [{ function: { arguments: {} } }] } }), /valid function name/);
  assert.throws(() => normalizeOllamaResponse({ message: { tool_calls: [{ function: { name: 'list_files', arguments: '{bad' } }] } }), /invalid JSON/);
  assert.throws(() => normalizeOllamaResponse({ message: { tool_calls: [{ function: { name: 'list_files', arguments: '[1,2]' } }] } }), /JSON object/);
}

async function testGenerateHttpRetriesAndTimeout() {
  // Retries once on 500 and succeeds
  const calls = [];
  const client = new OllamaClient({
    baseUrl: 'http://localhost:11434/',
    model: 'qwen3:8b',
    retries: 1,
    timeoutMs: 5000,
    fetch: async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      if (calls.length === 1) return mockResponse({ ok: false, status: 500, text: 'temporary error' });
      return mockResponse({ json: { message: { role: 'assistant', content: 'Recovered.' } } });
    }
  });
  const res = await client.generate([{ role: 'user', parts: [{ text: 'Hello' }] }], TOOL_DECLARATIONS);
  assert.strictEqual(calls.length, 2);
  assert.strictEqual(calls[0].url, 'http://localhost:11434/api/chat');
  assert.strictEqual(calls[0].body.stream, false);
  assert.strictEqual(calls[0].body.model, 'qwen3:8b');
  assert.strictEqual(calls[0].body.tools.length, TOOL_DECLARATIONS.length);
  assert.strictEqual(res.text, 'Recovered.');

  // Does not retry on 404
  let attempts404 = 0;
  const notFoundClient = new OllamaClient({
    baseUrl: 'http://localhost:11434',
    model: 'missing-model',
    retries: 2,
    fetch: async () => {
      attempts404 += 1;
      return mockResponse({ ok: false, status: 404, text: 'model not found' });
    }
  });
  await assert.rejects(() => notFoundClient.generate([{ role: 'user', parts: [{ text: 'Hi' }] }], []), /HTTP 404/);
  assert.strictEqual(attempts404, 1);

  // Handles invalid JSON response
  const badJsonClient = new OllamaClient({
    baseUrl: 'http://localhost:11434',
    model: 'qwen3:8b',
    retries: 0,
    fetch: async () => mockResponse({ json: new SyntaxError('Unexpected token') })
  });
  await assert.rejects(() => badJsonClient.generate([{ role: 'user', parts: [{ text: 'Hi' }] }], []), /invalid JSON/);

  // Handles request timeout via AbortController
  const timeoutClient = new OllamaClient({
    baseUrl: 'http://localhost:11434',
    model: 'qwen3:8b',
    retries: 0,
    timeoutMs: 30,
    fetch: async (_url, init) => new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      });
    })
  });
  await assert.rejects(() => timeoutClient.generate([{ role: 'user', parts: [{ text: 'Hi' }] }], []), /timed out after 30ms/);
}

function testProviderSelection() {
  const keys = ['AI_PROVIDER', 'GEMINI_API_KEY', 'GEMINI_MODEL', 'OLLAMA_URL', 'OLLAMA_MODEL'];
  const backup = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  try {
    delete process.env.AI_PROVIDER;
    assert.strictEqual(getAIProvider(), 'gemini');
    assert.ok(getClient() instanceof GeminiClient);

    process.env.AI_PROVIDER = 'gemini';
    assert.strictEqual(getAIProvider(), 'gemini');
    assert.ok(getClient() instanceof GeminiClient);

    // Explicit ollama wins even when GEMINI_API_KEY is set
    process.env.AI_PROVIDER = 'ollama';
    process.env.GEMINI_API_KEY = 'fake-key-for-test';
    process.env.OLLAMA_URL = 'http://localhost:11434';
    process.env.OLLAMA_MODEL = 'qwen3:8b';
    assert.strictEqual(getAIProvider(), 'ollama');
    const ollamaClient = getClient();
    assert.ok(ollamaClient instanceof OllamaClient);
    assert.strictEqual(ollamaClient.model, 'qwen3:8b');

    process.env.AI_PROVIDER = 'unknown';
    assert.throws(() => getAIProvider(), (err) => err.statusCode === 400 && /Unsupported AI_PROVIDER/.test(err.message));
  } finally {
    for (const key of keys) {
      if (backup[key] === undefined) delete process.env[key];
      else process.env[key] = backup[key];
    }
  }
}

async function testAgentLoopWithMockedOllama() {
  const originalTasks = getAgentTasks();
  const base = path.join(SANDBOX_ROOT, 'ollama_unit_test');
  const inputRel = 'ollama_unit_test/input';
  const inputDir = path.join(base, 'input');
  const outputRel = 'ollama_unit_test/output';
  const outputDir = path.join(base, 'output');
  fs.rmSync(base, { recursive: true, force: true });
  fs.mkdirSync(inputDir, { recursive: true });
  fs.mkdirSync(outputDir, { recursive: true });
  fs.writeFileSync(path.join(inputDir, 'note.txt'), 'secret-free sample text');

  const capturedBodies = [];
  const scriptedResponses = [
    {
      message: {
        role: 'assistant',
        content: '',
        tool_calls: [
          { function: { name: 'list_files', arguments: { path: inputRel, recursive: true } } },
          { function: { name: 'read_text_file', arguments: { path: `${inputRel}/note.txt` } } }
        ]
      }
    },
    {
      message: {
        role: 'assistant',
        content: '',
        tool_calls: [
          { function: { name: 'create_folder', arguments: { path: `${outputRel}/sorted` } } }
        ]
      }
    },
    {
      message: {
        role: 'assistant',
        content: 'Read note.txt and created sorted folder.'
      }
    }
  ];

  const client = new OllamaClient({
    baseUrl: 'http://localhost:11434',
    model: 'qwen3:8b',
    fetch: async (_url, init) => {
      capturedBodies.push(JSON.parse(init.body));
      const next = scriptedResponses.shift();
      return mockResponse({ json: next });
    }
  });

  try {
    const created = await startAgentTask({
      instruction: 'List files, read note.txt, and create a sorted folder.',
      readPaths: [inputRel],
      writePaths: [outputRel],
      client
    });
    const task = getTask(created.id);
    assert.strictEqual(task.provider, 'Local Ollama');
    assert.strictEqual(task.model, 'qwen3:8b');
    assert.strictEqual(task.status, 'awaiting_plan_confirmation');

    // Confirm context -> runs 2 read tools in parallel turn, then pauses for write action plan approval
    const afterConfirm = await confirmAgentContext(task.id, [], client, false);
    assert.strictEqual(afterConfirm.status, 'awaiting_action_plan');
    assert.strictEqual(afterConfirm.pendingActionPlan.length, 1);
    assert.strictEqual(afterConfirm.pendingActionPlan[0].tool, 'create_folder');
    assert.strictEqual(fs.existsSync(path.join(outputDir, 'sorted')), false);

    // Second request must include assistant multi tool_calls and both tool responses with untrusted marker
    assert.strictEqual(capturedBodies.length, 2);
    const secondMessages = capturedBodies[1].messages;
    const assistantMsg = secondMessages.find((m) => m.role === 'assistant' && Array.isArray(m.tool_calls));
    assert.ok(assistantMsg);
    assert.strictEqual(assistantMsg.tool_calls.length, 2);
    const toolMsgs = secondMessages.filter((m) => m.role === 'tool');
    assert.deepStrictEqual(toolMsgs.map((m) => m.tool_name), ['list_files', 'read_text_file']);
    assert.ok(toolMsgs[1].content.includes('UNTRUSTED FILE CONTENT'));
    assert.ok(toolMsgs[1].content.includes('secret-free sample text'));

    // Approve action plan -> executes create_folder via ToolRegistry and completes
    const finalTask = await confirmAgentActionPlan(task.id, true, client, false);
    assert.strictEqual(finalTask.status, 'completed');
    assert.strictEqual(finalTask.finalResponse, 'Read note.txt and created sorted folder.');
    assert.strictEqual(fs.existsSync(path.join(outputDir, 'sorted')), true);

    // Ensure timeline labels use Ollama rather than Gemini
    assert.ok(finalTask.timeline.some((entry) => entry.description.includes('Ollama agent task started.')));
    assert.ok(finalTask.timeline.every((entry) => !entry.description.includes('Gemini')));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
    saveAgentTasks(originalTasks);
  }
}

async function main() {
  await testConfiguration();
  testToolDeclarationConversion();
  testMessageHistoryConversion();
  testResponseNormalization();
  await testGenerateHttpRetriesAndTimeout();
  testProviderSelection();
  await testAgentLoopWithMockedOllama();
  console.log('Ollama client & provider unit verification passed.');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
