import { workspaceOwner } from '../api/workspaces.js';
import { adminSessionHash } from '../api/admin.js';
import { findShop, shopCatalog, shopAppearance } from '../api/shop-catalog.js';
import { storefront } from '../../src/components/storefront.js';
import { variantPage } from '../../src/components/variant-page.js';
import { page } from '../_catalog.js';
import { popPetalsBrand, withCurrentPopPetalsPhotos } from '../../src/catalog/pop-petals.js';
import { flawlessGlowBrand } from '../../src/catalog/flawless-glow.js';
import { whatsappNumber } from '../../src/lib/shop.js';
import { previewImage } from '../../src/lib/shop.js';
import { withMaknoonPhotoBatch } from '../../src/catalog/maknoon-photo-batch.js';

const notFound = () => page('<!doctype html><title>Shop not found</title><h1>Shop not found</h1>', 404);

export async function onRequestGet({ request, env, params }) {
  const [slug, section, productId, colourId] = params.path || [];
  const variantRoute = params.path?.length === 4 && section === 'products';
  if (!variantRoute && params.path?.length !== 1) return notFound();
  try {
    const url = new URL(request.url);
    const db = env.CATALOG_DB;
    const preview = url.searchParams.get('preview') === '1';
    const [owner, operator] = preview ? await Promise.all([workspaceOwner(request, db), adminSessionHash(request, env)]) : [];
    if (preview && !owner && !operator) return notFound();
    const shop = await findShop(db, slug, owner, Boolean(operator));
    if (!shop) return notFound();
    const [catalog, appearance] = await Promise.all([shopCatalog(db, shop.id), shopAppearance(db, shop.id)]);
    const curated = ['maknoon-jamil', 'pop-and-petals', 'flawless-glow-co'].includes(shop.slug);
    const home = !preview && curated ? `/${shop.slug}/` : `/shops/${shop.slug}/`;
    const curatedBrand = shop.slug === 'pop-and-petals' ? popPetalsBrand : shop.slug === 'flawless-glow-co' ? flawlessGlowBrand
      : shop.slug === 'maknoon-jamil' ? { shareImage: '/previews/brand-covers/maknoon-jamil.jpg' } : {};
    const brand = { ...curatedBrand, ...appearance, name: shop.name, description: shop.description || curatedBrand.description, home, preview, admin: `/manage/${shop.slug}/` };
    if (curatedBrand.cover && brand.cover !== curatedBrand.cover) brand.shareImage = previewImage({ image: brand.cover || catalog[0]?.variants[0]?.image || '' });
    if (shop.slug === 'maknoon-jamil' && brand.cover && brand.cover !== '/previews/maknoon-jamil-square.jpg') brand.shareImage = previewImage({ image: brand.cover });
    const products = (shop.slug === 'pop-and-petals' && !appearance.customCatalog ? withCurrentPopPetalsPhotos(catalog)
      : shop.slug === 'maknoon-jamil' && !appearance.customCatalog ? withMaknoonPhotoBatch(catalog) : catalog).filter((product) => !product.hidden);
    // All curated shops belong to one proprietor; individual numbers in D1 win.
    const orderNumber = preview ? '' : (shop.whatsapp || (curated ? whatsappNumber : ''));
    if (!variantRoute) return page(storefront(preview ? null : url.origin, products, home, orderNumber, brand));
    const product = products.find(({ id }) => id === productId);
    const variant = product?.variants.find(({ id }) => id === colourId);
    return variant ? page(variantPage(product, variant, preview ? null : url.origin, orderNumber, brand)) : notFound();
  } catch {
    return page('<!doctype html><title>Shop unavailable</title><h1>Shop temporarily unavailable</h1>', 503);
  }
}
