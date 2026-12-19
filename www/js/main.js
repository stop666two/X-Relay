import { api } from './api.js';
import * as i18n from './i18n.js';
import * as ui from './ui.js';
import { storage } from './storage.js';
import { parseRoute, routeKey } from './router.js';

const root = document.getElementById('app');
const skipLink = document.querySelector('.skip-link');
let currentView = null;
let currentRoute = null;
let currentKey = '';
let renderToken = 0;

function getTheme() {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
}

function setTheme(theme) {
  const next = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = next;
  storage.set('theme', next);
  document.dispatchEvent(new CustomEvent('xrelay:themechange', { detail: { theme: next } }));
}

function toggleTheme() {
  setTheme(getTheme() === 'dark' ? 'light' : 'dark');
}

const ctx = {
  api,
  i18n,
  ui,
  storage,
  navigate,
  getRoute: () => currentRoute,
  getTheme,
  setTheme,
  toggleTheme,
};

function refreshChrome() {
  if (skipLink) skipLink.textContent = i18n.t('skipToContent');
  document.title = i18n.t('appName');
}

function unmountCurrent() {
  if (currentView) {
    try { currentView.destroy?.(); } catch (err) { console.error('[view] destroy error:', err); }
    currentView = null;
  }
  for (const dialog of document.querySelectorAll('#dialog-root dialog')) {
    try { dialog.close(); } catch (_) {}
    dialog.remove();
  }
  ui.clear(root);
}

function notFoundView() {
  let node = null;
  const render = () => {
    node = ui.el('div', { class: 'app-shell' }, [
      ui.el('main', { class: 'room-state-screen', id: 'main-content' }, [
        ui.el('div', { class: 'room-state-icon' }, [ui.icon('alert')]),
        ui.el('h1', { text: i18n.t('roomNotFoundTitle') }),
        ui.el('p', { text: i18n.t('roomNotFoundHint') }),
        ui.el('div', { class: 'room-state-actions' }, [
          ui.el('button', { class: 'btn btn-primary', type: 'button', text: i18n.t('backToLobby'), on: { click: () => ctx.navigate('/') } }),
        ]),
      ]),
    ]);
    document.title = `${i18n.t('roomNotFoundTitle')} · ${i18n.t('appName')}`;
  };
  render();
  return {
    mount(container) { container.appendChild(node); },
    refreshText() { render(); const old = root.firstChild; if (old && node) old.replaceWith(node); },
    destroy() {},
  };
}

async function renderRoute(route) {
  const token = ++renderToken;
  unmountCurrent();

  if (route.redirect) {
    history.replaceState(null, '', route.redirect);
    route = parseRoute(route.redirect);
  }

  currentRoute = route;
  currentKey = routeKey(route);
  refreshChrome();
  let view;
  try {
    if (route.name === 'lobby') {
      const mod = await import('./views/lobby.js');
      view = mod.createLobbyView(ctx);
    } else if (route.name === 'room') {
      const mod = await import('./views/room.js');
      view = mod.createRoomView(ctx, { roomId: route.roomId, isPublicChannel: route.isPublicChannel });
    } else {
      view = notFoundView();
    }
  } catch (err) {
    console.error('[router] view failed to load:', err);
    view = notFoundView();
  }
  if (token !== renderToken) {
    try { view?.destroy?.(); } catch (_) {}
    return;
  }
  currentView = view;
  view.mount(root);
}

function handleLocation() {
  renderRoute(parseRoute(location.pathname));
}

function navigate(path, { replace = false } = {}) {
  const target = path || '/';
  if (replace) history.replaceState(null, '', target);
  else history.pushState(null, '', target);
  handleLocation();
}

window.addEventListener('popstate', handleLocation);

document.addEventListener('click', event => {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const anchor = event.target.closest && event.target.closest('a');
  if (!anchor) return;
  if (anchor.target && anchor.target !== '_self') return;
  if (anchor.hasAttribute('download')) return;
  const href = anchor.getAttribute('href');
  if (!href || !href.startsWith('/') || href.startsWith('//')) return;
  let url;
  try { url = new URL(anchor.href, location.href); } catch (_) { return; }
  if (url.origin !== location.origin) return;
  event.preventDefault();
  if (url.pathname === '/lobby.html') {
    navigate('/', { replace: true });
    return;
  }
  navigate(url.pathname + url.search);
});

document.addEventListener('xrelay:langchange', () => {
  refreshChrome();
  i18n.applyTranslations(document);
  if (currentView?.refreshText) {
    try { currentView.refreshText(); } catch (err) { console.error('[view] refreshText error:', err); }
  }
});

refreshChrome();
handleLocation();
