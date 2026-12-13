// WARNING: drops and recreates the products, users and orders collections
const bcrypt = require("bcryptjs");
const { connect, client, CATEGORIES } = require("./db");

async function seed() {
  const db = await connect();
  for (const name of ["products", "users", "orders"]) {
    await db.collection(name).drop().catch(() => {});
  }

  // Feature 1: validation
  const text = { bsonType: "string", minLength: 1 };
  await db.createCollection("products", { validator: { $jsonSchema: {
    bsonType: "object",
    required: ["name", "sku", "category", "supplier", "price", "quantity"],
    properties: {
      name: { bsonType: "string", minLength: 2 },
      sku: text, category: { enum: CATEGORIES }, supplier: text,
      price: { bsonType: "number", minimum: 0 },
      quantity: { bsonType: ["int", "long"], minimum: 0 }
    }
  } } });
  await db.createCollection("orders");

  // Feature 2: unique and compound indexes
  await db.collection("products").createIndex({ sku: 1 }, { unique: true });
  await db.collection("products").createIndex({ category: 1, price: 1 });
  await db.collection("orders").createIndex({ userId: 1, createdAt: -1 });
  await db.collection("users").createIndex({ username: 1 }, { unique: true });

  // Feature 7: two roles
  await db.collection("users").insertMany([
    { username: "admin", password: await bcrypt.hash("admin123", 10), role: "admin" },
    { username: "user", password: await bcrypt.hash("user123", 10), role: "user" }
  ]);

  // Feature 8: 10,000 products
  const products = [];
  for (let i = 1; i <= 10000; i++) {
    const category = CATEGORIES[i % CATEGORIES.length];
    products.push({
      name: `${category} Item ${i}`, sku: `SKU-${i}`, category,
      supplier: `Supplier ${(i % 50) + 1}`,
      price: 50 + Math.floor(Math.random() * 4950),
      quantity: Math.floor(Math.random() * 500)
    });
  }
  await db.collection("products").insertMany(products);
  console.log("Seed complete: 10000 products, 2 users");
}

seed().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => client.close());
