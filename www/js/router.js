export function parseRoute(pathname) {
  const raw = pathname || '/';
  if (raw === '/' || raw === '') return { name: 'lobby' };
  if (raw === '/lobby.html') return { redirect: '/' };
  if (raw === '/chat' || raw === '/chat/') return { name: 'room', roomId: null, isPublicChannel: true };
  let clean = raw;
  if (clean.length > 1 && clean.endsWith('/')) clean = clean.slice(0, -1);
  const parts = clean.split('/').filter(Boolean);
  if (parts.length !== 1) return { name: 'notfound' };
  if (clean.split('/').length > 2) return { name: 'notfound' };
  let roomId;
  try {
    roomId = decodeURIComponent(parts[0]);
  } catch (_) {
    return { name: 'notfound' };
  }
  if (!roomId || roomId.includes('/') || roomId.includes('\\') || roomId.includes('\0')) return { name: 'notfound' };
  return { name: 'room', roomId, isPublicChannel: false };
}

export function routeKey(route) {
  if (!route) return '';
  if (route.name === 'room') return `room:${route.isPublicChannel ? 'public' : route.roomId}`;
  return route.name || '';
}
