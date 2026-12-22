const crypto = require("crypto");
const XLSX = require("xlsx");
const Batch = require("../models/Batch");
const IncomeEntry = require("../models/IncomeEntry");
const OrderHeader = require("../models/OrderHeader");
const OrderItem = require("../models/OrderItem");
const ProductMaster = require("../models/ProductMaster");
const { parseSellerSku } = require("../utils/sku");
const { toIsoDateOnly, toMonthKey } = require("../utils/date");
const { toNumber } = require("../utils/number");
const { normalizeFilename } = require("../utils/filename");

function getWorkbook(buffer) {
  return XLSX.read(buffer, {
    type: "buffer",
    cellDates: false,
  });
}

function normalizeSheetRange(sheet) {
  const keys = Object.keys(sheet).filter((key) => /^[A-Z]+[0-9]+$/i.test(key));
  if (keys.length === 0) {
    return sheet;
  }

  let minRow = Number.POSITIVE_INFINITY;
  let minCol = Number.POSITIVE_INFINITY;
  let maxRow = 0;
  let maxCol = 0;

  for (const key of keys) {
    const cell = XLSX.utils.decode_cell(key);
    minRow = Math.min(minRow, cell.r);
    minCol = Math.min(minCol, cell.c);
    maxRow = Math.max(maxRow, cell.r);
    maxCol = Math.max(maxCol, cell.c);
  }

  sheet["!ref"] = XLSX.utils.encode_range({
    s: { r: minRow, c: minCol },
    e: { r: maxRow, c: maxCol },
  });

  return sheet;
}

function fileHashFromBuffer(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function sheetRowsAsArrays(sheet) {
  return XLSX.utils.sheet_to_json(normalizeSheetRange(sheet), {
    header: 1,
    defval: "",
    raw: false,
  });
}

function normalizeHeader(value) {
  return String(value || "").replace(/\s+/g, " ").trim().toLowerCase();
}

function findValue(row, headerIndexMap, aliases) {
  for (const alias of aliases) {
    const index = headerIndexMap.get(normalizeHeader(alias));
    if (index !== undefined) {
      return row[index];
    }
  }
  return "";
}

const INCOME_COLUMNS = {
  orderId: ["Order ID", "Order id", "Order/adjustment ID", "หมายเลขคำสั่งซื้อ/การปรับ"],
  settlementDate: ["Settlement Date"],
  orderSettledTime: ["Order settled time", "Order Settled Time", "เวลาที่ชำระคำสั่งซื้อ"],
  entryType: ["Type", "ประเภทธุรกรรม"],
  totalRevenue: ["Total Revenue", "Revenue", "รายได้รวม", "รายได้ทั้งหมด"],
  totalSettlementAmount: [
    "Total Settlement Amount",
    "Settlement Amount",
    "Total settlement amount",
    "จำนวนเงินที่ชำระทั้งหมด",
    "ยอดการชำระเงินทั้งหมด",
  ],
  subtotalAfterSellerDiscounts: [
    "Subtotal after seller discounts",
    "Subtotal After Seller Discounts",
    "ยอดรวมค่าสินค้าหลังหักส่วนลดจากผู้ขาย",
  ],
  sellerDiscounts: ["Seller discounts", "Seller Discounts", "ส่วนลดจากร้านค้า"],
  refundSubtotal: [
    "Refund subtotal",
    "Refund Subtotal",
    "Refund subtotal after seller discounts",
    "ยอดรวมเงินคืนหลังหักส่วนลดจากร้านค้า",
    "ยอดรวมเงินคืนหลังหักส่วนลดจากผู้ขาย",
  ],
  totalFees: ["Total Fees", "ค่าธรรมเนียมทั้งหมด"],
  transactionFee: ["Transaction fee", "ค่าธรรมเนียมคำสั่งซื้อ"],
  tiktokShopCommissionFee: [
    "TikTok Shop commission fee",
    "ค่าคอมมิชชั่น TikTok Shop",
  ],
  sellerShippingFee: [
    "Seller shipping fee",
    "ยอดรวมค่าจัดส่งที่ร้านค้าจ่ายจริง",
  ],
  affiliateCommission: ["Affiliate commission", "ค่าคอมมิชชั่นแอฟฟิลิเอต"],
  liveSpecialsServiceFee: ["LIVE Specials service fee", "ค่าบริการของคูปองไลฟ์คุ้ม"],
  commerceGrowthFee: ["Commerce growth fee", "ค่าธรรมเนียมสนับสนุนการเติบโตของร้านค้า"],
  infrastructureFee: ["Infrastructure fee", "ค่าธรรมเนียมโครงสร้างพื้นฐาน"],
  totalAdjustments: ["Total adjustments"],
  withdrawalAmount: ["Withdrawal amount"],
};

function hasAnyHeader(headerIndexMap, aliases) {
  return aliases.some((alias) => headerIndexMap.has(normalizeHeader(alias)));
}

function normalizeIncomeEntryType(value) {
  const text = String(value || "").trim();
  if (text === "คำสั่งซื้อ") {
    return "Order";
  }
  return text || "Order";
}

async function createBatch({ batchType, filename, fileHash, period, uploadedBy }) {
  const normalizedFilename = normalizeFilename(filename);
  const existing = await Batch.findOne({ fileHash }).lean();
  if (existing) {
    const error = new Error("This file has already been imported.");
    error.statusCode = 409;
    throw error;
  }

  return Batch.create({
    batchType,
    filename: normalizedFilename,
    fileHash,
    uploadedBy: uploadedBy || "web-import",
    period,
    status: "committed",
    warningCount: 0,
  });
}

function buildIncomeLogicalKey({ orderId, settlementDate, entryType }) {
  return `${orderId}__${settlementDate}__${entryType}`;
}

// TikTok can split one order's settlement into several rows on the same day
// (e.g. a shipping row and a product row). Sum them so no amount is dropped.
function mergeIncomeEntries(entries) {
  const merged = new Map();

  for (const entry of entries) {
    const logicalKey = buildIncomeLogicalKey(entry);
    const current = merged.get(logicalKey);
    if (!current) {
      merged.set(logicalKey, { ...entry });
      continue;
    }

    for (const [field, value] of Object.entries(entry)) {
      if (typeof value === "number") {
        current[field] = Number((current[field] + value).toFixed(2));
      }
    }
  }

  return [...merged.values()];
}

function buildOrderItemLogicalKey(item) {
  return [
    item.orderId,
    item.sellerSku || "",
    Number(item.qty || 0),
    item.productName || "",
    Number(item.itemSubtotalAfterDiscount || 0),
  ].join("__");
}

async function importOrderWorkbook({ buffer, filename, uploadedBy }) {
  const workbook = getWorkbook(buffer);
  const sheet = workbook.Sheets.OrderSKUList || workbook.Sheets[workbook.SheetNames[0]];
  if (!sheet) {
    const error = new Error("Order workbook does not contain a readable sheet.");
    error.statusCode = 400;
    throw error;
  }

  const rows = sheetRowsAsArrays(sheet);
  const headers = rows[0] || [];
  const headerIndexMap = new Map(
    headers.map((header, index) => [normalizeHeader(header), index])
  );
  const dataRows = rows.slice(2).filter((row) => String(row[0] || "").trim());

  if (!headerIndexMap.has(normalizeHeader("Order ID"))) {
    const error = new Error("Order workbook is missing 'Order ID' column.");
    error.statusCode = 400;
    throw error;
  }

  const batchPeriod = toMonthKey(
    findValue(dataRows[0] || [], headerIndexMap, ["Created Time", "Paid Time", "Delivered Time"])
  );
  const fileHash = fileHashFromBuffer(buffer);
  const existingBatch = await Batch.findOne({ fileHash }).lean();
  if (existingBatch) {
    return {
      batchId: existingBatch._id,
      batchType: existingBatch.batchType,
      filename: existingBatch.filename,
      period: existingBatch.period,
      insertedOrderHeaders: 0,
      insertedOrderItems: 0,
      skippedOrderHeaders: 0,
      skippedOrderItems: 0,
      skippedReason: "duplicate_file_hash",
    };
  }

  const batch = await createBatch({
    batchType: "orders",
    filename,
    fileHash,
    period: batchPeriod,
    uploadedBy,
  });

  const orderHeaders = new Map();
  const orderItems = [];

  for (let index = 0; index < dataRows.length; index += 1) {
    const row = dataRows[index];
    const orderId = String(findValue(row, headerIndexMap, ["Order ID"])).trim();
    if (!orderId) {
      continue;
    }

    if (!orderHeaders.has(orderId)) {
      orderHeaders.set(orderId, {
        batchId: batch._id,
        orderId,
        orderStatus: String(findValue(row, headerIndexMap, ["Order Status"])).trim(),
        orderSubstatus: String(findValue(row, headerIndexMap, ["Order Substatus"])).trim(),
        createdTime: String(findValue(row, headerIndexMap, ["Created Time"])).trim(),
        paidTime: String(findValue(row, headerIndexMap, ["Paid Time"])).trim(),
        deliveredTime: String(findValue(row, headerIndexMap, ["Delivered Time"])).trim(),
        orderAmount: toNumber(findValue(row, headerIndexMap, ["Order Amount"])),
      });
    }

    const sellerSkuRaw = String(findValue(row, headerIndexMap, ["Seller SKU"])).trim();
    const productName = String(findValue(row, headerIndexMap, ["Product Name"])).trim();
    const parsedSku = parseSellerSku(sellerSkuRaw);
    const fallbackCode = productName || `ORDER-${orderId}-LINE-${index + 1}`;

    orderItems.push({
      batchId: batch._id,
      orderId,
      lineNo: index + 1,
      sellerSku: parsedSku.sellerSku,
      productName,
      variation: String(findValue(row, headerIndexMap, ["Variation"])).trim(),
      qty: toNumber(findValue(row, headerIndexMap, ["Quantity"])),
      itemSubtotalAfterDiscount: toNumber(
        findValue(row, headerIndexMap, ["SKU Subtotal After Discount"])
      ),
      baseProductCode: parsedSku.baseProductCode || fallbackCode,
      packMultiplier: parsedSku.packMultiplier,
    });
  }

  const orderIds = [...new Set(orderItems.map((item) => item.orderId))];
  const [existingHeaders, existingItems] = await Promise.all([
    OrderHeader.find({ orderId: { $in: orderIds } }, { _id: 0, orderId: 1 }).lean(),
    OrderItem.find(
      { orderId: { $in: orderIds } },
      {
        _id: 0,
        orderId: 1,
        sellerSku: 1,
        qty: 1,
        productName: 1,
        itemSubtotalAfterDiscount: 1,
      }
    ).lean(),
  ]);

  const existingOrderIdSet = new Set(existingHeaders.map((header) => header.orderId));
  const existingItemKeySet = new Set(
    existingItems.map((item) => buildOrderItemLogicalKey(item))
  );

  const headersToInsert = [];
  let skippedOrderHeaders = 0;
  for (const header of orderHeaders.values()) {
    if (existingOrderIdSet.has(header.orderId)) {
      skippedOrderHeaders += 1;
      continue;
    }

    existingOrderIdSet.add(header.orderId);
    headersToInsert.push(header);
  }

  const itemsToInsert = [];
  let skippedOrderItems = 0;
  for (const item of orderItems) {
    const logicalKey = buildOrderItemLogicalKey(item);
    if (existingItemKeySet.has(logicalKey)) {
      skippedOrderItems += 1;
      continue;
    }

    existingItemKeySet.add(logicalKey);
    itemsToInsert.push(item);
  }

  if (headersToInsert.length > 0) {
    await OrderHeader.insertMany(headersToInsert, { ordered: false });
  }

  if (itemsToInsert.length > 0) {
    await OrderItem.insertMany(itemsToInsert, { ordered: false });
  }

  await Batch.updateOne(
    { _id: batch._id },
    {
      $set: {
        status:
          headersToInsert.length === 0 && itemsToInsert.length === 0 ? "skipped" : "committed",
        warningCount: skippedOrderHeaders + skippedOrderItems,
      },
    }
  );

  return {
    batchId: batch._id,
    batchType: batch.batchType,
    filename: batch.filename,
    period: batch.period,
    insertedOrderHeaders: headersToInsert.length,
    insertedOrderItems: itemsToInsert.length,
    skippedOrderHeaders,
    skippedOrderItems,
  };
}

function parseIncomeWorkbook(buffer) {
  const workbook = getWorkbook(buffer);
  const orderSheet =
    workbook.Sheets["Order details"] ||
    workbook.Sheets["Order Details"] ||
    workbook.Sheets["รายละเอียดคำสั่งซื้อ"] ||
    workbook.Sheets[workbook.SheetNames[0]];

  if (!orderSheet) {
    const error = new Error("Income workbook does not contain an order details sheet.");
    error.statusCode = 400;
    throw error;
  }

  const rows = sheetRowsAsArrays(orderSheet);
  const headers = rows[0] || [];
  const headerIndexMap = new Map(
    headers.map((header, index) => [normalizeHeader(header), index])
  );
  const dataRows = rows
    .slice(1)
    .filter((row) =>
      String(findValue(row, headerIndexMap, INCOME_COLUMNS.orderId)).trim()
    );

  if (!hasAnyHeader(headerIndexMap, INCOME_COLUMNS.orderId)) {
    const error = new Error(
      "Income workbook is missing 'Order ID', 'Order/adjustment ID', or Thai order ID column."
    );
    error.statusCode = 400;
    throw error;
  }

  const entries = dataRows.map((row) => {
    const orderSettledTime = String(
      findValue(row, headerIndexMap, INCOME_COLUMNS.orderSettledTime)
    ).trim();
    const settlementDate =
      toIsoDateOnly(findValue(row, headerIndexMap, INCOME_COLUMNS.settlementDate)) ||
      toIsoDateOnly(orderSettledTime);
    const entryType = normalizeIncomeEntryType(
      findValue(row, headerIndexMap, INCOME_COLUMNS.entryType)
    );

    return {
      orderId: String(findValue(row, headerIndexMap, INCOME_COLUMNS.orderId)).trim(),
      settlementDate,
      orderSettledTime,
      entryType,
      totalRevenue: toNumber(findValue(row, headerIndexMap, INCOME_COLUMNS.totalRevenue)),
      totalSettlementAmount: toNumber(
        findValue(row, headerIndexMap, INCOME_COLUMNS.totalSettlementAmount)
      ),
      subtotalAfterSellerDiscounts: toNumber(
        findValue(row, headerIndexMap, INCOME_COLUMNS.subtotalAfterSellerDiscounts)
      ),
      sellerDiscounts: toNumber(findValue(row, headerIndexMap, INCOME_COLUMNS.sellerDiscounts)),
      refundSubtotal: toNumber(findValue(row, headerIndexMap, INCOME_COLUMNS.refundSubtotal)),
      totalFees: toNumber(findValue(row, headerIndexMap, INCOME_COLUMNS.totalFees)),
      transactionFee: toNumber(findValue(row, headerIndexMap, INCOME_COLUMNS.transactionFee)),
      tiktokShopCommissionFee: toNumber(
        findValue(row, headerIndexMap, INCOME_COLUMNS.tiktokShopCommissionFee)
      ),
      sellerShippingFee: toNumber(
        findValue(row, headerIndexMap, INCOME_COLUMNS.sellerShippingFee)
      ),
      affiliateCommission: toNumber(
        findValue(row, headerIndexMap, INCOME_COLUMNS.affiliateCommission)
      ),
      liveSpecialsServiceFee: toNumber(
        findValue(row, headerIndexMap, INCOME_COLUMNS.liveSpecialsServiceFee)
      ),
      commerceGrowthFee: toNumber(findValue(row, headerIndexMap, INCOME_COLUMNS.commerceGrowthFee)),
      infrastructureFee: toNumber(findValue(row, headerIndexMap, INCOME_COLUMNS.infrastructureFee)),
      totalAdjustments: toNumber(findValue(row, headerIndexMap, INCOME_COLUMNS.totalAdjustments)),
      withdrawalAmount: toNumber(findValue(row, headerIndexMap, INCOME_COLUMNS.withdrawalAmount)),
    };
  });

  return mergeIncomeEntries(entries);
}

async function importIncomeWorkbook({ buffer, filename, uploadedBy }) {
  const parsedEntries = parseIncomeWorkbook(buffer);
  const period = toMonthKey(parsedEntries[0]?.settlementDate);

  const fileHash = fileHashFromBuffer(buffer);
  const existingBatch = await Batch.findOne({ fileHash }).lean();
  if (existingBatch) {
    return {
      batchId: existingBatch._id,
      batchType: existingBatch.batchType,
      filename: existingBatch.filename,
      period: existingBatch.period,
      insertedIncomeEntries: 0,
      skippedIncomeEntries: parsedEntries.length,
      skippedReason: "duplicate_file_hash",
    };
  }

  const batch = await createBatch({
    batchType: "income",
    filename,
    fileHash,
    period,
    uploadedBy,
  });

  const incomeEntries = parsedEntries.map((entry) => ({
    ...entry,
    batchId: batch._id,
  }));

  const orderIds = [...new Set(incomeEntries.map((entry) => entry.orderId))];
  const settlementDates = [...new Set(incomeEntries.map((entry) => entry.settlementDate))];
  const entryTypes = [...new Set(incomeEntries.map((entry) => entry.entryType))];

  const existingEntries = await IncomeEntry.find(
    {
      orderId: { $in: orderIds },
      settlementDate: { $in: settlementDates },
      entryType: { $in: entryTypes },
    },
    {
      _id: 0,
      orderId: 1,
      settlementDate: 1,
      entryType: 1,
    }
  ).lean();

  const existingKeySet = new Set(
    existingEntries.map((entry) => buildIncomeLogicalKey(entry))
  );

  const entriesToInsert = [];
  let skippedIncomeEntries = 0;

  for (const entry of incomeEntries) {
    const logicalKey = buildIncomeLogicalKey(entry);
    if (existingKeySet.has(logicalKey)) {
      skippedIncomeEntries += 1;
      continue;
    }

    existingKeySet.add(logicalKey);
    entriesToInsert.push(entry);
  }

  if (entriesToInsert.length > 0) {
    await IncomeEntry.insertMany(entriesToInsert, { ordered: false });
  }

  await Batch.updateOne(
    { _id: batch._id },
    {
      $set: {
        status: entriesToInsert.length === 0 ? "skipped" : "committed",
        warningCount: skippedIncomeEntries,
      },
    }
  );

  return {
    batchId: batch._id,
    batchType: batch.batchType,
    filename: batch.filename,
    period: batch.period,
    insertedIncomeEntries: entriesToInsert.length,
    skippedIncomeEntries,
  };
}

async function importProductMasterWorkbook({ buffer, filename, uploadedBy }) {
  const { importTiktokCatalog } = require("./platformCatalogImportService");
  const result = await importTiktokCatalog({ buffer, filename, uploadedBy });

  if (result.skippedReason === "duplicate_file_hash") {
    return {
      batchId: result.batchId,
      batchType: "product_master",
      filename,
      insertedProductMasters: 0,
      updatedProductMasters: 0,
      skippedProductMasters: 0,
      skippedReason: "duplicate_file_hash",
    };
  }

  return {
    batchId: result.batchId,
    batchType: result.batchType,
    filename: result.filename,
    insertedProductMasters: result.inserted,
    updatedProductMasters: result.updated,
    skippedProductMasters: Math.max(0, result.totalRows - result.inserted - result.updated),
    duplicateSellerSkuCount: 0,
  };
}

async function deleteImportedBatch({ batchId }) {
  const batch = await Batch.findById(batchId).lean();
  if (!batch) {
    const error = new Error("batch not found");
    error.statusCode = 404;
    throw error;
  }

  if (batch.batchType === "product_master") {
    const error = new Error(
      "Deleting product master batches is not supported yet because it may overwrite newer mappings."
    );
    error.statusCode = 400;
    throw error;
  }

  const result = {
    batchId: batch._id,
    batchType: batch.batchType,
    filename: batch.filename,
    deletedOrderHeaders: 0,
    deletedOrderItems: 0,
    deletedIncomeEntries: 0,
  };

  if (batch.batchType === "orders") {
    const [orderHeaderResult, orderItemResult] = await Promise.all([
      OrderHeader.deleteMany({ batchId: batch._id }),
      OrderItem.deleteMany({ batchId: batch._id }),
    ]);

    result.deletedOrderHeaders = Number(orderHeaderResult.deletedCount || 0);
    result.deletedOrderItems = Number(orderItemResult.deletedCount || 0);
  }

  if (batch.batchType === "income") {
    const incomeEntryResult = await IncomeEntry.deleteMany({ batchId: batch._id });
    result.deletedIncomeEntries = Number(incomeEntryResult.deletedCount || 0);
  }

  await Batch.deleteOne({ _id: batch._id });

  return result;
}

module.exports = {
  importOrderWorkbook,
  importIncomeWorkbook,
  parseIncomeWorkbook,
  importProductMasterWorkbook,
  deleteImportedBatch,
  buildOrderItemLogicalKey,
};
