"use strict";

/**
 * A receipt keeps its own batch cost. 8,000 and 8,200 are different prices
 * and neither one replaces the other. The product selling price is not a cost.
 *
 * The only adjustment is kobo sitting on the same naira: 8,700.11 is 8,700.
 * 7,998.43 stays 7,998. 12,224.57 stays 12,225. A whole naira is left as entered.
 */
function snapPurchaseUnitCost(layerCost, listCost) {
  const cost = Number(layerCost);
  if (!Number.isFinite(cost) || cost <= 0) {
    const list = Number(listCost);
    return Number.isFinite(list) && list > 0 ? Number(list.toFixed(2)) : 0;
  }
  const nearest = Math.round(cost);
  if (Math.abs(cost - nearest) > 0.001 && Math.abs(cost - nearest) < 0.5) {
    return nearest;
  }
  return Number(cost.toFixed(2));
}

module.exports = { snapPurchaseUnitCost };
