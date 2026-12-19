import { api, ApiError } from '../api.js';
import { getLang, setLang, t } from '../i18n.js';
import {
  DIALOG_KEEP_OPEN,
  DIALOG_KEEP_PENDING,
  avatarTone,
  clear,
  confirmDialog,
  copyText,
  el,
  formatDateTime,
  formatSize,
  formatSpeed,
  formatTime,
  icon,
  iconButton,
  makeAvatar,
  openDialog,
  toast,
} from '../ui.js';
import { RoomClient } from '../socket.js';
import { PeerManager, safeBlobMime, sanitizeFileName } from '../rtc.js';
import { R, LIMITS, INTERNAL_ROOM_ID, randomHex } from '../protocol.js';
import { encryptText, isCryptoAvailable } from '../crypto.js';
import { renderMarkdown, highlightFragment } from '../markdown.js';
import { storage } from '../storage.js';

const MAX_TEXT = LIMITS.MAX_TEXT_CHARS;
const WEBRTC_OK = typeof RTCPeerConnection !== 'undefined';

const EMOJIS = '😀 😃 😄 😁 😅 😂 🤣 😊 😇 🙂 🙃 😉 😌 😍 🥰 😘 😗 😙 😚 😋 😛 😝 😜 🤪 🤨 🧐 🤓 😎 🤩 🥳 😏 😒 😞 😔 😟 😕 🙁 😣 😖 😫 😩 🥺 😢 😭 😤 😠 😡 🤬 🤯 😳 🥵 🥶 😱 😨 😰 😥 😓 🤗 🤔 🤭 🤫 🤥 😶 😐 😑 😬 🙄 😯 😦 😧 😮 😲 🥱 😴 🤤 😪 😵 🤐 🥴 🤢 🤮 🤧 😷 🤒 🤕 🤑 🤠 😈 👿 👹 👺 🤡 💩 👻 💀 👽 👾 🤖 🎃 😺 😸 😹 😻 😼 😽 🙀 😿 😾 ❤️ 🧡 💛 💚 💙 💜 🖤 🤍 🤎 💔 ❣️ 💕 💞 💓 💗 💖 💘 💝 💟 👍 👎 👌 ✌️ 🤞 🤟 🤘 🤙 👈 👉 👆 👇 ☝️ ✋ 🤚 🖐️ 🖖 👋 🤏 ✍️ 👏 🙌 🤝 🙏 💪 🦵 🦶 👂 🦻 👃 🧠 🦷 🦴 👀 👁️ 👅 👄 🎉 🔥 🚀 ✅ ❌ 💯'.split(' ');

function deviceLabel() {
  const ua = navigator.userAgent || '';
  let os = 'Linux';
  if (ua.includes('Win')) os = 'Windows';
  else if (ua.includes('Mac')) os = 'macOS';
  else if (ua.includes('Android')) os = 'Android';
  else if (ua.includes('iPhone') || ua.includes('iPad')) os = 'iOS';
  let browser = '';
  if (ua.includes('Edg/')) browser = 'Edge';
  else if (ua.includes('Firefox/')) browser = 'Firefox';
  else if (ua.includes('Chrome/')) browser = 'Chrome';
  else if (ua.includes('Safari/') && !ua.includes('Chrome')) browser = 'Safari';
  return browser ? `${os} · ${browser}` : os;
}

function dayKey(ts) {
  const d = new Date(Number(ts));
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

function getNickname() {
  const raw = storage.get('nickname', '');
  return [...String(raw || '').trim()].slice(0, LIMITS.MAX_NICKNAME_CHARS).join('');
}

function previewText(text, max = 100) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  const chars = [...value];
  return chars.length > max ? chars.slice(0, max).join('') + '…' : value;
}

function isTypingTarget(target) {
  if (!target || !target.tagName) return false;
  const tag = target.tagName.toLowerCase();
  return tag === 'input' || tag === 'textarea' || target.isContentEditable;
}

export function createRoomView(ctx, { roomId, isPublicChannel }) {
  let container = null;
  let events = null;

  const state = {
    alive: true,
    routeRoomId: roomId,
    isPublicChannel: !!isPublicChannel,
    client: null,
    ready: false,
    terminal: null,
    meta: null,
    me: null,
    users: new Map(),
    typing: new Map(),
    messages: new Map(),
    editingId: null,
    editingPending: false,
    draftReply: null,
    search: { open: false, query: '', index: 0, total: 0, currentKey: null, savedScrollTop: 0 },
    connection: 'connecting',
    scrolled: false,
    unread: 0,
    soundOn: storage.get('sound', '1') !== '0',
    notificationsOn: storage.get('notifications', '0') === '1',
    peerManager: null,
    peerId: null,
    incomingProgress: null,
    sending: false,
    authCtx: null,
    authInput: null,
    authRoomName: '',
    openMenu: null,
    menuEvents: null,
    lastDeleted: null,
    layoutRoot: null,
    dom: null,
    timers: { typingCleanup: null, latency: null, typingIdle: null },
    lastTypingSent: 0,
    typingSent: false,
    audioCtx: null,
    lastTypingRender: '',
    dropOverlay: null,
    dragDepth: 0,
    lastFocus: null,
    fileDialogOpen: false,
    showSidebar: false,
  };

  function lang() {
    return getLang();
  }

  function roomDisplayName() {
    if (state.meta) {
      if (state.meta.roomId === INTERNAL_ROOM_ID) return t('publicChannel');
      return state.meta.roomName || state.meta.roomId;
    }
    if (state.routeRoomId) return state.routeRoomId;
    return isPublicChannel ? t('publicChannel') : t('connecting');
  }

  function isEncryptedRoom() {
    return !!state.meta && !state.meta.isPublic && state.meta.cryptoVersion > 0;
  }

  function displayName(user) {
    if (!user) return t('guest');
    return user.nickname || t('guest');
  }

  function authorName(msg) {
    if (msg.mine) return state.me?.nickname || getNickname() || msg.nickname || t('me');
    if (msg.nickname) return msg.nickname;
    return displayName(state.users.get(msg.uid));
  }

  function msgPreview(msg) {
    if (!msg) return t('replyUnavailable');
    if (msg.file) return `[${t('file')}] ${msg.file.name}`;
    if (msg.text === null) return t('encryptionFailed');
    return previewText(msg.text, 100);
  }

  function sortedMessages() {
    return [...state.messages.values()].sort((a, b) => {
      if (a.ts !== b.ts) return a.ts - b.ts;
      return String(a.key).localeCompare(String(b.key));
    });
  }

  function updateDocumentTitle() {
    const base = state.meta ? `${roomDisplayName()} · ${t('appName')}` : t('appName');
    document.title = state.unread > 0 ? `(${state.unread > 99 ? '99+' : state.unread}) ${base}` : base;
  }

  /* ── State screens ─────────────────────────── */

  function renderStateScreen({ title, hint, iconName = 'lock', retry = false }) {
    const root = el('div', { class: 'app-shell' });
    const actions = [];
    if (retry) {
      actions.push(el('button', {
        class: 'btn btn-primary',
        type: 'button',
        on: { click: () => state.client?.retryNow() },
      }, [icon('refresh'), el('span', { text: t('retry') })]));
    }
    actions.push(el('button', {
      class: 'btn btn-ghost',
      type: 'button',
      on: { click: () => ctx.navigate('/') },
    }, [icon('chevron-left'), el('span', { text: t('backToLobby') })]));
    const titleEl = el('h1', { text: title });
    const hintEl = el('p', { text: hint });
    const screen = el('main', { class: 'room-state-screen', id: 'main-content' }, [
      el('div', { class: 'room-state-icon' }, [icon(iconName)]),
      titleEl,
      hintEl,
      el('div', { class: 'room-state-actions' }, actions),
    ]);
    root.appendChild(screen);
    clear(container);
    container.appendChild(root);
    state.dom = { screen: root, titleEl, hintEl };
    state.layoutRoot = null;
    updateDocumentTitle();
  }

  function updateStateScreenForStatus() {
    if (!state.dom?.screen || state.layoutRoot) return;
    if (state.terminal) return;
    let title = t('connecting');
    let hint = state.routeRoomId || t('publicChannel');
    if (state.connection === 'auth') {
      title = state.authRoomName || state.routeRoomId || t('roomPasswordTitle');
      hint = t('auth');
    } else if (state.connection === 'reconnecting') {
      title = t('reconnecting');
    } else if (state.connection === 'disconnected') {
      title = t('disconnected');
    }
    state.dom.titleEl.textContent = title;
    state.dom.hintEl.textContent = hint;
  }

  function showTerminalScreen(err) {
    const code = err?.code || 'error';
    let title = t('disconnected');
    let hint = err?.message || '';
    let iconName = 'alert';
    if (code === 'not_found') {
      title = t('roomNotFoundTitle');
      hint = t('roomNotFoundHint');
      iconName = 'search';
    } else if (code === 'public_unavailable') {
      title = t('publicUnavailableTitle');
      hint = t('publicUnavailableHint');
      iconName = 'globe';
    } else if (code === 'session_replaced') {
      title = t('disconnected');
      hint = t('roomNotFoundHint');
      iconName = 'alert';
    } else if (!hint) {
      hint = t('reconnecting');
    }
    state.connection = 'disconnected';
    renderStateScreen({ title, hint, iconName, retry: false });
  }

  /* ── Layout construction ───────────────────── */

  function buildLayout() {
    const refs = {};

    refs.chatTitle = el('h1', { class: 'chat-title', text: roomDisplayName() });
    refs.chatBadge = el('span');
    refs.headerDot = el('span', { class: 'status-dot connected' });
    refs.headerStatus = el('span', { text: t('connected') });
    refs.chatSubtitle = el('div', { class: 'chat-subtitle' }, [refs.headerDot, refs.headerStatus]);

    refs.menuBtn = iconButton('menu', t('roomMenu'), openSidebar, 'mobile-only');
    refs.searchBtn = iconButton('search', t('searchBtn'), openSearch);
    refs.soundBtn = iconButton(state.soundOn ? 'volume' : 'volume-off', t('sound'), toggleSound);
    refs.soundBtn.dataset.role = 'sound';

    const header = el('header', { class: 'chat-header' }, [
      refs.menuBtn,
      el('div', { class: 'chat-header-main' }, [
        el('div', { class: 'chat-title-row' }, [refs.chatTitle, refs.chatBadge]),
        refs.chatSubtitle,
      ]),
      refs.searchBtn,
      refs.soundBtn,
    ]);

    refs.bannerText = el('span', { text: t('reconnecting') });
    refs.bannerRetry = el('button', {
      class: 'btn btn-primary',
      type: 'button',
      on: { click: () => state.client?.retryNow() },
    }, [icon('refresh'), el('span', { text: t('reconnectNow') })]);
    refs.banner = el('div', { class: 'chat-banner', hidden: true }, [refs.bannerText, refs.bannerRetry]);

    refs.searchInput = el('input', {
      class: 'search-input',
      type: 'search',
      attrs: { 'aria-label': t('searchMessagesLabel'), placeholder: t('searchPlaceholder'), autocomplete: 'off' },
    });
    refs.searchCount = el('span', { class: 'search-count tabular', attrs: { 'aria-live': 'polite' } });
    refs.searchPrev = iconButton('chevron-left', t('searchPrev'), () => goSearch(-1));
    refs.searchNext = iconButton('chevron-down', t('searchNext'), () => goSearch(1));
    refs.searchNext.classList.add('search-next-icon');
    refs.searchClose = iconButton('close', t('closeSearch'), closeSearch);
    refs.searchBar = el('div', { class: 'search-bar', hidden: true }, [
      refs.searchInput, refs.searchCount, refs.searchPrev, refs.searchNext, refs.searchClose,
    ]);
    refs.searchInput.addEventListener('input', () => {
      state.search.query = refs.searchInput.value;
      state.search.index = 0;
      renderMessages({ preserveScroll: true });
      updateSearchCount();
    });
    refs.searchInput.addEventListener('keydown', e => {
      if (e.isComposing) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        goSearch(e.shiftKey ? -1 : 1);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        closeSearch();
      }
    });

    refs.messageColumn = el('div', { class: 'message-column' });
    refs.messagesScroll = el('div', { class: 'messages-scroll', attrs: { role: 'log', 'aria-label': t('rooms') } });
    refs.messagesScroll.appendChild(refs.messageColumn);
    refs.messagesScroll.addEventListener('scroll', handleScroll);

    refs.unreadBadge = el('span', { class: 'badge tabular', hidden: true, text: '0' });
    refs.scrollFab = el('button', {
      class: 'btn scroll-fab',
      type: 'button',
      hidden: true,
      attrs: { 'aria-label': t('scrollBottom'), title: t('scrollBottom') },
      on: { click: scrollToBottom },
    }, [icon('chevron-down'), el('span', { text: t('scrollBottom') }), refs.unreadBadge]);

    refs.replyBarHost = el('div');
    refs.incomingProgressHost = el('div');

    refs.composerInput = el('textarea', {
      class: 'composer-input',
      rows: 1,
      attrs: { 'aria-label': t('messageInputLabel'), placeholder: t('messagePlaceholder'), autocomplete: 'off' },
    });
    refs.composerInput.addEventListener('input', () => {
      autoResizeComposer();
      updateComposerState();
      onComposerTyping();
    });
    refs.composerInput.addEventListener('keydown', e => {
      if (e.isComposing) return;
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendCurrentMessage();
      }
    });
    refs.composerInput.addEventListener('focus', () => { onComposerTyping(); });
    refs.composerInput.addEventListener('blur', () => { stopTyping(); });

    refs.attachBtn = iconButton('paperclip', t('sendFile'), () => pickFiles());
    refs.emojiBtn = iconButton('smile', t('emoji'), toggleEmoji);
    refs.sendBtn = iconButton('send', t('sendMessage'), sendCurrentMessage);
    refs.sendBtn.classList.add('composer-send');

    refs.emojiPopover = el('div', { class: 'emoji-popover', hidden: true });
    for (const emoji of EMOJIS) {
      refs.emojiPopover.appendChild(el('button', {
        type: 'button',
        text: emoji,
        attrs: { 'aria-label': emoji },
        on: {
          click: () => {
            const input = refs.composerInput;
            const start = input.selectionStart ?? input.value.length;
            const end = input.selectionEnd ?? input.value.length;
            input.value = input.value.slice(0, start) + emoji + input.value.slice(end);
            input.focus();
            input.setSelectionRange(start + emoji.length, start + emoji.length);
            highlightEmojiPopover(false);
            autoResizeComposer();
            updateComposerState();
          },
        },
      }));
    }
    refs.emojiPopover.hidden = true;

    refs.counter = el('span', { class: 'tabular' });
    refs.typingLine = el('span', { class: 'typing-line', attrs: { 'aria-live': 'polite' } });
    const composerMeta = el('div', { class: 'composer-meta' }, [refs.typingLine, refs.counter]);

    const composerRow = el('div', { class: 'composer-row' }, [
      refs.attachBtn,
      refs.composerInput,
      refs.emojiBtn,
      refs.sendBtn,
    ]);
    const composerInner = el('div', { class: 'composer-inner' }, [
      refs.replyBarHost,
      refs.incomingProgressHost,
      refs.emojiPopover,
      composerRow,
      composerMeta,
    ]);
    const composerWrap = el('div', { class: 'composer-wrap' }, [composerInner]);

    const chatPane = el('main', { class: 'chat-pane', id: 'main-content' }, [
      header, refs.banner, refs.searchBar, refs.messagesScroll, refs.scrollFab, composerWrap,
    ]);

    refs.railRoomName = el('h2', { class: 'rail-room-name', text: roomDisplayName() });
    refs.railBadge = el('span');
    refs.railDot = el('span', { class: 'status-dot connected' });
    refs.railStatus = el('span', { text: t('connected') });
    refs.railTopLabel = el('span', { class: 'section-title', text: t('room') });
    refs.railClose = iconButton('close', t('close'), closeSidebar, 'mobile-only');
    const railTopline = el('div', { class: 'rail-topline' }, [refs.railTopLabel, refs.railClose]);

    refs.membersLabel = el('span', { text: t('membersOnline') });
    refs.peerCount = el('span', { class: 'tabular', text: '0' });
    refs.peerList = el('ul', { class: 'peer-list' });

    const railHead = el('div', { class: 'rail-head' }, [
      railTopline,
      refs.railRoomName,
      el('div', { class: 'rail-meta' }, [refs.railBadge, refs.railDot, refs.railStatus]),
    ]);

    const railScroll = el('div', { class: 'rail-scroll' }, [
      el('div', {}, [
        el('div', { class: 'rail-section-title' }, [refs.membersLabel, refs.peerCount]),
        refs.peerList,
      ]),
    ]);

    refs.backLabel = el('span', { text: t('backToLobby') });
    const backLink = el('a', { class: 'rail-action', href: '/' }, [icon('chevron-left'), refs.backLabel]);
    refs.shareLabel = el('span', { text: t('shareRoom') });
    refs.shareBtn = el('button', { class: 'rail-action', type: 'button', on: { click: openShareDialog } }, [icon('share'), refs.shareLabel]);
    refs.deleteRoomLabel = el('span', { text: t('deleteRoom') });
    refs.deleteRoomBtn = el('button', { class: 'rail-action danger', type: 'button', on: { click: openDeleteRoomDialog } }, [icon('trash'), refs.deleteRoomLabel]);
    refs.clearAllLabel = el('span', { text: t('clearMsgs') });
    refs.clearAllBtn = el('button', { class: 'rail-action danger', type: 'button', hidden: true, on: { click: clearPublicMessages } }, [icon('trash'), refs.clearAllLabel]);
    refs.clearLocalLabel = el('span', { text: t('clearLocal') });
    refs.clearLocalBtn = el('button', { class: 'rail-action', type: 'button', on: { click: clearLocalMessages } }, [icon('undo'), refs.clearLocalLabel]);
    refs.exportLabel = el('span', { text: t('exportChat') });
    refs.exportBtn = el('button', { class: 'rail-action', type: 'button', on: { click: exportChat } }, [icon('download'), refs.exportLabel]);
    refs.settingsLabel = el('span', { text: t('settings') });
    refs.settingsBtn = el('button', { class: 'rail-action', type: 'button', on: { click: openSettingsDialog } }, [icon('settings'), refs.settingsLabel]);
    const railActions = el('div', { class: 'rail-actions' }, [
      backLink, refs.shareBtn, refs.deleteRoomBtn, refs.clearAllBtn, refs.clearLocalBtn, refs.exportBtn, refs.settingsBtn,
    ]);

    refs.rail = el('aside', { class: 'room-rail', attrs: { 'aria-label': t('members') } }, [railHead, railScroll, railActions]);
    refs.backdrop = el('div', { class: 'rail-backdrop', on: { click: closeSidebar } });

    const layout = el('div', { class: 'room-view' }, [refs.rail, refs.backdrop, chatPane]);
    refs.layout = layout;
    refs.chatPane = chatPane;
    refs.railActions = railActions;

    layout.addEventListener('click', event => {
      if (!refs.emojiPopover.hidden && !refs.emojiPopover.contains(event.target) && event.target !== refs.emojiBtn) {
        highlightEmojiPopover(false);
      }
    }, { signal: events.signal });

    state.dom = refs;
    state.layoutRoot = layout;
    attachDropOverlay();
    return layout;
  }

  function attachDropOverlay() {
    if (state.dropOverlay) return;
    state.dropOverlay = el('div', { class: 'drop-overlay', hidden: true }, [
      el('div', { class: 'drop-overlay-card' }, [icon('upload'), el('span', { text: t('dropToSend') })]),
    ]);
    document.body.appendChild(state.dropOverlay);
  }

  function removeDropOverlay() {
    if (state.dropOverlay?.parentNode) state.dropOverlay.parentNode.removeChild(state.dropOverlay);
    state.dropOverlay = null;
  }

  /* ── Dynamic rendering ─────────────────────── */

  function updateBadges() {
    if (!state.dom?.layout) return;
    const refs = state.dom;
    const name = roomDisplayName();
    refs.chatTitle.textContent = name;
    refs.railRoomName.textContent = name;
    let badgeText = '';
    if (state.meta) {
      if (state.meta.roomId === INTERNAL_ROOM_ID) badgeText = '';
      else if (state.meta.isPublic) badgeText = t('publicRoom');
      else badgeText = t('encryptedRoom');
    }
    for (const badge of [refs.chatBadge, refs.railBadge]) {
      clear(badge);
      badge.className = `badge ${badgeText === t('encryptedRoom') ? 'badge-accent' : ''}`.trim();
      if (badgeText) {
        badge.appendChild(icon(encryptedRoom() ? 'lock' : 'globe', 'icon-sm'));
        badge.appendChild(el('span', { text: badgeText }));
      } else {
        badge.hidden = true;
      }
      badge.hidden = !badgeText;
    }
  }

  function encryptedRoom() {
    return !!state.meta && !state.meta.isPublic && state.meta.cryptoVersion > 0;
  }

  function renderHeaderStatus() {
    if (!state.dom?.layout) return;
    const refs = state.dom;
    const status = state.connection;
    for (const dot of [refs.headerDot, refs.railDot]) {
      dot.className = `status-dot ${status}`;
    }
    const text = t(status);
    refs.headerStatus.textContent = text;
    refs.railStatus.textContent = text;
    updateDocumentTitle();
  }

  function renderBanner() {
    if (!state.dom?.layout) return;
    const refs = state.dom;
    const show = state.ready && (state.connection === 'reconnecting' || state.connection === 'disconnected');
    refs.banner.hidden = !show;
    if (show) {
      refs.bannerText.textContent = state.connection === 'reconnecting' ? t('reconnecting') : t('disconnected');
      refs.bannerRetry.textContent = '';
      refs.bannerRetry.append(icon('refresh'), el('span', { text: t('reconnectNow') }));
    }
  }

  function renderSidebar() {
    if (!state.dom?.layout) return;
    const refs = state.dom;
    refs.peerCount.textContent = String(state.users.size);
    clear(refs.peerList);
    const users = [...state.users.values()].sort((a, b) => {
      if (a.id === state.me?.id) return -1;
      if (b.id === state.me?.id) return 1;
      return displayName(a).localeCompare(displayName(b));
    });
    for (const user of users) {
      const isMe = user.id === state.me?.id;
      const name = displayName(user);
      const stats = !isMe ? state.peerManager?.getPeerStats(user.id) : null;
      let dotClass = 'connected';
      let statusText = t('online');
      if (isMe) {
        if (state.connection === 'connected') {
          dotClass = 'connected';
          statusText = t('online');
        } else if (state.connection === 'reconnecting' || state.connection === 'connecting') {
          dotClass = 'connecting';
          statusText = t(state.connection);
        } else {
          dotClass = 'disconnected';
          statusText = t('disconnected');
        }
      }
      if (!isMe) {
        const pstate = stats?.state || 'idle';
        if (stats?.connected) {
          dotClass = 'connected';
          statusText = stats.latency != null ? `${stats.latency} ms` : t('connected');
        } else if (pstate === 'connecting' || pstate === 'reconnecting' || pstate === 'idle') {
          dotClass = 'connecting';
          statusText = t(pstate === 'reconnecting' ? 'reconnecting' : 'connecting');
        } else {
          dotClass = 'disconnected';
          statusText = t('offline');
        }
      }
      const row = el('li', { class: 'peer-row' }, [
        makeAvatar(name, user.id, true),
        el('div', { class: 'peer-info' }, [
          el('div', { class: 'peer-name', text: isMe ? `${name} (${t('me')})` : name }),
          user.device ? el('div', { class: 'peer-device', text: user.device }) : null,
        ]),
        el('span', { class: 'peer-state tabular' }, [
          el('span', { class: `status-dot ${dotClass}` }),
          el('span', { text: statusText }),
        ]),
      ]);
      refs.peerList.appendChild(row);
    }
  }

  function renderHeaderButtons() {
    if (!state.dom?.layout) return;
    const refs = state.dom;
    const setBtn = (btn, iconName, label) => {
      clear(btn);
      btn.appendChild(icon(iconName));
      btn.setAttribute('aria-label', label);
      btn.setAttribute('title', label);
    };
    setBtn(refs.menuBtn, 'menu', t('roomMenu'));
    setBtn(refs.searchBtn, 'search', t('searchBtn'));
    setBtn(refs.soundBtn, state.soundOn ? 'volume' : 'volume-off', t('sound'));
    refs.soundBtn.setAttribute('aria-pressed', String(state.soundOn));
    refs.soundBtn.classList.toggle('active', !state.soundOn);
    refs.bannerRetry.textContent = '';
    refs.bannerRetry.append(icon('refresh'), el('span', { text: t('reconnectNow') }));
    refs.railTopLabel.textContent = t('room');
    refs.membersLabel.textContent = t('membersOnline');
    refs.backLabel.textContent = t('backToLobby');
    refs.shareLabel.textContent = t('shareRoom');
    refs.deleteRoomLabel.textContent = t('deleteRoom');
    refs.clearAllLabel.textContent = t('clearMsgs');
    refs.clearLocalLabel.textContent = t('clearLocal');
    refs.exportLabel.textContent = t('exportChat');
    refs.settingsLabel.textContent = t('settings');
    refs.backdrop.setAttribute('aria-label', t('close'));
    refs.searchInput.setAttribute('aria-label', t('searchMessagesLabel'));
    refs.searchInput.setAttribute('placeholder', t('searchPlaceholder'));
    refs.searchCount.setAttribute('aria-live', 'polite');
    refs.searchPrev.setAttribute('aria-label', t('searchPrev'));
    refs.searchPrev.setAttribute('title', t('searchPrev'));
    refs.searchNext.setAttribute('aria-label', t('searchNext'));
    refs.searchNext.setAttribute('title', t('searchNext'));
    refs.searchClose.setAttribute('aria-label', t('closeSearch'));
    refs.searchClose.setAttribute('title', t('closeSearch'));
    refs.attachBtn.setAttribute('aria-label', t('sendFile'));
    refs.attachBtn.setAttribute('title', t('sendFile'));
    refs.emojiBtn.setAttribute('aria-label', t('emoji'));
    refs.emojiBtn.setAttribute('title', t('emoji'));
    refs.sendBtn.setAttribute('aria-label', t('sendMessage'));
    refs.sendBtn.setAttribute('title', t('send'));
    refs.composerInput.setAttribute('aria-label', t('messageInputLabel'));
    refs.composerInput.setAttribute('placeholder', t(window.matchMedia('(max-width: 768px)').matches ? 'messagePlaceholderShort' : 'messagePlaceholder'));
    refs.messagesScroll.setAttribute('aria-label', t('rooms'));
    refs.scrollFab.setAttribute('aria-label', t('scrollBottom'));
    refs.scrollFab.setAttribute('title', t('scrollBottom'));
    refs.rail.setAttribute('aria-label', t('members'));
    const isInternal = state.meta?.roomId === INTERNAL_ROOM_ID;
    refs.shareBtn.hidden = isInternal;
    refs.deleteRoomBtn.hidden = isInternal;
    refs.clearAllBtn.hidden = !isInternal;
    refs.railClose.setAttribute('aria-label', t('close'));
    refs.railClose.setAttribute('title', t('close'));
    if (state.dropOverlay) {
      const span = state.dropOverlay.querySelector('span');
      if (span) span.textContent = t('dropToSend');
    }
    if (refs.bannerText) refs.bannerText.textContent = state.connection === 'reconnecting' ? t('reconnecting') : t('disconnected');
  }

  function renderReplyBar() {
    if (!state.dom?.layout) return;
    const host = state.dom.replyBarHost;
    clear(host);
    const reply = state.draftReply;
    if (!reply) return;
    const bar = el('div', { class: 'reply-bar' }, [
      el('div', { class: 'reply-bar-body' }, [
        el('span', { class: 'reply-bar-name', text: `${t('replyingTo')} ${reply.author}` }),
        el('span', { class: 'reply-bar-text', text: reply.preview }),
      ]),
      iconButton('close', t('cancelReply'), () => {
        state.draftReply = null;
        renderReplyBar();
      }),
    ]);
    host.appendChild(bar);
  }

  function renderIncomingProgress() {
    if (!state.dom?.layout) return;
    const host = state.dom.incomingProgressHost;
    clear(host);
    const p = state.incomingProgress;
    if (!p) return;
    const progress = el('progress', { max: p.total || 1, value: p.received || 0 });
    host.appendChild(el('div', { class: 'file-progress' }, [
      el('div', { class: 'file-progress-head' }, [
        el('span', { text: `${t('file')} · ${p.name} · ${formatSize(p.received)} / ${formatSize(p.total)}` }),
        el('button', {
          class: 'btn btn-plain',
          type: 'button',
          text: t('cancelTransfer'),
          on: { click: () => state.peerManager?.cancelFile(p.peerId) },
        }),
      ]),
      progress,
    ]));
  }

  function updateSearchCount() {
    if (!state.dom?.layout) return;
    const query = state.search.query.trim();
    if (!query) {
      state.dom.searchCount.textContent = '';
      return;
    }
    if (state.search.total === 0) {
      state.dom.searchCount.textContent = t('searchNoResults');
    } else {
      state.dom.searchCount.textContent = t('searchResults', { i: state.search.index + 1, n: state.search.total });
    }
  }

  function updateFab() {
    if (!state.dom?.layout) return;
    const { scrollFab, unreadBadge } = state.dom;
    scrollFab.hidden = !state.scrolled;
    if (state.unread > 0) {
      unreadBadge.hidden = false;
      unreadBadge.textContent = state.unread > 99 ? '99+' : String(state.unread);
    } else {
      unreadBadge.hidden = true;
    }
    updateDocumentTitle();
  }

  function handleScroll() {
    if (!state.dom?.layout) return;
    const elScroll = state.dom.messagesScroll;
    const distance = elScroll.scrollHeight - elScroll.scrollTop - elScroll.clientHeight;
    state.scrolled = distance > 120;
    if (!state.scrolled) {
      state.unread = 0;
    }
    updateFab();
  }

  function scrollToBottom() {
    if (!state.dom?.layout) return;
    const elScroll = state.dom.messagesScroll;
    elScroll.scrollTop = elScroll.scrollHeight;
    state.scrolled = false;
    state.unread = 0;
    updateFab();
  }

  function buildReplyNode(msg) {
    if (!msg.replyTo) return null;
    const target = state.messages.get(Number(msg.replyTo));
    if (!target) {
      return el('div', { class: 'reply-quote' }, [
        el('span', { class: 'reply-quote-name', text: t('reply') }),
        el('span', { class: 'reply-quote-text', text: t('replyUnavailable') }),
      ]);
    }
    const name = authorName(target);
    return el('button', {
      class: 'reply-quote',
      type: 'button',
      on: {
        click: () => {
          const row = [...state.dom.messageColumn.querySelectorAll('.msg-row')].find(node => node.dataset.key === String(target.key));
          if (!row) return;
          row.scrollIntoView({ block: 'center' });
          row.classList.add('current');
          setTimeout(() => row.classList.remove('current'), 1500);
        },
      },
    }, [
      el('span', { class: 'reply-quote-name', text: name }),
      el('span', { class: 'reply-quote-text', text: msgPreview(target) }),
    ]);
  }

  function renderFileBody(msg) {
    const f = msg.file;
    const wrap = el('div');
    const isImage = !!(f.blobUrl && typeof f.mime === 'string' && f.mime.startsWith('image/'));
    if (isImage) {
      wrap.appendChild(el('a', {
        class: 'file-image-link',
        href: f.blobUrl,
        target: '_blank',
        rel: 'noopener noreferrer',
        attrs: { 'aria-label': `${t('filePreview')} ${f.name}` },
      }, [el('img', { class: 'file-image', src: f.blobUrl, alt: f.name, loading: 'lazy' })]));
    }
    const fileIconBox = el('div', { class: 'file-icon' }, [icon(isImage ? 'image' : 'file')]);
    const info = el('div', { class: 'file-info' }, [
      el('div', { class: 'file-name', text: f.name, attrs: { title: f.name } }),
      el('div', { class: 'file-size', text: formatSize(f.size) }),
    ]);
    if (f.blobUrl) {
      wrap.appendChild(el('div', { class: 'file-actions' }, [
        el('a', { class: 'file-card', href: f.blobUrl, download: f.name }, [fileIconBox, info]),
        el('a', {
          class: 'btn btn-ghost',
          href: f.blobUrl,
          download: f.name,
          attrs: { 'aria-label': `${t('fileDownload')} ${f.name}` },
        }, [icon('download'), el('span', { text: t('download') })]),
      ]));
    } else {
      wrap.appendChild(el('div', { class: 'file-card' }, [fileIconBox, info]));
    }
    return wrap;
  }

  function buildEditBox(msg) {
    const textarea = el('textarea', {
      value: msg.text || '',
      attrs: { 'aria-label': t('edit'), maxlength: MAX_TEXT },
    });
    textarea.value = msg.text || '';
    const saveBtn = el('button', {
      class: 'btn btn-primary',
      type: 'button',
      text: t('saveEdit'),
      on: { click: () => saveEdit(msg, textarea, saveBtn, cancelBtn) },
    });
    const cancelBtn = el('button', {
      class: 'btn btn-ghost',
      type: 'button',
      text: t('cancelEdit'),
      on: {
        click: () => {
          state.editingId = null;
          state.editingPending = false;
          renderMessages({ preserveScroll: true });
        },
      },
    });
    return el('div', { class: 'msg-edit-box' }, [
      textarea,
      el('div', { class: 'msg-edit-actions' }, [cancelBtn, saveBtn]),
    ]);
  }

  function buildMessageRow(msg, searchQuery, currentKey) {
    const name = authorName(msg);
    const row = el('div', {
      class: [
        'msg-row',
        msg.mine ? 'mine' : '',
        msg.status === 'failed' ? 'failed' : '',
        currentKey === msg.key ? 'current' : '',
      ].filter(Boolean).join(' '),
      dataset: { key: String(msg.key), ...(msg.msgId ? { msgid: String(msg.msgId) } : {}) },
    });
    if (!msg.mine) {
      row.appendChild(el('div', {
        class: `msg-avatar ${avatarTone(msg.uid)}`,
        attrs: { 'aria-hidden': 'true' },
        text: ([...name][0] || '?').toUpperCase(),
      }));
    }
    const column = el('div', { class: 'msg-column' });
    const head = el('div', { class: 'msg-head' }, [
      !msg.mine ? el('span', { class: 'msg-author', text: name }) : null,
      el('span', { class: 'msg-time tabular', text: formatTime(msg.ts, lang()) }),
      msg.editedAt ? el('span', { class: 'badge badge-edited', text: t('edited') }) : null,
    ]);
    column.appendChild(head);

    const bubble = el('div', { class: 'msg-bubble' });
    const replyNode = buildReplyNode(msg);
    if (replyNode) bubble.appendChild(replyNode);

    if (msg.file) {
      bubble.appendChild(renderFileBody(msg));
    } else if (state.editingId === msg.msgId && msg.mine && msg.status === 'sent') {
      bubble.appendChild(buildEditBox(msg));
    } else if (msg.text === null) {
      bubble.appendChild(el('span', { class: 'msg-deleted', text: t('encryptionFailed') }));
    } else {
      const textDiv = el('div', { class: 'bubble-text' });
      const fragment = renderMarkdown(msg.text);
      if (searchQuery) highlightFragment(fragment, searchQuery);
      textDiv.appendChild(fragment);
      bubble.appendChild(textDiv);
    }
    column.appendChild(bubble);

    const meta = el('div', { class: 'msg-meta' });
    if (msg.status === 'pending') {
      meta.appendChild(el('span', { class: 'msg-status', text: t('sending') }));
    } else if (msg.status === 'failed') {
      meta.appendChild(el('span', { class: 'msg-status', text: t('sendFailed') }));
      if (msg.text !== null) {
        meta.appendChild(el('button', {
          class: 'btn btn-plain',
          type: 'button',
          text: t('retrySend'),
          on: { click: () => retryMessage(msg) },
        }));
      }
      meta.appendChild(el('button', {
        class: 'btn btn-plain',
        type: 'button',
        text: t('removeLocal'),
        on: {
          click: () => {
            state.messages.delete(msg.key);
            renderMessages({ preserveScroll: true });
          },
        },
      }));
    } else if (!msg.file && msg.status === 'sent') {
      const more = iconButton('more-horizontal', t('messageActions'), event => openMessageMenu(event.currentTarget, msg), 'msg-more');
      meta.appendChild(more);
    }
    column.appendChild(meta);
    row.appendChild(column);
    return row;
  }

  function renderMessages({ scrollToBottom = false, preserveScroll = true } = {}) {
    if (!state.dom?.layout) return;
    closeMessageMenu();
    const refs = state.dom;
    const scrollEl = refs.messagesScroll;
    const previousScrollTop = scrollEl.scrollTop;
    const wasAtBottom = !state.scrolled;
    clear(refs.messageColumn);

    const query = state.search.open ? state.search.query.trim().toLowerCase() : '';
    const all = sortedMessages();
    let display = all;
    let currentKey = null;
    if (query) {
      display = all.filter(msg => {
        const hay = msg.file
          ? `${msg.file.name} ${authorName(msg)}`
          : `${msg.text || ''} ${authorName(msg)}`;
        return hay.toLowerCase().includes(query);
      });
      state.search.total = display.length;
      if (state.search.total === 0) state.search.index = 0;
      else if (state.search.index >= state.search.total) state.search.index = 0;
      currentKey = display[state.search.index]?.key ?? null;
      state.search.currentKey = currentKey;
    } else {
      state.search.total = 0;
      state.search.currentKey = null;
    }

    if (display.length === 0) {
      const isEmptySearch = !!query;
      refs.messageColumn.appendChild(el('div', { class: 'messages-empty empty-state' }, [
        el('div', { class: 'empty-icon' }, [icon(isEmptySearch ? 'search' : 'send')]),
        el('div', { class: 'empty-title', text: isEmptySearch ? t('searchNoResults') : t('emptyMessagesTitle') }),
        el('div', { class: 'empty-hint', text: isEmptySearch ? t('searchPlaceholder') : t('emptyMessagesHint') }),
      ]));
    } else {
      let lastDay = null;
      const queryForHighlight = query;
      for (const msg of display) {
        const key = dayKey(msg.ts);
        if (key !== lastDay) {
          lastDay = key;
          const today = dayKey(Date.now());
          const yesterday = dayKey(Date.now() - 86400000);
          const label = key === today ? t('today') : key === yesterday ? t('yesterday') : new Date(msg.ts).toLocaleDateString(lang() === 'zh-CN' ? 'zh-CN' : 'en');
          refs.messageColumn.appendChild(el('div', { class: 'date-sep', text: label }));
        }
        refs.messageColumn.appendChild(buildMessageRow(msg, queryForHighlight, currentKey));
      }
    }

    if (state.search.open && query && currentKey !== null) {
      const currentEl = [...refs.messageColumn.querySelectorAll('.msg-row')].find(node => node.dataset.key === String(currentKey));
      if (currentEl) {
        currentEl.scrollIntoView({ block: 'center' });
        state.scrolled = !isNearBottom();
        updateFab();
      }
    } else if (scrollToBottom || wasAtBottom) {
      scrollEl.scrollTop = scrollEl.scrollHeight;
      state.scrolled = false;
      state.unread = 0;
      updateFab();
    } else if (preserveScroll) {
      scrollEl.scrollTop = previousScrollTop;
    }
    updateSearchCount();
  }

  function isNearBottom() {
    const elScroll = state.dom?.messagesScroll;
    if (!elScroll) return true;
    return elScroll.scrollHeight - elScroll.scrollTop - elScroll.clientHeight < 120;
  }

  function renderTyping() {
    if (!state.dom?.layout) return;
    const now = Date.now();
    for (const [id, info] of state.typing) {
      if (info.expiresAt <= now) state.typing.delete(id);
      else if (state.users.has(id)) {
        const u = state.users.get(id);
        if (u?.nickname) info.name = displayName(u);
      }
    }
    const names = [...state.typing.values()].map(info => info.name);
    let text = '';
    if (names.length === 1) text = t('typingOne', { name: names[0] });
    else if (names.length === 2) text = t('typingTwo', { a: names[0], b: names[1] });
    else if (names.length > 2) text = t('typingMany', { a: names[0], n: names.length });
    if (text === state.lastTypingRender) return;
    state.lastTypingRender = text;
    const line = state.dom.typingLine;
    clear(line);
    if (text) {
      line.appendChild(el('span', { text }));
      line.appendChild(el('span', { class: 'typing-dots' }, [el('span'), el('span'), el('span')]));
    }
  }

  function autoResizeComposer() {
    if (!state.dom?.layout) return;
    const input = state.dom.composerInput;
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 160)}px`;
  }

  function updateComposerState() {
    if (!state.dom?.layout) return;
    const refs = state.dom;
    const raw = refs.composerInput.value;
    const trimmed = raw.trim();
    const length = [...trimmed].length;
    const tooLong = length > MAX_TEXT;
    refs.sendBtn.disabled = !state.ready || state.sending || !trimmed || tooLong;
    refs.attachBtn.disabled = !state.ready || !WEBRTC_OK;
    refs.attachBtn.setAttribute('title', !WEBRTC_OK ? t('noWebRTCFile') : t('sendFile'));
    if (length > 3600) {
      refs.counter.textContent = tooLong ? t('messageTooLong') : `${length}/${MAX_TEXT}`;
      refs.counter.classList.toggle('field-error', tooLong);
    } else {
      refs.counter.textContent = '';
      refs.counter.classList.remove('field-error');
    }
    if (refs.composerInput.disabled !== !state.ready) refs.composerInput.disabled = !state.ready;
  }

  function renderEverything() {
    if (!state.dom?.layout) return;
    updateBadges();
    renderHeaderStatus();
    renderHeaderButtons();
    renderBanner();
    renderSidebar();
    renderReplyBar();
    renderIncomingProgress();
    renderMessages({ preserveScroll: true });
    renderTyping();
    updateComposerState();
  }

  /* ── Auth dialog ───────────────────────────── */

  function showAuthDialog(challenge) {
    if (state.authCtx) return;
    state.authRoomName = challenge?.roomName || state.routeRoomId || '';
    const input = el('input', {
      id: 'room-auth-password',
      type: 'password',
      placeholder: t('roomPasswordPlaceholder2'),
      autocomplete: 'off',
      attrs: { 'aria-label': t('roomPasswordTitle') },
    });
    state.authInput = input;
    let dctx = null;
    state.authCtx = {
      setError: message => dctx?.setError(message),
      setPending: value => dctx?.setPending(value),
      close: value => {
        if (dctx) dctx.close(value);
        else state.authCtx = null;
      },
    };
    const content = [
      el('p', { class: 'form-note', text: t('roomPasswordRule') }),
      el('div', { class: 'field' }, [
        el('label', { for: 'room-auth-password', text: t('roomPasswordTitle') }),
        input,
      ]),
    ];
    openDialog({
      title: t('roomPasswordTitle'),
      description: challenge?.roomName || state.routeRoomId || t('publicChannel'),
      content,
      initialFocus: input,
      onCancel: () => {
        if (!state.ready) ctx.navigate('/');
      },
      actions: [
        {
          label: t('cancel'),
          cancel: true,
          variant: 'ghost',
          onClick: () => {},
        },
        {
          label: t('enterRoom'),
          variant: 'primary',
          onClick: async actionCtx => {
            dctx = actionCtx;
            const password = input.value;
            if (!password) {
              actionCtx.setError(t('roomPasswordPlaceholder2'));
              return DIALOG_KEEP_OPEN;
            }
            try {
              await state.client.authenticate(password);
            } catch (err) {
              actionCtx.setError(err?.code === 'CRYPTO_UNAVAILABLE'
                ? t('secureContextRequired')
                : (err?.message || t('encryptionUnavailable')));
              return DIALOG_KEEP_OPEN;
            }
            dctx = actionCtx;
            return DIALOG_KEEP_PENDING;
          },
        },
      ],
    }).then(() => {
      // Dialog was closed/destroyed; drop references if it is still the active one.
      if (state.authCtx && state.authCtx.close && dctx) {
        // no-op: onReady/onAuthError/destroy manage state.authCtx
      }
    }).catch(() => {});
  }

  function closeAuthDialog(value = null) {
    const ctxRef = state.authCtx;
    state.authCtx = null;
    state.authInput = null;
    if (ctxRef) ctxRef.close(value);
  }

  /* ── Socket events ─────────────────────────── */

  function onStatus(status) {
    if (!state.alive) return;
    state.connection = status;
    if (state.dom?.layout) {
      renderHeaderStatus();
      renderBanner();
    } else if (!state.terminal) {
      updateStateScreenForStatus();
    }
  }

  function onChallenge(challenge) {
    if (!state.alive) return;
    state.connection = 'auth';
    state.authRoomName = challenge?.roomName || state.routeRoomId || '';
    if (state.authCtx) {
      state.authCtx.setPending(false);
      if (state.authInput) {
        try { state.authInput.focus(); } catch (_) {}
      }
    } else {
      showAuthDialog(challenge);
    }
    updateStateScreenForStatus();
  }

  function onAuthError(err) {
    if (!state.alive) return;
    if (!state.authCtx) {
      showAuthDialog({ roomName: state.meta?.roomName || state.routeRoomId || '', roomId: state.routeRoomId });
    }
    const message = err?.code === 'CRYPTO_UNAVAILABLE'
      ? t('secureContextRequired')
      : `${t('wrongPassword')}${err?.attemptsLeft !== undefined ? ` · ${t('passwordAttempts', { n: err.attemptsLeft })}` : ''}`;
    state.authCtx?.setPending(false);
    state.authCtx?.setError(message);
    if (state.authInput) {
      state.authInput.value = '';
      state.authInput.focus();
    }
  }

  function onTerminalError(err) {
    if (!state.alive) return;
    state.terminal = err || { code: 'error' };
    state.ready = false;
    closeAuthDialog(null);
    cleanupConnectionState();
    showTerminalScreen(state.terminal);
  }

  function onReady(meta) {
    if (!state.alive) return;
    const firstLayout = !state.layoutRoot;
    const previousId = state.peerId;
    const previousMeta = state.meta;
    state.ready = true;
    state.terminal = null;
    state.connection = 'connected';
    state.meta = meta;
    const existing = state.users.get(meta.id);
    state.me = {
      id: meta.id,
      nickname: existing?.nickname || getNickname() || '',
      device: existing?.device || deviceLabel(),
    };
    state.users.set(meta.id, { ...state.me });
    closeAuthDialog({ authenticated: true });
    if (state.authCtx) state.authCtx = null;
    state.authInput = null;

    if (state.peerManager && (state.peerId !== meta.id || firstLayout)) {
      try { state.peerManager.destroy(); } catch (_) {}
      state.peerManager = null;
    }
    if (!state.peerManager || state.peerId !== meta.id) {
      state.peerId = meta.id;
      state.peerManager = createPeerManager(meta);
    } else {
      state.peerManager.iceServers = Array.isArray(meta.iceServers) ? meta.iceServers : [];
    }
    if (previousId && previousId !== meta.id) {
      // New anonymous identity after reconnect; old messages will be replaced by history.
      state.users.clear();
      state.users.set(state.me.id, { ...state.me });
      state.typing.clear();
    }
    if (firstLayout) {
      const layout = buildLayout();
      clear(container);
      container.appendChild(layout);
    }
    if (previousMeta && previousMeta.id !== meta.id) {
      state.editingId = null;
      state.editingPending = false;
      state.draftReply = null;
    }
    if (state.dom?.layout) {
      renderEverything();
    }
  }

  function onUsers(users) {
    if (!state.alive) return;
    const next = new Map();
    for (const u of Array.isArray(users) ? users : []) {
      if (!u || typeof u.id !== 'string') continue;
      next.set(u.id, { id: u.id, nickname: u.nickname || '', device: u.device || '' });
    }
    if (state.me?.id && !next.has(state.me.id)) next.set(state.me.id, { ...state.me });
    const oldIds = new Set(state.users.keys());
    state.users = next;
    if (state.me?.id && next.has(state.me.id)) {
      const self = next.get(state.me.id);
      state.me = { ...state.me, nickname: self.nickname || state.me.nickname, device: self.device || state.me.device };
    }
    for (const id of oldIds) {
      if (!next.has(id)) {
        state.typing.delete(id);
        if (state.draftReply && state.draftReply.authorUid === id) state.draftReply = null;
      }
    }
    if (state.peerManager) {
      state.peerManager.setUsers([...next.values()]);
    }
    if (state.dom?.layout) {
      renderSidebar();
      renderTyping();
    }
  }

  function onUserUpdate({ type, id, value }) {
    if (!state.alive || !id) return;
    const user = state.users.get(id);
    if (!user) return;
    if (type === 'nickname') user.nickname = value || '';
    else if (type === 'device') user.device = value || '';
    if (id === state.me?.id) {
      state.me = { ...state.me, ...(type === 'nickname' ? { nickname: user.nickname } : { device: user.device }) };
    }
    renderSidebar();
    renderTyping();
  }

  function addIncomingMessage(raw) {
    if (!raw || raw.msgId === undefined || raw.msgId === null) return;
    const msgId = Number(raw.msgId);
    const msg = {
      key: msgId,
      msgId,
      uid: raw.uid,
      nickname: raw.nickname || state.users.get(raw.uid)?.nickname || '',
      text: raw.text === undefined ? null : raw.text,
      ts: Number(raw.ts) || Date.now(),
      replyTo: raw.replyTo ?? null,
      editedAt: raw.editedAt ?? null,
      status: 'sent',
      mine: raw.uid === state.me?.id,
      file: null,
    };
    state.messages.set(msgId, msg);
    return msg;
  }

  function onHistory(messages) {
    if (!state.alive) return;
    revokeMessageBlobUrls();
    const pendingFailed = [...state.messages.values()].filter(m => !m.msgId && !m.file && m.status !== 'sent');
    state.messages.clear();
    for (const m of Array.isArray(messages) ? messages : []) addIncomingMessage(m);
    for (const m of pendingFailed) {
      m.status = 'failed';
      state.messages.set(m.key, m);
    }
    state.editingId = null;
    state.editingPending = false;
    if (state.dom?.layout) {
      renderMessages({ scrollToBottom: true });
      renderTyping();
      updateComposerState();
    }
  }

  function onMessage(raw) {
    if (!state.alive || !raw || raw.msgId === undefined) return;
    const msg = addIncomingMessage(raw);
    if (!msg) return;
    if (!msg.mine) {
      beep();
      if (document.hidden || state.scrolled) state.unread++;
      notifyIncoming(msg);
    }
    renderMessages({ scrollToBottom: !state.scrolled });
    updateFab();
  }

  function onAck(ack) {
    if (!state.alive || !ack) return;
    const pending = state.messages.get(ack.clientId);
    if (!pending) return;
    state.messages.delete(ack.clientId);
    pending.msgId = Number(ack.msgId);
    pending.key = pending.msgId;
    pending.ts = Number(ack.ts) || pending.ts;
    pending.status = 'sent';
    state.messages.set(pending.key, pending);
    renderMessages({ preserveScroll: true });
    updateComposerState();
  }

  function onEdit(data) {
    if (!state.alive || !data) return;
    const msgId = Number(data.msgId);
    const msg = state.messages.get(msgId);
    if (msg) {
      msg.text = data.text === undefined ? null : data.text;
      msg.editedAt = Number(data.editedAt) || Date.now();
      if (data.uid) msg.uid = data.uid;
    }
    if (state.editingId === msgId) {
      state.editingId = null;
      state.editingPending = false;
    }
    renderMessages({ preserveScroll: true });
  }

  function onDelete(data) {
    if (!state.alive || !data) return;
    const msgId = Number(data.msgId);
    state.messages.delete(msgId);
    if (state.editingId === msgId) {
      state.editingId = null;
      state.editingPending = false;
    }
    if (state.draftReply?.msgId === msgId) state.draftReply = null;
    renderMessages({ preserveScroll: true });
    renderReplyBar();
  }

  function onRestore(data) {
    if (!state.alive || !data?.message) return;
    addIncomingMessage(data.message);
    renderMessages({ preserveScroll: true });
  }

  function onClear() {
    if (!state.alive) return;
    clearMessagesLocal();
    state.draftReply = null;
    renderReplyBar();
    if (state.dom?.layout) renderMessages({ preserveScroll: false });
  }

  function onTyping({ id, typing }) {
    if (!state.alive || !id || id === state.me?.id) return;
    if (typing) {
      state.typing.set(id, { name: displayName(state.users.get(id)), expiresAt: Date.now() + 4000 });
    } else {
      state.typing.delete(id);
    }
    renderTyping();
  }

  function onSignal(signal) {
    if (!state.alive || !state.peerManager) return;
    state.peerManager.handleSignal(signal);
  }

  function onError(err) {
    if (!state.alive || !err) return;
    const ref = err.ref || {};
    if (ref.clientId) {
      const pending = state.messages.get(ref.clientId);
      if (pending) {
        pending.status = 'failed';
        renderMessages({ preserveScroll: true });
      }
      toast(err.message || t('sendFailed'), { tone: 'danger' });
      return;
    }
    if (ref.type === 'edit') {
      state.editingPending = false;
      state.editingId = null;
      renderMessages({ preserveScroll: true });
      toast(err.message || t('sendFailed'), { tone: 'danger' });
      return;
    }
    if (ref.type === 'delete') {
      if (state.lastDeleted && state.lastDeleted.msgId === ref.msgId) {
        state.messages.set(state.lastDeleted.key, state.lastDeleted);
      }
      renderMessages({ preserveScroll: true });
      toast(err.message || t('sendFailed'), { tone: 'danger' });
      return;
    }
    if (ref.type === 'restore' || err.code === 'UNDO_EXPIRED') {
      toast(t('undoExpired'), { tone: 'danger' });
      return;
    }
    if (err.code === 'RATE_LIMITED') {
      toast(t('sendFailed'), { tone: 'danger' });
    }
  }

  /* ── Peer manager callbacks ────────────────── */

  function createPeerManager(meta) {
    const pm = new PeerManager({
      selfId: meta.id,
      iceServers: meta.iceServers || [],
      onSignal: ({ targetId, kind, payload }) => {
        if (!state.alive || state.peerManager !== pm) return;
        if (!state.client?.ready) return;
        if (kind === 'offer') state.client.send(R.CONNECTION, { targetId, offer: payload });
        else if (kind === 'answer') state.client.send(R.CONNECTED, { targetId, answer: payload });
        else if (kind === 'candidate') state.client.send(R.CANDIDATE, { targetId, candidate: payload });
      },
      onPeerState: () => {
        if (state.alive && state.peerManager === pm) renderSidebar();
      },
      onFileProgress: info => {
        if (!state.alive || state.peerManager !== pm) return;
        if (info.direction === 'receive') {
          state.incomingProgress = info;
          renderIncomingProgress();
        }
      },
      onFileReceived: info => {
        if (state.alive && state.peerManager === pm) addReceivedFile(info);
      },
      onFileError: info => {
        if (state.alive && state.peerManager === pm) handleFileError(info);
      },
    });
    return pm;
  }

  function addReceivedFile({ peerId, id, name, size, url }) {
    state.incomingProgress = null;
    renderIncomingProgress();
    const key = `file-${randomHex(8)}`;
    const user = state.users.get(peerId);
    const msg = {
      key,
      msgId: null,
      uid: peerId,
      nickname: user?.nickname || '',
      text: '',
      ts: Date.now(),
      replyTo: null,
      editedAt: null,
      status: 'sent',
      mine: peerId === state.me?.id,
      file: {
        id,
        name: sanitizeFileName(name),
        size,
        blobUrl: url,
        mime: safeBlobMime(name),
      },
    };
    state.messages.set(key, msg);
    beep();
    if (document.hidden || state.scrolled) state.unread++;
    notifyIncoming(msg, `[${t('file')}] ${msg.file.name}`);
    renderMessages({ scrollToBottom: !state.scrolled });
    updateFab();
  }

  function addSentFileMessage(file) {
    const key = `file-${randomHex(8)}`;
    const safeName = sanitizeFileName(file.name);
    const msg = {
      key,
      msgId: null,
      uid: state.me.id,
      nickname: getNickname(),
      text: '',
      ts: Date.now(),
      replyTo: null,
      editedAt: null,
      status: 'sent',
      mine: true,
      file: {
        id: randomHex(8),
        name: safeName,
        size: file.size,
        blobUrl: null,
        mime: safeBlobMime(safeName),
      },
    };
    state.messages.set(key, msg);
    renderMessages({ scrollToBottom: !state.scrolled });
  }

  function handleFileError(info) {
    state.incomingProgress = null;
    renderIncomingProgress();
    const code = info?.code || 'file_failed';
    let message;
    if (code === 'canceled') message = t('fileCanceled');
    else if (code === 'too_large') message = t('fileRejectedTooLarge');
    else if (code === 'busy') message = t('fileRejectedBusy');
    else if (code === 'invalid') message = t('fileRejectedInvalid');
    else message = info?.message || t('fileFailed');
    toast(message, { tone: code === 'canceled' ? 'info' : 'danger' });
  }

  /* ── Message actions ───────────────────────── */

  function encryptForRoom(text) {
    if (!isEncryptedRoom()) return Promise.resolve(text.normalize('NFC'));
    if (!state.client?.encKey) return Promise.reject(Object.assign(new Error('Missing room key'), { code: 'CRYPTO_UNAVAILABLE' }));
    return encryptText(state.client.encKey, state.client.keyInfo?.roomId || state.meta.roomId, state.meta.cryptoVersion, text.normalize('NFC'));
  }

  async function sendText(text, replyTo = null) {
    if (!state.ready || !state.meta) return false;
    let payload;
    try {
      payload = await encryptForRoom(text);
    } catch (err) {
      toast(err?.code === 'CRYPTO_UNAVAILABLE' ? t('encryptionUnavailable') : t('sendFailed'), { tone: 'danger' });
      return false;
    }
    const clientId = randomHex(16);
    const pending = {
      key: clientId,
      clientId,
      msgId: null,
      uid: state.me.id,
      nickname: getNickname(),
      text,
      ts: Date.now(),
      replyTo: Number.isInteger(replyTo) ? replyTo : null,
      editedAt: null,
      status: 'pending',
      mine: true,
      file: null,
    };
    state.messages.set(clientId, pending);
    const sent = state.client.send(R.CHAT_MSG, { text: payload, replyTo: pending.replyTo, clientId });
    if (!sent) pending.status = 'failed';
    renderMessages({ scrollToBottom: true });
    return sent;
  }

  async function sendCurrentMessage() {
    if (!state.ready || state.sending) return;
    const refs = state.dom;
    if (!refs?.layout) return;
    const raw = refs.composerInput.value;
    const text = raw.trim();
    if (!text) {
      toast(t('emptyMessage'));
      return;
    }
    if ([...text].length > MAX_TEXT) {
      toast(t('messageTooLong'), { tone: 'danger' });
      return;
    }
    state.sending = true;
    updateComposerState();
    const replyTo = state.draftReply?.msgId ?? null;
    try {
      const ok = await sendText(text, replyTo);
      if (ok) {
        refs.composerInput.value = '';
        refs.composerInput.style.height = 'auto';
        state.draftReply = null;
        renderReplyBar();
        stopTyping();
      }
    } finally {
      state.sending = false;
      updateComposerState();
      if (state.alive && state.dom?.layout) refs.composerInput.focus();
    }
  }

  async function retryMessage(msg) {
    if (!state.ready || state.messages.get(msg.key) !== msg) return;
    const text = msg.text;
    const replyTo = msg.replyTo;
    state.messages.delete(msg.key);
    renderMessages({ preserveScroll: true });
    if (typeof text === 'string') await sendText(text, replyTo);
  }

  async function saveEdit(msg, textarea, saveBtn, cancelBtn) {
    if (state.editingPending) return;
    const text = textarea.value.trim();
    if (!text) {
      toast(t('emptyMessage'));
      return;
    }
    if ([...text].length > MAX_TEXT) {
      toast(t('messageTooLong'), { tone: 'danger' });
      return;
    }
    let payload;
    try {
      payload = await encryptForRoom(text);
    } catch (err) {
      toast(t('encryptionUnavailable'), { tone: 'danger' });
      return;
    }
    state.editingPending = true;
    saveBtn.disabled = true;
    cancelBtn.disabled = true;
    const ok = state.client.send(R.CHAT_EDIT, { msgId: msg.msgId, text: payload });
    if (!ok) {
      state.editingPending = false;
      saveBtn.disabled = false;
      cancelBtn.disabled = false;
      toast(t('sendFailed'), { tone: 'danger' });
    }
  }

  function deleteMessageFlow(msg) {
    if (!msg || !msg.msgId || !msg.mine) return;
    const backup = msg;
    state.lastDeleted = backup;
    state.messages.delete(msg.key);
    if (state.draftReply?.msgId === msg.msgId) state.draftReply = null;
    renderMessages({ preserveScroll: true });
    renderReplyBar();
    const sent = state.client.send(R.CHAT_DELETE, { msgId: msg.msgId });
    if (!sent) {
      state.messages.set(backup.key, backup);
      state.lastDeleted = null;
      renderMessages({ preserveScroll: true });
      toast(t('sendFailed'), { tone: 'danger' });
      return;
    }
    toast(t('deletedMessage'), {
      actionLabel: t('undo'),
      onAction: () => {
        if (!state.client?.ready) return;
        const ok = state.client.send(R.CHAT_RESTORE, { msgId: msg.msgId });
        if (!ok) toast(t('sendFailed'), { tone: 'danger' });
      },
    });
  }

  function closeMessageMenu() {
    if (state.menuEvents) {
      state.menuEvents.abort();
      state.menuEvents = null;
    }
    if (state.openMenu?.parentNode) state.openMenu.parentNode.removeChild(state.openMenu);
    state.openMenu = null;
  }

  function openMessageMenu(button, msg) {
    closeMessageMenu();
    const menu = el('div', { class: 'msg-context-menu', attrs: { role: 'menu' } });
    const items = [];
    if (msg.msgId && msg.status === 'sent') {
      items.push({
        label: t('reply'), iconName: 'reply',
        run: () => {
          state.draftReply = {
            msgId: msg.msgId,
            author: authorName(msg),
            preview: msgPreview(msg),
          };
          renderReplyBar();
          state.dom.composerInput.focus();
        },
      });
    }
    if (typeof msg.text === 'string') {
      items.push({
        label: t('copyMsg'), iconName: 'copy',
        run: async () => {
          const ok = await copyText(msg.text);
          toast(ok ? t('copied') : t('copyFailed'), { tone: ok ? 'info' : 'danger' });
        },
      });
    }
    if (msg.mine && msg.status === 'sent' && !msg.file) {
      items.push({
        label: t('edit'), iconName: 'edit',
        run: () => {
          if (state.editingPending) return;
          state.editingId = msg.msgId;
          state.editingPending = false;
          renderMessages({ preserveScroll: true });
          const box = state.dom.messageColumn.querySelector('.msg-edit-box textarea');
          if (box) {
            box.focus();
            box.setSelectionRange(box.value.length, box.value.length);
          }
        },
      });
      items.push({
        label: t('msgDelete'), iconName: 'trash', danger: true,
        run: () => deleteMessageFlow(msg),
      });
    }
    for (const item of items) {
      menu.appendChild(el('button', {
        type: 'button',
        class: item.danger ? 'danger' : '',
        attrs: { role: 'menuitem' },
        on: {
          click: event => {
            event.stopPropagation();
            closeMessageMenu();
            item.run();
          },
        },
      }, [icon(item.iconName), el('span', { text: item.label })]));
    }
    if (items.length === 0) return;
    document.body.appendChild(menu);
    state.openMenu = menu;
    const rect = button.getBoundingClientRect();
    const menuWidth = 180;
    const menuHeight = Math.min(240, items.length * 44 + 12);
    const left = Math.max(8, Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - 8));
    const top = Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - menuHeight - 8));
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
    state.menuEvents = new AbortController();
    const menuEvents = state.menuEvents;
    setTimeout(() => {
      if (!state.alive || state.openMenu !== menu) return;
      document.addEventListener('click', event => {
        if (state.openMenu && !state.openMenu.contains(event.target)) closeMessageMenu();
      }, { signal: menuEvents.signal });
      document.addEventListener('keydown', event => {
        if (event.key === 'Escape') closeMessageMenu();
      }, { signal: menuEvents.signal });
      window.addEventListener('resize', closeMessageMenu, { signal: menuEvents.signal });
    }, 0);
  }

  /* ── Composer / typing / sound ─────────────── */

  function onComposerTyping() {
    if (!state.ready || !state.dom?.layout) return;
    const trimmed = state.dom.composerInput.value.trim();
    if (!trimmed) {
      stopTyping();
      return;
    }
    const now = Date.now();
    if (!state.typingSent || now - state.lastTypingSent > 2000) {
      state.client.send(R.TYPING, { typing: true });
      state.lastTypingSent = now;
      state.typingSent = true;
    }
    clearTimeout(state.timers.typingIdle);
    state.timers.typingIdle = setTimeout(() => stopTyping(), 3000);
  }

  function stopTyping() {
    clearTimeout(state.timers.typingIdle);
    state.timers.typingIdle = null;
    if (state.typingSent && state.client?.ready) {
      state.client.send(R.TYPING, { typing: false });
    }
    state.typingSent = false;
  }

  function toggleEmoji() {
    if (!state.dom?.layout) return;
    highlightEmojiPopover(state.dom.emojiPopover.hidden);
  }

  function highlightEmojiPopover(show) {
    if (!state.dom?.layout) return;
    state.dom.emojiPopover.hidden = !show;
    state.dom.emojiBtn.classList.toggle('active', show);
    state.dom.emojiBtn.setAttribute('aria-expanded', String(show));
  }

  function toggleSound() {
    state.soundOn = !state.soundOn;
    storage.set('sound', state.soundOn ? '1' : '0');
    if (state.dom?.layout) {
      clear(state.dom.soundBtn);
      state.dom.soundBtn.appendChild(icon(state.soundOn ? 'volume' : 'volume-off'));
      state.dom.soundBtn.setAttribute('aria-pressed', String(state.soundOn));
      state.dom.soundBtn.classList.toggle('active', !state.soundOn);
      state.dom.soundBtn.setAttribute('aria-label', t('sound'));
      state.dom.soundBtn.setAttribute('title', t('sound'));
    }
    toast(state.soundOn ? t('soundOn') : t('soundOff'));
  }

  function beep() {
    if (!state.soundOn) return;
    try {
      const AudioCtor = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtor) return;
      if (!state.audioCtx) state.audioCtx = new AudioCtor();
      const audio = state.audioCtx;
      if (audio.state === 'suspended') audio.resume().catch(() => {});
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(880, audio.currentTime);
      osc.frequency.setValueAtTime(1100, audio.currentTime + 0.04);
      gain.gain.setValueAtTime(0.06, audio.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + 0.15);
      osc.connect(gain);
      gain.connect(audio.destination);
      osc.start();
      osc.stop(audio.currentTime + 0.16);
    } catch (_) {
      // Audio is best effort; ignore autoplay restrictions.
    }
  }

  function notifyIncoming(msg, overrideText = null) {
    if (!state.notificationsOn || document.visibilityState !== 'hidden') return;
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    if (msg.mine) return;
    const bodyText = overrideText || `${authorName(msg)}: ${previewText(msg.text || '', 80)}`;
    try {
      const notification = new Notification(roomDisplayName(), {
        body: bodyText.slice(0, 160),
        tag: state.meta?.roomId || 'public',
      });
      notification.onclick = () => {
        window.focus();
        try { notification.close(); } catch (_) {}
      };
    } catch (_) {}
  }

  /* ── Search ────────────────────────────────── */

  function openSearch() {
    if (!state.ready || !state.dom?.layout) return;
    if (!state.search.open) {
      state.search.savedScrollTop = state.dom.messagesScroll.scrollTop;
      state.search.open = true;
      state.search.query = '';
      state.search.index = 0;
    }
    state.dom.searchBar.hidden = false;
    state.dom.searchInput.value = state.search.query;
    state.dom.searchInput.focus();
    state.dom.searchInput.select();
  }

  function closeSearch() {
    if (!state.dom?.layout || !state.search.open) return;
    const savedTop = state.search.savedScrollTop;
    state.search.open = false;
    state.search.query = '';
    state.search.index = 0;
    state.dom.searchBar.hidden = true;
    state.dom.searchInput.value = '';
    renderMessages({ preserveScroll: true });
    state.dom.messagesScroll.scrollTop = savedTop;
    handleScroll();
  }

  function goSearch(delta) {
    if (!state.search.open || state.search.total === 0) return;
    state.search.index = (state.search.index + delta + state.search.total) % state.search.total;
    renderMessages({ preserveScroll: true });
    updateSearchCount();
  }

  /* ── File picker / dialog ──────────────────── */

  function pickFiles(initialTargetId = null) {
    if (!state.ready) return;
    if (!WEBRTC_OK || !state.peerManager) {
      toast(t('noWebRTCFile'), { tone: 'danger' });
      return;
    }
    const input = el('input', { type: 'file', multiple: true, class: 'visually-hidden-file', attrs: { 'aria-hidden': 'true', tabindex: '-1' } });
    input.addEventListener('change', () => {
      const files = input.files ? [...input.files] : [];
      input.remove();
      if (files.length) openFileDialog(files, initialTargetId);
    });
    input.addEventListener('cancel', () => input.remove());
    document.body.appendChild(input);
    input.click();
  }

  function openFileDialog(files, initialTargetId = null) {
    if (!state.ready || !state.peerManager) return;
    if (!WEBRTC_OK) {
      toast(t('noWebRTCFile'), { tone: 'danger' });
      return;
    }
    if (state.fileDialogOpen) return;
    let tooLarge = false;
    const validFiles = [...files].filter(file => {
      if (file.size > LIMITS.MAX_FILE_BYTES) {
        tooLarge = true;
        return false;
      }
      return true;
    });
    if (tooLarge) toast(t('fileTooLarge'), { tone: 'danger' });
    if (validFiles.length === 0) return;

    const peers = [...state.users.values()].filter(u => u.id !== state.me?.id);
    const connectedIds = peers
      .map(u => u.id)
      .filter(id => state.peerManager?.getPeerStats(id)?.connected);
    if (connectedIds.length === 0) {
      toast(peers.length === 0 ? t('noOnlineUsers') : t('offlineFilesHint'), { tone: 'danger' });
      return;
    }

    const fileList = el('div', { class: 'file-queue-list' }, validFiles.map(file =>
      el('div', { class: 'file-queue-item' }, [
        el('div', { class: 'file-icon' }, [icon('file')]),
        el('div', { class: 'file-info' }, [
          el('div', { class: 'file-name', text: sanitizeFileName(file.name) }),
          el('div', { class: 'file-size', text: formatSize(file.size) }),
        ]),
      ])
    ));

    const targetBox = el('div', { class: 'target-list' });
    for (const user of peers) {
      if (!connectedIds.includes(user.id)) continue;
      const checked = initialTargetId ? user.id === initialTargetId : true;
      const checkbox = el('input', { type: 'checkbox', value: user.id, checked });
      targetBox.appendChild(el('label', { class: 'target-option' }, [
        checkbox,
        makeAvatar(displayName(user), user.id, true),
        el('span', { text: displayName(user) }),
      ]));
    }
    if (initialTargetId && !connectedIds.includes(initialTargetId)) {
      targetBox.prepend(el('div', { class: 'field-error', text: t('offlineFilesHint') }));
    }

    const progressBox = el('div', { class: 'file-progress', hidden: true });
    const progressTitle = el('div', { class: 'file-progress-head' }, [el('span', { text: t('filePickTitle') })]);
    const rowsBox = el('div', { class: 'file-queue-list' });
    const abortBtn = el('button', {
      class: 'btn btn-ghost',
      type: 'button',
      hidden: true,
      text: t('cancelTransfer'),
    });
    progressBox.append(progressTitle, rowsBox, abortBtn);

    const content = [
      el('p', { class: 'dialog-desc', text: t('filesSelected', { n: validFiles.length }) }),
      el('div', { class: 'field' }, [
        el('label', { text: t('fileSendTo') }),
        targetBox,
      ]),
      fileList,
      progressBox,
      el('div', { class: 'field-hint', text: t('fileNotPersisted') }),
    ];

    state.fileDialogOpen = true;
    let aborted = false;
    let dialogCtx = null;

    openDialog({
      title: t('filePickTitle'),
      className: 'dialog-wide',
      content,
      actions: [
        { label: t('cancel'), cancel: true, variant: 'ghost', onClick: () => { aborted = true; for (const id of connectedIds) state.peerManager?.cancelFile(id); } },
        {
          label: t('send'),
          variant: 'primary',
          onClick: async actionCtx => {
            dialogCtx = actionCtx;
            const selected = [...targetBox.querySelectorAll('input[type="checkbox"]:checked')]
              .map(cb => cb.value)
              .filter(id => connectedIds.includes(id));
            if (selected.length === 0) {
              actionCtx.setError(t('noOnlineUsers'));
              return DIALOG_KEEP_OPEN;
            }
            targetBox.hidden = true;
            progressBox.hidden = false;
            abortBtn.hidden = false;
            const rows = new Map();
            for (const id of selected) {
              const user = state.users.get(id);
              const status = el('span', { class: 'file-size tabular' });
              const progress = el('progress', { max: 1, value: 0 });
              const nameLine = el('span', { class: 'file-name', text: displayName(user) });
              rowsBox.appendChild(el('div', { class: 'file-progress' }, [
                el('div', { class: 'file-progress-head' }, [nameLine, status]),
                progress,
              ]));
              rows.set(id, { user, status, progress, nameLine });
            }
            abortBtn.onclick = () => {
              aborted = true;
              abortBtn.disabled = true;
              abortBtn.textContent = t('fileCanceled');
              for (const id of selected) state.peerManager?.cancelFile(id);
            };
            const succeededFiles = new Set();
            const manager = state.peerManager;
            const jobs = selected.map(async peerId => {
              const row = rows.get(peerId);
              const display = displayName(state.users.get(peerId));
              for (let i = 0; i < validFiles.length; i++) {
                if (aborted || !state.alive) break;
                const file = validFiles[i];
                row.nameLine.textContent = `${display} · ${sanitizeFileName(file.name)} (${i + 1}/${validFiles.length})`;
                row.progress.max = file.size || 1;
                row.progress.value = 0;
                row.status.textContent = '';
                const samples = [{ t: Date.now(), bytes: 0 }];
                try {
                  await manager.sendFile(peerId, file, {
                    onProgress: (sent, total) => {
                      if (!state.alive) return;
                      row.progress.max = total || 1;
                      row.progress.value = sent;
                      const now = Date.now();
                      samples.push({ t: now, bytes: sent });
                      while (samples.length > 2 && now - samples[0].t > 2000) samples.shift();
                      const first = samples[0];
                      const last = samples[samples.length - 1];
                      const speed = formatSpeed(last.bytes - first.bytes, Math.max(1, last.t - first.t));
                      row.status.textContent = `${formatSize(sent)} / ${formatSize(total)} · ${speed}`;
                    },
                  });
                  if (!state.alive) return;
                  succeededFiles.add(i);
                  row.progress.value = file.size || 1;
                  row.status.textContent = t('fileCompleted');
                } catch (err) {
                  if (!state.alive) return;
                  const code = err?.code || 'file_failed';
                  const label = code === 'too_large' ? t('fileRejectedTooLarge')
                    : code === 'busy' ? t('fileRejectedBusy')
                    : code === 'invalid' ? t('fileRejectedInvalid')
                    : code === 'canceled' ? t('fileCanceled')
                    : t('fileFailed');
                  row.status.textContent = label;
                  if (code !== 'canceled' && !aborted) {
                    toast(`${label}: ${sanitizeFileName(file.name)}`, { tone: 'danger' });
                  }
                  break;
                }
              }
            });
            await Promise.all(jobs);
            if (!state.alive) return DIALOG_KEEP_PENDING;
            for (let i = 0; i < validFiles.length; i++) {
              if (succeededFiles.has(i)) addSentFileMessage(validFiles[i]);
            }
            if (succeededFiles.size > 0) toast(t('fileCompleted'));
            state.fileDialogOpen = false;
            dialogCtx.close({ done: true });
            return DIALOG_KEEP_PENDING;
          },
        },
      ],
    }).catch(() => {}).finally(() => {
      state.fileDialogOpen = false;
    });
  }

  /* ── Dialogs and room actions ──────────────── */

  async function openShareDialog() {
    const id = state.meta?.roomId;
    if (!id || id === INTERNAL_ROOM_ID) return;
    const link = `${location.origin}/${encodeURIComponent(id)}`;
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
      description: roomDisplayName(),
      content,
      initialFocus: linkInput,
      actions: [
        { label: t('close'), cancel: true, variant: 'ghost' },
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

  async function openDeleteRoomDialog() {
    const id = state.meta?.roomId;
    if (!id || id === INTERNAL_ROOM_ID) return;
    const pwdInput = el('input', { id: 'delete-room-password', type: 'password', placeholder: t('deletePwdPlaceholder'), autocomplete: 'off' });
    const content = [
      el('p', { class: 'dialog-desc', text: t('deleteRoomWarning') }),
      el('div', { class: 'form-note', text: `${t('deleteRoomConfirmTitle')} · ${roomDisplayName()}` }),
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
        { label: t('cancel'), cancel: true, variant: 'ghost' },
        {
          label: t('deleteRoom'),
          variant: 'danger',
          onClick: async dctx => {
            const password = pwdInput.value;
            if (!password) {
              dctx.setError(t('deletionPasswordRequired'));
              pwdInput.focus();
              return DIALOG_KEEP_OPEN;
            }
            try {
              await api.deleteRoom(id, password);
              return { deleted: true };
            } catch (err) {
              if (err instanceof ApiError && err.status === 403) dctx.setError(t('deleteRoomPasswordWrong'));
              else dctx.setError(err?.message || t('deleteFailed'));
              pwdInput.focus();
              return DIALOG_KEEP_OPEN;
            }
          },
        },
      ],
    });
    if (result?.deleted) {
      toast(t('deleteRoomSuccess'));
      ctx.navigate('/');
    }
  }

  async function clearPublicMessages() {
    if (state.meta?.roomId !== INTERNAL_ROOM_ID) return;
    const ok = await confirmDialog({
      title: t('clearAllTitle'),
      message: t('clearAllConfirm'),
      confirmLabel: t('clearMsgs'),
      cancelLabel: t('cancel'),
      danger: true,
    });
    if (!ok) return;
    try {
      await api.clearRoom(INTERNAL_ROOM_ID);
      clearMessagesLocal();
      if (state.dom?.layout) renderMessages({ preserveScroll: false });
      toast(t('clearedChat'));
    } catch (err) {
      toast(err?.message || t('clearAllFailed'), { tone: 'danger' });
    }
  }

  async function clearLocalMessages() {
    const ok = await confirmDialog({
      title: t('clearLocalTitle'),
      message: t('clearLocalHint'),
      confirmLabel: t('clearLocal'),
      cancelLabel: t('cancel'),
      danger: false,
    });
    if (!ok) return;
    clearMessagesLocal();
    if (state.dom?.layout) renderMessages({ preserveScroll: false });
    toast(t('clearedChat'));
  }

  function clearMessagesLocal() {
    revokeMessageBlobUrls();
    state.messages.clear();
    state.editingId = null;
    state.editingPending = false;
    state.unread = 0;
    updateFab();
  }

  function revokeMessageBlobUrls() {
    for (const msg of state.messages.values()) {
      if (msg.file?.blobUrl) {
        try { URL.revokeObjectURL(msg.file.blobUrl); } catch (_) {}
        msg.file.blobUrl = null;
      }
    }
  }

  function exportChat() {
    const messages = sortedMessages().filter(msg => msg.status === 'sent');
    if (messages.length === 0) {
      toast(t('noMessagesToExport'));
      return;
    }
    const lines = messages.map(msg => {
      const stamp = formatDateTime(msg.ts, lang());
      const author = msg.mine ? (state.me?.nickname || getNickname() || t('me')) : authorName(msg);
      let body;
      if (msg.file) body = `[${t('file')}] ${msg.file.name} (${formatSize(msg.file.size)})`;
      else if (msg.text === null) body = `[${t('encryptionFailed')}]`;
      else body = msg.text || '';
      let line = `[${stamp}] ${author}: ${body}`;
      if (msg.replyTo) {
        const target = state.messages.get(Number(msg.replyTo));
        if (target) line += `\n  ↪ ${authorName(target)}: ${msgPreview(target)}`;
      }
      return line;
    });
    const text = lines.join('\n');
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = el('a', {
      href: url,
      download: `x-relay-${state.meta?.roomId === INTERNAL_ROOM_ID || !state.meta?.roomId ? 'public' : state.meta.roomId}-${new Date().toISOString().slice(0, 10)}.txt`,
      class: 'visually-hidden-file',
    });
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => {
      try { URL.revokeObjectURL(url); } catch (_) {}
    }, 1000);
    toast(t('chatExported'));
  }

  async function openSettingsDialog() {
    const currentLang = getLang();
    const currentTheme = ctx.getTheme();
    const nickInput = el('input', {
      id: 'settings-nickname',
      type: 'text',
      value: getNickname(),
      maxlength: LIMITS.MAX_NICKNAME_CHARS,
      placeholder: t('nicknamePlaceholder'),
      autocomplete: 'off',
    });
    const langSelect = el('select', { id: 'settings-language', class: 'search-input' }, [
      el('option', { value: 'zh-CN', text: '中文', selected: currentLang === 'zh-CN' }),
      el('option', { value: 'en', text: 'English', selected: currentLang === 'en' }),
    ]);
    const themeSelect = el('select', { id: 'settings-theme', class: 'search-input' }, [
      el('option', { value: 'light', text: t('light'), selected: currentTheme === 'light' }),
      el('option', { value: 'dark', text: t('dark'), selected: currentTheme === 'dark' }),
    ]);
    const soundCheck = el('input', { id: 'settings-sound', type: 'checkbox', checked: state.soundOn });
    const notifSupported = typeof Notification !== 'undefined';
    const notifDenied = notifSupported && Notification.permission === 'denied';
    const notifCheck = el('input', { id: 'settings-notifications', type: 'checkbox', checked: state.notificationsOn && notifSupported, disabled: !notifSupported || notifDenied });
    const notifHint = !notifSupported ? t('notificationsBlocked') : notifDenied ? t('notificationsBlocked') : t('notificationsEnable');

    const content = [
      el('div', { class: 'field' }, [
        el('label', { for: 'settings-nickname', text: t('nickname') }),
        nickInput,
      ]),
      el('div', { class: 'field' }, [
        el('label', { for: 'settings-language', text: t('language') }),
        langSelect,
      ]),
      el('div', { class: 'field' }, [
        el('label', { for: 'settings-theme', text: t('theme') }),
        themeSelect,
      ]),
      el('label', { class: 'checkbox-row', for: 'settings-sound' }, [soundCheck, el('span', { text: t('sound') })]),
      el('label', { class: 'checkbox-row', for: 'settings-notifications' }, [notifCheck, el('span', { text: t('notifications') })]),
      el('div', { class: 'field-hint', text: notifHint }),
    ];
    const result = await openDialog({
      title: t('settings'),
      content,
      initialFocus: nickInput,
      actions: [
        { label: t('cancel'), cancel: true, variant: 'ghost' },
        {
          label: t('save'),
          variant: 'primary',
          onClick: async dctx => {
            const rawNick = nickInput.value.trim();
            const cleanNick = [...rawNick].slice(0, LIMITS.MAX_NICKNAME_CHARS).join('');
            if (cleanNick) storage.set('nickname', cleanNick);
            else storage.remove('nickname');
            if (state.me) {
              state.me.nickname = cleanNick;
              const u = state.users.get(state.me.id);
              if (u) u.nickname = cleanNick;
            }
            if (state.client?.ready) state.client.send(R.NICKNAME, { nickname: cleanNick });
            const nextLang = langSelect.value;
            if (nextLang !== getLang()) setLang(nextLang);
            const nextTheme = themeSelect.value;
            if (nextTheme !== ctx.getTheme()) ctx.setTheme(nextTheme);
            state.soundOn = soundCheck.checked;
            storage.set('sound', state.soundOn ? '1' : '0');
            let nextNotifications = notifCheck.checked;
            if (nextNotifications) {
              if (!notifSupported) {
                nextNotifications = false;
                toast(t('notificationsBlocked'), { tone: 'danger' });
              } else if (Notification.permission === 'denied') {
                nextNotifications = false;
                toast(t('notificationsBlocked'), { tone: 'danger' });
              } else if (Notification.permission !== 'granted') {
                let permission = 'default';
                try { permission = await Notification.requestPermission(); } catch (_) {}
                if (permission === 'granted') {
                  toast(t('notificationsEnabled'));
                } else {
                  nextNotifications = false;
                  toast(t('notificationsBlocked'), { tone: 'danger' });
                }
              }
            }
            state.notificationsOn = nextNotifications;
            storage.set('notifications', nextNotifications ? '1' : '0');
            renderHeaderButtons();
            renderSidebar();
            return { saved: true };
          },
        },
      ],
    });
    if (result?.saved) {
      renderHeaderButtons();
      renderSidebar();
      toast(t('settingsSaved'));
    }
  }

  /* ── Layout events and lifecycle ───────────── */

  function openSidebar() {
    if (!state.dom?.layout) return;
    state.lastFocus = document.activeElement;
    state.showSidebar = true;
    document.body.classList.add('sidebar-open');
    state.dom.railClose?.focus?.();
  }

  function closeSidebar() {
    if (!state.showSidebar) return;
    state.showSidebar = false;
    document.body.classList.remove('sidebar-open');
    if (state.lastFocus && typeof state.lastFocus.focus === 'function') {
      try { state.lastFocus.focus(); } catch (_) {}
    }
    state.lastFocus = null;
  }

  function trapSidebarFocus(event) {
    if (!state.showSidebar || !state.dom?.layout) return;
    if (!window.matchMedia('(max-width: 768px)').matches) return;
    if (event.key !== 'Tab') return;
    const rail = state.dom.rail;
    const focusable = [...rail.querySelectorAll('button:not([disabled]), a[href], input, select, textarea')]
      .filter(node => !node.hidden && node.offsetParent !== null);
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  function handleKeydown(event) {
    trapSidebarFocus(event);
    const dialogOpen = !!document.querySelector('#dialog-root dialog[open]');
    if (event.key === 'Escape') {
      if (state.openMenu) {
        closeMessageMenu();
        return;
      }
      if (dialogOpen) return;
      if (state.showSidebar) {
        event.preventDefault();
        closeSidebar();
        return;
      }
      if (state.search.open) {
        event.preventDefault();
        closeSearch();
      }
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
      if (!state.ready) return;
      event.preventDefault();
      openSearch();
    }
  }

  function handleVisibility() {
    if (!document.hidden) {
      state.unread = 0;
      updateFab();
    }
  }

  function handlePaste(event) {
    if (!state.ready || !state.dom?.layout) return;
    if (isTypingTarget(event.target)) return;
    const items = event.clipboardData?.items || [];
    for (const item of items) {
      if (item.type && item.type.startsWith('image/')) {
        event.preventDefault();
        const blob = item.getAsFile();
        if (blob) {
          const ext = (blob.type.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '') || 'png';
          const file = new File([blob], `paste-${Date.now()}.${ext}`, { type: blob.type || 'image/png' });
          openFileDialog([file]);
        }
        break;
      }
    }
  }

  function hasFiles(event) {
    return !!event.dataTransfer && [...(event.dataTransfer.types || [])].includes('Files');
  }

  function handleDragEnter(event) {
    if (!state.ready || !state.dom?.layout || !hasFiles(event)) return;
    event.preventDefault();
    state.dragDepth++;
    if (state.dropOverlay) state.dropOverlay.hidden = false;
  }

  function handleDragOver(event) {
    if (!state.ready || !state.dom?.layout || !hasFiles(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
  }

  function handleDragLeave(event) {
    if (!state.ready || !state.dom?.layout) return;
    if (!hasFiles(event) && !event.dataTransfer?.types?.length) return;
    state.dragDepth = Math.max(0, state.dragDepth - 1);
    if (state.dragDepth === 0 && state.dropOverlay) state.dropOverlay.hidden = true;
  }

  function handleDrop(event) {
    if (!state.ready || !state.dom?.layout) return;
    if (hasFiles(event)) event.preventDefault();
    state.dragDepth = 0;
    if (state.dropOverlay) state.dropOverlay.hidden = true;
    const files = event.dataTransfer?.files ? [...event.dataTransfer.files] : [];
    if (files.length) openFileDialog(files);
  }

  function cleanupConnectionState() {
    clearInterval(state.timers.typingCleanup);
    clearInterval(state.timers.latency);
    clearTimeout(state.timers.typingIdle);
    state.timers.typingIdle = null;
    if (state.peerManager) {
      try { state.peerManager.destroy(); } catch (_) {}
      state.peerManager = null;
      state.peerId = null;
    }
    revokeMessageBlobUrls();
    state.messages.clear();
    state.users.clear();
    state.typing.clear();
    state.incomingProgress = null;
    state.editingId = null;
    state.draftReply = null;
    closeMessageMenu();
    removeDropOverlay();
    closeSidebar();
  }

  function refreshText() {
    if (!state.alive) return;
    if (state.layoutRoot) {
      renderHeaderButtons();
      updateBadges();
      renderHeaderStatus();
      renderBanner();
      renderSidebar();
      renderReplyBar();
      renderIncomingProgress();
      renderMessages({ preserveScroll: true });
      renderTyping();
      updateComposerState();
      updateSearchCount();
    } else if (state.dom?.screen) {
      if (state.terminal) showTerminalScreen(state.terminal);
      else {
        updateStateScreenForStatus();
        const buttons = state.dom.screen.querySelectorAll('.room-state-actions button');
        if (buttons[0]) {
          const firstLabel = buttons[0].querySelector('span');
          if (firstLabel) firstLabel.textContent = state.dom.titleEl.textContent === t('disconnected') ? t('retry') : t('backToLobby');
        }
      }
    }
  }

  function mount(rootContainer) {
    container = rootContainer;
    events = new AbortController();
    state.events = events;
    state.alive = true;
    document.body.classList.remove('sidebar-open');

    renderStateScreen({
      title: t('connecting'),
      hint: state.routeRoomId || t('publicChannel'),
      iconName: isPublicChannel ? 'globe' : 'lock',
    });

    state.client = new RoomClient({
      roomId: state.routeRoomId,
      getNickname: () => getNickname(),
      getDevice: () => deviceLabel(),
      onReady,
      onChallenge,
      onAuthError,
      onStatus,
      onTerminalError,
      onUsers,
      onUserUpdate,
      onHistory,
      onMessage,
      onAck,
      onEdit,
      onDelete,
      onRestore,
      onClear,
      onTyping,
      onSignal,
      onError,
    });

    document.addEventListener('keydown', handleKeydown, { signal: events.signal });
    document.addEventListener('visibilitychange', handleVisibility, { signal: events.signal });
    document.addEventListener('paste', handlePaste, { signal: events.signal });
    window.addEventListener('resize', () => {
      if (state.dom?.layout) {
        state.dom.composerInput.setAttribute('placeholder', t(window.matchMedia('(max-width: 768px)').matches ? 'messagePlaceholderShort' : 'messagePlaceholder'));
      }
    }, { signal: events.signal });
    document.addEventListener('dragenter', handleDragEnter, { signal: events.signal });
    document.addEventListener('dragover', handleDragOver, { signal: events.signal });
    document.addEventListener('dragleave', handleDragLeave, { signal: events.signal });
    document.addEventListener('drop', handleDrop, { signal: events.signal });

    state.timers.typingCleanup = setInterval(renderTyping, 500);
    state.timers.latency = setInterval(() => {
      if (state.alive && state.ready) state.peerManager?.measureLatency();
    }, 10000);

    state.client.connect();
  }

  function destroy() {
    if (!state.alive) return;
    state.alive = false;
    events?.abort();
    clearInterval(state.timers.typingCleanup);
    clearInterval(state.timers.latency);
    clearTimeout(state.timers.typingIdle);
    closeMessageMenu();
    closeSidebar();
    closeAuthDialog(null);
    try { state.client?.destroy(); } catch (_) {}
    state.client = null;
    if (state.peerManager) {
      try { state.peerManager.destroy(); } catch (_) {}
      state.peerManager = null;
    }
    revokeMessageBlobUrls();
    removeDropOverlay();
    if (state.audioCtx) {
      try { state.audioCtx.close(); } catch (_) {}
      state.audioCtx = null;
    }
    state.layoutRoot = null;
    state.dom = null;
    document.body.classList.remove('sidebar-open');
    state.messages.clear();
    state.users.clear();
  }

  return { mount, refreshText, destroy };
}
