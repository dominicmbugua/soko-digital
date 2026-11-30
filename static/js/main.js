/* Soko Digital front-end (listings, filter chips, sell form).
   Loaded on every page; each feature starts only if its elements exist on that page.
   Talks to the Django JSON API. The server decides every price, fee and status. */

// ---------- Data handed over by Django ({{ boot|json_script }}); absent on info pages ----------
const bootEl = document.getElementById("boot-data");
const boot = bootEl ? JSON.parse(bootEl.textContent) : { produce: [], config: {}, urls: {} };
const PRODUCE = boot.produce;                    // [{id, name, photo, ref:[min,max]}]
const produceById = (id) => PRODUCE.find(p => p.id === id);

// ---------- Helpers ----------
const $ = (id) => document.getElementById(id);
const esc = Soko.esc;
const art = (slug, cls = "") => {
  const p = produceById(slug);
  return p && p.photo
    ? `<img class="pa photo ${cls}" src="${esc(p.photo)}" alt="" loading="lazy" decoding="async">`
    : `<svg class="pa ${cls}" aria-hidden="true" focusable="false"><use href="#p-${p && p.art === false ? "_default" : esc(slug)}"/></svg>`;
};
const icon = (name) => `<svg class="i" aria-hidden="true" focusable="false"><use href="#i-${name}"/></svg>`;
const initials = (name) => String(name).split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0].toUpperCase()).join("");

// ---------- Listings ----------
let listingsCache = [];
let currentFilter = "all";

function setFilter(slug) {
  currentFilter = slug === "all" || produceById(slug) ? slug : "all";
  document.querySelectorAll("#chips .chip-btn").forEach(b => {
    const on = b.dataset.filter === currentFilter;
    b.classList.toggle("on", on);
    b.setAttribute("aria-pressed", on);
  });
  renderListings();
}

async function renderListings(newId) {
  const grid = $("listings");
  if (!grid) return;
  const canBuy = !boot.user || boot.user.role === "buyer";            // farmers and staff only look
  const limit = Number(grid.dataset.limit) || 0;                       // home page shows just a few
  const colClass = grid.dataset.cols || "col-md-6 col-lg-4 col-xxl-3";
  const res = await Soko.request("GET", "/api/listings/");
  if (!res.ok) { Soko.toast(res.error); return; }
  listingsCache = res.data;
  let items = listingsCache.filter(l => currentFilter === "all" || l.produce === currentFilter);
  const total = items.length;
  if (limit) items = items.slice(0, limit);
  if ($("count")) $("count").textContent = total + (total === 1 ? " listing" : " listings") + " from farmers on the Molo, Nakuru and Nairobi route";
  grid.innerHTML = items.length ? items.map((l, idx) => {
    const p = produceById(l.produce);
    const soldOut = l.qty < 1;
    const cover = l.photos && l.photos[0];
    const start = Math.min(10, l.qty);
    return `<div class="${colClass} wow fadeInUp" data-wow-delay="${((idx % 4) * 0.12 + 0.05).toFixed(2)}s">
      <article class="listing h-100 ${l.id === newId ? "is-new" : ""}" data-p="${esc(l.produce)}" data-id="${l.id}">
        <div class="listing-top ${cover || p.photo ? "has-photo" : ""}">
          ${cover ? `<img class="pa photo lg" src="${esc(cover.thumb)}" alt="${esc(p.name)} from ${esc(l.farmer)}" loading="lazy" decoding="async">` : art(l.produce, "lg")}
          ${cover ? `<button type="button" class="gal-open" aria-label="View ${l.photos.length} photo${l.photos.length === 1 ? "" : "s"} of ${esc(p.name)}"></button>` : ""}
          ${l.photos && l.photos.length > 1 ? `<span class="gal-count" aria-hidden="true">${l.photos.length} photos</span>` : ""}
          <span class="grade" title="Grade as stated by the farmer">Grade ${esc(l.grade)}</span>
        </div>
        <div class="listing-body">
          <h3>${esc(p.name)}</h3>
          <p class="price">KES ${l.price}<small> per kg</small></p>
          ${p.ref ? `<p class="ref">Usual range ${p.ref[0]}–${p.ref[1]}</p>` : `<p class="ref">New product</p>`}
          <div class="seller">
            <span class="av" aria-hidden="true">${esc(initials(l.farmer))}</span>
            <div><b>${esc(l.farmer)}</b><span>${icon("map-pin")}${esc(l.location)} · ${l.qty.toLocaleString("en-KE")} kg available</span></div>
          </div>
          ${soldOut ? `<button class="btn btn-primary w-100 mt-auto" disabled>Sold out</button>` : !canBuy ? "" : `
          <div class="buy-row">
            <div class="qty-pick">
              <button type="button" class="qbtn" data-d="-5" aria-label="Less">${icon("minus")}</button>
              <input type="number" inputmode="numeric" class="qin" min="1" max="${l.qty}" value="${start}" aria-label="Kilograms to order">
              <button type="button" class="qbtn" data-d="5" aria-label="More">${icon("plus")}</button><span>kg</span>
            </div>
            <button class="btn btn-primary add-btn">Add to cart</button>
          </div>`}
        </div>
      </article></div>`;
  }).join("") : `<p class="empty-note">No listings for this produce yet.${!boot.user || boot.user.role === "farmer" ? ` Farmers can add one from the <a href="${esc((boot.urls || {}).sell || "/sell/")}">Sell produce</a> page.` : " Check back soon."}</p>`;
  if (window.Wow) Wow.refresh();
}

// ---------- Photo gallery (buyers page through a listing's photos) ----------
const Gallery = (() => {
  let box, img, cap, listing, idx = 0, opener, touchX = null;

  function build() {
    box = document.createElement("div");
    box.className = "lb";
    box.hidden = true;
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-modal", "true");
    box.setAttribute("aria-label", "Photos of this produce");
    box.innerHTML = `
      <button type="button" class="lb-close" aria-label="Close photos">&times;</button>
      <button type="button" class="lb-nav lb-prev" aria-label="Previous photo">&#8249;</button>
      <figure class="lb-stage"><img alt=""><figcaption></figcaption></figure>
      <button type="button" class="lb-nav lb-next" aria-label="Next photo">&#8250;</button>`;
    document.body.appendChild(box);
    img = box.querySelector("img");
    cap = box.querySelector("figcaption");
    box.querySelector(".lb-close").addEventListener("click", close);
    box.querySelector(".lb-prev").addEventListener("click", () => step(-1));
    box.querySelector(".lb-next").addEventListener("click", () => step(1));
    box.addEventListener("click", (e) => { if (e.target === box || e.target.classList.contains("lb-stage")) close(); });
    box.addEventListener("touchstart", (e) => { touchX = e.touches[0].clientX; }, { passive: true });
    box.addEventListener("touchend", (e) => {
      if (touchX === null) return;
      const dx = e.changedTouches[0].clientX - touchX;
      touchX = null;
      if (Math.abs(dx) > 50) step(dx < 0 ? 1 : -1);
    });
    document.addEventListener("keydown", (e) => {
      if (box.hidden) return;
      if (e.key === "Escape") close();
      else if (e.key === "ArrowLeft") step(-1);
      else if (e.key === "ArrowRight") step(1);
      else if (e.key === "Tab") {                       // keep focus inside the dialog
        const f = [...box.querySelectorAll("button")].filter(b => getComputedStyle(b).visibility !== "hidden");
        const first = f[0], last = f[f.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    });
  }

  function show() {
    const photos = listing.photos, p = photos[idx];
    img.src = p.url;
    img.alt = `${produceById(listing.produce).name} photo ${idx + 1} of ${photos.length}`;
    cap.innerHTML = `<b>${esc(produceById(listing.produce).name)}</b> · ${esc(listing.location)}`
      + `<small>Photo ${idx + 1} of ${photos.length} · Photos from the farmer</small>`;
    box.classList.toggle("single", photos.length < 2);
    [-1, 1].forEach(d => { if (photos.length > 1) new Image().src = photos[(idx + d + photos.length) % photos.length].url; });   // preload neighbours
  }

  function step(d) {
    const n = listing.photos.length;
    if (n < 2) return;
    idx = (idx + d + n) % n;
    show();
  }

  function open(l, from) {
    if (!l.photos || !l.photos.length) return;
    if (!box) build();
    listing = l; idx = 0; opener = from;
    show();
    box.hidden = false;
    document.body.style.overflow = "hidden";
    box.querySelector(".lb-close").focus();
  }

  function close() {
    box.hidden = true;
    img.removeAttribute("src");
    document.body.style.overflow = "";
    if (opener && document.contains(opener)) opener.focus();
  }

  return { open };
})();

// ---------- Sell form (only on the Sell page, for logged-in farmers) ----------
const OTHER = "__other__";
const isOther = () => $("s-produce").value === OTHER;

function updateHint() {
  const price = Number($("s-price").value);
  if (isOther()) {
    $("price-hint").textContent = "New product: we don't have a usual price range for it yet, so check what buyers pay for similar produce.";
    return;
  }
  const p = produceById($("s-produce").value);
  if (!p || !p.ref) { $("price-hint").textContent = ""; return; }
  let text = `Usual range for ${p.name.toLowerCase()}: KES ${p.ref[0]}–${p.ref[1]} per kg.`;
  if (price) {
    if (price > p.ref[1] * 1.15) text += " Your price is well above the range, so buyers may skip it.";
    else if (price < p.ref[0] * 0.85) text += " Your price is well below the range. You may be selling for less than you could.";
    else text += " Your price is within the usual range.";
  }
  $("price-hint").textContent = text;
}

function toggleCustom() {
  $("s-custom-wrap").hidden = !isOther();
  if (isOther()) $("s-custom").focus();
  updateHint();
}

// Photos chosen on the sell form: [{file, url}]. The first one becomes the cover.
const MAX_PHOTOS = 5;
let chosen = [];
let posting = false;                                   // blocks a second click while a listing is being saved

function renderPreviews() {
  const ul = $("s-previews");
  ul.innerHTML = chosen.map((c, i) => `
    <li class="pm-item">
      <img src="${esc(c.url)}" alt="Chosen photo ${i + 1}">
      ${i === 0 ? `<span class="pm-cover">Cover</span>` : ""}
      <div class="pm-actions">
        ${i > 0 ? `<button type="button" class="btn btn-sm btn-light" data-act="cover" data-i="${i}">Make cover</button>` : ""}
        <button type="button" class="btn btn-sm btn-light" data-act="remove" data-i="${i}" aria-label="Remove photo ${i + 1}">Remove</button>
      </div>
    </li>`).join("");
  $("s-photo-btn").classList.toggle("disabled", chosen.length >= MAX_PHOTOS);
}

function addPhotos(fileList) {
  const msg = $("sell-msg");
  const room = MAX_PHOTOS - chosen.length;
  const files = [...fileList];
  const images = files.filter(f => /^image\//.test(f.type));
  let note = "";
  if (images.length < files.length) note = "Some files were skipped because they are not photos. ";
  if (images.length > room) note += `You can add up to ${MAX_PHOTOS} photos. `;
  images.slice(0, Math.max(0, room)).forEach(f => chosen.push({ file: f, url: URL.createObjectURL(f) }));
  renderPreviews();
  msg.className = "ms-3 fw-semibold text-muted";
  msg.textContent = note.trim();
}

// Phone photos are often 5 to 12 MB. Shrinking them in the browser first makes the upload far quicker on mobile data.
async function shrink(file) {
  try {
    if (!/^image\/(jpeg|png|webp)$/.test(file.type) || !window.createImageBitmap) return file;
    const bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
    const scale = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
    const w = Math.round(bmp.width * scale), h = Math.round(bmp.height * scale);
    const canvas = document.createElement("canvas");
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, w, h);
    ctx.drawImage(bmp, 0, 0, w, h);
    if (bmp.close) bmp.close();
    const blob = await new Promise(res => canvas.toBlob(res, "image/jpeg", 0.85));
    return blob && blob.size < file.size ? new File([blob], "photo.jpg", { type: "image/jpeg" }) : file;
  } catch (_) {
    return file;                                        // the server accepts the original too
  }
}

async function uploadPhoto(listingId, file) {
  const fd = new FormData();
  fd.append("photo", file, file.name || "photo.jpg");
  try {
    const r = await fetch(`/api/listings/${listingId}/photos/`, {
      method: "POST", credentials: "same-origin", body: fd,
      headers: { "Accept": "application/json", "X-CSRFToken": document.querySelector('meta[name="csrf-token"]').content }
    });
    let data = null;
    try { data = await r.json(); } catch (_) { /* not JSON */ }
    return r.ok ? { ok: true } : { ok: false, error: (data && data.error) || "That photo could not be uploaded." };
  } catch (_) {
    return { ok: false, error: "Could not reach the server. Check your connection." };
  }
}

function clearPhotos() {
  chosen.forEach(c => URL.revokeObjectURL(c.url));
  chosen = [];
  $("s-photos").value = "";
  renderPreviews();
}

function setPosting(on, label) {
  posting = on;
  const btn = $("sell-btn");
  btn.disabled = on;
  btn.classList.toggle("is-loading", on);
  btn.setAttribute("aria-busy", on);
  btn.querySelector(".btn-label").textContent = on ? (label || "Posting…") : "Post listing";
}

function hideDuplicate() { $("dup-box").hidden = true; }

function showDuplicate(d) {
  $("dup-text").textContent =
    `You already have ${d.produce} (Grade ${d.grade}) in ${d.location}: ${d.qty.toLocaleString("en-KE")} kg at KES ${d.price} per kg. `
    + (d.samePrice ? "It is the same price, so you probably just want to add more kilograms to that listing."
                   : "Your new price is different. Add to that listing, or post this one separately if you want to sell some at a different price.");
  const edit = $("dup-edit"), post = $("dup-post");
  edit.href = d.editUrl;
  edit.className = "btn " + (d.samePrice ? "btn-primary" : "btn-outline-dark");
  post.className = "btn " + (d.samePrice ? "btn-outline-dark" : "btn-primary");
  $("dup-box").hidden = false;
  $("dup-box").scrollIntoView({ block: "nearest", behavior: "smooth" });
}

async function doSubmit(allowDuplicate) {
  if (posting) return;
  hideDuplicate();
  const body = {
    location: $("s-location").value.trim(),
    produce: $("s-produce").value, grade: $("s-grade").value,
    qty: Number($("s-qty").value), price: Number($("s-price").value)
  };
  if (allowDuplicate) body.allowDuplicate = true;
  const msg = $("sell-msg");
  const fail = (text) => { msg.className = "ms-3 fw-semibold text-danger"; msg.textContent = text; };
  if (isOther()) {
    body.produce = "";
    body.customProduce = $("s-custom").value.trim();
    if (!body.customProduce) { fail("Type the name of your produce."); $("s-custom").focus(); return; }
  }
  if (!body.location || !(body.qty >= 10) || !(body.price > 0)) {
    fail("Fill in every field. Quantity must be at least 10 kg.");
    return;
  }
  msg.className = "ms-3 fw-semibold text-muted";
  msg.textContent = "Saving your listing…";
  setPosting(true);
  const res = await Soko.request("POST", "/api/listings/", body);
  if (!res.ok) {
    setPosting(false);
    if (res.status === 409 && res.data && res.data.duplicate) { msg.textContent = ""; showDuplicate(res.data.duplicate); return; }
    fail(res.error);
    return;
  }

  const urls = boot.urls || {};
  const listing = res.data;

  // Photos go up one at a time so a bad one doesn't lose the rest.
  const problems = [];
  for (let i = 0; i < chosen.length; i++) {
    const label = `Uploading photo ${i + 1} of ${chosen.length}…`;
    setPosting(true, label);
    msg.className = "ms-3 fw-semibold text-muted";
    msg.textContent = label;
    const up = await uploadPhoto(listing.id, await shrink(chosen[i].file));
    if (!up.ok) problems.push(`Photo ${i + 1}: ${up.error}`);
  }

  const stay = $("s-another").checked;
  const editLink = `<a href="${esc(listing.editUrl)}">add them from Edit</a>`;
  if (!stay) {                                           // go to the farmer's own listings; button stays locked
    if (problems.length) {                               // don't whisk them away before they've read this
      setPosting(false);
      msg.className = "ms-3 fw-semibold text-warning-emphasis";
      msg.innerHTML = `Listing saved, but ${esc(problems.join(" "))} You can ${editLink}. `
        + `<a href="${esc(urls.myListings || "/dashboard/")}">Continue to your listings</a>`;
      $("sell-btn").disabled = true;                     // it is already posted; don't allow a second post
      return;
    }
    msg.className = "ms-3 fw-semibold text-success";
    msg.textContent = "Listing saved. Taking you to your listings…";
    window.location.href = urls.myListings || urls.dashboard || "/dashboard/";
    return;
  }

  const slug = listing.produce;
  if (listing.newProduce && !produceById(slug)) {        // let the farmer pick their new product next time
    PRODUCE.push({ id: slug, name: listing.produceName, photo: "", ref: null, art: false });
    const opt = new Option(listing.produceName, slug);
    $("s-produce").insertBefore(opt, $("s-produce").querySelector(`option[value="${OTHER}"]`));
  }
  setPosting(false);
  msg.className = "ms-3 fw-semibold " + (problems.length ? "text-warning-emphasis" : "text-success");
  msg.innerHTML = `${esc(listing.produceName)} listed.`
    + (problems.length ? ` ${esc(problems.join(" "))} You can ${editLink}.` : "")
    + ` Add your next one below, or <a href="${esc(urls.myListings || "/dashboard/")}">view your listings</a>.`;
  const keep = body.location;
  e_form().reset();
  clearPhotos();
  $("s-another").checked = true;                         // keep staying until they untick it
  $("s-location").value = keep;
  toggleCustom();
  $("s-produce").focus();
}

const e_form = () => $("sell-form");
function submitListing(e) { e.preventDefault(); doSubmit(false); }

// ---------- Init ----------
function init() {
  if ($("listings")) {
    const wanted = new URLSearchParams(location.search).get("produce");
    if ($("chips") && wanted && produceById(wanted)) setFilter(wanted); else renderListings();

    if ($("chips")) $("chips").addEventListener("click", (e) => {
      const b = e.target.closest(".chip-btn");
      if (b) setFilter(b.dataset.filter);
    });

    $("listings").addEventListener("click", async (e) => {
      const card = e.target.closest(".listing");
      if (!card) return;
      const gal = e.target.closest(".gal-open");
      if (gal) {
        const l = listingsCache.find(x => x.id === Number(card.dataset.id));
        if (l) Gallery.open(l, gal);
        return;
      }
      const input = card.querySelector(".qin");
      const q = e.target.closest(".qbtn");
      if (q) {
        const max = Number(input.max);
        input.value = Math.min(max, Math.max(1, (Number(input.value) || 1) + Number(q.dataset.d)));
        return;
      }
      const add = e.target.closest(".add-btn");
      if (add) {
        const l = listingsCache.find(x => x.id === Number(card.dataset.id));
        const qty = Math.min(l.qty, Math.max(1, Number(input.value) || 1));
        input.value = qty;
        add.disabled = true;
        await SokoCart.add(l.id, qty, card.querySelector(".listing-top .pa"), l.produce, produceById(l.produce).name);
        add.disabled = false;
      }
    });
  }

  if ($("sell-form")) {
    updateHint();
    $("s-produce").addEventListener("change", toggleCustom);
    $("s-price").addEventListener("input", updateHint);
    $("sell-form").addEventListener("submit", submitListing);
    $("sell-form").addEventListener("input", hideDuplicate);
    $("dup-post").addEventListener("click", () => doSubmit(true));
    $("s-photos").addEventListener("change", (e) => { addPhotos(e.target.files); e.target.value = ""; });
    $("s-previews").addEventListener("click", (e) => {
      const b = e.target.closest("button[data-act]");
      if (!b) return;
      const i = Number(b.dataset.i);
      if (b.dataset.act === "remove") { URL.revokeObjectURL(chosen[i].url); chosen.splice(i, 1); }
      else if (b.dataset.act === "cover") chosen.unshift(chosen.splice(i, 1)[0]);
      renderPreviews();
    });
  }
}

document.addEventListener("DOMContentLoaded", init);
