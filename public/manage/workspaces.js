import { photoData } from '/lib/photo-upload.js';
import { formatNaira } from '/lib/shop.js';

const find = (id) => document.getElementById(id);
const platform = /^\/(?:admin|platform-admin)\/?$/.test(location.pathname);
const routeSlugMatch = location.pathname.match(/^\/manage\/([a-z0-9-]+)\/?$/);
const routeSlug = routeSlugMatch ? routeSlugMatch[1] : null;
if (platform) document.title = 'Storefront admin';

function hexToHsl(hex) {
  const clean = /^#[0-9a-fA-F]{6}$/.test(hex) ? hex : '#555555';
  const r = parseInt(clean.slice(1, 3), 16) / 255;
  const g = parseInt(clean.slice(3, 5), 16) / 255;
  const b = parseInt(clean.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  let h = 0, s = 0;
  const l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
    else if (max === g) h = ((b - r) / d + 2) / 6;
    else h = ((r - g) / d + 4) / 6;
  }
  return [Math.round(h * 360), Math.round(s * 100), Math.round(l * 100)];
}

function hslToHex(h, s, l) {
  s /= 100; l /= 100;
  const k = (n) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => Math.round(255 * (l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1)))).toString(16).padStart(2, '0');
  return `#${f(0)}${f(8)}${f(4)}`;
}

const adminRoot = document.querySelector('.admin');
const signIn = find('sign-in');
const register = find('register');
const accept = find('accept');
const platformSignIn = find('platform-sign-in');
const workspace = find('workspace');
const notice = find('notice');
const setup = !platform && new URLSearchParams(location.search).get('setup') === '1';
const invite = new URLSearchParams(location.hash.slice(1)).get('invite');
if (invite) history.replaceState(null, '', location.pathname + location.search);
let hasInvite = Boolean(invite);

let shops = [];
let owners = [];
let activeShop = null;
let activeAppearance = {};
let activeProducts = [];
let activeFilter = 'all';
let editingProduct = null;
let bootstrappedOnce = false;
let uploadingPhotos = 0;
let productDirty = false;
let settingsDirty = false;
let clearProductGallery = false;
let noticeTimer = null;

new MutationObserver(() => {
  clearTimeout(noticeTimer);
  if (notice.textContent && adminRoot.hasAttribute('data-signed-in') && uploadingPhotos === 0) {
    noticeTimer = setTimeout(() => { notice.textContent = ''; }, 5000);
  }
}).observe(notice, { childList: true, characterData: true, subtree: true });

for (const toggle of document.querySelectorAll('.toggle-password')) {
  toggle.onclick = () => {
    const input = toggle.parentElement.querySelector('input');
    const showing = input.type === 'text';
    input.type = showing ? 'password' : 'text';
    toggle.textContent = showing ? 'Show' : 'Hide';
    toggle.setAttribute('aria-label', showing ? 'Show password' : 'Hide password');
  };
}

function setUploadState(delta) {
  uploadingPhotos = Math.max(0, uploadingPhotos + delta);
  const saveProduct = find('modal-save');
  const saveSettings = find('settings-save');
  if (saveProduct) {
    saveProduct.disabled = uploadingPhotos > 0;
    saveProduct.textContent = uploadingPhotos > 0 ? 'Uploading photo…' : 'Save product';
  }
  if (saveSettings) {
    saveSettings.disabled = uploadingPhotos > 0;
    saveSettings.textContent = uploadingPhotos > 0 ? 'Uploading photo…' : 'Save brand settings';
  }
}

const slugify = (value) => value.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

async function request(body) {
  const response = await fetch('/api/workspaces' + (platform && !body ? '?platform=1' : ''), body ? {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  } : undefined);
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(result.error || 'The workspace service is unavailable.'), { status: response.status, canInvite: result.canInvite === true });
  return result;
}

async function shopApi(method = 'GET', body) {
  const response = await fetch('/api/shop-catalog?shop=' + encodeURIComponent(activeShop.slug), {
    method,
    ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {})
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'Catalog update failed.');
  return data;
}

function submit(target, action) {
  target.onsubmit = async (event) => {
    event.preventDefault();
    const button = target.querySelector('button[type=submit]');
    if (button) button.disabled = true;
    notice.textContent = '';
    try { await action(); } catch (error) { notice.textContent = error.message; }
    finally { if (button) button.disabled = false; }
  };
}

for (const btn of document.querySelectorAll('[data-close-modal]')) {
  btn.onclick = () => {
    const id = btn.dataset.closeModal;
    if (id === 'product-modal' && productDirty && !window.confirm('Discard unsaved changes to this product?')) return;
    if (id === 'settings-modal' && settingsDirty && !window.confirm('Discard unsaved brand settings?')) return;
    find(id).close();
  };
}

find('product-form').addEventListener('input', () => { productDirty = true; });
find('product-form').addEventListener('change', () => { productDirty = true; });
find('settings-form').addEventListener('input', () => { settingsDirty = true; });
find('settings-form').addEventListener('change', () => { settingsDirty = true; });

function renderBrandBar() {
  const bar = find('brand-bar');
  const buttons = shops.map((shop) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = shop.name + (shop.published ? '' : ' (Draft)');
    btn.setAttribute('aria-current', String(activeShop?.slug === shop.slug));
    btn.onclick = () => selectShop(shop.slug);
    return btn;
  });
  const addBtn = document.createElement('button');
  addBtn.type = 'button';
  addBtn.textContent = '+ New storefront';
  addBtn.onclick = () => {
    find('new-shop-form').reset();
    find('new-shop-modal').showModal();
  };
  bar.replaceChildren(...buttons, addBtn);
}

function renderFilters() {
  const container = find('category-filters');
  const labels = activeAppearance.categoryLabels || {};
  const categories = [...new Set(activeProducts.map((p) => p.category).filter(Boolean))];
  const filters = [
    ['all', 'All'],
    ...categories.map((cat) => [cat, labels[cat] || cat.replace(/-/g, ' ')]),
    ['hidden', 'Hidden'],
    ['no-image', 'Missing photos']
  ];
  const buttons = filters.map(([key, label]) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = label;
    btn.setAttribute('aria-pressed', String(activeFilter === key));
    btn.onclick = () => { activeFilter = key; renderFilters(); renderProductGrid(); };
    return btn;
  });
  container.replaceChildren(...buttons);
}

function renderProductGrid() {
  const query = find('product-search').value.trim().toLowerCase();
  const visible = activeProducts.filter((product) => {
    if (query && !product.name.toLowerCase().includes(query) && !product.description.toLowerCase().includes(query)) return false;
    if (activeFilter === 'hidden') return product.hidden;
    if (activeFilter === 'no-image') return product.variants.some((v) => !v.image);
    if (activeFilter !== 'all') return product.category === activeFilter;
    return true;
  });
  find('product-count').textContent = `${visible.length} of ${activeProducts.length} products shown`;
  const cards = visible.map((product) => {
    const card = document.createElement('article');
    card.className = 'product';
    const first = product.variants[0] || { id: 'default', name: 'Default', swatch: '#555555', image: '' };

    const media = document.createElement('div');
    media.className = 'product-media';
    media.setAttribute('role', 'button');
    media.tabIndex = 0;
    media.onclick = () => openProductModal(product);
    media.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openProductModal(product); } };
    const img = document.createElement('img');
    img.src = first.image || '/brand/shop-mark.svg';
    img.alt = product.name;
    img.loading = 'lazy';
    media.append(img);
    if (product.hidden || product.available === false || !first.image) {
      const badge = document.createElement('span');
      badge.className = 'admin-badge';
      badge.textContent = product.hidden ? 'Hidden' : product.available === false ? 'Unavailable' : 'No photo';
      media.append(badge);
    }

    const body = document.createElement('div');
    body.className = 'product-body';
    const titleWrap = document.createElement('div');
    titleWrap.className = 'product-title';
    titleWrap.setAttribute('role', 'button');
    titleWrap.tabIndex = 0;
    titleWrap.onclick = () => openProductModal(product);
    titleWrap.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openProductModal(product); } };
    const h3 = document.createElement('h3');
    h3.textContent = product.name;
    const price = document.createElement('span');
    price.textContent = product.price === null ? 'Ask on WhatsApp' : formatNaira(product.price);
    titleWrap.append(h3, price);

    const desc = document.createElement('p');
    desc.className = 'description';
    desc.textContent = product.description;

    const colours = document.createElement('fieldset');
    colours.className = 'colours';
    const legend = document.createElement('legend');
    legend.textContent = 'Colour ';
    const selectedLabel = document.createElement('span');
    selectedLabel.textContent = first.name;
    legend.append(selectedLabel);
    const swatches = document.createElement('div');
    swatches.className = 'swatches';
    product.variants.slice(0, 8).forEach((variant, index) => {
      const label = document.createElement('label');
      label.className = 'swatch';
      label.title = variant.name;
      const radio = document.createElement('input');
      radio.type = 'radio';
      radio.name = `card-${product.id}-colour`;
      radio.checked = index === 0;
      radio.onchange = () => {
        img.src = variant.image || '/brand/shop-mark.svg';
        selectedLabel.textContent = variant.name;
      };
      const dot = document.createElement('span');
      dot.style.setProperty('--swatch', variant.swatch);
      label.append(radio, dot);
      swatches.append(label);
    });
    if (product.variants.length > 8) {
      const more = document.createElement('span');
      more.className = 'swatch-more';
      more.textContent = `+${product.variants.length - 8}`;
      swatches.append(more);
    }
    colours.append(legend, swatches);

    const actions = document.createElement('div');
    actions.className = 'admin-card-actions';
    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'primary';
    editBtn.textContent = 'Edit';
    editBtn.onclick = () => openProductModal(product);

    const hideBtn = document.createElement('button');
    hideBtn.type = 'button';
    hideBtn.textContent = product.hidden ? 'Show' : 'Hide';
    hideBtn.onclick = async () => {
      try {
        const { product: saved } = await shopApi('PUT', { action: 'save-product', product: { ...product, hidden: !product.hidden } });
        activeProducts = activeProducts.map((p) => p.id === saved.id ? saved : p);
        renderProductGrid();
        notice.textContent = `${saved.name} is now ${saved.hidden ? 'hidden' : 'visible'}.`;
      } catch (error) { notice.textContent = error.message; }
    };

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'danger';
    delBtn.textContent = 'Delete';
    delBtn.onclick = async () => {
      if (!window.confirm(`Delete ${product.name}?`)) return;
      try {
        await shopApi('PUT', { action: 'delete-product', id: product.id, revision: product.revision });
        activeProducts = activeProducts.filter((p) => p.id !== product.id);
        renderFilters();
        renderProductGrid();
        notice.textContent = `${product.name} deleted.`;
      } catch (error) { notice.textContent = error.message; }
    };

    actions.append(editBtn, hideBtn, delBtn);
    body.append(titleWrap, desc, colours, actions);
    card.append(media, body);
    return card;
  });
  find('product-grid').replaceChildren(...cards);
}

function renderActiveStorefront() {
  const section = find('active-storefront');
  if (!activeShop) { section.hidden = true; return; }
  section.hidden = false;
  section.className = activeShop.slug === 'pop-and-petals' ? 'pop-petals-theme'
    : activeShop.slug === 'flawless-glow-co' ? 'flawless-glow-theme' : '';
  find('hero-kicker').textContent = activeShop.published ? 'Published storefront' : 'Private draft';
  find('hero-title').textContent = activeShop.name;
  find('hero-desc').textContent = activeShop.description || activeAppearance.headline || '';
  find('btn-toggle-publish').textContent = activeShop.published ? 'Unpublish' : 'Publish';
  const curated = ['maknoon-jamil', 'pop-and-petals', 'flawless-glow-co'].includes(activeShop.slug);
  const liveHref = (activeShop.published && curated ? '/' + activeShop.slug + '/' : '/shops/' + encodeURIComponent(activeShop.slug) + '/') + (activeShop.published ? '' : '?preview=1');
  find('hero-view-link').href = liveHref;
  find('view-live').href = liveHref;
  renderFilters();
  renderProductGrid();
}

async function selectShop(slug) {
  const target = shops.find((s) => s.slug === slug) || shops[0];
  if (!target) { activeShop = null; renderActiveStorefront(); return; }
  activeShop = target;
  activeFilter = 'all';
  renderBrandBar();
  const data = await shopApi('GET');
  activeShop = data.shop;
  activeAppearance = data.appearance || {};
  activeProducts = data.products || [];
  renderActiveStorefront();
}

function addVariantRow(variant) {
  const row = find('modal-variant-tpl').content.firstElementChild.cloneNode(true);
  row.dataset.id = variant.id;
  const imageInput = row.querySelector('[name=image]');
  const img = row.querySelector('img');
  const swatchInput = row.querySelector('[name=swatch]');
  const hexInput = row.querySelector('[name=hex]');
  const hSlider = row.querySelector('[data-hsl="h"]');
  const sSlider = row.querySelector('[data-hsl="s"]');
  const lSlider = row.querySelector('[data-hsl="l"]');
  const eyeBtn = row.querySelector('[data-eyedropper]');

  const applyHex = (raw) => {
    if (!/^#[0-9a-fA-F]{6}$/.test(raw)) return;
    const norm = raw.toLowerCase();
    swatchInput.value = norm;
    hexInput.value = norm.toUpperCase();
    const [h, s, l] = hexToHsl(norm);
    hSlider.value = h;
    sSlider.value = s;
    lSlider.value = l;
  };

  row.querySelector('[name=colour]').value = variant.name || '';
  applyHex(variant.swatch || '#555555');
  swatchInput.oninput = () => applyHex(swatchInput.value);
  hexInput.oninput = () => {
    const val = hexInput.value.startsWith('#') ? hexInput.value : '#' + hexInput.value;
    if (/^#[0-9a-fA-F]{6}$/.test(val)) applyHex(val);
  };
  const syncFromHsl = () => applyHex(hslToHex(Number(hSlider.value), Number(sSlider.value), Number(lSlider.value)));
  hSlider.oninput = sSlider.oninput = lSlider.oninput = syncFromHsl;

  if ('EyeDropper' in window) {
    eyeBtn.hidden = false;
    eyeBtn.onclick = async () => {
      try {
        const result = await new window.EyeDropper().open();
        if (result?.sRGBHex) applyHex(result.sRGBHex);
      } catch { /* user cancelled */ }
    };
  }

  const recentSwatches = [...new Set(activeProducts.flatMap((p) => p.variants.map((v) => v.swatch)).filter((s) => /^#[0-9a-fA-F]{6}$/.test(s)))].slice(0, 10);
  const recentBox = row.querySelector('.recent-colours');
  if (recentSwatches.length) {
    recentBox.hidden = false;
    const label = document.createElement('span');
    label.className = 'recent-colours-label';
    label.textContent = 'Shop colours:';
    const chips = recentSwatches.map((hex) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'recent-colour-chip';
      chip.style.background = hex;
      chip.title = hex.toUpperCase();
      chip.setAttribute('aria-label', `Use colour ${hex}`);
      chip.onclick = () => { applyHex(hex); productDirty = true; };
      return chip;
    });
    recentBox.replaceChildren(label, ...chips);
  }

  const defaultRadio = row.querySelector('[data-default]');
  defaultRadio.onchange = () => {
    for (const r of find('modal-variants').children) {
      r.dataset.main = r.querySelector('[data-default]')?.checked ? 'true' : 'false';
    }
  };

  imageInput.value = variant.image || '';
  const syncImg = () => {
    const val = imageInput.value.trim();
    img.src = /^(https:\/\/|\/(?:images|previews|shop-media)\/)/.test(val) ? val : '/brand/shop-mark.svg';
  };
  syncImg();
  imageInput.onchange = syncImg;
  row.querySelector('[type=file]').onchange = async (event) => {
    const file = event.target.files[0];
    if (!file) return;
    setUploadState(1);
    notice.textContent = 'Uploading photo…';
    try {
      const data = await photoData(file);
      const { url } = await shopApi('PUT', { action: 'upload-photo', data });
      imageInput.value = url;
      syncImg();
      notice.textContent = 'Photo uploaded. Click Save product to apply.';
    } catch (error) { notice.textContent = error.message; }
    finally {
      setUploadState(-1);
      event.target.value = '';
    }
  };
  row.querySelector('[data-clear-photo]').onclick = () => {
    imageInput.value = '';
    syncImg();
  };
  row.querySelector('.remove').onclick = () => {
    if (find('modal-variants').children.length > 1) row.remove();
    else notice.textContent = 'Keep at least one colour.';
  };
  row.querySelector('[data-up]').onclick = () => {
    if (row.previousElementSibling) find('modal-variants').insertBefore(row, row.previousElementSibling);
  };
  row.querySelector('[data-down]').onclick = () => {
    if (row.nextElementSibling) find('modal-variants').insertBefore(row.nextElementSibling, row);
  };
  find('modal-variants').append(row);
}

function openProductModal(product) {
  editingProduct = product;
  productDirty = false;
  clearProductGallery = false;
  const form = find('product-form');
  find('product-modal-title').textContent = product.name ? `Edit: ${product.name}` : 'New product';
  form.elements.name.value = product.name || '';
  form.elements.price.value = product.price ?? '';
  form.elements.category.value = product.category || 'general';
  form.elements.position.value = product.position ?? 0;
  form.elements.description.value = product.description || '';
  form.elements.available.checked = product.available !== false;
  form.elements.hidden.checked = Boolean(product.hidden);
  find('modal-delete').hidden = !product.revision;
  find('modal-duplicate').hidden = !product.revision;
  const galleryCount = (product.gallery?.length || 0) + product.variants.reduce((sum, v) => sum + (v.gallery?.length || 0), 0);
  const galleryBox = find('modal-gallery-box');
  galleryBox.hidden = galleryCount === 0;
  find('modal-gallery-info').textContent = `${galleryCount} detail gallery photo${galleryCount === 1 ? '' : 's'} attached to product page.`;
  const container = find('modal-variants');
  container.replaceChildren();
  product.variants.forEach(addVariantRow);
  const firstRow = container.firstElementChild;
  if (firstRow) {
    firstRow.querySelector('[data-default]')?.setAttribute('checked', '');
    firstRow.dataset.main = 'true';
  }
  find('product-modal').showModal();
}

find('btn-add-product').onclick = () => {
  openProductModal({
    id: '', revision: 0, position: Math.min(100000, (activeProducts.at(-1)?.position ?? 0) + 10),
    available: true, hidden: false, category: activeProducts[0]?.category || 'general',
    variants: [{ id: crypto.randomUUID(), name: 'Default', swatch: '#304238', image: '' }]
  });
};

find('modal-add-colour').onclick = () => {
  if (find('modal-variants').children.length >= 32) return;
  addVariantRow({ id: crypto.randomUUID(), name: '', swatch: '#555555', image: '' });
};

find('modal-clear-images').onclick = () => {
  if (!window.confirm('Remove all photos from this product? Click Save product afterwards.')) return;
  for (const row of find('modal-variants').children) {
    row.querySelector('[name=image]').value = '';
    row.querySelector('img').src = '/brand/shop-mark.svg';
  }
  clearProductGallery = true;
  find('modal-gallery-box').hidden = true;
  productDirty = true;
};

find('modal-clear-gallery').onclick = () => {
  if (!window.confirm('Clear all extra detail gallery photos for this product? Click Save product afterwards.')) return;
  clearProductGallery = true;
  find('modal-gallery-box').hidden = true;
  productDirty = true;
  notice.textContent = 'Detail gallery cleared. Click Save product to apply.';
};

find('modal-duplicate').onclick = () => {
  if (!editingProduct) return;
  openProductModal({
    ...editingProduct, id: '', revision: 0,
    name: (editingProduct.name + ' (Copy)').slice(0, 100),
    position: Math.min(100000, (activeProducts.at(-1)?.position ?? 0) + 10),
    variants: editingProduct.variants.map((v) => ({ ...v, id: crypto.randomUUID() }))
  });
};

find('modal-delete').onclick = async () => {
  if (!editingProduct?.revision || !window.confirm(`Delete ${editingProduct.name}?`)) return;
  try {
    await shopApi('PUT', { action: 'delete-product', id: editingProduct.id, revision: editingProduct.revision });
    activeProducts = activeProducts.filter((p) => p.id !== editingProduct.id);
    find('product-modal').close();
    renderFilters();
    renderProductGrid();
    notice.textContent = 'Product deleted.';
  } catch (error) { notice.textContent = error.message; }
};

submit(find('product-form'), async () => {
  const form = find('product-form');
  const ordered = Array.from(find('modal-variants').children);
  const chosen = ordered.find((row) => row.querySelector('[data-default]')?.checked);
  if (chosen) ordered.unshift(...ordered.splice(ordered.indexOf(chosen), 1));
  const existingVariants = new Map((editingProduct.variants || []).map((v) => [v.id, v]));
  const product = {
    ...editingProduct,
    id: editingProduct.id || (slugify(form.elements.name.value).slice(0, 46) || 'product') + '-' + crypto.randomUUID().slice(0, 8),
    name: form.elements.name.value,
    price: form.elements.price.value === '' ? null : form.elements.price.valueAsNumber,
    category: slugify(form.elements.category.value) || 'general',
    position: form.elements.position.valueAsNumber || 0,
    description: form.elements.description.value,
    available: form.elements.available.checked,
    hidden: form.elements.hidden.checked,
    ...(clearProductGallery ? { gallery: [] } : {}),
    variants: ordered.map((row) => {
      const prev = existingVariants.get(row.dataset.id);
      return {
        id: row.dataset.id,
        name: row.querySelector('[name=colour]').value,
        swatch: row.querySelector('[name=swatch]').value,
        image: row.querySelector('[name=image]').value.trim(),
        ...(clearProductGallery ? { gallery: [] } : prev?.gallery ? { gallery: prev.gallery } : {})
      };
    })
  };
  const { product: saved } = await shopApi('PUT', { action: 'save-product', product });
  activeProducts = activeProducts.some((p) => p.id === saved.id)
    ? activeProducts.map((p) => p.id === saved.id ? saved : p)
    : [...activeProducts, saved];
  activeProducts.sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
  productDirty = false;
  find('product-modal').close();
  renderFilters();
  renderProductGrid();
  notice.textContent = `${saved.name} saved.`;
});

find('btn-brand-settings').onclick = () => {
  settingsDirty = false;
  const form = find('settings-form');
  const merged = { ...activeShop, ...activeAppearance };
  for (const key of ['name', 'description', 'whatsapp', 'headline', 'banner', 'logo', 'cover']) {
    form.elements[key].value = merged[key] || '';
  }
  form.elements.accent.value = merged.accent || '#875749';
  form.elements.published.checked = Boolean(activeShop.published);
  form.elements.categoryLabels.value = Object.entries(activeAppearance.categoryLabels || {})
    .map(([k, v]) => `${k} = ${v}`).join('\n');
  find('settings-delete-shop').hidden = !platform;
  find('settings-modal').showModal();
};

for (const input of find('settings-form').querySelectorAll('[data-shop-photo]')) {
  input.onchange = async () => {
    const file = input.files[0];
    if (!file) return;
    setUploadState(1);
    notice.textContent = 'Uploading photo…';
    try {
      const data = await photoData(file);
      const { url } = await shopApi('PUT', { action: 'upload-photo', data });
      find('settings-form').elements[input.dataset.shopPhoto].value = url;
      notice.textContent = 'Photo uploaded. Save brand settings to apply.';
    } catch (error) { notice.textContent = error.message; }
    finally {
      setUploadState(-1);
      input.value = '';
    }
  };
}

submit(find('settings-form'), async () => {
  const form = find('settings-form');
  const categoryLabels = Object.fromEntries(form.elements.categoryLabels.value.split('\n').filter((l) => l.trim()).map((line) => {
    const idx = line.indexOf('=');
    if (idx < 1) throw new Error('Enter category labels as slug = Display Name.');
    return [slugify(line.slice(0, idx)), line.slice(idx + 1).trim()];
  }));
  const payload = Object.fromEntries(['name', 'description', 'whatsapp', 'headline', 'banner', 'logo', 'cover', 'accent']
    .map((k) => [k, form.elements[k].value]));
  const result = await shopApi('PUT', { action: 'settings', ...payload, categoryLabels, published: form.elements.published.checked });
  activeShop = result.shop;
  activeAppearance = result.appearance;
  shops = shops.map((s) => s.id === activeShop.id ? activeShop : s);
  settingsDirty = false;
  find('settings-modal').close();
  renderBrandBar();
  renderActiveStorefront();
  notice.textContent = 'Brand settings saved.';
});

find('settings-delete-shop').onclick = async () => {
  if (!platform || !activeShop || !window.confirm(`Delete ${activeShop.name} and all its products?`)) return;
  try {
    await request({ action: 'platform-delete-shop', id: activeShop.id });
    find('settings-modal').close();
    activeShop = null;
    notice.textContent = 'Storefront deleted.';
    await load();
  } catch (error) { notice.textContent = error.message; }
};

find('btn-toggle-publish').onclick = async () => {
  if (!activeShop) return;
  try {
    if (platform) {
      const { shop } = await request({
        action: 'platform-update-shop', id: activeShop.id,
        name: activeShop.name, description: activeShop.description, whatsapp: activeShop.whatsapp, published: !activeShop.published
      });
      activeShop = shop;
    } else {
      const { shop } = await request({
        action: 'update', id: activeShop.id,
        name: activeShop.name, description: activeShop.description, whatsapp: activeShop.whatsapp, published: !activeShop.published
      });
      activeShop = shop;
    }
    shops = shops.map((s) => s.id === activeShop.id ? activeShop : s);
    renderBrandBar();
    renderActiveStorefront();
    notice.textContent = activeShop.published ? `${activeShop.name} is now live.` : `${activeShop.name} is now a private draft.`;
  } catch (error) { notice.textContent = error.message; }
};

find('btn-clear-shop-images').onclick = async () => {
  if (!activeShop || !window.confirm(`Remove ALL existing product images from ${activeShop.name} so you can upload your own?`)) return;
  try {
    const result = await shopApi('PUT', { action: 'clear-all-images' });
    activeProducts = result.products;
    renderFilters();
    renderProductGrid();
    notice.textContent = `All existing product images removed from ${activeShop.name}. Click Edit on any product to upload your own photos.`;
  } catch (error) { notice.textContent = error.message; }
};

find('product-search').oninput = renderProductGrid;

find('new-shop-form').elements.name.oninput = () => {
  const form = find('new-shop-form');
  if (form.elements.slug.dataset.edited) return;
  form.elements.slug.value = slugify(form.elements.name.value).slice(0, 48);
};
find('new-shop-form').elements.slug.oninput = () => { find('new-shop-form').elements.slug.dataset.edited = 'true'; };

submit(find('new-shop-form'), async () => {
  const form = find('new-shop-form');
  const profile = Object.fromEntries(['name', 'description', 'whatsapp', 'slug'].map((k) => [k, form.elements[k].value]));
  const { shop } = await request({ action: platform ? 'platform-create-shop' : 'create', ...profile });
  find('new-shop-modal').close();
  shops.push(shop);
  await selectShop(shop.slug);
  notice.textContent = `${shop.name} created.`;
});

find('open-account').onclick = () => find('account-modal').showModal();

async function load() {
  try {
    const data = await request();
    shops = data.shops || [];
    owners = data.owners || [];
    const onlyPlaceholder = shops.length === 0 || (shops.length === 1 && shops[0].slug === 'batiku');
    if (platform && onlyPlaceholder && !bootstrappedOnce) {
      bootstrappedOnce = true;
      await request({ action: 'bootstrap-single-client' });
      return load();
    }
    adminRoot.setAttribute('data-signed-in', '');
    find('header-actions').hidden = false;
    platformSignIn.hidden = signIn.hidden = register.hidden = accept.hidden = true;
    workspace.hidden = hasInvite;
    accept.hidden = !hasInvite;
    find('invite-owner').hidden = !data.canInvite;
    find('change-password').hidden = platform;
    const ownerAccess = find('owner-access');
    ownerAccess.hidden = !platform || !owners.length;
    if (owners.length) {
      ownerAccess.elements.ownerId.replaceChildren(...owners.map((o) => new Option(o.email, o.id)));
      find('owner-summary').textContent = `Owner account: ${owners.map((o) => o.email).join(', ')}`;
    }
    const targetSlug = activeShop?.slug
      || (routeSlug && shops.some((s) => s.slug === routeSlug) ? routeSlug : null)
      || (shops.some((s) => s.slug === 'maknoon-jamil') ? 'maknoon-jamil' : shops[0]?.slug);
    if (targetSlug) await selectShop(targetSlug);
    else { renderBrandBar(); renderActiveStorefront(); }
  } catch (error) {
    adminRoot.removeAttribute('data-signed-in');
    find('header-actions').hidden = true;
    workspace.hidden = true;
    accept.hidden = error.status !== 401 || !hasInvite;
    signIn.hidden = platform || error.status !== 401 || hasInvite || setup;
    register.hidden = !setup || error.status !== 401 || hasInvite;
    platformSignIn.hidden = !platform || error.status !== 401;
    if (error.status !== 401) notice.textContent = error.message;
  }
}

submit(platformSignIn, async () => {
  const response = await fetch('/api/admin', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: platformSignIn.elements.password.value })
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'Unable to sign in.');
  platformSignIn.reset();
  await load();
});

submit(signIn, async () => {
  await request({ action: 'login', identity: signIn.elements.identity.value, password: signIn.elements.password.value });
  signIn.reset();
  await load();
});

submit(register, async () => {
  const fields = Object.fromEntries(['name', 'slug', 'username', 'password'].map((k) => [k, register.elements[k].value]));
  const { shop } = await request({ action: 'register', ...fields });
  register.reset();
  location.assign('/setup/?shop=' + encodeURIComponent(shop.slug));
});

submit(accept, async () => {
  await request({ action: 'accept', invite, password: accept.elements.password.value });
  hasInvite = false;
  accept.reset();
  await load();
});

submit(find('owner-access'), async () => {
  const form = find('owner-access');
  await request({ action: 'platform-reset-password', ownerId: form.elements.ownerId.value, password: form.elements.password.value });
  form.elements.password.value = '';
  notice.textContent = 'Owner password updated.';
});

submit(find('change-password'), async () => {
  const form = find('change-password');
  await request({ action: 'change-password', currentPassword: form.elements.currentPassword.value, password: form.elements.password.value });
  form.reset();
  notice.textContent = 'Password changed.';
});

submit(find('invite-owner'), async () => {
  const form = find('invite-owner');
  const { link } = await request({ action: 'invite', email: form.elements.email.value });
  form.elements.link.value = link;
  find('invite-result').hidden = false;
  form.elements.link.select();
  notice.textContent = 'Invite created (valid for 24 hours).';
});

find('sign-out').onclick = async () => {
  try {
    if (platform) await fetch('/api/admin', { method: 'DELETE' });
    else await request({ action: 'logout' });
    activeShop = null;
    await load();
  } catch (error) { notice.textContent = error.message; }
};

load();
