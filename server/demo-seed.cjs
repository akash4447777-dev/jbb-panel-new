"use strict";

function demoSeed() {
  const d = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
  return {
    n: 1,
    cos: [{ m: "MANAGER A", n: "FACTORY A", x: 0 }, { m: "MANAGER B", n: "FACTORY B", x: 0 }],
    w: [
      { id: 1, n: "RAMESH KUMAR", c: "1", r: "", wg: 0 },
      { id: 2, n: "SURESH YADAV", c: "1", r: "", wg: 0 },
      { id: 3, n: "MAHESH SINGH", c: "2", r: "", wg: 0 }
    ],
    adv: [
      { id: 1, d: d(9), w: 1, t: "g", amt: 5000, note: "CASH" },
      { id: 2, d: d(7), w: 1, t: "n", amt: 2000, note: "NILL" },
      { id: 3, d: d(5), w: 2, t: "g", amt: 3000, note: "ADV" },
      { id: 4, d: d(2), w: 3, t: "g", amt: 7500, note: "CASH" }
    ],
    ex: [], inc: [], a: {}, u: [], s: [], mp: [], fa: [], nl: {}, t: {},
    m: {
      br: ["Shop 1 - Main", "Shop 2", "Shop 3", "Warehouse", "Head Office", "Online Store"],
      md: ["Cash", "UPI", "Bank Transfer", "Cheque", "Debit Card", "Credit Card", "Wallet", "On Credit"],
      cat: ["Rent & Lease", "Salary & Wages", "Utilities", "Purchase & Inventory", "Transport & Logistics", "Office & Admin", "Miscellaneous"],
      dep: ["Management", "Sales", "Purchase", "Accounts", "HR", "Operations"],
      gst: [0, 0.05, 0.12, 0.18, 0.28],
      src: ["Retail Sales", "Wholesale Sales", "Online Sales", "Service Income", "Other Income"],
      sub: {}
    },
    bud: { cat: {}, mgr: {} }, opt: { pw: 0 }, nx: 1, ni: 1
  };
}


module.exports = { demoSeed };
