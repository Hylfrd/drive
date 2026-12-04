import {
  ApiError,
  createAdminUser,
  deleteAdminUser,
  getAdminOverview,
  getAdminShares,
  getAdminUsers,
  resetAdminUserPassword,
  revokeAdminShare,
  updateAdminUser,
  type AdminOverview,
  type AdminShareRecord,
  type AdminUserRecord,
  type SessionUser,
  type UserPermissions,
  type UserRole,
} from './api';
import {
  OPEN_IN_NEW_ICON,
  REFRESH_ICON,
  VISIBILITY_ICON,
  VISIBILITY_OFF_ICON,
  getEntryIcon,
} from './icons';
import { showToast } from './toast';
import {
  animateRemoveScrim,
  attachRipple,
  copyToClipboard,
  createIndeterminateProgress,
  formatDuration,
  formatExpiryTimestamp,
  formatFileSize,
  normalizePath,
  validateUsername,
} from './utils';

export interface AdminDashboardOptions {
  container: HTMLElement;
  portal: HTMLElement;
  getCurrentUser: () => SessionUser | null;
  onUnauthorized: () => void;
  onSelfUpdated: (user: AdminUserRecord) => void;
}

export interface AdminDashboardController {
  destroy: () => void;
  hasOpenDialog: () => boolean;
}

type AdminTab = 'overview' | 'users' | 'shares';

const PERMISSION_META: ReadonlyArray<{ key: keyof UserPermissions; label: string }> = [
  { key: 'download', label: '下载' },
  { key: 'upload', label: '上传' },
  { key: 'mkdir', label: '创建文件夹' },
  { key: 'rename', label: '重命名' },
  { key: 'delete', label: '删除' },
  { key: 'share', label: '分享' },
];

function defaultNewPermissions(): UserPermissions {
  return {
    download: true,
    upload: true,
    mkdir: true,
    rename: true,
    delete: true,
    share: true,
  };
}

function createPasswordField(
  id: string,
  labelText: string,
  autocomplete: string,
): {
  field: HTMLElement;
  input: HTMLInputElement;
} {
  const field = document.createElement('div');
  field.className = 'md-field md-field--with-trailing';

  const input = document.createElement('input');
  input.id = id;
  input.className = 'md-field__input';
  input.type = 'password';
  input.placeholder = ' ';
  input.autocomplete = autocomplete as AutoFill;
  input.spellcheck = false;

  const label = document.createElement('label');
  label.className = 'md-field__label';
  label.htmlFor = id;
  label.textContent = labelText;

  const toggleBtn = document.createElement('button');
  toggleBtn.type = 'button';
  toggleBtn.className = 'md-field__trailing-btn';
  toggleBtn.innerHTML = VISIBILITY_ICON;
  toggleBtn.setAttribute('aria-label', '显示密码');
  toggleBtn.setAttribute('aria-pressed', 'false');
  toggleBtn.tabIndex = -1;

  toggleBtn.addEventListener('click', () => {
    const visible = input.type === 'text';
    input.type = visible ? 'password' : 'text';
    toggleBtn.innerHTML = visible ? VISIBILITY_ICON : VISIBILITY_OFF_ICON;
    toggleBtn.setAttribute('aria-label', visible ? '显示密码' : '隐藏密码');
    toggleBtn.setAttribute('aria-pressed', visible ? 'false' : 'true');
    input.focus();
  });

  field.append(input, label, toggleBtn);
  return { field, input };
}

function createSwitchRow(
  labelText: string,
  checked: boolean,
  disabled: boolean,
  onChange: (next: boolean) => void,
): {
  row: HTMLLabelElement;
  input: HTMLInputElement;
} {
  const row = document.createElement('label');
  row.className = disabled ? 'md-switch-row md-switch-row--disabled' : 'md-switch-row';

  const text = document.createElement('span');
  text.className = 'md-switch-row__label';
  text.textContent = labelText;

  const control = document.createElement('span');
  control.className = 'md-switch';

  const input = document.createElement('input');
  input.type = 'checkbox';
  input.className = 'md-switch__input';
  input.checked = checked;
  input.disabled = disabled;
  input.addEventListener('change', () => {
    onChange(input.checked);
  });

  const track = document.createElement('span');
  track.className = 'md-switch__track';

  const thumb = document.createElement('span');
  thumb.className = 'md-switch__thumb';

  control.append(input, track, thumb);
  row.append(text, control);
  return { row, input };
}

export function mountAdminDashboard(options: AdminDashboardOptions): AdminDashboardController {
  const { container, portal, getCurrentUser, onUnauthorized, onSelfUpdated } = options;

  let destroyed = false;
  let activeTab: AdminTab = 'overview';
  let tabSeq = 0;
  let abortController: AbortController | null = null;
  let activeDialogCleanup: (() => void) | null = null;

  let overviewData: AdminOverview | null = null;
  let usersData: AdminUserRecord[] = [];
  let sharesData: AdminShareRecord[] = [];

  const closeDialog = () => {
    if (activeDialogCleanup) {
      const cleanup = activeDialogCleanup;
      activeDialogCleanup = null;
      cleanup();
    }
  };

  const wrapper = document.createElement('div');
  wrapper.className = 'admin-view';

  // MD2 Tab Bar with animated ink indicator
  const tabCard = document.createElement('div');
  tabCard.className = 'md-tabs-bar';
  tabCard.setAttribute('role', 'tablist');

  const tabDefinitions: ReadonlyArray<{ id: AdminTab; label: string }> = [
    { id: 'overview', label: '总览' },
    { id: 'users', label: '账户与权限' },
    { id: 'shares', label: '分享链接' },
  ];

  const tabButtons = new Map<AdminTab, HTMLButtonElement>();
  const indicator = document.createElement('span');
  indicator.className = 'md-tabs__indicator';

  const positionIndicator = () => {
    const activeBtn = tabButtons.get(activeTab);
    if (!activeBtn) {
      return;
    }
    indicator.style.width = `${activeBtn.offsetWidth}px`;
    indicator.style.transform = `translateX(${activeBtn.offsetLeft}px)`;
  };

  for (const def of tabDefinitions) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'md-tab';
    btn.setAttribute('role', 'tab');
    btn.textContent = def.label;
    attachRipple(btn);
    btn.addEventListener('click', () => {
      if (activeTab !== def.id) {
        selectTab(def.id);
      }
    });
    tabButtons.set(def.id, btn);
    tabCard.appendChild(btn);
  }
  tabCard.appendChild(indicator);

  const panelHost = document.createElement('div');
  panelHost.className = 'admin-panel-host';

  wrapper.append(tabCard, panelHost);
  container.replaceChildren(wrapper);

  const updateTabStyles = () => {
    for (const [id, btn] of tabButtons) {
      const selected = id === activeTab;
      btn.classList.toggle('md-tab--active', selected);
      btn.setAttribute('aria-selected', selected ? 'true' : 'false');
    }
    window.requestAnimationFrame(positionIndicator);
  };

  const handleApiError = (error: unknown, fallback: string): string | null => {
    if (error instanceof ApiError && error.status === 401) {
      onUnauthorized();
      return null;
    }
    return error instanceof ApiError
      ? error.message
      : error instanceof Error && error.message
        ? error.message
        : fallback;
  };

  /* ------------------------------------------------------------------------
     Tab 1: Overview
     ------------------------------------------------------------------------ */

  const renderOverviewLoading = () => {
    const card = document.createElement('section');
    card.className = 'admin-card admin-card--loading';
    card.appendChild(createIndeterminateProgress(false));
    const text = document.createElement('p');
    text.className = 'admin-empty';
    text.textContent = '正在加载系统总览...';
    card.appendChild(text);
    panelHost.replaceChildren(card);
  };

  const renderOverviewError = (message: string) => {
    const card = document.createElement('section');
    card.className = 'admin-card';
    const box = document.createElement('div');
    box.className = 'file-empty file-empty--error';
    const text = document.createElement('span');
    text.textContent = message;
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'md-btn md-btn--text md-btn--text-primary';
    retry.textContent = '重试';
    attachRipple(retry);
    retry.addEventListener('click', () => {
      void loadOverview();
    });
    box.append(text, retry);
    card.appendChild(box);
    panelHost.replaceChildren(card);
  };

  const renderOverview = (data: AdminOverview) => {
    const section = document.createElement('div');
    section.className = 'admin-section';

    const topRow = document.createElement('div');
    topRow.className = 'admin-toolbar';

    const heading = document.createElement('h2');
    heading.className = 'admin-toolbar__title';
    heading.textContent = '系统总览';

    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'md-btn md-btn--text md-btn--with-icon';
    refreshBtn.innerHTML = `${REFRESH_ICON}<span>刷新</span>`;
    attachRipple(refreshBtn);
    refreshBtn.addEventListener('click', () => {
      void loadOverview(true);
    });

    topRow.append(heading, refreshBtn);

    // 4 Stat Cards
    const grid = document.createElement('div');
    grid.className = 'admin-stat-grid';

    const addStatCard = (label: string, valueEl: HTMLElement | string, subtext: string): void => {
      const card = document.createElement('div');
      card.className = 'admin-stat-card';

      const lbl = document.createElement('div');
      lbl.className = 'admin-stat-card__label';
      lbl.textContent = label;

      const val = document.createElement('div');
      val.className = 'admin-stat-card__value';
      if (typeof valueEl === 'string') {
        val.textContent = valueEl;
      } else {
        val.appendChild(valueEl);
      }

      const sub = document.createElement('div');
      sub.className = 'admin-stat-card__sub';
      sub.textContent = subtext;

      card.append(lbl, val, sub);
      grid.appendChild(card);
    };

    addStatCard(
      '账户总数',
      String(data.users.total),
      `启用 ${data.users.enabled} · 管理员 ${data.users.admins}`,
    );
    addStatCard('活跃会话', String(data.sessions.active), '当前在线登录会话');
    addStatCard('有效分享', String(data.shares.active), '未过期的公开分享链接');

    const statusBadge = document.createElement('span');
    statusBadge.className = data.openlist.ok
      ? 'md-chip md-chip--success'
      : 'md-chip md-chip--danger';
    statusBadge.textContent = data.openlist.ok ? '正常' : '异常';
    addStatCard('存储状态', statusBadge, `OpenList (${data.openlist.subpath || '/admin'})`);

    // Detail Card: OpenList storages + system info + link
    const detailCard = document.createElement('section');
    detailCard.className = 'admin-card';

    const storageSection = document.createElement('div');
    storageSection.className = 'admin-detail-block';

    const storageTitle = document.createElement('h3');
    storageTitle.className = 'admin-detail-block__title';
    storageTitle.textContent = '挂载存储';
    storageSection.appendChild(storageTitle);

    if (data.openlist.storages.length === 0) {
      const emptyStorage = document.createElement('p');
      emptyStorage.className = 'admin-muted';
      emptyStorage.textContent = data.openlist.ok
        ? '暂无挂载存储条目'
        : '暂时无法读取 OpenList 存储列表';
      storageSection.appendChild(emptyStorage);
    } else {
      const storageList = document.createElement('ul');
      storageList.className = 'admin-kv-list';
      for (const item of data.openlist.storages) {
        const li = document.createElement('li');
        li.className = 'admin-kv-row';

        const left = document.createElement('div');
        left.className = 'admin-storage-main';

        const mount = document.createElement('span');
        mount.className = 'admin-storage-path';
        mount.textContent = item.mountPath;

        const driver = document.createElement('span');
        driver.className = 'admin-muted';
        driver.textContent = item.driver;

        left.append(mount, driver);

        const st = document.createElement('span');
        const normalizedStatus = item.status.toLowerCase();
        const isWork = normalizedStatus === 'work' || normalizedStatus === 'normal';
        st.className = isWork ? 'md-chip md-chip--success' : 'md-chip md-chip--neutral';
        st.textContent = item.status || '未知';

        li.append(left, st);
        storageList.appendChild(li);
      }
      storageSection.appendChild(storageList);
    }

    const sysSection = document.createElement('div');
    sysSection.className = 'admin-detail-block';

    const sysTitle = document.createElement('h3');
    sysTitle.className = 'admin-detail-block__title';
    sysTitle.textContent = '运行参数';
    sysSection.appendChild(sysTitle);

    const sysList = document.createElement('ul');
    sysList.className = 'admin-kv-list';

    const addKvRow = (k: string, v: string) => {
      const li = document.createElement('li');
      li.className = 'admin-kv-row';
      const keyEl = document.createElement('span');
      keyEl.className = 'admin-muted';
      keyEl.textContent = k;
      const valEl = document.createElement('span');
      valEl.className = 'admin-kv-value';
      valEl.textContent = v;
      li.append(keyEl, valEl);
      sysList.appendChild(li);
    };

    addKvRow('服务运行时长', formatDuration(data.system.uptimeSeconds));
    addKvRow('分享默认有效期', formatDuration(data.system.shareTtlSeconds));
    addKvRow('单文件上传上限', formatFileSize(data.system.maxUploadBytes));
    sysSection.appendChild(sysList);

    const footerRow = document.createElement('div');
    footerRow.className = 'admin-card__footer';

    const openlistLink = document.createElement('a');
    openlistLink.className = 'md-btn md-btn--text md-btn--text-primary md-btn--with-icon';
    openlistLink.href = data.openlist.subpath || '/admin';
    openlistLink.target = '_blank';
    openlistLink.rel = 'noreferrer';
    openlistLink.innerHTML = `<span>打开 OpenList 后台</span>${OPEN_IN_NEW_ICON}`;
    attachRipple(openlistLink);

    footerRow.appendChild(openlistLink);
    detailCard.append(storageSection, sysSection, footerRow);

    section.append(topRow, grid, detailCard);
    panelHost.replaceChildren(section);
  };

  const loadOverview = async (notify = false) => {
    abortController?.abort();
    const controller = new AbortController();
    abortController = controller;
    const seq = ++tabSeq;

    if (!overviewData) {
      renderOverviewLoading();
    }

    try {
      const data = await getAdminOverview(controller.signal);
      if (destroyed || seq !== tabSeq || activeTab !== 'overview') {
        return;
      }
      overviewData = data;
      renderOverview(data);
      if (notify) {
        showToast('总览数据已刷新', 'info', 2000);
      }
    } catch (error) {
      if (controller.signal.aborted || destroyed || seq !== tabSeq || activeTab !== 'overview') {
        return;
      }
      const message = handleApiError(error, '加载系统总览失败');
      if (message) {
        if (overviewData) {
          showToast(message, 'error');
        } else {
          renderOverviewError(message);
        }
      }
    }
  };

  /* ------------------------------------------------------------------------
     Tab 2: Accounts & Permissions
     ------------------------------------------------------------------------ */

  const openUserFormDialog = (editingUser: AdminUserRecord | null) => {
    closeDialog();

    const currentUser = getCurrentUser();
    const isEdit = editingUser !== null;
    const isEditingSelf =
      isEdit && currentUser !== null && editingUser.username === currentUser.username;

    let submitting = false;
    let roleValue: UserRole = editingUser ? editingUser.role : 'user';
    let enabledValue = editingUser ? editingUser.enabled : true;
    const permState: UserPermissions = editingUser
      ? { ...editingUser.permissions }
      : defaultNewPermissions();

    const scrim = document.createElement('div');
    scrim.className = 'md-dialog-scrim';

    const dialog = document.createElement('form');
    dialog.className = 'md-dialog md-dialog--wide';
    dialog.noValidate = true;
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-labelledby', 'user-form-title');

    const title = document.createElement('h2');
    title.id = 'user-form-title';
    title.className = 'md-dialog__title';
    title.textContent = isEdit ? '编辑账户' : '新建账户';

    const body = document.createElement('div');
    body.className = 'admin-dialog-body';

    // Username field
    const usernameField = document.createElement('div');
    usernameField.className = 'md-field';
    const usernameInput = document.createElement('input');
    usernameInput.id = 'admin-username-input';
    usernameInput.className = 'md-field__input';
    usernameInput.type = 'text';
    usernameInput.placeholder = ' ';
    usernameInput.autocomplete = 'off';
    usernameInput.maxLength = 64;
    usernameInput.value = editingUser ? editingUser.username : '';
    usernameInput.disabled = isEdit;
    const usernameLabel = document.createElement('label');
    usernameLabel.className = 'md-field__label';
    usernameLabel.htmlFor = 'admin-username-input';
    usernameLabel.textContent = '用户名';
    usernameField.append(usernameInput, usernameLabel);

    // Display name field
    const displayField = document.createElement('div');
    displayField.className = 'md-field';
    const displayInput = document.createElement('input');
    displayInput.id = 'admin-displayname-input';
    displayInput.className = 'md-field__input';
    displayInput.type = 'text';
    displayInput.placeholder = ' ';
    displayInput.autocomplete = 'off';
    displayInput.maxLength = 64;
    displayInput.value = editingUser ? editingUser.displayName : '';
    const displayLabel = document.createElement('label');
    displayLabel.className = 'md-field__label';
    displayLabel.htmlFor = 'admin-displayname-input';
    displayLabel.textContent = '显示名';
    displayField.append(displayInput, displayLabel);

    const topFieldsRow = document.createElement('div');
    topFieldsRow.className = 'admin-field-row';
    topFieldsRow.append(usernameField, displayField);
    body.appendChild(topFieldsRow);

    // Password field (create only)
    let passwordInput: HTMLInputElement | null = null;
    let passwordField: HTMLElement | null = null;
    if (!isEdit) {
      const pw = createPasswordField('admin-new-password', '密码（至少 4 位）', 'new-password');
      passwordField = pw.field;
      passwordInput = pw.input;
      body.appendChild(pw.field);
    }

    // Root path field
    const rootField = document.createElement('div');
    rootField.className = 'md-field';
    const rootInput = document.createElement('input');
    rootInput.id = 'admin-root-input';
    rootInput.className = 'md-field__input';
    rootInput.type = 'text';
    rootInput.placeholder = ' ';
    rootInput.autocomplete = 'off';
    rootInput.value = editingUser ? editingUser.root : '/139';
    const rootLabel = document.createElement('label');
    rootLabel.className = 'md-field__label';
    rootLabel.htmlFor = 'admin-root-input';
    rootLabel.textContent = '根目录';
    rootField.append(rootInput, rootLabel);
    body.appendChild(rootField);

    // Hidden directories textarea
    const hiddenField = document.createElement('div');
    hiddenField.className = 'md-field';
    const hiddenTextarea = document.createElement('textarea');
    hiddenTextarea.id = 'admin-hidden-input';
    hiddenTextarea.className = 'md-field__input md-field__textarea';
    hiddenTextarea.placeholder = ' ';
    hiddenTextarea.rows = 3;
    hiddenTextarea.value = editingUser ? editingUser.hidden.join('\n') : '';
    const hiddenLabel = document.createElement('label');
    hiddenLabel.className = 'md-field__label md-field__label--textarea';
    hiddenLabel.htmlFor = 'admin-hidden-input';
    hiddenLabel.textContent = '隐藏目录（每行一个，仅顶层）';
    hiddenField.append(hiddenTextarea, hiddenLabel);
    body.appendChild(hiddenField);

    // Role selector + Enabled switch
    const metaControls = document.createElement('div');
    metaControls.className = 'admin-role-row';

    const roleGroup = document.createElement('div');
    roleGroup.className = 'md-segmented';
    roleGroup.setAttribute('role', 'radiogroup');
    roleGroup.setAttribute('aria-label', '账户角色');

    const userRoleBtn = document.createElement('button');
    userRoleBtn.type = 'button';
    userRoleBtn.className = 'md-segmented__btn';
    userRoleBtn.textContent = '普通用户';
    userRoleBtn.setAttribute('role', 'radio');

    const adminRoleBtn = document.createElement('button');
    adminRoleBtn.type = 'button';
    adminRoleBtn.className = 'md-segmented__btn';
    adminRoleBtn.textContent = '管理员';
    adminRoleBtn.setAttribute('role', 'radio');

    const syncRoleButtons = () => {
      userRoleBtn.classList.toggle('md-segmented__btn--active', roleValue === 'user');
      userRoleBtn.setAttribute('aria-checked', roleValue === 'user' ? 'true' : 'false');
      adminRoleBtn.classList.toggle('md-segmented__btn--active', roleValue === 'admin');
      adminRoleBtn.setAttribute('aria-checked', roleValue === 'admin' ? 'true' : 'false');
    };
    syncRoleButtons();

    userRoleBtn.addEventListener('click', () => {
      if (!submitting) {
        roleValue = 'user';
        syncRoleButtons();
      }
    });
    adminRoleBtn.addEventListener('click', () => {
      if (!submitting) {
        roleValue = 'admin';
        syncRoleButtons();
      }
    });

    roleGroup.append(userRoleBtn, adminRoleBtn);

    const enabledSwitch = createSwitchRow('启用账号', enabledValue, isEditingSelf, (next) => {
      enabledValue = next;
    });
    if (isEditingSelf) {
      enabledSwitch.row.title = '不能停用当前登录的管理员账号';
    }

    metaControls.append(roleGroup, enabledSwitch.row);
    body.appendChild(metaControls);

    // Permissions toggle grid
    const permBlock = document.createElement('div');
    permBlock.className = 'admin-perm-block';

    const permHeader = document.createElement('div');
    permHeader.className = 'admin-perm-block__header';

    const permTitle = document.createElement('span');
    permTitle.className = 'admin-perm-block__title';
    permTitle.textContent = '操作权限';

    const presetRow = document.createElement('div');
    presetRow.className = 'admin-perm-presets';

    const allOnBtn = document.createElement('button');
    allOnBtn.type = 'button';
    allOnBtn.className = 'md-btn md-btn--text md-btn--text-primary md-btn--compact';
    allOnBtn.textContent = '全部开启';

    const readOnlyBtn = document.createElement('button');
    readOnlyBtn.type = 'button';
    readOnlyBtn.className = 'md-btn md-btn--text md-btn--compact';
    readOnlyBtn.textContent = '仅只读';

    presetRow.append(allOnBtn, readOnlyBtn);
    permHeader.append(permTitle, presetRow);

    const permGrid = document.createElement('div');
    permGrid.className = 'admin-perm-grid';

    const permInputs = new Map<keyof UserPermissions, HTMLInputElement>();
    for (const meta of PERMISSION_META) {
      const sw = createSwitchRow(meta.label, permState[meta.key], false, (next) => {
        permState[meta.key] = next;
      });
      permInputs.set(meta.key, sw.input);
      permGrid.appendChild(sw.row);
    }

    const applyPreset = (next: UserPermissions) => {
      for (const meta of PERMISSION_META) {
        permState[meta.key] = next[meta.key];
        const inp = permInputs.get(meta.key);
        if (inp) {
          inp.checked = next[meta.key];
        }
      }
    };

    allOnBtn.addEventListener('click', () => {
      applyPreset({
        download: true,
        upload: true,
        mkdir: true,
        rename: true,
        delete: true,
        share: true,
      });
    });

    readOnlyBtn.addEventListener('click', () => {
      applyPreset({
        download: true,
        upload: false,
        mkdir: false,
        rename: false,
        delete: false,
        share: false,
      });
    });

    permBlock.append(permHeader, permGrid);
    body.appendChild(permBlock);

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
    confirmBtn.textContent = isEdit ? '保存' : '创建';
    attachRipple(confirmBtn);

    actions.append(cancelBtn, confirmBtn);
    dialog.append(title, body, errorEl, actions);
    scrim.appendChild(dialog);
    portal.appendChild(scrim);

    const setError = (message: string | null) => {
      if (message) {
        errorEl.textContent = message;
        errorEl.hidden = false;
      } else {
        errorEl.textContent = '';
        errorEl.hidden = true;
      }
    };

    const clearFieldErrors = () => {
      usernameField.classList.remove('md-field--error');
      passwordField?.classList.remove('md-field--error');
      rootField.classList.remove('md-field--error');
      setError(null);
    };

    usernameInput.addEventListener('input', clearFieldErrors);
    passwordInput?.addEventListener('input', clearFieldErrors);
    rootInput.addEventListener('input', clearFieldErrors);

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
      clearFieldErrors();

      const username = isEdit ? editingUser.username : usernameInput.value.trim();
      if (!isEdit) {
        const usernameErr = validateUsername(username);
        if (usernameErr) {
          usernameField.classList.add('md-field--error');
          setError(usernameErr);
          usernameInput.focus();
          return;
        }
      }

      const displayName = displayInput.value.trim() || username;
      const password = passwordInput ? passwordInput.value : '';
      if (!isEdit && password.length < 4) {
        passwordField?.classList.add('md-field--error');
        setError('密码长度至少为 4 位');
        passwordInput?.focus();
        return;
      }

      const rootRaw = rootInput.value.trim();
      if (!rootRaw) {
        rootField.classList.add('md-field--error');
        setError('请输入根目录路径');
        rootInput.focus();
        return;
      }
      const rootPath = normalizePath(rootRaw);

      const hidden = hiddenTextarea.value
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);

      submitting = true;
      cancelBtn.disabled = true;
      confirmBtn.disabled = true;
      confirmBtn.textContent = isEdit ? '保存中...' : '创建中...';

      try {
        if (isEdit) {
          const updated = await updateAdminUser({
            username,
            displayName,
            role: roleValue,
            enabled: enabledValue,
            root: rootPath,
            hidden,
            permissions: { ...permState },
          });
          closeDialog();
          if (isEditingSelf) {
            onSelfUpdated(updated);
          }
          showToast('已保存账户设置', 'success');
          void loadUsers();
        } else {
          await createAdminUser({
            username,
            displayName,
            password,
            role: roleValue,
            enabled: enabledValue,
            root: rootPath,
            hidden,
            permissions: { ...permState },
          });
          closeDialog();
          showToast(`已创建账户 ${displayName}`, 'success');
          void loadUsers();
        }
      } catch (error) {
        submitting = false;
        const message = handleApiError(error, isEdit ? '保存账户失败' : '创建账户失败');
        if (!message) {
          closeDialog();
          return;
        }
        cancelBtn.disabled = false;
        confirmBtn.disabled = false;
        confirmBtn.textContent = isEdit ? '保存' : '创建';
        setError(message);
      }
    });

    activeDialogCleanup = () => {
      window.removeEventListener('keydown', onKeyDown);
      animateRemoveScrim(scrim);
    };

    if (isEdit) {
      displayInput.focus();
    } else {
      usernameInput.focus();
    }
  };

  const openResetPasswordDialog = (user: AdminUserRecord) => {
    closeDialog();
    let submitting = false;

    const scrim = document.createElement('div');
    scrim.className = 'md-dialog-scrim';

    const dialog = document.createElement('form');
    dialog.className = 'md-dialog';
    dialog.noValidate = true;
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-labelledby', 'reset-pw-title');

    const title = document.createElement('h2');
    title.id = 'reset-pw-title';
    title.className = 'md-dialog__title';
    title.textContent = '重置密码';

    const desc = document.createElement('p');
    desc.className = 'md-dialog__body';
    desc.style.marginBottom = '16px';
    desc.textContent = `为账户 ${user.displayName}（${user.username}）设置新密码`;

    const pw = createPasswordField('reset-pw-input', '新密码（至少 4 位）', 'new-password');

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
    confirmBtn.textContent = '确认修改';
    attachRipple(confirmBtn);

    actions.append(cancelBtn, confirmBtn);
    dialog.append(title, desc, pw.field, errorEl, actions);
    scrim.appendChild(dialog);
    portal.appendChild(scrim);

    const setError = (msg: string | null) => {
      pw.field.classList.toggle('md-field--error', Boolean(msg));
      errorEl.textContent = msg ?? '';
      errorEl.hidden = !msg;
    };

    pw.input.addEventListener('input', () => {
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
      const nextPassword = pw.input.value;
      if (nextPassword.length < 4) {
        setError('新密码长度至少为 4 位');
        pw.input.focus();
        return;
      }

      submitting = true;
      setError(null);
      pw.input.disabled = true;
      cancelBtn.disabled = true;
      confirmBtn.disabled = true;
      confirmBtn.textContent = '提交中...';

      try {
        await resetAdminUserPassword(user.username, nextPassword);
        closeDialog();
        showToast(`已更新 ${user.displayName} 的密码`, 'success');
      } catch (error) {
        submitting = false;
        const message = handleApiError(error, '重置密码失败');
        if (!message) {
          closeDialog();
          return;
        }
        pw.input.disabled = false;
        cancelBtn.disabled = false;
        confirmBtn.disabled = false;
        confirmBtn.textContent = '确认修改';
        setError(message);
        pw.input.focus();
      }
    });

    activeDialogCleanup = () => {
      window.removeEventListener('keydown', onKeyDown);
      animateRemoveScrim(scrim);
    };

    pw.input.focus();
  };

  const openConfirmActionDialog = (config: {
    title: string;
    body: string;
    confirmLabel: string;
    pendingLabel: string;
    onConfirm: () => Promise<void>;
    errorFallback: string;
  }) => {
    closeDialog();
    let submitting = false;

    const scrim = document.createElement('div');
    scrim.className = 'md-dialog-scrim';

    const dialog = document.createElement('div');
    dialog.className = 'md-dialog';
    dialog.setAttribute('role', 'alertdialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-labelledby', 'admin-confirm-title');

    const titleEl = document.createElement('h2');
    titleEl.id = 'admin-confirm-title';
    titleEl.className = 'md-dialog__title';
    titleEl.textContent = config.title;

    const bodyEl = document.createElement('p');
    bodyEl.className = 'md-dialog__body';
    bodyEl.textContent = config.body;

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
    confirmBtn.textContent = config.confirmLabel;
    attachRipple(confirmBtn);

    actions.append(cancelBtn, confirmBtn);
    dialog.append(titleEl, bodyEl, errorEl, actions);
    scrim.appendChild(dialog);
    portal.appendChild(scrim);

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
      confirmBtn.textContent = config.pendingLabel;

      try {
        await config.onConfirm();
        closeDialog();
      } catch (error) {
        submitting = false;
        const message = handleApiError(error, config.errorFallback);
        if (!message) {
          closeDialog();
          return;
        }
        cancelBtn.disabled = false;
        confirmBtn.disabled = false;
        confirmBtn.textContent = config.confirmLabel;
        errorEl.textContent = message;
        errorEl.hidden = false;
      }
    });

    activeDialogCleanup = () => {
      window.removeEventListener('keydown', onKeyDown);
      animateRemoveScrim(scrim);
    };

    confirmBtn.focus();
  };

  const renderUsers = (users: AdminUserRecord[]) => {
    const currentUser = getCurrentUser();
    const section = document.createElement('div');
    section.className = 'admin-section';

    const topRow = document.createElement('div');
    topRow.className = 'admin-toolbar';

    const heading = document.createElement('h2');
    heading.className = 'admin-toolbar__title';
    heading.textContent = '账户列表';

    const createBtn = document.createElement('button');
    createBtn.type = 'button';
    createBtn.className = 'md-btn md-btn--contained md-btn--sm';
    createBtn.textContent = '新建账户';
    attachRipple(createBtn);
    createBtn.addEventListener('click', () => {
      openUserFormDialog(null);
    });

    topRow.append(heading, createBtn);

    const card = document.createElement('section');
    card.className = 'admin-card';

    if (users.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'file-empty';
      empty.textContent = '暂无账户记录';
      card.appendChild(empty);
    } else {
      const list = document.createElement('ul');
      list.className = 'admin-record-list';

      for (const user of users) {
        const isSelf = currentUser !== null && user.username === currentUser.username;

        const row = document.createElement('li');
        row.className = 'admin-record-row';

        const mainCol = document.createElement('div');
        mainCol.className = 'admin-record-main';

        const headerLine = document.createElement('div');
        headerLine.className = 'admin-record-header';

        const displayName = document.createElement('span');
        displayName.className = 'admin-record-name';
        displayName.textContent = user.displayName;

        const handle = document.createElement('span');
        handle.className = 'admin-record-handle';
        handle.textContent = `@${user.username}`;

        const roleChip = document.createElement('span');
        roleChip.className =
          user.role === 'admin' ? 'md-chip md-chip--primary' : 'md-chip md-chip--neutral';
        roleChip.textContent = user.role === 'admin' ? '管理员' : '用户';

        const statusChip = document.createElement('span');
        statusChip.className = user.enabled
          ? 'md-chip md-chip--success'
          : 'md-chip md-chip--danger';
        statusChip.textContent = user.enabled ? '启用' : '停用';

        headerLine.append(displayName, handle, roleChip, statusChip);

        const metaLine = document.createElement('div');
        metaLine.className = 'admin-record-meta';
        const parts = [`根目录 ${user.root}`];
        if (user.hidden.length > 0) {
          parts.push(`隐藏 ${user.hidden.length} 项`);
        }
        parts.push(
          user.lastLoginAt ? `最近登录 ${formatExpiryTimestamp(user.lastLoginAt)}` : '从未登录',
        );
        metaLine.textContent = parts.join(' · ');

        const permsLine = document.createElement('div');
        permsLine.className = 'admin-perm-chips';
        const enabledPerms = PERMISSION_META.filter((item) => user.permissions[item.key]);
        if (enabledPerms.length === 0) {
          const none = document.createElement('span');
          none.className = 'admin-muted';
          none.textContent = '无操作权限';
          permsLine.appendChild(none);
        } else {
          for (const perm of enabledPerms) {
            const chip = document.createElement('span');
            chip.className = 'md-chip md-chip--perm';
            chip.textContent = perm.label;
            permsLine.appendChild(chip);
          }
        }

        mainCol.append(headerLine, metaLine, permsLine);

        const actionsCol = document.createElement('div');
        actionsCol.className = 'admin-record-actions';

        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'md-btn md-btn--text md-btn--text-primary';
        editBtn.textContent = '编辑';
        attachRipple(editBtn);
        editBtn.addEventListener('click', () => {
          openUserFormDialog(user);
        });

        const pwBtn = document.createElement('button');
        pwBtn.type = 'button';
        pwBtn.className = 'md-btn md-btn--text';
        pwBtn.textContent = '改密';
        attachRipple(pwBtn);
        pwBtn.addEventListener('click', () => {
          openResetPasswordDialog(user);
        });

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'md-btn md-btn--text md-btn--text-danger';
        delBtn.textContent = '删除';
        delBtn.disabled = isSelf;
        if (isSelf) {
          delBtn.title = '不能删除当前登录的管理员账号';
        } else {
          attachRipple(delBtn);
          delBtn.addEventListener('click', () => {
            openConfirmActionDialog({
              title: '删除账户',
              body: `确定要删除账户“${user.displayName}（${user.username}）”吗？此操作不可撤销。`,
              confirmLabel: '删除',
              pendingLabel: '删除中...',
              errorFallback: '删除账户失败',
              onConfirm: async () => {
                await deleteAdminUser(user.username);
                showToast(`已删除账户 ${user.displayName}`, 'success');
                void loadUsers();
              },
            });
          });
        }

        actionsCol.append(editBtn, pwBtn, delBtn);
        row.append(mainCol, actionsCol);
        list.appendChild(row);
      }

      card.appendChild(list);
    }

    section.append(topRow, card);
    panelHost.replaceChildren(section);
  };

  const loadUsers = async () => {
    abortController?.abort();
    const controller = new AbortController();
    abortController = controller;
    const seq = ++tabSeq;

    if (usersData.length === 0) {
      const card = document.createElement('section');
      card.className = 'admin-card admin-card--loading';
      card.appendChild(createIndeterminateProgress(false));
      const text = document.createElement('p');
      text.className = 'admin-empty';
      text.textContent = '正在加载账户列表...';
      card.appendChild(text);
      panelHost.replaceChildren(card);
    }

    try {
      const users = await getAdminUsers(controller.signal);
      if (destroyed || seq !== tabSeq || activeTab !== 'users') {
        return;
      }
      usersData = users;
      renderUsers(users);
    } catch (error) {
      if (controller.signal.aborted || destroyed || seq !== tabSeq || activeTab !== 'users') {
        return;
      }
      const message = handleApiError(error, '加载账户列表失败');
      if (message) {
        const card = document.createElement('section');
        card.className = 'admin-card';
        const box = document.createElement('div');
        box.className = 'file-empty file-empty--error';
        const span = document.createElement('span');
        span.textContent = message;
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'md-btn md-btn--text md-btn--text-primary';
        retry.textContent = '重试';
        attachRipple(retry);
        retry.addEventListener('click', () => {
          void loadUsers();
        });
        box.append(span, retry);
        card.appendChild(box);
        panelHost.replaceChildren(card);
      }
    }
  };

  /* ------------------------------------------------------------------------
     Tab 3: Active Shares
     ------------------------------------------------------------------------ */

  const renderShares = (shares: AdminShareRecord[]) => {
    const section = document.createElement('div');
    section.className = 'admin-section';

    const topRow = document.createElement('div');
    topRow.className = 'admin-toolbar';

    const heading = document.createElement('h2');
    heading.className = 'admin-toolbar__title';
    heading.textContent = '有效分享链接';

    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'md-btn md-btn--text md-btn--with-icon';
    refreshBtn.innerHTML = `${REFRESH_ICON}<span>刷新</span>`;
    attachRipple(refreshBtn);
    refreshBtn.addEventListener('click', () => {
      void loadShares(true);
    });

    topRow.append(heading, refreshBtn);

    const card = document.createElement('section');
    card.className = 'admin-card';

    if (shares.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'file-empty';
      empty.textContent = '当前没有有效分享链接';
      card.appendChild(empty);
    } else {
      const list = document.createElement('ul');
      list.className = 'admin-record-list';

      for (const share of shares) {
        const row = document.createElement('li');
        row.className = 'admin-record-row';

        const left = document.createElement('div');
        left.className = 'admin-share-left';

        const iconWrap = document.createElement('span');
        iconWrap.className = 'admin-share-icon';
        iconWrap.innerHTML = getEntryIcon(share.name, share.isDir);

        const mainCol = document.createElement('div');
        mainCol.className = 'admin-record-main';

        const nameLine = document.createElement('div');
        nameLine.className = 'admin-record-header';

        const nameEl = document.createElement('span');
        nameEl.className = 'admin-record-name';
        nameEl.textContent = share.name;
        nameEl.title = share.name;

        const pathEl = document.createElement('span');
        pathEl.className = 'admin-record-handle';
        pathEl.textContent = share.targetPath;
        pathEl.title = share.targetPath;

        nameLine.append(nameEl, pathEl);

        const metaLine = document.createElement('div');
        metaLine.className = 'admin-record-meta';
        const expiryText = formatExpiryTimestamp(share.expiresAt);
        metaLine.textContent = expiryText
          ? `创建者：${share.createdBy} · 有效期至 ${expiryText}`
          : `创建者：${share.createdBy}`;

        mainCol.append(nameLine, metaLine);
        left.append(iconWrap, mainCol);

        const actionsCol = document.createElement('div');
        actionsCol.className = 'admin-record-actions';

        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'md-btn md-btn--text md-btn--text-primary';
        copyBtn.textContent = '复制链接';
        attachRipple(copyBtn);
        copyBtn.addEventListener('click', async () => {
          const ok = await copyToClipboard(share.url);
          if (ok) {
            showToast('已复制分享链接', 'success');
          } else {
            showToast('复制失败，请检查剪贴板权限', 'warning');
          }
        });

        const revokeBtn = document.createElement('button');
        revokeBtn.type = 'button';
        revokeBtn.className = 'md-btn md-btn--text md-btn--text-danger';
        revokeBtn.textContent = '撤销';
        attachRipple(revokeBtn);
        revokeBtn.addEventListener('click', () => {
          openConfirmActionDialog({
            title: '撤销分享',
            body: `确定要撤销“${share.name}”的分享链接吗？撤销后外部将立即无法访问。`,
            confirmLabel: '撤销',
            pendingLabel: '撤销中...',
            errorFallback: '撤销分享失败',
            onConfirm: async () => {
              await revokeAdminShare(share.id);
              showToast('已撤销分享链接', 'success');
              void loadShares();
            },
          });
        });

        actionsCol.append(copyBtn, revokeBtn);
        row.append(left, actionsCol);
        list.appendChild(row);
      }

      card.appendChild(list);
    }

    section.append(topRow, card);
    panelHost.replaceChildren(section);
  };

  const loadShares = async (notify = false) => {
    abortController?.abort();
    const controller = new AbortController();
    abortController = controller;
    const seq = ++tabSeq;

    if (sharesData.length === 0) {
      const card = document.createElement('section');
      card.className = 'admin-card admin-card--loading';
      card.appendChild(createIndeterminateProgress(false));
      const text = document.createElement('p');
      text.className = 'admin-empty';
      text.textContent = '正在加载分享链接...';
      card.appendChild(text);
      panelHost.replaceChildren(card);
    }

    try {
      const shares = await getAdminShares(controller.signal);
      if (destroyed || seq !== tabSeq || activeTab !== 'shares') {
        return;
      }
      sharesData = shares;
      renderShares(shares);
      if (notify) {
        showToast('分享列表已刷新', 'info', 2000);
      }
    } catch (error) {
      if (controller.signal.aborted || destroyed || seq !== tabSeq || activeTab !== 'shares') {
        return;
      }
      const message = handleApiError(error, '加载分享列表失败');
      if (message) {
        const card = document.createElement('section');
        card.className = 'admin-card';
        const box = document.createElement('div');
        box.className = 'file-empty file-empty--error';
        const span = document.createElement('span');
        span.textContent = message;
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'md-btn md-btn--text md-btn--text-primary';
        retry.textContent = '重试';
        attachRipple(retry);
        retry.addEventListener('click', () => {
          void loadShares();
        });
        box.append(span, retry);
        card.appendChild(box);
        panelHost.replaceChildren(card);
      }
    }
  };

  const selectTab = (tab: AdminTab) => {
    activeTab = tab;
    closeDialog();
    updateTabStyles();
    if (tab === 'overview') {
      void loadOverview();
    } else if (tab === 'users') {
      void loadUsers();
    } else {
      void loadShares();
    }
  };

  window.addEventListener('resize', positionIndicator);
  selectTab('overview');

  return {
    destroy: () => {
      destroyed = true;
      abortController?.abort();
      abortController = null;
      closeDialog();
      window.removeEventListener('resize', positionIndicator);
    },
    hasOpenDialog: () => activeDialogCleanup !== null,
  };
}
