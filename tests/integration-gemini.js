require('dotenv').config();
const assert = require('assert');
const { startAgentTask, confirmAgentContext } = require('../src/agent');

async function main() {
  let task = await startAgentTask({
    instruction: 'Use list_files to inspect messy_inputs recursively. Then briefly summarize the actual file count and names. Do not change files.',
    readPaths: ['./sandbox_demo/messy_inputs'],
    writePaths: ['./sandbox_demo/output_submission']
  });
  if (task.status === 'awaiting_plan_confirmation') task = await confirmAgentContext(task.id, [], undefined, false);
  assert.ok(task.timeline.some((event) => event.type === 'tool_call' && event.tool === 'list_files'), 'Gemini should dynamically request list_files.');
  assert.ok(task.timeline.some((event) => event.type === 'tool_result' && event.tool === 'list_files'), 'FlowPack should execute list_files and return the real result.');
  assert.strictEqual(task.status, 'completed', `Expected completion, received ${task.status}: ${task.error || task.finalResponse || ''}`);
  console.log(`Live Gemini agent integration succeeded using configured model (${task.model}).`);
  console.log(`Task ${task.id} dynamically called list_files and completed with ${task.discoveredFiles.length} discovered file record(s).`);
  console.log(`Final response: ${task.finalResponse}`);
}
main().catch((error) => { console.error(error.message); process.exitCode = 1; });
