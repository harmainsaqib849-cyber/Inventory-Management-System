// server.js - Express API. Comments above each route say which MongoDB feature it shows.
// Security and scalability measures are marked with SECURITY and SCALABILITY.
require("dotenv").config({ path: require("path").join(__dirname, "..", ".env") });   // .env lives in the project root
const express = require("express");
const helmet = require("helmet");
const compression = require("compression");
const rateLimit = require("express-rate-limit");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const { ObjectId } = require("mongodb");
const { connect, client, getDb, CATEGORIES } = require("../database/db");

const app = express();
let products, orders, users;

// SECURITY: the token secret must come from .env; warn (or stop in production) if it is weak
const weakSecret = !process.env.JWT_SECRET || ["inventory_secret_key", "change_this_secret"].includes(process.env.JWT_SECRET);
if (weakSecret && process.env.NODE_ENV === "production") { console.error("Set a strong JWT_SECRET in .env"); process.exit(1); }
if (weakSecret) console.warn("WARNING: weak JWT_SECRET. Use a long random value before real use.");
const SECRET = process.env.JWT_SECRET || "dev_only_secret";
const DUMMY_HASH = bcrypt.hashSync("not-a-real-password", 10);   // keeps login timing equal for unknown users

// SECURITY: secure HTTP headers (CSP, no X-Powered-By, clickjacking protection, ...)
app.use(helmet({ contentSecurityPolicy: { useDefaults: true, directives: { "upgrade-insecure-requests": null } } }));
app.use(compression());                              // SCALABILITY: smaller responses
app.use(express.json({ limit: "10kb" }));            // SECURITY: reject huge request bodies
app.use(express.static(require("path").join(__dirname, "..", "frontend")));

// SECURITY: rate limiting (general API limit + strict limit on login to stop password guessing)
app.use("/api/", rateLimit({ windowMs: 60 * 1000, limit: 300, standardHeaders: true, legacyHeaders: false, message: { error: "Too many requests. Please slow down." } }));
const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, skipSuccessfulRequests: true, standardHeaders: true, legacyHeaders: false,
  message: { error: "Too many failed logins. Try again in 15 minutes." } });

// ---------- helpers ----------
// SECURITY: NoSQL injection protection - only plain strings are accepted from the client
const str = (v) => (typeof v === "string" ? v : "");
const fail = (msg, status = 400) => Object.assign(new Error(msg), { expose: true, status });
const oid = (v) => { if (!/^[0-9a-f]{24}$/i.test(str(v))) throw fail("Invalid id"); return new ObjectId(v); };

// FEATURE 7 - Access control: checks the login token and the user's role
const auth = (roles) => (req, res, next) => {
  try {
    req.user = jwt.verify((req.headers.authorization || "").replace("Bearer ", ""), SECRET, { algorithms: ["HS256"] });
  } catch (e) {
    return res.status(401).json({ error: "Please log in first" });
  }
  if (roles && !roles.includes(req.user.role)) return res.status(403).json({ error: "You do not have permission for this action" });
  next();
};

// SECURITY: unexpected errors are logged on the server but never shown to the client
const wrap = (fn) => (req, res) =>
  fn(req, res).catch((e) => {
    if (e.code === 121) return res.status(400).json({ error: "Validation failed: the product breaks the schema rules (check name, category, price and quantity)", code: 121 });
    if (e.code === 11000) return res.status(400).json({ error: "This SKU already exists (unique index)" });
    if (e.expose) return res.status(e.status || 400).json({ error: e.message });
    if (/replica set|Transaction numbers/i.test(e.message)) return res.status(500).json({ error: "Transactions need a MongoDB replica set (use Atlas)" });
    console.error(e);
    res.status(500).json({ error: "Something went wrong on the server" });
  });

const ADMIN = ["admin"];

// SCALABILITY: the dashboard numbers are cached for 30 seconds and cleared whenever stock changes
let statsCache = { t: 0, v: null };
const bust = () => (statsCache.t = 0);

app.get("/api/health", async (req, res) => {          // used by monitoring / load balancers
  try { await getDb().command({ ping: 1 }); res.json({ status: "ok" }); } catch (e) { res.status(503).json({ status: "down" }); }
});

// ---------- login ----------
app.post("/api/login", loginLimiter, wrap(async (req, res) => {
  const username = str(req.body.username).trim().toLowerCase(), password = str(req.body.password);
  const u = username ? await users.findOne({ username }) : null;
  const ok = await bcrypt.compare(password, u ? u.password : DUMMY_HASH);
  if (!u || !ok) return res.status(401).json({ error: "Wrong username or password" });
  const token = jwt.sign({ id: u._id.toString(), username: u.username, role: u.role }, SECRET, { expiresIn: "8h", algorithm: "HS256" });
  res.json({ token, username: u.username, role: u.role });
}));

// ---------- products ----------
// FEATURE 8 - Pagination and projection.
// SCALABILITY: default sort uses range-based (cursor) pagination, so page 400 is as fast as page 1.
// Other sorts use skip/limit.
app.get("/api/products", auth(), wrap(async (req, res) => {
  const page = Math.max(parseInt(req.query.page) || 1, 1);
  const limit = Math.min(parseInt(req.query.limit) || 20, 100);
  const filter = {};
  const category = str(req.query.category), search = str(req.query.search).slice(0, 50);
  if (category) filter.category = category;
  if (search) filter.name = { $regex: search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };
  if (req.query.low === "1") filter.quantity = { $lt: 20 };

  // Sorting: only known fields are allowed (never trust the client)
  const sortField = { name: "name", category: "category", price: "price", quantity: "quantity" }[req.query.sort] || "_id";
  const sortDir = req.query.dir === "desc" ? -1 : 1;

  // SCALABILITY: with no filter the total comes from collection metadata instead of a full count
  const total = Object.keys(filter).length ? await products.countDocuments(filter) : await products.estimatedDocumentCount();

  const after = str(req.query.after);
  const useCursor = sortField === "_id" && sortDir === 1 && /^[0-9a-f]{24}$/i.test(after);
  if (useCursor) filter._id = { $gt: new ObjectId(after) };

  const data = await products
    .find(filter, { projection: { name: 1, sku: 1, category: 1, price: 1, quantity: 1 } })
    .sort({ [sortField]: sortDir, _id: 1 }).skip(useCursor ? 0 : (page - 1) * limit).limit(limit).toArray();
  res.json({ data, total, page, pages: Math.ceil(total / limit), next: data.length ? String(data[data.length - 1]._id) : null });
}));

app.get("/api/categories", auth(), wrap(async (req, res) => res.json(CATEGORIES)));

app.post("/api/products", auth(ADMIN), wrap(async (req, res) => {
  const b = req.body;
  // Category validation: only the allowed categories are accepted (capital/small letters do not matter)
  const typed = str(b.category).trim().toLowerCase();
  const category = CATEGORIES.find((c) => c.toLowerCase() === typed);
  if (!category) throw fail(`Invalid category. Choose one of: ${CATEGORIES.join(", ")}`);
  await products.insertOne({ name: str(b.name).trim(), sku: str(b.sku).trim(), category,
    supplier: str(b.supplier).trim(), price: Number(b.price), quantity: Number(b.quantity) });
  bust();
  res.json({ message: "Product added" });
}));

app.put("/api/products/:id", auth(ADMIN), wrap(async (req, res) => {
  await products.updateOne({ _id: oid(req.params.id) }, { $set: { price: Number(req.body.price), quantity: Number(req.body.quantity) } });
  bust();
  res.json({ message: "Product updated" });
}));

app.delete("/api/products/:id", auth(ADMIN), wrap(async (req, res) => {
  await products.deleteOne({ _id: oid(req.params.id) });
  bust();
  res.json({ message: "Product deleted" });
}));

// ---------- orders ----------
// FEATURE 5 - Transaction: create the order and reduce stock together, or not at all
// FEATURE 6 - Concurrency: stock is reduced with an atomic $inc that only matches if quantity >= qty
async function placeOrder(userId, items) {
  if (!Array.isArray(items) || !items.length) throw fail("Your cart is empty");
  if (items.length > 20) throw fail("An order can have at most 20 items");
  const session = client.startSession();
  let order;
  try {
    await session.withTransaction(async () => {
      const lines = [];
      let total = 0;
      for (const it of items) {
        const qty = Number(it.qty);
        if (!Number.isInteger(qty) || qty < 1 || qty > 1000) throw fail("Quantity must be a whole number from 1 to 1000");
        const p = await products.findOneAndUpdate(
          { _id: oid(it.productId), quantity: { $gte: qty } },   // only if enough stock
          { $inc: { quantity: -qty } },
          { session, returnDocument: "before" }
        );
        if (!p) throw fail("Not enough stock (or product missing). The whole order was rolled back.");
        lines.push({ productId: p._id, name: p.name, qty, price: p.price });
        total += qty * p.price;
      }
      order = { userId: oid(userId), items: lines, total, createdAt: new Date() };
      await orders.insertOne(order, { session });
    });
  } finally {
    await session.endSession();
    bust();
  }
  return order;
}

app.post("/api/orders", auth(["user"]), wrap(async (req, res) => {
  const order = await placeOrder(req.user.id, req.body.items);
  res.json({ message: "Order placed", total: order.total });
}));

app.get("/api/orders", auth(), wrap(async (req, res) => {
  const filter = req.user.role === "admin" ? {} : { userId: oid(req.user.id) };
  res.json(await orders.find(filter).sort({ createdAt: -1 }).limit(20).toArray());
}));

// ---------- reports ----------
// FEATURE 4 - Aggregation pipelines ($match, $group, $sort, $lookup)
app.get("/api/stats", auth(), wrap(async (req, res) => {
  if (statsCache.v && Date.now() - statsCache.t < 30000) return res.json(statsCache.v);
  const [s] = await products.aggregate([
    { $group: { _id: null, products: { $sum: 1 }, units: { $sum: "$quantity" },
      value: { $sum: { $multiply: ["$price", "$quantity"] } }, low: { $sum: { $cond: [{ $lt: ["$quantity", 20] }, 1, 0] } } } }
  ]).toArray();
  statsCache = { t: Date.now(), v: s || { products: 0, units: 0, value: 0, low: 0 } };
  res.json(statsCache.v);
}));

app.get("/api/reports/stock", auth(ADMIN), wrap(async (req, res) => {
  res.json(await products.aggregate([
    { $match: { quantity: { $gte: 0 } } },
    { $group: { _id: "$category", products: { $sum: 1 }, totalQty: { $sum: "$quantity" }, stockValue: { $sum: { $multiply: ["$price", "$quantity"] } } } },
    { $sort: { stockValue: -1 } }
  ]).toArray());
}));

app.get("/api/reports/top", auth(ADMIN), wrap(async (req, res) => {
  res.json(await orders.aggregate([
    { $unwind: "$items" },
    { $group: { _id: "$items.productId", sold: { $sum: "$items.qty" } } },
    { $sort: { sold: -1 } },
    { $limit: 5 },
    { $lookup: { from: "products", localField: "_id", foreignField: "_id", as: "p" } },
    { $unwind: "$p" },
    { $project: { _id: 0, name: "$p.name", category: "$p.category", sold: 1 } }
  ]).toArray());
}));

// ---------- demo routes (Admin only - click the buttons in the Demo tab during the viva) ----------
// Demo 1 - an invalid insert is rejected by the $jsonSchema validator
app.post("/api/demo/validation", auth(ADMIN), wrap(async (req, res) => {
  const bad = { name: "X", sku: "BAD-1", category: "Test", supplier: "Test", price: -50, quantity: "abc" };
  try {
    await products.insertOne(bad);
    res.json({ tried: bad, result: "Inserted (this should not happen)" });
  } catch (e) {
    res.json({ tried: bad, result: "REJECTED by the $jsonSchema validator", errorCode: e.code, message: e.message });
  }
}));

// Demo 2 - explain("executionStats") before and after adding an index
app.post("/api/demo/explain", auth(ADMIN), wrap(async (req, res) => {
  const query = { supplier: "Supplier 7" };
  const pick = (e) => ({
    plan: JSON.stringify(e.queryPlanner.winningPlan).includes("IXSCAN") ? "IXSCAN (index used)" : "COLLSCAN (full collection scan)",
    totalDocsExamined: e.executionStats.totalDocsExamined,
    nReturned: e.executionStats.nReturned,
    executionTimeMillis: e.executionStats.executionTimeMillis
  });
  try { await products.dropIndex("supplier_1"); } catch (e) {}
  const before = pick(await products.find(query).explain("executionStats"));
  await products.createIndex({ supplier: 1 });
  const after = pick(await products.find(query).explain("executionStats"));
  res.json({ query, beforeIndex: before, afterIndex: after });
}));

// Demo 3 - two users try to buy the last item at the same moment
app.post("/api/demo/concurrency", auth(ADMIN), wrap(async (req, res) => {
  await products.updateOne({ sku: "DEMO-LAST" },
    { $set: { name: "Last Item Demo", category: "Electronics", supplier: "Demo", price: 100, quantity: 1 } }, { upsert: true });
  const p = await products.findOne({ sku: "DEMO-LAST" });
  const buy = () => products.updateOne({ _id: p._id, quantity: { $gte: 1 } }, { $inc: { quantity: -1 } });
  const [a, b] = await Promise.all([buy(), buy()]);   // both run at the same time
  const final = await products.findOne({ _id: p._id });
  bust();
  res.json({
    stockBefore: 1,
    userA: a.modifiedCount === 1 ? "SUCCESS - got the item" : "FAILED - out of stock",
    userB: b.modifiedCount === 1 ? "SUCCESS - got the item" : "FAILED - out of stock",
    stockAfter: final.quantity,
    note: "Only one user gets the item and stock never goes below zero"
  });
}));

// Demo 4 - transaction rollback: the second item fails, so the first item's stock change is undone
app.post("/api/demo/rollback", auth(ADMIN), wrap(async (req, res) => {
  const p1 = await products.findOne({ quantity: { $gte: 5 }, sku: { $ne: "DEMO-LAST" } });
  const p2 = await products.findOne({ _id: { $ne: p1._id }, sku: { $ne: "DEMO-LAST" } });
  const before = (await products.findOne({ _id: p1._id })).quantity;
  let error = null;
  try {
    await placeOrder(req.user.id, [{ productId: p1._id.toString(), qty: 2 }, { productId: p2._id.toString(), qty: 999 }]);
  } catch (e) {
    if (!e.expose) throw e;   // e.g. no replica set: report it instead of claiming a rollback
    error = e.message;
  }
  const after = (await products.findOne({ _id: p1._id })).quantity;
  res.json({ product: p1.name, stockBefore: before, orderError: error, stockAfter: after,
    result: before === after ? "ROLLBACK worked - stock is unchanged" : "Rollback did not happen" });
}));

// Unknown API routes and bad JSON get a clean JSON answer
app.use("/api", (req, res) => res.status(404).json({ error: "Not found" }));
app.use((err, req, res, next) => res.status(400).json({ error: "Invalid request" }));

// ---------- start ----------
connect().then((db) => {
  products = db.collection("products"); orders = db.collection("orders"); users = db.collection("users");
  const server = app.listen(process.env.PORT || 3000, () => console.log(`Server running at http://localhost:${process.env.PORT || 3000}`));
  const shutdown = async () => { server.close(); await client.close(); process.exit(0); };   // graceful shutdown
  process.on("SIGINT", shutdown); process.on("SIGTERM", shutdown);
}).catch((e) => { console.error("Could not connect to MongoDB:", e.message); process.exit(1); });
