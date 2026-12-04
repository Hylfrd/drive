import { TOAST_ERROR_ICON, TOAST_INFO_ICON, TOAST_SUCCESS_ICON, TOAST_WARNING_ICON } from './icons';

export type ToastVariant = 'info' | 'success' | 'warning' | 'error';

interface ActiveToast {
  el: HTMLElement;
  dismiss: () => void;
}

const MAX_VISIBLE_TOASTS = 3;

const DEFAULT_DURATIONS: Record<ToastVariant, number> = {
  info: 3000,
  success: 3000,
  warning: 3800,
  error: 4500,
};

const VARIANT_ICONS: Record<ToastVariant, string> = {
  info: TOAST_INFO_ICON,
  success: TOAST_SUCCESS_ICON,
  warning: TOAST_WARNING_ICON,
  error: TOAST_ERROR_ICON,
};

let stackEl: HTMLElement | null = null;
let uploadBarVisible = false;
const activeToasts: ActiveToast[] = [];

function ensureStack(): HTMLElement {
  if (!stackEl || !stackEl.isConnected) {
    stackEl = document.createElement('div');
    stackEl.className = 'md-toast-stack';
    if (uploadBarVisible) {
      stackEl.classList.add('md-toast-stack--lifted');
    }
    stackEl.setAttribute('aria-live', 'polite');
    document.body.appendChild(stackEl);
  }
  return stackEl;
}

export function setUploadBarOffset(visible: boolean): void {
  uploadBarVisible = visible;
  if (stackEl) {
    stackEl.classList.toggle('md-toast-stack--lifted', visible);
  }
}

export function showToast(
  message: string,
  variant: ToastVariant = 'info',
  durationMs?: number,
): void {
  const stack = ensureStack();
  const duration = durationMs ?? DEFAULT_DURATIONS[variant];

  while (activeToasts.length >= MAX_VISIBLE_TOASTS) {
    const oldest = activeToasts[0];
    if (!oldest) {
      break;
    }
    oldest.dismiss();
  }

  const toastEl = document.createElement('div');
  toastEl.className = `md-toast md-toast--${variant}`;
  toastEl.setAttribute('role', variant === 'error' ? 'alert' : 'status');

  const content = document.createElement('div');
  content.className = 'md-toast__content';

  const iconWrap = document.createElement('span');
  iconWrap.className = 'md-toast__icon-wrap';
  iconWrap.innerHTML = VARIANT_ICONS[variant];

  const textEl = document.createElement('span');
  textEl.className = 'md-toast__text';
  textEl.textContent = message;

  content.append(iconWrap, textEl);

  const progressEl = document.createElement('div');
  progressEl.className = 'md-toast__progress';
  progressEl.style.animationDuration = `${duration}ms`;

  toastEl.append(content, progressEl);
  stack.appendChild(toastEl);

  let dismissed = false;
  let timerId: number | null = null;
  let remaining = duration;
  let startedAt = Date.now();

  const record: ActiveToast = {
    el: toastEl,
    dismiss: () => {
      if (dismissed) {
        return;
      }
      dismissed = true;
      if (timerId !== null) {
        window.clearTimeout(timerId);
        timerId = null;
      }
      const idx = activeToasts.indexOf(record);
      if (idx !== -1) {
        activeToasts.splice(idx, 1);
      }
      toastEl.classList.add('md-toast--leaving');
      const removeEl = () => {
        toastEl.remove();
      };
      toastEl.addEventListener('animationend', removeEl, { once: true });
      window.setTimeout(removeEl, 220);
    },
  };

  const scheduleDismiss = (ms: number) => {
    startedAt = Date.now();
    timerId = window.setTimeout(() => {
      record.dismiss();
    }, ms);
  };

  toastEl.addEventListener('mouseenter', () => {
    if (dismissed || timerId === null) {
      return;
    }
    window.clearTimeout(timerId);
    timerId = null;
    remaining = Math.max(200, remaining - (Date.now() - startedAt));
    toastEl.classList.add('md-toast--paused');
  });

  toastEl.addEventListener('mouseleave', () => {
    if (dismissed || timerId !== null) {
      return;
    }
    toastEl.classList.remove('md-toast--paused');
    scheduleDismiss(remaining);
  });

  toastEl.addEventListener('click', () => {
    record.dismiss();
  });

  activeToasts.push(record);
  scheduleDismiss(remaining);
}

export function clearAllToasts(): void {
  const snapshot = [...activeToasts];
  for (const item of snapshot) {
    item.dismiss();
  }
}
