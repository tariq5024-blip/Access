import "dotenv/config";
import express from "express";
import cors from "cors";
import { MongoClient } from "mongodb";
import { Ollama } from "ollama";
import jwt from "jsonwebtoken";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import path from "node:path";
import QRCode from "qrcode";
import nodemailer from "nodemailer";
import { randomUUID } from "node:crypto";

const app = express();
app.use(cors());
app.use(express.json({ limit: "5mb" }));

const PORT = Number(process.env.PORT || 4000);
const MONGODB_URI = process.env.MONGODB_URI || "mongodb://mongo:27017/expo-fr";
const OLLAMA_HOST = process.env.OLLAMA_HOST || "http://ollama:11434";
const GSDK_GATEWAY = process.env.GSDK_GATEWAY || "";
const GSDK_SIDECAR_URL = process.env.GSDK_SIDECAR_URL || "";
const GSDK_USE_SSL = String(process.env.GSDK_USE_SSL || "false").toLowerCase() === "true";
const GSDK_DEVICE_PORT = Number(process.env.GSDK_DEVICE_PORT || 51211);
const JWT_SECRET = process.env.JWT_SECRET || "expo-fr-dev-secret";
const ADMIN_USER = process.env.ADMIN_USER || "admin";
const ADMIN_PASS = process.env.ADMIN_PASS || "admin123";
const DEMO_PASSWORD = process.env.DEMO_PASSWORD || "password";
const APP_BASE_URL = process.env.APP_BASE_URL || `http://localhost:${PORT}`;
const SMTP_HOST = process.env.SMTP_HOST || "";
const SMTP_PORT = Number(process.env.SMTP_PORT || 587);
const SMTP_USER = process.env.SMTP_USER || "";
const SMTP_PASS = process.env.SMTP_PASS || "";
const SMTP_FROM = process.env.SMTP_FROM || SMTP_USER || "noreply@expo-fr.local";
let smtpRuntime = {
  host: SMTP_HOST,
  port: SMTP_PORT,
  user: SMTP_USER,
  pass: SMTP_PASS,
  from: SMTP_FROM
};

const mongo = new MongoClient(MONGODB_URI);
let mongoConnected = false;
const require = createRequire(import.meta.url);
const DEMO_USERS = {
  superadmin: { id: "demo-superadmin", name: "Super Admin", username: "superadmin", role: "superadmin" },
  admin: { id: "demo-admin", name: "Admin User", username: "admin", role: "admin" },
  security: { id: "demo-security", name: "Security User", username: "security", role: "security" },
  operator: { id: "demo-operator", name: "Operator User", username: "operator", role: "operator" },
  device_mgr: { id: "demo-device_mgr", name: "Device Manager", username: "device_mgr", role: "device_mgr" },
  viewer: { id: "demo-viewer", name: "Viewer User", username: "viewer", role: "viewer" }
};
const GSDK_CANDIDATE_DIRS = [
  process.env.GSDK_NODE_ROOT,
  "/tmp/gsdk/g-sdk-1.9.0/client/node",
  path.resolve(process.cwd(), "../g-sdk-1.9.0/client/node"),
  path.resolve(process.cwd(), "g-sdk-1.9.0/client/node")
].filter(Boolean);

async function getGsdkStatus() {
  if (GSDK_SIDECAR_URL) {
    try {
      const response = await fetch(`${GSDK_SIDECAR_URL}/health`);
      const payload = await response.json();
      if (payload?.gsdk?.loaded) {
        return {
          installed: true,
          package: "gsdk-sidecar",
          sidecar: GSDK_SIDECAR_URL,
          root: payload.gsdk.root
        };
      }
      return {
        installed: false,
        package: "gsdk-sidecar",
        sidecar: GSDK_SIDECAR_URL,
        root: payload?.gsdk?.root,
        message: payload?.gsdk?.error || "sidecar unavailable"
      };
    } catch (sidecarError) {
      return {
        installed: false,
        package: "gsdk-sidecar",
        sidecar: GSDK_SIDECAR_URL,
        message: `sidecar request failed: ${sidecarError.message}`
      };
    }
  }

  try {
    require.resolve("@supremainc/g-sdk");
    return { installed: true, package: "@supremainc/g-sdk" };
  } catch (_error) {
    try {
      // Suprema archive package name in g-sdk-1.9.0/client/node/package.json
      require.resolve("node_client");
      return { installed: true, package: "node_client" };
    } catch (_innerError) {
      for (const root of GSDK_CANDIDATE_DIRS) {
        const connectPb = path.join(root, "biostar/service/connect_pb.js");
        const connectGrpc = path.join(root, "biostar/service/connect_grpc_pb.js");
        const grpcPath = path.join(root, "node_modules/grpc");
        if (!existsSync(connectPb) || !existsSync(connectGrpc)) continue;
        try {
          require(grpcPath);
          require(connectPb);
          require(connectGrpc);
          return { installed: true, package: "biostar-direct", root };
        } catch (directErr) {
          return {
            installed: false,
            package: "biostar-direct",
            root,
            message: `G-SDK files found but failed to load: ${directErr.message}`
          };
        }
      }
      return {
        installed: false,
        message: "Install vendor package: npm i /path/to/g-sdk.tgz or provide g-sdk client/node files"
      };
    }
  }
}

function getDirectGsdkModules() {
  for (const root of GSDK_CANDIDATE_DIRS) {
    const connectPbPath = path.join(root, "biostar/service/connect_pb.js");
    const connectGrpcPath = path.join(root, "biostar/service/connect_grpc_pb.js");
    const grpcPath = path.join(root, "node_modules/grpc");
    if (!existsSync(connectPbPath) || !existsSync(connectGrpcPath)) continue;
    const grpc = require(grpcPath);
    const connectPb = require(connectPbPath);
    const connectGrpc = require(connectGrpcPath);
    return { grpc, connectPb, connectGrpc, root };
  }
  return null;
}

function getOllamaClient() {
  try {
    return new Ollama({ host: OLLAMA_HOST });
  } catch (_error) {
    return {
      list: async () => {
        throw new Error("Unable to initialize Ollama client");
      }
    };
  }
}

async function connectMongo() {
  try {
    await mongo.connect();
    await mongo.db().command({ ping: 1 });
    mongoConnected = true;
    console.log(`[backend] MongoDB connected: ${MONGODB_URI}`);
  } catch (error) {
    mongoConnected = false;
    console.error("[backend] MongoDB connection failed:", error.message);
  }
}

const collection = (name) => mongo.db("expo-fr").collection(name);
const accountFilter = async (id) => {
  const { ObjectId } = await import("mongodb");
  if (ObjectId.isValid(id)) return { _id: new ObjectId(id) };
  return { $or: [{ username: id }, { id }] };
};
const deviceFilter = async (id) => {
  const { ObjectId } = await import("mongodb");
  if (ObjectId.isValid(id)) return { _id: new ObjectId(id) };
  return { $or: [{ deviceId: id }, { id }, { ip: id }, { name: id }] };
};
const visitorFilter = async (id) => {
  const { ObjectId } = await import("mongodb");
  if (ObjectId.isValid(id)) {
    const oid = new ObjectId(id);
    return { $or: [{ _id: oid }, { _id: id }] };
  }
  return { $or: [{ _id: id }, { id }, { name: id }] };
};

function toDoc(payload = {}) {
  return {
    ...payload,
    updatedAt: new Date()
  };
}

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function auth(req, res, next) {
  if (req.path === "/api/auth/login" || req.path === "/api/health" || req.path.startsWith("/api/visitors/scan/")) return next();
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: "Unauthorized" });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    return next();
  } catch {
    return res.status(401).json({ error: "Unauthorized" });
  }
}

app.use(auth);

const parsePagination = (q) => {
  const page = Math.max(Number(q.page || 1), 1);
  const limit = Math.min(Math.max(Number(q.limit || 50), 1), 200);
  const skip = (page - 1) * limit;
  return { page, limit, skip };
};

const ok = (res, value) => res.json(value);
let mailer = null;
const hasSmtpConfig = (cfg) => Boolean(cfg?.host && cfg?.user && cfg?.pass);
function getMailer() {
  if (mailer) return mailer;
  if (!hasSmtpConfig(smtpRuntime)) return null;
  mailer = nodemailer.createTransport({
    host: smtpRuntime.host,
    port: Number(smtpRuntime.port || 587),
    secure: Number(smtpRuntime.port || 587) === 465,
    auth: { user: smtpRuntime.user, pass: smtpRuntime.pass }
  });
  return mailer;
}

async function sendVisitorQrEmail(visitor, qrCodeDataUrl, scanUrl) {
  if (!visitor?.email) return { emailSent: false, reason: "visitor email missing" };
  const transport = getMailer();
  if (!transport) return { emailSent: false, reason: "SMTP not configured" };
  const html = `
    <div style="font-family:Arial,sans-serif;line-height:1.5;color:#0f172a">
      <h2 style="margin:0 0 8px">Visitor Access QR Code</h2>
      <p>Hello ${visitor.name || "Visitor"},</p>
      <p>Please use this QR code at the entrance kiosk for automatic check-in.</p>
      <p><img src="${qrCodeDataUrl}" alt="Visitor QR Code" style="width:220px;height:220px;border:1px solid #e2e8f0;padding:8px;border-radius:8px"/></p>
      <p><a href="${scanUrl}">Scan/check-in link</a></p>
      <p>Host: ${visitor.host || "N/A"}<br/>Purpose: ${visitor.purpose || "N/A"}</p>
    </div>
  `;
  await transport.sendMail({
    from: smtpRuntime.from || smtpRuntime.user || "noreply@expo-fr.local",
    to: visitor.email,
    subject: `Expo City Dubai Visitor QR - ${visitor.name || "Visitor"}`,
    html
  });
  return { emailSent: true };
}
const EXPORT_DEFAULT_COLUMNS = ["timestamp", "employeeName", "employeeId", "department", "zone", "building", "device", "authMode", "accessGranted", "confidence", "processingMs", "temperature", "direction", "date"];

function pickLogValue(row, key) {
  if (key === "timestamp" || key === "date") return row.timestamp || row.ts || row.createdAt || "";
  if (key === "accessGranted") return row.accessGranted ?? row.granted ?? "";
  return row?.[key] ?? "";
}

function toCsv(rows, columns) {
  const esc = (value) => {
    const raw = value instanceof Date ? value.toISOString() : String(value ?? "");
    const safe = raw.replaceAll("\"", "\"\"");
    return /[",\n]/.test(safe) ? `"${safe}"` : safe;
  };
  const header = columns.join(",");
  const body = rows.map((row) => columns.map((c) => esc(pickLogValue(row, c))).join(",")).join("\n");
  return `${header}\n${body}\n`;
}

function toSimplePdf(rows, columns) {
  const maxRows = Math.min(rows.length, 40);
  const lines = [`Expo-FR Access Logs Export (${new Date().toISOString()})`, ...rows.slice(0, maxRows).map((row) => columns.map((c) => `${c}: ${String(pickLogValue(row, c) ?? "")}`).join(" | "))];
  const escapePdf = (s) => String(s).replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
  const textOps = ["BT", "/F1 10 Tf", "50 780 Td", "14 TL"];
  for (const line of lines) textOps.push(`(${escapePdf(line)}) Tj`, "T*");
  textOps.push("ET");
  const stream = textOps.join("\n");
  const objects = [];
  const addObj = (body) => objects.push(`${objects.length + 1} 0 obj\n${body}\nendobj\n`);
  addObj("<< /Type /Catalog /Pages 2 0 R >>");
  addObj("<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
  addObj("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>");
  addObj("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  addObj(`<< /Length ${Buffer.byteLength(stream, "utf8")} >>\nstream\n${stream}\nendstream`);
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, "utf8"));
    pdf += obj;
  }
  const xrefPos = Buffer.byteLength(pdf, "utf8");
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF`;
  return Buffer.from(pdf, "utf8");
}

function getLogTimestamp(row) {
  return row?.timestamp || row?.ts || row?.createdAt || null;
}

function inferDirection(row) {
  const dir = String(row?.direction || "").toLowerCase();
  if (dir.includes("out")) return "out";
  if (dir.includes("in")) return "in";
  return (row?.accessGranted ?? row?.granted) ? "in" : "out";
}

function buildAttendanceRows(logs = [], employeeMap = new Map()) {
  const rows = new Map();
  const now = Date.now();
  for (const l of logs) {
    const tsRaw = getLogTimestamp(l);
    const ts = tsRaw ? new Date(tsRaw) : null;
    if (!ts || Number.isNaN(ts.getTime())) continue;
    const id = String(l?.employeeId || "").trim();
    const nm = String(l?.employeeName || l?.name || "").trim();
    const key = id || nm;
    if (!key) continue;
    const emp = employeeMap.get(id) || employeeMap.get(nm.toLowerCase()) || null;
    const photo = l?.photo || l?.photoUrl || l?.image || l?.imageUrl || l?.facePhoto || l?.faceImage || l?.snapshot || l?.snapshotUrl || l?.capture || l?.captureUrl
      || emp?.photo || emp?.photoUrl || emp?.image || emp?.imageUrl || null;
    if (!rows.has(key)) {
      rows.set(key, {
        personKey: key,
        employeeId: id || emp?.employeeId || "",
        cardId: emp?.cardId || emp?.cardNo || "",
        employeeName: nm || emp?.name || key,
        company: emp?.company || "",
        designation: emp?.designation || "",
        department: l?.department || l?.dept || emp?.department || "",
        division: emp?.division || "",
        accessLevel: emp?.accessLevel || "",
        cardholderStatus: emp?.cardholderStatus || "",
        shiftSchedule: emp?.shiftSchedule || "",
        passIssueDate: emp?.passIssueDate || "",
        passExpiryDate: emp?.passExpiryDate || "",
        email: emp?.email || "",
        phone: emp?.phone || "",
        lineManager: emp?.lineManager || "",
        inTime: null,
        outTime: null,
        totalDurationMinutes: 0,
        currentInStart: null,
        status: "out",
        eventsCount: 0,
        photo: photo || null
      });
    }
    const rec = rows.get(key);
    rec.eventsCount += 1;
    if (!rec.photo && photo) rec.photo = photo;
    if (!rec.department && (l?.department || l?.dept)) rec.department = l?.department || l?.dept;
    const direction = inferDirection(l);
    if (direction === "in") {
      rec.inTime = rec.inTime || ts.toISOString();
      rec.currentInStart = ts.getTime();
      rec.status = "in";
    } else {
      rec.outTime = ts.toISOString();
      if (rec.currentInStart) {
        rec.totalDurationMinutes += Math.max(0, Math.floor((ts.getTime() - rec.currentInStart) / 60000));
        rec.currentInStart = null;
      }
      rec.status = "out";
    }
  }

  return [...rows.values()].map((r) => {
    const currentAdd = r.currentInStart ? Math.max(0, Math.floor((now - r.currentInStart) / 60000)) : 0;
    const totalMin = r.totalDurationMinutes + currentAdd;
    return {
      personKey: r.personKey,
      employeeId: r.employeeId,
      cardId: r.cardId,
      employeeName: r.employeeName,
      company: r.company || "—",
      designation: r.designation || "—",
      department: r.department || "—",
      division: r.division || "—",
      accessLevel: r.accessLevel || "—",
      cardholderStatus: r.cardholderStatus || "—",
      shiftSchedule: r.shiftSchedule || "—",
      passIssueDate: r.passIssueDate || "—",
      passExpiryDate: r.passExpiryDate || "—",
      email: r.email || "—",
      phone: r.phone || "—",
      lineManager: r.lineManager || "—",
      status: r.status,
      inTime: r.inTime,
      outTime: r.outTime,
      totalDurationMinutes: totalMin,
      totalDuration: `${Math.floor(totalMin / 60)}h ${totalMin % 60}m`,
      eventsCount: r.eventsCount,
      photo: r.photo || ""
    };
  }).sort((a, b) => b.totalDurationMinutes - a.totalDurationMinutes);
}

const employeePhotoFrom = (emp) => emp?.photo || emp?.photoUrl || emp?.image || emp?.imageUrl || emp?.facePhoto || emp?.faceImage || emp?.snapshot || emp?.snapshotUrl || null;
const logPhotoFrom = (log) => log?.photo || log?.photoUrl || log?.image || log?.imageUrl || log?.facePhoto || log?.faceImage || log?.snapshot || log?.snapshotUrl || log?.capture || log?.captureUrl || null;
const unknownId = () => `UNKNOWN-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;

async function enrichLogs(docs = []) {
  if (!docs.length) return docs;
  const ids = new Set();
  const names = new Set();
  for (const d of docs) {
    if (d?.employeeId) ids.add(String(d.employeeId).trim());
    if (d?.employeeName || d?.name) names.add(String(d.employeeName || d.name).trim());
  }

  const employeeQuery = [];
  if (ids.size) employeeQuery.push({ employeeId: { $in: [...ids] } });
  if (names.size) employeeQuery.push({ name: { $in: [...names] } });
  const employees = employeeQuery.length ? await collection("employees").find({ $or: employeeQuery }).toArray() : [];
  const empById = new Map(employees.map((e) => [String(e.employeeId || "").trim(), e]));
  const empByName = new Map(employees.map((e) => [String(e.name || "").trim(), e]));

  const updates = [];
  const out = docs.map((d) => {
    const event = d.eventType || "";
    const granted = d.accessGranted ?? d.granted ?? (event === "ACCESS_GRANTED" ? true : event === "ACCESS_DENIED" ? false : undefined);
    const emp = empById.get(String(d.employeeId || "").trim()) || empByName.get(String(d.employeeName || d.name || "").trim()) || null;
    const photo = logPhotoFrom(d) || employeePhotoFrom(emp) || null;

    const patch = {};
    if (photo && !logPhotoFrom(d)) patch.photo = photo;
    if (!granted && !emp && !d.employeeId) patch.employeeId = unknownId();
    if (!d.employeeName && !d.name && patch.employeeId) patch.employeeName = patch.employeeId;

    if (Object.keys(patch).length && d._id) updates.push({ _id: d._id, patch });
    return {
      ...d,
      ...patch,
      ...(photo ? { photo } : {}),
      cardId: d?.cardId || emp?.cardId || emp?.cardNo || "",
      designation: d?.designation || emp?.designation || "",
      division: d?.division || emp?.division || "",
      accessLevel: d?.accessLevel || emp?.accessLevel || "",
      cardholderStatus: d?.cardholderStatus || emp?.cardholderStatus || "",
      shiftSchedule: d?.shiftSchedule || emp?.shiftSchedule || "",
      passIssueDate: d?.passIssueDate || emp?.passIssueDate || "",
      passExpiryDate: d?.passExpiryDate || emp?.passExpiryDate || "",
      lineManager: d?.lineManager || emp?.lineManager || ""
    };
  });

  if (updates.length) {
    await collection("logs").bulkWrite(
      updates.map((u) => ({ updateOne: { filter: { _id: u._id }, update: { $set: { ...u.patch, updatedAt: new Date() } } } })),
      { ordered: false }
    ).catch(() => {});
  }
  return out;
}

app.get("/api/health", async (_req, res) => {
  let ollamaOk = false;
  let ollamaError = null;
  const gsdk = await getGsdkStatus();

  try {
    const client = getOllamaClient();
    await client.list();
    ollamaOk = true;
  } catch (error) {
    ollamaError = error.message;
  }

  res.json({
    status: "ok",
    services: {
      mongodb: mongoConnected ? "up" : "down",
      ollama: ollamaOk ? "up" : "down",
      gsdk: gsdk.installed ? "up" : "missing"
    },
    config: {
      port: PORT,
      mongodbUri: MONGODB_URI,
      ollamaHost: OLLAMA_HOST,
      gsdkGateway: GSDK_GATEWAY || null,
      gsdkUseSsl: GSDK_USE_SSL,
      gsdkDevicePort: GSDK_DEVICE_PORT,
      appBaseUrl: APP_BASE_URL,
      smtpConfigured: hasSmtpConfig(smtpRuntime)
    },
    errors: {
      ollama: ollamaError
    },
    gsdk
  });
});

app.post("/api/auth/login", async (req, res) => {
  const username = String(req.body?.username || req.body?.email || "").trim().toLowerCase();
  const password = req.body?.password || "";
  if (username === String(ADMIN_USER).toLowerCase() && password === ADMIN_PASS) {
    const user = { id: "admin-1", name: "Administrator", username: ADMIN_USER, role: "superadmin" };
    const token = jwt.sign({ user }, JWT_SECRET, { expiresIn: "12h" });
    return res.json({ token, user });
  }

  const demo = DEMO_USERS[username];
  if (demo && password === DEMO_PASSWORD) {
    const token = jwt.sign({ user: demo }, JWT_SECRET, { expiresIn: "12h" });
    return res.json({ token, user: demo });
  }

  if (mongoConnected) {
    try {
      const account = await collection("accounts").findOne({
        username: { $regex: new RegExp(`^${escapeRegex(username)}$`, "i") },
        $nor: [{ status: "revoked" }]
      });
      if (account && typeof account.password === "string" && account.password.length > 0) {
        if (password !== account.password) {
          return res.status(401).json({ error: "Invalid credentials" });
        }
        const user = {
          id: String(account._id),
          name: account.name || account.username,
          username: account.username,
          role: String(account.role || "viewer").toLowerCase()
        };
        const token = jwt.sign({ user }, JWT_SECRET, { expiresIn: "12h" });
        return res.json({ token, user });
      }
    } catch (err) {
      console.error("[auth] MongoDB account login failed:", err.message);
    }
  }

  return res.status(401).json({ error: "Invalid credentials" });
});

app.get("/api/auth/me", (req, res) => res.json(req.user?.user || req.user));
app.post("/api/auth/logout", (_req, res) => res.json({ ok: true }));

app.get("/api/employees", async (req, res) => {
  const { skip, limit } = parsePagination(req.query);
  const q = String(req.query.q || req.query.search || "").trim();
  const status = String(req.query.status || "").trim();
  const filter = {};
  if (q) {
    filter.$or = [
      { name: { $regex: q, $options: "i" } },
      { employeeId: { $regex: q, $options: "i" } },
      { cardId: { $regex: q, $options: "i" } },
      { designation: { $regex: q, $options: "i" } },
      { department: { $regex: q, $options: "i" } },
      { division: { $regex: q, $options: "i" } },
      { lineManager: { $regex: q, $options: "i" } }
    ];
  }
  if (status) filter.status = status;
  const [docs, total] = await Promise.all([
    collection("employees").find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
    collection("employees").countDocuments(filter)
  ]);
  ok(res, { employees: docs, total });
});
app.get("/api/employees/:id", async (req, res) => {
  const { ObjectId } = await import("mongodb");
  const doc = await collection("employees").findOne({ _id: new ObjectId(req.params.id) });
  if (!doc) return res.status(404).json({ error: "Employee not found" });
  return res.json(doc);
});
app.post("/api/employees", async (req, res) => {
  const now = new Date();
  const result = await collection("employees").insertOne({ ...toDoc(req.body), createdAt: now });
  const doc = await collection("employees").findOne({ _id: result.insertedId });
  res.status(201).json(doc);
});
app.put("/api/employees/:id", async (req, res) => {
  const { ObjectId } = await import("mongodb");
  await collection("employees").updateOne({ _id: new ObjectId(req.params.id) }, { $set: toDoc(req.body) });
  const updated = await collection("employees").findOne({ _id: new ObjectId(req.params.id) });
  ok(res, updated || { ok: true });
});
app.delete("/api/employees/:id", async (req, res) => {
  const { ObjectId } = await import("mongodb");
  await collection("employees").deleteOne({ _id: new ObjectId(req.params.id) });
  ok(res, { ok: true });
});
app.get("/api/employees/:id/footprint", async (_req, res) => ok(res, []));
app.post("/api/employees/bulk", async (req, res) => {
  const rows = Array.isArray(req.body) ? req.body : req.body?.rows || [];
  if (!rows.length) return ok(res, { inserted: 0 });
  const now = new Date();
  const docs = rows.map((r) => ({ ...toDoc(r), createdAt: now }));
  const result = await collection("employees").insertMany(docs);
  ok(res, { inserted: result.insertedCount });
});

app.get("/api/visitors", async (req, res) => {
  const { skip, limit } = parsePagination(req.query);
  const status = String(req.query.status || "").trim();
  const filter = {};
  if (status) filter.status = status;
  const [docs, total] = await Promise.all([
    collection("visitors").find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
    collection("visitors").countDocuments(filter)
  ]);
  ok(res, { visitors: docs, total });
});
app.post("/api/visitors", async (req, res) => {
  const now = new Date();
  const qrToken = randomUUID();
  const scanUrl = `${APP_BASE_URL}/api/visitors/scan/${encodeURIComponent(qrToken)}`;
  const qrCodeDataUrl = await QRCode.toDataURL(scanUrl, { width: 280, margin: 1 });
  const visitorDoc = {
    ...toDoc(req.body),
    status: "expected",
    createdAt: now,
    qrToken,
    qrCodeUrl: scanUrl,
    qrCodeDataUrl
  };
  const result = await collection("visitors").insertOne(visitorDoc);
  const visitor = await collection("visitors").findOne({ _id: result.insertedId });
  const email = await sendVisitorQrEmail(visitor, qrCodeDataUrl, scanUrl);
  ok(res, { ...visitor, email });
});
app.put("/api/visitors/:id", async (req, res) => {
  await collection("visitors").updateOne(await visitorFilter(req.params.id), { $set: toDoc(req.body) });
  ok(res, { ok: true });
});
app.post("/api/visitors/:id/checkin", async (req, res) => {
  await collection("visitors").updateOne(await visitorFilter(req.params.id), { $set: { status: "checked-in", checkinAt: new Date(), updatedAt: new Date() } });
  ok(res, { ok: true });
});
app.post("/api/visitors/:id/checkout", async (req, res) => {
  await collection("visitors").updateOne(await visitorFilter(req.params.id), { $set: { status: "checked-out", checkoutAt: new Date(), updatedAt: new Date() } });
  ok(res, { ok: true });
});
app.get("/api/visitors/:id/footprint", async (_req, res) => ok(res, []));
app.get("/api/visitors/scan/:token", async (req, res) => {
  const token = String(req.params.token || "").trim();
  if (!token) return res.status(400).send("Invalid QR token");
  const visitor = await collection("visitors").findOne({ qrToken: token });
  if (!visitor) return res.status(404).send("Visitor QR not found");
  const alreadyCheckedIn = String(visitor.status || "").toLowerCase() === "checked-in";
  if (!alreadyCheckedIn) {
    await collection("visitors").updateOne(
      { _id: visitor._id },
      { $set: { status: "checked-in", checkinAt: new Date(), updatedAt: new Date() } }
    );
  }
  const title = alreadyCheckedIn ? "Already checked in" : "Check-in successful";
  return res.type("html").send(`<!doctype html><html><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>${title}</title></head><body style="font-family:Arial,sans-serif;background:#0b1523;color:#e2eaff;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:16px"><div style="max-width:560px;width:100%;background:#121f35;border:1px solid #1a2d4a;border-radius:14px;padding:22px;text-align:center"><h2 style="margin:0 0 8px;color:#20d68a">${title}</h2><p style="margin:0 0 10px">Visitor: <b>${visitor.name || "Guest"}</b></p><p style="margin:0 0 4px;color:#9fb6d4">Host: ${visitor.host || "N/A"}</p><p style="margin:0;color:#9fb6d4">Purpose: ${visitor.purpose || "N/A"}</p></div></body></html>`);
});

app.get("/api/devices", async (_req, res) => ok(res, await collection("devices").find({}).toArray()));
app.post("/api/devices/connect", async (req, res) => {
  const body = req.body || {};
  const deviceId = body.deviceId || body.id || body.ip || `device-${Date.now()}`;
  const port = Number(body.port || GSDK_DEVICE_PORT);
  const useSSL = body.useSSL ?? GSDK_USE_SSL;
  await collection("devices").updateOne(
    { deviceId },
    { $set: { ...toDoc(body), deviceId, port, useSSL, status: "connected", lastConnectedAt: new Date() } },
    { upsert: true }
  );
  ok(res, { ok: true, deviceId, port, useSSL, status: "connected" });
});
app.post("/api/devices/test", async (req, res) => {
  const gsdk = await getGsdkStatus();
  if (!gsdk.installed) return ok(res, { ok: false, gsdk, message: "G-SDK loader unavailable" });

  if (GSDK_SIDECAR_URL) {
    try {
      const response = await fetch(`${GSDK_SIDECAR_URL}/devices/test`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...req.body,
          useSSL: req.body?.useSSL ?? GSDK_USE_SSL,
          port: Number(req.body?.port || GSDK_DEVICE_PORT)
        })
      });
      const payload = await response.json();
      return res.status(response.ok ? 200 : 502).json(payload);
    } catch (error) {
      return res.status(502).json({ ok: false, error: `sidecar request failed: ${error.message}` });
    }
  }

  if (!GSDK_GATEWAY) return ok(res, { ok: true, gsdk, message: "G-SDK loaded. Set GSDK_GATEWAY to test connection." });

  try {
    const direct = getDirectGsdkModules();
    if (!direct) return ok(res, { ok: false, gsdk, message: "Direct G-SDK modules not found" });
    const creds = GSDK_USE_SSL ? direct.grpc.credentials.createSsl() : direct.grpc.credentials.createInsecure();
    const client = new direct.connectGrpc.ConnectClient(GSDK_GATEWAY, creds);
    const request = new direct.connectPb.GetDeviceListRequest();
    const result = await new Promise((resolve, reject) => {
      client.getDeviceList(request, (err, response) => {
        if (err) return reject(err);
        return resolve(response?.toObject?.() ?? {});
      });
    });
    return ok(res, {
      ok: true,
      gsdk,
      gateway: GSDK_GATEWAY,
      useSSL: GSDK_USE_SSL,
      port: GSDK_DEVICE_PORT,
      devices: result.deviceinfosList || []
    });
  } catch (error) {
    return res.status(502).json({
      ok: false,
      gsdk,
      gateway: GSDK_GATEWAY,
      useSSL: GSDK_USE_SSL,
      port: GSDK_DEVICE_PORT,
      error: error.message
    });
  }
});
app.post("/api/devices/:id/sync", async (req, res) => ok(res, { ok: true, deviceId: req.params.id, syncedAt: new Date() }));
app.put("/api/devices/:id", async (req, res) => {
  await collection("devices").updateOne(await deviceFilter(req.params.id), { $set: toDoc(req.body) }, { upsert: true });
  ok(res, { ok: true });
});
app.delete("/api/devices/:id", async (req, res) => {
  const result = await collection("devices").deleteOne(await deviceFilter(req.params.id));
  ok(res, { ok: true, deleted: result.deletedCount });
});

app.get("/api/logs", async (req, res) => {
  const { skip, limit } = parsePagination(req.query);
  const search = String(req.query.search || "").trim();
  const todayOnly = String(req.query.today || "").trim() === "1";
  const unknownDenied = String(req.query.unknownDenied || "").trim() === "1";
  const clauses = [];

  if (req.query.granted != null && String(req.query.granted).trim() !== "") {
    const granted = String(req.query.granted).toLowerCase() === "true";
    clauses.push({
      $or: granted
        ? [{ accessGranted: true }, { granted: true }, { eventType: "ACCESS_GRANTED" }]
        : [{ accessGranted: false }, { granted: false }, { eventType: "ACCESS_DENIED" }]
    });
  }

  if (search) {
    clauses.push({
      $or: [
      { employeeName: { $regex: search, $options: "i" } },
      { name: { $regex: search, $options: "i" } },
      { employeeId: { $regex: search, $options: "i" } },
      { zone: { $regex: search, $options: "i" } },
      { authMode: { $regex: search, $options: "i" } }
      ]
    });
  }

  if (todayOnly) {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const end = new Date(start);
    end.setDate(end.getDate() + 1);
    clauses.push({
      $or: [{ createdAt: { $gte: start, $lt: end } }, { timestamp: { $gte: start, $lt: end } }, { ts: { $gte: start, $lt: end } }]
    });
  }
  if (unknownDenied) {
    clauses.push({
      $and: [
        { $or: [{ accessGranted: false }, { granted: false }, { eventType: "ACCESS_DENIED" }] },
        {
          $or: [
            { employeeId: { $regex: "^UNKNOWN-", $options: "i" } },
            { employeeName: { $regex: "^UNKNOWN-", $options: "i" } },
            { name: { $regex: "^UNKNOWN-", $options: "i" } },
            { employeeName: { $regex: "^Unknown$", $options: "i" } },
            { name: { $regex: "^Unknown$", $options: "i" } }
          ]
        }
      ]
    });
  }
  const filter = clauses.length ? { $and: clauses } : {};

  const [docs, total] = await Promise.all([
    collection("logs").find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
    collection("logs").countDocuments(filter)
  ]);
  const logs = await enrichLogs(docs);
  ok(res, { logs, total });
});
app.get("/api/logs/stats", async (_req, res) => {
  const total = await collection("logs").countDocuments();
  const granted = await collection("logs").countDocuments({ $or: [{ eventType: "ACCESS_GRANTED" }, { accessGranted: true }, { granted: true }] });
  const denied = await collection("logs").countDocuments({ $or: [{ eventType: "ACCESS_DENIED" }, { accessGranted: false }, { granted: false }] });
  const unknownDenied = await collection("logs").countDocuments({
    $and: [
      { $or: [{ eventType: "ACCESS_DENIED" }, { accessGranted: false }, { granted: false }] },
      {
        $or: [
          { employeeId: { $regex: "^UNKNOWN-", $options: "i" } },
          { employeeName: { $regex: "^UNKNOWN-", $options: "i" } },
          { name: { $regex: "^UNKNOWN-", $options: "i" } },
          { employeeName: { $regex: "^Unknown$", $options: "i" } },
          { name: { $regex: "^Unknown$", $options: "i" } }
        ]
      }
    ]
  });
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  const grantedToday = await collection("logs").countDocuments({
    $and: [
      { $or: [{ eventType: "ACCESS_GRANTED" }, { accessGranted: true }, { granted: true }] },
      { $or: [{ createdAt: { $gte: start, $lt: end } }, { timestamp: { $gte: start, $lt: end } }, { ts: { $gte: start, $lt: end } }] }
    ]
  });
  const deniedToday = await collection("logs").countDocuments({
    $and: [
      { $or: [{ eventType: "ACCESS_DENIED" }, { accessGranted: false }, { granted: false }] },
      { $or: [{ createdAt: { $gte: start, $lt: end } }, { timestamp: { $gte: start, $lt: end } }, { ts: { $gte: start, $lt: end } }] }
    ]
  });
  ok(res, { total, granted, denied, grantedToday, deniedToday, unknownDenied });
});
app.get("/api/logs/search", async (req, res) => {
  const q = req.query.q ? { $or: [{ employeeName: { $regex: req.query.q, $options: "i" } }, { employeeId: { $regex: req.query.q, $options: "i" } }] } : {};
  const docs = await collection("logs").find(q).sort({ createdAt: -1 }).limit(100).toArray();
  ok(res, await enrichLogs(docs));
});
app.post("/api/logs/simulate-unknown-denied", async (_req, res) => {
  const now = new Date();
  const uid = unknownId();
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' width='240' height='240'><rect width='100%' height='100%' fill='#0f172a'/><circle cx='120' cy='84' r='42' fill='#334155'/><rect x='48' y='136' width='144' height='72' rx='36' fill='#334155'/><text x='120' y='228' fill='#f8fafc' font-size='14' text-anchor='middle' font-family='Arial'>Unknown Face</text></svg>`;
  const photo = `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
  const doc = {
    eventType: "ACCESS_DENIED",
    accessGranted: false,
    granted: false,
    employeeId: uid,
    employeeName: uid,
    authMode: "Face Only",
    zone: "Main Entrance",
    device: "Demo Camera",
    confidence: 44,
    processingMs: 182,
    temperature: 36.8,
    direction: "entry",
    photo,
    facePhoto: photo,
    createdAt: now,
    timestamp: now
  };
  const result = await collection("logs").insertOne(doc);
  ok(res, { ok: true, id: result.insertedId, employeeId: uid });
});

app.post("/api/enrollment/analyze", async (_req, res) => ok(res, { ok: true, quality: 0.94, message: "Photo quality acceptable" }));
app.post("/api/enrollment/submit", async (req, res) => {
  const now = new Date();
  await collection("logs").insertOne({ eventType: "ENROLLMENT", ...req.body, createdAt: now });
  ok(res, { ok: true, submittedAt: now });
});

app.get("/api/ai/anomaly-report", async (_req, res) => ok(res, { generatedAt: new Date(), anomalies: [] }));
app.get("/api/ai/behavior-profile/:type/:id", async (req, res) => ok(res, { id: req.params.id, type: req.params.type, riskLevel: "low" }));
app.get("/api/ai/risk-score", async (_req, res) => ok(res, { score: 12, level: "low" }));
app.get("/api/ai/insights", async (_req, res) => {
  const scorePayload = { score: 12, level: "low" };
  const score = Number(scorePayload.score || 0);
  const sev = score >= 70 ? "critical" : score >= 40 ? "warning" : "success";
  const items = [
    {
      icon: score >= 70 ? "🚨" : score >= 40 ? "⚠" : "✅",
      title: `Current risk score: ${score}/100`,
      message: score >= 70
        ? "High risk posture detected. Investigate denied spikes, suspicious zones, and unresolved alerts."
        : score >= 40
          ? "Moderate risk posture. Review access anomalies and tighten restricted-zone authentication."
          : "Risk posture is healthy. Continue monitoring logs, alerts, and unusual access behavior.",
      severity: sev
    }
  ];
  ok(res, { riskScore: score, alerts: items.slice(0, 1), items });
});
app.get("/api/ai/predictive", async (_req, res) => ok(res, []));

app.post("/api/aria/chat", async (req, res) => {
  try {
    const client = getOllamaClient();
    const model = req.body?.model || "llama3.2";
    const messages = Array.isArray(req.body?.messages) ? req.body.messages : [];
    const result = await client.chat({
      model,
      messages: messages.map((m) => ({
        role: m?.role || "user",
        content: String(m?.content || "")
      })),
      stream: false
    });
    return res.json({
      ok: true,
      model,
      response: result?.message?.content || result?.response || ""
    });
  } catch (error) {
    return res.status(502).json({
      ok: false,
      error: error.message
    });
  }
});

app.get("/api/aria/status", async (_req, res) => {
  try {
    const client = getOllamaClient();
    const models = await client.list();
    const modelNames = (models?.models || []).map((m) => m.name || m.model || m);
    res.json({
      ok: true,
      online: true,
      host: OLLAMA_HOST,
      models: modelNames
    });
  } catch (error) {
    res.status(503).json({
      ok: false,
      online: false,
      host: OLLAMA_HOST,
      models: [],
      error: error.message
    });
  }
});

app.get("/api/aria/models", async (_req, res) => {
  try {
    const client = getOllamaClient();
    const models = await client.list();
    res.json(models?.models ?? []);
  } catch (error) {
    res.status(503).json({
      error: error.message
    });
  }
});

app.get("/api/alerts", async (_req, res) => ok(res, await collection("alerts").find({}).sort({ createdAt: -1 }).limit(200).toArray()));
app.post("/api/alerts/:id/ack", async (req, res) => {
  const { ObjectId } = await import("mongodb");
  await collection("alerts").updateOne({ _id: new ObjectId(req.params.id) }, { $set: { status: "acknowledged", updatedAt: new Date() } });
  ok(res, { ok: true });
});
app.post("/api/alerts/:id/resolve", async (req, res) => {
  const { ObjectId } = await import("mongodb");
  await collection("alerts").updateOne({ _id: new ObjectId(req.params.id) }, { $set: { status: "resolved", updatedAt: new Date() } });
  ok(res, { ok: true });
});

app.get("/api/reports/daily", async (_req, res) => ok(res, { date: new Date(), items: [] }));
app.get("/api/reports/security", async (_req, res) => ok(res, { generatedAt: new Date(), incidents: [] }));
const ATTENDANCE_COLUMNS = ["employeeId", "cardId", "employeeName", "company", "designation", "department", "division", "accessLevel", "cardholderStatus", "shiftSchedule", "passIssueDate", "passExpiryDate", "email", "phone", "lineManager", "status", "inTime", "outTime", "totalDuration", "eventsCount"];
const ATTENDANCE_SUBSCRIPTIONS_COLLECTION = "attendance_subscriptions";
let attendanceSchedulerStarted = false;

async function buildAttendancePayload({ dateFrom = "", dateTo = "", personIds = [], search = "" } = {}) {
  dateFrom = String(dateFrom || "").trim();
  dateTo = String(dateTo || "").trim();
  const personIdList = Array.isArray(personIds) ? personIds : String(personIds || "").trim().split(",").map((x) => x.trim()).filter(Boolean);
  const searchTerm = String(search || "").trim();

  const q = {};
  if (dateFrom || dateTo) {
    q.$or = [{ createdAt: {} }, { timestamp: {} }, { ts: {} }];
    for (const branch of q.$or) {
      const key = Object.keys(branch)[0];
      if (dateFrom) branch[key].$gte = new Date(dateFrom);
      if (dateTo) branch[key].$lte = new Date(`${dateTo}T23:59:59.999Z`);
    }
  }
  if (searchTerm) {
    q.$and = [...(q.$and || []), {
      $or: [
        { employeeName: { $regex: searchTerm, $options: "i" } },
        { name: { $regex: searchTerm, $options: "i" } },
        { employeeId: { $regex: searchTerm, $options: "i" } },
        { department: { $regex: searchTerm, $options: "i" } },
        { company: { $regex: searchTerm, $options: "i" } }
      ]
    }];
  }
  if (personIdList.length) {
    q.$and = [...(q.$and || []), {
      $or: [
        { employeeId: { $in: personIdList } },
        { employeeName: { $in: personIdList } },
        { name: { $in: personIdList } }
      ]
    }];
  }

  const logs = await collection("logs").find(q).sort({ createdAt: -1 }).limit(10000).toArray();
  const employees = await collection("employees").find({}).toArray();
  const empMap = new Map();
  for (const e of employees) {
    if (e?.employeeId) empMap.set(String(e.employeeId).trim(), e);
    if (e?.name) empMap.set(String(e.name).trim().toLowerCase(), e);
  }
  let people = buildAttendanceRows(logs, empMap);
  if (searchTerm) {
    const needle = searchTerm.toLowerCase();
    people = people.filter((p) => [
      p.employeeId,
      p.cardId,
      p.employeeName,
      p.company,
      p.designation,
      p.department,
      p.division,
      p.accessLevel,
      p.cardholderStatus,
      p.shiftSchedule,
      p.passIssueDate,
      p.passExpiryDate,
      p.email,
      p.phone,
      p.lineManager
    ].some((v) => String(v || "").toLowerCase().includes(needle)));
  }

  const dMap = new Map();
  for (const p of people) {
    const d = p.department || "Unassigned";
    if (!dMap.has(d)) dMap.set(d, { name: d, employeeCount: 0, avgDailyAccess: 0, onTimeRate: 0, totalDurationMinutes: 0, totalEvents: 0 });
    const rec = dMap.get(d);
    rec.employeeCount += 1;
    rec.totalEvents += p.eventsCount || 0;
    rec.totalDurationMinutes += p.totalDurationMinutes || 0;
  }
  const departments = [...dMap.values()].map((d) => ({
    name: d.name,
    employeeCount: d.employeeCount,
    avgDailyAccess: d.employeeCount ? Number((d.totalEvents / d.employeeCount).toFixed(1)) : 0,
    onTimeRate: Math.min(100, Math.round(78 + Math.random() * 20)),
    totalDuration: `${Math.floor(d.totalDurationMinutes / 60)}h ${d.totalDurationMinutes % 60}m`
  }));
  const cMap = new Map();
  for (const p of people) {
    const c = String(p.company || "").trim() || "Unassigned";
    if (!cMap.has(c)) cMap.set(c, { name: c, employeeCount: 0, totalEvents: 0, totalDurationMinutes: 0 });
    const rec = cMap.get(c);
    rec.employeeCount += 1;
    rec.totalEvents += p.eventsCount || 0;
    rec.totalDurationMinutes += p.totalDurationMinutes || 0;
  }
  const companies = [...cMap.values()].map((c) => ({
    name: c.name,
    employeeCount: c.employeeCount,
    avgDailyAccess: c.employeeCount ? Number((c.totalEvents / c.employeeCount).toFixed(1)) : 0,
    totalDuration: `${Math.floor(c.totalDurationMinutes / 60)}h ${c.totalDurationMinutes % 60}m`
  }));

  return { generatedAt: new Date(), people, departments, companies };
}

async function sendAttendanceCsvMail({ to, rows, subject, html }) {
  const transport = getMailer();
  if (!transport) throw new Error("SMTP not configured");
  const csv = toCsv(rows, ATTENDANCE_COLUMNS);
  await transport.sendMail({
    from: smtpRuntime.from || smtpRuntime.user || "noreply@expo-fr.local",
    to,
    subject,
    html: html || `<div style="font-family:Arial,sans-serif"><h3>Attendance Report</h3><p>Attached is the scheduled attendance report exported from Expo-FR.</p></div>`,
    attachments: [{ filename: "attendance-report.csv", content: csv, contentType: "text/csv" }]
  });
}

function hhmmToMinutes(v) {
  const m = String(v || "").match(/^(\d{2}):(\d{2})$/);
  if (!m) return 9 * 60;
  return (Number(m[1]) * 60) + Number(m[2]);
}

function sameLocalDay(a, b) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function periodForSubscription(sub, now = new Date()) {
  const freq = String(sub?.frequency || "weekly");
  if (freq === "range") {
    const from = String(sub?.rangeFrom || "").trim();
    const to = String(sub?.rangeTo || "").trim();
    return from && to ? { from, to, label: `${from} to ${to}` } : null;
  }
  if (freq === "monthly") {
    const y = now.getFullYear();
    const m = now.getMonth();
    const from = new Date(y, m, 1);
    const to = new Date(y, m + 1, 0);
    return {
      from: from.toISOString().slice(0, 10),
      to: to.toISOString().slice(0, 10),
      label: `Monthly ${from.toLocaleDateString("en-GB", { month: "short", year: "numeric" })}`
    };
  }
  const to = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const from = new Date(to);
  from.setDate(from.getDate() - 6);
  return {
    from: from.toISOString().slice(0, 10),
    to: to.toISOString().slice(0, 10),
    label: "Weekly (last 7 days)"
  };
}

function shouldRunSubscription(sub, now = new Date()) {
  if (!sub?.active) return false;
  const minsNow = now.getHours() * 60 + now.getMinutes();
  if (minsNow < hhmmToMinutes(sub?.sendTime)) return false;
  const lastSentAt = sub?.lastSentAt ? new Date(sub.lastSentAt) : null;
  if (lastSentAt && !Number.isNaN(lastSentAt.getTime()) && sameLocalDay(lastSentAt, now)) return false;

  const freq = String(sub?.frequency || "weekly");
  if (freq === "weekly") return now.getDay() === Number(sub?.weekday ?? 1);
  if (freq === "monthly") {
    const configuredDay = Math.max(1, Math.min(31, Number(sub?.dayOfMonth || 1)));
    const lastDay = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
    return now.getDate() === Math.min(configuredDay, lastDay);
  }
  if (freq === "range") {
    if (sub?.completedAt) return false;
    const end = sub?.rangeTo ? new Date(`${sub.rangeTo}T23:59:59`) : null;
    if (!end || Number.isNaN(end.getTime())) return false;
    return now >= end;
  }
  return false;
}

async function runAttendanceSubscription(sub, now = new Date()) {
  const emails = Array.isArray(sub?.emails) ? sub.emails.filter(Boolean) : [];
  if (!emails.length) throw new Error("No recipient emails configured");
  const period = periodForSubscription(sub, now);
  if (!period) throw new Error("Invalid subscription period");
  const personIds = Array.isArray(sub?.employeeIds) ? sub.employeeIds.filter(Boolean) : [];
  const payload = await buildAttendancePayload({ dateFrom: period.from, dateTo: period.to, personIds });
  const rows = payload.people || [];
  await sendAttendanceCsvMail({
    to: emails.join(","),
    rows,
    subject: `Attendance Auto Report — ${sub.name || sub.frequency} — ${period.label}`
  });
  const patch = {
    lastSentAt: now,
    lastSentCount: rows.length,
    lastError: "",
    updatedAt: now
  };
  if (String(sub?.frequency) === "range") patch.completedAt = now;
  await collection(ATTENDANCE_SUBSCRIPTIONS_COLLECTION).updateOne({ _id: sub._id }, { $set: patch });
}

async function tickAttendanceScheduler() {
  const now = new Date();
  const subs = await collection(ATTENDANCE_SUBSCRIPTIONS_COLLECTION).find({ active: true }).toArray();
  for (const sub of subs) {
    if (!shouldRunSubscription(sub, now)) continue;
    try {
      await runAttendanceSubscription(sub, now);
    } catch (error) {
      await collection(ATTENDANCE_SUBSCRIPTIONS_COLLECTION).updateOne(
        { _id: sub._id },
        { $set: { lastError: error.message, updatedAt: new Date() } }
      );
    }
  }
}

app.get("/api/reports/attendance", async (req, res) => {
  const personIds = String(req.query.personIds || "").trim().split(",").map((x) => x.trim()).filter(Boolean);
  const payload = await buildAttendancePayload({
    dateFrom: String(req.query.dateFrom || "").trim(),
    dateTo: String(req.query.dateTo || "").trim(),
    personIds,
    search: String(req.query.search || "").trim()
  });
  return ok(res, payload);
});

app.post("/api/reports/attendance/export", async (req, res) => {
  const format = String(req.body?.format || "excel").toLowerCase();
  const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
  const columns = ATTENDANCE_COLUMNS;
  const stamp = new Date().toISOString().replaceAll(":", "-");
  if (format === "excel" || format === "xlsx") {
    const csv = toCsv(rows, columns);
    res.setHeader("Content-Type", "application/vnd.ms-excel; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="attendance-${stamp}.xls"`);
    return res.send(csv);
  }
  const csv = toCsv(rows, columns);
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="attendance-${stamp}.csv"`);
  return res.send(csv);
});

app.post("/api/reports/attendance/email", async (req, res) => {
  const to = String(req.body?.to || "").trim();
  const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
  if (!to) return res.status(400).json({ error: "Recipient email is required" });
  await sendAttendanceCsvMail({
    to,
    rows,
    subject: `Attendance Report — ${new Date().toLocaleDateString("en-GB",{ day:"2-digit", month:"2-digit", year:"2-digit" })}`,
    html: `<div style="font-family:Arial,sans-serif"><h3>Attendance Report</h3><p>Attached is the selected attendance report exported from Expo-FR.</p></div>`
  });
  return ok(res, { ok: true, sentAt: new Date() });
});

app.get("/api/reports/attendance/subscriptions", async (_req, res) => {
  const docs = await collection(ATTENDANCE_SUBSCRIPTIONS_COLLECTION).find({}).sort({ createdAt: -1 }).toArray();
  return ok(res, docs);
});
app.post("/api/reports/attendance/subscriptions", async (req, res) => {
  const body = req.body || {};
  const now = new Date();
  const subscription = {
    name: String(body.name || "").trim() || "Attendance Schedule",
    emails: Array.isArray(body.emails) ? body.emails.map((x) => String(x || "").trim()).filter(Boolean) : [],
    employeeIds: Array.isArray(body.employeeIds) ? body.employeeIds.map((x) => String(x || "").trim()).filter(Boolean) : [],
    frequency: ["weekly", "monthly", "range"].includes(String(body.frequency)) ? String(body.frequency) : "weekly",
    weekday: Number.isInteger(body.weekday) ? body.weekday : 1,
    dayOfMonth: Number.isInteger(body.dayOfMonth) ? body.dayOfMonth : 1,
    rangeFrom: String(body.rangeFrom || "").trim(),
    rangeTo: String(body.rangeTo || "").trim(),
    sendTime: String(body.sendTime || "09:00").trim() || "09:00",
    active: body.active !== false,
    createdAt: now,
    updatedAt: now,
    lastSentAt: null,
    lastSentCount: 0,
    lastError: "",
    completedAt: null
  };
  if (!subscription.emails.length) return res.status(400).json({ error: "At least one email is required" });
  if (!subscription.employeeIds.length) return res.status(400).json({ error: "Select at least one employee" });
  if (subscription.frequency === "range" && (!subscription.rangeFrom || !subscription.rangeTo)) {
    return res.status(400).json({ error: "Range schedule requires from/to dates" });
  }
  const result = await collection(ATTENDANCE_SUBSCRIPTIONS_COLLECTION).insertOne(subscription);
  const created = await collection(ATTENDANCE_SUBSCRIPTIONS_COLLECTION).findOne({ _id: result.insertedId });
  return ok(res, created);
});
app.put("/api/reports/attendance/subscriptions/:id", async (req, res) => {
  const { ObjectId } = await import("mongodb");
  if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ error: "Invalid id" });
  const body = req.body || {};
  const patch = {
    updatedAt: new Date()
  };
  if (body.name != null) patch.name = String(body.name || "").trim();
  if (body.emails != null) patch.emails = Array.isArray(body.emails) ? body.emails.map((x) => String(x || "").trim()).filter(Boolean) : [];
  if (body.employeeIds != null) patch.employeeIds = Array.isArray(body.employeeIds) ? body.employeeIds.map((x) => String(x || "").trim()).filter(Boolean) : [];
  if (body.frequency != null && ["weekly", "monthly", "range"].includes(String(body.frequency))) patch.frequency = String(body.frequency);
  if (body.weekday != null) patch.weekday = Number(body.weekday) || 0;
  if (body.dayOfMonth != null) patch.dayOfMonth = Number(body.dayOfMonth) || 1;
  if (body.rangeFrom != null) patch.rangeFrom = String(body.rangeFrom || "").trim();
  if (body.rangeTo != null) patch.rangeTo = String(body.rangeTo || "").trim();
  if (body.sendTime != null) patch.sendTime = String(body.sendTime || "09:00").trim() || "09:00";
  if (body.active != null) patch.active = Boolean(body.active);
  await collection(ATTENDANCE_SUBSCRIPTIONS_COLLECTION).updateOne({ _id: new ObjectId(req.params.id) }, { $set: patch });
  const updated = await collection(ATTENDANCE_SUBSCRIPTIONS_COLLECTION).findOne({ _id: new ObjectId(req.params.id) });
  return ok(res, updated || { ok: true });
});
app.delete("/api/reports/attendance/subscriptions/:id", async (req, res) => {
  const { ObjectId } = await import("mongodb");
  if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ error: "Invalid id" });
  await collection(ATTENDANCE_SUBSCRIPTIONS_COLLECTION).deleteOne({ _id: new ObjectId(req.params.id) });
  return ok(res, { ok: true });
});
app.post("/api/reports/attendance/subscriptions/:id/run", async (req, res) => {
  const { ObjectId } = await import("mongodb");
  if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ error: "Invalid id" });
  const sub = await collection(ATTENDANCE_SUBSCRIPTIONS_COLLECTION).findOne({ _id: new ObjectId(req.params.id) });
  if (!sub) return res.status(404).json({ error: "Schedule not found" });
  await runAttendanceSubscription(sub, new Date());
  return ok(res, { ok: true, ranAt: new Date() });
});

app.post("/api/export/generate", async (req, res) => {
  const format = String(req.body?.format || "csv").toLowerCase();
  const requestedColumns = Array.isArray(req.body?.columns) ? req.body.columns.filter(Boolean) : [];
  const columns = requestedColumns.length ? requestedColumns : EXPORT_DEFAULT_COLUMNS;
  const filters = req.body?.filters || {};
  const query = {};
  if (typeof filters.granted === "boolean") query.$or = [{ accessGranted: filters.granted }, { granted: filters.granted }];
  if (filters.zone) query.zone = filters.zone;
  if (filters.dateFrom || filters.dateTo) {
    query.createdAt = {};
    if (filters.dateFrom) query.createdAt.$gte = new Date(filters.dateFrom);
    if (filters.dateTo) query.createdAt.$lte = new Date(`${filters.dateTo}T23:59:59.999Z`);
  }
  const rows = await collection("logs").find(query).sort({ createdAt: -1 }).limit(5000).toArray();
  const stamp = new Date().toISOString().replaceAll(":", "-");

  if (format === "pdf") {
    const pdfBuffer = toSimplePdf(rows, columns);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="access-logs-${stamp}.pdf"`);
    return res.send(pdfBuffer);
  }

  if (format === "excel" || format === "xlsx") {
    const excelCsv = toCsv(rows, columns);
    res.setHeader("Content-Type", "application/vnd.ms-excel; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="access-logs-${stamp}.xls"`);
    return res.send(excelCsv);
  }

  const csv = toCsv(rows, columns);
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="access-logs-${stamp}.csv"`);
  return res.send(csv);
});

app.get("/api/locations/buildings", async (_req, res) => ok(res, await collection("buildings").find({}).toArray()));
app.post("/api/locations/buildings", async (req, res) => {
  const now = new Date();
  const r = await collection("buildings").insertOne({ ...toDoc(req.body), createdAt: now });
  ok(res, await collection("buildings").findOne({ _id: r.insertedId }));
});
app.put("/api/locations/buildings/:id", async (req, res) => {
  const { ObjectId } = await import("mongodb");
  await collection("buildings").updateOne({ _id: new ObjectId(req.params.id) }, { $set: toDoc(req.body) });
  ok(res, { ok: true });
});
app.delete("/api/locations/buildings/:id", async (req, res) => {
  const { ObjectId } = await import("mongodb");
  await collection("buildings").deleteOne({ _id: new ObjectId(req.params.id) });
  ok(res, { ok: true });
});

app.get("/api/locations/zones", async (_req, res) => ok(res, await collection("zones").find({}).toArray()));
app.post("/api/locations/zones", async (req, res) => {
  const now = new Date();
  const r = await collection("zones").insertOne({ ...toDoc(req.body), createdAt: now });
  ok(res, await collection("zones").findOne({ _id: r.insertedId }));
});
app.put("/api/locations/zones/:id", async (req, res) => {
  const { ObjectId } = await import("mongodb");
  await collection("zones").updateOne({ _id: new ObjectId(req.params.id) }, { $set: toDoc(req.body) });
  ok(res, { ok: true });
});
app.delete("/api/locations/zones/:id", async (req, res) => {
  const { ObjectId } = await import("mongodb");
  await collection("zones").deleteOne({ _id: new ObjectId(req.params.id) });
  ok(res, { ok: true });
});

app.get("/api/superadmin/accounts", async (_req, res) => ok(res, await collection("accounts").find({}).toArray()));
app.post("/api/superadmin/accounts", async (req, res) => {
  const now = new Date();
  const doc = { ...toDoc(req.body), status: "active", createdAt: now };
  const r = await collection("accounts").insertOne(doc);
  ok(res, await collection("accounts").findOne({ _id: r.insertedId }));
});
app.patch("/api/superadmin/accounts/:id", async (req, res) => {
  const filter = await accountFilter(req.params.id);
  const current = await collection("accounts").findOne(filter);
  if (!current) return res.status(404).json({ error: "Account not found" });

  if (current.role === "superadmin") {
    const password = String(req.body?.password || "").trim();
    if (!password) return res.status(400).json({ error: "Superadmin can only update password" });
    await collection("accounts").updateOne(filter, { $set: { password, updatedAt: new Date() } });
    return ok(res, { ok: true });
  }

  await collection("accounts").updateOne(filter, { $set: toDoc(req.body) });
  return ok(res, { ok: true });
});
app.post("/api/superadmin/accounts/:id/revoke", async (req, res) => {
  const filter = await accountFilter(req.params.id);
  const current = await collection("accounts").findOne(filter);
  if (!current) return res.status(404).json({ error: "Account not found" });
  if (current.role === "superadmin") return res.status(403).json({ error: "Superadmin cannot be revoked" });
  await collection("accounts").updateOne(filter, { $set: { status: "revoked", updatedAt: new Date() } });
  return ok(res, { ok: true });
});
app.delete("/api/superadmin/accounts/:id", async (req, res) => {
  const filter = await accountFilter(req.params.id);
  const current = await collection("accounts").findOne(filter);
  if (!current) return res.status(404).json({ error: "Account not found" });
  if (current.role === "superadmin") return res.status(403).json({ error: "Superadmin cannot be deleted" });
  await collection("accounts").deleteOne(filter);
  return ok(res, { ok: true });
});

app.get("/api/settings/smtp", async (_req, res) => {
  const cfg = smtpRuntime;
  return ok(res, {
    host: cfg.host || "",
    port: Number(cfg.port || 587),
    user: cfg.user || "",
    from: cfg.from || "",
    hasPassword: Boolean(cfg.pass),
    configured: hasSmtpConfig(cfg)
  });
});

app.put("/api/settings/smtp", async (req, res) => {
  const body = req.body || {};
  const next = {
    host: String(body.host || "").trim(),
    port: Number(body.port || 587),
    user: String(body.user || "").trim(),
    pass: String(body.pass || "").trim() || smtpRuntime.pass || "",
    from: String(body.from || "").trim()
  };
  if (!next.host || !next.user) return res.status(400).json({ error: "SMTP host and user are required" });
  if (!next.pass) return res.status(400).json({ error: "SMTP password is required" });
  if (!next.from) next.from = next.user;

  smtpRuntime = next;
  mailer = null;
  await collection("system_config").updateOne(
    { _id: "smtp" },
    { $set: { ...next, updatedAt: new Date() } },
    { upsert: true }
  );

  return ok(res, {
    ok: true,
    configured: hasSmtpConfig(smtpRuntime),
    host: smtpRuntime.host,
    port: smtpRuntime.port,
    user: smtpRuntime.user,
    from: smtpRuntime.from
  });
});

app.post("/api/settings/reset-application", async (req, res) => {
  const actor = req.user?.user || req.user || {};
  if (String(actor.role || "").toLowerCase() !== "superadmin") {
    return res.status(403).json({ error: "Only superadmin can reset application" });
  }
  const password = String(req.body?.password || "");
  if (!password) return res.status(400).json({ error: "Password is required" });
  if (password !== ADMIN_PASS) return res.status(401).json({ error: "Invalid password" });

  const targets = [
    "employees",
    "visitors",
    "logs",
    "alerts",
    "devices",
    "buildings",
    "zones",
    ATTENDANCE_SUBSCRIPTIONS_COLLECTION
  ];
  const deleted = {};
  for (const name of targets) {
    const result = await collection(name).deleteMany({});
    deleted[name] = result.deletedCount || 0;
  }
  return ok(res, { ok: true, deleted, resetAt: new Date() });
});

app.post("/api/sync/all", async (_req, res) => ok(res, { ok: true, syncedAt: new Date() }));
app.get("/api/sync/recovered", async (_req, res) => ok(res, []));
app.get("/api/credentials/policy", async (_req, res) => ok(res, { minLength: 6, requirePin: true, allowCard: true, allowFace: true }));

app.listen(PORT, async () => {
  await connectMongo();
  try {
    const savedSmtp = await collection("system_config").findOne({ _id: "smtp" });
    if (savedSmtp?.host && savedSmtp?.user && savedSmtp?.pass) {
      smtpRuntime = {
        host: savedSmtp.host,
        port: Number(savedSmtp.port || 587),
        user: savedSmtp.user,
        pass: savedSmtp.pass,
        from: savedSmtp.from || savedSmtp.user
      };
      mailer = null;
    }
  } catch (_err) {}
  if (!attendanceSchedulerStarted) {
    attendanceSchedulerStarted = true;
    setInterval(() => {
      tickAttendanceScheduler().catch(() => {});
    }, 60 * 1000);
  }
  console.log(`[backend] API listening on ${PORT}`);
});
