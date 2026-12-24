import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkTag,
  localEntries,
  parseManifest,
} from '../check-image-availability.mjs';

const manifest = `GitRepo: https://github.com/nodejs/docker-node.git

Tags: 26, 26.15, 26.15.1, 26.15.1-trixie, latest, trixie
Architectures: amd64, arm32v7, arm64v8
Directory: 26/trixie

Tags: 24.24.0-alpine, 24.24.0-alpine3.25, 24-alpine3.25
Architectures: amd64, arm64v8
Directory: 24/alpine3.25

Tags: 24.24.0-slim, 24.24.0-bookworm-slim
Architectures: amd64
Directory: 24/bookworm-slim

Tags: 27.0.0-alpha.0.4.0-alpine3.24
Architectures: amd64, arm64v8
Directory: 27/alpine3.24
`;

const response =
  (data, status = 200) =>
  async () => ({
    status,
    ok: status >= 200 && status < 300,
    json: async () => data,
  });
const image = (
  architecture,
  variant = null,
  status = 'active',
  os = 'linux',
) => ({
  architecture,
  variant,
  status,
  os,
});

test('selects full-version tags with explicit variants, including prereleases', () => {
  assert.deepEqual(parseManifest(manifest), [
    { tag: '26.15.1-trixie', architectures: ['amd64', 'arm32v7', 'arm64v8'] },
    { tag: '24.24.0-alpine3.25', architectures: ['amd64', 'arm64v8'] },
    { tag: '24.24.0-bookworm-slim', architectures: ['amd64'] },
    {
      tag: '27.0.0-alpha.0.4.0-alpine3.24',
      architectures: ['amd64', 'arm64v8'],
    },
  ]);
});

test('rejects invalid manifest data rather than reporting success', () => {
  assert.throws(() =>
    parseManifest(
      'Tags: 1.2.3-alpine\nArchitectures: amd64\nDirectory: 1/alpine3.25',
    ),
  );
  assert.throws(() =>
    parseManifest('Tags: 1.2.3-trixie\nArchitectures: amd64'),
  );
  assert.throws(() => parseManifest('Tags: 1.2.3-trixie\nDirectory: 1/trixie'));
  assert.throws(() =>
    parseManifest(
      'Tags: 1.2.3-trixie\nArchitectures: unknown\nDirectory: 1/trixie',
    ),
  );
  assert.throws(() =>
    parseManifest(
      'Tags: 1.2.3-trixie, 1.2.3-trixie\nArchitectures: amd64\nDirectory: 1/trixie',
    ),
  );
});

test('local entries use each Dockerfile version and configured architectures', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'node-image-local-'));
  try {
    writeFileSync(
      join(directory, 'versions.json'),
      JSON.stringify({
        24: { variants: { 'alpine3.25': ['amd64'], trixie: ['arm64v8'] } },
      }),
    );
    mkdirSync(join(directory, '24', 'alpine3.25'), { recursive: true });
    mkdirSync(join(directory, '24', 'trixie'), { recursive: true });
    writeFileSync(
      join(directory, '24', 'alpine3.25', 'Dockerfile'),
      'ENV NODE_VERSION=24.24.0\n',
    );
    const dockerfile = join(directory, '24', 'trixie', 'Dockerfile');
    writeFileSync(dockerfile, 'ENV NODE_VERSION=24.25.0-alpha.1\n');
    assert.deepEqual(await localEntries(directory), [
      { tag: '24.24.0-alpine3.25', architectures: ['amd64'] },
      { tag: '24.25.0-alpha.1-trixie', architectures: ['arm64v8'] },
    ]);
    writeFileSync(dockerfile, 'ENV NODE_VERSION=25.0.0\n');
    await assert.rejects(localEntries(directory), /No pinned tag/);
    writeFileSync(dockerfile, 'FROM node\n');
    await assert.rejects(localEntries(directory), /Invalid NODE_VERSION/);
    writeFileSync(
      dockerfile,
      'ENV NODE_VERSION=24.1.0\nENV NODE_VERSION=24.2.0\n',
    );
    await assert.rejects(localEntries(directory), /Invalid NODE_VERSION/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('local CLI checks checkout tags against Docker Hub', () => {
  const directory = mkdtempSync(join(tmpdir(), 'node-image-local-cli-'));
  try {
    writeFileSync(
      join(directory, 'versions.json'),
      JSON.stringify({ 24: { variants: { trixie: ['amd64', 'arm64v8'] } } }),
    );
    mkdirSync(join(directory, '24', 'trixie'), { recursive: true });
    writeFileSync(
      join(directory, '24', 'trixie', 'Dockerfile'),
      'ENV NODE_VERSION=24.123.0\n',
    );
    const mock = `
      globalThis.fetch = async (url) => {
        if (!url.endsWith('/24.123.0-trixie')) throw new Error('Unexpected request: ' + url);
        return Response.json({
          tag_status: 'active',
          images: [{ os: 'linux', architecture: 'amd64', status: 'active' }]
        });
      };
    `;
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        `data:text/javascript,${encodeURIComponent(mock)}`,
        fileURLToPath(
          new URL('../check-image-availability.mjs', import.meta.url),
        ),
        '--local',
      ],
      { cwd: directory, encoding: 'utf8' },
    );
    assert.equal(result.status, 1, result.error?.message);
    assert.match(
      result.stdout,
      /INCOMPLETE node:24\.123\.0-trixie: available: amd64; missing: arm64v8/,
    );
    assert.match(result.stdout, /1 pinned tags: 1 incomplete, 0 errors/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('checks Linux architecture, variant, and active image status', async () => {
  const entry = parseManifest(manifest)[0];
  const result = await checkTag(
    entry,
    response({
      tag_status: 'active',
      images: [
        image('amd64'),
        image('arm', 'v6'),
        image('arm', 'v7', 'inactive'),
        image('arm', 'v7', 'active', 'windows'),
        image('arm64'),
        image('unknown'),
      ],
    }),
  );
  assert.deepEqual(result, { tag: '26.15.1-trixie', missing: ['arm32v7'] });
});

test('reports absent and inactive tags as missing', async () => {
  const entry = { tag: '1.2.3', architectures: ['amd64', 'arm64v8'] };
  assert.deepEqual(
    (await checkTag(entry, response(null, 404))).missing,
    entry.architectures,
  );
  assert.deepEqual(
    (
      await checkTag(
        entry,
        response({ tag_status: 'inactive', images: [image('amd64')] }),
      )
    ).missing,
    entry.architectures,
  );
});

test('surfaces HTTP failures and invalid Hub responses', async () => {
  const entry = { tag: '1.2.3', architectures: ['amd64'] };
  await assert.rejects(checkTag(entry, response(null, 429)), /HTTP 429/);
  await assert.rejects(
    checkTag(entry, response({ images: [] })),
    /invalid image metadata/,
  );
  await assert.rejects(
    checkTag(entry, response({ tag_status: 'active', images: [{}] })),
    /invalid image metadata/,
  );
});

test('CLI checks every tag and exits nonzero for missing tags and errors', () => {
  const directory = mkdtempSync(join(tmpdir(), 'node-image-check-'));
  try {
    const manifestFile = join(directory, 'manifest');
    writeFileSync(
      manifestFile,
      'Tags: 1.2.3-bookworm\nArchitectures: amd64\nDirectory: 1/bookworm\n\n' +
        'Tags: 1.2.3-bookworm-slim\nArchitectures: amd64\nDirectory: 1/bookworm-slim\n\n' +
        'Tags: 1.2.3-trixie\nArchitectures: amd64\nDirectory: 1/trixie\n',
    );
    const mock = `
      globalThis.fetch = async (url) => {
        if (url.endsWith('1.2.3-bookworm-slim')) return new Response(null, { status: 404 });
        if (url.endsWith('1.2.3-trixie')) return new Response(null, { status: 429 });
        return Response.json({
          tag_status: 'active',
          images: [{ os: 'linux', architecture: 'amd64', status: 'active' }]
        });
      };
    `;
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        `data:text/javascript,${encodeURIComponent(mock)}`,
        fileURLToPath(
          new URL('../check-image-availability.mjs', import.meta.url),
        ),
        manifestFile,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(result.status, 1, result.error?.message);
    assert.match(
      result.stdout,
      /OK\s+node:1\.2\.3-bookworm: all images available \(amd64\)/,
    );
    assert.match(
      result.stdout,
      /INCOMPLETE node:1\.2\.3-bookworm-slim: available: none; missing: amd64/,
    );
    assert.match(result.stderr, /ERROR\s+node:1\.2\.3-trixie:.*HTTP 429/);
    assert.match(result.stdout, /3 pinned tags: 1 incomplete, 1 errors/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
