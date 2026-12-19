const SVG_NS = 'http://www.w3.org/2000/svg';

const ICONS = {
  home: ['M4 11l8-7 8 7v8a1 1 0 0 1-1 1h-5v-6h-4v6H5a1 1 0 0 1-1-1z'],
  plus: ['M12 5v14M5 12h14'],
  search: ['M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z', 'M20 20l-4-4'],
  send: ['M4 12l16-8-6 16-3-6z', 'M11 14l9-10'],
  paperclip: ['M8 12l6-6a3 3 0 1 1 4 4l-7 7a5 5 0 0 1-7-7l7-7'],
  smile: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M8.5 10h.01M15.5 10h.01M8 14c1.2 1.6 2.5 2.3 4 2.3s2.8-.7 4-2.3'],
  users: ['M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z', 'M2 21v-2a5 5 0 0 1 5-5h4a5 5 0 0 1 5 5v2', 'M17 11a3 3 0 1 0 0-6', 'M22 21v-2a4 4 0 0 0-3-3.8'],
  settings: ['M4 7h10M18 7h2M4 17h2M10 17h10', 'M14 4v6M6 14v6'],
  share: ['M12 16V4M7 9l5-5 5 5M4 20h16'],
  trash: ['M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5'],
  download: ['M12 4v11M7 10l5 5 5-5M4 20h16'],
  close: ['M6 6l12 12M18 6L6 18'],
  'chevron-left': ['M15 6l-6 6 6 6'],
  'chevron-down': ['M6 9l6 6 6-6'],
  copy: ['M9 9h11v11H9z', 'M4 15V4h11'],
  edit: ['M4 20l4-1 11-11-3-3L5 16z', 'M14 6l3 3'],
  reply: ['M9 7L4 12l5 5', 'M4 12h10a6 6 0 0 1 6 6v1'],
  info: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M12 10v7M12 7h.01'],
  check: ['M5 12l5 5L20 7'],
  alert: ['M12 3l10 18H2z', 'M12 9v5M12 17h.01'],
  moon: ['M20 14.5A8.5 8.5 0 0 1 9.5 4 8.5 8.5 0 1 0 20 14.5z'],
  sun: ['M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10z', 'M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4'],
  globe: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M3 12h18', 'M12 3c3 3.5 3 14.5 0 18M12 3c-3 3.5-3 14.5 0 18'],
  volume: ['M4 9v6h4l5 4V5L8 9z', 'M16 9a4 4 0 0 1 0 6M19 6a8 8 0 0 1 0 12'],
  'volume-off': ['M4 9v6h4l5 4V5L8 9z', 'M17 9l4 6M21 9l-4 6'],
  bell: ['M6 17h12l-1-2v-4a5 5 0 0 0-10 0v4z', 'M10 20a2 2 0 0 0 4 0'],
  undo: ['M9 8H4V3', 'M4 8a8 8 0 1 1 1.5 9.5'],
  lock: ['M6 11h12v9H6z', 'M8 11V8a4 4 0 0 1 8 0v3'],
  menu: ['M4 7h16M4 12h16M4 17h16'],
  refresh: ['M20 12a8 8 0 1 1-2.3-5.7M20 4v5h-5'],
  eye: ['M2 12s4-6 10-6 10 6 10 6-4 6-10 6S2 12 2 12z', 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z'],
  'eye-off': ['M3 3l18 18', 'M10.6 6.1A10.7 10.7 0 0 1 12 6c6 0 10 6 10 6a17 17 0 0 1-3.2 3.8M6.5 6.6C3.7 8.5 2 12 2 12s4 6 10 6c1.2 0 2.4-.2 3.5-.6'],
  file: ['M6 3h8l4 4v14H6z', 'M14 3v4h4'],
  image: ['M4 5h16v14H4z', 'M8 11l3 3 2-2 3 3M8 9h.01'],
  logout: ['M10 4H5v16h5', 'M14 8l4 4-4 4M18 12H9'],
  'more-horizontal': ['M5 12h.01M12 12h.01M19 12h.01'],
  upload: ['M12 20V9M7 14l5-5 5 5M4 4h16'],
  'check-circle': ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M8 12l3 3 5-6'],
};

function appendChildren(parent, children) {
  if (children === null || children === undefined || children === false) return;
  if (Array.isArray(children)) {
    for (const child of children) appendChildren(parent, child);
    return;
  }
  if (children instanceof Node) {
    parent.appendChild(children);
    return;
  }
  parent.appendChild(document.createTextNode(String(children)));
}

export function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  if (!props) props = {};
  const classList = [];
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null) continue;
    if (key === 'class' || key === 'className') {
      if (Array.isArray(value)) classList.push(...value.filter(Boolean));
      else classList.push(String(value));
    } else if (key === 'text') {
      node.textContent = String(value);
    } else if (key === 'attrs') {
      for (const [name, attrValue] of Object.entries(value)) {
        if (attrValue === undefined || attrValue === null || attrValue === false) continue;
        node.setAttribute(name, attrValue === true ? '' : String(attrValue));
      }
    } else if (key === 'dataset') {
      for (const [name, dataValue] of Object.entries(value)) {
        if (dataValue === undefined || dataValue === null) continue;
        node.dataset[name] = String(dataValue);
      }
    } else if (key === 'on') {
      for (const [name, handler] of Object.entries(value)) {
        if (!handler) continue;
        if (Array.isArray(handler)) handler.forEach(h => h && node.addEventListener(name, h));
        else node.addEventListener(name, handler);
      }
    } else if (key === 'props') {
      for (const [name, propValue] of Object.entries(value)) node[name] = propValue;
    } else if (key === 'html') {
      // Explicitly unsupported: dynamic HTML parsing is never allowed by the UI primitives.
      continue;
    } else if (key.startsWith('aria-') || key.startsWith('data-')) {
      node.setAttribute(key, value === true ? '' : String(value));
    } else if (key === 'for') {
      node.setAttribute('for', String(value));
    } else {
      try {
        node[key] = value;
      } catch (_) {
        node.setAttribute(key, String(value));
      }
    }
  }
  if (classList.length) node.className = classList.join(' ');
  appendChildren(node, children);
  return node;
}

export function clear(node) {
  if (!node) return;
  while (node.firstChild) node.removeChild(node.firstChild);
}

export function icon(name, className = '') {
  const paths = ICONS[name] || ICONS.info;
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('class', `icon ${className}`.trim());
  for (const d of paths) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    svg.appendChild(path);
  }
  return svg;
}

export function iconButton(iconName, label, onClick, extraClass = '') {
  return el('button', {
    class: `btn-icon ${extraClass}`.trim(),
    type: 'button',
    attrs: { 'aria-label': label, title: label },
    on: { click: onClick },
  }, [icon(iconName)]);
}

function toastRoot() {
  let root = document.getElementById('toasts');
  if (!root) {
    root = el('div', { id: 'toasts', attrs: { role: 'status', 'aria-live': 'polite' } });
    document.body.appendChild(root);
  }
  return root;
}

export function toast(message, { actionLabel = '', onAction = null, duration = 2500, tone = 'info' } = {}) {
  const root = toastRoot();
  const node = el('div', { class: `toast ${tone === 'danger' ? 'tone-danger' : ''}`.trim() });
  node.appendChild(el('span', { text: message }));
  let timer = null;
  let dismissed = false;
  const dismiss = () => {
    if (dismissed) return;
    dismissed = true;
    clearTimeout(timer);
    node.remove();
  };
  if (actionLabel && onAction) {
    node.appendChild(el('button', {
      class: 'toast-action',
      type: 'button',
      text: actionLabel,
      on: {
        click: () => {
          dismiss();
          onAction();
        },
      },
    }));
  }
  root.appendChild(node);
  timer = setTimeout(dismiss, actionLabel ? 5000 : duration);
  return dismiss;
}

export async function copyText(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (_) {
    // fall through to legacy copy
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.className = 'clipboard-fallback';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch (_) {
    return false;
  }
}

let dialogSeq = 0;
export const DIALOG_KEEP_OPEN = Symbol('keep-open');
export const DIALOG_KEEP_PENDING = Symbol('keep-pending');

export function openDialog({ title, description = '', content = null, actions = [], initialFocus = null, onCancel = null, cancelValue = null, className = '' }) {
  return new Promise(resolve => {
    const titleId = `dialog-title-${++dialogSeq}`;
    const dialog = el('dialog', { class: `dialog ${className}`.trim(), attrs: { 'aria-labelledby': titleId } });
    const errorBox = el('div', { class: 'form-error', hidden: true, attrs: { role: 'alert' } });
    const body = el('div', { class: 'dialog-body' });
    if (content) appendChildren(body, content);
    const actionRow = el('div', { class: 'dialog-actions' });
    const inner = el('div', { class: 'dialog-inner' }, [
      el('div', { class: 'dialog-head' }, [
        el('h2', { class: 'dialog-title', id: titleId, text: title }),
        description ? el('p', { class: 'dialog-desc', text: description }) : null,
      ]),
      body,
      errorBox,
    ]);
    dialog.appendChild(inner);

    let settled = false;
    let pending = false;
    let cancelRequested = false;
    const buttons = [];

    const finish = value => {
      if (settled) return;
      settled = true;
      try { dialog.close(); } catch (_) {}
      if (dialog.parentNode) dialog.parentNode.removeChild(dialog);
      resolve(value);
    };

    const requestCancel = () => {
      if (pending) return;
      cancelRequested = true;
      if (typeof onCancel === 'function') onCancel();
      finish(cancelValue);
    };

    const setPending = value => {
      pending = !!value;
      for (const btn of buttons) btn.disabled = pending;
      dialog.dataset.pending = pending ? 'true' : 'false';
    };

    const setError = message => {
      if (!message) {
        errorBox.hidden = true;
        errorBox.textContent = '';
      } else {
        errorBox.hidden = false;
        errorBox.textContent = message;
      }
    };

    const ctx = { dialog, body, setPending, setError, requestCancel, close: finish };

    for (const action of actions) {
      const variantClass = action.variant === 'primary' ? 'btn-primary'
        : action.variant === 'danger' ? 'btn-danger'
        : action.variant === 'ghost' ? 'btn-ghost' : 'btn-plain';
      const btn = el('button', {
        class: `btn ${variantClass}`,
        type: 'button',
        text: action.label,
        attrs: action.id ? { id: action.id } : undefined,
        on: {
          click: async () => {
            if (pending) return;
            if (action.cancel) {
              requestCancel();
              return;
            }
            if (!action.onClick) {
              finish(action.value !== undefined ? action.value : null);
              return;
            }
            try {
              setError('');
              setPending(true);
              const result = await action.onClick(ctx);
              if (result === DIALOG_KEEP_PENDING) return;
              setPending(false);
              if (result === DIALOG_KEEP_OPEN) return;
              finish(action.value !== undefined ? action.value : result);
            } catch (err) {
              setPending(false);
              setError(err?.message || String(err));
            }
          },
        },
      });
      if (action.autofocus) initialFocus = btn;
      buttons.push(btn);
      actionRow.appendChild(btn);
    }
    if (actions.length) inner.appendChild(actionRow);

    dialog.addEventListener('cancel', event => {
      event.preventDefault();
      requestCancel();
    });
    dialog.addEventListener('click', event => {
      if (event.target === dialog) {
        // Native backdrop clicks are intentionally ignored; closing requires an explicit action.
        event.stopPropagation();
      }
    });
    dialog.addEventListener('close', () => {
      if (!settled) finish(cancelRequested ? cancelValue : cancelValue);
    });

    document.getElementById('dialog-root').appendChild(dialog);
    dialog.showModal();
    const focusTarget = initialFocus || dialog.querySelector('input, textarea, select, button');
    if (focusTarget) {
      try { focusTarget.focus(); } catch (_) {}
    }
  });
}

export async function confirmDialog({ title, message, confirmLabel, cancelLabel, danger = false }) {
  const result = await openDialog({
    title,
    content: el('p', { class: 'dialog-desc', text: message }),
    actions: [
      { label: cancelLabel, cancel: true, variant: 'ghost', value: false },
      { label: confirmLabel, variant: danger ? 'danger' : 'primary', value: true },
    ],
  });
  return result === true;
}

export function formatSize(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatTime(ts, lang) {
  const d = new Date(Number(ts));
  if (!ts || Number.isNaN(d.getTime())) return '--:--';
  return d.toLocaleTimeString(lang === 'zh-CN' ? 'zh-CN' : 'en', { hour: '2-digit', minute: '2-digit', hour12: false });
}

export function formatDateTime(ts, lang) {
  const d = new Date(Number(ts));
  if (!ts || Number.isNaN(d.getTime())) return '';
  return d.toLocaleString(lang === 'zh-CN' ? 'zh-CN' : 'en', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  });
}

export function formatRelative(ts, lang) {
  if (!ts) return null;
  const diff = Date.now() - Number(ts);
  const abs = Math.abs(diff);
  const rtf = new Intl.RelativeTimeFormat(lang === 'zh-CN' ? 'zh-CN' : 'en', { numeric: 'auto' });
  if (abs < 60 * 1000) return rtf.format(0, 'second');
  if (abs < 60 * 60 * 1000) return rtf.format(-Math.round(diff / 60000), 'minute');
  if (abs < 24 * 60 * 60 * 1000) return rtf.format(-Math.round(diff / 3600000), 'hour');
  if (abs < 7 * 24 * 60 * 60 * 1000) return rtf.format(-Math.round(diff / 86400000), 'day');
  return new Date(Number(ts)).toLocaleDateString(lang === 'zh-CN' ? 'zh-CN' : 'en');
}

export function formatSpeed(bytes, ms) {
  if (!ms || ms <= 0) return `0 B/s`;
  const bps = (Number(bytes) || 0) / (ms / 1000);
  if (bps < 1024) return `${Math.round(bps)} B/s`;
  if (bps < 1024 * 1024) return `${(bps / 1024).toFixed(1)} KB/s`;
  return `${(bps / (1024 * 1024)).toFixed(1)} MB/s`;
}

export function avatarTone(id) {
  const text = String(id || '');
  let hash = 0;
  for (let i = 0; i < text.length; i++) hash = ((hash << 5) - hash + text.charCodeAt(i)) | 0;
  return `avatar-tone-${Math.abs(hash) % 8}`;
}

export function displayNameFor(user, t) {
  if (!user) return t('guest');
  return user.nickname || t('guest');
}

export function makeAvatar(label, id, small = false) {
  const text = String(label || '?').trim();
  const fallback = text ? [...text][0].toUpperCase() : '?';
  return el('div', {
    class: `avatar ${avatarTone(id)} ${small ? 'avatar-sm' : ''}`.trim(),
    attrs: { 'aria-hidden': 'true' },
    text: fallback,
  });
}
