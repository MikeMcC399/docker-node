#!/usr/bin/env node

import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const manifestUrl =
  'https://raw.githubusercontent.com/docker-library/official-images/master/library/node';
const hubUrl = 'https://hub.docker.com/v2/repositories/library/node/tags';
const platforms = {
  amd64: ['amd64'],
  arm32v6: ['arm', 'v6'],
  arm32v7: ['arm', 'v7'],
  arm64v8: ['arm64', 'v8'],
  ppc64le: ['ppc64le'],
  s390x: ['s390x'],
};

export function parseManifest(text) {
  const entries = [];
  const seen = new Set();
  for (const stanza of text.split(/\r?\n\s*\r?\n/)) {
    const tagsLine = stanza.match(/^Tags:\s*(.+)$/m);
    if (!tagsLine) continue;

    const directoryLine = stanza.match(
      /^Directory:\s*(\d+)\/([a-zA-Z0-9][a-zA-Z0-9.-]*)\s*$/m,
    );
    if (!directoryLine) throw new Error('Tags entry has no valid Directory');
    const [, major, variant] = directoryLine;
    const architecturesLine = stanza.match(/^Architectures:\s*(.+)$/m);
    if (!architecturesLine) throw new Error('Tags entry has no Architectures');
    const architectures = architecturesLine[1].split(',').map((s) => s.trim());
    for (const arch of architectures) {
      if (!Object.hasOwn(platforms, arch)) {
        throw new Error(`Unsupported architecture: ${arch}`);
      }
    }

    const suffix = `-${variant}`;
    const pinnedTags = tagsLine[1]
      .split(',')
      .map((s) => s.trim())
      .filter((tag) => {
        if (!tag.endsWith(suffix)) return false;
        const version = tag.slice(0, -suffix.length);
        return (
          version.startsWith(`${major}.`) &&
          /^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/.test(version)
        );
      });
    if (!pinnedTags.length) {
      throw new Error(`No pinned tag for ${directoryLine[0]}`);
    }
    for (const tag of pinnedTags) {
      if (seen.has(tag)) throw new Error(`Duplicate pinned tag: ${tag}`);
      seen.add(tag);
      entries.push({ tag, architectures });
    }
  }
  if (!entries.length) throw new Error('Manifest contains no pinned tags');
  return entries;
}

export async function localEntries(directory) {
  const config = JSON.parse(
    await readFile(join(directory, 'versions.json'), 'utf8'),
  );
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('Invalid versions.json');
  }

  const stanzas = [];
  for (const [major, release] of Object.entries(config)) {
    if (
      !/^\d+$/.test(major) ||
      !release?.variants ||
      typeof release.variants !== 'object' ||
      Array.isArray(release.variants) ||
      !Object.keys(release.variants).length
    ) {
      throw new Error(`Invalid variants for Node.js ${major}`);
    }
    for (const [variant, architectures] of Object.entries(release.variants)) {
      if (
        !/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(variant) ||
        !Array.isArray(architectures) ||
        !architectures.length ||
        architectures.some((arch) => typeof arch !== 'string')
      ) {
        throw new Error(`Invalid variant ${major}/${variant}`);
      }
      const dockerfile = await readFile(
        join(directory, major, variant, 'Dockerfile'),
        'utf8',
      );
      const versions = [
        ...dockerfile.matchAll(/^ENV NODE_VERSION=(\S+)[ \t]*\r?$/gm),
      ];
      if (versions.length !== 1) {
        throw new Error(
          `Invalid NODE_VERSION in ${major}/${variant}/Dockerfile`,
        );
      }
      stanzas.push(
        `Tags: ${versions[0][1]}-${variant}\nArchitectures: ${architectures.join(', ')}\nDirectory: ${major}/${variant}`,
      );
    }
  }
  return parseManifest(stanzas.join('\n\n'));
}

async function request(url, fetchImpl) {
  return fetchImpl(url, { signal: AbortSignal.timeout(20000) });
}

export async function checkTag(entry, fetchImpl = fetch) {
  const response = await request(`${hubUrl}/${entry.tag}`, fetchImpl);
  if (response.status === 404) {
    return { tag: entry.tag, missing: entry.architectures };
  }
  if (!response.ok) {
    throw new Error(`Docker Hub returned HTTP ${response.status}`);
  }

  const data = await response.json();
  if (
    typeof data.tag_status !== 'string' ||
    !Array.isArray(data.images) ||
    data.images.some(
      (image) =>
        !image ||
        typeof image.os !== 'string' ||
        typeof image.architecture !== 'string' ||
        typeof image.status !== 'string' ||
        (image.variant != null && typeof image.variant !== 'string'),
    )
  ) {
    throw new Error('Docker Hub returned invalid image metadata');
  }

  const missing = entry.architectures.filter((arch) => {
    const [architecture, variant] = platforms[arch];
    return (
      data.tag_status !== 'active' ||
      !data.images.some(
        (image) =>
          image.status === 'active' &&
          image.os === 'linux' &&
          image.architecture === architecture &&
          (!variant ||
            image.variant === variant ||
            (arch === 'arm64v8' && !image.variant)),
      )
    );
  });
  return { tag: entry.tag, missing };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args[0]?.startsWith('-') && args[0] !== '--local')) {
    throw new Error(
      'Usage: node check-image-availability.mjs [--local | manifest-file]',
    );
  }

  let entries;
  if (args[0] === '--local') {
    entries = await localEntries(process.cwd());
  } else if (args[0]) {
    entries = parseManifest(await readFile(args[0], 'utf8'));
  } else {
    const response = await request(manifestUrl, fetch);
    if (!response.ok) {
      throw new Error(`Official manifest returned HTTP ${response.status}`);
    }
    entries = parseManifest(await response.text());
  }

  let incomplete = 0;
  let errors = 0;
  for (const entry of entries) {
    try {
      const { tag, missing } = await checkTag(entry);
      if (missing.length) {
        incomplete++;
        const available = entry.architectures.filter(
          (arch) => !missing.includes(arch),
        );
        console.log(
          `INCOMPLETE node:${tag}: ${available.length ? `available: ${available.join(', ')}; ` : ''}missing: ${missing.join(', ')}`,
        );
      } else {
        console.log(
          `OK      node:${tag}: all images available (${entry.architectures.join(', ')})`,
        );
      }
    } catch (error) {
      errors++;
      console.error(`ERROR   node:${entry.tag}: ${error.message}`);
    }
  }
  console.log(
    `Checked ${entries.length} pinned tags: ${incomplete} incomplete, ${errors} errors.`,
  );
  if (incomplete || errors) process.exitCode = 1;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
