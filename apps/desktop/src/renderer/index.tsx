import "@fontsource-variable/archivo/wdth.css";
import "./styles.css";
import { createRoot } from "react-dom/client";
import type { DeployerApi } from "../shared/contract";
import { App } from "./app";
import { CrashScreen } from "./crash";
import { createFakeApi, createFakeServer, PREVIEW_KEYS, PREVIEWS } from "./fake-api";

const root = createRoot(document.getElementById("root")!);
const api = (window as { deployer?: DeployerApi }).deployer;
const query = new URLSearchParams(location.search);

if (api) {
  root.render(<CrashScreen><App api={api} /></CrashScreen>);
} else if (query.get("preview") === "1") {
  // Looking at the screens in a browser: &stage=<a key of PREVIEWS>.
  const stage = query.get("stage") ?? "welcome";
  const deployments = PREVIEWS[stage]?.() ?? [];
  const server = query.get("edition") === "server" ? createFakeServer() : undefined;
  root.render(
    <App
      server={server}
      api={createFakeApi({ edition: server ? "server" : "app", deployments, savedKeys: PREVIEW_KEYS[stage], awsProfiles: ["default", "work"], dns: stage === "wrong-dns" ? "wrong" : "resolved" })}
      initialRoute={stage === "where" ? { at: "new", product: "draftmesh" } : stage === "source" ? { at: stage, product: "draftmesh" } : stage === "people" || stage === "products" || stage === "add" ? { at: stage } : stage !== "home" && deployments[0] ? { at: "open", id: deployments[0].id } : { at: "home" }}
    />,
  );
} else {
  root.render(<p className="loading">This page only works inside the GordoLabs Deployer app.</p>);
}
