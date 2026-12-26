const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const roots = ['public', 'src', 'docs', 'tests'].map((item) => path.join(root, item));
const topLevel = ['README.md', 'FEATURE_STATUS.md', 'server.js'].map((item) => path.join(root, item));
const extensions = new Set(['.js', '.html', '.css', '.md', '.json', '.sql']);
const suspicious = /(?:\u00c3[\u0080-\u00ff]|\u00c2[\u0080-\u00ff]|\u00e2[\u2000-\u20ff]|\u00e0\u00a4[\u0080-\u00bf]|\u00ef\u00bf\u00bd)/u;
const files = [];

function walk(directory) {
  if (!fs.existsSync(directory)) return;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) walk(target);
    else if (extensions.has(path.extname(entry.name).toLowerCase())) files.push(target);
  }
}
roots.forEach(walk);
files.push(...topLevel);

const issues = [];
for (const file of [...new Set(files)]) {
  const bytes = fs.readFileSync(file);
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { issues.push(`${path.relative(root, file)}: invalid UTF-8 byte sequence`); continue; }
  const lines = text.split(/\r?\n/);
  lines.forEach((line, index) => {
    if (suspicious.test(line)) issues.push(`${path.relative(root, file)}:${index + 1}: suspicious text encoding sequence`);
  });
}

if (issues.length) {
  console.error(issues.join('\n'));
  process.exitCode = 1;
} else console.log(`UTF-8 and mojibake scan passed for ${new Set(files).size} source and documentation files.`);
