// Shows the site in Polish or English. The language comes from the visitor's
// earlier choice, or else from the browser's language list.
//
// Pages are written in one language (their <html lang>). This finds their texts
// in translations.js and swaps them, including text that scripts add later.
// Longer texts are written out in both languages, in [data-lang] blocks.
const i18n = (() => {
  const root = document.documentElement;
  const source = root.lang;
  const ATTRIBUTES = ['aria-label', 'title', 'placeholder', 'alt', 'content'];
  // The visitor's own words and file names are never translated
  const SKIP = 'script,style,textarea,[translate="no"],[data-lang],#fileName,.queue-item-name,.file-name,.block,.project b';
  const clean = text => text.replace(/\s+/g, ' ').trim();

  function choose() {
    try {
      const saved = localStorage.getItem('lang');
      if (saved === 'pl' || saved === 'en') return saved;
    } catch { /* storage is off */ }
    const known = (navigator.languages || [navigator.language]).map(l => l.slice(0, 2).toLowerCase());
    return known.find(l => l === 'pl' || l === 'en') || 'en';
  }
  let lang = choose();

  // {} stands for any text, {t} for a part that is translated too
  const exact = new Map();
  const patterns = [];
  for (const [en, pl] of TRANSLATIONS) {
    const [from, to] = source === 'pl' ? [pl, en] : [en, pl];
    if (typeof from !== 'string') continue;
    if (!/\{t?\}/.test(from)) { exact.set(from, to); continue; }
    const kinds = from.match(/\{t?\}/g);
    const parts = from.split(/\{t?\}/).map(p => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    // {t} takes as many words as it can, so "Mixing sound… 89%" splits before the number
    const regex = new RegExp('^' + parts.map((p, i) => p + (i < kinds.length ? (kinds[i] === '{t}' ? '(.+)' : '(.+?)') : '')).join('') + '$');
    patterns.push({ regex, kinds, to });
  }

  // Translates from the page's own language; unknown text comes back unchanged
  function t(text) {
    if (lang === source || !/\p{L}{3}/u.test(text)) return text;
    const key = clean(text);
    if (exact.has(key)) return exact.get(key);
    for (const { regex, kinds, to } of patterns) {
      const match = regex.exec(key);
      if (!match) continue;
      const values = match.slice(1).map((value, i) => kinds[i] === '{t}' ? value.split(', ').map(t).join(', ') : value);
      if (typeof to === 'function') return to(...values);
      let i = 0;
      return to.replace(/\{t?\}/g, () => values[i++]);
    }
    return text;
  }

  // Remembers each original text, so the language can be switched back
  const seen = new WeakMap();
  function swap(node, name, current, write) {
    let known = seen.get(node);
    if (!known) seen.set(node, known = {});
    const entry = known[name] ||= {};
    if (current !== entry.shown) entry.original = current;
    const translated = t(entry.original);
    entry.shown = translated === entry.original ? translated
      : entry.original.match(/^\s*/)[0] + translated + entry.original.match(/\s*$/)[0];
    if (entry.shown !== current) write(entry.shown);
  }

  function translateText(node) {
    if (node.parentElement && !node.parentElement.closest(SKIP)) swap(node, 'text', node.data, value => { node.data = value; });
  }
  function translateAttribute(element, name) {
    if (name === 'content' && element.name !== 'description') return;
    if (element.hasAttribute(name) && !element.closest('[translate="no"],[data-lang],.block')) {
      swap(element, name, element.getAttribute(name), value => element.setAttribute(name, value));
    }
  }
  function translateTree(node) {
    if (node.nodeType === Node.TEXT_NODE) return translateText(node);
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) translateText(walker.currentNode);
    for (const name of ATTRIBUTES) {
      translateAttribute(node, name);
      for (const element of node.querySelectorAll(`[${name}]`)) translateAttribute(element, name);
    }
  }

  function show() {
    root.lang = lang;
    translateTree(root);
    for (const block of document.querySelectorAll('[data-lang]')) block.hidden = block.dataset.lang !== lang;
    for (const button of document.querySelectorAll('.lang')) {
      button.lang = lang === 'pl' ? 'en' : 'pl';
      button.title = lang === 'pl' ? 'Switch to English' : 'Przełącz na polski';
      button.setAttribute('aria-label', button.title);
    }
  }

  function start() {
    show();
    root.style.visibility = '';
    for (const button of document.querySelectorAll('.lang')) {
      button.addEventListener('click', () => {
        lang = lang === 'pl' ? 'en' : 'pl';
        try { localStorage.setItem('lang', lang); } catch { /* it lasts until the page closes */ }
        show();
      });
    }
    new MutationObserver(changes => {
      for (const change of changes) {
        if (change.type === 'characterData') translateText(change.target);
        else if (change.type === 'attributes') translateAttribute(change.target, change.attributeName);
        else change.addedNodes.forEach(translateTree);
      }
    }).observe(root, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ATTRIBUTES });
  }

  // Avoids a flash of the other language while the page loads
  if (lang !== source) root.style.visibility = 'hidden';
  document.addEventListener('DOMContentLoaded', start);

  return { t, get lang() { return lang; } };
})();
