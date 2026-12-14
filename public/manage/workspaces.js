import { photoData } from '/lib/photo-upload.js';
import { formatNaira } from '/lib/shop.js';

const find = (id) => document.getElementById(id);
const platform = /^\/(?:admin|platform-admin)\/?$/.test(location.pathname);
const routeSlugMatch = location.pathname.match(/^\/manage\/([a-z0-9-]+)\/?$/);
const hashSlug = location.hash.replace(/^#/, '');
const routeSlug = routeSlugMatch ? routeSlugMatch[1] : (/^[a-z0-9-]+$/.test(hashSlug) ? hashSlug : null);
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

function suggestColourName(hex) {
  const [h, s, l] = hexToHsl(hex);
  if (l <= 14) return 'Midnight Black';
  if (l >= 92 && s <= 15) return 'Ivory White';
  if (s <= 12) return l < 45 ? 'Charcoal' : l < 72 ? 'Stone Grey' : 'Silver';
  const tone = l < 32 ? 'Deep ' : l > 72 ? 'Soft ' : '';
  if (h < 15 || h >= 345) return tone + (l < 35 ? 'Burgundy' : 'Crimson');
  if (h < 40) return tone + (l < 42 ? 'Terracotta' : 'Peach');
  if (h < 65) return tone + (s > 60 ? 'Gold' : 'Champagne');
  if (h < 155) return tone + (l < 38 ? 'Emerald' : 'Sage');
  if (h < 195) return tone + 'Teal';
  if (h < 255) return tone + (l < 35 ? 'Navy' : 'Sky Blue');
  if (h < 295) return tone + 'Plum';
  return tone + 'Rose';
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
let activeAuditLog = [];
let activeFilter = 'all';
let activeSort = 'position';
let editingProduct = null;
let editingGallery = [];
let bootstrappedOnce = false;
let uploadingPhotos = 0;
let productDirty = false;
let settingsDirty = false;
let selectMode = false;
let reorderMode = false;
const selectedIds = new Set();
let noticeTimer = null;
let rateLimitTimer = null;
let lastDeletedProduct = null;
const shopCounts = new Map();

function showNotice(message, { undoProduct = null } = {}) {
  clearTimeout(noticeTimer);
  notice.replaceChildren(document.createTextNode(message || ''));
  if (undoProduct) {
    const undoBtn = document.createElement('button');
    undoBtn.type = 'button';
    undoBtn.className = 'undo-btn';
    undoBtn.textContent = 'Undo';
    undoBtn.onclick = async () => {
      try {
        const { product: restored } = await shopApi('PUT', { action: 'save-product', product: { ...undoProduct, revision: 0 } });
        activeProducts.push(restored);
        activeProducts.sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
        renderFilters();
        renderProductGrid();
        showNotice(`Restored ${restored.name}.`);
      } catch (error) { showNotice(error.message); }
    };
    notice.append(undoBtn);
  }
  if (message && adminRoot.hasAttribute('data-signed-in') && uploadingPhotos === 0) {
    noticeTimer = setTimeout(() => { notice.textContent = ''; }, undoProduct ? 7000 : 5000);
  }
}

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

function checkImageDimensions(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve({ width: img.naturalWidth, height: img.naturalHeight });
    };
    img.onerror = () => { URL.revokeObjectURL(url); resolve(null); };
    img.src = url;
  });
}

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
  if (response.status === 401 && adminRoot.hasAttribute('data-signed-in') && platform) {
    find('reauth-form').reset();
    find('reauth-modal').showModal();
    throw new Error('Session expired. Please sign in to save your changes.');
  }
  if (!response.ok) throw new Error(data.error || 'Catalog update failed.');
  return data;
}

function submit(target, action) {
  target.onsubmit = async (event) => {
    event.preventDefault();
    const button = target.querySelector('button[type=submit]');
    if (button) button.disabled = true;
    showNotice('');
    try { await action(); } catch (error) { showNotice(error.message); }
    finally { if (button) button.disabled = false; }
  };
}

function tryCloseModal(id) {
  if (id === 'product-modal' && productDirty && !window.confirm('Discard unsaved changes to this product?')) return false;
  if (id === 'settings-modal' && settingsDirty && !window.confirm('Discard unsaved brand settings?')) return false;
  find(id).close();
  return true;
}

for (const btn of document.querySelectorAll('[data-close-modal]')) {
  btn.onclick = () => tryCloseModal(btn.dataset.closeModal);
}
for (const dialog of document.querySelectorAll('dialog.admin-modal')) {
  dialog.addEventListener('cancel', (event) => {
    if ((dialog.id === 'product-modal' && productDirty) || (dialog.id === 'settings-modal' && settingsDirty)) {
      event.preventDefault();
      tryCloseModal(dialog.id);
    }
  });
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
    const count = shopCounts.has(shop.slug) ? ` (${shopCounts.get(shop.slug)})` : '';
    btn.textContent = shop.name + count + (shop.published ? '' : ' (Draft)');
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
  const datalist = find('category-suggestions');
  if (datalist) datalist.replaceChildren(...categories.map((c) => new Option(labels[c] || c, c)));
  const filters = [
    ['all', 'All'],
    ...categories.map((cat) => [cat, labels[cat] || cat.replace(/-/g, ' ')]),
    ['hidden', 'Hidden'],
    ['unavailable', 'Sold out'],
    ['no-price', 'No price'],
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

function updateBulkBar() {
  const bar = find('bulk-bar');
  bar.hidden = !selectMode;
  find('bulk-count').textContent = `${selectedIds.size} selected`;
}

function getFilteredProducts() {
  const query = find('product-search').value.trim().toLowerCase();
  const list = activeProducts.filter((product) => {
    if (query && !product.name.toLowerCase().includes(query) && !product.description.toLowerCase().includes(query)) return false;
    if (activeFilter === 'hidden') return product.hidden;
    if (activeFilter === 'unavailable') return product.available === false;
    if (activeFilter === 'no-price') return product.price === null;
    if (activeFilter === 'no-image') return product.variants.some((v) => !v.image);
    if (activeFilter !== 'all') return product.category === activeFilter;
    return true;
  });
  if (activeSort === 'name') list.sort((a, b) => a.name.localeCompare(b.name));
  else if (activeSort === 'price-asc') list.sort((a, b) => (a.price ?? 1e12) - (b.price ?? 1e12));
  else if (activeSort === 'price-desc') list.sort((a, b) => (b.price ?? -1) - (a.price ?? -1));
  else if (activeSort === 'hidden') list.sort((a, b) => Number(Boolean(b.hidden)) - Number(Boolean(a.hidden)));
  return list;
}

function renderProductGrid() {
  const visible = getFilteredProducts();
  find('product-count').textContent = `${visible.length} of ${activeProducts.length} products shown`;
  updateBulkBar();
  const cards = visible.map((product, visibleIndex) => {
    const card = document.createElement('article');
    card.className = 'product';
    const first = product.variants[0] || { id: 'default', name: 'Default', swatch: '#555555', image: '' };

    const media = document.createElement('div');
    media.className = 'product-media';
    media.setAttribute('role', 'button');
    media.tabIndex = 0;
    media.onclick = (e) => {
      if (e.target.closest('.card-select-cb')) return;
      openProductModal(product);
    };
    media.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openProductModal(product); } };
    const img = document.createElement('img');
    img.src = first.image || '/brand/shop-mark.svg';
    img.alt = product.name;
    img.loading = 'lazy';
    media.append(img);

    if (selectMode) {
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.className = 'card-select-cb';
      cb.checked = selectedIds.has(product.id);
      cb.setAttribute('aria-label', `Select ${product.name}`);
      cb.onchange = () => {
        if (cb.checked) selectedIds.add(product.id);
        else selectedIds.delete(product.id);
        updateBulkBar();
      };
      media.append(cb);
    }

    if (product.hidden || product.available === false || !first.image) {
      const badge = document.createElement('span');
      badge.className = 'admin-badge';
      badge.textContent = product.hidden ? 'Hidden' : product.available === false ? 'Sold out' : 'No photo';
      media.append(badge);
    }

    const body = document.createElement('div');
    body.className = 'product-body';
    const titleWrap = document.createElement('div');
    titleWrap.className = 'product-title';
    const h3 = document.createElement('h3');
    h3.textContent = product.name;
    h3.style.cursor = 'pointer';
    h3.onclick = () => openProductModal(product);

    const price = document.createElement('span');
    price.title = 'Click to quick-edit price';
    price.style.cursor = 'pointer';
    if (product.price !== null && product.compareAtPrice && product.compareAtPrice > product.price) {
      const old = document.createElement('s');
      old.className = 'compare-price';
      old.textContent = formatNaira(product.compareAtPrice);
      price.append(old, formatNaira(product.price));
    } else {
      price.textContent = product.price === null ? 'Ask on WhatsApp' : formatNaira(product.price);
    }
    price.onclick = (e) => {
      e.stopPropagation();
      const input = document.createElement('input');
      input.type = 'number';
      input.min = '0';
      input.max = '100000000';
      input.className = 'inline-price-input';
      input.value = product.price ?? '';
      input.placeholder = 'Price';
      price.replaceWith(input);
      input.focus();
      input.select();
      const commit = async () => {
        const next = input.value === '' ? null : Number(input.value);
        if (next === product.price || (next !== null && (!Number.isSafeInteger(next) || next < 0))) {
          renderProductGrid();
          return;
        }
        try {
          const { product: saved } = await shopApi('PUT', { action: 'save-product', product: { ...product, price: next } });
          activeProducts = activeProducts.map((p) => p.id === saved.id ? saved : p);
          renderProductGrid();
          showNotice(`Updated ${saved.name} price.`);
        } catch (err) {
          showNotice(err.message);
          renderProductGrid();
        }
      };
      input.onblur = commit;
      input.onkeydown = (ev) => {
        if (ev.key === 'Enter') { ev.preventDefault(); input.blur(); }
        if (ev.key === 'Escape') { input.onblur = null; renderProductGrid(); }
      };
    };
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
      label.title = variant.name + (variant.available === false ? ' (Out of stock)' : '');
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

    if (reorderMode) {
      const upBtn = document.createElement('button');
      upBtn.type = 'button';
      upBtn.textContent = '↑ Earlier';
      upBtn.disabled = visibleIndex === 0;
      upBtn.onclick = () => moveProductOrder(product.id, -1);

      const downBtn = document.createElement('button');
      downBtn.type = 'button';
      downBtn.textContent = '↓ Later';
      downBtn.disabled = visibleIndex === visible.length - 1;
      downBtn.onclick = () => moveProductOrder(product.id, 1);

      actions.append(upBtn, downBtn);
    } else {
      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'primary';
      editBtn.textContent = 'Edit';
      editBtn.onclick = () => openProductModal(product);

      const stockBtn = document.createElement('button');
      stockBtn.type = 'button';
      stockBtn.textContent = product.available === false ? 'Restock' : 'Sold out';
      stockBtn.onclick = async () => {
        stockBtn.disabled = true;
        try {
          const { product: saved } = await shopApi('PUT', { action: 'save-product', product: { ...product, available: product.available === false } });
          activeProducts = activeProducts.map((p) => p.id === saved.id ? saved : p);
          renderProductGrid();
          showNotice(`${saved.name} marked ${saved.available ? 'in stock' : 'sold out'}.`);
        } catch (error) { showNotice(error.message); stockBtn.disabled = false; }
      };

      const hideBtn = document.createElement('button');
      hideBtn.type = 'button';
      hideBtn.textContent = product.hidden ? 'Show' : 'Hide';
      hideBtn.onclick = async () => {
        hideBtn.disabled = true;
        try {
          const { product: saved } = await shopApi('PUT', { action: 'save-product', product: { ...product, hidden: !product.hidden } });
          activeProducts = activeProducts.map((p) => p.id === saved.id ? saved : p);
          renderProductGrid();
          showNotice(`${saved.name} is now ${saved.hidden ? 'hidden' : 'visible'}.`);
        } catch (error) { showNotice(error.message); hideBtn.disabled = false; }
      };

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'danger';
      delBtn.textContent = 'Delete';
      delBtn.onclick = async () => {
        if (!window.confirm(`Delete ${product.name}?`)) return;
        delBtn.disabled = true;
        try {
          await shopApi('PUT', { action: 'delete-product', id: product.id, revision: product.revision });
          lastDeletedProduct = product;
          activeProducts = activeProducts.filter((p) => p.id !== product.id);
          shopCounts.set(activeShop.slug, activeProducts.length);
          renderBrandBar();
          renderFilters();
          renderProductGrid();
          showNotice(`${product.name} deleted.`, { undoProduct: lastDeletedProduct });
        } catch (error) { showNotice(error.message); delBtn.disabled = false; }
      };

      actions.append(editBtn, stockBtn, hideBtn, delBtn);
    }
    body.append(titleWrap, desc, colours, actions);
    card.append(media, body);
    return card;
  });
  find('product-grid').replaceChildren(...cards);
}

async function moveProductOrder(id, delta) {
  const index = activeProducts.findIndex((p) => p.id === id);
  const swapIndex = index + delta;
  if (index < 0 || swapIndex < 0 || swapIndex >= activeProducts.length) return;
  const copy = [...activeProducts];
  [copy[index], copy[swapIndex]] = [copy[swapIndex], copy[index]];
  const order = copy.map((p, i) => ({ id: p.id, position: i * 10 }));
  try {
    const res = await shopApi('PUT', { action: 'reorder-products', order });
    activeProducts = res.products;
    renderProductGrid();
    showNotice('Display order saved.');
  } catch (error) { showNotice(error.message); }
}

function renderAuditLog() {
  const list = find('audit-log-list');
  if (!activeAuditLog.length) {
    list.innerHTML = '<li><span>No recent edits recorded yet.</span></li>';
    return;
  }
  list.replaceChildren(...activeAuditLog.map((entry) => {
    const li = document.createElement('li');
    const text = document.createElement('span');
    text.textContent = entry.summary;
    const time = document.createElement('time');
    time.textContent = new Date(entry.created_at * 1000).toLocaleString();
    li.append(text, time);
    return li;
  }));
}

function renderActiveStorefront() {
  const section = find('active-storefront');
  const fab = find('mobile-fab');
  if (!activeShop) { section.hidden = true; fab.hidden = true; return; }
  section.hidden = false;
  fab.hidden = false;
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
  renderAuditLog();
}

async function selectShop(slug) {
  const target = shops.find((s) => s.slug === slug) || shops[0];
  if (!target) { activeShop = null; renderActiveStorefront(); return; }
  activeShop = target;
  activeFilter = 'all';
  selectedIds.clear();
  if (platform) history.replaceState(null, '', location.pathname + '#' + activeShop.slug);
  find('product-grid').setAttribute('aria-busy', 'true');
  renderBrandBar();
  try {
    const data = await shopApi('GET');
    activeShop = data.shop;
    activeAppearance = data.appearance || {};
    activeProducts = data.products || [];
    activeAuditLog = data.auditLog || [];
    shopCounts.set(activeShop.slug, activeProducts.length);
    renderBrandBar();
    renderActiveStorefront();
  } finally {
    find('product-grid').removeAttribute('aria-busy');
  }
}

function addVariantRow(variant) {
  const row = find('modal-variant-tpl').content.firstElementChild.cloneNode(true);
  row.dataset.id = variant.id;
  const colourInput = row.querySelector('[name=colour]');
  const imageInput = row.querySelector('[name=image]');
  const img = row.querySelector('img');
  const swatchInput = row.querySelector('[name=swatch]');
  const hexInput = row.querySelector('[name=hex]');
  const hSlider = row.querySelector('[data-hsl="h"]');
  const sSlider = row.querySelector('[data-hsl="s"]');
  const lSlider = row.querySelector('[data-hsl="l"]');
  const eyeBtn = row.querySelector('[data-eyedropper]');
  const statusEl = row.querySelector('.upload-status');
  const retryBtn = row.querySelector('[data-retry]');
  let lastFailedFile = null;

  const applyHex = (raw, suggestName = false) => {
    if (!/^#[0-9a-fA-F]{6}$/.test(raw)) return;
    const norm = raw.toLowerCase();
    swatchInput.value = norm;
    hexInput.value = norm.toUpperCase();
    const [h, s, l] = hexToHsl(norm);
    hSlider.value = h;
    sSlider.value = s;
    lSlider.value = l;
    if (suggestName && (!colourInput.value.trim() || colourInput.value === 'Default')) {
      colourInput.value = suggestColourName(norm);
    }
  };

  colourInput.value = variant.name || '';
  row.querySelector('[name=variantAvailable]').checked = variant.available !== false;
  applyHex(variant.swatch || '#555555', false);
  swatchInput.oninput = () => applyHex(swatchInput.value, true);
  hexInput.oninput = () => {
    const val = hexInput.value.startsWith('#') ? hexInput.value : '#' + hexInput.value;
    if (/^#[0-9a-fA-F]{6}$/.test(val)) applyHex(val, true);
  };
  const syncFromHsl = () => applyHex(hslToHex(Number(hSlider.value), Number(sSlider.value), Number(lSlider.value)), true);
  hSlider.oninput = sSlider.oninput = lSlider.oninput = syncFromHsl;

  if ('EyeDropper' in window) {
    eyeBtn.hidden = false;
    eyeBtn.onclick = async () => {
      try {
        const result = await new window.EyeDropper().open();
        if (result?.sRGBHex) applyHex(result.sRGBHex, true);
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
      chip.onclick = () => { applyHex(hex, true); productDirty = true; };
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

  const uploadFile = async (file) => {
    if (!file || !file.type.startsWith('image/')) return;
    lastFailedFile = null;
    retryBtn.hidden = true;
    statusEl.hidden = false;
    statusEl.textContent = 'Uploading…';
    setUploadState(1);
    const dims = await checkImageDimensions(file);
    if (dims && (dims.width < 240 || dims.height < 240)) {
      showNotice(`Heads up: ${file.name} is small (${dims.width}×${dims.height}px) and may look blurry.`);
    }
    try {
      const data = await photoData(file);
      const { url } = await shopApi('PUT', { action: 'upload-photo', data });
      imageInput.value = url;
      syncImg();
      productDirty = true;
      statusEl.hidden = true;
      showNotice('Photo uploaded. Click Save product to apply.');
    } catch (error) {
      lastFailedFile = file;
      statusEl.textContent = 'Failed';
      retryBtn.hidden = false;
      showNotice(error.message);
    } finally {
      setUploadState(-1);
    }
  };

  retryBtn.onclick = () => { if (lastFailedFile) uploadFile(lastFailedFile); };

  row.querySelector('[type=file]').onchange = async (event) => {
    const file = event.target.files[0];
    event.target.value = '';
    if (file) await uploadFile(file);
  };
  row.addEventListener('dragover', (e) => { e.preventDefault(); row.classList.add('drag-over'); });
  row.addEventListener('dragleave', () => row.classList.remove('drag-over'));
  row.addEventListener('drop', (e) => {
    e.preventDefault();
    row.classList.remove('drag-over');
    const file = e.dataTransfer?.files?.[0];
    if (file) uploadFile(file);
  });
  row.addEventListener('paste', (e) => {
    const file = [...(e.clipboardData?.items || [])].find((i) => i.type.startsWith('image/'))?.getAsFile();
    if (file) { e.preventDefault(); uploadFile(file); }
  });

  row.querySelector('[data-clear-photo]').onclick = () => {
    imageInput.value = '';
    syncImg();
    productDirty = true;
  };
  row.querySelector('.remove').onclick = () => {
    if (find('modal-variants').children.length > 1) { row.remove(); productDirty = true; }
    else showNotice('Keep at least one colour.');
  };
  row.querySelector('[data-up]').onclick = () => {
    if (row.previousElementSibling) { find('modal-variants').insertBefore(row, row.previousElementSibling); productDirty = true; }
  };
  row.querySelector('[data-down]').onclick = () => {
    if (row.nextElementSibling) { find('modal-variants').insertBefore(row.nextElementSibling, row); productDirty = true; }
  };
  find('modal-variants').append(row);
}

function renderGalleryThumbs() {
  const box = find('modal-gallery-thumbs');
  find('modal-gallery-info').textContent = `Detail gallery photos (${editingGallery.length})`;
  find('modal-clear-gallery').hidden = editingGallery.length === 0;
  box.replaceChildren(...editingGallery.map((url, idx) => {
    const wrap = document.createElement('div');
    wrap.className = 'gallery-thumb';
    const img = document.createElement('img');
    img.src = url;
    img.alt = '';
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.textContent = '✕';
    rm.setAttribute('aria-label', 'Remove gallery photo');
    rm.onclick = () => {
      editingGallery.splice(idx, 1);
      productDirty = true;
      renderGalleryThumbs();
    };
    wrap.append(img, rm);
    return wrap;
  }));
}

function openProductModal(product) {
  editingProduct = product;
  productDirty = false;
  editingGallery = [...(product.gallery || [])];
  const form = find('product-form');
  find('product-modal-title').textContent = product.name ? `Edit: ${product.name}` : 'New product';
  form.elements.name.value = product.name || '';
  form.elements.price.value = product.price ?? '';
  form.elements.compareAtPrice.value = product.compareAtPrice ?? '';
  form.elements.category.value = product.category || 'general';
  form.elements.position.value = product.position ?? 0;
  form.elements.description.value = product.description || '';
  form.elements.available.checked = product.available !== false;
  form.elements.hidden.checked = Boolean(product.hidden);
  find('modal-delete').hidden = !product.revision;
  find('modal-duplicate').hidden = !product.revision;

  const linkBar = find('modal-product-link');
  if (product.id && product.revision) {
    linkBar.hidden = false;
    const curated = ['maknoon-jamil', 'pop-and-petals', 'flawless-glow-co'].includes(activeShop.slug);
    const path = (curated ? '/' + activeShop.slug : '/shops/' + encodeURIComponent(activeShop.slug)) + '/products/' + encodeURIComponent(product.id) + '/';
    find('modal-slug-text').textContent = path;
    find('modal-open-link').href = path + (activeShop.published ? '' : '?preview=1');
    find('modal-copy-link').onclick = async () => {
      await navigator.clipboard?.writeText(location.origin + path).catch(() => {});
      showNotice('Product link copied.');
    };
  } else {
    linkBar.hidden = true;
  }

  renderGalleryThumbs();
  const container = find('modal-variants');
  container.replaceChildren();
  product.variants.forEach(addVariantRow);
  const firstRow = container.firstElementChild;
  if (firstRow) {
    firstRow.querySelector('[data-default]')?.setAttribute('checked', '');
    firstRow.dataset.main = 'true';
  }
  const modal = find('product-modal');
  modal.showModal();
  modal.scrollTop = 0;
}

find('modal-gallery-upload').onchange = async (event) => {
  const files = [...event.target.files];
  event.target.value = '';
  for (const file of files) {
    if (editingGallery.length >= 12) { showNotice('Maximum 12 detail gallery photos per product.'); break; }
    setUploadState(1);
    try {
      const data = await photoData(file);
      const { url } = await shopApi('PUT', { action: 'upload-photo', data });
      editingGallery.push(url);
      productDirty = true;
      renderGalleryThumbs();
    } catch (error) { showNotice(error.message); }
    finally { setUploadState(-1); }
  }
};

find('modal-clear-gallery').onclick = () => {
  if (!window.confirm('Clear all extra detail gallery photos for this product?')) return;
  editingGallery = [];
  productDirty = true;
  renderGalleryThumbs();
};

const openNewProduct = () => {
  openProductModal({
    id: '', revision: 0, position: Math.min(100000, (activeProducts.at(-1)?.position ?? 0) + 10),
    available: true, hidden: false, category: activeProducts[0]?.category || 'general',
    variants: [{ id: crypto.randomUUID(), name: 'Default', swatch: '#304238', image: '' }]
  });
};
find('btn-add-product').onclick = openNewProduct;
find('mobile-fab').onclick = openNewProduct;

find('modal-add-colour').onclick = () => {
  if (find('modal-variants').children.length >= 32) return;
  addVariantRow({ id: crypto.randomUUID(), name: '', swatch: '#555555', image: '' });
  productDirty = true;
};

find('modal-clear-images').onclick = () => {
  if (!window.confirm('Remove all photos from this product? Click Save product afterwards.')) return;
  for (const row of find('modal-variants').children) {
    row.querySelector('[name=image]').value = '';
    row.querySelector('img').src = '/brand/shop-mark.svg';
  }
  editingGallery = [];
  renderGalleryThumbs();
  productDirty = true;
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
    lastDeletedProduct = editingProduct;
    activeProducts = activeProducts.filter((p) => p.id !== editingProduct.id);
    shopCounts.set(activeShop.slug, activeProducts.length);
    productDirty = false;
    find('product-modal').close();
    renderBrandBar();
    renderFilters();
    renderProductGrid();
    showNotice('Product deleted.', { undoProduct: lastDeletedProduct });
  } catch (error) { showNotice(error.message); }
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
    compareAtPrice: form.elements.compareAtPrice.value === '' ? null : form.elements.compareAtPrice.valueAsNumber,
    category: slugify(form.elements.category.value) || 'general',
    position: form.elements.position.valueAsNumber || 0,
    description: form.elements.description.value,
    available: form.elements.available.checked,
    hidden: form.elements.hidden.checked,
    gallery: editingGallery,
    variants: ordered.map((row) => {
      const prev = existingVariants.get(row.dataset.id);
      return {
        id: row.dataset.id,
        name: row.querySelector('[name=colour]').value,
        swatch: row.querySelector('[name=swatch]').value,
        image: row.querySelector('[name=image]').value.trim(),
        available: row.querySelector('[name=variantAvailable]').checked,
        ...(prev?.gallery && editingGallery.length ? { gallery: prev.gallery } : {})
      };
    })
  };
  const { product: saved } = await shopApi('PUT', { action: 'save-product', product });
  activeProducts = activeProducts.some((p) => p.id === saved.id)
    ? activeProducts.map((p) => p.id === saved.id ? saved : p)
    : [...activeProducts, saved];
  activeProducts.sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
  shopCounts.set(activeShop.slug, activeProducts.length);
  productDirty = false;
  find('product-modal').close();
  renderBrandBar();
  renderFilters();
  renderProductGrid();
  showNotice(`${saved.name} saved.`);
});

function addCategoryLabelRow(slug = '', label = '') {
  const row = document.createElement('div');
  row.className = 'cat-row';
  const slugIn = document.createElement('input');
  slugIn.placeholder = 'slug (e.g. abaya)';
  slugIn.value = slug;
  slugIn.maxLength = 50;
  const labelIn = document.createElement('input');
  labelIn.placeholder = 'Display name (e.g. Abayas)';
  labelIn.value = label;
  labelIn.maxLength = 60;
  const rm = document.createElement('button');
  rm.type = 'button';
  rm.textContent = '✕';
  rm.onclick = () => { row.remove(); settingsDirty = true; };
  row.append(slugIn, labelIn, rm);
  find('settings-cat-rows').append(row);
}

find('settings-add-cat').onclick = () => { addCategoryLabelRow(); settingsDirty = true; };

function syncSettingsPreviews() {
  const form = find('settings-form');
  find('settings-logo-preview').src = form.elements.logo.value.trim() || '/brand/shop-mark.svg';
  find('settings-cover-preview').src = form.elements.cover.value.trim() || '/brand/shop-mark.svg';
  find('settings-accent-preview').style.background = form.elements.accent.value || '#875749';
  const digits = form.elements.whatsapp.value.replace(/\D/g, '');
  const waLink = find('settings-wa-test');
  if (digits.length >= 7) {
    waLink.hidden = false;
    waLink.href = `https://wa.me/${digits}?text=${encodeURIComponent('Hello, testing storefront WhatsApp link.')}`;
  } else {
    waLink.hidden = true;
  }
}

find('settings-form').addEventListener('input', syncSettingsPreviews);
find('settings-clear-logo').onclick = () => { find('settings-form').elements.logo.value = ''; syncSettingsPreviews(); settingsDirty = true; };
find('settings-clear-cover').onclick = () => { find('settings-form').elements.cover.value = ''; syncSettingsPreviews(); settingsDirty = true; };

find('btn-brand-settings').onclick = () => {
  settingsDirty = false;
  const form = find('settings-form');
  const merged = { ...activeShop, ...activeAppearance };
  for (const key of ['name', 'description', 'whatsapp', 'headline', 'banner', 'logo', 'cover']) {
    form.elements[key].value = merged[key] || '';
  }
  form.elements.bannerEnabled.checked = activeAppearance.bannerEnabled !== false;
  form.elements.accent.value = merged.accent || '#875749';
  form.elements.published.checked = Boolean(activeShop.published);
  find('settings-cat-rows').replaceChildren();
  const entries = Object.entries(activeAppearance.categoryLabels || {});
  if (entries.length) entries.forEach(([k, v]) => addCategoryLabelRow(k, v));
  else addCategoryLabelRow();
  syncSettingsPreviews();
  find('settings-delete-shop').hidden = !platform;
  const modal = find('settings-modal');
  modal.showModal();
  modal.scrollTop = 0;
};

for (const input of find('settings-form').querySelectorAll('[data-shop-photo]')) {
  input.onchange = async () => {
    const file = input.files[0];
    if (!file) return;
    setUploadState(1);
    showNotice('Uploading photo…');
    try {
      const data = await photoData(file);
      const { url } = await shopApi('PUT', { action: 'upload-photo', data });
      find('settings-form').elements[input.dataset.shopPhoto].value = url;
      syncSettingsPreviews();
      settingsDirty = true;
      showNotice('Photo uploaded. Save brand settings to apply.');
    } catch (error) { showNotice(error.message); }
    finally {
      setUploadState(-1);
      input.value = '';
    }
  };
}

submit(find('settings-form'), async () => {
  const form = find('settings-form');
  const categoryLabels = {};
  for (const row of find('settings-cat-rows').children) {
    const [sIn, lIn] = row.querySelectorAll('input');
    const s = slugify(sIn.value);
    const l = lIn.value.trim();
    if (s && l) categoryLabels[s] = l;
  }
  const payload = Object.fromEntries(['name', 'description', 'whatsapp', 'headline', 'banner', 'logo', 'cover', 'accent']
    .map((k) => [k, form.elements[k].value]));
  const result = await shopApi('PUT', {
    action: 'settings', ...payload, bannerEnabled: form.elements.bannerEnabled.checked,
    categoryLabels, published: form.elements.published.checked
  });
  activeShop = result.shop;
  activeAppearance = result.appearance;
  shops = shops.map((s) => s.id === activeShop.id ? activeShop : s);
  settingsDirty = false;
  find('settings-modal').close();
  renderBrandBar();
  renderActiveStorefront();
  showNotice('Brand settings saved.');
});

find('settings-delete-shop').onclick = async () => {
  if (!platform || !activeShop || !window.confirm(`Delete ${activeShop.name} and all its products?`)) return;
  try {
    await request({ action: 'platform-delete-shop', id: activeShop.id });
    settingsDirty = false;
    find('settings-modal').close();
    activeShop = null;
    showNotice('Storefront deleted.');
    await load();
  } catch (error) { showNotice(error.message); }
};

find('btn-toggle-publish').onclick = async () => {
  if (!activeShop) return;
  try {
    const action = platform ? 'platform-update-shop' : 'update';
    const { shop } = await request({
      action, id: activeShop.id, name: activeShop.name,
      description: activeShop.description, whatsapp: activeShop.whatsapp, published: !activeShop.published
    });
    activeShop = shop;
    shops = shops.map((s) => s.id === activeShop.id ? activeShop : s);
    renderBrandBar();
    renderActiveStorefront();
    showNotice(activeShop.published ? `${activeShop.name} is now live.` : `${activeShop.name} is now a private draft.`);
  } catch (error) { showNotice(error.message); }
};

find('btn-clear-shop-images').onclick = async () => {
  if (!activeShop || !window.confirm(`Remove ALL existing product images from ${activeShop.name} so you can upload your own?`)) return;
  try {
    const result = await shopApi('PUT', { action: 'clear-all-images' });
    activeProducts = result.products;
    renderFilters();
    renderProductGrid();
    showNotice(`All existing product images removed from ${activeShop.name}.`);
  } catch (error) { showNotice(error.message); }
};

find('btn-reorder-mode').onclick = () => {
  reorderMode = !reorderMode;
  find('btn-reorder-mode').textContent = reorderMode ? 'Done reordering' : 'Reorder';
  renderProductGrid();
};

find('btn-select-mode').onclick = () => {
  selectMode = !selectMode;
  if (!selectMode) selectedIds.clear();
  renderProductGrid();
};

find('bulk-cancel').onclick = () => { selectMode = false; selectedIds.clear(); renderProductGrid(); };
find('bulk-select-all').onclick = () => {
  for (const p of getFilteredProducts()) selectedIds.add(p.id);
  renderProductGrid();
};

for (const btn of document.querySelectorAll('[data-bulk]')) {
  btn.onclick = async () => {
    const operation = btn.dataset.bulk;
    if (!selectedIds.size) { showNotice('Select at least one product.'); return; }
    if (operation === 'delete' && !window.confirm(`Delete ${selectedIds.size} selected product(s)?`)) return;
    try {
      const res = await shopApi('PUT', { action: 'bulk-products', ids: [...selectedIds], operation });
      activeProducts = res.products;
      selectedIds.clear();
      shopCounts.set(activeShop.slug, activeProducts.length);
      renderBrandBar();
      renderFilters();
      renderProductGrid();
      showNotice(`Bulk ${operation} complete.`);
    } catch (error) { showNotice(error.message); }
  };
}

find('bulk-category').onclick = async () => {
  if (!selectedIds.size) { showNotice('Select at least one product.'); return; }
  const cat = window.prompt('Move selected products to category slug (e.g. abaya):', activeProducts[0]?.category || 'general');
  if (!cat) return;
  try {
    const res = await shopApi('PUT', { action: 'bulk-products', ids: [...selectedIds], operation: 'category', category: slugify(cat) });
    activeProducts = res.products;
    selectedIds.clear();
    renderFilters();
    renderProductGrid();
    showNotice(`Moved products to ${slugify(cat)}.`);
  } catch (error) { showNotice(error.message); }
};

function downloadFile(filename, content, type) {
  const blob = new Blob([content], { type });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}

find('btn-export-json').onclick = () => {
  if (!activeShop) return;
  downloadFile(`${activeShop.slug}-catalog.json`, JSON.stringify({ shop: activeShop, appearance: activeAppearance, products: activeProducts }, null, 2), 'application/json');
};

find('btn-export-csv').onclick = () => {
  if (!activeShop) return;
  const esc = (v) => `"${String(v ?? '').replaceAll('"', '""')}"`;
  const rows = [['id', 'name', 'category', 'price', 'available', 'hidden', 'description'].join(',')];
  for (const p of activeProducts) {
    rows.push([esc(p.id), esc(p.name), esc(p.category), esc(p.price ?? ''), esc(p.available), esc(p.hidden), esc(p.description)].join(','));
  }
  downloadFile(`${activeShop.slug}-catalog.csv`, rows.join('\n'), 'text/csv');
};

find('input-import-json').onchange = async (event) => {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file) return;
  try {
    const parsed = JSON.parse(await file.text());
    const products = Array.isArray(parsed) ? parsed : parsed.products;
    if (!Array.isArray(products) || !products.length) throw new Error('No products array found in JSON.');
    if (!window.confirm(`Import ${products.length} product(s) into ${activeShop.name}? Existing IDs will be updated.`)) return;
    const res = await shopApi('PUT', { action: 'import-catalog', products });
    activeProducts = res.products;
    shopCounts.set(activeShop.slug, activeProducts.length);
    renderBrandBar();
    renderFilters();
    renderProductGrid();
    showNotice(`Imported ${products.length} product(s).`);
  } catch (error) { showNotice(error.message); }
};

find('product-search').oninput = renderProductGrid;
find('product-sort').onchange = (e) => { activeSort = e.target.value; renderProductGrid(); };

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
  showNotice(`${shop.name} created.`);
});

find('open-account').onclick = async () => {
  if (activeShop) {
    try {
      const data = await shopApi('GET');
      activeAuditLog = data.auditLog || [];
      renderAuditLog();
    } catch { /* ignore */ }
  }
  find('account-modal').showModal();
};

find('btn-restore-brands').onclick = async () => {
  if (!window.confirm('Restore any missing default brands (Maknoon Jamil, Pop & Petals, Flawless Glow Co)?')) return;
  try {
    await request({ action: 'bootstrap-single-client' });
    find('account-modal').close();
    await load();
    showNotice('Default brands restored.');
  } catch (error) { showNotice(error.message); }
};

find('btn-signout-all').onclick = async () => {
  if (!window.confirm('Sign out every device currently logged into admin?')) return;
  try {
    await fetch('/api/admin?all=1', { method: 'DELETE' });
    find('account-modal').close();
    activeShop = null;
    await load();
    showNotice('Signed out from all devices.');
  } catch (error) { showNotice(error.message); }
};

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
    find('platform-tools-box').hidden = !platform;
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
    find('mobile-fab').hidden = true;
    workspace.hidden = true;
    accept.hidden = error.status !== 401 || !hasInvite;
    signIn.hidden = platform || error.status !== 401 || hasInvite || setup;
    register.hidden = !setup || error.status !== 401 || hasInvite;
    platformSignIn.hidden = !platform || error.status !== 401;
    if (error.status !== 401) showNotice(error.message);
  }
}

submit(platformSignIn, async () => {
  clearInterval(rateLimitTimer);
  const response = await fetch('/api/admin', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: platformSignIn.elements.password.value })
  });
  const result = await response.json();
  if (response.status === 429 && result.retryAfter) {
    let remaining = result.retryAfter;
    const tick = () => {
      showNotice(`Too many attempts. Try again in ${remaining}s.`);
      remaining -= 1;
      if (remaining < 0) clearInterval(rateLimitTimer);
    };
    tick();
    rateLimitTimer = setInterval(tick, 1000);
    return;
  }
  if (!response.ok) throw new Error(result.error || 'Unable to sign in.');
  platformSignIn.reset();
  await load();
});

submit(find('reauth-form'), async () => {
  const form = find('reauth-form');
  const response = await fetch('/api/admin', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: form.elements.password.value })
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'Unable to sign in.');
  form.reset();
  find('reauth-modal').close();
  showNotice('Session resumed — you can save your changes now.');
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
  showNotice('Owner password updated.');
});

submit(find('change-password'), async () => {
  const form = find('change-password');
  await request({ action: 'change-password', currentPassword: form.elements.currentPassword.value, password: form.elements.password.value });
  form.reset();
  showNotice('Password changed.');
});

submit(find('invite-owner'), async () => {
  const form = find('invite-owner');
  const { link } = await request({ action: 'invite', email: form.elements.email.value });
  form.elements.link.value = link;
  find('invite-result').hidden = false;
  form.elements.link.select();
  showNotice('Invite created (valid for 24 hours).');
});

find('sign-out').onclick = async () => {
  try {
    if (platform) await fetch('/api/admin', { method: 'DELETE' });
    else await request({ action: 'logout' });
    activeShop = null;
    await load();
  } catch (error) { showNotice(error.message); }
};

load();
