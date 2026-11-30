/* categories + suppliers + brands + motorcycle brands (Manage Filters) + products */
const express = require('express');
const { Category, Supplier, Brand, MotorcycleBrand, Product, InventoryTransaction, SaleItem, Warranty } = require('../models');
const { adminOnly } = require('../middleware/auth');
const { wrap, bad, notFound, conflict } = require('../utils/errors');
const { nextId, nextSeq } = require('../utils/counters');
const { audit, diff } = require('../utils/audit');
const { changeStock } = require('../services/inventory');
const { refreshNotifications, createActivityNotification } = require('../services/notifications');
const { UNIVERSAL_FIT } = require('../services/filters');
const { calculateWarrantyExpiry, today, isValidYmd } = require('../utils/dates');

const categories = express.Router();
const suppliers = express.Router();
const brands = express.Router();
const motoBrands = express.Router();
const products = express.Router();

const UNSAFE_NAME_RE = /[<>"`]/;
const CATEGORY_PREFIX_RE = /^[A-Z0-9]{2,6}$/;
const PRODUCT_IMAGE_RE = /^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+\/=]+$/;

/* ---------------- categories ---------------- */
const PROTECTED_CATEGORY_ID = 'other-parts';
categories.get('/', wrap(async (req, res) => res.json(await Category.find({}).sort({ name: 1 }).lean())));
categories.post('/', adminOnly, wrap(async (req, res) => {
  const b = req.body || {};
  if (b.name !== undefined && b.name !== null && typeof b.name !== 'string') throw bad('Category name must be a string.');
  const name = String(b.name || '').trim();
  if (!name) throw bad('Category name is required.');
  if (UNSAFE_NAME_RE.test(name)) throw bad('Category name contains invalid characters (<, >, ", or `).');
  const id = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
  if (!id) throw bad('Category name must contain letters or numbers.');
  if (id === PROTECTED_CATEGORY_ID || id === 'others' || await Category.findOne({ $or: [{ id }, { name: new RegExp('^' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'i') }] })) {
    throw conflict('That category already exists.');
  }
  const taken = (await Category.find({}).select('prefix')).map(c => c.prefix);
  let prefix;
  if (b.prefix !== undefined && b.prefix !== null && String(b.prefix).trim() !== '') {
    if (typeof b.prefix !== 'string') throw bad('Category prefix must be a string.');
    prefix = b.prefix.trim().toUpperCase();
    if (!CATEGORY_PREFIX_RE.test(prefix)) throw bad('Category prefix must be 2 to 6 uppercase letters or digits.');
    if (taken.includes(prefix)) throw conflict('Category prefix "' + prefix + '" is already in use.');
  } else {
    prefix = name.replace(/[^A-Za-z]/g, '').slice(0, 3).toUpperCase().padEnd(3, 'X');
    for (let i = 0; taken.includes(prefix) && i < 26; i++) prefix = prefix.slice(0, 2) + String.fromCharCode(65 + i);
    if (taken.includes(prefix)) throw conflict('Could not derive a unique prefix.');
  }
  const cat = await Category.create({ id, name, prefix });
  await audit(req, 'category.create', 'category', id, { name, prefix });
  res.status(201).json(cat);
}));
categories.put('/:id', adminOnly, wrap(async (req, res) => {
  const catId = String(req.params.id || '');
  const cat = await Category.findOne({ id: catId });
  if (!cat) throw notFound('Category not found.');
  if (cat.id === PROTECTED_CATEGORY_ID) {
    throw bad('The "Others" category is a protected default and cannot be renamed or deactivated.');
  }
  const b = req.body || {};
  const set = {};
  if (b.name !== undefined) {
    if (typeof b.name !== 'string') throw bad('Category name must be a string.');
    const name = b.name.trim();
    if (!name) throw bad('Category name is required.');
    if (UNSAFE_NAME_RE.test(name)) throw bad('Category name contains invalid characters (<, >, ", or `).');
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
    if (!slug) throw bad('Category name must contain letters or numbers.');
    if (slug === PROTECTED_CATEGORY_ID || slug === 'others') {
      throw conflict('That category already exists.');
    }
    const dupName = await Category.findOne({ id: { $ne: cat.id }, name: sameName(name) }).lean();
    if (dupName) throw conflict('That category already exists.');
    set.name = name;
  }
  if (b.status !== undefined) {
    if (!['Active', 'Inactive'].includes(b.status)) throw bad('Status must be Active or Inactive.');
    set.status = b.status;
  }
  if (b.prefix !== undefined) {
    if (typeof b.prefix !== 'string') throw bad('Category prefix must be a string.');
    const prefix = b.prefix.trim().toUpperCase();
    if (!prefix || !CATEGORY_PREFIX_RE.test(prefix)) {
      throw bad('Category prefix must be 2 to 6 uppercase letters or digits.');
    }
    const dupPrefix = await Category.findOne({ id: { $ne: cat.id }, prefix }).lean();
    if (dupPrefix) throw conflict('Category prefix "' + prefix + '" is already in use.');
    set.prefix = prefix;
  }
  const catBefore = cat.toObject ? cat.toObject() : cat;
  const updated = await Category.findOneAndUpdate({ id: cat.id }, { $set: set }, { new: true, runValidators: true });
  await audit(req, 'category.update', 'category', updated.id, { name: updated.name, changes: diff(catBefore, updated, Object.keys(set)) });
  res.json(updated);
}));
categories.delete('/:id', adminOnly, wrap(async (req, res) => {
  const catId = String(req.params.id || '');
  const cat = await Category.findOne({ id: catId });
  if (!cat) throw notFound('Category not found.');
  if (cat.id === PROTECTED_CATEGORY_ID) {
    throw bad('The "Others" category is a protected default and cannot be deleted.');
  }
  const used = await Product.countDocuments({ category: cat.id });
  if (used) throw conflict('"' + cat.name + '" still has ' + used + ' product(s) (archived ones count). Move them first.');
  await Promise.all([
    cat.deleteOne(),
    audit(req, 'category.delete', 'category', cat.id, { name: cat.name })
  ]);
  res.json({ ok: true });
}));

/* ---------------- suppliers ---------------- */
const SUPPLIER_FIELDS = ['name', 'contactPerson', 'contactNumber', 'email', 'address', 'status', 'lastDelivery'];
function cleanSupplierFields(body, requireName) {
  const b = body || {};
  const out = {};
  SUPPLIER_FIELDS.forEach(k => {
    if (b[k] !== undefined) {
      if (b[k] === null) {
        out[k] = '';
      } else if (typeof b[k] !== 'string') {
        throw bad('Supplier ' + k + ' must be a string.');
      } else {
        out[k] = b[k].trim();
      }
    }
  });
  if (requireName && !out.name) throw bad('Supplier name is required.');
  if (out.name !== undefined && !out.name) throw bad('Supplier name is required.');
  if (out.status !== undefined && out.status !== '' && !['Active', 'Inactive'].includes(out.status)) {
    throw bad('Status must be Active or Inactive.');
  }
  return out;
}

suppliers.get('/', wrap(async (req, res) => res.json(await Supplier.find({}).sort({ id: 1 }).lean())));
suppliers.post('/', adminOnly, wrap(async (req, res) => {
  const data = cleanSupplierFields(req.body, true);
  if (!data.status) data.status = 'Active';
  const s = await Supplier.create(Object.assign(data, { id: await nextId('SUP', 3) }));
  await audit(req, 'supplier.create', 'supplier', s.id, { name: s.name });
  res.status(201).json(s);
}));
suppliers.put('/:id', adminOnly, wrap(async (req, res) => {
  const supId = String(req.params.id || '');
  const set = cleanSupplierFields(req.body, false);
  if (set.status === '') delete set.status;
  const sBefore = await Supplier.findOne({ id: supId });
  if (!sBefore) throw notFound('Supplier not found.');
  const s = await Supplier.findOneAndUpdate({ id: supId }, { $set: set }, { new: true, runValidators: true });
  await audit(req, 'supplier.update', 'supplier', s.id, { name: s.name, changes: diff(sBefore, s, Object.keys(set)) });
  res.json(s);
}));
suppliers.delete('/:id', adminOnly, wrap(async (req, res) => {
  const supId = String(req.params.id || '');
  const s = await Supplier.findOne({ id: supId });
  if (!s) throw notFound('Supplier not found.');
  const used = await Product.countDocuments({ supplier: s.id });
  if (used) throw conflict('"' + s.name + '" is still linked to ' + used + ' product(s) (archived ones count). Change their supplier first.');
  await Promise.all([
    s.deleteOne(),
    audit(req, 'supplier.delete', 'supplier', s.id, { name: s.name })
  ]);
  res.json({ ok: true });
}));

/* ---------------- brands (Manage Filters → Manage Brands) ----------------
   Products keep the brand NAME in products.brand, so a rename is applied to every product that uses it, and a brand
   can only be deleted once no product (archived ones included) uses it. */
const escRe = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const sameName = name => new RegExp('^' + escRe(name) + '$', 'i');
function cleanName(v, label, max) {
  if (v !== undefined && v !== null && typeof v !== 'string') throw bad(label + ' must be a string.');
  const name = String(v || '').trim().replace(/\s+/g, ' ');
  if (!name) throw bad(label + ' is required.');
  if (UNSAFE_NAME_RE.test(name)) throw bad(label + ' contains invalid characters (<, >, ", or `).');
  if (name.length > max) throw bad(label + ' must be ' + max + ' characters or fewer.');
  return name;
}

brands.get('/', wrap(async (req, res) => res.json(await Brand.find({}).sort({ name: 1 }).lean())));
brands.post('/', adminOnly, wrap(async (req, res) => {
  const name = cleanName(req.body && req.body.name, 'Brand name', 30);
  if (await Brand.findOne({ name: sameName(name) })) throw conflict('The brand "' + name + '" already exists.');
  const b = await Brand.create({ id: await nextId('BRD', 3), name });
  await audit(req, 'brand.create', 'brand', b.id, { name });
  res.status(201).json(b);
}));
brands.put('/:id', adminOnly, wrap(async (req, res) => {
  const brandId = String(req.params.id || '');
  const b = await Brand.findOne({ id: brandId });
  if (!b) throw notFound('Brand not found.');
  const name = cleanName(req.body && req.body.name, 'Brand name', 30);
  const dup = await Brand.findOne({ name: sameName(name), id: { $ne: b.id } });
  if (dup) throw conflict('The brand "' + name + '" already exists.');
  const oldName = b.name;
  b.name = name;
  const [, r] = await Promise.all([
    b.save(),
    oldName === name ? Promise.resolve({ modifiedCount: 0 }) : Product.updateMany({ brand: oldName }, { $set: { brand: name, lastUpdated: new Date().toISOString() } })
  ]);
  await audit(req, 'brand.update', 'brand', b.id, { name, changes: { name: { from: oldName, to: name } }, productsUpdated: r.modifiedCount || 0 });
  res.json(b);
}));
brands.delete('/:id', adminOnly, wrap(async (req, res) => {
  const brandId = String(req.params.id || '');
  const b = await Brand.findOne({ id: brandId });
  if (!b) throw notFound('Brand not found.');
  const used = await Product.countDocuments({ brand: b.name });
  if (used) throw conflict('"' + b.name + '" is still used by ' + used + ' product(s) (archived ones count). Change their brand first.');
  await Promise.all([
    b.deleteOne(),
    audit(req, 'brand.delete', 'brand', b.id, { name: b.name })
  ]);
  res.json({ ok: true });
}));

/* ---------------- motorcycle brands + models (Manage Filters → Manage Motorcycle Compatibility) ----------------
   A product's compatibility entry is "<make> <model>". A make or model still used by a product cannot be removed. */
const compatUsers = entries => Product.countDocuments({ compatibility: { $in: entries } });

motoBrands.get('/', wrap(async (req, res) => res.json(await MotorcycleBrand.find({}).sort({ name: 1 }).lean())));
motoBrands.post('/', adminOnly, wrap(async (req, res) => {
  const name = cleanName(req.body && req.body.name, 'Motorcycle brand', 30);
  if (await MotorcycleBrand.findOne({ name: sameName(name) })) throw conflict('The motorcycle brand "' + name + '" already exists.');
  const models = [];
  (Array.isArray(req.body && req.body.models) ? req.body.models : []).forEach(m => {
    const model = cleanName(m, 'Model name', 30);
    if (!models.some(x => x.toLowerCase() === model.toLowerCase())) models.push(model);
  });
  if (!models.length) throw bad('At least one initial model is required when adding a motorcycle brand.');
  const mb = await MotorcycleBrand.create({ id: await nextId('MOTO', 3), name, models });
  await audit(req, 'moto.create', 'motorcycle_brand', mb.id, { name, models });
  res.status(201).json(mb);
}));
motoBrands.delete('/:id', adminOnly, wrap(async (req, res) => {
  const motoId = String(req.params.id || '');
  const mb = await MotorcycleBrand.findOne({ id: motoId });
  if (!mb) throw notFound('Motorcycle brand not found.');
  const used = mb.models.length ? await compatUsers(mb.models.map(m => mb.name + ' ' + m)) : 0;
  if (used) throw conflict('"' + mb.name + '" models are still used by ' + used + ' product(s) (archived ones count). Remove them from those products first.');
  await Promise.all([
    mb.deleteOne(),
    audit(req, 'moto.delete', 'motorcycle_brand', mb.id, { name: mb.name, models: mb.models })
  ]);
  res.json({ ok: true });
}));
motoBrands.post('/:id/models', adminOnly, wrap(async (req, res) => {
  const motoId = String(req.params.id || '');
  const mb = await MotorcycleBrand.findOne({ id: motoId });
  if (!mb) throw notFound('Motorcycle brand not found.');
  const model = cleanName(req.body && req.body.model, 'Model name', 30);
  if (mb.models.some(m => m.toLowerCase() === model.toLowerCase())) throw conflict(mb.name + ' ' + model + ' is already on the list.');
  const updated = await MotorcycleBrand.findOneAndUpdate({ id: mb.id }, { $push: { models: model } }, { new: true });
  await audit(req, 'moto.model_add', 'motorcycle_brand', mb.id, { name: mb.name, model });
  res.status(201).json(updated);
}));
motoBrands.delete('/:id/models/:model', adminOnly, wrap(async (req, res) => {
  const motoId = String(req.params.id || '');
  const mb = await MotorcycleBrand.findOne({ id: motoId });
  if (!mb) throw notFound('Motorcycle brand not found.');
  const model = String(req.params.model || '');
  if (!mb.models.includes(model)) throw notFound('Model not found.');
  const used = await compatUsers([mb.name + ' ' + model]);
  if (used) throw conflict(mb.name + ' ' + model + ' is still used by ' + used + ' product(s) (archived ones count). Remove it from those products first.');
  const updated = await MotorcycleBrand.findOneAndUpdate({ id: mb.id }, { $pull: { models: model } }, { new: true });
  await audit(req, 'moto.model_remove', 'motorcycle_brand', mb.id, { name: mb.name, model });
  res.json(updated);
}));

/* ---------------- products ---------------- */
const PRODUCT_FIELDS = ['name', 'brand', 'category', 'compatibility', 'compatYears', 'supplier', 'supplierRef', 'sku', 'description',
  'costPrice', 'sellingPrice', 'reorderLevel', 'warrantyDuration', 'warrantyUnit', 'warrantyType', 'warrantyDays', 'rubber', 'shelfLifeDuration', 'shelfLifeUnit', 'expirationDate', 'image', 'thumbnail', 'storageLocation'];
const STRING_PRODUCT_FIELDS = ['name', 'brand', 'category', 'compatYears', 'supplier', 'supplierRef', 'sku', 'description', 'storageLocation'];

function cleanProduct(body, isUpdate = false) {
  const src = body || {};
  const out = {};
  PRODUCT_FIELDS.forEach(k => { if (src[k] !== undefined) out[k] = src[k]; });
  STRING_PRODUCT_FIELDS.forEach(k => {
    if (out[k] !== undefined) {
      if (out[k] === null) out[k] = '';
      else if (typeof out[k] !== 'string') throw bad(k + ' must be a string.');
      else out[k] = out[k].trim();
    }
  });
  if (isUpdate) {
    delete out.expirationDate;
  } else if (out.expirationDate !== undefined) {
    if (!out.expirationDate) out.expirationDate = null;
    else if (typeof out.expirationDate !== 'string' || !isValidYmd(out.expirationDate)) {
      throw bad('Expiration date must be a valid calendar date (YYYY-MM-DD).');
    }
  }
  if (out.shelfLifeDuration !== undefined) {
    const sDur = Number(out.shelfLifeDuration);
    if (out.shelfLifeDuration === null || out.shelfLifeDuration === '' || typeof out.shelfLifeDuration === 'boolean' || !Number.isFinite(sDur) || sDur <= 0) {
      out.shelfLifeDuration = null;
      out.shelfLifeUnit = null;
    } else {
      out.shelfLifeDuration = Math.floor(sDur);
      const u = String(out.shelfLifeUnit || 'days').toLowerCase();
      out.shelfLifeUnit = ['days', 'months', 'years'].includes(u) ? u : 'days';
    }
  }
  if (!isUpdate && out.shelfLifeDuration && !out.expirationDate) {
    out.expirationDate = calculateWarrantyExpiry(today(), out.shelfLifeDuration, out.shelfLifeUnit || 'days');
  }
  ['costPrice', 'sellingPrice', 'reorderLevel'].forEach(k => {
    if (out[k] !== undefined) {
      if (out[k] === null || out[k] === '' || typeof out[k] === 'boolean') {
        throw bad(k + ' must be a non-negative number.');
      }
      const num = Number(out[k]);
      if (!Number.isFinite(num) || num < 0) throw bad(k + ' must be a non-negative number.');
      out[k] = num;
    }
  });
  if (out.warrantyDuration !== undefined) {
    const dur = Number(out.warrantyDuration);
    if (out.warrantyDuration === null || out.warrantyDuration === '' || typeof out.warrantyDuration === 'boolean' || !Number.isFinite(dur) || dur <= 0) {
      out.warrantyDuration = null;
      out.warrantyUnit = null;
      out.warrantyType = null;
      out.warrantyDays = null;
      out.rubber = false;
    } else {
      out.warrantyDuration = Math.floor(dur);
      out.warrantyUnit = ['days', 'months', 'years'].includes(out.warrantyUnit) ? out.warrantyUnit : 'months';
      out.warrantyType = out.warrantyType ? String(out.warrantyType).trim() : null;
      out.warrantyDays = out.warrantyDuration * ({ days: 1, months: 30, years: 365 }[out.warrantyUnit] || 1);
      out.rubber = false;
    }
  }
  if (out.image !== undefined) {
    if (out.image === null || out.image === '') {
      out.image = '';
    } else {
      if (typeof out.image !== 'string' || !PRODUCT_IMAGE_RE.test(out.image)) {
        throw bad('Product image must be a valid PNG, JPEG, WebP, or GIF data URL.');
      }
      if (out.image.length > 600000) throw bad('Product image is too large — resize it first.');
    }
  }
  if (out.thumbnail !== undefined) {
    if (out.thumbnail === null || out.thumbnail === '') {
      out.thumbnail = '';
    } else {
      if (typeof out.thumbnail !== 'string' || !PRODUCT_IMAGE_RE.test(out.thumbnail)) {
        throw bad('Product thumbnail must be a valid PNG, JPEG, WebP, or GIF data URL.');
      }
      if (out.thumbnail.length > 250000) throw bad('Product thumbnail is too large.');
    }
  }
  return out;
}

/* Brand and motorcycle compatibility must come from the Manage Filters lists. Values a product ALREADY has are
   accepted unchanged on edit, so saving an older product never fails because of something it was created with. */
async function checkFilterValues(data, before) {
  let brandPromise = Promise.resolve(null);
  if (data.brand !== undefined) {
    data.brand = String(data.brand || '').trim();
    if (data.brand && !(before && before.brand === data.brand)) {
      brandPromise = Brand.findOne({ name: sameName(data.brand) }).lean();
    }
  }
  let motoPromise = Promise.resolve(null);
  let fresh = [];
  if (data.compatibility !== undefined) {
    if (!Array.isArray(data.compatibility)) throw bad('Compatibility must be a list.');
    const cleaned = [];
    for (const item of data.compatibility) {
      if (typeof item !== 'string') throw bad('Each compatibility entry must be a string.');
      const trimmed = item.trim();
      if (trimmed) cleaned.push(trimmed);
    }
    data.compatibility = cleaned;
    const had = new Set((before ? before.compatibility || [] : []).filter(x => typeof x === 'string').map(x => x.toLowerCase()));
    fresh = data.compatibility.filter(c => c !== UNIVERSAL_FIT && !had.has(c.toLowerCase()));
    if (fresh.length) {
      motoPromise = MotorcycleBrand.find({}).lean();
    }
  }

  const [match, motoList] = await Promise.all([brandPromise, motoPromise]);
  if (data.brand && !(before && before.brand === data.brand)) {
    if (!match) {
      throw bad('Unknown brand "' + data.brand + '". Add it under Manage Filters → Manage Brands first.');
    }
    data.brand = match.name;
  }
  if (fresh.length) {
    const allowed = new Map();
    motoList.forEach(mb => mb.models.forEach(m => {
      const full = mb.name + ' ' + m;
      allowed.set(full.toLowerCase(), full);
    }));
    const unknown = fresh.filter(c => !allowed.has(c.toLowerCase()));
    if (unknown.length) throw bad('Unknown motorcycle model(s): ' + unknown.join(', ') + '. Add them under Manage Filters → Manage Motorcycle Compatibility first.');
    data.compatibility = data.compatibility.map(c => allowed.get(c.toLowerCase()) || c);
  }
}

async function idHasHistory(id) {
  const re = sameName(id);
  const [hasSale, hasWarranty] = await Promise.all([
    SaleItem.exists({ productId: re }),
    Warranty.exists({ productId: re })
  ]);
  return Boolean(hasSale || hasWarranty);
}

async function idIsOccupied(id) {
  const re = sameName(id);
  const [prod, hasSale, hasWarranty, hasTxn] = await Promise.all([
    Product.exists({ id: re }),
    SaleItem.exists({ productId: re }),
    Warranty.exists({ productId: re }),
    InventoryTransaction.exists({ productId: re })
  ]);
  return Boolean(prod || hasSale || hasWarranty || hasTxn);
}

const PRODUCT_ID_RE = /^[A-Za-z0-9\-_]+$/;

products.get('/', wrap(async (req, res) => res.json(await Product.find({}).sort({ id: 1 }).lean())));
products.get('/lookup/:code', wrap(async (req, res) => {
  const code = String(req.params.code || '').trim();
  const re = sameName(code);
  const p = await Product.findOne({ archived: { $ne: true }, $or: [{ id: re }, { sku: re }] }).lean();
  if (!p) throw notFound('No product matches "' + code + '".');
  res.json(p);
}));

products.post('/', wrap(async (req, res) => {
  const data = cleanProduct(req.body);
  if (!data.name || !data.category) throw bad('Name and category are required.');
  if (data.sellingPrice === undefined) throw bad('Selling price is required.');
  const stock = Math.max(0, parseInt(req.body.stock, 10) || 0);
  if (req.body.id !== undefined && req.body.id !== null && typeof req.body.id !== 'string') {
    throw bad('Product ID must be a string.');
  }
  const customId = req.body.id !== undefined && req.body.id !== null ? String(req.body.id).trim().toUpperCase() : '';
  if (customId && (customId.length > 40 || !PRODUCT_ID_RE.test(customId))) {
    throw bad('Product ID may only contain letters, numbers, dashes (-), and underscores (_) (max 40 characters).');
  }

  const [cat, sup, , existing, hasHistory] = await Promise.all([
    Category.findOne({ id: String(data.category) }).lean(),
    data.supplier ? Supplier.findOne({ id: String(data.supplier) }).lean() : Promise.resolve(true),
    checkFilterValues(data, null),
    customId ? Product.findOne({ id: sameName(customId) }).select('id').lean() : Promise.resolve(null),
    customId ? idHasHistory(customId) : Promise.resolve(false)
  ]);
  if (!cat) throw bad('Unknown category.');
  if (data.supplier && !sup) throw bad('Unknown supplier.');

  let id;
  if (customId) {
    if (existing) {
      throw conflict("Product ID '" + customId + "' is already in use. Please use a unique ID or update existing stock.");
    }
    if (hasHistory) {
      throw conflict("Product ID '" + customId + "' was used by a deleted product with sales history. Please choose a different ID.");
    }
    id = customId;
    await InventoryTransaction.deleteMany({ productId: sameName(id) });
  } else {
    do {
      id = cat.prefix + '-' + String(await nextSeq('PRD-' + cat.prefix)).padStart(3, '0');
    } while (await idIsOccupied(id));
  }
  if (!data.sku) data.sku = 'TM-' + id;
  const now = new Date().toISOString();
  const [product, trxId] = await Promise.all([
    Product.create(Object.assign({}, data, { id, stock, archived: false, lastUpdated: now })),
    stock > 0 ? nextId('TRX', 4) : Promise.resolve(null)
  ]);

  const userName = (req.user && (req.user.name || req.user.username)) || 'A user';
  const postOps = [
    audit(req, 'product.create', 'product', id, { name: product.name, category: product.category, initialStock: stock, sellingPrice: product.sellingPrice, costPrice: product.costPrice }),
    createActivityNotification({
      type: 'product-add',
      productId: id,
      title: 'New Product Added',
      message: `${userName} added product "${product.name}" (${id}).`,
      link: 'inventory.html',
      targetRole: null
    })
  ];
  if (stock > 0) {
    postOps.push(InventoryTransaction.create({
      id: trxId,
      productId: id,
      productName: product.name,
      type: 'Stock In',
      quantity: stock,
      previousStock: 0,
      newStock: stock,
      date: now,
      created_at: now,
      user: req.user.name || '',
      supplierId: product.supplier || null,
      reference: 'Initial stock',
      reason: null,
      notes: 'Initial stock on product creation',
      expirationDate: product.expirationDate || null
    }));
  }
  await Promise.all(postOps);
  refreshNotifications().catch(() => {});
  res.status(201).json(product);
}));

products.put('/:id', adminOnly, wrap(async (req, res) => {
  const prodId = String(req.params.id || '');
  const before = await Product.findOne({ id: prodId });
  if (!before) throw notFound('Product not found.');
  const data = cleanProduct(req.body, true);            // stock & batch expiry are NOT editable here — use stock-in/out or an adjustment
  if (data.name !== undefined && !data.name) throw bad('Product name is required.');
  if (data.category !== undefined && !data.category) throw bad('Category is required.');
  const [cat, sup] = await Promise.all([
    data.category !== undefined ? Category.findOne({ id: String(data.category) }).lean() : Promise.resolve(true),
    data.supplier ? Supplier.findOne({ id: String(data.supplier) }).lean() : Promise.resolve(true),
    checkFilterValues(data, before)
  ]);
  if (data.category !== undefined && !cat) throw bad('Unknown category.');
  if (data.supplier && !sup) throw bad('Unknown supplier.');
  data.lastUpdated = new Date().toISOString();
  const updated = await Product.findOneAndUpdate({ id: prodId }, { $set: data }, { new: true, runValidators: true });
  const changes = {};
  Object.keys(data).forEach(k => {
    if (k === 'lastUpdated' || k === 'image' || k === 'thumbnail') return;
    if (JSON.stringify(before[k]) !== JSON.stringify(updated[k])) changes[k] = { from: before[k], to: updated[k] };
  });
  await audit(req, 'product.update', 'product', updated.id, { name: updated.name, changes });
  refreshNotifications().catch(() => {});
  res.json(updated);
}));

products.post('/:id/archive', adminOnly, wrap(async (req, res) => {
  const prodId = String(req.params.id || '');
  const archived = (req.body && req.body.archived) !== false;
  const p = await Product.findOneAndUpdate({ id: prodId }, { $set: { archived, lastUpdated: new Date().toISOString() } }, { new: true });
  if (!p) throw notFound('Product not found.');
  await audit(req, archived ? 'product.archive' : 'product.unarchive', 'product', p.id, { name: p.name });
  const notification = await createActivityNotification({
    key: 'event:product-' + (archived ? 'archive' : 'unarchive') + ':' + p.id + ':' + Date.now(),
    type: archived ? 'product-archive' : 'product-unarchive',
    productId: p.id,
    title: archived ? 'Product Archived' : 'Product Unarchived',
    message: p.name + ' (' + p.id + ') was ' + (archived ? 'archived' : 'unarchived') + ' by ' + (req.user.name || 'Admin') + '.',
    link: 'inventory.html'
  }).catch(() => null);
  await refreshNotifications().catch(() => {});
  res.json(Object.assign({}, p.toJSON ? p.toJSON() : p, { _notification: notification }));
}));

products.delete('/:id', adminOnly, wrap(async (req, res) => {
  const prodId = String(req.params.id || '');
  const p = await Product.findOne({ id: prodId });
  if (!p) throw notFound('Product not found.');
  const hasHistory = await idHasHistory(p.id);
  const ops = [
    p.deleteOne(),
    audit(req, 'product.delete', 'product', p.id, { name: p.name, category: p.category })
  ];
  if (!hasHistory) {
    ops.push(InventoryTransaction.deleteMany({ productId: sameName(p.id) }));
  }
  await Promise.all(ops);
  const notification = await createActivityNotification({
    key: 'event:product-delete:' + p.id + ':' + Date.now(),
    type: 'product-delete',
    productId: p.id,
    title: 'Product Deleted',
    message: p.name + ' (' + p.id + ') was permanently deleted by ' + (req.user.name || 'Admin') + '.',
    link: 'inventory.html'
  }).catch(() => null);
  await refreshNotifications().catch(() => {});
  res.json({ ok: true, notification });
}));

module.exports = { categories, suppliers, brands, motoBrands, products };
