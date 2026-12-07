/** Direct comparisons — tables share utf8mb4_unicode_ci. */
const sqlEq = (a, b) => `${a} = ${b}`;

const sqlCol = (expr) => expr;

const sqlAs = (expr) => expr;

module.exports = { sqlEq, sqlCol, sqlAs };
