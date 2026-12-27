'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const {
  parseMetadataDate,
  getCaptureDatetime,
  generateBaseName,
  validateFolders,
  findAvailableFilename,
  scanSourceFolder,
  processMediaFiles,
} = require('../src/main/engine');
const { checkExiftool } = require('../src/main/exiftool');

test('parseMetadataDate handles EXIF, timezone, and ISO formats and rejects invalid dates', () => {
  const exif = parseMetadataDate('2026:01:25 14:56:21');
  assert.ok(exif instanceof Date);
  assert.equal(generateBaseName(exif, 'image'), 'PHOTO_20260125145621');

  const withTz = parseMetadataDate('2026:01:25 14:56:21+05:30');
  assert.ok(withTz instanceof Date);
  assert.equal(generateBaseName(withTz, 'video'), 'VIDEO_20260125145621');

  const iso = parseMetadataDate('2026-03-09T08:04:02');
  assert.ok(iso instanceof Date);
  assert.equal(generateBaseName(iso, 'image'), 'PHOTO_20260309080402');

  assert.equal(parseMetadataDate('0000:00:00 00:00:00'), null);
  assert.equal(parseMetadataDate('2026:02:30 12:00:00'), null);
  assert.equal(parseMetadataDate('2026:01:25T14:56:21'), null);
  assert.equal(parseMetadataDate('2026-01:25 14:56:21'), null);
  assert.equal(parseMetadataDate(''), null);
  assert.equal(parseMetadataDate(null), null);
});

test('getCaptureDatetime uses proper priority order for images vs videos', () => {
  const img = getCaptureDatetime(
    {
      ModifyDate: '2026:01:01 10:00:00',
      CreateDate: '2026:01:02 10:00:00',
      DateTimeOriginal: '2026:01:03 10:00:00',
    },
    'image'
  );
  assert.equal(img.dateSource, 'DateTimeOriginal');
  assert.equal(generateBaseName(img.date, 'image'), 'PHOTO_20260103100000');

  const vid = getCaptureDatetime(
    {
      DateTimeOriginal: '2026:02:01 11:00:00',
      CreateDate: '2026:02:02 11:00:00',
    },
    'video'
  );
  assert.equal(vid.dateSource, 'CreateDate');
  assert.equal(generateBaseName(vid.date, 'video'), 'VIDEO_20260202110000');
});

test('validateFolders rejects target same as or inside source', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'media-arrange-val-'));
  try {
    const src = path.join(tmp, 'src');
    const nested = path.join(src, 'out');
    const sibling = path.join(tmp, 'out');
    await fs.mkdir(src, { recursive: true });

    const same = await validateFolders(src, src, { requireTarget: true });
    assert.equal(same.valid, false);

    const inside = await validateFolders(src, nested, { requireTarget: true });
    assert.equal(inside.valid, false);

    const valid = await validateFolders(src, sibling, { requireTarget: true });
    assert.equal(valid.valid, true);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('findAvailableFilename appends _01, _02 for duplicate timestamps', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'media-arrange-dup-'));
  try {
    const reserved = new Set();
    const first = await findAvailableFilename(tmp, 'PHOTO_20260125145621', '.JPG', reserved);
    const second = await findAvailableFilename(tmp, 'PHOTO_20260125145621', '.JPG', reserved);
    const third = await findAvailableFilename(tmp, 'PHOTO_20260125145621', '.JPG', reserved);

    assert.equal(path.basename(first), 'PHOTO_20260125145621.JPG');
    assert.equal(path.basename(second), 'PHOTO_20260125145621_01.JPG');
    assert.equal(path.basename(third), 'PHOTO_20260125145621_02.JPG');
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('end-to-end scan, preview, and copy workflow with ExifTool', async (t) => {
  const exif = await checkExiftool();
  if (!exif.available) {
    t.skip('ExifTool not installed');
    return;
  }

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'media-arrange-e2e-'));
  try {
    const src = path.join(tmp, 'source');
    const nested = path.join(src, 'trip');
    const target = path.join(tmp, 'target');
    await fs.mkdir(nested, { recursive: true });

    // Minimal valid 1x1 PNG buffer
    const pngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';
    const png1 = path.join(src, 'IMG_001.PNG');
    const png2 = path.join(src, 'IMG_002.PNG');
    const png3 = path.join(nested, 'IMG_003.PNG');
    const txt = path.join(src, 'notes.txt');
    const corrupt = path.join(src, 'broken.jpg');
    const empty = path.join(src, 'empty.jpg');
    const dsStore = path.join(src, '.DS_Store');
    const fileLink = path.join(src, 'link_to_img1.PNG');
    const brokenLink = path.join(src, 'broken_link.PNG');
    const dirLink = path.join(src, 'dir_link');

    await fs.writeFile(png1, Buffer.from(pngBase64, 'base64'));
    await fs.writeFile(png2, Buffer.from(pngBase64, 'base64'));
    await fs.writeFile(png3, Buffer.from(pngBase64, 'base64'));
    await fs.writeFile(txt, 'hello world');
    await fs.writeFile(corrupt, Buffer.from([0xFF, 0xD8, 0x00, 0x01, 0x02, 0x03]));
    await fs.writeFile(empty, Buffer.alloc(0));
    await fs.writeFile(dsStore, 'ignored');
    await fs.symlink(png1, fileLink);
    await fs.symlink(path.join(src, 'does_not_exist.png'), brokenLink);
    await fs.symlink(nested, dirLink);

    // Stamp EXIF dates on png1 and png2 (duplicate timestamp!) and leave png3 without metadata date.
    execFileSync(exif.path, ['-overwrite_original', '-DateTimeOriginal=2026:01:25 14:56:21', png1]);
    execFileSync(exif.path, ['-overwrite_original', '-DateTimeOriginal=2026:01:25 14:56:21', png2]);

    const scan = await scanSourceFolder(src);
    assert.equal(scan.files.length, 7); // png1, png2, png3, link_to_img1, txt, broken, empty (.DS_Store & dir_link ignored)
    assert.equal(scan.scanErrors.length, 1); // broken_link
    assert.equal(scan.scanErrors[0].category, 'scan_error');

    // Dry run without creation fallback: png3 -> no_date, txt -> not_media, broken/empty -> metadata_error, brokenLink -> scan_error
    const previewEvents = [];
    const preview = await processMediaFiles({
      sourcePath: src,
      targetPath: target,
      useCreationFallback: false,
      dryRun: true,
      onEvent: (e) => previewEvents.push(e),
    });

    // Dry run must NOT create target directory
    await assert.rejects(() => fs.stat(target));

    assert.equal(preview.convertedItems.length, 3); // png1, png2, link_to_img1 (duplicate timestamp)
    assert.equal(preview.failedItems.length, 4); // png3 (no_date), txt (not_media), broken (metadata_error), empty (metadata_error)
    assert.equal(preview.noDateCount, 1);
    assert.equal(preview.skippedNotMedia, 1);
    assert.equal(preview.errorCount, 2);

    const brokenFail = preview.failedItems.find((i) => i.fileName === 'broken.jpg');
    assert.equal(brokenFail?.category, 'metadata_error');
    assert.match(brokenFail?.reason || '', /format error/i);

    const emptyFail = preview.failedItems.find((i) => i.fileName === 'empty.jpg');
    assert.equal(emptyFail?.category, 'metadata_error');
    assert.match(emptyFail?.reason || '', /empty/i);

    const txtFail = preview.failedItems.find((i) => i.fileName === 'notes.txt');
    assert.equal(txtFail?.category, 'not_media');

    const previewNames = preview.convertedItems.map((i) => i.destinationName).sort();
    assert.deepEqual(previewNames, [
      'PHOTO_20260125145621.PNG',
      'PHOTO_20260125145621_01.PNG',
      'PHOTO_20260125145621_02.PNG',
    ]);

    // Real copy WITH creation fallback: all 4 PNGs copied, txt (not_media) + broken/empty (metadata_error) fail
    const result = await processMediaFiles({
      sourcePath: src,
      targetPath: target,
      useCreationFallback: true,
      dryRun: false,
    });

    assert.equal(result.convertedItems.length, 4);
    assert.equal(result.failedItems.length, 3);
    assert.equal(result.errorCount, 2);
    assert.equal(result.skippedNotMedia, 1);
    assert.ok(result.logFile);

    // Originals remain untouched
    assert.equal((await fs.stat(png1)).isFile(), true);
    assert.equal((await fs.stat(png2)).isFile(), true);
    assert.equal((await fs.stat(png3)).isFile(), true);

    // Copied files exist in preserved structure
    const realPng3 = await fs.realpath(png3);
    const nestedCopied = result.convertedItems.find((i) => i.sourcePath === realPng3);
    assert.ok(nestedCopied, 'Expected nested PNG to be copied');
    assert.ok(nestedCopied.destinationRelative.startsWith(`trip${path.sep}`));
    assert.equal((await fs.stat(nestedCopied.destinationPath)).isFile(), true);

    // Log exists and uses local ISO format (no trailing UTC Z)
    const logContent = await fs.readFile(result.logFile, 'utf8');
    assert.match(logContent, /PHOTO_20260125145621\.PNG/);
    assert.match(logContent, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3} \| /m);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
