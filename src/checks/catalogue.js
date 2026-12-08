import { config, currentSeason, oppositeSeason, seasonWords } from '../lib/config.js';
import { adminProductUrl, adminCollectionUrl } from '../lib/shopify.js';
import { issue, item } from '../lib/issues.js';
import {
  loadAllProductsLight, loadProductsDetailed, isActive, ageDays, isCodeOnlyTitle,
  productTags, productAttributes, chartSizesFromHtml, offeredSizes, isStdSize, handleProblem,
  isWrongTag, correctTag, productCode, buildSeo, cleanHandle, loadAllCollections,
} from '../lib/products.js';

const cat = config.catalogue;

const pItem = (p, detail = '', fix = '', where = '') =>
  item(p.id, `${productCode(p)} (${p.handle})`, { url: adminProductUrl(p.id), detail, fix, where });

export async function runCatalogue(ctx) {
  const all = await loadAllProductsLight();
  const active = await loadProductsDetailed(['active']);
  const drafts = all.filter((p) => String(p.status).toUpperCase() === 'DRAFT');
  const issues = [];

  ctx.kpis.activeProducts = active.length;
  ctx.kpis.draftProducts = drafts.length;
  ctx.kpis.totalProducts = all.length;

  // 1. Missing images / zero prices / broken sale prices
  const noImage = active.filter((p) => !(p.media?.nodes || []).some((m) => m.mediaContentType === 'IMAGE'));
  const zeroPrice = active.filter((p) => (p.variants?.nodes || []).some((v) => !Number(v.price)));
  const badCompare = active.filter((p) => (p.variants?.nodes || []).some(
    (v) => v.compareAtPrice && Number(v.compareAtPrice) <= Number(v.price),
  ));
  const basics = [
    ...noImage.map((p) => pItem(p, 'No product image', 'Upload product photos in the Media box', 'Product → Media')),
    ...zeroPrice.map((p) => pItem(p, `Price is 0 on: ${(p.variants?.nodes || []).filter((v) => !Number(v.price)).map((v) => v.title).join(', ')}`, 'Set the correct selling price on those sizes', 'Product → Variants → Price')),
    ...badCompare.map((p) => { const v = (p.variants?.nodes || []).find((x) => x.compareAtPrice && Number(x.compareAtPrice) <= Number(x.price)); return pItem(p, `Compare-at Rs ${Number(v.compareAtPrice)} is not above price Rs ${Number(v.price)}`, 'Raise Compare-at price above Price, or clear it if not on sale', 'Product → Variants → Compare-at price'); }),
  ];
  if (basics.length) {
    issues.push(issue({
      id: 'product-basics', area: 'Catalogue', severity: 'critical', owner: 'Store team',
      title: `${basics.length} live product problems with images or prices`,
      why: 'Customers can see these right now: blank cards, free items, or fake-looking discounts.',
      fix: 'Open each product, add images / correct the price or compare-at price.',
      items: basics,
    }));
  }

  // 2. Negative stock (overselling)
  const negative = active.flatMap((p) => (p.variants?.nodes || [])
    .filter((v) => Number(v.inventoryQuantity) < 0)
    .map((v) => item(v.id, `${productCode(p)} – size ${v.title}`, { url: adminProductUrl(p.id), detail: `Stock is ${v.inventoryQuantity}${v.inventoryPolicy === 'CONTINUE' ? ' · "Continue selling when out of stock" is ON' : ''}`, fix: `Count size ${v.title} and set the real quantity${v.inventoryPolicy === 'CONTINUE' ? '; untick "Continue selling when out of stock"' : ''}`, where: `Product → Variants → ${v.title} → Inventory` })));
  if (negative.length) {
    issues.push(issue({
      id: 'negative-stock', area: 'Inventory', severity: 'critical', owner: 'Inventory team',
      title: `${negative.length} live ${negative.length === 1 ? 'size has' : 'sizes have'} negative stock (sold more than you have)`,
      why: 'Orders were taken for pieces that do not exist — these become cancellations and angry customers.',
      fix: 'Recount these sizes and correct stock. If a design is not made-to-order, untick "Continue selling when out of stock".',
      items: negative,
    }));
  }

  // 3. Low stock (info for buying team)
  const low = active.filter((p) => Number(p.totalInventory) > 0 && Number(p.totalInventory) <= cat.lowStockThreshold);
  ctx.kpis.lowStockProducts = low.length;
  if (low.length) {
    issues.push(issue({
      id: 'low-stock', area: 'Inventory', severity: 'info', owner: 'Inventory team',
      title: `${low.length} live products have ${cat.lowStockThreshold} or fewer pieces left`,
      why: 'Restock bestsellers or plan to remove these before they sell out.',
      fix: 'Review with the buying team.',
      items: low.map((p) => pItem(p, `Only ${p.totalInventory} left in total`, 'Restock or plan to move to Sale')),
    }));
  }

  // 4. Size chart does not cover every size on sale
  const sizeIssues = [];
  for (const p of active) {
    const chart = chartSizesFromHtml(p.descriptionHtml);
    const offered = offeredSizes(p);
    if (!chart.length || !offered.length) continue;
    const missing = offered.filter((s) => isStdSize(s) && !chart.includes(s));
    if (missing.length) sizeIssues.push(pItem(p, `Sells ${offered.join(' / ')} but the size chart only has ${chart.join(' / ')}`, `Add ${missing.join(' and ')} column${missing.length > 1 ? 's' : ''} to the size chart`, 'Product → Description → size chart table'));
  }
  if (sizeIssues.length) {
    issues.push(issue({
      id: 'size-chart-gap', area: 'Catalogue', severity: 'critical', owner: 'Store team',
      title: `${sizeIssues.length} products sell sizes that are missing from their size chart`,
      why: 'Customers choosing those sizes are guessing measurements — a direct cause of returns.',
      fix: 'Add the missing size column (usually XL) to the size chart for these products.',
      items: sizeIssues,
    }));
  }

  // 5. Product titles are only codes (SEO)
  const codeTitles = active.filter((p) => isCodeOnlyTitle(p.title));
  const noSeoTitle = codeTitles.filter((p) => !p.seo?.title);
  if (noSeoTitle.length) {
    issues.push(issue({
      id: 'code-only-titles', area: 'SEO', severity: 'warning', owner: 'Developer',
      title: `${noSeoTitle.length} live products are titled only with a code (e.g. "${productCode(noSeoTitle[0])}")`,
      why: 'Google shows "AC7764 – Aoun Collection". Nobody searches for that, so these pages get almost no free traffic.',
      fix: 'Run the "seo" fix: it writes a search title like "Black Embroidered Dhanak 2-Piece Suit | AC7764" from the product details (product title and code stay the same).',
      autoFix: 'seo',
      items: noSeoTitle.map((p) => { const seo = buildSeo(p); return pItem(p, `Google shows: "${p.title} – ${config.storeName}"`, seo ? `Set Page title to: "${seo.title}"` : 'Fill colour / fabric / work details first, then run the seo fix', 'Product → Search engine listing → Page title'); }),
    }));
  }

  // 6. Meta descriptions missing or auto-generated from the details table
  const weakMeta = active.filter((p) => {
    const d = (p.seo?.description || '').trim();
    return !d || /^product details/i.test(d);
  });
  if (weakMeta.length) {
    issues.push(issue({
      id: 'weak-meta', area: 'SEO', severity: 'warning', owner: 'Developer',
      title: `${weakMeta.length} live products have no proper Google description`,
      why: 'Google currently shows "Product Details Bottom Style Straight Trouser Color Type…" under the result.',
      fix: 'Run the "seo" fix to write a short, readable description for each.',
      autoFix: 'seo',
      items: weakMeta.map((p) => { const seo = buildSeo(p); const d = (p.seo?.description || '').trim(); return pItem(p, d ? `Current: "${d.slice(0, 70)}…"` : 'Meta description is empty', seo ? `Set Meta description to: "${seo.description}"` : 'Write a 1–2 line description of the outfit', 'Product → Search engine listing → Meta description'); }),
    }));
  }

  // 7. WhatsApp-quality photos
  let whatsappImages = 0;
  for (const p of active) {
    const imgs = (p.media?.nodes || []).filter((m) => m.mediaContentType === 'IMAGE');
    whatsappImages += imgs.filter((m) => /whatsapp|-wa\d+/i.test(m.image?.url || '')).length;
  }
  if (whatsappImages) {
    issues.push(issue({
      id: 'whatsapp-images', area: 'Content', severity: 'info', owner: 'Content team',
      title: `${whatsappImages} live product images are WhatsApp exports`,
      why: 'WhatsApp compresses photos heavily, so product images look soft on large phones and desktop.',
      fix: 'Upload original camera/editor files for new products (rename files to the product, e.g. ac7764-black-front.jpg).',
      count: whatsappImages,
    }));
  }

  // 8. Duplicate / typo handles
  const handleItems = active
    .map((p) => ({ p, problem: handleProblem(p.handle) }))
    .filter((x) => x.problem)
    .map(({ p, problem }) => pItem(p, `URL: /products/${p.handle} (${problem})`, `Change URL handle to "${cleanHandle(p.handle)}" with redirect ticked`, 'Product → Search engine listing → URL handle'));
  const allCopyHandles = all.filter((p) => handleProblem(p.handle)).length;
  if (handleItems.length || allCopyHandles) {
    issues.push(issue({
      id: 'bad-handles', area: 'SEO', severity: handleItems.length ? 'warning' : 'info', owner: 'Developer',
      title: `${handleItems.length} live product ${handleItems.length === 1 ? 'URL is a duplicate or has a typo' : 'URLs are duplicates or have typos'} (${allCopyHandles} across the whole store)`,
      why: 'URLs like ".../ac5533-copy-2" look untrustworthy and split Google ranking between copies.',
      fix: 'Run the "handles" fix: it renames to the clean URL and adds a redirect from the old one automatically.',
      autoFix: 'handles',
      items: handleItems,
    }));
  }

  // 9. Duplicate titles among live products
  const titleCount = {};
  active.forEach((p) => { titleCount[p.title] = (titleCount[p.title] || 0) + 1; });
  const dupTitles = active.filter((p) => titleCount[p.title] > 1);
  if (dupTitles.length) {
    issues.push(issue({
      id: 'duplicate-titles', area: 'Catalogue', severity: 'warning', owner: 'Store team',
      title: `${dupTitles.length} live products share a title with another product`,
      why: 'Customers and staff cannot tell them apart; often one is an old copy that should be archived.',
      fix: 'Keep one, archive the duplicate (or rename if they are different colours).',
      items: dupTitles.map((p) => pItem(p, `Same title "${p.title}" as another live product`, 'Archive the old copy, or add the colour to tell them apart', 'Product → Status (top right)')),
    }));
  }

  // 10. Tag spelling inconsistencies + stale "New Arrival"
  const tagItems = [];
  const staleNew = [];
  const newTags = cat.newArrivalTags.map((t) => t.toLowerCase());
  for (const p of active) {
    const tags = productTags(p);
    const wrong = tags.filter(isWrongTag);
    if (wrong.length) tagItems.push(pItem(p, `Wrong tag${wrong.length > 1 ? 's' : ''}: ${wrong.map((t) => `"${t}"`).join(', ')}`, wrong.map((t) => `Replace "${t}" with "${correctTag(t)}"`).join('; '), 'Product → Product organization → Tags'));
    if (tags.some((t) => newTags.includes(t.toLowerCase())) && ageDays(p.createdAt) > cat.newArrivalMaxAgeDays) {
      staleNew.push(pItem(p, `Added ${Math.round(ageDays(p.createdAt))} days ago, still tagged "${tags.find((t) => newTags.includes(t.toLowerCase()))}"`, `Remove the "${tags.find((t) => newTags.includes(t.toLowerCase()))}" tag`, 'Product → Product organization → Tags'));
    }
  }
  if (tagItems.length) {
    issues.push(issue({
      id: 'tag-spelling', area: 'Catalogue', severity: 'info', owner: 'Developer',
      title: `${tagItems.length} live products have a wrong tag`,
      why: 'A misspelt or wrong tag (e.g. "New Arrivals" instead of "New Arrival", or a typo) keeps the product out of the collection and filter that should show it. Capital vs small letters are ignored — Shopify treats those as the same tag.',
      fix: 'Run the "tags" fix (it skips any tag a smart collection depends on, so nothing disappears from the site).',
      autoFix: 'tags',
      items: tagItems,
    }));
  }
  if (staleNew.length) {
    issues.push(issue({
      id: 'stale-new-arrivals', area: 'Merchandising', severity: 'warning', owner: 'Store team',
      title: `${staleNew.length} products are still tagged New Arrival after ${cat.newArrivalMaxAgeDays}+ days`,
      why: 'Old designs in "New Arrivals" make the store look like nothing new is coming in.',
      fix: 'Run the "tags" fix with "expire new arrivals" ticked, or remove the tag manually.',
      autoFix: 'tags',
      items: staleNew,
    }));
  }

  // 11. Season contradictions (tags vs product details)
  const season = currentSeason();
  const seasonItems = [];
  for (const p of active) {
    const tags = productTags(p).map((t) => t.toLowerCase());
    const hasSummer = tags.includes('summer');
    const hasWinter = tags.includes('winter');
    const attrSeason = (productAttributes(p).season || '').toLowerCase();
    if (hasSummer && hasWinter) seasonItems.push(pItem(p, 'Tagged both Summer and Winter', `Keep only the ${attrSeason.includes('summer') ? 'Summer' : attrSeason.includes('winter') ? 'Winter' : 'correct season'} tag`, 'Product → Tags'));
    else if (attrSeason.includes('winter') && hasSummer && !hasWinter) seasonItems.push(pItem(p, 'Season detail says Winter, but tagged Summer', 'Replace tag "Summer" with "Winter"', 'Product → Tags'));
    else if (attrSeason.includes('summer') && hasWinter && !hasSummer) seasonItems.push(pItem(p, 'Season detail says Summer, but tagged Winter', 'Replace tag "Winter" with "Summer"', 'Product → Tags'));
  }
  if (seasonItems.length) {
    issues.push(issue({
      id: 'season-mismatch', area: 'Merchandising', severity: 'warning', owner: 'Store team',
      title: `${seasonItems.length} products are in the wrong season collection`,
      why: `It is ${season} season now — winter pieces showing in Summer collections (or the reverse) confuse shoppers.`,
      fix: 'Correct the Summer/Winter tag to match the product\'s Season detail.',
      items: seasonItems,
    }));
  }
  ctx.kpis.season = season;
  ctx.kpis.liveProductsInSeason = active.filter((p) => productTags(p).some((t) => seasonWords(season).includes(t.toLowerCase()))).length;
  ctx.kpis.liveProductsOffSeason = active.filter((p) => productTags(p).some((t) => seasonWords(oppositeSeason(season)).includes(t.toLowerCase()))).length;

  // 12. Test products & draft clutter
  const tests = all.filter((p) => /\btest\b/i.test(p.title));
  const oldDrafts = drafts.filter((p) => ageDays(p.createdAt) > cat.oldDraftDays);
  const clutter = [
    ...tests.map((p) => pItem(p, `Test product (${String(p.status).toLowerCase()})`, 'Delete this product', 'Product → bottom → Delete product')),
  ];
  if (tests.length || oldDrafts.length) {
    issues.push(issue({
      id: 'store-clutter', area: 'Catalogue', severity: 'info', owner: 'Store team',
      title: `${drafts.length} drafts in the store (${oldDrafts.length} older than ${cat.oldDraftDays} days)${tests.length ? `, ${tests.length} test products` : ''}`,
      why: 'Thousands of old drafts slow down admin search, exports, and app syncs, and make mistakes easier.',
      fix: 'Archive (not delete) drafts that will never go live. Delete test products.',
      items: clutter,
      count: oldDrafts.length + tests.length,
    }));
  }

  // 13. Duplicate products by SKU (same code sold as separate listings)
  const skuMap = {};
  for (const p of active) {
    for (const v of (p.variants?.nodes || [])) {
      const sku = (v.sku || '').trim();
      if (!sku) continue;
      if (!skuMap[sku]) skuMap[sku] = [];
      skuMap[sku].push({ p, variant: v });
    }
  }
  const dupSkuItems = [];
  for (const [sku, entries] of Object.entries(skuMap)) {
    if (entries.length <= 1) continue;
    const productIds = [...new Set(entries.map((e) => e.p.id))];
    if (productIds.length <= 1) continue; // same product, multiple sizes sharing a SKU — not a duplicate
    for (const { p } of entries.filter((e, i, arr) => arr.findIndex((x) => x.p.id === e.p.id) === i)) {
      const others = productIds.filter((id) => id !== p.id).map((id) => productCode(active.find((x) => x.id === id)));
      dupSkuItems.push(pItem(p, `SKU "${sku}" also exists on: ${others.join(', ')}`, 'Archive or delete the duplicate listing — keep only one product per SKU', 'Product → Variants → SKU'));
    }
  }
  if (dupSkuItems.length) {
    issues.push(issue({
      id: 'duplicate-skus', area: 'Catalogue', severity: 'warning', owner: 'Store team',
      title: `${dupSkuItems.length} live products share a SKU with another product`,
      why: 'The same SKU on two products causes inventory errors, duplicate reporting, and confuses order processing.',
      fix: 'Archive the duplicate product (keep whichever has the most accurate stock and images). If the products are genuinely different, give them distinct SKUs.',
      items: dupSkuItems,
    }));
  }

  // 14. Collections with an empty title or no description
  let collections = [];
  try {
    collections = await loadAllCollections();
  } catch (err) {
    console.warn('[catalogue] could not load collections:', err.message);
  }

  const colItem = (c, detail, fix, where) =>
    item(c.id, c.title ? `"${c.title}" (/collections/${c.handle})` : `/collections/${c.handle} (no title)`,
      { url: adminCollectionUrl(c.id), detail, fix, where });

  const noTitle = collections.filter((c) => !c.title?.trim());
  const noDesc = collections.filter((c) => c.title?.trim() && !c.descriptionHtml?.replace(/<[^>]+>/g, '').trim());
  const colIssueItems = [
    ...noTitle.map((c) => colItem(c, 'Collection has no title — it shows as blank in the navigation and on the page', 'Add a clear, customer-facing title (e.g. "New Arrival", "Winter Sale")', 'Collections → Title')),
    ...noDesc.map((c) => colItem(c, `Collection "${c.title}" has no description`, 'Add 1–2 sentences about what this collection contains — helps SEO and customers', 'Collections → Description')),
  ];
  if (colIssueItems.length) {
    issues.push(issue({
      id: 'empty-collection-metadata', area: 'Collections', severity: 'warning', owner: 'Store team',
      title: `${noTitle.length ? `${noTitle.length} collection${noTitle.length > 1 ? 's have' : ' has'} no title` : ''}${noTitle.length && noDesc.length ? '; ' : ''}${noDesc.length ? `${noDesc.length} collection${noDesc.length > 1 ? 's have' : ' has'} no description` : ''}`,
      why: 'Collections without a title look blank in the navigation bar. Collections without a description miss an easy SEO opportunity — Google uses it as the page\'s snippet.',
      fix: 'Open each collection in Shopify admin, add a clear title and a 1–2 sentence description.',
      items: colIssueItems,
    }));
  }
  ctx.kpis.totalCollections = collections.length;

  ctx.activeProducts = active; // shared with the storefront check (product sampling)
  return issues;
}
