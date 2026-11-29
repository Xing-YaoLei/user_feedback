/** Shared payload fixtures for the protocol tests. */

export const color = { r: 255, g: 0, b: 128 };

export const deepCombo = {
  id: "order-42",
  lines: [{ sku: "A", qty: 2 }, { sku: "B", qty: 1 }],
  meta: { tags: ["red", "hot"], when: new Date(0) },
  total: 12.5,
  big: 9007199254740993n,
};

export const altValue = { r: 0, g: 255, b: 0 };
