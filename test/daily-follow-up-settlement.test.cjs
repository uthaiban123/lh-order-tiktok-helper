const test = require("node:test");
const assert = require("node:assert/strict");
const IncomeEntry = require("../src/models/IncomeEntry");
const OrderItem = require("../src/models/OrderItem");
const OrderHeader = require("../src/models/OrderHeader");
const ProductMaster = require("../src/models/ProductMaster");
const { buildSummary } = require("../src/services/summaryService");

const incomeEntries = [
  { orderId: "SALE", totalRevenue: 100, totalSettlementAmount: 80 },
  { orderId: "FOLLOW-UP", totalRevenue: 0, totalSettlementAmount: -5 },
  { orderId: "CANCELLED", totalRevenue: 0, totalSettlementAmount: 0 },
];

const orderItems = incomeEntries.map(({ orderId }) => ({
  orderId,
  sellerSku: "SKU-A",
  productName: "Product A",
  qty: 2,
  itemSubtotalAfterDiscount: 100,
  baseProductCode: "A",
  packMultiplier: 3,
}));

function stubModels(t, followUpOrderIds) {
  const lean = (rows) => () => ({ lean: async () => rows });
  t.mock.method(IncomeEntry, "aggregate", async () => [
    { totalRevenue: 100, totalSettlementAmount: 75 },
  ]);
  t.mock.method(IncomeEntry, "find", lean(incomeEntries));
  t.mock.method(OrderItem, "find", lean(orderItems));
  t.mock.method(OrderItem, "distinct", async () => orderItems.map((item) => item.orderId));
  t.mock.method(OrderHeader, "find", lean([]));
  t.mock.method(ProductMaster, "find", lean([]));
  return t.mock.method(IncomeEntry, "distinct", async () => followUpOrderIds);
}

test("daily report keeps follow-up money but does not count its units again", async (t) => {
  const distinct = stubModels(t, ["FOLLOW-UP"]);

  const summary = await buildSummary({ settlementDate: "2026-01-15" });

  assert.deepEqual(distinct.mock.calls[0].arguments[1], {
    orderId: { $in: ["FOLLOW-UP", "CANCELLED"] },
    settlementDate: { $lt: "2026-01-15" },
  });
  assert.equal(summary.totals.skuSummary.soldUnitsTikTok, 4);
  assert.equal(summary.totals.skuSummary.equivalentBaseUnits, 12);
  assert.equal(summary.totals.baseProductSummary.equivalentBaseUnits, 12);
  assert.equal(summary.reconciliation.revenue.isMatched, true);
  assert.equal(summary.reconciliation.settlement.productTotal, 75);

  const messageByType = new Map(summary.warnings.map((row) => [row.type, row.message]));
  assert.match(messageByType.get("follow_up_settlement_orders"), /พบ 1 ออเดอร์.*-5 บาท/);
  assert.match(messageByType.get("zero_income_revenue_orders"), /พบ 1 ออเดอร์/);
});

test("monthly report still counts each order once", async (t) => {
  const distinct = stubModels(t, ["FOLLOW-UP"]);

  const summary = await buildSummary({ month: "2026-01" });

  assert.equal(distinct.mock.callCount(), 0);
  assert.equal(summary.totals.skuSummary.soldUnitsTikTok, 6);
});
