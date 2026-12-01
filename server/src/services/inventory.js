const { Product, InventoryTransaction } = require('../models');
const { nextId } = require('../utils/counters');
const { bad, notFound, conflict } = require('../utils/errors');
const { calculateWarrantyExpiry, today, manilaDate } = require('../utils/dates');

function asId(val, label) {
  if (val === undefined || val === null || val === '') return '';
  if (typeof val !== 'string' && typeof val !== 'number') throw bad('Invalid ' + label + '.');
  return String(val).trim();
}

function compareBatchesFefo(a, b) {
  if (a.expirationDate && b.expirationDate) {
    const cmp = String(a.expirationDate).localeCompare(String(b.expirationDate));
    if (cmp !== 0) return cmp;
  } else if (a.expirationDate) {
    return -1;
  } else if (b.expirationDate) {
    return 1;
  }
  return new Date(a.date) - new Date(b.date);
}

/* Reconstruct inventory batches and remaining quantities using FEFO (and targeted batch deductions). */
function computeActiveBatches(product, txns) {
  const ordered = [].concat(txns || []).sort((a, b) => {
    const dt = new Date(a.date) - new Date(b.date);
    if (dt !== 0) return dt;
    return String(a.id || '').localeCompare(String(b.id || ''));
  });

  const hasExplicitStockInExp = ordered.some(x => x.type === 'Stock In' && Boolean(x.expirationDate));
  const stockInCount = ordered.filter(x => x.type === 'Stock In').length;

  const batches = [];
  for (const t of ordered) {
    let exp = t.expirationDate ? String(t.expirationDate).slice(0, 10) : null;
    if (!exp && t.type === 'Stock In' && product && product.shelfLifeDuration > 0) {
      exp = calculateWarrantyExpiry(manilaDate(t.date), product.shelfLifeDuration, product.shelfLifeUnit || 'days');
    } else if (
      !exp &&
      !hasExplicitStockInExp &&
      stockInCount === 1 &&
      (t.reference === 'Initial stock' || /initial stock/i.test(t.notes || '')) &&
      product && product.expirationDate
    ) {
      exp = String(product.expirationDate).slice(0, 10);
    }

    const qty = Number(t.quantity) || 0;
    if (qty > 0) {
      if (t.type === 'Void Restock' && !exp) {
        const expiring = batches.filter(b => b.expirationDate).sort(compareBatchesFefo);
        if (expiring.length > 0) {
          let toRestore = qty;
          for (const b of expiring) {
            if (toRestore <= 0) break;
            const deficit = Math.max(0, b.initialQty - b.remainingQty);
            if (deficit > 0) {
              const add = Math.min(deficit, toRestore);
              b.remainingQty += add;
              toRestore -= add;
            }
          }
          if (toRestore > 0) {
            expiring[0].remainingQty += toRestore;
          }
          continue;
        }
      }
      if (t.type !== 'Stock In') {
        const matching = batches.filter(b => (b.expirationDate || null) === (exp || null));
        const existing = matching.find(b => b.remainingQty < b.initialQty) || matching[0];
        if (existing) {
          existing.remainingQty += qty;
          continue;
        }
      }
      batches.push({
        txnId: t.id,
        date: t.date,
        expirationDate: exp || null,
        initialQty: qty,
        remainingQty: qty
      });
    } else if (qty < 0) {
      let toDeduct = Math.abs(qty);
      if (exp) {
        const targeted = batches.filter(b => b.remainingQty > 0 && b.expirationDate === exp).sort((a, b) => new Date(a.date) - new Date(b.date));
        for (const b of targeted) {
          if (toDeduct <= 0) break;
          const take = Math.min(b.remainingQty, toDeduct);
          b.remainingQty -= take;
          toDeduct -= take;
        }
      }
      if (toDeduct > 0) {
        const active = batches.filter(b => b.remainingQty > 0).sort(compareBatchesFefo);
        for (const b of active) {
          if (toDeduct <= 0) break;
          const take = Math.min(b.remainingQty, toDeduct);
          b.remainingQty -= take;
          toDeduct -= take;
        }
      }
    }
  }
  return batches;
}

function resolveEarliestBatchExpiry(product, txns) {
  if (product && Number(product.stock) <= 0) return null;
  const batches = computeActiveBatches(product, txns);
  const activeWithExp = batches.filter(b => b.remainingQty > 0 && b.expirationDate).sort(compareBatchesFefo);
  if (activeWithExp.length > 0) return activeWithExp[0].expirationDate;
  const anyTxnHadExp = batches.some(b => Boolean(b.expirationDate));
  if (!anyTxnHadExp && product && product.stock > 0) return product.expirationDate || null;
  return null;
}

/* Atomically change a product's stock and write the matching inventory_transactions row.

   Decrements use a conditional update ({stock: {$gte: qty}}) so two cashiers selling the last unit at the
   same moment cannot push stock negative — one of them gets a clear "insufficient stock" error.
   Supports an optional Mongoose `session` when running inside a replica-set transaction, and falls back
   safely on standalone MongoDB instances.

   opts: { productId, delta (signed int), type, user (display name), reference, reason, notes, supplierId, date, expirationDate, session } */
async function changeStock(opts) {
  const productId = asId(opts.productId, 'productId');
  if (!productId) throw bad('Product ID is required.');
  const supplierId = opts.supplierId !== undefined && opts.supplierId !== null && opts.supplierId !== ''
    ? asId(opts.supplierId, 'supplierId')
    : null;
  const delta = Math.trunc(opts.delta);
  if (!delta) throw bad('Quantity change cannot be zero.');
  const filter = { id: productId };
  if (delta < 0) filter.stock = { $gte: -delta };
  const now = new Date().toISOString();
  const setFields = Object.assign({ lastUpdated: now }, opts.extraSet || {});
  const updateOpts = { new: false };
  if (opts.session) updateOpts.session = opts.session;
  const before = await Product.findOneAndUpdate(filter, { $inc: { stock: delta }, $set: setFields }, updateOpts);
  if (!before) {
    const existsQuery = Product.findOne({ id: productId }).select('name stock');
    if (opts.session) existsQuery.session(opts.session);
    const exists = await existsQuery;
    if (!exists) throw notFound('Product ' + productId + ' not found.');
    throw bad('Insufficient stock for ' + exists.name + ' (only ' + exists.stock + ' available).');
  }
  const beforePlain = before.toJSON ? before.toJSON() : Object.assign({}, before);
  const updated = Object.assign({}, beforePlain, setFields, { stock: beforePlain.stock + delta });
  let createdTxnId = null;
  try {
    const txnDoc = {
      id: await nextId('TRX', 4, undefined, opts.session),
      productId: updated.id, productName: updated.name, type: opts.type,
      quantity: delta, previousStock: beforePlain.stock, newStock: updated.stock,
      date: opts.date || now, created_at: now, user: opts.user || '',
      supplierId: supplierId || null, reference: opts.reference || null,
      reason: opts.reason || null, notes: opts.notes || '',
      expirationDate: opts.expirationDate || null
    };
    const txn = opts.session
      ? (await InventoryTransaction.create([txnDoc], { session: opts.session }))[0]
      : await InventoryTransaction.create(txnDoc);
    createdTxnId = txn.id;

    let nextEarliest = null;
    const needsBatchScan = updated.stock > 0 && (
      Boolean(beforePlain.expirationDate) ||
      Boolean(updated.expirationDate) ||
      (Number(updated.shelfLifeDuration) > 0) ||
      Boolean(opts.expirationDate) ||
      opts.type === 'Void Restock'
    );
    if (needsBatchScan) {
      const txnsQuery = InventoryTransaction.find({ productId: updated.id }).sort({ date: 1, id: 1 }).lean();
      if (opts.session) txnsQuery.session(opts.session);
      const allTxns = await txnsQuery;
      nextEarliest = resolveEarliestBatchExpiry(updated, allTxns);
    }
    if ((nextEarliest || null) !== (updated.expirationDate || null)) {
      const expUpdateOpts = opts.session ? { session: opts.session } : {};
      await Product.updateOne({ id: updated.id }, { $set: { expirationDate: nextEarliest } }, expUpdateOpts);
      updated.expirationDate = nextEarliest;
    }

    return { product: updated, txn };
  } catch (err) {
    if (!opts.session) {
      if (createdTxnId) {
        try {
          await InventoryTransaction.deleteOne({ id: createdTxnId });
        } catch (rbTxnErr) {
          console.error('[changeStock] txn rollback failed for', createdTxnId, rbTxnErr.message);
        }
      }
      try {
        const rollbackSet = {};
        const rollbackUnset = {};
        const keysToRestore = new Set(Object.keys(setFields));
        keysToRestore.add('expirationDate');
        for (const k of keysToRestore) {
          if (beforePlain[k] === undefined) rollbackUnset[k] = 1;
          else rollbackSet[k] = beforePlain[k];
        }
        const rbUpdate = { $inc: { stock: -delta } };
        if (Object.keys(rollbackSet).length) rbUpdate.$set = rollbackSet;
        if (Object.keys(rollbackUnset).length) rbUpdate.$unset = rollbackUnset;
        await Product.updateOne({ id: updated.id }, rbUpdate);
      } catch (rbErr) {
        console.error('[changeStock] rollback failed for', updated.id, rbErr.message);
      }
    }
    throw err;
  }
}

/* Atomically set a product's stock to a counted quantity using compare-and-set on expectedStock (when provided)
   or an atomic findOneAndUpdate so concurrent sales cannot cause a stale delta calculation. */
async function adjustStock(opts) {
  const productId = asId(opts.productId, 'productId');
  if (!productId) throw bad('Product ID is required.');
  const newQty = Math.trunc(Number(opts.newQuantity));
  if (!Number.isInteger(newQty) || newQty < 0) throw bad('New quantity must be a whole number, 0 or more.');
  const filter = { id: productId };
  if (opts.expectedStock !== undefined && opts.expectedStock !== null && opts.expectedStock !== '') {
    const exp = Math.trunc(Number(opts.expectedStock));
    if (Number.isInteger(exp) && exp >= 0) filter.stock = exp;
  }
  const now = new Date().toISOString();
  const before = await Product.findOneAndUpdate(
    filter,
    { $set: { stock: newQty, lastUpdated: now } },
    { new: false }
  );
  if (!before) {
    const exists = await Product.findOne({ id: productId }).select('name stock');
    if (!exists) throw notFound('Product ' + productId + ' not found.');
    throw conflict('Stock for ' + exists.name + ' changed concurrently (currently ' + exists.stock + '). Please refresh and recount before adjusting.');
  }
  const delta = newQty - before.stock;
  if (delta === 0) {
    throw bad('The new quantity equals the current stock — nothing to adjust.');
  }
  const updated = Object.assign(before.toJSON ? before.toJSON() : Object.assign({}, before), { stock: newQty, lastUpdated: now });
  let createdTxnId = null;
  try {
    const prevTxns = await InventoryTransaction.find({ productId: before.id }).sort({ date: 1, id: 1 }).lean();
    let effectiveBatchExpiry = null;
    if (opts.batchExpirationDate) {
      effectiveBatchExpiry = String(opts.batchExpirationDate).slice(0, 10);
    } else if (delta < 0) {
      const activeWithExp = computeActiveBatches(before, prevTxns).filter(b => b.remainingQty > 0 && b.expirationDate).sort(compareBatchesFefo);
      effectiveBatchExpiry = activeWithExp.length > 0 ? activeWithExp[0].expirationDate : (before.expirationDate || null);
    } else if (delta > 0) {
      if (before.shelfLifeDuration > 0) {
        effectiveBatchExpiry = calculateWarrantyExpiry(manilaDate(opts.date || now), before.shelfLifeDuration, before.shelfLifeUnit || 'days');
      } else {
        effectiveBatchExpiry = before.expirationDate || null;
      }
    }

    const txn = await InventoryTransaction.create({
      id: await nextId('TRX', 4),
      productId: before.id, productName: before.name, type: 'Adjustment',
      quantity: delta, previousStock: before.stock, newStock: newQty,
      date: opts.date || now, created_at: now, user: opts.user || '',
      supplierId: null, reference: opts.reference || 'Manual adjustment',
      reason: opts.reason || null,
      notes: 'Adjusted ' + before.stock + ' \u2192 ' + newQty + (effectiveBatchExpiry ? ' (Batch exp: ' + effectiveBatchExpiry + ')' : '') + '. ' + (opts.reason || ''),
      expirationDate: effectiveBatchExpiry || null
    });
    createdTxnId = txn.id;

    const nextEarliest = resolveEarliestBatchExpiry(updated, prevTxns.concat([txn.toJSON ? txn.toJSON() : txn]));
    if ((nextEarliest || null) !== (updated.expirationDate || null)) {
      await Product.updateOne({ id: before.id }, { $set: { expirationDate: nextEarliest } });
      updated.expirationDate = nextEarliest;
    }

    return { product: updated, txn, delta };
  } catch (err) {
    if (createdTxnId) {
      try {
        await InventoryTransaction.deleteOne({ id: createdTxnId });
      } catch (rbTxnErr) {
        console.error('[adjustStock] txn rollback failed for', createdTxnId, rbTxnErr.message);
      }
    }
    try {
      const rbSet = { stock: before.stock };
      if (before.lastUpdated !== undefined) rbSet.lastUpdated = before.lastUpdated;
      await Product.updateOne({ id: before.id, stock: newQty }, { $set: rbSet });
    } catch (rbErr) {
      console.error('[adjustStock] rollback failed for', before.id, rbErr.message);
    }
    throw err;
  }
}

module.exports = { changeStock, adjustStock, computeActiveBatches, resolveEarliestBatchExpiry };
