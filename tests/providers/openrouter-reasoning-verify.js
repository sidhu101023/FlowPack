require('dotenv').config();
const manager = require('../../src/models/modelManager');

const cases = [
  { id: 'cloud-gemma-26b', label: 'Gemma 4 26B A4B' },
  { id: 'cloud-nemotron-ultra', label: 'Nemotron 3 Ultra' }
];
const firstPrompt = 'How many r\'s are in the word strawberry? Explain your answer.';
const followupPrompt = 'Are you sure? Think carefully.';
const requestOptions = { maxTokens: 512, reasoning: { enabled: true }, includeRawResponse: true, captureReasoning: true, timeoutMs: 120000 };

function summarize(result) {
  if (result.success) {
    return {
      httpStatus: result.httpStatus,
      durationMs: result.latencyMs,
      provider: result.providerName,
      content: result.response,
      reasoning_details: result.reasoningDetails,
      finish_reason: result.finishReason,
      usage: result.usage
    };
  }
  return { httpStatus: result.error?.details?.httpStatus ?? null, durationMs: result.error?.details?.requestDurationMs ?? result.latencyMs, error: result.error };
}

async function main() {
  const args = process.argv.slice(2);
  const selectedId = args.find((arg) => !arg.startsWith('--'));
  const selectedCases = selectedId ? cases.filter((testCase) => testCase.id === selectedId) : cases;
  if (!selectedCases.length) throw new Error('Unknown reasoning verification model selection.');
  const noContinuation = args.includes('--no-continuation');
  for (const testCase of selectedCases) {
    const model = require('../../src/models/modelRegistry').getRawModel(testCase.id);
    const assignedKeySelected = model?.apiKeyEnv === 'OPENROUTER_API_KEY_GEMMA' && Boolean(model.apiKey);
    console.log(`${testCase.label} assigned key selected: ${assignedKeySelected ? 'yes' : 'no'}`);
    console.log(`\n=== ${testCase.label}: initial direct completion ===`);
    const first = await manager.generate(testCase.id, firstPrompt, requestOptions);
    console.log(JSON.stringify(summarize(first), null, 2));
    if (!first.success) {
      if (first.error?.code === 'RATE_LIMITED') console.log('Continuation skipped; no retry was made for this rate-limited model.');
      else console.log('Continuation skipped because the initial generation did not succeed.');
      continue;
    }
    if (noContinuation) {
      console.log(`Actual non-empty generated text: ${first.response.trim() ? 'yes' : 'no'}`);
      continue;
    }
    const assistantMessage = first.assistantMessage;
    if (!assistantMessage || typeof assistantMessage !== 'object') {
      console.log('Continuation skipped: FlowPack did not receive a structured assistant message.');
      continue;
    }
    const originalUserMessage = { role: 'user', content: firstPrompt };
    const followupUserMessage = { role: 'user', content: followupPrompt };
    const second = await manager.generate(testCase.id, followupPrompt, { ...requestOptions, messages: [originalUserMessage, assistantMessage, followupUserMessage] });
    console.log(`=== ${testCase.label}: reasoning continuation ===`);
    console.log(JSON.stringify(summarize(second), null, 2));
    console.log(`Continuation result: ${second.success ? 'SUCCESS' : 'FAILED'}; original assistant reasoning_details passed through unchanged: ${JSON.stringify(assistantMessage.reasoning_details ?? null) === JSON.stringify(first.reasoningDetails ?? null)}`);
  }
}

main().catch((error) => { console.error(`Reasoning verification failed: ${error.message}`); process.exitCode = 1; });
