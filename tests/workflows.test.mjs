import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

// Release-pipeline policy. The repository has no YAML parser, so these checks are line based and rely on
// the formatting used in .github/workflows: two-space indentation and one job per key under `jobs:`.
const directory = new URL('../.github/workflows/', import.meta.url);
const workflows = new Map();
for (const name of (await fs.readdir(directory)).filter(file => /\.ya?ml$/.test(file)).sort()) {
  workflows.set(name, (await fs.readFile(new URL(name, directory), 'utf8')).replace(/\r\n?/g, '\n'));
}

const code = text => text.replace(/^[ \t]*#.*\n?/gm, '');
const triggers = text => /^on:\n((?: .*\n|\n)*)/m.exec(code(text))?.[1].replace(/\s+/g, ' ').trim();
// Everything before the first step: needs, environment, permissions, strategy and so on.
const jobConfig = job => job.split(/\n(?= {6}- )/)[0];
const steps = job => job.split(/\n(?= {6}- )/).slice(1);

function jobsOf(text) {
  const jobs = new Map();
  let current;
  for (const line of (code(text).split(/^jobs:\s*$/m)[1] ?? '').split('\n')) {
    const header = /^ {2}([\w-]+):\s*$/.exec(line);
    if (header) jobs.set(current = header[1], []);
    else if (current) jobs.get(current).push(line);
  }
  return new Map([...jobs].map(([name, lines]) => [name, lines.join('\n')]));
}

test('the expected workflows exist', () => {
  assert.deepEqual([...workflows.keys()], ['desktop.yml', 'release.yml', 'security.yml']);
  for (const [file, text] of workflows) assert.ok(jobsOf(text).size, `${file} defines no jobs`);
});

test('every action is pinned to a full commit SHA with a version comment', () => {
  for (const [file, text] of workflows) {
    const uses = [...text.matchAll(/^[ \t]*(?:- )?uses:[ \t]*(\S+)(.*)$/gm)];
    assert.ok(uses.length, `${file} uses no actions`);
    for (const [, action, rest] of uses) {
      assert.match(action, /^[\w.-]+\/[\w.-]+(?:\/[\w./-]+)?@[0-9a-f]{40}$/, `${file}: ${action} must be pinned to a commit SHA`);
      assert.match(rest, /^[ \t]+#[ \t]*\S/, `${file}: ${action} needs a version comment`);
    }
  }
});

test('workflows avoid privileged trigger types', () => {
  for (const [file, text] of workflows) {
    assert.doesNotMatch(code(text), /^[ \t]*(?:pull_request_target|workflow_run)[ \t]*:/m, `${file} must not use a privileged trigger`);
  }
});

test('checkouts do not leave the workflow token in the Git configuration', () => {
  for (const [file, text] of workflows) {
    for (const [name, job] of jobsOf(text)) {
      for (const step of steps(job).filter(step => /\buses:\s*actions\/checkout@/.test(step))) {
        assert.match(step, /^ {10}persist-credentials:\s*false\s*$/m, `${file}: ${name} checkout must set persist-credentials: false`);
      }
    }
  }
});

test('workflows never commit or push to the repository', () => {
  for (const [file, text] of workflows) {
    assert.doesNotMatch(code(text), /\bgit\s+(?:commit|push)\b/, `${file} must not commit or push`);
  }
});

test('read-only permissions are the default and only the publish job can write contents', () => {
  const writers = [];
  for (const [file, text] of workflows) {
    assert.match(code(text), /^permissions:\n {2}contents: read\n/m, `${file} must default to read-only contents`);
    for (const [name, job] of jobsOf(text)) if (/:\s*write\b/.test(jobConfig(job))) writers.push(`${file}:${name}`);
  }
  assert.deepEqual(writers, ['release.yml:release']);
});

test('secrets are read only by release jobs bound to the release environment', () => {
  for (const [file, text] of workflows) {
    if (file !== 'release.yml') assert.doesNotMatch(code(text), /\bsecrets\./, `${file} must not read secrets`);
  }
  const jobs = jobsOf(workflows.get('release.yml'));
  const bound = [];
  for (const [name, job] of jobs) {
    const environment = /^ {4}environment:[ \t]*(\S+)[ \t]*$/m.exec(jobConfig(job))?.[1];
    if (environment) bound.push([name, environment]);
    if (/\bsecrets\./.test(job)) assert.equal(environment, 'release', `${name} reads secrets outside the release environment`);
  }
  // The prepare job runs before approval and therefore has no environment.
  assert.deepEqual(bound, [['desktop', 'release'], ['release', 'release']]);
  assert.doesNotMatch(code(workflows.get('desktop.yml')), /^[ \t]*environment:/m, 'CI must not use an environment');
});

test('releases run only for version tags that are already on the default branch', () => {
  const release = code(workflows.get('release.yml'));
  assert.equal(triggers(release), "push: tags: ['v*']");
  assert.doesNotMatch(triggers(workflows.get('desktop.yml')), /\btags\b/, 'CI must not run for tags');
  assert.match(release, /git merge-base --is-ancestor "\$GITHUB_SHA" "origin\/\$DEFAULT_BRANCH"/);
  assert.match(release, /^ {10}fetch-depth: 0$/m);
  assert.match(release, /node scripts\/version\.mjs --check/);
});

test('release builds cover every platform and restore no caches', () => {
  const release = code(workflows.get('release.yml'));
  assert.match(release, /^ {10}BUILD_ALL: 'true'$/m);
  assert.doesNotMatch(release, /rust-cache|^[ \t]*cache:/m, 'signed builds must not restore caches written by other runs');
});
