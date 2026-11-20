const mode = document.getElementById('mode');
const button = document.getElementById('load');
const status = document.getElementById('status');
const product = document.getElementById('product');
let pending;

async function fetchProduct() {
  const response = await fetch('/api/products/field-notes', { cache: 'no-store' });
  if (!response.ok) throw new Error('Product request failed.');
  return response.json();
}

function fetchSharedProduct() {
  // Limit sharing to this in-flight request. The next user action gets fresh data.
  pending ??= fetchProduct().finally(() => { pending = undefined; });
  return pending;
}

async function renderTitle(load) {
  document.getElementById('title').textContent = (await load()).title;
}
async function renderPrice(load) {
  document.getElementById('price').textContent = (await load()).price;
}
async function renderAvailability(load) {
  document.getElementById('availability').textContent = (await load()).availability;
}

document.getElementById('controls').addEventListener('submit', async event => {
  event.preventDefault();
  mode.disabled = button.disabled = true;
  product.hidden = true;
  status.textContent = 'Loading product…';
  const load = mode.value === 'after' ? fetchSharedProduct : fetchProduct;
  try {
    await Promise.all([renderTitle(load), renderPrice(load), renderAvailability(load)]);
    product.hidden = false;
    status.textContent = '';
  } catch {
    status.textContent = 'Could not load the product. Check the local server and try again.';
  } finally {
    mode.disabled = button.disabled = false;
  }
});
