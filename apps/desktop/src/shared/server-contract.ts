// What the pages of a Deployer server can do beyond DeployerApi: who may use it, and what they did.
import type { DeploymentView, Result } from "./contract";

/**
 * "owner": deploys, and decides who else may. "admin": deploys. "waiting": signed in through the
 * organization, and an owner has not let them in yet. "off": may not sign in.
 */
export const ACCESS = ["owner", "admin", "waiting", "off"] as const;
export type Access = (typeof ACCESS)[number];
/** What an owner can give or take. */
export const GRANTS = ["owner", "admin", "off"] as const;
export type Grant = (typeof GRANTS)[number];

export interface Me {
  id: string;
  name: string;
  email: string | null;
  access: Access;
}

export interface People {
  people: Me[];
  /** Links nobody has used yet. */
  invites: { id: string; email: string; expiresAt: string }[];
}

export interface Activity {
  at: string;
  who: string;
  /** A method of DeployerApi or AdminApi. */
  action: string;
  /** The address or the person it was about. */
  about: string | null;
  ok: boolean;
}

export interface AdminApi {
  me(): Promise<Me>;
  /** Owners only, like the other calls about people. */
  people(): Promise<People>;
  /** Makes a link that lets the person with this address become an administrator. It is shown once. */
  invite(email: string): Promise<Result<{ link: string }>>;
  cancelInvite(id: string): Promise<Result<null>>;
  setAccess(id: string, grant: Grant): Promise<Result<null>>;
  /** Newest first. */
  activity(): Promise<Activity[]>;
}
export type AdminCall = keyof AdminApi;

/** What the server's answer to a DeployerApi call holds. */
export interface CallReply {
  value: unknown;
  /** A page of this server that leads to the one to open. It works once. */
  open?: string;
}

/** The first event of every connection, then one event per change. */
export type ServerEvent =
  | { type: "snapshot"; views: DeploymentView[] }
  | { type: "changed"; view: DeploymentView }
  | { type: "removed"; id: string };
