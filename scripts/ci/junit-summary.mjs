// Prints a Markdown table of a Vitest JUnit report: one row per scenario, with its result and
// time. CI appends it to the job summary; locally it gives the rows for PROJECT.md's nightly
// results.
//   node scripts/ci/junit-summary.mjs test-results/e2e/junit.xml "E2E, full tier"
import { appendFileSync, existsSync, readFileSync } from 'node:fs';

const [file = 'test-results/e2e/junit.xml', title = 'E2E'] =
  process.argv.slice(2);
if (!existsSync(file)) {
  console.log(`No report at ${file}`);
  process.exit(0);
}
const xml = readFileSync(file, 'utf8');
const decode = (s) =>
  s
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');

const rows = [];
const testcase =
  /<testcase classname="([^"]*)" name="([^"]*)" time="([\d.]+)"(\s*\/>|>([\s\S]*?)<\/testcase>)/g;
for (const [, classname, name, time, , inner = ''] of xml.matchAll(testcase)) {
  const result = /<failure/.test(inner)
    ? '❌ failed'
    : /<skipped/.test(inner)
      ? '⏭ skipped'
      : '✅ passed';
  rows.push(
    `| ${result} | ${decode(classname).replace(/^test\/e2e\//, '')} | ${decode(name)} | ${Math.round(Number(time))} s |`,
  );
}
const table = [
  `### ${title}`,
  '',
  '| Result | File | Scenario | Time |',
  '|---|---|---|---|',
  ...rows,
  '',
].join('\n');
console.log(table);
if (process.env.GITHUB_STEP_SUMMARY)
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${table}\n`);
