'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const {
  checkExiftool,
  readMetadataBatch,
  normalizeLookupKey,
} = require('./exiftool');

const PHOTO_PREFIX = 'PHOTO';
const VIDEO_PREFIX = 'VIDEO';

const IGNORED_NAMES = new Set([
  '.DS_Store',
  'Thumbs.db',
]);

const IGNORED_DIRECTORIES = new Set([
  '.git',
  '.svn',
  '__pycache__',
]);

const IMAGE_DATE_FIELDS = [
  'DateTimeOriginal',
  'SubSecDateTimeOriginal',
  'CreateDate',
  'DateTimeCreated',
  'ModifyDate',
];

const VIDEO_DATE_FIELDS = [
  'CreateDate',
  'MediaCreateDate',
  'TrackCreateDate',
  'ContentCreateDate',
  'DateTimeOriginal',
  'ModifyDate',
];

const BATCH_SIZE = 50;

/**
 * Safely resolves a path even if leaf directories do not yet exist.
 */
async function resolvePathSafely(inputPath) {
  const expanded = inputPath.startsWith('~/')
    ? path.join(require('node:os').homedir(), inputPath.slice(2))
    : inputPath === '~'
      ? require('node:os').homedir()
      : inputPath;

  const absolute = path.resolve(expanded);
  const missingSegments = [];
  let cursor = absolute;

  while (true) {
    try {
      const real = await fsp.realpath(cursor);
      return missingSegments.length
        ? path.join(real, ...missingSegments.reverse())
        : real;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return absolute;
      }
      missingSegments.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function isSameOrInside(parentDir, candidateDir) {
  const rel = path.relative(parentDir, candidateDir);
  if (rel === '') return true;
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

async function validateFolders(sourceRaw, targetRaw, options = {}) {
  const { requireTarget = true } = options;
  const errors = [];

  if (!sourceRaw || !String(sourceRaw).trim()) {
    return { valid: false, error: 'Please choose a source folder.' };
  }

  let sourcePath;
  try {
    sourcePath = await resolvePathSafely(String(sourceRaw).trim());
  } catch (err) {
    return { valid: false, error: `Invalid source path: ${err.message}` };
  }

  try {
    const stat = await fsp.stat(sourcePath);
    if (!stat.isDirectory()) {
      return { valid: false, error: 'Source path is not a folder.' };
    }
    await fsp.access(sourcePath, fs.constants.R_OK);
  } catch (err) {
    return { valid: false, error: `Source folder is not accessible: ${err.message}` };
  }

  let targetPath = null;
  if (targetRaw && String(targetRaw).trim()) {
    try {
      targetPath = await resolvePathSafely(String(targetRaw).trim());
    } catch (err) {
      return { valid: false, error: `Invalid target path: ${err.message}` };
    }

    try {
      const targetStat = await fsp.stat(targetPath);
      if (!targetStat.isDirectory()) {
        return { valid: false, error: 'Target path exists and is not a folder.' };
      }
    } catch (err) {
      if (err.code !== 'ENOENT') {
        return { valid: false, error: `Target folder is not accessible: ${err.message}` };
      }
    }

    if (isSameOrInside(sourcePath, targetPath)) {
      return {
        valid: false,
        error: 'Target folder cannot be the same as or inside the source folder.',
      };
    }
  } else if (requireTarget) {
    errors.push('Please choose a target folder.');
  }

  if (errors.length) {
    return { valid: false, error: errors[0] };
  }

  return {
    valid: true,
    sourcePath,
    targetPath,
    error: null,
  };
}

function getMediaType(metadata) {
  if (!metadata) return null;
  const mimeType = String(metadata.MIMEType || '').toLowerCase();
  if (mimeType.startsWith('image/')) return 'image';
  if (mimeType.startsWith('video/')) return 'video';
  return null;
}

function isValidCalendarDate(year, month, day, hour, minute, second) {
  if (year < 1900 || year > 2199) return false;
  if (month < 1 || month > 12) return false;
  if (day < 1 || day > 31) return false;
  if (hour < 0 || hour > 23) return false;
  if (minute < 0 || minute > 59) return false;
  if (second < 0 || second > 59) return false;

  const date = new Date(year, month - 1, day, hour, minute, second);
  return (
    date.getFullYear() === year &&
    date.getMonth() === month - 1 &&
    date.getDate() === day &&
    date.getHours() === hour &&
    date.getMinutes() === minute &&
    date.getSeconds() === second
  );
}

/**
 * Parses ExifTool date strings into local wall-clock parts to preserve
 * exact camera timestamp formatting matching image-video-arrange.py.
 */
function parseMetadataDate(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!text || text.length < 19) return null;

  const prefix = text.slice(0, 19);
  const exifMatch = prefix.match(/^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})$/);
  const isoMatch = exifMatch ? null : prefix.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/);
  const match = exifMatch || isoMatch;
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);

  if (!isValidCalendarDate(year, month, day, hour, minute, second)) {
    return null;
  }

  return new Date(year, month - 1, day, hour, minute, second);
}

function getCaptureDatetime(metadata, mediaType) {
  const fields = mediaType === 'image' ? IMAGE_DATE_FIELDS : VIDEO_DATE_FIELDS;
  for (const field of fields) {
    const parsed = parseMetadataDate(metadata?.[field]);
    if (parsed) {
      return { date: parsed, dateSource: field };
    }
  }
  return { date: null, dateSource: '' };
}

function getFileCreationDatetime(stat) {
  if (!stat) return null;
  // On macOS APFS/HFS+, birthtimeMs holds creation time; guard against epoch 0.
  const ms = stat.birthtimeMs && stat.birthtimeMs > 86400000 ? stat.birthtimeMs : 0;
  if (!ms) return null;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime()) || date.getFullYear() < 1971) return null;
  return date;
}

function pad2(num) {
  return String(num).padStart(2, '0');
}

function formatTimestampForFilename(date) {
  return (
    String(date.getFullYear()) +
    pad2(date.getMonth() + 1) +
    pad2(date.getDate()) +
    pad2(date.getHours()) +
    pad2(date.getMinutes()) +
    pad2(date.getSeconds())
  );
}

function formatDisplayDate(date) {
  if (!date) return '';
  return (
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ` +
    `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
  );
}

function formatLocalIsoTimestamp(date = new Date()) {
  const ms = String(date.getMilliseconds()).padStart(3, '0');
  return (
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T` +
    `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}.${ms}`
  );
}

function generateBaseName(captureDate, mediaType) {
  const prefix = mediaType === 'image' ? PHOTO_PREFIX : VIDEO_PREFIX;
  return `${prefix}_${formatTimestampForFilename(captureDate)}`;
}

async function fileExists(filePath) {
  try {
    await fsp.access(filePath, fs.constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function findAvailableFilename(directory, baseName, extension, reservedSet) {
  const firstCandidate = path.join(directory, `${baseName}${extension}`);
  const firstKey = firstCandidate.toLowerCase();
  if (!reservedSet.has(firstKey) && !(await fileExists(firstCandidate))) {
    reservedSet.add(firstKey);
    return firstCandidate;
  }

  let counter = 1;
  while (true) {
    const suffix = String(counter).padStart(2, '0');
    const candidate = path.join(directory, `${baseName}_${suffix}${extension}`);
    const key = candidate.toLowerCase();
    if (!reservedSet.has(key) && !(await fileExists(candidate))) {
      reservedSet.add(key);
      return candidate;
    }
    counter += 1;
  }
}

function classifyExtensionHint(fileName) {
  const ext = path.extname(fileName).toLowerCase();
  const imageExts = new Set([
    '.jpg', '.jpeg', '.png', '.heic', '.heif', '.gif', '.webp', '.tif', '.tiff',
    '.bmp', '.dng', '.raw', '.cr2', '.cr3', '.nef', '.arw', '.orf', '.rw2', '.avif',
  ]);
  const videoExts = new Set([
    '.mov', '.mp4', '.m4v', '.avi', '.mkv', '.wmv', '.flv', '.webm', '.mts', '.m2ts', '.3gp', '.mpg', '.mpeg',
  ]);
  if (imageExts.has(ext)) return 'image';
  if (videoExts.has(ext)) return 'video';
  return 'other';
}

/**
 * Recursively scans a source folder, collecting file descriptors and skipping
 * ignored OS/VCS files and directories.
 */
async function scanSourceFolder(sourceRaw, options = {}) {
  const { signal, onProgress } = options;
  const validation = await validateFolders(sourceRaw, null, { requireTarget: false });
  if (!validation.valid) {
    throw new Error(validation.error);
  }

  const sourcePath = validation.sourcePath;
  const files = [];
  const scanErrors = [];
  const stack = [sourcePath];

  while (stack.length > 0) {
    if (signal?.aborted) {
      throw Object.assign(new Error('Scan cancelled'), { code: 'CANCELLED' });
    }

    const currentDir = stack.pop();
    let entries;
    try {
      entries = await fsp.readdir(currentDir, { withFileTypes: true });
    } catch (err) {
      scanErrors.push({
        sourcePath: currentDir,
        fileName: path.basename(currentDir),
        relativePath: path.relative(sourcePath, currentDir) || '.',
        category: 'scan_error',
        reason: `Could not read folder: ${err.message}`,
      });
      continue;
    }

    // Sort deterministically for clean ordering in the UI.
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (IGNORED_DIRECTORIES.has(entry.name)) continue;
        stack.push(path.join(currentDir, entry.name));
        continue;
      }

      const isSymlink = entry.isSymbolicLink();
      if (!entry.isFile() && !isSymlink) continue;
      if (IGNORED_NAMES.has(entry.name)) continue;

      const fullPath = path.join(currentDir, entry.name);
      const relativePath = path.relative(sourcePath, fullPath);

      try {
        const stat = await fsp.stat(fullPath);
        if (!stat.isFile()) {
          // Skip symlinked directories to prevent infinite traversal loops.
          continue;
        }
        const birthtime = getFileCreationDatetime(stat);
        files.push({
          sourcePath: fullPath,
          fileName: entry.name,
          relativePath,
          relativeDir: path.dirname(relativePath) === '.' ? '' : path.dirname(relativePath),
          extension: path.extname(entry.name),
          sizeBytes: stat.size,
          birthtimeIso: birthtime ? birthtime.toISOString() : null,
          birthtimeMs: stat.birthtimeMs || 0,
          mtimeMs: stat.mtimeMs || 0,
          atimeMs: stat.atimeMs || 0,
          typeHint: classifyExtensionHint(entry.name),
        });
      } catch (err) {
        scanErrors.push({
          sourcePath: fullPath,
          fileName: entry.name,
          relativePath,
          category: 'scan_error',
          reason: isSymlink
            ? `Broken or inaccessible symlink: ${err.message}`
            : `Could not inspect file: ${err.message}`,
        });
      }

      if (onProgress && (files.length % 50 === 0 || files.length === 1)) {
        onProgress({ scanned: files.length });
      }
    }
  }

  // Final deterministic sort by relative path.
  files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));

  if (onProgress) {
    onProgress({ scanned: files.length });
  }

  return {
    sourcePath,
    files,
    scanErrors,
  };
}

/**
 * Copies a file without overwriting existing files and preserves timestamps.
 */
async function copyFilePreserveTimestamps(sourcePath, destinationPath) {
  await fsp.mkdir(path.dirname(destinationPath), { recursive: true });
  const stat = await fsp.stat(sourcePath);
  await fsp.copyFile(sourcePath, destinationPath, fs.constants.COPYFILE_EXCL);
  try {
    await fsp.utimes(destinationPath, stat.atime, stat.mtime);
  } catch {
    // Non-fatal on filesystems that disallow utimes adjustments.
  }
}

async function appendLogEntries(targetPath, entries) {
  if (!entries.length) return null;
  const logFile = path.join(targetPath, 'media_renamer.log');
  await fsp.mkdir(targetPath, { recursive: true });
  await fsp.appendFile(logFile, `${entries.join('\n')}\n`, 'utf8');
  return logFile;
}

/**
 * Runs the full analyze + (optional) copy workflow with live progress callbacks.
 */
async function processMediaFiles(params) {
  const {
    sourcePath: sourceRaw,
    targetPath: targetRaw,
    useCreationFallback = true,
    dryRun = false,
    onlyFiles = null,
    signal,
    onEvent,
    onSpawn,
  } = params;

  const emit = (payload) => {
    if (typeof onEvent === 'function') onEvent(payload);
  };

  const validation = await validateFolders(sourceRaw, targetRaw, { requireTarget: true });
  if (!validation.valid) {
    throw new Error(validation.error);
  }

  const exifStatus = await checkExiftool();
  if (!exifStatus.available) {
    throw new Error(exifStatus.error);
  }

  const { sourcePath, targetPath } = validation;

  let filesToProcess;
  if (Array.isArray(onlyFiles) && onlyFiles.length > 0) {
    filesToProcess = onlyFiles;
  } else {
    emit({ type: 'phase', phase: 'scanning', message: 'Scanning source folder…' });
    const scanResult = await scanSourceFolder(sourcePath, {
      signal,
      onProgress: ({ scanned }) => {
        emit({ type: 'scan-progress', scanned });
      },
    });
    filesToProcess = scanResult.files;
    for (const scanErr of scanResult.scanErrors) {
      emit({ type: 'failed-item', item: scanErr });
    }
    emit({
      type: 'scan-complete',
      sourcePath,
      files: filesToProcess,
      scanErrorCount: scanResult.scanErrors.length,
    });
  }

  const total = filesToProcess.length;
  const reservedPaths = new Set();
  const convertedItems = [];
  const failedItems = [];
  const logEntries = [];
  let photoCount = 0;
  let videoCount = 0;
  let skippedNotMedia = 0;
  let noDateCount = 0;
  let errorCount = 0;
  let processed = 0;

  if (total === 0) {
    emit({
      type: 'complete',
      dryRun,
      total: 0,
      converted: 0,
      failed: 0,
      photoCount: 0,
      videoCount: 0,
      skippedNotMedia: 0,
      noDateCount: 0,
      errorCount: 0,
      logFile: null,
      targetPath,
      sourcePath,
    });
    return {
      convertedItems,
      failedItems,
      logFile: null,
      photoCount,
      videoCount,
      skippedNotMedia,
      noDateCount,
      errorCount,
    };
  }

  emit({
    type: 'phase',
    phase: dryRun ? 'analyzing' : 'processing',
    message: dryRun ? 'Analyzing metadata (preview)…' : 'Analyzing metadata and copying files…',
    total,
  });

  // Process in batches for high ExifTool throughput while streaming results live.
  for (let start = 0; start < total; start += BATCH_SIZE) {
    if (signal?.aborted) {
      throw Object.assign(new Error('Operation cancelled'), { code: 'CANCELLED' });
    }

    const chunk = filesToProcess.slice(start, start + BATCH_SIZE);
    const chunkPaths = chunk.map((f) => f.sourcePath);
    const metadataMap = await readMetadataBatch(exifStatus.path, chunkPaths, { signal, onSpawn });

    const convertedBatch = [];
    const failedBatch = [];

    for (const fileInfo of chunk) {
      if (signal?.aborted) {
        throw Object.assign(new Error('Operation cancelled'), { code: 'CANCELLED' });
      }

      processed += 1;
      const metaEntry = metadataMap.get(normalizeLookupKey(fileInfo.sourcePath));

      if (!metaEntry || !metaEntry.ok || !metaEntry.metadata) {
        errorCount += 1;
        const item = {
          sourcePath: fileInfo.sourcePath,
          fileName: fileInfo.fileName,
          relativePath: fileInfo.relativePath,
          category: 'metadata_error',
          reason: metaEntry?.error || 'Could not read metadata with ExifTool.',
        };
        failedItems.push(item);
        failedBatch.push(item);
        continue;
      }

      const metadata = metaEntry.metadata;
      const mediaType = getMediaType(metadata);

      if (!mediaType) {
        skippedNotMedia += 1;
        const mime = metadata.MIMEType ? ` (${metadata.MIMEType})` : '';
        const item = {
          sourcePath: fileInfo.sourcePath,
          fileName: fileInfo.fileName,
          relativePath: fileInfo.relativePath,
          category: 'not_media',
          reason: `Unsupported non-media file${mime}.`,
        };
        failedItems.push(item);
        failedBatch.push(item);
        continue;
      }

      let { date: captureDate, dateSource } = getCaptureDatetime(metadata, mediaType);

      if (!captureDate) {
        if (!useCreationFallback) {
          noDateCount += 1;
          const item = {
            sourcePath: fileInfo.sourcePath,
            fileName: fileInfo.fileName,
            relativePath: fileInfo.relativePath,
            category: 'no_date',
            reason: 'No capture date found in metadata (fallback disabled).',
          };
          failedItems.push(item);
          failedBatch.push(item);
          continue;
        }

        let stat;
        try {
          stat = await fsp.stat(fileInfo.sourcePath);
        } catch (err) {
          errorCount += 1;
          const item = {
            sourcePath: fileInfo.sourcePath,
            fileName: fileInfo.fileName,
            relativePath: fileInfo.relativePath,
            category: 'copy_error',
            reason: `Could not stat file for creation date fallback: ${err.message}`,
          };
          failedItems.push(item);
          failedBatch.push(item);
          continue;
        }

        captureDate = getFileCreationDatetime(stat);
        dateSource = 'file_creation_date';
      }

      if (!captureDate) {
        noDateCount += 1;
        const item = {
          sourcePath: fileInfo.sourcePath,
          fileName: fileInfo.fileName,
          relativePath: fileInfo.relativePath,
          category: 'no_date',
          reason: 'No capture date in metadata or file creation timestamp.',
        };
        failedItems.push(item);
        failedBatch.push(item);
        continue;
      }

      const relDir = path.dirname(path.relative(sourcePath, fileInfo.sourcePath));
      const destinationDir = relDir === '.' ? targetPath : path.join(targetPath, relDir);
      const baseName = generateBaseName(captureDate, mediaType);
      const destinationPath = await findAvailableFilename(
        destinationDir,
        baseName,
        fileInfo.extension,
        reservedPaths
      );
      const destinationName = path.basename(destinationPath);
      const destinationRelative = path.relative(targetPath, destinationPath);

      if (!dryRun) {
        try {
          await copyFilePreserveTimestamps(fileInfo.sourcePath, destinationPath);
          logEntries.push(
            `${formatLocalIsoTimestamp()} | ${fileInfo.sourcePath} -> ${destinationPath} | ${mediaType} | ${dateSource}`
          );
        } catch (err) {
          errorCount += 1;
          const item = {
            sourcePath: fileInfo.sourcePath,
            fileName: fileInfo.fileName,
            relativePath: fileInfo.relativePath,
            category: 'copy_error',
            reason: `Copy failed: ${err.message}`,
          };
          failedItems.push(item);
          failedBatch.push(item);
          continue;
        }
      }

      if (mediaType === 'image') photoCount += 1;
      else videoCount += 1;

      const converted = {
        sourcePath: fileInfo.sourcePath,
        fileName: fileInfo.fileName,
        relativePath: fileInfo.relativePath,
        destinationPath,
        destinationName,
        destinationRelative,
        mediaType,
        captureDate: formatDisplayDate(captureDate),
        dateSource,
        mode: dryRun ? 'preview' : 'copied',
        sizeBytes: fileInfo.sizeBytes,
      };
      convertedItems.push(converted);
      convertedBatch.push(converted);
    }

    emit({
      type: 'batch-update',
      processed,
      total,
      convertedBatch,
      failedBatch,
      photoCount,
      videoCount,
      skippedNotMedia,
      noDateCount,
      errorCount,
    });
  }

  let logFile = null;
  if (!dryRun && logEntries.length > 0) {
    try {
      logFile = await appendLogEntries(targetPath, logEntries);
    } catch (err) {
      emit({
        type: 'warning',
        message: `Files copied, but could not write media_renamer.log: ${err.message}`,
      });
    }
  }

  emit({
    type: 'complete',
    dryRun,
    total,
    converted: convertedItems.length,
    failed: failedItems.length,
    photoCount,
    videoCount,
    skippedNotMedia,
    noDateCount,
    errorCount,
    logFile,
    targetPath,
    sourcePath,
  });

  return {
    convertedItems,
    failedItems,
    logFile,
    photoCount,
    videoCount,
    skippedNotMedia,
    noDateCount,
    errorCount,
  };
}

module.exports = {
  PHOTO_PREFIX,
  VIDEO_PREFIX,
  IGNORED_NAMES,
  IGNORED_DIRECTORIES,
  resolvePathSafely,
  isSameOrInside,
  validateFolders,
  getMediaType,
  parseMetadataDate,
  getCaptureDatetime,
  getFileCreationDatetime,
  formatTimestampForFilename,
  formatDisplayDate,
  generateBaseName,
  findAvailableFilename,
  classifyExtensionHint,
  scanSourceFolder,
  processMediaFiles,
};
