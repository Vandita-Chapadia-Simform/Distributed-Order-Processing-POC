/** Unit price in cents by SKU. A static seed table, owned by order-service. */
export type Catalogue = Readonly<Record<string, number>>;

export const seedCatalogue: Catalogue = {
  'SKU-WIDGET': 1999,
  'SKU-GADGET': 4999,
  'SKU-RARE': 9900, // low stock in inventory
  'SKU-SOLDOUT': 500, // zero stock in inventory
};
