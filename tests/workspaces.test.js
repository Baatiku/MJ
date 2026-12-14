import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import worker from '../worker.js';

test('Cloudflare calls the Worker for all three curated brands before static assets', () => {
  const config = JSON.parse(readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8'));
  for (const slug of ['maknoon-jamil', 'pop-and-petals', 'flawless-glow-co']) {
    assert.ok(config.assets.run_worker_first.includes(`/${slug}`));
    assert.ok(config.assets.run_worker_first.includes(`/${slug}/*`));
  }
});

test('D1 owner invites are single-use and storefront writes are isolated', async (t) => {
  const sql = new DatabaseSync(':memory:');
  for (const file of ['0001_catalog.sql', '0002_workspaces.sql', '0003_shop_catalogs.sql', '0004_admin_audit_log.sql']) {
    sql.exec(readFileSync(new URL('../migrations/' + file, import.meta.url), 'utf8'));
  }
  const db = {
    prepare(statement) {
      const query = sql.prepare(statement);
      const bind = (...values) => {
        const args = values.map((value) => value instanceof ArrayBuffer ? new Uint8Array(value) : value);
        return ({
        first: async () => query.get(...args),
        all: async () => ({ results: query.all(...args) }),
        run: async () => query.run(...args)
        });
      };
      return { ...bind(), bind };
    },
    async batch(statements) {
      sql.exec('BEGIN');
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.all());
        sql.exec('COMMIT');
        return results;
      } catch (error) {
        sql.exec('ROLLBACK');
        throw error;
      }
    }
  };
  const env = { CATALOG_DB: db, ADMIN_PASSWORD: 'operator-password', SHOP_PASSWORD_PEPPER: 'test-pepper-at-least-32-characters' };
  const origin = 'https://shop.example';
  const call = (path, body, cookie, method) => worker.fetch(new Request(origin + path, {
    method: method || (body ? 'POST' : 'GET'), headers: { Origin: origin, Cookie: cookie || '' },
    ...(body ? { body: JSON.stringify(body) } : {})
  }), env);
  const api = (body, cookie) => call('/api/workspaces', body, cookie);
  const session = (response) => response.headers.get('set-cookie').split(';')[0];
  const admin = session(await call('/api/admin', { password: env.ADMIN_PASSWORD }));
  const password = 'a long owner password';
  assert.equal((await api({ action: 'invite', email: 'a@example.com' })).status, 403);
  async function owner(email) {
    const created = await api({ action: 'invite', email }, admin);
    assert.equal(created.status, 201);
    const { link } = await created.json();
    const invite = new URLSearchParams(new URL(link).hash.slice(1)).get('invite');
    const accepted = await api({ action: 'accept', invite, password });
    assert.equal(accepted.status, 200);
    assert.equal((await api({ action: 'accept', invite, password })).status, 400);
    return session(accepted);
  }
  const a = await owner('a@example.com');
  const b = await owner('b@example.com');
  const profile = { name: 'A & B', description: 'Clothes', whatsapp: '+2348012345678' };
  const created = await api({ action: 'create', slug: 'new-shop', ...profile }, a);
  assert.equal(created.status, 201);
  const { shop } = await created.json();
  assert.equal((await call('/shops/new-shop/')).status, 404);
  assert.deepEqual((await (await api(null, b)).json()).shops, []);
  const update = { ...profile, action: 'update', id: shop.id, published: true };
  assert.equal((await api(update, b)).status, 404);
  assert.equal((await api(update, a)).status, 200);
  assert.equal((await api(update, b)).status, 404);
  const page = await (await call('/shops/new-shop/')).text();
  assert.match(page, /A &amp; B/);
  assert.match(page, /wa.me\/2348012345678/);
  const edit = (slug, body, cookie) => call('/api/shop-catalog?shop=' + slug, body, cookie, body ? 'PUT' : 'GET');
  const second = await api({ action: 'create', slug: 'second-shop', name: 'Second Shop' }, b);
  assert.equal(second.status, 201);
  assert.equal((await edit('new-shop', null, b)).status, 404);
  assert.equal((await edit('second-shop', null, a)).status, 404);
  assert.equal((await call('/api/workspaces?platform=1', null, a)).status, 401);
  assert.equal((await (await call('/api/workspaces?platform=1', null, admin)).json()).shops.length, 2);
  const signup = { action: 'register', name: 'New Client', slug: 'new-client', username: 'Client-Owner', whatsapp: '+234 802 345 6789', description: 'Our newest collection', password };
  assert.equal((await api({ ...signup, slug: 'new-shop' })).status, 409);
  assert.equal((await api({ ...signup, slug: 'maknoon-jamil' })).status, 400);
  const registered = await api(signup);
  assert.equal(registered.status, 201);
  const client = session(registered);
  const registeredShop = (await registered.json()).shop;
  assert.equal(registeredShop.published, false);
  assert.equal(registeredShop.whatsapp, '2348023456789');
  assert.equal((await api({ ...signup, slug: 'duplicate-client' })).status, 409);
  assert.equal((await call('/shops/new-client/')).status, 404);
  assert.equal((await edit('new-client', null, client)).status, 200);
  assert.equal((await edit('new-client', null, a)).status, 404);
  assert.equal((await api({ action: 'login', identity: 'client-owner', password })).status, 200);
  assert.equal((await edit('new-client', {
    action: 'settings', name: 'New Client', published: true, banner: 'New arrivals'
  }, client)).status, 200);
  const clientPage = await (await call('/shops/new-client/')).text();
  assert.match(clientPage, /class="announcement" href="\/setup\/"/);
  assert.match(clientPage, /New arrivals/);
  const upload = await edit('second-shop', { action: 'upload-photo', data: btoa('\xff\xd8\xff\xd9') }, b);
  assert.equal(upload.status, 201);
  const { url: photo } = await upload.json();
  assert.equal((await call(photo)).status, 404);
  assert.equal((await call(photo, null, a)).status, 404);
  assert.equal((await call(photo, null, b)).headers.get('content-type'), 'image/jpeg');
  const bucket = new Map();
  env.SHOP_IMAGES = {
    put: async (key, data) => bucket.set(key, data),
    get: async (key) => bucket.has(key) ? { body: bucket.get(key) } : null,
    delete: async (key) => bucket.delete(key)
  };
  const objectUpload = await edit('second-shop', { action: 'upload-photo', data: btoa('\xff\xd8\xff\xd9') }, b);
  assert.equal(objectUpload.status, 201);
  const { url: objectPhoto } = await objectUpload.json();
  assert.equal(bucket.size, 1);
  assert.equal((await call(objectPhoto)).status, 404);
  assert.equal((await call(objectPhoto, null, a)).status, 404);
  const privateObject = await call(objectPhoto, null, b);
  assert.equal(privateObject.status, 200);
  assert.equal(new Uint8Array(await privateObject.arrayBuffer()).length, 4);
  const product = {
    id: 'linen-dress', name: 'Linen Dress', description: 'A long linen dress', category: 'dresses',
    available: true, hidden: false, price: 25000, revision: 0, position: 10,
    variants: [{ id: 'rose', name: 'Rose', swatch: '#984853', image: photo }]
  };
  const save = { action: 'save-product', product };
  assert.equal((await edit('new-shop', save, a)).status, 400);
  assert.equal((await edit('second-shop', save, a)).status, 404);
  const saved = await edit('second-shop', save, b);
  assert.equal(saved.status, 200);
  const { product: savedProduct } = await saved.json();
  assert.equal((await edit('second-shop', save, b)).status, 409);
  assert.equal((await call('/shops/second-shop/?preview=1', null, a)).status, 404);
  const draft = await (await call('/shops/second-shop/?preview=1', null, b)).text();
  assert.match(draft, /linen-dress\/rose\/\?preview=1/);
  assert.equal((await call('/shops/second-shop/products/linen-dress/rose/?preview=1', null, b)).status, 200);
  const settings = {
    action: 'settings', name: 'Second Shop', description: 'Linen pieces', whatsapp: '+234 802 345 6789',
    headline: 'Linen for every day', cover: photo, categoryLabels: { dresses: 'Linen dresses' }, published: true
  };
  assert.equal((await edit('second-shop', settings, b)).status, 200);
  assert.equal((await call(photo)).status, 200);
  assert.equal((await call(objectPhoto)).status, 200);
  const secondPage = await (await call('/shops/second-shop/')).text();
  assert.match(secondPage, /Linen for every day/);
  assert.match(secondPage, /Linen dresses/);
  assert.match(secondPage, /Buy on WhatsApp/);
  assert.match(secondPage, /wa.me\/2348023456789/);
  assert.doesNotMatch(secondPage, /wa.me\/2348012345678/);
  const variantPath = '/shops/second-shop/products/linen-dress/rose/';
  const variant = await (await call(variantPath)).text();
  assert.match(variant, /Linen Dress in Rose/);
  assert.ok(variant.includes(origin + photo));
  assert.ok(variant.includes(encodeURIComponent(origin + variantPath)));
  assert.equal((await edit('second-shop', { ...save, product: { ...savedProduct, hidden: true } }, b)).status, 200);
  assert.equal((await call(variantPath)).status, 404);
  assert.equal((await edit('second-shop', { action: 'delete-product', id: product.id, revision: 1 }, b)).status, 409);
  assert.equal((await edit('second-shop', { action: 'delete-product', id: product.id, revision: 2 }, b)).status, 200);

  env.WA_RUNTIME_ORIGIN = 'https://runtime.example';
  env.WA_RUNTIME_TOKEN = 'test-runtime-key';
  env.WA_TENANT_ID = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
  const tenant = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const bind = { action: 'assign-runtime', tenant };
  const wa = (slug, body, cookie) => call('/api/whatsapp?shop=' + slug, body, cookie);
  assert.equal((await wa('second-shop', bind, b)).status, 403);
  assert.equal((await wa('second-shop', bind, admin)).status, 200);
  assert.equal((await wa('new-shop', bind, admin)).status, 409);
  assert.equal((await wa('new-shop', { ...bind, tenant: env.WA_TENANT_ID }, admin)).status, 400);
  assert.equal((await wa('second-shop', null, a)).status, 404);
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(url.pathname, '/api/tenants/' + tenant + '/status');
    return Response.json({ connected: true });
  });
  assert.equal((await (await wa('second-shop', null, b)).json()).connected, true);
  t.mock.restoreAll();

  assert.equal((await api({ action: 'create', slug: 'maknoon-jamil', ...profile }, b)).status, 400);
  const importShop = { action: 'import-original', email: 'a@example.com' };
  assert.equal((await api(importShop, a)).status, 403);
  const originalBefore = await (await call('/maknoon-jamil/')).text();
  const legacyData = JSON.parse(originalBefore.match(/id="catalog-data"[^>]*>([^<]+)<\/script>/)[1]);
  assert.equal((await api(importShop, admin)).status, 201);
  assert.equal((await api(importShop, admin)).status, 409);
  const originalAfter = await (await call('/maknoon-jamil/')).text();
  assert.ok(originalAfter.includes(origin + '/previews/brand-covers/maknoon-jamil.jpg'));
  assert.match(originalAfter, /Tiered Niqab Khimar/);
  assert.match(originalAfter, /Full-Drape Jilbab/);
  assert.equal((await call('/maknoon-jamil/products/tiered-niqab-khimar/petrol-blue-black/')).status, 200);
  const migrated = await (await edit('maknoon-jamil', null, a)).json();
  assert.deepEqual(migrated.products.map(({ id }) => id), legacyData.map(({ id }) => id));
  const first = migrated.products[0];
  assert.equal((await call('/products/' + first.id + '/' + first.variants[0].id + '/')).status, 200);
  assert.equal((await edit('maknoon-jamil', null, b)).status, 404);
  assert.equal((await api({ action: 'bootstrap-brands' }, a)).status, 403);
  const bootstrapped = await api({ action: 'bootstrap-brands' }, admin);
  assert.equal(bootstrapped.status, 201);
  assert.deepEqual((await bootstrapped.json()).shops, ['maknoon-jamil', 'pop-and-petals', 'flawless-glow-co']);
  assert.equal((await api({ action: 'bootstrap-brands' }, admin)).status, 200);
  const glowing = await (await edit('flawless-glow-co', null, a)).json();
  assert.equal(glowing.products.length, 10);
  assert.ok(glowing.products.some(({ name }) => name === 'SADOER Fruit Crush Hand Cream Trio'));
  const owned = (await (await api(null, a)).json()).shops.map(({ slug }) => slug);
  assert.deepEqual(owned, ['flawless-glow-co', 'maknoon-jamil', 'new-shop', 'pop-and-petals']);
  const pop = await (await call('/pop-and-petals/')).text();
  assert.match(pop, /Midnight Drizzle Box/);
  assert.match(pop, /Ruby Zobo/);
  assert.match(pop, /pop-petals-theme/);
  assert.match(pop, /data-order-number="2348022519062"/);
  assert.match(pop, /Ask on WhatsApp/);
  assert.match(pop, /wa\.me\/2348022519062/);
  assert.match(pop, /\/images\/pop-petals\/curated\/ruby-zobo\.webp/);
  const popProduct = await (await call('/pop-and-petals/products/zobo/pictured/')).text();
  assert.match(popProduct, /Ruby Zobo/);
  assert.match(popProduct, /wa\.me\/2348022519062/);
  assert.match(popProduct, /Hello%20Pop%20%26%20Petals/);
  assert.match(popProduct, /\/previews\/pop-petals\/curated\/ruby-zobo\.jpg/);
  const glowPage = await (await call('/flawless-glow-co/')).text();
  assert.match(glowPage, /LAIKOU Botanical Mud Mask Mix/);
  assert.match(glowPage, /flawless-glow-theme/);
  assert.match(glowPage, /data-order-number="2348022519062"/);
  assert.match(glowPage, /wa\.me\/2348022519062/);
  assert.match(glowPage, /Chat on WhatsApp/);
  const glowProduct = await (await call('/flawless-glow-co/products/laikou-mud-mask-mix/pictured/')).text();
  assert.match(glowProduct, /LAIKOU Botanical Mud Mask Mix/);
  assert.match(glowProduct, /wa\.me\/2348022519062/);
  assert.match(glowProduct, /Hello%20Flawless%20Glow%20Co/);
  // A shop-specific contact always overrides the shared proprietor fallback.
  const glowSettings = await (await edit('flawless-glow-co', null, a)).json();
  assert.equal((await edit('flawless-glow-co', {
    action: 'settings', name: glowSettings.shop.name,
    description: glowSettings.shop.description, whatsapp: '+234 809 111 2222',
    published: true, ...glowSettings.appearance
  }, a)).status, 200);
  const individualContact = await (await call('/flawless-glow-co/')).text();
  assert.match(individualContact, /wa\.me\/2348091112222/);
  assert.doesNotMatch(individualContact, /wa\.me\/2348022519062/);
  const sitemapResponse = await call('/sitemap.xml');
  assert.match(sitemapResponse.headers.get('content-type'), /application\/xml/);
  const liveSitemap = await sitemapResponse.text();
  assert.match(liveSitemap, /\/shops\/new-shop\//);
  assert.match(liveSitemap, /\/pop-and-petals\/products\/zobo\/pictured\//);
  assert.match(liveSitemap, /\/flawless-glow-co\/products\/laikou-mud-mask-mix\/pictured\//);
  assert.doesNotMatch(liveSitemap, /\/shops\/second-shop\/products\/linen-dress/);

  const changed = await api({ action: 'change-password', currentPassword: password, password: 'a newer owner password' }, a);
  assert.equal(changed.status, 200);
  assert.equal((await api(null, a)).status, 401);
  const newSession = session(changed);
  assert.equal((await api(null, newSession)).status, 200);
  assert.equal((await api({ action: 'login', email: 'a@example.com', password })).status, 401);
  assert.equal((await api({ action: 'logout' }, newSession)).status, 200);
  assert.equal((await api(null, a)).status, 401);
  assert.equal((await api({ action: 'login', email: 'a@example.com', password: 'a newer owner password' })).status, 200);
  sql.close();
});

test('single-client platform admin can bootstrap all 3 brands, clear images, edit titles/colours, and manage shops', async () => {
  const sql = new DatabaseSync(':memory:');
  for (const file of ['0001_catalog.sql', '0002_workspaces.sql', '0003_shop_catalogs.sql', '0004_admin_audit_log.sql']) {
    sql.exec(readFileSync(new URL('../migrations/' + file, import.meta.url), 'utf8'));
  }
  const db = {
    prepare(statement) {
      const query = sql.prepare(statement);
      const bind = (...values) => {
        const args = values.map((value) => value instanceof ArrayBuffer ? new Uint8Array(value) : value);
        return ({
          first: async () => query.get(...args),
          all: async () => ({ results: query.all(...args) }),
          run: async () => query.run(...args)
        });
      };
      return { ...bind(), bind };
    },
    async batch(statements) {
      sql.exec('BEGIN');
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.all());
        sql.exec('COMMIT');
        return results;
      } catch (error) {
        sql.exec('ROLLBACK');
        throw error;
      }
    }
  };
  const env = { CATALOG_DB: db, ADMIN_PASSWORD: 'operator-password', SHOP_PASSWORD_PEPPER: 'test-pepper-at-least-32-characters' };
  const origin = 'https://shop.example';
  const call = (path, body, cookie, method) => worker.fetch(new Request(origin + path, {
    method: method || (body ? 'POST' : 'GET'), headers: { Origin: origin, Cookie: cookie || '' },
    ...(body ? { body: JSON.stringify(body) } : {})
  }), env);
  const session = (response) => response.headers.get('set-cookie').split(';')[0];
  const admin = session(await call('/api/admin', { password: env.ADMIN_PASSWORD }));

  const boot = await call('/api/workspaces', { action: 'bootstrap-single-client' }, admin);
  assert.equal(boot.status, 201);
  const platform = await (await call('/api/workspaces?platform=1', null, admin)).json();
  assert.equal(platform.shops.length, 3);
  assert.equal(platform.owners.length, 1);

  const cleared = await call('/api/shop-catalog?shop=maknoon-jamil', { action: 'clear-all-images' }, admin, 'PUT');
  assert.equal(cleared.status, 200);
  const clearedData = await cleared.json();
  assert.ok(clearedData.products.every((p) => p.variants.every((v) => v.image === '')));

  const first = clearedData.products[0];
  const edited = await call('/api/shop-catalog?shop=maknoon-jamil', {
    action: 'save-product',
    product: {
      ...first,
      name: 'Custom Client Abaya',
      description: 'Updated description by client.',
      variants: [{ id: first.variants[0].id, name: 'Midnight Blue', swatch: '#123456', image: '' }]
    }
  }, admin, 'PUT');
  assert.equal(edited.status, 200);

  const maknoonAfter = await (await call('/api/shop-catalog?shop=maknoon-jamil', null, admin)).json();
  assert.equal(maknoonAfter.isOperator, true);
  assert.equal(maknoonAfter.products[0].name, 'Custom Client Abaya');
  assert.equal(maknoonAfter.products[0].variants[0].image, '');

  const created = await call('/api/workspaces', {
    action: 'platform-create-shop', name: 'New Client Brand', slug: 'new-client-brand', description: 'Fresh', whatsapp: '+2348012345678'
  }, admin);
  assert.equal(created.status, 201);
  const { shop: newShop } = await created.json();
  assert.equal((await call('/api/workspaces', {
    action: 'platform-update-shop', id: newShop.id, name: 'New Client Brand', description: 'Live', whatsapp: '+2348012345678', published: true
  }, admin)).status, 200);
  assert.equal((await call('/api/workspaces', { action: 'platform-delete-shop', id: newShop.id }, admin)).status, 200);
  assert.equal((await call('/api/workspaces', {
    action: 'platform-reset-password', ownerId: platform.owners[0].id, password: 'brand-new-owner-password'
  }, admin)).status, 200);

  // Verify persistent R2 + D1 image upload, save, reload, and public rendering
  const r2Store = new Map();
  const envWithR2 = {
    ...env,
    SHOP_IMAGES: {
      async put(key, value) { r2Store.set(key, value); },
      async get(key) { return r2Store.has(key) ? { body: r2Store.get(key) } : null; },
      async delete(key) { r2Store.delete(key); }
    }
  };
  const callR2 = (path, body, cookie, method) => worker.fetch(new Request(origin + path, {
    method: method || (body ? 'POST' : 'GET'), headers: { Origin: origin, Cookie: cookie || '' },
    ...(body ? { body: JSON.stringify(body) } : {})
  }), envWithR2);
  const jpegBase64 = btoa('\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00\xff\xd9');
  const uploaded = await callR2('/api/shop-catalog?shop=maknoon-jamil', { action: 'upload-photo', data: jpegBase64 }, admin, 'PUT');
  assert.equal(uploaded.status, 201);
  const { url: mediaUrl } = await uploaded.json();
  assert.match(mediaUrl, /^\/shop-media\/[a-f0-9-]{36}$/);
  assert.equal(r2Store.size, 1);

  const reloadedBeforeSave = await (await callR2('/api/shop-catalog?shop=maknoon-jamil', null, admin)).json();
  const target = reloadedBeforeSave.products[0];
  const savedWithPhoto = await callR2('/api/shop-catalog?shop=maknoon-jamil', {
    action: 'save-product',
    product: {
      ...target,
      variants: [{ id: target.variants[0].id, name: 'Emerald Silk', swatch: '#0e6b4f', image: mediaUrl }]
    }
  }, admin, 'PUT');
  assert.equal(savedWithPhoto.status, 200);

  const reloadedAfterSave = await (await callR2('/api/shop-catalog?shop=maknoon-jamil', null, admin)).json();
  assert.equal(reloadedAfterSave.products[0].variants[0].image, mediaUrl);
  assert.equal(reloadedAfterSave.products[0].variants[0].swatch, '#0e6b4f');

  const publicMedia = await callR2(mediaUrl);
  assert.equal(publicMedia.status, 200);
  assert.equal(publicMedia.headers.get('content-type'), 'image/jpeg');
  const publicHtml = await (await callR2('/maknoon-jamil/')).text();
  assert.ok(publicHtml.includes(mediaUrl));

  // Verify 7-day admin session cookie Max-Age
  const loginRes = await call('/api/admin', { password: env.ADMIN_PASSWORD });
  assert.match(loginRes.headers.get('set-cookie'), /Max-Age=604800/);

  // Verify /manage/<slug>/ routes to unified /manage/ shell
  let assetRequestPath = null;
  const assetRes = await worker.fetch(new Request(origin + '/manage/maknoon-jamil/'), {
    ...env,
    ASSETS: {
      fetch: async (req) => {
        assetRequestPath = new URL(req.url).pathname;
        return new Response('<html>unified manage</html>', { headers: { 'content-type': 'text/html' } });
      }
    }
  });
  assert.equal(assetRes.status, 200);
  assert.equal(assetRequestPath, '/manage/');

  // Verify sitemap respects customCatalog after deleting a product
  const delRes = await callR2('/api/shop-catalog?shop=maknoon-jamil', {
    action: 'delete-product', id: reloadedAfterSave.products[1].id, revision: reloadedAfterSave.products[1].revision
  }, admin, 'PUT');
  assert.equal(delRes.status, 200);
  const sitemapXml = await (await callR2('/sitemap.xml')).text();
  assert.ok(!sitemapXml.includes(`/products/${reloadedAfterSave.products[1].id}/`));

  // Verify storefront fallback when all product images are cleared
  await callR2('/api/shop-catalog?shop=maknoon-jamil', { action: 'clear-all-images' }, admin, 'PUT');
  const clearedPublicHtml = await (await callR2('/maknoon-jamil/')).text();
  assert.ok(!clearedPublicHtml.includes('src=""'));
  assert.ok(clearedPublicHtml.includes('/brand/shop-mark.svg'));

  // Verify orphaned R2 media was pruned after clear-all-images
  assert.equal(r2Store.size, 0);

  // Verify compareAtPrice, variant.available, bulk-products, reorder-products, import-catalog, and auditLog
  const bulkTargetIds = reloadedAfterSave.products.slice(2, 4).map((p) => p.id);
  const bulkHide = await callR2('/api/shop-catalog?shop=maknoon-jamil', {
    action: 'bulk-products', ids: bulkTargetIds, operation: 'hide'
  }, admin, 'PUT');
  assert.equal(bulkHide.status, 200);
  const bulkData = await bulkHide.json();
  assert.ok(bulkTargetIds.every((id) => bulkData.products.find((p) => p.id === id)?.hidden === true));

  const reordered = await callR2('/api/shop-catalog?shop=maknoon-jamil', {
    action: 'reorder-products',
    order: [{ id: bulkTargetIds[1], position: 0 }, { id: bulkTargetIds[0], position: 10 }]
  }, admin, 'PUT');
  assert.equal(reordered.status, 200);

  const imported = await callR2('/api/shop-catalog?shop=maknoon-jamil', {
    action: 'import-catalog',
    products: [{
      id: 'imported-silk-abaya',
      name: 'Imported Silk Abaya',
      description: 'Imported via JSON backup.',
      category: 'abaya',
      price: 45000,
      compareAtPrice: 55000,
      available: true,
      hidden: false,
      variants: [{ id: 'pearl', name: 'Pearl', swatch: '#EAE6DF', image: '', available: false }]
    }]
  }, admin, 'PUT');
  assert.equal(imported.status, 200);
  const importedHtml = await (await callR2('/maknoon-jamil/')).text();
  assert.ok(importedHtml.includes('Imported Silk Abaya'));
  assert.ok(importedHtml.includes('compare-price'));

  const catalogWithLog = await (await callR2('/api/shop-catalog?shop=maknoon-jamil', null, admin)).json();
  assert.ok(Array.isArray(catalogWithLog.auditLog) && catalogWithLog.auditLog.length >= 3);

  // Verify DELETE /api/admin?all=1 revokes all admin sessions
  const secondAdmin = session(await call('/api/admin', { password: env.ADMIN_PASSWORD }));
  const revokeAll = await call('/api/admin?all=1', null, admin, 'DELETE');
  assert.equal(revokeAll.status, 200);
  assert.equal((await call('/api/workspaces?platform=1', null, secondAdmin)).status, 401);
  sql.close();
});
