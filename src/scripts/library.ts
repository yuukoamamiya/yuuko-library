import { buildHaystack, compareByUploadDate, matches, normalizeQuery, type IndexedEntry, type SearchEntry } from '../lib/search';
import { categoryLabel } from '../lib/categories';
import { loadSearchIndex } from '../lib/search-index';

type SortValue = 'uploaded' | 'default' | 'title' | 'author';
const SORT_VALUES: SortValue[] = ['uploaded', 'default', 'title', 'author'];

async function init() {
  const search = document.querySelector<HTMLInputElement>('#book-search')!;
  const select = document.querySelector<HTMLSelectElement>('#category-select')!;
  const tag = document.querySelector<HTMLInputElement>('#tag-filter')!;
  const sort = document.querySelector<HTMLSelectElement>('#sort-order')!;
  const form = document.querySelector<HTMLFormElement>('.search-toolbar')!;
  const grid = document.querySelector<HTMLElement>('#book-grid')!;
  const cards = new Map([...grid.querySelectorAll<HTMLElement>('[data-book-id]')].map(card => [card.dataset.bookId!, card]));
  const buttons = document.querySelectorAll<HTMLButtonElement>('[data-category]');
  const count = document.querySelector<HTMLElement>('#result-count')!;
  const reset = document.querySelector<HTMLButtonElement>('#reset-filters')!;
  let entries: IndexedEntry[] = [];
  let originalOrder = new Map<string, number>();
  let ordered: IndexedEntry[] | null = null;
  let orderedBy: SortValue | null = null;
  let inputTimer: number | undefined;
  let lastUrl = `${location.pathname}${location.search}`;
  let loaded = false;
  const retry = document.createElement('button');
  retry.type = 'button'; retry.textContent = '重试'; retry.hidden = true;
  retry.addEventListener('click', () => { void loadIndex(); });
  count.after(retry);
  fromUrl(true);

  function fromUrl(preserveTypedInput = false) {
    const params = new URLSearchParams(location.search);
    search.value = params.get('q') ?? (preserveTypedInput ? search.value : '');
    select.value = params.get('category') ?? '';
    tag.value = params.get('subject') ?? '';
    const requested = params.get('sort') ?? '';
    sort.value = SORT_VALUES.includes(requested as SortValue) ? requested : 'uploaded';
  }

  function sortValue(): SortValue {
    return SORT_VALUES.includes(sort.value as SortValue) ? sort.value as SortValue : 'uploaded';
  }

  function orderedEntries(): IndexedEntry[] {
    const value = sortValue();
    if (ordered && orderedBy === value) return ordered;
    const comparator: (a: SearchEntry, b: SearchEntry) => number = value === 'uploaded' ? compareByUploadDate
      : value === 'title' ? (a, b) => a.title.localeCompare(b.title, 'zh-CN')
        : value === 'author' ? (a, b) => a.authors.join(' ').localeCompare(b.authors.join(' '), 'zh-CN')
          : (a, b) => (originalOrder.get(a.id) ?? 0) - (originalOrder.get(b.id) ?? 0);
    ordered = [...entries].sort(comparator);
    orderedBy = value;
    return ordered;
  }

  function syncUrl() {
    const url = new URL(location.href);
    for (const [key, value] of [['q', search.value], ['subject', tag.value.trim()], ['category', select.value], ['sort', sortValue() === 'uploaded' ? '' : sortValue()]]) {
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
    const category = select.value;
    const previousOrder = orderedBy;
    const list = orderedEntries();
    if (previousOrder !== orderedBy) {
      // Sorting is the only reason to move nodes; filtering just toggles hidden.
      for (const entry of list) { const card = cards.get(entry.id); if (card) grid.append(card); }
    }
    let total = 0;
    for (const entry of list) {
      const card = cards.get(entry.id); if (!card) continue;
      const visible = matches(entry, query, subject, category);
      card.hidden = !visible; if (visible) total++;
    }
    count.textContent = search.value.trim() || subject || category ? `找到 ${total} 本书籍${category ? ` · ${categoryLabel(category)}` : ''}${subject ? ` · ${subject}` : ''}` : `共 ${total} 本书籍`;
    document.querySelector<HTMLElement>('#empty-state')!.hidden = total !== 0 || entries.length === 0;
    reset.hidden = !search.value.trim() && !subject && !category && sortValue() === 'uploaded';
    buttons.forEach(button => { const active = button.dataset.category === category;
      button.classList.toggle('active', active); button.setAttribute('aria-pressed', String(active)); });
    if (updateUrl) syncUrl();
  }

  function clear() {
    window.clearTimeout(inputTimer);
    search.value = ''; select.value = ''; tag.value = ''; sort.value = 'uploaded'; render();
  }

  const scheduleRender = () => {
    window.clearTimeout(inputTimer);
    inputTimer = window.setTimeout(() => { inputTimer = undefined; render(); }, 120);
  };
  search.addEventListener('input', scheduleRender);
  tag.addEventListener('input', scheduleRender);
  select.addEventListener('change', () => render()); sort.addEventListener('change', () => render());
  form.addEventListener('submit', event => { event.preventDefault(); window.clearTimeout(inputTimer); render(); });
  buttons.forEach(button => button.addEventListener('click', () => { select.value = button.dataset.category!; render(); }));
  reset.addEventListener('click', clear); document.querySelector('#empty-reset')!.addEventListener('click', clear);
  window.addEventListener('popstate', () => { fromUrl(); render(false); });
  document.addEventListener('keydown', event => {
    if (event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey && !['INPUT', 'TEXTAREA', 'SELECT'].includes((event.target as HTMLElement).tagName)) {
      event.preventDefault(); search.focus();
    }
  });
  async function loadIndex() {
    retry.hidden = true;
    count.textContent = '正在加载搜索索引…';
    select.disabled = true; tag.disabled = true; sort.disabled = true; reset.disabled = true;
    buttons.forEach(button => { button.disabled = true; });
    try {
      const index = await loadSearchIndex();
      entries = index.map(entry => ({ ...entry, haystack: buildHaystack(entry) }));
      originalOrder = new Map(entries.map((entry, position) => [entry.id, position]));
      loaded = true;
      select.disabled = false; tag.disabled = false; sort.disabled = false; reset.disabled = false;
      buttons.forEach(button => { button.disabled = false; });
      render();
    } catch {
      count.textContent = '搜索暂不可用，仍可浏览全部书籍。';
      retry.hidden = false;
    }
  }
  void loadIndex();
}
init();
