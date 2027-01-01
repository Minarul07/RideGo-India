/**
 * RideGo India — Cloudflare Worker Backend for Live Razorpay
 * Environment Variables required in Cloudflare Worker Settings -> Variables & Secrets:
 *   RAZORPAY_KEY_ID      (Live Key ID, e.g. rzp_live_xxxx)
 *   RAZORPAY_KEY_SECRET  (Live Key Secret)
 *   FIREBASE_DB_URL      (e.g. https://your-project-default-rtdb.asia-southeast1.firebasedatabase.app)
 */

const MIN_DEPOSIT_INR = 100;

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Content-Type": "application/json"
  };
}

async function hmacSha256Hex(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, "0")).join("");
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    const url = new URL(request.url);

    // 1) CREATE LIVE RAZORPAY ORDER
    if (url.pathname === "/create-order" && request.method === "POST") {
      try {
        const body = await request.json();
        const amountInr = Number(body.amount);
        const driverId = String(body.driverId || "").trim();

        if (!driverId) {
          return new Response(JSON.stringify({ error: "driverId required" }), { status: 400, headers: corsHeaders() });
        }
        if (isNaN(amountInr) || amountInr < MIN_DEPOSIT_INR) {
          return new Response(JSON.stringify({ error: `Minimum deposit ₹${MIN_DEPOSIT_INR} hai.` }), { status: 400, headers: corsHeaders() });
        }

        const auth = btoa(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`);
        const rzpRes = await fetch("https://api.razorpay.com/v1/orders", {
          method: "POST",
          headers: {
            "Authorization": `Basic ${auth}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            amount: Math.round(amountInr * 100), // paise
            currency: "INR",
            receipt: `ridego_${driverId}_${Date.now()}`,
            notes: { driverId, purpose: "Captain Wallet Deposit" }
          })
        });

        const order = await rzpRes.json();
        if (!rzpRes.ok) {
          return new Response(JSON.stringify({ error: order.error?.description || "Razorpay order failed" }), { status: 400, headers: corsHeaders() });
        }

        return new Response(JSON.stringify({
          orderId: order.id,
          amount: order.amount,
          currency: order.currency,
          keyId: env.RAZORPAY_KEY_ID
        }), { status: 200, headers: corsHeaders() });

      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders() });
      }
    }

    // 2) VERIFY PAYMENT SIGNATURE & CREDIT FIREBASE WALLET
    if (url.pathname === "/verify-payment" && request.method === "POST") {
      try {
        const body = await request.json();
        const {
          razorpay_order_id,
          razorpay_payment_id,
          razorpay_signature,
          driverId,
          amountInr
        } = body;

        if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature || !driverId) {
          return new Response(JSON.stringify({ error: "Missing payment details" }), { status: 400, headers: corsHeaders() });
        }

        const expectedSig = await hmacSha256Hex(
          env.RAZORPAY_KEY_SECRET,
          `${razorpay_order_id}|${razorpay_payment_id}`
        );

        if (expectedSig !== razorpay_signature) {
          return new Response(JSON.stringify({ error: "Invalid payment signature" }), { status: 400, headers: corsHeaders() });
        }

        const dbBase = env.FIREBASE_DB_URL.replace(/\/$/, "");
        const payIdKey = razorpay_payment_id.replace(/[.#$\[\]]/g, "_");

        // Prevent duplicate credit for same payment ID
        const dupRes = await fetch(`${dbBase}/processedPayments/${payIdKey}.json`);
        const alreadyProcessed = await dupRes.json();
        if (alreadyProcessed) {
          return new Response(JSON.stringify({ error: "Payment already credited" }), { status: 409, headers: corsHeaders() });
        }

        // Read current driver wallet
        const driverRes = await fetch(`${dbBase}/drivers/${driverId}.json`);
        const driverData = (await driverRes.json()) || {};
        const oldWallet = Number(driverData.wallet || 0);
        const creditAmt = Number(amountInr);
        const newWallet = oldWallet + creditAmt;

        // Update wallet in Firebase
        await fetch(`${dbBase}/drivers/${driverId}.json`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ wallet: newWallet })
        });

        // Record transaction
        const txId = `tx_${Date.now()}`;
        await fetch(`${dbBase}/drivers/${driverId}/transactions/${txId}.json`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            title: `Razorpay Live Deposit (${razorpay_payment_id})`,
            amount: creditAmt,
            time: new Date().toISOString()
          })
        });

        // Mark payment ID processed
        await fetch(`${dbBase}/processedPayments/${payIdKey}.json`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ driverId, amount: creditAmt, at: Date.now() })
        });

        return new Response(JSON.stringify({ ok: true, newWallet }), { status: 200, headers: corsHeaders() });

      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders() });
      }
    }

    return new Response(JSON.stringify({ status: "RideGo Worker Online" }), { status: 200, headers: corsHeaders() });
  }
};
