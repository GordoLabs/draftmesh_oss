import { DeployError, type ServerOnboarding, type SshTarget } from "../shared/internal";
import { checkPrivateKey, passwordExpired, readHostKey, SshError, withConnection, type Exec } from "./client";
import { foldersOf, sentence, type Product } from "../products";
import { composeOf, quote, rootSh, sh } from "./shell";

/** Of what a product asks for, in decimal GB: machines sold as "4 GB" have a little less. */
const MEMORY_SHARE = 0.875;

// Prefixed lines, because a login script may print its own. The port check reads the kernel's
// table of listening sockets (state 0A), which needs neither root nor extra tools.
const probe = (product: Product): string => sh([
  `echo "dm:os=$(uname -s)"`,
  `echo "dm:arch=$(uname -m)"`,
  `echo "dm:uid=$(id -u)"`,
  `[ -d /run/systemd/system ] && echo "dm:systemd=yes"`,
  `sudo -n true >/dev/null 2>&1 && echo "dm:sudo=yes"`,
  `echo "dm:memory="$(grep -E "^(MemTotal|SwapTotal):" /proc/meminfo 2>/dev/null)`,
  `[ -f ${foldersOf(product).install}/docker-compose.yml ] && echo "dm:installed=yes"`,
  `for p in 0050 01BB; do grep -Eiqs "^ *[0-9]+: [0-9A-F]+:$p [0-9A-F]+:0000 0A" /proc/net/tcp /proc/net/tcp6 && echo "dm:listen$p=yes"; done`,
  `exit 0`,
].join("; "));

async function preflight(exec: Exec, product: Product): Promise<void> {
  const name = sentence(product.name);
  const { stdout, stderr } = await exec(probe(product));
  const facts = new Map([...stdout.matchAll(/^dm:(\w+)=(.*?)\r?$/gm)].map((m) => [m[1]!, m[2]!]));
  const os = facts.get("os");
  if (os === undefined) {
    const said = `${stderr}\n${stdout}`;
    if (/password (has |is )?expired|password change required/i.test(said)) throw passwordExpired();
    // Cloud images answer root this way.
    const other = /please login as the user "?([\w.-]+?)"? rather than/i.exec(said)?.[1];
    if (other) {
      throw new DeployError({ title: "This server does not let root sign in", hint: `Use the user name "${other}" instead, with the same key or password.` });
    }
    throw new DeployError({
      title: "The server could not be checked",
      hint: "The app signed in, but the server did not run its checks. Use a Linux server where this user has a normal sign-in shell.",
      detail: (stderr || stdout).trim().slice(-2000),
    });
  }
  if (os !== "Linux") {
    throw new DeployError({ title: `This server runs ${os}, not Linux`, hint: `${name} needs a Linux server, such as Ubuntu or Debian.` });
  }
  if (!facts.has("systemd")) {
    throw new DeployError({
      title: "This Linux server has no systemd",
      hint: `${name} needs a full Linux server that runs systemd, such as a current Ubuntu or Debian, not a container.`,
    });
  }
  const arch = facts.get("arch") ?? "";
  if (!["x86_64", "amd64", "aarch64", "arm64"].includes(arch)) {
    throw new DeployError({ title: "This server's processor is not supported", hint: `${name} needs a 64-bit server. This one reports "${arch}".` });
  }
  if (facts.get("uid") !== "0" && !facts.has("sudo")) {
    throw new DeployError({
      title: "This user cannot manage the server",
      hint: "Sign in as root, or ask the server's administrator to give this user administrator rights that do not ask for a password.",
    });
  }
  const kilobytes = [...(facts.get("memory") ?? "").matchAll(/(\d+) kB/g)].reduce((sum, m) => sum + Number(m[1]), 0);
  const gigabytes = (kilobytes * 1024) / 1e9;
  if (gigabytes < product.memoryGb * MEMORY_SHARE) {
    throw new DeployError({
      title: `This server has too little memory: ${(Math.floor(gigabytes * 10) / 10).toFixed(1)} GB`,
      hint: `${name} needs a server with ${product.memoryGb} GB of memory. Choose a bigger size at your server provider, then try again.`,
    });
  }
  const busy = [["0050", 80], ["01BB", 443]].filter(([hex]) => facts.has(`listen${hex}`)).map(([, port]) => port);
  if (busy.length > 0 && !facts.has("installed")) {
    throw new DeployError({
      title: `Something on the server already uses port ${busy.join(" and port ")}`,
      hint: `${name} needs ports 80 and 443 for itself. Use a server without another website, or ask the server's administrator to free these ports.`,
    });
  }
}

function quotedKey(publicKey: string): string {
  const line = publicKey.trim();
  if (!/^ssh-[a-z0-9-]+ [A-Za-z0-9+/]+=*( [\w.@-]+)?$/.test(line)) throw new Error("Malformed app public key");
  return quote(line);
}

/**
 * Every other key stays, or the user is locked out of the server. So the new file replaces the old one only
 * when it is shorter by exactly the app's own lines, whatever grep made of the rest or the disk did.
 */
export const removeKey = (publicKey: string): string => sh([
  `umask 077`,
  // Bytes, not characters: in a UTF-8 locale grep leaves out lines it cannot decode.
  `export LC_ALL=C`,
  `f="$HOME/.ssh/authorized_keys"`,
  `size() { wc -c < "$1"; }`,
  `[ -f "$f" ] && [ ! -L "$f" ] || exit 0`,
  // Some greps turn a NUL byte into a line break, which the size does not show.
  `[ "$(tr -d "\\000" < "$f" | wc -c)" -eq "$(size "$f")" ] || exit 0`,
  `n=$(grep -acxF ${quotedKey(publicKey)} "$f") || exit 0`,
  // grep ends the last line when the file does not.
  `want=$(( $(size "$f") - n * ${publicKey.trim().length + 1} + 1 - $(tail -c 1 "$f" | wc -l) ))`,
  `t=$(mktemp "$f.XXXXXX") || exit 0`,
  // The copy first, for the owner and mode.
  `cp -p "$f" "$t" && { grep -avxF ${quotedKey(publicKey)} "$f" > "$t"; [ "$(size "$t")" -eq "$want" ]; } && mv -f "$t" "$f" || rm -f "$t"`,
].join("; "));

async function installKey(exec: Exec, publicKey: string): Promise<void> {
  const key = quotedKey(publicKey);
  const { code, stderr } = await exec(sh([
    `umask 077`,
    `d="$HOME/.ssh"`,
    `f="$d/authorized_keys"`,
    // sshd ignores the file when others may write to it.
    `mkdir -p "$d" && touch "$f" && chmod go-w "$d" "$f" || exit 1`,
    `grep -qxF ${key} "$f" && exit 0`,
    `if [ -n "$(tail -c 1 "$f")" ]; then echo >> "$f" || exit 1; fi`,
    `echo ${key} >> "$f"`,
  ].join("; ")));
  if (code !== 0) {
    throw new DeployError({
      title: "The app's key could not be saved on the server",
      hint: "This user's home folder may be read-only or full. Check it, or sign in as another user.",
      detail: stderr.trim().slice(-2000),
    });
  }
}

export function createOnboarding(): ServerOnboarding {
  return {
    async connect({ credentials, privateKey, appKey, product }) {
      const { host, port, user, auth, acceptedFingerprint } = credentials;
      if (auth.kind === "keyFile") {
        if (!privateKey) throw new DeployError({ title: "The key file could not be read", hint: "Choose the key file again." });
        checkPrivateKey(privateKey, auth.passphrase);
      }
      if (!acceptedFingerprint) return { kind: "confirmHostKey", fingerprint: await readHostKey(host, port) };

      const target: SshTarget = {
        host, port, user, hostKey: acceptedFingerprint,
        auth: auth.kind === "password" ? { password: auth.password } : { privateKey: privateKey!, passphrase: auth.passphrase },
      };
      await withConnection(target, async (exec) => {
        await preflight(exec, product);
        await installKey(exec, appKey.publicKey);
      });
      try {
        await withConnection({ ...target, auth: { privateKey: appKey.privateKey } }, async () => undefined);
      } catch (error) {
        if (!(error instanceof SshError && error.kind === "auth")) throw error;
        throw new DeployError({
          title: "The server does not accept sign-in with a key",
          hint: "The app added its own key for this user, but the server refused it. Ask the server's administrator to allow sign-in with keys, or use another user.",
        }, { cause: error });
      }
      return { kind: "connected", accountLabel: `${user}@${host}`, hostKey: acceptedFingerprint };
    },

    async stopServer(target, product, publicKey, beforeChange) {
      // The folder is written before Docker is installed, so an early failure leaves nothing to stop.
      const { code, stdout, stderr } = await withConnection(target, async (exec) => {
        await beforeChange();
        const stopped = await exec(
          rootSh(`[ -f ${foldersOf(product).install}/docker-compose.yml ] || exit 0; command -v docker >/dev/null 2>&1 || exit 0; ${composeOf(product)} down`),
          { timeoutMs: 180_000 },
        );
        // Last, because a repeated delete signs in with it. A key left behind opens nothing: the app deletes its half.
        if (stopped.code === 0) await exec(removeKey(publicKey)).catch(() => undefined);
        return stopped;
      });
      if (code !== 0) {
        throw new DeployError({
          title: `${sentence(product.name)} could not be stopped on the server`,
          hint: "Check that the server is running and that this user still has administrator rights, then try again.",
          detail: (stderr || stdout).trim().slice(-2000),
        });
      }
    },
  };
}
