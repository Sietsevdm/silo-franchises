import assert from 'node:assert/strict';
import test from 'node:test';
import { mdblistClient } from './mdblist.mjs';
import { allowedFranchiseTitle, galleryUrl, parseGallery, parseTVIndex, parseTVListTitles, parseTVMembers, providers } from './providers.mjs';
import { eligibleCollection, libraryKind, matchMembers, previewKind, selectedLibraryKind, siloClient, updateSortExclusions } from './silo.mjs';
import { publicArtworkUrl } from './remote-artwork.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { posterCache } from './poster-cache.mjs';
import { appState } from './app-state.mjs';

test('MDBList searches public lists and reads mixed titles across pages', async (t) => {
  const offsets = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(url.origin, 'https://api.mdblist.com');
    assert.equal(url.searchParams.get('apikey'), 'example-key');
    if (url.pathname === '/lists/search') {
      assert.equal(url.searchParams.get('query'), 'Family films');
      return Response.json([{ id: 42, name: 'Family films', user_name: 'example', items: 2 }]);
    }
    if (url.pathname === '/lists/theimmortal68/star-trek') {
      assert.equal(url.searchParams.has('query'), false);
      return Response.json([
        { id: 42, name: 'Star Trek', user_name: 'theimmortal68', items: 2 },
        { id: 43, name: 'Star Trek', user_name: 'theimmortal68', items: 3 },
      ]);
    }
    assert.equal(url.pathname, '/lists/42/items');
    assert.equal(url.searchParams.get('unified'), 'true');
    const offset = url.searchParams.get('offset');
    offsets.push(offset);
    return offset === '0'
      ? Response.json([{ title: 'Film', mediatype: 'movie', release_year: 1999, id: 11 }], { headers: { 'X-Has-More': 'true' } })
      : Response.json([{ title: 'Show', mediatype: 'show', release_year: 2001, ids: { tvdb: 22, tmdb: 33 } }]);
  });
  const client = mdblistClient('example-key');
  assert.deepEqual(await client.search('Family films'), [{ id: 42, name: 'Family films', owner: 'example', count: 2 }]);
  assert.deepEqual(await client.search('https://mdblist.com/lists/theimmortal68/star-trek'), [
    { id: 42, ids: [42, 43], name: 'Star Trek', owner: 'theimmortal68', count: 5 },
  ]);
  await assert.rejects(client.search('https://example.org/lists/theimmortal68/star-trek'), { status: 400 });
  const members = await client.members(42);
  assert.deepEqual(offsets, ['0', '1000']);
  assert.deepEqual(members.map(({ type, tmdb, tvdb }) => [type, tmdb, tvdb]), [['movie', 11, undefined], ['series', 33, 22]]);
});
test('server drafts survive restart and per-queue edits serialize', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'franchise-state-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const first = await appState(directory);
  const update = () => first.update('drafts', 'movie', (old) => ({ revision: (old?.revision ?? 0) + 1 }));
  await Promise.all([update(), update(), update()]);
  const restarted = await appState(directory);
  assert.deepEqual(await restarted.get('drafts', 'movie'), { revision: 3 });
});

test('restoring artwork and metadata requires the saved Silo revision', async (t) => {
  const writes = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (options.method === 'GET') return Response.json({}, { headers: { ETag: '"after"' } });
    writes.push([new URL(url).pathname + new URL(url).search, options]);
    return new Response(null, { status: 204 });
  });
  const silo = siloClient('https://silo.example', 'collection-key');
  const snapshot = { title: 'Prior title', description: 'Prior description', artwork: {
    poster: Buffer.from([255, 216, 255, 224]).toString('base64'), backdrop: null,
  } };
  await assert.rejects(silo.restoreCollection('one', snapshot, '"stale"', () => {}), { status: 412 });
  assert.equal(writes.length, 0);
  await silo.restoreCollection('one', snapshot, '"after"', () => {});
  assert.deepEqual(writes.map(([path, options]) => [options.method, path]), [
    ['PATCH', '/api/v2/admin/collections/one'], ['PUT', '/api/v2/admin/collections/one/poster'],
    ['DELETE', '/api/v2/admin/collections/one/image?type=backdrop'],
  ]);
  assert.deepEqual(JSON.parse(writes[0][1].body), { title: snapshot.title, description: snapshot.description });
  assert.equal(writes[0][1].headers['If-Match'], '"after"');
});

test('adding available media preserves existing collection positions', async (t) => {
  const additions = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (options.method === 'GET') return Response.json({ items: [{ media_item_id: 'existing', position: 4 }] });
    additions.push([new URL(url).pathname, JSON.parse(options.body)]);
    return new Response(null, { status: 204 });
  });
  await siloClient('https://silo.example', 'collection-key').appendAvailable('one', ['existing', 'new', 'new']);
  assert.deepEqual(additions, [['/api/v2/admin/collections/one/items/new', { position: 5 }]]);
});

test('poster snapshots survive an app restart without another upstream request', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'poster-index-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const items = [{ id: '42', title: 'A collection', creator: 'XDM' }];
  const first = await posterCache(['XDM'], async () => items, directory);
  await first.refresh();
  const restarted = await posterCache(['XDM'], () => assert.fail('Fresh snapshot should be reused'), directory);
  assert.deepEqual(restarted.get('XDM'), items);
  await restarted.refresh();
});

test('missing media uses the request profile and respects conflicts and quotas', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://silo.example/api/v2/requests');
    assert.equal(options.method, 'POST');
    assert.equal(options.headers.Authorization, 'Bearer request-key');
    assert.equal(options.headers['X-Profile-Id'], 'request-profile');
    const input = JSON.parse(options.body);
    calls.push(input);
    return Response.json({}, { status: [201, 409, 429][calls.length - 1] });
  });
  const silo = siloClient('https://silo.example', 'collection-key', { requestKey: 'request-key', requestProfileId: 'request-profile' });
  const result = await silo.requestMissingMedia(['One', 'Two', 'Three', 'Four'].map((title, index) =>
    ({ title, type: 'series', tmdb: String(index + 1), year: '2025' })));
  assert.deepEqual(calls[0], { title: 'One', media_type: 'series', tmdb_id: 1, year: 2025 });
  assert.deepEqual(result.requested, ['One']);
  assert.deepEqual(result.skipped, ['Two']);
  assert.deepEqual(result.failed, ['Three', 'Four']);
  assert.equal(calls.length, 3);
});

test('extracts official lists, franchise members and attributed gallery cards', () => {
  assert.equal(parseTVIndex('<h3><a href="/lists/power">Power Franchise</a></h3>')[0].id, 'power');
  assert.equal(parseTVIndex('<h3><a href="/lists/power">Power Franchise</a></h3><i class="fa fa-star" aria-hidden="true"></i> 1,250')[0].stars, 1250);
  assert.equal(parseTVMembers('<h3 class="mt-0"><a href="/series/power">Power</a></h3>')[0].type, 'series');
  const gallery = parseGallery(`<div class="hovereffect rounded-poster">
  <source srcset="https://images.theposterdb.com/prod/public/images/posters/optimized/collections/1/poster.jpg">
  <div data-poster-id='22'><p class="p-0 mb-1 text-break">Rock &amp; Roll</p>
  <a rel="next">Next</a>`);
  assert.equal(gallery.items[0].title, 'Rock & Roll');
  assert.equal(gallery.items[0].url, 'https://theposterdb.com/poster/22');
  assert.equal(gallery.more, true);
});

test('reads English and Dutch title fields from TheTVDB’s official list translations', () => {
  assert.deepEqual(parseTVListTitles(`
    <div class="change_translation_text" data-language="eng" data-title="A &amp; B">Description</div>
    <div data-title='Een franchise' class='change_translation_text hidden' data-language='nld'></div>
    <div class="change_translation_text" data-language="fra" data-title="Une franchise"></div>
  `), { en: 'A & B', nl: 'Een franchise' });
});

test('TMDb localizations, card artwork, release years and editing share a single collection request', async (t) => {
  let count = 0;
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(url, 'https://api.themoviedb.org/3/collection/123?language=en-US&append_to_response=translations');
    count++;
    return Response.json({ poster_path: '/poster.jpg', name: 'US title',
      parts: [{ id: 1, release_date: '2021-12-01' }, { id: 2, release_date: '1997-08-15' }, { id: 3 }],
      translations: { translations: [
      { iso_639_1: 'en', iso_3166_1: 'GB', data: { title: 'UK title' } },
      { iso_639_1: 'en', iso_3166_1: 'US', data: { title: 'US title' } },
      { iso_639_1: 'nl', iso_3166_1: 'NL', data: { name: 'Nederlandse titel' } },
      { iso_639_1: 'fr', iso_3166_1: 'FR', data: { title: 'Titre' } },
    ] } });
  });
  const source = providers('credential');
  assert.deepEqual(await source.movieListing('123'), {
    titles: { en: 'US title', nl: 'Nederlandse titel' }, count: 3, years: '1997–2021',
    thumbnail: 'https://image.tmdb.org/t/p/w342/poster.jpg',
  });
  assert.equal((await source.details('tmdb:123:movie')).members[0].tmdb, '1');
  assert.equal(count, 1);
});

test('TMDb falls back to translations when they are not appended and rejects invalid artwork paths', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url) => url.endsWith('/translations')
    ? Response.json({ translations: [{ iso_639_1: 'nl', data: { name: 'Titel' } }] })
    : Response.json({ parts: [{ id: 1, release_date: '2022-01-01' }], poster_path: '//elsewhere.example/poster.jpg' }));
  assert.deepEqual(await providers('credential').movieListing('10'), {
    titles: { nl: 'Titel' }, count: 1, years: '2022', thumbnail: undefined,
  });
});

test('collection posters use listed Silo artwork, validate the bytes and reject unlisted URLs', async (t) => {
  const paths = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const target = new URL(url);
    assert.equal(target.origin, 'https://silo.example');
    assert.equal(options.headers.Authorization, 'Bearer collection-key');
    assert.equal(options.redirect, 'error');
    paths.push(target.pathname);
    if (target.pathname === '/api/v2/admin/collections') return Response.json({ items: [
      { id: 'one', poster_url: '/images/1.jpg' }, { id: 'two', poster_url: '/images/invalid.jpg' },
      { id: 'three', poster_url: 'http://other.example/images/3.jpg' },
    ] });
    if (target.pathname === '/images/1.jpg') return new Response(Uint8Array.from([255, 216, 255, 224]));
    return new Response('<html>Not an image</html>');
  });
  const client = siloClient('https://silo.example', 'collection-key');
  await client.collections();
  assert.equal((await client.collectionPoster('one')).mime, 'image/jpeg');
  await assert.rejects(client.collectionPoster('two'), { status: 422 });
  await assert.rejects(client.collectionPoster('three'), { status: 400 });
  await assert.rejects(client.collectionPoster('/admin/collections'), { status: 404 });
  assert.deepEqual(paths, ['/api/v2/admin/collections', '/images/1.jpg', '/images/invalid.jpg']);
});

test('provider ID matching respects media type and rejects conflicting fallback IDs', () => {
  const catalog = [
    { content_id: 'm1', type: 'movie', title: 'Example', year: 2001, tmdb_id: '10' },
    { content_id: 's1', type: 'series', title: 'Example', year: 2001, tmdb_id: '10' },
  ];
  const [correct, incorrect] = matchMembers([
    { type: 'movie', title: 'Example', tmdb: '10' },
    { type: 'movie', title: 'Example', year: '2001', tmdb: '11' },
  ], catalog);
  assert.equal(correct.match.content_id, 'm1');
  assert.equal(incorrect.match, undefined);
});

test('Silo collection ordering updates group order only and skips incomplete order snapshots', async (t) => {
  const writes = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const { pathname, searchParams } = new URL(url);
    assert.equal(searchParams.get('library_id') ?? JSON.parse(options.body).library_id, '1');
    if (options.method === 'PUT') {
      assert.equal(pathname, '/api/v2/admin/collections/order');
      assert.equal(options.headers['If-Match'], '"order-a"');
      writes.push(JSON.parse(options.body));
      return Response.json({});
    }
    if (pathname.endsWith('/order')) {
      const grouped = searchParams.has('group_id');
      return Response.json({ ordered_ids: grouped ? ['group-z'] : ['z', 'a'], has_more: grouped },
        { headers: { ETag: '"order-a"' } });
    }
    return Response.json({ items: [
      { id: 'z', title: 'Zulu' }, { id: 'a', title: 'Alpha' }, { id: 'group-z', title: 'Zulu', group_id: 'group' },
    ] });
  });
  const silo = siloClient('https://silo.example', 'fake');
  assert.deepEqual(await silo.sortCollections('1'), { changed: 1, skipped: ['group'] });
  assert.deepEqual(writes, [{ library_id: '1', group_id: null, ordered_ids: ['a', 'z'] }]);
});

test('release-date exclusion edits preserve other selections, including concurrent changes', async () => {
  const state = await appState();
  const save = changes => state.update('settings', 'collection-sort-exclusions', current => updateSortExclusions(current, changes));
  assert.deepEqual(await save({ excludedIds: ['a', 'a', 'hidden'] }), ['a', 'hidden']);
  const [, combined] = await Promise.all([
    save({ addIds: ['b', 'b'], removeIds: ['a'] }),
    save({ addIds: ['c'], removeIds: [] }),
  ]);
  assert.deepEqual(combined, ['hidden', 'b', 'c']);
  for (const invalid of [{}, { excludedIds: [''] }, { addIds: ['a'], removeIds: ['a'] },
    { addIds: [null], removeIds: [] }, { excludedIds: [], addIds: ['a'], removeIds: [] }]) {
    await assert.rejects(save(invalid), { status: 400 });
  }
  assert.deepEqual(await state.get('settings', 'collection-sort-exclusions'), combined);
  assert.deepEqual(await save({ addIds: [], removeIds: ['c'] }), ['hidden', 'b']);
  assert.deepEqual(await save({ excludedIds: [] }), []);
});

test('release-date sorting requires a nonempty selection of enabled, visible movie or TV libraries', async (t) => {
  const paths = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    paths.push(new URL(url).pathname);
    return Response.json({ items: [
      { id: 'm', name: 'Movies', enabled: true, type: 'movies' },
      { id: 'disabled', name: 'TV', enabled: false, type: 'series' },
      { id: 'hidden', name: 'Movies Anime', enabled: true, type: 'movies' },
      { id: 'music', name: 'Music', enabled: true, type: 'music' },
    ] });
  });
  const silo = siloClient('https://silo.example', 'fake');
  for (const libraryIds of [undefined, [], 'm', ['m', null], ['m', ' ']]) {
    await assert.rejects(silo.sortCollectionMediaByReleaseDate({ libraryIds }), { status: 400 });
  }
  assert.deepEqual(paths, []);
  for (const options of [
    { libraryIds: ['m', 'missing'] }, { libraryIds: ['disabled'] }, { libraryIds: ['hidden'] },
    { libraryIds: ['music'], enabledLibraryIds: ['music'] }, { libraryIds: ['m'], enabledLibraryIds: [] },
    { libraryIds: ['m', 'hidden'], enabledLibraryIds: ['m'] },
  ]) {
    await assert.rejects(silo.sortCollectionMediaByReleaseDate(options), { status: 400 });
  }
  assert.ok(paths.every(path => path === '/api/v2/libraries'));
});

test('release-date sorting updates shared collections once, honors exclusions and reports conflicts', async (t) => {
  const writes = [];
  const reads = [];
  const shared = { id: 'movies', title: 'Movies', library_ids: ['other', 'm', 'uhd'] };
  const items = [
    shared, shared,
    { id: 'sorted', title: 'Sorted', library_id: 'm', sort_config: { field: 'release_date', order: 'asc' } },
    { id: 'tv', title: 'TV', library_id: 't' },
    { id: 'excluded', title: 'Excluded', library_ids: ['m', 'uhd'] },
    { id: 'unselected', title: 'Unselected', library_ids: ['other'] },
    { id: 'unassigned', title: 'Unassigned' },
    { id: 'moved', title: 'Moved', library_ids: ['m'] },
  ];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/libraries')) return Response.json({ items: [
      { id: 'm', name: 'Movies', type: 'movies', enabled: true },
      { id: 'uhd', name: 'Movies 4K Special Editions', type: 'movies', enabled: true },
      { id: 't', name: 'TV', type: 'series', enabled: true },
      { id: 'other', name: 'Other', type: 'movies', enabled: true },
    ] });
    if (path.endsWith('/collections')) return Response.json({ items });
    const id = path.split('/').at(-1);
    if (options.method === 'GET') {
      reads.push(id);
      const current = id === 'moved' ? { library_ids: ['other'] } : items.find(item => item.id === id);
      return Response.json({ ...current, sort_config: { field: 'title', order: 'asc', extra: true } },
        { headers: { ETag: '"original"' } });
    }
    assert.equal(options.method, 'PATCH');
    assert.equal(options.headers['If-Match'], '"original"');
    writes.push([path.split('/').at(-1), JSON.parse(options.body)]);
    return path.endsWith('/tv') ? new Response(null, { status: 412 }) : Response.json({});
  });
  const result = await siloClient('https://silo.example', 'fake').sortCollectionMediaByReleaseDate({
    libraryIds: ['m', 't', 'uhd', 'm'], enabledLibraryIds: ['m', 't', 'uhd', 'other'],
    excludedIds: ['excluded', 'unselected'],
  });
  assert.equal(result.changed, 1);
  assert.equal(result.unchanged, 1);
  assert.equal(result.excluded, 1);
  assert.deepEqual(result.failed.map(({ title }) => title), ['TV', 'Moved']);
  assert.deepEqual(reads, ['movies', 'tv', 'moved']);
  assert.deepEqual(writes, ['movies', 'tv'].map((id) => [id, { sort_config: { field: 'release_date', order: 'asc', extra: true } }]));
});

test('import planning detects title collisions without writing collections', async (t) => {
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    assert.equal(options.method, 'GET');
    return Response.json({ items: [{ title: 'Existing title', library_ids: ['1'] }] });
  });
  const silo = siloClient('https://silo.example', 'fake');
  const input = { detail: { provider: 'tmdb', id: '2' }, libraryIds: ['1'], title: 'New title', sync: false };
  assert.equal(await silo.planImport(input), false);
  await assert.rejects(silo.planImport({ ...input, title: 'Existing title' }), { status: 409 });
});

test('creates a manual collection and resumes after an interrupted artwork upload', async (t) => {
  let collection;
  let uploads = 0;
  let creates = 0;
  const members = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.startsWith('https://images.theposterdb.com/')) {
      assert.equal(options.headers.Authorization, undefined);
      return new Response(Uint8Array.from([255, 216, 255, 224]));
    }
    assert.equal(options.headers.Authorization, 'Bearer fake-silo-key');
    const path = new URL(url).pathname;
    if (path === '/api/v2/admin/collections' && options.method === 'GET') return Response.json({ items: collection ? [collection] : [] });
    if (path === '/api/v2/admin/collections' && options.method === 'POST') {
      creates++;
      collection = { id: 'test', ...JSON.parse(options.body) };
      assert.equal(collection.collection_type, 'manual');
      assert.deepEqual(collection.library_ids, ['1']);
      return Response.json(collection, { status: 201 });
    }
    if (path === '/api/v2/admin/collections/test/items/m1') {
      assert.equal(options.method, 'PUT');
      members.push(JSON.parse(options.body).position);
      return new Response(null, { status: 204 });
    }
    if (path === '/api/v2/admin/collections/test/items' && options.method === 'GET') {
      return Response.json({ items: [{ media_item_id: 'm1', position: 0 }] });
    }
    if (path === '/api/v2/admin/collections/test/poster') {
      assert.equal(options.method, 'PUT');
      assert.equal(options.body.get('image').type, 'image/jpeg');
      if (++uploads === 1) return new Response(null, { status: 503 });
      return Response.json(collection);
    }
    throw new Error(`Unexpected route: ${path}`);
  });
  const silo = siloClient('https://example.test/', 'fake-silo-key');
  const data = { detail: { provider: 'tmdb', id: '10', url: 'https://www.themoviedb.org/collection/10' },
    title: 'Example', libraryIds: ['1'], members: [{ content_id: 'm1' }],
    poster: { image: 'https://images.theposterdb.com/example.jpg' } };
  await assert.rejects(silo.publish(data), /saved collection test.*Retry/i);
  assert.deepEqual(await silo.publish(data), { id: 'test', title: 'Example', added: 1 });
  assert.equal(creates, 1);
  assert.deepEqual(members, [0]);
});

test('publishes one custom collection with members from different libraries and no poster', async (t) => {
  const writes = [];
  let rateLimited = false;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const path = new URL(url).pathname;
    if (options.method === 'GET') {
      assert.equal(path, '/api/v2/admin/collections');
      return Response.json({ items: [] });
    }
    if (path.endsWith('/items/4k-movie') && !rateLimited) {
      rateLimited = true;
      return new Response(null, { status: 429, headers: { 'Retry-After': '0' } });
    }
    writes.push([options.method, path, JSON.parse(options.body)]);
    return options.method === 'POST'
      ? Response.json({ id: 'custom-1', ...JSON.parse(options.body) }, { status: 201 })
      : new Response(null, { status: 204 });
  });
  const silo = siloClient('https://silo.example', 'fake');
  const result = await silo.publish({
    detail: { provider: 'custom', id: 'example' },
    title: 'Family Favorites',
    libraryIds: ['kids', '4k'],
    members: [{ content_id: 'kids-movie' }, { content_id: '4k-movie' }],
  });
  assert.deepEqual(result, { id: 'custom-1', title: 'Family Favorites', added: 2 });
  const [create, first, second] = writes;
  assert.equal(writes.length, 3);
  assert.equal(rateLimited, true);
  assert.deepEqual(create.slice(0, 2), ['POST', '/api/v2/admin/collections']);
  assert.equal(create[2].collection_type, 'manual');
  assert.deepEqual(create[2].library_ids, ['kids', '4k']);
  assert.deepEqual(first, ['PUT', '/api/v2/admin/collections/custom-1/items/kids-movie', { position: 0 }]);
  assert.deepEqual(second, ['PUT', '/api/v2/admin/collections/custom-1/items/4k-movie', { position: 1 }]);
});

test('editing uses the selected collection and rejects stale data before patching', async (t) => {
  let writes = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(new URL(url).pathname, '/api/v2/admin/collections/42');
    if (options.method === 'GET') return Response.json({ id: '42', title: 'Old' }, { headers: { ETag: '"v2"' } });
    assert.equal(options.method, 'PATCH');
    assert.equal(options.headers['If-Match'], '"v2"');
    assert.deepEqual(JSON.parse(options.body), { title: 'New', description: 'Edited' });
    writes++;
    return Response.json({ id: '42', title: 'New' });
  });
  const silo = siloClient('https://example.test/', 'fake-silo-key');
  const input = { id: '42', title: 'New', description: 'Edited' };
  await assert.rejects(silo.updateCollection({ ...input, etag: '"v1"' }), { status: 412 });
  assert.deepEqual(await silo.updateCollection({ ...input, etag: '"v2"' }), { id: '42', title: 'New' });
  assert.equal(writes, 1);
});

test('catalog previews retry rate limits and share a media-filtered per-library cache', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const request = new URL(url);
    assert.equal(request.pathname, '/api/v2/admin/catalog/items');
    assert.equal(request.searchParams.get('type'), 'series');
    const cursor = request.searchParams.get('cursor');
    calls.push(cursor);
    if (calls.length === 2) return new Response(null, { status: 429, headers: { 'Retry-After': '0' } });
    return Response.json({
      items: [{ content_id: cursor ? 'second' : 'first', type: 'series' }],
      page: cursor ? { has_more: false } : { has_more: true, next_cursor: 'next' },
    });
  });
  const silo = siloClient('https://example.test/', 'fake-silo-key');
  const expected = [{ content_id: 'first', type: 'series' }, { content_id: 'second', type: 'series' }]
    .map((item) => ({ ...item, previewLibraryIds: ['1'] }));
  const results = await Promise.all([silo.catalog(['1'], 'series'), silo.catalog(['1'], 'series')]);
  assert.deepEqual(results, [expected, expected]);
  assert.deepEqual(await silo.catalog(['1'], 'series'), expected);
  assert.deepEqual(calls, [null, 'next', 'next']);
});

test('preview attribution shows both libraries for shared items and flags distinct matching copies', async (t) => {
  const item = (id, providerId) => ({ content_id: id, type: 'series', title: id, tvdb_id: providerId });
  t.mock.method(globalThis, 'fetch', async (url) => {
    const library = new URL(url).searchParams.get('library_id');
    return Response.json({ items: [item('shared', '10'), item(`copy-${library}`, '20'),
      ...(library === 'standard' ? [item('standard-only', '30')] : [])] });
  });
  const silo = siloClient('https://example.test/', 'fake-silo-key');
  const catalog = await silo.catalog(['standard', '4k'], 'series');
  const results = matchMembers(['10', '20', '30', '40'].map((tvdb) => ({ tvdb, title: tvdb, type: 'series' })), catalog);
  assert.deepEqual(results.map((result) => result.libraryIds ?? []), [
    ['standard', '4k'], ['standard', '4k'], ['standard'], [],
  ]);
  assert.equal(results[0].match.content_id, 'shared');
  assert.equal(results[1].basis, 'Ambiguous provider IDs');
  assert.equal(results[1].match, undefined);
  assert.equal(results[3].basis, 'Missing');
});

test('new collections require two distinct selected titles per library for movies and series', () => {
  for (const type of ['movie', 'series']) {
    const members = [
      { content_id: 'a', type, previewLibraryIds: ['regular', '4k'] },
      { content_id: 'b', type, previewLibraryIds: ['regular'] },
      { content_id: 'c', type, previewLibraryIds: ['other'] },
    ];
    assert.deepEqual(eligibleCollection(['regular', '4k', 'other'], members), {
      libraryIds: ['regular'], skipped: ['4k', 'other'], members: members.slice(0, 2),
    });
    assert.deepEqual(eligibleCollection(['regular', '4k'], [members[0], members[0]]).libraryIds, []);
  }
});

test('editing a manual collection appends only new items from its libraries', async (t) => {
  const writes = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const path = new URL(url).pathname;
    if (options.method === 'GET' && path.endsWith('/items')) {
      return Response.json({ items: [{ media_item_id: 'old', position: 4 }] });
    }
    if (options.method === 'GET') {
      return Response.json({ id: '42', collection_type: 'manual', library_ids: ['regular'] }, { headers: { ETag: '"v2"' } });
    }
    writes.push([options.method, path, JSON.parse(options.body)]);
    return options.method === 'PUT' ? new Response(null, { status: 204 }) : Response.json({ id: '42' });
  });
  const silo = siloClient('https://example.test/', 'fake-silo-key');
  const input = { id: '42', etag: '"v2"', title: 'Example', description: '' };
  await assert.rejects(silo.updateCollection({ ...input, members: [{ content_id: 'foreign', previewLibraryIds: ['4k'] }] }), { status: 422 });
  const result = await silo.updateCollection({ ...input, members: [
    { content_id: 'old', previewLibraryIds: ['regular'] },
    { content_id: 'new', previewLibraryIds: ['regular'] },
  ] });
  assert.equal(result.added, 1);
  assert.deepEqual(writes.map(([method, path]) => [method, path]), [
    ['PATCH', '/api/v2/admin/collections/42'], ['PUT', '/api/v2/admin/collections/42/items/new'],
  ]);
  assert.equal(writes[1][2].position, 5);
});

test('poster selections stay bound to their allowlisted creator', async (t) => {
  const requested = [];
  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = new URL(input);
    const creator = url.pathname.split('/').at(-1);
    requested.push(creator);
    assert.equal(url.searchParams.get('category'), 'Collections');
    const id = creator === 'XDM' ? '11' : '22';
    return new Response(`<div class="hovereffect rounded-poster">
      <source srcset="https://images.theposterdb.com/prod/public/images/posters/optimized/collections/1/poster.jpg">
      <div data-poster-id='${id}'><p class="p-0 mb-1 text-break">Example</p>`);
  });
  const source = providers();
  assert.throws(() => galleryUrl('unknown'), { status: 400 });
  const page = await source.galleryPage('XDM', 1);
  assert.equal(page.items[0].creator, 'XDM');
  assert.equal((await source.posterById('11', 'XDM')).id, '11');
  assert.equal(await source.posterById('11', 'mikenobbs'), undefined);
  assert.deepEqual(requested, ['XDM', 'mikenobbs']);
  assert.deepEqual(await source.galleryPage('mikenobbs', 2), { items: [], more: false });
});

test('TMDb falls back to the previous public export and resolves collection artwork separately', async (t) => {
  const exports = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const target = new URL(url);
    if (target.hostname === 'files.tmdb.org') {
      assert.equal(options.headers.Authorization, undefined);
      exports.push(target.pathname);
      if (exports.length === 1) return new Response(null, { status: 403 });
      return new Response('{"id":10,"name":"Star Wars Collection"}\n');
    }
    assert.equal(target.pathname, '/3/collection/10');
    assert.equal(options.headers.Authorization, 'Bearer fake-tmdb-token');
    return Response.json({ name: 'Star Wars Collection', overview: 'Franchise description', backdrop_path: '/star-wars.jpg',
      parts: [{ id: 11, title: 'Star Wars', release_date: '1977-05-25' }] });
  });
  const p = providers('fake-tmdb-token');
  assert.equal((await p.movieIndex())[0].title, 'Star Wars Collection');
  assert.equal(exports.length, 2);
  assert.notEqual(exports[0], exports[1]);
  const metadata = await p.metadata('tmdb:10:movie');
  assert.equal(metadata.description, 'Franchise description');
  assert.equal(metadata.backdrop, 'https://image.tmdb.org/t/p/w1280/star-wars.jpg');
});

test('new Silo collections get the selected description and TMDb backdrop', async (t) => {
  const routes = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const target = new URL(url);
    if (target.hostname !== 'example.test') {
      assert.equal(options.headers.Authorization, undefined);
      return new Response(Uint8Array.from([255, 216, 255, 224]));
    }
    routes.push([options.method, target.pathname]);
    if (options.method === 'GET') return Response.json({ items: [] });
    if (options.method === 'POST') {
      assert.equal(JSON.parse(options.body).description, 'A TMDb description');
      return Response.json({ id: 'example', title: 'Example' }, { status: 201 });
    }
    if (target.pathname.includes('/items/')) return new Response(null, { status: 204 });
    assert.equal(options.body.get('image').type, 'image/jpeg');
    return Response.json({ id: 'example' });
  });
  const silo = siloClient('https://example.test', 'fake-silo-key');
  await silo.publish({ detail: { provider: 'tmdb', id: '10' }, title: 'Example', libraryIds: ['1'],
    members: [{ content_id: 'm1' }], poster: { image: 'https://images.theposterdb.com/poster.jpg' },
    description: 'A TMDb description', backdrop: 'https://image.tmdb.org/t/p/w1280/art.jpg' });
  assert.deepEqual(routes.at(-1), ['PUT', '/api/v2/admin/collections/example/backdrop']);
});

test('TV franchise metadata comes from TheTVDB and leaves the backdrop blank', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url) => {
    const target = new URL(url);
    assert.equal(target.hostname, 'thetvdb.com');
    if (target.pathname === '/lists') return new Response('<h3><a href="/lists/power">Power Franchise</a></h3>');
    return new Response('<div class="change_translation_text" data-language="eng"><p>Power &amp; its spin-offs.</p></div>' +
      '<h3><a href="/series/power">Power</a></h3>');
  });
  assert.deepEqual(await providers().metadata('tvdb:power:series'), {
    kind: 'tvdb', title: 'Power Franchise', description: 'Power & its spin-offs.', backdrop: '', url: 'https://thetvdb.com/lists/power',
  });
});

test('movie backdrop choices cover each film and deduplicate shared images', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url) => {
    const path = new URL(url).pathname;
    if (path === '/3/collection/10') return Response.json({ name: 'Example', parts: [{ id: 11, title: 'First' }, { id: 12, title: 'Second' }] });
    const second = path === '/3/movie/12';
    return Response.json({ title: second ? 'Second' : 'First', backdrop_path: '/shared.jpg',
      images: { backdrops: [{ file_path: second ? '/second.jpg' : '/first.jpg' }] } });
  });
  const result = await providers('fake-token').backdrops('tmdb:10:movie');
  assert.deepEqual(result.items.map(({ path, film }) => [path, film]), [
    ['/shared.jpg', 'First'], ['/first.jpg', 'First'], ['/second.jpg', 'Second'],
  ]);
});

test('custom backdrop inputs require a direct HTTPS URL without a local host or credentials', () => {
  assert.equal(publicArtworkUrl('https://images.example.com/backdrop.jpg').hostname, 'images.example.com');
  for (const url of ['http://images.example.com/backdrop.jpg', 'https://127.0.0.1/image',
    'https://storage.internal/image', 'https://user:password@images.example.com/image', 'https://images.example.com:4433/image']) {
    assert.throws(() => publicArtworkUrl(url), { status: 400 });
  }
});

test('opt-in TMDb sync creates a native Silo collection and lets Silo populate it', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const target = new URL(url);
    if (target.hostname === 'images.theposterdb.com') return new Response(Uint8Array.from([255, 216, 255, 224]));
    calls.push([options.method, target.pathname]);
    if (options.method === 'GET') return Response.json({ items: [] });
    if (target.pathname === '/api/v2/admin/collections') {
      const data = JSON.parse(options.body);
      assert.equal(data.collection_type, 'tmdb');
      assert.equal(data.source_url, 'tmdb://collection/10');
      assert.deepEqual(data.source_config, { mode: 'tmdb_collection', collection_id: 10 });
      assert.equal(data.sync_schedule, '0 4 * * *');
      return Response.json({ id: 'new', title: 'Example' }, { status: 201 });
    }
    return Response.json({ status: 'success' });
  });
  const silo = siloClient('https://example.test/', 'fake-silo-key');
  const result = await silo.publish({ detail: { provider: 'tmdb', id: '10' }, title: 'Example', libraryIds: ['1'],
    members: [{ content_id: 'm1' }, { content_id: 'm2' }], poster: { image: 'https://images.theposterdb.com/poster.jpg' }, sync: true });
  assert.equal(result.synced, true);
  assert.deepEqual(calls.slice(-2), [['PUT', '/api/v2/admin/collections/new/poster'], ['POST', '/api/v2/admin/collections/new/sync']]);
  assert.equal(calls.some(([, path]) => path.includes('/items/')), false);
});

test('browsing excludes configured writing systems and preview limits libraries by type and name', () => {
  assert.equal(allowedFranchiseTitle('Amélie Collection'), true);
  for (const title of ['Example 東京', 'スター・ウォーズ', '영화', 'Коллекция']) {
    assert.equal(allowedFranchiseTitle(title), false);
  }
  assert.equal(previewKind({ type: 'movies', name: 'Movies 4K' }), 'movie');
  assert.equal(previewKind({ type: 'series', name: 'TV Shows - Anime' }), 'series');
  for (const name of ['Movies - Anime', 'Movies - PPV/Sports', 'Movies - Foreign',
    'Movies - 4K (Special Editions)', 'Movies - Special Editions']) {
    assert.equal(previewKind({ type: 'movies', name }), null);
  }
  assert.equal(previewKind({ type: 'mixed', name: 'Mixed' }), null);
});

test('library settings can opt into all movie and TV libraries without changing the defaults', () => {
  const foreign = { id: 'foreign', type: 'movies', name: 'Movies - Foreign' };
  const tv = { id: 'tv', type: 'series', name: 'TV Shows' };
  assert.equal(libraryKind(foreign), 'movie');
  assert.equal(selectedLibraryKind(foreign, null), null);
  assert.equal(selectedLibraryKind(foreign, ['foreign']), 'movie');
  assert.equal(selectedLibraryKind(tv, ['foreign']), null);
  assert.equal(selectedLibraryKind(tv, []), null);
  assert.equal(selectedLibraryKind({ id: 'mixed', type: 'mixed' }, ['mixed']), null);
});

test('saving A–Z writes Silo’s collection default sort configuration', async (t) => {
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    if (options.method === 'GET') return Response.json({ id: '42' }, { headers: { ETag: '"v2"' } });
    assert.equal(options.method, 'PATCH');
    assert.deepEqual(JSON.parse(options.body).sort_config, { field: 'title', order: 'asc' });
    return Response.json({ id: '42' });
  });
  const silo = siloClient('https://example.test/', 'fake-silo-key');
  await silo.updateCollection({ id: '42', title: 'Example', description: '', etag: '"v2"', sort: 'title' });
});
