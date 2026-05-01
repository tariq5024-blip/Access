import express from "express";
import path from "node:path";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";

const app = express();
app.use(express.json());

const PORT = Number(process.env.PORT || 4500);
const GSDK_ROOT = process.env.GSDK_ROOT || "/opt/gsdk/g-sdk-1.9.0/client/node";
const GSDK_GATEWAY = process.env.GSDK_GATEWAY || "";
const GSDK_USE_SSL = String(process.env.GSDK_USE_SSL || "false").toLowerCase() === "true";
const GSDK_DEVICE_PORT = Number(process.env.GSDK_DEVICE_PORT || 51211);

let loaderError = null;
let modules = null;

function loadGsdk() {
  try {
    const req = createRequire(path.join(GSDK_ROOT, "package.json"));
    const connectPbPath = path.join(GSDK_ROOT, "biostar/service/connect_pb.js");
    const connectGrpcPath = path.join(GSDK_ROOT, "biostar/service/connect_grpc_pb.js");
    if (!existsSync(connectPbPath) || !existsSync(connectGrpcPath)) {
      throw new Error("biostar connect service files not found");
    }
    const grpc = req("grpc");
    const connectPb = req(connectPbPath);
    const connectGrpc = req(connectGrpcPath);
    modules = { grpc, connectPb, connectGrpc };
    loaderError = null;
  } catch (error) {
    modules = null;
    loaderError = error.message;
  }
}

loadGsdk();

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    gsdk: {
      loaded: Boolean(modules),
      root: GSDK_ROOT,
      gateway: GSDK_GATEWAY || null,
      useSSL: GSDK_USE_SSL,
      devicePort: GSDK_DEVICE_PORT,
      error: loaderError
    }
  });
});

app.post("/devices/test", async (requestBody, res) => {
  if (!modules) {
    return res.status(503).json({
      ok: false,
      error: loaderError || "G-SDK not loaded"
    });
  }
  const body = requestBody.body || {};
  const useSSL = body.useSSL ?? GSDK_USE_SSL;
  const gateway = body.gateway || GSDK_GATEWAY;
  const port = Number(body.port || GSDK_DEVICE_PORT);
  const target = body.target || gateway;

  if (!target) {
    return res.json({
      ok: true,
      message: "G-SDK loaded. Set GSDK_GATEWAY or pass target/gateway in request."
    });
  }
  try {
    const endpoint = target.includes(":") ? target : `${target}:${port}`;
    const creds = useSSL ? modules.grpc.credentials.createSsl() : modules.grpc.credentials.createInsecure();
    const client = new modules.connectGrpc.ConnectClient(endpoint, creds);
    const req = new modules.connectPb.GetDeviceListRequest();
    const result = await new Promise((resolve, reject) => {
      client.getDeviceList(req, (err, response) => {
        if (err) return reject(err);
        return resolve(response?.toObject?.() ?? {});
      });
    });
    return res.json({
      ok: true,
      gateway: endpoint,
      useSSL,
      port,
      devices: result.deviceinfosList || []
    });
  } catch (error) {
    return res.status(502).json({
      ok: false,
      gateway: target,
      useSSL,
      port,
      error: error.message
    });
  }
});

app.listen(PORT, () => {
  console.log(`[gsdk-sidecar] listening on ${PORT}`);
});
