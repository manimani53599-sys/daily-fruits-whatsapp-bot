import express from "express";
import crypto from "crypto";

const app = express();
app.use(express.json({
  verify: (req, _res, buf) => { req.rawBody = buf; }
}));

const {
  PORT = 3000,
  WA_TOKEN,
  WA_PHONE_NUMBER_ID,
  WA_VERIFY_TOKEN = "DF_VERIFY_2026",
  CATALOG_ID = "",
  KITCHEN_PHONE = "919486807949",
  KITCHEN_LAT = "12.9352", // Koramangala center
  KITCHEN_LNG = "77.6245",
  GSHEET_WEBHOOK_URL,
  GSHEET_SECRET = "DF_KORAMANGALA_2026",
  RAZORPAY_KEY_ID,
  RAZORPAY_KEY_SECRET,
  RAZORPAY_WEBHOOK_SECRET = ""
} = process.env;

const GRAPH_URL = `https://graph.facebook.com/v25.0/${WA_PHONE_NUMBER_ID}/messages`;

// Fallback price map matching your 5 catalog SKUs
const MENU_PRICES = {
  SALAD_EGG_01: { name: "Zero-Oil Veggie & Fruit Detox Salad (2 Eggs)", price: 119 },
  SALAD_VEG_02: { name: "Zero-Oil Pure Veg Detox Salad", price: 119 },
  MEAL_CHICK_01: { name: "High-Protein Grilled Chicken Meal Bowl", price: 249 },
  JUICE_ABC_01: { name: "Cold-Pressed ABC Detox Juice", price: 80 },
  JUICE_WM_02: { name: "Fresh Watermelon & Mint Cooler", price: 80 }
};

// In-memory customer session state
const sessions = new Map();

// Health check route (also keeps Render awake if pinged)
app.get("/", (_req, res) => res.send("DAILY FRUITS WhatsApp Ordering Agent Running"));

// 1. Meta Webhook Verification (GET)
app.get("/webhook/whatsapp", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];
  if (mode === "subscribe" && token === WA_VERIFY_TOKEN) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

// 2. Incoming WhatsApp Messages (POST)
app.post("/webhook/whatsapp", async (req, res) => {
  res.sendStatus(200); // Acknowledge immediately to prevent Meta retries
  try {
    const value = req.body?.entry?.[0]?.changes?.[0]?.value;
    const msg = value?.messages?.[0];
    if (!msg) return;

    const from = msg.from; // e.g. "919486807949"
    const session = sessions.get(from) || { step: "START" };

    // Handle Kitchen "Mark Ready & Dispatch" button tap
    if (msg.type === "interactive" && msg.interactive?.type === "button_reply") {
      const btnId = msg.interactive.button_reply.id;
      if (btnId.startsWith("READY_")) {
        const orderId = btnId.replace("READY_", "");
        const updated = await callGSheet({
          action: "update_order_status",
          orderId,
          orderStatus: "OUT_FOR_DELIVERY"
        });
        if (updated?.ok && updated.phone) {
          await sendText(
            updated.phone,
            `🥗 *Your DAILY FRUITS order #${orderId} is READY and on the way!*\n\nItems: ${updated.itemsSummary}\nThank you for ordering clean, zero-oil nutrition! 💪`
          );
          await sendText(from, `✅ Customer notified that *#${orderId}* is out for delivery.`);
        }
        return;
      }
    }

    // Log inbound customer message
    const logPreview =
      msg.type === "text" ? msg.text.body :
      msg.type === "interactive" ? JSON.stringify(msg.interactive) :
      msg.type === "order" ? "Submitted WhatsApp Cart" :
      msg.type === "location" ? `Pin: ${msg.location.latitude},${msg.location.longitude}` : msg.type;
    await callGSheet({ action: "log_chat", phone: from, direction: "IN", message: logPreview });

    // Step A: Greeting / Entry / Repeat Check
    if (msg.type === "text" && (session.step === "START" || /^(hi|hello|menu|start|order)/i.test(msg.text.body.trim()))) {
      const cust = await callGSheet({ action: "get_customer", phone: from });
      if (cust?.exists && cust.orderCount > 0 && cust.lastItemsJson) {
        sessions.set(from, { step: "REPEAT_CHOICE", cust });
        await sendButtons(
          from,
          `Welcome back to *DAILY FRUITS (Koramangala)*! 🥗💪\n\nYour last order:\n${cust.lastSummary}\n\nHow would you like to order today?`,
          [
            { id: "REPEAT_ORDER", title: "🔁 Repeat Last Order" },
            { id: "OPEN_MENU", title: "📋 Open Full Menu" }
          ]
        );
      } else {
        sessions.set(from, { step: "SELECTING_ITEMS", isFirstOrder: true });
        await sendMenuExperience(from, true);
      }
      return;
    }

    // Handle Repeat Order vs Open Full Menu buttons
    if (msg.type === "interactive" && msg.interactive?.type === "button_reply") {
      const choice = msg.interactive.button_reply.id;

      if (choice === "REPEAT_ORDER" && session.cust?.lastItemsJson) {
        const items = JSON.parse(session.cust.lastItemsJson);
        const subtotal = items.reduce((sum, i) => sum + i.price * i.qty, 0);
        const summary = items.map(i => `${i.qty}x ${i.name} (₹${i.price * i.qty})`).join("\n");
        sessions.set(from, {
          step: "PAYMENT_CHOICE",
          isFirstOrder: false,
          items,
          subtotal,
          discount: 0,
          itemsSummary: summary,
          savedCust: session.cust
        });
        await sendButtons(
          from,
          `🔁 *Repeat Cart Loaded:*\n${summary}\n\n*Item Subtotal:* ₹${subtotal}\n*(Delivery fee added after location check: ₹0 within 2km, ₹35 for 2–6km)*\n\nSelect your payment method:`,
          [
            { id: "PAY_COD", title: "💵 Cash on Delivery" },
            { id: "PAY_ONLINE", title: "💳 Pay Online (UPI)" }
          ]
        );
        return;
      }

      if (choice === "OPEN_MENU") {
        sessions.set(from, { step: "SELECTING_ITEMS", isFirstOrder: false });
        await sendMenuExperience(from, false);
        return;
      }

      if (choice === "PAY_COD" && session.step === "PAYMENT_CHOICE") {
        session.paymentMode = "COD";
        session.paymentStatus = "PENDING_COD";
        session.step = "AWAITING_LOCATION";
        sessions.set(from, session);
        await askForLocation(from, session.savedCust);
        return;
      }

      if (choice === "PAY_ONLINE" && session.step === "PAYMENT_CHOICE") {
        session.paymentMode = "ONLINE";
        session.paymentStatus = "AWAITING_PAYMENT";
        session.step = "AWAITING_LOCATION_FOR_LINK";
        sessions.set(from, session);
        await askForLocation(from, session.savedCust);
        return;
      }

      if (choice === "USE_SAVED_ADDR" && session.savedCust?.lastLat) {
        await processLocationAndFinalize(
          from,
          session,
          Number(session.savedCust.lastLat),
          Number(session.savedCust.lastLng),
          session.savedCust.lastAddress
        );
        return;
      }
    }

    // Step B: Native WhatsApp Catalog Cart Submission
    if (msg.type === "order") {
      const productItems = msg.order?.product_items || [];
      const items = productItems.map(p => {
        const meta = MENU_PRICES[p.product_retailer_id] || {
          name: p.product_retailer_id,
          price: Number(p.item_price || 0)
        };
        return {
          sku: p.product_retailer_id,
          name: meta.name,
          qty: Number(p.quantity || 1),
          price: meta.price
        };
      });

      const subtotal = items.reduce((sum, i) => sum + i.price * i.qty, 0);
      const discount = session.isFirstOrder ? Math.round(subtotal * 0.15) : 0;
      const summary = items.map(i => `${i.qty}x ${i.name} (₹${i.price * i.qty})`).join("\n");

      sessions.set(from, {
        ...session,
        step: "PAYMENT_CHOICE",
        items,
        subtotal,
        discount,
        itemsSummary: summary
      });

      const discountLine = discount > 0 ? `\n🎉 *First-Order Gym Discount (15%):* -₹${discount}` : "";
      await sendButtons(
        from,
        `🛒 *Your Cart Summary:*\n${summary}\n\n*Subtotal:* ₹${subtotal}${discountLine}\n*Payable Before Delivery:* ₹${subtotal - discount}\n*(Delivery: ₹0 up to 2km | ₹35 for 2–6km)*\n\nChoose payment method:`,
        [
          { id: "PAY_COD", title: "💵 Cash on Delivery" },
          { id: "PAY_ONLINE", title: "💳 Pay Online (UPI)" }
        ]
      );
      return;
    }

    // Step C: Customer Drops Map Pin
    if (msg.type === "location") {
      const { latitude, longitude, address, name } = msg.location;
      const addrLabel = [name, address].filter(Boolean).join(", ") || "Pinned Map Location";
      await processLocationAndFinalize(from, session, latitude, longitude, addrLabel);
      return;
    }

    // Step D: Customer Types Flat / Floor / Gym Landmark
    if (msg.type === "text" && session.step === "AWAITING_LANDMARK") {
      const fullAddress = `${msg.text.body.trim()} (${session.pinAddress})`;
      session.finalAddress = fullAddress;

      if (session.paymentMode === "COD") {
        await confirmAndDispatchOrder(from, session);
      } else {
        // Generate Razorpay Payment Link for exact final total
        const orderId = `DF-${Math.floor(1000 + Math.random() * 9000)}`;
        session.orderId = orderId;
        const link = await createRazorpayLink(orderId, session.finalTotal, from);
        if (!link?.short_url) {
          await sendText(from, "⚠️ Could not generate payment link right now. Reply *hi* to try again or select COD.");
          return;
        }
        session.razorpayLinkId = link.id;
        session.step = "AWAITING_RAZORPAY";
        sessions.set(from, session);

        await sendText(
          from,
          `💳 *Complete Your Online Payment*\n\nOrder ID: *#${orderId}*\nTotal Payable (incl. ₹${session.deliveryFee} delivery): *₹${session.finalTotal}*\n\nTap to pay via UPI / Card:\n${link.short_url}\n\n_Your order will confirm automatically as soon as payment completes!_`
        );
      }
      return;
    }

    await sendText(from, "👋 Send *hi* or *menu* anytime to view the *DAILY FRUITS* zero-oil menu!");
  } catch (err) {
    console.error("Webhook error:", err);
  }
});

// 3. Razorpay Webhook for Automatic Online Payment Confirmation
app.post("/webhook/razorpay", async (req, res) => {
  try {
    if (RAZORPAY_WEBHOOK_SECRET) {
      const sig = req.headers["x-razorpay-signature"];
      const expected = crypto
        .createHmac("sha256", RAZORPAY_WEBHOOK_SECRET)
        .update(req.rawBody)
        .digest("hex");
      if (sig !== expected) return res.sendStatus(400);
    }

    const event = req.body?.event;
    if (event === "payment_link.paid") {
      const plink = req.body.payload?.payment_link?.entity;
      const phone = plink?.notes?.customer_phone;
      const session = phone ? sessions.get(phone) : null;
      if (session && session.step === "AWAITING_RAZORPAY") {
        session.paymentStatus = "PAID_ONLINE";
        await confirmAndDispatchOrder(phone, session);
      }
    }
    res.sendStatus(200);
  } catch (err) {
    console.error("Razorpay webhook error:", err);
    res.sendStatus(500);
  }
});

// --- Helper Functions ---

async function sendMenuExperience(to, isFirstOrder) {
  const greeting = isFirstOrder
    ? "Welcome to *DAILY FRUITS (Koramangala)*! 🥗💪\nYour *15% OFF* first-order gym discount is auto-applied at checkout!"
    : "Welcome back to *DAILY FRUITS (Koramangala)*! 🥗💪\nTap *+* on items below and send your cart:";

  if (CATALOG_ID) {
    await waPost({
      messaging_product: "whatsapp",
      to,
      type: "interactive",
      interactive: {
        type: "product_list",
        header: { type: "text", text: "DAILY FRUITS Zero-Oil Menu" },
        body: { text: greeting },
        footer: { text: "Koramangala Kitchen • Freshly Prepared" },
        action: {
          catalog_id: CATALOG_ID,
          sections: [
            {
              title: "Salads, Meals & Juices",
              product_items: Object.keys(MENU_PRICES).map(sku => ({ product_retailer_id: sku }))
            }
          ]
        }
      }
    });
  } else {
    // Fallback list if CATALOG_ID is not yet linked
    await sendText(
      to,
      `${greeting}\n\n📋 *Menu:*\n• Zero-Oil Detox Salad (With 2 Eggs) – ₹119\n• Zero-Oil Pure Veg Detox Salad – ₹119\n• High-Protein Grilled Chicken Meal – ₹249\n• Cold-Pressed ABC Juice – ₹80\n• Watermelon & Mint Cooler – ₹80\n\n_(Link CATALOG_ID in Render env vars to enable 1-tap + cart cards)_`
    );
  }
}

async function askForLocation(to, savedCust) {
  if (savedCust?.lastLat && savedCust?.lastAddress) {
    await sendButtons(
      to,
      `📍 *Delivery Location*\n\nUse your saved address?\n_${savedCust.lastAddress}_\n\nOr share a new map pin below:`,
      [{ id: "USE_SAVED_ADDR", title: "✅ Deliver Here" }]
    );
  }
  await waPost({
    messaging_product: "whatsapp",
    to,
    type: "interactive",
    interactive: {
      type: "location_request_message",
      body: { text: "📍 Tap *Send location* below to drop your delivery pin on the map:" },
      action: { name: "send_location" }
    }
  });
}

async function processLocationAndFinalize(from, session, lat, lng, addrLabel) {
  const distKm = calcDistanceKm(Number(KITCHEN_LAT), Number(KITCHEN_LNG), lat, lng);

  if (distKm > 6) {
    sessions.delete(from);
    await sendText(
      from,
      `😔 Sorry! Your location is *${distKm.toFixed(1)} km* away from our Koramangala kitchen.\nWe currently deliver within *6 km* to keep our zero-oil salads & cold-pressed juices fresh.`
    );
    return;
  }

  const deliveryFee = distKm <= 2 ? 0 : 35;
  const finalTotal = (session.subtotal - (session.discount || 0)) + deliveryFee;

  session.lat = lat;
  session.lng = lng;
  session.distanceKm = Number(distKm.toFixed(2));
  session.deliveryFee = deliveryFee;
  session.finalTotal = finalTotal;
  session.pinAddress = addrLabel;
  session.step = "AWAITING_LANDMARK";
  sessions.set(from, session);

  const feeText = deliveryFee === 0 ? "FREE (within 2 km)" : `₹${deliveryFee} (${distKm.toFixed(1)} km)`;
  await sendText(
    from,
    `📍 Pin received (*${distKm.toFixed(1)} km* away — Delivery: *${feeText}*)\n*Final Total:* ₹${finalTotal}\n\nPlease reply with your *Flat / Floor / Building or Gym Reception name* to confirm:`
  );
}

async function confirmAndDispatchOrder(from, session) {
  const orderId = session.orderId || `DF-${Math.floor(1000 + Math.random() * 9000)}`;
  const mapsUrl = `https://maps.google.com/?q=${session.lat},${session.lng}`;

  await callGSheet({
    action: "create_order",
    orderId,
    phone: from,
    itemsSummary: session.itemsSummary,
    subtotal: session.subtotal,
    discount: session.discount || 0,
    deliveryFee: session.deliveryFee,
    total: session.finalTotal,
    paymentMode: session.paymentMode,
    paymentStatus: session.paymentStatus,
    razorpayLinkId: session.razorpayLinkId || "",
    address: session.finalAddress,
    mapsUrl,
    distanceKm: session.distanceKm,
    lat: session.lat,
    lng: session.lng,
    itemsJson: JSON.stringify(session.items)
  });

  // Confirm to Customer
  await sendText(
    from,
    `✅ *Order Confirmed! (#${orderId})*\nStatus: *Under Preparation* 👨‍🍳\n\n*Items:*\n${session.itemsSummary}\n*Total:* ₹${session.finalTotal} (${session.paymentStatus})\n*Address:* ${session.finalAddress}\n*Est. Delivery:* 35–45 mins`
  );

  // Send Kitchen Ticket with 1-tap "Mark Ready" button to 9486807949
  await sendButtons(
    KITCHEN_PHONE,
    `🔔 *NEW ORDER #${orderId}*\nCustomer: +${from}\n\n*Items:*\n${session.itemsSummary}\n\n*Total:* ₹${session.finalTotal} (${session.paymentStatus})\n*Distance:* ${session.distanceKm} km\n*Address:* ${session.finalAddress}\n*Map:* ${mapsUrl}`,
    [{ id: `READY_${orderId}`, title: "✅ Mark Ready & Dispatch" }]
  );

  sessions.delete(from);
}

async function createRazorpayLink(orderId, amountInr, phone) {
  const auth = Buffer.from(`${RAZORPAY_KEY_ID}:${RAZORPAY_KEY_SECRET}`).toString("base64");
  const resp = await fetch("https://api.razorpay.com/v1/payment_links", {
    method: "POST",
    headers: {
      Authorization: `Basic ${auth}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      amount: amountInr * 100, // paise
      currency: "INR",
      description: `DAILY FRUITS Order #${orderId}`,
      customer: { contact: `+${phone}` },
      notify: { sms: false, email: false },
      notes: { order_id: orderId, customer_phone: phone }
    })
  });
  return resp.json();
}

function calcDistanceKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

async function sendText(to, body) {
  await callGSheet({ action: "log_chat", phone: to, direction: "OUT", message: body });
  return waPost({ messaging_product: "whatsapp", to, type: "text", text: { body } });
}

async function sendButtons(to, bodyText, buttons) {
  await callGSheet({ action: "log_chat", phone: to, direction: "OUT", message: bodyText });
  return waPost({
    messaging_product: "whatsapp",
    to,
    type: "interactive",
    interactive: {
      type: "button",
      body: { text: bodyText },
      action: {
        buttons: buttons.map(b => ({ type: "reply", reply: { id: b.id, title: b.title } }))
      }
    }
  });
}

async function waPost(payload) {
  const res = await fetch(GRAPH_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${WA_TOKEN}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(payload)
  });
  const data = await res.json();
  if (!res.ok) console.error("WhatsApp API Error:", JSON.stringify(data));
  return data;
}

async function callGSheet(payload) {
  if (!GSHEET_WEBHOOK_URL) return null;
  const res = await fetch(GSHEET_WEBHOOK_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...payload, token: GSHEET_SECRET })
  });
  return res.json();
}
app.listen(PORT, () => console.log(`DAILY FRUITS webhook live on port ${PORT}`));
app.get("/privacy", (req, res) => {
  res.type("html").send(`
    <!doctype html>
    <html>
      <head><meta charset="utf-8"><title>DAILY FRUITS - Privacy Policy & Data Deletion</title></head>
      <body style="font-family:sans-serif;max-width:680px;margin:40px auto;line-height:1.6;">
        <h1>DAILY FRUITS - Privacy Policy & User Data Deletion</h1>
        <p>DAILY FRUITS (Koramangala, Bengaluru) collects your WhatsApp phone number, order items, and delivery location solely to fulfill food and juice orders.</p>
        <h2>User Data Deletion Instructions</h2>
        <p>To request deletion of your order history or contact details, send a WhatsApp message with <strong>DELETE MY DATA</strong> to <strong>+91 94868 07949</strong> or email <strong>manimani53599@gmail.com</strong>. All records are removed within 48 hours.</p>
      </body>
    </html>
  `);
});
