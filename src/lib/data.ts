/**
 * Build-time data access for menu.json and site.config.json (PRD §6).
 * Import from here — never read the JSON files directly in pages.
 * Validation errors are rewritten to say exactly which field to fix.
 */
import { readFileSync, existsSync } from 'node:fs';
import { z } from 'astro/zod';
import { menuSchema, type Menu, type MenuItem, type Combo, type Addon } from '../schemas/menu';
import { siteConfigSchema, type SiteConfig } from '../schemas/site-config';
import { formatTime, formatTimeRange } from './pricing';
import { allowedAddonCodes } from './menu-mappings';
import { groupMenuCategories } from './menu-categories';
import { NAVARATRI_CODES, navaratriExpired } from './navaratri-window';

function loadJson<T>(file: string, schema: z.ZodType<T>): T {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf-8'));
  } catch (e) {
    throw new Error(
      `${file} is not valid JSON — usually a missing comma or quote near the last edit. (${(e as Error).message})`,
    );
  }
  const result = schema.safeParse(raw);
  if (!result.success) {
    const lines = result.error.issues
      .map((i) => `  • ${file} → ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid data — fix these fields and rebuild:\n${lines}`);
  }
  return result.data;
}

const sourceMenu: Menu = loadJson('menu.json', menuSchema);
// Static deployments after the festival build the ordinary menu automatically.
// The source retains the seven campaign records for audit and easy review.
export const menu: Menu = navaratriExpired()
  ? { ...sourceMenu, Menu_Items: sourceMenu.Menu_Items.filter((item) => !NAVARATRI_CODES.has(item.product_code)) }
  : sourceMenu;
export const site: SiteConfig = loadJson('site.config.json', siteConfigSchema);

/* ---------- derived helpers ---------- */

const NON_VEG = /\b(chicken|egg|mutton|fish|prawn|keema)\b/i;

/** Veg flag: explicit `veg` field wins; otherwise derived (PRD §6). */
export function isVeg(item: MenuItem): boolean {
  if (typeof item.veg === 'boolean') return item.veg;
  if (/\[veg preparation\]/i.test(item.description)) return true;
  return !NON_VEG.test(`${item.item_name} ${item.description}`);
}

/* ---------- display copy (Phase 4) ----------
 * menu.json is the Zomato mirror and stays byte-for-byte untouched (PRD §6).
 * Everything the visitor reads is cleaned here, at render time:
 *   - emoji / pictographs are stripped (premium copy pass, owner 2026-07-30)
 *   - catalogue markers ("[Regular, 7 inches]", "[Veg preparation]") leave the
 *     name/description, but the ones that carry real buying information (size,
 *     spice level) come back as a muted meta line via `displayMeta()`
 * The site is 100% pure veg (PRD §3), so "[Veg preparation]" is dropped from
 * every item — it's stated once, prominently, instead of 32 times.
 */

const EMOJI = /[\p{Extended_Pictographic}\u{200D}\u{FE0F}\u{20E3}]/gu;
const CHILLI = /\u{1F336}/gu;
const VEG_MARKER = /veg\s*preparation/i;

const tidy = (s: string) => s.replace(/\s{2,}/g, ' ').replace(/\s+([,.])/g, '$1').trim();

/** Name as shown on a card: no emoji, no `[bracket]` catalogue markers. */
export function displayName(raw: string): string {
  return tidy(raw.replace(/\[[^\]]*\]/g, '').replace(EMOJI, ''));
}

/**
 * The buying information that was hiding inside the markers, as short muted
 * chips: size ("Regular · 7 inches", "25 g") and spice level.
 */
export function displayMeta(raw: string): string[] {
  const meta: string[] = [];
  for (const [, inner] of raw.matchAll(/\[([^\]]*)\]/g)) {
    if (VEG_MARKER.test(inner)) continue;
    const size = inner
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean)
      .join(' · ');
    if (size) meta.push(size);
  }
  const chillies = (raw.match(CHILLI) ?? []).length;
  if (chillies === 1) meta.push('Spicy');
  else if (chillies > 1) meta.push('Extra spicy');
  return meta;
}

/** Explicit metadata takes precedence; old catalogue markers remain the fallback. */
export function entryMeta(entry: {tags?: string[];serving?: {amount:number;unit:string}}, raw: string): string[] {
  if (entry.tags === undefined && entry.serving === undefined) return displayMeta(raw);
  const fallback = displayMeta(raw);
  const size = entry.serving ? [`${entry.serving.amount} ${entry.serving.unit}`] : fallback.filter(p=>!['Spicy','Extra spicy'].includes(p));
  const tags = entry.tags ?? fallback.filter(p=>['Spicy','Extra spicy'].includes(p));
  const parts = [...size,...tags];
  return parts.map(displayName).filter(Boolean);
}

/** Strip catalogue markers like "[Veg preparation]" for display copy. */
export function displayDescription(item: { description: string }): string {
  return tidy(item.description.replace(/\[[^\]]*\]/g, '').replace(EMOJI, ''));
}

const availableComponents = menu.Menu_Items.filter((item) => item.status === 'available');
export const availableItems = availableComponents.filter((item) => !item.combo_only);
export const availableCombos = menu.Combos.filter((c) => c.status === 'available' && !c.order_window);
export const christmasCombos = menu.Combos.filter((c) => c.status === 'available' && c.order_window);
export const christmasWindow = christmasCombos[0]?.order_window;
export const CHRISTMAS_GROUP = 'Christmas Combos';
export const availableAddons = menu.Add_ons.filter((a) => a.status === 'available');

/** Categories in menu.json order, each with its available items. */
export const categories: { name: string; items: MenuItem[] }[] = groupMenuCategories(availableItems,menu.Menu_Categories);

export const heroDish: MenuItem =
  availableItems.find((i) => i.product_code === site.hero_dish_code) ??
  (() => {
    throw new Error(
      `site.config.json → hero_dish_code ${site.hero_dish_code} matches no available item in menu.json`,
    );
  })();

/* ---------- the orderable catalogue ---------- */

/**
 * One thing a customer can put in an order: a menu item, a combo, or an add-on,
 * flattened into the shape the order form actually needs.
 *
 * `id` is what the cart stores in localStorage, so it must stay stable — it is
 * built from the catalogue codes, which MEMORY.md already pins as the join keys
 * to Zomato. Renaming a dish does not orphan a cart; changing its code does.
 */
export interface OrderableRow {
  id: string;
  name: string;
  price: number;
  /** Still cooked during the late-night window? The boiling stations are not. */
  lateNight: boolean;
  /** The heading this belongs under — a category name, "Combos" or "Add-ons". */
  group: string;
  /** Allowed extras for the dish or the main item in a combo. */
  addonIds?: string[];
  orderWindow?: { starts_at: string; ends_at: string };
  doughExcluded?: boolean;
  contents?: string;
}

const lateNightOffCategories = new Set(site.delivery.late_night.unavailable_categories);
const lateNightOffItems = new Set(site.delivery.late_night.unavailable_items);
const itemsByCode = new Map(availableComponents.map((item) => [item.product_code, item]));
const allAddonCodes = availableAddons.map((addon) => addon.addon_code);

function addonIdsFor(item: MenuItem): string[] {
  return allowedAddonCodes(item.product_code, item.category, allAddonCodes, menu.Addon_Mappings)
    .map((code) => `addon-${code}`);
}


/** Only the boiling stations shut after closing — everything else stays on. */
function servedLateNight(category: string, itemName: string): boolean {
  return !lateNightOffCategories.has(category) && !lateNightOffItems.has(itemName);
}

function itemServedLateNight(item: MenuItem): boolean {
  return item.late_night_available ?? servedLateNight(item.category, item.item_name);
}

/**
 * Every orderable thing, in menu order. Built here rather than in a page so the
 * price calculator, the checkout page and the add-to-cart buttons cannot end up
 * with three different ideas of what is on the menu at 1am.
 */
export const orderCatalog: OrderableRow[] = [
  ...categories.flatMap(({ name, items }) =>
    items.map((i) => ({
      id: `item-${i.product_code}`,
      name: displayName(i.display_name || i.item_name),
      price: i.price,
      lateNight: itemServedLateNight(i),
      group: name,
      addonIds: addonIdsFor(i),
    })),
  ),
  ...[...christmasCombos, ...availableCombos].map((combo) => {
    const main = itemsByCode.get(combo.items_included[0]);
    return {
      id: `combo-${combo.combo_code}`,
      name: displayName(combo.combo_name),
      price: combo.combo_price,
      lateNight: (combo.late_night_available ?? !lateNightOffItems.has(combo.combo_name)) &&
        combo.items_included.every((code) => {
          const item = itemsByCode.get(code);
          return item !== undefined && itemServedLateNight(item);
        }),
      group: combo.order_window ? CHRISTMAS_GROUP : 'Combos',
      addonIds: !combo.order_window && main ? addonIdsFor(main) : [],
      orderWindow: combo.order_window,
      doughExcluded: combo.dough_excluded,
      contents: combo.order_window ? displayDescription(combo) : undefined,
    };
  }),
  ...availableAddons.map((a) => ({
    id: `addon-${a.addon_code}`,
    name: displayName(a.addon_name),
    price: a.addon_price,
    lateNight: a.late_night_available ?? !lateNightOffItems.has(a.addon_name),
    group: 'Add-ons',
  })),
];

/**
 * Cart ids the kitchen does not cook during the late-night window.
 *
 * Exported so the Add buttons can consult the same source as the price
 * calculator and checkout. Without this they did not: a customer could add
 * pasta from the menu at 1am with nothing to say it would not be cooked, and
 * only find out at checkout (owner-reported, 2026-08-17).
 */
export const lateNightOffCartIds: ReadonlySet<string> = new Set(
  orderCatalog.filter((r) => !r.lateNight).map((r) => r.id),
);

/** Raw window bounds, for the client-side "is it late night right now" check. */
export const lateNightWindow = {
  from: site.delivery.late_night.from,
  to: site.delivery.late_night.to,
} as const;

/** The same catalogue grouped for rendering, preserving menu order. */
export const orderCatalogGroups: { name: string; rows: OrderableRow[] }[] = (() => {
  const map = new Map<string, OrderableRow[]>();
  for (const row of orderCatalog) {
    if (!map.has(row.group)) map.set(row.group, []);
    map.get(row.group)!.push(row);
  }
  return [...map.entries()].map(([name, rows]) => ({ name, rows }));
})();

/** Cart id for anything in the catalogue — the one place these strings are built. */
export const itemCartId = (productCode: string) => `item-${productCode}`;
export const comboCartId = (comboCode: string) => `combo-${comboCode}`;
export const addonCartId = (addonCode: string) => `addon-${addonCode}`;

/* ---------- delivery copy (spec: FAQ, banner and calculator all read
   site.delivery — these helpers exist so that no page hand-formats a rupee
   or a time range on its own) ---------- */

/** All standard distance bands, directly from site.config.json. */
export const deliverySlabLine = site.delivery.slabs.map((s) => `₹${s.charge} for ${s.label}`).join(' · ');

/** Free delivery is specific to this distance band. */
export function slabFreeAboveLine(slab: SiteConfig['delivery']['slabs'][number]): string {
  return `FREE from ₹${slab.free_above} for ${slab.label}`;
}

/** Free-delivery line for the first (cheapest) slab — matches the banner's target wording. */
export const deliveryFreeAboveLine = slabFreeAboveLine(site.delivery.slabs[0]);

/** Each band's inclusive threshold comes from the shared configuration. */
export const deliveryFreeAboveLineAll = site.delivery.slabs.filter((slab) => slab.free_above !== undefined).map(slabFreeAboveLine).join(' · ');
export const deliveryFreeAboveBannerLine = `Free delivery during normal hours: ${deliveryFreeAboveLineAll}`;

/* ---------- late night ---------- */
/** Late night uses the same delivery rates as every other time. */
export const lateNightDeliveryBands = site.delivery.slabs.map((slab) => ({ label: slab.label, amount: slab.charge }));
export const lateNightDeliveryLine = lateNightDeliveryBands.map((b) => `₹${b.amount} for ${b.label}`).join(', ');

/**
 * Why it costs more, in the owner's own reasons (22 Aug 2026).
 *
 * Rider safety is deliberately phrased as what it costs US rather than as a
 * risk to worry about. It is the honest reason either way, but telling a
 * customer the road is dangerous at 1am plants a question nobody asked and
 * implies we accepted a risk on their behalf. Safety belongs in the policy -
 * a cutoff hour, a distance limit - not in the price list.
 */
export const lateNightReasons = [
  'the oven has to come back up to temperature from cold, which takes time and a real amount of electricity',
  'someone who has already finished their shift has to come back and work it',
];


/**
 * Banner disclosure lines (owner rule, 2026-08-14): a surcharge is never
 * advertised without a way to see the real number before ordering — both
 * of these are always paired with the calculator link wherever they render.
 * The surcharge, standard delivery, and full advance rule come from config.
 */
export const lateNightBannerLine = `Late night from ${formatTime(site.delivery.late_night.from)}: normal delivery charges + ₹${site.delivery.late_night.kitchen_charge} kitchen reopen · full advance payment required`;

/**
 * Rain is a standing POLICY disclosure — it stays on the banner regardless
 * of delivery.rain.active, worded conditionally so it never surprises
 * anyone the day it turns on. Only the calculator and the live charge
 * itself read `rain.active`.
 * "Rain: +₹29 while it lasts"
 */
export const rainBannerLine = `Rain: +₹${site.delivery.rain.surcharge} while it lasts`;

/** Compact single-line fallback for narrow banners: discloses the surcharges exist without the numbers, always paired with the calculator link. */
export const surchargesCompactLine = 'Late-night and rain orders cost extra';

/** Furthest distance served directly (the last slab's km_to) — beyond this, Zomato/Swiggy. */
export const maxDeliveryKm = site.delivery.slabs[site.delivery.slabs.length - 1].km_to;

export const lateNightTimeRange = formatTimeRange(site.delivery.late_night.from, site.delivery.late_night.to);

/* ---------- images ---------- */

const IMAGE_DIRS = ['product_images', 'combo_images', 'add_on_images', 'brand_images'];
const PLACEHOLDER = '/static/images/brand_images/The%20Oven%20vibe_logo.webp';
/** Upper bound on the `-2`, `-3`, … scan — a guard against an endless loop, not a product limit. */
const MAX_PHOTOS_PER_ITEM = 8;

export interface MenuImage {
  avif: string | null;
  webp: string;
  placeholder?: true;
}

/**
 * Resolve an image_code to site-absolute AVIF/WebP URLs.
 * Missing image → build-time warning + brand placeholder (PRD §6: warn, don't fail).
 */
export function imageFor(entry: MenuItem | Combo | Addon): MenuImage {
  const code =
    'image_code' in entry && entry.image_code
      ? entry.image_code
      : (entry as MenuItem).product_code;
  for (const dir of IMAGE_DIRS) {
    const base = `static/images/${dir}/${code}`; // URL path (unchanged from v1)
    const disk = `public/${base}`; // on disk, assets live under public/
    if (existsSync(`${disk}.webp`)) {
      return {
        avif: existsSync(`${disk}.avif`) ? `/${base}.avif` : null,
        webp: `/${base}.webp`,
      };
    }
  }
  console.warn(`[menu] no image found for code ${code} — using brand placeholder`);
  return { avif: null, webp: PLACEHOLDER, placeholder: true };
}

/**
 * Every photo for an entry, in display order: the main image first, then any
 * extra shots saved beside it as `<code>-2`, `<code>-3`, … in the same folder.
 * Adding a photo is a file drop — no menu.json edit — which is how photo 1 has
 * always worked (see `imageFor`). Numbering must not skip: the scan stops at
 * the first missing number, so a `-4` with no `-3` is invisible.
 *
 * A one-photo item returns a one-element array, and `MenuCard` renders that
 * exactly as it did before galleries existed.
 */
export function galleryFor(entry: MenuItem | Combo | Addon): MenuImage[] {
  const first = imageFor(entry);
  if (first.webp === PLACEHOLDER) return [first];

  const photos = [first];
  const stem = first.webp.replace(/\.webp$/, ''); // "/static/images/<dir>/<code>"
  for (let n = 2; n <= MAX_PHOTOS_PER_ITEM; n++) {
    const base = `${stem}-${n}`;
    const disk = `public${base}`;
    if (!existsSync(`${disk}.webp`)) break;
    if (!existsSync(`${disk}.avif`)) {
      // Half-converted photo: shipping it would show a broken slide to AVIF
      // browsers only, which is the hardest kind of bug to see.
      console.warn(`[menu] ${base}.webp has no .avif sibling — skipping this photo`);
      break;
    }
    photos.push({ avif: `${base}.avif`, webp: `${base}.webp` });
  }
  return photos;
}
