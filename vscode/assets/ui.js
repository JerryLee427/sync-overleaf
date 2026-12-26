export function node(parent, tag, cls, text) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text !== undefined) el.textContent = text;
  parent.appendChild(el);
  return el;
}
const icons = {
  issue: 'M12 3 1.8 21h20.4z M12 9v5m0 3v.2',
  check: 'm5 12 4 4L19 6',
  sync: 'M20 10a8 8 0 0 0-13-4L4 9m0-6v6h6M4 14a8 8 0 0 0 13 4l3-3m0 6v-6h-6',
  more: 'M5 12h.3m6.6 0h.3m6.5 0h.3',
  file: 'M5 3h9l5 5v13H5z M14 3v5h5M9 12h6m-6 4h4',
  right: 'm9 6 6 6-6 6',
  left: 'm15 6-6 6 6 6',
  down: 'm6 9 6 6 6-6',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2',
  monitor: 'M3 4h18v13H3zM9 21h6m-3-4v4',
  cloud: 'M6 18a4.5 4.5 0 0 1-.6-9A6.5 6.5 0 0 1 18 10a4 4 0 1 1 0 8z',
  pause: 'M8 5v14M16 5v14',
  gear: 'M5 7h4m4 0h6M5 17h8m4 0h2M13 7a2 2 0 1 1-4 0 2 2 0 0 1 4 0m4 10a2 2 0 1 1-4 0 2 2 0 0 1 4 0',
  undo: 'm8 5-5 5 5 5M3 10h12a5 5 0 0 1 0 10h-4',
  link: 'M10 14a5 5 0 0 0 7 0l3-3a5 5 0 1 0-7-7l-1 1M14 10a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1-1',
};
export function icon(parent, name) {
  const ns = 'http://www.w3.org/2000/svg',
    svg = document.createElementNS(ns, 'svg'),
    path = document.createElementNS(ns, 'path');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'icon ' + name);
  path.setAttribute('d', icons[name]);
  svg.append(path);
  parent.prepend(svg);
  return svg;
}
export function button(parent, label, fn, cls = '', symbol) {
  const b = node(parent, 'button', cls, label);
  b.type = 'button';
  b.onclick = fn;
  if (symbol) icon(b, symbol);
  return b;
}
export function hint(el, text) {
  el.title = text;
  el.setAttribute('aria-label', text);
  return el;
}
