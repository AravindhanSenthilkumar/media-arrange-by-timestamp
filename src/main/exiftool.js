'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');

const COMMON_EXIFTOOL_PATHS = [
  '/opt/homebrew/bin/exiftool',
  '/usr/local/bin/exiftool',
  '/opt/local/bin/exiftool',
  '/usr/bin/exiftool',
];

const METADATA_TAGS = [
  '-MIMEType',
  '-DateTimeOriginal',
  '-SubSecDateTimeOriginal',
  '-CreateDate',
  '-DateTimeCreated',
  '-MediaCreateDate',
  '-TrackCreateDate',
  '-ContentCreateDate',
  '-ModifyDate',
  '-FileType',
  '-ImageWidth',
  '-ImageHeight',
  '-Error',
  '-Warning',
];

function buildAugmentedPath() {
  const current = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const extras = ['/opt/homebrew/bin', '/usr/local/bin', '/opt/local/bin'];
  for (const dir of extras) {
    if (!current.includes(dir)) {
      current.push(dir);
    }
  }
  return current.join(path.delimiter);
}

async function isExecutable(filePath) {
  try {
    await fsp.access(filePath, fs.constants.X_OK);
    const stat = await fsp.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

async function findExecutableInPath(binaryName) {
  const dirs = buildAugmentedPath().split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, binaryName);
    if (await isExecutable(candidate)) {
      return candidate;
    }
  }
  return null;
}

function execFilePromise(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      args,
      {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, PATH: buildAugmentedPath() },
        signal: options.signal,
        timeout: options.timeout ?? 120000,
      },
      (error, stdout, stderr) => {
        if (error) {
          error.stdout = stdout;
          error.stderr = stderr;
          reject(error);
          return;
        }
        resolve({ stdout, stderr });
      }
    );
    if (options.onSpawn) {
      options.onSpawn(child);
    }
  });
}

async function resolveExiftool() {
  for (const candidate of COMMON_EXIFTOOL_PATHS) {
    if (await isExecutable(candidate)) {
      return candidate;
    }
  }
  return findExecutableInPath('exiftool');
}

async function checkExiftool() {
  const executable = await resolveExiftool();
  if (!executable) {
    return {
      available: false,
      path: null,
      version: null,
      error: 'ExifTool was not found. Install it on macOS with: brew install exiftool',
    };
  }

  try {
    const { stdout } = await execFilePromise(executable, ['-ver'], { timeout: 10000 });
    return {
      available: true,
      path: executable,
      version: stdout.trim(),
      error: null,
    };
  } catch (err) {
    return {
      available: false,
      path: executable,
      version: null,
      error: `ExifTool could not be executed: ${err.message}`,
    };
  }
}

function parseJsonArraySafe(raw) {
  if (!raw || !raw.trim()) return [];
  const parsed = JSON.parse(raw);
  return Array.isArray(parsed) ? parsed : [];
}

function normalizeLookupKey(filePath) {
  const resolved = path.resolve(filePath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function recordToMetadataResult(record) {
  if (!record || typeof record !== 'object') {
    return { ok: false, metadata: null, error: 'ExifTool returned no metadata for this file.' };
  }
  if (record.Error) {
    return { ok: false, metadata: record, error: String(record.Error) };
  }
  return { ok: true, metadata: record, error: null };
}

/**
 * Reads metadata for a batch of files with a single ExifTool invocation.
 * Falls back gracefully to individual reads if ExifTool returns malformed output
 * or fails for the batch.
 */
async function readMetadataBatch(exiftoolPath, filePaths, options = {}) {
  const results = new Map();
  if (!filePaths.length) return results;

  const { signal, onSpawn } = options;
  const args = ['-j', '-q', '-q', ...METADATA_TAGS, '-charset', 'filename=UTF8', '--', ...filePaths];

  try {
    const { stdout } = await execFilePromise(exiftoolPath, args, { signal, onSpawn, timeout: 120000 });
    const records = parseJsonArraySafe(stdout);
    for (const record of records) {
      if (record && record.SourceFile) {
        results.set(normalizeLookupKey(record.SourceFile), recordToMetadataResult(record));
      }
    }
  } catch (err) {
    if (err.name === 'AbortError' || signal?.aborted) {
      throw Object.assign(new Error('Operation cancelled'), { code: 'CANCELLED' });
    }

    // ExifTool returns exit code 1 if any file in the batch had a read error,
    // while still emitting valid JSON on stdout for all readable files.
    if (err.stdout) {
      try {
        const records = parseJsonArraySafe(err.stdout);
        for (const record of records) {
          if (record && record.SourceFile) {
            results.set(normalizeLookupKey(record.SourceFile), recordToMetadataResult(record));
          }
        }
      } catch {
        // Fall through to per-file retry below.
      }
    }
  }

  // Retry any file missing from the batch output individually so one bad file
  // never causes healthy siblings to fail.
  const missing = filePaths.filter((filePath) => !results.has(normalizeLookupKey(filePath)));
  for (const filePath of missing) {
    if (signal?.aborted) {
      throw Object.assign(new Error('Operation cancelled'), { code: 'CANCELLED' });
    }
    const single = await readSingleMetadata(exiftoolPath, filePath, { signal, onSpawn });
    results.set(normalizeLookupKey(filePath), single);
  }

  return results;
}

async function readSingleMetadata(exiftoolPath, filePath, options = {}) {
  const { signal, onSpawn } = options;
  const args = ['-j', '-q', ...METADATA_TAGS, '-charset', 'filename=UTF8', '--', filePath];

  try {
    const { stdout } = await execFilePromise(exiftoolPath, args, { signal, onSpawn, timeout: 30000 });
    const records = parseJsonArraySafe(stdout);
    if (!records.length) {
      return { ok: false, metadata: null, error: 'ExifTool returned no metadata for this file.' };
    }
    return recordToMetadataResult(records[0]);
  } catch (err) {
    if (err.name === 'AbortError' || signal?.aborted) {
      throw Object.assign(new Error('Operation cancelled'), { code: 'CANCELLED' });
    }
    if (err.stdout) {
      try {
        const records = parseJsonArraySafe(err.stdout);
        if (records.length) {
          return recordToMetadataResult(records[0]);
        }
      } catch {
        // Ignore JSON parse error and report stderr below.
      }
    }
    const stderrText = (err.stderr || '').trim();
    const message = stderrText ? stderrText.split('\n')[0] : err.message || 'Failed to read metadata.';
    return { ok: false, metadata: null, error: message };
  }
}

module.exports = {
  buildAugmentedPath,
  resolveExiftool,
  checkExiftool,
  readMetadataBatch,
  readSingleMetadata,
  normalizeLookupKey,
};
