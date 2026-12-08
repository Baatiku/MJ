import { bindProductShare } from './lib/product-share.js';
import { orderLink, variantPath } from './lib/shop.js';

const catalogData = document.querySelector('#catalog-data');
const products = JSON.parse(catalogData.textContent);

for (const product of products) {
  const card = document.getElementById(product.id);
  const options = card.querySelector('fieldset');
  const photo = card.querySelector('.product-media');
  const image = photo.querySelector('img');
  const selected = card.querySelector('[data-selected]');
  const order = card.querySelector('.order');
  const expand = card.querySelector('.swatches-toggle');
  if (expand) {
    expand.addEventListener('click', () => {
      const collapsed = options.querySelector('.swatches').toggleAttribute('data-collapsed');
      expand.setAttribute('aria-expanded', String(!collapsed));
      expand.textContent = collapsed ? `+${product.variants.length - 6} more colours` : 'Show fewer colours';
    });
  }
  bindProductShare(card.querySelector('[data-share-product]'), () => ({
    product,
    variant: product.variants.find(({ id }) => id === options.querySelector(':checked').value)
  }), { home: catalogData.dataset.shopHome, name: catalogData.dataset.shopName });
  function updateSelection() {
    const variant = product.variants.find(({ id }) => id === options.querySelector(':checked').value);
    image.src = variant.image || '/brand/shop-mark.svg';
    image.alt = variant.id === 'pictured' ? product.name : `${product.name} in ${variant.name}`;
    selected.textContent = variant.name;
    photo.href = variantPath(product, variant, catalogData.dataset.shopHome) + (catalogData.dataset.preview === '1' ? '?preview=1' : '');
    if (order) order.href = orderLink(product, variant, location.origin, catalogData.dataset.orderNumber, catalogData.dataset.shopHome, catalogData.dataset.shopName);
  }
  options.addEventListener('change', updateSelection);
  options.hidden = product.variants.length <= 1;
  updateSelection();
  window.addEventListener('pageshow', updateSelection);
}

const filters = document.querySelector('.filters');
const filterButtons = [...filters.querySelectorAll('button')];
const cards = [...document.querySelectorAll('[data-category]')];
const result = document.querySelector('[data-result-count]');

function showCategory(category) {
  const active = filterButtons.some((button) => button.dataset.filter === category) ? category : 'all';
  for (const button of filterButtons) {
    button.setAttribute('aria-pressed', String(button.dataset.filter === active));
  }
  let visible = 0;
  for (const card of cards) {
    card.hidden = active !== 'all' && card.dataset.category !== active;
    if (!card.hidden) visible += 1;
  }
  result.textContent = `${visible} products shown`;
}

function categoryFromUrl() {
  return new URL(location.href).searchParams.get('category');
}

filters.addEventListener('click', (event) => {
  const button = event.target.closest('button[data-filter]');
  if (!button) return;
  const url = new URL(location.href);
  const category = button.dataset.filter;
  if (category === 'all') url.searchParams.delete('category');
  else url.searchParams.set('category', category);
  if (url.href !== location.href) history.pushState(null, '', url);
  showCategory(category);
});

window.addEventListener('popstate', () => showCategory(categoryFromUrl()));
filters.hidden = false;
showCategory(categoryFromUrl());
