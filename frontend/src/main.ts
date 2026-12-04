import './styles.css';

import { mountAdminDashboard, type AdminDashboardController } from './admin';
import {
  ApiError,
  createFolder,
  createShare,
  deleteItems,
  getDownloadUrl,
  getSession,
  listDirectory,
  login,
  logout,
  renameItem,
  uploadFile,
  type AdminUserRecord,
  type SessionUser,
} from './api';
import {
  CLOUD_UPLOAD_ICON,
  GITHUB_ICON,
  PARENT_ICON,
  REFRESH_ICON,
  VISIBILITY_ICON,
  VISIBILITY_OFF_ICON,
  getEntryIcon,
} from './icons';
import { mountShareView } from './share';
import { setUploadBarOffset, showToast } from './toast';
import {
  animateRemoveScrim,
  attachRipple,
  copyToClipboard,
  createFooter,
  createIndeterminateProgress,
  formatExpiryTimestamp,
  formatFileSize,
  formatModifiedDate,
  joinPath,
  normalizePath,
  parentPath,
  sortDriveItems,
  triggerDownloadUrl,
  validateEntryName,
  type DriveItem,
} from './utils';

interface UploadTask {
  file: File;
  dirPath: string;
}

interface ShellDomRefs {
  greeting: HTMLElement;
  homeNavBtn: HTMLButtonElement;
  adminNavBtn: HTMLButtonElement | null;
  main: HTMLElement;
  portal: HTMLElement;
  uploadInput: HTMLInputElement;
}

interface DriveDomRefs {
  fileCard: HTMLElement;
  breadcrumbNav: HTMLElement;
  refreshBtn: HTMLButtonElement;
  progressBar: HTMLElement;
  listRegion: HTMLElement;
  dropOverlay: HTMLElement;
}

const GITHUB_URL = 'https://github.com/Hylfrd/drive';

const rootEl = document.getElementById('app');
if (!rootEl) {
  throw new Error('Root element #app not found');
}
const appRoot: HTMLElement = rootEl;

let viewMode: 'booting' | 'login' | 'drive' | 'share' = 'booting';
let activeTab: 'files' | 'admin' = 'files';
let currentUser: SessionUser | null = null;
let currentPath = '/';
let currentItems: DriveItem[] = [];
let listLoading = false;
let listError: string | null = null;
let listRequestSeq = 0;
let listAbortController: AbortController | null = null;

let shellDom: ShellDomRefs | null = null;
let driveDom: DriveDomRefs | null = null;
let adminController: AdminDashboardController | null = null;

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

// Dedicated upload progress bar state (separate from animated action toasts)
let uploadBarEl: HTMLElement | null = null;
let uploadBarTextEl: HTMLElement | null = null;
let uploadBarPercentEl: HTMLElement | null = null;
let uploadBarFillEl: HTMLElement | null = null;

function clearOverlays(): void {
  closeContextMenu();
  closeDialog();
  hideUploadBar();
  resetDragOverlay();
}

function renderBoot(): void {
  viewMode = 'booting';
  shellDom = null;
  driveDom = null;
  adminController?.destroy();
  adminController = null;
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
  activeTab = 'files';
  document.title = 'Drive';
  currentUser = null;
  currentPath = '/';
  currentItems = [];
  listError = null;
  listLoading = false;
  listAbortController?.abort();
  listAbortController = null;
  uploadQueue.length = 0;
  isUploading = false;
  adminController?.destroy();
  adminController = null;
  shellDom = null;
  driveDom = null;
  clearOverlays();

  const shell = document.createElement('div');
  shell.className = 'app-shell';

  const stage = document.createElement('main');
  stage.className = 'login-stage';

  const form = document.createElement('form');
  form.className = 'login-card';
  form.noValidate = true;

  // Username Outlined Field
  const usernameField = document.createElement('div');
  usernameField.className = 'md-field';

  const usernameInput = document.createElement('input');
  usernameInput.id = 'login-username';
  usernameInput.className = 'md-field__input';
  usernameInput.type = 'text';
  usernameInput.placeholder = ' ';
  usernameInput.autocomplete = 'username';
  usernameInput.spellcheck = false;
  usernameInput.setAttribute('aria-label', '账号');

  const usernameLabel = document.createElement('label');
  usernameLabel.className = 'md-field__label';
  usernameLabel.htmlFor = 'login-username';
  usernameLabel.textContent = '账号';

  usernameField.append(usernameInput, usernameLabel);

  // Password Outlined Field with MD2 visibility toggle
  const passwordField = document.createElement('div');
  passwordField.className = 'md-field md-field--with-trailing';

  const passwordInput = document.createElement('input');
  passwordInput.id = 'login-password';
  passwordInput.className = 'md-field__input';
  passwordInput.type = 'password';
  passwordInput.placeholder = ' ';
  passwordInput.autocomplete = 'current-password';
  passwordInput.spellcheck = false;
  passwordInput.setAttribute('aria-label', '密码');

  const passwordLabel = document.createElement('label');
  passwordLabel.className = 'md-field__label';
  passwordLabel.htmlFor = 'login-password';
  passwordLabel.textContent = '密码';

  const togglePwBtn = document.createElement('button');
  togglePwBtn.type = 'button';
  togglePwBtn.className = 'md-field__trailing-btn';
  togglePwBtn.innerHTML = VISIBILITY_ICON;
  togglePwBtn.setAttribute('aria-label', '显示密码');
  togglePwBtn.setAttribute('aria-pressed', 'false');
  togglePwBtn.tabIndex = -1;

  togglePwBtn.addEventListener('click', () => {
    const visible = passwordInput.type === 'text';
    passwordInput.type = visible ? 'password' : 'text';
    togglePwBtn.innerHTML = visible ? VISIBILITY_ICON : VISIBILITY_OFF_ICON;
    togglePwBtn.setAttribute('aria-label', visible ? '显示密码' : '隐藏密码');
    togglePwBtn.setAttribute('aria-pressed', visible ? 'false' : 'true');
    passwordInput.focus();
  });

  passwordField.append(passwordInput, passwordLabel, togglePwBtn);

  const submitBtn = document.createElement('button');
  submitBtn.type = 'submit';
  submitBtn.className = 'md-btn md-btn--contained login-submit';
  submitBtn.textContent = '登录';
  attachRipple(submitBtn);

  const errorEl = document.createElement('p');
  errorEl.className = 'form-error';
  errorEl.setAttribute('role', 'alert');
  errorEl.hidden = true;

  const setError = (message: string | null, fieldTarget?: 'username' | 'password' | 'both') => {
    usernameField.classList.toggle(
      'md-field--error',
      Boolean(message && (fieldTarget === 'username' || fieldTarget === 'both')),
    );
    passwordField.classList.toggle(
      'md-field--error',
      Boolean(message && (fieldTarget === 'password' || fieldTarget === 'both')),
    );
    if (message) {
      errorEl.textContent = message;
      errorEl.hidden = false;
    } else {
      errorEl.textContent = '';
      errorEl.hidden = true;
    }
  };

  if (initialError) {
    setError(initialError);
  }

  const clearErrorOnInput = () => {
    if (!errorEl.hidden) {
      setError(null);
    }
  };
  usernameInput.addEventListener('input', clearErrorOnInput);
  passwordInput.addEventListener('input', clearErrorOnInput);

  let submitting = false;
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submitting) {
      return;
    }

    const username = usernameInput.value.trim();
    const password = passwordInput.value;

    if (!username) {
      setError('请输入账号', 'username');
      usernameInput.focus();
      return;
    }

    const isOpenListShortcut = username.toLowerCase() === 'openlist';
    if (!isOpenListShortcut && !password) {
      setError('请输入密码', 'password');
      passwordInput.focus();
      return;
    }

    submitting = true;
    setError(null);
    usernameInput.disabled = true;
    passwordInput.disabled = true;
    togglePwBtn.disabled = true;
    submitBtn.disabled = true;
    submitBtn.textContent = '登录中...';

    try {
      const result = await login(username, password);
      if ('redirect' in result) {
        window.location.assign(result.redirect);
        return;
      }
      enterAuthenticatedShell(result, true);
    } catch (error) {
      const message =
        error instanceof ApiError
          ? error.message
          : error instanceof Error && error.message
            ? error.message
            : '网络异常，请稍后重试';
      submitting = false;
      usernameInput.disabled = false;
      passwordInput.disabled = false;
      togglePwBtn.disabled = false;
      submitBtn.disabled = false;
      submitBtn.textContent = '登录';
      setError(message, 'both');
      passwordInput.focus();
      passwordInput.select();
    }
  });

  form.append(usernameField, passwordField, submitBtn, errorEl);
  stage.appendChild(form);
  shell.append(stage, createFooter());
  appRoot.replaceChildren(shell);

  usernameInput.focus();
}

function updateTopBarNavState(): void {
  if (!shellDom) {
    return;
  }
  shellDom.homeNavBtn.classList.toggle('top-bar__nav-btn--active', activeTab === 'files');
  if (shellDom.adminNavBtn) {
    shellDom.adminNavBtn.classList.toggle('top-bar__nav-btn--active', activeTab === 'admin');
  }
}

function enterAuthenticatedShell(user: SessionUser, fromLogin: boolean): void {
  viewMode = 'drive';
  activeTab = 'files';
  document.title = 'Drive';
  currentUser = user;
  currentPath = '/';
  currentItems = [];
  listError = null;
  adminController?.destroy();
  adminController = null;
  clearOverlays();

  const shell = document.createElement('div');
  shell.className = 'app-shell';

  // Top App Bar Banner (MD2 Elevation-4 + signature 320ms slide-down entrance)
  const header = document.createElement('header');
  header.className = 'top-bar';

  const leftGroup = document.createElement('div');
  leftGroup.className = 'top-bar__left';

  const greeting = document.createElement('span');
  greeting.className = 'top-bar__greeting';
  greeting.textContent = `欢迎您，${user.displayName}`;

  const homeNavBtn = document.createElement('button');
  homeNavBtn.type = 'button';
  homeNavBtn.className = 'md-btn md-btn--text top-bar__nav-btn top-bar__nav-btn--active';
  homeNavBtn.textContent = '首页';
  attachRipple(homeNavBtn);
  homeNavBtn.addEventListener('click', () => {
    closeContextMenu();
    if (activeTab !== 'files') {
      switchToFilesTab('/', true);
    } else {
      void loadDirectory('/', true);
    }
  });

  leftGroup.append(greeting, homeNavBtn);

  let adminNavBtn: HTMLButtonElement | null = null;
  if (user.role === 'admin') {
    adminNavBtn = document.createElement('button');
    adminNavBtn.type = 'button';
    adminNavBtn.className = 'md-btn md-btn--text top-bar__nav-btn';
    adminNavBtn.textContent = '管理';
    attachRipple(adminNavBtn);
    adminNavBtn.addEventListener('click', () => {
      if (activeTab !== 'admin') {
        switchToAdminTab();
      }
    });
    leftGroup.appendChild(adminNavBtn);
  }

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
    showToast('已退出登录', 'info');
  });

  rightGroup.append(githubLink, logoutBtn);
  header.append(leftGroup, rightGroup);

  const main = document.createElement('main');
  main.className = 'drive-main';

  const portal = document.createElement('div');

  const uploadInput = document.createElement('input');
  uploadInput.type = 'file';
  uploadInput.multiple = true;
  uploadInput.hidden = true;
  uploadInput.addEventListener('change', () => {
    const files = uploadInput.files ? Array.from(uploadInput.files) : [];
    uploadInput.value = '';
    if (files.length === 0) {
      return;
    }
    if (!currentUser?.permissions.upload) {
      showToast('当前账号没有上传权限', 'warning');
      return;
    }
    enqueueUploads(files);
  });

  shell.append(header, main, createFooter(), portal, uploadInput);
  appRoot.replaceChildren(shell);

  shellDom = {
    greeting,
    homeNavBtn,
    adminNavBtn,
    main,
    portal,
    uploadInput,
  };

  if (fromLogin) {
    showToast(`欢迎回来，${user.displayName}`, 'success');
  }

  switchToFilesTab('/', false);
}

function handleSelfUpdated(updated: AdminUserRecord): void {
  if (!currentUser || !shellDom) {
    return;
  }
  currentUser = {
    username: updated.username,
    displayName: updated.displayName,
    role: updated.role,
    permissions: { ...updated.permissions },
  };
  shellDom.greeting.textContent = `欢迎您，${currentUser.displayName}`;
  if (currentUser.role !== 'admin' && shellDom.adminNavBtn) {
    shellDom.adminNavBtn.remove();
    shellDom.adminNavBtn = null;
    if (activeTab === 'admin') {
      switchToFilesTab('/', true);
    }
  }
}

function switchToFilesTab(targetPath: string, refresh: boolean): void {
  if (!shellDom) {
    return;
  }
  adminController?.destroy();
  adminController = null;
  closeContextMenu();
  closeDialog();
  activeTab = 'files';
  updateTopBarNavState();

  const fileCard = document.createElement('section');
  fileCard.className = 'file-card';
  fileCard.setAttribute('aria-label', '文件列表');

  const progressBar = createIndeterminateProgress(true);

  // Subtle 40px top breadcrumb + refresh strip inside file card
  const driveBar = document.createElement('div');
  driveBar.className = 'drive-bar';

  const breadcrumbNav = document.createElement('nav');
  breadcrumbNav.className = 'breadcrumbs';
  breadcrumbNav.setAttribute('aria-label', '当前路径');

  const refreshBtn = document.createElement('button');
  refreshBtn.type = 'button';
  refreshBtn.className = 'md-icon-btn md-icon-btn--sm';
  refreshBtn.innerHTML = REFRESH_ICON;
  refreshBtn.setAttribute('aria-label', '刷新');
  refreshBtn.title = '刷新';
  attachRipple(refreshBtn);
  refreshBtn.addEventListener('click', () => {
    closeContextMenu();
    void loadDirectory(currentPath, true);
  });

  driveBar.append(breadcrumbNav, refreshBtn);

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

  fileCard.append(progressBar, driveBar, listRegion, dropOverlay);

  shellDom.main.replaceChildren(fileCard);
  shellDom.main.oncontextmenu = (event) => {
    if (activeTab !== 'files') {
      return;
    }
    event.preventDefault();
    const targetRow = (event.target as HTMLElement | null)?.closest<HTMLElement>(
      '.file-row[data-item-name]',
    );
    const itemName = targetRow?.dataset.itemName ?? null;
    const item = itemName ? (currentItems.find((entry) => entry.name === itemName) ?? null) : null;
    openContextMenu(event.clientX, event.clientY, item);
  };

  driveDom = {
    fileCard,
    breadcrumbNav,
    refreshBtn,
    progressBar,
    listRegion,
    dropOverlay,
  };

  renderBreadcrumbs();
  void loadDirectory(targetPath, refresh);
}

function switchToAdminTab(): void {
  if (!shellDom || currentUser?.role !== 'admin') {
    return;
  }
  closeContextMenu();
  closeDialog();
  resetDragOverlay();
  listAbortController?.abort();
  listAbortController = null;
  listLoading = false;
  driveDom = null;
  shellDom.main.oncontextmenu = null;
  activeTab = 'admin';
  updateTopBarNavState();

  adminController?.destroy();
  adminController = mountAdminDashboard({
    container: shellDom.main,
    portal: shellDom.portal,
    getCurrentUser: () => currentUser,
    onUnauthorized: handleUnauthorized,
    onSelfUpdated: handleSelfUpdated,
  });
}

function handleUnauthorized(): void {
  if (viewMode === 'drive') {
    renderLogin('登录状态已失效，请重新登录');
    showToast('登录状态已失效，请重新登录', 'warning');
  }
}

function renderBreadcrumbs(): void {
  if (!driveDom) {
    return;
  }

  const fragment = document.createDocumentFragment();
  const normalized = normalizePath(currentPath);
  const segments = normalized === '/' ? [] : normalized.slice(1).split('/');

  const appendCrumb = (label: string, targetPath: string, isCurrent: boolean) => {
    if (isCurrent) {
      const currentEl = document.createElement('span');
      currentEl.className = 'breadcrumbs__current';
      currentEl.textContent = label;
      currentEl.title = label;
      fragment.appendChild(currentEl);
      return;
    }

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'breadcrumbs__item';
    btn.textContent = label;
    btn.title = label;
    btn.addEventListener('click', () => {
      closeContextMenu();
      void loadDirectory(targetPath, false);
    });
    fragment.appendChild(btn);
  };

  appendCrumb('首页', '/', segments.length === 0);

  let runningPath = '';
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    runningPath = `${runningPath}/${seg}`;

    const sep = document.createElement('span');
    sep.className = 'breadcrumbs__sep';
    sep.setAttribute('aria-hidden', 'true');
    sep.textContent = '/';
    fragment.appendChild(sep);

    appendCrumb(seg, runningPath, i === segments.length - 1);
  }

  driveDom.breadcrumbNav.replaceChildren(fragment);
  driveDom.breadcrumbNav.scrollLeft = driveDom.breadcrumbNav.scrollWidth;
}

async function loadDirectory(path: string, refresh: boolean): Promise<void> {
  if (viewMode !== 'drive' || activeTab !== 'files') {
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
    if (seq !== listRequestSeq || viewMode !== 'drive' || activeTab !== 'files') {
      return;
    }
    currentPath = normalizePath(response.path || targetPath);
    currentItems = sortDriveItems(response.items);
    listLoading = false;
    listError = null;
    updateLoadingBar();
    renderBreadcrumbs();
    renderFileList();
  } catch (error) {
    if (
      controller.signal.aborted ||
      seq !== listRequestSeq ||
      viewMode !== 'drive' ||
      activeTab !== 'files'
    ) {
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
    showToast(listError, 'error');
  }
}

function updateLoadingBar(): void {
  if (!driveDom) {
    return;
  }
  driveDom.progressBar.hidden = !listLoading;
  driveDom.refreshBtn.classList.toggle('is-spinning', listLoading);
}

function triggerFileDownload(fullPath: string, fileName: string): void {
  if (!currentUser?.permissions.download) {
    showToast('当前账号没有下载权限', 'warning');
    return;
  }
  triggerDownloadUrl(getDownloadUrl(fullPath), fileName);
  showToast(`开始下载 ${fileName}`, 'info', 2500);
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

    parentRow.appendChild(nameEl);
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
    row.innerHTML = getEntryIcon(item.name, item.isDir);

    const nameEl = document.createElement('span');
    nameEl.className = 'file-row__name';
    nameEl.textContent = item.name;
    nameEl.title = item.name;
    row.appendChild(nameEl);

    const formattedDate = formatModifiedDate(item.modified);
    if (formattedDate) {
      const dateEl = document.createElement('span');
      dateEl.className = 'file-row__date';
      dateEl.textContent = formattedDate;
      row.appendChild(dateEl);
    }

    const sizeEl = document.createElement('span');
    sizeEl.className = 'file-row__size';
    sizeEl.textContent = item.isDir ? '' : formatFileSize(item.size);
    row.appendChild(sizeEl);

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
  if (!shellDom || !driveDom || !currentUser) {
    return;
  }

  closeContextMenu();
  selectedItemName = targetItem ? targetItem.name : null;
  updateSelectedRowHighlight();

  const perms = currentUser.permissions;
  const backdrop = document.createElement('div');
  backdrop.className = 'md-menu-backdrop';

  const menu = document.createElement('div');
  menu.className = 'md-menu';
  menu.setAttribute('role', 'menu');

  // 1. 创建文件夹
  const mkdirBtn = document.createElement('button');
  mkdirBtn.type = 'button';
  mkdirBtn.className = 'md-menu__item';
  mkdirBtn.setAttribute('role', 'menuitem');
  mkdirBtn.textContent = '创建文件夹';
  mkdirBtn.disabled = !perms.mkdir;
  if (perms.mkdir) {
    mkdirBtn.addEventListener('click', () => {
      closeContextMenu();
      openMkdirDialog();
    });
  }

  // 2. 上传文件
  const uploadBtn = document.createElement('button');
  uploadBtn.type = 'button';
  uploadBtn.className = 'md-menu__item';
  uploadBtn.setAttribute('role', 'menuitem');
  uploadBtn.textContent = '上传文件';
  uploadBtn.disabled = !perms.upload;
  if (perms.upload) {
    uploadBtn.addEventListener('click', () => {
      closeContextMenu();
      shellDom?.uploadInput.click();
    });
  }

  // 3. 重命名
  const canRename = targetItem !== null && perms.rename;
  const renameBtn = document.createElement('button');
  renameBtn.type = 'button';
  renameBtn.className = 'md-menu__item';
  renameBtn.setAttribute('role', 'menuitem');
  renameBtn.textContent = '重命名';
  renameBtn.disabled = !canRename;
  if (canRename && targetItem) {
    renameBtn.addEventListener('click', () => {
      closeContextMenu();
      openRenameDialog(targetItem);
    });
  }

  // 4. 分享
  const canShare = targetItem !== null && perms.share;
  const shareBtn = document.createElement('button');
  shareBtn.type = 'button';
  shareBtn.className = 'md-menu__item';
  shareBtn.setAttribute('role', 'menuitem');
  shareBtn.textContent = '分享';
  shareBtn.disabled = !canShare;
  if (canShare && targetItem) {
    shareBtn.addEventListener('click', () => {
      closeContextMenu();
      openShareDialog(targetItem);
    });
  }

  // 5. 删除
  const canDelete = targetItem !== null && perms.delete;
  const deleteBtn = document.createElement('button');
  deleteBtn.type = 'button';
  deleteBtn.className = canDelete ? 'md-menu__item md-menu__item--danger' : 'md-menu__item';
  deleteBtn.setAttribute('role', 'menuitem');
  deleteBtn.textContent = '删除';
  deleteBtn.disabled = !canDelete;
  if (canDelete && targetItem) {
    deleteBtn.addEventListener('click', () => {
      closeContextMenu();
      openDeleteDialog(targetItem);
    });
  }

  menu.append(mkdirBtn, uploadBtn, renameBtn, shareBtn, deleteBtn);
  shellDom.portal.append(backdrop, menu);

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
    if (shellDom && activeTab === 'files' && underlying && shellDom.main.contains(underlying)) {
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
  if (!shellDom) {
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
  shellDom.portal.appendChild(scrim);

  const setError = (message: string | null) => {
    field.classList.toggle('md-field--error', Boolean(message));
    errorEl.textContent = message ?? '';
    errorEl.hidden = !message;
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
      showToast(`已创建文件夹 ${folderName}`, 'success');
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
    animateRemoveScrim(scrim);
  };

  input.focus();
}

function openRenameDialog(item: DriveItem): void {
  if (!shellDom) {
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
  shellDom.portal.appendChild(scrim);

  const setError = (message: string | null) => {
    field.classList.toggle('md-field--error', Boolean(message));
    errorEl.textContent = message ?? '';
    errorEl.hidden = !message;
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
      showToast('已重命名', 'success');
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
    animateRemoveScrim(scrim);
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

function openShareDialog(item: DriveItem): void {
  if (!shellDom) {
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
  shellDom.portal.appendChild(scrim);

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
    animateRemoveScrim(scrim);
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
        const copied = await copyToClipboard(share.url, urlInput);
        if (closed) {
          return;
        }
        if (copied) {
          copyBtn.textContent = '已复制';
          statusEl.textContent = '已复制到剪贴板';
          statusEl.hidden = false;
          showToast('已复制分享链接', 'success', 2400);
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
              showToast('已创建并复制分享链接', 'success');
            }
          })
          .catch(() => {
            if (!closed) {
              showToast('已创建分享链接', 'success');
            }
          });
      } else {
        showToast('已创建分享链接', 'success');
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

      const message =
        error instanceof ApiError
          ? error.message
          : error instanceof Error && error.message
            ? error.message
            : '创建分享链接失败';

      const errorEl = document.createElement('p');
      errorEl.className = 'md-dialog__error';
      errorEl.setAttribute('role', 'alert');
      errorEl.textContent = message;
      content.replaceChildren(errorEl);
      showToast(message, 'error');

      closeBtn.disabled = false;
      closeBtn.focus();
    }
  })();
}

function openDeleteDialog(item: DriveItem): void {
  if (!shellDom) {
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
  shellDom.portal.appendChild(scrim);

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
      showToast(`已删除 ${item.name}`, 'success');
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
    animateRemoveScrim(scrim);
  };

  confirmBtn.focus();
}

/* ==========================================================================
   Dedicated Upload Progress Bar (Separate from Animated Toasts)
   ========================================================================== */

function ensureUploadBar(): void {
  if (uploadBarEl || !shellDom) {
    return;
  }

  const bar = document.createElement('div');
  bar.className = 'md-upload-bar';
  bar.setAttribute('role', 'status');
  bar.setAttribute('aria-live', 'polite');

  const row = document.createElement('div');
  row.className = 'md-upload-bar__row';

  const text = document.createElement('span');
  text.className = 'md-upload-bar__text';

  const percent = document.createElement('span');
  percent.className = 'md-upload-bar__percent';

  row.append(text, percent);

  const track = document.createElement('div');
  track.className = 'md-upload-bar__track';

  const fill = document.createElement('div');
  fill.className = 'md-upload-bar__fill';
  fill.style.width = '0%';

  track.appendChild(fill);
  bar.append(row, track);
  shellDom.portal.appendChild(bar);

  uploadBarEl = bar;
  uploadBarTextEl = text;
  uploadBarPercentEl = percent;
  uploadBarFillEl = fill;
  setUploadBarOffset(true);
}

function hideUploadBar(): void {
  if (uploadBarEl) {
    uploadBarEl.remove();
    uploadBarEl = null;
    uploadBarTextEl = null;
    uploadBarPercentEl = null;
    uploadBarFillEl = null;
  }
  setUploadBarOffset(false);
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
  ensureUploadBar();
  if (!uploadBarTextEl || !uploadBarPercentEl || !uploadBarFillEl) {
    return;
  }

  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  uploadBarTextEl.textContent =
    total > 1 ? `正在上传 (${currentIndex}/${total}) ${fileName}` : `正在上传 ${fileName}`;
  uploadBarPercentEl.textContent = `${clamped}%`;
  uploadBarFillEl.style.width = `${clamped}%`;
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
        hideUploadBar();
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
  hideUploadBar();

  if (viewMode !== 'drive') {
    return;
  }

  if (uploadBatchSucceeded > 0 && activeTab === 'files') {
    void loadDirectory(currentPath, true);
  }

  if (uploadBatchFailed === 0 && uploadBatchSucceeded > 0) {
    const label = uploadBatchSucceeded === 1 ? '上传完成' : `已上传 ${uploadBatchSucceeded} 个文件`;
    showToast(label, 'success');
  } else if (uploadBatchFailed > 0) {
    const prefix =
      uploadBatchSucceeded > 0
        ? `已上传 ${uploadBatchSucceeded} 个，${uploadBatchFailed} 个失败`
        : '上传失败';
    const detail = uploadLastError ? `：${uploadLastError}` : '';
    showToast(`${prefix}${detail}`, 'error', 5000);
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

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

function bindGlobalInteractions(): void {
  window.addEventListener('dragenter', (event) => {
    if (
      viewMode !== 'drive' ||
      activeTab !== 'files' ||
      activeDialogCleanup !== null ||
      !isFileDrag(event)
    ) {
      return;
    }
    event.preventDefault();
    if (currentUser?.permissions.upload) {
      dragDepth += 1;
      setDragOverlayVisible(true);
    }
  });

  window.addEventListener('dragover', (event) => {
    if (
      viewMode !== 'drive' ||
      activeTab !== 'files' ||
      activeDialogCleanup !== null ||
      !isFileDrag(event)
    ) {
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
    if (
      viewMode !== 'drive' ||
      activeTab !== 'files' ||
      activeDialogCleanup !== null ||
      !isFileDrag(event)
    ) {
      return;
    }
    event.preventDefault();
    resetDragOverlay();
    closeContextMenu();

    if (!currentUser?.permissions.upload) {
      showToast('当前账号没有上传权限', 'warning');
      return;
    }

    if (!event.dataTransfer) {
      return;
    }
    const { files, skippedDirectories } = extractDroppedFiles(event.dataTransfer);
    if (files.length > 0) {
      enqueueUploads(files);
    } else if (skippedDirectories > 0) {
      showToast('暂不支持直接拖入文件夹，请拖入文件', 'warning');
    }
  });

  window.addEventListener('dragend', resetDragOverlay);
  window.addEventListener('blur', resetDragOverlay);

  // Backspace shortcut to navigate up a folder
  window.addEventListener('keydown', (event) => {
    if (event.key !== 'Backspace' || event.altKey || event.ctrlKey || event.metaKey) {
      return;
    }
    if (
      viewMode !== 'drive' ||
      activeTab !== 'files' ||
      activeDialogCleanup !== null ||
      activeMenuCleanup !== null ||
      adminController?.hasOpenDialog() ||
      currentPath === '/' ||
      isEditableElement(document.activeElement)
    ) {
      return;
    }
    event.preventDefault();
    void loadDirectory(parentPath(currentPath), false);
  });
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
    viewMode = 'share';
    await mountShareView(appRoot, shareId);
    return;
  }

  bindGlobalInteractions();
  renderBoot();

  try {
    const session = await getSession();
    if (session) {
      enterAuthenticatedShell(session, false);
      return;
    }
    renderLogin();
  } catch {
    renderLogin();
  }
}

void bootstrap();
