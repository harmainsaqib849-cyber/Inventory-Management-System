require("dotenv").config({ path: require("path").join(__dirname, "..", ".env") });
const { MongoClient } = require("mongodb");

const client = new MongoClient(process.env.MONGO_URI || "mongodb://127.0.0.1:27017");
const getDb = () => client.db(process.env.DB_NAME || "inventory");

// Only these product categories are allowed
const CATEGORIES = ["Electronics", "Grocery", "Stationery", "Clothing", "Furniture"];

async function connect() {
  await client.connect();
  return getDb();
}

module.exports = { connect, client, getDb, CATEGORIES };
