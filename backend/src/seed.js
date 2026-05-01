import "dotenv/config";
import { MongoClient } from "mongodb";

const MONGODB_URI = process.env.MONGODB_URI || "mongodb://localhost:27017/expo-fr";
const DB_NAME = "expo-fr";
const client = new MongoClient(MONGODB_URI);

const now = new Date();

const employees = [
  { employeeId: "EMP-1001", name: "Aisha Khan", role: "security", department: "Security", status: "active", createdAt: now, updatedAt: now },
  { employeeId: "EMP-1002", name: "Bilal Ahmed", role: "operator", department: "Operations", status: "active", createdAt: now, updatedAt: now },
  { employeeId: "EMP-1003", name: "Sana Malik", role: "admin", department: "IT", status: "active", createdAt: now, updatedAt: now }
];

const devices = [
  { deviceId: "MAIN-ENTRANCE", ip: "192.168.10.101", model: "BioStation 3", status: "connected", lastConnectedAt: now, createdAt: now, updatedAt: now },
  { deviceId: "LOBBY-F2", ip: "192.168.10.102", model: "FaceStation F2", status: "connected", lastConnectedAt: now, createdAt: now, updatedAt: now }
];

const logs = [
  { employeeId: "EMP-1001", employeeName: "Aisha Khan", eventType: "ACCESS_GRANTED", deviceId: "MAIN-ENTRANCE", createdAt: now },
  { employeeId: "EMP-1002", employeeName: "Bilal Ahmed", eventType: "ACCESS_DENIED", deviceId: "LOBBY-F2", createdAt: now },
  { employeeId: "EMP-1003", employeeName: "Sana Malik", eventType: "ACCESS_GRANTED", deviceId: "MAIN-ENTRANCE", createdAt: now }
];

const alerts = [
  { title: "Repeated access denied", severity: "medium", status: "open", createdAt: now, updatedAt: now },
  { title: "Device offline recovered", severity: "low", status: "resolved", createdAt: now, updatedAt: now }
];

const buildings = [
  { name: "HQ Building", code: "HQ", createdAt: now, updatedAt: now }
];

const zones = [
  { name: "Main Entrance", buildingCode: "HQ", createdAt: now, updatedAt: now },
  { name: "Server Room", buildingCode: "HQ", createdAt: now, updatedAt: now }
];

const accounts = [
  {
    username: "superadmin",
    name: "Super Admin",
    role: "superadmin",
    status: "active",
    password: "password",
    createdAt: now,
    updatedAt: now
  }
];

async function upsertMany(col, docs, key) {
  for (const doc of docs) {
    await col.updateOne({ [key]: doc[key] }, { $set: doc }, { upsert: true });
  }
}

async function main() {
  await client.connect();
  const db = client.db(DB_NAME);

  await upsertMany(db.collection("employees"), employees, "employeeId");
  await upsertMany(db.collection("devices"), devices, "deviceId");
  await upsertMany(db.collection("buildings"), buildings, "code");
  await upsertMany(db.collection("zones"), zones, "name");
  await upsertMany(db.collection("accounts"), accounts, "username");

  const logsCol = db.collection("logs");
  const alertsCol = db.collection("alerts");
  if ((await logsCol.countDocuments()) === 0) await logsCol.insertMany(logs);
  if ((await alertsCol.countDocuments()) === 0) await alertsCol.insertMany(alerts);

  console.log("[seed] Seed completed successfully.");
  await client.close();
}

main().catch(async (error) => {
  console.error("[seed] Failed:", error.message);
  await client.close();
  process.exit(1);
});
