// The same small set of stroke icons is used across the browser and the editors.
const paths = {
  movies: '<rect x="2.5" y="3" width="19" height="18" rx="2.5"/><path d="M7.5 3v18m9-18v18M3 9h4m10 0h4M3 15h4m10 0h4M8 12h8"/>',
  tv: '<rect x="2" y="6" width="20" height="15" rx="3"/><path d="m8 2 4 4 4-4"/>',
  queue: '<rect x="7" y="3" width="14" height="14" rx="2.5"/><path d="M3 7v11a3 3 0 0 0 3 3h11M11 8h6m-6 4h4"/>',
  settings: '<path d="m9.5 2-.7 2.4-2.1 1.2-2.4-.5-2.4 4.1 1.7 1.9v2l-1.7 1.8L4.3 19l2.4-.5 2.1 1.1.7 2.4h5l.7-2.4 2.1-1.1 2.4.5 2.4-4.1-1.7-1.8v-2l1.7-1.9-2.4-4.1-2.4.5-2.1-1.2-.7-2.4Z"/><circle cx="12" cy="12" r="3.5"/>',
  search: '<circle cx="10.5" cy="10.5" r="7.5"/><path d="m16 16 5 5"/>',
  plus: '<path d="M5 12h14M12 5v14"/>',
  filters: '<path d="M3 7h3m5 0h10M3 17h10m5 0h3"/><circle cx="8.5" cy="7" r="2.5"/><circle cx="15.5" cy="17" r="2.5"/>',
  sort: '<path d="m3 7 4-4 4 4M7 3v17m6-3 4 4 4-4m-4 4V4"/>',
  alphabetical: '<path d="M5 3v17m-3-3 3 3 3-3m4-7 3-7h2l3 7m-6.8-2.5h5.6M13 14h7l-7 7h7"/>',
  calendar: '<rect x="3" y="5" width="18" height="16" rx="3"/><path d="M7.5 3v4m9-4v4M3 10h18M8 14h1m3 0h1m3 0h.1M8 17.5h1m3 0h1"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  grid: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
  list: '<path d="M8 5h13M8 12h13M8 19h13M3 5h.5M3 12h.5M3 19h.5"/>',
  check: '<path d="m5 12 4 4L19 6"/>',
  verified: '<circle cx="12" cy="12" r="9.5"/><path d="m8 12 2.6 2.6L16 9"/>',
  more: '<g fill="currentColor" stroke="none"><circle cx="4.5" cy="12" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="19.5" cy="12" r="1.7"/></g>',
  close: '<path d="m6 6 12 12M6 18 18 6"/>',
  hide: '<path d="m3 3 18 18M10 5.2c5-1.1 9.5 2 12 6.8-.6 1.3-1.5 2.5-2.5 3.5m-2.7 2.2C11 21 5 17.8 2 12c.9-2 2.3-3.7 4.3-5.2M10 10a3 3 0 0 0 4 4"/>',
  edit: '<path d="m15 5 4 4M4 20l5-1L21 7a2.8 2.8 0 0 0-4-4L5 15Zm10 0h7"/>',
  artwork: '<rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 14-5-4-11 10"/>',
  selected: '<rect x="3" y="3" width="18" height="18" rx="3"/><path d="m7.5 12 3 3 6-6"/>',
  back: '<path d="M20 12H4m7-7-7 7 7 7"/>',
  next: '<path d="M4 12h16m-7-7 7 7-7 7"/>',
  library: '<path d="M4 4v16M9 4v16m5-15 6 14"/>',
  discover: '<circle cx="12" cy="12" r="9.5"/><path d="m16 8-2.6 5.4L8 16l2.6-5.4Z"/>',
  external: '<path d="M14 3h7v7m0-7L10 14m9 0v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h5"/>',
  health: '<path d="M2 12h5l3-9 4 18 3-9h5"/>',
};
export function icon(name) {
  const shape = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  shape.setAttribute('viewBox', '0 0 24 24');
  shape.setAttribute('class', 'icon');
  shape.setAttribute('aria-hidden', 'true');
  shape.innerHTML = paths[name];
  return shape;
}

document.querySelector('.top').innerHTML = `
  <div class="top-inner">
    <a href="/movies" class="brand"><img width="34" height="34" src="/mark.svg" alt="">Silo Franchises</a>
    <nav aria-label="Franchise pages">
      <a href="/movies" id="movies-page" data-icon="movies">Movies</a>
      <a href="/tv" id="tv-page" data-icon="tv">TV shows</a>
      <a href="/bulk/movies" id="bulk-page" data-icon="queue">Bulk queue <span id="nav-queue-count" hidden></span></a>
    </nav>
    <div class="utilities">
      <span class="preview-label" title="Sample library data. Changes stay in this local preview.">Local preview</span>
      <a href="/settings" id="settings-page" data-icon="settings" aria-label="Settings"><span>Settings</span></a>
    </div>
  </div>`;
for (const node of document.querySelectorAll('[data-icon]')) node.prepend(icon(node.dataset.icon));

// Only one options menu should obscure the artwork at a time.
export function closeMenus(except) {
  for (const menu of document.querySelectorAll('.dropdown[open]')) {
    if (menu !== except) menu.open = false;
  }
}
document.addEventListener('click', event => closeMenus(event.target.closest('.dropdown')));
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  const open = document.querySelector('.dropdown[open]');
  if (open) {
    closeMenus();
    open.querySelector('summary').focus();
  }
});
document.addEventListener('focusin', event => closeMenus(event.target.closest('.dropdown')));
