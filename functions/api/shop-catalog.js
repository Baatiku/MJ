import { workspaceOwner } from './workspaces.js';
import { adminSessionHash } from './admin.js';
import { validateProduct } from '../../src/catalog/live.js';
import { mediaPath } from './_shop-media.js';
import { normalizeOrderNumber } from '../../src/catalog/shop-settings.js';
import { withMaknoonPhotoBatch } from '../../src/catalog/maknoon-photo-batch.js';

const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
const json = (data, status = 200) => Response.json(data, { status, headers });
const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const columns = 'id,slug,name,description,whatsapp,published';

export async function findShop(db, slug, ownerId, operator = false) {
  if (!db || !slug || slug.length > 48 || !slugPattern.test(slug)) return null;
  const predicate = operator ? '' : ownerId ? ' AND owner_id = ?' : ' AND published = 1';
  const row = await db.prepare(`SELECT ${columns} FROM storefront_workspaces WHERE slug = ?${predicate}`)
    .bind(slug, ...(!operator && ownerId ? [ownerId] : [])).first();
  return row ? { ...row, published: row.published === 1 } : null;
}

export async function shopCatalog(db, shopId) {
  const { results } = await db.prepare('SELECT document,revision,position FROM workspace_shop_products WHERE shop_id = ? ORDER BY position, product_id').bind(shopId).all();
  return results.map(({ document, revision, position }) => ({ ...JSON.parse(document), revision, position }));
}

export async function shopAppearance(db, shopId) {
  const row = await db.prepare('SELECT document FROM workspace_shop_appearance WHERE shop_id = ?').bind(shopId).first();
  return row ? JSON.parse(row.document) : {};
}

function image(value) {
  if (!value) return '';
  if (typeof value !== 'string' || value.length > 500) return null;
  if (mediaPath.test(value) || /^\/(?:images|previews)\/(?:(?:pop-petals|flawless-glow)(?:\/curated)?\/|brand-covers\/)?[a-z0-9-]+\.(?:jpg|jpeg|png|webp)$/.test(value)) return value;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

function settings(input) {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  const description = typeof input.description === 'string' ? input.description.trim() : '';
  const whatsapp = input.whatsapp ? normalizeOrderNumber(input.whatsapp) : '';
  const logo = image(input.logo);
  const cover = image(input.cover);
  const headline = typeof input.headline === 'string' ? input.headline.trim() : '';
  const banner = typeof input.banner === 'string' ? input.banner.trim() : '';
  const bannerEnabled = typeof input.bannerEnabled === 'boolean' ? input.bannerEnabled : true;
  const accent = input.accent || '';
  const categoryLabels = input.categoryLabels ?? {};
  if (!name || name.length > 100 || description.length > 300 || whatsapp === null ||
      logo === null || cover === null || headline.length > 100 || banner.length > 120 ||
      (accent && !/^#[a-fA-F0-9]{6}$/.test(accent)) || typeof input.published !== 'boolean' ||
      !categoryLabels || typeof categoryLabels !== 'object' || Array.isArray(categoryLabels) ||
      Object.keys(categoryLabels).length > 24 || Object.entries(categoryLabels).some(([key,value]) =>
        !slugPattern.test(key) || key.length > 50 || typeof value !== 'string' || value.trim().length > 60)) return null;
  return { name, description, whatsapp, published: input.published, appearance: { logo, cover, headline, banner, bannerEnabled, accent, categoryLabels } };
}

async function ownsMedia(db, shopId, urls) {
  for (const url of new Set(urls)) {
    const match = mediaPath.exec(url);
    if (match && !await db.prepare('SELECT id FROM workspace_shop_media WHERE id = ? AND shop_id = ?')
      .bind(match[1], shopId).first()) return false;
  }
  return true;
}

async function markCustomCatalog(db, shopId) {
  const existing = await shopAppearance(db, shopId);
  if (existing.customCatalog) return;
  await db.prepare('INSERT INTO workspace_shop_appearance VALUES (?, ?) ON CONFLICT(shop_id) DO UPDATE SET document = excluded.document')
    .bind(shopId, JSON.stringify({ ...existing, customCatalog: true })).run();
}

async function logAudit(db, shopId, action, summary) {
  try {
    const now = Math.floor(Date.now() / 1000);
    await db.prepare('INSERT INTO admin_audit_log VALUES (?, ?, ?, ?, ?)')
      .bind(crypto.randomUUID(), shopId, action, String(summary).slice(0, 200), now).run();
    await db.prepare('DELETE FROM admin_audit_log WHERE shop_id = ? AND id NOT IN (SELECT id FROM admin_audit_log WHERE shop_id = ? ORDER BY created_at DESC LIMIT 100)')
      .bind(shopId, shopId).run();
  } catch { /* audit table optional before migration */ }
}

async function readAuditLog(db, shopId) {
  try {
    const { results } = await db.prepare('SELECT id, action, summary, created_at FROM admin_audit_log WHERE shop_id = ? ORDER BY created_at DESC LIMIT 20')
      .bind(shopId).all();
    return results;
  } catch { return []; }
}

async function pruneUnusedMedia(db, env, shopId) {
  try {
    const [products, appearance, mediaRows] = await Promise.all([
      shopCatalog(db, shopId),
      shopAppearance(db, shopId),
      db.prepare('SELECT id FROM workspace_shop_media WHERE shop_id = ?').bind(shopId).all()
    ]);
    const used = new Set();
    const collect = (val) => {
      const m = mediaPath.exec(val || '');
      if (m) used.add(m[1]);
    };
    collect(appearance.logo);
    collect(appearance.cover);
    for (const p of products) {
      for (const g of p.gallery || []) collect(g);
      for (const v of p.variants || []) {
        collect(v.image);
        for (const g of v.gallery || []) collect(g);
      }
    }
    const stale = (mediaRows.results || []).map((r) => r.id).filter((id) => !used.has(id));
    for (const id of stale) {
      await db.prepare('DELETE FROM workspace_shop_media WHERE id = ? AND shop_id = ?').bind(id, shopId).run();
      if (env.SHOP_IMAGES) await env.SHOP_IMAGES.delete('shop-media/' + shopId + '/' + id + '.jpg').catch(() => {});
    }
  } catch { /* non-fatal cleanup */ }
}

export async function onRequest({ request, env }) {
  if (!['GET', 'PUT'].includes(request.method)) return json({ error: 'Method not allowed.' }, 405);
  const url = new URL(request.url);
  if (request.method === 'PUT' && request.headers.get('Origin') !== url.origin) return json({ error: 'Invalid request origin.' }, 403);
  const db = env.CATALOG_DB;
  if (!db) return json({ error: 'Shop storage has not been configured.' }, 503);
  try {
    const [owner, operator] = await Promise.all([workspaceOwner(request, db), adminSessionHash(request, env)]);
    if (!owner && !operator) return json({ error: 'Sign in to continue.' }, 401);
    const shop = await findShop(db, url.searchParams.get('shop'), owner, Boolean(operator));
    if (!shop) return json({ error: 'Shop not found.' }, 404);
    if (request.method === 'GET') {
      const [products, appearance, auditLog] = await Promise.all([shopCatalog(db, shop.id), shopAppearance(db, shop.id), readAuditLog(db, shop.id)]);
      const list = shop.slug === 'maknoon-jamil' && !appearance.customCatalog ? withMaknoonPhotoBatch(products) : products;
      return json({ shop, products: list, appearance, auditLog, isOperator: Boolean(operator) });
    }
    const input = await request.json().catch(() => null);
    if (!input) return json({ error: 'Invalid request.' }, 400);
    if (input.action === 'upload-photo') {
      if (typeof input.data !== 'string' || input.data.length > 900000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(input.data)) {
        return json({ error: 'Choose a smaller photo.' }, 400);
      }
      let bytes;
      try { bytes = atob(input.data); } catch { return json({ error: 'Invalid photo.' }, 400); }
      if (!bytes.startsWith('\xff\xd8\xff')) return json({ error: 'This photo could not be converted to JPEG.' }, 400);
      const id = crypto.randomUUID();
      const photo = Uint8Array.from(bytes, (byte) => byte.charCodeAt(0));
      const key = 'shop-media/' + shop.id + '/' + id + '.jpg';
      if (env.SHOP_IMAGES) await env.SHOP_IMAGES.put(key, photo, { httpMetadata: { contentType: 'image/jpeg' } });
      try {
        await db.prepare('INSERT INTO workspace_shop_media VALUES (?, ?, ?)')
          .bind(id, shop.id, env.SHOP_IMAGES ? new Uint8Array([0]).buffer : photo.buffer).run();
      } catch (error) {
        if (env.SHOP_IMAGES) await env.SHOP_IMAGES.delete(key).catch(() => {});
        throw error;
      }
      return json({ url: '/shop-media/' + id }, 201);
    }
    if (input.action === 'clear-all-images') {
      const appearance = await shopAppearance(db, shop.id);
      const existingProducts = await shopCatalog(db, shop.id);
      const sourceProducts = shop.slug === 'maknoon-jamil' && !appearance.customCatalog
        ? withMaknoonPhotoBatch(existingProducts)
        : existingProducts;
      const statements = sourceProducts.map(({ revision, position, ...product }, index) => {
        const cleared = {
          ...product,
          variants: product.variants.map(({ gallery, ...variant }) => ({ ...variant, image: '' }))
        };
        delete cleared.gallery;
        const pos = Number.isSafeInteger(position) ? position : index * 10;
        return revision > 0
          ? db.prepare('UPDATE workspace_shop_products SET document = ?, revision = revision + 1 WHERE shop_id = ? AND product_id = ?')
            .bind(JSON.stringify(cleared), shop.id, product.id)
          : db.prepare('INSERT INTO workspace_shop_products VALUES (?, ?, ?, 1, ?) ON CONFLICT DO NOTHING')
            .bind(shop.id, product.id, JSON.stringify(cleared), pos);
      });
      for (let i = 0; i < statements.length; i += 50) {
        await db.batch(statements.slice(i, i + 50));
      }
      await markCustomCatalog(db, shop.id);
      await pruneUnusedMedia(db, env, shop.id);
      await logAudit(db, shop.id, 'clear-all-images', `Cleared all product photos in ${shop.name}`);
      const updated = await shopCatalog(db, shop.id);
      return json({ ok: true, products: updated });
    }
    if (input.action === 'settings') {
      const update = settings(input);
      if (!update) return json({ error: 'Check the storefront settings and photo links.' }, 400);
      const { name, description, whatsapp, published, appearance } = update;
      if (!await ownsMedia(db, shop.id, [appearance.logo, appearance.cover])) return json({ error: 'Upload photos for this shop.' }, 400);
      const currentAppearance = await shopAppearance(db, shop.id);
      const mergedAppearance = currentAppearance.customCatalog ? { ...appearance, customCatalog: true } : appearance;
      await db.batch([
        db.prepare('UPDATE storefront_workspaces SET name = ?, description = ?, whatsapp = ?, published = ? WHERE id = ?')
          .bind(name, description, whatsapp, Number(published), shop.id),
        db.prepare('INSERT INTO workspace_shop_appearance VALUES (?, ?) ON CONFLICT(shop_id) DO UPDATE SET document = excluded.document')
          .bind(shop.id, JSON.stringify(mergedAppearance))
      ]);
      await logAudit(db, shop.id, 'settings', `Updated brand settings for ${name}`);
      return json({ shop: { ...shop, name, description, whatsapp, published }, appearance: mergedAppearance });
    }
    if (input.action === 'reorder-products' && Array.isArray(input.order)) {
      const statements = input.order
        .filter((item) => item && typeof item.id === 'string' && Number.isSafeInteger(item.position) && item.position >= 0 && item.position <= 100000)
        .map((item) => db.prepare('UPDATE workspace_shop_products SET position = ? WHERE shop_id = ? AND product_id = ?').bind(item.position, shop.id, item.id));
      for (let i = 0; i < statements.length; i += 50) await db.batch(statements.slice(i, i + 50));
      await logAudit(db, shop.id, 'reorder-products', `Reordered ${statements.length} products`);
      return json({ ok: true, products: await shopCatalog(db, shop.id) });
    }
    if (input.action === 'bulk-products' && Array.isArray(input.ids) && typeof input.operation === 'string') {
      const ids = [...new Set(input.ids.filter((id) => typeof id === 'string' && id.length <= 64))];
      if (!ids.length) return json({ error: 'Select at least one product.' }, 400);
      const current = await shopCatalog(db, shop.id);
      const targetMap = new Map(current.map((p) => [p.id, p]));
      const statements = [];
      for (const id of ids) {
        const prod = targetMap.get(id);
        if (!prod) continue;
        if (input.operation === 'delete') {
          statements.push(db.prepare('DELETE FROM workspace_shop_products WHERE shop_id = ? AND product_id = ?').bind(shop.id, id));
        } else {
          const updated = { ...prod };
          if (input.operation === 'hide') updated.hidden = true;
          else if (input.operation === 'show') updated.hidden = false;
          else if (input.operation === 'available') updated.available = true;
          else if (input.operation === 'unavailable') updated.available = false;
          else if (input.operation === 'category' && typeof input.category === 'string' && slugPattern.test(input.category.trim())) {
            updated.category = input.category.trim();
          } else continue;
          const cleanDoc = validateProduct({ ...updated, revision: prod.revision }, { workspace: true });
          statements.push(db.prepare('UPDATE workspace_shop_products SET document = ?, revision = revision + 1 WHERE shop_id = ? AND product_id = ?')
            .bind(JSON.stringify(cleanDoc), shop.id, id));
        }
      }
      for (let i = 0; i < statements.length; i += 50) await db.batch(statements.slice(i, i + 50));
      await markCustomCatalog(db, shop.id);
      if (input.operation === 'delete') await pruneUnusedMedia(db, env, shop.id);
      await logAudit(db, shop.id, `bulk-${input.operation}`, `Bulk ${input.operation} on ${statements.length} product(s)`);
      return json({ ok: true, products: await shopCatalog(db, shop.id) });
    }
    if (input.action === 'import-catalog' && Array.isArray(input.products)) {
      if (input.products.length > 200) return json({ error: 'Import at most 200 products at once.' }, 400);
      const statements = [];
      for (let i = 0; i < input.products.length; i += 1) {
        const raw = input.products[i];
        const pos = Number.isSafeInteger(raw.position) ? raw.position : i * 10;
        const clean = validateProduct({ ...raw, revision: 0 }, { workspace: true });
        statements.push(db.prepare('INSERT INTO workspace_shop_products VALUES (?, ?, ?, 1, ?) ON CONFLICT(shop_id, product_id) DO UPDATE SET document = excluded.document, revision = workspace_shop_products.revision + 1, position = excluded.position')
          .bind(shop.id, clean.id, JSON.stringify(clean), pos));
      }
      for (let i = 0; i < statements.length; i += 50) await db.batch(statements.slice(i, i + 50));
      await markCustomCatalog(db, shop.id);
      await logAudit(db, shop.id, 'import-catalog', `Imported ${statements.length} product(s)`);
      return json({ ok: true, products: await shopCatalog(db, shop.id) });
    }
    if (input.action === 'delete-product' && typeof input.id === 'string' && Number.isSafeInteger(input.revision) && input.revision > 0) {
      const row = await db.prepare('DELETE FROM workspace_shop_products WHERE shop_id = ? AND product_id = ? AND revision = ? RETURNING product_id')
        .bind(shop.id, input.id, input.revision).first();
      if (!row) return json({ error: 'Product changed. Refresh before removing it.' }, 409);
      await markCustomCatalog(db, shop.id);
      await pruneUnusedMedia(db, env, shop.id);
      await logAudit(db, shop.id, 'delete-product', `Deleted product ${input.id}`);
      return json({ ok: true });
    }
    if (input.action !== 'save-product') return json({ error: 'Invalid shop action.' }, 400);
    let product;
    try { product = validateProduct(input.product, { workspace: true }); }
    catch (error) { return json({ error: error.message }, 400); }
    const usedPhotos = [...product.variants.flatMap(({ image, gallery = [] }) => [image, ...gallery]), ...(product.gallery || [])].filter(Boolean);
    if (!await ownsMedia(db, shop.id, usedPhotos)) return json({ error: 'Upload photos for this shop.' }, 400);
    const { revision, position } = input.product;
    if (!Number.isSafeInteger(position) || position < 0 || position > 100000) return json({ error: 'Use a valid display order.' }, 400);
    const saved = revision === 0
      ? await db.prepare('INSERT INTO workspace_shop_products VALUES (?, ?, ?, 1, ?) ON CONFLICT DO NOTHING RETURNING revision')
        .bind(shop.id, product.id, JSON.stringify(product), position).first()
      : await db.prepare('UPDATE workspace_shop_products SET document = ?, revision = revision + 1, position = ? WHERE shop_id = ? AND product_id = ? AND revision = ? RETURNING revision')
        .bind(JSON.stringify(product), position, shop.id, product.id, revision).first();
    if (!saved) return json({ error: 'Product changed or the URL is already taken. Refresh before saving.' }, 409);
    if (shop.slug === 'maknoon-jamil' || shop.slug === 'pop-and-petals') await markCustomCatalog(db, shop.id);
    await logAudit(db, shop.id, revision === 0 ? 'create-product' : 'update-product', `${revision === 0 ? 'Created' : 'Updated'} ${product.name}`);
    return json({ product: { ...product, revision: saved.revision, position } });
  } catch {
    return json({ error: 'Shop storage is unavailable. Check the deployment and database migration.' }, 503);
  }
}
