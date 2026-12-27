# Media Arrange (macOS Desktop App)

A macOS Electron desktop app that copies photos and videos from a source folder to a target folder, renaming each file using its capture timestamp without modifying originals.

- Images: `PHOTO_YYYYMMDDHHMMSS.ext`
- Videos: `VIDEO_YYYYMMDDHHMMSS.ext`
- Duplicate timestamps: `_01`, `_02`, …
- Preserves original extensions and subfolder structure
- Writes `media_renamer.log` in the target folder after copying

## Features

- Source and target folder pickers with drag-and-drop and live validation (prevents selecting the target inside or equal to the source folder)
- Three live scrollable panels:
  1. **Source Folder Files** — every discovered file with type hint, subfolder, and size
  2. **Converted Files** — original path → timestamped filename, capture date, and metadata source
  3. **Failed Files** — categorized into Errors, No Date, and Not Media with Retry and CSV export
- **Preview** (dry run) and **Arrange & Copy** (with confirmation dialog)
- Batched ExifTool metadata reading for fast processing, graceful per-file fallback on corrupt files, and full cancellation support
- Optional fallback to macOS file creation date when metadata date is unavailable
- Click any item to reveal it in Finder
- Native light/dark mode support

## Prerequisites

- **ExifTool** (required to read image/video metadata):
  ```bash
  brew install exiftool
  ```
- **Node.js** 18+ (only needed to run from source or rebuild)

## Run from Source

```bash
npm install
npm start
```

## Run Tests

```bash
npm test
```

## Build macOS App (`.app`, `.dmg`)

```bash
npm run pack:mac   # Builds dist/mac-arm64/Media Arrange.app
npm run dist:mac   # Builds DMG installer in dist/ (and removes unpacked dist/mac-arm64/)
```
