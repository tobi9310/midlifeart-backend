/*
 * server.js — Midlifeart Backend (Render)
 * Stabiler Mailversand via Brevo HTTP API (kein SMTP)
 */

const express = require("express");
const bodyParser = require("body-parser");
const fetch = require("node-fetch");
const cors = require("cors");
const multer = require("multer");

const { createProduct } = require("./konfigurator/create-product");
const { cleanupProducts, scanMarked } = require("./konfigurator/cleanup-products");

const app = express();
const port = process.env.PORT || 3000;

// Multer: Memory Storage (Uploads im RAM)
const upload = multer({ storage: multer.memoryStorage() });

app.use(cors());
app.use(bodyParser.urlencoded({ extended: true }));
app.use(bodyParser.json());

/** ENV Defaults */
const SENDER_EMAIL = process.env.SENDER_EMAIL || "info@midlifeart.de";
const RECEIVER_EMAIL = process.env.RECEIVER_EMAIL || "buchdruck@midlifeart.de";
const CONTACT_RECEIVER_EMAIL = process.env.CONTACT_RECEIVER_EMAIL || "info@midlifeart.de";
const BREVO_API_KEY = process.env.BREVO_API_KEY;

/** --- Brevo Mail Helper (HTTP API) --- */
async function sendBrevoMail({ to, subject, text, html, replyTo, attachments = [] }) {
  if (!BREVO_API_KEY) {
    throw new Error("BREVO_API_KEY missing in environment variables.");
  }

  const payload = {
    sender: { name: "Midlifeart", email: SENDER_EMAIL },
    to: [{ email: to }],
    subject: subject || "(ohne Betreff)",
  };

  if (replyTo) payload.replyTo = { email: replyTo };

  // Brevo akzeptiert textContent ODER htmlContent
  if (html) payload.htmlContent = html;
  else payload.textContent = text || "";

  // Attachments: [{ name, content(base64) }]
  if (attachments.length > 0) {
    payload.attachment = attachments.map((a) => ({
      name: a.name,
      content: a.contentBase64,
    }));
  }

  const r = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      "api-key": BREVO_API_KEY,
    },
    body: JSON.stringify(payload),
  });

  if (!r.ok) {
    const errTxt = await r.text().catch(() => "");
    throw new Error(`Brevo send failed (${r.status}): ${errTxt}`);
  }
}

/** Optional: Attachment-Größenlimit (Brevo/Deliverability) */
const MAX_ATTACH_BYTES = 20 * 1024 * 1024; // 20MB

function totalBytes(files = []) {
  return files.reduce((sum, f) => sum + (f?.size || 0), 0);
}

/** Aktuelle AGB-Version für Nachweis und Formularprüfung */
const AGB_VERSION = "25.11.2026";

/** Helper: AGB akzeptiert? (Checkbox kann "true" oder "on" sein) */
function isAgbAccepted(value) {
  const v = String(value ?? "").toLowerCase().trim();
  return v === "true" || v === "on" || v === "1" || v === "yes";
}

/** ------------------------------
 *  ROUTES
 *  ------------------------------ */

/** Kundenbereich: authentifizierter Bestellfortschritt (neue, getrennte Funktion).
 * Keine neuen Dateien, Bankdaten oder Formularinhalte in Shopify speichern.
 * Bestehende Formulare ohne Status-Header bleiben vollständig kompatibel.
 */
const statusCrypto = require("crypto");
const STATUS_SHOP = "7456d9-4.myshopify.com";
const STATUS_API_VERSION = "2026-10";
const STATUS_PROXY_PATH = "/apps/midlifeart-kundenstatus";
const STATUS_NAMESPACE = "midlifeart";
const STATUS_ORDER_KEY = "submission_progress";
const STATUS_PAYOUT_KEY = "payout_submitted_at";
const STATUS_COVER_PRODUCT = "gid://shopify/Product/10127517057351";
const STATUS_TOKEN_SECONDS = 30 * 60;

class CustomerStatusError extends Error {
  constructor(httpStatus, message) { super(message); this.httpStatus = httpStatus; }
}
function statusConfig() {
  const secret = String(process.env.SHOPIFY_STATUS_APP_SECRET || "").trim();
  const clientId = String(process.env.SHOPIFY_STATUS_CLIENT_ID || "").trim();
  const token = String(process.env.SHOPIFY_STATUS_API_TOKEN || "").trim(); // optional, nur für bestehende statische Status-Tokens
  const start = Date.parse(process.env.SHOPIFY_STATUS_START_AT || "");
  if (!secret || (!clientId && !token) || !Number.isFinite(start)) {
    throw new CustomerStatusError(503, "Der Projektfortschritt ist vorübergehend nicht verfügbar.");
  }
  return { secret, clientId, token, start };
}
function statusEqualHex(actual, expected) {
  if (!/^[a-f0-9]{64}$/i.test(actual || "")) return false;
  return statusCrypto.timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"));
}
function statusHmac(secret, value) {
  return statusCrypto.createHmac("sha256", secret).update(value).digest("hex");
}
function statusIdentity(req, config) {
  // Dieser GET-Endpunkt akzeptiert bewusst KEINE frei wählbaren Query-Parameter.
  // Nur die vier Shopify-Parameter plus Signatur, je exakt einmal. Damit werden
  // mehrdeutige HMAC-Eingaben mit eingebetteten oder doppelten Parametern abgelehnt.
  const raw = String(req.originalUrl || "");
  if (raw.length > 2048) throw new CustomerStatusError(401, "Ungültige Shopify-Anfrage.");
  const params = new URL(raw, "https://" + STATUS_SHOP).searchParams;
  const names = ["logged_in_customer_id", "path_prefix", "shop", "timestamp", "signature"];
  if ([...params].length !== names.length || names.some(name => params.getAll(name).length !== 1)) {
    throw new CustomerStatusError(401, "Ungültige Shopify-Anfrage.");
  }
  const customer = params.get("logged_in_customer_id");
  const path = params.get("path_prefix");
  const shop = params.get("shop");
  const ts = params.get("timestamp");
  if (shop !== STATUS_SHOP || path !== STATUS_PROXY_PATH ||
      !/^\d{1,20}$/.test(customer || "") || !/^\d{10}$/.test(ts || "") ||
      Math.abs(Math.floor(Date.now() / 1000) - Number(ts)) > 300) {
    throw new CustomerStatusError(401, "Bitte melde dich erneut im Kundenbereich an.");
  }
  const signed = names.filter(name => name !== "signature")
    .map(name => name + "=" + params.get(name))
    .sort((a,b) => Buffer.compare(Buffer.from(a), Buffer.from(b))).join("");
  if (!statusEqualHex(params.get("signature"), statusHmac(config.secret, signed))) {
    throw new CustomerStatusError(401, "Ungültige Shopify-Signatur.");
  }
  return customer;
}
function statusIssueToken(customer, config) {
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(JSON.stringify({ v:1, customer, iat:now, exp:now+STATUS_TOKEN_SECONDS })).toString("base64url");
  return payload + "." + statusHmac(config.secret, "midlifeart-status:v1:" + payload);
}
function statusReadToken(token, config) {
  if (typeof token !== "string" || token.length > 1024) throw new CustomerStatusError(401, "Bitte melde dich erneut an.");
  const parts = token.split(".");
  if (parts.length !== 2 || !/^[A-Za-z0-9_-]+$/.test(parts[0]) ||
      !statusEqualHex(parts[1], statusHmac(config.secret, "midlifeart-status:v1:" + parts[0]))) {
    throw new CustomerStatusError(401, "Bitte melde dich erneut an.");
  }
  let data;
  try { data = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")); }
  catch (_) { throw new CustomerStatusError(401, "Bitte melde dich erneut an."); }
  const now = Math.floor(Date.now() / 1000);
  if (!data || data.v !== 1 || !/^\d{1,20}$/.test(data.customer || "") ||
      !Number.isInteger(data.iat) || !Number.isInteger(data.exp) ||
      data.iat > now + 30 || data.exp <= now || data.exp !== data.iat + STATUS_TOKEN_SECONDS) {
    throw new CustomerStatusError(401, "Deine Anmeldung ist abgelaufen. Bitte lade den Kundenbereich neu.");
  }
  return data.customer;
}
// Separater, automatisch erneuerter Admin-API-Token für den Kundenstatus.
// Keine Änderung an bestehenden Render-Variablen oder am Konfigurator-Token.
// Ausschließlich technische Diagnoseinformationen, niemals Antworttexte,
// Kundenkennungen, Signaturen, Tokens, Header oder Zugangsdaten protokollieren.
function statusTechnicalError(type, error) {
  const name = ["AbortError", "FetchError", "TypeError", "SyntaxError", "ReferenceError"].includes(error?.name) ? error.name : "Error";
  const code = ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT", "ERR_INVALID_ARG_TYPE"].includes(error?.code) ? " / " + error.code : "";
  console.error("Kundenstatus: " + type + " (" + name + code + ").");
}
function statusGraphqlDiagnostic(response, data) {
  const knownCodes = ["ACCESS_DENIED", "THROTTLED", "MAX_COST_EXCEEDED", "INTERNAL_SERVER_ERROR", "GRAPHQL_VALIDATION_FAILED", "undefinedField", "argumentNotAccepted", "variableMismatch", "invalidValue", "selectionMismatch", "invalidSelection", "variableNotUsed", "invalidType", "NOT_FOUND"];
  const allowedFields = ["customer", "orders", "nodes", "lineItems", "product", "customAttributes", "progress", "payout", "metafield", "compareDigest", "value", "id", "name", "createdAt", "cancelledAt", "closed", "displayFinancialStatus", "title", "currentQuantity", "key", "pageInfo", "hasNextPage", "endCursor", "metafieldsSet"];
  const errors = Array.isArray(data?.errors) ? data.errors.slice(0,5).map(e => {
    const code = knownCodes.includes(e?.extensions?.code) ? e.extensions.code : "UNBEKANNT";
    const field = allowedFields.includes(e?.extensions?.fieldName) ? e.extensions.fieldName : "";
    const path = Array.isArray(e?.path) ? e.path.filter(p => allowedFields.includes(p)).join(".") : "";
    const msg = String(e?.message || "");
    const category = /access denied|protected customer data|permission|scope/i.test(msg) ? "Berechtigung" :
      /cost|throttl/i.test(msg) ? "Abfragelimit" :
      /doesn't exist|does not exist|not defined|unknown field|not accepted/i.test(msg) ? "Schema" : "";
    return [code, category, field, path].filter(Boolean).join(" / ");
  }) : [];
  const cost = data?.extensions?.cost?.requestedQueryCost;
  const maxCost = data?.errors?.[0]?.extensions?.maxCost;
  console.error("Kundenstatus: GraphQL HTTP " + response.status +
    (errors.length ? " | " + errors.join("; ") : " | keine gültigen GraphQL-Daten") +
    (Number.isFinite(cost) ? " | Abfragekosten: " + cost : "") +
    (Number.isFinite(maxCost) ? " | Maximum: " + maxCost : ""));
}
let statusCachedAccess = null, statusAccessFlight = null;
async function statusAccessToken(config, rejectedToken = null) {
  if (config.token) return config.token; // gezielt hinterlegter Status-Token, falls vorhanden
  if (statusCachedAccess?.token === rejectedToken) statusCachedAccess=null;
  if (statusCachedAccess && statusCachedAccess.expiresAt>Date.now()) return statusCachedAccess.token;
  if (statusAccessFlight) return statusAccessFlight;
  statusAccessFlight=(async()=>{
    const controller=new AbortController();
    const timeout=setTimeout(()=>controller.abort(),12000);
    try {
      const response=await fetch("https://"+STATUS_SHOP+"/admin/oauth/access_token",{
        method:"POST", headers:{"Content-Type":"application/x-www-form-urlencoded"},
        body:new URLSearchParams({grant_type:"client_credentials",client_id:config.clientId,client_secret:config.secret}).toString(),
        signal:controller.signal
      });
      let data;
      try { data=await response.json(); }
      catch (_) {
        console.error("Kundenstatus: Token-Endpunkt HTTP "+response.status+" / keine JSON-Antwort.");
        throw new Error("Status-Tokenantwort nicht lesbar.");
      }
      if(!response.ok || typeof data.access_token!=="string" || !data.access_token ||
        !Number.isFinite(Number(data.expires_in)) || Number(data.expires_in)<=60) {
        console.error("Kundenstatus: Shopify-Token konnte nicht abgerufen werden (HTTP "+response.status+").");
        throw new Error("Status-Zugriffstoken nicht verfügbar.");
      }
      const scopes=new Set(String(data.scope||"").split(",").map(x=>x.trim()));
      const missing=["write_orders","write_customers","read_all_orders"].filter(x=>!scopes.has(x));
      if(missing.length || (!scopes.has("read_products") && !scopes.has("write_products"))) {
        console.error("Kundenstatus: erforderliche Shopify-Berechtigungen fehlen: "+(missing.join(",")||"read_products"));
        throw new Error("Status-Berechtigungen fehlen.");
      }
      statusCachedAccess={token:data.access_token,expiresAt:Date.now()+Number(data.expires_in)*1000-60000};
      return statusCachedAccess.token;
    }catch(error){
      statusTechnicalError("Token-Abruf fehlgeschlagen",error);
      throw error;
    }finally{clearTimeout(timeout);}
  })();
  try{return await statusAccessFlight;}
  finally{statusAccessFlight=null;}
}
async function statusShopify(config, query, variables) {
  let accessToken=await statusAccessToken(config);
  for(let attempt=0;attempt<2;attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);
    try {
      const response = await fetch("https://" + STATUS_SHOP + "/admin/api/" + STATUS_API_VERSION + "/graphql.json", {
        method:"POST",
        headers:{ "Content-Type":"application/json", "X-Shopify-Access-Token":accessToken },
        body:JSON.stringify({query,variables}), signal:controller.signal
      });
      // Nur bei ausdrücklicher Ablehnung des Tokens einmal erneut authentifizieren.
      if(response.status===401 && !config.token && attempt===0) {
        accessToken=await statusAccessToken(config,accessToken);
        continue;
      }
      let data;
      try { data=await response.json(); }
      catch (_) {
        console.error("Kundenstatus: GraphQL HTTP "+response.status+" / keine JSON-Antwort.");
        throw new Error("Status-GraphQL-Antwort nicht lesbar.");
      }
      if (!response.ok || data?.errors?.length || !data?.data) {
        statusGraphqlDiagnostic(response,data);
        throw new Error("Status API / GraphQL-Anfrage fehlgeschlagen.");
      }
      return data.data;
    } catch (error) {
      statusTechnicalError("GraphQL-Abruf fehlgeschlagen",error);
      throw error;
    } finally { clearTimeout(timeout); }
  }
  throw new Error("Status API nicht verfügbar.");
}
const STATUS_ORDER_FIELDS = `
  id name createdAt cancelledAt closed displayFinancialStatus
  customer { id }
  progress: metafield(namespace: "midlifeart", key: "submission_progress") { value compareDigest }
  lineItems(first: 20) {
    pageInfo { hasNextPage }
    nodes { title name currentQuantity customAttributes { key value } product { id } }
  }
`;
function statusDate(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value)) ? value : null;
}
function statusProgress(order) {
  try {
    const p = JSON.parse(order.progress?.value || "{}");
    return { print:statusDate(p?.print), cover:statusDate(p?.cover) };
  } catch (_) { return {print:null,cover:null}; }
}
function statusPaid(order) {
  return ["PAID", "PARTIALLY_REFUNDED"].includes(order.displayFinancialStatus);
}
function statusExcluded(order) {
  return !!order.cancelledAt || ["REFUNDED","VOIDED"].includes(order.displayFinancialStatus);
}
function statusClassify(order) {
  const lines = order.lineItems?.nodes || [];
  const print = []; let covers=0, ambiguous=false;
  for (const line of lines) {
    if (line.currentQuantity <= 0) continue;
    const title = String(line.title || line.name || "").trim();
    const props = new Map((line.customAttributes || []).map(kv => [kv.key, String(kv.value || "").trim()]));
    const variant = String(props.get("Variante") || "").toLowerCase();
    if (props.get("_mla_probeexemplar") === "1" || title === "Probeexemplar für dein Buch") {
      print.push("probeexemplar");
      if (line.currentQuantity !== 1) ambiguous=true;
    } else if (title.includes("Druckpaket: Buchdruck") || String(line.name||"").includes("Druckpaket: Buchdruck")) {
      if (variant === "mit midlifeart verkaufen" || variant === "veröffentlichen") print.push("verkaufen");
      else if (variant === "für dich drucken") print.push("fuer-dich");
      else { print.push("unbekannt"); ambiguous=true; }
      if (line.currentQuantity !== 1) ambiguous=true;
    } else if (line.product?.id === STATUS_COVER_PRODUCT ||
      title === "Professionelles Buchcover gestalten lassen – individuell & druckfertig") {
      covers += Number(line.currentQuantity) || 0;
    }
  }
  const relevant = print.length > 0 || covers > 0;
  if (!relevant) return null;
  if (order.lineItems?.pageInfo?.hasNextPage || print.length > 1 || covers > 1) ambiguous=true;
  return { print:print[0] || null, cover:covers>0, ambiguous, publication:print.includes("verkaufen") };
}
function statusOrderView(order, payout, config) {
  if (statusExcluded(order)) return null;
  const kind=statusClassify(order);
  if (!kind) return null;
  const progress=statusProgress(order);
  const legacy=Date.parse(order.createdAt)<config.start && !progress.print && !progress.cover;
  const tasks=[];
  if (kind.cover) tasks.push({key:"cover", label:"Cover-Briefing übermitteln", submittedAt:progress.cover});
  if (kind.print) tasks.push({key:"print", label:kind.publication?"Druckdaten und Buchinserat übermitteln":"Druckdaten übermitteln", submittedAt:progress.print});
  if (kind.publication) tasks.push({key:"payout", label:"Auszahlungskonto hinterlegen", submittedAt:payout});
  const allDone=tasks.length>0 && tasks.every(t=>!!t.submittedAt);
  let state;
  if (!statusPaid(order)) state="payment_pending";
  else if (kind.ambiguous) state="manual";
  else if (legacy) state=order.closed?"legacy_closed":"legacy";
  else if (allDone) state=order.closed?"completed":"received";
  else state="active";
  return {
    id:order.id, name:order.name, createdAt:order.createdAt, state,
    closed:!!order.closed, printType:kind.print, cover:kind.cover, publication:kind.publication,
    // Für Altbestellungen und komplexe Aufträge keine fiktiven offenen Aufgaben anzeigen.
    tasks:kind.ambiguous || legacy || !statusPaid(order) ? [] : tasks
  };
}
async function statusDashboard(config, customer) {
  const id="gid://shopify/Customer/"+customer;
  let cursor=null, payout=null, payoutOrderId=null, orders=[], more=false;
  // Kleine Seiten reduzieren die angeforderten GraphQL-Kosten der verschachtelten Bestellpositionen.
  // Unverändert bis zu 150 Bestellungen; normalerweise nur eine Anfrage pro Kundenkonto.
  for (let page=0;page<30;page++) {
    const data=await statusShopify(config,`
      query MidlifeartCustomerStatus($id: ID!, $cursor: String) {
        customer(id:$id) {
          id
          payout: metafield(namespace:"midlifeart", key:"payout_submitted_at") { value }
          orders(first:5, after:$cursor, reverse:true) {
            pageInfo { hasNextPage endCursor }
            nodes { ${STATUS_ORDER_FIELDS} }
          }
        }
      }`,{id,cursor});
    const c=data.customer;
    if (!c || c.id!==id) throw new CustomerStatusError(403,"Dieses Kundenkonto wurde nicht gefunden.");
    payout=statusDate(c.payout?.value);
    for(const order of c.orders.nodes || []) {
      if (order.customer?.id!==id || statusExcluded(order)) continue;
      const view=statusOrderView(order,payout,config);
      if (!view) continue;
      orders.push(view);
      if (!payoutOrderId && view.publication && statusPaid(order)) payoutOrderId=order.id;
    }
    more=!!c.orders.pageInfo.hasNextPage;
    cursor=c.orders.pageInfo.endCursor;
    if(!more || !cursor) break;
  }
  return {orders,payoutSubmittedAt:payout,payoutOrderId,hasMore:more};
}
app.get("/customer-status", async (req,res) => {
  res.set("Cache-Control","private, no-store, max-age=0");
  res.set("Pragma","no-cache");
  try {
    const config=statusConfig();
    const customer=statusIdentity(req,config);
    const dashboard=await statusDashboard(config,customer);
    res.status(200).json({ ...dashboard, token:statusIssueToken(customer,config) });
  } catch (error) {
    if (error instanceof CustomerStatusError) return res.status(error.httpStatus).json({error:error.message});
    console.error("Kundenstatus: Shopify-Abfrage fehlgeschlagen.");
    res.status(503).json({error:"Der Projektfortschritt ist vorübergehend nicht verfügbar."});
  }
});
function statusHeader(req,name) { return req.headers?.[name]; }
function statusOrderNumber(value) { return String(value||"").trim().replace(/^#/,""); }
async function statusLoadOrder(config, id, customer) {
  const data=await statusShopify(config,`
    query MidlifeartStatusOrder($id:ID!) { order(id:$id) { ${STATUS_ORDER_FIELDS} } }
  `,{id});
  const order=data.order;
  if(!order || order.id!==id || order.customer?.id!=="gid://shopify/Customer/"+customer ||
      statusExcluded(order) || !statusPaid(order)) {
    throw new CustomerStatusError(403,"Diese Bestellung steht für die Datenübermittlung nicht zur Verfügung.");
  }
  return order;
}
function statusValidateTask(order, kind, body, customer) {
  const type=statusClassify(order);
  if (!type) throw new CustomerStatusError(403,"Diese Leistung wurde nicht in der Bestellung gefunden.");
  if (kind==="payout") {
    if (!type.publication || String(body.customer_id||"")!==customer) {
      throw new CustomerStatusError(403,"Das Auszahlungskonto konnte nicht zugeordnet werden.");
    }
    return;
  }
  if (type.ambiguous) throw new CustomerStatusError(409,"Diese Bestellung enthält mehrere oder unklare Projekte. Bitte nutze unsere persönliche Unterstützung.");
  if (kind==="cover") {
    if (!type.cover || statusOrderNumber(body.orderNumber)!==statusOrderNumber(order.name)) {
      throw new CustomerStatusError(403,"Die Cover-Bestellung konnte nicht zugeordnet werden.");
    }
  } else if (kind==="print") {
    const expected=type.publication?"ja":"nein";
    if (!type.print || type.print!==String(body.bestellart||"").trim() ||
      String(body.inklusivleistungen||"").trim().toLowerCase()!==expected ||
      statusOrderNumber(body.bestellnummer)!==statusOrderNumber(order.name) ||
      String(body.customer_id||"")!==customer) {
      throw new CustomerStatusError(403,"Bestellnummer oder Bestellart stimmen nicht mit der Bestellung überein.");
    }
  } else throw new CustomerStatusError(400,"Unbekannte Aufgabe.");
}
async function statusPrepare(req, kind, body) {
  const signedToken=statusHeader(req,"x-midlifeart-status-token");
  const orderId=statusHeader(req,"x-midlifeart-order-id");
  if (signedToken === undefined && orderId === undefined) return null; // bisheriges Formular, kein Shopify-Schreibzugriff
  try {
    const config=statusConfig();
    const customer=statusReadToken(signedToken,config);
    if (!/^gid:\/\/shopify\/Order\/\d{1,20}$/.test(orderId || "")) {
      throw new CustomerStatusError(400,"Bitte wähle eine gültige Bestellung.");
    }
    const order=await statusLoadOrder(config,orderId,customer);
    statusValidateTask(order,kind,body,customer);
    return {config, customer, orderId, kind, expectedPrintType:statusClassify(order)?.print};
  } catch(error) {
    if (error instanceof CustomerStatusError) throw error;
    throw new CustomerStatusError(503,"Die Bestellung konnte momentan nicht verifiziert werden. Es wurde noch nichts übermittelt.");
  }
}
async function statusSetMetafield(config, input) {
  const data=await statusShopify(config,`
    mutation MidlifeartStatusSave($fields:[MetafieldsSetInput!]!) {
      metafieldsSet(metafields:$fields) { userErrors { code message } }
    }`,{fields:[input]});
  const errors=data.metafieldsSet?.userErrors;
  if (!Array.isArray(errors)) throw new Error("Status-Mutation unvollständig.");
  return errors;
}
async function statusRecord(ctx, at) {
  // Nach erfolgreichem Mailversand erneut prüfen; zwischenzeitliche Stornos respektieren.
  if (ctx.kind==="payout") {
    const order=await statusLoadOrder(ctx.config,ctx.orderId,ctx.customer);
    if (!statusClassify(order)?.publication) throw new Error("Auszahlungskonto nicht mehr zugeordnet.");
    const id="gid://shopify/Customer/"+ctx.customer;
    for(let n=0;n<3;n++) {
      const current=await statusShopify(ctx.config,`
        query MidlifeartPayoutStatus($id:ID!) {
          customer(id:$id) { id payout: metafield(namespace:"midlifeart",key:"payout_submitted_at") { value compareDigest } }
        }`,{id});
      const c=current.customer;
      if(!c || c.id!==id) throw new Error("Kundenkonto nicht gefunden.");
      const previous=statusDate(c.payout?.value);
      if(previous && Date.parse(previous)>=Date.parse(at)) return;
      const errors=await statusSetMetafield(ctx.config,{
        ownerId:id, namespace:STATUS_NAMESPACE, key:STATUS_PAYOUT_KEY,
        type:"date_time", value:at, compareDigest:c.payout?.compareDigest ?? null
      });
      if(!errors.length) return;
      if(!errors.every(e=>e.code==="STALE_OBJECT")) throw new Error("Status konnte nicht gespeichert werden.");
    }
    throw new Error("Konflikt beim Speichern des Auszahlungskontos.");
  }
  // Optimistische Sperre: gleichzeitig übermittelte Cover-/Druckdaten überschreiben einander nicht.
  for(let n=0;n<3;n++) {
    const order=await statusLoadOrder(ctx.config,ctx.orderId,ctx.customer);
    const type=statusClassify(order);
    if (!type || type.ambiguous || (ctx.kind==="cover"?!type.cover:(!type.print || type.print!==ctx.expectedPrintType))) throw new Error("Aufgabe nicht mehr zugeordnet.");
    const next=statusProgress(order);
    if (!next[ctx.kind] || Date.parse(at)>Date.parse(next[ctx.kind])) next[ctx.kind]=at;
    const errors=await statusSetMetafield(ctx.config,{
      ownerId:ctx.orderId, namespace:STATUS_NAMESPACE, key:STATUS_ORDER_KEY,
      type:"json", value:JSON.stringify(next), compareDigest:order.progress?.compareDigest ?? null
    });
    if(!errors.length) return;
    if(!errors.every(e=>e.code==="STALE_OBJECT")) throw new Error("Status konnte nicht gespeichert werden.");
  }
  throw new Error("Konflikt beim Speichern des Projektstatus.");
}
async function statusReceipt(ctx) {
  if (!ctx) return {}; // bisherige Antwort unverändert
  const submittedAt=new Date().toISOString();
  try {
    await statusRecord(ctx,submittedAt);
    return {statusSaved:true,submittedAt};
  } catch (_) {
    // Die Mail wurde bereits erfolgreich an Brevo übergeben. NICHT erneut absenden lassen.
    console.error("Kundenstatus: Versand erfolgreich, Status konnte nicht dauerhaft gespeichert werden.");
    return {statusSaved:false,submittedAt,warning:"Deine Übermittlung war erfolgreich; der dauerhafte Projektstatus konnte momentan nicht aktualisiert werden."};
  }
}
function statusHandleError(res,error) {
  if (!(error instanceof CustomerStatusError)) return false;
  res.status(error.httpStatus).json({error:error.message});
  return true;
}

/** Auszahlungskonto-Formular */
app.post("/submit", upload.none(), async (req, res) => {
  try {
    const formData = req.body || {};

    // Bestehende Bankdaten bleiben unverändert.
    const kontoinhaber = String(formData.kontoinhaber || "").trim();
    const bank = String(formData.bank || "").trim();
    const iban = String(formData.iban || "").trim().replace(/\s+/g, "").toUpperCase();

    // Neuer steuerlicher Status aus dem Kundenbereich.
    const steuerstatus = String(formData.steuerstatus || "").trim();
    const steuerId = String(formData.steuer_id || "").trim();
    const steuerstatusGueltigAb = String(
      formData.steuerstatus_gueltig_ab || ""
    ).trim();

    const erlaubteSteuerstatus = [
      "privatperson",
      "kleinunternehmer",
      "regelbesteuert",
    ];

    if (!isAgbAccepted(formData.agbAccepted)) {
      return res.status(400).json({
        error: "Bitte akzeptiere die AGB, um fortzufahren.",
      });
    }

    // Serverseitige Pflichtprüfung, damit auch direkte Requests keine
    // unvollständigen Auszahlungskonten erzeugen.
    if (!kontoinhaber || !bank || !iban) {
      return res.status(400).json({
        error: "Bitte fülle alle Bankdaten vollständig aus.",
      });
    }

    if (!/^[A-Z]{2}[0-9]{2}[A-Z0-9]{11,30}$/.test(iban)) {
      return res.status(400).json({
        error: "Bitte gib eine gültige IBAN ein.",
      });
    }

    if (!erlaubteSteuerstatus.includes(steuerstatus)) {
      return res.status(400).json({
        error: "Bitte wähle deinen steuerlichen Status aus.",
      });
    }

    if (!/^\d{4}-\d{2}-\d{2}$/.test(steuerstatusGueltigAb)) {
      return res.status(400).json({
        error: "Bitte gib an, ab wann dein Steuerstatus gilt.",
      });
    }

    const [gueltigJahr, gueltigMonat, gueltigTag] =
      steuerstatusGueltigAb.split("-").map(Number);

    const gueltigDatum = new Date(
      Date.UTC(gueltigJahr, gueltigMonat - 1, gueltigTag)
    );

    if (
      gueltigDatum.getUTCFullYear() !== gueltigJahr ||
      gueltigDatum.getUTCMonth() !== gueltigMonat - 1 ||
      gueltigDatum.getUTCDate() !== gueltigTag
    ) {
      return res.status(400).json({
        error: "Das Datum für den Steuerstatus ist ungültig.",
      });
    }

    const brauchtSteuerId =
      steuerstatus === "kleinunternehmer" ||
      steuerstatus === "regelbesteuert";

    if (brauchtSteuerId && !steuerId) {
      return res.status(400).json({
        error: "Bitte gib deine Steuernummer oder USt-IdNr. an.",
      });
    }

    // Werte normalisieren, ohne die bestehende Formular-/Mail-Kette zu ändern.
    formData.kontoinhaber = kontoinhaber;
    formData.bank = bank;
    formData.iban = iban;
    formData.steuerstatus = steuerstatus;
    formData.steuerstatus_gueltig_ab = steuerstatusGueltigAb;
    formData.agbAccepted = "Ja";
    formData.agbVersion = AGB_VERSION;
    formData.agbAcceptedAt = new Date().toISOString();

    if (brauchtSteuerId) {
      formData.steuer_id = steuerId;
    } else {
      delete formData.steuer_id;
    }

    const labels = {
      kontoinhaber: "Kontoinhaber",
      bank: "Bank",
      iban: "IBAN",
      steuerstatus: "Steuerstatus",
      steuer_id: "Steuernummer/USt-IdNr.",
      steuerstatus_gueltig_ab: "Steuerstatus gültig ab",
      customer_id: "Shopify-Kunden-ID",
      customer_email: "Shopify-Kunden-E-Mail",
      customer_name: "Shopify-Kundenname",
      agbAccepted: "AGB akzeptiert",
      agbVersion: "AGB-Version",
      agbAcceptedAt: "AGB akzeptiert am",
    };

    let text = "Neue Auszahlungskonto Übermittlung:\n\n";
    for (const key in formData) {
      const label = labels[key] || key;
      text += `${label}: ${formData[key]}\n`;
    }

    const statusContext = await statusPrepare(req, "payout", formData);
    await sendBrevoMail({
      to: RECEIVER_EMAIL,
      subject: "Neue Bankdaten vom Kunden",
      text,
    });

    res.status(200).json({
      message: "Auszahlungsdaten erfolgreich gesendet.",
      ...(await statusReceipt(statusContext)),
    });
  } catch (error) {
    if (statusHandleError(res,error)) return;
    console.error("Fehler bei /submit:", error);
    res.status(500).json({ error: "Fehler beim E-Mail-Versand." });
  }
});

/** Druckdaten Upload (Cover+Inhalt+Autorenbild optional) */
app.post(
  "/upload",
  upload.fields([
    { name: "cover", maxCount: 1 },
    { name: "inhalt", maxCount: 1 },
    { name: "autorenbild", maxCount: 1 },
  ]),
  async (req, res) => {
    try {
      const data = req.body || {};
      const files = req.files || {};

      // ✅ AGB Pflichtprüfung (serverseitig)
      if (!isAgbAccepted(data.agbAccepted)) {
        console.log("🛑 Druckdaten blockiert: AGB nicht akzeptiert");
        return res.status(400).json({
          error: "Bitte akzeptiere die AGB, um fortzufahren.",
        });
      }

      // ✅ Pflichtdateien prüfen (serverseitig)
      const cover = files.cover?.[0];
      const inhalt = files.inhalt?.[0];
      const autorenbild = files.autorenbild?.[0];

      if (!cover || !inhalt) {
        return res.status(400).json({
          error: "Bitte lade Buchcover (PDF) und Buchinhalt (PDF) hoch.",
        });
      }

      // ✅ Wenn Autorendruck (Inklusivleistungen = Ja), müssen Inserat-Pflichtfelder vorhanden sein
      const istAutorendruck = String(data.inklusivleistungen || "").trim().toLowerCase() === "ja";
      if (istAutorendruck) {
        const requiredFields = [
          ["buchtitel", "Bitte trage den Buchtitel ein."],
          ["verkaufspreis", "Bitte trage den Verkaufspreis ein."],
          ["genre", "Bitte wähle ein Genre aus."],
          ["inhaltsangabe", "Bitte trage eine Buchbeschreibung ein."],
          ["autorname", "Bitte trage den Autor:innenname ein."],
        ];

        for (const [key, msg] of requiredFields) {
          if (!String(data[key] || "").trim()) {
            return res.status(400).json({ error: msg });
          }
        }
      }

      // Bestellart für die interne Mail lesbar ausgeben.
      // Die bestehende Upload-/Inklusivleistungen-Logik bleibt unverändert.
      const bestellartLabels = {
        "fuer-dich": "Für dich drucken",
        verkaufen: "Mit Midlifeart verkaufen",
        probeexemplar: "Probeexemplar",
      };
      const bestellartRaw = String(data.bestellart || "").trim();
      const bestellartLabel = bestellartLabels[bestellartRaw] || bestellartRaw || "-";

      // Mailtext bauen
      let text = "Neuer Druckdaten-Upload (Kundenbereich):\n\n";
      text += `Bestellart: ${bestellartLabel}\n`;
      text += `Inklusivleistungen: ${data.inklusivleistungen || "-"}\n`;
      text += `Bestellnummer: ${data.bestellnummer || "-"}\n`;
      text += `Buchtitel: ${data.buchtitel || "-"}\n`;
      text += `Verkaufspreis: ${data.verkaufspreis || "-"}\n`;
      text += `Genre: ${data.genre || "-"}\n`;
      text += `Buchbeschreibung: ${data.inhaltsangabe || "-"}\n`;
      text += `Autor:innenname: ${data.autorname || "-"}\n`;
      text += `Autoreninfo: ${data.autoreninfo || "-"}\n`;
      text += `Kontakt-E-Mail: ${data.contactEmail || "-"}\n`;
      text += `AGB akzeptiert: Ja\n`;
      text += `AGB-Version: ${AGB_VERSION}\n`;
      text += `AGB akzeptiert am: ${new Date().toISOString()}\n`;

      text += `\n--- Dateien ---\n`;
      text += `Buchcover: ${cover?.originalname || "-"}\n`;
      text += `Buchinhalt: ${inhalt?.originalname || "-"}\n`;
      text += `Autorenbild: ${autorenbild?.originalname || "-"}\n`;

      // Attachments (Base64)
      const att = [];
      const fileList = [cover, inhalt, autorenbild].filter(Boolean);

      // Kein Erfolg ohne alle Anhänge: Anfrage ablehnen, statt eine unvollständige Mail zu senden.
      if (totalBytes(fileList) > MAX_ATTACH_BYTES) {
        return res.status(413).json({
          error: "Deine Dateien dürfen zusammen höchstens 20 MB groß sein. Bitte verkleinere sie oder kontaktiere uns.",
        });
      }
      att.push({ name: cover.originalname, contentBase64: cover.buffer.toString("base64") });
      att.push({ name: inhalt.originalname, contentBase64: inhalt.buffer.toString("base64") });
      if (autorenbild) att.push({ name: autorenbild.originalname, contentBase64: autorenbild.buffer.toString("base64") });

      const statusContext = await statusPrepare(req, "print", data);
      await sendBrevoMail({
        to: RECEIVER_EMAIL,
        subject: "Neuer Druckdaten-Upload vom Kunden",
        text,
        replyTo: data.contactEmail || undefined,
        attachments: att,
      });

      res.status(200).json({ message: "Upload erfolgreich übermittelt.", ...(await statusReceipt(statusContext)) });
    } catch (error) {
      if (statusHandleError(res,error)) return;
      console.error("Fehler bei /upload:", error);
      res.status(500).json({ error: "Upload fehlgeschlagen." });
    }
  }
);

/** Nachbestellung bereits gedruckter Buchprojekte */
app.post("/reorder-request", upload.none(), async (req, res) => {
  try {
    const {
      bestellnummer = "",
      anfrage_typ = "",
      anzahl = "",
      lieferziel = "",
      anmerkungen = "",
      buchtitel = "",
      contactEmail = "",
      customer_id = "",
      customer_email = "",
      customer_name = "",
      agbAccepted = "",
      agbVersion = "",
    } = req.body || {};

    const orderNumber = String(bestellnummer).trim();
    const bookTitle = String(buchtitel).trim();
    const email = String(contactEmail).trim();
    // Die neue Anfrage benötigt noch keine Bestellung. Alte Formularversionen
    // bleiben während der Umstellung weiterhin kompatibel.
    const isInquiry = anfrage_typ === "nachbestellung" ||
      [anzahl, lieferziel, anmerkungen].some(value => value !== "");
    const quantity = String(anzahl).trim();
    const destination = lieferziel === "zuhause" ? "Zu mir nach Hause" :
      lieferziel === "midlifeart" ? "Zu Midlifeart – für den weiteren Verkauf" : "";
    const notes = String(anmerkungen).trim();

    if (!isAgbAccepted(agbAccepted)) {
      return res.status(400).json({
        error: "Bitte akzeptiere die AGB, um fortzufahren.",
      });
    }

    if (!isInquiry && !orderNumber) {
      return res.status(400).json({
        error: "Bitte trage deine Bestellnummer ein.",
      });
    }

    if (!bookTitle) {
      return res.status(400).json({
        error: "Bitte trage den Buchtitel der Nachbestellung ein.",
      });
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({
        error: "Bitte trage eine gültige Kontakt-E-Mail ein.",
      });
    }

    if (isInquiry) {
      if (!/^[1-9]\d*$/.test(quantity) || !Number.isSafeInteger(Number(quantity))) {
        return res.status(400).json({error: "Bitte gib eine gültige Anzahl an Exemplaren ein."});
      }
      if (!destination) {
        return res.status(400).json({error: "Bitte wähle aus, wohin die Bücher geliefert werden sollen."});
      }
      if (notes.length > 2000) {
        return res.status(400).json({error: "Bitte kürze deine Anmerkungen auf höchstens 2000 Zeichen."});
      }
    }

    const text =
      `Neue Nachbestellung (Kundenbereich)\n\n` +
      (isInquiry ? "Anfrage – Bestellung muss noch manuell angelegt werden.\n" :
        `Neue Bestellnummer: ${orderNumber}\n`) +
      `Bestehendes Buchprojekt: ${bookTitle}\n` +
      (isInquiry ? `Exemplare: ${quantity}\nLieferziel: ${destination}\nAnmerkungen: ${notes || "-"}\n` : "") +
      `Kontakt-E-Mail: ${email}\n` +
      `Shopify-Kunde: ${String(customer_name || "-").trim() || "-"}\n` +
      `Shopify-Kunden-E-Mail: ${String(customer_email || "-").trim() || "-"}\n` +
      `Shopify-Kunden-ID: ${String(customer_id || "-").trim() || "-"}\n` +
      `AGB akzeptiert: Ja\n` +
      `AGB-Version: ${AGB_VERSION}\n` +
      `AGB akzeptiert am: ${new Date().toISOString()}\n\n` +
      `Hinweis: Für diese Nachbestellung sollen die bereits freigegebenen ` +
      `Druckdaten des genannten Buchprojekts erneut verwendet werden.\n`;

    await sendBrevoMail({
      to: RECEIVER_EMAIL,
      subject: isInquiry ? `Nachbestellung: ${bookTitle}` : `Nachbestellung: ${bookTitle} – ${orderNumber}`,
      text,
      replyTo: email,
    });

    res.status(200).json({
      ok: true,
      message: isInquiry ? "Nachbestellung erfolgreich angefragt." : "Nachbestellung erfolgreich übermittelt.",
    });

  } catch (error) {
    console.error("Fehler bei /reorder-request:", error);

    res.status(500).json({
      error: "Nachbestellung konnte nicht übermittelt werden.",
    });
  }
});


/** Buchinserat-Formular (optional Autor:innenbild) */
app.post("/inserat", upload.single("autorenbild"), async (req, res) => {
  try {
    const formData = req.body || {};
    const datei = req.file;

    const labels = {
      buchtitel: "Buchtitel",
      inhaltsangabe: "Inhaltsangabe",
      autorenname: "Autor:innenname",
      autoreninfo: "Autoreninfo",
      verkaufspreis: "Verkaufspreis",
      genre: "Genre",
      contactEmail: "Kontakt-E-Mail",
    };

    let text = "Neues Buchinserat vom Kunden:\n\n";
    for (const key in formData) {
      const label = labels[key] || key;
      text += `${label}: ${formData[key]}\n\n`;
    }

    const attachments = [];
    if (datei && datei.buffer && datei.size <= MAX_ATTACH_BYTES) {
      attachments.push({
        name: datei.originalname || "autorenbild.jpg",
        contentBase64: datei.buffer.toString("base64"),
      });
    } else if (datei) {
      text += "\n⚠️ Hinweis: Autorenbild war zu groß und wurde nicht als Anhang versendet.\n";
    }

    await sendBrevoMail({
      to: RECEIVER_EMAIL,
      subject: "Neues Buchinserat eingegangen",
      text,
      replyTo: formData.contactEmail || undefined,
      attachments,
    });

    res.status(200).json({ message: "Inserat erfolgreich gesendet." });
  } catch (error) {
    console.error("Fehler bei /inserat:", error);
    res.status(500).json({ error: "Fehler beim Inserat-Versand." });
  }
});

/** Cover-Briefing Formular (multipart/form-data) */
app.post("/cover-order", upload.array("files", 20), async (req, res) => {
  try {
    const {
      name = "-",
      orderNumber = "-",
      bookTitle = "-",
      bookFormat = "-",
      customFormat = "",
      pageCount = "-",
      blurb = "-",
      notes = "-",
      contactEmail = "-",
      agbAccepted = "",
      agbVersion = "",
    } = req.body || {};

    if (!isAgbAccepted(agbAccepted)) {
      return res.status(400).json({
        error: "Bitte akzeptiere die AGB, um fortzufahren.",
      });
    }

    const files = req.files || [];

    // Bei "Anderes Format" das frei eingegebene Maß lesbar in der Mail ausgeben.
    // Die bestehenden Feldnamen und der restliche Cover-Workflow bleiben unverändert.
    const resolvedBookFormat =
      bookFormat === "Anderes Format" && String(customFormat).trim()
        ? `${bookFormat}: ${String(customFormat).trim()}`
        : bookFormat;

    let text =
      `Neues Cover-Briefing (Kundenbereich)\n` +
      `Absender:        ${name}\n` +
      `Bestellnummer:   ${orderNumber}\n` +
      `Buchtitel:       ${bookTitle}\n` +
      `Buchformat:      ${resolvedBookFormat}\n` +
      `Seitenzahl:      ${pageCount}\n` +
      `Kontakt-E-Mail:  ${contactEmail}\n` +
      `AGB akzeptiert:  Ja\n` +
      `AGB-Version:     ${AGB_VERSION}\n` +
      `AGB akzeptiert am: ${new Date().toISOString()}\n\n` +
      `Kurzbeschreibung (optional):\n${blurb}\n\n` +
      `Wünsche & Erklärungen:\n${notes}\n\n` +
      `Anhänge: ${files.length} Datei(en)\n` +
      `${files.map((f, i) => `  - [${i + 1}] ${f.originalname} (${f.mimetype}, ${f.size} Bytes)`).join("\n")}\n`;

    const attachments = [];
    if (totalBytes(files) > MAX_ATTACH_BYTES) {
      return res.status(413).json({
        error: "Deine Dateien dürfen zusammen höchstens 20 MB groß sein. Bitte verkleinere sie oder kontaktiere uns.",
      });
    }
    files.forEach((f) => {
      attachments.push({
        name: f.originalname || "upload",
        contentBase64: f.buffer.toString("base64"),
      });
    });

    const statusContext = await statusPrepare(req, "cover", req.body || {});
    if (statusContext) {
      const body = req.body || {};
      const required = ["name","orderNumber","bookTitle","bookFormat","pageCount","notes","contactEmail"];
      if (required.some(key => !String(body[key] || "").trim()) ||
          !Number.isInteger(Number(body.pageCount)) || Number(body.pageCount)<1 ||
          (body.bookFormat==="Anderes Format" && !String(body.customFormat||"").trim())) {
        return res.status(400).json({error:"Bitte fülle das Cover-Briefing vollständig und korrekt aus."});
      }
    }
    await sendBrevoMail({
      to: RECEIVER_EMAIL,
      subject: "Neues Cover-Briefing vom Kunden",
      text,
      replyTo: contactEmail !== "-" ? contactEmail : undefined,
      attachments,
    });

    res.status(200).json({ ok: true, message: "Cover-Briefing übermittelt.", ...(await statusReceipt(statusContext)) });
  } catch (error) {
    if (statusHandleError(res,error)) return;
    console.error("Fehler bei /cover-order:", error);
    res.status(500).json({ error: "Cover-Briefing konnte nicht gesendet werden." });
  }
});

/** ISBN-Service Formular */
app.post("/isbn-order", upload.none(), async (req, res) => {
  try {

    const {
      name = "-",
      orderNumber = "-",
      bookTitle = "-",
      subtitle = "-",
      authorName = "-",
      language = "-",
      publicationYear = "-",
      contactEmail = "-"
    } = req.body || {};

    const text =
      `Neue ISBN-Anfrage (Kundenbereich)\n\n` +
      `Name: ${name}\n` +
      `Bestellnummer: ${orderNumber}\n` +
      `Buchtitel: ${bookTitle}\n` +
      `Untertitel: ${subtitle}\n` +
      `Autor: ${authorName}\n` +
      `Sprache: ${language}\n` +
      `Erscheinungsjahr: ${publicationYear}\n` +
      `Kontakt-E-Mail: ${contactEmail}\n`;

    await sendBrevoMail({
      to: RECEIVER_EMAIL,
      subject: "Neue ISBN-Anfrage vom Kunden",
      text,
      replyTo: contactEmail !== "-" ? contactEmail : undefined
    });

    res.status(200).json({
      message: "ISBN-Daten erfolgreich übermittelt."
    });

  } catch (error) {
    console.error("Fehler bei /isbn-order:", error);
    res.status(500).json({
      error: "ISBN-Daten konnten nicht gesendet werden."
    });
  }
});

/** Rücksende-Anfrage (application/json) */
app.post("/return-request", async (req, res) => {
  try {
    const {
      name = "-",
      orderNumber = "-",
      quantity = "-",
      address = {},
      contactEmail = "-",
      notes = "",
      agbAccepted = "",
      agbVersion = "",
    } = req.body || {};

    if (!isAgbAccepted(agbAccepted)) {
      return res.status(400).json({
        error: "Bitte akzeptiere die AGB, um fortzufahren.",
      });
    }

    const { name: addrName = "", street = "", zip = "", city = "", country = "" } = address || {};

    const text =
      `Neue Rücksende-Anfrage (Kundenbereich)\n` +
      `Absender:        ${name}\n` +
      `Bestell/Projekt: ${orderNumber}\n` +
      `Anzahl Bücher:   ${quantity}\n` +
      `Kontakt-E-Mail:  ${contactEmail}\n` +
      `AGB akzeptiert:  Ja\n` +
      `AGB-Version:     ${AGB_VERSION}\n` +
      `AGB akzeptiert am: ${new Date().toISOString()}\n` +
      `Rücksende-Adresse:\n` +
      `  ${addrName}\n  ${street}\n  ${zip} ${city}\n  ${country}\n\n` +
      `Notizen:\n${notes || "(keine)"}\n`;

    await sendBrevoMail({
      to: RECEIVER_EMAIL,
      subject: "Neue Rücksende-Anfrage vom Kunden",
      text,
      replyTo: contactEmail !== "-" ? contactEmail : undefined,
    });

    res.status(200).json({ ok: true, message: "Rücksende-Anfrage übermittelt." });
  } catch (error) {
    console.error("Fehler bei /return-request:", error);
    res.status(500).json({ error: "Rücksende-Anfrage konnte nicht gesendet werden." });
  }
});

/** Projekte aus Shopify Kunden-Metafeldern holen */
app.get("/get-projekte", async (req, res) => {
  try {
    console.log("Starte /get-projekte...");

    const response = await fetch(
"https://7456d9-4.myshopify.com/admin/api/2023-10/customers.json?fields=id,email",
      {
        method: "GET",
        headers: {
          "Content-Type": "application/json",
          "X-Shopify-Access-Token": process.env.SHOPIFY_ADMIN_API_TOKEN,
        },
      }
    );

    const data = await response.json();
    if (!response.ok) {
      console.error("Fehler beim Laden der Kunden:", data);
      return res.status(500).json({ error: "Fehler beim Laden der Kunden", details: data });
    }

    const kunden = data.customers || [];
    const projektliste = [];

    for (const kunde of kunden) {
      const metaRes = await fetch(
`https://7456d9-4.myshopify.com/admin/api/2023-10/customers/${kunde.id}/metafields.json`,
        {
          headers: {
            "X-Shopify-Access-Token": process.env.SHOPIFY_ADMIN_API_TOKEN,
            "Content-Type": "application/json",
          },
        }
      );

      const metaData = await metaRes.json();
      if (!metaRes.ok) continue;

      const metas = metaData.metafields || [];
      const projekt = metas.find((x) => x.namespace === "dashboard" && x.key === "projekt");
      const buchtitel = metas.find((x) => x.namespace === "dashboard" && x.key === "buchtitel");

      if (projekt && buchtitel) {
        projektliste.push({
          id: kunde.id,
          email: kunde.email,
          projekt: projekt.value,
          buchtitel: buchtitel.value,
        });
      }
    }

    res.json(projektliste);
  } catch (error) {
    console.error("Fehler bei /get-projekte:", error);
    res.status(500).json({ error: "Fehler beim Holen der Projekte", details: error.message });
  }
});

/** Ping */
app.get("/ping", (req, res) => {
  res.status(200).json({ message: "Server wach" });
});

/** Cleanup / Scan / Diag */
app.get("/cleanup", async (req, res) => {
  try {
    const SECRET = process.env.CLEANUP_SECRET;
    if (!SECRET || req.query.secret !== SECRET) return res.status(401).send("Unauthorized");
    const result = await cleanupProducts();
    res.json({ ok: true, ...result });
  } catch (e) {
    console.error("Cleanup error:", e);
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get("/cleanup/scan", async (req, res) => {
  try {
    const SECRET = process.env.CLEANUP_SECRET;
    if (!SECRET || req.query.secret !== SECRET) return res.status(401).send("Unauthorized");
    const items = await scanMarked();
    res.json({ ok: true, found: items.length, items });
  } catch (e) {
    console.error("Scan error:", e);
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get("/cleanup/diag", async (req, res) => {
  try {
    const SECRET = process.env.CLEANUP_SECRET;
    if (!SECRET || req.query.secret !== SECRET) return res.status(401).send("Unauthorized");

const shop = "7456d9-4.myshopify.com";
    const tokenName = process.env.SHOPIFY_ADMIN_API_TOKEN
      ? "SHOPIFY_ADMIN_API_TOKEN"
      : process.env.SHOPIFY_ADMIN_API_TOKEN_KONFIGURATOR
      ? "SHOPIFY_ADMIN_API_TOKEN_KONFIGURATOR"
      : "NONE";

    const token = process.env.SHOPIFY_ADMIN_API_TOKEN || process.env.SHOPIFY_ADMIN_API_TOKEN_KONFIGURATOR;

    const r = await fetch(`https://${shop}/admin/api/2023-10/products.json?limit=5&status=any`, {
      headers: {
        "X-Shopify-Access-Token": token,
        "Content-Type": "application/json",
      },
    });

    const txt = await r.text();
    let j = {};
    try { j = txt ? JSON.parse(txt) : {}; } catch { j = { raw: txt }; }

    if (!r.ok) {
      return res.json({ ok: true, shop, usingTokenEnv: tokenName, apiStatus: `${r.status}`, error: j.errors || j });
    }

    const prods = j.products || [];
    res.json({
      ok: true,
      shop,
      usingTokenEnv: tokenName,
      apiStatus: `${r.status}`,
      sampleCount: prods.length,
      sampleTitles: prods.map((p) => p.title).slice(0, 5),
      error: null,
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

/**
 * Sicherheits-Sperre: veralteter, nicht preisvalidierter Produkt-Endpunkt.
 * Die frühere Route übernahm title/price/shippingRequired direkt aus dem Browser.
 * Kaufbare Druckpakete dürfen ausschließlich über /create-product-v33 erstellt werden.
 * Achtung vor Freigabe: Prüfen, ob andere Frontends die Legacy-Route verwenden.
 */
app.post("/create-product", (req, res) => {
  res.set("Cache-Control", "no-store");
  return res.status(410).json({
    error: "Dieser Bestellweg wurde aktualisiert. Bitte lade die Seite neu.",
  });
});

/**
 * Buchdruck-Konfigurator V33
 *
 * - Aktuelle Preise ausschließlich serverseitig aus pricing-v33.js.
 * - Für dich drucken: Druck-Verkaufspreis = WMD-Brutto / 0,65 (35 % Marge).
 * - Mit Midlifeart verkaufen: Druck-Verkaufspreis = WMD-Brutto / 0,55 (45 % Marge).
 * - Keine pauschalen 17 €; Qualitätskontrolle optional +29 €.
 * - Ohne Qualitätskontrolle: keine persönliche Druckfreigabe.
 * - Die alten V31/V32-Endpunkte bleiben bewusst gesperrt.
 *
 * Die Preisformel und die eigentliche Optionsvalidierung liegen zentral in
 * konfigurator/pricing-v33.js (nutzt pricing-v31.js als Tabellenbasis).
 */
app.post(["/create-product-v31", "/create-product-v32"], (req, res) => {
  res.set("Cache-Control", "no-store");
  return res.status(410).json({
    error: "Der Konfigurator wurde aktualisiert. Bitte lade die Buchdruckseite neu und berechne den Preis erneut.",
  });
});

app.post("/create-product-v33", async (req, res) => {
  res.set("Cache-Control", "no-store");

  let calculation;
  try {
    calculation = require("./konfigurator/pricing-v33").priceFor(req.body?.configuration);
  } catch (error) {
    if (error?.status === 400) {
      return res.status(400).json({ error: error.message });
    }
    console.error("V33 Preisvalidierung:", error?.message || error);
    return res.status(500).json({ error: "Buchpreis konnte nicht berechnet werden." });
  }

  // Keine Pflichtbestätigung: Die Auswahl der Qualitätskontrolle wird als
  // Bestelleigenschaft dokumentiert. Die AGB-Prüfungen anderer Formulare
  // bleiben davon vollständig unberührt.
  // Niemals einen vom Browser gesendeten Verkaufspreis übernehmen.
  if (
    !Number.isSafeInteger(req.body?.expectedTotalCents) ||
    req.body.expectedTotalCents !== calculation.totalCents
  ) {
    return res.status(409).json({
      error: "Der Buchpreis hat sich geändert. Bitte lade die Seite neu.",
    });
  }

  try {
    const result = await createProduct({
      title: "Druckpaket: Buchdruck",
      price: calculation.totalEuros,
      shippingRequired: calculation.shippingRequired,
    });

    const orderProperties = {
      ...calculation.orderProperties,
      Druckfreigabe: calculation.config.extras.check
        ? "Nach Korrekturabzug durch Kunden"
        : "Ohne persönliche Druckfreigabe",
    };

    return res.status(200).json({
      message: "Produkt erfolgreich erstellt",
      produktId: result.legacyVariantId,
      productId: result.productId,
      variantId: result.variantId,
      legacyVariantId: result.legacyVariantId,
      totalCents: calculation.totalCents,
      orderProperties,
    });
  } catch (error) {
    console.error("V33 Produktanlage:", error?.message || error);
    return res.status(500).json({ error: "Produkt konnte nicht erstellt werden." });
  }
});


/** Kontaktformular (Brevo API) + erweiterter Spam-Schutz + Datei-Upload */

// Einfaches Rate-Limit nur für das Kontaktformular.
// Speicherung im RAM – beeinflusst keine anderen Serverfunktionen.
const kontaktRateLimit = new Map();

function kontaktGetIp(req) {
  const forwarded = String(req.headers["x-forwarded-for"] || "")
    .split(",")[0]
    .trim();

  return forwarded || req.ip || "unknown";
}

function kontaktIsRateLimited(req) {
  const ip = kontaktGetIp(req);
  const now = Date.now();

  // 15 Minuten
  const windowMs = 15 * 60 * 1000;

  // Maximal 5 Versuche innerhalb dieses Zeitraums
  const maxRequests = 5;

  const previous = kontaktRateLimit.get(ip) || [];

  const recent = previous.filter(
    timestamp => now - timestamp < windowMs
  );

  recent.push(now);
  kontaktRateLimit.set(ip, recent);

  return recent.length > maxRequests;
}


/**
 * Spam-Punktesystem.
 *
 * Wichtig:
 * Ein einzelnes Wort wie "WhatsApp", "Marketing"
 * oder "Bestellungen" blockiert NICHT automatisch.
 *
 * Erst mehrere typische Merkmale zusammen ergeben
 * genügend Punkte für eine Blockierung.
 */
function kontaktSpamScore({
  contact_name,
  contact_email,
  contact_subject,
  contact_message
}) {

  const text = [
    contact_name,
    contact_email,
    contact_subject,
    contact_message
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

  let score = 0;
  const reasons = [];


  function add(points, reason) {
    score += points;
    reasons.push(reason);
  }


  // Typische Marketing-/Akquise-Angebote
  if (
    /\b(marketing|marketer|marketingstrategie|marketing strategy|e-?commerce marketing|youtube marketing|tiktok marketing)\b/i.test(text)
  ) {
    add(2, "Marketing-Angebot");
  }


  // Versprechen, Bestellungen / Verkäufe zu generieren
  if (
    /\b(generate|generieren|bringen|bring|drive|deliver)\b.{0,60}\b(orders?|bestellungen|sales|verkäufe|kunden)\b/i.test(text) ||
    /\b(orders?|bestellungen|sales|verkäufe)\b.{0,60}\b(generate|generieren|bringen|bring|drive|deliver)\b/i.test(text)
  ) {
    add(3, "Verkaufs-/Bestellversprechen");
  }


  // Typische Zahlenversprechen:
  // "30-50 orders", "40 Bestellungen", "200 sales" usw.
  if (
    /\b\d{2,4}\s*(?:-|–|—|bis|to)?\s*\d{0,4}\s*(orders?|bestellungen|sales|verkäufe)\b/i.test(text)
  ) {
    add(3, "Zahlenversprechen");
  }


  // Testlauf / Trial-Angebote
  if (
    /\b(testlauf|test run|trial|probephase|pilotprojekt|pilot project)\b/i.test(text)
  ) {
    add(2, "Testlauf-Angebot");
  }


  // Zusammenarbeit / Kooperation in Akquise-Kontext
  if (
    /\b(zusammenarbeit|kooperation|collaboration|partnership|partner with|work together)\b/i.test(text)
  ) {
    add(1, "Kooperationsangebot");
  }


  // WhatsApp / Telegram allein reicht ausdrücklich NICHT zum Blockieren
  if (
    /\b(whatsapp|telegram)\b/i.test(text)
  ) {
    add(1, "Messenger erwähnt");
  }


  // Typische Formulierungen aus automatisierter Shop-Akquise
  if (
    /\b(increase|boost|scale|grow|steigern|erhöhen)\b.{0,50}\b(sales|orders?|umsatz|verkäufe|bestellungen)\b/i.test(text)
  ) {
    add(2, "Wachstumsversprechen");
  }


  // Viele URLs sind bei einer normalen Kontaktanfrage ungewöhnlich.
  const urls =
    text.match(/https?:\/\/|www\./gi) || [];

  if (urls.length >= 2) {
    add(2, "Mehrere Links");
  }

  if (urls.length >= 4) {
    add(2, "Sehr viele Links");
  }


  return {
    score,
    reasons
  };
}


/**
 * HTML escapen, damit Inhalte aus dem öffentlichen
 * Formular nicht ungefiltert in der HTML-Mail landen.
 */
function kontaktEscapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}


/**
 * Kontaktformular
 *
 * Eine optionale Datei:
 * PDF / JPG / PNG
 * maximal 5 MB
 */
app.post(
  "/kontakt",

  upload.single("contact_file"),

  async (req, res) => {

    try {

      const {
        contact_type,
        contact_name,
        contact_email,
        contact_subject,
        contact_message
      } = req.body || {};


      /**********************************************
       * 1. Honeypot
       **********************************************/

      if (
        req.body?.website &&
        String(req.body.website).trim() !== ""
      ) {

        console.log(
          "🛑 Kontakt-Spam geblockt: Honeypot"
        );

        // Keine Zustellbestätigung, wenn der Spamfilter die Nachricht verwirft.
        return res.status(422).json({
          error: "Deine Nachricht konnte nicht übermittelt werden. Bitte überprüfe deine Angaben."
        });

      }


      /**********************************************
       * 2. Zeitcheck
       *
       * Unter 5 Sekunden ist für dieses Formular
       * sehr verdächtig.
       **********************************************/

      const formTime =
        Number(req.body?.formTime || 0);

      const seconds =
        formTime
          ? (Date.now() - formTime) / 1000
          : 0;


      if (
        !formTime ||
        seconds < 5
      ) {

        console.log(
          "🛑 Kontakt-Spam geblockt: zu schnell",
          seconds
        );

        return res.status(429).json({
          error: "Bitte warte einen kurzen Moment und sende deine Nachricht dann erneut."
        });

      }


      /**********************************************
       * 3. Rate Limit
       **********************************************/

      if (
        kontaktIsRateLimited(req)
      ) {

        console.log(
          "🛑 Kontakt-Spam geblockt: Rate Limit",
          kontaktGetIp(req)
        );

        return res.status(429).json({
          error: "Du hast in kurzer Zeit mehrere Anfragen gesendet. Bitte versuche es in 15 Minuten erneut."
        });

      }


      /**********************************************
       * 4. Grundlegende serverseitige Validierung
       **********************************************/

      const type =
        String(contact_type || "").trim();

      const name =
        String(contact_name || "").trim();

      const email =
        String(contact_email || "").trim();

      const subject =
        String(contact_subject || "").trim();

      const message =
        String(contact_message || "").trim();


      if (
        !type ||
        name.length < 2 ||
        subject.length < 3 ||
        message.length < 10
      ) {

        return res.status(400).json({
          error: "Bitte fülle alle Pflichtfelder vollständig aus."
        });

      }


      if (
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
      ) {

        return res.status(400).json({
          error: "Bitte gib eine gültige E-Mail-Adresse ein."
        });

      }


      // Gleiche Maximalwerte wie im Frontend.
      if (
        name.length > 100 ||
        email.length > 160 ||
        subject.length > 150 ||
        message.length > 5000
      ) {

        return res.status(400).json({
          error: "Eine oder mehrere Eingaben sind zu lang."
        });

      }


      /**********************************************
       * 5. Spam-Punktesystem
       **********************************************/

      const spam =
        kontaktSpamScore({
          contact_name: name,
          contact_email: email,
          contact_subject: subject,
          contact_message: message
        });


      /*
       * Ab 5 Punkten wird geblockt, ohne die Filterregeln offenzulegen.
       *
       * Beispiele:
       *
       * Marketing + 30–50 Bestellungen
       * = deutlich über dem Grenzwert
       *
       * Kunde erwähnt nur "WhatsApp"
       * = weit unter dem Grenzwert
       */

      if (
        spam.score >= 5
      ) {

        console.log(
          "🛑 Kontakt-Spam geblockt:",
          {
            score: spam.score,
            reasons: spam.reasons
          }
        );

        return res.status(422).json({
          error: "Deine Nachricht konnte nicht übermittelt werden. Bitte überprüfe deine Angaben."
        });

      }


      /**********************************************
       * 6. Optionaler Datei-Upload
       **********************************************/

      const file =
        req.file;


      const attachments = [];


      if (file) {

        const allowedTypes = [
          "application/pdf",
          "image/jpeg",
          "image/png"
        ];


        if (
          !allowedTypes.includes(file.mimetype)
        ) {

          return res.status(400).json({
            error: "Bitte lade nur PDF-, JPG- oder PNG-Dateien hoch."
          });

        }


        const maxFileBytes =
          5 * 1024 * 1024;


        if (
          file.size > maxFileBytes
        ) {

          return res.status(400).json({
            error: "Die Datei darf maximal 5 MB groß sein."
          });

        }


        attachments.push({
          name:
            file.originalname ||
            "Kontakt-Anhang",

          contentBase64:
            file.buffer.toString("base64")
        });

      }


      /**********************************************
       * 7. Mail erstellen
       **********************************************/

      const html = `
        <h3>Neue Kontaktanfrage</h3>

        <p>
          <b>Ich bin:</b>
          ${kontaktEscapeHtml(type)}
        </p>

        <p>
          <b>Name:</b>
          ${kontaktEscapeHtml(name)}
        </p>

        <p>
          <b>E-Mail:</b>
          ${kontaktEscapeHtml(email)}
        </p>

        <p>
          <b>Betreff:</b>
          ${kontaktEscapeHtml(subject)}
        </p>

        <p>
          <b>Nachricht:</b><br>
          ${kontaktEscapeHtml(message).replace(/\n/g, "<br>")}
        </p>

        ${
          file
            ? `<p><b>Anhang:</b> ${kontaktEscapeHtml(file.originalname)}</p>`
            : ""
        }
      `;


      /**********************************************
       * 8. Über bestehenden Brevo-Helper senden
       **********************************************/

      await sendBrevoMail({

        to:
          CONTACT_RECEIVER_EMAIL,

        subject:
          `Kontaktanfrage: ${subject}`,

        html,

        replyTo:
          email,

        attachments

      });


      res.status(200).json({
        sent: true,
        message:
          "Nachricht erfolgreich versendet."
      });


    } catch (error) {

      console.error(
        "Fehler bei /kontakt:",
        error
      );


      res.status(500).json({
        error:
          "Nachricht konnte nicht gesendet werden."
      });

    }

  }
);

/** Start */
const server = app.listen(port, () => {
  console.log(`Server läuft auf Port ${port}`);
});

module.exports = server;
