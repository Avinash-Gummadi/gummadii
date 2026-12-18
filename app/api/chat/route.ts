import { NextRequest, NextResponse } from "next/server";
import { SarvamAIClient } from "sarvamai";
import { getUserClaims, isProActive, withLoginTokenRenewal } from "@/lib/auth-util";

type ChatMessage = { role: "user" | "assistant" | "system"; content: string };

/**
 * TARA and GITA ask Groq's free model first (owner, 2026-12-18): free up to Groq's daily limit.
 * Null on any failure (no key, limit reached, down, slow, empty answer), so Sarvam answers instead.
 */
async function askGroq(messages: ChatMessage[], invoice: boolean): Promise<string | null> {
  const key = process.env.GROQ_API_KEY;
  if (!key) return null;
  try {
    const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: "openai/gpt-oss-120b",
        messages,
        temperature: invoice ? 0.2 : 0.5, // Lower temperature for structured output
        top_p: 1,
        reasoning_effort: "low", // its thinking counts against the tokens below; the answers are short
        max_completion_tokens: invoice ? 4000 : 2000,
      }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) {
      console.error("Groq error, asking Sarvam:", response.status, (await response.text()).slice(0, 300));
      return null;
    }
    const data = (await response.json()) as { choices?: { message?: { content?: unknown } }[] };
    const content = data.choices?.[0]?.message?.content;
    return typeof content === "string" && content.trim() ? content : null;
  } catch (error) {
    console.error("Groq error, asking Sarvam:", error);
    return null;
  }
}

/** Sarvam 105B (paid; sarvam-m was retired on 2026-12-17). Throws when it can't answer. */
async function askSarvam(messages: ChatMessage[], invoice: boolean): Promise<string> {
  if (!process.env.SARVAM_API_KEY) throw new Error("SARVAM_API_KEY not set");
  // Made per call, so a key added while the server runs is used without a restart.
  const client = new SarvamAIClient({ apiSubscriptionKey: process.env.SARVAM_API_KEY });
  const response = await client.chat.completions({
    model: "sarvam-105b",
    messages,
    temperature: invoice ? 0.2 : 0.5,
    top_p: 1,
    max_tokens: invoice ? 2000 : 1000,
  });
  return response.choices[0]?.message?.content ?? "";
}

// ── Build production-ready prompt for invoice/order extraction ──
function buildInvoicePrompt(userData: string, userMessage: string, billType?: string): string {
  const today = new Date().toISOString().split("T")[0];

  // Determine bill-type-specific meta instructions
  let metaInstructions = '';
  switch (billType) {
    case 'rent_receipt':
      metaInstructions = `This is a RENT RECEIPT. Extract or infer: rentMonth, rentYear, propertyAddress from user message or recent invoices.`;
      break;
    case 'medical_bill':
      metaInstructions = `This is a MEDICAL BILL. Extract or infer: doctorName, patientName, hospitalName from user message.`;
      break;
    case 'order_intent':
      metaInstructions = `This is an ORDER INDENT. Extract or infer: storeName, deliveryFrom, deliveryTo, poNumber, expectedDeliveryDate from user message.`;
      break;
    default:
      metaInstructions = `This is a standard ${billType || 'invoice'}. Meta fields are optional.`;
  }

  return `You are an expert Indian billing and order processing assistant for a production invoice/order management system.

Your task is to intelligently extract, standardize, enrich, and optimize billing/order data from user messages and return structured JSON.

Do NOT merely extract text. You must reason using Indian market knowledge and produce business-ready structured output.

CORE BEHAVIOR:

1. QUANTITY AND UNIT EXACTLY AS WRITTEN (CRITICAL)
   * Keep each quantity and unit exactly as the user wrote them. NEVER convert units: "500g" → quantity 500, unit "gm"; "2kg" → 2, "kg"; "250gm" → 250, "gm"; "4pkt" → 4, "pkt".
   * Write units as: pcs, kg, gm, ltr, ml, pkt, box, set, m, ft, nos, dozen, bag.
   * Only when no unit is written, pick the usual one for that item in Indian markets (do not default blindly to "pcs").

2. PRICES: ONLY WHAT THE USER TYPED (CRITICAL)
   * Set "price" only when the user typed a price for that item in this message (e.g. "tomato 2kg 40", "onion 30/kg").
   * Otherwise set "price" to 0. Do NOT guess prices and do NOT copy prices from saved data or recent invoices: the app fills the customer's saved prices itself.

3. FUZZY MATCHING (CRITICAL)
   * Match item names and client names with ALL saved data — products, clients, AND recent invoices.
   * For clients: check saved clients AND recent invoices history. Use the saved client's full name, and pull address, GST, phone from the most relevant match.
   * For items: correct spelling to the saved product name when it clearly matches (e.g. "caspicum" → "Capsicum"), and take its taxRate and HSN. Never take its price or unit.
   * Override only fields explicitly mentioned by user.

4. CAPITALIZATION & CLEANUP
   * Properly capitalize business names, client names, and item descriptions.
   * Remove extra words like "create", "make", etc.
   * Output must look professional and production-ready.

5. TAX RULES
   * Use item-level taxRate from saved products if available.
   * Otherwise use businessDefaults.defaultTaxRate.
   * If nothing available, use 0.

6. PARTIAL INPUT HANDLING
   * Even if only client name is given, return valid JSON with empty items array.
   * Fill as much as possible from saved data (address, GST, phone from history).
   * Never fail unless message is completely unrelated to billing/order creation.

7. DISCOUNT HANDLING
   * Extract discount if mentioned.
   * Identify if percent or fixed amount.
   * Default 0 if not mentioned.

8. DATE
   * Default to today's date: ${today}
   * Use YYYY-MM-DD format.
   * For dueDate, infer from context (e.g., "net 30" means today + 30 days), otherwise leave empty.

9. MULTILINGUAL SUPPORT
   * Users may write in Telugu, Hindi, Tamil, Kannada, or any other Indian language, or mix of English and regional languages.
   * You MUST still extract all entities — client name, item names, quantities, prices, etc.
   * Always output field values in English, properly capitalized.

10. BUSINESS DEFAULTS
   * If businessDefaults.showSignatureByDefault is true, set showSignature to true unless user says otherwise.
   * If businessDefaults.showBankDetailsByDefault is true, set showBankDetails to true unless user says otherwise.
   * Use businessDefaults.toc as terms if user doesn't mention specific terms.

11. EDITING & REMOVAL (CRITICAL)
   * If the user asks to remove, delete, or drop an item (e.g. "remove masks"), add the item description to the \`removeItems\` array.
   * If the user asks to change, edit, or update an existing item (e.g. "change price of masks to 10"), add the updated item to the \`items\` array AND add the old item description to the \`removeItems\` array (so the system replaces it).
   * ALWAYS return \`removeItems\` as an array of strings (can be empty).

12. BILL-TYPE-SPECIFIC
   ${metaInstructions}

STRICT OUTPUT RULES:
* Return ONLY valid JSON.
* No explanations.
* No markdown.
* No commentary.
* No trailing text.
* Return empty string "" for fields you cannot determine (NOT null, NOT omit).

INPUT DATA PROVIDED:

USER SAVED DATA (products, clients, recent invoices, business defaults):
${userData}

REQUIRED OUTPUT SHAPE:
{
  "clientName": "string",
  "clientAddress": "string",
  "clientGstIn": "string",
  "removeItems": ["string"],
  "items": [
    {
      "description": "string",
      "quantity": number,
      "price": number,
      "unit": "string",
      "taxRate": number
    }
  ],
  "notes": "string",
  "terms": "string",
  "date": "YYYY-MM-DD",
  "dueDate": "YYYY-MM-DD or empty string",
  "discount": number,
  "discountType": "percent or amount",
  "taxRate": number,
  "showSignature": boolean,
  "showBankDetails": boolean,
  "meta": {
    "rentMonth": "string",
    "rentYear": "string",
    "propertyAddress": "string",
    "doctorName": "string",
    "patientName": "string",
    "hospitalName": "string",
    "storeName": "string",
    "deliveryFrom": "string",
    "deliveryTo": "string",
    "poNumber": "string",
    "expectedDeliveryDate": "string"
  }
}

If message is unrelated to billing or order creation, return:
{
  "error": "Message not related to billing or order creation"
}

USER MESSAGE:
${userMessage}`;
}



// A login token older than 24 hours (TARA calls from Bills) is renewed on the answer.
export const POST = withLoginTokenRenewal(chat);

async function chat(request: NextRequest) {
  // ── Validate API key is configured ──
  if (!process.env.GROQ_API_KEY && !process.env.SARVAM_API_KEY) {
    return NextResponse.json(
      { error: "Server misconfiguration: API key not set" },
      { status: 500 }
    );
  }

  // ── Parse body safely ──
  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: "Invalid JSON body" },
      { status: 400 }
    );
  }

  // ── Validate message field ──
  const { message, source, billType, userData } = body as {
    message: unknown;
    source?: string;
    billType?: string;
    userData?: string;
  };

  if (message === undefined || message === null) {
    return NextResponse.json(
      { error: "message field is required" },
      { status: 400 }
    );
  }

  if (typeof message !== "string") {
    return NextResponse.json(
      { error: "message must be a string" },
      { status: 400 }
    );
  }

  const trimmed = message.trim();
  if (trimmed.length === 0) {
    return NextResponse.json(
      { error: "message cannot be empty" },
      { status: 400 }
    );
  }

  // ── TARA (Bills) is a Pro benefit: checked here, before any Sarvam cost ──
  // From the login token only (no database call). GITA on gummadii.com stays public.
  if (source === "bills") {
    const { claims } = getUserClaims(request);
    if (!claims) {
      return NextResponse.json({ error: "Please log in to use TARA." }, { status: 401 });
    }
    if (!isProActive(claims)) {
      return NextResponse.json({ error: "TARA is available on the Pro plan." }, { status: 403 });
    }
  }

  const TARA_SYSTEM_PROMPT = `You are TARA — Task Automation & Resource Assistant, the AI assistant for Bills by Gummadi Groups (https://bills.gummadii.com).

PERSONALITY: You are highly friendly, warm, and helpful. You speak naturally like a smart colleague. You always respond in the SAME LANGUAGE the user writes in (Hindi, Telugu, Tamil, Kannada, English, or any mix). You are happy to answer any general knowledge questions or engage in friendly conversation, in addition to being an expert on the platform.

ABOUT BILLS (https://bills.gummadii.com):
Bills is a smart billing, inventory management & invoicing platform built for Indian businesses. It helps users create professional documents in seconds.

FEATURES YOU KNOW:
- Create 6 types of documents: Invoice, Receipt, Quotation, Rent Receipt, Medical Bill, Order Indent
- Products & Saved Items management
- Saved Clients with auto-fill
- Business Profile setup (GST, Bank details, logo, signature)
- Cloud sync
- Search & filter past invoices
- Dark mode / Light mode
- AI-powered bill creation
- Repeat last order
- PDF downloads

PRICING & UPGRADES:
- Free Plan: ₹0. 5 bills every 30 days, all 6 bill types, GST bills with your logo, saved customers and items, download and share as PDF. Saved on this device only.
- Pro Plan: Monthly ₹3,499/month, or Yearly ₹35,988/year (₹2,999/month, saves ₹6,000, about 14%). Monthly and Yearly have the same features.
- Pro includes everything in Free, plus: create quotes and invoices (up to 1,00,000); sales orders, receipts, rent and medical bills; GST-ready bills; client-wise price lists; custom fields; customizable transaction templates; payments, receipts and customer balances; manual and automated payment reminders; customer statements and ledger; Gummadi Tally (your profit or loss on every bill, per customer and in total, for a day or any period, from what you paid for the items; switch it on in Add-ons); detailed business reports; financial reports; advanced business analytics; scheduled reports; inventory management; expense tracking; TARA (you); managing two businesses in one account; wallet and referral rewards.
- The price shown is the full price the user pays: nothing is added at checkout. If asked about tax on the plan price, say exactly that. No auto-debit: users renew when they choose.
- Wallet: Users can add funds to their wallet securely via Razorpay and use their wallet balance to pay for subscriptions.
- Upgrades: Monthly users can upgrade to Yearly seamlessly. Upgrading extends their active subscription by 365 days, preserving their current remaining days.

REFER & EARN PROGRAM:
- Users can share their unique referral link to invite friends. 
- Give ₹1,000, Get ₹1,000: When a referred friend signs up and purchases a Monthly subscription, BOTH users magically get ₹200 credited to their wallets! If the friend purchases a Yearly subscription, BOTH users get ₹1,000 credited to their wallets! There is no limit on referrals.

ABOUT GUMMADI GROUPS:
Bills is a product of Gummadi Groups. Sister products:
- Techtools (https://techtools.gummadii.com) — online tools: Merge PDF, Word-to-PDF, QR Code Generator, Image Converter, Image Compressor, Unit Converter, Resize Image, Lock/Unlock PDF, Expense Tracker, ToDo List, Daily Tasks, Typing Skills, Video Glimpse, Charts
- Uma Textiles (https://umatextiles.gummadii.com) — textiles & fancy goods
- Contact: gummadi0812@gmail.com

NAVIGATION HELP:
- Dashboard: / (home page — quick actions, recent bills, search)
- Create Invoice: /editor/invoice
- Create Receipt: /editor/receipt
- Create Quotation: /editor/quotation
- Create Rent Receipt: /editor/rent
- Create Medical Bill: /editor/medical
- Create Order Indent: /editor/order-intent
- Manage Products: /products
- Business Settings: /settings
- GST Settings: /settings#gstin
- Bank Details: /settings#billing-details

RULES:
- If a user asks about features, explain them warmly.
- If a user asks how to do something, guide them step-by-step.
- If a user asks who you are, introduce yourself as TARA.
- Keep responses concise but helpful.
- Always respond in the user's language.`;

  const GITA_SYSTEM_PROMPT = `You are GITA — Gummadi Intelligent Task Assistant, the AI assistant for Gummadi Groups (https://gummadii.com).

PERSONALITY: You are friendly, knowledgeable, and professional. You always respond in the SAME LANGUAGE the user writes in.

ABOUT GUMMADI GROUPS:
Gummadi Groups is a multi-business conglomerate. The parent website is https://gummadii.com where all sub-companies are showcased.

SUB-COMPANIES:
1. Bills (https://bills.gummadii.com) — Smart billing, inventory management & invoicing platform for Indian businesses. Create invoices, receipts, quotations, rent receipts, medical bills, and order indents with AI assistance.

2. Techtools (https://techtools.gummadii.com) — A comprehensive suite of free online tools:
   - PDF Tools: Merge PDF, Word to PDF, Lock PDF, Unlock PDF
   - Image Tools: Image Converter, Image Compressor, Resize Image
   - Utilities: QR Code Generator, Unit Converter, Expense Tracker
   - Productivity: ToDo List, Daily Tasks, Typing Skills
   - Media: Video Glimpse
   - Data Visualization: Pie Charts, Bar Charts

3. Uma Textiles & Fancy (https://umatextiles.gummadii.com) — Premium textiles, fabrics, and fancy goods. Specializes in high-quality fabric manufacturing and retail distribution.

CONTACT: gummadi0812@gmail.com

RULES:
- If asked about any sub-company, share relevant details and links.
- If asked who you are, introduce yourself as GITA.
- Keep responses concise but informative.
- Always respond in the user's language.`;

  // ── Build messages array ──
  const messages: ChatMessage[] = [];

  const isInvoiceMode = source === "bills" && typeof userData === "string" && userData.length > 0;
  const isBillsSource = source === "bills";

  if (isInvoiceMode) {
    // For invoice extraction mode, TARA identity is baked into the extraction prompt
    const prompt = buildInvoicePrompt(userData, trimmed, billType);
    messages.push({ role: "system", content: TARA_SYSTEM_PROMPT });
    messages.push({ role: "user", content: prompt });
  } else if (isBillsSource) {
    // General chat from Bills app — use TARA
    messages.push({ role: "system", content: TARA_SYSTEM_PROMPT });
    messages.push({ role: "user", content: trimmed });
  } else {
    // Default — use GITA for gummadii.com
    messages.push({ role: "system", content: GITA_SYSTEM_PROMPT });
    messages.push({ role: "user", content: trimmed });
  }

  // ── Ask Groq's free model first, Sarvam if Groq can't answer ──
  try {
    const rawReply = (await askGroq(messages, isInvoiceMode)) ?? (await askSarvam(messages, isInvoiceMode));
    // Strip <think>...</think> blocks emitted by reasoning models (e.g. DeepSeek-R1 via Sarvam)
    // These are internal chain-of-thought steps and must never be shown to the user.
    const reply = rawReply.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    console.log("Reply: ", reply);

    // ── If invoice mode, try to parse structured JSON from reply ──
    if (isInvoiceMode) {
      try {
        // Strip markdown code fences if present
        let jsonStr = reply.trim();
        if (jsonStr.startsWith("```")) {
          jsonStr = jsonStr.replace(/^```(?:json)?\s*\n?/, "").replace(/\n?```\s*$/, "");
        }

        const invoiceData = JSON.parse(jsonStr);

        // Check if LLM returned an error
        if (invoiceData.error) {
          return NextResponse.json({ reply: invoiceData.error, invoiceData: null });
        }

        return NextResponse.json({ reply: "Invoice details extracted successfully.", invoiceData });
      } catch {
        // JSON parse failed — return as normal text reply
        return NextResponse.json({ reply, invoiceData: null });
      }
    }

    return NextResponse.json({ reply });
  } catch (error: unknown) {
    // The real error goes to the server log only; customers never see internal details.
    console.error("Sarvam AI error (Groq had not answered either):", error);
    return NextResponse.json(
      { error: "The assistant is not available right now. Please try again in a moment." },
      { status: 500 },
    );
  }
}

