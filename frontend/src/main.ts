import './styles.css';

import {
  ApiError,
  createFolder,
  createShare,
  deleteItems,
  getDownloadUrl,
  getPublicShare,
  getPublicShareDownloadUrl,
  getSession,
  listDirectory,
  login,
  logout,
  renameItem,
  uploadFile,
  type PublicFileShare,
  type PublicFolderShare,
} from './api';
import {
  CLOUD_UPLOAD_ICON,
  FILE_ICON,
  FOLDER_ICON,
  GITHUB_ICON,
  PARENT_ICON,
  SHARE_FILE_ICON,
} from './icons';
import {
  formatExpiryTimestamp,
  formatFileSize,
  joinPath,
  normalizePath,
  parentPath,
  sortDriveItems,
  validateEntryName,
  type DriveItem,
} from './utils';

interface UploadTask {
  file: File;
  dirPath: string;
}

interface DriveDomRefs {
  main: HTMLElement;
  fileCard: HTMLElement;
  progressBar: HTMLElement;
  listRegion: HTMLElement;
  dropOverlay: HTMLElement;
  portal: HTMLElement;
}

const ICP_URL = 'https://beian.miit.gov.cn/';
const ICP_TEXT = '粤ICP备2025433394号-1';
const GITHUB_URL = 'https://github.com/Hylfrd/drive';

const rootEl = document.getElementById('app');
if (!rootEl) {
  throw new Error('Root element #app not found');
}
const appRoot: HTMLElement = rootEl;

let viewMode: 'booting' | 'login' | 'drive' | 'share' = 'booting';
let currentUsername = '';
let currentPath = '/';
let currentItems: DriveItem[] = [];
let listLoading = false;
let listError: string | null = null;
let listRequestSeq = 0;
let listAbortController: AbortController | null = null;

let driveDom: DriveDomRefs | null = null;

// Public share state
let shareRequestSeq = 0;
let shareAbortController: AbortController | null = null;

// Context menu state
let activeMenuCleanup: (() => void) | null = null;
let selectedItemName: string | null = null;

// Modal dialog state
let activeDialogCleanup: (() => void) | null = null;

// Drag-and-drop & upload queue state
let dragDepth = 0;
const uploadQueue: UploadTask[] = [];
let isUploading = false;
let uploadBatchTotal = 0;
let uploadBatchDone = 0;
let uploadBatchSucceeded = 0;
let uploadBatchFailed = 0;
let uploadLastError: string | null = null;

// Snackbar state
let snackbarEl: HTMLElement | null = null;
let snackbarTextEl: HTMLElement | null = null;
let snackbarPercentEl: HTMLElement | null = null;
let snackbarTrackEl: HTMLElement | null = null;
let snackbarFillEl: HTMLElement | null = null;
let snackbarTimer: number | null = null;

function createRipple(target: HTMLElement, event: PointerEvent): void {
  if (event.button !== 0) {
    return;
  }
  const rect = target.getBoundingClientRect();
  const size = Math.max(rect.width, rect.height);
  if (size <= 0) {
    return;
  }
  const ripple = document.createElement('span');
  ripple.className = 'md-ripple';
  ripple.style.width = `${size}px`;
  ripple.style.height = `${size}px`;
  ripple.style.left = `${event.clientX - rect.left - size / 2}px`;
  ripple.style.top = `${event.clientY - rect.top - size / 2}px`;
  target.appendChild(ripple);
  ripple.addEventListener(
    'animationend',
    () => {
      ripple.remove();
    },
    { once: true },
  );
}

function attachRipple(element: HTMLElement): void {
  element.addEventListener('pointerdown', (event) => {
    createRipple(element, event);
  });
}

function createFooter(): HTMLElement {
  const footer = document.createElement('footer');
  footer.className = 'icp-footer';

  const link = document.createElement('a');
  link.className = 'icp-footer__link';
  link.href = ICP_URL;
  link.target = '_blank';
  link.rel = 'noreferrer';
  link.textContent = ICP_TEXT;

  footer.appendChild(link);
  return footer;
}

function createIndeterminateProgress(hidden: boolean): HTMLElement {
  const progressBar = document.createElement('div');
  progressBar.className = 'md-progress';
  progressBar.hidden = hidden;
  const progressInner = document.createElement('div');
  progressInner.className = 'md-progress__bar';
  progressBar.appendChild(progressInner);
  return progressBar;
}

function triggerDownloadUrl(url: string, fileName: string): void {
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.rel = 'noreferrer';
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
}

function clearOverlays(): void {
  closeContextMenu();
  closeDialog();
  hideSnackbar();
  resetDragOverlay();
}

function renderBoot(): void {
  viewMode = 'booting';
  driveDom = null;
  clearOverlays();

  const shell = document.createElement('div');
  shell.className = 'app-shell';

  const stage = document.createElement('main');
  stage.className = 'boot-stage';

  shell.append(stage, createFooter());
  appRoot.replaceChildren(shell);
}

function renderLogin(initialError?: string): void {
  viewMode = 'login';
  document.title = 'Drive';
  currentUsername = '';
  currentPath = '/';
  currentItems = [];
  listError = null;
  listLoading = false;
  listAbortController?.abort();
  listAbortController = null;
  uploadQueue.length = 0;
  isUploading = false;
  driveDom = null;
  clearOverlays();

  const shell = document.createElement('div');
  shell.className = 'app-shell';

  const stage = document.createElement('main');
  stage.className = 'login-stage';

  const form = document.createElement('form');
  form.className = 'login-card';
  form.noValidate = true;

  const field = document.createElement('div');
  field.className = 'md-field';

  const input = document.createElement('input');
  input.id = 'token-input';
  input.className = 'md-field__input';
  input.type = 'password';
  input.placeholder = ' ';
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.setAttribute('aria-label', 'Token');

  const label = document.createElement('label');
  label.className = 'md-field__label';
  label.htmlFor = 'token-input';
  label.textContent = 'Token';

  field.append(input, label);

  const submitBtn = document.createElement('button');
  submitBtn.type = 'submit';
  submitBtn.className = 'md-btn md-btn--contained login-submit';
  submitBtn.textContent = '登录';
  attachRipple(submitBtn);

  const errorEl = document.createElement('p');
  errorEl.className = 'form-error';
  errorEl.setAttribute('role', 'alert');
  errorEl.hidden = true;

  const setError = (message: string | null) => {
    if (message) {
      field.classList.add('md-field--error');
      errorEl.textContent = message;
      errorEl.hidden = false;
    } else {
      field.classList.remove('md-field--error');
      errorEl.textContent = '';
      errorEl.hidden = true;
    }
  };

  if (initialError) {
    setError(initialError);
  }

  input.addEventListener('input', () => {
    if (!errorEl.hidden) {
      setError(null);
    }
  });

  let submitting = false;
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submitting) {
      return;
    }

    const token = input.value.trim();
    if (!token) {
      setError('请输入 Token');
      input.focus();
      return;
    }

    submitting = true;
    setError(null);
    input.disabled = true;
    submitBtn.disabled = true;
    submitBtn.textContent = '验证中...';

    try {
      const result = await login(token);
      if ('redirect' in result) {
        window.location.assign(result.redirect);
        return;
      }
      enterDrive(result.username);
    } catch (error) {
      const message =
        error instanceof ApiError
          ? error.message
          : error instanceof Error && error.message
            ? error.message
            : '网络异常，请稍后重试';
      submitting = false;
      input.disabled = false;
      submitBtn.disabled = false;
      submitBtn.textContent = '登录';
      setError(message);
      input.focus();
      input.select();
    }
  });

  form.append(field, submitBtn, errorEl);
  stage.appendChild(form);
  shell.append(stage, createFooter());
  appRoot.replaceChildren(shell);

  input.focus();
}

function enterDrive(username: string): void {
  viewMode = 'drive';
  document.title = 'Drive';
  currentUsername = username;
  currentPath = '/';
  currentItems = [];
  listError = null;
  clearOverlays();

  const shell = document.createElement('div');
  shell.className = 'app-shell';

  // Top App Bar Banner (MD2 Elevation-4 + slide-down entrance)
  const header = document.createElement('header');
  header.className = 'top-bar';

  const leftGroup = document.createElement('div');
  leftGroup.className = 'top-bar__left';

  const greeting = document.createElement('span');
  greeting.className = 'top-bar__greeting';
  greeting.textContent = `欢迎您，${currentUsername}`;

  const homeBtn = document.createElement('button');
  homeBtn.type = 'button';
  homeBtn.className = 'md-btn md-btn--text md-btn--text-primary';
  homeBtn.textContent = '首页';
  attachRipple(homeBtn);
  homeBtn.addEventListener('click', () => {
    closeContextMenu();
    void loadDirectory('/', true);
  });

  leftGroup.append(greeting, homeBtn);

  const rightGroup = document.createElement('div');
  rightGroup.className = 'top-bar__right';

  const githubLink = document.createElement('a');
  githubLink.className = 'md-icon-btn';
  githubLink.href = GITHUB_URL;
  githubLink.target = '_blank';
  githubLink.rel = 'noreferrer';
  githubLink.setAttribute('aria-label', 'GitHub');
  githubLink.title = 'GitHub';
  githubLink.innerHTML = GITHUB_ICON;
  attachRipple(githubLink);

  const logoutBtn = document.createElement('button');
  logoutBtn.type = 'button';
  logoutBtn.className = 'md-btn md-btn--text';
  logoutBtn.textContent = '退出';
  attachRipple(logoutBtn);
  logoutBtn.addEventListener('click', async () => {
    logoutBtn.disabled = true;
    await logout();
    renderLogin();
  });

  rightGroup.append(githubLink, logoutBtn);
  header.append(leftGroup, rightGroup);

  // Main file workspace
  const main = document.createElement('main');
  main.className = 'drive-main';

  const fileCard = document.createElement('section');
  fileCard.className = 'file-card';
  fileCard.setAttribute('aria-label', '文件列表');

  const progressBar = createIndeterminateProgress(true);

  const listRegion = document.createElement('div');
  listRegion.className = 'file-card__content';

  const dropOverlay = document.createElement('div');
  dropOverlay.className = 'drop-overlay';
  dropOverlay.hidden = true;
  dropOverlay.innerHTML = CLOUD_UPLOAD_ICON;
  const dropText = document.createElement('span');
  dropText.className = 'drop-overlay__text';
  dropText.textContent = '松开以上传文件';
  dropOverlay.appendChild(dropText);

  fileCard.append(progressBar, listRegion, dropOverlay);
  main.appendChild(fileCard);

  const portal = document.createElement('div');

  main.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    const targetRow = (event.target as HTMLElement | null)?.closest<HTMLElement>(
      '.file-row[data-item-name]',
    );
    const itemName = targetRow?.dataset.itemName ?? null;
    const item = itemName ? (currentItems.find((entry) => entry.name === itemName) ?? null) : null;
    openContextMenu(event.clientX, event.clientY, item);
  });

  shell.append(header, main, createFooter(), portal);
  appRoot.replaceChildren(shell);

  driveDom = {
    main,
    fileCard,
    progressBar,
    listRegion,
    dropOverlay,
    portal,
  };

  void loadDirectory('/', false);
}

function handleUnauthorized(): void {
  if (viewMode === 'drive') {
    renderLogin('登录状态已失效，请重新输入 Token');
  }
}

async function loadDirectory(path: string, refresh: boolean): Promise<void> {
  if (viewMode !== 'drive') {
    return;
  }

  const targetPath = normalizePath(path);
  listAbortController?.abort();
  const controller = new AbortController();
  listAbortController = controller;
  const seq = ++listRequestSeq;

  listLoading = true;
  listError = null;
  updateLoadingBar();

  try {
    const response = await listDirectory(targetPath, refresh, controller.signal);
    if (seq !== listRequestSeq || viewMode !== 'drive') {
      return;
    }
    currentPath = normalizePath(response.path || targetPath);
    currentItems = sortDriveItems(response.items);
    listLoading = false;
    listError = null;
    updateLoadingBar();
    renderFileList();
  } catch (error) {
    if (controller.signal.aborted || seq !== listRequestSeq || viewMode !== 'drive') {
      return;
    }
    listLoading = false;
    updateLoadingBar();

    if (error instanceof ApiError && error.status === 401) {
      handleUnauthorized();
      return;
    }

    listError =
      error instanceof ApiError
        ? error.message
        : error instanceof Error && error.message
          ? error.message
          : '加载目录失败，请稍后重试';
    renderFileList();
  }
}

function updateLoadingBar(): void {
  if (!driveDom) {
    return;
  }
  driveDom.progressBar.hidden = !listLoading;
}

function triggerFileDownload(fullPath: string, fileName: string): void {
  triggerDownloadUrl(getDownloadUrl(fullPath), fileName);
}

function updateSelectedRowHighlight(): void {
  if (!driveDom) {
    return;
  }
  const rows = driveDom.listRegion.querySelectorAll<HTMLElement>('.file-row[data-item-name]');
  rows.forEach((row) => {
    const isSelected = selectedItemName !== null && row.dataset.itemName === selectedItemName;
    row.classList.toggle('file-row--selected', isSelected);
  });
}

function renderFileList(): void {
  if (!driveDom) {
    return;
  }

  const fragment = document.createDocumentFragment();

  if (listError) {
    const errorBox = document.createElement('div');
    errorBox.className = 'file-empty file-empty--error';

    const message = document.createElement('span');
    message.textContent = listError;

    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'md-btn md-btn--text md-btn--text-primary';
    retryBtn.textContent = '重试';
    attachRipple(retryBtn);
    retryBtn.addEventListener('click', () => {
      void loadDirectory(currentPath, true);
    });

    errorBox.append(message, retryBtn);
    fragment.appendChild(errorBox);
    driveDom.listRegion.replaceChildren(fragment);
    return;
  }

  const hasParentRow = currentPath !== '/';
  const list = document.createElement('ul');
  list.className = 'file-list';

  if (hasParentRow) {
    const parentRow = document.createElement('li');
    parentRow.className = 'file-row';
    parentRow.tabIndex = 0;
    parentRow.setAttribute('role', 'button');
    parentRow.setAttribute('aria-label', '返回上一级目录');
    parentRow.innerHTML = PARENT_ICON;

    const nameEl = document.createElement('span');
    nameEl.className = 'file-row__name';
    nameEl.textContent = '..';

    const pathHint = document.createElement('span');
    pathHint.className = 'file-row__meta';
    pathHint.textContent = currentPath;
    pathHint.title = currentPath;

    parentRow.append(nameEl, pathHint);
    attachRipple(parentRow);

    const navigateUp = () => {
      closeContextMenu();
      void loadDirectory(parentPath(currentPath), false);
    };
    parentRow.addEventListener('click', navigateUp);
    parentRow.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        navigateUp();
      }
    });

    list.appendChild(parentRow);
  }

  for (const item of currentItems) {
    const row = document.createElement('li');
    row.className = 'file-row';
    if (selectedItemName !== null && item.name === selectedItemName) {
      row.classList.add('file-row--selected');
    }
    row.tabIndex = 0;
    row.setAttribute('role', 'button');
    row.dataset.itemName = item.name;
    row.innerHTML = item.isDir ? FOLDER_ICON : FILE_ICON;

    const nameEl = document.createElement('span');
    nameEl.className = 'file-row__name';
    nameEl.textContent = item.name;
    nameEl.title = item.name;

    row.appendChild(nameEl);

    if (!item.isDir) {
      const sizeEl = document.createElement('span');
      sizeEl.className = 'file-row__meta';
      sizeEl.textContent = formatFileSize(item.size);
      row.appendChild(sizeEl);
    }

    attachRipple(row);

    const activateItem = () => {
      closeContextMenu();
      const targetFullPath = joinPath(currentPath, item.name);
      if (item.isDir) {
        void loadDirectory(targetFullPath, false);
      } else {
        triggerFileDownload(targetFullPath, item.name);
      }
    };

    row.addEventListener('click', activateItem);
    row.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        activateItem();
      }
    });

    list.appendChild(row);
  }

  if (hasParentRow || currentItems.length > 0) {
    fragment.appendChild(list);
  }

  if (currentItems.length === 0 && !listLoading) {
    const empty = document.createElement('div');
    empty.className = 'file-empty';
    empty.textContent = '此目录为空';
    fragment.appendChild(empty);
  } else {
    const spacer = document.createElement('div');
    spacer.className = 'file-spacer';
    fragment.appendChild(spacer);
  }

  driveDom.listRegion.replaceChildren(fragment);
}

function closeContextMenu(): void {
  if (activeMenuCleanup) {
    const cleanup = activeMenuCleanup;
    activeMenuCleanup = null;
    cleanup();
  }
  if (selectedItemName !== null) {
    selectedItemName = null;
    updateSelectedRowHighlight();
  }
}

function openContextMenu(clientX: number, clientY: number, targetItem: DriveItem | null): void {
  if (!driveDom) {
    return;
  }

  closeContextMenu();
  selectedItemName = targetItem ? targetItem.name : null;
  updateSelectedRowHighlight();

  const backdrop = document.createElement('div');
  backdrop.className = 'md-menu-backdrop';

  const menu = document.createElement('div');
  menu.className = 'md-menu';
  menu.setAttribute('role', 'menu');

  const mkdirBtn = document.createElement('button');
  mkdirBtn.type = 'button';
  mkdirBtn.className = 'md-menu__item';
  mkdirBtn.setAttribute('role', 'menuitem');
  mkdirBtn.textContent = '创建文件夹';
  mkdirBtn.addEventListener('click', () => {
    closeContextMenu();
    openMkdirDialog();
  });

  const renameBtn = document.createElement('button');
  renameBtn.type = 'button';
  renameBtn.className = 'md-menu__item';
  renameBtn.setAttribute('role', 'menuitem');
  renameBtn.textContent = '重命名';
  renameBtn.disabled = targetItem === null;
  if (targetItem) {
    renameBtn.addEventListener('click', () => {
      closeContextMenu();
      openRenameDialog(targetItem);
    });
  }

  const shareBtn = document.createElement('button');
  shareBtn.type = 'button';
  shareBtn.className = 'md-menu__item';
  shareBtn.setAttribute('role', 'menuitem');
  shareBtn.textContent = '分享';
  shareBtn.disabled = targetItem === null;
  if (targetItem) {
    shareBtn.addEventListener('click', () => {
      closeContextMenu();
      openShareDialog(targetItem);
    });
  }

  const deleteBtn = document.createElement('button');
  deleteBtn.type = 'button';
  deleteBtn.className = targetItem ? 'md-menu__item md-menu__item--danger' : 'md-menu__item';
  deleteBtn.setAttribute('role', 'menuitem');
  deleteBtn.textContent = '删除';
  deleteBtn.disabled = targetItem === null;
  if (targetItem) {
    deleteBtn.addEventListener('click', () => {
      closeContextMenu();
      openDeleteDialog(targetItem);
    });
  }

  menu.append(mkdirBtn, renameBtn, shareBtn, deleteBtn);
  driveDom.portal.append(backdrop, menu);

  // Clamp position within viewport bounds
  const margin = 8;
  const menuWidth = menu.offsetWidth;
  const menuHeight = menu.offsetHeight;
  const left = Math.max(margin, Math.min(clientX, window.innerWidth - menuWidth - margin));
  const top = Math.max(margin, Math.min(clientY, window.innerHeight - menuHeight - margin));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;

  const onBackdropClick = () => {
    closeContextMenu();
  };

  const onBackdropContextMenu = (event: MouseEvent) => {
    event.preventDefault();
    backdrop.style.pointerEvents = 'none';
    menu.style.pointerEvents = 'none';
    const underlying = document.elementFromPoint(
      event.clientX,
      event.clientY,
    ) as HTMLElement | null;
    closeContextMenu();
    if (driveDom && underlying && driveDom.main.contains(underlying)) {
      const targetRow = underlying.closest<HTMLElement>('.file-row[data-item-name]');
      const itemName = targetRow?.dataset.itemName ?? null;
      const nextItem = itemName
        ? (currentItems.find((entry) => entry.name === itemName) ?? null)
        : null;
      openContextMenu(event.clientX, event.clientY, nextItem);
    }
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      closeContextMenu();
    }
  };

  const onWindowChange = () => {
    closeContextMenu();
  };

  backdrop.addEventListener('click', onBackdropClick);
  backdrop.addEventListener('contextmenu', onBackdropContextMenu);
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('resize', onWindowChange);
  window.addEventListener('blur', onWindowChange);

  activeMenuCleanup = () => {
    backdrop.removeEventListener('click', onBackdropClick);
    backdrop.removeEventListener('contextmenu', onBackdropContextMenu);
    window.removeEventListener('keydown', onKeyDown);
    window.removeEventListener('resize', onWindowChange);
    window.removeEventListener('blur', onWindowChange);
    backdrop.remove();
    menu.remove();
  };
}

function closeDialog(): void {
  if (activeDialogCleanup) {
    const cleanup = activeDialogCleanup;
    activeDialogCleanup = null;
    cleanup();
  }
}

function openMkdirDialog(): void {
  if (!driveDom) {
    return;
  }
  closeDialog();

  const targetDir = currentPath;
  let submitting = false;

  const scrim = document.createElement('div');
  scrim.className = 'md-dialog-scrim';

  const dialog = document.createElement('form');
  dialog.className = 'md-dialog';
  dialog.noValidate = true;
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', 'mkdir-dialog-title');

  const title = document.createElement('h2');
  title.id = 'mkdir-dialog-title';
  title.className = 'md-dialog__title';
  title.textContent = '创建文件夹';

  const field = document.createElement('div');
  field.className = 'md-field';

  const input = document.createElement('input');
  input.id = 'mkdir-name-input';
  input.className = 'md-field__input';
  input.type = 'text';
  input.placeholder = ' ';
  input.autocomplete = 'off';
  input.maxLength = 255;

  const label = document.createElement('label');
  label.className = 'md-field__label';
  label.htmlFor = 'mkdir-name-input';
  label.textContent = '文件夹名称';

  field.append(input, label);

  const errorEl = document.createElement('p');
  errorEl.className = 'md-dialog__error';
  errorEl.setAttribute('role', 'alert');
  errorEl.hidden = true;

  const actions = document.createElement('div');
  actions.className = 'md-dialog__actions';

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'md-btn md-btn--text';
  cancelBtn.textContent = '取消';
  attachRipple(cancelBtn);

  const confirmBtn = document.createElement('button');
  confirmBtn.type = 'submit';
  confirmBtn.className = 'md-btn md-btn--text md-btn--text-primary';
  confirmBtn.textContent = '创建';
  attachRipple(confirmBtn);

  actions.append(cancelBtn, confirmBtn);
  dialog.append(title, field, errorEl, actions);
  scrim.appendChild(dialog);
  driveDom.portal.appendChild(scrim);

  const setError = (message: string | null) => {
    if (message) {
      field.classList.add('md-field--error');
      errorEl.textContent = message;
      errorEl.hidden = false;
    } else {
      field.classList.remove('md-field--error');
      errorEl.textContent = '';
      errorEl.hidden = true;
    }
  };

  input.addEventListener('input', () => {
    if (!errorEl.hidden) {
      setError(null);
    }
  });

  const tryClose = () => {
    if (!submitting) {
      closeDialog();
    }
  };

  cancelBtn.addEventListener('click', tryClose);
  scrim.addEventListener('click', (event) => {
    if (event.target === scrim) {
      tryClose();
    }
  });

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      tryClose();
    }
  };
  window.addEventListener('keydown', onKeyDown);

  dialog.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submitting) {
      return;
    }

    const validationError = validateEntryName(input.value, '文件夹名称');
    if (validationError) {
      setError(validationError);
      input.focus();
      return;
    }

    const folderName = input.value.trim();
    submitting = true;
    setError(null);
    input.disabled = true;
    cancelBtn.disabled = true;
    confirmBtn.disabled = true;
    confirmBtn.textContent = '创建中...';

    try {
      await createFolder(targetDir, folderName);
      closeDialog();
      void loadDirectory(currentPath, true);
    } catch (error) {
      submitting = false;
      if (error instanceof ApiError && error.status === 401) {
        closeDialog();
        handleUnauthorized();
        return;
      }
      input.disabled = false;
      cancelBtn.disabled = false;
      confirmBtn.disabled = false;
      confirmBtn.textContent = '创建';
      setError(
        error instanceof ApiError
          ? error.message
          : error instanceof Error && error.message
            ? error.message
            : '创建文件夹失败',
      );
      input.focus();
    }
  });

  activeDialogCleanup = () => {
    window.removeEventListener('keydown', onKeyDown);
    scrim.remove();
  };

  input.focus();
}

function openRenameDialog(item: DriveItem): void {
  if (!driveDom) {
    return;
  }
  closeDialog();

  const targetDir = currentPath;
  let submitting = false;

  const scrim = document.createElement('div');
  scrim.className = 'md-dialog-scrim';

  const dialog = document.createElement('form');
  dialog.className = 'md-dialog';
  dialog.noValidate = true;
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', 'rename-dialog-title');

  const title = document.createElement('h2');
  title.id = 'rename-dialog-title';
  title.className = 'md-dialog__title';
  title.textContent = '重命名';

  const field = document.createElement('div');
  field.className = 'md-field';

  const input = document.createElement('input');
  input.id = 'rename-name-input';
  input.className = 'md-field__input';
  input.type = 'text';
  input.value = item.name;
  input.placeholder = ' ';
  input.autocomplete = 'off';
  input.maxLength = 255;

  const label = document.createElement('label');
  label.className = 'md-field__label';
  label.htmlFor = 'rename-name-input';
  label.textContent = '新名称';

  field.append(input, label);

  const errorEl = document.createElement('p');
  errorEl.className = 'md-dialog__error';
  errorEl.setAttribute('role', 'alert');
  errorEl.hidden = true;

  const actions = document.createElement('div');
  actions.className = 'md-dialog__actions';

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'md-btn md-btn--text';
  cancelBtn.textContent = '取消';
  attachRipple(cancelBtn);

  const confirmBtn = document.createElement('button');
  confirmBtn.type = 'submit';
  confirmBtn.className = 'md-btn md-btn--text md-btn--text-primary';
  confirmBtn.textContent = '重命名';
  attachRipple(confirmBtn);

  actions.append(cancelBtn, confirmBtn);
  dialog.append(title, field, errorEl, actions);
  scrim.appendChild(dialog);
  driveDom.portal.appendChild(scrim);

  const setError = (message: string | null) => {
    if (message) {
      field.classList.add('md-field--error');
      errorEl.textContent = message;
      errorEl.hidden = false;
    } else {
      field.classList.remove('md-field--error');
      errorEl.textContent = '';
      errorEl.hidden = true;
    }
  };

  input.addEventListener('input', () => {
    if (!errorEl.hidden) {
      setError(null);
    }
  });

  const tryClose = () => {
    if (!submitting) {
      closeDialog();
    }
  };

  cancelBtn.addEventListener('click', tryClose);
  scrim.addEventListener('click', (event) => {
    if (event.target === scrim) {
      tryClose();
    }
  });

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      tryClose();
    }
  };
  window.addEventListener('keydown', onKeyDown);

  dialog.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submitting) {
      return;
    }

    const validationError = validateEntryName(input.value, '新名称');
    if (validationError) {
      setError(validationError);
      input.focus();
      return;
    }

    const newName = input.value.trim();
    if (newName === item.name) {
      closeDialog();
      return;
    }

    submitting = true;
    setError(null);
    input.disabled = true;
    cancelBtn.disabled = true;
    confirmBtn.disabled = true;
    confirmBtn.textContent = '重命名中...';

    try {
      await renameItem(targetDir, item.name, newName);
      closeDialog();
      void loadDirectory(currentPath, true);
      showSnackbarMessage('已重命名', false, 2500);
    } catch (error) {
      submitting = false;
      if (error instanceof ApiError && error.status === 401) {
        closeDialog();
        handleUnauthorized();
        return;
      }
      input.disabled = false;
      cancelBtn.disabled = false;
      confirmBtn.disabled = false;
      confirmBtn.textContent = '重命名';
      setError(
        error instanceof ApiError
          ? error.message
          : error instanceof Error && error.message
            ? error.message
            : '重命名失败',
      );
      input.focus();
    }
  });

  activeDialogCleanup = () => {
    window.removeEventListener('keydown', onKeyDown);
    scrim.remove();
  };

  input.focus();
  if (!item.isDir) {
    const lastDot = item.name.lastIndexOf('.');
    if (lastDot > 0) {
      input.setSelectionRange(0, lastDot);
    } else {
      input.select();
    }
  } else {
    input.select();
  }
}

async function copyShareUrl(url: string, fallbackInput: HTMLInputElement): Promise<boolean> {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(url);
      return true;
    } catch {
      // Fall back to input selection + execCommand.
    }
  }
  try {
    fallbackInput.focus();
    fallbackInput.select();
    fallbackInput.setSelectionRange(0, url.length);
    return document.execCommand('copy');
  } catch {
    return false;
  }
}

function openShareDialog(item: DriveItem): void {
  if (!driveDom) {
    return;
  }
  closeDialog();

  const targetDir = currentPath;
  let creating = true;
  let closed = false;
  let copyResetTimer: number | null = null;

  const scrim = document.createElement('div');
  scrim.className = 'md-dialog-scrim';

  const dialog = document.createElement('div');
  dialog.className = 'md-dialog';
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', 'share-dialog-title');

  const title = document.createElement('h2');
  title.id = 'share-dialog-title';
  title.className = 'md-dialog__title';
  title.textContent = '分享';

  const content = document.createElement('div');
  const loadingText = document.createElement('p');
  loadingText.className = 'md-dialog__body';
  loadingText.textContent = '正在创建分享链接...';
  content.appendChild(loadingText);

  const actions = document.createElement('div');
  actions.className = 'md-dialog__actions';

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'md-btn md-btn--text';
  closeBtn.textContent = '关闭';
  closeBtn.disabled = true;
  attachRipple(closeBtn);

  actions.appendChild(closeBtn);
  dialog.append(title, content, actions);
  scrim.appendChild(dialog);
  driveDom.portal.appendChild(scrim);

  const tryClose = () => {
    if (!creating) {
      closeDialog();
    }
  };

  closeBtn.addEventListener('click', tryClose);
  scrim.addEventListener('click', (event) => {
    if (event.target === scrim) {
      tryClose();
    }
  });

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      tryClose();
    }
  };
  window.addEventListener('keydown', onKeyDown);

  activeDialogCleanup = () => {
    closed = true;
    if (copyResetTimer !== null) {
      window.clearTimeout(copyResetTimer);
      copyResetTimer = null;
    }
    window.removeEventListener('keydown', onKeyDown);
    scrim.remove();
  };

  void (async () => {
    try {
      const share = await createShare(targetDir, item.name);
      if (closed) {
        return;
      }

      creating = false;
      closeBtn.disabled = false;

      const field = document.createElement('div');
      field.className = 'md-field';

      const urlInput = document.createElement('input');
      urlInput.id = 'share-url-input';
      urlInput.className = 'md-field__input md-field__input--readonly';
      urlInput.type = 'text';
      urlInput.readOnly = true;
      urlInput.value = share.url;
      urlInput.placeholder = ' ';
      urlInput.setAttribute('aria-label', '分享链接');

      const selectAllUrl = () => {
        urlInput.select();
      };
      urlInput.addEventListener('focus', selectAllUrl);
      urlInput.addEventListener('click', selectAllUrl);

      const urlLabel = document.createElement('label');
      urlLabel.className = 'md-field__label';
      urlLabel.htmlFor = 'share-url-input';
      urlLabel.textContent = '分享链接';

      field.append(urlInput, urlLabel);

      const hintEl = document.createElement('p');
      hintEl.className = 'md-dialog__hint';
      const expiryFormatted = formatExpiryTimestamp(share.expiresAt);
      hintEl.textContent = expiryFormatted
        ? `有效期 24 小时（至 ${expiryFormatted}）`
        : '有效期 24 小时';

      const statusEl = document.createElement('p');
      statusEl.className = 'md-dialog__status';
      statusEl.setAttribute('aria-live', 'polite');
      statusEl.hidden = true;

      content.replaceChildren(field, hintEl, statusEl);

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'md-btn md-btn--text md-btn--text-primary';
      copyBtn.textContent = '复制链接';
      attachRipple(copyBtn);

      copyBtn.addEventListener('click', async () => {
        const copied = await copyShareUrl(share.url, urlInput);
        if (closed) {
          return;
        }
        if (copied) {
          copyBtn.textContent = '已复制';
          statusEl.textContent = '已复制到剪贴板';
          statusEl.hidden = false;
          if (copyResetTimer !== null) {
            window.clearTimeout(copyResetTimer);
          }
          copyResetTimer = window.setTimeout(() => {
            if (!closed) {
              copyBtn.textContent = '复制链接';
            }
          }, 2000);
        } else {
          urlInput.focus();
          urlInput.select();
          statusEl.textContent = '请按 Ctrl+C 复制链接';
          statusEl.hidden = false;
        }
      });

      actions.appendChild(copyBtn);
      copyBtn.focus();

      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        void navigator.clipboard
          .writeText(share.url)
          .then(() => {
            if (!closed) {
              statusEl.textContent = '已自动复制到剪贴板';
              statusEl.hidden = false;
            }
          })
          .catch(() => {
            // Best-effort auto-copy; user can use the copy button.
          });
      }
    } catch (error) {
      if (closed) {
        return;
      }

      creating = false;
      if (error instanceof ApiError && error.status === 401) {
        closeDialog();
        handleUnauthorized();
        return;
      }

      const errorEl = document.createElement('p');
      errorEl.className = 'md-dialog__error';
      errorEl.setAttribute('role', 'alert');
      errorEl.textContent =
        error instanceof ApiError
          ? error.message
          : error instanceof Error && error.message
            ? error.message
            : '创建分享链接失败';
      content.replaceChildren(errorEl);

      closeBtn.disabled = false;
      closeBtn.focus();
    }
  })();
}

function openDeleteDialog(item: DriveItem): void {
  if (!driveDom) {
    return;
  }
  closeDialog();

  const targetDir = currentPath;
  let submitting = false;

  const scrim = document.createElement('div');
  scrim.className = 'md-dialog-scrim';

  const dialog = document.createElement('div');
  dialog.className = 'md-dialog';
  dialog.setAttribute('role', 'alertdialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', 'delete-dialog-title');

  const title = document.createElement('h2');
  title.id = 'delete-dialog-title';
  title.className = 'md-dialog__title';
  title.textContent = '删除';

  const body = document.createElement('p');
  body.className = 'md-dialog__body';
  body.textContent = `确定要删除“${item.name}”吗？`;

  const errorEl = document.createElement('p');
  errorEl.className = 'md-dialog__error';
  errorEl.setAttribute('role', 'alert');
  errorEl.hidden = true;

  const actions = document.createElement('div');
  actions.className = 'md-dialog__actions';

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'md-btn md-btn--text';
  cancelBtn.textContent = '取消';
  attachRipple(cancelBtn);

  const confirmBtn = document.createElement('button');
  confirmBtn.type = 'button';
  confirmBtn.className = 'md-btn md-btn--text md-btn--text-danger';
  confirmBtn.textContent = '删除';
  attachRipple(confirmBtn);

  actions.append(cancelBtn, confirmBtn);
  dialog.append(title, body, errorEl, actions);
  scrim.appendChild(dialog);
  driveDom.portal.appendChild(scrim);

  const tryClose = () => {
    if (!submitting) {
      closeDialog();
    }
  };

  cancelBtn.addEventListener('click', tryClose);
  scrim.addEventListener('click', (event) => {
    if (event.target === scrim) {
      tryClose();
    }
  });

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      tryClose();
    }
  };
  window.addEventListener('keydown', onKeyDown);

  confirmBtn.addEventListener('click', async () => {
    if (submitting) {
      return;
    }

    submitting = true;
    errorEl.hidden = true;
    cancelBtn.disabled = true;
    confirmBtn.disabled = true;
    confirmBtn.textContent = '删除中...';

    try {
      await deleteItems(targetDir, [item.name]);
      closeDialog();
      void loadDirectory(currentPath, true);
    } catch (error) {
      submitting = false;
      if (error instanceof ApiError && error.status === 401) {
        closeDialog();
        handleUnauthorized();
        return;
      }
      cancelBtn.disabled = false;
      confirmBtn.disabled = false;
      confirmBtn.textContent = '删除';
      errorEl.textContent =
        error instanceof ApiError
          ? error.message
          : error instanceof Error && error.message
            ? error.message
            : '删除失败';
      errorEl.hidden = false;
    }
  });

  activeDialogCleanup = () => {
    window.removeEventListener('keydown', onKeyDown);
    scrim.remove();
  };

  confirmBtn.focus();
}

function ensureSnackbar(): void {
  if (snackbarEl || !driveDom) {
    return;
  }

  const bar = document.createElement('div');
  bar.className = 'md-snackbar';
  bar.setAttribute('role', 'status');
  bar.setAttribute('aria-live', 'polite');

  const row = document.createElement('div');
  row.className = 'md-snackbar__row';

  const text = document.createElement('span');
  text.className = 'md-snackbar__text';

  const percent = document.createElement('span');
  percent.className = 'md-snackbar__percent';

  row.append(text, percent);

  const track = document.createElement('div');
  track.className = 'md-snackbar__track';

  const fill = document.createElement('div');
  fill.className = 'md-snackbar__fill';
  fill.style.width = '0%';

  track.appendChild(fill);
  bar.append(row, track);
  driveDom.portal.appendChild(bar);

  snackbarEl = bar;
  snackbarTextEl = text;
  snackbarPercentEl = percent;
  snackbarTrackEl = track;
  snackbarFillEl = fill;
}

function hideSnackbar(): void {
  if (snackbarTimer !== null) {
    window.clearTimeout(snackbarTimer);
    snackbarTimer = null;
  }
  if (snackbarEl) {
    snackbarEl.remove();
    snackbarEl = null;
    snackbarTextEl = null;
    snackbarPercentEl = null;
    snackbarTrackEl = null;
    snackbarFillEl = null;
  }
}

function showUploadProgress(
  fileName: string,
  currentIndex: number,
  total: number,
  percent: number,
): void {
  if (viewMode !== 'drive') {
    return;
  }
  if (snackbarTimer !== null) {
    window.clearTimeout(snackbarTimer);
    snackbarTimer = null;
  }
  ensureSnackbar();
  if (!snackbarEl || !snackbarTextEl || !snackbarPercentEl || !snackbarTrackEl || !snackbarFillEl) {
    return;
  }

  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  snackbarEl.classList.remove('md-snackbar--error');
  snackbarTextEl.textContent =
    total > 1 ? `正在上传 (${currentIndex}/${total}) ${fileName}` : `正在上传 ${fileName}`;
  snackbarPercentEl.textContent = `${clamped}%`;
  snackbarPercentEl.hidden = false;
  snackbarTrackEl.hidden = false;
  snackbarFillEl.style.width = `${clamped}%`;
}

function showSnackbarMessage(message: string, isError: boolean, durationMs = 3500): void {
  if (viewMode !== 'drive') {
    return;
  }
  if (snackbarTimer !== null) {
    window.clearTimeout(snackbarTimer);
    snackbarTimer = null;
  }
  ensureSnackbar();
  if (!snackbarEl || !snackbarTextEl || !snackbarPercentEl || !snackbarTrackEl) {
    return;
  }

  snackbarEl.classList.toggle('md-snackbar--error', isError);
  snackbarTextEl.textContent = message;
  snackbarPercentEl.textContent = '';
  snackbarPercentEl.hidden = true;
  snackbarTrackEl.hidden = true;

  snackbarTimer = window.setTimeout(() => {
    hideSnackbar();
  }, durationMs);
}

function extractDroppedFiles(dataTransfer: DataTransfer): {
  files: File[];
  skippedDirectories: number;
} {
  const files: File[] = [];
  let skippedDirectories = 0;

  if (dataTransfer.items && dataTransfer.items.length > 0) {
    for (const item of Array.from(dataTransfer.items)) {
      if (item.kind !== 'file') {
        continue;
      }
      const entry = typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null;
      if (entry && entry.isDirectory) {
        skippedDirectories += 1;
        continue;
      }
      const file = item.getAsFile();
      if (file) {
        files.push(file);
      }
    }
    return { files, skippedDirectories };
  }

  return { files: Array.from(dataTransfer.files), skippedDirectories: 0 };
}

function enqueueUploads(files: File[]): void {
  if (viewMode !== 'drive' || files.length === 0) {
    return;
  }

  const targetDir = currentPath;
  for (const file of files) {
    uploadQueue.push({ file, dirPath: targetDir });
  }

  if (!isUploading) {
    uploadBatchTotal = uploadQueue.length;
    uploadBatchDone = 0;
    uploadBatchSucceeded = 0;
    uploadBatchFailed = 0;
    uploadLastError = null;
    void processUploadQueue();
  } else {
    uploadBatchTotal += files.length;
  }
}

async function processUploadQueue(): Promise<void> {
  isUploading = true;

  while (uploadQueue.length > 0 && viewMode === 'drive') {
    const task = uploadQueue.shift();
    if (!task) {
      break;
    }

    const index = uploadBatchDone + 1;
    const total = uploadBatchTotal;
    showUploadProgress(task.file.name, index, total, 0);

    try {
      const targetPath = joinPath(task.dirPath, task.file.name);
      await uploadFile(targetPath, task.file, (loaded, expectedTotal) => {
        const pct = expectedTotal > 0 ? (loaded / expectedTotal) * 100 : 100;
        showUploadProgress(task.file.name, index, uploadBatchTotal, pct);
      });
      uploadBatchSucceeded += 1;
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        uploadQueue.length = 0;
        isUploading = false;
        handleUnauthorized();
        return;
      }
      uploadBatchFailed += 1;
      uploadLastError =
        error instanceof ApiError
          ? error.message
          : error instanceof Error && error.message
            ? error.message
            : '上传失败';
    }

    uploadBatchDone += 1;
  }

  isUploading = false;

  if (viewMode !== 'drive') {
    return;
  }

  if (uploadBatchSucceeded > 0) {
    void loadDirectory(currentPath, true);
  }

  if (uploadBatchFailed === 0 && uploadBatchSucceeded > 0) {
    const label = uploadBatchSucceeded === 1 ? '上传完成' : `已上传 ${uploadBatchSucceeded} 个文件`;
    showSnackbarMessage(label, false, 3000);
  } else if (uploadBatchFailed > 0) {
    const prefix =
      uploadBatchSucceeded > 0
        ? `已上传 ${uploadBatchSucceeded} 个，${uploadBatchFailed} 个失败`
        : '上传失败';
    const detail = uploadLastError ? `：${uploadLastError}` : '';
    showSnackbarMessage(`${prefix}${detail}`, true, 5000);
  }
}

function isFileDrag(event: DragEvent): boolean {
  const types = event.dataTransfer?.types;
  return Boolean(types && Array.from(types).includes('Files'));
}

function setDragOverlayVisible(visible: boolean): void {
  if (!driveDom) {
    return;
  }
  driveDom.dropOverlay.hidden = !visible;
}

function resetDragOverlay(): void {
  dragDepth = 0;
  setDragOverlayVisible(false);
}

function bindGlobalDragAndDrop(): void {
  window.addEventListener('dragenter', (event) => {
    if (viewMode !== 'drive' || activeDialogCleanup !== null || !isFileDrag(event)) {
      return;
    }
    event.preventDefault();
    dragDepth += 1;
    setDragOverlayVisible(true);
  });

  window.addEventListener('dragover', (event) => {
    if (viewMode !== 'drive' || activeDialogCleanup !== null || !isFileDrag(event)) {
      return;
    }
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'copy';
    }
  });

  window.addEventListener('dragleave', (event) => {
    if (viewMode !== 'drive' || dragDepth <= 0) {
      return;
    }
    event.preventDefault();
    dragDepth -= 1;
    if (dragDepth <= 0) {
      resetDragOverlay();
    }
  });

  window.addEventListener('drop', (event) => {
    if (viewMode !== 'drive' || activeDialogCleanup !== null || !isFileDrag(event)) {
      return;
    }
    event.preventDefault();
    resetDragOverlay();
    closeContextMenu();

    if (!event.dataTransfer) {
      return;
    }
    const { files, skippedDirectories } = extractDroppedFiles(event.dataTransfer);
    if (files.length > 0) {
      enqueueUploads(files);
    } else if (skippedDirectories > 0) {
      showSnackbarMessage('暂不支持直接拖入文件夹，请拖入文件', true, 4000);
    }
  });

  window.addEventListener('dragend', resetDragOverlay);
  window.addEventListener('blur', resetDragOverlay);
}

/* ==========================================================================
   Public Share Page (/share/<uuid>)
   ========================================================================== */

function renderShareLoading(): void {
  const shell = document.createElement('div');
  shell.className = 'app-shell';

  const stage = document.createElement('main');
  stage.className = 'share-stage';

  const card = document.createElement('section');
  card.className = 'share-card share-card--center';
  card.setAttribute('aria-busy', 'true');

  const progressBar = createIndeterminateProgress(false);

  const statusText = document.createElement('p');
  statusText.className = 'share-status-text';
  statusText.textContent = '正在加载...';

  card.append(progressBar, statusText);
  stage.appendChild(card);
  shell.append(stage, createFooter());
  appRoot.replaceChildren(shell);
}

function renderShareError(message: string, onRetry?: () => void): void {
  const shell = document.createElement('div');
  shell.className = 'app-shell';

  const stage = document.createElement('main');
  stage.className = 'share-stage';

  const card = document.createElement('section');
  card.className = 'share-card share-card--center';

  const errorText = document.createElement('p');
  errorText.className = 'share-error-text';
  errorText.setAttribute('role', 'alert');
  errorText.textContent = message;

  card.appendChild(errorText);

  if (onRetry) {
    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'md-btn md-btn--text md-btn--text-primary';
    retryBtn.textContent = '重试';
    attachRipple(retryBtn);
    retryBtn.addEventListener('click', onRetry);
    card.appendChild(retryBtn);
  }

  stage.appendChild(card);
  shell.append(stage, createFooter());
  appRoot.replaceChildren(shell);
}

function renderFileShareView(share: PublicFileShare): void {
  document.title = `${share.name} - Drive`;

  const shell = document.createElement('div');
  shell.className = 'app-shell';

  const stage = document.createElement('main');
  stage.className = 'share-stage';

  const card = document.createElement('section');
  card.className = 'share-card';
  card.setAttribute('aria-label', '文件分享');

  const header = document.createElement('div');
  header.className = 'share-file-header';
  header.innerHTML = SHARE_FILE_ICON;

  const title = document.createElement('h1');
  title.className = 'share-file-title';
  title.textContent = share.name;
  header.appendChild(title);

  const meta = document.createElement('div');
  meta.className = 'share-file-meta';

  const sizeLine = document.createElement('span');
  sizeLine.textContent = `大小：${formatFileSize(share.size)}`;
  meta.appendChild(sizeLine);

  const expiryFormatted = formatExpiryTimestamp(share.expiresAt);
  if (expiryFormatted) {
    const expiryLine = document.createElement('span');
    expiryLine.textContent = `有效期至 ${expiryFormatted}`;
    meta.appendChild(expiryLine);
  }

  const downloadBtn = document.createElement('button');
  downloadBtn.type = 'button';
  downloadBtn.className = 'md-btn md-btn--contained share-download-btn';
  downloadBtn.textContent = '下载';
  attachRipple(downloadBtn);
  downloadBtn.addEventListener('click', () => {
    triggerDownloadUrl(getPublicShareDownloadUrl(share.id), share.name);
  });

  card.append(header, meta, downloadBtn);
  stage.appendChild(card);
  shell.append(stage, createFooter());
  appRoot.replaceChildren(shell);
}

function renderFolderShareView(shareId: string, initialShare: PublicFolderShare): void {
  document.title = `${initialShare.name} - Drive`;

  let sharePath = normalizePath(initialShare.path || '/');
  let shareItems = sortDriveItems(initialShare.items);
  let shareLoading = false;
  let shareListError: string | null = null;

  const shell = document.createElement('div');
  shell.className = 'app-shell';

  const main = document.createElement('main');
  main.className = 'drive-main';

  const fileCard = document.createElement('section');
  fileCard.className = 'file-card';
  fileCard.setAttribute('aria-label', '文件夹分享');

  const progressBar = createIndeterminateProgress(true);

  const folderHeader = document.createElement('div');
  folderHeader.className = 'share-folder-header';
  folderHeader.innerHTML = FOLDER_ICON;

  const headerInfo = document.createElement('div');
  headerInfo.className = 'share-folder-header__info';

  const folderTitle = document.createElement('h1');
  folderTitle.className = 'share-folder-header__name';
  folderTitle.textContent = initialShare.name;
  folderTitle.title = initialShare.name;

  const expiryEl = document.createElement('span');
  expiryEl.className = 'share-folder-header__expiry';
  const initialExpiry = formatExpiryTimestamp(initialShare.expiresAt);
  expiryEl.textContent = initialExpiry ? `有效期至 ${initialExpiry}` : '有效期 24 小时';

  headerInfo.append(folderTitle, expiryEl);
  folderHeader.appendChild(headerInfo);

  const listRegion = document.createElement('div');
  listRegion.className = 'file-card__content';

  fileCard.append(progressBar, folderHeader, listRegion);
  main.appendChild(fileCard);
  shell.append(main, createFooter());
  appRoot.replaceChildren(shell);

  const renderList = () => {
    const fragment = document.createDocumentFragment();

    if (shareListError) {
      const errorBox = document.createElement('div');
      errorBox.className = 'file-empty file-empty--error';

      const message = document.createElement('span');
      message.textContent = shareListError;

      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'md-btn md-btn--text md-btn--text-primary';
      retryBtn.textContent = '重试';
      attachRipple(retryBtn);
      retryBtn.addEventListener('click', () => {
        void loadSubfolder(sharePath, true);
      });

      errorBox.append(message, retryBtn);
      fragment.appendChild(errorBox);
      listRegion.replaceChildren(fragment);
      return;
    }

    const hasParentRow = sharePath !== '/';
    const list = document.createElement('ul');
    list.className = 'file-list';

    if (hasParentRow) {
      const parentRow = document.createElement('li');
      parentRow.className = 'file-row';
      parentRow.tabIndex = 0;
      parentRow.setAttribute('role', 'button');
      parentRow.setAttribute('aria-label', '返回上一级目录');
      parentRow.innerHTML = PARENT_ICON;

      const nameEl = document.createElement('span');
      nameEl.className = 'file-row__name';
      nameEl.textContent = '..';

      const pathHint = document.createElement('span');
      pathHint.className = 'file-row__meta';
      pathHint.textContent = sharePath;
      pathHint.title = sharePath;

      parentRow.append(nameEl, pathHint);
      attachRipple(parentRow);

      const navigateUp = () => {
        void loadSubfolder(parentPath(sharePath), false);
      };
      parentRow.addEventListener('click', navigateUp);
      parentRow.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          navigateUp();
        }
      });

      list.appendChild(parentRow);
    }

    for (const item of shareItems) {
      const row = document.createElement('li');
      row.className = 'file-row';
      row.tabIndex = 0;
      row.setAttribute('role', 'button');
      row.innerHTML = item.isDir ? FOLDER_ICON : FILE_ICON;

      const nameEl = document.createElement('span');
      nameEl.className = 'file-row__name';
      nameEl.textContent = item.name;
      nameEl.title = item.name;

      row.appendChild(nameEl);

      if (!item.isDir) {
        const sizeEl = document.createElement('span');
        sizeEl.className = 'file-row__meta';
        sizeEl.textContent = formatFileSize(item.size);
        row.appendChild(sizeEl);
      }

      attachRipple(row);

      const activateItem = () => {
        const relPath = joinPath(sharePath, item.name);
        if (item.isDir) {
          void loadSubfolder(relPath, false);
        } else {
          triggerDownloadUrl(getPublicShareDownloadUrl(shareId, relPath), item.name);
        }
      };

      row.addEventListener('click', activateItem);
      row.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          activateItem();
        }
      });

      list.appendChild(row);
    }

    if (hasParentRow || shareItems.length > 0) {
      fragment.appendChild(list);
    }

    if (shareItems.length === 0 && !shareLoading) {
      const empty = document.createElement('div');
      empty.className = 'file-empty';
      empty.textContent = '此目录为空';
      fragment.appendChild(empty);
    } else {
      const spacer = document.createElement('div');
      spacer.className = 'file-spacer';
      fragment.appendChild(spacer);
    }

    listRegion.replaceChildren(fragment);
  };

  const loadSubfolder = async (nextPath: string, refresh: boolean) => {
    const targetPath = normalizePath(nextPath);
    shareAbortController?.abort();
    const controller = new AbortController();
    shareAbortController = controller;
    const seq = ++shareRequestSeq;

    shareLoading = true;
    shareListError = null;
    progressBar.hidden = false;

    try {
      const info = await getPublicShare(shareId, targetPath, refresh, controller.signal);
      if (seq !== shareRequestSeq || viewMode !== 'share') {
        return;
      }
      if (!info.isDir) {
        renderFileShareView(info);
        return;
      }
      sharePath = normalizePath(info.path || targetPath);
      shareItems = sortDriveItems(info.items);
      shareLoading = false;
      shareListError = null;
      progressBar.hidden = true;
      renderList();
    } catch (error) {
      if (controller.signal.aborted || seq !== shareRequestSeq || viewMode !== 'share') {
        return;
      }
      shareLoading = false;
      progressBar.hidden = true;

      if (error instanceof ApiError && error.status === 404) {
        renderShareError(error.message);
        return;
      }

      shareListError =
        error instanceof ApiError
          ? error.message
          : error instanceof Error && error.message
            ? error.message
            : '加载目录失败，请稍后重试';
      renderList();
    }
  };

  renderList();
}

async function enterShareView(shareId: string): Promise<void> {
  viewMode = 'share';
  driveDom = null;
  clearOverlays();
  renderShareLoading();

  shareAbortController?.abort();
  const controller = new AbortController();
  shareAbortController = controller;
  const seq = ++shareRequestSeq;

  try {
    const info = await getPublicShare(shareId, '/', false, controller.signal);
    if (seq !== shareRequestSeq || viewMode !== 'share') {
      return;
    }
    if (info.isDir) {
      renderFolderShareView(info.id, info);
    } else {
      renderFileShareView(info);
    }
  } catch (error) {
    if (controller.signal.aborted || seq !== shareRequestSeq || viewMode !== 'share') {
      return;
    }
    if (error instanceof ApiError && error.status === 404) {
      renderShareError(error.message);
      return;
    }
    const message =
      error instanceof ApiError
        ? error.message
        : error instanceof Error && error.message
          ? error.message
          : '加载分享内容失败，请稍后重试';
    renderShareError(message, () => {
      void enterShareView(shareId);
    });
  }
}

function matchSharePath(pathname: string): string | null {
  const match = pathname.match(/^\/share\/([^/]+)\/?$/);
  if (!match || !match[1]) {
    return null;
  }
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

async function bootstrap(): Promise<void> {
  const shareId = matchSharePath(window.location.pathname);
  if (shareId) {
    await enterShareView(shareId);
    return;
  }

  bindGlobalDragAndDrop();
  renderBoot();

  try {
    const session = await getSession();
    if (session) {
      enterDrive(session.username);
      return;
    }
    renderLogin();
  } catch {
    renderLogin();
  }
}

void bootstrap();
