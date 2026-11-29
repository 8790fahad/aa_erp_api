"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  remainingInboundLayers,
  takeFromLayers,
  snapLayerTakes,
} = require("../utils/transferLayerCost");

test("FIFO remaining lots keep their own cost instead of blending", () => {
  const layers = remainingInboundLayers([
    { qty_in: 100, qty_out: 0, cost_price: 17500 },
    { qty_in: 100, qty_out: 0, cost_price: 18000 },
    { qty_in: 0, qty_out: 40, cost_price: 17500 },
  ]);
  assert.equal(layers.length, 2);
  assert.equal(layers[0].remaining, 60);
  assert.equal(layers[0].cost, 17500);
  assert.equal(layers[1].remaining, 100);
  assert.equal(layers[1].cost, 18000);

  const { takes, short } = takeFromLayers(layers, 80);
  assert.equal(short, 0);
  assert.equal(takes.length, 2);
  assert.equal(takes[0].qty, 60);
  assert.equal(takes[0].cost, 17500);
  assert.equal(takes[1].qty, 20);
  assert.equal(takes[1].cost, 18000);
});

test("VAT leftover on a layer snaps to the purchase price, mixed lots do not blend", () => {
  const layers = remainingInboundLayers([
    { qty_in: 50, qty_out: 0, cost_price: 17695.87 },
    { qty_in: 50, qty_out: 0, cost_price: 17500 },
  ]);
  const { takes } = takeFromLayers(layers, 80);
  const snapped = snapLayerTakes(takes, 18000);
  assert.equal(snapped[0].cost, 18000);
  assert.equal(snapped[1].cost, 17500);
});
