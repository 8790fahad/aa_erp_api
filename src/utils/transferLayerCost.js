"use strict";

const { snapPurchaseUnitCost } = require("./purchaseUnitCost");

function sameExpiry(left, right) {
  if (!left && !right) return true;
  if (!left || !right) return false;
  const a = String(left).slice(0, 10);
  const b = String(right).slice(0, 10);
  if (a <= "2000-01-01" || a === "1111-11-11") {
    return !b || b <= "2000-01-01" || b === "1111-11-11";
  }
  return a === b;
}

/** Remaining inbound lots after FIFO, each keeping its own stored cost. */
function remainingInboundLayers(rows) {
  const layers = [];
  for (const row of rows || []) {
    const qtyIn = Number(row.qty_in) || 0;
    const qtyOut = Number(row.qty_out) || 0;
    if (qtyIn > 0) {
      layers.push({
        remaining: qtyIn,
        cost: Number(row.cost_price) || 0,
        expiry: row.expiry_date || null,
      });
    }
    if (qtyOut > 0) {
      let left = qtyOut;
      for (const layer of layers) {
        if (left <= 0) break;
        if (layer.remaining <= 0) continue;
        const take = Math.min(layer.remaining, left);
        layer.remaining -= take;
        left -= take;
      }
    }
  }
  return layers.filter((layer) => layer.remaining > 0.0001 && layer.cost > 0);
}

/**
 * Pull qty from source lots in order. Mixed ₦17,500 and ₦18,000 stays two
 * lots. It is never averaged into ₦17,696.
 */
function takeFromLayers(layers, qty, preferredExpiry = null) {
  const need = Number(qty) || 0;
  if (need <= 0) return { takes: [], short: 0 };
  const ordered =
    preferredExpiry &&
    !["0000-00-00", "1111-11-11"].includes(String(preferredExpiry).slice(0, 10))
      ? [
          ...layers.filter((layer) => sameExpiry(layer.expiry, preferredExpiry)),
          ...layers.filter((layer) => !sameExpiry(layer.expiry, preferredExpiry)),
        ]
      : layers.slice();

  const takes = [];
  let left = need;
  for (const layer of ordered) {
    if (left <= 0) break;
    if (layer.remaining <= 0) continue;
    const take = Math.min(layer.remaining, left);
    takes.push({
      qty: take,
      cost: layer.cost,
      expiry: layer.expiry,
    });
    layer.remaining -= take;
    left -= take;
  }
  return { takes, short: left };
}

function snapLayerTakes(takes, listCost) {
  return (takes || []).map((take) => ({
    ...take,
    cost: snapPurchaseUnitCost(take.cost, listCost),
  }));
}

module.exports = {
  remainingInboundLayers,
  takeFromLayers,
  snapLayerTakes,
  sameExpiry,
};
