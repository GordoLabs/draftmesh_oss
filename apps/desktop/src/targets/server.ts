import type { TargetAdapter } from "../shared/internal";
import { credentialsFor, fail, imageVars } from "./common";

const serverOf = (record: Parameters<TargetAdapter["ssh"]>[0]) => {
  if (!record.server) throw fail("This deployment is not connected to a server yet.", "Go back to the connect step and sign in to the server.");
  return record.server;
};

/** A Linux server the user already has. ServerOnboarding has checked it by the time this is used. */
export function serverTarget(): TargetAdapter {
  return {
    id: "server",
    async verify(credentials) {
      credentialsFor(credentials, "server");
      return { accountId: "server", accountLabel: "Your own server" };
    },
    async options() {
      return { regions: [], zones: [], sizes: [], dnsZones: [], defaults: { region: "", zone: "", size: "" }, notices: [] };
    },
    validate: () => ({}),
    async prepare() {
      return {};
    },
    vars({ record, keyPair }) {
      const { host, port, user } = serverOf(record);
      return {
        domain: record.settings.domain,
        host,
        ssh_port: port,
        ssh_user: user,
        ssh_private_key_path: keyPair.privateKeyPath,
        ...imageVars(record),
      };
    },
    env: () => ({}),
    secretsOf: () => [],
    async cleanup() {},
    ssh: serverOf,
    resourceLabels: { terraform_data: "Installation on your server" },
    pricingUrl: null,
    bootLogCommand: null,
  };
}
