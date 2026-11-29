import type { VercelRequest, VercelResponse } from '@vercel/node';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHmac, createHash, timingSafeEqual } from 'node:crypto';

// Serves /product/:handle with the product's own <title>, meta description,
// Open Graph/Twitter tags, canonical URL and Product structured data already
// in the HTML, so Google and social previews see the product instead of the
// generic store title. The React app then boots normally on top of it.

// The live site answers on www, so canonical and sitemap URLs must use www
// too; a bare-domain SITE_URL would point Google at a redirect.
const SITE_URL = (process.env.SITE_URL || 'https://www.ildistributions.com')
  .replace(/\/$/, '')
  .replace('://ildistributions.com', '://www.ildistributions.com');
const API_VERSION = '2024-10';

const PRODUCT_SEO_QUERY = `
  query ProductSeo($handle: String!) {
    product(handle: $handle) {
      title
      handle
      vendor
      tags
      description
      descriptionHtml
      availableForSale
      collections(first: 5) {
        nodes {
          handle
          title
          products(first: 10) { nodes { handle title } }
        }
      }
      seo { title description }
      featuredImage { url altText }
      priceRange { minVariantPrice { amount currencyCode } }
      selectedOrFirstAvailableVariant { sku barcode }
    }
  }
`;

function escapeHtml(value: string) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function truncate(value: string, max: number) {
  const clean = value.replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1).replace(/\s+\S*$/, '')}…`;
}

// The built app shell is bundled with this function (see "includeFiles" in
// vercel.json) and read from disk. Fetching it over HTTP from the same host is
// only a fallback: on protected preview deployments that request receives
// Vercel's login page instead of the store.
let cachedIndexHtml: string | null = null;

function isAppShell(html: string) {
  return html.includes('id="root"');
}

async function loadIndexHtml(req: VercelRequest) {
  if (cachedIndexHtml) return cachedIndexHtml;

  for (const file of [
    join(process.cwd(), 'dist', 'index.html'),
    join(process.cwd(), 'index.html'),
  ]) {
    try {
      const html = await readFile(file, 'utf8');
      // The source index.html (pointing at /src/main.tsx) is not the built shell.
      if (isAppShell(html) && !html.includes('/src/main.tsx')) {
        cachedIndexHtml = html;
        return html;
      }
    } catch {
      // try the next location
    }
  }

  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const proto = req.headers['x-forwarded-proto'] || 'https';
  const response = await fetch(`${proto}://${host}/index.html`);
  const html = await response.text();
  if (!response.ok || !isAppShell(html)) {
    throw new Error('Built index.html not available');
  }
  return html;
}

// The app shell (index.html) carries the home page canonical. Every other
// page must replace it with its own URL, or Google reads it as a duplicate
// of the home page.
const CANONICAL_RE = /<link\s+rel="canonical"[^>]*>/;

function setCanonical(html: string, url: string) {
  const tag = `<link rel="canonical" href="${url}" />`;
  return CANONICAL_RE.test(html)
    ? html.replace(CANONICAL_RE, tag)
    : html.replace('</head>', `    ${tag}\n  </head>`);
}

function removeCanonical(html: string) {
  return html.replace(CANONICAL_RE, '');
}

function addNoindex(html: string) {
  if (html.includes('name="robots"')) return html;
  return html.replace('</head>', '    <meta name="robots" content="noindex" />\n  </head>');
}

async function loadProduct(handle: string) {
  const domain = process.env.VITE_SHOPIFY_STORE_DOMAIN;
  const token = process.env.VITE_SHOPIFY_STOREFRONT_TOKEN;
  if (!domain || !token) throw new Error('Missing Shopify environment variables');

  const response = await fetch(`https://${domain}/api/${API_VERSION}/graphql.json`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Shopify-Storefront-Access-Token': token,
    },
    body: JSON.stringify({ query: PRODUCT_SEO_QUERY, variables: { handle } }),
  });
  if (!response.ok) throw new Error(`Storefront API ${response.status}`);
  const json = await response.json();
  if (json?.errors?.length || !json?.data) throw new Error('Storefront API error');
  // null here means Shopify has no product with this handle.
  return json.data.product || null;
}

const BRAND_NAMES: Record<string, string> = {
  'mini gt': 'MINI GT',
  'funko pop!': 'Funko',
  sega: 'SEGA',
  furyu: 'FuRyu',
  'mijo exclusives': 'MiJo Exclusives',
};

// Products store the manufacturer as a "brand_<Name>" tag (any capitalization
// of the prefix). Use it for structured data; fall back to the store itself.
function getBrand(product: any) {
  const tag = (product.tags || []).find((t: string) => /^brand_/i.test(t));
  if (tag) {
    const raw = tag.replace(/^brand_/i, '').replace(/_/g, ' ').trim();
    const known = BRAND_NAMES[raw.toLowerCase()];
    if (known) return known;
    if (raw && raw === raw.toLowerCase()) {
      return raw.replace(/\b\w/g, (c: string) => c.toUpperCase());
    }
    if (raw) return raw;
  }
  if (product.vendor && product.vendor !== 'Printify') return product.vendor;
  return 'IL Distributions LLC';
}

// Return policy shown on /returns-policy: 30 days from delivery, customer
// pays return shipping (unless the item arrived damaged/defective/incorrect).
const RETURN_POLICY = {
  '@type': 'MerchantReturnPolicy',
  applicableCountry: 'US',
  returnPolicyCategory: 'https://schema.org/MerchantReturnFiniteReturnWindow',
  merchantReturnDays: 30,
  returnMethod: 'https://schema.org/ReturnByMail',
  // ReturnShippingFees would require returnShippingFeesAmount; the customer
  // pays the actual carrier cost, so declare it as their responsibility.
  returnFees: 'https://schema.org/ReturnFeesCustomerResponsibility',
};

// Mirrors src/lib/shipping.ts so Google gets the same shipping cost the
// product page shows. Returns null when the page itself has no fixed US
// rate (local-delivery-only items, or "calculated at checkout").
function getUsShippingRate(tags: string[]): number | null {
  if (tags.some((tag) => tag.startsWith('shipping_local'))) return null;
  if (tags.includes('shipping_free')) return 0;
  const flat = tags.find((tag) => tag.startsWith('shipping_us_'));
  if (flat) {
    const amount = Number(flat.replace('shipping_us_', '')) / 100;
    if (!Number.isNaN(amount)) return amount;
  }
  return null;
}

// delivery_<min>_<max> is the total estimate the page shows ("3-7 business
// days"). Google adds handling + transit, so split it to keep the same total.
function getDeliveryTime(tags: string[]) {
  for (const tag of tags) {
    const match = tag.trim().match(/^delivery_(\d{1,2})_(\d{1,2})$/i);
    if (!match) continue;
    const min = Number(match[1]);
    const max = Number(match[2]);
    if (!min || !max || max < min) continue;
    return {
      '@type': 'ShippingDeliveryTime',
      handlingTime: { '@type': 'QuantitativeValue', minValue: 0, maxValue: 1, unitCode: 'DAY' },
      transitTime: {
        '@type': 'QuantitativeValue',
        minValue: min,
        maxValue: Math.max(min, max - 1),
        unitCode: 'DAY',
      },
    };
  }
  return undefined;
}

function getShippingDetails(product: any) {
  const tags: string[] = (product.tags || []).filter((tag: unknown) => typeof tag === 'string');
  const rate = getUsShippingRate(tags);
  if (rate === null) return undefined;
  return {
    '@type': 'OfferShippingDetails',
    shippingRate: { '@type': 'MonetaryAmount', value: rate.toFixed(2), currency: 'USD' },
    shippingDestination: { '@type': 'DefinedRegion', addressCountry: 'US' },
    deliveryTime: getDeliveryTime(tags),
  };
}

function replaceTag(html: string, pattern: RegExp, replacement: string) {
  return pattern.test(html) ? html.replace(pattern, replacement) : html;
}

function injectSeo(html: string, product: any, url: string) {
  const title = product.seo?.title || `${product.title} | ILD`;
  const description = truncate(
    product.seo?.description || product.description || product.title,
    160
  );
  const image = product.featuredImage?.url || `${SITE_URL}/logo2.png`;
  const price = product.priceRange?.minVariantPrice;

  const t = escapeHtml(title);
  const d = escapeHtml(description);
  const img = escapeHtml(image);
  const u = escapeHtml(url);

  let out = html;
  out = replaceTag(out, /<title>[\s\S]*?<\/title>/, `<title>${t}</title>`);
  out = replaceTag(out, /<meta\s+name="description"[\s\S]*?\/>/, `<meta name="description" content="${d}" />`);
  out = replaceTag(out, /<meta\s+property="og:title"[\s\S]*?\/>/, `<meta property="og:title" content="${t}" />`);
  out = replaceTag(out, /<meta\s+property="og:description"[\s\S]*?\/>/, `<meta property="og:description" content="${d}" />`);
  out = replaceTag(out, /<meta\s+property="og:image"[\s\S]*?\/>/, `<meta property="og:image" content="${img}" />`);
  out = replaceTag(out, /<meta\s+property="og:type"[\s\S]*?\/>/, `<meta property="og:type" content="product" />`);
  out = replaceTag(out, /<meta\s+property="og:url"[\s\S]*?\/>/, `<meta property="og:url" content="${u}" />`);
  out = replaceTag(out, /<meta\s+name="twitter:title"[\s\S]*?\/>/, `<meta name="twitter:title" content="${t}" />`);
  out = replaceTag(out, /<meta\s+name="twitter:description"[\s\S]*?\/>/, `<meta name="twitter:description" content="${d}" />`);
  out = replaceTag(out, /<meta\s+name="twitter:image"[\s\S]*?\/>/, `<meta name="twitter:image" content="${img}" />`);

  const structuredData: Record<string, unknown> = {
    '@context': 'https://schema.org/',
    '@type': 'Product',
    name: product.title,
    description,
    image: [image],
    url,
    brand: { '@type': 'Brand', name: getBrand(product) },
    sku: product.selectedOrFirstAvailableVariant?.sku || undefined,
    gtin: product.selectedOrFirstAvailableVariant?.barcode || undefined,
    offers: price
      ? {
          '@type': 'Offer',
          url,
          price: Number(price.amount).toFixed(2),
          priceCurrency: price.currencyCode,
          availability: product.availableForSale
            ? 'https://schema.org/InStock'
            : 'https://schema.org/OutOfStock',
          itemCondition: 'https://schema.org/NewCondition',
          shippingDetails: getShippingDetails(product),
          hasMerchantReturnPolicy: RETURN_POLICY,
        }
      : undefined,
  };

  out = setCanonical(out, u);

  const extraHead = [
    `<meta property="product:price:amount" content="${price ? escapeHtml(String(price.amount)) : ''}" />`,
    `<meta property="product:price:currency" content="${price ? escapeHtml(price.currencyCode) : ''}" />`,
    `<script type="application/ld+json">${JSON.stringify(structuredData).replace(/</g, '\\u003c')}</script>`,
  ].join('\n    ');

  return out.replace('</head>', `    ${extraHead}\n  </head>`);
}

// ---------------------------------------------------------------------------
// Server-rendered page content. The app shell's <div id="root"></div> is empty
// until JavaScript runs, so Google only sees a page's text and links after its
// slower rendering pass, which leaves many products "Discovered - currently
// not indexed". These helpers put the same content the page shows (name,
// price, description, image, links to related products) into #root. React's
// createRoot() replaces it as soon as the app boots, so visitors see the
// normal page; crawlers read it on the first fetch.

const SSR_STYLE = `<style>
.ssr{max-width:1040px;margin:0 auto;padding:32px 20px 64px;font-family:'Plus Jakarta Sans',system-ui,-apple-system,'Segoe UI',sans-serif;color:#111;background:#FAFAFA}
.ssr a{color:#0f5132}
.ssr-crumbs{font-size:14px;margin-bottom:20px}
.ssr-crumbs a{text-decoration:none}
.ssr-product{display:grid;gap:32px;grid-template-columns:minmax(0,1fr)}
@media(min-width:768px){.ssr-product{grid-template-columns:minmax(0,1fr) minmax(0,1fr)}}
.ssr-product img{width:100%;height:auto;border-radius:12px;background:#fff}
.ssr h1{font-size:28px;margin:0 0 12px}
.ssr-price{font-size:22px;font-weight:700;margin:0 0 4px}
.ssr-meta{font-size:14px;color:#555;margin:0 0 20px}
.ssr-desc{font-size:15px}
.ssr-list{list-style:none;padding:0;margin:0;display:grid;gap:8px;grid-template-columns:repeat(auto-fill,minmax(220px,1fr))}
.ssr h2{font-size:20px;margin:40px 0 12px}
</style>`;

const ALLOWED_DESCRIPTION_TAGS = new Set([
  'p', 'br', 'ul', 'ol', 'li', 'strong', 'b', 'em', 'i', 'h2', 'h3', 'h4', 'h5', 'h6',
]);

// Keeps only simple formatting tags (no attributes) from the product
// description, so nothing in it can run script or break the page layout.
function sanitizeDescriptionHtml(html: string) {
  return html
    .replace(/<(script|style|iframe|object|embed|svg|template)[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\/?([a-z0-9]+)\b[^>]*>/gi, (tag, name: string) => {
      const lower = name.toLowerCase();
      if (!ALLOWED_DESCRIPTION_TAGS.has(lower)) return '';
      const closing = tag.startsWith('</');
      if (lower === 'br') return '<br>';
      // Product titles already use the page's single h1; demote headings.
      const out = /^h[2-6]$/.test(lower) ? 'h3' : lower;
      return closing ? `</${out}>` : `<${out}>`;
    })
    .trim();
}

function formatMoney(amount: string | number, currency: string) {
  const value = Number(amount);
  if (Number.isNaN(value)) return '';
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(value);
  } catch {
    return `$${value.toFixed(2)}`;
  }
}

function sizedImageUrl(url: string, width: number) {
  try {
    const parsed = new URL(url);
    parsed.searchParams.set('width', String(width));
    return parsed.toString();
  } catch {
    return url;
  }
}

function injectRootContent(html: string, content: string) {
  return html.replace(
    /<div id="root"><\/div>/,
    `<div id="root">${SSR_STYLE}<div class="ssr">${content}</div></div>`
  );
}

// The first of the product's collections that is a real browsing collection
// (the catch-all "all" collection is served as /catalog instead).
function primaryCollection(product: any) {
  const nodes: any[] = product.collections?.nodes || [];
  return nodes.find((c) => c?.handle && c.handle !== 'all' && c.handle !== 'frontpage') || null;
}

function renderProductContent(product: any) {
  const price = product.priceRange?.minVariantPrice;
  const priceText = price ? formatMoney(price.amount, price.currencyCode) : '';
  const brand = getBrand(product);
  const collection = primaryCollection(product);
  const description = product.descriptionHtml
    ? sanitizeDescriptionHtml(product.descriptionHtml)
    : `<p>${escapeHtml(product.description || '')}</p>`;

  const crumbs = [
    `<a href="/">Home</a>`,
    collection
      ? `<a href="/collections/${escapeHtml(collection.handle)}">${escapeHtml(collection.title)}</a>`
      : `<a href="/catalog">Catalog</a>`,
    `<span>${escapeHtml(product.title)}</span>`,
  ].join(' &rsaquo; ');

  const image = product.featuredImage?.url
    ? `<img src="${escapeHtml(sizedImageUrl(product.featuredImage.url, 800))}" alt="${escapeHtml(
        product.featuredImage.altText || product.title
      )}" width="800" height="800">`
    : '';

  const seen = new Set<string>([product.handle]);
  const related: { handle: string; title: string }[] = [];
  for (const c of product.collections?.nodes || []) {
    for (const p of c?.products?.nodes || []) {
      if (!p?.handle || seen.has(p.handle)) continue;
      seen.add(p.handle);
      related.push(p);
      if (related.length >= 8) break;
    }
    if (related.length >= 8) break;
  }

  const relatedHtml = related.length
    ? `<h2>More ${collection ? escapeHtml(collection.title) : 'collectibles'}</h2><ul class="ssr-list">${related
        .map((p) => `<li><a href="/product/${escapeHtml(p.handle)}">${escapeHtml(p.title)}</a></li>`)
        .join('')}</ul>`
    : '';

  return `<nav class="ssr-crumbs" aria-label="Breadcrumb">${crumbs}</nav>
<article class="ssr-product">
  <div>${image}</div>
  <div>
    <h1>${escapeHtml(product.title)}</h1>
    ${priceText ? `<p class="ssr-price">${escapeHtml(priceText)}</p>` : ''}
    <p class="ssr-meta">${escapeHtml(brand)} &middot; ${
      product.availableForSale ? 'In stock' : 'Sold out'
    } &middot; Brand new</p>
    <div class="ssr-desc">${description}</div>
  </div>
</article>
${relatedHtml}
<p><a href="/catalog">Shop all collectibles</a> &middot; <a href="/new-arrivals">New arrivals</a></p>`;
}

function renderCollectionContent(collection: any) {
  const products: any[] = collection.products?.nodes || [];
  const items = products
    .map((p) => {
      const price = p.priceRange?.minVariantPrice;
      const priceText = price ? ` &ndash; ${escapeHtml(formatMoney(price.amount, price.currencyCode))}` : '';
      return `<li><a href="/product/${escapeHtml(p.handle)}">${escapeHtml(p.title)}</a>${priceText}</li>`;
    })
    .join('');
  return `<nav class="ssr-crumbs" aria-label="Breadcrumb"><a href="/">Home</a> &rsaquo; <a href="/collections">Collections</a> &rsaquo; <span>${escapeHtml(
    collection.title
  )}</span></nav>
<h1>${escapeHtml(collection.title)}</h1>
${collection.description ? `<p class="ssr-desc">${escapeHtml(collection.description)}</p>` : ''}
${items ? `<ul class="ssr-list">${items}</ul>` : ''}
<p><a href="/catalog">Shop all collectibles</a></p>`;
}

// ---------------------------------------------------------------------------
// /sitemap.xml (mode=sitemap). Lives in this function because the Vercel
// Hobby plan allows at most 12 functions and all 12 are in use.

const STATIC_PATHS = [
  '/',
  '/catalog',
  '/new-arrivals',
  '/collections',
  '/brands',
  '/about',
  '/contact',
  '/shipping-policy',
  '/returns-policy',
  '/privacy-policy',
  '/terms-of-service',
];

const SITEMAP_QUERY = `
  query SitemapPage($productCursor: String, $collectionCursor: String, $withCollections: Boolean!) {
    products(first: 250, after: $productCursor) {
      pageInfo { hasNextPage endCursor }
      nodes { handle updatedAt }
    }
    collections(first: 250, after: $collectionCursor) @include(if: $withCollections) {
      pageInfo { hasNextPage endCursor }
      nodes { handle updatedAt }
    }
  }
`;

async function storefront(query: string, variables: Record<string, unknown>) {
  const domain = process.env.VITE_SHOPIFY_STORE_DOMAIN;
  const token = process.env.VITE_SHOPIFY_STOREFRONT_TOKEN;
  if (!domain || !token) throw new Error('Missing Shopify environment variables');
  const response = await fetch(`https://${domain}/api/${API_VERSION}/graphql.json`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Shopify-Storefront-Access-Token': token,
    },
    body: JSON.stringify({ query, variables }),
  });
  if (!response.ok) throw new Error(`Storefront API ${response.status}`);
  const json = await response.json();
  if (json?.errors?.length || !json?.data) throw new Error('Storefront API error');
  return json.data;
}

type SitemapEntry = { loc: string; lastmod?: string };

async function loadSitemapEntries(): Promise<SitemapEntry[]> {
  const entries: SitemapEntry[] = STATIC_PATHS.map((path) => ({ loc: `${SITE_URL}${path}` }));
  let productCursor: string | null = null;
  let collectionCursor: string | null = null;
  let moreProducts = true;
  let moreCollections = true;

  // At most 20 pages (5,000 products) as a safety stop.
  for (let page = 0; page < 20 && (moreProducts || moreCollections); page += 1) {
    const data = await storefront(SITEMAP_QUERY, {
      productCursor,
      collectionCursor,
      withCollections: moreCollections,
    });

    if (moreProducts) {
      for (const node of data.products.nodes) {
        entries.push({ loc: `${SITE_URL}/product/${node.handle}`, lastmod: node.updatedAt });
      }
      moreProducts = data.products.pageInfo.hasNextPage;
      productCursor = data.products.pageInfo.endCursor;
    }

    if (moreCollections && data.collections) {
      for (const node of data.collections.nodes) {
        // /collections/all is redirected to /catalog, so it is not listed.
        if (node.handle === 'all') continue;
        entries.push({ loc: `${SITE_URL}/collections/${node.handle}`, lastmod: node.updatedAt });
      }
      moreCollections = data.collections.pageInfo.hasNextPage;
      collectionCursor = data.collections.pageInfo.endCursor;
    } else {
      moreCollections = false;
    }
  }

  return entries;
}

function buildSitemapXml(entries: SitemapEntry[]) {
  const urls = entries
    .map((entry) => {
      const lastmod = entry.lastmod ? `<lastmod>${escapeHtml(entry.lastmod.slice(0, 10))}</lastmod>` : '';
      return `  <url><loc>${escapeHtml(entry.loc)}</loc>${lastmod}</url>`;
    })
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
}

async function serveSitemap(res: VercelResponse) {
  try {
    const xml = buildSitemapXml(await loadSitemapEntries());
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, s-maxage=3600, stale-while-revalidate=86400');
    res.status(200).send(xml);
  } catch {
    res.setHeader('Cache-Control', 'no-store');
    res.status(503).send('Sitemap temporarily unavailable');
  }
}

// ---------------------------------------------------------------------------
// /feeds/google-supplemental.tsv (mode=gmcfeed). A supplemental data source
// for Google Merchant Center: Google & YouTube sends the SEO title and SEO
// description, so this feed replaces them with the product's real title and
// full description, sets the real manufacturer as brand, and adds gender and
// age group to apparel. Merchant Center fetches it once a day, so new
// products are picked up without editing anything by hand.

const FEED_QUERY = `
  query FeedPage($cursor: String) {
    products(first: 100, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id
        title
        vendor
        productType
        tags
        description
        variants(first: 100) { nodes { id title } }
      }
    }
  }
`;

function numericId(gid: string) {
  return gid.split('/').pop() || '';
}

function feedText(value: string) {
  return value.replace(/[\t\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

function isApparel(product: any) {
  return product.productType === 'Apparel & Streetwear' || product.vendor === 'Printify';
}

async function serveGmcFeed(res: VercelResponse) {
  try {
    const lines = [['id', 'title', 'description', 'brand', 'gender', 'age_group'].join('\t')];
    let cursor: string | null = null;
    for (let page = 0; page < 50; page += 1) {
      const data = await storefront(FEED_QUERY, { cursor });
      for (const product of data.products.nodes) {
        const productId = numericId(product.id);
        const description = feedText(product.description || product.title).slice(0, 5000);
        const apparel = isApparel(product);
        for (const variant of product.variants.nodes) {
          const variantTitle = variant.title && variant.title !== 'Default Title' ? ` - ${variant.title}` : '';
          lines.push(
            [
              `shopify_ZZ_${productId}_${numericId(variant.id)}`,
              feedText(`${product.title}${variantTitle}`).slice(0, 150),
              description,
              feedText(getBrand(product)),
              apparel ? 'unisex' : '',
              apparel ? 'adult' : '',
            ].join('\t')
          );
        }
      }
      if (!data.products.pageInfo.hasNextPage) break;
      cursor = data.products.pageInfo.endCursor;
    }
    res.setHeader('Content-Type', 'text/tab-separated-values; charset=utf-8');
    res.setHeader('X-Robots-Tag', 'noindex');
    res.setHeader('Cache-Control', 'public, s-maxage=3600, stale-while-revalidate=86400');
    res.status(200).send(`${lines.join('\n')}\n`);
  } catch {
    res.setHeader('Cache-Control', 'no-store');
    res.status(503).send('Feed temporarily unavailable');
  }
}

// Same text as src/lib/pageMeta.ts (kept here because the serverless
// function cannot import files from src/ at runtime). Update both together.
const PAGE_META: Record<string, {title: string; description: string}> = {
  about: {
    title: 'About IL Distributions | Family-Run Collectibles Store',
    description:
      'Meet IL Distributions, a family-run store in Southern California selling new diecast cars, anime figures, Funko Pops and preserved roses since 2023.',
  },
  catalog: {
    title: 'Shop All Diecast Cars, Figures & Collectibles | ILD',
    description:
      'Browse the full IL Distributions catalog: diecast model cars, anime figures, Funko Pops, model kits, dioramas and preserved roses. Brand new, shipped with tracking.',
  },
  'new-arrivals': {
    title: 'New Arrivals: Latest Diecast & Collectibles | ILD',
    description:
      'See the newest diecast models, anime figures and collectibles added to IL Distributions.',
  },
  collections: {
    title: 'Collections: Diecast, Figures, Model Kits & More | ILD',
    description:
      'Shop IL Distributions by collection: diecast and model cars, collectible figures, model kits, dioramas and display cases, preserved roses and apparel.',
  },
  brands: {
    title: 'Shop by Brand: Jada, Maisto, MINI GT, Funko & More | ILD',
    description:
      'Find collectibles by brand at IL Distributions, including Jada, Maisto, MiJo Exclusives, MINI GT, Bburago, Funko, Banpresto and Bandai.',
  },
  contact: {
    title: 'Contact IL Distributions | Customer Support',
    description:
      'Questions about a product or order? Email support@ildistributions.com. We usually reply within 24 hours.',
  },
  'shipping-policy': {
    title: 'Shipping Policy | IL Distributions',
    description: 'How IL Distributions ships orders within the United States, with tracking on every shipment.',
  },
  'returns-policy': {
    title: 'Returns Policy | IL Distributions',
    description: 'Return and refund policy for orders placed at IL Distributions.',
  },
  'privacy-policy': {
    title: 'Privacy Policy | IL Distributions',
    description: 'How IL Distributions collects, uses and protects your information.',
  },
  'terms-of-service': {
    title: 'Terms of Service | IL Distributions',
    description: 'Terms of service for shopping at IL Distributions.',
  },
};

// mode=page -> fixed pages such as /about or /catalog: the app shell with that
// page's own title, description, Open Graph tags and canonical URL.
async function servePage(req: VercelRequest, res: VercelResponse, page: string) {
  let html: string;
  try {
    html = await loadIndexHtml(req);
  } catch {
    res.status(500).send('Unable to load page');
    return;
  }
  const meta = PAGE_META[page];
  if (meta) {
    const t = escapeHtml(meta.title);
    const d = escapeHtml(meta.description);
    const u = escapeHtml(`${SITE_URL}/${page}`);
    html = replaceTag(html, /<title>[\s\S]*?<\/title>/, `<title>${t}</title>`);
    html = replaceTag(html, /<meta\s+name="description"[\s\S]*?\/>/, `<meta name="description" content="${d}" />`);
    html = replaceTag(html, /<meta\s+property="og:title"[\s\S]*?\/>/, `<meta property="og:title" content="${t}" />`);
    html = replaceTag(html, /<meta\s+property="og:description"[\s\S]*?\/>/, `<meta property="og:description" content="${d}" />`);
    html = replaceTag(html, /<meta\s+property="og:url"[\s\S]*?\/>/, `<meta property="og:url" content="${u}" />`);
    html = replaceTag(html, /<meta\s+name="twitter:title"[\s\S]*?\/>/, `<meta name="twitter:title" content="${t}" />`);
    html = replaceTag(html, /<meta\s+name="twitter:description"[\s\S]*?\/>/, `<meta name="twitter:description" content="${d}" />`);
    html = setCanonical(html, u);
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'public, s-maxage=600, stale-while-revalidate=86400');
  res.status(200).send(html);
}

// mode=collection -> /collections/:handle with the collection's own title,
// description and canonical URL. Before this, every collection page was
// served as the bare home page shell (same title, no canonical), so Google
// reported them as duplicates. A collection Shopify does not have gets a
// real 404 instead of an empty page ("soft 404").
const COLLECTION_SEO_QUERY = `
  query CollectionSeo($handle: String!) {
    collection(handle: $handle) {
      title
      handle
      description
      seo { title description }
      image { url }
      products(first: 100) {
        nodes { handle title priceRange { minVariantPrice { amount currencyCode } } }
      }
    }
  }
`;

async function serveCollection(req: VercelRequest, res: VercelResponse, handle: string) {
  let html: string;
  try {
    html = await loadIndexHtml(req);
  } catch {
    res.status(500).send('Unable to load page');
    return;
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');

  let collection: any;
  try {
    collection = handle ? (await storefront(COLLECTION_SEO_QUERY, { handle })).collection : null;
  } catch {
    // Shopify could not be reached: serve the page so visitors still get it.
    res.setHeader('Cache-Control', 'public, s-maxage=60');
    res.status(200).send(setCanonical(html, escapeHtml(`${SITE_URL}/collections/${handle}`)));
    return;
  }

  if (!collection) {
    res.setHeader('X-Robots-Tag', 'noindex');
    res.setHeader('Cache-Control', 'public, s-maxage=300');
    res.status(404).send(addNoindex(removeCanonical(html)));
    return;
  }

  const t = escapeHtml(collection.seo?.title || `${collection.title} | ILD`);
  const d = escapeHtml(
    truncate(
      collection.seo?.description ||
        collection.description ||
        `Shop ${collection.title} at IL Distributions. Brand new collectibles shipped with tracking.`,
      160
    )
  );
  const u = escapeHtml(`${SITE_URL}/collections/${collection.handle}`);
  html = replaceTag(html, /<title>[\s\S]*?<\/title>/, `<title>${t}</title>`);
  html = replaceTag(html, /<meta\s+name="description"[\s\S]*?\/>/, `<meta name="description" content="${d}" />`);
  html = replaceTag(html, /<meta\s+property="og:title"[\s\S]*?\/>/, `<meta property="og:title" content="${t}" />`);
  html = replaceTag(html, /<meta\s+property="og:description"[\s\S]*?\/>/, `<meta property="og:description" content="${d}" />`);
  html = replaceTag(html, /<meta\s+property="og:url"[\s\S]*?\/>/, `<meta property="og:url" content="${u}" />`);
  html = replaceTag(html, /<meta\s+name="twitter:title"[\s\S]*?\/>/, `<meta name="twitter:title" content="${t}" />`);
  html = replaceTag(html, /<meta\s+name="twitter:description"[\s\S]*?\/>/, `<meta name="twitter:description" content="${d}" />`);
  if (collection.image?.url) {
    const img = escapeHtml(collection.image.url);
    html = replaceTag(html, /<meta\s+property="og:image"[\s\S]*?\/>/, `<meta property="og:image" content="${img}" />`);
    html = replaceTag(html, /<meta\s+name="twitter:image"[\s\S]*?\/>/, `<meta name="twitter:image" content="${img}" />`);
  }
  html = setCanonical(html, u);
  html = injectRootContent(html, renderCollectionContent(collection));

  res.setHeader('Cache-Control', 'public, s-maxage=600, stale-while-revalidate=86400');
  res.status(200).send(html);
}

// ---------------------------------------------------------------------------
// mode=indexnow: tells Bing (and the other IndexNow search engines; ChatGPT
// search uses Bing's index) which product pages are new or changed, so they
// are crawled within hours instead of waiting to be found. Run by the
// "indexnow-recent" and "indexnow-weekly" schedules in vercel.json:
//   ?mode=indexnow&hours=8  -> products updated in the last 8 hours
//   ?mode=indexnow&all=1    -> every URL in the sitemap (weekly sweep)
// The key file public/<INDEXNOW_KEY>.txt proves the site owns the key. The
// route is public, so it only runs with the CRON_SECRET that Vercel's
// scheduler sends.

const INDEXNOW_KEY = '977c731ea50a749c7b106b7f2790880a';
const INDEXNOW_ENDPOINT = 'https://api.indexnow.org/indexnow';

const RECENT_PRODUCTS_QUERY = `
  query RecentProducts($cursor: String, $query: String!) {
    products(first: 250, after: $cursor, query: $query) {
      pageInfo { hasNextPage endCursor }
      nodes { handle }
    }
  }
`;

async function loadRecentlyUpdatedProductUrls(hours: number) {
  const since = new Date(Date.now() - hours * 3600 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const urls: string[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 20; page += 1) {
    const data = await storefront(RECENT_PRODUCTS_QUERY, { cursor, query: `updated_at:>'${since}'` });
    for (const node of data.products.nodes) urls.push(`${SITE_URL}/product/${node.handle}`);
    if (!data.products.pageInfo.hasNextPage) break;
    cursor = data.products.pageInfo.endCursor;
  }
  return urls;
}

async function serveIndexNow(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex');

  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.authorization !== `Bearer ${secret}`) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  try {
    let urls: string[];
    if (req.query.all === '1') {
      urls = (await loadSitemapEntries()).map((entry) => entry.loc);
    } else {
      const hours = Math.min(168, Math.max(1, Number(req.query.hours) || 8));
      urls = await loadRecentlyUpdatedProductUrls(hours);
      // Listing pages show new products too.
      if (urls.length) urls.push(`${SITE_URL}/new-arrivals`, `${SITE_URL}/catalog`);
    }

    if (!urls.length) {
      res.status(200).json({ submitted: 0 });
      return;
    }

    const response = await fetch(INDEXNOW_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        host: new URL(SITE_URL).host,
        key: INDEXNOW_KEY,
        keyLocation: `${SITE_URL}/${INDEXNOW_KEY}.txt`,
        urlList: urls.slice(0, 10000),
      }),
    });
    // 200 and 202 both mean the URLs were received.
    const ok = response.status === 200 || response.status === 202;
    res.status(ok ? 200 : 502).json({ submitted: ok ? Math.min(urls.length, 10000) : 0, indexNowStatus: response.status });
  } catch {
    res.status(503).json({ error: 'IndexNow submission failed' });
  }
}

// ---------------------------------------------------------------------------
// mode=orderpaid: records each paid Shopify order as a GA4 "purchase" on the
// server. The checkout pixel runs in Shopify's sandbox, where gtag.js cannot
// use cookies, so its purchase events never reached Analytics. Here Shopify's
// "Order payment" webhook calls this route and the purchase is sent with the
// GA4 Measurement Protocol, using the visitor and session IDs the site stores
// in the cart (src/lib/gaIds.ts), so the sale is credited to the channel that
// brought the customer.
//
// Needs two environment variables:
//   SHOPIFY_WEBHOOK_SECRET - the signing key shown in Shopify admin under
//                            Settings > Notifications > Webhooks. Shopify refuses
//                            the store's own domains as webhook URLs, so the
//                            webhook points at hooks.ildistributions.com (a
//                            Vercel-only subdomain; vercel.json redirects every
//                            non-API path there to www)
//   GA_API_SECRET          - a Measurement Protocol API secret of the
//                            G-PZM0NJ987N web data stream

const GA_MEASUREMENT_ID = 'G-PZM0NJ987N';
const GA_MP_ENDPOINT = 'https://www.google-analytics.com/mp/collect';

async function readRawBody(req: VercelRequest): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req as any) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks as unknown as Uint8Array[]);
}

function isValidShopifyHmac(rawBody: Buffer, header: string | undefined, secret: string) {
  if (!header) return false;
  const expected = createHmac('sha256', secret).update(rawBody as unknown as Uint8Array).digest();
  let received: Buffer;
  try {
    received = Buffer.from(header, 'base64');
  } catch {
    return false;
  }
  return received.length === expected.length && timingSafeEqual(received as unknown as Uint8Array, expected as unknown as Uint8Array);
}

function noteAttribute(order: any, name: string): string | undefined {
  const found = (order.note_attributes || []).find((a: any) => a?.name === name);
  const value = found?.value;
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

// Orders that never passed through ildistributions.com (for example checkouts
// opened straight from Shopify) carry no GA visitor ID. GA4 still needs one,
// so derive a stable one from the order so a webhook retry reuses it.
function fallbackClientId(order: any) {
  const digits = createHash('sha256').update(String(order.id)).digest().readUInt32BE(0);
  const created = Math.floor(new Date(order.created_at || Date.now()).getTime() / 1000);
  return `${digits}.${created}`;
}

function money(value: unknown) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

function buildPurchaseEvent(order: any) {
  const clientId = noteAttribute(order, '_ga_client_id');
  const sessionId = noteAttribute(order, '_ga_session_id');
  const shipping = (order.shipping_lines || []).reduce(
    (sum: number, line: any) => sum + money(line?.discounted_price ?? line?.price),
    0
  );

  const params: Record<string, unknown> = {
    // Same ID format the checkout pixel used, so GA4 de-duplicates if both arrive.
    transaction_id: order.admin_graphql_api_id || `gid://shopify/Order/${order.id}`,
    currency: order.currency || order.presentment_currency || 'USD',
    value: money(order.current_total_price ?? order.total_price),
    tax: money(order.current_total_tax ?? order.total_tax),
    shipping: money(shipping),
    coupon: order.discount_codes?.[0]?.code || undefined,
    engagement_time_msec: 1,
    items: (order.line_items || []).map((line: any) => ({
      item_id: line.variant_id ? `gid://shopify/ProductVariant/${line.variant_id}` : line.sku || String(line.id),
      item_name: line.title,
      item_variant: line.variant_title || undefined,
      price: money(line.price),
      quantity: Number(line.quantity) || 1,
    })),
  };
  if (sessionId) params.session_id = sessionId;

  const body: Record<string, unknown> = {
    client_id: clientId || fallbackClientId(order),
    events: [{ name: 'purchase', params }],
  };

  // Date the purchase when it happened; GA4 accepts up to 72 hours back.
  const createdMs = new Date(order.processed_at || order.created_at || '').getTime();
  if (Number.isFinite(createdMs) && Date.now() - createdMs < 71 * 3600 * 1000) {
    body.timestamp_micros = String(createdMs * 1000);
  }
  return { body, hasVisitorId: Boolean(clientId) };
}

async function serveOrderPaid(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex');

  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }
  const webhookSecret = process.env.SHOPIFY_WEBHOOK_SECRET;
  const apiSecret = process.env.GA_API_SECRET;
  if (!webhookSecret || !apiSecret) {
    res.status(503).json({ error: 'Not configured' });
    return;
  }

  const raw = await readRawBody(req);
  const hmacHeader = req.headers['x-shopify-hmac-sha256'];
  if (!isValidShopifyHmac(raw, Array.isArray(hmacHeader) ? hmacHeader[0] : hmacHeader, webhookSecret)) {
    res.status(401).json({ error: 'Invalid signature' });
    return;
  }

  let order: any;
  try {
    order = JSON.parse(raw.toString('utf8'));
  } catch {
    res.status(400).json({ error: 'Invalid JSON' });
    return;
  }

  // Test orders and the "Send test notification" sample are acknowledged
  // but not recorded, so they don't count as sales.
  if (order?.test === true || !order?.id) {
    res.status(200).json({ recorded: false, reason: 'test order' });
    return;
  }

  const { body, hasVisitorId } = buildPurchaseEvent(order);
  try {
    const url = `${GA_MP_ENDPOINT}?measurement_id=${GA_MEASUREMENT_ID}&api_secret=${encodeURIComponent(apiSecret)}`;
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    // GA answers 2xx when it accepted the request. A non-2xx makes Shopify
    // retry the webhook later.
    if (!response.ok) {
      res.status(502).json({ recorded: false, gaStatus: response.status });
      return;
    }
    res.status(200).json({ recorded: true, hasVisitorId });
  } catch {
    res.status(502).json({ recorded: false });
  }
}

// Also serves routes Google should not index (kept in this same function
// because the Vercel Hobby plan allows at most 12 functions per deployment):
//   mode=notfound -> any URL the site does not have: real 404 + noindex.
//                    Visitors still get the store (the app shows its home page).
//   mode=private  -> cart, wishlist, orders, account, track order: 200 + noindex.
async function serveShell(req: VercelRequest, res: VercelResponse, mode: string) {
  let html: string;
  try {
    html = await loadIndexHtml(req);
  } catch {
    res.status(500).send('Unable to load page');
    return;
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('X-Robots-Tag', 'noindex');
  res.setHeader('Cache-Control', 'public, s-maxage=600, stale-while-revalidate=86400');
  res.status(mode === 'private' ? 200 : 404).send(addNoindex(removeCanonical(html)));
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const mode = String(req.query.mode || '');
  if (mode === 'sitemap') {
    await serveSitemap(res);
    return;
  }
  if (mode === 'gmcfeed') {
    await serveGmcFeed(res);
    return;
  }
  if (mode === 'indexnow') {
    await serveIndexNow(req, res);
    return;
  }
  if (mode === 'orderpaid') {
    await serveOrderPaid(req, res);
    return;
  }
  if (mode === 'page') {
    await servePage(req, res, String(req.query.page || '').replace(/[^a-z-]/g, ''));
    return;
  }
  if (mode === 'collection') {
    await serveCollection(req, res, String(req.query.handle || '').replace(/[^a-z0-9-]/gi, ''));
    return;
  }
  if (mode === 'notfound' || mode === 'private') {
    await serveShell(req, res, mode);
    return;
  }

  const handle = String(req.query.handle || '').replace(/[^a-z0-9-]/gi, '');

  let html: string;
  try {
    html = await loadIndexHtml(req);
  } catch {
    res.status(500).send('Unable to load page');
    return;
  }

  res.setHeader('Content-Type', 'text/html; charset=utf-8');

  let status = 200;
  try {
    const product = handle ? await loadProduct(handle) : null;
    if (product) {
      html = injectSeo(html, product, `${SITE_URL}/product/${product.handle}`);
      html = injectRootContent(html, renderProductContent(product));
      // Cache at the edge for 10 minutes, serve stale while refreshing.
      res.setHeader('Cache-Control', 'public, s-maxage=600, stale-while-revalidate=86400');
    } else {
      // The product does not exist (deleted, renamed or mistyped URL): answer
      // with a real 404 so Google drops it instead of reporting a "soft 404".
      status = 404;
      html = addNoindex(removeCanonical(html));
      res.setHeader('Cache-Control', 'public, s-maxage=300');
    }
  } catch {
    // Shopify could not be reached: serve the normal page so it still works.
    res.setHeader('Cache-Control', 'public, s-maxage=60');
  }

  res.status(status).send(html);
}
