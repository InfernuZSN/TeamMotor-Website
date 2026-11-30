const { Product, Customer, Sale, SaleItem, Warranty, InventoryTransaction } = require('../models');
const { nextId } = require('../utils/counters');
const { bad, notFound, conflict, forbidden } = require('../utils/errors');
const { computeTotals, round2 } = require('../utils/money');
const { calculateWarrantyExpiry, today, manilaDate } = require('../utils/dates');
const { withOptionalTransaction } = require('../db');
const { getSettings, shopSnapshot } = require('./settings');
const { changeStock, computeActiveBatches, resolveEarliestBatchExpiry } = require('./inventory');
const { withItems } = require('./serialize');
const { refreshNotifications } = require('./notifications');
const { hasConfiguredWarranty } = require('../utils/warranty');

const PAYMENT_METHODS = ['Cash', 'GCash'];   // NEW sales only (public/js/mock-data.js + local-api.js match). The Sale model enum still lists the legacy methods so old sales stay valid.

function asString(val, label) {
  if (val === undefined || val === null || val === '') return '';
  if (typeof val !== 'string' && typeof val !== 'number') throw bad('Invalid ' + label + '.');
  return String(val).trim();
}

/* ---------------------------------------------------------------------------------------------
   createSale — the ONLY way a sale is recorded. Prices, totals, VAT and stock all come from the
   database; whatever the browser sends for price/total is ignored.

   Order of operations (no replica set needed, so it runs on a plain local MongoDB too):
     1. validate input and load products
     2. atomically decrement stock line by line (conditional $inc — cannot go negative)
     3. write sale, sale_items, warranties
     4. if ANY step after (2) fails, every decrement is reversed and partial documents are removed
   --------------------------------------------------------------------------------------------- */
async function createSale(input, user) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw bad('Invalid sale request.');
  if (!Array.isArray(input.items) || !input.items.length) throw bad('Add at least one item before checkout.');
  const method = input.paymentMethod;
  if (!PAYMENT_METHODS.includes(method)) throw bad('Unsupported payment method.');

  const clientRequestId = asString(input.clientRequestId, 'clientRequestId') || null;
  const customerId = asString(input.customerId, 'customerId') || null;

  // merge duplicate lines, validate quantities
  const wanted = new Map();
  for (const line of input.items) {
    if (!line || typeof line !== 'object' || Array.isArray(line)) throw bad('Each item must be a valid product line.');
    const productId = asString(line.productId, 'productId');
    const qty = Number(line.qty);
    if (!productId || !Number.isInteger(qty) || qty < 1 || qty > 10000) throw bad('Each item needs a valid product and a whole-number quantity of at least 1.');
    wanted.set(productId, (wanted.get(productId) || 0) + qty);
  }

  // idempotency + product/customer/settings lookups in parallel
  const [dup, products, customer, settings] = await Promise.all([
    clientRequestId ? Sale.findOne({ clientRequestId }) : Promise.resolve(null),
    Product.find({ id: { $in: [...wanted.keys()] } }),
    customerId ? Customer.findOne({ id: customerId }) : Promise.resolve(null),
    getSettings()
  ]);
  if (dup) return { sale: await withItems(dup), duplicate: true, stockChanges: [], warrantiesCreated: 0 };

  const byId = new Map(products.map(p => [p.id, p]));
  const t = today();
  for (const [pid, qty] of wanted) {
    const p = byId.get(pid);
    if (!p || p.archived) throw bad('Product ' + pid + ' is not available for sale.');
    if (p.expirationDate && String(p.expirationDate).slice(0, 10) < t) {
      const txns = await InventoryTransaction.find({ productId: p.id }).sort({ date: 1, id: 1 }).lean();
      const effectiveExp = resolveEarliestBatchExpiry(p, txns);
      if ((effectiveExp || null) !== (p.expirationDate || null)) {
        await Product.updateOne({ id: p.id }, { $set: { expirationDate: effectiveExp } });
        p.expirationDate = effectiveExp;
      }
      if (effectiveExp && String(effectiveExp).slice(0, 10) < t) {
        throw bad(p.name + ' expired on ' + String(effectiveExp).slice(0, 10) + ' and cannot be sold.');
      }
    }
    if (qty > p.stock) {
      if (clientRequestId) {
        const existingDup = await Sale.findOne({ clientRequestId });
        if (existingDup) return { sale: await withItems(existingDup), duplicate: true, stockChanges: [], warrantiesCreated: 0 };
      }
      throw bad('Not enough stock for ' + p.name + ' (' + p.stock + ' available, ' + qty + ' requested).');
    }
  }

  if (customerId) {
    if (!customer) throw bad('Selected customer does not exist.');
    if (customer.status !== 'Active') throw bad('Customer ' + customer.name + ' is inactive. Reactivate the customer first.');
  }

  const lines = [...wanted].map(([pid, qty]) => {
    const p = byId.get(pid);
    return { productId: pid, name: p.name, qty, price: p.sellingPrice, costPrice: p.costPrice || 0, subtotal: round2(qty * p.sellingPrice) };
  });
  const subtotal = round2(lines.reduce((s, l) => s + l.subtotal, 0));
  let discount = 0;
  if (input.discount !== undefined && input.discount !== null && input.discount !== '') {
    const rawDiscount = Number(input.discount);
    if (!Number.isFinite(rawDiscount)) throw bad('Discount must be a valid finite number.');
    discount = round2(rawDiscount);
  }
  if (discount < 0) throw bad('Discount cannot be negative.');
  if (discount > subtotal) throw bad('Discount cannot be more than the subtotal.');
  // Discount discipline: only an Admin may discount a sale (enforced here, not just in the browser)
  if (discount > 0 && (!user || user.role !== 'Admin')) throw forbidden('Only an Admin can apply a discount. Ask an Admin to ring up this sale.');
  const discountMode = discount > 0 && ['percent', 'amount'].includes(input.discountMode) ? input.discountMode : (discount > 0 ? 'amount' : null);
  let discountValue = 0;
  if (input.discountValue !== undefined && input.discountValue !== null && input.discountValue !== '') {
    const rawDiscountValue = Number(input.discountValue);
    if (!Number.isFinite(rawDiscountValue) || rawDiscountValue < 0) throw bad('Discount value must be a valid non-negative number.');
    if (discount > 0) discountValue = rawDiscountValue > 0 ? round2(rawDiscountValue) : discount;
  } else if (discount > 0) {
    discountValue = discount;
  }
  const totals = computeTotals(subtotal, discount, settings);

  let amountReceived = totals.total, changeAmount = 0;
  if (method === 'Cash') {
    const rawAmt = (input.amountReceived === undefined || input.amountReceived === null || input.amountReceived === '')
      ? 0
      : Number(input.amountReceived);
    if (!Number.isFinite(rawAmt)) throw bad('Cash received must be a valid finite number.');
    amountReceived = round2(rawAmt);
    if (amountReceived < totals.total) throw bad('Cash received (' + amountReceived.toFixed(2) + ') is less than the total due (' + totals.total.toFixed(2) + ').');
    changeAmount = round2(amountReceived - totals.total);
  } else if (input.amountReceived !== undefined && input.amountReceived !== null && input.amountReceived !== '') {
    if (!Number.isFinite(Number(input.amountReceived))) throw bad('Amount received must be a valid finite number.');
  }

  const rawRef = input.reference ? String(input.reference).trim().slice(0, 80) : null;
  if (method === 'GCash') {
    if (!rawRef || rawRef.length < 4) {
      throw bad('GCash reference number (at least 4 characters) is required for manual GCash payment recording.');
    }
  }
  const paymentStatus = method === 'GCash' ? 'Paid (Cashier Confirmed)' : 'Paid';
  const paymentVerification = method === 'GCash' ? 'Manual Cashier Confirmed' : 'Cash Tendered';

  const now = new Date();
  const nowISO = now.toISOString();
  const saleId = await nextId('SALE', 4);

  let txResult;
  try {
    txResult = await withOptionalTransaction(async (session) => {
      const applied = [];            // stock decrements already done (for standalone fallback rollback)
      const createdDocs = { sale: false, items: false, warranties: [] };

      try {
        const stockChanges = [];
        for (const l of lines) {
          const r = await changeStock({
            productId: l.productId, delta: -l.qty, type: 'Sale', user: user.name,
            reference: saleId, reason: 'Sold', notes: 'Sold via POS (' + saleId + ')', date: nowISO,
            session
          });
          applied.push({ productId: l.productId, qty: l.qty, txnId: r.txn.id });
          stockChanges.push({ productId: l.productId, name: r.product.name, previousStock: r.txn.previousStock, newStock: r.txn.newStock });
        }

        const saleDoc = {
          id: saleId, date: nowISO,
          subtotal: totals.subtotal, discount: totals.discount, discountMode, discountValue,
          vatEnabled: totals.vatEnabled, vatMode: totals.vatMode, vatRate: totals.vatRate,
          vatableAmount: totals.vatableAmount, vatAmount: totals.vatAmount, total: totals.total,
          paymentMethod: method, amountReceived, changeAmount,
          reference: rawRef,
          status: 'Completed', paymentStatus, paymentVerification,
          staff: user.name, staffUsername: user.username,
          customerId: customer ? customer.id : null,
          shop: shopSnapshot(settings),
          clientRequestId: clientRequestId || undefined
        };
        const sale = session
          ? (await Sale.create([saleDoc], { session }))[0]
          : await Sale.create(saleDoc);
        createdDocs.sale = true;

        const itemDocs = lines.map(l => Object.assign({ saleId }, l));
        if (session) await SaleItem.insertMany(itemDocs, { session });
        else await SaleItem.insertMany(itemDocs);
        createdDocs.items = true;

        // automatic warranty records (only for products where a warranty was configured in Add/Edit Product)
        const warranties = [];
        const startDate = manilaDate(now);
        for (const l of lines) {
          const p = byId.get(l.productId);
          if (!hasConfiguredWarranty(p)) continue;
          const hasDuration = p.warrantyDuration && Number(p.warrantyDuration) > 0;
          const duration = hasDuration ? Number(p.warrantyDuration) : Number(p.warrantyDays);
          const unit = hasDuration ? (p.warrantyUnit || 'months') : 'days';
          const warDoc = {
            id: await nextId('WAR', 3, undefined, session), customerId: customer ? customer.id : null, saleId,
            productId: p.id, productName: p.name, purchaseDate: startDate, warrantyStart: startDate,
            warrantyExpiration: calculateWarrantyExpiry(startDate, duration, unit),
            duration: duration, unit: unit,
            coverage: p.warrantyType || 'Standard parts warranty', status: 'Active'
          };
          const w = session
            ? (await Warranty.create([warDoc], { session }))[0]
            : await Warranty.create(warDoc);
          createdDocs.warranties.push(w.id);
          warranties.push(warDoc);
        }

        return { sale, items: lines, stockChanges, warrantiesCreated: warranties.length, warranties };
      } catch (err) {
        if (!session) {
          // ---- compensating rollback for standalone MongoDB ----
          for (const a of applied) {
            try {
              await Product.updateOne({ id: a.productId }, { $inc: { stock: a.qty } });
              await InventoryTransaction.deleteOne({ id: a.txnId });
              const prodAfter = await Product.findOne({ id: a.productId }).lean();
              if (prodAfter) {
                const txnsAfter = await InventoryTransaction.find({ productId: a.productId }).sort({ date: 1, id: 1 }).lean();
                const nextExp = resolveEarliestBatchExpiry(prodAfter, txnsAfter);
                if ((nextExp || null) !== (prodAfter.expirationDate || null)) {
                  await Product.updateOne({ id: a.productId }, { $set: { expirationDate: nextExp } });
                }
              }
            } catch (e) { console.error('[rollback] failed to restore stock for', a.productId, e.message); }
          }
          try {
            if (createdDocs.warranties.length) await Warranty.deleteMany({ id: { $in: createdDocs.warranties } });
            if (createdDocs.items) await SaleItem.deleteMany({ saleId });
            if (createdDocs.sale) await Sale.deleteOne({ id: saleId });
          } catch (e) { console.error('[rollback] cleanup failed for', saleId, e.message); }
        }
        throw err;
      }
    });
  } catch (err) {
    if (clientRequestId) {
      const isDupKey = err && err.code === 11000 && ((err.keyPattern && err.keyPattern.clientRequestId) || /clientRequestId/.test(err.message || ''));
      const isInsufficient = err && err.status === 400 && /insufficient stock/i.test(err.message || '');
      if (isDupKey || isInsufficient) {
        const existing = await Sale.findOne({ clientRequestId });
        if (existing) {
          return { sale: await withItems(existing), duplicate: true, stockChanges: [], warrantiesCreated: 0 };
        }
      }
    }
    throw err;
  }

  refreshNotifications().catch(e => console.error('[notifications]', e.message));
  const saleOut = Object.assign({}, txResult.sale.toJSON ? txResult.sale.toJSON() : txResult.sale, { items: txResult.items, warranties: txResult.warranties || [] });
  return { sale: saleOut, stockChanges: txResult.stockChanges, warrantiesCreated: txResult.warrantiesCreated, duplicate: false, customerName: customer ? customer.name : null };
}

/* ---------------------------------------------------------------------------------------------
   voidSale — Voided / Cancelled / Refunded. Requires a reason. Restores stock and writes a reverse
   'Void Restock' inventory transaction per line. The status flip is an atomic claim
   (findOneAndUpdate on status:'Completed'), so two admins cannot void the same sale twice.
   --------------------------------------------------------------------------------------------- */
async function voidSale(saleId, type, reason, user) {
  saleId = asString(saleId, 'saleId');
  if (!saleId) throw bad('Sale ID is required.');
  if (!['Voided', 'Cancelled', 'Refunded'].includes(type)) throw bad('Type must be Voided, Cancelled or Refunded.');
  const why = String(reason || '').trim();
  if (why.length < 3) throw bad('A reason is required.');

  const nowISO = new Date().toISOString();
  const sale = await Sale.findOneAndUpdate(
    { id: saleId, status: 'Completed', 'voidInfo.at': { $exists: false } },
    { $set: { voidInfo: { type, reason: why.slice(0, 300), by: user.name, byUsername: user.username, at: nowISO } } },
    { new: true }
  );
  if (!sale) {
    const existing = await Sale.findOne({ id: saleId });
    if (!existing) throw notFound('Sale ' + saleId + ' not found.');
    if (existing.status !== 'Completed') throw conflict('Sale ' + saleId + ' is already ' + existing.status + '.');
    throw conflict('Sale ' + saleId + ' is currently being voided by another request. Please retry shortly.');
  }

  let finalized = false;
  try {
    const items = await SaleItem.find({ saleId });

    // Recoverable reversals: check existing 'Void Restock' transactions so retries NEVER restock lines twice
    const existingTxns = await InventoryTransaction.find({ reference: saleId, type: 'Void Restock' });
    const alreadyRestocked = new Set(existingTxns.map(t => t.productId));

    const restocked = [];
    const failed = [];
    const restockSkipped = [];   // lines whose product was retired from the catalog — nothing to put back on a shelf
    for (const it of items) {
      if (alreadyRestocked.has(it.productId)) {
        const p = await Product.findOne({ id: it.productId });
        restocked.push({ productId: it.productId, name: it.name, qty: it.qty, newStock: p ? p.stock : 0, alreadyDone: true });
        continue;
      }
      // Retired / removed product: skip the restock (warning goes into the audit entry) instead of blocking the void.
      const prodDoc = await Product.findOne({ id: it.productId }).lean();
      if (!prodDoc) {
        console.warn('[void] restock skipped for retired product', it.productId, 'on', saleId);
        restockSkipped.push({ productId: it.productId, name: it.name, qty: it.qty, reason: 'Restock skipped for retired product: ' + it.productId });
        continue;
      }
      let consumedExpiry = null;
      try {
        const prodTxns = await InventoryTransaction.find({ productId: it.productId }).sort({ date: 1, id: 1 }).lean();
        const saleTxnIdx = prodTxns.findIndex(t => t.reference === saleId && t.type === 'Sale');
        if (saleTxnIdx >= 0) {
          const saleTxn = prodTxns[saleTxnIdx];
          if (saleTxn.expirationDate) {
            consumedExpiry = String(saleTxn.expirationDate).slice(0, 10);
          } else {
            const beforeBatches = computeActiveBatches(prodDoc, prodTxns.slice(0, saleTxnIdx))
              .filter(b => b.remainingQty > 0 && b.expirationDate)
              .sort((a, b) => String(a.expirationDate).localeCompare(String(b.expirationDate)));
            if (beforeBatches.length > 0) consumedExpiry = beforeBatches[0].expirationDate;
          }
        }
      } catch (expErr) {
        console.warn('[void] could not determine batch expiry for', it.productId, expErr.message);
      }
      try {
        const r = await changeStock({
          productId: it.productId, delta: it.qty, type: 'Void Restock', user: user.name,
          reference: saleId, reason: type, notes: type + ' sale (' + saleId + '): ' + why.slice(0, 120), date: nowISO,
          expirationDate: consumedExpiry
        });
        restocked.push({ productId: it.productId, name: it.name, qty: it.qty, newStock: r.txn.newStock });
      } catch (err) {
        console.error('[void] could not restock', it.productId, err.message);
        failed.push({ productId: it.productId, name: it.name, error: err.message });
      }
    }

    // Do NOT mark the sale fully voided or refunded if stock restoration only partially succeeds
    if (failed.length > 0) {
      throw conflict('Stock restoration failed for ' + failed.map(f => f.name || f.productId).join(', ') + '. Sale was NOT marked ' + type + '. Please resolve product issues and retry.');
    }

    sale.status = type;
    await sale.save();
    finalized = true;

    await Warranty.updateMany({ saleId }, { $set: { status: 'Voided' } });
    refreshNotifications().catch(e => console.error('[notifications]', e.message));
    return { sale: await withItems(sale), restocked, restockSkipped };
  } catch (err) {
    if (!finalized) {
      try {
        await Sale.updateOne({ id: saleId, status: 'Completed', 'voidInfo.at': nowISO }, { $unset: { voidInfo: 1 } });
      } catch (rbErr) {
        console.error('[void] failed to release claim for', saleId, rbErr.message);
      }
    }
    throw err;
  }
}

module.exports = { createSale, voidSale, PAYMENT_METHODS };
