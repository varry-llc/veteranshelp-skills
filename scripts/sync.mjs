// Keeps the skills in this repository the same as the VeteransHelp.org connector.
// The connector (https://veteranshelp.org/mcp) says which paths exist; each path's skill file is published on the
// site from the same data. This script copies those files here, and stops without changing anything if the
// connector and a skill file disagree. Needs Node 20 or later and no packages.
//   node scripts/sync.mjs          update the files
//   node scripts/sync.mjs --check  only report; exits 1 if anything would change
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const SITE = 'https://veteranshelp.org';
const PLUGIN = new URL('../veteranshelp/', import.meta.url).pathname;
const CHECK = process.argv.includes('--check');
const fail = (m) => { throw new Error(m); };
const get = async (url, init) => {
  const r = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(30000) });
  if (!r.ok) fail(`${url}: HTTP ${r.status}`);
  return r.text();
};
async function mcp(method, params = {}) {
  const text = await get(`${SITE}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const body = JSON.parse(text.match(/^data: (.*)$/m)?.[1] ?? text);
  if (body.error || body.result?.isError) fail(`connector ${method}: ${JSON.stringify(body.error ?? body.result)}`);
  return body.result;
}
const path = async (args) => (await mcp('tools/call', { name: 'get_path', arguments: args })).content.map((c) => c.text).join('\n');

// 1. Read everything first. Nothing is written until every check has passed.
const tool = (await mcp('tools/list')).tools.find((t) => t.name === 'get_path') ?? fail('connector has no get_path tool');
const slugs = tool.inputSchema.properties.path.enum;
if (!Array.isArray(slugs) || slugs.length < 1) fail('connector lists no paths');
const skills = [];
for (const slug of slugs) {
  if (!/^[a-z0-9-]+$/.test(slug)) fail(`unexpected path name: ${slug}`);
  const md = await get(`${SITE}/navigator/${slug}/skill.md`);
  const head = md.match(/^---\nname: (veteranshelp-[a-z0-9-]+)\ndescription: ([^\n]+)\n---\n\n# /) ?? fail(`${slug}: unexpected skill file`);
  if (head[1] !== `veteranshelp-${slug}`) fail(`${slug}: skill is named ${head[1]}`);
  if (!md.includes('Dial 988, then press 1')) fail(`${slug}: crisis line missing`);

  const overview = await path({ path: slug });
  const title = overview.match(/^# (.+)$/m)?.[1] ?? fail(`${slug}: no title`);
  const checked = overview.match(/^Checked against VA\.gov on (.+?)\. /m)?.[1] ?? fail(`${slug}: no checked date`);
  if (!md.includes(`VA.gov on ${checked}.`)) fail(`${slug}: the connector was checked on ${checked}, the skill was not`);
  const help = [...overview.matchAll(/^Official wording: "(.+)" \(/gm)].map((m) => m[1]);
  if (!help.length) fail(`${slug}: connector gave no official wording for free help`);
  for (const q of help) if (!md.includes(`Official wording: "${q}"`)) fail(`${slug}: official wording about free help differs`);
  const steps = [...md.matchAll(/^### Step (\d+): (.+)$/gm)];
  const count = Number(overview.match(/^## The (\d+) steps, in short$/m)?.[1]);
  if (steps.length !== count) fail(`${slug}: connector has ${count} steps, skill has ${steps.length}`);
  for (const [, n, name] of steps) {
    const step = await path({ path: slug, step: n });
    if (!step.startsWith(`# Step ${n} of ${count}: ${name}\n`)) fail(`${slug} step ${n}: titles differ`);
    const quotes = [...step.matchAll(/^- "(.+)"$/gm)].map((m) => m[1]);
    if (!quotes.length) fail(`${slug} step ${n}: connector gave no official wording`);
    for (const q of quotes) if (!md.includes(`"${q}"`)) fail(`${slug} step ${n}: official wording differs: ${q}`);
  }
  skills.push({ name: head[1], title, md });
}

// 2. Work out what changes.
const changes = [];
const put = (rel, text) => {
  const f = join(PLUGIN, rel);
  if (existsSync(f) && readFileSync(f, 'utf8') === text) return;
  changes.push(rel);
  if (CHECK) return;
  mkdirSync(join(f, '..'), { recursive: true });
  writeFileSync(f, text);
};
const have = existsSync(join(PLUGIN, 'skills')) ? readdirSync(join(PLUGIN, 'skills')) : [];
const gone = have.filter((d) => !skills.some((s) => s.name === d));
// One path can be taken down when VA changes its wording. Several at once is more likely a fault, so a person decides.
if (gone.length > 1 && !process.argv.includes('--allow-removals')) fail(`would remove ${gone.length} skills: ${gone.join(', ')}`);
const readme = readFileSync(join(PLUGIN, 'README.md'), 'utf8');
if (!/<!-- skills:start -->[\s\S]*<!-- skills:end -->/.test(readme)) fail('README has no skills list markers');
for (const s of skills) put(`skills/${s.name}/SKILL.md`, s.md);
for (const d of gone) {
  changes.push(`skills/${d} (removed)`);
  if (!CHECK) rmSync(join(PLUGIN, 'skills', d), { recursive: true });
}
const list = `<!-- skills:start -->\n${skills.map((s) => `- ${s.title}`).join('\n')}\n<!-- skills:end -->`;
put('README.md', readme.replace(/<!-- skills:start -->[\s\S]*<!-- skills:end -->/, () => list));

// 3. A changed plugin needs a higher version number, or people who installed it do not get the change.
if (changes.length && !CHECK) {
  const f = join(PLUGIN, '.claude-plugin/plugin.json');
  const manifest = JSON.parse(readFileSync(f, 'utf8'));
  const v = manifest.version.split('.').map(Number);
  manifest.version = `${v[0]}.${v[1]}.${v[2] + 1}`;
  writeFileSync(f, JSON.stringify(manifest, null, 2) + '\n');
}
console.log(`${skills.length} skills match the connector. ${changes.length ? `Changed: ${changes.join(', ')}` : 'Nothing to change.'}`);
if (CHECK && changes.length) process.exitCode = 1;
