import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { allowedFranchiseTitle, AppError, galleryUrl, normalize, posterSources, providers } from './providers.mjs';
import { collectionLibraryIds, eligibleCollection, imageType, libraryKind, matchMembers, previewKind, selectedLibraryKind,
  siloClient, updateSortExclusions } from './silo.mjs';
import { downloadPublicArtwork, publicArtworkUrl } from './remote-artwork.mjs';
import { posterCache } from './poster-cache.mjs';
import { appState } from './app-state.mjs';
import { mdblistClient } from './mdblist.mjs';

const env = process.env;
const mdblist = mdblistClient(env.MDBLIST_API_KEY?.trim());
if (!env.APP_PASSWORD || env.APP_PASSWORD.length < 16) throw new Error('Set APP_PASSWORD to at least 16 characters.');
if (!env.SILO_URL) throw new Error('Set SILO_URL to your Silo server address.');
const username = env.APP_USER || 'admin';
const digest = (value) => createHash('sha256').update(value).digest();
const auth = digest(`${username}:${env.APP_PASSWORD}`);
const source = providers(env.TMDB_READ_TOKEN);
const state = await appState(env.POSTER_INDEX_DIR);
const posterIndex = await posterCache(posterSources, source.posterIndex, env.POSTER_INDEX_DIR);
void posterIndex.refresh();
setInterval(() => void posterIndex.refresh(), 30 * 60 * 1000).unref();
const silo = siloClient(env.SILO_URL, env.SILO_API_KEY, {
  requestKey: env.SILO_REQUEST_API_KEY, requestProfileId: env.SILO_REQUEST_PROFILE_ID,
});
const activeCollections = new Set();
async function lockCollection(id, run) {
  if (activeCollections.has(id)) throw new AppError(409, 'This collection is being updated. Try again shortly.');
  activeCollections.add(id);
  try { return await run(); }
  finally { activeCollections.delete(id); }
}

const terminalRequests = new Set(['available', 'failed', 'declined', 'cancelled', 'submission failed']);
async function refreshTracked(entry) {
  return lockCollection(entry.id, () => state.update('requests', entry.id, async (current) => {
    if (!current?.titles?.length) return current;
    const needsMembership = current.autoAdd && current.titles.some((item) =>
      !item.added && !['declined', 'cancelled', 'failed', 'submission failed'].includes(item.status));
    let membership;
    let catalog;
    if (needsMembership) {
      try {
        const { value } = await silo.getCollection(entry.id);
        const ids = publicCollection(value).libraryIds.filter((id) => current.libraryIds.includes(id));
        if (ids.length && value.collection_type === 'manual') {
          [membership, catalog] = await Promise.all([silo.collectionMemberIds(entry.id), silo.catalog(ids, current.kind)]);
        }
        delete current.autoAddError;
      } catch (error) { current.autoAddError = 'Could not check assigned libraries (HTTP ' + (error.status ?? 502) + ').'; }
    }
    const additions = [];
    for (const item of current.titles) {
      if (item.requestId && !terminalRequests.has(item.status)) {
        try {
          const value = await silo.mediaRequestStatus(item.requestId);
          item.status = value.state ?? value.status ?? item.status;
          delete item.statusError;
        } catch (error) { item.statusError = 'Status unavailable (HTTP ' + (error.status ?? 502) + ')'; }
      }
      if (!catalog || !membership || item.added || ['declined', 'cancelled', 'failed', 'submission failed'].includes(item.status)) continue;
      const exact = catalog.filter((media) => media.type === item.type && String(media.tmdb_id) === String(item.tmdb));
      if (exact.some((media) => membership.has(media.content_id))) item.added = true;
      else if (exact.length === 1) additions.push({ item, contentId: exact[0].content_id });
    }
    if (additions.length) {
      try {
        await silo.appendAvailable(entry.id, additions.map(({ contentId }) => contentId));
        for (const { item } of additions) item.added = true;
      } catch (error) { current.autoAddError = 'Could not add available titles (HTTP ' + (error.status ?? 502) + ').'; }
    }
    return current;
  }));
}
let trackingRunning = false;
async function refreshRequests() {
  if (trackingRunning) return;
  trackingRunning = true;
  try {
    for (const entry of await state.list('requests')) {
      if (!entry.titles.some((item) => (item.requestId && !terminalRequests.has(item.status)) ||
        (entry.autoAdd && !item.added && !['declined', 'cancelled', 'failed', 'submission failed'].includes(item.status)))) continue;
      try { await refreshTracked(entry); }
      catch (error) { if (error.status !== 409 && error.status !== 404) console.warn('Media tracking check failed', error.status ?? error.name); }
    }
  } catch (error) { console.warn('Could not read media tracking', error.code ?? error.name); }
  finally { trackingRunning = false; }
}
setInterval(() => void refreshRequests(), 5 * 60 * 1000).unref();
const publicCollection = (item) => ({
  id: item.id, title: item.title, description: item.description ?? '', sourceUrl: item.source_url,
  libraryIds: collectionLibraryIds(item),
  count: item.item_count, kind: item.collection_type,
  titleSort: item.sort_config?.field === 'title' && item.sort_config?.order === 'asc',
  browseable: allowedFranchiseTitle(item.title),
  hasPoster: Boolean(item.poster_url && !item.poster_is_collage),
  thumbnail: item.poster_url ? '/api/collection-poster?' + new URLSearchParams({
    id: item.id, v: digest(JSON.stringify([item.poster_url, item.updated_at])).toString('hex').slice(0, 16),
  }) : undefined,
  hasBackdrop: Boolean(item.backdrop_url),
  syncStatus: item.last_sync_status,
});
const assets = new Map(await Promise.all([
  ...['/', '/movies', '/tv', '/bulk', '/bulk/movies', '/bulk/tv', '/settings'].map((path) => [path, 'index.html', 'text/html']),
  ['/style.css', 'style.css', 'text/css'], ['/app.js', 'app.js', 'text/javascript'],
  ['/ui.js', 'ui.js', 'text/javascript'], ['/mark.svg', 'mark.svg', 'image/svg+xml'],
  ['/favicon.png', 'favicon.png', 'image/png'],
  ['/fonts/inter-latin.woff2', 'fonts/inter-latin.woff2', 'font/woff2'],
  ['/custom', 'custom.html', 'text/html'], ['/custom.js', 'custom.js', 'text/javascript'],
].map(async ([path, name, mime]) => [path, { body: await readFile(new URL('./public/' + name, import.meta.url)), mime }])));

function send(res, status, value, mime = 'application/json') {
  res.writeHead(status, { 'Content-Type': mime.startsWith('font/') || mime === 'image/png' ? mime : mime + '; charset=utf-8' });
  res.end(mime === 'application/json' ? JSON.stringify(value) : value);
}

function key(provider, id, kind) {
  if (typeof id === 'string' && ((provider === 'tmdb' && kind === 'movie' && /^\d{1,12}$/.test(id)) ||
    (provider === 'tvdb' && ['movie', 'series'].includes(kind) && /^[a-z0-9-]{1,140}$/.test(id)))) {
    return `${provider}:${id}:${kind}`;
  }
  throw new AppError(400, 'Choose a valid franchise.');
}

function page(query) {
  const number = Number(query.get('page') || 1);
  if (!Number.isInteger(number) || number < 1 || number > 500) throw new AppError(400, 'Invalid page.');
  return number;
}

function collectionId(id) {
  if (typeof id !== 'string' || !/^[\w-]{1,120}$/.test(id)) throw new AppError(400, 'Invalid Silo collection ID.');
  return id;
}
function queueKind(kind) {
  if (kind !== 'movie' && kind !== 'series') throw new AppError(400, 'Choose movies or TV.');
  return kind;
}

const titles = new Intl.Collator('en', { sensitivity: 'base', numeric: true });
function filter(items, query, number, size, sort) {
  const normalized = normalize(query);
  const terms = normalized.split(' ').filter(Boolean);
  const hits = items.filter((item) => {
    const title = normalize(item.title);
    return terms.every((term) => title.includes(term));
  });
  if (sort === 'title-asc' || sort === 'title-desc') {
    const direction = sort === 'title-asc' ? 1 : -1;
    hits.sort((a, b) => direction * titles.compare(a.title, b.title));
  } else if (sort === 'popular') {
    hits.sort((a, b) => b.stars - a.stars || titles.compare(a.title, b.title));
  } else if (normalized) hits.sort((a, b) => Number(!normalize(a.title).startsWith(normalized)) -
    Number(!normalize(b.title).startsWith(normalized)));
  return { items: hits.slice((number - 1) * size, number * size), more: hits.length > number * size, total: hits.length };
}

async function body(req, maxLength = 32_768) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '') || req.headers['x-franchise-app'] !== '1' ||
    req.headers['sec-fetch-site'] === 'cross-site') throw new AppError(415, 'Use the app to submit JSON requests.');
  try {
    const chunks = [];
    let length = 0;
    for await (const chunk of req) {
      length += chunk.length;
      if (length > maxLength) throw new AppError(413, 'Request too large.');
      chunks.push(chunk);
    }
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
    return data;
  } catch (error) {
    throw error instanceof AppError ? error : new AppError(400, 'Invalid request body.');
  }
}

async function preview(data) {
  const id = key(data.provider, data.id, data.kind);
  const libraryIds = [...new Set(Array.isArray(data.libraryIds) ? data.libraryIds : [])];
  if (!libraryIds.length || libraryIds.length > 20 || libraryIds.some((id) => typeof id !== 'string' || !id || id.length > 100)) {
    throw new AppError(400, 'Select one or more Silo libraries.');
  }
  const [libraries, settings] = await Promise.all([silo.libraries(), state.get('settings', 'libraries')]);
  if (libraryIds.some((id) => !libraries.some((library) => library.id === id &&
    selectedLibraryKind(library, settings?.libraryIds) === data.kind))) {
    throw new AppError(400, 'A selected library is unavailable for this media type. Check library visibility in Settings and preview again.');
  }
  const [detail, catalog] = await Promise.all([source.details(id), silo.catalog(libraryIds, data.kind)]);
  const libraryNames = new Map(libraries.map(({ id, name }) => [id, name]));
  const overrides = data.overrides ?? {};
  if (typeof overrides !== 'object' || Array.isArray(overrides) || Object.keys(overrides).length > detail.members.length ||
    Object.keys(overrides).some((index) => !/^(0|[1-9]\d*)$/.test(index) || Number(index) >= detail.members.length)) {
    throw new AppError(400, 'Invalid manual matches.');
  }
  if (data.sync === true && Object.keys(overrides).length) throw new AppError(400, 'Manual matches require a manual collection.');
  const byId = new Map(catalog.map((item) => [item.content_id, item]));
  const matches = matchMembers(detail.members, catalog).map((item, index) => {
    if (!Object.hasOwn(overrides, index)) return item;
    const match = byId.get(overrides[index]);
    if (!match) throw new AppError(409, 'A manually matched title is no longer in the selected libraries.');
    return { ...item, match, basis: 'Manual match', libraryIds: match.previewLibraryIds };
  });
  return { detail, libraryIds, libraryNames, matches, catalog };
}

function posterUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) throw new AppError(400, 'Enter a direct public HTTPS poster URL.');
  return publicArtworkUrl(value.trim()).href;
}

async function selectedPoster(data, required = false) {
  if (data.posterUrl != null) {
    if (data.posterId != null) throw new AppError(400, 'Choose either a gallery poster or a poster URL.');
    return { image: posterUrl(data.posterUrl), custom: true };
  }
  if (data.posterId != null) {
    if (typeof data.posterId !== 'string' || !/^\d{1,15}$/.test(data.posterId)) throw new AppError(400, 'Invalid poster.');
    if (!posterSources.includes(data.posterCreator)) throw new AppError(400, 'Choose a configured poster source.');
    const poster = posterIndex.get(data.posterCreator)?.find((item) => item.id === data.posterId)
      ?? await source.posterById(data.posterId, data.posterCreator);
    if (!poster) throw new AppError(404, 'That poster is unavailable in the selected ThePosterDB gallery.');
    return poster;
  }
  if (required) throw new AppError(400, 'Choose a poster or enter a poster URL.');
}

async function customCatalog(ids, libraries) {
  const libraryIds = [...new Set(ids)];
  if (libraryIds.some((id) => typeof id !== 'string' || !id)) {
    throw new AppError(400, 'Select enabled movie or TV libraries.');
  }
  libraries ??= await silo.libraries();
  const groups = { movie: [], series: [] };
  for (const id of libraryIds) {
    const library = libraries.find((item) => item.id === id);
    const kind = library && libraryKind(library);
    if (!kind) throw new AppError(400, 'Choose enabled movie or TV libraries.');
    groups[kind].push(id);
  }
  const catalogs = await Promise.all(Object.entries(groups).map(([kind, ids]) => silo.catalog(ids, kind)));
  return { libraryIds, items: catalogs.flat() };
}

const customTitle = (item) => ({
  id: item.content_id, title: item.title, year: item.year, type: item.type, libraryIds: item.previewLibraryIds,
});

async function matchMdbList(ids) {
  const members = (await Promise.all(ids.map((id) => mdblist.members(id)))).flat();
  const libraries = (await silo.libraries()).filter(libraryKind);
  const { items } = await customCatalog(libraries.map((library) => library.id), libraries);
  const matches = new Map();
  const found = new Set();
  for (const library of libraries) {
    const inventory = items.filter((item) => item.previewLibraryIds.includes(library.id));
    matchMembers(members, inventory).forEach(({ match }, index) => {
      if (!match) return;
      found.add(index);
      const existing = matches.get(match.content_id);
      if (existing) existing.libraryIds.push(library.id);
      else matches.set(match.content_id, { ...customTitle(match), libraryIds: [library.id], index });
    });
  }
  const ordered = [...matches.values()].sort((a, b) => a.index - b.index);
  return {
    items: ordered.map(({ index, ...item }) => item),
    libraryIds: [...new Set(ordered.flatMap((item) => item.libraryIds))],
    matched: found.size,
    total: members.length,
  };
}

const mdbMatches = new Map();
function mdbMatchJob(ids, polling) {
  const key = ids.join(',');
  const now = Date.now();
  for (const [id, job] of mdbMatches) {
    if (job.expires <= now) mdbMatches.delete(id);
  }
  const previous = mdbMatches.get(key);
  if (polling || (previous && !previous.error)) {
    if (!previous) throw new AppError(410, 'The list preview expired. Choose Use list again.');
    return previous;
  }
  if (mdbMatches.size >= 32 || [...mdbMatches.values()].filter((job) => job.pending).length >= 4) {
    throw new AppError(429, 'Other lists are being matched. Try again shortly.');
  }
  const job = { pending: true, expires: Infinity };
  mdbMatches.set(key, job);
  void matchMdbList(ids).then((result) => {
    job.result = result;
  }, (error) => {
    job.error = error;
  }).finally(() => {
    job.pending = false;
    job.expires = Date.now() + 120_000;
  });
  return job;
}

async function selectedBackdrop(data) {
  if (data.kind === 'series' && data.backdropUrl != null) {
    if (typeof data.backdropUrl !== 'string' || data.backdropUrl.length > 2048) throw new AppError(400, 'Enter a direct public HTTPS image URL.');
    if (data.backdropUrl.trim()) return { backdrop: publicArtworkUrl(data.backdropUrl.trim()).href, customBackdrop: true };
  }
  if (data.kind === 'movie' && data.backdropPath != null) {
    if (typeof data.backdropPath !== 'string') throw new AppError(400, 'Choose a backdrop from this franchise.');
    const franchise = key(data.provider, data.id, data.kind);
    const option = (await source.backdrops(franchise)).items.find((item) => item.path === data.backdropPath);
    if (!option) throw new AppError(400, 'Choose a backdrop from this franchise.');
    return { backdrop: option.image };
  }
  return {};
}

function localizedItem(item, titles, language) {
  if (language === 'original') return allowedFranchiseTitle(item.title) ? item : null;
  const code = language === 'en-nl' ? (titles.en ? 'en' : 'nl') : language;
  return titles[code] ? { ...item, originalTitle: item.title, title: titles[code], titleLanguage: code } : null;
}

// Build each exact-title index just once per gallery snapshot. A gallery refresh
// replaces its array and the old lookup can be garbage-collected with it.
const galleryLookups = new WeakMap();
function withThumbnails(page) {
  if (page.items.every((item) => item.thumbnail)) return page;
  const galleries = posterSources.map((creator) => posterIndex.get(creator)).filter(Boolean).map((items) => {
    if (!galleryLookups.has(items)) {
      const byTitle = new Map();
      for (const poster of items) {
        if (typeof poster?.title !== 'string' || typeof poster.image !== 'string') continue;
        const key = normalize(poster.title);
        if (key && !byTitle.has(key)) byTitle.set(key, poster.image);
      }
      galleryLookups.set(items, byTitle);
    }
    return galleryLookups.get(items);
  });
  return { ...page, items: page.items.map((item) => {
    if (item.thumbnail) return item;
    for (const title of [item.title, item.originalTitle].filter(Boolean)) {
      const key = normalize(title);
      for (const gallery of galleries) {
        const thumbnail = gallery.get(key);
        if (thumbnail) return { ...item, thumbnail };
      }
    }
    return item;
  }) };
}

async function browseCandidates(candidates, cursor, load) {
  const size = 18;
  const matches = [];
  let next = cursor;
  const end = Math.min(candidates.length, cursor + 48);
  while (next < end && matches.length < size) {
    const batch = await Promise.all(candidates.slice(next, Math.min(end, next + 5)).map(async (item) => {
      try {
        return await load(item);
      } catch (error) {
        if (error.status === 404) return null;
        throw error;
      }
    }));
    for (const item of batch) {
      next++;
      if (item) matches.push(item);
      if (matches.length === size) break;
    }
  }
  return { items: matches, more: next < candidates.length, next };
}

createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' blob: https://images.theposterdb.com https://image.tmdb.org; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/health' && req.method === 'GET') return send(res, 200, { ok: true });
    const provided = req.headers.authorization?.match(/^Basic (\S+)$/i)?.[1] ?? '';
    if (!timingSafeEqual(digest(Buffer.from(provided, 'base64')), auth)) {
      res.setHeader('WWW-Authenticate', 'Basic realm="Silo Franchises", charset="UTF-8"');
      return send(res, 401, { error: 'Sign in with the app credentials.' });
    }
    const input = url.searchParams;
    const path = url.pathname;
    if (req.method === 'GET') {
      if (assets.has(path)) {
        const asset = assets.get(path);
        return send(res, 200, asset.body, asset.mime);
      }
      if (path === '/api/libraries') return send(res, 200, (await silo.libraries())
        .map((library) => ({ id: library.id, name: library.name, type: library.type,
          mediaKind: libraryKind(library), previewKind: previewKind(library) })));
      if (path === '/api/settings') return send(res, 200, await state.get('settings', 'libraries') ?? { libraryIds: null });
      if (path === '/api/mdblist-search') {
        const query = input.get('q')?.trim();
        if (!query || query.length > 150) throw new AppError(400, 'Enter an MDBList list name.');
        return send(res, 200, await mdblist.search(query));
      }
      if (path === '/api/mdblist-matches') {
        const ids = [...new Set(input.getAll('id'))];
        if (!ids.length || ids.length > 40 || ids.some((id) => !/^[1-9]\d{0,14}$/.test(id))) {
          throw new AppError(400, 'Choose an MDBList search result.');
        }
        const job = mdbMatchJob(ids, input.get('poll') === '1');
        if (job.pending) return send(res, 202, { pending: true });
        if (job.error) throw job.error;
        return send(res, 200, job.result);
      }
      if (path === '/api/custom-titles') {
        const query = input.get('q')?.trim().toLowerCase();
        if (!query || query.length > 150) throw new AppError(400, 'Enter a title to search for.');
        if (!input.getAll('library').length) throw new AppError(400, 'Select at least one library.');
        const { items } = await customCatalog(input.getAll('library'));
        const matches = items.filter((item) => item.title?.toLowerCase().includes(query));
        matches.sort((a, b) => a.title.localeCompare(b.title) || (a.year ?? 0) - (b.year ?? 0));
        return send(res, 200, { total: matches.length, items: matches.slice(0, 50).map(customTitle) });
      }
      if (path === '/api/collections') return send(res, 200, (await silo.collections()).map(publicCollection));
      if (path === '/api/collection-poster') {
        const { image, mime } = await silo.collectionPoster(collectionId(input.get('id')));
        res.writeHead(200, { 'Content-Type': mime, 'Content-Length': image.length,
          'Cache-Control': 'private, max-age=120', 'Cross-Origin-Resource-Policy': 'same-origin' });
        return res.end(image);
      }
      if (path === '/api/collection-sort-exclusions') {
        return send(res, 200, await state.get('settings', 'collection-sort-exclusions') ?? []);
      }
      if (path === '/api/drafts') return send(res, 200, await state.get('drafts', queueKind(input.get('kind'))) ?? { revision: 0 });
      if (path === '/api/hidden-franchises') return send(res, 200, await state.get('hidden', queueKind(input.get('kind'))) ?? []);
      if (path === '/api/collection') {
        const id = collectionId(input.get('id'));
        const [{ value, etag }, undo] = await Promise.all([silo.getCollection(id), state.get('undo', id)]);
        return send(res, 200, { ...publicCollection(value), etag, canUndo: Boolean(undo?.[0]?.after === etag) });
      }
      if (path === '/api/collection-health') {
        const id = collectionId(input.get('id'));
        const kind = input.get('kind');
        const { value } = await silo.getCollection(id);
        const collection = publicCollection(value);
        const tracked = await state.get('requests', id);
        const requestInfo = { requests: (tracked?.titles ?? []).map((item) => ({
          ...item, url: new URL('/requests/' + item.type + '/' + item.tmdb,
            env.SILO_URL).href,
        })), autoAdd: tracked?.autoAdd ?? false, autoAddError: tracked?.autoAddError, canAutoAdd: collection.kind === 'manual',
          requestQueueUrl: new URL('/admin/requests', env.SILO_URL).href };
        const sourceUrl = collection.sourceUrl ?? '';
        const movie = sourceUrl.match(/^(?:tmdb:\/\/collection\/|https:\/\/(?:www\.)?themoviedb\.org\/collection\/)(\d+)(?:-[\w-]+)?\/?$/);
        const tvdb = sourceUrl.match(/^https:\/\/(?:www\.)?thetvdb\.com\/lists\/([a-z0-9-]+)\/?$/);
        const [libraries, settings] = await Promise.all([silo.libraries(), state.get('settings', 'libraries')]);
        const libraryIds = libraries.filter((lib) =>
          collection.libraryIds.includes(lib.id) && selectedLibraryKind(lib, settings?.libraryIds) === kind).map((lib) => lib.id);
        if (collection.kind !== 'manual' || (!movie && !tvdb) || (movie && kind !== 'movie') || !libraryIds.length) {
          return send(res, 200, { ...requestInfo, checked: false, reason: 'Membership check requires a manual collection with a linked franchise and an eligible library.' });
        }
        try {
          const { matches } = await preview({ kind, libraryIds, provider: movie ? 'tmdb' : 'tvdb', id: (movie ?? tvdb)[1] });
          const members = await silo.collectionMemberIds(id);
          const title = (item) => item.title + (item.year ? ' (' + item.year + ')' : '');
          return send(res, 200, { ...requestInfo, checked: true,
            missing: matches.filter((item) => !item.match && item.basis === 'Missing').map(title),
            ambiguous: matches.filter((item) => !item.match && item.basis !== 'Missing').map(title),
            available: matches.filter((item) => item.match && !members.has(item.match.content_id)).map(title),
          });
        } catch (error) {
          if (!tracked || !(error instanceof AppError)) throw error;
          return send(res, 200, { ...requestInfo, checked: false, reason: error.message });
        }
      }
      if (path === '/api/franchises') {
        const query = (input.get('q') ?? '').slice(0, 150);
        const provider = input.get('provider');
        const kind = input.get('kind');
        const sort = input.get('sort');
        const number = page(input);
        const cursor = Number(input.get('cursor') || 0);
        const language = input.get('language') || 'original';
        if (!['en-nl', 'en', 'nl', 'original'].includes(language) || !Number.isSafeInteger(cursor) || cursor < 0) {
          throw new AppError(400, 'Choose a valid title language and result page.');
        }
        if (provider === 'tvdb' && ['movie', 'series'].includes(kind)) {
          const candidates = filter(await source.tvIndex(), query, 1, Number.MAX_SAFE_INTEGER, sort).items;
          const result = await browseCandidates(candidates, cursor, async (item) => {
            const list = await source.tvList(item.id);
            const count = list.items.filter((member) => member.type === kind).length;
            return count ? localizedItem({ ...item, count }, list.titles, language) : null;
          });
          return send(res, 200, withThumbnails(result));
        }
        if (provider !== 'tmdb' || kind !== 'movie') throw new AppError(400, 'Choose a source for this media type.');
        const index = await source.movieIndex();
        if (language === 'original') {
          const result = filter(index.filter((item) => allowedFranchiseTitle(item.title)), query, number, 48, sort);
          return send(res, 200, withThumbnails(result));
        }
        const candidates = filter(index, query, 1, Number.MAX_SAFE_INTEGER, sort).items;
        const result = await browseCandidates(candidates, cursor, async (item) => {
          const { titles, count, years, thumbnail } = await source.movieListing(item.id);
          return localizedItem({ ...item, count, years, thumbnail: thumbnail || item.thumbnail }, titles, language);
        });
        return send(res, 200, withThumbnails(result));
      }
      if (path === '/api/detail') return send(res, 200, await source.details(key(input.get('provider'), input.get('id'), input.get('kind'))));
      if (path === '/api/metadata') return send(res, 200, await source.metadata(key(input.get('provider'), input.get('id'), input.get('kind'))));
      if (path === '/api/backdrops') {
        if (input.get('kind') !== 'movie') throw new AppError(400, 'TMDb backdrop choices are available for movie franchises.');
        return send(res, 200, await source.backdrops(key(input.get('provider'), input.get('id'), 'movie')));
      }
      if (path === '/api/poster-sources') return send(res, 200, posterSources);
      if (path === '/api/posters') {
        const number = page(input);
        const query = (input.get('q') ?? '').slice(0, 150).trim();
        const creator = input.get('creator') || 'all';
        if (creator !== 'all' && !posterSources.includes(creator)) throw new AppError(400, 'Choose a configured poster source.');
        const creators = creator === 'all' ? posterSources : [creator];
        const indexed = creators.map((name) => posterIndex.get(name));
        if (input.get('mode') !== 'live' && indexed.every(Boolean)) {
          const items = [...new Map(indexed.flat().map((item) => [item.id, item])).values()];
          res.setHeader('Cache-Control', 'private, max-age=120');
          return send(res, 200, { ...filter(items, query, number, 24), mode: 'index',
            gallery: creator === 'all' ? null : galleryUrl(creator) });
        }
        const full = input.get('full') === '1';
        const results = await Promise.allSettled(creators.map(async (name) =>
          query && full ? { items: await source.posterIndex(name) } : source.galleryPage(name, number)));
        const available = results.filter((result) => result.status === 'fulfilled').map((result) => result.value);
        if (!available.length) throw results[0].reason;
        const items = [...new Map(available.flatMap((result) => result.items).map((item) => [item.id, item])).values()];
        const more = available.some((item) => item.more);
        const result = query ? filter(items, query, full ? number : 1, full ? 24 : items.length) : { items, more };
        if (!full) result.more = more;
        const unavailable = creators.filter((_, index) => results[index].status === 'rejected');
        if (!unavailable.length) res.setHeader('Cache-Control', 'private, max-age=120');
        return send(res, 200, { ...result, unavailable, mode: 'live', gallery: creator === 'all' ? null : galleryUrl(creator) });
      }
    }
    if (req.method === 'POST' && path === '/api/drafts') {
      const { kind, revision, queue } = await body(req, 2_000_000);
      if (!queue || !Number.isInteger(revision) || !['selected', 'drafts', 'edits'].every((name) =>
        Array.isArray(queue[name]) && queue[name].length <= 300 &&
        queue[name].every((entry) => Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string' &&
          entry[1] && typeof entry[1] === 'object' && !Array.isArray(entry[1])))) throw new AppError(400, 'Invalid bulk queue.');
      const result = await state.update('drafts', queueKind(kind), (old) => {
        if ((old?.revision ?? 0) !== revision) throw new AppError(409, 'The saved queue changed on another device. Load it before saving.');
        return { revision: revision + 1, queue: { selected: queue.selected, drafts: queue.drafts, edits: queue.edits } };
      });
      return send(res, 200, { revision: result.revision });
    }
    if (req.method === 'POST' && path === '/api/settings') {
      const { libraryIds } = await body(req);
      if (!Array.isArray(libraryIds) || libraryIds.some((id) => typeof id !== 'string')) {
        throw new AppError(400, 'Choose valid library IDs.');
      }
      const libraries = (await silo.libraries()).filter((library) => libraryKind(library));
      const available = new Set(libraries.map(({ id }) => id));
      const selected = [...new Set(libraryIds)];
      if (selected.some((id) => !available.has(id))) throw new AppError(409, 'The library list changed. Refresh Settings and try again.');
      const result = await state.update('settings', 'libraries', () => ({ libraryIds: selected }));
      return send(res, 200, result);
    }
    if (req.method === 'POST' && path === '/api/hidden-franchises') {
      const data = await body(req);
      const kind = queueKind(data.kind);
      key(data.provider, data.id, kind);
      if (typeof data.hidden !== 'boolean' || typeof data.title !== 'string' || !data.title.trim() || data.title.length > 500) {
        throw new AppError(400, 'Choose a valid franchise to hide or restore.');
      }
      const rows = await state.update('hidden', kind, (older = []) => {
        const remaining = older.filter((item) => item.provider !== data.provider || item.id !== data.id);
        if (data.hidden) remaining.push({ provider: data.provider, id: data.id, title: data.title.trim() });
        return remaining;
      });
      return send(res, 200, rows);
    }
    if (req.method === 'POST' && path === '/api/auto-add') {
      const data = await body(req);
      const id = collectionId(data.collectionId);
      if (typeof data.enabled !== 'boolean') throw new AppError(400, 'Choose whether to auto-add requested titles.');
      const { value } = await silo.getCollection(id);
      if (value.collection_type !== 'manual') throw new AppError(422, 'Auto-add is for manual collections.');
      const result = await lockCollection(id, () => state.update('requests', id, (current) => {
        if (!current) throw new AppError(404, 'This collection has no tracked requests.');
        return { ...current, autoAdd: data.enabled, autoAddError: undefined };
      }));
      return send(res, 200, { enabled: result.autoAdd });
    }
    if (req.method === 'POST' && path === '/api/undo-edit') {
      const data = await body(req);
      const id = collectionId(data.collectionId);
      await lockCollection(id, async () => {
        const [entry, ...older] = await state.get('undo', id) ?? [];
        if (!entry?.after || entry.after !== data.etag) throw new AppError(409, 'There is no undo snapshot for this revision.');
        let patched = false;
        try {
          await silo.restoreCollection(id, entry.snapshot, entry.after, () => { patched = true; });
        } catch (error) {
          if (patched) {
            const { etag } = await silo.getCollection(id);
            await state.update('undo', id, () => [{ ...entry, after: etag }, ...older]);
          }
          throw error;
        }
        const { etag } = await silo.getCollection(id);
        if (older[0]?.after === entry.before) older[0].after = etag;
        await state.update('undo', id, () => older);
      });
      return send(res, 200, { restored: true });
    }
    if (req.method === 'POST' && path === '/api/preview') {
      const { matches, libraryIds, libraryNames } = await preview(await body(req));
      return send(res, 200, matches.map(({ match, title, type, year, basis, libraryIds: found = [] }, index) => ({
        index, title, type, year, basis, contentId: match?.content_id, localTitle: match?.title,
        libraryIds: libraryIds.filter((id) => found.includes(id)),
        libraries: libraryIds.filter((id) => found.includes(id)).map((id) => libraryNames.get(id)),
      })));
    }
    if (req.method === 'POST' && path === '/api/match-candidates') {
      const data = await body(req);
      const { catalog } = await preview(data);
      const query = normalize(typeof data.query === 'string' ? data.query.slice(0, 150) : '');
      const candidates = query ? filter(catalog, query, 1, 20, 'title-asc').items : [];
      return send(res, 200, candidates.map(({ content_id, title, year, previewLibraryIds }) =>
        ({ id: content_id, title, year, libraryIds: previewLibraryIds })));
    }
    if (req.method === 'POST' && path === '/api/sort-collections') {
      const data = await body(req);
      const [libraries, settings] = await Promise.all([silo.libraries(), state.get('settings', 'libraries')]);
      const library = libraries.find((item) => item.id === data.libraryId && selectedLibraryKind(item, settings?.libraryIds) === data.kind);
      if (!library) throw new AppError(400, 'Choose an eligible Silo library.');
      return send(res, 200, await silo.sortCollections(library.id));
    }
    if (req.method === 'POST' && path === '/api/collection-sort-exclusions') {
      const changes = await body(req, 256_000);
      const saved = await state.update('settings', 'collection-sort-exclusions', current => updateSortExclusions(current, changes));
      return send(res, 200, saved);
    }
    if (req.method === 'POST' && path === '/api/sort-collection-media') {
      const { libraryIds } = await body(req);
      const [settings, excludedIds] = await Promise.all([
        state.get('settings', 'libraries'), state.get('settings', 'collection-sort-exclusions'),
      ]);
      return send(res, 200, await silo.sortCollectionMediaByReleaseDate({
        libraryIds, enabledLibraryIds: settings?.libraryIds, excludedIds,
      }));
    }
    if (req.method === 'POST' && path === '/api/poster-preview') {
      const data = await body(req);
      const image = await downloadPublicArtwork(posterUrl(data.url));
      const [mime] = imageType(image);
      res.writeHead(200, { 'Content-Type': mime, 'Content-Length': image.length });
      return res.end(image);
    }
    if (req.method === 'POST' && path === '/api/edit') {
      const data = await body(req);
      const id = collectionId(data.collectionId);
      const title = typeof data.title === 'string' ? data.title.trim() : '';
      if (!title || title.length > 150 || typeof data.description !== 'string' || data.description.length > 8000 ||
        typeof data.etag !== 'string' || !data.etag || data.etag === '*') {
        throw new AppError(400, 'Open the collection and enter a valid title and description.');
      }
      const poster = await selectedPoster(data);
      let members = [];
      if (data.contentIds != null) {
        if (!Array.isArray(data.contentIds) || data.contentIds.length > 1000 || data.contentIds.some((id) => typeof id !== 'string')) {
          throw new AppError(400, 'Select valid library titles.');
        }
        if (data.contentIds.length) {
          const { matches } = await preview(data);
          const available = new Map(matches.filter((item) => item.match).map((item) => [item.match.content_id, item.match]));
          members = [...new Set(data.contentIds)].map((itemId) => available.get(itemId));
          if (members.some((item) => !item)) throw new AppError(409, 'Library matches changed. Preview again before saving.');
        }
      }
      if (data.dryRun === true) {
        const { etag } = await silo.getCollection(id);
        if (etag !== data.etag) throw new AppError(409, 'The collection changed. Reopen it before saving.');
        await selectedBackdrop(data);
        return send(res, 200, { action: 'Update', memberCount: members.length });
      }
      const artwork = await selectedBackdrop(data);
      const updated = await lockCollection(id, async () => {
        let patched = false;
        const older = await state.get('undo', id) ?? [];
        try {
          return await silo.updateCollection({ id, title, description: data.description, poster, etag: data.etag, members, sort: data.sort,
            ...artwork, onPatched: () => { patched = true; },
            beforeChange: (snapshot) => state.update('undo', id, () => [{ snapshot, before: data.etag }, ...older.slice(0, 2)]),
          });
        } finally {
          if (patched) {
            const { etag } = await silo.getCollection(id);
            await state.update('undo', id, ([entry, ...rest]) => [{ ...entry, after: etag }, ...rest]);
          } else await state.update('undo', id, () => older);
        }
      });
      return send(res, 200, { ...publicCollection(updated), added: updated.added });
    }
    if (req.method === 'POST' && path === '/api/custom-collection') {
      const data = await body(req);
      const title = typeof data.title === 'string' ? data.title.trim() : '';
      if (!title || title.length > 150 || !Array.isArray(data.libraryIds) || !data.libraryIds.length ||
        !Array.isArray(data.contentIds) || !data.contentIds.length || data.contentIds.length > 200 ||
        data.contentIds.some((id) => typeof id !== 'string' || !id) ||
        (data.description != null && (typeof data.description !== 'string' || data.description.length > 8000))) {
        throw new AppError(400, 'Enter a collection name and select between 1 and 200 titles.');
      }
      const { libraryIds, items } = await customCatalog(data.libraryIds);
      const catalog = new Map(items.map((item) => [item.content_id, item]));
      const contentIds = [...new Set(data.contentIds)];
      const members = contentIds.map((id) => catalog.get(id));
      if (members.some((item) => !item)) throw new AppError(409, 'Some titles are no longer in the selected libraries.');
      const result = await silo.publish({
        detail: { provider: 'custom', id: JSON.stringify(contentIds) }, title, libraryIds, members,
        description: data.description, poster: await selectedPoster(data),
      });
      return send(res, 201, result);
    }
    if (req.method === 'POST' && path === '/api/import') {
      const data = await body(req);
      const title = typeof data.title === 'string' ? data.title.trim() : '';
      if (!title || title.length > 150 || !Array.isArray(data.contentIds) || !data.contentIds.length ||
        data.contentIds.length > 1000 || data.contentIds.some((id) => typeof id !== 'string') ||
        (data.description != null && (typeof data.description !== 'string' || data.description.length > 8000))) {
        throw new AppError(400, 'Choose a title, a poster, and at least one matched library item.');
      }
      const { detail, libraryIds, libraryNames, matches } = await preview(data);
      const sync = data.sync === true;
      if (sync && (data.provider !== 'tmdb' || data.kind !== 'movie')) throw new AppError(400, 'TMDb sync is available for TMDb movie collections.');
      const permitted = new Map(matches.filter((m) => m.match).map((m) => [m.match.content_id, m.match]));
      const members = sync ? [...permitted.values()] : [...new Set(data.contentIds)].map((id) => permitted.get(id));
      if (members.some((m) => !m)) throw new AppError(409, 'Library matches changed. Preview again before importing.');
      const eligible = eligibleCollection(libraryIds, members);
      if (!eligible.libraryIds.length) throw new AppError(422, 'Select at least two matched titles in the same library to create a collection.');
      const poster = await selectedPoster(data, true);
      const missing = data.requestMissing === true ? matches.filter((item) => item.basis === 'Missing') : [];
      const candidates = [...new Map(missing.filter((item) => /^[1-9]\d{0,8}$/.test(item.tmdb ?? ''))
        .map((item) => [item.tmdb, item])).values()];
      const unresolved = missing.filter((item) => !/^[1-9]\d{0,8}$/.test(item.tmdb ?? '')).map((item) => item.title);
      if (data.dryRun === true) {
        await selectedBackdrop(data);
        const resume = await silo.planImport({ detail, title, libraryIds: eligible.libraryIds, sync });
        return send(res, 200, { action: resume ? 'Resume import' : 'Create', memberCount: eligible.members.length,
          libraries: eligible.libraryIds.map((id) => libraryNames.get(id)),
          skippedLibraries: eligible.skipped.map((id) => libraryNames.get(id)),
          requestCandidates: candidates.map((item) => item.title), unresolvedRequests: unresolved });
      }
      let metadata = detail.metadata;
      let warning;
      if (!metadata && (data.description == null || data.includeBackdrop !== false)) {
        try { metadata = await source.metadata(key(data.provider, data.id, data.kind)); }
        catch { warning = `${data.kind === 'series' ? 'TheTVDB' : 'TMDb'} metadata could not be loaded.`; }
      }
      const chosen = await selectedBackdrop(data);
      const result = await silo.publish({ detail, title, libraryIds: eligible.libraryIds, members: eligible.members, poster,
        description: data.description ?? metadata?.description?.slice(0, 8000), sync, sort: data.sort,
        backdrop: data.kind === 'movie' && data.includeBackdrop !== false ? metadata?.backdrop : '', ...chosen });
      const mediaRequests = data.requestMissing === true ? { ...await silo.requestMissingMedia(candidates), unresolved } : undefined;
      if (mediaRequests) {
        const tracking = new Map(mediaRequests.tracking.map((item) => [item.tmdb, item]));
        for (const candidate of candidates) {
          if (!tracking.has(candidate.tmdb)) tracking.set(candidate.tmdb, {
            tmdb: candidate.tmdb, type: candidate.type, title: candidate.title, status: 'submission failed',
          });
        }
        await state.update('requests', result.id, (old) => ({
          id: result.id, kind: data.kind, libraryIds: eligible.libraryIds, autoAdd: !sync && data.autoAdd === true,
          titles: [...new Map([...(old?.titles ?? []).map((item) => [item.tmdb, item]), ...tracking]).values()],
        }));
      }
      return send(res, 201, { ...result, warning: result.warning ?? warning, mediaRequests,
        skippedLibraries: eligible.skipped.map((id) => libraryNames.get(id)) });
    }
    return send(res, 404, { error: 'Page not found.' });
  } catch (error) {
    const handled = error instanceof AppError;
    if (!handled) console.error('Request could not be completed:', error.name);
    if (handled && error.status === 429 && /^\d+$/.test(error.retryAfter ?? '')) res.setHeader('Retry-After', error.retryAfter);
    if (!res.headersSent) send(res, handled ? error.status : 502, { error: handled ? error.message : 'The request could not be completed.' });
  }
}).listen(Number(env.PORT || 8080), '0.0.0.0', () => console.log('Silo Franchises is ready.'));
