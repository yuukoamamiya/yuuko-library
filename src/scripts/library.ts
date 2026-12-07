import { compareByUploadDate, indexEntry, matches, normalizeQuery, type IndexedEntry, type SearchEntry } from '../lib/search';
import { categoryLabel } from '../lib/categories';
import { loadSearchIndex } from '../lib/search-index';

type SortValue = 'uploaded' | 'default' | 'title' | 'author';
const SORT_VALUES: SortValue[] = ['uploaded', 'default', 'title', 'author'];
const zhCollator = new Intl.Collator('zh-CN');

function init() {
  const search = document.querySelector<HTMLInputElement>('#book-search')!;
  const tag = document.querySelector<HTMLInputElement>('#tag-filter')!;
  const sort = document.querySelector<HTMLSelectElement>('#sort-order')!;
  const form = document.querySelector<HTMLFormElement>('.search-toolbar')!;
  const grid = document.querySelector<HTMLElement>('#book-grid')!;
  const emptyState = document.querySelector<HTMLElement>('#empty-state')!;
  const emptyReset = document.querySelector<HTMLButtonElement>('#empty-reset')!;
  const cards = new Map([...grid.querySelectorAll<HTMLElement>('[data-book-id]')].map(card => [card.dataset.bookId!, card]));
  const buttons = document.querySelectorAll<HTMLButtonElement>('[data-category]');
  const count = document.querySelector<HTMLElement>('#result-count')!;
  const reset = document.querySelector<HTMLButtonElement>('#reset-filters')!;
  const initialCountText = count.textContent ?? '';
  let entries: IndexedEntry[] = [];
  let updatedOrder = new Map<string, number>();
  let ordered: IndexedEntry[] | null = null;
  let orderedBy: SortValue = 'uploaded';
  let currentCategory = '';
  let inputTimer: number | undefined;
  let lastUrl = `${location.pathname}${location.search}`;
  let loaded = false;
  let loadingPromise: Promise<void> | null = null;
  const retry = document.createElement('button');
  retry.type = 'button'; retry.textContent = '重试'; retry.hidden = true;
  retry.addEventListener('click', () => { void ensureLoaded(); });
  count.after(retry);
  fromUrl(true);

  function hasActiveStateFromUrl(): boolean {
    return Boolean(search.value.trim() || tag.value.trim() || currentCategory || sortValue() !== 'uploaded');
  }

  function updateCategoryButtons() {
    buttons.forEach(button => {
      const active = button.dataset.category === currentCategory;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
    });
  }

  function fromUrl(preserveTypedInput = false) {
    const params = new URLSearchParams(location.search);
    search.value = params.get('q') ?? (preserveTypedInput ? search.value : '');
    currentCategory = params.get('category') ?? '';
    tag.value = params.get('subject') ?? '';
    const requested = params.get('sort') ?? '';
    sort.value = SORT_VALUES.includes(requested as SortValue) ? requested : 'uploaded';
    updateCategoryButtons();
    lastUrl = `${location.pathname}${location.search}`;
  }

  function sortValue(): SortValue {
    return SORT_VALUES.includes(sort.value as SortValue) ? sort.value as SortValue : 'uploaded';
  }

  function compareAuthors(a: SearchEntry, b: SearchEntry): number {
    const first = a.authors.join(' ');
    const second = b.authors.join(' ');
    if (!first && second) return 1;
    if (first && !second) return -1;
    return zhCollator.compare(first, second) || zhCollator.compare(a.title, b.title) || a.id.localeCompare(b.id);
  }

  function orderedEntries(): IndexedEntry[] {
    const value = sortValue();
    if (ordered && orderedBy === value) return ordered;
    const comparator: (a: SearchEntry, b: SearchEntry) => number = value === 'uploaded' ? compareByUploadDate
      : value === 'title' ? (a, b) => zhCollator.compare(a.title, b.title) || a.id.localeCompare(b.id)
        : value === 'author' ? compareAuthors
          : (a, b) => (updatedOrder.get(a.id) ?? 0) - (updatedOrder.get(b.id) ?? 0);
    ordered = [...entries].sort(comparator);
    orderedBy = value;
    return ordered;
  }

  function syncUrl() {
    const url = new URL(location.href);
    for (const [key, value] of [['q', search.value], ['subject', tag.value.trim()], ['category', currentCategory], ['sort', sortValue() === 'uploaded' ? '' : sortValue()]]) {
      if (value) url.searchParams.set(key, value); else url.searchParams.delete(key);
    }
    const next = `${url.pathname}${url.search}`;
    if (next === lastUrl) return;
    history.replaceState(null, '', url);
    lastUrl = next;
  }

  function render(updateUrl = true) {
    if (!loaded) return;
    const query = normalizeQuery(search.value);
    const subject = tag.value.trim();
    const category = currentCategory;
    const previousOrder = orderedBy;
    const list = orderedEntries();
    if (previousOrder !== orderedBy) {
      // Sorting is the only reason to move nodes; batch into one fragment insertion.
      const fragment = document.createDocumentFragment();
      for (const entry of list) { const card = cards.get(entry.id); if (card) fragment.append(card); }
      grid.append(fragment);
    }
    let total = 0;
    for (const entry of list) {
      const card = cards.get(entry.id); if (!card) continue;
      const visible = matches(entry, query, subject, category);
      card.hidden = !visible; if (visible) total++;
    }
    count.textContent = search.value.trim() || subject || category
      ? `找到 ${total} 本书籍${category ? ` · ${categoryLabel(category)}` : ''}${subject ? ` · ${subject}` : ''}`
      : (initialCountText || `共 ${total} 本书籍`);
    emptyState.hidden = total !== 0 || entries.length === 0;
    reset.hidden = !search.value.trim() && !subject && !category && sortValue() === 'uploaded';
    updateCategoryButtons();
    if (updateUrl) syncUrl();
  }

  function clear() {
    window.clearTimeout(inputTimer);
    search.value = ''; currentCategory = ''; tag.value = ''; sort.value = 'uploaded';
    updateCategoryButtons();
    if (loaded) render();
    else { syncUrl(); reset.hidden = true; emptyState.hidden = true; }
  }

  const scheduleRender = () => {
    window.clearTimeout(inputTimer);
    inputTimer = window.setTimeout(() => {
      inputTimer = undefined;
      if (loaded) render();
      else void ensureLoaded(true);
    }, 120);
  };

  function ensureLoaded(showLoading = false): Promise<void> {
    if (loaded) return Promise.resolve();
    if (loadingPromise) return loadingPromise;
    retry.hidden = true;
    if (showLoading) count.textContent = '正在加载搜索索引…';
    loadingPromise = (async () => {
      try {
        const index = await loadSearchIndex();
        entries = index.map(indexEntry);
        updatedOrder = new Map(entries.map((entry, position) => [entry.id, position]));
        loaded = true;
        if (hasActiveStateFromUrl() || showLoading) render();
      } catch {
        if (showLoading || hasActiveStateFromUrl()) {
          count.textContent = '搜索暂不可用，仍可浏览全部书籍。';
          retry.hidden = false;
        }
      } finally {
        loadingPromise = null;
      }
    })();
    return loadingPromise;
  }

  search.addEventListener('focus', () => { void ensureLoaded(); });
  tag.addEventListener('focus', () => { void ensureLoaded(); });
  search.addEventListener('input', scheduleRender);
  tag.addEventListener('input', scheduleRender);
  sort.addEventListener('change', () => { if (loaded) render(); else void ensureLoaded(true); });
  form.addEventListener('submit', event => {
    event.preventDefault();
    window.clearTimeout(inputTimer);
    if (loaded) render(); else void ensureLoaded(true);
  });
  buttons.forEach(button => button.addEventListener('click', () => {
    currentCategory = button.dataset.category ?? '';
    updateCategoryButtons();
    if (loaded) render(); else void ensureLoaded(true);
  }));
  reset.addEventListener('click', clear);
  emptyReset.addEventListener('click', clear);
  window.addEventListener('popstate', () => {
    fromUrl();
    if (loaded) render(false);
    else if (hasActiveStateFromUrl()) void ensureLoaded(true);
  });
  document.addEventListener('keydown', event => {
    const target = event.target;
    const isEditable = target instanceof HTMLElement
      && (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable);
    if (event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey && !isEditable) {
      event.preventDefault(); search.focus();
    }
  });

  const idle = (window as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number }).requestIdleCallback;
  if (hasActiveStateFromUrl()) {
    void ensureLoaded(true);
  } else if (typeof idle === 'function') {
    idle(() => { void ensureLoaded(false); }, { timeout: 2500 });
  } else {
    window.setTimeout(() => { void ensureLoaded(false); }, 1500);
  }
}
init();
