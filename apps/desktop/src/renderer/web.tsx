// The pages of a Deployer server.
import "@fontsource-variable/archivo/wdth.css";
import "./styles.css";
import { createRoot } from "react-dom/client";
import { App } from "./app";
import { CrashScreen } from "./crash";
import { createHttpApi } from "./http-api";
import { Gate } from "./screens/people";

const { api, admin, signOut } = createHttpApi();
createRoot(document.getElementById("root")!).render(
  <CrashScreen>
    <Gate admin={admin} signOut={signOut}>{(me) => <App api={api} server={{ admin, me, signOut }} />}</Gate>
  </CrashScreen>,
);
