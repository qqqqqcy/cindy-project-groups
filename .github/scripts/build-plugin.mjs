import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

function pluginFiles(directory = '') {
  return readdirSync(directory || '.', { withFileTypes: true }).flatMap(entry => {
    if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name.endsWith('.cindy')) return [];

    const path = join(directory, entry.name);
    if (entry.isDirectory()) return pluginFiles(path);
    if (entry.isFile()) return [path];
    throw new Error('Unsupported file type at ' + path);
  });
}

const { GITHUB_SHA: commit, RUNNER_TEMP: temporaryRoot } = process.env;
if (!/^[a-f0-9]{40}$/.test(commit ?? '') || !temporaryRoot) {
  throw new Error('GITHUB_SHA and RUNNER_TEMP are required');
}

const manifest = JSON.parse(readFileSync('ghost.json', 'utf8'));
const { id, version } = manifest;
if (id !== 'project-groups' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
  throw new Error('Expected project-groups with a stable semantic version');
}

const files = pluginFiles().sort();
const resources = (manifest.mcpApps?.ui?.resources ?? []).map(resource => resource.file);
const locales = Object.values(manifest.locales ?? {});
const requiredFiles = [manifest.entry, manifest.icon, ...locales, ...Object.values(manifest.readme ?? {}), ...resources];
for (const path of requiredFiles) {
  if (!files.includes(path)) throw new Error('Missing plugin file ' + path);
}

execFileSync(process.execPath, ['--check', manifest.entry], { stdio: 'inherit' });
for (const path of locales) JSON.parse(readFileSync(path, 'utf8'));
for (const path of resources) {
  const html = readFileSync(path, 'utf8');
  for (const [, attributes, body] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (/type=["']application\/json["']/i.test(attributes)) {
      JSON.parse(body);
    } else {
      const mode = /type=["']module["']/i.test(attributes) ? 'module' : 'commonjs';
      execFileSync(process.execPath, ['--input-type=' + mode, '--check'], { input: body });
    }
  }
}

const output = join(temporaryRoot, 'cindy-build');
mkdirSync(output);
const packageName = id + '-' + version + '.cindy';
const packagePath = join(output, packageName);
execFileSync('zip', ['-q', '-X', packagePath, ...files]);
const sha256 = createHash('sha256').update(readFileSync(packagePath)).digest('hex');
writeFileSync(join(output, 'build.json'), JSON.stringify({ id, version, commit, packageName, sha256 }, null, 2) + '\n');
console.log('Built ' + packageName + ' from ' + commit);
