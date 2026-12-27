'use strict';

(() => {
  const PAGE_SIZE = 250;
  const api = window.mediaArrange;

  const state = {
    sourcePath: '',
    targetPath: '',
    exiftool: { available: false, version: null, error: null },
    busy: false,
    lastLogFile: null,
    validationError: '',
    sourceFiles: [],
    convertedFiles: [],
    failedFiles: [],
    stats: {
      photoCount: 0,
      videoCount: 0,
      skippedNotMedia: 0,
      noDateCount: 0,
      errorCount: 0,
    },
    filters: {
      sourceQuery: '',
      convertedQuery: '',
      failedQuery: '',
      failedCategory: 'all',
    },
    limits: {
      source: PAGE_SIZE,
      converted: PAGE_SIZE,
      failed: PAGE_SIZE,
    },
    lastRunMode: null, // 'preview' | 'copied' | null
  };

  const el = {
    exiftoolBadge: document.getElementById('exiftool-badge'),
    exiftoolBanner: document.getElementById('exiftool-banner'),
    exiftoolBannerMsg: document.getElementById('exiftool-banner-msg'),
    btnCopyBrew: document.getElementById('btn-copy-brew'),
    btnRecheckExiftool: document.getElementById('btn-recheck-exiftool'),

    sourceInput: document.getElementById('source-path-input'),
    targetInput: document.getElementById('target-path-input'),
    sourceDropzone: document.getElementById('source-dropzone'),
    targetDropzone: document.getElementById('target-dropzone'),
    btnBrowseSource: document.getElementById('btn-browse-source'),
    btnBrowseTarget: document.getElementById('btn-browse-target'),
    validationError: document.getElementById('validation-error'),

    optFallback: document.getElementById('opt-fallback'),
    btnReset: document.getElementById('btn-reset'),
    btnPreview: document.getElementById('btn-preview'),
    btnStart: document.getElementById('btn-start'),
    btnCancel: document.getElementById('btn-cancel'),

    countSource: document.getElementById('count-source'),
    metaSource: document.getElementById('meta-source'),
    searchSource: document.getElementById('search-source'),
    listSource: document.getElementById('list-source'),
    footerSource: document.getElementById('footer-source'),
    shownSource: document.getElementById('shown-source'),
    btnMoreSource: document.getElementById('btn-more-source'),

    countConverted: document.getElementById('count-converted'),
    metaConverted: document.getElementById('meta-converted'),
    searchConverted: document.getElementById('search-converted'),
    btnOpenTarget: document.getElementById('btn-open-target'),
    listConverted: document.getElementById('list-converted'),
    footerConverted: document.getElementById('footer-converted'),
    shownConverted: document.getElementById('shown-converted'),
    btnMoreConverted: document.getElementById('btn-more-converted'),

    countFailed: document.getElementById('count-failed'),
    metaFailed: document.getElementById('meta-failed'),
    searchFailed: document.getElementById('search-failed'),
    btnRetryFailed: document.getElementById('btn-retry-failed'),
    btnExportFailed: document.getElementById('btn-export-failed'),
    listFailed: document.getElementById('list-failed'),
    footerFailed: document.getElementById('footer-failed'),
    shownFailed: document.getElementById('shown-failed'),
    btnMoreFailed: document.getElementById('btn-more-failed'),
    failedPills: Array.from(document.querySelectorAll('[data-failed-filter]')),

    statusMessage: document.getElementById('status-message'),
    progressBar: document.getElementById('progress-bar'),
    statusCounts: document.getElementById('status-counts'),
    btnOpenLog: document.getElementById('btn-open-log'),

    confirmDialog: document.getElementById('confirm-dialog'),
    confirmBody: document.getElementById('confirm-body'),
    confirmSource: document.getElementById('confirm-source'),
    confirmTarget: document.getElementById('confirm-target'),
  };

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return '';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  function clearChildren(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function setStatus(message, progress = null) {
    el.statusMessage.textContent = message;
    if (progress === null) {
      el.progressBar.hidden = true;
    } else if (progress === 'indeterminate') {
      el.progressBar.hidden = false;
      el.progressBar.removeAttribute('value');
    } else {
      el.progressBar.hidden = false;
      el.progressBar.max = progress.max || 100;
      el.progressBar.value = Math.min(progress.value, progress.max || 100);
    }
  }

  function updateValidationError(message) {
    state.validationError = message || '';
    if (state.validationError) {
      el.validationError.textContent = state.validationError;
      el.validationError.hidden = false;
    } else {
      el.validationError.textContent = '';
      el.validationError.hidden = true;
    }
  }

  function updateControls() {
    const hasSource = Boolean(state.sourcePath.trim());
    const hasTarget = Boolean(state.targetPath.trim());
    const hasAnyState = hasSource || hasTarget || state.sourceFiles.length > 0 || state.convertedFiles.length > 0 || state.failedFiles.length > 0;
    const canRun = !state.busy && hasSource && hasTarget && state.exiftool.available && !state.validationError;

    el.btnBrowseSource.disabled = state.busy;
    el.btnBrowseTarget.disabled = state.busy;
    el.sourceInput.disabled = state.busy;
    el.targetInput.disabled = state.busy;
    el.optFallback.disabled = state.busy;

    el.btnPreview.disabled = !canRun;
    el.btnStart.disabled = !canRun;
    el.btnReset.disabled = state.busy || !hasAnyState;
    el.btnCancel.hidden = !state.busy;

    el.btnOpenTarget.disabled = !hasTarget;
    el.btnExportFailed.disabled = state.failedFiles.length === 0;

    const retryableCount = getRetryableFailedItems().length;
    const canRetry = !state.busy && canRun && retryableCount > 0 && state.lastRunMode === 'copied';
    el.btnRetryFailed.disabled = !canRetry;
    el.btnRetryFailed.textContent = retryableCount > 0 ? `Retry (${retryableCount})` : 'Retry';
    el.btnRetryFailed.title =
      state.lastRunMode === 'preview' && retryableCount > 0
        ? 'Run Arrange & Copy first before retrying failed items.'
        : 'Retry failed metadata, date, and copy items';

    el.btnOpenLog.hidden = !state.lastLogFile;

    const total = state.sourceFiles.length;
    const converted = state.convertedFiles.length;
    const failed = state.failedFiles.length;
    if (total > 0 || converted > 0 || failed > 0) {
      el.statusCounts.textContent = `Source: ${total} · Converted: ${converted} · Failed: ${failed}`;
    } else {
      el.statusCounts.textContent = '';
    }
  }

  function getRetryableFailedItems() {
    const failedPaths = new Set(
      state.failedFiles
        .filter((item) => item.category === 'copy_error' || item.category === 'metadata_error' || item.category === 'no_date')
        .map((item) => item.sourcePath)
    );
    return state.sourceFiles.filter((file) => failedPaths.has(file.sourcePath));
  }

  async function refreshExiftoolStatus() {
    el.exiftoolBadge.className = 'status-chip status-chip--neutral';
    el.exiftoolBadge.textContent = 'Checking ExifTool…';
    const result = await api.checkExiftool();
    state.exiftool = result;

    if (result.available) {
      el.exiftoolBadge.className = 'status-chip status-chip--ok';
      el.exiftoolBadge.textContent = `ExifTool ${result.version}`;
      el.exiftoolBanner.hidden = true;
    } else {
      el.exiftoolBadge.className = 'status-chip status-chip--error';
      el.exiftoolBadge.textContent = 'ExifTool missing';
      el.exiftoolBannerMsg.textContent = result.error || 'Install with: brew install exiftool';
      el.exiftoolBanner.hidden = false;
    }
    updateControls();
  }

  function makeEmptyState(kind, text) {
    const wrap = document.createElement('div');
    wrap.className = 'empty-state';
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');

    if (kind === 'folder') {
      const path = document.createElementNS(ns, 'path');
      path.setAttribute('d', 'M3 7.5A2.5 2.5 0 0 1 5.5 5h4l2 2h7A2.5 2.5 0 0 1 21 9.5v8A2.5 2.5 0 0 1 18.5 20h-13A2.5 2.5 0 0 1 3 17.5v-10z');
      path.setAttribute('fill', 'none');
      path.setAttribute('stroke', 'currentColor');
      path.setAttribute('stroke-width', '1.6');
      path.setAttribute('stroke-linejoin', 'round');
      svg.appendChild(path);
    } else if (kind === 'check') {
      const circle = document.createElementNS(ns, 'circle');
      circle.setAttribute('cx', '12');
      circle.setAttribute('cy', '12');
      circle.setAttribute('r', '9');
      circle.setAttribute('fill', 'none');
      circle.setAttribute('stroke', 'currentColor');
      circle.setAttribute('stroke-width', '1.6');
      const path = document.createElementNS(ns, 'path');
      path.setAttribute('d', 'M8.5 12.2l2.3 2.3 4.7-5');
      path.setAttribute('fill', 'none');
      path.setAttribute('stroke', 'currentColor');
      path.setAttribute('stroke-width', '1.8');
      path.setAttribute('stroke-linecap', 'round');
      path.setAttribute('stroke-linejoin', 'round');
      svg.appendChild(circle);
      svg.appendChild(path);
    } else {
      const path1 = document.createElementNS(ns, 'path');
      path1.setAttribute('d', 'M12 3.5l9 16H3l9-16z');
      path1.setAttribute('fill', 'none');
      path1.setAttribute('stroke', 'currentColor');
      path1.setAttribute('stroke-width', '1.6');
      path1.setAttribute('stroke-linejoin', 'round');
      const path2 = document.createElementNS(ns, 'path');
      path2.setAttribute('d', 'M12 9.5v4.5M12 16.5h.01');
      path2.setAttribute('stroke', 'currentColor');
      path2.setAttribute('stroke-width', '1.8');
      path2.setAttribute('stroke-linecap', 'round');
      svg.appendChild(path1);
      svg.appendChild(path2);
    }

    wrap.appendChild(svg);
    const p = document.createElement('p');
    p.textContent = text;
    wrap.appendChild(p);
    return wrap;
  }

  function makeTag(label, variant) {
    const span = document.createElement('span');
    span.className = `type-tag type-tag--${variant}`;
    span.textContent = label;
    return span;
  }

  function makeRowButton(tooltipPath) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'file-row';
    btn.title = tooltipPath ? `Click to reveal in Finder:\n${tooltipPath}` : '';
    btn.addEventListener('click', () => {
      if (tooltipPath) {
        api.revealInFinder(tooltipPath).then((res) => {
          if (res && !res.ok && res.error) {
            setStatus(res.error);
          }
        });
      }
    });
    return btn;
  }

  function renderSourceList() {
    const total = state.sourceFiles.length;
    el.countSource.textContent = String(total);

    if (total === 0) {
      el.metaSource.textContent = state.sourcePath ? 'No files found in source folder' : 'No folder selected';
    } else {
      const imgHints = state.sourceFiles.filter((f) => f.typeHint === 'image').length;
      const vidHints = state.sourceFiles.filter((f) => f.typeHint === 'video').length;
      const otherHints = total - imgHints - vidHints;
      el.metaSource.textContent = `${imgHints} photos · ${vidHints} videos · ${otherHints} other`;
    }

    const q = state.filters.sourceQuery.trim().toLowerCase();
    const filtered = q
      ? state.sourceFiles.filter((f) => f.relativePath.toLowerCase().includes(q) || f.fileName.toLowerCase().includes(q))
      : state.sourceFiles;

    clearChildren(el.listSource);

    if (filtered.length === 0) {
      const msg = total === 0
        ? (state.sourcePath ? 'No files were found in this folder.' : 'Select a source folder to list all discovered files.')
        : 'No source files match your filter.';
      el.listSource.appendChild(makeEmptyState('folder', msg));
      el.footerSource.hidden = true;
      return;
    }

    const visible = filtered.slice(0, state.limits.source);
    const fragment = document.createDocumentFragment();
    for (const file of visible) {
      const row = makeRowButton(file.sourcePath);
      const tagLabel = file.typeHint === 'image' ? 'IMG' : file.typeHint === 'video' ? 'VID' : 'FILE';
      row.appendChild(makeTag(tagLabel, file.typeHint));

      const main = document.createElement('div');
      main.className = 'file-row-main';

      const name = document.createElement('div');
      name.className = 'file-name';
      name.textContent = file.fileName;
      main.appendChild(name);

      const subParts = [];
      if (file.relativeDir) subParts.push(file.relativeDir);
      if (file.sizeBytes >= 0) subParts.push(formatBytes(file.sizeBytes));
      const sub = document.createElement('div');
      sub.className = 'file-sub';
      sub.textContent = subParts.join(' · ') || 'Root folder';
      main.appendChild(sub);

      row.appendChild(main);
      fragment.appendChild(row);
    }

    el.listSource.appendChild(fragment);
    el.footerSource.hidden = false;
    el.shownSource.textContent = `Showing ${visible.length} of ${filtered.length}`;
    el.btnMoreSource.hidden = visible.length >= filtered.length;
  }

  function renderConvertedList() {
    const total = state.convertedFiles.length;
    el.countConverted.textContent = String(total);

    if (total === 0) {
      el.metaConverted.textContent = state.busy ? 'Processing…' : 'Ready to arrange';
    } else {
      const modeLabel = state.lastRunMode === 'preview' ? 'Previewed' : 'Copied';
      el.metaConverted.textContent = `${modeLabel}: ${state.stats.photoCount} photos · ${state.stats.videoCount} videos`;
    }

    const q = state.filters.convertedQuery.trim().toLowerCase();
    const filtered = q
      ? state.convertedFiles.filter((f) =>
          f.fileName.toLowerCase().includes(q) ||
          f.destinationName.toLowerCase().includes(q) ||
          f.relativePath.toLowerCase().includes(q)
        )
      : state.convertedFiles;

    clearChildren(el.listConverted);

    if (filtered.length === 0) {
      const msg = total === 0
        ? 'Successfully renamed and copied files appear here.'
        : 'No converted files match your filter.';
      el.listConverted.appendChild(makeEmptyState('check', msg));
      el.footerConverted.hidden = true;
      return;
    }

    const visible = filtered.slice(0, state.limits.converted);
    const fragment = document.createDocumentFragment();
    for (const item of visible) {
      const revealPath = item.mode === 'copied' ? item.destinationPath : item.sourcePath;
      const row = makeRowButton(revealPath);
      const badgeLabel = item.mode === 'preview' ? 'PLAN' : (item.mediaType === 'image' ? 'IMG' : 'VID');
      const badgeVariant = item.mode === 'preview' ? 'preview' : 'copied';
      row.appendChild(makeTag(badgeLabel, badgeVariant));

      const main = document.createElement('div');
      main.className = 'file-row-main';

      const renamed = document.createElement('div');
      renamed.className = item.mode === 'preview' ? 'file-rename file-rename--preview' : 'file-rename';
      renamed.textContent = item.destinationName;
      main.appendChild(renamed);

      const original = document.createElement('div');
      original.className = 'file-name';
      original.textContent = `← ${item.relativePath}`;
      main.appendChild(original);

      const sub = document.createElement('div');
      sub.className = 'file-sub';
      sub.textContent = `${item.captureDate} · ${item.dateSource}`;
      main.appendChild(sub);

      row.appendChild(main);
      fragment.appendChild(row);
    }

    el.listConverted.appendChild(fragment);
    el.footerConverted.hidden = false;
    el.shownConverted.textContent = `Showing ${visible.length} of ${filtered.length}`;
    el.btnMoreConverted.hidden = visible.length >= filtered.length;
  }

  function categoryMeta(category) {
    switch (category) {
      case 'copy_error':
        return { label: 'COPY', variant: 'error' };
      case 'metadata_error':
        return { label: 'META', variant: 'error' };
      case 'scan_error':
        return { label: 'SCAN', variant: 'error' };
      case 'no_date':
        return { label: 'DATE', variant: 'warn' };
      case 'not_media':
        return { label: 'SKIP', variant: 'other' };
      default:
        return { label: 'FAIL', variant: 'error' };
    }
  }

  function matchesFailedCategory(item, filter) {
    if (filter === 'all') return true;
    if (filter === 'errors') {
      return item.category === 'copy_error' || item.category === 'metadata_error' || item.category === 'scan_error';
    }
    return item.category === filter;
  }

  function renderFailedList() {
    const total = state.failedFiles.length;
    el.countFailed.textContent = String(total);

    if (total === 0) {
      el.metaFailed.textContent = 'No failures';
    } else {
      el.metaFailed.textContent =
        `${state.stats.errorCount} errors · ${state.stats.noDateCount} no date · ${state.stats.skippedNotMedia} non-media`;
    }

    const q = state.filters.failedQuery.trim().toLowerCase();
    const cat = state.filters.failedCategory;
    const filtered = state.failedFiles.filter((item) => {
      if (!matchesFailedCategory(item, cat)) return false;
      if (!q) return true;
      return (
        item.fileName.toLowerCase().includes(q) ||
        item.relativePath.toLowerCase().includes(q) ||
        item.reason.toLowerCase().includes(q)
      );
    });

    clearChildren(el.listFailed);

    if (filtered.length === 0) {
      const msg = total === 0
        ? 'Metadata errors, missing dates, copy errors, and non-media files appear here.'
        : 'No failed items match the selected filter.';
      el.listFailed.appendChild(makeEmptyState('warn', msg));
      el.footerFailed.hidden = true;
      return;
    }

    const visible = filtered.slice(0, state.limits.failed);
    const fragment = document.createDocumentFragment();
    for (const item of visible) {
      const row = makeRowButton(item.sourcePath);
      const { label, variant } = categoryMeta(item.category);
      row.appendChild(makeTag(label, variant));

      const main = document.createElement('div');
      main.className = 'file-row-main';

      const name = document.createElement('div');
      name.className = 'file-name';
      name.textContent = item.fileName;
      main.appendChild(name);

      const sub = document.createElement('div');
      sub.className = 'file-sub';
      sub.textContent = item.relativePath;
      main.appendChild(sub);

      const reason = document.createElement('div');
      reason.className = 'file-reason';
      reason.textContent = item.reason;
      main.appendChild(reason);

      row.appendChild(main);
      fragment.appendChild(row);
    }

    el.listFailed.appendChild(fragment);
    el.footerFailed.hidden = false;
    el.shownFailed.textContent = `Showing ${visible.length} of ${filtered.length}`;
    el.btnMoreFailed.hidden = visible.length >= filtered.length;
  }

  function renderAllLists() {
    renderSourceList();
    renderConvertedList();
    renderFailedList();
    updateControls();
  }

  function clearRunResults() {
    state.convertedFiles = [];
    state.failedFiles = [];
    state.lastLogFile = null;
    state.lastRunMode = null;
    state.stats = {
      photoCount: 0,
      videoCount: 0,
      skippedNotMedia: 0,
      noDateCount: 0,
      errorCount: 0,
    };
    state.limits.converted = PAGE_SIZE;
    state.limits.failed = PAGE_SIZE;
  }

  async function validateCurrentFolders(requireTarget = false) {
    if (!state.sourcePath.trim()) {
      updateValidationError('');
      updateControls();
      return { valid: false };
    }
    const result = await api.validateFolders({
      sourcePath: state.sourcePath,
      targetPath: state.targetPath,
      requireTarget,
    });
    updateValidationError(result.valid ? '' : result.error);
    updateControls();
    return result;
  }

  async function setSourceFolder(folderPath) {
    state.sourcePath = folderPath || '';
    el.sourceInput.value = state.sourcePath;
    state.sourceFiles = [];
    state.limits.source = PAGE_SIZE;
    clearRunResults();

    const validation = await validateCurrentFolders(false);
    if (!state.sourcePath) {
      renderAllLists();
      setStatus('Choose a source and target folder to begin.');
      return;
    }

    if (!validation.valid) {
      renderAllLists();
      setStatus(validation.error || 'Invalid source folder.');
      return;
    }

    state.sourcePath = validation.sourcePath;
    el.sourceInput.value = state.sourcePath;
    await runScan();
  }

  async function setTargetFolder(folderPath) {
    state.targetPath = folderPath || '';
    el.targetInput.value = state.targetPath;
    const validation = await validateCurrentFolders(false);
    if (validation.valid && validation.targetPath) {
      state.targetPath = validation.targetPath;
      el.targetInput.value = state.targetPath;
      setStatus(state.sourceFiles.length ? `Ready to process ${state.sourceFiles.length} file(s).` : 'Choose a source folder to scan.');
    } else if (!validation.valid && state.sourcePath) {
      setStatus(validation.error);
    }
    updateControls();
  }

  async function runScan() {
    if (!state.sourcePath || state.busy) return;
    state.busy = true;
    clearRunResults();
    updateControls();
    setStatus('Scanning source folder…', 'indeterminate');

    const res = await api.scanSource(state.sourcePath);
    state.busy = false;

    if (!res.ok) {
      setStatus(res.cancelled ? 'Scan cancelled.' : (res.error || 'Failed to scan source folder.'));
      renderAllLists();
      return;
    }

    state.sourcePath = res.sourcePath;
    el.sourceInput.value = res.sourcePath;
    state.sourceFiles = res.files || [];

    if (res.scanErrors && res.scanErrors.length) {
      state.failedFiles.push(...res.scanErrors);
      state.stats.errorCount += res.scanErrors.length;
    }

    renderAllLists();
    setStatus(
      state.targetPath
        ? `Found ${state.sourceFiles.length} file(s). Click Preview or Arrange & Copy.`
        : `Found ${state.sourceFiles.length} file(s). Choose a target folder to continue.`
    );
  }

  function showConfirmDialog(count) {
    return new Promise((resolve) => {
      el.confirmBody.textContent =
        `Up to ${count} file(s) from the source folder will be analyzed and copied to the target folder using capture timestamp filenames.`;
      el.confirmSource.textContent = state.sourcePath;
      el.confirmTarget.textContent = state.targetPath;

      const onClose = () => {
        el.confirmDialog.removeEventListener('close', onClose);
        resolve(el.confirmDialog.returnValue === 'confirm');
      };
      el.confirmDialog.addEventListener('close', onClose);
      el.confirmDialog.returnValue = 'cancel';
      el.confirmDialog.showModal();
    });
  }

  async function startProcessing({ dryRun, onlyFiles = null }) {
    if (state.busy) return;
    const validation = await validateCurrentFolders(true);
    if (!validation.valid) {
      setStatus(validation.error || 'Please fix folder selection.');
      return;
    }

    if (!state.exiftool.available) {
      setStatus('ExifTool is missing. Install it with: brew install exiftool');
      return;
    }

    if (!dryRun) {
      const targetCount = onlyFiles ? onlyFiles.length : (state.sourceFiles.length || 'all');
      const confirmed = await showConfirmDialog(targetCount);
      if (!confirmed) return;
    }

    if (onlyFiles) {
      // Remove retried items from previous failed list before re-running.
      const retrySet = new Set(onlyFiles.map((f) => f.sourcePath));
      state.failedFiles = state.failedFiles.filter((f) => !retrySet.has(f.sourcePath));
      recountFailedStats();
    } else {
      clearRunResults();
    }

    state.lastRunMode = dryRun ? 'preview' : 'copied';
    state.busy = true;
    renderAllLists();
    setStatus(dryRun ? 'Starting preview…' : 'Starting copy process…', 'indeterminate');

    const res = await api.startJob({
      sourcePath: state.sourcePath,
      targetPath: state.targetPath,
      useCreationFallback: el.optFallback.checked,
      dryRun,
      onlyFiles,
    });

    state.busy = false;
    if (!res.ok) {
      setStatus(res.cancelled ? 'Operation cancelled.' : (res.error || 'Processing failed.'));
    } else if (res.logFile) {
      state.lastLogFile = res.logFile;
    }
    renderAllLists();
  }

  function recountConvertedStats() {
    let photoCount = 0;
    let videoCount = 0;
    for (const item of state.convertedFiles) {
      if (item.mediaType === 'image') photoCount += 1;
      else if (item.mediaType === 'video') videoCount += 1;
    }
    state.stats.photoCount = photoCount;
    state.stats.videoCount = videoCount;
  }

  function recountFailedStats() {
    let errorCount = 0;
    let noDateCount = 0;
    let skippedNotMedia = 0;
    for (const item of state.failedFiles) {
      if (item.category === 'not_media') skippedNotMedia += 1;
      else if (item.category === 'no_date') noDateCount += 1;
      else errorCount += 1;
    }
    state.stats.errorCount = errorCount;
    state.stats.noDateCount = noDateCount;
    state.stats.skippedNotMedia = skippedNotMedia;
  }

  function handleJobEvent(evt) {
    if (!evt || !evt.type) return;

    switch (evt.type) {
      case 'phase':
        setStatus(evt.message || 'Working…', evt.total ? { value: 0, max: evt.total } : 'indeterminate');
        break;
      case 'scan-progress':
        setStatus(`Scanning source folder… ${evt.scanned} file(s) found`, 'indeterminate');
        break;
      case 'scan-complete':
        if (Array.isArray(evt.files)) {
          state.sourceFiles = evt.files;
          renderSourceList();
        }
        break;
      case 'failed-item':
        if (evt.item) {
          state.failedFiles.push(evt.item);
          recountFailedStats();
          renderFailedList();
          updateControls();
        }
        break;
      case 'batch-update':
        if (Array.isArray(evt.convertedBatch) && evt.convertedBatch.length) {
          state.convertedFiles.push(...evt.convertedBatch);
        }
        if (Array.isArray(evt.failedBatch) && evt.failedBatch.length) {
          state.failedFiles.push(...evt.failedBatch);
        }
        recountConvertedStats();
        recountFailedStats();
        renderConvertedList();
        renderFailedList();
        updateControls();
        setStatus(
          `${state.lastRunMode === 'preview' ? 'Previewing' : 'Processing'} ${evt.processed} of ${evt.total}…`,
          { value: evt.processed, max: evt.total }
        );
        break;
      case 'warning':
        setStatus(evt.message);
        break;
      case 'cancelled':
        setStatus('Operation cancelled.');
        break;
      case 'complete': {
        const label = evt.dryRun ? 'Preview complete' : 'Done';
        setStatus(
          `${label}: ${evt.converted} ${evt.dryRun ? 'ready' : 'copied'}, ${evt.failed} failed/skipped.` +
            (evt.dryRun ? ' No files were copied.' : ' Originals were not modified.')
        );
        if (evt.logFile) state.lastLogFile = evt.logFile;
        updateControls();
        break;
      }
      default:
        break;
    }
  }

  function bindDropzone(zoneEl, kind) {
    zoneEl.addEventListener('dragover', (event) => {
      event.preventDefault();
      if (!state.busy) zoneEl.classList.add('is-drag-over');
    });
    zoneEl.addEventListener('dragleave', () => {
      zoneEl.classList.remove('is-drag-over');
    });
    zoneEl.addEventListener('drop', async (event) => {
      event.preventDefault();
      zoneEl.classList.remove('is-drag-over');
      if (state.busy) return;
      const file = event.dataTransfer?.files?.[0];
      if (!file) return;
      const droppedPath = api.getDroppedPath(file);
      if (!droppedPath) return;
      const isDir = await api.isDirectory(droppedPath);
      if (!isDir) {
        updateValidationError('Please drop a folder, not an individual file.');
        return;
      }
      if (kind === 'source') await setSourceFolder(droppedPath);
      else await setTargetFolder(droppedPath);
    });
  }

  function wireEvents() {
    el.btnBrowseSource.addEventListener('click', async () => {
      const selected = await api.selectFolder({
        title: 'Choose Source Folder',
        defaultPath: state.sourcePath || undefined,
      });
      if (selected) await setSourceFolder(selected);
    });

    el.btnBrowseTarget.addEventListener('click', async () => {
      const selected = await api.selectFolder({
        title: 'Choose Target Folder',
        createDirectory: true,
        defaultPath: state.targetPath || state.sourcePath || undefined,
      });
      if (selected) await setTargetFolder(selected);
    });

    el.sourceInput.addEventListener('change', async () => {
      await setSourceFolder(el.sourceInput.value.trim());
    });

    el.sourceInput.addEventListener('input', () => {
      state.sourcePath = el.sourceInput.value.trim();
      if (state.validationError) updateValidationError('');
      updateControls();
    });

    el.targetInput.addEventListener('change', async () => {
      await setTargetFolder(el.targetInput.value.trim());
    });

    el.targetInput.addEventListener('input', () => {
      state.targetPath = el.targetInput.value.trim();
      if (state.validationError) updateValidationError('');
      updateControls();
    });

    bindDropzone(el.sourceDropzone, 'source');
    bindDropzone(el.targetDropzone, 'target');

    el.btnPreview.addEventListener('click', () => startProcessing({ dryRun: true }));
    el.btnStart.addEventListener('click', () => startProcessing({ dryRun: false }));
    el.btnCancel.addEventListener('click', async () => {
      setStatus('Cancelling…', 'indeterminate');
      await api.cancelJob();
    });

    el.btnReset.addEventListener('click', () => {
      if (state.busy) return;
      state.sourcePath = '';
      state.targetPath = '';
      state.sourceFiles = [];
      el.sourceInput.value = '';
      el.targetInput.value = '';
      el.searchSource.value = '';
      el.searchConverted.value = '';
      el.searchFailed.value = '';
      state.filters.sourceQuery = '';
      state.filters.convertedQuery = '';
      state.filters.failedQuery = '';
      state.filters.failedCategory = 'all';
      for (const pill of el.failedPills) {
        const active = pill.dataset.failedFilter === 'all';
        pill.classList.toggle('is-active', active);
        pill.setAttribute('aria-pressed', String(active));
      }
      clearRunResults();
      updateValidationError('');
      renderAllLists();
      setStatus('Choose a source and target folder to begin.');
    });

    el.btnOpenTarget.addEventListener('click', async () => {
      if (!state.targetPath) return;
      const res = await api.openFolder(state.targetPath);
      if (res && !res.ok && res.error) setStatus(res.error);
    });

    el.btnOpenLog.addEventListener('click', async () => {
      if (!state.lastLogFile) return;
      const res = await api.revealInFinder(state.lastLogFile);
      if (res && !res.ok && res.error) setStatus(res.error);
    });

    el.btnRetryFailed.addEventListener('click', () => {
      const retryFiles = getRetryableFailedItems();
      if (!retryFiles.length) return;
      startProcessing({ dryRun: false, onlyFiles: retryFiles });
    });

    el.btnExportFailed.addEventListener('click', async () => {
      const res = await api.exportFailedCsv({
        items: state.failedFiles,
        defaultDir: state.targetPath || state.sourcePath || undefined,
      });
      if (res?.ok) setStatus(`Exported failed report to ${res.filePath}`);
      else if (res && !res.cancelled && res.error) setStatus(res.error);
    });

    el.btnCopyBrew.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText('brew install exiftool');
        el.btnCopyBrew.textContent = 'Copied!';
        setTimeout(() => { el.btnCopyBrew.textContent = 'Copy command'; }, 1800);
      } catch {
        setStatus('Run in Terminal: brew install exiftool');
      }
    });

    el.btnRecheckExiftool.addEventListener('click', refreshExiftoolStatus);

    el.searchSource.addEventListener('input', () => {
      state.filters.sourceQuery = el.searchSource.value;
      state.limits.source = PAGE_SIZE;
      renderSourceList();
    });

    el.searchConverted.addEventListener('input', () => {
      state.filters.convertedQuery = el.searchConverted.value;
      state.limits.converted = PAGE_SIZE;
      renderConvertedList();
    });

    el.searchFailed.addEventListener('input', () => {
      state.filters.failedQuery = el.searchFailed.value;
      state.limits.failed = PAGE_SIZE;
      renderFailedList();
    });

    el.btnMoreSource.addEventListener('click', () => {
      state.limits.source += PAGE_SIZE;
      renderSourceList();
    });

    el.btnMoreConverted.addEventListener('click', () => {
      state.limits.converted += PAGE_SIZE;
      renderConvertedList();
    });

    el.btnMoreFailed.addEventListener('click', () => {
      state.limits.failed += PAGE_SIZE;
      renderFailedList();
    });

    for (const pill of el.failedPills) {
      pill.addEventListener('click', () => {
        state.filters.failedCategory = pill.dataset.failedFilter || 'all';
        state.limits.failed = PAGE_SIZE;
        for (const p of el.failedPills) {
          const active = p === pill;
          p.classList.toggle('is-active', active);
          p.setAttribute('aria-pressed', String(active));
        }
        renderFailedList();
      });
    }

    api.onJobEvent(handleJobEvent);
    api.onMenuAction((action) => {
      if (state.busy) return;
      if (action === 'pick-source') el.btnBrowseSource.click();
      else if (action === 'pick-target') el.btnBrowseTarget.click();
    });
  }

  wireEvents();
  renderAllLists();
  refreshExiftoolStatus();
})();
