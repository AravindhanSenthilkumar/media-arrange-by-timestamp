#!/usr/bin/env python3

"""
PHOTO / VIDEO METADATA RENAMER

Reads all image and video files from a SOURCE folder,
extracts their capture date/time from metadata using ExifTool,
and copies them to a separate OUTPUT folder.

Images:
    PHOTO_YYYYMMDDHHMMSS.extension

Videos:
    VIDEO_YYYYMMDDHHMMSS.extension

Examples:

    IMG_1234.HEIC
        ->
    PHOTO_20260125145621.HEIC

    DSC001.JPG
        ->
    PHOTO_20260125150032.JPG

    IMG_0001.MOV
        ->
    VIDEO_20260125152210.MOV

Duplicate timestamps:

    PHOTO_20260125145621.HEIC
    PHOTO_20260125145621_01.HEIC
    PHOTO_20260125145621_02.HEIC

IMPORTANT:
- Original files are NEVER modified.
- Files are COPIED to the output folder.
- Original extension is preserved.
- Original folder structure is preserved.
- Uses ExifTool for metadata.
- Supports any image/video format recognized by ExifTool.
"""

from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
from datetime import datetime
from pathlib import Path


# ============================================================
# CONFIGURATION
# ============================================================

PHOTO_PREFIX = "PHOTO"
VIDEO_PREFIX = "VIDEO"

IGNORED_NAMES = {
    ".DS_Store",
    "Thumbs.db",
}

IGNORED_DIRECTORIES = {
    ".git",
    ".svn",
    "__pycache__",
}


# ============================================================
# EXIFTOOL
# ============================================================

def check_exiftool() -> None:
    """Check whether ExifTool is installed."""

    if shutil.which("exiftool") is None:

        print()
        print("ERROR: ExifTool was not found.")
        print()
        print("Install it on macOS using:")
        print()
        print("    brew install exiftool")
        print()
        print("Then verify:")
        print()
        print("    exiftool -ver")
        print()

        sys.exit(1)


def read_metadata(file_path: Path) -> dict:
    """
    Read metadata from a file using ExifTool.
    """

    command = [
        "exiftool",
        "-j",
        str(file_path),
    ]

    try:

        result = subprocess.run(
            command,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            check=False,
        )

        if result.returncode != 0:
            return {}

        data = json.loads(result.stdout)

        if not data:
            return {}

        return data[0]

    except (
        subprocess.SubprocessError,
        json.JSONDecodeError,
    ):

        return {}


# ============================================================
# MEDIA DETECTION
# ============================================================

def get_media_type(metadata: dict) -> str | None:
    """
    Determine whether the file is an image or video.

    Returns:
        "image"
        "video"
        None
    """

    mime_type = str(
        metadata.get("MIMEType", "")
    ).lower()

    if mime_type.startswith("image/"):
        return "image"

    if mime_type.startswith("video/"):
        return "video"

    return None


# ============================================================
# DATE PARSING
# ============================================================

def parse_metadata_date(value) -> datetime | None:
    """
    Parse common ExifTool date formats.

    Examples:

        2026:01:25 14:56:21

        2026:01:25 14:56:21+05:30

        2026-01-25 14:56:21

        2026-01-25T14:56:21
    """

    if value is None:
        return None

    value = str(value).strip()

    if not value:
        return None

    # We only need second precision.
    # Filename format is YYYYMMDDHHMMSS.
    if len(value) >= 19:
        value = value[:19]

    # EXIF format:
    # YYYY:MM:DD HH:MM:SS

    if (
        len(value) >= 19
        and value[4] == ":"
        and value[7] == ":"
    ):

        try:

            return datetime.strptime(
                value[:19],
                "%Y:%m:%d %H:%M:%S",
            )

        except ValueError:
            pass

    # ISO format:
    # YYYY-MM-DD HH:MM:SS

    value = value.replace("T", " ")

    try:

        return datetime.strptime(
            value[:19],
            "%Y-%m-%d %H:%M:%S",
        )

    except ValueError:

        return None


# ============================================================
# CAPTURE DATE
# ============================================================

def get_capture_datetime(
    metadata: dict,
    media_type: str,
) -> tuple[datetime | None, str]:

    """
    Find the best capture date from metadata.

    Images prioritize DateTimeOriginal.

    Videos prioritize CreateDate / MediaCreateDate.
    """

    if media_type == "image":

        fields = [
            "DateTimeOriginal",
            "SubSecDateTimeOriginal",
            "CreateDate",
            "DateTimeCreated",
            "ModifyDate",
        ]

    else:

        fields = [
            "CreateDate",
            "MediaCreateDate",
            "TrackCreateDate",
            "ContentCreateDate",
            "DateTimeOriginal",
            "ModifyDate",
        ]

    for field in fields:

        value = metadata.get(field)

        capture_datetime = parse_metadata_date(
            value
        )

        if capture_datetime:

            return (
                capture_datetime,
                field,
            )

    return None, ""


# ============================================================
# FILE CREATION DATE FALLBACK
# ============================================================

def get_file_creation_datetime(
    file_path: Path,
) -> datetime | None:

    """
    Get macOS file creation date.

    This is only used when metadata doesn't contain
    a usable capture date.
    """

    try:

        timestamp = file_path.stat().st_birthtime

        return datetime.fromtimestamp(
            timestamp
        )

    except (
        AttributeError,
        OSError,
    ):

        return None


# ============================================================
# FILENAME
# ============================================================

def generate_base_name(
    capture_datetime: datetime,
    media_type: str,
) -> str:

    timestamp = capture_datetime.strftime(
        "%Y%m%d%H%M%S"
    )

    if media_type == "image":

        return f"{PHOTO_PREFIX}_{timestamp}"

    return f"{VIDEO_PREFIX}_{timestamp}"


# ============================================================
# DUPLICATE FILENAME HANDLING
# ============================================================

def find_available_filename(
    directory: Path,
    base_name: str,
    extension: str,
) -> Path:

    # First attempt:
    #
    # PHOTO_20260125145621.HEIC

    candidate = (
        directory
        / f"{base_name}{extension}"
    )

    if not candidate.exists():

        return candidate

    # Duplicate:
    #
    # PHOTO_20260125145621_01.HEIC
    #
    # PHOTO_20260125145621_02.HEIC

    counter = 1

    while True:

        candidate = (
            directory
            / f"{base_name}_{counter:02d}{extension}"
        )

        if not candidate.exists():

            return candidate

        counter += 1


# ============================================================
# SCAN FILES
# ============================================================

def scan_files(folder: Path):

    """
    Recursively scan all files.
    """

    for path in folder.rglob("*"):

        if not path.is_file():
            continue

        if path.name in IGNORED_NAMES:
            continue

        if any(
            directory in IGNORED_DIRECTORIES
            for directory in path.parts
        ):

            continue

        yield path


# ============================================================
# ANALYZE FILE
# ============================================================

def analyze_file(
    file_path: Path,
    source_folder: Path,
    output_folder: Path,
    use_creation_fallback: bool,
):

    metadata = read_metadata(
        file_path
    )

    if not metadata:

        return {
            "status": "metadata_error",
            "source": file_path,
        }

    media_type = get_media_type(
        metadata
    )

    if media_type is None:

        return {
            "status": "not_media",
            "source": file_path,
        }

    # --------------------------------------------------------
    # Find capture date
    # --------------------------------------------------------

    capture_datetime, date_source = (
        get_capture_datetime(
            metadata,
            media_type,
        )
    )

    # --------------------------------------------------------
    # Fallback
    # --------------------------------------------------------

    if capture_datetime is None:

        if not use_creation_fallback:

            return {
                "status": "no_date",
                "source": file_path,
            }

        capture_datetime = (
            get_file_creation_datetime(
                file_path
            )
        )

        date_source = "file_creation_date"

    if capture_datetime is None:

        return {
            "status": "no_date",
            "source": file_path,
        }

    # --------------------------------------------------------
    # Preserve source folder structure
    # --------------------------------------------------------

    relative_folder = (
        file_path.parent.relative_to(
            source_folder
        )
    )

    destination_directory = (
        output_folder
        / relative_folder
    )

    # --------------------------------------------------------
    # Preserve original extension
    # --------------------------------------------------------

    extension = file_path.suffix

    # --------------------------------------------------------
    # Generate filename
    # --------------------------------------------------------

    base_name = generate_base_name(
        capture_datetime,
        media_type,
    )

    destination_directory.mkdir(
        parents=True,
        exist_ok=True,
    )

    destination_file = (
        find_available_filename(
            destination_directory,
            base_name,
            extension,
        )
    )

    return {
        "status": "ready",
        "source": file_path,
        "destination": destination_file,
        "datetime": capture_datetime,
        "date_source": date_source,
        "media_type": media_type,
    }


# ============================================================
# MAIN
# ============================================================

def main():

    parser = argparse.ArgumentParser(
        description=(
            "Copy images/videos to another folder "
            "and rename them using capture date/time."
        )
    )

    parser.add_argument(
        "source",
        help="Source folder",
    )

    parser.add_argument(
        "output",
        help="Output folder",
    )

    parser.add_argument(
        "--execute",
        action="store_true",
        help=(
            "Actually copy files. "
            "Without this flag the program only previews."
        ),
    )

    parser.add_argument(
        "--no-fallback",
        action="store_true",
        help=(
            "Skip files when metadata capture date "
            "is unavailable."
        ),
    )

    args = parser.parse_args()

    # --------------------------------------------------------
    # Resolve folders
    # --------------------------------------------------------

    source_folder = (
        Path(args.source)
        .expanduser()
        .resolve()
    )

    output_folder = (
        Path(args.output)
        .expanduser()
        .resolve()
    )

    # --------------------------------------------------------
    # Validate source
    # --------------------------------------------------------

    if not source_folder.exists():

        print(
            f"\nERROR: Source folder does not exist:\n"
            f"{source_folder}\n"
        )

        sys.exit(1)

    if not source_folder.is_dir():

        print(
            f"\nERROR: Source is not a folder:\n"
            f"{source_folder}\n"
        )

        sys.exit(1)

    # --------------------------------------------------------
    # Prevent output inside source
    # --------------------------------------------------------

    try:

        output_folder.relative_to(
            source_folder
        )

        print()
        print(
            "ERROR: Output folder cannot be "
            "inside the source folder."
        )
        print()

        sys.exit(1)

    except ValueError:

        pass

    # --------------------------------------------------------
    # Check ExifTool
    # --------------------------------------------------------

    check_exiftool()

    # --------------------------------------------------------
    # Header
    # --------------------------------------------------------

    print()
    print("=" * 75)
    print("PHOTO / VIDEO METADATA RENAMER")
    print("=" * 75)

    print()
    print(f"SOURCE : {source_folder}")
    print(f"OUTPUT : {output_folder}")

    if args.execute:

        print("MODE   : EXECUTE")

    else:

        print("MODE   : DRY RUN")

    print()

    # --------------------------------------------------------
    # Scan
    # --------------------------------------------------------

    files = list(
        scan_files(
            source_folder
        )
    )

    print(
        f"Files found: {len(files)}"
    )

    print()
    print("Analyzing files...")

    results = []

    for index, file_path in enumerate(
        files,
        start=1,
    ):

        print(
            f"\rProcessing "
            f"{index}/{len(files)}",
            end="",
            flush=True,
        )

        result = analyze_file(
            file_path,
            source_folder,
            output_folder,
            use_creation_fallback=(
                not args.no_fallback
            ),
        )

        results.append(result)

    print("\n")

    # --------------------------------------------------------
    # Separate results
    # --------------------------------------------------------

    ready = [
        result
        for result in results
        if result["status"] == "ready"
    ]

    no_date = [
        result
        for result in results
        if result["status"] == "no_date"
    ]

    metadata_errors = [
        result
        for result in results
        if result["status"]
        == "metadata_error"
    ]

    photo_count = sum(
        1
        for result in ready
        if result["media_type"]
        == "image"
    )

    video_count = sum(
        1
        for result in ready
        if result["media_type"]
        == "video"
    )

    # --------------------------------------------------------
    # Preview
    # --------------------------------------------------------

    print("=" * 75)
    print("PREVIEW")
    print("=" * 75)

    for result in ready:

        source = result["source"]

        destination = result[
            "destination"
        ]

        media_type = result[
            "media_type"
        ]

        print()
        print(
            f"TYPE   : "
            f"{media_type.upper()}"
        )

        print(
            f"SOURCE : "
            f"{source}"
        )

        print(
            f"OUTPUT : "
            f"{destination}"
        )

        print(
            f"DATE   : "
            f"{result['datetime'].strftime('%Y-%m-%d %H:%M:%S')}"
        )

        print(
            f"FROM   : "
            f"{result['date_source']}"
        )

    # --------------------------------------------------------
    # Summary
    # --------------------------------------------------------

    print()
    print("=" * 75)
    print("SUMMARY")
    print("=" * 75)

    print(
        f"Files scanned       : {len(files)}"
    )

    print(
        f"Photos              : {photo_count}"
    )

    print(
        f"Videos              : {video_count}"
    )

    print(
        f"Ready to copy       : {len(ready)}"
    )

    print(
        f"No capture date     : {len(no_date)}"
    )

    print(
        f"Metadata errors     : {len(metadata_errors)}"
    )

    # --------------------------------------------------------
    # Dry run
    # --------------------------------------------------------

    if not args.execute:

        print()
        print("=" * 75)
        print("DRY RUN COMPLETE")
        print("=" * 75)

        print()
        print(
            "No files were copied."
        )

        if ready:

            print()
            print(
                "If everything looks correct, run:"
            )

            print()

            print(
                f'python3 "{Path(sys.argv[0]).resolve()}" '
                f'"{source_folder}" '
                f'"{output_folder}" '
                f'--execute'
            )

        return

    # --------------------------------------------------------
    # Nothing to copy
    # --------------------------------------------------------

    if not ready:

        print()
        print(
            "No files are ready to copy."
        )

        return

    # --------------------------------------------------------
    # Confirmation
    # --------------------------------------------------------

    print()
    print("=" * 75)
    print("CONFIRMATION")
    print("=" * 75)

    print()
    print(
        f"{len(ready)} files will be copied."
    )

    print()
    print(
        "Original files will NOT be modified."
    )

    print()
    print(
        "Output folder:"
    )

    print(
        output_folder
    )

    answer = input(
        "\nType YES to continue: "
    ).strip()

    if answer != "YES":

        print()
        print(
            "Cancelled. "
            "No files were copied."
        )

        return

    # --------------------------------------------------------
    # Copy files
    # --------------------------------------------------------

    print()
    print("Copying files...")

    successful = 0
    failed = 0

    log_entries = []

    for result in ready:

        source = result["source"]

        destination = result[
            "destination"
        ]

        try:

            destination.parent.mkdir(
                parents=True,
                exist_ok=True,
            )

            # copy2 preserves file metadata
            # where supported by the filesystem.

            shutil.copy2(
                source,
                destination,
            )

            successful += 1

            print(
                f"✓ "
                f"{source.name}"
                f" -> "
                f"{destination.name}"
            )

            log_entries.append(
                (
                    f"{datetime.now().isoformat()} | "
                    f"{source} -> {destination} | "
                    f"{result['media_type']} | "
                    f"{result['date_source']}"
                )
            )

        except OSError as error:

            failed += 1

            print(
                f"✗ FAILED: "
                f"{source}"
            )

            print(
                f"  Reason: {error}"
            )

    # --------------------------------------------------------
    # Log
    # --------------------------------------------------------

    log_file = (
        output_folder
        / "media_renamer.log"
    )

    try:

        output_folder.mkdir(
            parents=True,
            exist_ok=True,
        )

        with log_file.open(
            "a",
            encoding="utf-8",
        ) as log:

            for entry in log_entries:

                log.write(
                    entry + "\n"
                )

    except OSError as error:

        print()
        print(
            f"WARNING: Could not write log: "
            f"{error}"
        )

    # --------------------------------------------------------
    # Final summary
    # --------------------------------------------------------

    print()
    print("=" * 75)
    print("COMPLETE")
    print("=" * 75)

    print()
    print(
        f"Successfully copied : "
        f"{successful}"
    )

    print(
        f"Failed              : "
        f"{failed}"
    )

    print()
    print(
        f"Output folder       : "
        f"{output_folder}"
    )

    print(
        f"Log file            : "
        f"{log_file}"
    )

    print()
    print(
        "Original files were NOT modified."
    )


if __name__ == "__main__":
    main()
