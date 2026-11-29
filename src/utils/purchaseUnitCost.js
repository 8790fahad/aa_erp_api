"use strict";

/** VAT-split / kobo remainder of the same purchase price, not a new batch. */
const SNAP_RATIO = 0.02;

function isWholeNaira(value) {
  return Math.abs(value - Math.round(value)) < 0.001;
}

function isPricePoint(value) {
  return Math.abs(value - Math.round(value / 50) * 50) < 0.001;
}

function roundKoboToNaira(cost) {
  const nearest = Math.round(cost);
  if (Math.abs(cost - nearest) > 0.001 && Math.abs(cost - nearest) < 0.5) {
    return nearest;
  }
  return Number(cost.toFixed(2));
}

/**
 * A receipt keeps its own batch cost. 8,000 and 8,200 are different prices.
 *
 * VAT split and later ROUND() leave leftovers such as 17,696 or 12,225.
 * When that leftover still sits on the product's whole-naira purchase price
 * (within 2%), use the purchase price. Two different ₦50 price points
 * (12,300 vs 12,550) stay as entered.
 */
function snapPurchaseUnitCost(layerCost, listCost) {
  const list = Number(listCost);
  const cost = Number(layerCost);
  if (!Number.isFinite(cost) || cost <= 0) {
    return Number.isFinite(list) && list > 0 ? Number(list.toFixed(2)) : 0;
  }

  const value = roundKoboToNaira(cost);
  if (!(Number.isFinite(list) && list > 0 && isWholeNaira(list))) {
    return value;
  }

  const listNaira = Math.round(list);
  if (listNaira <= 0) return value;
  if (Math.abs(value - listNaira) / listNaira > SNAP_RATIO) return value;
  if (isPricePoint(value) && isPricePoint(listNaira) && value !== listNaira) {
    return value;
  }
  return listNaira;
}

module.exports = { snapPurchaseUnitCost, SNAP_RATIO };
