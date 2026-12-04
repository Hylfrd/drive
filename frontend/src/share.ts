import {
  ApiError,
  getPublicShare,
  getPublicShareDownloadUrl,
  type PublicFileShare,
  type PublicFolderShare,
} from './api';
import { FOLDER_ICON, PARENT_ICON, SHARE_FILE_ICON, getEntryIcon } from './icons';
import { showToast } from './toast';
import {
  attachRipple,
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
} from './utils';

let shareRequestSeq = 0;
let shareAbortController: AbortController | null = null;

function renderShareLoading(appRoot: HTMLElement): void {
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

function renderShareError(appRoot: HTMLElement, message: string, onRetry?: () => void): void {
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

function renderFileShareView(appRoot: HTMLElement, share: PublicFileShare): void {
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
    showToast(`开始下载 ${share.name}`, 'info', 2500);
  });

  card.append(header, meta, downloadBtn);
  stage.appendChild(card);
  shell.append(stage, createFooter());
  appRoot.replaceChildren(shell);
}

function renderFolderShareView(
  appRoot: HTMLElement,
  shareId: string,
  initialShare: PublicFolderShare,
): void {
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
        const relPath = joinPath(sharePath, item.name);
        if (item.isDir) {
          void loadSubfolder(relPath, false);
        } else {
          triggerDownloadUrl(getPublicShareDownloadUrl(shareId, relPath), item.name);
          showToast(`开始下载 ${item.name}`, 'info', 2500);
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
      if (seq !== shareRequestSeq) {
        return;
      }
      if (!info.isDir) {
        renderFileShareView(appRoot, info);
        return;
      }
      sharePath = normalizePath(info.path || targetPath);
      shareItems = sortDriveItems(info.items);
      shareLoading = false;
      shareListError = null;
      progressBar.hidden = true;
      renderList();
    } catch (error) {
      if (controller.signal.aborted || seq !== shareRequestSeq) {
        return;
      }
      shareLoading = false;
      progressBar.hidden = true;

      if (error instanceof ApiError && error.status === 404) {
        renderShareError(appRoot, error.message);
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

export async function mountShareView(appRoot: HTMLElement, shareId: string): Promise<void> {
  renderShareLoading(appRoot);

  shareAbortController?.abort();
  const controller = new AbortController();
  shareAbortController = controller;
  const seq = ++shareRequestSeq;

  try {
    const info = await getPublicShare(shareId, '/', false, controller.signal);
    if (seq !== shareRequestSeq) {
      return;
    }
    if (info.isDir) {
      renderFolderShareView(appRoot, info.id, info);
    } else {
      renderFileShareView(appRoot, info);
    }
  } catch (error) {
    if (controller.signal.aborted || seq !== shareRequestSeq) {
      return;
    }
    if (error instanceof ApiError && error.status === 404) {
      renderShareError(appRoot, error.message);
      return;
    }
    const message =
      error instanceof ApiError
        ? error.message
        : error instanceof Error && error.message
          ? error.message
          : '加载分享内容失败，请稍后重试';
    renderShareError(appRoot, message, () => {
      void mountShareView(appRoot, shareId);
    });
  }
}
