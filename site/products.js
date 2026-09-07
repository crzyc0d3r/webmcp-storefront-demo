// Product catalog shared by the browser app and by agent/storefront.py.
// Keep the array literal valid JSON: the Python side slices from the first
// opening bracket to the last closing bracket and parses it with json.loads.
window.STOREFRONT_PRODUCTS = [
  {"id": "sku-1001", "name": "Trail Running Shoes", "price": 89.0, "category": "footwear", "stock": 12},
  {"id": "sku-1002", "name": "Merino Base Layer", "price": 65.0, "category": "apparel", "stock": 30},
  {"id": "sku-1003", "name": "Carbon Trekking Poles", "price": 120.0, "category": "gear", "stock": 8},
  {"id": "sku-1004", "name": "1L Insulated Bottle", "price": 32.5, "category": "gear", "stock": 50},
  {"id": "sku-1005", "name": "Headlamp 400 lm", "price": 45.0, "category": "gear", "stock": 0},
  {"id": "sku-1006", "name": "Packable Rain Shell", "price": 110.0, "category": "apparel", "stock": 15}
];
