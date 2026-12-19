function isSafeHttpUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch (_) {
    return false;
  }
}

export function splitCodeFences(text) {
  const source = String(text ?? '');
  const segments = [];
  const re = /```([A-Za-z0-9_+-]*)\n?([\s\S]*?)```/g;
  let last = 0;
  let match;
  while ((match = re.exec(source)) !== null) {
    if (match.index > last) segments.push({ type: 'text', text: source.slice(last, match.index) });
    segments.push({ type: 'code', lang: match[1] || '', text: match[2].replace(/\n$/, '') });
    last = re.lastIndex;
  }
  if (last < source.length) segments.push({ type: 'text', text: source.slice(last) });
  if (segments.length === 0) segments.push({ type: 'text', text: source });
  return segments;
}

export function tokenizeInline(text, depth = 0) {
  const source = String(text ?? '');
  if (!source) return [];
  if (depth > 4) return [{ type: 'text', text: source }];
  const tokens = [];
  const re = /`[^`\n]+`|\*\*[^*]+\*\*|~~[^~]+~~|\*[^*\n]+\*|https?:\/\/[^\s<>"']+/g;
  let last = 0;
  let match;
  const pushText = value => { if (value) tokens.push({ type: 'text', text: value }); };
  while ((match = re.exec(source)) !== null) {
    pushText(source.slice(last, match.index));
    const raw = match[0];
    if (raw.startsWith('`')) {
      tokens.push({ type: 'code', text: raw.slice(1, -1) });
    } else if (raw.startsWith('**')) {
      tokens.push({ type: 'strong', children: tokenizeInline(raw.slice(2, -2), depth + 1) });
    } else if (raw.startsWith('~~')) {
      tokens.push({ type: 'del', children: tokenizeInline(raw.slice(2, -2), depth + 1) });
    } else if (raw.startsWith('*')) {
      tokens.push({ type: 'em', children: tokenizeInline(raw.slice(1, -1), depth + 1) });
    } else if (isSafeHttpUrl(raw)) {
      tokens.push({ type: 'link', href: raw, text: raw });
    } else {
      pushText(raw);
    }
    last = re.lastIndex;
  }
  pushText(source.slice(last));
  return tokens;
}

export function tokenizeMarkdown(text) {
  return splitCodeFences(text).map(segment => {
    if (segment.type === 'code') return segment;
    return { type: 'text', text: segment.text, inline: tokenizeInline(segment.text) };
  });
}

function renderInline(tokens) {
  const nodes = [];
  for (const token of tokens) {
    if (token.type === 'text') {
      nodes.push(document.createTextNode(token.text));
    } else if (token.type === 'code') {
      nodes.push(elCode(token.text));
    } else if (token.type === 'strong' || token.type === 'em' || token.type === 'del') {
      const tag = token.type === 'strong' ? 'strong' : token.type === 'em' ? 'em' : 'del';
      const node = document.createElement(tag);
      node.append(...renderInline(token.children || []));
      nodes.push(node);
    } else if (token.type === 'link') {
      const anchor = document.createElement('a');
      anchor.href = token.href;
      anchor.target = '_blank';
      anchor.rel = 'noopener noreferrer';
      anchor.textContent = token.text;
      nodes.push(anchor);
    }
  }
  return nodes;
}

function elCode(text) {
  const code = document.createElement('code');
  code.textContent = text;
  return code;
}

export function renderMarkdown(text) {
  const fragment = document.createDocumentFragment();
  for (const segment of splitCodeFences(text)) {
    if (segment.type === 'code') {
      const pre = document.createElement('pre');
      const code = document.createElement('code');
      code.textContent = segment.text;
      pre.appendChild(code);
      fragment.appendChild(pre);
    } else {
      fragment.append(...renderInline(tokenizeInline(segment.text)));
    }
  }
  return fragment;
}

export function highlightFragment(fragment, query) {
  const needle = String(query || '').trim().toLowerCase();
  if (!needle) return 0;
  let count = 0;
  const walker = document.createTreeWalker(fragment, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const node of nodes) {
    const text = node.nodeValue || '';
    const lower = text.toLowerCase();
    let index = lower.indexOf(needle);
    if (index === -1) continue;
    const frag = document.createDocumentFragment();
    let cursor = 0;
    while (index !== -1) {
      if (index > cursor) frag.appendChild(document.createTextNode(text.slice(cursor, index)));
      const mark = document.createElement('mark');
      mark.className = 'search-hit';
      mark.textContent = text.slice(index, index + needle.length);
      frag.appendChild(mark);
      count++;
      cursor = index + needle.length;
      index = lower.indexOf(needle, cursor);
    }
    if (cursor < text.length) frag.appendChild(document.createTextNode(text.slice(cursor)));
    node.parentNode.replaceChild(frag, node);
  }
  return count;
}
