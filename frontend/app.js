const $ = (s) => document.querySelector(s);
const $$ = (s) => document.querySelectorAll(s);
const esc = (v) => String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const money = (n) => "Rs " + Number(n).toLocaleString();
let me = null, page = 1, after = "", nextCursor = "", rows = [], cart = [], editId = "", productRequest = 0;

function show(text, isError) {
  $("#msg").textContent = text;
  $("#msg").className = isError ? "error" : "";
  clearTimeout(show.timer);
  show.timer = setTimeout(() => ($("#msg").textContent = ""), 4000);
}

// the login is kept for this browser tab, so a refresh does not log you out
const save = () => { try { sessionStorage.setItem("me", JSON.stringify(me)); } catch (e) {} };
const forget = () => { try { sessionStorage.removeItem("me"); } catch (e) {} };

async function api(url, method = "GET", body) {
  let res, data;
  try {
    res = await fetch("/api" + url, {
      method,
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + (me ? me.token : "") },
      body: body ? JSON.stringify(body) : undefined
    });
    data = await res.json();
  } catch (e) {
    show("Cannot reach the server. Is it running?", true);
    throw e;
  }
  if (!res.ok) {
    if (res.status === 401 && me) { forget(); location.reload(); }
    show(data.error || "Request failed", true);
    throw new Error(data.error);
  }
  return data;
}

const table = (heads, lines) => lines.length
  ? `<table><thead><tr>${heads.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${lines.map((l) => `<tr>${l.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table>`
  : '<p class="muted">Nothing to show yet.</p>';

const badge = (q) => q === 0 ? '<span class="badge out">Out of stock</span>'
  : `<span class="badge ${q < 20 ? "low" : ""}">${q}${q < 20 ? " low" : ""}</span>`;

async function loadDashboard() {
  const s = await api("/stats");
  $("#stats").innerHTML = [["Products", s.products.toLocaleString()], ["Total units", s.units.toLocaleString()],
    ["Stock value", money(s.value)], ["Low stock items", s.low.toLocaleString()]]
    .map(([k, v]) => `<div class="card stat"><span class="muted">${k}</span><b>${v}</b></div>`).join("");
  if (me.role !== "admin") return;
  const stock = await api("/reports/stock");
  const max = Math.max(1, ...stock.map((r) => r.stockValue));
  $("#stockReport").innerHTML = table(["Category", "Products", "Units", "Value", ""],
    stock.map((r) => [esc(r._id), r.products, r.totalQty.toLocaleString(), money(r.stockValue),
      `<div class="bar"><i style="width:${(r.stockValue / max) * 100}%"></i></div>`]));
  const top = await api("/reports/top");
  $("#topReport").innerHTML = table(["Product", "Category", "Sold"], top.map((r) => [esc(r.name), esc(r.category), r.sold]));
}

async function loadProducts() {
  const request = ++productRequest;
  const q = new URLSearchParams(new FormData($("#filters")));
  q.set("page", page);
  if (after) q.set("after", after);
  const r = await api("/products?" + q);
  if (request !== productRequest) return;   // ignore an older, slower answer
  if (!r.data.length && page > 1) { page--; after = ""; return loadProducts(); }
  rows = r.data;
  nextCursor = q.get("sort") || q.get("dir") === "desc" ? "" : r.next;
  $("#productTable").innerHTML = table(["Name", "SKU", "Category", "Price", "Stock", "Action"], rows.map((p, i) => [
    esc(p.name), esc(p.sku), esc(p.category), money(p.price), badge(p.quantity),
    me.role === "admin"
      ? `<button class="small" data-act="edit" data-i="${i}">Edit</button> <button class="small danger" data-act="delete" data-i="${i}">Delete</button>`
      : `<button class="small" data-act="cart" data-i="${i}" ${p.quantity ? "" : "disabled"}>Add to cart</button>`
  ]));
  $("#pageInfo").textContent = `Page ${r.page} of ${r.pages || 1} (${r.total.toLocaleString()} products)`;
  $("#prev").disabled = page <= 1;
  $("#next").disabled = page >= r.pages;
}

let categories = [];

// shows an error on the Category box if the typed value is not in the list
function checkCategory() {
  const input = $("#addForm [name=category]");
  const typed = input.value.trim().toLowerCase();
  const ok = !typed || categories.some((c) => c.toLowerCase() === typed);
  input.setCustomValidity(ok ? "" : `Invalid category. Choose one of: ${categories.join(", ")}`);
  return ok;
}

async function loadCategories() {
  const list = (categories = await api("/categories"));
  const select = $("#filters [name=category]"), chosen = select.value;
  select.innerHTML = '<option value="">All categories</option>' + list.map((c) => `<option>${esc(c)}</option>`).join("");
  select.value = chosen;
  $("#categoryList").innerHTML = list.map((c) => `<option value="${esc(c)}">`).join("");
}

async function loadOrders() {
  const list = await api("/orders");
  $("#orderTable").innerHTML = table(["Date", "Items", "Total"], list.map((o) => [new Date(o.createdAt).toLocaleString(),
    o.items.map((i) => `${esc(i.name)} x ${i.qty}`).join("<br>"), money(o.total)]));
}

function drawCart() {
  $("#cart").innerHTML = cart.length
    ? cart.map((c, i) => `<div class="cartline"><span>${esc(c.name)}<br><small class="muted">${money(c.price)}</small></span>
        <span class="row"><button class="small" data-step="-1" data-i="${i}">-</button><b>${c.qty}</b><button class="small" data-step="1" data-i="${i}">+</button></span></div>`).join("") +
      `<div class="total"><span>Total</span><span>${money(cart.reduce((t, c) => t + c.price * c.qty, 0))}</span></div>`
    : '<p class="muted">Cart is empty.</p>';
  $("#order").disabled = !cart.length;
}

function changeQty(item, step) {
  const qty = item.qty + step;
  if (qty > Math.min(item.stock, 1000)) return show("No more stock available", true);
  item.qty = qty;
  if (qty < 1) cart.splice(cart.indexOf(item), 1);
  drawCart();
}

function openTab(name) {
  $$("section").forEach((s) => (s.hidden = s.id !== name));
  $$("[data-tab]").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
  if (name === "dashboard") loadDashboard();
  if (name === "products") loadProducts();
  if (name === "orders") loadOrders();
}

function start() {
  $("#loginPage").hidden = true;
  $("#app").hidden = false;
  $("#who").textContent = `${me.username} (${me.role})`;
  $$(".admin").forEach((e) => e.classList.toggle("hide", me.role !== "admin"));
  $$(".user").forEach((e) => e.classList.toggle("hide", me.role !== "user"));
  drawCart();
  loadCategories();
  openTab("dashboard");
}

$("#login").addEventListener("submit", async (e) => {
  e.preventDefault();
  me = await api("/login", "POST", Object.fromEntries(new FormData(e.target)));
  save();
  start();
});
$("#logout").addEventListener("click", () => { forget(); location.reload(); });
$$("[data-tab]").forEach((b) => b.addEventListener("click", () => openTab(b.dataset.tab)));

// filters apply by themselves
const applyFilters = () => { page = 1; after = ""; loadProducts(); };
let typing;
$("#filters").addEventListener("input", () => { clearTimeout(typing); typing = setTimeout(applyFilters, 350); });
$("#filters").addEventListener("submit", (e) => { e.preventDefault(); applyFilters(); });
$("#filters").addEventListener("reset", () => setTimeout(applyFilters));
$("#next").addEventListener("click", () => { page++; after = nextCursor; loadProducts(); });
$("#prev").addEventListener("click", () => { page--; after = ""; loadProducts(); });

$("#addForm [name=category]").addEventListener("input", checkCategory);
$("#addForm [name=category]").addEventListener("change", () => {
  if (!checkCategory()) {
    show($("#addForm [name=category]").validationMessage, true);
    $("#addForm [name=category]").reportValidity();
  }
});

$("#addForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  await api("/products", "POST", Object.fromEntries(new FormData(e.target)));
  show("Product added");
  e.target.reset();
  loadProducts();
  loadCategories();
});

$("#productTable").addEventListener("click", async (e) => {
  const act = e.target.dataset.act;
  if (!act) return;
  const p = rows[e.target.dataset.i];
  if (act === "cart") {
    const item = cart.find((c) => c.productId === p._id);
    if (item) return changeQty(item, 1);
    if (cart.length >= 20) return show("An order can have at most 20 items", true);
    cart.push({ productId: p._id, name: p.name, price: p.price, stock: p.quantity, qty: 1 });
    show("Added to cart");
    return drawCart();
  }
  if (act === "edit") {
    editId = p._id;
    $("#editName").textContent = p.name;
    $("#editForm").price.value = p.price;
    $("#editForm").quantity.value = p.quantity;
    return $("#editDialog").showModal();
  }
  if (!confirm(`Delete ${p.name}?`)) return;
  await api("/products/" + p._id, "DELETE");
  show("Product deleted");
  loadProducts();
  loadCategories();
});

$("#editCancel").addEventListener("click", () => $("#editDialog").close());
$("#editForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  await api("/products/" + editId, "PUT", Object.fromEntries(new FormData(e.target)));
  $("#editDialog").close();
  show("Product updated");
  loadProducts();
});

$("#cart").addEventListener("click", (e) => {
  if (e.target.dataset.step) changeQty(cart[e.target.dataset.i], Number(e.target.dataset.step));
});

$("#order").addEventListener("click", async () => {
  $("#order").disabled = true;   // stops a double order
  try {
    const r = await api("/orders", "POST", { items: cart });
    show(`Order placed. Total: ${money(r.total)}`);
    cart = [];
    loadProducts();
  } finally {
    drawCart();
  }
});

$$("[data-demo]").forEach((b) => b.addEventListener("click", async () => {
  $$("[data-demo]").forEach((x) => x.classList.toggle("active", x === b));
  $("#demoOutput").textContent = "Running...";
  try {
    $("#demoOutput").textContent = JSON.stringify(await api("/demo/" + b.dataset.demo, "POST"), null, 2);
  } catch (e) {
    $("#demoOutput").textContent = e.message;
  }
}));

try { me = JSON.parse(sessionStorage.getItem("me")); } catch (e) {}
if (me) start();
