import { api, ApiError } from '../api.js';
import { getLang, setLang, t } from '../i18n.js';
import {
  DIALOG_KEEP_OPEN,
  avatarTone,
  clear,
  copyText,
  el,
  formatRelative,
  icon,
  iconButton,
  openDialog,
  toast,
} from '../ui.js';
import { isCryptoAvailable, createRoomAuthKey } from '../crypto.js';
import { CRYPTO, makeRoomId } from '../protocol.js';

export function createLobbyView(ctx) {
  let state = {
    rooms: null,
    publicChannel: false,
    loading: true,
    showSkeleton: false,
    error: null,
    filter: '',
    refreshing: false,
  };
  let alive = true;
  let skeletonTimer = null;
  let pollTimer = null;
  let abortController = null;
  let seq = 0;
  let viewEvents = null;
  let dom = null;

  function lang() {
    return getLang();
  }

  function refreshButtonLabel() {
    return getLang() === 'zh-CN' ? 'EN' : '中文';
  }

  function themeIconName() {
    return ctx.getTheme() === 'dark' ? 'sun' : 'moon';
  }

  function buildStatic() {
    const refreshBtn = iconButton('refresh', t('refresh'), () => loadRooms({ manual: true }));
    const themeBtn = iconButton(themeIconName(), t('theme'), () => { ctx.toggleTheme(); syncThemeButton(); });
    const langBtn = el('button', {
      class: 'btn btn-plain',
      type: 'button',
      text: refreshButtonLabel(),
      attrs: { 'aria-label': t('language'), title: t('language') },
      on: { click: () => setLang(getLang() === 'zh-CN' ? 'en' : 'zh-CN') },
    });
    const createBtn = el('button', {
      class: 'btn btn-primary',
      type: 'button',
      on: { click: () => openCreateDialog() },
    }, [icon('plus'), el('span', { text: t('createRoom') })]);

    const title = el('h1', { class: 'brand-title', text: t('appName') });
    const sub = el('p', { class: 'brand-sub', text: t('appDesc') });
    const brand = el('div', { class: 'brand' }, [
      el('div', { class: 'brand-mark' }, [icon('globe')]),
      el('div', { class: 'brand-text' }, [title, sub]),
    ]);
    const actions = el('div', { class: 'topbar-actions' }, [refreshBtn, langBtn, themeBtn, createBtn]);
    const topbar = el('header', { class: 'topbar' }, [brand, actions]);

    const publicMount = el('div', { class: 'lobby-section' });
    const roomsTitle = el('h2', { class: 'section-title', text: t('rooms') });
    const searchInput = el('input', {
      type: 'search',
      value: state.filter,
      attrs: {
        'aria-label': t('searchRoomsPlaceholder'),
        placeholder: t('searchRoomsPlaceholder'),
        autocomplete: 'off',
      },
      on: {
        input: () => {
          state.filter = searchInput.value;
          renderRooms();
        },
      },
    });
    const searchField = el('div', { class: 'search-field' }, [icon('search', 'icon-sm'), searchInput]);
    const sectionHead = el('div', { class: 'section-head' }, [
      roomsTitle,
      el('div', { class: 'section-spacer' }),
      searchField,
    ]);
    const content = el('div', { class: 'lobby-content' });
    const main = el('main', { id: 'main-content', class: 'lobby-section' }, [
      publicMount,
      el('section', { class: 'lobby-section', attrs: { 'aria-label': t('rooms') } }, [sectionHead, content]),
    ]);
    const view = el('div', { class: 'app-shell' }, [
      el('div', { class: 'lobby-view' }, [topbar, main]),
    ]);

    dom = { view, main, publicMount, roomsTitle, searchInput, content, title, sub, refreshBtn, langBtn, themeBtn, createBtn, actions };
    searchInput.value = state.filter;
  }

  function syncThemeButton() {
    if (!dom) return;
    clear(dom.themeBtn);
    dom.themeBtn.appendChild(icon(themeIconName()));
    dom.themeBtn.setAttribute('aria-label', t('theme'));
    dom.themeBtn.setAttribute('title', t('theme'));
  }

  function syncStaticText() {
    if (!dom) return;
    document.title = `${t('appName')} · ${t('lobbyTitle')}`;
    dom.title.textContent = t('appName');
    dom.sub.textContent = t('appDesc');
    dom.roomsTitle.textContent = t('rooms');
    dom.searchInput.setAttribute('aria-label', t('searchRoomsPlaceholder'));
    dom.searchInput.setAttribute('placeholder', t('searchRoomsPlaceholder'));
    dom.refreshBtn.setAttribute('aria-label', t('refresh'));
    dom.refreshBtn.setAttribute('title', t('refresh'));
    syncThemeButton();
    dom.langBtn.textContent = refreshButtonLabel();
    dom.langBtn.setAttribute('aria-label', t('language'));
    dom.langBtn.setAttribute('title', t('language'));
    clear(dom.createBtn);
    dom.createBtn.append(icon('plus'), el('span', { text: t('createRoom') }));
    renderPublic();
    renderRooms();
  }

  function renderPublic() {
    if (!dom) return;
    clear(dom.publicMount);
    if (!state.publicChannel) return;
    dom.publicMount.appendChild(
      el('a', { class: 'public-card', href: '/chat' }, [
        el('div', { class: 'public-card-icon' }, [icon('globe')]),
        el('div', { class: 'public-card-body' }, [
          el('div', { class: 'public-card-title' }, [
            el('span', { text: t('publicChannel') }),
            el('span', { class: 'badge', text: t('publicChannelUnencrypted') }),
          ]),
          el('div', { class: 'public-card-desc', text: t('publicChannelDesc') }),
        ]),
        icon('chevron-left'),
      ])
    );
  }

  function roomCard(room) {
    const name = room.name || room.id;
    const initial = [...String(name)].slice(0, 1).join('').toUpperCase() || '?';
    const avatar = el('div', { class: `avatar ${avatarTone(room.id)}`, attrs: { 'aria-hidden': 'true' }, text: initial });
    const badge = el('span', { class: `badge ${room.encrypted ? 'badge-accent' : ''}`.trim() }, [
      icon(room.encrypted ? 'lock' : 'globe', 'icon-sm'),
      el('span', { text: room.encrypted ? t('encryptedRoom') : t('publicRoom') }),
    ]);
    const relative = formatRelative(room.lastActivity, lang());
    const meta = el('div', { class: 'room-card-meta' }, [
      badge,
      el('span', { text: `${room.online || 0} ${t('usersOnline')}` }),
      el('span', { attrs: { 'aria-hidden': 'true' }, text: '·' }),
      el('span', { text: relative || t('lastActiveNever') }),
    ]);
    const main = el('a', {
      class: 'room-card-main',
      href: `/${encodeURIComponent(room.id)}`,
    }, [
      avatar,
      el('div', { class: 'room-card-body' }, [
        el('div', { class: 'room-card-name', text: name }),
        meta,
      ]),
    ]);
    const shareBtn = iconButton('share', `${t('share')} ${name}`, () => openShareDialog(room));
    const deleteBtn = iconButton('trash', `${t('deleteRoom')} ${name}`, () => openDeleteDialog(room));
    const actions = el('div', { class: 'room-card-actions' }, [shareBtn, deleteBtn]);
    return el('article', { class: 'room-card' }, [main, actions]);
  }

  function renderRooms() {
    if (!dom) return;
    clear(dom.content);
    if (state.rooms === null && state.loading) {
      if (state.showSkeleton) {
        const grid = el('div', { class: 'skeleton-grid', attrs: { 'aria-hidden': 'true' } });
        for (let i = 0; i < 6; i++) grid.appendChild(el('div', { class: 'skeleton-card' }));
        dom.content.appendChild(grid);
      }
      return;
    }
    if (state.rooms === null && state.error) {
      dom.content.appendChild(el('div', { class: 'empty-state' }, [
        el('div', { class: 'empty-icon' }, [icon('alert')]),
        el('div', { class: 'empty-title', text: t('loadFailed') }),
        el('div', { class: 'empty-hint', text: state.error }),
        el('button', { class: 'btn btn-primary', type: 'button', text: t('retry'), on: { click: () => loadRooms({ manual: true }) } }),
      ]));
      return;
    }
    const rooms = state.rooms || [];
    const query = state.filter.trim().toLowerCase();
    const filtered = query ? rooms.filter(room => String(room.name || room.id).toLowerCase().includes(query)) : rooms;
    if (rooms.length === 0) {
      dom.content.appendChild(el('div', { class: 'empty-state' }, [
        el('div', { class: 'empty-icon' }, [icon('lock')]),
        el('div', { class: 'empty-title', text: t('noRoomsTitle') }),
        el('div', { class: 'empty-hint', text: t('noRoomsHint') }),
        el('button', { class: 'btn btn-primary', type: 'button', on: { click: () => openCreateDialog() } }, [
          icon('plus'),
          el('span', { text: t('createRoom') }),
        ]),
      ]));
      return;
    }
    if (filtered.length === 0) {
      dom.content.appendChild(el('div', { class: 'empty-state' }, [
        el('div', { class: 'empty-icon' }, [icon('search')]),
        el('div', { class: 'empty-title', text: t('searchNoResults') }),
        el('button', {
          class: 'btn btn-ghost',
          type: 'button',
          text: t('clearSearch'),
          on: {
            click: () => {
              state.filter = '';
              if (dom) dom.searchInput.value = '';
              renderRooms();
            },
          },
        }),
      ]));
      return;
    }
    const grid = el('div', { class: 'room-grid' }, filtered.map(roomCard));
    dom.content.appendChild(grid);
  }

  async function loadRooms({ manual = false, quiet = false } = {}) {
    if (!alive) return;
    if (manual) {
      if (state.refreshing) return;
      state.refreshing = true;
      if (dom) dom.refreshBtn.disabled = true;
    }
    if (state.rooms === null && state.loading && !quiet) {
      clearTimeout(skeletonTimer);
      skeletonTimer = setTimeout(() => {
        if (!alive) return;
        state.showSkeleton = true;
        renderRooms();
      }, 250);
    }
    abortController?.abort();
    abortController = new AbortController();
    const currentSeq = ++seq;
    try {
      const data = await api.getRooms();
      if (!alive || currentSeq !== seq) return;
      state.rooms = Array.isArray(data?.rooms) ? data.rooms : [];
      state.publicChannel = !!data?.publicChannel;
      state.error = null;
      state.loading = false;
      clearTimeout(skeletonTimer);
      state.showSkeleton = false;
      renderPublic();
      renderRooms();
    } catch (err) {
      if (!alive || currentSeq !== seq) return;
      if (err?.name === 'AbortError') return;
      state.loading = false;
      clearTimeout(skeletonTimer);
      state.showSkeleton = false;
      if (state.rooms !== null) {
        if (!quiet) toast(t('refreshFailed'), { tone: 'danger' });
      } else {
        state.error = err?.message || t('loadFailed');
        renderRooms();
      }
    } finally {
      if (manual) {
        state.refreshing = false;
        if (dom) dom.refreshBtn.disabled = false;
      }
    }
  }

  function passwordInputWithToggle({ id, placeholder, autocomplete = 'off' }) {
    const input = el('input', { id, type: 'password', placeholder, autocomplete, attrs: { 'aria-label': placeholder } });
    const toggle = iconButton('eye', t('showPassword'), () => {
      const hidden = input.type === 'password';
      input.type = hidden ? 'text' : 'password';
      clear(toggle);
      toggle.appendChild(icon(hidden ? 'eye-off' : 'eye'));
      const label = hidden ? t('hidePassword') : t('showPassword');
      toggle.setAttribute('aria-label', label);
      toggle.setAttribute('title', label);
    }, 'input-toggle');
    return { input, wrap: el('div', { class: 'input-affix' }, [input, toggle]) };
  }

  async function openCreateDialog() {
    const cryptoOk = isCryptoAvailable();
    const nameInput = el('input', { id: 'create-room-name', type: 'text', placeholder: t('roomNamePlaceholder'), autocomplete: 'off', maxLength: 32 });
    const pwd = passwordInputWithToggle({ id: 'create-room-password', placeholder: t('roomPasswordPlaceholder') });
    if (!cryptoOk) {
      pwd.input.disabled = true;
      pwd.input.placeholder = t('secureContextRequired');
    }
    const delInput = el('input', { id: 'create-delete-password', type: 'password', placeholder: t('deletionPasswordPlaceholder'), autocomplete: 'off' });
    const visibleInput = el('input', { id: 'create-visible', type: 'checkbox', checked: true });
    const note = el('div', { class: 'form-note', text: cryptoOk ? t('roomPasswordHintV2') : t('secureContextRequired') });

    const content = [
      el('div', { class: 'field' }, [
        el('label', { for: 'create-room-name', text: t('roomName') }),
        nameInput,
      ]),
      el('div', { class: 'field' }, [
        el('label', { for: 'create-room-password', text: t('roomPasswordOptional') }),
        pwd.wrap,
        el('div', { class: 'field-hint', text: cryptoOk ? t('roomPasswordHintV2') : t('secureContextRequired') }),
        el('div', { class: 'field-hint', text: t('roomPasswordRule') }),
      ]),
      el('div', { class: 'field' }, [
        el('label', { for: 'create-delete-password', text: t('deletionPassword') }),
        delInput,
        el('div', { class: 'field-hint', text: t('deletionPasswordHint') }),
      ]),
      el('label', { class: 'checkbox-row', for: 'create-visible' }, [visibleInput, el('span', { text: t('showInLobby') })]),
      note,
    ];

    const result = await openDialog({
      title: t('newRoom'),
      content,
      initialFocus: nameInput,
      actions: [
        { label: t('cancel'), cancel: true, variant: 'ghost', value: null },
        {
          label: t('createRoom'),
          variant: 'primary',
          onClick: async dctx => {
            const name = nameInput.value.replace(/\s+/g, ' ').trim();
            if (!name) { dctx.setError(t('roomNameRequired')); nameInput.focus(); return DIALOG_KEEP_OPEN; }
            if ([...name].length > 32) { dctx.setError(t('roomNameTooLong')); nameInput.focus(); return DIALOG_KEEP_OPEN; }
            const password = pwd.input.value;
            if (password && !cryptoOk) { dctx.setError(t('secureContextRequired')); return DIALOG_KEEP_OPEN; }
            const deletionPassword = delInput.value;
            if (!deletionPassword) { dctx.setError(t('deletionPasswordRequired')); delInput.focus(); return DIALOG_KEEP_OPEN; }
            if ([...deletionPassword].length > 128 || /[\u0000-\u001f\u007f-\u009f]/.test(deletionPassword)) {
              dctx.setError(t('deletionPasswordRequired'));
              delInput.focus();
              return DIALOG_KEEP_OPEN;
            }
            for (let attempt = 0; attempt < 3; attempt++) {
              const roomId = makeRoomId(name);
              let verifier = '';
              if (password) {
                try {
                  verifier = await createRoomAuthKey(password, roomId);
                } catch (err) {
                  dctx.setError(err?.code === 'CRYPTO_UNAVAILABLE' ? t('secureContextRequired') : (err?.message || t('createFailed')));
                  return DIALOG_KEEP_OPEN;
                }
              }
              try {
                const data = await api.createRoom({
                  roomId,
                  name,
                  passwordVerifier: verifier,
                  cryptoVersion: password ? CRYPTO.V2 : 0,
                  kdfIterations: password ? CRYPTO.V2_KDF_ITERATIONS : 0,
                  deletionPassword,
                  visibleInLobby: visibleInput.checked,
                });
                return { room: data.room };
              } catch (err) {
                if (err instanceof ApiError && err.status === 409 && attempt < 2) continue;
                if (err instanceof ApiError && err.status === 409) {
                  dctx.setError(t('roomAlreadyExists'));
                  return DIALOG_KEEP_OPEN;
                }
                dctx.setError(err?.message || t('createFailed'));
                return DIALOG_KEEP_OPEN;
              }
            }
            return DIALOG_KEEP_OPEN;
          },
        },
      ],
    });

    if (result && result.room) {
      toast(t('roomCreated'));
      ctx.navigate(`/${encodeURIComponent(result.room.id)}`);
    }
  }

  async function openDeleteDialog(room) {
    const pwdInput = el('input', { id: 'delete-room-password', type: 'password', placeholder: t('deletePwdPlaceholder'), autocomplete: 'off' });
    const content = [
      el('p', { class: 'dialog-desc', text: t('deleteRoomWarning') }),
      el('div', { class: 'form-note', text: `${t('deleteRoomConfirmTitle')} · ${room.name || room.id}` }),
      el('div', { class: 'field' }, [
        el('label', { for: 'delete-room-password', text: t('deletionPassword') }),
        pwdInput,
      ]),
    ];
    const result = await openDialog({
      title: t('deleteRoomConfirmTitle'),
      content,
      initialFocus: pwdInput,
      actions: [
        { label: t('cancel'), cancel: true, variant: 'ghost', value: null },
        {
          label: t('deleteRoom'),
          variant: 'danger',
          onClick: async dctx => {
            const password = pwdInput.value;
            if (!password) { dctx.setError(t('deletionPasswordRequired')); pwdInput.focus(); return DIALOG_KEEP_OPEN; }
            try {
              await api.deleteRoom(room.id, password);
              return { deleted: true };
            } catch (err) {
              if (err instanceof ApiError && err.status === 403) {
                dctx.setError(t('deleteRoomPasswordWrong'));
              } else {
                dctx.setError(err?.message || t('deleteFailed'));
              }
              pwdInput.focus();
              return DIALOG_KEEP_OPEN;
            }
          },
        },
      ],
    });
    if (result && result.deleted) {
      toast(t('deleteRoomSuccess'));
      loadRooms({ manual: true });
    }
  }

  async function openShareDialog(room) {
    const link = `${location.origin}/${encodeURIComponent(room.id)}`;
    const linkInput = el('input', { id: 'share-room-link', type: 'text', value: link, readonly: true, attrs: { 'aria-label': t('shareLink') } });
    const content = [
      el('div', { class: 'field' }, [
        el('label', { for: 'share-room-link', text: t('shareLink') }),
        linkInput,
        el('div', { class: 'field-hint', text: t('shareLinkHint') }),
      ]),
    ];
    await openDialog({
      title: t('shareRoom'),
      description: room.name || room.id,
      content,
      initialFocus: linkInput,
      actions: [
        { label: t('close'), cancel: true, variant: 'ghost', value: null },
        {
          label: t('copyLink'),
          variant: 'primary',
          onClick: async () => {
            const ok = await copyText(link);
            toast(ok ? t('shareLinkCopied') : t('shareLinkCopyFailed'), { tone: ok ? 'info' : 'danger' });
            return DIALOG_KEEP_OPEN;
          },
        },
      ],
    });
  }

  function mount(container) {
    viewEvents = new AbortController();
    buildStatic();
    syncStaticText();
    container.appendChild(dom.view);
    document.addEventListener('visibilitychange', () => {
      if (!alive) return;
      if (!document.hidden) loadRooms({ quiet: true });
    }, { signal: viewEvents.signal });
    document.addEventListener('xrelay:themechange', () => syncThemeButton(), { signal: viewEvents.signal });
    loadRooms();
    pollTimer = setInterval(() => {
      if (!alive || document.hidden) return;
      loadRooms({ quiet: true });
    }, 15000);
  }

  function refreshText() {
    if (!dom) return;
    syncStaticText();
  }

  function destroy() {
    alive = false;
    clearTimeout(skeletonTimer);
    clearInterval(pollTimer);
    skeletonTimer = null;
    pollTimer = null;
    abortController?.abort();
    viewEvents?.abort();
    dom = null;
  }

  return { mount, refreshText, destroy };
}
